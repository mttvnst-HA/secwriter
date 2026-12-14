/**
 * Room serializer — extracts .SEC + .comments.json from a Yjs Y.Doc.
 *
 * Orchestrates the ESM serializer/encoder/collab modules from a CJS context.
 * dom-polyfill.cjs MUST be required before this module is first used.
 *
 * CJS on purpose (see collab-server.cjs header comment).
 */
'use strict';

const Y = require('yjs');
const { Parser: XmlTokenParser } = require('htmlparser2');
const { SCHEMA_VERSION_KEY, MIGRATION_PARTIAL_KEY } = require('./migrate-pm-substrate.cjs');

// Lazy-loaded ESM module references (cached after first import)
let _serializeSEC = null;
let _encodeWindows1252 = null;
let _yBlocksToArray = null;
let _readYMeta = null;
let _readComments = null;
let _maxCommentItems = null;
let _withRenderBudget = null;
let _chargeRenderBudget = null;
let _withSgmlParseGuard = null;
let _maxTableColumns = null;

// Rendered-html budget for one store (chars). The largest UFGS block renders
// to ~22K chars and the largest section to ~0.5M; over a cap the store fails
// for this room only (TextDeltaBudgetError, caught by _doStore).
const MAX_RENDER_SLOT_CHARS = 2 * 1024 * 1024;
const MAX_RENDER_ROOM_CHARS = 32 * 1024 * 1024;

// Deepest element nesting a markup string the store parses may have (the
// same limit http-handler applies to uploads). The 689 reference/UFGS_M files
// nest at most 17 deep.
const MAX_SEC_NESTING_DEPTH = 64;

// Most DOM nodes one htmlToSgml parse may build (the limit http-handler
// applies to uploads), and all of one store's parses together. Stored html
// costs more nodes than the SGML it came from (about 1.25 times across
// reference/UFGS_M), so the store total allows twice the upload limit and a
// real section the upload accepts still stores. The largest reference
// section builds about 1,700 in one string and 48,000 in one store.
const MAX_SEC_DOM_NODES = 200000;
const MAX_STORE_DOM_NODES = 2 * MAX_SEC_DOM_NODES;

// Most strings one store may hand to the DOM parser. Each parse pays a fixed
// cost (a tokenizer pass here, then a new parser, document and selector in
// htmlToSgml) however short the string, so the node budget alone would still
// let a document of tiny marked-up table cells or ref fields run hundreds of
// thousands of parses on the shared event loop. Plain-text strings skip the
// parser (htmlToSgml) and are not counted.
const MAX_STORE_PARSES = 20000;

/**
 * Build the check serializeRoom runs on each string just before htmlToSgml
 * parses it. It rejects markup whose elements nest deeper than
 * MAX_SEC_NESTING_DEPTH, that would build more than MAX_SEC_DOM_NODES nodes,
 * or that would push the store's total past MAX_STORE_DOM_NODES, before it
 * reaches the DOM. linkedom builds its tree with htmlparser2, whose
 * open-element stack costs O(depth) per tag, so a deep chain is quadratic
 * before htmlToSgml runs; its recursive walker also needs the bound. linkedom
 * also makes one node per element, attribute, comment and text callback
 * (every decoded entity is its own Text node), so a flat flood of `&amp;` or
 * `<x/>` costs one node per few bytes. This pass uses the same tokenizer and
 * options as linkedom's XML parse, so its counts match the tree linkedom
 * would build, and it aborts as soon as a limit is crossed, keeping the
 * stack, the cost and the memory bounded. htmlToSgml rewrites each bare `&`
 * to `&amp;`, which adds at most two text nodes, so every `&` is charged two
 * nodes up front (as for uploads); that bounds the rewritten tree without
 * building the rewritten string. A throw fails this room's store only.
 */
function createSgmlParseGuard() {
  let storeNodes = 0;
  let nodes = 0;
  let parses = 0;
  const count = (n = 1) => {
    if ((nodes += n) > MAX_SEC_DOM_NODES) {
      throw new Error(`markup would build more than ${MAX_SEC_DOM_NODES} DOM nodes`);
    }
    if ((storeNodes += n) > MAX_STORE_DOM_NODES) {
      throw new Error(`store would build more than ${MAX_STORE_DOM_NODES} DOM nodes`);
    }
  };
  return (html) => {
    if (++parses > MAX_STORE_PARSES) {
      throw new Error(`store would parse more than ${MAX_STORE_PARSES} markup strings`);
    }
    // htmlToSgml parses `<br>` as `<br/>`; a bare one would count as nesting.
    const xml = html.replace(/<br\s*\/?>/gi, '<br/>');
    nodes = 0;
    let depth = -1; // the <root> wrapper is not nesting
    for (let i = xml.indexOf('&'); i !== -1; i = xml.indexOf('&', i + 1)) count(2);
    const tokenizer = new XmlTokenParser({
      onopentag() {
        count();
        if (++depth > MAX_SEC_NESTING_DEPTH) {
          throw new Error(`elements nested more than ${MAX_SEC_NESTING_DEPTH} levels deep`);
        }
      },
      onclosetag() { depth--; },
      onattribute() { count(); },
      ontext() { count(); },
      oncomment() { count(); },
      oncdatastart() { count(); },
      onprocessinginstruction() { count(); },
    }, { lowerCaseAttributeNames: false, decodeEntities: true, xmlMode: true });
    // Tokenize what htmlToSgml parses: the wrapper changes how a stray `<` reads.
    tokenizer.write('<root>');
    tokenizer.write(xml);
    tokenizer.write('</root>');
    tokenizer.end();
  };
}

// Upper bound on the markup serializeTable writes for one <COL> line, one
// <ROW>...</ROW> pair or one <CEL> (cell text is charged separately).
const TABLE_ITEM_CHARS = 128;

// serializeTable writes a <COL> per declared column (up to MAX_TABLE_COLUMNS)
// and a <CEL> per cell even when the table holds no text, so a few bytes of
// peer state become kilobytes of .SEC. Charge that markup to the render
// budget before serializeSEC runs, in one charge so the slot cap holds per
// table. The column count mirrors serializeTable.
function chargeTableMarkup(table) {
  const rows = Array.isArray(table?.rows) ? table.rows : [];
  if (rows.length === 0) return; // serializeTable writes nothing
  const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  const first = Array.isArray(rows[0]) ? rows[0] : [];
  let items = 2 + Math.min(
    count(table.columns) || first.reduce((sum, c) => sum + (count(c?.colspan) || 1), 0),
    _maxTableColumns,
  );
  for (const row of rows) items += 1 + (Array.isArray(row) ? row.length : 0);
  _chargeRenderBudget(items * TABLE_ITEM_CHARS);
}

// Table cell text and ref org/rid/rtl can be raw peer strings (legacy JSON
// `table`/`ref` slots, bare-string ref fields) that no renderer charged or
// shaped. Charge them (and the table markup) to the render budget before
// serializeSEC sees them; the parse guard bounds their nesting and DOM size.
function boundTableRefStrings(block) {
  if (block.type === 'table') chargeTableMarkup(block.table);
  const check = (s) => {
    if (typeof s !== 'string' || !s) return;
    _chargeRenderBudget(s.length);
  };
  const rows = Array.isArray(block.table?.rows) ? block.table.rows : [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const cell of row) check(cell?.text);
  }
  if (block.ref) {
    check(block.ref.org);
    const entries = Array.isArray(block.ref.entries) ? block.ref.entries : [];
    for (const e of entries) { check(e?.rid); check(e?.rtl); }
  }
}
// _readLint was removed in #140 — lint sidecar v1 logic is now inlined in
// serializeLintSidecar() to remain synchronous and avoid dual-package hazard.

async function loadModules() {
  if (_serializeSEC) return;
  const [serMod, encMod, collabMod, deltaMod, limitsMod] = await Promise.all([
    import('../src/lib/sec-serializer.js'),
    import('../src/lib/encoding.js'),
    import('../src/lib/collab.js'),
    import('../src/lib/ytext-delta.js'),
    import('../src/lib/table-limits.js'),
  ]);
  _maxTableColumns = limitsMod.MAX_TABLE_COLUMNS;
  _withRenderBudget = deltaMod.withRenderBudget;
  _chargeRenderBudget = deltaMod.chargeRenderBudget;
  _serializeSEC = serMod.serializeSEC;
  _withSgmlParseGuard = serMod.withSgmlParseGuard;
  _encodeWindows1252 = encMod.encodeWindows1252;
  _yBlocksToArray = collabMod.yBlocksToArray;
  _readYMeta = collabMod.readYMeta;
  _readComments = collabMod.readComments;
  _maxCommentItems = collabMod.MAX_COMMENT_ITEMS;
  // readLint no longer needed here — serializeLintSidecar is synchronous CJS.
}

/**
 * Serialize a room's Y.Doc into all persistence artifacts.
 *
 * @param {import('yjs').Doc} ydoc
 * @returns {Promise<{ ydocBytes: Uint8Array, secBytes: Uint8Array, commentsJson: string, lintJson: string|null }>}
 */
async function serializeRoom(ydoc) {
  await loadModules();

  // 1. Binary CRDT snapshot
  const ydocBytes = Y.encodeStateAsUpdate(ydoc);

  // Read everything below from a private copy, never from `ydoc` itself. The
  // store path passes the live, resident Hocuspocus doc, and the shared html
  // cache (pm-fragment-cache getCachedHtml, reached through yBlocksToArray)
  // registers an observeDeep listener on every slot it reads. Left on the live
  // doc, those listeners make Yjs compute an event path for every changed
  // child in every later transaction, so one small peer update touching many
  // children of a large fragment costs quadratic time on the shared event
  // loop. The copy is decoded in linear time and dropped after this store.
  const copy = new Y.Doc({ gc: true });
  try {
    Y.applyUpdate(copy, ydocBytes);
    return serializeCopy(copy, ydocBytes);
  } finally {
    copy.destroy();
  }
}

function serializeCopy(ydoc, ydocBytes) {
  const yOrder = ydoc.getArray('order');
  const yStore = ydoc.getMap('store');
  const yMeta = ydoc.getMap('meta');
  const yComments = ydoc.getMap('comments');
  const yLint = ydoc.getMap('lint');
  const yLintIgnored = ydoc.getMap('lintIgnored');
  const yLintMutedNlp = ydoc.getMap('lintMutedNlp');

  // 2. .SEC file
  const blocks = _withRenderBudget(MAX_RENDER_SLOT_CHARS, MAX_RENDER_ROOM_CHARS, () => {
    const out = _yBlocksToArray(yOrder, yStore);
    for (const b of out) boundTableRefStrings(b);
    return out;
  });
  // Dual-package hazard: CJS require('yjs') and ESM import('yjs') may load
  // separate copies. yMapToBlock now uses duck-type checks (toDelta) instead
  // of instanceof Y.Text, so formatting attributes are preserved even when
  // called from CJS context. The coercion below is a safety net for any
  // unexpected edge case where html is still an object (rarely needed now).
  for (const b of blocks) {
    if (b.html && typeof b.html !== 'string') b.html = String(b.html);
  }
  const meta = _readYMeta(yMeta);
  const secXml = _withSgmlParseGuard(createSgmlParseGuard(), () => _serializeSEC(blocks, meta));
  const secBytes = _encodeWindows1252(secXml);

  // 3. Comments sidecar, cut to MAX_SIDECAR_JSON_CHARS.
  const trimmed = [];
  const commentsArray = boundComments(Object.values(_readComments(yComments, { maxItems: _maxCommentItems })));
  if (commentsArray.trimmed) trimmed.push('comments');
  const commentsJson = JSON.stringify({ version: 1, comments: commentsArray.kept });

  // 4. Lint sidecar (#150, #140). yLint stores entries keyed by block-html
  // fingerprint. yLintIgnored + yLintMutedNlp carry persistent ignore state
  // (#140). serializeLintSidecar builds v1 when ignore maps are empty, v2
  // when either has entries. Persisted only when there is non-trivial data —
  // empty payload returns null so planArtifactWrites skips the kind entirely.
  // Over MAX_SIDECAR_JSON_CHARS the payload is null and an empty lint
  // sidecar is written; the .ydoc and .SEC are unaffected.
  const lintPayload = serializeLintSidecar(yLint, yLintIgnored, yLintMutedNlp);
  if (!lintPayload) trimmed.push('lint');
  const hasLint = !!lintPayload && (
    (lintPayload.good && lintPayload.good.length > 0) ||
    (lintPayload.bad && Object.keys(lintPayload.bad).length > 0) ||
    (lintPayload.ignoredFindings && lintPayload.ignoredFindings.length > 0) ||
    (lintPayload.mutedNlpRules && lintPayload.mutedNlpRules.length > 0));
  // Over budget, write an empty payload so an older, larger sidecar is
  // replaced rather than left in storage.
  const lintJson = hasLint ? JSON.stringify(lintPayload)
    : (lintPayload ? null : JSON.stringify({ v: 1, good: '', bad: {} }));

  return { ydocBytes, secBytes, commentsJson, lintJson, trimmed };
}

// ── Sidecar size budget ───────────────────────────────────────────────────
//
// The 8 MiB cap covers the encoded Y.Doc only. A peer chooses the shape of
// the comments and lint maps, so the JSON built from them is bounded here:
// each sidecar is at most MAX_SIDECAR_JSON_CHARS characters.
const MAX_SIDECAR_JSON_CHARS = 8 * 1024 * 1024;
const MAX_LINT_DEPTH = 6;
const MAX_LINT_STRING_CHARS = 64 * 1024;
const LINT_FINGERPRINT_LEN = 24;
const LINT_FINGERPRINT_RE = /^[0-9a-f]{24}$/;

/**
 * Keep the comments (and, in the last one kept, the entries) that fit in
 * MAX_SIDECAR_JSON_CHARS. Each entry is measured on its own, so no single
 * JSON.stringify call here is larger than one entry.
 */
function boundComments(comments) {
  const kept = [];
  let used = 32;
  for (const c of comments) {
    const { entries, ...head } = c;
    let cost = JSON.stringify(head).length + 16;
    if (used + cost > MAX_SIDECAR_JSON_CHARS) return { kept, trimmed: true };
    const keptEntries = [];
    for (const e of entries) {
      const eCost = JSON.stringify(e).length + 1;
      if (used + cost + eCost > MAX_SIDECAR_JSON_CHARS) {
        kept.push({ ...head, entries: keptEntries });
        return { kept, trimmed: true };
      }
      cost += eCost;
      keptEntries.push(e);
    }
    used += cost;
    kept.push({ ...head, entries: keptEntries });
  }
  return { kept, trimmed: false };
}

class LintOverBudget extends Error {}

function chargeLint(budget, n) {
  budget.left -= n;
  if (budget.left < 0) throw new LintOverBudget();
}

/**
 * Copy a peer-written lint value, keeping only JSON data: plain objects,
 * arrays, bounded strings, finite numbers, booleans and null, nested at most
 * MAX_LINT_DEPTH deep. Anything else (BigInt, typed arrays, shared types) is
 * dropped. Charges the value's JSON length to budget.
 */
function lintJsonValue(v, depth, budget) {
  if (v === null || typeof v === 'boolean') { chargeLint(budget, 5); return v; }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return undefined;
    chargeLint(budget, String(v).length);
    return v;
  }
  if (typeof v === 'string') {
    if (v.length > MAX_LINT_STRING_CHARS) return undefined;
    chargeLint(budget, JSON.stringify(v).length);
    return v;
  }
  if (!v || typeof v !== 'object' || depth >= MAX_LINT_DEPTH) return undefined;
  if (Array.isArray(v)) {
    chargeLint(budget, 2);
    const out = [];
    for (const x of v) {
      const y = lintJsonValue(x, depth + 1, budget);
      if (y !== undefined) { chargeLint(budget, 1); out.push(y); }
    }
    return out;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return undefined;
  chargeLint(budget, 2);
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === '__proto__') continue;
    const y = lintJsonValue(x, depth + 1, budget);
    if (y !== undefined) { chargeLint(budget, JSON.stringify(k).length + 2); out[k] = y; }
  }
  return out;
}

function lintFindingList(v, budget) {
  return Array.isArray(v) ? lintJsonValue(v, 1, budget) : [];
}

function lintString(v) {
  return typeof v === 'string' && v.length <= MAX_LINT_STRING_CHARS ? v : undefined;
}

// ── Lint sidecar serializer ───────────────────────────────────────────────

/**
 * Build a lint sidecar payload from the three Yjs lint maps.
 *
 * Emits v1 when yLintIgnored and yLintMutedNlp are both empty (backward
 * compat — existing flush consumers that only expect { v, good, bad }).
 * Emits v2 when either map has entries, extending v1 with:
 *   ignoredFindings: sorted array of { ignoreKey, ruleId, blockHash, match, ts, authorId, tombstone? }
 *   mutedNlpRules:   sorted array of { ruleId, ts, authorId, tombstone? }
 *
 * This function is synchronous so it can be called without awaiting
 * loadModules().  The v1 yLint logic is inlined here (mirrors readLint in
 * src/lib/collab.js) to avoid the dual-package hazard in CJS context.
 *
 * @param {import('yjs').Map} yLint
 * @param {import('yjs').Map} yLintIgnored
 * @param {import('yjs').Map} yLintMutedNlp
 * Peers choose every value in these maps, so only the expected shape is
 * copied (see lintJsonValue). Returns null when the payload would exceed
 * MAX_SIDECAR_JSON_CHARS.
 *
 * @returns {{ v: number, good: string, bad: object, ignoredFindings?: Array, mutedNlpRules?: Array } | null}
 */
function serializeLintSidecar(yLint, yLintIgnored, yLintMutedNlp) {
  try {
    return buildLintSidecar(yLint, yLintIgnored, yLintMutedNlp, { left: MAX_SIDECAR_JSON_CHARS });
  } catch (err) {
    if (err instanceof LintOverBudget) return null;
    throw err;
  }
}

function buildLintSidecar(yLint, yLintIgnored, yLintMutedNlp, budget) {
  // ── v1 base (mirrors readLint in src/lib/collab.js) ───────────────────
  const goodParts = [];
  const bad = {};
  if (yLint && typeof yLint.forEach === 'function') {
    yLint.forEach((entry, fingerprint) => {
      if (!entry || typeof entry !== 'object') return;
      // The client decoder reads `good` in fixed 24-char slices, so a key of
      // any other length would misalign every fingerprint after it. Client
      // fingerprints are lowercase hex; any other character could JSON-escape
      // to six, so the flat per-key charge below would undercount.
      if (!LINT_FINGERPRINT_RE.test(fingerprint)) return;
      if (entry.kind === 'good') {
        chargeLint(budget, LINT_FINGERPRINT_LEN);
        goodParts.push(fingerprint);
      } else if (entry.kind === 'bad') {
        // Project to { g, n, c } only — mirror src/lib/lint-sidecar.js's
        // encodeSidecar. The raw entry includes the internal `kind: 'bad'` discriminator
        // which leaks into the sidecar contract if passed through verbatim, and the
        // client decoder ignores it. Also strip any future per-entry metadata.
        chargeLint(budget, LINT_FINGERPRINT_LEN + 20);
        bad[fingerprint] = {
          g: lintFindingList(entry.g, budget),
          n: lintFindingList(entry.n, budget),
          c: lintFindingList(entry.c, budget),
        };
      }
    });
  }
  // Concatenate fingerprints without a separator — client decoder slices the
  // string in fixed FINGERPRINT_LEN (24) chunks via `good.length % 24 === 0`.
  // A comma separator silently breaks decoding for ≥2 good fingerprints.
  const v1 = { v: 1, good: goodParts.join(''), bad };

  // ── v2 extensions ─────────────────────────────────────────────────────
  const ignored = [];
  if (yLintIgnored && typeof yLintIgnored.forEach === 'function') {
    yLintIgnored.forEach((v, k) => {
      if (!v || typeof v !== 'object') return;
      if (typeof k !== 'string' || k.length > MAX_LINT_STRING_CHARS) return;
      // Same checks as decodeSidecarV2, which drops any other entry.
      const ruleId = lintString(v.ruleId);
      const blockHash = lintString(v.blockHash);
      const match = lintString(v.match);
      if (ruleId === undefined || blockHash === undefined || match === undefined) return;
      if (typeof v.ts !== 'number' || !Number.isFinite(v.ts)) return;
      const entry = {
        ignoreKey: k,
        ruleId,
        blockHash,
        match,
        ts: v.ts,
        authorId: lintString(v.authorId) || '',
      };
      if (v.tombstone === true) entry.tombstone = true;
      chargeLint(budget, JSON.stringify(entry).length + 1);
      ignored.push(entry);
    });
  }

  const muted = [];
  if (yLintMutedNlp && typeof yLintMutedNlp.forEach === 'function') {
    yLintMutedNlp.forEach((v, k) => {
      if (!v || typeof v !== 'object') return;
      if (typeof k !== 'string' || k.length > MAX_LINT_STRING_CHARS) return;
      if (typeof v.ts !== 'number' || !Number.isFinite(v.ts)) return;
      const entry = {
        ruleId: k,
        ts: v.ts,
        authorId: lintString(v.authorId) || '',
      };
      if (v.tombstone === true) entry.tombstone = true;
      chargeLint(budget, JSON.stringify(entry).length + 1);
      muted.push(entry);
    });
  }

  if (ignored.length === 0 && muted.length === 0) return v1;

  ignored.sort((a, b) => a.ignoreKey.localeCompare(b.ignoreKey));
  muted.sort((a, b) => a.ruleId.localeCompare(b.ruleId));
  return { ...v1, v: 2, ignoredFindings: ignored, mutedNlpRules: muted };
}

// ── Server-side block seeding (CJS Yjs) ──────────────────────────────────
// Using ESM collab.js's applyBlocksToYDoc/seedYBlocks from CJS creates
// Y.Map/Y.Text via the ESM Yjs copy, which fails instanceof checks against
// the CJS Y.Doc. This CJS implementation uses the same require('yjs') copy
// as the server's Y.Docs.

// Mirrors SCALAR_KEYS / JSON_KEYS in src/lib/collab.js — duplicated here
// because importing from the ESM module would trigger the dual-package hazard.
// `isNew` is intentionally excluded: it's a transient UI flag, never persisted.
const SCALAR_KEYS = ['id', 'type', 'part', 'depth', 'section', 'level', 'revision'];
const JSON_KEYS = ['table', 'ref'];

function blockToYMap(block) {
  const yMap = new Y.Map();
  for (const k of SCALAR_KEYS) {
    if (block[k] !== undefined) yMap.set(k, block[k]);
  }
  const yText = new Y.Text();
  if (typeof block.html === 'string' && block.html.length > 0) {
    yText.insert(0, block.html);
  }
  yMap.set('html', yText);
  for (const k of JSON_KEYS) {
    if (block[k] !== undefined) yMap.set(k, JSON.stringify(block[k]));
  }
  return yMap;
}

/**
 * Seed a Y.Doc with parsed blocks, using CJS Yjs to avoid dual-package hazard.
 * Clears existing content and replaces with the provided blocks.
 *
 * NOTE: Seeds with plain text Y.Text (no formatting attributes) and JSON
 * strings for table/ref. The ESM client's updateYMapFromBlock() will upgrade
 * these to attribute-based shapes and nested CRDT structures on first publish.
 * This is acceptable because seeding is a one-time operation with no
 * concurrent edits.
 *
 * Sub-PR 1d (#47, ADR-0006), issue (d) re-fix. The seed continues to use
 * Y.Text; instead, we clear `schemaVersion` and `migrationPartial` so the
 * server-side broker re-evaluates the room on the next WS upgrade and
 * migrates the seeded Y.Text slots to Y.XmlFragment. Without this clear, a
 * room that already had `schemaVersion=2` from a prior broker run would
 * keep the sentinel after the seed wipes its blocks, and `needsMigration`
 * would short-circuit so the freshly-uploaded Y.Text blocks would never
 * get promoted to v2 substrate.
 *
 * (Why not seed Y.XmlFragment directly? The hand-coded
 * populateYXmlFragmentFromDelta path produced an intermittent client-side
 * "Invalid access: Add Yjs type to a document before reading data." flood
 * that surfaced as a `t.html.startsWith is not a function` ErrorBoundary
 * crash on CI runners — the substrate post-decode behaved as if a child
 * was detached during render. The Y.Text + clear-sentinel approach
 * achieves the same end state, lets the broker do all v1→v2 work, and
 * keeps E2E green.)
 */
function seedRoomFromBlocks(ydoc, blocks) {
  const yOrder = ydoc.getArray('order');
  const yStore = ydoc.getMap('store');
  const yMeta = ydoc.getMap('meta');
  ydoc.transact(() => {
    yOrder.delete(0, yOrder.length);
    for (const id of Array.from(yStore.keys())) yStore.delete(id);
    for (const b of blocks) yStore.set(b.id, blockToYMap(b));
    // One push: a push per id is quadratic in block count inside a transaction.
    yOrder.push(blocks.map((b) => b.id));
    // Clear migration sentinels so the broker re-runs and converts the
    // newly-seeded Y.Text slots to Y.XmlFragment on the next WS upgrade.
    yMeta.delete(SCHEMA_VERSION_KEY);
    yMeta.delete(MIGRATION_PARTIAL_KEY);
  }, 'seed');
}

module.exports = { serializeRoom, seedRoomFromBlocks, serializeLintSidecar };

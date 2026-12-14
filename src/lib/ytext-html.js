/**
 * ytext-html.js — Y.Text deltas ↔ HTML string conversion
 *
 * Receive direction: yTextToHtml converts Y.Text (with formatting
 * attributes) into an HTML string. Retained for migrationPartial rooms
 * whose html slot is still Y.Text — see block-html-store.js for the
 * duck-typed read branch.
 *
 * Nesting order (outermost → innermost): comment → revision → mark → format
 *
 * Sub-PR 1g.6 (#87) note: pm-schema.js split the single `revision` PM
 * MarkType into `revisionAdd / revisionDel / revisionChg`. This module
 * still uses the LEGACY single `revision` attr key on Y.Text deltas. The
 * two formats coexist because they live on different substrates:
 *   - PM-substrate blocks (post-1d Y.XmlFragment) — pmdoc-html.js handles
 *     emission with per-kind keys. Cross-author cross-kind marks render
 *     as nested wrappers.
 *   - Legacy migrationPartial blocks (Y.Text holdouts that failed 1d
 *     migration) — this module handles emission with the legacy single
 *     `revision` key. Multi-kind content is not representable in Y.Text
 *     format, so the layered shape never arises here.
 * Byte-stability for single-author single-kind content is preserved
 * across both paths: both emit the identical HTML for the common case.
 * Mirror change in the file is intentionally minimal — there's nothing
 * in the legacy substrate that the schema split affects.
 */

import { readTextDelta, boundedAttr, checkRenderBudget, chargeRenderBudget } from './ytext-delta.js';
import { safeCssColor } from './css-color.js';

/**
 * Escape special HTML characters in text content.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escape a string for safe interpolation into an HTML attribute value.
 * Prevents attribute injection from untrusted Y.Doc data (e.g. remote peers).
 * @param {string} str
 * @returns {string}
 */
function escapeAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Known mark types — used as allowlist for class name interpolation (defense-in-depth)
const VALID_MARKS = new Set(['rid', 'srf', 'sub', 'eng', 'met', 'tai', 'tst', 'url', 'att', 'comment']);

// All attribute keys that affect tag generation, in nesting order
const NESTING_KEYS = ['comment', 'revision', 'mark', 'bold', 'italic', 'underline'];
// Auxiliary keys that modify how a primary key renders
const AUX_KEYS = ['markOption', 'revisionAuthor', 'revisionAuthorColor', 'commentResolved'];
// Only these keys are read out of peer-written Y.Text (bounded; see ytext-delta.js).
const LEGACY_KEYS = new Set([...NESTING_KEYS, ...AUX_KEYS]);
const isLegacyKey = (key) => LEGACY_KEYS.has(key);

/**
 * Check if two attribute objects produce the same HTML tags.
 * Normalizes falsy values to null so that `false`, `undefined`, and absent
 * keys are treated as equivalent (Yjs may use any of these to represent
 * "attribute removed").
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
function attrsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return (!a || Object.keys(a).length === 0) && (!b || Object.keys(b).length === 0);
  for (const key of NESTING_KEYS) {
    if ((a[key] || null) !== (b[key] || null)) return false;
  }
  for (const key of AUX_KEYS) {
    if ((a[key] || null) !== (b[key] || null)) return false;
  }
  return true;
}

// Y.Text gives an insert the formatting of the text just before it for any
// key the insert does not name, so "<b>a</b>b" would store "b" as bold. Name
// every known key, null where the html has none, so inserted text carries
// exactly its own formatting.
function explicitInsertAttrs(attrs) {
  const out = {};
  for (const key of NESTING_KEYS) out[key] = (attrs && attrs[key]) || null;
  for (const key of AUX_KEYS) out[key] = (attrs && attrs[key]) || null;
  return out;
}

/**
 * Build the opening HTML tag(s) string and matching closing tag(s) string for
 * a given attributes object, in the correct nesting order:
 *   comment → revision → mark → format (bold/italic/underline)
 *
 * @param {object} attrs
 * @returns {{ open: string, close: string }}
 */
function buildTags(attrs) {
  if (!attrs || Object.keys(attrs).length === 0) {
    return { open: '', close: '' };
  }

  const openParts = [];
  const closeParts = [];

  // Layer 1 (outermost): comment
  const commentId = boundedAttr(attrs.comment);
  if (commentId) {
    const cls = attrs.commentResolved ? 'mark-comment-resolved' : 'mark-comment';
    openParts.push(`<span class="${cls}" data-comment-id="${escapeAttr(commentId)}">`);
    closeParts.unshift('</span>');
  }

  // Layer 2: revision
  if (attrs.revision) {
    const rev = attrs.revision;
    const authorColor = safeCssColor(boundedAttr(attrs.revisionAuthorColor));
    const authorId = boundedAttr(attrs.revisionAuthor);
    const styleAttr = authorColor
      ? ` style="--author-color:${escapeAttr(authorColor)}"`
      : '';
    const authorIdAttr = authorId
      ? ` data-author-id="${escapeAttr(authorId)}"`
      : '';

    if (rev === 'add') {
      openParts.push(`<ins class="mark-add"${authorIdAttr}${styleAttr}>`);
      closeParts.unshift('</ins>');
    } else if (rev === 'del') {
      openParts.push(`<del class="mark-del"${authorIdAttr}${styleAttr}>`);
      closeParts.unshift('</del>');
    } else if (rev === 'chg') {
      openParts.push(`<span class="mark-chg"${authorIdAttr}${styleAttr}>`);
      closeParts.unshift('</span>');
    }
  }

  // Layer 3: mark (allowlist prevents class-name injection from malicious peers)
  if (attrs.mark && VALID_MARKS.has(attrs.mark)) {
    const markClass = `mark-${attrs.mark}`;
    const markOption = attrs.mark === 'tai' ? boundedAttr(attrs.markOption) : null;
    const dataOpt = markOption ? ` data-opt="${escapeAttr(markOption)}"` : '';
    openParts.push(`<span class="${markClass}"${dataOpt}>`);
    closeParts.unshift('</span>');
  }

  // Layer 4 (innermost): format — bold, italic, underline
  if (attrs.bold) {
    openParts.push('<b>');
    closeParts.unshift('</b>');
  }
  if (attrs.italic) {
    openParts.push('<i>');
    closeParts.unshift('</i>');
  }
  if (attrs.underline) {
    openParts.push('<u>');
    closeParts.unshift('</u>');
  }

  return {
    open: openParts.join(''),
    close: closeParts.join(''),
  };
}

// Mark class names that map to the `mark` attribute (e.g. mark-rid → 'rid')
const MARK_CLASSES = new Set(['rid', 'srf', 'sub', 'eng', 'met', 'tai', 'tst', 'url', 'att', 'hls']);

/**
 * Extract the `--author-color` CSS custom property value from an inline style string.
 * @param {string} style  e.g. "--author-color:#ff6b6b"
 * @returns {string|null}
 */
function extractAuthorColor(style) {
  if (!style) return null;
  const match = style.match(/--author-color:\s*([^;]+)/);
  return match ? match[1].trim() : null;
}

/**
 * Merge child formatting context into parent context.
 * Child values override parent values on same key.
 * @param {object} parent
 * @param {object} child
 * @returns {object}
 */
function mergeAttrs(parent, child) {
  if (!child || Object.keys(child).length === 0) return parent;
  return { ...parent, ...child };
}

/**
 * Derive formatting attributes contributed by a single DOM element.
 * Returns only the attrs added at this level (not inherited from parent).
 * @param {Element} el
 * @returns {object}
 */
function attrsFromElement(el) {
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  const cls = el.className || '';

  // Skip tag-label spans — they are editor UI injected by syncTagLabels(), not content
  if (cls.includes('tag-label')) return null; // null = skip entire subtree

  const attrs = {};

  // Format tags
  if (tag === 'b' || tag === 'strong') attrs.bold = true;
  if (tag === 'i' || tag === 'em') attrs.italic = true;
  if (tag === 'u') attrs.underline = true;

  // Revision tags
  if (tag === 'ins' && cls.includes('mark-add')) {
    attrs.revision = 'add';
    const authorId = el.getAttribute('data-author-id');
    if (authorId) attrs.revisionAuthor = authorId;
    const color = extractAuthorColor(el.getAttribute('style') || '');
    if (color) attrs.revisionAuthorColor = color;
  } else if (tag === 'del' && cls.includes('mark-del')) {
    attrs.revision = 'del';
    const authorId = el.getAttribute('data-author-id');
    if (authorId) attrs.revisionAuthor = authorId;
    const color = extractAuthorColor(el.getAttribute('style') || '');
    if (color) attrs.revisionAuthorColor = color;
  } else if (cls.includes('mark-chg')) {
    attrs.revision = 'chg';
    const authorId = el.getAttribute('data-author-id');
    if (authorId) attrs.revisionAuthor = authorId;
    const color = extractAuthorColor(el.getAttribute('style') || '');
    if (color) attrs.revisionAuthorColor = color;
  }

  // Comment spans
  if (cls.includes('mark-comment-resolved')) {
    const commentId = el.getAttribute('data-comment-id');
    if (commentId) {
      attrs.comment = commentId;
      attrs.commentResolved = true;
    }
  } else if (cls.includes('mark-comment')) {
    const commentId = el.getAttribute('data-comment-id');
    if (commentId) attrs.comment = commentId;
  }

  // Mark spans: mark-rid, mark-srf, mark-sub, etc.
  if (tag === 'span' && !attrs.revision && !attrs.comment) {
    for (const markType of MARK_CLASSES) {
      if (cls.includes(`mark-${markType}`)) {
        attrs.mark = markType;
        if (markType === 'tai') {
          const opt = el.getAttribute('data-opt');
          if (opt) attrs.markOption = opt;
        }
        break;
      }
    }
  }

  return attrs;
}

/**
 * Walk a DOM subtree recursively, emitting {char, attrs} tuples for every
 * character in text nodes (excluding zero-width spaces \u200B).
 *
 * @param {Node} node         — current DOM node
 * @param {object} parentAttrs — accumulated attrs from ancestor elements
 * @param {Array} result       — output array to push into
 */
function walkNode(node, parentAttrs, result) {
  const TEXT_NODE = 3;
  const ELEMENT_NODE = 1;

  if (node.nodeType === TEXT_NODE) {
    const text = node.nodeValue || '';
    for (const char of text) {
      if (char === '\u200B') continue; // strip zero-width spaces
      result.push({ char, attrs: parentAttrs });
    }
    return;
  }

  if (node.nodeType === ELEMENT_NODE) {
    // <br> emits a newline character carrying parent formatting. Pairs with
    // the \n → <br> conversion in yTextToHtml so Shift+Enter in a
    // contentEditable block round-trips through Y.Text as a visible line break.
    if (node.tagName && node.tagName.toLowerCase() === 'br') {
      result.push({ char: '\n', attrs: parentAttrs });
      return;
    }

    const delta = attrsFromElement(node);
    if (delta === null) return; // skip entire subtree (tag-label)

    const childAttrs = mergeAttrs(parentAttrs, delta);
    for (const child of node.childNodes) {
      walkNode(child, childAttrs, result);
    }
    return;
  }

  // Other node types (comments, etc.) — recurse if they have children
  if (node.childNodes && node.childNodes.length > 0) {
    for (const child of node.childNodes) {
      walkNode(child, parentAttrs, result);
    }
  }
}

/**
 * Parse an HTML string into a flat list of {char, attrs} tuples.
 *
 * Each tuple represents one character from the visible text content, with the
 * merged formatting attributes that apply to it. Used by applyHtmlToYText to
 * diff block HTML against Y.Text state in the publish direction.
 *
 * @param {string} html
 * @returns {Array<{char: string, attrs: object}>}
 */
export function htmlToAttrList(html) {
  if (!html) return [];

  // Parse as text/html using the HTML5 parsing algorithm — lenient by design,
  // so contentEditable quirks like bare <br>, mismatched tags, and unquoted
  // attributes round-trip cleanly instead of producing the parsererror node
  // that strict text/xml parsing emits (which would leak error message text
  // into Y.Text and corrupt R2 on persist).
  //
  // Wrap in <div id="ytext-html-root"> for unambiguous root resolution: in a
  // real browser, parseFromString creates <html><body><div id="..."></div></body>
  // and getElementById returns the div; linkedom places the div as the document
  // element directly but getElementById still resolves it. Either way, walking
  // the children of the resolved root yields the same tree.
  //
  // Named entities (&nbsp;, &mdash;, etc.) are decoded natively by the HTML
  // parser, so the pre-processing dance the text/xml path needed is gone.
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div id="ytext-html-root">${html}</div>`, 'text/html');
  const root = doc.getElementById('ytext-html-root') || doc.body || doc.documentElement;

  const result = [];
  for (const child of root.childNodes) {
    walkNode(child, {}, result);
  }
  return result;
}

/**
 * Read Y.Text delta state into per-character {char, attrs} tuples.
 * Cleans attrs the same way attrsEqual normalizes: only NESTING_KEYS + AUX_KEYS
 * are kept, and falsy values are omitted.
 *
 * @param {import('yjs').Text} yText
 * @returns {Array<{char: string, attrs: object}>}
 */
function yTextToAttrList(yText) {
  const deltas = readTextDelta(yText, isLegacyKey);
  const result = [];
  for (const delta of deltas) {
    const raw = delta.attributes || {};
    // Clean: only keep known keys with truthy values
    const cleaned = {};
    for (const key of NESTING_KEYS) {
      if (raw[key]) cleaned[key] = raw[key];
    }
    for (const key of AUX_KEYS) {
      if (raw[key]) cleaned[key] = raw[key];
    }
    const text = delta.insert;
    if (typeof text !== 'string') {
      // A peer's embed (JSON or a shared type) is one Y.Text position but not
      // iterable text. Keep its slot with a char that never matches, so the
      // diff deletes it (yTextToHtml never renders it) and positions stay put.
      result.push({ char: null, attrs: cleaned });
      continue;
    }
    for (const char of text) {
      result.push({ char, attrs: cleaned });
    }
  }
  return result;
}

// Most cells the LCS table may have (2 bytes each). Text in a slot can be
// written by any peer, so the quadratic table is only built for the region
// left after trimming the common prefix and suffix, and only when that region
// is small enough; a bigger region is replaced as a whole.
const MAX_LCS_CELLS = 4 * 1024 * 1024;

/**
 * Compute LCS (Longest Common Subsequence) diff operations between two
 * character arrays. Returns an array of operations:
 *   { type: 'keep', oldIdx, newIdx }
 *   { type: 'delete', oldIdx }
 *   { type: 'insert', newIdx }
 *
 * The common prefix and suffix are kept without a table, so a change that
 * leaves the characters alone (a formatting-only change) costs O(n). The
 * remaining region uses standard DP with Uint16Array rows when it fits
 * MAX_LCS_CELLS (and the 65535 counter width); otherwise it is deleted and
 * reinserted, which keeps memory and time linear.
 *
 * @param {string[]} oldChars
 * @param {string[]} newChars
 * @returns {Array<{type: string, oldIdx?: number, newIdx?: number}>}
 */
function lcsOps(oldChars, newChars) {
  const oldLen = oldChars.length;
  const newLen = newChars.length;
  let pre = 0;
  while (pre < oldLen && pre < newLen && oldChars[pre] === newChars[pre]) pre++;
  let suf = 0;
  while (
    suf < oldLen - pre && suf < newLen - pre
    && oldChars[oldLen - 1 - suf] === newChars[newLen - 1 - suf]
  ) suf++;

  const ops = [];
  for (let k = 0; k < pre; k++) ops.push({ type: 'keep', oldIdx: k, newIdx: k });

  const m = oldLen - pre - suf;
  const n = newLen - pre - suf;
  if (m > 65535 || n > 65535 || (m + 1) * (n + 1) > MAX_LCS_CELLS) {
    for (let i = 0; i < m; i++) ops.push({ type: 'delete', oldIdx: pre + i });
    for (let j = 0; j < n; j++) ops.push({ type: 'insert', newIdx: pre + j });
  } else if (m > 0 || n > 0) {
    const a = (i) => oldChars[pre + i];
    const b = (j) => newChars[pre + j];
    const table = [];
    for (let i = 0; i <= m; i++) {
      table[i] = new Uint16Array(n + 1);
    }
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        if (a(i - 1) === b(j - 1)) {
          table[i][j] = table[i - 1][j - 1] + 1;
        } else {
          table[i][j] = table[i - 1][j] > table[i][j - 1] ? table[i - 1][j] : table[i][j - 1];
        }
      }
    }

    // Backtrack from table[m][n]
    const mid = [];
    let i = m;
    let j = n;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && a(i - 1) === b(j - 1)) {
        mid.push({ type: 'keep', oldIdx: pre + i - 1, newIdx: pre + j - 1 });
        i--;
        j--;
      } else if (j > 0 && (i === 0 || table[i][j - 1] >= table[i - 1][j])) {
        mid.push({ type: 'insert', newIdx: pre + j - 1 });
        j--;
      } else {
        mid.push({ type: 'delete', oldIdx: pre + i - 1 });
        i--;
      }
    }
    for (let k = mid.length - 1; k >= 0; k--) ops.push(mid[k]);
  }

  for (let k = 0; k < suf; k++) {
    ops.push({ type: 'keep', oldIdx: oldLen - suf + k, newIdx: newLen - suf + k });
  }
  return ops;
}

/**
 * Compute the attribute delta between old and new attrs.
 * Only includes keys that changed. Removed attrs are set to null (Yjs convention).
 * Returns null if no changes.
 *
 * @param {object} oldAttrs
 * @param {object} newAttrs
 * @returns {object|null}
 */
function attrsDelta(oldAttrs, newAttrs) {
  const delta = {};
  let hasChange = false;
  const allKeys = [...NESTING_KEYS, ...AUX_KEYS];
  for (const key of allKeys) {
    const oldVal = oldAttrs[key] || null;
    const newVal = newAttrs[key] || null;
    if (oldVal !== newVal) {
      delta[key] = newVal; // null removes the attribute in Yjs
      hasChange = true;
    }
  }
  return hasChange ? delta : null;
}

// Y.Text positions count UTF-16 code units. A tuple holds one code point
// (two units for a character outside the BMP, such as an emoji) or, for a
// peer embed, char null, which occupies one position.
function unitWidth(tuple) {
  return tuple.char === null ? 1 : tuple.char.length;
}

/**
 * Apply an HTML string to a Y.Text instance using minimal CRDT operations.
 *
 * Diffs the new HTML against the current Y.Text state and emits only the
 * necessary insert/delete/format operations, preserving Y.Text identity
 * and minimizing CRDT overhead.
 *
 * @param {import('yjs').Text} yText
 * @param {string} newHtml
 */
export function applyHtmlToYText(yText, newHtml) {
  // Guard: detached Y.Text (no doc) — return silently
  if (!yText.doc) return;

  let newTuples;
  try {
    newTuples = htmlToAttrList(newHtml || '');
  } catch (err) {
    // Malformed HTML — leave Y.Text untouched rather than corrupting it.
    // The contentEditable still shows the user's input; only Yjs sync skips.
    // eslint-disable-next-line no-console
    console.warn('applyHtmlToYText: skipping update due to parse error', { err: err.message, htmlPreview: String(newHtml || '').slice(0, 200) });
    return;
  }
  const oldTuples = yTextToAttrList(yText);

  // Quick equality check — if both text and attrs match, skip entirely
  if (oldTuples.length === newTuples.length) {
    let identical = true;
    for (let i = 0; i < oldTuples.length; i++) {
      if (oldTuples[i].char !== newTuples[i].char || !attrsEqual(oldTuples[i].attrs, newTuples[i].attrs)) {
        identical = false;
        break;
      }
    }
    if (identical) return;
  }

  // Extract plain chars for LCS
  const oldChars = oldTuples.map(t => t.char);
  const newChars = newTuples.map(t => t.char);

  const ops = lcsOps(oldChars, newChars);

  // Apply ops inside a transaction for atomicity
  yText.doc.transact(() => {
    // pos tracks current position in the Y.Text as we apply mutations
    let pos = 0;

    // Consecutive ops of one kind (and, for keeps and inserts, the same
    // attributes) are applied as one Yjs call, so a change spanning n
    // characters costs O(n) rather than n separate operations.
    let k = 0;
    while (k < ops.length) {
      const op = ops[k];
      if (op.type === 'keep') {
        // Check if formatting changed
        const delta = attrsDelta(oldTuples[op.oldIdx].attrs, newTuples[op.newIdx].attrs);
        const key = delta ? JSON.stringify(delta) : null;
        let len = 1;
        let units = unitWidth(oldTuples[op.oldIdx]);
        while (k + len < ops.length && ops[k + len].type === 'keep') {
          const next = ops[k + len];
          const d = attrsDelta(oldTuples[next.oldIdx].attrs, newTuples[next.newIdx].attrs);
          if ((d ? JSON.stringify(d) : null) !== key) break;
          units += unitWidth(oldTuples[next.oldIdx]);
          len++;
        }
        if (delta) yText.format(pos, units, delta);
        pos += units;
        k += len;
      } else if (op.type === 'delete') {
        let len = 1;
        let units = unitWidth(oldTuples[op.oldIdx]);
        while (k + len < ops.length && ops[k + len].type === 'delete') {
          units += unitWidth(oldTuples[ops[k + len].oldIdx]);
          len++;
        }
        yText.delete(pos, units);
        // pos stays same — next chars shift down
        k += len;
      } else {
        const attrs = explicitInsertAttrs(newTuples[op.newIdx].attrs);
        let str = newTuples[op.newIdx].char;
        let len = 1;
        while (
          k + len < ops.length && ops[k + len].type === 'insert'
          && attrsEqual(newTuples[ops[k + len].newIdx].attrs, attrs)
        ) {
          str += newTuples[ops[k + len].newIdx].char;
          len++;
        }
        // Only pass attrs if non-empty
        const hasAttrs = Object.keys(attrs).length > 0;
        yText.insert(pos, str, hasAttrs ? attrs : undefined);
        pos += str.length;
        k += len;
      }
    }
  });
}

/**
 * Convert a Y.Text instance into an HTML string.
 *
 * Adjacent deltas with identical attributes are merged into a single tag span.
 * HTML entities in text content are escaped.
 *
 * @param {import('yjs').Text} yText
 * @returns {string}
 */
export function yTextToHtml(yText) {
  // Bounded toDelta(): { insert: string, attributes?: object } per run,
  // known keys only. Throws TextDeltaBudgetError over the caps.
  const deltas = readTextDelta(yText, isLegacyKey);
  if (!deltas || deltas.length === 0) return '';
  return deltasToHtml(deltas);
}

/**
 * Re-render HTML through the same parse → {char, attrs} → render path a
 * Y.Text slot takes (seedYTextFromHtml then yTextToHtml), without a Y.Doc.
 * Known formatting survives; any other markup is dropped and all text is
 * escaped, so the result is safe for innerHTML. HTML that fails to parse
 * becomes '' (seedYTextFromHtml seeds nothing in that case).
 *
 * @param {string} html
 * @returns {string}
 */
export function normalizeHtml(html) {
  let tuples;
  try {
    tuples = htmlToAttrList(html || '');
  } catch {
    return '';
  }
  return deltasToHtml(tuples.map((t) => ({ insert: t.char, attributes: t.attrs })));
}

/**
 * Render { insert, attributes } runs to HTML, merging adjacent runs with
 * identical attributes. Text is escaped.
 * @param {Array<{insert: string, attributes?: object}>} deltas
 * @returns {string}
 */
function deltasToHtml(deltas) {
  // Merge adjacent deltas with identical attributes before rendering.
  // This avoids e.g. <b>hello</b><b> world</b> when Yjs splits them.
  const merged = [];
  for (const delta of deltas) {
    // Embeds come back as non-string inserts; coercing a shared type here
    // would run its unbounded toString(). Skip them, as pmdoc-html.js does.
    if (typeof delta.insert !== 'string') continue;
    const attrs = delta.attributes || null;
    const prev = merged[merged.length - 1];
    if (prev && attrsEqual(prev.attributes, attrs)) {
      prev.insert += delta.insert;
    } else {
      merged.push({ insert: delta.insert, attributes: attrs });
    }
  }

  let html = '';
  for (const delta of merged) {
    const attrs = delta.attributes || {};
    const { open, close } = buildTags(attrs);
    // Convert \n to <br> so Y.Text newlines render as visible line breaks
    // in contentEditable. Done after escapeHtml so the inserted markup is
    // not itself re-escaped.
    html += open + escapeHtml(delta.insert).replace(/\n/g, '<br>') + close;
    checkRenderBudget(html.length);
  }
  chargeRenderBudget(html.length);
  return html;
}

/**
 * Seed a detached Y.Text from HTML without requiring a Y.Doc transaction.
 * Used by blockToYMap / tableToYStructure where Y.Text has no doc yet.
 * Parses HTML into {char, attrs} tuples and inserts each run with attributes.
 *
 * @param {import('yjs').Text} yText
 * @param {string} html
 */
export function seedYTextFromHtml(yText, html) {
  let tuples;
  try {
    tuples = htmlToAttrList(html || '');
  } catch (err) {
    // Malformed HTML during seed — emit no characters rather than poisoning
    // the freshly-attached Y.Text with parsererror message text.
    // eslint-disable-next-line no-console
    console.warn('seedYTextFromHtml: skipping seed due to parse error', { err: err.message, htmlPreview: String(html || '').slice(0, 200) });
    return;
  }
  if (tuples.length === 0) return;
  // Group consecutive tuples with identical attrs into runs for efficiency.
  // Track position manually — yText.length returns 0 on detached Y.Text instances.
  let pos = 0;
  let runStart = 0;
  while (runStart < tuples.length) {
    const baseAttrs = tuples[runStart].attrs;
    let runEnd = runStart + 1;
    while (runEnd < tuples.length) {
      if (attrsEqual(tuples[runEnd].attrs, baseAttrs)) runEnd++;
      else break;
    }
    const text = tuples.slice(runStart, runEnd).map(t => t.char).join('');
    yText.insert(pos, text, explicitInsertAttrs(baseAttrs));
    pos += text.length;
    runStart = runEnd;
  }
}

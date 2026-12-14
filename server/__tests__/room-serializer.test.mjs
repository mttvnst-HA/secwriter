/**
 * Tests for server/room-serializer.cjs
 *
 * Uses Node's built-in test runner.
 * Run: node --test server/__tests__/room-serializer.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// DOMParser polyfill MUST load before any ESM that uses it
const require_ = createRequire(import.meta.url);
require_('../dom-polyfill.cjs');

const { serializeRoom, seedRoomFromBlocks, serializeLintSidecar } = require_('../room-serializer.cjs');

/** Build a minimal Y.Doc with a title + txt block and optional metadata. */
async function buildTestDoc() {
  const Y = await import('yjs');
  const ydoc = new Y.Doc();
  const yOrder = ydoc.getArray('order');
  const yStore = ydoc.getMap('store');
  const yMeta = ydoc.getMap('meta');

  ydoc.transact(() => {
    const b1 = new Y.Map();
    b1.set('id', 'b1');
    b1.set('type', 'title');
    b1.set('part', 1);
    b1.set('depth', 0);
    const html1 = new Y.Text();
    html1.insert(0, 'GENERAL');
    b1.set('html', html1);
    yStore.set('b1', b1);

    const b2 = new Y.Map();
    b2.set('id', 'b2');
    b2.set('type', 'txt');
    b2.set('part', 1);
    b2.set('depth', 0);
    b2.set('section', 'b1');
    const html2 = new Y.Text();
    html2.insert(0, 'Test paragraph content.');
    b2.set('html', html2);
    yStore.set('b2', b2);

    yOrder.push(['b1', 'b2']);
    yMeta.set('sectionNumber', '01 00 00');
    yMeta.set('sectionTitle', 'TEST SECTION');
  });

  return ydoc;
}

/**
 * Build a Y.Doc with one Y.XmlFragment-backed block (post-1d substrate).
 *
 * The fragment is constructed by hand against the y-prosemirror shape
 * (paragraph → Y.XmlText with mark attrs), mirroring what the broker
 * produces. This proves that yMapToBlock's Y.XmlFragment branch (Q24/B3)
 * handles the post-migration substrate without coercing to "[object Object]".
 */
async function buildV2Doc() {
  const Y = await import('yjs');
  const ydoc = new Y.Doc();
  const yOrder = ydoc.getArray('order');
  const yStore = ydoc.getMap('store');

  ydoc.transact(() => {
    // Block 1: title with bold + plain text via Y.XmlFragment.
    const b1 = new Y.Map();
    b1.set('id', 'b1');
    b1.set('type', 'title');
    b1.set('part', 1);
    b1.set('depth', 0);
    const xml1 = new Y.XmlFragment();
    const para1 = new Y.XmlElement('paragraph');
    const t1 = new Y.XmlText();
    t1.insert(0, 'GENERAL');
    para1.push([t1]);
    xml1.push([para1]);
    b1.set('html', xml1);
    yStore.set('b1', b1);

    // Block 2: txt with an inline mark-rid + plain text (the y-prosemirror
    // shape: marks live on Y.XmlText insert attrs as { kind, option }).
    const b2 = new Y.Map();
    b2.set('id', 'b2');
    b2.set('type', 'txt');
    b2.set('part', 1);
    b2.set('depth', 0);
    b2.set('section', 'b1');
    const xml2 = new Y.XmlFragment();
    const para2 = new Y.XmlElement('paragraph');
    const t2a = new Y.XmlText();
    t2a.insert(0, 'See ');
    para2.push([t2a]);
    const t2b = new Y.XmlText();
    t2b.insert(0, 'ASTM C33', { inlineMark: { kind: 'rid', option: null } });
    para2.push([t2b]);
    const t2c = new Y.XmlText();
    t2c.insert(0, ' for details.');
    para2.push([t2c]);
    xml2.push([para2]);
    b2.set('html', xml2);
    yStore.set('b2', b2);

    yOrder.push(['b1', 'b2']);
    ydoc.getMap('meta').set('sectionNumber', '01 00 00');
    ydoc.getMap('meta').set('sectionTitle', 'TEST SECTION');
    ydoc.getMap('meta').set('schemaVersion', 2);
  });

  return ydoc;
}

describe('serializeRoom', () => {
  it('produces ydocBytes, secBytes, and commentsJson', async () => {
    const ydoc = await buildTestDoc();
    const result = await serializeRoom(ydoc);

    assert.ok(result.ydocBytes instanceof Uint8Array, 'ydocBytes is Uint8Array');
    assert.ok(result.ydocBytes.length > 0, 'ydocBytes is non-empty');

    assert.ok(result.secBytes instanceof Uint8Array, 'secBytes is Uint8Array');
    assert.ok(result.secBytes.length > 0, 'secBytes is non-empty');

    assert.equal(typeof result.commentsJson, 'string', 'commentsJson is string');
    const parsed = JSON.parse(result.commentsJson);
    assert.equal(parsed.version, 1);
    assert.ok(Array.isArray(parsed.comments));
  });

  it('SEC output contains block text', async () => {
    const ydoc = await buildTestDoc();
    const { secBytes } = await serializeRoom(ydoc);

    // Decode as latin1 (windows-1252 superset) to check text content
    const secText = Buffer.from(secBytes).toString('latin1');
    assert.ok(secText.includes('GENERAL'), 'SEC contains title text');
    assert.ok(secText.includes('Test paragraph content.'), 'SEC contains paragraph text');
    assert.ok(secText.includes('01 00 00'), 'SEC contains section number');
  });

  // #150 — yLint round-trips into lintJson on flush.
  it('includes yLint entries in lintJson', async () => {
    const Y = await import('yjs');
    const ydoc = await buildTestDoc();
    const yLint = ydoc.getMap('lint');
    const fpGood = '0000000000000000000000aa';
    const fpBad  = '0000000000000000000000bb';

    ydoc.transact(() => {
      yLint.set(fpGood, { kind: 'good' });
      yLint.set(fpBad, {
        kind: 'bad',
        g: [{ violation: { ruleId: 'GRAM-X' } }],
        n: [],
        c: [],
      });
    });

    const { lintJson } = await serializeRoom(ydoc);
    assert.equal(typeof lintJson, 'string', 'lintJson is a string when yLint is non-empty');
    const parsed = JSON.parse(lintJson);
    assert.equal(parsed.v, 1);
    assert.ok(parsed.good.includes(fpGood), 'good fingerprint is in payload');
    assert.ok(parsed.bad[fpBad], 'bad fingerprint is in payload');
    assert.equal(parsed.bad[fpBad].g[0].violation.ruleId, 'GRAM-X');
  });

  it('emits lintJson = null when yLint is empty (skips artifact write)', async () => {
    const ydoc = await buildTestDoc();
    const { lintJson } = await serializeRoom(ydoc);
    assert.equal(lintJson, null);
  });

  // Regression: post-review fix — multi-fingerprint `good` strings must
  // round-trip through the client decoder. Pre-fix used `goodParts.join(',')`
  // which produced strings the client's fixed-width slicer silently rejected
  // (good.length % 24 !== 0 with the comma added).
  it('multiple good fingerprints round-trip through client decodeSidecar', async () => {
    const Y = await import('yjs');
    const { decodeSidecar } = await import('../../src/lib/lint-sidecar.js');
    const ydoc = await buildTestDoc();
    const yLint = ydoc.getMap('lint');
    const fpA = 'aaaaaaaaaaaaaaaaaaaaaaaa'; // 24 chars
    const fpB = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const fpC = 'cccccccccccccccccccccccc';

    ydoc.transact(() => {
      yLint.set(fpA, { kind: 'good' });
      yLint.set(fpB, { kind: 'good' });
      yLint.set(fpC, { kind: 'good' });
    });

    const { lintJson } = await serializeRoom(ydoc);
    const parsed = JSON.parse(lintJson);

    // No separator — string length must be exactly N × 24.
    assert.equal(parsed.good.length, 72, 'concatenated without separator');

    // And the client decoder must recover all three.
    const decoded = decodeSidecar(parsed);
    assert.equal(decoded.fingerprints.size, 3, 'all three fingerprints decoded');
    assert.equal(decoded.fingerprints.get(fpA), 'good');
    assert.equal(decoded.fingerprints.get(fpB), 'good');
    assert.equal(decoded.fingerprints.get(fpC), 'good');
  });

  // Regression: post-review fix — bad entries must be projected to { g, n, c }
  // only, not passed through verbatim with the internal `kind: 'bad'` marker.
  it('bad fingerprint entries do not leak internal kind marker', async () => {
    const Y = await import('yjs');
    const ydoc = await buildTestDoc();
    const yLint = ydoc.getMap('lint');
    const fpBad = '0000000000000000000000bb';

    ydoc.transact(() => {
      yLint.set(fpBad, {
        kind: 'bad',
        g: [{ violation: { ruleId: 'GRAM-X' } }],
        n: [],
        c: [],
      });
    });

    const { lintJson } = await serializeRoom(ydoc);
    const parsed = JSON.parse(lintJson);
    assert.ok(parsed.bad[fpBad], 'bad fingerprint present');
    assert.equal(parsed.bad[fpBad].kind, undefined, 'kind discriminator stripped');
    assert.equal(parsed.bad[fpBad].g[0].violation.ruleId, 'GRAM-X');
  });

  // #217 — serializeRoom must walk the CRDT block array exactly once.
  // A second walk (the deleted `.map(b => b.id)` line) doubled the
  // per-block pmFragmentToHtml work for no benefit. yStore.get is hit
  // once per block per walk, so 2 blocks → 2 calls for a single walk.
  it('walks the block store exactly once per flush', async () => {
    const ydoc = await buildTestDoc();
    // serializeRoom reads a private copy of the doc (built with the server's
    // CommonJS yjs), so count gets on any doc's top-level 'store' map other
    // than the live one.
    const proto = require_('yjs').Map.prototype;
    const realGet = proto.get;
    let gets = 0;
    proto.get = function (key) {
      if (this.doc && this.doc !== ydoc && this.doc.share.get('store') === this) gets += 1;
      return realGet.call(this, key);
    };

    try {
      await serializeRoom(ydoc);
    } finally {
      proto.get = realGet;
    }
    assert.equal(gets, 2, 'one walk over 2 blocks; a second walk would be 4');
  });

  it('includes comments in commentsJson', async () => {
    const Y = await import('yjs');
    const ydoc = await buildTestDoc();
    const yComments = ydoc.getMap('comments');

    ydoc.transact(() => {
      const c1 = new Y.Map();
      c1.set('blockId', 'b2');
      c1.set('status', 'open');
      c1.set('highlightText', 'Test paragraph');
      c1.set('createdAt', 1700000000000);
      c1.set('authorId', 'user-1');
      c1.set('authorName', 'Alice');
      c1.set('authorColor', '#ff0000');

      const entries = new Y.Array();
      const e1 = new Y.Map();
      e1.set('id', 'entry-1');
      e1.set('type', 'reply');
      e1.set('authorId', 'user-1');
      e1.set('authorName', 'Alice');
      e1.set('authorColor', '#ff0000');
      e1.set('text', 'Needs revision');
      e1.set('ts', 1700000001000);
      entries.push([e1]);
      c1.set('entries', entries);

      yComments.set('comment-1', c1);
    });

    const { commentsJson } = await serializeRoom(ydoc);
    const parsed = JSON.parse(commentsJson);

    assert.equal(parsed.comments.length, 1, 'one comment');
    assert.equal(parsed.comments[0].blockId, 'b2');
    assert.equal(parsed.comments[0].status, 'open');
    assert.equal(parsed.comments[0].highlightText, 'Test paragraph');
    assert.equal(parsed.comments[0].entries.length, 1);
    assert.equal(parsed.comments[0].entries[0].text, 'Needs revision');
  });
});

// A peer speaking the Yjs protocol directly can store a bare string in a
// block's html slot. It must not reach serializeSEC verbatim (it used to hang
// serializeTbl on an unterminated `<b `, freezing the whole server).
describe('serializeRoom - peer-planted bare-string html slot', () => {
  it('completes and drops the string instead of serializing it', async () => {
    const Y = await import('yjs');
    const ydoc = new Y.Doc();
    const yOrder = ydoc.getArray('order');
    const yStore = ydoc.getMap('store');
    ydoc.transact(() => {
      const b = new Y.Map();
      b.set('id', 'p1');
      b.set('type', 'tbl');
      b.set('part', 1);
      b.set('depth', 1);
      b.set('html', '<b>PLANTED<b class="x');
      yStore.set('p1', b);
      yOrder.push(['p1']);
    });
    const { secBytes } = await serializeRoom(ydoc);
    const secText = Buffer.from(secBytes).toString('latin1');
    assert.ok(secText.includes('<TBL>'));
    assert.ok(!secText.includes('PLANTED'), 'bare-string html must be treated as empty');
  });
});

// A peer can set a block's depth to any finite number. serializeSEC emits one
// </SPT> per depth unit, so 1e300 never finished and 1e8 exhausted the heap.
describe('serializeRoom - peer-planted out-of-range block scalars', () => {
  const EXTREMES = [1e300, -1e300, 1e8, -1e8, 2.5, -3, '1e300', true, null];

  it('clamps or drops part/depth/level before they reach serializeSEC', async () => {
    const Y = await import('yjs');
    const { yBlocksToArray } = await import('../../src/lib/collab.js');
    const ydoc = new Y.Doc();
    const yOrder = ydoc.getArray('order');
    const yStore = ydoc.getMap('store');
    ydoc.transact(() => {
      EXTREMES.forEach((v, i) => {
        const b = new Y.Map();
        b.set('id', `x${i}`);
        b.set('type', i % 2 ? 'oli' : 'title');
        b.set('part', v);
        b.set('depth', v);
        b.set('level', v);
        b.set('html', new Y.Text());
        yStore.set(`x${i}`, b);
        yOrder.push([`x${i}`]);
      });
    });
    for (const b of yBlocksToArray(yOrder, yStore)) {
      for (const [k, [min, max]] of [['part', [0, 99]], ['depth', [0, 6]], ['level', [1, 4]]]) {
        if (b[k] === undefined) continue;
        assert.ok(Number.isInteger(b[k]) && b[k] >= min && b[k] <= max, `${k}=${b[k]}`);
      }
    }
    const start = Date.now();
    const { secBytes } = await serializeRoom(ydoc);
    assert.ok(Date.now() - start < 3000);
    const spt = Buffer.from(secBytes).toString('latin1').match(/<\/?SPT>/g) || [];
    assert.ok(spt.length <= 2 * 6 * EXTREMES.length, `${spt.length} SPT lines`);
  });

  it('serializeSEC bounds SPT output for any depth (browser export path)', async () => {
    const { serializeSEC } = await import('../../src/lib/sec-serializer.js');
    for (const depth of [...EXTREMES, Infinity, -Infinity, NaN, undefined, 'x']) {
      const xml = serializeSEC([
        { id: 't', type: 'title', part: 1, depth, html: 'T' },
        { id: 'c', type: 'txt', part: 1, depth: -1e300, html: 'C' },
        { id: 't2', type: 'title', part: 1, depth, html: 'T2' },
      ], { sectionNumber: '01 00 00', sectionTitle: 'X' });
      const opens = (xml.match(/<SPT>/g) || []).length;
      const closes = (xml.match(/<\/SPT>/g) || []).length;
      assert.ok(opens <= 2 && closes <= 2 * 6, `depth=${String(depth)}: ${opens}/${closes}`);
    }
  });
});

// Sub-PR 1d (#47, ADR-0006) — Q24/B3: yMapToBlock branches on
// Y.XmlFragment so post-migration .SEC flushes don't silently coerce
// String(yXmlFragment) into the export.
describe('serializeRoom — Y.XmlFragment substrate (1d)', () => {
  it('produces non-empty .SEC bytes for a Y.XmlFragment-backed doc', async () => {
    const ydoc = await buildV2Doc();
    const result = await serializeRoom(ydoc);
    assert.ok(result.secBytes instanceof Uint8Array);
    assert.ok(result.secBytes.length > 0);
  });

  it('SEC export contains block text drawn through pmFragmentToHtml', async () => {
    const ydoc = await buildV2Doc();
    const { secBytes } = await serializeRoom(ydoc);
    const secText = Buffer.from(secBytes).toString('latin1');
    assert.ok(secText.includes('GENERAL'), 'title text from Y.XmlFragment block 1');
    assert.ok(secText.includes('See '), 'plain prefix from Y.XmlFragment block 2');
    assert.ok(secText.includes('ASTM C33'), 'inline-mark text from Y.XmlFragment block 2');
    assert.ok(secText.includes(' for details.'), 'plain suffix from Y.XmlFragment block 2');
    // Crucial Q24/B3 negative assertion: the export does NOT contain the
    // coerced "[object Object]" or empty-string artifact of a missing branch.
    assert.ok(!secText.includes('[object Object]'),
      'yMapToBlock must not coerce Y.XmlFragment via String(); the html branch is missing.');
  });

  it('round-trips an inline mark span (mark-rid) through to .SEC bytes', async () => {
    const ydoc = await buildV2Doc();
    const { secBytes } = await serializeRoom(ydoc);
    const secText = Buffer.from(secBytes).toString('latin1');
    // SEC writer emits inline marks as the corresponding SGML tag (e.g. RID).
    // The exact SGML shape is owned by sec-serializer.js; here we just assert
    // the text content is recoverable from the Y.XmlFragment via the new
    // branch — proof that pmFragmentToHtml produced an html string the
    // serializer could parse.
    assert.ok(secText.includes('ASTM C33'));
  });

  it('handles a mixed-substrate doc (migrationPartial leftover)', async () => {
    // Half v1 (Y.Text) + half v2 (Y.XmlFragment). Both branches must fire
    // in the same flush.
    const Y = await import('yjs');
    const ydoc = new Y.Doc();
    const yOrder = ydoc.getArray('order');
    const yStore = ydoc.getMap('store');
    ydoc.transact(() => {
      // v2 block
      const b1 = new Y.Map();
      b1.set('id', 'b1');
      b1.set('type', 'title');
      b1.set('part', 1);
      b1.set('depth', 0);
      const xml = new Y.XmlFragment();
      const para = new Y.XmlElement('paragraph');
      const yt = new Y.XmlText();
      yt.insert(0, 'V2 TITLE');
      para.push([yt]);
      xml.push([para]);
      b1.set('html', xml);
      yStore.set('b1', b1);

      // v1 block
      const b2 = new Y.Map();
      b2.set('id', 'b2');
      b2.set('type', 'txt');
      b2.set('part', 1);
      b2.set('depth', 0);
      const yText = new Y.Text();
      yText.insert(0, 'v1 legacy paragraph');
      b2.set('html', yText);
      yStore.set('b2', b2);

      yOrder.push(['b1', 'b2']);
      ydoc.getMap('meta').set('migrationPartial', true);
    });

    const { secBytes } = await serializeRoom(ydoc);
    const secText = Buffer.from(secBytes).toString('latin1');
    assert.ok(secText.includes('V2 TITLE'), 'Y.XmlFragment branch fired');
    assert.ok(secText.includes('v1 legacy paragraph'), 'Y.Text branch fired');
    assert.ok(!secText.includes('[object Object]'));
  });
});

// PR #51 review (issue d) — regression. seedRoomFromBlocks (called from
// the HTTP /upload handler) was creating Y.Text html slots, which after
// migration leaves brand-new uploaded blocks stranded as v1 substrate
// inside an otherwise-v2 room. needsMigration short-circuits on the
// schemaVersion=2 sentinel so the broker never re-runs to convert them.
// Same bug class as fix #2 in commit 4fbc706 (blockToYMap in collab.js).
// PR #51 review (issue d) — regression. The seed path strands uploaded
// blocks as v1 (Y.Text) but MUST clear the migration sentinels so the
// broker re-runs on the next WS upgrade and promotes them to Y.XmlFragment.
// Without this, a room that previously stamped schemaVersion=2 keeps the
// sentinel after seed-wipe, needsMigration short-circuits, and the
// freshly-seeded Y.Text slots stay v1 forever in an otherwise-v2 room.
//
// (We tried seeding Y.XmlFragment directly via populateYXmlFragmentFromDelta
// — the hand-coded paragraph+YXmlText shape passed unit tests but produced
// a client-side "Invalid access" flood under CI's slower-runner timing,
// crashing the editor with `t.html.startsWith is not a function`. Y.Text +
// clear-sentinels is the simpler, broker-driven path and keeps E2E green.)
describe('seedRoomFromBlocks — broker re-run via cleared sentinels (1d, issue d)', () => {
  const Y = require_('yjs');

  it('clears yMeta.schemaVersion and yMeta.migrationPartial on seed', () => {
    const ydoc = new Y.Doc();
    ydoc.getArray('order');
    ydoc.getMap('store');
    const yMeta = ydoc.getMap('meta');
    // Pretend the broker had previously stamped this room as v2.
    yMeta.set('schemaVersion', 2);
    yMeta.set('migrationPartial', false);

    seedRoomFromBlocks(ydoc, [
      { id: 'b1', type: 'title', part: 1, depth: 0, html: 'GENERAL' },
      { id: 'b2', type: 'txt', part: 1, depth: 0, section: 'b1', html: 'Body.' },
    ]);

    assert.strictEqual(yMeta.get('schemaVersion'), undefined,
      'schemaVersion must be cleared so the broker re-evaluates the seeded doc');
    assert.strictEqual(yMeta.get('migrationPartial'), undefined,
      'migrationPartial must be cleared too');
  });

  it('seeds Y.Text slots that needsMigration() detects (so the broker promotes them)', () => {
    const { needsMigration } = require_('../migrate-pm-substrate.cjs');
    const ydoc = new Y.Doc();
    ydoc.getArray('order');
    ydoc.getMap('store');
    ydoc.getMap('meta').set('schemaVersion', 2);

    seedRoomFromBlocks(ydoc, [
      { id: 'b1', type: 'title', part: 1, depth: 0, html: 'SEEDED' },
    ]);

    // After seed, the doc looks like a v1 room with Y.Text slots and
    // no sentinel. The broker's needsMigration must return true so the
    // next WS upgrade promotes everything to Y.XmlFragment.
    const slot = ydoc.getMap('store').get('b1').get('html');
    assert.strictEqual(typeof slot.toDelta, 'function',
      'seed leaves slots as Y.Text (broker promotes to Y.XmlFragment on upgrade)');
    assert.strictEqual(needsMigration(ydoc), true);
  });

  it('seeded content survives the roundtrip through serializeRoom', async () => {
    const ydoc = new Y.Doc();
    ydoc.getArray('order');
    ydoc.getMap('store');
    ydoc.getMap('meta').set('sectionNumber', '01 00 00');
    ydoc.getMap('meta').set('sectionTitle', 'SEED TEST');

    seedRoomFromBlocks(ydoc, [
      { id: 'b1', type: 'title', part: 1, depth: 0, html: 'SEEDED TITLE' },
      { id: 'b2', type: 'txt', part: 1, depth: 0, section: 'b1', html: 'Seeded body text.' },
    ]);

    const { secBytes } = await serializeRoom(ydoc);
    const secText = Buffer.from(secBytes).toString('latin1');
    assert.ok(secText.includes('SEEDED TITLE'), 'title content survived');
    assert.ok(secText.includes('Seeded body text'), 'body content survived');
    assert.ok(!secText.includes('[object Object]'),
      'no coerced-object leakage');
  });
});

// Task 15 (#140) — serializeLintSidecar v2: yLintIgnored + yLintMutedNlp
describe('serializeLintSidecar — v2 ignored', () => {
  const Y = require_('yjs');

  it('emits v2 when yLintIgnored has entries', () => {
    const ydoc = new Y.Doc();
    const yLintIgnored = ydoc.getMap('lintIgnored');
    yLintIgnored.set('k1', { ruleId: 'R', blockHash: 'bh', match: 'm', ts: 1, authorId: 'a' });
    const yLintMutedNlp = ydoc.getMap('lintMutedNlp');
    const payload = serializeLintSidecar(ydoc.getMap('lint'), yLintIgnored, yLintMutedNlp, []);
    assert.equal(payload.v, 2);
    assert.equal(payload.ignoredFindings.length, 1);
  });

  it('emits v1 when yLintIgnored + yLintMutedNlp are empty', () => {
    const ydoc = new Y.Doc();
    const payload = serializeLintSidecar(
      ydoc.getMap('lint'),
      ydoc.getMap('lintIgnored'),
      ydoc.getMap('lintMutedNlp'),
      [],
    );
    assert.equal(payload.v, 1);
  });

  it('preserves tombstones in v2 output', () => {
    const ydoc = new Y.Doc();
    const yLintIgnored = ydoc.getMap('lintIgnored');
    yLintIgnored.set('k1', { ruleId: 'R', blockHash: 'bh', match: 'm', ts: 1, authorId: 'a', tombstone: true });
    const payload = serializeLintSidecar(
      ydoc.getMap('lint'),
      yLintIgnored,
      ydoc.getMap('lintMutedNlp'),
      [],
    );
    assert.equal(payload.ignoredFindings[0].tombstone, true);
  });

  it('emits v2 when yLintMutedNlp has entries (ignoredFindings empty)', () => {
    const ydoc = new Y.Doc();
    const yLintMutedNlp = ydoc.getMap('lintMutedNlp');
    yLintMutedNlp.set('NLP-passive', { ts: 1234, authorId: 'u1' });
    const payload = serializeLintSidecar(
      ydoc.getMap('lint'),
      ydoc.getMap('lintIgnored'),
      yLintMutedNlp,
      [],
    );
    assert.equal(payload.v, 2);
    assert.equal(payload.ignoredFindings.length, 0);
    assert.equal(payload.mutedNlpRules.length, 1);
    assert.equal(payload.mutedNlpRules[0].ruleId, 'NLP-passive');
  });

  it('sorts ignoredFindings by ignoreKey and mutedNlpRules by ruleId', () => {
    const ydoc = new Y.Doc();
    const yLintIgnored = ydoc.getMap('lintIgnored');
    yLintIgnored.set('z-key', { ruleId: 'R1', blockHash: 'bh', match: 'm', ts: 1, authorId: 'a' });
    yLintIgnored.set('a-key', { ruleId: 'R2', blockHash: 'bh', match: 'm', ts: 2, authorId: 'b' });
    const payload = serializeLintSidecar(
      ydoc.getMap('lint'),
      yLintIgnored,
      ydoc.getMap('lintMutedNlp'),
      [],
    );
    assert.equal(payload.ignoredFindings[0].ignoreKey, 'a-key');
    assert.equal(payload.ignoredFindings[1].ignoreKey, 'z-key');
  });
});

describe('serializeRoom - REF block from a server (CJS yjs) document', () => {
  it('exports every Y.Map entry, skipping entries of other types', async () => {
    // CJS yjs, as the server's documents use. yref-crdt.js imports the ESM
    // build, so an `instanceof` check there fails and dropped every entry.
    const Y = require_('yjs');
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      const b = new Y.Map();
      ydoc.getMap('store').set('r1', b);
      b.set('id', 'r1');
      b.set('type', 'ref');
      b.set('part', 1);
      b.set('depth', 0);
      b.set('html', new Y.Text());
      const ref = new Y.Map();
      b.set('ref', ref);
      const org = new Y.Text();
      ref.set('org', org);
      org.insert(0, 'ASTM INTERNATIONAL');
      const entries = new Y.Array();
      ref.set('entries', entries);
      const entry = (rid, rtl) => {
        const m = new Y.Map();
        const ridText = new Y.Text();
        const rtlText = new Y.Text();
        ridText.insert(0, rid);
        rtlText.insert(0, rtl);
        m.set('rid', ridText);
        m.set('rtl', rtlText);
        return m;
      };
      entries.push([entry('ASTM C33', 'Concrete Aggregates'), new Y.Array(), entry('ASTM D2487', 'Classification of Soils')]);
      ydoc.getArray('order').push(['r1']);
    });

    const { secBytes } = await serializeRoom(ydoc);
    const secText = Buffer.from(secBytes).toString('latin1');
    assert.ok(secText.includes('<ORG>ASTM INTERNATIONAL</ORG>'));
    assert.ok(secText.includes('<RID>ASTM C33</RID>'));
    assert.ok(secText.includes('<RTL>Concrete Aggregates</RTL>'));
    assert.ok(secText.includes('<RID>ASTM D2487</RID>'));
    assert.ok(secText.includes('<RTL>Classification of Soils</RTL>'));
    assert.equal(secText.match(/<RID>/g).length, 2);
  });
});

describe('serializeRoom - store slots that are not a Y.Map', () => {
  it('skips the bad slots and still exports the valid blocks', async () => {
    const Y = require_('yjs');
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      const store = ydoc.getMap('store');
      const b = new Y.Map();
      store.set('b1', b);
      b.set('id', 'b1');
      b.set('type', 'txt');
      b.set('part', 1);
      b.set('depth', 0);
      const html = new Y.Text();
      b.set('html', html);
      html.insert(0, 'Valid block text.');
      // A peer chooses each slot's type; none of these is a block map.
      store.set('s1', 'x');
      store.set('s2', 42);
      store.set('s3', new Y.Array());
      store.set('s4', new Y.Text('t'));
      store.set('s5', new Y.XmlFragment());
      store.set('s6', { id: 's6', type: 'txt' });
      ydoc.getArray('order').push(['s1', 's2', 'b1', 's3', 's4', 's5', 's6']);
    });

    const { secBytes } = await serializeRoom(ydoc);
    assert.ok(Buffer.from(secBytes).toString('latin1').includes('Valid block text.'));
  });
});

describe('serializeRoom - raw table/ref strings are bounded before parsing', () => {
  const Y = require_('yjs');
  const build = (setSlot) => {
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      const b = new Y.Map();
      ydoc.getMap('store').set('x1', b);
      b.set('id', 'x1');
      b.set('part', 1);
      b.set('depth', 0);
      b.set('html', new Y.Text());
      setSlot(b);
      ydoc.getArray('order').push(['x1']);
    });
    return ydoc;
  };
  const legacyTable = (text) => (b) => {
    b.set('type', 'table');
    b.set('table', JSON.stringify({ columns: 1, rows: [[{ text, colspan: 1 }]] }));
  };
  const legacyRef = (rid) => (b) => {
    b.set('type', 'ref');
    b.set('ref', JSON.stringify({ org: 'ASTM', entries: [{ rid, rtl: 'Title' }] }));
  };
  const bareStringRef = (org) => (b) => {
    b.set('type', 'ref');
    const ref = new Y.Map();
    b.set('ref', ref);
    ref.set('org', org);
    ref.set('entries', new Y.Array());
  };

  it('fails fast on deeply nested markup or DOM floods in each raw slot', async () => {
    const deep = '<span>'.repeat(300_000) + 'x'; // 1.8 MB, under the slot budget
    for (const setSlot of [legacyTable(deep), legacyRef(deep), bareStringRef(deep)]) {
      const t0 = Date.now();
      await assert.rejects(serializeRoom(build(setSlot)), /nested more than 64 levels/);
      assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    }
    // Just under the 2 MB slot budget each: bare `&` (rewritten to `&amp;`),
    // character references and empty elements, in every raw slot and as
    // rendered block html (text of `&` renders to `&amp;` entities).
    const fill = (unit) => unit.repeat(Math.floor((2 * 1024 * 1024 - 64) / unit.length));
    const floods = [fill('&'), fill('&#38;'), fill('<x/>')];
    const renderedHtml = (b) => {
      b.set('type', 'txt');
      b.get('html').insert(0, '&'.repeat(400_000)); // renders as 2 MB of &amp;
    };
    const cases = floods.flatMap((f) => [legacyTable(f), legacyRef(f), bareStringRef(f)]);
    for (const setSlot of [...cases, renderedHtml]) {
      const t0 = Date.now();
      await assert.rejects(serializeRoom(build(setSlot)), /more than 200000 DOM nodes/);
      assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    }
    // The store total is bounded too: strings each under the limit add up.
    const part = '&#38;'.repeat(60_000); // 3 nodes per reference: ~180,000 each
    await assert.rejects(serializeRoom(build((b) => {
      b.set('type', 'table');
      b.set('table', JSON.stringify({ columns: 3, rows: [[{ text: part }, { text: part }, { text: part }]] }));
    })), /store would build more than 400000 DOM nodes/);
    await serializeRoom(build((b) => {
      b.set('type', 'table');
      b.set('table', JSON.stringify({ columns: 2, rows: [[{ text: part }, { text: part }]] }));
    }));
  });

  it('charges raw strings to the render budget', async () => {
    const big = 'a'.repeat(2 * 1024 * 1024 + 1);
    for (const setSlot of [legacyTable(big), legacyRef(big), bareStringRef(big)]) {
      await assert.rejects(serializeRoom(build(setSlot)), /exceeds budget/);
    }
  });

  it('still exports shallow legacy table and ref strings', async () => {
    // The largest reference section on the store path (~48,000 DOM nodes).
    const { readFileSync } = await import('node:fs');
    const { parseSEC } = await import('../../src/lib/sec-parser.js');
    const { decodeWindows1252 } = await import('../../src/lib/encoding.js');
    const { migrateRoom } = require_('../migrate-pm-substrate.cjs');
    const file = new URL('../../reference/UFGS_M/23 52 33.02 20.SEC', import.meta.url);
    const ydoc = new Y.Doc();
    seedRoomFromBlocks(ydoc, parseSEC(decodeWindows1252(readFileSync(file))));
    migrateRoom(ydoc);
    assert.ok((await serializeRoom(ydoc)).secBytes.length > 100_000);
    const mark = '<span class="mark-rid">ASTM C33</span>';
    const t = Buffer.from((await serializeRoom(build(legacyTable(mark)))).secBytes).toString('latin1');
    assert.ok(t.includes('<RID>ASTM C33</RID>'));
    // Many hard breaks (rendered as bare <br>) are not nesting.
    const lines = Array.from({ length: 200 }, (_, i) => `line${i}`).join('<br>');
    const l = Buffer.from((await serializeRoom(build(legacyTable(lines)))).secBytes).toString('latin1');
    assert.ok(l.includes('line199'));
    const r = Buffer.from((await serializeRoom(build(legacyRef('ASTM D2487')))).secBytes).toString('latin1');
    assert.ok(r.includes('<RID>ASTM D2487</RID>'));
  });

  it('charges empty-table markup so wide empty tables cannot amplify the store', async () => {
    // Peer path: legacy JSON tables declaring the column cap with one empty row.
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      const ids = [];
      for (let i = 0; i < 5_000; i++) {
        const b = new Y.Map();
        ydoc.getMap('store').set(`t${i}`, b);
        b.set('id', `t${i}`); b.set('type', 'table'); b.set('part', 1); b.set('depth', 0);
        b.set('table', '{"columns":256,"rows":[[]]}');
        ids.push(`t${i}`);
      }
      ydoc.getArray('order').push(ids);
    });
    // Upload path: many minimal TAB elements with a large COLUMNCOUNT.
    const { parseSEC } = await import('../../src/lib/sec-parser.js');
    const tab = '<TAB><WBK><TDA COLUMNCOUNT="256"><ROW></ROW></TDA></WBK></TAB>';
    const uploaded = new Y.Doc();
    seedRoomFromBlocks(uploaded, parseSEC(
      `<SEC><PRT><TTL>PART 1 GENERAL</TTL><SPT><TTL>T</TTL>${tab.repeat(5_000)}</SPT></PRT></SEC>`,
    ));
    for (const doc of [ydoc, uploaded]) {
      assert.ok(Y.encodeStateAsUpdate(doc).byteLength < 8 * 1024 * 1024);
      const t0 = Date.now();
      await assert.rejects(serializeRoom(doc), /exceeds budget/);
      assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    }
  });

  it('still round-trips the widest reference table (18 columns)', async () => {
    const { readFileSync } = await import('node:fs');
    const { parseSEC } = await import('../../src/lib/sec-parser.js');
    const src = new TextDecoder('windows-1252').decode(
      readFileSync(new URL('../../reference/UFGS_M/40 05 13.SEC', import.meta.url)),
    );
    const ydoc = new Y.Doc();
    seedRoomFromBlocks(ydoc, parseSEC(src));
    const out = Buffer.from((await serializeRoom(ydoc)).secBytes).toString('latin1');
    const wide = (s) => s.match(/<TDA COLUMNCOUNT="18"[\s\S]*?<\/TDA>/)?.[0] ?? '';
    const cells = (s) => (s.match(/<CEL[ >\/]/g) || []).length;
    assert.ok(wide(src));
    assert.equal(wide(out).match(/<COL /g)?.length, 18);
    assert.equal(cells(wide(out)), cells(wide(src)));
  });
});

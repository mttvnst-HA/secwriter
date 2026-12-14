/**
 * migrate-pm-substrate structural limits: converting a Y.Text slot full of
 * line breaks must be linear and the number of Y nodes created bounded,
 * per block and per room. Separate file because migrate-pm-substrate.test.mjs
 * is at its 30-test cap (tools/check-doc-counts.mjs).
 *
 * Run: node --test server/__tests__/migrate-pm-substrate-limits.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../dom-polyfill.cjs');
const Y = require('yjs');

const {
  migrateRoom,
  buildYXmlFragmentFromYText,
  exceedsMigrationLimits,
  SCHEMA_VERSION_KEY,
  SCHEMA_V2,
  MIGRATION_PARTIAL_KEY,
} = require('../migrate-pm-substrate.cjs');

function docWithBlocks(htmls) {
  const ydoc = new Y.Doc();
  const yStore = ydoc.getMap('store');
  ydoc.transact(() => {
    htmls.forEach((html, i) => {
      const yMap = new Y.Map();
      yStore.set(`n${i}`, yMap);
      const yText = new Y.Text();
      yMap.set('html', yText);
      yText.insert(0, html);
    });
  });
  return ydoc;
}

describe('migrateRoom structural limits', () => {
  it('converts a block with many line breaks in linear time, output intact', async () => {
    // Pre-fix, 20k breaks took ~65 s (one O(n) push per child). The helper
    // itself is uncapped, so this pins linearity above the migrateRoom cap.
    const big = docWithBlocks(['a\n'.repeat(20000)]).getMap('store').get('n0').get('html');
    const t0 = Date.now();
    const scratch = buildYXmlFragmentFromYText(big, {});
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3000, `conversion took ${elapsed} ms`);
    assert.strictEqual(scratch.toArray()[0].length, 40000);

    const n = 4000;
    const ydoc = docWithBlocks(['a\n'.repeat(n) + 'end']);
    const result = migrateRoom(ydoc);
    assert.strictEqual(result.migrationPartial, false);
    const yXml = ydoc.getMap('store').get('n0').get('html');
    assert.ok(yXml instanceof Y.XmlFragment);
    const para = yXml.toArray()[0].toArray();
    assert.strictEqual(para.length, 2 * n + 1);
    assert.strictEqual(para[1].nodeName, 'hard_break');
    assert.strictEqual(para[2 * n].toDelta()[0].insert, 'end');
    const { pmFragmentToHtml } = await import('../../src/lib/pmdoc-html.js');
    assert.strictEqual(pmFragmentToHtml(yXml), 'a<br>'.repeat(n) + 'end');
  });

  it('leaves an over-limit block as Y.Text and sets migrationPartial', () => {
    const ydoc = docWithBlocks(['ok', '\n'.repeat(50000)]);
    const t0 = Date.now();
    const result = migrateRoom(ydoc);
    assert.ok(Date.now() - t0 < 3000);
    assert.strictEqual(result.migrationPartial, true);
    assert.strictEqual(result.migratedCount, 1);
    const yStore = ydoc.getMap('store');
    assert.ok(yStore.get('n0').get('html') instanceof Y.XmlFragment);
    const big = yStore.get('n1').get('html');
    assert.ok(big instanceof Y.Text, 'over-limit slot keeps its Y.Text');
    assert.strictEqual(big.length, 50000);
    const yMeta = ydoc.getMap('meta');
    assert.strictEqual(yMeta.get(MIGRATION_PARTIAL_KEY), true);
    assert.notStrictEqual(yMeta.get(SCHEMA_VERSION_KEY), SCHEMA_V2);
  });

  it('caps the total nodes created across a room', () => {
    // 30 blocks of 4000 breaks: each under the block cap, total over the room cap.
    const ydoc = docWithBlocks(Array.from({ length: 30 }, () => '\n'.repeat(4000)));
    const t0 = Date.now();
    const result = migrateRoom(ydoc);
    assert.ok(Date.now() - t0 < 3000);
    assert.strictEqual(result.migrationPartial, true);
    assert.ok(result.migratedCount > 0 && result.migratedCount < 30);
  });

  it('reads legacy Y.Text deltas bounded: unknown keys ignored, run cap and attribute-bomb fail the block', () => {
    // Pre-fix, toDelta() copied every active attribute into every run
    // (runs x keys, quadratic here); it must no longer be called.
    const ydoc = docWithBlocks(['x'.repeat(2000), '', 'z'.repeat(2000)]);
    const yStore = ydoc.getMap('store');
    ydoc.transact(() => {
      // A few unknown keys, within budget: ignored, block migrates.
      const t = yStore.get('n0').get('html');
      for (let i = 0; i < 2000; i += 2) t.format(i, 1, { [`k${i}`]: true });
      t.format(0, 3, { bold: true });
      t.toDelta = () => { throw new Error('unbounded toDelta() called'); };
      // Run cap.
      yStore.get('n1').get('html').applyDelta(Array.from({ length: 50002 }, (_, i) => (
        i % 2 ? { insert: 'y', attributes: { italic: true } } : { insert: 'y' })));
      // 2000 simultaneously active unknown keys: over the attribute budget
      // even though none of them is rendered.
      const bomb = yStore.get('n2').get('html');
      for (let i = 0; i < 2000; i++) bomb.format(i, 2000 - i, { [`k${i}`]: true });
      bomb.toDelta = () => { throw new Error('unbounded toDelta() called'); };
    });
    const t0 = Date.now();
    const result = migrateRoom(ydoc);
    assert.ok(Date.now() - t0 < 3000, `migration took ${Date.now() - t0} ms`);
    assert.strictEqual(result.migratedCount, 1);
    assert.strictEqual(result.migrationPartial, true);
    assert.ok(yStore.get('n0').get('html') instanceof Y.XmlFragment);
    assert.ok(yStore.get('n1').get('html') instanceof Y.Text, 'over-cap slot keeps its Y.Text');
    assert.ok(yStore.get('n2').get('html') instanceof Y.Text, 'attribute-bomb slot keeps its Y.Text');
  });

  it('drops oversized or non-string mark values instead of copying them per run', () => {
    // One huge value under one format, split into thousands of runs, used to
    // be copied into every run (encoded size = runs x value length).
    const cases = [
      { revision: 'add', revisionAuthor: 'x'.repeat(100000), revisionAuthorColor: ['c'] },
      { mark: 'tai', markOption: 'o'.repeat(100000) },
      { comment: Array(20000).fill('yy') },
    ];
    for (const attrs of cases) {
      const ydoc = new Y.Doc();
      ydoc.transact(() => {
        const yMap = new Y.Map();
        ydoc.getMap('store').set('n0', yMap);
        const yText = new Y.Text();
        yMap.set('html', yText);
        yText.insert(0, 'a\n'.repeat(2000), attrs);
      });
      const before = Y.encodeStateAsUpdate(ydoc).length;
      const result = migrateRoom(ydoc);
      const after = Y.encodeStateAsUpdate(ydoc).length;
      assert.strictEqual(result.migrationPartial, false);
      assert.ok(after < 2 * before + 200000, `encoded ${before} -> ${after}`);
      const run = ydoc.getMap('store').get('n0').get('html').toArray()[0].toArray()[0];
      const a = run.toDelta()[0].attributes || {};
      if (attrs.revision) assert.deepStrictEqual(a.revisionAdd, { authorId: null, authorColor: null });
      if (attrs.mark) assert.deepStrictEqual(a.inlineMark, { kind: 'tai', option: null });
      if (attrs.comment) assert.strictEqual(a.comment, undefined);
    }
  });

  it('caps repeated mark bytes per block and per room, keeping Y.Text over budget', () => {
    const attrs = { revision: 'add', revisionAuthor: 'a'.repeat(256), revisionAuthorColor: 'c'.repeat(256) };
    const docWithMarkedBlocks = (count, lines) => {
      const ydoc = new Y.Doc();
      ydoc.transact(() => {
        for (let i = 0; i < count; i++) {
          const yMap = new Y.Map();
          ydoc.getMap('store').set(`n${i}`, yMap);
          const yText = new Y.Text();
          yMap.set('html', yText);
          yText.insert(0, 'a\n'.repeat(lines), attrs);
        }
      });
      return ydoc;
    };
    // One block: 4000 runs x ~560 bytes of marks is over the block budget.
    const one = docWithMarkedBlocks(1, 4000);
    const r1 = migrateRoom(one);
    assert.strictEqual(r1.migrationPartial, true);
    assert.ok(one.getMap('store').get('n0').get('html') instanceof Y.Text);
    // Ten blocks of 1000 runs: each under the block budget, room total over.
    const room = docWithMarkedBlocks(10, 1000);
    const before = Y.encodeStateAsUpdate(room).length;
    const r2 = migrateRoom(room);
    const after = Y.encodeStateAsUpdate(room).length;
    assert.strictEqual(r2.migrationPartial, true);
    assert.ok(r2.migratedCount > 0 && r2.migratedCount < 10);
    assert.ok(after < before + 2 * 1024 * 1024, `encoded ${before} -> ${after}`);
    // Legitimate short marks over a few hundred lines still migrate cleanly.
    const legit = docWithBlocks([]);
    legit.transact(() => {
      const yMap = new Y.Map();
      legit.getMap('store').set('n0', yMap);
      const yText = new Y.Text();
      yMap.set('html', yText);
      yText.insert(0, 'line of text\n'.repeat(450), {
        revision: 'add', revisionAuthor: '0b1c2d3e-aaaa-bbbb-cccc-1234567890ab', revisionAuthorColor: 'hsl(200, 70%, 45%)',
      });
    });
    assert.strictEqual(migrateRoom(legit).migrationPartial, false);
  });

  it('exceedsMigrationLimits flags per-block and per-room overflow only', () => {
    assert.strictEqual(exceedsMigrationLimits([[{ insert: 'a\nb' }], [], [{ insert: 42 }]]), false);
    assert.strictEqual(exceedsMigrationLimits([[{ insert: '\n'.repeat(50000) }]]), true);
    const many = Array.from({ length: 30 }, () => [{ insert: '\n'.repeat(4000) }]);
    assert.strictEqual(exceedsMigrationLimits(many), true);
    // Each block's paragraph counts, so the room cap also bounds block count.
    assert.strictEqual(exceedsMigrationLimits(Array.from({ length: 60000 }, () => [])), true);
  });
});

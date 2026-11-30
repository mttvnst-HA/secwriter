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

  it('reads legacy Y.Text deltas bounded: unknown keys ignored, run cap fails the block', () => {
    // Pre-fix, toDelta() copied every active attribute into every run
    // (runs x keys, quadratic here); it must no longer be called.
    const ydoc = docWithBlocks(['x'.repeat(2000), '']);
    const yStore = ydoc.getMap('store');
    ydoc.transact(() => {
      const t = yStore.get('n0').get('html');
      for (let i = 0; i < 2000; i++) t.format(i, 2000 - i, { [`k${i}`]: true });
      t.format(0, 3, { bold: true });
      t.toDelta = () => { throw new Error('unbounded toDelta() called'); };
      yStore.get('n1').get('html').applyDelta(Array.from({ length: 50002 }, (_, i) => (
        i % 2 ? { insert: 'y', attributes: { italic: true } } : { insert: 'y' })));
    });
    const t0 = Date.now();
    const result = migrateRoom(ydoc);
    assert.ok(Date.now() - t0 < 3000, `migration took ${Date.now() - t0} ms`);
    assert.strictEqual(result.migratedCount, 1);
    assert.strictEqual(result.migrationPartial, true);
    assert.ok(yStore.get('n0').get('html') instanceof Y.XmlFragment);
    assert.ok(yStore.get('n1').get('html') instanceof Y.Text, 'over-cap slot keeps its Y.Text');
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

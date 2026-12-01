/**
 * ytext-delta tests — bounded, allowlist-filtered replacement for toDelta().
 *
 * Y.Text#toDelta() copies every active attribute into every run, so peer-chosen
 * attribute keys x runs controlled the server's memory. readTextDelta keeps only
 * the keys a renderer reads and caps runs and active keys.
 */

import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { readTextDelta, TextDeltaBudgetError, MAX_TEXT_RUNS, MAX_TEXT_ATTRS } from '../ytext-delta.js';
import { yTextToHtml } from '../ytext-html.js';
import { pmFragmentToHtml } from '../pmdoc-html.js';

// N chars, key i active from char i to the end: toDelta() would build N runs
// carrying up to N keys each (quadratic).
function overlappingKeys(yText, n, keyOf) {
  yText.insert(0, 'x'.repeat(n));
  for (let i = 0; i < n; i++) yText.format(i, n - i, { [keyOf(i)]: {} });
}

describe('readTextDelta', () => {
  it('matches toDelta() for kept keys (runs merged, unkept keys dropped)', () => {
    const doc = new Y.Doc();
    const t = doc.getText('t');
    t.insert(0, 'abcdef');
    t.format(1, 3, { bold: true, junk: 'x' });
    t.format(2, 3, { italic: true });
    t.format(3, 1, { junk: null });
    t.insertEmbed(6, { e: 1 });
    t.delete(0, 1);
    const keep = (k) => k !== 'junk';
    const filtered = t.toDelta().map((op) => {
      const a = Object.fromEntries(Object.entries(op.attributes || {}).filter(([k]) => keep(k)));
      return Object.keys(a).length ? { insert: op.insert, attributes: a } : { insert: op.insert };
    });
    const merged = [];
    for (const op of filtered) {
      const prev = merged[merged.length - 1];
      if (prev && typeof prev.insert === 'string' && typeof op.insert === 'string'
        && JSON.stringify(prev.attributes) === JSON.stringify(op.attributes)) prev.insert += op.insert;
      else merged.push({ ...op });
    }
    expect(readTextDelta(t, keep)).toEqual(merged);
    // Detached Y.Text falls back to toDelta().
    expect(readTextDelta(new Y.Text(), keep)).toEqual([]);
  });

  it('renders legacy Y.Text with thousands of overlapping unknown keys in linear time', () => {
    const doc = new Y.Doc();
    const t = doc.getText('t');
    overlappingKeys(t, 2000, (i) => `k${i}`);
    t.format(0, 5, { bold: true });
    // The unbounded path (runs x keys inside toDelta) must never run.
    t.toDelta = () => { throw new Error('unbounded toDelta() called'); };
    const t0 = Date.now();
    const html = yTextToHtml(t);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(html).toBe(`<b>xxxxx</b>${'x'.repeat(1995)}`);
  });

  it('throws TextDeltaBudgetError past the active-key and run caps (v2 and legacy)', () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment('f');
    const p = new Y.XmlElement('paragraph');
    frag.insert(0, [p]);
    const xt = new Y.XmlText();
    p.insert(0, [xt]);
    // Hashed revision keys pass the allowlist, so their count is capped.
    overlappingKeys(xt, MAX_TEXT_ATTRS + 1, (i) => `revisionAdd--${i}`);
    expect(() => pmFragmentToHtml(frag)).toThrow(TextDeltaBudgetError);

    const t = new Y.Doc().getText('t');
    t.applyDelta(Array.from({ length: MAX_TEXT_RUNS + 1 }, (_, i) => (
      i % 2 ? { insert: 'x', attributes: { bold: true } } : { insert: 'x' })));
    expect(() => yTextToHtml(t)).toThrow(TextDeltaBudgetError);
  });
});

/**
 * ytext-delta tests — bounded, allowlist-filtered replacement for toDelta().
 *
 * Y.Text#toDelta() copies every active attribute into every run, so peer-chosen
 * attribute keys x runs controlled the server's memory. readTextDelta keeps only
 * the keys a renderer reads and caps runs and active keys.
 */

import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import {
  readTextDelta, TextDeltaBudgetError, MAX_TEXT_RUNS, MAX_TEXT_ATTRS, MAX_MARK_ATTR_CHARS, withRenderBudget,
  checkTextBudget, isFragmentWithinBudget,
} from '../ytext-delta.js';
import { yTextToHtml } from '../ytext-html.js';
import { pmFragmentToHtml } from '../pmdoc-html.js';
import { getCachedHtml } from '../pm-fragment-cache.js';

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

  it('ignores short-lived unknown keys in linear time, but budgets overlapping ones (reader + editor check)', () => {
    const doc = new Y.Doc();
    const t = doc.getText('t');
    t.insert(0, 'x'.repeat(2000));
    for (let i = 0; i < 2000; i += 2) t.format(i, 1, { [`k${i}`]: {} });
    t.format(0, 5, { bold: true });
    // The unbounded path (runs x keys inside toDelta) must never run.
    t.toDelta = () => { throw new Error('unbounded toDelta() called'); };
    const t0 = Date.now();
    expect(yTextToHtml(t)).toBe(`<b>xxxxx</b>${'x'.repeat(1995)}`);
    expect(Date.now() - t0).toBeLessThan(1000);

    // Thousands of simultaneously active unknown keys: none is rendered, but
    // y-prosemirror's toDelta() would copy all of them per run, so the
    // reader and the editor's pre-bind check both treat the node as over
    // budget.
    const bomb = new Y.Doc().getText('t');
    overlappingKeys(bomb, 2000, (i) => `k${i}`);
    bomb.toDelta = () => { throw new Error('unbounded toDelta() called'); };
    expect(() => yTextToHtml(bomb)).toThrow(TextDeltaBudgetError);
    expect(() => checkTextBudget(bomb)).toThrow(TextDeltaBudgetError);

    const bdoc = new Y.Doc();
    const frag = bdoc.getXmlFragment('f');
    const p = new Y.XmlElement('paragraph');
    frag.insert(0, [p]);
    const xt = new Y.XmlText();
    p.insert(0, [xt]);
    xt.insert(0, 'hello');
    xt.format(0, 2, { bold: {} });
    expect(isFragmentWithinBudget(frag)).toBe(true);
    overlappingKeys(xt, MAX_TEXT_ATTRS + 1, (i) => `zz${i}`);
    expect(isFragmentWithinBudget(frag)).toBe(false);
    // Many format boundaries on unknown keys: over the run budget.
    const runs = new Y.Doc().getXmlFragment('f');
    const p2 = new Y.XmlElement('paragraph');
    runs.insert(0, [p2]);
    const xt2 = new Y.XmlText();
    p2.insert(0, [xt2]);
    xt2.applyDelta(Array.from({ length: MAX_TEXT_RUNS + 2 }, (_, i) => (
      i % 2 ? { insert: 'x', attributes: { junk: true } } : { insert: 'x' })));
    expect(isFragmentWithinBudget(runs)).toBe(false);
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

  it('drops over-long mark attribute values, so output tracks text length not runs x value', () => {
    const long = '"'.repeat(100000);
    const runs = 4000;
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment('f');
    const p = new Y.XmlElement('paragraph');
    frag.insert(0, [p]);
    const xt = new Y.XmlText();
    p.insert(0, [xt]);
    const t = doc.getText('t');
    doc.transact(() => {
      xt.insert(0, 'x'.repeat(runs));
      xt.format(0, runs, {
        comment: { id: long },
        revisionAdd: { authorId: long, authorColor: long },
        inlineMark: { kind: 'tai', option: long },
      });
      t.insert(0, 'x'.repeat(runs));
      t.format(0, runs, {
        comment: long, revision: 'add', revisionAuthor: long, revisionAuthorColor: long, mark: 'tai', markOption: long,
      });
      for (let i = 0; i < runs; i += 2) {
        xt.format(i, 1, { bold: {} });
        t.format(i, 1, { bold: true });
      }
    });
    for (const html of [pmFragmentToHtml(frag), yTextToHtml(t)]) {
      expect(html.length).toBeLessThan(runs * 100);
      expect(html).not.toContain('&quot;');
      expect(html).toContain('<ins class="mark-add"><span class="mark-tai"><b>x</b>');
    }
    // Values at the bound still render.
    const ok = 'a'.repeat(MAX_MARK_ATTR_CHARS);
    const t2 = new Y.Doc().getText('t');
    t2.insert(0, 'x', { comment: ok, mark: 'tai', markOption: 7 });
    expect(yTextToHtml(t2)).toBe(`<span class="mark-comment" data-comment-id="${ok}"><span class="mark-tai">x</span></span>`);
  });

  it('withRenderBudget caps rendered html per slot and per room, cache hits included', () => {
    const doc = new Y.Doc();
    const a = doc.getText('a');
    const b = doc.getText('b');
    a.insert(0, '&'.repeat(1000)); // renders to 5000 chars
    b.insert(0, 'y'.repeat(1000));
    expect(withRenderBudget(4999, 1e6, () => {
      try { return yTextToHtml(a); } catch (e) { return e; }
    })).toBeInstanceOf(TextDeltaBudgetError);
    expect(withRenderBudget(5000, 1e6, () => yTextToHtml(a)).length).toBe(5000);
    // Room total: each slot fits, the sum does not.
    expect(() => withRenderBudget(5000, 5999, () => [yTextToHtml(a), yTextToHtml(b)]))
      .toThrow(TextDeltaBudgetError);
    getCachedHtml(a);
    expect(() => withRenderBudget(5000, 4999, () => getCachedHtml(a))).toThrow(TextDeltaBudgetError);
    expect(withRenderBudget(5000, 6000, () => getCachedHtml(a) + getCachedHtml(b)).length).toBe(6000);
    // No budget outside withRenderBudget (browser paths).
    expect(yTextToHtml(a).length).toBe(5000);
  });
});

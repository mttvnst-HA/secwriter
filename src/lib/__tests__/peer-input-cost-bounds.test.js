/**
 * Cost bounds on client code that processes peer-written text during render
 * or on the UI thread: comment highlight segments, the Y.Text html diff, and
 * the NLP abbreviation mask. Each must stay near-linear however the text and
 * comments are arranged, and keep its previous results on ordinary input.
 */

import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { computeCommentSegments, MAX_SEGMENT_COMMENTS } from '../comments.js';
import { applyHtmlToYText, yTextToHtml, seedYTextFromHtml } from '../ytext-html.js';
import { maskAbbreviationPeriods, isAbbreviationPeriod, ABBREV_PERIOD_MASK } from '../nlp-abbrev.js';

// The matching rule computeCommentSegments had before it was bounded:
// first non-overlapping occurrence per comment, retrying one char later.
function referenceSegments(text, comments) {
  const matches = [];
  for (const c of comments) {
    const needle = c?.highlightText;
    if (typeof needle !== 'string' || needle === '') continue;
    let from = 0;
    while (from <= text.length) {
      const idx = text.indexOf(needle, from);
      if (idx < 0) break;
      const end = idx + needle.length;
      if (!matches.some((m) => !(end <= m.start || idx >= m.end))) {
        matches.push({ start: idx, end, comment: c });
        break;
      }
      from = idx + 1;
    }
  }
  matches.sort((a, b) => a.start - b.start);
  return matches.map((m) => [m.start, m.end, m.comment.id]);
}

function claimed(segs) {
  const out = [];
  let pos = 0;
  for (const s of segs) {
    if (s.comment) out.push([pos, pos + s.text.length, s.comment.id]);
    pos += s.text.length;
  }
  return out;
}

describe('computeCommentSegments cost bounds', () => {
  it('matches the previous overlap rule on overlapping and repeated needles', () => {
    const text = 'abcabcab abc aaa abcab';
    const comments = ['abc', 'bca', 'abc', 'a', 'aa', 'cab', 'abcab', 'zz', 'b', 'abc']
      .map((h, i) => ({ id: `c${i}`, highlightText: h }));
    expect(claimed(computeCommentSegments(text, comments))).toEqual(referenceSegments(text, comments));
  });

  it('still highlights a cell comment when many comments belong to other cells', () => {
    // Table and ref blocks pass every comment on the block to each field.
    const text = 'Provide anchor bolts per ASTM F1554 Grade 36. '.repeat(6);
    const comments = Array.from({ length: 60 }, (_, i) => ({ id: `o${i}`, highlightText: `other cell text ${i}` }));
    comments.push({ id: 'mine', highlightText: 'Grade 36' });
    expect(claimed(computeCommentSegments(text, comments))).toEqual(referenceSegments(text, comments));
    expect(claimed(computeCommentSegments(text, comments)).map((m) => m[2])).toEqual(['mine']);
  });

  it('stays fast with thousands of one-char comments on a long repeated run', () => {
    const text = 'a'.repeat(200000);
    const comments = Array.from({ length: 5000 }, (_, i) => ({ id: `c${i}`, highlightText: 'a' }));
    const t0 = performance.now();
    const segs = computeCommentSegments(text, comments);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(segs.filter((s) => s.comment).length).toBe(MAX_SEGMENT_COMMENTS);
    expect(segs.map((s) => s.text).join('')).toBe(text);
  });
});

describe('applyHtmlToYText cost bounds', () => {
  it('applies a formatting-only change to a 65,000-char Y.Text quickly', () => {
    const doc = new Y.Doc();
    const yText = doc.getText('t');
    const body = 'x'.repeat(65000);
    seedYTextFromHtml(yText, `<span class="mark-comment" data-comment-id="gone">${body}</span>`);
    const t0 = performance.now();
    applyHtmlToYText(yText, body);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(yTextToHtml(yText)).toBe(body);
  });

  it('still produces the target html for mixed edits around kept text', () => {
    const doc = new Y.Doc();
    const yText = doc.getText('t');
    seedYTextFromHtml(yText, 'The quick <b>brown</b> fox');
    applyHtmlToYText(yText, 'A quick <i>red</i> fox jumps');
    expect(yTextToHtml(yText)).toBe('A quick <i>red</i> fox jumps');
    // A large differing region takes the replace-all fallback.
    applyHtmlToYText(yText, `A ${'q'.repeat(3000)} jumps`);
    const target = `A ${'y'.repeat(3000)} mid ${'z'.repeat(3000)} jumps`;
    applyHtmlToYText(yText, target);
    expect(yTextToHtml(yText)).toBe(target);
  });
});

describe('maskAbbreviationPeriods cost bounds', () => {
  it('masks the same periods isAbbreviationPeriod classifies', () => {
    const samples = [
      'Per U.S.A. rules, see ASTM. Then Dr. Smith and Mrs. Jones met at 1.5 m.',
      'The work is tested. Graded. NAVFAC. ABCDEFG. A.......... x .. . .a',
      'USACE.\tInc. co. St.\nMr.Smith ...',
    ];
    for (const text of samples) {
      let expected = '';
      for (let i = 0; i < text.length; i++) {
        expected += text[i] === '.' && isAbbreviationPeriod(text, i) ? ABBREV_PERIOD_MASK : text[i];
      }
      expect(maskAbbreviationPeriods(text)).toBe(expected);
    }
  });

  it('is linear on a long run of periods with no whitespace', () => {
    const text = `A${'.'.repeat(300000)}`;
    const t0 = performance.now();
    const out = maskAbbreviationPeriods(text);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(out.length).toBe(text.length);
  });
});

/**
 * Cost bounds on the inline lint engines, which scan collaborator-written
 * block text on the UI thread. Each crafted block must finish quickly, and
 * ordinary findings must be unchanged.
 *
 * Uses Node's built-in test runner (the rule engine exhausts Vitest's worker
 * memory). Run via `npm run test:compliance`.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

import {
  runStaticRules, getRules, MAX_LINT_TEXT_CHARS, MAX_MATCHES_PER_RULE,
} from '../compliance-rules.js';
import { preloadNlp, isNlpReady, detectNlpIssues } from '../nlp-rules.js';

before(async () => {
  preloadNlp();
  await new Promise((resolve) => {
    const tick = () => (isNlpReady() ? resolve() : setTimeout(tick, 50));
    tick();
  });
});

const near = MAX_LINT_TEXT_CHARS - 100;

function timed(fn) {
  const t0 = performance.now();
  const out = fn();
  return { out, ms: performance.now() - t0 };
}

describe('lint cost bounds', () => {
  it('keeps ordinary findings: brackets, "@", and repeated words', () => {
    const rules = getRules();
    const ids = (text) => runStaticRules(text, 'b', rules, { skipBrackets: true }).map((v) => v.ruleId);
    assert.ok(ids('Pay 3 @ $10 each.').includes('SYM-at'));
    assert.ok(!ids('Use 12345 units.').includes('SYM-at'));
    // A term inside brackets is skipped; the same term outside is flagged.
    const inside = ids('Provide [and/or] items.');
    const outside = ids('Provide and/or items.');
    assert.ok(outside.length > inside.length, `${outside} vs ${inside}`);
  });

  it('scans crafted blocks near the length cap quickly', () => {
    const rules = getRules();
    const crafted = [
      '['.repeat(near), // unmatched brackets (bracket pre-pass)
      `${'1'.repeat(near)} x`, // long digit run (the "@" pattern)
      'should '.repeat(Math.floor(near / 7)), // one flagged word repeated
      'suitable '.repeat(Math.floor(near / 9)), // per-match sentence scan
    ];
    for (const text of crafted) {
      const { out, ms } = timed(() => runStaticRules(text, 'b', rules, { skipBrackets: true }));
      assert.ok(ms < 3000, `${text.slice(0, 12)}... took ${ms.toFixed(0)} ms`);
      const perRule = new Map();
      for (const v of out) perRule.set(v.ruleId, (perRule.get(v.ruleId) || 0) + 1);
      for (const n of perRule.values()) assert.ok(n <= MAX_MATCHES_PER_RULE);
    }
  });

  it('skips text over the cap and keeps NLP linear on long period runs', () => {
    const rules = getRules();
    assert.deepEqual(runStaticRules(`${'should '.repeat(MAX_LINT_TEXT_CHARS / 5)}`, 'b', rules), []);
    assert.deepEqual(detectNlpIssues('x'.repeat(MAX_LINT_TEXT_CHARS + 1), 'b'), []);
    for (const text of [`A${'.'.repeat(near)}`, 'should be placed '.repeat(Math.floor(near / 17))]) {
      const { ms } = timed(() => detectNlpIssues(text, 'b'));
      assert.ok(ms < 3000, `${text.slice(0, 12)}... took ${ms.toFixed(0)} ms`);
    }
    // Ordinary sentences are still analysed.
    const passive = detectNlpIssues('The concrete is placed by the crew. Test it.', 'b');
    assert.ok(passive.some((v) => v.ruleId === 'NLP-PASSIVE-001'));
  });
});

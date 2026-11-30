/**
 * ytext-delta.js — bounded, allowlist-filtered replacement for
 * `Y.Text#toDelta()` on peer-written text.
 *
 * `toDelta()` copies EVERY active formatting attribute into a fresh object for
 * every run, and peers choose both the attribute names and the run count, so
 * its memory is runs x keys: a small update can need gigabytes on the server.
 * This walker reads the same item list but tracks only the attribute keys the
 * caller renders (`keepKey`), and caps runs and active keys. Over a cap it
 * throws TextDeltaBudgetError, so the caller fails (the server store records a
 * persist failure for that room) instead of exhausting the heap.
 *
 * Output equals `toDelta()` with unkept keys removed, except that runs are not
 * split at unkept format boundaries; every renderer merges equal runs anyway.
 *
 * Imports NOTHING: duck-typed via Yjs content refs (`getRef()`) rather than
 * `instanceof`, so it is safe in the CJS server bundle (issue #47 Q22).
 * server/migrate-pm-substrate.cjs carries a CJS mirror of `readTextDelta`.
 */

// Over 10x what any real block needs (a block is one paragraph).
export const MAX_TEXT_RUNS = 50000;
// Simultaneously active kept keys on one character. Legit text has a few
// (bold/italic/underline/comment/inlineMark plus one revision key per author).
// Runs x keys bounds the per-slot allocation (1.6M properties).
export const MAX_TEXT_ATTRS = 32;

export class TextDeltaBudgetError extends Error {}

// Yjs content refs (item.content.getRef()).
const REF_STRING = 4;
const REF_EMBED = 5;
const REF_FORMAT = 6;
const REF_TYPE = 7;

/**
 * @param {import('yjs').Text} yText  Y.Text or Y.XmlText
 * @param {(key: string) => boolean} keepKey  attribute keys to materialize
 * @returns {Array<{insert: any, attributes?: object}>}
 */
export function readTextDelta(yText, keepKey) {
  // Detached or non-Yjs input: toDelta() is cheap there (no items).
  if (!yText.doc || yText._start === undefined) return yText.toDelta();
  const ops = [];
  const attrs = new Map();
  let str = '';
  const push = (op) => {
    if (ops.length >= MAX_TEXT_RUNS) throw new TextDeltaBudgetError('text exceeds formatting run limit');
    if (attrs.size > 0) op.attributes = Object.fromEntries(attrs);
    ops.push(op);
  };
  const packStr = () => {
    if (str.length > 0) {
      push({ insert: str });
      str = '';
    }
  };
  for (let n = yText._start; n !== null; n = n.right) {
    if (n.deleted) continue;
    const c = n.content;
    switch (c.getRef()) {
      case REF_STRING:
        str += c.str;
        break;
      case REF_EMBED:
      case REF_TYPE:
        packStr();
        push({ insert: c.getContent()[0] });
        break;
      case REF_FORMAT:
        if (!keepKey(c.key)) break;
        packStr();
        if (c.value === null) {
          attrs.delete(c.key);
        } else {
          attrs.set(c.key, c.value);
          if (attrs.size > MAX_TEXT_ATTRS) throw new TextDeltaBudgetError('text exceeds formatting attribute limit');
        }
        break;
      default:
        break;
    }
  }
  packStr();
  return ops;
}

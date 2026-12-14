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

// Mark attribute values (comment id, revision author/color, TAI option) are
// copied into EVERY rendered run's opening tag, so the renderers drop any that
// is not a short string. Real values are under 100 chars; same bound as the
// migration broker (server/migrate-pm-substrate.cjs).
export const MAX_MARK_ATTR_CHARS = 256;
export function boundedAttr(value) {
  return typeof value === 'string' && value.length <= MAX_MARK_ATTR_CHARS ? value : null;
}

// Rendered-html budget, active only inside withRenderBudget (the server store
// path). The run cap is per text node; a slot holds many and a room many
// slots, so this bounds the total. Renderers call checkRenderBudget with the
// slot's html length after each run and chargeRenderBudget once at the end;
// pm-fragment-cache charges cache hits.
let renderBudget = null;

export function withRenderBudget(maxSlotChars, maxRoomChars, fn) {
  const prev = renderBudget;
  renderBudget = { maxSlotChars, roomLeft: maxRoomChars };
  try {
    return fn();
  } finally {
    renderBudget = prev;
  }
}

export function checkRenderBudget(slotChars) {
  if (renderBudget && (slotChars > renderBudget.maxSlotChars || slotChars > renderBudget.roomLeft)) {
    throw new TextDeltaBudgetError('rendered html exceeds budget');
  }
}

export function chargeRenderBudget(slotChars) {
  checkRenderBudget(slotChars);
  if (renderBudget) renderBudget.roomLeft -= slotChars;
}

// Yjs content refs (item.content.getRef()).
const REF_STRING = 4;
const REF_EMBED = 5;
const REF_FORMAT = 6;
const REF_TYPE = 7;

// Format budget for one text node: format items (each one is a run boundary
// for toDelta(), whatever its key) and simultaneously active keys of ANY name.
function createFormatBudget() {
  const active = new Set();
  let items = 0;
  return {
    format(key, value) {
      if (++items > MAX_TEXT_RUNS) throw new TextDeltaBudgetError('text exceeds formatting run limit');
      if (value === null) {
        active.delete(key);
      } else {
        active.add(key);
        if (active.size > MAX_TEXT_ATTRS) throw new TextDeltaBudgetError('text exceeds formatting attribute limit');
      }
    },
  };
}

/**
 * Throw TextDeltaBudgetError when `yText` is over the run / attribute
 * budget, counting every format key (not only rendered ones). Returns the
 * number of format items, so a caller can also bound a whole fragment.
 * @param {import('yjs').Text} yText  Y.Text or Y.XmlText
 * @returns {number}
 */
export function checkTextBudget(yText) {
  if (!yText || yText._start === undefined) return 0;
  const budget = createFormatBudget();
  let items = 0;
  let embeds = 0;
  for (let n = yText._start; n !== null; n = n.right) {
    if (n.deleted) continue;
    const ref = n.content.getRef();
    if (ref === REF_FORMAT) {
      budget.format(n.content.key, n.content.value);
      items++;
    } else if (ref === REF_EMBED || ref === REF_TYPE) {
      if (++embeds > MAX_TEXT_RUNS) throw new TextDeltaBudgetError('text exceeds formatting run limit');
    }
  }
  return items + embeds;
}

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
  // Budget over EVERY format item and active key, kept or not: other readers
  // of the same node (y-prosemirror's toDelta() in the editor) materialize
  // all of them, so a node of unknown keys must not read as cheap here.
  const budget = createFormatBudget();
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
        budget.format(c.key, c.value);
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

// Nodes (elements + text nodes) one bound fragment may hold. A block is one
// paragraph; real fragments hold a handful.
export const MAX_FRAGMENT_NODES = 10000;

/**
 * True when a peer-written Y.XmlFragment is cheap enough to hand to
 * y-prosemirror, whose binding calls `toDelta()` (runs x ALL active keys) on
 * every text node. Counts every format key, not only schema marks, caps each
 * text node like readTextDelta, and caps the whole fragment's nodes and
 * format items. Walks the item lists directly (no toArray/toDelta copies).
 * @param {import('yjs').XmlFragment} yXml
 * @returns {boolean}
 */
export function isFragmentWithinBudget(yXml) {
  let nodes = 0;
  let formatItems = 0;
  const stack = [yXml];
  try {
    while (stack.length > 0) {
      const node = stack.pop();
      if (++nodes > MAX_FRAGMENT_NODES) return false;
      if (typeof node.nodeName !== 'string' && typeof node.toDelta === 'function') {
        formatItems += checkTextBudget(node);
        if (formatItems > MAX_TEXT_RUNS) return false;
        continue;
      }
      if (node._start === undefined) continue;
      for (let n = node._start; n !== null; n = n.right) {
        if (n.deleted || n.content.getRef() !== REF_TYPE) continue;
        stack.push(n.content.type);
        if (stack.length > MAX_FRAGMENT_NODES) return false;
      }
    }
  } catch (err) {
    if (err instanceof TextDeltaBudgetError) return false;
    throw err;
  }
  return true;
}

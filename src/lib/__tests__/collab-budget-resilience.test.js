/**
 * A peer-written block over the text budget (ytext-delta.js) makes
 * yBlocksToArray throw. The session must skip only that blocks update:
 * meta and status still arrive, and the initial blocks delivery waits for
 * the next readable state instead of being lost.
 */

import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: class {
    constructor(opts) {
      this.opts = opts;
      globalThis.__lastProvider = this;
      this.awareness = { setLocalStateField() {}, on() {}, off() {}, getStates: () => new Map() };
    }
    on() {}
    destroy() {}
  },
}));

const { createCollabSession } = await import('../collab.js');
const { MAX_TEXT_RUNS } = await import('../ytext-delta.js');

function overBudgetText() {
  const t = new Y.Text();
  t.applyDelta(Array.from({ length: MAX_TEXT_RUNS + 1 }, (_, i) => (
    i % 2 ? { insert: 'x', attributes: { bold: true } } : { insert: 'x' })));
  return t;
}

describe('collab session with an over-budget block', () => {
  it('still delivers meta, and defers the initial blocks delivery and connected status', () => {
    const blocks = [];
    const metas = [];
    const statuses = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = createCollabSession({
      room: 'budget-room',
      identity: { id: 'u1', name: 'U', color: 'red' },
      initialBlocks: [],
      onRemoteBlocks: (b, m) => blocks.push({ b, m }),
      onRemoteMeta: (meta, m) => metas.push({ meta, m }),
      onStatusChange: (s) => statuses.push(s),
    });
    const { ydoc, yOrder, yStore, yMeta } = session;

    // A peer's block whose html slot is over the run cap, plus a meta change.
    ydoc.transact(() => {
      const ymap = new Y.Map();
      yStore.set('b1', ymap);
      ymap.set('type', 'txt');
      ymap.set('html', overBudgetText());
      yOrder.push(['b1']);
      yMeta.set('title', 'T');
    }, 'remote');
    expect(blocks).toHaveLength(0);
    expect(metas.at(-1).meta.title).toBe('T');

    globalThis.__lastProvider.opts.onSynced();
    expect(blocks).toHaveLength(0);
    expect(metas.at(-1).m.initial).toBe(true);
    expect(statuses.at(-1)).toBe('syncing');

    // Once the block is readable, the deferred delivery is the initial one.
    ydoc.transact(() => yStore.get('b1').set('html', new Y.Text('ok')), 'remote');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].m.initial).toBe(true);
    expect(blocks[0].b[0].html).toBe('ok');
    expect(statuses.at(-1)).toBe('connected');
    ydoc.transact(() => yStore.get('b1').set('type', 'note'), 'remote');
    expect(blocks[1].m.initial).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    session.destroy();
  });
});

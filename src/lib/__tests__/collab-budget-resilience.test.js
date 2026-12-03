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

const {
  createCollabSession, applyBlocksToYDoc, readUnlessOverBudget, yBlocksToArray, rememberRemovedBlocks,
} = await import('../collab.js');
const { createSubstrateUndoManager } = await import('../substrate-protocol.js');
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

  it('publishes past an over-budget table cell or ref field, leaving them as stored', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ydoc = new Y.Doc();
    const yOrder = ydoc.getArray('order');
    const yStore = ydoc.getMap('store');
    const table = { columns: 1, rows: [[{ text: 'a', colspan: 1 }]] };
    const ref = { org: 'ORG', entries: [{ rid: 'R1', rtl: 'T1' }] };
    applyBlocksToYDoc(ydoc, yOrder, yStore, [
      { id: 't1', type: 'table', html: '', table },
      { id: 'r1', type: 'ref', html: '', ref },
      { id: 'b2', type: 'txt', html: 'x' },
    ]);
    const cell = yStore.get('t1').get('table').get('rows').get(0).get(0);
    cell.set('text', overBudgetText());
    yStore.get('r1').get('ref').set('org', overBudgetText());

    expect(() => applyBlocksToYDoc(ydoc, yOrder, yStore, [
      { id: 't1', type: 'table', html: '', table: { columns: 1, rows: [[{ text: 'b', colspan: 1 }]] } },
      { id: 'r1', type: 'ref', html: '', ref: { ...ref, org: 'NEW' } },
      { id: 'b2', type: 'note', html: 'x' },
    ])).not.toThrow();
    expect(yStore.get('b2').get('type')).toBe('note');
    expect(cell.get('text').length).toBe(MAX_TEXT_RUNS + 1);
    expect(yStore.get('r1').get('ref').get('org').length).toBe(MAX_TEXT_RUNS + 1);

    // Only the budget error is absorbed.
    expect(() => readUnlessOverBudget(() => { throw new Error('other'); })).toThrow('other');
    warn.mockRestore();
  });

  it('rereads blocks past an over-budget one, keeping its last known copy', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ydoc = new Y.Doc();
    const yOrder = ydoc.getArray('order');
    const yStore = ydoc.getMap('store');
    applyBlocksToYDoc(ydoc, yOrder, yStore, [
      { id: 'a', type: 'txt', html: 'one' },
      { id: 'big', type: 'txt', level: 2, html: 'x' },
      { id: 'gone', type: 'txt', html: 'y' },
    ]);
    yStore.get('big').set('html', overBudgetText());
    yStore.get('gone').set('html', overBudgetText());
    ydoc.transact(() => {
      yStore.get('a').set('type', 'note');
      yStore.get('big').set('type', 'note');
      yStore.get('big').delete('level');
    });
    expect(() => yBlocksToArray(yOrder, yStore)).toThrow();

    const prev = { big: { id: 'big', type: 'txt', level: 2, html: 'last known' } };
    const out = yBlocksToArray(yOrder, yStore, (id) => prev[id]);
    expect(out.map((b) => b.id)).toEqual(['a', 'big']);
    expect(out[0]).toMatchObject({ type: 'note', html: 'one' });
    expect(out[1]).toEqual({ id: 'big', type: 'note', html: 'last known' });
    warn.mockRestore();
  });

  it('shows an over-budget block again after its delete is undone', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ydoc = new Y.Doc();
    const yOrder = ydoc.getArray('order');
    const yStore = ydoc.getMap('store');
    const before = [{ id: 'a', type: 'txt', html: 'one' }, { id: 'big', type: 'txt', html: 'last known' }];
    applyBlocksToYDoc(ydoc, yOrder, yStore, before);
    const um = createSubstrateUndoManager([yOrder, yStore]);

    // App's out-of-room sync: delete `big`, remembering its last copy.
    const removed = new Map();
    const after = [before[0]];
    rememberRemovedBlocks(removed, before, after);
    applyBlocksToYDoc(ydoc, yOrder, yStore, after);
    um.undo();
    // The restored text is over the budget. (Set after the undo: Yjs takes
    // tens of seconds to undo the delete of a run-cap text.)
    yStore.get('big').set('html', overBudgetText());

    const byId = new Map(after.map((b) => [b.id, b]));
    expect(yBlocksToArray(yOrder, yStore, (id) => byId.get(id)).map((b) => b.id)).toEqual(['a']);
    const out = yBlocksToArray(yOrder, yStore, (id) => byId.get(id) || removed.get(id));
    expect(out).toEqual([before[0], before[1]]);
    warn.mockRestore();
  });
});

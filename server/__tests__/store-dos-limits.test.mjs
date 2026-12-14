/**
 * Event-loop cost bounds on the collab server's update and store paths.
 *
 *   1. beforeSync refuses a delete set that is not sorted and disjoint
 *      (repeated ranges made the growth walk quadratic).
 *   2. serializeRoom leaves no Yjs observers on the live doc it stores.
 *   3. A store parses at most MAX_STORE_PARSES markup strings; plain text
 *      skips the parser.
 *   4. SecWriterDatabase spaces a room's stores by their cost and backs off
 *      after failures; drain() cuts the wait short.
 *   5. The comments sidecar skips empty entries and is bounded in items and
 *      bytes; over a bound the store writes a stub and logs it.
 *
 * Uses Node's built-in test runner.
 * Run: node --test server/__tests__/store-dos-limits.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WS from 'ws';

const require_ = createRequire(import.meta.url);
require_('../dom-polyfill.cjs');
const { createCollabServer } = require_('../collab-server.cjs');
const { serializeRoom, seedRoomFromBlocks } = require_('../room-serializer.cjs');
const { SecWriterDatabase } = require_('../secwriter-database.cjs');
// The server modules use the CommonJS yjs build; docs they read must too.
const YC = require_('yjs');

function waitFor(predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

// A v1 update with no structs and the given delete ranges for one client,
// written in the order given (Yjs itself always sorts and merges them).
function deleteSetUpdate(client, ranges) {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0); // no struct clients
  encoding.writeVarUint(enc, 1); // one delete-set client
  encoding.writeVarUint(enc, client);
  encoding.writeVarUint(enc, ranges.length);
  for (const [clock, len] of ranges) {
    encoding.writeVarUint(enc, clock);
    encoding.writeVarUint(enc, len);
  }
  return encoding.toUint8Array(enc);
}

describe('collab server cost bounds', () => {
  it('refuses an update whose delete set repeats a range', async () => {
    const storage = { readRoom: async () => null, writeRoom: async () => {}, readAcl: async () => null };
    const srv = createCollabServer({ storage, useHocuspocus: true, migrationCoordinator: null });
    await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
    const url = `ws://127.0.0.1:${srv.httpServer.address().port}`;
    const doc = new Y.Doc();
    const notices = [];
    const prov = new HocuspocusProvider({
      url, name: '_public/dsroom', document: doc, WebSocketPolyfill: WS,
      onStateless: ({ payload }) => notices.push(payload),
    });
    try {
      await waitFor(() => prov.synced);
      const text = doc.getText('t');
      text.insert(0, 'abcdef');
      text.delete(1, 1);
      const live = srv.hocuspocus.documents.get('_public/dsroom');
      await waitFor(() => live.getText('t').toString() === 'acdef');

      // A canonical update (sorted, disjoint) is still accepted.
      text.delete(2, 1);
      await waitFor(() => live.getText('t').toString() === 'acef');
      assert.equal(notices.length, 0);

      // The same tombstoned range listed many times is refused, not walked.
      prov.configuration.flushDelay = 0; // send this update as is, unmerged
      const ranges = Array.from({ length: 1000 }, () => [1, 1]);
      prov.documentUpdateHandler(deleteSetUpdate(doc.clientID, ranges), null);
      await waitFor(() => notices.length > 0);
      assert.equal(JSON.parse(notices[0]).type, 'doc-size-limit');

      // The connection is now read-only: later frames are dropped.
      text.insert(0, 'late');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(live.getText('t').toString(), 'acef');
    } finally {
      prov.destroy();
      doc.destroy();
      srv.cleanup?.();
      srv.httpServer.close();
    }
  });

  it('refuses an update that would pile up pending delete ranges', async () => {
    const storage = { readRoom: async () => null, writeRoom: async () => {}, readAcl: async () => null };
    const srv = createCollabServer({ storage, useHocuspocus: true, migrationCoordinator: null });
    await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
    const url = `ws://127.0.0.1:${srv.httpServer.address().port}`;
    const doc = new Y.Doc();
    const notices = [];
    const prov = new HocuspocusProvider({
      url, name: '_public/pendroom', document: doc, WebSocketPolyfill: WS,
      onStateless: ({ payload }) => notices.push(payload),
    });
    try {
      await waitFor(() => prov.synced);
      prov.configuration.flushDelay = 0;
      // Sorted, disjoint ranges for clocks the server has never seen: Yjs
      // would hold all of them as pendingDs and re-read them on every update.
      const ranges = Array.from({ length: 5000 }, (_, i) => [1000 + 2 * i, 1]);
      prov.documentUpdateHandler(deleteSetUpdate(424242, ranges), null);
      await waitFor(() => notices.length > 0);
      assert.equal(JSON.parse(notices[0]).type, 'doc-size-limit');
      assert.equal(srv.hocuspocus.documents.get('_public/pendroom').store.pendingDs, null);
    } finally {
      prov.destroy();
      doc.destroy();
      srv.cleanup?.();
      srv.httpServer.close();
    }
  });

  it('serializeRoom leaves no observers on the live doc', async () => {
    const ydoc = new YC.Doc();
    seedRoomFromBlocks(ydoc, [{ id: 'b1', type: 'txt', part: 1, depth: 0, html: 'one <b>two</b>' }]);
    // Promote the slot to a Y.XmlFragment, the shape getCachedHtml observes deeply.
    const yMap = ydoc.getMap('store').get('b1');
    const frag = new YC.XmlFragment();
    yMap.set('html', frag);
    const p = new YC.XmlElement('paragraph');
    frag.insert(0, [p]);
    const t = new YC.XmlText();
    p.insert(0, [t]);
    t.insert(0, 'hello');

    const handlerCount = (type) => type._eH.l.length + type._dEH.l.length;
    const before = [ydoc.getMap('store'), yMap, frag, p, t].map(handlerCount);
    const out = await serializeRoom(ydoc);
    assert.match(Buffer.from(out.secBytes).toString('latin1'), /hello/);
    const after = [ydoc.getMap('store'), yMap, frag, p, t].map(handlerCount);
    assert.deepEqual(after, before);
  });

  it('stores many plain-text cells but refuses too many markup parses', async () => {
    const tableDoc = (cellText, tables) => {
      const ydoc = new YC.Doc();
      const rows = Array.from({ length: 5000 }, () => [{ text: cellText }]);
      const json = JSON.stringify({ columns: 1, rows });
      const yStore = ydoc.getMap('store');
      for (let k = 0; k < tables; k++) {
        const m = new YC.Map();
        yStore.set(`t${k}`, m);
        m.set('id', `t${k}`);
        m.set('type', 'table');
        m.set('part', 1);
        m.set('depth', 0);
        m.set('table', json);
        ydoc.getArray('order').push([`t${k}`]);
      }
      return ydoc;
    };
    // 25,000 plain cells skip the parser and store.
    const plain = await serializeRoom(tableDoc('a > b "c"', 5));
    assert.match(Buffer.from(plain.secBytes).toString('latin1'), /<DTA TYPE="STRING">a &gt; b "c"<\/DTA>/);
    // 25,000 marked-up cells pass every size budget but exceed the parse cap.
    await assert.rejects(serializeRoom(tableDoc('<b>x</b>', 5)), /parse more than 20000 markup strings/);
  });

  it('spaces stores by their cost, backs off on failure, and drain skips the wait', async () => {
    const roomHealth = new Map();
    const storage = { readRoom: async () => null, writeRoom: async () => {} };
    const db = new SecWriterDatabase({ storage, roomHealth, maxDocBytes: 8 * 1024 * 1024, log: { warn() {}, error() {} } });
    const starts = [];
    db._serializeRoom = async () => {
      starts.push(Date.now());
      const end = Date.now() + 20;
      while (Date.now() < end) { /* 20 ms of CPU */ }
      throw new Error('store budget exceeded');
    };
    const ydoc = new YC.Doc();
    const store = () => db.store({ documentName: 'tenantA/r', document: ydoc });

    assert.equal(await store(), false);
    assert.equal(await store(), false);
    // About 20 ms of CPU, times 3, doubled for one failure: at least ~100 ms.
    assert.ok(starts[1] - starts[0] >= 100, `second store started after ${starts[1] - starts[0]} ms`);

    // drain() wakes a store waiting on its cooldown.
    const pending = store();
    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    await db.drain();
    assert.equal(await pending, false);
    assert.ok(Date.now() - t0 < 1000, 'drain did not wait out the cooldown');
    assert.equal(roomHealth.get('tenantA/r').persistFailures, 3);
  });

  it('serializes stores one at a time across rooms and skips the cooldown of a deleted room', async () => {
    const storage = { readRoom: async () => null, writeRoom: async () => {} };
    const db = new SecWriterDatabase({ storage, roomHealth: new Map(), maxDocBytes: 8 * 1024 * 1024, log: { warn() {}, error() {} } });
    const runs = [];
    db._serializeRoom = async () => {
      const start = Date.now();
      while (Date.now() < start + 20) { /* 20 ms of CPU */ }
      runs.push([start, Date.now()]);
      throw new Error('store budget exceeded');
    };
    const ydoc = new YC.Doc();
    // Two rooms storing at once: the second serialize starts only after the
    // first ends plus a gap about as long as the first took.
    await Promise.all(['tenantA/a', 'tenantA/b'].map((n) => db.store({ documentName: n, document: ydoc })));
    assert.ok(runs[1][0] >= runs[0][1] + 15, `second started ${runs[1][0] - runs[0][1]} ms after the first ended`);

    // Room a is now in a failure cooldown. A store queued behind an in-flight
    // one must not sleep through it once the room is deleted.
    const inFlight = db.store({ documentName: 'tenantA/a', document: ydoc });
    const queued = db.store({ documentName: 'tenantA/a', document: ydoc });
    db.markDeleted('tenantA/a');
    const t0 = Date.now();
    assert.equal(await inFlight, false);
    assert.equal(await queued, false);
    assert.ok(Date.now() - t0 < 100, `deleted room's stores took ${Date.now() - t0} ms`);
  });

  it('bounds the comments sidecar: skips empty entries, caps items and bytes', async () => {
    // A comment whose entries are `fill(i)` for i in [0, n).
    const commentsDoc = (n, fill, setup) => {
      const ydoc = new YC.Doc();
      ydoc.transact(() => {
        const c = new YC.Map();
        ydoc.getMap('comments').set('c1', c);
        c.set('blockId', 'b1');
        const entries = new YC.Array();
        c.set('entries', entries);
        const real = new YC.Map();
        entries.push([real]);
        real.set('id', 'e1');
        real.set('text', 'kept');
        const batch = [];
        for (let i = 0; i < n; i++) batch.push(fill(i));
        entries.push(batch);
        setup?.(batch);
      });
      return ydoc;
    };

    // Empty nested types are not materialized and do not count.
    const empty = await serializeRoom(commentsDoc(30000, () => new YC.Map()));
    const parsed = JSON.parse(empty.commentsJson);
    assert.deepEqual(parsed.comments[0].entries.map((e) => e.text), ['kept']);
    assert.equal(empty.commentsOmitted, undefined);
    // Output matches a plain JSON.stringify of the same comments.
    assert.equal(empty.commentsJson, JSON.stringify(parsed));

    // Past the item cap: a stub, reported, the .ydoc still produced.
    const many = await serializeRoom(commentsDoc(20000, () => new YC.Map(), (batch) => {
      for (const m of batch) m.set('ts', 1);
    }));
    assert.deepEqual(JSON.parse(many.commentsJson), { version: 1, comments: [], omitted: true });
    assert.equal(many.commentsOmitted, true);
    assert.ok(many.ydocBytes.byteLength > 0);

    // Past the byte budget (control chars escape to 6 bytes each): a stub.
    const ctl = '\u0001'.repeat(60000);
    const big = await serializeRoom(commentsDoc(50, () => new YC.Map(), (batch) => {
      for (const m of batch) m.set('text', ctl);
    }));
    assert.equal(big.commentsOmitted, true);
    assert.ok(big.commentsJson.length < 100);

    // The store writes the .ydoc and logs the omission.
    const written = [];
    const warned = [];
    const db = new SecWriterDatabase({
      storage: { writeRoom: async (t, r, a) => { written.push(a); } },
      roomHealth: new Map(),
      maxDocBytes: 8 * 1024 * 1024,
      log: { warn: (event) => warned.push(event), error() {} },
    });
    const doc = commentsDoc(20000, () => new YC.Map(), (batch) => { for (const m of batch) m.set('ts', 1); });
    assert.equal(await db.store({ documentName: 'tenantA/c', document: doc }), true);
    assert.equal(written.length, 1);
    assert.ok(written[0].ydocBytes.byteLength > 0);
    assert.deepEqual(warned, ['comments.omitted']);
  });
});

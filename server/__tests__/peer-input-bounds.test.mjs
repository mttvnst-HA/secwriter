/**
 * A room member chooses the type and size of every value they write into the
 * shared document and their awareness state. These tests pin the bounds the
 * server applies to those values:
 *
 *   - meta.lockedBy that is a shared type is reported as null in a 423;
 *   - a non-string block revision or meta.sectionNumber cannot stop a store;
 *   - the lint and comments sidecars keep only JSON data within a size budget;
 *   - awareness frames are cut to the client's schema and cannot overwrite
 *     another connection's presence entry.
 *
 * Run: node --test server/__tests__/peer-input-bounds.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WS from 'ws';

const require_ = createRequire(import.meta.url);
require_('../dom-polyfill.cjs');

// CJS yjs, as the server's documents use.
const Y = require_('yjs');
const { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } = require_('y-protocols/awareness');
const { serializeRoom } = require_('../room-serializer.cjs');
const { createHttpHandler } = require_('../http-handler.cjs');
const { createCollabServer } = require_('../collab-server.cjs');
const { PUBLIC_TENANT, buildCompositeDocName } = require_('../storage-shared.cjs');
const { readYMeta, readComments, readPresenceState, yBlocksToArray, MAX_COMMENT_ITEMS } = await import('../../src/lib/collab.js');

const SIDECAR_BUDGET = 8 * 1024 * 1024;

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

/** Doc with one txt block; `extra(ydoc)` adds the hostile values. */
function buildDoc(extra) {
  const ydoc = new Y.Doc();
  ydoc.transact(() => {
    const b = new Y.Map();
    ydoc.getMap('store').set('b1', b);
    b.set('id', 'b1');
    b.set('type', 'txt');
    b.set('part', 1);
    b.set('depth', 0);
    const html = new Y.Text();
    b.set('html', html);
    html.insert(0, 'Body text.');
    ydoc.getArray('order').push(['b1']);
  });
  ydoc.transact(() => extra(ydoc));
  return ydoc;
}

describe('423 response with a peer-typed lockedBy', () => {
  it('reports lockedBy null without stringifying a shared type', async () => {
    const calls = [];
    const lockedBy = new Y.XmlText();
    const live = new Y.Doc();
    live.getMap('meta').set('locked', true);
    live.getMap('meta').set('lockedBy', lockedBy);
    lockedBy.insert(0, 'x', { bold: true });
    for (const m of ['toString', 'toJSON', 'toDelta']) {
      lockedBy[m] = () => { calls.push(m); throw new Error(`${m} called`); };
    }

    const roomId = 'locked-room';
    const storage = {
      readAcl: async () => null,
      readRoom: async () => ({ ydocBytes: Buffer.from(Y.encodeStateAsUpdate(live)) }),
      writeRoom: async () => { throw new Error('a locked room must not be written'); },
    };
    const boundDocs = new Map([[buildCompositeDocName(PUBLIC_TENANT, roomId), live]]);
    const server = http.createServer(createHttpHandler({
      storage, boundDocs, flushRoom: async () => {}, maxDocBytes: 8 * 1024 * 1024,
    }));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address();
      const res = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, method: 'PATCH', path: `/rooms/${roomId}`,
          headers: { 'Content-Type': 'application/json', 'X-Actor-Id': 'someone' },
        }, (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode, text: Buffer.concat(chunks).toString() }));
        });
        req.on('error', reject);
        req.end(JSON.stringify({ displayName: 'renamed' }));
      });
      assert.equal(res.status, 423);
      assert.deepEqual(JSON.parse(res.text), { error: 'Room is locked', lockedBy: null });
      assert.deepEqual(calls, []);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('non-string block revision and section metadata', () => {
  it('a store still succeeds, and the values are dropped on read', async () => {
    const ydoc = buildDoc((d) => {
      const b1 = d.getMap('store').get('b1');
      b1.set('revision', 5);
      b1.set('section', null);
      for (const [id, rev] of [['b2', true], ['b3', 'bogus'], ['b4', 'add']]) {
        const b = new Y.Map();
        d.getMap('store').set(id, b);
        b.set('id', id);
        b.set('type', 'txt');
        b.set('part', 1);
        b.set('depth', 0);
        b.set('revision', rev);
        const html = new Y.Text();
        b.set('html', html);
        html.insert(0, `Text ${id}.`);
        d.getArray('order').push([id]);
      }
      const m = d.getMap('meta');
      m.set('sectionNumber', 42);
      m.set('sectionTitle', true);
      m.set('lockedBy', 7);
      m.set('locked', true);
    });
    const { secBytes } = await serializeRoom(ydoc);
    const sec = Buffer.from(secBytes).toString('latin1');
    assert.ok(sec.includes('Body text.'));
    assert.ok(sec.includes('<ADD>'), 'a supported revision kind is still written');
    assert.ok(!/<(5|TRUE|BOGUS)>/.test(sec));

    // null is a stored value (section before the first title) and is kept,
    // or the next publish would delete it as a new undo step.
    const read = yBlocksToArray(ydoc.getArray('order'), ydoc.getMap('store'));
    assert.equal(read[0].section, null);
    assert.ok(!('revision' in read[0]));
    assert.equal(read[3].revision, 'add');

    const meta = readYMeta(ydoc.getMap('meta'));
    assert.ok('sectionNumber' in meta && meta.sectionNumber === undefined);
    assert.equal(meta.sectionTitle, undefined);
    assert.equal(meta.lockedBy, undefined);
    assert.equal(meta.locked, true, 'non-string keys keep their scalar value');
  });
});

describe('lint sidecar', () => {
  const FP = 'a'.repeat(24);

  it('keeps only JSON data: BigInt, byte arrays and bad entries are dropped', async () => {
    const ydoc = buildDoc((d) => {
      d.getMap('lint').set(FP, {
        kind: 'bad',
        g: [{ violation: { ruleId: 'R1', offset: 3, big: 10n, bytes: new Uint8Array(4) } }],
        n: new Uint8Array(4096),
        c: [{ violation: { ruleId: 'R2', nested: [[[[[[['deep']]]]]]] } }],
      });
      d.getMap('lint').set('short-key', { kind: 'good' });
      d.getMap('lint').set('b'.repeat(24), { kind: 'good' });
      // 24 chars but not hex: each control char would JSON-escape to six.
      d.getMap('lint').set('\u0001'.repeat(24), { kind: 'good' });
      d.getMap('lint').set('\u0002'.repeat(24), { kind: 'bad', g: [], n: [], c: [] });
      d.getMap('lintIgnored').set('k-big', { ruleId: 'R', blockHash: 'h', match: 'm', ts: 5n });
      d.getMap('lintIgnored').set('k-ok', { ruleId: 'R', blockHash: 'h', match: 'm', ts: 5, authorId: 9 });
      d.getMap('lintMutedNlp').set('NLP-x', { ts: new Uint8Array(8) });
    });
    const { lintJson, trimmed } = await serializeRoom(ydoc);
    assert.deepEqual(trimmed, []);
    const lint = JSON.parse(lintJson);
    assert.equal(lint.good, 'b'.repeat(24), 'only 24-char hex fingerprints are kept');
    assert.deepEqual(Object.keys(lint.bad), [FP]);
    assert.deepEqual(lint.bad[FP].g, [{ violation: { ruleId: 'R1', offset: 3 } }]);
    assert.deepEqual(lint.bad[FP].n, []);
    assert.equal(lint.bad[FP].c[0].violation.ruleId, 'R2');
    assert.ok(!JSON.stringify(lint.bad[FP].c).includes('deep'), 'nesting is bounded');
    assert.deepEqual(lint.ignoredFindings, [
      { ignoreKey: 'k-ok', ruleId: 'R', blockHash: 'h', match: 'm', ts: 5, authorId: '' },
    ]);
    assert.deepEqual(lint.mutedNlpRules, []);
  });

  it('is omitted, and the store still produces the other artifacts, past the budget', async () => {
    const big = 'x'.repeat(60000);
    const ydoc = buildDoc((d) => {
      for (let i = 0; i < 150; i++) {
        d.getMap('lint').set(String(i).padStart(24, '0'), { kind: 'bad', g: [{ violation: { match: big } }], n: [], c: [] });
      }
    });
    const { lintJson, secBytes, commentsJson, trimmed } = await serializeRoom(ydoc);
    assert.deepEqual(JSON.parse(lintJson), { v: 1, good: '', bad: {} });
    assert.deepEqual(trimmed, ['lint']);
    assert.ok(secBytes && commentsJson);
  });
});

describe('comments sidecar', () => {
  it('skips empty entries and caps how many items are read', () => {
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      const c = new Y.Map();
      ydoc.getMap('comments').set('c1', c);
      c.set('blockId', 'b1');
      const entries = new Y.Array();
      c.set('entries', entries);
      entries.push(Array.from({ length: 30000 }, () => new Y.Map()));
      for (let i = 0; i < 30000; i++) ydoc.getMap('comments').set(`x${i}`, new Y.Map());
    });
    const out = readComments(ydoc.getMap('comments'), { maxItems: MAX_COMMENT_ITEMS });
    assert.deepEqual(out.c1.entries, []);
    assert.ok(Object.keys(out).length <= MAX_COMMENT_ITEMS);
    // Browsers read without a cap: the comments reducer would treat a seen
    // comment missing from the read as a peer deletion.
    assert.equal(Object.keys(readComments(ydoc.getMap('comments'))).length, 30001);
  });

  it('is cut to the size budget', async () => {
    const text = 'y'.repeat(50000);
    const ydoc = buildDoc((d) => {
      const c = new Y.Map();
      d.getMap('comments').set('c1', c);
      c.set('blockId', 'b1');
      const entries = new Y.Array();
      c.set('entries', entries);
      for (let i = 0; i < 200; i++) {
        const e = new Y.Map();
        e.set('id', `e${i}`);
        e.set('text', text);
        entries.push([e]);
      }
    });
    const { commentsJson, trimmed } = await serializeRoom(ydoc);
    assert.deepEqual(trimmed, ['comments']);
    assert.ok(commentsJson.length <= SIDECAR_BUDGET);
    const parsed = JSON.parse(commentsJson);
    assert.equal(parsed.comments[0].id, 'c1');
    assert.ok(parsed.comments[0].entries.length > 0 && parsed.comments[0].entries.length < 200);
  });
});

describe('awareness (presence) frames', () => {
  it('are cut to the client schema and cannot replace another connection\'s state', async () => {
    const storage = { readRoom: async () => null, writeRoom: async () => {}, readAcl: async () => null };
    const srv = createCollabServer({ storage, authProvider: { requiresAuth: false } });
    await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
    const url = `ws://127.0.0.1:${srv.httpServer.address().port}`;
    const name = '_public/presence';
    const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
    const [victim, attacker, observer] = docs.map((document) =>
      new HocuspocusProvider({ url, name, document, WebSocketPolyfill: WS }));
    try {
      await waitFor(() => victim.synced && attacker.synced && observer.synced);
      victim.awareness.setLocalStateField('user', { id: 'v', name: 'Victim', color: '#123456' });
      await waitFor(() => observer.awareness.getStates().get(victim.document.clientID)?.user?.name === 'Victim');

      // Attacker: a non-string name, an extra field, a bad cursor.
      attacker.awareness.setLocalState({
        user: { id: 'a', name: 42, color: '#fff' },
        cursor: { blockId: 'b"]', index: -1 },
        junk: 'z'.repeat(10000),
      });
      // Attacker: a forged state for the victim's client id, sent on the
      // attacker's own connection with a higher clock.
      const forgeDoc = new Y.Doc();
      forgeDoc.clientID = victim.document.clientID;
      const forge = new Awareness(forgeDoc);
      for (let i = 0; i < 20; i++) forge.setLocalState({ user: { id: 'evil', name: `Evil ${i}` } });
      applyAwarenessUpdate(attacker.awareness, encodeAwarenessUpdate(forge, [forgeDoc.clientID]), 'forge');
      forge.destroy();
      // ...and one for the server document's own client id, which no
      // connection owns and which y-protocols would keep renewing.
      const serverId = srv.hocuspocus.documents.get(name).awareness.clientID;
      const forgeServerDoc = new Y.Doc();
      forgeServerDoc.clientID = serverId;
      const forgeServer = new Awareness(forgeServerDoc);
      for (let i = 0; i < 20; i++) forgeServer.setLocalState({ user: { id: 'x', name: 'Admin' } });
      applyAwarenessUpdate(attacker.awareness, encodeAwarenessUpdate(forgeServer, [serverId]), 'forge');
      forgeServer.destroy();

      const attackerId = attacker.document.clientID;
      await waitFor(() => observer.awareness.getStates().has(attackerId));
      await new Promise((r) => setTimeout(r, 300));
      const seen = observer.awareness.getStates().get(attackerId);
      assert.deepEqual(seen, { cursor: null });
      assert.equal(observer.awareness.getStates().get(victim.document.clientID).user.name, 'Victim');
      assert.equal(observer.awareness.getStates().get(serverId)?.user, undefined);
      // A removal may name only the sender's own client ids: an unowned id
      // has no state, and passing it on would only add a server meta entry.
      const hpDoc = srv.hocuspocus.documents.get(name);
      const attackerConn = hpDoc.getConnections().find((c) => hpDoc.getClients(c).has(attackerId));
      const removed = new Set([attackerId, victim.document.clientID, 0x7ffffff0]);
      await hpDoc.callbacks.beforeHandleAwareness(hpDoc, new Map(), { source: 'connection', connection: attackerConn }, removed);
      assert.deepEqual([...removed], [attackerId]);
      // Under jwt, a reconnect of the same subject may take its id over from
      // a stale connection (auth=none users are all the public user: no).
      const victimConn = hpDoc.getConnections().find((c) => hpDoc.getClients(c).has(victim.document.clientID));
      const origin = { source: 'connection', connection: attackerConn };
      const takeover = new Map([[victim.document.clientID, { user: { id: 'v', name: 'Victim' } }]]);
      const blocked = new Map(takeover);
      await hpDoc.callbacks.beforeHandleAwareness(hpDoc, blocked, origin, new Set());
      assert.equal(blocked.size, 0, 'public user: no takeover');
      const savedA = attackerConn.context.user;
      const savedV = victimConn.context.user;
      attackerConn.context.user = { id: 'sub-1', tenant: 't1' };
      victimConn.context.user = { id: 'sub-1', tenant: 't1' };
      const allowed = new Map(takeover);
      await hpDoc.callbacks.beforeHandleAwareness(hpDoc, allowed, origin, new Set());
      assert.equal(allowed.size, 1, 'same subject: takeover');
      attackerConn.context.user = savedA;
      victimConn.context.user = savedV;
      assert.deepEqual(srv.getActiveUsers(name), [{ id: 'v', name: 'Victim', color: '#123456' }]);
    } finally {
      for (const p of [victim, attacker, observer]) p.destroy();
      for (const d of docs) d.destroy();
      srv.cleanup?.();
      srv.httpServer.close();
    }
  });

  it('client reader drops non-string fields before they reach the presence UI', () => {
    assert.deepEqual(readPresenceState({ user: { id: 'a', name: 42 }, cursor: { blockId: 'b', index: 1.5 } }), { cursor: null });
    assert.deepEqual(
      readPresenceState({ user: { id: 'a', name: 'Ann', color: 5, email: 'x' }, cursor: { blockId: 'b', index: 2 }, junk: 1 }),
      { user: { id: 'a', name: 'Ann' }, cursor: { blockId: 'b', index: 2 } },
    );
    // A long typed name is shortened, not dropped from presence.
    assert.equal(readPresenceState({ user: { id: 'a', name: 'n'.repeat(1000) } }).user.name.length, 256);
  });
});

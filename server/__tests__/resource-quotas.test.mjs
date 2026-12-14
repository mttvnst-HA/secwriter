/**
 * Process-wide and per-principal resource bounds:
 *   - resident-document heap budget (resident-budget.cjs): a load or update
 *     that would take the sum over resident docs past it is refused;
 *   - GET /rooms membership filtering reads ACLs through the storage's
 *     listing cache, so repeat listings do not re-read every ACL, while
 *     in-process ACL changes show at once;
 *   - POST /rooms quotas per tenant and per owner, safe under concurrency.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WS from 'ws';

const require_ = createRequire(import.meta.url);
require_('../dom-polyfill.cjs');
const YC = require_('yjs');
const jwt = require_('jsonwebtoken');
const { createCollabServer } = require_('../collab-server.cjs');
const { createHttpHandler } = require_('../http-handler.cjs');
const { SecWriterDatabase } = require_('../secwriter-database.cjs');
const { LocalStorageBackend } = require_('../storage-local.cjs');
const { createAuthJwt } = require_('../auth/auth-jwt.cjs');
const { ResidentBudget, estimateHeapBytes } = require_('../resident-budget.cjs');
const { scanUpdate } = require_('../ydoc-limits.cjs');

const QUIET = { info() {}, warn() {}, error() {} };
const SECRET = 'resource-quotas-secret';
const bearer = (sub, tenant = 'acme') => ({ Authorization: `Bearer ${jwt.sign({ sub, tenant }, SECRET, { algorithm: 'HS256' })}` });

function waitFor(predicate, timeoutMs = 8000) {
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

function request(url, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(url, {
      method,
      headers: payload === undefined ? headers : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function withHttp(deps, fn) {
  const server = http.createServer(createHttpHandler(deps));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  const restore = () => {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

function tmpStorage(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { storage: new LocalStorageBackend(dir), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('resident document budget', () => {
  it('ResidentBudget only counts resident names and refuses growth past the cap', () => {
    const live = new Set(['a', 'b']);
    const b = new ResidentBudget({ maxBytes: 100, residentNames: () => live });
    assert.equal(b.tryCharge('a', 60), true);
    assert.equal(b.tryCharge('b', 50), false, 'a + b would pass the cap');
    assert.equal(b.used, 60);
    assert.equal(b.tryCharge('a', 30), true, 'shrinking always fits');
    assert.equal(b.tryCharge('b', 70), true);
    live.delete('a'); // unloaded: its entry stops counting
    live.add('c');
    assert.equal(b.tryCharge('c', 30), true);
    assert.equal(b.used, 100);
  });

  it('with a tenant share, one tenant cannot take the whole budget', () => {
    const b = new ResidentBudget({ maxBytes: 100, tenantShare: 0.5 });
    assert.equal(b.tryCharge('t1/a', 40), true);
    assert.equal(b.tryCharge('t1/b', 20), false, 't1 would pass its half');
    assert.equal(b.tryCharge('t2/a', 50), true, 'another tenant still fits');
    b.release('t1/a');
    assert.equal(b.tryCharge('t1/b', 20), true);
  });

  it('a load that would pass the budget is refused before decode, and fits once another doc unloads', async () => {
    const src = new YC.Doc();
    src.transact(() => { const m = src.getMap('m'); for (let i = 0; i < 2000; i++) m.set(`k${i}`, i); });
    const bytes = YC.encodeStateAsUpdate(src);
    const counts = scanUpdate(bytes);
    const cost = estimateHeapBytes({ bytes: bytes.byteLength, structs: counts.structs, types: counts.types });
    const resident = new Set(['_public/a', '_public/b', '_public/c']);
    const budget = new ResidentBudget({ maxBytes: Math.floor(cost * 2.5), residentNames: () => resident });
    let reads = 0;
    const db = new SecWriterDatabase({
      storage: { readRoom: async () => { reads++; return { ydocBytes: bytes }; } },
      roomHealth: new Map(), maxDocBytes: 8 * 1024 * 1024, log: QUIET, residentBudget: budget,
    });
    assert.ok(await db.fetch({ documentName: '_public/a' }));
    assert.ok(await db.fetch({ documentName: '_public/b' }));
    await assert.rejects(db.fetch({ documentName: '_public/c' }), /budget/);
    resident.delete('_public/a');
    assert.ok(await db.fetch({ documentName: '_public/c' }));
    assert.equal(reads, 4);
  });

  it('a peer update that would pass the budget is refused, the client told, and the socket closed', async () => {
    const storage = { readRoom: async () => null, writeRoom: async () => {}, readAcl: async () => null };
    const srv = createCollabServer({ storage, migrationCoordinator: null, residentBudgetBytes: 400 * 1024 });
    await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
    const url = `ws://127.0.0.1:${srv.httpServer.address().port}`;
    const doc = new Y.Doc();
    const notices = [];
    const prov = new HocuspocusProvider({
      url, name: '_public/budget', document: doc, WebSocketPolyfill: WS,
      onStateless: ({ payload }) => notices.push(payload),
    });
    try {
      await waitFor(() => prov.synced);
      const m = doc.getMap('m');
      // Each update is small and within every per-doc limit; together they
      // pass the 400 KB process budget (~200 bytes of heap per struct).
      for (let i = 0; i < 40 && notices.length === 0; i++) {
        doc.transact(() => { for (let j = 0; j < 100; j++) m.set(`k${i}-${j}`, j); });
        await new Promise((r) => setTimeout(r, 20));
      }
      await waitFor(() => notices.length > 0);
      assert.equal(JSON.parse(notices[0]).type, 'server-busy');
      const live = srv.hocuspocus.documents.get('_public/budget');
      const merged = live ? live.getMap('m').size : 0;
      assert.ok(merged < 40 * 100, 'every update was merged');
      assert.ok(estimateHeapBytes({ structs: merged }) <= 400 * 1024, `merged ${merged} keys past the budget`);
      // Not left read-only: the socket was closed so the provider reconnects.
      await waitFor(() => prov.status !== 'connected' || notices.length > 1);
    } finally {
      prov.destroy();
      doc.destroy();
      srv.cleanup?.();
      await new Promise((r) => srv.httpServer.close(r));
    }
  });
});

describe('GET /rooms membership filtering', () => {
  it('repeat listings re-read no ACLs, and a share is visible on the next listing', async () => {
    const { storage, cleanup } = tmpStorage('sim-acl-cache-');
    try {
      await withHttp({ storage, boundDocs: new Map(), flushRoom: async () => true, maxDocBytes: 8 * 1024 * 1024, authProvider: createAuthJwt({ secret: SECRET }) }, async (base) => {
        for (let i = 0; i < 30; i++) {
          const r = await request(`${base}/rooms`, { method: 'POST', body: { id: `o${i}` }, headers: bearer('owner') });
          assert.equal(r.status, 201, r.body);
        }
        let aclReads = 0;
        const getBytes = storage._getBytes.bind(storage);
        storage._getBytes = async (key) => { if (key.endsWith('.acl.json')) aclReads++; return getBytes(key); };
        const list = async (sub) => {
          const r = await request(`${base}/rooms`, { headers: bearer(sub) });
          assert.equal(r.status, 200, r.body);
          return JSON.parse(r.body).rooms.map((x) => x.id);
        };
        assert.deepEqual(await list('outsider'), []);
        const first = aclReads;
        assert.deepEqual(await list('outsider'), []);
        assert.deepEqual(await list('someone-else'), []);
        assert.equal(aclReads, first, 'a repeat listing re-read ACLs');
        const share = await request(`${base}/rooms/o7/share`, { method: 'PATCH', body: { userId: 'outsider', action: 'add', role: 'viewer' }, headers: bearer('owner') });
        assert.equal(share.status, 200, share.body);
        assert.deepEqual(await list('outsider'), ['o7']);
        const unshare = await request(`${base}/rooms/o7/share`, { method: 'PATCH', body: { userId: 'outsider', action: 'remove' }, headers: bearer('owner') });
        assert.equal(unshare.status, 200, unshare.body);
        assert.deepEqual(await list('outsider'), []);
      });
    } finally {
      cleanup();
    }
  });
});

describe('POST /rooms quotas', () => {
  it('caps rooms per owner and per tenant, including concurrent creates', async () => {
    await withEnv({ SIM_MAX_ROOMS_PER_OWNER: '3', SIM_MAX_ROOMS_PER_TENANT: '5' }, async () => {
      const { storage, cleanup } = tmpStorage('sim-quota-');
      try {
        await withHttp({ storage, boundDocs: new Map(), flushRoom: async () => true, maxDocBytes: 8 * 1024 * 1024, authProvider: createAuthJwt({ secret: SECRET }) }, async (base) => {
          const create = (id, sub, tenant) => request(`${base}/rooms`, { method: 'POST', body: { id }, headers: bearer(sub, tenant) });
          const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => create(`a${i}`, 'alice')));
          assert.equal(burst.filter((r) => r.status === 201).length, 3, 'owner quota under concurrency');
          assert.ok(burst.every((r) => r.status === 201 || r.status === 429));
          assert.equal((await create('b0', 'bob')).status, 201);
          assert.equal((await create('b1', 'bob')).status, 201);
          assert.equal((await create('c0', 'carol')).status, 429, 'tenant quota');
          // Another tenant has its own count.
          assert.equal((await create('c0', 'carol', 'other')).status, 201);
          // Deleting frees a slot at once.
          assert.equal((await request(`${base}/rooms/b1`, { method: 'DELETE', headers: bearer('bob') })).status, 200);
          assert.equal((await create('c1', 'carol')).status, 201);
          assert.equal((await storage.listRooms('acme')).length, 5);
        });
      } finally {
        cleanup();
      }
    });
  });

  it('under auth=none a WebSocket session cannot open a new room past the tenant quota', async () => {
    await withEnv({ SIM_MAX_ROOMS_PER_TENANT: '1' }, async () => {
      const { storage, cleanup } = tmpStorage('sim-quota-ws-');
      const srv = createCollabServer({ storage, migrationCoordinator: null });
      await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
      const port = srv.httpServer.address().port;
      const provs = [];
      try {
        assert.equal((await request(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body: { id: 'r1' } })).status, 201);
        for (const id of ['ws1', 'ws2']) {
          const doc = new Y.Doc();
          const prov = new HocuspocusProvider({ url: `ws://127.0.0.1:${port}`, name: `_public/${id}`, document: doc, WebSocketPolyfill: WS });
          provs.push(prov);
          doc.getMap('meta').set('sectionTitle', id);
        }
        // An existing room still opens.
        const doc = new Y.Doc();
        const ok = new HocuspocusProvider({ url: `ws://127.0.0.1:${port}`, name: '_public/r1', document: doc, WebSocketPolyfill: WS });
        provs.push(ok);
        await waitFor(() => ok.synced);
        await new Promise((r) => setTimeout(r, 1500)); // past the store debounce
        assert.equal(provs[0].synced || provs[1].synced, false, 'a new room past the quota was opened');
        assert.deepEqual((await storage.listRooms('_public')).sort(), ['r1']);
      } finally {
        for (const p of provs) p.destroy();
        srv.cleanup?.();
        await new Promise((r) => srv.httpServer.close(r));
        cleanup();
      }
    });
  });

  it('the quota index keeps changes made during a build and reads ACLs in parallel', async () => {
    const { createRoomQuota } = require_('../room-quota.cjs');
    let release;
    const gate = new Promise((r) => { release = r; });
    let inFlight = 0;
    let peak = 0;
    const storage = {
      listRoomsPage: async () => { await gate; return { ids: Array.from({ length: 64 }, (_, i) => `x${i}`), cursor: null }; },
      readAclCached: async (_t, id) => {
        inFlight++; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return { ownerId: id === 'x0' ? 'alice' : 'bob' };
      },
      statRoom: async () => null,
    };
    const q = createRoomQuota({ storage, requiresAuth: true, maxPerTenant: 70, maxPerOwner: 2 });
    const building = q.indexFor('t');
    q.noteCreated('t', 'new1', 'alice'); // during the build
    q.noteDeleted('t', 'x5');
    release();
    const index = await building;
    assert.equal(index.ids.has('new1'), true);
    assert.equal(index.ids.has('x5'), false);
    assert.equal(index.ids.size, 64);
    assert.ok(peak > 1 && peak <= 16, `ACL reads ran ${peak} at a time`);
    assert.equal(q.refusal(index, 'y', 'alice'), 'owner');
    assert.equal(await q.admitStore('t', 'z1'), true);
  });

  it('caps rooms per tenant under auth=none', async () => {
    await withEnv({ SIM_MAX_ROOMS_PER_TENANT: '2' }, async () => {
      const { storage, cleanup } = tmpStorage('sim-quota-none-');
      try {
        await withHttp({ storage, boundDocs: new Map(), flushRoom: async () => true, maxDocBytes: 8 * 1024 * 1024 }, async (base) => {
          const statuses = [];
          for (const id of ['x', 'y', 'z']) {
            statuses.push((await request(`${base}/rooms`, { method: 'POST', body: { id } })).status);
          }
          assert.deepEqual(statuses, [201, 201, 429]);
        });
      } finally {
        cleanup();
      }
    });
  });
});

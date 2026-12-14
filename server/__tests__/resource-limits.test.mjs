/**
 * Memory / amplification bounds on the collab server.
 *
 *   1. Upload: a nested REF/NTE chain does not multiply one ORG's text, and
 *      an upload whose PARSED output is over the cap gets a 413 with the live
 *      doc untouched.
 *   2. WS pump: a burst of sync step 1 frames is cut off, and a peer that
 *      stops reading is disconnected before its queue passes the cap.
 *   3. Struct/type limits: ydoc-limits counts match Yjs; peers cannot add
 *      sub-documents or nested-type floods; fetch refuses such snapshots.
 *   4. GET /rooms: bounded pages, .ydoc-only reads, metadata cached.
 *
 * Uses Node's built-in test runner.
 * Run: node --test server/__tests__/resource-limits.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WS from 'ws';

const require_ = createRequire(import.meta.url);
require_('../dom-polyfill.cjs');
const YC = require_('yjs');
const { createCollabServer } = require_('../collab-server.cjs');
const { createHttpHandler } = require_('../http-handler.cjs');
const { SecWriterDatabase } = require_('../secwriter-database.cjs');
const { LocalStorageBackend } = require_('../storage-local.cjs');
const {
  scanUpdate, countDoc, MAX_DOC_TYPES, UpdateLimitError,
} = require_('../ydoc-limits.cjs');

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

function request(url, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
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

async function withCollab(fn) {
  const storage = { readRoom: async () => null, writeRoom: async () => {}, readAcl: async () => null };
  const srv = createCollabServer({ storage, migrationCoordinator: null });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  try {
    return await fn(srv, `ws://127.0.0.1:${srv.httpServer.address().port}`);
  } finally {
    srv.cleanup?.();
    await new Promise((r) => srv.httpServer.close(r));
  }
}

describe('upload parse amplification', () => {
  it('a nested REF chain emits each ORG once', async () => {
    const { parseSEC } = await import('../../src/lib/sec-parser.js');
    const org = 'O'.repeat(20000);
    let xml = `<REF><ORG>${org}</ORG><RID>R1</RID><RTL>T1</RTL></REF>`;
    for (let i = 0; i < 30; i++) xml = `<REF><NTE>${xml}</NTE></REF>`;
    const blocks = parseSEC(`<SEC><PRT>${xml}</PRT></SEC>`);
    const total = blocks.reduce((n, b) => n + JSON.stringify(b.ref || '').length + (b.html || '').length, 0);
    assert.ok(total < 2 * org.length, `parsed output ${total} chars for a ${org.length}-char ORG`);
    assert.equal(blocks.filter((b) => b.ref && b.ref.org === org).length, 1);
  });

  it('refuses an upload whose parsed output is over the cap, leaving the live doc untouched', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-upload-amp-'));
    const boundDocs = new Map();
    const live = new YC.Doc();
    live.getMap('meta').set('sectionTitle', 'KEEP');
    boundDocs.set('_public/amp', live);
    let updates = 0;
    live.on('update', () => { updates++; });
    const maxDocBytes = 200 * 1024;
    try {
      await withHttp({ storage: new LocalStorageBackend(tmp), boundDocs, flushRoom: async () => true, maxDocBytes }, async (base) => {
        // <RID>a</RID> (12 bytes) renders as a marked span about 3x larger.
        const body = `<SEC><PRT><TXT>${'<RID>a</RID>'.repeat(15000)}</TXT></PRT></SEC>`;
        assert.ok(body.length < maxDocBytes);
        const res = await request(`${base}/rooms/amp/upload`, { method: 'POST', body: Buffer.from(body, 'latin1') });
        assert.equal(res.status, 413, res.body);
        assert.equal(updates, 0, 'live doc was written');
        assert.equal(live.getMap('meta').get('sectionTitle'), 'KEEP');
        // The dry run counts what the live doc already holds: content
        // outside the block store (kept by the seed) plus a parsed upload
        // that fits alone but not together is refused.
        const other = live.getText('other');
        other.insert(0, 'y'.repeat(150 * 1024));
        updates = 0;
        const fits = `<SEC><PRT><TXT>${'z'.repeat(100 * 1024)}</TXT></PRT></SEC>`;
        const both = await request(`${base}/rooms/amp/upload`, { method: 'POST', body: Buffer.from(fits, 'latin1') });
        assert.equal(both.status, 413, both.body);
        assert.equal(updates, 0, 'live doc was written');
        other.delete(0, other.length);
        // A normal upload still goes through.
        const ok = await request(`${base}/rooms/amp/upload`, {
          method: 'POST', body: Buffer.from('<SEC><PRT><TXT>hello <RID>a</RID></TXT></PRT></SEC>', 'latin1'),
        });
        assert.equal(ok.status, 200, ok.body);
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('ydoc-limits', () => {
  it('counts structs, types and sub-documents exactly as Yjs stores them', () => {
    const doc = new YC.Doc();
    doc.transact(() => {
      const a = doc.getArray('a');
      a.push([new YC.Map(), new YC.Array(), new YC.XmlElement('p'), 1, 'two', { three: [3, null, true, 1.5, 2n ** 70n] }]);
      // Object entries are interleaved key/value pairs (a lint sidecar entry
      // has this shape).
      a.push([{ kind: 'bad', g: [], n: [{ violation: { ruleId: 'R', blockId: 'n1' }, ts: 5 }], z: { a: 1, b: [2, 'x'] } }]);
      a.push([new Uint8Array([1, 2])]);
      const t = doc.getText('t');
      t.insert(0, 'hello', { bold: true });
      t.insertEmbed(2, { img: 'x' });
      doc.getXmlFragment('f').insert(0, [new YC.XmlText('x'), new YC.XmlHook('h')]);
      doc.getMap('m').set('k', 'v');
      doc.getArray('s').push([new YC.Doc()]);
    });
    doc.getText('t').delete(0, 2);
    const update = YC.encodeStateAsUpdate(doc);
    const scanned = scanUpdate(update);
    const copy = new YC.Doc();
    YC.applyUpdate(copy, update);
    const counted = countDoc(copy);
    assert.equal(scanned.structs, counted.structs);
    assert.equal(scanned.types, counted.types);
    assert.equal(scanned.subdocs, 1);
    assert.throws(() => scanUpdate(update.subarray(0, 40)), UpdateLimitError);
    // Trailing bytes (which Yjs ignores) are refused, so they cannot steer
    // the parse.
    assert.throws(() => scanUpdate(new Uint8Array([...update, 127, 127, 4])), UpdateLimitError);
    // Each distinct root name is a shared type Yjs creates.
    const roots = new YC.Doc();
    roots.transact(() => { for (let i = 0; i < 50; i++) roots.getArray(`r${i}`).push([1]); });
    const ru = YC.encodeStateAsUpdate(roots);
    const rcopy = new YC.Doc();
    YC.applyUpdate(rcopy, ru);
    assert.equal(scanUpdate(ru).types, 50);
    assert.equal(countDoc(rcopy).types, 50);
  });

  it('fetch refuses a stored snapshot with sub-documents or too many nested types', async () => {
    const withSubdoc = new YC.Doc();
    withSubdoc.getArray('a').push([new YC.Doc()]);
    const flood = new YC.Doc();
    flood.transact(() => {
      const a = flood.getArray('a');
      a.push(Array.from({ length: MAX_DOC_TYPES + 1 }, () => new YC.Map()));
    });
    for (const src of [withSubdoc, flood]) {
      const bytes = YC.encodeStateAsUpdate(src);
      const db = new SecWriterDatabase({
        storage: { readRoom: async () => ({ ydocBytes: bytes }) },
        roomHealth: new Map(), maxDocBytes: 8 * 1024 * 1024, log: { warn() {}, error() {} },
      });
      await assert.rejects(db.fetch({ documentName: 't/r' }));
    }
  });

  it('beforeSync refuses sub-document content and nested-type floods from a peer', async () => {
    await withCollab(async (srv, url) => {
      for (const [name, write] of [
        ['_public/subdoc', (doc) => doc.getArray('a').push([new Y.Doc()])],
        ['_public/flood', (doc) => doc.transact(() => {
          doc.getArray('a').push(Array.from({ length: MAX_DOC_TYPES + 1 }, () => new Y.Map()));
        })],
      ]) {
        const doc = new Y.Doc();
        const notices = [];
        const prov = new HocuspocusProvider({
          url, name, document: doc, WebSocketPolyfill: WS,
          onStateless: ({ payload }) => notices.push(payload),
        });
        try {
          await waitFor(() => prov.synced);
          write(doc);
          await waitFor(() => notices.length > 0);
          assert.equal(JSON.parse(notices[0]).type, 'doc-size-limit');
          const live = srv.hocuspocus.documents.get(name);
          assert.equal(live.getArray('a').length, 0, `${name}: refused content was merged`);
        } finally {
          prov.destroy();
          doc.destroy();
        }
      }
    });
  });
});

describe('WS pump bounds', () => {
  // y-protocols sync step 1 for an empty state vector, addressed to `name`.
  function syncStep1(name) {
    const enc = encoding.createEncoder();
    encoding.writeVarString(enc, name);
    encoding.writeVarUint(enc, 0); // MessageType.Sync
    encoding.writeVarUint(enc, 0); // messageYjsSyncStep1
    encoding.writeVarUint8Array(enc, Y.encodeStateVector(new Y.Doc()));
    return encoding.toUint8Array(enc);
  }

  it('terminates a socket that floods sync step 1 requests', async () => {
    await withCollab(async (srv, url) => {
      const doc = new Y.Doc();
      const prov = new HocuspocusProvider({ url, name: '_public/step1', document: doc, WebSocketPolyfill: WS });
      try {
        await waitFor(() => prov.synced);
        const ws = prov.configuration.websocketProvider.webSocket;
        let closed = false;
        ws.addEventListener('close', () => { closed = true; });
        const frame = syncStep1('_public/step1');
        for (let i = 0; i < 50 && ws.readyState === 1; i++) ws.send(frame);
        await waitFor(() => closed);
      } finally {
        prov.destroy();
        doc.destroy();
      }
    });
  });

  it('terminates a read-only socket that floods sync step 2 frames', async () => {
    await withCollab(async (srv, url) => {
      const doc = new Y.Doc();
      const notices = [];
      const prov = new HocuspocusProvider({
        url, name: '_public/ro', document: doc, WebSocketPolyfill: WS,
        onStateless: ({ payload }) => notices.push(payload),
      });
      try {
        await waitFor(() => prov.synced);
        doc.getArray('a').push([new Y.Doc()]); // refused: connection turns read-only
        await waitFor(() => notices.length > 0);
        const ws = prov.configuration.websocketProvider.webSocket;
        prov.configuration.websocketProvider.shouldConnect = false;
        let closed = false;
        ws.addEventListener('close', () => { closed = true; });
        const enc = encoding.createEncoder();
        encoding.writeVarString(enc, '_public/ro');
        encoding.writeVarUint(enc, 0); // MessageType.Sync
        encoding.writeVarUint(enc, 1); // messageYjsSyncStep2
        encoding.writeVarUint8Array(enc, Y.encodeStateAsUpdate(new Y.Doc()));
        const frame = encoding.toUint8Array(enc);
        for (let i = 0; i < 50 && ws.readyState === 1; i++) ws.send(frame);
        await waitFor(() => closed);
      } finally {
        prov.destroy();
        doc.destroy();
      }
    });
  });

  it('disconnects a peer that stops reading before its queue passes the cap', async () => {
    await withCollab(async (srv, url) => {
      const docA = new Y.Doc();
      const docB = new Y.Doc();
      const provA = new HocuspocusProvider({ url, name: '_public/slow', document: docA, WebSocketPolyfill: WS });
      const provB = new HocuspocusProvider({ url, name: '_public/slow', document: docB, WebSocketPolyfill: WS });
      try {
        await waitFor(() => provA.synced && provB.synced);
        const wsB = provB.configuration.websocketProvider.webSocket;
        let closed = false;
        wsB.addEventListener('close', () => { closed = true; });
        wsB._socket.pause(); // B stops reading
        provB.configuration.websocketProvider.shouldConnect = false; // no auto-reconnect
        const live = srv.hocuspocus.documents.get('_public/slow');
        const conns = [...live.connections.keys()];
        const text = docA.getText('t');
        const chunk = 'x'.repeat(3 * 1024 * 1024);
        // Up to ~48 MB of broadcasts to B; the doc itself stays small
        // (deleted text is garbage collected; spaced so the server's size
        // estimate is re-measured between inserts).
        for (let i = 0; i < 16 && !closed; i++) {
          text.insert(0, chunk);
          text.delete(0, chunk.length);
          await new Promise((r) => setTimeout(r, 1100));
          const bufB = conns.map((c) => c.webSocket.bufferedAmount);
          assert.ok(Math.max(...bufB) <= 3 * 8 * 1024 * 1024 + chunk.length + 1024, `buffered ${bufB}`);
        }
        await waitFor(() => live.connections.size === 1, 15000);
      } finally {
        provA.destroy();
        provB.destroy();
        docA.destroy();
        docB.destroy();
      }
    });
  });
});

describe('GET /rooms bounds', () => {
  it('pages, reads only the .ydoc, caches metadata, and skips over-limit snapshots', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-list-'));
    const storage = new LocalStorageBackend(tmp);
    try {
      const meta = new YC.Doc();
      meta.getMap('meta').set('sectionNumber', '31 00 00');
      const metaBytes = Buffer.from(YC.encodeStateAsUpdate(meta));
      for (let i = 0; i < 450; i++) {
        await storage.writeRoom('_public', `r${String(i).padStart(3, '0')}`, { ydocBytes: metaBytes, secBytes: null, commentsJson: null });
      }
      const bad = new YC.Doc();
      bad.getArray('a').push([new YC.Doc()]);
      await storage.writeRoom('_public', 'zz-bad', { ydocBytes: Buffer.from(YC.encodeStateAsUpdate(bad)), secBytes: null, commentsJson: null });

      let fullReads = 0;
      let ydocReads = 0;
      let listings = 0;
      const listRoomsPage = storage.listRoomsPage.bind(storage);
      storage.listRoomsPage = async (...a) => { listings++; return listRoomsPage(...a); };
      const readRoom = storage.readRoom.bind(storage);
      const readYdoc = storage.readYdoc.bind(storage);
      storage.readRoom = async (...a) => { fullReads++; return readRoom(...a); };
      storage.readYdoc = async (...a) => { ydocReads++; return readYdoc(...a); };

      await withHttp({ storage, boundDocs: new Map(), flushRoom: async () => true, maxDocBytes: 8 * 1024 * 1024 }, async (base) => {
        const cursors = [];
        const listAll = async () => {
          const pages = [];
          let cursor = null;
          do {
            const res = await request(`${base}/rooms${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
            assert.equal(res.status, 200, res.body);
            const body = JSON.parse(res.body);
            pages.push(body.rooms);
            cursor = body.nextCursor;
            if (cursor) cursors.push(cursor);
          } while (cursor);
          return pages;
        };
        const pages = await listAll();
        assert.deepEqual(pages.map((p) => p.length), [200, 200, 51]);
        const rooms = pages.flat();
        assert.equal(new Set(rooms.map((r) => r.id)).size, 451);
        assert.equal(rooms.find((r) => r.id === 'r000').sectionNumber, '31 00 00');
        assert.equal(rooms.find((r) => r.id === 'zz-bad').sectionNumber, null);
        assert.equal(fullReads, 0, 'listing read full room artifacts');
        assert.equal(ydocReads, 451);
        assert.equal(listings, 3, 'one bounded storage page per request');
        await listAll();
        assert.equal(listings, 6);
        assert.equal(ydocReads, 451, 'unchanged rooms were read again');
        // Cursors are sealed tokens: never a room id or storage key in the
        // clear, and a forged or altered one is refused.
        // Check the decoded bytes, not the base64url text: random ciphertext
        // can spell "r298" in base64 by chance.
        for (const c of cursors) {
          assert.ok(/^[A-Za-z0-9_-]+$/.test(c), c);
          const raw = Buffer.from(c, 'base64url').toString('latin1');
          for (const id of ['r199', 'r399', '_public/']) assert.ok(!raw.includes(id), c);
        }
        const altered = cursors[0].slice(0, -4) + (cursors[0].endsWith('AAAA') ? 'BBBB' : 'AAAA');
        for (const c of [altered, 'r199', '../x', '_public/r199.ydoc']) {
          const res = await request(`${base}/rooms?cursor=${encodeURIComponent(c)}`);
          assert.equal(res.status, 400, c);
        }
        assert.equal(listings, 6, 'a refused cursor reached storage');
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

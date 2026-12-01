/**
 * Peer-placed Yjs shared types must never be stringified on the store path
 * or the GET /rooms listing. Y.XmlText / Y.XmlElement toString()/toJSON()
 * run the library's unbounded toDelta(), so a small update could otherwise
 * allocate runs x keys in the shared server process.
 *
 * Each test plants a shared type whose toString/toJSON/toDelta throw and
 * count, then runs the real code path.
 *
 * Run: node --test server/__tests__/shared-type-stringify.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
require_('../dom-polyfill.cjs');

// CJS yjs, as the server's documents use.
const Y = require_('yjs');
const { serializeRoom } = require_('../room-serializer.cjs');
const { createHttpHandler } = require_('../http-handler.cjs');
const { PUBLIC_TENANT, buildCompositeDocName } = require_('../storage-shared.cjs');

function makeTrap() {
  const calls = [];
  const trap = (type, { text = false } = {}) => {
    for (const m of text ? ['toString', 'toJSON', 'toDelta'] : ['toString', 'toJSON']) {
      type[m] = () => { calls.push(m); throw new Error(`shared type ${m} called`); };
    }
    return type;
  };
  return { calls, trap };
}

function xmlText(trap, s = 'x') {
  const t = new Y.XmlText();
  t.insert(0, s, { bold: true });
  return trap(t, { text: true });
}

function xmlElement(trap) {
  const e = new Y.XmlElement('p');
  return trap(e);
}

/** Doc with one txt block; `extra(ydoc, parts)` adds the hostile values. */
function buildDoc(extra) {
  const ydoc = new Y.Doc();
  const yOrder = ydoc.getArray('order');
  const yStore = ydoc.getMap('store');
  ydoc.transact(() => {
    const b = new Y.Map();
    yStore.set('b1', b);
    b.set('id', 'b1');
    b.set('type', 'txt');
    b.set('part', 1);
    b.set('depth', 0);
    const html = new Y.Text();
    b.set('html', html);
    html.insert(0, 'Body text.');
    yOrder.push(['b1']);
  });
  ydoc.transact(() => extra(ydoc));
  return ydoc;
}

const secText = (bytes) => Buffer.from(bytes).toString('latin1');

describe('shared types on the store path are not stringified', () => {
  it('meta: sectionNumber/sectionTitle/date/rawHeader/mta value', async () => {
    const { calls, trap } = makeTrap();
    const ydoc = buildDoc((d) => {
      const m = d.getMap('meta');
      m.set('sectionNumber', xmlElement(trap));
      m.set('sectionTitle', xmlText(trap));
      m.set('date', xmlText(trap));
      m.set('rawHeader', xmlText(trap));
      m.set('mta', { CUSTOM: xmlText(trap), KEEP: 'YES' });
    });
    const { secBytes } = await serializeRoom(ydoc);
    assert.deepEqual(calls, []);
    const sec = secText(secBytes);
    assert.ok(sec.includes('<SCN>SECTION 00 00 00</SCN>'));
    assert.ok(sec.includes('<STL>UNTITLED</STL>'));
    assert.ok(!sec.includes('<DTE>'));
    assert.ok(sec.includes('<MTA NAME="KEEP" CONTENT="YES"/>'));
    assert.ok(!sec.includes('CUSTOM'));
  });

  it('meta: mta that is itself a shared type is dropped', async () => {
    const { calls, trap } = makeTrap();
    const ydoc = buildDoc((d) => {
      const mta = new Y.Map();
      d.getMap('meta').set('mta', trap(mta));
      mta.set('CUSTOM', xmlText(trap));
    });
    const { secBytes } = await serializeRoom(ydoc);
    assert.deepEqual(calls, []);
    assert.ok(!secText(secBytes).includes('CUSTOM'));
  });

  it('comments: comment and entry fields', async () => {
    const { calls, trap } = makeTrap();
    const ydoc = buildDoc((d) => {
      const c = new Y.Map();
      d.getMap('comments').set('c1', c);
      c.set('blockId', xmlElement(trap));
      c.set('status', xmlText(trap));
      c.set('highlightText', xmlText(trap));
      c.set('createdAt', xmlText(trap));
      c.set('authorName', xmlText(trap));
      const entries = new Y.Array();
      c.set('entries', entries);
      const e = new Y.Map();
      entries.push([e]);
      e.set('id', 'e1');
      e.set('text', xmlText(trap));
      e.set('ts', xmlText(trap));
    });
    const { commentsJson } = await serializeRoom(ydoc);
    assert.deepEqual(calls, []);
    const [c] = JSON.parse(commentsJson).comments;
    assert.equal(c.blockId, undefined);
    assert.equal(c.status, 'open');
    assert.equal(c.highlightText, '');
    assert.equal(c.createdAt, 0);
    assert.equal(c.authorName, '');
    assert.deepEqual(c.entries[0], {
      id: 'e1', type: 'reply', authorId: '', authorName: '', authorColor: '', text: '', ts: 0,
    });
  });

  it('legacy Y.Text slot: embedded XML text between runs is skipped', async () => {
    const { calls, trap } = makeTrap();
    const ydoc = buildDoc((d) => {
      const html = d.getMap('store').get('b1').get('html');
      html.delete(0, html.length);
      html.insert(0, 'beforeafter');
      html.insertEmbed(6, xmlText(trap));
    });
    const { secBytes } = await serializeRoom(ydoc);
    assert.deepEqual(calls, []);
    assert.ok(secText(secBytes).includes('beforeafter'));
  });

  it('ref block: org that is an XML element yields an empty string', async () => {
    const { calls, trap } = makeTrap();
    const ydoc = buildDoc((d) => {
      const b = new Y.Map();
      d.getMap('store').set('r1', b);
      b.set('id', 'r1');
      b.set('type', 'ref');
      b.set('part', 1);
      b.set('depth', 0);
      b.set('html', new Y.Text());
      const ref = new Y.Map();
      b.set('ref', ref);
      ref.set('org', xmlElement(trap));
      ref.set('entries', new Y.Array());
      d.getArray('order').push(['r1']);
    });
    await serializeRoom(ydoc);
    assert.deepEqual(calls, []);
  });

  it('block scalars: part/depth/level/id set to shared types', async () => {
    const { calls, trap } = makeTrap();
    const ydoc = buildDoc((d) => {
      const b = d.getMap('store').get('b1');
      b.set('id', xmlText(trap));
      b.set('part', xmlText(trap));
      b.set('depth', xmlText(trap));
      b.set('level', xmlText(trap));
      b.set('section', xmlElement(trap));
    });
    await serializeRoom(ydoc);
    assert.deepEqual(calls, []);
  });
});

describe('GET /rooms listing does not stringify shared-type meta', () => {
  it('reports non-string sectionNumber/sectionTitle as null', async () => {
    const { calls, trap } = makeTrap();
    const ydoc = new Y.Doc();
    const m = ydoc.getMap('meta');
    m.set('sectionNumber', xmlElement(trap));
    m.set('sectionTitle', xmlText(trap));

    const roomId = 'hostile-meta';
    const storage = {
      listRooms: async () => [roomId],
      readAcl: async () => null,
      readRoom: async () => null,
      statRoom: async () => null,
    };
    const boundDocs = new Map([[buildCompositeDocName(PUBLIC_TENANT, roomId), ydoc]]);
    const server = http.createServer(createHttpHandler({
      storage, boundDocs, flushRoom: async () => {}, maxDocBytes: 8 * 1024 * 1024,
    }));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address();
      const body = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/rooms`, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
        }).on('error', reject);
      });
      assert.equal(body.status, 200);
      assert.deepEqual(calls, []);
      const rooms = JSON.parse(body.text);
      const entry = (Array.isArray(rooms) ? rooms : rooms.rooms).find((r) => r.id === roomId);
      assert.ok(entry, 'room is listed');
      assert.equal(entry.sectionNumber, null);
      assert.equal(entry.sectionTitle, null);
      assert.equal(entry.displayName, roomId);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

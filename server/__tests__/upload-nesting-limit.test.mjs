/**
 * POST /rooms/:id/upload rejects over-deep or over-large .SEC trees with a 400 before the
 * DOM parse, and does so fast enough not to stall the shared event loop.
 *
 * Run: node --test server/__tests__/upload-nesting-limit.test.mjs
 */

import { describe, it, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../dom-polyfill.cjs');
const Y = require('yjs');

function httpPost(url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' } }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('upload nesting limit', () => {
  let tmpDir, server, baseUrl, boundDocs;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-upload-depth-'));
    const { LocalStorageBackend } = require('../storage-local.cjs');
    const { createHttpHandler } = require('../http-handler.cjs');
    boundDocs = new Map();
    server = http.createServer(createHttpHandler({
      storage: new LocalStorageBackend(tmpDir),
      boundDocs,
      flushRoom: async () => true,
      maxDocBytes: 8 * 1024 * 1024,
    }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns 400 quickly for deep inline, nested-row and unclosed chains', async () => {
    boundDocs.set('_public/deep-room', new Y.Doc());
    const cases = [
      `<SEC><PRT><TXT>${'<BLD>'.repeat(3000)}${'ab '.repeat(500000)}${'</BLD>'.repeat(3000)}</TXT></PRT></SEC>`,
      `<SEC><PRT><TAB><WBK><TDA>${'<ROW>'.repeat(300000)}${'</ROW>'.repeat(300000)}</TDA></WBK></TAB></PRT></SEC>`,
      `<SEC><PRT><TAB><WBK><TDA><ROW>${'<CEL>'.repeat(300000)}`,
    ];
    for (const xml of cases) {
      const t = performance.now();
      const res = await httpPost(`${baseUrl}/rooms/deep-room/upload`, Buffer.from(xml, 'latin1'));
      assert.equal(res.status, 400, res.body);
      assert.match(res.body, /nested more than 64 levels/);
      assert.ok(performance.now() - t < 3000, `took ${Math.round(performance.now() - t)} ms`);
    }
  });

  it('still accepts a document nested within the limit', async () => {
    boundDocs.set('_public/ok-room', new Y.Doc());
    const xml = `<SEC><PRT><TXT>${'<BLD>'.repeat(50)}hello${'</BLD>'.repeat(50)}</TXT></PRT></SEC>`;
    const res = await httpPost(`${baseUrl}/rooms/ok-room/upload`, Buffer.from(xml, 'latin1'));
    assert.equal(res.status, 200, res.body);
  });

  it('returns 400 quickly for flat ~8 MB floods of entities or empty elements', async () => {
    boundDocs.set('_public/flood-room', new Y.Doc());
    const fill = (unit) => unit.repeat(Math.floor((8 * 1024 * 1024 - 64) / unit.length));
    const cases = [
      `<SEC><PRT><TXT>${fill('&')}</TXT></PRT></SEC>`,
      `<SEC><PRT><TXT>${fill('&#38;')}</TXT></PRT></SEC>`,
      `<SEC><PRT><TXT>${fill('&amp;')}</TXT></PRT></SEC>`,
      `<SEC><PRT>${fill('<x/>')}</PRT></SEC>`,
    ];
    for (const xml of cases) {
      const t = performance.now();
      const res = await httpPost(`${baseUrl}/rooms/flood-room/upload`, Buffer.from(xml, 'latin1'));
      assert.equal(res.status, 400, res.body);
      assert.match(res.body, /more than 200000 nodes/);
      assert.ok(performance.now() - t < 3000, `took ${Math.round(performance.now() - t)} ms`);
    }
  });

  it('still accepts the largest reference .SEC file', async () => {
    boundDocs.set('_public/ref-room', new Y.Doc());
    const file = new URL('../../reference/UFGS_M/09 90 00.SEC', import.meta.url);
    const res = await httpPost(`${baseUrl}/rooms/ref-room/upload`, fs.readFileSync(file));
    assert.equal(res.status, 200, res.body);
  });

  it('returns 400 (not 500) for a file parseSEC rejects', async () => {
    boundDocs.set('_public/dtd-room', new Y.Doc());
    const res = await httpPost(`${baseUrl}/rooms/dtd-room/upload`, Buffer.from('<!DOCTYPE x><SEC/>', 'latin1'));
    assert.equal(res.status, 400, res.body);
  });
});

describe('pre-parse guards use linkedom\'s htmlparser2', () => {
  it('server/ and linkedom resolve the same htmlparser2 copy', () => {
    // The guards in http-handler.cjs and room-serializer.cjs count depth with
    // the same tokenizer linkedom builds its tree with. A second copy (e.g. a
    // major bump linkedom has not adopted) can tokenize comments or processing
    // instructions differently, so a deep tree passes the guard and reaches
    // linkedom's quadratic parse. Keep htmlparser2 on linkedom's major.
    const fromServer = createRequire(new URL('../room-serializer.cjs', import.meta.url)).resolve('htmlparser2');
    const fromLinkedom = createRequire(require.resolve('linkedom')).resolve('htmlparser2');
    assert.equal(fromServer, fromLinkedom,
      'htmlparser2 used by the server guards differs from the copy linkedom parses with');
  });
});

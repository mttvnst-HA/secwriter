// Regression: a client-controlled request target or Host header the WHATWG URL
// parser rejects, or any throw inside the async listener / its req.on('end')
// callbacks, must end the response with an error status and never surface as
// an unhandled rejection (which terminates the whole collab process).
import { describe, it, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import http from 'node:http';
import net from 'node:net';

const require = createRequire(import.meta.url);
require('../dom-polyfill.cjs');
const { createHttpHandler } = require('../http-handler.cjs');

const unhandled = [];
const onUnhandled = (err) => { unhandled.push(err); };

// Send a hand-written request line (http.request normalizes the target).
function rawRequest(port, head) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(head));
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => { buf += d; });
    sock.on('end', () => resolve(buf));
    sock.on('close', () => resolve(buf));
    sock.on('error', reject);
  });
}
const statusOf = (raw) => Number((raw.match(/^HTTP\/1\.1 (\d{3})/) || [])[1]);

async function startServer(deps) {
  const server = http.createServer(createHttpHandler({
    boundDocs: new Map(),
    flushRoom: async () => true,
    maxDocBytes: 1024 * 1024,
    // These tests send placeholder Host values; the auth=none DNS-rebinding
    // Host check is covered in http-endpoints.test.mjs.
    allowedHosts: '*',
    ...deps,
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server;
}

describe('http-handler error boundary', () => {
  before(() => process.on('unhandledRejection', onUnhandled));
  after(() => process.off('unhandledRejection', onUnhandled));

  it('unparseable targets and Host values never crash; server keeps serving', async () => {
    const storage = { readRoom: async () => null };
    const server = await startServer({ storage });
    const { port } = server.address();
    try {
      for (const target of ['//', '/\\', '///']) {
        const raw = await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
        const status = statusOf(raw);
        assert.ok(status >= 400 && status < 500, `${target} -> ${status}`);
      }
      // Invalid Host must not influence parsing (constant base).
      const raw = await rawRequest(port, 'GET /health HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n');
      assert.equal(statusOf(raw), 200);
      const ok = await rawRequest(port, 'GET /health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      assert.equal(statusOf(ok), 200);
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(unhandled, []);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('a throw in the listener (auth provider) or an end-callback catch is contained, not a rejection', async () => {
    const storage = {
      // Rejecting with null makes the POST /rooms catch block itself throw
      // (`err.message` on null) after its writeHead(500): the guarded
      // end-callback must close the half-written response, not crash.
      readRoom: async () => { throw null; }, // eslint-disable-line no-throw-literal
    };
    const throwingAuth = {
      requiresAuth: false,
      extractToken: () => 'tok',
      validateToken: async () => { throw new Error('injected'); },
    };
    const authServer = await startServer({ storage, authProvider: throwingAuth });
    const plainServer = await startServer({ storage });
    try {
      const a = await rawRequest(authServer.address().port, 'GET /rooms HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      assert.equal(statusOf(a), 500);
      const body = '{"id":"r1"}';
      const b = await rawRequest(plainServer.address().port,
        `POST /rooms HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      // Headers were already committed, so the boundary destroys the socket.
      assert.equal(b, '');
      const ok = await rawRequest(plainServer.address().port, 'GET /health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      assert.equal(statusOf(ok), 200);
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(unhandled, []);
    } finally {
      await new Promise((r) => authServer.close(r));
      await new Promise((r) => plainServer.close(r));
    }
  });

  it('oversized JSON bodies get 413 and the server stops reading, with and without a token', async () => {
    const jwt = require('jsonwebtoken');
    const { createAuthJwt } = require('../auth/auth-jwt.cjs');
    const secret = 'json-body-cap-secret';
    // Any storage access means the body was accepted and handed to the route.
    const touched = [];
    const storage = new Proxy({}, {
      get: (_t, k) => async () => {
        touched.push(k);
        // POST /rooms lists the tenant for its room quota.
        return k === 'listRoomsPage' ? { ids: [], cursor: null } : null;
      },
    });
    const noAuth = await startServer({ storage });
    const jwtAuth = await startServer({ storage, authProvider: createAuthJwt({ secret }) });
    // Valid token, foreign tenant, no room membership.
    const token = jwt.sign({ sub: 'outsider', tenant: 'other' }, secret, { algorithm: 'HS256' });
    const TOTAL = 64 * 1024 * 1024;
    const chunk = Buffer.from('[1,'.repeat(16 * 1024));
    const send = (port, method, path, auth) => new Promise((resolve) => {
      let raw = '';
      let written = 0;
      let done = false;
      const sock = net.connect(port, '127.0.0.1');
      const finish = () => { if (!done) { done = true; sock.destroy(); resolve({ raw, written }); } };
      sock.setEncoding('utf8');
      sock.on('data', (d) => { raw += d; });
      sock.on('close', finish);
      sock.on('error', finish);
      sock.on('connect', () => {
        sock.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n`
          + `${auth ? `Authorization: Bearer ${auth}\r\n` : ''}Content-Length: ${TOTAL}\r\n\r\n`);
        const pump = () => {
          while (!done && written < TOTAL) {
            written += chunk.length;
            if (!sock.write(chunk)) { sock.once('drain', pump); return; }
          }
        };
        pump();
      });
    });
    try {
      for (const [server, auth] of [[noAuth, null], [jwtAuth, token]]) {
        const { port } = server.address();
        for (const [method, path] of [['POST', '/rooms'], ['PATCH', '/rooms/r1'], ['PATCH', '/rooms/r1/share']]) {
          const { raw, written } = await send(port, method, path, auth);
          // The server destroys the socket with unread data queued, so the peer
          // gets an abortive reset. Linux delivers the 413 first; Windows may
          // discard it, leaving an empty response. Either way it was refused.
          assert.ok(raw === '' || statusOf(raw) === 413, `${method} ${path} auth=${!!auth}: ${raw.slice(0, 40)}`);
          assert.ok(written < TOTAL / 4, `${method} ${path}: server kept reading (${written} bytes sent)`);
        }
      }
      assert.deepEqual(touched, [], 'no route logic ran on an oversized body');
      // Small bodies still reach the route.
      const body = '{"id":"r1"}';
      const ok = await rawRequest(noAuth.address().port,
        `POST /rooms HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      assert.equal(statusOf(ok), 201);
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(unhandled, []);
    } finally {
      await new Promise((r) => noAuth.close(r));
      await new Promise((r) => jwtAuth.close(r));
    }
  });

  it('an oversized upload never writes its 413 twice when buffered chunks follow req.destroy()', async () => {
    const uncaught = [];
    const onUncaught = (err) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);
    // A slow token check queues several body chunks before the route's data
    // listener attaches; a small cap makes the first queued chunk overflow.
    const slowAuth = {
      requiresAuth: false,
      extractToken: () => 'tok',
      validateToken: () => new Promise((r) => setTimeout(() => r(null), 50)),
    };
    const server = await startServer({ storage: {}, authProvider: slowAuth, maxDocBytes: 1024 });
    try {
      await new Promise((resolve) => {
        const sock = net.connect(server.address().port, '127.0.0.1', () => {
          sock.write('POST /rooms/r1/upload HTTP/1.1\r\nHost: x\r\nContent-Length: 4000000\r\n\r\n');
          for (let i = 0; i < 60; i++) sock.write(Buffer.alloc(64 * 1024));
        });
        sock.on('data', () => {}); // read, so the server's close is observed
        sock.on('error', () => {});
        sock.on('close', resolve);
      });
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(uncaught.map((e) => e.code || e.message), []);
      const ok = await rawRequest(server.address().port, 'GET /health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      assert.equal(statusOf(ok), 200);
    } finally {
      process.off('uncaughtException', onUncaught);
      await new Promise((r) => server.close(r));
    }
  });
});

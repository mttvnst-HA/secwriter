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
});

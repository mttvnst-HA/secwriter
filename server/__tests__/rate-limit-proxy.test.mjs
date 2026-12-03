/**
 * Rate limiting behind a reverse proxy.
 *
 * The limiter must key on the real client asserted by a TRUSTED proxy
 * (right-most untrusted X-Forwarded-For hop), never on a client-supplied
 * header, and never on the proxy's own socket address alone. Requests here
 * arrive over loopback, so 127.0.0.1 plays the proxy.
 *
 * Run: node --test server/__tests__/rate-limit-proxy.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import WS from 'ws';

const require = createRequire(import.meta.url);
require('../dom-polyfill.cjs');
const { createCollabServer } = require('../collab-server.cjs');
const { parseTrustedProxies, clientAddress } = require('../rate-limiter.cjs');

const USERS = { good: { id: 'u1', tenant: 'acme' } };
const authProvider = {
  requiresAuth: true,
  extractToken: (req) => {
    const h = req.headers.authorization || '';
    return h.startsWith('Bearer ') ? h.slice(7) : null;
  },
  validateToken: async (t) => USERS[t] || null,
};
const storage = {
  readRoom: async () => null,
  writeRoom: async () => {},
  readAcl: async () => null,
  listRooms: async () => [],
};

async function boot({ trusted, readPerMin = 3, wsRatePerMin = 2 }) {
  const prev = process.env.SIM_RATE_LIMIT_HTTP_READ_PER_MIN;
  process.env.SIM_RATE_LIMIT_HTTP_READ_PER_MIN = String(readPerMin);
  let srv;
  try {
    srv = createCollabServer({
      storage, authProvider, wsRatePerMin, migrationCoordinator: null,
      trustedProxies: parseTrustedProxies(trusted),
    });
  } finally {
    if (prev === undefined) delete process.env.SIM_RATE_LIMIT_HTTP_READ_PER_MIN;
    else process.env.SIM_RATE_LIMIT_HTTP_READ_PER_MIN = prev;
  }
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  return { srv, port: srv.httpServer.address().port };
}

function close(srv) {
  srv.cleanup?.();
  srv.httpServer.closeAllConnections?.();
  srv.httpServer.close();
}

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
}

// Resolves with 101 on a completed handshake, or the HTTP status on refusal.
function wsStatus(port, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WS(`ws://127.0.0.1:${port}`, { headers });
    ws.once('open', () => { ws.terminate(); resolve(101); });
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.once('error', () => resolve('error'));
  });
}

const xff = (v) => ({ 'X-Forwarded-For': v });

describe('clientAddress', () => {
  const req = (peer, header) => ({
    socket: { remoteAddress: peer },
    headers: header === undefined ? {} : { 'x-forwarded-for': header },
  });
  const trusted = parseTrustedProxies('127.0.0.1, ::1, 10.0.0.0/8');

  it('ignores X-Forwarded-For from an untrusted peer', () => {
    assert.equal(clientAddress(req('198.51.100.7', '1.2.3.4'), trusted), '198.51.100.7');
    assert.equal(clientAddress(req('127.0.0.1', '1.2.3.4'), null), '127.0.0.1');
  });

  it('uses the right-most untrusted hop from a trusted peer', () => {
    assert.equal(clientAddress(req('127.0.0.1', '203.0.113.5'), trusted), '203.0.113.5');
    assert.equal(clientAddress(req('::ffff:127.0.0.1', '203.0.113.5'), trusted), '203.0.113.5');
    // Client-supplied left-hand values (including a spoofed trusted address)
    // are never reached.
    assert.equal(clientAddress(req('127.0.0.1', '9.9.9.9, 127.0.0.1, 203.0.113.5'), trusted), '203.0.113.5');
    // Trusted intermediate hops are skipped.
    assert.equal(clientAddress(req('127.0.0.1', '203.0.113.5, 10.1.2.3'), trusted), '203.0.113.5');
  });

  it('falls back to the peer on a missing or malformed header', () => {
    assert.equal(clientAddress(req('127.0.0.1'), trusted), '127.0.0.1');
    assert.equal(clientAddress(req('127.0.0.1', 'garbage'), trusted), '127.0.0.1');
  });

  it('rejects malformed SIM_TRUSTED_PROXIES entries', () => {
    assert.equal(parseTrustedProxies(''), null);
    assert.equal(parseTrustedProxies(undefined), null);
    for (const bad of ['localhost', '10.0.0.0/33', '10.0.0.0/x', '1.2.3.4/8/1']) {
      assert.throws(() => parseTrustedProxies(bad), /SIM_TRUSTED_PROXIES/);
    }
  });
});

describe('REST rate limit behind a trusted proxy', () => {
  it('an unauthenticated flood from one client does not 429 another client', async () => {
    const { srv, port } = await boot({ trusted: '127.0.0.1,::1' });
    try {
      const attacker = xff('203.0.113.1');
      for (let i = 0; i < 3; i++) assert.equal(await get(port, '/rooms', attacker), 401);
      assert.equal(await get(port, '/rooms', attacker), 429);

      // A spoofed header cannot move the attacker to a fresh bucket: with an
      // appending proxy the real address is still the right-most hop.
      assert.equal(await get(port, '/rooms', xff('198.51.100.99, 203.0.113.1')), 429);

      // A different client with a valid token still succeeds.
      assert.equal(await get(port, '/rooms', { ...xff('203.0.113.2'), Authorization: 'Bearer good' }), 200);

      // Health probes are neither blocked nor counted.
      for (let i = 0; i < 5; i++) assert.equal(await get(port, '/health', attacker), 200);
    } finally {
      close(srv);
    }
  });

  it('ignores X-Forwarded-For when the peer is not a trusted proxy', async () => {
    const { srv, port } = await boot({ trusted: '' });
    try {
      for (let i = 0; i < 3; i++) assert.equal(await get(port, '/rooms', xff(`203.0.113.${i + 10}`)), 401);
      assert.equal(await get(port, '/rooms', xff('203.0.113.50')), 429);
    } finally {
      close(srv);
    }
  });
});

describe('WebSocket upgrade rate limit behind a trusted proxy', () => {
  it('buckets per forwarded client and ignores spoofed hops', async () => {
    const { srv, port } = await boot({ trusted: '127.0.0.1,::1', wsRatePerMin: 2 });
    try {
      const a = xff('203.0.113.1');
      assert.equal(await wsStatus(port, a), 101);
      assert.equal(await wsStatus(port, a), 101);
      assert.equal(await wsStatus(port, a), 429);
      assert.equal(await wsStatus(port, xff('198.51.100.99, 203.0.113.1')), 429);
      assert.equal(await wsStatus(port, xff('203.0.113.2')), 101);
    } finally {
      close(srv);
    }
  });
});

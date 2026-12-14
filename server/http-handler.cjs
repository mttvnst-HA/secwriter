/**
 * HTTP request handler for collab-server download/upload endpoints.
 *
 * Extracted as a factory so the same routing logic can be exercised by both
 * the real collab-server and the test suite.
 *
 * Usage:
 *   const handler = createHttpHandler({ storage, boundDocs, flushRoom, maxDocBytes });
 *   http.createServer(handler);
 */

// CJS seedRoomFromBlocks avoids the Yjs dual-package hazard — ESM collab.js
// creates Y.Map/Y.Text from the ESM Yjs copy, which fails instanceof checks
// against CJS Y.Docs. room-serializer uses the same CJS Yjs as the server.
const { seedRoomFromBlocks } = require('./room-serializer.cjs');
const { migrateRoom, exceedsMigrationLimits } = require('./migrate-pm-substrate.cjs');
const { assertSnapshotWithinLimits, countDoc, withinLimits } = require('./ydoc-limits.cjs');
const { estimateHeapBytes } = require('./resident-budget.cjs');
const { createRoomQuota, listStoragePage, readListingAcl } = require('./room-quota.cjs');
const { log } = require('./logger.cjs');
const net = require('node:net');
const crypto = require('node:crypto');
const { clientAddress } = require('./rate-limiter.cjs');
const { Parser: XmlTokenParser } = require('htmlparser2');
const { sanitize, PUBLIC_TENANT, buildCompositeDocName } = require('./storage-shared.cjs');
// Browser origins allowed when SIM_COLLAB_ORIGIN is unset: the app's own local
// frontends (Vite dev 5173, Vite preview 4173, `npm start` 8080). Never `*` by
// default: under auth=none the network boundary is the only access control,
// and a wildcard lets any website the user visits read and write rooms.
const DEFAULT_ALLOWED_ORIGIN = ['localhost', '127.0.0.1']
  .flatMap((h) => [5173, 4173, 8080].map((p) => `http://${h}:${p}`)).join(',');

// `allowedOrigin` is a comma-separated list; `*` allows any origin. A request
// with no Origin header is not from a cross-site browser page, so it passes.
function isOriginAllowed(allowedOrigin, origin) {
  if (origin === undefined) return true;
  const list = String(allowedOrigin).split(',').map((s) => s.trim());
  return list.includes('*') || list.includes(origin);
}

// DNS-rebinding guard for auth=none. A rebound page is same-origin with the
// server, so CORS and the Origin check never see it, but its Host header
// carries the attacker's DNS name. Allowed: IP literals and localhost (a
// rebinding attack needs a DNS name), hostnames from the origin allow-list,
// and `allowedHosts` (comma-separated, `*` = any). Skipped when `*` origins
// are allowed, since any website can already read the server then.
function isHostAllowed(allowedOrigin, allowedHosts, host) {
  if (host === undefined || isOriginAllowed(allowedOrigin, '*')) return true;
  const name = host.toLowerCase().replace(/:\d*$/, '').replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (net.isIP(name) || name === 'localhost') return true;
  const hosts = String(allowedHosts).split(',').map((s) => s.trim().toLowerCase());
  if (hosts.includes('*') || hosts.includes(name)) return true;
  return String(allowedOrigin).split(',').some((o) => {
    try { return new URL(o.trim()).hostname === name; } catch { return false; }
  });
}

const { authorize, checkPrincipal, roleOf, ACTION, GRANTABLE_ROLES,
  resolveRole, pendingInviteTtlMs, normalizeEmail, isValidEmailShape, isSafeAclKey, isPendingExpired,
  exceedsAclByteCap, MAX_PENDING_INVITES } = require('./auth/authorize.cjs');

// Deepest element nesting an uploaded .SEC may have. The 689
// reference/UFGS_M files nest at most 17 deep.
const MAX_SEC_NESTING_DEPTH = 64;

// Most DOM nodes (elements, attributes, text runs, comments, CDATA) an
// uploaded .SEC may produce. The largest reference/UFGS_M file yields about
// 38,000; at a few hundred bytes per linkedom node this caps the DOM near
// 100 MB, where an 8 MB flood of entities or empty elements would reach GBs.
const MAX_SEC_DOM_NODES = 200000;

// GET /rooms lists peer-written meta. Only bounded strings are emitted: a
// shared type would be stringified (unbounded toDelta) by displayName and the
// JSON response. The cap matches the 16 KB JSON body that sets sectionTitle.
const MAX_LISTING_META_CHARS = 16 * 1024;
// UTF-8 bytes of what seedRoomFromBlocks stores for `blocks`: html, the
// JSON-serialized table / ref payloads and the scalar fields.
function parsedBlocksBytes(blocks) {
  let total = 0;
  for (const b of blocks) {
    if (typeof b.html === 'string') total += Buffer.byteLength(b.html, 'utf8');
    if (b.table !== undefined) total += Buffer.byteLength(JSON.stringify(b.table), 'utf8');
    if (b.ref !== undefined) total += Buffer.byteLength(JSON.stringify(b.ref), 'utf8');
    total += 64; // id, type, part, depth, section, level, revision
  }
  return total;
}

const QUIET_LOG = { info() {}, warn() {}, error() {}, debug() {} };

function listingMetaString(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_LISTING_META_CHARS ? v : null;
}

/**
 * Reject an upload whose elements nest deeper than MAX_SEC_NESTING_DEPTH, or
 * whose DOM would hold more than MAX_SEC_DOM_NODES nodes, before it reaches
 * the DOM. linkedom builds its tree with htmlparser2, whose open-element
 * stack costs O(depth) per tag, so a deep chain is quadratic before parseSEC
 * runs; parseSEC's recursive walkers also need the bound. linkedom also makes
 * one node per element, attribute, comment and text callback (every decoded
 * entity is its own Text node), so a flat flood of `&amp;` or `<x/>` costs
 * one node per few bytes. This pass uses the same tokenizer and options as
 * linkedom's XML parse, so its counts match the tree linkedom would build,
 * and it aborts as soon as a limit is crossed, keeping the stack, the cost
 * and the memory bounded. parseSEC rewrites each bare `&` to `&amp;` before
 * its parse, and each such entity adds at most two text nodes (itself and
 * the split-off rest of its text run), so every `&` is charged two nodes up
 * front; that bounds the rewritten tree without building the rewritten string.
 */
function assertSecParseLimits(xml) {
  let depth = 0;
  let nodes = 0;
  const count = (n = 1) => {
    if ((nodes += n) > MAX_SEC_DOM_NODES) {
      throw new Error(`document has more than ${MAX_SEC_DOM_NODES} nodes`);
    }
  };
  for (let i = xml.indexOf('&'); i !== -1; i = xml.indexOf('&', i + 1)) count(2);
  const tokenizer = new XmlTokenParser({
    onopentag() {
      count();
      if (++depth > MAX_SEC_NESTING_DEPTH) {
        throw new Error(`elements nested more than ${MAX_SEC_NESTING_DEPTH} levels deep`);
      }
    },
    onclosetag() { depth--; },
    onattribute() { count(); },
    ontext() { count(); },
    oncomment() { count(); },
    oncdatastart() { count(); },
    onprocessinginstruction() { count(); },
  }, { lowerCaseAttributeNames: false, decodeEntities: true, xmlMode: true });
  tokenizer.write(xml);
  tokenizer.end();
}

/**
 * @param {Object} deps
 * @param {import('./storage-local.cjs').LocalStorageBackend} deps.storage
 * @param {Map<string, import('yjs').Doc>} deps.boundDocs
 * @param {(roomId: string) => Promise<void>} deps.flushRoom
 * @param {(tenant: string, roomId: string) => Promise<void>} [deps.deleteRoomTransactionally]
 *   the single room-deletion seam (architecture-review candidate #4). Owns the
 *   whole tombstone -> storage.deleteRoom -> (rollback-on-fail | evict-on-ok)
 *   ordering so the route never re-assembles it: a store racing deleteRoom can't
 *   resurrect the room and a FAILED deleteRoom can't destroy the still-live doc
 *   (ADR-0017 "Live-session revocation"). Rethrows a deleteRoom failure so the
 *   route still surfaces 500. When absent (bare createHttpHandler test harnesses
 *   with no collab-server wiring), the route falls back to storage.deleteRoom
 *   alone — same behavior those harnesses relied on before the seam existed.
 * @param {number} deps.maxDocBytes
 */
function createHttpHandler({ storage, boundDocs, flushRoom, deleteRoomTransactionally, revokeLiveSessions, withAclLock, maxDocBytes, residentBudget = null, roomQuota = null, authProvider, allowedOrigin = DEFAULT_ALLOWED_ORIGIN, allowedHosts = '', getActiveUsers, rateLimiter, trustedProxies = null, roomHealth }) {
  // Parse rate limit config once at handler creation, not per-request
  const HTTP_READ_RATE = Number(process.env.SIM_RATE_LIMIT_HTTP_READ_PER_MIN || 60);
  const HTTP_WRITE_RATE = Number(process.env.SIM_RATE_LIMIT_HTTP_WRITE_PER_MIN || 20);

  // ── GET /rooms cost bounds ──────────────────────────────────────────
  // One request lists one bounded page from storage (storage.listRoomsPage:
  // at most LIST_PAGE_SIZE ids, a bounded number of backend keys) and does
  // per-room work only for that page: the ACL (auth only, from the storage's
  // listing ACL cache, so repeat listings do not re-read every ACL), a stat,
  // and, only when the room is not resident and its .ydoc changed since it
  // was last listed, the .ydoc alone (no .SEC / comments / lint). Extracted
  // metadata is cached by (mtime, size), so repeated listings decode nothing.
  // The backend's page cursor reaches the client only sealed, bound to its
  // tenant and principal (LIST_CURSOR_TTL_MS). At most
  // LIST_MAX_CONCURRENT_PER_TENANT listings run per tenant and
  // LIST_MAX_CONCURRENT process-wide; more get 503.
  const LIST_PAGE_SIZE = 200;
  const LIST_MAX_CONCURRENT = 16;
  const LIST_MAX_CONCURRENT_PER_TENANT = 2;
  const LIST_META_CACHE_MAX = 10000;
  const LIST_CURSOR_TTL_MS = 5 * 60 * 1000;
  const listMetaCache = new Map(); // composite -> { lastModified, sizeBytes, meta }
  const listInFlightByTenant = new Map();
  let listInFlight = 0;
  // Page cursors are sealed (AES-256-GCM, a key that never leaves this
  // process): the client holds an opaque token it cannot read or forge, the
  // server keeps no per-cursor state, and a token only opens for the same
  // tenant and principal before it expires.
  const LIST_CURSOR_KEY = crypto.randomBytes(32);
  function listPrincipal(req) {
    return (req.user && typeof req.user.id === 'string') ? req.user.id : '';
  }
  function sealListCursor(req, tenant, cursor) {
    if (cursor == null) return null;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', LIST_CURSOR_KEY, iv);
    const plain = Buffer.from(JSON.stringify({ t: tenant, p: listPrincipal(req), c: cursor, e: Date.now() + LIST_CURSOR_TTL_MS }), 'utf-8');
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }
  // The backend cursor inside a client token, or undefined when the token
  // is malformed, forged, expired, or for another tenant or principal.
  function openListCursor(req, tenant, token) {
    try {
      const raw = Buffer.from(String(token), 'base64url');
      if (raw.length < 29 || raw.length > 8192) return undefined;
      const decipher = crypto.createDecipheriv('aes-256-gcm', LIST_CURSOR_KEY, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      const v = JSON.parse(plain.toString('utf-8'));
      if (!v || typeof v.c !== 'string' || v.t !== tenant || v.p !== listPrincipal(req)) return undefined;
      if (!(Date.now() < v.e)) return undefined;
      return v.c;
    } catch {
      return undefined;
    }
  }

  // ── Room quotas (POST /rooms) ── see room-quota.cjs. collab-server shares
  // one quota object with SecWriterDatabase (rooms a WebSocket session
  // creates count too); bare test harnesses get their own.
  const quota = roomQuota || createRoomQuota({ storage, requiresAuth: !!authProvider?.requiresAuth, log });

  function cacheListMeta(composite, value) {
    listMetaCache.delete(composite);
    listMetaCache.set(composite, value);
    if (listMetaCache.size > LIST_META_CACHE_MAX) {
      listMetaCache.delete(listMetaCache.keys().next().value); // oldest
    }
  }
  // { sectionNumber, sectionTitle, locked } from a persisted .ydoc, or null.
  // Never decodes a snapshot over the byte or struct/type limits.
  function snapshotListingMeta(ydocBytes) {
    if (!ydocBytes || ydocBytes.length > maxDocBytes) return null;
    try { assertSnapshotWithinLimits(ydocBytes); } catch { return null; }
    const Y = require('yjs');
    const tempDoc = new Y.Doc();
    try {
      Y.applyUpdate(tempDoc, ydocBytes);
      const yMeta = tempDoc.getMap('meta');
      return {
        sectionNumber: listingMetaString(yMeta.get('sectionNumber')),
        sectionTitle: listingMetaString(yMeta.get('sectionTitle')),
        locked: !!yMeta.get('locked'),
      };
    } finally {
      tempDoc.destroy();
    }
  }

  // Route both DELETE branches through the one room-deletion seam. The seam
  // (collab-server's deleteRoomTransactionally) owns the tombstone -> delete ->
  // rollback|evict ordering; the route no longer knows the protocol. Bare test
  // harnesses that construct createHttpHandler without collab-server wiring get
  // the pre-seam behavior (storage.deleteRoom alone). A thrown deleteRoom
  // failure propagates to the route's outer catch -> 500 either way.
  async function performRoomDeletion(tenant, roomId) {
    listMetaCache.delete(buildCompositeDocName(tenant, roomId));
    if (typeof deleteRoomTransactionally === 'function') {
      await deleteRoomTransactionally(tenant, roomId);
    } else {
      await storage.deleteRoom(tenant, roomId);
    }
    quota.noteDeleted(tenant, roomId);
  }

  // #267: the share route serializes its ACL RMW through the shared mutex when
  // wired (collab-server threads it in); bare test harnesses without it fall
  // back to running fn directly (no concurrent promote to race there).
  const withAclLockOrDirect = typeof withAclLock === 'function'
    ? withAclLock
    : (_key, fn) => fn();

  // #215 — room lock enforcement. The `locked` flag (yMeta.locked + lockedBy)
  // was write-only metadata: DELETE/upload/PATCH never consulted it, so a locked
  // room could still be destroyed or overwritten. These helpers read the lock
  // state (live doc preferred, else persisted bytes) and decide whether the
  // caller may mutate. Amends ADR-0014.
  function readRoomLock(composite, ydocBytes) {
    const live = boundDocs && boundDocs.get(composite);
    if (live) {
      try {
        const m = live.getMap('meta');
        return { locked: !!m.get('locked'), lockedBy: listingMetaString(m.get('lockedBy')) };
      } catch { /* fall through to persisted bytes */ }
    }
    if (ydocBytes) {
      const Y = require('yjs');
      const tmp = new Y.Doc();
      try {
        // A snapshot over the byte or struct/type limits is not decoded (a
        // decode could cost about 100x its size in heap); it throws into the
        // catch below like any other undecodable snapshot.
        if (ydocBytes.length > maxDocBytes) throw new Error('over byte cap');
        assertSnapshotWithinLimits(ydocBytes);
        Y.applyUpdate(tmp, ydocBytes);
        const m = tmp.getMap('meta');
        return { locked: !!m.get('locked'), lockedBy: listingMetaString(m.get('lockedBy')) };
      } catch {
        // Non-Yjs bytes (or decode failure) — treat as unlocked rather than brick.
        return { locked: false, lockedBy: null };
      } finally {
        tmp.destroy();
      }
    }
    return { locked: false, lockedBy: null };
  }

  // Actor identity: authenticated subject when auth is on, else the client-supplied
  // X-Actor-Id header / ?actorId= query (the same identity.id the client writes to
  // lockedBy when locking). Under auth=none this is a cooperative lock — the whole
  // data plane is already unauthenticated (#215 acknowledges this).
  function getActorId(req, url) {
    if (req.user && req.user.id) return String(req.user.id);
    const q = url.searchParams.get('actorId');
    if (q) return q;
    const h = req.headers['x-actor-id'];
    if (h) return String(h);
    return null;
  }

  // Tenant for storage keys: the validated token's tenant under auth, else the
  // reserved _public sentinel under auth=none. NEVER derived from body/header.
  // Only valid AFTER checkPrincipal has passed (req.user.tenant present + non-sentinel).
  function resolveTenant(req) {
    if (authProvider?.requiresAuth) return sanitize(req.user.tenant);
    return PUBLIC_TENANT;
  }

  // Map an authorize()/checkPrincipal() denial to an HTTP response. Returns
  // true if the request was denied (caller should `return`).
  function denied(res, decision) {
    if (decision.ok) return false;
    const map = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found' };
    res.writeHead(decision.status, { 'Content-Type': 'text/plain' });
    res.end(map[decision.status] || 'Error');
    return true;
  }

  // Lock actor: the authenticated subject under auth (NEVER the body/header
  // fallback, which a different user could spoof); the cooperative actorId
  // under auth=none.
  function lockActor(req, url) {
    return authProvider?.requiresAuth ? String(req.user.id) : getActorId(req, url);
  }

  // Blocked when the room is locked and the actor is not the (non-empty) lock owner.
  // A locked room with no recorded owner blocks everyone — matches the issue's
  // verification (PATCH {locked:true} with no lockedBy must still return 423).
  function isLockBlocked(lock, actor) {
    return lock.locked && !(lock.lockedBy && actor && actor === lock.lockedBy);
  }

  function sendLocked(res, lockedBy) {
    res.writeHead(423, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Room is locked', lockedBy: lockedBy || null }));
  }

  // Error boundary for the async listener and its async req.on('end')
  // callbacks. A rejection there is otherwise unhandled, which terminates the
  // process and drops every tenant's live WebSocket sessions.
  function failRequest(res, err) {
    try {
      log.error('http.unhandled', { err: err && err.message });
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Server Error');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    } catch { /* last resort: never rethrow */ }
  }
  const guarded = (res, fn) => () => fn().catch(err => failRequest(res, err));

  // JSON control bodies (POST /rooms, PATCH /rooms/:id, PATCH /rooms/:id/share)
  // carry one id, title or subject. Count bytes while streaming and stop at the
  // cap, so an over-limit body is never concatenated or parsed. Room
  // authorization runs after the body arrives, so without this any token holder
  // (anyone under auth=none) could make the shared process buffer an unbounded
  // body. Same shape as the upload route's maxDocBytes guard.
  const MAX_JSON_BODY_BYTES = 16 * 1024;
  function readJsonBody(req, res, onBody) {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_JSON_BODY_BYTES) {
        aborted = true;
        chunks.length = 0;
        res.writeHead(413, { 'Content-Type': 'text/plain' });
        res.end(`Request body exceeds ${MAX_JSON_BODY_BYTES} byte limit`);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', guarded(res, async () => {
      if (aborted) return;
      await onBody(Buffer.concat(chunks).toString('utf-8'));
    }));
  }

  const handleRequest = async (req, res) => {
    if (!authProvider?.requiresAuth && !isHostAllowed(allowedOrigin, allowedHosts, req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Host not allowed');
      return;
    }
    // CORS: allow-list from SIM_COLLAB_ORIGIN (default: local frontends).
    // A disallowed Origin is refused outright, not just left without CORS
    // headers: "simple" cross-site POSTs (e.g. /upload) execute server-side
    // even when the browser hides the response.
    const reqOrigin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (!isOriginAllowed(allowedOrigin, reqOrigin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Origin not allowed');
      return;
    }
    const anyOrigin = isOriginAllowed(allowedOrigin, '*');
    if (anyOrigin || reqOrigin !== undefined) {
      res.setHeader('Access-Control-Allow-Origin', anyOrigin ? '*' : reqOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Actor-Id');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    // Constant base: the client-supplied Host header must not affect parsing.
    // Targets such as `//` or `/\` still fail WHATWG parsing -> 400.
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad Request');
      return;
    }

    // GET /health — unauthenticated health probe
    if (url.pathname === '/health' && req.method === 'GET') {
      const unhealthyRooms = [];
      let unhealthyCount = 0;
      if (roomHealth) {
        for (const [name, h] of roomHealth) {
          if (h.persistFailures >= 3) { unhealthyCount++; unhealthyRooms.push(name); }
        }
      }
      const status = unhealthyCount === 0 ? 'ok' : 'degraded';

      let activeConnections = 0;
      try {
        if (getActiveUsers) {
          for (const id of boundDocs.keys()) activeConnections += getActiveUsers(id).length;
        }
      } catch { /* ignore */ }

      const body = JSON.stringify({
        status,
        uptime: process.uptime(),
        rooms: { active: boundDocs ? boundDocs.size : 0, connections: activeConnections },
        // Redact room names under auth — they are cross-tenant. Counts only.
        ...(authProvider?.requiresAuth ? { unhealthyCount } : { unhealthyRooms }),
      });
      res.writeHead(status === 'ok' ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    // Per-client limit, keyed on the real client behind a trusted proxy
    // (clientAddress). Placed after /health so probes neither count against
    // nor get blocked by user-facing limits.
    if (rateLimiter) {
      const ip = clientAddress(req, trustedProxies);
      const isWrite = req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE';
      const bucket = isWrite ? 'http-write' : 'http-read';
      const limit = isWrite ? HTTP_WRITE_RATE : HTTP_READ_RATE;
      const check = rateLimiter.checkLimit(ip, bucket, limit);
      if (!check.allowed) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': String(check.retryAfter),
        });
        res.end(JSON.stringify({ error: 'Too Many Requests', retryAfter: check.retryAfter }));
        return;
      }
    }

    // Auth check — enforce when provider requires auth (e.g., auth-jwt)
    if (authProvider?.requiresAuth) {
      const token = authProvider.extractToken(req);
      if (!token) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Unauthorized');
        return;
      }
      const user = await authProvider.validateToken(token);
      if (!user) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Unauthorized');
        return;
      }
      req.user = user;
    } else if (authProvider) {
      // Optional auth: validate if token present, but don't require it
      const token = authProvider.extractToken(req);
      if (token) {
        const user = await authProvider.validateToken(token);
        if (user) req.user = user;
      }
    }

    // POST /rooms/:roomId/upload
    const uploadMatch = url.pathname.match(/^\/rooms\/([^/]+)\/upload$/);
    if (uploadMatch && req.method === 'POST') {
      const roomId = uploadMatch[1];
      const chunks = [];
      let totalSize = 0;
      let aborted = false;
      req.on('data', (chunk) => {
        // Chunks already buffered can still be emitted after req.destroy();
        // a second writeHead here would throw outside any try/catch.
        if (aborted) return;
        totalSize += chunk.length;
        if (totalSize > maxDocBytes) {
          aborted = true;
          res.writeHead(413, { 'Content-Type': 'text/plain' });
          res.end(`File exceeds ${maxDocBytes} byte limit`);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', guarded(res, async () => {
        if (aborted) return;
        try {
          const tenant = resolveTenant(req);
          // #239: upload overwrites room content → WRITE (editor + owner). A
          // viewer is denied (was READ-gated under #211's binary model where
          // every sharee could write).
          const dec = await authorize({ authProvider, storage, user: req.user, roomId, action: ACTION.WRITE });
          if (denied(res, dec)) return;
          const composite = buildCompositeDocName(tenant, roomId);

          const body = Buffer.concat(chunks);
          // .SEC files are windows-1252. latin1 is NOT a superset: bytes 0x80–0x9F
          // are C1 controls in latin1 but printable punctuation in windows-1252
          // (0x97 em-dash, 0x93/0x94 curly quotes, 0x95 bullet, 0x80 euro). A pure-JS
          // decoder (NOT TextDecoder) avoids depending on Node's ICU build — a
          // small-ICU Node decodes 'windows-1252' like latin1 and re-encodes to '?'
          // (issue #212). decodeWindows1252 is the exact inverse of the export encoder.
          const { decodeWindows1252 } = await import('../src/lib/encoding.js');
          const secContent = decodeWindows1252(body);

          const { parseSEC } = await import('../src/lib/sec-parser.js');
          // A file the parser rejects (malformed XML, DOCTYPE, over-deep
          // nesting, too many nodes) is a client error, not a server failure.
          let blocks;
          try {
            assertSecParseLimits(secContent);
            blocks = parseSEC(secContent);
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end(`Failed to parse SEC file: ${err.message}`);
            return;
          }
          if (!blocks || blocks.length === 0) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Failed to parse SEC file — no blocks extracted');
            return;
          }
          // Structural cap (line breaks per block, nodes and blocks per room)
          // so seeding and the inline migrateRoom below stay bounded.
          if (exceedsMigrationLimits(blocks.map((b) => [{ insert: b.html }]))) {
            res.writeHead(413, { 'Content-Type': 'text/plain' });
            res.end('File exceeds structural limits (too many line breaks or blocks)');
            return;
          }
          // Bound what the parser PRODUCED, not just the request body: every
          // block's html plus its serialized table / ref payloads and
          // scalars, as stored. Checked before any Yjs work.
          if (parsedBlocksBytes(blocks) > maxDocBytes) {
            res.writeHead(413, { 'Content-Type': 'text/plain' });
            res.end(`Parsed document exceeds ${maxDocBytes} byte limit`);
            return;
          }
          // Room must have a live Y.Doc (at least one client connected via WS).
          // Without an active doc, there's nowhere to apply the parsed blocks.
          const ydoc = boundDocs.get(composite);
          if (!ydoc) {
            res.writeHead(409, { 'Content-Type': 'text/plain' });
            res.end(`Room "${roomId}" has no active session — join via WebSocket first`);
            return;
          }

          // #215 — refuse to overwrite a locked room unless the caller owns the lock.
          const lock = readRoomLock(composite, null);
          if (isLockBlocked(lock, lockActor(req, url))) {
            sendLocked(res, lock.lockedBy);
            return;
          }

          // Dry run on a private COPY of the live doc (so its existing
          // structs and tombstones count too): seed + migrate exactly as
          // below, then measure the encoded size and the struct/type counts.
          // The live doc is touched (and the result broadcast) only if they
          // fit. The copy is bounded: the live doc is held to the same limits.
          {
            const Y = require('yjs');
            const scratch = new Y.Doc({ gc: true });
            try {
              Y.applyUpdate(scratch, Y.encodeStateAsUpdate(ydoc));
              seedRoomFromBlocks(scratch, blocks);
              migrateRoom(scratch, { log: QUIET_LOG });
              const encodedBytes = Y.encodeStateAsUpdate(scratch).byteLength;
              const counts = countDoc(scratch);
              const tooBig = encodedBytes > maxDocBytes || !withinLimits(counts);
              if (tooBig) {
                res.writeHead(413, { 'Content-Type': 'text/plain' });
                res.end(`Parsed document exceeds the room size limit (${maxDocBytes} bytes)`);
                return;
              }
              // Process-wide resident-document budget (resident-budget.cjs).
              const cost = estimateHeapBytes({ bytes: encodedBytes, structs: counts.structs, types: counts.types });
              if (residentBudget && !residentBudget.tryCharge(composite, cost)) {
                res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '30' });
                res.end('Server document memory budget exhausted — retry later');
                return;
              }
            } finally {
              scratch.destroy();
            }
          }

          seedRoomFromBlocks(ydoc, blocks);
          // #248 — seedRoomFromBlocks writes legacy Y.Text html slots and clears
          // the migration sentinels, relying on the v1→v2 broker re-running on the
          // "next WS upgrade". Under Hocuspocus the broker only runs once per room
          // load (onLoadDocument, warm doc), so an in-memory upload never re-fires
          // it — the seeded Y.Text slots stay unbound by PmEditableBlock's
          // ySyncPlugin (which binds Y.XmlFragment) and live edits don't sync to
          // peers. Call the pure broker directly here (NOT migrationCoordinator,
          // whose per-docName cache short-circuits as alreadyV2 after the empty
          // first load) to promote Y.Text → Y.XmlFragment on the live doc. The
          // migrate-v2 ops broadcast to connected clients, which re-bind via the
          // already-handled broker-swap path.
          migrateRoom(ydoc, { log });
          // Await persist so the 200 only follows a durable write. flushRoom
          // routes through SecWriterDatabase.store, which swallows + counts its
          // own storage failures and resolves to false rather than throwing —
          // so check the result and return a 5xx, else the client trusts a false
          // 200 for a write that never landed (#249 review).
          const persisted = await flushRoom(composite);
          if (!persisted) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('Upload parsed but failed to persist — please retry');
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, blocks: blocks.length }));
        } catch (err) {
          log.error('upload.failed', { roomId, err: err.message });
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(`Upload failed: ${err.message}`);
        }
      }));
      return;
    }

    // GET /rooms/:roomId/sec  or  GET /rooms/:roomId/comments
    const dlMatch = url.pathname.match(/^\/rooms\/([^/]+)\/(sec|comments)$/);
    if (dlMatch && req.method === 'GET') {
      const [, roomId, artifact] = dlMatch;
      try {
        const tenant = resolveTenant(req);
        const dec = await authorize({ authProvider, storage, user: req.user, roomId, action: ACTION.READ });
        if (denied(res, dec)) return;
        const data = await storage.readRoom(tenant, roomId);
        if (!data) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end(`Room "${roomId}" not found`);
          return;
        }

        if (artifact === 'sec') {
          if (!data.secBytes) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('SEC file not yet generated for this room');
            return;
          }
          // Try to get a meaningful filename from yMeta
          let fileName = `${roomId}.SEC`;
          const ydoc = boundDocs.get(buildCompositeDocName(tenant, roomId));
          if (ydoc) {
            try {
              const yMeta = ydoc.getMap('meta');
              // Peer-written: only a bounded string, reduced to filename-safe
              // ASCII so a quote, CR/LF or non-latin1 char can't break the
              // header (writeHead throws on invalid chars -> 500).
              const sn = listingMetaString(yMeta.get('sectionNumber'));
              const safe = sn && sn.replace(/\s+/g, '_').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 128);
              if (safe) fileName = `${safe}.SEC`;
            } catch { /* use default */ }
          }
          res.writeHead(200, {
            'Content-Type': 'application/xml; charset=windows-1252',
            'Content-Disposition': `attachment; filename="${fileName}"`,
          });
          res.end(Buffer.from(data.secBytes));
        } else {
          // comments
          if (!data.commentsJson) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ version: 1, comments: [] }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(data.commentsJson);
        }
      } catch (err) {
        log.error('download.failed', { roomId, artifact, err: err.message });
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`Download failed: ${err.message}`);
      }
      return;
    }

    // GET /rooms/:roomId/acl — owner-only; the collaborator+role list backing
    // the client share dialog (#239). Normalizes both sidecar shapes to
    // { ownerId, roles: { "<sub>": "viewer"|"editor" } } so the UI never sees
    // the legacy `sharedWith` form.
    const aclMatch = url.pathname.match(/^\/rooms\/([^/]+)\/acl$/);
    if (aclMatch && req.method === 'GET') {
      const roomId = aclMatch[1];
      try {
        const tenant = resolveTenant(req);
        const dec = await authorize({ authProvider, storage, user: req.user, roomId, action: ACTION.SHARE });
        if (denied(res, dec)) return;
        const acl = await storage.readAcl(tenant, roomId);
        if (!acl) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Room "${roomId}" not found` }));
          return;
        }
        const roles = {};
        if (acl.roles && typeof acl.roles === 'object') {
          for (const [uid, r] of Object.entries(acl.roles)) {
            if (r === 'viewer' || r === 'editor') roles[uid] = r;
          }
        } else if (Array.isArray(acl.sharedWith)) {
          for (const uid of acl.sharedWith) roles[uid] = 'editor';
        }
        // #267: surface pending invites + cached display names. STRICTLY
        // read-only — normalize for the response, never persist from this path
        // (a write here would be a 4th unserialized RMW site that could lose a
        // share/promote update). See the full-object-RMW invariant in the spec.
        const pending = (acl.pending && typeof acl.pending === 'object') ? acl.pending : {};
        const display = (acl.display && typeof acl.display === 'object') ? acl.display : {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ownerId: acl.ownerId, roles, pending, display }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`ACL read failed: ${err.message}`);
      }
      return;
    }

    // POST /rooms — create a new room
    if (url.pathname === '/rooms' && req.method === 'POST') {
      readJsonBody(req, res, async (raw) => {
        try {
          const body = JSON.parse(raw);
          const rawId = body && body.id;
          if (!rawId || typeof rawId !== 'string') {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Missing or invalid room id');
            return;
          }
          // Sanitize: [a-zA-Z0-9_-], max 64 chars
          const id = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
          if (!id) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Invalid room id after sanitization');
            return;
          }
          const pre = checkPrincipal(authProvider, req.user);
          if (denied(res, pre)) return;
          const tenant = resolveTenant(req);
          const created = await quota.serialize(tenant, async () => {
            // Fast-path existence check. NOT the race guard — that's the
            // atomic ACL claim below. This also catches a .ydoc with no ACL
            // (legacy/quarantine-flushed rooms), which the claim alone would
            // let a creator silently adopt.
            const existing = await storage.readRoom(tenant, id);
            const existingAcl = authProvider?.requiresAuth ? await storage.readAcl(tenant, id) : null;
            if (existing || existingAcl) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `Room "${id}" already exists` }));
              return false;
            }
            // Quotas (room-quota.cjs): checked and charged under the
            // per-tenant admission lock.
            let index;
            try {
              index = await quota.indexFor(tenant);
            } catch (err) {
              log.warn('room-quota.index-unavailable', { err: err && err.message });
              res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '5' });
              res.end('Room limits are being computed — retry shortly');
              return false;
            }
            const refused = quota.refusal(index, id, authProvider?.requiresAuth ? req.user.id : null);
            if (refused) {
              res.writeHead(429, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                error: refused === 'owner'
                  ? `You have reached your limit of ${quota.maxPerOwner} rooms`
                  : `This workspace has reached its limit of ${quota.maxPerTenant} rooms`,
              }));
              return false;
            }
            // Create empty Y.Doc with optional displayName in yMeta
            const Y = require('yjs');
            const ydoc = new Y.Doc();
            if (body.displayName) {
              const yMeta = ydoc.getMap('meta');
              ydoc.transact(() => {
                yMeta.set('sectionTitle', String(body.displayName));
              });
            }
            const ydocBytes = Buffer.from(Y.encodeStateAsUpdate(ydoc));
            ydoc.destroy();

            // Crash-order (ADR-0005 amendment): ACL sidecar FIRST, then .ydoc.
            // A crash between the two leaves the room absent (no .ydoc → 404),
            // never an ownerless/hijackable room.
            //
            // The ACL write is an ATOMIC claim (conditional put): two
            // concurrent creates of the same id both pass the existence check
            // above, but exactly one wins the claim — the loser 409s instead
            // of overwriting the winner's ACL (silent ownership transfer).
            // Under auth=none there is no ACL to claim; the residual race
            // (last writeRoom wins) is benign — both writers produce an
            // identical fresh empty doc in the shared _public namespace.
            if (authProvider?.requiresAuth) {
              // #239: new rooms use the graded `roles` shape (empty = owner-only
              // until shared). roleOf() still read-compat's #211's `sharedWith`
              // shape for rooms created before this change.
              const claimed = await storage.writeAclIfAbsent(tenant, id, { ownerId: req.user.id, roles: {} });
              if (!claimed) {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `Room "${id}" already exists` }));
                return;
              }
            }
            await storage.writeRoom(tenant, id, { ydocBytes, secBytes: null, commentsJson: null });
            quota.noteCreated(tenant, id, authProvider?.requiresAuth ? req.user.id : null);
            return true;
          });
          if (!created) return;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id, ok: true }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(`Create room failed: ${err.message}`);
        }
      });
      return;
    }

    // DELETE /rooms/:roomId — delete a room
    const deleteMatch = url.pathname.match(/^\/rooms\/([^/]+)$/);
    if (deleteMatch && req.method === 'DELETE') {
      const roomId = deleteMatch[1];
      try {
        const tenant = resolveTenant(req);
        const dec = await authorize({ authProvider, storage, user: req.user, roomId, action: ACTION.DELETE });
        if (denied(res, dec)) return;
        const composite = buildCompositeDocName(tenant, roomId);
        const existing = await storage.readRoom(tenant, roomId);
        if (!existing) {
          // Orphan-ACL recovery: a crash during create can leave an ACL sidecar
          // with no .ydoc. authorize(DELETE) above already confirmed the caller
          // owns it, so clear the orphan (and its migration-cache entry) to make
          // the id reclaimable rather than permanently bricked. Still 404 — the
          // room proper never finished creating.
          if (authProvider?.requiresAuth && (await storage.readAcl(tenant, roomId))) {
            await performRoomDeletion(tenant, roomId);
          }
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Room "${roomId}" not found` }));
          return;
        }
        // #215 — refuse to delete a locked room unless the caller owns the lock.
        const lock = readRoomLock(composite, existing.ydocBytes);
        if (isLockBlocked(lock, lockActor(req, url))) {
          sendLocked(res, lock.lockedBy);
          return;
        }
        // Room deletion is a transaction, not a sequence the route assembles:
        // performRoomDeletion -> deleteRoomTransactionally owns tombstone ->
        // storage.deleteRoom -> (rollback-on-fail | evict+kick-on-ok). That
        // ordering guards two correctness invariants — a store racing deleteRoom
        // must not resurrect the room (#268/ADR-0017), and a FAILED deleteRoom
        // must not destroy the still-live doc + its unflushed edits (review
        // finding #1). A deleteRoom throw rolls the tombstone back and rethrows,
        // surfacing 500 below with the room fully live. See the seam's doc block
        // in collab-server.cjs for the per-step detail.
        await performRoomDeletion(tenant, roomId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`Delete room failed: ${err.message}`);
      }
      return;
    }

    // PATCH /rooms/:roomId/share — owner-only. Two variants:
    //   { userId, action:'add'|'remove', role? } — raw-sub grant (unchanged behavior)
    //   { email,  action:'add'|'remove', role? } — #267 pending-by-email invite
    // Every write is a FULL-OBJECT read-modify-write (writeAcl overwrites the
    // whole blob) under the shared ACL mutex, preserving roles + pending + display.
    const shareMatch = url.pathname.match(/^\/rooms\/([^/]+)\/share$/);
    if (shareMatch && req.method === 'PATCH') {
      const roomId = shareMatch[1];
      readJsonBody(req, res, async (raw) => {
        try {
          const tenant = resolveTenant(req);
          const dec = await authorize({ authProvider, storage, user: req.user, roomId, action: ACTION.SHARE });
          if (denied(res, dec)) return;

          const body = JSON.parse(raw);
          const action = body && body.action;
          const role = body && body.role;
          const rawEmail = body && body.email;
          const userId = body && body.userId;
          const isEmail = typeof rawEmail === 'string' && rawEmail.length > 0;

          if (action !== 'add' && action !== 'remove') {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('action must be "add" or "remove"');
            return;
          }
          if (!isEmail && (typeof userId !== 'string' || !userId)) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Body must include userId or email');
            return;
          }
          if (action === 'add' && role !== undefined && !GRANTABLE_ROLES.includes(role)) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end(`role must be one of ${GRANTABLE_ROLES.join(', ')}`);
            return;
          }
          const email = isEmail ? normalizeEmail(rawEmail) : null;
          if (isEmail && action === 'add' && !isValidEmailShape(email)) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Malformed email');
            return;
          }
          // The subject becomes a KEY in the persisted roles/pending/display maps
          // (`roles[subjectKey] = role`), so refuse prototype-mutating names and
          // control characters before any write. Every map write below goes
          // through this ONE validated binding — not `email` / `userId` directly.
          const subjectKey = isEmail ? email : userId;
          if (!isSafeAclKey(subjectKey)) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Invalid userId or email');
            return;
          }

          const composite = buildCompositeDocName(tenant, roomId);
          const now = Date.now();
          const ttlMs = pendingInviteTtlMs();
          const outcome = { status: 200 };

          await withAclLockOrDirect(composite, async () => {
            const acl = await storage.readAcl(tenant, roomId);
            // authorize() confirmed acl existed; a concurrent DELETE could have
            // removed it since (TOCTOU) — fail closed with 404, not a 500 NPE.
            if (!acl) { outcome.status = 404; return; }

            // The working copies are Maps, not plain objects: the subject key is
            // request-controlled, and a Map cannot be prototype-polluted by a
            // key like `__proto__` the way `obj[key] = v` can (belt-and-braces
            // with the isSafeAclKey 400 above; also what CodeQL's
            // js/remote-property-injection recognizes). Persisted shape is
            // unchanged — Object.fromEntries at the end.
            // Fold current roles into the graded shape (migrate #211 sharedWith).
            const roles = new Map();
            if (acl.roles && typeof acl.roles === 'object') {
              for (const [uid, r] of Object.entries(acl.roles)) if (r === 'viewer' || r === 'editor') roles.set(uid, r);
            } else if (Array.isArray(acl.sharedWith)) {
              for (const uid of acl.sharedWith) roles.set(uid, 'editor');
            }
            const pending = new Map(Object.entries((acl.pending && typeof acl.pending === 'object') ? acl.pending : {}));
            const display = new Map(Object.entries((acl.display && typeof acl.display === 'object') ? acl.display : {}));

            // Prune expired pending first (reuse the exported predicate — no
            // inline re-implementation to drift), so the cap counts only LIVE invites.
            for (const [e, entry] of pending) {
              if (isPendingExpired(entry, now, ttlMs)) pending.delete(e);
            }

            if (isEmail) {
              if (action === 'add') {
                if (!pending.has(subjectKey) && pending.size >= MAX_PENDING_INVITES) { outcome.status = 429; return; }
                pending.set(subjectKey, { role: role || 'editor', invitedBy: req.user.id, invitedAt: new Date(now).toISOString() });
              } else {
                outcome.pendingRemoved = pending.has(subjectKey);
                pending.delete(subjectKey);
              }
            } else {
              outcome.prevRole = roleOf(acl, subjectKey);
              if (action === 'add') roles.set(subjectKey, role || 'editor'); else { roles.delete(subjectKey); display.delete(subjectKey); }
              outcome.newRole = action === 'add' ? (role || 'editor') : null;
            }
            roles.delete(acl.ownerId); // a grant entry may never equal the owner

            const next = {
              ...acl,
              roles: Object.fromEntries(roles),
              pending: Object.fromEntries(pending),
              display: Object.fromEntries(display),
            };
            delete next.sharedWith; // #239 folded into `roles` above; drop the legacy key so it isn't persisted forever
            // Cap only gates ADD (the only action that grows the blob). A REMOVE
            // shrinks it, so it must never be blocked — otherwise an already
            // over-cap ACL (reachable only via direct-storage/migration edits,
            // never this route) would have no recovery path.
            if (action === 'add' && exceedsAclByteCap(next)) { outcome.status = 400; return; }
            await storage.writeAcl(tenant, roomId, next);
            outcome.roles = next.roles;
          });

          if (outcome.status === 404) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
          if (outcome.status === 429) { res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end(`Too many pending invites (max ${MAX_PENDING_INVITES})`); return; }
          if (outcome.status === 400) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('ACL too large'); return; }

          // #268/#267 live-session revocation. Email remove: kick any session
          // whose token email matches (the bound sub is unknown until connect —
          // major #4). Raw-sub remove/downgrade: kick the sub (unchanged #268).
          if (revokeLiveSessions) {
            if (isEmail) {
              if (action === 'remove' && outcome.pendingRemoved) revokeLiveSessions(tenant, roomId, { emails: [email] });
            } else {
              const isRemoval = action === 'remove';
              const isDowngrade = outcome.newRole === 'viewer' && outcome.prevRole === 'editor';
              if (isRemoval || isDowngrade) revokeLiveSessions(tenant, roomId, { subjects: [userId] });
            }
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, roles: outcome.roles || {} }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(`Share failed: ${err.message}`);
        }
      });
      return;
    }

    // PATCH /rooms/:roomId — update room settings
    const patchMatch = url.pathname.match(/^\/rooms\/([^/]+)$/);
    if (patchMatch && req.method === 'PATCH') {
      const roomId = patchMatch[1];
      readJsonBody(req, res, async (raw) => {
        try {
          const body = JSON.parse(raw);
          const tenant = resolveTenant(req);
          const touchesLock = body.locked !== undefined || body.lockedBy !== undefined || body.lockedByName !== undefined;
          // #239: lock fields are owner-only (LOCK_ADMIN); other settings
          // (displayName) are a content mutation → WRITE (editor + owner, not
          // viewer). Under #211 the non-lock branch was READ-gated.
          const dec = await authorize({
            authProvider, storage, user: req.user, roomId,
            action: touchesLock ? ACTION.LOCK_ADMIN : ACTION.WRITE,
          });
          if (denied(res, dec)) return;
          const composite = buildCompositeDocName(tenant, roomId);
          const existing = await storage.readRoom(tenant, roomId);
          if (!existing) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Room "${roomId}" not found` }));
            return;
          }
          // #215 — a locked room's settings (including unlock) may only be changed
          // by the lock owner. Reads CURRENT state: locking an unlocked room is
          // always allowed; once locked, only lockedBy can mutate or unlock.
          const lock = readRoomLock(composite, existing.ydocBytes);
          if (isLockBlocked(lock, lockActor(req, url))) {
            sendLocked(res, lock.lockedBy);
            return;
          }
          // Load persisted Y.Doc and update yMeta fields. A snapshot over the
          // byte or struct/type limits is never decoded here.
          try {
            if (existing.ydocBytes.length > maxDocBytes) throw new Error('over byte cap');
            assertSnapshotWithinLimits(existing.ydocBytes);
          } catch {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Room exceeds document limits' }));
            return;
          }
          const Y = require('yjs');
          const ydoc = new Y.Doc();
          Y.applyUpdate(ydoc, existing.ydocBytes);
          const yMeta = ydoc.getMap('meta');
          ydoc.transact(() => {
            if (body.displayName !== undefined) yMeta.set('sectionTitle', String(body.displayName));
            if (body.locked !== undefined) yMeta.set('locked', !!body.locked);
            if (body.lockedBy !== undefined) yMeta.set('lockedBy', String(body.lockedBy));
            if (body.lockedByName !== undefined) yMeta.set('lockedByName', String(body.lockedByName));
          });
          const ydocBytes = Buffer.from(Y.encodeStateAsUpdate(ydoc));
          ydoc.destroy();

          listMetaCache.delete(composite);
          await storage.writeRoom(tenant, roomId, {
            ydocBytes,
            secBytes: existing.secBytes,
            commentsJson: existing.commentsJson,
            lintJson: existing.lintJson,
          });

          // Also update live doc in boundDocs if active
          const liveDoc = boundDocs.get(composite);
          if (liveDoc) {
            const liveMeta = liveDoc.getMap('meta');
            liveDoc.transact(() => {
              if (body.displayName !== undefined) liveMeta.set('sectionTitle', String(body.displayName));
              if (body.locked !== undefined) liveMeta.set('locked', !!body.locked);
              if (body.lockedBy !== undefined) liveMeta.set('lockedBy', String(body.lockedBy));
              if (body.lockedByName !== undefined) liveMeta.set('lockedByName', String(body.lockedByName));
            }, 'local-meta');
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(`Patch room failed: ${err.message}`);
        }
      });
      return;
    }

    // GET /rooms — list rooms with metadata, one bounded page per request.
    // ?cursor=<nextCursor of the previous page>; the response carries
    // nextCursor (null on the last page). A cursor expires after
    // LIST_CURSOR_TTL_MS (400 when invalid); the client restarts from the
    // first page. See the LIST_* bounds above.
    if (url.pathname === '/rooms' && req.method === 'GET') {
      const pre = checkPrincipal(authProvider, req.user);
      if (denied(res, pre)) return;
      const tenant = resolveTenant(req);
      const tenantInFlight = listInFlightByTenant.get(tenant) || 0;
      if (listInFlight >= LIST_MAX_CONCURRENT || tenantInFlight >= LIST_MAX_CONCURRENT_PER_TENANT) {
        res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '1' });
        res.end('Too many concurrent room listings — retry shortly');
        return;
      }
      listInFlight++;
      listInFlightByTenant.set(tenant, tenantInFlight + 1);
      try {
        const token = url.searchParams.get('cursor');
        let backendCursor = null;
        if (token) {
          backendCursor = openListCursor(req, tenant, token);
          if (backendCursor === undefined) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid or expired cursor' }));
            return;
          }
        }
        const page = await listStoragePage(storage, tenant, backendCursor, LIST_PAGE_SIZE);
        const pageIds = page.ids.slice(0, LIST_PAGE_SIZE);
        const rooms = [];
        const clientGone = () => req.destroyed || res.destroyed;

        for (const id of pageIds) {
          // Yield to the event loop every iteration. Y.applyUpdate below is
          // CPU-bound and synchronous, and the surrounding storage awaits may
          // resolve from OS file cache without releasing the loop. Without
          // this yield, listing N persisted rooms freezes the loop for
          // N * decode_ms — enough to starve WS handshakes and HTTP handlers
          // for other clients. See issue #100.
          await new Promise(resolve => setImmediate(resolve));
          // Stop working for a client that has gone away.
          if (clientGone()) return;

          // Private-by-default: the tenant listing alone would expose every
          // same-tenant room's title, lock state, and active-user roster to
          // non-members. Filter to ACL members (owner or sharee) off the
          // cheap sidecar; rooms with no ACL (legacy/orphan) are hidden —
          // the same semantics as the per-room routes' 404.
          // #239: capture the caller's role so the client can badge viewers
          // and gate the owner-only Share affordance without a second request.
          // Under auth=none everyone is an editor in the _public namespace.
          let callerRole = 'editor';
          let callerViaPending = false;
          if (authProvider?.requiresAuth) {
            const acl = await readListingAcl(storage, tenant, id);
            // #267: resolveRole (not aclAllowsRead/roleOf) so a caller's OWN
            // pending-by-email invites list too — badged viaPending. Zero extra
            // I/O (the ACL is already loaded for the member filter). Genuine
            // non-members resolve to null → still excluded (unchanged 404).
            const resolved = resolveRole(acl, req.user, Date.now(), pendingInviteTtlMs());
            if (!resolved.role) continue;
            callerRole = resolved.role;
            callerViaPending = resolved.viaPending;
          }

          const composite = buildCompositeDocName(tenant, id);
          const entry = { id, displayName: id, sectionNumber: null, sectionTitle: null, lastModified: null, activeUsers: [], locked: false, sizeBytes: 0, role: callerRole, viaPending: callerViaPending };

          // Filesystem stats (also the metadata cache key).
          let stat = null;
          let missing = false;
          try {
            stat = await storage.statRoom(tenant, id);
            missing = stat == null;
            if (stat) {
              entry.lastModified = stat.lastModified;
              entry.sizeBytes = stat.sizeBytes;
            }
          } catch { /* ignore */ }

          // Try live doc first (has awareness for active users)
          const liveDoc = boundDocs.get(composite);
          // A listed id with no active .ydoc and no live doc is not a room
          // (deleted meanwhile, or an orphan a paged listing may return).
          if (missing && !liveDoc) continue;
          if (liveDoc) {
            try {
              const yMeta = liveDoc.getMap('meta');
              entry.sectionNumber = listingMetaString(yMeta.get('sectionNumber'));
              entry.sectionTitle = listingMetaString(yMeta.get('sectionTitle'));
              entry.locked = !!yMeta.get('locked');
            } catch { /* ignore */ }
            if (typeof getActiveUsers === 'function') {
              entry.activeUsers = getActiveUsers(composite);
            }
          } else {
            // Persisted .ydoc: decoded only when it changed since it was last
            // listed (cache keyed by mtime + size).
            const lm = stat ? stat.lastModified : null;
            const mtimeKey = lm != null ? String(lm instanceof Date ? lm.getTime() : lm) : null;
            const cached = listMetaCache.get(composite);
            let meta = null;
            if (cached && mtimeKey !== null && cached.lastModified === mtimeKey && cached.sizeBytes === stat.sizeBytes) {
              meta = cached.meta;
            } else {
              try {
                const ydocBytes = typeof storage.readYdoc === 'function'
                  ? await storage.readYdoc(tenant, id)
                  : ((await storage.readRoom(tenant, id)) || {}).ydocBytes;
                if (clientGone()) return;
                meta = snapshotListingMeta(ydocBytes);
              } catch { meta = null; /* metadata is best-effort */ }
              if (mtimeKey !== null) {
                cacheListMeta(composite, { lastModified: mtimeKey, sizeBytes: stat.sizeBytes, meta });
              }
            }
            if (meta) {
              entry.sectionNumber = meta.sectionNumber;
              entry.sectionTitle = meta.sectionTitle;
              entry.locked = meta.locked;
            }
          }

          // Build displayName from metadata
          if (entry.sectionNumber && entry.sectionTitle) {
            entry.displayName = `${entry.sectionNumber} ${entry.sectionTitle}`;
          } else if (entry.sectionNumber) {
            entry.displayName = entry.sectionNumber;
          }

          rooms.push(entry);
        }

        const nextCursor = sealListCursor(req, tenant, page.cursor);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ rooms, nextCursor }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`List rooms failed: ${err.message}`);
      } finally {
        listInFlight--;
        const n = listInFlightByTenant.get(tenant) - 1;
        if (n > 0) listInFlightByTenant.set(tenant, n); else listInFlightByTenant.delete(tenant);
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  };

  return (req, res) => handleRequest(req, res).catch(err => failRequest(res, err));
}

module.exports = { createHttpHandler, DEFAULT_ALLOWED_ORIGIN, isOriginAllowed };

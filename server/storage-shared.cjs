/**
 * Shared storage primitives for SecWriter room backends.
 *
 * Owns the cross-backend room-persistence vocabulary so the three concrete
 * backends (local, azure, s3) don't independently re-derive it:
 *
 *   - sanitize() — single source of truth for room-id normalization
 *   - ARTIFACT_CATALOG — the four optional sidecar artifact kinds plus ydoc,
 *     in their required write-order contract (.ydoc LAST = source of truth)
 *   - ARTIFACT_KIND_* — kind constants used by the base class and adapters
 *
 * CJS on purpose (see ADR-0001).
 */
'use strict';

/**
 * Sanitize a room name: keep only [a-zA-Z0-9_-], max 64 chars.
 * Empty/all-stripped names fall back to 'default'.
 */
function sanitize(name) {
  const safe = String(name).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return safe || 'default';
}

const ARTIFACT_KIND_YDOC = 'ydoc';
const ARTIFACT_KIND_SEC = 'sec';
const ARTIFACT_KIND_COMMENTS = 'comments';
const ARTIFACT_KIND_LINT = 'lint';
const ARTIFACT_KIND_ACL = 'acl';
const PUBLIC_TENANT = '_public';
// Every adapter's key layout embeds the literal 'archive' as the archive
// namespace prefix (sibling of the tenant namespaces). A token tenant that
// sanitizes to this value would address rooms INSIDE the archive tree —
// creatable and joinable but invisible to the active listings and the
// sweep parsers. checkPrincipal reserves it alongside PUBLIC_TENANT.
const ARCHIVE_NAMESPACE = 'archive';

// Byte budget for the comments sidecar. The store omits the sidecar past it
// (room-serializer.cjs), and readRoom refuses a stored one past it.
const MAX_COMMENTS_JSON_BYTES = 16 * 1024 * 1024;

// Largest sidecar readRoom will load, per kind. The .SEC is bounded by the
// 32 Mi-char store render budget; lint by the 8 MiB doc it is derived from.
const MAX_SIDECAR_READ_BYTES = Object.freeze({
  [ARTIFACT_KIND_SEC]: 64 * 1024 * 1024,
  [ARTIFACT_KIND_COMMENTS]: MAX_COMMENTS_JSON_BYTES,
  [ARTIFACT_KIND_LINT]: 64 * 1024 * 1024,
});

/**
 * The five artifacts persisted per room, in the order they must be written.
 *
 *   1. SEC     (optional sidecar — windows-1252 SEC XML)
 *   2. comments (optional sidecar — JSON)
 *   3. lint    (optional sidecar — JSON block-granular linting cache, issue #138)
 *   4. acl     (optional sidecar — JSON room access-control list)
 *   5. ydoc    (REQUIRED, source of truth — Yjs binary snapshot)
 *
 * `.ydoc` is written LAST so a sidecar failure leaves `.ydoc` at the older
 * consistent state rather than ahead of stale sidecars. The base class
 * iterates this array; adapters never decide the order themselves. Adding a
 * new artifact is a one-line edit here — RoomStorageBase fans out
 * automatically.
 */
const ARTIFACT_CATALOG = Object.freeze([
  Object.freeze({ kind: ARTIFACT_KIND_SEC,      optional: true,  contentType: 'application/octet-stream' }),
  Object.freeze({ kind: ARTIFACT_KIND_COMMENTS, optional: true,  contentType: 'application/json' }),
  Object.freeze({ kind: ARTIFACT_KIND_LINT,     optional: true,  contentType: 'application/json' }),
  Object.freeze({ kind: ARTIFACT_KIND_ACL,      optional: true,  contentType: 'application/json' }),
  Object.freeze({ kind: ARTIFACT_KIND_YDOC,     optional: false, contentType: 'application/octet-stream' }),
]);

/**
 * Map an `artifacts` argument to writeRoom into a normalized array of
 * { kind, bytes } entries in catalog order, skipping optional artifacts
 * that are null/undefined.
 *
 * Bytes are coerced to Buffer (commentsJson / lintJson strings → utf-8 buffer).
 */
function planArtifactWrites({ ydocBytes, secBytes, commentsJson, lintJson }) {
  if (ydocBytes == null) {
    throw new Error('writeRoom: ydocBytes is required');
  }
  const plan = [];
  if (secBytes != null) {
    plan.push({ kind: ARTIFACT_KIND_SEC, bytes: toBuffer(secBytes) });
  }
  if (commentsJson != null) {
    plan.push({ kind: ARTIFACT_KIND_COMMENTS, bytes: Buffer.from(commentsJson, 'utf-8') });
  }
  if (lintJson != null) {
    plan.push({ kind: ARTIFACT_KIND_LINT, bytes: Buffer.from(lintJson, 'utf-8') });
  }
  plan.push({ kind: ARTIFACT_KIND_YDOC, bytes: toBuffer(ydocBytes) });
  return plan;
}

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Buffer.from(bytes);
}

/**
 * The internal docName / storage namespace is ALWAYS composite:
 * `<tenant>/<roomId>` — two independently-sanitized halves joined by a
 * structural `/`. Under auth=none the tenant is the reserved PUBLIC_TENANT.
 * There is exactly one key shape; no flat-vs-prefixed fork.
 */
function buildCompositeDocName(tenant, roomId) {
  return `${sanitize(tenant)}/${sanitize(roomId)}`;
}

/** Split a composite docName back into { tenant, roomId } on the FIRST slash. */
function splitCompositeDocName(docName) {
  const s = String(docName);
  const i = s.indexOf('/');
  // No slash, or an empty leading segment (malformed key) → treat as a bare
  // _public room. buildCompositeDocName never emits an empty segment.
  if (i <= 0) return { tenant: PUBLIC_TENANT, roomId: s };
  return { tenant: s.slice(0, i), roomId: s.slice(i + 1) };
}

module.exports = {
  sanitize,
  toBuffer,
  PUBLIC_TENANT,
  ARCHIVE_NAMESPACE,
  ARTIFACT_KIND_YDOC,
  ARTIFACT_KIND_SEC,
  ARTIFACT_KIND_COMMENTS,
  ARTIFACT_KIND_LINT,
  ARTIFACT_KIND_ACL,
  ARTIFACT_CATALOG,
  MAX_COMMENTS_JSON_BYTES,
  MAX_SIDECAR_READ_BYTES,
  planArtifactWrites,
  buildCompositeDocName,
  splitCompositeDocName,
};

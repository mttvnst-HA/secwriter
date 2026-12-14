/**
 * S3StorageBackend — S3-compatible blob storage (Cloudflare R2, AWS S3, MinIO).
 *
 * Subclass of RoomStorageBase: shared methodset / artifact catalog / write
 * ordering live in room-storage.cjs. This file only owns S3 SDK plumbing,
 * key naming, and the historical S3 quarantine quirks (only `.ydoc` is
 * quarantined, suffix BEFORE extension, no timestamp).
 *
 * Active layout:    <safe>.{ydoc|SEC|comments.json}
 * Quarantine layout: <safe>.<reason>.ydoc           (.ydoc only)
 * Archive layout:   archive/<safe>.{ydoc|SEC|comments.json}
 *                    + object metadata `archivedat`
 *
 * Configured via SIM_S3_ENDPOINT / SIM_S3_REGION / SIM_S3_ACCESS_KEY_ID /
 * SIM_S3_SECRET_ACCESS_KEY / SIM_S3_BUCKET. See server/collab-server.cjs.
 */
'use strict';

const {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  CopyObjectCommand,
  HeadObjectCommand,
} = require('@aws-sdk/client-s3');

const { RoomStorageBase } = require('./room-storage.cjs');

// Backend list calls (1000 keys each) one listRoomsPage call may make.
const LIST_PAGE_MAX_CALLS = 5;
const {
  sanitize,
  ARTIFACT_KIND_YDOC,
  ARTIFACT_KIND_SEC,
  ARTIFACT_KIND_COMMENTS,
  ARTIFACT_KIND_LINT,
  ARTIFACT_KIND_ACL,
} = require('./storage-shared.cjs');
const { log } = require('./logger.cjs');

const EXT_BY_KIND = {
  [ARTIFACT_KIND_YDOC]: '.ydoc',
  [ARTIFACT_KIND_SEC]: '.SEC',
  [ARTIFACT_KIND_COMMENTS]: '.comments.json',
  [ARTIFACT_KIND_LINT]: '.lint.json',
  [ARTIFACT_KIND_ACL]: '.acl.json',
};

function isNotFound(err) {
  return err.name === 'NoSuchKey' ||
         err.name === 'NotFound' ||
         err.$metadata?.httpStatusCode === 404;
}

class S3StorageBackend extends RoomStorageBase {
  constructor({ client, bucket }) {
    super();
    if (!client) throw new Error('S3StorageBackend requires { client }');
    if (!bucket) throw new Error('S3StorageBackend requires { bucket }');
    this.client = client;
    this.bucket = bucket;
  }

  // ── Adapter primitives ──────────────────────────────────────────────────

  async _putBytes(key, bytes, opts = {}) {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: bytes,
      ContentType: opts.contentType || 'application/octet-stream',
    }));
  }

  async _putBytesIfAbsent(key, bytes, opts = {}) {
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: opts.contentType || 'application/octet-stream',
        IfNoneMatch: '*', // conditional create (AWS S3, R2, MinIO ≥ 2024-08)
      }));
      return true;
    } catch (err) {
      const status = err.$metadata?.httpStatusCode;
      // 412 PreconditionFailed = key exists; 409 ConditionalRequestConflict =
      // a concurrent conditional write on the same key — either way, lost.
      if (status === 412 || status === 409 ||
          err.name === 'PreconditionFailed' || err.name === 'ConditionalRequestConflict') {
        return false;
      }
      // Backend without conditional-write support (older MinIO/gateways):
      // degrade to the base's non-atomic stat-then-put rather than breaking
      // every create — but say so, since the create-claim atomicity is gone.
      if (status === 501 || err.name === 'NotImplemented') {
        log.warn('putIfAbsent.conditional-unsupported', { key });
        return super._putBytesIfAbsent(key, bytes, opts);
      }
      throw err;
    }
  }

  async _getBytes(key) {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const bytes = await res.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async _deleteKey(key) {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async _listKeys({ prefix } = {}) {
    const keys = [];
    let continuationToken;
    do {
      const cmd = new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      });
      const res = await this.client.send(cmd);
      for (const obj of res.Contents || []) keys.push(obj.Key);
      continuationToken = res.NextContinuationToken;
    } while (continuationToken);
    return keys;
  }

  async _statKey(key) {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return {
        lastModified: res.LastModified ? res.LastModified.toISOString() : null,
        sizeBytes: res.ContentLength,
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async _copyKey(srcKey, dstKey, opts = {}) {
    const cmd = {
      Bucket: this.bucket,
      CopySource: `${this.bucket}/${srcKey}`,
      Key: dstKey,
    };
    if (opts.metadata) {
      cmd.Metadata = opts.metadata;
      cmd.MetadataDirective = 'REPLACE';
    }
    await this.client.send(new CopyObjectCommand(cmd));
  }

  /**
   * One page of room ids (see RoomStorageBase.listRoomsPage). Resumes after
   * the cursor key with StartAfter and reads at most LIST_PAGE_MAX_CALLS
   * backend pages of 1000 keys, so one call is bounded however many keys
   * the tenant holds. The cursor is the last key consumed.
   */
  async listRoomsPage(tenant, { cursor = null, limit = 200 } = {}) {
    const t = sanitize(tenant);
    const prefix = this._listPrefix(false, t);
    if (cursor != null && (typeof cursor !== 'string' || !cursor.startsWith(prefix))) {
      throw new Error('listRoomsPage: cursor does not belong to this tenant');
    }
    const ids = [];
    let startAfter = cursor == null ? undefined : cursor;
    for (let calls = 0; calls < LIST_PAGE_MAX_CALLS; calls++) {
      const res = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        StartAfter: startAfter,
        MaxKeys: 1000,
      }));
      const contents = res.Contents || [];
      for (const obj of contents) {
        const parsed = this._parseActiveKey(obj.Key, ARTIFACT_KIND_YDOC);
        if (parsed && parsed.tenant === t) {
          ids.push(parsed.roomId);
          if (ids.length >= limit) return { ids, cursor: obj.Key };
        }
      }
      if (!res.IsTruncated || contents.length === 0) return { ids, cursor: null };
      startAfter = contents[contents.length - 1].Key;
    }
    return { ids, cursor: startAfter };
  }

  // ── Naming ──────────────────────────────────────────────────────────────

  _keyForArtifact(tenant, roomId, kind, opts = {}) {
    const t = sanitize(tenant);
    const safe = sanitize(roomId);
    const ext = EXT_BY_KIND[kind];
    if (opts.archived) return `archive/${t}/${safe}${ext}`;
    if (opts.quarantine) {
      // S3 historical: suffix BEFORE the extension, no timestamp. Only the
      // `.ydoc` is quarantined; the ACL must stay active (base-class
      // quarantineRoom skips it — see room-storage.cjs) so the live session
      // that triggered the quarantine keeps an owned room when its next
      // flush rewrites the `.ydoc`. Other kinds skip.
      if (kind !== ARTIFACT_KIND_YDOC) return null;
      const { reason } = opts.quarantine;
      return `${t}/${safe}.${reason}${ext}`;
    }
    return `${t}/${safe}${ext}`;
  }

  _listPrefix(archived, tenant) {
    if (archived) return tenant ? `archive/${sanitize(tenant)}/` : 'archive/';
    return tenant ? `${sanitize(tenant)}/` : undefined;
  }

  _parseActiveKey(key, kind) {
    if (kind !== ARTIFACT_KIND_YDOC) return null;
    if (key.startsWith('archive/')) return null;
    // <tenant>/<roomId>.ydoc — roomId has no '.' so quarantined
    // <tenant>/<roomId>.<reason>.ydoc is excluded.
    const m = key.match(/^([^/]+)\/([^./]+)\.ydoc$/);
    if (!m) return null;
    const [, tenant, roomId] = m;
    if (sanitize(tenant) !== tenant || sanitize(roomId) !== roomId) return null;
    return { tenant, roomId };
  }

  _parseArchiveKey(key, kind) {
    if (kind !== ARTIFACT_KIND_YDOC) return null;
    const m = key.match(/^archive\/([^/]+)\/([^./]+)\.ydoc$/);
    if (!m) return null;
    const [, tenant, roomId] = m;
    if (sanitize(tenant) !== tenant || sanitize(roomId) !== roomId) return null;
    return { tenant, roomId };
  }

  // ── Legacy flat layout (pre-tenant): <safe>.<ext> at the bucket root ─────

  _legacyFlatKeyForArtifact(roomId, kind) {
    return `${sanitize(roomId)}${EXT_BY_KIND[kind]}`;
  }

  async _listLegacyFlatRoomIds() {
    const keys = await this._listKeys({});
    const ids = [];
    for (const key of keys) {
      // "<id>.ydoc" with no '/' (tenant-prefixed and archive/ keys excluded)
      // and no '.' in the id (legacy quarantine "<id>.<reason>.ydoc" excluded;
      // legacy sanitize never emitted dots).
      const m = key.match(/^([^/.]+)\.ydoc$/);
      if (m) ids.push(m[1]);
    }
    return ids;
  }

  // Legacy flat ARCHIVE layout: archive/<safe>.<ext> — one segment after
  // archive/ (the tenant layout's archive/<tenant>/<safe>.<ext> has two).
  // archivedAt lives in object metadata, which the base default marker hook
  // reads via _readArchiveMarker's key parameter.

  _legacyFlatArchiveKeyForArtifact(roomId, kind) {
    return `archive/${sanitize(roomId)}${EXT_BY_KIND[kind]}`;
  }

  async _listLegacyFlatArchivedRoomIds() {
    const keys = await this._listKeys({ prefix: 'archive/' });
    const ids = [];
    for (const key of keys) {
      const m = key.match(/^archive\/([^/.]+)\.ydoc$/);
      if (m) ids.push(m[1]);
    }
    return ids;
  }

  // ── Archive marker (S3 uses object metadata) ────────────────────────────

  async _readArchiveMarker(_tenant, _roomId, archiveYdocKey) {
    try {
      const head = await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket,
        Key: archiveYdocKey,
      }));
      return head.Metadata?.archivedat || null;
    } catch {
      return null;
    }
  }

  // ── Partial-failure logging ─────────────────────────────────────────────

  _onPartialOp(op, { roomId, kind, err }) {
    log.warn(`${op}.partial`, { room: roomId, kind, err: err.message });
  }
}

module.exports = { S3StorageBackend };

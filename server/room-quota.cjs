'use strict';

/**
 * Room quotas: a tenant holds at most `maxPerTenant` rooms and, under auth,
 * one principal owns at most `maxPerOwner` of them.
 *
 * Counts come from a per-tenant index built from the paged storage listing
 * (and, under auth, the storage's listing ACL cache for owners). Every room
 * this process creates (POST /rooms, or the first store of a room a
 * WebSocket session created under auth=none) and deletes updates the index
 * in place, so it is exact for in-process changes. It is rebuilt in the
 * background after INDEX_TTL_MS to pick up changes made outside the
 * process, while the previous index keeps serving; changes made during a
 * rebuild are replayed onto the new index. Admissions in one tenant are
 * serialized so two cannot both pass the check.
 *
 * Note: on Azure the listing returns one entry per room directory, so an
 * orphan directory (an ACL left by a failed create, or quarantined content)
 * counts toward the quotas there.
 *
 * CJS on purpose (see ADR-0001).
 */

const INDEX_TTL_MS = 5 * 60 * 1000;
const INDEX_BUILD_TIMEOUT_MS = 30 * 1000;
const INDEX_ACL_CONCURRENCY = 16;
const MAX_INDEXED_TENANTS = 1000;
const LIST_PAGE_LIMIT = 200;

class RoomQuotaError extends Error {}

function positiveIntEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** One page of room ids from `storage`, with a fallback for test doubles. */
async function listStoragePage(storage, tenant, cursor, limit = LIST_PAGE_LIMIT) {
  if (typeof storage.listRoomsPage === 'function') {
    return storage.listRoomsPage(tenant, { cursor, limit });
  }
  const ids = [...(await storage.listRooms(tenant))].sort();
  let start = 0;
  if (cursor != null) while (start < ids.length && ids[start] <= cursor) start++;
  const page = ids.slice(start, start + limit);
  return { ids: page, cursor: start + limit < ids.length ? page[page.length - 1] : null };
}

/** The listing-cache ACL read when the storage has one. */
function readListingAcl(storage, tenant, roomId) {
  return typeof storage.readAclCached === 'function'
    ? storage.readAclCached(tenant, roomId)
    : storage.readAcl(tenant, roomId);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new RoomQuotaError('room index build timed out')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function createRoomQuota({
  storage,
  requiresAuth = false,
  log = null,
  maxPerTenant = positiveIntEnv('SIM_MAX_ROOMS_PER_TENANT', 4000),
  maxPerOwner = positiveIntEnv('SIM_MAX_ROOMS_PER_OWNER', 200),
} = {}) {
  const indexes = new Map(); // tenant -> { at, ids: Set, owners: Map(id -> ownerId) }
  const builds = new Map(); // tenant -> { promise, journal: [] }
  const chains = new Map(); // tenant -> tail promise

  function remember(tenant, index) {
    indexes.delete(tenant);
    indexes.set(tenant, index);
    while (indexes.size > MAX_INDEXED_TENANTS) indexes.delete(indexes.keys().next().value);
  }

  function apply(index, op) {
    if (op.add) {
      index.ids.add(op.roomId);
      if (op.ownerId != null) index.owners.set(op.roomId, op.ownerId);
    } else {
      index.ids.delete(op.roomId);
      index.owners.delete(op.roomId);
    }
  }

  function record(tenant, op) {
    const index = indexes.get(tenant);
    if (index) apply(index, op);
    const build = builds.get(tenant);
    if (build) build.journal.push(op);
  }

  function startBuild(tenant) {
    const existing = builds.get(tenant);
    if (existing) return existing.promise;
    const build = { journal: [] };
    build.promise = (async () => {
      const ids = [];
      let cursor = null;
      do {
        const page = await listStoragePage(storage, tenant, cursor);
        ids.push(...page.ids);
        cursor = page.cursor;
      } while (cursor != null);
      const owners = new Map();
      if (requiresAuth) {
        let next = 0;
        const worker = async () => {
          while (next < ids.length) {
            const id = ids[next++];
            const acl = await readListingAcl(storage, tenant, id);
            if (acl && typeof acl.ownerId === 'string') owners.set(id, acl.ownerId);
          }
        };
        await Promise.all(Array.from({ length: Math.min(INDEX_ACL_CONCURRENCY, ids.length) }, worker));
      }
      const index = { at: Date.now(), ids: new Set(ids), owners };
      for (const op of build.journal) apply(index, op); // changes made meanwhile
      remember(tenant, index);
      return index;
    })().finally(() => { if (builds.get(tenant) === build) builds.delete(tenant); });
    builds.set(tenant, build);
    return build.promise;
  }

  /** The tenant's index: stale-while-revalidate after the first build. */
  async function indexFor(tenant) {
    const index = indexes.get(tenant);
    if (index) {
      if (Date.now() - index.at >= INDEX_TTL_MS) {
        startBuild(tenant).catch((err) => log && log.warn('room-quota.rebuild-failed', { tenant, err: err && err.message }));
      }
      return index;
    }
    return withTimeout(startBuild(tenant), INDEX_BUILD_TIMEOUT_MS);
  }

  /** Run `fn` after every earlier admission in `tenant` has finished. */
  function serialize(tenant, fn) {
    const prev = chains.get(tenant) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    chains.set(tenant, tail);
    tail.then(() => { if (chains.get(tenant) === tail) chains.delete(tenant); });
    return run;
  }

  function ownedBy(index, ownerId) {
    let n = 0;
    for (const o of index.owners.values()) if (o === ownerId) n++;
    return n;
  }

  /**
   * Why a new room `roomId` cannot be created now, or null when it can.
   * Rooms already in the index always pass.
   */
  function refusal(index, roomId, ownerId) {
    if (index.ids.has(roomId)) return null;
    if (index.ids.size >= maxPerTenant) return 'tenant';
    if (requiresAuth && ownerId != null && ownedBy(index, ownerId) >= maxPerOwner) return 'owner';
    return null;
  }

  return {
    maxPerTenant,
    maxPerOwner,
    serialize,
    indexFor,
    refusal,

    /** Record a room this process created. */
    noteCreated(tenant, roomId, ownerId = null) {
      record(tenant, { add: true, roomId, ownerId });
    },

    /** Record a room this process deleted. */
    noteDeleted(tenant, roomId) {
      record(tenant, { add: false, roomId });
    },

    /**
     * Would a load of absent room `roomId` fit the tenant quota? Used before
     * a WebSocket session materializes a room no POST created.
     */
    async hasRoomFor(tenant, roomId) {
      const index = await indexFor(tenant);
      return refusal(index, roomId, null) === null;
    },

    /**
     * May this process persist room `roomId`? True for a room the index or
     * storage already holds; for a new room (one a WebSocket session created
     * without POST /rooms) it is admitted and recorded only if the tenant
     * has room. Serialized with the other admissions.
     */
    admitStore(tenant, roomId) {
      const known = indexes.get(tenant);
      if (known && known.ids.has(roomId)) return Promise.resolve(true);
      return serialize(tenant, async () => {
        const index = await indexFor(tenant);
        if (index.ids.has(roomId)) return true;
        const exists = await storage.statRoom(tenant, roomId);
        if (!exists && refusal(index, roomId, null) !== null) return false;
        record(tenant, { add: true, roomId, ownerId: null });
        return true;
      });
    },
  };
}

module.exports = { createRoomQuota, listStoragePage, readListingAcl, RoomQuotaError, positiveIntEnv };

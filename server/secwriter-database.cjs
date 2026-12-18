/**
 * SecWriterDatabase — Hocuspocus persistence extension (#128, spec §2).
 *
 * Wraps the existing RoomStorageBase adapters UNCHANGED. store() runs the FULL
 * room-serializer.serializeRoom (NOT a bare encodeStateAsUpdate), so the
 * .SEC/.comments/.lint sidecars keep regenerating. Write order (.ydoc last) is
 * owned by ARTIFACT_CATALOG/planArtifactWrites in the storage layer.
 *
 * Carries over from the old flushRoom: the 8 MB MAX_DOC_BYTES pre-serialize
 * refusal, roomHealth.persistFailures tracking, the deferred CJS serializer
 * require (first store pays the latency), and per-key store re-entrancy safety
 * (§2/§8 — no two overlapping stores race the same .ydoc into S3/Azure).
 *
 * CJS on purpose (ADR-0001).
 */
'use strict';

const Y = require('yjs');
const { Database } = require('@hocuspocus/extension-database');
const { splitCompositeDocName } = require('./storage-shared.cjs');
const { assertSnapshotWithinLimits, countDoc, withinLimits, MAX_DOC_STRUCTS, MAX_DOC_TYPES } = require('./ydoc-limits.cjs');
const { estimateHeapBytes } = require('./resident-budget.cjs');

// Store back-off. serializeRoom runs synchronously on the event loop every
// room shares, and Hocuspocus re-arms a store after every accepted update, so
// a room whose store is expensive (or always fails) could keep the loop busy
// by sending a tiny update right after each store. After each store the room
// waits STORE_COOLDOWN_FACTOR times that store's CPU time before its next one
// starts (so one room gets at most about 1 / (1 + factor) of the loop), and a
// failing store multiplies that wait by 2 per consecutive failure (up to
// 2^STORE_FAILURE_BACKOFF_STEPS). The wait is capped so a durable write is
// never put off for long; drain() cuts it short and a deleted room skips it.
//
// Rooms are not the only unit: anyone who can open many rooms could run one
// expensive store per room. So the serialize step also runs one at a time
// process-wide, and after each one every room's next serialize waits
// GLOBAL_STORE_GAP_FACTOR times its CPU time, which keeps all stores together
// to about half of the event loop.
const STORE_COOLDOWN_FACTOR = 3;
const STORE_FAILURE_BACKOFF_STEPS = 5;
const MAX_STORE_COOLDOWN_MS = 10000;
const GLOBAL_STORE_GAP_FACTOR = 1;
const MAX_GLOBAL_STORE_GAP_MS = 2000;

class SecWriterDatabase extends Database {
  constructor({ storage, roomHealth, maxDocBytes, log, residentBudget = null, roomQuota = null }) {
    super({
      fetch: (data) => this.fetch(data),
      store: (data) => this.store(data),
    });
    this.storage = storage;
    this.roomHealth = roomHealth;
    this.maxDocBytes = maxDocBytes;
    this.log = log;
    // Process-wide heap budget for resident docs (resident-budget.cjs); a load
    // that would pass it is refused before the snapshot is decoded.
    this.residentBudget = residentBudget;
    // Room quotas (room-quota.cjs): a room a WebSocket session creates
    // without POST /rooms counts toward its tenant's quota.
    this.roomQuota = roomQuota;
    this._serializeRoom = null;
    this._storeChains = new Map();
    // Resurrection tombstones (ADR-0017 "Live-session revocation" follow-up).
    // Composite docName -> the Date.now() it was tombstoned. Any pending/
    // in-flight debounced store for a tombstoned name no-ops in store()
    // instead of re-persisting the just-deleted room. Cleared by fetch() on a
    // fresh load, by unmarkDeleted() on a failed delete (rollback), or by
    // sweepDeletedTombstones() once it's old enough that no legitimate
    // resurrection race could still be in flight — without the sweep, a
    // permanently-deleted, never-recreated room's entry would live for the
    // life of the (long-running, single-instance) process.
    this._deleted = new Map();
    // Composite docName -> earliest Date.now() its next store may start, and
    // the wake-up for a store currently waiting on that cooldown.
    this._cooldownUntil = new Map();
    this._cooldownWake = new Map();
    this._wakers = new Set(); // every sleeping wait, for drain()
    this._draining = false;
    // Process-wide serialize gate: a promise chain, and the earliest
    // Date.now() the next serialize may start.
    this._globalGate = Promise.resolve();
    this._globalUntil = 0;
  }

  // Sleep up to `ms` (no-op while draining). drain() wakes every sleeper;
  // `key` also lets markDeleted() wake a room's cooldown.
  _sleep(ms, key) {
    if (!(ms > 0) || this._draining) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this._wakers.delete(done);
        if (key !== undefined && this._cooldownWake.get(key) === done) this._cooldownWake.delete(key);
        resolve();
      };
      // Kept referenced: an unref'd timer would let the process exit with
      // this store unfinished. drain() wakes it at shutdown.
      const timer = setTimeout(done, ms);
      this._wakers.add(done);
      if (key !== undefined) this._cooldownWake.set(key, done);
    });
  }

  // Wait out the room's cooldown, unless draining, deleted or woken early.
  async _waitCooldown(documentName) {
    const until = this._cooldownUntil.get(documentName);
    if (until === undefined) return;
    if (until <= Date.now()) {
      this._cooldownUntil.delete(documentName);
      return;
    }
    if (this._deleted.has(documentName)) return;
    await this._sleep(until - Date.now(), documentName);
  }

  _wakeCooldown(documentName) {
    const wake = this._cooldownWake.get(documentName);
    if (wake) wake();
  }

  // Take the process-wide serialize slot. Resolves to a release(cpuMs)
  // function that must be called exactly once.
  _acquireStoreSlot() {
    const prev = this._globalGate;
    let release;
    const held = new Promise((r) => { release = r; });
    this._globalGate = prev.then(() => held);
    return prev
      .then(() => this._sleep(this._globalUntil - Date.now()))
      .then(() => (cpuMs) => {
        this._globalUntil = Date.now() + Math.min(cpuMs * GLOBAL_STORE_GAP_FACTOR, MAX_GLOBAL_STORE_GAP_MS);
        release();
      });
  }

  _setCooldown(documentName, cpuMs, failures) {
    const factor = STORE_COOLDOWN_FACTOR * 2 ** Math.min(failures, STORE_FAILURE_BACKOFF_STEPS);
    const ms = Math.min(cpuMs * factor, MAX_STORE_COOLDOWN_MS);
    if (ms > 0) this._cooldownUntil.set(documentName, Date.now() + ms);
    else this._cooldownUntil.delete(documentName);
  }

  _getHealth(docName) {
    let h = this.roomHealth.get(docName);
    if (!h) { h = { persistFailures: 0, lastPersistSuccess: null }; this.roomHealth.set(docName, h); }
    return h;
  }

  // Deferred CJS require — the room-serializer pulls in heavy ESM-bridged deps,
  // so the first store (not server boot) pays the load. Synchronous require, so
  // no await is needed; kept async only so the call site reads uniformly.
  async _getSerializeRoom() {
    if (!this._serializeRoom) {
      this._serializeRoom = require('./room-serializer.cjs').serializeRoom;
    }
    return this._serializeRoom;
  }

  async fetch({ documentName }) {
    // A fresh load supersedes any prior deletion of this composite key (an
    // operator recreated the room with the same id) — lift the resurrection
    // tombstone so the new doc's stores are not suppressed. Hocuspocus calls
    // fetch() during loadDocument, so this fires exactly when a new doc for the
    // name comes alive. (Delete-resurrection follow-up, ADR-0017.)
    this._deleted.delete(documentName);
    const { tenant, roomId } = splitCompositeDocName(documentName);
    const roomData = await this.storage.readRoom(tenant, roomId);
    if (!roomData || !roomData.ydocBytes) {
      // A new room. Refuse to open it when the tenant is at its room quota,
      // so nothing is held in memory for a room that could not be saved.
      if (this.roomQuota) {
        let fits = true;
        try {
          fits = await this.roomQuota.hasRoomFor(tenant, roomId);
        } catch (err) {
          this.log.warn('fetch.room-quota-unavailable', { roomId: documentName, err: err && err.message });
        }
        if (!fits) {
          this.log.warn('fetch.room-quota-refused', { roomId: documentName });
          throw new Error('room quota exceeded');
        }
      }
      return null;
    }
    const bytes = roomData.ydocBytes instanceof Uint8Array
      ? roomData.ydocBytes
      : new Uint8Array(roomData.ydocBytes);
    // Refuse to materialize a snapshot over the byte cap or the struct /
    // type limits (heap cost, ydoc-limits.cjs), or one holding sub-documents.
    // Throwing fails this load (the connection is closed) WITHOUT handing
    // Hocuspocus an empty doc, which it would then store over the room.
    if (bytes.byteLength > this.maxDocBytes) {
      this.log.error('fetch.refused', { roomId: documentName, bytes: bytes.byteLength, cap: this.maxDocBytes });
      throw new Error(`stored document exceeds ${this.maxDocBytes} byte cap`);
    }
    if (this.residentBudget) {
      // Cheap bound first (cost >= 2 x bytes), so a full budget refuses
      // without scanning the snapshot.
      if (!this.residentBudget.fits(documentName, bytes.byteLength * 2)) {
        this.log.warn('fetch.resident-budget-refused', { roomId: documentName, bytes: bytes.byteLength, used: this.residentBudget.used, cap: this.residentBudget.maxBytes });
        throw new Error('resident document budget exceeded');
      }
    }
    let counts;
    try {
      counts = assertSnapshotWithinLimits(bytes);
    } catch (err) {
      this.log.error('fetch.refused', { roomId: documentName, err: err.message });
      throw err;
    }
    if (this.residentBudget) {
      const cost = estimateHeapBytes({ bytes: bytes.byteLength, structs: counts.structs, types: counts.types });
      if (!this.residentBudget.tryCharge(documentName, cost)) {
        this.log.warn('fetch.resident-budget-refused', { roomId: documentName, cost, used: this.residentBudget.used, cap: this.residentBudget.maxBytes });
        throw new Error('resident document budget exceeded');
      }
    }
    return bytes;
  }

  // Resolves to true iff the room was durably written, false if the store was
  // refused (over cap) or failed (storage fault — _doStore counts it). Callers
  // that gate a durability promise on the write (the upload route, the migration
  // explicit-persist) MUST check the result; the debounced auto-store path may
  // ignore it. #249 review.
  async store({ documentName, document, instance }) {
    // Resurrection guard (ADR-0017 "Live-session revocation" follow-up). Under
    // unloadImmediately:false a room's live Y.Doc lingers after DELETE, and a
    // debounced onStoreDocument armed by prior edits (or a disconnect-triggered
    // store) can fire AFTER storage.deleteRoom and re-persist — silently
    // resurrecting the just-deleted room. Two independent checks skip the write:
    //   1. `_deleted` tombstone — set by the DELETE route via markDeleted()
    //      BEFORE it clears storage; covers a pending debounce timer that has
    //      not yet called store(), and callers that don't thread `instance`
    //      (flushRoom — checked and not vulnerable to the identity race since
    //      its read-then-store is synchronous relative to markDeleted).
    //   2. identity guard — a store whose `document` is no longer the resident
    //      doc for this name (evicted on delete, or replaced by a same-id
    //      recreate) is stale. Hocuspocus threads `instance` on the
    //      onStoreDocument payload; the resident doc lives in instance.documents.
    // The tombstone is cleared by fetch() when the name is loaded fresh again.
    if (this._deleted.has(documentName)) return false;
    if (instance && instance.documents && instance.documents.get(documentName) !== document) return false;
    const prev = this._storeChains.get(documentName) || Promise.resolve();
    // _doStore never throws (it counts its own failures and returns false), so
    // the .catch is a backstop against an unexpected throw ABOVE its try — it
    // also keeps the per-key chain alive so the next queued store still runs.
    // Re-check both guards after the cooldown: the room may have been deleted
    // or its doc replaced while this store waited.
    const stale = () => this._deleted.has(documentName)
      || Boolean(instance && instance.documents && instance.documents.get(documentName) !== document);
    const next = prev
      .then(() => this._waitCooldown(documentName))
      .then(async () => {
        if (stale()) return false;
        if (!(await this._admitRoom(documentName))) return false;
        return this._doStore(documentName, document, stale);
      })
      .catch(() => false);
    this._storeChains.set(documentName, next);
    const ok = await next;
    if (this._storeChains.get(documentName) === next) this._storeChains.delete(documentName);
    return ok;
  }

  // Room quota for the first persist of a room no POST /rooms created
  // (room-quota.cjs). A quota that cannot be evaluated (index build failed or
  // timed out) admits the store rather than lose a session's edits.
  async _admitRoom(documentName) {
    if (!this.roomQuota) return true;
    const { tenant, roomId } = splitCompositeDocName(documentName);
    try {
      if (await this.roomQuota.admitStore(tenant, roomId)) return true;
    } catch (err) {
      this.log.warn('store.room-quota-unavailable', { roomId: documentName, err: err && err.message });
      return true;
    }
    this.log.warn('store.room-quota-refused', { roomId: documentName });
    return false;
  }

  async _doStore(documentName, document, stale = () => false) {
    const health = this._getHealth(documentName);
    // Loaded before the timer so the one-time module load is not charged.
    const serializeRoom = await this._getSerializeRoom();
    const releaseSlot = await this._acquireStoreSlot();
    if (stale()) {
      releaseSlot(0);
      return false;
    }
    // CPU time of this store (encode + serialize, not the storage write),
    // which sets the room's cooldown and the global gap.
    let cpuMs = 0;
    let started = performance.now();
    let released = false;
    const stopClock = () => {
      if (started !== null) cpuMs += performance.now() - started;
      started = null;
      if (!released) {
        released = true;
        releaseSlot(cpuMs);
      }
    };
    try {
      const snapshot = Y.encodeStateAsUpdate(document);
      if (snapshot.byteLength > this.maxDocBytes) {
        this.log.warn('flush.refused', { roomId: documentName, bytes: snapshot.byteLength, cap: this.maxDocBytes });
        // Throw into the catch so the refusal counts in persistFailures and
        // the room shows on /health instead of silently not persisting.
        throw new Error(`document exceeds ${this.maxDocBytes} byte cap`);
      }
      const counts = countDoc(document);
      if (!withinLimits(counts)) {
        this.log.warn('flush.refused', { roomId: documentName, ...counts, maxStructs: MAX_DOC_STRUCTS, maxTypes: MAX_DOC_TYPES });
        throw new Error('document exceeds struct/type limits');
      }
      const { trimmed, ...artifacts } = await serializeRoom(document);
      stopClock();
      if (trimmed && trimmed.length) this.log.warn('persist.sidecarTrimmed', { roomId: documentName, sidecars: trimmed });
      const { tenant, roomId } = splitCompositeDocName(documentName);
      await this.storage.writeRoom(tenant, roomId, artifacts);
      health.persistFailures = 0;
      health.lastPersistSuccess = Date.now();
      this._setCooldown(documentName, cpuMs, 0);
      return true;
    } catch (err) {
      stopClock();
      health.persistFailures = (health.persistFailures || 0) + 1;
      this._setCooldown(documentName, cpuMs, health.persistFailures);
      this.log.warn('persist.failed', { roomId: documentName, failures: health.persistFailures, err: err.message });
      if (health.persistFailures >= 3) this.log.error('persist.alert', { roomId: documentName, failures: health.persistFailures });
      return false;
    }
  }

  /**
   * Tombstone a composite docName so any pending/in-flight debounced store for
   * it no-ops instead of resurrecting a just-deleted room (ADR-0017 follow-up).
   * The DELETE route (via collab-server's beginRoomDeletion) calls this BEFORE
   * storage.deleteRoom. Cleared by fetch() on the next fresh load of the same
   * name (an operator recreated the room with the same id), by unmarkDeleted()
   * if storage.deleteRoom subsequently fails (the room was never actually
   * deleted, so stores must resume), or by sweepDeletedTombstones() once stale.
   */
  markDeleted(documentName) {
    this._deleted.set(documentName, Date.now());
    // A store waiting on its cooldown would only no-op now; let it finish so
    // beginRoomDeletion does not wait for the cooldown.
    this._wakeCooldown(documentName);
  }

  /**
   * Roll back a tombstone set by markDeleted() when storage.deleteRoom()
   * subsequently throws — the room was never actually deleted, so its live
   * doc must resume storing normally instead of having every future store
   * silently no-op forever (ADR-0017 follow-up review finding #1).
   */
  unmarkDeleted(documentName) {
    this._deleted.delete(documentName);
  }

  /**
   * True iff `documentName` is currently tombstoned (mid-delete). Threaded to
   * promotePending (#267) so its ACL write-back skips a room being deleted —
   * the same guard store() applies via the `_deleted` check.
   */
  isDeleted(documentName) {
    return this._deleted.has(documentName);
  }

  /**
   * Drop tombstones older than maxAgeMs. `_deleted` only shrinks on a fresh
   * load of the same name (fetch()) or a rollback (unmarkDeleted()) — a room
   * that's deleted and never recreated would otherwise tombstone forever on a
   * long-running single-instance server. maxAgeMs should comfortably exceed
   * any legitimate resurrection race window (bounded by maxDebounce + a
   * migration's backupRoom duration, both on the order of seconds), so a
   * multi-hour default has ample margin. Called periodically by the server
   * (see collab-server.cjs), not on every store()/fetch() call.
   */
  sweepDeletedTombstones(maxAgeMs) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [documentName, tombstonedAt] of this._deleted) {
      if (tombstonedAt < cutoff) this._deleted.delete(documentName);
    }
    // Expired store cooldowns (one entry per room name ever stored).
    const now = Date.now();
    for (const [documentName, until] of this._cooldownUntil) {
      if (until <= now) this._cooldownUntil.delete(documentName);
    }
  }

  /**
   * Resolve when the currently-executing store for `documentName` (if any)
   * settles. beginRoomDeletion awaits this so an in-flight store that already
   * passed the resurrection guard finishes its write BEFORE storage.deleteRoom
   * runs — making deleteRoom the last writer. A merely-pending (un-fired)
   * debounced store has no chain entry yet and is handled by the tombstone
   * instead.
   */
  awaitPendingStore(documentName) {
    return Promise.resolve(this._storeChains.get(documentName)).then(() => {}, () => {});
  }

  /**
   * Await all in-flight per-key store chains. The shutdown path (Phase 5)
   * calls hocuspocus.flushPendingStores() then awaits this, since the bare
   * Hocuspocus class has no awaitable destroy(). flushPendingStores() returns
   * void, so this is how we know every store actually completed.
   */
  async drain() {
    // Loop until quiescent. flushPendingStores() does NOT call our store()
    // directly — it kicks an async chain (debouncer.executeNow →
    // saveMutex.runExclusive → hooks → database.onStoreDocument → this.store)
    // that registers each room's _storeChains entry across several event-loop
    // turns. store()'s FIRST synchronous statement is _storeChains.set, so drain
    // is correct iff every dirty room's store() is REACHED before we observe an
    // empty map.
    //
    // The setImmediate runs at the TOP of EVERY iteration, not just once. A
    // single leading yield covers the common case (a purely-debounced room
    // reaches store() via microtasks only). But a room with an in-flight store
    // at shutdown re-flushes BEHIND that store's writeRoom IO (a macrotask): its
    // chain entry is deleted when the in-flight store settles and only re-set a
    // macrotask later. Yielding a full macrotask turn before each emptiness
    // check gives that re-flush a window to re-register, closing the lost-write
    // gap. Terminates because closeConnections() ran first (no new external
    // edits) and each room re-flushes at most once → the map strictly drains.
    // The iteration cap is a backstop against a future invariant violation, not
    // the normal exit.
    // Shutdown persists every room now: skip and cut short store cooldowns.
    this._draining = true;
    for (const wake of [...this._wakers]) wake();
    for (let i = 0; i < 1000; i++) {
      await new Promise((r) => setImmediate(r));
      if (this._storeChains.size === 0) break;
      await Promise.allSettled([...this._storeChains.values()]);
    }
  }
}

module.exports = { SecWriterDatabase };

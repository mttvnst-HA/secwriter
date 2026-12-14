'use strict';

/**
 * Process-wide heap budget for resident (in-memory) collaboration documents.
 *
 * The per-document limits in ydoc-limits.cjs bound one Y.Doc. This bounds the
 * sum over every resident document, so opening many cap-sized rooms cannot
 * grow the heap without limit. A document's cost is an estimate of its heap
 * footprint from its struct and nested-type counts plus its encoded size
 * (measured: about 900k structs + 100k types take about 235 MB of heap).
 *
 * Costs are keyed by document name. A name's cost counts only while the name
 * is resident (in Hocuspocus's documents or loadingDocuments map), so a
 * document that unloads, fails to load, or is dropped by a room deletion
 * stops counting without any unload hook: stale entries are pruned whenever
 * the total is recomputed.
 *
 * With `tenantShare` < 1 one tenant's documents may use at most that share
 * of the budget, so a single tenant cannot take all of it from the others.
 */

const v8 = require('v8');
const { splitCompositeDocName } = require('./storage-shared.cjs');

const STRUCT_HEAP_BYTES = 200;
const TYPE_HEAP_BYTES = 600;
const ENCODED_HEAP_FACTOR = 2;

/** Estimated heap bytes for a document with these counts. */
function estimateHeapBytes({ bytes = 0, structs = 0, types = 0 } = {}) {
  return bytes * ENCODED_HEAP_FACTOR + structs * STRUCT_HEAP_BYTES + types * TYPE_HEAP_BYTES;
}

function tenantOf(name) {
  try { return splitCompositeDocName(name).tenant; } catch { return String(name); }
}

/**
 * Share of the budget one tenant may use: SIM_MAX_RESIDENT_TENANT_SHARE when
 * it is in (0, 1], otherwise `fallback`.
 */
function defaultTenantShare(fallback, env = process.env) {
  const n = Number(env.SIM_MAX_RESIDENT_TENANT_SHARE);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
}

/**
 * Default budget: SIM_MAX_RESIDENT_HEAP_MB when set to a positive number,
 * otherwise 60% of V8's heap size limit (the rest is left for sockets,
 * send buffers, HTTP handling and transient encodes).
 */
function defaultResidentBudgetBytes(env = process.env) {
  const mb = Number(env.SIM_MAX_RESIDENT_HEAP_MB);
  if (Number.isFinite(mb) && mb > 0) return Math.floor(mb * 1024 * 1024);
  return Math.floor(v8.getHeapStatistics().heap_size_limit * 0.6);
}

class ResidentBudget {
  /**
   * @param {object} opts
   * @param {number} opts.maxBytes — budget for the sum of resident costs
   * @param {() => Iterable<string>} [opts.residentNames] — names currently
   *   resident or loading; set later with setResidentNames() when the
   *   Hocuspocus instance does not exist yet
   */
  constructor({ maxBytes, tenantShare = 1, residentNames = null }) {
    this.maxBytes = maxBytes;
    this.tenantMaxBytes = Math.floor(maxBytes * tenantShare);
    this._residentNames = residentNames;
    this._costs = new Map();
    this._tenantUsed = new Map();
    this._used = 0;
  }

  setResidentNames(fn) {
    this._residentNames = fn;
    this.recompute();
  }

  /** Drop entries for names no longer resident and re-total. */
  recompute() {
    let live = null;
    if (typeof this._residentNames === 'function') {
      live = new Set(this._residentNames());
    }
    let used = 0;
    const byTenant = new Map();
    for (const [name, cost] of this._costs) {
      if (live && !live.has(name)) {
        this._costs.delete(name);
        continue;
      }
      used += cost;
      const t = tenantOf(name);
      byTenant.set(t, (byTenant.get(t) || 0) + cost);
    }
    this._used = used;
    this._tenantUsed = byTenant;
    return used;
  }

  tenantUsed(tenant) { return this._tenantUsed.get(tenant) || 0; }

  _within(name, cost) {
    const delta = cost - this.costOf(name);
    return this._used + delta <= this.maxBytes
      && this.tenantUsed(tenantOf(name)) + delta <= this.tenantMaxBytes;
  }

  get used() { return this._used; }

  costOf(name) { return this._costs.get(name) || 0; }

  /** Would `name` at `cost` fit? Recomputes first so stale entries never block. */
  fits(name, cost) {
    this.recompute();
    return this._within(name, cost);
  }

  /** Record `cost` for `name` without checking the budget. */
  set(name, cost) {
    const delta = cost - this.costOf(name);
    const t = tenantOf(name);
    this._used += delta;
    this._tenantUsed.set(t, this.tenantUsed(t) + delta);
    this._costs.set(name, cost);
  }

  /**
   * Record `cost` for `name` if the total stays within budget; return false
   * (and change nothing) otherwise. A cost that does not grow always fits.
   */
  tryCharge(name, cost) {
    const old = this.costOf(name);
    if (cost <= old || this._within(name, cost) || this.fits(name, cost)) {
      this.set(name, cost);
      return true;
    }
    return false;
  }

  release(name) {
    this.set(name, 0);
    this._costs.delete(name);
  }
}

module.exports = {
  ResidentBudget,
  estimateHeapBytes,
  defaultResidentBudgetBytes,
  defaultTenantShare,
  STRUCT_HEAP_BYTES,
  TYPE_HEAP_BYTES,
};

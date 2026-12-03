/**
 * In-memory sliding-window rate limiter.
 *
 * Interface: createRateLimiter() → { checkLimit(key, bucket, maxPerMinute) → { allowed, retryAfter } }
 *
 * Uses a Map<compositeKey, timestamps[]> with automatic cleanup every 60s.
 * Pluggable: a future Redis backend would implement the same checkLimit interface.
 *
 * clientAddress(req, trustedProxies) picks the per-client key. Behind a reverse
 * proxy the TCP peer is the proxy, so every user would share one bucket; when
 * the peer is a configured trusted proxy (SIM_TRUSTED_PROXIES) the key is the
 * right-most X-Forwarded-For hop that is not itself trusted. Hops to its left
 * are client-supplied and never read. From an untrusted peer the header is
 * ignored entirely.
 */

const net = require('node:net');

/**
 * Parse a comma-separated list of IPs / CIDRs (SIM_TRUSTED_PROXIES).
 * Returns a net.BlockList, or null when empty. Throws on a malformed entry so
 * a typo fails at startup instead of silently trusting nothing.
 */
function parseTrustedProxies(spec) {
  const list = new net.BlockList();
  let count = 0;
  for (const raw of String(spec || '').split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const [addr, prefix, extra] = entry.split('/');
    const version = net.isIP(addr);
    const max = version === 6 ? 128 : 32;
    const bits = Number(prefix);
    if (!version || extra !== undefined ||
        (prefix !== undefined && !(/^\d+$/.test(prefix) && bits <= max))) {
      throw new Error(`SIM_TRUSTED_PROXIES: invalid entry "${entry}"`);
    }
    const type = version === 6 ? 'ipv6' : 'ipv4';
    if (prefix === undefined) list.addAddress(addr, type);
    else list.addSubnet(addr, bits, type);
    count++;
  }
  return count ? list : null;
}

function isTrusted(list, addr) {
  const version = net.isIP(addr);
  return version !== 0 && list.check(addr, version === 6 ? 'ipv6' : 'ipv4');
}

function clientAddress(req, trustedProxies) {
  const peer = req.socket?.remoteAddress || 'unknown';
  if (!trustedProxies || !isTrusted(trustedProxies, peer)) return peer;
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff !== 'string') return peer;
  const hops = xff.split(',');
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i].trim();
    // A malformed hop means the chain can't be read safely; fall back to
    // the peer rather than trust anything further left.
    if (!net.isIP(hop)) return peer;
    if (!isTrusted(trustedProxies, hop)) return hop;
  }
  return peer;
}

function createRateLimiter() {
  const windows = new Map();
  const WINDOW_MS = 60_000;

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, timestamps] of windows) {
      const valid = timestamps.filter(t => now - t < WINDOW_MS);
      if (valid.length === 0) windows.delete(key);
      else windows.set(key, valid);
    }
  }, 60_000);
  if (cleanupInterval.unref) cleanupInterval.unref();

  return {
    checkLimit(key, bucket, maxPerMinute) {
      const compositeKey = `${bucket}:${key}`;
      const now = Date.now();
      let timestamps = windows.get(compositeKey);
      if (!timestamps) {
        timestamps = [];
        windows.set(compositeKey, timestamps);
      }

      while (timestamps.length > 0 && now - timestamps[0] >= WINDOW_MS) {
        timestamps.shift();
      }

      if (timestamps.length >= maxPerMinute) {
        const oldestValid = timestamps[0];
        const retryAfter = Math.ceil((oldestValid + WINDOW_MS - now) / 1000);
        return { allowed: false, retryAfter: Math.max(1, retryAfter) };
      }

      timestamps.push(now);
      return { allowed: true, retryAfter: 0 };
    },
  };
}

module.exports = { createRateLimiter, parseTrustedProxies, clientAddress };

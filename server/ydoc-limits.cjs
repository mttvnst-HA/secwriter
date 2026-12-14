/**
 * ydoc-limits — bound the in-memory cost of a Yjs document, not just its
 * encoded size.
 *
 * MAX_DOC_BYTES counts encoded bytes, but heap cost follows the number of
 * structs and nested shared types: an empty nested type costs about 6 bytes
 * on the wire and hundreds on the heap, so 8 MB of them can need around 1 GB.
 * This module counts structs, nested types and sub-documents in a v1 update
 * WITHOUT building a Y.Doc (or Y.decodeUpdate, which allocates the same
 * Items and types), so a stored snapshot or an incoming frame can be judged
 * before it is materialized.
 *
 * Limits are sized to the SecWriter schema: a block is a Y.Map holding an
 * html Y.XmlFragment (paragraph elements + text) and optional table/ref
 * maps, and a large real section has a few thousand blocks. Sub-documents
 * are never used, so any ContentDoc is refused.
 *
 * Heap bound: an Item is roughly 150-250 bytes and a shared type roughly
 * 400-600 bytes, so MAX_DOC_STRUCTS + MAX_DOC_TYPES keep one document under
 * roughly 150 MB (about 20x MAX_DOC_BYTES), however the bytes are spent.
 *
 * CJS on purpose (ADR-0001).
 */
'use strict';

const Y = require('yjs');

const MAX_DOC_STRUCTS = 500000;
const MAX_DOC_TYPES = 100000;

// Yjs content refs (info & 0x1f) and info bits.
const BITS5 = 31;
const BIT6 = 32;
const BIT7 = 64;
const BIT8 = 128;
const REF_GC = 0;
const REF_DELETED = 1;
const REF_JSON = 2;
const REF_BINARY = 3;
const REF_STRING = 4;
const REF_EMBED = 5;
const REF_FORMAT = 6;
const REF_TYPE = 7;
const REF_ANY = 8;
const REF_DOC = 9;
const REF_SKIP = 10;
// YXmlElement / YXmlHook type refs carry a node name / hook name.
const TYPE_XML_ELEMENT = 3;
const TYPE_XML_HOOK = 5;

class UpdateLimitError extends Error {}

// Minimal non-allocating reader over lib0 v1 encoding.
function makeReader(buf) {
  let pos = 0;
  const len = buf.length;
  const fail = () => { throw new UpdateLimitError('malformed update'); };
  const byte = () => {
    if (pos >= len) fail();
    return buf[pos++];
  };
  const varUint = () => {
    let num = 0;
    let mult = 1;
    for (;;) {
      const r = byte();
      num += (r & 127) * mult;
      if (r < 128) return num;
      mult *= 128;
      if (mult > Number.MAX_SAFE_INTEGER) fail();
    }
  };
  const varInt = () => {
    let r = byte();
    let mult = 64;
    // First byte: bit 7 = continue, bit 6 = sign, 6 bits of value.
    while (r & 128) {
      r = byte();
      mult *= 128;
      if (mult > Number.MAX_SAFE_INTEGER) fail();
    }
  };
  const skip = (n) => {
    if (n < 0 || pos + n > len) fail();
    pos += n;
  };
  const skipBuf = () => skip(varUint()); // varString and varUint8Array share it
  // lib0 readAny, skipped iteratively (no recursion, so nesting cannot
  // overflow the stack) and without allocating the values.
  // Open containers are kept as (isObject, valuesLeft) pairs; an object's
  // entries are interleaved (key, value) pairs. Each value read consumes at
  // least one byte, so the loop ends within the update's length.
  const skipAny = () => {
    const open = [];
    for (;;) {
      const t = byte();
      switch (t) {
        case 127: case 126: case 121: case 120: break; // undefined, null, false, true
        case 125: varInt(); break;
        case 124: skip(4); break;
        case 123: case 122: skip(8); break;
        case 119: case 116: skipBuf(); break; // string, Uint8Array
        case 118: { const n = varUint(); if (n > 0) open.push(true, n); break; } // object
        case 117: { const n = varUint(); if (n > 0) open.push(false, n); break; } // array
        default: fail();
      }
      // Move to the next value: close finished containers, read the next
      // object key.
      for (;;) {
        if (open.length === 0) return;
        const i = open.length - 1;
        if (open[i] === 0) { open.length -= 2; continue; }
        open[i]--;
        if (open[i - 1]) skipBuf();
        break;
      }
    }
  };
  // A varString's raw bytes as a map key (not decoded as UTF-8).
  const readKey = () => {
    const n = varUint();
    const start = pos;
    skip(n);
    return Buffer.from(buf.buffer, buf.byteOffset + start, n).toString('latin1');
  };
  return { byte, varUint, skip, skipBuf, skipAny, readKey, done: () => pos === len };
}

/**
 * Count the structs, nested shared types and sub-documents in a v1 update.
 * Throws UpdateLimitError for a malformed update.
 * @param {Uint8Array} update
 * @returns {{ structs: number, types: number, subdocs: number }}
 */
function scanUpdate(update) {
  const r = makeReader(update);
  let structs = 0;
  let types = 0;
  let subdocs = 0;
  // A struct whose parent is a root type name makes Yjs create that root
  // type (doc.get(name)), so each distinct name costs a shared type too.
  const rootNames = new Set();
  const clients = r.varUint();
  for (let c = 0; c < clients; c++) {
    const n = r.varUint();
    r.varUint(); // client
    r.varUint(); // clock
    if (n > update.length) throw new UpdateLimitError('malformed update');
    for (let i = 0; i < n; i++) {
      const info = r.byte();
      const ref = info & BITS5;
      if (ref === REF_GC) { r.varUint(); structs++; continue; }
      if (ref === REF_SKIP) { r.varUint(); continue; }
      structs++;
      if (info & BIT8) { r.varUint(); r.varUint(); } // origin
      if (info & BIT7) { r.varUint(); r.varUint(); } // right origin
      if ((info & (BIT7 | BIT8)) === 0) {
        if (r.varUint() === 1) rootNames.add(r.readKey()); // parent is a root type name
        else { r.varUint(); r.varUint(); } // parent id
        if (info & BIT6) r.skipBuf(); // parentSub
      }
      switch (ref) {
        case REF_DELETED: r.varUint(); break;
        case REF_JSON: { const k = r.varUint(); for (let j = 0; j < k; j++) r.skipBuf(); break; }
        case REF_BINARY: case REF_STRING: case REF_EMBED: r.skipBuf(); break;
        case REF_FORMAT: r.skipBuf(); r.skipBuf(); break;
        case REF_TYPE: {
          types++;
          const typeRef = r.varUint();
          if (typeRef > 6) throw new UpdateLimitError('malformed update');
          if (typeRef === TYPE_XML_ELEMENT || typeRef === TYPE_XML_HOOK) r.skipBuf();
          break;
        }
        case REF_ANY: { const k = r.varUint(); for (let j = 0; j < k; j++) r.skipAny(); break; }
        case REF_DOC: subdocs++; r.skipBuf(); r.skipAny(); break;
        default: throw new UpdateLimitError('malformed update');
      }
    }
  }
  // Delete set: per client, (clock, len) ranges. Read so that the whole
  // update must be well formed and fully consumed: trailing bytes Yjs would
  // ignore could otherwise be used to steer this parse.
  const dsClients = r.varUint();
  for (let c = 0; c < dsClients; c++) {
    r.varUint(); // client
    const n = r.varUint();
    if (n > update.length) throw new UpdateLimitError('malformed update');
    for (let i = 0; i < n; i++) { r.varUint(); r.varUint(); }
  }
  if (!r.done()) throw new UpdateLimitError('malformed update');
  return { structs, types: types + rootNames.size, subdocs };
}

/** Exact counts for a live document (O(structs), no encode). */
function countDoc(doc) {
  let structs = 0;
  let subdocs = 0;
  let types = doc.share.size; // root types
  doc.store.clients.forEach((ss) => {
    structs += ss.length;
    for (const s of ss) {
      if (s instanceof Y.Item && !s.deleted) {
        if (s.content instanceof Y.ContentType) types++;
        else if (s.content instanceof Y.ContentDoc) subdocs++;
      }
    }
  });
  return { structs, types, subdocs };
}

function withinLimits({ structs, types, subdocs }) {
  return subdocs === 0 && structs <= MAX_DOC_STRUCTS && types <= MAX_DOC_TYPES;
}

/**
 * Throw UpdateLimitError unless `bytes` (a stored or incoming full-state
 * update) is within the struct / type limits and has no sub-documents.
 * Call before Y.applyUpdate on any snapshot read from storage.
 */
function assertSnapshotWithinLimits(bytes) {
  const counts = scanUpdate(bytes);
  if (!withinLimits(counts)) {
    throw new UpdateLimitError(
      `document exceeds struct/type limits (structs ${counts.structs}, types ${counts.types}, subdocs ${counts.subdocs})`,
    );
  }
  return counts;
}

module.exports = {
  MAX_DOC_STRUCTS,
  MAX_DOC_TYPES,
  UpdateLimitError,
  scanUpdate,
  countDoc,
  withinLimits,
  assertSnapshotWithinLimits,
};

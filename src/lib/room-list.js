/**
 * room-list.js — fetch the room list from the collab server's paged
 * `GET /rooms` (each response is one bounded page plus `nextCursor`).
 *
 * Follows nextCursor for at most MAX_ROOM_LIST_PAGES pages, so a huge tenant
 * cannot keep the client looping or use up the server's per-client read
 * rate limit. `timeoutMs` applies to each page, not to the whole walk.
 *
 * Resolves to { ok, complete, rooms }: `ok` is whether the first page
 * succeeded (the server is reachable), `complete` whether every page was
 * read. A later page that fails leaves the rooms read so far.
 */

// The server caps a tenant at 4000 rooms by default (SIM_MAX_ROOMS_PER_TENANT)
// in pages of up to 200, so 25 pages covers a full tenant plus a few short
// pages.
export const MAX_ROOM_LIST_PAGES = 25;

/**
 * @param {string} baseUrl  COLLAB_HTTP_URL
 * @param {{ headers?: object, timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: boolean, complete: boolean, rooms: Array<object> }>}
 */
export async function fetchRoomList(baseUrl, { headers, timeoutMs } = {}) {
  const rooms = [];
  let cursor = null;
  for (let page = 0; page < MAX_ROOM_LIST_PAGES; page++) {
    const url = cursor === null
      ? `${baseUrl}/rooms`
      : `${baseUrl}/rooms?cursor=${encodeURIComponent(cursor)}`;
    const init = { headers };
    if (timeoutMs) init.signal = AbortSignal.timeout(timeoutMs);
    let data;
    try {
      const res = await fetch(url, init);
      if (!res.ok) return { ok: page > 0, complete: false, rooms };
      data = await res.json();
    } catch (err) {
      if (page === 0) throw err;
      return { ok: true, complete: false, rooms };
    }
    if (Array.isArray(data.rooms)) rooms.push(...data.rooms);
    cursor = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
    if (cursor === null) return { ok: true, complete: true, rooms };
  }
  return { ok: true, complete: false, rooms };
}

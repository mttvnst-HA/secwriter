/**
 * Shared bound on a table's column count. Collaborators and .SEC files set
 * it, and rendering (TableBlock), editing (table-ops) and export
 * (sec-serializer) all loop over it. reference/UFGS_M peaks at 18 columns.
 *
 * Imports nothing, so it is safe in the CJS server bundle.
 */
export const MAX_TABLE_COLUMNS = 256;

/**
 * A column count as a positive integer no larger than MAX_TABLE_COLUMNS,
 * or 0 when the value is not a positive integer.
 * @param {*} v
 * @returns {number}
 */
export function clampColumns(v) {
  return Number.isInteger(v) && v > 0 ? Math.min(v, MAX_TABLE_COLUMNS) : 0;
}

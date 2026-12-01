/**
 * Revision author colors come from collaborators (Yjs mark attributes) and
 * are written into `style="--author-color:<value>"`. A value such as
 * `red;position:fixed;inset:0` would add declarations to that style, so
 * only plain color syntax is accepted: hex, rgb()/rgba()/hsl()/hsla() with
 * numeric arguments, or a color keyword. Identity colors are
 * `hsl(H, 70%, 45%)` (identity.js colorForName).
 *
 * Imports nothing, so it is safe in the CJS server bundle.
 */
const HEX = /^#[0-9a-f]{3,8}$/i;
const FUNC = /^(?:rgba?|hsla?)\([0-9.,%\s/+-]*(?:deg|turn|rad)?[0-9.,%\s/+-]*\)$/i;
const KEYWORD = /^[a-z]{1,32}$/i;

/**
 * @param {*} value
 * @returns {string|null} the trimmed color, or null when it is not a plain color
 */
export function safeCssColor(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (v.length === 0 || v.length > 64) return null;
  return HEX.test(v) || FUNC.test(v) || KEYWORD.test(v) ? v : null;
}

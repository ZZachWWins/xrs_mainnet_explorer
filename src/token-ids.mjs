// Token IDs and list cursors, and the one rule for text that may be looked up as a token name.
//
// The node lists tokens in byte order of their ID and answers `after=<text>` with the rows whose
// ID sorts after that text. It has no route for one token, so one token is read as the first row
// after the largest ID that sorts just below it. The answer is used only when that row is the
// token asked for: an order other than byte order then reads as "not found", never as another token.

/** Every character an ID may hold, in byte order. */
export const ID_ORDER = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
export const ID_MAX = 128;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CURSOR = /^[\x20-\x7E]{1,128}$/;

/** True for text the node's token, pool and contract routes can carry as an ID. */
export const isTokenId = text => typeof text === 'string' && ID.test(text);

/** True for a list cursor: any printable ASCII, 1 to 128 characters (Testnet has IDs with spaces). */
export const isCursorText = text => typeof text === 'string' && CURSOR.test(text);

/**
 * The largest ID that sorts just below `id` in byte order, padded with `z` to 128 characters, so
 * `after=<it>` starts at `id` itself. null when nothing sorts below it (the ID "-"): the first page
 * then starts at it. Throws for text that is not an ID.
 */
export function justBelow(id) {
  if (!isTokenId(id)) throw new TypeError('Not a token ID');
  const head = id.slice(0, -1), last = id.at(-1);
  // Nothing in the alphabet sorts below "-", so the ID without it is the one just below.
  if (last === ID_ORDER[0]) return head || null;
  return (head + ID_ORDER[ID_ORDER.indexOf(last) - 1]).padEnd(ID_MAX, 'z');
}

// The name-search rule (Q12): trimmed, NFKC, one leading "$" removed, then 1 to 64 characters,
// each a letter or digit of any script, a space, "_" or "-".
const QUERY = /^[\p{L}\p{N} _-]{1,64}$/u;

/** The text a name search uses for what a visitor typed, or null when it cannot be searched. */
export function searchText(text) {
  if (typeof text !== 'string' || text.length > 1024) return null;
  let value = text.normalize('NFKC').trim();
  if (value.startsWith('$')) value = value.slice(1).trim();
  return QUERY.test(value) && Array.from(value).length <= 64 ? value : null;
}

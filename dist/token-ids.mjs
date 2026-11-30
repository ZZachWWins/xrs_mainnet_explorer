// Token IDs and list cursors, and the one rule for text that may be looked up as a token name.
//
// The node lists tokens in byte order of their ID and answers `after=<text>` with the rows whose
// ID sorts after that text. It has no route for one token, so one token is read as the first row
// after a cursor that sorts just below it. The answer is used only when that row is the token
// asked for: an order other than byte order then reads as "not found", never as another token.
//
// The node does not keep IDs to the usual characters (Testnet has IDs with spaces), so the cursor
// must leave no room between itself and the token: a token whose ID sorted in that room would be
// answered first, and the real token's page would say "not found". The cursor is therefore the
// ID with its last character lowered by one byte, followed by the character whose bytes sort
// above every other (U+10FFFF) many times over. Nothing sorts between that and the ID except an
// ID that itself holds that run of U+10FFFF, and the read in explorer-api.mjs looks past those.

/** Every character an ID may hold, in byte order. */
export const ID_ORDER = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
export const ID_MAX = 128;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The character whose UTF-8 bytes sort above every other character's. */
export const TOP = '\u{10FFFF}';
/** How many of them end the cursor of an exact read (128 bytes). */
export const TOP_RUN = 32;
// A cursor is 1 to 256 UTF-16 units of well-formed text with no control characters.
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** True for text the node's token, pool and contract routes can carry as an ID. */
export const isTokenId = text => typeof text === 'string' && ID.test(text);

/**
 * True for a list cursor. The node gives the last ID of a page as the cursor of the next, and IDs
 * are not kept to the usual characters, so a cursor may hold any text: refusing one would let a
 * single oddly named token stop the list for every visitor. Control characters, broken text and
 * anything over 256 UTF-16 units are still refused.
 */
export const isCursorText = text => typeof text === 'string' && text.length >= 1 && text.length <= 256 &&
  !CONTROL.test(text) && !LONE_SURROGATE.test(text);

/**
 * The cursor that sorts just below `id` in byte order, so `after=<it>` starts at `id` itself: the
 * ID with its last character lowered by one byte, then U+10FFFF repeated. Throws for text that is
 * not an ID.
 */
export function justBelow(id) {
  if (!isTokenId(id)) throw new TypeError('Not a token ID');
  return id.slice(0, -1) + String.fromCharCode(id.charCodeAt(id.length - 1) - 1) + TOP.repeat(TOP_RUN);
}

const encoder = new TextEncoder();
/** True when `a` sorts before `b` in the byte order of their UTF-8 text (the node's list order). */
export function sortsBefore(a, b) {
  const x = encoder.encode(a), y = encoder.encode(b), shared = Math.min(x.length, y.length);
  for (let i = 0; i < shared; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return x.length < y.length;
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

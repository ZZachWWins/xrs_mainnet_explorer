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
 * True for an ID a page can show written out when no route can carry it (Testnet has IDs with
 * spaces, and an empty one): text of at most 256 UTF-16 units with no broken characters. A row
 * whose ID is longer or broken cannot be shown as it is, so it is left out and counted instead.
 */
export const isShownId = text => typeof text === 'string' && text.length <= 256 && !LONE_SURROGATE.test(text);

/**
 * True for a list cursor. The node gives the last ID of a page as the cursor of the next, and IDs
 * are not kept to the usual characters, so a cursor may hold any text: refusing one would let a
 * single oddly named token stop the list for every visitor. Control characters, broken text and
 * anything over 256 UTF-16 units are still refused.
 */
export const isCursorText = text => typeof text === 'string' && text.length >= 1 && text.length <= 256 &&
  !CONTROL.test(text) && !LONE_SURROGATE.test(text);

/**
 * The cursor that carries a list on past the row whose ID is `id`, or null when none can. An ID
 * that is a cursor already is its own. For any other, the node is the one that chose the ID, so
 * one stranger's token must not end the list for everyone: the cursor is the nearest text after
 * it that can be sent, and it passes over only IDs that could not be sent either.
 * - A control character at position k: the text before it, then a space (above every C0
 *   control) or, for DEL and the C1 controls, U+00A0 (above them in UTF-8).
 * - Too long: its first 254 UTF-16 units (never half a character), then U+10FFFF, the
 *   character that sorts above every other.
 * The result sorts after `id` in byte order, or there is no cursor.
 */
export function cursorPast(id) {
  if (typeof id !== 'string' || LONE_SURROGATE.test(id)) return null;
  if (isCursorText(id)) return id;
  let cursor = id;
  const control = CONTROL.exec(cursor);
  if (control) cursor = cursor.slice(0, control.index) + (control[0] <= '\u001F' ? ' ' : ' ');
  else if (cursor === '') cursor = ' ';
  if (cursor.length > 256) {
    let cut = 254;
    if (/[\uD800-\uDBFF]/.test(cursor[cut - 1])) cut--;
    cursor = cursor.slice(0, cut) + TOP;
  }
  return isCursorText(cursor) && sortsBefore(id, cursor) ? cursor : null;
}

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

// The name-search rule, the one written down in services/history-index/token_search.json (the
// archive must follow the same steps), and the only copy of it on the site: NFKC; white space removed
// from both ends, then one leading "$" and the white space after it; then 1 to 64 characters,
// each a letter or digit of any script, a space, "_" or "-", or a mark of kind Mn or Mc (the
// vowel signs and points of Hindi, Thai, Hebrew and other scripts, which NFKC leaves separate)
// right after a letter, a digit or another such mark; and at least one letter or digit. Text over
// 1,024 UTF-16 units, or broken text (a lone surrogate), is refused before anything else.
// White space is Unicode's own list (White_Space), not String.prototype.trim's, which also
// removes U+FEFF.
const EDGE_SPACE = /^\p{White_Space}+|\p{White_Space}+$/gu;
const NAME = /^(?:[\p{L}\p{N}][\p{Mn}\p{Mc}]*|[ _-])+$/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * The text a name search uses for what a visitor typed, or null when it cannot be searched. The
 * result is what is sent, compared and used as the address of a shared answer, so a text is
 * already in its searched form exactly when searchText(text) === text.
 */
export function searchText(text) {
  if (typeof text !== 'string' || text.length > 1024 || LONE_SURROGATE.test(text)) return null;
  let value = text.normalize('NFKC').replace(EDGE_SPACE, '');
  if (value.startsWith('$')) value = value.slice(1).replace(EDGE_SPACE, '');
  const size = Array.from(value).length;
  return size >= 1 && size <= 64 && NAME.test(value) && LETTER_OR_DIGIT.test(value) ? value : null;
}

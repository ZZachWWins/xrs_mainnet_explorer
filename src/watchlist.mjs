// The reader's watchlist: wallets they chose to keep an eye on, and tokens they watch, kept in
// this browser only. Nothing is sent anywhere and there is no account. Each network has its own
// list of each kind, in one versioned record. The record is checked in full every time it is read; if any part of it is
// not exactly as this module writes it, the whole record is dropped, never repaired. Storage
// may be missing or refuse writes (some private windows): every call still answers, and
// nothing here ever throws.

import * as tokenValue from './token-value.mjs';

/** The most wallets one list holds. */
export const WATCH_LIMIT = 100;
/** The longest record that is read at all (100 entries take about 7,000 characters). */
export const WATCH_RECORD_LIMIT = 16_384;
const VERSION = 1;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// An "added" time must be a real moment: after 2020 and not more than a day ahead of this clock.
const EARLIEST = Date.UTC(2020, 0, 1), AHEAD_MS = 86_400_000;

/** The storage key of one network's list. */
export const watchKey = network => `xeris:explorer:watchlist:v1:${network === 'testnet' ? 'testnet' : 'mainnet'}`;

/**
 * Whether a text is a Xeris wallet address: base58, 32 to 44 characters, and exactly 32 bytes
 * once decoded. A cut-off or mistyped address fails, even when every character is allowed.
 */
export function isWalletAddress(value) {
  if (typeof value !== 'string' || !BASE58.test(value)) return false;
  let number = 0n;
  for (const char of value) number = number * 58n + BigInt(ALPHABET.indexOf(char));
  const zeros = value.match(/^1*/)[0].length;
  return zeros + (number === 0n ? 0 : Math.ceil(number.toString(16).length / 2)) === 32;
}

/**
 * The list inside a stored text, newest first, or null when the text is not a record this
 * module wrote: exact keys, version 1, at most WATCH_LIMIT wallets, each a real address with a
 * plausible time, and no wallet twice.
 */
export function readRecord(text, now = Date.now()) {
  if (typeof text !== 'string' || !text || text.length > WATCH_RECORD_LIMIT) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join() !== 'items,version' || value.version !== VERSION || !Array.isArray(value.items) || value.items.length > WATCH_LIMIT) return null;
  const seen = new Set(), latest = (Number.isSafeInteger(now) ? now : Date.now()) + AHEAD_MS;
  for (const item of value.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join() !== 'added,address') return null;
    if (!isWalletAddress(item.address) || seen.has(item.address)) return null;
    if (!Number.isSafeInteger(item.added) || item.added < EARLIEST || item.added > latest) return null;
    seen.add(item.address);
  }
  return value.items.map(({address, added}) => Object.freeze({address, added}))
    .sort((a, b) => b.added - a.added);
}

/**
 * `storage`: a localStorage-shaped object, or null. `now`: the clock. `network`: whose list.
 * `events`: where the browser announces a change made in another tab (window), or null.
 * Returns {available, add, remove, has, list, subscribe}.
 *  - add(address) → 'added' | 'present' | 'full' | 'invalid' | 'unavailable'
 *  - remove(address) → true when the wallet is no longer listed
 *  - list() → [{address, added}], newest first (a fresh copy every time)
 *  - subscribe(listener) → a function that stops it. The listener is called after every change
 *    made here, and after a change of the same list in another tab.
 */
export function createWatchlist({storage = null, now = () => Date.now(), network = 'mainnet', events = null} = {}) {
  const key = watchKey(network), listeners = new Set();
  const clock = () => { try { const value = now(); return Number.isSafeInteger(value) ? value : Date.now(); } catch { return Date.now(); } };
  const usable = () => Boolean(storage) && typeof storage.getItem === 'function' && typeof storage.setItem === 'function';

  // Every read checks the whole record again; a record that fails is removed.
  function read() {
    if (!usable()) return [];
    let text;
    try { text = storage.getItem(key); } catch { return []; }
    if (text === null || text === undefined) return [];
    const items = readRecord(text, clock());
    if (items) return items;
    try { storage.removeItem?.(key); } catch { /* it is read as empty either way */ }
    return [];
  }
  function write(items) {
    if (!usable()) return false;
    try {
      if (items.length) storage.setItem(key, JSON.stringify({version: VERSION, items: items.map(({address, added}) => ({address, added}))}));
      else storage.removeItem?.(key);
      return true;
    } catch { return false; }
  }
  function tell() { for (const listener of [...listeners]) { try { listener(); } catch { /* one listener never stops the others */ } } }

  // Another tab changed the same list (or cleared everything).
  const onStorage = event => { try { if (event?.key === key || event?.key === null) tell(); } catch { /* ignore */ } };
  let listening = false;
  const listen = on => {
    if (!events || typeof events.addEventListener !== 'function' || on === listening) return;
    try { if (on) events.addEventListener('storage', onStorage); else events.removeEventListener?.('storage', onStorage); listening = on; } catch { /* no cross-tab updates */ }
  };

  /** Whether this browser lets the list be kept: storage is there and can be read. */
  function available() {
    if (!usable()) return false;
    try { storage.getItem(key); return true; } catch { return false; }
  }
  function list() { return read().slice(); }
  function has(address) { return typeof address === 'string' && read().some(item => item.address === address); }
  function add(address) {
    if (!isWalletAddress(address)) return 'invalid';
    if (!available()) return 'unavailable';
    const items = read();
    if (items.some(item => item.address === address)) return 'present';
    if (items.length >= WATCH_LIMIT) return 'full';
    // Newest first; a wallet added in the same millisecond as another still comes first.
    const added = Math.max(clock(), (items[0]?.added ?? 0) + 1);
    if (!write([{address, added}, ...items])) return 'unavailable';
    tell();
    return 'added';
  }
  function remove(address) {
    const items = read(), kept = items.filter(item => item.address !== address);
    if (kept.length === items.length) return true;
    if (!write(kept)) return false;
    tell();
    return true;
  }
  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener); listen(true);
    return () => { listeners.delete(listener); if (!listeners.size) listen(false); };
  }
  return Object.freeze({key, available, add, remove, has, list, subscribe});
}

// ---- Tokens you watch ------------------------------------------------------------------
//
// A second list beside the wallets, for tokens, under a key of its own. Each entry keeps up to
// three sets of figures, each read at one moment ({at, supply, holders, rt, rq}: total supply,
// holder count, and the token and quote reserves of the pool that prices it):
//  - `now`: the newest figures read, by the token's own page (recordTokenSeen) or by a check from
//    the watchlist (checked);
//  - `shown`: what the watchlist last drew;
//  - `base`: what the watchlist drew when the current visit began. The change lines compare `now`
//    with `base`, so a reload during a visit keeps them, and a change read on a token's page is
//    still told on the next visit.
// A visit ({started, last, previous}) ends when the watchlist has not been opened or checked for
// half an hour, or half a day after it began; `previous` is when the visit before it was last active.
//
// The record is version 2, under `...:tokenwatch:v2:<network>`. A version 1 record (key
// `...:tokenwatch:v1:<network>`) is converted once, when there is no version 2 record; the version 1
// key is never written or removed, so a tab still running the older page keeps its own copy. A
// version 2 record that fails its check is dropped, never repaired: an empty version 2 record takes
// its place under its own key (removing the key would let the version 1 list be converted again,
// bringing back what the reader removed since). Every write
// reads the stored record again first, so what another tab wrote is kept: figures are replaced only
// by newer ones (`at`). Chain text (symbol, name) is kept cut to its shown length and is never
// trusted: the views clean it again and name the token by the shared rules of src/token-amounts.mjs.

/** The most tokens one list holds. */
export const TOKEN_WATCH_LIMIT = 100;
/** The longest token record that is read at all (100 entries of the longest kind take about 96,000 characters). */
export const TOKEN_RECORD_LIMIT = 131_072;
/** The longest version 1 token record that is read for its conversion. */
export const TOKEN_RECORD_LIMIT_V1 = 65_536;
/** A visit ends after this long without the watchlist being opened or checked... */
export const VISIT_GAP_MS = 30 * 60_000;
/** ...or this long after it began. */
export const VISIT_LONGEST_MS = 12 * 3_600_000;
const TOKEN_VERSION = 2;
const TOKEN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGITS = /^(?:0|[1-9]\d{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const QUOTES = new Set(['xrs_native', 'xeris_usdc']);
const TOKEN_KEYS_V1 = ['added', 'decimals', 'holders', 'name', 'seen', 'shown', 'supply', 'symbol', 'token_id'];
const ITEM_KEYS = ['token_id', 'symbol', 'name', 'decimals', 'added', 'pool', 'quote', 'now', 'shown', 'base'];
const FIGURE_KEYS = ['at', 'supply', 'holders', 'rt', 'rq'];
const FIGURE_SETS = ['now', 'shown', 'base'];
const VISIT_KEYS = ['started', 'last', 'previous'];
const SYMBOL_KEPT = 20, NAME_KEPT = 64;
const sameKeys = (value, keys) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join() === [...keys].sort().join();

const netName = network => network === 'testnet' ? 'testnet' : 'mainnet';
/** The storage key of one network's token list (version 2). */
export const tokenWatchKey = network => `xeris:explorer:tokenwatch:v2:${netName(network)}`;
/** The key an older page keeps its token list under (version 1): read for conversion, never written or removed. */
export const tokenWatchKeyV1 = network => `xeris:explorer:tokenwatch:v1:${netName(network)}`;

const units = value => {
  const text = typeof value === 'string' ? value : Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  return text !== null && DIGITS.test(text) && BigInt(text) <= U64_MAX ? text : null;
};
// A pool reserve: digit text from 1 to u64.
const reserve = value => { const text = units(value); return text !== null && text !== '0' ? text : null; };
// Chain text kept as at most `max` characters of one line, no control characters; null for nothing usable.
const keptText = (value, max) => {
  if (typeof value !== 'string') return null;
  const chars = Array.from(value.replace(/[\p{Cc}\p{Cs}\u2028\u2029]/gu, '').trim());
  return chars.length ? chars.slice(0, max).join('').trim() || null : null;
};
const textOk = (value, max) => value === null || typeof value === 'string' && keptText(value, max) === value;
const decimalsOk = value => value === null || Number.isInteger(value) && value >= 0 && value <= 18;
const countOk = value => value === null || Number.isSafeInteger(value) && value >= 0;
const supplyOk = value => value === null || typeof value === 'string' && units(value) === value;
const reserveOk = value => value === null || typeof value === 'string' && reserve(value) === value;
const idOk = value => typeof value === 'string' && TOKEN_ID.test(value);
const latestFor = now => (Number.isSafeInteger(now) ? now : Date.now()) + AHEAD_MS;
const momentOk = (moment, latest) => Number.isSafeInteger(moment) && moment >= EARLIEST && moment <= latest;
function parsed(text, limit) {
  if (typeof text !== 'string' || !text || text.length > limit) return null;
  try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
}

/**
 * The version 1 token list inside a stored text, newest first, or null when it is not a record the
 * older page wrote: exact keys, version 1, at most TOKEN_WATCH_LIMIT tokens, each with a real token
 * ID, plausible times and well-formed figures, and no token twice. Each entry is
 * {token_id, symbol, name, decimals, supply, holders, seen, shown, added}.
 */
export function readTokenRecordV1(text, now = Date.now()) {
  const value = parsed(text, TOKEN_RECORD_LIMIT_V1);
  if (!value || !sameKeys(value, ['items', 'version']) || value.version !== 1 || !Array.isArray(value.items) || value.items.length > TOKEN_WATCH_LIMIT) return null;
  const seen = new Set(), latest = latestFor(now);
  for (const item of value.items) {
    if (!sameKeys(item, TOKEN_KEYS_V1) || !idOk(item.token_id) || seen.has(item.token_id)) return null;
    if (!momentOk(item.added, latest) || !momentOk(item.seen, latest)) return null;
    if (!textOk(item.symbol, SYMBOL_KEPT) || !textOk(item.name, NAME_KEPT) || !decimalsOk(item.decimals) || !countOk(item.holders)) return null;
    if (!supplyOk(item.supply) || !supplyOk(item.shown)) return null;
    seen.add(item.token_id);
  }
  return value.items.map(item => Object.freeze({...item})).sort((a, b) => b.added - a.added);
}

// One set of figures, checked: exact keys, a plausible moment, well-formed figures, both reserves or
// neither, and reserves only when the entry names a pool.
function figuresOk(figures, latest, priced) {
  if (!sameKeys(figures, FIGURE_KEYS) || !momentOk(figures.at, latest)) return false;
  if (!supplyOk(figures.supply) || !countOk(figures.holders) || !reserveOk(figures.rt) || !reserveOk(figures.rq)) return false;
  if ((figures.rt === null) !== (figures.rq === null)) return false;
  return figures.rt === null || priced;
}
const plainFigures = figures => figures ? Object.fromEntries(FIGURE_KEYS.map(name => [name, figures[name] ?? null])) : null;
const freezeFigures = figures => figures ? Object.freeze(plainFigures(figures)) : null;
const freezeItem = item => Object.freeze({...Object.fromEntries(ITEM_KEYS.map(name => [name, item[name] ?? null])),
  now: freezeFigures(item.now), shown: freezeFigures(item.shown), base: freezeFigures(item.base)});
const newestFirst = items => items.map(freezeItem).sort((a, b) => b.added - a.added);

/**
 * The version 2 record inside a stored text, {visit, items} with the items newest watched first,
 * or null when it is not a record this module wrote. Checked in full: exact keys everywhere, at
 * most TOKEN_WATCH_LIMIT tokens, no token twice, IDs of the allowed characters, a pool and its
 * quote token both set or both null, reserves only with a pool, base.at ≤ shown.at ≤ now.at,
 * previous ≤ started ≤ last, and every moment after 2020 and at most a day ahead of `now`.
 */
export function readTokenRecord(text, now = Date.now()) {
  const value = parsed(text, TOKEN_RECORD_LIMIT);
  if (!value || !sameKeys(value, ['items', 'version', 'visit']) || value.version !== TOKEN_VERSION || !Array.isArray(value.items) ||
    value.items.length > TOKEN_WATCH_LIMIT) return null;
  const latest = latestFor(now), visit = value.visit;
  if (visit !== null) {
    if (!sameKeys(visit, VISIT_KEYS) || !momentOk(visit.started, latest) || !momentOk(visit.last, latest) || visit.started > visit.last) return null;
    if (visit.previous !== null && (!momentOk(visit.previous, latest) || visit.previous > visit.started)) return null;
  }
  const seen = new Set();
  for (const item of value.items) {
    if (!sameKeys(item, ITEM_KEYS) || !idOk(item.token_id) || seen.has(item.token_id)) return null;
    if (!textOk(item.symbol, SYMBOL_KEPT) || !textOk(item.name, NAME_KEPT) || !decimalsOk(item.decimals) || !momentOk(item.added, latest)) return null;
    if ((item.pool === null) !== (item.quote === null)) return null;
    if (item.pool !== null && (!idOk(item.pool) || !QUOTES.has(item.quote))) return null;
    const priced = item.pool !== null;
    if (!figuresOk(item.now, latest, priced)) return null;
    if (item.shown !== null && (!figuresOk(item.shown, latest, priced) || item.shown.at > item.now.at)) return null;
    if (item.base !== null && (!figuresOk(item.base, latest, priced) || item.base.at > (item.shown ?? item.now).at)) return null;
    seen.add(item.token_id);
  }
  return {visit: visit === null ? null : Object.freeze({started: visit.started, last: visit.last, previous: visit.previous}), items: newestFirst(value.items)};
}

/**
 * A version 1 list converted to version 2: the newest figures become `now` (no price), what the
 * reader last saw becomes `shown` (supply only), no `base`, no pool and no visit. The next open of
 * the watchlist starts a visit with base = shown, so a supply change the older page would have told
 * is still told, under the same words ("Since your last visit"): the older page took `shown` at each
 * of the reader's visits, so that figure goes back to the last visit, not to when the token was
 * watched. The older page kept no moment for that visit, so none is made up: there is still no
 * visit, and `shown` is placed just before the token was watched, which is how tokenChanges tells
 * such a figure from one taken once the token was watched.
 */
export function convertTokenRecordV1(items) {
  return {visit: null, items: newestFirst(items.map(item => ({token_id: item.token_id, symbol: item.symbol, name: item.name, decimals: item.decimals,
    added: item.added, pool: null, quote: null,
    now: {at: item.seen, supply: item.supply, holders: item.holders, rt: null, rq: null},
    // What was shown is older than what was seen; the older page kept no moment for it, so it is
    // placed just before the token was watched (and before what was seen), which lets the first
    // visit tell the change between the two and call it a change since the last visit.
    shown: item.shown === null ? null : {at: Math.max(EARLIEST, Math.min(item.added, item.seen) - 1), supply: item.shown, holders: null, rt: null, rq: null},
    base: null})))};
}

function priceOf(price) {
  if (!price || typeof price !== 'object') return null;
  if (price.cleared === true) return {cleared: true};
  const pool = idOk(price.pool) ? price.pool : null, quote = QUOTES.has(price.quote) ? price.quote : null;
  const rt = reserve(price.rt), rq = reserve(price.rq);
  return pool && quote && rt && rq ? {pool, quote, rt, rq} : null;
}

/**
 * What a token's page read, made ready to keep: {token_id, symbol, name, decimals, supply, holders,
 * stale, price} with each figure that was not read (or not well formed) as null. `stale` is true
 * when the page's token read was a copy the site kept. `price` is {pool, quote, rt, rq} (reserves of
 * a live pool that priced the token), {cleared: true} (the page found no pool that prices it), or
 * null (the page could not tell). Null when there is no token ID.
 */
export function tokenReading(reading) {
  if (!reading || typeof reading !== 'object' || !idOk(reading.token_id)) return null;
  const decimals = reading.decimals ?? null, holders = reading.holders ?? reading.holder_count ?? null;
  return {token_id: reading.token_id, symbol: keptText(reading.symbol, SYMBOL_KEPT), name: keptText(reading.name, NAME_KEPT),
    decimals: decimalsOk(decimals) ? decimals : null, supply: units(reading.supply ?? reading.current_supply), holders: countOk(holders) ? holders : null,
    stale: reading.stale === true, price: priceOf(reading.price)};
}

/**
 * The change of the total supply between two figures, as raw units with a sign ("+1000000",
 * "-500"), or null when there is nothing to say: no earlier figure, no newer one, or the same
 * figure. `item.supply` is the newer figure; `item.shown` the older one, as digit text or as a set
 * of figures ({supply}).
 */
export function supplyChange(item) {
  if (!item) return null;
  const older = item.shown !== null && typeof item.shown === 'object' ? item.shown.supply : item.shown;
  if (item.supply == null || older == null || !supplyOk(item.supply) || !supplyOk(older)) return null;
  const change = BigInt(item.supply) - BigInt(older);
  return change === 0n ? null : (change > 0n ? '+' : '-') + (change < 0n ? -change : change).toString();
}

/**
 * What changed for one watched token, from its `base` to its `now`: {lead, supply, holders, price},
 * or null when there is nothing to say.
 *  - lead: 'watching' when the token was added after the last visit ended, or there was no earlier
 *    visit ("Since you started watching it: …"); else 'visit' ("Since your last visit: …"). With no
 *    earlier visit, a `base` from before the token was watched (only a list converted from version 1
 *    has one: what the older page showed at the reader's last visit) is 'visit' as well.
 *  - supply: raw units with a sign ("+1000", "-2"), or null; left out when the decimals are unknown.
 *  - holders: the signed difference of the two holder counts (a safe integer, never 0), or null.
 *  - price: what `priceChange` (src/token-value.mjs) says of the price in the pool from base to now
 *    ({direction, percent, less, more}), or null when it says 'none' or either side has no price.
 * Nothing is said without a `base`, or when `now` is not newer than it. `priceChange` may be given
 * (tests); by default the shared one of src/token-value.mjs is used.
 */
export function tokenChanges(item, visit, {priceChange = tokenValue.priceChange} = {}) {
  const base = item?.base, now = item?.now;
  if (!base || !now || !(now.at > base.at)) return null;
  const supply = decimalsOk(item.decimals ?? null) && item.decimals != null ? supplyChange({supply: now.supply, shown: base.supply}) : null;
  const holders = Number.isSafeInteger(now.holders) && Number.isSafeInteger(base.holders) && now.holders !== base.holders ? now.holders - base.holders : null;
  let price = null;
  if (typeof priceChange === 'function' && reserve(now.rt) && reserve(now.rq) && reserve(base.rt) && reserve(base.rq)) {
    try {
      const change = priceChange({q0: BigInt(base.rq), t0: BigInt(base.rt), q1: BigInt(now.rq), t1: BigInt(now.rt)});
      if (change && (change.direction === 'up' || change.direction === 'down')) price = change;
    } catch { price = null; }
  }
  if (supply === null && holders === null && price === null) return null;
  const previous = visit?.previous ?? null;
  const watching = previous === null ? !(base.at < item.added) : item.added > previous;
  return {lead: watching ? 'watching' : 'visit', supply, holders, price};
}

const noPrice = figures => figures ? {...figures, rt: null, rq: null} : null;
const sameSet = (a, b) => a === b || Boolean(a) && Boolean(b) && FIGURE_KEYS.every(name => a[name] === b[name]);
const sameItem = (a, b) => ['symbol', 'name', 'decimals', 'pool', 'quote'].every(name => a[name] === b[name]) && FIGURE_SETS.every(name => sameSet(a[name], b[name]));

/**
 * The reader's tokens. Same tools as createWatchlist. Returns {key, available, add, remove, has, list,
 * visit, openVisit, markShown, seen, checked, subscribe}:
 *  - add(reading) → 'added' | 'present' | 'full' | 'invalid' | 'unavailable'; `reading` is what the token's
 *    page read ({token_id, symbol, name, decimals, current_supply|supply, holder_count|holders, stale, price});
 *    its figures become both `now` and `shown` (none from a kept copy).
 *  - seen(reading) → true when a watched token's entry was kept: the page's figures become `now` (never
 *    `shown` or `base`) when they are newer, not a kept copy, and, while the token has a pool, priced by
 *    it. A new pool, or none, clears every price of the entry. Nothing is written for a token not watched.
 *  - openVisit(t = now) → the visit once the watchlist has opened ({started, last, previous}, or null for an
 *    empty list): a new visit moves every `base` to `shown`; either way `shown` becomes `now`. One write.
 *    markShown() does the same and answers whether it was stored.
 *  - checked(id, fresh) → true when a check's figures ({at, supply, holders, rt, rq, pool, symbol, name,
 *    decimals}, from src/token-watch-check.mjs) were newer than `now`: they become `now` and `shown`,
 *    and the visit's `last` moves up to their moment.
 *  - list() → the entries, newest watched first: {token_id, symbol, name, decimals, added, pool, quote,
 *    now, shown, base, supply, holders} (`supply` and `holders` are those of `now`).
 *  - visit() → the stored visit or null.
 * When storage refuses a write (other than add's), the store keeps its own copy, so the page still shows
 * its checks and lines; a reload starts from what was stored. Once another tab has stored something
 * since, what is stored wins, and the copy lends only the entries it holds newer figures for.
 */
export function createTokenWatchlist({storage = null, now = () => Date.now(), network = 'mainnet', events = null} = {}) {
  const key = tokenWatchKey(network), oldKey = tokenWatchKeyV1(network), listeners = new Set();
  const clock = () => { try { const value = now(); return Number.isSafeInteger(value) ? value : Date.now(); } catch { return Date.now(); } };
  const usable = () => Boolean(storage) && typeof storage.getItem === 'function' && typeof storage.setItem === 'function';
  const EMPTY = Object.freeze({visit: null, items: Object.freeze([])});
  const EMPTY_TEXT = JSON.stringify({version: TOKEN_VERSION, visit: null, items: []});
  // The store's own copy, used only after a write was refused, and the stored text it was made over.
  let unsaved = null, unsavedOver;
  const storedText = () => { try { return usable() ? storage.getItem(key) : undefined; } catch { return undefined; } };
  function stored() {
    if (!usable()) return EMPTY;
    let text;
    try { text = storage.getItem(key); } catch { return EMPTY; }
    if (text !== null && text !== undefined) {
      const record = readTokenRecord(text, clock());
      if (record) return record;
      // A version 2 record that fails its check is dropped: an empty version 2 record takes its place
      // under its own key, nothing else is touched. (Removing the key would let the version 1 list,
      // weeks old, be converted again on the next read.)
      try { storage.setItem(key, EMPTY_TEXT); } catch { /* it is read as empty either way */ }
      return EMPTY;
    }
    // No version 2 record: a version 1 record that passes its check is converted, and the version 1
    // key is left exactly as it is.
    let old;
    try { old = storage.getItem(oldKey); } catch { return EMPTY; }
    const items = old === null || old === undefined ? null : readTokenRecordV1(old, clock());
    if (!items || !items.length) return EMPTY;
    const record = convertTokenRecordV1(items);
    save(record);
    return record;
  }
  // The store's own copy while storage still holds what it held when the copy was made. Once another
  // tab has stored something since, what is stored wins: the copy only lends the entries it holds
  // newer figures for, and never adds or drops a token.
  function read() {
    if (!unsaved) return stored();
    if (storedText() === unsavedOver) return unsaved;
    const record = stored();
    const mine = new Map(unsaved.items.map(item => [item.token_id, item]));
    return {visit: record.visit, items: newestFirst(record.items.map(item => {
      const own = mine.get(item.token_id);
      return own && own.now.at > item.now.at ? own : item;
    }))};
  }
  // Writes the whole record; on a refusal keeps it as the store's own copy (unless `keep` is false).
  function save(record, keep = true) {
    const items = newestFirst(record.items);
    const value = {version: TOKEN_VERSION, visit: record.visit === null ? null : Object.fromEntries(VISIT_KEYS.map(name => [name, record.visit[name]])),
      items: items.map(item => Object.fromEntries(ITEM_KEYS.map(name => [name, FIGURE_SETS.includes(name) ? plainFigures(item[name]) : item[name]])))};
    const text = JSON.stringify(value);
    try {
      if (!usable()) throw new Error('no storage');
      storage.setItem(key, text);
      unsaved = null;
      return true;
    } catch {
      if (keep) { unsaved = {visit: record.visit === null ? null : Object.freeze({...record.visit}), items}; unsavedOver = storedText(); }
      return false;
    }
  }
  const kept = () => unsaved !== null;
  function tell() { for (const listener of [...listeners]) { try { listener(); } catch { /* one listener never stops the others */ } } }
  const onStorage = event => { try { if (event?.key === key || event?.key === null) tell(); } catch { /* ignore */ } };
  let listening = false;
  const listen = on => {
    if (!events || typeof events.addEventListener !== 'function' || on === listening) return;
    try { if (on) events.addEventListener('storage', onStorage); else events.removeEventListener?.('storage', onStorage); listening = on; } catch { /* no cross-tab updates */ }
  };
  function available() {
    if (!usable()) return false;
    try { storage.getItem(key); return true; } catch { return false; }
  }
  const withItem = (record, next) => record.items.map(item => item.token_id === next.token_id ? next : item);

  function add(reading) {
    const fresh = tokenReading(reading);
    if (!fresh) return 'invalid';
    if (!available()) return 'unavailable';
    const record = read();
    if (record.items.some(item => item.token_id === fresh.token_id)) return 'present';
    if (record.items.length >= TOKEN_WATCH_LIMIT) return 'full';
    // The figures carry the moment the token was watched, so no figure of the new store predates it.
    const added = Math.max(clock(), (record.items[0]?.added ?? 0) + 1), at = added;
    const priced = !fresh.stale && fresh.price && !fresh.price.cleared ? fresh.price : null;
    const figures = {at, supply: fresh.stale ? null : fresh.supply, holders: fresh.stale ? null : fresh.holders, rt: priced?.rt ?? null, rq: priced?.rq ?? null};
    const item = {token_id: fresh.token_id, symbol: fresh.symbol, name: fresh.name, decimals: fresh.decimals, added,
      pool: priced?.pool ?? null, quote: priced?.quote ?? null, now: figures, shown: figures, base: null};
    // A token the browser could not keep is not called watched.
    if (!save({visit: record.visit, items: [item, ...record.items]}, false)) return 'unavailable';
    tell();
    return 'added';
  }

  function seen(reading) {
    const fresh = tokenReading(reading);
    if (!fresh || !available()) return false;
    const record = read(), item = record.items.find(entry => entry.token_id === fresh.token_id);
    if (!item) return false;
    const price = fresh.price;
    // Names and decimals, when the page read them (they do not change on the chain).
    let next = {...item, symbol: fresh.symbol ?? item.symbol, name: fresh.name ?? item.name, decimals: fresh.decimals ?? item.decimals};
    if (price?.cleared) next = {...next, pool: null, quote: null};
    else if (price && price.pool !== item.pool) next = {...next, pool: price.pool, quote: price.quote};
    // A new pool, or none: a change across two pools is not a change of price.
    if (next.pool !== item.pool) next = {...next, now: noPrice(next.now), shown: noPrice(next.shown), base: noPrice(next.base)};
    // A kept copy never becomes `now`, nor a reading without a supply or not newer than `now`. While
    // the token has a pool, only a reading priced by that pool is taken: `now` is one moment for every
    // figure, so a holder count the page did not read is stored as missing, never carried over from before.
    const at = clock(), priced = price && !price.cleared ? price : null;
    if (!fresh.stale && fresh.supply !== null && at > item.now.at && (next.pool === null || priced)) {
      next = {...next, now: {at, supply: fresh.supply, holders: fresh.holders, rt: priced?.rt ?? null, rq: priced?.rq ?? null}};
    }
    if (sameItem(next, item)) return true;
    const saved = save({visit: record.visit, items: withItem(record, next)});
    tell();
    return saved || kept();
  }

  function openVisit(moment = clock()) {
    // Only a real moment the store itself would accept; anything else is taken as now.
    const t = Number.isSafeInteger(moment) && momentOk(moment, latestFor(clock())) ? moment : clock();
    const record = read();
    if (!record.items.length) return record.visit;
    const old = record.visit;
    const begins = !old || t - old.last > VISIT_GAP_MS || t - old.started > VISIT_LONGEST_MS;
    const visit = begins ? {started: t, last: t, previous: old ? Math.min(old.last, t) : null} : {...old, last: Math.max(old.last, t)};
    save({visit, items: record.items.map(item => ({...item, base: begins ? item.shown : item.base, shown: item.now}))});
    tell();
    return Object.freeze({...visit});
  }

  function checked(id, fresh) {
    if (!fresh || typeof fresh !== 'object' || !Number.isSafeInteger(fresh.at)) return false;
    const record = read(), item = record.items.find(entry => entry.token_id === id);
    if (!item || !(fresh.at > item.now.at) || !momentOk(fresh.at, latestFor(clock())) || units(fresh.supply) === null) return false;
    // Reserves count only from the pool the entry still names (the token's page may have moved it meanwhile).
    const priced = item.pool !== null && fresh.pool === item.pool && reserve(fresh.rt) !== null && reserve(fresh.rq) !== null;
    const figures = {at: fresh.at, supply: units(fresh.supply), holders: countOk(fresh.holders ?? null) ? fresh.holders ?? null : null,
      rt: priced ? fresh.rt : null, rq: priced ? fresh.rq : null};
    const next = {...item, symbol: keptText(fresh.symbol, SYMBOL_KEPT) ?? item.symbol, name: keptText(fresh.name, NAME_KEPT) ?? item.name,
      decimals: Number.isInteger(fresh.decimals) && decimalsOk(fresh.decimals) ? fresh.decimals : item.decimals, now: figures, shown: figures};
    const visit = record.visit ? {...record.visit, last: Math.max(record.visit.last, fresh.at)} : null;
    const saved = save({visit, items: withItem(record, next)});
    tell();
    return saved || kept();
  }

  function remove(id) {
    const record = read(), rest = record.items.filter(item => item.token_id !== id);
    if (rest.length === record.items.length) return true;
    // An empty list stays an empty record, so a version 1 list is never converted again over it.
    const saved = save({visit: record.visit, items: rest});
    tell();
    return saved || kept();
  }
  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener); listen(true);
    return () => { listeners.delete(listener); if (!listeners.size) listen(false); };
  }
  const listed = item => Object.freeze({...item, supply: item.now.supply, holders: item.now.holders});
  return Object.freeze({key, available, add, remove, has: id => typeof id === 'string' && read().items.some(item => item.token_id === id),
    list: () => read().items.map(listed), visit: () => read().visit, openVisit, markShown: () => { openVisit(); return !kept(); },
    seen, checked, subscribe});
}

/**
 * The one call a token's page makes with what it read ({token_id, symbol, name, decimals,
 * current_supply, holder_count, stale, price}): a watched token's entry takes the newer figures as
 * `now`; for any other token nothing is written. `tools`: {storage, network, now}. Never throws, never
 * reads the network.
 */
export function recordTokenSeen(tools, reading) {
  try { return createTokenWatchlist({storage: tools?.storage ?? null, network: tools?.network, now: tools?.now}).seen(reading); } catch { return false; }
}

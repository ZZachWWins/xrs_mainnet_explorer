// The reader's watchlist: wallets they chose to keep an eye on, and tokens they follow, kept in
// this browser only. Nothing is sent anywhere and there is no account. Each network has its own
// list of each kind, in one versioned record. The record is checked in full every time it is read; if any part of it is
// not exactly as this module writes it, the whole record is dropped, never repaired. Storage
// may be missing or refuse writes (some private windows): every call still answers, and
// nothing here ever throws.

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

// ---- Tokens you follow ------------------------------------------------------------------
//
// A second list beside the wallets, under its own key, for tokens. It makes no read of its own:
// a token's own page hands over what it read (recordTokenSeen), and the list shows that.
// Each entry keeps what was last read of the token (symbol, name, decimals, total supply,
// holders, when) and `shown`: the total supply the reader last saw on the watchlist. When the
// two differ, the watchlist says by how much the total supply changed since that last visit;
// markShown() then takes the newest figure as seen. Chain text (symbol, name) is kept cut to
// its shown length and is never trusted: the views clean it again and name the token by the
// shared rules of src/token-amounts.mjs.

/** The most tokens one list holds. */
export const TOKEN_WATCH_LIMIT = 100;
/** The longest token record that is read at all (100 full entries take about 45,000 characters). */
export const TOKEN_RECORD_LIMIT = 65_536;
const TOKEN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGITS = /^(?:0|[1-9]\d{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const TOKEN_KEYS = 'added,decimals,holders,name,seen,shown,supply,symbol,token_id';
const SYMBOL_KEPT = 20, NAME_KEPT = 64;

/** The storage key of one network's token list. */
export const tokenWatchKey = network => `xeris:explorer:tokenwatch:v1:${network === 'testnet' ? 'testnet' : 'mainnet'}`;

const units = value => {
  const text = typeof value === 'string' ? value : Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  return text !== null && DIGITS.test(text) && BigInt(text) <= U64_MAX ? text : null;
};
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

/**
 * The token list inside a stored text, newest first, or null when the text is not a record this
 * module wrote: exact keys, version 1, at most TOKEN_WATCH_LIMIT tokens, each with a real token ID,
 * plausible times and well-formed figures, and no token twice.
 */
export function readTokenRecord(text, now = Date.now()) {
  if (typeof text !== 'string' || !text || text.length > TOKEN_RECORD_LIMIT) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join() !== 'items,version' || value.version !== VERSION || !Array.isArray(value.items) || value.items.length > TOKEN_WATCH_LIMIT) return null;
  const seen = new Set(), latest = (Number.isSafeInteger(now) ? now : Date.now()) + AHEAD_MS;
  const when = moment => Number.isSafeInteger(moment) && moment >= EARLIEST && moment <= latest;
  for (const item of value.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join() !== TOKEN_KEYS) return null;
    if (typeof item.token_id !== 'string' || !TOKEN_ID.test(item.token_id) || seen.has(item.token_id)) return null;
    if (!when(item.added) || !when(item.seen)) return null;
    if (!textOk(item.symbol, SYMBOL_KEPT) || !textOk(item.name, NAME_KEPT) || !decimalsOk(item.decimals) || !countOk(item.holders)) return null;
    if (!supplyOk(item.supply) || !supplyOk(item.shown)) return null;
    seen.add(item.token_id);
  }
  return value.items.map(item => Object.freeze({...item})).sort((a, b) => b.added - a.added);
}

/**
 * What a token's page read, made ready to keep: {token_id, symbol, name, decimals, supply, holders}
 * with each figure that was not read (or not well formed) as null. Null when there is no token ID.
 */
export function tokenReading(reading) {
  if (!reading || typeof reading !== 'object' || typeof reading.token_id !== 'string' || !TOKEN_ID.test(reading.token_id)) return null;
  const decimals = reading.decimals ?? null, holders = reading.holders ?? reading.holder_count ?? null;
  return {token_id: reading.token_id, symbol: keptText(reading.symbol, SYMBOL_KEPT), name: keptText(reading.name, NAME_KEPT),
    decimals: decimalsOk(decimals) ? decimals : null, supply: units(reading.supply ?? reading.current_supply), holders: countOk(holders) ? holders : null};
}

/**
 * The change of the total supply since the reader last saw it on the watchlist, as raw units with
 * a sign ("+1000000", "-500"), or null when there is nothing to say: no earlier figure, no newer
 * one, or the same figure.
 */
export function supplyChange(item) {
  if (!item || item.supply == null || item.shown == null || !supplyOk(item.supply) || !supplyOk(item.shown)) return null;
  const change = BigInt(item.supply) - BigInt(item.shown);
  return change === 0n ? null : (change > 0n ? '+' : '-') + (change < 0n ? -change : change).toString();
}

/**
 * The reader's tokens. Same tools as createWatchlist. Returns {key, available, add, remove, has, list,
 * seen, markShown, subscribe}:
 *  - add(reading) → 'added' | 'present' | 'full' | 'invalid' | 'unavailable'; `reading` is what the token's
 *    page read ({token_id, symbol, name, decimals, current_supply|supply, holder_count|holders}); its supply
 *    becomes the figure the reader has seen.
 *  - seen(reading) → true when a followed token's entry took the newer figures; nothing is written for a
 *    token that is not followed. A figure that was not read keeps the one before.
 *  - markShown() → takes every token's newest supply as seen by the reader (the watchlist was visited).
 *  - list() → the entries, newest followed first: {token_id, symbol, name, decimals, supply, holders, seen, shown, added}.
 */
export function createTokenWatchlist({storage = null, now = () => Date.now(), network = 'mainnet', events = null} = {}) {
  const key = tokenWatchKey(network), listeners = new Set(), KEYS = TOKEN_KEYS.split(',');
  const clock = () => { try { const value = now(); return Number.isSafeInteger(value) ? value : Date.now(); } catch { return Date.now(); } };
  const usable = () => Boolean(storage) && typeof storage.getItem === 'function' && typeof storage.setItem === 'function';
  function read() {
    if (!usable()) return [];
    let text;
    try { text = storage.getItem(key); } catch { return []; }
    if (text === null || text === undefined) return [];
    const items = readTokenRecord(text, clock());
    if (items) return items;
    try { storage.removeItem?.(key); } catch { /* it is read as empty either way */ }
    return [];
  }
  function write(items) {
    if (!usable()) return false;
    try {
      if (items.length) storage.setItem(key, JSON.stringify({version: VERSION, items: items.map(item => Object.fromEntries(KEYS.map(name => [name, item[name] ?? null])))}));
      else storage.removeItem?.(key);
      return true;
    } catch { return false; }
  }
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
  function add(reading) {
    const fresh = tokenReading(reading);
    if (!fresh) return 'invalid';
    if (!available()) return 'unavailable';
    const items = read();
    if (items.some(item => item.token_id === fresh.token_id)) return 'present';
    if (items.length >= TOKEN_WATCH_LIMIT) return 'full';
    const at = clock(), added = Math.max(at, (items[0]?.added ?? 0) + 1);
    if (!write([{...fresh, seen: at, shown: fresh.supply, added}, ...items])) return 'unavailable';
    tell();
    return 'added';
  }
  function seen(reading) {
    const fresh = tokenReading(reading);
    if (!fresh) return false;
    const items = read(), at = items.findIndex(item => item.token_id === fresh.token_id);
    if (at < 0) return false;
    // The newer figures over the older ones; a figure that was not read keeps the one before.
    const item = items[at], next = {...item, symbol: fresh.symbol ?? item.symbol, name: fresh.name ?? item.name, decimals: fresh.decimals ?? item.decimals,
      supply: fresh.supply ?? item.supply, holders: fresh.holders ?? item.holders, seen: clock()};
    // A token followed before any supply was read takes its first figure as the one the reader has seen.
    if (next.shown === null) next.shown = next.supply;
    if (!write(items.map((old, index) => index === at ? next : old))) return false;
    if (KEYS.some(name => name !== 'seen' && next[name] !== item[name])) tell();
    return true;
  }
  function markShown() {
    const items = read();
    if (!items.some(item => item.supply !== null && item.shown !== item.supply)) return true;
    if (!write(items.map(item => item.supply === null ? item : {...item, shown: item.supply}))) return false;
    tell();
    return true;
  }
  function remove(id) {
    const items = read(), kept = items.filter(item => item.token_id !== id);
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
  return Object.freeze({key, available, add, remove, has: id => typeof id === 'string' && read().some(item => item.token_id === id),
    list: () => read().slice(), seen, markShown, subscribe});
}

/**
 * The one call a token's page makes with what it read ({token_id, symbol, name, decimals,
 * current_supply, holder_count}): a followed token's entry takes the newer figures; for any other
 * token nothing is written. `tools`: {storage, network, now}. Never throws, never reads the network.
 */
export function recordTokenSeen(tools, reading) {
  try { return createTokenWatchlist({storage: tools?.storage ?? null, network: tools?.network, now: tools?.now}).seen(reading); } catch { return false; }
}

// The reader's watchlist: wallets they chose to keep an eye on, kept in this browser only.
// Nothing is sent anywhere and there is no account. Each network has its own list, in one
// versioned record. The record is checked in full every time it is read; if any part of it is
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

// The watchlist store: one versioned record per network in the browser's storage, read and checked
// in full every time, dropped whole when anything in it is off, and never a throw, whatever the
// storage does.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWatchlist, readRecord, isWalletAddress, watchKey, WATCH_LIMIT, WATCH_RECORD_LIMIT,
  createTokenWatchlist, readTokenRecord, readTokenRecordV1, tokenReading, supplyChange, tokenChanges, recordTokenSeen, tokenWatchKey, tokenWatchKeyV1,
  TOKEN_WATCH_LIMIT, TOKEN_RECORD_LIMIT} from '../src/watchlist.mjs';

const A = '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj', B = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL', C = '86TZWQYSiRkccYEAWfU2zbTvwcDouRFFWJ4TLkuYmkB1';
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0), EARLIEST_MOMENT = Date.UTC(2020, 0, 1);
// Synthetic real addresses: 32 bytes each.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const made = index => { let n = (1n << 255n) + BigInt(index), text = ''; while (n > 0n) { text = ALPHABET[Number(n % 58n)] + text; n /= 58n; } return text; };

function memory(initial = {}) {
  const data = new Map(Object.entries(initial)), log = [];
  return {data, log, getItem: key => data.has(key) ? data.get(key) : null, setItem: (key, value) => { log.push(['set', key]); data.set(key, String(value)); },
    removeItem: key => { log.push(['remove', key]); data.delete(key); }};
}
const record = items => JSON.stringify({version: 1, items});

test('a wallet address is base58 that decodes to exactly 32 bytes', () => {
  for (const good of [A, B, C, '11111111111111111111111111111111', made(0), made(99)]) assert.equal(isWalletAddress(good), true, good);
  for (const bad of ['notarealaddress', A.slice(0, 38), A + '1', A.slice(0, -1) + '0', A.slice(0, -1) + 'l', '', null, 42, {}, ' ' + A])
    assert.equal(isWalletAddress(bad), false, String(bad));
});

test('add, has, list newest first, remove, per network, and the listeners hear every change', () => {
  let clock = T0;
  const storage = memory(), list = createWatchlist({storage, now: () => clock, network: 'mainnet'});
  const heard = []; const stop = list.subscribe(() => heard.push(list.list().length));
  assert.equal(list.available(), true); assert.deepEqual(list.list(), []); assert.equal(list.has(A), false);
  assert.equal(list.add(A), 'added'); clock += 1000; assert.equal(list.add(B), 'added');
  assert.equal(list.add(A), 'present'); assert.equal(list.add('notarealaddress'), 'invalid');
  assert.deepEqual(list.list().map(item => item.address), [B, A]); assert.equal(list.has(A), true);
  // The same millisecond still keeps the newest first.
  assert.equal(list.add(C), 'added'); assert.deepEqual(list.list().map(item => item.address), [C, B, A]);
  assert.equal(list.remove(B), true); assert.deepEqual(list.list().map(item => item.address), [C, A]);
  assert.equal(list.remove(B), true, 'removing a wallet that is not there is fine');
  assert.deepEqual(heard, [1, 2, 3, 2]);
  stop(); list.add(B); assert.deepEqual(heard, [1, 2, 3, 2]);
  // What is stored is exactly the versioned record under the Mainnet key; Testnet has its own list.
  assert.deepEqual(JSON.parse(storage.data.get(watchKey('mainnet'))).version, 1);
  assert.equal(watchKey('mainnet'), 'xeris:explorer:watchlist:v1:mainnet');
  const testnet = createWatchlist({storage, now: () => clock, network: 'testnet'});
  assert.deepEqual(testnet.list(), []); testnet.add(A);
  assert.equal(storage.data.has('xeris:explorer:watchlist:v1:testnet'), true); assert.equal(list.list().length, 3);
  // Removing the last wallet removes the record.
  for (const item of testnet.list()) testnet.remove(item.address);
  assert.equal(storage.data.has('xeris:explorer:watchlist:v1:testnet'), false);
  // The list handed out is a copy.
  const copy = list.list(); copy.length = 0; assert.equal(list.list().length, 3);
});

test('at most a hundred wallets', () => {
  let clock = T0;
  const list = createWatchlist({storage: memory(), now: () => clock++});
  for (let index = 0; index < WATCH_LIMIT; index++) assert.equal(list.add(made(index)), 'added');
  assert.equal(list.add(A), 'full'); assert.equal(list.list().length, WATCH_LIMIT);
  assert.ok(record(list.list()).length < WATCH_RECORD_LIMIT, 'a full list fits the read limit');
  list.remove(made(0)); assert.equal(list.add(A), 'added');
});

test('a record that is off in any way is dropped whole, never repaired', () => {
  const good = {address: A, added: T0};
  const broken = [
    'not json', '[]', 'null', JSON.stringify({version: 2, items: [good]}), JSON.stringify({version: 1, items: [good], extra: true}),
    JSON.stringify({version: 1}), JSON.stringify({version: 1, items: {}}),
    record([good, good]), record([{...good, address: 'notarealaddress'}]), record([{...good, address: A.slice(0, 38)}]),
    record([{...good, note: 'mine'}]), record([{address: A}]), record([{...good, added: '1'}]), record([{...good, added: 5}]),
    record([{...good, added: T0 + 2 * 86_400_000}]), record([{...good, added: 1.5}]), record([null]), record([[A, T0]]),
    record(Array.from({length: WATCH_LIMIT + 1}, (_, index) => ({address: made(index), added: T0 - index}))),
    record([good]) + ' '.repeat(WATCH_RECORD_LIMIT),
  ];
  for (const text of broken) {
    assert.equal(readRecord(text, T0), null, text.slice(0, 80));
    const storage = memory({[watchKey('mainnet')]: text}), list = createWatchlist({storage, now: () => T0});
    assert.deepEqual(list.list(), [], text.slice(0, 80));
    assert.equal(storage.data.has(watchKey('mainnet')), false, 'removed: ' + text.slice(0, 80));
  }
  // A good record reads back newest first, frozen.
  const items = readRecord(record([{address: A, added: T0 - 5}, {address: B, added: T0}]), T0);
  assert.deepEqual(items.map(item => item.address), [B, A]); assert.ok(Object.isFrozen(items[0]));
});

test('storage that is missing, throws or refuses writes: every call still answers', () => {
  const throwing = {getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); }};
  const full = {...memory(), setItem() { throw Object.assign(new Error('quota'), {name: 'QuotaExceededError'}); }};
  for (const storage of [null, undefined, {}, throwing]) {
    const list = createWatchlist({storage, now: () => T0});
    assert.equal(list.available(), false); assert.deepEqual(list.list(), []); assert.equal(list.has(A), false);
    assert.equal(list.add(A), 'unavailable'); assert.equal(typeof list.remove(A), 'boolean');
  }
  const refusing = createWatchlist({storage: full, now: () => T0});
  assert.equal(refusing.available(), true); assert.equal(refusing.add(A), 'unavailable'); assert.deepEqual(refusing.list(), []);
  // A listener that throws never stops the others, and a clock that throws falls back to the real one.
  const list = createWatchlist({storage: memory(), now: () => { throw new Error('no clock'); }}), heard = [];
  list.subscribe(() => { throw new Error('listener'); }); list.subscribe(() => heard.push('second'));
  assert.equal(list.add(A), 'added'); assert.deepEqual(heard, ['second']);
  assert.equal(typeof list.subscribe(null), 'function');
});

test('a change made in another tab reaches the listeners, and only while someone listens', () => {
  const handlers = new Set(), events = {addEventListener: (name, handler) => { assert.equal(name, 'storage'); handlers.add(handler); },
    removeEventListener: (name, handler) => handlers.delete(handler)};
  const storage = memory(), list = createWatchlist({storage, now: () => T0, events}), heard = [];
  assert.equal(handlers.size, 0);
  const stop = list.subscribe(() => heard.push(list.list().length)); assert.equal(handlers.size, 1);
  storage.data.set(watchKey('mainnet'), record([{address: A, added: T0}]));
  for (const handler of handlers) { handler({key: watchKey('testnet')}); handler({key: watchKey('mainnet')}); handler({key: null}); }
  assert.deepEqual(heard, [1, 1]);
  stop(); assert.equal(handlers.size, 0);
});

/* ---- Tokens you watch --------------------------------------------------------------- */

const MAIN = tokenWatchKey('mainnet'), OLD = tokenWatchKeyV1('mainnet');
const MIN = 60_000, HOUR = 3_600_000;
// What a token's page reads, shaped like the node's token row (synthetic figures).
const reading = (id, supply, extra = {}) => ({token_id: id, symbol: 'MVMNT', name: 'Movement test', decimals: 9, current_supply: supply, holder_count: 3, ...extra});
const figures = (at, extra = {}) => ({at, supply: '10', holders: 1, rt: null, rq: null, ...extra});
const entry = (id, extra = {}) => ({token_id: id, symbol: 'T', name: null, decimals: 0, added: T0, pool: null, quote: null,
  now: figures(T0), shown: figures(T0), base: null, ...extra});
const v2Text = (items, visit = null) => JSON.stringify({version: 2, visit, items});
const v1Entry = (id, extra = {}) => ({token_id: id, symbol: 'T', name: null, decimals: 0, supply: '10', holders: 1, seen: T0, shown: '10', added: T0, ...extra});
const v1Text = items => JSON.stringify({version: 1, items});
// A stand-in with the signature of priceChange in src/token-value.mjs: the change of q/t from (q0, t0) to (q1, t1), in whole percent toward zero.
function priceChange({q0, t0, q1, t1}) {
  const top = (q1 * t0 - q0 * t1) * 100n, bottom = q0 * t1;
  if (top === 0n) return {direction: 'none', percent: 0n, less: false, more: false};
  const percent = (top < 0n ? -top : top) / bottom;
  return {direction: top > 0n ? 'up' : 'down', percent, less: percent === 0n, more: percent > 1_000_000n};
}
const changes = (item, visit) => tokenChanges(item, visit, {priceChange});
const one = (store, id) => store.list().find(item => item.token_id === id);

// ---- Frozen fixture: the token store of the page before version 2 (commit 27607bd), copied unchanged
// but for dropped exports, so the older tab in the tests below runs that page's own code and never
// this module's. Do not tidy it: it stands for tabs already open in readers' browsers.
const oldPage = (() => {
const VERSION = 1;
const EARLIEST = Date.UTC(2020, 0, 1), AHEAD_MS = 86_400_000;
/** The most tokens one list holds. */
const TOKEN_WATCH_LIMIT = 100;
/** The longest token record that is read at all (100 full entries take about 45,000 characters). */
const TOKEN_RECORD_LIMIT = 65_536;
const TOKEN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGITS = /^(?:0|[1-9]\d{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const TOKEN_KEYS = 'added,decimals,holders,name,seen,shown,supply,symbol,token_id';
const SYMBOL_KEPT = 20, NAME_KEPT = 64;

/** The storage key of one network's token list. */
const tokenWatchKey = network => `xeris:explorer:tokenwatch:v1:${network === 'testnet' ? 'testnet' : 'mainnet'}`;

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
function readTokenRecord(text, now = Date.now()) {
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
function tokenReading(reading) {
  if (!reading || typeof reading !== 'object' || typeof reading.token_id !== 'string' || !TOKEN_ID.test(reading.token_id)) return null;
  const decimals = reading.decimals ?? null, holders = reading.holders ?? reading.holder_count ?? null;
  return {token_id: reading.token_id, symbol: keptText(reading.symbol, SYMBOL_KEPT), name: keptText(reading.name, NAME_KEPT),
    decimals: decimalsOk(decimals) ? decimals : null, supply: units(reading.supply ?? reading.current_supply), holders: countOk(holders) ? holders : null};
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
function createTokenWatchlist({storage = null, now = () => Date.now(), network = 'mainnet', events = null} = {}) {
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
return {readTokenRecord, createTokenWatchlist, tokenWatchKey};
})();
// ---- End of the frozen fixture.

test('tokens are watched in a list of their own, per network, newest first, beside the wallets', () => {
  let clock = T0;
  const storage = memory(), tokens = createTokenWatchlist({storage, now: () => clock, network: 'mainnet'});
  const wallets = createWatchlist({storage, now: () => clock, network: 'mainnet'});
  wallets.add(A);
  const heard = []; tokens.subscribe(() => heard.push(tokens.list().length));
  assert.equal(tokens.available(), true); assert.deepEqual(tokens.list(), []);
  assert.equal(tokens.add(reading('lp_mvmnt_764612', '1000000000000000000')), 'added'); clock += 1000;
  assert.equal(tokens.add(reading('xeris_usdc', '35101886', {symbol: 'xUSDC', decimals: 6})), 'added');
  assert.equal(tokens.add(reading('xeris_usdc', '1')), 'present');
  for (const bad of [null, {}, {token_id: 'has space'}, {token_id: 'x'.repeat(129)}, reading('a/b', '1')]) assert.equal(tokens.add(bad), 'invalid');
  assert.deepEqual(tokens.list().map(item => item.token_id), ['xeris_usdc', 'lp_mvmnt_764612']);
  assert.equal(tokens.has('xeris_usdc'), true); assert.equal(tokens.has('other'), false);
  assert.equal(MAIN, 'xeris:explorer:tokenwatch:v2:mainnet'); assert.equal(OLD, 'xeris:explorer:tokenwatch:v1:mainnet');
  assert.deepEqual([...storage.data.keys()].sort(), [watchKey('mainnet'), MAIN].sort());
  assert.deepEqual(wallets.list().map(item => item.address), [A]);
  assert.deepEqual(createTokenWatchlist({storage, network: 'testnet', now: () => clock}).list(), []);
  // The page's figures are both `now` and `shown`; there is no base until a visit begins.
  const usdc = one(tokens, 'xeris_usdc');
  assert.deepEqual(usdc.now, {at: T0 + 1000, supply: '35101886', holders: 3, rt: null, rq: null});
  assert.deepEqual(usdc.shown, usdc.now); assert.equal(usdc.base, null);
  assert.deepEqual([usdc.supply, usdc.holders, usdc.pool, usdc.quote, usdc.decimals], ['35101886', 3, null, null, 6]);
  assert.equal(tokens.remove('xeris_usdc'), true); assert.deepEqual(tokens.list().map(item => item.token_id), ['lp_mvmnt_764612']);
  assert.deepEqual(heard, [1, 2, 1]);
  // The last token removed leaves an empty record, so an older list is never brought back over it.
  storage.data.set(OLD, v1Text([v1Entry('from_old_tab')]));
  tokens.remove('lp_mvmnt_764612');
  assert.deepEqual(JSON.parse(storage.data.get(MAIN)).items, []);
  assert.deepEqual(tokens.list(), []);
});

test('the Watch press keeps the page\'s pool price, and nothing from a kept copy', () => {
  const storage = memory(), tokens = createTokenWatchlist({storage, now: () => T0});
  tokens.add(reading('tok_a', '1000', {price: {pool: 'pool_a', quote: 'xrs_native', rt: '500', rq: '2000'}}));
  tokens.add(reading('tok_b', '1000', {stale: true, price: {pool: 'pool_b', quote: 'xrs_native', rt: '5', rq: '6'}}));
  tokens.add(reading('tok_c', '1000', {price: {cleared: true}}));
  tokens.add(reading('tok_d', '1000', {price: {pool: 'pool_d', quote: 'not_a_quote', rt: '5', rq: '6'}}));
  assert.deepEqual([one(tokens, 'tok_a').pool, one(tokens, 'tok_a').quote, one(tokens, 'tok_a').now.rt, one(tokens, 'tok_a').now.rq], ['pool_a', 'xrs_native', '500', '2000']);
  assert.deepEqual([one(tokens, 'tok_b').pool, one(tokens, 'tok_b').now.supply, one(tokens, 'tok_b').now.holders, one(tokens, 'tok_b').symbol], [null, null, null, 'MVMNT']);
  assert.equal(one(tokens, 'tok_c').pool, null); assert.equal(one(tokens, 'tok_d').pool, null);
});

test('a hundred tokens at most, and a full list of the longest entries still fits the record limit', () => {
  let clock = T0;
  const storage = memory(), tokens = createTokenWatchlist({storage, now: () => clock++});
  const long = index => ('t' + index + '_').padEnd(128, 'x');
  const price = index => ({pool: ('p' + index + '_').padEnd(128, 'y'), quote: 'xeris_usdc', rt: '18446744073709551615', rq: '18446744073709551615'});
  for (let index = 0; index < TOKEN_WATCH_LIMIT; index++)
    assert.equal(tokens.add(reading(long(index), '18446744073709551615', {symbol: '"'.repeat(20), name: '\\'.repeat(64), holder_count: Number.MAX_SAFE_INTEGER, price: price(index)})), 'added');
  assert.equal(tokens.add(reading('one_more', '1')), 'full'); assert.equal(tokens.list().length, TOKEN_WATCH_LIMIT);
  // Every figure set filled, then a visit, so `base` is filled too.
  tokens.openVisit(clock); tokens.openVisit(clock + HOUR);
  const text = storage.data.get(MAIN);
  assert.ok(text.length < TOKEN_RECORD_LIMIT, `${text.length} characters`);
  assert.ok(text.length > 90_000, 'the worst case is near the estimate');
  assert.equal(readTokenRecord(text, clock).items.length, TOKEN_WATCH_LIMIT);
  tokens.remove(long(0)); assert.equal(tokens.add(reading('one_more', '1')), 'added');
});

test('a version 2 record that is off in any way is dropped whole, and only the version 2 key is emptied', () => {
  const good = entry('good_one'), priced = {pool: 'pool_1', quote: 'xrs_native'};
  const broken = [
    'nope', v2Text([good]).replace('"version":2', '"version":3'), JSON.stringify({version: 2, items: [good]}),
    JSON.stringify({version: 2, visit: null, items: [good], extra: 1}), v2Text([good, good]),
    v2Text([{...good, note: 'x'}]), v2Text([{...good, now: {...figures(T0), extra: 1}}]),
    v2Text([{...good, ...priced, now: figures(T0, {rt: '5'})}]),
    v2Text([{...good, ...priced, now: figures(T0, {rt: '5', rq: '0'})}]),
    v2Text([{...good, now: figures(T0, {rt: '5', rq: '6'})}]),
    v2Text([{...good, base: figures(T0 + 1)}]), v2Text([{...good, shown: figures(T0 + 1)}]),
    v2Text([{...good, pool: 'pool_1'}]), v2Text([{...good, quote: 'xrs_native'}]), v2Text([{...good, ...priced, quote: 'other'}]),
    v2Text([{...good, ...priced, pool: 'bad pool'}]),
    v2Text([{...good, now: figures(T0, {supply: '18446744073709551616'})}]), v2Text([{...good, now: figures(T0, {supply: 10})}]),
    v2Text([{...good, now: figures(T0, {holders: -1})}]), v2Text([{...good, now: null}]),
    v2Text([{...good, token_id: 'bad id'}]), v2Text([{...good, decimals: 19}]), v2Text([{...good, symbol: 'S'.repeat(21)}]),
    v2Text([{...good, name: 'a\u0007b'}]), v2Text([{...good, added: T0 + 3 * 86_400_000}]), v2Text([{...good, now: figures(5)}]),
    v2Text([good], {started: T0, last: T0}), v2Text([good], {started: T0, last: T0 - 1, previous: null}),
    v2Text([good], {started: T0, last: T0, previous: T0 + 1}),
    v2Text(Array.from({length: TOKEN_WATCH_LIMIT + 1}, (_, index) => entry('t' + index))),
    v2Text([good]) + ' '.repeat(TOKEN_RECORD_LIMIT - v2Text([good]).length + 1),
  ];
  assert.equal(broken.at(-1).length, TOKEN_RECORD_LIMIT + 1);
  const old = v1Text([v1Entry('kept_by_old_tab')]);
  for (const text of broken) {
    assert.equal(readTokenRecord(text, T0), null, text.slice(0, 120));
    const storage = memory({[MAIN]: text, [OLD]: old}), tokens = createTokenWatchlist({storage, now: () => T0});
    assert.deepEqual(tokens.list(), [], text.slice(0, 120));
    // An empty version 2 record takes its place, so the version 1 list is never converted again over it.
    assert.equal(storage.data.get(MAIN), '{"version":2,"visit":null,"items":[]}', 'emptied: ' + text.slice(0, 120));
    assert.deepEqual(tokens.list(), [], 'a second read: ' + text.slice(0, 120));
    assert.deepEqual(createTokenWatchlist({storage, now: () => T0}).list(), []);
    assert.equal(storage.data.get(OLD), old, 'the version 1 key is never touched');
    assert.deepEqual(storage.log.filter(([, key]) => key === OLD), []);
  }
  // Good records read back newest first, frozen, the figure sets too.
  const record = readTokenRecord(v2Text([entry('a', {added: T0 - 5}), entry('b', {...priced, now: figures(T0, {rt: '5', rq: '6'}), shown: figures(T0, {rt: '5', rq: '6'}), base: figures(T0 - 1)})],
    {started: T0, last: T0, previous: T0 - HOUR}), T0);
  assert.deepEqual(record.items.map(item => item.token_id), ['b', 'a']); assert.ok(Object.isFrozen(record.items[0].now));
  assert.deepEqual(record.visit, {started: T0, last: T0, previous: T0 - HOUR});
});

test('a version 2 record dropped after the clock moved back never brings the version 1 list back', () => {
  let clock = T0;
  const storage = memory({[OLD]: v1Text([v1Entry('old_a', {added: T0 - 2}), v1Entry('old_b', {added: T0 - 1})])});
  const tokens = createTokenWatchlist({storage, now: () => clock});
  assert.deepEqual(tokens.list().map(item => item.token_id), ['old_b', 'old_a']);
  tokens.remove('old_a'); tokens.remove('old_b'); tokens.add(reading('new_c', '5'));
  assert.deepEqual(tokens.list().map(item => item.token_id), ['new_c']);
  // The computer's clock moves back two days: every moment stored is more than a day ahead, so the record is dropped.
  clock = T0 - 2 * 86_400_000;
  assert.deepEqual(tokens.list(), []);
  assert.deepEqual(tokens.list(), [], 'the removed tokens never come back');
  clock = T0;
  assert.deepEqual(tokens.list(), [], 'nor once the clock is right again');
});

test('a version 1 list is converted once, its supply line carries on, and the version 1 key is never written or removed', () => {
  let clock = T0 + HOUR;
  // Watched with the older page: supply 1,000 last shown, 1,500 seen since on the token's page.
  const old = v1Text([v1Entry('lp_mvmnt_764612', {supply: '1500', shown: '1000', holders: 4, seen: T0, added: T0 - HOUR}), v1Entry('fake_xrs_1', {shown: null, seen: T0 - 5})]);
  const storage = memory({[OLD]: old}), tokens = createTokenWatchlist({storage, now: () => clock});
  const items = tokens.list();
  assert.deepEqual(items.map(item => item.token_id), ['fake_xrs_1', 'lp_mvmnt_764612']);
  const mvmnt = one(tokens, 'lp_mvmnt_764612');
  assert.deepEqual(mvmnt.now, {at: T0, supply: '1500', holders: 4, rt: null, rq: null});
  assert.deepEqual(mvmnt.shown, {at: T0 - HOUR - 1, supply: '1000', holders: null, rt: null, rq: null}, 'shown is placed just before the token was watched');
  assert.deepEqual([mvmnt.base, mvmnt.pool, mvmnt.quote, tokens.visit()], [null, null, null, null]);
  assert.equal(one(tokens, 'fake_xrs_1').shown, null);
  assert.equal(JSON.parse(storage.data.get(MAIN)).version, 2, 'written under version 2');
  // The first visit takes base = shown: the older page's line "+500" carries on, still as a change
  // since the last visit (the older page took `shown` at each visit), with no moment made up for it.
  const visit = tokens.openVisit();
  assert.deepEqual(visit, {started: clock, last: clock, previous: null});
  assert.deepEqual(changes(one(tokens, 'lp_mvmnt_764612'), visit), {lead: 'visit', supply: '+500', holders: null, price: null});
  assert.equal(changes(one(tokens, 'fake_xrs_1'), visit), null, 'nothing was shown before: no line');
  // Converted once: a later read uses the version 2 record, whatever the version 1 key holds.
  storage.data.set(OLD, v1Text([v1Entry('another')]));
  assert.deepEqual(createTokenWatchlist({storage, now: () => clock}).list().map(item => item.token_id), ['fake_xrs_1', 'lp_mvmnt_764612']);
  assert.deepEqual(storage.log.filter(([, key]) => key === OLD), []);
  // A version 1 record that fails its check is left alone, and nothing is converted.
  const bad = memory({[OLD]: v1Text([v1Entry('x', {supply: '-1'})])});
  assert.deepEqual(createTokenWatchlist({storage: bad, now: () => clock}).list(), []);
  assert.equal(bad.data.has(OLD), true); assert.equal(bad.data.has(MAIN), false);
});

test('a converted list tells a change since the last visit, never since the token was watched, and makes up no visit', () => {
  const added = Date.UTC(2026, 9, 1), seen = Date.UTC(2026, 10, 20), opened = Date.UTC(2026, 11, 1);
  const storage = memory({[OLD]: v1Text([v1Entry('lp_zbig_aaaaaa', {decimals: 0, supply: '2000', shown: '1000', holders: 5, seen, added})])});
  const tokens = createTokenWatchlist({storage, now: () => opened});
  const visit = tokens.openVisit(opened);
  assert.deepEqual(visit, {started: opened, last: opened, previous: null}, 'no last visit is shown: the older page kept none');
  assert.deepEqual(changes(one(tokens, 'lp_zbig_aaaaaa'), visit), {lead: 'visit', supply: '+1000', holders: null, price: null});
  // A reload within the same visit says the same.
  const again = tokens.openVisit(opened + 10 * MIN);
  assert.deepEqual(changes(one(tokens, 'lp_zbig_aaaaaa'), again), {lead: 'visit', supply: '+1000', holders: null, price: null});
  // A token watched after the conversion, and read again on its page before the first visit, is a change since it was watched.
  let clock = opened;
  const fresh = createTokenWatchlist({storage: memory({[OLD]: v1Text([v1Entry('old_a', {decimals: 0, supply: '2', shown: '1', seen, added})])}), now: () => clock});
  assert.equal(fresh.add(reading('tok_new', '100', {decimals: 0})), 'added');
  clock += MIN; fresh.seen(reading('tok_new', '150', {decimals: 0}));
  clock += MIN; const first = fresh.openVisit();
  assert.equal(first.previous, null);
  assert.deepEqual(changes(one(fresh, 'tok_new'), first), {lead: 'watching', supply: '+50', holders: null, price: null});
  assert.equal(changes(one(fresh, 'old_a'), first).lead, 'visit');
});

test('an older tab never sees the version 2 key, and its version 1 list survives every change made here', () => {
  let clock = T0 + HOUR;
  const old = v1Text([v1Entry('tok_old', {supply: '20', shown: '10', added: T0 - HOUR}), v1Entry('tok_two', {added: T0 - 2 * HOUR})]);
  const handlers = new Set(), events = {addEventListener: (name, handler) => handlers.add(handler), removeEventListener: (name, handler) => handlers.delete(handler)};
  const storage = memory({[OLD]: old});
  // The older tab runs the page before version 2 itself, on the same storage; every key it asks for is noted.
  const oldReads = [], oldHandlers = new Set();
  const olderStorage = {getItem: key => { oldReads.push(key); return storage.getItem(key); }, setItem: (key, value) => storage.setItem(key, value),
    removeItem: key => storage.removeItem(key)};
  const older = oldPage.createTokenWatchlist({storage: olderStorage, now: () => clock,
    events: {addEventListener: (name, handler) => oldHandlers.add(handler), removeEventListener: (name, handler) => oldHandlers.delete(handler)}});
  const oldHeard = []; older.subscribe(() => oldHeard.push('v1'));
  assert.equal(oldPage.tokenWatchKey('mainnet'), OLD, 'the older page keeps its list under the version 1 key');
  const before = older.list();
  assert.deepEqual(before.map(item => item.token_id), ['tok_old', 'tok_two']);
  const unchanged = step => {
    assert.equal(storage.data.get(OLD), old, step);
    assert.deepEqual(older.list(), before, step);
    assert.ok(oldPage.readTokenRecord(storage.data.get(OLD), clock), step);
  };
  const tokens = createTokenWatchlist({storage, now: () => clock, events});
  const heard = []; tokens.subscribe(() => heard.push('v2'));
  tokens.list(); unchanged('after conversion');
  tokens.openVisit(); unchanged('after a visit'); clock += MIN;
  tokens.add(reading('tok_new', '5')); unchanged('after a Watch press');
  tokens.seen(reading('tok_old', '30')); unchanged('after a token page');
  tokens.checked('tok_new', {at: clock + 1, supply: '6', holders: 2, rt: null, rq: null, pool: null}); unchanged('after a check');
  tokens.remove('tok_new'); unchanged('after a removal');
  tokens.remove('tok_old'); tokens.remove('tok_two'); unchanged('after the list was emptied');
  storage.data.set(MAIN, 'broken'); tokens.list(); unchanged('after a broken version 2 record was dropped');
  // Every write here went to the version 2 key; the older page never asked for it.
  assert.deepEqual([...new Set(storage.log.map(([, key]) => key))], [MAIN]);
  assert.ok(oldReads.length > 0); assert.deepEqual([...new Set(oldReads)], [OLD]);
  // A change announced for the version 2 key reaches this store's listeners, never the older page's.
  for (const handler of handlers) handler({key: MAIN});
  for (const handler of oldHandlers) handler({key: MAIN});
  assert.deepEqual(oldHeard, []); assert.ok(heard.length > 0);
  // What is converted is exactly what the older page reads: the two checks agree on good and bad records alike.
  const texts = [old, v1Text([]), v1Text([v1Entry('a', {symbol: 'S'.repeat(20), name: 'N'.repeat(64), decimals: 18, holders: null, supply: null, shown: null})]),
    v1Text([v1Entry('a', {supply: '18446744073709551615'})]), v1Text([v1Entry('a', {added: EARLIEST_MOMENT})]),
    v1Text([v1Entry('a', {seen: T0 + 86_400_000})]), v1Text([v1Entry('a', {seen: T0 + 86_400_001})]),
    v1Text([v1Entry('a', {supply: '18446744073709551616'})]), v1Text([v1Entry('a', {supply: '01'})]), v1Text([v1Entry('a', {holders: -1})]),
    v1Text([v1Entry('a', {decimals: 19})]), v1Text([v1Entry('a', {symbol: ' S'})]), v1Text([v1Entry('a', {token_id: 'bad id'})]),
    v1Text([v1Entry('a'), v1Entry('a')]), v1Text([{...v1Entry('a'), extra: 1}]), JSON.stringify({version: 1, items: [], extra: 1}),
    v1Text(Array.from({length: TOKEN_WATCH_LIMIT + 1}, (_, index) => v1Entry('t' + index))), v1Text([v1Entry('a')]).replace('}]', '}] '.padEnd(65_540, ' ')),
    'nope', '', JSON.stringify([1])];
  for (const text of texts) assert.deepEqual(readTokenRecordV1(text, T0), oldPage.readTokenRecord(text, T0), text.slice(0, 120));
});

test('a visit: a reload within half an hour keeps the lines, a gap of more than half an hour or a visit over 12 hours moves the base', () => {
  let clock = T0;
  const storage = memory(), tokens = createTokenWatchlist({storage, now: () => clock});
  tokens.add(reading('tok_a', '1000', {decimals: 0, holder_count: 10}));
  // First open: base = what was shown when it was watched.
  let visit = tokens.openVisit();
  assert.deepEqual(visit, {started: T0, last: T0, previous: null});
  assert.equal(changes(one(tokens, 'tok_a'), visit), null, 'nothing new yet');
  clock += 5 * MIN; tokens.seen(reading('tok_a', '1200', {decimals: 0, holder_count: 12}));
  // A reload at +10 minutes: the same visit, the base stays, the line is there and stays on further reloads.
  clock = T0 + 10 * MIN; visit = tokens.openVisit();
  assert.deepEqual(visit, {started: T0, last: T0 + 10 * MIN, previous: null});
  assert.deepEqual(changes(one(tokens, 'tok_a'), visit), {lead: 'watching', supply: '+200', holders: 2, price: null});
  clock += 20 * MIN; visit = tokens.openVisit();
  assert.deepEqual(changes(one(tokens, 'tok_a'), visit), {lead: 'watching', supply: '+200', holders: 2, price: null});
  // 31 minutes after the visit was last active: a new visit, the base becomes what was shown, no line.
  const lastActive = clock;
  clock += 31 * MIN; visit = tokens.openVisit();
  assert.deepEqual(visit, {started: clock, last: clock, previous: lastActive});
  assert.equal(changes(one(tokens, 'tok_a'), visit), null);
  assert.equal(one(tokens, 'tok_a').base.supply, '1200');
  // Reloads every 20 minutes keep a visit going, but not past 12 hours.
  const started = clock;
  clock += 5 * MIN; tokens.seen(reading('tok_a', '1100', {decimals: 0, holder_count: 12}));
  while (clock + 20 * MIN <= started + 12 * HOUR) { clock += 20 * MIN; visit = tokens.openVisit(); }
  assert.equal(visit.started, started);
  assert.deepEqual(changes(one(tokens, 'tok_a'), visit), {lead: 'visit', supply: '-100', holders: null, price: null});
  clock = started + 12 * HOUR + MIN; visit = tokens.openVisit();
  assert.equal(visit.started, clock); assert.equal(changes(one(tokens, 'tok_a'), visit), null);
});

test('a visit opened at a moment that is not a real one is opened now, and the list is kept', () => {
  const day = 86_400_000;
  for (const bad of [T0 + 0.5, T0 + 3 * day, () => T0, String(T0), Date.UTC(2019, 0, 1), NaN, null]) {
    const storage = memory(), tokens = createTokenWatchlist({storage, now: () => T0});
    tokens.add(reading('tok_a', '1')); tokens.add(reading('tok_b', '2'));
    const visit = tokens.openVisit(bad);
    assert.deepEqual(visit, {started: T0, last: T0, previous: null}, String(bad));
    assert.deepEqual(tokens.list().map(item => item.token_id), ['tok_b', 'tok_a'], String(bad));
    assert.ok(readTokenRecord(storage.data.get(MAIN), T0), String(bad));
  }
  // A real moment is used as given.
  const tokens = createTokenWatchlist({storage: memory(), now: () => T0});
  tokens.add(reading('tok_a', '1'));
  assert.deepEqual(tokens.openVisit(T0 - HOUR), {started: T0 - HOUR, last: T0 - HOUR, previous: null});
});

test('the token page hands over `now` only, so the next visit still tells what it read; nothing for a token not watched', () => {
  let clock = T0;
  const storage = memory(), tokens = createTokenWatchlist({storage, now: () => clock});
  tokens.add(reading('lp_mvmnt_764612', '1000', {decimals: 0}));
  tokens.openVisit();
  const writes = () => storage.log.filter(([kind]) => kind === 'set').length, before = writes();
  assert.equal(recordTokenSeen({storage, now: () => clock}, reading('other_token', '5')), false);
  assert.equal(writes(), before, 'another token\'s page writes nothing');
  clock += 2 * HOUR;
  assert.equal(recordTokenSeen({storage, now: () => clock}, {token_id: 'lp_mvmnt_764612', current_supply: '500'}), true);
  const item = one(tokens, 'lp_mvmnt_764612');
  assert.deepEqual([item.now.supply, item.now.at, item.shown.supply, item.base.supply], ['500', clock, '1000', '1000']);
  assert.equal(item.symbol, 'MVMNT', 'a symbol not read this time keeps the one before');
  assert.equal(item.now.holders, null, 'a holder count not read this time is missing, never one from an earlier moment');
  // The next visit (hours later) says what the token's page read.
  clock += HOUR;
  const visit = tokens.openVisit();
  assert.deepEqual(changes(one(tokens, 'lp_mvmnt_764612'), visit), {lead: 'visit', supply: '-500', holders: null, price: null});
  // A kept copy, a reading without a supply, and one not newer than `now` are never taken.
  for (const kept of [reading('lp_mvmnt_764612', '1', {stale: true}), {token_id: 'lp_mvmnt_764612', symbol: 'MVMNT'}]) {
    clock += MIN; tokens.seen(kept);
    assert.equal(one(tokens, 'lp_mvmnt_764612').now.supply, '500');
  }
  const backwards = createTokenWatchlist({storage, now: () => T0}); backwards.seen(reading('lp_mvmnt_764612', '7'));
  assert.equal(one(tokens, 'lp_mvmnt_764612').now.supply, '500');
  // Testnet's page writes to Testnet's list only.
  assert.equal(recordTokenSeen({storage, network: 'testnet', now: () => clock}, reading('lp_mvmnt_764612', '1')), false);
});

test('a holder count the token page did not read is kept as missing, and the next one read takes its place', () => {
  let clock = T0;
  const storage = memory(), tokens = createTokenWatchlist({storage, now: () => clock});
  tokens.add(reading('tok_a', '400', {decimals: 0, holder_count: 10}));
  tokens.openVisit();
  // A month later the page hands over its supply before its holder count is in (or when that read failed).
  clock = T0 + 30 * 86_400_000;
  assert.equal(tokens.seen(reading('tok_a', '500', {decimals: 0, holder_count: null})), true);
  assert.deepEqual(one(tokens, 'tok_a').now, {at: clock, supply: '500', holders: null, rt: null, rq: null});
  // The count arrives: a later hand-over takes it.
  clock += 1000;
  tokens.seen(reading('tok_a', '500', {decimals: 0, holder_count: 12}));
  assert.deepEqual(one(tokens, 'tok_a').now, {at: clock, supply: '500', holders: 12, rt: null, rq: null});
  // Next visit, then a hand-over without a count: no holders line, the supply line still shows.
  clock += 2 * HOUR; tokens.openVisit();
  clock += MIN; tokens.seen(reading('tok_a', '600', {decimals: 0, holder_count: null}));
  clock += 2 * HOUR;
  const visit = tokens.openVisit();
  assert.deepEqual(changes(one(tokens, 'tok_a'), visit), {lead: 'visit', supply: '+100', holders: null, price: null});
});

test('the price in the pool: a change from the base, a new pool clears every price, and no pool means no price', () => {
  let clock = T0;
  const storage = memory(), tokens = createTokenWatchlist({storage, now: () => clock});
  const at = (rt, rq, pool = 'pool_a') => ({pool, quote: 'xrs_native', rt, rq});
  tokens.add(reading('tok_a', '1000', {decimals: 0, price: at('1000', '100000')}));
  tokens.openVisit();
  clock += HOUR; tokens.openVisit();
  // The price of 1 token goes from 100 to 124 (24% up): reserves 1000/100000 → 900/111600.
  clock += MIN; tokens.seen(reading('tok_a', '1000', {decimals: 0, price: at('900', '111600')}));
  let visit = tokens.openVisit();
  assert.deepEqual(changes(one(tokens, 'tok_a'), visit), {lead: 'visit', supply: null, holders: null,
    price: {direction: 'up', percent: 24n, less: false, more: false}});
  // Without a priceChange to ask, there is no price line, and nothing throws.
  assert.equal(tokenChanges(one(tokens, 'tok_a'), visit, {priceChange: null}), null);
  // The same price is no line.
  clock += 2 * HOUR; tokens.openVisit(); clock += MIN;
  tokens.seen(reading('tok_a', '1000', {decimals: 0, price: at('1800', '223200')}));
  assert.equal(changes(one(tokens, 'tok_a'), tokens.openVisit()), null);
  // The token's page priced it in another pool: every price of the entry is cleared, so no line compares two pools.
  clock += MIN; tokens.seen(reading('tok_a', '1000', {decimals: 0, price: at('10', '9999', 'pool_b')}));
  let item = one(tokens, 'tok_a');
  assert.deepEqual([item.pool, item.now.rt, item.shown.rt, item.base.rt], ['pool_b', '10', null, null]);
  assert.equal(changes(item, tokens.visit()), null);
  // While the entry has a pool, a reading the page could not price is not taken as `now`.
  clock += MIN; tokens.seen(reading('tok_a', '2000', {decimals: 0}));
  assert.equal(one(tokens, 'tok_a').now.supply, '1000');
  // The page found no pool at all: the pool and every price go; then supplies are taken without a price.
  clock += MIN; tokens.seen(reading('tok_a', '2000', {decimals: 0, price: {cleared: true}}));
  item = one(tokens, 'tok_a');
  assert.deepEqual([item.pool, item.quote, item.now.rt, item.now.supply], [null, null, null, '2000']);
  // A check's reserves count only from the pool the entry still names.
  clock += MIN; tokens.seen(reading('tok_a', '2000', {decimals: 0, price: at('10', '20', 'pool_c')}));
  assert.equal(tokens.checked('tok_a', {at: clock + 1, supply: '2000', holders: 3, rt: '1', rq: '2', pool: 'pool_d'}), true);
  assert.deepEqual([one(tokens, 'tok_a').now.rt, one(tokens, 'tok_a').now.rq], [null, null]);
  assert.equal(tokens.checked('tok_a', {at: clock + 2, supply: '2000', holders: 3, rt: '1', rq: '2', pool: 'pool_c'}), true);
  assert.deepEqual([one(tokens, 'tok_a').now.rt, one(tokens, 'tok_a').now.rq], ['1', '2']);
});

test('changes: which lead, and when a line is left out', () => {
  const base = figures(T0, {supply: '100', holders: 5, rt: '10', rq: '20'}), now = figures(T0 + 1, {supply: '150', holders: 3, rt: '10', rq: '22'});
  const item = {token_id: 't', decimals: 0, added: T0 - HOUR, pool: 'p', quote: 'xrs_native', base, shown: base, now};
  const visit = {started: T0, last: T0, previous: T0 - 30 * MIN};
  assert.deepEqual(changes(item, visit), {lead: 'visit', supply: '+50', holders: -2, price: {direction: 'up', percent: 10n, less: false, more: false}});
  // Watched after the last visit ended, or with no earlier visit: "Since you started watching it".
  assert.equal(changes({...item, added: T0 - 29 * MIN}, visit).lead, 'watching');
  assert.equal(changes({...item, added: T0 - 30 * MIN}, visit).lead, 'visit');
  assert.equal(changes(item, {...visit, previous: null}).lead, 'watching');
  assert.equal(changes(item, null).lead, 'watching');
  // Left out: no base, `now` not newer, unknown decimals (supply only), a figure missing, the same figure.
  assert.equal(changes({...item, base: null}, visit), null);
  assert.equal(changes({...item, now: {...now, at: T0}}, visit), null);
  assert.equal(changes({...item, decimals: null}, visit).supply, null);
  assert.deepEqual(changes({...item, now: {...now, supply: null, holders: null, rt: null, rq: null}}, visit), null);
  assert.equal(changes({...item, now: {...now, supply: '100'}}, visit).supply, null);
  assert.equal(changes({...item, now: {...now, holders: 5}}, visit).holders, null);
  // A change too small for whole percent still says so (less than 1%), and `none` says nothing.
  assert.deepEqual(changes({...item, now: {...now, supply: '100', holders: 5, rq: '20001', rt: '10000'}, base: {...base, rt: '10000', rq: '20000'}}, visit).price,
    {direction: 'up', percent: 0n, less: true, more: false});
  assert.equal(changes({...item, now: {...now, supply: '100', holders: 5, rq: '20'}}, visit), null);
  // Supply in raw units with a sign; the old helper still answers for a figure set or digit text.
  assert.equal(supplyChange({supply: '5', shown: {supply: '7'}}), '-2'); assert.equal(supplyChange({supply: '5', shown: '5'}), null);
  assert.equal(supplyChange({supply: '18446744073709551615', shown: '0'}), '+18446744073709551615'); assert.equal(supplyChange(null), null);
});

test('a check is kept only when newer than `now`, and two tabs keep the newer of what they read', () => {
  let clock = T0;
  const storage = memory(), tabA = createTokenWatchlist({storage, now: () => clock}), tabB = createTokenWatchlist({storage, now: () => clock});
  tabA.add(reading('tok_a', '1000', {decimals: 0})); tabA.add(reading('tok_b', '50', {decimals: 0}));
  tabA.openVisit();
  // Tab B checks tok_a at +2 min; tab A finishes an older check of it (+1 min) afterwards: B's stays.
  assert.equal(tabB.checked('tok_a', {at: T0 + 2 * MIN, supply: '1300', holders: 9, rt: null, rq: null, pool: null}), true);
  assert.equal(tabA.checked('tok_a', {at: T0 + MIN, supply: '1100', holders: 8, rt: null, rq: null, pool: null}), false);
  assert.equal(tabA.checked('tok_a', {at: T0 + 2 * MIN, supply: '1100', holders: 8, rt: null, rq: null, pool: null}), false, 'same moment: not newer');
  // Tab A checks tok_b; tab B's tok_a is not lost by A's write.
  assert.equal(tabA.checked('tok_b', {at: T0 + 3 * MIN, supply: '60', holders: 2, rt: null, rq: null, pool: null}), true);
  for (const tab of [tabA, tabB]) {
    assert.deepEqual([one(tab, 'tok_a').now.supply, one(tab, 'tok_a').shown.supply, one(tab, 'tok_b').now.supply], ['1300', '1300', '60']);
  }
  // A check moves the visit's last moment, and keeps the visit's base.
  assert.equal(tabA.visit().last, T0 + 3 * MIN); assert.equal(one(tabA, 'tok_a').base.supply, '1000');
  // Unknown tokens, no figures, a supply that is not a u64, a moment far ahead: nothing.
  assert.equal(tabA.checked('nope', {at: T0 + 4 * MIN, supply: '1'}), false);
  assert.equal(tabA.checked('tok_a', null), false);
  assert.equal(tabA.checked('tok_a', {at: T0 + 4 * MIN, supply: '-1'}), false);
  assert.equal(tabA.checked('tok_a', {at: T0 + 3 * 86_400_000, supply: '1'}), false);
});

test('storage that refuses writes: the store keeps its own copy, so checks and lines still show', () => {
  let clock = T0, refuse = false;
  const base = memory(), storage = {...base, setItem: (key, value) => { if (refuse) throw Object.assign(new Error('quota'), {name: 'QuotaExceededError'}); base.setItem(key, value); }};
  const tokens = createTokenWatchlist({storage, now: () => clock});
  tokens.add(reading('tok_a', '1000', {decimals: 0}));
  tokens.openVisit();
  refuse = true;
  // A Watch press that cannot be kept is not called watched.
  assert.equal(tokens.add(reading('tok_b', '1')), 'unavailable'); assert.equal(tokens.has('tok_b'), false);
  clock += MIN;
  assert.equal(tokens.checked('tok_a', {at: clock, supply: '1700', holders: 1, rt: null, rq: null, pool: null}), true);
  assert.deepEqual(changes(one(tokens, 'tok_a'), tokens.visit()), {lead: 'watching', supply: '+700', holders: -2, price: null});
  assert.equal(tokens.markShown(), false, 'markShown says the visit could not be stored');
  assert.deepEqual(changes(one(tokens, 'tok_a'), tokens.visit()), {lead: 'watching', supply: '+700', holders: -2, price: null});
  // A reload starts from what was stored.
  assert.equal(one(createTokenWatchlist({storage, now: () => clock}), 'tok_a').now.supply, '1000');
});

test('after a refused write, what another tab stored since is never overwritten by the store\'s own copy', () => {
  let clock = T0, refuse = false;
  const base = memory(), storage = {...base, setItem: (key, value) => { if (refuse) throw Object.assign(new Error('quota'), {name: 'QuotaExceededError'}); base.setItem(key, value); }};
  const tab1 = createTokenWatchlist({storage, now: () => clock}), tab2 = createTokenWatchlist({storage, now: () => clock});
  tab1.add(reading('tok_a', '1000', {decimals: 0}));
  // One write of tab 1 is refused: it keeps its own copy, with the newer supply.
  refuse = true; clock += MIN;
  assert.equal(tab1.seen(reading('tok_a', '1200', {decimals: 0})), true);
  assert.equal(one(tab1, 'tok_a').now.supply, '1200');
  // While nothing else was stored, the copy is what tab 1 shows.
  assert.deepEqual(tab1.list().map(item => [item.token_id, item.now.supply]), [['tok_a', '1200']]);
  // Storage recovers and tab 2 watches tok_x.
  refuse = false; clock += MIN;
  assert.equal(tab2.add(reading('tok_x', '7')), 'added');
  assert.deepEqual(tab1.list().map(item => [item.token_id, item.now.supply]), [['tok_x', '7'], ['tok_a', '1200']], 'tab 1 sees tok_x, and keeps its newer figure');
  // Tab 1 opens tok_a's page again: its write keeps tok_x.
  clock += MIN;
  assert.equal(tab1.seen(reading('tok_a', '1300', {decimals: 0})), true);
  assert.deepEqual(readTokenRecord(base.data.get(MAIN), clock).items.map(item => [item.token_id, item.now.supply]), [['tok_x', '7'], ['tok_a', '1300']]);
  // A token tab 2 removed meanwhile is not brought back by tab 1's copy.
  refuse = true; clock += MIN;
  tab1.seen(reading('tok_a', '1400', {decimals: 0}));
  refuse = false;
  assert.equal(tab2.remove('tok_x'), true); assert.equal(tab2.remove('tok_a'), true);
  assert.deepEqual(tab1.list(), []);
  clock += MIN; tab1.openVisit();
  assert.deepEqual(readTokenRecord(base.data.get(MAIN), clock).items, []);
});

test('the token list survives a reload, makes no request, and storage that fails still answers', () => {
  const storage = memory(), fetches = [], saved = globalThis.fetch;
  globalThis.fetch = (...args) => { fetches.push(args); throw new Error('no network here'); };
  try {
    createTokenWatchlist({storage, now: () => T0}).add(reading('lp_mvmnt_764612', '1000'));
    const again = createTokenWatchlist({storage, now: () => T0 + 1});
    assert.deepEqual(again.list().map(item => [item.token_id, item.supply]), [['lp_mvmnt_764612', '1000']]);
    again.seen(reading('lp_mvmnt_764612', '900')); again.markShown(); again.remove('none');
  } finally { globalThis.fetch = saved; }
  assert.deepEqual(fetches, []);
  const throwing = {getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); }};
  for (const store of [null, {}, throwing]) {
    const tokens = createTokenWatchlist({storage: store, now: () => T0});
    assert.equal(tokens.available(), false); assert.equal(tokens.add(reading('x', '1')), 'unavailable');
    assert.equal(tokens.seen(reading('x', '1')), false); assert.deepEqual(tokens.list(), []); assert.equal(typeof tokens.markShown(), 'boolean');
    assert.equal(tokens.openVisit(), null); assert.equal(tokens.visit(), null); assert.equal(tokens.checked('x', {at: T0, supply: '1'}), false);
    assert.equal(recordTokenSeen({storage: store}, reading('x', '1')), false);
  }
});

test('what is kept of a reading: cut chain text, whole figures only, a price only when whole', () => {
  const kept = tokenReading({token_id: 'a_1', symbol: '  ' + 'S'.repeat(30) + '\u0000', name: 'line\nbreak', decimals: 19, current_supply: 12.5, holder_count: -1});
  assert.deepEqual(kept, {token_id: 'a_1', symbol: 'S'.repeat(20), name: 'linebreak', decimals: null, supply: null, holders: null, stale: false, price: null});
  assert.deepEqual(tokenReading({token_id: 'a_2', supply: '18446744073709551616', holders: 4, decimals: 0, stale: true,
    price: {pool: 'p_1', quote: 'xeris_usdc', rt: '1', rq: '2'}}),
  {token_id: 'a_2', symbol: null, name: null, decimals: 0, supply: null, holders: 4, stale: true, price: {pool: 'p_1', quote: 'xeris_usdc', rt: '1', rq: '2'}});
  for (const price of [{pool: 'p', quote: 'xeris_usdc', rt: '0', rq: '2'}, {pool: 'p', quote: 'wxrs', rt: '1', rq: '2'}, {pool: 'p q', quote: 'xrs_native', rt: '1', rq: '2'}, 'x'])
    assert.equal(tokenReading({token_id: 'a', price}).price, null);
  assert.deepEqual(tokenReading({token_id: 'a', price: {cleared: true}}).price, {cleared: true});
  assert.equal(tokenReading({token_id: ''}), null);
});

// The watchlist store: one versioned record per network in the browser's storage, read and checked
// in full every time, dropped whole when anything in it is off, and never a throw, whatever the
// storage does.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWatchlist, readRecord, isWalletAddress, watchKey, WATCH_LIMIT, WATCH_RECORD_LIMIT,
  createTokenWatchlist, readTokenRecord, tokenReading, supplyChange, recordTokenSeen, tokenWatchKey, TOKEN_WATCH_LIMIT, TOKEN_RECORD_LIMIT} from '../src/watchlist.mjs';

const A = '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj', B = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL', C = '86TZWQYSiRkccYEAWfU2zbTvwcDouRFFWJ4TLkuYmkB1';
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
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

/* ---- Tokens you follow --------------------------------------------------------------- */

// What a token's page reads, shaped like the node's token row (synthetic figures).
const reading = (id, supply, extra = {}) => ({token_id: id, symbol: 'MVMNT', name: 'Movement test', decimals: 9, current_supply: supply, holder_count: 3, ...extra});
const tokenRecordText = items => JSON.stringify({version: 1, items});
const entry = (id, extra = {}) => ({token_id: id, symbol: 'T', name: null, decimals: 0, supply: '10', holders: 1, seen: T0, shown: '10', added: T0, ...extra});

test('tokens are followed in a list of their own, per network, newest first, beside the wallets', () => {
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
  // Its own key; the wallets are untouched, and Testnet keeps its own tokens.
  assert.equal(tokenWatchKey('mainnet'), 'xeris:explorer:tokenwatch:v1:mainnet');
  assert.equal(storage.data.has('xeris:explorer:tokenwatch:v1:mainnet'), true);
  assert.deepEqual(wallets.list().map(item => item.address), [A]);
  assert.deepEqual(createTokenWatchlist({storage, network: 'testnet', now: () => clock}).list(), []);
  // What was read when Watch was pressed is kept, and its supply is what the reader has seen.
  assert.deepEqual({...tokens.list()[0]}, {token_id: 'xeris_usdc', symbol: 'xUSDC', name: 'Movement test', decimals: 6, supply: '35101886', holders: 3,
    seen: T0 + 1000, shown: '35101886', added: T0 + 1000});
  assert.equal(tokens.remove('xeris_usdc'), true); assert.deepEqual(tokens.list().map(item => item.token_id), ['lp_mvmnt_764612']);
  assert.deepEqual(heard, [1, 2, 1]);
  tokens.remove('lp_mvmnt_764612'); assert.equal(storage.data.has(tokenWatchKey('mainnet')), false);
});

test('a hundred tokens at most, and a full list of the longest entries still fits the record limit', () => {
  let clock = T0;
  const tokens = createTokenWatchlist({storage: memory(), now: () => clock++});
  const long = index => ('t' + index + '_').padEnd(128, 'x');
  for (let index = 0; index < TOKEN_WATCH_LIMIT; index++)
    assert.equal(tokens.add(reading(long(index), '18446744073709551615', {symbol: 'S'.repeat(20), name: 'N'.repeat(64)})), 'added');
  assert.equal(tokens.add(reading('one_more', '1')), 'full'); assert.equal(tokens.list().length, TOKEN_WATCH_LIMIT);
  assert.ok(tokenRecordText(tokens.list()).length < TOKEN_RECORD_LIMIT);
  tokens.remove(long(0)); assert.equal(tokens.add(reading('one_more', '1')), 'added');
});

test('the token page hands over what it read; only a followed token is written, and a figure not read keeps the one before', () => {
  let clock = T0;
  const storage = memory(), tokens = createTokenWatchlist({storage, now: () => clock});
  tokens.add(reading('lp_mvmnt_764612', '1000', {decimals: 0}));
  const writes = () => storage.log.filter(([kind]) => kind === 'set').length, before = writes();
  // Another token's page: nothing is written at all.
  assert.equal(recordTokenSeen({storage, now: () => clock}, reading('other_token', '5')), false);
  assert.equal(writes(), before);
  // A burn of 500 seen on a later visit: the newest supply is kept, and so is the one the reader saw.
  clock += 60_000;
  assert.equal(recordTokenSeen({storage, now: () => clock}, {token_id: 'lp_mvmnt_764612', current_supply: '500'}), true);
  const [item] = tokens.list();
  assert.equal(item.supply, '500'); assert.equal(item.shown, '1000'); assert.equal(item.seen, T0 + 60_000);
  assert.equal(item.symbol, 'MVMNT', 'a symbol not read this time keeps the one before'); assert.equal(item.holders, 3);
  assert.equal(supplyChange(item), '-500');
  // The watchlist is visited: from then on the change is measured from 500.
  assert.equal(tokens.markShown(), true); assert.equal(supplyChange(tokens.list()[0]), null);
  recordTokenSeen({storage, now: () => clock}, reading('lp_mvmnt_764612', '1500', {decimals: 0}));
  assert.equal(supplyChange(tokens.list()[0]), '+1000');
  // Testnet's page writes to Testnet's list only.
  assert.equal(recordTokenSeen({storage, network: 'testnet', now: () => clock}, reading('lp_mvmnt_764612', '1')), false);
  assert.equal(tokens.list()[0].supply, '1500');
});

test('a supply that was never read says nothing, and the first one read becomes the one seen', () => {
  const tokens = createTokenWatchlist({storage: memory(), now: () => T0});
  tokens.add({token_id: 'quiet_token'});
  assert.equal(tokens.list()[0].supply, null); assert.equal(supplyChange(tokens.list()[0]), null);
  tokens.seen({token_id: 'quiet_token', current_supply: '77'});
  assert.equal(tokens.list()[0].shown, '77'); assert.equal(supplyChange(tokens.list()[0]), null);
  assert.equal(supplyChange({supply: '5', shown: 'x'}), null); assert.equal(supplyChange(null), null);
  assert.equal(supplyChange({supply: '18446744073709551615', shown: '0'}), '+18446744073709551615');
});

test('what is kept of a reading: cut chain text, whole figures only', () => {
  const kept = tokenReading({token_id: 'a_1', symbol: '  ' + 'S'.repeat(30) + '\u0000', name: 'line\nbreak', decimals: 19, current_supply: 12.5, holder_count: -1});
  assert.deepEqual(kept, {token_id: 'a_1', symbol: 'S'.repeat(20), name: 'linebreak', decimals: null, supply: null, holders: null});
  assert.deepEqual(tokenReading({token_id: 'a_2', supply: '18446744073709551616', holders: 4, decimals: 0}),
    {token_id: 'a_2', symbol: null, name: null, decimals: 0, supply: null, holders: 4});
  assert.equal(tokenReading({token_id: ''}), null);
});

test('a token record that is off in any way is dropped whole, never repaired', () => {
  const good = entry('good_one');
  const broken = ['nope', JSON.stringify({version: 1, items: [good], extra: 1}), tokenRecordText([good, good]), tokenRecordText([{...good, token_id: 'bad id'}]),
    tokenRecordText([{...good, supply: '-1'}]), tokenRecordText([{...good, supply: 10}]), tokenRecordText([{...good, shown: '01'}]),
    tokenRecordText([{...good, decimals: 19}]), tokenRecordText([{...good, holders: 1.5}]), tokenRecordText([{...good, symbol: 'S'.repeat(21)}]),
    tokenRecordText([{...good, symbol: ''}]), tokenRecordText([{...good, name: 'a\u0007b'}]), tokenRecordText([{...good, added: T0 + 3 * 86_400_000}]),
    tokenRecordText([{...good, seen: null}]), tokenRecordText([{...good, note: 'x'}]),
    tokenRecordText(Array.from({length: TOKEN_WATCH_LIMIT + 1}, (_, index) => entry('t' + index))), tokenRecordText([good]) + ' '.repeat(TOKEN_RECORD_LIMIT)];
  for (const text of broken) {
    assert.equal(readTokenRecord(text, T0), null, text.slice(0, 80));
    const storage = memory({[tokenWatchKey('mainnet')]: text});
    assert.deepEqual(createTokenWatchlist({storage, now: () => T0}).list(), []);
    assert.equal(storage.data.has(tokenWatchKey('mainnet')), false);
  }
  assert.deepEqual(readTokenRecord(tokenRecordText([entry('a', {added: T0 - 5}), entry('b')]), T0).map(item => item.token_id), ['b', 'a']);
});

test('the token list survives a reload, makes no request, and storage that fails still answers', () => {
  const storage = memory(), fetches = [], saved = globalThis.fetch;
  globalThis.fetch = (...args) => { fetches.push(args); throw new Error('no network here'); };
  try {
    createTokenWatchlist({storage, now: () => T0}).add(reading('lp_mvmnt_764612', '1000'));
    // A new page load: a new store over the same storage.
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
    assert.equal(recordTokenSeen({storage: store}, reading('x', '1')), false);
  }
});

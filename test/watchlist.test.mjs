// The watchlist store: one versioned record per network in the browser's storage, read and checked
// in full every time, dropped whole when anything in it is off, and never a throw, whatever the
// storage does.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWatchlist, readRecord, isWalletAddress, watchKey, WATCH_LIMIT, WATCH_RECORD_LIMIT} from '../src/watchlist.mjs';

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

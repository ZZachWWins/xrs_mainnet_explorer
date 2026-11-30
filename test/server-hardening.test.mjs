// Synthetic data only: no network and no real waits. Covers the bounded browser
// history cache, the linear archive JSON reader and the development preview cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import {parsePublicJSON} from '../src/network.mjs';
import {createHistoryClient, parseArchiveJSON} from '../src/history-client.mjs';
import {createPreviewCache} from '../preview.mjs';

const CHAIN = 'xeris-mainnet-v4', NOW = 1_800_000_000_000, PREFIX = 'xeris:explorer:history:v1:', INDEX = 'xeris:explorer:history-index:v1';
const tip = {slot: 5000, hash: 'b'.repeat(64)};
const coverage = {chain_id: CHAIN, indexed_from: 1, tip, counts: {blocks: 5000, transactions: 1}, gaps: [], block_shard_size: 1000, list_page_size: 100};
const block = (slot, padding = '') => ({slot, hash: 'c'.repeat(64), proposer: padding || 'p', transaction_count: 0, transactions: []});
const reply = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {status,
  headers: {'content-type': 'application/json', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': CHAIN, ...headers}});
// Answers every record path with a block of the requested slot, padded to `size` characters.
const archive = (size = 0) => async path => {
  const slot = Number(/\/block\/(\d+)/.exec(path)?.[1] || 1);
  if (path.startsWith('/.netlify/functions/history/blocks')) return reply({generation: 'a'.repeat(64), coverage, data: [block(1)], cursor: 'next', snapshot_tip: tip});
  return reply({generation: 'a'.repeat(64), coverage, data: block(slot, 'p'.repeat(size))});
};
function storage({quota = Infinity, initial = {}} = {}) {
  const values = new Map(Object.entries(initial)); let refused = 0;
  const used = () => [...values].reduce((sum, [k, v]) => sum + k.length + v.length, 0);
  return {values, get refused() { return refused; }, used,
    get length() { return values.size; }, key: i => [...values.keys()][i] ?? null,
    getItem: k => values.get(k) ?? null, removeItem: k => { values.delete(k); },
    setItem(k, v) { const before = values.get(k); values.set(k, String(v)); if (used() > quota) { before === undefined ? values.delete(k) : values.set(k, before); refused++; throw new DOMException('full', 'QuotaExceededError'); } }};
}
const historyKeys = store => [...store.values.keys()].filter(k => k.startsWith(PREFIX));

test('archive JSON keeps unsafe integers exactly, refuses nonfinite numbers and matches the shared reader', () => {
  const samples = ['{"a":18446744073709551615,"b":"18446744073709551615","c":[1.5e10,-9007199254740993,0]}', '[1e400]', '[-1E999]', '[1e-500]',
    '{"s":"a\\"9007199254740993\\\\"}', '[123456789012345678901234567890.5]', '"x', '[1,]', '', '{"k":1}', '[9007199254740991,9007199254740992]'];
  for (const text of samples) {
    let expected, error = null;
    try { expected = parsePublicJSON(text); } catch (e) { error = e; }
    if (error) assert.throws(() => parseArchiveJSON(text), text); else assert.deepEqual(parseArchiveJSON(text), expected, text);
  }
  assert.equal(parseArchiveJSON('{"v":18446744073709551615}').v, '18446744073709551615');
  assert.throws(() => parseArchiveJSON('x'.repeat(4_194_305)));
});

test('archive JSON reads a maximum-size body of strings without rebuilding it character by character', () => {
  const text = '[' + Array.from({length: 30_000}, (_, i) => JSON.stringify(String(i).padEnd(130, 'x'))).join(',') + ']';
  const started = performance.now();
  assert.equal(parseArchiveJSON(text).length, 30_000);
  assert.ok(performance.now() - started < 150, 'linear read');
});

test('block lookups made only for a timestamp and pages under a cursor are not kept in storage', async () => {
  const store = storage(), client = createHistoryClient('mainnet', {cacheStorage: store, now: () => NOW, fetchImpl: archive()});
  for (let slot = 1; slot <= 30; slot++) await client.record('block', slot);
  assert.deepEqual(historyKeys(store), []);
  await client.record('block', '7');
  await client.page('blocks'); await client.page('blocks', 'next');
  assert.deepEqual(historyKeys(store).map(k => decodeURIComponent(k.slice(PREFIX.length))).sort(), ['/block/7', '/blocks']);
});

test('the history cache is bounded, evicts its oldest entries first and leaves room for other stores', async () => {
  const store = storage({quota: 1_400_000}), client = createHistoryClient('mainnet', {cacheStorage: store, now: () => NOW, fetchImpl: archive(60_000)});
  for (let slot = 1; slot <= 60; slot++) await client.record('block', String(slot));
  const kept = historyKeys(store);
  assert.ok(kept.length <= 40);
  assert.ok(kept.reduce((sum, k) => sum + store.values.get(k).length, 0) <= 1_000_000);
  // The newest are kept, the oldest went first.
  assert.ok(kept.includes(PREFIX + encodeURIComponent('/block/60'))); assert.ok(!kept.includes(PREFIX + encodeURIComponent('/block/1')));
  // A preference still saves after all that browsing.
  store.setItem('xeris:explorer:language', 'es'); store.setItem('xeris:explorer:rates:v1', 'r'.repeat(60_000));
  // The index names exactly the entries present.
  assert.deepEqual(JSON.parse(store.getItem(INDEX)).map(([k]) => k).sort(), [...kept].sort());
});

test('a full origin quota makes the cache give up older entries instead of failing, and never throws', async () => {
  const store = storage({quota: 200_000}), client = createHistoryClient('mainnet', {cacheStorage: store, now: () => NOW, fetchImpl: archive(60_000)});
  store.setItem('other:store', 'o'.repeat(60_000));
  for (let slot = 1; slot <= 6; slot++) assert.equal((await client.record('block', String(slot))).data.slot, slot);
  assert.ok(store.values.has(PREFIX + encodeURIComponent('/block/6')));
  assert.equal(store.getItem('other:store').length, 60_000);
  assert.ok(store.used() <= 200_000);
  // Nothing fits at all: the answer is still returned.
  const tiny = storage({quota: 100}), small = createHistoryClient('mainnet', {cacheStorage: tiny, now: () => NOW, fetchImpl: archive(1000)});
  assert.equal((await small.record('block', '9')).data.slot, 9); assert.deepEqual(historyKeys(tiny), []);
});

test('entries written before the cache had an index are cleared once, since they could never be evicted', async () => {
  const store = storage({initial: {[PREFIX + 'old-a']: 'x'.repeat(1000), [PREFIX + 'old-b']: 'y', 'xeris:explorer:theme': 'dark'}});
  const client = createHistoryClient('mainnet', {cacheStorage: store, now: () => NOW, fetchImpl: archive()});
  await client.record('block', '3');
  assert.deepEqual(historyKeys(store), [PREFIX + encodeURIComponent('/block/3')]);
  assert.equal(store.getItem('xeris:explorer:theme'), 'dark');
});

test('the browser obeys at most one minute of Retry-After from the archive', async () => {
  let clock = NOW, reads = 0;
  const client = createHistoryClient('mainnet', {cacheStorage: null, now: () => clock,
    fetchImpl: async () => { reads++; return reply({error: {code: 'archive_unavailable'}}, 503, {'retry-after': '86400'}); }});
  await assert.rejects(client.record('block', '5'), {code: 'UNAVAILABLE', retryAfterMs: 60_000});
  clock += 59_999; await assert.rejects(client.record('block', '5')); assert.equal(reads, 1);
  clock += 1; await assert.rejects(client.record('block', '5')); assert.equal(reads, 2);
});

test('the preview cache never holds the identity checkpoint, labels hits with their read time and stays bounded', async () => {
  let clock = 1000, reads = 0;
  const answer = (size = 10) => async () => { reads++; return {status: 200, headers: {'content-type': 'application/json'}, body: Buffer.alloc(size)}; };
  const upstream = createPreviewCache({seconds: 60, clock: () => clock, maxEntries: 3, maxBytes: 4000});
  for (let i = 0; i < 3; i++) await upstream('live:/networks/mainnet/identity/checkpoint', answer());
  assert.equal(reads, 3);
  const first = await upstream('live:/networks/mainnet/v2/stats', answer());
  assert.equal(first.headers['x-xeris-observed-at'], undefined);
  clock = 31_000;
  const hit = await upstream('live:/networks/mainnet/v2/stats', answer());
  assert.equal(reads, 4); assert.equal(hit.headers['x-xeris-observed-at'], '1000'); assert.equal(hit.headers['content-type'], 'application/json');
  assert.equal(hit.headers.age, '30', 'the age in whole seconds, as a CDN sends it');
  assert.equal(first.headers.age, undefined);
  // Expired: read again.
  clock = 62_000; await upstream('live:/networks/mainnet/v2/stats', answer()); assert.equal(reads, 5);
  // Oldest first past the entry bound; a body over a quarter of the byte bound is not kept.
  for (const key of ['a', 'b', 'c']) await upstream(key, answer());
  await upstream('live:/networks/mainnet/v2/stats', answer()); assert.equal(reads, 9);
  await upstream('c', answer()); assert.equal(reads, 9);
  await upstream('big', answer(1001)); await upstream('big', answer(1001)); assert.equal(reads, 11);
  // Past the byte bound the oldest go too.
  const sized = createPreviewCache({seconds: 60, clock: () => clock, maxEntries: 100, maxBytes: 4000});
  for (const key of ['d', 'e', 'f', 'g', 'h']) await sized(key, answer(1000));
  await sized('e', answer(1000)); await sized('h', answer(1000)); assert.equal(reads, 16);
  await sized('d', answer(1000)); assert.equal(reads, 17);
  // Off: every read goes through.
  const off = createPreviewCache({seconds: 0}); await off('x', answer()); await off('x', answer()); assert.equal(reads, 19);
});

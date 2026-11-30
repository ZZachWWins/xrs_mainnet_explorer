import test from 'node:test';
import assert from 'node:assert/strict';
import {createExplorerAPI} from '../src/explorer-api.mjs';
import {NETWORKS} from '../src/network.mjs';

const PREFIX = 'xeris:explorer:verified:v1:mainnet:', INDEX = 'xeris:explorer:verified-index:v1:mainnet';
const DAY = 86_400_000;
// A browser storage that can list its keys and, given a quota, refuses a write past it.
function storage(quota = Infinity) {
  const values = new Map();
  const used = () => [...values].reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  return {values,
    get length() { return values.size; },
    key: n => [...values.keys()][n] ?? null,
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => {
      const before = values.get(key);
      values.set(key, String(value));
      if (used() > quota) { if (before === undefined) values.delete(key); else values.set(key, before); throw new Error('QuotaExceededError'); }
    },
    removeItem: key => { values.delete(key); }};
}
const verifiedKeys = store => [...store.values.keys()].filter(key => key.startsWith(PREFIX));
const pageKey = page => PREFIX + encodeURIComponent(`/v2/transactions?page=${page}&page_size=20`);
function explorer(cacheStorage, {clock = {now: 1_800_000_000_000}, failing = new Set(), size = 10} = {}) {
  const headers = {'X-Xeris-Network': 'mainnet', 'X-Xeris-Chain-Id': NETWORKS.mainnet.chainId};
  const api = createExplorerAPI('mainnet', {cacheStorage, now: () => clock.now, fetchImpl: async path => {
    if (path.endsWith('/identity/checkpoint')) return new Response(JSON.stringify({success: true, data: {slot: 27201, hash: NETWORKS.mainnet.checkpointHash}}), {headers});
    if ([...failing].some(part => path.includes(part))) return new Response('busy', {status: 503, headers});
    return new Response(JSON.stringify({success: true, data: ['x'.repeat(size)]}), {headers});
  }});
  return {api, clock};
}

test('kept copies are bounded by count, oldest first, and the index lists exactly what is kept', async () => {
  const store = storage(), {api, clock} = explorer(store);
  for (let page = 1; page <= 260; page++) { clock.now += 1000; await api.transactions(page); }
  const kept = verifiedKeys(store);
  assert.equal(kept.length, 200);
  assert.ok(kept.includes(pageKey(260)) && kept.includes(pageKey(61)));
  assert.ok(!kept.includes(pageKey(60)) && !kept.includes(pageKey(1)));
  assert.deepEqual(JSON.parse(store.getItem(INDEX)).map(entry => entry[0]).sort(), kept.sort());
});

test('kept copies are bounded by size and by age', async () => {
  const store = storage(), {api, clock} = explorer(store, {size: 300_000});
  for (let page = 1; page <= 5; page++) { clock.now += 1000; await api.transactions(page); }
  const kept = verifiedKeys(store);
  assert.deepEqual(kept.sort(), [pageKey(3), pageKey(4), pageKey(5)].sort());
  assert.ok(kept.reduce((sum, key) => sum + store.getItem(key).length, 0) <= 1_000_000);
  // A month on, the next write lets every copy older than 30 days go.
  clock.now += 31 * DAY;
  await api.transactions(6);
  assert.deepEqual(verifiedKeys(store), [pageKey(6)]);
});

test('a copy standing in for a failed read right now is never the one evicted', async () => {
  const store = storage(), failing = new Set(), {api, clock} = explorer(store, {failing});
  await api.transactions(1);
  failing.add('page=1&');
  clock.now += 1000;
  // The node is busy: the kept copy is served in its place.
  assert.deepEqual((await api.transactions(1)).data, ['x'.repeat(10)]);
  for (let page = 2; page <= 260; page++) { clock.now += 1000; await api.transactions(page); }
  clock.now += 31 * DAY; await api.transactions(261);
  assert.ok(verifiedKeys(store).includes(pageKey(1)));
  // Once the read is live again, that copy is as evictable as any other.
  failing.clear(); await api.transactions(1);
  clock.now += 31 * DAY; await api.transactions(262);
  assert.deepEqual(verifiedKeys(store), [pageKey(262)]);
});

test('a full storage quota gives up the oldest kept copies, never another store\'s keys', async () => {
  const store = storage(40_000);
  store.setItem('xeris:explorer:language', 'de');
  store.setItem('xeris:explorer:history:v1:%2Fcoverage', 'y'.repeat(10_000));
  const {api, clock} = explorer(store, {size: 5000});
  for (let page = 1; page <= 12; page++) { clock.now += 1000; await api.transactions(page); }
  assert.equal(store.getItem('xeris:explorer:language'), 'de');
  assert.equal(store.getItem('xeris:explorer:history:v1:%2Fcoverage').length, 10_000);
  const kept = verifiedKeys(store);
  assert.ok(kept.includes(pageKey(12)), 'the newest copy is written');
  assert.ok(!kept.includes(pageKey(1)), 'the oldest gave way');
  assert.deepEqual(JSON.parse(store.getItem(INDEX)).map(entry => entry[0]).sort(), kept.sort());
});

test('copies kept before the index existed are taken in and evicted oldest first; other networks are left alone', async () => {
  const store = storage(), start = 1_800_000_000_000;
  for (let n = 0; n < 300; n++) {
    const path = `/v2/account/old${n}`;
    store.setItem(PREFIX + encodeURIComponent(path), JSON.stringify({version: 1, network: 'mainnet', path, observedAtMs: start - DAY + n, value: {data: {}}}));
  }
  store.setItem('xeris:explorer:verified:v1:testnet:%2Fv2%2Fstats', '{}');
  const {api} = explorer(store, {clock: {now: start}});
  await api.transactions(1);
  const kept = verifiedKeys(store);
  assert.equal(kept.length, 200);
  assert.ok(kept.includes(pageKey(1)) && kept.includes(PREFIX + encodeURIComponent('/v2/account/old299')));
  assert.ok(!kept.includes(PREFIX + encodeURIComponent('/v2/account/old100')));
  assert.equal(store.getItem('xeris:explorer:verified:v1:testnet:%2Fv2%2Fstats'), '{}');
});

test('a removed copy leaves the index, and a storage that cannot list keys still keeps copies', async () => {
  const store = storage(), {api} = explorer(store);
  const blocks = PREFIX + encodeURIComponent('/v2/blocks?page=1&page_size=100');
  store.setItem(blocks, JSON.stringify({version: 1, network: 'mainnet', path: '/v2/blocks?page=1&page_size=100', observedAtMs: 1_799_999_999_000, value: {data: []}}));
  await api.transactions(1);
  assert.ok(JSON.parse(store.getItem(INDEX)).some(entry => entry[0] === blocks));
  // The network page's block pages are never kept: the old copy and its entry go.
  await api.recentBlocks(1, 100);
  assert.equal(store.getItem(blocks), null);
  assert.ok(!JSON.parse(store.getItem(INDEX)).some(entry => entry[0] === blocks));
  const plain = new Map(), simple = {getItem: key => plain.get(key) ?? null, setItem: (key, value) => plain.set(key, value), removeItem: key => plain.delete(key)};
  await explorer(simple).api.transactions(1);
  assert.ok(plain.has(pageKey(1)));
  // An unreadable index is rebuilt, not trusted.
  store.setItem(INDEX, 'not json');
  await explorer(store).api.transactions(2);
  assert.deepEqual(JSON.parse(store.getItem(INDEX)).map(entry => entry[0]).sort(), verifiedKeys(store).sort());
});

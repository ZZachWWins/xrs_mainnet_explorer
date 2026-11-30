// Synthetic data only: no network and no real timers.
// Covers the short shared answers Netlify's CDN may give for the hottest node reads:
// which answers carry the CDN's instructions and for how long, the time each answer was
// read, the switch that turns sharing off, and how the browser uses that time.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {NETWORKS} from '../src/network.mjs';
import {routeRequest, proxyResponse, sharedSeconds, edgeCacheOn, SHARED_SUPPLY_LEFT_MS} from '../src/proxy.mjs';
import {createExplorerAPI, answerObservedAt, MAX_ANSWER_AGE_MS} from '../src/explorer-api.mjs';
import {createTelemetry} from '../src/telemetry.mjs';

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const json = (value, init = {}) => new Response(JSON.stringify(value), {...init, headers: {'Content-Type': 'application/json', ...init.headers}});
const supply = (leftMs = 20_000) => ({schema_version: '2', chain_id: 'xeris-mainnet-v4', status: 'ready',
  observed_at_ms: String(NOW), expires_at_ms: String(NOW + leftMs)});
// The node's answer for an address; the market feed is a fresh one unless the test says otherwise.
const node = (feed = supply()) => async url => json(url.endsWith('/market/supply') ? feed : {success: true, data: []});
const ask = (path, {fetchImpl = node(), edgeCache = true, init} = {}) =>
  proxyResponse(new Request('https://explorer.example' + path, init), {fetchImpl, now: () => NOW, edgeCache, timeoutMs: 1000});
function browserHeaders(response) {
  assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0', 'the browser is always told not to keep it');
}
function shared(response, seconds, network) {
  assert.equal(response.status, 200);
  browserHeaders(response);
  assert.equal(response.headers.get('netlify-cdn-cache-control'), `public, s-maxage=${seconds}`);
  assert.equal(response.headers.get('netlify-vary'), 'query');
  assert.equal(response.headers.get('x-xeris-network'), network);
  assert.equal(response.headers.get('x-xeris-observed-at'), String(NOW));
}
function notShared(response) {
  browserHeaders(response);
  assert.equal(response.headers.get('netlify-cdn-cache-control'), null);
  assert.equal(response.headers.get('netlify-vary'), null);
}

const SHARED = [
  ['/v2/stats', 2], ['/v2/blocks?page=1&page_size=10', 2], ['/v2/blocks?page=1&page_size=100', 2], ['/v2/blocks?page=1', 2],
  ['/v2/transactions?page=1&page_size=5', 2], ['/market/supply', 2], ['/v2/validators', 10], ['/v2/pools?limit=100', 10],
  ['/v2/pools', 10], ['/v2/tokens?limit=100', 30], ['/v2/contracts?limit=100', 30], ['/v2/contracts', 30],
];

test('each hot read is shared for its own time, keyed by its query, while the browser header stays no-store', async () => {
  for (const [path, seconds] of SHARED) {
    shared(await ask('/networks/mainnet' + path), seconds, 'mainnet');
    // The direct function address is the same read under another name.
    shared(await ask('/.netlify/functions/explorer/mainnet' + path), seconds, 'mainnet');
    assert.equal(sharedSeconds('/networks/mainnet' + path), seconds, path);
  }
  // Testnet has no market feed; its token list is read through the local projection and shared the same way.
  for (const [path, seconds] of SHARED.filter(([path]) => !path.startsWith('/market/')))
    shared(await ask('/networks/testnet' + path), seconds, 'testnet');
});

test('detail lookups, later pages, other queries and every other route are never shared', async () => {
  const paths = [
    '/networks/mainnet/v2/blocks', '/networks/mainnet/v2/blocks?page=2&page_size=100', '/networks/mainnet/v2/blocks?page_size=10',
    '/networks/mainnet/v2/blocks?page=10&page_size=90', '/networks/mainnet/v2/transactions?page=2&page_size=20',
    '/networks/mainnet/v2/transactions', '/networks/mainnet/v2/pools?limit=100&after=pool_a', '/networks/mainnet/v2/tokens?limit=100&after=xeris_usdc',
    '/networks/mainnet/v2/contracts?limit=100&after=c1', '/networks/mainnet/v2/stats?page=1', '/networks/mainnet/v2/validators?limit=100',
    '/networks/mainnet/market/supply?limit=1', '/networks/mainnet/v2/tx/abc', '/networks/mainnet/v2/account/abc',
    '/networks/mainnet/v2/account/abc/transactions?page=1&page_size=20', '/networks/mainnet/v2/block/slot/5', '/networks/mainnet/v2/search?q=abc',
    '/networks/mainnet/v2/token/xrs_native/holders?limit=100', '/networks/mainnet/v2/contract/abc',
    '/networks/mainnet/v2/contract/abc/quote?input_token=a&amount=5', '/networks/mainnet/contract/abc', '/networks/mainnet/balances',
    '/networks/mainnet/history/accounts', '/networks/testnet/v2/tokens?token_id=xeris_usdc', '/networks/testnet/v2/block/slot/27201',
  ];
  for (const path of paths) {
    const response = await ask(path);
    assert.equal(response.status, 200, path);
    notShared(response);
    assert.equal(response.headers.get('x-xeris-observed-at'), String(NOW), 'every good answer says when the node was read');
    assert.equal(sharedSeconds(path), 0, path);
  }
  // The pinned identity answer is checked in the function and never shared.
  const checkpoint = await ask('/networks/mainnet/identity/checkpoint', {fetchImpl: async () => json(
    {coverage: {chain_id: NETWORKS.mainnet.chainId}, data: {slot: NETWORKS.mainnet.checkpointSlot, hash: NETWORKS.mainnet.checkpointHash}},
    {headers: {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId}})});
  assert.equal(checkpoint.status, 200); notShared(checkpoint);
  // Read-only RPC is a POST and never shared.
  const rpc = await ask('/networks/mainnet/rpc', {fetchImpl: async () => json({jsonrpc: '2.0', id: 1, result: 5}),
    init: {method: 'POST', body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'getSlot', params: []})}});
  assert.equal(rpc.status, 200); notShared(rpc);
  for (const method of ['POST', 'HEAD', 'PUT']) assert.equal(sharedSeconds('/networks/mainnet/v2/stats', method), 0);
  for (const bad of ['/networks/other/v2/stats', '/v2/stats', 'http://[', '/networks/mainnet/v2/stats?page=1&page=1']) assert.equal(sharedSeconds(bad), 0, bad);
});

test('no answer other than a 200 carries the CDN instructions or a read time', async () => {
  const failures = [
    async () => json({error: 'busy'}, {status: 429, headers: {'retry-after': '3'}}),
    async () => json({error: 'down'}, {status: 503}),
    async () => json({error: 'missing'}, {status: 404}),
    async () => json({error: 'broken'}, {status: 500}),
    async () => new Response('not json', {headers: {'Content-Type': 'application/json'}}),
    async () => new Response('<html>', {headers: {'Content-Type': 'text/html'}}),
    async () => { throw new Error('offline'); },
  ];
  for (const fetchImpl of failures) for (const path of ['/networks/mainnet/v2/stats', '/networks/mainnet/v2/blocks?page=1&page_size=10', '/networks/mainnet/market/supply']) {
    const response = await ask(path, {fetchImpl});
    assert.notEqual(response.status, 200);
    notShared(response);
    assert.equal(response.headers.get('x-xeris-observed-at'), null);
  }
  const refused = await ask('/networks/mainnet/v2/stats?foo=1');
  assert.equal(refused.status, 400); notShared(refused);
  // A node that never answers runs into the deadline; that answer is not shared either.
  const stalled = await proxyResponse(new Request('https://explorer.example/networks/mainnet/v2/stats'),
    {fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))), now: () => NOW, edgeCache: true, timeoutMs: 5});
  assert.equal(stalled.status, 502); notShared(stalled);
});

test('a market feed is shared only while it keeps its margin past the CDN time', async () => {
  const needed = 2000 + SHARED_SUPPLY_LEFT_MS;
  shared(await ask('/networks/mainnet/market/supply', {fetchImpl: node(supply(needed))}), 2, 'mainnet');
  for (const feed of [supply(needed - 1), supply(5000), supply(-1000), {...supply(), expires_at_ms: undefined}, {...supply(), expires_at_ms: 1796016795742},
    {...supply(), expires_at_ms: 'soon'}, {...supply(), expires_at_ms: '1'.repeat(17)}]) {
    const response = await ask('/networks/mainnet/market/supply', {fetchImpl: node(feed)});
    assert.equal(response.status, 200, 'the feed itself is passed on as today');
    notShared(response);
    assert.deepEqual(await response.json(), JSON.parse(JSON.stringify(feed)));
  }
});

test('the switch turns every shared answer off and leaves everything else as it was', async () => {
  for (const [path] of SHARED) {
    const response = await ask('/networks/mainnet' + path, {edgeCache: false});
    assert.equal(response.status, 200); notShared(response);
    assert.equal(response.headers.get('x-xeris-observed-at'), String(NOW));
  }
  // Left out (the local preview and every older caller), nothing is shared.
  const plain = await proxyResponse(new Request('https://explorer.example/networks/mainnet/v2/stats'), {fetchImpl: node(), now: () => NOW});
  notShared(plain);
  for (const value of ['off', 'OFF', ' Off ']) assert.equal(edgeCacheOn(value), false, value);
  for (const value of [undefined, null, '', 'on', 'yes', 'offline']) assert.equal(edgeCacheOn(value), true, String(value));
});

test('the deployed function reads XERIS_EDGE_CACHE on each request', async () => {
  const {default: handler} = await import('../netlify/functions/explorer.mjs');
  const realFetch = globalThis.fetch, previous = process.env.XERIS_EDGE_CACHE;
  globalThis.fetch = node();
  try {
    delete process.env.XERIS_EDGE_CACHE;
    const on = await handler(new Request('https://explorer.example/networks/mainnet/v2/stats'));
    assert.equal(on.headers.get('netlify-cdn-cache-control'), 'public, s-maxage=2');
    process.env.XERIS_EDGE_CACHE = 'off';
    notShared(await handler(new Request('https://explorer.example/networks/mainnet/v2/stats')));
  } finally {
    globalThis.fetch = realFetch;
    if (previous === undefined) delete process.env.XERIS_EDGE_CACHE; else process.env.XERIS_EDGE_CACHE = previous;
  }
});

test('a Testnet answer and a Mainnet answer for the same route never share an address or a network header', async () => {
  for (const path of ['/v2/stats', '/v2/blocks?page=1&page_size=10', '/v2/validators', '/v2/pools?limit=100']) {
    const urls = [];
    const fetchImpl = async url => { urls.push(url); return json({success: true, data: []}); };
    const main = await ask('/networks/mainnet' + path, {fetchImpl}), test = await ask('/networks/testnet' + path, {fetchImpl});
    assert.equal(main.headers.get('x-xeris-network'), 'mainnet');
    assert.equal(test.headers.get('x-xeris-network'), 'testnet');
    assert.equal(main.headers.get('netlify-vary'), 'query'); assert.equal(test.headers.get('netlify-vary'), 'query');
    assert.deepEqual(urls, [NETWORKS.mainnet.origin + path, NETWORKS.testnet.origin + path]);
    assert.notEqual(routeRequest('/networks/mainnet' + path).url, routeRequest('/networks/testnet' + path).url);
    // The CDN keys on the address the visitor asked for, and the network is part of it.
    assert.notEqual(new URL('/networks/mainnet' + path, 'https://x').pathname, new URL('/networks/testnet' + path, 'https://x').pathname);
  }
});

test('netlify.toml leaves the explorer answers to the function and keeps the page security headers', () => {
  const config = readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8');
  const rules = config.split('[[headers]]').slice(1).map(block => block.replace(/^#.*$/gm, ''));
  assert.equal(rules.filter(rule => /for\s*=\s*"\/networks\//.test(rule)).length, 0, 'no header rule for /networks/*');
  assert.doesNotMatch(config.replace(/^#.*$/gm, ''), /Netlify-CDN-Cache-Control|Netlify-Vary|s-maxage/i);
  const pages = rules.find(rule => /for\s*=\s*"\/\*"/.test(rule));
  for (const header of ['Content-Security-Policy', 'X-Frame-Options = "DENY"', 'X-Content-Type-Options = "nosniff"', 'Referrer-Policy'])
    assert.ok(pages.includes(header), header);
  assert.match(config, /from = "\/networks\/\*"\s+to = "\/\.netlify\/functions\/explorer\/:splat"/);
});

// ---- the browser --------------------------------------------------------------

test('the browser believes the read time only within its bounds', () => {
  assert.equal(MAX_ANSWER_AGE_MS, 60_000);
  assert.equal(answerObservedAt(String(NOW - 1500), NOW), NOW - 1500);
  assert.equal(answerObservedAt(String(NOW), NOW), NOW);
  assert.equal(answerObservedAt(String(NOW - MAX_ANSWER_AGE_MS), NOW), NOW - MAX_ANSWER_AGE_MS);
  for (const value of [null, undefined, '', 'abc', '-5', '0', '1.5e12', String(NOW - 1500) + '.5', '0x10', String(NOW + 1),
    String(NOW + 60_000), String(NOW - MAX_ANSWER_AGE_MS - 1), '1'.repeat(17), NOW - 1500])
    assert.equal(answerObservedAt(value, NOW), NOW, String(value));
});

function browser(observed, {cacheStorage = null} = {}) {
  const seen = [];
  const reply = (value, path) => new Response(JSON.stringify(value), {headers: {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId,
    ...(observed === undefined || path.endsWith('/identity/checkpoint') ? {} : {'x-xeris-observed-at': observed})}});
  const api = createExplorerAPI('mainnet', {cacheStorage, now: () => NOW, onFreshness: event => seen.push(event), fetchImpl: async path => {
    if (path.endsWith('/identity/checkpoint')) return reply({success: true, data: {slot: 27201, hash: NETWORKS.mainnet.checkpointHash}}, path);
    if (path.includes('/v2/blocks')) return reply({success: true, data: [{slot: 9, hash: 'a', proposer: 'p', poh_timestamp: NOW - 4000}], pagination: {total: 9}}, path);
    return reply({success: true, data: {current_slot: 9, validator_count: 3}}, path);
  }});
  return {api, seen};
}

test('the browser dates each answer by the read time it carries, for the page freshness, kept copies and the newest blocks', async () => {
  const store = new Map();
  const cacheStorage = {getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key)};
  const {api, seen} = browser(String(NOW - 1800), {cacheStorage});
  const recent = await api.recentBlocks(1, 20);
  assert.equal(recent.observedAtMs, NOW - 1800);
  assert.equal(recent.stale, false);
  const live = seen.find(event => event.path === '/v2/blocks?page=1&page_size=20');
  assert.deepEqual(live, {state: 'live', observedAtMs: NOW - 1800, path: '/v2/blocks?page=1&page_size=20'});
  await api.validators();
  const copy = JSON.parse([...store.entries()].find(([key]) => key.endsWith(encodeURIComponent('/v2/validators')))[1]);
  assert.equal(copy.observedAtMs, NOW - 1800, 'a kept copy keeps the real read time');
});

test('a missing, malformed, future or too-old read time leaves the browser on its own clock', async () => {
  for (const observed of [undefined, 'soon', '', String(NOW + 5000), String(NOW - MAX_ANSWER_AGE_MS - 1)]) {
    const {api, seen} = browser(observed);
    const recent = await api.recentBlocks(1, 20);
    assert.equal(recent.observedAtMs, NOW, String(observed));
    await api.stats();
    assert.ok(seen.filter(event => event.path !== '/identity/checkpoint').every(event => event.observedAtMs === NOW), String(observed));
  }
});

test('the network page dates its newest blocks by the read time, bounded by its own clock', async () => {
  let time = NOW;
  const timers = [];
  const answerAt = {value: NOW - 2000};
  const api = {
    recentBlocks: async (page, size) => ({blocks: [{slot: 5, hash: 'a', proposer: 'p', tx_count: 0, poh_timestamp: NOW - 3000}], total: 5, stale: false, observedAtMs: answerAt.value}),
    stats: async () => ({block_height: 5, current_slot: 5, validator_count: 1}),
    validators: async () => [],
  };
  const read = async () => {
    const store = createTelemetry({api, now: () => time, setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length; }, clearTimeout: () => {},
      document: {hidden: false, addEventListener() {}, removeEventListener() {}}, timeZone: 'UTC'});
    store.start();
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    while (timers.length) { timers.shift().fn(); for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); if (store.snapshot().blocks.updatedAt !== null) break; }
    const at = store.snapshot().blocks.updatedAt; store.stop(); return at;
  };
  assert.equal(await read(), NOW - 2000);
  for (const value of [NOW + 1, NOW - 60_001, undefined, 'x']) { answerAt.value = value; assert.equal(await read(), NOW, String(value)); }
});

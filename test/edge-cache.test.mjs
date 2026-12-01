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
    '/networks/mainnet/v2/token/xrs_native/holders?limit=100&after=Gyn1xq', '/networks/mainnet/v2/token/xrs_native/holders?after=Gyn1xq',
    '/networks/mainnet/v2/contract/abc?limit=1', '/networks/mainnet/v2/tokens?limit=2&after=xeris_usdb',
    '/networks/mainnet/v2/tokens?after=xeris_usdb', '/networks/mainnet/v2/contracts?limit=1&after=c0',
    '/networks/mainnet/v2/contract/abc/quote?input_token=a&amount=5', '/networks/mainnet/contract/abc', '/networks/mainnet/balances',
    '/networks/mainnet/history/accounts', '/networks/testnet/v2/block/slot/27201',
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

test('the new token reads are shared: one token, a contract, a first page of holders and a Testnet name search', async () => {
  const rules = [
    // One token, read as the first row after the ID just below it.
    ['/networks/mainnet/v2/tokens?limit=1&after=xeris_usdbzzzz', 30, 'mainnet'],
    ['/networks/mainnet/v2/tokens?after=xeris_usdbzzzz&limit=1', 30, 'mainnet'],
    ['/networks/mainnet/v2/tokens?limit=1', 30, 'mainnet'],
    // A pool's reserves or a launch's progress.
    ['/networks/mainnet/v2/contract/xrs-xusdc-mainnet-v1', 10, 'mainnet'], ['/networks/testnet/v2/contract/mvmnt_764612', 10, 'testnet'],
    // The first page of a token's holders.
    ['/networks/mainnet/v2/token/xeris_usdc/holders?limit=25', 10, 'mainnet'], ['/networks/mainnet/v2/token/xeris_usdc/holders', 10, 'mainnet'],
    // A Testnet name search, per searched text.
    ['/networks/testnet/v2/tokens?q=PEPE', 60, 'testnet'], ['/networks/testnet/v2/tokens?q=%E3%83%9A%E3%83%9A', 60, 'testnet'],
    // A name written with marks on its letters (Hindi).
    ['/networks/testnet/v2/tokens?q=' + encodeURIComponent('नमस्ते'), 60, 'testnet'],
    // Testnet: one token by its ID, and up to 25 tokens by their IDs, each answered from the whole registry.
    ['/networks/testnet/v2/tokens?token_id=lp_mvmnt_764612', 30, 'testnet'], ['/networks/testnet/v2/tokens?ids=xeris_usdc,xrs_native', 30, 'testnet'],
    ['/networks/testnet/v2/tokens?limit=100', 30, 'testnet'],
  ];
  for (const [path, seconds, network] of rules) {
    shared(await ask(path), seconds, network);
    assert.equal(sharedSeconds(path), seconds, path);
  }
  // Only these: a later page, another limit with a cursor, or a search on Mainnet never is.
  for (const path of ['/networks/mainnet/v2/tokens?q=PEPE', '/networks/mainnet/v2/tokens?limit=25&after=a',
    '/networks/testnet/v2/tokens?q=PEPE&limit=25', '/networks/mainnet/v2/tokens?token_id=lp_mvmnt_764612',
    '/networks/mainnet/v2/tokens?ids=a,b', '/networks/testnet/v2/tokens?ids=a,b&limit=100', '/networks/testnet/v2/tokens?token_id=a&limit=100',
    '/networks/mainnet/v2/token/xeris_usdc/holders?limit=25&after=Gyn1xq', '/networks/mainnet/v2/contract/abc/quote?input_token=a&amount=5'])
    assert.equal(sharedSeconds(path), 0, path);
});

test('a Testnet read spelled any other way is refused before any read, so it can never be a second shared copy', async () => {
  for (const path of ['/networks/testnet/v2/tokens?ids=b,a', '/networks/testnet/v2/tokens?token_id=%61', '/networks/testnet/v2/tokens?q=Pepe+Coin',
    '/networks/testnet/v2/tokens?limit=25', '/networks/testnet/v2/tokens']) {
    let reads = 0;
    const response = await ask(path, {fetchImpl: async () => { reads++; return json({success: true, data: []}); }});
    assert.equal(response.status, 400, path); notShared(response); assert.equal(reads, 0, path);
  }
});
test('a warm Function downloads the Testnet registry once for every read in 30 seconds, and again after', async () => {
  let clock = NOW, downloads = 0;
  const data = [{token_id: 'xrs_native', symbol: 'wXRS', name: 'Wrapped XRS', decimals: 9, created_slot: 0},
    {token_id: 'pepe', symbol: 'PEPE', name: 'Pepe', decimals: 9, created_slot: 5}];
  const fetchImpl = async url => { downloads++; assert.equal(url, 'http://138.197.116.81:50008/v2/tokens'); return json({success: true, data}); };
  const read = path => proxyResponse(new Request('https://explorer.example/networks/testnet/v2/tokens?' + path), {fetchImpl, now: () => clock, timeoutMs: 1000});
  // Before, each of these read the whole registry from the node: five downloads.
  const answers = await Promise.all(['limit=100', 'token_id=pepe', 'ids=pepe,xrs_native', 'q=PEPE', 'q=Pepe'].map(read));
  assert.deepEqual(answers.map(response => response.status), [200, 200, 200, 200, 200]);
  assert.equal(downloads, 1);
  assert.deepEqual((await answers[2].json()).data.map(row => row.token_id), ['pepe', 'xrs_native']);
  // Every answer says when the node was read, which is the one download's time.
  clock = NOW + 29_000;
  const later = await read('token_id=xrs_native');
  assert.equal(later.headers.get('x-xeris-observed-at'), String(NOW)); assert.equal(downloads, 1);
  clock = NOW + 30_000;
  await read('token_id=xrs_native');
  assert.equal(downloads, 2);
});
test('a failed registry download is not kept; one past the limits is, so it is not downloaded again and again', async () => {
  let downloads = 0, clock = NOW;
  const failing = async () => { downloads++; return json({error: 'busy'}, {status: 503}); };
  const read = (fetchImpl, options = {}) => proxyResponse(new Request('https://explorer.example/networks/testnet/v2/tokens?token_id=pepe'),
    {fetchImpl, now: () => clock, timeoutMs: 1000, ...options});
  assert.equal((await read(failing)).status, 503);
  assert.equal((await read(failing)).status, 503);
  assert.equal(downloads, 2);
  downloads = 0;
  const huge = async () => { downloads++; return new Response('{}', {headers: {'Content-Type': 'application/json', 'Content-Length': String(25 * 1024 * 1024)}}); };
  for (let i = 0; i < 3; i++) {
    const response = await read(huge);
    assert.equal(response.status, 502); assert.equal(response.headers.get('x-xeris-error'), 'too_large');
  }
  assert.equal(downloads, 1);
  clock = NOW + 30_000;
  await read(huge);
  assert.equal(downloads, 2);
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

test('a 200 answer whose body reports an error, or is not a plain object, is passed on but never shared', async () => {
  const bodies = [{success: false, error: 'busy'}, {success: false}, {error: 'busy'}, {success: true, error: {code: 'x'}}, [], [1, 2], null, 'busy', 5];
  for (const body of bodies) for (const [path] of SHARED) {
    const response = await ask('/networks/mainnet' + path, {fetchImpl: async () => json(body)});
    assert.equal(response.status, 200, 'the answer itself is passed on as today');
    notShared(response);
    assert.equal(await response.text(), JSON.stringify(body));
  }
  // The same check holds on Testnet, whose token list goes through the local projection.
  for (const body of [{success: false, error: 'busy'}, [], null])
    notShared(await ask('/networks/testnet/v2/contracts?limit=100', {fetchImpl: async () => json(body)}));
  // A body with error set to nothing at all is an ordinary answer.
  shared(await ask('/networks/mainnet/v2/stats', {fetchImpl: async () => json({success: true, error: null, data: {}})}), 2, 'mainnet');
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

test('netlify.toml repeats only the browser no-store for the explorer answers and keeps the page security headers', () => {
  const config = readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8');
  const rules = config.split('[[headers]]').slice(1).map(block => block.replace(/^#.*$/gm, '').split('[[')[0]);
  const explorer = rules.filter(rule => /for\s*=\s*"\/networks\//.test(rule));
  assert.equal(explorer.length, 1, 'one header rule for /networks/*');
  assert.match(explorer[0], /for\s*=\s*"\/networks\/\*"/);
  const values = explorer[0].split('[headers.values]')[1].split('\n').map(line => line.trim()).filter(Boolean);
  assert.deepEqual(values, ['Cache-Control = "no-store, max-age=0"'], 'it sets the browser header and nothing else');
  assert.doesNotMatch(config.replace(/^#.*$/gm, ''), /Netlify-CDN-Cache-Control|Netlify-Vary|s-maxage/i);
  const pages = rules.find(rule => /for\s*=\s*"\/\*"/.test(rule));
  for (const header of ['Content-Security-Policy', 'X-Frame-Options = "DENY"', 'X-Content-Type-Options = "nosniff"', 'Referrer-Policy'])
    assert.ok(pages.includes(header), header);
  assert.match(config, /from = "\/networks\/\*"\s+to = "\/\.netlify\/functions\/explorer\/:splat"/);
});

test('the live checks in the README send the request headers every browser read carries', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const checks = readme.split('\n').filter(line => /curl .*explorer\.xerisweb\.com\/networks\//.test(line));
  assert.equal(checks.length, 3);
  for (const line of checks) assert.ok(line.includes("-H 'Cache-Control: no-cache' -H 'Pragma: no-cache'"), line);
  // The browser reads that the checks stand for.
  assert.match(readFileSync(new URL('../src/explorer-api.mjs', import.meta.url), 'utf8'), /fetchImpl\(prefix \+ path, \{cache: 'no-store'/);
});

// ---- the browser --------------------------------------------------------------

test('the browser takes an answer\'s age from Age, capped by the read time and the limit', () => {
  assert.equal(MAX_ANSWER_AGE_MS, 32_000);
  assert.match(readFileSync(new URL('../src/telemetry.mjs', import.meta.url), 'utf8'), /const ANSWER_AGE_LIMIT_MS = 32_000;/, 'the Network page keeps the same limit');
  // Age alone gives the age; the read time only caps it.
  assert.equal(answerObservedAt(String(NOW - 1500), '1', NOW), NOW - 1000);
  assert.equal(answerObservedAt(String(NOW - 1500), '0', NOW), NOW);
  assert.equal(answerObservedAt(String(NOW - 1500), ' 9 ', NOW), NOW - 1500, 'never older than the read time allows');
  assert.equal(answerObservedAt(String(NOW), '5', NOW), NOW);
  assert.equal(answerObservedAt(String(NOW - 120_000), '45', NOW), NOW - MAX_ANSWER_AGE_MS, 'held to the limit');
  // A read time ahead of this clock (a slow clock) says nothing; Age still counts.
  assert.equal(answerObservedAt(String(NOW + 60_000), '3', NOW), NOW - 3000);
  // Without a usable Age, or without a usable read time, the answer counts as read now.
  for (const age of [null, undefined, '', 'abc', '-5', '1.5', '0x10', '1, 2', '1'.repeat(10), 3])
    assert.equal(answerObservedAt(String(NOW - 1500), age, NOW), NOW, String(age));
  for (const value of [null, undefined, '', 'abc', '-5', '0', '1.5e12', String(NOW - 1500) + '.5', '0x10', '1'.repeat(17), NOW - 1500])
    assert.equal(answerObservedAt(value, '2', NOW), NOW, String(value));
});

test('a browser clock 45 s ahead of the proxy does not make answers look old', () => {
  const ahead = NOW + 45_000, readAt = String(NOW - 300);
  // A fresh answer from the function: no Age, so it is read now by this clock.
  assert.equal(answerObservedAt(readAt, null, ahead), ahead);
  assert.equal(answerObservedAt(readAt, '0', ahead), ahead);
  // A shared answer: only the CDN's count of seconds counts, not the 45 s lead.
  assert.equal(answerObservedAt(readAt, '2', ahead), ahead - 2000);
  // A clock that runs slow is no different.
  assert.equal(answerObservedAt(readAt, '2', NOW - 45_000), NOW - 47_000);
});

// `age` is the CDN's Age header; null leaves it out, as on an answer straight from the function.
function browser(observed, {cacheStorage = null, age = '2', now = NOW} = {}) {
  const seen = [];
  const reply = (value, path) => new Response(JSON.stringify(value), {headers: {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId,
    ...(observed === undefined || path.endsWith('/identity/checkpoint') ? {} : {'x-xeris-observed-at': observed}),
    ...(age === null || path.endsWith('/identity/checkpoint') ? {} : {age})}});
  const api = createExplorerAPI('mainnet', {cacheStorage, now: () => now, onFreshness: event => seen.push(event), fetchImpl: async path => {
    if (path.endsWith('/identity/checkpoint')) return reply({success: true, data: {slot: 27201, hash: NETWORKS.mainnet.checkpointHash}}, path);
    if (path.includes('/v2/blocks')) return reply({success: true, data: [{slot: 9, hash: 'a', proposer: 'p', poh_timestamp: NOW - 4000}], pagination: {total: 9}}, path);
    return reply({success: true, data: {current_slot: 9, validator_count: 3}}, path);
  }});
  return {api, seen};
}

test('the browser dates each answer by the read time it carries, for the page freshness, kept copies and the newest blocks', async () => {
  const store = new Map();
  const cacheStorage = {getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key)};
  const {api, seen} = browser(String(NOW - 2300), {cacheStorage});
  const recent = await api.recentBlocks(1, 20);
  assert.equal(recent.observedAtMs, NOW - 2000);
  assert.equal(recent.stale, false);
  const live = seen.find(event => event.path === '/v2/blocks?page=1&page_size=20');
  assert.deepEqual(live, {state: 'live', observedAtMs: NOW - 2000, path: '/v2/blocks?page=1&page_size=20'});
  await api.validators();
  const copy = JSON.parse([...store.entries()].find(([key]) => key.endsWith(encodeURIComponent('/v2/validators')))[1]);
  assert.equal(copy.observedAtMs, NOW - 2000, 'a kept copy keeps the real read time');
});

test('with a browser clock 45 s fast, answers and the newest blocks are dated by Age alone', async () => {
  const ahead = NOW + 45_000;
  for (const [age, expected] of [[null, ahead], ['0', ahead], ['2', ahead - 2000]]) {
    const {api, seen} = browser(String(NOW - 500), {age, now: ahead});
    assert.equal((await api.recentBlocks(1, 20)).observedAtMs, expected, String(age));
    await api.stats();
    assert.ok(seen.filter(event => event.path !== '/identity/checkpoint').every(event => event.observedAtMs === expected), String(age));
  }
});

test('a missing, malformed, future or too-old read time leaves the browser on its own clock', async () => {
  for (const [observed, age] of [[undefined, '2'], ['soon', '2'], ['', '2'], ['0', '2'], [String(NOW - 1500), null], [String(NOW - 1500), 'x']]) {
    const {api, seen} = browser(observed, {age});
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
  answerAt.value = NOW - MAX_ANSWER_AGE_MS; assert.equal(await read(), NOW - MAX_ANSWER_AGE_MS);
  for (const value of [NOW + 1, NOW - MAX_ANSWER_AGE_MS - 1, NOW - 45_000, NOW - 60_001, undefined, 'x']) { answerAt.value = value; assert.equal(await read(), NOW, String(value)); }
});

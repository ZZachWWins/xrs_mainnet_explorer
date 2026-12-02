// Synthetic data only: no network and no real store. Covers the price recorder: what it
// reads from the node, what it refuses, when it stores a sample, and that two recorders
// running together never lose each other's sample.
import test from 'node:test';
import assert from 'node:assert/strict';
import recorderDefault, {config, createMarketRecorder} from '../netlify/functions/market-record.mjs';
import {MARKET_STORE, MAX_MONTH_SAMPLES, marketSample, monthKey, readMonth} from '../src/market-samples.mjs';

const HOUR = 3_600_000, MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 3, 10, 2, 0);
const HASH = 'a'.repeat(64);
const RESERVES = {a: '2466055199338', b: '35101886'};

function feed(observed, {a = RESERVES.a, b = RESERVES.b, slot = '192000', ...overrides} = {}) {
  const circulating = '201916255106164013';
  return {schema_version: '2', chain_id: 'xeris-mainnet-v4', status: 'ready', observed_at: new Date(observed).toISOString(),
    observed_at_ms: String(observed), expires_at_ms: String(observed + 20_000), as_of: {slot, block_hash: HASH, block_height: slot},
    supply: {status: 'available', basis: 'unlocked_on_chain_v2', decimals: 9, circulating_raw: circulating},
    market: {token_id: 'native_xrs', symbol: 'XRS', circulating_raw: circulating, decimals: '9', quote_token_id: 'xeris_usdc', quote_symbol: 'xUSDC',
      quote_decimals: '6', market_cap_quote_raw: String(BigInt(circulating) * BigInt(b) / BigInt(a)), price_quote_raw_numerator: b,
      price_xrs_raw_denominator: a, price_pool_id: 'xrs-xusdc-mainnet-v1', valuation_basis: 'circulating_supply', price_basis: 'pool_spot'},
    ...overrides};
}
function pools({a = RESERVES.a, b = RESERVES.b, ...overrides} = {}) {
  return {count: 1, next_after: null, success: true, pools: [{apr: 0.05, fee_bps: 30, is_active: true, lp_holder_count: 2, pool_id: 'xrs-xusdc-mainnet-v1',
    price_a_in_b: '0.00001423', price_b_in_a: '70254.20797441', reserve_a: Number(a), reserve_b: Number(b), token_a: 'xrs_native', token_b: 'xeris_usdc',
    total_lp_shares: 9302619198, total_value_locked: 70.203772, volume_24h: 0.0332, ...overrides}]};
}
const json = body => new Response(typeof body === 'string' ? body : JSON.stringify(body), {headers: {'content-type': 'application/json'}});
// The node as the proxy reaches it. state.supply and state.pools may be replaced between runs.
function node(state) {
  const calls = [];
  return {calls, fetchImpl: async (url, init) => {
    calls.push({url, init});
    if (url === 'https://explorer-api.xerisweb.com/market/supply') return typeof state.supply === 'function' ? state.supply() : json(state.supply);
    if (url === 'https://explorer-api.xerisweb.com/v2/pools') return typeof state.pools === 'function' ? state.pools() : json(state.pools);
    return new Response('{}', {status: 404, headers: {'content-type': 'application/json'}});
  }};
}
function memoryStore() {
  const data = new Map(), calls = [];
  let revision = 0;
  return {data, calls,
    async get(key) { calls.push(['get', key]); return data.has(key) ? new Response(data.get(key).text).body : null; },
    async getWithMetadata(key) { calls.push(['getWithMetadata', key]); const value = data.get(key); return value ? {data: new Response(value.text).body, etag: value.etag} : null; },
    async set(key, value, options = {}) {
      calls.push(['set', key, options]);
      const prior = data.get(key);
      if ((options.onlyIfNew && prior) || (options.onlyIfMatch && prior?.etag !== options.onlyIfMatch) || (!options.onlyIfNew && !options.onlyIfMatch)) return {modified: false};
      const etag = 'e' + (++revision);
      data.set(key, {text: String(value), etag});
      return {modified: true, etag};
    }};
}
const month = (store, name) => store.data.has(monthKey(name)) ? readMonth(JSON.parse(store.data.get(monthKey(name)).text), name) : null;
function harness({state = {supply: feed(T0 - 1000), pools: pools()}, store = memoryStore(), clock = {now: T0}} = {}) {
  const upstream = node(state), lines = [];
  let opened = 0;
  const record = createMarketRecorder({fetchImpl: upstream.fetchImpl, now: () => clock.now, openStore: async () => { opened++; return store; },
    log: line => lines.push(line)});
  return {state, store, clock, upstream, lines, record, opened: () => opened,
    run: async () => { const response = await record(new Request('https://explorer.example/.netlify/functions/market-record', {method: 'POST', body: '{"next_run":"x"}'})); return response.json(); }};
}
const writes = store => store.calls.filter(([name]) => name === 'set').length;

test('the recorder runs every five minutes on its own schedule and is a plain handler', () => {
  assert.deepEqual(config, {schedule: '*/5 * * * *'});
  assert.equal(typeof recorderDefault, 'function');
  assert.equal(MARKET_STORE, 'xeris-explorer-market');
  assert.equal(monthKey('2026-12'), 'chains/xeris-mainnet-v4/price/2026-12.json');
});

test('the first run reads the feed and the pool through the proxy and stores one full sample', async () => {
  const run = harness();
  const outcome = await run.run();
  assert.deepEqual(outcome, {status: 'stored', month: '2026-12', kind: 'change', slot: 192000});
  assert.deepEqual(run.upstream.calls.map(call => call.url).sort(), ['https://explorer-api.xerisweb.com/market/supply', 'https://explorer-api.xerisweb.com/v2/pools']);
  for (const {init} of run.upstream.calls) {
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store');
    assert.deepEqual(init.headers, {'Accept': 'application/json', 'Content-Type': 'application/json', 'Cache-Control': 'no-cache'});
  }
  const stored = month(run.store, '2026-12');
  assert.equal(stored.recording_since_ms, T0 - 1000);
  assert.deepEqual(stored.samples, [{observed_at_ms: T0 - 1000, kind: 'change', slot: 192000, block_hash: HASH, price_numerator: RESERVES.b,
    price_denominator: RESERVES.a, reserve_a: RESERVES.a, reserve_b: RESERVES.b, total_lp_shares: '9302619198', fee_bps: 30,
    circulating_raw: '201916255106164013', market_cap_quote_raw: '2874080584321'}]);
  // A new month is created only if nobody else created it first.
  assert.deepEqual(run.store.calls.find(([name]) => name === 'set')[2], {onlyIfNew: true});
  assert.deepEqual(run.lines, ['market-record: stored change slot 192000 month 2026-12']);
});

test('an unchanged price stores nothing until the hourly heartbeat, and a change is stored at once', async () => {
  const run = harness();
  await run.run();
  for (let step = 1; step <= 11; step++) {
    run.clock.now = T0 + step * 5 * MINUTE;
    run.state.supply = feed(run.clock.now - 1000);
    assert.equal((await run.run()).status, 'unchanged');
  }
  assert.equal(writes(run.store), 1);
  assert.equal(run.lines.at(-1), 'market-record: unchanged slot 192000 month 2026-12');
  // The first run in the next UTC hour leaves a heartbeat with the same price.
  run.clock.now = T0 + 60 * MINUTE; run.state.supply = feed(run.clock.now - 1000);
  assert.deepEqual(await run.run(), {status: 'stored', month: '2026-12', kind: 'heartbeat', slot: 192000});
  run.clock.now += 5 * MINUTE; run.state.supply = feed(run.clock.now - 1000);
  assert.equal((await run.run()).status, 'unchanged');
  // A swap moves both reserves: stored straight away, as a change.
  const swapped = {a: '2400000000000', b: '36067000'};
  run.clock.now += 5 * MINUTE; run.state.supply = feed(run.clock.now - 1000, {...swapped, slot: '193000'}); run.state.pools = pools(swapped);
  assert.deepEqual(await run.run(), {status: 'stored', month: '2026-12', kind: 'change', slot: 193000});
  const samples = month(run.store, '2026-12').samples;
  assert.deepEqual(samples.map(sample => sample.kind), ['change', 'heartbeat', 'change']);
  assert.deepEqual(samples.map(sample => sample.reserve_a), [RESERVES.a, RESERVES.a, swapped.a]);
  // Later writes replace the month only if it is still the version that was read.
  assert.match(run.store.calls.filter(([name]) => name === 'set').at(-1)[2].onlyIfMatch, /^e\d+$/);
});

test('a malformed or unusable feed stores nothing and never throws', async () => {
  const bad = [
    ['wrong chain', {supply: feed(T0 - 1000, {chain_id: 'xeris-testnet'})}],
    ['not ready', {supply: feed(T0 - 1000, {status: 'warming'})}],
    ['expired', {supply: {...feed(T0 - 60_000)}}],
    ['from the future', {supply: feed(T0 + 60_000)}],
    ['price as a number', {supply: (() => { const value = feed(T0 - 1000); value.market.price_quote_raw_numerator = 35101886; return value; })()}],
    ['zero price', {supply: feed(T0 - 1000, {b: '0'}), pools: pools({b: '0'})}],
    ['no block', {supply: feed(T0 - 1000, {as_of: {slot: '192000'}})}],
    ['bad block hash', {supply: feed(T0 - 1000, {as_of: {slot: '192000', block_hash: 'XYZ'}})}],
    ['price and pool disagree', {pools: pools({a: '2466055199339'})}],
    ['pool missing', {pools: {count: 0, pools: [], success: true}}],
    ['pool twice', {pools: {pools: [pools().pools[0], pools().pools[0]]}}],
    ['inactive pool', {pools: pools({is_active: false})}],
    ['other tokens', {pools: pools({token_b: 'other'})}],
    ['fractional reserve', {pools: pools({reserve_a: 1.5})}],
    ['unsafe fee', {pools: pools({fee_bps: 10_000})}],
    ['node busy', {supply: () => new Response('{"error":"busy"}', {status: 503, headers: {'content-type': 'application/json'}})}],
    ['not JSON', {pools: () => new Response('<html>', {headers: {'content-type': 'application/json'}})}],
    ['HTML page', {supply: () => new Response('<html></html>', {headers: {'content-type': 'text/html'}})}],
    ['network down', {pools: () => { throw new TypeError('fetch failed'); }}],
  ];
  for (const [name, change] of bad) {
    const run = harness({state: {supply: feed(T0 - 1000), pools: pools(), ...change}});
    const outcome = await run.run();
    assert.ok(['invalid_feed', 'node_unavailable'].includes(outcome.status), name + ': ' + outcome.status);
    assert.equal(run.opened(), 0, name + ' opened the store');
    assert.equal(run.store.calls.length, 0, name);
    assert.equal(run.lines.length, 1, name);
    assert.match(run.lines[0], /^market-record: (invalid_feed|node_unavailable)/, name);
  }
  // Supply and market cap are extras: a market cap that does not check out is left out, the price is kept.
  const run = harness({state: {supply: (() => { const value = feed(T0 - 1000); value.market.market_cap_quote_raw = '1'; return value; })(), pools: pools()}});
  assert.equal((await run.run()).status, 'stored');
  assert.equal(month(run.store, '2026-12').samples[0].market_cap_quote_raw, null);
  assert.equal(month(run.store, '2026-12').samples[0].circulating_raw, '201916255106164013');
});

test('a store that fails, hangs or holds a broken month never makes the run throw, and a broken month is never rewritten', async () => {
  const failing = harness({store: {get: async () => { throw new Error('down'); }, getWithMetadata: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); }}});
  assert.deepEqual(await failing.run(), {status: 'store_failed', slot: 192000});
  const unopenable = createMarketRecorder({fetchImpl: node({supply: feed(T0 - 1000), pools: pools()}).fetchImpl, now: () => T0,
    openStore: async () => { throw new Error('MissingBlobsEnvironmentError'); }, log: () => {}});
  assert.deepEqual(await (await unopenable(new Request('https://explorer.example/x'))).json(), {status: 'store_unavailable', slot: 192000});
  const lines = [];
  const hanging = createMarketRecorder({fetchImpl: node({supply: feed(T0 - 1000), pools: pools()}).fetchImpl, now: () => T0, storeTimeoutMs: 20,
    openStore: async () => ({getWithMetadata: () => new Promise(() => {}), get: () => new Promise(() => {}), set: () => new Promise(() => {})}), log: line => lines.push(line)});
  assert.equal((await (await hanging(new Request('https://explorer.example/x'))).json()).status, 'store_failed');
  assert.deepEqual(lines, ['market-record: store_failed slot 192000']);
  const store = memoryStore();
  store.data.set(monthKey('2026-12'), {text: '{"schema_version":1,"samples":"broken"}', etag: 'e0'});
  const broken = harness({store});
  // A broken month is named apart from a store failure, so the log says which document to delete.
  assert.deepEqual(await broken.run(), {status: 'month_unreadable', month: '2026-12', slot: 192000});
  assert.equal(store.data.get(monthKey('2026-12')).text, '{"schema_version":1,"samples":"broken"}');
  store.data.set(monthKey('2026-12'), {text: '{"schema_version":', etag: 'e1'});
  assert.equal((await broken.run()).status, 'month_unreadable');
  assert.equal(writes(store), 0);
  assert.deepEqual(broken.lines, ['market-record: month_unreadable slot 192000 month 2026-12', 'market-record: month_unreadable slot 192000 month 2026-12']);
});

test('two recorders that run together both keep their sample', async () => {
  const store = memoryStore(), clock = {now: T0};
  // Both read the month before either writes, so the second write loses the race and must read again.
  let waiting = [];
  const racing = {...store, get: store.get, set: store.set,
    async getWithMetadata(key) {
      const value = await store.getWithMetadata(key);
      if (waiting !== null) { await new Promise(resolve => { waiting.push(resolve); if (waiting.length === 2) { waiting.forEach(done => done()); waiting = null; } }); }
      return value;
    }};
  const first = harness({store: racing, clock, state: {supply: feed(T0 - 2000), pools: pools()}});
  const changed = {a: '2400000000000', b: '36067000'};
  const second = harness({store: racing, clock, state: {supply: feed(T0 - 1000, {...changed, slot: '192001'}), pools: pools(changed)}});
  const outcomes = await Promise.all([first.run(), second.run()]);
  assert.deepEqual(outcomes.map(outcome => outcome.status), ['stored', 'stored']);
  const samples = month(store, '2026-12').samples;
  assert.deepEqual(samples.map(sample => sample.observed_at_ms), [T0 - 2000, T0 - 1000]);
  assert.deepEqual(samples.map(sample => sample.reserve_a), [RESERVES.a, changed.a]);
  // One write lost and was tried again on top of the other.
  const sets = store.calls.filter(([name]) => name === 'set');
  assert.equal(sets.length, 3);
  // The same observation arriving twice is stored once.
  const again = harness({store, clock, state: {supply: feed(T0 - 1000, {...changed, slot: '192001'}), pools: pools(changed)}});
  assert.equal((await again.run()).status, 'already_stored');
});

test('a new UTC month starts its own document and carries on from the last one', async () => {
  const end = Date.UTC(2026, 11, 31, 23, 58, 0), clock = {now: end};
  const run = harness({clock, state: {supply: feed(end - 1000), pools: pools()}});
  assert.equal((await run.run()).month, '2026-12');
  clock.now = Date.UTC(2027, 0, 1, 0, 3, 0); run.state.supply = feed(clock.now - 1000);
  // Same price, but a new hour: a heartbeat, judged against December's last sample.
  assert.deepEqual(await run.run(), {status: 'stored', month: '2027-01', kind: 'heartbeat', slot: 192000});
  const january = month(run.store, '2027-01');
  assert.equal(january.recording_since_ms, end - 1000);
  assert.equal(january.samples.length, 1);
  assert.equal(month(run.store, '2026-12').samples.length, 1);
  clock.now += 5 * MINUTE; run.state.supply = feed(clock.now - 1000);
  assert.equal((await run.run()).status, 'unchanged');
});

test('a full month takes no more samples', async () => {
  const sample = marketSample(feed(T0 - 1000), pools(), T0);
  const document = {schema_version: 1, chain_id: 'xeris-mainnet-v4', pool_id: 'xrs-xusdc-mainnet-v1', month: '2026-12', recording_since_ms: Date.UTC(2026, 11, 1),
    samples: Array.from({length: MAX_MONTH_SAMPLES}, (_, index) => ({...sample, kind: 'change', observed_at_ms: Date.UTC(2026, 11, 1) + index * 1000,
      reserve_a: String(1_000_000 + index), price_denominator: String(1_000_000 + index)}))};
  const store = memoryStore();
  store.data.set(monthKey('2026-12'), {text: JSON.stringify(document), etag: 'e0'});
  const run = harness({store});
  assert.equal((await run.run()).status, 'month_full');
  assert.equal(writes(store), 0);
});

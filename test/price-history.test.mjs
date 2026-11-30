// Synthetic data only. Covers the browser's price history module: its checks on every
// served field, the price in force at a moment, what an amount was worth then, and
// the loader's memory, storage and failure behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import {MAX_PRICE_SAMPLES, PRICE_HISTORY_PATH, PRICE_RANGES, createPriceHistory, priceAt, readPriceHistory, readPriceSample, usdMicrosAt}
  from '../src/price-history.mjs';

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0), DAY = 86_400_000;
const T1 = Date.UTC(2026, 10, 24, 1, 19, 44), T2 = Date.UTC(2026, 11, 1), T3 = Date.UTC(2026, 11, 10);
const SIGNATURE = '2ouM1ZotTQb9iKk9oS5PUnpNWZPsVGRbUuUDvbrQmwD3LbVb3KxuNonmLqNTgnkqe1J3deDNA1HuTPJY8Lih5uD3';
const seedSample = (time, a, b, overrides = {}) => ({time_ms: time, kind: 'change', source: 'seed', slot: 27201, block_hash: null, signature: SIGNATURE,
  event: 'pool_created', price_numerator: b, price_denominator: a, reserve_a: a, reserve_b: b, total_lp_shares: null, fee_bps: 30,
  circulating_raw: null, market_cap_quote_raw: null, gap_before: false, ...overrides});
const recordedSample = (time, a, b, overrides = {}) => ({time_ms: time, kind: 'heartbeat', source: 'recorded', slot: 200000, block_hash: 'c'.repeat(64),
  signature: null, event: null, price_numerator: b, price_denominator: a, reserve_a: a, reserve_b: b, total_lp_shares: '9302619198', fee_bps: 30,
  circulating_raw: '201916255106164013', market_cap_quote_raw: '2874080584321', gap_before: false, ...overrides});
// $15 per XRS until T2 (15 xUSDC raw per 1,000 XRS raw... per raw unit: 15/1000 micro), then $20 from T3.
const SAMPLES = [seedSample(T1, '1000', '15'), recordedSample(T2, '1000', '15', {slot: 200001}), recordedSample(T3, '1000', '20', {kind: 'change', slot: 200002})];
const document = (overrides = {}) => ({chain_id: 'xeris-mainnet-v4', pool_id: 'xrs-xusdc-mainnet-v1', range: 'all', from_ms: T1, to_ms: NOW,
  recording_since_ms: T2, seeded_through_ms: T2 - DAY, recorded: 'included', thinned: false, xrs_decimals: 9, quote_decimals: 6, samples: SAMPLES, ...overrides});

test('every field of a sample is checked, and a good one becomes a frozen record', () => {
  const record = readPriceSample(SAMPLES[2]);
  assert.deepEqual(record, {timeMs: T3, kind: 'change', source: 'recorded', slot: 200002, blockHash: 'c'.repeat(64), signature: null, event: null,
    numerator: '20', denominator: '1000', reserveA: '1000', reserveB: '20', totalLpShares: '9302619198', feeBps: 30,
    circulatingRaw: '201916255106164013', marketCapQuoteRaw: '2874080584321', gapBefore: false});
  assert.ok(Object.isFrozen(record));
  assert.equal(readPriceSample(SAMPLES[0]).event, 'pool_created');
  assert.equal(readPriceSample({...SAMPLES[2], gap_before: true}).gapBefore, true);
  const bad = {
    time_ms: [null, '1796018386017', 1.5, 0, Date.UTC(2019, 0, 1), Date.UTC(2101, 0, 1)],
    kind: [null, 'swap', ''],
    source: [null, 'node'],
    slot: [0, -1, 1.5, '200000', null],
    block_hash: ['C'.repeat(64), 'c'.repeat(63), null, 5],
    signature: [SIGNATURE],
    event: ['swap'],
    price_numerator: ['0', '021', '15.0', 15, '18446744073709551616', '16'],
    price_denominator: ['0', 1000, '999'],
    reserve_a: ['0', '-1', ''],
    reserve_b: ['0', null],
    total_lp_shares: [9302619198, '-1', '18446744073709551616'],
    fee_bps: [10_000, -1, 1.5, '30'],
    circulating_raw: [201916255106164013, '1e5', ''],
    market_cap_quote_raw: [1, 'x'],
    gap_before: [null, 0, 'true', undefined],
  };
  for (const [key, values] of Object.entries(bad))
    for (const value of values) assert.throws(() => readPriceSample({...SAMPLES[2], [key]: value}), /Invalid price sample/, `${key}: ${value}`);
  // A replayed step must name its transaction and no block; a recorded one the reverse.
  for (const change of [{signature: null}, {event: null}, {event: 'liquidity_removed'}, {block_hash: 'c'.repeat(64)}, {kind: 'heartbeat'}, {signature: 'not-base58-0OIl'},
    {gap_before: true}])
    assert.throws(() => readPriceSample({...SAMPLES[0], ...change}), /Invalid price sample/, JSON.stringify(change));
  const {fee_bps, ...missing} = SAMPLES[2];
  assert.throws(() => readPriceSample(missing));
  assert.throws(() => readPriceSample({...SAMPLES[2], extra: 1}));
  for (const value of [null, [], 'sample', 5]) assert.throws(() => readPriceSample(value));
});

test('a whole history is checked: identity, range, times, order and size', () => {
  const history = readPriceHistory(document(), 'all', NOW);
  assert.deepEqual({...history, samples: history.samples.length}, {range: 'all', fromMs: T1, toMs: NOW, recordingSinceMs: T2, seededThroughMs: T2 - DAY,
    recordedIncluded: true, thinned: false, samples: 3});
  assert.ok(Object.isFrozen(history) && Object.isFrozen(history.samples));
  assert.equal(readPriceHistory(document({recorded: 'unavailable', recording_since_ms: null}), 'all', NOW).recordedIncluded, false);
  // The first sample may be older than the range: it is the price in force when the range begins.
  assert.equal(readPriceHistory(document({range: '7d', from_ms: T2 - 1}), '7d', NOW).samples.length, 3);
  const refused = [
    [document(), '7d'], [document({range: '1y'}), '1y'], [document({chain_id: 'xeris-testnet'}), 'all'], [document({pool_id: 'other'}), 'all'],
    [document({from_ms: NOW + 1}), 'all'], [document({to_ms: NOW + 2 * DAY}), 'all'], [document({recording_since_ms: 'soon'}), 'all'],
    [document({seeded_through_ms: null}), 'all'], [document({recorded: 'yes'}), 'all'], [document({thinned: 0}), 'all'],
    [document({xrs_decimals: 6}), 'all'], [document({quote_decimals: 9}), 'all'], [document({samples: {}}), 'all'],
    [document({samples: [SAMPLES[1], SAMPLES[0]]}), 'all'], [document({samples: [SAMPLES[0], SAMPLES[2], {...SAMPLES[1], slot: 200003}]}), 'all'],
    [document({samples: [SAMPLES[0], {...SAMPLES[2], slot: 1}]}), 'all'], [document({samples: [...SAMPLES, recordedSample(NOW + 1, '1000', '20', {slot: 200003})]}), 'all'],
    [document({range: '7d', from_ms: T2 + 1}), '7d'],
    [document({samples: Array.from({length: MAX_PRICE_SAMPLES + 1}, (_, index) => recordedSample(T2 + index, '1000', '15'))}), 'all'],
    [{...document(), extra: true}, 'all'], [null, 'all'], [[], 'all'],
  ];
  for (const [value, range] of refused) assert.throws(() => readPriceHistory(value, range, NOW), undefined, JSON.stringify(value)?.slice(0, 80));
  assert.equal(readPriceHistory(document({samples: Array.from({length: MAX_PRICE_SAMPLES}, (_, index) => recordedSample(T2 + index, '1000', '15'))}), 'all', NOW).samples.length, MAX_PRICE_SAMPLES);
});

test('priceAt gives the price in force: nothing before the first step, the step itself on its time, the earlier step between', () => {
  const samples = readPriceHistory(document(), 'all', NOW).samples;
  assert.equal(priceAt(samples, T1 - 1), null);
  assert.deepEqual(priceAt(samples, T1), {numerator: '15', denominator: '1000'});
  assert.deepEqual(priceAt(samples, T2 + 5), {numerator: '15', denominator: '1000'});
  assert.deepEqual(priceAt(samples, T3 - 1), {numerator: '15', denominator: '1000'});
  assert.deepEqual(priceAt(samples, T3), {numerator: '20', denominator: '1000'});
  assert.deepEqual(priceAt(samples, NOW + DAY), {numerator: '20', denominator: '1000'});
  assert.ok(Object.isFrozen(priceAt(samples, T3)));
  for (const [list, time] of [[[], T3], [null, T3], [samples, NaN], [samples, undefined], ['samples', T3]]) assert.equal(priceAt(list, time), null);
  // Two steps in one block share a time: the later one is in force.
  const same = [{timeMs: T1, numerator: '1', denominator: '2'}, {timeMs: T1, numerator: '3', denominator: '4'}];
  assert.deepEqual(priceAt(same, T1), {numerator: '3', denominator: '4'});
});

test('inside a stretch nobody watched, the price is unknown unless it is the same on both sides', () => {
  // Recorded at $15 on T2, then nothing until T3, when the price was $20: the swap came somewhere between.
  const gap = [SAMPLES[0], SAMPLES[1], {...SAMPLES[2], gap_before: true}];
  const samples = readPriceHistory(document({samples: gap}), 'all', NOW).samples;
  assert.equal(samples[2].gapBefore, true);
  assert.deepEqual(priceAt(samples, T2 - 1), {numerator: '15', denominator: '1000'});
  for (const time of [T2, T2 + DAY, T3 - 1]) {
    assert.equal(priceAt(samples, time), null, String(time));
    assert.equal(usdMicrosAt(samples, '1000000000', time), null);
  }
  assert.deepEqual(priceAt(samples, T3), {numerator: '20', denominator: '1000'});
  assert.equal(usdMicrosAt(samples, '1000000000', T3), 20_000_000n);
  // The same price on both sides (written with other reserves, as after a deposit) is still known.
  const flat = readPriceHistory(document({samples: [SAMPLES[0], SAMPLES[1], recordedSample(T3, '2000', '30', {slot: 200002, gap_before: true})]}), 'all', NOW).samples;
  assert.deepEqual(priceAt(flat, T3 - 1), {numerator: '15', denominator: '1000'});
  // A sample after a watched stretch changes nothing before it.
  assert.deepEqual(priceAt(readPriceHistory(document(), 'all', NOW).samples, T3 - 1), {numerator: '15', denominator: '1000'});
});

test('usdMicrosAt values an amount at the price of its time, exactly, half rounding up', () => {
  const samples = readPriceHistory(document(), 'all', NOW).samples;
  // 1 XRS (10^9 raw) at 15/1000 micro-xUSDC per raw unit is 15,000,000 micro-dollars, $15.00.
  assert.equal(usdMicrosAt(samples, '1000000000', T2), 15_000_000n);
  assert.equal(usdMicrosAt(samples, 1_000_000_000, T3), 20_000_000n);
  // 2.5 XRS before and after the step: $37.50, then $50.00.
  assert.equal(usdMicrosAt(samples, '2500000000', T3 - 1), 37_500_000n);
  assert.equal(usdMicrosAt(samples, 2_500_000_000n, T3), 50_000_000n);
  // 100 raw at 15/1000 is 1.5 micro-dollars, rounded up to 2; 1 raw is 0.015, rounded to 0; 33 raw is 0.495, rounded to 0.
  assert.equal(usdMicrosAt(samples, '100', T2), 2n);
  assert.equal(usdMicrosAt(samples, '1', T2), 0n);
  assert.equal(usdMicrosAt(samples, '33', T2), 0n);
  assert.equal(usdMicrosAt(samples, '0', T2), 0n);
  // The largest u64 amount at the real pool price, worked by hand: 18446744073709551615 * 35101886 / 2466055199338.
  assert.equal(usdMicrosAt([{timeMs: T1, numerator: '35101886', denominator: '2466055199338'}], '18446744073709551615', T1),
    (2n * 18446744073709551615n * 35101886n + 2466055199338n) / (2n * 2466055199338n));
  for (const raw of ['-1', '1.5', 1.5, '18446744073709551616', null, '', 'abc']) assert.equal(usdMicrosAt(samples, raw, T2), null, String(raw));
  assert.equal(usdMicrosAt(samples, '1000000000', T1 - 1), null);
});

function memoryStorage() {
  const values = new Map();
  return {values, getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, String(value)); }, removeItem: key => { values.delete(key); }};
}
const reply = (body, {status = 200, type = 'application/json; charset=utf-8'} = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {status, headers: {'content-type': type}});
function server(answer = () => reply(document())) {
  const calls = [];
  return {calls, fetchImpl: async (url, init) => { calls.push({url, init}); return answer(url, init); }};
}

test('load asks the same-origin function for one range and keeps a good answer for a minute', async () => {
  assert.deepEqual(PRICE_RANGES, ['7d', '30d', '90d', 'all']);
  const source = server(), storage = memoryStorage(), clock = {now: NOW};
  const history = createPriceHistory({fetchImpl: source.fetchImpl, now: () => clock.now, storage});
  const [first, second] = await Promise.all([history.load('all'), history.load('all')]);
  assert.equal(first, second);
  assert.equal(first.samples.length, 3);
  assert.equal(source.calls.length, 1);
  const [{url, init}] = source.calls;
  assert.equal(url, PRICE_HISTORY_PATH + '?range=all');
  assert.equal(init.credentials, 'omit'); assert.equal(init.redirect, 'error'); assert.equal(init.method, 'GET');
  clock.now += 59_000;
  assert.equal(await history.load('all'), first);
  assert.equal(source.calls.length, 1);
  // A new page load within the minute reads the stored copy, checked again.
  const reloaded = createPriceHistory({fetchImpl: source.fetchImpl, now: () => clock.now, storage});
  assert.deepEqual(await reloaded.load('all'), first);
  assert.equal(source.calls.length, 1);
  clock.now += 2_000;
  await history.load('all');
  assert.equal(source.calls.length, 2);
  // A stored copy that does not pass its checks is removed.
  const key = [...storage.values.keys()][0];
  storage.values.set(key, '{"version":1,"at":' + clock.now + ',"value":{"samples":[]}}');
  const fresh = createPriceHistory({fetchImpl: source.fetchImpl, now: () => clock.now, storage});
  assert.ok(await fresh.load('all'));
  assert.equal(source.calls.length, 3);
});

test('storage keeps only short answers, and only while they are fresh', async () => {
  const storage = memoryStorage(), clock = {now: NOW}, key = range => 'xeris:explorer:price-history:v1:' + range;
  // About 2,000 samples, as a long range has after a few months of heartbeats: well past what storage may hold.
  const long = document({range: '90d', from_ms: T2, samples: Array.from({length: MAX_PRICE_SAMPLES}, (_, index) => recordedSample(T2 + index, '1000', '15'))});
  const source = server(url => reply(url.endsWith('=90d') ? long : url.endsWith('=7d') ? document({range: '7d', from_ms: T2}) : document()));
  const history = createPriceHistory({fetchImpl: source.fetchImpl, now: () => clock.now, storage});
  assert.ok(JSON.stringify(long).length > 200_000);
  // An older long copy, as an earlier version kept, is removed rather than left behind.
  storage.values.set(key('90d'), JSON.stringify({version: 1, at: NOW, value: long}));
  assert.equal((await history.load('90d')).samples.length, MAX_PRICE_SAMPLES);
  assert.equal(storage.values.has(key('90d')), false);
  await history.load('all');
  assert.ok(storage.values.has(key('all')));
  // A later write clears other ranges' copies once they are stale, and leaves fresh ones.
  clock.now += 30_000;
  await history.load('7d');
  assert.deepEqual([...storage.values.keys()].sort(), [key('7d'), key('all')]);
  clock.now += 70_000;
  storage.values.set(key('30d'), 'not json');
  await createPriceHistory({fetchImpl: source.fetchImpl, now: () => clock.now, storage}).load('all');
  assert.deepEqual([...storage.values.keys()], [key('all')]);
});

test('load resolves to null on any failure and never rejects', async () => {
  const cases = [
    () => reply(document(), {status: 503}),
    () => reply('<html></html>', {type: 'text/html'}),
    () => reply('{"chain_id":'),
    () => reply(document({chain_id: 'xeris-testnet'})),
    () => reply(document({samples: [{...SAMPLES[0], price_numerator: '16'}]})),
    () => { throw new TypeError('Failed to fetch'); },
  ];
  for (const answer of cases) {
    const history = createPriceHistory({fetchImpl: server(answer).fetchImpl, now: () => NOW, storage: memoryStorage()});
    assert.equal(await history.load('all'), null);
  }
  const hanging = createPriceHistory({fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    now: () => NOW, timeoutMs: 10});
  assert.equal(await hanging.load('7d'), null);
  const source = server();
  const history = createPriceHistory({fetchImpl: source.fetchImpl, now: () => NOW});
  for (const range of ['1y', '', null, 'ALL', '7d&x=1']) assert.equal(await history.load(range), null);
  assert.equal(source.calls.length, 0);
  // A storage that throws is only a missing convenience.
  const broken = {getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); }};
  assert.ok(await createPriceHistory({fetchImpl: server().fetchImpl, now: () => NOW, storage: broken}).load('all'));
  // An answer for a different range than asked is refused.
  assert.equal(await createPriceHistory({fetchImpl: server().fetchImpl, now: () => NOW}).load('30d'), null);
});

test('the build publishes the module for pages to load when they need it, never as a preload, and no page loads it yet', async () => {
  const {readFileSync} = await import('node:fs');
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const build = read('build.py'), list = name => build.match(new RegExp(`^${name} = \\(([^)]*)\\)`, 'm'))[1];
  assert.match(list('PAGE_MODULES'), /'price-history\.mjs'/);
  assert.doesNotMatch(list('CORE_MODULES') + list('OPTIONAL_MODULES'), /price-history/);
  // Its only import is the published money module, so a page can import it on its own.
  assert.deepEqual([...read('src/price-history.mjs').matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]), ['./money.mjs']);
  for (const name of ['bootstrap.mjs', 'experience.mjs', 'view-loaders.mjs']) assert.doesNotMatch(read('src/' + name), /price-history/);
});

// Synthetic data only. Covers the browser's price history module: its checks on every
// served field, the price in force at a moment, what an amount was worth then, and
// the loader's memory, storage and failure behaviour; and any pool's chart rebuilt from the
// archive's replay of its events, with its ending, against stand-in archive answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {MAX_PRICE_SAMPLES, PRICE_HISTORY_PATH, PRICE_RANGES, createPriceHistory, priceAt, readPriceHistory, readPriceSample, usdMicrosAt,
  loadPoolPriceHistory, poolPriceHistory, readPoolEvents, poolDay} from '../src/price-history.mjs';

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
  // It imports only published modules (money, and the pool arithmetic, which imports nothing), so a page can import it on its own.
  assert.deepEqual([...read('src/price-history.mjs').matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]), ['./money.mjs', './token-value.mjs']);
  assert.match(list('PAGE_MODULES'), /'token-value\.mjs'/);
  assert.deepEqual([...read('src/token-value.mjs').matchAll(/^import /gm)], []);
  for (const name of ['bootstrap.mjs', 'experience.mjs', 'view-loaders.mjs']) assert.doesNotMatch(read('src/' + name), /price-history/);
});

// ---- Any pool, from the archive's replay (stand-in archive answers, synthetic events) ----

const POOL = 'lp_demo_pool';
const sig = n => '2ouM1ZotTQb9iKk9oS5PUnpNWZPsVGRbUuUDvbrQmwD3LbVb3KxuNonmLqNTgnkqe1J3deDNA1HuTPJY8Li' + 'abcdefghij'[n % 10] + 'h5u';
/** Events oldest first, as the archive writes them: the reserves after each one. */
function events(start, steps, {from = T1, every = DAY} = {}) {
  let [a, b] = start.map(BigInt);
  const rows = [{slot: 100, position: 0, ix: 0, kind: 'pool_created', amount_in: null, side: null, reserve_a: String(a), reserve_b: String(b),
    total_lp_shares: null, block_time_ms: from, signature: sig(0)}];
  steps.forEach(([kind, side, value, out = '0'], index) => {
    if (kind === 'swap') { if (side === 'a') { a += BigInt(value); b -= BigInt(out); } else { b += BigInt(value); a -= BigInt(out); } }
    else { a += BigInt(value); b += BigInt(out); }
    rows.push({slot: 101 + index, position: 0, ix: 0, kind, amount_in: kind === 'swap' ? value : null, side: kind === 'swap' ? side : null,
      reserve_a: String(a), reserve_b: String(b), total_lp_shares: null, block_time_ms: from + (index + 1) * every, signature: sig(index + 1)});
  });
  return rows;
}
/** A stand-in history client: the events newest first, `size` to a page, with a replay state. */
function archive(rows, {replay = {status: 'running', through_slot: rows.at(-1)?.slot ?? null, waiting_signature: null, stopped_reason: null},
  size = 500, available = true, answer = null, tip = null} = {}) {
  const asked = [], newest = [...rows].reverse();
  return {asked, tokenRoutesAvailable: async () => available,
    poolPrices: async (pool, cursor = null) => {
      asked.push([pool, cursor]);
      if (answer) return answer(cursor);
      const start = cursor === null ? 0 : Number(cursor.slice(1)), data = newest.slice(start, start + size);
      return {data, next: start + size < newest.length ? 'p' + (start + size) : null, coverage: tip === null ? {} : {tip: {slot: tip}}, replay};
    }};
}
const live = rows => ({reserve_a: BigInt(rows.at(-1).reserve_a), reserve_b: BigInt(rows.at(-1).reserve_b), fee_bps: 30, is_active: true});

test('a pool chart gives the price of one whole token in whole tokens, in the pair\'s own decimals (6, 9, 0 and 18)', async () => {
  const {ratioText} = await import('../src/token-value.mjs');
  // [decimals a, decimals b, reserve a, reserve b, price of 1 A in B by hand]
  const cases = [[6, 6, '2000000', '5000000', '2.5'], [9, 6, '2466055199338', '35101886', '0.01423'], [0, 9, '4', '1000000000', '0.25'],
    [18, 0, '3000000000000000000', '6', '2'], [18, 18, '1000000000000000000', '1', '0.000000000000000001'], [0, 18, '7', '18000000000000000000', '2.571']];
  for (const [da, db, ra, rb, hand] of cases) {
    const rows = events([ra, rb], []);
    const result = await loadPoolPriceHistory(archive(rows), POOL, {decimals: {a: da, b: db}, live: live(rows), now: NOW});
    assert.equal(result.status, 'ready');
    const [point] = result.points, {n, d} = result.priceOf(point.sample);
    assert.equal(ratioText(n, d, {significant: 4, maxPlaces: 30}), hand, `${da}/${db}`);
    assert.ok(Math.abs(point.y - Number(hand)) <= Number(hand) * 1e-3, `${da}/${db}: ${point.y}`);
    // The sample is the existing chart's: quote raw over base raw.
    assert.deepEqual([point.sample.numerator, point.sample.denominator, point.sample.kind, point.sample.event], [rb, ra, 'change', 'pool_created']);
  }
  // The drawing figure is exact to the last digit a Number holds.
  const rows = events(['3', '1'], []);
  assert.equal((await loadPoolPriceHistory(archive(rows), POOL, {decimals: {a: 0, b: 0}, live: live(rows), now: NOW})).points[0].y, 1 / 3);
  // The other side priced: one whole B in A.
  const pair = events(['2000000', '5000000'], []);
  const other = await loadPoolPriceHistory(archive(pair), POOL, {decimals: {a: 6, b: 6}, base: 'b', live: live(pair), now: NOW});
  assert.equal(other.points[0].y, 0.4);
  assert.deepEqual([other.value.samples[0].numerator, other.value.samples[0].denominator], ['2000000', '5000000']);
  // Decimals that are not a token's give no chart.
  for (const decimals of [null, {a: 6}, {a: 6, b: -1}, {a: 6, b: 256}, {a: 6, b: 1.5}])
    assert.equal(await loadPoolPriceHistory(archive(pair), POOL, {decimals, live: live(pair), now: NOW}), null);
  assert.equal(await loadPoolPriceHistory(archive(pair), POOL, {decimals: {a: 6, b: 6}, base: 'c', now: NOW}), null);
});

test('the chart runs to now only when the replay ends on the live reserves; otherwise it ends at its last block', async () => {
  const rows = events(['1000000', '1000000'], [['swap', 'a', '1000', '996'], ['liquidity_added', null, '500', '500'], ['swap', 'b', '200', '199']]);
  const options = {decimals: {a: 6, b: 6}, now: NOW};
  const matched = await loadPoolPriceHistory(archive(rows), POOL, {...options, live: live(rows)});
  assert.deepEqual(matched.ending, {complete: true, throughSlot: 103, reason: 'live', completeThroughSlot: null});
  assert.equal(matched.value.toMs, NOW);
  assert.equal(matched.value.fromMs, T1);
  assert.deepEqual(matched.value.samples.map(sample => sample.event), ['pool_created', 'swap', 'liquidity_added', 'swap']);
  assert.deepEqual(Object.keys(matched.value).sort(), ['fromMs', 'range', 'recordedIncluded', 'recordingSinceMs', 'samples', 'seededThroughMs', 'thinned', 'toMs']);
  assert.deepEqual(Object.keys(matched.value.samples[0]).sort(), ['blockHash', 'circulatingRaw', 'denominator', 'event', 'feeBps', 'gapBefore', 'kind',
    'marketCapQuoteRaw', 'numerator', 'reserveA', 'reserveB', 'signature', 'slot', 'source', 'timeMs', 'totalLpShares']);
  assert.ok(Object.isFrozen(matched) && Object.isFrozen(matched.points) && Object.isFrozen(matched.value.samples[1]));
  // The node has moved on (a trade the archive has not replayed yet), or no live reserves were given, or they are an old copy.
  for (const reserves of [{...live(rows), reserve_b: live(rows).reserve_b + 1n}, null, {...live(rows), stale: true}, {reserve_a: 'x', reserve_b: '1'}]) {
    const behind = await loadPoolPriceHistory(archive(rows), POOL, {...options, live: reserves});
    assert.deepEqual(behind.ending, {complete: false, throughSlot: 103, reason: 'behind', completeThroughSlot: null});
    assert.equal(behind.value.toMs, T1 + 3 * DAY);
    assert.equal(behind.points.length, 4);
  }
  // The other spelling of live reserves (poolShape's) works too.
  const shaped = await loadPoolPriceHistory(archive(rows), POOL, {...options, live: {reserveA: rows.at(-1).reserve_a, reserveB: rows.at(-1).reserve_b}});
  assert.equal(shaped.ending.complete, true);
});

test('a replay that waits for an outcome or has stopped ends the chart at its last written block, even on the live reserves', async () => {
  const rows = events(['1000000', '1000000'], [['swap', 'a', '1000', '996']]);
  for (const [replay, reason] of [[{status: 'waiting', through_slot: 101, waiting_signature: sig(9), stopped_reason: null}, 'waiting'],
    [{status: 'stopped', through_slot: 101, waiting_signature: null, stopped_reason: 'unknown_method'}, 'stopped']]) {
    const result = await loadPoolPriceHistory(archive(rows, {replay}), POOL, {decimals: {a: 6, b: 6}, live: live(rows), now: NOW});
    assert.deepEqual(result.ending, {complete: false, throughSlot: 101, reason, completeThroughSlot: null});
    assert.equal(result.value.toMs, T1 + DAY);
  }
  // Nothing written yet: a waiting or running replay says nothing; a stopped one, or none at all, has no past prices.
  const empty = replay => loadPoolPriceHistory(archive([], {replay}), POOL, {decimals: {a: 6, b: 6}, now: NOW});
  assert.equal(await empty({status: 'waiting', through_slot: null}), null);
  assert.equal(await empty({status: 'running', through_slot: null}), null);
  assert.deepEqual(await empty({status: 'stopped', through_slot: null, stopped_reason: 'not_created'}), {status: 'not-replayable'});
  // No replay at all is "not available" only once the archive has read the block the pool was made in.
  const none = (tip, createdSlot) => loadPoolPriceHistory(archive([], {replay: null, tip}), POOL, {decimals: {a: 6, b: 6}, now: NOW, createdSlot});
  assert.deepEqual(await none(500, 400), {status: 'not-replayable'});
  assert.deepEqual(await none(400, 400), {status: 'not-replayable'});
  // Events with no replay state, or one of another kind, are not believed.
  assert.equal(await loadPoolPriceHistory(archive(rows, {replay: null}), POOL, {decimals: {a: 6, b: 6}, now: NOW}), null);
  assert.equal(await loadPoolPriceHistory(archive(rows, {replay: {status: 'paused'}}), POOL, {decimals: {a: 6, b: 6}, now: NOW}), null);
});

test('an archive that is not ready, not deployed, has no token routes or answers null gives no chart and asks nothing more', async () => {
  const rows = events(['1000000', '1000000'], []), options = {decimals: {a: 6, b: 6}, live: live(rows), now: NOW};
  const off = archive(rows, {available: false});
  assert.equal(await loadPoolPriceHistory(off, POOL, options), null);
  assert.deepEqual(off.asked, [], 'no token routes: nothing is asked');
  for (const answer of [() => ({notReady: {through: 50, tip: 120}}), () => null, () => ({data: 'rows'}), () => ({data: [{slot: 1}], next: null, replay: null}),
    () => { throw new Error('boom'); }]) {
    const client = archive(rows, {answer});
    assert.equal(await loadPoolPriceHistory(client, POOL, options), null);
    assert.equal(client.asked.length, 1);
  }
  // The real client of an older archive (no token routes): null, and no request.
  const {createHistoryClient} = await import('../src/history-client.mjs');
  const requests = [];
  const older = createHistoryClient('mainnet', {cacheStorage: null, fetchImpl: async path => { requests.push(path);
    return new Response(JSON.stringify({error: {code: 'not_deployed'}}), {status: 404, headers: {'content-type': 'application/json'}}); }});
  assert.equal(await loadPoolPriceHistory(older, POOL, options), null);
  assert.ok(requests.every(path => !path.includes('/pool/')), requests.join(' '));
  const testnet = createHistoryClient('testnet', {cacheStorage: null, fetchImpl: async path => { requests.push(path); throw new Error('asked'); }});
  const count = requests.length;
  assert.equal(await loadPoolPriceHistory(testnet, POOL, options), null);
  assert.equal(requests.length, count);
  // A pool ID the archive cannot hold, or no client, asks nothing.
  for (const id of ['', 'a b', 'x'.repeat(129), null]) assert.equal(await loadPoolPriceHistory(archive(rows), id, options), null);
  assert.equal(await loadPoolPriceHistory(null, POOL, options), null);
  assert.equal(await loadPoolPriceHistory({}, POOL, options), null);
});

test('a prices page kept from an earlier visit is no chart: as if the archive had not answered, and asked again next time', async () => {
  const rows = events(['1000000', '1000000'], [['swap', 'a', '1000', '996']]), options = {decimals: {a: 6, b: 6}, live: live(rows), now: NOW};
  const page = stale => ({data: [...rows].reverse(), next: null, coverage: {tip: {slot: 500}, ...(stale ? {stale: true, snapshot_age_ms: 7 * DAY} : {})},
    replay: {status: 'running', through_slot: rows.at(-1).slot}});
  assert.equal((await loadPoolPriceHistory(archive(rows, {answer: () => page(false)}), POOL, options)).status, 'ready');
  const kept = archive(rows, {answer: () => page(true)});
  assert.equal(await loadPoolPriceHistory(kept, POOL, options), null);
  // Not even "not available" from a kept page with no replay.
  const none = archive(rows, {answer: () => ({...page(true), data: [], replay: null})});
  assert.equal(await loadPoolPriceHistory(none, POOL, {...options, createdSlot: 100}), null);
  // A later page kept from earlier ends the read where the fresh pages end.
  const steps = Array.from({length: 3}, () => ['swap', 'a', '1000', '990']);
  const longer = events(['10000000', '10000000'], steps), newest = [...longer].reverse();
  const mixed = archive(longer, {answer: cursor => cursor === null
    ? {data: newest.slice(0, 2), next: 'p2', coverage: {tip: {slot: 500}}, replay: {status: 'running', through_slot: 103}}
    : {data: newest.slice(2), next: null, coverage: {tip: {slot: 500}, stale: true}, replay: {status: 'running', through_slot: 103}}});
  const cut = await loadPoolPriceHistory(mixed, POOL, {...options, live: live(longer), maxPages: 4});
  assert.equal(cut.status, 'ready');
  assert.equal(cut.olderLeftOut, true);
  assert.equal(cut.value.samples.length, 2);
  // The store keeps no minute for it: the next chart asks again.
  let stale = true, clock = NOW;
  const client = archive(rows, {answer: () => page(stale)});
  const store = createPriceHistory({now: () => clock, historyClient: client});
  assert.equal(await store.pool(POOL, options), null);
  stale = false;
  assert.equal((await store.pool(POOL, options)).status, 'ready');
  assert.equal(client.asked.length, 2);
});

test('events that do not follow one another are refused whole, never drawn', async () => {
  const good = events(['1000000', '1000000'], [['swap', 'a', '1000', '996'], ['liquidity_added', null, '10', '10']]);
  const options = {decimals: {a: 6, b: 6}, now: NOW};
  assert.equal((await loadPoolPriceHistory(archive(good), POOL, options)).status, 'ready');
  const variants = [
    rows => { rows[1].reserve_a = '1000999'; },              // the side paid in did not grow by what was paid
    rows => { rows[1].reserve_b = '1000001'; },              // the other side grew in a swap
    rows => { rows[1].side = 'c'; },
    rows => { rows[1].amount_in = '0'; },
    rows => { rows[2].reserve_a = '1'; },                    // liquidity added made the pool smaller
    rows => { rows[2].kind = 'pool_created'; },              // created twice
    rows => { rows[1].reserve_b = '0'; },
    rows => { rows[1].reserve_a = '18446744073709551616'; },
    rows => { rows[2].kind = 'liquidity_removed'; },
    rows => { rows[1].block_time_ms = T1 - 1; },             // time runs backwards
    rows => { rows[1].signature = 'not a signature'; },
    rows => { rows[2].slot = 100; },                         // order broken
  ];
  for (const change of variants) {
    const rows = structuredClone(good); change(rows);
    assert.equal(await loadPoolPriceHistory(archive(rows), POOL, options), null, String(change));
  }
});

test('a pool chart reads one prices page of 500 by default, at most four when a page asks, and says that older events were left out', async () => {
  const steps = Array.from({length: 2600}, (_, index) => index % 2 ? ['swap', 'b', '1000', '990'] : ['swap', 'a', '1000', '990']);
  const rows = events(['10000000000', '10000000000'], steps, {every: 60_000});
  const options = {decimals: {a: 6, b: 6}, live: live(rows), now: NOW};
  const one = archive(rows), single = await loadPoolPriceHistory(one, POOL, options);
  assert.deepEqual(one.asked.map(([, cursor]) => cursor), [null]);
  assert.deepEqual([single.olderLeftOut, single.pagesRead, single.points.length], [true, 1, 500]);
  const client = archive(rows);
  const result = await loadPoolPriceHistory(client, POOL, {...options, maxPages: 4});
  assert.deepEqual(client.asked.map(([, cursor]) => cursor), [null, 'p500', 'p1000', 'p1500']);
  assert.deepEqual([result.olderLeftOut, result.pagesRead, result.points.length], [true, 4, 2000]);
  assert.equal(result.value.samples[0].slot, rows.at(-2000).slot);
  assert.equal(result.ending.complete, true);
  // Never more than four, whatever is asked; a read on its own reads one page too.
  const many = archive(rows);
  await loadPoolPriceHistory(many, POOL, {...options, maxPages: 50});
  assert.equal(many.asked.length, 4);
  const plain = archive(rows);
  assert.equal((await readPoolEvents(plain, POOL)).pagesRead, 1);
  assert.equal(plain.asked.length, 1);
  // A whole short history reads one page and leaves nothing out.
  const short = await loadPoolPriceHistory(archive(rows.slice(0, 300)), POOL, {...options, live: live(rows.slice(0, 300))});
  assert.deepEqual([short.olderLeftOut, short.pagesRead, short.points.length], [false, 1, 300]);
  // A later page that does not answer, or does not continue the one before it, keeps what was read.
  const firstPage = () => ({data: [...rows].reverse().slice(0, 500), next: 'p500', coverage: {}, replay: {status: 'running'}});
  const failing = archive(rows, {answer: cursor => cursor === null ? firstPage() : null});
  const kept = await loadPoolPriceHistory(failing, POOL, {...options, maxPages: 4});
  assert.deepEqual([kept.points.length, kept.olderLeftOut], [500, true]);
  const repeating = archive(rows, {answer: firstPage});
  const again = await loadPoolPriceHistory(repeating, POOL, {...options, maxPages: 4});
  assert.deepEqual([again.points.length, again.olderLeftOut, repeating.asked.length], [500, true, 2]);
  // The pool's creation can never have anything older than it.
  const created = archive(rows, {answer: () => ({data: [...rows.slice(0, 500)].reverse(), next: 'p500', coverage: {}, replay: {status: 'running'}})});
  assert.equal(await loadPoolPriceHistory(created, POOL, {...options, maxPages: 1}), null);
});

test('an event with no block time is left out, and the step across it is drawn as unknown', async () => {
  const rows = events(['1000000', '1000000'], [['swap', 'a', '1000', '996'], ['swap', 'a', '1000', '994']]);
  rows[1].block_time_ms = null;
  const result = await loadPoolPriceHistory(archive(rows), POOL, {decimals: {a: 6, b: 6}, live: live(rows), now: NOW});
  assert.deepEqual(result.value.samples.map(sample => [sample.slot, sample.gapBefore]), [[100, false], [102, true]]);
  assert.equal(result.ending.complete, true);
  // The newest one with no time: the chart cannot reach the live reserves, so it ends at the last block it can place.
  const late = events(['1000000', '1000000'], [['swap', 'a', '1000', '996']]);
  late[1].block_time_ms = null;
  const ended = await loadPoolPriceHistory(archive(late), POOL, {decimals: {a: 6, b: 6}, live: live(late), now: NOW});
  assert.deepEqual(ended.ending, {complete: false, throughSlot: 100, reason: 'behind', completeThroughSlot: null});
});

test('ranges cut one read: the price in force when the range begins comes first, and an ended chart older than the range is empty', async () => {
  const rows = events(['1000000', '1000000'], [['swap', 'a', '1000', '996'], ['swap', 'a', '1000', '994']], {from: NOW - 50 * DAY, every: 15 * DAY});
  const options = {decimals: {a: 6, b: 6}, now: NOW};
  const read = await readPoolEvents(archive(rows), POOL);
  const week = poolPriceHistory(read, {...options, live: live(rows), range: '7d'});
  assert.deepEqual([week.value.fromMs, week.value.toMs, week.value.samples.map(sample => sample.slot)], [NOW - 7 * DAY, NOW, [102]]);
  assert.equal(week.points[0].x, NOW - 7 * DAY);
  const month = poolPriceHistory(read, {...options, live: live(rows), range: '30d'});
  assert.deepEqual(month.value.samples.map(sample => sample.slot), [101, 102]);
  assert.deepEqual(poolPriceHistory(read, {...options, live: live(rows), range: 'all'}).value.samples.map(sample => sample.slot), [100, 101, 102]);
  const ended = poolPriceHistory(read, {...options, range: '7d'});
  assert.deepEqual([ended.value.samples.length, ended.ending.throughSlot, ended.value.fromMs, ended.value.toMs], [0, 102, NOW - 20 * DAY, NOW - 20 * DAY]);
  assert.equal(poolPriceHistory(read, {...options, range: '1y'}), null);
  assert.equal(poolPriceHistory(null, options), null);
});

test('createPriceHistory keeps each pool\'s archive read for a minute, so another range asks nothing again', async () => {
  let clock = NOW;
  const rows = events(['1000000', '1000000'], [['swap', 'a', '1000', '996']]), client = archive(rows);
  const store = createPriceHistory({fetchImpl: async () => { throw new Error('not asked'); }, now: () => clock, historyClient: client});
  const options = {decimals: {a: 6, b: 6}, live: live(rows)};
  const [first, together] = await Promise.all([store.pool(POOL, options), store.pool(POOL, {...options, range: '7d'})]);
  assert.equal(first.status, 'ready');
  assert.equal(together.value.range, '7d');
  assert.equal(client.asked.length, 1, 'two charts at once share one read');
  await store.pool(POOL, {...options, range: '30d'});
  assert.equal(client.asked.length, 1);
  clock += 61_000;
  await store.pool(POOL, options);
  assert.equal(client.asked.length, 2);
  // An archive that could not answer is asked again the next time.
  let calls = 0;
  const flaky = createPriceHistory({now: () => clock, historyClient: archive(rows, {answer: () => (calls++ ? {data: [...rows].reverse(), next: null, coverage: {}, replay: {status: 'running'}} : null)})});
  assert.equal(await flaky.pool(POOL, options), null);
  assert.equal((await flaky.pool(POOL, options)).status, 'ready');
  // Without a history client there is no pool chart, and the XRS history is unchanged.
  const plain = createPriceHistory({fetchImpl: async () => { throw new Error('offline'); }, now: () => clock});
  assert.equal(await plain.pool(POOL, options), null);
  assert.equal(await plain.load('all'), null);
  // At most eight pools are kept.
  const wide = archive(rows), kept = createPriceHistory({now: () => clock, historyClient: wide});
  for (let index = 0; index < 9; index++) await kept.pool('pool_' + index, options);
  await kept.pool('pool_0', options);
  assert.equal(wide.asked.length, 10);
  await kept.pool('pool_8', options);
  assert.equal(wide.asked.length, 10);
});

test('a pool the archive has not reached yet is never called "not available": nothing is said until its creation is read', async () => {
  const options = {decimals: {a: 6, b: 6}, now: NOW};
  const none = (tip, createdSlot) => loadPoolPriceHistory(archive([], {replay: null, tip}), POOL, {...options, createdSlot});
  // Made at block 900, the archive at block 850: a launchpad pool opened seconds after it was made.
  assert.equal(await none(850, 900), null);
  // The block it was made in is not known, or the archive did not say where its tip is.
  for (const createdSlot of [null, undefined, -1, 1.5, '900']) assert.equal(await none(1000, createdSlot), null, String(createdSlot));
  assert.equal(await none(null, 900), null);
  // Once the archive has read that block, a pool it knows no replay of has no past prices.
  assert.deepEqual(await none(900, 900), {status: 'not-replayable'});
  // A replay stopped before its first event needs no block: the archive has read the pool's creation.
  assert.deepEqual(await loadPoolPriceHistory(archive([], {replay: {status: 'stopped', through_slot: null}}), POOL, options), {status: 'not-replayable'});
  // The tip is the first page's: a later page cannot move it.
  const read = await readPoolEvents(archive([], {replay: null, tip: 1234}), POOL);
  assert.equal(read.tipSlot, 1234);
});

test('a chart that starts after the pool\'s creation says from which block, for "All" and for any range that reaches back past it', async () => {
  const steps = Array.from({length: 700}, (_, index) => index % 2 ? ['swap', 'b', '1000', '990'] : ['swap', 'a', '1000', '990']);
  const rows = events(['10000000000', '10000000000'], steps, {from: NOW - 701 * 600_000, every: 600_000});
  const options = {decimals: {a: 6, b: 6}, live: live(rows), now: NOW};
  const cut = await loadPoolPriceHistory(archive(rows), POOL, options);
  assert.equal(cut.olderLeftOut, true);
  assert.deepEqual(cut.start, {complete: false, fromSlot: rows.at(-500).slot, fromKind: 'swap'});
  assert.equal(cut.value.samples[0].slot, cut.start.fromSlot);
  assert.ok(Object.isFrozen(cut.start));
  // The 500 newest events span about 3.5 days, up to now: a 7-day range reaches back past them, too.
  assert.equal((await loadPoolPriceHistory(archive(rows), POOL, {...options, range: '7d'})).start.complete, false);
  // A whole history starts at the pool's creation.
  const whole = await loadPoolPriceHistory(archive(rows), POOL, {...options, maxPages: 2});
  assert.deepEqual(whole.start, {complete: true, fromSlot: 100, fromKind: 'pool_created'});
  // A range that the events read cover in full needs no words, even when older ones were left out.
  const recent = events(['10000000000', '10000000000'], steps, {from: NOW - 700 * 3_600_000, every: 3_600_000});
  const week = await loadPoolPriceHistory(archive(recent), POOL, {...options, live: live(recent), range: '7d'});
  assert.deepEqual([week.olderLeftOut, week.start.complete], [true, true]);
});

test('createPriceHistory keeps a read under the pool and the pages it was asked for, so a longer ask is never given a shorter read', async () => {
  const steps = Array.from({length: 700}, (_, index) => index % 2 ? ['swap', 'b', '1000', '990'] : ['swap', 'a', '1000', '990']);
  const rows = events(['10000000000', '10000000000'], steps, {every: 60_000}), client = archive(rows);
  const store = createPriceHistory({now: () => NOW, historyClient: client});
  const options = {decimals: {a: 6, b: 6}, live: live(rows)};
  const tokenPage = await store.pool(POOL, {...options, maxPages: 1});
  assert.deepEqual([tokenPage.pagesRead, tokenPage.olderLeftOut], [1, true]);
  const poolPage = await store.pool(POOL, {...options, maxPages: 4});
  assert.deepEqual([poolPage.pagesRead, poolPage.olderLeftOut, poolPage.points.length], [2, false, 701]);
  assert.equal(client.asked.length, 3);
  // Each ask is still kept for a minute; an ask over four pages is the four-page read.
  await store.pool(POOL, {...options, maxPages: 1});
  await store.pool(POOL, options);
  await store.pool(POOL, {...options, maxPages: 50});
  assert.equal(client.asked.length, 3);
});

test('the side priced as base swaps the decimals, and a swap that also grows the side paid out is refused', async () => {
  const {ratioText} = await import('../src/token-value.mjs');
  // A has 9 decimals, B has 6: 2,466.055199338 A against 35.101886 B. One whole B is 70.254... A by hand.
  const rows = events(['2466055199338', '35101886'], []);
  const result = await loadPoolPriceHistory(archive(rows), POOL, {decimals: {a: 9, b: 6}, base: 'b', live: live(rows), now: NOW});
  const {n, d} = result.priceOf(result.points[0].sample);
  assert.equal(ratioText(n, d, {significant: 4, maxPlaces: 30}), '70.25');
  assert.ok(Math.abs(result.points[0].y - 2466.055199338 / 35.101886) < 1e-9);
  // The last event is the bad one, so nothing after it could refuse the read in its place.
  for (const side of ['a', 'b']) {
    const swap = events(['1000000', '1000000'], [['swap', side, '1000', '0']]);
    const good = await loadPoolPriceHistory(archive(swap), POOL, {decimals: {a: 6, b: 6}, now: NOW});
    assert.equal(good.status, 'ready');
    const bent = structuredClone(swap);
    bent[1][side === 'a' ? 'reserve_b' : 'reserve_a'] = '1000001';
    assert.equal(await loadPoolPriceHistory(archive(bent), POOL, {decimals: {a: 6, b: 6}, now: NOW}), null, side);
  }
});

test('a confirmed swap of nothing is a step with no change, drawn like any other; one that moves the reserves is refused', async () => {
  // The archive writes a confirmed swap of 0 (with a minimum output of 0) with both reserves as they were.
  const rows = events(['1000000', '500000'], [['swap', 'a', '1000', '499'], ['swap', 'b', '0', '0']]);
  assert.equal(rows.at(-1).amount_in, '0');
  assert.equal(rows.at(-1).reserve_b, rows.at(-2).reserve_b);
  const read = await readPoolEvents(archive(rows), POOL);
  assert.ok(read, 'the read stands');
  assert.equal(read.events.length, 3);
  const result = await loadPoolPriceHistory(archive(rows), POOL, {decimals: {a: 6, b: 6}, live: live(rows), now: NOW});
  assert.equal(result.status, 'ready');
  assert.equal(result.ending.reason, 'live');
  // A swap of nothing that still moved a reserve does not follow, on either side.
  for (const [key, value] of [['reserve_a', '1001001'], ['reserve_b', '499502']]) {
    const bent = structuredClone(rows); bent.at(-1)[key] = value;
    assert.equal(await readPoolEvents(archive(bent), POOL), null, key);
  }
});

// ---- The last 24 hours, and launch pools proven from the node's figures ----
const TIP = 5000;
/** A first prices page with the last 24 hours, as the archive gives it at level 2. */
function dayArchive(rows, {replay = {status: 'running', through_slot: TIP, waiting_signature: null, stopped_reason: null}, recent = {}, complete = TIP,
  stale = false, snapshot = TIP} = {}) {
  const base = {since_slot: 4000, through_slot: TIP, through_ms: NOW - 9000, swaps: 412, unknown: 0,
    open: {slot: 3990, reserve_a: '1000', reserve_b: '500'}};
  return {asked: [], tokenRoutesAvailable: async () => true,
    async poolPrices(pool, cursor = null) {
      this.asked.push([pool, cursor]);
      return {data: [...rows].reverse(), next: null, coverage: {tip: {slot: TIP}, ...(stale ? {stale: true} : {})}, snapshot_tip: {slot: snapshot, hash: 'b'.repeat(64)},
        replay, complete_through_slot: complete, recent: recent === null ? null : {...base, ...recent}};
    }};
}
// Reserves now: the quote side (b) went from 500 to 595 against an unchanged token side: up 19%.
const LIVE_UP = {reserve_a: '1000', reserve_b: '595', fee_bps: 30, is_active: true};
const dayOf = async (client, options = {}) => poolDay(await readPoolEvents(client, POOL), {live: LIVE_UP, base: 'a', now: NOW, ...options});

test('the last 24 hours: the trade count and the change in the pool, each only when every gate holds', async () => {
  const rows = events(['1000', '500'], [['swap', 'b', '95', '0']]);
  const good = await dayOf(dayArchive(rows));
  // The count says the block it is counted up to: the answer's own tip.
  assert.deepEqual(good.trades, {count: 412, more: false, throughSlot: TIP});
  assert.deepEqual(good.change, {direction: 'up', percent: 19n, less: false, more: false});
  assert.ok(Object.isFrozen(good));
  // Each gate of the count, one at a time: nothing at all is said.
  for (const [name, client, options] of [
    ['no recent', dayArchive(rows, {recent: null})],
    ['an outcome not known', dayArchive(rows, {recent: {unknown: 1}})],
    ['a kept copy', dayArchive(rows, {stale: true})],
    ['through is not the answer\'s tip', dayArchive(rows, {recent: {through_slot: TIP - 1}})],
    ['the tip\'s time 300,001 ms ahead of the clock', dayArchive(rows, {recent: {through_ms: NOW + 300_001}})],
    ['the tip\'s time 300,001 ms behind the clock', dayArchive(rows, {recent: {through_ms: NOW - 300_001}})],
  ]) assert.deepEqual(await dayOf(client, options), {trades: null, change: null}, name);
  // Exactly 300,000 ms off is still the last 24 hours.
  assert.equal((await dayOf(dayArchive(rows, {recent: {through_ms: NOW - 300_000}}))).trades.count, 412);
  // Each gate of the change alone: the count stays.
  for (const [name, client, options] of [
    ['a replay that waits', dayArchive(rows, {replay: {status: 'waiting', through_slot: 4900, waiting_signature: null, stopped_reason: null}})],
    ['a replay stopped (a launch pool not proven)', dayArchive([], {replay: {status: 'stopped', through_slot: null, waiting_signature: null, stopped_reason: 'no_deploy'}, complete: null})],
    ['calls not yet replayed', dayArchive(rows, {complete: TIP - 1})],
    ['no start price', dayArchive(rows, {recent: {open: null}})],
    ['live reserves a kept copy', dayArchive(rows), {live: {...LIVE_UP, stale: true}}],
    ['no live reserves', dayArchive(rows), {live: null}],
    ['a live reserve of 0', dayArchive(rows), {live: {...LIVE_UP, reserve_a: '0'}}],
  ]) {
    const day = await dayOf(client, options);
    assert.deepEqual(day.trades, {count: 412, more: false, throughSlot: TIP}, name);
    assert.equal(day.change, null, name);
  }
  // A pool whose newest event is behind the live reserves still gets the change: it is measured against the node now.
  assert.equal((await dayOf(dayArchive(events(['1000', '500'], [])))).change.percent, 19n);
  // The other side priced: the token is b, quoted in a. 500 b for 1000 a, then 500 b for 1000 a × 500/595.
  const other = await dayOf(dayArchive(rows), {base: 'b'});
  assert.deepEqual([other.change.direction, other.change.percent], ['down', 15n]);
  // Past the archive's cap; no trade and no change says only that there was no trade.
  assert.deepEqual((await dayOf(dayArchive(rows, {recent: {swaps: 10_001}}))).trades, {count: 10_000, more: true, throughSlot: TIP});
  const quiet = await dayOf(dayArchive(rows, {recent: {swaps: 0}}), {live: {...LIVE_UP, reserve_b: '500'}});
  assert.deepEqual(quiet, {trades: {count: 0, more: false, throughSlot: TIP}, change: null});
  // Trades with the price back where it was: "No change".
  assert.equal((await dayOf(dayArchive(rows), {live: {...LIVE_UP, reserve_b: '500'}})).change.direction, 'none');
  // Anything that is not a read is nothing.
  for (const read of [null, {}, {recent: 'x'}]) assert.deepEqual(poolDay(read, {live: LIVE_UP, now: NOW}), {trades: null, change: null});
  assert.deepEqual(poolDay(await readPoolEvents(dayArchive(rows), POOL), {live: LIVE_UP, base: 'c', now: NOW}), {trades: null, change: null});
});

test('the chart and the last 24 hours of one pool share one read', async () => {
  const rows = events(['1000', '500'], [['swap', 'b', '95', '0']]);
  const client = dayArchive(rows);
  const store = createPriceHistory({historyClient: client, now: () => NOW});
  const [chart, day] = await Promise.all([store.pool(POOL, {decimals: {a: 0, b: 0}, live: LIVE_UP}), store.day(POOL, {live: LIVE_UP, base: 'a'})]);
  assert.equal(chart.status, 'ready');
  assert.equal(day.trades.count, 412);
  assert.equal((await store.day(POOL, {live: LIVE_UP})).change.percent, 19n);
  assert.equal(client.asked.length, 1);
  assert.equal(await store.day('bad id'), null);
  assert.equal(await createPriceHistory({now: () => NOW}).day(POOL), null);
});

test('a read keeps what its first page says about the pool: the last 24 hours, how far it is complete, and its own tip', async () => {
  const rows = events(['1000', '500'], [['swap', 'b', '95', '0']]);
  const read = await readPoolEvents(dayArchive(rows, {complete: 4990, snapshot: 4995, recent: {through_slot: 4995}}), POOL);
  assert.deepEqual([read.completeThroughSlot, read.snapshotSlot, read.stale, read.recent.swaps], [4990, 4995, false, 412]);
  const result = poolPriceHistory(read, {decimals: {a: 0, b: 0}, live: LIVE_UP, now: NOW});
  assert.equal(result.ending.completeThroughSlot, 4990);
  assert.equal(result.launch, null);
  // An archive before these fields: none of them, and the chart as before.
  const older = await readPoolEvents(archive(rows), POOL);
  assert.deepEqual([older.recent, older.completeThroughSlot], [null, null]);
  assert.equal(poolPriceHistory(older, {decimals: {a: 0, b: 0}, live: live(rows), now: NOW}).ending.completeThroughSlot, null);
});

/** Events of a launch pool proven from after its creation: its earliest exact figures, then trades. */
function laterEvents() {
  const rows = events(['1000', '500'], [['swap', 'b', '10', '19'], ['swap', 'a', '30', '15']]).slice(1);
  rows[0] = {...rows[0], kind: 'first_known', amount_in: null, side: null, signature: null};
  return rows;
}
const START = {from: 'later', from_slot: 101, checked_through_slot: 4900, launch_id: 'demo_launch'};

test('a launch pool proven from after its creation starts at its earliest exact figures and never claims its whole life', async () => {
  const rows = laterEvents();
  const replay = {status: 'running', through_slot: 102, waiting_signature: null, stopped_reason: null, start: START, waiting_for: null};
  for (const range of ['all', '90d']) {
    const result = await loadPoolPriceHistory(archive(rows, {replay}), POOL, {decimals: {a: 0, b: 0}, live: live(rows), now: NOW, range});
    assert.equal(result.status, 'ready', range);
    assert.deepEqual(result.start, {complete: false, fromSlot: 101, fromKind: 'first_known'}, range);
    assert.equal(result.points[0].sample.event, 'first_known', range);
    assert.equal(result.points[0].sample.signature, null, range);
    assert.deepEqual(result.launch, {from: 'later', fromSlot: 101, checkedThroughSlot: 4900, launchId: 'demo_launch'}, range);
  }
  // A range that starts after the earliest figures reaches back to nothing older: nothing to say.
  const week = await loadPoolPriceHistory(archive(rows, {replay}), POOL, {decimals: {a: 0, b: 0}, live: live(rows), now: T1 + 9 * DAY, range: '7d'});
  assert.equal(week.start.complete, true);
  // Proven from its creation: the whole life, and the creation row has no transaction.
  const created = events(['1000', '500'], [['swap', 'b', '10', '19']]);
  created[0] = {...created[0], signature: null};
  const whole = await loadPoolPriceHistory(archive(created, {replay: {...replay, start: {...START, from: 'creation', from_slot: 100}}}), POOL,
    {decimals: {a: 0, b: 0}, live: live(created), now: NOW});
  assert.deepEqual([whole.start.complete, whole.launch.from], [true, 'creation']);
  // The earliest figures are the oldest event: one that is not, one with a transaction, or one with older pages after it is refused.
  const notOldest = [...rows]; notOldest[1] = {...notOldest[1], kind: 'first_known', signature: null, amount_in: null, side: null};
  assert.equal(await readPoolEvents(archive(notOldest, {replay}), POOL), null);
  const signed = [...rows]; signed[0] = {...signed[0], signature: sig(3)};
  assert.equal(await readPoolEvents(archive(signed, {replay}), POOL), null);
  assert.equal((await readPoolEvents(archive(rows, {replay, size: 1}), POOL, {maxPages: 1})).events[0].kind, 'swap');
  const paged = archive(rows, {replay, size: 1});
  assert.equal((await readPoolEvents(paged, POOL, {maxPages: 4})).events[0].kind, 'first_known');
});

test('a launch pool waiting for the node\'s figures ends at its last checked trade and says why; one still being checked shows nothing of its past', async () => {
  const rows = laterEvents();
  const waiting = {status: 'waiting', through_slot: 102, waiting_signature: null, stopped_reason: null, start: START, waiting_for: 'check'};
  const result = await loadPoolPriceHistory(archive(rows, {replay: waiting}), POOL, {decimals: {a: 0, b: 0}, live: live(rows), now: NOW});
  assert.deepEqual([result.ending.complete, result.ending.reason, result.ending.throughSlot], [false, 'check', 102]);
  // Waiting for an outcome keeps its own reason.
  const outcome = await loadPoolPriceHistory(archive(rows, {replay: {...waiting, waiting_for: 'outcome'}}), POOL, {decimals: {a: 0, b: 0}, live: live(rows), now: NOW});
  assert.equal(outcome.ending.reason, 'waiting');
  // Not proven yet: "being checked", never "not available", and nothing drawn even if events came with it.
  const checking = {status: 'stopped', through_slot: null, waiting_signature: null, stopped_reason: 'not_proven', start: null, waiting_for: null};
  for (const data of [[], rows]) {
    const answer = await loadPoolPriceHistory(archive(data, {replay: checking}), POOL, {decimals: {a: 0, b: 0}, now: NOW});
    assert.deepEqual(answer, {status: 'checking'});
  }
  // A pool that cannot be proven keeps today's answer.
  for (const reason of ['no_deploy', 'node_disagrees'])
    assert.deepEqual(await loadPoolPriceHistory(archive([], {replay: {...checking, stopped_reason: reason}}), POOL, {decimals: {a: 0, b: 0}, now: NOW}),
      {status: 'not-replayable'}, reason);
  // A replay of the wrong shape is no answer.
  for (const bad of [{...waiting, waiting_for: 'node'}, {...waiting, start: {...START, from: 'middle'}}, {...waiting, start: {...START, launch_id: 'a b'}}])
    assert.equal(await readPoolEvents(archive(rows, {replay: bad}), POOL), null);
});

test('the history reaches the present only when every trade up to the answer\'s tip has been worked out', async () => {
  const rows = events(['1000', '500'], [['swap', 'b', '95', '0']]);
  const options = {decimals: {a: 6, b: 6}, live: live(rows), now: NOW};
  const whole = await loadPoolPriceHistory(dayArchive(rows), POOL, options);
  assert.deepEqual([whole.ending.complete, whole.ending.reason], [true, 'live']);
  // A trade at the tip is not worked out yet, though the node's reserves still equal the newest event.
  const short = await loadPoolPriceHistory(dayArchive(rows, {complete: TIP - 1}), POOL, options);
  assert.deepEqual([short.ending.complete, short.ending.reason, short.ending.completeThroughSlot], [false, 'behind', TIP - 1]);
  // An answer without the figure is judged on the live reserves alone.
  const without = await loadPoolPriceHistory(dayArchive(rows, {complete: null}), POOL, options);
  assert.equal(without.ending.complete, true);
});

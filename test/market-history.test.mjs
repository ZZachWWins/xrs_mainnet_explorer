// Synthetic store, real seed. Covers the price history function: the four ranges,
// the join of the replayed past with the recorded months, thinning that keeps every
// change, the refusals, and the answer from the seed alone when Blobs fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import SEED from '../data/price-seed.json' with {type: 'json'};
import {createMarketHistoryFunction, thin} from '../netlify/functions/market-history.mjs';
import {monthKey, samePrice} from '../src/market-samples.mjs';
import {readPriceHistory} from '../src/price-history.mjs';

const HOUR = 3_600_000, MINUTE = 60_000, DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const HASH = 'b'.repeat(64);
const LAST = SEED.entries.at(-1);
const sample = (time, {a = LAST.reserve_a, b = LAST.reserve_b, kind = 'heartbeat', slot = 192000 + Math.floor((time - Date.UTC(2026, 10, 30)) / 3200)} = {}) =>
  ({observed_at_ms: time, kind, slot, block_hash: HASH, price_numerator: b, price_denominator: a, reserve_a: a, reserve_b: b,
    total_lp_shares: '9302619198', fee_bps: 30, circulating_raw: '201916255106164013', market_cap_quote_raw: null});
const monthDocument = (month, samples, since = samples[0].observed_at_ms) =>
  ({schema_version: 1, chain_id: 'xeris-mainnet-v4', pool_id: 'xrs-xusdc-mainnet-v1', month, recording_since_ms: since, samples});
function store(documents = {}) {
  const calls = [];
  const data = new Map(Object.entries(documents).map(([month, document]) => [monthKey(month), JSON.stringify(document)]));
  return {calls, data, async get(key) { calls.push(key); return data.has(key) ? new Response(data.get(key)).body : null; }};
}
// Recording began on 30 November at noon, hourly heartbeats, one swap on 15 December.
const SWAPPED = {a: '2400000000000', b: '36067000'};
function recordedMonths() {
  const november = [], december = [];
  for (let time = Date.UTC(2026, 10, 30, 12, 1); time < NOW; time += HOUR) {
    const swapped = time >= Date.UTC(2026, 11, 15, 9);
    const row = sample(time, swapped ? SWAPPED : {});
    (time < Date.UTC(2026, 11, 1) ? november : december).push(row);
  }
  november[0].kind = 'change';
  december.find(row => row.reserve_a === SWAPPED.a).kind = 'change';
  return {'2026-11': monthDocument('2026-11', november), '2026-12': monthDocument('2026-12', december, november[0].observed_at_ms)};
}
const get = (handler, query = '?range=7d', init = {}) => handler(new Request('https://explorer.example/.netlify/functions/market-history' + query, init));
async function served(response, {good = true} = {}) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://xerisweb.com');
  assert.equal(response.headers.has('access-control-allow-credentials'), false);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cache-control'), good ? 'public, max-age=60' : 'no-store');
  return response.json();
}
const changes = samples => samples.filter((row, index) => index === 0 || !samePrice(samples[index - 1], row));

test('each range joins the replayed past with the recorded months, oldest first, and passes the page\'s own checks', async () => {
  const blobs = store(recordedMonths());
  const handler = createMarketHistoryFunction({openStore: async () => blobs, now: () => NOW});
  for (const [range, span] of [['7d', 7 * DAY], ['30d', 30 * DAY], ['90d', 90 * DAY], ['all', null]]) {
    const body = await served(await get(handler, '?range=' + range));
    assert.deepEqual(Object.keys(body), ['chain_id', 'pool_id', 'range', 'from_ms', 'to_ms', 'recording_since_ms', 'seeded_through_ms', 'recorded',
      'thinned', 'xrs_decimals', 'quote_decimals', 'samples']);
    assert.equal(body.range, range); assert.equal(body.to_ms, NOW);
    assert.equal(body.from_ms, span === null ? SEED.entries[0].time_ms : NOW - span);
    assert.equal(body.recorded, 'included'); assert.equal(body.thinned, false);
    assert.equal(body.recording_since_ms, Date.UTC(2026, 10, 30, 12, 1));
    assert.equal(body.seeded_through_ms, SEED.checked.observed_at_ms);
    const history = readPriceHistory(body, range, NOW);
    assert.equal(history.samples.length, body.samples.length);
    for (let index = 1; index < body.samples.length; index++) assert.ok(body.samples[index].time_ms >= body.samples[index - 1].time_ms);
    // The first sample is the price already in force when the range begins.
    if (span !== null && body.from_ms > SEED.entries[0].time_ms) assert.ok(body.samples[0].time_ms <= body.from_ms && body.samples[1].time_ms > body.from_ms, range);
  }
  const all = await (await get(createMarketHistoryFunction({openStore: async () => store(recordedMonths()), now: () => NOW}), '?range=all')).json();
  assert.deepEqual(all.samples.slice(0, 5).map(row => [row.source, row.event, row.slot]), SEED.entries.map(entry => ['seed', entry.event, entry.slot]));
  // The first recorded sample repeats the seed's last price, so it is a heartbeat; the swap is the only recorded change.
  assert.deepEqual(changes(all.samples).map(row => row.source), ['seed', 'seed', 'seed', 'seed', 'seed', 'recorded']);
  assert.deepEqual(all.samples.filter(row => row.kind === 'change' && row.source === 'recorded').map(row => row.reserve_a), [SWAPPED.a]);
  assert.equal(all.samples[5].kind, 'heartbeat');
  const seventh = await (await get(createMarketHistoryFunction({openStore: async () => store(recordedMonths()), now: () => NOW}))).json();
  assert.equal(seventh.samples.length, 7 * 24 + 1);
  // The 7-day range reads only the months it needs, and the one before them.
  const narrow = store(recordedMonths());
  await get(createMarketHistoryFunction({openStore: async () => narrow, now: () => NOW}));
  assert.deepEqual(narrow.calls, [monthKey('2026-11'), monthKey('2026-12')]);
});

test('thinning leaves out heartbeats evenly and keeps every change point', async () => {
  const december = [];
  let a = 2_466_055_199_338n;
  for (let index = 0; index < 2800; index++) {
    const time = Date.UTC(2026, 11, 1) + index * 10 * MINUTE, change = index % 97 === 0;
    if (change) a += 1_000_000n;
    december.push(sample(time, {a: String(a), b: LAST.reserve_b, kind: change ? 'change' : 'heartbeat', slot: 200000 + index}));
  }
  const handler = createMarketHistoryFunction({openStore: async () => store({'2026-12': monthDocument('2026-12', december)}), now: () => NOW});
  const body = await served(await get(handler, '?range=all'));
  assert.equal(body.thinned, true);
  assert.equal(body.samples.length, 2000);
  readPriceHistory(body, 'all', NOW);
  const kept = new Set(body.samples.map(row => row.time_ms));
  // Every price the full list ever showed is still there, at the time it began.
  const full = [...SEED.entries.map(entry => ({time_ms: entry.time_ms, price_numerator: entry.reserve_b, price_denominator: entry.reserve_a,
    reserve_a: entry.reserve_a, reserve_b: entry.reserve_b})), ...december.map(row => ({...row, time_ms: row.observed_at_ms}))];
  for (const row of changes(full)) assert.ok(kept.has(row.time_ms), 'change at ' + row.time_ms + ' was dropped');
  assert.equal(body.samples.at(-1).time_ms, december.at(-1).observed_at_ms);
  // The heartbeats that remain are spread out, not bunched at one end.
  const heartbeats = body.samples.filter(row => row.kind === 'heartbeat').map(row => row.time_ms);
  assert.ok(heartbeats[0] < Date.UTC(2026, 11, 2) && heartbeats.at(-1) > Date.UTC(2026, 11, 19, 6));
  // When the changes alone are too many, the newest are kept.
  const many = Array.from({length: 2500}, (_, index) => ({kind: 'change', time_ms: index}));
  assert.deepEqual(thin(many).samples.map(row => row.time_ms), many.slice(-2000).map(row => row.time_ms));
  assert.equal(thin(many.slice(0, 10)).thinned, false);
});

test('anything but one known range on the function\'s own path is refused', async () => {
  const blobs = store(), handler = createMarketHistoryFunction({openStore: async () => blobs, now: () => NOW});
  for (const query of ['', '?', '?range=', '?range=1y', '?range=7D', '?range=7d&range=30d', '?range=7d&x=1', '?x=1', '?range=7d#top', '?range=%37d'.replace('%37', '%25')]) {
    const response = await get(handler, query);
    assert.equal(response.status, 400, query);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {error: {code: 'invalid_request'}});
  }
  const other = await handler(new Request('https://explorer.example/.netlify/functions/market-history/extra?range=7d'));
  assert.equal(other.status, 400);
  const posted = await get(handler, '?range=7d', {method: 'POST', body: '{}'});
  assert.equal(posted.headers.has('access-control-allow-origin'), false);
  assert.equal(posted.status, 405); assert.equal(posted.headers.get('allow'), 'GET'); assert.equal(posted.headers.get('cache-control'), 'no-store');
  assert.equal(blobs.calls.length, 0);
});

test('when Blobs fails or hangs the answer comes from the seed alone, at once, and says so', async () => {
  const seedOnly = async (openStore, timing = {}) => {
    const handler = createMarketHistoryFunction({openStore, now: () => NOW, storeTimeoutMs: 30, ...timing});
    const started = Date.now();
    const body = await served(await get(handler, '?range=all'), {good: false});
    assert.ok(Date.now() - started < 1000);
    assert.equal(body.recorded, 'unavailable'); assert.equal(body.recording_since_ms, null);
    assert.deepEqual(body.samples.map(row => row.signature), SEED.entries.map(entry => entry.signature));
    readPriceHistory(body, 'all', NOW);
    return handler;
  };
  await seedOnly(async () => { throw new Error('MissingBlobsEnvironmentError'); });
  await seedOnly(async () => ({get: async () => { throw new Error('502'); }}));
  await seedOnly(async () => ({get: () => new Promise(() => {})}));
  // After a failure the store is left alone for a minute for that range, so later visitors are not kept waiting.
  let opened = 0;
  const handler = await seedOnly(async () => { opened++; throw new Error('down'); });
  await served(await get(handler, '?range=all'), {good: false});
  assert.equal(opened, 1);
});

test('a slow read for one range never takes the recorded samples from another', async () => {
  // Months answer only after 40 ms: too slow for a 30 ms deadline the first time, as on a cold instance.
  const blobs = store(recordedMonths()), clock = {now: NOW};
  let delay = 40;
  const slow = {...blobs, get: async key => { await new Promise(resolve => setTimeout(resolve, delay)); return blobs.get(key); }};
  const handler = createMarketHistoryFunction({openStore: async () => slow, now: () => clock.now, storeTimeoutMs: 30});
  assert.equal((await served(await get(handler, '?range=all'), {good: false})).recorded, 'unavailable');
  delay = 5;
  const week = await served(await get(handler, '?range=7d'));
  assert.equal(week.recorded, 'included');
  assert.equal(week.samples.length, 7 * 24 + 1);
  // The range that timed out waits out its own pause.
  assert.equal((await served(await get(handler, '?range=all'), {good: false})).recorded, 'unavailable');
  clock.now += 61_000;
  assert.equal((await served(await get(handler, '?range=all'))).recorded, 'included');
  // Every month is asked for at once: 26 months take one round, not seven.
  const many = {};
  for (let month = '2026-11', count = 0; count < 26; month = month.endsWith('-12') ? `${Number(month.slice(0, 4)) + 1}-01` : month.slice(0, 5) + String(Number(month.slice(5)) + 1).padStart(2, '0'), count++)
    many[month] = monthDocument(month, [sample(Date.parse(month + '-02T00:00:00Z'))]);
  let open = 0, most = 0;
  const wide = store(many);
  const counted = {get: async key => { most = Math.max(most, ++open); await new Promise(resolve => setTimeout(resolve, 5)); open--; return wide.get(key); }};
  const later = Date.UTC(2028, 11, 20);
  const all = await served(await get(createMarketHistoryFunction({openStore: async () => counted, now: () => later}), '?range=all'));
  assert.equal(all.recorded, 'included');
  assert.equal(most, 26);
});

test('a month that fails its checks is left out on its own, said once in the log, and the rest is served', async () => {
  const lines = [];
  const months = recordedMonths();
  const broken = [
    {...months['2026-12'], chain_id: 'other'},
    {...months['2026-12'], schema_version: 2},
    monthDocument('2026-12', [sample(Date.UTC(2026, 11, 2)), sample(Date.UTC(2026, 11, 1))]),
  ];
  for (const document of broken) {
    const handler = createMarketHistoryFunction({openStore: async () => store({...months, '2026-12': document}), now: () => NOW, log: line => lines.push(line)});
    const body = await served(await get(handler, '?range=all'));
    assert.equal(body.recorded, 'included');
    assert.equal(body.recording_since_ms, Date.UTC(2026, 10, 30, 12, 1));
    assert.ok(body.samples.every(row => row.time_ms < Date.UTC(2026, 11, 1)));
    assert.ok(body.samples.some(row => row.source === 'recorded'));
    readPriceHistory(body, 'all', NOW);
    // Asked again, after the minute, it is not logged again.
    await get(handler, '?range=30d');
  }
  assert.deepEqual(lines, Array(3).fill('market-history: skipped month 2026-12 (Invalid stored price month)').map((line, index) =>
    index === 2 ? 'market-history: skipped month 2026-12 (Stored price samples out of order)' : line));
  // A month that is not even JSON is left out the same way.
  const text = store(months);
  text.data.set(monthKey('2026-12'), '{"schema_version":');
  const logged = [];
  const body = await served(await get(createMarketHistoryFunction({openStore: async () => text, now: () => NOW, log: line => logged.push(line)}), '?range=all'));
  assert.equal(body.recorded, 'included');
  assert.deepEqual(logged, ['market-history: skipped month 2026-12 (not JSON)']);
});

test('a sample after a stretch nobody watched says so, and the reader then gives no price inside it', async () => {
  const months = recordedMonths();
  // The recorder stopped from 5 December 09:01 to 6 December 10:01, and the swap came in that stretch.
  const december = months['2026-12'].samples.filter(row => row.observed_at_ms <= Date.UTC(2026, 11, 5, 9, 1) || row.observed_at_ms >= Date.UTC(2026, 11, 6, 10, 1));
  for (const row of december) {
    const swapped = row.observed_at_ms >= Date.UTC(2026, 11, 6, 10);
    Object.assign(row, swapped ? {reserve_a: SWAPPED.a, reserve_b: SWAPPED.b, price_numerator: SWAPPED.b, price_denominator: SWAPPED.a} : {},
      {kind: 'heartbeat'});
  }
  december.find(row => row.reserve_a === SWAPPED.a).kind = 'change';
  const handler = createMarketHistoryFunction({openStore: async () => store({...months, '2026-12': {...months['2026-12'], samples: december}}), now: () => NOW});
  const body = await served(await get(handler, '?range=all'));
  const gaps = body.samples.filter(row => row.gap_before);
  // One before the first recorded sample (nothing watched between the seed's end and the first run), one after the outage.
  assert.deepEqual(gaps.map(row => row.time_ms), [Date.UTC(2026, 10, 30, 12, 1), Date.UTC(2026, 11, 6, 10, 1)]);
  assert.ok(body.samples.filter(row => row.source === 'seed').every(row => row.gap_before === false));
  const {samples} = readPriceHistory(body, 'all', NOW);
  const {priceAt} = await import('../src/price-history.mjs');
  // The price before the seed's end and right after the first run is known; inside the outage, where it changed, it is not.
  assert.deepEqual(priceAt(samples, Date.UTC(2026, 11, 5, 9, 30)), null);
  assert.deepEqual(priceAt(samples, Date.UTC(2026, 11, 5, 9, 0)), {numerator: LAST.reserve_b, denominator: LAST.reserve_a});
  assert.deepEqual(priceAt(samples, SEED.checked.observed_at_ms + 1), {numerator: LAST.reserve_b, denominator: LAST.reserve_a});
  assert.deepEqual(priceAt(samples, Date.UTC(2026, 11, 6, 10, 1)), {numerator: SWAPPED.b, denominator: SWAPPED.a});
  // Heartbeats 70 minutes apart or less are a watched stretch.
  const steady = createMarketHistoryFunction({openStore: async () => store({'2026-12': monthDocument('2026-12',
    [sample(Date.UTC(2026, 11, 1, 0)), sample(Date.UTC(2026, 11, 1, 1, 10)), sample(Date.UTC(2026, 11, 1, 2, 20, 1))])}), now: () => NOW});
  assert.deepEqual((await served(await get(steady, '?range=all'))).samples.slice(-3).map(row => row.gap_before), [true, false, true]);
});

test('thinning never drops a gap: it moves to the next sample kept', () => {
  const rows = Array.from({length: 30}, (_, index) => ({time_ms: index, kind: index % 10 === 0 ? 'change' : 'heartbeat', gap_before: index === 13}));
  const {samples} = thin(rows, 6);
  assert.equal(samples.length, 6);
  const marked = samples.filter(row => row.gap_before).map(row => row.time_ms);
  assert.equal(marked.length, 1);
  assert.ok(marked[0] >= 13 && marked[0] <= 20);
  assert.equal(rows[20].gap_before, false);
  const changesOnly = thin(Array.from({length: 10}, (_, index) => ({time_ms: index, kind: 'change', gap_before: index === 2})), 5).samples;
  assert.deepEqual(changesOnly.map(row => [row.time_ms, row.gap_before]), [[5, true], [6, false], [7, false], [8, false], [9, false]]);
});

test('a good answer is kept in memory for a minute and shared by requests that arrive together', async () => {
  const blobs = store(recordedMonths()), clock = {now: NOW};
  const handler = createMarketHistoryFunction({openStore: async () => blobs, now: () => clock.now});
  await Promise.all([get(handler), get(handler), get(handler)]);
  assert.equal(blobs.calls.length, 2);
  clock.now += 59_000;
  const kept = await served(await get(handler));
  assert.equal(kept.to_ms, NOW);
  assert.equal(blobs.calls.length, 2);
  clock.now += 2_000;
  assert.equal((await served(await get(handler))).to_ms, NOW + 61_000);
  assert.equal(blobs.calls.length, 4);
});

test('a seed that does not replay is never served', () => {
  const broken = structuredClone(SEED);
  broken.entries[2].reserve_b = String(BigInt(broken.entries[2].reserve_b) + 1n);
  assert.throws(() => createMarketHistoryFunction({seed: broken, openStore: async () => store()}), /does not replay/);
});

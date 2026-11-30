import test from 'node:test';
import assert from 'node:assert/strict';
import {NETWORKS} from '../src/network.mjs';
import {createExplorerAPI} from '../src/explorer-api.mjs';
import {RANGES, telemetryBlock, mergeBlocks, newestRun, blockIntervals, blockTimeSummary, transactionRate, producerCounts,
  validatorActivity, dailyBuckets, dailyTransactions, dayKey, readerTimeZone, backoffDelay, createTelemetry} from '../src/telemetry.mjs';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const row = (slot, time, extra = {}) => ({slot, hash: 'h' + slot, proposer: 'validatorA', tx_count: 0, poh_timestamp: time, ...extra});
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };

function fakeClock(start = T0) {
  let time = start, id = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout: (fn, ms) => { const key = ++id; timers.set(key, {at: time + Math.max(0, Number(ms) || 0), fn}); return key; },
    clearTimeout: key => { timers.delete(key); },
    pending: () => timers.size,
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        await flush();
        const next = [...timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next || next[1].at > end) break;
        time = next[1].at; timers.delete(next[0]); next[1].fn();
      }
      time = end; await flush();
    },
  };
}
function fakeDocument() {
  const listeners = new Set();
  return {hidden: false, listeners,
    addEventListener: (type, fn) => { if (type === 'visibilitychange') listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'visibilitychange') listeners.delete(fn); },
    setHidden(value) { this.hidden = value; for (const fn of listeners) fn(); }};
}
// A synthetic chain: a block every 3 s, and a 10 s gap with one skipped number every 7th block.
function fakeChain(clock, {count = 1200, readMs = 50} = {}) {
  const blocks = [];
  let slot = 0, time = clock.now() - count * 3500;
  const produce = n => {
    for (let i = 0; i < n; i++) {
      const skip = blocks.length % 7 === 6;
      slot += skip ? 2 : 1; time += skip ? 10_000 : 3000;
      blocks.push(row(slot, time, {proposer: blocks.length % 2 ? 'validatorA' : 'validatorB', tx_count: blocks.length % 50 === 0 ? 1 : 0}));
    }
  };
  produce(count);
  const calls = [];
  let failure = null;
  const wait = ms => new Promise(resolve => clock.setTimeout(resolve, ms));
  const api = {
    async recentBlocks(page, size) {
      calls.push({kind: 'blocks', page, size, at: clock.now()});
      await wait(readMs);
      if (failure) throw failure;
      const kept = blocks.slice(-1000).reverse();
      return {blocks: kept.slice((page - 1) * size, page * size), total: kept.length, stale: false};
    },
    async stats(options) {
      calls.push({kind: 'stats', options, at: clock.now()});
      if (failure) throw failure;
      return {block_height: blocks.length, current_slot: slot, total_transactions: 114, total_accounts: 40, total_staked: '300000000000000000000', validator_count: 3};
    },
    async validators(options) {
      calls.push({kind: 'validators', options, at: clock.now()});
      if (failure) throw failure;
      return [{address: 'validatorA', stake: '100', blocks_proposed: 900, stake_percentage: 50},
        {address: 'validatorB', stake: '60', blocks_proposed: 800, stake_percentage: 30},
        {address: 'validatorC', stake: '40', blocks_proposed: 3, stake_percentage: 20}];
    },
  };
  return {api, calls, blocks, produce, fail: error => { failure = error; }, tip: () => slot};
}
const blockCalls = calls => calls.filter(call => call.kind === 'blocks');

// ---- the explorer API read -------------------------------------------------------

test('recentBlocks validates its page, stays quiet on failure and returns normalized blocks with the total', async () => {
  const urls = [], errors = [];
  const reply = (value, init = {}) => new Response(JSON.stringify(value), {...init, headers: {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId}});
  let down = false;
  const api = createExplorerAPI('mainnet', {cacheStorage: null, onError: message => errors.push(message), fetchImpl: async url => {
    urls.push(url);
    if (url.endsWith('/identity/checkpoint')) return reply({success: true, data: {slot: 27201, hash: NETWORKS.mainnet.checkpointHash}});
    if (down) return reply({}, {status: 503});
    return reply({success: true, data: [{slot: 9, hash: 'a', proposer: 'p', transaction_count: 2, poh_timestamp: T0}], pagination: {total: 1000}});
  }});
  const result = await api.recentBlocks(3, 50);
  assert.ok(urls.some(url => url.endsWith('/v2/blocks?page=3&page_size=50')));
  assert.equal(result.total, 1000);
  assert.equal(result.stale, false);
  assert.equal(result.blocks[0].tx_count, 2);
  assert.deepEqual(result.blocks[0].transactions, []);
  for (const [page, size] of [[0, 10], [11, 10], [1, 0], [1, 101], [1.5, 10], ['1', 10]])
    await assert.rejects(api.recentBlocks(page, size), error => error.code === 'INVALID_REQUEST');
  down = true;
  await assert.rejects(api.recentBlocks(1, 20));
  await assert.rejects(api.stats({optional: true}));
  assert.deepEqual(errors, [], 'background reads never raise a page notice');
});

// ---- pure functions ------------------------------------------------------------

test('telemetryBlock keeps usable fields and drops hostile ones', () => {
  assert.equal(telemetryBlock(null), null);
  assert.equal(telemetryBlock({slot: '5'}), null);
  assert.equal(telemetryBlock({slot: -1}), null);
  assert.equal(telemetryBlock({slot: 2 ** 60}), null);
  assert.deepEqual(telemetryBlock({slot: 5, hash: '<script>', proposer: 'x'.repeat(500), tx_count: -3, poh_timestamp: 'soon'}),
    {slot: 5, hash: null, proposer: null, txCount: null, time: null});
  assert.equal(telemetryBlock(row(6, T0)).time, T0);
  assert.equal(telemetryBlock(row(6, T0 / 1000)).time, T0, 'seconds from older endpoints become milliseconds');
});

test('mergeBlocks orders by block number, removes duplicates, links reads and caps at 1,000', () => {
  let list = mergeBlocks([], [row(5, 5000), row(3, 3000), row(4, 4000), row(4, 4000), null, {slot: 'x'}]);
  assert.deepEqual(list.map(block => block.slot), [3, 4, 5]);
  assert.deepEqual(list.map(block => block.linked), [false, false, false], 'a read with unplaceable rows links nothing');
  list = mergeBlocks([], [row(5, 5000), row(3, 3000), row(4, 4000)]);
  assert.deepEqual(list.map(block => block.linked), [false, true, true]);
  // An overlapping newer read joins; one that does not overlap leaves a break.
  list = mergeBlocks(list, [row(7, 7000), row(5, 5000), row(6, 6000)]);
  assert.deepEqual(list.map(block => [block.slot, block.linked]), [[3, false], [4, true], [5, true], [6, true], [7, true]]);
  const broken = mergeBlocks(list, [row(20, 20_000), row(21, 21_000)]);
  assert.deepEqual(newestRun(broken).map(block => block.slot), [20, 21]);
  // An older page vouched to end right below the known blocks joins them.
  const older = mergeBlocks([{...telemetryBlock(row(10, 10_000)), linked: false}, {...telemetryBlock(row(11, 11_000)), linked: true}], [row(8, 8000), row(9, 9000)], {joinsAbove: true});
  assert.deepEqual(newestRun(older).map(block => block.slot), [8, 9, 10, 11]);
  const many = Array.from({length: 1200}, (_, i) => row(i + 1, (i + 1) * 1000));
  const capped = mergeBlocks([], many);
  assert.equal(capped.length, 1000);
  assert.equal(capped[0].slot, 201);
  assert.equal(capped[0].linked, false);
  assert.ok(Object.isFrozen(capped[0]));
  assert.deepEqual(mergeBlocks('nonsense', 42), []);
});

test('blockIntervals measures seconds and skipped numbers only between linked blocks', () => {
  const list = mergeBlocks([], [row(1, T0), row(2, T0 + 3000), row(4, T0 + 13_000), row(5, T0 + 12_000), row(6, null)]);
  const intervals = blockIntervals(list);
  assert.deepEqual(intervals.map(item => [item.seconds, item.skipped]), [[null, null], [3, 0], [10, 1], [null, 0], [null, 0]],
    'a clock that goes backwards or a missing time gives no interval');
  const unlinked = blockIntervals([{slot: 1, time: T0, linked: false}, {slot: 9, time: T0 + 5000, linked: false}]);
  assert.equal(unlinked[1].seconds, null);
  assert.deepEqual(blockIntervals({}), []);
});

test('blockTimeSummary gives average, median, last, shortest and longest', () => {
  const summary = blockTimeSummary([{seconds: 3}, {seconds: 10}, {seconds: null}, {seconds: 2}, {seconds: 'x'}, {seconds: 3}]);
  assert.deepEqual(summary, {count: 4, average: 4.5, median: 3, last: 3, shortest: 2, longest: 10});
  assert.equal(blockTimeSummary([{seconds: 2}, {seconds: 4}, {seconds: 9}]).median, 4);
  assert.deepEqual(blockTimeSummary(null), {count: 0, average: null, median: null, last: null, shortest: null, longest: null});
});

test('transactionRate uses block times over the last minute and the window', () => {
  const blocks = [{slot: 1, time: 0, txCount: 9}, {slot: 2, time: 60_000, txCount: 3}, {slot: 3, time: 90_000, txCount: 0},
    {slot: 4, time: 120_000, txCount: 3}, {slot: 5, time: 120_000, txCount: null}];
  const rate = transactionRate(blocks);
  assert.equal(rate.lastMinute, 3 / 60);
  assert.equal(rate.window, 6 / 120);
  assert.deepEqual(transactionRate([{slot: 1, time: 0, txCount: 1}]), {lastMinute: null, window: null});
  // Less than a minute of blocks: the span there is.
  assert.equal(transactionRate([{slot: 1, time: 0, txCount: 5}, {slot: 2, time: 10_000, txCount: 2}]).lastMinute, 0.2);
});

test('producerCounts and validatorActivity join producers with registered validators', () => {
  const window = [{slot: 1, proposer: 'A'}, {slot: 2, proposer: 'B'}, {slot: 3, proposer: 'A'}, {slot: 4, proposer: null}, {slot: 5, proposer: 'Z'}];
  const made = producerCounts(window);
  assert.deepEqual(made, {total: 5, unknown: 1, producers: [{address: 'A', blocks: 2, share: 0.4}, {address: 'B', blocks: 1, share: 0.2}, {address: 'Z', blocks: 1, share: 0.2}]});
  const joined = validatorActivity([{address: 'A', stake: '300000000000000000000', blocks_proposed: 10}, {address: 'B', stake: 100000000000000000000n},
    {address: 'C', stake: '0', blocks_proposed: -1}, {address: 'A', stake: '1'}, null, {address: '<b>'}], window);
  assert.equal(joined.registered, 3);
  assert.equal(joined.producing, 2);
  assert.deepEqual(joined.list.map(v => [v.address, v.stakeShare, v.windowBlocks, v.windowShare, v.producing, v.blocksProposed]),
    [['A', 0.75, 2, 0.4, true, 10], ['B', 0.25, 1, 0.2, true, null], ['C', 0, 0, 0, false, null]]);
  assert.deepEqual(joined.otherProducers.map(item => item.address), ['Z']);
  // Unreadable stake: the node's own percentage is used.
  const fallback = validatorActivity([{address: 'A', stake: 'lots', stake_percentage: 60}, {address: 'B', stake: '5', stake_percentage: 40}], []);
  assert.deepEqual(fallback.list.map(v => v.stakeShare), [0.6, 0.4]);
  assert.equal(validatorActivity('x', 'y').registered, 0);
});

test('backoffDelay doubles to a minute and honours a longer server wait up to a minute', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 40].map(n => backoffDelay(n)), [5000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  assert.equal(backoffDelay(1, {retryAfterMs: 30_000}), 30_000);
  assert.equal(backoffDelay(1, {retryAfterMs: 600_000}), 60_000);
  assert.equal(backoffDelay(3, {retryAfterMs: 1000}), 20_000);
});

// ---- days in a time zone -------------------------------------------------------

test('dailyBuckets keeps a 25-hour and a 23-hour day whole in New York', () => {
  const autumn = dailyBuckets([{time: Date.UTC(2026, 10, 2, 4, 30)}, {time: Date.UTC(2026, 10, 1, 4, 0)}, {time: Date.UTC(2026, 10, 1, 3, 59)}, {time: 'bad'}],
    {now: Date.UTC(2026, 10, 5, 12), timeZone: 'America/New_York'});
  assert.equal(autumn.days.length, 14);
  assert.equal(autumn.days[0].date, '2026-10-23');
  assert.equal(autumn.days.at(-1).date, '2026-11-05', 'today is included');
  const sunday = autumn.days.find(day => day.date === '2026-11-01');
  assert.equal(sunday.start, Date.UTC(2026, 10, 1, 4));
  assert.equal(sunday.end - sunday.start, 25 * 3_600_000);
  assert.equal(sunday.count, 2, '23:30 standard time is still Sunday');
  assert.equal(autumn.days.find(day => day.date === '2026-10-31').count, 1);
  assert.equal(autumn.outside, 1);
  assert.equal(autumn.days.reduce((sum, day) => sum + day.count, 0), 3);
  assert.ok(autumn.days.every((day, i) => i === 0 || day.start === autumn.days[i - 1].end), 'days touch, no hour lost or doubled');
  const spring = dailyBuckets([], {now: Date.UTC(2026, 2, 10, 12), timeZone: 'America/New_York'});
  const short = spring.days.find(day => day.date === '2026-03-08');
  assert.equal(short.end - short.start, 23 * 3_600_000);
  assert.ok(spring.days.every(day => day.count === 0), 'empty days are present with zero');
});

test('dailyBuckets splits at local midnight in Tokyo and finds the start of a day that skips midnight', () => {
  const tokyo = dailyBuckets([{time: Date.UTC(2026, 10, 29, 14, 59, 59)}, {time: Date.UTC(2026, 10, 29, 15, 0, 0)}],
    {now: Date.UTC(2026, 10, 30, 3), timeZone: 'Asia/Tokyo'});
  assert.equal(tokyo.days.at(-1).date, '2026-11-30');
  assert.equal(tokyo.days.at(-1).count, 1);
  assert.equal(tokyo.days.at(-2).count, 1);
  assert.equal(tokyo.days.at(-1).start, Date.UTC(2026, 10, 29, 15));
  // Santiago moves its clocks at midnight: the day starts at the first instant that exists.
  const santiago = dailyBuckets([], {now: Date.UTC(2026, 8, 12, 12), timeZone: 'America/Santiago'});
  for (const day of santiago.days) {
    assert.equal(dayKey(day.start, 'America/Santiago'), day.date);
    assert.notEqual(dayKey(day.start - 1, 'America/Santiago'), day.date);
  }
  assert.equal(readerTimeZone('Not/AZone') === 'Not/AZone', false);
  assert.equal(dailyBuckets([], {now: T0, timeZone: 'Not/AZone', days: 3}).days.length, 3);
});

test('dailyTransactions counts only what is known and says which days may hold more', () => {
  const zone = 'UTC', now = Date.UTC(2026, 10, 30, 12), day = date => Date.UTC(2026, 10, date, 10);
  const live = mergeBlocks([], [row(1000, day(30) + 60_000, {tx_count: 2}), row(1001, day(30) + 63_000, {tx_count: 0}), row(999, day(30), {tx_count: 7})]);
  // Archive tip is block 999; rows at and below it come from the archive only.
  const rows = [{slot: 999, time: null}, {slot: 900, time: day(29)}, {slot: 850, time: null}, {slot: 800, time: day(29) + 3_600_000}, {slot: 700, time: null}, {slot: 100, time: Date.UTC(2026, 9, 1)}];
  const counted = dailyTransactions({rows, tip: {slot: 999, time: day(30)}, reachedEnd: true, blocks: live, now, timeZone: zone, timeOf: () => null});
  const of = date => counted.days.find(d => d.date === date);
  assert.equal(of('2026-11-30').count, 1 + 2, 'the tip row by its block time, then live blocks above the tip');
  assert.equal(of('2026-11-29').count, 3, 'block 850 lies between two times of the same day, so it is that day');
  assert.equal(counted.unknownTimes, 1, 'block 700 lies between November 29 and October 1');
  assert.equal(of('2026-11-29').complete, false);
  assert.equal(of('2026-11-30').complete, true);
  assert.equal(counted.total, 6);
  // The walk stopped early: days before its oldest row are not complete.
  const early = dailyTransactions({rows: [{slot: 900, time: day(29)}], tip: {slot: 999, time: day(30)}, reachedEnd: false, blocks: live, now, timeZone: zone});
  assert.ok(early.days.filter(d => d.date <= '2026-11-29').every(d => !d.complete));
  assert.ok(early.days.at(-1).complete);
  // Live blocks do not reach down to the archive tip: the days in between may hold more.
  const gap = dailyTransactions({rows: [], tip: {slot: 500, time: day(28)}, reachedEnd: true, blocks: live, now, timeZone: zone});
  assert.equal(gap.days.find(d => d.date === '2026-11-28').complete, false);
  assert.equal(gap.days.find(d => d.date === '2026-11-27').complete, true);
  assert.deepEqual(dailyTransactions({rows: 'x', blocks: 7, now, timeZone: zone}).days.length, 14);
});

// ---- the store -----------------------------------------------------------------

function setup({history = null, blockTimes = null, ...chainOptions} = {}) {
  const clock = fakeClock(), chain = fakeChain(clock, chainOptions), page = fakeDocument();
  const store = createTelemetry({api: chain.api, history, blockTimes, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: page, timeZone: 'UTC'});
  return {clock, chain, page, store};
}

test('the store reads one full page, then the newest twenty every five seconds, spaced apart', async () => {
  const {clock, chain, store} = setup();
  const seen = [];
  const unsubscribe = store.subscribe(view => seen.push(view));
  store.start();
  await clock.advance(1000);
  const first = blockCalls(chain.calls);
  assert.deepEqual(first.map(call => [call.page, call.size]), [[1, 100]]);
  assert.deepEqual(chain.calls.filter(call => call.kind !== 'blocks').map(call => [call.kind, call.options]), [['stats', {optional: true}], ['validators', {optional: true}]]);
  for (let i = 1; i < chain.calls.length; i++) assert.ok(chain.calls[i].at - chain.calls[i - 1].at >= 400, 'node reads start at least 400 ms apart');
  let view = store.snapshot();
  assert.ok(Object.isFrozen(view) && Object.isFrozen(view.blocks.list) && Object.isFrozen(view.blocks.list[0]));
  assert.equal(view.blocks.status, 'ready');
  assert.equal(view.blocks.window, 100);
  assert.equal(view.blocks.latest.slot, chain.tip());
  assert.equal(view.browserReadTime.lastMs, 50);
  assert.equal(view.validators.producing, 2);
  assert.equal(view.validators.registered, 3);
  assert.equal(view.chain.totalTransactions, 114);
  assert.equal(view.chain.totalStaked, '300000000000000000000');
  assert.equal(view.daily.status, 'unavailable', 'no archive on this network');
  assert.ok(view.blockTime.average > 3 && view.blockTime.longest === 10 && view.blockTime.shortest === 3);
  assert.ok(view.skippedSlots > 0);
  chain.produce(2);
  await clock.advance(5000);
  assert.deepEqual(blockCalls(chain.calls).slice(1).map(call => [call.page, call.size]), [[1, 20]]);
  view = store.snapshot();
  assert.equal(view.blocks.latest.slot, chain.tip());
  assert.equal(view.blocks.window, 100, 'the window keeps its size as new blocks arrive');
  assert.equal(view.blocks.held, 102);
  await clock.advance(60_000);
  const polls = blockCalls(chain.calls).slice(1);
  assert.equal(polls.length, 13);
  assert.ok(polls.every(call => call.size === 20));
  assert.equal(chain.calls.filter(call => call.kind === 'stats').length, 5);
  assert.equal(chain.calls.filter(call => call.kind === 'validators').length, 2);
  assert.equal(store.snapshot().browserReadTime.samples.length, 14);
  assert.ok(seen.length > 5);
  unsubscribe();
  const before = seen.length;
  await clock.advance(5000);
  assert.equal(seen.length, before);
  store.stop();
});

test('more than twenty new blocks between reads: the full page is read and nothing is invented in between', async () => {
  const {clock, chain, store} = setup();
  store.start();
  await clock.advance(1000);
  chain.produce(30);
  await clock.advance(5000);
  assert.deepEqual(blockCalls(chain.calls).map(call => call.size), [100, 20, 100]);
  const list = store.snapshot().blocks.list;
  for (let i = 1; i < list.length; i++) assert.ok(list[i].slot > list[i - 1].slot);
  assert.equal(list.at(-1).slot, chain.tip());
  assert.equal(store.snapshot().blocks.window, 100);
  chain.produce(150);
  await clock.advance(5000);
  // Neither read shares a block with what was known: only the newest run is kept, and the range refills it.
  const view = store.snapshot();
  assert.equal(view.blocks.latest.slot, chain.tip());
  const expected = chain.blocks.slice(-view.blocks.window).map(block => block.slot);
  assert.deepEqual(view.blocks.list.map(block => block.slot), expected);
  store.stop();
});

test('nothing is read while the page is hidden; it catches up at once when shown', async () => {
  const {clock, chain, page, store} = setup();
  store.start();
  await clock.advance(1000);
  page.setHidden(true);
  const before = chain.calls.length;
  await clock.advance(120_000);
  assert.equal(chain.calls.length, before);
  assert.equal(store.snapshot().hidden, true);
  assert.equal(clock.pending(), 0, 'no timer runs while hidden');
  chain.produce(40);
  page.setHidden(false);
  await clock.advance(0);
  const caught = blockCalls(chain.calls).at(-1);
  assert.equal(caught.at, clock.now());
  assert.equal(caught.size, 100, 'after a long pause the full first page is read');
  await clock.advance(1000);
  assert.equal(store.snapshot().blocks.latest.slot, chain.tip());
  assert.ok(chain.calls.slice(before).some(call => call.kind === 'stats'), 'overdue counters are read on return too');
  store.stop();
});

test('a failed read backs off, honours the server wait, keeps the last data and recovers', async () => {
  const {clock, chain, store} = setup();
  store.start();
  await clock.advance(1000);
  const good = store.snapshot();
  // The next read starts at 5,050 ms and fails when it answers, 50 ms later.
  const failedAt = T0 + 5100;
  chain.fail(Object.assign(new Error('busy'), {retryAfterMs: 0}));
  await clock.advance(4200);
  let view = store.snapshot();
  assert.equal(view.blocks.status, 'ready');
  assert.equal(view.blocks.staleSince, failedAt);
  assert.equal(view.blocks.updatedAt, good.blocks.updatedAt);
  assert.deepEqual(view.blocks.list, good.blocks.list, 'the last good blocks stay');
  const start = blockCalls(chain.calls).length;
  await clock.advance(5000 + 10_000 + 20_000 + 40_000 + 60_000 + 60_000 + 2000);
  const retries = blockCalls(chain.calls).slice(start - 1).map(call => call.at);
  const gaps = retries.slice(1).map((at, i) => at - retries[i] - 50);
  // Another read may hold a retry back by the 400 ms spacing, never bring it forward.
  [5000, 10_000, 20_000, 40_000, 60_000, 60_000].forEach((wait, i) => assert.ok(gaps[i] >= wait && gaps[i] <= wait + 400, `retry ${i + 1}: ${gaps[i]}`));
  chain.fail(Object.assign(new Error('slow down'), {retryAfterMs: 45_000}));
  chain.fail(Object.assign(new Error('slow down'), {retryAfterMs: 600_000}));
  await clock.advance(61_000);
  view = store.snapshot();
  assert.ok(view.blocks.retryAt - clock.now() <= 60_000);
  chain.fail(null);
  chain.produce(3);
  await clock.advance(61_000);
  view = store.snapshot();
  assert.equal(view.blocks.staleSince, null);
  assert.equal(view.blocks.retryAt, null);
  assert.equal(view.blocks.latest.slot, chain.tip());
  assert.equal(view.chain.staleSince, null);
  store.stop();
});

test('a store that never read anything says unavailable, not an error', async () => {
  const {clock, chain, store} = setup();
  chain.fail(Object.assign(new Error('down'), {retryAfterMs: 20_000}));
  store.start();
  await clock.advance(1000);
  const view = store.snapshot();
  assert.equal(view.blocks.status, 'unavailable');
  assert.equal(view.blocks.window, 0);
  assert.equal(view.blocks.latest, null);
  assert.equal(view.blockTime.average, null);
  assert.equal(view.validators.status, 'unavailable');
  assert.equal(view.chain.latestBlock, null);
  assert.ok(view.blocks.retryAt - view.blocks.staleSince >= 20_000);
  store.stop();
});

test('a longer range reads only the older pages it needs, one at a time', async () => {
  const {clock, chain, store} = setup();
  store.start();
  await clock.advance(1000);
  assert.equal(store.setRange(300), true);
  assert.equal(store.snapshot().blocks.loadingOlder, true);
  await clock.advance(1500);
  let reads = blockCalls(chain.calls).map(call => call.page);
  assert.deepEqual(reads, [1, 2, 3]);
  let view = store.snapshot();
  assert.equal(view.range, 300);
  assert.equal(view.blocks.window, 300);
  assert.equal(view.blocks.loadingOlder, false);
  assert.deepEqual(view.blocks.list.map(block => block.slot), chain.blocks.slice(-300).map(block => block.slot), 'pages join without a hole or a repeat');
  assert.equal(store.setRange(100), true);
  await clock.advance(1000);
  assert.equal(store.snapshot().blocks.window, 100);
  assert.deepEqual(blockCalls(chain.calls).map(call => call.page), [1, 2, 3], 'a shorter range reads nothing more');
  store.setRange(1000);
  await clock.advance(10_000);
  reads = blockCalls(chain.calls);
  const older = reads.filter(call => call.page > 1).map(call => call.page);
  assert.deepEqual(older, [2, 3, 4, 5, 6, 7, 8, 9, 10]);
  for (let i = 1; i < reads.length; i++) assert.ok(reads[i].at - reads[i - 1].at >= 400);
  view = store.snapshot();
  assert.equal(view.blocks.window, 1000);
  assert.deepEqual(view.blocks.list.map(block => block.slot), chain.blocks.slice(-1000).map(block => block.slot));
  assert.equal(store.setRange(500), false);
  assert.equal(store.snapshot().range, 1000);
  await clock.advance(20_000);
  assert.equal(blockCalls(chain.calls).filter(call => call.page > 1).length, 9, 'once held, older pages are not read again');
  store.stop();
});

test('a range longer than the node holds stops at what it holds', async () => {
  const {clock, chain, store} = setup({count: 250});
  store.start();
  await clock.advance(1000);
  store.setRange(1000);
  await clock.advance(10_000);
  assert.deepEqual(blockCalls(chain.calls).filter(call => call.page > 1).map(call => call.page), [2, 3]);
  const view = store.snapshot();
  assert.equal(view.blocks.window, 250);
  assert.equal(view.blocks.loadingOlder, false);
  store.stop();
});

function fakeHistory(clock, rows, {pageSize = 100, tipSlot, failFirst = null} = {}) {
  const calls = [];
  let failures = failFirst ? [failFirst] : [];
  return {network: 'mainnet', calls,
    async page(kind, cursor) {
      calls.push({kind, cursor, at: clock.now()});
      if (failures.length) throw failures.shift();
      const start = cursor ? Number(cursor.slice(1)) : 0, data = rows.slice(start, start + pageSize);
      const next = start + pageSize < rows.length ? 'c' + (start + pageSize) : null;
      return {data, cursor: next, snapshot_tip: {slot: tipSlot, hash: 'f'.repeat(64)}, coverage: {tip: {slot: tipSlot}}};
    }};
}

test('transactions per day come from the archive, with missing times read from block times', async () => {
  const clock = fakeClock(), chain = fakeChain(clock);
  const live = chain.blocks.slice(-100);
  const tipSlot = live[10].slot;
  const day = n => clock.now() - n * 86_400_000;
  const rows = [
    {signature: 's1', slot: tipSlot, block_time_ms: live[10].poh_timestamp},
    {signature: 's2', slot: tipSlot - 500, block_time_ms: day(1)},
    {signature: 's2', slot: tipSlot - 500, block_time_ms: day(1)},
    {signature: 's3', slot: tipSlot - 600},
    {signature: 's4', slot: tipSlot - 700, block_time_ms: day(3)},
    {signature: 's5', slot: tipSlot - 800, block_time_ms: day(20)},
    {signature: 's6', slot: tipSlot - 900, block_time_ms: day(21)},
  ];
  const history = fakeHistory(clock, rows, {tipSlot, pageSize: 2});
  const asked = [];
  const blockTimes = {get: slot => slot === tipSlot - 600 ? day(2) : null, resolve: async slots => { asked.push(...slots); }};
  const store = createTelemetry({api: chain.api, history, blockTimes, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: fakeDocument(), timeZone: 'UTC'});
  assert.equal(store.snapshot().daily.status, 'loading');
  store.start();
  await clock.advance(3000);
  const daily = store.snapshot().daily;
  assert.equal(history.calls.length, 3, 'paging stops at the first row older than 14 days');
  for (let i = 1; i < history.calls.length; i++) assert.ok(history.calls[i].at - history.calls[i - 1].at >= 400);
  assert.deepEqual(asked, [], 'a time the pool already holds is not read again');
  assert.equal(daily.status, 'ready');
  assert.equal(daily.days.length, 14);
  assert.equal(daily.timeZone, 'UTC');
  const liveTx = chain.blocks.filter(block => block.slot > tipSlot).reduce((sum, block) => sum + block.tx_count, 0);
  assert.equal(daily.total, 4 + liveTx);
  assert.equal(daily.days.at(-1).count, 1 + liveTx);
  assert.equal(daily.days.at(-2).count, 1);
  assert.equal(daily.days.at(-3).count, 1);
  assert.equal(daily.days.at(-4).count, 1);
  // Refreshed at most every five minutes.
  await clock.advance(200_000);
  assert.equal(history.calls.length, 3);
  await clock.advance(100_000);
  assert.equal(history.calls.length, 6);
  store.stop();
});

test('transactions per day: unknown times make it partial, a blocked archive makes it unavailable', async () => {
  const clock = fakeClock(), chain = fakeChain(clock);
  const tipSlot = chain.blocks.at(-50).slot;
  const rows = [{signature: 'a', slot: tipSlot - 10}, {signature: 'b', slot: tipSlot - 20}];
  const resolved = [];
  const blockTimes = {get: () => null, resolve: async slots => { resolved.push(...slots); }};
  const history = fakeHistory(clock, rows, {tipSlot});
  const store = createTelemetry({api: chain.api, history, blockTimes, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: fakeDocument(), timeZone: 'UTC'});
  store.start();
  await clock.advance(2000);
  const daily = store.snapshot().daily;
  assert.deepEqual(resolved, [tipSlot, tipSlot - 10, tipSlot - 20], 'unknown times are asked for newest first');
  // Both blocks are in the live list, so their times are known after all.
  assert.equal(daily.status, 'ready');
  assert.equal(daily.days.at(-1).count >= 2, true);
  store.stop();

  const far = fakeHistory(clock, [{signature: 'x', slot: 5}], {tipSlot: 6});
  const lonely = createTelemetry({api: chain.api, history: far, blockTimes: {get: () => null, resolve: async () => {}}, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: fakeDocument(), timeZone: 'UTC'});
  lonely.start();
  await clock.advance(2000);
  const partial = lonely.snapshot().daily;
  assert.equal(partial.status, 'partial');
  assert.equal(partial.unknownTimes, 1);
  assert.ok(partial.incompleteDays > 0);
  lonely.stop();

  const broken = fakeHistory(clock, [], {tipSlot: 1, failFirst: Object.assign(new Error('down'), {code: 'UNAVAILABLE'})});
  const failing = createTelemetry({api: chain.api, history: broken, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: fakeDocument(), timeZone: 'UTC'});
  failing.start();
  await clock.advance(1000);
  assert.equal(failing.snapshot().daily.status, 'unavailable');
  assert.deepEqual(failing.snapshot().daily.days, []);
  await clock.advance(5000);
  // It recovers on the next attempt; that archive ends far below the live blocks, so its days are not all complete.
  assert.equal(failing.snapshot().daily.status, 'partial');
  assert.equal(failing.snapshot().daily.staleSince, null);
  failing.stop();
});

test('an expired archive cursor starts again once; ten pages is the most read', async () => {
  const clock = fakeClock(), chain = fakeChain(clock);
  const rows = Array.from({length: 2000}, (_, i) => ({signature: 'r' + i, slot: 100_000 - i, block_time_ms: clock.now() - i * 1000}));
  const history = fakeHistory(clock, rows, {tipSlot: 100_000});
  const store = createTelemetry({api: chain.api, history, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: fakeDocument(), timeZone: 'UTC'});
  store.start();
  await clock.advance(10_000);
  assert.equal(history.calls.length, 10);
  const daily = store.snapshot().daily;
  assert.equal(daily.status, 'partial', 'the walk did not reach fourteen days back');
  assert.equal(daily.days.at(-1).complete, false);
  store.stop();

  let expired = true;
  const restarting = {network: 'mainnet', calls: 0, async page(kind, cursor) {
    this.calls++;
    if (cursor && expired) { expired = false; throw Object.assign(new Error('expired'), {code: 'EXPIRED'}); }
    return cursor ? {data: [], cursor: null, snapshot_tip: {slot: 10}, coverage: {tip: {slot: 10}}}
      : {data: [{signature: 'q', slot: 9, block_time_ms: clock.now() - 1000}], cursor: 'next', snapshot_tip: {slot: 10}, coverage: {tip: {slot: 10}}};
  }};
  const again = createTelemetry({api: chain.api, history: restarting, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: fakeDocument(), timeZone: 'UTC'});
  again.start();
  await clock.advance(3000);
  assert.equal(restarting.calls, 4);
  assert.notEqual(again.snapshot().daily.status, 'unavailable');
  assert.notEqual(again.snapshot().daily.status, 'loading');
  again.stop();
});

test('stop leaves nothing running and nothing reads afterwards', async () => {
  const clock = fakeClock(), chain = fakeChain(clock), page = fakeDocument();
  const rows = Array.from({length: 500}, (_, i) => ({signature: 'r' + i, slot: 100_000 - i, block_time_ms: clock.now() - i * 1000}));
  const history = fakeHistory(clock, rows, {tipSlot: 100_000});
  const store = createTelemetry({api: chain.api, history, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, document: page, timeZone: 'UTC'});
  store.start();
  store.setRange(1000);
  await clock.advance(600);
  store.stop();
  assert.equal(clock.pending() <= 1, true, 'only a read already on its way may still answer');
  await clock.advance(100);
  assert.equal(clock.pending(), 0);
  assert.equal(page.listeners.size, 0);
  const calls = chain.calls.length, pages = history.calls.length;
  await clock.advance(600_000);
  assert.equal(chain.calls.length, calls);
  assert.equal(history.calls.length, pages);
  assert.equal(store.snapshot().running, false);
  assert.deepEqual(RANGES, [100, 300, 1000]);
  // It can start again.
  store.start();
  await clock.advance(1000);
  assert.ok(chain.calls.length > calls);
  store.stop();
});

test('a listener that throws does not stop the store or other listeners', async () => {
  const {clock, store} = setup();
  let heard = 0;
  store.subscribe(() => { throw new Error('view bug'); });
  store.subscribe(() => { heard++; });
  store.subscribe('not a function')();
  store.start();
  await clock.advance(1000);
  assert.ok(heard > 0);
  assert.equal(store.snapshot().blocks.status, 'ready');
  store.stop();
});

test('the supply and market cap that come with the counters are kept, and checked', async () => {
  const {clock, chain, store} = setup();
  const plain = chain.api.stats;
  chain.api.stats = async options => ({...await plain(options), circulating_supply: '1234500000000', market_cap_quote_raw: '987654321',
    market_cap_quote_decimals: 6, supply_stale: true});
  store.start();
  await clock.advance(1000);
  let view = store.snapshot().chain;
  assert.equal(view.circulatingSupply, '1234500000000');
  assert.equal(view.marketCapRaw, '987654321');
  assert.equal(view.marketCapDecimals, 6);
  assert.equal(view.supplyStale, true);
  store.stop();
  // A market cap without readable decimals is not a market cap; Testnet sends neither.
  const other = setup();
  const base = other.chain.api.stats;
  other.chain.api.stats = async options => ({...await base(options), market_cap_quote_raw: '5', market_cap_quote_decimals: 'six', circulating_supply: -1});
  other.store.start();
  await other.clock.advance(1000);
  view = other.store.snapshot().chain;
  assert.equal(view.marketCapRaw, null);
  assert.equal(view.marketCapDecimals, null);
  assert.equal(view.circulatingSupply, null);
  assert.equal(view.supplyStale, false);
  other.store.stop();
});

test('an older page kept from an earlier moment is not joined across the hole; the walk asks again and fills in', async () => {
  const {clock, chain, store} = setup();
  const live = chain.api.recentBlocks;
  let kept = 2;
  // The first two reads of page 2 come from a copy made 30 blocks ago, so they end well below the run.
  chain.api.recentBlocks = async (page, size) => {
    const answer = await live(page, size);
    if (page === 2 && kept-- > 0) {
      const old = chain.blocks.slice(-1000 - 30, -30).reverse();
      return {...answer, blocks: old.slice(100, 200)};
    }
    return answer;
  };
  store.start();
  await clock.advance(1000);
  store.setRange(300);
  await clock.advance(20_000);
  const view = store.snapshot();
  assert.equal(view.blocks.window, 300);
  assert.deepEqual(view.blocks.list.map(block => block.slot), chain.blocks.slice(-300).map(block => block.slot), 'no hole is joined over');
  assert.ok(view.blocks.list.every(block => block.seconds === null || block.seconds <= 10), 'no made-up long wait');
  store.stop();
});

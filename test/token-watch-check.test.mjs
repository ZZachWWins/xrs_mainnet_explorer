// Checking watched tokens again: which tokens a round takes, which node reads it makes and how many
// at once, and when a check fails or simply finds no price. A hand-made node client stands in for
// the network; it counts every call and the reads in flight. Synthetic figures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {planRound, checkRound, poolPriceParts, CHECK_ROUND, CHECK_IN_FLIGHT, RECENT_MS} from '../src/token-watch-check.mjs';
import {createTokenWatchlist} from '../src/watchlist.mjs';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0), MIN = 60_000;
const XRS_FLOOR = 1_000n * 10n ** 9n;
const entry = (id, at, extra = {}) => ({token_id: id, symbol: 'T', name: null, decimals: 0, added: T0 - 10 * MIN, pool: null, quote: null,
  now: {at, supply: '1000', holders: 1, rt: null, rq: null}, shown: null, base: null, ...extra});
const row = (id, supply = '1000', extra = {}) => ({token_id: id, symbol: 'S' + id, name: 'Name ' + id, decimals: 0, current_supply: supply, ...extra});
const pool = (token, quote, tokenReserve, quoteReserve, extra = {}) => ({token_a: token, token_b: quote, reserve_a: String(tokenReserve), reserve_b: String(quoteReserve),
  fee_bps: 30, is_active: true, ...extra});
const tick = () => new Promise(resolve => setTimeout(resolve, 1));

/**
 * A node client: `tokens` (id → row or {stale row}), `holders` (id → count or 'stale' or 'fail'), `pools`
 * (id → state or null). Each read waits a few ticks, so several overlap. Archive-shaped methods are there
 * only to show they are never called.
 */
function fakeApi({tokens = {}, holders = {}, pools = {}, rowsAnswer = null, slow = 3} = {}) {
  const calls = [];
  let inFlight = 0, most = 0;
  const read = async (name, args, answer) => {
    calls.push([name, ...args]);
    inFlight++; most = Math.max(most, inFlight);
    try { for (let index = 0; index < slow; index++) await tick(); return answer(); } finally { inFlight--; }
  };
  const api = {
    calls, most: () => most, inFlight: () => inFlight,
    reads: name => calls.filter(call => call[0] === name).length,
    balances: () => read('balances', [], () => ({})),
    token: (id, options) => read('token', [id, options], () => {
      const value = tokens[id];
      if (value === 'fail') throw new Error('offline');
      if (value && value.stale) return {row: value.row, stale: true};
      return {row: value ?? null, stale: false};
    }),
    holdersPage: (id, options) => read('holdersPage', [id, options], () => {
      const value = holders[id] ?? 1;
      if (value === 'fail') throw new Error('offline');
      return value === 'stale' ? {rows: [], total: 3, stale: true} : {rows: [], total: value, complete: false};
    }),
    poolState: (id, options) => read('poolState', [id, options], () => {
      const value = pools[id];
      if (value === 'fail') throw new Error('offline');
      return value ?? null;
    }),
    tokenRows: (ids, options) => read('tokenRows', [ids, options], () => {
      if (rowsAnswer) return rowsAnswer(ids);
      return {rows: new Map(ids.filter(id => tokens[id]).map(id => [id, tokens[id]])), stale: false};
    }),
  };
  for (const name of ['coverage', 'tokenRecord', 'tokensMeta', 'poolPrices', 'accountAges', 'searchTokens'])
    api[name] = (...args) => { calls.push([name, ...args]); throw new Error('the archive must not be read'); };
  return api;
}
const archiveCalls = api => api.calls.filter(call => !['balances', 'token', 'holdersPage', 'poolState', 'tokenRows'].includes(call[0]));

test('a round: the tokens checked longest ago, none read in the last minute, none checked already in this page view, five at most', () => {
  assert.equal(CHECK_ROUND, 5); assert.equal(CHECK_IN_FLIGHT, 3); assert.equal(RECENT_MS, 60_000);
  const now = T0;
  const items = [
    entry('newest', now - 30_000), entry('a', now - 9 * MIN), entry('b', now - 8 * MIN), entry('c', now - 7 * MIN),
    entry('d', now - 6 * MIN), entry('e', now - 5 * MIN), entry('f', now - 4 * MIN), entry('g', now - 61_000),
    // Two read at the same moment: the one watched more recently first.
    entry('tie_old', now - 9 * MIN, {added: T0 - 20 * MIN}), entry('tie_new', now - 9 * MIN, {added: T0 - MIN}),
  ];
  const first = planRound(items, {now});
  assert.deepEqual(first.map(item => item.token_id), ['tie_new', 'a', 'tie_old', 'b', 'c']);
  const done = new Set(first.map(item => item.token_id));
  // The next press takes the next five, never one already checked, and never one read under a minute ago.
  const second = planRound(items, {now, done});
  assert.deepEqual(second.map(item => item.token_id), ['d', 'e', 'f', 'g']);
  for (const item of second) done.add(item.token_id);
  assert.deepEqual(planRound(items, {now, done}), []);
  // Never more than five, whatever is asked; nothing for nothing.
  assert.equal(planRound(items, {now, size: 50}).length, 5);
  assert.deepEqual(planRound(null, {now}), []);
});

test('Mainnet: per token the exact read, its holder count and its pool, at most 15 reads a round and 3 in flight, counting a slow balance read', async () => {
  const ids = ['t1', 't2', 't3', 't4', 't5'];
  const tokens = Object.fromEntries(ids.map(id => [id, row(id)]));
  const pools = Object.fromEntries(ids.map(id => ['pool_' + id, pool(id, 'xrs_native', 100, XRS_FLOOR * 2n)]));
  const api = fakeApi({tokens, pools, holders: {t1: 7}});
  const items = ids.map((id, index) => entry(id, T0 - (10 - index) * MIN, {pool: 'pool_' + id, quote: 'xrs_native'}));
  // The page's balance read is still in flight when the round is asked for.
  const balances = api.balances();
  const states = [], startedWhenTold = [], doneWhenTold = [];
  const result = await checkRound(api, items, {after: balances, now: () => T0, onToken: (id, state) => {
    states.push([id, state]);
    if (state === 'checking') {
      startedWhenTold.push([id, api.reads('token')]);
      doneWhenTold.push(api.calls.filter(call => call[0] !== 'balances').length - api.inFlight());
    }
  }});
  assert.ok(api.most() <= 3, `at most 3 in flight, saw ${api.most()}`);
  assert.equal(api.calls[0][0], 'balances');
  const reads = api.calls.filter(call => call[0] !== 'balances');
  assert.equal(reads.length, 15); assert.ok(reads.length <= 3 * CHECK_ROUND);
  assert.deepEqual([api.reads('token'), api.reads('holdersPage'), api.reads('poolState')], [5, 5, 5]);
  // The same reads the token's page makes: the exact read with its state, the first holders page of 25.
  assert.deepEqual(api.calls.find(call => call[0] === 'token').slice(1), ['t1', {optional: true, withState: true}]);
  assert.deepEqual(api.calls.find(call => call[0] === 'holdersPage').slice(1), ['t1', {limit: 25, optional: true}]);
  assert.deepEqual(api.calls.find(call => call[0] === 'poolState').slice(1), ['pool_t1', {optional: true}]);
  assert.deepEqual(result.checked.sort(), ids); assert.deepEqual(result.failed, []); assert.equal(result.allFailed, false);
  assert.deepEqual(result.fresh.get('t1'), {at: T0, supply: '1000', holders: 7, rt: '100', rq: String(XRS_FLOOR * 2n), pool: 'pool_t1',
    symbol: 'St1', name: 'Name t1', decimals: 0});
  assert.deepEqual(states.filter(([id]) => id === 't1').map(([, state]) => state === 'checking' ? state : Object.keys(state)[0]), ['checking', 'fresh']);
  // 'checking' is told as a token's own read starts, never while it waits behind three others: when
  // each token is told, exactly the exact reads of the tokens before it have been made, and no more
  // than three tokens are being checked before a read has finished.
  assert.deepEqual(startedWhenTold, [['t1', 0], ['t2', 1], ['t3', 2], ['t4', 3], ['t5', 4]]);
  assert.ok(doneWhenTold.slice(0, 3).every(done => done === 0) && doneWhenTold.slice(3).every(done => done > 0), String(doneWhenTold));
  assert.deepEqual(archiveCalls(api), [], 'no archive method is ever called');
  // A token with no pool costs two reads.
  const lean = fakeApi({tokens});
  await checkRound(lean, [entry('t1', T0 - MIN)], {now: () => T0});
  assert.deepEqual(lean.calls.map(call => call[0]), ['token', 'holdersPage']);
});

test('a token the exact read does not find fails its check, and its holders are not read', async () => {
  const api = fakeApi({tokens: {t1: row('t1')}});
  const states = [];
  const result = await checkRound(api, [entry('t1', T0 - MIN), entry('gone', T0 - MIN)], {now: () => T0, onToken: (id, state) => states.push([id, state])});
  assert.deepEqual(result.checked, ['t1']); assert.deepEqual(result.failed, ['gone']); assert.equal(result.allFailed, false);
  assert.deepEqual(api.calls.filter(call => call[0] === 'holdersPage').map(call => call[1]), ['t1']);
  assert.deepEqual(states.filter(([id]) => id === 'gone').map(([, state]) => state), ['checking', {failed: 'not-found'}]);
});

test('a kept copy from any read, or a read that fails, fails the whole check and nothing is stored', async () => {
  let clock = T0;
  const storage = new Map(), store = createTokenWatchlist({storage: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key)}, now: () => clock});
  const ids = ['stale_exact', 'stale_holders', 'stale_pool', 'failing_pool', 'good'];
  for (const id of ids) store.add({token_id: id, current_supply: '1000', decimals: 0, holder_count: 1, price: {pool: 'pool_' + id, quote: 'xrs_native', rt: '1', rq: '2'}});
  clock += 10 * MIN;
  const live = pool('x', 'xrs_native', 100, XRS_FLOOR);
  const api = fakeApi({
    tokens: {stale_exact: {stale: true, row: row('stale_exact')}, stale_holders: row('stale_holders'), stale_pool: row('stale_pool'), failing_pool: row('failing_pool'), good: row('good', '1500')},
    holders: {stale_holders: 'stale'},
    pools: {pool_stale_exact: pool('stale_exact', 'xrs_native', 100, XRS_FLOOR), pool_stale_holders: pool('stale_holders', 'xrs_native', 100, XRS_FLOOR),
      pool_stale_pool: {...pool('stale_pool', 'xrs_native', 100, XRS_FLOOR), stale: true}, pool_failing_pool: 'fail', pool_good: {...live, token_a: 'good'}},
  });
  const before = new Map(store.list().map(item => [item.token_id, item.now]));
  const result = await checkRound(api, store.list(), {now: () => clock, store});
  assert.deepEqual(result.checked, ['good']); assert.deepEqual(result.failed.sort(), ['failing_pool', 'stale_exact', 'stale_holders', 'stale_pool']);
  for (const id of result.failed) assert.deepEqual(store.list().find(item => item.token_id === id).now, before.get(id), id);
  const good = store.list().find(item => item.token_id === 'good');
  assert.deepEqual(good.now, {at: clock, supply: '1500', holders: 1, rt: '100', rq: String(XRS_FLOOR)});
  assert.deepEqual(good.shown, good.now);
  // Every check of a round failing is said once, for the "Try again" button.
  const offline = fakeApi({tokens: {a: 'fail', b: 'fail'}});
  const down = await checkRound(offline, [entry('a', T0 - MIN), entry('b', T0 - MIN)], {now: () => T0});
  assert.equal(down.allFailed, true); assert.deepEqual(down.checked, []);
});

test('a pool that no longer prices the token is an answer: the check stores no price', async () => {
  const supply = '1000000';
  const cases = {
    closed: pool('closed', 'xrs_native', 100, XRS_FLOOR, {is_active: false}),
    small: pool('small', 'xrs_native', 100, XRS_FLOOR - 1n),
    empty: pool('empty', 'xrs_native', 0, XRS_FLOOR),
    more_than_exists: pool('more_than_exists', 'xrs_native', 1_000_001, XRS_FLOOR),
    usdc_no_rate: pool('usdc_no_rate', 'xeris_usdc', 100, 10n ** 12n),
    other_quote: pool('other_quote', 'xeris_usdc', 100, XRS_FLOOR),
    other_token: pool('someone_else', 'xrs_native', 100, XRS_FLOOR),
    not_a_pool: null,
  };
  // usdc_no_rate is checked further down: without the XRS price its xUSDC pool is not measured at all.
  const ids = Object.keys(cases).filter(id => id !== 'usdc_no_rate');
  const tokens = Object.fromEntries(ids.map(id => [id, row(id, supply)]));
  const pools = Object.fromEntries(ids.map(id => ['pool_' + id, cases[id]]));
  for (let at = 0; at < ids.length; at += CHECK_ROUND) {
    const round = ids.slice(at, at + CHECK_ROUND).map(id => entry(id, T0 - MIN, {pool: 'pool_' + id, quote: id === 'usdc_no_rate' ? 'xeris_usdc' : 'xrs_native'}));
    const result = await checkRound(fakeApi({tokens, pools}), round, {now: () => T0});
    assert.deepEqual(result.failed, []);
    for (const item of round) {
      const fresh = result.fresh.get(item.token_id);
      assert.deepEqual([fresh.rt, fresh.rq, fresh.pool, fresh.supply], [null, null, null, supply], item.token_id);
    }
  }
  // With the XRS price, an xUSDC side is measured and prices the token; quote side on either side of the pool.
  const rate = {numerator: '1', denominator: '1000'};   // 1 raw xUSDC per 1,000 raw XRS
  assert.deepEqual(poolPriceParts(cases.usdc_no_rate, {pool: 'p', quote: 'xeris_usdc', tokenId: 'usdc_no_rate', supply, xrsQuote: rate}), {rt: '100', rq: '1000000000000'});
  assert.equal(poolPriceParts(cases.usdc_no_rate, {pool: 'p', quote: 'xeris_usdc', tokenId: 'usdc_no_rate', supply, xrsQuote: null}), null);
  // A pool that would price the token, but against another quote token than the entry's: no price.
  assert.equal(poolPriceParts(cases.usdc_no_rate, {pool: 'p', quote: 'xrs_native', tokenId: 'usdc_no_rate', supply, xrsQuote: rate}), null);
  const moved = await checkRound(fakeApi({tokens: {usdc_no_rate: row('usdc_no_rate', supply)}, pools: {pool_usdc: cases.usdc_no_rate}}),
    [entry('usdc_no_rate', T0 - MIN, {pool: 'pool_usdc', quote: 'xrs_native'})], {now: () => T0, xrsQuote: rate});
  assert.deepEqual(moved.failed, []);
  assert.deepEqual(['rt', 'rq', 'pool'].map(name => moved.fresh.get('usdc_no_rate')[name]), [null, null, null]);
  // Without the XRS price an xUSDC pool is not measured: the check fails and a stored price is kept, no pool read.
  const kept = new Map(), store = createTokenWatchlist({storage: {getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value),
    removeItem: key => kept.delete(key)}, now: () => T0 - MIN});
  store.add({token_id: 'usdc_no_rate', symbol: 'U', name: 'U', decimals: 0, current_supply: supply, holder_count: 1,
    price: {pool: 'pool_usdc', quote: 'xeris_usdc', rt: '100', rq: '1000000000000'}});
  const before = store.list()[0].now;
  assert.equal(before.rq, '1000000000000');
  const api = fakeApi({tokens: {usdc_no_rate: row('usdc_no_rate', supply)}, pools: {pool_usdc: cases.usdc_no_rate}});
  const unmeasured = await checkRound(api, store.list(), {now: () => T0, store});
  assert.deepEqual(unmeasured.failed, ['usdc_no_rate']);
  assert.deepEqual(store.list()[0].now, before);
  const flipped = {token_a: 'xrs_native', token_b: 'tok', reserve_a: String(XRS_FLOOR), reserve_b: '5', fee_bps: 30, is_active: true};
  assert.deepEqual(poolPriceParts(flipped, {pool: 'p', quote: 'xrs_native', tokenId: 'tok', supply: '5'}), {rt: '5', rq: String(XRS_FLOOR)});
});

test('Testnet: one read of the round\'s token rows, then the pools; no holder reads', async () => {
  const ids = ['ta', 'tb', 'tc'];
  const tokens = Object.fromEntries(ids.map(id => [id, row(id)]));
  const api = fakeApi({tokens, pools: {pool_ta: pool('ta', 'xrs_native', 100, XRS_FLOOR)}});
  const items = ids.map(id => entry(id, T0 - MIN, id === 'ta' ? {pool: 'pool_ta', quote: 'xrs_native'} : {}));
  const result = await checkRound(api, items, {network: 'testnet', now: () => T0});
  assert.deepEqual(api.calls.map(call => call[0]), ['tokenRows', 'poolState']);
  assert.deepEqual(api.calls[0].slice(1), [ids, {optional: true}]);
  assert.deepEqual(result.checked.sort(), ids);
  assert.deepEqual([result.fresh.get('ta').holders, result.fresh.get('ta').rt], [null, '100']);
  // A kept copy of the rows, or a read that fails (a time-out), fails every token of the round.
  for (const rowsAnswer of [() => ({rows: new Map(ids.map(id => [id, tokens[id]])), stale: true}), () => { throw new Error('time-out'); }]) {
    const down = await checkRound(fakeApi({tokens, rowsAnswer}), items, {network: 'testnet', now: () => T0});
    assert.deepEqual(down.failed.sort(), ids); assert.equal(down.allFailed, true);
  }
});

test('a round never throws: a failing listener, a failing store, an empty round', async () => {
  const api = fakeApi({tokens: {t1: row('t1')}});
  const result = await checkRound(api, [entry('t1', T0 - MIN)], {now: () => T0, onToken: () => { throw new Error('listener'); },
    store: {checked: () => { throw new Error('store'); }}});
  assert.deepEqual(result.checked, ['t1']);
  assert.deepEqual(await checkRound(api, [], {}), {checked: [], failed: [], allFailed: false, fresh: new Map()});
  // A round is five tokens at most, whatever is handed over.
  const many = fakeApi({tokens: Object.fromEntries(Array.from({length: 9}, (_, index) => ['m' + index, row('m' + index)]))});
  await checkRound(many, Array.from({length: 9}, (_, index) => entry('m' + index, T0 - MIN)), {now: () => T0});
  assert.equal(many.reads('token'), CHECK_ROUND);
});

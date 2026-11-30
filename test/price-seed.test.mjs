// The committed price seed: every change of the XRS/xUSDC pool from its creation,
// rebuilt from the archive. These checks replay it again with the same arithmetic,
// and run the builder against a stand-in preview so its refusals are covered too.
import test from 'node:test';
import assert from 'node:assert/strict';
import SEED from '../data/price-seed.json' with {type: 'json'};
import {applyPoolEvent, checkSeed, swapOutput} from '../src/market-samples.mjs';
import {buildSeed, replayPool} from '../scripts/build-price-seed.mjs';

test('the seed ends exactly on the reserves it was checked against', () => {
  const last = SEED.entries.at(-1);
  assert.equal(last.reserve_a, SEED.checked.reserve_a);
  assert.equal(last.reserve_b, SEED.checked.reserve_b);
  // The node's reserves when the seed was built (2,466.055199338 wXRS and 35.101886 xUSDC).
  assert.deepEqual([SEED.checked.reserve_a, SEED.checked.reserve_b], ['2466055199338', '35101886']);
  assert.ok(SEED.checked.observed_at_ms >= last.time_ms);
  assert.equal(checkSeed(SEED), 30);
});

test('replaying the seed with the same arithmetic reproduces every entry', () => {
  assert.deepEqual(SEED.entries.map(entry => entry.event), ['pool_created', 'swap', 'swap', 'liquidity_added', 'liquidity_added']);
  let state = null;
  for (const entry of SEED.entries) {
    state = applyPoolEvent(state, entry);
    assert.equal(String(state.reserveA), entry.reserve_a, 'slot ' + entry.slot);
    assert.equal(String(state.reserveB), entry.reserve_b, 'slot ' + entry.slot);
    if (entry.event === 'swap') assert.equal(String(state.out), entry.amounts.amount_out);
  }
  // Worked by hand: 500,000 xUSDC raw in, 0.3% kept, 498,500 buys 709,700,000,000 * 498,500 / 10,597,531 XRS raw.
  assert.equal(swapOutput(10_099_031n, 709_700_000_000n, 500_000n, 30), 33_383_761_746n);
  // Each entry follows its block: slots and times never run backwards.
  for (let index = 1; index < SEED.entries.length; index++) {
    assert.ok(SEED.entries[index].slot > SEED.entries[index - 1].slot);
    assert.ok(SEED.entries[index].time_ms >= SEED.entries[index - 1].time_ms);
  }
});

test('a seed with any entry changed, missing or reordered is refused', () => {
  const variants = [
    seed => { seed.entries[1].amounts.amount_in = '500001'; },
    seed => { seed.entries[3].reserve_a = '1412242079736'; },
    seed => { seed.entries.splice(2, 1); },
    seed => { [seed.entries[1], seed.entries[2]] = [seed.entries[2], seed.entries[1]]; },
    seed => { seed.checked.reserve_b = '35101887'; },
    seed => { seed.chain_id = 'xeris-testnet'; },
    seed => { seed.entries[4].event = 'liquidity_removed'; },
  ];
  for (const change of variants) {
    const seed = structuredClone(SEED);
    change(seed);
    assert.throws(() => checkSeed(seed));
  }
});

// A stand-in for the preview: the archive's two pages, the pool's blocks, and the node now.
function preview(rows, {reserves = SEED.checked} = {}) {
  const calls = [];
  const blocks = new Map(SEED.entries.map(entry => [entry.slot, entry.time_ms]));
  const answer = body => new Response(JSON.stringify(body), {headers: {'content-type': 'application/json'}});
  return {calls, fetchImpl: async url => {
    const {pathname, search} = new URL(url);
    calls.push(pathname + search);
    if (pathname.endsWith('/coverage')) return answer({coverage: {chain_id: 'xeris-mainnet-v4', indexed_from: 1, gaps: []}});
    if (pathname.endsWith('/transactions')) return answer(search ? {data: rows.slice(2), cursor: null} : {data: rows.slice(0, 2), cursor: 'next'});
    const block = pathname.match(/\/block\/(\d+)$/);
    if (block) return answer({data: {slot: Number(block[1]), poh_timestamp: blocks.get(Number(block[1]))}});
    if (pathname.endsWith('/v2/pools')) return answer({pools: [{pool_id: 'xrs-xusdc-mainnet-v1', reserve_a: Number(reserves.reserve_a), reserve_b: Number(reserves.reserve_b)}]});
    if (pathname.endsWith('/market/supply')) return answer({observed_at_ms: String(SEED.checked.observed_at_ms), as_of: {slot: String(SEED.checked.slot)},
      market: {price_quote_raw_numerator: reserves.reserve_b, price_xrs_raw_denominator: reserves.reserve_a}});
    return new Response('{}', {status: 404});
  }};
}
// The pool's five transactions as the archive decodes them, newest first, among others.
function archiveRows() {
  const call = (method, args) => ({type: 'contract_call', contract_id: 'xrs-xusdc-mainnet-v1', method, args_json: args});
  const decoded = [
    {type: 'contract_deploy', contract_id: 'xrs-xusdc-mainnet-v1', contract_type: 'swap',
      params_json: '{"token_a":"xrs_native","token_b":"xeris_usdc","amount_a":709700000000,"amount_b":10099031,"fee_bps":30}'},
    call('swap_b_to_a', {amount: 500000, min_output: 33216842938}),
    call('swap_a_to_b', {amount: 33383761746, min_output: 494660}),
    call('add_liquidity', {amount_a: 702542079735, amount_b: 10000000, min_amount_a: 702542079735, min_amount_b: 10000000}),
    call('add_liquidity', {amount_a: 1053813119603, amount_b: 15000000, min_amount_a: 1053813119603, min_amount_b: 15000000}),
  ];
  const rows = SEED.entries.map((entry, index) => ({signature: entry.signature, slot: entry.slot, position: 0, status: 'confirmed',
    instructions: [{index: 0, decoded: decoded[index]}]}));
  rows.push({signature: 'x'.repeat(64), slot: 30000, position: 0, status: 'confirmed', instructions: [{index: 0, decoded: {type: 'native_transfer'}}]});
  return rows.reverse();
}

test('the builder replays the archive to the same seed, paced, and refuses one that lands anywhere else', async () => {
  const waits = [], source = preview(archiveRows());
  const seed = await buildSeed({base: 'http://127.0.0.1:8770', fetchImpl: source.fetchImpl, wait: async ms => { waits.push(ms); }});
  assert.deepEqual(seed.entries, SEED.entries);
  assert.deepEqual(seed.checked, SEED.checked);
  assert.ok(source.calls.every(path => path.startsWith('/.netlify/functions/history/') || path.startsWith('/networks/mainnet/')));
  assert.equal(source.calls.length, 2 + 1 + SEED.entries.length + 2);
  assert.ok(waits.every(ms => ms > 0 && ms <= 1000));
  // A pool that holds one unit more than the replay gives: nothing is written.
  const off = preview(archiveRows(), {reserves: {reserve_a: '2466055199339', reserve_b: '35101886'}});
  await assert.rejects(buildSeed({fetchImpl: off.fetchImpl, wait: async () => {}}), /no seed written/);
  // An outcome the archive does not know, or a method the replay does not know, stops the build.
  const unknown = archiveRows(); unknown[1].status = 'unknown';
  await assert.rejects(buildSeed({fetchImpl: preview(unknown).fetchImpl, wait: async () => {}}), /no known outcome/);
  assert.throws(() => replayPool([{slot: 1, decoded: {type: 'contract_call', method: 'remove_liquidity', args_json: {}}}]), /Unknown pool method/);
});

test('the two Mainnet swaps after the seed land on the reserves the node reports', () => {
  // Blocks 192,723 and 192,727. The second swaps 141 raw xUSDC: its fee rounds down to nothing,
  // and only then does the pool end on the node's reserves (read on 2026-11-30).
  let pool = {reserveA: BigInt(SEED.checked.reserve_a), reserveB: BigInt(SEED.checked.reserve_b), feeBps: 30};
  pool = applyPoolEvent(pool, {event: 'swap', amounts: {direction: 'a_to_b', amount_in: '10000000'}});
  pool = applyPoolEvent(pool, {event: 'swap', amounts: {direction: 'b_to_a', amount_in: '141'}});
  assert.equal(pool.out, 9_905_883n);
  assert.deepEqual([pool.reserveA, pool.reserveB], [2_466_055_293_455n, 35_101_886n]);
  // The fee is rounded down on its own: 141 units at 30 points pay no fee, 334 pay one unit.
  assert.equal(swapOutput(1_000_000n, 1_000_000n, 141n, 30), 1_000_000n * 141n / 1_000_141n);
  assert.equal(swapOutput(1_000_000n, 1_000_000n, 334n, 30), 1_000_000n * 333n / 1_000_333n);
});

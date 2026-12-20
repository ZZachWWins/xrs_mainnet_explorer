import test from 'node:test';
import assert from 'node:assert/strict';
import seed from '../data/volume-seed.json' with {type: 'json'};
import {CHAIN_ID, POOL_ID, swapOutput} from '../src/market-samples.mjs';
import {aggregate, describeVolume, readVolume, replayPool} from '../src/market-volume.mjs';
import {advanceVolume, VOLUME_KEY, volumeDocument} from '../src/market-rollup.mjs';
import {createVolumeFunction} from '../netlify/functions/market-volume.mjs';

const start = seed.through, hash = 'a'.repeat(64), ms = start.ms + 300000, slot = start.slot + 90;
const amount = 12_345_678_912_345n;
const out = swapOutput(BigInt(start.reserve_a), BigInt(start.reserve_b), amount, 30);
const end = {...start, ms, slot, block_hash: hash, reserve_a: String(BigInt(start.reserve_a) + amount),
  reserve_b: String(BigInt(start.reserve_b) - out)};
const next = {...end, observed_at_ms: ms + 300000, slot: slot + 90};
const op = {contract_id: POOL_ID, method: 'swap_a_to_b', args_json: {amount: String(amount), min_output: String(out)}};
const tx = () => ({slot, position: 0, block_time_ms: ms - 1, block_hash: hash, status: 'confirmed',
  instructions: [{decoded: structuredClone(op)}], receipt: {evidence: {canonical_block: {slot, hash},
    meta: {err: null, instructionOutcomes: [{index: 0, ok: true}]}}}});
function store() {
  let data = null, version = 0;
  return {getWithMetadata: async k => {assert.equal(k, VOLUME_KEY); return data;},
    async set(k, text, options) {
      assert.equal(k, VOLUME_KEY);
      if (data ? options.onlyIfMatch !== data.etag : !options.onlyIfNew) return {modified: false};
      data = {data: text, etag: String(++version)};
      return {modified: true};
    }};
}
function archive(rows, alter = () => {}) {
  const tip = {slot: next.slot, hash};
  return async request => {
    const url = new URL(request.url);
    const past = url.pathname.endsWith('/' + start.slot);
    const s = past ? start : end;
    const page = url.searchParams.has('cursor') ? 1 : 0;
    const result = {coverage: {chain_id: CHAIN_ID, gaps: [], tip}, snapshot_tip: tip,
      data: {slot: s.slot, hash: s.block_hash, poh_timestamp: s.ms}};
    if (url.pathname.endsWith('/transactions')) {
      result.data = rows[page];
      result.cursor = rows[page + 1] ? 'next_page' : null;
      alter(result, page);
    }
    return Response.json(result);
  };
}
const prior = {slot: start.slot, position: 0};
const path = 'https://explorer.invalid/.netlify/functions/market-volume';
test('public seed includes early trades and the reserve-reconciled activity after launch', () => {
  assert.equal(describeVolume(seed).all.trades, 167);
  assert.equal(describeVolume(seed).all.xrs_raw, '1215598329405523');
  assert.equal(describeVolume(seed).day.trades, 92);
  const bad = structuredClone(seed); bad.minutes.reverse();
  assert.throws(() => readVolume(bad));
});
test('UTC windows exclude the current partial minute and drop old trades without losing lifetime fees', () => {
  const time = Math.floor(ms / 60000) * 60000;
  const swaps = [time - 86400001, time - 86400000, time - 1, time].map((at, i) =>
    ({ms: at, inputA: Boolean(i % 2), input: 335n, output: 100n, feeBps: 30}));
  const v = aggregate(null, end, swaps);
  assert.deepEqual(describeVolume(v).day, {trades: 2, xrs_raw:'435', xusdc_raw:'435', fee_xrs_raw:'1', fee_xusdc_raw:'1'});
  assert.deepEqual(describeVolume(v).hourly_xusdc_raw, ['100', ...Array(22).fill('0'), '335']);
  const later = describeVolume(aggregate(v, {...next, ms: ms + 90000000}, []));
  assert.equal(later.day.trades, 0);
  assert.deepEqual(later.hourly_xusdc_raw, Array(24).fill('0'));
  assert.equal(later.all.trades, 4);
});
test('tiny buys round their own fees down. Liquidity changes do not add volume', () => {
  let a = {...start, reserve_a: '1000000', reserve_b: '500000', total_lp_shares:'100000'};
  const meta = {slot, pos: 0, ix: 0, ms};
  const b = {...a, slot, reserve_a: '1001000', reserve_b: '500500', total_lp_shares:'100100'};
  const add = {...meta, method:'add_liquidity', args: {amount_a: 10000, amount_b: 500}};
  assert.deepEqual(replayPool(a, b, [add]), []);
  assert.deepEqual(replayPool(b, {...a, slot: slot + 1}, [{...meta, slot:slot + 1, method:'remove_liquidity',args:{lp_shares:100}}]), []);
  const buy = {...meta, method:'swap_b_to_a', args: {amount:141, min_output:281}};
  const trades = replayPool(a, {...a, slot, reserve_a:'999719', reserve_b:'500141'}, [buy]);
  assert.equal(describeVolume(aggregate(null, end, trades)).all.fee_xusdc_raw, '0');
  assert.throws(() => replayPool(a, b, [buy, buy]));
});
test('resume pinned pages, exclude failed swaps, publish once after depth and reserve checks', async () => {
  const db = store();
  const read = archive([[{...tx(), position: 1, status: 'failed'}, tx()], [prior]]);
  assert.equal(await advanceVolume(db, end, read), 'queued');
  assert.equal(await advanceVolume(db, end, read), 'confirming');
  assert.equal(await advanceVolume(db, next, read, {maxPages: 1}), 'scanning');
  assert.equal((await volumeDocument(db)).volume.all.trades, seed.all.trades);
  assert.equal(await advanceVolume(db, next, read), 'recorded');
  assert.equal(await advanceVolume(db, next, read), 'confirming');
  const total = (await volumeDocument(db)).volume.all;
  assert.equal(total.trades, seed.all.trades + 1);
  assert.equal(BigInt(total.xusdc_raw), BigInt(seed.all.xusdc_raw) + out);
  assert.equal(BigInt(total.fee_xrs_raw), BigInt(seed.all.fee_xrs_raw) + amount * 30n / 10000n);
  assert.equal(total.fee_xusdc_raw, seed.all.fee_xusdc_raw);
});
test('never publish unknown outcomes, missing pages, duplicates, wrong chains or reserve differences', async () => {
  for (const modify of [
    r => {r.data[0].status = 'unknown';}, r => {r.data[0].receipt = null;}, r => {r.data.pop();},
    r => {r.data[0].receipt.evidence.meta.instructionOutcomes[0].ok = false;},
    r => {r.data[0].receipt.evidence.canonical_block.hash = 'b'.repeat(64);},
    r => {r.data[0].instructions[0].decoded.args_json.amount = 12;},
    r => {r.data.unshift(r.data[0]);}, r => {r.coverage.gaps = [0];}, r => {r.coverage.chain_id = 'other';},
    r => {r.data[0].instructions[0].decoded.args_json.min_output = String(out + 1n);}
  ]) {
    const db = store(), read = archive([[tx(), prior]], modify);
    await advanceVolume(db, end, read);
    await assert.rejects(advanceVolume(db, next, read));
    assert.deepEqual((await volumeDocument(db)).volume, seed);
  }
});
test('concurrent runs cannot double count and public GET returns only totals', async () => {
  const db = store(), read = archive([[tx(), prior]]);
  await advanceVolume(db, end, read);
  const results = await Promise.all([advanceVolume(db, next, read), advanceVolume(db, next, read)]);
  assert.deepEqual(results.sort(), ['conflict','recorded']);
  const handle = createVolumeFunction({openStore: async () => db});
  const body = await (await handle(new Request(path))).json();
  assert.equal(body.all.trades, seed.all.trades + 1);
  assert.deepEqual(Object.keys(body).sort(), ['all','as_of_ms','chain_id','day','day_end_ms','hourly_xusdc_raw','pool_id','slot']);
  assert.equal((await handle(new Request(path + '?range=24h'))).status, 400);
  assert.equal((await handle(new Request(path, {method:'POST'}))).status, 405);
  const failed = createVolumeFunction({openStore: async () => {throw new Error('internal error')}});
  const r = await failed(new Request(path));
  assert.equal(r.status, 503); assert.doesNotMatch(await r.text(), /internal/);
});

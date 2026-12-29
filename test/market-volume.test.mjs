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
const op = {type: 'contract_call', variant: 4, contract_id: POOL_ID, method: 'swap_a_to_b',
  args_json: {amount: String(amount), min_output: String(out)}};
const tx = () => ({slot, position: 0, block_time_ms: ms - 1, block_hash: hash, status: 'confirmed',
  instructions: [{index: 0, decoded: structuredClone(op)}], receipt: {evidence: {slot, canonical_block: {slot, hash},
    meta: {err: null, instructionOutcomes: [{index: 0, ok: true}]}}}});
function outcomes(t, ...flags) {
  assert.equal(t.instructions.length, flags.length);
  const first = flags.indexOf(false);
  t.status = first === -1 ? 'confirmed' : flags.includes(true) ? 'partial' : 'failed';
  t.receipt.evidence.meta = {err: first === -1 ? null : {InstructionError:[first, 'ExecutionFailed']},
    instructionOutcomes: flags.map((ok, index) => ({index, ok}))};
  return t;
}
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
  const read = archive([[{...outcomes(tx(), false), position: 1}, tx()], [prior]]);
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

function binarySwap(method, input, minimum) {
  const args = Buffer.alloc(16);
  args.writeBigUInt64LE(input);
  args.writeBigUInt64LE(minimum,8);
  const encoded = Buffer.alloc(4 + 8 + POOL_ID.length + 8 + method.length + 8 + args.length);
  encoded.writeUInt32LE(4,0);
  let pos = 4;
  for (const field of [Buffer.from(POOL_ID), Buffer.from(method), args]) {
    encoded.writeBigUInt64LE(BigInt(field.length),pos);
    pos += 8;
    pos += field.copy(encoded,pos);
  }
  const t = tx();
  t.instructions[0] = {index:0,program_id:'1'.repeat(32),data_base64:encoded.toString('base64'),
    decoded:{type:'contract_call',variant:4,contract_id:POOL_ID,method,args_base64:args.toString('base64')}};
  return t;
}

// Archive wire variants 13 and 14 bracket a pool call in single-approval XRS trades.
function mixedSwap(sell, executed) {
  const t = sell ? tx() : binarySwap('swap_b_to_a', 12345678n, 1n);
  if (sell) {
    t.instructions[0].index = 1;
    t.instructions.unshift({index: 0, decoded: {type: 'wrap_xrs', variant: 13, amount_raw: String(amount)}});
    return outcomes(t, !executed, executed);
  }
  t.instructions.push({index: 1, decoded: {type: 'unwrap_xrs', variant: 14, amount_raw: '1'}});
  return outcomes(t, executed, !executed);
}

test('the committed pool leg alone determines volume when wrap or unwrap has a different outcome', async () => {
  for (const sell of [true, false]) for (const executed of [true, false]) {
    const input = sell ? amount : 12345678n;
    const output = sell ? out : swapOutput(BigInt(start.reserve_b), BigInt(start.reserve_a), input, 30);
    const target = !executed ? {...start, slot, ms, block_hash: hash} : sell ? end :
      {...end, reserve_a: String(BigInt(start.reserve_a) - output), reserve_b: String(BigInt(start.reserve_b) + input)};
    const db = store(), read = archive([[mixedSwap(sell, executed), prior]]);
    assert.equal(await advanceVolume(db, target, read), 'queued');
    assert.equal(await advanceVolume(db, next, read), 'recorded');
    const {volume} = await volumeDocument(db);
    assert.equal(volume.through.slot, slot);
    if (!executed) assert.deepEqual(volume.all, seed.all);
    else {
      assert.equal(volume.all.trades, seed.all.trades + 1);
      assert.equal(BigInt(volume.all.xrs_raw), BigInt(seed.all.xrs_raw) + (sell ? input : output));
      assert.equal(BigInt(volume.all.xusdc_raw), BigInt(seed.all.xusdc_raw) + (sell ? output : input));
      const fee = sell ? 'fee_xrs_raw' : 'fee_xusdc_raw';
      assert.equal(BigInt(volume.all[fee]), BigInt(seed.all[fee]) + input * 30n / 10000n);
    }
  }
});

test('ambiguous receipts defer even when skipping the pool instruction would reconcile both reserves', async () => {
  const unchanged = {...start, slot, ms, block_hash: hash};
  for (const edit of [
    t => t.status = 'failed', t => t.status = 'confirmed', t => t.receipt = null,
    t => t.receipt.evidence.canonical_block.hash = 'f'.repeat(64),
    t => t.instructions[1].index = 0, (_, m) => m.instructionOutcomes.pop(),
    (_, m) => m.instructionOutcomes.reverse(), (_, m) => m.instructionOutcomes[0].index = 1,
    (_, m) => m.instructionOutcomes[0].ok = 1, (_, m) => m.err = null,
    (_, m) => m.err.InstructionError[0] = 0, (_, m) => m.err.InstructionError[1] = 'Other',
    (_, m) => m.err.extra = true
  ]) {
    const t = mixedSwap(true, false);
    edit(t, t.receipt.evidence.meta);
    const db = store(), read = archive([[t, prior]]);
    await advanceVolume(db, unchanged, read);
    await assert.rejects(advanceVolume(db, next, read), /Volume history check failed/);
    assert.deepEqual((await volumeDocument(db)).volume, seed);
  }
});

test('a pre-outcome continuation is restarted once without changing settled totals', async () => {
  const db = store(), read = archive([[mixedSwap(true, true)], [prior]]);
  await advanceVolume(db, end, read);
  assert.equal(await advanceVolume(db, next, read, {maxPages: 1}), 'scanning');
  const {data, etag} = await db.getWithMetadata(VOLUME_KEY);
  const old = JSON.parse(data);
  delete old.scan.version;
  old.scan.rows = [];
  await db.set(VOLUME_KEY, JSON.stringify(old), {onlyIfMatch: etag});
  assert.equal(await advanceVolume(db, next, read), 'rescan');
  assert.deepEqual((await volumeDocument(db)).volume, seed);
  assert.equal(await advanceVolume(db, next, read), 'recorded');
  assert.equal((await volumeDocument(db)).volume.all.trades, seed.all.trades + 1);
});

test('binary XRS swap receipts reconcile in both directions and never use the limit as output', async () => {
  for (const sell of [true,false]) {
    const input = sell ? amount : 12345678n;
    const output = sell ? out : swapOutput(BigInt(start.reserve_b),BigInt(start.reserve_a),input,30);
    const target = sell ? end : {...end,reserve_a:String(BigInt(start.reserve_a)-output),reserve_b:String(BigInt(start.reserve_b)+input)};
    const db = store(), read = archive([[binarySwap(sell ? 'swap_a_to_b' : 'swap_b_to_a',input,0n), prior]]);
    assert.equal(await advanceVolume(db,target,read),'queued');
    assert.equal(await advanceVolume(db,next,read),'recorded');
    assert.equal(await advanceVolume(db,next,read),'confirming');
    const total = (await volumeDocument(db)).volume.all;
    assert.equal(total.trades,seed.all.trades+1);
    assert.equal(BigInt(total.xrs_raw),BigInt(seed.all.xrs_raw)+(sell?input:output));
    assert.equal(BigInt(total.xusdc_raw),BigInt(seed.all.xusdc_raw)+(sell?output:input));
    const fee = sell ? 'fee_xrs_raw' : 'fee_xusdc_raw';
    assert.equal(BigInt(total[fee]), BigInt(seed.all[fee])+input*30n/10000n);
  }
});

test('invalid binary calls, incomplete confirmations and inconsistent outputs never change XRS volume', async () => {
  for (const edit of [
    i=>i.decoded.args_base64='wrong', i=>i.decoded.args_base64=Buffer.alloc(16).toString('base64'),
    i=>i.data_base64='different', i=>i.decoded.type='transfer', i=>i.decoded.variant=3,
    i=>i.program_id='other', i=>i.index=1, i=>i.decoded.method='add_liquidity', i=>i.decoded.method='swap_b_to_a',
    i=>i.decoded.args_json={}, (i,t)=>t.receipt.evidence.meta.instructionOutcomes[0].ok=false,
    i=>Object.assign(i,binarySwap('swap_a_to_b',amount,out+1n).instructions[0]),
    i=>Object.assign(i,binarySwap('swap_a_to_b',amount+1n,0n).instructions[0])
  ]) {
    const t=binarySwap('swap_a_to_b',amount,0n);
    edit(t.instructions[0],t);
    const db=store(), read=archive([[t,prior]]);
    await advanceVolume(db,end,read);
    await assert.rejects(advanceVolume(db,next,read));
    assert.deepEqual((await volumeDocument(db)).volume.all,seed.all);
  }
});

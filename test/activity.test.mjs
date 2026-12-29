// Synthetic public data only. Covers the shared block-time handling and the
// complete wallet/network transaction feed (archive + newer live rows).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {timestampMs, formatDateTime, formatUTC, relativeAge, createBlockTimes, setTimeLocale} from '../src/chain-time.mjs';
import {activityFromArchive, activityFromLive, archiveInstructions, instructionAmount, mergeActivity, createActivityFeed} from '../src/activity.mjs';
import {createHistoryViews} from '../src/history-views.mjs';
import {transactionStatus} from '../src/view-loaders.mjs';
import {createExplorerAPI} from '../src/explorer-api.mjs';
import {NETWORKS} from '../src/network.mjs';
import {fallbackKit} from '../src/experience.mjs';
import {describeActivity} from '../src/plain.mjs';
import {setNumberLocale} from '../src/numbers.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (turns = 12) => { for (let i = 0; i < turns; i++) await tick(); };
const WALLET = 'A'.repeat(44), OTHER = 'B'.repeat(44), THIRD = 'C'.repeat(44);
const signature = n => String(n).padStart(4, '0') + 'S'.repeat(84);
const coverage = {chain_id: 'xeris-mainnet-v4', indexed_from: 1, tip: {slot: 1000, hash: 'b'.repeat(64)}, counts: {blocks: 1000, transactions: 130}, gaps: []};
const archived = (n, slot, {from = WALLET, to = OTHER, amount = '1000000000', type = 'native_transfer', status = 'confirmed', ...extra} = {}) => ({
  signature: signature(n), slot, signer: from, status, wire_base64: 'AA==',
  instructions: [{index: 0, decoded: type === 'contract_call' ? {type, contract_id: 'pool-1', method: 'swap'} : {type, from, to, amount_raw: amount}}], ...extra});
const liveRow = (n, slot, extra = {}) => ({signature: signature(n), block_slot: slot, from: WALLET, to: OTHER, amount: 2_000_000_000, status: 'confirmed', tx_type: 'native_transfer', ...extra});

function stakingBytes(variant = 9, owner = WALLET, amount = 140_000_000_000_007n) {
  const bytes = Buffer.alloc(20 + Buffer.byteLength(owner));
  bytes.writeUInt32LE(variant); bytes.writeBigUInt64LE(BigInt(Buffer.byteLength(owner)), 4);
  bytes.write(owner, 12); bytes.writeBigUInt64LE(amount, bytes.length - 8);
  return bytes;
}
const archivedStake = (variant = 9, amount = 140_000_000_000_007n) => archived(1, 990, {
  instructions: [{index: 0, program_id: '1'.repeat(32), accounts: [WALLET],
    data_base64: stakingBytes(variant, WALLET, amount).toString('base64'), decoded: {type: 'unparsed_instruction', variant}}],
});
function pqRegistrationBytes({owner = WALLET, keySize = 1952, algorithm = 'dilithium3', level = 3, variant = 50} = {}) {
  const sized = value => { const data = Buffer.from(value), size = Buffer.alloc(8); size.writeBigUInt64LE(BigInt(data.length)); return Buffer.concat([size, data]); };
  const tag = Buffer.alloc(4); tag.writeUInt32LE(variant);
  return Buffer.concat([tag, sized(owner), sized(Buffer.alloc(keySize, 7)), sized(algorithm), Buffer.from([level])]);
}
const archivedPqRegistration = () => archived(2, 989, {instructions: [{index: 0, program_id: '1'.repeat(32), accounts: [WALLET],
  data_base64: pqRegistrationBytes().toString('base64'), decoded: {type: 'unparsed_instruction', variant: 50}}]});

test('PQ-key registrations are named without a monetary amount, while outcomes and raw records stay intact', () => {
  const tx = archivedPqRegistration(), before = JSON.stringify(tx);
  assert.deepEqual(archiveInstructions(tx)[0].decoded, {variant: 50, type: 'pq_key_register', from: WALLET,
    pq_algorithm: 'dilithium3', security_level: 3, public_key_bytes: 1952});
  for (const status of ['confirmed', 'failed', 'unknown']) {
    const row = activityFromArchive({...tx, status});
    assert.deepEqual([row.type, row.kind, row.from, row.amount, row.native, row.amountRaw, row.status],
      ['Post-quantum key registration', 'pq_key_register', WALLET, '—', false, null, status]);
  }
  // The live node uses amount 0 as a non-monetary placeholder, never "0 XRS" or "0 raw units".
  assert.equal(activityFromLive(liveRow(2, 989, {tx_type: 'pq_key_register', amount: 0, to: ''})).amount, '—');
  assert.equal(instructionAmount({type: 'pq_key_register', amount_raw: '0'}), '—');
  assert.equal(JSON.stringify(tx), before);
});

test('PQ-key decoding requires the exact supported layout, canonical bytes, program and signer-owned address', () => {
  const tx = archivedPqRegistration(), ix = tx.instructions[0], raw = pqRegistrationBytes();
  const badBytes = [raw.subarray(0, -1), Buffer.concat([raw, Buffer.from([0])]),
    ...[{keySize: 1951}, {keySize: 1953}, {algorithm: 'Dilithium3'}, {algorithm: 'dilithium5'}, {level: 2},
      {owner: OTHER}, {owner: 'z'.repeat(44)}, {variant: 51}].map(pqRegistrationBytes)];
  const badLength = Buffer.from(raw); badLength.writeBigUInt64LE(2n ** 63n, 12 + WALLET.length); badBytes.push(badLength);
  for (const instruction of [...badBytes.map(bytes => ({...ix, data_base64: bytes.toString('base64')})),
    {...ix, program_id: OTHER}, {...ix, data_base64: 'A'.repeat(10000)}, {...ix, data_base64: ix.data_base64 + '\n'},
    {...ix, decoded: {type: 'unparsed_instruction', variant: 9}}]) {
    assert.equal(archiveInstructions({...tx, instructions: [instruction]})[0], instruction);
  }
});

test('older archive staking bytes produce exact labels and amounts without changing the raw record or outcome', () => {
  for (const [variant, type, direction] of [[9, 'Stake', 'out'], [10, 'Unstake', 'in']]) {
    const tx = archivedStake(variant, 18_446_744_073_709_551_615n), before = JSON.stringify(tx);
    for (const status of ['confirmed', 'failed', 'unknown']) {
      const row = activityFromArchive({...tx, status}, WALLET);
      assert.deepEqual([row.type, row.amount, row.amountRaw, row.native, row.direction, row.from, row.to, row.status],
        [type, '18,446,744,073.709551615 XRS', '18446744073709551615', true, direction, WALLET, '', status]);
    }
    assert.equal(JSON.stringify(tx), before);
  }
});

test('staking fallback rejects wrong programs, owners, variants and malformed wire instead of guessing from a tag', () => {
  const tx = archivedStake(), ix = tx.instructions[0], raw = stakingBytes();
  const malformed = [
    {...ix, program_id: OTHER}, {...ix, data_base64: undefined}, {...ix, data_base64: ' '.repeat(88)},
    {...ix, data_base64: ix.data_base64 + '\n'}, {...ix, data_base64: raw.subarray(0, -1).toString('base64')},
    {...ix, data_base64: Buffer.concat([raw, Buffer.from([0])]).toString('base64')},
    {...ix, data_base64: stakingBytes(11).toString('base64')}, {...ix, decoded: {type: 'unparsed_instruction', variant: 10}},
    {...ix, data_base64: stakingBytes(9, OTHER).toString('base64')},
    {...ix, data_base64: stakingBytes(9, 'z'.repeat(44)).toString('base64')},
  ];
  const oversized = Buffer.from(raw); oversized.writeBigUInt64LE(2n ** 63n, 4);
  malformed.push({...ix, data_base64: oversized.toString('base64')});
  for (const instruction of malformed) {
    const record = {...tx, instructions: [instruction]};
    assert.equal(archiveInstructions(record)[0], instruction);
    assert.equal(activityFromArchive(record).type, 'Unparsed instruction');
    assert.equal(activityFromArchive(record).amount, '—');
  }
  assert.equal(archiveInstructions({...tx, signer: undefined})[0], ix);
  const known = {...ix, decoded: {type: 'contract_call', contract_id: 'existing'}};
  assert.equal(archiveInstructions({...tx, instructions: [known]})[0], known);
});

test('block time accepts milliseconds or seconds and rejects everything that is not a time', () => {
  assert.equal(timestampMs(1795996637186), 1795996637186);
  assert.equal(timestampMs(1795996637), 1795996637000);
  assert.equal(timestampMs('1795996637186'), 1795996637186);
  for (const bad of [0, -1, NaN, Infinity, null, undefined, {}, '', 'soon', 9e15]) assert.equal(timestampMs(bad), null);
});

test('a transaction time always carries its date and a named zone, never a bare clock time', () => {
  const at = Date.UTC(2026, 10, 29, 23, 57, 43);
  assert.equal(formatDateTime(at, {timeZone: 'America/New_York'}), 'Nov 29, 2026, 6:57:43 PM EST');
  assert.equal(formatDateTime(at, {timeZone: 'UTC'}), 'Nov 29, 2026, 11:57:43 PM UTC');
  // The same instant is a different calendar day in Tokyo; the date must say so.
  assert.match(formatDateTime(at, {timeZone: 'Asia/Tokyo'}), /^Nov 30, 2026, 8:57:43 AM /);
  assert.equal(formatUTC(at), '2026-11-29 23:57:43 UTC');
  assert.equal(formatDateTime(null), '—'); assert.equal(formatUTC('never'), '—');
});

test('relative age is exact about units and never reports a future block as old', () => {
  const now = Date.UTC(2026, 10, 30, 12, 0, 0), ago = ms => relativeAge(now - ms, now);
  assert.equal(ago(2_000), 'just now'); assert.equal(ago(42_000), '42 secs ago'); assert.equal(ago(60_000), '1 min ago');
  assert.equal(ago(59 * 60_000), '59 mins ago'); assert.equal(ago(2 * 3_600_000 + 5 * 60_000), '2 hrs 5 min ago');
  assert.equal(ago(23 * 3_600_000), '23 hrs ago'); assert.equal(ago(26 * 3_600_000), '1 day 2 hrs ago');
  assert.equal(ago(12 * 86_400_000), '12 days ago'); assert.equal(ago(70 * 86_400_000), '2 months ago'); assert.equal(ago(800 * 86_400_000), '2 years ago');
  assert.equal(relativeAge(now + 30_000, now), 'just now'); assert.equal(relativeAge(now + 3_600_000, now), '—');
});

test('dates and ages follow the reader language with correct plural forms, English unchanged', () => {
  const now = Date.UTC(2026, 10, 30, 12, 0, 0), at = now - 5 * 60_000;
  assert.equal(relativeAge(at, now), '5 mins ago'); assert.equal(relativeAge(at, now, 'en-GB'), '5 mins ago');
  assert.match(relativeAge(at, now, 'es-ES'), /^hace 5\smin/); assert.match(relativeAge(now - 3 * 3_600_000, now, 'de-DE'), /^vor 3\sStd/);
  assert.notEqual(relativeAge(now - 86_400_000, now, 'ru-RU'), relativeAge(now - 5 * 86_400_000, now, 'ru-RU'));
  assert.equal(relativeAge(now - 1000, now, 'ja-JP'), new Intl.RelativeTimeFormat('ja-JP', {numeric: 'auto', style: 'short'}).format(0, 'second'));
  assert.match(formatDateTime(at, {timeZone: 'UTC', locale: 'es-ES'}), /30\snov\.?\s2026/); assert.equal(relativeAge(at, now, 'not a locale!!'), '5 mins ago');
  setTimeLocale(() => 'fr-FR');
  try { assert.match(relativeAge(at, now), /^il y a 5\smin/); assert.match(formatDateTime(at, {timeZone: 'UTC'}), /30 nov\. 2026/); }
  finally { setTimeLocale('en-US'); }
  setTimeLocale(() => { throw new Error('broken'); }); assert.equal(relativeAge(at, now), '5 mins ago'); setTimeLocale('en-US');
});

const fast = {minIntervalMs: 0, sleep: async () => {}};
test('block times resolve every slot once, in bounded parallel, from the first source that knows', async () => {
  let inflight = 0, maximum = 0; const archive = [], live = [];
  const times = createBlockTimes({...fast, concurrency: 4, readers: [
    async slot => { archive.push(slot); maximum = Math.max(maximum, ++inflight); await tick(); inflight--; if (slot > 30) throw Error('newer than archive'); return 1_795_000_000_000 + slot; },
    async slot => { live.push(slot); return 1_796_000_000_000 + slot; }]});
  const slots = Array.from({length: 40}, (_, i) => i + 1);
  let progress = 0;
  await times.resolve([...slots, ...slots, 0, -3, 1.5, 'x'], {onProgress: () => progress++});
  assert.ok(maximum > 1 && maximum <= 4); assert.equal(archive.length, 40); assert.deepEqual(live, slots.slice(30));
  assert.equal(times.get(7), 1_795_000_000_007); assert.equal(times.get(35), 1_796_000_000_035); assert.ok(progress >= 1);
  await times.resolve(slots); assert.equal(archive.length, 40);
});

test('a failed block-time read is retried later instead of being remembered as missing', async () => {
  let clock = 0, online = false, reads = 0;
  const times = createBlockTimes({now: () => clock, retryMs: 20_000, readers: [async slot => { reads++; if (!online) throw Error('offline'); return 1_795_000_000_000 + slot; }]});
  assert.equal(await times.load(5), null);
  online = true; assert.equal(await times.load(5), null); assert.equal(reads, 1);
  clock = 20_001; assert.equal(await times.load(5), 1_795_000_000_005); assert.equal(reads, 2);
  // Counted, not failed from inside: a reader that throws is caught and retried later, so an assert.fail there could never fail this test.
  let afterNavigation = 0;
  const cancelled = createBlockTimes({...fast, readers: [async slot => { afterNavigation++; return 1_795_000_000_000 + slot; }]});
  await cancelled.resolve([1, 2, 3], {active: () => false});
  assert.equal(afterNavigation, 0, 'must not read after navigation');
});

test('a rate-limited source is paced, backed off and retried until every row has its time', async () => {
  // Virtual clock: a sleeper wakes only when time has really advanced to its deadline.
  let clock = 1_000_000, limited = 6, done = false; const starts = [], pauses = [], timers = [];
  const sleep = ms => new Promise(resolve => { pauses.push(ms); timers.push({at: clock + ms, resolve}); });
  const times = createBlockTimes({now: () => clock, sleep, minIntervalMs: 120, backoffMs: 1500, concurrency: 2, readers: [
    async slot => { starts.push(clock); if (slot % 4 === 0 && limited-- > 0) throw Object.assign(new Error('429'), {code: 'UNAVAILABLE'}); return 1_795_000_000_000 + slot; }]});
  const slots = Array.from({length: 24}, (_, i) => i + 1);
  const work = times.resolve(slots).then(() => { done = true; });
  while (!done) { await tick(); if (timers.length) { timers.sort((a, b) => a.at - b.at); const next = timers.shift(); clock = Math.max(clock, next.at); next.resolve(); } }
  await work;
  assert.ok(slots.every(slot => times.get(slot) === 1_795_000_000_000 + slot));
  // Requests never start closer together than the pace, and a refusal pauses the whole pool.
  const ordered = [...starts].sort((a, b) => a - b);
  assert.ok(ordered.every((at, i) => i === 0 || at - ordered[i - 1] >= 120)); assert.ok(pauses.some(ms => ms >= 1500));
  assert.equal(starts.length, 30);
});

test('a busy source that says when to come back is asked again then, while the other blocks are read', async () => {
  let clock = 5_000_000, done = false; const reads = [], timers = [], busyUntil = new Map([[3, clock + 10_000], [7, clock + 10_000]]);
  const sleep = ms => new Promise(resolve => { timers.push({at: clock + ms, resolve}); });
  const times = createBlockTimes({now: () => clock, sleep, minIntervalMs: 120, concurrency: 2, readers: [async slot => {
    reads.push({slot, at: clock});
    if ((busyUntil.get(slot) ?? 0) > clock) throw Object.assign(new Error('busy'), {code: 'UNAVAILABLE', retryAfterMs: busyUntil.get(slot) - clock});
    return 1_795_000_000_000 + slot;
  }]});
  const slots = Array.from({length: 10}, (_, i) => i + 1), started = clock;
  const work = times.resolve(slots).then(() => { done = true; });
  while (!done) { await tick(); if (timers.length) { timers.sort((a, b) => a.at - b.at); const next = timers.shift(); clock = Math.max(clock, next.at); next.resolve(); } }
  await work;
  assert.ok(slots.every(slot => times.get(slot) === 1_795_000_000_000 + slot), 'every block has its time after one call');
  // The two refused blocks were read twice each: once at the start and once after the wait they were given.
  for (const slot of [3, 7]) {
    const mine = reads.filter(read => read.slot === slot);
    assert.equal(mine.length, 2); assert.ok(mine[1].at >= busyUntil.get(slot));
  }
  // The other eight did not wait for them.
  assert.ok(reads.filter(read => ![3, 7].includes(read.slot)).every(read => read.at - started < 2_000));
  assert.equal(reads.length, 12);
});

test('a source that keeps saying it is busy slows every read, not only the refused blocks', async () => {
  // The archive refuses everything for the first 25 seconds and asks for a 10-second wait each time.
  let clock = 9_000_000, done = false; const started = clock, reads = [], timers = [];
  const sleep = ms => new Promise(resolve => { timers.push({at: clock + ms, resolve}); });
  const times = createBlockTimes({now: () => clock, sleep, minIntervalMs: 120, concurrency: 2, attempts: 3, readers: [async slot => {
    reads.push(clock);
    if (clock - started < 25_000) throw Object.assign(new Error('busy'), {code: 'UNAVAILABLE', retryAfterMs: 10_000});
    return 1_795_000_000_000 + slot;
  }]});
  const slots = Array.from({length: 40}, (_, i) => i + 1);
  const work = times.resolve(slots).then(() => { done = true; });
  while (!done) { await tick(); if (timers.length) { timers.sort((a, b) => a.at - b.at); const next = timers.shift(); clock = Math.max(clock, next.at); next.resolve(); } }
  await work;
  // While it is busy the pool is paused for the time it asked: a handful of reads, not one every 120 ms.
  const whileBusy = reads.filter(at => at - started < 25_000).length;
  assert.ok(whileBusy <= 12, `read ${whileBusy} times while the source said it was busy`);
  assert.ok(slots.filter(slot => times.get(slot) !== null).length >= 30, 'most blocks are read once it answers again');
});

test('a block that could not be read is left alone for a while, unless the caller asks for it again', async () => {
  let clock = 1_000, online = false, reads = 0;
  const times = createBlockTimes({now: () => clock, sleep: async ms => { clock += ms; }, minIntervalMs: 0, attempts: 1, retryMs: 20_000,
    readers: [async slot => { reads++; if (!online) throw Object.assign(new Error('down'), {code: 'UNAVAILABLE'}); return 1_795_000_000_000 + slot; }]});
  await times.resolve([9]); assert.equal(reads, 1); assert.equal(times.get(9), null);
  online = true;
  await times.resolve([9]); assert.equal(reads, 1, 'not asked again so soon');
  await times.resolve([9], {force: true}); assert.equal(reads, 2); assert.equal(times.get(9), 1_795_000_000_009);
});

test('a block no source has is not retried in a loop, and does not slow the rest', async () => {
  let clock = 0; const reads = [], pauses = [];
  const missing = Object.assign(new Error('not indexed'), {code: 'NOT_INDEXED'});
  const times = createBlockTimes({now: () => clock, sleep: async ms => { pauses.push(ms); clock += ms; }, minIntervalMs: 0, readers: [
    async slot => { reads.push(slot); if (slot === 2) throw missing; return 1_795_000_000_000 + slot; }, async () => null]});
  await times.resolve([1, 2, 3]);
  assert.deepEqual(reads.sort(), [1, 2, 3]); assert.equal(times.get(2), null); assert.equal(times.get(3), 1_795_000_000_003); assert.deepEqual(pauses, []);
});

test('settled block times are remembered between visits; recent or corrupt entries are not trusted', async () => {
  const values = new Map(), storage = {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)};
  const nowMs = Date.UTC(2026, 10, 30), old = nowMs - 86_400_000, recent = nowMs - 60_000; let reads = 0;
  const reader = async slot => { reads++; return slot === 2 ? recent : old + slot; };
  await createBlockTimes({...fast, now: () => nowMs, storage, storageKey: 'k', readers: [reader]}).resolve([1, 2, 3]);
  assert.deepEqual(JSON.parse(values.get('k')), {1: old + 1, 3: old + 3});
  const again = createBlockTimes({...fast, now: () => nowMs, storage, storageKey: 'k', readers: [reader]});
  assert.equal(again.get(1), old + 1); assert.equal(again.get(2), null);
  await again.resolve([1, 2, 3]); assert.equal(reads, 4);
  values.set('k', '{"1":"not a time","x":5,"-4":1795000000000}'); assert.equal(createBlockTimes({storage, storageKey: 'k'}).get(1), null);
  values.set('k', 'not json'); createBlockTimes({storage, storageKey: 'k'}); assert.equal(values.has('k'), false);
});

test('archive records become wallet rows with the right direction, counterparty and exact amount', () => {
  const out = activityFromArchive(archived(1, 10, {amount: '19581200000000'}), WALLET);
  assert.deepEqual([out.direction, out.from, out.to, out.amount, out.native, out.type], ['out', WALLET, OTHER, '19,581.2 XRS', true, 'Native transfer']);
  assert.equal(activityFromArchive(archived(2, 11, {from: OTHER, to: WALLET}), WALLET).direction, 'in');
  assert.equal(activityFromArchive(archived(3, 12, {to: WALLET}), WALLET).direction, 'self');
  assert.equal(activityFromArchive(archived(4, 13), null).direction, null);
  const call = activityFromArchive(archived(5, 14, {type: 'contract_call'}), WALLET);
  assert.deepEqual([call.direction, call.to, call.toKind, call.amount, call.native], ['out', 'pool-1', 'contract', '—', false]);
  const token = activityFromArchive(archived(6, 15, {type: 'token_transfer', amount: '500'}), WALLET);
  assert.equal(token.amount, '500 raw units'); assert.equal(token.native, false);
  // The row shows this wallet's own transfer even when it is not the first instruction.
  const multi = archived(7, 16, {from: OTHER, to: THIRD});
  multi.instructions.push({index: 1, decoded: {type: 'native_transfer', from: OTHER, to: WALLET, amount_raw: '7000000000'}});
  const row = activityFromArchive(multi, WALLET);
  assert.deepEqual([row.direction, row.amount, row.type], ['in', '7 XRS', 'Native transfer +1']);
  assert.equal(activityFromArchive(archived(8, 17, {block_time_ms: 1795996637186}), WALLET).timestamp, 1795996637186);
});

test('live node rows keep their reported direction and never label an unknown amount as XRS', () => {
  assert.deepEqual((({direction, amount, type}) => [direction, amount, type])(activityFromLive(liveRow(1, 5), WALLET)), ['out', '2 XRS', 'Native transfer']);
  assert.equal(activityFromLive(liveRow(2, 5, {from: OTHER, to: WALLET}), WALLET).direction, 'in');
  assert.equal(activityFromLive(liveRow(3, 5, {from: '', to: '', tx_type: 'received:native_transfer'}), WALLET).direction, 'in');
  assert.equal(activityFromLive(liveRow(4, 5, {from: '', to: '', tx_type: 'sent'}), WALLET).direction, 'out');
  const call = activityFromLive(liveRow(5, 5, {tx_type: 'contract_call'}), WALLET);
  assert.equal(call.amount, '—'); assert.equal(call.native, false);
  assert.equal(activityFromLive(liveRow(6, 5, {amount: 1.5}), WALLET).amount, '—');
  assert.equal(activityFromLive(liveRow(7, 5, {amount: '28853886037905200'}), WALLET).amount, '28,853,886.0379052 XRS');
  assert.equal(activityFromLive(liveRow(8, 5, {timestamp: 1795996637}), WALLET).timestamp, 1795996637000);
});

test('merged activity is newest first and an archived record wins over its live summary', () => {
  const a = activityFromArchive(archived(1, 10), WALLET), b = activityFromArchive(archived(2, 30), WALLET);
  const merged = mergeActivity([b, a], [activityFromLive(liveRow(3, 40), WALLET), activityFromLive(liveRow(2, 30), WALLET)]);
  assert.deepEqual(merged.map(row => [row.signature, row.source]), [[signature(3), 'live'], [signature(2), 'archive'], [signature(1), 'archive']]);
});

function archiveClient(records, {tip = 1000, pageSize = 100, onPage = () => {}} = {}) {
  return {network: 'mainnet', readiness: async () => ({ready: true, coverage}),
    page: async (kind, cursor, address) => {
      onPage(kind, cursor, address);
      const start = cursor ? Number(cursor) : 0, data = records.slice(start, start + pageSize);
      return {data, cursor: start + pageSize < records.length ? String(start + pageSize) : null, coverage, snapshot_tip: {slot: tip, hash: 'b'.repeat(64)}};
    }};
}
const liveApi = (rows, calls = []) => ({
  accountTransactions: async (address, page, size) => { calls.push(['account', address, page, size]); return {data: rows.slice((page - 1) * size, page * size), pagination: {total: rows.length, page, page_size: size, total_pages: Math.max(1, Math.ceil(rows.length / size))}}; },
  transactions: async (page, size) => { calls.push(['all', page, size]); return {data: rows.slice((page - 1) * size, page * size), pagination: {total: rows.length, page, page_size: size, total_pages: Math.max(1, Math.ceil(rows.length / size))}}; }});

test('a wallet shows its complete archived history, walking archive pages only as the reader pages', async () => {
  const records = Array.from({length: 130}, (_, i) => archived(i + 1, 900 - i, i % 10 === 0 ? {from: OTHER, to: WALLET} : {})), pages = [];
  const feed = createActivityFeed({api: liveApi([]), history: archiveClient(records, {onPage: (...args) => pages.push(args)}), address: WALLET, pageSize: 25});
  const first = await feed.page(0);
  assert.deepEqual([first.mode, first.rows.length, first.complete, first.hasNext, first.total, first.tip], ['archive', 25, false, true, null, 1000]);
  assert.equal(first.rows[0].signature, signature(1)); assert.equal(first.latest.signature, signature(1)); assert.equal(first.first, null);
  assert.deepEqual(pages, [['address', null, WALLET]]);
  await feed.page(2); assert.equal(pages.length, 1);
  // Rows 76-100 are already loaded, so that page never waits for the next archive page.
  const fourth = await feed.page(3); assert.equal(pages.length, 1); assert.equal(fourth.rows.length, 25); assert.equal(fourth.hasNext, true);
  await feed.page(4); assert.equal(pages.length, 2);
  const last = await feed.page(5);
  assert.deepEqual([last.rows.length, last.complete, last.hasNext, last.total, last.pageCount], [5, true, false, 130, 6]);
  assert.equal(last.first.signature, signature(130)); assert.deepEqual(last.counts, {in: 13, out: 117, self: 0});
  assert.equal(new Set((await Promise.all([0, 1, 2, 3, 4, 5].map(n => feed.page(n)))).flatMap(page => page.rows.map(row => row.signature))).size, 130);
});

test('live transactions newer than the archive tip are added once and nothing older is duplicated', async () => {
  const records = [archived(1, 990), archived(2, 950)];
  const live = [liveRow(9, 1010), liveRow(8, 1004), liveRow(1, 990), liveRow(2, 950)];
  const page = await createActivityFeed({api: liveApi(live), history: archiveClient(records), address: WALLET}).page(0);
  assert.deepEqual(page.rows.map(row => [row.slot, row.source]), [[1010, 'live'], [1004, 'live'], [990, 'archive'], [950, 'archive']]);
  assert.deepEqual([page.total, page.complete, page.pendingArchive, page.gap], [4, true, 2, false]);
});

test('a lagging archive is caught up across live pages, and an unbridged hole is reported, not hidden', async () => {
  const live = Array.from({length: 45}, (_, i) => liveRow(500 + i, 2000 - i));
  const caught = await createActivityFeed({api: liveApi([...live, liveRow(1, 990)]), history: archiveClient([archived(1, 990)]), address: WALLET}).page(0);
  assert.deepEqual([caught.total, caught.pendingArchive, caught.gap], [46, 45, false]);
  const endless = Array.from({length: 400}, (_, i) => liveRow(1000 + i, 9000 - i));
  const behind = await createActivityFeed({api: liveApi(endless), history: archiveClient([archived(1, 990)]), address: WALLET}).page(0);
  assert.equal(behind.gap, true); assert.equal(behind.pendingArchive, 200);
});

test('the whole-network list reads the archive total and never asks for a wallet route', async () => {
  const calls = [], pages = [];
  const feed = createActivityFeed({api: liveApi([liveRow(9, 1001)], calls), history: archiveClient([archived(1, 990), archived(2, 980)], {onPage: (...args) => pages.push(args)})});
  const page = await feed.page(0);
  assert.deepEqual(pages, [['transactions', null, null]]); assert.ok(calls.every(call => call[0] === 'all'));
  assert.deepEqual([page.rows.length, page.rows[0].direction, page.counts], [3, null, null]);
});

test('an address with no archived activity is an honest empty answer, with any live rows still shown', async () => {
  const missing = Object.assign(new Error('none'), {code: 'NOT_INDEXED', coverage});
  const history = {network: 'mainnet', readiness: async () => ({ready: true, coverage}), page: async () => { throw missing; }};
  const empty = await createActivityFeed({api: liveApi([]), history, address: WALLET}).page(0);
  assert.deepEqual([empty.mode, empty.rows.length, empty.total, empty.complete], ['archive', 0, 0, true]);
  const fresh = await createActivityFeed({api: liveApi([liveRow(1, 1001)]), history, address: WALLET}).page(0);
  assert.deepEqual([fresh.mode, fresh.rows.length, fresh.total], ['archive', 1, 1]);
});

test('an unavailable archive falls back to the live node and says so; Testnet never contacts the archive', async () => {
  const rows = Array.from({length: 30}, (_, i) => liveRow(i + 1, 100 - i));
  // Calls the archive must not get are recorded, not failed from inside: the feed catches an archive error and falls back to the node.
  const asked = [];
  const down = {network: 'mainnet', readiness: async () => ({ready: false, reason: 'UNAVAILABLE'}), page: async () => { asked.push('archive rows'); throw new Error('archive rows must not be requested'); }};
  const page = await createActivityFeed({api: liveApi(rows), history: down, address: WALLET, pageSize: 25}).page(0);
  assert.deepEqual([page.mode, page.reason, page.rows.length, page.total, page.pageCount, page.hasNext, page.complete], ['live', 'UNAVAILABLE', 25, 30, 2, true, false]);
  const broken = {network: 'mainnet', readiness: async () => ({ready: true, coverage}), page: async () => { throw Object.assign(new Error('x'), {code: 'INVALID_ARCHIVE'}); }};
  assert.equal((await createActivityFeed({api: liveApi(rows), history: broken, address: WALLET}).page(0)).mode, 'live');
  const testnet = {network: 'testnet', readiness: async () => { asked.push('Testnet readiness'); throw new Error('no archive on Testnet'); },
    page: async () => { asked.push('Testnet rows'); throw new Error('no archive on Testnet'); }};
  const recent = await createActivityFeed({api: liveApi(rows.slice(0, 3)), history: testnet}).page(0);
  assert.deepEqual([recent.mode, recent.reason, recent.rows.length, recent.complete], ['live', 'disabled', 3, true]);
  await assert.rejects(createActivityFeed({api: {accountTransactions: async () => { throw Error('offline'); }}, history: down, address: WALLET}).page(0));
  assert.deepEqual(asked, []);
});

test('refresh surfaces only transactions that are actually new', async () => {
  const live = [liveRow(1, 990)], feed = createActivityFeed({api: liveApi(live), history: archiveClient([archived(1, 990)]), address: WALLET});
  assert.equal((await feed.page(0)).rows.length, 1);
  assert.equal(await feed.refresh(), false);
  live.unshift(liveRow(2, 1005));
  assert.equal(await feed.refresh(), true); assert.equal(await feed.refresh(), false);
  const page = await feed.page(0);
  assert.deepEqual(page.rows.map(row => row.slot), [1005, 990]); assert.equal(page.total, 2);
});

test('an archive-mode feed recovers from an old stored snapshot without reusing its cursor', async () => {
  const old = Array.from({length: 130}, (_, i) => archived(i + 1, 900 - i));
  const fresh = [archived(999, 5000), ...old], asked = [];
  let recovered = false, release = null;
  const cover = () => ({...coverage, tip: {slot: recovered ? 5000 : 1000, hash: 'b'.repeat(64)},
    counts: {blocks: recovered ? 5000 : 1000, transactions: recovered ? 131 : 130},
    source: recovered ? 'cloud' : 'blobs', stale: !recovered, verified_at_ms: 1});
  const history = {network: 'mainnet', readiness: async () => ({ready: true, coverage: cover()}),
    page: async (kind, cursor) => {
      asked.push(cursor);
      if (release && cursor === null) await new Promise(resolve => { release = resolve; });
      const rows = recovered ? fresh : old, prefix = recovered ? 'cloud' : 'blobs';
      if (cursor !== null) assert.equal(cursor, prefix + '100', 'a continuation stays with its source');
      const offset = cursor === null ? 0 : 100;
      return {generation: (recovered ? 'c' : 'a').repeat(64), data: rows.slice(offset, offset + 100),
        cursor: offset === 0 ? prefix + '100' : null, coverage: cover(), snapshot_tip: cover().tip};
    }};
  const feed = createActivityFeed({api: liveApi([]), history});
  assert.equal((await feed.page(0)).latest.signature, signature(1));
  recovered = true; release = true;
  const refreshing = feed.refresh(); await settle();
  assert.equal((await feed.page(0)).latest.signature, signature(1), 'checked rows remain visible during the refresh');
  const unblock = release; release = null; unblock();
  assert.equal(await refreshing, true);
  const latest = await feed.page(0), last = await feed.page(5);
  assert.deepEqual([latest.latest.signature, latest.tip, latest.gap, latest.stale], [signature(999), 5000, false, false]);
  assert.equal(last.rows.length, 6);
  assert.deepEqual(asked, [null, null, 'cloud100']);
});

test('archive refresh keeps newer rows through an outage or an older fallback and clears the stale notice on recovery', async () => {
  const rows = [archived(9, 4990)], fresh = {...coverage, tip: {slot: 5000, hash: 'c'.repeat(64)}, source: 'cloud', stale: false};
  let mode = 'fresh';
  const history = {network: 'mainnet', readiness: async () => ({ready: true, coverage: fresh}), page: async () => {
    if (mode === 'down') throw Object.assign(Error('offline'), {code: 'UNAVAILABLE'});
    const stale = mode === 'old', value = stale ? {...coverage, source: 'blobs', stale: true, verified_at_ms: 1} : fresh;
    return {generation: (stale ? 'b' : 'a').repeat(64), data: stale ? [archived(1, 900)] : rows,
      cursor: null, coverage: value, snapshot_tip: value.tip};
  }};
  const feed = createActivityFeed({api: liveApi([]), history});
  await feed.page(0);
  for (const failed of ['down', 'old']) {
    mode = failed; await feed.refresh();
    const kept = await feed.page(0);
    assert.deepEqual([kept.latest.signature, kept.tip, kept.stale], [signature(9), 5000, true]);
  }
  mode = 'fresh'; assert.equal(await feed.refresh(), true);
  assert.deepEqual((({stale, gap}) => [stale, gap])(await feed.page(0)), [false, false]);
  assert.equal(await feed.refresh(), false);
});

test('archive freshness and gap changes repaint even when no transaction row changes', async () => {
  let stale = true;
  const value = () => ({...coverage, stale, verified_at_ms: 1, source: stale ? 'blobs' : 'cloud'});
  const history = {network: 'mainnet', readiness: async () => ({ready: true, coverage: value()}),
    page: async () => ({generation: 'a'.repeat(64), data: [archived(1, 990)], cursor: null, coverage: value(), snapshot_tip: coverage.tip})};
  const feed = createActivityFeed({api: liveApi([]), history});
  assert.deepEqual((({gap, stale}) => [gap, stale])(await feed.page(0)), [true, true]);
  stale = false; assert.equal(await feed.refresh(), true);
  assert.deepEqual((({gap, stale}) => [gap, stale])(await feed.page(0)), [false, false]);
  assert.equal(await feed.refresh(), false);
});

test('archive refresh picks up corrected outcomes in the same tip without changing the row identity', async () => {
  let confirmed = false;
  const history = {network: 'mainnet', readiness: async () => ({ready: true, coverage}), page: async () => ({
    generation: (confirmed ? 'b' : 'a').repeat(64), data: [archived(1, 990, {status: confirmed ? 'confirmed' : 'unknown'})],
    cursor: null, coverage, snapshot_tip: coverage.tip})};
  const feed = createActivityFeed({api: liveApi([]), history});
  assert.equal((await feed.page(0)).rows[0].status, 'unknown');
  confirmed = true; assert.equal(await feed.refresh(), true);
  assert.equal((await feed.page(0)).rows[0].status, 'confirmed');
});

test('a refresh does not replace a snapshot while its continuation is in flight', async () => {
  let firstReads = 0, release;
  const records = Array.from({length: 30}, (_, i) => archived(i + 1, 990 - i));
  const history = {network: 'mainnet', readiness: async () => ({ready: true, coverage}), page: async (kind, cursor) => {
    if (cursor === null) firstReads++; else await new Promise(resolve => { release = resolve; });
    return {data: cursor === null ? records.slice(0, 25) : records.slice(25), cursor: cursor === null ? 'old25' : null,
      coverage, snapshot_tip: coverage.tip};
  }};
  const feed = createActivityFeed({api: liveApi([]), history});
  await feed.page(0);
  const following = feed.page(1); await settle();
  assert.equal(await feed.refresh(), false); assert.equal(firstReads, 1);
  release(); assert.equal((await following).rows.length, 5);
});

// Minimal recursive renderer: expands function components with per-instance hook state.
function mount(build) {
  const stores = new Map(), cleanups = new Map(); let renders = 0;
  function expand(node, path) {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, path + '/' + i));
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const id = path + '<' + (node.props.key ?? node.type.name) + '>', store = stores.get(id) || {state: [], memo: [], effects: []};
      stores.set(id, store); let s = 0, m = 0, e = 0;
      current = {
        useState(initial) { const n = s++; if (!(n in store.state)) store.state[n] = typeof initial === 'function' ? initial() : initial; return [store.state[n], v => { store.state[n] = typeof v === 'function' ? v(store.state[n]) : v; }]; },
        useMemo(fn, deps) { const n = m++, old = store.memo[n]; if (!old || deps.some((v, i) => v !== old.deps[i])) store.memo[n] = {deps, value: fn()}; return store.memo[n].value; },
        useRef(initial) { const n = m++; return (store.memo[n] ||= {current: initial}); },
        useEffect(fn, deps) { const n = e++, old = store.effects[n]; if (!old || deps.some((v, i) => v !== old.deps[i])) { old?.cleanup?.(); store.effects[n] = {deps, cleanup: fn()}; cleanups.set(id + n, () => store.effects[n]?.cleanup?.()); } },
      };
      return expand(node.type({...node.props, children: node.children}), id);
    }
    return {...node, children: (node.children || []).map((child, i) => expand(child, path + '/' + i))};
  }
  let current = null;
  const React = {Fragment: 'fragment', createElement: (type, props, ...children) => ({type, props: props || {}, children: children.flat(Infinity).filter(v => v !== false && v != null)}),
    useState: v => current.useState(v), useMemo: (f, d) => current.useMemo(f, d), useRef: v => current.useRef(v), useEffect: (f, d) => current.useEffect(f, d)};
  const root = build(React);
  return {render: () => { renders++; return expand(root(), 'root'); }, dispose: () => { for (const stop of cleanups.values()) stop(); },
    async ready() { let tree; for (let i = 0; i < 6; i++) { tree = this.render(); await settle(); } return this.render(); }};
}
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : node && typeof node === 'object' ? (node.children || []).map(text).join(' ') : '';
const find = (node, predicate) => node && typeof node === 'object' ? [...(predicate(node) ? [node] : []), ...(node.children || []).flatMap(child => find(child, predicate))] : [];

test('previously unparsed stakes show their label and amount in recent activity and transaction details', async () => {
  const tx = archivedStake(), client = {...archiveClient([tx]), record: async () => ({data: tx, coverage})};
  for (const detail of [false, true]) {
    const ui = mount(React => {
      const View = createHistoryViews(React, 'Link', () => ({pathname: detail ? '/history/transaction/' + tx.signature : '/', search: ''}), client,
        {api: liveApi([]), blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
      return () => React.createElement(detail ? View : View.RecentActivity, detail ? {kind: 'transaction'} : {});
    });
    try {
      const tree = await ui.ready();
      assert.match(text(tree), /Stake/);
      assert.match(text(tree).replace(/\s+/g,' '), /140,000\.000000007 XRS/);
      if (detail) {
        const instruction = find(tree, node => node.props?.className === 'history-instruction')[0];
        assert.match(text(instruction), /Stake/);
        assert.doesNotMatch(text(instruction), /Unparsed instruction/);
      } else assert.doesNotMatch(text(tree), /Unparsed instruction/);
    } finally { ui.dispose(); }
  }
});

test('PQ-key registration is readable in recent activity and transaction detail without an invented transfer', async () => {
  const tx = archivedPqRegistration(), client = {...archiveClient([tx]), record: async () => ({data: tx, coverage})};
  for (const detail of [false, true]) {
    const ui = mount(React => {
      const View = createHistoryViews(React, 'Link', () => ({pathname: detail ? '/history/transaction/' + tx.signature : '/', search: ''}), client,
        {api: liveApi([]), kit: {...fallbackKit(), describeActivity}, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
      return () => React.createElement(detail ? View : View.RecentActivity, detail ? {kind: 'transaction'} : {});
    });
    try {
      const tree = await ui.ready();
      assert.match(text(tree), /Post-quantum key registration/);
      if (detail) {
        const instruction = find(tree, node => node.props?.className === 'history-instruction')[0];
        assert.match(text(instruction), /Post-quantum key registration/);
        assert.match(text(instruction), /"pq_algorithm": "dilithium3"/);
        assert.match(text(instruction), /"security_level": 3/);
        assert.doesNotMatch(text(instruction), /Unparsed instruction| XRS|raw units/);
      } else assert.doesNotMatch(text(tree), /Unparsed instruction| XRS|raw units/);
    } finally { ui.dispose(); }
  }
});

test('the wallet page lists every transaction with its date and time, direction and outcome', async () => {
  const records = [archived(1, 990), archived(2, 950, {from: OTHER, to: WALLET, amount: '5000000000', status: 'partial'}), archived(3, 900, {status: 'unrecognized', block_time_ms: Date.UTC(2026, 10, 20, 8, 0, 0)})];
  const blockReads = [];
  const api = {...liveApi([liveRow(9, 1004)]), block: async slot => { blockReads.push(slot); return {slot, poh_timestamp: Date.UTC(2026, 10, 29, 12, 0, 0) + slot * 1000}; }};
  const client = {...archiveClient(records), record: async (kind, slot) => { if (slot > 1000) throw Error('newer than archive'); return {data: {slot, poh_timestamp: Date.UTC(2026, 10, 28, 12, 0, 0) + slot * 1000}}; }};
  const blockTimes = createBlockTimes({...fast, readers: [async slot => (await client.record('block', slot)).data.poh_timestamp, async slot => (await api.block(slot)).poh_timestamp]});
  const ui = mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), client, {api, blockTimes}); return () => React.createElement(View.AccountActivity, {address: WALLET}); });
  try {
    const tree = await ui.ready(), rows = find(tree, n => n.type === 'tr').slice(1);
    assert.equal(rows.length, 4); assert.match(text(tree), /Showing 1–4 of 4 transactions/); assert.match(text(tree), /Full history through block 1,000, plus 1 newer transaction\./);
    // The visible range line is not a live region: the list refreshes itself every few seconds and must not be read out
    // each time. A hidden status carries the same words, and changes only when the reader changes what is listed.
    const range = find(tree, n => n.props?.className === 'activity-range')[0], spoken = find(tree, n => n.props?.className === 'sr-only' && n.props.role === 'status');
    assert.equal(range.props.role, undefined); assert.equal(text(range), 'Showing 1–4 of 4 transactions');
    assert.equal(spoken.length, 1); assert.equal(text(spoken[0]), 'Showing 1–4 of 4 transactions');
    // Every row has a real <time> with a full date; none is left as N/A or a bare clock time.
    const times = rows.map(row => find(row, n => n.type === 'time')[0]);
    assert.ok(times.every(Boolean)); assert.ok(times.every(node => /^2026-11-(20|28|29)T/.test(node.props.dateTime) && / UTC$/.test(node.props.title)));
    assert.ok(times.every(node => /\b2026\b/.test(text(node)))); assert.doesNotMatch(text(tree), /N\/A/);
    // The archive answered for archived blocks; only the newer live block asked the node. The pre-timed row cost nothing.
    assert.deepEqual(blockReads, [1004]); assert.equal(times[3].props.dateTime, '2026-11-20T08:00:00.000Z');
    // One column names the other side: "To" for money sent, "From" for money received. No row says "This wallet".
    assert.deepEqual(rows.map(row => text(find(row, n => n.props.className === 'activity-with-word')[0])), ['To', 'To', 'From', 'To']);
    assert.doesNotMatch(text(tree), /This wallet|\bOut\b/);
    // Keep the requested amount visible without claiming a credit or debit for an uncertain outcome.
    assert.match(text(rows[2]), /5 XRS/); assert.match(text(rows[0]), /−2 XRS/);
    for (const [row, status] of [[rows[2], 'partial'], [rows[3], 'unrecognized']]) {
      assert.doesNotMatch(text(row), /[+−]\d+ XRS/);
      const badge = find(row, n => String(n.props.className).startsWith('history-outcome'))[0];
      assert.equal(text(badge), transactionStatus(status).label); assert.ok(!badge.props.className.includes('is-positive'));
    }
    // The page writes dates in the reader's own zone, so the expected date is written the same way: in the far
    // west (Pacific/Pago_Pago) 08:00 UTC on Nov 20 is still the evening of Nov 19.
    const spaced = value => value.replace(/\s+/g, ' ');
    assert.match(text(tree), /Received \/ sent\s+1 \/ 3/);
    assert.ok(spaced(text(tree)).includes(`First activity ${spaced(formatDateTime(Date.UTC(2026, 10, 20, 8, 0, 0)))} `), spaced(text(tree)));
  } finally { ui.dispose(); }
});


test('the spoken copy of the range is emptied a moment after it is said, so it is never read twice or out of date', async () => {
  const records = [archived(1, 990), archived(2, 950, {from: OTHER, to: WALLET, amount: '5000000000'})];
  const client = {...archiveClient(records), record: async (kind, slot) => ({data: {slot, poh_timestamp: Date.UTC(2026, 10, 28, 12, 0, 0) + slot * 1000}})};
  const api = {...liveApi([]), block: async slot => ({slot, poh_timestamp: Date.UTC(2026, 10, 29, 12, 0, 0) + slot * 1000})};
  const blockTimes = createBlockTimes({...fast, readers: [async slot => (await client.record('block', slot)).data.poh_timestamp]});
  const ui = mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), client, {api, blockTimes, spokenMs: 0}); return () => React.createElement(View.AccountActivity, {address: WALLET}); });
  try {
    await ui.ready(); await new Promise(resolve => setTimeout(resolve, 5));
    const tree = ui.render(), spoken = find(tree, n => n.props?.className === 'sr-only' && n.props.role === 'status');
    // The live region is still there, ready for the next change, but holds no words; the visible line is the one current copy.
    assert.equal(spoken.length, 1); assert.equal(text(spoken[0]), '');
    assert.match(text(find(tree, n => n.props?.className === 'activity-range')[0]), /^Showing 1–2 of 2 transactions$/);
  } finally { ui.dispose(); }
});

test('when the archive is down the wallet still lists live rows and labels the list as recent only', async () => {
  // A request for archive rows is recorded, not failed from inside: the page catches an archive error, so assert.fail there could never fail this test.
  const asked = [];
  const down = {network: 'mainnet', readiness: async () => ({ready: false, reason: 'UNAVAILABLE'}), page: async () => { asked.push('archive rows'); throw Error('no archive rows'); }, record: async () => { throw Error('down'); }};
  const api = {...liveApi([liveRow(1, 50), liveRow(2, 40)]), block: async slot => ({slot, poh_timestamp: Date.UTC(2026, 10, 29, 12, 0, 0)})};
  const ui = mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/', search: ''}), down, {api, blockTimes: createBlockTimes({...fast, readers: [async slot => (await api.block(slot)).poh_timestamp]})}); return () => React.createElement(View.AccountActivity, {address: WALLET}); });
  try {
    const tree = await ui.ready();
    assert.equal(find(tree, n => n.type === 'tr').length, 3); assert.match(text(tree), /Recent transactions only\.\s+Full history is updating\./); assert.match(text(tree), /Recent only/);
    assert.equal(find(tree, n => n.type === 'button' && text(n) === 'Load full history').length, 1);
    // Without the archive the first activity is unknown, and no page of the node's list would show it.
    assert.match(text(tree), /First activity\s+—/); assert.doesNotMatch(text(tree), /Open the last page/);
    assert.deepEqual(asked, []);
  } finally { ui.dispose(); }
});

test('a wallet with no transactions says so in words, and a validator is told why its XRS came without one', async () => {
  // A stand-in for the name tags: WALLET is on the node's validator list, OTHER is not on any list.
  let listener = null;
  const tags = {[WALLET]: {name: 'Validator', kind: 'validator'}};
  const labels = {label: (address, type) => type === 'address' ? tags[address] || null : null, subscribe: fn => { listener = fn; return () => { listener = null; }; }};
  const kit = {...fallbackKit(), labels};
  const view = (address, client, api) => mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + address, search: ''}), client, {api, kit}); return () => React.createElement(View.AccountActivity, {address}); });
  const spaced = value => value.replace(/\s+/g, ' ');
  const summary = tree => spaced(text(find(tree, n => String(n.props?.className).includes('activity-summary'))[0]));
  const empty = tree => spaced(text(find(tree, n => n.props?.className === 'history-state')[0])).trim();
  const SENTENCE = 'Validators are paid for the blocks they produce, and those payments are not transactions.';
  for (const [address, validator] of [[WALLET, true], [OTHER, false]]) {
    const ui = view(address, archiveClient([]), liveApi([]));
    try {
      const tree = await ui.ready();
      // The heading says it in full; the facts say "None", so the page says "no transactions" only once.
      assert.match(summary(tree), /First activity None/); assert.match(summary(tree), /Latest activity None/);
      assert.doesNotMatch(summary(tree), /—/); assert.equal(text(tree).match(/no transactions/gi).length, 1);
      // Only a validator gets the sentence; nothing is said about where any other wallet's XRS came from.
      assert.equal(empty(tree), validator ? 'This wallet has no transactions ' + SENTENCE : 'This wallet has no transactions');
    } finally { ui.dispose(); }
  }
  // When only the live node answers, the summary claims no more than "recent".
  const down = {network: 'mainnet', readiness: async () => ({ready: false, reason: 'UNAVAILABLE'}), page: async () => { throw Error('down'); }, record: async () => { throw Error('down'); }};
  const recent = view(WALLET, down, liveApi([]));
  try {
    const tree = await recent.ready();
    assert.match(summary(tree), /First activity No recent transactions/); assert.doesNotMatch(summary(tree), /None/);
    assert.equal(empty(tree), 'No recent transactions ' + SENTENCE);
  } finally { recent.dispose(); }
  // A validator list that arrives after the page is drawn adds the sentence when it says it changed.
  delete tags[WALLET];
  const late = view(WALLET, archiveClient([]), liveApi([]));
  try {
    assert.equal(empty(await late.ready()), 'This wallet has no transactions');
    tags[WALLET] = {name: 'Validator', kind: 'validator'}; listener();
    assert.equal(empty(await late.ready()), 'This wallet has no transactions ' + SENTENCE);
  } finally { late.dispose(); }
});

test('a wallet whose sources are both unreachable shows an error with retry, never an empty history', async () => {
  const down = {network: 'mainnet', readiness: async () => ({ready: false, reason: 'UNAVAILABLE'}), page: async () => { throw Error('down'); }, record: async () => { throw Error('down'); }};
  const ui = mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/', search: ''}), down, {api: {accountTransactions: async () => { throw Error('offline'); }, block: async () => null}}); return () => React.createElement(View.AccountActivity, {address: WALLET}); });
  try {
    const tree = await ui.ready();
    assert.match(text(tree), /Transactions could not be loaded\s+The network could not be reached\./); assert.doesNotMatch(text(tree), /No transactions found|No recent transactions|has no transactions/);
    assert.equal(find(tree, n => n.type === 'button' && text(n) === 'Try again').length, 1);
  } finally { ui.dispose(); }
});

test('a page of transactions that fails to load hands the keyboard to the page content when its pager goes', async () => {
  // 60 transactions, 25 to a page; the archive answers the first hundred and then stops answering.
  const records = Array.from({length: 130}, (_, index) => archived(index + 1, 990 - index));
  let failing = false;
  const base = archiveClient(records);
  const client = {...base, page: async (kind, cursor, address) => { if (failing && cursor) throw Object.assign(new Error('down'), {code: 'UNAVAILABLE'}); return base.page(kind, cursor, address); },
    record: async (kind, slot) => ({data: {slot, poh_timestamp: Date.UTC(2026, 10, 28, 12, 0, 0) + slot * 1000}})};
  const blockTimes = createBlockTimes({...fast, readers: [async slot => (await client.record('block', slot)).data.poh_timestamp]});
  const original = globalThis.document, focused = [], body = {}, pressed = {isConnected: true}; let active = body;
  globalThis.document = {body, hidden: false, get activeElement() { return active; }, getElementById: id => { assert.equal(id, 'explorer-content'); return {focus: options => focused.push(options)}; }};
  const ui = mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), client, {api: liveApi([]), blockTimes}); return () => React.createElement(View.AccountActivity, {address: WALLET}); });
  try {
    let tree = await ui.ready();
    const next = () => find(tree, n => n.type === 'button' && text(n) === 'Next' && !n.props['aria-disabled'])[0];
    // A page that loads keeps its pager, so focus stays on the pressed button and nothing is moved.
    active = pressed; next().props.onClick(); tree = await ui.ready();
    assert.match(text(tree), /Showing 26–50 /); assert.deepEqual(focused, []);
    // Walk to the end of the first hundred; the next page needs the archive again, and it fails.
    for (let step = 0; step < 2; step++) { next().props.onClick(); tree = await ui.ready(); }
    failing = true; next().props.onClick(); pressed.isConnected = false; active = body; tree = await ui.ready();
    assert.match(text(tree), /Transactions could not be loaded/); assert.equal(find(tree, n => n.type === 'nav').length, 0);
    assert.deepEqual(focused, [{preventScroll: true}], 'focus goes to the page content, once');
  } finally { ui.dispose(); if (original === undefined) delete globalThis.document; else globalThis.document = original; }
});

test('built explorer times every list and embeds the complete activity panel in the wallet page', async () => {
  const bundle = await readFile(new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8');
  assert.doesNotMatch(bundle, /poh_timestamp\)\.toLocaleTimeString|timestamp\)\.toLocaleTimeString/);
  assert.match(bundle, /a\.jsx\(XerisHistoryRoute\.AccountActivity,\{address:e\}\)/); assert.match(bundle, /a\.jsx\(XerisHistoryRoute\.RecentActivity,\{\}\)/);
  for (const file of ['activity.mjs', 'chain-time.mjs']) assert.ok((await readFile(new URL('../dist/' + file, import.meta.url), 'utf8')).length > 0);
  const manifest = JSON.parse(await readFile(new URL('../dist/build-manifest.json', import.meta.url), 'utf8'));
  assert.ok(manifest.files['activity.mjs'] && manifest.files['chain-time.mjs']);
});

// ---- Feed completeness, refresh and row labelling ----

const stampedClient = (records, cover, {tip = cover.tip.slot} = {}) => ({network: 'mainnet', readiness: async () => ({ready: true, coverage: cover}),
  page: async () => ({data: records, cursor: null, coverage: cover, snapshot_tip: {slot: tip, hash: 'b'.repeat(64)}})});

test('a stale whole-network archive is not called complete when the node list ends above its tip', async () => {
  const nowMs = Date.UTC(2026, 10, 30, 12), stale = {...coverage, stale: true, verified_at_ms: nowMs - 6 * 3_600_000};
  const records = [archived(1, 990, {from: OTHER}), archived(2, 980, {from: OTHER})];
  // The node's list only reaches back to block 1020; blocks 1001-1019 are unseen.
  const behind = await createActivityFeed({api: liveApi([liveRow(9, 1020)]), history: stampedClient(records, stale), now: () => nowMs}).page(0);
  assert.deepEqual([behind.rows.length, behind.gap], [3, true]);
  // A current archive, a recently verified copy, and a wallet (whose list is whole) still prove the bridge.
  const current = await createActivityFeed({api: liveApi([]), history: stampedClient(records, coverage), now: () => nowMs}).page(0);
  assert.equal(current.gap, false);
  const fresh = await createActivityFeed({api: liveApi([liveRow(9, 1020)]), history: stampedClient(records, {...stale, verified_at_ms: nowMs - 180_000}), now: () => nowMs}).page(0);
  assert.equal(fresh.gap, false);
  const wallet = await createActivityFeed({api: liveApi([liveRow(9, 1020)]), history: stampedClient([archived(1, 990)], stale), address: WALLET, now: () => nowMs}).page(0);
  assert.deepEqual([wallet.rows.length, wallet.gap, wallet.complete], [2, false, true]);
});

test('a live row without a block number does not end the walk to the archive tip', async () => {
  const live = Array.from({length: 44}, (_, i) => liveRow(500 + i, 2000 - i));
  live.splice(3, 0, liveRow(499, null, {block_slot: undefined, status: 'pending'}));
  const page = await createActivityFeed({api: liveApi([...live, liveRow(1, 990)]), history: archiveClient([archived(1, 990)]), address: WALLET}).page(0);
  assert.deepEqual([page.pendingArchive, page.gap, page.total], [44, false, 45]);
});

test('an unread live page is reported, and the report clears once a later walk reaches the tip', async () => {
  const live = [...Array.from({length: 45}, (_, i) => liveRow(500 + i, 2000 - i)), liveRow(1, 990)];
  let refuse = new Set([1]);
  const api = {accountTransactions: async (address, page, size) => { if (refuse.has(page)) throw Object.assign(Error('429'), {code: 'RATE_LIMITED'}); return liveApi(live).accountTransactions(address, page, size); }};
  const feed = createActivityFeed({api, history: archiveClient([archived(1, 990)]), address: WALLET});
  const first = await feed.page(0);
  // Page 1 of the node could not be read: the newer rows are unknown, never "nothing newer".
  assert.deepEqual([first.rows.length, first.gap], [1, true]);
  refuse = new Set();
  assert.equal(await feed.refresh(), true);
  assert.deepEqual((({total, gap, pendingArchive}) => [total, gap, pendingArchive])(await feed.page(0)), [46, false, 45]);
  // A refresh that fails part way, with nothing new, leaves a whole list as it was.
  refuse = new Set([1]); assert.equal(await feed.refresh(), false); assert.equal((await feed.page(0)).gap, false);
  // Page 2 refused at load latches nothing either.
  refuse = new Set([2]);
  const second = createActivityFeed({api, history: archiveClient([archived(1, 990)]), address: WALLET});
  assert.equal((await second.page(0)).gap, true);
  refuse = new Set(); await second.refresh();
  assert.deepEqual((({total, gap}) => [total, gap])(await second.page(0)), [46, false]);
});

test('a refresh reads only the newest live page while the head reaches the tip, with no false gap', async () => {
  const live = [...Array.from({length: 82}, (_, i) => liveRow(1000 + i, 9000 - i)), liveRow(1, 990)], calls = [];
  const feed = createActivityFeed({api: liveApi(live, calls), history: archiveClient([archived(1, 990)]), address: WALLET});
  assert.equal((await feed.page(0)).gap, false); assert.equal(calls.length, 5); calls.length = 0;
  for (let i = 0; i < 4; i++) assert.equal(await feed.refresh(), false);
  assert.equal(calls.length, 4);
  // The head grows past what one walk could read from the tip; it is still whole.
  for (let k = 0; k < 140; k++) { live.unshift(liveRow(2000 + k, 9001 + k)); if (k % 10 === 9) assert.equal(await feed.refresh(), true); }
  const page = await feed.page(0);
  assert.deepEqual([page.pendingArchive, page.gap, page.total], [222, false, 223]);
});

test('live mode: a refresh reports only a real change and then drops every cached page', async () => {
  const live = Array.from({length: 60}, (_, i) => liveRow(100 + i, 5000 - i)), calls = [];
  const feed = createActivityFeed({api: liveApi(live, calls), history: {network: 'testnet'}, address: WALLET, pageSize: 25});
  await feed.page(0); await feed.page(1);
  assert.equal(await feed.refresh(), false); assert.equal(await feed.refresh(), false);
  for (let k = 0; k < 3; k++) live.unshift(liveRow(900 + k, 5001 + k));
  assert.equal(await feed.refresh(), true); assert.equal(await feed.refresh(), false);
  const first = await feed.page(0), second = await feed.page(1);
  assert.deepEqual([...first.rows, ...second.rows].map(row => row.slot), live.slice(0, 50).map(row => row.block_slot));
  assert.deepEqual([first.total, second.total], [63, 63]);
  // The newest row stays known on later pages; the node's oldest kept row is not the first activity.
  assert.equal(second.latest.slot, 5003); assert.equal(first.first, null);
});

test('a retired archive cursor starts again from the newest snapshot instead of failing every time', async () => {
  let generation = 1, firsts = 0;
  const records = Array.from({length: 130}, (_, i) => archived(i + 1, 900 - i));
  const history = {network: 'mainnet', readiness: async () => ({ready: true, coverage}), page: async (kind, cursor) => {
    if (cursor === null) { firsts++; return {data: records.slice(0, 100), cursor: `g${generation}x100`, coverage, snapshot_tip: {slot: 1000, hash: 'b'.repeat(64)}}; }
    if (cursor !== `g${generation}x100`) throw Object.assign(Error('expired'), {code: 'EXPIRED'});
    return {data: records.slice(100), cursor: null, coverage, snapshot_tip: {slot: 1000, hash: 'b'.repeat(64)}};
  }};
  const feed = createActivityFeed({api: liveApi([]), history, address: WALLET, pageSize: 25});
  await feed.page(0); generation = 2;
  const last = await feed.page(5);
  assert.deepEqual([last.rows.length, last.complete, last.total, firsts], [5, true, 130, 2]);
  // A cursor that keeps expiring is reported, not retried without end.
  history.page = async cursor => { throw Object.assign(Error('expired'), {code: 'EXPIRED'}); };
  const stuck = createActivityFeed({api: liveApi([]), history: {...history, page: async (kind, cursor) => cursor === null ? {data: records.slice(0, 100), cursor: 'c', coverage, snapshot_tip: {slot: 1000, hash: 'b'.repeat(64)}} : history.page(cursor)}, address: WALLET});
  await assert.rejects(stuck.page(5), {code: 'EXPIRED'});
});

test('a wallet count comes only from a fully read archive, never from the node\'s recent rows', async () => {
  const records = Array.from({length: 130}, (_, i) => archived(i + 1, 900 - i));
  const live = records.slice(0, 110).map((record, i) => liveRow(i + 1, record.slot));
  const feed = createActivityFeed({api: liveApi(live), history: archiveClient(records), address: WALLET, pageSize: 25});
  const first = await feed.page(0);
  assert.deepEqual([first.total, first.pageCount, first.hasNext], [null, null, true]);
  assert.deepEqual((({total, pageCount}) => [total, pageCount])(await feed.page(5)), [130, 6]);
});

test('a live row is XRS only when it says it is a native transaction', () => {
  for (const tx_type of [undefined, '', 'sent', 'received:', 'mystery']) {
    const row = activityFromLive(liveRow(1, 5, {tx_type, amount: 15_000_000}), WALLET);
    assert.deepEqual([row.amount, row.native, row.amountRaw], ['—', false, null], String(tx_type));
  }
  assert.equal(activityFromLive(liveRow(2, 5, {tx_type: 'sent:native_transfer', amount: 15_000_000}), WALLET).amount, '0.015 XRS');
});

test('unwrapping and unstaking return XRS to the wallet, the node tag wins, and live contract calls keep their contract', () => {
  const unwrap = archived(1, 10); unwrap.instructions = [{index: 0, decoded: {type: 'unwrap_xrs', amount_raw: '1053813119603'}}];
  const row = activityFromArchive(unwrap, WALLET);
  assert.deepEqual([row.direction, row.native, row.amount], ['in', true, '1,053.813119603 XRS']);
  for (const tx_type of ['received:unwrap_xrs', 'received:unstake']) assert.equal(activityFromLive(liveRow(2, 5, {tx_type, to: ''}), WALLET).direction, 'in');
  assert.equal(activityFromLive(liveRow(3, 5, {tx_type: 'received:native_transfer'}), WALLET).direction, 'in');
  assert.equal(activityFromLive(liveRow(4, 5, {tx_type: 'stake', to: ''}), WALLET).direction, 'out');
  assert.equal(activityFromLive(liveRow(5, 5, {to: WALLET, tx_type: 'sent:native_transfer'}), WALLET).direction, 'self');
  const call = activityFromLive(liveRow(6, 5, {tx_type: 'contract_call', to: 'xrs-xusdc-mainnet-v1'}), WALLET);
  assert.deepEqual([call.to, call.toKind], ['xrs-xusdc-mainnet-v1', 'contract']);
  assert.deepEqual((({to, toKind}) => [to, toKind])(activityFromLive(liveRow(7, 5, {tx_type: 'contract_call', to: '<b>x</b>'}), WALLET)), ['', null]);
});

test('a block the live node no longer keeps is a definite miss, not a rate limit', async () => {
  let clock = 0; const live = [], pauses = [];
  const missing = Object.assign(new Error('not indexed'), {code: 'NOT_INDEXED'}), gone = Object.assign(new Error('Block not found'), {code: 'RECORD_UNAVAILABLE'});
  const times = createBlockTimes({now: () => clock, sleep: async ms => { pauses.push(ms); clock += ms; }, minIntervalMs: 0, readers: [
    async () => { throw missing; }, async slot => { live.push(slot); if (slot < 3) throw gone; return 1_795_000_000_000 + slot; }]});
  await times.resolve([1, 2, 3]);
  assert.deepEqual(live.sort(), [1, 2, 3]); assert.deepEqual(pauses, []); assert.equal(times.get(3), 1_795_000_000_003);
});

test('block times accept only exact instants, and saved times only from a plausible era', () => {
  assert.equal(timestampMs('2026-11-29T23:57:43Z'), Date.UTC(2026, 10, 29, 23, 57, 43));
  assert.equal(timestampMs('2026-11-29T18:57:43-05:00'), Date.UTC(2026, 10, 29, 23, 57, 43));
  for (const loose of ['2026-11-29T23:57:43', '1 2 3', 'Dec 25', '2026-11-29']) assert.equal(timestampMs(loose), null, loose);
  const nowMs = Date.UTC(2026, 10, 30), values = new Map([['k', JSON.stringify({1: 1, 2: Date.UTC(2100, 0, 1), 3: nowMs - 86_400_000, 4: '1795000000000'})]]);
  const times = createBlockTimes({now: () => nowMs, storageKey: 'k', storage: {getItem: key => values.get(key) ?? null, setItem() {}, removeItem() {}}});
  assert.deepEqual([1, 2, 3, 4].map(slot => times.get(slot)), [null, null, nowMs - 86_400_000, null]);
});

// Interval callbacks are collected and fired by hand, so no test waits in real time.
function fakeIntervals() {
  const saved = [globalThis.setInterval, globalThis.clearInterval], timers = new Map(); let id = 0;
  globalThis.setInterval = (run, ms) => { timers.set(++id, {run, ms}); return id; };
  globalThis.clearInterval = key => { timers.delete(key); };
  return {async fire(ms = 20_000) { for (const timer of [...timers.values()]) if (timer.ms === ms) await timer.run(); await settle(); },
    restore() { [globalThis.setInterval, globalThis.clearInterval] = saved; }};
}

test('a wallet whose archive page keeps failing backs off and never swaps its rows for a spinner', async () => {
  const timers = fakeIntervals(); let pages = 0;
  const client = {network: 'mainnet', readiness: async () => ({ready: true, coverage}), record: async () => { throw Error('none'); },
    page: async () => { pages++; throw Object.assign(Error('Invalid identifier'), {code: 'UNAVAILABLE', status: 400}); }};
  const api = {...liveApi([liveRow(1, 50)]), block: async slot => ({slot, poh_timestamp: Date.UTC(2026, 10, 29, 12)})};
  const ui = mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/', search: ''}), client, {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})}); return () => React.createElement(View.AccountActivity, {address: WALLET}); });
  try {
    await ui.ready(); assert.equal(pages, 1);
    for (let i = 0; i < 15; i++) {
      await timers.fire(); const tree = await ui.ready();
      assert.equal(find(tree, n => n.type === 'tr').length, 2); assert.doesNotMatch(text(tree), /Loading this wallet/);
    }
    // Five minutes: asked again after one minute, then after two more, not every minute.
    assert.equal(pages, 3);
  } finally { ui.dispose(); timers.restore(); }
});

test('the home card returns to the archive by itself once it is ready again', async () => {
  const timers = fakeIntervals(); let ready = false;
  const client = {...archiveClient([archived(1, 990, {from: OTHER}), archived(2, 980, {from: OTHER})]), readiness: async () => ready ? {ready: true, coverage} : {ready: false, reason: 'UNAVAILABLE'}, record: async () => { throw Error('none'); }};
  const api = {...liveApi([liveRow(9, 1001, {from: OTHER})]), block: async () => null};
  const ui = mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/', search: ''}), client, {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})}); return () => React.createElement(View.RecentActivity, {}); });
  try {
    assert.equal(find(await ui.ready(), n => n.type === 'li').length, 1);
    ready = true;
    for (let i = 0; i < 3; i++) { await timers.fire(); assert.ok(find(await ui.ready(), n => n.type === 'li').length >= 1); }
    assert.equal(find(await ui.ready(), n => n.type === 'li').length, 3);
  } finally { ui.dispose(); timers.restore(); }
});

test('the home card keeps snapshot rows visible, discloses the gap, and updates when the cloud archive recovers', async () => {
  const timers = fakeIntervals(); let recovered = false, hold = false, release;
  const value = () => ({...coverage, tip: {slot: recovered ? 5000 : 1000, hash: 'b'.repeat(64)},
    stale: !recovered, source: recovered ? 'cloud' : 'blobs', verified_at_ms: 1});
  const client = {network: 'mainnet', readiness: async () => ({ready: true, coverage: value()}),
    record: async () => { throw Error('none'); }, page: async () => {
      if (hold) await new Promise(resolve => { release = resolve; });
      return {generation: (recovered ? 'b' : 'a').repeat(64), data: [archived(recovered ? 9 : 1, recovered ? 4990 : 990)],
        cursor: null, coverage: value(), snapshot_tip: value().tip};
    }};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/', search: ''}), client,
      {api: liveApi([]), blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.RecentActivity, {});
  });
  try {
    let tree = await ui.ready();
    assert.equal(find(tree, n => n.type === 'li').length, 1);
    assert.equal(text(find(tree, n => n.props?.role === 'status')[0]), 'Updating history…');
    recovered = true; hold = true;
    const refresh = timers.fire(); await settle(); tree = await ui.ready();
    assert.equal(find(tree, n => n.props?.to === '/tx/' + signature(1)).length, 1, 'old checked row remains while the request waits');
    assert.doesNotMatch(text(tree), /Loading recent activity/);
    hold = false; release(); await refresh; tree = await ui.ready();
    assert.equal(find(tree, n => n.props?.to === '/tx/' + signature(9)).length, 1);
    assert.doesNotMatch(text(tree), /Updating history/);
  } finally { ui.dispose(); timers.restore(); }
});

test('an empty stale snapshot does not claim that the chain has never had transactions', async () => {
  const client = {...stampedClient([], {...coverage, stale: true, source: 'blobs', verified_at_ms: 1}), record: async () => { throw Error('none'); }};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/', search: ''}), client,
      {api: liveApi([]), blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.RecentActivity, {});
  });
  try {
    const tree = await ui.ready();
    assert.match(text(tree), /Updating history/); assert.doesNotMatch(text(tree), /No transactions recorded/);
    assert.equal(find(tree, n => n.props?.role === 'status' && n.props?.['aria-live'] === 'polite').length, 1);
  } finally { ui.dispose(); }
});

test('counts and block numbers use the same separators as the amounts beside them', async () => {
  const original = Number.prototype.toLocaleString;
  Number.prototype.toLocaleString = function (locale, options) { return original.call(this, locale ?? 'de-DE', options); };
  const api = {...liveApi([]), block: async () => null};
  const client = {...archiveClient([archived(1, 990)]), record: async () => { throw Error('none'); }};
  const ui = mount(React => { const View = createHistoryViews(React, 'Link', () => ({pathname: '/', search: ''}), client, {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})}); return () => React.createElement(View.AccountActivity, {address: WALLET}); });
  try { assert.match(text(await ui.ready()), /Full history through block 1,000\./); }
  finally { ui.dispose(); Number.prototype.toLocaleString = original; }
});

// Token amounts in the lists: the row carries the token's exact units, the page reads each token's symbol once.
test('a token row carries its exact units and token; a live row carries none and never reads amount_xrs', () => {
  const token = activityFromArchive(archived(6, 15, {type: 'token_transfer', amount: '500'}), WALLET);
  assert.deepEqual([token.units, token.token, token.native, token.amountRaw], [null, null, false, null], 'a token step with no token ID is not a token amount');
  const tx = archived(9, 15, {type: 'token_transfer', amount: '12500000000'});
  tx.instructions[0].decoded.token_id = 'lp_mvmnt_764612';
  const moved = activityFromArchive(tx, WALLET);
  assert.deepEqual([moved.units, moved.token, moved.amount, moved.native, moved.amountRaw], ['12500000000', 'lp_mvmnt_764612', '12500000000 raw units', false, null]);
  for (const [type, amount] of [['native_transfer', '5'], ['stake', '5'], ['token_transfer', 'lots'], ['token_transfer', '18446744073709551616']]) {
    const other = archived(10, 15, {type, amount}); other.instructions[0].decoded.token_id = 'lp_mvmnt_764612';
    assert.equal(activityFromArchive(other).units, null, `${type}/${amount}`);
  }
  // The node's summary names no token: its amount_xrs is not the token's units and is never shown.
  for (const tx_type of ['token_transfer', 'received:token_mint', 'sent:token_burn']) {
    const live = activityFromLive(liveRow(11, 20, {tx_type, amount: 5_000_000_000, amount_xrs: 5}), WALLET);
    assert.deepEqual([live.units, live.token, live.amount, live.native, live.amountRaw], [null, null, '—', false, null], tx_type);
  }
});

test('a page of 25 token rows reads each token once, writes whole tokens and names a copy by its ID', async () => {
  const tokens = {lp_mvmnt_764612: {symbol: 'MVMNT', decimals: 9}, fake_xrs: {symbol: 'XRS', decimals: 9}, xeris_usdc: {symbol: 'xUSDC', decimals: 6}};
  const ids = [...Object.keys(tokens), 'gone_token'].sort();
  const reads = [];
  const node = createExplorerAPI('mainnet', {cacheStorage: null, fetchImpl: async url => {
    const path = url.slice('/networks/mainnet'.length), headers = {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId};
    if (path === '/identity/checkpoint') return new Response(JSON.stringify({success: true, data: {slot: 27201, hash: NETWORKS.mainnet.checkpointHash}}), {headers});
    reads.push(path);
    const after = new URL(path, 'https://node.invalid').searchParams.get('after') ?? '';
    const id = ids.find(value => value > after && Object.hasOwn(tokens, value));
    return new Response(JSON.stringify({success: true, data: id ? [{token_id: id, name: 'Name ' + id, ...tokens[id]}] : [], next_after: null}), {headers});
  }});
  const unit = {lp_mvmnt_764612: '12500000000', fake_xrs: '100000000000', xeris_usdc: '3200000', gone_token: '1000000'};
  const records = Array.from({length: 25}, (_, i) => {
    const token = ids[i % ids.length], tx = archived(i + 1, 990 - i, {type: 'token_transfer', amount: unit[token]});
    tx.instructions[0].decoded.token_id = token;
    return tx;
  });
  const api = {...liveApi([]), block: async () => null, tokenMeta: (...args) => node.tokenMeta(...args)};
  const client = {...archiveClient(records), record: async () => { throw Error('none'); }};
  const ui = mount(React => {
    const kit = {...fallbackKit(), Fiat: ({prefix = '', usdMicros, raw, className}) => React.createElement('span', {className: 'fiat ' + className}, `${prefix}$${usdMicros ?? raw}`)};
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), client, {api, kit, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    const tree = await ui.ready(), rows = find(tree, n => n.type === 'tr').slice(1);
    assert.equal(rows.length, 25);
    // One exact read per token on the page that is not known yet: never one per row, never the whole list.
    assert.equal(reads.length, 4); assert.ok(reads.every(path => path.startsWith('/v2/tokens?limit=1&after=')), reads.join(' '));
    const amount = index => text(find(rows[index], n => n.props?.['data-label'] === 'Amount')[0]).replace(/\s+/g, ' ').trim();
    const byToken = token => amount(ids.indexOf(token));
    assert.equal(byToken('lp_mvmnt_764612'), '−12.5 MVMNT');
    assert.equal(byToken('fake_xrs'), '−100 XRS fake_xrs', 'a user token called XRS is followed by its ID');
    assert.equal(byToken('xeris_usdc'), '−3.2 xUSDC About $3200000', 'xUSDC carries its value line');
    assert.equal(byToken('gone_token'), '1,000,000 raw units gone_token', 'a token that cannot be read stays in raw units with its ID');
    // The symbol links to the token, with the ID in its title and accessible name.
    const symbol = find(rows[ids.indexOf('lp_mvmnt_764612')], n => n.type === 'Link' && n.props.className === 'token-amount-symbol')[0];
    assert.deepEqual([symbol.props.to, symbol.props.title, symbol.props['aria-label'], symbol.props.translate], ['/token/lp_mvmnt_764612', 'lp_mvmnt_764612', 'MVMNT lp_mvmnt_764612', 'no']);
    // Drawing the page again reads nothing more.
    await ui.ready(); assert.equal(reads.length, 4);
  } finally { ui.dispose(); }
});

test('a wallet page of 25 token rows is named by one archive read when the archive serves token routes, and exactly as before when it does not', async () => {
  const tokens = {lp_mvmnt_764612: {symbol: 'MVMNT', decimals: 9}, fake_xrs: {symbol: 'XRS', decimals: 9}, xeris_usdc: {symbol: 'xUSDC', decimals: 6}};
  const ids = [...Object.keys(tokens), 'gone_token'].sort();
  const unit = {lp_mvmnt_764612: '12500000000', fake_xrs: '100000000000', xeris_usdc: '3200000', gone_token: '1000000'};
  for (const state of ['ready', 'counting', 'old']) {
    const reads = [], asked = [];
    const node = createExplorerAPI('mainnet', {cacheStorage: null, fetchImpl: async url => {
      const path = url.slice('/networks/mainnet'.length), headers = {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId};
      if (path === '/identity/checkpoint') return new Response(JSON.stringify({success: true, data: {slot: 27201, hash: NETWORKS.mainnet.checkpointHash}}), {headers});
      reads.push(path);
      const after = new URL(path, 'https://node.invalid').searchParams.get('after') ?? '';
      const id = ids.find(value => value > after && Object.hasOwn(tokens, value));
      return new Response(JSON.stringify({success: true, data: id ? [{token_id: id, name: 'Name ' + id, ...tokens[id]}] : [], next_after: null}), {headers});
    }});
    const records = Array.from({length: 25}, (_, i) => {
      const token = ids[i % ids.length], tx = archived(i + 1, 990 - i, {type: 'token_transfer', amount: unit[token]});
      tx.instructions[0].decoded.token_id = token;
      return tx;
    });
    const api = {...liveApi([]), block: async () => null, tokenMeta: (...args) => node.tokenMeta(...args)};
    // The history client's token side: the gate the archive's coverage gives, and its one names read.
    const client = {...archiveClient(records), record: async () => { throw Error('none'); },
      tokenRoutesAvailable: async () => state !== 'old',
      tokenMeta: async wanted => {
        asked.push(wanted);
        if (state === 'counting') return {notReady: {through: 5, tip: 9}};
        return {data: wanted.filter(id => Object.hasOwn(tokens, id)).map(id => ({token_id: id, name: 'Name ' + id, read_at_slot: 980, ...tokens[id]})), next: null, coverage};
      }};
    const ui = mount(React => {
      const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), client, {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
      return () => React.createElement(View.AccountActivity, {address: WALLET});
    });
    try {
      const tree = await ui.ready(), rows = find(tree, n => n.type === 'tr').slice(1);
      assert.equal(rows.length, 25);
      const amount = token => text(find(rows[ids.indexOf(token)], n => n.props?.['data-label'] === 'Amount')[0]).replace(/\s+/g, ' ').trim();
      if (state === 'ready') {
        assert.deepEqual(asked, [ids], 'one archive read for the whole page');
        // The token the archive does not hold is the only one the node is asked for.
        assert.equal(reads.length, 1); assert.ok(reads[0].startsWith('/v2/tokens?limit=1&after=gone_tokem'), reads[0]);
      } else {
        assert.equal(asked.length, state === 'counting' ? 1 : 0, state);
        assert.equal(reads.length, 4, `${state}: one exact read per token, as before`);
      }
      assert.equal(amount('lp_mvmnt_764612'), '−12.5 MVMNT', state);
      assert.match(amount('fake_xrs'), /^−100 XRS fake_xrs$/, state);
      assert.equal(amount('gone_token'), '1,000,000 raw units gone_token', state);
    } finally { ui.dispose(); }
  }
});

test('a symbol two tokens on one page share is followed by each token’s ID; a symbol of its own is not', async () => {
  const metas = {pepe_a: {symbol: 'PEPE', decimals: 9}, pepe_b: {symbol: 'pepe', decimals: 9}, moon_one: {symbol: 'MOON', decimals: 9}};
  const ids = Object.keys(metas);
  const records = ids.map((token, i) => {
    const tx = archived(i + 1, 990 - i, {type: 'token_transfer', from: OTHER, to: WALLET, amount: '5000000000'});
    tx.instructions[0].decoded.token_id = token;
    return tx;
  });
  const api = {...liveApi([]), block: async () => null, tokenMeta: async wanted => new Map(wanted.map(id => [id, {token_id: id, name: 'Name ' + id, ...metas[id]}]))};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), archiveClient(records), {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    const rows = find(await ui.ready(), n => n.type === 'tr').slice(1);
    const amounts = rows.map(row => text(find(row, n => n.props?.['data-label'] === 'Amount')[0]).replace(/\s+/g, ' ').trim());
    assert.deepEqual(amounts, ['+5 PEPE pepe_a', '+5 pepe pepe_b', '+5 MOON']);
  } finally { ui.dispose(); }
});

test('a six-place token shows its full figure in the list as well as its title', async () => {
  const tx = archived(1, 990, {type: 'token_transfer', from: OTHER, to: WALLET, amount: '1234567'});
  tx.instructions[0].decoded.token_id = 'six_places';
  const api = {...liveApi([]), block: async () => null, tokenMeta: async wanted => new Map(wanted.map(id => [id, {token_id: id, symbol: 'SIX', name: 'Six', decimals: 6}]))};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), archiveClient([tx]), {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    const cell = find(find(await ui.ready(), n => n.type === 'tr')[1], n => n.props?.['data-label'] === 'Amount')[0];
    assert.equal(text(cell).replace(/\s+/g, ' ').trim(), '+1.234567 SIX');
    const figure = find(cell, n => typeof n.props?.title === 'string' && text(n).includes('1.2345'));
    assert.equal(figure.length, 1); assert.equal(figure[0].props.title, '1.234567');
  } finally { ui.dispose(); }
});

test('mints and tiny transfers keep every decimal in both the wallet and overview', async () => {
  const cases = [['xeris_usdc', 'xUSDC', 6, '4991299', '4.991299'], ['xeris_usdc', 'xUSDC', 6, '1', '0.000001'],
    ['qa_precise', 'NANO', 18, '1', '0.000000000000000001'], ['xrs_native', 'wXRS', 9, '1', '0.000000001'],
    ['lp_gems-0123456789','GEMS',9,'10454930973565184','10,454,930.973565184'],
    ['qa_large','BIG',0,'18446744073709551615','18,446,744,073,709,551,615']];
  const records = cases.map(([token, , , amount], index) => {
    const tx = archived(index + 1, 990 - index, {type: index ? 'token_transfer' : 'token_mint', from: OTHER, to: WALLET, amount});
    tx.instructions[0].decoded.token_id = token;
    return tx;
  });
  const api = {...liveApi([]), block: async () => null, tokenMeta: async () => new Map(cases.map(([token, symbol, decimals]) =>
    [token, {token_id: token, symbol, name: symbol, decimals}]))};
  for (const wallet of [true, false]) {
    const ui = mount(React => {
      const View = createHistoryViews(React, 'Link', () => ({pathname: wallet ? '/account/' + WALLET : '/', search: ''}),
        archiveClient(records), {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
      return () => React.createElement(wallet ? View.AccountActivity : View.RecentActivity, wallet ? {address: WALLET} : {});
    });
    try {
      const tree = await ui.ready();
      const rows = find(tree, node => wallet ? node.props?.['data-label'] === 'Amount' : node.props?.className === 'recent-value');
      assert.equal(rows.length, cases.length);
      for (const [index, row] of rows.entries()) {
        const [, symbol, , , exact] = cases[index];
        assert.ok(text(row).replace(/\s+/g, ' ').trim().startsWith((wallet ? '+' : '') + exact + ' ' + symbol), text(row));
        if (!wallet) {
          const figure=find(row,node=>node.props?.className==='recent-digits');
          const unit=find(row,node=>node.props?.className==='recent-unit');
          assert.equal(figure.length,1);assert.equal(text(figure[0]),exact);
          assert.equal(unit.length,1);assert.equal(text(unit[0]).trim(),symbol);
          if(symbol==='GEMS')assert.equal(find(unit[0],node=>node.props?.className?.includes('asset-mark')).length,1);
        }
      }
    } finally { ui.dispose(); }
  }
});

test('the full figure in the title is written in the reader’s digits, like the figure beside it', async () => {
  const tx = archived(1, 990, {type: 'token_transfer', from: OTHER, to: WALLET, amount: '18446744073709551615'});
  tx.instructions[0].decoded.token_id = 'qa_u64';
  const api = {...liveApi([]), block: async () => null, tokenMeta: async wanted => new Map(wanted.map(id => [id, {token_id: id, symbol: 'U64', name: 'U64', decimals: 9}]))};
  setNumberLocale('de');
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), archiveClient([tx]), {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    const cell = find(find(await ui.ready(), n => n.type === 'tr')[1], n => n.props?.['data-label'] === 'Amount')[0];
    assert.equal(text(cell).replace(/\s+/g, ' ').trim(), '+18.446.744.073,709551615 U64');
    const figure = find(cell, n => typeof n.props?.title === 'string' && text(n).includes('18.446'));
    assert.equal(figure.length, 1); assert.equal(figure[0].props.title, '18.446.744.073,709551615');
  } finally { ui.dispose(); setNumberLocale('en-US'); }
});

test('a right-to-left symbol sits in its own <bdi>, so it cannot move the figure or the ID beside it', async () => {
  const records = [['t_rtl', 'אבג'], ['t_mix', 'abגד 2']].map(([token], i) => {
    const tx = archived(i + 1, 990 - i, {type: 'token_transfer', from: OTHER, to: WALLET, amount: '1000000000'});
    tx.instructions[0].decoded.token_id = token;
    return tx;
  });
  const symbols = {t_rtl: 'אבג', t_mix: 'abגד 2'};
  const api = {...liveApi([]), block: async () => null, tokenMeta: async wanted => new Map(wanted.map(id => [id, {token_id: id, symbol: symbols[id], name: 'N', decimals: 9}]))};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), archiveClient(records), {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    const rows = find(await ui.ready(), n => n.type === 'tr').slice(1);
    for (const [index, token] of [[0, 't_rtl'], [1, 't_mix']]) {
      const cell = find(rows[index], n => n.props?.['data-label'] === 'Amount')[0];
      const isolate = find(cell, n => n.type === 'bdi');
      assert.equal(isolate.length, 1, token);
      assert.equal(text(isolate[0]), symbols[token]);
      // The figure is outside the isolate, and the ID follows it (a symbol in another script is never plain).
      assert.equal(text(cell).replace(/\s+/g, ' ').trim(), `+1 ${symbols[token]} ${token}`);
    }
  } finally { ui.dispose(); }
});

test('a token amount is signed only when it changed the wallet’s own balance that way', async () => {
  const step = (n, decoded) => ({signature: signature(n), slot: 990 - n, signer: decoded.from || WALLET, status: 'confirmed', wire_base64: 'AA==',
    instructions: [{index: 0, decoded: {token_id: 'lp_mvmnt_764612', amount_raw: '12500000000', ...decoded}}]});
  const records = [step(1, {type: 'token_mint', to: OTHER}), step(2, {type: 'token_mint', from: OTHER, to: WALLET}), step(3, {type: 'token_burn', from: WALLET}),
    step(4, {type: 'token_transfer', from: OTHER, to: WALLET})];
  const api = {...liveApi([]), block: async () => null, tokenMeta: async ids => new Map(ids.map(id => [id, {token_id: id, symbol: 'MVMNT', name: 'M', decimals: 9}]))};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), archiveClient(records), {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    const rows = find(await ui.ready(), n => n.type === 'tr').slice(1);
    const amounts = rows.map(row => text(find(row, n => n.props?.['data-label'] === 'Amount')[0]).replace(/\s+/g, ' ').trim());
    assert.deepEqual(amounts, ['12.5 MVMNT', '+12.5 MVMNT', '−12.5 MVMNT', '+12.5 MVMNT'], 'issuing tokens to another wallet takes nothing from the issuer');
  } finally { ui.dispose(); }
});

test('the downloaded file adds each token amount in whole tokens, with one read per token', async () => {
  const records = Array.from({length: 30}, (_, i) => {
    const tx = archived(i + 1, 990 - i, {type: 'token_transfer', amount: '12500000000'});
    tx.instructions[0].decoded.token_id = i % 2 ? 'lp_mvmnt_764612' : 'fake_xrs';
    return tx;
  });
  const asked = [], blobs = [];
  const api = {...liveApi([]), block: async () => null, tokenMeta: async ids => { asked.push([...ids]); return new Map(ids.map(id => [id, {token_id: id, symbol: id === 'fake_xrs' ? 'XRS' : 'MVMNT', name: 'N', decimals: 9}])); }};
  const original = {document: globalThis.document, create: URL.createObjectURL, revoke: URL.revokeObjectURL};
  globalThis.document = {createElement: () => ({click() {}, remove() {}}), body: {appendChild() {}}};
  URL.createObjectURL = blob => { blobs.push(blob); return 'blob:test/' + blobs.length; };
  URL.revokeObjectURL = () => {};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), archiveClient(records), {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    const tree = await ui.ready();
    assert.deepEqual(asked, [['fake_xrs', 'lp_mvmnt_764612']]);
    await find(tree, n => n.type === 'button' && /Download CSV/.test(text(n)))[0].props.onClick();
    await ui.ready();
    assert.deepEqual(asked, [['fake_xrs', 'lp_mvmnt_764612']], 'the tokens already read for the page are not read again');
    const lines = (await blobs[0].text()).replace(/^﻿/, '').trimEnd().split('\r\n');
    assert.equal(lines.length, 31);
    assert.match(lines[0], /,"token","token_symbol","token_decimals","amount_tokens"$/);
    assert.match(lines[1], /,"12500000000","raw units","","","Confirmed","fake_xrs","XRS","9","12.5"$/);
    assert.match(lines[2], /,"lp_mvmnt_764612","MVMNT","9","12.5"$/);
  } finally {
    ui.dispose(); await settle();
    if (original.document === undefined) delete globalThis.document; else globalThis.document = original.document;
    URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke;
  }
});

test('a transaction page says "transferred 100 XRS fake_xrs" in its sentence and writes its results in whole tokens', async () => {
  const tx = archived(1, 990, {type: 'token_transfer', amount: '100000000000'});
  tx.instructions[0].decoded.token_id = 'fake_xrs';
  tx.effects = [{tx_type: 'token_transfer', from: WALLET, to: OTHER, amount_raw: '100000000000'}, {tx_type: 'token_transfer', from: OTHER, to: THIRD, amount_raw: '1'}];
  const asked = [];
  const api = {...liveApi([]), block: async () => null, tokenMeta: async ids => { asked.push(...ids); return new Map(ids.map(id => [id, {token_id: id, symbol: 'XRS', name: 'XRS', decimals: 9}])); }};
  const client = {...archiveClient([tx]), record: async () => ({data: tx, coverage})};
  const ui = mount(React => {
    const kit = {...fallbackKit(), describeActivity};
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/history/transaction/' + tx.signature, search: ''}), client, {api, kit, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View, {kind: 'transaction'});
  });
  try {
    const tree = await ui.ready(), headline = find(tree, n => n.props?.className === 'tx-headline')[0];
    assert.equal(text(headline).replace(/\s+/g, ' ').trim(), 'AAAAAA…AAAAAA transferred 100 XRS fake_xrs to BBBBBB…BBBBBB');
    assert.ok(find(headline, n => n.type === 'Link' && n.props.to === '/token/fake_xrs').length >= 1, 'the symbol links to the token');
    assert.deepEqual(asked, ['fake_xrs'], 'one read for the one token the transaction moves');
    // The results name no token; the transaction's one token is theirs, so they read as whole tokens too.
    const cells = find(tree, n => n.type === 'td' && n.props['data-label'] === 'Amount').map(cell => text(cell).replace(/\s+/g, ' ').trim());
    // The receipt exposes the exact figure without requiring a hover on touch screens.
    assert.deepEqual(cells, ['100 XRS fake_xrs', '0.000000001 XRS fake_xrs']);
  } finally { ui.dispose(); }
});

test('a result that names no token takes the transaction’s token only when every token step names the same one', async () => {
  const tx = archived(1, 990, {type: 'token_transfer', amount: '12500000000'});
  tx.instructions[0].decoded.token_id = 'lp_mvmnt_764612';
  tx.instructions.push({index: 1, decoded: {type: 'token_transfer', from: WALLET, to: THIRD, amount_raw: '3200000', token_id: 'xeris_usdc'}});
  tx.effects = [{tx_type: 'token_transfer', from: WALLET, to: OTHER, amount_raw: '3200000'}];
  const metas = {lp_mvmnt_764612: {symbol: 'MVMNT', decimals: 9}, xeris_usdc: {symbol: 'xUSDC', decimals: 6}};
  const api = {...liveApi([]), block: async () => null, tokenMeta: async ids => new Map(ids.map(id => [id, {token_id: id, name: 'N', ...metas[id]}]))};
  const client = {...archiveClient([tx]), record: async () => ({data: tx, coverage})};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/history/transaction/' + tx.signature, search: ''}), client, {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View, {kind: 'transaction'});
  });
  try {
    const tree = await ui.ready();
    const cells = find(tree, n => n.type === 'td' && n.props['data-label'] === 'Amount').map(cell => text(cell).replace(/\s+/g, ' ').trim());
    assert.deepEqual(cells, ['3200000 raw units'], 'one result of a transaction that moves two tokens is never written in either token');
  } finally { ui.dispose(); }
});

test('while the token module has not loaded, or never loads, a raw amount shows the token’s ID shortened', async () => {
  const long = 'launch_' + 'q'.repeat(100);
  const tx = archived(1, 990, {type: 'token_transfer', from: OTHER, to: WALLET, amount: '1000000'});
  tx.instructions[0].decoded.token_id = long;
  const api = {...liveApi([]), block: async () => null, tokenMeta: async () => new Map()};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), archiveClient([tx]),
      {api, importModule: async () => { throw Error('offline'); }, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    const cell = find(find(await ui.ready(), n => n.type === 'tr')[1], n => n.props?.['data-label'] === 'Amount')[0];
    assert.equal(text(cell).replace(/\s+/g, ' ').trim(), `1,000,000 raw units launch_qqqqqqqqqqqq…qqqqqqqq`);
    const id = find(cell, n => n.type === 'Link')[0];
    assert.deepEqual([id.props.to, id.props.title, id.props['aria-label']], ['/token/' + long, long, long], 'the full ID stays in the link, its title and its name');
  } finally { ui.dispose(); }
});

test('while the file reads token symbols, its status line counts the history already loaded', async () => {
  const records = [archived(1, 990, {type: 'token_transfer', amount: '5'})];
  records[0].instructions[0].decoded.token_id = 'slow_token';
  let release, calls = 0;
  const api = {...liveApi([]), block: async () => null, tokenMeta: async () => { calls++; await new Promise(resolve => { release = resolve; }); throw Error('not now'); }};
  const blobs = [], original = {document: globalThis.document, create: URL.createObjectURL, revoke: URL.revokeObjectURL};
  globalThis.document = {createElement: () => ({click() {}, remove() {}}), body: {appendChild() {}}};
  URL.createObjectURL = blob => { blobs.push(blob); return 'blob:test/' + blobs.length; };
  URL.revokeObjectURL = () => {};
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), archiveClient(records), {api, blockTimes: createBlockTimes({...fast, readers: [async () => null]})});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  try {
    // The page's own read of the token is still waiting; the file waits for that same read.
    let tree = await ui.ready();
    const saving = find(tree, n => n.type === 'button' && /Download CSV/.test(text(n)))[0].props.onClick();
    await settle(); tree = await ui.ready();
    assert.equal(calls, 1, 'the token is read once');
    const status = find(tree, n => n.props?.className === 'activity-export-status')[0];
    assert.equal(text(status).replace(/\s+/g, ' ').trim(), 'Loading the full history: 1 transaction so far');
    release(); await saving; await ui.ready();
    assert.equal(blobs.length, 1);
  } finally {
    ui.dispose(); await settle();
    if (original.document === undefined) delete globalThis.document; else globalThis.document = original.document;
    URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke;
  }
});

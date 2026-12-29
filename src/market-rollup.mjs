// Extend the aggregate at most once per reserve checkpoint. The existing price
// recorder supplies fresh snapshots. Public visitors only read the last proof.
import SEED from '../data/volume-seed.json' with {type: 'json'};
import {CHAIN_ID, POOL_ID, boundedText} from './market-samples.mjs';
import {aggregate, checkpoint, order, readVolume, replayPool} from './market-volume.mjs';

export const VOLUME_KEY = 'chains/' + CHAIN_ID + '/volume/' + POOL_ID + '.json';
const MAX_BYTES = 2 * 1024 * 1024, DEPTH = 64;
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const index = n => Number.isSafeInteger(n) && n >= 0;
const cursorOK = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,1024}$/.test(s);
const requireValid = ok => { if (!ok) throw new Error('Volume history check failed'); };

export async function volumeDocument(store) {
  const item = await store.getWithMetadata(VOLUME_KEY, {type: 'stream', consistency: 'strong'});
  if (item === null) return {volume: readVolume(SEED), etag: null, target: null, scan: null};
  requireValid(typeof item?.etag === 'string' && item.etag.length);
  const {volume, target, scan} = JSON.parse(await boundedText(item.data, MAX_BYTES));
  readVolume(volume);
  requireValid(volume.through.slot >= SEED.through.slot);
  if (target) {
    checkpoint(target);
    requireValid(target.slot > volume.through.slot);
  }
  return {volume, target, scan, etag: item.etag};
}

async function archive(history, path) {
  const res = await history(new Request('https://explorer.invalid/api/history/' + path));
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error('Volume archive unavailable');
  }
  const reply = JSON.parse(await boundedText(res.body, 6 * 1024 * 1024));
  const c = reply.coverage;
  requireValid(c?.chain_id === CHAIN_ID && Array.isArray(c.gaps) && c.gaps.length === 0 &&
    index(c.tip?.slot) && !reply.truncated);
  return reply;
}

// The native pool accepts both JSON and a binary pair of little-endian u64s.
// Only accept the binary form for these two swaps. Its complete instruction
// must agree with the archive's method, contract and exact argument bytes.
function swapArguments(ins, ix) {
  const op = ins.decoded;
  if (op.args_json != null) return op.args_json;
  requireValid(op.type === 'contract_call' && op.variant === 4 && ins.index === ix &&
    ins.program_id === '1'.repeat(32) && op.contract_id === POOL_ID &&
    (op.method === 'swap_a_to_b' || op.method === 'swap_b_to_a') &&
    typeof op.args_base64 === 'string' && op.args_base64.length === 24);
  const args = Buffer.from(op.args_base64, 'base64');
  requireValid(args.length === 16 && args.toString('base64') === op.args_base64);
  const parts = [Buffer.from([4, 0, 0, 0])];
  for (const bytes of [Buffer.from(POOL_ID), Buffer.from(op.method), args]) {
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(bytes.length));
    parts.push(size, bytes);
  }
  requireValid(Buffer.concat(parts).toString('base64') === ins.data_base64);
  return {amount: String(args.readBigUInt64LE(0)), min_output: String(args.readBigUInt64LE(8))};
}

// Xeris commits each instruction independently. A non-null transaction error
// identifies the first failure, even if another instruction changed the pool.
// Match the history index's complete outcome vector before accepting any leg.
function poolOutcomes(t) {
  const {canonical_block: block, meta} = t.receipt?.evidence ?? {};
  const outcomes = meta?.instructionOutcomes;
  requireValid(block?.slot === t.slot && hash(t.block_hash) && block.hash === t.block_hash &&
    Array.isArray(outcomes) && outcomes.length === t.instructions.length &&
    outcomes.every((item, ix) => t.instructions[ix]?.index === ix && item?.index === ix && typeof item.ok === 'boolean'));
  const first = outcomes.findIndex(item => !item.ok);
  if (first === -1) requireValid(t.status === 'confirmed' && meta.err === null);
  else {
    const error = meta.err?.InstructionError;
    requireValid(t.status === (outcomes.some(item => item.ok) ? 'partial' : 'failed') &&
      Array.isArray(error) && error.length === 2 && error[0] === first && error[1] === 'ExecutionFailed' &&
      Object.keys(meta.err).length === 1);
  }
  return outcomes;
}

function confirmedCalls(t, rows) {
  requireValid(Array.isArray(t.instructions) && index(t.block_time_ms));
  let outcomes;
  for (const [ix, ins] of t.instructions.entries()) {
    const op = ins?.decoded;
    if (op?.contract_id !== POOL_ID) continue;
    outcomes ??= poolOutcomes(t);
    if (!outcomes[ix].ok) continue;
    const input = swapArguments(ins, ix);
    // Save only the arithmetic inputs. No addresses, wire data, messages or signatures.
    const args = {};
    for (const key of ['amount', 'min_output', 'amount_a', 'amount_b', 'min_amount_a', 'min_amount_b',
      'min_lp_shares', 'shares', 'lp_shares']) {
      const val = input[key];
      if (val !== undefined) {
        requireValid(index(val) || (typeof val === 'string' && /^\d{1,20}$/.test(val)));
        args[key] = val;
      }
    }
    rows.push({slot: t.slot, pos: t.position, ix, ms: t.block_time_ms, method: op.method, args});
  }
}

async function collect(history, from, to, scan, maxPages) {
  // Restart old, unsettled scans whose earlier pages used transaction status alone.
  if (scan) requireValid(scan.version === 1 && cursorOK(scan.cursor) && hash(scan.hash) && index(scan.slot) && Array.isArray(scan.rows));
  const state = scan ?? {version: 1, cursor: null, rows: [], last: null};
  for (let page = 0; page < maxPages; page++) {
    const r = await archive(history, 'transactions' + (state.cursor ? '?cursor=' + state.cursor : ''));
    const tip = r.snapshot_tip;
    requireValid(index(tip?.slot) && hash(tip.hash) && tip.slot >= to + DEPTH &&
      Array.isArray(r.data) && r.data.length > 0 && r.data.length <= 100);
    if (!state.cursor) { state.hash = tip.hash; state.slot = tip.slot; }
    requireValid(state.hash === tip.hash && state.slot === tip.slot);
    for (const t of r.data) {
      requireValid(index(t.slot) && index(t.position) && t.slot <= tip.slot &&
        (!state.last || t.slot < state.last.slot || (t.slot === state.last.slot && t.position < state.last.pos)));
      if (t.slot <= from) return {rows: state.rows.sort(order)};
      state.last = {slot: t.slot, pos: t.position};
      if (t.slot <= to) confirmedCalls(t, state.rows);
    }
    // A nonempty seed guarantees an older transaction. A short list without
    // that lower bound cannot prove that the range is complete.
    requireValid(cursorOK(r.cursor) && state.cursor !== r.cursor);
    state.cursor = r.cursor;
  }
  return {continuation: state};
}

export async function advanceVolume(store, sample, history, {maxPages = 3, signal} = {}) {
  const fresh = checkpoint(sample);
  const {volume, target, scan, etag} = await volumeDocument(store);
  const start = volume.through;
  async function save(next, pending, continuation, result) {
    const body = JSON.stringify({volume: next, target: pending, scan: continuation});
    requireValid(new TextEncoder().encode(body).byteLength <= MAX_BYTES);
    signal?.throwIfAborted();
    const written = await store.set(VOLUME_KEY, body, etag ? {onlyIfMatch: etag} : {onlyIfNew: true});
    return written?.modified === true ? result : 'conflict';
  }
  if (fresh.slot <= start.slot) return 'unchanged';
  if (!target) return save(volume, fresh, null, 'queued');
  if (fresh.slot < target.slot + DEPTH) return 'confirming';
  const [before, after] = await Promise.all([start, target].map(s => archive(history, 'block/' + s.slot)));
  if (Math.min(before.coverage.tip.slot, after.coverage.tip.slot) < target.slot + DEPTH) return 'confirming';
  requireValid(before.data?.slot === start.slot && before.data.hash === start.block_hash && before.data.poh_timestamp === start.ms);
  if (after.data?.slot !== target.slot || target.block_hash !== after.data.hash)
    return save(volume, fresh, null, 'recheck');
  const end = {...target, ms: after.data.poh_timestamp};
  requireValid(index(end.ms) && end.ms >= start.ms && end.ms <= sample.observed_at_ms);
  let batch;
  try { batch = await collect(history, start.slot, end.slot, scan, maxPages); }
  catch (error) {
    // An expired pinned snapshot can be restarted without discarding any settled totals.
    if (scan) return save(volume, target, null, 'rescan');
    throw error;
  }
  if (batch.continuation) return save(volume, target, batch.continuation, 'scanning');
  const transactions = replayPool(start, end, batch.rows);
  const next = aggregate(volume, end, transactions);
  return save(next, fresh, null, 'recorded');
}

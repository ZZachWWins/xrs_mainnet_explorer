// Reconcile public XRS/xUSDC swaps with a second observation of BOTH reserves and
// outstanding pool shares. Never infer traded volume from a price or a reserve delta.
// The day is 1,440 complete UTC minutes. Lifetime includes the latest partial minute.
import {CHAIN_ID, POOL_ID, applyPoolEvent, rawAmount} from './market-samples.mjs';

const MINUTE = 60_000, WINDOW = 1440;
const keys = ['xrs_raw', 'xusdc_raw', 'fee_xrs_raw', 'fee_xusdc_raw'];
const blank = () => ({trades: 0, xrs_raw: '0', xusdc_raw: '0', fee_xrs_raw: '0', fee_xusdc_raw: '0'});
const validInt = n => Number.isSafeInteger(n) && n >= 0;
const check = ok => { if (!ok) throw new Error('Unreconciled XRS volume'); };
const minute = ms => Math.floor(ms / MINUTE);

function validTotals(t) {
  check(validInt(t.trades) && keys.every(k => typeof t[k] === 'string' && /^(0|[1-9][0-9]{0,39})$/.test(t[k])));
  check(BigInt(t.fee_xrs_raw) <= BigInt(t.xrs_raw) && BigInt(t.fee_xusdc_raw) <= BigInt(t.xusdc_raw));
  check(t.trades ? t.xrs_raw !== '0' && t.xusdc_raw !== '0' : keys.every(k => t[k] === '0'));
}
function add(to, total) {
  to.trades += total.trades;
  for (const k of keys) to[k] = String(BigInt(to[k]) + BigInt(total[k]));
  return to;
}

export function checkpoint(sample) {
  const {slot, block_hash, reserve_a, reserve_b, total_lp_shares, fee_bps} = sample;
  check(validInt(slot) && typeof block_hash === 'string' && /^[a-f0-9]{64}$/.test(block_hash));
  check(validInt(fee_bps) && fee_bps < 10000);
  for (const v of [reserve_a, reserve_b, total_lp_shares]) check(typeof v === 'string' && rawAmount(v) > 0n);
  return {slot, block_hash, reserve_a, reserve_b, total_lp_shares, fee_bps};
}

export function readVolume(v) {
  check(v?.version === 1 && v.chain_id === CHAIN_ID && v.pool_id === POOL_ID);
  checkpoint(v.through);
  check(validInt(v.through.ms) && v.through.ms > 0 && Array.isArray(v.minutes) && v.minutes.length <= WINDOW + 1);
  validTotals(v.all);
  let last = minute(v.through.ms) - WINDOW - 1;
  const sum = blank();
  for (const [m, t] of v.minutes) {
    check(validInt(m) && m > last && m <= minute(v.through.ms));
    last = m;
    validTotals(t);
    add(sum, t);
  }
  check(sum.trades <= v.all.trades && keys.every(k => BigInt(sum[k]) <= BigInt(v.all[k])));
  return v;
}

export function describeVolume(v) {
  const {through, minutes, all} = readVolume(v);
  const end = minute(through.ms);
  // Rolling hour bins end at exactly the same complete minute as the total.
  const day = blank(), hours = Array(24).fill(0n);
  for (const [m, t] of minutes) if (m < end) {
    add(day, t);
    hours[Math.floor((m - end + WINDOW) / 60)] += BigInt(t.xusdc_raw);
  }
  const expose = t => Object.fromEntries(['trades', ...keys].map(k => [k, t[k]]));
  return {chain_id: CHAIN_ID, pool_id: POOL_ID, slot: through.slot, as_of_ms: through.ms,
    day_end_ms: end * MINUTE, hourly_xusdc_raw: hours.map(String), day: expose(day), all: expose(all)};
}

// A distinct input-asset fee for each successful swap. The two volume columns
// are the two legs of the same trade. They are never added to each other.
export function aggregate(previous, target, swaps) {
  const through = {...checkpoint(target), ms: target.ms};
  if (previous) {
    readVolume(previous);
    check(through.slot > previous.through.slot && through.ms >= previous.through.ms);
  }
  const first = minute(through.ms) - WINDOW;
  const all = previous ? {...previous.all} : blank();
  const minutes = new Map((previous?.minutes ?? []).filter(([m]) => m >= first).map(([m, t]) => [m, {...t}]));
  for (const {ms, inputA, input, output, feeBps} of swaps) {
    check(validInt(ms) && ms > 0 && ms <= through.ms && typeof inputA === 'boolean');
    check(validInt(feeBps) && feeBps < 10000 && input > 0n && output > 0n);
    const fee = input * BigInt(feeBps) / 10000n;
    const t = {trades: 1, xrs_raw: String(inputA ? input : output), xusdc_raw: String(inputA ? output : input),
      fee_xrs_raw: String(inputA ? fee : 0n), fee_xusdc_raw: String(inputA ? 0n : fee)};
    add(all, t);
    const m = minute(ms);
    if (m >= first) minutes.set(m, add(minutes.get(m) ?? blank(), t));
  }
  return readVolume({version: 1, chain_id: CHAIN_ID, pool_id: POOL_ID, through, all,
    minutes: [...minutes].sort(([a], [b]) => a - b)});
}

export const order = (a, b) => a.slot - b.slot || a.pos - b.pos || a.ix - b.ix;
export function replayPool(start, end, rows) {
  checkpoint(start);
  checkpoint(end);
  check(end.slot > start.slot && end.fee_bps === start.fee_bps);
  let state = {reserveA: rawAmount(start.reserve_a), reserveB: rawAmount(start.reserve_b), feeBps: start.fee_bps};
  let shares = rawAmount(start.total_lp_shares);
  const trades = [];
  let last;
  for (const event of rows) {
    const {slot, pos, ix, method, args, ms} = event;
    check([slot, pos, ix, ms].every(validInt) && slot > start.slot && slot <= end.slot && (!last || order(last, event) < 0));
    last = event;
    if (method === 'swap_a_to_b' || method === 'swap_b_to_a') {
      const input = rawAmount(args.amount), inputA = method === 'swap_a_to_b';
      state = applyPoolEvent(state, {event: 'swap', amounts: {direction: method.slice(5), amount_in: String(input)}});
      check(input > 0n && state.out > 0n && state.out >= rawAmount(args.min_output));
      trades.push({ms, inputA, input, output: state.out, feeBps: state.feeBps});
    } else if (method === 'add_liquidity') {
      // Both supplied amounts are maxima. Only the amounts needed to issue
      // whole shares enter the pool, rounded up independently on each side.
      const a = rawAmount(args.amount_a) * shares / state.reserveA;
      const b = rawAmount(args.amount_b) * shares / state.reserveB;
      const minted = a < b ? a : b;
      const actual = r => (minted * r + shares - 1n) / shares;
      const da = actual(state.reserveA), db = actual(state.reserveB);
      check(minted > 0n && minted >= rawAmount(args.min_lp_shares ?? 0) &&
        da >= rawAmount(args.min_amount_a ?? 0) && db >= rawAmount(args.min_amount_b ?? 0));
      state.reserveA += da;
      state.reserveB += db;
      shares += minted;
    } else if (method === 'remove_liquidity') {
      const burned = rawAmount(args.lp_shares ?? args.shares ?? args.amount);
      check(burned > 0n && burned < shares);
      const da = burned * state.reserveA / shares, db = burned * state.reserveB / shares;
      check(da >= rawAmount(args.min_amount_a ?? 0) && db >= rawAmount(args.min_amount_b ?? 0));
      state.reserveA -= da;
      state.reserveB -= db;
      shares -= burned;
    } else throw new Error('Unrecognized pool method');
  }
  check(String(state.reserveA) === end.reserve_a && String(state.reserveB) === end.reserve_b &&
    String(shares) === end.total_lp_shares);
  return trades;
}

#!/usr/bin/env node
// Rebuilds the XRS price from the pool's creation until now, so the explorer can draw
// the past that no recorder saw. The node keeps no price history, but the archive holds
// every transaction, and the pool is plain arithmetic: replaying its deployment, swaps
// and liquidity changes in order gives its reserves after each one, and the price is
// reserve_b / reserve_a. Nothing is guessed: the replay must land on the reserves the
// node reports now, to the unit, or no seed is written at all.
//
//   node scripts/build-price-seed.mjs [--base http://127.0.0.1:8770] [--out data/price-seed.json]
//
// It reads through the local preview (npm run dev), one request a second at most.
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parsePublicJSON} from '../src/network.mjs';
import {CHAIN_ID, POOL_ID, TOKEN_A, TOKEN_B, rawAmount, applyPoolEvent, checkSeed} from '../src/market-samples.mjs';

const U64_MAX = 18_446_744_073_709_551_615n;
const GAP_MS = 1000, PAGE_LIMIT = 200;

/**
 * Turns the pool's decoded instructions, oldest first, into seed entries with the
 * reserves after each. A method this replay does not know stops the build: a seed
 * that skipped one would be wrong from that point on.
 */
export function replayPool(events) {
  let state = null;
  const entries = [];
  for (const event of events) {
    const decoded = event.decoded, args = decoded.args_json;
    let entry;
    if (decoded.type === 'contract_deploy') {
      let params;
      try { params = JSON.parse(decoded.params_json); } catch { throw new Error('Unreadable pool parameters'); }
      if (decoded.contract_type !== 'swap' || params?.token_a !== TOKEN_A || params.token_b !== TOKEN_B) throw new Error('Unexpected pool parameters');
      entry = {event: 'pool_created', fee_bps: params.fee_bps,
        amounts: {amount_a: String(rawAmount(params.amount_a)), amount_b: String(rawAmount(params.amount_b))}};
    } else if (decoded.method === 'add_liquidity') {
      // Every recorded deposit asked for its exact amounts (its minimums equal them), so the
      // pool took exactly those. Anything else would need the contract's own rule.
      if (rawAmount(args?.min_amount_a) !== rawAmount(args?.amount_a) || rawAmount(args?.min_amount_b) !== rawAmount(args?.amount_b))
        throw new Error(`A deposit at slot ${event.slot} did not fix its amounts; it cannot be replayed exactly`);
      entry = {event: 'liquidity_added', amounts: {amount_a: String(rawAmount(args.amount_a)), amount_b: String(rawAmount(args.amount_b))}};
    } else if (decoded.method === 'swap_a_to_b' || decoded.method === 'swap_b_to_a') {
      entry = {event: 'swap', amounts: {direction: decoded.method.slice(5), amount_in: String(rawAmount(args?.amount))}};
    } else throw new Error(`Unknown pool method at slot ${event.slot}: ${decoded.method}`);
    state = applyPoolEvent(state, entry);
    if (entry.event === 'swap') {
      // The swap's own floor: a trade that would pay less than it asked for did not happen.
      if (state.out < rawAmount(args.min_output)) throw new Error(`The swap at slot ${event.slot} paid less than its minimum`);
      entry.amounts.amount_out = String(state.out);
    }
    if (state.reserveA <= 0n || state.reserveB <= 0n || state.reserveA > U64_MAX || state.reserveB > U64_MAX) throw new Error('Replay left the pool out of range');
    entries.push({slot: event.slot, time_ms: event.time_ms, signature: event.signature, event: entry.event,
      ...(entry.event === 'pool_created' ? {fee_bps: entry.fee_bps} : {}), amounts: entry.amounts,
      reserve_a: String(state.reserveA), reserve_b: String(state.reserveB)});
  }
  return entries;
}

// One request a second at most, whoever asks.
function pacedReader(base, fetchImpl, wait) {
  let last = 0;
  return async function read(pathname) {
    const delay = last + GAP_MS - Date.now();
    if (delay > 0) await wait(delay);
    last = Date.now();
    const response = await fetchImpl(new URL(pathname, base), {headers: {accept: 'application/json'}, redirect: 'error', signal: AbortSignal.timeout(20_000)});
    if (response.status !== 200) throw new Error(`${pathname} answered ${response.status}`);
    return parsePublicJSON(await response.text());
  };
}

/** Reads the archive and the node through the preview and returns the checked seed. */
export async function buildSeed({base = 'http://127.0.0.1:8770', fetchImpl = fetch, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), log = () => {}} = {}) {
  const read = pacedReader(base, fetchImpl, wait), history = '/.netlify/functions/history';
  const coverage = (await read(history + '/coverage')).coverage;
  if (coverage?.chain_id !== CHAIN_ID || coverage.indexed_from !== 1 || !Array.isArray(coverage.gaps) || coverage.gaps.length)
    throw new Error('The archive does not cover the whole chain without gaps');
  const events = [];
  let cursor = null, pages = 0;
  do {
    const page = await read(history + '/transactions' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
    if (!Array.isArray(page.data) || ++pages > PAGE_LIMIT) throw new Error('Unexpected archive page');
    for (const row of page.data) {
      (row.instructions || []).forEach((instruction, index) => {
        const decoded = instruction?.decoded;
        if (decoded?.contract_id !== POOL_ID || !['contract_deploy', 'contract_call'].includes(decoded.type)) return;
        // Only a transaction known to have gone through moved the pool. One whose outcome
        // the archive does not know cannot be replayed honestly, so the build stops.
        if (row.status === 'failed') return;
        if (row.status !== 'confirmed') throw new Error(`Pool transaction ${row.signature} has no known outcome`);
        events.push({slot: row.slot, position: row.position, index, signature: row.signature, decoded});
      });
    }
    cursor = page.cursor;
    log(`Read transaction page ${pages}`);
  } while (cursor);
  events.sort((a, b) => a.slot - b.slot || a.position - b.position || a.index - b.index);
  const times = new Map();
  for (const slot of new Set(events.map(event => event.slot))) {
    const block = (await read(`${history}/block/${slot}`)).data;
    if (block?.slot !== slot || !Number.isSafeInteger(block.poh_timestamp)) throw new Error(`Block ${slot} has no usable time`);
    times.set(slot, block.poh_timestamp);
  }
  const entries = replayPool(events.map(event => ({...event, time_ms: times.get(event.slot)})));
  // Today's reserves, read the way the explorer reads them.
  const pools = await read('/networks/mainnet/v2/pools');
  const supply = await read('/networks/mainnet/market/supply');
  const pool = pools?.pools?.find(row => row?.pool_id === POOL_ID);
  if (!pool) throw new Error('The node does not list the pool');
  const checked = {observed_at_ms: Number(supply?.observed_at_ms), slot: Number(supply?.as_of?.slot),
    reserve_a: String(rawAmount(pool.reserve_a)), reserve_b: String(rawAmount(pool.reserve_b))};
  if (supply?.market?.price_quote_raw_numerator !== checked.reserve_b || supply.market.price_xrs_raw_denominator !== checked.reserve_a)
    throw new Error('The price feed and the pool disagree; run again');
  const seed = {schema_version: 1, chain_id: CHAIN_ID, pool_id: POOL_ID, token_a: TOKEN_A, token_a_decimals: 9, token_b: TOKEN_B, token_b_decimals: 6,
    basis: 'Replayed from the archive: constant product, fee taken from the input, amounts rounded down.', checked, entries};
  const last = entries.at(-1);
  if (!last || last.reserve_a !== checked.reserve_a || last.reserve_b !== checked.reserve_b)
    throw new Error(`The replay ends at ${last?.reserve_a} / ${last?.reserve_b}, the node reports ${checked.reserve_a} / ${checked.reserve_b}; no seed written`);
  checkSeed(seed);
  return seed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), option = (name, fallback) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : fallback; };
  const out = option('--out', fileURLToPath(new URL('../data/price-seed.json', import.meta.url)));
  try {
    const seed = await buildSeed({base: option('--base', 'http://127.0.0.1:8770'), log: line => console.log(line)});
    await writeFile(out, JSON.stringify(seed, null, 1) + '\n');
    console.log(`Wrote ${seed.entries.length} price changes to ${out}; the replay ends on today's reserves ${seed.checked.reserve_a} / ${seed.checked.reserve_b}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

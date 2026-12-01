// Shared by the price recorder, the price history function, the seed builder and their
// tests; never sent to the browser. It holds the pool arithmetic used to rebuild the
// past, the checks on what the node reports now, and the layout of the stored months.
import {validateAccountPrice} from './accounts.mjs';

export const CHAIN_ID = 'xeris-mainnet-v4', POOL_ID = 'xrs-xusdc-mainnet-v1', TOKEN_A = 'xrs_native', TOKEN_B = 'xeris_usdc';
// A store of its own, so nothing here can touch the history archive's.
export const MARKET_STORE = 'xeris-explorer-market';
export const MONTH_PREFIX = `chains/${CHAIN_ID}/price/`;
// One sample per five-minute run is at most 8,928 in a 31-day month; two recorders
// racing can add a few more. A month that reaches either bound takes nothing else.
export const MAX_MONTH_SAMPLES = 9_000, MAX_MONTH_BYTES = 4 * 1024 * 1024;
const HOUR_MS = 3_600_000;
const U64_MAX = 18_446_744_073_709_551_615n, BPS = 10_000n;
const DIGITS = /^(0|[1-9][0-9]{0,19})$/, BIG_DIGITS = /^(0|[1-9][0-9]{0,39})$/, HASH = /^[a-f0-9]{64}$/, MONTH = /^(20[2-9][0-9])-(0[1-9]|1[0-2])$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const EVENTS = ['pool_created', 'liquidity_added', 'swap'];
const SAMPLE_KEYS = ['observed_at_ms', 'kind', 'slot', 'block_hash', 'price_numerator', 'price_denominator', 'reserve_a', 'reserve_b',
  'total_lp_shares', 'fee_bps', 'circulating_raw', 'market_cap_quote_raw'];
const MONTH_KEYS = ['schema_version', 'chain_id', 'pool_id', 'month', 'recording_since_ms', 'samples'];
const EARLIEST_MS = Date.UTC(2020, 0, 1), LATEST_MS = Date.UTC(2100, 0, 1);

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const time = value => Number.isSafeInteger(value) && value >= EARLIEST_MS && value <= LATEST_MS;
const u64Text = value => typeof value === 'string' && DIGITS.test(value) && BigInt(value) <= U64_MAX;
const positiveText = value => u64Text(value) && value !== '0';

/** A raw amount as BigInt from a safe integer or a digit string within u64; else an error. */
export function rawAmount(value, label = 'amount') {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && DIGITS.test(value) && BigInt(value) <= U64_MAX) return BigInt(value);
  throw new Error(`Invalid ${label}`);
}

// ---- The pool's past, rebuilt -------------------------------------------------

/**
 * Constant product with the fee taken from the input: the fee is rounded down on its own, so a
 * very small input pays no fee at all, and the input less that fee buys
 * out = reserve_out * net / (reserve_in + net), rounded down; the whole input stays in the pool.
 * This is the node's rule. Rounding the input after the fee instead gives the same answer for
 * most swaps but not for Mainnet's 141-unit swap at block 192,727, which then misses the
 * node's reserves.
 */
export function swapOutput(reserveIn, reserveOut, amountIn, feeBps) {
  const net = amountIn - amountIn * BigInt(feeBps) / BPS;
  return reserveOut * net / (reserveIn + net);
}

/** The pool after one seed entry, from the pool before it (null before creation). */
export function applyPoolEvent(state, entry) {
  const amounts = entry?.amounts ?? {};
  if (entry?.event === 'pool_created') {
    if (state) throw new Error('The pool is created only once');
    const feeBps = entry.fee_bps;
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) throw new Error('Invalid pool fee');
    return {reserveA: rawAmount(amounts.amount_a), reserveB: rawAmount(amounts.amount_b), feeBps};
  }
  if (!state) throw new Error('The pool does not exist yet');
  if (entry?.event === 'liquidity_added')
    return {...state, reserveA: state.reserveA + rawAmount(amounts.amount_a), reserveB: state.reserveB + rawAmount(amounts.amount_b)};
  if (entry?.event === 'swap') {
    const amountIn = rawAmount(amounts.amount_in);
    if (amounts.direction === 'a_to_b') {
      const out = swapOutput(state.reserveA, state.reserveB, amountIn, state.feeBps);
      return {...state, reserveA: state.reserveA + amountIn, reserveB: state.reserveB - out, out};
    }
    if (amounts.direction === 'b_to_a') {
      const out = swapOutput(state.reserveB, state.reserveA, amountIn, state.feeBps);
      return {...state, reserveA: state.reserveA - out, reserveB: state.reserveB + amountIn, out};
    }
  }
  throw new Error('Unknown pool event');
}

/**
 * The committed seed, replayed again from its first entry: every entry must follow
 * from the one before it, and the last must equal the reserves the node reported
 * when the seed was built. Returns the seed's fee; anything wrong is an error.
 */
export function checkSeed(seed) {
  if (!object(seed) || seed.schema_version !== 1 || seed.chain_id !== CHAIN_ID || seed.pool_id !== POOL_ID || seed.token_a !== TOKEN_A ||
      seed.token_b !== TOKEN_B || seed.token_a_decimals !== 9 || seed.token_b_decimals !== 6 || !Array.isArray(seed.entries) ||
      !seed.entries.length || seed.entries.length > 10_000 || !object(seed.checked)) throw new Error('Not a price seed');
  let state = null, previous = null;
  for (const entry of seed.entries) {
    if (!object(entry) || !EVENTS.includes(entry.event) || !Number.isSafeInteger(entry.slot) || entry.slot < 1 || !time(entry.time_ms) ||
        typeof entry.signature !== 'string' || !SIGNATURE.test(entry.signature) ||
        previous && (entry.slot < previous.slot || entry.time_ms < previous.time_ms)) throw new Error('Invalid seed entry');
    state = applyPoolEvent(state, entry);
    if (entry.event === 'swap' && String(state.out) !== entry.amounts.amount_out) throw new Error(`Seed swap at slot ${entry.slot} does not replay`);
    if (String(state.reserveA) !== entry.reserve_a || String(state.reserveB) !== entry.reserve_b || state.reserveA <= 0n || state.reserveB <= 0n)
      throw new Error(`Seed entry at slot ${entry.slot} does not replay`);
    previous = entry;
  }
  if (previous.reserve_a !== seed.checked.reserve_a || previous.reserve_b !== seed.checked.reserve_b) throw new Error('Seed does not end on the checked reserves');
  if (!time(seed.checked.observed_at_ms) || seed.checked.observed_at_ms < previous.time_ms) throw new Error('Seed check is older than its last entry');
  return state.feeBps;
}

// ---- What the node reports now ------------------------------------------------

/**
 * One sample from a /market/supply answer and a /v2/pools answer, checked with the
 * same rules the page applies to the price feed; else an error naming the reason.
 * kind is filled in when the sample is stored.
 */
export function marketSample(feed, pools, now) {
  validateAccountPrice(feed, now);
  const market = feed.market;
  if (!object(feed.as_of) || typeof feed.as_of.slot !== 'string' || !/^[1-9][0-9]{0,15}$/.test(feed.as_of.slot) ||
      !Number.isSafeInteger(Number(feed.as_of.slot)) || typeof feed.as_of.block_hash !== 'string' || !HASH.test(feed.as_of.block_hash))
    throw new Error('The price feed names no block');
  const observed = Number(feed.observed_at_ms);
  if (!time(observed)) throw new Error('The price feed has no usable time');
  const rows = Array.isArray(pools?.pools) ? pools.pools : null;
  const matching = rows?.filter(row => object(row) && row.pool_id === POOL_ID) ?? [];
  if (matching.length !== 1) throw new Error('The pool list does not hold the pool once');
  const pool = matching[0];
  let reserveA, reserveB, shares;
  try { reserveA = rawAmount(pool.reserve_a); reserveB = rawAmount(pool.reserve_b); shares = rawAmount(pool.total_lp_shares); }
  catch { throw new Error('The pool reports unusable amounts'); }
  if (pool.token_a !== TOKEN_A || pool.token_b !== TOKEN_B || pool.is_active !== true || reserveA <= 0n || reserveB <= 0n ||
      !Number.isInteger(pool.fee_bps) || pool.fee_bps < 0 || pool.fee_bps >= 10_000) throw new Error('The pool is not the expected active pool');
  // The two reads are a moment apart. A trade between them would pair one price with
  // other reserves, so a sample is kept only when both describe the same pool state.
  if (market.price_quote_raw_numerator !== String(reserveB) || market.price_xrs_raw_denominator !== String(reserveA))
    throw new Error('The price feed and the pool disagree');
  // Supply and market cap are extras: kept only when they check out, as the page does.
  let circulating = null, marketCap = null;
  if (feed.supply?.basis === 'unlocked_on_chain_v2' && typeof feed.supply.circulating_raw === 'string' && BIG_DIGITS.test(feed.supply.circulating_raw) &&
      market.circulating_raw === feed.supply.circulating_raw) {
    circulating = feed.supply.circulating_raw;
    if (market.valuation_basis === 'circulating_supply' && typeof market.market_cap_quote_raw === 'string' && BIG_DIGITS.test(market.market_cap_quote_raw) &&
        BigInt(circulating) * reserveB / reserveA === BigInt(market.market_cap_quote_raw)) marketCap = market.market_cap_quote_raw;
  }
  return {observed_at_ms: observed, kind: null, slot: Number(feed.as_of.slot), block_hash: feed.as_of.block_hash,
    price_numerator: market.price_quote_raw_numerator, price_denominator: market.price_xrs_raw_denominator,
    reserve_a: String(reserveA), reserve_b: String(reserveB), total_lp_shares: String(shares), fee_bps: pool.fee_bps,
    circulating_raw: circulating, market_cap_quote_raw: marketCap};
}

// ---- The stored months --------------------------------------------------------

export const monthOf = ms => new Date(ms).toISOString().slice(0, 7);
export const monthKey = month => MONTH_PREFIX + month + '.json';
export function previousMonth(month) {
  const [year, number] = month.split('-').map(Number);
  return number === 1 ? `${year - 1}-12` : `${year}-${String(number - 1).padStart(2, '0')}`;
}
export function nextMonth(month) {
  const [year, number] = month.split('-').map(Number);
  return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, '0')}`;
}
/** Whether two samples describe the same pool state, so the second is not a change. */
export const samePrice = (a, b) => a.price_numerator === b.price_numerator && a.price_denominator === b.price_denominator &&
  a.reserve_a === b.reserve_a && a.reserve_b === b.reserve_b;

function checkStoredSample(sample, month) {
  if (!exactKeys(sample, SAMPLE_KEYS) || !time(sample.observed_at_ms) || monthOf(sample.observed_at_ms) !== month ||
      !['change', 'heartbeat'].includes(sample.kind) || !Number.isSafeInteger(sample.slot) || sample.slot < 1 ||
      typeof sample.block_hash !== 'string' || !HASH.test(sample.block_hash) ||
      ![sample.price_numerator, sample.price_denominator, sample.reserve_a, sample.reserve_b].every(positiveText) ||
      sample.price_numerator !== sample.reserve_b || sample.price_denominator !== sample.reserve_a || !u64Text(sample.total_lp_shares) ||
      !Number.isInteger(sample.fee_bps) || sample.fee_bps < 0 || sample.fee_bps >= 10_000 ||
      sample.circulating_raw !== null && !(typeof sample.circulating_raw === 'string' && BIG_DIGITS.test(sample.circulating_raw)) ||
      sample.market_cap_quote_raw !== null && !(typeof sample.market_cap_quote_raw === 'string' && BIG_DIGITS.test(sample.market_cap_quote_raw)))
    throw new Error('Invalid stored price sample');
}

/** A stored month document, checked whole; else an error. Samples must be oldest first. */
export function readMonth(value, month) {
  if (!MONTH.test(month) || !exactKeys(value, MONTH_KEYS) || value.schema_version !== 1 || value.chain_id !== CHAIN_ID ||
      value.pool_id !== POOL_ID || value.month !== month || !time(value.recording_since_ms) || !Array.isArray(value.samples) ||
      !value.samples.length || value.samples.length > MAX_MONTH_SAMPLES) throw new Error('Invalid stored price month');
  value.samples.forEach((sample, index) => {
    checkStoredSample(sample, month);
    if (index && sample.observed_at_ms <= value.samples[index - 1].observed_at_ms) throw new Error('Stored price samples out of order');
  });
  if (value.recording_since_ms > value.samples[0].observed_at_ms) throw new Error('Invalid stored price month');
  return value;
}

/** Bytes from a Blobs answer (stream, text or bytes), refused past maximum. */
export async function boundedText(value, maximum) {
  if (value?.getReader) {
    const reader = value.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const {done, value: chunk} = await reader.read();
        if (done) break;
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > maximum - size) throw new Error('Stored price month too large');
        chunks.push(chunk); size += chunk.byteLength;
      }
    } catch (error) { void Promise.resolve(reader.cancel()).catch(() => {}); throw error; }
    const bytes = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  }
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value)
    : value instanceof Uint8Array ? value : null;
  if (!bytes || bytes.byteLength > maximum) throw new Error('Stored price month unreadable');
  return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
}

/** A stored month, checked, or null when that month has nothing; an unreadable month is an error. */
export async function loadMonth(store, month, options = {}) {
  const raw = await store.get(monthKey(month), {type: 'stream', ...options});
  if (raw === null || raw === undefined) return null;
  return readMonth(JSON.parse(await boundedText(raw, MAX_MONTH_BYTES)), month);
}

/**
 * Adds one checked sample to its month with compare-and-swap, so two recorders that
 * run together never write over each other: a write that lost the race reads the
 * month again and tries once more. A sample is stored when the price or reserves
 * differ from the sample before it, or when nothing was stored yet in that UTC hour
 * (the heartbeat that tells "unchanged" from "not recording").
 */
export async function appendSample(store, sample, {attempts = 4} = {}) {
  const month = monthOf(sample.observed_at_ms), key = monthKey(month);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await store.getWithMetadata(key, {type: 'stream', consistency: 'strong'});
    let document = null, etag = null;
    if (current !== null && current !== undefined) {
      if (typeof current.etag !== 'string' || !current.etag) throw new Error('Stored price month has no ETag');
      // A month that does not pass its checks is left exactly as it is, never rewritten. It is
      // reported apart from a store failure, so the log says which document needs the owner.
      const text = await boundedText(current.data, MAX_MONTH_BYTES);
      try { document = readMonth(JSON.parse(text), month); } catch { return {status: 'month_unreadable', month}; }
      etag = current.etag;
    }
    let samples = document?.samples ?? [], since = document?.recording_since_ms;
    let before = null;
    if (!document) {
      // A new month carries on from the last one: its last sample decides whether this is
      // a change, and the time recording began is copied forward.
      let earlier = null;
      try { earlier = await loadMonth(store, previousMonth(month), {consistency: 'strong'}); } catch { earlier = null; }
      before = earlier?.samples.at(-1) ?? null;
      since = earlier?.recording_since_ms ?? sample.observed_at_ms;
    }
    const at = samples.findIndex(row => row.observed_at_ms >= sample.observed_at_ms);
    const position = at < 0 ? samples.length : at;
    if (samples[position]?.observed_at_ms === sample.observed_at_ms) return {status: 'already_stored', month};
    if (position > 0) before = samples[position - 1];
    const changed = !before || !samePrice(before, sample);
    if (!changed && Math.floor(before.observed_at_ms / HOUR_MS) === Math.floor(sample.observed_at_ms / HOUR_MS)) return {status: 'unchanged', month};
    if (samples.length >= MAX_MONTH_SAMPLES) return {status: 'month_full', month};
    const row = {...sample, kind: changed ? 'change' : 'heartbeat'};
    const next = {schema_version: 1, chain_id: CHAIN_ID, pool_id: POOL_ID, month, recording_since_ms: Math.min(since, sample.observed_at_ms),
      samples: [...samples.slice(0, position), row, ...samples.slice(position)]};
    const text = JSON.stringify(next);
    if (new TextEncoder().encode(text).byteLength > MAX_MONTH_BYTES) return {status: 'month_full', month};
    const written = await store.set(key, text, etag ? {onlyIfMatch: etag} : {onlyIfNew: true});
    if (written?.modified === true) return {status: 'stored', month, kind: row.kind};
  }
  return {status: 'conflict', month};
}

/** A stored sample as the history function serves it. */
export const servedRecorded = sample => ({time_ms: sample.observed_at_ms, kind: sample.kind, source: 'recorded', slot: sample.slot,
  block_hash: sample.block_hash, signature: null, event: null, price_numerator: sample.price_numerator, price_denominator: sample.price_denominator,
  reserve_a: sample.reserve_a, reserve_b: sample.reserve_b, total_lp_shares: sample.total_lp_shares, fee_bps: sample.fee_bps,
  circulating_raw: sample.circulating_raw, market_cap_quote_raw: sample.market_cap_quote_raw});

/** A seed entry as the history function serves it: a change, priced by the reserves after it. */
export const servedSeed = (entry, feeBps) => ({time_ms: entry.time_ms, kind: 'change', source: 'seed', slot: entry.slot, block_hash: null,
  signature: entry.signature, event: entry.event, price_numerator: entry.reserve_b, price_denominator: entry.reserve_a,
  reserve_a: entry.reserve_a, reserve_b: entry.reserve_b, total_lp_shares: null, fee_bps: feeBps, circulating_raw: null, market_cap_quote_raw: null});

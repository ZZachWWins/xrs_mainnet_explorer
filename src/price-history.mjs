// The XRS price over time, as the explorer recorded it and as the archive replay
// rebuilt it before recording began. The price is the XRS/xUSDC pool's spot price
// (reserve_b / reserve_a, in xUSDC raw units per raw XRS), and it changes only when
// someone swaps or changes the pool's liquidity, so a history is a short list of
// steps: the price of a sample holds until the next one, unless nobody was watching
// in between. Every field the server sends is checked here again; anything wrong
// means no history, never a guess.
import {usdMicrosFromRaw} from './money.mjs';

// The function is asked at its own address, like the rates and history functions.
export const PRICE_HISTORY_PATH = '/.netlify/functions/market-history';
export const PRICE_RANGES = Object.freeze(['7d', '30d', '90d', 'all']);
export const MAX_PRICE_SAMPLES = 2000;
const CHAIN_ID = 'xeris-mainnet-v4', POOL_ID = 'xrs-xusdc-mainnet-v1';
// Only a short answer (in practice 7d or 30d) is kept in storage: the CDN keeps every answer
// for the same minute, and a long one would crowd out what other modules keep there.
const MAX_BYTES = 2 * 1024 * 1024, MAX_STORED_CHARS = 200_000, KEEP_MS = 60_000;
const U64_MAX = 18_446_744_073_709_551_615n;
const DIGITS = /^(0|[1-9][0-9]{0,19})$/, BIG_DIGITS = /^(0|[1-9][0-9]{0,39})$/;
const HASH = /^[a-f0-9]{64}$/, SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
// Nothing on this chain is older than 2026; a time before 2020 or past 2100 is not a time.
const EARLIEST_MS = Date.UTC(2020, 0, 1), LATEST_MS = Date.UTC(2100, 0, 1);
const KINDS = ['change', 'heartbeat'], SOURCES = ['seed', 'recorded'], EVENTS = ['pool_created', 'liquidity_added', 'swap'];
const SAMPLE_KEYS = ['time_ms', 'kind', 'source', 'slot', 'block_hash', 'signature', 'event', 'price_numerator', 'price_denominator',
  'reserve_a', 'reserve_b', 'total_lp_shares', 'fee_bps', 'circulating_raw', 'market_cap_quote_raw', 'gap_before'];
const DOCUMENT_KEYS = ['chain_id', 'pool_id', 'range', 'from_ms', 'to_ms', 'recording_since_ms', 'seeded_through_ms', 'recorded',
  'thinned', 'xrs_decimals', 'quote_decimals', 'samples'];

const time = value => Number.isSafeInteger(value) && value >= EARLIEST_MS && value <= LATEST_MS;
const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const positive = text => typeof text === 'string' && DIGITS.test(text) && text !== '0' && BigInt(text) <= U64_MAX;
const amount = text => typeof text === 'string' && DIGITS.test(text) && BigInt(text) <= U64_MAX;
const nullOr = (value, test) => value === null || test(value);

/** One served sample, checked field by field, as a frozen camel-case record; else an error. */
export function readPriceSample(raw) {
  if (!exactKeys(raw, SAMPLE_KEYS) || !time(raw.time_ms) || !KINDS.includes(raw.kind) || !SOURCES.includes(raw.source) ||
      !Number.isSafeInteger(raw.slot) || raw.slot < 1 ||
      !positive(raw.price_numerator) || !positive(raw.price_denominator) || !positive(raw.reserve_a) || !positive(raw.reserve_b) ||
      // The price is the pool's own ratio: anything else is not this pool's spot price.
      raw.price_numerator !== raw.reserve_b || raw.price_denominator !== raw.reserve_a ||
      !nullOr(raw.total_lp_shares, amount) || !nullOr(raw.fee_bps, fee => Number.isInteger(fee) && fee >= 0 && fee < 10_000) ||
      !nullOr(raw.circulating_raw, text => typeof text === 'string' && BIG_DIGITS.test(text)) ||
      !nullOr(raw.market_cap_quote_raw, text => typeof text === 'string' && BIG_DIGITS.test(text)) ||
      // Only a recorded sample can follow a stretch nobody watched: the seed holds every change up to its end.
      typeof raw.gap_before !== 'boolean' || raw.gap_before && raw.source !== 'recorded' ||
      // A replayed step names the transaction that made it; a recorded one names the block the node answered for.
      (raw.source === 'seed'
        ? raw.kind !== 'change' || typeof raw.signature !== 'string' || !SIGNATURE.test(raw.signature) || !EVENTS.includes(raw.event) || raw.block_hash !== null
        : typeof raw.block_hash !== 'string' || !HASH.test(raw.block_hash) || raw.signature !== null || raw.event !== null))
    throw new Error('Invalid price sample');
  return Object.freeze({timeMs: raw.time_ms, kind: raw.kind, source: raw.source, slot: raw.slot, blockHash: raw.block_hash,
    signature: raw.signature, event: raw.event, numerator: raw.price_numerator, denominator: raw.price_denominator,
    reserveA: raw.reserve_a, reserveB: raw.reserve_b, totalLpShares: raw.total_lp_shares, feeBps: raw.fee_bps,
    circulatingRaw: raw.circulating_raw, marketCapQuoteRaw: raw.market_cap_quote_raw, gapBefore: raw.gap_before});
}

/**
 * A whole served history for one range, checked; else an error. The first sample may
 * be older than fromMs: it is the price already in force when the range begins.
 */
export function readPriceHistory(value, range, now = Date.now()) {
  if (!exactKeys(value, DOCUMENT_KEYS) || value.chain_id !== CHAIN_ID || value.pool_id !== POOL_ID || !PRICE_RANGES.includes(range) ||
      value.range !== range || !time(value.from_ms) || !time(value.to_ms) || value.from_ms > value.to_ms ||
      // The server's clock may run a little ahead of the reader's; a day ahead is not believed.
      !Number.isSafeInteger(now) || value.to_ms > now + 86_400_000 ||
      !nullOr(value.recording_since_ms, time) || !time(value.seeded_through_ms) || !['included', 'unavailable'].includes(value.recorded) ||
      typeof value.thinned !== 'boolean' || value.xrs_decimals !== 9 || value.quote_decimals !== 6 ||
      !Array.isArray(value.samples) || value.samples.length > MAX_PRICE_SAMPLES) throw new Error('Invalid price history');
  const samples = value.samples.map(readPriceSample);
  samples.forEach((sample, index) => {
    const previous = samples[index - 1];
    if (sample.timeMs > value.to_ms || previous && (sample.timeMs < previous.timeMs || sample.slot < previous.slot) ||
        index > 0 && sample.timeMs < value.from_ms) throw new Error('Price samples out of order');
  });
  return Object.freeze({range, fromMs: value.from_ms, toMs: value.to_ms, recordingSinceMs: value.recording_since_ms,
    seededThroughMs: value.seeded_through_ms, recordedIncluded: value.recorded === 'included', thinned: value.thinned, samples: Object.freeze(samples)});
}

/** The index of the last sample at or before timeMs in samples sorted oldest first, or -1. */
function lastAtOrBefore(samples, timeMs) {
  let low = 0, high = samples.length - 1, found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (samples[middle].timeMs <= timeMs) { found = middle; low = middle + 1; } else high = middle - 1;
  }
  return found;
}

const priced = sample => positive(sample?.numerator) && positive(sample?.denominator);
const sameRatio = (a, b) => BigInt(a.numerator) * BigInt(b.denominator) === BigInt(b.numerator) * BigInt(a.denominator);

/**
 * The price in force at timeMs: {numerator, denominator} in xUSDC raw units per raw
 * XRS, from the last sample at or before that time. Null before the first sample, for
 * anything that is not a list of samples and a time, and for a time in a stretch
 * nobody watched (the next sample has gapBefore) when the price differs on either
 * side of it, since the change could have come at any moment in that stretch.
 */
export function priceAt(samples, timeMs) {
  if (!Array.isArray(samples) || !Number.isFinite(timeMs)) return null;
  const index = lastAtOrBefore(samples, timeMs), sample = samples[index], next = samples[index + 1];
  if (!priced(sample)) return null;
  if (next?.gapBefore === true && !(priced(next) && sameRatio(sample, next))) return null;
  return Object.freeze({numerator: sample.numerator, denominator: sample.denominator});
}

/** Millionths of a dollar a raw XRS amount was worth at timeMs, as BigInt (half rounds up); else null. */
export function usdMicrosAt(samples, rawXrs, timeMs) {
  const price = priceAt(samples, timeMs);
  return price ? usdMicrosFromRaw(rawXrs, price) : null;
}

/**
 * load(range) resolves to the checked history for that range, or to null when it
 * cannot be read or does not pass every check. It never rejects. A good answer is
 * reused for a minute, in memory and, when it is short, across page loads through storage.
 */
export function createPriceHistory({fetchImpl = globalThis.fetch, now = Date.now, storage = null, timeoutMs = 8000,
  storageKey = 'xeris:explorer:price-history:v1'} = {}) {
  if (typeof storageKey !== 'string' || !storageKey || storageKey.length > 128) throw new TypeError('Invalid price history storage key');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError('Invalid price history timing');
  const kept = new Map(), inflight = new Map();
  const keyFor = range => storageKey + ':' + range;
  const fresh = entry => { const age = now() - entry.at; return age >= 0 && age < KEEP_MS; };

  function stored(range) {
    try {
      const raw = storage?.getItem?.(keyFor(range));
      if (raw === null || raw === undefined) return null;
      if (typeof raw !== 'string' || raw.length > MAX_STORED_CHARS) throw new Error('Invalid stored price history');
      const entry = JSON.parse(raw);
      if (!exactKeys(entry, ['version', 'at', 'value']) || entry.version !== 1 || !Number.isSafeInteger(entry.at)) throw new Error('Invalid stored price history');
      return {at: entry.at, history: readPriceHistory(entry.value, range, now())};
    } catch {
      try { storage?.removeItem?.(keyFor(range)); } catch { /* storage is optional */ }
      return null;
    }
  }
  // Storage holds at most one copy per range, each small and only while it is fresh: an answer
  // too long to keep removes the older copy, and every write clears other ranges' stale ones.
  function remember(range, value, history) {
    const at = now();
    kept.set(range, {at, history});
    try {
      const text = JSON.stringify({version: 1, at, value});
      if (text.length <= MAX_STORED_CHARS) storage?.setItem?.(keyFor(range), text);
      else storage?.removeItem?.(keyFor(range));
    } catch { /* storage is optional */ }
    for (const other of PRICE_RANGES) {
      if (other === range) continue;
      try {
        const raw = storage?.getItem?.(keyFor(other));
        if (raw === null || raw === undefined) continue;
        const entry = typeof raw === 'string' && raw.length <= MAX_STORED_CHARS ? JSON.parse(raw) : null;
        if (!Number.isSafeInteger(entry?.at) || !fresh(entry)) storage?.removeItem?.(keyFor(other));
      } catch {
        try { storage?.removeItem?.(keyFor(other)); } catch { /* storage is optional */ }
      }
    }
  }
  async function read(range) {
    const controller = new AbortController();
    let timer, reader;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Price history timed out')); }, timeoutMs); });
    deadline.catch(() => {});
    try {
      const response = await Promise.race([fetchImpl(PRICE_HISTORY_PATH + '?range=' + range, {method: 'GET', headers: {accept: 'application/json'},
        credentials: 'omit', redirect: 'error', signal: controller.signal}), deadline]);
      const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (response.status !== 200 || response.redirected || type !== 'application/json' || !response.body ||
          Number(response.headers.get('content-length') || 0) > MAX_BYTES) {
        void response.body?.cancel().catch(() => {});
        throw new Error('Price history refused');
      }
      reader = response.body.getReader();
      const chunks = []; let size = 0;
      while (true) {
        const {done, value} = await Promise.race([reader.read(), deadline]);
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) throw new Error('Price history too large');
        chunks.push(value);
      }
      const bytes = new Uint8Array(size); let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
      const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
      const history = readPriceHistory(value, range, now());
      remember(range, value, history);
      return history;
    } catch {
      void reader?.cancel().catch(() => {});
      return null;
    } finally { clearTimeout(timer); }
  }
  async function load(range) {
    try {
      if (!PRICE_RANGES.includes(range)) return null;
      const memory = kept.get(range);
      if (memory && fresh(memory)) return memory.history;
      const copy = stored(range);
      if (copy && fresh(copy)) { kept.set(range, copy); return copy.history; }
      // Requests for the same range that arrive together share one read.
      if (!inflight.has(range)) inflight.set(range, read(range).finally(() => inflight.delete(range)));
      return await inflight.get(range);
    } catch { return null; }
  }
  return Object.freeze({load});
}

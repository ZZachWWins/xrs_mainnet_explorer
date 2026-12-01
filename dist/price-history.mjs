// The XRS price over time, as the explorer recorded it and as the archive replay
// rebuilt it before recording began. The price is the XRS/xUSDC pool's spot price
// (reserve_b / reserve_a, in xUSDC raw units per raw XRS), and it changes only when
// someone swaps or changes the pool's liquidity, so a history is a short list of
// steps: the price of a sample holds until the next one, unless nobody was watching
// in between. Every field the server sends is checked here again; anything wrong
// means no history, never a guess.
//
// Any other pool's past prices come from the archive: it replays each pool
// from its confirmed instructions and serves the reserves after every event, newest
// first, 500 to a page, with the state of that replay. The one function pages call is
//
//   loadPoolPriceHistory(historyClient, poolId, {live, decimals: {a, b}, base, range, now, createdSlot, maxPages})
//
// (or createPriceHistory({historyClient}).pool(poolId, options), which keeps one read per
// pool for a minute, so changing the range asks nothing again; .day(poolId, {live, base}) gives the
// pool's last 24 hours, poolDay(), from that same read). It resolves to
//   null                          no chart and no sentence: the archive has no token routes
//                                 (tokenRoutesAvailable() false: nothing is asked), is not
//                                 ready, not deployed, answers null or a wrong shape, or
//                                 answers only with a page the site kept;
//   {status: 'checking'}          the archive is still checking this pool's past against the node's own
//                                 figures (a launch pool, stopped_reason 'not_proven'): "Past prices and
//                                 trades for this pool are being checked against the node's figures. They
//                                 are shown here only if they match exactly.";
//   {status: 'not-replayable'}    the archive is ready and knows no replay of this pool (a
//                                 pool made without a contract deploy on the wire, as Testnet's
//                                 graduations are, or one stopped before its first event):
//                                 "Past prices for this pool are not available.". With no replay
//                                 at all this is said only when the archive has already read the
//                                 block the pool was made in: createdSlot (the node's contract
//                                 record's created_slot) is given and the archive's tip is at or
//                                 past it. A pool newer than the archive's tip, or one whose block
//                                 is not known, gives null: its chart may come a minute later;
//   {status: 'ready', value, points, ending, start, priceOf, base, decimals, olderLeftOut, pagesRead}
// where `value` has exactly the keys readPriceHistory() gives (range, fromMs, toMs, …, samples)
// and each sample the keys of readPriceSample() (source 'archive', kind 'change', numerator /
// denominator = the quote side's raw reserve over the base side's), so the existing step chart
// draws it as it draws the XRS price; `points` are that chart's {x, y, sample} points, y being the
// price of one whole base token in whole quote tokens in the pair's own decimals (for drawing
// only: priceOf(sample) gives the exact {n, d} that ratioText() writes). `base` is the pool side
// priced, 'a' (default) or 'b'. `ending` = {complete, throughSlot, reason}: complete only when the
// replay is running, its last reserves equal `live` (the node's reserves now, as poolState()
// gives them, not stale) and, when the archive gives complete_through_slot, that is the answer's
// own tip; then the chart runs to now. Otherwise the chart ends at its last event
// and the page says "Prices up to block N." with N = throughSlot; reason is 'waiting' (an
// instruction's outcome is not known yet), 'check' (a launch pool waiting until the node's own figures
// confirm its newer trades), 'stopped' (a method the replay cannot follow, such as remove_liquidity) or
// 'behind' (running, but not on the live reserves, or no live reserves given). `ending.completeThroughSlot`
// is the archive's complete_through_slot (every trade up to that block is in the history), or null.
// `launch` is {from: 'creation'|'later', fromSlot, checkedThroughSlot, launchId} for a launch pool whose
// history was proven from the node's figures, else null.
// An event without a block time cannot be placed in time: it is left out and the next drawn
// sample carries gapBefore, so the step across that stretch is drawn as unknown.
//
// Bounded: one page of 500 events by default (the token page reads one prices page
// when the chart opens); a page that asks for more on purpose may read up to POOL_PAGES (4 × 500
// = 2,000 events, as many samples as the XRS chart draws), one after the other, whatever the
// pool's age. Events older than those are left out (olderLeftOut: true) and the chart starts at
// the oldest one read. `start` = {complete, fromSlot, fromKind} says whether the range shown begins where
// the pool's own history does: complete is false when the range reaches back past the oldest event read
// and that event is not the pool's creation (older events were left out, or the history starts at its
// earliest exact figures, kind 'first_known'); the page then writes "Prices from block N on." with
// N = fromSlot (the oldest event read), so neither "All" nor the source line claims the pool's
// whole life.
// The XRS / xUSDC pool keeps the seed and the recorder (load(range) below) in every stage.
import {usdMicrosFromRaw} from './money.mjs';
import {priceChange} from './token-value.mjs';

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
// An archive pool event may also be the earliest exact figures of a launch pool proven from after its creation.
const POOL_EVENTS = [...EVENTS, 'first_known'];
// The kinds that can only be a pool's oldest event.
const OLDEST = ['pool_created', 'first_known'];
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

// ---- Any pool, from the archive's replay ----------------------------------------------

export const POOL_PAGES = 4, POOL_PAGES_DEFAULT = 1;
const DAY_MS = 86_400_000, RANGE_MS = Object.freeze({'7d': 7 * DAY_MS, '30d': 30 * DAY_MS, '90d': 90 * DAY_MS, all: null});
const POOL_ID_TEXT = /^[A-Za-z0-9_-]{1,128}$/;
const REPLAY_STATUSES = ['running', 'waiting', 'stopped'];
const SIDE = new Map([['a', 'a'], ['b', 'b'], [0, 'a'], [1, 'b']]);
const count = value => Number.isSafeInteger(value) && value >= 0;
const pow10 = n => 10n ** BigInt(n);

/** A raw amount as BigInt from BigInt, a safe integer or a digit string within u64; else null. */
function rawOf(value) {
  if (typeof value === 'bigint') return value >= 0n && value <= U64_MAX ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  return amount(value) ? BigInt(value) : null;
}

/** One archive pool event, checked, against the event just before it (older), or an error. */
function poolEvent(row, older) {
  const reserveA = row?.reserve_a, reserveB = row?.reserve_b;
  if (row === null || typeof row !== 'object' || Array.isArray(row) || !count(row.slot) || !count(row.position) || !count(row.ix) ||
      !POOL_EVENTS.includes(row.kind) || !positive(reserveA) || !positive(reserveB) ||
      !nullOr(row.signature ?? null, text => typeof text === 'string' && SIGNATURE.test(text)) ||
      !nullOr(row.block_time_ms ?? null, time) || !nullOr(row.total_lp_shares ?? null, text => typeof text === 'string' && BIG_DIGITS.test(text)))
    throw new Error('Invalid pool event');
  const a = BigInt(reserveA), b = BigInt(reserveB);
  // A pool is created once, before anything else happens to it; its earliest exact figures are likewise its oldest event,
  // and they name no transaction.
  if (OLDEST.includes(row.kind) && older !== null) throw new Error('Pool events out of order');
  if (row.kind === 'first_known' && (row.signature ?? null) !== null) throw new Error('Invalid pool event');
  if (older && row.kind === 'swap') {
    const given = SIDE.get(row.side), paid = rawOf(row.amount_in);
    if (!given || paid === null) throw new Error('Invalid pool swap');
    // A confirmed swap of nothing is a step with no change: both reserves stay as they were.
    if (paid === 0n && (a !== older.a || b !== older.b)) throw new Error('Pool swap does not follow');
    // The side paid in grows by exactly what was paid; the other side only gives out.
    const [mine, theirs, mineBefore, theirsBefore] = given === 'a' ? [a, b, older.a, older.b] : [b, a, older.b, older.a];
    if (mine !== mineBefore + paid || theirs > theirsBefore) throw new Error('Pool swap does not follow');
  }
  if (older && row.kind === 'liquidity_added' && (a < older.a || b < older.b)) throw new Error('Pool liquidity does not follow');
  return {slot: row.slot, position: row.position, ix: row.ix, kind: row.kind, a, b, reserveA, reserveB,
    signature: row.signature ?? null, timeMs: row.block_time_ms ?? null, totalLpShares: row.total_lp_shares ?? null};
}
/**
 * The replay's state from an archive answer: {status, throughSlot, stoppedReason, waitingFor, start}; start is
 * {from, fromSlot, checkedThroughSlot, launchId} for a launch pool proven from the node's figures, else null.
 * Undefined when it is not well formed.
 */
function replayOf(value) {
  if (typeof value !== 'object' || !REPLAY_STATUSES.includes(value.status) || !nullOr(value.through_slot ?? null, count)) return undefined;
  const start = value.start ?? null, waitingFor = value.waiting_for ?? null, stoppedReason = value.stopped_reason ?? null;
  if (start !== null && (typeof start !== 'object' || !['creation', 'later'].includes(start.from) || !count(start.from_slot) ||
      !count(start.checked_through_slot) || typeof start.launch_id !== 'string' || !POOL_ID_TEXT.test(start.launch_id))) return undefined;
  if (![null, 'outcome', 'check'].includes(waitingFor) || !nullOr(stoppedReason, text => typeof text === 'string')) return undefined;
  return {status: value.status, throughSlot: value.through_slot ?? null, stoppedReason, waitingFor,
    start: start && Object.freeze({from: start.from, fromSlot: start.from_slot, checkedThroughSlot: start.checked_through_slot, launchId: start.launch_id})};
}
/** The pages a read may take: maxPages within 1..POOL_PAGES, or the default one. */
const poolPages = maxPages => Number.isSafeInteger(maxPages) ? Math.min(POOL_PAGES, Math.max(1, maxPages)) : POOL_PAGES_DEFAULT;
const before = (x, y) => x.slot < y.slot || x.slot === y.slot && (x.position < y.position || x.position === y.position && x.ix < y.ix);

/**
 * Up to maxPages pages of one pool's archive events: {replay, events (oldest first, checked),
 * olderLeftOut, pagesRead, tipSlot (the archive's tip when the first page was read, or null), and from the
 * first page: recent (the last 24 hours, or null), completeThroughSlot, snapshotSlot (the answer's own tip),
 * stale}, or null when the archive does not answer the first page with
 * rows that pass every check. A later page that does not answer, or does not continue the
 * one before it, ends the read: what was read stands, and older events are left out.
 */
export async function readPoolEvents(historyClient, poolId, {maxPages = POOL_PAGES_DEFAULT} = {}) {
  try {
    if (typeof poolId !== 'string' || !POOL_ID_TEXT.test(poolId) || typeof historyClient?.poolPrices !== 'function') return null;
    if (typeof historyClient.tokenRoutesAvailable === 'function' && await historyClient.tokenRoutesAvailable() !== true) return null;
    const pages = poolPages(maxPages);
    const rows = [];
    let replay = null, cursor = null, pagesRead = 0, olderLeftOut = false, tipSlot = null, first = null;
    while (true) {
      const answer = await historyClient.poolPrices(poolId, cursor);
      // A page the site kept (coverage.stale) is not a chart of the pool now: as if the archive had not answered.
      const good = answer && !answer.notReady && answer.coverage?.stale !== true && Array.isArray(answer.data) &&
        (answer.next === null || typeof answer.next === 'string' && answer.next.length > 0);
      if (!good) { if (pagesRead === 0) return null; olderLeftOut = true; break; }
      const page = answer.data;
      // Newest first, and every page older than the one before it.
      const ordered = page.every((row, index) => {
        const newer = index ? page[index - 1] : rows.at(-1);
        return !newer || count(row?.slot) && count(row?.position) && count(row?.ix) && before(row, newer);
      });
      if (!ordered) { if (pagesRead === 0) return null; olderLeftOut = true; break; }
      if (pagesRead === 0) {
        const value = answer.replay ?? null;
        if (value !== null && (typeof value !== 'object' || !REPLAY_STATUSES.includes(value.status) || !nullOr(value.through_slot ?? null, count)))
          return null;
        replay = value === null ? null : replayOf(value);
        if (replay === undefined) return null;
        const tip = answer.coverage?.tip?.slot, snapshot = answer.snapshot_tip?.slot ?? tip;
        tipSlot = count(tip) ? tip : null;
        first = {recent: answer.recent ?? null, completeThroughSlot: count(answer.complete_through_slot) ? answer.complete_through_slot : null,
          snapshotSlot: count(snapshot) ? snapshot : null, stale: answer.coverage?.stale === true};
      }
      rows.push(...page); pagesRead++; cursor = answer.next;
      if (cursor === null) break;
      if (pagesRead >= pages) { olderLeftOut = true; break; }
    }
    rows.reverse();
    const events = [];
    for (const row of rows) events.push(poolEvent(row, events.at(-1) ?? null));
    // The pool's creation, or its earliest exact figures, is the oldest event of its served life: nothing can be older.
    if (cursor !== null && OLDEST.includes(events[0]?.kind)) return null;
    return {replay, events, olderLeftOut, pagesRead, tipSlot, ...first};
  } catch { return null; }
}

/** n / d as a Number with about 17 significant digits, for drawing; never through Infinity. */
function ratioNumber(n, d) {
  if (n === 0n) return 0;
  const shift = d.toString().length - n.toString().length + 20;
  const scaled = shift >= 0 ? n * pow10(shift) / d : n / (d * pow10(-shift));
  return Number(`${scaled}e${-shift}`);
}

/**
 * The chart and its ending from a readPoolEvents() result; see the header. Pure: the same read
 * gives every range. Null when there is nothing to draw and nothing to say.
 */
export function poolPriceHistory(read, {live = null, decimals = null, base = 'a', range = 'all', now = Date.now(), createdSlot = null} = {}) {
  try {
    if (!read || !Array.isArray(read.events) || !Object.hasOwn(RANGE_MS, range) || !['a', 'b'].includes(base) || !Number.isSafeInteger(now)) return null;
    const decimalsA = decimals?.a, decimalsB = decimals?.b;
    if (![decimalsA, decimalsB].every(value => Number.isInteger(value) && value >= 0 && value <= 255)) return null;
    const {replay, events} = read;
    // A replay stopped before its first event, or no replay at all of a pool whose creation the archive
    // has already read: nothing can be drawn, ever. A replay still running or waiting may write its first
    // event later, and a pool made past the archive's tip (or in a block not known) has no replay yet only
    // because the archive has not reached it: nothing is said yet.
    // A launch pool still being checked against the node's own figures: nothing of its past is drawn until it matches.
    if (replay?.status === 'stopped' && replay.stoppedReason === 'not_proven') return Object.freeze({status: 'checking'});
    if (!events.length) {
      const reached = count(createdSlot) && count(read.tipSlot) && read.tipSlot >= createdSlot;
      return replay?.status === 'stopped' || replay === null && reached ? Object.freeze({status: 'not-replayable'}) : null;
    }
    if (!replay) return null;
    const [decimalsBase, decimalsQuote] = base === 'a' ? [decimalsA, decimalsB] : [decimalsB, decimalsA];
    // Price of one whole base token in whole quote tokens: quote_raw × 10^dec_base / (base_raw × 10^dec_quote).
    const priceOf = sample => Object.freeze({n: BigInt(sample.numerator) * pow10(decimalsBase), d: BigInt(sample.denominator) * pow10(decimalsQuote)});
    const samples = [];
    let gap = false;
    for (const event of events) {
      if (event.timeMs === null) { gap = true; continue; }
      const [numerator, denominator] = base === 'a' ? [event.reserveB, event.reserveA] : [event.reserveA, event.reserveB];
      if (samples.length && event.timeMs < samples.at(-1).timeMs) return null;
      samples.push(Object.freeze({timeMs: event.timeMs, kind: 'change', source: 'archive', slot: event.slot, blockHash: null, signature: event.signature,
        event: event.kind, numerator, denominator, reserveA: event.reserveA, reserveB: event.reserveB, totalLpShares: event.totalLpShares, feeBps: null,
        circulatingRaw: null, marketCapQuoteRaw: null, gapBefore: gap && samples.length > 0}));
      gap = false;
    }
    if (!samples.length) return null;
    const last = samples.at(-1), newest = events.at(-1);
    const liveA = rawOf(live?.reserve_a ?? live?.reserveA), liveB = rawOf(live?.reserve_b ?? live?.reserveB);
    const onLive = replay.status === 'running' && live?.stale !== true && liveA !== null && liveB !== null &&
      last.slot === newest.slot && newest.timeMs !== null && newest.a === liveA && newest.b === liveB &&
      // Every trade up to the answer's own tip has been worked out (an answer without the figure: as before).
      (read.completeThroughSlot === null || read.completeThroughSlot === undefined || read.completeThroughSlot === read.snapshotSlot);
    const ending = Object.freeze({complete: onLive, throughSlot: last.slot,
      reason: onLive ? 'live' : replay.status === 'running' ? 'behind' : replay.status === 'waiting' && replay.waitingFor === 'check' ? 'check' : replay.status,
      completeThroughSlot: count(read.completeThroughSlot) ? read.completeThroughSlot : null});
    // The chart runs to now when it ends on the live reserves, else it ends at its last event.
    const toMs = onLive ? Math.max(now, last.timeMs) : last.timeMs;
    const span = RANGE_MS[range];
    let fromMs = samples[0].timeMs, shown = samples, reachesBack = true;
    if (span !== null) {
      fromMs = now - span;
      const index = lastAtOrBefore(samples, fromMs);
      // The price in force when the range begins is known when an event read is at or before it.
      reachesBack = fromMs <= toMs && index < 0;
      shown = fromMs > toMs ? [] : samples.slice(Math.max(0, index));
      if (fromMs > toMs) fromMs = toMs;
    }
    const olderLeftOut = read.olderLeftOut === true;
    // Only a history that starts at the pool's creation reaches back to its beginning.
    const fromCreation = !olderLeftOut && events[0].kind === 'pool_created';
    const start = Object.freeze({complete: !(reachesBack && !fromCreation), fromSlot: samples[0].slot, fromKind: events[0].kind});
    const value = Object.freeze({range, fromMs, toMs, recordingSinceMs: null, seededThroughMs: null, recordedIncluded: false, thinned: false,
      samples: Object.freeze(shown)});
    const points = Object.freeze(shown.map(sample => { const {n, d} = priceOf(sample);
      return Object.freeze({x: Math.max(sample.timeMs, fromMs), y: ratioNumber(n, d), sample}); }));
    return Object.freeze({status: 'ready', value, points, ending, start, priceOf, base, decimals: Object.freeze({a: decimalsA, b: decimalsB}),
      olderLeftOut, pagesRead: read.pagesRead, launch: replay.start ?? null});
  } catch { return null; }
}

/** How far the archive's tip may be from the reader's clock for the last 24 hours to be called that. */
export const DAY_SKEW_MS = 300_000;
/** The most trades the archive counts in a day; one more is "more than" this. */
export const DAY_TRADES_CAP = 10_000;
/**
 * The pool's last 24 hours from a readPoolEvents() result (its first prices page): {trades, change}, each null
 * when it cannot be said. Pure.
 * - trades {count, more, throughSlot}: the archive's count of trades that went through in the 24 hours up to its tip
 *   (more: past DAY_TRADES_CAP, count is then the cap; throughSlot: the block it is counted up to). Said only when the archive counted every call in the window
 *   (no outcome unknown), the answer is not a kept copy, it is as of the answer's own tip, and that tip's block time is
 *   within DAY_SKEW_MS of `now`. A pool that cannot be replayed still gets it: the count comes from kept calls.
 * - change: priceChange() from the reserves just before the window (recent.open) to the node's live reserves now
 *   (`live`, the pool's state as poolState() gives it), seen from the `base` side ('a' or 'b'). Only with trades said,
 *   a replay running and complete up to the window's end, a start price known, and live reserves that are the node's
 *   answer now and above 0. With no trade and no change, only the trades line is said.
 */
export function poolDay(read, {live = null, base = 'a', now = Date.now()} = {}) {
  const nothing = Object.freeze({trades: null, change: null});
  try {
    const recent = read?.recent;
    if (!recent || typeof recent !== 'object' || !['a', 'b'].includes(base) || !Number.isSafeInteger(now)) return nothing;
    if (recent.unknown !== 0 || read.stale === true || !count(recent.through_slot) || recent.through_slot !== read.snapshotSlot ||
        !count(recent.through_ms) || Math.abs(now - recent.through_ms) > DAY_SKEW_MS || !count(recent.swaps)) return nothing;
    const trades = Object.freeze({...(recent.swaps > DAY_TRADES_CAP ? {count: DAY_TRADES_CAP, more: true} : {count: recent.swaps, more: false}),
      throughSlot: recent.through_slot});
    const open = recent.open, liveA = rawOf(live?.reserve_a ?? live?.reserveA), liveB = rawOf(live?.reserve_b ?? live?.reserveB);
    if (read.replay?.status !== 'running' || read.completeThroughSlot !== recent.through_slot || !open || live?.stale === true ||
        !liveA || !liveB) return Object.freeze({trades, change: null});
    const [t0, q0, t1, q1] = base === 'a' ? [open.reserve_a, open.reserve_b, liveA, liveB] : [open.reserve_b, open.reserve_a, liveB, liveA];
    const change = priceChange({q0, t0, q1, t1});
    return Object.freeze({trades, change: change && !(change.direction === 'none' && trades.count === 0 && !trades.more) ? change : null});
  } catch { return nothing; }
}

/** One pool's price chart and its ending from the archive: readPoolEvents() then poolPriceHistory(). Never rejects. */
export async function loadPoolPriceHistory(historyClient, poolId, {maxPages = POOL_PAGES_DEFAULT, ...options} = {}) {
  return poolPriceHistory(await readPoolEvents(historyClient, poolId, {maxPages}), options);
}

/**
 * load(range) resolves to the checked history for that range, or to null when it
 * cannot be read or does not pass every check. It never rejects. A good answer is
 * reused for a minute, in memory and, when it is short, across page loads through storage.
 * With a historyClient, pool(poolId, options) gives loadPoolPriceHistory()'s answer, keeping
 * each pool's archive read for a minute (the last 8 reads) so another range asks nothing again. A read
 * is kept under the pool and the pages it was asked for, so a page asking for more is never handed a
 * shorter read made for another page.
 */
export function createPriceHistory({fetchImpl = globalThis.fetch, now = Date.now, storage = null, timeoutMs = 8000,
  storageKey = 'xeris:explorer:price-history:v1', historyClient = null} = {}) {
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
  const poolReads = new Map(), POOL_KEPT = 8;
  // One pool's read under the pages it was asked for, shared by every caller for a minute.
  function eventsOf(poolId, pages) {
    const key = poolId + '|' + pages;
    let entry = poolReads.get(key);
    if (!entry || !(entry.pending || fresh(entry))) {
      entry = {at: now(), pending: true};
      entry.read = readPoolEvents(historyClient, poolId, {maxPages: pages}).then(read => {
        entry.pending = false; entry.at = now();
        // Only an answer is kept; a pool the archive could not answer is asked again next time.
        if (read === null && poolReads.get(key) === entry) poolReads.delete(key);
        return read;
      });
      poolReads.delete(key); poolReads.set(key, entry);
      while (poolReads.size > POOL_KEPT) poolReads.delete(poolReads.keys().next().value);
    }
    return entry.read;
  }
  async function pool(poolId, {maxPages = POOL_PAGES_DEFAULT, ...options} = {}) {
    try {
      if (!historyClient || typeof poolId !== 'string' || !POOL_ID_TEXT.test(poolId)) return null;
      return poolPriceHistory(await eventsOf(poolId, poolPages(maxPages)), {now: now(), ...options});
    } catch { return null; }
  }
  // The pool's last 24 hours (poolDay) from the same first-page read the one-page chart makes: no read of its own.
  async function day(poolId, options = {}) {
    try {
      if (!historyClient || typeof poolId !== 'string' || !POOL_ID_TEXT.test(poolId)) return null;
      return poolDay(await eventsOf(poolId, POOL_PAGES_DEFAULT), {now: now(), ...options});
    } catch { return null; }
  }
  return Object.freeze({load, pool, day});
}

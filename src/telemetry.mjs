// The network page's live numbers: how fast blocks arrive, who produces them, how
// busy the chain is, and how many transactions each day saw. Everything here is
// read from the same public sources as the rest of the explorer and computed in
// this browser. The node is rate-limited and shared with every other view, so
// reads are few, spaced out, paused while the tab is hidden and slowed after a
// failure. A failed read never removes numbers already shown and never throws.
import {timestampMs} from './chain-time.mjs';

export const RANGES = Object.freeze([100, 300, 1000]);
const MAX_BLOCKS = 1000, PAGE = 100, NEWEST = 20, MAX_PAGE = 10;
const POLL_MS = 5000, STATS_MS = 15_000, VALIDATORS_MS = 60_000, DAILY_MS = 300_000;
// Node reads start at least this far apart, whoever asks.
const GAP_MS = 400;
const BACKOFF_MS = 5000, MAX_BACKOFF_MS = 60_000;
// Twenty newest blocks cover about forty seconds; after a longer pause a full page is read.
const CATCH_UP_AFTER_MS = 40_000;
const SAMPLES = 60, DAYS = 14, DAILY_PAGES = 10, TIME_SLOTS = 200, DAY_MS = 86_400_000;

const ADDRESS = /^[A-Za-z0-9_.:-]{1,128}$/;
const DIGITS = /^(?:0|[1-9]\d{0,39})$/;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const text = value => typeof value === 'string' && ADDRESS.test(value) ? value : null;
const rawAmount = value => typeof value === 'string' && DIGITS.test(value) ? value
  : Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'bigint' && value >= 0n ? String(value) : null;
const list = value => Array.isArray(value) ? value : [];

/** One node block row -> {slot, hash, proposer, txCount, time}; null when it has no usable block number. */
export function telemetryBlock(row) {
  if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.slot) || row.slot < 1) return null;
  const txCount = count(row.tx_count ?? row.transaction_count ?? row.txCount);
  return {slot: row.slot, hash: text(row.hash), proposer: text(row.proposer), txCount,
    time: timestampMs(row.poh_timestamp ?? row.timestamp ?? row.time)};
}

/**
 * Adds one read of the node's block list to the blocks already known, keyed by
 * block number, oldest first, at most `cap` blocks (the newest are kept).
 *
 * The node lists produced blocks only, so a missing block number inside one read
 * is a skipped turn. Between two reads nothing proves that, so each block carries
 * `linked`: true when the block before it in the list is really the previous
 * produced block. Inside one read every block but the oldest is linked. With
 * `joinsAbove` the caller vouches that the read ends right below the next newer
 * known block (an older page of the same list). A read with a row that has no
 * block number cannot be placed, so none of its blocks are linked.
 */
export function mergeBlocks(known, incoming, {cap = MAX_BLOCKS, joinsAbove = false} = {}) {
  try {
    const bySlot = new Map();
    for (const block of list(known)) if (block && Number.isSafeInteger(block.slot) && block.slot > 0) bySlot.set(block.slot, {...block, linked: block.linked === true});
    const rows = list(incoming), batch = new Map();
    let placeable = true;
    for (const row of rows) { const block = telemetryBlock(row); if (!block) { placeable = false; continue; } if (!batch.has(block.slot)) batch.set(block.slot, block); }
    const slots = [...batch.keys()].sort((a, b) => a - b);
    slots.forEach((slot, index) => {
      const before = bySlot.get(slot);
      const linked = (placeable && index > 0) || before?.linked === true;
      bySlot.set(slot, {...batch.get(slot), linked});
    });
    if (joinsAbove && placeable && slots.length) {
      const top = slots.at(-1);
      const above = [...bySlot.keys()].filter(slot => slot > top).sort((a, b) => a - b)[0];
      if (above !== undefined) bySlot.get(above).linked = true;
    }
    const limit = Number.isSafeInteger(cap) && cap > 0 ? Math.min(cap, MAX_BLOCKS) : MAX_BLOCKS;
    const merged = [...bySlot.values()].sort((a, b) => a.slot - b.slot).slice(-limit);
    if (merged.length) merged[0].linked = false;
    return merged.map(block => Object.freeze(block));
  } catch { return list(known); }
}

/** The newest run of blocks in which every block follows the one before it. */
export function newestRun(blocks) {
  const all = list(blocks);
  let start = all.length - 1;
  while (start > 0 && all[start]?.linked === true) start--;
  return all.slice(Math.max(0, start));
}

/**
 * Each block with `seconds` since the previous produced block and `skipped`, how
 * many block numbers were passed over in between (a validator that missed its turn).
 * Both are null when the previous block is not known or a time is missing.
 */
export function blockIntervals(blocks) {
  const all = list(blocks).filter(block => block && Number.isSafeInteger(block.slot));
  return all.map((block, index) => {
    const previous = index > 0 && block.linked === true ? all[index - 1] : null;
    const ordered = previous && previous.slot < block.slot;
    const elapsed = ordered && Number.isFinite(block.time) && Number.isFinite(previous.time) && block.time >= previous.time ? (block.time - previous.time) / 1000 : null;
    return {...block, seconds: elapsed, skipped: ordered ? block.slot - previous.slot - 1 : null};
  });
}

/** Block time in seconds over the given intervals: average, median, last, shortest, longest. */
export function blockTimeSummary(intervals) {
  const values = list(intervals).map(item => item?.seconds).filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (!values.length) return {count: 0, average: null, median: null, last: null, shortest: null, longest: null};
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return {count: values.length, average: values.reduce((sum, value) => sum + value, 0) / values.length,
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    last: values.at(-1), shortest: sorted[0], longest: sorted.at(-1)};
}

/**
 * Transactions per second, measured on block times, not on this browser's clock:
 * over the minute up to the newest block, and over the whole window. When the
 * blocks span less than a minute, the minute figure uses the span there is.
 * Blocks without a time or a transaction count are left out.
 */
export function transactionRate(blocks) {
  const timed = list(blocks).filter(block => block && Number.isFinite(block.time) && count(block.txCount) !== null);
  if (timed.length < 2) return {lastMinute: null, window: null};
  const newest = Math.max(...timed.map(block => block.time)), oldest = Math.min(...timed.map(block => block.time));
  const rate = from => {
    const span = (newest - Math.max(from, oldest)) / 1000;
    if (span <= 0) return null;
    return timed.filter(block => block.time > Math.max(from, oldest)).reduce((sum, block) => sum + block.txCount, 0) / span;
  };
  return {lastMinute: rate(newest - 60_000), window: rate(oldest)};
}

/** Blocks per producer, most first: {total, unknown, producers: [{address, blocks, share}]}. */
export function producerCounts(blocks) {
  const tally = new Map();
  let total = 0, unknown = 0;
  for (const block of list(blocks)) {
    if (!block || !Number.isSafeInteger(block.slot)) continue;
    total++;
    const address = text(block.proposer);
    if (!address) { unknown++; continue; }
    tally.set(address, (tally.get(address) || 0) + 1);
  }
  const producers = [...tally].map(([address, made]) => ({address, blocks: made, share: made / total}))
    .sort((a, b) => b.blocks - a.blocks || (a.address < b.address ? -1 : 1));
  return {total, unknown, producers};
}

/**
 * Registered validators joined with who produced the window's blocks. Stake is kept
 * as exact digits; its share is worked out from the stakes when all are readable,
 * otherwise taken from the node's own percentage.
 */
export function validatorActivity(validators, blocks) {
  const made = producerCounts(blocks), seen = new Set();
  const rows = [];
  for (const entry of list(validators)) {
    const address = text(entry?.address);
    if (!address || seen.has(address)) continue;
    seen.add(address);
    const percentage = typeof entry.stake_percentage === 'number' && Number.isFinite(entry.stake_percentage) && entry.stake_percentage >= 0 && entry.stake_percentage <= 100 ? entry.stake_percentage / 100 : null;
    rows.push({address, stake: rawAmount(entry.stake), percentage, blocksProposed: count(entry.blocks_proposed)});
  }
  let totalStake = null;
  try { if (rows.length && rows.every(row => row.stake !== null)) totalStake = rows.reduce((sum, row) => sum + BigInt(row.stake), 0n); } catch { totalStake = null; }
  const produced = new Map(made.producers.map(item => [item.address, item]));
  const joined = rows.map(row => {
    const share = totalStake ? Number(BigInt(row.stake) * 1_000_000n / totalStake) / 1_000_000 : row.percentage;
    const window = produced.get(row.address);
    return {address: row.address, stake: row.stake, stakeShare: share, blocksProposed: row.blocksProposed,
      windowBlocks: window?.blocks || 0, windowShare: made.total ? (window?.blocks || 0) / made.total : 0, producing: Boolean(window)};
  });
  return {registered: joined.length, producing: joined.filter(row => row.producing).length, list: joined,
    otherProducers: made.producers.filter(item => !seen.has(item.address))};
}

// ---- Days in the reader's time zone --------------------------------------------

const zoneFormats = new Map();
function zoneFormat(timeZone) {
  if (!zoneFormats.has(timeZone)) {
    zoneFormats.set(timeZone, new Intl.DateTimeFormat('en-US', {timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'}));
    if (zoneFormats.size > 8) zoneFormats.delete(zoneFormats.keys().next().value);
  }
  return zoneFormats.get(timeZone);
}
/** A time zone the platform knows, else the reader's own, else UTC. */
export function readerTimeZone(wanted) {
  for (const candidate of [wanted, undefined]) {
    try {
      if (candidate !== undefined && (typeof candidate !== 'string' || candidate.length > 64)) continue;
      const zone = new Intl.DateTimeFormat('en-US', candidate ? {timeZone: candidate} : {}).resolvedOptions().timeZone;
      if (zone) { zoneFormat(zone); return zone; }
    } catch { /* try the next one */ }
  }
  return 'UTC';
}
function localParts(ms, timeZone) {
  const parts = {};
  for (const {type, value} of zoneFormat(timeZone).formatToParts(new Date(ms))) parts[type] = Number(value);
  return parts;
}
const pad = value => String(value).padStart(2, '0');
/** "YYYY-MM-DD" of an instant in a time zone. */
export function dayKey(ms, timeZone) {
  const p = localParts(ms, timeZone);
  return `${String(p.year).padStart(4, '0')}-${pad(p.month)}-${pad(p.day)}`;
}
// Calendar arithmetic on the date itself, so a 23- or 25-hour day never shifts a bucket.
function shiftDay(key, days) { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10); }
/** The first instant of a local day, found from the zone's offset and checked, since some zones skip midnight. */
function dayStart(key, timeZone) {
  const [y, m, d] = key.split('-').map(Number), wall = Date.UTC(y, m - 1, d);
  const offset = ms => { const p = localParts(ms, timeZone); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000; };
  let at = wall - offset(wall);
  at = wall - offset(at);
  const STEP = 15 * 60_000;
  for (let i = 0; i < 16 && dayKey(at, timeZone) < key; i++) at += STEP;
  for (let i = 0; i < 16 && dayKey(at - STEP, timeZone) === key; i++) at -= STEP;
  return at;
}

/**
 * The last `days` local days up to and including today, oldest first, each with
 * how many items fell in it. Days without items are present with zero. Items are
 * {time} in milliseconds; items outside the days or without a time are counted
 * in `outside`.
 */
export function dailyBuckets(items, {now = Date.now(), days = DAYS, timeZone} = {}) {
  const zone = readerTimeZone(timeZone);
  const span = Number.isSafeInteger(days) && days > 0 ? Math.min(days, 366) : DAYS;
  try {
    const today = dayKey(now, zone), buckets = [];
    for (let back = span - 1; back >= 0; back--) {
      const date = shiftDay(today, -back);
      buckets.push({date, start: dayStart(date, zone), end: dayStart(shiftDay(date, 1), zone), count: 0});
    }
    const index = new Map(buckets.map((bucket, at) => [bucket.date, at]));
    let outside = 0;
    for (const item of list(items)) {
      const ms = timestampMs(item?.time), at = ms === null ? undefined : index.get(dayKey(ms, zone));
      if (at === undefined) outside++; else buckets[at].count++;
    }
    return {timeZone: zone, days: buckets, outside};
  } catch { return {timeZone: zone, days: [], outside: list(items).length}; }
}

/**
 * Transactions per local day from what is known, never a guess. `rows` are archive
 * transactions {slot, time|null}; the archive holds every block up to `tip.slot`.
 * Blocks newer than the archive come from the live list `blocks` (one unbroken run).
 * A row with no time takes the day of the known times on both sides of its block
 * when they agree, since block times only move forward. Anything that still could
 * land in a day makes that day `complete: false`, and `unknownTimes` says how many
 * rows have no time.
 */
export function dailyTransactions({rows = [], tip = null, reachedEnd = false, blocks = [], timeOf = () => null, now = Date.now(), days = DAYS, timeZone} = {}) {
  const base = dailyBuckets([], {now, days, timeZone}), zone = base.timeZone, buckets = base.days.map(day => ({...day, complete: true}));
  if (!buckets.length) return {timeZone: zone, days: [], total: 0, unknownTimes: 0, incompleteDays: 0};
  const first = buckets[0].start, last = buckets.at(-1).end, index = new Map(buckets.map((bucket, at) => [bucket.date, at]));
  const lookup = slot => { try { return timestampMs(timeOf(slot)); } catch { return null; } };
  const run = newestRun(list(blocks).filter(block => block && Number.isSafeInteger(block.slot)));
  // Every known slot -> time, from rows, live blocks and the archive tip.
  const anchors = new Map();
  for (const block of run) if (Number.isFinite(block.time)) anchors.set(block.slot, block.time);
  const tipSlot = Number.isSafeInteger(tip?.slot) ? tip.slot : null;
  if (tipSlot !== null) { const at = timestampMs(tip.time) ?? lookup(tipSlot); if (at !== null) anchors.set(tipSlot, at); }
  const timed = list(rows).filter(row => row && Number.isSafeInteger(row.slot)).map(row => ({slot: row.slot, time: timestampMs(row.time) ?? anchors.get(row.slot) ?? lookup(row.slot)}));
  for (const row of timed) if (row.time !== null) anchors.set(row.slot, row.time);
  const points = [...anchors].sort((a, b) => a[0] - b[0]);
  const around = slot => {
    let lo = 0, hi = points.length - 1, below = null, above = null;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (points[mid][0] <= slot) { below = points[mid]; lo = mid + 1; } else { above = points[mid]; hi = mid - 1; } }
    return {below: below?.[1] ?? null, above: above?.[1] ?? null};
  };
  const dayOf = ms => ms < first || ms >= last ? null : index.get(dayKey(ms, zone)) ?? null;
  const unsure = (from, to) => { for (const bucket of buckets) if (bucket.end > from && bucket.start <= to) bucket.complete = false; };
  let unknownTimes = 0;
  const place = (slot, time, amount) => {
    if (time !== null) { const at = dayOf(time); if (at !== null) buckets[at].count += amount; return; }
    const {below, above} = around(slot);
    if (above !== null && above < first) return;                 // older than the days shown
    if (below !== null && above !== null && dayKey(below, zone) === dayKey(above, zone)) { const at = dayOf(below); if (at !== null) buckets[at].count += amount; return; }
    unknownTimes += amount;
    unsure(below ?? first, above ?? last);
  };
  for (const row of timed) if (tipSlot === null || row.slot <= tipSlot) place(row.slot, row.time, 1);
  // The archive's oldest row read is where its coverage ends unless the walk got past the first day.
  if (!reachedEnd) {
    const oldest = timed.reduce((low, row) => !low || row.slot < low.slot ? row : low, null);
    const edge = oldest ? oldest.time ?? around(oldest.slot).above : null;
    unsure(first, edge ?? last);
  }
  // Blocks above the archive tip. The live run covers them only from its oldest block on.
  const newer = run.filter(block => tipSlot === null || block.slot > tipSlot);
  for (const block of newer) {
    if (count(block.txCount) === null) { unsure(block.time ?? first, block.time ?? last); continue; }
    if (block.txCount) place(block.slot, Number.isFinite(block.time) ? block.time : null, block.txCount);
  }
  const reachesTip = tipSlot !== null && run.length > 0 && run[0].slot <= tipSlot + 1;
  if (!reachesTip) {
    const from = tipSlot !== null ? anchors.get(tipSlot) ?? first : first;
    const to = newer.find(block => Number.isFinite(block.time))?.time ?? now;
    unsure(from, to);
  }
  return {timeZone: zone, days: buckets, total: buckets.reduce((sum, bucket) => sum + bucket.count, 0), unknownTimes,
    incompleteDays: buckets.filter(bucket => !bucket.complete).length};
}

// ---- The store -----------------------------------------------------------------

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const key of Object.keys(value)) deepFreeze(value[key]); }
  return value;
}
/** Wait after the n-th failure in a row: 5 s, 10 s, 20 s ... 60 s, or the server's own wait if longer (up to 60 s). */
export function backoffDelay(failures, error) {
  const step = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** Math.max(0, Math.min(10, (Number.isSafeInteger(failures) ? failures : 1) - 1)));
  const asked = Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0 ? Math.min(MAX_BACKOFF_MS, error.retryAfterMs) : 0;
  return Math.max(step, asked);
}

/**
 * @typedef {'loading'|'ready'|'unavailable'} FeedStatus
 *   loading: nothing read yet; ready: last good data is shown; unavailable: no data and the last read failed.
 *
 * @typedef {object} Freshness   Present on every part that is read on its own.
 * @property {FeedStatus} status
 * @property {number|null} updatedAt   This browser's clock (ms) at the last good read; null before one.
 * @property {number|null} staleSince  Clock (ms) of the first failed read since the last good one; null while reads succeed.
 *                                     When set, the numbers shown are those of `updatedAt`.
 * @property {number|null} retryAt     When the next attempt after a failure is due (ms); null when not failing.
 *
 * @typedef {object} TelemetryBlock
 * @property {number} slot             Block number.
 * @property {string|null} hash
 * @property {string|null} proposer    Address of the validator that produced it.
 * @property {number|null} txCount     Transactions in the block.
 * @property {number|null} time        Block time (ms since 1970).
 * @property {number|null} seconds     Block time: seconds since the previous produced block; null for the oldest block shown.
 * @property {number|null} skipped     Block numbers passed over before it (missed turns); 0 normally.
 *
 * @typedef {object} TelemetrySnapshot   Frozen; a new object whenever anything changes.
 * @property {boolean} running         start() was called and stop() was not.
 * @property {boolean} hidden          The tab is hidden, so nothing is read until it is shown again.
 * @property {100|300|1000} range      Blocks the window asks for (setRange).
 * @property {number[]} ranges         The choices: [100, 300, 1000].
 * @property {Freshness & {
 *   window: number,                   Blocks actually in the window (fewer than `range` while older pages load or the node holds fewer).
 *   held: number,                     Blocks in memory (up to 1,000).
 *   loadingOlder: boolean,            Older pages are still being read for this range.
 *   latest: TelemetryBlock|null,      Newest block.
 *   list: TelemetryBlock[]            The window, oldest first: one entry per produced block, for charts.
 * }} blocks
 * @property {{count: number, average: number|null, median: number|null, last: number|null, shortest: number|null, longest: number|null}} blockTime
 *   Seconds between produced blocks over the window. `count` is how many gaps were measured.
 * @property {number} skippedSlots     Missed turns in the window (sum of `skipped`).
 * @property {number} transactionsInWindow
 * @property {{lastMinute: number|null, window: number|null}} transactionsPerSecond   Measured on block times.
 * @property {{lastMs: number|null, averageMs: number|null, samples: {at: number, ms: number}[]}} browserReadTime
 *   How long this browser's own read of the newest blocks took, in ms (network and node together).
 *   `samples` holds up to 60, oldest first, `at` being this browser's clock. Not a property of the chain.
 * @property {{total: number, unknown: number, list: {address: string, blocks: number, share: number}[]}} producers
 *   Blocks per producer in the window, most first; `share` is 0..1 of `total`; `unknown` blocks named no producer.
 * @property {Freshness & {
 *   registered: number, producing: number,   "Producing: N of M" is `producing` of `registered`.
 *   list: {address: string, stake: string|null, stakeShare: number|null, blocksProposed: number|null,
 *          windowBlocks: number, windowShare: number, producing: boolean}[],
 *   otherProducers: {address: string, blocks: number, share: number}[]
 * }} validators
 *   Registered validators in the node's order. `stake` is exact raw units (digits; format with the money
 *   module), `stakeShare` 0..1, `blocksProposed` all time, `windowBlocks`/`windowShare` (0..1) in the window,
 *   `producing` true when it produced a block in the window. `otherProducers` produced blocks but are not registered.
 * @property {Freshness & {latestBlock: number|null, currentSlot: number|null, totalTransactions: number|null,
 *   wallets: number|null, totalStaked: string|null, validatorCount: number|null,
 *   circulatingSupply: string|null, marketCapRaw: string|null, marketCapDecimals: number|null, supplyStale: boolean}} chain
 *   Chain counters. `totalStaked` and `circulatingSupply` are exact raw XRS units as digits. `marketCapRaw` is the
 *   market cap in quote raw units with `marketCapDecimals` decimals (Mainnet only; null elsewhere or when the feed
 *   did not check out). `supplyStale` is true while the supply shown is a kept copy past its expiry.
 * @property {{status: 'loading'|'ready'|'partial'|'unavailable', updatedAt: number|null, staleSince: number|null, retryAt: number|null,
 *   timeZone: string, total: number, unknownTimes: number, incompleteDays: number,
 *   days: {date: string, start: number, end: number, count: number, complete: boolean}[]}} daily
 *   Transactions per day for the last 14 local days, oldest first, today last; `date` is "YYYY-MM-DD" in
 *   `timeZone`, `start`/`end` the day's bounds in ms (a day can be 23 or 25 hours). `count` is never more
 *   than happened; a day with `complete: false` may have more. `partial` means some days are not complete;
 *   `unknownTimes` transactions have no known time yet. `unavailable` on Testnet or when the archive cannot be
 *   read and nothing was read before; `days` is then empty.
 */

/**
 * The network page's store. All reads are made here; the page only subscribes.
 * `api` is an explorer API (recentBlocks, stats, validators); `history` the Mainnet
 * history client, or null; `blockTimes` a createBlockTimes pool for archive rows
 * that carry no time.
 */
export function createTelemetry({api, history = null, blockTimes = null, now = Date.now, monotonic = null,
  setTimeout: later = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout, document: page = globalThis.document,
  timeZone, range: initialRange = 100} = {}) {
  const clock = () => { try { const value = now(); return Number.isFinite(value) ? value : Date.now(); } catch { return Date.now(); } };
  const stopwatch = typeof monotonic === 'function' ? monotonic : typeof globalThis.performance?.now === 'function' && now === Date.now ? () => globalThis.performance.now() : clock;
  const archive = history && typeof history.page === 'function' && history.network !== 'testnet' ? history : null;
  const listeners = new Set();
  const feed = () => ({status: 'loading', updatedAt: null, staleSince: null, retryAt: null, failures: 0});
  let range = RANGES.includes(initialRange) ? initialRange : 100;
  let blocks = [], nodeTotal = null, olderDone = false, samples = [], validators = [], counters = null, archived = null;
  // `older` is internal: a failed older page slows older pages only, the newest blocks stay current.
  let feeds = {blocks: feed(), older: feed(), validators: feed(), chain: feed(), daily: feed()};
  let catchUpNext = false;
  // Pages are counted from the newest block, so they slide as blocks arrive, and a page can
  // come from a slightly older moment than the blocks held. `olderShift` moves the next page
  // up or down from the plain guess; `olderMisses` counts pages in a row that did not fit.
  // After three misses the walk pauses for a poll and tries again; after four such rounds it stops.
  // A page that keeps coming back from an older moment is a kept copy of that one address, so a
  // miss also changes the page size: the same blocks, asked for at another address.
  const OLDER_SIZES = [100, 99, 98, 97];
  let olderShift = 0, olderMisses = 0, olderRounds = 0, olderSize = 0;
  const missedOlder = () => {
    olderMisses++; olderSize = (olderSize + 1) % OLDER_SIZES.length;
    if (olderMisses < 3) { due.older = clock() + GAP_MS; return; }
    olderShift = 0; olderMisses = 0;
    if (++olderRounds >= 4) olderDone = true; else due.older = clock() + POLL_MS;
  };
  let running = false, generation = 0, timer = null, nodeBusy = false, lastNodeStart = -Infinity, dailyBusy = false;
  let cached = null;
  const pauses = new Set();
  // When each task is next due (ms), or null when it has nothing to do.
  const due = {blocks: null, older: null, stats: null, validators: null, daily: null};
  const ORDER = ['blocks', 'older', 'stats', 'validators'];

  const hidden = () => { try { return Boolean(page?.hidden); } catch { return false; } };
  const needsOlder = () => !olderDone && newestRun(blocks).length < range && blocks.length > 0;
  function changed() {
    cached = null;
    const view = snapshot();
    for (const listener of [...listeners]) { try { listener(view); } catch { /* one view cannot stop the others */ } }
  }
  function succeed(name) { feeds[name] = {status: 'ready', updatedAt: clock(), staleSince: null, retryAt: null, failures: 0}; }
  function fail(name, error) {
    const previous = feeds[name], failures = previous.failures + 1, at = clock() + backoffDelay(failures, error);
    feeds[name] = {status: previous.updatedAt === null ? 'unavailable' : previous.status, updatedAt: previous.updatedAt,
      staleSince: previous.staleSince ?? clock(), retryAt: at, failures};
    return at;
  }

  function schedule() {
    if (timer !== null) { try { cancel(timer); } catch { /* already gone */ } timer = null; }
    if (!running || hidden()) return;
    const current = clock();
    let wake = Infinity;
    if (!nodeBusy) {
      const next = ORDER.filter(name => due[name] !== null).sort((a, b) => due[a] - due[b] || ORDER.indexOf(a) - ORDER.indexOf(b))[0];
      if (next) {
        const start = Math.max(due[next], lastNodeStart + GAP_MS);
        if (start <= current) { runNode(next); return schedule(); }
        wake = start;
      }
    }
    if (!dailyBusy && due.daily !== null) {
      if (due.daily <= current) { void runDaily(); } else wake = Math.min(wake, due.daily);
    }
    if (wake !== Infinity) timer = later(() => { timer = null; schedule(); }, Math.max(0, wake - current));
  }

  const TASKS = {blocks: readNewest, older: readOlder, stats: readStats, validators: readValidators};
  function runNode(name) {
    const run = generation;
    nodeBusy = true; lastNodeStart = clock(); due[name] = null;
    Promise.resolve().then(() => TASKS[name]()).catch(() => {}).finally(() => {
      if (run !== generation) return;
      nodeBusy = false;
      changed();
      schedule();
    });
  }
  const fresh = (result, size) => {
    if (!result || typeof result !== 'object' || !Array.isArray(result.blocks) || result.blocks.length > size) throw new Error('Invalid blocks page');
    // A kept copy (the node or proxy could not answer) is not news about the chain.
    if (result.stale === true) throw Object.assign(new Error('Blocks are not current'), {retryAfterMs: 0});
    return result;
  };
  async function readNewest() {
    const run = generation, catchUp = !blocks.length || catchUpNext || feeds.blocks.updatedAt === null || clock() - feeds.blocks.updatedAt > CATCH_UP_AFTER_MS;
    catchUpNext = false;
    const size = catchUp ? PAGE : NEWEST, started = stopwatch();
    let result;
    try { result = fresh(await api.recentBlocks(1, size), size); }
    catch (error) { if (run === generation) due.blocks = fail('blocks', error); return; }
    if (run !== generation) return;
    const took = stopwatch() - started;
    if (Number.isFinite(took) && took >= 0) samples = [...samples, {at: clock(), ms: Math.round(took)}].slice(-SAMPLES);
    if (Number.isSafeInteger(result.total)) nodeTotal = result.total;
    const top = blocks.at(-1)?.slot ?? null, slots = result.blocks.map(telemetryBlock).filter(Boolean).map(block => block.slot);
    // Two reads join only when they share a block; otherwise blocks may be missing in between.
    const overlaps = top === null || !slots.length || Math.min(...slots) <= top;
    // More blocks arrived than twenty: the full first page is read next, through the usual spacing.
    if (!overlaps && size === NEWEST) { succeed('blocks'); catchUpNext = true; due.blocks = clock(); return; }
    // Still no shared block: what lies between is unknown, so only the new run is kept.
    blocks = newestRun(mergeBlocks(blocks, result.blocks));
    if (!overlaps) olderDone = false;
    succeed('blocks');
    due.blocks = clock() + POLL_MS;
    if (needsOlder() && due.older === null) due.older = clock();
  }
  async function readOlder() {
    const run = generation;
    if (!needsOlder()) return;
    const size = OLDER_SIZES[olderSize], held = newestRun(blocks), pageNumber = Math.max(1, Math.floor(held.length / size) + 1 + olderShift);
    if (pageNumber > MAX_PAGE || nodeTotal !== null && (held.length >= nodeTotal || (pageNumber - 1) * size >= nodeTotal)) { olderDone = true; return; }
    let result;
    try { result = fresh(await api.recentBlocks(pageNumber, size), size); }
    catch (error) { if (run === generation) due.older = fail('older', error); return; }
    if (run !== generation) return;
    if (Number.isSafeInteger(result.total)) nodeTotal = result.total;
    const oldest = held[0]?.slot;
    const slots = result.blocks.map(telemetryBlock).filter(Boolean).map(block => block.slot);
    succeed('older');
    if (!slots.length) { olderDone = true; return; }
    // A page joins the run when it shares a block with it, or ends right below it (one missed
    // turn at most in between). One that ends further down is from an older moment (a kept
    // copy of the page) or skipped ahead: what lies between is unknown, so it is not joined,
    // and a newer page is asked for next.
    if (Math.max(...slots) < oldest - 2) { olderShift--; missedOlder(); return; }
    // Nothing older on this page: the run already reaches past it, so the next page down is asked for.
    if (Math.min(...slots) >= oldest) { olderShift++; missedOlder(); return; }
    const merged = newestRun(mergeBlocks(blocks, result.blocks, {joinsAbove: true}));
    if (!merged.length || merged[0].slot >= oldest) { olderDone = true; return; }
    blocks = merged; olderShift = 0; olderMisses = 0; olderRounds = 0;
    due.older = needsOlder() ? clock() + GAP_MS : null;
  }
  async function readStats() {
    const run = generation;
    try {
      const value = await api.stats({optional: true});
      if (run !== generation) return;
      if (!value || typeof value !== 'object') throw new Error('Invalid network statistics');
      // The supply and market cap ride on the same read (Mainnet's stats() adds them), so the page never asks twice.
      const capDecimals = Number.isInteger(value.market_cap_quote_decimals) && value.market_cap_quote_decimals >= 0 && value.market_cap_quote_decimals <= 18 ? value.market_cap_quote_decimals : null;
      const marketCap = capDecimals === null ? null : rawAmount(value.market_cap_quote_raw);
      counters = {latestBlock: count(value.block_height), currentSlot: count(value.current_slot), totalTransactions: count(value.total_transactions),
        wallets: count(value.total_accounts), totalStaked: rawAmount(value.total_staked), validatorCount: count(value.validator_count ?? value.num_validators),
        circulatingSupply: rawAmount(value.circulating_supply), marketCapRaw: marketCap, marketCapDecimals: marketCap === null ? null : capDecimals,
        supplyStale: value.supply_stale === true};
      succeed('chain'); due.stats = clock() + STATS_MS;
    } catch (error) { if (run === generation) due.stats = fail('chain', error); }
  }
  async function readValidators() {
    const run = generation;
    try {
      const value = await api.validators({optional: true});
      if (run !== generation) return;
      if (!Array.isArray(value)) throw new Error('Invalid validators');
      validators = value.slice(0, 1000);
      succeed('validators'); due.validators = clock() + VALIDATORS_MS;
    } catch (error) { if (run === generation) due.validators = fail('validators', error); }
  }

  // A pause that stop() ends at once, so no timer outlives the store.
  function pause(ms) {
    return new Promise(resolve => {
      const entry = {resolve, id: null};
      entry.id = later(() => { pauses.delete(entry); resolve(true); }, ms);
      pauses.add(entry);
    });
  }
  async function walkArchive(active) {
    const cutoff = dailyBuckets([], {now: clock(), timeZone}).days[0]?.start ?? clock() - DAYS * DAY_MS;
    for (let restart = 0; restart < 2; restart++) {
      const rows = [], seen = new Set();
      let cursor = null, tip = null, reachedEnd = false, expired = false;
      for (let index = 0; index < DAILY_PAGES; index++) {
        if (index && !await pause(GAP_MS)) return null;
        if (!active()) return null;
        let response;
        try { response = await archive.page('transactions', cursor); }
        catch (error) {
          if (error?.code === 'NOT_INDEXED' && index === 0) { reachedEnd = true; break; }
          if (error?.code === 'EXPIRED' && restart === 0) { expired = true; break; }
          throw error;
        }
        if (!active()) return null;
        if (index === 0) tip = {slot: response?.snapshot_tip?.slot ?? response?.coverage?.tip?.slot ?? null, time: response?.coverage?.snapshot_tip_timestamp_ms ?? null};
        let older = false;
        for (const row of list(response?.data)) {
          if (!row || typeof row.signature !== 'string' || !Number.isSafeInteger(row.slot) || seen.has(row.signature)) continue;
          seen.add(row.signature);
          const time = timestampMs(row.block_time_ms);
          if (time !== null && time < cutoff) { older = true; break; }
          rows.push({slot: row.slot, time});
        }
        cursor = typeof response?.cursor === 'string' ? response.cursor : null;
        if (older || !cursor) { reachedEnd = true; break; }
      }
      if (!expired) return {rows, tip, reachedEnd};
    }
    return null;
  }
  async function runDaily() {
    const run = generation, active = () => run === generation && running && !hidden();
    dailyBusy = true; due.daily = null;
    try {
      const walked = await walkArchive(active);
      if (!walked) { if (run === generation) due.daily = clock(); return; }
      const liveTimes = new Map(blocks.map(block => [block.slot, block.time]));
      const known = slot => (Number.isFinite(liveTimes.get(slot)) ? liveTimes.get(slot) : null) ?? (() => { try { return blockTimes?.get?.(slot) ?? null; } catch { return null; } })();
      const wanted = [...new Set([...walked.rows.filter(row => row.time === null).map(row => row.slot),
        ...(walked.tip?.slot && timestampMs(walked.tip.time) === null ? [walked.tip.slot] : [])])]
        .filter(slot => known(slot) === null).sort((a, b) => b - a).slice(0, TIME_SLOTS);
      if (wanted.length && typeof blockTimes?.resolve === 'function') { try { await blockTimes.resolve(wanted, {active}); } catch { /* times stay unknown */ } }
      if (run !== generation) return;
      archived = {...walked, timeOf: known};
      succeed('daily'); due.daily = clock() + DAILY_MS;
    } catch (error) {
      if (run !== generation) return;
      if (error?.code === 'DISABLED') { archived = null; feeds.daily = {...feeds.daily, status: 'unavailable'}; due.daily = null; return; }
      due.daily = fail('daily', error);
    } finally {
      if (run === generation) { dailyBusy = false; changed(); schedule(); }
    }
  }

  function build() {
    const run = newestRun(blocks), window = blockIntervals(run).slice(-range);
    if (window.length) window[0] = {...window[0], seconds: null, skipped: null};
    const made = producerCounts(window), joined = validatorActivity(validators, window);
    const reads = samples.map(sample => sample.ms);
    const strip = ({failures, ...rest}) => rest;
    let daily;
    if (!archive) daily = {status: 'unavailable', updatedAt: null, staleSince: null, retryAt: null, timeZone: readerTimeZone(timeZone), total: 0, unknownTimes: 0, incompleteDays: 0, days: []};
    else if (!archived) daily = {...strip(feeds.daily), status: feeds.daily.status === 'unavailable' ? 'unavailable' : 'loading', timeZone: readerTimeZone(timeZone), total: 0, unknownTimes: 0, incompleteDays: 0, days: []};
    else {
      const counted = dailyTransactions({rows: archived.rows, tip: archived.tip, reachedEnd: archived.reachedEnd, blocks: run, timeOf: archived.timeOf, now: clock(), timeZone});
      daily = {...strip(feeds.daily), status: counted.incompleteDays || counted.unknownTimes ? 'partial' : 'ready', ...counted};
    }
    return {
      running, hidden: hidden(), range, ranges: [...RANGES],
      blocks: {...strip(feeds.blocks), window: window.length, held: blocks.length, loadingOlder: needsOlder() && running,
        latest: window.at(-1) || null, list: window},
      blockTime: blockTimeSummary(window),
      skippedSlots: window.reduce((sum, block) => sum + (block.skipped || 0), 0),
      transactionsInWindow: window.reduce((sum, block) => sum + (count(block.txCount) || 0), 0),
      transactionsPerSecond: transactionRate(window),
      browserReadTime: {lastMs: reads.at(-1) ?? null, averageMs: reads.length ? reads.reduce((a, b) => a + b, 0) / reads.length : null, samples},
      producers: {total: made.total, unknown: made.unknown, list: made.producers},
      validators: {...strip(feeds.validators), registered: joined.registered, producing: joined.producing, list: joined.list, otherProducers: joined.otherProducers},
      chain: {...strip(feeds.chain), latestBlock: counters?.latestBlock ?? null, currentSlot: counters?.currentSlot ?? null,
        totalTransactions: counters?.totalTransactions ?? null, wallets: counters?.wallets ?? null, totalStaked: counters?.totalStaked ?? null,
        validatorCount: counters?.validatorCount ?? null, circulatingSupply: counters?.circulatingSupply ?? null,
        marketCapRaw: counters?.marketCapRaw ?? null, marketCapDecimals: counters?.marketCapDecimals ?? null, supplyStale: counters?.supplyStale ?? false},
      daily,
    };
  }
  /** @returns {TelemetrySnapshot} */
  function snapshot() {
    if (!cached) { try { cached = deepFreeze(structuredClone(build())); } catch { cached = deepFreeze({running, hidden: hidden(), range, ranges: [...RANGES], failed: true}); } }
    return cached;
  }
  const onVisibility = () => { cached = null; if (!hidden()) schedule(); else if (timer !== null) { try { cancel(timer); } catch { /* already gone */ } timer = null; } changed(); };

  return Object.freeze({
    start() {
      if (running) return;
      running = true; generation++;
      const current = clock();
      due.blocks = current; due.validators = current; due.stats = current; due.daily = archive ? current : null;
      try { page?.addEventListener?.('visibilitychange', onVisibility); } catch { /* no page events: always visible */ }
      changed(); schedule();
    },
    stop() {
      if (!running) return;
      running = false; generation++; nodeBusy = false; dailyBusy = false;
      for (const name of Object.keys(due)) due[name] = null;
      if (timer !== null) { try { cancel(timer); } catch { /* already gone */ } timer = null; }
      for (const entry of pauses) { try { cancel(entry.id); } catch { /* already gone */ } entry.resolve(false); }
      pauses.clear();
      catchUpNext = false;
      try { page?.removeEventListener?.('visibilitychange', onVisibility); } catch { /* nothing to remove */ }
      changed();
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot,
    /** 100, 300 or 1000 blocks. Older pages are read only as far as the new range needs. */
    setRange(value) {
      if (!RANGES.includes(value)) return false;
      if (value === range) return true;
      range = value; olderDone = false; olderShift = 0; olderMisses = 0; olderRounds = 0;
      if (running && needsOlder() && due.older === null) due.older = clock();
      changed(); schedule();
      return true;
    },
  });
}

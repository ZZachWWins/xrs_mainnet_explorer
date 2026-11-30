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
// The oldest an answer's read time may be and still be believed; the same limit as
// MAX_ANSWER_AGE_MS in explorer-api.mjs, which works the time out from the CDN's Age.
const ANSWER_AGE_LIMIT_MS = 32_000;
const SAMPLES = 60, DAYS = 14, DAILY_PAGES = 10, DAY_MS = 86_400_000;
// The daily chart reads a block's time only to find where one day ends and the next begins: at most
// this many in one pass. A block whose time could not be read is left alone for half an hour.
const DAILY_READS = 40, MISSING_MS = 1_800_000;
// A reader's own clock is often minutes off, so a block time up to a day ahead of it is still believed:
// the gaps between blocks do not depend on this clock at all. No block of this chain is from before 2020.
const FUTURE_MS = DAY_MS, EARLIEST_MS = 1_577_836_800_000;

const ADDRESS = /^[A-Za-z0-9_.:-]{1,128}$/;
const DIGITS = /^(?:0|[1-9]\d{0,39})$/;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const text = value => typeof value === 'string' && ADDRESS.test(value) ? value : null;
const rawAmount = value => typeof value === 'string' && DIGITS.test(value) ? value
  : Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'bigint' && value >= 0n ? String(value) : null;
const list = value => Array.isArray(value) ? value : [];

/**
 * A block time this browser can believe, given its own clock `now`: not from before the chain
 * and not from the future. Null otherwise. Without a clock only the shape is checked.
 */
export function plausibleTime(ms, now) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  if (typeof now !== 'number' || !Number.isFinite(now)) return ms;
  return ms >= EARLIEST_MS && ms <= now + FUTURE_MS ? ms : null;
}

/**
 * One node block row -> {slot, hash, proposer, txCount, time}; null when it has no usable block
 * number. With `now` (this browser's clock) a time that cannot be right is dropped, so one block
 * dated 1970 or next year never stretches a chart or an average.
 */
export function telemetryBlock(row, {now} = {}) {
  if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.slot) || row.slot < 1) return null;
  const txCount = count(row.tx_count ?? row.transaction_count ?? row.txCount);
  return {slot: row.slot, hash: text(row.hash), proposer: text(row.proposer), txCount,
    time: plausibleTime(timestampMs(row.poh_timestamp ?? row.timestamp ?? row.time), now)};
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
 * block number cannot be placed, so none of its blocks are linked. `now` is passed on to
 * telemetryBlock.
 */
export function mergeBlocks(known, incoming, {cap = MAX_BLOCKS, joinsAbove = false, now} = {}) {
  try {
    const bySlot = new Map();
    for (const block of list(known)) if (block && Number.isSafeInteger(block.slot) && block.slot > 0) bySlot.set(block.slot, {...block, linked: block.linked === true});
    const rows = list(incoming), batch = new Map();
    let placeable = true;
    for (const row of rows) { const block = telemetryBlock(row, {now}); if (!block) { placeable = false; continue; } if (!batch.has(block.slot)) batch.set(block.slot, block); }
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
 * Both are null when the previous block is not known or a time is missing. Block times only
 * move forward, so a block whose time is out of line with the others cannot be placed (`placed`
 * is false): nothing is measured to it, and nothing from it to the block after.
 */
export function blockIntervals(blocks) {
  const all = list(blocks).filter(block => block && Number.isSafeInteger(block.slot));
  const placed = forwardRun(all.map(block => block.time));
  return all.map((block, index) => {
    const previous = index > 0 && block.linked === true ? all[index - 1] : null;
    const ordered = previous && previous.slot < block.slot;
    const elapsed = ordered && placed.has(index) && placed.has(index - 1) ? (block.time - previous.time) / 1000 : null;
    return {...block, placed: placed.has(index), seconds: elapsed, skipped: ordered ? block.slot - previous.slot - 1 : null};
  });
}

/**
 * Which of a list of times, in block order, run forward together: the largest set in which no
 * time is earlier than one before it. The few left out are the odd ones, whether one block is
 * dated far ahead of its neighbours or far behind. Of two blocks that only disagree with each
 * other, the earlier one is kept. Returns the set of kept positions.
 */
export function forwardRun(times) {
  const all = list(times), tails = [], tailAt = [], before = new Array(all.length).fill(-1);
  // Read from the newest back, so that a tie is settled in favour of the earlier block.
  for (let index = all.length - 1; index >= 0; index--) {
    if (!Number.isFinite(all[index])) continue;
    const value = -all[index];
    let low = 0, high = tails.length;
    while (low < high) { const middle = (low + high) >> 1; if (tails[middle] <= value) low = middle + 1; else high = middle; }
    tails[low] = value; tailAt[low] = index; before[index] = low > 0 ? tailAt[low - 1] : -1;
  }
  const kept = new Set();
  for (let index = tails.length ? tailAt[tails.length - 1] : -1; index >= 0; index = before[index]) kept.add(index);
  return kept;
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
 * rows have no time. Today is `ongoing`: its count is right so far and still rising.
 * `settled` (a Map of "YYYY-MM-DD" -> count) holds finished days counted in full
 * before; such a day keeps that count and is complete whatever the rows say.
 * `marks` are further known block times ([slot, ms]) to place rows by.
 */
export function dailyTransactions({rows = [], tip = null, reachedEnd = false, blocks = [], timeOf = () => null, now = Date.now(), days = DAYS, timeZone, settled = null, marks = []} = {}) {
  const base = dailyBuckets([], {now, days, timeZone}), zone = base.timeZone, buckets = base.days.map(day => ({...day, complete: true, ongoing: day.end > now}));
  if (!buckets.length) return {timeZone: zone, days: [], total: 0, unknownTimes: 0, incompleteDays: 0};
  const first = buckets[0].start, last = buckets.at(-1).end, index = new Map(buckets.map((bucket, at) => [bucket.date, at]));
  // A time from the future is no time at all.
  const sane = value => { const ms = timestampMs(value); return ms !== null && ms <= now + FUTURE_MS ? ms : null; };
  const lookup = slot => { try { return sane(timeOf(slot)); } catch { return null; } };
  const keptCount = bucket => { try { const kept = bucket.ongoing ? null : settled?.get?.(bucket.date); return Number.isSafeInteger(kept) && kept >= 0 ? kept : null; } catch { return null; } };
  const run = newestRun(list(blocks).filter(block => block && Number.isSafeInteger(block.slot)));
  // Every known slot -> time, from rows, live blocks and the archive tip.
  const anchors = new Map();
  for (const mark of list(marks)) { const at = Array.isArray(mark) && Number.isSafeInteger(mark[0]) ? sane(mark[1]) : null; if (at !== null) anchors.set(mark[0], at); }
  for (const block of run) { const at = sane(block.time); if (at !== null) anchors.set(block.slot, at); }
  const tipSlot = Number.isSafeInteger(tip?.slot) ? tip.slot : null;
  if (tipSlot !== null) { const at = sane(tip.time) ?? lookup(tipSlot); if (at !== null) anchors.set(tipSlot, at); }
  const timed = list(rows).filter(row => row && Number.isSafeInteger(row.slot)).map(row => ({slot: row.slot, time: sane(row.time) ?? anchors.get(row.slot) ?? lookup(row.slot)}));
  for (const row of timed) if (row.time !== null) anchors.set(row.slot, row.time);
  const points = [...anchors].sort((a, b) => a[0] - b[0]);
  const around = slot => {
    let lo = 0, hi = points.length - 1, below = null, above = null;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (points[mid][0] <= slot) { below = points[mid]; lo = mid + 1; } else { above = points[mid]; hi = mid - 1; } }
    return {below: below?.[1] ?? null, above: above?.[1] ?? null};
  };
  const dayOf = ms => ms < first || ms >= last ? null : index.get(dayKey(ms, zone)) ?? null;
  // Marks the days a stretch of time touches as possibly holding more. A day counted in full before stays as it is.
  const unsure = (from, to) => {
    let open = false;
    for (const bucket of buckets) if (bucket.end > from && bucket.start <= to && keptCount(bucket) === null) { bucket.complete = false; open = true; }
    return open;
  };
  let unknownTimes = 0;
  const place = (slot, time, amount) => {
    if (time !== null) { const at = dayOf(time); if (at !== null) buckets[at].count += amount; return; }
    const {below, above} = around(slot);
    if (above !== null && above < first) return;                 // older than the days shown
    if (below !== null && above !== null && dayKey(below, zone) === dayKey(above, zone)) { const at = dayOf(below); if (at !== null) buckets[at].count += amount; return; }
    if (unsure(below ?? first, above ?? last)) unknownTimes += amount;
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
    const at = sane(block.time);
    if (count(block.txCount) === null) { unsure(at ?? first, at ?? last); continue; }
    if (block.txCount) place(block.slot, at, block.txCount);
  }
  const reachesTip = tipSlot !== null && run.length > 0 && run[0].slot <= tipSlot + 1;
  if (!reachesTip) {
    // Without the tip's own time, the latest known time at or below it is where the unknown stretch starts.
    const from = tipSlot !== null ? anchors.get(tipSlot) ?? around(tipSlot).below ?? first : first;
    const to = newer.map(block => sane(block.time)).find(at => at !== null) ?? now;
    unsure(from, to);
  }
  for (const bucket of buckets) { const kept = keptCount(bucket); if (kept !== null) { bucket.count = kept; bucket.complete = true; } }
  return {timeZone: zone, days: buckets, total: buckets.reduce((sum, bucket) => sum + bucket.count, 0), unknownTimes,
    incompleteDays: buckets.filter(bucket => !bucket.complete).length};
}

/**
 * Which block times to read next so every block in `slots` can be given its local day, with
 * as few reads as possible. Block times only move forward, so two blocks on the same day have
 * everything between them on that day too: a time is worth reading only where the day changes.
 * `anchors` are the block times already known ([slot, ms]); `days` the local days, oldest
 * first ({start, end}); everything before the first day is one stretch ("older").
 *
 * Each stretch of unknown blocks between two known times is looked at on its own. Same day at
 * both ends: nothing to read. Different days: one block is read, picked where the day should
 * change if blocks kept an even pace (every third round the middle one instead, so an uneven
 * pace still halves the stretch). No known time on a side: the outermost block on that side.
 * `skip` holds blocks whose time could not be read. Returns [] when nothing more can be learned.
 */
export function nextDayReads(slots, anchors, days, {skip = null, round = 0} = {}) {
  const spans = list(days).filter(day => day && Number.isFinite(day.start) && Number.isFinite(day.end));
  if (!spans.length) return [];
  // -1 for older than every day shown, else the day's position (one past the last for anything later).
  const dayAt = ms => { if (ms < spans[0].start) return -1; let at = 0; while (at < spans.length && ms >= spans[at].end) at++; return at; };
  const known = new Map();
  for (const entry of list(anchors)) if (Array.isArray(entry) && Number.isSafeInteger(entry[0]) && Number.isFinite(entry[1])) known.set(entry[0], entry[1]);
  const points = [...known].sort((a, b) => a[0] - b[0]);
  const wanted = [...new Set(list(slots).filter(slot => Number.isSafeInteger(slot) && slot > 0 && !known.has(slot)))].sort((a, b) => a - b);
  const picks = [];
  let at = 0, cursor = 0;
  while (at < wanted.length) {
    while (cursor < points.length && points[cursor][0] < wanted[at]) cursor++;
    const below = cursor > 0 ? points[cursor - 1] : null, above = cursor < points.length ? points[cursor] : null;
    let end = at;
    while (end < wanted.length && (above === null || wanted[end] < above[0])) end++;
    const open = wanted.slice(at, end).filter(slot => !skip?.has?.(slot));
    at = end;
    if (!open.length) continue;
    if (above === null) { picks.push(open.at(-1)); if (below === null && open.length > 1) picks.push(open[0]); continue; }
    if (dayAt(above[1]) === -1) continue;                         // all of it is older than the days shown
    if (below === null) { picks.push(open[0]); continue; }
    if (below[1] > above[1] || dayAt(below[1]) === dayAt(above[1])) continue;
    if (round % 3 === 2) { picks.push(open[open.length >> 1]); continue; }
    const day = dayAt(below[1]), boundary = day === -1 ? spans[0].start : spans[Math.min(day, spans.length - 1)].end;
    const guess = below[0] + (boundary - below[1]) / (above[1] - below[1]) * (above[0] - below[0]);
    let pick = open[0];
    for (const slot of open) { if (slot <= guess) pick = slot; else break; }
    picks.push(pick);
  }
  return picks;
}

// ---- Finished days, kept between visits ------------------------------------------

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
/**
 * Reads the finished days kept by an earlier visit: Map of "YYYY-MM-DD" -> {count, slot, time}.
 * `slot` and `time` name a block known to lie before that day's end (both null when none was).
 * The whole record is dropped unless every part of it checks out: its version, its time zone,
 * each date (a real day before today, no older than `oldest`), each count, and block numbers and
 * times that are plausible and never run backwards from one day to the next.
 */
export function readDayCounts(storage, key, {timeZone, today, oldest, now = Date.now()} = {}) {
  const none = new Map();
  let raw = null;
  try { raw = storage?.getItem?.(key) ?? null; } catch { return none; }
  if (raw === null) return none;
  try {
    if (typeof raw !== 'string' || raw.length > 8192) throw new Error('size');
    const saved = JSON.parse(raw);
    if (!exactKeys(saved, ['version', 'timeZone', 'days']) || saved.version !== 1 || saved.timeZone !== timeZone || !saved.days || typeof saved.days !== 'object' || Array.isArray(saved.days)) throw new Error('shape');
    const dates = Object.keys(saved.days).sort();
    if (dates.length > 62) throw new Error('size');
    const out = new Map();
    let lastSlot = 0, lastTime = 0;
    for (const date of dates) {
      const entry = saved.days[date];
      if (!DAY_KEY.test(date) || dayKey(Date.parse(date + 'T12:00:00Z'), 'UTC') !== date || !(date < today)) throw new Error('date');
      if (!exactKeys(entry, ['count', 'slot', 'time']) || !Number.isSafeInteger(entry.count) || entry.count < 0 || entry.count > 1e9) throw new Error('count');
      if (entry.slot === null && entry.time === null) { if (date >= oldest) out.set(date, {count: entry.count, slot: null, time: null}); continue; }
      if (!Number.isSafeInteger(entry.slot) || entry.slot < 1 || !Number.isSafeInteger(entry.time) || plausibleTime(entry.time, now) === null) throw new Error('block');
      // The block lies before the end of its day, and neither numbers nor times run backwards.
      if (dayKey(entry.time, timeZone) > date || entry.slot < lastSlot || entry.time < lastTime) throw new Error('order');
      lastSlot = entry.slot; lastTime = entry.time;
      if (date >= oldest) out.set(date, {count: entry.count, slot: entry.slot, time: entry.time});
    }
    return out;
  } catch {
    try { storage?.removeItem?.(key); } catch { /* storage is optional */ }
    return none;
  }
}
/** Saves the finished days. Storage that is full or switched off is not an error. */
export function writeDayCounts(storage, key, timeZone, days) {
  try {
    if (!storage?.setItem) return;
    storage.setItem(key, JSON.stringify({version: 1, timeZone, days: Object.fromEntries([...days].sort((a, b) => a[0] < b[0] ? -1 : 1))}));
  } catch { /* storage is optional */ }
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
 * @property {number|null} updatedAt   This browser's clock (ms) at the last good read; null before one. For
 *                                     the blocks it is when the node was read, which a shared answer puts seconds back.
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
 *   days: {date: string, start: number, end: number, count: number, complete: boolean, ongoing: boolean}[]}} daily
 *   Transactions per day for the last 14 local days, oldest first, today last; `date` is "YYYY-MM-DD" in
 *   `timeZone`, `start`/`end` the day's bounds in ms (a day can be 23 or 25 hours). `count` is never more
 *   than happened; a day with `complete: false` may have more. `ongoing` is true for today, which is not
 *   over yet. `partial` means some days are not complete; `unknownTimes` transactions have no known time yet.
 *   `unavailable` on Testnet or when the archive cannot be read and nothing was read before; `days` is then empty.
 */

/**
 * The network page's store. All reads are made here; the page only subscribes.
 * `api` is an explorer API (recentBlocks, stats, validators); `history` the Mainnet
 * history client, or null; `blockTimes` a createBlockTimes pool for archive rows
 * that carry no time. `storage` (localStorage or null) keeps the count of each finished
 * day between visits, under a key named after `network`.
 */
export function createTelemetry({api, history = null, blockTimes = null, now = Date.now, monotonic = null,
  setTimeout: later = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout, document: page = globalThis.document,
  timeZone, range: initialRange = 100, storage = null, network = 'mainnet'} = {}) {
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
  // Pages are counted from the node's newest block, which moves on while older pages are read.
  // The next page is therefore chosen by how far down the blocks held already reach: it has to
  // start no lower than the block after the oldest one held, so nothing is skipped, and should
  // reach as far past it as it can. A page of 100 would often end just where the held blocks do,
  // so a few slightly smaller sizes are tried as well and the one that gains most is asked for.
  // A page that does not fit after all (a kept copy from an older moment) is not asked for again
  // in this walk. After three misses the walk pauses for a poll; after four such rounds it stops.
  const OLDER_SIZES = Array.from({length: 11}, (_, index) => PAGE - index);
  const olderTried = new Set();
  let olderMisses = 0, olderRounds = 0;
  const olderPage = held => {
    let best = null;
    for (const size of OLDER_SIZES) {
      const number = Math.floor(held / size) + 1;
      if (number > MAX_PAGE || olderTried.has(number + ':' + size)) continue;
      const gain = Math.min(number * size, nodeTotal ?? Infinity) - held;
      if (gain > 0 && (!best || gain > best.gain)) best = {number, size, gain, last: nodeTotal !== null && number * size >= nodeTotal};
    }
    return best;
  };
  const missedOlder = address => {
    olderTried.add(address);
    if (++olderMisses < 3) { due.older = clock() + GAP_MS; return; }
    olderMisses = 0; olderTried.clear();
    if (++olderRounds >= 4) olderDone = true; else due.older = clock() + POLL_MS;
  };
  const resetOlder = () => { olderMisses = 0; olderRounds = 0; olderTried.clear(); };
  // The daily chart: the count of each finished day, kept between visits, and blocks whose time could not be read.
  const zone = readerTimeZone(timeZone);
  const dayStore = 'xeris:explorer:day-counts:v1:' + (typeof network === 'string' && /^[a-z]{1,20}$/.test(network) ? network : 'mainnet');
  const missing = new Map();
  let dayCounts = new Map(), dayCountsRead = false;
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
  // `at` is when the node was read for this answer, which a shared answer puts a few seconds back.
  // A time ahead of this clock, or further behind it than any shared answer is kept, is not believed.
  function succeed(name, at) {
    const current = clock(), updatedAt = Number.isSafeInteger(at) && at <= current && current - at <= ANSWER_AGE_LIMIT_MS ? at : current;
    feeds[name] = {status: 'ready', updatedAt, staleSince: null, retryAt: null, failures: 0};
  }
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
    const top = blocks.at(-1)?.slot ?? null, slots = result.blocks.map(row => telemetryBlock(row)).filter(Boolean).map(block => block.slot);
    // Two reads join only when they share a block; otherwise blocks may be missing in between.
    const overlaps = top === null || !slots.length || Math.min(...slots) <= top;
    // More blocks arrived than twenty: the full first page is read next, through the usual spacing.
    if (!overlaps && size === NEWEST) { succeed('blocks', result.observedAtMs); catchUpNext = true; due.blocks = clock(); return; }
    // Still no shared block: what lies between is unknown, so only the new run is kept.
    blocks = newestRun(mergeBlocks(blocks, result.blocks, {now: clock()}));
    if (!overlaps) { olderDone = false; resetOlder(); }
    succeed('blocks', result.observedAtMs);
    due.blocks = clock() + POLL_MS;
    if (needsOlder() && due.older === null) due.older = clock();
  }
  async function readOlder() {
    const run = generation;
    if (!needsOlder()) return;
    const held = newestRun(blocks), next = olderPage(held.length);
    // Nothing older to ask for, or only a block or two at the very end of what the node keeps: by
    // the time that page answered they would be gone, and the range fills up from new blocks anyway.
    if (!next || nodeTotal !== null && held.length >= nodeTotal || next.last && next.gain < 3) { olderDone = true; return; }
    const {number, size} = next, address = number + ':' + size;
    let result;
    try { result = fresh(await api.recentBlocks(number, size), size); }
    catch (error) { if (run === generation) due.older = fail('older', error); return; }
    if (run !== generation) return;
    if (Number.isSafeInteger(result.total)) nodeTotal = result.total;
    const oldest = held[0]?.slot;
    const slots = result.blocks.map(row => telemetryBlock(row)).filter(Boolean).map(block => block.slot);
    succeed('older');
    if (!slots.length) { olderDone = true; return; }
    // A page joins the run when it shares a block with it, or ends right below it (one missed
    // turn at most in between). One that ends further down is from an older moment (a kept
    // copy of the page): what lies between is unknown, so it is not joined.
    if (Math.max(...slots) < oldest - 2) { missedOlder(address); return; }
    // Nothing older on this page. If it was the last page the node has, there is nothing older at all.
    if (Math.min(...slots) >= oldest) {
      if (result.blocks.length < size || nodeTotal !== null && number * size >= nodeTotal) olderDone = true; else missedOlder(address);
      return;
    }
    const merged = newestRun(mergeBlocks(blocks, result.blocks, {joinsAbove: true, now: clock()}));
    if (!merged.length || merged[0].slot >= oldest) { olderDone = true; return; }
    blocks = merged; resetOlder();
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
  const sane = value => plausibleTime(timestampMs(value), clock());
  // A block time already in hand: from the live blocks held, the shared block-time pool or a day kept from an earlier visit.
  function knownTimes() {
    const live = new Map(), kept = new Map();
    for (const block of newestRun(blocks)) if (Number.isFinite(block.time)) live.set(block.slot, block.time);
    for (const day of dayCounts.values()) if (day.slot !== null) kept.set(day.slot, day.time);
    return slot => live.get(slot) ?? (() => { try { return sane(blockTimes?.get?.(slot)); } catch { return null; } })() ?? kept.get(slot) ?? null;
  }
  // The days shown, and the block below which every transaction belongs to a day already counted in full.
  function dayPlan() {
    const days = dailyBuckets([], {now: clock(), timeZone: zone}).days, today = days.at(-1)?.date ?? dayKey(clock(), zone);
    if (!dayCountsRead) { dayCountsRead = true; dayCounts = readDayCounts(storage, dayStore, {timeZone: zone, today, oldest: days[0]?.date ?? today, now: clock()}); }
    for (const date of [...dayCounts.keys()]) if (!(date < today) || date < (days[0]?.date ?? today)) dayCounts.delete(date);
    const open = days.find(day => !dayCounts.has(day.date));
    let floor = null;
    for (const [date, day] of dayCounts) if (open && date < open.date && day.slot !== null && (!floor || day.slot > floor.slot)) floor = {slot: day.slot, time: day.time};
    return {days, floor};
  }
  async function walkArchive(active, {days, floor}, timeOf) {
    const cutoff = days[0]?.start ?? clock() - DAYS * DAY_MS;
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
          const time = sane(row.block_time_ms);
          // Past the days shown, or down to a day already counted in full: nothing further down is needed.
          if ((time ?? timeOf(row.slot) ?? Infinity) < cutoff || floor && row.slot <= floor.slot) { older = true; break; }
          rows.push({slot: row.slot, time});
        }
        cursor = typeof response?.cursor === 'string' ? response.cursor : null;
        if (older || !cursor) { reachedEnd = true; break; }
      }
      if (!expired) return {rows, tip, reachedEnd};
    }
    return null;
  }
  // Reads the few block times that decide where each day ends (see nextDayReads). False when it was cut short.
  async function settleDays(walked, days, active) {
    const untimed = [...new Set(walked.rows.filter(row => row.time === null).map(row => row.slot))];
    const tipSlot = Number.isSafeInteger(walked.tip?.slot) && walked.tip.slot > 0 ? walked.tip.slot : null;
    // Rows that carry their own time need no block read at all, so the tip is not read for them either.
    const wanted = tipSlot !== null && sane(walked.tip.time) === null && (untimed.length || !walked.rows.length) ? [...untimed, tipSlot] : untimed;
    if (!wanted.length || typeof blockTimes?.resolve !== 'function') return true;
    for (const [slot, at] of missing) if (clock() - at >= MISSING_MS) missing.delete(slot);
    for (let round = 0, budget = DAILY_READS; budget > 0; round++) {
      const timeOf = knownTimes(), anchors = [];
      for (const block of newestRun(blocks)) if (Number.isFinite(block.time)) anchors.push([block.slot, block.time]);
      for (const day of dayCounts.values()) if (day.slot !== null) anchors.push([day.slot, day.time]);
      for (const row of walked.rows) { const at = row.time ?? timeOf(row.slot); if (at !== null) anchors.push([row.slot, at]); }
      if (tipSlot !== null) { const at = sane(walked.tip.time) ?? timeOf(tipSlot); if (at !== null) anchors.push([tipSlot, at]); }
      const picks = nextDayReads(wanted, anchors, days, {skip: missing, round}).slice(0, budget);
      if (!picks.length) return true;
      budget -= picks.length;
      try { await blockTimes.resolve(picks, {active}); } catch { /* times stay unknown */ }
      if (!active()) return false;
      const after = knownTimes();
      for (const slot of picks) if (after(slot) === null) missing.set(slot, clock());
    }
    return true;
  }
  // A finished day whose count is complete, and which a later block has closed, is kept for the next visit.
  function keepFinishedDays(counted, walked, timeOf) {
    const points = new Map();
    for (const block of newestRun(blocks)) if (Number.isFinite(block.time)) points.set(block.slot, block.time);
    for (const row of walked.rows) { const at = row.time ?? timeOf(row.slot); if (at !== null) points.set(row.slot, at); }
    if (Number.isSafeInteger(walked.tip?.slot)) { const at = sane(walked.tip.time) ?? timeOf(walked.tip.slot); if (at !== null) points.set(walked.tip.slot, at); }
    for (const day of dayCounts.values()) if (day.slot !== null) points.set(day.slot, day.time);
    const ordered = [...points].sort((a, b) => a[0] - b[0]);
    let changed = false;
    for (const day of counted.days) {
      if (day.ongoing || !day.complete || dayCounts.has(day.date)) continue;
      // The last known block before the day's end, provided one after it is known too.
      const closing = ordered.findIndex(([, at]) => at >= day.end);
      if (closing < 0) continue;
      const edge = closing > 0 ? ordered[closing - 1] : null;
      dayCounts.set(day.date, {count: day.count, slot: edge ? edge[0] : null, time: edge ? edge[1] : null});
      changed = true;
    }
    if (changed) writeDayCounts(storage, dayStore, zone, dayCounts);
  }
  async function runDaily() {
    const run = generation, active = () => run === generation && running && !hidden();
    dailyBusy = true; due.daily = null;
    try {
      const plan = dayPlan();
      const walked = await walkArchive(active, plan, knownTimes());
      // The newest blocks come with their times. Their first page is on its way when the page opens:
      // it is waited for (two seconds at most), so none of those times is read a second time.
      for (let turn = 0; walked && turn < 5 && feeds.blocks.status === 'loading' && active(); turn++) await pause(GAP_MS);
      if (!walked || !active() || !await settleDays(walked, plan.days, active)) { if (run === generation) due.daily = clock(); return; }
      if (run !== generation) return;
      const timeOf = knownTimes();
      archived = {...walked, timeOf};
      try { keepFinishedDays(counted(), walked, timeOf); } catch { /* the chart does not depend on what is kept */ }
      succeed('daily'); due.daily = clock() + DAILY_MS;
    } catch (error) {
      if (run !== generation) return;
      if (error?.code === 'DISABLED') { archived = null; feeds.daily = {...feeds.daily, status: 'unavailable'}; due.daily = null; return; }
      due.daily = fail('daily', error);
    } finally {
      if (run === generation) { dailyBusy = false; changed(); schedule(); }
    }
  }
  const counted = () => dailyTransactions({rows: archived.rows, tip: archived.tip, reachedEnd: archived.reachedEnd, blocks: newestRun(blocks), timeOf: archived.timeOf,
    now: clock(), timeZone: zone, settled: new Map([...dayCounts].map(([date, day]) => [date, day.count])),
    marks: [...dayCounts.values()].filter(day => day.slot !== null).map(day => [day.slot, day.time])});

  function build() {
    const run = newestRun(blocks), window = blockIntervals(run).slice(-range);
    if (window.length) window[0] = {...window[0], seconds: null, skipped: null};
    const made = producerCounts(window), joined = validatorActivity(validators, window);
    const reads = samples.map(sample => sample.ms);
    const strip = ({failures, ...rest}) => rest;
    let daily;
    if (!archive) daily = {status: 'unavailable', updatedAt: null, staleSince: null, retryAt: null, timeZone: zone, total: 0, unknownTimes: 0, incompleteDays: 0, days: []};
    else if (!archived) daily = {...strip(feeds.daily), status: feeds.daily.status === 'unavailable' ? 'unavailable' : 'loading', timeZone: zone, total: 0, unknownTimes: 0, incompleteDays: 0, days: []};
    else {
      const days = counted();
      daily = {...strip(feeds.daily), status: days.incompleteDays || days.unknownTimes ? 'partial' : 'ready', ...days};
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
      range = value; olderDone = false; resetOlder();
      if (running && needsOlder() && due.older === null) due.older = clock();
      changed(); schedule();
      return true;
    },
  });
}

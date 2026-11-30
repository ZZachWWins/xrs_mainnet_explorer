// The numbers behind a wallet's charts. Everything here is worked out from the
// wallet's own transaction rows, its block times and its current balance, and
// nothing is guessed: a row with no time yet is counted as such and left out of
// every dated figure, and money is added exactly, as whole raw units.
// Pure functions only: no reads, no timers, no page. Nothing here throws.
import {direction as rowDirection} from './activity.mjs';

const XRS_DECIMALS = 9;
const RAW_PER_XRS = 10n ** BigInt(XRS_DECIMALS);
const DAY_MS = 86_400_000;
// A raw amount is a plain whole number. Forty digits is far beyond any real supply,
// and keeps a hostile row from making the sums slow.
const RAW = /^(?:0|[1-9]\d{0,39})$/;
const SIGNED_RAW = /^-?(?:0|[1-9]\d{0,79})$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
// The node charges a small fee per sent transaction that the record does not hold.
// Up to this much missing per sent transaction is still explained by fees.
const FEE_ALLOWANCE_RAW = 10_000_000n;   // 0.01 XRS
const FAILED = new Set(['failed', 'error', 'rejected', 'reverted', 'dropped', 'expired']);
// A row counts as XRS moved once it is in a block and did not fail. The archive holds only
// transactions that are in a block, and marks some 'unknown' when the node gave no outcome
// for them: those did move their XRS (a wallet's balance only adds up with them counted).
// What is kept out of every figure, and counted apart, is a transaction still waiting for a block.
const WAITING = new Set(['pending', 'queued', 'processing', 'submitted']);
// Staking and wrapping change the spendable balance, but nobody is paid: the other
// side is a validator or a program, so these never rank as someone the wallet pays or is paid by.
const NOT_A_PAYMENT = new Set(['stake', 'unstake', 'wrap_xrs', 'unwrap_xrs']);
const DIRECTIONS = new Set(['in', 'out', 'self']);
const CALENDAR_WEEKS = 26, TOP_PARTIES = 5, MAX_RANGE_DAYS = 3660;
const MS_LIMIT = 8_640_000_000_000_000;

/** The ranges the page offers, in days; 'all' is the whole history. */
export const INSIGHT_RANGES = Object.freeze([7, 30, 90, 'all']);

// ---- calendar days in a time zone -------------------------------------------------

const formatters = new Map();
function zoneFormat(timeZone) {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
    if (formatters.size >= 20) formatters.clear();
    formatters.set(timeZone, format);
  }
  return format;
}
/** The zone asked for when Intl knows it, else the reader's own, else UTC. */
function usableZone(timeZone) {
  for (const zone of [timeZone, readerZone(), 'UTC']) {
    if (typeof zone !== 'string' || !zone || zone.length > 64) continue;
    try { zoneFormat(zone); return zone; } catch { /* try the next one */ }
  }
  return 'UTC';
}
function readerZone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return 'UTC'; } }

function wallClock(ms, timeZone) {
  const parts = {};
  for (const part of zoneFormat(timeZone).formatToParts(new Date(ms))) parts[part.type] = part.value;
  return {year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second)};
}
const pad = (value, size = 2) => String(value).padStart(size, '0');
/** 'YYYY-MM-DD' of an instant on the wall calendar of the zone. */
function dayOf(ms, timeZone) {
  const clock = wallClock(ms, timeZone);
  return `${pad(clock.year, 4)}-${pad(clock.month)}-${pad(clock.day)}`;
}
// How far the zone's wall clock is ahead of UTC at this instant.
function offsetAt(ms, timeZone) {
  const whole = ms - (((ms % 1000) + 1000) % 1000), clock = wallClock(whole, timeZone);
  return Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second) - whole;
}
function dayParts(day) {
  const match = DAY.exec(day);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}
function addDays(day, count) {
  const [year, month, date] = dayParts(day);
  const value = new Date(Date.UTC(year, month - 1, date + count));
  return `${pad(value.getUTCFullYear(), 4)}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
}
function daysBetween(first, last) {
  const [a, b] = [dayParts(first), dayParts(last)];
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / DAY_MS);
}
/** 0 = Sunday … 6 = Saturday; a calendar fact, the same in every zone. */
function weekday(day) {
  const [year, month, date] = dayParts(day);
  return new Date(Date.UTC(year, month - 1, date)).getUTCDay();
}
/**
 * The first instant of a local day. Usually local midnight; where the clocks jump
 * over midnight (some zones change at 00:00) it is the first moment that exists.
 */
function dayStart(day, timeZone) {
  const [year, month, date] = dayParts(day), guess = Date.UTC(year, month - 1, date);
  let at = guess - offsetAt(guess, timeZone);
  at = guess - offsetAt(at, timeZone);
  if (dayOf(at, timeZone) === day && dayOf(at - 1, timeZone) < day) return at;
  // Midnight does not exist that day: search for the first instant of the day.
  let low = guess - 18 * 3_600_000, high = guess + 18 * 3_600_000;
  while (high - low > 1) { const middle = Math.floor((low + high) / 2); if (dayOf(middle, timeZone) >= day) high = middle; else low = middle; }
  return high;
}

// ---- reading the rows defensively -------------------------------------------------

const clockValue = now => {
  try { const value = typeof now === 'function' ? now() : now; return Number.isFinite(value) ? value : Date.now(); } catch { return Date.now(); }
};
const msValue = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MS_LIMIT ? Math.floor(value) : null;
function timeLookup(times) {
  if (typeof times === 'function') return slot => { try { return msValue(times(slot)); } catch { return null; } };
  if (times && typeof times.get === 'function') return slot => { try { return msValue(times.get(slot)); } catch { return null; } };
  return () => null;
}
const failed = row => typeof row.status === 'string' && FAILED.has(row.status.toLowerCase());
const unsettled = row => typeof row.status === 'string' && WAITING.has(row.status.toLowerCase());
const text = value => typeof value === 'string' && value ? value : null;
// One total key, so the order inside a block is the same in every engine: received, then sent, then the rest.
const moveRank = row => row.change === null ? 2 : row.change > 0n ? 0 : 1;

/** in / out / self / null for the wallet. Both sides equal to the wallet is always a transfer to itself. */
function directionOf(row, wallet) {
  if (wallet && row.from === wallet && row.to === wallet) return 'self';
  if (DIRECTIONS.has(row.direction)) return row.direction;
  if (!wallet) return null;
  try { return rowDirection(row, wallet); } catch { return null; }
}
/**
 * The XRS this row moved into (+) or out of (−) the wallet, as a BigInt, or null when
 * it moved none: not native XRS, failed, to itself, or with no readable amount.
 */
function xrsChange(row, way) {
  if (row.native !== true || failed(row) || unsettled(row) || (way !== 'in' && way !== 'out')) return null;
  if (typeof row.amountRaw !== 'string' || !RAW.test(row.amountRaw)) return null;
  const amount = BigInt(row.amountRaw);
  return way === 'in' ? amount : -amount;
}

function readRows(rows, wallet, timeFor) {
  const seen = new Set(), out = [];
  let index = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object' || typeof row.signature !== 'string' || !row.signature || seen.has(row.signature)) continue;
    seen.add(row.signature);
    const slot = Number.isSafeInteger(row.slot) && row.slot >= 0 ? row.slot : null;
    // A time the archive put on the row wins; otherwise the block's time, when known.
    const time = msValue(row.timestamp) ?? (slot !== null ? timeFor(slot) : null);
    const way = directionOf(row, wallet), change = xrsChange(row, way);
    // Whoever signs pays the fee, so a transfer to itself costs a fee too.
    const signed = way === 'out' || way === 'self' || (Boolean(wallet) && row.signer === wallet);
    // An unsettled row that names a native XRS amount may yet have moved it.
    const pending = unsettled(row) && row.native === true && (way === 'in' || way === 'out')
      && typeof row.amountRaw === 'string' && RAW.test(row.amountRaw) && row.amountRaw !== '0';
    out.push({signature: row.signature, slot, time, way, change, signed, failed: failed(row), unsettled: unsettled(row), pending,
      payment: change !== null && !NOT_A_PAYMENT.has(row.kind), from: text(row.from), to: text(row.to), index: index++});
  }
  return out;
}

// ---- exact money helpers ----------------------------------------------------------

const rawText = value => value.toString();
function share(part, whole) {
  if (whole <= 0n) return 0;
  return Number((part * 1_000_000n) / whole) / 1_000_000;
}

/**
 * A raw XRS amount (integer string, BigInt or safe integer; may be negative) as a
 * Number of XRS, for placing a mark on a chart only. Huge amounts keep their size
 * (the whole part and the fraction are converted apart). Anything unreadable is null.
 */
export function xrsNumber(raw) {
  try {
    let value;
    if (typeof raw === 'bigint') value = raw;
    else if (typeof raw === 'string' && SIGNED_RAW.test(raw)) value = BigInt(raw);
    else if (Number.isSafeInteger(raw)) value = BigInt(raw);
    else return null;
    const negative = value < 0n, size = negative ? -value : value;
    const result = Number(size / RAW_PER_XRS) + Number(size % RAW_PER_XRS) / Number(RAW_PER_XRS);
    return Number.isFinite(result) ? (negative ? -result : result) : (negative ? -Number.MAX_VALUE : Number.MAX_VALUE);
  } catch { return null; }
}

/**
 * The smallest round number at or above `value` (a Number of XRS) for the top of an
 * axis: 1, 2, 2.5 or 5 times a power of ten, so its quarters and halves read cleanly.
 * Zero, negative or unreadable input gives 1. Never below one raw unit (0.000000001).
 */
export function niceXrsMax(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 1;
  if (value >= Number.MAX_VALUE / 10) return Number.MAX_VALUE;
  const target = Math.max(value, 1e-9), power = 10 ** Math.floor(Math.log10(target));
  for (const step of [1, 2, 2.5, 5, 10]) {
    // Rounded to cut floating noise (0.30000000000000004); still at or above the value.
    const candidate = Number((step * power).toPrecision(12));
    if (candidate >= target * (1 - 1e-12)) return candidate;
  }
  return Number((10 * power).toPrecision(12));
}

/** The first day of the week for a locale, 1 = Monday … 7 = Sunday; Monday when unknown. */
export function firstDayOfWeek(locale) {
  try {
    const info = new Intl.Locale(locale);
    const week = typeof info.getWeekInfo === 'function' ? info.getWeekInfo() : info.weekInfo;
    return Number.isInteger(week?.firstDay) && week.firstDay >= 1 && week.firstDay <= 7 ? week.firstDay : 1;
  } catch { return 1; }
}

// ---- the parts of the result ------------------------------------------------------

function freezeAll(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) freezeAll(item);
  }
  return value;
}

function runsOf(days, today) {
  let longest = null, run = null;
  for (const day of days) {
    run = run && addDays(run.last, 1) === day ? {first: run.first, last: day, days: run.days + 1} : {first: day, last: day, days: 1};
    if (!longest || run.days > longest.days) longest = run;
  }
  // Today is not over, so a run that reached yesterday is still going.
  const current = run && (run.last === today || addDays(run.last, 1) === today) ? run : null;
  return {longest: longest || {first: null, last: null, days: 0}, current: current || {first: null, last: null, days: 0}};
}

function partiesOf(moves, side) {
  const byParty = new Map();
  let total = 0n, transfers = 0;
  for (const move of moves) {
    const amount = move.change < 0n ? -move.change : move.change, party = move[side];
    total += amount; transfers++;
    const key = party || '';
    const entry = byParty.get(key) || {address: party, total: 0n, transfers: 0};
    entry.total += amount; entry.transfers++;
    byParty.set(key, entry);
  }
  // Rows that name nobody are never ranked as a party of their own.
  const unnamed = byParty.get('');
  byParty.delete('');
  const ranked = [...byParty.values()].sort((a, b) => (a.total < b.total ? 1 : a.total > b.total ? -1 : 0)
    || b.transfers - a.transfers || (a.address < b.address ? -1 : 1));
  const top = ranked.slice(0, TOP_PARTIES), rest = ranked.slice(TOP_PARTIES);
  const entry = ({address, total: sum, transfers: count}) => ({address, totalRaw: rawText(sum), transfers: count, share: share(sum, total), others: false});
  const parties = top.map(entry);
  if (rest.length || unnamed) {
    let sum = unnamed ? unnamed.total : 0n, count = unnamed ? unnamed.transfers : 0;
    for (const item of rest) { sum += item.total; count += item.transfers; }
    parties.push({address: null, totalRaw: rawText(sum), transfers: count, share: share(sum, total), others: true, parties: rest.length});
  }
  return {totalRaw: rawText(total), transfers, parties};
}

function readRange(range) {
  if (range === 'all') return 'all';
  const days = typeof range === 'string' && /^\d{1,4}$/.test(range) ? Number(range) : range;
  return Number.isInteger(days) && days >= 1 && days <= MAX_RANGE_DAYS ? days : 30;
}

/**
 * Everything a wallet's charts show, worked out from its transaction rows.
 *
 * @param {object} input
 * @param {object[]} input.rows  Activity rows (src/activity.mjs), any order; a signature seen twice counts once (the first copy is kept).
 * @param {Map<number,number>|((slot:number)=>number|null)} [input.times]  Block time in ms by slot; null or missing while not known.
 *   A row's own `timestamp` (set when the archive holds the block time) is used first.
 * @param {string} [input.wallet]  The wallet's address; directions are worked out against it when a row has none.
 * @param {string|null} [input.balanceRaw]  The wallet's current balance from the live node, raw XRS as an integer string.
 * @param {boolean} [input.earnsRewards=false]  True for a validator: rewards arrive without transactions, so the balance walk cannot be trusted.
 * @param {number|(()=>number)} [input.now]  The current time in ms (or a clock). Default Date.now.
 * @param {string} [input.timeZone]  IANA zone whose calendar days are used. Default: the reader's; an unknown zone falls back to it, then UTC.
 * @param {7|30|90|'all'|number} [input.range=30]  Days ending today (1 to 3660), or 'all' for the first dated transaction's day
 *   to today (at most 3660 days). Unreadable values mean 30.
 * @param {number} [input.weekStart=1]  First day of a calendar week, 1 = Monday … 7 = Sunday (0 is also Sunday). See firstDayOfWeek(locale).
 *
 * Amounts named `…Raw` are exact raw XRS (9 decimals) as integer strings; `netRaw`,
 * `changeRaw` and `openingRaw` may start with "-". Use xrsNumber() only to place a mark.
 * A day is 'YYYY-MM-DD' on the zone's calendar; `start` is the ms of its first instant
 * (local midnight, or the first instant that exists where clocks skip midnight), and
 * `end` the start of the next day, so a day across a clock change is 23 or 25 hours.
 * "Moved XRS" means: a native XRS amount, on a row that is in a block and did not fail (a row
 * still waiting for a block, status pending or queued, has moved nothing yet), in or out of the wallet. A transfer to itself moves
 * nothing; token amounts are not XRS. Staking, unstaking, wrapping and unwrapping move
 * XRS in totals, daily and the balance, but are never ranked in counterparties.
 *
 * @returns {Readonly<{
 *   timeZone: string,                 the zone actually used
 *   now: number,
 *   range: {key: 7|30|90|'all'|number, first: string, last: string, days: number, start: number, end: number},
 *                                     first..last local days inclusive (last is today); start..end in ms ('end' is now)
 *   counts: {transactions: number, received: number, sent: number, self: number, other: number, failed: number, unsettled: number,
 *            xrsMoves: number, undated: number, undatedXrsMoves: number, total: number},
 *                                     dated transactions in the range; received/sent/self/other split them by direction
 *                                     ('other' = the wallet only took part); failed ones are counted here too.
 *                                     unsettled = rows still waiting for a block (status pending, queued, …);
 *                                     they are counted as transactions but move no XRS in any figure.
 *                                     undated = rows of the whole history with no time yet, left out of every dated part.
 *                                     total = every distinct row given, dated or not.
 *   totals: {inRaw: string, outRaw: string, netRaw: string},   XRS moved in the range
 *   activity: {firstTime: number|null, latestTime: number|null, firstDay: string|null, latestDay: string|null,
 *              activeForDays: number, ageDays: number, activeDays: number,
 *              longestRun: {days: number, first: string|null, last: string|null},
 *              currentRun: {days: number, first: string|null, last: string|null}},
 *                                     whole dated history. activeForDays = local days from the first to the latest
 *                                     transaction, both counted (one transaction: 1). ageDays = whole 24-hour days since
 *                                     the first transaction. activeDays = distinct local days with a transaction.
 *                                     A run is consecutive active days; the current run ends today or yesterday
 *                                     (today is not over yet), else it is 0 days.
 *   daily: Array<{day: string, start: number, end: number, count: number, inRaw: string, outRaw: string, netRaw: string}>,
 *                                     one entry per day of the range, oldest first, empty days included
 *   balance: {status: 'ready'|'unexplained'|'unavailable', reason: null|'no-balance'|'rewards'|'undated'|'unsettled'|'unexplained-opening',
 *             currentRaw: string|null, openingRaw: string|null, heldAtZero: boolean, sentTransactions: number,
 *             allowanceRaw: string, points: Array<{time: number, balanceRaw: string, changeRaw: string, signature: string|null}>},
 *                                     The balance after each dated XRS movement, worked backwards from the current
 *                                     balance, so the latest point is the true balance. openingRaw is what the walk
 *                                     leaves before the first movement, exactly (the record holds no fees, so it can be
 *                                     a little negative). allowanceRaw = 0.01 XRS per sent transaction (sentTransactions
 *                                     counts every row the wallet sent or signed, to itself too).
 *                                     'ready': openingRaw >= 0, or negative by no more than allowanceRaw; then
 *                                       heldAtZero is true and no point goes below zero.
 *                                     'unexplained': earnsRewards (reason 'rewards'), a row that moved XRS has no time yet
 *                                       ('undated'), a row still waiting for a block names an XRS amount ('unsettled'),
 *                                       or the opening is further below zero ('unexplained-opening'). Points
 *                                       are given unchanged; they are not a trustworthy balance history.
 *                                     'unavailable': no readable current balance; openingRaw null, no points.
 *                                     points: oldest first, within the range. The first point is at range.start with
 *                                     changeRaw '0' and signature null, holding the balance at that moment. Within one
 *                                     block, money received is placed before money sent. A block time ahead of
 *                                     `now` is placed at `now`, so the last point is always currentRaw.
 *   counterparties: {received: Parties, sent: Parties},
 *                                     Parties = {totalRaw: string, transfers: number, parties: Array<{address: string|null,
 *                                     totalRaw: string, transfers: number, share: number, others: boolean, parties?: number}>}.
 *                                     XRS moved in the range by sender (received) or recipient (sent), largest first, at
 *                                     most 5, then one entry with others: true and address null holding everyone else
 *                                     (`parties` = how many) and rows that name no one. share is 0..1 of the side's total.
 *   calendar: {weekStart: number, first: string, last: string, max: number,
 *              weeks: Array<Array<{day: string, count: number, inRange: boolean}>>},
 *                                     whole weeks of 7 days, oldest first, covering the range's latest 26 weeks at most
 *                                     (older days of a longer range are not shown). Days added only to complete a week
 *                                     have inRange false and count 0. max = the largest count of a shown day.
 * }>}
 * The result and everything in it is frozen.
 */
export function walletInsights({rows = [], times = null, wallet = null, balanceRaw = null, earnsRewards = false, now = Date.now,
  timeZone, range = 30, weekStart = 1, coveredFrom = null} = {}) {
  const zone = usableZone(timeZone), clock = clockValue(now), today = dayOf(clock, zone);
  const owner = typeof wallet === 'string' && wallet ? wallet : null;
  const all = readRows(rows, owner, timeLookup(times));
  // A block cannot be later than now, so a time ahead of the clock means the reader's clock
  // runs behind the chain: such a row is placed at now, and the latest balance point stays the true balance.
  for (const row of all) if (row.time !== null) { if (row.time > clock) row.time = clock; row.day = dayOf(row.time, zone); }
  const dated = all.filter(row => row.time !== null)
    // Oldest first; inside one block, money received before money sent, then a fixed order.
    .sort((a, b) => a.time - b.time || (a.slot ?? 0) - (b.slot ?? 0)
      || moveRank(a) - moveRank(b) || (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0));
  const undated = all.filter(row => row.time === null);

  // The range: whole local days ending today.
  const key = readRange(range);
  const last = today;
  // 'all' starts on the first dated transaction's day, at most ten years back.
  const oldest = addDays(today, -(MAX_RANGE_DAYS - 1));
  let first = key === 'all' ? (dated.length && dated[0].day < today ? (dated[0].day < oldest ? oldest : dated[0].day) : today) : addDays(today, -(key - 1));
  // Rows cut to the newest part of a history (`coveredFrom`, the time of the oldest one read) say nothing about
  // the days before them. The range starts on that oldest row's day, so no chart shows an empty day or a flat
  // balance for a time nobody looked at. That first day holds only the rows that were read.
  const cover = msValue(coveredFrom);
  if (cover !== null) { const covered = dayOf(Math.min(cover, clock), zone); if (covered > first) first = covered; }
  const rangeStart = dayStart(first, zone);
  const inRange = row => row.time !== null && row.day >= first && row.day <= last;
  const ranged = dated.filter(inRange);

  // Daily buckets.
  const dayCount = daysBetween(first, last) + 1, byDay = new Map();
  const daily = [];
  let day = first, start = rangeStart;
  for (let i = 0; i < dayCount; i++) {
    const next = addDays(day, 1), end = dayStart(next, zone);
    const bucket = {day, start, end, count: 0, inSum: 0n, outSum: 0n};
    byDay.set(day, bucket); daily.push(bucket);
    day = next; start = end;
  }
  let totalIn = 0n, totalOut = 0n;
  const counts = {transactions: 0, received: 0, sent: 0, self: 0, other: 0, failed: 0, unsettled: 0, xrsMoves: 0,
    undated: undated.length, undatedXrsMoves: undated.filter(row => row.change !== null).length, total: all.length};
  for (const row of ranged) {
    const bucket = byDay.get(row.day);
    counts.transactions++; bucket.count++;
    if (row.way === 'in') counts.received++; else if (row.way === 'out') counts.sent++; else if (row.way === 'self') counts.self++; else counts.other++;
    if (row.failed) counts.failed++;
    if (row.unsettled) counts.unsettled++;
    if (row.change === null) continue;
    counts.xrsMoves++;
    if (row.change > 0n) { bucket.inSum += row.change; totalIn += row.change; } else { bucket.outSum -= row.change; totalOut -= row.change; }
  }
  const dailyOut = daily.map(({day, start, end, count, inSum, outSum}) => ({day, start, end, count,
    inRaw: rawText(inSum), outRaw: rawText(outSum), netRaw: rawText(inSum - outSum)}));

  // Activity over the whole dated history.
  const activeDays = [...new Set(dated.map(row => row.day))].sort();
  const runs = runsOf(activeDays, today);
  const firstRow = dated[0] || null, latestRow = dated.at(-1) || null;
  const activity = {
    firstTime: firstRow?.time ?? null, latestTime: latestRow?.time ?? null, firstDay: firstRow?.day ?? null, latestDay: latestRow?.day ?? null,
    activeForDays: firstRow ? daysBetween(firstRow.day, latestRow.day) + 1 : 0,
    ageDays: firstRow ? Math.max(0, Math.floor((clock - firstRow.time) / DAY_MS)) : 0,
    activeDays: activeDays.length, longestRun: runs.longest, currentRun: runs.current,
  };

  return freezeAll({
    timeZone: zone, now: clock,
    range: {key, first, last, days: dayCount, start: rangeStart, end: clock},
    counts, totals: {inRaw: rawText(totalIn), outRaw: rawText(totalOut), netRaw: rawText(totalIn - totalOut)},
    activity, daily: dailyOut,
    balance: balanceWalk({dated, all, balanceRaw, earnsRewards, rangeStart, clock, cover}),
    counterparties: {received: partiesOf(ranged.filter(row => row.payment && row.change > 0n), 'from'),
      sent: partiesOf(ranged.filter(row => row.payment && row.change < 0n), 'to')},
    calendar: calendarOf({first, last, byDay, weekStart}),
  });
}

function balanceWalk({dated, all, balanceRaw, earnsRewards, rangeStart, clock, cover = null}) {
  const sentTransactions = all.filter(row => row.signed).length, allowance = BigInt(sentTransactions) * FEE_ALLOWANCE_RAW;
  const current = typeof balanceRaw === 'string' && RAW.test(balanceRaw) ? BigInt(balanceRaw)
    : Number.isSafeInteger(balanceRaw) && balanceRaw >= 0 ? BigInt(balanceRaw) : null;
  const base = {currentRaw: null, openingRaw: null, heldAtZero: false, sentTransactions, allowanceRaw: rawText(allowance), points: []};
  if (current === null) return {status: 'unavailable', reason: 'no-balance', ...base};
  const moves = dated.filter(row => row.change !== null);
  const after = new Array(moves.length);
  let running = current;
  for (let i = moves.length - 1; i >= 0; i--) { after[i] = running; running -= moves[i].change; }
  const opening = running;
  const undatedMoves = all.some(row => row.time === null && row.change !== null);
  const pendingMoves = all.some(row => row.pending);
  const reason = earnsRewards === true ? 'rewards' : undatedMoves ? 'undated' : pendingMoves ? 'unsettled'
    : opening < -allowance ? 'unexplained-opening' : null;
  const status = reason ? 'unexplained' : 'ready', heldAtZero = status === 'ready' && opening < 0n;
  // Fees missing from the record make the oldest balances look a little below zero; a ready walk holds them at zero.
  const shown = value => heldAtZero && value < 0n ? 0n : value;
  let before = opening;
  const points = [];
  for (let i = 0; i < moves.length; i++) {
    if (moves[i].time < rangeStart) { before = after[i]; continue; }
    points.push({time: moves[i].time, balanceRaw: rawText(shown(after[i])), changeRaw: rawText(moves[i].change), signature: moves[i].signature});
  }
  // The balance at the start of the range is known only when every move since then was read.
  if (cover === null || cover <= rangeStart) points.unshift({time: rangeStart, balanceRaw: rawText(shown(before)), changeRaw: '0', signature: null});
  return {status, reason, ...base, currentRaw: rawText(current), openingRaw: rawText(opening), heldAtZero, points};
}

function calendarOf({first, last, byDay, weekStart}) {
  const startDay = Number.isInteger(weekStart) && weekStart >= 0 && weekStart <= 7 ? weekStart % 7 : 1;
  const shift = day => (weekday(day) - startDay + 7) % 7;
  const end = addDays(last, 6 - shift(last));
  let begin = addDays(first, -shift(first));
  const earliest = addDays(end, -(CALENDAR_WEEKS * 7 - 1));
  if (begin < earliest) begin = earliest;
  const weeks = [];
  let max = 0;
  for (let day = begin; day <= end; day = addDays(day, 1)) {
    if (!weeks.length || weeks.at(-1).length === 7) weeks.push([]);
    const bucket = byDay.get(day), count = bucket ? bucket.count : 0;
    if (bucket && count > max) max = count;
    weeks.at(-1).push({day, count, inRange: Boolean(bucket)});
  }
  return {weekStart: startDay === 0 ? 7 : startDay, first: begin, last: end, max, weeks};
}

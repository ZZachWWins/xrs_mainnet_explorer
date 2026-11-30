// Synthetic public data only. Covers the statistics behind a wallet's charts:
// exact sums, local days in any zone, the balance worked backwards, and rows
// that are missing, repeated, undated or hostile.
import test from 'node:test';
import assert from 'node:assert/strict';
import {walletInsights, xrsNumber, niceXrsMax, firstDayOfWeek, INSIGHT_RANGES} from '../src/wallet-insights.mjs';

const WALLET = 'A'.repeat(44), BOB = 'B'.repeat(44), CAROL = 'C'.repeat(44);
const XRS = 1_000_000_000n, xrs = value => String(BigInt(value) * XRS);
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const HOUR = 3_600_000, DAY = 86_400_000;
let serial = 0;
const signature = () => `sig${String(++serial).padStart(6, '0')}`;
const send = (slot, amountRaw, {to = BOB, ...extra} = {}) => ({signature: signature(), slot, kind: 'native_transfer', from: WALLET, to, toKind: 'address',
  amountRaw, native: true, status: 'confirmed', direction: 'out', signer: WALLET, ...extra});
const receive = (slot, amountRaw, {from = BOB, ...extra} = {}) => ({signature: signature(), slot, kind: 'native_transfer', from, to: WALLET, toKind: 'address',
  amountRaw, native: true, status: 'confirmed', direction: 'in', signer: from, ...extra});
const run = (rows, times, extra = {}) => walletInsights({rows, times, wallet: WALLET, now: NOW, timeZone: 'UTC', range: 30, ...extra});

test('an empty wallet gives empty, well-formed charts', () => {
  const result = run([], new Map(), {balanceRaw: '0'});
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.daily) && Object.isFrozen(result.balance.points));
  assert.deepEqual([result.range.first, result.range.last, result.range.days], ['2026-11-01', '2026-11-30', 30]);
  assert.equal(result.daily.length, 30);
  assert.ok(result.daily.every(day => day.count === 0 && day.inRaw === '0' && day.outRaw === '0' && day.netRaw === '0'));
  assert.equal(result.counts.transactions, 0); assert.equal(result.counts.undated, 0);
  assert.deepEqual(result.activity, {firstTime: null, latestTime: null, firstDay: null, latestDay: null, activeForDays: 0, ageDays: 0, activeDays: 0,
    longestRun: {first: null, last: null, days: 0}, currentRun: {first: null, last: null, days: 0}});
  assert.equal(result.balance.status, 'ready'); assert.equal(result.balance.openingRaw, '0');
  assert.deepEqual(result.balance.points, [{time: Date.UTC(2026, 10, 1), balanceRaw: '0', changeRaw: '0', signature: null}]);
  assert.deepEqual(result.counterparties.received, {totalRaw: '0', transfers: 0, parties: []});
  assert.equal(result.calendar.max, 0);
  const all = run([], new Map(), {range: 'all'});
  assert.deepEqual([all.range.first, all.range.last, all.range.days], ['2026-11-30', '2026-11-30', 1]);
  assert.equal(run([], null).balance.status, 'unavailable');
});

test('one transaction', () => {
  const row = receive(10, xrs(5));
  const result = run([row], new Map([[10, NOW - 2 * HOUR]]), {balanceRaw: xrs(5), range: 'all'});
  assert.deepEqual([result.range.first, result.range.days], ['2026-11-30', 1]);
  assert.deepEqual(result.daily, [{day: '2026-11-30', start: Date.UTC(2026, 10, 30), end: Date.UTC(2026, 11, 1), count: 1, inRaw: xrs(5), outRaw: '0', netRaw: xrs(5)}]);
  assert.equal(result.activity.activeForDays, 1); assert.equal(result.activity.ageDays, 0);
  assert.deepEqual(result.activity.currentRun, {first: '2026-11-30', last: '2026-11-30', days: 1});
  assert.equal(result.balance.status, 'ready'); assert.equal(result.balance.openingRaw, '0');
  assert.deepEqual(result.balance.points.map(point => [point.balanceRaw, point.changeRaw, point.signature]), [['0', '0', null], [xrs(5), xrs(5), row.signature]]);
  assert.deepEqual(result.counterparties.received.parties, [{address: BOB, totalRaw: xrs(5), transfers: 1, share: 1, others: false}]);
});

test('rows out of order and repeated signatures are counted once, oldest first', () => {
  const a = receive(1, xrs(10)), b = send(2, xrs(3)), c = send(3, xrs(2));
  const times = new Map([[1, NOW - 3 * DAY], [2, NOW - 2 * DAY], [3, NOW - DAY]]);
  const result = run([c, a, b, {...a}, {...c, amountRaw: xrs(999)}], times, {balanceRaw: xrs(5)});
  assert.equal(result.counts.transactions, 3); assert.equal(result.counts.total, 3);
  assert.deepEqual(result.totals, {inRaw: xrs(10), outRaw: xrs(5), netRaw: xrs(5)});
  assert.deepEqual(result.balance.points.slice(1).map(point => point.signature), [a.signature, b.signature, c.signature]);
  assert.deepEqual(result.balance.points.map(point => point.balanceRaw), ['0', xrs(10), xrs(7), xrs(5)]);
  assert.deepEqual(result.activity.longestRun, {first: '2026-11-27', last: '2026-11-29', days: 3});
  // Today has nothing yet, but a run that reached yesterday is still going.
  assert.equal(result.activity.currentRun.days, 3);
});

test('several transactions in one block: money received is placed before money sent', () => {
  const out = send(7, xrs(4)), back = receive(7, xrs(4)), other = send(7, xrs(1), {to: CAROL});
  const result = run([out, other, back], new Map([[7, NOW - HOUR]]), {balanceRaw: xrs(1)});
  assert.equal(result.balance.openingRaw, xrs(2));
  assert.equal(result.balance.points[1].signature, back.signature);
  assert.ok(result.balance.points.every(point => BigInt(point.balanceRaw) >= 0n));
  assert.equal(result.daily.at(-1).count, 3); assert.equal(result.daily.at(-1).netRaw, xrs(-1));
});

test('a day with only failed transactions counts them but moves no XRS', () => {
  const rows = [send(1, xrs(50), {status: 'failed'}), send(2, xrs(60), {status: 'failed'})];
  const result = run(rows, new Map([[1, NOW - DAY], [2, NOW - DAY + 1]]), {balanceRaw: xrs(1)});
  const day = result.daily.find(entry => entry.day === '2026-11-29');
  assert.deepEqual([day.count, day.inRaw, day.outRaw, day.netRaw], [2, '0', '0', '0']);
  assert.equal(result.counts.failed, 2); assert.equal(result.counts.xrsMoves, 0);
  assert.equal(result.balance.openingRaw, xrs(1)); assert.equal(result.balance.points.length, 1);
  assert.deepEqual(result.counterparties.sent.parties, []);
});

test('a transfer to itself and token amounts are not XRS that moved', () => {
  const rows = [send(1, xrs(9), {to: WALLET, direction: 'self'}), {...send(2, '777'), kind: 'token_transfer', native: false}];
  const result = run(rows, new Map([[1, NOW - HOUR], [2, NOW - HOUR]]), {balanceRaw: xrs(3)});
  assert.deepEqual([result.counts.self, result.counts.sent, result.counts.xrsMoves], [1, 1, 0]);
  assert.equal(result.totals.outRaw, '0');
  assert.equal(result.balance.sentTransactions, 2);
});

test('local days follow the zone across a clock change', () => {
  // New York leaves daylight time at 2026-11-01 02:00 local: that day lasts 25 hours.
  const now = Date.UTC(2026, 10, 3, 17);
  const late = Date.UTC(2026, 10, 2, 4, 30);    // Nov 1, 23:30 EST
  const early = Date.UTC(2026, 10, 1, 3, 30);   // Oct 31, 23:30 EDT
  const result = walletInsights({rows: [receive(1, xrs(1)), receive(2, xrs(2))], times: new Map([[1, early], [2, late]]), wallet: WALLET,
    now, timeZone: 'America/New_York', range: 7, balanceRaw: xrs(3)});
  const byDay = Object.fromEntries(result.daily.map(day => [day.day, day]));
  assert.equal(byDay['2026-10-31'].inRaw, xrs(1)); assert.equal(byDay['2026-11-01'].inRaw, xrs(2));
  assert.equal(byDay['2026-11-01'].start, Date.UTC(2026, 10, 1, 4));
  assert.equal(byDay['2026-11-01'].end - byDay['2026-11-01'].start, 25 * HOUR);
  assert.equal(byDay['2026-11-02'].end - byDay['2026-11-02'].start, 24 * HOUR);
  for (let i = 1; i < result.daily.length; i++) assert.equal(result.daily[i].start, result.daily[i - 1].end);
  // And a spring day lasts 23 hours.
  const spring = walletInsights({rows: [], now: Date.UTC(2026, 2, 10, 12), timeZone: 'America/New_York', range: 7});
  const short = spring.daily.find(day => day.day === '2026-03-08');
  assert.equal(short.end - short.start, 23 * HOUR);
});

test('a zone where midnight is skipped starts the day at its first real instant', () => {
  // Santiago moves from 00:00 to 01:00 on 2026-09-06.
  const result = walletInsights({rows: [], now: Date.UTC(2026, 8, 8, 15), timeZone: 'America/Santiago', range: 7});
  const day = result.daily.find(entry => entry.day === '2026-09-06');
  assert.equal(day.start, Date.UTC(2026, 8, 6, 4));
  assert.equal(day.end - day.start, 23 * HOUR);
});

test('days split at local midnight in a zone far from UTC', () => {
  // 2026-11-29 23:30 UTC is already Nov 30 in Kiritimati (UTC+14), and Nov 29 in Pago Pago (UTC−11).
  const rows = [receive(1, xrs(1))], times = new Map([[1, Date.UTC(2026, 10, 29, 23, 30)]]);
  const east = run(rows, times, {timeZone: 'Pacific/Kiritimati', range: 7});
  assert.equal(east.daily.find(day => day.count).day, '2026-11-30');
  // Noon UTC is already Dec 1 there, so the range ends a day later than in UTC.
  assert.equal(east.range.last, '2026-12-01');
  assert.equal(east.daily.find(day => day.day === '2026-11-30').start, Date.UTC(2026, 10, 29, 10));
  const west = run(rows, times, {timeZone: 'Pacific/Pago_Pago', range: 7});
  assert.equal(west.daily.find(day => day.count).day, '2026-11-29');
  assert.equal(west.range.last, '2026-11-30');
  // An unknown zone falls back rather than failing.
  assert.equal(typeof run(rows, times, {timeZone: 'Mars/Olympus'}).timeZone, 'string');
});

test('amounts larger than a Number can hold stay exact', () => {
  const huge = '123456789012345678901234567', other = '987654321098765432109876543';
  const rows = [receive(1, huge), receive(2, other), send(3, '1')];
  const result = run(rows, new Map([[1, NOW - 3 * HOUR], [2, NOW - 2 * HOUR], [3, NOW - HOUR]]), {balanceRaw: String(BigInt(huge) + BigInt(other) - 1n)});
  assert.equal(result.totals.inRaw, '1111111110111111111011111110');
  assert.equal(result.totals.netRaw, '1111111110111111111011111109');
  assert.equal(result.balance.openingRaw, '0'); assert.equal(result.balance.status, 'ready');
  assert.equal(result.balance.points[1].balanceRaw, huge);
  assert.equal(xrsNumber(huge), 123456789012345678 + 0.901234567);
  assert.ok(Number.isFinite(xrsNumber('9'.repeat(80))));
});

test('rows with no time are counted, left out of every dated part, and make the balance unexplained', () => {
  const dated = receive(1, xrs(4)), pending = send(2, xrs(1)), token = {...send(3, '5'), native: false, amountRaw: null};
  const result = run([dated, pending, token], new Map([[1, NOW - HOUR], [2, null]]), {balanceRaw: xrs(3)});
  assert.deepEqual([result.counts.transactions, result.counts.undated, result.counts.undatedXrsMoves], [1, 2, 1]);
  assert.equal(result.totals.outRaw, '0');
  assert.equal(result.balance.status, 'unexplained'); assert.equal(result.balance.reason, 'undated');
  // A time on the row itself is used without asking for the block.
  const own = run([{...pending, timestamp: NOW - 2 * HOUR}], () => { throw new Error('not asked'); }, {balanceRaw: '0'});
  assert.equal(own.counts.sent, 1); assert.equal(own.counts.undated, 0);
});

test('every time unknown: dated parts are empty by design', () => {
  const rows = [receive(1, xrs(4)), send(2, xrs(1))];
  const result = run(rows, () => null, {balanceRaw: xrs(3), range: 'all'});
  assert.equal(result.counts.transactions, 0); assert.equal(result.counts.undated, 2);
  assert.equal(result.activity.activeDays, 0); assert.ok(result.daily.every(day => day.count === 0));
  assert.equal(result.balance.status, 'unexplained');
});

test('a range longer than the history pads with empty days and starts at the opening balance', () => {
  const rows = [receive(1, xrs(2)), send(2, xrs(1))];
  const result = run(rows, new Map([[1, NOW - 2 * DAY], [2, NOW - DAY]]), {balanceRaw: xrs(1), range: 90});
  assert.equal(result.daily.length, 90); assert.equal(result.range.first, '2026-09-02');
  assert.deepEqual(result.balance.points[0], {time: Date.UTC(2026, 8, 2), balanceRaw: '0', changeRaw: '0', signature: null});
  assert.equal(result.calendar.weeks.length, 14);
  assert.ok(result.calendar.weeks.every(week => week.length === 7));
  // 'all' starts on the first dated transaction's day.
  assert.equal(run(rows, new Map([[1, NOW - 2 * DAY], [2, NOW - DAY]]), {range: 'all'}).range.days, 3);
});

test('points before the range start are folded into the starting point', () => {
  const rows = [receive(1, xrs(10)), send(2, xrs(4)), send(3, xrs(1))];
  const result = run(rows, new Map([[1, NOW - 40 * DAY], [2, NOW - 20 * DAY], [3, NOW - HOUR]]), {balanceRaw: xrs(5), range: 7});
  assert.deepEqual(result.balance.points.map(point => point.balanceRaw), [xrs(6), xrs(5)]);
  assert.equal(result.activity.firstDay, '2026-10-21'); assert.equal(result.counts.transactions, 1);
});

test('missing fees leave a small negative opening that is still ready, held at zero', () => {
  // Fifty-five sends with a 0.001 XRS fee each that the record does not show.
  const rows = [receive(1, xrs(100))], times = new Map([[1, NOW - 6 * DAY]]);
  for (let i = 0; i < 55; i++) { rows.push(send(2 + i, xrs(1))); times.set(2 + i, NOW - 5 * DAY + i * HOUR); }
  const balance = String(100n * XRS - 55n * XRS - 55n * 1_000_000n);
  const result = run(rows, times, {balanceRaw: balance});
  assert.equal(result.balance.openingRaw, '-55000000');
  assert.equal(result.balance.status, 'ready'); assert.equal(result.balance.heldAtZero, true);
  assert.equal(result.balance.allowanceRaw, '550000000');
  assert.equal(result.balance.points.at(-1).balanceRaw, balance);
  assert.ok(result.balance.points.every(point => BigInt(point.balanceRaw) >= 0n));
  // Far more missing than fees explain.
  const short = run(rows, times, {balanceRaw: '0'});
  assert.equal(short.balance.status, 'unexplained'); assert.equal(short.balance.reason, 'unexplained-opening');
  assert.ok(short.balance.points.some(point => point.balanceRaw.startsWith('-')));
  // A validator's rewards arrive without transactions.
  assert.equal(run(rows, times, {balanceRaw: balance, earnsRewards: true}).balance.reason, 'rewards');
  // No current balance.
  for (const value of [null, 'lots', '-5', 1.5]) assert.equal(run(rows, times, {balanceRaw: value}).balance.status, 'unavailable');
});

test('counterparties are ranked by XRS, top five and everyone else together', () => {
  const senders = 'DEFGHJK'.split('').map(letter => letter.repeat(44)), rows = [], times = new Map();
  senders.forEach((from, i) => { rows.push(receive(i + 1, xrs(10 - i), {from})); times.set(i + 1, NOW - HOUR); });
  rows.push(receive(20, xrs(10), {from: senders[1]})); times.set(20, NOW - HOUR);
  rows.push({...receive(21, xrs(1)), from: ''}); times.set(21, NOW - HOUR);
  const result = run(rows, times, {balanceRaw: '0'});
  const {received} = result.counterparties;
  assert.equal(received.totalRaw, xrs(60)); assert.equal(received.transfers, 9);
  assert.deepEqual(received.parties.map(party => party.address), [senders[1], senders[0], senders[2], senders[3], senders[4], null]);
  assert.deepEqual(received.parties[0], {address: senders[1], totalRaw: xrs(19), transfers: 2, share: 0.316666, others: false});
  assert.deepEqual(received.parties.at(-1), {address: null, totalRaw: xrs(10), transfers: 3, share: 0.166666, others: true, parties: 2});
});

test('hostile rows never throw and never count as XRS', () => {
  const rows = [null, 7, 'text', {}, {signature: 42}, {signature: ''},
    {signature: 'x1', slot: 'soon', native: true, amountRaw: '12', direction: 'in'},
    {signature: 'x2', slot: 1, native: true, amountRaw: '1e9', direction: 'in'},
    {signature: 'x3', slot: 1, native: true, amountRaw: -5, direction: 'out'},
    {signature: 'x4', slot: 1, native: true, amountRaw: '007', direction: 'in'},
    {signature: 'x5', slot: 1, native: 'yes', amountRaw: '10', direction: 'in'},
    {signature: 'x6', slot: 1, native: true, amountRaw: '10', from: WALLET, to: WALLET, direction: 'out'},
    {signature: 'x7', slot: 1, native: true, amountRaw: '10', direction: 'sideways', from: BOB, to: CAROL},
    {signature: 'x8', slot: 1, native: true, amountRaw: '10', from: BOB, to: WALLET, status: 'FAILED'},
    {signature: 'x9', slot: -3, timestamp: 'later', native: true, amountRaw: '10', from: BOB, to: WALLET}];
  const result = run(rows, new Map([[1, NOW - HOUR]]), {balanceRaw: '100'});
  assert.equal(result.counts.total, 9);
  assert.equal(result.counts.undated, 2);   // x1 and x9 have no usable block
  assert.equal(result.counts.undatedXrsMoves, 2);
  assert.equal(result.totals.inRaw, '0'); assert.equal(result.totals.outRaw, '0');
  assert.equal(result.counts.self, 1); assert.equal(result.counts.other, 1);
  assert.equal(result.counts.failed, 1);
  for (const bad of [undefined, null, {rows: 'many'}, {rows: [], times: 5, now: () => { throw new Error('clock'); }, range: 'forever', weekStart: 'Friday'}])
    assert.equal(typeof walletInsights(bad ?? undefined).daily.length, 'number');
  assert.equal(run([], new Map(), {range: 0}).range.days, 30);
});

test('a times function that throws is a time not known yet', () => {
  const result = run([receive(1, '5')], () => { throw new Error('busy'); }, {balanceRaw: '5'});
  assert.equal(result.counts.undated, 1);
});

test('the calendar is whole weeks from the chosen first day, at most 26', () => {
  const rows = [receive(1, xrs(1)), receive(2, xrs(1)), receive(3, xrs(1))];
  const times = new Map([[1, NOW - HOUR], [2, NOW - 2 * HOUR], [3, NOW - 3 * DAY]]);
  const monday = run(rows, times, {range: 7});
  // Nov 30, 2026 is a Monday.
  assert.deepEqual([monday.calendar.first, monday.calendar.last, monday.calendar.weekStart], ['2026-11-23', '2026-12-06', 1]);
  assert.equal(monday.calendar.max, 2);
  const flat = monday.calendar.weeks.flat();
  assert.equal(flat.filter(day => day.inRange).length, 7);
  assert.deepEqual(flat.find(day => day.day === '2026-11-30'), {day: '2026-11-30', count: 2, inRange: true});
  assert.equal(flat.find(day => day.day === '2026-12-01').inRange, false);
  const sunday = run(rows, times, {range: 7, weekStart: 7});
  assert.equal(sunday.calendar.first, '2026-11-22'); assert.equal(sunday.calendar.weekStart, 7);
  assert.equal(run(rows, times, {range: 'all', weekStart: 0}).calendar.weekStart, 7);
  const long = run(rows, times, {range: 365});
  assert.equal(long.calendar.weeks.length, 26); assert.equal(long.daily.length, 365);
  assert.equal(firstDayOfWeek('en-US'), 7); assert.equal(firstDayOfWeek('de-DE'), 1); assert.equal(firstDayOfWeek('???'), 1);
});

test('plotting helpers', () => {
  assert.equal(xrsNumber('1500000000'), 1.5); assert.equal(xrsNumber('-1500000000'), -1.5);
  assert.equal(xrsNumber(15n), 0.000000015); assert.equal(xrsNumber('0'), 0);
  for (const bad of ['1.5', 'abc', '', null, undefined, 1.5, {}]) assert.equal(xrsNumber(bad), null);
  assert.deepEqual([0.003, 0.3, 1, 1.2, 2.2, 3, 7, 40, 260, 9999].map(niceXrsMax), [0.005, 0.5, 1, 2, 2.5, 5, 10, 50, 500, 10000]);
  for (const bad of [0, -3, NaN, Infinity, '5']) assert.equal(niceXrsMax(bad), 1);
  assert.ok(niceXrsMax(1e300) >= 1e300);
  assert.deepEqual(INSIGHT_RANGES, [7, 30, 90, 'all']);
});

test('a transaction still waiting for a block moves no XRS, and the balance walk says why', () => {
  const t = NOW - DAY, times = new Map([[1, t], [2, t]]);
  const rows = [receive(1, xrs(5), {status: 'pending'}), receive(2, xrs(2))];
  const result = run(rows, times, {balanceRaw: xrs(7)});
  assert.deepEqual(result.totals, {inRaw: xrs(2), outRaw: '0', netRaw: xrs(2)});
  assert.equal(result.counts.transactions, 2); assert.equal(result.counts.unsettled, 1); assert.equal(result.counts.xrsMoves, 1);
  assert.equal(result.counterparties.received.totalRaw, xrs(2));
  assert.equal(result.balance.status, 'unexplained'); assert.equal(result.balance.reason, 'unsettled');
  // A row that is in a block counts whatever the node said about its outcome, short of a failure: the archive
  // marks some rows 'unknown', and a wallet's balance only adds up with them counted.
  for (const status of [undefined, 'confirmed', 'unknown', 'included']) {
    const archived = run([receive(3, xrs(4), {status})], new Map([[3, t]]), {balanceRaw: xrs(4)});
    assert.equal(archived.totals.inRaw, xrs(4), String(status)); assert.equal(archived.balance.status, 'ready', String(status)); assert.equal(archived.counts.unsettled, 0);
  }
});

test('staking and wrapping change the balance but never rank as someone paid', () => {
  const VALIDATOR = 'V'.repeat(44), t = NOW - DAY, times = new Map([[1, t], [2, t], [3, t], [4, t]]);
  const rows = [receive(1, xrs(10)), send(2, xrs(5), {kind: 'stake', to: VALIDATOR}), send(3, xrs(1), {kind: 'wrap_xrs', to: CAROL}),
    send(4, xrs(2))];
  const result = run(rows, times, {balanceRaw: xrs(2)});
  assert.deepEqual(result.totals, {inRaw: xrs(10), outRaw: xrs(8), netRaw: xrs(2)});
  assert.equal(result.counterparties.sent.totalRaw, xrs(2)); assert.equal(result.counterparties.sent.transfers, 1);
  assert.deepEqual(result.counterparties.sent.parties.map(party => [party.address, party.totalRaw, party.share]), [[BOB, xrs(2), 1]]);
  assert.equal(result.balance.status, 'ready'); assert.equal(result.balance.openingRaw, '0');
  assert.equal(result.balance.points.at(-1).balanceRaw, xrs(2));
});

test('a block time ahead of the reader\'s clock still ends the balance line on the current balance', () => {
  const result = run([receive(1, '5')], new Map([[1, NOW + 5000]]), {balanceRaw: '5'});
  assert.equal(result.balance.status, 'ready'); assert.equal(result.balance.openingRaw, '0');
  assert.deepEqual(result.balance.points.at(-1), {time: NOW, balanceRaw: '5', changeRaw: '5', signature: result.balance.points.at(-1).signature});
  assert.equal(result.totals.inRaw, '5'); assert.equal(result.daily.at(-1).inRaw, '5'); assert.equal(result.counts.transactions, 1);
});

test('inside one block, received comes before sent whatever rows without XRS sit between them', () => {
  const t = NOW - HOUR, orders = [];
  for (const names of [['a', 'b', 'c'], ['c', 'b', 'a'], ['b', 'a', 'c'], ['a', 'c', 'b']]) {
    const make = {a: () => ({signature: 'a', slot: 1, kind: 'token_transfer', from: WALLET, to: BOB, native: false, amountRaw: null, status: 'confirmed', direction: 'out'}),
      b: () => ({...receive(1, '3'), signature: 'b'}), c: () => ({...send(1, '2'), signature: 'c'})};
    const result = run(names.map(name => make[name]()), new Map([[1, t]]), {balanceRaw: '1'});
    orders.push(result.balance.points.slice(1).map(point => [point.signature, point.balanceRaw]));
  }
  for (const order of orders) assert.deepEqual(order, [['b', '3'], ['c', '1']]);
});

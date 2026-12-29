// Synthetic public data only. Covers the Charts view of a wallet (src/wallet-views.mjs)
// and the List / Charts switch on the wallet page (src/history-views.mjs). No network:
// the feed, the block times, the clock and the timers are all stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createWalletViews, defaultRange, bucketDays, hangingBarPath, stepLayout, heldIndex, flowLayout, calendarLayout, calendarStep, chartRowCap, CHART_ROW_CAP, UNTIMED_ROW_CAP,
  WALLET_CHART_TEXT, WALLET_TOKEN_TEXT, walletTokenBalance, archiveFiguresCurrent, HOLDER_READS_AT_ONCE, VALUED_TOKENS, COUNTING_RETRY_MS,
  WALLET_PRICE_READS, VALUE_DASH, priceCandidates, planPriceReads, readPricePools, walletTokenValue, walletTotalParts} from '../src/wallet-views.mjs';
import {saleValue} from '../src/token-value.mjs';
import {NO_PRICE_TEXT, SOME_POOLS_CHECKED} from '../src/money-views.mjs';
import {MANY_PROVENANCE} from '../src/money.mjs';
import {tokenAmount, ARCHIVE_META_WAIT_MS} from '../src/token-amounts.mjs';
import {createHistoryViews, collectActivity} from '../src/history-views.mjs';
import {createBlockTimes} from '../src/chain-time.mjs';
import {walletInsights} from '../src/wallet-insights.mjs';
import {setNumberLocale} from '../src/numbers.mjs';
import {createTranslator, normalizeSource} from '../src/i18n.mjs';

const DAY = 86_400_000, NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const WALLET = 'W' + 'a'.repeat(43), SENDER = 'S' + 'b'.repeat(43), FRIEND = 'F' + 'c'.repeat(43), SHOP = 'H' + 'd'.repeat(43);
const xrs = whole => String(BigInt(Math.round(whole * 1000)) * 1_000_000n);
const signature = n => String(n).padStart(4, '0') + 'x'.repeat(84);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
// Drawings are written to a tenth of a pixel.
const px = value => Math.round(value * 10) / 10;
/** A row as the activity feed hands it to a view. */
function row(n, slot, way, amount, {other = way === 'in' ? SENDER : FRIEND, status = 'confirmed', kind = 'native_transfer'} = {}) {
  return {signature: signature(n), slot, source: 'archive', signer: way === 'in' ? other : WALLET, timestamp: null, type: 'Native transfer', kind,
    from: way === 'in' ? other : WALLET, to: way === 'in' ? WALLET : other, toKind: 'address', token: null, amount: amount + ' XRS', native: true,
    amountRaw: xrs(amount), status, direction: way};
}
// Five transfers on four days: 100 in and 10 out, 5 out the next day, a day off, then 20 out and 1 in. 66 XRS are left.
const HISTORY = [row(5, 50, 'in', 1), row(4, 40, 'out', 20, {other: SHOP}), row(3, 30, 'out', 5), row(2, 20, 'out', 10), row(1, 10, 'in', 100)];
const TIMES = new Map([[10, NOW - 4 * DAY], [20, NOW - 4 * DAY + 3_600_000], [30, NOW - 3 * DAY], [40, NOW - DAY], [50, NOW - 3_600_000]]);
const BALANCE = xrs(66);
// The same history when every row says when it happened.
const TIMED = HISTORY.map(item => ({...item, timestamp: TIMES.get(item.slot)}));
/** A long history, newest first: one transfer a minute, each in a block of its own. */
const long = (count, {withTime = false} = {}) => Array.from({length: count}, (_, i) => {
  const n = count - i, item = row(n, 1000 + n, n % 3 ? 'out' : 'in', 1);
  return withTime ? {...item, timestamp: NOW - i * 60_000} : item;
});
/** A feed over rows in pages of 100, counting the pages it is asked for. */
const paged = (rows, asked = [], mode = 'archive') => ({asked, page: async index => {
  asked.push(index);
  return {rows: rows.slice(index * 100, index * 100 + 100), mode, hasNext: rows.length > index * 100 + 100};
}});

// Every phrase of the view that carries a number or a date, as the catalog answers it: one
// pattern for the whole phrase. NUMBER is the catalog's group for a number in any writing.
const NUMBER = "(\\d[\\d.,’' ]*)";
const PHRASES = [
  {match: `^${NUMBER} received · ${NUMBER} sent$`, example: '3 received · 55 sent', replace: '$1 erhalten · $2 gesendet'},
  {match: `^${NUMBER} days$`, example: '6 days', replace: '$1 Tage'},
  {match: `^Out of ${NUMBER} days$`, example: 'Out of 6 days', replace: 'Von $1 Tagen'},
  {match: '^Since (.+)$', example: 'Since Nov 26, 2026', replace: 'Seit $1'},
  {match: `^${NUMBER} transfers$`, example: '2 transfers', replace: '$1 Überweisungen'},
  {match: `^${NUMBER} transactions$`, example: '26 transactions', replace: '$1 Transaktionen'},
  {match: `^Busiest day: ${NUMBER} transactions$`, example: 'Busiest day: 26 transactions', replace: 'Aktivster Tag: $1 Transaktionen'},
  {match: `^These charts use the newest ${NUMBER} transactions\\.$`, example: 'These charts use the newest 300 transactions.', replace: 'Diese Diagramme zeigen die neuesten $1 Transaktionen.'},
  {match: `^${NUMBER} have a block number but no time yet\\.$`, example: '2 have a block number but no time yet.', replace: '$1 haben eine Blocknummer, aber noch keine Zeit.'},
  {match: `^Loading the full history: ${NUMBER} transactions so far$`, example: 'Loading the full history: 1,200 transactions so far', replace: 'Verlauf wird geladen: bisher $1 Transaktionen'},
  {match: `^Reading block times: ${NUMBER} of ${NUMBER}$`, example: 'Reading block times: 40 of 300', replace: 'Blockzeiten werden gelesen: $1 von $2'},
].map(entry => ({...entry, regex: new RegExp(entry.match)}));
const phrase = value => PHRASES.some(entry => entry.regex.test(normalizeSource(value)));

// Minimal recursive renderer: expands function components with per-instance hook state.
function mount(build) {
  const stores = new Map(), cleanups = new Map(), FRAGMENT = 'fragment';
  let current = null;
  const flat = value => Array.isArray(value) ? value.flatMap(flat) : value === false || value === true || value == null ? [] : [value];
  function expand(node, path) {
    if (Array.isArray(node)) return flat(node.map((child, i) => expand(child, path + '/' + i)));
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const id = path + '<' + (node.props.key ?? node.type.name) + '>', store = stores.get(id) || {state: [], memo: [], effects: []};
      stores.set(id, store); let s = 0, m = 0, e = 0;
      current = {
        useState(initial) { const n = s++; if (!(n in store.state)) store.state[n] = typeof initial === 'function' ? initial() : initial; return [store.state[n], v => { store.state[n] = typeof v === 'function' ? v(store.state[n]) : v; }]; },
        useMemo(fn, deps) { const n = m++, old = store.memo[n]; if (!old || deps.some((v, i) => v !== old.deps[i])) store.memo[n] = {deps, value: fn()}; return store.memo[n].value; },
        useRef(initial) { const n = m++; return (store.memo[n] ||= {current: initial}); },
        useEffect(fn, deps) { const n = e++, old = store.effects[n]; if (!old || deps.some((v, i) => v !== old.deps[i])) { old?.cleanup?.(); store.effects[n] = {deps, cleanup: fn()}; cleanups.set(id + n, () => store.effects[n]?.cleanup?.()); } },
      };
      return expand(node.type({...node.props, children: node.children.length === 1 ? node.children[0] : node.children}), id);
    }
    const children = flat(node.children.map((child, i) => expand(child, path + '/' + i)));
    return node.type === FRAGMENT ? children : {...node, children};
  }
  const React = {Fragment: FRAGMENT, createElement: (type, props, ...children) => ({type, props: props || {}, children: flat(children)}),
    useState: v => current.useState(v), useMemo: (f, d) => current.useMemo(f, d), useRef: v => current.useRef(v), useEffect: (f, d) => current.useEffect(f, d)};
  const root = build(React), render = () => ({type: 'root', props: {}, children: flat([expand(root(), 'root')])});
  return {React, render, dispose: () => { for (const stop of cleanups.values()) stop(); },
    async ready(turns = 8) { for (let i = 0; i < turns; i++) { render(); await settle(); } return render(); }};
}
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : node && typeof node === 'object' ? (node.children || []).map(text).join(' ') : '';
const clean = node => text(node).replace(/\s+/g, ' ').trim();
const find = (node, predicate) => node && typeof node === 'object' ? [...(predicate(node) ? [node] : []), ...(node.children || []).flatMap(child => find(child, predicate))] : [];
const withClass = name => node => String(node.props?.className || '').split(' ').includes(name);
const button = (tree, label) => find(tree, node => node.type === 'button' && clean(node) === label)[0];
const titles = tree => find(tree, withClass('chart-title')).map(clean);

/** The Charts view on stand-ins. Returns the mounted view and what it asked for. */
function chartsView({rows = HISTORY, times = TIMES, account = {balance: BALANCE}, mode = 'archive', capped = false, feed = null, collect = null, api, reader = null, t = value => value} = {}) {
  const asked = {feeds: [], accounts: [], timers: []};
  const blockTimes = createBlockTimes({minIntervalMs: 0, sleep: async () => {}, retryMs: 0, readers: [reader || (async slot => times.get(slot) ?? null)]});
  const ui = mount(React => {
    const views = createWalletViews(React, {
      kit: {t, Fiat: ({raw}) => React.createElement('span', {className: 'fiat', 'data-raw': raw}, 'value-of-' + raw),
        NameTag: ({address}) => address === SHOP ? React.createElement('span', {className: 'name-tag'}, 'Shop') : null, i18n: {locale: () => 'en-US'}},
      link: (to, label, props) => React.createElement('Link', {to, ...props}, label),
      feedFor: address => { asked.feeds.push(address); return feed || {page: async () => ({rows, mode, hasNext: false})}; },
      collect: collect || (async (source, options) => ({...(await collectActivity(source, options)), capped})),
      times: blockTimes, now: () => NOW, timeZone: 'UTC',
      api: api === undefined ? {account: async address => { asked.accounts.push(address); if (account instanceof Error) throw account; return account; }} : api,
      wait: (run, ms) => { asked.timers.push({run, ms}); return asked.timers.length; }, cancel: () => {}});
    return () => React.createElement(views.WalletCharts, {address: WALLET});
  });
  return {...ui, asked, blockTimes};
}

/* ---- the pure parts ----------------------------------------------------------- */

test('a wallet opens on all of its history while it is young, and on the last 30 days after that', () => {
  assert.equal(defaultRange(NOW - 6 * DAY, NOW), 'all');
  assert.equal(defaultRange(NOW - 30 * DAY, NOW), 30);
  assert.equal(defaultRange(NOW - 400 * DAY, NOW), 30);
  for (const first of [null, undefined, NaN, 'x']) assert.equal(defaultRange(first, NOW), 'all');
});

test('the charts use 1,000 transactions when the rows say when they happened, and 300 when they do not', () => {
  assert.equal(CHART_ROW_CAP, 1000); assert.equal(UNTIMED_ROW_CAP, 300);
  assert.equal(chartRowCap(TIMED), CHART_ROW_CAP);
  assert.equal(chartRowCap(HISTORY), UNTIMED_ROW_CAP);
  // A few newer rows from the live node may carry a time above archive rows that carry none, or the other way round.
  assert.equal(chartRowCap([...TIMED.slice(0, 2), ...HISTORY.slice(2)]), UNTIMED_ROW_CAP);
  assert.equal(chartRowCap([...HISTORY.slice(0, 2), ...TIMED.slice(2)]), CHART_ROW_CAP);
  assert.equal(chartRowCap([{timestamp: 0}]), CHART_ROW_CAP, 'a time of zero is still a time');
  // Nothing to judge by: the ordinary limit, and never a throw.
  for (const odd of [[], null, undefined, 5, 'x', [null, 7]]) assert.equal(chartRowCap(odd), CHART_ROW_CAP);
});

test('days are joined into at most the bars a screen can hold, with amounts added exactly', () => {
  const day = (n, extra = {}) => ({day: `2026-01-${String(n).padStart(2, '0')}`, start: n * DAY, end: (n + 1) * DAY, count: 1, inRaw: '1', outRaw: '2', netRaw: '-1', ...extra});
  const ten = Array.from({length: 10}, (_, i) => day(i + 1));
  assert.equal(bucketDays(ten, 92).length, 10);
  assert.deepEqual(bucketDays(ten, 92)[9], {start: 10 * DAY, end: 11 * DAY, firstDay: '2026-01-10', lastDay: '2026-01-10', days: 1, count: 1, inRaw: '1', outRaw: '2', netRaw: '-1'});
  // Ten days in at most four bars: groups of three, counted back from the newest day, so the first group is the short one.
  const four = bucketDays(ten, 4);
  assert.deepEqual(four.map(group => group.days), [1, 3, 3, 3]);
  assert.deepEqual([four.at(-1).firstDay, four.at(-1).lastDay, four.at(-1).count, four.at(-1).inRaw, four.at(-1).netRaw], ['2026-01-08', '2026-01-10', 3, '3', '-3']);
  // Larger than a Number can hold exactly: still exact.
  const huge = bucketDays([day(1, {inRaw: '9007199254740993'}), day(2, {inRaw: '9007199254740993'})], 1);
  assert.equal(huge[0].inRaw, '18014398509481986');
  // Odd input never throws.
  for (const odd of [null, undefined, 5, 'x', [null, {}, {day: 5}]]) assert.deepEqual(bucketDays(odd), []);
  assert.equal(bucketDays([day(1, {inRaw: 'not a number', count: 'x'})])[0].inRaw, '0');
});

test('the balance line is stepped: level to each transfer, then straight up or down, and level to now', () => {
  const points = [{time: 0, balanceRaw: xrs(0), changeRaw: '0', signature: null}, {time: 40, balanceRaw: xrs(100), changeRaw: xrs(100), signature: 'a'},
    {time: 70, balanceRaw: xrs(60), changeRaw: '-' + xrs(40), signature: 'b'}];
  const layout = stepLayout(points, {start: 0, end: 100, width: 600, height: 240, formatY: String});
  const {plot, xs, ys} = layout;
  assert.equal(layout.data.length, 3);
  assert.equal(layout.path, `M${px(xs[0])},${px(ys[0])}H${px(xs[1])}V${px(ys[1])}H${px(xs[2])}V${px(ys[2])}H${px(plot.right)}`);
  assert.ok(layout.area.startsWith(layout.path) && layout.area.endsWith(`V${px(plot.bottom)}H${px(xs[0])}Z`));
  // Never a diagonal: only horizontal and vertical moves after the start.
  assert.doesNotMatch(layout.path.slice(1), /[LCQ]/);
  assert.ok(ys[1] < ys[2] && ys[2] < ys[0], 'a larger balance is drawn higher');
  // The pointer reads the balance that held at that moment, not the nearest transfer.
  assert.equal(heldIndex(xs, xs[1] - 1), 0); assert.equal(heldIndex(xs, xs[1]), 1); assert.equal(heldIndex(xs, plot.right), 2); assert.equal(heldIndex(xs, -50), 0);
  assert.equal(heldIndex([], 5), -1);
  // Unreadable points are left out; nothing to draw is an empty path.
  assert.equal(stepLayout([{time: 'x', balanceRaw: '1'}, {time: 5, balanceRaw: 'abc'}], {start: 0, end: 10}).path, '');
  assert.equal(stepLayout(null, {}).path, '');
});

test('received and sent share one axis around a zero line', () => {
  const groups = [{start: 0, inRaw: xrs(100), outRaw: xrs(0)}, {start: DAY, inRaw: xrs(0), outRaw: xrs(15)}, {start: 2 * DAY, inRaw: xrs(1), outRaw: xrs(20)}];
  const layout = flowLayout(groups, {width: 600, height: 280, formatY: value => value + ' XRS', formatX: group => 'd' + group.start / DAY});
  const {plot, zero, bars} = layout;
  assert.ok(zero > plot.top && zero < plot.bottom, 'the zero line is inside the plot');
  // The larger side reaches its top tick and leaves a line of room above it for the bar's amount;
  // the smaller side only gets the room its longest bar needs.
  assert.ok(layout.yTicks.at(-1).y - plot.top >= 16 && layout.yTicks.at(-1).y - plot.top < 60);
  // With room beside its neighbours, each bar end says its amount: the small sends can be read beside the large receipt.
  assert.deepEqual(bars.map(bar => [bar.inText?.text ?? null, bar.outText?.text ?? null]), [['100 XRS', null], [null, '15 XRS'], ['1 XRS', '20 XRS']]);
  assert.ok(bars[0].inText.y > plot.top && bars[2].outText.y <= plot.bottom + 2, 'the amounts stay inside the plot');
  assert.ok(plot.bottom - zero < (zero - plot.top) / 2);
  assert.ok(layout.yTicks.every(tick => tick.value >= 0), 'no tick is invented below a short side');
  assert.equal(layout.yTicks.find(tick => tick.value === 0).y, zero);
  assert.ok(bars[0].received && !bars[0].sent); assert.ok(!bars[1].received && bars[1].sent); assert.ok(bars[2].received && bars[2].sent);
  // Received stands on the line; sent hangs from it.
  assert.match(bars[0].received, new RegExp(`^M[\\d.]+,${px(zero)}V`)); assert.match(bars[1].sent, new RegExp(`^M[\\d.]+,${px(zero)}V`));
  assert.deepEqual(bars.map(bar => bar.label), ['d0', 'd1', 'd2']);
  // A wallet that only sends has its zero line at the top.
  const sends = flowLayout([{start: 0, inRaw: '0', outRaw: xrs(50)}], {width: 600});
  assert.equal(sends.zero, sends.plot.top);
  // Nothing moved: still a sound, empty plot.
  const still = flowLayout([{start: 0, inRaw: '0', outRaw: '0'}], {width: 600});
  assert.equal(still.zero, still.plot.bottom); assert.deepEqual([still.bars[0].received, still.bars[0].sent], ['', '']);
  // Many narrow bars: the newest always has a label and labels never crowd.
  const many = flowLayout(Array.from({length: 90}, (_, i) => ({start: i * DAY, inRaw: xrs(1), outRaw: '0'})), {width: 400, formatX: () => 'x'});
  assert.equal(many.bars.at(-1).label, 'x'); assert.ok(many.bars.filter(bar => bar.label !== null).length <= 8);
  // Narrow bars carry no amounts (the tooltip has them), and then the larger side ends on its tick.
  assert.ok(many.bars.every(bar => bar.inText === null && bar.outText === null)); assert.equal(many.yTicks.at(-1).y, many.plot.top);
  assert.deepEqual(flowLayout(null).bars, []);
  assert.equal(hangingBarPath(0, 10, 0, 5), ''); assert.match(hangingBarPath(0, 10, 20, 30), /^M0,10V36A4,4 0 0 0 4,40H16A4,4 0 0 0 20,36V10Z$/);
});

test('the calendar keeps its shape, drops the oldest weeks on a narrow screen, and follows the arrow keys', () => {
  const week = (n, counts) => counts.map((count, row) => ({day: `2026-${String(1 + Math.floor((n * 7 + row) / 28)).padStart(2, '0')}-${String(1 + (n * 7 + row) % 28).padStart(2, '0')}`, count: count ?? 0, inRange: count !== null}));
  const calendar = {max: 8, weeks: [week(0, [0, 0, 0, 0, 0, 0, 0]), week(1, [1, 2, 0, 4, 0, 6, 8]), week(2, [3, 0, null, null, null, null, null])]};
  const layout = calendarLayout(calendar, {width: 640});
  assert.equal(layout.weeks, 3); assert.equal(layout.hidden, 0);
  assert.equal(layout.cells.length, 16, 'days outside the range are not drawn');
  assert.deepEqual(layout.cells.filter(cell => cell.column === 1).map(cell => cell.level), [1, 1, 0, 2, 0, 3, 4]);
  assert.ok(layout.cells.every(cell => cell.size === layout.size && cell.size >= 12 && cell.size <= 24));
  assert.ok(layout.months.length >= 1 && layout.months[0].x === layout.gutter);
  // A phone shows the newest weeks only.
  const narrow = calendarLayout({max: 1, weeks: Array.from({length: 26}, (_, n) => week(n % 4, [1, 0, 0, 0, 0, 0, 0]))}, {width: 240});
  assert.ok(narrow.weeks < 26 && narrow.hidden === 26 - narrow.weeks && narrow.width <= 240);
  // Left and right move by a week, up and down by a day; a move off the grid stays put.
  const cells = layout.cells, at = (column, r) => cells.findIndex(cell => cell.column === column && cell.row === r);
  assert.equal(calendarStep('ArrowLeft', at(1, 3), cells), at(0, 3)); assert.equal(calendarStep('ArrowRight', at(1, 0), cells), at(2, 0));
  assert.equal(calendarStep('ArrowRight', at(1, 5), cells), at(1, 5), 'no day there');
  assert.equal(calendarStep('ArrowDown', at(1, 0), cells), at(1, 1)); assert.equal(calendarStep('ArrowUp', at(1, 0), cells), at(1, 0));
  assert.equal(calendarStep('ArrowLeft', -1, cells), cells.length - 1, 'the first key lands on the newest day');
  assert.equal(calendarStep('Home', 5, cells), 0); assert.equal(calendarStep('End', 5, cells), cells.length - 1);
  assert.equal(calendarStep('Escape', 5, cells), -1); assert.equal(calendarStep('Escape', -1, cells), null); assert.equal(calendarStep('a', 5, cells), null);
  assert.equal(calendarStep('ArrowLeft', 0, []), null);
  assert.deepEqual(calendarLayout(null).cells, []);
});

/* ---- the view ----------------------------------------------------------------- */

test('while the history and block times are read the view says how far it is, then draws every chart', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const ui = chartsView({reader: async slot => { await held; return TIMES.get(slot) ?? null; }});
  try {
    assert.match(clean(ui.render()), /^Loading the full history…$/);
    await settle(); await settle();
    const reading = ui.render();
    assert.match(clean(reading), /^Reading block times: 0 of 5$/);
    assert.equal(find(reading, withClass('wallet-charts'))[0].props['aria-busy'], true);
    assert.deepEqual(titles(reading), [], 'no chart is drawn from a half-read history');
    release();
    const tree = await ui.ready();
    assert.deepEqual(titles(tree), ['Balance', 'XRS in and out', 'Activity by day', 'Received from', 'Sent to']);
    assert.deepEqual(ui.asked.feeds, [WALLET]); assert.deepEqual(ui.asked.accounts, [WALLET]);
    assert.equal(ui.asked.timers.length, 0, 'nothing is left waiting once every block time is known');
  } finally { ui.dispose(); }
});

test('the figures, the balance line and the lists match the wallet’s own transactions', async () => {
  const ui = chartsView();
  try {
    const tree = await ui.ready();
    // A young wallet opens on all of its history.
    assert.equal(button(tree, 'All').props['aria-pressed'], true);
    assert.deepEqual(find(tree, withClass('wallet-figures'))[0].children.map(clean),
      ['Lifetime transactions 5 2 received · 3 sent', 'Active for 5 days Since Nov 26, 2026', 'Days active 4 Out of 5 days', 'Longest streak 2 days Nov 26 – Nov 27']);
    // The balance box is there because the transfers account for the balance; its table ends on the current balance.
    const expected = walletInsights({rows: HISTORY, times: slot => TIMES.get(slot), wallet: WALLET, balanceRaw: BALANCE, now: NOW, timeZone: 'UTC', range: 'all'});
    assert.equal(expected.balance.status, 'ready'); assert.equal(expected.balance.points.at(-1).balanceRaw, BALANCE);
    const balance = find(tree, withClass('wallet-balance'))[0];
    assert.equal(find(balance, withClass('wallet-step')).length, 1);
    // Received from: one sender, all of it. Sent to: two parties, the larger first, each linked to its wallet.
    const lists = find(tree, withClass('wallet-parties'));
    assert.deepEqual(lists.map(list => clean(find(list, withClass('chart-title'))[0])), ['Received from', 'Sent to']);
    const sent = find(lists[1], withClass('wallet-party'));
    assert.deepEqual(sent.map(item => find(item, node => node.type === 'Link')[0].props.to), ['/account/' + SHOP, '/account/' + FRIEND]);
    assert.match(clean(sent[0]), /Shop 20 XRS value-of-20000000000 57% 1 transfer$/);
    assert.match(clean(sent[1]), /15 XRS value-of-15000000000 43% 2 transfers$/);
    assert.match(clean(find(lists[0], withClass('wallet-party'))[0]), /101 XRS value-of-101000000000 100% 2 transfers$/);
    // The calendar covers three months whatever the range, so a young wallet still gets a whole grid.
    assert.ok(find(tree, withClass('wallet-day')).length >= 84);
    assert.match(clean(find(tree, withClass('wallet-calendar-key'))[0]), /^Fewer More Busiest day: 2 transactions$/);
    // A figure that stands alone is its own element the page translator leaves alone, with no word beside it.
    for (const figure of find(tree, withClass('wallet-num'))) assert.equal(figure.props.translate, 'no');
    for (const holder of find(tree, node => node.children?.some(withClass('wallet-num'))))
      assert.deepEqual(holder.children.filter(child => typeof child === 'string' && /\p{L}/u.test(child)), [], 'no word is glued to a figure');
    assert.doesNotMatch(clean(tree), /≈|telemetry|[A-Z]{4,}(?<!XRS)/);
  } finally { ui.dispose(); }
});

test('a chart answers the pointer and the keyboard with the same rows, and offers its numbers as a table', async () => {
  const ui = chartsView();
  try {
    let tree = await ui.ready();
    const plot = name => find(find(tree, withClass(name))[0], withClass('chart-plot'))[0];
    const tip = name => find(find(tree, withClass(name))[0], withClass('chart-tip')).map(clean)[0];
    assert.equal(plot('wallet-flow').props.tabIndex, 0); assert.equal(plot('wallet-flow').props.role, 'group');
    assert.equal(tip('wallet-flow'), undefined);
    plot('wallet-flow').props.onKeyDown({key: 'ArrowLeft', preventDefault() {}});
    tree = ui.render();
    assert.equal(tip('wallet-flow'), 'Nov 30, 2026 1 XRS value-of-1000000000 Received 0 XRS value-of-0 Sent +1 XRS Net 1 transaction');
    plot('wallet-flow').props.onKeyDown({key: 'ArrowLeft', preventDefault() {}});
    tree = ui.render();
    assert.equal(tip('wallet-flow'), 'Nov 29, 2026 0 XRS value-of-0 Received 20 XRS value-of-20000000000 Sent −20 XRS Net 1 transaction');
    plot('wallet-flow').props.onKeyDown({key: 'Escape', preventDefault() {}});
    tree = ui.render(); assert.equal(tip('wallet-flow'), undefined);
    // The balance line: the last point is the current balance, with the change that produced it.
    plot('wallet-balance').props.onKeyDown({key: 'End', preventDefault() {}});
    tree = ui.render();
    assert.match(tip('wallet-balance'), /^Nov 30, 2026.* 66 XRS value-of-66000000000 Balance \+1 XRS Change$/);
    plot('wallet-balance').props.onBlur(); tree = ui.render(); assert.equal(tip('wallet-balance'), undefined);
    // The calendar: the first key lands on today.
    plot('wallet-calendar').props.onKeyDown({key: 'ArrowRight', preventDefault() {}});
    tree = ui.render();
    assert.equal(tip('wallet-calendar'), 'Mon, Nov 30, 2026 1 transaction');
    // The same numbers as a table.
    find(tree, node => node.type === 'button' && clean(node) === 'Show table')[0].props.onClick();
    tree = ui.render();
    const table = find(tree, node => node.type === 'table')[0];
    assert.equal(clean(find(table, node => node.type === 'caption')[0]), 'Balance after each transfer, newest first');
    assert.deepEqual(find(table, node => node.type === 'th' && node.props.scope === 'col').map(clean), ['Time', 'Change (XRS)', 'Balance (XRS)']);
    const body = find(table, node => node.type === 'tr').slice(1).map(clean);
    assert.match(body[0], /\+1 66$/); assert.match(body.at(-1), /^Start of this range — 0$/);
  } finally { ui.dispose(); }
});

test('the range scopes the figures, the bars and the lists', async () => {
  // One more transfer, twenty days ago: inside "All", outside "7 days".
  const ui = chartsView({rows: [...HISTORY, row(0, 5, 'in', 3)], times: new Map([...TIMES, [5, NOW - 20 * DAY]]), account: {balance: xrs(69)}});
  try {
    let tree = await ui.ready();
    assert.deepEqual(['7 days', '30 days', '90 days', 'All'].map(label => button(tree, label).props['aria-pressed']), [false, false, false, true]);
    assert.equal(find(tree, withClass('chart-bar-slot')).length, 21, 'one bar slot per day since the first transaction');
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[0]), /^Lifetime transactions 6 3 received · 3 sent$/);
    assert.match(clean(find(find(tree, withClass('wallet-parties'))[0], withClass('wallet-party'))[0]), /104 XRS .* 3 transfers$/);
    button(tree, '7 days').props.onClick();
    tree = await ui.ready(2);
    assert.equal(button(tree, '7 days').props['aria-pressed'], true); assert.equal(button(tree, 'All').props['aria-pressed'], false);
    assert.equal(find(tree, withClass('chart-bar-slot')).length, 7);
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[0]), /^Transactions 5 2 received · 3 sent$/);
    assert.match(clean(find(find(tree, withClass('wallet-parties'))[0], withClass('wallet-party'))[0]), /101 XRS .* 2 transfers$/);
    // "Active for" and the streak describe the wallet, not the range.
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[1]), /^Active for 21 days Since Nov 10, 2026$/);
    // The balance line starts the range at the balance held then: 3 XRS from the older transfer.
    assert.equal(titles(tree)[0], 'Balance');
  } finally { ui.dispose(); }
});

test('the balance box is left out whenever the transfers cannot account for the balance', async () => {
  // A validator earns rewards that no transaction shows.
  for (const account of [{balance: BALANCE, is_validator: true}, {balance: BALANCE, blocks_proposed: 12}, {balance: null}, new Error('offline')]) {
    const ui = chartsView({account});
    try {
      const tree = await ui.ready();
      assert.deepEqual(titles(tree), ['XRS in and out', 'Activity by day', 'Received from', 'Sent to']);
      assert.equal(find(tree, withClass('wallet-balance')).length, 0);
      assert.doesNotMatch(clean(tree), /not available|unavailable|could not/i, 'no empty frame and no apology');
    } finally { ui.dispose(); }
  }
  // An exact balance given as text (the node's own digits) is used as it is.
  const exact = chartsView({account: {balance: '66000000000'}});
  try { assert.equal(titles(await exact.ready())[0], 'Balance'); } finally { exact.dispose(); }
});

test('a block time that cannot be read is said in words, tried again later, and never guessed', async () => {
  const known = new Map(TIMES); known.delete(30); known.delete(40);
  const ui = chartsView({times: known});
  try {
    // The fast retries are stepped through by hand; then the charts go ahead without the two rows.
    let tree = await ui.ready();
    for (let turn = 0; turn < 4 && !titles(tree).length; turn++) { ui.asked.timers.shift()?.run(); tree = await ui.ready(); }
    assert.equal(clean(find(tree, withClass('wallet-charts-note'))[0]), '2 have a block number but no time yet.');
    assert.equal(find(tree, withClass('wallet-balance')).length, 0, 'a balance line with a transfer missing would be wrong');
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[0]), /^Transactions 3 2 received · 1 sent$/);
    // A later quiet read finds them, and the charts are drawn again with everything.
    known.set(30, TIMES.get(30)); known.set(40, TIMES.get(40));
    assert.ok(ui.asked.timers.length >= 1, 'a later read is waiting');
    ui.asked.timers.shift().run();
    tree = await ui.ready();
    assert.equal(find(tree, withClass('wallet-charts-note')).length, 0);
    assert.equal(titles(tree)[0], 'Balance');
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[0]), /^Lifetime transactions 5 /);
  } finally { ui.dispose(); }
});

test('the charts are drawn at once when only a few block times are missing, and the missing ones are read again later', async () => {
  // Sixty transfers in sixty blocks; two of the blocks do not give their time.
  const rows = long(60), known = new Map(rows.map((item, i) => [item.slot, NOW - i * 60_000]));
  known.delete(rows[20].slot); known.delete(rows[41].slot);
  const ui = chartsView({rows, times: known});
  try {
    const tree = await ui.ready(12);
    assert.ok(titles(tree).length > 0, 'drawn without waiting for a retry');
    assert.equal(clean(find(tree, withClass('wallet-charts-note'))[0]), '2 have a block number but no time yet.');
    // What is left waiting is the quiet later read, not a fast retry holding the page back.
    assert.equal(ui.asked.timers.length, 1); assert.ok(ui.asked.timers[0].ms >= 10_000);
    known.set(rows[20].slot, NOW - 20 * 60_000); known.set(rows[41].slot, NOW - 41 * 60_000);
    ui.asked.timers.shift().run();
    assert.equal(find(await ui.ready(12), withClass('wallet-charts-note')).length, 0, 'drawn again once the times arrive');
  } finally { ui.dispose(); }
});

test('an empty wallet, a capped history, a history that is not complete and a failed read each get one plain state', async () => {
  const empty = chartsView({rows: []});
  try {
    const tree = await empty.ready();
    assert.equal(clean(tree), 'This wallet has no transactions'); assert.deepEqual(titles(tree), []);
  } finally { empty.dispose(); }

  // The note names the limit that was used: 300 for rows without a time of their own, 1,000 for rows with one.
  for (const [rows, note] of [[HISTORY, 'These charts use the newest 300 transactions.'], [TIMED, 'These charts use the newest 1,000 transactions.']]) {
    const capped = chartsView({rows, capped: true});
    try { assert.deepEqual(find(await capped.ready(), withClass('wallet-charts-note'))[0].children.map(clean), [note]); } finally { capped.dispose(); }
  }

  // Recent rows from the live node are not a history: no chart is drawn from them.
  const recent = chartsView({mode: 'live'});
  try {
    const tree = await recent.ready();
    assert.equal(clean(tree), 'Charts need this wallet’s full history, which is still updating. Try again'); assert.deepEqual(titles(tree), []);
  } finally { recent.dispose(); }

  let reads = 0;
  const failing = chartsView({collect: async (source, options) => { if (++reads === 1) throw new Error('offline'); return collectActivity(source, options); }});
  try {
    let tree = await failing.ready();
    assert.equal(clean(tree), 'Charts could not be loaded The network could not be reached. Try again');
    assert.equal(find(tree, node => node.props?.role === 'alert').length, 1);
    button(tree, 'Try again').props.onClick();
    tree = await failing.ready();
    assert.equal(titles(tree)[0], 'Balance'); assert.equal(reads, 2);
  } finally { failing.dispose(); }
});

test('the history is read through the shared collector with the row cap, and stops when the view is left', async () => {
  const calls = [];
  let finish;
  const ui = chartsView({collect: (source, options) => { calls.push(options); return new Promise(resolve => { finish = () => resolve({rows: HISTORY, mode: 'archive', capped: false, cancelled: !options.active()}); }); }});
  ui.render(); await settle();
  assert.equal(calls.length, 1); assert.equal(calls[0].cap, UNTIMED_ROW_CAP, 'these rows carry no time'); assert.equal(calls[0].active(), true);
  calls[0].onProgress(300);
  assert.match(clean(ui.render()), /^Loading the full history: 300 transactions so far$/);
  ui.dispose();
  assert.equal(calls[0].active(), false, 'leaving the view stops the walk');
  finish(); await settle();
  assert.deepEqual(titles(ui.render()), []);
});

test('at most 300 transactions are read when the rows carry no time, and 1,000 when they do', async () => {
  // No time on the rows: three pages of a hundred, and one block read for each of the 300.
  let blocks = 0;
  const untimed = paged(long(1200));
  const bare = chartsView({feed: untimed, collect: collectActivity, reader: async slot => { blocks++; return NOW - (2200 - slot) * 60_000; }});
  try {
    const tree = await bare.ready(12);
    assert.deepEqual([...new Set(untimed.asked)], [0, 1, 2], 'the walk stops at the third page');
    assert.equal(blocks, UNTIMED_ROW_CAP);
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[0]), /^Transactions 300 100 received · 200 sent$/);
    assert.deepEqual(find(tree, withClass('wallet-charts-note'))[0].children.map(clean), ['These charts use the newest 300 transactions.']);
  } finally { bare.dispose(); }

  // A time on every row: ten pages, and no block is read at all.
  blocks = 0;
  const timed = paged(long(1200, {withTime: true}));
  const full = chartsView({feed: timed, collect: collectActivity, reader: async () => { blocks++; return null; }});
  try {
    const tree = await full.ready(12);
    assert.deepEqual([...new Set(timed.asked)], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(blocks, 0, 'a row that says when it happened costs no block read');
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[0]), /^Transactions 1,000 /);
    assert.deepEqual(find(tree, withClass('wallet-charts-note'))[0].children.map(clean), ['These charts use the newest 1,000 transactions.']);
    assert.equal(full.asked.timers.length, 0);
  } finally { full.dispose(); }

  // A history short enough to be read whole says nothing about a limit.
  const short = chartsView({feed: paged(long(250)), collect: collectActivity, reader: async slot => NOW - (2200 - slot) * 60_000});
  try {
    const tree = await short.ready(12);
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[0]), /^Lifetime transactions 250 /);
    assert.equal(find(tree, withClass('wallet-charts-note')).length, 0);
  } finally { short.dispose(); }
});

test('recent rows from the live node cost one page and nothing more', async () => {
  let walks = 0, blocks = 0;
  const live = paged(long(1200), [], 'live');
  const ui = chartsView({feed: live, collect: async (...args) => { walks++; return collectActivity(...args); }, reader: async () => { blocks++; return null; }});
  try {
    const tree = await ui.ready();
    assert.equal(clean(tree), 'Charts need this wallet’s full history, which is still updating. Try again');
    assert.deepEqual(live.asked, [0]); assert.equal(walks, 0); assert.equal(blocks, 0); assert.equal(ui.asked.timers.length, 0);
  } finally { ui.dispose(); }
});

test('a wallet whose block times are already known costs no block read', async () => {
  // The resolver is shared by the whole page and keeps what it has learned.
  let blocks = 0;
  const reader = async slot => { blocks++; return TIMES.get(slot) ?? null; };
  const first = chartsView({reader});
  try { await first.ready(); assert.equal(blocks, HISTORY.length); } finally { first.dispose(); }
  const again = mount(React => {
    const views = createWalletViews(React, {kit: {t: value => value}, link: (to, label) => React.createElement('Link', {to}, label),
      feedFor: () => paged(HISTORY), collect: collectActivity, times: first.blockTimes, now: () => NOW, timeZone: 'UTC', api: {account: async () => ({balance: BALANCE})},
      wait: () => 0, cancel: () => {}});
    return () => React.createElement(views.WalletCharts, {address: WALLET});
  });
  try {
    assert.equal(titles(await again.ready())[0], 'Balance');
    assert.equal(blocks, HISTORY.length, 'nothing was read a second time');
  } finally { again.dispose(); }
});

/* ---- the words ---------------------------------------------------------------- */

// Text the page translator may translate: the single text of an element that is not marked translate="no".
// Nothing inside an element marked translate="no" is read, as on the page.
function texts(tree) {
  const out = [];
  (function walk(node) {
    if (!node || typeof node !== 'object' || node.props?.translate === 'no' || /^(?:fiat|name-tag)$/.test(node.props?.className || '')) return;
    if (node.children.length === 1 && typeof node.children[0] === 'string') out.push(node.children[0]);
    node.children.forEach(walk);
  })(tree);
  return out.filter(value => /\p{L}{2}/u.test(value));
}
const only = (node, label) => { assert.ok(node, label); assert.equal(node.children.length, 1, label); assert.equal(typeof node.children[0], 'string', label); assert.notEqual(node.props.translate, 'no', label); return node.children[0]; };

test('a phrase with a number or a date in it is one text, so one pattern translates all of it', async () => {
  for (const entry of PHRASES) assert.match(entry.example, entry.regex);
  const ui = chartsView();
  try {
    let tree = await ui.ready();
    const tiles = find(tree, withClass('wallet-figures'))[0].children, dd = tile => tile.children.filter(node => node.type === 'dd');
    assert.equal(only(dd(tiles[0])[1], 'received and sent'), '2 received · 3 sent');
    assert.equal(only(dd(tiles[1])[0], 'active for'), '5 days');
    // The word and the date are one text; the exact time, the same for every reader, is in its title.
    const since = dd(tiles[1])[1].children[0];
    assert.equal(only(since, 'since'), 'Since Nov 26, 2026'); assert.equal(since.props.title, '2026-11-26 12:00:00 UTC');
    assert.equal(find(tree, node => node.type === 'time').length, 0, 'a time element is read by patterns only, and its date alone is not the whole phrase');
    assert.equal(only(dd(tiles[3])[0], 'longest streak'), '2 days');
    assert.deepEqual(find(tree, withClass('wallet-party-count')).map(node => only(node, 'transfers')), ['2 transfers', '1 transfer', '2 transfers']);
    assert.equal(only(find(tree, withClass('wallet-calendar-busiest'))[0], 'busiest day'), 'Busiest day: 2 transactions');
    // A figure that stands alone stays its own element.
    assert.deepEqual(dd(tiles[0])[0].children.map(node => [node.props.translate, clean(node)]), [['no', '5']]);
    assert.deepEqual(dd(tiles[2])[0].children.map(node => [node.props.translate, clean(node)]), [['no', '4']]);
    assert.deepEqual(dd(tiles[3])[1].children.map(node => [node.props.translate, clean(node)]), [['no', 'Nov 26 – Nov 27']]);
    // In a tooltip the count is one text; an amount is a figure with its name after it.
    const plot = name => find(find(tree, withClass(name))[0], withClass('chart-plot'))[0];
    const tipRows = name => find(find(tree, withClass(name))[0], withClass('chart-tip-row'));
    plot('wallet-flow').props.onKeyDown({key: 'ArrowLeft', preventDefault() {}});
    plot('wallet-calendar').props.onKeyDown({key: 'ArrowLeft', preventDefault() {}});
    tree = ui.render();
    assert.deepEqual(tipRows('wallet-flow').at(-1).children.map(node => node.type), ['strong']);
    assert.equal(only(tipRows('wallet-flow').at(-1).children[0], 'tooltip count'), '1 transaction');
    assert.equal(only(tipRows('wallet-calendar')[0].children[0], 'calendar tooltip'), '1 transaction');
    assert.equal(find(tipRows('wallet-flow')[0], node => node.type === 'strong')[0].props.translate, 'no');
    // What a screen reader hears has the same phrase in it.
    assert.match(clean(find(find(tree, withClass('wallet-flow'))[0], node => node.props?.['aria-live'] === 'polite')[0]), /, \+1 XRS Net, 1 transaction$/);
    assert.match(clean(find(find(tree, withClass('wallet-calendar'))[0], node => node.props?.['aria-live'] === 'polite')[0]), /^Mon, Nov 30, 2026, 1 transaction$/);
  } finally { ui.dispose(); }

  // While reading: each line of progress is one text.
  let finish;
  const loading = chartsView({collect: (source, options) => new Promise(resolve => { finish = options; void resolve; })});
  try {
    loading.render(); await settle();
    const line = () => only(find(loading.render(), withClass('wallet-charts-progress'))[0].children.at(-1), 'progress');
    assert.equal(line(), 'Loading the full history…');
    finish.onProgress(1); assert.equal(line(), 'Loading the full history: 1 transaction so far');
    finish.onProgress(1200); assert.equal(line(), 'Loading the full history: 1,200 transactions so far');
  } finally { loading.dispose(); }
  const held = new Promise(() => {});
  const reading = chartsView({reader: () => held});
  try {
    await reading.ready(3);
    assert.equal(only(find(reading.render(), withClass('wallet-charts-progress'))[0].children.at(-1), 'block times'), 'Reading block times: 0 of 5');
  } finally { reading.dispose(); }
});

test('the numbers inside a phrase are written the reader’s way and still answer to the same pattern', async () => {
  // German for the phrases, as the catalog would hold them: exact strings first, then one pattern for each phrase.
  const translator = createTranslator({strings: new Map([['Active for', 'Aktiv seit'], ['Transactions', 'Transaktionen'], ['1 day', '1 Tag']]), patterns: PHRASES});
  try {
    setNumberLocale('de-DE');
    const german = chartsView({feed: paged(long(1200, {withTime: true})), collect: collectActivity, t: translator.t});
    try {
      const tree = await german.ready(12);
      assert.match(clean(find(tree, withClass('wallet-figures'))[0].children[0]), /^Transaktionen 1\.000 334 erhalten · 666 gesendet$/);
      // A history cut to its newest part cannot say how long the wallet has been active, so that figure is left out.
      assert.equal(find(find(tree, withClass('wallet-figures'))[0], node => node.type === 'dt').map(clean).includes('Aktiv seit'), false);
      assert.deepEqual(find(tree, withClass('wallet-charts-note'))[0].children.map(clean), ['Diese Diagramme zeigen die neuesten 1.000 Transaktionen.']);
      assert.match(clean(find(tree, withClass('wallet-calendar-busiest'))[0]), /^Aktivster Tag: \d+ Transaktionen$/);
      assert.deepEqual([...new Set(find(tree, withClass('wallet-party-count')).map(clean))].length, 2);
      for (const count of find(tree, withClass('wallet-party-count')).map(clean)) assert.match(count, /^\d+ Überweisungen$/);
    } finally { german.dispose(); }
    // The whole history of a younger wallet does say it, as one phrase with its date.
    const young = chartsView({feed: paged(long(40, {withTime: true})), collect: collectActivity, t: translator.t});
    try {
      const facts = find(await young.ready(12), withClass('wallet-figures'))[0].children.filter(Boolean).map(clean);
      assert.match(facts.find(fact => fact.startsWith('Aktiv seit')), /^Aktiv seit (1 Tag|\d+ Tage) Seit \d+\. \S+ 2026$/);
    } finally { young.dispose(); }
    // A narrow space, an apostrophe, a point or no grouping at all: the page translator reads each as the same phrase.
    const seen = new Set();
    for (const locale of ['fr-FR', 'de-CH', 'ru-RU', 'pt-BR', 'en-IN', 'es-ES']) {
      setNumberLocale(locale);
      const ui = chartsView({feed: paged(long(1200, {withTime: true})), collect: collectActivity});
      try {
        const note = only(find(await ui.ready(12), withClass('wallet-charts-note'))[0].children[0], locale);
        assert.equal(note, `These charts use the newest ${new Intl.NumberFormat(locale).format(1000)} transactions.`, locale);
        assert.ok(phrase(note), locale + ': ' + note);
        seen.add(note);
      } finally { ui.dispose(); }
    }
    assert.ok(seen.size >= 4, 'the locales really do write a thousand differently');
  } finally { setNumberLocale('en-US'); }
});

test('every word the view shows is a listed string or one listed phrase', async () => {
  const known = new Set(WALLET_CHART_TEXT), shared = ['Show table', 'Show chart', 'List', 'Charts'];
  const unknown = tree => [...new Set(texts(tree))].filter(value => !known.has(value) && !phrase(value) && !shared.includes(value));
  // The pieces sentences used to be put together from are gone: each sentence is whole.
  for (const piece of ['day', 'days', 'Since', 'received', 'sent', 'transaction', 'transactions', 'transfer', 'transfers', 'Busiest day']) assert.ok(!known.has(piece), piece);
  assert.equal(known.size, WALLET_CHART_TEXT.length, 'no string is listed twice');
  for (const value of WALLET_CHART_TEXT) assert.ok(!/\d{2}|[2-9]/.test(value) || /^(?:7|30|90) days$/.test(value), 'a number other than one belongs to a pattern: ' + value);
  const ui = chartsView();
  try {
    let tree = await ui.ready();
    assert.deepEqual(unknown(tree), []);
    // With every tooltip open, and then with every table shown: only dates are left over, which Intl writes.
    const dates = value => !/^(?:\w{3}, )?\w{3} \d{1,2}, 2026(?:, .*)?$/.test(value);
    for (const [name, key] of [['wallet-balance', 'End'], ['wallet-flow', 'ArrowLeft'], ['wallet-calendar', 'ArrowLeft']])
      find(find(tree, withClass(name))[0], withClass('chart-plot'))[0].props.onKeyDown({key, preventDefault() {}});
    tree = ui.render();
    assert.equal(find(tree, withClass('chart-tip')).length, 3);
    assert.deepEqual(unknown(tree).filter(dates), []);
    for (const show of find(tree, node => node.type === 'button' && clean(node) === 'Show table')) show.props.onClick();
    tree = ui.render();
    assert.equal(find(tree, node => node.type === 'table').length, 3);
    assert.deepEqual(unknown(tree).filter(dates), []);
  } finally { ui.dispose(); }
  // The limit and the rows without a time.
  const known30 = new Map(TIMES); known30.delete(30); known30.delete(40);
  const noted = chartsView({times: known30, capped: true});
  try {
    let tree = await noted.ready();
    for (let turn = 0; turn < 4 && !titles(tree).length; turn++) { noted.asked.timers.shift()?.run(); tree = await noted.ready(); }
    assert.deepEqual(find(tree, withClass('wallet-charts-note'))[0].children.filter(node => typeof node !== 'string').map(node => only(node, 'note')),
      ['These charts use the newest 300 transactions.', '2 have a block number but no time yet.']);
    assert.deepEqual(unknown(tree), []);
  } finally { noted.dispose(); }
});

/* ---- the switch on the wallet page -------------------------------------------- */

const coverage = {chain_id: 'xeris-mainnet-v4', first_slot: 1, tip_slot: 1000, tip_hash: 'b'.repeat(64)};
function walletPage({network = 'mainnet', search = '', importModule, transactions = 2, addressTokens} = {}) {
  const imports = [];
  const archived = n => ({signature: signature(n), slot: 100 + n, signer: WALLET, status: 'confirmed', wire_base64: 'AA==', block_time_ms: NOW - n * 3_600_000,
    instructions: [{index: 0, program_id: '1'.repeat(32), decoded: {type: 'native_transfer', from: WALLET, to: FRIEND, amount_raw: xrs(1)}}]});
  const records = Array.from({length: transactions}, (_, n) => archived(n + 1));
  const client = {network, readiness: async () => ({ready: true, coverage}),
    page: async () => ({data: records, cursor: null, coverage, snapshot_tip: {slot: 1000, hash: 'b'.repeat(64)}}), record: async () => { throw Object.assign(new Error('none'), {code: 'NOT_INDEXED'}); }};
  const api = {accountTransactions: async () => ({data: [], pagination: {total: 0, page: 1, page_size: 25, total_pages: 1}}), block: async () => null, account: async () => ({balance: '0'})};
  const location = {pathname: '/account/' + WALLET, search};
  if (addressTokens) Object.assign(client, {tokenRoutesAvailable: async () => true, addressTokens});
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => location, client, {api, blockTimes: createBlockTimes({minIntervalMs: 0, sleep: async () => {}, readers: []}),
      importModule: path => { imports.push(path); return importModule ? importModule(path) : import('../src/wallet-views.mjs'); }});
    return () => React.createElement(View.AccountActivity, {address: WALLET});
  });
  return {...ui, imports, location};
}
const pressed = tree => find(tree, withClass('wallet-view-switch')).flatMap(group => find(group, node => node.type === 'button')).map(node => [clean(node), node.props['aria-pressed']]);
function withBrowserAddress(href, run) {
  const saved = {location: Object.getOwnPropertyDescriptor(globalThis, 'location'), history: Object.getOwnPropertyDescriptor(globalThis, 'history')};
  const replaced = [];
  Object.defineProperty(globalThis, 'location', {value: {href}, configurable: true, writable: true});
  Object.defineProperty(globalThis, 'history', {value: {state: {idx: 3}, replaceState: (state, unused, url) => replaced.push([state, url])}, configurable: true, writable: true});
  const restore = () => { for (const [name, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; } };
  return Promise.resolve().then(() => run(replaced)).finally(restore);
}

test('a Mainnet wallet offers List and Charts; the charts are fetched only when first opened', async () => {
  const page = walletPage();
  try {
    let tree = await page.ready();
    assert.deepEqual(pressed(tree), [['List', true], ['Charts', false]]);
    assert.equal(find(tree, withClass('wallet-view-switch'))[0].props.role, 'group');
    assert.equal(find(tree, node => node.type === 'h2').map(clean)[0], 'Transactions');
    assert.deepEqual(page.imports, [], 'the list never waits for the charts');
    await withBrowserAddress('https://explorer.example/account/' + WALLET + '?network=mainnet', async replaced => {
      button(tree, 'Charts').props.onClick();
      tree = page.render();
      assert.match(clean(tree), /Loading charts…/);
      tree = await page.ready();
      assert.deepEqual(pressed(tree), [['List', false], ['Charts', true]]);
      assert.deepEqual(page.imports, ['./wallet-views.mjs']);
      assert.equal(find(tree, withClass('wallet-charts')).length, 1);
      // The choice is written into the address in place, keeping what was there.
      assert.deepEqual(replaced, [[{idx: 3}, '/account/' + WALLET + '?network=mainnet&view=charts']]);
      button(tree, 'List').props.onClick();
      tree = await page.ready();
      assert.deepEqual(pressed(tree), [['List', true], ['Charts', false]]);
      assert.equal(find(tree, withClass('wallet-charts')).length, 0);
      assert.equal(replaced.at(-1)[1], '/account/' + WALLET + '?network=mainnet');
      // Opening the charts again does not fetch the module a second time.
      button(tree, 'Charts').props.onClick(); await page.ready();
      assert.deepEqual(page.imports, ['./wallet-views.mjs']);
    });
  } finally { page.dispose(); }
});

test('tokens are one tap from the transaction list and can be linked without losing a filter or reading balances twice', async () => {
  const calls = [], addressTokens = async (address, cursor) => {
    calls.push([address, cursor]);
    return {data: [{token_id: 'xeris_usdc', first_slot: 900, last_slot: 990}], total: 1, counted_through_slot: 1000};
  };
  const page = walletPage({addressTokens});
  try {
    let tree = await page.ready();
    assert.deepEqual(pressed(tree), [['Transactions', true], ['Tokens', false], ['Charts', false]]);
    const panes = value => find(value, n => n.type === 'div' && typeof n.props.hidden === 'boolean').map(n => n.props.hidden);
    assert.deepEqual(panes(tree), [false, true]);
    await withBrowserAddress('https://explorer.example/account/' + WALLET + '?network=mainnet#top', async replaced => {
      button(tree, 'Sent 2').props.onClick();
      tree = await page.ready();
      button(tree, 'Tokens').props.onClick();
      tree = await page.ready();
      assert.deepEqual(pressed(tree), [['Transactions', false], ['Tokens', true], ['Charts', false]]);
      assert.deepEqual(panes(tree), [true, false]);
      assert.equal(replaced.at(-1)[1], '/account/' + WALLET + '?network=mainnet&view=tokens#top');
      button(tree, 'Transactions').props.onClick();
      tree = await page.ready();
      assert.equal(button(tree, 'Sent 2').props['aria-pressed'], true);
      assert.deepEqual(panes(tree), [false, true]);
      assert.equal(replaced.at(-1)[1], '/account/' + WALLET + '?network=mainnet#top');
    });
    assert.deepEqual(calls, [[WALLET, null]]);
  } finally { page.dispose(); }
  const linked = walletPage({addressTokens, search: '?view=tokens'});
  try { assert.deepEqual(pressed(await linked.ready()), [['Transactions', false], ['Tokens', true], ['Charts', false]]); } finally { linked.dispose(); }
  const empty = walletPage({addressTokens: async () => ({data: [], total: 0}), search: '?view=tokens'});
  try { assert.deepEqual(pressed(await empty.ready()), [['List', true], ['Charts', false]]); } finally { empty.dispose(); }
});

test('a link with ?view=charts opens the charts, and Testnet has no Charts view', async () => {
  const linked = walletPage({search: '?network=mainnet&view=charts'});
  try {
    const tree = await linked.ready();
    assert.deepEqual(pressed(tree), [['List', false], ['Charts', true]]); assert.deepEqual(linked.imports, ['./wallet-views.mjs']);
  } finally { linked.dispose(); }
  for (const search of ['?view=other', '?view=', '?views=charts', '']) {
    const page = walletPage({search});
    try { assert.deepEqual(pressed(await page.ready()), [['List', true], ['Charts', false]]); } finally { page.dispose(); }
  }
  // Testnet has no archive, so it has no Charts view, whatever the address asks for.
  const testnet = walletPage({network: 'testnet', search: '?view=charts'});
  try {
    const tree = await testnet.ready();
    assert.deepEqual(pressed(tree), []); assert.deepEqual(testnet.imports, []); assert.equal(find(tree, withClass('wallet-charts')).length, 0);
  } finally { testnet.dispose(); }
});

test('a wallet with nothing to list is not offered charts', async () => {
  const empty = walletPage({transactions: 0});
  try {
    const tree = await empty.ready();
    assert.deepEqual(pressed(tree), []); assert.equal(find(tree, node => node.type === 'button').length, 0);
    assert.match(clean(tree), /This wallet has no transactions/);
  } finally { empty.dispose(); }
  // A link straight to its charts still says the one plain thing.
  const linked = walletPage({transactions: 0, search: '?view=charts'});
  try {
    const tree = await linked.ready();
    assert.deepEqual(pressed(tree), [['List', false], ['Charts', true]]);
    assert.match(clean(find(tree, withClass('wallet-charts'))[0]), /^This wallet has no transactions$/);
  } finally { linked.dispose(); }
});

test('when the charts cannot be loaded the view says so plainly and the list keeps working', async () => {
  let attempts = 0;
  const page = walletPage({search: '?view=charts', importModule: async () => { if (++attempts < 3) throw new Error('offline'); return attempts === 3 ? {} : import('../src/wallet-views.mjs'); }});
  try {
    let tree = await page.ready();
    assert.match(clean(tree), /Charts could not be loaded\. Try again$/);
    assert.equal(find(tree, node => node.props?.role === 'alert').length, 1);
    // A second failure, then a module that is not the charts: still the same plain state.
    for (const expected of [2, 3]) { button(tree, 'Try again').props.onClick(); tree = await page.ready(); assert.equal(attempts, expected); assert.match(clean(tree), /Charts could not be loaded\./); }
    // The list is untouched by any of it.
    await withBrowserAddress('https://explorer.example/account/' + WALLET + '?view=charts', async () => {
      button(tree, 'List').props.onClick();
      tree = await page.ready();
      assert.deepEqual(pressed(tree), [['List', true], ['Charts', false]]);
      assert.equal(find(tree, node => node.type === 'tbody')[0].children.length, 2, 'the two transactions are listed');
      // Back on the charts, another try reaches a module that works.
      button(tree, 'Charts').props.onClick(); tree = await page.ready();
      if (button(tree, 'Try again')) { button(tree, 'Try again').props.onClick(); tree = await page.ready(); }
      assert.equal(attempts, 4); assert.equal(find(tree, withClass('wallet-charts')).length, 1);
    });
  } finally { page.dispose(); }
});

test('the charts stylesheet draws no pill, no stripe and no literal color', () => {
  const css = readFileSync(new URL('../src/styles/82-wallet-charts.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/gi) || [], [], 'every color is a token');
  for (const radius of css.matchAll(/border-radius:([^;}]+)/g)) assert.match(radius[1], /^(?:0|var\(--x-radius(?:-small|-card)?,\d+px\)|[0-3]px)$/, radius[1]);
  assert.doesNotMatch(css, /box-shadow:[^;}]*inset/); assert.doesNotMatch(css, /border-(?:left|right|inline-start|inline-end):\s*[2-9]/);
  assert.doesNotMatch(css, /text-transform:\s*uppercase/);
  const built = readFileSync(new URL('../dist/experience.css', import.meta.url), 'utf8');
  for (const rule of ['.wallet-charts{', '.wallet-party{', '.wallet-day{']) assert.ok(built.includes(rule), 'missing from the built stylesheet: ' + rule);
});

test('a history cut to its newest part draws only the days it covers, and leaves out what only a whole history can say', async () => {
  // 1,200 transfers, one every two hours: the newest 300 reach back 25 days, and the wallet is 100 days old.
  const rows = Array.from({length: 1200}, (_, i) => ({...row(1200 - i, 5000 - i, i % 3 ? 'out' : 'in', 1), timestamp: null}));
  const known = new Map(rows.map((item, i) => [item.slot, NOW - i * 2 * 3_600_000]));
  const ui = chartsView({feed: paged(rows), collect: collectActivity, times: known, account: {balance: xrs(5000)}});
  try {
    let tree = await ui.ready(40);
    assert.deepEqual(find(tree, withClass('wallet-charts-note'))[0].children.map(clean), ['These charts use the newest 300 transactions.']);
    // Nothing that needs the whole history is claimed: no lifetime label, no age, no streak.
    assert.deepEqual(find(find(tree, withClass('wallet-figures'))[0], node => node.type === 'dt').map(clean), ['Transactions']);
    // Ninety days are asked for; the charts reach back only as far as the rows that were read.
    button(tree, '90 days').props.onClick();
    tree = await ui.ready(4);
    assert.match(clean(find(tree, withClass('wallet-figures'))[0].children.find(Boolean)), /^Transactions 300 /);
    const insights = walletInsights({rows: rows.slice(0, 300), times: slot => known.get(slot) ?? null, wallet: WALLET, balanceRaw: xrs(5000), now: NOW, timeZone: 'UTC',
      range: 90, coveredFrom: known.get(rows[299].slot)});
    assert.equal(insights.range.days, 26, 'the range starts on the day of the oldest row read');
    assert.ok(insights.daily.every(day => day.count > 0), 'no empty day is drawn for a time nobody read');
    // The balance line starts at the first transfer read: there is no made-up point at the start of the range.
    assert.ok(insights.balance.points.every(point => point.signature !== null));
    assert.ok(insights.calendar.weeks.flat().filter(day => day.inRange).length <= 26);
    // The same rows as a whole history behave as before.
    const whole = walletInsights({rows: rows.slice(0, 300), times: slot => known.get(slot) ?? null, wallet: WALLET, balanceRaw: xrs(5000), now: NOW, timeZone: 'UTC', range: 90});
    assert.equal(whole.range.days, 90); assert.equal(whole.balance.points[0].signature, null);
  } finally { ui.dispose(); }
});

test('the tiles and the chart headings carry their explanation bubbles', async () => {
  const asked = [];
  const ui = mount(React => {
    const mark = id => { asked.push(id); return React.createElement('span', {className: 'glossary-hint', 'data-id': id}); };
    const views = createWalletViews(React, {
      kit: {t: value => value, Term: ({id, children}) => [children, mark(id)], Hint: ({id}) => mark(id), i18n: {locale: () => 'en-US'}},
      link: (to, label, props) => React.createElement('Link', {to, ...props}, label),
      feedFor: () => ({page: async () => ({rows: HISTORY, mode: 'archive', hasNext: false})}), collect: collectActivity,
      times: createBlockTimes({minIntervalMs: 0, sleep: async () => {}, retryMs: 0, readers: [async slot => TIMES.get(slot) ?? null]}), now: () => NOW, timeZone: 'UTC',
      api: {account: async () => ({balance: BALANCE})}, wait: () => 0, cancel: () => {}});
    return () => React.createElement(views.WalletCharts, {address: WALLET});
  });
  try {
    const tree = await ui.ready(12);
    for (const id of ['lifetime-transactions', 'active-for', 'days-active', 'longest-streak', 'balance-history', 'xrs-in-out', 'activity-calendar']) assert.ok(asked.includes(id), id);
    // A chart's bubble sits beside its heading, never inside it: the heading stays the chart's own name.
    for (const row of find(tree, withClass('chart-title-row'))) {
      assert.equal(find(row.children[0], withClass('glossary-hint')).length, 0);
      assert.equal(find(row, withClass('glossary-hint')).length, 1);
    }
    assert.equal(find(tree, withClass('chart-title-row')).length, 3);
  } finally { ui.dispose(); }
});

/* ---- a wallet's tokens ------------------------------------------------------------ */

const OTHER = 'O' + 'e'.repeat(43);
const TIP = 206_548;
/** A token on the archive's address page: first and last touch. */
const touched = (id, first, last = first) => ({token_id: id, first_slot: first, last_slot: last});
/**
 * A world of tokens: for each, the node's holder list ({rows, complete, total}) and the archive record
 * (supply and pools; `record` adds to or replaces its other parts, which by default say the copies are
 * current: last move before the copy, pool list complete). The node's live supply and reserves are the
 * record's unless `live` says otherwise ({supply, reserves: {pool_id: [reserve_a, reserve_b]}}). Synthetic figures; the guard
 * case has the MVMNT shape (a holder listed with all of the supply while the pool also holds all of it).
 */
const WORLD = {
  tok_held: {meta: {symbol: 'MVMNT', name: 'Movement', decimals: 9}, holders: {rows: [{address: WALLET, balance: '12500000000'}, {address: OTHER, balance: '7500000000'}], complete: true, total: 2},
    supply: '20000000000', pools: []},
  tok_many: {meta: {symbol: 'BIG', name: 'Big', decimals: 0}, holders: {rows: [{address: OTHER, balance: '1'}], complete: false, total: 5000}, supply: '9000', pools: []},
  tok_none: {meta: {symbol: 'GONE', name: 'Gone', decimals: 0}, holders: {rows: [{address: OTHER, balance: '40'}], complete: true, total: 1}, supply: '100',
    pools: [{pool_id: 'pool_gone', token_a: 'tok_none', token_b: 'xrs_native', reserve_a: '60', reserve_b: '5', read_at_slot: TIP, is_active: 1, generation: 1}]},
  tok_guard: {meta: {symbol: 'LP', name: 'Launch', decimals: 0}, holders: {rows: [{address: WALLET, balance: '1000'}], complete: true, total: 1}, supply: '1000',
    pools: [{pool_id: 'pool_lp', token_a: 'tok_guard', token_b: 'xrs_native', reserve_a: '1000', reserve_b: '5', read_at_slot: TIP, is_active: 1, generation: 1}]},
  xeris_usdc: {meta: {symbol: 'xUSDC', name: 'Xeris USD Coin', decimals: 6}, holders: {rows: [{address: WALLET, balance: '2500000'}], complete: true, total: 1}, supply: '35101886',
    pools: [], token: {mint_authority: '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL'}},
  fake_xrs: {meta: {symbol: 'XRS', name: 'Not the coin', decimals: 0}, holders: {rows: [], complete: true, total: 0}, supply: '0', pools: []},
};
function tokensWorld({pages = [[touched('tok_held', 900, 990), touched('tok_many', 800), touched('tok_none', 700), touched('tok_guard', 600), touched('xeris_usdc', 500, 950), touched('fake_xrs', 400)]],
  total = null, answer = null, network = 'mainnet', holdersDelay = 0, archiveMeta = true, deps = {}, launchDayOn = false, money = null, poolsPage = null} = {}) {
  const asked = {pages: [], meta: [], archiveMeta: [], holders: [], records: [], exact: [], pools: [], poolPages: [], inFlight: 0, most: 0};
  // Every node read counts toward the reads in flight at once.
  const nodeRead = async work => {
    asked.inFlight++; asked.most = Math.max(asked.most, asked.inFlight);
    try { await new Promise(resolve => setTimeout(resolve, holdersDelay)); return work(); } finally { asked.inFlight--; }
  };
  const coverage = {tip: {slot: TIP}};
  const history = {network,
    addressTokens: async (address, cursor = null) => {
      asked.pages.push([address, cursor]);
      if (answer) return answer(cursor);
      const index = cursor === null ? 0 : Number(cursor.slice(1));
      return {data: pages[index], next: index + 1 < pages.length ? 'c' + (index + 1) : null, coverage, total: total ?? pages.flat().length, counted_through_slot: TIP};
    },
    tokenRoutesAvailable: async () => true,
    servesLaunchDayRoutes: async () => launchDayOn,
    tokenMeta: async ids => {
      asked.archiveMeta.push(ids);
      if (archiveMeta === 'never') return new Promise(() => {});
      return archiveMeta ? {data: ids.map(id => ({token_id: id, ...WORLD[id].meta, read_at_slot: TIP})), next: null, coverage} : null;
    },
    tokenRecord: async id => {
      asked.records.push(id);
      return {data: {token: {token_id: id, ...WORLD[id].meta, current_supply: WORLD[id].supply, read_at_slot: TIP, generation: 1, ...(WORLD[id].token || {})}, pools: WORLD[id].pools,
        activity: {last_slot: 100, burns_confirmed: 0}, pools_complete: true, pool_count: WORLD[id].pools.length, ...(WORLD[id].record || {})}, next: null,
        coverage: WORLD[id].recordCoverage ?? coverage};
    },
  };
  const api = {
    token: (id, options) => { asked.exact.push([id, options]); return nodeRead(() => WORLD[id] ? {token_id: id, ...WORLD[id].meta, current_supply: WORLD[id].live?.supply ?? WORLD[id].supply} : null); },
    poolState: (poolId, options) => {
      asked.pools.push([poolId, options]);
      return nodeRead(() => {
        const [id, pool] = Object.entries(WORLD).flatMap(([id, entry]) => (entry.pools || []).filter(row => row.pool_id === poolId).map(row => [id, row]))[0] || [];
        if (!pool) return null;
        if (WORLD[id].live?.fail?.includes(poolId)) throw new Error('the node could not be reached');
        const [reserveA, reserveB] = WORLD[id].live?.reserves?.[poolId] ?? [pool.reserve_a, pool.reserve_b];
        return {token_a: pool.token_a, token_b: pool.token_b, reserve_a: reserveA, reserve_b: reserveB, fee_bps: 30, is_active: pool.is_active !== 0,
          ...(WORLD[id].live?.kept?.includes(poolId) ? {stale: true} : {})};
      });
    },
    // The first page of pools: the pools named in `poolsPage` ({ids, stale}), with their live reserves.
    page: (kind, options) => {
      asked.poolPages.push([kind, options]);
      return nodeRead(async () => {
        const rows = [];
        for (const poolId of poolsPage?.ids ?? []) {
          const [id, pool] = Object.entries(WORLD).flatMap(([id, entry]) => (entry.pools || []).filter(row => row.pool_id === poolId).map(row => [id, row]))[0] || [];
          const [reserveA, reserveB] = WORLD[id].live?.reserves?.[poolId] ?? [pool.reserve_a, pool.reserve_b];
          rows.push({pool_id: poolId, token_a: pool.token_a, token_b: pool.token_b, reserve_a: reserveA, reserve_b: reserveB, fee_bps: 30, is_active: pool.is_active !== 0});
        }
        return {rows, next: null, total: rows.length, ...(poolsPage?.stale ? {stale: true} : {})};
      });
    },
    // As the real one: the archive's names first, else exact reads three at a time.
    tokenMeta: async (ids, {archive} = {}) => {
      asked.meta.push(ids);
      const found = archive ? await archive(ids) : null;
      if (found) return new Map(found.data.map(row => [row.token_id, row]));
      const out = new Map();
      let next = 0;
      await Promise.all(Array.from({length: 3}, async () => { while (next < ids.length) { const id = ids[next++]; const row = await api.token(id, {optional: true}); if (row) out.set(id, row); } }));
      return out;
    },
    holdersPage: (id, options) => {
      asked.holders.push([id, options]);
      return nodeRead(() => {
        if (!WORLD[id]?.holders) throw new Error('the node could not be reached');
        return {next: null, stopped: false, ...WORLD[id].holders};
      });
    },
  };
  const ui = mount(React => {
    const views = createWalletViews(React, {
      kit: {t: value => value, useMoney: () => money,
        // As the real one: a value through a pool, or a sum, is refused while the XRS price is out of date.
        Fiat: props => (props.via || props.parts) && money?.snapshot().priceStale ? props.fallback ?? null
          : React.createElement('span', {className: 'fiat', 'data-usd': props.usdMicros ?? null, 'data-raw': props.raw ?? null, 'data-pool': props.via?.pool ?? null,
            'data-quote': props.via?.quote ?? null, 'data-parts': props.parts ? `${props.parts.xrsRaw}|${props.parts.usdMicros}` : null}, (props.prefix ?? '') + 'value'),
        Hint: ({id}) => React.createElement('span', {className: 'glossary-hint', 'data-id': id}),
        Term: ({id, children}) => React.createElement('span', {'data-term': id}, children)},
      link: (to, label, props) => React.createElement('Link', {to, ...props}, label),
      feedFor: () => ({page: async () => ({rows: [], mode: 'archive', hasNext: false})}), collect: collectActivity, times: createBlockTimes({readers: []}),
      api, history, network, ...deps});
    return () => React.createElement(views.WalletTokens, {address: WALLET});
  });
  return {...ui, asked};
}
const tokenRowsOf = tree => find(find(tree, node => node.type === 'tbody')[0], node => node.type === 'tr');
const cellOf = (row, label) => row.children.find(node => node.props['data-label'] === label);

test('a wallet\'s tokens: names by the shared rules, balances only from complete holder lists that add up, values for the network\'s own tokens', async () => {
  setNumberLocale('en-US');
  const ui = tokensWorld();
  try {
    const tree = await ui.ready(16);
    const section = find(tree, withClass('wallet-tokens'))[0];
    assert.equal(section.type, 'section'); assert.equal(section.props['aria-labelledby'], 'wallet-tokens-title');
    assert.equal(clean(find(section, node => node.type === 'h2')[0]), 'Tokens');
    assert.equal(find(section, withClass('glossary-hint'))[0].props['data-id'], 'wallet-tokens');
    assert.equal(clean(find(section, withClass('wallet-tokens-lede'))[0]), 'Tokens this wallet has received, sent or burned.');
    assert.equal(clean(find(section, withClass('wallet-tokens-count'))[0]), 'Lifetime tokens: 6');
    assert.equal(clean(find(section, withClass('wallet-tokens-through'))[0]), 'Counted up to block 206,548.');
    assert.deepEqual(find(section, node => node.type === 'th').map(clean), ['Token', 'Balance now', 'Value', 'Last moved']);
    const rows = tokenRowsOf(section);
    // In the archive's order (first touch, newest first), each linked to its page.
    assert.deepEqual(rows.map(row => find(cellOf(row, 'Token'), node => node.type === 'Link')[0].props.to),
      ['/token/tok_held', '/token/tok_many', '/token/tok_none', '/token/tok_guard', '/token/xeris_usdc', '/token/fake_xrs']);
    const [held, many, none, guard, usdc, fake] = rows;
    // A complete list that adds up: the wallet's balance in whole tokens; its value needs a pool, which a list does not read.
    assert.equal(clean(cellOf(held, 'Token')), 'MVMNT');
    assert.equal(clean(cellOf(held, 'Balance now')), '12.5');
    assert.match(clean(cellOf(held, 'Value')), /—/);
    // A list that is not complete: a dash that says why, never 0.
    const tooMany = find(cellOf(many, 'Balance now'), withClass('wallet-token-missing'))[0];
    assert.equal(tooMany.props.title, 'Too many holders to look this up here.');
    assert.equal(clean(cellOf(many, 'Balance now')), '— Too many holders to look this up here.');
    assert.equal(ui.asked.records.includes('tok_many'), false, 'no record is read for a list that cannot give a balance');
    // A complete list without the wallet: 0, and only then.
    assert.equal(clean(cellOf(none, 'Balance now')), '0');
    // MVMNT's shape: the holder and the pool each hold all of the supply. The guard's sentence, no balance.
    assert.equal(find(cellOf(guard, 'Balance now'), withClass('wallet-token-missing'))[0].props.title,
      'The network\'s list of holders for this token adds up to more than exists, so the balances are not shown.');
    assert.doesNotMatch(clean(cellOf(guard, 'Balance now')), /1,000/);
    // The network's own token: the Xeris list's words from its record, its balance, and its value as dollars.
    assert.equal(clean(cellOf(usdc, 'Token')), 'xUSDC Made by the Xeris network');
    assert.equal(clean(cellOf(usdc, 'Balance now')), '2.5');
    assert.equal(find(cellOf(usdc, 'Value'), withClass('fiat'))[0].props['data-usd'], '2500000');
    // A user token calling itself XRS: its ID follows the symbol, and it gets no Xeris words.
    assert.equal(clean(cellOf(fake, 'Token')), 'XRS fake_xrs');
    // When each was last moved: its block, linked.
    assert.deepEqual(find(cellOf(usdc, 'Last moved'), node => node.type === 'Link').map(node => [node.props.to, clean(node)]), [['/block/950', 'Block 950']]);
    assert.equal(find(cellOf(held, 'Token'), node => node.type === 'bdi')[0].props.translate, 'no');
    // Reads: one archive page, one names read (through the archive), one holder read of at most 100 rows per token, 3 at a time.
    assert.deepEqual(ui.asked.pages, [[WALLET, null]]);
    assert.equal(ui.asked.meta.length, 1); assert.deepEqual(ui.asked.archiveMeta, [['tok_held', 'tok_many', 'tok_none', 'tok_guard', 'xeris_usdc', 'fake_xrs']]);
    assert.equal(ui.asked.holders.length, 6);
    assert.ok(ui.asked.holders.every(([, options]) => options.limit === 100 && options.optional === true));
    assert.ok(ui.asked.most <= 3, 'at most three holder reads at once: ' + ui.asked.most);
    // The archive's own figures settle every complete list but the guard's: only that one reads the node's supply and pool.
    assert.deepEqual(ui.asked.exact.map(([id]) => id), ['tok_guard']);
    assert.deepEqual(ui.asked.pools.map(([id]) => id), ['pool_lp']);
  } finally { ui.dispose(); }
});

test('ten tokens a page cost at most ten holder reads, three at a time, and pages follow the archive\'s cursor', async () => {
  setNumberLocale('en-US');
  for (let index = 0; index < 12; index++) WORLD['tok_p' + index] = {meta: {symbol: 'P' + index, name: 'P', decimals: 0}, holders: {rows: [], complete: true, total: 0}, supply: '0', pools: []};
  const first = Array.from({length: 10}, (_, index) => touched('tok_p' + index, 1000 - index)), second = [touched('tok_p10', 10), touched('tok_p11', 5)];
  const ui = tokensWorld({pages: [first, second], total: 1001, holdersDelay: 2});
  try {
    let tree = await ui.ready(40);
    for (let turn = 0; turn < 20 && ui.asked.holders.length < 10; turn++) tree = await ui.ready(4);
    assert.equal(ui.asked.holders.length, 10); assert.ok(ui.asked.most > 1 && ui.asked.most <= 3, String(ui.asked.most));
    assert.equal(clean(find(tree, withClass('wallet-tokens-count'))[0]), 'Lifetime tokens: more than 1,000');
    let pager = find(tree, withClass('wallet-tokens-pager'))[0];
    assert.deepEqual(find(pager, node => node.type === 'button').map(clean), ['Next'], 'no Previous on the first page');
    button(pager, 'Next').props.onClick();
    // While the next page is read, the page before stays, marked busy.
    tree = ui.render();
    assert.equal(tokenRowsOf(tree).length, 10); assert.equal(find(tree, withClass('wallet-tokens-wrap'))[0].props['aria-busy'], true);
    tree = await ui.ready(20);
    assert.deepEqual(ui.asked.pages, [[WALLET, null], [WALLET, 'c1']], 'the second page is asked for by the archive\'s own cursor');
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Token'))), ['P10', 'P11']);
    pager = find(tree, withClass('wallet-tokens-pager'))[0];
    assert.deepEqual(find(pager, node => node.type === 'button').map(clean), ['Previous']);
    assert.deepEqual(find(pager, node => node.type === 'span').map(clean).filter(Boolean), ['Page 2']);
    button(pager, 'Previous').props.onClick();
    tree = await ui.ready(20);
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Token'))).slice(0, 2), ['P0', 'P1']);
  } finally { ui.dispose(); for (let index = 0; index < 12; index++) delete WORLD['tok_p' + index]; }
});

test('the section is left out on Testnet, without the archive\'s token tables, and for a wallet with no tokens; it says so while counting', async () => {
  // Testnet: not even asked.
  let ui = tokensWorld({network: 'testnet'});
  try { const tree = await ui.ready(); assert.equal(find(tree, withClass('wallet-tokens')).length, 0); assert.deepEqual(ui.asked.pages, []); } finally { ui.dispose(); }
  // The archive has no token routes, or could not answer: null, and nothing is shown or read further.
  ui = tokensWorld({answer: () => null});
  try {
    const tree = await ui.ready();
    assert.equal(find(tree, withClass('wallet-tokens')).length, 0); assert.equal(clean(tree), '');
    assert.deepEqual(ui.asked.holders, []); assert.deepEqual(ui.asked.meta, []);
  } finally { ui.dispose(); }
  // No tokens at all.
  ui = tokensWorld({pages: [[]], total: 0});
  try { assert.equal(find(await ui.ready(), withClass('wallet-tokens')).length, 0); } finally { ui.dispose(); }
  // Still being counted: it says so, and nothing else is read.
  ui = tokensWorld({answer: () => ({notReady: {through: 100, tip: 200}})});
  try {
    const tree = await ui.ready();
    assert.equal(clean(find(tree, withClass('wallet-tokens-state'))[0]), 'This wallet\'s tokens are still being counted.');
    assert.equal(find(tree, node => node.type === 'table').length, 0); assert.deepEqual(ui.asked.holders, []);
  } finally { ui.dispose(); }
});

test('while the archive is counting a wallet\'s tokens it is asked again, waiting longer each time and only while the page is shown', async () => {
  setNumberLocale('en-US');
  let calls = 0;
  const timers = [], listeners = new Set();
  const doc = {visibilityState: 'visible', addEventListener: (name, run) => { if (name === 'visibilitychange') listeners.add(run); },
    removeEventListener: (name, run) => listeners.delete(run)};
  const deps = {doc, wait: (run, ms) => { const timer = {run, ms, cancelled: false}; timers.push(timer); return timer; }, cancel: timer => { timer.cancelled = true; }};
  // Counting for five answers, then the wallet's page.
  // The second ask is answered by hand, so the page can be seen while it is still waiting.
  let release = null;
  const ui = tokensWorld({deps, answer: () => {
    const answer = ++calls <= 5 ? {notReady: {through: 100, tip: 200}}
      : {data: [touched('tok_held', 900)], next: null, coverage: {tip: {slot: TIP}}, total: 1, counted_through_slot: TIP};
    return calls === 2 ? new Promise(resolve => { release = () => resolve(answer); }) : answer;
  }});
  const waits = () => timers.filter(timer => COUNTING_RETRY_MS.includes(timer.ms) && !timer.cancelled);
  const fire = async () => { const timer = waits().at(-1); timers.splice(timers.indexOf(timer), 1); timer.run(); return ui.ready(); };
  const sentence = tree => find(tree, withClass('wallet-tokens-state')).map(clean);
  try {
    let tree = await ui.ready();
    assert.deepEqual(sentence(tree), ['This wallet\'s tokens are still being counted.']);
    assert.deepEqual(waits().map(timer => timer.ms), [15_000]);
    // While the archive is asked again, the sentence stays and the section does not go away.
    tree = await fire();
    assert.equal(calls, 2); assert.equal(typeof release, 'function');
    assert.deepEqual(sentence(tree), ['This wallet\'s tokens are still being counted.'], 'the sentence stays while the archive is asked again');
    assert.equal(find(tree, withClass('wallet-tokens')).length, 1);
    assert.deepEqual(waits().map(timer => timer.ms), []);
    release();
    tree = await ui.ready();
    assert.equal(calls, 2); assert.deepEqual(sentence(tree), ['This wallet\'s tokens are still being counted.']);
    assert.deepEqual(waits().map(timer => timer.ms), [30_000]);
    // A wait that ends while the page is hidden asks nothing until the page is shown again.
    doc.visibilityState = 'hidden';
    tree = await fire();
    assert.equal(calls, 2); assert.equal(listeners.size, 1); assert.deepEqual(sentence(tree), ['This wallet\'s tokens are still being counted.']);
    for (const run of [...listeners]) run();
    await ui.ready(); assert.equal(calls, 2, 'still hidden');
    doc.visibilityState = 'visible';
    for (const run of [...listeners]) run();
    tree = await ui.ready();
    assert.equal(calls, 3); assert.equal(listeners.size, 0);
    assert.deepEqual(waits().map(timer => timer.ms), [60_000]);
    await fire(); assert.deepEqual(waits().map(timer => timer.ms), [120_000]);
    await fire(); assert.deepEqual(waits().map(timer => timer.ms), [120_000], 'then every two minutes');
    tree = await fire();
    for (let turn = 0; turn < 10 && !tokenRowsOf(tree)?.length; turn++) tree = await ui.ready(4);
    assert.equal(calls, 6);
    assert.deepEqual(sentence(tree), []);
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Token'))), ['MVMNT']);
    assert.deepEqual(waits(), [], 'nothing is asked again once the archive has answered');
  } finally { ui.dispose(); }
  assert.ok(timers.every(timer => timer.cancelled || !COUNTING_RETRY_MS.includes(timer.ms)));
});

test('a later page that cannot be read says so with Try again; a holder read that fails gives a dash, never 0', async () => {
  setNumberLocale('en-US');
  let failing = true;
  WORLD.nowhere_token = {meta: {symbol: 'NOW', name: 'Nowhere', decimals: 0}, holders: null, supply: '1', pools: []};
  const ui = tokensWorld({answer: cursor => cursor === null ? {data: [touched('tok_held', 900), touched('nowhere_token', 800)], next: 'c1', coverage: {tip: {slot: TIP}}, total: 3}
    : failing ? null : {data: [touched('tok_none', 10)], next: null, coverage: {tip: {slot: TIP}}, total: 3}});
  try {
    let tree = await ui.ready(16);
    assert.equal(clean(cellOf(tokenRowsOf(tree)[1], 'Balance now')), '— Not available right now');
    assert.equal(find(tree, withClass('wallet-tokens-through')).length, 0, 'no block line when the answer gives none');
    button(find(tree, withClass('wallet-tokens-pager'))[0], 'Next').props.onClick();
    tree = await ui.ready(12);
    const alert = find(tree, node => node.props?.role === 'alert')[0];
    assert.equal(clean(alert), 'Tokens could not be loaded The network could not be reached. Try again First');
    failing = false;
    button(alert, 'Try again').props.onClick();
    tree = await ui.ready(12);
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Token'))), ['GONE']);
  } finally { ui.dispose(); delete WORLD.nowhere_token; }
});

test('a later page whose cursor the archive refuses for good leads back to the first page', async () => {
  setNumberLocale('en-US');
  // After the chain changed, the archive refuses every cursor it gave before: the client answers null.
  const ui = tokensWorld({answer: cursor => cursor === null ? {data: [touched('tok_held', 900)], next: 'c1', coverage: {tip: {slot: TIP}}, total: 2} : null});
  try {
    let tree = await ui.ready(16);
    button(find(tree, withClass('wallet-tokens-pager'))[0], 'Next').props.onClick();
    tree = await ui.ready(12);
    let alert = find(tree, node => node.props?.role === 'alert')[0];
    button(alert, 'Try again').props.onClick();
    tree = await ui.ready(12);
    alert = find(tree, node => node.props?.role === 'alert')[0];
    assert.ok(alert, 'the same cursor is refused again');
    button(alert, 'First').props.onClick();
    tree = await ui.ready(16);
    assert.equal(find(tree, node => node.props?.role === 'alert').length, 0);
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Token'))), ['MVMNT']);
    assert.deepEqual(ui.asked.pages.map(([, cursor]) => cursor), [null, 'c1', 'c1', null]);
    assert.deepEqual(find(find(tree, withClass('wallet-tokens-pager'))[0], node => node.type === 'button').map(clean), ['Next'], 'back on the first page');
  } finally { ui.dispose(); }
  // The first page has nowhere earlier to go: when it cannot be read, the section is left out.
  const first = tokensWorld({answer: () => { throw new Error('unreachable'); }});
  try {
    const tree = await first.ready(12);
    assert.equal(find(tree, node => node.props?.role === 'alert').length, 0, 'a first page that cannot be read leaves the section out');
  } finally { first.dispose(); }
});

test('when the archive\'s copies do not add up, the node\'s live supply and reserves decide, and only they give the guard\'s sentence', async () => {
  setNumberLocale('en-US');
  const POOL = {pool_id: 'pool_bought', token_a: 'tok_bought', token_b: 'xrs_native', reserve_a: '1000', reserve_b: '5', read_at_slot: TIP, is_active: 1, generation: 1};
  // At the archive's read the pool held all 1,000; since then the wallet bought 100 from it.
  WORLD.tok_bought = {meta: {symbol: 'BUY', name: 'Bought', decimals: 0}, holders: {rows: [{address: WALLET, balance: '100'}], complete: true, total: 1}, supply: '1000',
    pools: [POOL], live: {reserves: {pool_bought: ['900', '6']}}};
  // Since the archive's read, 500 more were issued to the wallet.
  WORLD.tok_minted = {meta: {symbol: 'MINT', name: 'Minted', decimals: 0}, holders: {rows: [{address: WALLET, balance: '500'}, {address: OTHER, balance: '1000'}], complete: true, total: 2},
    supply: '1000', pools: [], live: {supply: '1500'}};
  const ui = tokensWorld({pages: [[touched('tok_bought', 900), touched('tok_minted', 800), touched('tok_guard', 700)]]});
  try {
    const tree = await ui.ready(24);
    const [bought, minted, guard] = tokenRowsOf(tree);
    assert.equal(clean(cellOf(bought, 'Balance now')), '100');
    assert.equal(clean(cellOf(minted, 'Balance now')), '500');
    // Live figures that do not add up still say so.
    assert.equal(find(cellOf(guard, 'Balance now'), withClass('wallet-token-missing'))[0].props.title,
      'The network\'s list of holders for this token adds up to more than exists, so the balances are not shown.');
    assert.ok(ui.asked.exact.some(([id]) => id === 'tok_bought'), 'the supply is read from the node');
    assert.deepEqual(ui.asked.pools.map(([id]) => id).sort(), ['pool_bought', 'pool_lp']);
  } finally { ui.dispose(); delete WORLD.tok_bought; delete WORLD.tok_minted; }
});

test('a pool that cannot be read live, or a kept copy of one, leaves a plain dash and no guard sentence', async () => {
  const record = {data: {token: {token_id: 'tok_x', current_supply: '1000', read_at_slot: TIP}, pools: [{pool_id: 'p1', token_a: 'tok_x', token_b: 'xrs_native', reserve_a: '5000', reserve_b: '1'}]}, coverage: {tip: {slot: TIP}}};
  const holders = {rows: [{address: WALLET, balance: '100'}], complete: true, total: 1, next: null};
  const base = {holdersPage: async () => holders, token: async id => ({token_id: id, current_supply: '1000'})};
  for (const poolState of [async () => { throw new Error('busy'); }, async () => null,
    async () => ({token_a: 'tok_x', token_b: 'xrs_native', reserve_a: '5000', reserve_b: '1', stale: true})]) {
    const answer = await walletTokenBalance({api: {...base, poolState}, history: {tokenRecord: async () => record}, address: WALLET, tokenId: 'tok_x'});
    assert.equal(answer.state, 'unknown');
  }
  // No live supply: undecided too.
  const answer = await walletTokenBalance({api: {...base, token: async () => null, poolState: async () => null}, history: {tokenRecord: async () => ({...record, data: {...record.data, pools: []}})}, address: WALLET, tokenId: 'tok_x'});
  assert.equal(answer.state, 'unknown');
});

test('"Too many holders" only when the read shows more than one read holds; any other short list is a plain dash', async () => {
  const history = {tokenRecord: async () => null};
  const state = async page => (await walletTokenBalance({api: {holdersPage: async () => page}, history, address: WALLET, tokenId: 'tok_x'})).state;
  const two = [{address: OTHER, balance: '1'}, {address: WALLET, balance: '2'}];
  assert.equal(await state({rows: two, total: 3, next: null, complete: false}), 'unknown', 'rows short of the count with no next page');
  assert.equal(await state({rows: two, total: null, next: null, complete: false}), 'unknown', 'no count');
  assert.equal(await state({rows: two, total: 2, next: null, complete: false, stopped: true}), 'unknown', 'a read that was stopped');
  assert.equal(await state({rows: two, total: 5000, next: null, complete: false}), 'too-many');
  assert.equal(await state({rows: two, total: null, next: OTHER, complete: false}), 'too-many');
  // On the page: a plain dash with no title.
  setNumberLocale('en-US');
  WORLD.tok_short = {meta: {symbol: 'SHORT', name: 'Short', decimals: 0}, holders: {rows: two, complete: false, total: 3}, supply: '10', pools: []};
  const ui = tokensWorld({pages: [[touched('tok_short', 900)]]});
  try {
    const cell = cellOf(tokenRowsOf(await ui.ready(16))[0], 'Balance now');
    assert.equal(find(cell, withClass('wallet-token-missing'))[0].props.title, undefined);
    assert.equal(clean(cell), '— Not available right now');
  } finally { ui.dispose(); delete WORLD.tok_short; }
});

test('a token on the Xeris list keeps its words when it has too many holders to look up, and only it costs a record read', async () => {
  setNumberLocale('en-US');
  const saved = WORLD.xeris_usdc;
  const rows = Array.from({length: 100}, (_, index) => ({address: 'H' + String(index).padStart(43, 'a'), balance: '1'}));
  WORLD.xeris_usdc = {...saved, holders: {rows, complete: false, total: 400, next: rows[99].address}};
  const ui = tokensWorld({pages: [[touched('xeris_usdc', 500, 950), touched('tok_many', 800)]]});
  try {
    const [usdc, many] = tokenRowsOf(await ui.ready(16));
    assert.equal(clean(cellOf(usdc, 'Token')), 'xUSDC Made by the Xeris network');
    assert.equal(find(cellOf(usdc, 'Balance now'), withClass('wallet-token-missing'))[0].props.title, 'Too many holders to look this up here.');
    assert.equal(find(cellOf(usdc, 'Value'), withClass('fiat')).length, 0, 'no value without a balance');
    // A token not on the list reads nothing more than its holders.
    assert.equal(clean(cellOf(many, 'Token')), 'BIG');
    assert.deepEqual(ui.asked.records, ['xeris_usdc']); assert.deepEqual(ui.asked.exact, []);
  } finally { ui.dispose(); WORLD.xeris_usdc = saved; }
  // The answer itself: the state stays 'too-many', with the record's row and tip for the words; a record that is
  // not the token's own, or that cannot be read, gives no row.
  const page = {holdersPage: async () => ({rows, complete: false, total: 400, next: 'x'})};
  const record = {data: {token: {token_id: 'xeris_usdc', symbol: 'xUSDC', decimals: 6}}, coverage: {tip: {slot: TIP}}};
  assert.deepEqual(await walletTokenBalance({api: page, history: {tokenRecord: async () => record}, address: WALLET, tokenId: 'xeris_usdc'}),
    {state: 'too-many', token: record.data.token, tipSlot: TIP});
  for (const tokenRecord of [async () => ({...record, data: {token: {token_id: 'other'}}}), async () => { throw new Error('busy'); }, async () => null])
    assert.deepEqual(await walletTokenBalance({api: page, history: {tokenRecord}, address: WALLET, tokenId: 'xeris_usdc'}), {state: 'too-many'});
  // A failed holder read of a listed token still names it; for a token not on the list, nothing more is read.
  const failed = {holdersPage: async () => { throw new Error('offline'); }};
  assert.equal((await walletTokenBalance({api: failed, history: {tokenRecord: async () => record}, address: WALLET, tokenId: 'xeris_usdc'})).token, record.data.token);
  let reads = 0;
  for (const api of [page, failed]) {
    const answer = await walletTokenBalance({api, history: {network: 'mainnet', tokenRecord: async () => { reads++; return record; }}, address: WALLET, tokenId: 'tok_x'});
    assert.equal(answer.token, undefined);
  }
  assert.equal(reads, 0);
});

test('when the archive cannot name the tokens, the node\'s name reads and the balance reads never run more than three at once', async () => {
  setNumberLocale('en-US');
  for (let index = 0; index < 10; index++) WORLD['tok_q' + index] = {meta: {symbol: 'Q' + index, name: 'Q', decimals: 0}, holders: {rows: [{address: OTHER, balance: '1'}], complete: true, total: 1}, supply: '1', pools: []};
  const ui = tokensWorld({pages: [Array.from({length: 10}, (_, index) => touched('tok_q' + index, 1000 - index))], archiveMeta: false, holdersDelay: 3});
  try {
    let tree = await ui.ready(40);
    for (let turn = 0; turn < 40 && tokenRowsOf(tree).some(row => !/^0$/.test(clean(cellOf(row, 'Balance now')))); turn++) tree = await ui.ready(4);
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Token'))), Array.from({length: 10}, (_, index) => 'Q' + index), 'named by the node\'s exact reads');
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Balance now'))), Array(10).fill('0'));
    assert.ok(ui.asked.most <= HOLDER_READS_AT_ONCE, 'node reads at once: ' + ui.asked.most);
  } finally { ui.dispose(); for (let index = 0; index < 10; index++) delete WORLD['tok_q' + index]; }
});

test('when the archive is slow to name the tokens, the node names them after the shared deadline', async () => {
  setNumberLocale('en-US');
  const waits = [];
  // The deadline's timer runs at once here, and says how long it was set for.
  const timers = {wait: (run, ms) => { waits.push(ms); return setTimeout(run, 0); }, cancel: id => clearTimeout(id)};
  const ui = tokensWorld({pages: [[touched('tok_held', 900), touched('tok_none', 700)]], archiveMeta: 'never', deps: timers});
  try {
    let tree = await ui.ready(16);
    for (let turn = 0; turn < 20 && clean(cellOf(tokenRowsOf(tree)[0], 'Token')) !== 'MVMNT'; turn++) tree = await ui.ready(4);
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Token'))), ['MVMNT', 'GONE'], 'named by the node\'s exact reads');
    assert.deepEqual(ui.asked.archiveMeta, [['tok_held', 'tok_none']], 'the archive was asked once');
    assert.ok(waits.includes(ARCHIVE_META_WAIT_MS), 'the names wait at most ' + ARCHIVE_META_WAIT_MS + ' ms: ' + waits);
  } finally { ui.dispose(); }
});

test('a page with neither wXRS nor xUSDC has no Value column, rather than a column of dashes', async () => {
  setNumberLocale('en-US');
  const ui = tokensWorld({pages: [[touched('tok_held', 900), touched('tok_none', 700)]]});
  try {
    const tree = await ui.ready(16);
    assert.deepEqual(find(tree, node => node.type === 'th').map(clean), ['Token', 'Balance now', 'Last moved']);
    assert.equal(find(tree, node => node.props?.['data-label'] === 'Value').length, 0);
    assert.match(find(tree, withClass('wallet-tokens-table'))[0].props.className, /\bis-unvalued\b/);
  } finally { ui.dispose(); }
  // The list of valued tokens is the one tokenAmount() values.
  for (const [id, decimals] of [['xrs_native', 9], ['xeris_usdc', 6]]) {
    assert.ok(VALUED_TOKENS.includes(id));
    assert.ok(tokenAmount('1', id, {token_id: id, symbol: 'S', name: 'N', decimals}, {network: 'mainnet'}).worth, id);
  }
  assert.equal(VALUED_TOKENS.length, 2);
});

test('the Value heading explains a money value, not a pool\'s sale value, which this column never shows', async () => {
  const ui = tokensWorld();
  try {
    const tree = await ui.ready(16);
    const heading = find(tree, node => node.type === 'th')[2];
    assert.equal(clean(heading), 'Value');
    assert.deepEqual(find(heading, node => node.props?.['data-term']).map(node => node.props['data-term']), ['fiat-value']);
  } finally { ui.dispose(); }
});

test('every word of the Tokens section is a listed string or a phrase a pattern answers', async () => {
  setNumberLocale('en-US');
  const known = new Set(WALLET_TOKEN_TEXT), patterns = [/^Lifetime tokens: \d[\d,]*$/, /^Lifetime tokens: more than \d[\d,]*$/, /^Counted up to block \d[\d,]*\.$/, /^Block \d[\d,]*$/, /^Page \d[\d,]*$/];
  for (const value of WALLET_TOKEN_TEXT) assert.doesNotMatch(value, /\d/, value);
  const ui = tokensWorld();
  try {
    const tree = await ui.ready(16);
    const unknown = [...new Set(texts(tree))].filter(value => !known.has(value) && !patterns.some(rule => rule.test(value)));
    assert.deepEqual(unknown, []);
    // A symbol never sits inside a phrase: each is its own element marked translate="no".
    for (const node of find(tree, node => node.type === 'bdi')) assert.equal(node.props.translate, 'no');
  } finally { ui.dispose(); }
});

test('a page of ten tokens whose archive figures add up reads no token and no pool from the node', async () => {
  setNumberLocale('en-US');
  const ids = Array.from({length: 10}, (_, index) => 'tok_a' + index);
  ids.forEach((id, index) => {
    // Each with a pool holding part of it; the wallet holds some of the even ones, none of the odd ones.
    const pools = [{pool_id: 'pool_a' + index, token_a: 'xrs_native', token_b: id, reserve_a: '5', reserve_b: '300', read_at_slot: TIP, is_active: 1, generation: 1},
      {pool_id: 'pool_b' + index, token_a: id, token_b: 'xeris_usdc', reserve_a: '200', reserve_b: '7', read_at_slot: TIP, is_active: 1, generation: 1}];
    WORLD[id] = {meta: {symbol: 'A' + index, name: 'A', decimals: 0}, supply: '1000', pools,
      holders: {rows: index % 2 ? [{address: OTHER, balance: '500'}] : [{address: WALLET, balance: String(10 + index)}, {address: OTHER, balance: '480'}], complete: true, total: index % 2 ? 1 : 2}};
  });
  const ui = tokensWorld({pages: [ids.map((id, index) => touched(id, 1000 - index))], holdersDelay: 2});
  try {
    let tree = await ui.ready(40);
    for (let turn = 0; turn < 40 && ui.asked.holders.length < 10; turn++) tree = await ui.ready(4);
    tree = await ui.ready(8);
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Balance now'))), ['10', '0', '12', '0', '14', '0', '16', '0', '18', '0']);
    assert.equal(ui.asked.holders.length, 10); assert.equal(ui.asked.records.length, 10);
    assert.equal(ui.asked.exact.length, 0, 'no exact token read');
    assert.equal(ui.asked.pools.length, 0, 'no pool read');
    assert.ok(ui.asked.most <= HOLDER_READS_AT_ONCE, 'node reads at once: ' + ui.asked.most);
  } finally { ui.dispose(); ids.forEach(id => delete WORLD[id]); }
});

test('a token whose archive figures do not add up makes exactly its live reads, then shows the balance, the guard\'s sentence or a dash', async () => {
  const record = (pools, extra = {}) => ({data: {token: {token_id: 'tok_x', current_supply: '1000', read_at_slot: TIP}, pools, activity: {last_slot: 10}, pools_complete: true, ...extra},
    coverage: {tip: {slot: TIP}}});
  const pool = id => ({pool_id: id, token_a: 'tok_x', token_b: 'xrs_native', reserve_a: '600', reserve_b: '1'});
  const four = [pool('p1'), pool('p2'), pool('p3'), pool('p4')];
  const holders = {rows: [{address: WALLET, balance: '100'}], complete: true, total: 1, next: null};
  const run = async ({live = {}, pools = four, extra} = {}) => {
    const asked = {exact: 0, pools: []};
    const api = {holdersPage: async () => holders,
      token: async id => { asked.exact++; return live.token === undefined ? {token_id: id, current_supply: live.supply ?? '1000'} : live.token; },
      poolState: async id => {
        asked.pools.push(id);
        const given = live.pool?.(id);
        return given !== undefined ? given : {token_a: 'tok_x', token_b: 'xrs_native', reserve_a: live.reserves?.[id] ?? '600', reserve_b: '1'};
      }};
    const answer = await walletTokenBalance({api, history: {tokenRecord: async () => record(pools, extra)}, address: WALLET, tokenId: 'tok_x'});
    return {state: answer.state, raw: answer.raw, ...asked};
  };
  // The copies say 100 + 3 × 600 > 1,000. Since then the pools have paid most of it out: live, it adds up.
  assert.deepEqual(await run({live: {reserves: {p1: '100', p2: '100', p3: '100'}}}), {state: 'held', raw: '100', exact: 1, pools: ['p1', 'p2', 'p3']});
  // Live, it still does not add up: the guard's sentence.
  assert.deepEqual(await run(), {state: 'guard', raw: undefined, exact: 1, pools: ['p1', 'p2', 'p3']});
  // A live read missing, failed or a kept copy: a plain dash, never the guard's sentence on the copies alone.
  assert.deepEqual(await run({live: {token: null}}), {state: 'unknown', raw: undefined, exact: 1, pools: []});
  assert.deepEqual(await run({live: {token: {token_id: 'tok_x', current_supply: '9000', stale: true}}}), {state: 'unknown', raw: undefined, exact: 1, pools: []});
  assert.deepEqual(await run({live: {pool: id => id === 'p2' ? null : undefined}}), {state: 'unknown', raw: undefined, exact: 1, pools: ['p1', 'p2']});
  assert.deepEqual(await run({live: {pool: id => id === 'p1' ? {token_a: 'tok_x', token_b: 'xrs_native', reserve_a: '1', reserve_b: '1', stale: true} : undefined}}),
    {state: 'unknown', raw: undefined, exact: 1, pools: ['p1']});
  // A copied pool row that does not say which side is the token: the copies cannot decide.
  assert.deepEqual(await run({pools: [{pool_id: 'p1', reserve_a: '1', reserve_b: '1'}], live: {pool: () => ({token_a: 'tok_x', token_b: 'xrs_native', reserve_a: '1', reserve_b: '1'})}}),
    {state: 'held', raw: '100', exact: 1, pools: ['p1']});
});

test('copies that may be older than a burn or a pool trade never pass an overstated list: the live figures decide', async () => {
  // The holder list says 900 while only 600 exist now: 300 were burned after the archive copied the supply of 1,000.
  const holders = {rows: [{address: WALLET, balance: '400'}, {address: OTHER, balance: '500'}], complete: true, total: 2, next: null};
  const run = async data => {
    const asked = {exact: 0, pools: 0};
    const api = {holdersPage: async () => holders, token: async id => { asked.exact++; return {token_id: id, current_supply: '600'}; },
      poolState: async () => { asked.pools++; return {token_a: 'tok_x', token_b: 'xrs_native', reserve_a: '50', reserve_b: '1'}; }};
    const answer = await walletTokenBalance({api, history: {tokenRecord: async () => ({data: {token: {token_id: 'tok_x', current_supply: '1000', read_at_slot: 500}, pools: [], ...data}})},
      address: WALLET, tokenId: 'tok_x'});
    return {state: answer.state, ...asked};
  };
  // A move after the copy (here the burn): the copies are not used, and the live figures catch it.
  assert.deepEqual(await run({activity: {last_slot: 600}, pools_complete: true}), {state: 'guard', exact: 1, pools: 0});
  assert.deepEqual(await run({activity: {last_slot: 500}, pools_complete: true}), {state: 'guard', exact: 1, pools: 0}, 'a move in the very block of the copy');
  // Moves not known to be counted: no activity and no complete pool list.
  assert.deepEqual(await run({activity: null, pools_complete: false}), {state: 'guard', exact: 1, pools: 0});
  // A listed pool copied before the token's newest pool event (the pool list is not complete): live, pools included.
  assert.deepEqual(await run({activity: {last_slot: 10}, pools_complete: false,
    pools: [{pool_id: 'p1', token_a: 'tok_x', token_b: 'xrs_native', reserve_a: '50', reserve_b: '1'}]}), {state: 'guard', exact: 1, pools: 1});
  // Nothing since the copies: they decide alone (and here the list fits the copied 1,000).
  assert.deepEqual(await run({activity: {last_slot: 10}, pools_complete: true}), {state: 'held', exact: 0, pools: 0});
  // archiveFiguresCurrent itself.
  const token = {token_id: 'tok_x', read_at_slot: 500}, pool = {pool_id: 'p1'};
  assert.equal(archiveFiguresCurrent({token: {token_id: 'xrs_native', read_at_slot: 500}, pools: [], activity: {last_slot: 10}, pools_complete: true}), true,
    'wrapped XRS: its wraps and unwraps are counted as its issues and burns');
  assert.equal(archiveFiguresCurrent({token: {token_id: 'xrs_native', read_at_slot: 500}, pools: [], activity: {last_slot: 500}, pools_complete: true}), false,
    'wrapped XRS: a wrap or unwrap in the block of the copy or later');
  assert.equal(archiveFiguresCurrent({token, pools: [], activity: {last_slot: 499}, pools_complete: false}), true, 'no pool listed, nothing moved since');
  assert.equal(archiveFiguresCurrent({token, pools: [], activity: {last_slot: null}}), true);
  assert.equal(archiveFiguresCurrent({token, pools: [], activity: null, pools_complete: true}), true, 'counted moves, none of them');
  assert.equal(archiveFiguresCurrent({token, pools: [pool], activity: {last_slot: 499}, pools_complete: true}), true);
  assert.equal(archiveFiguresCurrent({token, pools: [pool], activity: {last_slot: 499}, pools_complete: false}), false);
  assert.equal(archiveFiguresCurrent({token, pools: [], activity: {last_slot: 500}}), false);
  assert.equal(archiveFiguresCurrent({token, pools: [], activity: null}), false);
  assert.equal(archiveFiguresCurrent({token, pools: [], activity: {last_slot: '499'}}), false);
  assert.equal(archiveFiguresCurrent({token: {token_id: 'tok_x'}, pools: [], activity: {last_slot: 1}}), false, 'a copy with no slot');
  assert.equal(archiveFiguresCurrent(null), false);
});

test('when every token of a page needs its live figures, the node still never has more than three reads in flight', async () => {
  setNumberLocale('en-US');
  const ids = Array.from({length: 10}, (_, index) => 'tok_l' + index);
  ids.forEach((id, index) => {
    // The copied reserve is from before the pool paid out; live, the pool holds only what the list leaves.
    const pools = [{pool_id: 'pool_l' + index, token_a: id, token_b: 'xrs_native', reserve_a: '2000', reserve_b: '5', read_at_slot: TIP, is_active: 1, generation: 1}];
    WORLD[id] = {meta: {symbol: 'L' + index, name: 'L', decimals: 0}, supply: '1000', pools, live: {reserves: {['pool_l' + index]: ['500', '5']}},
      holders: {rows: [{address: WALLET, balance: '100'}, {address: OTHER, balance: '400'}], complete: true, total: 2}};
  });
  const ui = tokensWorld({pages: [ids.map((id, index) => touched(id, 1000 - index))], holdersDelay: 3});
  try {
    let tree = await ui.ready(40);
    for (let turn = 0; turn < 60 && tokenRowsOf(tree).some(row => clean(cellOf(row, 'Balance now')) !== '100'); turn++) tree = await ui.ready(4);
    assert.deepEqual(tokenRowsOf(tree).map(row => clean(cellOf(row, 'Balance now'))), Array(10).fill('100'));
    assert.deepEqual(ui.asked.exact.map(([id]) => id).sort(), [...ids].sort(), 'one exact read each');
    assert.deepEqual(ui.asked.pools.map(([id]) => id).sort(), ids.map((_, index) => 'pool_l' + index).sort(), 'one pool read each');
    assert.ok(ui.asked.most > 1 && ui.asked.most <= HOLDER_READS_AT_ONCE, 'node reads at once: ' + ui.asked.most);
  } finally { ui.dispose(); ids.forEach(id => delete WORLD[id]); }
});

test('a kept copy of the token record, however its figures look, never stands in for the live figures', async () => {
  // A visitor's browser kept the record when 1,000 existed; 300 were burned since, and the archive cannot be reached now.
  const holders = {rows: [{address: WALLET, balance: '400'}, {address: OTHER, balance: '500'}], complete: true, total: 2, next: null};
  const run = async coverage => {
    const asked = {exact: 0};
    const api = {holdersPage: async () => holders, token: async id => { asked.exact++; return {token_id: id, current_supply: '600'}; }, poolState: async () => null};
    const record = {data: {token: {token_id: 'tok_x', current_supply: '1000', read_at_slot: 500}, pools: [], activity: {last_slot: 10}, pools_complete: true}, coverage};
    const answer = await walletTokenBalance({api, history: {tokenRecord: async () => record}, address: WALLET, tokenId: 'tok_x'});
    return {state: answer.state, ...asked};
  };
  assert.deepEqual(await run({tip: {slot: 500}, stale: true, snapshot_age_ms: 3 * 86_400_000}), {state: 'guard', exact: 1});
  // The same figures in a fresh answer from the archive decide alone.
  assert.deepEqual(await run({tip: {slot: 500}}), {state: 'held', exact: 0});
});

test('wrapped XRS is settled on the archive\'s copy like any token, and an unwrap counted after the copy sends it to the live supply', async () => {
  // Copied at 1,000 at block 500; the list holds 900.
  const holders = {rows: [{address: WALLET, balance: '400'}, {address: OTHER, balance: '500'}], complete: true, total: 2, next: null};
  const run = async lastSlot => {
    let exact = 0;
    // A wallet unwrapped 300 at block 550, so 700 exist now.
    const api = {holdersPage: async () => holders, token: async id => { exact++; return {token_id: id, current_supply: '700'}; }, poolState: async () => null};
    const record = {data: {token: {token_id: 'xrs_native', current_supply: '1000', read_at_slot: 500}, pools: [], activity: {last_slot: lastSlot}, pools_complete: true},
      coverage: {tip: {slot: 600}}};
    const answer = await walletTokenBalance({api, history: {tokenRecord: async () => record}, address: WALLET, tokenId: 'xrs_native'});
    return {state: answer.state, exact};
  };
  // No wrap or unwrap counted since the copy: the copy decides, with no node read.
  assert.deepEqual(await run(400), {state: 'held', exact: 0});
  // The unwrap at block 550 is counted as a burn of wXRS: the live supply decides, and the list is too large for it.
  assert.deepEqual(await run(550), {state: 'guard', exact: 1});
});

test('a supply or another holder\'s balance that cannot be read leaves the balance undecided, never shown', async () => {
  const run = async ({supply = '1000', other = '500', copied = '1000'} = {}) => {
    const holders = {rows: [{address: WALLET, balance: '100'}, {address: OTHER, balance: other}], complete: true, total: 2, next: null};
    const api = {holdersPage: async () => holders, token: async id => ({token_id: id, current_supply: supply}), poolState: async () => null};
    // Moved after the copy: the live supply decides.
    const record = {data: {token: {token_id: 'tok_x', current_supply: copied, read_at_slot: 500}, pools: [], activity: {last_slot: 550}, pools_complete: true},
      coverage: {tip: {slot: 600}}};
    return (await walletTokenBalance({api, history: {tokenRecord: async () => record}, address: WALLET, tokenId: 'tok_x'})).state;
  };
  assert.equal(await run(), 'held');
  assert.equal(await run({supply: null}), 'unknown', 'a live supply of null');
  assert.equal(await run({supply: 'abc'}), 'unknown', 'a live supply that is not a number');
  assert.equal(await run({other: 'x'}), 'unknown', 'another holder\'s balance that is not a number');
  assert.equal(await run({supply: null, copied: null}), 'unknown', 'neither the copy nor the live supply readable');
});

/* ---- what a wallet's tokens would fetch now ------------------------------------------------ */

// The XRS price: $0.01, as raw xUSDC per raw XRS.
const XRS_QUOTE = {numerator: '10000', denominator: '1000000000'};
const priced = ({stale = false, available = true} = {}) => ({snapshot: () => ({available, priceStale: stale}), xrsQuote: () => available ? XRS_QUOTE : null});
const poolOf = (id, a, b, reserveA, reserveB, extra = {}) => ({pool_id: id, token_a: a, token_b: b, reserve_a: reserveA, reserve_b: reserveB, read_at_slot: TIP, is_active: 1, generation: 1, ...extra});
const XRS_SIDE = n => String(BigInt(n) * 1_000_000_000n), USDC_SIDE = n => String(BigInt(n) * 1_000_000n);
// Tokens a wallet holds, each with a complete holder list that adds up on the archive's copies (synthetic figures).
const VALUE_WORLD = {
  tok_snack: {meta: {symbol: 'SNACK', name: 'Snack', decimals: 0}, holders: {rows: [{address: WALLET, balance: '100'}, {address: OTHER, balance: '500'}], complete: true, total: 2},
    supply: '1000', pools: [poolOf('pool_snack', 'tok_snack', 'xrs_native', '400', XRS_SIDE(5000))]},
  tok_dolr: {meta: {symbol: 'DOLR', name: 'Dollar', decimals: 0}, holders: {rows: [{address: WALLET, balance: '100'}, {address: OTHER, balance: '600'}], complete: true, total: 2},
    supply: '1000', pools: [poolOf('pool_dolr', 'xeris_usdc', 'tok_dolr', USDC_SIDE(2000), '300')]},
  // Two pools: 3,000 wXRS, and 1,500 xUSDC (150,000 XRS at $0.01), which is the larger and prices it.
  tok_twin: {meta: {symbol: 'TWIN', name: 'Twin', decimals: 0}, holders: {rows: [{address: WALLET, balance: '100'}, {address: OTHER, balance: '600'}], complete: true, total: 2},
    supply: '1000', pools: [poolOf('pool_twin_x', 'tok_twin', 'xrs_native', '200', XRS_SIDE(3000)), poolOf('pool_twin_u', 'tok_twin', 'xeris_usdc', '100', USDC_SIDE(1500))]},
  // Testnet's shape: the holders add up to 1.9 times the supply.
  tok_odd: {meta: {symbol: 'ODD', name: 'Odd Sums', decimals: 0}, holders: {rows: [{address: WALLET, balance: '1000'}, {address: OTHER, balance: '900'}], complete: true, total: 2},
    supply: '1000', pools: [poolOf('pool_odd', 'tok_odd', 'xrs_native', '400', XRS_SIDE(5000))]},
  tok_copy: {meta: {symbol: 'wXRS', name: 'Wrapped XRS', decimals: 0}, holders: {rows: [{address: WALLET, balance: '50'}, {address: OTHER, balance: '50'}], complete: true, total: 2},
    supply: '1000', pools: [poolOf('pool_copy', 'tok_copy', 'xrs_native', '900', XRS_SIDE(900000))]},
  tok_dust: {meta: {symbol: 'DUST', name: 'Dust', decimals: 0}, holders: {rows: [{address: WALLET, balance: '1'}], complete: true, total: 1},
    supply: '1000000000000001', pools: [poolOf('pool_dust', 'tok_dust', 'xrs_native', '1000000000000000', XRS_SIDE(1000))]},
  tok_lost: {meta: {symbol: 'LOST', name: 'Lost', decimals: 0}, holders: {rows: [{address: WALLET, balance: '10'}, {address: OTHER, balance: '10'}], complete: true, total: 2},
    supply: '100', pools: [poolOf('pool_lost', 'tok_lost', 'xrs_native', '80', XRS_SIDE(5000))], live: {fail: ['pool_lost']}},
  tok_shut: {meta: {symbol: 'SHUT', name: 'Shut', decimals: 0}, holders: {rows: [{address: WALLET, balance: '10'}], complete: true, total: 1},
    supply: '100', pools: [poolOf('pool_shut', 'tok_shut', 'xrs_native', '90', XRS_SIDE(5000), {is_active: 0})]},
};
const VALUE_PAGE = ['tok_snack', 'tok_dolr', 'tok_twin', 'tok_odd', 'tok_copy', 'tok_dust', 'tok_lost', 'tok_shut', 'tok_held', 'tok_none', 'xeris_usdc'];
function valuesWorld(options = {}, ids = VALUE_PAGE) {
  const {world = {}, ...rest} = options;
  Object.assign(WORLD, VALUE_WORLD, world);
  const ui = tokensWorld({pages: [ids.map((id, index) => touched(id, 1000 - index))], launchDayOn: true, money: priced(), ...rest});
  return {...ui, dispose: () => { ui.dispose(); for (const id of [...Object.keys(VALUE_WORLD), ...Object.keys(world)]) delete WORLD[id]; }};
}
// Until every value is in: the line under the table says so meanwhile.
async function valued(ui, turns = 60) {
  let tree = await ui.ready(16);
  for (let turn = 0; turn < turns && find(tree, withClass('wallet-tokens-adding')).length; turn++) tree = await ui.ready(4);
  return tree;
}
const valueCell = (tree, symbol) => cellOf(tokenRowsOf(tree).find(row => clean(cellOf(row, 'Token')).split(' ')[0] === symbol), 'Value');
const dashOf = cell => find(cell, withClass('wallet-token-missing'))[0];
const fiatOf = cell => find(cell, withClass('fiat'))[0];

test('every row a pool can price gets what the pool would pay for the whole balance, and every other row a dash that says why', async () => {
  setNumberLocale('en-US');
  const ui = valuesWorld();
  try {
    const tree = await valued(ui);
    const section = find(tree, withClass('wallet-tokens'))[0];
    assert.deepEqual(find(section, node => node.type === 'th').map(clean), ['Token', 'Balance now', 'Value', 'Last moved']);
    // The Value heading explains a sale value now; Last moved carries its own bubble.
    assert.deepEqual(find(section, node => node.props?.['data-term']).map(node => node.props['data-term']), ['token-value', 'last-moved']);
    assert.deepEqual(find(find(section, withClass('wallet-tokens-lede'))[0], node => node.type === 'span').map(clean),
      ['Tokens this wallet has received, sent or burned.', 'Tokens bought in a launch or in a pool are not listed yet.']);
    // What each pool would pay after its fee, never balance × price.
    const sale = (id, pool) => saleValue({...VALUE_WORLD[id].pools.find(row => row.pool_id === pool), fee_bps: 30, is_active: true}, id, VALUE_WORLD[id].holders.rows[0].balance);
    for (const [symbol, id, pool] of [['SNACK', 'tok_snack', 'pool_snack'], ['DOLR', 'tok_dolr', 'pool_dolr'], ['TWIN', 'tok_twin', 'pool_twin_u']]) {
      const money = fiatOf(valueCell(tree, symbol));
      assert.deepEqual([money.props['data-pool'], money.props['data-raw'], money.props['data-quote'], clean(money)],
        [pool, sale(id, pool).quoteRaw, sale(id, pool).quote, 'About value'], symbol);
    }
    assert.equal(fiatOf(valueCell(tree, 'SNACK')).props['data-raw'], '1000000000000', '1,000 wXRS for 100 against 400 in the pool, not 1,250 at its price');
    // The network's own token: its balance as dollars, with the same word.
    assert.deepEqual([fiatOf(valueCell(tree, 'xUSDC')).props['data-usd'], clean(fiatOf(valueCell(tree, 'xUSDC')))], ['2500000', 'About value']);
    // Each dash, with its reason in its title and in words a screen reader hears.
    const reasons = [['ODD', VALUE_DASH.unknown], ['wXRS', VALUE_DASH.copy], ['DUST', VALUE_DASH.nothing], ['LOST', VALUE_DASH.unread],
      ['SHUT', NO_PRICE_TEXT.closed], ['MVMNT', NO_PRICE_TEXT['no-pool']], ['GONE', VALUE_DASH.zero]];
    for (const [symbol, words] of reasons) {
      const cell = valueCell(tree, symbol);
      assert.equal(dashOf(cell).props.title, words, symbol); assert.equal(clean(cell), '— ' + words, symbol);
      assert.equal(find(cell, withClass('fiat')).length, 0, symbol);
      // The reason is a line of its own, seen on a phone's card where no title shows; a balance that is not known
      // says why once, under the Balance dash, and its Value dash stays bare there.
      const shown = find(cell, withClass('wallet-token-reason')).map(clean);
      assert.deepEqual(shown, words === VALUE_DASH.unknown ? [] : [words], symbol);
    }
    const odd = tokenRowsOf(tree).find(row => clean(cellOf(row, 'Token')).split(' ')[0] === 'ODD');
    assert.equal(find(cellOf(odd, 'Balance now'), withClass('wallet-token-reason')).length, 1, 'the unknown balance says why under its own dash');
    assert.doesNotMatch(clean(section), /\$0\.00/);
    // Under the table: the total of the five values shown, where it comes from, and how many rows that hold something show none.
    const total = find(section, withClass('wallet-tokens-total'))[0];
    assert.equal(total.props.role, 'status'); assert.equal(total.props['aria-live'], 'polite');
    const sum = find(total, withClass('fiat'))[0];
    assert.equal(sum.props['data-parts'], `1000000000000|${500_000_000 + 750_000_000 + 2_500_000}`);
    assert.equal(clean(sum), 'Value of the tokens listed on this page: about value');
    assert.equal(clean(find(total, withClass('wallet-tokens-source'))[0]), MANY_PROVENANCE);
    assert.equal(clean(find(total, withClass('wallet-tokens-unvalued'))[0]), 'Tokens on this page with no value shown: 6');
    assert.equal(find(total, withClass('wallet-tokens-adding')).length, 0);
    // The total sits under the table, never above it.
    const order = section.children.map(node => String(node.props?.className || ''));
    assert.ok(order.findIndex(name => name.includes('wallet-tokens-wrap')) < order.findIndex(name => name.includes('wallet-tokens-total')));
    // Reads: the look-alike's pool, the zero row and the unknown balance read nothing; one pools page, then each pool once.
    assert.deepEqual(ui.asked.poolPages.map(([kind, options]) => [kind, options.limit, options.optional]), [['pools', 25, true]]);
    const later = ui.asked.pools.map(([id]) => id).filter(id => id !== 'pool_odd');
    assert.deepEqual(later.sort(), ['pool_dolr', 'pool_dust', 'pool_lost', 'pool_shut', 'pool_snack', 'pool_twin_u', 'pool_twin_x']);
    assert.ok(ui.asked.pools.every(([, options]) => options.optional === true));
    assert.equal(ui.asked.pools.some(([id]) => id === 'pool_copy'), false);
  } finally { ui.dispose(); }
});

test('while values are read the cells wait and the line under the table says it is adding up', async () => {
  setNumberLocale('en-US');
  const ui = valuesWorld({holdersDelay: 5}, ['tok_snack', 'tok_dolr']);
  try {
    let tree = await ui.ready(2);
    assert.equal(clean(find(tree, withClass('wallet-tokens-adding'))[0]), 'Adding up the value of the tokens on this page…');
    assert.equal(find(valueCell(tree, 'SNACK'), withClass('wallet-token-waiting')).length, 1);
    assert.equal(find(tree, withClass('wallet-tokens-value')).length, 0);
    tree = await valued(ui);
    assert.equal(find(tree, withClass('wallet-tokens-adding')).length, 0);
    assert.equal(fiatOf(valueCell(tree, 'DOLR')).props['data-raw'], '500000000');
  } finally { ui.dispose(); }
});

test('a token whose balance took the live figures is valued from the pools already read, none read twice, and the archive\'s reserves are never used', async () => {
  setNumberLocale('en-US');
  // The archive's copy of the pool holds a thousand times what the pool holds now: the copies do not add up, so the
  // balance check reads the pool live, and the value comes from that same live read.
  const world = {tok_live: {meta: {symbol: 'LIVE', name: 'Live', decimals: 0}, holders: {rows: [{address: WALLET, balance: '100'}], complete: true, total: 1},
    supply: '1000', pools: [poolOf('pool_live', 'tok_live', 'xrs_native', '900000', XRS_SIDE(5000))], live: {reserves: {pool_live: ['900', XRS_SIDE(5000)]}}}};
  const ui = valuesWorld({world}, ['tok_live', 'xeris_usdc']);
  try {
    const tree = await valued(ui);
    const live = {token_a: 'tok_live', token_b: 'xrs_native', reserve_a: '900', reserve_b: XRS_SIDE(5000), fee_bps: 30, is_active: true};
    assert.equal(fiatOf(valueCell(tree, 'LIVE')).props['data-raw'], saleValue(live, 'tok_live', '100').quoteRaw);
    assert.deepEqual(ui.asked.pools.map(([id]) => id), ['pool_live'], 'read once, by the balance check');
    assert.deepEqual(ui.asked.poolPages, [], 'nothing left to read, so no pools page');
  } finally { ui.dispose(); }
});

test('the page reads at most ten pools for its values, whole rows only, and later rows that fit still get theirs', () => {
  const held = (pools, live = new Map()) => ({state: 'held', raw: '5', record: {pools: pools.map(pool => ({pool_id: pool})), pools_complete: true, pool_count: pools.length}, live});
  const rows = Array.from({length: 12}, (_, index) => ({token_id: 'tok_c' + index}));
  const balances = new Map(rows.map((row, index) => [row.token_id, held(['pool_c' + index])]));
  const plan = planPriceReads(rows, balances);
  assert.equal(WALLET_PRICE_READS, 10);
  assert.deepEqual([...plan.values()].map(entry => entry.skip ?? entry.reads.length), [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 'cap', 'cap']);
  assert.deepEqual([...plan.keys()], rows.map(row => row.token_id), 'in page order');
  // A row with three pools that does not fit is skipped; the one-pool row after it still fits.
  balances.set('tok_three', held(['p1', 'p2', 'p3'])); balances.set('tok_one', held(['p4']));
  const second = planPriceReads([...rows.slice(0, 8), {token_id: 'tok_three'}, {token_id: 'tok_one'}], balances);
  assert.deepEqual(second.get('tok_three'), {skip: 'cap'});
  assert.deepEqual(second.get('tok_one'), {reads: ['p4'], candidates: ['p4']});
  // Pools the balance check already read live cost nothing; the other reasons read nothing either.
  balances.set('tok_read', held(['p5', 'p6'], new Map([['p5', {}]])));
  balances.set('xeris_usdc', {state: 'held', raw: '5', record: {pools: []}});
  balances.set('tok_zero', {state: 'zero'}); balances.set('tok_unknown', {state: 'guard'}); balances.set('tok_bare', {state: 'held', raw: '5'});
  balances.set('tok_copy', held(['p7']));
  const others = planPriceReads(['tok_read', 'xeris_usdc', 'tok_zero', 'tok_unknown', 'tok_bare', 'tok_copy'].map(token_id => ({token_id})), balances,
    {lookalike: id => id === 'tok_copy'});
  assert.deepEqual(Object.fromEntries([...others].map(([id, entry]) => [id, entry.skip ?? entry.reads])),
    {tok_read: ['p6'], xeris_usdc: 'network', tok_zero: 'zero', tok_unknown: 'unknown', tok_bare: 'no-record', tok_copy: 'copy'});
  // Without a fresh XRS price nothing is planned.
  assert.equal(planPriceReads(rows, balances, {priced: false}).size, 0);
  // The candidates: the record's first three pools, then a finished launch's pool while there is room.
  assert.deepEqual(priceCandidates({pools: [{pool_id: 'a'}, {pool_id: 'b'}], launch: {finalized: true, dex_pool_id: 'c'}}, 'tok'), ['a', 'b', 'c']);
  assert.deepEqual(priceCandidates({pools: [{pool_id: 'a'}, {pool_id: 'b'}, {pool_id: 'c'}, {pool_id: 'd'}], launch: {finalized: true, dex_pool_id: 'e'}}, 'tok'), ['a', 'b', 'c']);
  assert.deepEqual(priceCandidates({pools: [], launch: {finalized: false, dex_pool_id: 'e'}}, 'tok'), []);
  assert.deepEqual(priceCandidates({pools: [{pool_id: 'a'}], launch: {finalized: true, dex_pool_id: 'a'}}, 'tok'), ['a']);
  assert.deepEqual(priceCandidates({pools: [{pool_id: 'bad id!'}], launch: {finalized: true, dex_pool_id: 'e', token_id: 'other'}}, 'tok'), []);
});

test('twelve tokens on a page: ten are looked up, the last two say their own page shows their price, and never more than three reads at once', async () => {
  setNumberLocale('en-US');
  const world = {};
  for (let index = 0; index < 12; index++) world['tok_m' + index] = {meta: {symbol: 'M' + index, name: 'M', decimals: 0}, supply: '1000',
    holders: {rows: [{address: WALLET, balance: '100'}, {address: OTHER, balance: '400'}], complete: true, total: 2},
    pools: [poolOf('pool_m' + index, 'tok_m' + index, 'xrs_native', '500', XRS_SIDE(5000))]};
  const ui = valuesWorld({world, holdersDelay: 2}, Object.keys(world));
  try {
    const tree = await valued(ui, 200);
    const cells = tokenRowsOf(tree).map(row => cellOf(row, 'Value'));
    assert.equal(cells.slice(0, 10).filter(cell => fiatOf(cell)).length, 10);
    for (const cell of cells.slice(10)) assert.equal(dashOf(cell).props.title, VALUE_DASH.cap);
    assert.equal(ui.asked.pools.length, 10);
    assert.ok(ui.asked.most > 1 && ui.asked.most <= HOLDER_READS_AT_ONCE, 'node reads at once across both phases: ' + ui.asked.most);
    assert.equal(clean(find(tree, withClass('wallet-tokens-unvalued'))[0]), 'Tokens on this page with no value shown: 2');
  } finally { ui.dispose(); }
});

test('the first page of pools is read once when two or more pools are wanted, a pool on it is not read again, and a kept copy of it is not used', async () => {
  const live = {token_a: 't1', token_b: 'xrs_native', reserve_a: '1', reserve_b: '2', fee_bps: 30, is_active: true};
  const fake = page => {
    const asked = {pages: 0, pools: []};
    return {asked, api: {page: async () => { asked.pages++; return page; }, poolState: async id => { asked.pools.push(id); return {...live}; }}};
  };
  const one = fake({rows: []});
  await readPricePools(one.api, new Map([['t1', {reads: ['p1'], candidates: ['p1']}]]));
  assert.deepEqual(one.asked, {pages: 0, pools: ['p1']}, 'one pool: no page read');
  const plan = new Map([['t1', {reads: ['p1'], candidates: ['p1']}], ['t2', {reads: ['p2'], candidates: ['p2']}], ['t3', {skip: 'cap'}]]);
  const row = {pool_id: 'p2', token_a: 't2', token_b: 'xrs_native', reserve_a: '3', reserve_b: '4', fee_bps: 30, is_active: true};
  const listed = fake({rows: [row, {pool_id: 'p9', token_a: 'x1', token_b: 'y1', reserve_a: '1', reserve_b: '1'}]});
  const found = await readPricePools(listed.api, plan);
  assert.deepEqual(listed.asked, {pages: 1, pools: ['p1']});
  assert.deepEqual([...found.keys()].sort(), ['p1', 'p2']);
  assert.deepEqual([found.get('p2').reserve_a, found.get('p2').id], ['3', 'p2']);
  const kept = fake({rows: [row], stale: true});
  await readPricePools(kept.api, plan);
  assert.deepEqual(kept.asked.pools.sort(), ['p1', 'p2'], 'a kept copy of the page is read past');
  // A read that fails or answers with a kept copy is marked unread; a contract that is not a pool is null.
  const odd = await readPricePools({poolState: async id => id === 'p1' ? {...live, stale: true} : id === 'p2' ? null : Promise.reject(new Error('down'))},
    new Map([['t', {reads: ['p1', 'p2', 'p3'], candidates: ['p1', 'p2', 'p3']}]]));
  assert.deepEqual([odd.get('p1').unread, odd.get('p2'), odd.get('p3').unread], [true, null, true]);
});

test('no pool is read for a value on Testnet, without the archive, while counting, without an XRS price, before the launch-day routes, or for rows holding none', async () => {
  setNumberLocale('en-US');
  const quiet = ui => [ui.asked.poolPages.length, ui.asked.pools.length];
  for (const options of [{network: 'testnet'}, {answer: () => null}, {answer: () => ({notReady: {through: 1, tip: 2}})}]) {
    const ui = valuesWorld(options);
    try { await ui.ready(16); assert.deepEqual(quiet(ui), [0, 0], Object.keys(options).join()); } finally { ui.dispose(); }
  }
  // No XRS price: no Value column, no lines under the table, nothing read for values.
  let ui = valuesWorld({money: priced({available: false})}, ['tok_snack', 'tok_dolr', 'xeris_usdc']);
  try {
    const tree = await ui.ready(30);
    assert.deepEqual(find(tree, node => node.type === 'th').map(clean), ['Token', 'Balance now', 'Last moved']);
    assert.equal(find(tree, withClass('wallet-tokens-total')).length, 0);
    assert.equal(find(find(tree, withClass('wallet-tokens-lede'))[0], node => node.type === 'span').length, 1, 'no second sentence without the column');
    assert.deepEqual(quiet(ui), [0, 0]);
  } finally { ui.dispose(); }
  // Before the archive serves its launch-day routes the section is as it was: wXRS and xUSDC only, no reads, no total.
  ui = valuesWorld({launchDayOn: false}, ['tok_snack', 'tok_dolr', 'xeris_usdc']);
  try {
    const tree = await ui.ready(30);
    // The plain headings: no bubble on Last moved until the archive serves the launch-day routes.
    assert.deepEqual(find(tree, node => node.props?.['data-term']).map(node => node.props['data-term']), ['fiat-value']);
    assert.equal(fiatOf(valueCell(tree, 'xUSDC')).props['data-usd'], '2500000');
    assert.equal(clean(fiatOf(valueCell(tree, 'xUSDC'))), 'value', 'no "About" before the launch-day routes');
    assert.equal(clean(valueCell(tree, 'SNACK')), '— Not available right now');
    assert.equal(find(tree, withClass('wallet-tokens-total')).length, 0);
    assert.equal(find(find(tree, withClass('wallet-tokens-lede'))[0], node => node.type === 'span').length, 1);
    assert.deepEqual(quiet(ui), [0, 0]);
  } finally { ui.dispose(); }
  // A page of rows holding none.
  ui = valuesWorld({}, ['tok_none', 'fake_xrs']);
  try {
    const tree = await valued(ui);
    for (const row of tokenRowsOf(tree)) assert.equal(dashOf(cellOf(row, 'Value')).props.title, VALUE_DASH.zero);
    assert.equal(find(tree, withClass('wallet-tokens-unvalued')).length, 0, 'rows holding none are not counted');
    assert.equal(find(tree, withClass('wallet-tokens-value')).length, 0);
    assert.deepEqual(quiet(ui), [0, 0]);
  } finally { ui.dispose(); }
});

test('an XRS price that is out of date: pool values give way to a dash that says so, the network\'s tokens keep theirs, and the total is left out', async () => {
  setNumberLocale('en-US');
  const ui = valuesWorld({money: priced({stale: true})}, ['tok_snack', 'xeris_usdc', 'tok_held']);
  try {
    const tree = await valued(ui);
    assert.equal(dashOf(valueCell(tree, 'SNACK')).props.title, VALUE_DASH.outdated);
    assert.equal(dashOf(valueCell(tree, 'MVMNT')).props.title, VALUE_DASH.outdated);
    assert.deepEqual(find(valueCell(tree, 'SNACK'), withClass('wallet-token-reason')).map(clean), [VALUE_DASH.outdated]);
    assert.equal(fiatOf(valueCell(tree, 'xUSDC')).props['data-usd'], '2500000');
    assert.equal(find(tree, withClass('wallet-tokens-value')).length, 0); assert.equal(find(tree, withClass('wallet-tokens-source')).length, 0);
    assert.equal(clean(find(tree, withClass('wallet-tokens-unvalued'))[0]), 'Tokens on this page with no value shown: 2');
    assert.deepEqual([ui.asked.poolPages.length, ui.asked.pools.length], [0, 0], 'no pool is read on an old price');
  } finally { ui.dispose(); }
});

test('a page of one row has no total and no source line, and the count of rows without a value still follows its rules', async () => {
  setNumberLocale('en-US');
  let ui = valuesWorld({}, ['tok_snack']);
  try {
    const tree = await valued(ui);
    assert.ok(fiatOf(valueCell(tree, 'SNACK')));
    assert.deepEqual(['wallet-tokens-value', 'wallet-tokens-source', 'wallet-tokens-unvalued'].map(name => find(tree, withClass(name)).length), [0, 0, 0]);
  } finally { ui.dispose(); }
  ui = valuesWorld({}, ['tok_odd']);
  try {
    const tree = await valued(ui);
    assert.equal(clean(find(tree, withClass('wallet-tokens-unvalued'))[0]), 'Tokens on this page with no value shown: 1');
    assert.equal(find(tree, withClass('wallet-tokens-value')).length, 0);
  } finally { ui.dispose(); }
});

test('the total adds the exact values the cells show, past the largest single amount, and only those', () => {
  const big = '18446744073709551615';
  const parts = walletTotalParts([{network: 'xrs', raw: big}, {via: {pool: 'p', quote: 'xrs_native'}, quote: 'xrs_native', quoteRaw: big},
    {via: {pool: 'q', quote: 'xeris_usdc'}, quote: 'xeris_usdc', quoteRaw: '7'}, {network: 'usd', raw: '3'}, {dash: 'x', title: 'x'}, {waiting: true}, null]);
  assert.deepEqual(parts, {xrsRaw: 2n * BigInt(big), usdMicros: 10n, count: 4});
});

test('a value cell\'s answer: the order of its reasons, and "No price found." only with the pools that were checked', () => {
  const record = (pools, extra = {}) => ({pools: pools.map(id => ({pool_id: id})), pools_complete: true, pool_count: pools.length, ...extra});
  const held = (pools, extra = {}) => ({state: 'held', raw: '100', record: record(pools, extra), supplyRaw: '1000', live: new Map()});
  const pool = (id, extra = {}) => ({id, token_a: 'tok', token_b: 'xrs_native', reserve_a: '400', reserve_b: XRS_SIDE(5000), fee_bps: 30, is_active: true, ...extra});
  const plan = ids => ({reads: ids, candidates: ids});
  const value = (balance, pools, extra = {}) => walletTokenValue({tokenId: 'tok', balance, plan: plan(balance.record.pools.map(row => row.pool_id)),
    pools: new Map(pools.map(state => [state.id, state])), xrsQuote: XRS_QUOTE, ...extra});
  assert.deepEqual(walletTokenValue({tokenId: 'tok', balance: null}), {waiting: true});
  assert.equal(value(held(['p1']), [pool('p1')]).quoteRaw, saleValue(pool('p1'), 'tok', '100').quoteRaw);
  assert.deepEqual(walletTokenValue({tokenId: 'tok', balance: held(['p1']), plan: plan(['p1']), pools: null}), {waiting: true}, 'its pool not read yet');
  // A record whose list of pools is not whole cannot say there is no pool.
  const notFound = {dash: NO_PRICE_TEXT['not-found'], title: SOME_POOLS_CHECKED};
  assert.deepEqual(value(held([], {pools_complete: false}), []), notFound);
  assert.deepEqual(value(held([], {pool_count: 4}), []), notFound);
  assert.deepEqual(value({...held([]), recordStale: true}, []), notFound, 'a kept copy of the record');
  assert.deepEqual(value(held([]), []), {dash: NO_PRICE_TEXT['no-pool'], title: NO_PRICE_TEXT['no-pool']});
  assert.deepEqual(value(held(['p1']), [pool('p1', {reserve_b: XRS_SIDE(10)})]), {dash: NO_PRICE_TEXT['too-small'], title: NO_PRICE_TEXT['too-small']});
  assert.equal(value(held(['p1']), [pool('p1', {stale: true})]).dash, VALUE_DASH.unread);
  assert.equal(value(held(['p1']), [{id: 'p1', unread: true}]).dash, VALUE_DASH.unread);
  // A pool holding more of the token than exists cannot be real.
  assert.equal(value({...held(['p1']), supplyRaw: '300'}, [pool('p1')]).title, NO_PRICE_TEXT['no-pool']);
  assert.equal(value(held(['p1']), [pool('p1')], {lookalike: true}).dash, VALUE_DASH.copy);
  assert.equal(value(held(['p1']), [pool('p1')], {priceStale: true}).dash, VALUE_DASH.outdated);
  assert.equal(walletTokenValue({tokenId: 'tok', balance: held(['p1']), plan: {skip: 'cap'}}).dash, VALUE_DASH.cap);
  assert.equal(walletTokenValue({tokenId: 'tok', balance: {state: 'too-many'}}).dash, VALUE_DASH.unknown);
  assert.equal(walletTokenValue({tokenId: 'tok', balance: {state: 'held', raw: '0'}}).dash, VALUE_DASH.zero);
  assert.deepEqual(walletTokenValue({tokenId: 'xrs_native', balance: {state: 'held', raw: '9'}}), {network: 'xrs', raw: '9'});
  for (const words of Object.values(VALUE_DASH)) assert.ok(WALLET_TOKEN_TEXT.includes(words), words);
  assert.ok(WALLET_TOKEN_TEXT.includes(MANY_PROVENANCE));
});

test('every word of the Tokens section with values is a listed string or a phrase a pattern answers', async () => {
  setNumberLocale('en-US');
  const known = new Set([...WALLET_TOKEN_TEXT, ...Object.values(NO_PRICE_TEXT), SOME_POOLS_CHECKED]);
  const patterns = [/^Lifetime tokens: \d[\d,]*$/, /^Counted up to block \d[\d,]*\.$/, /^Block \d[\d,]*$/, /^Tokens on this page with no value shown: \d[\d,]*$/];
  const ui = valuesWorld();
  try {
    const tree = await valued(ui);
    const unknown = [...new Set(texts(tree))].filter(value => !known.has(value) && !patterns.some(rule => rule.test(value)));
    assert.deepEqual(unknown, []);
  } finally { ui.dispose(); }
});

test('a dash\'s reason in a wallet\'s token list is seen under it on a phone\'s card, and left to its title on wider screens', () => {
  const css = readFileSync(new URL('../src/styles/87-token-wallet.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const phone = css.indexOf('@media(max-width:767px)');
  assert.ok(phone > 0);
  const wide = css.slice(0, phone), narrow = css.slice(phone, css.indexOf('@media', phone + 1));
  assert.match(wide, /\.wallet-token-reason\{position:absolute;width:1px;height:1px;[^}]*clip:rect\(0,0,0,0\)/);
  assert.match(narrow, /\.wallet-tokens-table \.wallet-token-reason\{position:static;width:auto;height:auto;[^}]*clip:auto;/);
  const built = readFileSync(new URL('../dist/experience.css', import.meta.url), 'utf8');
  assert.ok(built.includes('.wallet-token-reason'), 'the built sheet carries it');
});

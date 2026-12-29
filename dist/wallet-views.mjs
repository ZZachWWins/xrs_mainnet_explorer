// The Charts view of a wallet: how active it has been, its XRS balance over time, XRS in
// and out for each day, who it receives from and sends to most, and a calendar of its
// days. Every figure is worked out from the wallet's own transactions by
// wallet-insights.mjs; this module only gathers them and draws them. It is loaded the
// first time a reader opens the view, so no other page pays for it.
import {walletInsights, xrsNumber, firstDayOfWeek} from './wallet-insights.mjs';
import {createCharts, lineLayout, linearScale, niceNumberTicks, keyStep, barPath, formatNumber, formatPercent, formatTimeTick, textWidth, localOffset} from './charts.mjs';
import {formatDateTime, formatUTC} from './chain-time.mjs';
import {formatRawXrs, shortIdentifier} from './activity.mjs';
import {numberLocale, localText, localCount} from './numbers.mjs';
import {tokenAmount, tokenLabel, sharedSymbols, shortTokenId, unitsOf, archiveMetaRoute} from './token-amounts.mjs';
import {markOf, entryOf, networkLookalikeOf} from './verified-tokens.mjs';
import {holdersCheck, holdingValue, XRS_TOKEN, USDC_TOKEN} from './token-value.mjs';
import {NO_PRICE_TEXT, SOME_POOLS_CHECKED} from './money-views.mjs';
import {MANY_PROVENANCE} from './money.mjs';
import {tokenMark} from './asset-mark.mjs';
import {isTokenId} from './token-ids.mjs';

/** The charts read at most this many of a wallet's newest transactions. */
export const CHART_ROW_CAP = 1000;
/**
 * The limit when the transactions do not say when they happened. The time of each one then
 * comes from its block, one read per block, so fewer of them are used.
 */
export const UNTIMED_ROW_CAP = 300;
const DAY = 86_400_000, MAX_BARS = 92, TIME_RETRIES = 3, TIME_RETRY_MS = 2500, LATE_RETRIES = 4, LATE_RETRY_MS = 12_000;
// The calendar always shows the same span, three months, so a young wallet is neither two lonely
// columns nor a wide grid of empty days.
const CALENDAR_DAYS = 91;
const RANGES = Object.freeze([[7, '7 days'], [30, '30 days'], [90, '90 days'], ['all', 'All']]);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const px = value => Math.round(value * 10) / 10;
const unsigned = raw => typeof raw === 'string' && raw.startsWith('-') ? raw.slice(1) : raw;
const negative = raw => typeof raw === 'string' && raw.startsWith('-');
const isZero = raw => typeof raw !== 'string' || /^-?0+$/.test(raw);
const plotted = raw => xrsNumber(unsigned(raw)) ?? 0;
const timed = row => row.timestamp !== null && row.timestamp !== undefined;
// How many block times may still be missing when the charts are first drawn: a few, never most.
const enoughMissing = total => Math.min(10, Math.floor(total * 0.05));

/**
 * How many of a wallet's newest transactions the charts use, decided from the first page of
 * its history: CHART_ROW_CAP when the rows carry their own time, UNTIMED_ROW_CAP when most
 * of them do not (a few newer rows from the live node may carry one while the rest do not).
 */
export function chartRowCap(rows) {
  const list = Array.isArray(rows) ? rows.filter(row => row && typeof row === 'object') : [];
  return list.length && list.filter(row => !timed(row)).length * 2 > list.length ? UNTIMED_ROW_CAP : CHART_ROW_CAP;
}

/** The range a wallet opens on: all of it while it is under 30 days old, otherwise the last 30 days. */
export function defaultRange(firstTime, now) {
  return finite(firstTime) && finite(now) && now - firstTime >= 30 * DAY ? 30 : 'all';
}

/**
 * Days joined into at most `maxBars` equal groups, oldest first, so a long range still
 * fits a screen. Amounts are added exactly. Each group is {start, end, firstDay, lastDay,
 * days, count, inRaw, outRaw, netRaw}.
 */
export function bucketDays(daily, maxBars = MAX_BARS) {
  const list = Array.isArray(daily) ? daily.filter(day => day && typeof day.day === 'string') : [];
  const size = Math.max(1, Math.ceil(list.length / Math.max(1, maxBars)));
  const sum = (items, key) => { let total = 0n; for (const item of items) { try { total += BigInt(item[key]); } catch { /* an unreadable amount adds nothing */ } } return String(total); };
  const out = [];
  // Grouped from the newest day back, so the latest bar always ends today.
  for (let end = list.length; end > 0; end -= size) {
    const items = list.slice(Math.max(0, end - size), end);
    out.unshift({start: items[0].start, end: items.at(-1).end, firstDay: items[0].day, lastDay: items.at(-1).day, days: items.length,
      count: items.reduce((total, item) => total + (Number.isSafeInteger(item.count) ? item.count : 0), 0),
      inRaw: sum(items, 'inRaw'), outRaw: sum(items, 'outRaw'), netRaw: sum(items, 'netRaw')});
  }
  return out;
}

/** A bar hanging from its baseline: square where it meets the axis, round at the data end. */
export function hangingBarPath(x, y, width, height, radius = 4) {
  if (![x, y, width, height].every(finite) || width <= 0 || height <= 0) return '';
  const r = width >= 12 && height >= 4 ? clamp(Math.min(radius, height), 0, 4) : 0, bottom = y + height, right = x + width;
  if (r <= 0) return `M${px(x)},${px(y)}V${px(bottom)}H${px(right)}V${px(y)}Z`;
  return `M${px(x)},${px(y)}V${px(bottom - r)}A${px(r)},${px(r)} 0 0 0 ${px(x + r)},${px(bottom)}H${px(right - r)}` +
    `A${px(r)},${px(r)} 0 0 0 ${px(right)},${px(bottom - r)}V${px(y)}Z`;
}

/**
 * The stepped balance line in pixels. A balance changes at a transaction and is flat
 * between two, so the line runs level to each point's time and then straight up or
 * down; after the last point it runs level to `end` (now).
 */
export function stepLayout(points, {start, end, width = 640, height = 240, formatY = null, locale = 'en-US', offsetMs = localOffset, timeZone} = {}) {
  const data = (Array.isArray(points) ? points : []).filter(point => point && finite(point.time) && xrsNumber(point.balanceRaw) !== null)
    .map(point => ({x: point.time, y: xrsNumber(point.balanceRaw), point}));
  const first = finite(start) ? start : data[0]?.x ?? 0, last = Math.max(finite(end) ? end : data.at(-1)?.x ?? first, first + 1);
  const layout = lineLayout(data, {width, height, yAxis: 'number', xDomain: [first, last], formatY, locale, offsetMs, timeZone});
  const {plot, xs, ys} = layout;
  let path = '', area = '';
  if (xs.length) {
    const edge = clamp(linearScale([first, last], [plot.left, plot.right])(last), plot.left, plot.right);
    path = `M${px(xs[0])},${px(ys[0])}`;
    for (let index = 1; index < xs.length; index++) path += `H${px(xs[index])}V${px(ys[index])}`;
    path += `H${px(Math.max(edge, xs.at(-1)))}`;
    area = `${path}V${px(plot.bottom)}H${px(xs[0])}Z`;
  }
  return {...layout, path, area};
}

/** Index of the last point at or before pixel `x` (the balance that held at that moment); -1 when there is none. */
export function heldIndex(xs, x) {
  if (!Array.isArray(xs) || !xs.length || !finite(x)) return -1;
  let found = 0;
  for (let index = 0; index < xs.length; index++) { if (xs[index] <= x + 0.5) found = index; else break; }
  return found;
}

/**
 * Bars above and below one zero line on ONE XRS axis: received up, sent down. Returns the
 * plot box, the zero line, y ticks on both sides and, per group, the slot, bar shapes and
 * an x label where one fits.
 */
export function flowLayout(groups, {width = 640, height = 260, formatY = value => String(value), formatX = () => ''} = {}) {
  const data = Array.isArray(groups) ? groups : [];
  const ups = data.map(group => plotted(group.inRaw)), downs = data.map(group => plotted(group.outRaw));
  const up = Math.max(0, ...ups), down = Math.max(0, ...downs), top = 16, bottomPad = 28, right = 12;
  const plotHeight = Math.max(60, height - top - bottomPad);
  // One step for both sides, so a bar's length means the same amount above and below the line.
  const steps = niceNumberTicks(Math.max(up, down), Math.max(2, Math.min(4, Math.floor(plotHeight / 60))));
  const step = steps[1] || 1, major = Math.max(up, down), toTick = value => Math.ceil(value / step - 1e-9) * step;
  // The larger side ends on a tick. The smaller side gets only the room its longest bar needs
  // (and enough to be seen), so a wallet that mostly receives is not drawn half empty.
  const minor = value => value > 0 ? Math.min(toTick(value), Math.max(value * 1.15, major * 0.08)) : 0;
  // Amount labels are drawn at the bar ends when each bar has about a label's width to itself.
  const labelled = data.length > 0 && Math.max(40, width - 80) / data.length >= 46;
  // Room for one line of text beyond the longest bar on each side, in the chart's own units.
  const roomFor = (longest, other) => labelled && longest > 0 ? (longest + 18 * other / plotHeight) / (1 - 18 / plotHeight) : 0;
  let upper = up >= down ? Math.max(step, toTick(up)) : minor(up), lower = down > up ? Math.max(step, toTick(down)) : minor(down);
  upper = Math.max(upper, roomFor(up, lower)); lower = Math.max(lower, roomFor(down, upper));
  const values = [];
  for (let index = -Math.floor(lower / step + 1e-9); index <= Math.floor(upper / step + 1e-9); index++) values.push(Number((index * step).toPrecision(12)));
  const texts = values.map(value => { try { return String(formatY(Math.abs(value))); } catch { return '—'; } });
  const left = Math.ceil(Math.max(24, ...texts.map(text => textWidth(text, 12))) + 10);
  const plot = {left, top, right: Math.max(left + 20, width - right), bottom: top + plotHeight};
  plot.width = plot.right - plot.left; plot.height = plotHeight;
  const y = linearScale([-lower, upper], [plot.bottom, plot.top]), zero = y(0);
  const slot = data.length ? plot.width / data.length : plot.width, barWidth = clamp(slot - 2, 2, 28);
  // A date label is about 46px wide: one is drawn every few bars where they would touch.
  const every = Math.max(1, Math.ceil(56 / Math.max(1, slot)));
  const bars = data.map((group, index) => {
    const center = plot.left + slot * (index + 0.5), x = center - barWidth / 2;
    const inTop = y(ups[index]), outBottom = y(-downs[index]);
    // Where a bar has room beside its neighbours, each end says its amount: a small bar next to a large one can still be read.
    const write = value => { try { return String(formatY(value)); } catch { return null; } };
    return {index, center, hit: {x: plot.left + slot * index, width: slot},
      received: ups[index] > 0 ? barPath(x, Math.min(inTop, zero - 2), barWidth, Math.max(2, zero - inTop)) : '',
      sent: downs[index] > 0 ? hangingBarPath(x, zero, barWidth, Math.max(2, outBottom - zero)) : '',
      inText: labelled && ups[index] > 0 ? {text: write(ups[index]), y: Math.min(inTop, zero - 2) - 6} : null,
      outText: labelled && downs[index] > 0 ? {text: write(downs[index]), y: Math.max(outBottom, zero + 2) + 14} : null,
      // The newest bar always carries a date; the others are counted back from it, and the oldest keeps one where it does not crowd the next.
      label: (data.length - 1 - index) % every === 0 || (index === 0 && (data.length - 1) % every >= Math.ceil(every / 2)) ? String(formatX(group)) : null};
  });
  return {width, height, plot, zero, slot, bars, yTicks: values.map((value, index) => ({value, y: y(value), text: texts[index]}))};
}

/**
 * The calendar in pixels: weeks are columns, days are rows. When the width cannot hold
 * every week at a readable size the oldest weeks are left out. Each cell is {x, y, size,
 * day, count, level 0..4, column, row}; cells outside the range are not returned.
 */
export function calendarLayout(calendar, {width = 640, gutter = 40, gap = 3, minCell = 12, maxCell = 24, top = 22} = {}) {
  const all = Array.isArray(calendar?.weeks) ? calendar.weeks : [];
  const room = Math.max(1, Math.floor((width - gutter + gap) / (minCell + gap)));
  const weeks = all.slice(-room), max = Number.isSafeInteger(calendar?.max) ? calendar.max : 0;
  const size = weeks.length ? clamp(Math.floor((width - gutter + gap) / weeks.length) - gap, minCell, maxCell) : minCell;
  const cells = [], months = [];
  weeks.forEach((week, column) => {
    (Array.isArray(week) ? week : []).forEach((day, row) => {
      if (!day || day.inRange !== true) return;
      const count = Number.isSafeInteger(day.count) && day.count > 0 ? day.count : 0;
      cells.push({x: gutter + column * (size + gap), y: top + row * (size + gap), size, day: day.day, count, column, row,
        level: count === 0 || max <= 0 ? 0 : clamp(Math.ceil(count / max * 4), 1, 4)});
    });
    // A month is named above the first column that holds one of its first seven days.
    const firstOfMonth = (Array.isArray(week) ? week : []).find(day => day && day.inRange === true && /-0[1-7]$/.test(day.day));
    if (firstOfMonth || column === 0) {
      const named = firstOfMonth || (week || []).find(day => day && day.inRange === true);
      if (named) months.push({x: gutter + column * (size + gap), day: named.day});
    }
  });
  // Two month names closer than a label's width would overlap: the earlier, partial one gives way.
  const spaced = months.filter((month, index) => index === months.length - 1 || months[index + 1].x - month.x >= 34);
  return {width: gutter + weeks.length * (size + gap) - gap, height: top + 7 * (size + gap) - gap, size, gap, gutter, top, cells, months: spaced,
    weeks: weeks.length, hidden: all.length - weeks.length, max};
}

/** Where an arrow key takes the chosen day: left and right by a week, up and down by a day. Null when the key is not the calendar's. */
export function calendarStep(key, active, cells) {
  if (!Array.isArray(cells) || !cells.length) return null;
  const at = Number.isInteger(active) && active >= 0 && active < cells.length ? active : -1;
  if (key === 'Escape') return at < 0 ? null : -1;
  if (key === 'Home') return 0;
  if (key === 'End') return cells.length - 1;
  const move = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[key];
  if (!move) return null;
  if (at < 0) return cells.length - 1;
  const from = cells[at], column = from.column + move[0], row = from.row + move[1];
  const found = cells.findIndex(cell => cell.column === column && cell.row === row);
  return found < 0 ? at : found;
}

/**
 * Every fixed English string this view can show, for the page translator's catalog. A phrase
 * with a number or a date in it ("6 days", "Since Nov 26, 2026") is one text on the page and is
 * answered by a pattern in the catalog; only its form for exactly one is listed here.
 */
export const WALLET_CHART_TEXT = Object.freeze(['Range', '7 days', '30 days', '90 days', 'All', 'Transactions', 'Lifetime transactions', 'Active for', 'Days active', 'Longest streak',
  '1 day', 'Out of 1 day', 'Balance', 'XRS balance after each transfer.', 'Change', 'Balance over time',
  'Balance after each transfer, newest first', 'Time', 'Change (XRS)', 'Balance (XRS)', 'Start of this range',
  'XRS in and out', 'Received above the line and sent below it, for each day.', 'Each bar covers more than one day.', 'Received', 'Sent', 'Net',
  '1 transaction', 'XRS received and sent for each day', 'XRS received and sent for each day, newest first', 'Day', 'Received (XRS)', 'Sent (XRS)', 'Net (XRS)',
  'Received from', 'Sent to', '1 transfer', 'Others', 'Nothing received in this range.', 'Nothing sent in this range.',
  'Activity by day', 'Transactions on each day over the last three months.', 'Transactions on each day', 'Transactions on each active day, newest first', 'Fewer', 'More', 'Busiest day: 1 transaction',
  'Use the left and right arrow keys to move between points. Press Escape to clear.', 'Use the arrow keys to move between days. Press Escape to clear.',
  'Loading the full history…', 'Loading the full history: 1 transaction so far', 'This wallet has no transactions',
  'Charts need this wallet’s full history, which is still updating.', 'Charts could not be loaded', 'The network could not be reached.', 'Try again',
  '1 has a block number but no time yet.', 'No transactions in this range.']);

/**
 * The wallet Charts view.
 * @param {object} deps
 * @param {object} deps.kit The experience kit (Fiat, NameTag, t, i18n); every piece may render nothing.
 * @param {(to:string, text:*, props?:object)=>*} deps.link A link inside the explorer.
 * @param {(address:string)=>object} deps.feedFor A fresh activity feed for a wallet.
 * @param {Function} deps.collect collectActivity from history-views.mjs.
 * @param {object} deps.times The shared block-time resolver (get, remember, resolve).
 * @param {object} deps.api The explorer API (account).
 */
export function createWalletViews(React, {kit, link, feedFor, collect, times, api = null, history = null, network = history?.network ?? 'mainnet', now = () => Date.now(), timeZone,
  wait = (run, ms) => setTimeout(run, ms), cancel = id => clearTimeout(id), ResizeObserver: Observer = globalThis.ResizeObserver, doc = globalThis.document ?? null} = {}) {
  const h = React.createElement, K = kit || {};
  const attempt = (run, fallback = null) => { try { return run() ?? fallback; } catch { return fallback; } };
  // One locale for every figure and date on the page: the same one the rest of the explorer writes numbers in.
  const lang = () => numberLocale();
  const say = text => attempt(() => typeof K.t === 'function' ? K.t(text) : text, text);
  const charts = createCharts(React, {t: say, locale: lang, ResizeObserver: Observer, now, timeZone});
  const fiat = (raw, props = {}) => typeof K.Fiat === 'function' ? h(K.Fiat, {raw: unsigned(raw), ...props}) : null;
  const tag = address => typeof K.NameTag === 'function' ? h(K.NameTag, {address}) : null;
  // A figure that stands alone is its own element and is never handed to the page translator.
  const figure = (text, props = {}) => h('span', {translate: 'no', ...props, className: 'wallet-num' + (props.className ? ' ' + props.className : '')}, text);
  const whole = value => Number.isSafeInteger(value) ? localCount(value) : '—';
  // The exact amount, every digit, written the reader's way.
  const exact = raw => localText(formatRawXrs(unsigned(raw)) ?? '—');
  const signed = raw => (isZero(raw) ? '' : negative(raw) ? '−' : '+') + exact(raw);
  const axisXrs = value => formatNumber(value, {locale: lang(), compact: value >= 10_000, digits: value > 0 && value < 10 ? 2 : 0});
  const dated = (ms, options) => attempt(() => new Intl.DateTimeFormat(lang(), {...options, ...(timeZone ? {timeZone} : {})}).format(new Date(ms)), '—');
  const dayName = ms => dated(ms, {year: 'numeric', month: 'short', day: 'numeric'});
  const shortDay = ms => formatTimeTick(ms, DAY, {locale: lang(), timeZone});
  // A count and its word are one sentence in one text, so each language can order and inflect
  // it as it needs. Exactly one is a string of its own; any other count is written into the plural.
  const daysText = value => !Number.isSafeInteger(value) ? '—' : value === 1 ? say('1 day') : say(`${whole(value)} days`);
  const transfersText = value => value === 1 ? say('1 transfer') : say(`${whole(value)} transfers`);
  const transactionsText = value => value === 1 ? say('1 transaction') : say(`${whole(value)} transactions`);
  // A share too small to round to a tenth of a percent is still more than nothing.
  const shareText = party => party.share < 0.001 && !isZero(party.totalRaw) ? '<' + formatPercent(0.001, {locale: lang(), digits: 1})
    : formatPercent(party.share, {locale: lang(), digits: party.share > 0 && party.share < 0.1 ? 1 : 0});
  const spinner = () => h('span', {className: 'loading-circle', 'aria-hidden': 'true'});
  const ARROWS = 'Use the left and right arrow keys to move between points. Press Escape to clear.';

  let ids = 0;
  function useId(prefix) {
    const ref = React.useRef(null);
    if (ref.current === null) ref.current = `${prefix}-${++ids}`;
    return ref.current;
  }

  /** The container's width in CSS pixels, so a drawing is redrawn at its real size and never stretched. */
  function useWidth() {
    const ref = React.useRef(null), [measured, setMeasured] = React.useState(null);
    React.useEffect(() => {
      const node = ref.current;
      if (!node) return undefined;
      const read = () => {
        const value = Math.round(attempt(() => node.getBoundingClientRect().width, 0) || node.clientWidth || 0);
        if (value > 0) setMeasured(previous => previous === value ? previous : value);
      };
      read();
      if (typeof Observer === 'function') {
        const observer = attempt(() => { const made = new Observer(read); made.observe(node); return made; });
        if (observer) return () => { attempt(() => observer.disconnect()); };
      }
      const view = globalThis.window;
      if (view?.addEventListener) { view.addEventListener('resize', read); return () => view.removeEventListener('resize', read); }
      return undefined;
    }, []);
    return [ref, Math.round(clamp(measured ?? 640, 220, 4000))];
  }

  // One tooltip: the value leads, its name follows. A row that is a whole phrase ("26 transactions")
  // is one text. Hidden from screen readers, which hear the same rows from the live region beside it.
  function tooltip(title, rows, x, width) {
    const toLeft = x > width / 2;
    return h('div', {className: 'chart-tip' + (toLeft ? ' is-left' : ''), 'aria-hidden': 'true', style: toLeft ? {right: Math.round(width - x + 12) + 'px'} : {left: Math.round(x + 12) + 'px'}},
      title ? h('div', {className: 'chart-tip-title'}, title) : null,
      ...rows.map((row, index) => h('div', {key: index, className: 'chart-tip-row'},
        Number.isInteger(row.series) ? h('span', {className: 'chart-key-box chart-s' + (row.series + 1), 'aria-hidden': 'true'}) : null,
        ...(row.phrase ? [h('strong', {className: 'chart-tip-value'}, row.phrase)] : [
          h('strong', {className: 'chart-tip-value', translate: 'no'}, row.value), row.extra || null,
          row.label ? h('span', {className: 'chart-tip-label'}, say(row.label)) : null]))));
  }
  const spoken = (title, rows) => [title, ...rows.map(row => row.phrase || (row.label ? row.value + ' ' + say(row.label) : row.value))].filter(Boolean).join(', ');

  // Pointer and keyboard for one plot: it is a single tab stop, the pointer or the keys
  // choose a mark, Escape and leaving the plot clear it.
  function handlers({count, active, setActive, indexAt, step, label, hintId, width}) {
    if (!count) return {};
    const fromPointer = event => attempt(() => {
      const box = event.currentTarget.getBoundingClientRect(), scale = box.width > 0 ? width / box.width : 1;
      return indexAt((event.clientX - box.left) * scale, (event.clientY - box.top) * scale);
    }, -1);
    const point = event => { const index = fromPointer(event); if (index >= 0 && index !== active) setActive(index); };
    return {tabIndex: 0, role: 'group', 'aria-label': say(label), 'aria-describedby': hintId,
      onPointerMove: point, onPointerDown: point,
      onPointerLeave: event => { if (event?.pointerType !== 'touch') setActive(-1); },
      onBlur: () => setActive(-1),
      onKeyDown: event => { const next = step(event.key, active); if (next === null) return; event.preventDefault?.(); setActive(next); }};
  }

  function shell({holder, className, events, layout, active, title, rows, x, children, hintId, hint, after = null}) {
    return h('div', {ref: holder, className: 'chart ' + className},
      h('div', {className: 'chart-plot' + (active >= 0 ? ' has-active' : ''), ...events},
        // A drawing holds figures and dates only, each written for the reader already.
        h('svg', {className: 'chart-svg', width: '100%', height: layout.height, viewBox: `0 0 ${layout.width} ${layout.height}`, 'aria-hidden': 'true', focusable: 'false', translate: 'no'}, ...children),
        active >= 0 ? tooltip(title, rows, x, layout.width) : null,
        h('span', {className: 'chart-sr', 'aria-live': 'polite'}, active >= 0 ? spoken(title, rows) : '')),
      h('span', {id: hintId, className: 'chart-sr'}, say(hint)), after);
  }

  const grid = layout => h('g', {className: 'chart-axes'},
    ...layout.yTicks.map((tick, index) => h('g', {key: 'y' + index},
      h('line', {className: tick.value === 0 ? 'chart-baseline' : 'chart-grid', x1: layout.plot.left, x2: layout.plot.right, y1: px(tick.y), y2: px(tick.y)}),
      h('text', {className: 'chart-tick', x: layout.plot.left - 8, y: px(tick.y), dy: '0.32em', textAnchor: 'end'}, tick.text))),
    ...(layout.xTicks || []).map((tick, index) => h('text', {key: 'x' + index, className: 'chart-tick', x: px(tick.x), y: layout.plot.bottom + 18, textAnchor: 'middle'}, tick.text)));

  /* ---- Balance ---------------------------------------------------------------- */

  function BalanceChart({insights}) {
    const [holder, width] = useWidth(), [active, setActive] = React.useState(-1), hintId = useId('wallet-hint');
    const layout = stepLayout(insights.balance.points, {start: insights.range.start, end: insights.now, width, height: width < 480 ? 200 : 260,
      formatY: axisXrs, locale: lang(), timeZone});
    const at = active < layout.data.length ? active : -1, point = layout.data[at]?.point;
    const rows = !point ? [] : [{value: exact(point.balanceRaw), extra: fiat(point.balanceRaw, {className: 'fiat-secondary'}), label: 'Balance'},
      ...(isZero(point.changeRaw) ? [] : [{value: signed(point.changeRaw), label: 'Change'}])];
    const title = point ? (point.signature ? formatDateTime(point.time, {timeZone}) : say('Start of this range')) : '';
    const events = handlers({count: layout.data.length, active: at, setActive, label: 'Balance over time', hintId, width: layout.width,
      indexAt: x => heldIndex(layout.xs, x), step: (key, current) => keyStep(key, current, layout.data.length)});
    return shell({holder, className: 'chart-line wallet-balance', events, layout, active: at, title, rows, x: at >= 0 ? layout.xs[at] : 0, hintId, hint: ARROWS, children: [
      grid(layout),
      layout.area ? h('path', {className: 'chart-area chart-s1', d: layout.area}) : null,
      layout.path ? h('path', {className: 'chart-line-path chart-s1 wallet-step', d: layout.path}) : null,
      at >= 0 ? h('g', {className: 'chart-cursor'},
        h('line', {className: 'chart-crosshair', x1: px(layout.xs[at]), x2: px(layout.xs[at]), y1: layout.plot.top, y2: layout.plot.bottom}),
        charts.pointMark(layout.xs[at], layout.ys[at], {className: 'chart-marker is-active chart-s1'})) : null]});
  }
  const balanceTable = insights => ({caption: 'Balance after each transfer, newest first', total: insights.balance.points.length,
    columns: [{key: 'time', label: 'Time', format: row => row.signature ? formatDateTime(row.time, {timeZone}) : say('Start of this range')},
      {key: 'change', label: 'Change (XRS)', numeric: true, format: row => isZero(row.changeRaw) ? '—' : signed(row.changeRaw).replace(/ XRS$/, '')},
      {key: 'balance', label: 'Balance (XRS)', numeric: true, format: row => exact(row.balanceRaw).replace(/ XRS$/, '')}],
    rows: [...insights.balance.points].reverse().map((row, index) => ({...row, key: (row.signature || 'start') + index}))});

  /* ---- XRS in and out --------------------------------------------------------- */

  const groupName = group => group.days > 1 ? `${shortDay(group.start)} – ${shortDay(group.end - 1)}` : dayName(group.start);
  function FlowChart({groups}) {
    const [holder, width] = useWidth(), [active, setActive] = React.useState(-1), hintId = useId('wallet-hint');
    const layout = flowLayout(groups, {width, height: width < 480 ? 220 : 280, formatY: axisXrs, formatX: group => shortDay(group.start)});
    const at = active < groups.length ? active : -1, group = groups[at];
    const rows = !group ? [] : [
      {value: exact(group.inRaw), extra: fiat(group.inRaw, {className: 'fiat-secondary'}), label: 'Received', series: 0},
      {value: exact(group.outRaw), extra: fiat(group.outRaw, {className: 'fiat-secondary'}), label: 'Sent', series: 1},
      {value: signed(group.netRaw), label: 'Net'},
      {phrase: transactionsText(group.count)}];
    const events = handlers({count: groups.length, active: at, setActive, label: 'XRS received and sent for each day', hintId, width: layout.width,
      indexAt: x => clamp(Math.floor((x - layout.plot.left) / layout.slot), 0, groups.length - 1), step: (key, current) => keyStep(key, current, groups.length)});
    return shell({holder, className: 'chart-bars wallet-flow', events, layout, active: at, title: group ? groupName(group) : '', rows,
      x: at >= 0 ? layout.bars[at].center : 0, hintId, hint: ARROWS,
      after: charts.Legend({items: [{label: 'Received', series: 0}, {label: 'Sent', series: 1}]}),
      children: [grid(layout),
        h('g', {className: 'chart-bar-group'}, ...layout.bars.map(bar => h('g', {key: bar.index, className: 'chart-bar-slot' + (bar.index === at ? ' is-active' : '')},
          h('rect', {className: 'chart-hit', x: px(bar.hit.x), y: layout.plot.top, width: px(bar.hit.width), height: layout.plot.height}),
          bar.received ? h('path', {className: 'chart-bar chart-s1', d: bar.received}) : null,
          bar.sent ? h('path', {className: 'chart-bar chart-s2', d: bar.sent}) : null,
          bar.inText?.text ? h('text', {className: 'chart-value', x: px(bar.center), y: px(bar.inText.y), textAnchor: 'middle'}, bar.inText.text) : null,
          bar.outText?.text ? h('text', {className: 'chart-value', x: px(bar.center), y: px(bar.outText.y), textAnchor: 'middle'}, bar.outText.text) : null,
          bar.label !== null ? h('text', {className: 'chart-tick', x: px(bar.center), y: layout.plot.bottom + 18, textAnchor: 'middle'}, bar.label) : null)))]});
  }
  const flowTable = groups => ({caption: 'XRS received and sent for each day, newest first', total: groups.length,
    columns: [{key: 'day', label: 'Day', format: groupName},
      {key: 'in', label: 'Received (XRS)', numeric: true, format: row => exact(row.inRaw).replace(/ XRS$/, '')},
      {key: 'out', label: 'Sent (XRS)', numeric: true, format: row => exact(row.outRaw).replace(/ XRS$/, '')},
      {key: 'net', label: 'Net (XRS)', numeric: true, format: row => signed(row.netRaw).replace(/ XRS$/, '')},
      {key: 'count', label: 'Transactions', numeric: true, format: row => whole(row.count)}],
    rows: [...groups].reverse().map(row => ({...row, key: row.firstDay}))});

  /* ---- Received from / Sent to ------------------------------------------------ */

  function parties(title, group, emptyText, series) {
    const list = Array.isArray(group?.parties) ? group.parties : [];
    return h('section', {className: 'chart-frame wallet-parties'},
      h('h3', {className: 'chart-title'}, say(title)),
      !list.length ? h('p', {className: 'wallet-parties-empty'}, say(emptyText)) :
      h('ol', {className: 'wallet-party-list'}, ...list.map((party, index) => h('li', {key: party.address || 'others', className: 'wallet-party'},
        h('div', {className: 'wallet-party-who'}, party.others || !party.address ? h('span', {className: 'wallet-party-others'}, say('Others'))
          : h('span', {className: 'wallet-party-address'}, link('/account/' + party.address, shortIdentifier(party.address, 8, 6), {title: party.address, translate: 'no'}), tag(party.address))),
        h('div', {className: 'wallet-party-amount'}, figure(exact(party.totalRaw), {className: 'wallet-party-xrs'}), fiat(party.totalRaw, {className: 'fiat-secondary'})),
        h('div', {className: 'wallet-party-share'},
          h('span', {className: 'wallet-party-track', 'aria-hidden': 'true'}, h('span', {className: 'wallet-party-bar chart-s' + (series + 1), style: {width: clamp(party.share * 100, isZero(party.totalRaw) ? 0 : 1.5, 100) + '%'}})),
          figure(shareText(party), {className: 'wallet-party-percent'}),
          h('span', {className: 'wallet-party-count'}, transfersText(party.transfers)))))));
  }

  /* ---- Activity by day -------------------------------------------------------- */

  function CalendarChart({calendar}) {
    const [holder, width] = useWidth(), [active, setActive] = React.useState(-1), hintId = useId('wallet-hint');
    const layout = calendarLayout(calendar, {width, minCell: width < 480 ? 11 : 12});
    const {cells} = layout, at = active < cells.length ? active : -1, cell = cells[at];
    const noon = day => attempt(() => Date.parse(day + 'T12:00:00Z'), 0);
    const utcDay = (day, options) => attempt(() => new Intl.DateTimeFormat(lang(), {...options, timeZone: 'UTC'}).format(new Date(noon(day))), day);
    const rows = cell ? [{phrase: transactionsText(cell.count)}] : [];
    const title = cell ? utcDay(cell.day, {weekday: 'short', year: 'numeric', month: 'short', day: 'numeric'}) : '';
    const reach = layout.size + layout.gap;
    const events = handlers({count: cells.length, active: at, setActive, label: 'Transactions on each day', hintId, width: layout.width,
      step: (key, current) => calendarStep(key, current, cells),
      indexAt: (x, y) => cells.findIndex(item => x >= item.x - layout.gap / 2 && x < item.x + reach && y >= item.y - layout.gap / 2 && y < item.y + reach)});
    // Weekday names beside the second, fourth and sixth rows, taken from the first full column.
    const sample = (Array.isArray(calendar?.weeks) ? calendar.weeks : []).at(-1) || [];
    const weekdays = [1, 3, 5].map(row => sample[row] ? {row, text: utcDay(sample[row].day, {weekday: 'short'})} : null).filter(Boolean);
    const drawing = {width: Math.max(layout.width, 1), height: layout.height};
    return h('div', {ref: holder, className: 'chart wallet-calendar'},
      h('div', {className: 'chart-plot wallet-calendar-plot' + (at >= 0 ? ' has-active' : ''), style: {width: drawing.width + 'px', maxWidth: '100%'}, ...events},
        h('svg', {className: 'chart-svg', width: drawing.width, height: drawing.height, viewBox: `0 0 ${drawing.width} ${drawing.height}`, 'aria-hidden': 'true', focusable: 'false', translate: 'no'},
          ...layout.months.map(month => h('text', {key: 'm' + month.day, className: 'chart-tick', x: month.x, y: 12}, utcDay(month.day, {month: 'short'}))),
          ...weekdays.map(day => h('text', {key: 'w' + day.row, className: 'chart-tick', x: 0, y: layout.top + day.row * reach + layout.size / 2, dy: '0.32em'}, day.text)),
          ...cells.map((item, index) => h('rect', {key: item.day, className: 'wallet-day is-level-' + item.level + (index === at ? ' is-active' : ''),
            x: item.x, y: item.y, width: item.size, height: item.size}))),
        at >= 0 ? tooltip(title, rows, cell.x + layout.size / 2, drawing.width) : null,
        h('span', {className: 'chart-sr', 'aria-live': 'polite'}, at >= 0 ? spoken(title, rows) : '')),
      h('span', {id: hintId, className: 'chart-sr'}, say('Use the arrow keys to move between days. Press Escape to clear.')),
      h('p', {className: 'wallet-calendar-key'},
        h('span', null, say('Fewer')),
        h('span', {className: 'wallet-calendar-scale', 'aria-hidden': 'true'}, ...[0, 1, 2, 3, 4].map(level => h('span', {key: level, className: 'wallet-day-key is-level-' + level}))),
        h('span', null, say('More')),
        layout.max > 0 ? h('span', {className: 'wallet-calendar-busiest'},
          layout.max === 1 ? say('Busiest day: 1 transaction') : say(`Busiest day: ${whole(layout.max)} transactions`)) : null));
  }
  const calendarTable = calendar => {
    const days = (Array.isArray(calendar?.weeks) ? calendar.weeks : []).flat().filter(day => day && day.inRange === true && day.count > 0).reverse();
    return {caption: 'Transactions on each active day, newest first', total: days.length,
      columns: [{key: 'day', label: 'Day', format: row => attempt(() => new Intl.DateTimeFormat(lang(), {year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'}).format(new Date(Date.parse(row.day + 'T12:00:00Z'))), row.day)},
        {key: 'count', label: 'Transactions', numeric: true, format: row => whole(row.count)}],
      rows: days.map(day => ({...day, key: day.day}))};
  };

  /* ---- The view --------------------------------------------------------------- */

  // A figure's label, with the "?" that explains it where the glossary has an entry.
  const term = (id, label) => id && typeof K.Term === 'function' ? h(K.Term, {id}, say(label)) : say(label);
  const hint = id => id && typeof K.Hint === 'function' ? h(K.Hint, {id}) : null;
  const fact = (label, value, note = null, help = null) => h('div', null, h('dt', null, term(help, label)), h('dd', null, value), note && h('dd', {className: 'activity-fact-note'}, note));

  function WalletCharts({address}) {
    const [retry, setRetry] = React.useState(0);
    const [data, setData] = React.useState({status: 'loading', key: null}), [progress, setProgress] = React.useState({step: 'rows', loaded: 0});
    const [account, setAccount] = React.useState({key: null, balanceRaw: null, earnsRewards: false}), [stamp, setStamp] = React.useState(0);
    const [choice, setChoice] = React.useState({key: null, range: null});
    const key = address + ':' + retry, current = data.key === key ? data : {status: 'loading', key};

    // The wallet's history, as far as the row limit goes, then the time of every block it touches.
    React.useEffect(() => {
      let active = true, timer = null;
      setProgress({step: 'rows', loaded: 0});
      (async () => {
        // The first page says which history this is and whether its rows say when they happened.
        // The feed keeps it, so the walk below does not read it a second time.
        const feed = feedFor(address), first = await feed.page(0);
        if (!active) return;
        // Recent rows from the live node are not a history, so nothing more is read for them.
        if (first?.mode !== 'archive') {
          setData({status: 'ready', key, rows: [], capped: false, mode: 'live', slots: 0, cap: CHART_ROW_CAP});
          setProgress({step: 'done'});
          return;
        }
        const cap = chartRowCap(first.rows);
        const result = await collect(feed, {cap, active: () => active, onProgress: loaded => { if (active) setProgress({step: 'rows', loaded}); }});
        if (!active || result.cancelled) return;
        for (const row of result.rows) if (row && timed(row)) attempt(() => times.remember(row.slot, row.timestamp));
        const slots = [...new Set(result.rows.map(row => row.slot).filter(slot => Number.isSafeInteger(slot)))];
        const known = () => slots.filter(slot => times.get(slot) !== null).length;
        setData({status: 'ready', key, rows: result.rows, capped: result.capped === true, mode: result.mode, slots: slots.length, cap});
        let attempts = 0;
        const read = () => {
          setProgress({step: 'times', known: known(), total: slots.length});
          // The first read waits for a busy source itself; a later one asks again for what is still missing.
          return times.resolve(slots, {active: () => active, force: attempts > 0, onProgress: () => { if (active) { setProgress({step: 'times', known: known(), total: slots.length}); setStamp(value => value + 1); } }}).then(() => {
            if (!active) return;
            setStamp(value => value + 1);
            // The charts are drawn as soon as nearly every block time is known. When many are missing the read is
            // tried again first. The few still missing are read quietly now and then, and the charts are drawn
            // again when one arrives.
            const missing = slots.length - known();
            if (missing > enoughMissing(slots.length) && ++attempts < TIME_RETRIES) { timer = wait(read, TIME_RETRY_MS * attempts); return; }
            setProgress({step: 'done'});
            if (missing > 0 && attempts < TIME_RETRIES + LATE_RETRIES) timer = wait(() => { attempts++; late(); }, LATE_RETRY_MS);
          });
        };
        const late = () => times.resolve(slots, {active: () => active, force: true}).then(() => {
          if (!active) return;
          setStamp(value => value + 1);
          if (known() < slots.length && attempts < TIME_RETRIES + LATE_RETRIES) timer = wait(() => { attempts++; late(); }, LATE_RETRY_MS);
        });
        await read();
      })().catch(() => { if (active) setData({status: 'error', key}); });
      return () => { active = false; if (timer !== null) cancel(timer); };
    }, [key]);

    // The current balance anchors the balance line; a validator earns rewards that no transaction shows.
    React.useEffect(() => {
      let active = true;
      Promise.resolve().then(() => api?.account ? api.account(address) : null).then(value => {
        if (!active) return;
        const balance = value?.balance, raw = typeof balance === 'string' && /^\d{1,30}$/.test(balance) ? balance : Number.isSafeInteger(balance) && balance >= 0 ? String(balance) : null;
        setAccount({key, balanceRaw: raw, earnsRewards: value?.is_validator === true || Number(value?.blocks_proposed) > 0 || Number(value?.stake) > 0});
      }).catch(() => { if (active) setAccount({key, balanceRaw: null, earnsRewards: false}); });
      return () => { active = false; };
    }, [key]);

    const ready = current.status === 'ready', settled = ready && progress.step === 'done';
    const held = account.key === key ? account : {balanceRaw: null, earnsRewards: false};
    const clock = React.useMemo(() => now(), [key, settled, stamp]);
    const timeOf = slot => attempt(() => times.get(slot));
    // The first look at the whole history decides the opening range; a reader's own choice then stands.
    // A history cut to its newest part covers only the time since its oldest row; the charts must not go further back.
    const coveredFrom = React.useMemo(() => {
      if (!settled || !current.capped) return null;
      let oldest = Infinity;
      for (const row of current.rows) { const time = timeOf(row?.slot); if (Number.isFinite(time) && time < oldest) oldest = time; }
      return Number.isFinite(oldest) ? oldest : null;
    }, [key, settled, stamp]);
    const overall = React.useMemo(() => settled ? walletInsights({rows: current.rows, times: timeOf, wallet: address, now: clock, timeZone, range: 'all', coveredFrom}) : null, [key, settled, stamp, coveredFrom]);
    const range = choice.key === key && choice.range !== null ? choice.range : overall ? defaultRange(overall.activity.firstTime, clock) : 'all';
    const insights = React.useMemo(() => settled ? walletInsights({rows: current.rows, times: timeOf, wallet: address, balanceRaw: held.balanceRaw,
      earnsRewards: held.earnsRewards, now: clock, timeZone, range, coveredFrom}) : null, [key, settled, stamp, range, held.balanceRaw, held.earnsRewards, coveredFrom]);
    const calendar = React.useMemo(() => settled ? walletInsights({rows: current.rows, times: timeOf, wallet: address, now: clock, timeZone, range: CALENDAR_DAYS,
      weekStart: firstDayOfWeek(lang()), coveredFrom}).calendar : null, [key, settled, stamp, coveredFrom]);

    if (current.status === 'error') return h('div', {className: 'wallet-charts'}, h('section', {className: 'history-state', role: 'alert'},
      h('h3', null, say('Charts could not be loaded')), h('p', null, say('The network could not be reached.')),
      h('button', {type: 'button', onClick: () => setRetry(value => value + 1)}, say('Try again'))));
    if (!settled) return h('div', {className: 'wallet-charts', 'aria-busy': true}, h('p', {className: 'wallet-charts-progress', role: 'status', 'aria-live': 'polite'}, spinner(),
      h('span', null, ready ? say(`Reading block times: ${whole(progress.known ?? 0)} of ${whole(progress.total ?? current.slots)}`)
        : !progress.loaded ? say('Loading the full history…')
        : progress.loaded === 1 ? say('Loading the full history: 1 transaction so far') : say(`Loading the full history: ${whole(progress.loaded)} transactions so far`))));
    // Recent rows from the live node are not a history: charts drawn from them would mislead.
    if (current.mode !== 'archive') return h('div', {className: 'wallet-charts'}, h('section', {className: 'history-state', role: 'status'},
      h('p', null, say('Charts need this wallet’s full history, which is still updating.')),
      h('button', {type: 'button', onClick: () => setRetry(value => value + 1)}, say('Try again'))));
    if (!current.rows.length) return h('div', {className: 'wallet-charts'}, h('section', {className: 'history-state'}, h('h3', null, say('This wallet has no transactions'))));

    const {counts, activity} = insights, groups = bucketDays(insights.daily), moved = groups.some(group => !isZero(group.inRaw) || !isZero(group.outRaw));
    const notes = [current.capped ? say(`These charts use the newest ${whole(current.cap)} transactions.`) : null,
      counts.undated === 1 ? say('1 has a block number but no time yet.') : counts.undated > 1 ? say(`${whole(counts.undated)} have a block number but no time yet.`) : null].filter(Boolean);
    return h('div', {className: 'wallet-charts'},
      h('div', {className: 'wallet-charts-bar'},
        h('div', {className: 'activity-filter-group', role: 'group', 'aria-label': say('Range')},
          h('span', {className: 'activity-filter-label', 'aria-hidden': 'true'}, say('Range')),
          h('div', {className: 'activity-filters'}, ...RANGES.map(([value, label]) => h('button', {key: String(value), type: 'button', className: 'activity-filter', 'aria-pressed': range === value,
            onClick: () => setChoice({key, range: value})}, say(label))))),
        notes.length ? h('p', {className: 'wallet-charts-note', role: 'status'}, ...notes.flatMap((text, index) => [index ? ' ' : null, h('span', {key: index}, text)])) : null),
      h('dl', {className: 'history-metrics activity-summary wallet-figures'},
        // On the whole history, with every transaction counted, this is the wallet's lifetime count and says so.
        fact(range === 'all' && !current.capped && !counts.undated ? 'Lifetime transactions' : 'Transactions', figure(whole(counts.transactions)),
          say(`${whole(counts.received)} received · ${whole(counts.sent)} sent`), range === 'all' && !current.capped && !counts.undated ? 'lifetime-transactions' : null),
        // How long the wallet has been active, on how many days and its longest run are only known from its whole history.
        current.capped ? null : fact('Active for', activity.firstTime === null ? '—' : daysText(activity.activeForDays),
          // The word and the date are one text; the exact time is in the title, the same for every reader.
          activity.firstTime === null ? null : h('span', {title: formatUTC(activity.firstTime)}, say(`Since ${dayName(activity.firstTime)}`)), 'active-for'),
        // Beside "Active for", the days that really had a transaction, out of that whole span.
        current.capped ? null : fact('Days active', figure(whole(activity.activeDays)),
          activity.activeForDays === 1 ? say('Out of 1 day') : activity.activeForDays > 1 ? say(`Out of ${whole(activity.activeForDays)} days`) : null, 'days-active'),
        current.capped ? null : fact('Longest streak', daysText(activity.longestRun.days), activity.longestRun.days > 1
          ? figure(`${shortDay(attempt(() => Date.parse(activity.longestRun.first + 'T12:00:00Z'), 0))} – ${shortDay(attempt(() => Date.parse(activity.longestRun.last + 'T12:00:00Z'), 0))}`) : null, 'longest-streak')),
      insights.balance.status === 'ready' && insights.balance.points.length ? h(charts.ChartFrame, {title: 'Balance', titleHint: hint('balance-history'), level: 3, className: 'wallet-frame', summary: 'XRS balance after each transfer.', table: balanceTable(insights)},
        h(BalanceChart, {insights})) : null,
      // The calendar is a small drawing: on a wide page it sits beside the daily bars rather than alone in a wide box.
      h('div', {className: 'wallet-flow-row'},
        h(charts.ChartFrame, {title: 'XRS in and out', titleHint: hint('xrs-in-out'), level: 3, className: 'wallet-frame', table: moved ? flowTable(groups) : null,
          summary: groups.some(group => group.days > 1) ? 'Each bar covers more than one day.' : 'Received above the line and sent below it, for each day.'},
          moved ? h(FlowChart, {groups}) : h('p', {className: 'wallet-parties-empty'}, say('No transactions in this range.'))),
        h(charts.ChartFrame, {title: 'Activity by day', titleHint: hint('activity-calendar'), level: 3, className: 'wallet-frame', summary: 'Transactions on each day over the last three months.', table: calendarTable(calendar)},
          h(CalendarChart, {calendar}))),
      h('div', {className: 'wallet-parties-row'},
        parties('Received from', insights.counterparties.received, 'Nothing received in this range.', 0),
        parties('Sent to', insights.counterparties.sent, 'Nothing sent in this range.', 1)));
  }

  const tokens = createWalletTokens(React, {kit, link, api, history, network, wait, cancel, doc});
  return Object.freeze({WalletCharts, WalletTokens: tokens.WalletTokens});
}

/* ---- A wallet's tokens ------------------------------------------------------------- */

/** Tokens on one page of a wallet's Tokens section, as the archive serves them. */
export const WALLET_TOKENS_PAGE = 10;
/** A holder list is used for a balance only when it is complete within one read of this many rows. */
export const HOLDER_LIST_MAX = 100;
/** Holder reads (with the token's record after each) that run at the same time. */
export const HOLDER_READS_AT_ONCE = 3;
/** Pools of a token whose live reserves are read for the add-up guard on a wallet's page. */
export const WALLET_POOL_READS = 3;
/**
 * While the archive is still counting a wallet's tokens, it is asked again after each of these waits in turn,
 * and then after the last one each time. A wait that ends while the page is hidden asks once the page is shown.
 */
export const COUNTING_RETRY_MS = Object.freeze([15_000, 30_000, 60_000, 120_000]);
const GUARD_SENTENCE = 'The network\'s list of holders for this token adds up to more than exists, so the balances are not shown.';
const TOO_MANY_HOLDERS = 'Too many holders to look this up here.';
const MARK_WORDS_SHOWN = Object.freeze({network: 'Made by the Xeris network', checked: 'Checked by Xeris'});
/**
 * The only tokens whose amounts tokenAmount() (src/token-amounts.mjs) gives a value in money on
 * Mainnet: wXRS at the XRS price, xUSDC as dollars. A page of tokens with neither has no Value column.
 */
export const VALUED_TOKENS = Object.freeze(['xrs_native', 'xeris_usdc']);

/**
 * Every fixed English string of the Tokens section, for the page translator's catalog. The
 * phrases with a number in them ("Lifetime tokens: 12", "Lifetime tokens: more than 1,000",
 * "Counted up to block 206,548.", "Page 2", "Block 206,548") are each one text a pattern answers.
 */
export const WALLET_TOKEN_TEXT = Object.freeze(['Tokens', 'Tokens this wallet has received, sent or burned.', 'Token', 'Balance now', 'Value',
  'Last moved', TOO_MANY_HOLDERS, GUARD_SENTENCE, 'This wallet\'s tokens are still being counted.', 'Made by the Xeris network', 'Checked by Xeris',
  'Name hidden by Xeris', 'Tokens of this wallet', 'Token pages', 'First', 'Previous', 'Next', 'Tokens could not be loaded', 'The network could not be reached.',
  'Try again', 'Loading…', 'Not available right now', 'Tokens bought in a launch or in a pool are not listed yet.', 'Adding up the value of the tokens on this page…',
  'This wallet holds none now.', 'The balance is not known, so there is no value.', 'This token uses a network token\'s name, so no value is shown for it.',
  'Its pool could not be read right now.', 'Not looked up on this page. Its own page shows its price.', 'Too small to fetch anything in its pool.',
  'The XRS price is out of date, so no value is shown.', "Estimated from each token's pool and the XRS / xUSDC pool. wXRS is counted at the XRS price."]);

async function eachAtMost(items, size, work) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(size, items.length)}, async () => { while (next < items.length) await work(items[next++]); }));
}

/**
 * Whether the archive's copy of a token's supply and of its listed pools' reserves may stand in for
 * the node's live figures in the add-up check against the node's live holder list. The mix can only
 * err one way. A mint, or a wallet buying from a listed pool, since the copy makes the live list
 * larger against an older, smaller supply or larger reserve: the sum then fails and the live figures
 * are read, so nothing wrong is shown. A burn, or a sale or deposit into a listed pool, since the copy
 * goes the other way: the copied supply or reserve is larger than now, and a list overstated by up to
 * that amount (a node fault, not just a list that is behind) would pass on the copies while the live
 * figures catch it. The archive cannot tell a burn from a send in its counts, so the copies decide
 * only when it shows that nothing of either kind came after them:
 *  - no move of the token at all, of any kind or outcome, after its supply was copied
 *    (`activity.last_slot` below the record's `read_at_slot`; with no activity row, only when the
 *    moves are known to be counted, which `pools_complete` implies);
 *  - no pool event of the token after any listed pool was copied (`pools_complete`: every listed
 *    pool was read after the token's newest pool event), or no pool listed.
 * Wrapped XRS (`xrs_native`) follows the same rule: the archive counts wrapping XRS as an issue of
 * it and unwrapping as a burn, so its activity shows either one after the copy.
 * The one case left is a burn or a pool trade in blocks after the archive's tip, which it has not
 * counted yet: only there could live figures differ, and only for a list overstated by no more than
 * that one recent amount. The archive's next refresh counts it and sends the token to the live check.
 * This holds only for a fresh answer from the archive: a kept copy (`coverage.stale`) may be days
 * old, so walletTokenBalance() never lets one stand in for the live figures.
 */
export function archiveFiguresCurrent(record) {
  const token = record?.token, activity = record?.activity ?? null;
  if (!token || !Number.isSafeInteger(token.read_at_slot)) return false;
  const pools = Array.isArray(record.pools) ? record.pools.slice(0, WALLET_POOL_READS) : [];
  if (pools.length && record.pools_complete !== true) return false;
  if (activity === null) return record.pools_complete === true;
  if (typeof activity !== 'object') return false;
  return activity.last_slot == null || Number.isSafeInteger(activity.last_slot) && activity.last_slot < token.read_at_slot;
}

/** The token's side of a pool's reserves, or null when the pool row does not say which side it is. */
function tokenSide(pool, tokenId) {
  if (!pool || typeof pool !== 'object') return null;
  return pool.token_a === tokenId ? pool.reserve_a ?? null : pool.token_b === tokenId ? pool.reserve_b ?? null : null;
}

/**
 * How much of one token a wallet holds now, as far as the network's own lists allow:
 *  - {state: 'held', raw} or {state: 'zero'}: the token's holder list is complete (as many rows as
 *    its holder count, no next page, at most HOLDER_LIST_MAX rows) and adds up (holdersCheck());
 *  - {state: 'too-many'}: the read shows more holders than one read of HOLDER_LIST_MAX rows holds
 *    ("Too many holders to look this up here.");
 *  - {state: 'guard'}: the list adds up to more than exists, on live figures (the guard's sentence);
 *  - {state: 'unknown'}: a read failed or was a kept copy, a figure was not readable, or the list is
 *    short of its own count for another reason (no count, rows missing with no next page, a read cut
 *    or stopped).
 * The order of evidence keeps node reads few. The live holder list is first checked against the
 * archive record's own supply and the reserves of its first WALLET_POOL_READS listed pools; when
 * those copies are a fresh archive answer and current (archiveFiguresCurrent()) and the sum adds up, the answer is given with
 * no further read. Otherwise the node is read for the supply now (one exact read) and the live
 * reserves of the same pools, and those decide: adds up, a balance; does not, the guard's sentence;
 * any of them missing, failed or a kept copy, undecided. The guard's sentence is never given on the
 * archive's copies alone. Every read runs one after the other, so a page's HOLDER_READS_AT_ONCE
 * workers never have more node reads in flight than that. `token` is the record's registry row when
 * it was read (for the Xeris list's words), `tipSlot` the archive's tip then. For a token on the Xeris
 * list the record is read with every answer, 'too-many' and 'unknown' too, so its words never depend
 * on how many holders it has.
 * Every answer given once the token's record was read also carries what was read for it, so its value needs
 * no read twice: `record` (the record's data), `recordStale` (a kept copy), `supplyRaw` (the supply the list
 * was checked against: the node's live one when it was read, else the record's) and `live` (Map of pool ID to
 * the live state of each pool read for the check, empty when the record's copies settled it).
 */
export async function walletTokenBalance({api, history, address, tokenId, network = history?.network ?? 'mainnet'}) {
  const readRecord = async () => {
    try { return typeof history?.tokenRecord === 'function' ? await history.tokenRecord(tokenId) : null; } catch { return null; }
  };
  const ownRow = record => record?.data?.token?.token_id === tokenId ? {token: record.data.token, tipSlot: record.coverage?.tip?.slot ?? null} : {};
  // A token on the Xeris list keeps its words whatever its holder list shows: its record is read even when no
  // balance can be (at most one archive read for each listed token on the page).
  const listedHere = () => { try { return Boolean(entryOf(network, tokenId)); } catch { return false; } };
  const undecided = async state => listedHere() ? {state, ...ownRow(await readRecord())} : {state};
  let holders;
  try { holders = await api.holdersPage(tokenId, {limit: HOLDER_LIST_MAX, optional: true}); } catch { return undecided('unknown'); }
  if (!holders || !Array.isArray(holders.rows)) return undecided('unknown');
  if (holders.complete !== true || holders.rows.length > HOLDER_LIST_MAX) {
    // "Too many" only when the read itself shows more than one read holds: a next page, or a count past it.
    const more = holders.next != null || holders.rows.length > HOLDER_LIST_MAX || Number.isSafeInteger(holders.total) && holders.total > HOLDER_LIST_MAX;
    return undecided(more ? 'too-many' : 'unknown');
  }
  const record = await readRecord();
  const token = record?.data?.token, tipSlot = record?.coverage?.tip?.slot ?? null;
  if (!token || token.token_id !== tokenId) return {state: 'unknown'};
  // What was read on the way, handed on so the value of a holding needs no read made twice: the record
  // (its pools are the candidates), whether it is a kept copy, the supply the balance was checked
  // against, and the live states of the pools read for the check.
  const known = {record: record.data, recordStale: record.coverage?.stale === true, supplyRaw: unitsOf(token.current_supply), live: new Map()};
  const answer = fields => ({...fields, token, tipSlot, ...known});
  const balances = holders.rows.map(row => row?.balance ?? row?.amount);
  const decided = check => {
    if (check !== 'adds-up') return answer({state: 'unknown'});
    const mine = holders.rows.find(row => row?.address === address);
    if (!mine) return answer({state: 'zero'});
    const raw = unitsOf(mine.balance ?? mine.amount);
    return raw === null ? answer({state: 'unknown'}) : answer({state: 'held', raw});
  };
  const pools = (Array.isArray(record.data.pools) ? record.data.pools : []).filter(pool => typeof pool?.pool_id === 'string').slice(0, WALLET_POOL_READS);
  // First the archive's own copies: when they are current and the sum adds up, no node read is needed.
  if (record.coverage?.stale !== true && archiveFiguresCurrent(record.data)) {
    const copied = pools.map(pool => tokenSide(pool, tokenId));
    if (!copied.includes(null) && holdersCheck(token.current_supply, balances, copied) === 'adds-up') return decided('adds-up');
  }
  // Then the node's live figures: the total supply now, in one exact read.
  let live = null;
  try { live = typeof api?.token === 'function' ? await api.token(tokenId, {optional: true}) : null; } catch { live = null; }
  if (!live || live.token_id !== tokenId || live.stale === true) return answer({state: 'unknown'});
  known.supplyRaw = unitsOf(live.current_supply);
  // Each listed pool's reserves now; a pool that cannot be read live leaves the check undecided.
  const reserves = [];
  for (const pool of pools) {
    let state = null;
    try { state = typeof api?.poolState === 'function' ? await api.poolState(pool.pool_id, {optional: true}) : null; } catch { state = null; }
    if (!state || state.stale === true) return answer({state: 'unknown'});
    known.live.set(pool.pool_id, {...state, id: pool.pool_id});
    reserves.push(state.token_a === tokenId ? state.reserve_a : state.token_b === tokenId ? state.reserve_b : '0');
  }
  const check = holdersCheck(live.current_supply, balances, reserves);
  return check === 'too-many' ? answer({state: 'guard'}) : decided(check);
}

/* ---- What a wallet's tokens would fetch now ------------------------------------------ */

/** Pool reads a page of a wallet's tokens may make for their values, on top of its balance reads. */
export const WALLET_PRICE_READS = 10;
/** Why a value cell shows a dash instead of a figure. Each is one fixed text. */
export const VALUE_DASH = Object.freeze({
  zero: 'This wallet holds none now.',
  unknown: 'The balance is not known, so there is no value.',
  copy: 'This token uses a network token\'s name, so no value is shown for it.',
  unread: 'Its pool could not be read right now.',
  cap: 'Not looked up on this page. Its own page shows its price.',
  nothing: 'Too small to fetch anything in its pool.',
  outdated: 'The XRS price is out of date, so no value is shown.',
});
const LAUNCH_LEDE = 'Tokens bought in a launch or in a pool are not listed yet.';
const ADDING_UP = 'Adding up the value of the tokens on this page…';
const TOTAL_PREFIX = 'Value of the tokens listed on this page: about ';
// A pool read that failed or could not be made, told apart from a contract that is not a pool (null).
const UNREAD = Object.freeze({unread: true});

/**
 * The pools that may price a token in a wallet's list, at most WALLET_POOL_READS: the first pools of its
 * archive record (the archive lists the priceable ones first, largest quote side first), then its launch's
 * pool when the launch has finished and the pool is not listed yet. The record gives the IDs only; the
 * reserves always come from the node.
 */
export function priceCandidates(record, tokenId) {
  const out = [];
  for (const pool of Array.isArray(record?.pools) ? record.pools : []) {
    if (out.length >= WALLET_POOL_READS) break;
    if (isTokenId(pool?.pool_id) && !out.includes(pool.pool_id)) out.push(pool.pool_id);
  }
  const launch = record?.launch;
  if (out.length < WALLET_POOL_READS && launch && launch.finalized === true && isTokenId(launch.dex_pool_id) && !out.includes(launch.dex_pool_id) &&
    (launch.token_id == null || launch.token_id === tokenId)) out.push(launch.dex_pool_id);
  return out;
}

const heldRaw = balance => balance?.state === 'held' && typeof balance.raw === 'string' && balance.raw !== '0' ? balance.raw : null;
const holdsNone = balance => balance?.state === 'zero' || balance?.state === 'held' && balance.raw === '0';

/**
 * Which pools each row of a page reads for its value, in page order: Map<tokenId, {reads, candidates}> for a row
 * that is valued through its pools (`reads` are the candidates its balance check did not already read live), or
 * {skip} with the reason it reads nothing: 'zero' (holds none), 'unknown' (no balance), 'network' (wXRS or xUSDC,
 * valued without a pool), 'copy' (uses a network token's name: `lookalike(tokenId)`), 'no-record', or 'cap'. A row
 * gets all its reads or none, within WALLET_PRICE_READS for the page; a row that does not fit is skipped and a
 * later one that fits still gets its reads. Without a fresh XRS price (`priced` false) nothing is planned: an
 * empty Map.
 */
export function planPriceReads(rows, balances, {priced = true, lookalike = () => false, cap = WALLET_PRICE_READS} = {}) {
  const plan = new Map();
  if (!priced) return plan;
  let left = cap;
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = row?.token_id;
    if (typeof id !== 'string' || plan.has(id)) continue;
    const balance = balances instanceof Map ? balances.get(id) : null;
    if (holdsNone(balance)) { plan.set(id, {skip: 'zero'}); continue; }
    if (heldRaw(balance) === null) { plan.set(id, {skip: 'unknown'}); continue; }
    if (VALUED_TOKENS.includes(id)) { plan.set(id, {skip: 'network'}); continue; }
    let copy = false;
    try { copy = lookalike(id) === true; } catch { copy = false; }
    if (copy) { plan.set(id, {skip: 'copy'}); continue; }
    if (!balance.record) { plan.set(id, {skip: 'no-record'}); continue; }
    const candidates = priceCandidates(balance.record, id);
    const reads = candidates.filter(pool => !(balance.live instanceof Map && balance.live.has(pool)));
    if (reads.length > left) { plan.set(id, {skip: 'cap'}); continue; }
    left -= reads.length;
    plan.set(id, {reads, candidates});
  }
  return plan;
}

// A row of the node's list of pools (or a contract record) as a pool state with its ID; null when it is not one.
function poolStateOf(record) {
  const id = [record?.pool_id, record?.id, record?.contract_id].find(value => typeof value === 'string');
  const state = record?.params && typeof record.params === 'object' ? record.params : record?.state && typeof record.state === 'object' && !record.token_a ? record.state : record;
  if (!isTokenId(id) || !state || !isTokenId(state.token_a) || !isTokenId(state.token_b) || unitsOf(state.reserve_a) === null || unitsOf(state.reserve_b) === null) return null;
  const active = typeof record.is_active === 'boolean' ? record.is_active : typeof state.is_active === 'boolean' ? state.is_active : null;
  return {id, token_a: state.token_a, token_b: state.token_b, reserve_a: unitsOf(state.reserve_a), reserve_b: unitsOf(state.reserve_b),
    fee_bps: Number.isInteger(state.fee_bps) ? state.fee_bps : null, is_active: active};
}

/**
 * The live states of the pools a plan (planPriceReads) reads: Map<poolId, state | null | {unread: true}>, where
 * null is a contract that is not a pool. With two or more pools to read, the first page of pools is read once
 * first (the same request as the token page and the Pools list, so the CDN shares it); a pool found on a page
 * the node answered now is not read again. The rest are read one by one, HOLDER_READS_AT_ONCE at a time. A
 * read that fails or answers with a kept copy is {unread: true}.
 */
export async function readPricePools(api, plan, {atOnce = HOLDER_READS_AT_ONCE} = {}) {
  const wanted = [...new Set([...(plan instanceof Map ? plan.values() : [])].flatMap(entry => Array.isArray(entry?.reads) ? entry.reads : []))];
  const found = new Map();
  if (!wanted.length) return found;
  if (wanted.length >= 2 && typeof api?.page === 'function') {
    try {
      const page = await api.page('pools', {limit: 25, optional: true});
      if (page && page.stale !== true && Array.isArray(page.rows)) {
        for (const record of page.rows) { const state = poolStateOf(record); if (state && wanted.includes(state.id) && !found.has(state.id)) found.set(state.id, state); }
      }
    } catch { /* each pool is read on its own instead */ }
  }
  await eachAtMost(wanted.filter(id => !found.has(id)), atOnce, async id => {
    let state;
    try { state = typeof api?.poolState === 'function' ? await api.poolState(id, {optional: true}) : undefined; } catch { state = undefined; }
    found.set(id, state === null ? null : !state || typeof state !== 'object' || state.stale === true ? UNREAD : {...state, id});
  });
  return found;
}

/**
 * What one row's Value cell says, decided from what has been read; pure, so the cell and the total line read
 * the same answer. Returns
 *  - {waiting: true} while its balance or its pools are still being read;
 *  - {network: 'xrs'|'usd', raw}: wXRS at the XRS price, xUSDC as dollars;
 *  - {via, quote, quoteRaw}: what its pool would pay now for the whole balance (holdingValue);
 *  - {dash, title}: no value, `dash` the words a screen reader hears and `title` the same or "Only some pools were checked.".
 * `plan` is the row's entry of planPriceReads (null before the plan is made), `pools` the states readPricePools
 * gave (null before they are read), `priceStale` whether the XRS price is out of date, `xrsQuote` money's XRS price.
 */
export function walletTokenValue({tokenId, balance, plan = null, pools = null, lookalike = false, priceStale = false, xrsQuote = null, network = 'mainnet'} = {}) {
  const none = words => ({dash: words, title: words});
  if (!balance) return {waiting: true};
  if (holdsNone(balance)) return none(VALUE_DASH.zero);
  const raw = heldRaw(balance);
  if (raw === null) return none(VALUE_DASH.unknown);
  if (tokenId === XRS_TOKEN) return {network: 'xrs', raw};
  if (tokenId === USDC_TOKEN) return {network: 'usd', raw};
  if (lookalike || plan?.skip === 'copy') return none(VALUE_DASH.copy);
  if (priceStale) return none(VALUE_DASH.outdated);
  if (plan?.skip === 'cap') return none(VALUE_DASH.cap);
  if (plan?.skip === 'no-record' || !balance.record) return none(NO_PRICE_TEXT['not-found']);
  if (!plan || !Array.isArray(plan.candidates)) return {waiting: true};
  const live = balance.live instanceof Map ? balance.live : new Map();
  if (plan.reads.length && !(pools instanceof Map)) return {waiting: true};
  const states = plan.candidates.map(id => live.has(id) ? live.get(id) : pools?.has(id) ? pools.get(id) : UNREAD);
  const unread = states.some(state => state?.unread === true);
  const record = balance.record, listed = Array.isArray(record.pools) ? record.pools : [];
  // "No pool" may be said only of a whole list: a fresh record, every pool it lists read now, none failing.
  const complete = balance.recordStale !== true && record.pools_complete === true && record.pool_count === listed.length &&
    listed.every(pool => plan.candidates.includes(pool?.pool_id)) && !unread;
  let answer;
  try {
    answer = holdingValue(states.filter(state => state && state.unread !== true), {tokenId, amountRaw: raw, supplyRaw: balance.supplyRaw ?? null, complete, xrsQuote, network});
  } catch { answer = {none: 'not-found', complete: false}; }
  if (answer.quoteRaw) return {via: answer.via, quote: answer.quote, quoteRaw: answer.quoteRaw};
  if (answer.none === 'kept' || unread) return none(VALUE_DASH.unread);
  if (answer.none === 'zero') return none(VALUE_DASH.nothing);
  if (answer.none === 'copy') return none(VALUE_DASH.copy);
  const words = NO_PRICE_TEXT[answer.none] ?? NO_PRICE_TEXT['not-found'];
  return {dash: words, title: answer.none === 'not-found' && answer.complete !== true ? SOME_POOLS_CHECKED : words};
}

/**
 * The total of the values a page shows, as money.fromParts takes it: {xrsRaw, usdMicros} (BigInt sums, which may
 * pass u64), and how many rows have one. Only rows whose cell shows a figure are added: wXRS at its balance,
 * xUSDC at its balance, and every other token at what its pool would pay, by the pool's quote token.
 */
export function walletTotalParts(values) {
  let xrsRaw = 0n, usdMicros = 0n, count = 0;
  for (const value of values) {
    if (!value) continue;
    const add = value.network === 'xrs' ? ['x', value.raw] : value.network === 'usd' ? ['u', value.raw]
      : value.quoteRaw ? [value.quote === USDC_TOKEN ? 'u' : value.quote === XRS_TOKEN ? 'x' : null, value.quoteRaw] : null;
    if (!add || !add[0] || !/^\d{1,40}$/.test(add[1])) continue;
    if (add[0] === 'x') xrsRaw += BigInt(add[1]); else usdMicros += BigInt(add[1]);
    count++;
  }
  return {xrsRaw, usdMicros, count};
}

/**
 * The Tokens section of a wallet's page (Mainnet). `deps`: {kit, link(to, children, props),
 * api (tokenMeta, holdersPage, token, poolState), history (addressTokens, tokenMeta, tokenRoutesAvailable, tokenRecord), network,
 * wait(run, ms) and cancel(id), the timers, doc, the page's document (whether it is hidden)}.
 * Returns {WalletTokens}, a component taking {address}. It draws nothing on Testnet, while the
 * archive has no token tables (history answers null), for a wallet with no tokens, and until the
 * first page has arrived; it says so in plain words while the archive is still counting, and asks again after
 * the waits of COUNTING_RETRY_MS, so the section appears once the archive is ready.
 * Each page costs one archive page, one names read, and for each of its tokens one holder read
 * (plus, when the holder list is complete or the token is on the Xeris list, the token's archive record; and only when the record's
 * own figures do not settle it, one exact read of the token and the live state of up to
 * WALLET_POOL_READS of its pools). The names are read first, then the
 * balances HOLDER_READS_AT_ONCE tokens at a time, so the page never has more node reads in flight than that.
 * Once the archive serves its launch-day routes (history.servesLaunchDayRoutes()) and the money layer (kit.useMoney) has an XRS
 * price, every row has a Value cell: what its pool would pay now for the balance shown (walletTokenValue), and a
 * total under the table. Those values cost, after every balance is in and only with a fresh XRS price, at most one
 * first page of pools and WALLET_PRICE_READS pool reads (readPricePools), still HOLDER_READS_AT_ONCE at a time.
 */
export function createWalletTokens(React, {kit = null, link = null, api = null, history = null, network = history?.network ?? 'mainnet',
  wait = (run, ms) => setTimeout(run, ms), cancel = id => clearTimeout(id), doc = globalThis.document ?? null} = {}) {
  const h = React.createElement, K = kit || {};
  const attempt = (run, fallback = null) => { try { return run() ?? fallback; } catch { return fallback; } };
  const say = text => attempt(() => typeof K.t === 'function' ? K.t(text) : text, text);
  const go = (to, children, props = {}) => typeof link === 'function' ? link(to, children, props) : h('a', {href: to, ...props}, children);
  const term = (id, label) => typeof K.Term === 'function' ? h(K.Term, {id}, label) : label;
  const hint = id => typeof K.Hint === 'function' ? h(K.Hint, {id}) : null;
  const fiat = props => typeof K.Fiat === 'function' ? h(K.Fiat, props) : null;
  const figure = (text, props = {}) => h('span', {translate: 'no', ...props, className: 'wallet-token-num' + (props.className ? ' ' + props.className : '')}, text);
  const hidden = text => h('span', {className: 'sr-only'}, text);
  const dash = (title = null) => h('span', {className: 'wallet-token-missing', title: title || undefined},
    h('span', {'aria-hidden': 'true'}, '—'), hidden(title || 'Not available right now'));
  // A dash whose reason is also seen: quiet text under it on a phone's card (where no title shows), heard by a screen
  // reader everywhere, and on wider screens left to the title so a page of dashes does not repeat its sentences.
  const reasoned = (reason, title = reason) => h('span', {className: 'wallet-token-missing', title: title || undefined},
    h('span', {'aria-hidden': 'true'}, '—'), h('span', {className: 'wallet-token-reason'}, reason));
  const mainnet = network === 'mainnet';
  // Each address keeps its own place in its pages; the Charts module may be shared by every wallet page.
  // The names come through the one archive seam every list uses (archiveMetaRoute): it asks only once the archive has
  // said it serves token routes, gives the node the names after ARCHIVE_META_WAIT_MS at most, and leaves a route that
  // is still counting alone for a while. Without it, api.tokenMeta() keeps its own seam.
  const archiveMeta = attempt(() => archiveMetaRoute(history, {setTimer: wait, clearTimer: cancel}));
  const metaRead = ids => typeof api?.tokenMeta === 'function'
    ? Promise.resolve().then(() => api.tokenMeta(ids, typeof archiveMeta === 'function' ? {archive: archiveMeta} : {})).catch(() => new Map())
    : Promise.resolve(new Map());

  function TokenName({row, meta, shared, balance}) {
    const id = row.token_id, known = meta?.token_id === id ? meta : null;
    const label = known ? attempt(() => tokenLabel(known, network, {shared}), {symbol: null, showId: true, hidden: false}) : {symbol: null, showId: true, hidden: false};
    const idText = shortTokenId(id);
    // The Xeris list's words only from the token's own record, read recently enough (verified-tokens.mjs decides).
    const mark = balance?.token ? attempt(() => markOf(balance.token, network, {tipSlot: balance.tipSlot})) : null;
    return h('span', {className: 'wallet-token-name'},
      go('/token/' + encodeURIComponent(id), label.symbol !== null ? h('bdi', {translate: 'no'}, tokenMark(h,network,id,label.hidden), label.symbol) : h('code', {translate: 'no'}, tokenMark(h,network,id,label.hidden), idText),
        {title: id, className: 'wallet-token-link'}),
      label.symbol !== null && label.showId ? h('code', {className: 'wallet-token-id', translate: 'no', title: id}, idText) : null,
      label.hidden ? h('span', {className: 'wallet-token-quiet'}, 'Name hidden by Xeris')
        : mark && MARK_WORDS_SHOWN[mark] ? h('span', {className: 'wallet-token-quiet'}, MARK_WORDS_SHOWN[mark]) : null);
  }

  function BalanceCell({row, meta, balance}) {
    if (!balance) return h('span', {className: 'wallet-token-waiting', 'aria-busy': 'true'}, h('span', {className: 'loading-circle', 'aria-hidden': 'true'}), hidden('Loading…'));
    if (balance.state === 'too-many') return reasoned(TOO_MANY_HOLDERS);
    if (balance.state === 'guard') return reasoned(GUARD_SENTENCE);
    if (balance.state === 'zero') return figure(localCount(0));
    if (balance.state !== 'held') return reasoned('Not available right now', null);
    const amount = attempt(() => tokenAmount(balance.raw, row.token_id, meta, {network}));
    if (!amount) return reasoned('Not available right now', null);
    return amount.kind === 'tokens' ? figure(localText(amount.number), {title: amount.cut ? localText(amount.full) : undefined}) : figure(localText(amount.text));
  }

  // A value worked out for one row (walletTokenValue), in the reader's currency: "About $1,234.56", or a dash that says why not.
  // When the balance itself is not known, the Balance cell already shows why, so on a phone's card the Value dash stays bare.
  function WorthCell({value}) {
    if (value.waiting) return h('span', {className: 'wallet-token-waiting', 'aria-busy': 'true'}, h('span', {className: 'loading-circle', 'aria-hidden': 'true'}), hidden('Loading…'));
    if (value.dash === VALUE_DASH.unknown) return h('span', {className: 'wallet-token-missing', title: value.title || undefined}, h('span', {'aria-hidden': 'true'}, '—'), hidden(value.dash));
    if (value.dash) return reasoned(value.dash, value.title);
    const outdated = reasoned(VALUE_DASH.outdated), className = 'fiat-secondary wallet-token-fiat';
    if (value.network === 'xrs') return fiat({raw: value.raw, prefix: 'About ', className, fallback: dash()});
    if (value.network === 'usd') return fiat({usdMicros: value.raw, prefix: 'About ', className, fallback: dash()});
    return fiat({via: value.via, raw: value.quoteRaw, prefix: 'About ', className, fallback: outdated}) || outdated;
  }

  /**
   * The lines under the table, never above it, so nothing moves the rows when they arrive: "Adding up…" while a value is
   * still being read; then, on a page of more than one row with at least one value, the total and where it comes from;
   * then how many rows that hold something show no value. The total is left out when money cannot stand behind it
   * (an XRS price out of date); the count stays.
   */
  function TotalLines({values, rows, outdated}) {
    const waiting = values.some(value => value?.waiting);
    const sum = waiting ? null : walletTotalParts(values);
    const missing = waiting ? 0 : values.filter(value => value?.dash && value.dash !== VALUE_DASH.zero).length;
    const totalLine = sum && sum.count > 0 && rows > 1 && !outdated ? fiat({parts: {xrsRaw: sum.xrsRaw, usdMicros: sum.usdMicros}, prefix: TOTAL_PREFIX,
      className: 'wallet-tokens-sum'}) : null;
    return h('div', {className: 'wallet-tokens-total', role: 'status', 'aria-live': 'polite'},
      waiting ? h('p', {className: 'wallet-tokens-adding'}, ADDING_UP) : null,
      totalLine ? h('p', {className: 'wallet-tokens-value'}, totalLine) : null,
      totalLine ? h('p', {className: 'wallet-tokens-source'}, MANY_PROVENANCE) : null,
      missing > 0 ? h('p', {className: 'wallet-tokens-unvalued'}, say(`Tokens on this page with no value shown: ${localCount(missing)}`)) : null);
  }

  function ValueCell({row, meta, balance}) {
    if (balance?.state !== 'held') return dash();
    const amount = attempt(() => tokenAmount(balance.raw, row.token_id, meta, {network}));
    // Only the network's own tokens have a value here: wXRS at the XRS price, xUSDC as dollars (the fiat-value bubble's words).
    const worth = amount?.worth === 'xrs' ? fiat({raw: amount.units, className: 'fiat-secondary wallet-token-fiat'})
      : amount?.worth === 'usd' ? fiat({usdMicros: amount.units, className: 'fiat-secondary wallet-token-fiat'}) : null;
    return worth || dash();
  }

  // A token named like wXRS, xUSDC or XRS gets no value, even through its own pool: by its record's row, else its names-read row.
  const isLookalike = (id, balance, meta) => {
    const row = balance?.token?.token_id === id ? balance.token : meta?.token_id === id ? meta : null;
    return row ? Boolean(attempt(() => networkLookalikeOf(row, network))) : false;
  };

  function WalletTokens({address, onAvailable}) {
    // The money layer: whether an XRS price exists decides the Value column, and only a fresh one lets pools be read.
    const money = attempt(() => typeof K.useMoney === 'function' ? K.useMoney() : K.money ?? null);
    const snapshot = attempt(() => money?.snapshot?.()) || {};
    const fresh = snapshot.available === true && snapshot.priceStale !== true;
    const [pages, setPages] = React.useState({address, stack: [null], index: 0});
    const [state, setState] = React.useState({key: null, status: 'loading'}), [retry, setRetry] = React.useState(0);
    const shown = React.useRef(null), heading = React.useRef(null), moved = React.useRef(false);
    // How many answers in a row said the archive is still counting this wallet's tokens, and whether the last one did.
    const counting = React.useRef({address, times: 0, now: false});
    const place = pages.address === address ? pages : {address, stack: [null], index: 0};
    const cursor = place.stack[place.index] ?? null, key = address + '\n' + (cursor ?? '') + '\n' + retry;
    React.useEffect(() => {
      let alive = true, timer = null, onShown = null;
      const set = change => { if (alive) setState(previous => previous.key === key ? {...previous, ...change} : {key, ...change}); };
      const hidden = () => attempt(() => doc?.visibilityState === 'hidden', false);
      const forget = () => { if (onShown) attempt(() => doc.removeEventListener('visibilitychange', onShown)); onShown = null; };
      const again = () => { if (alive) setRetry(value => value + 1); };
      // Still counting: ask again after the next wait, or, when the wait ends on a hidden page, once it is shown.
      const later = () => {
        if (counting.current.address !== address) counting.current = {address, times: 0, now: false};
        const delay = COUNTING_RETRY_MS[Math.min(counting.current.times, COUNTING_RETRY_MS.length - 1)];
        counting.current = {address, times: counting.current.times + 1, now: true};
        timer = wait(() => {
          timer = null;
          if (!alive) return;
          if (!hidden()) return again();
          onShown = () => { if (!hidden()) { forget(); again(); } };
          if (!attempt(() => { doc.addEventListener('visibilitychange', onShown); return true; }, false)) { onShown = null; again(); }
        }, delay);
      };
      const settled = () => { counting.current = {address, times: 0, now: false}; };
      setState({key, status: 'loading'});
      if (!mainnet || typeof history?.addressTokens !== 'function') { set({status: 'absent'}); return () => { alive = false; }; }
      (async () => {
        const answer = await history.addressTokens(address, cursor);
        if (!alive) return;
        if (!answer) { settled(); return set({status: cursor === null ? 'absent' : 'error'}); }
        if (answer.notReady) { later(); return set({status: 'counting'}); }
        settled();
        // Values come with the archive's launch-day routes; before them the section is drawn as it always was.
        let launchDayOn = false;
        try { launchDayOn = mainnet && typeof history.servesLaunchDayRoutes === 'function' && await history.servesLaunchDayRoutes() === true; } catch { launchDayOn = false; }
        if (!alive) return undefined;
        const rows = (Array.isArray(answer.data) ? answer.data : []).filter(row => isTokenId(row?.token_id) && Number.isSafeInteger(row.last_slot));
        set({status: 'ready', rows, next: answer.next ?? null, total: Number.isSafeInteger(answer.total) ? answer.total : null,
          through: Number.isSafeInteger(answer.counted_through_slot) ? answer.counted_through_slot : null, meta: new Map(), balances: new Map(),
          launchDayOn, settled: false, plan: null, pools: null});
        const ids = rows.map(row => row.token_id);
        if (!ids.length) return set({settled: true});
        // The names first: their fallback is the node's exact reads, three at a time, and the balances' reads wait for it.
        const found = await metaRead(ids);
        if (!alive) return undefined;
        set({meta: found instanceof Map ? found : new Map()});
        await eachAtMost(ids, HOLDER_READS_AT_ONCE, async id => {
          if (!alive) return;
          const balance = await walletTokenBalance({api, history, address, tokenId: id, network}).catch(() => ({state: 'unknown'}));
          if (alive) setState(previous => previous.key === key ? {...previous, balances: new Map(previous.balances).set(id, balance)} : previous);
        });
        // Every balance is in: the values' pool reads may start (never while a balance read is still in flight).
        return set({settled: true});
      })().catch(() => { settled(); set({status: cursor === null ? 'absent' : 'error'}); });
      return () => { alive = false; if (timer !== null) attempt(() => cancel(timer)); forget(); };
    }, [key]);
    // The values' pool reads: once every balance of the page is in, and only with a fresh XRS price (one plan and
    // one set of reads per page; a price that turns fresh later starts them then).
    const ready = state.key === key && state.status === 'ready' && state.launchDayOn === true && state.settled === true;
    React.useEffect(() => {
      if (!ready || !fresh || state.plan) return;
      const view = state, lookalike = id => isLookalike(id, view.balances.get(id), view.meta.get(id));
      const plan = planPriceReads(view.rows, view.balances, {priced: true, lookalike});
      setState(previous => previous.key === key ? {...previous, plan} : previous);
      // The answer lands only on the page it was read for (the key), whatever the price did meanwhile.
      readPricePools(api, plan).then(pools => setState(previous => previous.key === key ? {...previous, pools} : previous),
        () => setState(previous => previous.key === key ? {...previous, pools: new Map()} : previous));
    }, [key, ready, fresh]);
    // After Previous or Next, the reader is taken to the top of the section, where the new page begins.
    React.useEffect(() => { if (moved.current && state.key === key && state.status === 'ready') { moved.current = false; attempt(() => heading.current?.focus()); } }, [state.key, state.status]);

    const current = state.key === key ? state : {key, status: 'loading'};
    if (current.status === 'ready') shown.current = {address, place, value: current};
    const kept = current.status === 'loading' && shown.current?.address === address ? shown.current : null;
    const view = current.status === 'ready' ? current : kept?.value ?? null;
    // The wallet can offer the token view as soon as it has content. Keep it available
    // while counting, changing pages or retrying, without another read of this address.
    const countingNow = current.status === 'counting' || current.status === 'loading' && counting.current.now && counting.current.address === address;
    const hasRows = Boolean(view && (place.index > 0 || view.rows.length || view.next));
    const available = countingNow || hasRows || current.status === 'error';
    React.useEffect(() => {
      if (!available || typeof onAvailable !== 'function') return;
      onAvailable(address);
      return () => onAvailable(null);
    }, [available, address, onAvailable]);
    const turn = to => { moved.current = true; setPages(previous => {
      const base = previous.address === address ? previous : {address, stack: [null], index: 0};
      if (to < base.index) return {...base, index: to};
      if (!view?.next) return base;
      return {...base, stack: [...base.stack.slice(0, base.index + 1), view.next], index: base.index + 1};
    }); };
    const titled = h('div', {className: 'history-section-heading wallet-tokens-heading'},
      h('h2', {id: 'wallet-tokens-title', tabIndex: -1, ref: heading}, 'Tokens'), hint('wallet-tokens'));
    // With values, the lede says in a second sentence which tokens the list cannot have yet.
    const lede = (valuing = false) => h('p', {className: 'wallet-tokens-lede'}, h('span', null, 'Tokens this wallet has received, sent or burned.'),
      valuing ? ' ' : null, valuing ? h('span', null, LAUNCH_LEDE) : null);
    const frame = (...children) => framed(false, ...children);
    const framed = (valuing, ...children) => h('section', {className: 'history-view activity-embedded wallet-tokens', 'aria-labelledby': 'wallet-tokens-title'}, titled, lede(valuing), ...children);

    // While the archive is asked again, the counting sentence stays.
    if (countingNow) return frame(h('p', {className: 'wallet-tokens-state', role: 'status'}, 'This wallet\'s tokens are still being counted.'));
    // A later page that cannot be read (its cursor cut, or no longer valid after the chain changed) offers the first page too.
    const restart = () => { moved.current = true; setPages({address, stack: [null], index: 0}); };
    if (current.status === 'error') return frame(h('div', {className: 'history-state', role: 'alert'},
      h('h3', null, 'Tokens could not be loaded'), h('p', null, 'The network could not be reached.'),
      h('div', {className: 'history-state-actions'},
        h('button', {type: 'button', onClick: () => setRetry(value => value + 1)}, 'Try again'),
        place.index > 0 ? h('button', {type: 'button', onClick: restart}, 'First') : null)));
    // Nothing is said on Testnet, without the archive's token tables, before the first page, or for a wallet with no tokens.
    if (!hasRows) return null;
    const busy = view !== current, index = busy ? kept.place.index : place.index;
    const shared = attempt(() => sharedSymbols([...view.meta.values()]), new Set());
    const total = view.total;
    // With the archive's launch-day routes and an XRS price, every row has a Value cell, drawn from the first paint so the
    // column never comes or goes under the reader. Before those routes, a Value column only where a row of this page can
    // have a value (wXRS or xUSDC); otherwise it would be a column of dashes.
    const valuing = mainnet && view.launchDayOn === true && snapshot.available === true;
    const valued = valuing || mainnet && view.launchDayOn !== true && view.rows.some(row => VALUED_TOKENS.includes(row.token_id));
    const values = valuing ? new Map(view.rows.map(row => {
      const balance = view.balances.get(row.token_id) ?? null;
      return [row.token_id, walletTokenValue({tokenId: row.token_id, balance, plan: view.plan?.get(row.token_id) ?? null, pools: view.pools,
        lookalike: balance ? isLookalike(row.token_id, balance, view.meta.get(row.token_id)) : false, priceStale: snapshot.priceStale === true,
        xrsQuote: attempt(() => money?.xrsQuote?.()), network})];
    })) : null;
    const counted = total === null ? null : total > 1000 ? say(`Lifetime tokens: more than ${localCount(1000)}`) : say(`Lifetime tokens: ${localCount(total)}`);
    const step = (text, off, to) => h('button', {type: 'button', 'aria-disabled': off ? 'true' : undefined, onClick: () => { if (!off) turn(to); }}, text);
    const pager = index > 0 || view.next ? h('nav', {className: 'history-pagination activity-pagination wallet-tokens-pager', 'aria-label': 'Token pages'},
      h('div', {className: 'history-pagination-controls'}, index > 0 ? step('Previous', busy, index - 1) : null),
      index > 0 ? h('span', null, say(`Page ${localCount(index + 1)}`)) : h('span', null),
      h('div', {className: 'history-pagination-controls is-end'}, view.next ? step('Next', busy, index + 1) : null)) : null;
    return framed(valuing,
      counted ? h('p', {className: 'wallet-tokens-count'}, counted) : null,
      h('div', {className: 'history-table-wrap history-list-wrap wallet-tokens-wrap' + (busy ? ' activity-refreshing' : ''), tabIndex: 0, role: 'region', 'aria-labelledby': 'wallet-tokens-title', 'aria-busy': busy || undefined},
        h('table', {className: 'history-table wallet-tokens-table' + (valued ? '' : ' is-unvalued')},
          h('caption', {className: 'sr-only'}, 'Tokens of this wallet'),
          h('thead', null, h('tr', null,
            h('th', {scope: 'col'}, 'Token'),
            h('th', {scope: 'col', className: 'history-number'}, 'Balance now'),
            valued ? h('th', {scope: 'col', className: 'history-number'}, valuing ? term('token-value', 'Value') : term('fiat-value', 'Value')) : null,
            // The bubble on "Last moved" (the last issue, send or burn that went through) comes only once the
            // archive serves the launch-day routes; before that the heading stays plain.
            h('th', {scope: 'col'}, view.launchDayOn === true ? term('last-moved', 'Last moved') : 'Last moved'))),
          h('tbody', null, ...view.rows.map(row => {
            const meta = view.meta.get(row.token_id) ?? null, balance = view.balances.get(row.token_id) ?? null;
            return h('tr', {key: row.token_id},
              h('td', {'data-label': 'Token', className: 'wallet-token-cell'}, h(TokenName, {row, meta, shared, balance})),
              h('td', {'data-label': 'Balance now', className: 'history-number wallet-token-balance'}, h(BalanceCell, {row, meta, balance})),
              valued ? h('td', {'data-label': 'Value', className: 'history-number wallet-token-value'},
                valuing ? h(WorthCell, {value: values.get(row.token_id)}) : h(ValueCell, {row, meta, balance})) : null,
              h('td', {'data-label': 'Last moved', className: 'wallet-token-moved'}, go('/block/' + row.last_slot, say(`Block ${localCount(row.last_slot)}`))));
          })))),
      valuing ? h(TotalLines, {values: [...values.values()], rows: view.rows.length, outdated: snapshot.priceStale === true}) : null,
      pager,
      view.through !== null ? h('p', {className: 'wallet-tokens-through'}, say(`Counted up to block ${localCount(view.through)}.`)) : null);
  }

  return Object.freeze({WalletTokens});
}

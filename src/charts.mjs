// Charts for the Network page, drawn as inline SVG with the page's own React. Every
// chart is a picture of numbers the reader can also get as a table, so nothing here
// is the only way to read a value. Geometry is worked out by small pure functions
// (exported and tested); the components only lay that geometry out and keep the one
// piece of state a chart has: which point the reader is looking at.
//
// Colors come only from CSS classes and the chart tokens in styles/80-charts.css, so
// both themes stay in step. Text is always passed as children or attributes, never as
// markup, because block data comes from strangers.
import {localCount} from './numbers.mjs';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const FALLBACK_WIDTH = 640, MIN_WIDTH = 120, MAX_WIDTH = 4000;
const SERIES_SLOTS = 4;
const TABLE_ROWS = 50;
const MAX_TIP_ROWS = 8;
const MAX_TICKS = 400;          // a bad domain can never ask for a million gridlines
const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
// One decimal is finer than a pixel on any screen and keeps paths short.
const px = value => Math.round(value * 10) / 10;

/* ---- Scales and ticks --------------------------------------------------------- */

/**
 * Maps [d0, d1] onto [r0, r1]. A domain of no width (one point) maps to the middle
 * of the range rather than dividing by zero. `invert` goes back from pixels.
 */
export function linearScale([d0, d1] = [0, 1], [r0, r1] = [0, 1]) {
  const span = d1 - d0, usable = finite(span) && span !== 0 && finite(r0) && finite(r1);
  const scale = value => !finite(value) ? r0 : usable ? r0 + (value - d0) / span * (r1 - r0) : (r0 + r1) / 2;
  scale.invert = pixel => usable && r1 !== r0 && finite(pixel) ? d0 + (pixel - r0) / (r1 - r0) * span : d0;
  scale.domain = [d0, d1];
  scale.range = [r0, r1];
  return scale;
}

// 0.1 * 3 is 0.30000000000000004; a tick label must never show that.
const tidy = value => Number(value.toPrecision(12));
/** The smallest 1, 2 or 5 times a power of ten that is at least `raw`. */
function decadeStep(raw) {
  const power = 10 ** Math.floor(Math.log10(raw));
  for (const multiple of [1, 2, 5, 10]) if (multiple * power >= raw * (1 - 1e-12)) return tidy(multiple * power);
  return tidy(10 * power);
}
function ticksFromZero(max, step) {
  const count = Math.min(MAX_TICKS, Math.max(1, Math.ceil(max / step - 1e-9)));
  return Array.from({length: count + 1}, (_, index) => tidy(index * step));
}
const tickCount = count => Number.isInteger(count) && count >= 1 ? Math.min(count, 20) : 4;

/** Ticks for any non-negative number: 0, then 1, 2 or 5 steps, the last at or above `max`. */
export function niceNumberTicks(max, count = 4) {
  count = tickCount(count);
  if (!finite(max) || max <= 0) return [0, 1];
  return ticksFromZero(max, decadeStep(max / count));
}

/** Ticks for something counted (blocks, transactions): whole steps only, never 0.5 of a block. */
export function niceCountTicks(max, count = 4) {
  count = tickCount(count);
  if (!finite(max) || max <= 0) return [0, 1];
  return ticksFromZero(max, Math.max(1, decadeStep(max / count)));
}

// Steps a reader already thinks in: half a second, seconds, then quarter and half minutes.
const SECOND_STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
/** Ticks for a duration in seconds (block time): 0, 2, 4, 6 s; 0, 15, 30 s; 0, 1, 2 min. */
export function niceSecondsTicks(max, count = 4) {
  count = tickCount(count);
  if (!finite(max) || max <= 0) return [0, 1];
  const raw = max / count;
  const step = raw < SECOND_STEPS[0] ? decadeStep(raw) : SECOND_STEPS.find(step => step >= raw * (1 - 1e-12)) ?? decadeStep(raw / 86400) * 86400;
  return ticksFromZero(max, step);
}

const TIME_STEPS = [SECOND, 2 * SECOND, 5 * SECOND, 10 * SECOND, 15 * SECOND, 30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE,
  15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];
/** Minutes the reader's own clock is ahead of UTC at that instant, in milliseconds. */
export const localOffset = ms => { try { const minutes = new Date(ms).getTimezoneOffset(); return finite(minutes) ? -minutes * MINUTE : 0; } catch { return 0; } };

/**
 * Time ticks for [start, end] in ms: at most `maxTicks`, on round clock times in the
 * reader's zone (`offsetMs` says how far it is from UTC). A minute of blocks gets 10 s
 * ticks, forty minutes gets 5 or 10 min ticks, fourteen days gets day ticks.
 * Returns {step, unit: 'second'|'minute'|'day', ticks}.
 */
export function timeTicks(start, end, {maxTicks = 6, offsetMs = localOffset} = {}) {
  if (!finite(start) || !finite(end) || end < start) return {step: null, unit: 'minute', ticks: []};
  maxTicks = Number.isInteger(maxTicks) && maxTicks >= 1 ? Math.min(maxTicks, 50) : 6;
  const span = end - start;
  const step = span === 0 ? MINUTE : TIME_STEPS.find(step => span / step <= maxTicks) ?? Math.ceil(span / maxTicks / DAY) * DAY;
  const unit = step < MINUTE ? 'second' : step < DAY ? 'minute' : 'day';
  const offset = at => { try { const value = offsetMs(at); return finite(value) ? value : 0; } catch { return 0; } };
  const ticks = [];
  // Round in local time, then step; each tick is corrected for its own offset so a
  // change of clocks inside a fortnight still lands on midnight.
  let local = Math.ceil((start + offset(start)) / step) * step;
  for (let guard = 0; guard < MAX_TICKS; guard++, local += step) {
    let at = local - offset(local);
    at = local - offset(at);
    if (at > end) break;
    if (at >= start) ticks.push(at);
  }
  if (span === 0 && !ticks.length) ticks.push(start);
  return {step, unit, ticks};
}

/** Index of the value in ascending `xs` nearest to `x`; a tie goes to the earlier one; -1 when empty. */
export function nearestIndex(xs, x) {
  if (!Array.isArray(xs) || !xs.length || !finite(x)) return -1;
  let low = 0, high = xs.length - 1;
  while (high - low > 1) { const middle = (low + high) >> 1; if (xs[middle] < x) low = middle; else high = middle; }
  return Math.abs(xs[high] - x) < Math.abs(xs[low] - x) ? high : low;
}

/**
 * What a key does to the selected point. Returns the new index (-1 clears) or null
 * when the key is not the chart's, so the page keeps it (Escape with nothing chosen
 * still closes whatever else is open).
 */
export function keyStep(key, active, count) {
  if (!Number.isInteger(count) || count <= 0) return null;
  const at = Number.isInteger(active) && active >= 0 && active < count ? active : -1;
  switch (key) {
    case 'ArrowRight': return at < 0 ? 0 : Math.min(count - 1, at + 1);
    case 'ArrowLeft': return at < 0 ? count - 1 : Math.max(0, at - 1);
    case 'Home': return 0;
    case 'End': return count - 1;
    case 'Escape': return at < 0 ? null : -1;
    default: return null;
  }
}

/* ---- Paths -------------------------------------------------------------------- */

/** "M0,10L5,4…" through [[x, y], …]; empty for no points. */
export function linePath(points) {
  if (!Array.isArray(points) || !points.length) return '';
  return points.map(([x, y], index) => (index ? 'L' : 'M') + px(x) + ',' + px(y)).join('');
}

/** The same line closed down to the baseline, for the soft wash under it. */
export function areaPath(points, baseline) {
  if (!Array.isArray(points) || points.length < 2 || !finite(baseline)) return '';
  const first = points[0], last = points.at(-1);
  return `M${px(first[0])},${px(baseline)}` + points.map(([x, y]) => `L${px(x)},${px(y)}`).join('') + `L${px(last[0])},${px(baseline)}Z`;
}

/** A bar standing on its baseline: round corners at the data end, square where it meets the axis. */
export function barPath(x, y, width, height, radius = 4) {
  if (![x, y, width, height].every(finite) || width <= 0 || height <= 0) return '';
  // The top corners are the small corner token, or square: a narrow or shallow bar never gets a round end.
  const r = width >= 12 && height >= 4 ? clamp(Math.min(radius, height), 0, 4) : 0;
  const bottom = y + height, right = x + width;
  if (r <= 0) return `M${px(x)},${px(bottom)}V${px(y)}H${px(right)}V${px(bottom)}Z`;
  return `M${px(x)},${px(bottom)}V${px(y + r)}A${px(r)},${px(r)} 0 0 1 ${px(x + r)},${px(y)}H${px(right - r)}` +
    `A${px(r)},${px(r)} 0 0 1 ${px(right)},${px(y + r)}V${px(bottom)}Z`;
}

/**
 * Thins a long line to what a screen can show: per pixel column the first, lowest,
 * highest and last point survive, so peaks (a missed turn) are never smoothed away.
 * `points` are [x, y] in pixels, ascending in x.
 */
export function thinLine(points, width) {
  if (!Array.isArray(points) || !finite(width) || width <= 0 || points.length <= width * 4) return Array.isArray(points) ? points : [];
  const out = [];
  let column = null, bucket = [];
  const flush = () => {
    if (!bucket.length) return;
    let low = bucket[0], high = bucket[0];
    for (const point of bucket) { if (point[1] < low[1]) low = point; if (point[1] > high[1]) high = point; }
    const keep = [...new Set([bucket[0], low, high, bucket.at(-1)])].sort((a, b) => bucket.indexOf(a) - bucket.indexOf(b));
    out.push(...keep);
  };
  for (const point of points) {
    const here = Math.floor(point[0]);
    if (here !== column) { flush(); column = here; bucket = []; }
    bucket.push(point);
  }
  flush();
  return out;
}

/** A rough width for a label in px: wide enough to leave room, never used to clip text. */
export function textWidth(text, size = 12) { return String(text ?? '').length * size * 0.6; }

/* ---- Formatting --------------------------------------------------------------- */

const formats = new Map();
function cachedFormat(kind, locale, options) {
  const tag = typeof locale === 'string' && locale && locale.length <= 35 ? locale : 'en-US';
  const key = kind + '|' + tag + '|' + JSON.stringify(options);
  let format = formats.get(key);
  if (!format) {
    const Type = kind === 'date' ? Intl.DateTimeFormat : Intl.NumberFormat;
    try { format = new Type(tag, options); } catch { format = new Type('en-US', options); }
    if (formats.size >= 200) formats.clear();
    formats.set(key, format);
  }
  return format;
}
const clean = text => typeof text === 'string' && text && !/NaN|Infinity|∞/.test(text) ? text : '—';

/** "1,234", "12.5", or "12K" with compact. Anything that is not a number is "—". */
export function formatNumber(value, {locale = 'en-US', digits = 0, compact = false} = {}) {
  if (!finite(value)) return '—';
  digits = Number.isInteger(digits) ? clamp(digits, 0, 6) : 0;
  try {
    return clean(cachedFormat('number', locale, {maximumFractionDigits: compact ? 1 : digits, ...(compact ? {notation: 'compact', compactDisplay: 'short'} : {})}).format(value));
  } catch { return '—'; }
}

/** "61%" from 0.61. */
export function formatPercent(fraction, {locale = 'en-US', digits = 0} = {}) {
  if (!finite(fraction)) return '—';
  try { return clean(cachedFormat('number', locale, {style: 'percent', maximumFractionDigits: clamp(Number.isInteger(digits) ? digits : 0, 0, 3)}).format(fraction)); }
  catch { return '—'; }
}

/**
 * A duration in the reader's language: "2.4 sec", "10 sec", "1.5 min", "3 hr" in
 * English. One decimal below ten of a unit, whole numbers above.
 */
export function formatDuration(seconds, {locale = 'en-US'} = {}) {
  if (!finite(seconds) || seconds < 0) return '—';
  const [amount, unit] = seconds < 60 ? [seconds, 'second'] : seconds < 3600 ? [seconds / 60, 'minute'] : seconds < 172_800 ? [seconds / 3600, 'hour'] : [seconds / 86_400, 'day'];
  try {
    return clean(cachedFormat('number', locale, {style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: amount < 10 ? 1 : 0}).format(amount));
  } catch { return '—'; }
}

/** A time-axis label for a tick at `ms`, as fine as the tick step needs. */
export function formatTimeTick(ms, step, {locale = 'en-US', timeZone} = {}) {
  if (!finite(ms)) return '—';
  const options = step >= DAY ? {month: 'short', day: 'numeric'} : step < MINUTE ? {hour: 'numeric', minute: '2-digit', second: '2-digit'} : {hour: 'numeric', minute: '2-digit'};
  try { return clean(cachedFormat('date', locale, {...options, ...(timeZone ? {timeZone} : {})}).format(new Date(ms))); } catch { return '—'; }
}

/** The time of one point in a tooltip: "6:57:43 PM", with the day when it is not today's. */
export function formatPointTime(ms, {locale = 'en-US', timeZone, now = Date.now()} = {}) {
  if (!finite(ms)) return '—';
  const sameDay = Math.abs(now - ms) < 20 * HOUR;
  const options = {hour: 'numeric', minute: '2-digit', second: '2-digit', ...(sameDay ? {} : {month: 'short', day: 'numeric'}), ...(timeZone ? {timeZone} : {})};
  try { return clean(cachedFormat('date', locale, options).format(new Date(ms))); } catch { return '—'; }
}

/* ---- Series colors ------------------------------------------------------------ */

/**
 * The color slot (0 to 3) of the series at `index` among `count`, or null for the muted key.
 * There are four series colors. Up to four series each get their own. With more, the first
 * three keep theirs and every later one is muted and told apart by its name, so a fifth series
 * never borrows the first one's color. Lanes, shares and tables all ask here, so one validator
 * has one color everywhere.
 */
export function seriesSlot(index, count = SERIES_SLOTS) {
  if (!Number.isInteger(index) || index < 0) return null;
  const total = Number.isInteger(count) && count > 0 ? count : SERIES_SLOTS;
  return index < (total > SERIES_SLOTS ? SERIES_SLOTS - 1 : SERIES_SLOTS) ? index : null;
}
/** The class that paints a mark in its series color: "chart-s1" to "chart-s4", or "chart-muted". */
export function seriesClass(index, count = SERIES_SLOTS) { const slot = seriesSlot(index, count); return slot === null ? 'chart-muted' : 'chart-s' + (slot + 1); }

/* ---- Layout (pure) ------------------------------------------------------------ */

const AXIS_FONT = 12;
function yTicksFor(kind, max, count) {
  return kind === 'count' ? niceCountTicks(max, count) : kind === 'seconds' ? niceSecondsTicks(max, count) : niceNumberTicks(max, count);
}
function defaultYFormat(kind, locale) {
  if (kind === 'seconds') return value => formatDuration(value, {locale});
  return value => formatNumber(value, {locale, digits: Math.abs(value) < 10 ? 1 : 0, compact: Math.abs(value) >= 10_000});
}
function safeText(format, value, fallback) {
  try { const text = format(value); return typeof text === 'string' || typeof text === 'number' ? String(text) : fallback; } catch { return fallback; }
}
function timeAxis(domain, plot, width, {locale, offsetMs, timeZone}) {
  const scale = linearScale(domain, [plot.left, plot.right]);
  // A clock label with seconds is about 90px wide; 110px per tick keeps air between labels,
  // and even a phone gets three.
  const {step, ticks} = timeTicks(domain[0], domain[1], {maxTicks: Math.max(3, Math.floor(plot.width / 110)), offsetMs});
  return ticks.map(value => ({value, x: scale(value), text: formatTimeTick(value, step, {locale, timeZone})}))
    // A label that would hang off either edge is dropped, never cut.
    .filter(tick => tick.x - textWidth(tick.text, AXIS_FONT) / 2 >= 0 && tick.x + textWidth(tick.text, AXIS_FONT) / 2 <= width);
}
function timeDomain(xs, xDomain) {
  if (Array.isArray(xDomain) && finite(xDomain[0]) && finite(xDomain[1]) && xDomain[1] > xDomain[0]) return [xDomain[0], xDomain[1]];
  if (!xs.length) return [0, 1];
  const first = xs[0], last = xs.at(-1);
  // One point still gets a minute of axis, so it sits in the middle and not on an edge.
  return last > first ? [first, last] : [first - 30 * SECOND, last + 30 * SECOND];
}

/** Points with a finite x and y, ascending in x. Bad rows are dropped, not drawn at zero. */
export function cleanPoints(points) {
  if (!Array.isArray(points)) return [];
  return points.filter(point => point && finite(point.x) && finite(point.y)).sort((a, b) => a.x - b.x);
}

/**
 * Everything a LineChart draws, in CSS pixels: the plot box, a pixel x and y per point,
 * the line and area paths, y ticks with their text, time ticks, the average line and the
 * emphasis markers.
 */
export function lineLayout(points, {width = FALLBACK_WIDTH, height = 220, yAxis = 'number', average = null, xDomain = null,
  formatY = null, locale = 'en-US', offsetMs = localOffset, timeZone} = {}) {
  const data = cleanPoints(points);
  const top = 16, bottom = 28, right = 12;
  const plotHeight = Math.max(40, height - top - bottom);
  const yMax = Math.max(0, ...data.map(point => point.y), finite(average) ? average : 0);
  const values = yTicksFor(yAxis, yMax, Math.max(2, Math.min(5, Math.floor(plotHeight / 44))));
  const yFormat = typeof formatY === 'function' ? formatY : defaultYFormat(yAxis, locale);
  const yTexts = values.map(value => safeText(yFormat, value, '—'));
  const left = Math.ceil(Math.max(24, ...yTexts.map(text => textWidth(text, AXIS_FONT))) + 10);
  const plot = {left, top, right: Math.max(left + 20, width - right), bottom: top + plotHeight};
  plot.width = plot.right - plot.left; plot.height = plotHeight;
  const y = linearScale([0, values.at(-1)], [plot.bottom, plot.top]);
  const domain = timeDomain(data.map(point => point.x), xDomain);
  const x = linearScale(domain, [plot.left, plot.right]);
  const xs = data.map(point => x(point.x)), ys = data.map(point => y(point.y));
  const pixels = xs.map((value, index) => [value, ys[index]]);
  const drawn = thinLine(pixels, plot.width);
  return {plot, width, height, data, xs, ys,
    path: drawn.length > 1 ? linePath(drawn) : '',
    area: drawn.length > 1 ? areaPath(drawn, plot.bottom) : '',
    yTicks: values.map((value, index) => ({value, y: y(value), text: yTexts[index]})),
    xTicks: timeAxis(domain, plot, width, {locale, offsetMs, timeZone}),
    average: finite(average) && data.length ? {value: average, y: y(average), text: safeText(yFormat, average, '—')} : null,
    markers: data.flatMap((point, index) => point.emphasis ? [index] : [])};
}

/**
 * Lanes of events on one time axis. Lane labels sit in a gutter at the left wide enough
 * for the longest one (never more than four tenths of the width); each event is a thin
 * tick in its lane's row. Events in no known lane are left out. A lane's `slot` is its
 * color (see seriesSlot): null from the fourth lane on when there are more than four.
 */
export function laneLayout(lanes, events, {width = FALLBACK_WIDTH, laneHeight = 36, xDomain = null, locale = 'en-US', offsetMs = localOffset, timeZone} = {}) {
  const rows = (Array.isArray(lanes) ? lanes : []).filter(lane => lane && (typeof lane.id === 'string' || typeof lane.id === 'number')).slice(0, 12);
  const index = new Map(rows.map((lane, at) => [lane.id, at]));
  const data = (Array.isArray(events) ? events : []).filter(event => event && finite(event.x) && index.has(event.lane)).sort((a, b) => a.x - b.x);
  laneHeight = clamp(finite(laneHeight) ? laneHeight : 36, 24, 80);
  const top = 4, bottom = 28, right = 12;
  const longest = Math.max(0, ...rows.map(lane => textWidth(lane.label ?? lane.id, 13)));
  // Room for a label (a shortened address is 13 characters) and a clear gap before the first mark, even on a phone.
  const gutter = Math.round(clamp(longest + 36, 72, Math.max(72, width * 0.46)));
  const plot = {left: gutter, top, right: Math.max(gutter + 20, width - right), bottom: top + Math.max(1, rows.length) * laneHeight};
  plot.width = plot.right - plot.left; plot.height = plot.bottom - plot.top;
  const domain = timeDomain(data.map(event => event.x), xDomain);
  const x = linearScale(domain, [plot.left, plot.right]);
  const markHeight = Math.max(10, laneHeight - 14);
  // How many characters of a label fit in the gutter; only a longer one ends in "…".
  const fits = Math.max(4, Math.floor((gutter - 36) / (13 * 0.6) + 0.5));
  return {plot, width, height: plot.bottom + bottom, laneHeight, data,
    lanes: rows.map((lane, at) => {
      const name = String(lane.label ?? lane.id);
      return {id: lane.id, label: name.length > fits ? name.slice(0, fits - 1) + '…' : name, full: name, slot: seriesSlot(at, rows.length),
        y: top + at * laneHeight, middle: top + at * laneHeight + laneHeight / 2};
    }),
    xs: data.map(event => x(event.x)),
    ticks: data.map(event => { const lane = index.get(event.lane); return {lane, slot: seriesSlot(lane, rows.length), y: top + lane * laneHeight + (laneHeight - markHeight) / 2, height: markHeight}; }),
    xTicks: timeAxis(domain, plot, width, {locale, offsetMs, timeZone})};
}

/**
 * One bar per category, standing on a shared zero line. Bars are at most 24px wide and
 * at least 2px apart; a zero is an empty slot with a faint mark on the baseline. A value
 * label is placed above a bar only where the text fits the slot.
 */
export function barLayout(bars, {width = FALLBACK_WIDTH, height = 200, yAxis = 'count', formatValue = null, formatY = null, showValues = true, locale = 'en-US'} = {}) {
  const data = (Array.isArray(bars) ? bars : []).filter(bar => bar && finite(bar.value) && bar.value >= 0);
  const top = showValues ? 20 : 12, bottom = 28, right = 12;
  const plotHeight = Math.max(40, height - top - bottom);
  const values = yTicksFor(yAxis, Math.max(0, ...data.map(bar => bar.value)), Math.max(2, Math.min(5, Math.floor(plotHeight / 44))));
  const yFormat = typeof formatY === 'function' ? formatY : defaultYFormat(yAxis, locale);
  const valueFormat = typeof formatValue === 'function' ? formatValue : value => formatNumber(value, {locale, digits: 1});
  const yTexts = values.map(value => safeText(yFormat, value, '—'));
  const left = Math.ceil(Math.max(24, ...yTexts.map(text => textWidth(text, AXIS_FONT))) + 10);
  const plot = {left, top, right: Math.max(left + 20, width - right), bottom: top + plotHeight};
  plot.width = plot.right - plot.left; plot.height = plotHeight;
  const y = linearScale([0, values.at(-1)], [plot.bottom, plot.top]);
  const slot = data.length ? plot.width / data.length : plot.width;
  const barWidth = clamp(slot - 2, 1, 24);
  const labels = data.map(bar => String(bar.label ?? bar.key ?? ''));
  // Category names thin out from the newest end, so the latest day is always named.
  const every = Math.max(1, Math.ceil((Math.max(0, ...labels.map(label => textWidth(label, AXIS_FONT))) + 10) / Math.max(1, slot)));
  const shapes = data.map((bar, index) => {
    const center = plot.left + slot * index + slot / 2, x0 = center - barWidth / 2, yTop = y(bar.value);
    const text = safeText(valueFormat, bar.value, '—');
    return {index, center, x: x0, width: barWidth, y: yTop, height: plot.bottom - yTop, zero: bar.value === 0,
      path: bar.value > 0 ? barPath(x0, Math.min(yTop, plot.bottom - 1), barWidth, Math.max(1, plot.bottom - yTop)) : '',
      value: text, showValue: showValues && bar.value > 0 && textWidth(text, 11) <= slot - 2,
      label: (data.length - 1 - index) % every === 0 ? labels[index] : null,
      hit: {x: plot.left + slot * index, width: slot}};
  });
  return {plot, width, height, data, slot, barWidth, bars: shapes, yTicks: values.map((value, index) => ({value, y: y(value), text: yTexts[index]}))};
}

/** Half the side of the square that marks one point on a line. */
export const POINT_MARK = 4;
/**
 * The mark for one point on a line: a small square, ringed in the surface color so it reads
 * on top of the line. The explorer draws no round dots anywhere.
 */
export function pointMark(h, x, y, props = {}) {
  const at = value => Math.round((value - POINT_MARK) * 10) / 10;
  return h('rect', {x: at(x), y: at(y), width: POINT_MARK * 2, height: POINT_MARK * 2, ...props});
}

/** A sparkline's line inside width × height. `end` is where its newest value sits. */
export function sparkLayout(values, {width = 120, height = 36, pad = 6} = {}) {
  const data = (Array.isArray(values) ? values : []).map(value => finite(value) ? value : finite(value?.y) ? value.y : null).filter(value => value !== null);
  if (!data.length) return {path: '', end: null, data};
  const low = Math.min(...data), high = Math.max(...data);
  const x = linearScale([0, Math.max(1, data.length - 1)], [pad, width - pad]);
  // A flat series is drawn through the middle, not pinned to the floor.
  const y = high > low ? linearScale([low, high], [height - pad, pad]) : () => height / 2;
  const points = data.length === 1 ? [[width / 2, height / 2]] : data.map((value, index) => [x(index), y(value)]);
  const thinned = thinLine(points, width);
  return {data, path: thinned.length > 1 ? linePath(thinned) : '', end: points.at(-1)};
}

/**
 * Shares of one whole. More than four parts keep the first three and fold the rest
 * into one more part, so no fifth color is ever needed. The three that stay are the
 * ones seriesSlot gives a color, so a share and its lane always match. Parts at zero
 * stay in the legend but draw nothing.
 */
export function shareLayout(shares, {otherLabel = 'Other'} = {}) {
  let parts = (Array.isArray(shares) ? shares : []).filter(share => share && finite(share.value) && share.value >= 0)
    .map(share => ({key: share.key ?? share.label, label: String(share.label ?? share.key ?? ''), value: share.value, other: false}));
  if (parts.length > SERIES_SLOTS) {
    const colored = parts.filter((part, index) => seriesSlot(index, parts.length) !== null), rest = parts.slice(colored.length);
    parts = [...colored, {key: '__other', label: otherLabel, value: rest.reduce((sum, share) => sum + share.value, 0), other: true, count: rest.length}];
  }
  const total = parts.reduce((sum, share) => sum + share.value, 0);
  return {total, parts: parts.map((part, index) => ({...part, slot: index, fraction: total > 0 ? part.value / total : 0}))};
}

/* ---- Components --------------------------------------------------------------- */

let instances = 0;
// A slot of null is the muted key. Anything else that is not a slot number falls back to the first color.
const slotClass = slot => slot === null ? 'chart-muted' : 'chart-s' + ((Number.isInteger(slot) && slot >= 0 ? slot : 0) % SERIES_SLOTS + 1);

/**
 * The chart kit. `t` translates an English string for the page; `locale` names the
 * reader's language for numbers and dates. `ResizeObserver`, `offsetMs` and `now` are
 * there so tests can stand in for the browser and the clock.
 */
export function createCharts(React, {t = text => text, locale = () => 'en-US', ResizeObserver: Observer = globalThis.ResizeObserver,
  offsetMs = localOffset, now = () => Date.now(), timeZone} = {}) {
  const h = React.createElement;
  const say = text => { try { const out = t(text); return typeof out === 'string' ? out : text; } catch { return text; } };
  const lang = () => { try { const value = locale(); return typeof value === 'string' && value && value.length <= 35 ? value : 'en-US'; } catch { return 'en-US'; } };
  const words = value => typeof value === 'string' ? say(value) : value ?? null;
  const ARROWS_HINT = 'Use the left and right arrow keys to move between points. Press Escape to clear.';
  const OPEN_HINT = 'Press Enter to open the selected one.';

  function useStableId(prefix) {
    const ref = React.useRef(null);
    if (ref.current === null) ref.current = `${prefix}-${++instances}`;
    return ref.current;
  }

  /** The container's width in CSS pixels, kept current by a ResizeObserver (or window resizes). */
  function useWidth(fixed) {
    const ref = React.useRef(null);
    const [measured, setMeasured] = React.useState(null);
    const fixedOk = finite(fixed) && fixed > 0;
    React.useEffect(() => {
      if (fixedOk) return undefined;
      const node = ref.current;
      if (!node) return undefined;
      const read = () => {
        try {
          const box = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
          const value = Math.round(box?.width || node.clientWidth || 0);
          if (value > 0) setMeasured(previous => previous === value ? previous : value);
        } catch { /* keep the last width */ }
      };
      read();
      if (typeof Observer === 'function') {
        try { const observer = new Observer(read); observer.observe(node); return () => { try { observer.disconnect(); } catch { /* already gone */ } }; }
        catch { /* fall back to window resizes */ }
      }
      const view = globalThis.window;
      if (view?.addEventListener) { view.addEventListener('resize', read); return () => view.removeEventListener('resize', read); }
      return undefined;
    }, [fixedOk]);
    return [ref, Math.round(clamp(fixedOk ? fixed : measured ?? FALLBACK_WIDTH, MIN_WIDTH, MAX_WIDTH))];
  }

  // The point the reader chose is remembered by what it is (its key), not by where it sits in
  // the data. New blocks arrive every few seconds: the choice stays on the same block as the rest
  // moves along, and is gone when that block leaves the chart. `keys` has one key per point.
  function useChosen(keys) {
    const [chosen, setChosen] = React.useState(null);
    const active = chosen === null ? -1 : keys.indexOf(chosen);
    return [active, index => setChosen(Number.isInteger(index) && index >= 0 && index < keys.length ? keys[index] : null)];
  }
  const keyOf = (item, fallback) => typeof item?.key === 'string' || typeof item?.key === 'number' ? item.key : fallback;

  // Rows a caller gives for a point: {value, label, series}. A caller that throws,
  // or returns something else, gets the plain value instead of a broken chart.
  function tipRows(make, item, index, fallback) {
    let rows;
    try { rows = typeof make === 'function' ? make(item, index) : null; } catch { rows = null; }
    if (!Array.isArray(rows)) rows = fallback;
    return rows.filter(row => row && (typeof row.value === 'string' || finite(row.value))).slice(0, MAX_TIP_ROWS)
      .map(row => ({value: String(row.value), label: typeof row.label === 'string' && row.label ? row.label : null, series: Number.isInteger(row.series) ? row.series : null, muted: row.muted === true}));
  }

  // The one tooltip: values lead, names follow. It is hidden from screen readers,
  // which hear the same rows through the live region instead.
  function tooltip(title, rows, x, width) {
    const toLeft = x > width / 2;
    return h('div', {className: 'chart-tip' + (toLeft ? ' is-left' : ''), 'aria-hidden': 'true', style: toLeft ? {right: Math.round(width - x + 12) + 'px'} : {left: Math.round(x + 12) + 'px'}},
      title ? h('div', {className: 'chart-tip-title'}, title) : null,
      ...rows.map((row, index) => h('div', {key: index, className: 'chart-tip-row'},
        row.series !== null || row.muted ? h('span', {className: 'chart-key-line ' + slotClass(row.muted ? null : row.series), 'aria-hidden': 'true'}) : null,
        h('strong', {className: 'chart-tip-value'}, say(row.value)),
        row.label ? h('span', {className: 'chart-tip-label'}, say(row.label)) : null)));
  }
  // What a screen reader hears for the chosen point. Each part is translated on its own before they are joined.
  const spoken = (title, rows) => [title, ...rows.map(row => row.label ? say(row.value) + ' ' + say(row.label) : say(row.value))].filter(Boolean).join(', ');

  function axes(layout, {bottomLabels = true} = {}) {
    const {plot} = layout;
    return h('g', {className: 'chart-axes'},
      ...(layout.yTicks || []).map((tick, index) => h('g', {key: 'y' + index},
        h('line', {className: index === 0 ? 'chart-baseline' : 'chart-grid', x1: plot.left, x2: plot.right, y1: px(tick.y), y2: px(tick.y)}),
        h('text', {className: 'chart-tick', x: plot.left - 8, y: px(tick.y), dy: '0.32em', textAnchor: 'end'}, tick.text))),
      ...(bottomLabels ? layout.xTicks || [] : []).map((tick, index) => h('text', {key: 'x' + index, className: 'chart-tick', x: px(tick.x), y: plot.bottom + 18, textAnchor: 'middle'}, tick.text)));
  }

  function emptyPlot(height, emptyText) {
    return h('div', {className: 'chart-empty', style: {minHeight: height + 'px'}}, h('p', null, say(emptyText)));
  }

  // Shared pointer and keyboard wiring: the plot is one tab stop; the pointer or the
  // arrow keys choose the nearest point; Escape and leaving the plot clear it.
  // `width` is the drawing's own width: the pointer is read in the same pixels as the marks.
  function interactive({count, active, setActive, indexAt, onActivate, label, hintId, extraHint, width, memo = null}) {
    if (!count) return {};
    const fromPointer = event => {
      try {
        const box = event.currentTarget.getBoundingClientRect();
        const scale = box.width > 0 && finite(width) ? width / box.width : 1;
        return indexAt((event.clientX - box.left) * scale, (event.clientY - box.top) * scale);
      } catch { return -1; }
    };
    return {
      tabIndex: 0, role: 'group', 'aria-label': say(label || ''), 'aria-describedby': hintId,
      onPointerMove: event => { const index = fromPointer(event); if (index >= 0 && index !== active) setActive(index); },
      onPointerDown: event => {
        const index = fromPointer(event);
        // A tap first shows what is there; only a tap on what is already shown opens it.
        if (memo) memo.current = {index, ready: index >= 0 && (index === active || event?.pointerType === 'mouse')};
        if (index >= 0) setActive(index);
      },
      onPointerLeave: event => { if (event?.pointerType !== 'touch') setActive(-1); },
      onClick: onActivate ? event => {
        const index = fromPointer(event), pressed = memo?.current;
        if (memo) memo.current = null;
        if (index >= 0 && (!pressed || (pressed.ready && pressed.index === index))) onActivate(index);
      } : undefined,
      onBlur: () => setActive(-1),
      onKeyDown: event => {
        if (onActivate && (event.key === 'Enter' || event.key === ' ') && active >= 0) { event.preventDefault?.(); onActivate(active); return; }
        const next = keyStep(event.key, active, count);
        if (next === null) return;
        event.preventDefault?.();
        setActive(next);
      },
      extraHint,
    };
  }

  function plotShell({ref, layout, height, className, handlers, active, title, rows, x, svgChildren, hintId, hint}) {
    const {extraHint, ...events} = handlers;
    return h('div', {ref, className: 'chart ' + className},
      h('div', {className: 'chart-plot' + (active >= 0 ? ' has-active' : ''), ...events},
        h('svg', {className: 'chart-svg', width: '100%', height, viewBox: `0 0 ${layout.width} ${height}`, 'aria-hidden': 'true', focusable: 'false'}, ...svgChildren),
        active >= 0 ? tooltip(title, rows, x, layout.width) : null,
        h('span', {className: 'chart-sr', 'aria-live': 'polite', translate: 'no'}, active >= 0 ? spoken(title, rows) : '')),
      // Two whole sentences, each its own text, so each is one entry for a translator.
      events.tabIndex === 0 ? h('span', {id: hintId, className: 'chart-sr'}, h('span', null, say(hint)), extraHint ? ' ' : null, extraHint ? h('span', null, say(extraHint)) : null) : null);
  }

  /**
   * A line over time.
   * @param {object} props
   * @param {{x:number, y:number, emphasis?:boolean}[]} props.points x in ms, y a number; `emphasis` draws a ringed marker.
   * @param {string} props.label What the plot shows, for screen readers ("Block time, last 100 blocks").
   * @param {'number'|'count'|'seconds'} [props.yAxis='number'] Picks the tick steps and the default tick text.
   * @param {(value:number)=>string} [props.formatY] Text of a y tick, with its unit.
   * @param {(value:number)=>string} [props.formatValue] Default tooltip value when `tooltip` is not given.
   * @param {number} [props.average] Draws a reference line at this value. The line carries no text of its own, so
   *   nothing sits on top of the newest points: name it in the legend with an item of kind 'ref'.
   * @param {(point, index)=>{value:string, label?:string, series?:number}[]} [props.tooltip] Tooltip rows for a point.
   * @param {(ms:number)=>string} [props.formatX] Tooltip title for a point (default: its clock time).
   * @param {[number, number]} [props.xDomain] Fixed time range in ms.
   * @param {number} [props.height=220] @param {number} [props.width] Fixed width; otherwise the container's.
   * @param {number} [props.series=0] Color slot 0 to 3. @param {string} [props.emptyText='No data yet']
   */
  function LineChart({points = [], label = '', yAxis = 'number', formatY, formatValue, average = null, tooltip: rowsFor,
    formatX, xDomain = null, height = 220, width: fixedWidth, series = 0, emptyText = 'No data yet'} = {}) {
    const [ref, width] = useWidth(fixedWidth);
    height = clamp(finite(height) ? height : 220, 100, 800);
    const layout = lineLayout(points, {width, height, yAxis, average, xDomain, formatY, locale: lang(), offsetMs, timeZone});
    const [at, setActive] = useChosen(layout.data.map(item => keyOf(item, item.x)));
    const hintId = useStableId('chart-hint');
    if (!layout.data.length) return h('div', {ref, className: 'chart chart-line'}, emptyPlot(height, emptyText));
    const point = layout.data[at];
    const valueText = typeof formatValue === 'function' ? formatValue : value => safeText(defaultYFormat(yAxis, lang()), value, '—');
    const rows = point ? tipRows(rowsFor, point, at, [{value: safeText(valueText, point.y, '—')}]) : [];
    const title = point ? (typeof formatX === 'function' ? safeText(formatX, point.x, '') : formatPointTime(point.x, {locale: lang(), timeZone, now: now()})) : '';
    const slot = slotClass(series), {plot} = layout;
    const handlers = interactive({count: layout.data.length, active: at, setActive, label, hintId, width, indexAt: x => nearestIndex(layout.xs, x)});
    const svgChildren = [
      axes(layout),
      layout.area ? h('path', {className: 'chart-area ' + slot, d: layout.area}) : null,
      layout.path ? h('path', {className: 'chart-line-path ' + slot, d: layout.path}) : null,
      layout.average ? h('g', {className: 'chart-ref'},
        h('line', {className: 'chart-ref-line', x1: plot.left, x2: plot.right, y1: px(layout.average.y), y2: px(layout.average.y)})) : null,
      // A lone point has no line to sit on, so it is drawn as a marker.
      ...(layout.data.length === 1 ? [0] : layout.markers).map(index => pointMark(h, layout.xs[index], layout.ys[index], {key: 'm' + index, className: 'chart-marker ' + slot})),
      at >= 0 ? h('g', {className: 'chart-cursor'},
        h('line', {className: 'chart-crosshair', x1: px(layout.xs[at]), x2: px(layout.xs[at]), y1: plot.top, y2: plot.bottom}),
        pointMark(h, layout.xs[at], layout.ys[at], {className: 'chart-marker is-active ' + slot})) : null,
    ];
    return plotShell({ref, layout, height, className: 'chart-line', handlers, active: at, title, rows, x: at >= 0 ? layout.xs[at] : 0, svgChildren, hintId, hint: ARROWS_HINT});
  }

  /**
   * Events in named lanes on one time axis (one lane per validator).
   * @param {object} props
   * @param {{id:string, label:string}[]} props.lanes In display order; a lane's color follows its position.
   * @param {{x:number, lane:string}[]} props.events x in ms; `lane` is a lane id.
   * @param {string} props.label What the plot shows, for screen readers.
   * @param {(event, index)=>{value:string, label?:string, series?:number}[]} [props.tooltip] Tooltip rows for an event.
   * @param {(ms:number)=>string} [props.formatX] Tooltip title (default: the event's clock time).
   * @param {(event, index)=>void} [props.onActivate] Click or Enter on the chosen event (the page opens its block).
   * @param {[number, number]} [props.xDomain] @param {number} [props.laneHeight=36] @param {number} [props.width]
   * @param {string} [props.emptyText='No data yet']
   */
  function LaneChart({lanes = [], events = [], label = '', tooltip: rowsFor, formatX, onActivate, xDomain = null, laneHeight = 36, width: fixedWidth, emptyText = 'No data yet'} = {}) {
    const [ref, width] = useWidth(fixedWidth);
    const layout = laneLayout(lanes, events, {width, laneHeight, xDomain, locale: lang(), offsetMs, timeZone});
    const [at, setActive] = useChosen(layout.data.map(item => keyOf(item, item.lane + '@' + item.x)));
    const hintId = useStableId('chart-hint');
    const memo = React.useRef(null);
    if (!layout.data.length || !layout.lanes.length) return h('div', {ref, className: 'chart chart-lanes'}, emptyPlot(layout.height, emptyText));
    const event = layout.data[at];
    const lane = event ? layout.lanes[layout.ticks[at].lane] : null;
    const rows = event ? tipRows(rowsFor, event, at, [{value: lane.full, series: lane.slot, muted: lane.slot === null}]) : [];
    const title = event ? (typeof formatX === 'function' ? safeText(formatX, event.x, '') : formatPointTime(event.x, {locale: lang(), timeZone, now: now()})) : '';
    const activate = typeof onActivate === 'function' ? index => { try { onActivate(layout.data[index], index); } catch { /* the page handles its own errors */ } } : null;
    const handlers = interactive({count: layout.data.length, active: at, setActive, label, hintId, width, memo, onActivate: activate, extraHint: activate ? OPEN_HINT : null,
      indexAt: x => { const index = nearestIndex(layout.xs, x); return index >= 0 && Math.abs(layout.xs[index] - x) <= Math.max(24, layout.plot.width / 4) ? index : -1; }});
    // Ticks closer than a pixel in the same lane would only stack ink; one is drawn.
    const seen = new Set();
    const ticks = layout.data.flatMap((item, index) => {
      const tick = layout.ticks[index], key = tick.lane + ':' + Math.round(layout.xs[index]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [h('rect', {key: 't' + index, className: 'chart-tick-mark ' + slotClass(tick.slot), x: px(layout.xs[index] - 1), y: px(tick.y), width: 2, height: px(tick.height)})];
    });
    const {plot} = layout;
    const svgChildren = [
      h('g', {className: 'chart-axes'},
        ...layout.lanes.map((row, index) => index ? h('line', {key: 'g' + index, className: 'chart-grid', x1: plot.left, x2: plot.right, y1: row.y, y2: row.y}) : null),
        h('line', {className: 'chart-baseline', x1: plot.left, x2: plot.right, y1: plot.bottom, y2: plot.bottom}),
        ...layout.xTicks.map((tick, index) => h('text', {key: 'x' + index, className: 'chart-tick', x: px(tick.x), y: plot.bottom + 18, textAnchor: 'middle'}, tick.text))),
      h('g', {className: 'chart-lane-labels'}, ...layout.lanes.map((row, index) => h('g', {key: 'l' + index},
        // The key is the same small square the legend and the tables use: never a bar down the side of anything.
        h('rect', {className: 'chart-lane-key ' + slotClass(row.slot), x: 0, y: px(row.middle - 5), width: 10, height: 10}),
        h('text', {className: 'chart-lane-label', x: 16, y: px(row.middle), dy: '0.32em'}, row.label)))),
      h('g', {className: 'chart-ticks'}, ...ticks),
      at >= 0 ? h('g', {className: 'chart-cursor'},
        h('line', {className: 'chart-crosshair', x1: px(layout.xs[at]), x2: px(layout.xs[at]), y1: plot.top, y2: plot.bottom}),
        h('rect', {className: 'chart-tick-mark is-active ' + slotClass(layout.ticks[at].slot), x: px(layout.xs[at] - 2), y: px(layout.ticks[at].y - 2), width: 4, height: px(layout.ticks[at].height + 4)})) : null,
    ];
    return plotShell({ref, layout, height: layout.height, className: 'chart-lanes' + (activate ? ' is-linked' : ''), handlers, active: at, title, rows, x: at >= 0 ? layout.xs[at] : 0, svgChildren, hintId, hint: ARROWS_HINT});
  }

  /**
   * One bar per category or day.
   * @param {object} props
   * @param {{key:string, label:string, value:number}[]} props.bars Oldest first; `label` names the category on the axis.
   * @param {string} props.label What the plot shows, for screen readers.
   * @param {'count'|'number'|'seconds'} [props.yAxis='count']
   * @param {(value:number)=>string} [props.formatValue] Text above a bar and in its tooltip.
   * @param {(value:number)=>string} [props.formatY] Text of a y tick.
   * @param {(bar, index)=>{value:string, label?:string, series?:number}[]} [props.tooltip] Tooltip rows for a bar.
   * @param {boolean} [props.showValues=true] Values above bars, where they fit.
   * @param {number} [props.height=200] @param {number} [props.width] @param {number} [props.series=0]
   * @param {string} [props.emptyText='No data yet']
   */
  function BarChart({bars = [], label = '', yAxis = 'count', formatValue, formatY, tooltip: rowsFor, showValues = true, height = 200, width: fixedWidth, series = 0, emptyText = 'No data yet'} = {}) {
    const [ref, width] = useWidth(fixedWidth);
    height = clamp(finite(height) ? height : 200, 100, 800);
    const valueFormat = typeof formatValue === 'function' ? formatValue : value => formatNumber(value, {locale: lang(), digits: 1});
    const layout = barLayout(bars, {width, height, yAxis, formatValue: valueFormat, formatY, showValues, locale: lang()});
    const [at, setActive] = useChosen(layout.data.map((item, index) => keyOf(item, 'bar ' + index)));
    const hintId = useStableId('chart-hint');
    if (!layout.data.length) return h('div', {ref, className: 'chart chart-bars'}, emptyPlot(height, emptyText));
    const bar = layout.data[at];
    const rows = bar ? tipRows(rowsFor, bar, at, [{value: layout.bars[at].value}]) : [];
    const title = bar ? String(bar.label ?? bar.key ?? '') : '';
    const slot = slotClass(series), {plot} = layout;
    const handlers = interactive({count: layout.data.length, active: at, setActive, label, hintId, width,
      indexAt: x => clamp(Math.floor((x - plot.left) / layout.slot), 0, layout.data.length - 1)});
    const svgChildren = [
      axes(layout, {bottomLabels: false}),
      h('g', {className: 'chart-bar-group'}, ...layout.bars.map(shape => h('g', {key: 'b' + shape.index, className: 'chart-bar-slot' + (shape.index === at ? ' is-active' : '')},
        // The hit area is the whole slot, top to bottom: far larger than the bar.
        h('rect', {className: 'chart-hit', x: px(shape.hit.x), y: plot.top, width: px(shape.hit.width), height: plot.height}),
        shape.zero ? h('rect', {className: 'chart-bar-empty', x: px(shape.x), y: plot.bottom - 2, width: px(shape.width), height: 2})
          : h('path', {className: 'chart-bar ' + slot, d: shape.path}),
        shape.showValue ? h('text', {className: 'chart-value', x: px(shape.center), y: px(Math.min(plot.bottom - 2, shape.y) - 5), textAnchor: 'middle'}, shape.value) : null,
        shape.label !== null ? h('text', {className: 'chart-tick', x: px(shape.center), y: plot.bottom + 18, textAnchor: 'middle'}, shape.label) : null))),
    ];
    return plotShell({ref, layout, height, className: 'chart-bars', handlers, active: at, title, rows, x: at >= 0 ? layout.bars[at].center : 0, svgChildren, hintId, hint: ARROWS_HINT});
  }

  /**
   * A small trend with no axes, for a stat tile.
   * @param {object} props
   * @param {number[]} props.values Oldest first.
   * @param {string|*} props.label The text alternative: what the trend shows, in words (and its own number elements).
   * @param {number} [props.height=36] @param {number} [props.width] Fixed width; otherwise the container's.
   */
  function Sparkline({values = [], label = '', height = 36, width: fixedWidth} = {}) {
    const [ref, width] = useWidth(fixedWidth);
    height = clamp(finite(height) ? height : 36, 16, 120);
    const layout = sparkLayout(values, {width, height});
    return h('div', {ref, className: 'chart-spark'},
      h('svg', {className: 'chart-svg', width: '100%', height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true', focusable: 'false'},
        // The line alone: the figure above it already says where it ends. A lone value has no line, so it gets a mark.
        layout.path ? h('path', {className: 'chart-spark-line', d: layout.path}) : layout.end ? pointMark(h, layout.end[0], layout.end[1], {className: 'chart-marker chart-s1'}) : null),
      h('span', {className: 'chart-sr'}, words(label)));
  }

  /**
   * A legend: a short stroke for a line, a small rectangle for bars and shares, then the name.
   * @param {{label:string, series:number, value?:string, share?:string, kind?:'line'|'box'|'mark'|'ref'}[]} props.items An item's own
   *   `kind` overrides the legend's. `share` is a percentage shown before the value.
   * @param {'line'|'box'|'mark'|'ref'} [props.kind='box']
   */
  // A mark keys a chart's marked points (the ringed squares on a line), next to the line's own stroke;
  // 'ref' keys a reference line such as an average, drawn as that thin neutral rule.
  const keyClass = kind => kind === 'line' ? 'chart-key-line' : kind === 'ref' ? 'chart-key-ref' : 'chart-key-box';
  function Legend({items = [], kind = 'box'} = {}) {
    const list = (Array.isArray(items) ? items : []).filter(item => item && item.label != null);
    if (!list.length) return null;
    return h('ul', {className: 'chart-legend'}, ...list.map((item, index) => h('li', {key: index, className: 'chart-legend-item'},
      (item.kind || kind) === 'mark'
        // Drawn as the marker itself, ring and all, so the key looks exactly like the marks it names.
        ? h('svg', {className: 'chart-key-mark', width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true', focusable: 'false'},
          pointMark(h, 6, 6, {className: 'chart-marker ' + (item.other ? 'chart-muted' : slotClass(item.series ?? index))}))
        : h('span', {className: keyClass(item.kind || kind) + ((item.kind || kind) === 'ref' ? '' : ' ' + (item.other ? 'chart-muted' : slotClass(item.series ?? index))), 'aria-hidden': 'true'}),
      h('span', {className: 'chart-legend-label'}, words(String(item.label))),
      item.share != null ? h('span', {className: 'chart-legend-share', translate: 'no'}, String(item.share)) : null,
      item.value != null ? h('span', {className: 'chart-legend-value'}, String(item.value)) : null)));
  }

  /**
   * One bar split into its shares, with a legend.
   * @param {object} props
   * @param {{key:string, label:string, value:number}[]} props.shares In display order; more than four fold into "Other".
   * @param {string} props.label The bar's accessible name ("Blocks made by each validator").
   * @param {(value:number)=>string} [props.formatValue] Each part's amount in the legend and tooltip.
   * @param {string} [props.otherLabel='Other'] @param {number} [props.width]
   */
  function ShareBar({shares = [], label = '', formatValue, otherLabel = 'Other', width: fixedWidth, emptyText = 'No data yet'} = {}) {
    const [ref, width] = useWidth(fixedWidth);
    const layout = shareLayout(shares, {otherLabel: say(otherLabel)});
    const amount = value => safeText(typeof formatValue === 'function' ? formatValue : value => formatNumber(value, {locale: lang()}), value, '—');
    const drawn = layout.parts.filter(part => part.value > 0);
    const [at, setActive] = useChosen(drawn.map(item => String(item.key)));
    const hintId = useStableId('chart-hint');
    if (!(layout.total > 0)) return h('div', {ref, className: 'chart chart-share'}, emptyPlot(28, emptyText));
    const part = drawn[at];
    const percent = fraction => formatPercent(fraction, {locale: lang()});
    const rows = part ? [{value: percent(part.fraction), label: null, series: part.other ? null : part.slot}, {value: amount(part.value), label: null, series: null}] : [];
    const gaps = Math.max(0, drawn.length - 1) * 2;
    let left = 0;
    const centers = drawn.map(item => { const size = (width - gaps) * item.fraction, center = left + size / 2; left += size + 2; return {center, size}; });
    const handlers = interactive({count: drawn.length, active: at, setActive, label, hintId, width,
      indexAt: x => { let edge = 0; for (let index = 0; index < centers.length; index++) { edge += centers[index].size + 2; if (x < edge) return index; } return centers.length - 1; }});
    const {extraHint, ...events} = handlers;
    return h('div', {ref, className: 'chart chart-share'},
      h('div', {className: 'chart-plot' + (at >= 0 ? ' has-active' : ''), ...events},
        // The bar is color alone; each share is written beside its name in the legend, where it is always readable.
        h('div', {className: 'chart-share-bar', 'aria-hidden': 'true'}, ...drawn.map((item, index) =>
          h('div', {key: String(item.key), className: 'chart-share-part ' + (item.other ? 'chart-muted' : slotClass(item.slot)) + (index === at ? ' is-active' : ''),
            style: {flexGrow: item.value, flexBasis: 0}}))),
        at >= 0 ? tooltip(part.label, rows, centers[at].center, width) : null,
        h('span', {className: 'chart-sr', 'aria-live': 'polite', translate: 'no'}, at >= 0 ? spoken(part.label, rows) : '')),
      h('span', {id: hintId, className: 'chart-sr'}, say(ARROWS_HINT)),
      Legend({items: layout.parts.map(item => ({label: item.label, series: item.slot, other: item.other, share: percent(item.fraction), value: amount(item.value)}))}));
  }

  function tableView(table, id) {
    const columns = (Array.isArray(table?.columns) ? table.columns : []).filter(column => column && column.key != null);
    const all = Array.isArray(table?.rows) ? table.rows.filter(row => row && typeof row === 'object') : [];
    const shown = all.slice(0, TABLE_ROWS), total = Number.isSafeInteger(table?.total) && table.total >= all.length ? table.total : all.length;
    const cell = (column, row) => { try { const value = typeof column.format === 'function' ? column.format(row) : row[column.key]; return value == null ? '—' : typeof value === 'object' ? value : String(value); } catch { return '—'; } };
    return h('div', {className: 'chart-table-wrap', id, role: 'region', tabIndex: 0, 'aria-label': say(table?.caption || '')},
      h('table', {className: 'chart-table'},
        h('caption', null, say(table?.caption || '')),
        h('thead', null, h('tr', null, ...columns.map(column => h('th', {key: String(column.key), scope: 'col', className: column.numeric ? 'is-numeric' : undefined}, say(String(column.label ?? column.key)))))),
        h('tbody', null, ...shown.map((row, index) => h('tr', {key: row.key ?? index}, ...columns.map((column, at) =>
          h(at === 0 ? 'th' : 'td', {key: String(column.key), ...(at === 0 ? {scope: 'row'} : {}), className: column.numeric ? 'is-numeric' : undefined}, cell(column, row))))))),
      // One sentence with its numbers in it, written the reader's way, so one pattern translates it.
      total > shown.length ? h('p', {className: 'chart-table-note'},
        say(`Showing the newest ${localCount(shown.length, lang())} of ${localCount(total, lang())} rows; older rows are left out.`)) : null);
  }

  /**
   * The box around a chart.
   * @param {object} props
   * @param {string} props.title @param {2|3} [props.level=2] Heading level.
   * @param {string|*} [props.summary] One line in words under the title.
   * @param {{key:string, label:string}[]} [props.ranges] Range buttons; `range` is the chosen key, `onRange(key)` changes it.
   * @param {{caption:string, columns:{key:string, label:string, numeric?:boolean, format?:(row)=>string}[], rows:object[], total?:number}} [props.table]
   *   The same numbers as the chart, newest first; at most the newest 50 rows are shown.
   * @param {*} props.children The chart.
   */
  function ChartFrame({title = '', level = 2, summary = null, ranges = null, range = null, onRange, table = null, children = null, className = '', titleHint = null} = {}) {
    const [showTable, setShowTable] = React.useState(false);
    const id = useStableId('chart-frame');
    const choices = (Array.isArray(ranges) ? ranges : []).filter(choice => choice && choice.key != null);
    const canTable = Boolean(table && Array.isArray(table.columns) && table.columns.length);
    const asTable = canTable && showTable;
    return h('section', {className: 'chart-frame' + (typeof className === 'string' && className ? ' ' + className : ''), 'aria-labelledby': id + '-title'},
      h('div', {className: 'chart-frame-head'},
        h('div', {className: 'chart-frame-text'},
          // The explanation bubble sits beside the heading, not inside it, so the heading's own name stays the title alone.
          h('div', {className: 'chart-title-row'}, h(level === 3 ? 'h3' : 'h2', {className: 'chart-title', id: id + '-title'}, say(title)), titleHint ?? null),
          summary ? h('p', {className: 'chart-summary'}, words(summary)) : null),
        h('div', {className: 'chart-controls'},
          choices.length ? h('div', {className: 'chart-ranges', role: 'group', 'aria-label': say('Range')}, ...choices.map(choice =>
            h('button', {key: String(choice.key), type: 'button', className: 'chart-range', 'aria-pressed': choice.key === range,
              onClick: () => { if (choice.key !== range && typeof onRange === 'function') try { onRange(choice.key); } catch { /* the page keeps its range */ } }}, say(String(choice.label ?? choice.key))))) : null,
          canTable ? h('button', {type: 'button', className: 'chart-toggle', 'aria-controls': id + '-body', onClick: () => setShowTable(value => !value)},
            say(asTable ? 'Show chart' : 'Show table')) : null)),
      h('div', {className: 'chart-frame-body', id: id + '-body'}, asTable ? tableView(table, id + '-table') : children));
  }

  return Object.freeze({LineChart, LaneChart, BarChart, Sparkline, ShareBar, Legend, ChartFrame, pointMark: (x, y, props) => pointMark(h, x, y, props)});
}

/**
 * Every fixed English string the kit itself can show, for the page translator's catalog. Two
 * more are sentences with values in them, each one text for one pattern: "Average 3.8 sec"
 * (the reference line) and "Showing the newest 50 of 120 rows; older rows are left out."
 */
export const CHART_TEXT = Object.freeze(['Show table', 'Show chart', 'Range', 'Other', 'No data yet',
  'Use the left and right arrow keys to move between points. Press Escape to clear.', 'Press Enter to open the selected one.']);

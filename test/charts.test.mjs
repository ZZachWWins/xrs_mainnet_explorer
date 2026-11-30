// The chart kit: geometry for known data, tick choice, snapping and keys, tooltips,
// the table view, empty and single-point data, and that nothing writes markup.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createCharts, linearScale, niceCountTicks, niceSecondsTicks, niceNumberTicks, timeTicks, nearestIndex, keyStep, linePath, areaPath, barPath,
  thinLine, lineLayout, laneLayout, barLayout, sparkLayout, shareLayout, formatNumber, formatDuration, formatPercent, formatTimeTick, seriesSlot, seriesClass, CHART_TEXT} from '../src/charts.mjs';

const T0 = Date.UTC(2026, 10, 30, 17, 0, 0);
const utc = () => 0;

// A tiny React: hook slots per component, effects run once per change of deps.
function harness(options = {}) {
  const state = [], refs = [], effects = [], pending = [];
  let stateAt = 0, refAt = 0, effectAt = 0;
  const React = {
    createElement: (type, props, ...children) => ({type, props: props || {}, children: children.flat(Infinity).filter(child => child !== false && child != null)}),
    useState(initial) { const index = stateAt++; if (!(index in state)) state[index] = initial; return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }]; },
    useRef(initial) { const index = refAt++; return refs[index] ??= {current: initial}; },
    useEffect(fn, deps) { const index = effectAt++, old = effects[index]; if (!old || deps.some((value, i) => value !== old[i])) { effects[index] = deps; pending.push(fn); } },
  };
  const kit = createCharts(React, {offsetMs: utc, timeZone: 'UTC', now: () => T0, ...options});
  return {kit, React, render(Component, props, attach) { stateAt = refAt = effectAt = 0; const tree = Component(props); attach?.(tree); while (pending.length) pending.shift()(); return tree; }};
}
const nodes = (tree, test) => tree && typeof tree === 'object' ? [...(test(tree) ? [tree] : []), ...(tree.children || []).flatMap(child => nodes(child, test))] : [];
const one = (tree, test) => { const found = nodes(tree, test); assert.equal(found.length, 1); return found[0]; };
const cls = name => node => typeof node.props?.className === 'string' && node.props.className.split(' ').includes(name);
const text = tree => tree == null ? '' : typeof tree !== 'object' ? String(tree) : (tree.children || []).map(text).join('');
const key = name => ({key: name, preventDefault() { this.prevented = true; }});
const pointer = (x, width) => ({clientX: x, clientY: 10, pointerType: 'mouse', currentTarget: {getBoundingClientRect: () => ({left: 0, top: 0, width})}});

test('a linear scale maps both ways and survives a domain of no width', () => {
  const scale = linearScale([0, 10], [100, 0]);
  assert.equal(scale(0), 100); assert.equal(scale(10), 0); assert.equal(scale(2.5), 75); assert.equal(scale.invert(75), 2.5);
  assert.equal(linearScale([5, 5], [0, 200])(5), 100);
  assert.equal(linearScale([0, 1], [0, 10])(NaN), 0);
});

test('count ticks are whole numbers from zero to at least the largest value', () => {
  assert.deepEqual(niceCountTicks(0), [0, 1]);
  assert.deepEqual(niceCountTicks(3), [0, 1, 2, 3]);
  assert.deepEqual(niceCountTicks(41), [0, 20, 40, 60]);
  assert.deepEqual(niceCountTicks(114, 4), [0, 50, 100, 150]);
  assert.deepEqual(niceCountTicks(1, 4), [0, 1]);
  assert.ok(niceCountTicks(1e300).length <= 401);
  assert.deepEqual(niceNumberTicks(0.3, 3), [0, 0.1, 0.2, 0.3]);
});

test('second ticks use steps a reader knows', () => {
  assert.deepEqual(niceSecondsTicks(10, 4), [0, 5, 10]);
  assert.deepEqual(niceSecondsTicks(3.4, 4), [0, 1, 2, 3, 4]);
  assert.deepEqual(niceSecondsTicks(10.2, 4), [0, 5, 10, 15]);
  assert.deepEqual(niceSecondsTicks(50, 4), [0, 15, 30, 45, 60]);
  assert.deepEqual(niceSecondsTicks(0.8, 4), [0, 0.2, 0.4, 0.6, 0.8]);
  assert.deepEqual(niceSecondsTicks(-1), [0, 1]);
});

test('time ticks fit a minute, forty minutes and fourteen days', () => {
  const minute = timeTicks(T0 + 3000, T0 + 63_000, {maxTicks: 6, offsetMs: utc});
  assert.equal(minute.step, 10_000); assert.equal(minute.unit, 'second');
  assert.deepEqual(minute.ticks.map(ms => (ms - T0) / 1000), [10, 20, 30, 40, 50, 60]);
  const forty = timeTicks(T0 + 7000, T0 + 40 * 60_000 + 7000, {maxTicks: 6, offsetMs: utc});
  assert.equal(forty.step, 10 * 60_000); assert.equal(forty.unit, 'minute');
  assert.deepEqual(forty.ticks.map(ms => (ms - T0) / 60_000), [10, 20, 30, 40]);
  assert.equal(timeTicks(T0, T0 + 40 * 60_000, {maxTicks: 9, offsetMs: utc}).step, 5 * 60_000);
  const midnight = Date.UTC(2026, 10, 16);
  const fortnight = timeTicks(midnight + 3_600_000, midnight + 14 * 86_400_000, {maxTicks: 7, offsetMs: utc});
  assert.equal(fortnight.step, 2 * 86_400_000); assert.equal(fortnight.unit, 'day');
  assert.ok(fortnight.ticks.every(ms => ms % 86_400_000 === 0));
  // Ticks land on the reader's midnight, not UTC's.
  const east = timeTicks(midnight, midnight + 14 * 86_400_000, {maxTicks: 14, offsetMs: () => 3 * 3_600_000});
  assert.ok(east.ticks.every(ms => (ms + 3 * 3_600_000) % 86_400_000 === 0));
  assert.deepEqual(timeTicks(5, 1).ticks, []);
  assert.deepEqual(timeTicks(T0, T0, {offsetMs: utc}).ticks, [T0]);
  assert.equal(formatTimeTick(T0 + 90_000, 60_000, {locale: 'en-US', timeZone: 'UTC'}), '5:01 PM');
  assert.equal(formatTimeTick(T0, 86_400_000, {locale: 'en-US', timeZone: 'UTC'}), 'Nov 30');
});

test('the nearest point is found by x, ties to the earlier one', () => {
  assert.equal(nearestIndex([], 4), -1);
  assert.equal(nearestIndex([10], 400), 0);
  assert.equal(nearestIndex([0, 10, 20, 30], 14), 1);
  assert.equal(nearestIndex([0, 10, 20, 30], 15), 1);
  assert.equal(nearestIndex([0, 10, 20, 30], 16), 2);
  assert.equal(nearestIndex([0, 10, 20, 30], -50), 0);
  assert.equal(nearestIndex([0, 10, 20, 30], 99), 3);
});

test('keys move point by point, jump to the ends and clear', () => {
  assert.equal(keyStep('ArrowRight', -1, 5), 0);
  assert.equal(keyStep('ArrowLeft', -1, 5), 4);
  assert.equal(keyStep('ArrowRight', 4, 5), 4);
  assert.equal(keyStep('ArrowLeft', 2, 5), 1);
  assert.equal(keyStep('Home', 3, 5), 0);
  assert.equal(keyStep('End', 0, 5), 4);
  assert.equal(keyStep('Escape', 2, 5), -1);
  assert.equal(keyStep('Escape', -1, 5), null, 'Escape with nothing chosen is left to the page');
  assert.equal(keyStep('a', 1, 5), null);
  assert.equal(keyStep('ArrowRight', -1, 0), null);
});

test('paths: a line, its area, and a bar with small top corners and a square foot', () => {
  assert.equal(linePath([]), '');
  assert.equal(linePath([[0, 10], [5.04, 4], [10, 0]]), 'M0,10L5,4L10,0');
  assert.equal(areaPath([[0, 10], [10, 0]], 20), 'M0,20L0,10L10,0L10,20Z');
  assert.equal(areaPath([[0, 10]], 20), '');
  assert.equal(barPath(10, 20, 24, 80), 'M10,100V24A4,4 0 0 1 14,20H30A4,4 0 0 1 34,24V100Z');
  assert.equal(barPath(0, 0, 4, 0), '');
  // A narrow or shallow bar is square: a corner half its width would draw a round cap.
  assert.equal(barPath(0, 99, 2, 1), 'M0,100V99H2V100Z');
  assert.equal(barPath(0, 50, 11, 50), 'M0,100V50H11V100Z');
  assert.equal(barPath(0, 98, 24, 2), 'M0,100V98H24V100Z');
});

test('a long line is thinned per pixel without losing its peaks', () => {
  const points = Array.from({length: 10_000}, (_, index) => [index / 100, index === 5_050 ? 0 : 50]);
  const thin = thinLine(points, 100);
  assert.ok(thin.length <= 400);
  assert.ok(thin.some(([, y]) => y === 0));
  assert.equal(thinLine(points.slice(0, 10), 100).length, 10);
});

test('line geometry for known data', () => {
  const points = [0, 1, 2, 3].map(index => ({x: T0 + index * 3000, y: [2, 4, 10, 3][index], emphasis: index === 2}));
  const layout = lineLayout(points, {width: 400, height: 220, yAxis: 'seconds', average: 4.75, locale: 'en-US', offsetMs: utc, timeZone: 'UTC'});
  assert.equal(layout.plot.top, 16); assert.equal(layout.plot.bottom, 192); assert.equal(layout.plot.right, 388);
  assert.deepEqual(layout.yTicks.map(tick => tick.text), ['0 sec', '5 sec', '10 sec']);
  assert.equal(layout.xs[0], layout.plot.left); assert.equal(layout.xs[3], layout.plot.right);
  assert.equal(layout.ys[2], layout.plot.top); assert.equal(layout.ys[0], layout.plot.bottom - layout.plot.height * 0.2);
  assert.match(layout.path, /^M\d/); assert.match(layout.area, /Z$/);
  assert.deepEqual(layout.markers, [2]);
  assert.equal(layout.average.text, '4.8 sec');
  assert.ok(layout.xTicks.length >= 1 && layout.xTicks.every(tick => tick.x >= layout.plot.left && tick.x <= layout.plot.right));
  // Bad rows are dropped, not drawn at zero; one point sits in the middle.
  const single = lineLayout([{x: T0, y: 3}, {x: NaN, y: 1}, null], {width: 400, offsetMs: utc});
  assert.equal(single.data.length, 1); assert.equal(single.path, '');
  assert.equal(single.xs[0], (single.plot.left + single.plot.right) / 2);
  assert.equal(lineLayout([], {width: 400}).data.length, 0);
});

test('lane geometry: one row per lane, a tick per event, unknown lanes left out', () => {
  const lanes = [{id: 'a', label: 'Validator A'}, {id: 'b', label: 'Validator B'}, {id: 'c', label: 'Validator C'}];
  const events = [{x: T0 + 2000, lane: 'b'}, {x: T0, lane: 'a'}, {x: T0 + 4000, lane: 'z'}, {x: T0 + 6000, lane: 'a'}];
  const layout = laneLayout(lanes, events, {width: 600, laneHeight: 36, offsetMs: utc});
  assert.equal(layout.data.length, 3);
  assert.deepEqual(layout.data.map(event => event.lane), ['a', 'b', 'a']);
  assert.equal(layout.height, 4 + 3 * 36 + 28);
  assert.deepEqual(layout.lanes.map(lane => lane.label), ['Validator A', 'Validator B', 'Validator C']);
  assert.deepEqual(layout.ticks.map(tick => [tick.lane, tick.slot, tick.y]), [[0, 0, 11], [1, 1, 47], [0, 0, 11]]);
  assert.equal(layout.xs[0], layout.plot.left); assert.equal(layout.xs[2], layout.plot.right);
  assert.ok(layout.plot.left >= 72 && layout.plot.left <= 240);
  const long = laneLayout([{id: 'x', label: 'x'.repeat(200)}], [{x: T0, lane: 'x'}], {width: 300});
  assert.ok(long.lanes[0].label.endsWith('…')); assert.equal(long.lanes[0].full.length, 200); assert.ok(long.plot.left <= 138, 'a long label never takes more than 46% of a narrow chart');
});

test('bar geometry: 24px at most, 2px apart, zero as an empty slot, labels only where they fit', () => {
  const bars = [{key: 'a', label: 'Nov 29', value: 0}, {key: 'b', label: 'Nov 30', value: 41}];
  const layout = barLayout(bars, {width: 300, height: 200, locale: 'en-US'});
  assert.deepEqual(layout.yTicks.map(tick => tick.value), [0, 20, 40, 60]);
  assert.equal(layout.barWidth, 24);
  assert.equal(layout.bars[0].zero, true); assert.equal(layout.bars[0].path, ''); assert.equal(layout.bars[0].showValue, false);
  assert.equal(layout.bars[1].showValue, true); assert.equal(layout.bars[1].value, '41');
  assert.match(layout.bars[1].path, /A4,4/);
  assert.equal(layout.bars[1].hit.width, layout.slot); assert.ok(layout.slot > layout.barWidth);
  const many = barLayout(Array.from({length: 200}, (_, index) => ({key: String(index), label: 'Day ' + index, value: index})), {width: 400});
  assert.ok(many.barWidth <= many.slot - 1 || many.barWidth === 1);
  assert.ok(many.bars.every(bar => !bar.showValue || bar.width >= 1));
  assert.equal(many.bars.at(-1).label, 'Day 199', 'the newest category is always named');
  assert.ok(many.bars.filter(bar => bar.label !== null).length < 30);
});

test('sparkline and share geometry', () => {
  assert.deepEqual(sparkLayout([]).end, null);
  assert.deepEqual(sparkLayout([5], {width: 100, height: 30}).end, [50, 15]);
  const spark = sparkLayout([1, 3, 2], {width: 100, height: 30});
  assert.deepEqual(spark.end, [94, 15]); assert.match(spark.path, /^M6,24L50,6L94,15$/);
  const share = shareLayout([{key: 'a', label: 'A', value: 61}, {key: 'b', label: 'B', value: 39}, {key: 'c', label: 'C', value: 0}]);
  assert.equal(share.total, 100); assert.deepEqual(share.parts.map(part => part.fraction), [0.61, 0.39, 0]);
  const folded = shareLayout([1, 2, 3, 4, 5].map(value => ({key: String(value), label: String(value), value})), {otherLabel: 'Other'});
  assert.deepEqual(folded.parts.map(part => [part.label, part.value]), [['1', 1], ['2', 2], ['3', 3], ['Other', 9]]);
});

test('numbers and durations go through Intl in the given language', () => {
  assert.equal(formatNumber(1234.5, {locale: 'en-US'}), '1,235');
  assert.equal(formatNumber(1234.5, {locale: 'de-DE', digits: 1}), '1.234,5');
  assert.equal(formatNumber(12_500, {locale: 'en-US', compact: true}), '12.5K');
  assert.equal(formatNumber(NaN), '—');
  assert.equal(formatDuration(2.44, {locale: 'en-US'}), '2.4 sec');
  assert.equal(formatDuration(10, {locale: 'en-US'}), '10 sec');
  assert.equal(formatDuration(90, {locale: 'en-US'}), '1.5 min');
  assert.equal(formatDuration(-1), '—');
  assert.equal(formatPercent(0.61, {locale: 'en-US'}), '61%');
  assert.equal(formatNumber(5, {locale: 'not a locale!'}), '5');
});

function blockPoints(count = 5) {
  return Array.from({length: count}, (_, index) => ({x: T0 + index * 3000, y: index === 2 ? 10 : 3, emphasis: index === 2, slot: 100 + index}));
}

test('a line chart: crosshair snaps to the nearest point, keys walk it, tooltip rows come from the caller', () => {
  const {kit, render} = harness();
  const props = {points: blockPoints(), width: 400, yAxis: 'seconds', label: 'Block time', average: 4.4,
    tooltip: point => [{value: formatDuration(point.y), label: 'Block time'}, {value: String(point.slot), label: 'Block'}]};
  let tree = render(kit.LineChart, props);
  const plot = one(tree, cls('chart-plot'));
  assert.equal(plot.props.tabIndex, 0); assert.equal(plot.props.role, 'group'); assert.equal(plot.props['aria-label'], 'Block time');
  assert.equal(nodes(tree, cls('chart-tip')).length, 0);
  assert.equal(nodes(tree, cls('chart-marker')).length, 1, 'the long gap is marked');
  // The average is a line with no text in the plot: nothing is written over the newest points.
  assert.equal(nodes(tree, cls('chart-ref-line')).length, 1); assert.equal(nodes(tree, cls('chart-ref-label')).length, 0);
  const layout = lineLayout(props.points, {width: 400, yAxis: 'seconds', average: 4.4, offsetMs: utc});
  // Half a pixel short of the midpoint between point 1 and 2 snaps to 1; the drawing is 400 wide, shown at 200.
  plot.props.onPointerMove(pointer((layout.xs[1] + layout.xs[2]) / 4 - 0.25, 200));
  tree = render(kit.LineChart, props);
  assert.equal(Number(one(tree, cls('chart-crosshair')).props.x1), Math.round(layout.xs[1] * 10) / 10);
  let tip = one(tree, cls('chart-tip'));
  assert.deepEqual(nodes(tip, cls('chart-tip-row')).map(row => [text(one(row, cls('chart-tip-value'))), text(one(row, cls('chart-tip-label')))]), [['3 sec', 'Block time'], ['101', 'Block']]);
  assert.equal(text(one(tip, cls('chart-tip-title'))), '5:00:03 PM');
  assert.equal(text(one(tree, node => node.props['aria-live'] === 'polite')), '5:00:03 PM, 3 sec Block time, 101 Block');
  let event = key('ArrowRight'); one(tree, cls('chart-plot')).props.onKeyDown(event); assert.ok(event.prevented);
  tree = render(kit.LineChart, props);
  assert.equal(text(nodes(one(tree, cls('chart-tip')), cls('chart-tip-value'))[0]), '10 sec');
  one(tree, cls('chart-plot')).props.onKeyDown(key('End')); tree = render(kit.LineChart, props);
  assert.equal(Number(one(tree, cls('chart-crosshair')).props.x1), Math.round(layout.xs[4] * 10) / 10);
  one(tree, cls('chart-plot')).props.onKeyDown(key('Home')); tree = render(kit.LineChart, props);
  assert.equal(Number(one(tree, cls('chart-crosshair')).props.x1), Math.round(layout.xs[0] * 10) / 10);
  one(tree, cls('chart-plot')).props.onKeyDown(key('Escape')); tree = render(kit.LineChart, props);
  assert.equal(nodes(tree, cls('chart-crosshair')).length, 0);
  event = key('Escape'); one(tree, cls('chart-plot')).props.onKeyDown(event); assert.ok(!event.prevented);
  // The tooltip sits on the far side of the crosshair from the edge it would run off.
  one(tree, cls('chart-plot')).props.onKeyDown(key('End')); tree = render(kit.LineChart, props);
  tip = one(tree, cls('chart-tip')); assert.ok(tip.props.style.right && !tip.props.style.left);
  one(tree, cls('chart-plot')).props.onPointerLeave({pointerType: 'mouse'}); tree = render(kit.LineChart, props);
  assert.equal(nodes(tree, cls('chart-tip')).length, 0);
});

test('a tooltip that throws or returns nothing falls back to the plain value', () => {
  const {kit, render} = harness();
  const props = {points: blockPoints(3), width: 400, yAxis: 'seconds', label: 'Block time', tooltip: () => { throw new Error('bad'); }};
  let tree = render(kit.LineChart, props);
  one(tree, cls('chart-plot')).props.onKeyDown(key('Home'));
  tree = render(kit.LineChart, props);
  assert.equal(text(one(tree, cls('chart-tip-value'))), '3 sec');
});

test('empty and single-point line charts', () => {
  const {kit, render} = harness();
  const empty = render(kit.LineChart, {points: [], width: 400, label: 'Block time'});
  assert.equal(text(one(empty, cls('chart-empty'))), 'No data yet');
  assert.equal(nodes(empty, node => node.props.tabIndex === 0).length, 0, 'nothing to step through, so no tab stop');
  const single = render(kit.LineChart, {points: [{x: T0, y: 3}], width: 400, yAxis: 'seconds', label: 'Block time'});
  assert.equal(nodes(single, cls('chart-line-path')).length, 0);
  assert.equal(nodes(single, cls('chart-marker')).length, 1);
  assert.equal(render(kit.LineChart, undefined).type, 'div');
});

test('a lane chart: crosshair, keys, and Enter or a second tap opens the chosen block', () => {
  const opened = [];
  const {kit, render} = harness();
  const props = {lanes: [{id: 'a', label: 'Validator A'}, {id: 'b', label: 'Validator B'}], width: 500, label: 'Blocks by validator',
    events: [0, 1, 2, 3].map(index => ({x: T0 + index * 3000, lane: index % 2 ? 'b' : 'a', slot: 200 + index})),
    tooltip: event => [{value: String(event.slot), label: 'Block'}], onActivate: event => opened.push(event.slot)};
  let tree = render(kit.LaneChart, props);
  assert.deepEqual(nodes(tree, cls('chart-lane-label')).map(text), ['Validator A', 'Validator B']);
  assert.deepEqual(nodes(tree, cls('chart-lane-key')).map(node => node.props.className), ['chart-lane-key chart-s1', 'chart-lane-key chart-s2']);
  assert.equal(nodes(tree, cls('chart-tick-mark')).length, 4);
  assert.match(text(one(tree, node => node.props.id && /^chart-hint/.test(node.props.id))), /Press Enter/);
  one(tree, cls('chart-plot')).props.onKeyDown(key('ArrowLeft')); tree = render(kit.LaneChart, props);
  assert.equal(text(one(tree, cls('chart-tip-value'))), '203');
  one(tree, cls('chart-plot')).props.onKeyDown(key('Enter'));
  assert.deepEqual(opened, [203]);
  // A tap first shows the block; a tap on the block already shown opens it.
  const layout = laneLayout(props.lanes, props.events, {width: 500, offsetMs: utc});
  const tap = {...pointer(layout.xs[1], 500), pointerType: 'touch'};
  one(tree, cls('chart-plot')).props.onPointerDown(tap); one(tree, cls('chart-plot')).props.onClick(tap);
  assert.deepEqual(opened, [203]);
  tree = render(kit.LaneChart, props);
  one(tree, cls('chart-plot')).props.onPointerDown(tap); one(tree, cls('chart-plot')).props.onClick(tap);
  assert.deepEqual(opened, [203, 201]);
  const plain = render(kit.LaneChart, {...props, onActivate: undefined});
  assert.equal(one(plain, cls('chart-plot')).props.onClick, undefined);
  assert.equal(text(one(render(kit.LaneChart, {lanes: props.lanes, events: [], width: 500}), cls('chart-empty'))), 'No data yet');
});

test('a bar chart: per-bar tooltip by pointer and keys, empty slots for zero days', () => {
  const {kit, render} = harness();
  const props = {bars: [{key: '1', label: 'Nov 28', value: 0}, {key: '2', label: 'Nov 29', value: 12}, {key: '3', label: 'Nov 30', value: 0}], width: 300, label: 'Transactions per day',
    tooltip: bar => [{value: String(bar.value), label: 'Transactions'}]};
  let tree = render(kit.BarChart, props);
  assert.equal(nodes(tree, cls('chart-bar-empty')).length, 2);
  assert.equal(nodes(tree, cls('chart-bar')).length, 1);
  assert.deepEqual(nodes(tree, cls('chart-value')).map(text), ['12']);
  const layout = barLayout(props.bars, {width: 300});
  one(tree, cls('chart-plot')).props.onPointerMove(pointer(layout.bars[2].center, 300)); tree = render(kit.BarChart, props);
  assert.equal(text(one(tree, cls('chart-tip-title'))), 'Nov 30');
  assert.equal(nodes(tree, cls('is-active')).length, 1);
  one(tree, cls('chart-plot')).props.onKeyDown(key('ArrowLeft')); tree = render(kit.BarChart, props);
  assert.deepEqual([text(one(tree, cls('chart-tip-value'))), text(one(tree, cls('chart-tip-label')))], ['12', 'Transactions']);
  assert.equal(text(one(render(kit.BarChart, {bars: [], width: 300}), cls('chart-empty'))), 'No data yet');
});

test('a sparkline has a text alternative and no axes', () => {
  const {kit, render} = harness();
  const tree = render(kit.Sparkline, {values: [3, 2, 10, 3], width: 120, label: 'Block time, last 4 blocks'});
  assert.equal(text(one(tree, cls('chart-sr'))), 'Block time, last 4 blocks');
  assert.equal(one(tree, node => node.type === 'svg').props['aria-hidden'], 'true');
  assert.equal(nodes(tree, cls('chart-tick')).length, 0);
  assert.equal(nodes(render(kit.Sparkline, {values: [], label: 'x'}), cls('chart-spark-line')).length, 0);
});

test('a share bar: parts of color alone, each share written in the legend, keyboard tooltip', () => {
  const {kit, render} = harness();
  const props = {shares: [{key: 'a', label: 'Validator A', value: 61}, {key: 'b', label: 'Validator B', value: 39}, {key: 'c', label: 'Validator C', value: 0}],
    width: 400, label: 'Blocks by validator', formatValue: value => value + ' blocks'};
  let tree = render(kit.ShareBar, props);
  assert.equal(nodes(tree, cls('chart-share-part')).length, 2, 'a part at zero draws nothing');
  // No text is drawn on the colors: the percentage sits beside each name, in the page's own text color.
  assert.ok(nodes(tree, cls('chart-share-part')).every(part => !(part.children || []).some(Boolean)));
  assert.deepEqual(nodes(tree, cls('chart-legend-item')).map(item => [text(one(item, cls('chart-legend-label'))), text(one(item, cls('chart-legend-share'))), text(one(item, cls('chart-legend-value')))]),
    [['Validator A', '61%', '61 blocks'], ['Validator B', '39%', '39 blocks'], ['Validator C', '0%', '0 blocks']]);
  assert.ok(nodes(tree, cls('chart-legend-share')).every(node => node.props.translate === 'no'));
  assert.deepEqual(nodes(tree, cls('chart-key-box')).map(node => node.props.className), ['chart-key-box chart-s1', 'chart-key-box chart-s2', 'chart-key-box chart-s3']);
  const narrow = render(kit.ShareBar, {...props, shares: [{key: 'a', label: 'A', value: 95}, {key: 'b', label: 'B', value: 5}], width: 200});
  assert.deepEqual(nodes(narrow, cls('chart-legend-share')).map(text), ['95%', '5%'], 'a small part still has its share in words');
  one(tree, cls('chart-plot')).props.onKeyDown(key('End')); tree = render(kit.ShareBar, props);
  assert.equal(text(one(tree, cls('chart-tip-title'))), 'Validator B');
  assert.deepEqual(nodes(tree, cls('chart-tip-value')).map(text), ['39%', '39 blocks']);
});

test('the frame swaps the chart for a table of the same rows, newest 50 at most', () => {
  const {kit, render} = harness();
  const pressed = [];
  const rows = Array.from({length: 120}, (_, index) => ({key: index, slot: String(1000 - index), time: '3 sec'}));
  const props = {title: 'Block time', level: 3, summary: 'A new block about every 3 seconds.', ranges: [{key: '100', label: 'Last 100 blocks'}, {key: '1000', label: 'Last 1,000'}],
    range: '100', onRange: value => pressed.push(value), children: 'CHART',
    table: {caption: 'Block time, newest first', columns: [{key: 'slot', label: 'Block', numeric: true}, {key: 'time', label: 'Block time', numeric: true}], rows}};
  let tree = render(kit.ChartFrame, props);
  assert.equal(one(tree, node => node.type === 'h3').children[0], 'Block time');
  assert.equal(text(one(tree, cls('chart-summary'))), 'A new block about every 3 seconds.');
  const buttons = nodes(tree, cls('chart-range'));
  assert.deepEqual(buttons.map(button => [text(button), button.props['aria-pressed'], button.props.type]), [['Last 100 blocks', true, 'button'], ['Last 1,000', false, 'button']]);
  buttons[0].props.onClick(); buttons[1].props.onClick(); assert.deepEqual(pressed, ['1000']);
  assert.equal(one(tree, cls('chart-ranges')).props.role, 'group');
  assert.equal(text(one(tree, cls('chart-frame-body'))), 'CHART');
  const toggle = one(tree, cls('chart-toggle'));
  assert.equal(text(toggle), 'Show table');
  toggle.props.onClick(); tree = render(kit.ChartFrame, props);
  assert.equal(text(one(tree, cls('chart-toggle'))), 'Show chart');
  const table = one(tree, node => node.type === 'table');
  assert.equal(text(one(table, node => node.type === 'caption')), 'Block time, newest first');
  assert.deepEqual(nodes(one(table, node => node.type === 'thead'), node => node.type === 'th').map(th => [text(th), th.props.scope]), [['Block', 'col'], ['Block time', 'col']]);
  const body = nodes(one(table, node => node.type === 'tbody'), node => node.type === 'tr');
  assert.equal(body.length, 50); assert.equal(text(body[0].children[0]), '1000'); assert.equal(body[0].children[0].props.scope, 'row');
  // One sentence in one text, numbers included, so one pattern translates it.
  assert.deepEqual(one(tree, cls('chart-table-note')).children, ['Showing the newest 50 of 120 rows; older rows are left out.']);
  const thousands = render(kit.ChartFrame, {...props, table: {...props.table, total: 12_345}});
  assert.equal(text(one(thousands, cls('chart-table-note'))), 'Showing the newest 50 of 12,345 rows; older rows are left out.');
  const small = render(kit.ChartFrame, {...props, table: {...props.table, rows: rows.slice(0, 3)}});
  assert.equal(nodes(small, cls('chart-table-note')).length, 0);
  assert.equal(nodes(render(kit.ChartFrame, {title: 'Plain', children: 'x'}), cls('chart-toggle')).length, 0);
  assert.equal(one(render(kit.ChartFrame, {title: 'Plain'}), node => /^h[23]$/.test(node.type)).type, 'h2');
});

test('every word goes through t(), and numbers are formatted in the given language', () => {
  const seen = new Set();
  const {kit, render} = harness({t: value => { seen.add(value); return '«' + value + '»'; }, locale: () => 'de-DE'});
  const frame = render(kit.ChartFrame, {title: 'Block time', ranges: [{key: 'a', label: 'Last 100 blocks'}], range: 'a', table: {caption: 'Rows', columns: [{key: 'a', label: 'Block'}], rows: []}});
  assert.equal(text(one(frame, cls('chart-toggle'))), '«Show table»');
  const line = render(kit.LineChart, {points: blockPoints(), width: 400, yAxis: 'seconds', average: 4.4, label: 'Block time'});
  // The legend names the average and carries its value beside it.
  const legend = render(kit.Legend, {items: [{label: 'Seconds between blocks', series: 0, kind: 'line'}, {label: 'Average', value: '4,4 Sek.', kind: 'ref'}]});
  assert.deepEqual(nodes(legend, cls('chart-legend-label')).map(text), ['«Seconds between blocks»', '«Average»']);
  assert.equal(one(legend, cls('chart-key-ref')).props.className, 'chart-key-ref');
  assert.equal(text(one(legend, cls('chart-legend-value'))), '4,4 Sek.');
  assert.equal(one(line, cls('chart-plot')).props['aria-label'], '«Block time»');
  const hint = CHART_TEXT.find(value => value.startsWith('Use the left and right arrow keys'));
  for (const word of ['Block time', 'Last 100 blocks', 'Range', 'Show table', 'Average', hint]) assert.ok(seen.has(word), word);
  for (const word of seen) assert.ok(CHART_TEXT.includes(word) || ['Block time', 'Last 100 blocks', 'Rows', 'Block', 'Seconds between blocks', 'Average'].includes(word), word);
  // The table note in German digits, as one text handed to t().
  const rows = Array.from({length: 1300}, (_, index) => ({key: index, a: String(index)}));
  const table = render(kit.ChartFrame, {title: 'Block time', table: {caption: 'Rows', columns: [{key: 'a', label: 'Block'}], rows}});
  one(table, cls('chart-toggle')).props.onClick();
  assert.equal(text(one(render(kit.ChartFrame, {title: 'Block time', table: {caption: 'Rows', columns: [{key: 'a', label: 'Block'}], rows}}), cls('chart-table-note'))),
    '«Showing the newest 50 of 1.300 rows; older rows are left out.»');
});

test('the width follows the container through a ResizeObserver', () => {
  const observers = [];
  class Observer { constructor(callback) { this.callback = callback; observers.push(this); } observe(node) { this.node = node; } disconnect() { this.gone = true; } }
  const {kit, render} = harness({ResizeObserver: Observer});
  const props = {points: blockPoints(), label: 'Block time'};
  let width = 333;
  const node = {getBoundingClientRect: () => ({width})};
  // React attaches the ref before effects run; the harness does the same here.
  let tree = render(kit.LineChart, props, first => { first.props.ref.current = node; });
  assert.equal(one(tree, node => node.type === 'svg').props.viewBox, '0 0 640 220', 'the first paint uses a sane fallback');
  assert.equal(observers.length, 1); assert.equal(observers[0].node, node);
  tree = render(kit.LineChart, props);
  assert.equal(one(tree, node => node.type === 'svg').props.viewBox, '0 0 333 220');
  width = 1000.4; observers[0].callback();
  tree = render(kit.LineChart, props);
  assert.equal(one(tree, node => node.type === 'svg').props.viewBox, '0 0 1000 220');
  assert.equal(one(tree, node => node.type === 'svg').props.width, '100%');
  // A fixed width never observes anything.
  const fixed = harness({ResizeObserver: Observer});
  fixed.render(fixed.kit.LineChart, {...props, width: 500}, first => { first.props.ref.current = node; });
  assert.equal(observers.length, 1);
});

test('no component writes markup from text', () => {
  const source = readFileSync(new URL('../src/charts.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|dangerouslySetInnerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  const {kit, render} = harness();
  const hostile = '<img src=x onerror=alert(1)>';
  const trees = [
    render(kit.LaneChart, {lanes: [{id: 'a', label: hostile}], events: [{x: T0, lane: 'a'}], width: 900}),
    render(kit.ShareBar, {shares: [{key: 'a', label: hostile, value: 1}], width: 400}),
  ];
  for (const tree of trees) {
    assert.equal(nodes(tree, node => 'dangerouslySetInnerHTML' in node.props).length, 0);
    assert.ok(text(tree).includes(hostile), 'the text is shown as text');
    assert.equal(nodes(tree, node => node.type === 'img').length, 0);
  }
});

test('chart styles: colors only from tokens defined for both themes, site corners, motion optional', () => {
  const css = readFileSync(new URL('../src/styles/80-charts.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(match => ({selector: match[1].trim(), body: match[2]}));
  const dark = blocks.find(block => block.selector === ':root,html[data-theme="dark"]'), light = blocks.find(block => block.selector === 'html[data-theme="light"]');
  const names = body => [...body.matchAll(/(--x-chart-[a-z0-9-]+):/g)].map(match => match[1]);
  assert.deepEqual(names(dark.body), names(light.body), 'every chart token has a value in both themes');
  for (const slot of [1, 2, 3, 4]) assert.ok(names(dark.body).includes('--x-chart-' + slot));
  const tokens = readFileSync(new URL('../src/styles/00-tokens.css', import.meta.url), 'utf8');
  for (const block of blocks.filter(block => block !== dark && block !== light)) {
    assert.deepEqual(block.body.match(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|color-mix)\(/gi) || [], [], block.selector + ' uses a literal color');
    for (const [, name] of block.body.matchAll(/var\((--[a-z0-9-]+)/g)) {
      if (/^--chart-(ink|on)$/.test(name) || /^--x-radius/.test(name)) continue;
      assert.ok(names(dark.body).includes(name) || tokens.includes(name + ':'), name + ' is not a design token');
    }
  }
  for (const corner of [...css.matchAll(/border(?:-[a-z]+){0,2}-radius:([^;}]+)/g)].map(match => match[1]))
    assert.match(corner, /^(?:0|[12]px|var\(--x-radius(?:-small|-card)?,(?:4|6|10)px\)|calc\(var\(--x-radius,6px\) - 1px\))$/, 'Unexpected corner: ' + corner);
  assert.doesNotMatch(css, /text-transform:uppercase|letter-spacing:\.[1-9]/);
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)\{[^}]*transition:none/);
  assert.match(css, /\.chart-range,\.chart-frame \.chart-toggle\{[^}]*min-height:44px/);
});

test('a legend item can be keyed with the marker it names, beside a line key', () => {
  const {kit, render} = harness();
  const tree = render(kit.Legend, {kind: 'line', items: [{label: 'Seconds between blocks', series: 0}, {label: 'Much longer than usual', series: 0, kind: 'mark'}]});
  assert.equal(nodes(tree, cls('chart-key-line')).length, 1);
  const key = one(tree, cls('chart-key-mark'));
  assert.equal(key.type, 'svg');
  const mark = one(key, node => node.type === 'rect');
  assert.equal(mark.props.className, 'chart-marker chart-s1');
  // The same small square as on the line, never a round dot.
  assert.deepEqual([mark.props.x, mark.props.y, mark.props.width, mark.props.height, mark.props.rx], [2, 2, 8, 8, undefined]);
});

test('no chart draws a round dot: a marked point is a small square and a sparkline is its line alone', () => {
  const {kit, render} = harness();
  const round = node => node.type === 'circle';
  const line = render(kit.LineChart, {points: [{x: 0, y: 3}, {x: 1, y: 12, emphasis: true}, {x: 2, y: 4}], width: 400});
  assert.equal(nodes(line, round).length, 0);
  assert.deepEqual(nodes(line, cls('chart-marker')).map(node => [node.type, node.props.width, node.props.rx]), [['rect', 8, undefined]]);
  const spark = render(kit.Sparkline, {values: [3, 4, 3, 5], width: 120});
  assert.equal(nodes(spark, round).length, 0); assert.equal(nodes(spark, cls('chart-marker')).length, 0);
  assert.equal(nodes(spark, cls('chart-spark-line')).length, 1);
  // No mark is given a corner of its own: a corner on a mark this small would round it into a dot or a capsule.
  for (const file of ['../src/charts.mjs', '../src/network-views.mjs', '../src/wallet-views.mjs'])
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /\brx:/, file);
  // The page's own drawings hold no circles either.
  for (const file of ['../src/charts.mjs', '../src/network-views.mjs', '../src/wallet-views.mjs'])
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /h\('circle'|"circle"/, file);
});

test('the chosen point stays on its block as new ones arrive, and is dropped when that block leaves', () => {
  const {kit, render} = harness();
  const block = index => ({key: 100 + index, x: T0 + index * 3000, y: 3 + index, slot: 100 + index});
  const props = points => ({points, width: 400, yAxis: 'seconds', label: 'Block time', tooltip: point => [{value: String(point.slot), label: 'Block'}]});
  let tree = render(kit.LineChart, props([0, 1, 2].map(block)));
  one(tree, cls('chart-plot')).props.onKeyDown(key('End'));
  tree = render(kit.LineChart, props([0, 1, 2].map(block)));
  assert.equal(text(one(tree, cls('chart-tip-value'))), '102');
  // A new block arrives and the oldest leaves: the tooltip is still block 102, now second to last.
  tree = render(kit.LineChart, props([1, 2, 3].map(block)));
  assert.equal(text(one(tree, cls('chart-tip-value'))), '102');
  one(tree, cls('chart-plot')).props.onKeyDown(key('ArrowRight'));
  tree = render(kit.LineChart, props([1, 2, 3].map(block)));
  assert.equal(text(one(tree, cls('chart-tip-value'))), '103', 'the arrow keys go on from where the choice is now');
  // The chosen block is gone from the chart: nothing is chosen, rather than whatever took its place.
  tree = render(kit.LineChart, props([4, 5, 6].map(block)));
  assert.equal(nodes(tree, cls('chart-tip')).length, 0);
  assert.equal(nodes(tree, cls('chart-crosshair')).length, 0);

  // The same in the lanes, where Enter opens the chosen block: it must be the block the reader chose.
  const lanes = harness(), opened = [];
  const event = index => ({key: 200 + index, x: T0 + index * 3000, lane: index % 2 ? 'b' : 'a', slot: 200 + index});
  const laneProps = events => ({lanes: [{id: 'a', label: 'A'}, {id: 'b', label: 'B'}], events, width: 500, label: 'Blocks', onActivate: item => opened.push(item.slot)});
  tree = lanes.render(lanes.kit.LaneChart, laneProps([0, 1, 2, 3].map(event)));
  one(tree, cls('chart-plot')).props.onKeyDown(key('End'));
  tree = lanes.render(lanes.kit.LaneChart, laneProps([2, 3, 4, 5].map(event)));
  one(tree, cls('chart-plot')).props.onKeyDown(key('Enter'));
  assert.deepEqual(opened, [203]);
  // Points without a key are told apart by their time.
  const plain = harness(), at = index => ({x: T0 + index * 3000, y: index});
  tree = plain.render(plain.kit.LineChart, {points: [0, 1, 2].map(at), width: 400});
  one(tree, cls('chart-plot')).props.onKeyDown(key('End'));
  tree = plain.render(plain.kit.LineChart, {points: [1, 2, 3].map(at), width: 400});
  assert.equal(Number(one(tree, cls('chart-crosshair')).props.x1), Math.round(lineLayout([1, 2, 3].map(at), {width: 400, offsetMs: utc}).xs[1] * 10) / 10);
});

test('a fifth series never borrows the first color: lanes, shares and keys past the colors are muted and named', () => {
  assert.deepEqual([0, 1, 2, 3].map(index => seriesSlot(index, 4)), [0, 1, 2, 3]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(index => seriesSlot(index, 6)), [0, 1, 2, null, null, null]);
  assert.deepEqual([0, 3, 4].map(index => seriesClass(index, 5)), ['chart-s1', 'chart-muted', 'chart-muted']);
  assert.equal(seriesClass(3, 4), 'chart-s4'); assert.equal(seriesClass(-1, 4), 'chart-muted'); assert.equal(seriesSlot(1.5, 3), null);
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const lanes = ids.map(id => ({id, label: 'Validator ' + id.toUpperCase()}));
  const events = ids.map((id, index) => ({x: T0 + index * 3000, lane: id}));
  const layout = laneLayout(lanes, events, {width: 600, offsetMs: utc});
  assert.deepEqual(layout.lanes.map(lane => lane.slot), [0, 1, 2, null, null]);
  assert.deepEqual(layout.ticks.map(tick => tick.slot), [0, 1, 2, null, null]);
  const {kit, render} = harness();
  let tree = render(kit.LaneChart, {lanes, events, width: 600, label: 'Blocks by validator'});
  assert.deepEqual(nodes(tree, cls('chart-lane-key')).map(node => node.props.className.split(' ')[1]), ['chart-s1', 'chart-s2', 'chart-s3', 'chart-muted', 'chart-muted']);
  assert.deepEqual(nodes(tree, cls('chart-tick-mark')).map(node => node.props.className.split(' ')[1]), ['chart-s1', 'chart-s2', 'chart-s3', 'chart-muted', 'chart-muted']);
  assert.deepEqual(nodes(tree, cls('chart-lane-label')).map(text), lanes.map(lane => lane.label), 'every lane keeps its name');
  one(tree, cls('chart-plot')).props.onKeyDown(key('End'));
  tree = render(kit.LaneChart, {lanes, events, width: 600, label: 'Blocks by validator'});
  assert.equal(one(one(tree, cls('chart-tip')), cls('chart-key-line')).props.className, 'chart-key-line chart-muted');
  // The share bar folds the same lanes the lane chart mutes, so a validator's color is the same in both.
  const share = harness();
  const bar = share.render(share.kit.ShareBar, {shares: ids.map((id, index) => ({key: id, label: 'Validator ' + id.toUpperCase(), value: [1, 2, 3, 40, 5][index]})), width: 500});
  assert.deepEqual(nodes(bar, cls('chart-legend-item')).map(item => [text(one(item, cls('chart-legend-label'))), one(item, cls('chart-key-box')).props.className.split(' ')[1]]),
    [['Validator A', 'chart-s1'], ['Validator B', 'chart-s2'], ['Validator C', 'chart-s3'], ['Other', 'chart-muted']]);
  assert.equal(text(nodes(bar, cls('chart-legend-value')).at(-1)), '45');
  // Four still get four colors.
  assert.deepEqual(laneLayout(lanes.slice(0, 4), events, {width: 600}).lanes.map(lane => lane.slot), [0, 1, 2, 3]);
});

test('what a screen reader hears is whole: each hint sentence is its own text, and the spoken point is left as composed', () => {
  const {kit, render} = harness({t: value => value === '39 blocks' ? '39 Blöcke' : value === 'Block' ? 'Blok' : value});
  const props = {lanes: [{id: 'a', label: 'A'}], events: [{x: T0, lane: 'a', slot: 7}], width: 500, label: 'Blocks', onActivate() {}, tooltip: item => [{value: String(item.slot), label: 'Block'}]};
  let tree = render(kit.LaneChart, props);
  const hint = one(tree, node => node.props.id && /^chart-hint/.test(node.props.id));
  assert.deepEqual(nodes(hint, node => node.type === 'span' && node !== hint).map(node => node.children),
    [['Use the left and right arrow keys to move between points. Press Escape to clear.'], ['Press Enter to open the selected one.']]);
  one(tree, cls('chart-plot')).props.onKeyDown(key('Home'));
  tree = render(kit.LaneChart, props);
  const live = one(tree, node => node.props['aria-live'] === 'polite');
  assert.equal(live.props.translate, 'no');
  assert.match(text(live), /, 7 Blok$/);
  // A value with a word in it ("39 blocks") is translated in the tooltip and in what is spoken.
  const share = render(kit.ShareBar, {shares: [{key: 'a', label: 'A', value: 39}, {key: 'b', label: 'B', value: 61}], width: 400, formatValue: value => value + ' blocks'});
  one(share, cls('chart-plot')).props.onKeyDown(key('Home'));
  const chosen = render(kit.ShareBar, {shares: [{key: 'a', label: 'A', value: 39}, {key: 'b', label: 'B', value: 61}], width: 400, formatValue: value => value + ' blocks'});
  assert.deepEqual(nodes(chosen, cls('chart-tip-value')).map(text), ['39%', '39 Blöcke']);
  assert.equal(text(one(chosen, node => node.props['aria-live'] === 'polite')), 'A, 39%, 39 Blöcke');
});

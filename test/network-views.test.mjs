// The Network page: every section from a snapshot shaped like the chain today, the
// loading, stale, partial and unavailable states, what Testnet leaves out, the store's
// lifecycle, the compiled view as the fallback, and the page's wording. A small React
// stand-in renders the whole tree; the store is a fake that hands out fixed snapshots.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createNetworkViews, shortAddress, readerLocale, wholeXrs, secondsInWords, milliseconds, longWaitThreshold, freshness,
  validatorLanes, dayLabel, NETWORK_TEXT} from '../src/network-views.mjs';
import {createCharts} from '../src/charts.mjs';
import {fallbackKit} from '../src/experience.mjs';
import {lazyRoute} from '../src/bootstrap.mjs';

// The page's "ago" labels tick once a second; here the clock is fixed, so ticking is switched off.
const intervals = new Set();
globalThis.setInterval = () => { const id = Symbol('interval'); intervals.add(id); return id; };
globalThis.clearInterval = id => { intervals.delete(id); };
const T0 = Date.UTC(2026, 10, 30, 17, 0, 0);
const A = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL', B = '86TZWQYSiRkccYEAWfU2zbTvwcDouRFFWJ4TLkuYmkB1', C = '6Y4eJNvkhNoRgxYNEw93TtNvWYHKp3jvomzfVwsby6XH';

// ---- A small React: function and class components, hooks per instance, error boundaries.
function createReact() {
  const stores = new Map(), effects = [], cleanups = [];
  let current = null;
  const React = {
    Fragment: 'fragment',
    Component: class { constructor(props) { this.props = props; this.state = {}; } },
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(child => child !== false && child != null && child !== true);
      return {type, props: {...(props || {}), children: flat.length === 1 ? flat[0] : flat}};
    },
    useState(initial) {
      const store = current, index = store.at++;
      if (!(index in store.slots)) store.slots[index] = typeof initial === 'function' ? initial() : initial;
      return [store.slots[index], value => { store.slots[index] = typeof value === 'function' ? value(store.slots[index]) : value; }];
    },
    useRef(initial) { const store = current, index = store.at++; return store.slots[index] ??= {current: initial}; },
    useEffect(fn, deps) {
      const store = current, index = store.at++, old = store.slots[index];
      if (!old || !deps || deps.some((value, at) => value !== old[at])) { store.slots[index] = deps || []; effects.push(fn); }
    },
  };
  const kids = value => value === undefined ? [] : Array.isArray(value) ? value : [value];
  function render(node, path = 'r') {
    if (node == null || node === false || node === true) return null;
    if (Array.isArray(node)) return node.map((child, index) => render(child, path + '.' + index));
    if (typeof node !== 'object') return String(node);
    const {type, props} = node;
    if (typeof type === 'function' && type.prototype?.render) {
      const key = path + ':' + type.name;
      let instance = stores.get(key);
      if (!instance) { instance = new type(props); stores.set(key, instance); }
      instance.props = props;
      if (type.getDerivedStateFromError && !instance.state.failed) {
        try { return render(instance.render(), key); }
        catch (error) { instance.state = {...instance.state, ...type.getDerivedStateFromError(error)}; instance.componentDidCatch?.(error); }
      }
      return render(instance.render(), key);
    }
    if (typeof type === 'function') {
      const key = path + ':' + (type.name || 'anonymous');
      if (!stores.has(key)) stores.set(key, {slots: [], at: 0});
      const store = stores.get(key), previous = current;
      store.at = 0; current = store;
      let out;
      try { out = type(props); } finally { current = previous; }
      return render(out, key);
    }
    return {type, props, children: kids(props.children).map((child, index) => render(child, path + '/' + index)).flat().filter(child => child !== null)};
  }
  return {React, render(element) {
    const tree = render(element);
    while (effects.length) { const cleanup = effects.shift()(); if (typeof cleanup === 'function') cleanups.push(cleanup); }
    return tree;
  }, unmount() { while (cleanups.length) cleanups.pop()(); }};
}
const all = (tree, test) => !tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(child => all(child, test))
  : [...(test(tree) ? [tree] : []), ...(tree.children || []).flatMap(child => all(child, test))];
const cls = name => node => typeof node.props?.className === 'string' && node.props.className.split(' ').includes(name);
const text = tree => tree == null ? '' : typeof tree === 'string' ? tree : Array.isArray(tree) ? tree.map(text).join('') : (tree.children || []).map(text).join('');
const words = tree => text(tree).replace(/\s+/g, ' ');

// ---- A snapshot shaped like the chain today: a block every 3 s, a 10 s wait every 9th, two of three validators producing.
function blocks(count = 100) {
  const list = [];
  let time = T0 - count * 3500;
  for (let index = 0; index < count; index++) {
    const slow = index % 9 === 8, seconds = index ? (slow ? 10.4 : 3) : null;
    time += slow ? 10_400 : 3000;
    list.push({slot: 190_000 + index, hash: 'h' + index, proposer: index % 3 ? A : B, txCount: index === 50 ? 2 : 0, time, seconds, skipped: index ? 0 : null});
  }
  return list;
}
function snapshot({status = 'ready', staleSince = null, daily = 'ready', network = 'mainnet', range = 100, loadingOlder = false} = {}) {
  const feed = (state = status) => ({status: state, updatedAt: state === 'ready' ? T0 - 12_000 : null, staleSince: state === 'ready' ? staleSince : null, retryAt: null});
  const list = status === 'ready' ? blocks() : [];
  const days = Array.from({length: 14}, (_, index) => {
    const date = new Date(Date.UTC(2026, 10, 17 + index)).toISOString().slice(0, 10);
    return {date, start: Date.parse(date), end: Date.parse(date) + 86_400_000, count: index > 6 ? index : 0, complete: daily !== 'partial' || index < 12};
  });
  return {running: true, hidden: false, range, ranges: [100, 300, 1000],
    blocks: {...feed(), window: list.length, held: list.length, loadingOlder, latest: list.at(-1) || null, list},
    blockTime: list.length ? {count: 99, average: 3.8, median: 3, last: 3, shortest: 3, longest: 10.4} : {count: 0, average: null, median: null, last: null, shortest: null, longest: null},
    skippedSlots: 0, transactionsInWindow: list.length ? 2 : 0, transactionsPerSecond: {lastMinute: list.length ? 0 : null, window: list.length ? 0.006 : null},
    browserReadTime: list.length ? {lastMs: 212, averageMs: 230.4, samples: [{at: T0 - 5000, ms: 248}, {at: T0, ms: 212}]} : {lastMs: null, averageMs: null, samples: []},
    producers: {total: list.length, unknown: 0, list: list.length ? [{address: A, blocks: 66, share: 0.66}, {address: B, blocks: 34, share: 0.34}] : []},
    validators: {...feed(), registered: status === 'ready' ? 3 : 0, producing: status === 'ready' ? 2 : 0, otherProducers: [],
      list: status === 'ready' ? [
        {address: A, stake: '1000000000000', stakeShare: 1 / 3, blocksProposed: 62936, windowBlocks: 66, windowShare: 0.66, producing: true},
        {address: B, stake: '1000000000000', stakeShare: 1 / 3, blocksProposed: 63532, windowBlocks: 34, windowShare: 0.34, producing: true},
        {address: C, stake: '1000000000000', stakeShare: 1 / 3, blocksProposed: 63652, windowBlocks: 0, windowShare: 0, producing: false}] : []},
    chain: {...feed(), latestBlock: status === 'ready' ? 190_099 : null, currentSlot: null, totalTransactions: status === 'ready' ? 114 : null, wallets: status === 'ready' ? 30 : null,
      totalStaked: status === 'ready' ? '3000000000000' : null, validatorCount: 3, circulatingSupply: network === 'mainnet' && status === 'ready' ? '201898195000000000' : null,
      marketCapRaw: network === 'mainnet' && status === 'ready' ? '2870000000000' : null, marketCapDecimals: network === 'mainnet' && status === 'ready' ? 6 : null, supplyStale: false},
    daily: network !== 'mainnet' || daily === 'unavailable' ? {status: 'unavailable', updatedAt: null, staleSince: null, retryAt: null, timeZone: 'UTC', total: 0, unknownTimes: 0, incompleteDays: 0, days: []}
      : daily === 'loading' ? {status: 'loading', updatedAt: null, staleSince: null, retryAt: null, timeZone: 'UTC', total: 0, unknownTimes: 0, incompleteDays: 0, days: []}
      : {status: daily, updatedAt: T0, staleSince: null, retryAt: null, timeZone: 'UTC', total: 77, unknownTimes: daily === 'partial' ? 3 : 0, incompleteDays: daily === 'partial' ? 2 : 0, days},
  };
}
function fakeTelemetry(view) {
  const calls = [], listeners = new Set();
  let current = view;
  return {calls, listeners, options: null,
    create(options) { this.options = options; calls.push('create'); return this.store; },
    get store() {
      const self = this;
      return self._store ??= {snapshot: () => current, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        start() { calls.push('start'); }, stop() { calls.push('stop'); }, setRange(value) { calls.push('range:' + value); return true; }};
    },
    push(next) { current = next; for (const fn of listeners) fn(next); },
  };
}
const money = {unitPrice: () => ({text: '$0.01423', code: 'USD', title: 'From the on-chain pool'}), value: () => null, fromUsdMicros: () => null};
function page({view = snapshot(), network = 'mainnet', navigate = null, kit = {}} = {}) {
  const {React, render, unmount} = createReact();
  const telemetry = fakeTelemetry(view);
  const K = {...fallbackKit(), useMoney: () => money, Fiat: ({fallback = null}) => fallback, labels: {label: address => address === A ? {name: 'Validator', kind: 'validator'} : null}, ...kit};
  const Link = function Link({to, children, ...rest}) { return React.createElement('a', {href: to, ...rest}, children); };
  const charts = createCharts(React, {offsetMs: () => 0, timeZone: 'UTC', now: () => T0, ResizeObserver: null});
  const Route = createNetworkViews(React, Link, () => navigate, {api: {}, history: {network}, network, kit: K, charts,
    createTelemetry: options => telemetry.create(options), now: () => T0, matchMedia: () => ({matches: false})});
  const draw = () => render(React.createElement(Route, {Fallback: () => React.createElement('main', {className: 'compiled'}, 'Network analytics')}));
  return {tree: draw(), draw, telemetry, unmount, React};
}
const section = (tree, title) => all(tree, node => (node.type === 'section') && words(node).startsWith(title))[0] ?? null;

// ---- Sections -------------------------------------------------------------------

test('a ready Mainnet snapshot renders every section, top to bottom', () => {
  const {tree, unmount} = page();
  const main = all(tree, cls('network'))[0];
  assert.ok(main && main.type === 'main');
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Network');
  assert.match(words(all(tree, cls('network-fresh'))[0]), /^Updated 12 secs ago$/);
  const figures = all(tree, cls('network-stat')).map(words);
  assert.equal(figures.length, 6);
  assert.match(figures[0], /^Latest block190,099/);
  assert.match(figures[1], /^Block time3\.8 secAverage over the last 100 blocks/);
  assert.match(figures[2], /^Transactions per second0Over the last minute/);
  assert.match(figures[3], /^Validators producing2 of 3In the last 100 blocks/);
  assert.match(figures[4], /^Response time212 msAverage 230 ms/);
  assert.match(figures[5], /^Transactions1142 in the last 100 blocks/);
  assert.equal(all(all(tree, cls('network-stat'))[1], cls('chart-spark')).length, 1, 'block time has its trend');
  // Range buttons, one pressed.
  const buttons = all(tree, cls('network-range'));
  assert.deepEqual(buttons.map(words), ['Last 100 blocks', 'Last 300 blocks', 'Last 1,000 blocks']);
  assert.deepEqual(buttons.map(button => button.props['aria-pressed']), [true, false, false]);
  // The charts, in order, then the two boxes.
  const titles = all(tree, node => ['h2'].includes(node.type)).map(words);
  assert.deepEqual(titles, ['Block time', 'Blocks by validator', 'Transactions per day', 'Validators', 'Supply and value']);
  const time = section(tree, 'Block time');
  assert.match(words(time), /Blocks are arriving every 3\.8 seconds on average\. The longest wait was 10 seconds\. 11 waits were longer than 6 seconds and are marked with a dot\./);
  assert.equal(all(time, cls('chart-line-path')).length, 1);
  assert.equal(all(time, cls('chart-ref-line')).length, 1, 'the average is a labelled line');
  assert.equal(all(all(time, cls('chart-svg'))[0], cls('chart-marker')).length, 11, 'each long wait is marked');
  assert.match(words(all(time, cls('chart-legend'))[0]), /Seconds between blocksMuch longer than usual/);
  // Every registered validator has a lane, including the one that produced nothing.
  const lanes = section(tree, 'Blocks by validator');
  assert.deepEqual(all(lanes, cls('chart-lane-label')).map(words), ['4p89…nLoL', '86TZ…mkB1', '6Y4e…y6XH']);
  assert.match(words(lanes), /2 of 3 validators produced blocks in this range\. 6Y4e…y6XH produced none\./);
  assert.equal(all(lanes, cls('chart-share-part')).length, 2, 'a share at zero draws nothing');
  assert.match(words(all(lanes, cls('chart-legend'))[0]), /6Y4e…y6XH0 blocks/);
  const daily = section(tree, 'Transactions per day');
  assert.match(words(daily), /77 transactions in the last 14 days\./);
  assert.equal(all(daily, cls('chart-bar-slot')).length, 14);
  const validators = section(tree, 'Validators');
  const rows = all(validators, node => node.type === 'tr').slice(1);
  assert.equal(rows.length, 3);
  assert.match(words(rows[0]), /4p89…nLoL.*1,000 XRS.*33\.3%.*66.*66%.*62,936.*Producing/);
  assert.match(words(rows[2]), /No blocks in this range$/);
  assert.ok(all(validators, node => node.type === 'td').every(cell => typeof cell.props['data-label'] === 'string'), 'stacked rows name each value');
  const supply = section(tree, 'Supply and value');
  assert.match(words(supply), /XRS price\$0\.01423Market cap\$2\.87MCirculating supply201,898,195 XRSTotal staked3,000 XRS/);
  unmount();
});

test('the tooltips lead with values and name the block, its producer and its transactions', () => {
  const {tree, draw, unmount} = page();
  all(section(tree, 'Block time'), cls('chart-plot'))[0].props.onKeyDown({key: 'End', preventDefault() {}});
  const tip = all(section(draw(), 'Block time'), cls('chart-tip'))[0];
  assert.deepEqual(all(tip, cls('chart-tip-row')).map(row => [words(all(row, cls('chart-tip-value'))[0]), words(all(row, cls('chart-tip-label'))[0] ?? '')]),
    [['3 sec', 'Since the previous block'], ['190,099', 'Block'], ['86TZ…mkB1', 'Produced by'], ['0', 'Transactions']]);
  unmount();
});

test('loading: skeletons and waiting text, no empty daily frame', () => {
  const {tree, unmount} = page({view: snapshot({status: 'loading', daily: 'loading'})});
  assert.equal(words(all(tree, cls('network-fresh'))[0]), 'Loading the latest blocks…');
  assert.ok(all(tree, cls('home-skeleton')).length >= 5);
  assert.equal(section(tree, 'Transactions per day'), null);
  assert.match(words(section(tree, 'Block time')), /Loading the latest blocks…/);
  assert.match(words(section(tree, 'Validators')), /Loading…/);
  assert.equal(all(tree, cls('chart-line-path')).length, 0);
  unmount();
});

test('stale: the numbers stay and the heading says when they were last updated', () => {
  const {tree, unmount} = page({view: snapshot({staleSince: T0 - 1000})});
  const fresh = all(tree, cls('network-fresh'))[0];
  assert.ok(fresh.props.className.includes('is-stale'));
  assert.equal(words(fresh), 'Last updated 12 secs ago');
  assert.match(words(all(tree, cls('network-stat'))[0]), /190,099/);
  assert.match(words(section(tree, 'Validators')), /^ValidatorsLast updated 12 secs ago/);
  unmount();
});

test('partial days are drawn and the missing part is said in words', () => {
  const {tree, unmount} = page({view: snapshot({daily: 'partial'})});
  const daily = section(tree, 'Transactions per day');
  assert.match(words(daily), /77 transactions in the last 14 days\. 2 of these days may still have more to count\. 3 transactions do not have a time yet\./);
  assert.equal(all(daily, cls('chart-bar-slot')).length, 14);
  unmount();
});

test('unavailable: waiting text in every part, and no daily section', () => {
  const {tree, unmount} = page({view: snapshot({status: 'unavailable', daily: 'unavailable'})});
  assert.equal(words(all(tree, cls('network-fresh'))[0]), 'Waiting for the network to answer…');
  assert.match(words(section(tree, 'Block time')), /Waiting for the network to answer…/);
  assert.match(words(section(tree, 'Validators')), /Waiting for the network to answer…/);
  assert.equal(section(tree, 'Transactions per day'), null);
  assert.ok(all(all(tree, cls('network-stat'))[0], cls('home-missing')).length === 1, 'a dash, never a zero');
  assert.doesNotMatch(words(tree), /last 0 blocks/, 'no sentence about an empty range');
  assert.equal(all(tree, cls('chart-toggle')).length, 0, 'no table of nothing');
  unmount();
});

test('Testnet leaves out the daily chart and every money figure, and gives the store no archive', () => {
  const {tree, telemetry, unmount} = page({network: 'testnet', view: snapshot({network: 'testnet'})});
  assert.equal(telemetry.options.history, null);
  assert.equal(section(tree, 'Transactions per day'), null);
  const all_ = words(tree);
  for (const absent of ['XRS price', 'Market cap', 'Circulating supply', '$']) assert.ok(!all_.includes(absent), absent);
  assert.match(words(section(tree, 'Staking and wallets')), /Total staked3,000 XRSWallets30/);
  unmount();
});

test('one store per visit: started on mount, given new ranges, stopped on unmount', () => {
  const ticking = intervals.size;
  const {tree, draw, telemetry, unmount} = page();
  assert.deepEqual(telemetry.calls, ['create', 'start']);
  all(tree, cls('network-range'))[2].props.onClick();
  all(tree, cls('network-range'))[0].props.onClick();
  assert.deepEqual(telemetry.calls, ['create', 'start', 'range:1000']);
  telemetry.push(snapshot({range: 1000, loadingOlder: true}));
  const next = draw();
  assert.deepEqual(telemetry.calls.filter(call => call === 'create'), ['create'], 'a repaint never makes a second store');
  assert.ok(all(next, cls('is-refreshing')).length === 2, 'charts keep their frame while older blocks load');
  assert.match(words(all(next, cls('network-range-note'))[0]), /^Loading older blocks… 100 of 1,000 loaded so far\.$/);
  unmount();
  assert.equal(telemetry.calls.at(-1), 'stop');
  assert.equal(intervals.size, ticking, 'every ticking label stopped with the page');
  assert.equal(telemetry.listeners.size, 0);
});

test('a mark in the lanes opens its block', () => {
  const opened = [];
  const {tree, draw, unmount} = page({navigate: path => opened.push(path)});
  all(section(tree, 'Blocks by validator'), cls('chart-plot'))[0].props.onKeyDown({key: 'End', preventDefault() {}});
  const plot = all(section(draw(), 'Blocks by validator'), cls('chart-plot'))[0];
  assert.match(words(all(plot, cls('chart-tip'))[0]), /190,099Block86TZ…mkB1Produced by/);
  plot.props.onKeyDown({key: 'Enter', preventDefault() {}});
  assert.deepEqual(opened, ['/block/190099']);
  unmount();
});

// ---- The fallback ---------------------------------------------------------------

test('the compiled view takes over when the page cannot load or throws', async () => {
  const fallback = () => ({type: 'main', props: {className: 'compiled'}});
  for (const load of [() => Promise.reject(new Error('offline')), () => Promise.resolve('not a component')]) {
    const {React, render} = createReact();
    const Route = lazyRoute(React, load);
    assert.match(words(render(React.createElement(Route, {Fallback: fallback}))), /Loading the network page…/);
    await Route.preload();
    const tree = render(React.createElement(Route, {Fallback: fallback}));
    assert.equal(tree.props.className, 'compiled');
  }
  const {React, render} = createReact();
  const Broken = () => { throw new Error('page bug'); };
  const Route = lazyRoute(React, () => Broken);
  await Route.preload();
  const tree = render(React.createElement(Route, {Fallback: () => React.createElement('main', {className: 'compiled'}, 'Network analytics')}));
  assert.equal(tree.props.className, 'compiled');
  assert.deepEqual(Route.Guard.getDerivedStateFromError(new Error('x')), {failed: true});
  // And a page that works is shown as itself.
  const fresh = createReact();
  const Good = () => fresh.React.createElement('main', {className: 'network'}, 'Network');
  const ok = lazyRoute(fresh.React, () => Good);
  await ok.preload();
  assert.equal(fresh.render(fresh.React.createElement(ok, {Fallback: fallback})).props.className, 'network');
});

// ---- Helpers and wording ---------------------------------------------------------

test('helpers format for the reader and never throw', () => {
  assert.equal(shortAddress(A), '4p89…nLoL'); assert.equal(shortAddress(''), '—'); assert.equal(shortAddress('short'), 'short');
  assert.equal(wholeXrs('3000000000000'), '3,000'); assert.equal(wholeXrs('3000000000000', 'de-DE'), '3.000'); assert.equal(wholeXrs('-1'), null); assert.equal(wholeXrs(5), null);
  assert.equal(secondsInWords(4.1), '4.1 seconds'); assert.equal(secondsInWords(1), '1 second'); assert.equal(secondsInWords(NaN), '—');
  assert.equal(milliseconds(212.4), '212 ms'); assert.equal(milliseconds(null), '—');
  assert.equal(longWaitThreshold({median: 3}), 6); assert.equal(longWaitThreshold({median: 4.1}), 8.2); assert.equal(longWaitThreshold({median: null}), null);
  assert.deepEqual(freshness(null), {kind: 'loading', at: null});
  assert.deepEqual(freshness({status: 'ready', updatedAt: 5, staleSince: 9}), {kind: 'stale', at: 5});
  assert.deepEqual(freshness({status: 'unavailable', updatedAt: null}), {kind: 'unavailable', at: null});
  assert.equal(dayLabel('2026-11-30'), 'Nov 30'); assert.equal(dayLabel('2026-11-30', 'en-US', {long: true}), 'Monday, November 30'); assert.equal(dayLabel('bad'), '—');
  assert.equal(readerLocale(null, {language: 'en-GB'}), 'en-GB');
  assert.equal(readerLocale({i18n: {language: () => 'de', locale: () => 'de-DE'}}, {language: 'en-US'}), 'de-DE');
  assert.equal(readerLocale({i18n: {language: () => { throw new Error('x'); }}}, {language: 'fr-FR'}), 'en-US');
  // Lanes keep the node's order (their colors) and add producers the node does not list.
  const lanes = validatorLanes(snapshot());
  assert.deepEqual(lanes.map(lane => lane.series), [0, 1, 2]);
  assert.deepEqual(validatorLanes({validators: {list: []}, producers: {list: [{address: 'b'}, {address: 'a'}]}}).map(lane => lane.id), ['a', 'b']);
});

test('the wording is plain: sentence case, no "telemetry", no "≈", no slot jargon, no markup from strings', () => {
  const rendered = [];
  for (const view of [snapshot(), snapshot({status: 'loading', daily: 'loading'}), snapshot({daily: 'partial', staleSince: T0})]) {
    const {tree, unmount} = page({view});
    const visit = node => {
      if (typeof node === 'string') rendered.push(node);
      else if (node && typeof node === 'object') {
        for (const name of ['aria-label', 'title', 'data-label']) if (typeof node.props?.[name] === 'string') rendered.push(node.props[name]);
        (node.children || []).forEach(visit);
      }
    };
    visit(tree);
    unmount();
  }
  const prose = [...rendered, ...NETWORK_TEXT].join('\n');
  assert.doesNotMatch(prose, /telemetry/i);
  assert.doesNotMatch(prose, /≈/);
  assert.doesNotMatch(prose, /\bslot interval\b/i);
  // A word in capitals is a unit or a code (XRS, USD), never a label.
  const shouting = [...prose.matchAll(/\b[A-Z]{2,}\b/g)].map(match => match[0]).filter(word => !['XRS', 'USD', 'UTC', 'PM', 'AM'].includes(word));
  assert.deepEqual(shouting, []);
  const source = readFileSync(new URL('../src/network-views.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|dangerouslySetInnerHTML/);
  const css = readFileSync(new URL('../src/styles/81-network.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|text-transform:uppercase/i, 'colors are tokens; labels are never set in capitals');
  for (const corner of [...css.matchAll(/border(?:-[a-z]+){0,2}-radius:([^;}]+)/g)].map(match => match[1]))
    assert.match(corner, /^(?:0|4px|var\(--x-radius(?:-small|-card)?,(?:4|6|10)px\)|calc\(var\(--x-radius,6px\) - 1px\))$/, 'corner ' + corner);
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)/);
  assert.match(css, /@media print\{\s*\.network-rangebar/);
});

test('without the money module the market cap is the feed\'s own dollar figure and the price is a dash', () => {
  const {tree, unmount} = page({kit: {useMoney: () => null}});
  assert.match(words(section(tree, 'Supply and value')), /XRS price—Not available right nowMarket cap\$2\.87M/);
  unmount();
});

test('the build publishes the page\'s modules without preloading them, and routes /stats through the page with the compiled view behind it', () => {
  const read = path => readFileSync(new URL('../dist/' + path, import.meta.url), 'utf8');
  const html = read('index.html');
  for (const name of ['network-views.mjs', 'telemetry.mjs', 'charts.mjs']) {
    assert.ok(read(name).length > 0, name + ' is published');
    assert.ok(!html.includes('href="/' + name + '"'), name + ' does not slow other pages');
  }
  const bundle = read('assets/explorer-ui.js');
  assert.ok(bundle.includes('path:"/stats",element:a.jsx(typeof XerisNetworkRoute==="function"?XerisNetworkRoute:lv,{Fallback:lv})'));
  assert.ok(bundle.includes('XerisNetworkRoute=typeof window.XerisExplorerNetwork==="function"?window.XerisExplorerNetwork(v,A,Qd)'));
});

test('when long waits are many, the sentence counts them and the line is left unmarked', () => {
  const view = snapshot();
  const list = view.blocks.list.map((block, index) => index && index % 2 ? {...block, seconds: 10.4} : block);
  const {tree, unmount} = page({view: {...view, blocks: {...view.blocks, list}}});
  const time = section(tree, 'Block time');
  assert.match(words(time), /56 waits were longer than 6 seconds\.Show table/);
  assert.equal(all(all(time, cls('chart-svg'))[0], cls('chart-marker')).length, 0);
  assert.doesNotMatch(words(all(time, cls('chart-legend'))[0]), /Much longer than usual/);
  unmount();
});

test('every English word the page shows is in its list for the translators', () => {
  const source = readFileSync(new URL('../src/network-views.mjs', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export function createNetworkViews'));
  const listed = new Set(NETWORK_TEXT);
  const shown = [...body.matchAll(/'([A-Z][^'\n]*[a-z.…])'/g)].map(match => match[1]).filter(word => !['USD', 'XRS'].includes(word));
  for (const word of shown) assert.ok(listed.has(word), word);
  assert.equal(listed.size, NETWORK_TEXT.length, 'no string is listed twice');
});

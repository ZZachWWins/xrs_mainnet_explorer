// The Network page (/stats): how the chain is running right now. Every number is read
// by one telemetry store (telemetry.mjs) that this page starts when it opens and stops
// when it closes, and every chart comes from the chart kit (charts.mjs). The page only
// arranges what the store already worked out, so it reads nothing on its own, and a
// part whose data is missing shows a dash or a short line of waiting text, never a
// guess and never an error.
//
// All visible text is static English. A sentence that carries a number is built from
// fixed words and a separate number element, so the page translator can translate the
// words and leave the number to the reader's locale.
import {createCharts, formatNumber, formatPercent, formatDuration} from './charts.mjs';
import {createTelemetry as liveTelemetry, RANGES} from './telemetry.mjs';
import {relativeAge, formatDateTime, formatUTC, isoTime} from './chain-time.mjs';
import {fallbackKit} from './experience.mjs';
import {compactUSD} from './network.mjs';

const RANGE_LABELS = Object.freeze({100: 'Last 100 blocks', 300: 'Last 300 blocks', 1000: 'Last 1,000 blocks'});
// A wait counts as unusually long at twice the usual (median) block time, and never under
// six seconds, so a calm chain with one slow block is not painted as a problem.
const LONG_WAIT_FACTOR = 2, LONG_WAIT_FLOOR_S = 6, MAX_MARKED = 30;
const XRS_DECIMALS = 9n;
const NARROW = '(max-width: 639px)';
const finite = value => typeof value === 'number' && Number.isFinite(value);
const attempt = (run, fallback = null) => { try { return run() ?? fallback; } catch { return fallback; } };

/** "4p89…nLoL": enough of an address to tell validators apart; the full one stays in the title. */
export function shortAddress(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '—';
  return text.length > 12 ? text.slice(0, 4) + '…' + text.slice(-4) : text;
}

/**
 * The locale for numbers and dates: the chosen language when it is not English,
 * otherwise the reader's own English (en-GB keeps its dates), else en-US. This is
 * the rule chain-time.mjs follows, so a date here reads like a date elsewhere.
 */
export function readerLocale(kit, navigator = globalThis.navigator) {
  const chosen = attempt(() => kit?.i18n?.language?.());
  const localeOf = attempt(() => kit?.i18n?.locale?.());
  const own = typeof navigator?.language === 'string' ? navigator.language : '';
  const pick = chosen && chosen !== 'en' && localeOf ? localeOf : own.startsWith('en') ? own : 'en-US';
  return typeof pick === 'string' && pick.length <= 35 ? pick : 'en-US';
}

/** Whole XRS from exact raw units (digits), with the reader's separators: "3,000". Null when unreadable. */
export function wholeXrs(raw, locale = 'en-US') {
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d{0,39})$/.test(raw)) return null;
  const whole = BigInt(raw) / 10n ** XRS_DECIMALS;
  try { return new Intl.NumberFormat(locale, {maximumFractionDigits: 0}).format(whole); } catch { return whole.toLocaleString('en-US'); }
}

/** "4.1 seconds" in words, for a sentence (the chart's own axis uses the short "4.1 sec"). */
export function secondsInWords(seconds, locale = 'en-US') {
  if (!finite(seconds) || seconds < 0) return '—';
  const [amount, unit] = seconds < 90 ? [seconds, 'second'] : [seconds / 60, 'minute'];
  try { return new Intl.NumberFormat(locale, {style: 'unit', unit, unitDisplay: 'long', maximumFractionDigits: amount < 10 ? 1 : 0}).format(amount); }
  catch { return formatDuration(seconds, {locale}); }
}

/** "212 ms". */
export function milliseconds(ms, locale = 'en-US') {
  if (!finite(ms) || ms < 0) return '—';
  try { return new Intl.NumberFormat(locale, {style: 'unit', unit: 'millisecond', unitDisplay: 'short', maximumFractionDigits: 0}).format(ms); }
  catch { return Math.round(ms) + ' ms'; }
}

/** Seconds above which a block's wait is marked as unusually long, or null before anything is measured. */
export function longWaitThreshold(blockTime) {
  const median = blockTime?.median;
  return finite(median) && median > 0 ? Math.max(LONG_WAIT_FLOOR_S, median * LONG_WAIT_FACTOR) : null;
}

/**
 * How fresh one part of the snapshot is: 'loading' (nothing yet), 'fresh', 'stale'
 * (numbers are those of `at`) or 'unavailable' (nothing read and the last read failed).
 */
export function freshness(feed) {
  if (!feed || typeof feed !== 'object') return {kind: 'loading', at: null};
  if (feed.status === 'unavailable') return {kind: 'unavailable', at: null};
  if (feed.status === 'loading' || !finite(feed.updatedAt)) return {kind: 'loading', at: null};
  return {kind: finite(feed.staleSince) ? 'stale' : 'fresh', at: feed.updatedAt};
}

/**
 * One lane per registered validator in the node's order, then any producer the node
 * does not list. A lane's position fixes its color everywhere on the page (lanes,
 * shares and the validators table), so the order never follows the counts. Before the
 * validator list arrives, producers are ordered by address, which is just as stable.
 */
export function validatorLanes(snapshot) {
  const registered = (snapshot?.validators?.list || []).map(row => row.address);
  const others = (snapshot?.validators?.otherProducers || []).map(row => row.address);
  const fromBlocks = (snapshot?.producers?.list || []).map(row => row.address);
  const ordered = registered.length ? [...registered, ...others] : [...fromBlocks].sort();
  const seen = new Set();
  return ordered.filter(address => typeof address === 'string' && !seen.has(address) && seen.add(address))
    .map((address, index) => ({id: address, label: shortAddress(address), series: index}));
}

/** The date of a "YYYY-MM-DD" day key, as a calendar date (no clock, no zone shift). */
export function dayLabel(date, locale = 'en-US', {long = false} = {}) {
  const match = typeof date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  if (!match) return '—';
  const at = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const options = long ? {weekday: 'long', month: 'long', day: 'numeric'} : {month: 'short', day: 'numeric'};
  try { return new Intl.DateTimeFormat(locale, {...options, timeZone: 'UTC'}).format(at); } catch { return date; }
}

/** Every English string this page can show, for the page translator's catalog. */
export const NETWORK_TEXT = Object.freeze([
  // Heading and figures
  'Network', 'How the Xeris network is running right now: how often new blocks arrive, who produces them and how busy the chain is.',
  'Updated', 'Last updated', 'Loading the latest blocks…', 'Waiting for the network to answer…', 'Loading the network page…', 'Loading…',
  'Not available right now', 'Network figures', 'Latest block', 'Block time', 'Transactions per second', 'Validators producing', 'Response time',
  'Transactions', 'Average over the last', 'In the last', 'blocks', 'Over the last minute', 'of', 'Average', 'in the last', 'Shortest', 'longest',
  'How long this browser took to read the newest blocks',
  // Range
  'Blocks shown', 'Last 100 blocks', 'Last 300 blocks', 'Last 1,000 blocks', 'Showing', 'blocks, from', 'to', 'Loading older blocks…', 'loaded so far.',
  // Block time
  'Blocks are arriving every', 'on average.', 'The longest wait was', 'wait was longer than', 'waits were longer than',
  'and is marked with a dot.', 'and are marked with a dot.', 'Block time for each block in this range', 'Seconds between blocks', 'Much longer than usual',
  'Since the previous block', 'Block', 'Produced by', 'Missed turns before it', 'Seconds between blocks, newest first', 'Time', 'Seconds since the previous block',
  // Blocks by validator
  'Blocks by validator', 'validators produced blocks in this range.', 'produced none.',
  'Each row is one validator and each mark is a block it produced. Select a mark to open its block.', 'Blocks produced by each validator, over time',
  'Share of the blocks in this range', 'block', 'Blocks in this range, newest first',
  // Transactions per day
  'Transactions per day', 'transaction in the last 14 days.', 'transactions in the last 14 days.', 'of these days may still have more to count.',
  'transaction does not have a time yet.', 'transactions do not have a time yet.', 'Transactions on each of the last 14 days', 'Transactions counted so far',
  'Transactions per day, newest first', 'Date', 'Counted', 'All counted', 'Still counting',
  // Validators, supply and value
  'Validators', 'Validators and their stake', 'Validator', 'Stake', 'Share of stake', 'Blocks in this range', 'All-time blocks', 'Producing',
  'No blocks in this range', 'Supply and value', 'Staking and wallets', 'XRS price', 'Market cap', 'Circulating supply', 'Total staked', 'Wallets',
  'Delayed: the last verified figure is shown.',
]);

/**
 * The Network page. `React`, `Link` and `useNavigate` are the bundle's own. `options`:
 * api (explorer API), history (Mainnet history client or null), blockTimes, kit (the
 * experience kit), network ('mainnet'|'testnet'), and for tests: createTelemetry,
 * charts (a createCharts result), now and matchMedia. Returns a route component that
 * takes `{Fallback}`; the page's own errors are caught by the loader (bootstrap.mjs).
 */
export function createNetworkViews(React, Link, useNavigate, {api, history = null, blockTimes = null, kit = null, network = 'mainnet',
  createTelemetry = liveTelemetry, charts = null, now = () => Date.now(), matchMedia = globalThis.matchMedia} = {}) {
  const h = React.createElement;
  const K = kit || fallbackKit();
  const mainnet = network === 'mainnet';
  const locale = () => readerLocale(K);
  const C = charts || createCharts(React, {t: (text, params) => K.t(text, params), locale});
  const clock = () => { try { const value = now(); return finite(value) ? value : Date.now(); } catch { return Date.now(); } };
  // A number in its own element: translators see only the words around it, and digits keep their width.
  const num = (text, props = {}) => h('span', {className: 'network-num', ...props}, text);
  const count = value => Number.isSafeInteger(value) ? formatNumber(value, {locale: locale()}) : null;
  const tagName = address => attempt(() => K.labels?.label?.(address)?.name, null);
  const blockLink = slot => Number.isSafeInteger(slot) ? h(Link, {to: '/block/' + slot, className: 'network-link', translate: 'no'}, formatNumber(slot, {locale: locale()})) : '—';

  // One ticking clock per "ago" label, so only that label repaints each second.
  function useNow(interval = 1000) {
    const [at, setAt] = React.useState(clock);
    React.useEffect(() => { const timer = setInterval(() => setAt(clock()), interval); return () => clearInterval(timer); }, [interval]);
    return at;
  }
  function Ago({at}) {
    const current = useNow();
    const exact = isoTime(at);
    return exact ? h('time', {dateTime: exact, title: formatUTC(at), className: 'network-num'}, relativeAge(at, current, locale())) : null;
  }
  // Phones get shorter charts and slimmer lanes; the drawing itself is always redrawn at its width.
  function useNarrow() {
    const query = attempt(() => typeof matchMedia === 'function' ? matchMedia(NARROW) : null);
    const [narrow, setNarrow] = React.useState(() => Boolean(query?.matches));
    React.useEffect(() => {
      if (!query?.addEventListener) return undefined;
      const update = () => setNarrow(Boolean(query.matches));
      query.addEventListener('change', update);
      return () => query.removeEventListener('change', update);
    }, []);
    return narrow;
  }

  // ---- 1. Heading ---------------------------------------------------------------
  function Freshness({feed}) {
    const state = freshness(feed);
    return h('p', {className: 'network-fresh' + (state.kind === 'stale' ? ' is-stale' : ''), role: 'status'},
      state.kind === 'fresh' ? [h('span', {key: 'w'}, 'Updated'), ' ', h(Ago, {key: 'a', at: state.at})]
      : state.kind === 'stale' ? [h('span', {key: 'w'}, 'Last updated'), ' ', h(Ago, {key: 'a', at: state.at})]
      : state.kind === 'unavailable' ? h('span', null, 'Waiting for the network to answer…')
      : h('span', null, 'Loading the latest blocks…'));
  }
  function Heading({snapshot}) {
    return h('header', {className: 'network-head'},
      h('div', {className: 'network-head-text'},
        h('h1', null, 'Network'),
        h('p', {className: 'network-lede'}, 'How the Xeris network is running right now: how often new blocks arrive, who produces them and how busy the chain is.')),
      h(Freshness, {feed: snapshot.blocks}));
  }

  // ---- 2. Figures ---------------------------------------------------------------
  // The overview's figure box (home-stat in 70-home.css), with one more row for a trend.
  // value null: a dash, never a zero. sub null: the line is kept, empty, so nothing moves when it fills.
  function Stat({label, value, text, sub = null, trend = null, loading = false, title}) {
    return h('div', {className: 'home-stat network-stat'},
      h('dt', {className: 'home-stat-label'}, label),
      h('dd', {className: 'home-stat-value', title: title || undefined},
        loading ? h('span', {className: 'home-skeleton'}, h('span', {className: 'home-sr'}, 'Loading…'))
        : value == null ? [h('span', {key: 'm', className: 'home-missing', 'aria-hidden': 'true'}, '—'), h('span', {key: 't', className: 'home-sr'}, 'Not available right now')]
        : h('span', {className: 'home-figure', style: {'--home-chars': Math.max(1, String(text ?? '').length || 1)}}, value)),
      h('dd', {className: 'home-stat-sub'}, loading ? null : sub),
      h('dd', {className: 'network-stat-trend'}, loading ? null : trend));
  }
  function Figures({snapshot}) {
    const {blocks, blockTime, validators, chain} = snapshot, lang = locale();
    const waiting = blocks.status === 'loading' && !blocks.latest;
    const windowSize = blocks.window > 0 ? count(blocks.window) : null;
    const latest = blocks.latest;
    const latestSlot = latest ? count(latest.slot) : count(chain.latestBlock);
    const average = finite(blockTime.average) ? formatDuration(blockTime.average, {locale: lang}) : null;
    const seconds = blocks.list.map(block => block.seconds).filter(finite);
    const spark = (values, low, high) => values.length > 1 ? h(C.Sparkline, {values, height: 32,
      label: h('span', null, 'Shortest', ' ', num(low), ', ', 'longest', ' ', num(high))}) : null;
    const rate = snapshot.transactionsPerSecond.lastMinute;
    const rateText = finite(rate) ? formatNumber(rate, {locale: lang, digits: 2}) : null;
    const reads = snapshot.browserReadTime.samples.map(sample => sample.ms);
    const readText = finite(snapshot.browserReadTime.lastMs) ? milliseconds(snapshot.browserReadTime.lastMs, lang) : null;
    const known = validators.registered > 0;
    const producing = known ? [num(count(validators.producing), {key: 'p'}), ' ', h('span', {key: 'o', className: 'network-of'}, 'of'), ' ', num(count(validators.registered), {key: 'r'})] : null;
    const total = count(chain.totalTransactions);
    const inWindow = windowSize ? [num(count(snapshot.transactionsInWindow), {key: 'n'}), ' ', h('span', {key: 'w'}, 'in the last'), ' ', num(windowSize, {key: 'b'}), ' ', h('span', {key: 'u'}, 'blocks')] : null;
    const lastBlocks = lead => windowSize ? [h('span', {key: 'l'}, lead), ' ', num(windowSize, {key: 'n'}), ' ', h('span', {key: 'u'}, 'blocks')] : null;
    return h('section', {className: 'home-panel home-figures network-figures', 'aria-label': 'Network figures'},
      h('dl', {className: 'home-stats network-stats'},
        h(Stat, {key: 'block', label: 'Latest block', value: latestSlot, text: latestSlot, loading: waiting && !latestSlot,
          sub: latest?.time ? h(Ago, {at: latest.time}) : null}),
        h(Stat, {key: 'time', label: 'Block time', value: average, text: average, loading: waiting,
          sub: lastBlocks('Average over the last'),
          trend: spark(seconds.slice(-120), formatDuration(blockTime.shortest, {locale: lang}), formatDuration(blockTime.longest, {locale: lang}))}),
        h(Stat, {key: 'rate', label: 'Transactions per second', value: rateText, text: rateText, loading: waiting, sub: rateText ? 'Over the last minute' : null}),
        h(Stat, {key: 'producing', label: 'Validators producing', value: producing, text: known ? `${validators.producing} of ${validators.registered}` : '',
          loading: validators.status === 'loading' && !known, sub: known ? lastBlocks('In the last') : null}),
        h(Stat, {key: 'read', label: 'Response time', value: readText, text: readText, loading: waiting, title: 'How long this browser took to read the newest blocks',
          sub: finite(snapshot.browserReadTime.averageMs) ? [h('span', {key: 'a'}, 'Average'), ' ', num(milliseconds(snapshot.browserReadTime.averageMs, lang), {key: 'n'})] : null,
          trend: spark(reads, milliseconds(Math.min(...reads), lang), milliseconds(Math.max(...reads), lang))}),
        h(Stat, {key: 'transactions', label: 'Transactions', value: total, text: total, loading: chain.status === 'loading' && !total, sub: inWindow})));
  }

  // ---- 3. Range -----------------------------------------------------------------
  function Ranges({snapshot, onRange}) {
    const {blocks, range} = snapshot, list = blocks.list;
    const first = list.find(block => finite(block.time))?.time, last = [...list].reverse().find(block => finite(block.time))?.time;
    const time = value => h('time', {dateTime: isoTime(value), className: 'network-num'}, attempt(() => new Intl.DateTimeFormat(locale(), {hour: 'numeric', minute: '2-digit'}).format(new Date(value)), '—'));
    return h('div', {className: 'network-rangebar'},
      h('div', {className: 'network-ranges', role: 'group', 'aria-label': 'Blocks shown'}, ...RANGES.map(value =>
        h('button', {key: value, type: 'button', className: 'network-range', 'aria-pressed': value === range,
          onClick: () => { if (value !== range) onRange(value); }}, RANGE_LABELS[value]))),
      h('p', {className: 'network-range-note', 'aria-live': 'polite'},
        blocks.loadingOlder ? [h('span', {key: 'l'}, 'Loading older blocks…'), ' ', num(count(blocks.window), {key: 'n'}), ' ', h('span', {key: 'o'}, 'of'), ' ',
          num(count(range), {key: 'r'}), ' ', h('span', {key: 's'}, 'loaded so far.')]
        : list.length && finite(first) && finite(last) ? [h('span', {key: 's'}, 'Showing'), ' ', num(count(blocks.window), {key: 'n'}), ' ', h('span', {key: 'b'}, 'blocks, from'), ' ',
          time(first), ' ', h('span', {key: 't'}, 'to'), ' ', time(last)] : null));
  }

  // The words a chart shows while it has nothing to draw.
  const waitingText = feed => freshness(feed).kind === 'unavailable' ? 'Waiting for the network to answer…' : 'Loading the latest blocks…';
  const domainOf = list => {
    const times = list.map(block => block.time).filter(finite);
    return times.length > 1 && times.at(-1) > times[0] ? [times[0], times.at(-1)] : null;
  };
  const producerRow = (address, series = null) => {
    // The plain "Validator" tag says nothing the label does not; a name the node reports is added.
    const name = tagName(address);
    return {value: shortAddress(address) + (name && name !== 'Validator' ? ' · ' + name : ''), label: 'Produced by', series};
  };

  // ---- 4. Block time ------------------------------------------------------------
  function BlockTime({snapshot, narrow, refreshing}) {
    const {blocks, blockTime} = snapshot, lang = locale();
    const threshold = longWaitThreshold(blockTime);
    const points = blocks.list.filter(block => finite(block.seconds) && finite(block.time))
      .map(block => ({x: block.time, y: block.seconds, emphasis: threshold !== null && block.seconds > threshold, block}));
    // A handful of marked waits stand out; hundreds would only cover the line, whose peaks already
    // show them. Past that many, the sentence says how many and the line carries them unmarked.
    const long = points.filter(point => point.emphasis).length, marked = long > 0 && long <= MAX_MARKED;
    if (!marked) for (const point of points) point.emphasis = false;
    const words = value => num(secondsInWords(value, lang));
    const summary = finite(blockTime.average) ? h('span', {className: 'network-summary'},
      h('span', null, 'Blocks are arriving every', ' ', words(blockTime.average), ' ', 'on average.'), ' ',
      finite(blockTime.longest) ? h('span', null, 'The longest wait was', ' ', words(blockTime.longest), '.') : null, ' ',
      long ? h('span', null, num(count(long)), ' ', long === 1 ? 'wait was longer than' : 'waits were longer than', ' ', words(threshold),
        marked ? [' ', long === 1 ? 'and is marked with a dot.' : 'and are marked with a dot.'] : '.') : null) : null;
    const table = {caption: 'Seconds between blocks, newest first', total: blocks.list.length,
      columns: [{key: 'slot', label: 'Block', format: row => blockLink(row.slot)},
        {key: 'time', label: 'Time', format: row => finite(row.time) ? formatDateTime(row.time) : '—'},
        {key: 'seconds', label: 'Seconds since the previous block', numeric: true, format: row => finite(row.seconds) ? formatDuration(row.seconds, {locale: lang}) : '—'},
        {key: 'proposer', label: 'Produced by', format: row => row.proposer ? h('span', {translate: 'no', title: row.proposer}, shortAddress(row.proposer)) : '—'},
        {key: 'txCount', label: 'Transactions', numeric: true, format: row => count(row.txCount) ?? '—'}],
      rows: [...blocks.list].reverse().map(block => ({...block, key: block.slot}))};
    return h(C.ChartFrame, {title: 'Block time', summary, table: blocks.list.length ? table : null, className: 'network-chart' + (refreshing ? ' is-refreshing' : '')},
      h(C.LineChart, {points, label: 'Block time for each block in this range', yAxis: 'seconds', average: blockTime.average, averageLabel: 'Average',
        height: narrow ? 190 : 240, xDomain: domainOf(blocks.list), emptyText: waitingText(blocks),
        formatValue: value => formatDuration(value, {locale: lang}),
        tooltip: point => {
          const block = point.block;
          return [{value: formatDuration(block.seconds, {locale: lang}), label: 'Since the previous block'},
            {value: formatNumber(block.slot, {locale: lang}), label: 'Block'}, producerRow(block.proposer),
            {value: count(block.txCount) ?? '—', label: 'Transactions'},
            ...(block.skipped > 0 ? [{value: count(block.skipped), label: 'Missed turns before it'}] : [])];
        }}),
      points.length ? h(C.Legend, {items: [{label: 'Seconds between blocks', series: 0, kind: 'line'},
        ...(marked ? [{label: 'Much longer than usual', series: 0, kind: 'dot'}] : [])]}) : null);
  }

  // ---- 5. Blocks by validator ---------------------------------------------------
  function Lanes({snapshot, narrow, refreshing, navigate}) {
    const {blocks, validators} = snapshot, lang = locale();
    const lanes = validatorLanes(snapshot), series = new Map(lanes.map(lane => [lane.id, lane.series]));
    const events = blocks.list.filter(block => finite(block.time) && series.has(block.proposer)).map(block => ({x: block.time, lane: block.proposer, block}));
    const counts = new Map();
    for (const block of blocks.list) if (block.proposer) counts.set(block.proposer, (counts.get(block.proposer) || 0) + 1);
    const idle = validators.list.filter(row => !row.producing);
    const summary = validators.registered > 0 && blocks.window > 0 ? h('span', {className: 'network-summary'},
      h('span', null, num(count(validators.producing)), ' ', 'of', ' ', num(count(validators.registered)), ' ', 'validators produced blocks in this range.'), ' ',
      idle.length === 1 ? h('span', null, h('code', {translate: 'no', title: idle[0].address}, shortAddress(idle[0].address)), ' ', 'produced none.') : null, ' ',
      h('span', null, 'Each row is one validator and each mark is a block it produced. Select a mark to open its block.')) : null;
    const open = event => {
      const slot = event?.block?.slot;
      if (!Number.isSafeInteger(slot)) return;
      if (typeof navigate === 'function') navigate('/block/' + slot); else globalThis.location?.assign?.('/block/' + slot);
    };
    const table = {caption: 'Blocks in this range, newest first', total: blocks.list.length,
      columns: [{key: 'slot', label: 'Block', format: row => blockLink(row.slot)},
        {key: 'time', label: 'Time', format: row => finite(row.time) ? formatDateTime(row.time) : '—'},
        {key: 'proposer', label: 'Produced by', format: row => row.proposer ? h('span', {translate: 'no', title: row.proposer}, shortAddress(row.proposer)) : '—'},
        {key: 'txCount', label: 'Transactions', numeric: true, format: row => count(row.txCount) ?? '—'}],
      rows: [...blocks.list].reverse().map(block => ({...block, key: block.slot}))};
    const shares = lanes.map(lane => ({key: lane.id, label: lane.label, value: counts.get(lane.id) || 0}));
    return h(C.ChartFrame, {title: 'Blocks by validator', summary, table: blocks.list.length ? table : null, className: 'network-chart' + (refreshing ? ' is-refreshing' : '')},
      h(C.LaneChart, {lanes, events, label: 'Blocks produced by each validator, over time', laneHeight: narrow ? 34 : 40, xDomain: domainOf(blocks.list),
        emptyText: waitingText(blocks), onActivate: open,
        tooltip: event => {
          const block = event.block;
          return [{value: formatNumber(block.slot, {locale: lang}), label: 'Block'}, producerRow(block.proposer, series.get(block.proposer)),
            {value: count(block.txCount) ?? '—', label: 'Transactions'},
            ...(finite(block.seconds) ? [{value: formatDuration(block.seconds, {locale: lang}), label: 'Since the previous block'}] : [])];
        }}),
      events.length ? h('div', {className: 'network-share'},
        h('h3', {className: 'network-share-title'}, 'Share of the blocks in this range'),
        h(C.ShareBar, {shares, label: 'Share of the blocks in this range',
          formatValue: value => formatNumber(value, {locale: lang}) + ' ' + K.t(value === 1 ? 'block' : 'blocks')})) : null);
  }

  // ---- 6. Transactions per day --------------------------------------------------
  function Daily({snapshot}) {
    const {daily} = snapshot, lang = locale();
    if (!mainnet || !['ready', 'partial'].includes(daily.status) || !daily.days.length) return null;
    const bars = daily.days.map(day => ({key: day.date, label: dayLabel(day.date, lang), value: day.count, day}));
    const summary = h('span', {className: 'network-summary'},
      h('span', null, num(count(daily.total)), ' ', daily.total === 1 ? 'transaction in the last 14 days.' : 'transactions in the last 14 days.'),
      daily.status === 'partial' && daily.incompleteDays > 0 ? [' ', h('span', {key: 'd'}, num(count(daily.incompleteDays)), ' ', 'of these days may still have more to count.')] : null,
      daily.status === 'partial' && daily.unknownTimes > 0 ? [' ', h('span', {key: 'u'}, num(count(daily.unknownTimes)), ' ',
        daily.unknownTimes === 1 ? 'transaction does not have a time yet.' : 'transactions do not have a time yet.')] : null);
    const table = {caption: 'Transactions per day, newest first',
      columns: [{key: 'date', label: 'Date', format: row => dayLabel(row.date, lang, {long: true})},
        {key: 'count', label: 'Transactions', numeric: true, format: row => count(row.count)},
        {key: 'complete', label: 'Counted', format: row => row.complete ? 'All counted' : 'Still counting'}],
      rows: [...daily.days].reverse().map(day => ({...day, key: day.date}))};
    return h(C.ChartFrame, {title: 'Transactions per day', summary, table, className: 'network-chart'},
      h(C.BarChart, {bars, label: 'Transactions on each of the last 14 days', yAxis: 'count', height: 200,
        formatValue: value => formatNumber(value, {locale: lang}),
        tooltip: bar => [{value: formatNumber(bar.value, {locale: lang}), label: bar.day.complete ? 'Transactions' : 'Transactions counted so far'},
          {value: dayLabel(bar.day.date, lang, {long: true})}]}));
  }

  // ---- 7. Validators ------------------------------------------------------------
  function Note({feed}) {
    const state = freshness(feed);
    return state.kind === 'stale' ? h('p', {className: 'network-note'}, h('span', null, 'Last updated'), ' ', h(Ago, {at: state.at})) : null;
  }
  function Validators({snapshot}) {
    const {validators} = snapshot, lang = locale();
    const lanes = validatorLanes(snapshot), series = new Map(lanes.map(lane => [lane.id, lane.series]));
    const head = (label, props = {}) => h('th', {scope: 'col', ...props}, label);
    const cell = (label, content, className = '') => h('td', {'data-label': label, className}, content);
    const rows = validators.list;
    return h('section', {className: 'network-box network-validators', 'aria-labelledby': 'network-validators-title'},
      h('div', {className: 'network-box-head'}, h('h2', {id: 'network-validators-title'}, 'Validators'), h(Note, {feed: validators})),
      !rows.length ? h('p', {className: 'network-waiting'}, freshness(validators).kind === 'unavailable' ? 'Waiting for the network to answer…' : 'Loading…')
      : h('div', {className: 'network-table-wrap'}, h('table', {className: 'network-table'},
        h('caption', {className: 'home-sr'}, 'Validators and their stake'),
        h('thead', null, h('tr', null, head('Validator'), head('Stake', {className: 'is-numeric'}), head('Share of stake', {className: 'is-numeric'}),
          head('Blocks in this range'), head(h(K.Term, {id: 'blocks-proposed'}, 'All-time blocks'), {className: 'is-numeric'}), head('Producing'))),
        h('tbody', null, ...rows.map(row => {
          const slot = series.get(row.address) ?? 0, stake = wholeXrs(row.stake, lang);
          return h('tr', {key: row.address},
            h('th', {scope: 'row', 'data-label': 'Validator'}, h('span', {className: 'network-validator'},
              h('span', {className: 'chart-key-box chart-s' + (slot % 4 + 1), 'aria-hidden': 'true'}),
              h(Link, {to: '/account/' + row.address, className: 'network-link network-address', title: row.address, translate: 'no'}, shortAddress(row.address)),
              h(K.NameTag, {address: row.address}))),
            cell('Stake', stake === null ? '—' : h('span', {className: 'network-money'},
              h('span', {className: 'network-num', translate: 'no'}, stake + ' XRS'),
              mainnet && row.stake ? h(K.Fiat, {raw: row.stake, compact: true, className: 'fiat-secondary'}) : null), 'is-numeric'),
            cell('Share of stake', finite(row.stakeShare) ? num(formatPercent(row.stakeShare, {locale: lang, digits: 1})) : '—', 'is-numeric'),
            cell('Blocks in this range', h('span', {className: 'network-meter-row'},
              h('span', {className: 'network-meter', 'aria-hidden': 'true'}, h('span', {className: 'network-meter-fill chart-s' + (slot % 4 + 1), style: {width: (Math.max(0, Math.min(1, row.windowShare)) * 100).toFixed(2) + '%'}})),
              num(count(row.windowBlocks)), h('span', {className: 'network-meter-share'}, num(formatPercent(row.windowShare, {locale: lang})))), 'is-wide'),
            cell('All-time blocks', count(row.blocksProposed) ? num(count(row.blocksProposed)) : '—', 'is-numeric'),
            cell('Producing', row.producing ? 'Producing' : 'No blocks in this range', row.producing ? 'is-producing' : 'is-idle'));
        })))));
  }

  // ---- 8. Supply and value ------------------------------------------------------
  function Supply({snapshot}) {
    const {chain} = snapshot, lang = locale();
    const money = K.useMoney();
    const loading = chain.status === 'loading';
    const late = chain.supplyStale === true;
    const figure = (key, label, value, {hint, title, sub} = {}) => h('div', {key, className: 'network-figure'},
      h('dt', null, hint ? h(K.Term, {id: hint}, label) : label),
      h('dd', {className: 'network-figure-value', title: title || undefined},
        loading ? h('span', {className: 'home-skeleton'}, h('span', {className: 'home-sr'}, 'Loading…'))
        : value == null ? [h('span', {key: 'm', className: 'home-missing', 'aria-hidden': 'true'}, '—'), h('span', {key: 't', className: 'home-sr'}, 'Not available right now')] : value),
      sub === undefined ? null : h('dd', {className: 'network-figure-sub'}, loading ? null : sub));
    const staked = wholeXrs(chain.totalStaked, lang);
    const stakedFigure = staked === null ? null : h('span', {translate: 'no'}, staked, ' ', h('span', {className: 'home-unit'}, 'XRS'));
    if (!mainnet) return h('section', {className: 'network-box network-supply', 'aria-labelledby': 'network-supply-title'},
      h('div', {className: 'network-box-head'}, h('h2', {id: 'network-supply-title'}, 'Staking and wallets'), h(Note, {feed: chain})),
      h('dl', {className: 'network-figures-grid is-two'},
        figure('staked', 'Total staked', stakedFigure, {hint: 'total-staked'}),
        figure('wallets', 'Wallets', count(chain.wallets) ? h('span', null, count(chain.wallets)) : null)));
    const unit = attempt(() => money?.unitPrice?.());
    const price = unit?.text ? h('span', {className: 'fiat', translate: 'no', 'data-currency': unit.code, title: unit.title || undefined}, unit.text) : null;
    let cap = null;
    if (chain.marketCapRaw) {
      const plain = attempt(() => compactUSD(chain.marketCapRaw, chain.marketCapDecimals), '—');
      const dollars = plain && plain !== '—' ? h('span', {className: 'fiat', translate: 'no', 'data-currency': 'USD'}, plain) : null;
      // Without the money module the feed's own dollar figure is shown; with it, the reader's currency.
      cap = money ? h(K.Fiat, {usdMicros: chain.marketCapRaw, decimals: chain.marketCapDecimals, compact: true, fallback: dollars ?? '—'}) : dollars;
    }
    const circulating = wholeXrs(chain.circulatingSupply, lang);
    return h('section', {className: 'network-box network-supply', 'aria-labelledby': 'network-supply-title'},
      h('div', {className: 'network-box-head'}, h('h2', {id: 'network-supply-title'}, 'Supply and value'), h(Note, {feed: chain})),
      h('dl', {className: 'network-figures-grid'},
        figure('price', 'XRS price', price),
        figure('cap', 'Market cap', cap, {hint: 'market-cap', title: late ? 'Delayed: the last verified figure is shown.' : undefined}),
        figure('circulating', 'Circulating supply', circulating === null ? null : h('span', {translate: 'no'}, circulating, ' ', h('span', {className: 'home-unit'}, 'XRS')),
          {hint: 'circulating-supply', title: late ? 'Delayed: the last verified figure is shown.' : undefined}),
        figure('staked', 'Total staked', stakedFigure, {hint: 'total-staked',
          sub: chain.totalStaked ? h(K.Fiat, {raw: chain.totalStaked, compact: true, className: 'fiat-secondary'}) : null})));
  }

  // ---- The page -----------------------------------------------------------------
  function NetworkPage() {
    const navigate = typeof useNavigate === 'function' ? useNavigate() : null;
    const store = React.useRef(null);
    if (store.current === null) store.current = createTelemetry({api, history: mainnet ? history : null, blockTimes});
    const [snapshot, setSnapshot] = React.useState(() => store.current.snapshot());
    const narrow = useNarrow();
    React.useEffect(() => {
      const telemetry = store.current;
      const unsubscribe = telemetry.subscribe(setSnapshot);
      telemetry.start();
      return () => { unsubscribe(); telemetry.stop(); };
    }, []);
    const onRange = value => { attempt(() => store.current.setRange(value)); };
    // A snapshot the store could not build carries only its range; the page then waits as if loading.
    const view = snapshot && snapshot.blocks ? snapshot : null;
    if (!view) return h('main', {className: 'network', 'aria-busy': 'true'},
      h('header', {className: 'network-head'}, h('div', {className: 'network-head-text'}, h('h1', null, 'Network'))),
      h('div', {className: 'view-loading', role: 'status'}, h('span', {className: 'loading-circle', 'aria-hidden': 'true'}), h('span', null, 'Loading the latest blocks…')));
    const refreshing = view.blocks.loadingOlder;
    return h('main', {className: 'network'},
      h(Heading, {snapshot: view}),
      h(Figures, {snapshot: view}),
      h(Ranges, {snapshot: view, onRange}),
      h(BlockTime, {snapshot: view, narrow, refreshing}),
      h(Lanes, {snapshot: view, narrow, refreshing, navigate}),
      h(Daily, {snapshot: view}),
      h(Validators, {snapshot: view}),
      h(Supply, {snapshot: view}));
  }

  function NetworkRoute() { return h(NetworkPage); }
  NetworkRoute.Page = NetworkPage;
  return NetworkRoute;
}

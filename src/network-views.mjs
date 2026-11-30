// The Network page (/stats): how the chain is running right now. Every number is read
// by one telemetry store (telemetry.mjs) that this page starts when it opens and stops
// when it closes, and every chart comes from the chart kit (charts.mjs). The page only
// arranges what the store already worked out, so it reads nothing on its own, and a
// part whose data is missing shows a dash or a short line of waiting text, never a
// guess and never an error.
//
// All visible text is English, and each sentence or label is one whole text: a sentence
// that carries a number has the number in it, written the reader's way (numbers.mjs), so
// the page translator finds it with one pattern. A figure that stands alone (a tile's
// value, a table cell, an amount) is its own element marked translate="no".
import {createCharts, formatNumber, formatPercent, formatDuration, seriesSlot, seriesClass} from './charts.mjs';
import {createTelemetry as liveTelemetry, RANGES} from './telemetry.mjs';
import {relativeAge, formatDateTime, formatUTC, isoTime} from './chain-time.mjs';
import {fallbackKit} from './experience.mjs';
import {compactUSD} from './network.mjs';
import {numberLocale, localCount, localText} from './numbers.mjs';
import {shortIdentifier} from './activity.mjs';

const RANGE_LABELS = Object.freeze({100: 'Last 100 blocks', 300: 'Last 300 blocks', 1000: 'Last 1,000 blocks'});
// A count since the first block says so and names the network it is counted on, as on the overview.
const NETWORK_LINE = Object.freeze({mainnet: 'On Xeris Mainnet Beta', testnet: 'On Xeris Testnet'});
// A wait counts as unusually long at twice the usual (median) block time, and never under
// six seconds, so a calm chain with one slow block is not painted as a problem.
const LONG_WAIT_FACTOR = 2, LONG_WAIT_FLOOR_S = 6, MAX_MARKED = 30;
const XRS_DECIMALS = 9n;
// The pool the XRS price is read from (the same one src/accounts.mjs requires of the supply feed).
const PRICE_POOL = 'xrs-xusdc-mainnet-v1';
const NARROW = '(max-width: 639px)';
const finite = value => typeof value === 'number' && Number.isFinite(value);
const attempt = (run, fallback = null) => { try { return run() ?? fallback; } catch { return fallback; } };

/** "4p897n…4vnLoL": an address shortened the one way the whole site shortens identifiers; the full one stays in the title. */
export function shortAddress(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? shortIdentifier(text) : '—';
}

/** Whole XRS from exact raw units (digits), with the reader's separators: "3,000". Null when unreadable. */
export function wholeXrs(raw, locale = numberLocale()) {
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d{0,39})$/.test(raw)) return null;
  return localCount(BigInt(raw) / 10n ** XRS_DECIMALS, locale);
}

/** "4.1 seconds" in words, for a sentence (the chart's own axis uses the short "4.1 sec"). */
export function secondsInWords(seconds, locale = numberLocale()) {
  if (!finite(seconds) || seconds < 0) return '—';
  const [amount, unit] = seconds < 90 ? [seconds, 'second'] : [seconds / 60, 'minute'];
  try { return new Intl.NumberFormat(locale, {style: 'unit', unit, unitDisplay: 'long', maximumFractionDigits: amount < 10 ? 1 : 0}).format(amount); }
  catch { return formatDuration(seconds, {locale}); }
}

/** "212 ms". */
export function milliseconds(ms, locale = numberLocale()) {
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
 * `series` is that position; the chart kit's seriesSlot turns it into a color.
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
export function dayLabel(date, locale = numberLocale(), {long = false} = {}) {
  const match = typeof date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  if (!match) return '—';
  const at = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const options = long ? {weekday: 'long', month: 'long', day: 'numeric'} : {month: 'short', day: 'numeric'};
  try { return new Intl.DateTimeFormat(locale, {...options, timeZone: 'UTC'}).format(at); } catch { return date; }
}


/**
 * Every fixed English string this page can show, for the page translator's catalog. The
 * sentences with a number, a time or a name in them are not here: each is one text that a
 * pattern answers ("Showing 100 blocks, from 4:54 PM to 5:00 PM").
 */
export const NETWORK_TEXT = Object.freeze([
  // Heading and figures
  'Network', 'How the Xeris network is running right now: how often new blocks arrive, who produces them and how busy the chain is.',
  'Loading the latest blocks…', 'Waiting for the network to answer…', 'Loading the network page…', 'Loading…',
  'Network figures are up to date.', 'Updates are taking longer than usual.', 'Older blocks are loaded.',
  'Not available right now', 'Network figures', 'Latest block', 'Block time', 'Transactions per second', 'Validators producing', 'Response time',
  'Lifetime transactions', 'On Xeris Mainnet Beta', 'On Xeris Testnet', 'Transactions', 'Over the last minute', 'In the last block',
  'Transactions today', 'So far today', 'Status',
  'Average time to read the newest blocks',
  // Range
  'Blocks shown', 'Last 100 blocks', 'Last 300 blocks', 'Last 1,000 blocks', 'Loading older blocks…',
  // Block time
  'Block time for each block in this range', 'Seconds between blocks', 'Average', 'Much longer than usual',
  'Since the previous block', 'Block', 'Produced by', 'Missed turns before it', 'Seconds between blocks, newest first', 'Time', 'Seconds since the previous block',
  // Blocks by validator
  'Blocks by validator', '1 of 1 validator produced blocks in this range.', '0 of 1 validator produced blocks in this range.',
  'Each row is one validator and each mark is a block it produced. Select a mark to open its block.', 'Blocks produced by each validator, over time',
  'Share of the blocks in this range', '1 block', 'Blocks in this range, newest first',
  // Transactions per day
  'Transactions per day', '1 transaction in the last 14 days.', '1 of these days may still have more to count.',
  '1 transaction does not have a time yet.', 'Transactions on each of the last 14 days', 'Transactions counted so far',
  'Transactions per day, newest first', 'Date', 'Counted', 'All counted', 'Still counting',
  // Validators, supply and value
  'Validators', 'Validators and their stake', 'Validator', 'Staked', 'Share of stake', 'Blocks in this range', 'Lifetime blocks', 'Producing',
  'No blocks in this range', 'Supply and value', 'Staking and wallets', 'XRS price', 'Price over time', 'Market cap', 'Circulating supply', 'Total staked', 'Wallets',
  'Delayed: the last verified figure is shown.',
]);

/**
 * The Network page. `React`, `Link` and `useNavigate` are the bundle's own. `options`:
 * api (explorer API), history (Mainnet history client or null), blockTimes, kit (the
 * experience kit), network ('mainnet'|'testnet'), storage (localStorage or null, where the
 * count of each finished day is kept), and for tests: createTelemetry, charts (a
 * createCharts result), now and matchMedia. Returns a route component that takes
 * `{Fallback}`; the page's own errors are caught by the loader (bootstrap.mjs).
 */
export function createNetworkViews(React, Link, useNavigate, {api, history = null, blockTimes = null, kit = null, network = 'mainnet', storage = null,
  createTelemetry = liveTelemetry, charts = null, now = () => Date.now(), matchMedia = globalThis.matchMedia} = {}) {
  const h = React.createElement;
  const K = kit || fallbackKit();
  const mainnet = network === 'mainnet';
  // One locale for every number, date and age on the page: the one the rest of the explorer writes in.
  const locale = numberLocale;
  const C = charts || createCharts(React, {t: (text, params) => K.t(text, params), locale});
  const clock = () => { try { const value = now(); return finite(value) ? value : Date.now(); } catch { return Date.now(); } };
  // A figure that stands alone, in its own element: the translator leaves it as written, and digits keep their width.
  const num = (text, props = {}) => h('span', {className: 'network-num', translate: 'no', ...props}, text);
  // A whole number written the reader's way, for a figure or inside a sentence. Null when there is none.
  const count = value => Number.isSafeInteger(value) ? localCount(value, locale()) : null;
  // A validator the names directory also names reads "Validator · <name>": the row keeps only the name.
  const tagName = address => attempt(() => { const tag = K.labels?.label?.(address); return tag?.directory?.name ?? tag?.name; }, null);
  const blockLink = slot => Number.isSafeInteger(slot) ? h(Link, {to: '/block/' + slot, className: 'network-link', translate: 'no'}, count(slot)) : '—';
  const clockTime = value => attempt(() => new Intl.DateTimeFormat(locale(), {hour: 'numeric', minute: '2-digit'}).format(new Date(value)), '—');

  // One ticking clock per "ago" label, so only that label repaints each second.
  function useNow(interval = 1000) {
    const [at, setAt] = React.useState(clock);
    React.useEffect(() => { const timer = setInterval(() => setAt(clock()), interval); return () => clearInterval(timer); }, [interval]);
    return at;
  }
  // An age on its own ("12 secs ago") is a figure. With `sentence` it is one text with its words
  // ("Updated 12 secs ago"), which a pattern translates around the age the platform wrote.
  function Ago({at, sentence = null}) {
    const current = useNow();
    const exact = isoTime(at);
    if (!exact) return null;
    const age = relativeAge(at, current, locale());
    if (sentence === 'updated') return h('time', {dateTime: exact, title: formatUTC(at), className: 'network-num'}, `Updated ${age}`);
    if (sentence === 'last') return h('time', {dateTime: exact, title: formatUTC(at), className: 'network-num'}, `Last updated ${age}`);
    return h('time', {dateTime: exact, title: formatUTC(at), className: 'network-num', translate: 'no'}, age);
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
  // The line a reader sees. Its age changes every second, so it is not a live region.
  function Freshness({feed}) {
    const state = freshness(feed);
    return h('p', {className: 'network-fresh' + (state.kind === 'stale' ? ' is-stale' : '')},
      state.kind === 'fresh' ? h(Ago, {at: state.at, sentence: 'updated'})
      : state.kind === 'stale' ? h(Ago, {at: state.at, sentence: 'last'})
      : state.kind === 'unavailable' ? 'Waiting for the network to answer…' : 'Loading the latest blocks…');
  }
  // What a screen reader is told, and only when it changes: whether the figures are current, and
  // when the older blocks of a longer range have arrived. Each is its own region with fixed words.
  function Announcer({snapshot}) {
    const kind = freshness(snapshot.blocks).kind;
    const older = React.useRef('');
    if (snapshot.blocks.loadingOlder) older.current = 'loading'; else if (older.current === 'loading') older.current = 'loaded';
    return h('div', {className: 'home-sr'},
      h('p', {role: 'status'}, kind === 'fresh' ? 'Network figures are up to date.' : kind === 'stale' ? 'Updates are taking longer than usual.'
        : kind === 'unavailable' ? 'Waiting for the network to answer…' : 'Loading the latest blocks…'),
      h('p', {role: 'status'}, older.current === 'loading' ? 'Loading older blocks…' : older.current === 'loaded' ? 'Older blocks are loaded.' : null));
  }
  function Heading({snapshot}) {
    return h('header', {className: 'network-head'},
      h('div', {className: 'network-head-text'},
        h('h1', null, 'Network'),
        h('p', {className: 'network-lede'}, 'How the Xeris network is running right now: how often new blocks arrive, who produces them and how busy the chain is.')),
      h(Freshness, {feed: snapshot.blocks}),
      h(Announcer, {snapshot}));
  }

  // ---- 2. Figures ---------------------------------------------------------------
  // The overview's figure box (home-stat in 70-home.css), with one more row for a trend or a detail.
  // value null: a dash, never a zero. sub null: the line is kept, empty, so nothing moves when it fills.
  // `figure: false` is for a value that has a word in it ("2 of 3"), which is translated like any text.
  function Stat({label, hint = null, value, text, sub = null, trend = null, loading = false, figure = true}) {
    return h('div', {className: 'home-stat network-stat'},
      // The "?" beside a label opens the plain explanation of that figure.
      h('dt', {className: 'home-stat-label' + (hint ? ' has-hint' : '')}, hint ? h(K.Term, {id: hint}, label) : label),
      h('dd', {className: 'home-stat-value'},
        loading ? h('span', {className: 'home-skeleton'}, h('span', {className: 'home-sr'}, 'Loading…'))
        : value == null ? [h('span', {key: 'm', className: 'home-missing', 'aria-hidden': 'true'}, '—'), h('span', {key: 't', className: 'home-sr'}, 'Not available right now')]
        : h('span', {className: 'home-figure', style: {'--home-chars': Math.max(1, String(text ?? '').length || 1)}, ...(figure ? {translate: 'no'} : {})}, value)),
      h('dd', {className: 'home-stat-sub'}, loading ? null : sub),
      h('dd', {className: 'network-stat-trend'}, loading ? null : trend));
  }
  function Figures({snapshot}) {
    const {blocks, blockTime, validators, chain} = snapshot, lang = locale();
    const waiting = blocks.status === 'loading' && !blocks.latest;
    const held = blocks.window;
    const latest = blocks.latest;
    const latestSlot = latest ? count(latest.slot) : count(chain.latestBlock);
    const average = finite(blockTime.average) ? formatDuration(blockTime.average, {locale: lang}) : null;
    const seconds = blocks.list.map(block => block.seconds).filter(finite);
    // The words beside a trend line describe exactly the values it draws.
    const spark = (values, write) => values.length > 1 ? h(C.Sparkline, {values, height: 32, label: `Shortest ${write(Math.min(...values))}, longest ${write(Math.max(...values))}`}) : null;
    const rate = snapshot.transactionsPerSecond.lastMinute;
    // Today's count, once the daily figures are in: the day that is still going.
    const ongoing = ['ready', 'partial'].includes(snapshot.daily?.status) ? snapshot.daily.days.find(day => day.ongoing) : null;
    const today = ongoing && Number.isSafeInteger(ongoing.count) ? ongoing.count : null;
    const rateText = finite(rate) ? formatNumber(rate, {locale: lang, digits: 2}) : null;
    const reads = snapshot.browserReadTime.samples.map(sample => sample.ms);
    // The figure is the average of the recent reads, the same kind of figure as the block time beside it.
    const readText = finite(snapshot.browserReadTime.averageMs) ? milliseconds(snapshot.browserReadTime.averageMs, lang) : null;
    const known = validators.registered > 0;
    const producing = known ? `${count(validators.producing)} of ${count(validators.registered)}` : null;
    const total = count(chain.totalTransactions);
    const inRange = snapshot.transactionsInWindow;
    return h('section', {className: 'home-panel home-figures network-figures', 'aria-label': 'Network figures'},
      h('dl', {className: 'home-stats network-stats'},
        h(Stat, {key: 'block', label: 'Latest block', value: latestSlot, text: latestSlot, loading: waiting && !latestSlot,
          sub: latest?.time ? h(Ago, {at: latest.time}) : null}),
        h(Stat, {key: 'time', label: 'Block time', hint: 'block-time', value: average, text: average, loading: waiting,
          sub: average && held > 1 ? `Average over the last ${count(held)} blocks` : null,
          trend: spark(seconds.slice(-120), value => formatDuration(value, {locale: lang}))}),
        // A quiet chain rounds to nothing per second, which reads as a network that has stopped. Then the tile
        // counts today's transactions instead, a figure that is alive at any pace.
        today !== null && !(rate >= 0.005)
          ? h(Stat, {key: 'today', label: 'Transactions today', value: count(today), text: count(today), loading: false, sub: 'So far today'})
          : h(Stat, {key: 'rate', label: 'Transactions per second', hint: 'transactions-per-second', value: rateText, text: rateText, loading: waiting,
            sub: rateText ? 'Over the last minute' : null}),
        h(Stat, {key: 'producing', label: 'Validators producing', hint: 'validators-producing', value: producing, text: producing, figure: false,
          loading: validators.status === 'loading' && !known,
          sub: !known || held < 1 ? null : held === 1 ? 'In the last block' : `In the last ${count(held)} blocks`}),
        // What the figure measures is said in words under it, not left to a hover.
        h(Stat, {key: 'read', label: 'Response time', hint: 'response-time', value: readText, text: readText, loading: waiting,
          sub: readText ? 'Average time to read the newest blocks' : null,
          trend: spark(reads, value => milliseconds(value, lang))}),
        // A count since the first block: it says so, names its network, and keeps the recent part on its own line.
        h(Stat, {key: 'transactions', label: 'Lifetime transactions', hint: 'lifetime-transactions', value: total, text: total, loading: chain.status === 'loading' && !total,
          sub: total ? NETWORK_LINE[network] ?? null : null,
          trend: held < 1 ? null : h('span', {className: 'network-stat-detail'}, held === 1 ? `${count(inRange)} in the last block` : `${count(inRange)} in the last ${count(held)} blocks`)})));
  }

  // The first and last block time of a list, whatever order the times came in.
  const timeSpan = list => {
    let low = Infinity, high = -Infinity;
    // A block whose time is out of line with the others is left out, so it cannot stretch the axis.
    for (const block of list) if (finite(block.time) && block.placed !== false) { if (block.time < low) low = block.time; if (block.time > high) high = block.time; }
    return high > low ? [low, high] : null;
  };

  // ---- 3. Range -----------------------------------------------------------------
  function Ranges({snapshot, onRange}) {
    const {blocks, range} = snapshot, span = timeSpan(blocks.list);
    return h('div', {className: 'network-rangebar'},
      h('div', {className: 'network-ranges', role: 'group', 'aria-label': 'Blocks shown'}, ...RANGES.map(value =>
        h('button', {key: value, type: 'button', className: 'network-range', 'aria-pressed': value === range,
          onClick: () => { if (value !== range) onRange(value); }}, RANGE_LABELS[value]))),
      // It changes with every page of older blocks, so it is not a live region (see Announcer).
      h('p', {className: 'network-range-note'},
        blocks.loadingOlder ? `Loading older blocks… ${count(blocks.window)} of ${count(range)} loaded so far.`
        : span && blocks.window > 1 ? `Showing ${count(blocks.window)} blocks, from ${clockTime(span[0])} to ${clockTime(span[1])}` : null));
  }

  // The words a chart shows while it has nothing to draw.
  const waitingText = feed => freshness(feed).kind === 'unavailable' ? 'Waiting for the network to answer…' : 'Loading the latest blocks…';
  const producerRow = (address, index = null, lanes = 0) => {
    // The plain "Validator" tag says nothing the label does not; a name the node reports is added.
    const name = tagName(address), slot = index === null ? null : seriesSlot(index, lanes);
    return {value: shortAddress(address) + (name && name !== 'Validator' ? ' · ' + name : ''), label: 'Produced by', series: slot, muted: index !== null && slot === null};
  };
  const dateTime = value => finite(value) ? num(formatDateTime(value)) : '—';
  const address = value => value ? h('span', {translate: 'no', title: value}, shortAddress(value)) : '—';

  // ---- 4. Block time ------------------------------------------------------------
  function BlockTime({snapshot, narrow, refreshing}) {
    const {blocks, blockTime} = snapshot, lang = locale();
    const threshold = longWaitThreshold(blockTime);
    const points = blocks.list.filter(block => finite(block.seconds) && finite(block.time))
      .map(block => ({key: block.slot, x: block.time, y: block.seconds, emphasis: threshold !== null && block.seconds > threshold, block}));
    // A handful of marked waits stand out; hundreds would only cover the line, whose peaks already
    // show them. Past that many, the sentence says how many and the line carries them unmarked.
    const long = points.filter(point => point.emphasis).length, marked = long > 0 && long <= MAX_MARKED;
    if (!marked) for (const point of points) point.emphasis = false;
    const words = value => secondsInWords(value, lang);
    const summary = finite(blockTime.average) ? h('span', {className: 'network-summary'},
      h('span', null, `Blocks are arriving every ${words(blockTime.average)} on average.`), ' ',
      finite(blockTime.longest) ? h('span', null, `The longest wait was ${words(blockTime.longest)}.`) : null, ' ',
      !long ? null : h('span', null, !marked ? `${count(long)} waits were longer than ${words(threshold)}.`
        : long === 1 ? `1 wait was longer than ${words(threshold)} and is marked on the line.`
        : `${count(long)} waits were longer than ${words(threshold)} and are marked on the line.`)) : null;
    const table = {caption: 'Seconds between blocks, newest first', total: blocks.list.length,
      columns: [{key: 'slot', label: 'Block', format: row => blockLink(row.slot)},
        {key: 'time', label: 'Time', format: row => dateTime(row.time)},
        {key: 'seconds', label: 'Seconds since the previous block', numeric: true, format: row => finite(row.seconds) ? num(formatDuration(row.seconds, {locale: lang})) : '—'},
        {key: 'proposer', label: 'Produced by', format: row => address(row.proposer)},
        {key: 'txCount', label: 'Transactions', numeric: true, format: row => count(row.txCount) ? num(count(row.txCount)) : '—'}],
      rows: [...blocks.list].reverse().map(block => ({...block, key: block.slot}))};
    return h(C.ChartFrame, {title: 'Block time', summary, table: blocks.list.length ? table : null, className: 'network-chart' + (refreshing ? ' is-refreshing' : '')},
      h(C.LineChart, {points, label: 'Block time for each block in this range', yAxis: 'seconds', average: blockTime.average,
        height: narrow ? 190 : 240, xDomain: timeSpan(blocks.list), emptyText: waitingText(blocks),
        formatValue: value => formatDuration(value, {locale: lang}),
        tooltip: point => {
          const block = point.block;
          return [{value: formatDuration(block.seconds, {locale: lang}), label: 'Since the previous block'},
            {value: count(block.slot), label: 'Block'}, producerRow(block.proposer),
            {value: count(block.txCount) ?? '—', label: 'Transactions'},
            ...(block.skipped > 0 ? [{value: count(block.skipped), label: 'Missed turns before it'}] : [])];
        }}),
      points.length ? h(C.Legend, {items: [{label: 'Seconds between blocks', series: 0, kind: 'line'},
        // The average is named here with its value, not written across the newest part of the line.
        ...(finite(blockTime.average) ? [{label: 'Average', value: formatDuration(blockTime.average, {locale: lang}), kind: 'ref'}] : []),
        ...(marked ? [{label: 'Much longer than usual', series: 0, kind: 'mark'}] : [])]}) : null);
  }

  // ---- 5. Blocks by validator ---------------------------------------------------
  function Lanes({snapshot, narrow, refreshing, navigate}) {
    const {blocks, validators} = snapshot, lang = locale();
    const lanes = validatorLanes(snapshot), series = new Map(lanes.map(lane => [lane.id, lane.series]));
    const events = blocks.list.filter(block => finite(block.time) && block.placed !== false && series.has(block.proposer)).map(block => ({key: block.slot, x: block.time, lane: block.proposer, block}));
    const counts = new Map();
    for (const block of blocks.list) if (block.proposer) counts.set(block.proposer, (counts.get(block.proposer) || 0) + 1);
    const idle = validators.list.filter(row => !row.producing);
    const summary = validators.registered > 0 && blocks.window > 0 ? h('span', {className: 'network-summary'},
      h('span', null, validators.registered !== 1 ? `${count(validators.producing)} of ${count(validators.registered)} validators produced blocks in this range.`
        : validators.producing === 1 ? '1 of 1 validator produced blocks in this range.' : '0 of 1 validator produced blocks in this range.'), ' ',
      idle.length === 1 ? h('span', {title: idle[0].address}, `${shortAddress(idle[0].address)} produced none.`) : null, ' ',
      h('span', null, 'Each row is one validator and each mark is a block it produced. Select a mark to open its block.')) : null;
    const open = event => {
      const slot = event?.block?.slot;
      if (!Number.isSafeInteger(slot)) return;
      if (typeof navigate === 'function') navigate('/block/' + slot); else globalThis.location?.assign?.('/block/' + slot);
    };
    const table = {caption: 'Blocks in this range, newest first', total: blocks.list.length,
      columns: [{key: 'slot', label: 'Block', format: row => blockLink(row.slot)},
        {key: 'time', label: 'Time', format: row => dateTime(row.time)},
        {key: 'proposer', label: 'Produced by', format: row => address(row.proposer)},
        {key: 'txCount', label: 'Transactions', numeric: true, format: row => count(row.txCount) ? num(count(row.txCount)) : '—'}],
      rows: [...blocks.list].reverse().map(block => ({...block, key: block.slot}))};
    const shares = lanes.map(lane => ({key: lane.id, label: lane.label, value: counts.get(lane.id) || 0}));
    return h(C.ChartFrame, {title: 'Blocks by validator', summary, table: blocks.list.length ? table : null, className: 'network-chart' + (refreshing ? ' is-refreshing' : '')},
      h(C.LaneChart, {lanes, events, label: 'Blocks produced by each validator, over time', laneHeight: narrow ? 34 : 40, xDomain: timeSpan(blocks.list),
        emptyText: waitingText(blocks), onActivate: open,
        tooltip: event => {
          const block = event.block;
          return [{value: count(block.slot), label: 'Block'}, producerRow(block.proposer, series.get(block.proposer), lanes.length),
            {value: count(block.txCount) ?? '—', label: 'Transactions'},
            ...(finite(block.seconds) ? [{value: formatDuration(block.seconds, {locale: lang}), label: 'Since the previous block'}] : [])];
        }}),
      events.length ? h('div', {className: 'network-share'},
        h('h3', {className: 'network-share-title'}, 'Share of the blocks in this range'),
        h(C.ShareBar, {shares, label: 'Share of the blocks in this range', formatValue: value => value === 1 ? '1 block' : `${count(value)} blocks`})) : null);
  }

  // ---- 6. Transactions per day --------------------------------------------------
  function Daily({snapshot}) {
    const {daily} = snapshot, lang = locale();
    if (!mainnet || !['ready', 'partial'].includes(daily.status) || !daily.days.length) return null;
    const bars = daily.days.map(day => ({key: day.date, label: dayLabel(day.date, lang), value: day.count, day}));
    // Today is still being counted even when nothing is missing; a past day is only when something may be.
    const final = day => day.complete && !day.ongoing;
    const summary = h('span', {className: 'network-summary'},
      h('span', null, daily.total === 1 ? '1 transaction in the last 14 days.' : `${count(daily.total)} transactions in the last 14 days.`),
      daily.status === 'partial' && daily.incompleteDays > 0 ? [' ', h('span', {key: 'd'},
        daily.incompleteDays === 1 ? '1 of these days may still have more to count.' : `${count(daily.incompleteDays)} of these days may still have more to count.`)] : null,
      daily.status === 'partial' && daily.unknownTimes > 0 ? [' ', h('span', {key: 'u'},
        daily.unknownTimes === 1 ? '1 transaction does not have a time yet.' : `${count(daily.unknownTimes)} transactions do not have a time yet.`)] : null);
    const table = {caption: 'Transactions per day, newest first',
      columns: [{key: 'date', label: 'Date', format: row => num(dayLabel(row.date, lang, {long: true}))},
        {key: 'count', label: 'Transactions', numeric: true, format: row => num(count(row.count))},
        {key: 'complete', label: 'Counted', format: row => final(row) ? 'All counted' : 'Still counting'}],
      rows: [...daily.days].reverse().map(day => ({...day, key: day.date}))};
    return h(C.ChartFrame, {title: 'Transactions per day', summary, table, className: 'network-chart'},
      h(C.BarChart, {bars, label: 'Transactions on each of the last 14 days', yAxis: 'count', height: 200,
        formatValue: value => count(value) ?? formatNumber(value, {locale: lang}),
        tooltip: bar => [{value: count(bar.value), label: final(bar.day) ? 'Transactions' : 'Transactions counted so far'},
          {value: dayLabel(bar.day.date, lang, {long: true})}]}));
  }

  // ---- 7. Validators ------------------------------------------------------------
  function Note({feed}) {
    const state = freshness(feed);
    return state.kind === 'stale' ? h('p', {className: 'network-note'}, h(Ago, {at: state.at, sentence: 'last'})) : null;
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
        h('thead', null, h('tr', null, head('Validator'), head('Staked', {className: 'is-numeric'}), head(h(K.Term, {id: 'stake-share'}, 'Share of stake'), {className: 'is-numeric'}),
          head('Blocks in this range'), head(h(K.Term, {id: 'blocks-proposed'}, 'Lifetime blocks'), {className: 'is-numeric'}), head('Status'))),
        h('tbody', null, ...rows.map(row => {
          // The same color as the validator's lane and share; past the fourth color, the muted key and its name.
          const color = seriesClass(series.get(row.address) ?? 0, lanes.length), stake = wholeXrs(row.stake, lang);
          return h('tr', {key: row.address},
            h('th', {scope: 'row', 'data-label': 'Validator'}, h('span', {className: 'network-validator'},
              h('span', {className: 'chart-key-box ' + color, 'aria-hidden': 'true'}),
              h(Link, {to: '/validator/' + row.address, className: 'network-link network-address', title: row.address, translate: 'no'}, shortAddress(row.address)),
              // In a table of validators the plain "Validator" tag says nothing; a name the owner gave is shown.
              (tagName(row.address) || 'Validator') !== 'Validator' ? h(K.NameTag, {address: row.address}) : null)),
            cell('Staked', stake === null ? '—' : h('span', {className: 'network-money'},
              num(stake + ' XRS'),
              mainnet && row.stake ? h(K.Fiat, {raw: row.stake, compact: true, className: 'fiat-secondary'}) : null), 'is-numeric'),
            cell('Share of stake', finite(row.stakeShare) ? num(formatPercent(row.stakeShare, {locale: lang, digits: 1})) : '—', 'is-numeric'),
            cell('Blocks in this range', h('span', {className: 'network-meter-row'},
              h('span', {className: 'network-meter', 'aria-hidden': 'true'}, h('span', {className: 'network-meter-fill ' + color, style: {width: (Math.max(0, Math.min(1, row.windowShare)) * 100).toFixed(2) + '%'}})),
              num(count(row.windowBlocks)), h('span', {className: 'network-meter-share'}, num(formatPercent(row.windowShare, {locale: lang})))), 'is-wide'),
            cell('Lifetime blocks', count(row.blocksProposed) ? num(count(row.blocksProposed)) : '—', 'is-numeric'),
            cell('Status', row.producing ? 'Producing' : 'No blocks in this range', row.producing ? 'is-producing' : 'is-idle'));
        })))));
  }

  // ---- 8. Supply and value ------------------------------------------------------
  function Supply({snapshot}) {
    const {chain} = snapshot, lang = locale();
    const money = K.useMoney();
    const loading = chain.status === 'loading';
    const late = chain.supplyStale === true;
    const figure = (key, label, value, {hint, sub} = {}) => h('div', {key, className: 'network-figure'},
      h('dt', null, hint ? h(K.Term, {id: hint}, label) : label),
      h('dd', {className: 'network-figure-value'},
        loading ? h('span', {className: 'home-skeleton'}, h('span', {className: 'home-sr'}, 'Loading…'))
        : value == null ? [h('span', {key: 'm', className: 'home-missing', 'aria-hidden': 'true'}, '—'), h('span', {key: 't', className: 'home-sr'}, 'Not available right now')] : value),
      sub === undefined ? null : h('dd', {className: 'network-figure-sub'}, loading ? null : sub));
    const staked = wholeXrs(chain.totalStaked, lang);
    const stakedFigure = staked === null ? null : h('span', {translate: 'no'}, staked, ' ', h('span', {className: 'home-unit'}, 'XRS'));
    if (!mainnet) return h('section', {className: 'network-box network-supply', 'aria-labelledby': 'network-supply-title'},
      h('div', {className: 'network-box-head'}, h('h2', {id: 'network-supply-title'}, 'Staking and wallets'), h(Note, {feed: chain})),
      h('dl', {className: 'network-figures-grid is-two'},
        figure('staked', 'Total staked', stakedFigure, {hint: 'total-staked'}),
        figure('wallets', 'Wallets', count(chain.wallets) ? num(count(chain.wallets)) : null)));
    const unit = attempt(() => money?.unitPrice?.());
    // The explanation in the title is interface text and is translated; only the figure itself is left as written.
    const price = unit?.text ? h('span', {className: 'fiat', 'data-currency': unit.code, title: unit.title || undefined}, h('span', {translate: 'no'}, unit.text)) : null;
    let cap = null;
    if (chain.marketCapRaw) {
      const plain = attempt(() => compactUSD(chain.marketCapRaw, chain.marketCapDecimals), '—');
      const dollars = plain && plain !== '—' ? h('span', {className: 'fiat', translate: 'no', 'data-currency': 'USD'}, localText(plain, lang)) : null;
      // Without the money module the feed's own dollar figure is shown; with it, the reader's currency.
      cap = money ? h(K.Fiat, {usdMicros: chain.marketCapRaw, decimals: chain.marketCapDecimals, compact: true, fallback: dollars ?? '—'}) : dollars;
    }
    const circulating = wholeXrs(chain.circulatingSupply, lang);
    return h('section', {className: 'network-box network-supply', 'aria-labelledby': 'network-supply-title'},
      h('div', {className: 'network-box-head'}, h('h2', {id: 'network-supply-title'}, 'Supply and value'), h(Note, {feed: chain}),
        // Said in words where it can be read, not in a hover: the supply, and the market cap worked out from it, are a kept copy.
        late ? h('p', {className: 'network-note'}, 'Delayed: the last verified figure is shown.') : null),
      h('dl', {className: 'network-figures-grid'},
        // The price comes from one pool, and that pool's page charts it over time.
        figure('price', 'XRS price', price, {hint: 'xrs-price',
          sub: price ? h(Link, {to: '/contract/' + PRICE_POOL, className: 'network-link'}, 'Price over time') : null}),
        figure('cap', 'Market cap', cap, {hint: 'market-cap'}),
        figure('circulating', 'Circulating supply', circulating === null ? null : h('span', {translate: 'no'}, circulating, ' ', h('span', {className: 'home-unit'}, 'XRS')), {hint: 'circulating-supply'}),
        figure('staked', 'Total staked', stakedFigure, {hint: 'total-staked',
          sub: chain.totalStaked ? h(K.Fiat, {raw: chain.totalStaked, compact: true, className: 'fiat-secondary'}) : null})));
  }

  // ---- The page -----------------------------------------------------------------
  function NetworkPage() {
    const navigate = typeof useNavigate === 'function' ? useNavigate() : null;
    const store = React.useRef(null);
    if (store.current === null) store.current = createTelemetry({api, history: mainnet ? history : null, blockTimes, storage, network});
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

// The validators list (/validators) and one validator (/validator/<address>).
//
// What the node reports for a validator is its address, its stake, its share of all stake and
// how many blocks it has produced since it began. It reports no status, uptime, reward or name,
// and a missed turn cannot be pinned on any one validator, so these pages show none of those.
// What the newest blocks show is added beside it: which validators made them, how many each,
// and when each one last made a block. Both come from the telemetry store the Network page uses
// (telemetry.mjs, fetched when the page opens and stopped when it closes), so this module reads
// nothing of its own except the archive's daily summary, when the archive serves one.
//
// All visible text is English and each sentence is one whole text: a sentence with a number in
// it has the number already written the reader's way (numbers.mjs), and a pattern in
// scripts/strings.config.json translates it. A figure on its own is its own element marked
// translate="no", and so are addresses and block numbers.
import {createCharts, formatPercent, formatNumber} from './charts.mjs';
import {createPageKit} from './page-kit.mjs';
import {relativeAge, formatDateTime, formatUTC, isoTime} from './chain-time.mjs';
import {fallbackKit} from './experience.mjs';
import {numberLocale, localCount} from './numbers.mjs';
import {shortIdentifier} from './activity.mjs';

/** How many of the newest blocks the pages look at: the most the telemetry store keeps. */
export const WINDOW = 1000;
/** How many of a validator's latest blocks its page lists. */
export const LATEST_ROWS = 10;
/** How many UTC days the "Blocks per day" chart shows at most. */
export const DAILY_SHOWN = 30;
const XRS_DECIMALS = 9n;
const NARROW = '(max-width: 639px)';
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// A count since the first block says so and names its network, as on the overview.
const NETWORK_LINE = Object.freeze({mainnet: 'On Xeris Mainnet Beta', testnet: 'On Xeris Testnet'});
const finite = value => typeof value === 'number' && Number.isFinite(value);
const attempt = (run, fallback = null) => { try { return run() ?? fallback; } catch { return fallback; } };

/** Whether a text has the shape of a Xeris address. */
export function isAddress(value) { return typeof value === 'string' && ADDRESS.test(value); }

/** "4p897n…4vnLoL": an address shortened the one way the whole site shortens identifiers; the full one stays in the title. */
export function shortAddress(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? shortIdentifier(text) : '—';
}

/** Whole XRS from exact raw units (digits), written the reader's way: "1,000". Null when unreadable. */
export function wholeXrs(raw, locale = numberLocale()) {
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d{0,39})$/.test(raw)) return null;
  return localCount(BigInt(raw) / 10n ** XRS_DECIMALS, locale);
}

/**
 * The validators of a telemetry snapshot, ready to show: most stake first (then most blocks), each
 * with its lifetime share of all the blocks the validators have produced and the newest block it
 * made among the snapshot's blocks. `totals` adds the stakes up exactly (as digits) and the lifetime
 * counts, each only when every validator's figure can be read.
 */
export function validatorRows(snapshot) {
  const list = Array.isArray(snapshot?.validators?.list) ? snapshot.validators.list : [];
  const blocks = Array.isArray(snapshot?.blocks?.list) ? snapshot.blocks.list : [];
  const latest = new Map();
  for (const block of blocks) {
    if (!block || typeof block.proposer !== 'string' || !Number.isSafeInteger(block.slot)) continue;
    const known = latest.get(block.proposer);
    if (!known || block.slot > known.slot) latest.set(block.proposer, {slot: block.slot, time: finite(block.time) ? block.time : null, txCount: block.txCount ?? null});
  }
  let lifetime = list.length ? 0 : null;
  for (const row of list) lifetime = lifetime !== null && Number.isSafeInteger(row?.blocksProposed) ? lifetime + row.blocksProposed : null;
  let stake = list.length ? 0n : null;
  try { for (const row of list) stake = stake !== null && typeof row?.stake === 'string' && /^\d{1,40}$/.test(row.stake) ? stake + BigInt(row.stake) : null; } catch { stake = null; }
  const bigger = (a, b) => { try { const x = BigInt(a ?? -1), y = BigInt(b ?? -1); return x > y ? -1 : x < y ? 1 : 0; } catch { return 0; } };
  const rows = list.filter(row => isAddress(row?.address)).map(row => ({
    address: row.address, stake: typeof row.stake === 'string' ? row.stake : null, stakeShare: finite(row.stakeShare) ? row.stakeShare : null,
    blocksProposed: Number.isSafeInteger(row.blocksProposed) ? row.blocksProposed : null,
    lifetimeShare: lifetime && Number.isSafeInteger(row.blocksProposed) ? row.blocksProposed / lifetime : null,
    windowBlocks: Number.isSafeInteger(row.windowBlocks) ? row.windowBlocks : 0, latest: latest.get(row.address) || null,
  })).sort((a, b) => bigger(a.stake, b.stake) || (b.blocksProposed ?? -1) - (a.blocksProposed ?? -1) || (a.address < b.address ? -1 : 1));
  return {rows, totals: {validators: rows.length, stake: stake === null ? null : String(stake), lifetime}, window: blocks.length};
}

/** The blocks of a snapshot one validator produced, newest first. */
export function blocksBy(snapshot, address) {
  const blocks = Array.isArray(snapshot?.blocks?.list) ? snapshot.blocks.list : [];
  return blocks.filter(block => block && block.proposer === address && Number.isSafeInteger(block.slot)).sort((a, b) => b.slot - a.slot);
}

/**
 * One validator's blocks on each UTC day, from the archive's daily summary
 * ({data: {days: [{day, blocks, proposers, finished}]}}), oldest first, the last `shown` days.
 * Null when the answer is missing or not in that shape.
 */
export function dailyBlocks(answer, address, {shown = DAILY_SHOWN} = {}) {
  const days = answer?.data?.days;
  if (!Array.isArray(days) || !days.length || !isAddress(address)) return null;
  const rows = [];
  for (const day of days.slice(-shown)) {
    if (!day || typeof day.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.day)) return null;
    const made = day.proposers && typeof day.proposers === 'object' && Object.hasOwn(day.proposers, address) ? day.proposers[address] : 0;
    if (!Number.isSafeInteger(made) || made < 0) return null;
    rows.push({date: day.day, blocks: made, finished: day.finished === true});
  }
  return rows;
}

/** A share with exactly one decimal place, the reader's way: "33.0%". */
export function sharePercent(fraction, locale = numberLocale()) {
  if (!finite(fraction)) return '—';
  try { return new Intl.NumberFormat(locale, {style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1}).format(fraction); }
  catch { return formatPercent(fraction, {locale, digits: 1}); }
}

/** The date of a "YYYY-MM-DD" UTC day, as a calendar date. */
export function dayLabel(date, locale = numberLocale(), {long = false} = {}) {
  const match = typeof date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  if (!match) return '—';
  const at = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const options = long ? {year: 'numeric', month: 'long', day: 'numeric'} : {month: 'short', day: 'numeric'};
  try { return new Intl.DateTimeFormat(locale, {...options, timeZone: 'UTC'}).format(at); } catch { return date; }
}

/**
 * Every fixed English string these pages can show, for the page translator's catalog. The
 * sentences with a number in them are not here: each is one text a pattern answers
 * ("It produced 312 of the newest 1,000 blocks.").
 */
export const VALIDATOR_TEXT = Object.freeze([
  'Validators', 'Validator', 'Every validator on Xeris, the XRS it has staked and the blocks it has produced.',
  'Loading…', 'Try again', 'Validators could not be loaded', 'The network could not be reached.', 'Not available right now',
  'Validator figures', 'Total staked', 'Lifetime blocks proposed', 'On Xeris Mainnet Beta', 'On Xeris Testnet',
  'Validators table', 'Validators, most stake first', 'Staked', 'Share of stake', 'Latest block', 'Back to Validators', 'Copy address',
  'Open as a wallet', 'Address', 'Share of all blocks', 'Recent blocks', 'None', 'Blocks it produced', 'Blocks this validator produced, over time',
  'Each mark is a block it produced. Select a mark to open its block.', 'Its blocks, newest first', 'Block', 'Time', 'Transactions',
  'Its latest blocks', 'Its latest blocks, newest first', 'Blocks per day', 'Blocks this validator produced on each day', 'Blocks per day, newest first',
  'Date', 'Blocks', 'Counted', 'All counted', 'Still counting', 'Not a validator',
  'This address is not one of the validators on this network.', 'This is not a Xeris address.', 'Open the validators list',
  'Blocks could not be loaded',
]);

/**
 * `tools`: {Link, useParams, api, history, blockTimes, kit, network, importModule} from bootstrap, and
 * for tests: charts (a createCharts result), now, setInterval, clearInterval and matchMedia.
 * Returns the page component. Its props: `view` ('validators' or 'validator') and `Fallback`.
 */
export function createValidatorViews(React, tools = {}) {
  const {Link = 'a', useParams = null, api = null, blockTimes = null, history = null, kit = null, network = 'mainnet',
    importModule = specifier => import(specifier), charts = null, now = () => Date.now(),
    setInterval: every = globalThis.setInterval, clearInterval: stopEvery = globalThis.clearInterval, matchMedia = globalThis.matchMedia} = tools;
  const h = React.createElement;
  const K = kit || fallbackKit();
  const mainnet = network === 'mainnet';
  const locale = numberLocale;
  const C = charts || createCharts(React, {t: (text, params) => K.t(text, params), locale});
  const {PageHeader, RecordHeader} = createPageKit(React, {Link, kit: K});
  const clock = () => { try { const value = now(); return finite(value) ? value : Date.now(); } catch { return Date.now(); } };
  const count = value => Number.isSafeInteger(value) ? localCount(value, locale()) : null;
  // Shares are compared side by side, so each keeps its one decimal place: "33.0%" beside "33.6%".
  const percent = value => finite(value) ? sharePercent(value, locale()) : null;
  const num = (text, className = 'validators-num') => h('span', {className, translate: 'no'}, text);
  const tagName = address => attempt(() => K.labels?.label?.(address)?.name, null);
  // Every row of these pages is a validator, so the plain "Validator" tag would only repeat the page; a real name is shown.
  const nameTag = address => (tagName(address) || 'Validator') !== 'Validator' ? h(K.NameTag, {address}) : null;
  const blockLink = (slot, className = 'validators-link') => Number.isSafeInteger(slot) ? h(Link, {to: '/block/' + slot, className, translate: 'no'}, count(slot)) : '—';
  const missing = () => [h('span', {key: 'm', className: 'home-missing', 'aria-hidden': 'true'}, '—'), h('span', {key: 't', className: 'sr-only'}, 'Not available right now')];
  const stakeText = raw => { const whole = wholeXrs(raw, locale()); return whole === null ? null : whole + ' XRS'; };
  const fiat = raw => mainnet && raw ? h(K.Fiat, {raw, compact: true, className: 'fiat-secondary'}) : null;

  // One ticking clock per "ago" label, so only that label repaints each second.
  function useNow() {
    const [at, setAt] = React.useState(clock);
    React.useEffect(() => {
      if (typeof every !== 'function') return undefined;
      const timer = every(() => setAt(clock()), 1000);
      return () => { try { stopEvery(timer); } catch { /* already stopped */ } };
    }, []);
    return at;
  }
  // An age on its own is a figure; with `sentence` it is one whole text ("Updated 12 secs ago").
  function Ago({at, sentence = null}) {
    const current = useNow();
    const exact = isoTime(at);
    if (!exact) return null;
    const age = relativeAge(at, current, locale());
    const props = {dateTime: exact, title: formatUTC(at), className: 'validators-age'};
    if (sentence === 'updated') return h('time', props, `Updated ${age}`);
    if (sentence === 'last') return h('time', props, `Last updated ${age}`);
    return h('time', {...props, translate: 'no'}, age);
  }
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

  // ---- Data ------------------------------------------------------------------------
  // The telemetry store reads the validators and the newest blocks, a few seconds apart, and
  // stops when the page closes. "Try again" starts a fresh store.
  function useTelemetry(wanted = true) {
    const [state, setState] = React.useState({status: 'loading', snapshot: null});
    const [turn, setTurn] = React.useState(0);
    React.useEffect(() => {
      if (!wanted) return undefined;
      let alive = true, store = null, unsubscribe = null;
      Promise.resolve().then(() => importModule('./telemetry.mjs')).then(module => {
        if (!alive) return;
        if (typeof module?.createTelemetry !== 'function') throw new Error('The telemetry module is missing');
        store = module.createTelemetry({api, history: null, blockTimes, storage: null, network, range: WINDOW});
        unsubscribe = store.subscribe(snapshot => { if (alive) setState({status: 'ready', snapshot}); });
        store.start();
        setState({status: 'ready', snapshot: store.snapshot()});
      }).catch(() => { if (alive) setState({status: 'error', snapshot: null}); });
      return () => {
        alive = false;
        try { unsubscribe?.(); } catch { /* nothing to remove */ }
        try { store?.stop(); } catch { /* already stopped */ }
      };
    }, [turn, wanted]);
    const retry = () => { setState({status: 'loading', snapshot: null}); setTurn(value => value + 1); };
    return [state, retry];
  }
  // The archive's daily summary, asked once. It is null until the archive serves it; then the chart is left out.
  function useDaily(wanted) {
    const [answer, setAnswer] = React.useState(null);
    React.useEffect(() => {
      if (!wanted || !mainnet || typeof history?.daily !== 'function') return undefined;
      let alive = true;
      Promise.resolve().then(() => history.daily()).then(value => { if (alive) setAnswer(value ?? null); }, () => { /* the chart stays out */ });
      return () => { alive = false; };
    }, [wanted]);
    return answer;
  }
  // What the page can show: 'loading', 'error' or 'ready' with the snapshot.
  const phase = data => {
    const snapshot = data?.snapshot;
    if (data?.status === 'error') return 'error';
    if (!snapshot || !snapshot.validators || snapshot.failed) return 'loading';
    if (snapshot.validators.list?.length) return 'ready';
    return snapshot.validators.status === 'unavailable' ? 'error' : snapshot.validators.status === 'ready' ? 'ready' : 'loading';
  };
  // The newest blocks are a second read. When it was refused and nothing is held, the parts drawn from
  // it say so and offer to try again, instead of waiting for blocks that are not coming.
  const blocksFailed = snapshot => snapshot?.blocks?.status === 'unavailable' && !(Array.isArray(snapshot.blocks.list) && snapshot.blocks.list.length);

  // ---- States ------------------------------------------------------------------------
  const Loading = () => h('div', {className: 'view-loading', role: 'status'},
    h('span', {className: 'loading-circle', 'aria-hidden': 'true'}), h('span', null, 'Loading…'));
  const Failed = ({retry}) => h('section', {className: 'history-state', role: 'alert'},
    h('h2', null, 'Validators could not be loaded'), h('p', null, 'The network could not be reached.'),
    h('button', {type: 'button', onClick: retry}, 'Try again'));
  const BlocksFailed = ({retry}) => h('section', {className: 'history-state validators-blocks-failed', role: 'alert'},
    h('h2', null, 'Blocks could not be loaded'), h('p', null, 'The network could not be reached.'),
    h('button', {type: 'button', onClick: retry}, 'Try again'));
  function Freshness({feed}) {
    if (!feed || feed.status === 'loading' || !finite(feed.updatedAt)) return null;
    return h('p', {className: 'validators-fresh'}, h(Ago, {at: feed.updatedAt, sentence: finite(feed.staleSince) ? 'last' : 'updated'}));
  }

  // ---- Figures (the overview's rounded boxes) ---------------------------------------------
  function Stat({label, hint = null, value, sub = null, figure = true}) {
    return h('div', {className: 'home-stat validators-stat'},
      h('dt', {className: 'home-stat-label' + (hint ? ' has-hint' : '')}, hint ? h(K.Term, {id: hint}, label) : label),
      h('dd', {className: 'home-stat-value'}, value == null ? missing() : h('span', {className: 'home-figure', ...(figure ? {translate: 'no'} : {})}, value)),
      h('dd', {className: 'home-stat-sub'}, sub));
  }
  const lifetimeLine = () => NETWORK_LINE[network] ?? null;

  // ---- The list --------------------------------------------------------------------------
  function ListFigures({made}) {
    const {totals} = made;
    return h('section', {className: 'home-panel home-figures validators-figures', 'aria-label': 'Validator figures'},
      h('dl', {className: 'home-stats validators-stats is-three'},
        h(Stat, {key: 'count', label: 'Validators', value: count(totals.validators)}),
        h(Stat, {key: 'stake', label: 'Total staked', hint: 'total-staked', value: stakeText(totals.stake), sub: fiat(totals.stake)}),
        h(Stat, {key: 'blocks', label: 'Lifetime blocks proposed', hint: 'blocks-proposed', value: count(totals.lifetime), sub: totals.lifetime !== null ? lifetimeLine() : null})));
  }
  // On phones each row is a card and the table's headings are hidden, so each cell carries its own
  // label. The first card keeps the two explanation bubbles the headings have on wider screens.
  const cellLabel = (label, hint) => h('span', {className: 'validators-label' + (hint ? ' has-hint' : '')}, hint ? h(K.Term, {id: hint}, label) : label);
  function LatestCell({row, window, failed = false}) {
    if (row.latest) return h('span', {className: 'validators-stack'},
      row.latest.time !== null ? h(Ago, {at: row.latest.time}) : null,
      h(Link, {to: '/block/' + row.latest.slot, className: 'validators-link validators-quiet'}, `Block ${count(row.latest.slot)}`));
    if (!window && failed) return missing();
    if (!window) return h('span', {className: 'validators-quiet'}, 'Loading…');
    return h('span', {className: 'validators-quiet'}, window === 1 ? 'None in the last block' : `None in the last ${count(window)} blocks`);
  }
  function ListTable({made, failed = false}) {
    const head = (label, className = '') => h('th', {scope: 'col', className}, label);
    return h('div', {className: 'history-table-wrap validators-table-wrap', tabIndex: 0, role: 'region', 'aria-label': 'Validators table'},
      h('table', {className: 'history-table validators-table'},
        h('caption', {className: 'sr-only'}, 'Validators, most stake first'),
        h('thead', null, h('tr', null, head('Validator'), head('Staked', 'is-numeric'),
          head(h(K.Term, {id: 'stake-share'}, 'Share of stake'), 'is-numeric'),
          head(h(K.Term, {id: 'blocks-proposed'}, 'Lifetime blocks proposed'), 'is-numeric'), head('Latest block'))),
        h('tbody', null, ...made.rows.map((row, index) => {
          const first = index === 0, stake = stakeText(row.stake);
          return h('tr', {key: row.address},
            h('th', {scope: 'row', 'data-label': 'Validator', className: 'validators-who'},
              h(Link, {to: '/validator/' + row.address, className: 'validators-link validators-address', title: row.address, translate: 'no'},
                h('span', {className: 'validators-full'}, row.address), h('span', {className: 'validators-short'}, shortAddress(row.address))),
              nameTag(row.address)),
            h('td', {'data-label': 'Staked', className: 'is-numeric'}, cellLabel('Staked'),
              h('span', {className: 'validators-stack'}, stake ? num(stake) : missing(), fiat(row.stake))),
            h('td', {'data-label': 'Share of stake', className: 'is-numeric'}, cellLabel('Share of stake', first ? 'stake-share' : null),
              percent(row.stakeShare) ? num(percent(row.stakeShare)) : missing()),
            h('td', {'data-label': 'Lifetime blocks proposed', className: 'is-numeric'}, cellLabel('Lifetime blocks proposed', first ? 'blocks-proposed' : null),
              h('span', {className: 'validators-stack'}, count(row.blocksProposed) ? num(count(row.blocksProposed)) : missing(),
                percent(row.lifetimeShare) ? h('span', {className: 'validators-quiet'}, `${percent(row.lifetimeShare)} of all blocks`) : null)),
            h('td', {'data-label': 'Latest block', className: 'validators-latest'}, cellLabel('Latest block'), h(LatestCell, {row, window: made.window, failed})));
        }))));
  }
  function ListPage({data, retry}) {
    const state = phase(data), snapshot = data?.snapshot;
    const made = state === 'ready' ? validatorRows(snapshot) : null;
    return h('main', {className: 'history-view validators-view', 'aria-busy': state === 'loading'},
      h(PageHeader, {title: 'Validators', hint: 'validator', lede: 'Every validator on Xeris, the XRS it has staked and the blocks it has produced.',
        aside: state === 'ready' ? h(Freshness, {feed: snapshot.validators}) : null}),
      state === 'loading' ? h(Loading) : state === 'error' ? h(Failed, {retry})
      : h(React.Fragment, null, h(ListFigures, {made}), h(ListTable, {made, failed: blocksFailed(snapshot)}),
        blocksFailed(snapshot) ? h(BlocksFailed, {retry}) : null));
  }

  // ---- One validator ------------------------------------------------------------------------
  const timeSpan = list => {
    let low = Infinity, high = -Infinity;
    for (const block of list) if (finite(block?.time) && block.placed !== false) { if (block.time < low) low = block.time; if (block.time > high) high = block.time; }
    return high > low ? [low, high] : null;
  };
  function RecordFigures({row, made}) {
    const latest = row.latest;
    return h('section', {className: 'home-panel home-figures validators-figures', 'aria-label': 'Validator figures'},
      h('dl', {className: 'home-stats validators-stats is-six'},
        h(Stat, {key: 'stake', label: 'Staked', value: stakeText(row.stake), sub: fiat(row.stake)}),
        h(Stat, {key: 'share', label: 'Share of stake', hint: 'stake-share', value: percent(row.stakeShare)}),
        h(Stat, {key: 'latest', label: 'Latest block', figure: Boolean(latest),
          value: latest ? (latest.time !== null ? h(Ago, {at: latest.time}) : count(latest.slot)) : made.window ? 'None' : null,
          sub: latest ? h(Link, {to: '/block/' + latest.slot, className: 'validators-link'}, `Block ${count(latest.slot)}`)
            : made.window ? (made.window === 1 ? 'None in the last block' : `None in the last ${count(made.window)} blocks`) : null}),
        h(Stat, {key: 'blocks', label: 'Lifetime blocks proposed', hint: 'blocks-proposed', value: count(row.blocksProposed),
          sub: row.blocksProposed !== null ? lifetimeLine() : null}),
        h(Stat, {key: 'all', label: 'Share of all blocks', value: percent(row.lifetimeShare),
          sub: made.totals.lifetime ? `Of ${count(made.totals.lifetime)} blocks produced by all validators` : null}),
        // Counted over the newest blocks the page holds, which is what the chart below draws.
        h(Stat, {key: 'recent', label: 'Recent blocks', value: made.window ? count(row.windowBlocks) : null,
          sub: made.window > 1 ? `Of the newest ${count(made.window)} blocks` : null})));
  }
  function Produced({snapshot, address, narrow, navigate}) {
    const window = snapshot.blocks.list, mine = blocksBy(snapshot, address), lang = locale();
    const events = mine.filter(block => finite(block.time) && block.placed !== false).map(block => ({key: block.slot, x: block.time, lane: address, block})).reverse();
    const open = event => {
      const slot = event?.block?.slot;
      if (!Number.isSafeInteger(slot)) return;
      if (typeof navigate === 'function') navigate('/block/' + slot); else globalThis.location?.assign?.('/block/' + slot);
    };
    const total = window.length;
    const summary = total ? h('span', {className: 'validators-summary'},
      h('span', null, !mine.length ? (total === 1 ? 'It did not produce the newest block.' : `It produced none of the newest ${count(total)} blocks.`)
        : total === 1 ? 'It produced the newest block.' : `It produced ${count(mine.length)} of the newest ${count(total)} blocks.`),
      mine.length ? [' ', h('span', {key: 'h'}, 'Each mark is a block it produced. Select a mark to open its block.')] : null) : null;
    const table = mine.length ? {caption: 'Its blocks, newest first', total: mine.length,
      columns: [{key: 'slot', label: 'Block', format: row => blockLink(row.slot)},
        {key: 'time', label: 'Time', format: row => finite(row.time) ? num(formatDateTime(row.time)) : '—'},
        {key: 'txCount', label: 'Transactions', numeric: true, format: row => Number.isSafeInteger(row.txCount) ? num(count(row.txCount)) : '—'}],
      rows: mine.map(block => ({...block, key: block.slot}))} : null;
    return h(C.ChartFrame, {title: 'Blocks it produced', summary, table, className: 'validators-chart'},
      h(C.LaneChart, {lanes: [{id: address, label: shortAddress(address)}], events, label: 'Blocks this validator produced, over time',
        laneHeight: narrow ? 40 : 48, xDomain: timeSpan(window), onActivate: open,
        emptyText: total ? (total === 1 ? 'None in the last block' : `None in the last ${count(total)} blocks`) : 'Loading…',
        tooltip: event => [{value: count(event.block.slot), label: 'Block'},
          {value: Number.isSafeInteger(event.block.txCount) ? count(event.block.txCount) : '—', label: 'Transactions'},
          ...(finite(event.block.time) ? [{value: relativeAge(event.block.time, clock(), lang)}] : [])]}));
  }
  function LatestBlocks({snapshot, address}) {
    const mine = blocksBy(snapshot, address).slice(0, LATEST_ROWS);
    if (!mine.length) return null;
    return h('section', {className: 'validators-section', 'aria-labelledby': 'validators-latest-title'},
      h('h2', {id: 'validators-latest-title', className: 'validators-section-title'}, 'Its latest blocks'),
      h('div', {className: 'history-table-wrap validators-blocks-wrap', tabIndex: 0, role: 'region', 'aria-label': 'Its latest blocks'},
        h('table', {className: 'history-table validators-blocks'},
          h('caption', {className: 'sr-only'}, 'Its latest blocks, newest first'),
          h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'Block'), h('th', {scope: 'col'}, 'Time'), h('th', {scope: 'col', className: 'is-numeric'}, 'Transactions'))),
          h('tbody', null, ...mine.map(block => h('tr', {key: block.slot},
            h('td', {'data-label': 'Block', className: 'validators-block'}, blockLink(block.slot)),
            h('td', {'data-label': 'Time', className: 'validators-time'}, finite(block.time)
              ? h('span', {className: 'validators-stack'}, h(Ago, {at: block.time}), h('span', {className: 'validators-quiet', translate: 'no'}, formatDateTime(block.time))) : '—'),
            h('td', {'data-label': 'Transactions', className: 'is-numeric'},
              Number.isSafeInteger(block.txCount) ? num(count(block.txCount), 'validators-num' + (block.txCount === 0 ? ' is-zero' : '')) : '—')))))));
  }
  function PerDay({answer, address}) {
    const days = dailyBlocks(answer, address);
    if (!days || !days.length) return null;
    const lang = locale(), total = days.reduce((sum, day) => sum + day.blocks, 0), open = days.some(day => !day.finished);
    const bars = days.map(day => ({key: day.date, label: dayLabel(day.date, lang), value: day.blocks, day}));
    const summary = h('span', {className: 'validators-summary'},
      h('span', null, days.length === 1
        ? (total === 1 ? '1 block on the last UTC day.' : `${count(total)} blocks on the last UTC day.`)
        : total === 1 ? `1 block over the last ${count(days.length)} days, counted by UTC day.` : `${count(total)} blocks over the last ${count(days.length)} days, counted by UTC day.`),
      open ? [' ', h('span', {key: 'o'}, 'The last day is still being counted.')] : null);
    const table = {caption: 'Blocks per day, newest first',
      columns: [{key: 'date', label: 'Date', format: row => num(dayLabel(row.date, lang, {long: true}))},
        {key: 'blocks', label: 'Blocks', numeric: true, format: row => num(count(row.blocks))},
        {key: 'finished', label: 'Counted', format: row => row.finished ? 'All counted' : 'Still counting'}],
      rows: [...days].reverse().map(day => ({...day, key: day.date}))};
    return h(C.ChartFrame, {title: 'Blocks per day', summary, table, className: 'validators-chart'},
      h(C.BarChart, {bars, label: 'Blocks this validator produced on each day', yAxis: 'count', height: 200,
        formatValue: value => count(value) ?? formatNumber(value, {locale: lang}),
        tooltip: bar => [{value: bar.value === 1 ? '1 block' : `${count(bar.value)} blocks`}, {value: dayLabel(bar.day.date, lang, {long: true})}]}));
  }
  function NotValidator({address}) {
    const shaped = isAddress(address);
    // A text that is not an address already has "Not a validator" as the page's title.
    return h('section', {className: 'history-state validators-absent', role: 'status'},
      shaped ? h('h2', null, 'Not a validator') : null,
      h('p', null, shaped ? 'This address is not one of the validators on this network.' : 'This is not a Xeris address.'),
      h('div', {className: 'history-record-actions'},
        shaped ? h(Link, {to: '/account/' + address, className: 'history-primary-action'}, 'Open as a wallet') : null,
        h(Link, {to: '/validators', className: 'history-primary-action'}, 'Open the validators list')));
  }
  function RecordPage({address, data, retry, answer, narrow, navigate}) {
    const shaped = isAddress(address), state = shaped ? phase(data) : 'absent', snapshot = data?.snapshot;
    const made = state === 'ready' ? validatorRows(snapshot) : null;
    const row = made ? made.rows.find(item => item.address === address) || null : null;
    const wallet = shaped ? h(Link, {to: '/account/' + address, className: 'history-primary-action validators-wallet'}, 'Open as a wallet') : null;
    return h('main', {className: 'history-view validators-view validator-record', 'aria-busy': state === 'loading'},
      // An address that turns out not to be a validator is not called one: its heading says only what it is.
      // A text that is not an address at all is not called an address either.
      h(RecordHeader, {back: {to: '/validators', label: 'Back to Validators'},
        ...(!shaped ? {icon: 'validator', title: 'Not a validator'} : made && !row ? {icon: 'wallet', title: 'Address'} : {icon: 'validator', title: 'Validator'}),
        id: shaped ? address : null,
        copyLabel: 'Copy address', tag: shaped ? nameTag(address) : null, aside: row ? wallet : null}),
      state === 'loading' ? h(Loading) : state === 'error' ? h(Failed, {retry})
      : !row ? h(NotValidator, {address})
      : h(React.Fragment, null,
        h(RecordFigures, {row, made}),
        blocksFailed(snapshot) ? h(BlocksFailed, {retry}) : h(Produced, {snapshot, address, narrow, navigate}),
        h(LatestBlocks, {snapshot, address}),
        h(PerDay, {answer, address})));
  }

  function ValidatorsRoute({view = 'validators'} = {}) {
    const record = view === 'validator';
    const params = typeof useParams === 'function' ? useParams() : null;
    const navigate = typeof tools.useNavigate === 'function' ? tools.useNavigate() : null;
    const address = typeof params?.address === 'string' ? params.address.trim() : '';
    // A text that is not an address cannot be a validator, so nothing is read for it.
    const [data, retry] = useTelemetry(!record || isAddress(address));
    const answer = useDaily(record && isAddress(address));
    const narrow = useNarrow();
    return record ? h(RecordPage, {address, data, retry, answer, narrow, navigate}) : h(ListPage, {data, retry});
  }
  ValidatorsRoute.List = ListPage;
  ValidatorsRoute.Record = RecordPage;
  return ValidatorsRoute;
}

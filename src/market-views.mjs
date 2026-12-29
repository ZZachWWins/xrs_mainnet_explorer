// Tokens, pools and contracts: the tokens list, one token, the pools list, the contracts list
// and one contract (a pool's own page is its contract's page). The Tokens list and a token's
// page live in token-views.mjs. Every list reads one page of 25 and never the whole list, so a
// page opens as fast with a million tokens or pools as with two. Every figure is what the node
// reports, written in whole tokens with each token's own decimals, worked out digit by digit
// with BigInt, and every XRS or xUSDC amount shows its worth in the reader's currency through
// the kit. A pool's page also draws the XRS price over time and what happened in the pool,
// from the price history module, which is fetched only when such a page is opened; without it
// the page is complete, only without that part.
import {createPageKit} from './page-kit.mjs';
import {shortIdentifier} from './activity.mjs';
import {formatDateTime, relativeAge} from './chain-time.mjs';
import {numberLocale, localText, localCount} from './numbers.mjs';
import {createTokenViews, tokensQuery, poolRow, clean, shareFraction, percentText, feeFraction, isAddress, templateParts, archiveRetryMs, TOKEN_TEXT} from './token-views.mjs';
import {ratioText, changeText} from './token-value.mjs';
import {tradeRows, tradeBase, tradesEnding} from './pool-trades.mjs';
import {launchState} from './explorer-api.mjs';
export {clean, shareFraction, percentText, feeFraction, ratioText};

/** The pool the explorer's XRS price comes from, and the only one with a recorded price history. */
export const PRICE_POOL = 'xrs-xusdc-mainnet-v1';

// Use the same freshness limits as the overview's ecosystem volume. The
// recorder can keep serving the last verified checkpoint during an archive gap.
const VOLUME_DELAY = 20 * 60000, VOLUME_EXPIRY = 60 * 60000;
export function validVolume(v, now) {
  return volumeShape(v, now) && now - v.as_of_ms < VOLUME_EXPIRY;
}

// Never show unbound, future-dated or partial totals as zeros. Raw totals
// can grow past an individual u64 swap.
function volumeShape(v, now) {
  const count = x => Number.isSafeInteger(x) && x >= 0;
  const raw = x => typeof x === 'string' && /^(0|[1-9][0-9]{0,39})$/.test(x);
  const keys = ['xrs_raw', 'xusdc_raw', 'fee_xrs_raw', 'fee_xusdc_raw'];
  const totals = t => count(t?.trades) && keys.every(k => raw(t[k])) &&
    BigInt(t.fee_xrs_raw) <= BigInt(t.xrs_raw) && BigInt(t.fee_xusdc_raw) <= BigInt(t.xusdc_raw) &&
    (t.trades > 0 ? t.xrs_raw !== '0' && t.xusdc_raw !== '0' : keys.every(k => t[k] === '0'));
  return v?.chain_id === 'xeris-mainnet-v4' && v.pool_id === PRICE_POOL && count(v.slot) && v.slot > 0 &&
    count(v.as_of_ms) && v.as_of_ms > 0 && v.as_of_ms <= now + 60000 &&
    v.day_end_ms === Math.floor(v.as_of_ms / 60000) * 60000 && totals(v.day) && totals(v.all) &&
    v.day.trades <= v.all.trades && keys.every(k => BigInt(v.day[k]) <= BigInt(v.all[k]));
}
export const NATIVE_TOKEN = 'xrs_native', DOLLAR_TOKEN = 'xeris_usdc';
const XRS_DECIMALS = 9, DOLLAR_DECIMALS = 6, U64_MAX = 18_446_744_073_709_551_615n;
const RANGES = Object.freeze([['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['all', 'All']]);
// What each change to a pool is called. A launch pool whose history is proven only from after its creation starts at
// its earliest exact figures, which are no trade.
const EVENTS = Object.freeze({pool_created: 'Pool created', liquidity_added: 'Liquidity added', swap: 'Trade', first_known: 'Earliest exact figures'});
// A page of trades by its cursor (?trades=), as the archive's cursors are written.
const TRADES_CURSOR = /^[A-Za-z0-9_-]{1,1024}$/;

/** True when the node answered that it does not hold a record, as opposed to not answering (as the history pages tell them apart). */
const notHeld = error => error?.retryable !== true && (['RECORD_UNAVAILABLE', 'RECORD_MISMATCH', 'INVALID_IDENTIFIER', 'NOT_FOUND'].includes(error?.code) || error?.status === 404);

/**
 * What each kind of contract is, in plain words. The node names a kind in code ("Swap",
 * "PqKeyRegistry"); a kind not listed here is written out from that name in sentence case.
 */
export const CONTRACT_KINDS = Object.freeze({
  swap: 'Liquidity pool', pool: 'Liquidity pool', pqkeyregistry: 'Post-quantum key registry', pqkeys: 'Post-quantum key registry', launchpad: 'Launch contract',
  timelock: 'Time lock', escrow: 'Escrow', vesting: 'Vesting', multisig: 'Shared wallet',
});

/** Every fixed English string this page can show, for the page translator's catalog. */
export const MARKET_TEXT = Object.freeze([
  'Pools', 'Contracts', 'Back to Pools', 'Back to Contracts', 'All pools', 'Pool pages', 'Contract pages', 'Contracts, 25 per page', 'Pools, 25 per page',
  'Pools hold two tokens so people can swap one for the other. The price comes from what is in them.',
  'Programs stored on the chain, such as liquidity pools, and who owns them.',
  'Price', 'XRS price', 'Liquidity', 'Pool fee', 'View pool', 'Contract', 'Kind', 'Owner', 'Status', 'Active', 'Inactive', 'Network',
  'Tokens', 'Share of supply', 'Created in', 'At the start of the chain', 'Registered keys', 'Registered addresses',
  'Pool', 'Details', 'Price over time', 'The price of 1 XRS in this pool after each change.',
  'Price after each change, newest first', 'Pool history', 'What happened', 'Time', 'Reserves after', 'Price after', 'Transaction',
  'Every change to what this pool holds, newest first.', 'Reserves changed', 'Pool created', 'Liquidity added', 'Trade', 'Earliest exact figures',
  'Contract state as the node reports it', 'This range could not be loaded.', 'Copy contract ID',
  'Loading…', 'Try again', 'The network could not be reached.',
  'Pools could not be loaded', 'Contracts could not be loaded', 'This contract could not be loaded', 'Contract not found',
  'No pools yet', 'No contracts yet', 'Liquidity pool', 'Post-quantum key registry', 'Time lock', 'Escrow',
  'Vesting', 'Shared wallet', 'Range', '7 days', '30 days', '90 days', 'All',
  'Use the left and right arrow keys to move between points. Press Escape to clear.', 'Launchpad',
  'Rebuilt from every confirmed trade in this pool.', 'Rebuilt from confirmed trades in this pool.', 'Past prices for this pool are not available.',
  // A pool's trades, the last 24 hours, and how far its history reaches; a launch contract's own page.
  'Trades', 'Into the pool', 'Out of the pool', 'Trades, 25 per page', 'Trade pages', 'No trades yet.',
  'No trades in the last 24 hours', 'No change in the pool in the last 24 hours', 'Trades are still being counted', 'Last recorded',
  'Past prices and trades for this pool are not available.',
  'Past prices and trades for this pool are being checked against the node\'s figures. They are shown here only if they match exactly.',
  'Price after each change, newest first. The Trades table below lists each one.',
  'The result of a newer trade is not known yet.', 'A later change to this pool cannot be worked out, so newer trades are not listed.',
  'Newer trades are shown once the node\'s figures for this pool confirm them.', 'Launch contract',
  ...TOKEN_TEXT,
]);

// ---- Exact amounts ----------------------------------------------------------------

/** A raw amount (a safe integer or a digit string up to u64) as BigInt; null for anything else. */
export function rawAmount(value) {
  if (typeof value === 'bigint') return value >= 0n && value <= U64_MAX ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value)) return null;
  const amount = BigInt(value);
  return amount <= U64_MAX ? amount : null;
}
const goodDecimals = value => Number.isInteger(value) && value >= 0 && value <= 18;
const pow10 = places => 10n ** BigInt(places);
const grouped = whole => whole.toLocaleString('en-US');

/**
 * A raw amount in whole tokens, in English digits ("2,466.055199338"). With `places`, it is
 * rounded half up to that many places and keeps them ("35.10"); an amount above zero that
 * would round to nothing reads "<0.01". Null when the amount or the decimals are unusable.
 */
export function unitsText(raw, decimals, {places = null} = {}) {
  const amount = rawAmount(raw);
  if (amount === null || !goodDecimals(decimals)) return null;
  const base = pow10(decimals);
  if (Number.isInteger(places) && places >= 0 && places < decimals) {
    const step = pow10(decimals - places), rounded = (amount + step / 2n) / step;
    if (rounded === 0n && amount > 0n) return '<' + (places ? '0.' + '0'.repeat(places - 1) + '1' : '1');
    const scale = pow10(places), whole = rounded / scale;
    return grouped(whole) + (places ? '.' + String(rounded % scale).padStart(places, '0') : '');
  }
  const whole = amount / base, fraction = decimals ? String(amount % base).padStart(decimals, '0').replace(/0+$/, '') : '';
  return grouped(whole) + (fraction ? '.' + fraction : '');
}

/**
 * How many of token B one whole token A is worth in a pool: "0.01423". Null when the reserves cannot say.
 * Written by ratioText() of token-value.mjs, the one writer of a pool price, so a pool's price reads the
 * same on its own page, on its token's page and in the Pools list.
 */
export function poolPriceText(reserveA, decimalsA, reserveB, decimalsB) {
  const a = rawAmount(reserveA), b = rawAmount(reserveB);
  if (a === null || b === null || a === 0n || !goodDecimals(decimalsA) || !goodDecimals(decimalsB)) return null;
  return ratioText(b * pow10(decimalsA), a * pow10(decimalsB));
}

/** The plain name of a contract kind as the node names it ("Swap" → "Liquidity pool"). */
export function contractKind(type) {
  if (typeof type !== 'string' || !type.trim() || type.length > 64) return {name: 'Contract', known: true};
  const key = type.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  if (Object.hasOwn(CONTRACT_KINDS, key)) return {name: CONTRACT_KINDS[key], known: true};
  // "TimeLockV2" → "Time lock v2": the node's own words, split and in sentence case.
  const words = clean(type, 64).replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/\s+/g, ' ').trim().toLowerCase();
  return words ? {name: words[0].toUpperCase() + words.slice(1), known: false} : {name: 'Contract', known: true};
}

/** A token's short name as the chain writes it ("xUSDC"), else its ID. */
export const symbolOf = (token, id = token?.token_id) => clean(token?.symbol, 20) || clean(token?.name, 40) || clean(String(id ?? ''), 64);

/** "wXRS / xUSDC" for a pool's two tokens. */
export function pairName(pool, tokens) {
  const find = id => tokens instanceof Map ? tokens.get(id) : null;
  return `${symbolOf(find(pool?.token_a), pool?.token_a)} / ${symbolOf(find(pool?.token_b), pool?.token_b)}`;
}

/** A pool record from the pools list or from a swap contract's state, in one shape; null when it is not one. */
export function poolShape(record, id = record?.pool_id) {
  const state = record?.state && typeof record.state === 'object' ? record.state : record;
  if (!state || typeof state.token_a !== 'string' || typeof state.token_b !== 'string') return null;
  const reserveA = rawAmount(state.reserve_a), reserveB = rawAmount(state.reserve_b);
  if (reserveA === null || reserveB === null) return null;
  return {id: typeof id === 'string' ? id : record?.contract_id ?? null, token_a: state.token_a, token_b: state.token_b, reserveA, reserveB,
    feeBps: Number.isInteger(state.fee_bps) && state.fee_bps >= 0 && state.fee_bps < 10_000 ? state.fee_bps : null,
    active: typeof record?.is_active === 'boolean' ? record.is_active : null};
}

/** Dollars for one whole XRS at a price sample (numerator / denominator in raw units), for drawing only. */
export function samplePrice(sample) {
  const n = rawAmount(sample?.numerator), d = rawAmount(sample?.denominator);
  if (n === null || d === null || d === 0n) return null;
  return Number(n * pow10(XRS_DECIMALS + 9 - DOLLAR_DECIMALS) / d) / 1e9;
}
/** Millionths of millionths of a dollar for one whole XRS at a sample: exact, for the money writer at 12 places. */
export function samplePicoDollars(sample) {
  const n = rawAmount(sample?.numerator), d = rawAmount(sample?.denominator);
  return n === null || d === null || d === 0n ? null : n * pow10(XRS_DECIMALS + 12 - DOLLAR_DECIMALS) / d;
}

/** Index of the last x at or before pixel `x` (the price that held at that moment); -1 when there is none. */
export function heldIndex(xs, x) {
  if (!Array.isArray(xs) || !xs.length || typeof x !== 'number' || !Number.isFinite(x)) return -1;
  let found = 0;
  for (let index = 0; index < xs.length; index++) { if (xs[index] <= x + 0.5) found = index; else break; }
  return found;
}

/**
 * True when nobody watched the pool between two samples and the price differs on either side,
 * so the change could have come at any moment in that stretch (the price history's gapBefore).
 */
export function unwatched(previous, next) {
  if (next?.gapBefore !== true) return false;
  const a = [rawAmount(previous?.numerator), rawAmount(previous?.denominator)], b = [rawAmount(next?.numerator), rawAmount(next?.denominator)];
  if ([...a, ...b].some(value => value === null) || a[1] === 0n || b[1] === 0n) return true;
  return a[0] * b[1] !== b[0] * a[1];
}

/** The runs of points the line is drawn through: a new run starts after each stretch nobody watched. */
function stepRuns(count, gaps) {
  const runs = [];
  for (let index = 0; index < count; index++) {
    if (!runs.length || Array.isArray(gaps) && gaps[index] === true) runs.push([index]); else runs.at(-1).push(index);
  }
  return runs;
}

/**
 * The level-then-jump path of a price that holds until it changes, ending level at `right`.
 * Where `gaps[i]` is true nobody saw the price between point i-1 and point i: the earlier level
 * ends at its own point and the line starts again at point i, so no price is drawn in between.
 */
export function stepPath(xs, ys, right, gaps = null) {
  if (!Array.isArray(xs) || !xs.length) return '';
  const px = value => Math.round(value * 10) / 10;
  const runs = stepRuns(xs.length, gaps);
  return runs.map((run, at) => {
    let path = `M${px(xs[run[0]])},${px(ys[run[0]])}`;
    for (const index of run.slice(1)) path += `H${px(xs[index])}V${px(ys[index])}`;
    return at === runs.length - 1 ? path + `H${px(Math.max(right, xs.at(-1)))}` : path;
  }).join('');
}

/** The shaded area under each run of the step line, down to `bottom`. */
export function stepArea(xs, ys, right, bottom, gaps = null) {
  if (!Array.isArray(xs) || !xs.length) return '';
  const px = value => Math.round(value * 10) / 10;
  const runs = stepRuns(xs.length, gaps);
  return runs.map((run, at) => {
    const last = at === runs.length - 1;
    if (!last && run.length < 2) return '';
    return stepPath(run.map(index => xs[index]), run.map(index => ys[index]), last ? right : xs[run.at(-1)]) + `V${px(bottom)}H${px(xs[run[0]])}Z`;
  }).join('');
}

// ---- The page ---------------------------------------------------------------------

/**
 * `tools`: {Link, useNavigate, useParams, useLocation, api, kit, network, storage, importModule,
 * fetchImpl, now}. Returns the page component. Its props: `view` ('tokens', 'token', 'pools',
 * 'contracts' or 'contract') and `Fallback` (the compiled view for the same address, drawn for
 * a view this module does not know).
 */
export function createMarketViews(React, tools = {}) {
  const h = React.createElement;
  const {Link = 'a', api = null, network = 'mainnet', storage = null, fetchImpl, now = () => Date.now()} = tools;
  const importModule = typeof tools.importModule === 'function' ? tools.importModule : specifier => import(specifier);
  const useParams = typeof tools.useParams === 'function' ? tools.useParams : () => ({});
  const useLocation = typeof tools.useLocation === 'function' ? tools.useLocation : () => null;
  const useNavigate = typeof tools.useNavigate === 'function' ? tools.useNavigate : () => null;
  const K = tools.kit || {};
  const {PageHeader, RecordHeader} = createPageKit(React, {Link, kit: K});
  const attempt = (run, fallback = null) => { try { return run() ?? fallback; } catch { return fallback; } };
  // Only words are looked up; a title made of parts (a slot template with a pool's link in it) is drawn as it is.
  const say = text => typeof text !== 'string' ? text : attempt(() => typeof K.t === 'function' ? K.t(text) : text, text);
  const useMoney = () => typeof K.useMoney === 'function' ? K.useMoney() : null;
  const fiat = props => typeof K.Fiat === 'function' ? h(K.Fiat, props) : null;
  const term = (id, text) => typeof K.Term === 'function' ? h(K.Term, {id}, text) : text;
  const nameTag = address => typeof K.NameTag === 'function' ? h(K.NameTag, {address}) : null;
  const link = (to, children, props = {}) => h(Link, {to, ...props}, children);
  // A figure stands alone and is never handed to the page translator.
  const figure = (text, props = {}) => h('span', {translate: 'no', ...props, className: 'market-num' + (props.className ? ' ' + props.className : '')}, text);
  const units = (raw, decimals, options) => { const text = unitsText(raw, decimals, options); return text === null ? '—' : localText(text); };
  const percent = fraction => percentText(fraction, numberLocale());
  const amount = (raw, decimals, symbol, options) => h('span', {className: 'market-amount', translate: 'no'},
    h('span', {className: 'market-num'}, units(raw, decimals, options)), symbol ? h('span', {className: 'market-unit'}, ' ' + symbol) : null);
  const blockLink = slot => link(`/block/${slot}`, `Block ${localCount(slot)}`);

  /**
   * The worth of a token amount in the reader's currency, for the two tokens the explorer can
   * price: wXRS at the XRS price and xUSDC as dollars. Nothing for any other token.
   */
  const priceable = (id, decimals) => id === NATIVE_TOKEN && decimals === XRS_DECIMALS || id === DOLLAR_TOKEN && goodDecimals(decimals);
  function worth(id, raw, decimals, props = {}) {
    const value = rawAmount(raw);
    if (value === null || !priceable(id, decimals)) return null;
    return id === NATIVE_TOKEN ? fiat({raw: String(value), ...props}) : fiat({usdMicros: String(value), decimals, ...props});
  }
  /** "1 XRS = $0.01423" (or "1 xUSDC = $1.00") in the reader's currency, or null when there is no price. */
  function unitPriceText(money, id, decimals, unit) {
    const value = attempt(() => id === NATIVE_TOKEN ? money?.unitPrice?.() : id === DOLLAR_TOKEN && goodDecimals(decimals)
      ? money?.fromUsdMicros?.(String(pow10(decimals)), {decimals}) : null);
    return value && typeof value.text === 'string' ? `1 ${unit} = ${value.text}` : null;
  }

  // ---- Reading -----------------------------------------------------------------------

  /** Runs `read` for `key` and again on retry: {status: 'loading'|'ready'|'error', value, error}. */
  function useRead(read, key) {
    const [state, setState] = React.useState({status: 'loading', key, value: null});
    const [turn, setTurn] = React.useState(0);
    React.useEffect(() => {
      let alive = true;
      setState({status: 'loading', key, value: null});
      Promise.resolve().then(read).then(
        value => { if (alive) setState({status: 'ready', key, value}); },
        error => { if (alive) setState({status: 'error', key, value: null, error}); });
      return () => { alive = false; };
    }, [key, turn]);
    // A new address shows its own loading line at once, not the last page's record.
    const shown = state.key === key ? state : {status: 'loading', key, value: null};
    return [shown, () => setTurn(value => value + 1)];
  }
  const settled = promise => Promise.resolve().then(() => promise).then(value => ({ok: true, value}), () => ({ok: false, value: null}));
  const list = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object' && !Array.isArray(row)) : null;
  const tokenMap = rows => new Map((list(rows) || []).filter(row => typeof row.token_id === 'string').map(row => [row.token_id, row]));
  const decimalsOf = (tokens, id) => { const value = tokens.get(id)?.decimals; return goodDecimals(value) ? value : null; };

  const loading = () => h('div', {className: 'view-loading', role: 'status'}, h('span', {className: 'loading-circle', 'aria-hidden': 'true'}), h('span', null, 'Loading…'));
  const failed = (title, retry, error = null) => error?.code === 'TOO_MANY'
    ? h('section', {className: 'history-state'}, h('h2', null, 'Too many to list here. Open a token or pool by its ID.'))
    : h('section', {className: 'history-state', role: 'alert'}, h('h2', null, title),
    h('p', null, 'The network could not be reached.'), h('button', {type: 'button', onClick: retry}, 'Try again'));
  const empty = title => h('section', {className: 'history-state'}, h('h2', null, title));
  const page = (view, ...children) => h('main', {className: 'history-view market-view market-' + view}, ...children);

  // ---- Tokens and one token (token-views.mjs) -------------------------------------------

  // The token pages draw a pool's past prices with this module's chart (PoolChart, below).
  // They write a pool's last 24 hours beside a token's price with PoolDay, below.
  const tokenViews = createTokenViews(React, {...tools, PoolChart, PoolDay, PoolVolume});
  const {PoolTable, Pager, cursorPaging, exactToken, useMeta, useFocusAfter, pairPart, pairName: pairOf, sideName, sideNames, translated,
    launchSection, moveAmount, walletLink, contractLink, coinArt, pairArt} = tokenViews.parts;
  const tokenPages = {TokensView: tokenViews.TokensView, TokenView: tokenViews.TokenView};

  function fact(label, value, key) {
    return h('div', {key: key ?? (typeof label === 'string' ? label : undefined), className: 'market-fact'}, h('dt', null, label), h('dd', null, value));
  }

  function PoolVolume() {
    const [state, setState] = React.useState({loading: true});
    const [period, setPeriod] = React.useState('day');
    React.useEffect(() => {
      let alive = true, timer, controller;
      const read = async () => {
        controller = new AbortController();
        const abort = setTimeout(() => controller.abort(), 6500);
        try {
          const res = await (fetchImpl ?? globalThis.fetch)('/.netlify/functions/market-volume',
            {credentials: 'omit', redirect: 'error', signal: controller.signal});
          if (!res.ok) throw new Error();
          const v = await res.json();
          if (!volumeShape(v, now())) throw new Error();
          if (alive) setState(old => old.stats?.slot > v.slot ? {stats: old.stats, delayed: true} : {stats: v});
        } catch { if (alive) setState(old => ({stats: old.stats, delayed: true})); }
        finally {
          clearTimeout(abort);
          if (alive) {
            timer = setTimer(read, 300000);
            timer?.unref?.();
          }
        }
      };
      void read();
      return () => { alive = false; controller?.abort(); if (timer != null) clearTimer(timer); };
    }, []);
    const {stats} = state, time = now();
    const expired = stats && !validVolume(stats, time);
    const delayed = stats && (state.delayed || time - stats.as_of_ms > VOLUME_DELAY);
    // Cross the two age limits even between polls or after a suspended tab
    // resumes. Changing the displayed age never starts a network request.
    React.useEffect(() => {
      if (!stats || expired) return;
      const redraw = () => setState(old => ({...old}));
      const threshold = delayed ? VOLUME_EXPIRY : VOLUME_DELAY + 1;
      const timer = setTimer(redraw, Math.max(0, stats.as_of_ms + threshold - now()));
      timer?.unref?.();
      doc?.addEventListener?.('visibilitychange', redraw);
      return () => { clearTimer(timer); doc?.removeEventListener?.('visibilitychange', redraw); };
    }, [stats?.as_of_ms, delayed, expired]);
    const current = !expired && stats?.[period];
    const toggle = (id, label) => h('button', {type: 'button', 'aria-pressed': period === id,
      onClick: () => setPeriod(id)}, label);
    const value = (raw, places, unit) => {
      const n = BigInt(raw), scale = 10n ** BigInt(places);
      const whole = grouped(n / scale), rest = String(n % scale).padStart(places, '0').replace(/0+$/, '');
      const exact = localText(whole + (rest ? '.' + rest : ''));
      return h('span', {className: 'market-vol-value', translate: 'no'}, figure(exact), h('span', {className: 'market-unit'}, unit));
    };
    const pair = (title, a, b, volume = false) => h('div', null, h('dt', {className: 'market-label'}, title),
      h('dd', null, volume ? fiat({usdMicros:b, decimals:6, className:'market-vol-cash', fallback:null}) : null,
        value(a, 9, 'XRS'), value(b, 6, 'xUSDC')));
    const stamp = current && figure(new Date(period === 'day' ? stats.day_end_ms : stats.as_of_ms).toLocaleString(numberLocale(),
      {dateStyle: 'medium', timeStyle: 'short'}));
    const dayLabel = delayed ? new Intl.NumberFormat(numberLocale(), {style: 'unit', unit: 'hour', unitDisplay: 'long'}).format(24)
      : say('Last 24 hours');
    return h('section', {className: 'market-card market-volume', 'aria-labelledby': 'pool-volume-heading'},
      h('div', {className: 'market-vol-head'},
        h('h2', {id: 'pool-volume-heading', className: 'market-section-title'}, say('Volume and fees'),
          h('span', {className: 'market-id', translate: 'no'}, 'XRS / xUSDC')),
        !expired && h('div', {className: 'market-vol-period'}, toggle('day', dayLabel), toggle('all', say('All time')))),
      !current ? h('p', {className:'market-quiet', role:'status'}, say(state.loading ? 'Loading…' : expired ? 'Trades are still being counted' : 'Unavailable')) :
        h('div', null,
          delayed && h('p', {className: 'market-quiet market-vol-date', role: 'status'},
            say('Last recorded'), ' ', stamp, ' · ', blockLink(stats.slot)),
          h('dl', {className:'market-vol-columns'},
            pair(say('Swap volume'), current.xrs_raw, current.xusdc_raw, true),
            pair(say('Pool fees earned'), current.fee_xrs_raw, current.fee_xusdc_raw),
            h('div', null, h('dt', {className: 'market-label'}, say('Trades')),
              h('dd', null, figure(localCount(current.trades), {className: 'market-vol-count'})))),
          !delayed && h('p', {className: 'market-quiet market-vol-date'},
            say('Verified through'), ' ', blockLink(stats.slot), ' · ', stamp)));
  }

  // ---- Pools -------------------------------------------------------------------------

  /** The price, the liquidity and the fee of one pool, as the boxes of the Pools list and of a pool's page show them. */
  function poolFigures(pool, tokens, money, {headingLevel = 'h3'} = {}) {
    const a = tokens.get(pool.token_a), b = tokens.get(pool.token_b);
    const decimalsA = decimalsOf(tokens, pool.token_a), decimalsB = decimalsOf(tokens, pool.token_b);
    const symbolA = sideName(pool.token_a, tokens), symbolB = sideName(pool.token_b, tokens);
    const ratio = decimalsA === null || decimalsB === null ? null : poolPriceText(pool.reserveA, decimalsA, pool.reserveB, decimalsB);
    // Each symbol is its own isolate, so one written right to left never carries the "=" or the figure with it.
    const poolSays = ratio === null ? null : h('span', null, '1 ', h('bdi', null, symbolA), ' = ', localText(ratio), ' ', h('bdi', null, symbolB));
    // The XRS price pool is priced the way the rest of the site prices XRS; the total is both sides at its own price.
    const pricePool = pool.id === PRICE_POOL && pool.token_a === NATIVE_TOKEN && pool.token_b === DOLLAR_TOKEN && decimalsA === XRS_DECIMALS && decimalsB !== null;
    const said = pricePool ? unitPriceText(money, NATIVE_TOKEN, XRS_DECIMALS, 'XRS') : null;
    const label = (id, text) => h(headingLevel, {className: 'market-label'}, id ? term(id, text) : text);
    const side = (id, raw, decimals, symbol) => h('li', {className: 'market-side'},
      decimals === null ? figure('—') : amount(raw, decimals, symbol), worth(id, raw, decimals, {className: 'fiat-secondary market-worth'}));
    return [
      h('div', {key: 'price', className: 'market-box'},
        label(pricePool ? 'xrs-price' : null, pricePool ? 'XRS price' : 'Price'),
        h('p', {className: 'market-figure-mid', translate: 'no'}, said ?? poolSays ?? '—'),
        said && poolSays ? h('p', {className: 'market-rate', translate: 'no'}, poolSays) : null),
      h('div', {key: 'liquidity', className: 'market-box'},
        label('liquidity', 'Liquidity'),
        pricePool ? h('p', {className: 'market-figure-mid'}, fiat({usdMicros: String(pool.reserveB * 2n), decimals: decimalsB, className: 'market-worth-total', fallback: null})) : null,
        h('ul', {className: 'market-sides'}, side(pool.token_a, pool.reserveA, decimalsA, symbolA), side(pool.token_b, pool.reserveB, decimalsB, symbolB))),
      h('div', {key: 'fee', className: 'market-box'},
        label('pool-fee', 'Pool fee'),
        h('p', {className: 'market-figure-mid'}, figure(percent(feeFraction(pool.feeBps))))),
    ];
  }

  /** Symbols and decimals of the tokens of some pools: one read each that is not known yet, at most 3 at a time; empty when it fails. */
  // Symbols and decimals of the tokens of some pools come after the rows are drawn (useMeta of token-views.mjs): the
  // network's own two from the bundle at once, the others from one tokenMeta() read, whose misses are final.
  const queryOf = () => tokensQuery(attempt(() => useLocation()?.search, '') ?? '');

  /**
   * The XRS / xUSDC price pool's own box (Mainnet, first page), then every pool, 25 per page. The rows
   * are drawn as soon as the page of pools arrives; their tokens' symbols and decimals fill in after.
   */
  function PoolsView() {
    const money = useMoney();
    const {after} = queryOf();
    const [state, retry] = useRead(async () => {
      const [result, price] = await Promise.all([api.page('pools', {limit: 25, after}),
        after === null && network === 'mainnet' ? settled(api.poolState(PRICE_POOL, {optional: true})) : Promise.resolve(null)]);
      const pools = (list(result?.rows) || []).map(record => poolRow(record)).filter(Boolean);
      const pricePool = price?.ok && price.value ? poolShape(price.value, PRICE_POOL) : null;
      return {result, pools, pricePool};
    }, 'pools:' + (after ?? ''));
    const ready = state.status === 'ready' ? state.value : null;
    const meta = useMeta(ready ? [...ready.pools.flatMap(pool => [pool.token_a, pool.token_b]), ...(ready.pricePool ? [ready.pricePool.token_a, ready.pricePool.token_b] : [])] : []);
    useFocusAfter('market-all-pools', Boolean(ready), after);
    const paging = ready ? cursorPaging('pools', {after, result: ready.result, path: '/pools'}) : null;
    const total = Number.isSafeInteger(ready?.result?.total) ? ready.result.total : null;
    const card = ready?.pricePool ? (() => {
      const pool = ready.pricePool, to = `/contract/${encodeURIComponent(pool.id)}`, name = pairName(pool, meta);
      return h('article', {className: 'market-card market-pool', 'aria-label': name},
        h('div', {className: 'market-pool-head'},
          h('div', {className: 'market-pool-name'},
            h('h2', {className: 'market-pool-title'}, link(to, h('span', {translate: 'no', dir: 'auto'}, pairArt(pool), name), {state: {from: 'pools'}})),
            h('code', {className: 'market-id', translate: 'no'}, pool.id)),
          link(to, 'View pool', {className: 'market-action', state: {from: 'pools'}})),
        h('div', {className: 'market-boxes'}, ...poolFigures(pool, meta, money)));
    })() : null;
    return page('pools',
      h(PageHeader, {title: 'Pools', hint: 'pool', lede: 'Pools hold two tokens so people can swap one for the other. The price comes from what is in them.'}),
      state.status === 'loading' ? loading() : state.status === 'error' ? failed('Pools could not be loaded', retry, state.error) : h(React.Fragment ?? 'div', null,
        card,
        card && network === 'mainnet' ? h(PoolVolume) : null,
        h('section', {className: 'market-section', 'aria-labelledby': 'market-all-pools'},
          h('h2', {className: 'market-section-title', id: 'market-all-pools', tabIndex: -1}, 'All pools'),
          !ready.pools.length && after === null ? empty('No pools yet') : h(React.Fragment ?? 'div', null,
            h('div', {className: 'market-hints', role: 'status'},
              paging.pageNumber !== null ? h('span', null, `Page ${localCount(paging.pageNumber)}`) : null,
              total !== null ? h('span', null, `Pools: ${localCount(total)}`) : null),
            // A cursor Testnet's whole list does not hold has no page after it: the pager says so, over no empty table.
            ready.pools.length ? h(PoolTable, {pools: ready.pools, meta}) : null,
            h(Pager, {label: 'Pool pages', ...paging})))));
  }

  // ---- Contracts ---------------------------------------------------------------------

  /**
   * Who owns a contract: the network, the launchpad (every graduated launch pool's owner is "__launchpad_pool__"),
   * a wallet (linked), or any other name the node gives, written out as it is with no link: only a wallet address
   * has a wallet page.
   */
  function owner(value) {
    if (value === 'protocol') return h('span', {className: 'market-owner-network'}, 'Network');
    if (value === '__launchpad_pool__') return h('span', {className: 'market-owner-network'}, 'Launchpad');
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) return figure('—');
    if (!isAddress(value)) return h('span', {translate: 'no', title: value, className: 'market-owner-name'}, value);
    return h('span', {className: 'market-owner'},
      link(`/account/${value}`, h('span', {translate: 'no', title: value}, shortIdentifier(value)), {className: 'market-address'}), nameTag(value));
  }
  const status = active => active === true ? h('span', {className: 'market-status is-active'}, 'Active')
    : active === false ? h('span', {className: 'market-status is-inactive'}, 'Inactive') : figure('—');
  const kindText = type => { const kind = contractKind(type); return h('span', kind.known ? {} : {translate: 'no'}, kind.name); };
  const typeOf = contract => contract?.raw_contract_type ?? contract?.type ?? contract?.contract_type;

  /**
   * Every contract, 25 per page. A pool on this page is named by its pair when the first page of pools (the same 25
   * the Pools list reads) holds it; the whole list of pools is never read.
   */
  function ContractsView() {
    const {after} = queryOf();
    const [state, retry] = useRead(async () => {
      const [result, pools] = await Promise.all([api.page('contracts', {limit: 25, after}), settled(api.page('pools', {limit: 25, optional: true}))]);
      const contracts = (list(result?.rows) || []).filter(row => typeof (row.contract_id ?? row.id) === 'string');
      const here = new Set(contracts.map(row => row.contract_id ?? row.id));
      const named = new Map((list(pools.ok ? pools.value?.rows : null) || []).map(pool => poolShape(pool)).filter(pool => pool && here.has(pool.id)).map(pool => [pool.id, pool]));
      return {result, contracts, pools: named};
    }, 'contracts:' + (after ?? ''));
    const ready = state.status === 'ready' ? state.value : null;
    // The rows are drawn at once; the pools' symbols fill in when their one read lands.
    const tokens = useMeta(ready ? [...ready.pools.values()].flatMap(pool => [pool.token_a, pool.token_b]) : []);
    const rows = ready ? ready.contracts : [];
    const paging = ready ? cursorPaging('contracts', {after, result: ready.result, path: '/contracts'}) : null;
    return page('contracts',
      h(PageHeader, {title: 'Contracts', hint: 'contract', lede: 'Programs stored on the chain, such as liquidity pools, and who owns them.'}),
      state.status === 'loading' ? loading() : state.status === 'error' ? failed('Contracts could not be loaded', retry, state.error) : !rows.length && after === null ? empty('No contracts yet') :
        h(React.Fragment ?? 'div', null,
          paging.pageNumber !== null && paging.pageNumber > 1 ? h('div', {className: 'market-hints', role: 'status'}, h('span', null, `Page ${localCount(paging.pageNumber)}`)) : null,
          !rows.length ? null : h('div', {className: 'history-table-wrap market-table-wrap'},
            h('table', {className: 'history-table market-table market-contracts'},
              h('caption', {className: 'sr-only'}, 'Contracts, 25 per page'),
              h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'Contract'), h('th', {scope: 'col'}, 'Kind'),
                h('th', {scope: 'col'}, term('contract-owner', 'Owner')), h('th', {scope: 'col'}, 'Status'))),
              h('tbody', null, ...rows.map(row => {
                const id = row.contract_id ?? row.id, pool = ready.pools.get(id);
                const readable = /^[A-Za-z0-9_-]{1,128}$/.test(id);
                return h('tr', {key: id},
                  h('td', {'data-label': 'Contract', className: 'market-token-cell'},
                    readable ? link(`/contract/${encodeURIComponent(id)}`, h('code', {translate: 'no', title: id}, id), {className: 'market-contract-link', state: {from: 'contracts'}})
                      : h('code', {className: 'market-id is-odd', translate: 'no'}, id),
                    pool ? h('span', {className: 'market-quiet', translate: 'no'}, pairArt(pool), pairOf(pool, tokens)) : null),
                  h('td', {'data-label': 'Kind'}, kindText(typeOf(row))),
                  h('td', {'data-label': 'Owner'}, owner(row.owner)),
                  h('td', {'data-label': 'Status'}, status(row.is_active)));
              })))),
          h(Pager, {label: 'Contract pages', ...paging})));
  }

  // ---- One contract ------------------------------------------------------------------

  function ContractView() {
    const money = useMoney();
    const id = String(useParams()?.id ?? '');
    const from = attempt(() => useLocation()?.state?.from);
    const [state, retry] = useRead(async () => {
      // A contract the node says it does not hold is not found; only a failure to answer is retried.
      const answer = await Promise.resolve().then(() => api.contract(id)).catch(error => { if (notHeld(error)) return null; throw error; });
      const contract = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer : null;
      const swap = contract?.contract_type === 'swap' ? poolShape(contract, id) : null;
      // A launch contract: its progress from this same answer, and the token it made by one exact read.
      const launch = !swap && contract ? attempt(() => launchState(id, contract)) : null;
      // The pool's two tokens, each by the exact one-read lookup: their symbols, decimals and supply.
      const wanted = swap ? [swap.token_a, swap.token_b] : launch?.tokenId ? [launch.tokenId] : [];
      const tokens = await Promise.all(wanted.map(token => settled(exactToken(token, {optional: true}))));
      return {contract, swap: swap ? {...swap, active: typeof contract.is_active === 'boolean' ? contract.is_active : null} : null, launch,
        tokens: tokenMap(tokens.filter(read => read.ok).map(read => read.value))};
    }, 'contract:' + id);
    const ready = state.status === 'ready' ? state.value : null;
    const swap = ready?.swap ?? null;
    const history = usePriceHistory(Boolean(swap) && id === PRICE_POOL && network === 'mainnet');
    // Whether the archive serves its launch-day routes: a pool's page then lists its trades.
    const launchDayOn = useLaunchDayRoutes(Boolean(swap));
    const tradesCursor = attempt(() => new URLSearchParams(useLocation()?.search ?? '').get('trades'));
    const cursor = typeof tradesCursor === 'string' && TRADES_CURSOR.test(tradesCursor) ? tradesCursor : null;
    // A pool came from the Pools list unless the reader came from Contracts.
    const fromPools = from === 'pools' || from !== 'contracts' && Boolean(swap);
    const back = fromPools ? {to: '/pools', label: 'Back to Pools'} : {to: '/contracts', label: 'Back to Contracts'};
    if (!ready) return page('contract', h(RecordHeader, {back, icon: 'contract', title: 'Contract', id, copyLabel: 'Copy contract ID'}),
      state.status === 'loading' ? loading() : failed('This contract could not be loaded', retry));
    if (!ready.contract) return page('contract', h(RecordHeader, {back, icon: 'contract', title: 'Contract', id, copyLabel: 'Copy contract ID'}), empty('Contract not found'));
    const {contract, tokens} = ready, kind = contractKind(typeOf(contract));
    // A pool is named by its pair: a hidden token by its ID, and a copied, shared or mark-word symbol with its ID after it.
    // The pair fills its own place in the words, so a translation moves "pool" and never the symbols.
    const title = swap ? translated('{pair} pool', {pair: pairOf(swap, tokens)}) : kind.name;
    const created = Number.isSafeInteger(contract.created_slot) && contract.created_slot >= 0 ? contract.created_slot : null;
    const details = [
      fact('Kind', swap ? term('pool', 'Liquidity pool') : kindText(typeOf(contract)), 'kind'),
      fact(term('contract-owner', 'Owner'), owner(contract.owner), 'owner'),
      swap ? fact('Tokens', h('span', {className: 'market-stack'}, ...[swap.token_a, swap.token_b].map(token =>
        // The symbol it shows is the link's name, so a reader hears it and a voice user can say it.
        h('span', {key: token}, link(`/token/${encodeURIComponent(token)}`, pairPart(token, tokens))))), 'tokens') : null,
      swap ? fact('Share of supply', h('span', {className: 'market-stack'}, ...[[swap.token_a, swap.reserveA], [swap.token_b, swap.reserveB]].map(([token, held]) => {
        const share = shareFraction(held, tokens.get(token)?.current_supply);
        return h('span', {key: token, className: 'market-share'}, pairPart(token, tokens), ' ', figure(percent(share)));
      })), 'share') : null,
      created !== null ? fact('Created in', created > 0 ? blockLink(created) : 'At the start of the chain', 'created') : null,
      fact('Status', status(contract.is_active), 'status'),
      ...registryFacts(contract),
    ];
    const live = swap ? {reserve_a: String(swap.reserveA), reserve_b: String(swap.reserveB), ...(contract.stale === true ? {stale: true} : {})} : null;
    const decimals = swap ? {a: decimalsOf(tokens, swap.token_a), b: decimalsOf(tokens, swap.token_b)} : null;
    const sides = swap ? sideNames({token_a: swap.token_a, token_b: swap.token_b}, tokens) : null;
    // A launch contract: the Launch card first, then its facts. Its figures, when they are a copy the site kept, say when
    // the node was read for them.
    const launch = ready.launch;
    const art = swap ? pairArt(swap)
      : launch?.tokenId === 'lp_' + id && tokens.has(launch.tokenId) ? coinArt(launch.tokenId) : null;
    const launchCard = launch ? launchSection({launch, token: launch.tokenId ? tokens.get(launch.tokenId) ?? null : null,
      decimals: launch.tokenId ? decimalsOf(tokens, launch.tokenId) : null}, {selfContract: true, tokenLine: true,
      updated: contract.stale === true && Number.isSafeInteger(contract.observedAtMs) ? contract.observedAtMs : null}) : null;
    return page('contract',
      h(RecordHeader, {back, icon: swap ? 'pool' : 'contract', art, title, id, copyLabel: 'Copy contract ID'}),
      swap ? h('div', {className: 'market-cards'},
        h('section', {className: 'market-card market-lead', 'aria-label': 'Pool'}, h('div', {className: 'market-boxes is-stacked'}, ...poolFigures(swap, tokens, money, {headingLevel: 'h2'}))),
        h('section', {className: 'market-card', 'aria-label': 'Details'}, h('dl', {className: 'market-facts'}, ...details)))
        : h('div', {className: 'market-cards'}, launchCard, h('section', {className: 'market-card', 'aria-label': 'Details'}, h('dl', {className: 'market-facts'}, ...details)),
          registryAddresses(contract)),
      swap && id === PRICE_POOL && network === 'mainnet' ? h(PoolVolume) : null,
      // The XRS / xUSDC pool keeps its recorded history. With the archive's launch-day routes its trades take the place of
      // the table of changes, which comes back only when the trades cannot be read. While the archive is still asked
      // whether it lists them (`pending`), a loading line holds their place, so the table is never drawn and then taken away.
      swap && id === PRICE_POOL ? h(PoolHistory, {history, swap, tokens, money, trades: launchDayOn !== false && network === 'mainnet' && tools.history
        ? {poolId: id, cursor, live, decimals, sides, pending: launchDayOn !== true} : null}) : null,
      // Any other pool's prices are rebuilt by the archive, where it answers. Its events (up to 500 a read) are in the
      // chart's own table view; with the launch-day routes the chart, one line on how far they reach, the last 24 hours
      // and the trades form one block. While the archive is still being asked, nothing is drawn.
      swap && id !== PRICE_POOL && launchDayOn === false ? h(PoolChart, {key: 'chart:' + id, poolId: id, base: 'a', createdSlot: created, live, decimals,
        names: {base: sides.a, quote: sides.b}}) : null,
      swap && id !== PRICE_POOL && launchDayOn === true ? h(PoolBlock, {key: 'block:' + id, poolId: id, createdSlot: created, live, decimals, sides, swap, tokens, cursor}) : null,
      rawState(contract));
  }

  /**
   * Whether the archive serves its launch-day routes and fields (the history client's servesLaunchDayRoutes()): null while it is
   * asked, then true or false. False on Testnet, without the archive, and for a client that cannot say.
   */
  function useLaunchDayRoutes(enabled = true) {
    const client = network === 'mainnet' && tools.history && typeof tools.history.servesLaunchDayRoutes === 'function' ? tools.history : null;
    const [value, setValue] = React.useState(() => {
      if (!client) return false;
      const known = attempt(() => typeof client.launchDayRoutesKnown === 'function' ? client.launchDayRoutesKnown() : null);
      return known === true || known === false ? known : null;
    });
    React.useEffect(() => {
      if (!client || !enabled) return undefined;
      let alive = true;
      Promise.resolve().then(() => client.servesLaunchDayRoutes()).then(open => open === true, () => false).then(open => { if (alive) setValue(open); });
      return () => { alive = false; };
    }, [enabled]);
    return client ? value : false;
  }

  // The key registry: how many keys it holds and whose they are, when the node reports them.
  const registry = contract => { const state = contract?.state; return state && typeof state === 'object' && state.PqKeys && typeof state.PqKeys === 'object' ? state.PqKeys : null; };
  function registryFacts(contract) {
    const keys = registry(contract);
    return keys && Number.isSafeInteger(keys.total_registered) && keys.total_registered >= 0 ? [fact('Registered keys', figure(localCount(keys.total_registered)), 'registered')] : [];
  }
  function registryAddresses(contract) {
    const keys = registry(contract)?.keys;
    const addresses = keys && typeof keys === 'object' ? Object.keys(keys).filter(address => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)).slice(0, 100) : [];
    if (!addresses.length) return null;
    return h('section', {className: 'market-card', 'aria-label': 'Registered addresses'},
      h('h2', {className: 'market-label'}, 'Registered addresses'),
      h('ul', {className: 'market-list'}, ...addresses.map(address => h('li', {key: address},
        link(`/account/${address}`, h('span', {translate: 'no', title: address}, shortIdentifier(address)), {className: 'market-address'}), nameTag(address)))));
  }

  // Everything the node reports, for those who want it, closed until opened. Long runs of key bytes stay on one line each.
  function rawState(contract) {
    const text = attempt(() => JSON.stringify(contract?.state ?? contract, (key, value) => typeof value === 'bigint' ? String(value) : value, 2)
      .replace(/\[\s*(-?\d+(?:,\s*-?\d+)*)\s*\]/g, (whole, inner) => '[' + inner.split(/,\s*/).join(', ') + ']'), '');
    if (!text) return null;
    return h('details', {className: 'market-raw'}, h('summary', null, 'Contract state as the node reports it'), h('pre', {translate: 'no'}, text));
  }

  // ---- Price history -----------------------------------------------------------------

  // The history module and the chart kit arrive together the first time a pool page needs them.
  let historyTools = null;
  const loadHistoryTools = () => historyTools ??= Promise.all([importModule('./price-history.mjs'), importModule('./charts.mjs')])
    .then(([history, charts]) => {
      if (typeof history?.createPriceHistory !== 'function' || typeof charts?.createCharts !== 'function' || typeof charts?.lineLayout !== 'function') throw new Error('Price history unavailable');
      // The archive's client, on Mainnet, rebuilds any pool's prices; without it only the XRS / xUSDC history is drawn.
      const store = history.createPriceHistory({...(typeof fetchImpl === 'function' ? {fetchImpl} : {}), now, storage,
        ...(network === 'mainnet' && tools.history ? {historyClient: tools.history} : {})});
      return {store, charts, priceAt: typeof history.priceAt === 'function' ? history.priceAt : null, kit: charts.createCharts(React, {t: say, locale: numberLocale, now})};
    }).catch(error => { historyTools = null; throw error; });

  /**
   * {status: 'off'|'loading'|'ready'|'absent'|'failed', range, value, tools, setRange, retry}.
   * 'absent': the first read gave nothing, so the page is drawn without this part.
   * 'failed': a later range could not be read; the frame says so and offers another try.
   */
  function usePriceHistory(enabled) {
    const [range, setRange] = React.useState('all'), [turn, setTurn] = React.useState(0);
    const [state, setState] = React.useState({status: enabled ? 'loading' : 'off', value: null, tools: null, seen: false});
    React.useEffect(() => {
      if (!enabled) { setState({status: 'off', value: null, tools: null, seen: false}); return undefined; }
      let alive = true;
      setState(previous => ({...previous, status: 'loading'}));
      loadHistoryTools().then(made => Promise.resolve(made.store.load(range)).then(value => ({made, value})))
        .then(({made, value}) => { if (!alive) return; setState(previous => value && Array.isArray(value.samples) && value.samples.length
          ? {status: 'ready', value, tools: made, seen: true} : {...previous, status: previous.seen ? 'failed' : 'absent', tools: made}); },
        () => { if (alive) setState(previous => ({...previous, status: previous.seen ? 'failed' : 'absent'})); });
      return () => { alive = false; };
    }, [enabled, range, turn]);
    return {...state, range, setRange, retry: () => setTurn(value => value + 1)};
  }

  function PoolHistory({history, swap, tokens, money, trades = null}) {
    // The pool's trades, when the archive lists them: asked at once, beside the recorded history. Until that read settles
    // a loading line holds their place. The first settled answer decides for the whole visit: one that can be listed
    // draws Trades; any other (still being counted, refused, unreadable) brings the table of changes back in its place,
    // is not asked again, and is never swapped for Trades later.
    const choice = React.useRef(null);
    const pending = trades?.pending === true;
    const tradeRead = useTrades(trades?.poolId ?? null, trades?.cursor ?? null, Boolean(trades) && !pending, {retry: choice.current === 'trades'});
    const listed = Boolean(trades) && tradesShown(tradeRead, null, {alone: true});
    if (choice.current === null && trades && !pending && tradeRead.status !== 'loading') choice.current = listed ? 'trades' : 'history';
    const withTrades = Boolean(trades) && choice.current !== 'history' && (pending || tradeRead.status === 'loading' || tradeRead.status === 'waiting' || listed);
    const tradesPart = !withTrades ? null : pending || tradeRead.status === 'loading' ? h('section', {className: 'market-section market-trades-section'}, loading())
      : h(TradesSection, {read: tradeRead, poolId: trades.poolId, cursor: tradeRead.first ? null : trades.cursor, swap, tokens, decimals: trades.decimals, sides: trades.sides,
        ending: tradeRead.status === 'ready' ? endingOf(null, trades.live, tradeRead.value, {alone: true, first: !trades.cursor || tradeRead.first}) : null});
    if (!history || history.status === 'off' || history.status === 'absent' || !history.tools && history.status !== 'loading')
      return tradesPart;
    if (!history.tools) return h('section', {className: 'market-section'}, loading());
    const C = history.tools.kit, value = history.value, samples = value ? [...value.samples] : [];
    const decimalsA = decimalsOf(tokens, swap.token_a), decimalsB = decimalsOf(tokens, swap.token_b);
    const symbolA = symbolOf(tokens.get(swap.token_a), swap.token_a), symbolB = symbolOf(tokens.get(swap.token_b), swap.token_b);
    // A price in the reader's currency, with enough places to mean something; the pool's own words without a price.
    const priceIn = (sample, significant) => {
      const picos = samplePicoDollars(sample);
      const said = picos === null ? null : attempt(() => money?.fromUsdMicros?.(String(picos), {decimals: 12, minSignificant: significant})?.text);
      if (typeof said === 'string') return said;
      const ratio = decimalsA === null || decimalsB === null ? null : poolPriceText(sample.reserveA, decimalsA, sample.reserveB, decimalsB);
      return ratio === null ? '—' : `${localText(ratio)} ${symbolB}`;
    };
    const priceText = sample => priceIn(sample, 4);
    const what = sample => sample.event && Object.hasOwn(EVENTS, sample.event) ? EVENTS[sample.event] : 'Reserves changed';
    const ranges = RANGES.map(([key, label]) => ({key, label}));
    const changes = samples.filter(sample => sample.kind === 'change').reverse();
    const frame = h(C.ChartFrame, {title: 'Price over time', level: 2, className: 'market-frame', summary: 'The price of 1 XRS in this pool after each change.',
      ranges, range: history.range, onRange: key => history.setRange(key),
      table: value ? {caption: withTrades ? 'Price after each change, newest first. The Trades table below lists each one.' : 'Price after each change, newest first', total: samples.length,
        columns: [{key: 'time', label: 'Time', format: row => formatDateTime(row.timeMs)}, {key: 'price', label: 'Price', numeric: true, format: priceText},
          {key: 'what', label: 'What happened', format: row => row.kind === 'change' ? say(what(row)) : '—'}],
        rows: [...samples].reverse().map((row, index) => ({...row, key: String(row.slot) + ':' + index}))} : null},
      history.status === 'loading' ? loading()
        : history.status === 'failed' ? h('div', {className: 'history-state', role: 'alert'}, h('p', null, 'This range could not be loaded.'),
          h('button', {type: 'button', onClick: history.retry}, 'Try again'))
        : h(PriceSteps, {value, charts: history.tools.charts, priceAt: history.tools.priceAt, priceText, tickText: tick => axisText(tick, sample => priceIn(sample, 2))}));
    return h('div', {className: 'market-history'}, frame,
      withTrades ? tradesPart
        : history.status === 'ready' && changes.length ? historyTable(changes, {decimalsA, decimalsB, symbolA, symbolB, priceText, what}) : null);
  }

  /** "Pool history": every change to what the pool holds, newest first, with the reserves and the price after it. */
  function historyTable(changes, {decimalsA, decimalsB, symbolA, symbolB, priceText, what}) {
    return h('section', {className: 'market-section'},
      h('h2', {className: 'market-section-title'}, 'Pool history'),
      h('p', {className: 'market-section-lede'}, 'Every change to what this pool holds, newest first.'),
      h('div', {className: 'history-table-wrap market-table-wrap'},
        h('table', {className: 'history-table market-table market-events'},
          h('caption', {className: 'sr-only'}, 'Pool history'),
          h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'Time'), h('th', {scope: 'col'}, 'What happened'),
            h('th', {scope: 'col', className: 'is-numeric'}, term('reserves', 'Reserves after')), h('th', {scope: 'col', className: 'is-numeric'}, 'Price after'),
            h('th', {scope: 'col'}, 'Transaction'))),
          h('tbody', null, ...changes.map((sample, index) => h('tr', {key: String(sample.slot) + ':' + index},
            h('td', {'data-label': 'Time'}, formatDateTime(sample.timeMs)),
            h('td', {'data-label': 'What happened'}, what(sample)),
            h('td', {'data-label': 'Reserves after', className: 'is-numeric'}, h('span', {className: 'market-stack'},
              decimalsA === null || !goodDecimals(decimalsA) ? figure('—') : amount(sample.reserveA, decimalsA, symbolA),
              decimalsB === null || !goodDecimals(decimalsB) ? figure('—') : amount(sample.reserveB, decimalsB, symbolB))),
            h('td', {'data-label': 'Price after', className: 'is-numeric'}, figure(priceText(sample))),
            h('td', {'data-label': 'Transaction'}, typeof sample.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,128}$/.test(sample.signature)
              ? link(`/tx/${sample.signature}`, h('span', {translate: 'no', title: sample.signature}, shortIdentifier(sample.signature)), {className: 'market-address'})
              : Number.isSafeInteger(sample.slot) && sample.slot > 0 ? blockLink(sample.slot) : figure('—'))))))));
  }

  // ---- Any pool's past prices, from the archive ------------------------------------------

  /**
   * One pool's price chart rebuilt by the archive (price-history.mjs, createPriceHistory().pool()): {status, result,
   * tools, range, setRange}. 'off' while not asked, 'absent' when the archive gives nothing (no token routes, not
   * ready, an answer that fails a check): nothing is drawn and nothing said. 'none': the archive knows the pool and
   * cannot rebuild its prices. 'checking': a launch pool whose past the archive is still checking against the node's
   * own figures. 'ready': `result` holds the chart's samples, points, ending and start.
   */
  function useArchivePrices(poolId, options, enabled) {
    const [range, setRange] = React.useState('all');
    const [state, setState] = React.useState({status: 'loading', result: null, tools: null, key: null});
    const key = [poolId, options.base, options.decimals?.a, options.decimals?.b, options.live?.reserve_a, options.live?.reserve_b, options.live?.stale === true, options.createdSlot ?? ''].join('|');
    React.useEffect(() => {
      if (!enabled) return undefined;
      let alive = true;
      // Nothing is fetched, not even the chart's own code, until the archive says it serves token routes.
      Promise.resolve().then(() => tools.history.tokenRoutesAvailable()).then(open => {
        if (open !== true) throw new Error('No token routes');
        return loadHistoryTools();
      }).then(made => typeof made.store.pool === 'function' ? Promise.resolve(made.store.pool(poolId, {...options, range})).then(result => ({made, result})) : {made, result: null})
        .then(({made, result}) => { if (alive) setState({key, tools: made, result,
          status: result?.status === 'ready' ? 'ready' : result?.status === 'not-replayable' ? 'none' : result?.status === 'checking' ? 'checking' : 'absent'}); },
        () => { if (alive) setState({key, tools: null, result: null, status: 'absent'}); });
      return () => { alive = false; };
    }, [enabled, key, range]);
    return {...(enabled ? state.key === key ? state : {status: 'loading', result: null, tools: null} : {status: 'off', result: null, tools: null}), range, setRange};
  }

  const CHECKING_TEXT = 'Past prices and trades for this pool are being checked against the node\'s figures. They are shown here only if they match exactly.';
  /**
   * "Checked against the node's own figures …": the block a launch pool's proven history was checked at; null for any
   * other pool. That the prices come from the pool's trades is said once, in the chart's summary.
   */
  const provenanceLine = launch => Number.isSafeInteger(launch?.checkedThroughSlot)
    ? h('p', {key: 'proven', className: 'market-quiet-line'}, `Checked against the node's own figures for this pool at block ${localCount(launch.checkedThroughSlot)}.`) : null;

  /**
   * A pool's price over time in its own terms (1 base token = n quote tokens), rebuilt from the confirmed trades the
   * archive replayed, on a token's page or a pool's. Drawn only once the archive answers with a chart; while it is
   * asked, and whenever it cannot answer, nothing is drawn. Its summary says once what is priced in what ("Price of 1
   * MVMNT in wXRS.", also the chart's accessible name), then where the prices come from: "every confirmed trade" only
   * when the chart holds every one from the pool's start to its live reserves. Otherwise "Prices up to block N." when
   * the replay stops short of the live reserves, "Prices from block N on." when older trades were left out, and for a
   * launch pool proven against the node's own figures the block they were checked at.
   * Props: {poolId, live, decimals: {a, b}, base: 'a'|'b', names: {base, quote} (plain text, named by the pool
   * table's rule), title, createdSlot, events}.
   */
  function PoolChart(props) {
    const {poolId, live = null, decimals = {}, base = 'a', createdSlot = null} = props;
    const known = [decimals?.a, decimals?.b].every(goodDecimals);
    const history = useArchivePrices(poolId, {live, decimals, base, createdSlot}, Boolean(tools.history) && network === 'mainnet' && known);
    if (history.status === 'none' || history.status === 'checking') return h('section', {className: 'market-section market-pool-chart'},
      h('p', {className: 'market-quiet-line'}, history.status === 'none' ? 'Past prices for this pool are not available.' : CHECKING_TEXT));
    return chartView(history, props);
  }

  /**
   * The chart frame of an archive answer (useArchivePrices()), with the lines under it: `upTo` ("Prices up to block N.")
   * and `provenance` are left out where the page says them for chart and trades together; `startLine` ("Prices from
   * block N on.") where it says a longer one; `caption` names the chart's table view.
   */
  function chartView(history, {decimals = {}, base = 'a', names = {}, title = 'Price over time', events = false, upTo = true, startLine = true,
    provenance = true, caption = 'Price after each change, newest first'}) {
    // Until the first chart is drawn, nothing; a later range keeps its frame and shows its own loading line.
    if (history.status !== 'ready' && !(history.status === 'loading' && history.tools)) return null;
    const result = history.result, C = history.tools.kit;
    const value = result?.value ?? null, samples = value ? [...value.samples] : [];
    const priceText = sample => { const ratio = attempt(() => { const {n, d} = result.priceOf(sample); return ratioText(n, d, {maxPlaces: 36}); });
      return ratio ? `${localText(ratio)} ${names.quote ?? ''}`.trim() : '—'; };
    const tickText = tick => { const text = attempt(() => tickFigure(tick)); return text ? localText(text) : ''; };
    const what = sample => sample.event && Object.hasOwn(EVENTS, sample.event) ? EVENTS[sample.event] : 'Reserves changed';
    const ending = result?.ending, start = result?.start;
    const [symbolA, symbolB] = base === 'a' ? [names.base, names.quote] : [names.quote, names.base];
    // Every confirmed trade only when the replay runs on the live reserves and no older trade was left out.
    const whole = history.status === 'ready' && ending?.complete === true && ending.reason === 'live' && result?.olderLeftOut !== true && start?.complete !== false;
    const source = whole ? 'Rebuilt from every confirmed trade in this pool.' : 'Rebuilt from confirmed trades in this pool.';
    const named = typeof names.base === 'string' && names.base && typeof names.quote === 'string' && names.quote;
    // What is priced in what, once, in words: each symbol in its own isolated place of the template.
    const pricedIn = named ? h('span', {className: 'market-chart-pair'}, ...translated('Price of 1 {base} in {quote}.',
      {base: h('bdi', {translate: 'no'}, names.base), quote: h('bdi', {translate: 'no'}, names.quote)})) : null;
    const label = named ? templateParts('Price of 1 {base} in {quote}.', say).map(part => part.text ?? (part.slot === 'base' ? names.base : part.slot === 'quote' ? names.quote : '')).join('') : null;
    const frame = h(C.ChartFrame, {title, level: 2, className: 'market-frame', summary: h('span', null, pricedIn, pricedIn ? ' ' : null, say(source)),
      ranges: RANGES.map(([key, label]) => ({key, label})), range: history.range, onRange: key => history.setRange(key),
      table: value ? {caption, total: samples.length,
        columns: [{key: 'time', label: 'Time', format: row => formatDateTime(row.timeMs)}, {key: 'price', label: 'Price', numeric: true, format: priceText},
          {key: 'what', label: 'What happened', format: row => say(what(row))}],
        rows: [...samples].reverse().map((row, index) => ({...row, key: String(row.slot) + ':' + index}))} : null},
      history.status !== 'ready' ? loading()
        : h(PriceSteps, {value, points: result.points, charts: history.tools.charts, priceText, tickText, label,
          tipText: (sample, unknown) => `1 ${names.base ?? ''} = ${unknown ? '—' : priceText(sample)}`}));
    const changes = samples.filter(sample => sample.kind === 'change').reverse();
    return h('div', {className: 'market-history market-pool-chart'}, frame,
      upTo && history.status === 'ready' && ending && ending.complete !== true && Number.isSafeInteger(ending.throughSlot)
        ? h('p', {className: 'market-quiet-line'}, `Prices up to block ${localCount(ending.throughSlot)}.`) : null,
      startLine && history.status === 'ready' && start && start.complete === false && Number.isSafeInteger(start.fromSlot)
        ? h('p', {className: 'market-quiet-line'}, `Prices from block ${localCount(start.fromSlot)} on.`) : null,
      provenance && history.status === 'ready' ? provenanceLine(result?.launch) : null,
      events && history.status === 'ready' && changes.length ? historyTable(changes, {decimalsA: decimals.a, decimalsB: decimals.b, symbolA, symbolB, priceText, what}) : null);
  }

  // ---- The last 24 hours -------------------------------------------------------------------

  /**
   * A pool's last 24 hours (price-history poolDay(), through createPriceHistory().day()): {trades, change} or null. It
   * shares the chart's own read of the pool's first page of prices, so it asks nothing of its own, and it asks nothing
   * at all until the archive says it serves its launch-day routes.
   */
  function useDay(poolId, {live, base}, enabled) {
    const launchDayOn = useLaunchDayRoutes(enabled);
    const key = [poolId, base, live?.reserve_a, live?.reserve_b, live?.stale === true].join('|');
    const [state, setState] = React.useState({key: null, value: null});
    React.useEffect(() => {
      if (!enabled || launchDayOn !== true) return undefined;
      let alive = true;
      Promise.resolve().then(() => loadHistoryTools()).then(made => typeof made.store.day === 'function'
        ? made.store.day(poolId, {live: live ? {reserve_a: live.reserve_a, reserve_b: live.reserve_b, ...(live.stale === true ? {stale: true} : {})} : null, base}) : null)
        .then(value => { if (alive) setState({key, value: value ?? null}); }, () => { if (alive) setState({key, value: null}); });
      return () => { alive = false; };
    }, [key, enabled, launchDayOn]);
    return enabled && launchDayOn === true && state.key === key ? state.value : null;
  }
  /**
   * The count of the last 24 hours in words: {text, title}, or null when it cannot be said. The archive counts at most
   * 10,000; past that it is "more than 10,000". The title says the block it was counted up to, when the answer gives it.
   */
  const dayTrades = trades => !trades || !Number.isSafeInteger(trades.count) ? null : {
    text: trades.more ? `Trades in the last 24 hours: more than ${localCount(trades.count)}` : trades.count === 0 ? 'No trades in the last 24 hours'
      : `Trades in the last 24 hours: ${localCount(trades.count)}`,
    title: Number.isSafeInteger(trades.throughSlot) ? `Counted up to block ${localCount(trades.throughSlot)}` : undefined};

  /**
   * A pool's last 24 hours beside a token's price, in the pool's own terms: how the price moved ("Up 18% in the pool in the
   * last 24 hours"), then, quiet, how many trades it had. `children` (the rest of the price block) follow them. When
   * either is said and nothing else in the block names the pool (`named` false), `from` ("From the pool {pool}.")
   * closes the block. Props: {poolId, live, base, named, from, children}.
   */
  function PoolDay({poolId, live = null, base = 'a', named = false, from = null, children}) {
    const day = useDay(poolId, {live, base}, network === 'mainnet' && Boolean(tools.history));
    const change = day?.change ? attempt(() => changeText(day.change, {locale: numberLocale()})) : null;
    const trades = dayTrades(day?.trades);
    const rest = children === undefined || children === null ? [] : Array.isArray(children) ? children : [children];
    return h(React.Fragment ?? 'span', null,
      change ? h('span', {key: 'change', className: 'market-day-change'}, term('day-change', change)) : null,
      trades ? h('span', {key: 'trades', className: 'market-quiet-inline market-day-trades', title: trades.title}, trades.text) : null,
      ...rest,
      (change || trades) && !named ? h(React.Fragment ?? 'span', {key: 'from'}, from) : null);
  }

  // ---- A pool's history: its chart, how far it reaches, its last 24 hours and its trades --------------

  // The page's document, for whether it is hidden, and the timer Trades asks again by (both given in tests).
  const doc = tools.document ?? globalThis.document ?? null;
  const hidden = () => attempt(() => doc?.visibilityState === 'hidden', false);
  const setTimer = typeof tools.setTimer === 'function' ? tools.setTimer : (run, ms) => setTimeout(run, ms);
  const clearTimer = typeof tools.clearTimer === 'function' ? tools.clearTimer : timer => clearTimeout(timer);

  /**
   * A pool's trades (history client poolTrades()): {status: 'off'|'loading'|'ready'|'waiting'|'absent', value, first}.
   * 'waiting': the archive is still counting them; asked again after archiveRetryMs(), a wait that grows with each such
   * answer, with no button, and never while the page is hidden: a hidden page asks again once it is shown. `retry`
   * false: a 'waiting' answer is not asked again. A later page the archive refuses (a cursor from before a
   * reorganisation) gives the first page instead, with `first` true.
   */
  function useTrades(poolId, cursor, enabled, {retry = true} = {}) {
    const on = Boolean(enabled && poolId && typeof tools.history?.poolTrades === 'function');
    const key = (poolId ?? '') + '|' + (cursor ?? '');
    const [state, setState] = React.useState({key: null, status: 'loading', value: null, first: false});
    const [turn, setTurn] = React.useState(0);
    // How many answers in a row said these trades are still being counted.
    const counting = React.useRef({key: null, answers: 0});
    const again = React.useRef(retry);
    again.current = retry;
    React.useEffect(() => {
      if (!on) return undefined;
      let alive = true, timer = null, listening = false;
      const next = () => { if (alive) setTurn(value => value + 1); };
      const shown = () => { if (alive && !hidden()) { unlisten(); next(); } };
      const unlisten = () => { if (listening) { listening = false; attempt(() => doc.removeEventListener('visibilitychange', shown)); } };
      const listen = () => { if (!listening && doc && typeof doc.addEventListener === 'function') { listening = true; attempt(() => doc.addEventListener('visibilitychange', shown)); } };
      const due = () => { timer = null; if (!alive) return; if (hidden()) listen(); else next(); };
      const ask = at => Promise.resolve().then(() => tools.history.poolTrades(poolId, at)).then(answer => answer, () => null);
      ask(cursor).then(answer => answer === null && cursor !== null ? ask(null).then(value => ({answer: value, first: true})) : {answer, first: false})
        .then(({answer, first}) => {
          if (!alive) return;
          const good = answer !== null && typeof answer === 'object' && !Array.isArray(answer);
          const waiting = good && answer.notReady !== null && typeof answer.notReady === 'object';
          setState({key, status: waiting ? 'waiting' : good && Array.isArray(answer.data) ? 'ready' : 'absent', value: good ? answer : null, first});
          const before = counting.current.key === key ? counting.current.answers : 0;
          counting.current = {key, answers: waiting ? before + 1 : 0};
          if (!waiting || !again.current) return;
          if (hidden()) listen();
          else { timer = setTimer(due, archiveRetryMs(before)); attempt(() => timer?.unref?.()); }
        });
      return () => { alive = false; if (timer) clearTimer(timer); unlisten(); };
    }, [key, on, turn]);
    if (!on) return {status: 'off', value: null, first: false};
    return state.key === key ? state : {status: 'loading', value: null, first: false};
  }

  /**
   * Whether a trades read is drawn as a table: only an answer of a replay that runs or waits. Beside a chart's answer
   * it follows that answer (not for a replay that stopped); with none (the chart could not be read, as when the
   * archive is down and the site kept both first pages) only a kept copy with rows is drawn, and its ending line says
   * how far it reaches. `alone`: a pool whose prices are not rebuilt by the archive (the XRS / xUSDC pool).
   */
  function tradesShown(read, prices, {alone = false} = {}) {
    if (read.status !== 'ready' || !Array.isArray(read.value?.data)) return false;
    const answer = read.value;
    if (!['running', 'waiting'].includes(answer.replay?.status)) return false;
    if (alone) return true;
    if (prices?.status === 'ready' || prices?.status === 'loading' && prices.tools) return prices.result?.ending?.reason !== 'stopped';
    return answer.coverage?.stale === true && answer.data.length > 0;
  }

  /**
   * The one ending line of a pool's history (pool-trades tradesEnding()): null when it reaches the node's present. From
   * the chart's answer; for a pool whose prices are not rebuilt (`alone`), from the trades answer itself, by the same
   * test: a replay running, every trade worked out up to the answer's tip, a first page whose newest row holds what the
   * node holds now.
   */
  function endingOf(prices, live, answer, {alone = false, first = true} = {}) {
    const stale = answer?.coverage?.stale === true;
    if (!alone) return attempt(() => tradesEnding(prices?.status === 'ready' ? prices.result : null, live, {stale, trades: answer}));
    if (!answer || !Array.isArray(answer.data)) return null;
    const replay = answer.replay ?? {}, newest = first ? answer.data[0] : null;
    const tip = answer.snapshot_tip?.slot ?? answer.coverage?.tip?.slot, through = answer.complete_through_slot;
    const onLive = replay.status === 'running' && Boolean(newest) && Boolean(live) && live.stale !== true && !stale &&
      String(newest.reserve_a) === String(live.reserve_a) && String(newest.reserve_b) === String(live.reserve_b) && (through === undefined || through === null || through === tip);
    const last = Number.isSafeInteger(through) ? through : newest?.slot;
    if (!onLive && !Number.isSafeInteger(last)) return null;
    const reason = onLive ? 'live' : replay.status === 'running' ? 'behind' : replay.waiting_for === 'check' ? 'check' : replay.status;
    return attempt(() => tradesEnding({status: 'ready', ending: {complete: onLive, throughSlot: last, reason, completeThroughSlot: Number.isSafeInteger(through) ? through : null}},
      live, {stale, trades: answer}));
  }
  const ENDING_WORDS = Object.freeze({waiting: 'The result of a newer trade is not known yet.', check: 'Newer trades are shown once the node\'s figures for this pool confirm them.',
    stopped: 'A later change to this pool cannot be worked out, so newer trades are not listed.'});
  /** "Prices and trades up to block N." and the sentence that says why, as quiet lines. */
  const endingLines = ending => !ending || !Number.isSafeInteger(ending.throughSlot) ? [] : [
    h('p', {key: 'upto', className: 'market-quiet-line market-ending'}, `Prices and trades up to block ${localCount(ending.throughSlot)}.`),
    Object.hasOwn(ENDING_WORDS, ending.reason) ? h('p', {key: 'why', className: 'market-quiet-line'}, ENDING_WORDS[ending.reason]) : null].filter(Boolean);

  /**
   * A pool's history on its own page, with the archive's launch-day routes: its chart, one line on how far chart and trades
   * reach, for a launch pool where its proven history comes from, its last 24 hours, and its trades. A pool the archive
   * cannot rebuild says so (or that it is still being checked) and still gets its count of the last 24 hours, which
   * comes from the calls the archive keeps: its trades are not asked for. Each pool is priced in its own terms by the
   * side that is not wXRS or xUSDC (pool-trades tradeBase()).
   */
  function PoolBlock({poolId, createdSlot, live, decimals, sides, swap, tokens, cursor}) {
    const known = [decimals?.a, decimals?.b].every(goodDecimals);
    const base = tradeBase(swap.token_a, swap.token_b).base;
    const prices = useArchivePrices(poolId, {live, decimals, base, createdSlot}, Boolean(tools.history) && network === 'mainnet' && known);
    const day = useDay(poolId, {live, base}, known);
    // The trades are asked once the chart's answer says the pool replays (or it gave none, when only a kept copy may be
    // drawn); a later range or page keeps asking them.
    const wanted = React.useRef(false);
    if (known && (prices.status === 'ready' && prices.result?.ending?.reason !== 'stopped' || prices.status === 'absent')) wanted.current = true;
    const read = useTrades(poolId, cursor, wanted.current);
    const listed = tradesShown(read, prices);
    const charted = prices.status === 'ready' || prices.status === 'loading' && Boolean(prices.tools);
    const answer = read.status === 'ready' ? read.value : null;
    const ending = charted || listed ? endingOf(prices, live, answer) : null;
    const launch = charted ? prices.result?.launch ?? null : null;
    const later = launch?.from === 'later' && Number.isSafeInteger(launch.fromSlot);
    // Proven from a point in the creation block itself: no trade can come before it, so nothing earlier is missing.
    const fromCreation = later && Number.isSafeInteger(createdSlot) && launch.fromSlot <= createdSlot;
    const names = {base: base === 'a' ? sides.a : sides.b, quote: base === 'a' ? sides.b : sides.a};
    const counted = dayTrades(day?.trades);
    const countLine = counted ? h('p', {key: 'day', className: 'market-quiet-line market-day-trades', title: counted.title}, counted.text) : null;
    if (prices.status === 'none' || prices.status === 'checking') return h('section', {className: 'market-section market-pool-chart'},
      h('p', {className: 'market-quiet-line'}, prices.status === 'none' ? 'Past prices and trades for this pool are not available.' : CHECKING_TEXT), countLine);
    if (!charted && !listed && read.status !== 'waiting') return countLine ? h('section', {className: 'market-section market-pool-chart'}, countLine) : null;
    return h('div', {className: 'market-history market-pool-block'},
      charted ? chartView(prices, {decimals, base, names, upTo: false, startLine: !later, provenance: false,
        caption: listed ? 'Price after each change, newest first. The Trades table below lists each one.' : 'Price after each change, newest first'}) : null,
      ...endingLines(ending),
      provenanceLine(launch),
      later ? h('p', {className: 'market-quiet-line'}, fromCreation ? `Prices and trades from block ${localCount(launch.fromSlot)} on.`
        : `Prices and trades from block ${localCount(launch.fromSlot)} on. Earlier ones cannot be worked out exactly.`) : null,
      countLine,
      read.status === 'waiting' || listed ? h(TradesSection, {read, poolId, cursor: read.first ? null : cursor, swap, tokens, decimals, sides, base}) : null);
  }

  /**
   * Trades: every change to what the pool holds that went through, newest first, 25 a page, from the archive's
   * replay (pool-trades tradeRows()). Each row says what it was ("Bought {token}" or "Sold {token}" by the side that
   * is not wXRS or xUSDC, "Trade" in a pool of neither, "Liquidity added", "Pool created"), what went into and out of
   * the pool, the price after it of 1 of that side, and the wallet that signed. On a phone each row is a card of five
   * lines. `ending` is given where the section stands alone (the XRS / xUSDC pool), so its own ending line comes first.
   */
  function TradesSection({read, poolId, cursor = null, swap, tokens, decimals, sides, base = tradeBase(swap.token_a, swap.token_b).base, ending = undefined}) {
    useFocusAfter('market-trades-title', read.status === 'ready', cursor ?? '');
    if (read.status === 'waiting') {
      const through = read.value?.notReady?.through, tip = read.value?.notReady?.tip;
      return h('section', {className: 'history-state market-trades-state', role: 'status'}, h('h2', null, 'Trades are still being counted'),
        Number.isSafeInteger(through) && Number.isSafeInteger(tip) ? h('p', null, `Counted up to block ${localCount(through)} of ${localCount(tip)}.`) : null);
    }
    const answer = read.value;
    const rows = attempt(() => tradeRows(answer, {meta: {token_a: swap.token_a, token_b: swap.token_b, decimals}, base}));
    if (!rows) return null;
    const quote = base === 'a' ? 'b' : 'a';
    const baseName = sides[base], quoteName = sides[quote];
    const sideOf = side => {
      const id = side === 'a' ? swap.token_a : swap.token_b, row = tokens.get(id);
      return {token_id: id, symbol: row?.symbol ?? null, name: row?.name ?? null, decimals: decimals[side]};
    };
    const paging = cursorPaging('trades:' + poolId, {after: cursor, result: {next: answer.next ?? null}, path: `/contract/${encodeURIComponent(poolId)}`, param: 'trades'});
    // A launch pool proven only from its earliest exact figures (a point after a trade) lists nothing before them: its
    // list never reaches the pool's creation, and an empty one means no trade since that block, not none at all.
    const start = answer.replay?.start, later = start?.from === 'later';
    const none = !answer.next && cursor === null && !rows.some(row => row.kind === 'swap');
    const noneText = !none ? null : !later ? 'No trades yet.' : Number.isSafeInteger(start.from_slot) ? `No trades since block ${localCount(start.from_slot)}.` : null;
    const isolate = name => h('bdi', {translate: 'no'}, name);
    const whatOf = row => row.what === 'bought' ? translated('Bought {token}', {token: isolate(baseName)})
      : row.what === 'sold' ? translated('Sold {token}', {token: isolate(baseName)})
        : row.what === 'trade' ? 'Trade' : row.what === 'liquidity' ? 'Liquidity added' : 'Pool created';
    const when = row => link(row.link, row.timeMs !== null
      ? h('time', {dateTime: attempt(() => new Date(row.timeMs).toISOString(), undefined)}, attempt(() => formatDateTime(row.timeMs), '—'))
      : `Block ${localCount(row.slot)}`, {className: 'market-sentence-link'});
    const amounts = list => !list.length ? figure('—') : list.length === 1 ? moveAmount(list[0].raw, sideOf(list[0].side))
      : h('span', {className: 'market-stack'}, ...list.map(item => h('span', {key: item.side}, moveAmount(item.raw, sideOf(item.side)))));
    const price = row => {
      const ratio = row.price ? attempt(() => ratioText(row.price.n, row.price.d)) : null;
      return ratio === null ? figure('—') : h('span', {className: 'market-amount', translate: 'no'}, h('span', {className: 'market-num'}, localText(ratio)),
        h('span', {className: 'market-unit'}, ' ', h('bdi', null, quoteName)));
    };
    const wallet = row => row.wallet?.address ? h('span', {className: 'market-owner'}, walletLink(row.wallet.address), nameTag(row.wallet.address))
      : row.wallet?.launch ? h('span', null, ...translated('Launch {launch}', {launch: contractLink(row.wallet.launch)})) : figure('—');
    return h('section', {className: 'market-section market-trades-section', 'aria-labelledby': 'market-trades-title'},
      ending !== undefined ? endingLines(ending) : null,
      h('h2', {className: 'market-section-title', id: 'market-trades-title', tabIndex: -1}, term('pool-trades', 'Trades')),
      h('p', {className: 'market-section-lede'}, ...(later ? translated('Newest first, with liquidity added. Each price is for 1 {token}.', {token: isolate(baseName)})
        : translated('Newest first, with liquidity added and the pool\'s creation. Each price is for 1 {token}.', {token: isolate(baseName)}))),
      paging.pageNumber !== null && paging.pageNumber > 1 ? h('div', {className: 'market-hints', role: 'status'}, h('span', null, `Page ${localCount(paging.pageNumber)}`)) : null,
      noneText ? h('p', {className: 'market-quiet-line market-no-trades'}, noneText) : null,
      rows.length ? h('div', {className: 'history-table-wrap market-table-wrap'},
        h('table', {className: 'history-table market-table market-trades'},
          h('caption', {className: 'sr-only'}, 'Trades, 25 per page'),
          h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'When'), h('th', {scope: 'col'}, 'What'),
            h('th', {scope: 'col', className: 'is-numeric'}, 'Into the pool'), h('th', {scope: 'col', className: 'is-numeric'}, 'Out of the pool'),
            h('th', {scope: 'col', className: 'is-numeric'}, 'Price after'), h('th', {scope: 'col'}, term('trade-wallet', 'Wallet')))),
          h('tbody', null, ...rows.map(row => h('tr', {key: row.key},
            // A phone shows each row as a card headed by what it was and when: "Bought MVMNT · Nov 30, 2026, 14:02".
            h('td', {className: 'market-trade-head'}, h('span', null, whatOf(row)), ' · ', when(row)),
            h('td', {'data-label': 'When', className: 'market-trade-when'}, when(row)),
            h('td', {'data-label': 'What', className: 'market-trade-what'}, whatOf(row)),
            h('td', {'data-label': 'Into the pool', className: 'is-numeric'}, amounts(row.into)),
            h('td', {'data-label': 'Out of the pool', className: 'is-numeric'}, amounts(row.out)),
            h('td', {'data-label': 'Price after', className: 'is-numeric'}, price(row)),
            h('td', {'data-label': 'Wallet'}, wallet(row))))))) : null,
      h(Pager, {label: 'Trade pages', ...paging}));
  }

  let plots = 0;
  /** The container's width in CSS pixels, so the drawing is redrawn at its real size and never stretched. */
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
      const Observer = tools.ResizeObserver ?? globalThis.ResizeObserver;
      if (typeof Observer === 'function') {
        const observer = attempt(() => { const made = new Observer(read); made.observe(node); return made; });
        if (observer) return () => { attempt(() => observer.disconnect()); };
      }
      return undefined;
    }, []);
    return [ref, Math.round(Math.min(4000, Math.max(220, measured ?? 640)))];
  }

  /**
   * The price as a step line: it holds level until the pool changes, then moves straight to the
   * new level. One tab stop; the pointer or the arrow keys pick the price that held at a moment.
   */
  function PriceSteps({value, charts, priceAt = null, priceText, tickText, points: given = null, tipText = null, label = null}) {
    const [holder, width] = useWidth(), [active, setActive] = React.useState(-1), [moment, setMoment] = React.useState(null);
    const hintRef = React.useRef(null);
    if (hintRef.current === null) hintRef.current = 'market-hint-' + (++plots);
    const fromMs = value.fromMs, toMs = Math.max(value.toMs, fromMs + 1);
    // The XRS price in the reader's currency, or (from the archive) any pool's price in its own terms, as given.
    const points = Array.isArray(given) ? given.filter(point => typeof point?.y === 'number' && Number.isFinite(point.y))
      : value.samples.map(sample => ({x: Math.max(sample.timeMs, fromMs), y: samplePrice(sample), sample})).filter(point => point.y !== null);
    const layout = charts.lineLayout(points, {width, height: width < 480 ? 200 : 260, yAxis: 'number', xDomain: [fromMs, toMs],
      formatY: tickText, locale: numberLocale()});
    const at = active < layout.data.length ? active : -1, point = layout.data[at];
    // Point i follows a stretch nobody watched: no price is drawn or said inside it.
    const gaps = layout.data.map((entry, index) => index > 0 && unwatched(layout.data[index - 1].sample, entry.sample));
    const path = stepPath(layout.xs, layout.ys, layout.plot.right, gaps);
    const area = stepArea(layout.xs, layout.ys, layout.plot.right, layout.plot.bottom, gaps);
    // A moment the pointer is on inside such a stretch: the history module says whether any price held then.
    const inGap = point && gaps[at + 1] === true && typeof moment === 'number' && moment > point.sample.timeMs;
    const span = Math.max(1, layout.plot.right - layout.plot.left);
    const cursorX = inGap ? layout.plot.left + (moment - fromMs) / (toMs - fromMs) * span : layout.xs[at];
    const gapPrice = inGap ? attempt(() => typeof priceAt === 'function' ? priceAt(value.samples, moment) : null) : null;
    const gapText = gapPrice ? priceText({numerator: gapPrice.numerator, denominator: gapPrice.denominator, reserveA: gapPrice.denominator, reserveB: gapPrice.numerator}) : '—';
    const title = point ? formatDateTime(inGap ? moment : point.sample.timeMs) : '';
    const rows = point ? [typeof tipText === 'function' ? tipText(point.sample, inGap) : `1 XRS = ${inGap ? gapText : priceText(point.sample)}`] : [];
    const pick = event => {
      const found = attempt(() => { const box = event.currentTarget.getBoundingClientRect(), scale = box.width > 0 ? layout.width / box.width : 1;
        const x = (event.clientX - box.left) * scale;
        return {index: heldIndex(layout.xs, x), timeMs: fromMs + Math.min(1, Math.max(0, (x - layout.plot.left) / span)) * (toMs - fromMs)}; }, null);
      if (!found || found.index < 0) return;
      if (found.index !== at) setActive(found.index);
      setMoment(gaps[found.index + 1] === true ? found.timeMs : null);
    };
    // A pool's chart is named by what it prices ("Price of 1 MVMNT in wXRS."); the XRS chart keeps its own name.
    const events = layout.data.length ? {tabIndex: 0, role: 'group', 'aria-label': label ?? say('Price over time'), 'aria-describedby': hintRef.current,
      onPointerMove: pick, onPointerDown: pick, onPointerLeave: event => { if (event?.pointerType !== 'touch') { setActive(-1); setMoment(null); } }, onBlur: () => { setActive(-1); setMoment(null); },
      onKeyDown: event => { const next = charts.keyStep(event.key, at, layout.data.length); if (next === null) return; event.preventDefault?.(); setActive(next); setMoment(null); }} : {};
    const px = number => Math.round(number * 10) / 10;
    const toLeft = point && cursorX > layout.width / 2;
    return h('div', {ref: holder, className: 'chart chart-line market-steps'},
      h('div', {className: 'chart-plot' + (at >= 0 ? ' has-active' : ''), ...events},
        h('svg', {className: 'chart-svg', width: '100%', height: layout.height, viewBox: `0 0 ${layout.width} ${layout.height}`, 'aria-hidden': 'true', focusable: 'false', translate: 'no'},
          h('g', {className: 'chart-axes'},
            ...layout.yTicks.map((tick, index) => h('g', {key: 'y' + index},
              h('line', {className: index === 0 ? 'chart-baseline' : 'chart-grid', x1: layout.plot.left, x2: layout.plot.right, y1: px(tick.y), y2: px(tick.y)}),
              h('text', {className: 'chart-tick', x: layout.plot.left - 8, y: px(tick.y), dy: '0.32em', textAnchor: 'end'}, tick.text))),
            ...layout.xTicks.map((tick, index) => h('text', {key: 'x' + index, className: 'chart-tick', x: px(tick.x), y: layout.plot.bottom + 18, textAnchor: 'middle'}, tick.text))),
          area ? h('path', {className: 'chart-area chart-s1', d: area}) : null,
          path ? h('path', {className: 'chart-line-path chart-s1 market-step', d: path}) : null,
          at >= 0 ? h('g', {className: 'chart-cursor'},
            h('line', {className: 'chart-crosshair', x1: px(cursorX), x2: px(cursorX), y1: layout.plot.top, y2: layout.plot.bottom}),
            inGap ? null : charts.pointMark(h, layout.xs[at], layout.ys[at], {className: 'chart-marker is-active chart-s1'})) : null),
        at >= 0 ? h('div', {className: 'chart-tip' + (toLeft ? ' is-left' : ''), 'aria-hidden': 'true',
          style: toLeft ? {right: Math.round(layout.width - cursorX + 12) + 'px'} : {left: Math.round(cursorX + 12) + 'px'}},
          h('div', {className: 'chart-tip-title'}, title),
          ...rows.map((row, index) => h('div', {key: index, className: 'chart-tip-row'}, h('strong', {className: 'chart-tip-value', translate: 'no'}, row))),
          point.sample.kind === 'change' && !inGap ? h('div', {className: 'chart-tip-row'}, h('span', {className: 'chart-tip-label'}, say(point.sample.event && Object.hasOwn(EVENTS, point.sample.event) ? EVENTS[point.sample.event] : 'Reserves changed'))) : null) : null,
        h('span', {className: 'chart-sr', 'aria-live': 'polite', translate: 'no'}, at >= 0 ? [title, ...rows].join(', ') : '')),
      h('span', {id: hintRef.current, className: 'chart-sr'}, say('Use the left and right arrow keys to move between points. Press Escape to clear.')));
  }

  const VIEWS = Object.freeze({tokens: tokenPages.TokensView, token: tokenPages.TokenView, pools: PoolsView, contracts: ContractsView, contract: ContractView});
  return function MarketRoute({view, Fallback = null} = {}) {
    const View = typeof view === 'string' && Object.hasOwn(VIEWS, view) && api ? VIEWS[view] : null;
    if (!View) return Fallback ? h(Fallback) : null;
    return h(View, {key: view});
  };
}

/**
 * A y tick of a pool's price chart as exact decimal text ("100,000", "0.00000000000000000001"), written
 * by the one writer of a pool price. The tick is read as its 15 significant digits over a power of ten,
 * never through a float times 10^18, so a round tick stays round and no digit is made up. "0" only for 0;
 * "" for a tick above 0 too small for 36 places (no figure, never 0) and for anything that is not a tick.
 */
export function tickFigure(tick) {
  if (typeof tick !== 'number' || !Number.isFinite(tick) || tick < 0) return '';
  const [mantissa, exponent = '0'] = tick.toPrecision(15).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const places = fraction.length - Number(exponent), digits = BigInt(whole + fraction);
  const [n, d] = places >= 0 ? [digits, 10n ** BigInt(places)] : [digits * 10n ** BigInt(-places), 1n];
  return ratioText(n, d, {maxPlaces: 36}) ?? '';
}

/** A y tick of the price chart: dollars for one XRS, written by the same writer as the prices themselves. */
function axisText(dollars, priceText) {
  if (typeof dollars !== 'number' || !Number.isFinite(dollars) || dollars < 0) return '';
  // Dollars per XRS as a raw-unit price: numerator / denominator = dollars × 10^6 / 10^9.
  const denominator = 10n ** 15n, numerator = BigInt(Math.round(dollars * 1e12));
  if (numerator === 0n) return '0';
  const text = priceText({numerator: String(numerator), denominator: String(denominator), reserveA: String(denominator), reserveB: String(numerator)});
  return typeof text === 'string' ? text : '';
}

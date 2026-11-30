// Tokens, pools and contracts: the tokens list, one token, the pools list, the contracts list
// and one contract (a pool's own page is its contract's page). Every figure is what the node
// reports, written in whole tokens with each token's own decimals, worked out digit by digit
// with BigInt, and every XRS or xUSDC amount shows its worth in the reader's currency through
// the kit. A pool's page also draws the XRS price over time and what happened in the pool,
// from the price history module, which is fetched only when such a page is opened; without it
// the page is complete, only without that part.
import {createPageKit} from './page-kit.mjs';
import {shortIdentifier} from './activity.mjs';
import {formatDateTime} from './chain-time.mjs';
import {numberLocale, localText, localCount} from './numbers.mjs';

/** The pool the explorer's XRS price comes from, and the only one with a recorded price history. */
export const PRICE_POOL = 'xrs-xusdc-mainnet-v1';
export const NATIVE_TOKEN = 'xrs_native', DOLLAR_TOKEN = 'xeris_usdc';
const XRS_DECIMALS = 9, DOLLAR_DECIMALS = 6, U64_MAX = 18_446_744_073_709_551_615n;
const RANGES = Object.freeze([['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['all', 'All']]);
const EVENTS = Object.freeze({pool_created: 'Pool created', liquidity_added: 'Liquidity added', swap: 'Swap'});
const MAX_HOLDERS_SHOWN = 100;

/** True when the node answered that it does not hold a record, as opposed to not answering (as the history pages tell them apart). */
const notHeld = error => error?.retryable !== true && (['RECORD_UNAVAILABLE', 'RECORD_MISMATCH', 'INVALID_IDENTIFIER', 'NOT_FOUND'].includes(error?.code) || error?.status === 404);

/**
 * What each kind of contract is, in plain words. The node names a kind in code ("Swap",
 * "PqKeyRegistry"); a kind not listed here is written out from that name in sentence case.
 */
export const CONTRACT_KINDS = Object.freeze({
  swap: 'Liquidity pool', pool: 'Liquidity pool', pqkeyregistry: 'Post-quantum key registry', pqkeys: 'Post-quantum key registry',
  timelock: 'Time lock', escrow: 'Escrow', vesting: 'Vesting', multisig: 'Shared wallet',
});

/** Every fixed English string this page can show, for the page translator's catalog. */
export const MARKET_TEXT = Object.freeze([
  'Tokens', 'Pools', 'Contracts', 'Back to Tokens', 'Back to Pools', 'Back to Contracts',
  'Every token on Xeris and how much of each exists right now.',
  'Each pool holds two tokens that people swap between, and what it holds sets its price.',
  'Programs stored on the chain, such as liquidity pools, and who owns them.',
  'Token', 'Token ID', 'Total supply', 'Decimals', 'Holders', 'Name', 'Supply limit', 'Traded in', 'Value',
  'Price', 'XRS price', 'Liquidity', 'Pool fee', 'View pool', 'Contract', 'Kind', 'Owner', 'Status', 'Active', 'Inactive', 'Network',
  'Tokens', 'Share of supply', 'Created in', 'At the start of the chain', 'Registered keys', 'Registered addresses',
  'Pool', 'Details', 'Address', 'Balance', 'Share', 'Price over time', 'The price of 1 XRS in this pool after each change.',
  'Price after each change, newest first', 'Pool history', 'What happened', 'Time', 'Reserves after', 'Price after', 'Transaction',
  'Every change to what this pool holds, newest first.', 'Reserves changed', 'Pool created', 'Liquidity added', 'Swap',
  'Contract state as the node reports it', 'This range could not be loaded.', 'Copy token ID', 'Copy contract ID',
  'Loading…', 'Try again', 'The network could not be reached.', 'Tokens could not be loaded', 'This token could not be loaded',
  'Pools could not be loaded', 'Contracts could not be loaded', 'This contract could not be loaded', 'Token not found', 'Contract not found',
  'No tokens yet', 'No pools yet', 'No contracts yet', 'Liquidity pool', 'Post-quantum key registry', 'Time lock', 'Escrow',
  'Vesting', 'Shared wallet', 'Contract', 'Range', '7 days', '30 days', '90 days', 'All',
  'Use the left and right arrow keys to move between points. Press Escape to clear.',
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

/** n / d in English digits with `significant` significant digits (half up), or two places from 1 up. Null when it cannot be said. */
export function ratioText(n, d, significant = 4) {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' || n < 0n || d <= 0n) return null;
  if (n === 0n) return '0';
  if (n >= d) { const cents = (n * 100n + d / 2n) / d; return grouped(cents / 100n) + '.' + String(cents % 100n).padStart(2, '0'); }
  let places = 0;
  while (places < 30 && n * pow10(places) < d * pow10(significant - 1)) places++;
  const scaled = (n * pow10(places) + d / 2n) / d;
  const text = String(scaled).padStart(places + 1, '0');
  return (text.slice(0, -places) || '0') + '.' + text.slice(-places);
}

/** How many of token B one whole token A is worth in a pool: "0.01423". Null when the reserves cannot say. */
export function poolPriceText(reserveA, decimalsA, reserveB, decimalsB) {
  const a = rawAmount(reserveA), b = rawAmount(reserveB);
  if (a === null || b === null || a === 0n || !goodDecimals(decimalsA) || !goodDecimals(decimalsB)) return null;
  return ratioText(b * pow10(decimalsA), a * pow10(decimalsB));
}

/** A share as a fraction from 0 to 1 for the reader's percent: never 100% unless it is all, never 0% unless it is none. */
export function shareFraction(part, whole) {
  const p = rawAmount(part), w = rawAmount(whole);
  if (p === null || w === null || w === 0n || p > w) return null;
  if (p === w) return 1;
  const fraction = Number(p * 100_000_000n / w) / 100_000_000;
  return p > 0n ? Math.min(0.9999, Math.max(1e-9, fraction)) : 0;
}

/** A pool fee of `bps` hundredths of a percent as a fraction (30 → 0.003). Null for anything that is not a fee. */
export const feeFraction = bps => Number.isInteger(bps) && bps >= 0 && bps < 10_000 ? bps / 10_000 : null;

/** The reader's way of writing a percent ("0.3%", "0,3 %"), up to two places; "<0.01%" for a sliver. */
export function percentText(fraction, locale = numberLocale()) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return '—';
  try {
    const format = new Intl.NumberFormat(locale, {style: 'percent', maximumFractionDigits: 2});
    return fraction > 0 && fraction < 0.0001 ? '<' + format.format(0.0001) : format.format(fraction);
  } catch { return '—'; }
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

/** Text that came from the chain, safe to show: no control or invisible characters, one line, cut to `max` characters. */
export function clean(value, max = 40) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\p{C}]/gu, '').replace(/[\p{Z}\s]+/gu, ' ').trim();
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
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
  const say = text => attempt(() => typeof K.t === 'function' ? K.t(text) : text, text);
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

  /** Runs `read` for `key` and again on retry: {status: 'loading'|'ready'|'error', value}. */
  function useRead(read, key) {
    const [state, setState] = React.useState({status: 'loading', key, value: null});
    const [turn, setTurn] = React.useState(0);
    React.useEffect(() => {
      let alive = true;
      setState({status: 'loading', key, value: null});
      Promise.resolve().then(read).then(
        value => { if (alive) setState({status: 'ready', key, value}); },
        () => { if (alive) setState({status: 'error', key, value: null}); });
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
  const failed = (title, retry) => h('section', {className: 'history-state', role: 'alert'}, h('h2', null, title),
    h('p', null, 'The network could not be reached.'), h('button', {type: 'button', onClick: retry}, 'Try again'));
  const empty = title => h('section', {className: 'history-state'}, h('h2', null, title));
  const page = (view, ...children) => h('main', {className: 'history-view market-view market-' + view}, ...children);

  // ---- Tokens ------------------------------------------------------------------------

  function TokensView() {
    useMoney();
    const navigate = useNavigate();
    const [state, retry] = useRead(() => api.tokens(), 'tokens');
    const rows = state.status === 'ready' ? list(state.value) || [] : [];
    const open = id => event => {
      // A click on the row opens the token, as its link does; a click on the link itself is left to the link.
      if (typeof navigate !== 'function' || event?.target?.closest?.('a, button')) return;
      attempt(() => navigate(`/token/${encodeURIComponent(id)}`));
    };
    return page('tokens',
      h(PageHeader, {title: 'Tokens', hint: 'token', lede: 'Every token on Xeris and how much of each exists right now.'}),
      state.status === 'loading' ? loading() : state.status === 'error' ? failed('Tokens could not be loaded', retry) : !rows.length ? empty('No tokens yet') :
        h('div', {className: 'history-table-wrap market-table-wrap'},
          h('table', {className: 'history-table market-table market-tokens'},
            h('caption', {className: 'sr-only'}, 'Tokens'),
            h('thead', null, h('tr', null,
              h('th', {scope: 'col'}, 'Token'),
              h('th', {scope: 'col'}, term('token-id', 'Token ID')),
              h('th', {scope: 'col', className: 'is-numeric'}, term('total-supply', 'Total supply')),
              h('th', {scope: 'col', className: 'is-numeric'}, 'Decimals'))),
            h('tbody', null, ...rows.filter(row => typeof row.token_id === 'string').map(row => {
              const id = row.token_id, decimals = goodDecimals(row.decimals) ? row.decimals : null, symbol = symbolOf(row);
              const name = clean(row.name, 40);
              return h('tr', {key: id, className: 'market-row-link', onClick: open(id)},
                h('td', {'data-label': 'Token', className: 'market-token-cell'},
                  link(`/token/${encodeURIComponent(id)}`, h('span', {translate: 'no'}, symbol), {className: 'market-token-link'}),
                  name && name !== symbol ? h('span', {className: 'market-quiet', translate: 'no'}, name) : null),
                h('td', {'data-label': 'Token ID'}, h('code', {className: 'market-id', translate: 'no'}, id)),
                h('td', {'data-label': 'Total supply', className: 'is-numeric'},
                  decimals === null ? '—' : amount(row.current_supply, decimals, symbol),
                  worth(id, row.current_supply, decimals, {className: 'fiat-secondary market-worth'})),
                h('td', {'data-label': 'Decimals', className: 'is-numeric'}, decimals === null ? '—' : figure(localCount(decimals))));
            })))));
  }

  // ---- One token ---------------------------------------------------------------------

  function TokenView() {
    const money = useMoney();
    const id = String(useParams()?.id ?? '');
    const [state, retry] = useRead(async () => {
      const [token, tokens, holders, pools] = await Promise.all([api.token(id), settled(api.tokens()), settled(api.holders(id)), settled(api.pools({optional: true}))]);
      return {token: token && typeof token === 'object' ? token : null, tokens: tokenMap(tokens.value),
        holders: holders.ok ? list(holders.value) : null, pools: pools.ok ? (list(pools.value) || []).map(pool => poolShape(pool)).filter(Boolean) : []};
    }, 'token:' + id);
    const back = {to: '/tokens', label: 'Back to Tokens'};
    if (state.status !== 'ready') return page('token', h(RecordHeader, {back, icon: 'token', title: 'Token', id, copyLabel: 'Copy token ID'}),
      state.status === 'loading' ? loading() : failed('This token could not be loaded', retry));
    const {token, tokens, holders, pools} = state.value;
    if (!token) return page('token', h(RecordHeader, {back, icon: 'token', title: 'Token', id, copyLabel: 'Copy token ID'}), empty('Token not found'));
    const symbol = symbolOf(token, id), name = clean(token.name, 40), decimals = goodDecimals(token.decimals) ? token.decimals : null;
    const supply = rawAmount(token.current_supply);
    // Where the supply sits: the pools that hold this token, and how much of it.
    const holding = pools.filter(pool => pool.token_a === id || pool.token_b === id)
      .map(pool => ({pool, held: pool.token_a === id ? pool.reserveA : pool.reserveB})).sort((a, b) => a.held > b.held ? -1 : a.held < b.held ? 1 : 0);
    const inPools = holding.reduce((total, entry) => total + entry.held, 0n);
    const poolLink = (entry, text) => link(`/contract/${encodeURIComponent(entry.pool.id)}`, text, {className: 'market-sentence-link'});
    let holdersValue;
    if (holders === null) holdersValue = figure('—');
    else if (holders.length) holdersValue = figure(localCount(holders.length));
    else if (holding.length && supply !== null && supply > 0n && inPools === supply && holding.length === 1)
      holdersValue = poolLink(holding[0], `All of it is held in the ${pairName(holding[0].pool, tokens)} pool.`);
    else if (holding.length && supply !== null && supply > 0n && holding[0].held > 0n)
      holdersValue = poolLink(holding[0], `${percent(shareFraction(holding[0].held, supply))} of it is held in the ${pairName(holding[0].pool, tokens)} pool.`);
    else holdersValue = figure(localCount(0));
    const unitPrice = unitPriceText(money, id, decimals, symbol);
    return page('token',
      h(RecordHeader, {back, icon: 'token', title: `Token ${symbol}`, id, copyLabel: 'Copy token ID'}),
      h('div', {className: 'market-cards'},
        h('section', {className: 'market-card market-lead', 'aria-label': 'Total supply'},
          h('h2', {className: 'market-label'}, term('total-supply', 'Total supply')),
          h('p', {className: 'market-figure'}, decimals === null ? figure('—') : amount(supply, decimals, symbol)),
          priceable(id, decimals) ? h('p', {className: 'market-figure-worth'}, worth(id, supply, decimals, {className: 'market-worth-large'})) : null,
          unitPrice ? h('p', {className: 'market-rate', translate: 'no'}, unitPrice) : null),
        h('section', {className: 'market-card', 'aria-label': 'Details'},
          h('dl', {className: 'market-facts'},
            name && name !== symbol ? fact('Name', h('span', {translate: 'no'}, name)) : null,
            fact(term('decimals', 'Decimals'), decimals === null ? figure('—') : figure(localCount(decimals))),
            fact(term('holders', 'Holders'), holdersValue),
            rawAmount(token.max_supply) !== null && decimals !== null ? fact('Supply limit', amount(token.max_supply, decimals, symbol)) : null,
            holding.length ? fact('Traded in', h('span', {className: 'market-stack'}, ...holding.map(entry =>
              h('span', {key: entry.pool.id}, poolLink(entry, `${pairName(entry.pool, tokens)} pool`))))) : null))),
      holders && holders.length ? holdersTable(holders, {id, symbol, decimals, supply}) : null);
  }

  function fact(label, value, key) {
    return h('div', {key: key ?? (typeof label === 'string' ? label : undefined), className: 'market-fact'}, h('dt', null, label), h('dd', null, value));
  }

  function holdersTable(holders, {id, symbol, decimals, supply}) {
    const rows = holders.map(row => ({address: typeof row.address === 'string' ? row.address : typeof row.owner === 'string' ? row.owner : null,
      balance: rawAmount(row.balance ?? row.amount)})).filter(row => row.address && /^[A-Za-z0-9_-]{1,128}$/.test(row.address)).slice(0, MAX_HOLDERS_SHOWN);
    return h('section', {className: 'market-section'},
      h('h2', {className: 'market-section-title'}, term('holders', 'Holders')),
      h('div', {className: 'history-table-wrap market-table-wrap'},
        h('table', {className: 'history-table market-table market-holders'},
          h('caption', {className: 'sr-only'}, 'Holders'),
          h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'Address'), h('th', {scope: 'col', className: 'is-numeric'}, 'Balance'),
            h('th', {scope: 'col', className: 'is-numeric'}, 'Share of supply'))),
          h('tbody', null, ...rows.map(row => h('tr', {key: row.address},
            h('td', {'data-label': 'Address'}, link(`/account/${row.address}`, h('span', {translate: 'no', title: row.address}, shortIdentifier(row.address)), {className: 'market-address'}),
              nameTag(row.address)),
            h('td', {'data-label': 'Balance', className: 'is-numeric'}, row.balance === null || decimals === null ? '—' : amount(row.balance, decimals, symbol),
              worth(id, row.balance, decimals, {className: 'fiat-secondary market-worth'})),
            h('td', {'data-label': 'Share of supply', className: 'is-numeric'}, figure(percent(shareFraction(row.balance, supply))))))))));
  }

  // ---- Pools -------------------------------------------------------------------------

  /** The price, the liquidity and the fee of one pool, as the boxes of the Pools list and of a pool's page show them. */
  function poolFigures(pool, tokens, money, {places = null, headingLevel = 'h3'} = {}) {
    const a = tokens.get(pool.token_a), b = tokens.get(pool.token_b);
    const decimalsA = decimalsOf(tokens, pool.token_a), decimalsB = decimalsOf(tokens, pool.token_b);
    const symbolA = symbolOf(a, pool.token_a), symbolB = symbolOf(b, pool.token_b);
    const ratio = decimalsA === null || decimalsB === null ? null : poolPriceText(pool.reserveA, decimalsA, pool.reserveB, decimalsB);
    const poolSays = ratio === null ? null : `1 ${symbolA} = ${localText(ratio)} ${symbolB}`;
    // The XRS price pool is priced the way the rest of the site prices XRS; the total is both sides at its own price.
    const pricePool = pool.id === PRICE_POOL && pool.token_a === NATIVE_TOKEN && pool.token_b === DOLLAR_TOKEN && decimalsA === XRS_DECIMALS && decimalsB !== null;
    const said = pricePool ? unitPriceText(money, NATIVE_TOKEN, XRS_DECIMALS, 'XRS') : null;
    const label = (id, text) => h(headingLevel, {className: 'market-label'}, id ? term(id, text) : text);
    const side = (id, raw, decimals, symbol) => h('li', {className: 'market-side'},
      decimals === null ? figure('—') : amount(raw, decimals, symbol, {places}), worth(id, raw, decimals, {className: 'fiat-secondary market-worth'}));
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

  function PoolsView() {
    const money = useMoney();
    const [state, retry] = useRead(async () => {
      const [pools, tokens] = await Promise.all([api.pools(), api.tokens()]);
      return {pools: (list(pools) || []).map(pool => poolShape(pool)).filter(Boolean), tokens: tokenMap(tokens)};
    }, 'pools');
    const body = state.status === 'loading' ? loading() : state.status === 'error' ? failed('Pools could not be loaded', retry)
      : !state.value.pools.length ? empty('No pools yet') : h('div', {className: 'market-pools'}, ...state.value.pools.map(pool => {
        const to = `/contract/${encodeURIComponent(pool.id)}`, name = pairName(pool, state.value.tokens);
        return h('article', {key: pool.id, className: 'market-card market-pool', 'aria-label': name},
          h('div', {className: 'market-pool-head'},
            h('div', {className: 'market-pool-name'},
              h('h2', {className: 'market-pool-title'}, link(to, h('span', {translate: 'no'}, name), {state: {from: 'pools'}})),
              h('code', {className: 'market-id', translate: 'no'}, pool.id)),
            link(to, 'View pool', {className: 'market-action', state: {from: 'pools'}})),
          h('div', {className: 'market-boxes'}, ...poolFigures(pool, state.value.tokens, money, {places: 2})));
      }));
    return page('pools',
      h(PageHeader, {title: 'Pools', hint: 'pool', lede: 'Each pool holds two tokens that people swap between, and what it holds sets its price.'}),
      body);
  }

  // ---- Contracts ---------------------------------------------------------------------

  function owner(value) {
    if (value === 'protocol') return h('span', {className: 'market-owner-network'}, 'Network');
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) return figure('—');
    return h('span', {className: 'market-owner'},
      link(`/account/${value}`, h('span', {translate: 'no', title: value}, shortIdentifier(value)), {className: 'market-address'}), nameTag(value));
  }
  const status = active => active === true ? h('span', {className: 'market-status is-active'}, 'Active')
    : active === false ? h('span', {className: 'market-status is-inactive'}, 'Inactive') : figure('—');
  const kindText = type => { const kind = contractKind(type); return h('span', kind.known ? {} : {translate: 'no'}, kind.name); };
  const typeOf = contract => contract?.raw_contract_type ?? contract?.type ?? contract?.contract_type;

  function ContractsView() {
    const [state, retry] = useRead(async () => {
      const [contracts, pools, tokens] = await Promise.all([api.contracts(), settled(api.pools({optional: true})), settled(api.tokens())]);
      return {contracts: list(contracts) || [], pools: new Map((list(pools.value) || []).map(pool => poolShape(pool)).filter(Boolean).map(pool => [pool.id, pool])),
        tokens: tokenMap(tokens.value)};
    }, 'contracts');
    const rows = state.status === 'ready' ? state.value.contracts.filter(row => typeof (row.contract_id ?? row.id) === 'string') : [];
    return page('contracts',
      h(PageHeader, {title: 'Contracts', hint: 'contract', lede: 'Programs stored on the chain, such as liquidity pools, and who owns them.'}),
      state.status === 'loading' ? loading() : state.status === 'error' ? failed('Contracts could not be loaded', retry) : !rows.length ? empty('No contracts yet') :
        h('div', {className: 'history-table-wrap market-table-wrap'},
          h('table', {className: 'history-table market-table market-contracts'},
            h('caption', {className: 'sr-only'}, 'Contracts'),
            h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'Contract'), h('th', {scope: 'col'}, 'Kind'),
              h('th', {scope: 'col'}, term('contract-owner', 'Owner')), h('th', {scope: 'col'}, 'Status'))),
            h('tbody', null, ...rows.map(row => {
              const id = row.contract_id ?? row.id, pool = state.value.pools.get(id);
              return h('tr', {key: id},
                h('td', {'data-label': 'Contract', className: 'market-token-cell'},
                  link(`/contract/${encodeURIComponent(id)}`, h('code', {translate: 'no'}, id), {className: 'market-contract-link', state: {from: 'contracts'}}),
                  pool ? h('span', {className: 'market-quiet'}, `${pairName(pool, state.value.tokens)} pool`) : null),
                h('td', {'data-label': 'Kind'}, kindText(typeOf(row))),
                h('td', {'data-label': 'Owner'}, owner(row.owner)),
                h('td', {'data-label': 'Status'}, status(row.is_active)));
            })))));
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
      const tokens = swap ? await settled(api.tokens()) : {value: null};
      return {contract, swap: swap ? {...swap, active: typeof contract.is_active === 'boolean' ? contract.is_active : null} : null, tokens: tokenMap(tokens.value)};
    }, 'contract:' + id);
    const ready = state.status === 'ready' ? state.value : null;
    const swap = ready?.swap ?? null;
    const history = usePriceHistory(Boolean(swap) && id === PRICE_POOL && network === 'mainnet');
    // A pool came from the Pools list unless the reader came from Contracts.
    const fromPools = from === 'pools' || from !== 'contracts' && Boolean(swap);
    const back = fromPools ? {to: '/pools', label: 'Back to Pools'} : {to: '/contracts', label: 'Back to Contracts'};
    if (!ready) return page('contract', h(RecordHeader, {back, icon: 'contract', title: 'Contract', id, copyLabel: 'Copy contract ID'}),
      state.status === 'loading' ? loading() : failed('This contract could not be loaded', retry));
    if (!ready.contract) return page('contract', h(RecordHeader, {back, icon: 'contract', title: 'Contract', id, copyLabel: 'Copy contract ID'}), empty('Contract not found'));
    const {contract, tokens} = ready, kind = contractKind(typeOf(contract));
    const title = swap ? `${pairName(swap, tokens)} pool` : kind.name;
    const created = Number.isSafeInteger(contract.created_slot) && contract.created_slot >= 0 ? contract.created_slot : null;
    const details = [
      fact('Kind', swap ? term('pool', 'Liquidity pool') : kindText(typeOf(contract)), 'kind'),
      fact(term('contract-owner', 'Owner'), owner(contract.owner), 'owner'),
      swap ? fact('Tokens', h('span', {className: 'market-stack'}, ...[swap.token_a, swap.token_b].map(token =>
        h('span', {key: token}, link(`/token/${encodeURIComponent(token)}`, h('span', {translate: 'no'}, symbolOf(tokens.get(token), token)))))), 'tokens') : null,
      swap ? fact('Share of supply', h('span', {className: 'market-stack'}, ...[[swap.token_a, swap.reserveA], [swap.token_b, swap.reserveB]].map(([token, held]) => {
        const share = shareFraction(held, tokens.get(token)?.current_supply);
        return h('span', {key: token, className: 'market-share'}, h('span', {translate: 'no'}, symbolOf(tokens.get(token), token)), ' ', figure(percent(share)));
      })), 'share') : null,
      created !== null ? fact('Created in', created > 0 ? blockLink(created) : 'At the start of the chain', 'created') : null,
      fact('Status', status(contract.is_active), 'status'),
      ...registryFacts(contract),
    ];
    return page('contract',
      h(RecordHeader, {back, icon: swap ? 'pool' : 'contract', title, id, copyLabel: 'Copy contract ID'}),
      swap ? h('div', {className: 'market-cards'},
        h('section', {className: 'market-card market-lead', 'aria-label': 'Pool'}, h('div', {className: 'market-boxes is-stacked'}, ...poolFigures(swap, tokens, money, {headingLevel: 'h2'}))),
        h('section', {className: 'market-card', 'aria-label': 'Details'}, h('dl', {className: 'market-facts'}, ...details)))
        : h('div', {className: 'market-cards'}, h('section', {className: 'market-card', 'aria-label': 'Details'}, h('dl', {className: 'market-facts'}, ...details)),
          registryAddresses(contract)),
      swap ? h(PoolHistory, {history, swap, tokens, money}) : null,
      rawState(contract));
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
      const store = history.createPriceHistory({...(typeof fetchImpl === 'function' ? {fetchImpl} : {}), now, storage});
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

  function PoolHistory({history, swap, tokens, money}) {
    if (!history || history.status === 'off' || history.status === 'absent' || !history.tools && history.status !== 'loading') return null;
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
      table: value ? {caption: 'Price after each change, newest first', total: samples.length,
        columns: [{key: 'time', label: 'Time', format: row => formatDateTime(row.timeMs)}, {key: 'price', label: 'Price', numeric: true, format: priceText},
          {key: 'what', label: 'What happened', format: row => row.kind === 'change' ? say(what(row)) : '—'}],
        rows: [...samples].reverse().map((row, index) => ({...row, key: String(row.slot) + ':' + index}))} : null},
      history.status === 'loading' ? loading()
        : history.status === 'failed' ? h('div', {className: 'history-state', role: 'alert'}, h('p', null, 'This range could not be loaded.'),
          h('button', {type: 'button', onClick: history.retry}, 'Try again'))
        : h(PriceSteps, {value, charts: history.tools.charts, priceAt: history.tools.priceAt, priceText, tickText: tick => axisText(tick, sample => priceIn(sample, 2))}));
    return h('div', {className: 'market-history'}, frame,
      history.status === 'ready' && changes.length ? h('section', {className: 'market-section'},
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
                decimalsA === null ? figure('—') : amount(sample.reserveA, decimalsA, symbolA), decimalsB === null ? figure('—') : amount(sample.reserveB, decimalsB, symbolB))),
              h('td', {'data-label': 'Price after', className: 'is-numeric'}, figure(priceText(sample))),
              h('td', {'data-label': 'Transaction'}, typeof sample.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,128}$/.test(sample.signature)
                ? link(`/tx/${sample.signature}`, h('span', {translate: 'no', title: sample.signature}, shortIdentifier(sample.signature)), {className: 'market-address'})
                : Number.isSafeInteger(sample.slot) && sample.slot > 0 ? blockLink(sample.slot) : figure('—')))))))) : null);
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
  function PriceSteps({value, charts, priceAt = null, priceText, tickText}) {
    const [holder, width] = useWidth(), [active, setActive] = React.useState(-1), [moment, setMoment] = React.useState(null);
    const hintRef = React.useRef(null);
    if (hintRef.current === null) hintRef.current = 'market-hint-' + (++plots);
    const fromMs = value.fromMs, toMs = Math.max(value.toMs, fromMs + 1);
    const points = value.samples.map(sample => ({x: Math.max(sample.timeMs, fromMs), y: samplePrice(sample), sample})).filter(point => point.y !== null);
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
    const rows = point ? [`1 XRS = ${inGap ? gapText : priceText(point.sample)}`] : [];
    const pick = event => {
      const found = attempt(() => { const box = event.currentTarget.getBoundingClientRect(), scale = box.width > 0 ? layout.width / box.width : 1;
        const x = (event.clientX - box.left) * scale;
        return {index: heldIndex(layout.xs, x), timeMs: fromMs + Math.min(1, Math.max(0, (x - layout.plot.left) / span)) * (toMs - fromMs)}; }, null);
      if (!found || found.index < 0) return;
      if (found.index !== at) setActive(found.index);
      setMoment(gaps[found.index + 1] === true ? found.timeMs : null);
    };
    const events = layout.data.length ? {tabIndex: 0, role: 'group', 'aria-label': say('Price over time'), 'aria-describedby': hintRef.current,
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

  const VIEWS = Object.freeze({tokens: TokensView, token: TokenView, pools: PoolsView, contracts: ContractsView, contract: ContractView});
  return function MarketRoute({view, Fallback = null} = {}) {
    const View = typeof view === 'string' && Object.hasOwn(VIEWS, view) && api ? VIEWS[view] : null;
    if (!View) return Fallback ? h(Fallback) : null;
    return h(View, {key: view});
  };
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

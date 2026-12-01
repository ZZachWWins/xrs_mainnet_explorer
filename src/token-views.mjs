// The Tokens list and one token's page, built to open as fast with a million tokens as with two.
// A list page reads one page of 25 and never the whole list; a token's page reads its own record
// and a fixed number of small reads (holders, launch, pools, the block it was read at). The
// Xeris list (the network's own tokens and the tokens the owner has checked) comes inside the
// bundle; its mark has its own column and its own fact row, where a token's own name or
// description can never stand. Names, symbols and descriptions are the chain's text: cleaned,
// cut, set apart with translate="no", never translated and never used to load anything.
//
// Sentences with a token, a wallet or a block in them are slot templates: one English text with
// named places ("{token} was made in block {block}."), translated whole, with each place filled
// by its own part. A sentence with only a number in it is one text a pattern answers.
import {createPageKit} from './page-kit.mjs';
import {shortIdentifier} from './activity.mjs';
import {numberLocale, localText, localCount} from './numbers.mjs';
import {NETWORKS} from './network.mjs';
import {isTokenId, isCursorText, searchText} from './token-ids.mjs';
import {fold} from './token-fold.mjs';
import * as siteList from './verified-tokens.mjs';
const {WEB_ADDRESS, shownText, NETWORK_TOKENS} = siteList;
import {tokenPrice, holdersCheck, ratioText as poolRatioText, XRS_TOKEN, USDC_TOKEN, QUOTE_DECIMALS, FLOOR_XRS_RAW} from './token-value.mjs';
import {NO_PRICE_TEXT, SOME_POOLS_CHECKED} from './money-views.mjs';

/** The pool the explorer's XRS price comes from. */
export const PRICE_POOL = 'xrs-xusdc-mainnet-v1';
export const PAGE_SIZE = 25;
const U64_MAX = 18_446_744_073_709_551_615n;
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const QUOTE_SYMBOLS = Object.freeze({[XRS_TOKEN]: 'wXRS', [USDC_TOKEN]: 'xUSDC'});
// What a chain text may hold at most, as the design fixes it.
const SYMBOL_MAX = 20, NAME_MAX = 64, POLICY_MAX = 32, DESCRIPTION_MAX = 280, ID_SHOWN_MAX = 28;
// Pages of the Xeris list shown on /tokens?show=list, and the network's own tokens' Xeris list words.
const MARK_TEXT = Object.freeze({network: 'Made by the Xeris network', checked: 'Checked by Xeris'});

/** Every fixed English string these pages can show, for the page translator's catalog. */
export const TOKEN_TEXT = Object.freeze([
  'Tokens', 'Tokens on the Xeris list', 'All tokens on the Xeris list', 'All tokens', 'Find a token', 'Name, symbol or ID', 'Show',
  'In order of token ID.', 'The newest tokens, with the network\'s own first.', 'Xeris list', 'Made by the Xeris network', 'Checked by Xeris',
  'Not on the Xeris list', 'Name hidden by Xeris', 'Token', 'ID', 'Total supply', 'None yet', 'Created', 'At the start of the chain',
  'Supply limit', 'Decimals', 'Right to issue more', 'Issuing rule', 'No one', 'Price', 'Launch', 'What the maker wrote',
  'The launch is still open.', 'Pools found', 'Pair', 'Price in the pool', 'In the pool', 'Fee', 'Holders', 'Wallet', 'Balance',
  'Share of the total supply', 'Holds the right to issue more', 'Started its launch', 'Every token on Xeris. Look one up by name, symbol or ID.',
  'No tokens yet', 'Tokens could not be loaded', 'No token found with this name', 'Name search is not available right now',
  'You can still open a token by its full ID.', 'Names can be spelled many ways. Try the symbol or the token\'s ID.',
  'More than 25 match. Add more letters.', 'Only the ID tells them apart: get it from the project itself, then compare.', 'None exists yet.',
  'Total supply has reached the limit.', 'This token\'s name contains a web address.', 'This token\'s description contains a web address.',
  'This token\'s name uses the words of a Xeris mark. It is not on the Xeris list.',
  'The network\'s list of holders for this token adds up to more than exists, so the balances are not shown.',
  'The list cannot be read past this point.', 'Too many to list here. Open a token or pool by its ID.', 'The search took too long',
  'Testnet is slow to answer. Try again in a minute.', 'Not the XRS coin: different ID', 'First', 'Previous', 'Next', 'Tokens pages',
  'Holder pages', 'Tokens, 25 per page', 'Back to Tokens', 'Copy token ID', 'Loading…', 'Try again', 'The network could not be reached.',
  'This token could not be loaded', 'Token not found', 'Added to the list', 'Tokens on the Xeris list, 25 per page', 'Holders, 25 per page',
  'Pools found for this token', 'Tokens found', 'Testnet holds too many tokens for the explorer to read right now.',
  'Some of these could not be read just now.', 'This token\'s ID cannot be opened on its own page.', 'Check the ID, or look the token up by name.',
  'Find a token', 'Holders could not be loaded. The network could not be reached.', 'Tokens sitting in a pool are not counted as held by a wallet.',
  'This token\'s description uses the words of a Xeris mark. It is not on the Xeris list.',
  ...Object.values(NO_PRICE_TEXT), SOME_POOLS_CHECKED,
]);

// ---- Amounts and identifiers --------------------------------------------------------

/** A raw amount (a safe integer, a bigint or digit text) as a BigInt; null for anything else. Sums of u64 values are allowed. */
export function amountOf(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,39})$/.test(value) ? BigInt(value) : null;
}
const goodDecimals = value => Number.isInteger(value) && value >= 0 && value <= 18;
const decimalsOf = row => {
  const value = typeof row?.decimals === 'string' && /^\d{1,2}$/.test(row.decimals) ? Number(row.decimals) : row?.decimals;
  return goodDecimals(value) ? value : null;
};
/** A block number as the node writes it (a number or digit text); null for anything else. */
export function slotOf(value) {
  const number = typeof value === 'string' && /^(?:0|[1-9]\d{0,15})$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}
const grouped = whole => whole.toLocaleString('en-US');

/**
 * A raw amount in whole tokens, in English digits, rounded DOWN to at most `places` decimals
 * ("999,999,999.9999" for 999,999,999.99995), so a figure is never shown larger than it is.
 * An amount above zero that would round down to nothing reads "<0.0001". Null when unusable.
 */
export function downText(raw, decimals, places = 4) {
  const amount = amountOf(raw);
  if (amount === null || !goodDecimals(decimals) || !Number.isInteger(places) || places < 0) return null;
  const base = 10n ** BigInt(decimals), whole = amount / base;
  let fraction = amount % base, shown = decimals;
  if (decimals > places) { fraction /= 10n ** BigInt(decimals - places); shown = places; }
  const tail = shown ? String(fraction).padStart(shown, '0').replace(/0+$/, '') : '';
  if (whole === 0n && !tail && amount > 0n) return places ? '<0.' + '0'.repeat(places - 1) + '1' : '<1';
  return grouped(whole) + (tail ? '.' + tail : '');
}
/** The exact amount in whole tokens, every decimal kept ("999,999,999.99995"), for a title. */
export const exactText = (raw, decimals) => downText(raw, decimals, 18);

/**
 * Text that came from the chain, safe to show: shownText() of the Xeris list module (no control
 * characters and nothing that draws as nothing, one line), cut to `max` characters. '' when
 * nothing visible is left, so a token whose symbol and name draw as blanks is named by its ID.
 */
export function clean(value, max = 40) {
  const text = shownText(value);
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
}

/** An ID as a list shows it: whole up to 28 characters, otherwise its head, "…" and its last 8. */
export function middleId(id, max = ID_SHOWN_MAX) {
  const chars = Array.from(String(id ?? ''));
  return chars.length > max ? chars.slice(0, max - 9).join('') + '…' + chars.slice(-8).join('') : chars.join('');
}

/** A share as a fraction from 0 to 1 for the reader's percent: never 100% unless it is all, never 0% unless it is none. */
export function shareFraction(part, whole) {
  const p = amountOf(part), w = amountOf(whole);
  if (p === null || w === null || w === 0n || p > w) return null;
  if (p === w) return 1;
  const fraction = Number(p * 100_000_000n / w) / 100_000_000;
  return p > 0n ? Math.min(0.9999, Math.max(1e-9, fraction)) : 0;
}

/** The reader's way of writing a percent ("0.3%", "0,3 %"), up to two places; "<0.01%" for a sliver. */
export function percentText(fraction, locale = numberLocale()) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return '—';
  try {
    const format = new Intl.NumberFormat(locale, {style: 'percent', maximumFractionDigits: 2});
    return fraction > 0 && fraction < 0.0001 ? '<' + format.format(0.0001) : format.format(fraction);
  } catch { return '—'; }
}

/** A pool fee of `bps` hundredths of a percent as a fraction (30 → 0.003). Null for anything that is not a fee. */
export const feeFraction = bps => Number.isInteger(bps) && bps >= 0 && bps < 10_000 ? bps / 10_000 : null;

/** True for a wallet address; a mint authority that is not one but is ID-shaped is a contract. */
export const isAddress = value => typeof value === 'string' && ADDRESS.test(value);

// ---- Slot templates -----------------------------------------------------------------

const PLACE = /\{([a-z]{1,12})\}/g;
const placesOf = text => [...String(text).matchAll(PLACE)].map(found => found[1]).sort().join(' ');
/**
 * The pieces of a slot template: [{text}|{slot}], from the reader's wording when it keeps every
 * place exactly once, else from the English. `wording` gives the translation (or the template).
 */
export function templateParts(template, wording = null) {
  let text = template;
  if (typeof wording === 'function') {
    let said = null;
    try { said = wording(template); } catch { said = null; }
    if (typeof said === 'string' && said.trim() && said.length <= 600 && placesOf(said) === placesOf(template)) text = said;
  }
  const parts = [];
  let at = 0;
  for (const found of text.matchAll(PLACE)) {
    if (found.index > at) parts.push({text: text.slice(at, found.index)});
    parts.push({slot: found[1]});
    at = found.index + found[0].length;
  }
  if (at < text.length) parts.push({text: text.slice(at)});
  return parts;
}

// ---- Addresses on this site ---------------------------------------------------------

const enc = encodeURIComponent;
/** The query of /tokens: {q, show, after, page}. A cursor that is not one, or a page that is not a count, is dropped. */
export function tokensQuery(search) {
  let params;
  try { params = new URLSearchParams(typeof search === 'string' ? search : ''); } catch { params = new URLSearchParams(); }
  const q = params.get('q');
  const after = params.get('after'), page = Number(params.get('page'));
  return {q: typeof q === 'string' && q.trim() ? q.slice(0, 256) : null, show: params.get('show') === 'list' ? 'list' : 'all',
    after: isCursorText(after) ? after : null, page: Number.isSafeInteger(page) && page >= 1 && page <= 1_000_000 ? page : null};
}

// Cursors this visit has seen, so a later page knows its number and the page before it. A
// shared or reloaded link is not in here: it says where it starts instead of a page number.
const trails = new Map();
const TRAIL_MAX = 2000;
/** Remembers that `next` follows the page that starts after `after` (page `page`). */
export function rememberNext(list, after, page, next) {
  // A cursor that does not move on names no new page.
  if (!isCursorText(next) || next === after || !Number.isSafeInteger(page)) return;
  if (trails.size >= TRAIL_MAX) trails.delete(trails.keys().next().value);
  trails.set(list + '\u0000' + next, {previous: after, page: page + 1});
}
/** {previous, page} for a page that starts after `after`, when this visit came to it from the page before; else null. */
export function trailOf(list, after) {
  return after === null ? {previous: undefined, page: 1} : trails.get(list + '\u0000' + after) ?? null;
}
export const forgetTrails = () => trails.clear();

/** Runs `work` on each item, at most `size` at a time. */
async function eachAtMost(items, size, work) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(size, items.length)}, async () => { while (next < items.length) { const at = next++; await work(items[at], at); } }));
}

/** A pool in the one shape the pages use: {id, token_a, token_b, reserve_a, reserve_b, fee_bps, is_active}; null when it is not one. */
export function poolRow(record, id = record?.pool_id ?? record?.id ?? record?.contract_id) {
  const state = record?.params && typeof record.params === 'object' ? record.params : record?.state && typeof record.state === 'object' && !record.token_a ? record.state : record;
  if (!state || typeof id !== 'string' || !isTokenId(id) || !isTokenId(state.token_a) || !isTokenId(state.token_b)) return null;
  const a = amountOf(state.reserve_a), b = amountOf(state.reserve_b);
  if (a === null || b === null || a > U64_MAX || b > U64_MAX) return null;
  const active = typeof record?.is_active === 'boolean' ? record.is_active : typeof state.is_active === 'boolean' ? state.is_active : null;
  return {id, token_a: state.token_a, token_b: state.token_b, reserve_a: String(a), reserve_b: String(b),
    fee_bps: Number.isInteger(state.fee_bps) && state.fee_bps >= 0 && state.fee_bps < 10_000 ? state.fee_bps : null, is_active: active,
    // Reserves that are a copy kept from an earlier visit (the API's `stale`), so they never turn into money.
    ...(record?.stale === true ? {stale: true} : {})};
}

// ---- The pages ------------------------------------------------------------------------

/**
 * `tools`: {Link, useNavigate, useParams, useLocation, api, kit, network}. Returns
 * {TokensView, TokenView, parts}; `parts` are the pieces the Pools and Contracts lists share.
 */
export function createTokenViews(React, tools = {}) {
  const h = React.createElement;
  const {Link = 'a', api = null} = tools;
  const network = tools.network === 'testnet' ? 'testnet' : 'mainnet', mainnet = network === 'mainnet';
  const useParams = typeof tools.useParams === 'function' ? tools.useParams : () => ({});
  const useLocation = typeof tools.useLocation === 'function' ? tools.useLocation : () => null;
  const useNavigate = typeof tools.useNavigate === 'function' ? tools.useNavigate : () => null;
  const K = tools.kit || {};
  // The Xeris list: the one inside the bundle, or (for tests) one made by createVerifiedTokens().
  const trust = tools.verified && typeof tools.verified.listed === 'function' ? tools.verified : siteList;
  const {PageHeader, RecordHeader, CopyButton} = createPageKit(React, {Link, kit: K});
  const attempt = (run, fallback = null) => { try { return run() ?? fallback; } catch { return fallback; } };
  const wording = text => attempt(() => typeof K.t === 'function' ? K.t(text) : text, text);
  const useMoney = () => typeof K.useMoney === 'function' ? K.useMoney() : null;
  const fiat = props => typeof K.Fiat === 'function' ? h(K.Fiat, props) : null;
  const term = (id, text) => typeof K.Term === 'function' ? h(K.Term, {id}, text) : text;
  const hint = id => typeof K.Hint === 'function' ? h(K.Hint, {id}) : null;
  const nameTag = address => typeof K.NameTag === 'function' ? h(K.NameTag, {address}) : null;
  const link = (to, children, props = {}) => h(Link, {to, ...props}, children);
  // Chain text sits in its own element with dir="auto": the browser isolates it, so a symbol written right to left
  // never carries the "=" or the figure beside it into its own run ("1 אבג = 0.009 wXRS" stays in that order).
  const chain = (text, props = {}) => h('span', {translate: 'no', dir: 'auto', ...props}, text);
  /** A symbol beside a figure: isolated, in its own element, with the space before it outside the isolate. */
  const unit = symbol => h('span', {className: 'market-unit'}, ' ', h('bdi', null, symbol));
  const figure = (text, props = {}) => h('span', {translate: 'no', ...props, className: 'market-num' + (props.className ? ' ' + props.className : '')}, text);
  const count = value => localCount(value);
  const tokenPath = id => `/token/${enc(id)}`;
  const isListed = id => trust.listed(network).some(entry => entry.token_id === id);

  /**
   * One slot template as React children: its words, and each place filled by its part. The
   * words come from the reader's catalog when it has this template; every part keeps its own
   * translate="no". The template is written out at each call, so the catalog can collect it.
   */
  function translated(template, slots = {}) {
    return templateParts(template, wording).map((part, index) => part.text !== undefined ? part.text
      : h(React.Fragment ?? 'span', {key: 's' + index}, Object.hasOwn(slots, part.slot) ? slots[part.slot] : '{' + part.slot + '}'));
  }

  /** A whole amount: figure and symbol, rounded down, the exact figure in its title. */
  function amount(raw, decimals, symbol = null, {zero = null} = {}) {
    const text = downText(raw, decimals);
    if (text === null) return figure('—');
    if (zero !== null && amountOf(raw) === 0n) return zero;
    // The exact figure in the title is written in the reader's digits, as the figure beside it is.
    const exact = exactText(raw, decimals);
    return h('span', {className: 'market-amount', translate: 'no', title: exact && exact !== text ? localText(exact) + (symbol ? ' ' + symbol : '') : undefined},
      h('span', {className: 'market-num'}, localText(text)), symbol ? unit(symbol) : null);
  }
  const blockLink = slot => slot > 0 ? link(`/block/${slot}`, figure(count(slot)), {className: 'market-sentence-link'}) : null;
  // A shortened wallet or contract is named by what it shows, as on the Wallets page; the whole value is in its title.
  const walletLink = address => link(`/account/${address}`, h('span', {translate: 'no', title: address}, shortIdentifier(address)), {className: 'market-address'});
  const contractLink = (id, props = {}) => link(`/contract/${enc(id)}`, h('span', {translate: 'no', title: id}, middleId(id)), {className: 'market-address', ...props});

  // ---- Reading -----------------------------------------------------------------------

  /** Runs `read` for `key` and again on retry: {status: 'loading'|'ready'|'error', value, error}. */
  function useRead(read, key, enabled = true) {
    const [state, setState] = React.useState({status: 'loading', key, value: null, error: null});
    const [turn, setTurn] = React.useState(0);
    React.useEffect(() => {
      if (!enabled) return undefined;
      let alive = true;
      setState({status: 'loading', key, value: null, error: null});
      Promise.resolve().then(read).then(
        value => { if (alive) setState({status: 'ready', key, value, error: null}); },
        error => { if (alive) setState({status: 'error', key, value: null, error}); });
      return () => { alive = false; };
    }, [key, turn, enabled]);
    const shown = state.key === key ? state : {status: 'loading', key, value: null, error: null};
    return [shown, () => setTurn(value => value + 1)];
  }
  const settled = run => Promise.resolve().then(run).then(value => ({ok: true, value}), error => ({ok: false, value: null, error}));
  const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

  /**
   * One token by its exact ID: the API's one-read lookup, which itself reads past IDs that sort
   * just below this one and never answers with another token. Never a second read here.
   */
  async function exactToken(id, {optional = false} = {}) {
    const row = await api.token(id, optional ? {optional: true} : {});
    return plain(row) && row.token_id === id ? row : null;
  }

  /**
   * Symbols, names and decimals of some tokens: Map<id, row>. The network's own two are known from
   * the bundle and cost no read; the rest are one tokenMeta() call, whose misses stay missing (the
   * API has just tried them). Never fails: a token that could not be read is simply not in the map.
   */
  const ownMeta = new Map((NETWORK_TOKENS[network] || []).map(entry => [entry.token_id,
    {token_id: entry.token_id, symbol: entry.symbol, name: entry.name, decimals: entry.decimals}]));
  const knownMeta = ids => new Map([...new Set(ids)].filter(id => ownMeta.has(id)).map(id => [id, ownMeta.get(id)]));
  async function metaOf(ids) {
    const found = knownMeta(ids);
    const wanted = [...new Set(ids)].filter(id => typeof id === 'string' && !found.has(id));
    if (!wanted.length || typeof api?.tokenMeta !== 'function') return found;
    const read = await settled(() => api.tokenMeta(wanted));
    if (read.ok && read.value instanceof Map) for (const [id, row] of read.value) if (wanted.includes(id) && plain(row)) found.set(id, row);
    return found;
  }
  /**
   * The same, for a page that is already drawn: the network's own tokens at once, the others when
   * their one read lands. The page never waits for it; until then a token is named by its ID.
   */
  function useMeta(ids) {
    const key = [...new Set(ids)].sort().join(',');
    const [state, setState] = React.useState({key: null, value: null});
    React.useEffect(() => {
      if (!key) return undefined;
      let alive = true;
      metaOf(key.split(',')).then(value => { if (alive) setState({key, value}); }, () => {});
      return () => { alive = false; };
    }, [key]);
    return state.key === key && state.value ? state.value : knownMeta(ids);
  }

  const loading = (words = 'Loading…') => h('div', {className: 'view-loading', role: 'status'}, h('span', {className: 'loading-circle', 'aria-hidden': 'true'}), h('span', null, words));
  // Past the proxy's limits Testnet's whole registry cannot be read: no token can be listed, searched or opened, and
  // trying again does not help. The network did answer, so this is never "could not be reached".
  const TOO_LARGE_TEXT = 'Testnet holds too many tokens for the explorer to read right now.';
  /**
   * The failure of a list or record: the registry too large (no retry), "Too many to list here" for an
   * answer past the size the browser takes, else the title and Try again. `level` is the heading's tag
   * (h3 inside a section that has its own h2); `tokens` says the read was of Testnet's token registry.
   */
  function failed(title, retry, error = null, {level = 'h2', tokens = false} = {}) {
    if (error?.code === 'TOO_LARGE_REGISTRY' || tokens && !mainnet && error?.code === 'TOO_MANY')
      return h('section', {className: 'history-state', role: 'status'}, h(level, null, TOO_LARGE_TEXT));
    if (error?.code === 'TOO_MANY') return h('section', {className: 'history-state'}, h(level, null, 'Too many to list here. Open a token or pool by its ID.'));
    return h('section', {className: 'history-state', role: 'alert'}, h(level, null, title),
      h('p', null, 'The network could not be reached.'), h('button', {type: 'button', onClick: retry}, 'Try again'));
  }
  const emptyIn = (level, title, ...lines) => h('section', {className: 'history-state'}, h(level, null, title), ...lines);
  const empty = (title, ...lines) => emptyIn('h2', title, ...lines);
  const page = (view, ...children) => h('main', {className: 'history-view market-view market-' + view}, ...children);
  const note = (children, key) => h('p', {key, role: 'note', className: 'market-note'}, children);
  const quiet = (children, props = {}) => h('p', {...props, className: 'market-quiet-line' + (props.className ? ' ' + props.className : '')}, children);

  /**
   * After a pager link or a search was followed (the link's state says so), the section's heading
   * takes focus once the new rows are drawn: the address changed only in its query, so the site's
   * own focus handler does not run, and the link that was pressed is gone. The heading scrolls into
   * view with it. `key` changes with each page.
   */
  function useFocusAfter(headingId, drawn, key, reason = 'pager') {
    const location = attempt(() => useLocation()) || {};
    const asked = Boolean(location.state?.[reason]);
    React.useEffect(() => {
      if (drawn && asked) attempt(() => globalThis.document?.getElementById(headingId)?.focus());
    }, [drawn, asked, key]);
  }

  /**
   * First / Previous / Next as links. `previous` is the address of the page before, shown only
   * when this visit has it; `next` null ends the list; `stopped` says the list cannot be read further.
   */
  function Pager({label, first = null, previous = null, next = null, stopped = false}) {
    if (!first && !previous && !next && !stopped) return null;
    const state = {pager: true};
    return h('nav', {className: 'history-pagination market-pager', 'aria-label': label},
      h('div', {className: 'history-pagination-controls'},
        first ? link(first, 'First', {className: 'market-pager-link', state}) : null,
        previous ? link(previous, 'Previous', {className: 'market-pager-link', rel: 'prev', state}) : null),
      stopped ? h('p', {className: 'market-pager-stop'}, 'The list cannot be read past this point.') : h('span', null),
      h('div', {className: 'history-pagination-controls is-end'},
        next ? link(next, 'Next', {className: 'market-pager-link', rel: 'next', state}) : null));
  }
  /**
   * The pager and the line above a table for a list read by cursor: "Page: 3" when this visit came
   * here page by page, otherwise "25 tokens, starting after <ID>".
   */
  function cursorPaging(list, {after, result, path, extra = ''}) {
    const trail = trailOf(list, after);
    const pageNumber = trail?.page ?? null;
    if (result?.next) rememberNext(list, after, pageNumber ?? Number.NaN, result.next);
    const to = (cursor, number) => path + '?' + (extra ? extra + '&' : '') + (cursor == null ? '' : `after=${enc(cursor)}` + (number ? `&page=${number}` : ''));
    const clip = text => text.replace(/[?&]$/, '');
    const previous = trail && after !== null ? clip(to(trail.previous ?? null, trail.page - 1 > 1 ? trail.page - 1 : null)) : null;
    return {
      pageNumber,
      first: after !== null ? clip(to(null)) : null,
      previous: previous && trail.previous == null ? clip(to(null)) : previous,
      next: result?.next ? to(result.next, pageNumber ? pageNumber + 1 : null) : null,
      stopped: result?.stopped === true,
    };
  }
  /** The line above a paged table, read out when a new page is drawn. */
  const hints = (...items) => h('div', {className: 'market-hints', role: 'status'}, ...items);

  // ---- The token's names, in lists and on its page -------------------------------------

  /** Where a row uses the words of a Xeris mark: 'name', 'symbol', 'description' or null (the Xeris list module's one rule). */
  const markWordsIn = row => attempt(() => typeof trust.markWordsIn === 'function' ? trust.markWordsIn(row, network)
    : trust.markWords(row, network) === true ? 'name' : null);
  /**
   * What a row may show of itself: {symbol, name, hidden, lookalike, markWords, describedMarkWords, idAfter, mark}
   * for this network. `markWords` is the name or symbol using a mark's words; `describedMarkWords` the maker's
   * description doing so. `idAfter` is the Xeris list module's idAfterSymbol(): the symbol is followed by the ID
   * wherever the token is named (a caller adds a symbol shared in view, and a hidden token).
   */
  function identity(row, {description = null, tipSlot} = {}) {
    const id = row?.token_id;
    const secret = attempt(() => trust.hidden(network, id), false) === true;
    const symbol = secret ? '' : clean(row?.symbol, SYMBOL_MAX), name = secret ? '' : clean(row?.name, NAME_MAX);
    const lookalike = secret ? null : attempt(() => trust.networkLookalikeOf(row, network));
    const markWords = !secret && Boolean(markWordsIn({token_id: id, name: row?.name, symbol: row?.symbol}));
    return {id, symbol, name, hidden: secret, lookalike, markWords,
      describedMarkWords: !secret && typeof description === 'string' && markWordsIn({token_id: id, description}) === 'description',
      idAfter: secret || attempt(() => typeof trust.idAfterSymbol === 'function' ? trust.idAfterSymbol(row, network) : Boolean(lookalike) || markWords, true) === true,
      mark: attempt(() => trust.markOf(row, network, tipSlot === undefined ? {} : {tipSlot}))};
  }
  /** The short name of a token for a sentence or a heading: its symbol, else its name, else its ID. */
  const shortName = who => who.symbol || who.name || middleId(who.id);
  /** "Not Xeris USD Coin: different ID", or for the XRS coin itself "Not the XRS coin: different ID". */
  const notLine = lookalike => lookalike.coin ? 'Not the XRS coin: different ID'
    : translated('Not {name}: different ID', {name: chain(lookalike.name)});

  // ---- Tokens list ---------------------------------------------------------------------

  function TokenRow({row, entry = null, added = false}) {
    const id = typeof row?.token_id === 'string' ? row.token_id : entry?.token_id;
    // A token whose ID the routes cannot carry (Testnet has some with spaces) is written out, with no link.
    const readable = isTokenId(id) && row?.unlinked !== true;
    const who = row ? identity(row) : {id, symbol: clean(entry?.symbol, SYMBOL_MAX), name: clean(entry?.name, NAME_MAX), hidden: false, lookalike: null, markWords: false, mark: null};
    const decimals = row ? decimalsOf(row) : null, slot = row ? slotOf(row.created_slot) : null;
    const title = who.hidden ? null : who.symbol || who.name;
    const label = (title ? title + ' · ' : '') + id;
    const head = who.hidden ? h('span', {className: 'market-quiet'}, 'Name hidden by Xeris')
      : h('span', {className: 'market-token-name'}, chain(title || middleId(id)));
    return h('tr', {key: id},
      h('td', {'data-label': 'Token', className: 'market-token-cell'},
        readable ? link(tokenPath(id), head, {className: 'market-token-link', 'aria-label': label}) : head,
        !who.hidden && who.name && who.name !== title ? h('span', {className: 'market-quiet', translate: 'no', dir: 'auto'}, who.name) : null,
        who.lookalike ? h('span', {className: 'market-not'}, notLine(who.lookalike)) : null),
      // Empty when the token is not on the list; a phone card then leaves the cell and its label out.
      h('td', {'data-label': 'Xeris list', className: 'market-list-cell' + (who.mark ? '' : ' is-empty')}, who.mark ? MARK_TEXT[who.mark] : null),
      h('td', {'data-label': 'ID'}, readable
        ? link(tokenPath(id), h('code', {className: 'market-id', translate: 'no', title: id}, middleId(id)), {className: 'market-id-link', 'aria-label': id})
        : h('code', {className: 'market-id is-odd', translate: 'no', title: JSON.stringify(id)}, id)),
      h('td', {'data-label': 'Total supply', className: 'is-numeric'}, row ? amount(row.current_supply, decimals, null, {zero: 'None yet'}) : figure('—')),
      h('td', {'data-label': 'Created'}, slot === null ? figure('—') : slot === 0 ? 'At the start of the chain' : link(`/block/${slot}`, `Block ${count(slot)}`)),
      added ? h('td', {'data-label': 'Added to the list'}, entry?.added ? h('time', {dateTime: entry.added}, dateText(entry.added)) : figure('—')) : null);
  }
  const dateText = iso => attempt(() => new Date(iso + 'T00:00:00Z').toLocaleDateString(numberLocale(), {year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'}), iso);

  // Every token table shares one set of column widths, so tables stacked on one page line up.
  const TOKEN_COLUMNS = ['market-col-token', 'market-col-list', 'market-col-id', 'market-col-supply', 'market-col-created'];
  function TokenTable({rows, caption = 'Tokens, 25 per page', added = false}) {
    return h('div', {className: 'history-table-wrap market-table-wrap'},
      h('table', {className: 'history-table market-table market-tokens' + (added ? ' has-added' : '')},
        h('caption', {className: 'sr-only'}, caption),
        h('colgroup', null, ...[...TOKEN_COLUMNS, ...(added ? ['market-col-added'] : [])].map(name => h('col', {key: name, className: name}))),
        h('thead', null, h('tr', null,
          h('th', {scope: 'col'}, 'Token'),
          h('th', {scope: 'col'}, term('xeris-list', 'Xeris list')),
          h('th', {scope: 'col'}, term('token-id', 'ID')),
          h('th', {scope: 'col', className: 'is-numeric'}, term('total-supply', 'Total supply')),
          h('th', {scope: 'col'}, 'Created'),
          added ? h('th', {scope: 'col'}, 'Added to the list') : null)),
        h('tbody', null, ...rows.map(item => h(TokenRow, {key: item.row?.token_id ?? item.entry?.token_id, row: item.row, entry: item.entry, added})))));
  }

  /**
   * Reads each Xeris list entry with the exact one-read lookup, at most 3 at a time: {rows, failed}. A token the
   * network does not hold is left out; one whose read failed stays, with no figures, and `failed` says so.
   */
  async function readListed(entries) {
    const rows = new Array(entries.length).fill(null);
    let failedReads = 0;
    await eachAtMost(entries, 3, async (entry, at) => {
      try {
        const row = await exactToken(entry.token_id, {optional: true});
        rows[at] = row ? {row, entry} : {row: null, entry, absent: true};
      } catch (error) {
        // Testnet's registry past its limits: no entry can be read, which the block says as such.
        if (error?.code === 'TOO_LARGE_REGISTRY') throw error;
        failedReads++; rows[at] = {row: null, entry};
      }
    });
    return {rows: rows.filter(item => item && !item.absent), failed: failedReads > 0};
  }

  /** The search form: a GET form, read only when it is sent; the order is a sentence until other orders exist. */
  function TokensForm({q, show}) {
    const navigate = useNavigate();
    const [text, setText] = React.useState(q ?? ''), [choice, setChoice] = React.useState(show);
    React.useEffect(() => { setText(q ?? ''); setChoice(show); }, [q, show]);
    const submit = event => {
      if (typeof navigate !== 'function') return;
      attempt(() => event.preventDefault());
      const value = text.trim(), params = [];
      if (value) params.push('q=' + enc(value));
      if (choice === 'list') params.push('show=list');
      attempt(() => navigate('/tokens' + (params.length ? '?' + params.join('&') : ''), {state: {searched: true}}));
    };
    return h('form', {className: 'market-form', method: 'get', action: '/tokens', role: 'search', 'aria-label': 'Find a token', onSubmit: submit},
      mainnet ? null : h('input', {type: 'hidden', name: 'network', value: network}),
      h('label', {className: 'market-field market-field-text'}, h('span', {className: 'market-field-label'}, 'Find a token'),
        h('input', {type: 'search', name: 'q', value: text, placeholder: 'Name, symbol or ID', maxLength: 128, autoComplete: 'off', spellCheck: false,
          onChange: event => setText(String(event.target.value ?? ''))})),
      h('label', {className: 'market-field'}, h('span', {className: 'market-field-label'}, 'Show'),
        h('select', {name: 'show', value: choice, onChange: event => setChoice(event.target.value === 'list' ? 'list' : 'all')},
          h('option', {value: 'all'}, 'All tokens'), h('option', {value: 'list'}, 'Tokens on the Xeris list'))),
      h('button', {type: 'submit', className: 'market-form-send'}, 'Show'),
      // Search results are ranked by how well they match, so the list's order is said only above the list itself.
      q ? null : h('p', {className: 'market-form-order'}, mainnet ? 'In order of token ID.' : 'The newest tokens, with the network\'s own first.'));
  }

  function TokensView() {
    const location = attempt(() => useLocation()) || {};
    const query = tokensQuery(location.search);
    const listing = query.show === 'list' && !query.q;
    return page('tokens',
      h(PageHeader, {title: 'Tokens', hint: 'token', lede: 'Every token on Xeris. Look one up by name, symbol or ID.'}),
      h(TokensForm, {q: query.q, show: query.show}),
      query.q ? h(SearchResults, {key: 'q:' + query.q, q: query.q})
        : listing ? h(ListedTokens, {key: 'list:' + (query.page ?? 1), pageNumber: query.page ?? 1, all: true})
          : h(React.Fragment ?? 'div', null,
            query.after === null ? h(ListedTokens, {key: 'listed', pageNumber: 1, all: false}) : null,
            h(AllTokens, {key: 'all:' + (query.after ?? ''), after: query.after})));
  }

  /** "Tokens on the Xeris list": the first 25 with a link to the rest, or (all) the whole list, 25 per page, with the date each was added. */
  function ListedTokens({pageNumber, all}) {
    const entries = attempt(() => trust.listed(network), []);
    const pages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE)), at = Math.min(Math.max(1, pageNumber), pages);
    const shown = all ? entries.slice((at - 1) * PAGE_SIZE, at * PAGE_SIZE) : entries.slice(0, PAGE_SIZE);
    const [state, retry] = useRead(() => readListed(shown), 'listed:' + network + ':' + shown.map(entry => entry.token_id).join(','));
    // Only the whole list's own pager moves focus here; the block above All tokens leaves it to All tokens' pager.
    useFocusAfter('market-listed-title', all && state.status !== 'loading', at);
    const more = !all && entries.length > PAGE_SIZE;
    return h('section', {className: 'market-section market-listed', 'aria-labelledby': 'market-listed-title'},
      h('h2', {className: 'market-section-title', id: 'market-listed-title', tabIndex: -1}, term('xeris-list', 'Tokens on the Xeris list')),
      // A read that failed leaves its row without figures and without the mark; this says why.
      state.status === 'ready' && state.value.failed ? quiet('Some of these could not be read just now.', {className: 'market-listed-failed'}) : null,
      state.status === 'loading' ? loading() : state.status === 'error' ? failed('Tokens could not be loaded', retry, state.error, {tokens: true})
        : h(TokenTable, {rows: state.value.rows, caption: 'Tokens on the Xeris list, 25 per page', added: all}),
      more ? h('p', {className: 'market-more'}, link('/tokens?show=list', 'All tokens on the Xeris list')) : null,
      all && pages > 1 ? h(Pager, {label: 'Tokens pages', first: at > 1 ? '/tokens?show=list' : null,
        previous: at > 2 ? `/tokens?show=list&page=${at - 1}` : null, next: at < pages ? `/tokens?show=list&page=${at + 1}` : null}) : null);
  }

  /** "All tokens": one page of 25 in the node's ID order (Testnet: the network's own and the newest 100, no pager). */
  function AllTokens({after}) {
    const [state, retry] = useRead(() => api.page('tokens', mainnet ? {limit: PAGE_SIZE, after} : {limit: 100}), 'tokens:' + network + ':' + (after ?? ''));
    useFocusAfter('market-all-title', state.status !== 'loading', after);
    const result = state.status === 'ready' ? state.value : null;
    const rows = (result?.rows || []).filter(row => plain(row) && typeof row.token_id === 'string');
    const paging = mainnet && result ? cursorPaging('tokens', {after, result, path: '/tokens'}) : null;
    const total = Number.isSafeInteger(result?.total) ? result.total : null;
    // The node's count of every token ever made (its registry never shrinks), on every page under one label.
    const lifetime = total !== null ? term('lifetime-tokens', `Lifetime tokens created: ${count(total)}`) : null;
    return h('section', {className: 'market-section market-all', 'aria-labelledby': 'market-all-title'},
      h('h2', {className: 'market-section-title', id: 'market-all-title', tabIndex: -1}, 'All tokens'),
      lifetime !== null && after === null ? quiet(lifetime) : null,
      state.status === 'loading' ? loading() : state.status === 'error' ? failed('Tokens could not be loaded', retry, state.error, {tokens: true})
        : !rows.length && after === null ? empty('No tokens yet')
          : h(React.Fragment ?? 'div', null,
            paging ? hints(
              paging.pageNumber !== null ? h('span', null, `Page: ${count(paging.pageNumber)}`)
                : h('span', null, translated('25 tokens, starting after {id}', {id: h('code', {className: 'market-id', translate: 'no', title: after}, middleId(after))})),
              lifetime !== null && after !== null ? h('span', null, lifetime) : null) : null,
            // Testnet has no pages: its one table is the newest tokens, and its caption says so.
            h(TokenTable, {rows: rows.map(row => ({row})), caption: mainnet ? 'Tokens, 25 per page' : 'The newest tokens, with the network\'s own first.'}),
            paging ? h(Pager, {label: 'Tokens pages', ...paging}) : null));
  }

  /**
   * A search by name, symbol or ID. An ID-shaped text that names a token opens it. The Xeris list's
   * matching entries come first, then (Testnet) the network's own filter, never repeating an ID.
   * Mainnet has no name search until the archive counts tokens: it says so. On Testnet the filter
   * itself puts an exact ID first, so no separate read of the ID is made there, unless the ID is one
   * the filter cannot take (searchText() refuses it).
   */
  function SearchResults({q}) {
    const navigate = useNavigate();
    const text = attempt(() => searchText(q));
    const [state, retry] = useRead(async () => {
      const typed = q.trim();
      // Testnet's filter cannot take an ID it cannot search (past 64 characters, or no letter or digit): that one is read exactly.
      if (isTokenId(typed) && (mainnet || text === null)) {
        const found = await settled(() => exactToken(typed, {optional: true}));
        if (found.ok && found.value?.token_id === typed) return {open: typed};
      }
      if (text === null) return {rows: [], searched: false};
      const entries = attempt(() => trust.listedMatching(network, text), []);
      const [listed, search] = await Promise.all([readListed(entries.slice(0, PAGE_SIZE)),
        mainnet ? Promise.resolve(null) : settled(() => api.searchTokens(text))]);
      if (search && !search.ok) throw search.error ?? new Error('Search failed');
      const found = search?.value;
      if (found?.timeout) return {timeout: true};
      const first = Array.isArray(found?.rows) ? found.rows[0] : null;
      if (!mainnet && isTokenId(typed) && plain(first) && first.token_id === typed && first.unlinked !== true) return {open: typed};
      const seen = new Set(listed.rows.map(item => item.entry.token_id));
      const rows = [...listed.rows];
      for (const row of Array.isArray(found?.rows) ? found.rows : []) {
        if (rows.length >= PAGE_SIZE) break;
        if (!plain(row) || typeof row.token_id !== 'string' || seen.has(row.token_id)) continue;
        seen.add(row.token_id); rows.push({row});
      }
      return {rows, searched: Boolean(found), more: found?.more === true};
    }, 'search:' + network + ':' + q);
    React.useEffect(() => {
      if (state.status === 'ready' && state.value?.open && typeof navigate === 'function') attempt(() => navigate(tokenPath(state.value.open), {replace: true}));
    }, [state.status, state.value?.open]);
    // A search is sent with the form, so the address changes only in its query: the results' heading takes focus.
    useFocusAfter('market-search-title', state.status !== 'loading' && !state.value?.open, q, 'searched');
    const heading = h('h2', {className: 'market-section-title', id: 'market-search-title', tabIndex: -1}, translated('Tokens named {q}', {q: chain(clean(q, 64))}));
    // Each state sits under the results' own heading, one level down, and is read out when it appears.
    const none = (title, ...lines) => h('section', {className: 'history-state', role: 'status'}, h('h3', null, title), ...lines);
    let body;
    if (state.status === 'loading' || state.value?.open) body = loading();
    else if (state.status === 'error') body = failed('Tokens could not be loaded', retry, state.error, {level: 'h3', tokens: true});
    else if (state.value.timeout) body = h('section', {className: 'history-state', role: 'alert'}, h('h3', null, 'The search took too long'),
      h('p', null, 'Testnet is slow to answer. Try again in a minute.'), h('button', {type: 'button', onClick: retry}, 'Try again'));
    else if (!state.value.rows.length) body = !mainnet && state.value.searched
      ? none('No token found with this name', h('p', null, 'Names can be spelled many ways. Try the symbol or the token\'s ID.'))
      : mainnet && text !== null ? none('Name search is not available right now', h('p', null, 'You can still open a token by its full ID.'))
        : none('No token found with this name', h('p', null, 'You can still open a token by its full ID.'));
    else {
      const rows = state.value.rows, folded = fold(text ?? '');
      const sharing = rows.filter(item => fold(item.row?.symbol ?? item.entry?.symbol ?? '') === folded);
      const onList = sharing.find(item => isListed(item.row?.token_id ?? item.entry?.token_id));
      body = h(React.Fragment ?? 'div', null,
        sharing.length > 1 ? h('div', {className: 'market-notes'},
          note(term('token-id', `Tokens with this symbol: ${count(sharing.length)}`), 'count'),
          note('Only the ID tells them apart: get it from the project itself, then compare.', 'apart'),
          onList ? note(translated('The one on the Xeris list is {id}.', {id: listedLink(onList.entry?.token_id ?? onList.row.token_id)}), 'listed') : null) : null,
        h(TokenTable, {rows, caption: 'Tokens found'}),
        state.value.more ? quiet('More than 25 match. Add more letters.') : null);
    }
    return h('section', {className: 'market-section market-search', 'aria-labelledby': 'market-search-title'}, heading, body);
  }
  const listedLink = id => link(tokenPath(id), h('code', {className: 'market-id', translate: 'no'}, id), {className: 'market-sentence-link'});

  // ---- One token ---------------------------------------------------------------------

  const pairsQuotes = pool => [pool.token_a, pool.token_b].sort().join() === [USDC_TOKEN, XRS_TOKEN].sort().join();
  const xrsSide = pool => amountOf(pool.token_a === XRS_TOKEN ? pool.reserve_a : pool.reserve_b) ?? 0n;

  /**
   * Every read of the token page but its holders (a section of its own, read on its own), each
   * settled so one failure never fails the page: the token, its launch, the first page of pools,
   * the block it was read at, and at most two pool states. The other tokens of its pools are read
   * after the page is drawn (`others`).
   */
  async function readToken(id, money) {
    const token = await exactToken(id);
    if (!plain(token) || token.token_id !== id) return {token: null};
    const authority = typeof token.mint_authority === 'string' ? token.mint_authority : null;
    const contract = authority && !isAddress(authority) && isTokenId(authority) ? authority : null;
    const [launch, pools, stats] = await Promise.all([
      contract ? settled(() => api.launch(contract, {optional: true})) : Promise.resolve({ok: true, value: null}),
      // The same first page of 25 as the Pools list (and its shared copy), so the pools found and their tokens stay at 25 at most.
      settled(() => api.page('pools', {limit: PAGE_SIZE, optional: true})),
      settled(() => api.stats({optional: true})),
    ]);
    // A page that is a copy kept from an earlier visit marks each of its pools, so no price turns into money from it.
    const kept = pools.ok && pools.value?.stale === true;
    const onPage = (pools.ok && Array.isArray(pools.value?.rows) ? pools.value.rows : []).map(record => poolRow(record))
      .filter(Boolean).map(pool => kept ? {...pool, stale: true} : pool);
    // The pools found: those on the first page of pools that hold the token, and the launch's own pool.
    const found = new Map();
    for (const pool of onPage) if (pool.token_a === id || pool.token_b === id) found.set(pool.id, pool);
    // A launch counts only when the chain says it made this token: a mint authority alone does not tie them.
    const made = launch.ok && plain(launch.value) && launch.value.tokenId === id ? launch.value : null;
    const launchPool = made ? made.poolId : null;
    if (launchPool && !found.has(launchPool)) {
      const state = await settled(() => api.poolState(launchPool, {optional: true}));
      const pool = state.ok ? poolRow(state.value, launchPool) : null;
      if (pool && (pool.token_a === id || pool.token_b === id)) found.set(pool.id, pool);
    }
    // Mainnet's XRS / xUSDC price pool, from the page when it is there, else by its own read.
    let pricePool = mainnet ? onPage.find(pool => pool.id === PRICE_POOL && pairsQuotes(pool)) ?? null : null;
    const readPricePool = async () => {
      if (pricePool || !mainnet) return pricePool;
      const state = await settled(() => api.poolState(PRICE_POOL, {optional: true}));
      const pool = state.ok ? poolRow(state.value, PRICE_POOL) : null;
      return pricePool = pool && pairsQuotes(pool) ? pool : null;
    };
    // The network's own two tokens are priced by the XRS / xUSDC pool, wherever it sits in the list of pools.
    if (mainnet && (id === XRS_TOKEN || id === USDC_TOKEN) && !found.has(PRICE_POOL)) {
      const pool = await readPricePool();
      if (pool) found.set(pool.id, pool);
    }
    // An xUSDC side is measured in XRS: by the money layer's price, else by a reference pool's reserves. On Mainnet that is
    // only the price pool, never a pool a stranger made to sort first; on Testnet the largest open wXRS / xUSDC pool on the
    // page, and only one holding at least the price floor in wXRS, so a dust pool cannot decide whether a token has a price.
    let xrsPool = null;
    const quote = attempt(() => money?.xrsQuote?.());
    if (!quote && [...found.values()].some(pool => pool.token_a === USDC_TOKEN || pool.token_b === USDC_TOKEN)) {
      if (mainnet) xrsPool = await readPricePool();
      else xrsPool = onPage.filter(pool => pairsQuotes(pool) && pool.is_active === true && xrsSide(pool) >= FLOOR_XRS_RAW)
        .sort((a, b) => xrsSide(b) > xrsSide(a) ? 1 : xrsSide(b) < xrsSide(a) ? -1 : a.id < b.id ? -1 : 1)[0] ?? null;
    }
    // The other tokens in those pools, named once the page is drawn.
    const others = [...new Set([...found.values()].flatMap(pool => [pool.token_a, pool.token_b]).filter(other => other !== id))];
    const slot = stats.ok ? slotOf(stats.value?.current_slot) : null;
    return {token, contract, launch: made, pools: [...found.values()], xrsQuote: quote, xrsPool, others, slot};
  }

  function TokenView() {
    const money = useMoney();
    const id = String(attempt(() => useParams()?.id, '') ?? '');
    const location = attempt(() => useLocation()) || {};
    const holdersAfter = (() => { const after = tokensQuery(location.search).after; return after && isTokenId(after) ? after : null; })();
    // An ID the node's routes cannot carry is never read: it cannot be opened on its own page, which the page says.
    const readable = isTokenId(id);
    const [state, retry] = useRead(() => readToken(id, money), 'token:' + network + ':' + id, readable);
    // The holders are read beside the record, never after it: moving between holder pages changes only this read.
    const holdersRead = useRead(() => api.holdersPage(id, {limit: PAGE_SIZE, after: holdersAfter, optional: true}),
      'holders:' + network + ':' + id + ':' + (holdersAfter ?? ''), readable);
    const ready = state.status === 'ready' ? state.value : null;
    const who = ready?.token ? identity(ready.token, {description: ready.launch?.description ?? null}) : null;
    const meta = useMeta(ready?.others ?? []);
    // The browser tab: "Token · MVMNT · Xeris Mainnet Beta Explorer", joined parts, so no pattern holds the symbol. The
    // symbol is wrapped in U+2068 ... U+2069: the tab's translator never looks it up, and a right-to-left one stays put.
    React.useEffect(() => {
      if (!who) return;
      const site = `Xeris ${(NETWORKS[network] || NETWORKS.mainnet).name} Explorer`;
      attempt(() => { if (globalThis.document) globalThis.document.title = `Token · ⁨${who.hidden ? middleId(id) : shortName(who)}⁩ · ${site}`; });
    }, [who ? shortName(who) + (who.hidden ? '#' : '') : null, id]);
    const back = {to: '/tokens', label: 'Back to Tokens'};
    const header = title => h(RecordHeader, {back, icon: 'token', title, id: readable ? id : null, copyLabel: 'Copy token ID'});
    if (!readable) return page('token', header('Token'), empty('This token\'s ID cannot be opened on its own page.',
      h('p', null, h('code', {className: 'market-id is-odd', translate: 'no'}, id))));
    if (!ready) return page('token', header('Token'), state.status === 'loading' ? loading() : failed('This token could not be loaded', retry, state.error));
    if (!ready.token) return page('token', header('Token'), empty('Token not found',
      h('p', null, 'Check the ID, or look the token up by name.', ' ', link('/tokens', 'Find a token', {className: 'market-sentence-link'}))));
    const token = ready.token, decimals = decimalsOf(token);
    const symbol = who.hidden ? '' : who.symbol || who.name;
    const title = who.hidden ? 'Token' : h('span', {className: 'market-record-title'}, 'Token', ' ', chain(symbol || middleId(id), {className: 'market-record-symbol'}));
    const supply = amountOf(token.current_supply), limit = amountOf(token.max_supply);
    // Amounts carry the symbol; a token with no visible symbol or a hidden one carries its ID, never a bare figure.
    const units = symbol || middleId(id);
    const reserves = ready.pools.map(pool => pool.token_a === id ? pool.reserve_a : pool.reserve_b);
    const notes = [
      who.lookalike ? note(who.lookalike.coin
        ? translated('This is not the XRS coin, the Xeris network\'s own coin. {name} ({symbol}) has the ID {id}.',
          {name: chain(who.lookalike.name), symbol: chain(who.lookalike.symbol), id: listedLink(who.lookalike.token_id)})
        : translated('This is not {name} ({symbol}), the Xeris network\'s own token. The real one has the ID {id}.',
          {name: chain(who.lookalike.name), symbol: chain(who.lookalike.symbol), id: listedLink(who.lookalike.token_id)}), 'lookalike') : null,
      // Only when the name or the symbol uses the words; words in the maker's description are said beside it.
      who.markWords ? note('This token\'s name uses the words of a Xeris mark. It is not on the Xeris list.', 'marks') : null,
      !who.hidden && (WEB_ADDRESS.test(clean(token.name, 200)) || WEB_ADDRESS.test(clean(token.symbol, 200))) ? note('This token\'s name contains a web address.', 'web') : null,
    ].filter(Boolean);
    return page('token',
      header(title),
      who.hidden ? h('p', {className: 'market-token-subtitle market-quiet'}, 'Name hidden by Xeris')
        : who.name && who.name !== symbol ? h('p', {className: 'market-token-subtitle', translate: 'no', dir: 'auto'}, who.name) : null,
      notes.length ? h('div', {className: 'market-notes'}, ...notes) : null,
      // Without a launch the summary alone would sit short beside the tall facts: it then leads across the page.
      h('div', {className: 'market-cards' + (ready.launch ? '' : ' is-single')},
        h('div', {className: 'market-column'},
          h('section', {className: 'market-card market-lead market-summary', 'aria-label': 'Token'},
            h('p', {className: 'market-summary-text'}, ...summary({token, who, id, symbol: units, decimals, supply, limit, launch: ready.launch, contract: ready.contract}))),
          ready.launch ? launchSection({launch: ready.launch, who, decimals, units}) : null),
        h('section', {className: 'market-card', 'aria-label': 'Details'},
          h('dl', {className: 'market-facts'}, ...facts({token, who, id, units, decimals, ready, money})),
          ready.slot !== null ? quiet(`Figures read at block ${count(ready.slot)}`, {className: 'market-read-at'}) : null)),
      ready.pools.length ? h('section', {className: 'market-section', 'aria-labelledby': 'market-pools-title'},
        h('h2', {className: 'market-section-title', id: 'market-pools-title'}, term('pool', 'Pools found')),
        h(PoolTable, {pools: ready.pools, meta: new Map([...meta, [id, token]]), caption: 'Pools found for this token', from: 'tokens', supplyOf: {id, raw: token.current_supply}})) : null,
      h(Holders, {id, after: holdersAfter, read: holdersRead, token, decimals, units, supply, launch: ready.launch, reserves}));
  }

  /** The plain-words summary, a paragraph of slot templates. */
  function summary({token, who, id, symbol, decimals, supply, limit, launch, contract}) {
    const name = chain(who.hidden ? middleId(id) : symbol || middleId(id), {className: 'market-strong'});
    const slot = slotOf(token.created_slot);
    const parts = [];
    if (who.mark === 'network') parts.push(translated('{token} is made by the Xeris network.', {token: name}));
    else if (launch && contract && launch.creator && slot !== null && slot > 0)
      parts.push(translated('{token} was made through launch contract {contract}, started by wallet {wallet}, in block {block}.',
        {token: name, contract: contractLink(contract), wallet: walletLink(launch.creator), block: blockLink(slot)}));
    else if (slot !== null && slot > 0) parts.push(translated('{token} was made in block {block}.', {token: name, block: blockLink(slot)}));
    else if (slot === 0) parts.push(translated('{token} was made at the start of the chain.', {token: name}));
    if (supply === 0n) parts.push('None exists yet.');
    else if (supply !== null && limit !== null && decimals !== null)
      parts.push(translated('Total supply now: {amount}, out of a limit of {limit}.', {amount: amount(supply, decimals, symbol), limit: amount(limit, decimals, symbol)}));
    if (supply !== null && limit !== null && supply >= limit && limit > 0n) parts.push('Total supply has reached the limit.');
    else if (token.mint_policy === 'Standard' && supply !== null && limit !== null && supply < limit) {
      const authority = token.mint_authority;
      const holder = isAddress(authority) ? translated('Wallet {wallet}', {wallet: walletLink(authority)})
        : contract ? (launch ? translated('Launch contract {contract}', {contract: contractLink(contract)}) : translated('Contract {contract}', {contract: contractLink(contract)})) : null;
      if (holder) parts.push(translated('{holder} holds the right to issue more.', {holder}));
    }
    return parts.flatMap((part, index) => [index ? ' ' : null, h('span', {key: 'p' + index}, ...(Array.isArray(part) ? part : [part]))]).filter(part => part !== null);
  }

  function fact(label, value, key) {
    return h('div', {key: key ?? (typeof label === 'string' ? label : undefined), className: 'market-fact'}, h('dt', null, label), h('dd', null, value));
  }

  /** The facts list. Its first row is the Xeris list, the only place on the page the mark can appear. */
  function facts({token, who, id, units, decimals, ready, money}) {
    const authority = token.mint_authority;
    const slot = slotOf(token.created_slot);
    const policy = typeof token.mint_policy === 'string' ? clean(token.mint_policy, POLICY_MAX) : '';
    const own = id === XRS_TOKEN || id === USDC_TOKEN;
    const worth = own && who.mark === 'network' && decimals !== null ? networkWorth(id, token.current_supply, decimals) : null;
    return [
      fact(term('xeris-list', 'Xeris list'), who.mark ? MARK_TEXT[who.mark] : h('span', {className: 'market-quiet-inline'}, 'Not on the Xeris list'), 'mark'),
      fact(term('total-supply', 'Total supply'), h('span', {className: 'market-stack'}, amount(token.current_supply, decimals, units, {zero: 'None yet'}), worth), 'supply'),
      fact(term('supply-limit', 'Supply limit'), amount(token.max_supply, decimals, units), 'limit'),
      fact(term('decimals', 'Decimals'), decimals === null ? figure('—') : figure(count(decimals)), 'decimals'),
      fact('Created', slot === null ? figure('—') : slot === 0 ? 'At the start of the chain' : link(`/block/${slot}`, `Block ${count(slot)}`), 'created'),
      fact(term('mint-authority', 'Right to issue more'),
        isAddress(authority) ? h('span', {className: 'market-owner'}, walletLink(authority), nameTag(authority))
          : ready.contract ? contractLink(ready.contract)
            : authority == null || authority === '' ? 'No one' : figure('—'), 'authority'),
      policy && policy !== 'Standard' ? fact('Issuing rule', chain(policy), 'policy') : null,
      fact(term('pool-price', 'Price'), priceBlock({token, who, id, decimals, ready, money}), 'price'),
      fact(term('token-id', 'ID'), h('span', {className: 'market-id-row'}, h('code', {className: 'market-id', translate: 'no'}, id), h(CopyButton, {value: id, label: 'Copy token ID'})), 'id'),
    ].filter(Boolean);
  }
  /** The worth of a network token's supply, as before: wXRS at the XRS price, xUSDC as dollars. */
  function networkWorth(id, raw, decimals) {
    const value = amountOf(raw);
    if (value === null || value > U64_MAX) return null;
    return id === XRS_TOKEN ? (decimals === 9 ? fiat({raw: String(value), className: 'fiat-secondary market-worth'}) : null)
      : fiat({usdMicros: String(value), decimals, className: 'fiat-secondary market-worth'});
  }

  /** True when a pool claims to hold more of the token than exists: its reserves cannot be real, so it prices nothing. */
  const holdsMoreThanExists = (pool, tokenId, supplyRaw) => {
    const supply = amountOf(supplyRaw), held = amountOf(pool.token_a === tokenId ? pool.reserve_a : pool.token_b === tokenId ? pool.reserve_b : null);
    return supply !== null && held !== null && held > supply;
  };

  /** The price: in the pool's own terms with the pool's size beside it, then in money when it may be shown; or the reason there is none. */
  function priceBlock({token, who, id, decimals, ready, money}) {
    const candidates = ready.pools.filter(pool => !holdsMoreThanExists(pool, id, token.current_supply));
    const ask = stale => attempt(() => tokenPrice(candidates, {tokenId: id, decimals, complete: false, xrsQuote: ready.xrsQuote ?? attempt(() => money?.xrsQuote?.()),
      xrsPool: ready.xrsPool, network, lookalike: Boolean(who.lookalike), stale}), {none: 'not-found', complete: false});
    let answer = ask(false);
    // Reserves that are a copy kept from an earlier visit still give the pool's own terms, never money.
    if (answer.via && (answer.pool?.stale === true || !ready.xrsQuote && ready.xrsPool?.stale === true)) answer = ask(true);
    if (!answer.pool || !answer.price) {
      const reason = Object.hasOwn(NO_PRICE_TEXT, answer.none) ? answer.none : 'not-found';
      return h('span', {className: 'no-price', ...(reason === 'not-found' && answer.complete !== true ? {title: SOME_POOLS_CHECKED} : {})}, NO_PRICE_TEXT[reason]);
    }
    const {n, d, quote, quoteSideRaw} = answer.price, quoteUnit = QUOTE_SYMBOLS[quote];
    const ratio = poolRatioText(n, d);
    const poolId = answer.pool.id;
    const value = answer.via ? attempt(() => money?.fromRatio?.(n, d, {via: answer.via, minSignificant: 2})) : null;
    return h('span', {className: 'market-stack market-price'},
      h('span', {className: 'market-price-line'}, translated('1 {token} = {amount}', {token: chain(who.symbol || who.name || middleId(id)),
        amount: h('span', {translate: 'no', className: 'market-amount'}, ratio === null ? '—' : localText(ratio), unit(quoteUnit))})),
      h('span', {className: 'market-quiet-inline'}, term('pool-price', `In the pool: ${localText(downText(quoteSideRaw, QUOTE_DECIMALS[quote]) ?? '—')} ${quoteUnit}`)),
      value ? fiat({via: answer.via, ratio: {n, d}, prefix: 'About ', minSignificant: 2, className: 'market-price-money'}) : null,
      value ? h('span', {className: 'market-quiet-inline market-price-source'}, quote === USDC_TOKEN
        ? translated('Estimated from the pool {pool}.', {pool: contractLink(poolId)})
        : translated('Estimated from the pool {pool} and the XRS / xUSDC pool.', {pool: contractLink(poolId)})) : null);
  }

  /** The launch: who started it, how far it got, and what its maker wrote, as plain text. */
  function launchSection({launch, who, decimals, units}) {
    const description = !who.hidden && typeof launch.description === 'string' ? clean(launch.description, DESCRIPTION_MAX) : '';
    const xrs = raw => launch[raw] === null || launch[raw] === undefined ? '—' : localText(downText(launch[raw], 9) ?? '—');
    const lines = [
      launch.creator ? h('li', {key: 'starter'}, translated('Started by wallet {wallet}', {wallet: h('span', {className: 'market-owner'}, walletLink(launch.creator), nameTag(launch.creator))})) : null,
      h('li', {key: 'contract'}, translated('Launch contract: {contract}', {contract: contractLink(launch.contractId)})),
      launch.raised !== null ? h('li', {key: 'raised'}, `Raised so far: ${xrs('raised')} XRS`) : null,
      launch.goal !== null ? h('li', {key: 'goal'}, `Goal before it moves to a pool: ${xrs('goal')} XRS`, hint('launch-goal')) : null,
      launch.left !== null && decimals !== null ? h('li', {key: 'left'}, translated('Left for sale: {amount}', {amount: amount(launch.left, decimals, units)})) : null,
      Number.isSafeInteger(launch.trades) ? h('li', {key: 'trades'}, `Trades during the launch: ${count(launch.trades)}`) : null,
      launch.finished === true && launch.poolId ? h('li', {key: 'done'}, translated('The launch has finished. It now trades in the pool {pool}.',
        {pool: contractLink(launch.poolId, {state: {from: 'tokens'}})}))
        : launch.finished === false ? h('li', {key: 'open'}, 'The launch is still open.') : null,
    ].filter(Boolean);
    return h('section', {className: 'market-card market-launch', 'aria-labelledby': 'market-launch-title'},
      h('h2', {className: 'market-card-title', id: 'market-launch-title'}, term('launchpad', 'Launch')),
      h('ul', {className: 'market-lines'}, ...lines),
      description ? h('div', {className: 'market-wrote'},
        h('h3', {className: 'market-subtitle'}, 'What the maker wrote'),
        h('p', {className: 'market-description', translate: 'no', dir: 'auto'}, description),
        who.describedMarkWords ? note('This token\'s description uses the words of a Xeris mark. It is not on the Xeris list.', 'marks') : null,
        WEB_ADDRESS.test(description) ? note('This token\'s description contains a web address.', 'web') : null) : null);
  }

  /**
   * Holders: the count, one page of 25 with each balance and share, all under the add-up guard. Its
   * read (`read`, [state, retry]) is TokenView's, started beside the record's, so moving between
   * holder pages never reads the token again; it has its own Try again when that read fails.
   */
  function Holders({id, after, read, token, decimals, units, supply, launch, reserves}) {
    const [state, retry] = read;
    useFocusAfter('market-holders-title', state.status !== 'loading', after);
    const holders = state.status === 'ready' && plain(state.value) ? state.value : null;
    const total = Number.isSafeInteger(holders?.total) ? holders.total : null;
    const rows = (holders?.rows || []).filter(row => plain(row) && isTokenId(row.address));
    const guard = holders ? holdersCheck(token.current_supply, (holders.rows || []).map(row => row?.balance ?? row?.amount), reserves) : 'unreadable';
    const show = guard === 'adds-up';
    const paging = holders ? cursorPaging('holders:' + id, {after, result: holders, path: tokenPath(id)}) : null;
    const authority = token.mint_authority, starter = launch?.creator ?? null;
    // The node does not count a pool as a holder. With no wallet holding any, the pools found say where it all is.
    const inPools = reserves.map(amountOf).filter(value => value !== null && value > 0n);
    const pooled = inPools.reduce((sum, value) => sum + value, 0n);
    let body;
    if (state.status === 'loading') body = loading();
    else if (!holders) body = state.error?.code === 'TOO_MANY' ? quiet('Too many to list here. Open a token or pool by its ID.')
      : h('div', {className: 'history-state', role: 'alert'}, h('p', null, 'Holders could not be loaded. The network could not be reached.'),
        h('button', {type: 'button', onClick: retry}, 'Try again'));
    // With no pool found that holds it (a pool past the first page, or a read that failed), the general sentence still says why.
    else if (!rows.length) body = total === 0 && supply !== null && supply > 0n
      ? quiet(inPools.length && pooled === supply
        ? translated(inPools.length > 1 ? 'No wallet holds {token} outside its pools.' : 'No wallet holds {token} outside its pool.', {token: chain(units)})
        : 'Tokens sitting in a pool are not counted as held by a wallet.')
      : null;
    else body = h(React.Fragment ?? 'div', null,
      guard === 'too-many' ? note('The network\'s list of holders for this token adds up to more than exists, so the balances are not shown.', 'guard') : null,
      paging?.pageNumber && paging.pageNumber > 1 ? hints(h('span', null, `Page: ${count(paging.pageNumber)}`)) : null,
      h('div', {className: 'history-table-wrap market-table-wrap'},
        h('table', {className: 'history-table market-table market-holders'},
          h('caption', {className: 'sr-only'}, 'Holders, 25 per page'),
          h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'Wallet'), h('th', {scope: 'col', className: 'is-numeric'}, 'Balance'),
            show ? h('th', {scope: 'col', className: 'is-numeric'}, 'Share of the total supply') : null)),
          h('tbody', null, ...rows.map(row => h('tr', {key: row.address},
            h('td', {'data-label': 'Wallet', className: 'market-token-cell'},
              h('span', {className: 'market-owner'}, isAddress(row.address) ? walletLink(row.address) : contractLink(row.address), nameTag(row.address)),
              row.address === authority ? h('span', {className: 'market-quiet'}, 'Holds the right to issue more') : null,
              row.address === starter ? h('span', {className: 'market-quiet'}, 'Started its launch') : null),
            h('td', {'data-label': 'Balance', className: 'is-numeric'}, show ? amount(row.balance ?? row.amount, decimals, units) : figure('—')),
            show ? h('td', {'data-label': 'Share of the total supply', className: 'is-numeric'}, figure(percentText(shareFraction(row.balance ?? row.amount, supply)))) : null))))),
      paging ? h(Pager, {label: 'Holder pages', ...paging}) : null);
    return h('section', {className: 'market-section market-holders-section', 'aria-labelledby': 'market-holders-title'},
      h('h2', {className: 'market-section-title', id: 'market-holders-title', tabIndex: -1}, 'Holders'),
      total !== null ? h('p', {className: 'market-section-lede'}, term('holders-count', `Wallets holding it: ${count(total)}`)) : null,
      body);
  }

  // ---- Pools, shared with the Pools list -------------------------------------------------

  /**
   * How a token is named in a pair: its symbol, with its shortened ID after it when idAfterSymbol()
   * of the Xeris list module says so (a copy of a network token's, the words of a Xeris mark, a
   * symbol that is not plain letters and digits, a money code or sign), when the symbol is shared
   * with another token on this page, or when the token is hidden. A token with no symbol to show is
   * named by its shortened ID alone.
   */
  function pairPart(tokenId, meta, shared = new Set()) {
    const {symbol, flag} = namedAs(tokenId, meta, shared);
    return h('span', {className: 'market-pair-part'}, chain(symbol || middleId(tokenId)),
      flag && symbol ? h('span', {className: 'market-quiet-inline market-pair-id', translate: 'no', title: tokenId}, ' ' + middleId(tokenId, 16)) : null);
  }
  /** What a token may be called beside a pool: its symbol (empty when hidden or unknown), and whether its shortened ID must follow it. */
  function namedAs(tokenId, meta, shared = new Set()) {
    const row = meta instanceof Map ? meta.get(tokenId) : null;
    const who = row ? identity({...row, token_id: tokenId}) : null;
    const symbol = who && !who.hidden ? who.symbol || who.name : '';
    return {symbol, flag: !symbol || who.hidden || who.idAfter || shared.has(fold(symbol)) && !isListed(tokenId)};
  }
  /** The same rule in plain text, for amounts and prices: the symbol, the symbol then the shortened ID, or the shortened ID alone. */
  function sideName(tokenId, meta, shared = new Set()) {
    const {symbol, flag} = namedAs(tokenId, meta, shared);
    return !symbol ? middleId(tokenId, 16) : flag ? symbol + ' ' + middleId(tokenId, 16) : symbol;
  }
  /** A pool's pair, "MVMNT / wXRS", each side named by the one rule above. */
  function pairName(pool, meta, shared = sharedSymbols([pool.token_a, pool.token_b], meta)) {
    return h('span', {className: 'market-pair', translate: 'no'}, pairPart(pool.token_a, meta, shared), ' / ', pairPart(pool.token_b, meta, shared));
  }
  /** The pair in plain text, for a label or the browser tab. */
  const pairText = (pool, meta, shared = sharedSymbols([pool.token_a, pool.token_b], meta)) => sideName(pool.token_a, meta, shared) + ' / ' + sideName(pool.token_b, meta, shared);
  /** Folded symbols that two different tokens on this page share. */
  function sharedSymbols(ids, meta) {
    const seen = new Map(), shared = new Set();
    for (const id of new Set(ids)) {
      const symbol = clean(meta.get(id)?.symbol, SYMBOL_MAX);
      if (!symbol) continue;
      const key = fold(symbol);
      if (seen.has(key) && seen.get(key) !== id) shared.add(key); else seen.set(key, id);
    }
    return shared;
  }

  /** A table of pools: pair, price in the pool, what it holds, fee. Every figure is the node's live reserve. */
  function PoolTable({pools, meta, caption = 'Pools, 25 per page', from = 'pools', supplyOf = null}) {
    const shared = sharedSymbols(pools.flatMap(pool => [pool.token_a, pool.token_b]), meta);
    const sideOf = tokenId => ({decimals: decimalsOf(meta.get(tokenId)), symbol: sideName(tokenId, meta, shared)});
    return h('div', {className: 'history-table-wrap market-table-wrap'},
      h('table', {className: 'history-table market-table market-pool-table'},
        h('caption', {className: 'sr-only'}, caption),
        h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'Pair'), h('th', {scope: 'col', className: 'is-numeric'}, term('pool-price', 'Price in the pool')),
          h('th', {scope: 'col', className: 'is-numeric'}, term('liquidity', 'In the pool')), h('th', {scope: 'col', className: 'is-numeric'}, term('pool-fee', 'Fee')))),
        h('tbody', null, ...pools.map(pool => {
          const a = sideOf(pool.token_a), b = sideOf(pool.token_b);
          const ra = amountOf(pool.reserve_a), rb = amountOf(pool.reserve_b);
          // A pool holding more of the token than exists (token page only, where the supply is known) gives no price.
          const impossible = supplyOf !== null && holdsMoreThanExists(pool, supplyOf.id, supplyOf.raw);
          const ratio = impossible || a.decimals === null || b.decimals === null || !ra || rb === null ? null
            : poolRatioText(rb * 10n ** BigInt(a.decimals), ra * 10n ** BigInt(b.decimals));
          return h('tr', {key: pool.id},
            h('td', {'data-label': 'Pair', className: 'market-token-cell'},
              // The pair it shows is the link's name, so a reader hears the tokens and a voice user can say them.
              link(`/contract/${enc(pool.id)}`, pairName(pool, meta, shared),
                {className: 'market-token-link', state: {from}}),
              h('span', {className: 'market-quiet', translate: 'no', title: pool.id}, middleId(pool.id)),
              pool.is_active === false ? h('span', {className: 'market-quiet'}, 'Inactive') : null),
            h('td', {'data-label': 'Price in the pool', className: 'is-numeric'}, ratio === null ? figure('—')
              : h('span', {className: 'market-amount', translate: 'no'}, '1 ', h('bdi', null, a.symbol), ' = ', h('span', {className: 'market-num'}, localText(ratio)), unit(b.symbol))),
            h('td', {'data-label': 'In the pool', className: 'is-numeric'}, h('span', {className: 'market-stack'},
              amount(pool.reserve_a, a.decimals, a.symbol), amount(pool.reserve_b, b.decimals, b.symbol))),
            h('td', {'data-label': 'Fee', className: 'is-numeric'}, figure(percentText(feeFraction(pool.fee_bps)))));
        }))));
  }

  return Object.freeze({TokensView, TokenView,
    parts: Object.freeze({exactToken, metaOf, useMeta, useFocusAfter, PoolTable, pairPart, pairName, pairText, sideName, Pager, cursorPaging, useRead, loading, failed, empty, page, quiet, translated, amount, figure, link, term, middleId})});
}

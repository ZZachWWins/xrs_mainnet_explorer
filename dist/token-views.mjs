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
import {tokenMark} from './asset-mark.mjs';
import {isTokenId, isShownId, isCursorText, searchText} from './token-ids.mjs';
import {fold} from './token-fold.mjs';
import * as siteList from './verified-tokens.mjs';
const {WEB_ADDRESS, shownText, NETWORK_TOKENS} = siteList;
import {tokenPrice, holdersCheck, ratioText as poolRatioText, XRS_TOKEN, USDC_TOKEN, QUOTE_DECIMALS, FLOOR_XRS_RAW} from './token-value.mjs';
import {NO_PRICE_TEXT, SOME_POOLS_CHECKED} from './money-views.mjs';
import {formatDateTime, relativeAge} from './chain-time.mjs';
import {tokenAmount, archiveMetaRoute, ARCHIVE_META_WAIT_MS} from './token-amounts.mjs';

/** The pool the explorer's XRS price comes from. */
export const PRICE_POOL = 'xrs-xusdc-mainnet-v1';
export const PAGE_SIZE = 25;
const U64_MAX = 18_446_744_073_709_551_615n;
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const QUOTE_SYMBOLS = Object.freeze({[XRS_TOKEN]: 'wXRS', [USDC_TOKEN]: 'xUSDC'});
// What a chain text may hold at most: a symbol, a name, an issuing rule, a description, and an ID shown whole.
const SYMBOL_MAX = 20, NAME_MAX = 64, POLICY_MAX = 32, DESCRIPTION_MAX = 280, ID_SHOWN_MAX = 28;
// Pages of the Xeris list shown on /tokens?show=list, and the network's own tokens' Xeris list words.
const MARK_TEXT = Object.freeze({network: 'Made by the Xeris network', checked: 'Checked by Xeris'});
// The archive's orders of the Tokens list ('receivers' is the default once the archive answers), and its cursors.
export const ORDERS = Object.freeze(['receivers', 'newest', 'id']);
const ARCHIVE_CURSOR = /^[A-Za-z0-9_-]{1,1024}$/;
// How long a name search waits to learn whether the archive serves token routes when that is not known yet and this
// browser has not seen it serve them; a slower answer counts as no, and the search says it is not available.
export const ROUTES_WAIT_MS = 400;
// A browser that has seen the archive serve token routes waits for its answer as long as a list waits for the
// archive's names, so a returning reader gets the archive's order whenever it is there. What it saw is kept in the
// storage the pages are given, per network, and trusted for ROUTES_MEMORY_MS; anything else in its place is dropped.
// Every read of an archive list or search is also given up after this long, and the node's answer (or none) stands.
export const ROUTES_MEMORY_WAIT_MS = ARCHIVE_META_WAIT_MS;
export const ROUTES_MEMORY_MS = 7 * 86_400_000;
const ROUTES_MEMORY_VERSION = 1, ROUTES_MEMORY_REFRESH_MS = 86_400_000;
const routesKey = network => 'xeris:explorer:token-routes:v' + ROUTES_MEMORY_VERSION + ':' + network;
// How long a part the archive is still counting waits before it asks again (the archive's own wait is shorter). Each
// further answer that it is still counting doubles the wait, up to ARCHIVE_RETRY_MAX_MS; a hidden page does not ask.
export const ARCHIVE_RETRY_MS = 15_000;
export const ARCHIVE_RETRY_MAX_MS = 120_000;
/** The wait before the next ask of a part still being counted, after `answers` such answers in a row (0 for the first). */
export const archiveRetryMs = answers => Math.min(ARCHIVE_RETRY_MS * 2 ** Math.max(0, Math.min(Number.isSafeInteger(answers) ? answers : 0, 10)), ARCHIVE_RETRY_MAX_MS);
// The most pools of a token whose live reserves the token page reads beside the archive's list of them.
const LIVE_POOL_READS = 3;
const MOVE_WORDS = Object.freeze({mint: 'Issued', send: 'Sent', burn: 'Burned'});
const RESULT_WORDS = Object.freeze({confirmed: 'Confirmed', failed: 'Failed', unknown: 'Not known yet'});

/** Every fixed English string these pages can show, for the page translator's catalog. */
export const TOKEN_TEXT = Object.freeze([
  'Tokens', 'Tokens on the Xeris list', 'All tokens on the Xeris list', 'All tokens', 'Find a token', 'Name, symbol or ID', 'Show', 'Search again',
  'In order of token ID.', 'The newest tokens, with the network\'s own first.', 'Xeris list', 'Made by the Xeris network', 'Checked by Xeris',
  'Not on the Xeris list', 'Name hidden by Xeris', 'Token', 'ID', 'Total supply', 'None yet', 'Created', 'At the start of the chain',
  'Supply limit', 'Decimals', 'Right to issue more', 'Issuing rule', 'No one', 'Price', 'Launch', 'What the maker wrote',
  'The launch is still open.', 'Pools found', 'Pair', 'Price in the pool', 'In the pool', 'Fee', 'Holders', 'Wallet', 'Balance',
  'Share of supply', 'Holds the right to issue more', 'Started its launch', 'Every token on Xeris. Look one up by name, symbol or ID.',
  'No tokens yet', 'Tokens could not be loaded', 'No matching tokens', 'Name search is not available right now',
  'You can still open a token by its full ID.', 'Names can be spelled many ways. Try the symbol or the token\'s ID.',
  'More than 25 match. Add more letters.', 'Only the ID tells them apart: get it from the project itself, then compare.', 'None exists yet.',
  'Total supply has reached the limit.', 'This token\'s name contains a web address.', 'This token\'s description contains a web address.',
  'This token\'s name uses the words of a Xeris mark. It is not on the Xeris list.',
  'The network\'s list of holders for this token adds up to more than exists, so the balances are not shown.',
  'The list cannot be read past this point.', 'Too many to list here. Open a token or pool by its ID.', 'The search took too long',
  'Testnet is slow to answer. Try again in a minute.', 'Not the XRS coin: different ID', 'First', 'Previous', 'Next', 'Token pages',
  'Holder pages', 'Tokens, 25 per page', 'Back to Tokens', 'Copy token ID', 'Loading…', 'Try again', 'The network could not be reached.',
  'This token could not be loaded', 'Token not found', 'Added to the list', 'Tokens on the Xeris list, 25 per page', 'Holders, 25 per page',
  'Pools found for this token', 'Tokens found', 'Testnet holds too many tokens for the explorer to read right now.',
  'Some of these could not be read just now.', 'This token\'s ID cannot be opened on its own page.', 'Check the ID, or look the token up by name.',
  'Find a token', 'Holders could not be loaded. The network could not be reached.', 'Tokens sitting in a pool are not counted as held by a wallet.',
  'This token\'s description uses the words of a Xeris mark. It is not on the Xeris list.',
  ...Object.values(NO_PRICE_TEXT), SOME_POOLS_CHECKED,
  // What the archive adds: orders, movements, counts and the whole list of pools.
  'Order', 'Most receiving wallets', 'Newest first', 'In order of token ID', 'Lifetime receiving wallets', 'Lifetime issued', 'Pools',
  'Movements', 'When', 'What', 'Amount', 'From', 'To', 'Result', 'Issued', 'Sent', 'Burned', 'Confirmed', 'Failed', 'Not known yet',
  'Movements are still being counted', 'Movement pages', 'Movements, 25 per page', 'Tokens are still being counted',
  'This list is not available right now.', 'This page of the list could not be read.',
  // A maker's launches, the tokens sharing a symbol, and how the Xeris list is kept.
  'Finished: moved to a pool', 'Finished', 'Started by', 'Xeris list first, then exact matches, oldest first.', 'All tokens with this symbol',
  'Oldest first. Only the ID tells them apart: get it from the project itself, then compare.', 'Tokens with this symbol, 25 per page',
  'The Xeris team adds each token by hand, after checking its ID against what its maker published.',
  // What a token has done over the chain's whole life, from the archive's count of its moves.
  'Activity', 'Lifetime sends', 'Lifetime burned', 'Last moved', 'Trades in pools and launches are not counted.',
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

// ---- What this browser has seen of the archive -------------------------------------

/**
 * When this browser last saw the archive serve token routes on `network` (ms), or null: the kept record must be
 * exactly {version, network, at}, of this version and network, written no later than now (a minute's leeway) and
 * less than ROUTES_MEMORY_MS ago. A record that is anything else is removed. Storage that is missing or throws: null.
 */
export function routesSeenAt(storage, network, now = Date.now()) {
  try {
    const text = storage?.getItem?.(routesKey(network));
    if (text == null) return null;
    let value = null;
    try { value = typeof text === 'string' && text.length <= 200 ? JSON.parse(text) : null; } catch { value = null; }
    const good = value !== null && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).sort().join() === 'at,network,version' && value.version === ROUTES_MEMORY_VERSION && value.network === network &&
      Number.isSafeInteger(value.at) && Number.isSafeInteger(now) && value.at <= now + 60_000 && now - value.at < ROUTES_MEMORY_MS;
    if (good) return value.at;
    try { storage.removeItem?.(routesKey(network)); } catch { /* it is read as unseen either way */ }
    return null;
  } catch { return null; }
}
/** Keeps (open) or forgets (not open) that the archive serves token routes on `network`. Never throws. */
export function noteRoutes(storage, network, open, now = Date.now()) {
  try {
    if (!storage) return;
    if (!open) { storage.removeItem?.(routesKey(network)); return; }
    const seen = routesSeenAt(storage, network, now);
    // Written again at most once a day, so a returning reader keeps it without a write on every page.
    if (seen === null || now - seen >= ROUTES_MEMORY_REFRESH_MS) storage.setItem(routesKey(network), JSON.stringify({version: ROUTES_MEMORY_VERSION, network, at: now}));
  } catch { /* storage is optional */ }
}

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
/**
 * The query of /tokens (and of a token's page): {q, show, after, page, order, cursor, maker, moves, symbol}. `after`
 * is the node's cursor, `cursor` the archive's (a list in an archive order), `moves` the archive's cursor of a
 * token's Movements, `maker` a wallet address, `symbol` a text searchText() takes (the tokens sharing that symbol),
 * in its searchText() form. Anything that is not what its name says is dropped.
 */
export function tokensQuery(search) {
  let params;
  try { params = new URLSearchParams(typeof search === 'string' ? search : ''); } catch { params = new URLSearchParams(); }
  const q = params.get('q');
  const after = params.get('after'), page = Number(params.get('page'));
  const order = params.get('order'), cursor = params.get('cursor'), maker = params.get('maker'), moves = params.get('moves');
  const symbol = params.get('symbol'), symbolText = typeof symbol === 'string' && symbol.length <= 256 ? searchText(symbol) : null;
  return {q: typeof q === 'string' && q.trim() ? q.slice(0, 256) : null, show: params.get('show') === 'list' ? 'list' : 'all',
    after: isCursorText(after) ? after : null, page: Number.isSafeInteger(page) && page >= 1 && page <= 1_000_000 ? page : null,
    order: ORDERS.includes(order) ? order : null, cursor: typeof cursor === 'string' && ARCHIVE_CURSOR.test(cursor) ? cursor : null,
    maker: typeof maker === 'string' && ADDRESS.test(maker) ? maker : null, moves: typeof moves === 'string' && ARCHIVE_CURSOR.test(moves) ? moves : null,
    symbol: symbolText};
}

// Cursors this visit has seen, so a later page knows its number and the page before it. A
// shared or reloaded link is not in here: it says where it starts instead of a page number.
const trails = new Map();
const TRAIL_MAX = 2000;
/** Remembers that `next` follows the page that starts after `after` (page `page`). */
export function rememberNext(list, after, page, next) {
  // A cursor that does not move on names no new page.
  if (!(isCursorText(next) || typeof next === 'string' && ARCHIVE_CURSOR.test(next)) || next === after || !Number.isSafeInteger(page)) return;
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
   * True for a row whose ID no route can carry: the node's own (an ID outside the usual characters, or `unlinked`
   * from the Testnet filter) and the archive's (`odd_id`, an ID of printable characters such as "odd id 7"). Such a
   * token is written out, never linked and never opened.
   */
  const oddRow = row => !isTokenId(row?.token_id) || row?.unlinked === true || row?.odd_id === true || row?.odd_id === 1;
  // The archive's token routes (src/history-client.mjs), on Mainnet only. Every part they feed is optional: it
  // is left out, or the node's own part stands, until the archive answers.
  const history = mainnet && tools.history && typeof tools.history.tokenRoutesAvailable === 'function' ? tools.history : null;
  // Where this browser keeps having seen the archive's token routes (routesSeenAt), and the clock it is kept by.
  const storage = tools.storage ?? null;
  const clock = () => attempt(() => typeof tools.now === 'function' ? tools.now() : Date.now(), Date.now());
  let routesNoted = false, routesChecking = null, routesCheckedAt = -Infinity;
  // A component that draws one pool's past prices from the archive (market-views.mjs gives it); none, no chart.
  const PoolChart = typeof tools.PoolChart === 'function' ? tools.PoolChart : null;
  // A component that writes a pool's last 24 hours beside its price (market-views.mjs gives it); none, no lines.
  const PoolDay = typeof tools.PoolDay === 'function' ? tools.PoolDay : null;
  // The Watch / Watching toggle of a token's page lives in wallets-views.mjs, a page module of its own: it is fetched
  // with the page tools' importModule once a token page has drawn, at most once, and nothing stands in its place
  // until it lands, or if it never does. Without importModule (or storage) there is no button.
  const importModule = typeof tools.importModule === 'function' ? tools.importModule : null;
  let watchMade = null, watchLoad = null;
  const loadWatch = () => watchLoad ??= Promise.resolve().then(() => importModule('./wallets-views.mjs')).then(module => {
    if (typeof module?.createTokenWatchButton !== 'function') return null;
    return watchMade = module.createTokenWatchButton(React, {storage: tools.storage ?? null, network, events: tools.events ?? globalThis.window ?? null});
  }).catch(() => null);

  /**
   * One slot template as React children: its words, and each place filled by its part. The
   * words come from the reader's catalog when it has this template; every part keeps its own
   * translate="no". The template is written out at each call, so the catalog can collect it.
   */
  function translated(template, slots = {}) {
    return templateParts(template, wording).map((part, index) => part.text !== undefined ? part.text
      : h(React.Fragment ?? 'span', {key: 's' + index}, Object.hasOwn(slots, part.slot) ? slots[part.slot] : '{' + part.slot + '}'));
  }

  /** A token holder, supply and pool must agree with the underlying transfers. */
  function amount(raw, decimals, symbol = null, {zero = null} = {}) {
    const text = exactText(raw, decimals);
    if (text === null) return figure('—');
    if (zero !== null && amountOf(raw) === 0n) return zero;
    const written = localText(text);
    return h('span', {className: 'market-amount', translate: 'no', title: written + (symbol ? ' ' + symbol : '')},
      h('span', {className: 'market-num'}, written), symbol ? unit(symbol) : null);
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
   * True once the archive has said it serves token routes; false without the archive, when it does not, or when it
   * cannot say. Only /history/coverage is read for this, once a visit (the client keeps the answer). With `wait`,
   * an answer slower than that many milliseconds counts as false, so the node's part is never held back by it.
   */
  function routesOpen(wait = null) {
    if (!history) return Promise.resolve(false);
    const asked = Promise.resolve().then(() => history.tokenRoutesAvailable()).then(value => {
      const open = value === true;
      noteAnswer(open);
      return open;
    }, () => false);
    if (!Number.isFinite(wait)) return asked;
    return Promise.race([asked, new Promise(resolve => { const timer = setTimeout(() => resolve(false), wait); attempt(() => timer.unref?.()); })]);
  }
  /**
   * Keeps what the archive said for this browser's next visit, once a visit. A "yes" is kept at once. A "no" forgets it
   * only when the archive itself said so: the gate also answers no when /history/coverage cannot be read (a failure or a
   * timeout), and that must not send the next visit back to the node's order. So a "no" is checked with readiness(): a
   * fresh coverage answer (not a kept copy) settles the gate, which is then asked again and its answer kept. A read that
   * fails, or a kept copy, notes nothing, and a later answer in the same visit may still note.
   */
  function noteAnswer(open) {
    if (routesNoted) return;
    if (open) { routesNoted = true; noteRoutes(storage, network, true, clock()); return; }
    // At most one check a minute, as the client's gate asks again after a failure no sooner.
    if (routesChecking || typeof history.readiness !== 'function' || clock() - routesCheckedAt < 60_000) return;
    routesCheckedAt = clock();
    routesChecking = Promise.resolve().then(() => history.readiness()).then(async ready => {
      if (routesNoted || ready?.ready !== true || ready?.coverage?.stale === true) return;
      const again = await history.tokenRoutesAvailable();
      if (!routesNoted) { routesNoted = true; noteRoutes(storage, network, again === true, clock()); }
    }).catch(() => {}).finally(() => { routesChecking = null; });
  }
  /** `promise`, or `value` once `ms` milliseconds have passed without its answer. The timer stops when it answers. */
  const within = (promise, ms, value = null) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(value), ms);
    Promise.resolve(promise).then(answer => { clearTimeout(timer); resolve(answer); }, error => { clearTimeout(timer); reject(error); });
  });
  /**
   * What the history client already knows, with no read: true when it knows the archive serves token routes, false
   * when it knows it does not, null when it does not know yet (and for a client that cannot say).
   */
  const routesKnown = () => {
    if (!history) return false;
    const known = attempt(() => typeof history.tokenRoutesKnown === 'function' ? history.tokenRoutesKnown() : null);
    return known === true || known === false ? known : null;
  };
  /**
   * Whether the archive serves token routes, for a part the node can stand in for: what the client knows, at once;
   * when it does not know yet, its answer within ROUTES_MEMORY_WAIT_MS where this browser has seen the archive serve
   * them, else within `wait` (0: only an answer already in hand). A later answer is still kept for the next read.
   */
  function routesSoon(wait) {
    const remembered = routesSeenAt(storage, network, clock()) !== null;
    const asking = routesOpen();
    const known = routesKnown();
    return known !== null ? Promise.resolve(known) : within(asking, remembered ? ROUTES_MEMORY_WAIT_MS : wait, false);
  }
  /**
   * An archive answer with rows (`data` a list), else null; {notReady} answers are not one, and neither is a copy the
   * client kept from an earlier visit (its coverage marked stale): rows and counts from then are not the list now.
   */
  const rowsOf = answer => plain(answer) && !answer.notReady && Array.isArray(answer.data) && answer.coverage?.stale !== true ? answer : null;
  /** The archive's tip an answer's rows are listed at: a cursor's own tip on a later page, else the tip now. */
  const tipOf = answer => slotOf(answer?.snapshot_tip?.slot) ?? slotOf(answer?.coverage?.tip?.slot);
  /**
   * What markOf() measures a row's read_at_slot against: the archive's tip now. The rows of a page reached by a
   * cursor come from the registry as it is now, whose read_at_slot moves past the cursor's tip with each refresh.
   * Null when the answer gives none, which then earns no mark.
   */
  const markTipOf = answer => slotOf(answer?.coverage?.tip?.slot) ?? tipOf(answer);
  // The page's document, for whether it is hidden, and the timer a counted part asks again by (both given in tests).
  const doc = tools.document ?? globalThis.document ?? null;
  const hidden = () => attempt(() => doc?.visibilityState === 'hidden', false);
  const setTimer = typeof tools.setTimer === 'function' ? tools.setTimer : (run, ms) => setTimeout(run, ms);
  const clearTimer = typeof tools.clearTimer === 'function' ? tools.clearTimer : timer => clearTimeout(timer);
  /**
   * One part of a page read from the archive: {status: 'off'|'loading'|'ready'|'waiting'|'absent', value, open}.
   * 'off': no archive here (Testnet, or none given), nothing is asked. 'absent': the archive cannot answer
   * (no token routes, older than them, busy, or a wrong answer): the part is left out. 'waiting': it is still
   * counting ({notReady: {through, tip}}); the part says so quietly and asks again after archiveRetryMs(), never
   * while the page is hidden: a hidden page asks again once it is shown. `open`: the archive said it serves token
   * routes, so an 'absent' answer is the archive refusing this read, not the archive without them.
   */
  function useArchive(read, key, enabled = true) {
    const on = Boolean(history) && enabled;
    const [state, setState] = React.useState({key: null, status: 'loading', value: null, open: false});
    const [turn, setTurn] = React.useState(0);
    // How many answers in a row said this part is still being counted.
    const counting = React.useRef({key: null, answers: 0});
    React.useEffect(() => {
      if (!on) return undefined;
      let alive = true, timer = null, listening = false, open = false;
      const again = () => { if (alive) setTurn(value => value + 1); };
      const shown = () => { if (alive && !hidden()) { unlisten(); again(); } };
      const unlisten = () => { if (listening) { listening = false; attempt(() => doc.removeEventListener('visibilitychange', shown)); } };
      const listen = () => { if (!listening && doc && typeof doc.addEventListener === 'function') { listening = true; attempt(() => doc.addEventListener('visibilitychange', shown)); } };
      const due = () => { timer = null; if (!alive) return; if (hidden()) listen(); else again(); };
      routesOpen().then(value => { open = value; return value ? read() : null; }).then(answer => answer, () => null).then(answer => {
        if (!alive) return;
        const waiting = plain(answer) && plain(answer.notReady);
        setState({key, status: waiting ? 'waiting' : plain(answer) ? 'ready' : 'absent', value: plain(answer) ? answer : null, open});
        const before = counting.current.key === key ? counting.current.answers : 0;
        counting.current = {key, answers: waiting ? before + 1 : 0};
        if (!waiting) return;
        if (hidden()) listen();
        else { timer = setTimer(due, archiveRetryMs(before)); attempt(() => timer?.unref?.()); }
      });
      return () => { alive = false; if (timer) clearTimer(timer); unlisten(); };
    }, [key, turn, on]);
    if (!on) return {status: 'off', value: null, open: false};
    return state.key === key ? state : {status: 'loading', value: null, open: false};
  }
  /** Whether the archive serves token routes: null while it is being asked, then true or false. */
  function useRoutes() {
    const [open, setOpen] = React.useState(null);
    React.useEffect(() => {
      if (!history) return undefined;
      let alive = true;
      routesOpen().then(value => { if (alive) setOpen(value); });
      return () => { alive = false; };
    }, []);
    return history ? open : false;
  }
  /**
   * Whether the archive serves its launch-day routes and fields (the history client's servesLaunchDayRoutes(): token routes, and
   * coverage saying so). It reads nothing the token routes' own gate has not read; false without the archive, for a
   * client that cannot say, and for an answer slower than ROUTES_MEMORY_WAIT_MS. Never rejects.
   */
  const launchDay = () => !history || typeof history.servesLaunchDayRoutes !== 'function' ? Promise.resolve(false)
    : within(Promise.resolve().then(() => history.servesLaunchDayRoutes()).then(value => value === true, () => false), ROUTES_MEMORY_WAIT_MS, false).catch(() => false);
  /** The same for a page already drawn: what the client knows at once (null when it does not know yet), then its answer. */
  function useLaunchDay() {
    const known = () => attempt(() => typeof history?.launchDayRoutesKnown === 'function' ? history.launchDayRoutesKnown() : null);
    const [value, setValue] = React.useState(() => history ? (known() === true || known() === false ? known() : null) : false);
    React.useEffect(() => {
      if (!history) return undefined;
      let alive = true;
      launchDay().then(open => { if (alive) setValue(open); });
      return () => { alive = false; };
    }, []);
    return history ? value : false;
  }
  /** "Counted up to block 150,000 of 206,548.": how far a part the archive is still counting has come. */
  const countedLine = waiting => {
    const through = slotOf(waiting?.through), tip = slotOf(waiting?.tip);
    return through !== null && tip !== null ? `Counted up to block ${count(through)} of ${count(tip)}.` : null;
  };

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
  // The archive's names of up to 25 tokens a read, through the one seam every names read uses (archiveMetaRoute: the
  // archive's rows only, handed to the node after ARCHIVE_META_WAIT_MS, and a minute's quiet after "still counting").
  // It is asked only once the client knows the archive serves token routes, or this browser has seen it serve them;
  // until then the node names the tokens at once, and nothing waits for /history/coverage. The whole ask, the wait for
  // that answer included, is given up after ARCHIVE_META_WAIT_MS. The API asks once per 25 IDs, one group after another,
  // so the deadline is one for the whole lookup: it starts with the first group, and a later group gets only what is
  // left of it (none, once it has passed), so the node is asked within ARCHIVE_META_WAIT_MS however many IDs there are.
  const metaRoute = history ? attempt(() => archiveMetaRoute(history)) : null;
  const archiveMetaSeam = () => {
    if (!metaRoute) return null;
    let until = null;
    return ids => {
      until ??= Date.now() + ARCHIVE_META_WAIT_MS;
      const left = until - Date.now();
      if (left <= 0) return Promise.resolve(null);
      return within(Promise.resolve().then(async () => await routesSoon(0) ? metaRoute(ids) : null).catch(() => null), left, null);
    };
  };
  const ownMeta = new Map((NETWORK_TOKENS[network] || []).map(entry => [entry.token_id,
    {token_id: entry.token_id, symbol: entry.symbol, name: entry.name, decimals: entry.decimals}]));
  const knownMeta = ids => new Map([...new Set(ids)].filter(id => ownMeta.has(id)).map(id => [id, ownMeta.get(id)]));
  async function metaOf(ids) {
    const found = knownMeta(ids);
    const wanted = [...new Set(ids)].filter(id => typeof id === 'string' && !found.has(id));
    if (!wanted.length || typeof api?.tokenMeta !== 'function') return found;
    // One read of the archive's names when it serves them (the API asks the node only for what it does not give).
    const archiveMeta = archiveMetaSeam();
    const read = await settled(() => archiveMeta ? api.tokenMeta(wanted, {archive: archiveMeta}) : api.tokenMeta(wanted));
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
  function cursorPaging(list, {after, result, path, extra = '', param = 'after'}) {
    const trail = trailOf(list, after);
    const pageNumber = trail?.page ?? null;
    if (result?.next) rememberNext(list, after, pageNumber ?? Number.NaN, result.next);
    const to = (cursor, number) => path + '?' + (extra ? extra + '&' : '') + (cursor == null ? '' : `${param}=${enc(cursor)}` + (number ? `&page=${number}` : ''));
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
   * wherever the token is named (a caller adds a symbol shared in view, and a hidden token). `tipSlot` is given
   * (a number, or null when the answer had none) only for an archive row: its mark then needs the row's
   * read_at_slot and that tip, and a row that lacks either earns none.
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
      mark: tipSlot !== undefined && !(Number.isSafeInteger(row?.read_at_slot) && Number.isSafeInteger(tipSlot)) ? null
        : attempt(() => trust.markOf(row, network, tipSlot === undefined ? {} : {tipSlot}))};
  }
  /** The short name of a token for a sentence or a heading: its symbol, else its name, else its ID. */
  const shortName = who => who.symbol || who.name || middleId(who.id);
  /** "Not Xeris USD Coin: different ID", or for the XRS coin itself "Not the XRS coin: different ID". */
  const notLine = lookalike => lookalike.coin ? 'Not the XRS coin: different ID'
    : translated('Not {name}: different ID', {name: chain(lookalike.name)});

  // ---- Tokens list ---------------------------------------------------------------------

  /**
   * One row of a token table. `variant`: null for the lists' own table (with Total supply), 'maker' for a maker's
   * tokens (the outcome of each launch in place of the supply) and 'search' for a search or the tokens sharing a
   * symbol (the wallet that started each launch in place of the supply). `who` is the row's identity() when the table
   * has already worked it out; `list` false leaves out the Xeris list cell.
   */
  function TokenRow({row, entry = null, added = false, tipSlot, receivers = false, variant = null, who: known = null, list = true, fullId = false}) {
    const id = typeof row?.token_id === 'string' ? row.token_id : entry?.token_id;
    // A token whose ID the routes cannot carry (Testnet has some with spaces) is written out, with no link.
    const readable = row ? !oddRow(row) : isTokenId(id);
    // An archive row (tipSlot given) earns its mark only with its read_at_slot, and not when that is old against the tip.
    const who = known ?? (row ? identity(row, tipSlot === undefined ? {} : {tipSlot}) : {id, symbol: clean(entry?.symbol, SYMBOL_MAX), name: clean(entry?.name, NAME_MAX), hidden: false, lookalike: null, markWords: false, mark: null});
    const decimals = row ? decimalsOf(row) : null, slot = row ? slotOf(row.created_slot) : null;
    const title = who.hidden ? null : who.symbol || who.name;
    const label = (title ? title + ' · ' : '') + id;
    const head = who.hidden ? h('span', {className: 'market-quiet'}, 'Name hidden by Xeris')
      : h('span', {className: 'market-token-name'}, tokenMark(h,network,id), chain(title || middleId(id)));
    return h('tr', {key: id},
      h('td', {'data-label': 'Token', className: 'market-token-cell'},
        readable ? link(tokenPath(id), head, {className: 'market-token-link', 'aria-label': label}) : head,
        !who.hidden && who.name && who.name !== title ? h('span', {className: 'market-quiet', translate: 'no', dir: 'auto'}, who.name) : null,
        who.lookalike ? h('span', {className: 'market-not'}, notLine(who.lookalike)) : null),
      // Empty when the token is not on the list; a phone card then leaves the cell and its label out.
      list ? h('td', {'data-label': 'Xeris list', className: 'market-list-cell' + (who.mark ? '' : ' is-empty')}, who.mark ? MARK_TEXT[who.mark] : null) : null,
      h('td', {'data-label': 'ID'}, readable
        ? link(tokenPath(id), h('code', {className: 'market-id', translate: 'no', title: id}, fullId ? id : middleId(id)), {className: 'market-id-link', 'aria-label': id})
        : h('code', {className: 'market-id is-odd', translate: 'no', title: JSON.stringify(id)}, id)),
      variant ? null : h('td', {'data-label': 'Total supply', className: 'is-numeric'}, row ? amount(row.current_supply, decimals, null, {zero: 'None yet'}) : figure('—')),
      h('td', {'data-label': 'Created'}, slot === null ? figure('—') : slot === 0 ? 'At the start of the chain' : h(React.Fragment ?? 'span', null,
        link(`/block/${slot}`, `Block ${count(slot)}`, {className: 'market-block-link'}), createdDate(row?.created_time_ms))),
      variant === 'maker' ? launchCell(row?.launch) : null,
      variant === 'search' ? starterCell(row) : null,
      receivers ? h('td', {'data-label': 'Lifetime receiving wallets', className: 'is-numeric'},
        Number.isSafeInteger(row?.receivers_confirmed) && row.receivers_confirmed >= 0 ? figure(count(row.receivers_confirmed)) : figure('—')) : null,
      added ? h('td', {'data-label': 'Added to the list'}, entry?.added ? h('time', {dateTime: entry.added}, dateText(entry.added)) : figure('—')) : null);
  }
  /**
   * The outcome of a token's launch, from a maker row's `launch` (the archive's copy, read at its read_at_slot): empty
   * for a token no launch made; "Finished: moved to a pool", "Finished", "Still open at block N" (an open launch can
   * finish at any buy, so it says the block it was read at); "—" when the network did not say. Fixed words only.
   */
  function launchCell(launch) {
    const cell = (children, empty = false) => h('td', {'data-label': 'Launch', className: 'market-launch-cell' + (empty ? ' is-empty' : '')}, children);
    if (!plain(launch)) return cell(null, true);
    if (launch.finalized === true) return cell(typeof launch.dex_pool_id === 'string' && launch.dex_pool_id ? 'Finished: moved to a pool' : 'Finished');
    const read = slotOf(launch.read_at_slot);
    if (launch.finalized === false && read !== null) return cell(`Still open at block ${count(read)}`);
    return cell(figure('—'));
  }
  /**
   * The wallet that started a token's launch (a search row's launch_creator, which the archive gives only when the
   * launch's creator is its owner on the chain), shortened and linked, the whole address in its title and name.
   * "—" for a token a contract may issue (a launch whose starter is not known); empty for any other token.
   */
  function starterCell(row) {
    const starter = row?.launch_creator;
    const contract = typeof row?.mint_authority === 'string' && !isAddress(row.mint_authority) && isTokenId(row.mint_authority);
    return h('td', {'data-label': 'Started by', className: 'market-starter-cell' + (isAddress(starter) || contract ? '' : ' is-empty')},
      isAddress(starter) ? link(`/account/${starter}`, h('span', {translate: 'no', title: starter}, shortIdentifier(starter)), {className: 'market-address', 'aria-label': starter})
        : contract ? figure('—') : null);
  }
  /** The date a token was made, under its block, when the archive knows that block's time. */
  const timeMs = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  const createdDate = ms => timeMs(ms) === null ? null
    : h('time', {className: 'market-quiet', dateTime: attempt(() => new Date(ms).toISOString(), undefined)}, attempt(() => formatDateTime(ms), '—'));
  const dateText = iso => attempt(() => new Date(iso + 'T00:00:00Z').toLocaleDateString(numberLocale(), {year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'}), iso);

  // Every token table shares one set of column widths, so tables stacked on one page line up.
  const TOKEN_COLUMNS = ['market-col-token', 'market-col-list', 'market-col-id', 'market-col-supply', 'market-col-created'];
  // A maker's tokens and a search name what tells tokens apart in place of the supply: a launch's outcome, its starter.
  const VARIANT_COLUMNS = {maker: ['market-col-token', 'market-col-list', 'market-col-id', 'market-col-created', 'market-col-launch'],
    search: ['market-col-token', 'market-col-list', 'market-col-id', 'market-col-created', 'market-col-starter']};
  /**
   * A table of tokens. `receivers` adds the archive's "Lifetime receiving wallets" (its rows carry the count);
   * `variant` ('maker' or 'search', see TokenRow) puts its own column in place of "Total supply", and leaves out the
   * Xeris list column when no row on the page is on the list. The lists' own table always keeps it, so tables stacked
   * on one page line up. A search shows each ID in full: two tokens can
   * share the same symbol and even the same visible ends of a shortened ID.
   */
  function TokenTable({rows, caption = 'Tokens, 25 per page', added = false, receivers = false, variant = null, fullId = variant === 'search'}) {
    const whos = variant ? rows.map(item => item.row ? identity(item.row, item.tipSlot === undefined ? {} : {tipSlot: item.tipSlot}) : null) : [];
    const list = !variant || whos.some(who => who?.mark);
    const columns = (variant ? VARIANT_COLUMNS[variant] : TOKEN_COLUMNS).filter(name => list || name !== 'market-col-list');
    return h('div', {className: 'history-table-wrap market-table-wrap'},
      h('table', {className: 'history-table market-table market-tokens' + (variant ? ' is-' + variant : '') + (list ? '' : ' no-list') + (added ? ' has-added' : '') + (receivers ? ' has-receivers' : '')},
        h('caption', {className: 'sr-only'}, caption),
        h('colgroup', null, ...[...columns, ...(receivers ? ['market-col-receivers'] : []), ...(added ? ['market-col-added'] : [])].map(name => h('col', {key: name, className: name}))),
        h('thead', null, h('tr', null,
          h('th', {scope: 'col'}, 'Token'),
          list ? h('th', {scope: 'col'}, term('xeris-list', 'Xeris list')) : null,
          h('th', {scope: 'col'}, term('token-id', 'ID')),
          variant ? null : h('th', {scope: 'col', className: 'is-numeric'}, term('total-supply', 'Total supply')),
          h('th', {scope: 'col'}, 'Created'),
          variant === 'maker' ? h('th', {scope: 'col'}, term('launchpad', 'Launch')) : null,
          variant === 'search' ? h('th', {scope: 'col'}, term('launch-starter', 'Started by')) : null,
          receivers ? h('th', {scope: 'col', className: 'is-numeric'}, term('receiving-wallets', 'Lifetime receiving wallets')) : null,
          added ? h('th', {scope: 'col'}, 'Added to the list') : null)),
        h('tbody', null, ...rows.map((item, index) => h(TokenRow, {key: item.row?.token_id ?? item.entry?.token_id, row: item.row, entry: item.entry, added,
          receivers, variant, list, fullId, who: whos[index] ?? null, ...(item.tipSlot === undefined ? {} : {tipSlot: item.tipSlot})})))));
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

  /**
   * The search form: a GET form, read only when it is sent. "Order" is said only above All tokens (`list`), the one
   * list it decides: never above search results (ranked by match), the Xeris list or a maker's tokens. Once the
   * archive serves token routes (`routes`) it is a choice; until then it is the sentence "In order of token ID.". It is
   * a choice only while the list in view is in an order the archive gave, or in the order of token ID because the
   * visitor chose it or because the archive said it was there only after the list was drawn (`drawn` 'late'): the
   * choice then shows the order drawn, and the rows are never swapped under the reader. A list that fell back to the
   * node's order because the archive could not give its own is said to be in it. Changing a choice never navigates.
   */
  function TokensForm({q, show, order, routes, drawn = null, list = true}) {
    const navigate = useNavigate();
    const chosen = order ?? (drawn === 'late' ? 'id' : 'receivers');
    const [text, setText] = React.useState(q ?? ''), [choice, setChoice] = React.useState(show), [sort, setSort] = React.useState(chosen);
    React.useEffect(() => { setText(q ?? ''); setChoice(show); setSort(chosen); }, [q, show, chosen]);
    const orders = mainnet && list && routes === true && (drawn === 'archive' || drawn === 'late' || drawn === 'node' && order === 'id');
    const submit = event => {
      if (typeof navigate !== 'function') return;
      attempt(() => event.preventDefault());
      const value = text.trim(), params = [];
      if (value) params.push('q=' + enc(value));
      if (choice === 'list') params.push('show=list');
      // The default order is left out of the address, so /tokens and its first page share one address; a list drawn
      // in the order of token ID at that address names the default when it is chosen, so the choice opens it.
      else if (orders && !value && (sort !== 'receivers' || drawn === 'late')) params.push('order=' + sort);
      attempt(() => navigate('/tokens' + (params.length ? '?' + params.join('&') : ''), {state: {searched: true}}));
    };
    return h('form', {className: 'market-form', id: 'market-token-form', method: 'get', action: '/tokens', role: 'search', 'aria-label': 'Find a token', onSubmit: submit},
      mainnet ? null : h('input', {type: 'hidden', name: 'network', value: network}),
      h('label', {className: 'market-field market-field-text'}, h('span', {className: 'market-field-label'}, 'Find a token'),
        h('input', {type: 'search', name: 'q', value: text, placeholder: 'Name, symbol or ID', maxLength: 128, autoComplete: 'off', spellCheck: false,
          onChange: event => setText(String(event.target.value ?? ''))})),
      // A label names only its first field, so the explanation's button sits beside the label, never inside it, and the
      // label names its select by id.
      orders ? h('div', {className: 'market-field'}, h('span', {className: 'market-field-label'}, h('label', {htmlFor: 'market-order'}, 'Order'), hint('token-order')),
        h('select', {id: 'market-order', name: 'order', value: sort, onChange: event => setSort(ORDERS.includes(event.target.value) ? event.target.value : 'receivers')},
          h('option', {value: 'receivers'}, 'Most receiving wallets'), h('option', {value: 'newest'}, 'Newest first'),
          h('option', {value: 'id'}, 'In order of token ID'))) : null,
      h('label', {className: 'market-field'}, h('span', {className: 'market-field-label'}, 'Show'),
        h('select', {name: 'show', value: choice, onChange: event => setChoice(event.target.value === 'list' ? 'list' : 'all')},
          h('option', {value: 'all'}, 'All tokens'), h('option', {value: 'list'}, 'Tokens on the Xeris list'))),
      h('button', {type: 'submit', className: 'market-form-send'}, 'Show'),
      // Search results are ranked by how well they match, so the list's order is said only above All tokens itself.
      q || !list || orders ? null : h('p', {className: 'market-form-order'}, mainnet ? 'In order of token ID.' : 'The newest tokens, with the network\'s own first.'));
  }

  function TokensView() {
    const location = attempt(() => useLocation()) || {};
    const query = tokensQuery(location.search);
    const routes = useRoutes();
    const listing = query.show === 'list' && !query.q;
    // A maker's tokens (/tokens?maker=<wallet>) are one of the archive's lists; Testnet has none.
    const maker = mainnet && !query.q && !listing ? query.maker : null;
    // Every token sharing a symbol (/tokens?symbol=PEPE), from the archive, oldest first. Testnet has no such list: the
    // address shows the search for the same text.
    const symbol = !query.q && !listing && !maker ? query.symbol : null;
    const searched = query.q ?? (!mainnet ? symbol : null);
    const first = query.after === null && query.cursor === null;
    const allKey = 'all:' + [query.order ?? '', query.after ?? '', query.cursor ?? ''].join(':');
    // The order All tokens actually drew ('archive', 'node', or 'late': the node's, because the archive said it had
    // token routes only after the list was drawn), told by it once its list is in; null until then.
    const [drawnState, setDrawn] = React.useState(null);
    const allTokens = !query.q && !listing && !maker && !symbol;
    const drawn = allTokens && drawnState?.key === allKey ? drawnState.mode : null;
    // On phones the results come first. The same form, including the
    // current query and list choice, stays available directly above them.
    const [editing, setEditing] = React.useState(false);
    React.useEffect(() => { setEditing(false); }, [location.key, searched]);
    const edit = searched ? h('button', {type: 'button', className: 'market-refine', 'aria-controls': 'market-token-form',
      'aria-expanded': editing, onClick: () => setEditing(open => !open)}, 'Search again') : null;
    return page('tokens',
      h(PageHeader, {title: 'Tokens', hint: 'token', lede: 'Every token on Xeris. Look one up by name, symbol or ID.', aside: edit}),
      h(TokensForm, {q: searched, show: query.show, order: query.order, routes, drawn, list: allTokens}),
      searched ? h(SearchResults, {key: 'q:' + searched, q: searched})
        : listing ? h(ListedTokens, {key: 'list:' + (query.page ?? 1), pageNumber: query.page ?? 1, all: true})
          : maker ? h(MakerTokens, {key: 'maker:' + maker + ':' + (query.cursor ?? ''), maker, cursor: query.cursor})
            : symbol ? h(SymbolTokens, {key: 'symbol:' + symbol + ':' + (query.cursor ?? ''), symbol, cursor: query.cursor})
              : h(React.Fragment ?? 'div', null,
                first ? h(ListedTokens, {key: 'listed', pageNumber: 1, all: false}) : null,
                h(AllTokens, {key: allKey, after: query.after, cursor: query.cursor, order: query.order,
                  onDrawn: mode => setDrawn(old => old?.key === allKey && old.mode === mode ? old : {key: allKey, mode})})));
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
      // The whole list says how a token comes onto it, in every state of its reads; the block above All tokens does not.
      all ? h('p', {className: 'market-section-lede'}, 'The Xeris team adds each token by hand, after checking its ID against what its maker published.') : null,
      // A read that failed leaves its row without figures and without the mark; this says why.
      state.status === 'ready' && state.value.failed ? quiet('Some of these could not be read just now.', {className: 'market-listed-failed'}) : null,
      state.status === 'loading' ? loading() : state.status === 'error' ? failed('Tokens could not be loaded', retry, state.error, {tokens: true})
        : h(TokenTable, {rows: state.value.rows, caption: 'Tokens on the Xeris list, 25 per page', added: all}),
      more ? h('p', {className: 'market-more'}, link('/tokens?show=list', 'All tokens on the Xeris list')) : null,
      all && pages > 1 ? h(Pager, {label: 'Token pages', first: at > 1 ? '/tokens?show=list' : null,
        previous: at > 2 ? `/tokens?show=list&page=${at - 1}` : null, next: at < pages ? `/tokens?show=list&page=${at + 1}` : null}) : null);
  }

  /**
   * "All tokens". On Mainnet with the archive: 25 in the order chosen (by default the most receiving wallets), read
   * from the archive, with the receiving wallets and "Tokens counted up to block N."; the node's first page is read
   * beside it for the lifetime count and is the list itself whenever the archive cannot answer. Without the archive,
   * or in the order of token ID: one page of 25 in the node's ID order (Testnet: the network's own and the newest
   * 100, no pager). The default order takes what the history client already knows of the archive's token routes at
   * once. When it does not know yet, the node's list is drawn as soon as it answers, unless the archive said first
   * (a later "yes" offers the Order choice: 'late'); a browser that has seen the archive serve them (routesSeenAt)
   * waits for its answer up to ROUTES_MEMORY_WAIT_MS past the node's. The archive's list is asked the moment the
   * archive says yes and is drawn the moment it lands (the lifetime count follows when the node gives it). The archive,
   * its gate and its list together, is given up for the node's list ROUTES_MEMORY_WAIT_MS after the wait for it began:
   * the start of the read, or for the default order with a gate not known yet, the node's answer.
   */
  function AllTokens({after, cursor, order, onDrawn = null}) {
    // A node cursor without an order is a link from the order of token ID; an archive cursor names its own order.
    const archived = Boolean(history) && order !== 'id' && !(order === null && after !== null);
    const sort = order === 'newest' ? 'newest' : 'receivers';
    const [state, retry] = useRead(async () => {
      if (!archived) return {mode: 'node', result: await api.page('tokens', mainnet ? {limit: PAGE_SIZE, after} : {limit: 100})};
      let nodeAnswer = null;
      const node = settled(() => api.page('tokens', {limit: PAGE_SIZE, after: null}));
      node.then(value => { nodeAnswer = value; });
      // Read before the archive is asked, which may write it.
      const remembered = routesSeenAt(storage, network, clock()) !== null;
      const asking = routesOpen(), known = routesKnown();
      const LATE = 'late';
      // When the wait for the archive began; the gate and the list share the one ROUTES_MEMORY_WAIT_MS from then.
      let waitFrom = Date.now(), decided = false;
      const raced = known !== null ? known
        : order === null && cursor === null ? await Promise.race([asking, node.then(() => {
          if (!decided) waitFrom = Date.now();
          return within(asking, remembered ? ROUTES_MEMORY_WAIT_MS : 0, LATE);
        })])
          // A link the archive gave (another order, a later page) waits for its answer, as long as a list waits for names.
          : await within(asking, ROUTES_MEMORY_WAIT_MS, false);
      decided = true;
      const open = raced === true, late = raced === LATE;
      if (open) {
        const left = Math.max(0, waitFrom + ROUTES_MEMORY_WAIT_MS - Date.now());
        const asked = await within(settled(() => sort === 'newest' ? history.tokensNewest(cursor) : history.tokensByReceivers(cursor)), left, null);
        const answer = asked?.ok ? rowsOf(asked.value) : null;
        // The lifetime count comes from the node's page: given now when it is in, else when it lands (`counting`).
        if (answer) return {mode: 'archive', answer, total: nodeAnswer?.ok ? nodeAnswer.value?.total : null, counting: nodeAnswer ? null : node};
      }
      const first = await node;
      if (!first.ok) throw first.error;
      // The archive cannot answer: the node's order of token ID stands, from its first page. Where the archive has no
      // token routes at all the page is today's, word for word; where it has, the line above the table says the order.
      return {mode: 'node', result: first.value, fellBack: true, open, late};
    }, ['tokens', network, archived ? sort : 'id', archived ? cursor ?? '' : after ?? ''].join(':'));
    useFocusAfter('market-all-title', state.status !== 'loading', (cursor ?? '') + (after ?? ''));
    const value = state.status === 'ready' ? state.value : null;
    // The node's count for an archive list drawn before the node answered.
    const [laterTotal, setLaterTotal] = React.useState(null);
    React.useEffect(() => {
      const counting = value?.counting;
      if (!counting) return undefined;
      let alive = true;
      counting.then(first => { if (alive) setLaterTotal({of: value, total: first.ok ? first.value?.total : null}); });
      return () => { alive = false; };
    }, [value]);
    // The form above says the order only once it is known which one the list is in.
    const drawnMode = value ? value.late ? 'late' : value.mode : null;
    React.useEffect(() => { if (drawnMode && typeof onDrawn === 'function') onDrawn(drawnMode); }, [drawnMode]);
    const counted = value?.mode === 'archive' ? value.counting ? laterTotal?.of === value ? laterTotal.total : null : value.total : value?.result?.total;
    const total = Number.isSafeInteger(counted) ? counted : null;
    // The node's count of every token ever made (its registry never shrinks), on every page under one label.
    const lifetime = total !== null ? term('lifetime-tokens', `Lifetime tokens created: ${count(total)}`) : null;
    const later = value?.mode === 'archive' ? cursor !== null : value?.fellBack ? false : after !== null;
    let body;
    if (state.status === 'loading') body = loading();
    else if (state.status === 'error') body = failed('Tokens could not be loaded', retry, state.error, {tokens: true});
    else if (value.mode === 'archive') body = archiveTable({answer: value.answer, list: 'tokens:' + sort, after: cursor, path: '/tokens',
      extra: sort === 'newest' ? 'order=newest' : '', lifetime: later ? lifetime : null, counted: countedThrough(value.answer, sort)});
    else {
      const result = value.result, rows = (result?.rows || []).filter(row => plain(row) && typeof row.token_id === 'string');
      const from = value.fellBack ? null : after;
      const paging = mainnet && result ? cursorPaging('tokens', {after: from, result, path: '/tokens', extra: order === 'id' || value.open ? 'order=id' : ''}) : null;
      body = !rows.length && from === null ? empty('No tokens yet') : h(React.Fragment ?? 'div', null,
        // An order the archive could not give falls back to this one, which the form above then says in its place.
        paging ? hints(
          paging.pageNumber !== null ? h('span', null, `Page ${count(paging.pageNumber)}`)
            : h('span', null, translated('25 tokens, starting after {id}', {id: h('code', {className: 'market-id', translate: 'no', title: from}, middleId(from))})),
          lifetime !== null && from !== null ? h('span', null, lifetime) : null) : null,
        // Testnet has no pages: its one table is the newest tokens, and its caption says so.
        h(TokenTable, {rows: rows.map(row => ({row})), caption: mainnet ? 'Tokens, 25 per page' : 'The newest tokens, with the network\'s own first.'}),
        paging ? h(Pager, {label: 'Token pages', ...paging}) : null);
    }
    return h('section', {className: 'market-section market-all', 'aria-labelledby': 'market-all-title'},
      h('h2', {className: 'market-section-title', id: 'market-all-title', tabIndex: -1}, 'All tokens'),
      lifetime !== null && !later ? quiet(lifetime) : null,
      body);
  }
  /**
   * The block every list of the archive holds each token made up to: where its last whole sweep of the node's token
   * list started (cycle_started_slot). A sweep walks the list in ID order, so a token made while it ran may sit behind
   * it until the next one; swept_through_slot, where it ended, is not such a bound. The order of most receiving
   * wallets is also bounded by the archive's moves (counted_through_slot), and a page reached by a cursor by that
   * cursor's tip. Null when the answer does not say where its sweep started: no line is then written.
   */
  function countedThrough(answer, sort) {
    const registry = slotOf(answer?.cycle_started_slot);
    if (registry === null) return null;
    const bounds = [registry, slotOf(answer?.snapshot_tip?.slot), sort === 'receivers' ? slotOf(answer?.counted_through_slot) : null];
    return Math.min(...bounds.filter(value => value !== null));
  }
  /**
   * One page of an archive list of tokens: the line above it, the table with receiving wallets, and the pager by the
   * archive's cursor. `variant` and `receivers` are TokenTable's; `count` is one more line above the table.
   */
  function archiveTable({answer, list, after, path, extra = '', lifetime = null, counted = null, caption = 'Tokens, 25 per page',
    variant = null, receivers = true, count: total = null}) {
    const tipSlot = markTipOf(answer);
    // A row whose ID cannot be shown as it is (broken text, or too long) is left out; an odd one is written out unlinked.
    const rows = answer.data.filter(row => plain(row) && isShownId(row.token_id)).map(row => ({row, tipSlot}));
    const paging = cursorPaging(list, {after, result: {next: answer.next}, path, extra, param: 'cursor'});
    return h(React.Fragment ?? 'div', null,
      hints(paging.pageNumber !== null && paging.pageNumber > 1 ? h('span', null, `Page ${count(paging.pageNumber)}`) : null,
        counted !== null ? h('span', null, `Tokens counted up to block ${count(counted)}.`) : null,
        lifetime !== null ? h('span', null, lifetime) : null,
        total !== null ? h('span', null, total) : null),
      rows.length ? h(TokenTable, {rows, caption, receivers, variant}) : null,
      h(Pager, {label: 'Token pages', ...paging}));
  }
  /** "Tokens with this symbol: 31", or past the archive's cap "…: more than 1,000"; null below 2. */
  const symbolCount = value => !Number.isSafeInteger(value) || value < 2 ? null
    : term('token-id', value > 1000 ? `Tokens with this symbol: more than ${count(1000)}` : `Tokens with this symbol: ${count(value)}`);

  /**
   * True when a maker answer says each launch's outcome: the archive is at launch-day level and every row carries its
   * `launch` (null for a token no launch made). Otherwise the table is the lists' own, with Total supply. The receiving
   * wallets are shown only while the archive has counted moves (counted_through_slot), else every row would be "—".
   */
  const outcomes = answer => answer.launchDay === true && answer.data.every(row => plain(row) && Object.hasOwn(row, 'launch'));
  /**
   * "Tokens made by wallet 4p897n…vnLoL": the tokens whose launch the wallet started or whose right to issue
   * more it holds, newest first, 25 per page, from the archive. It has no node fallback: without the archive
   * the page says the list is not available; while the archive counts, how far it has come. A later page the archive
   * refuses (a cut cursor, or one from before a reorganisation) says so, with the way back to the first page.
   */
  function MakerTokens({maker, cursor}) {
    // The same one read; an archive at launch-day level (launchDay(), which reads nothing more) also gives each row's
    // launch, and the table then shows its outcome in place of the supply.
    const read = useArchive(async () => {
      const [answer, launchDayOn] = await Promise.all([history.tokensByMaker(maker, cursor), launchDay()]);
      return plain(answer) && !answer.notReady ? {...answer, launchDay: launchDayOn} : answer;
    }, 'maker:' + maker + ':' + (cursor ?? ''));
    useFocusAfter('market-maker-title', read.status !== 'loading', cursor ?? '');
    const answer = read.status === 'ready' ? rowsOf(read.value) : null;
    const none = (title, ...lines) => h('section', {className: 'history-state', role: 'status'}, h('h3', null, title), ...lines);
    const progress = read.status === 'waiting' ? countedLine(read.value.notReady) : null;
    const body = read.status === 'loading' ? loading()
      : read.status === 'waiting' ? none('Tokens are still being counted', progress ? h('p', null, progress) : null)
        : !answer ? cursor !== null && read.open ? h(React.Fragment ?? 'div', null, none('This page of the list could not be read.'),
          h(Pager, {label: 'Token pages', first: '/tokens?maker=' + maker}))
          : none('This list is not available right now.')
          : !answer.data.length && cursor === null ? none('No tokens yet')
            : archiveTable({answer, list: 'maker:' + maker, after: cursor, path: '/tokens', extra: 'maker=' + maker, counted: countedThrough(answer, 'newest'),
              ...(outcomes(answer) ? {variant: 'maker', receivers: slotOf(answer.counted_through_slot) !== null} : {})});
    return h('section', {className: 'market-section market-maker', 'aria-labelledby': 'market-maker-title'},
      h('h2', {className: 'market-section-title', id: 'market-maker-title', tabIndex: -1}, translated('Tokens made by wallet {wallet}', {wallet: walletLink(maker)})),
      body);
  }

  /**
   * "Tokens with the symbol PEPE": every token whose symbol folds to the same text, oldest first, 25 per page, from the
   * archive at launch-day level. No token is moved up, the listed one included: the page is one stated order, which no
   * number of copies can push a token out of. The heading names the symbol in every state. Without that archive it
   * says name search is not available, and asks nothing more than whether the archive serves it; while the archive
   * counts, how far it has come; a first page it cannot give says the list is not available, and a later page it
   * refuses keeps the way to the first.
   */
  function SymbolTokens({symbol, cursor}) {
    // Not at launch-day level: {old: true}, and nothing is asked. At it, an answer the archive refuses or cannot give is
    // {refused: true}, so the page can say the list or this page of it could not be read.
    const read = useArchive(async () => await launchDay() ? await history.tokensBySymbol(symbol, cursor) ?? {refused: true} : {old: true},
      'symbol:' + symbol + ':' + (cursor ?? ''));
    useFocusAfter('market-symbol-title', read.status !== 'loading', cursor ?? '');
    const answer = read.status === 'ready' ? rowsOf(read.value) : null;
    const title = translated('Tokens with the symbol {symbol}', {symbol: chain(clean(symbol, 64))});
    const heading = words => h('h2', {className: 'market-section-title', id: 'market-symbol-title', tabIndex: -1}, words);
    const section = (...children) => h('section', {className: 'market-section market-symbol', 'aria-labelledby': 'market-symbol-title'}, ...children);
    const lede = h('p', {className: 'market-section-lede'}, 'Oldest first. Only the ID tells them apart: get it from the project itself, then compare.');
    const none = (words, ...lines) => h('section', {className: 'history-state', role: 'status'}, h('h3', null, words), ...lines);
    if (read.status === 'loading') return section(heading(title), lede, loading());
    if (read.status === 'waiting') {
      const progress = countedLine(read.value.notReady);
      return section(heading(title), lede, none('Tokens are still being counted', progress ? h('p', null, progress) : null));
    }
    if (!answer) {
      if (cursor !== null && read.value?.refused === true) return section(heading(title), lede,
        none('This page of the list could not be read.'), h(Pager, {label: 'Token pages', first: '/tokens?symbol=' + enc(symbol)}));
      // The archive answers token routes but not this list: it is not available. No archive, or one from before launch
      // day: name search is not available at all.
      if (read.value?.refused === true || (read.open && read.value?.old !== true)) return section(heading(title), none('This list is not available right now.'));
      return section(heading(title), none('Name search is not available right now', h('p', null, 'You can still open a token by its full ID.')));
    }
    const shown = answer.data.filter(row => plain(row) && isShownId(row.token_id));
    if (!shown.length && cursor === null) {
      const counted = countedThrough(answer, 'newest');
      return section(heading(title), h('section', {className: 'history-state', role: 'status'}, h('h3', null, 'No matching tokens'),
        counted !== null ? h('p', null, `Tokens counted up to block ${count(counted)}. A token made since then may not be counted yet.`) : null,
        h('p', null, 'You can still open a token by its full ID.')));
    }
    return section(heading(title), lede,
      archiveTable({answer, list: 'symbol:' + symbol, after: cursor, path: '/tokens', extra: 'symbol=' + enc(symbol),
        caption: 'Tokens with this symbol, 25 per page', variant: 'search', receivers: slotOf(answer.counted_through_slot) !== null,
        count: symbolCount(answer.total)}));
  }

  /**
   * A search by name, symbol or ID. An ID-shaped text that names a token opens it. The Xeris list's
   * matching entries come first, then (Testnet) the network's own filter, never repeating an ID.
   * Mainnet has no name search until the archive counts tokens: it says so. On Testnet the filter
   * itself puts an exact ID first, so no separate read of the ID is made there, unless the ID is one
   * the filter cannot take (searchText() refuses it).
   */
  /**
   * The archive's name search: its rows, or null when it cannot answer within ROUTES_MEMORY_WAIT_MS, the wait to learn
   * whether it serves token routes included (at most ROUTES_WAIT_MS of it while that is not known and this browser
   * has not seen it serve them). Never rejects.
   */
  const archiveSearch = text => within(Promise.resolve().then(async () => await routesSoon(ROUTES_WAIT_MS) ? history.tokenSearch(text) : null)
    .then(rowsOf, () => null), ROUTES_MEMORY_WAIT_MS, null);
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
      // Mainnet: the archive's name search, once it serves token routes (nothing is asked before); Testnet: the proxy's filter.
      const [listed, search] = await Promise.all([readListed(entries.slice(0, PAGE_SIZE)),
        mainnet ? (history ? archiveSearch(text).then(value => ({ok: true, value})) : Promise.resolve(null))
          : settled(() => api.searchTokens(text))]);
      if (search && !search.ok) throw search.error ?? new Error('Search failed');
      // The archive's answer in the filter's shape: its rows, `more`, the tip its rows were read at and the block it counted to.
      const archived = mainnet ? search?.value ?? null : null;
      const found = archived ? {rows: archived.data, more: archived.more === true} : search?.value;
      const tipSlot = archived ? markTipOf(archived) : undefined;
      if (found?.timeout) return {timeout: true};
      // An archive at launch-day level (launchDay() reads nothing more once the search has answered) orders exact
      // matches oldest first, counts every token sharing the symbol and names each launch's starter.
      const launchDayOn = archived ? await launchDay() : false;
      const first = Array.isArray(found?.rows) ? found.rows[0] : null;
      if (!mainnet && isTokenId(typed) && plain(first) && first.token_id === typed && !oddRow(first)) return {open: typed};
      const seen = new Set(listed.rows.map(item => item.entry.token_id));
      // A Xeris list entry is the node's exact read; the archive's row of the same token adds when it was made, its
      // receiving wallets and its starter, and is not listed again.
      const facts = new Map(launchDayOn ? found.rows.filter(row => plain(row) && seen.has(row.token_id)).map(row => [row.token_id, row]) : []);
      const rows = listed.rows.map(item => !item.row || !facts.has(item.row.token_id) ? item : {...item, row: {...item.row,
        ...Object.fromEntries(['created_time_ms', 'receivers_confirmed', 'launch_creator'].filter(key => Object.hasOwn(facts.get(item.row.token_id), key))
          .map(key => [key, facts.get(item.row.token_id)[key]]))}});
      for (const row of Array.isArray(found?.rows) ? found.rows : []) {
        if (rows.length >= PAGE_SIZE) break;
        // The archive's rows are kept as its own lists keep them (an ID that cannot be shown as it is is left out);
        // the Testnet filter's are kept as the node's All tokens keeps them, any text written out.
        if (!plain(row) || !(archived ? isShownId(row.token_id) : typeof row.token_id === 'string') || seen.has(row.token_id)) continue;
        seen.add(row.token_id); rows.push(tipSlot === undefined ? {row} : {row, tipSlot});
      }
      // A stranger's row that copies a network token's words names the token it copies: on Mainnet, when the archive's
      // answer does not hold that token, it is read exactly (at most the network's own two) so the real one is shown.
      if (archived) {
        const copied = new Map();
        for (const item of rows) {
          const entry = attempt(() => trust.networkLookalikeOf(item.row, network));
          if (entry && isTokenId(entry.token_id) && !seen.has(entry.token_id) && isListed(entry.token_id)) copied.set(entry.token_id, entry);
        }
        if (copied.size) {
          const real = await readListed([...copied.values()]);
          for (const item of real.rows) seen.add(item.entry.token_id);
          rows.unshift(...real.rows);
        }
      }
      // The tokens on the Xeris list come first, whatever the archive's or the filter's ranking; the rest keep it.
      const onList = item => isListed(item.row?.token_id ?? item.entry?.token_id);
      const ordered = [...rows.filter(onList), ...rows.filter(item => !onList(item))].slice(0, PAGE_SIZE);
      rows.length = 0; rows.push(...ordered);
      return {rows, searched: Boolean(found), more: found?.more === true, counted: archived ? countedThrough(archived, 'newest') : null,
        launchDayOn, sameSymbol: launchDayOn && upTo1001(archived.same_symbol_count) ? archived.same_symbol_count : null,
        oldest: mainnet ? launchDayOn && archived.equal_order === 'oldest' : true, receivers: launchDayOn && slotOf(archived.counted_through_slot) !== null};
    }, 'search:' + network + ':' + q);
    React.useEffect(() => {
      if (state.status === 'ready' && state.value?.open && typeof navigate === 'function') attempt(() => navigate(tokenPath(state.value.open), {replace: true}));
    }, [state.status, state.value?.open]);
    // A search is sent with the form, so the address changes only in its query: the results' heading takes focus.
    useFocusAfter('market-search-title', state.status !== 'loading' && !state.value?.open, q, 'searched');
    const heading = h('h2', {className: 'market-section-title', id: 'market-search-title', tabIndex: -1}, translated('Results for {q}', {q: chain(clean(q, 64))}));
    // Each state sits under the results' own heading, one level down, and is read out when it appears.
    const none = (title, ...lines) => h('section', {className: 'history-state', role: 'status'}, h('h3', null, title), ...lines);
    let body;
    if (state.status === 'loading' || state.value?.open) body = loading();
    else if (state.status === 'error') body = failed('Tokens could not be loaded', retry, state.error, {level: 'h3', tokens: true});
    else if (state.value.timeout) body = h('section', {className: 'history-state', role: 'alert'}, h('h3', null, 'The search took too long'),
      h('p', null, 'Testnet is slow to answer. Try again in a minute.'), h('button', {type: 'button', onClick: retry}, 'Try again'));
    else if (!state.value.rows.length) body = !mainnet && state.value.searched
      ? none('No matching tokens', h('p', null, 'Names can be spelled many ways. Try the symbol or the token\'s ID.'))
      // The archive searched every token it has counted: it says how far that is, and that an ID still opens any token.
      : mainnet && state.value.searched ? none('No matching tokens',
        state.value.counted !== null ? h('p', null, `Tokens counted up to block ${count(state.value.counted)}. A token made since then may not be counted yet.`) : null,
        h('p', null, 'You can still open a token by its full ID.'))
      : mainnet && text !== null ? none('Name search is not available right now', h('p', null, 'You can still open a token by its full ID.'))
        : none('No matching tokens', h('p', null, 'You can still open a token by its full ID.'));
    else {
      const {rows, launchDayOn, sameSymbol, more} = state.value, folded = fold(text ?? '');
      const sharing = rows.filter(item => fold(item.row?.symbol ?? item.entry?.symbol ?? '') === folded);
      const onList = sharing.find(item => isListed(item.row?.token_id ?? item.entry?.token_id));
      // The archive's own count of every token sharing the symbol (with a listed token it has not mirrored yet); without
      // it, the rows shown, and only when the answer was not cut.
      const shared = !launchDayOn ? sharing.length : sameSymbol !== null ? Math.max(sameSymbol, sharing.length) : more ? 0 : sharing.length;
      body = h(React.Fragment ?? 'div', null,
        shared > 1 ? h('div', {className: 'market-notes'},
          note(launchDayOn ? symbolCount(shared) : term('token-id', `Tokens with this symbol: ${count(sharing.length)}`), 'count'),
          note('Only the ID tells them apart: get it from the project itself, then compare.', 'apart'),
          onList ? note(translated('The one on the Xeris list is {id}.', {id: listedLink(onList.entry?.token_id ?? onList.row.token_id)}), 'listed') : null) : null,
        // How equal matches are ordered, said only where they are ordered oldest first (Testnet's filter always is).
        state.value.oldest && rows.length > 1 ? quiet(term('search-order', 'Xeris list first, then exact matches, oldest first.'), {className: 'market-order-line'}) : null,
        h(TokenTable, {rows, caption: 'Tokens found', fullId: true, ...(launchDayOn ? {variant: 'search', receivers: state.value.receivers} : {})}),
        more ? quiet('More than 25 match. Add more letters.') : null,
        // Every token sharing the symbol, oldest first, past the 25 a search shows.
        launchDayOn && sameSymbol !== null && sameSymbol > 1 ? h('p', {className: 'market-more'}, link('/tokens?symbol=' + enc(text), 'All tokens with this symbol')) : null);
    }
    return h('section', {className: 'market-section market-search', 'aria-labelledby': 'market-search-title'}, heading, body);
  }
  const upTo1001 = value => Number.isSafeInteger(value) && value >= 0 && value <= 1001;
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
    const query = tokensQuery(location.search);
    const holdersAfter = query.after && isTokenId(query.after) ? query.after : null;
    // An ID the node's routes cannot carry is never read: it cannot be opened on its own page, which the page says.
    const readable = isTokenId(id);
    const [state, retry] = useRead(() => readToken(id, money), 'token:' + network + ':' + id, readable);
    // The holders are read beside the record, never after it: moving between holder pages changes only this read.
    const holdersRead = useRead(() => api.holdersPage(id, {limit: PAGE_SIZE, after: holdersAfter, optional: true}),
      'holders:' + network + ':' + id + ':' + (holdersAfter ?? ''), readable);
    // The archive's record of the token, read beside the node's: what it adds is drawn when it lands, never waited for.
    const record = useArchive(() => history.tokenRecord(id), 'record:' + id, readable);
    // Its movements need only the ID: they are read beside both too, not once the node's reads are in.
    const moves = useArchive(() => history.tokenMoves(id, query.moves), 'moves:' + id + ':' + (query.moves ?? ''), readable);
    const ready = state.status === 'ready' ? state.value : null;
    const WatchButton = useWatchButton(Boolean(ready?.token));
    // Whether the archive serves its launch-day lists: the shared-symbol line then leads to every token with the symbol.
    const launchDayOn = useLaunchDay();
    const archived = record.status === 'ready' && plain(record.value?.data) && plain(record.value.data.token) ? record.value : null;
    const data = archived && ready?.token ? archived.data : null;
    // Pools of the token the archive lists whose live reserves the node's reads did not give: at most LIVE_POOL_READS
    // more reads, those that could price it first (a pool with wXRS or xUSDC on its other side).
    const liveIds = new Set((ready?.pools || []).map(pool => pool.id));
    const mirrored = (Array.isArray(data?.pools) ? data.pools : []).map(row => poolRow(row, row?.pool_id))
      .filter(pool => pool && (pool.token_a === id || pool.token_b === id));
    const missing = mirrored.filter(pool => !liveIds.has(pool.id));
    const toRead = (missing.length <= LIVE_POOL_READS ? missing : missing.filter(pool => quotes(pool, id))).slice(0, LIVE_POOL_READS).map(pool => pool.id);
    const [liveRead] = useRead(async () => {
      const found = [];
      await eachAtMost(toRead, 3, async poolId => {
        const read = await settled(() => api.poolState(poolId, {optional: true}));
        const pool = read.ok ? poolRow(read.value, poolId) : null;
        if (pool && (pool.token_a === id || pool.token_b === id)) found.push(pool);
      });
      return found;
    }, 'live:' + network + ':' + id + ':' + toRead.join(','), Boolean(ready?.token) && toRead.length > 0);
    const extraLive = liveRead.status === 'ready' && Array.isArray(liveRead.value) ? liveRead.value : [];
    const livePools = [...(ready?.pools || []), ...extraLive.filter(pool => !liveIds.has(pool.id))];
    const live = new Map(livePools.map(pool => [pool.id, pool]));
    // The pools whose reserves were read now: a copy kept from an earlier visit (`stale`) still fills the table, but
    // never counts as read live for "In pools", the top-10 line or the final "No price.".
    const fresh = new Map(livePools.filter(pool => pool.stale !== true).map(pool => [pool.id, pool]));
    // A copy of the record kept from an earlier visit (the client marks its coverage stale) is not read now: its list of
    // pools is never taken as whole, and its counts (Lifetime issued, the maker's and the shared symbol's) are left out.
    const current = archived?.coverage?.stale !== true;
    const counts = current ? data : null;
    // The block the archive's registry holds every token up to, said beside its counts (the maker's and the shared symbol's).
    const countedTo = counts ? countedThrough(archived, 'newest') : null;
    // The archive's list of pools is the whole list only when it says so (pools_complete), it was read now, and, when it
    // lists every pool it counted, every pool the node's own reads found is on it. A list cut to the largest pools
    // (pool_count above the pools listed) leaves small pools out by design: a small pool the node found proves nothing
    // then. The pools the node found are always shown beside it.
    const listed = pool => mirrored.some(other => other.id === pool.id);
    const cut = Number.isSafeInteger(data?.pool_count) && data.pool_count > mirrored.length;
    const complete = data?.pools_complete === true && current && (cut || livePools.every(listed));
    const shownPools = data ? [...mirrored.map(pool => live.get(pool.id) ?? {...pool, stale: true, mirrored: true}),
      ...livePools.filter(pool => !listed(pool))] : livePools;
    // Every pool of the token, each with its live reserves: only then can the page say how much of it is in pools.
    const allLive = complete && Number.isSafeInteger(data.pool_count) && data.pool_count === mirrored.length && mirrored.every(pool => fresh.has(pool.id));
    const who = ready?.token ? identity(ready.token, {description: ready.launch?.description ?? null}) : null;
    const meta = useMeta([...(ready?.others ?? []), ...mirrored.flatMap(pool => [pool.token_a, pool.token_b]).filter(other => other !== id)]);
    // The browser tab: "Token · MVMNT · Xeris Mainnet Beta Explorer", joined parts, so no pattern holds the symbol. The
    // symbol is wrapped in U+2068 ... U+2069: the tab's translator never looks it up, and a right-to-left one stays put.
    React.useEffect(() => {
      if (!who) return;
      const site = `Xeris ${(NETWORKS[network] || NETWORKS.mainnet).name} Explorer`;
      attempt(() => { if (globalThis.document) globalThis.document.title = `Token · ⁨${who.hidden ? middleId(id) : shortName(who)}⁩ · ${site}`; });
    }, [who ? shortName(who) + (who.hidden ? '#' : '') : null, id]);
    const back = {to: '/tokens', label: 'Back to Tokens'};
    const header = (title, tag = null, art = null) => h(RecordHeader, {back, icon: 'token', art, title, id: readable ? id : null, copyLabel: 'Copy token ID', tag});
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
    // The reserves read now: a pool kept from an earlier visit never counts toward the add-up guard or "outside its pool".
    const reserves = [...fresh.values()].map(pool => pool.token_a === id ? pool.reserve_a : pool.reserve_b);
    // The price, by the live reserves only; "No price." rather than "No price found." needs the whole list, each pool that
    // could price it read live.
    const priceComplete = complete && mirrored.filter(pool => quotes(pool, id)).every(pool => fresh.has(pool.id));
    const priced = priceAnswer({token, who, id, decimals, pools: livePools, complete: priceComplete, ready, money});
    const holders = holdersRead[0].status === 'ready' && plain(holdersRead[0].value) ? holdersRead[0].value : null;
    const guard = addUp(token, holders, reserves);
    const pooled = allLive ? mirrored.reduce((sum, pool) => sum + (amountOf(fresh.get(pool.id)[pool.token_a === id ? 'reserve_a' : 'reserve_b']) ?? 0n), 0n) : null;
    const inPools = pooled !== null && guard === 'adds-up' ? shareFraction(pooled, supply) : null;
    const notes = [
      who.lookalike ? note(who.lookalike.coin
        ? translated('This is not the XRS coin, the Xeris network\'s own coin. {name} ({symbol}) has the ID {id}.',
          {name: chain(who.lookalike.name), symbol: chain(who.lookalike.symbol), id: listedLink(who.lookalike.token_id)})
        : translated('This is not {name} ({symbol}), the Xeris network\'s own token. The real one has the ID {id}.',
          {name: chain(who.lookalike.name), symbol: chain(who.lookalike.symbol), id: listedLink(who.lookalike.token_id)}), 'lookalike') : null,
      // Only when the name or the symbol uses the words; words in the maker's description are said beside it.
      who.markWords ? note('This token\'s name uses the words of a Xeris mark. It is not on the Xeris list.', 'marks') : null,
      !who.hidden && (WEB_ADDRESS.test(clean(token.name, 200)) || WEB_ADDRESS.test(clean(token.symbol, 200))) ? note('This token\'s name contains a web address.', 'web') : null,
      ...sharedSymbolNotes({data: counts, who, id, token, countedTo, symbolList: launchDayOn === true}),
    ].filter(Boolean);
    const chartPool = priced.pool ? live.get(priced.pool.id) ?? priced.pool : null;
    // Watch / Watching beside the token's ID, as on a wallet's page. It is handed what this page read, with the real
    // symbol and name (the watchlist cuts them and its page cleans them); the holder count once the holders are in.
    // `stale`: the token read is a copy the site kept (the watchlist never takes it as now); `price`: watchPrice().
    const watched = {token_id: id, symbol: token.symbol, name: token.name, decimals, current_supply: token.current_supply,
      holder_count: Number.isSafeInteger(holders?.total) ? holders.total : null, stale: token.stale === true, price: watchPrice(priced, id)};
    // The chart of the pool that prices the token, in that pool's terms, each side's decimals from the reads in hand.
    const chartDecimals = chartPool ? {a: chartPool.token_a === id ? decimals : decimalsOf(meta.get(chartPool.token_a)),
      b: chartPool.token_b === id ? decimals : decimalsOf(meta.get(chartPool.token_b))} : null;
    const charted = Boolean(PoolChart && data && current && chartPool);
    // With the archive's launch-day fields: the Activity card, and the pool's last 24 hours beside the price, under the
    // chart's own conditions (the same pool, the same read).
    const activity = launchDayOn === true && data ? activityCard({archived, token, decimals, units, launch: ready.launch, current}) : null;
    const day = launchDayOn === true && charted && PoolDay && [chartDecimals.a, chartDecimals.b].every(goodDecimals)
      ? {poolId: chartPool.id, live: chartPool, base: chartPool.token_a === id ? 'a' : 'b'} : null;
    const launchCard = ready.launch ? launchSection({launch: ready.launch, who, decimals, units}) : null;
    // The summary, the Launch card and the Activity card stand on the left, the Details card beside them: the class says
    // how many stand on the left. One alone leads across the page, the facts under it in two columns.
    const left = 1 + (launchCard ? 1 : 0) + (activity ? 1 : 0);
    return page('token',
      header(title, WatchButton ? h(WatchButton, {token: watched}) : null, tokenMark(h,network,id,who.hidden)),
      who.hidden ? h('p', {className: 'market-token-subtitle market-quiet'}, 'Name hidden by Xeris')
        : who.name && who.name !== symbol ? h('p', {className: 'market-token-subtitle', translate: 'no', dir: 'auto'}, who.name) : null,
      notes.length ? h('div', {className: 'market-notes'}, ...notes) : null,
      // Reading order on every width: the summary, the facts (the Xeris list first), the launch, the activity.
      h('div', {className: 'market-cards ' + (left === 1 ? 'is-single' : 'is-rows-' + left)},
        h('section', {className: 'market-card market-lead market-summary', 'aria-label': 'Token'},
          h('p', {className: 'market-summary-text'}, ...summary({token, who, id, symbol: units, decimals, supply, limit, launch: ready.launch, contract: ready.contract})),
          makerLine({data: counts, token, launch: ready.launch, countedTo,
            named: summaryNames({token, who, supply, limit, launch: ready.launch, contract: ready.contract})})),
        h('section', {className: 'market-card market-details', 'aria-label': 'Details'},
          h('dl', {className: 'market-facts'}, ...facts({token, who, id, units, decimals, ready, money, priced, archived: data ? archived : null, current,
            issuedHere: !activity, day})),
          ready.slot !== null ? quiet(`Figures read at block ${count(ready.slot)}`, {className: 'market-read-at'}) : null),
        launchCard,
        activity),
      mainnet && (id === XRS_TOKEN || id === USDC_TOKEN) && tools.PoolVolume ? h(tools.PoolVolume) : null,
      // The price over time in the pool that prices the token, rebuilt by the archive; drawn only where the archive answers.
      // A copy of the record kept from an earlier visit says the archive cannot answer now: no chart is drawn from then.
      charted ? h(PoolChart, {key: 'chart:' + chartPool.id, poolId: chartPool.id, live: chartPool, tokenId: id,
        base: chartPool.token_a === id ? 'a' : 'b', decimals: chartDecimals,
        // Each side named by the pool table's own rule (a copy, a shared or a hidden symbol carries its ID).
        names: chartNames(chartPool, id, new Map([...meta, [id, token]])),
        title: h('span', null, ...translated('Price in the pool {pool}', {pool: contractLink(chartPool.id)}))}) : null,
      shownPools.length ? h('section', {className: 'market-section', 'aria-labelledby': 'market-pools-title'},
        h('h2', {className: 'market-section-title', id: 'market-pools-title'}, term('pool', complete ? 'Pools' : 'Pools found')),
        complete && Number.isSafeInteger(data.pool_count) && data.pool_count > mirrored.length
          // The archive's count stops at 1,001: past 1,000 it is no longer exact.
          ? h('p', {className: 'market-section-lede'}, data.pool_count > 1000 ? `Pools: more than ${count(1000)}. Showing the ${count(mirrored.length)} largest.`
            : `Pools: ${count(data.pool_count)}. Showing the ${count(mirrored.length)} largest.`) : null,
        h(PoolTable, {pools: shownPools, meta: new Map([...meta, [id, token]]), caption: complete ? 'Pools' : 'Pools found for this token', from: 'tokens', supplyOf: {id, raw: token.current_supply}}),
        inPools !== null ? quiet(term('in-pools', `In pools: ${percentText(inPools)} of the total supply.`)) : null) : null,
      h(Holders, {id, after: holdersAfter, read: holdersRead, token, decimals, units, supply, launch: ready.launch, reserves, pooledAll: inPools !== null ? pooled : null}),
      history ? h(Movements, {id, cursor: query.moves, read: moves, token, decimals, units, launchDayOn: launchDayOn === true, pool: priced.pool?.id ?? null}) : null);
  }
  /** The token page's Watch button component once its module has landed (`wanted`: the token was read); null until then and if it fails. */
  function useWatchButton(wanted) {
    const [Button, setButton] = React.useState(() => watchMade);
    React.useEffect(() => {
      if (!wanted || Button || !importModule) return undefined;
      let alive = true;
      loadWatch().then(made => { if (alive && typeof made === 'function') setButton(() => made); });
      return () => { alive = false; };
    }, [wanted]);
    return typeof Button === 'function' ? Button : null;
  }
  /**
   * The price handed to the watchlist: {pool, quote, rt, rq} (the token's and the quote's reserves) only from a pool
   * read live from the node now, never a copy kept from an earlier visit nor one the archive lists; {cleared: true}
   * when the whole list of pools says no pool prices it (none, too small, or closed); otherwise null, which keeps
   * the pool the watchlist had.
   */
  function watchPrice(answer, tokenId) {
    const pool = answer?.pool;
    if (pool && answer.price && pool.stale !== true && pool.mirrored !== true && typeof pool.id === 'string') {
      const quote = answer.price.quote, side = pool.token_a === tokenId ? 'a' : pool.token_b === tokenId ? 'b' : null;
      const rt = side ? pool['reserve_' + side] : null, rq = side ? pool['reserve_' + (side === 'a' ? 'b' : 'a')] : null;
      const paired = side !== null && pool['token_' + (side === 'a' ? 'b' : 'a')] === quote;
      return paired && (quote === XRS_TOKEN || quote === USDC_TOKEN) && amountOf(rt) > 0n && amountOf(rq) > 0n
        ? {pool: pool.id, quote, rt: String(rt), rq: String(rq)} : null;
    }
    return answer && !answer.pool && answer.complete === true && ['no-pool', 'too-small', 'closed'].includes(answer.none) ? {cleared: true} : null;
  }
  /** True when a pool's other side is wXRS or xUSDC: a pool that may price the token. */
  const quotes = (pool, tokenId) => [XRS_TOKEN, USDC_TOKEN].includes(pool.token_a === tokenId ? pool.token_b : pool.token_a);

  /**
   * "Tokens counted up to block N.": the block an archive count of tokens holds every token up to, as a quiet line of
   * its own under the count (never run on after it: the count has no full stop); null without one.
   */
  const countedUpTo = (countedTo, key) => countedTo === null ? null
    : quiet(`Tokens counted up to block ${count(countedTo)}.`, {key, className: 'market-counted'});

  /**
   * "Other tokens with this symbol: 2", linked to the search for it (or "more than 1,000"), then the explanation of
   * the token ID beside the link (never inside it: a link holds no button), the block the count was counted up to
   * on a quiet line of its own, and which one is on the Xeris list when one is: from the archive's capped count.
   * Nothing for a hidden token or one with no symbol.
   */
  function sharedSymbolNotes({data, who, id, token, countedTo = null, symbolList = false}) {
    const others = data?.same_symbol_count;
    if (!Number.isSafeInteger(others) || others < 1 || who.hidden || !who.symbol) return [];
    const words = others > 1000 ? `Other tokens with this symbol: more than ${count(1000)}` : `Other tokens with this symbol: ${count(others)}`;
    const folded = fold(clean(token.symbol, SYMBOL_MAX));
    const listedOne = attempt(() => trust.listed(network), []).find(entry => entry.token_id !== id && fold(clean(entry.symbol, SYMBOL_MAX)) === folded);
    // With the archive's launch-day lists, every token with the symbol, oldest first; otherwise the search for it. The
    // list matches on the folded symbol, so a symbol the search text refuses (a dot, a space, an emoji) is sent folded:
    // the readable symbol where it can be, the folded one where it cannot.
    const listed = symbolList ? attempt(() => searchText(who.symbol)) ?? attempt(() => searchText(folded)) : null;
    return [note([link(listed ? '/tokens?symbol=' + enc(listed) : '/tokens?q=' + enc(who.symbol), words, {className: 'market-sentence-link'}), hint('token-id')], 'same'),
      countedUpTo(countedTo, 'same-counted'),
      listedOne ? note(translated('The one on the Xeris list is {id}.', {id: listedLink(listedOne.token_id)}), 'same-listed') : null];
  }

  /**
   * The wallets the summary names: the launch's starter when it says who started the launch, and the wallet holding
   * the right to issue more when it says who holds it. summary() writes its sentences by these same answers.
   */
  function summaryNames({token, who, supply, limit, launch, contract}) {
    const slot = slotOf(token.created_slot);
    const starter = who.mark !== 'network' && Boolean(launch && contract && launch.creator) && slot !== null && slot > 0;
    const reached = supply !== null && limit !== null && supply >= limit && limit > 0n;
    const issuer = !reached && token.mint_policy === 'Standard' && supply !== null && limit !== null && supply < limit;
    return {starter, issuer, wallets: new Set([starter ? launch.creator : null, issuer ? token.mint_authority : null].filter(isAddress))};
  }

  /**
   * "Tokens made by this wallet: 21", linked to that wallet's tokens: the archive's capped count of the tokens whose
   * launch the wallet started or whose right to issue more it holds, with the block it was counted up to on a quiet
   * line of its own under it. Only when
   * exactly one wallet made the token, and the summary above names that wallet: "this wallet" is always one the
   * reader has just been shown.
   */
  function makerLine({data, token, launch, named, countedTo = null}) {
    const made = data?.maker_count;
    const makers = [...new Set([launch?.creator, token.mint_authority].filter(isAddress))];
    if (!Number.isSafeInteger(made) || made < 1 || makers.length !== 1 || !named?.wallets?.has(makers[0])) return null;
    const words = made > 1000 ? `Tokens made by this wallet: more than ${count(1000)}` : `Tokens made by this wallet: ${count(made)}`;
    const line = quiet(link('/tokens?maker=' + makers[0], words, {className: 'market-sentence-link'}), {className: 'market-maker-line'});
    const counted = countedUpTo(countedTo);
    return counted ? h('div', {className: 'market-maker'}, line, counted) : line;
  }

  /**
   * Issues, sends and burns of the token, newest first, 25 a page, from the archive (Mainnet). Left out while the
   * archive cannot answer; while it counts, its own quiet state with how far it has come, asked again after a while.
   * `read` is the page's useArchive() of tokenMoves(id, cursor). A later page the archive refuses (a cut cursor, or one
   * from before a reorganisation) keeps the heading, says so, and links the first page.
   */
  function Movements({id, cursor, read, token, decimals, units, launchDayOn = false, pool = null}) {
    useFocusAfter('market-moves-title', read.status === 'ready', cursor ?? '');
    if (read.status === 'waiting') {
      const progress = countedLine(read.value.notReady);
      return h('section', {className: 'history-state market-moves-state', role: 'status'}, h('h2', null, 'Movements are still being counted'),
        progress ? h('p', null, progress) : null);
    }
    const answer = read.status === 'ready' ? rowsOf(read.value) : null;
    const heading = h('h2', {className: 'market-section-title', id: 'market-moves-title', tabIndex: -1}, term('token-movements', 'Movements'));
    if (!answer) return cursor !== null && read.open && (read.status === 'ready' || read.status === 'absent')
      ? h('section', {className: 'market-section market-moves', 'aria-labelledby': 'market-moves-title'}, heading,
        h('p', {className: 'market-section-lede'}, 'This page of the list could not be read.'),
        h(Pager, {label: 'Movement pages', first: tokenPath(id)}))
      : null;
    const rows = answer.data.filter(row => plain(row) && typeof row.signature === 'string');
    const paging = cursorPaging('moves:' + id, {after: cursor, result: {next: answer.next}, path: tokenPath(id), param: 'moves'});
    const meta = {token_id: id, symbol: token.symbol, name: token.name, decimals};
    return h('section', {className: 'market-section market-moves', 'aria-labelledby': 'market-moves-title'},
      heading,
      // Trades are not moves: with the archive's launch-day routes the pool that prices the token lists its own.
      h('p', {className: 'market-section-lede'}, !launchDayOn
        ? translated('Issues, sends and burns of {token}. Trades inside pools and buys during a launch are not listed here.', {token: chain(units)})
        : pool ? translated('Issues, sends and burns of {token}. Its trades are listed on the page of the pool {pool}.', {token: chain(units), pool: contractLink(pool)})
          : translated('Issues, sends and burns of {token}. Trades in pools and launches are not listed here.', {token: chain(units)})),
      paging.pageNumber !== null && paging.pageNumber > 1 ? hints(h('span', null, `Page ${count(paging.pageNumber)}`)) : null,
      !rows.length ? quiet('None yet') : h('div', {className: 'history-table-wrap market-table-wrap'},
        h('table', {className: 'history-table market-table market-moves-table'},
          h('caption', {className: 'sr-only'}, 'Movements, 25 per page'),
          h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'When'), h('th', {scope: 'col'}, 'What'), h('th', {scope: 'col', className: 'is-numeric'}, 'Amount'),
            h('th', {scope: 'col'}, 'From'), h('th', {scope: 'col'}, 'To'), h('th', {scope: 'col'}, 'Result'))),
          h('tbody', null, ...rows.map(row => h('tr', {key: row.signature + ':' + row.ix},
            h('td', {'data-label': 'When'}, link(`/tx/${row.signature}`, timeMs(row.block_time_ms) !== null
              ? h('time', {dateTime: attempt(() => new Date(row.block_time_ms).toISOString(), undefined)}, attempt(() => formatDateTime(row.block_time_ms), '—'))
              : `Block ${count(row.slot)}`, {className: 'market-sentence-link'})),
            h('td', {'data-label': 'What'}, Object.hasOwn(MOVE_WORDS, row.kind) ? MOVE_WORDS[row.kind] : figure('—')),
            h('td', {'data-label': 'Amount', className: 'is-numeric'}, moveAmount(row.amount_raw, meta)),
            h('td', {'data-label': 'From'}, party(row.from_addr)),
            h('td', {'data-label': 'To'}, party(row.to_addr)),
            h('td', {'data-label': 'Result'}, Object.hasOwn(RESULT_WORDS, row.outcome)
              ? h('span', {className: 'market-outcome is-' + row.outcome}, RESULT_WORDS[row.outcome]) : figure('—'))))))),
      h(Pager, {label: 'Movement pages', ...paging}));
  }
  /** A wallet (linked, with its name tag) or a contract (linked) on one side of a movement; "—" for none. */
  const party = value => isAddress(value) ? h('span', {className: 'market-owner'}, walletLink(value), nameTag(value))
    : isTokenId(value) ? contractLink(value) : figure('—');
  /**
   * A movement shows the same exact units as its transaction receipt. The symbol
   * is isolated and followed by the token ID whenever it might be ambiguous.
   */
  function moveAmount(raw, meta) {
    const made = attempt(() => tokenAmount(raw, meta.token_id, meta, {network, list: trust}));
    if (!made) return figure('—');
    if (made.kind === 'raw') return h('span', {className: 'market-amount', translate: 'no'}, made.text);
    const name = made.symbol ?? made.idText;
    return h('span', {className: 'market-amount', translate: 'no'},
      h('span', {className: 'market-num'}, localText(made.full)), unit(name),
      made.symbol !== null && made.showId ? h('span', {className: 'market-quiet-inline market-pair-id', title: meta.token_id}, ' ' + made.idText) : null);
  }

  /** The plain-words summary, a paragraph of slot templates. */
  function summary({token, who, id, symbol, decimals, supply, limit, launch, contract}) {
    const name = chain(who.hidden ? middleId(id) : symbol || middleId(id), {className: 'market-strong'});
    const slot = slotOf(token.created_slot);
    const said = summaryNames({token, who, supply, limit, launch, contract});
    const parts = [];
    if (who.mark === 'network') parts.push(translated("{token} is one of the Xeris network's own tokens.", {token: name}));
    else if (said.starter)
      parts.push(translated('{token} was made through launch contract {contract}, started by wallet {wallet}, in block {block}.',
        {token: name, contract: contractLink(contract), wallet: walletLink(launch.creator), block: blockLink(slot)}));
    else if (slot !== null && slot > 0) parts.push(translated('{token} was made in block {block}.', {token: name, block: blockLink(slot)}));
    else if (slot === 0) parts.push(translated('{token} was made at the start of the chain.', {token: name}));
    if (supply === 0n) parts.push('None exists yet.');
    else if (supply !== null && limit !== null && decimals !== null)
      parts.push(translated('Total supply now: {amount}, out of a limit of {limit}.', {amount: amount(supply, decimals, symbol), limit: amount(limit, decimals, symbol)}));
    if (supply !== null && limit !== null && supply >= limit && limit > 0n) parts.push('Total supply has reached the limit.');
    else if (said.issuer) {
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
  function facts({token, who, id, units, decimals, ready, money, priced, archived = null, current = true, issuedHere = true, day = null}) {
    const authority = token.mint_authority;
    const slot = slotOf(token.created_slot);
    // From the archive: everything ever issued (its sum of confirmed issues) and when the token was made.
    const data = archived?.data ?? null;
    // The archive adds up issues it saw (never the chain's first block, nor any made inside a contract's call): a sum that
    // with what it saw burned cannot reach the supply now has missed some, so it is not what was ever issued and is not shown.
    // A copy kept from an earlier visit (not `current`) gives no sum: issues since then would be missing from it.
    const summed = current ? amountOf(data?.activity?.mint_sum_raw) : null, burned = amountOf(data?.activity?.burn_sum_raw) ?? 0n, now = amountOf(token.current_supply);
    // With the Activity card, "Lifetime issued" is one of its rows instead.
    const issued = issuedHere && summed !== null && now !== null && summed - burned >= now ? summed : null;
    const countedTo = slotOf(archived?.counted_through_slot) ?? tipOf(archived);
    const made = slot !== null && slot > 0 && slotOf(data?.token?.created_slot) === slot ? timeMs(data?.created_time_ms) : null;
    const policy = typeof token.mint_policy === 'string' ? clean(token.mint_policy, POLICY_MAX) : '';
    const own = id === XRS_TOKEN || id === USDC_TOKEN;
    const worth = own && who.mark === 'network' && decimals !== null ? networkWorth(id, token.current_supply, decimals) : null;
    return [
      fact(term('xeris-list', 'Xeris list'), who.mark ? MARK_TEXT[who.mark] : h('span', {className: 'market-quiet-inline'}, 'Not on the Xeris list'), 'mark'),
      fact(term('total-supply', 'Total supply'), h('span', {className: 'market-stack'}, amount(token.current_supply, decimals, units, {zero: 'None yet'}), worth), 'supply'),
      fact(term('supply-limit', 'Supply limit'), amount(token.max_supply, decimals, units), 'limit'),
      issued !== null && decimals !== null ? fact(term('lifetime-issued', 'Lifetime issued'),
        h('span', {title: countedTo !== null ? `Counted up to block ${count(countedTo)}` : undefined}, amount(String(issued), decimals, units)), 'issued') : null,
      fact(term('decimals', 'Decimals'), decimals === null ? figure('—') : figure(count(decimals)), 'decimals'),
      fact('Created', slot === null ? figure('—') : slot === 0 ? 'At the start of the chain' : made === null ? link(`/block/${slot}`, `Block ${count(slot)}`)
        : h('span', {className: 'market-stack'}, link(`/block/${slot}`, `Block ${count(slot)}`),
          h('time', {className: 'market-quiet-inline', dateTime: attempt(() => new Date(made).toISOString(), undefined)},
            attempt(() => formatDateTime(made), '—'), ' · ', attempt(() => relativeAge(made), '—'))), 'created'),
      fact(term('mint-authority', 'Right to issue more'),
        isAddress(authority) ? h('span', {className: 'market-owner'}, walletLink(authority), nameTag(authority))
          : ready.contract ? contractLink(ready.contract)
            : authority == null || authority === '' ? 'No one' : figure('—'), 'authority'),
      policy && policy !== 'Standard' ? fact('Issuing rule', chain(policy), 'policy') : null,
      fact(term('pool-price', 'Price'), priceBlock({answer: priced, who, id, money, day}), 'price'),
      fact(term('token-id', 'ID'), h('span', {className: 'market-id-row'}, h('code', {className: 'market-id', translate: 'no'}, id), h(CopyButton, {value: id, label: 'Copy token ID'})), 'id'),
    ].filter(Boolean);
  }
  /**
   * Activity: what the archive counted of the token's issues, sends and burns over the chain's whole life (Mainnet,
   * a record with counted_through_slot). Every token has one, wXRS too (its wraps and unwraps are its issues and
   * burns). Trades in pools and launches are not moves, and the card says so first. "Lifetime issued" needs what was
   * issued less what was burned to reach the supply now (else some issues were missed); "Lifetime burned" needs it
   * to be the supply exactly, and is left out at 0 for a token made by a launch. "Last moved" is the newest move
   * that went through. A copy of the record kept from an earlier visit keeps its counts with its own block, and
   * leaves out what would be set against the supply now, and the last move. Null when the record has no count.
   */
  function activityCard({archived, token, decimals, units, launch = null, current = true}) {
    const counted = slotOf(archived?.counted_through_slot);
    if (counted === null) return null;
    // A record whose token never moved has no activity yet: every count is 0.
    const activity = plain(archived?.data?.activity) ? archived.data.activity : {};
    const tally = value => count(Number.isSafeInteger(value) && value >= 0 ? value : 0);
    const supply = amountOf(token.current_supply);
    const mint = current ? amountOf(activity.mint_sum_raw) : null, burn = current ? amountOf(activity.burn_sum_raw) : null;
    const issued = mint !== null && supply !== null && mint - (burn ?? 0n) >= supply ? mint : null;
    const burned = mint !== null && burn !== null && supply !== null && mint - burn === supply && !(burn === 0n && launch) ? burn : null;
    const title = `Counted up to block ${count(counted)}`;
    const moved = current ? slotOf(activity.last_confirmed_slot) : null, signature = activity.last_confirmed_signature;
    const last = moved !== null && moved > 0 && typeof signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature) ? moved : null;
    const lastMs = last !== null ? timeMs(activity.last_confirmed_time_ms) : null;
    const rows = [
      fact(term('receiving-wallets', 'Lifetime receiving wallets'), figure(tally(activity.receivers_confirmed)), 'receivers'),
      fact(term('lifetime-sends', 'Lifetime sends'), figure(tally(activity.sends_confirmed)), 'sends'),
      issued !== null && decimals !== null ? fact(term('lifetime-issued', 'Lifetime issued'), h('span', {title}, amount(String(issued), decimals, units)), 'issued') : null,
      burned !== null && decimals !== null ? fact(term('lifetime-burned', 'Lifetime burned'), h('span', {title}, amount(String(burned), decimals, units)), 'burned') : null,
      last !== null ? fact(term('last-moved', 'Last moved'), lastMs === null ? link(`/tx/${signature}`, `Block ${count(last)}`)
        : h('span', {className: 'market-stack'}, link(`/tx/${signature}`, `Block ${count(last)}`),
          h('time', {className: 'market-quiet-inline', dateTime: attempt(() => new Date(lastMs).toISOString(), undefined)},
            attempt(() => formatDateTime(lastMs), '—'), ' · ', attempt(() => relativeAge(lastMs), '—'))), 'moved') : null,
    ].filter(Boolean);
    return h('section', {className: 'market-card market-activity', 'aria-labelledby': 'market-activity-title'},
      h('h2', {className: 'market-card-title', id: 'market-activity-title'}, 'Activity'),
      h('p', {className: 'market-activity-note'}, 'Trades in pools and launches are not counted.'),
      quiet(`Counted up to block ${count(counted)}.`, {className: 'market-counted'}),
      h('dl', {className: 'market-facts'}, ...rows));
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

  /**
   * Which pool prices the token, and its price: tokenPrice() over the pools with live reserves. `complete` is true
   * only when the archive has the whole list of the token's pools and each one that could price it was read live.
   */
  function priceAnswer({token, who, id, decimals, pools, complete = false, ready, money}) {
    // `mirrored` is a safeguard only: the pools handed here were read from the node, and none of them carries it.
    const candidates = pools.filter(pool => pool.mirrored !== true && !holdsMoreThanExists(pool, id, token.current_supply));
    const ask = stale => attempt(() => tokenPrice(candidates, {tokenId: id, decimals, complete, xrsQuote: ready.xrsQuote ?? attempt(() => money?.xrsQuote?.()),
      xrsPool: ready.xrsPool, network, lookalike: Boolean(who.lookalike), stale}), {none: 'not-found', complete: false});
    let answer = ask(false);
    // Reserves that are a copy kept from an earlier visit still give the pool's own terms, never money.
    if (answer.via && (answer.pool?.stale === true || !ready.xrsQuote && ready.xrsPool?.stale === true)) answer = ask(true);
    return answer;
  }
  /** The price: in the pool's own terms with the pool's size beside it, then in money when it may be shown; or the reason there is none. */
  function priceBlock({answer, who, id, money, day = null}) {
    if (!answer.pool || !answer.price) {
      const reason = Object.hasOwn(NO_PRICE_TEXT, answer.none) ? answer.none : 'not-found';
      return h('span', {className: 'no-price', ...(reason === 'not-found' && answer.complete !== true ? {title: SOME_POOLS_CHECKED} : {})}, NO_PRICE_TEXT[reason]);
    }
    const {n, d, quote, quoteSideRaw} = answer.price, quoteUnit = QUOTE_SYMBOLS[quote];
    const ratio = poolRatioText(n, d);
    const poolId = answer.pool.id;
    const value = answer.via ? attempt(() => money?.fromRatio?.(n, d, {via: answer.via, minSignificant: 2})) : null;
    const line = h('span', {className: 'market-price-line'}, translated('1 {token} = {amount}', {token: chain(who.symbol || who.name || middleId(id)),
      amount: h('span', {translate: 'no', className: 'market-amount'}, ratio === null ? '—' : localText(ratio), unit(quoteUnit))}));
    const rest = [
      h('span', {key: 'held', className: 'market-quiet-inline'}, term('pool-price', `In the pool: ${localText(exactText(quoteSideRaw, QUOTE_DECIMALS[quote]) ?? '—')} ${quoteUnit}`)),
      value ? h(React.Fragment ?? 'span', {key: 'money'}, fiat({via: answer.via, ratio: {n, d}, prefix: 'About ', minSignificant: 2, className: 'market-price-money'})) : null,
      value ? h('span', {key: 'source', className: 'market-quiet-inline market-price-source'}, quote === USDC_TOKEN
        ? translated('Estimated from the pool {pool}.', {pool: contractLink(poolId)})
        : translated('Estimated from the pool {pool} and the XRS / xUSDC pool.', {pool: contractLink(poolId)})) : null,
    ].filter(Boolean);
    // The pool's last 24 hours come right under the price, in the pool's own terms. The pool they describe is always named
    // in the same block: by the money's source line, or else by "From the pool {pool}." after them.
    if (day && PoolDay && day.poolId === poolId) return h('span', {className: 'market-stack market-price'}, line,
      h(PoolDay, {key: 'day:' + poolId, ...day, named: Boolean(value),
        from: h('span', {className: 'market-quiet-inline market-price-source'}, translated('From the pool {pool}.', {pool: contractLink(poolId)}))}, ...rest));
    return h('span', {className: 'market-stack market-price'}, line, ...rest);
  }

  /**
   * The launch: who started it, how far it got, and what its maker wrote, as plain text. On the launch contract's own
   * page (`selfContract`) the line naming the contract is left out, `tokenLine` adds a first line naming the token it
   * made (linked; by its shortened ID when the token could not be read), and `updated` (when the figures are a copy
   * the site kept: the time the node was read for them) adds a quiet "Last updated …" under the lines. Without `who`,
   * the token's own row (`token`, or none) decides what may be shown of it.
   */
  function launchSection({launch, who = null, decimals = null, units = null, token = null}, {selfContract = false, tokenLine = false, updated = null} = {}) {
    const tokenId = launch.tokenId;
    const known = plain(token) && token.token_id === tokenId ? token : null;
    // Whether Xeris hid the token needs only its ID, so it is asked even when the token's row could not be read.
    who ??= identity(known ?? {token_id: tokenId}, {description: launch.description ?? null});
    const shown = known && !who.hidden ? who.symbol || who.name : '';
    units ??= shown || middleId(tokenId ?? '');
    const description = !who.hidden && typeof launch.description === 'string' ? clean(launch.description, DESCRIPTION_MAX) : '';
    const xrs = raw => launch[raw] === null || launch[raw] === undefined ? '—' : localText(exactText(launch[raw], 9) ?? '—');
    const tokenName = tokenId ? link(tokenPath(tokenId), chain(shown || middleId(tokenId)),
      {className: 'market-sentence-link', title: tokenId, 'aria-label': shown ? shown + ' ' + tokenId : tokenId}) : null;
    const lines = [
      tokenLine && tokenName ? h('li', {key: 'token'}, translated('Token: {token}', {token: tokenName})) : null,
      launch.creator ? h('li', {key: 'starter'}, translated('Started by wallet {wallet}', {wallet: h('span', {className: 'market-owner'}, walletLink(launch.creator), nameTag(launch.creator))})) : null,
      selfContract ? null : h('li', {key: 'contract'}, translated('Launch contract: {contract}', {contract: contractLink(launch.contractId)})),
      launch.raised !== null ? h('li', {key: 'raised'}, launch.finished === true ? `Raised: ${xrs('raised')} XRS` : `Raised so far: ${xrs('raised')} XRS`) : null,
      launch.goal !== null ? h('li', {key: 'goal'}, `Goal before it moves to a pool: ${xrs('goal')} XRS`, hint('launch-goal')) : null,
      launch.left !== null && decimals !== null ? h('li', {key: 'left'}, translated('Left for sale: {amount}', {amount: amount(launch.left, decimals, units)})) : null,
      Number.isSafeInteger(launch.trades) ? h('li', {key: 'trades'}, `Trades during the launch: ${count(launch.trades)}`) : null,
      launch.finished === true && launch.poolId ? h('li', {key: 'done'}, translated('The launch has finished. It now trades in the pool {pool}.',
        {pool: contractLink(launch.poolId, {state: {from: 'tokens'}})}))
        : launch.finished === false ? h('li', {key: 'open'}, 'The launch is still open.') : null,
    ].filter(Boolean);
    const age = Number.isSafeInteger(updated) && updated > 0 ? attempt(() => relativeAge(updated, clock()), null) : null;
    return h('section', {className: 'market-card market-launch', 'aria-labelledby': 'market-launch-title'},
      h('h2', {className: 'market-card-title', id: 'market-launch-title'}, term('launchpad', 'Launch')),
      h('ul', {className: 'market-lines'}, ...lines),
      age && age !== '—' ? quiet(`Last updated ${age}`, {className: 'market-updated'}) : null,
      description ? h('div', {className: 'market-wrote'},
        h('h3', {className: 'market-subtitle'}, 'What the maker wrote'),
        h('p', {className: 'market-description', translate: 'no', dir: 'auto'}, description),
        who.describedMarkWords ? note('This token\'s description uses the words of a Xeris mark. It is not on the Xeris list.', 'marks') : null,
        WEB_ADDRESS.test(description) ? note('This token\'s description contains a web address.', 'web') : null) : null);
  }

  /**
   * The one add-up guard: holdersCheck() over the page of holders and the pool reserves read now. A holder list or a
   * token record that is a copy kept from an earlier visit (`stale`) leaves it undecided ('unreadable'): a list from
   * then set against a supply from now, or the other way round, proves neither that it adds up nor that it does not.
   */
  function addUp(token, holders, reserves) {
    if (!holders || holders.stale === true || token?.stale === true) return 'unreadable';
    return holdersCheck(token.current_supply, (holders.rows || []).map(row => row?.balance ?? row?.amount), reserves);
  }

  /**
   * Holders: the count, one page of 25 with each balance and share, all under the add-up guard. Its
   * read (`read`, [state, retry]) is TokenView's, started beside the record's, so moving between
   * holder pages never reads the token again; it has its own Try again when that read fails.
   */
  function Holders({id, after, read, token, decimals, units, supply, launch, reserves, pooledAll = null}) {
    const [state, retry] = read;
    useFocusAfter('market-holders-title', state.status !== 'loading', after);
    const holders = state.status === 'ready' && plain(state.value) ? state.value : null;
    const total = Number.isSafeInteger(holders?.total) ? holders.total : null;
    const rows = (holders?.rows || []).filter(row => plain(row) && isTokenId(row.address));
    const guard = addUp(token, holders, reserves);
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
      ? quiet(inPools.length && pooled === supply && holders.stale !== true && token.stale !== true
        ? translated(inPools.length > 1 ? 'No wallet holds {token} outside its pools.' : 'No wallet holds {token} outside its pool.', {token: chain(units)})
        : 'Tokens sitting in a pool are not counted as held by a wallet.')
      : null;
    else body = h(React.Fragment ?? 'div', null,
      guard === 'too-many' ? note('The network\'s list of holders for this token adds up to more than exists, so the balances are not shown.', 'guard') : null,
      paging?.pageNumber && paging.pageNumber > 1 ? hints(h('span', null, `Page ${count(paging.pageNumber)}`)) : null,
      topTen({holders, after, show, supply, pooled: pooledAll}),
      h('div', {className: 'history-table-wrap market-table-wrap'},
        h('table', {className: 'history-table market-table market-holders'},
          h('caption', {className: 'sr-only'}, 'Holders, 25 per page'),
          h('thead', null, h('tr', null, h('th', {scope: 'col'}, 'Wallet'), h('th', {scope: 'col', className: 'is-numeric'}, 'Balance'),
            show ? h('th', {scope: 'col', className: 'is-numeric'}, 'Share of supply') : null)),
          h('tbody', null, ...rows.map(row => h('tr', {key: row.address},
            h('td', {'data-label': 'Wallet', className: 'market-token-cell'},
              h('span', {className: 'market-owner'}, isAddress(row.address) ? walletLink(row.address) : contractLink(row.address), nameTag(row.address)),
              row.address === authority ? h('span', {className: 'market-quiet'}, 'Holds the right to issue more') : null,
              row.address === starter ? h('span', {className: 'market-quiet'}, 'Started its launch') : null),
            h('td', {'data-label': 'Balance', className: 'is-numeric'}, show ? amount(row.balance ?? row.amount, decimals, units) : figure('—')),
            show ? h('td', {'data-label': 'Share of supply', className: 'is-numeric'}, figure(percentText(shareFraction(row.balance ?? row.amount, supply)))) : null))))),
      paging ? h(Pager, {label: 'Holder pages', ...paging}) : null);
    return h('section', {className: 'market-section market-holders-section', 'aria-labelledby': 'market-holders-title'},
      h('h2', {className: 'market-section-title', id: 'market-holders-title', tabIndex: -1}, 'Holders'),
      total !== null ? h('p', {className: 'market-section-lede'}, term('holders-count', `Wallets holding it: ${count(total)}`)) : null,
      body);
  }

  /**
   * "Largest 10 wallets: 41% of the total supply. In pools: 30%.": only when the whole list of holders is in hand
   * (its length is the count, and no page follows), every pool of the token was read live (`pooled`), and the
   * add-up guard passes. Shown on the first page of holders.
   */
  function topTen({holders, after, show, supply, pooled}) {
    if (!show || after !== null || pooled === null || supply === null || supply === 0n) return null;
    const rows = Array.isArray(holders?.rows) ? holders.rows : [];
    // A holder list kept from an earlier visit is never the whole list now, whatever its length.
    if (holders?.stale === true) return null;
    if (!(holders?.complete === true || rows.length === holders?.total && holders?.next == null)) return null;
    const balances = rows.map(row => amountOf(row?.balance ?? row?.amount)).filter(value => value !== null).sort((a, b) => a > b ? -1 : a < b ? 1 : 0);
    if (balances.length !== rows.length) return null;
    const largest = balances.slice(0, 10).reduce((sum, value) => sum + value, 0n);
    const [top, inPools] = [shareFraction(largest, supply), shareFraction(pooled, supply)];
    if (top === null || inPools === null) return null;
    return quiet(`Largest 10 wallets: ${percentText(top)} of the total supply. In pools: ${percentText(inPools)}.`, {className: 'market-top-ten'});
  }

  // The pool, contract and watchlist use the same decoration rules as the
  // token record. A lone logo would misidentify a pair with an unknown side.
  function coinArt(id) {
    return tokenMark(h, network, id, attempt(() => trust.hidden(network, id), true));
  }
  function pairArt(pool) {
    const a = coinArt(pool.token_a), b = coinArt(pool.token_b);
    if (!a || !b || pool.token_a === pool.token_b) return null;
    return h('span', {className: 'asset-duo', 'aria-hidden': true},
      h('span', null, a), h('span', null, b));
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
  /** The two sides of a pool named in plain text by the pool table's rule, {a, b}, symbols shared between them included. */
  function sideNames(pool, meta) {
    const shared = sharedSymbols([pool.token_a, pool.token_b], meta);
    return {a: sideName(pool.token_a, meta, shared), b: sideName(pool.token_b, meta, shared)};
  }
  /** A price chart's names on a token's page: {base: the token, quote: the pool's other side}. */
  function chartNames(pool, tokenId, meta) {
    const sides = sideNames(pool, meta);
    return pool.token_a === tokenId ? {base: sides.a, quote: sides.b} : {base: sides.b, quote: sides.a};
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
          // The archive's copy of a pool not read live (`mirrored`) is named, never priced or measured: its reserves are old.
          const copy = pool.mirrored === true;
          const ratio = copy || impossible || a.decimals === null || b.decimals === null || !ra || rb === null ? null
            : poolRatioText(rb * 10n ** BigInt(a.decimals), ra * 10n ** BigInt(b.decimals));
          return h('tr', {key: pool.id},
            h('td', {'data-label': 'Pair', className: 'market-token-cell'},
              // The pair it shows is the link's name, so a reader hears the tokens and a voice user can say them.
              link(`/contract/${enc(pool.id)}`, h('span', null, pairArt(pool), pairName(pool, meta, shared)),
                {className: 'market-token-link', state: {from}}),
              h('span', {className: 'market-quiet', translate: 'no', title: pool.id}, middleId(pool.id)),
              pool.is_active === false ? h('span', {className: 'market-quiet'}, 'Inactive') : null),
            h('td', {'data-label': 'Price in the pool', className: 'is-numeric'}, ratio === null ? figure('—')
              : h('span', {className: 'market-amount', translate: 'no'}, '1 ', h('bdi', null, a.symbol), ' = ', h('span', {className: 'market-num'}, localText(ratio)), unit(b.symbol))),
            h('td', {'data-label': 'In the pool', className: 'is-numeric'}, copy ? figure('—') : h('span', {className: 'market-stack'},
              amount(pool.reserve_a, a.decimals, a.symbol), amount(pool.reserve_b, b.decimals, b.symbol))),
            h('td', {'data-label': 'Fee', className: 'is-numeric'}, figure(percentText(feeFraction(pool.fee_bps)))));
        }))));
  }

  return Object.freeze({TokensView, TokenView,
    parts: Object.freeze({exactToken, metaOf, useMeta, useFocusAfter, PoolTable, coinArt, pairArt, pairPart, pairName, pairText, sideName, sideNames, Pager, cursorPaging, useRead, loading, failed, empty, page, quiet, translated, amount, figure, link, term, middleId,
      launchSection, moveAmount, walletLink, contractLink})});
}

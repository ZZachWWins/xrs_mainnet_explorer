// What a shared link to the explorer shows in chat apps, social networks and search
// results. Crawlers do not run the page's scripts, so the title and description of each
// address are written into the page head before it is sent. For nearly every request
// everything comes from the address itself: nothing is read, so the page is never slower.
// Only when a chat app or social network fetches a token or pool link on Mainnet
// (isPreviewAgent) is the node read, once or a few times, through the site's own proxy and
// under one short deadline, so the card can name the token; the read is injected, and on
// any doubt the card says what the address alone says. Plain string work only, with no
// platform imports, so the Netlify Edge Function, the local preview and the tests all run
// exactly this code. All text here is English for every reader.
import {parsePublicJSON} from './network.mjs';
import {isTokenId, justBelow} from './token-ids.mjs';
import {fold} from './token-fold.mjs';
import {chainText, isolated, shortTokenId, tokenAmount, tokenLabel, unitsOf} from './token-amounts.mjs';
import {createVerifiedTokens, hasWebAddress} from './verified-tokens.mjs';

/** The site's public address. build.py reads it from here for the page's default tags. */
export const SITE_ORIGIN = 'https://explorer.xerisweb.com';
export const SITE_NAME = 'Xeris Explorer';
export const DEFAULT_TITLE = 'Xeris Explorer';
export const DEFAULT_DESCRIPTION = 'Look up any wallet, transaction, block or token on the Xeris network, and follow the network as it happens.';
// The names the footer switch uses (src/network.mjs); a test keeps the two equal.
export const NETWORK_NAMES = Object.freeze({mainnet: 'Mainnet Beta', testnet: 'Testnet'});
// The network an address without ?network shows (src/network.mjs); a test keeps the two equal.
export const DEFAULT_NETWORK = 'mainnet';
// The page addresses the Edge Function is declared for in netlify.toml (a test keeps the
// two lists equal). A "*" stands for exactly one identifier.
export const PREVIEW_PATHS = Object.freeze(['/', '/transactions', '/history/blocks', '/balances', '/tokens', '/pools', '/contracts', '/validators',
  '/stats', '/account/*', '/tx/*', '/block/*', '/token/*', '/contract/*', '/validator/*', '/watchlist']);
// Pages bigger than this are passed on untouched; index.html is a few kilobytes.
export const MAX_PAGE_BYTES = 65_536;

const MAX_URL = 2048;
const ID = /^[A-Za-z0-9_-]{1,128}$/, BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** True when id is base58 for exactly `bytes` bytes, by the rule netlify/functions/history.mjs uses. */
function base58Size(id, bytes) {
  if (!BASE58.test(id) || id.length < bytes || id.length > Math.ceil(bytes * 1.366)) return false;
  let value = 0n;
  for (const char of id) value = value * 58n + BigInt(ALPHABET.indexOf(char));
  return id.match(/^1*/)[0].length + (value === 0n ? 0 : Math.ceil(value.toString(16).length / 2)) === bytes;
}
const isAddress = id => base58Size(id, 32), isSignature = id => base58Size(id, 64);
const isSlot = id => /^(0|[1-9][0-9]{0,15})$/.test(id) && Number.isSafeInteger(Number(id));

/** First and last characters around an ellipsis, as the explorer shows long identifiers. */
const shorten = (value, lead, tail) => value.length > lead + tail + 1 ? value.slice(0, lead) + '…' + value.slice(-tail) : value;
// Token and contract ids are names; only a long one is shortened, as the transaction sentences do.
const shortName = id => id.length > 28 ? shorten(id, 10, 8) : id;
const grouped = digits => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// One line per list page: the title word and what the page holds, in plain words.
const LISTS = Object.freeze({
  '/transactions': ['Transactions', on => `The newest transactions on ${on}, with what each one did.`],
  '/history/blocks': ['Blocks', on => `The newest blocks on ${on}, with when each was made and what it holds.`],
  '/balances': ['Wallets', on => `The largest XRS balances on ${on}.`],
  '/tokens': ['Tokens', on => `Tokens created on ${on}, with their supply.`],
  '/pools': ['Pools', on => `Liquidity pools on ${on}, with their reserves and price.`],
  '/contracts': ['Contracts', on => `Contracts on ${on}, with their type and owner.`],
  '/validators': ['Validators', on => `The validators of ${on}, with their stake and the blocks they produced.`],
  '/stats': ['Network', on => `Block times, validators and daily activity on ${on}, as they happen.`],
  '/watchlist': ['Watchlist', () => 'Watch the wallets and tokens you care about. The list stays in your own browser.'],
});
// One line per detail page: the identifier check, how it is shown, and the sentence.
const DETAILS = Object.freeze({
  account: {valid: isAddress, show: id => shorten(id, 8, 5), name: 'Wallet',
    say: (on, network) => network === 'mainnet' ? `Balance, transactions and charts for this wallet on ${on}.` : `Balance and transactions for this wallet on ${on}.`},
  tx: {valid: isSignature, show: id => shorten(id, 8, 8), name: 'Transaction', say: on => `What this transaction did, its outcome and its block on ${on}.`},
  block: {valid: isSlot, show: grouped, name: 'Block', say: (on, network, shown) => `The time, producer and transactions of block ${shown} on ${on}.`},
  token: {valid: id => ID.test(id), show: shortName, name: 'Token', say: on => `Supply, holders and price of this token on ${on}.`},
  contract: {valid: id => ID.test(id), show: shortName, name: 'Contract', say: on => `Type, owner and recorded state of this contract on ${on}.`},
  validator: {valid: isAddress, show: id => shorten(id, 8, 5), name: 'Validator', say: on => `Stake and blocks produced by this validator on ${on}.`},
});

/**
 * The page and network an address names, or null when it is not exactly one of the
 * explorer's pages: a malformed or over-long address, any percent-encoding, a trailing
 * slash, an identifier of the wrong shape or an unknown or repeated network all give null.
 */
function parse(input) {
  let url;
  try {
    const text = input instanceof URL ? input.href : typeof input === 'string' ? input : null;
    // The URL parser would quietly drop tabs and line breaks; an address carrying any is refused instead.
    if (text === null || text.length > MAX_URL || /[\u0000-\u0020\u007f]/.test(text)) return null;
    url = new URL(text);
  } catch { return null; }
  const {pathname} = url;
  if (/[^A-Za-z0-9_\-/]/.test(pathname)) return null;
  const networks = url.searchParams.getAll('network');
  if (networks.length > 1 || (networks.length === 1 && !Object.hasOwn(NETWORK_NAMES, networks[0]))) return null;
  const network = networks[0] ?? DEFAULT_NETWORK;
  if (pathname === '/' || Object.hasOwn(LISTS, pathname)) return {network, pathname, page: pathname};
  const match = /^\/(account|tx|block|token|contract|validator)\/([^/]+)$/.exec(pathname);
  if (!match || !DETAILS[match[1]].valid(match[2])) return null;
  return {network, pathname, page: match[1], id: match[2]};
}

/**
 * The title and description a shared link to this address should show, or null when the
 * address is not one the explorer serves a page for (the page's defaults then stand).
 * Never throws. The strings are plain text; rewriteHead escapes them.
 */
export function previewFor(url) {
  const found = parse(url);
  if (!found) return null;
  const {network, page, id} = found, on = 'Xeris ' + NETWORK_NAMES[network];
  const named = what => `${what}${network === 'testnet' ? ' on Testnet' : ''} · ${SITE_NAME}`;
  if (page === '/') return network === 'mainnet' ? {title: DEFAULT_TITLE, description: DEFAULT_DESCRIPTION}
    : {title: `Testnet · ${SITE_NAME}`, description: 'Look up any wallet, transaction, block or token on Xeris Testnet, the practice network.'};
  if (Object.hasOwn(LISTS, page)) { const [title, say] = LISTS[page]; return {title: named(title), description: say(on)}; }
  const detail = DETAILS[page], shown = detail.show(id);
  return {title: named(`${detail.name} ${shown}`), description: detail.say(on, network, shown)};
}

/** The address a shared link should settle on: the public site, the page and the network if it is not the default. */
export function canonicalUrl(url) {
  const found = parse(url);
  return found ? SITE_ORIGIN + found.pathname + (found.network === DEFAULT_NETWORK ? '' : '?network=' + found.network) : null;
}

/** Text made safe for an HTML attribute or element. Control characters are dropped. */
export function escapeHTML(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/[&<>"']/g, char =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);
}

// The marked lines build.py writes into index.html, each alone on its line. Only these
// lines are ever changed, and only when every one of them is present exactly once.
const MARKED = Object.freeze({
  title: /^<title data-preview="title">[^<>]*<\/title>$/,
  description: /^<meta name="description" content="[^"<>]*" data-preview="description">$/,
  'og:title': /^<meta property="og:title" content="[^"<>]*" data-preview="og:title">$/,
  'og:description': /^<meta property="og:description" content="[^"<>]*" data-preview="og:description">$/,
  'og:url': /^<!--preview:og:url-->$/,
});
const LINES = Object.freeze({
  title: text => `<title data-preview="title">${text}</title>`,
  description: text => `<meta name="description" content="${text}" data-preview="description">`,
  'og:title': text => `<meta property="og:title" content="${text}" data-preview="og:title">`,
  'og:description': text => `<meta property="og:description" content="${text}" data-preview="og:description">`,
  'og:url': text => `<meta property="og:url" content="${text}" data-preview="og:url">`,
});

/**
 * The page with the marked title, description, og:title, og:description and og:url lines
 * written for this address. Anything else (a page without every marker exactly once in its
 * head, a preview that is not two strings, an address that does not validate) returns the
 * page unchanged. Never throws.
 */
export function rewriteHead(html, preview, url) {
  try {
    if (typeof html !== 'string' || typeof preview?.title !== 'string' || typeof preview?.description !== 'string') return html;
    const canonical = canonicalUrl(url), end = html.indexOf('</head>');
    if (!canonical || end < 0) return html;
    const lines = html.slice(0, end).split('\n'), found = {};
    lines.forEach((line, index) => {
      for (const [key, pattern] of Object.entries(MARKED)) if (pattern.test(line)) (found[key] ||= []).push(index);
    });
    if (Object.keys(MARKED).some(key => found[key]?.length !== 1)) return html;
    const values = {title: preview.title, description: preview.description, 'og:title': preview.title, 'og:description': preview.description, 'og:url': canonical};
    for (const [key, [index]] of Object.entries(found)) lines[index] = LINES[key](escapeHTML(values[key]));
    return lines.join('\n') + html.slice(end);
  } catch { return html; }
}

// ---- Cards that name the token, for chat apps and social networks ----

/**
 * The link-preview agents of chat apps and social networks, as lower-case parts of their
 * User-Agent. Only these cause a read. Search engines are left out on purpose: they run the
 * page's scripts and read the title the page sets, and a crawl would mean thousands of reads.
 */
export const PREVIEW_AGENTS = Object.freeze(['facebookexternalhit', 'facebot', 'twitterbot', 'slackbot-linkexpanding', 'discordbot',
  'telegrambot', 'whatsapp', 'linkedinbot', 'skypeuripreview', 'redditbot', 'mastodon', 'cardyb', 'embedly', 'iframely', 'pinterest',
  'vkshare', 'viber', 'snapchat']);
const AGENT_MAX = 512;
/** One deadline, counted from the request, for everything a card reads. */
export const PREVIEW_DEADLINE_MS = 1500;
/** The largest answer a card reads; a pool's record grows with its providers, and past this the card falls back. */
export const PREVIEW_MAX_BYTES = 262_144;
/** Reads in flight at once for the whole Edge isolate; a request that would pass it gets the plain card at once. */
export const PREVIEW_IN_FLIGHT = 3;
/** Finished cards (named, or "no such token") kept per isolate: at most this many, for this long. A failure is never kept. */
export const PREVIEW_MEMO = Object.freeze({entries: 512, ms: 30_000});
/** A card's limits; past them it falls back to the plain card (the length caps below keep every card well inside). */
export const TITLE_MAX = 100, DESCRIPTION_MAX = 300;
const NAME_MAX = 40;
// The read time must name a moment close to now, or no figure is shown.
const OBSERVED_PAST_MS = 600_000, OBSERVED_AHEAD_MS = 60_000;
const ON = 'Xeris ' + NETWORK_NAMES.mainnet;
const NOT_LISTED = 'Not on the Xeris list.';
const MONTHS = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
// The Xeris list without the owner's entries: the network's own tokens only, for a caller that passes no usable list.
const NETWORK_ONLY = createVerifiedTokens(null);
const LIST_PARTS = ['listed', 'hidden', 'markOf', 'networkLookalikeOf', 'markWords', 'idAfterSymbol', 'entryOf'];

const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const goodDecimals = value => Number.isInteger(value) && value >= 0 && value <= 18;
// Chain text longer than this is not used at all.
const textField = (value, max = 256) => typeof value === 'string' && value.length <= max ? value : '';
/**
 * The list to judge by, and whether it is a whole one. Without a usable list (none, or one missing any of its
 * functions) nothing says which tokens the owner hides, so only the network's own tokens are read or named.
 */
const listOf = list => list && LIST_PARTS.every(part => typeof list[part] === 'function') ? {known: list, whole: true} : {known: NETWORK_ONLY, whole: false};
/** True when a token may be read and named by its own symbol: the list is whole, or the token is one of the network's own. */
const nameable = ({known, whole}, network, id) => whole || known.entryOf(network, id) !== null;
// The site's own name in a token's symbol or name would make the card read as the site speaking.
const siteWords = text => { const folded = fold(text); return folded.includes('xerisexplorer') || folded.includes('xerisweb'); };

/** True for the User-Agent of a chat app's or social network's link-preview fetcher (PREVIEW_AGENTS). */
export function isPreviewAgent(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent || userAgent.length > AGENT_MAX) return false;
  const text = userAgent.toLowerCase();
  return PREVIEW_AGENTS.some(agent => text.includes(agent));
}

/** "1 December 2026": the UTC day of a read time in milliseconds, or null when it is not one. */
export function dayOf(observedAt) {
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0) return null;
  const date = new Date(observedAt);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** The read time from the proxy's X-Xeris-Observed-At header, or null when it is missing or unreadable. */
export function observedAtOf(header) {
  if (typeof header !== 'string' || !/^\d{1,16}$/.test(header.trim())) return null;
  const value = Number(header.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** A read time close enough to now to date a figure by, or null. */
const freshObserved = (observedAt, now) => Number.isSafeInteger(observedAt) && observedAt >= now - OBSERVED_PAST_MS &&
  observedAt <= now + OBSERVED_AHEAD_MS ? observedAt : null;

/** The parsed body of a proxy answer: a plain object that does not say it failed. Throws otherwise. */
export function parseAnswer(text) {
  const value = parsePublicJSON(text);
  if (!plainObject(value) || value.success === false) throw new Error('Not a usable answer');
  return value;
}

/** The card, or null when it is over the length limits. */
const fitted = (title, description) => title.length <= TITLE_MAX && description.length <= DESCRIPTION_MAX ? {title, description} : null;
const titled = (what, network) => `${what}${network === 'testnet' ? ' on Testnet' : ''} · ${SITE_NAME}`;

/** "⁨BIG⁩ (⁨Big Launch⁩)", or "⁨BIG⁩" when the name is blank, repeats the symbol, holds a web address or the site's words. */
function symbolAndName(symbol, name) {
  const shownSymbol = chainText(symbol), shownName = chainText(name, NAME_MAX);
  const withName = shownName && fold(shownName) !== fold(shownSymbol) && !hasWebAddress(name) && !siteWords(name);
  return isolated(shownSymbol) + (withName ? ` (${isolated(shownName)})` : '');
}

/**
 * The page a card can be read for: a token or contract page on Mainnet whose token is not
 * hidden by the owner, as {key, network, page, id}; null for every other address.
 */
export function previewTarget(url, {list} = {}) {
  const found = parse(url);
  if (!found || found.network !== 'mainnet' || (found.page !== 'token' && found.page !== 'contract') || !isTokenId(found.id)) return null;
  try {
    const view = listOf(list);
    if (found.page === 'token' && (view.known.hidden(found.network, found.id) || !nameable(view, found.network, found.id))) return null;
  } catch { return null; }
  return {key: `${found.network}|${found.page}|${found.id}`, network: found.network, page: found.page, id: found.id};
}

const tokenPath = id => `/v2/tokens?limit=1&after=${encodeURIComponent(justBelow(id))}`;
/** The node paths a target is read by, spelled exactly as the explorer's own pages spell them, so the CDN copy is shared. */
export function readPaths(found) {
  if (!found || found.network !== 'mainnet' || !isTokenId(found.id)) return null;
  if (found.page === 'token') return {token: tokenPath(found.id)};
  if (found.page === 'contract') return {contract: `/v2/contract/${encodeURIComponent(found.id)}`};
  return null;
}

/**
 * A token on the Xeris list named from its entry, with the page's plain description: the card
 * when nothing is read (Testnet, a failed or cut read). Null for any other address.
 */
export function listedPreview(url, {list} = {}) {
  const found = parse(url), plain = previewFor(url);
  if (!found || !plain || found.page !== 'token') return null;
  try {
    const {known} = listOf(list), entry = known.entryOf(found.network, found.id);
    if (!entry || known.hidden(found.network, found.id)) return null;
    return fitted(titled(`Token ${symbolAndName(entry.symbol, entry.name)}`, found.network), plain.description);
  } catch { return null; }
}

/**
 * The supply sentences a card may end with, longest first: "Total supply on 1 December 2026 (UTC): 1,000 ⁨BIG⁩, out of a
 * limit of 2,000 ⁨BIG⁩." (the limit as its number alone when the symbol needs the token's ID, so the ID is said once),
 * then the same without the limit. Empty when the supply cannot be said.
 */
function supplySentences(row, meta, date, list) {
  const current = unitsOf(row.current_supply);
  if (!date || current === null) return [];
  if (current === '0') return [`Total supply on ${date} (UTC): none yet.`];
  const amount = tokenAmount(current, row.token_id, meta, {network: 'mainnet', list});
  if (amount?.kind !== 'tokens') return [];
  const limitUnits = unitsOf(row.max_supply), start = `Total supply on ${date} (UTC): ${amount.text}`;
  const limit = limitUnits === null ? null : tokenAmount(limitUnits, row.token_id, meta, {network: 'mainnet', list});
  if (limit?.kind !== 'tokens') return [`${start}.`];
  // A symbol that needs the ID already has it after the supply, so the limit is the bare number.
  return [`${start}, out of a limit of ${limit.showId ? limit.number : limit.text}.`, `${start}.`];
}
const sentences = (...parts) => parts.filter(Boolean).join(' ');
/** The card with the longest ending that keeps it within the limits, the last resort being no ending at all. */
function fittedWith(title, opening, endings) {
  for (const ending of [...endings, '']) { const card = fitted(title, sentences(...opening, ending)); if (card) return card; }
  return null;
}

/**
 * The card for a token, from its live Mainnet row (`observedAt`: the read time, or null when it
 * is not known, which leaves out every figure). Null when the row cannot be used, the network is
 * not Mainnet, the token is hidden, or no whole list is given and it is not one of the network's own tokens:
 * the plain card stands. In this order:
 * - on the Xeris list: "Token ⁨S⁩ (⁨N⁩)", and the list's mark when the live row still matches its entry;
 * - a copy of xUSDC or wXRS, of the XRS coin, or a name with the words of a Xeris mark: the plain title, and a
 *   description that says what it is not, with no symbol, name or figure from the token;
 * - a symbol that cannot be shown (blank, a web address, the site's words): the plain title, amounts named by the ID;
 * - every other token: "Token ⁨S⁩ · id", never its name.
 * Every description begins with the site's own words, so chain text can never begin it.
 */
export function tokenPreview(row, {network = 'mainnet', list, observedAt = null} = {}) {
  try {
    if (network !== 'mainnet' || !plainObject(row) || !isTokenId(row.token_id) || !goodDecimals(row.decimals)) return null;
    const view = listOf(list), {known} = view, id = row.token_id, shownId = shortTokenId(id), plain = previewFor(`${SITE_ORIGIN}/token/${id}`);
    if (!plain || known.hidden(network, id) || !nameable(view, network, id)) return null;
    const date = dayOf(observedAt);
    const symbol = textField(row.symbol), name = textField(row.name), description = textField(row.description, 4096);
    const fields = {token_id: id, symbol, name, description, decimals: row.decimals};
    const intro = `Token on ${ON}, ID ${shownId}.`;
    const entry = known.entryOf(network, id);
    if (entry) {
      const mark = known.markOf(row, network);
      // The mark carries no day: the entry was checked on its own day, and a network token was not made on the read day.
      const marked = mark && date ? (mark === 'network' ? 'Made by the Xeris network.' : 'Checked by Xeris.') : '';
      const meta = {token_id: id, symbol: entry.symbol, name: entry.name, decimals: entry.decimals};
      const supply = row.decimals === entry.decimals ? supplySentences(row, meta, date, known) : [];
      return fittedWith(titled(`Token ${symbolAndName(entry.symbol, entry.name)}`, network), [intro, marked], supply);
    }
    const copied = known.networkLookalikeOf(fields, network);
    if (copied?.coin) return fitted(plain.title, `Token on ${ON}. This is not the XRS coin, the Xeris network's own coin. ` +
      `${copied.name} (${copied.symbol}) has the ID ${copied.token_id}.`);
    if (copied) return fitted(plain.title, `Token on ${ON}. This is not ${copied.name} (${copied.symbol}), the Xeris network's own token. ` +
      `The real one has the ID ${copied.token_id}.`);
    if (known.markWords(fields, network) || known.markWords({token_id: id, name: `${symbol} ${name}`}, network))
      return fitted(plain.title, `Token on ${ON}. This token's name uses the words of a Xeris mark. It is not on the Xeris list.`);
    const shownSymbol = chainText(symbol);
    // No symbol that can be shown: the plain title, and amounts named by the ID.
    if (!shownSymbol || hasWebAddress(symbol) || siteWords(symbol))
      return fittedWith(plain.title, [NOT_LISTED, intro], supplySentences(row, {...fields, symbol: ''}, date, known));
    // Every other token: the symbol and the ID, never the name. tokenAmount adds the ID after a symbol that needs it.
    return fittedWith(titled(`Token ${isolated(shownSymbol)} · ${shownId}`, network), [NOT_LISTED, intro], supplySentences(row, fields, date, known));
  } catch { return null; }
}

/**
 * The card for a pool from its live state {pool_id, token_a, token_b, reserve_a, reserve_b, is_active}.
 * `sides` maps a side's ID to {token_id, decimals} from its live row, or to null (its read failed).
 * A side is named by its symbol only when it is on the Xeris list, and by its ID otherwise; its amount
 * follows the same rule. The reserves are left out when a side's decimals or the read time are not
 * known, and for a side off the list when no whole list is given. Null when the state cannot be used.
 */
export function poolPreview(state, sides, {network = 'mainnet', list, observedAt = null} = {}) {
  try {
    if (network !== 'mainnet' || !plainObject(state) || !isTokenId(state.pool_id) || !isTokenId(state.token_a) || !isTokenId(state.token_b)) return null;
    const reserveA = unitsOf(state.reserve_a), reserveB = unitsOf(state.reserve_b);
    if (reserveA === null || reserveB === null) return null;
    const view = listOf(list), {known} = view, date = dayOf(observedAt);
    const entryOf = id => known.hidden(network, id) ? null : known.entryOf(network, id);
    const named = id => { const entry = entryOf(id); return entry ? isolated(chainText(entry.symbol)) : shortTokenId(id); };
    const metaOf = id => {
      const entry = entryOf(id);
      if (entry) return {token_id: id, symbol: entry.symbol, name: entry.name, decimals: entry.decimals};
      const side = sides instanceof Map ? sides.get(id) : null;
      return view.whole && !known.hidden(network, id) && plainObject(side) && side.token_id === id && goodDecimals(side.decimals)
        ? {token_id: id, symbol: '', decimals: side.decimals} : null;
    };
    const amountOf = (units, id) => {
      const meta = metaOf(id), amount = meta ? tokenAmount(units, id, meta, {network, list: known}) : null;
      return amount?.kind === 'tokens' ? amount.text : null;
    };
    const amountA = amountOf(reserveA, state.token_a), amountB = amountOf(reserveB, state.token_b);
    const reserves = date && amountA && amountB ? `In the pool on ${date} (UTC): ${amountA} and ${amountB}.` : '';
    return fitted(titled(`Pool ${named(state.token_a)} / ${named(state.token_b)}`, network),
      sentences(`Pool on ${ON}, ID ${shortTokenId(state.pool_id)}.`, reserves, state.is_active === false ? 'Status: Inactive.' : ''));
  } catch { return null; }
}

/** The promise, or a rejection as soon as the signal aborts, whichever comes first. */
function untilAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('Deadline passed'));
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error('Deadline passed'));
    signal.addEventListener('abort', stop, {once: true});
    Promise.resolve(promise).then(value => { signal.removeEventListener('abort', stop); resolve(value); },
      cause => { signal.removeEventListener('abort', stop); reject(cause); });
  });
}

/** The row a token read answers with for exactly this ID: the row, null when the node has no such token, or a throw. */
function exactRow(value, id) {
  if (!Array.isArray(value?.data)) throw new Error('Not a token list');
  const row = value.data[0];
  if (row === undefined) return null;
  if (!plainObject(row) || typeof row.token_id !== 'string') throw new Error('Not a token row');
  // A first row that is not the ID is "no such token" here; the page's wider second read is not made for a card.
  return row.token_id === id ? row : null;
}

/**
 * The card for an address and whether it may be kept: {preview, keep}. `preview` is null when the
 * plain card should stand; `keep` is true only for a finished answer (a card, "no such token" or "not
 * a pool"), never for a failure. Reads only for previewTarget's pages, with `read(path, {signal})` →
 * {value, observedAt}: at most 3 reads, at most 2 at once. Never rejects; settles once the signal aborts.
 */
export async function namedPreviewResult(url, {list, read, signal, now = Date.now} = {}) {
  const failed = {preview: null, keep: false};
  try {
    const view = listOf(list), {known} = view, target = previewTarget(url, {list}), paths = readPaths(target);
    if (!paths || typeof read !== 'function') return failed;
    const ask = path => untilAbort(read(path, {signal}), signal);
    const when = observedAt => freshObserved(observedAt, now());
    if (paths.token) {
      const answer = await ask(paths.token), row = exactRow(answer?.value, target.id);
      if (!row) return {preview: null, keep: true};
      const preview = tokenPreview(row, {network: target.network, list, observedAt: when(answer.observedAt)});
      return {preview, keep: preview !== null};
    }
    const answer = await ask(paths.contract), contract = answer?.value?.contract || answer?.value?.data;
    if (!plainObject(contract) || (contract.contract_id || contract.id) !== target.id) return failed;
    if (contract.contract_type !== 'Swap') return {preview: null, keep: true};
    const swap = contract.state?.Swap;
    if (!plainObject(swap) || !isTokenId(swap.token_a) || !isTokenId(swap.token_b)) return failed;
    const state = {pool_id: target.id, token_a: swap.token_a, token_b: swap.token_b, reserve_a: swap.reserve_a, reserve_b: swap.reserve_b,
      is_active: typeof contract.is_active === 'boolean' ? contract.is_active : null};
    // Sides off the list are read for their decimals, both at once; a hidden side is never read, and
    // without a whole list no side off it is read at all.
    const offList = !view.whole ? [] : [...new Set([swap.token_a, swap.token_b])].filter(id => !known.hidden(target.network, id) && !known.entryOf(target.network, id));
    let complete = true;
    const sides = new Map(await Promise.all(offList.map(async id => {
      try {
        const row = exactRow((await ask(tokenPath(id)))?.value, id);
        return [id, row && goodDecimals(row.decimals) ? {token_id: id, decimals: row.decimals} : null];
      } catch { complete = false; return [id, null]; }
    })));
    const preview = poolPreview(state, sides, {network: target.network, list, observedAt: when(answer.observedAt)});
    return {preview, keep: preview !== null && complete};
  } catch { return failed; }
}

/** The named card for an address, or null when the plain card should stand. Never rejects. */
export const namedPreview = async (url, options) => (await namedPreviewResult(url, options)).preview;

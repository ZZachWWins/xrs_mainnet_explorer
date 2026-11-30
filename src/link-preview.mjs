// What a shared link to the explorer shows in chat apps, social networks and search
// results. Crawlers do not run the page's scripts, so the title and description of each
// address are written into the page head before it is sent. Everything comes from the
// address itself: nothing here reads the node or the archive, so a preview can never be
// slow, wrong about live data or a way to reach the network. Plain string work only, with
// no platform imports, so the Netlify Edge Function, the local preview and the tests all
// run exactly this code.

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
  '/watchlist': ['Watchlist', () => 'Follow the wallets you care about. The list stays in your own browser.'],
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

// The explorer header: wordmark, exact-identifier search with live guidance, and the
// section links. Search never asks the network anything: it only recognises the shape
// of what was typed and routes to that page of this explorer. Text that is no identifier
// but could be a token's name goes to the Tokens page's name search (/tokens?q=), which
// is where any reading happens, and only once Enter is pressed.
import {NETWORKS} from './network.mjs';
import {shortIdentifier} from './activity.mjs';
import {localCount} from './numbers.mjs';
import {searchText} from './token-ids.mjs';

const PUBLIC_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const HEX64 = /^[0-9a-fA-F]{64}$/, DIGITS = /^\d+$/, PLAIN = /^[A-Za-z0-9]+$/, SHORTENED = /…|\.{2,}/;
const SCOPES = Object.freeze(['block', 'account', 'tx', 'token', 'contract', 'pool']);

// Pages of this explorer whose address names exactly one identifier.
const LINK_ROUTES = Object.freeze([
  [/^\/account\/([^/]+)\/?$/, 'account'], [/^\/history\/address\/([^/]+)\/?$/, 'account'],
  [/^\/tx\/([^/]+)\/?$/, 'tx'], [/^\/history\/transaction\/([^/]+)\/?$/, 'tx'],
  [/^\/block\/([^/]+)\/?$/, 'block'], [/^\/history\/block\/([^/]+)\/?$/, 'block'],
  [/^\/token\/([^/]+)\/?$/, 'token'], [/^\/contract\/([^/]+)\/?$/, 'contract'],
]);

/**
 * Reads a pasted link. null: the text is not a link. {scope, id}: a page of this
 * explorer that names one identifier, which still has to pass every usual check.
 * {code}: a link that cannot be used. Only the identifier is ever taken from a link;
 * the link itself is never navigated to.
 */
function readLink(text, origin) {
  if (!/^https?:\/\//i.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return {code: 'link-foreign'}; }
  if (typeof origin !== 'string' || !origin || origin === 'null' || url.origin !== origin || url.username || url.password) return {code: 'link-foreign'};
  for (const [route, scope] of LINK_ROUTES) {
    const match = route.exec(url.pathname);
    if (!match) continue;
    try { return {scope, id: decodeURIComponent(match[1])}; } catch { break; }
  }
  return {code: 'link-unknown'};
}

/**
 * The one place that decides what a search text is. Returns {ok: true, kind, path, …}
 * or {ok: false, code, …}; the hint shown while typing and the page opened on submit
 * both come from here, so they can never disagree.
 */
function inspect(value, scope = 'auto', {history = false, origin} = {}) {
  let text = typeof value === 'string' ? value.trim() : '';
  const link = readLink(text, origin);
  if (link?.code) return {ok: false, code: link.code};
  if (link) { text = link.id; scope = link.scope; }
  const hash = history === true && HEX64.test(text);
  if (hash) text = text.toLowerCase();
  if (!text) return {ok: false, code: 'empty'};
  if (text.length > 128) return {ok: false, code: 'too-long'};
  const base58 = BASE58.test(text), length = text.length, detected = scope === 'auto';
  // A wallet often shows "7xKX…9rQm": say so instead of blaming the characters.
  const identifierProblem = code => ({ok: false, code: SHORTENED.test(text) ? 'shortened' : code, length});
  if (detected) {
    if (hash || DIGITS.test(text)) scope = 'block';
    else if (base58 && length >= 85 && length <= 88) scope = 'tx';
    else if (base58 && length >= 32 && length <= 44) scope = 'account';
    else if (text.includes('_')) scope = 'token';
    else if (text.includes('-')) scope = 'contract';
    else if (HEX64.test(text)) return {ok: false, code: 'hash-unavailable'};
    else return identifierProblem(!PLAIN.test(text) ? 'characters' : !base58 ? (length < 32 ? 'unclear' : 'lookalike')
      : length < 32 ? 'partial' : length < 85 ? 'between' : 'tx-long');
  }
  if (scope === 'block' && !hash && (!/^\d{1,16}$/.test(text) || BigInt(text) > BigInt(Number.MAX_SAFE_INTEGER))) return {ok: false, code: DIGITS.test(text) ? 'block-range' : HEX64.test(text) ? 'hash-unavailable' : 'block-digits'};
  if (scope === 'account' && (!base58 || length < 32 || length > 44)) return identifierProblem(!base58 ? 'account-characters' : length < 32 ? 'account-short' : 'account-long');
  if (scope === 'tx' && (!base58 || length < 85 || length > 88)) return identifierProblem(!base58 ? 'tx-characters' : length < 85 ? 'tx-short' : 'tx-long');
  if (!SCOPES.includes(scope)) return {ok: false, code: 'unsupported'};
  if (!PUBLIC_ID.test(text)) return {ok: false, code: 'id-characters'};
  const path = scope === 'block' && hash ? `/history/block/${text}` : scope === 'pool' ? `/contract/${encodeURIComponent(text)}`
    : `/${scope}/${encodeURIComponent(scope === 'block' ? String(BigInt(text)) : text)}`;
  return {ok: true, kind: scope === 'block' && hash ? 'hash' : scope, scope, detected, linked: Boolean(link), id: text, path};
}

// Text that is not an identifier and could be a token's name: letters of any script, spaces and a
// leading "$" ("Wrapped XRS", "$PEPE", "ペペ"), plain words that are not base58 ("MVMNT0"), and short
// base58 words ("PEPE"), which are far too short to be the start of a wallet address someone is typing.
// Address typos keep their errors: a base58-length text with 0, O, I or l ('lookalike'), lengths
// between an address and a signature, over-long signatures, and partial text of 20 characters or more.
const NAME_CODES = Object.freeze(['characters', 'unclear', 'id-characters']);
const NAME_PARTIAL = 20;
// Only where the type menu is left on "Any type" or set to "Token": text typed as a contract or pool
// is never sent to the token search.
const NAME_SCOPES = Object.freeze(['auto', 'token']);

/**
 * inspect(), plus the name search: text it cannot open as an identifier but that passes the name-search
 * rule (src/token-ids.mjs searchText) opens /tokens?q=<text>. Returns inspect()'s shape; a name search
 * is {ok: true, kind: 'name', path, q} and, for short partial text, also keeps the partial code.
 */
function route(value, scope = 'auto', options = {}) {
  let result = inspect(value, scope, options);
  if (result.ok || !NAME_SCOPES.includes(scope)) return result;
  // Full-width text, as a Japanese, Chinese or Korean keyboard types it, is read the way the name search
  // reads it (NFKC): "２７２０１" opens block 27201 and a full-width address its wallet, and a full-width
  // address with a typo keeps that typo's error instead of being offered as a name.
  const text = typeof value === 'string' ? value.trim() : '', plain = text.normalize('NFKC');
  if (plain !== text) {
    result = inspect(plain, scope, options);
    if (result.ok) return result;
  }
  const partial = result.code === 'partial' && result.length < NAME_PARTIAL;
  if (!partial && !NAME_CODES.includes(result.code)) return result;
  // The rule refuses ":" and "/", so a pasted link is never searched as a name.
  const q = searchText(typeof value === 'string' ? value : '');
  // At least one letter or digit, as the rule's step 5 says: "_", "-" and spaces alone ("$_", "_ _") are no name.
  if (q === null || !/[\p{L}\p{N}]/u.test(q)) return result;
  return {ok: true, kind: 'name', scope, detected: scope === 'auto', linked: false, q, path: `/tokens?q=${encodeURIComponent(q)}`,
    ...(partial ? {partial: true, length: result.length} : {})};
}

// Every sentence the search box can say. Each is one complete phrase so it can be translated whole.
const READY = Object.freeze({
  detected: Object.freeze({account: 'Looks like a wallet address — press Enter', tx: 'Looks like a transaction signature — press Enter',
    block: 'Block number — press Enter', hash: 'Looks like a block hash — press Enter', token: 'Looks like a token ID — press Enter',
    contract: 'Looks like a contract or pool ID — press Enter'}),
  chosen: Object.freeze({account: 'Wallet address — press Enter', tx: 'Transaction signature — press Enter', block: 'Block number — press Enter',
    hash: 'Block hash — press Enter', token: 'Token ID — press Enter', contract: 'Contract ID — press Enter', pool: 'Pool ID — press Enter'}),
});
const TYPE_TIP = 'Looking for a token, contract or pool? Choose its type first.';
const NAME_READY = 'Press Enter to look for tokens with this name.';
// On a phone the keyboard and the button both offer Search, usually as a
// magnifier. Keep these short so the action fits above the on-screen keyboard.
const TOUCH_READY = Object.freeze({
  account: 'Wallet address — tap Search', tx: 'Transaction signature — tap Search',
  block: 'Block number — tap Search', hash: 'Block hash — tap Search',
  token: 'Token ID — tap Search', contract: 'Contract ID — tap Search', pool: 'Pool ID — tap Search',
  contractOrPool: 'Contract or pool ID — tap Search', name: 'Tap Search to find tokens by name.',
});
const PROBLEMS = Object.freeze({
  empty: ['Enter a wallet address, transaction signature or block number.'],
  'too-long': ['That is too long to be a wallet address, transaction signature or block number.'],
  shortened: ['This looks shortened. Paste the full wallet address or transaction signature.'],
  'link-foreign': ['Only links from this explorer can be opened here.', 'Paste the wallet address, transaction signature or block number instead.'],
  'link-unknown': ['This link does not lead to a wallet, transaction, block, token or contract.'],
  characters: ['Wallet addresses and transaction signatures contain only letters and numbers.'],
  unclear: ['This is not a wallet address, transaction signature or block number.', TYPE_TIP],
  lookalike: ['Wallet addresses and transaction signatures never contain zero, capital O, capital I or lowercase L.', 'Please check for a typing mistake.'],
  partial: ['Wallet addresses are 32–44 characters.', TYPE_TIP],
  between: ['Too long for a wallet address (32–44 characters) and too short for a transaction signature (85–88).'],
  'account-short': ['Wallet addresses are 32–44 characters.'],
  'account-long': ['Too long for a wallet address. They are 32–44 characters.'],
  'account-characters': ['Wallet addresses never contain zero, capital O, capital I, lowercase L or symbols.'],
  'tx-short': ['Transaction signatures are 85–88 characters.'],
  'tx-long': ['Too long for a transaction signature. They are 85–88 characters.'],
  'tx-characters': ['Transaction signatures never contain zero, capital O, capital I, lowercase L or symbols.'],
  'block-digits': ['Block numbers contain digits only.'],
  'block-range': ['That number is too large to be a block number.'],
  'hash-unavailable': ['Blocks cannot be found by their hash on this network.', 'Enter the block number instead.'],
  'id-characters': ['Token, contract and pool IDs contain only letters, numbers, hyphens and underscores.'],
  unsupported: ['This type of search is not supported.'],
});
// How many characters the shortest complete identifier of that kind has.
const NEEDED = Object.freeze({partial: 32, 'account-short': 32, 'tx-short': 85});
const SEARCH_FAILED = 'Search could not open that. Please check it and try again.';
// The sections in the order a new reader looks for them. Blocks is the Mainnet archive of every block.
const BLOCKS = '/history/blocks';
const SECTIONS = Object.freeze([['/', 'Overview'], ['/transactions', 'Transactions'], [BLOCKS, 'Blocks'], ['/balances', 'Wallets'], ['/tokens', 'Tokens'],
  ['/pools', 'Pools'], ['/validators', 'Validators'], ['/contracts', 'Contracts'], ['/stats', 'Network']]);
const TYPES = Object.freeze([['auto', 'Any type'], ['account', 'Wallet'], ['tx', 'Transaction'], ['block', 'Block'], ['token', 'Token'], ['contract', 'Contract'], ['pool', 'Pool']]);
const LABELS = Object.freeze({home: 'Xeris Explorer overview', menu: 'Menu', sections: 'Explorer sections', search: 'Search', searchType: 'Search type', preferences:'Preferences',
  field: 'Search by address, transaction, block number or token name', fieldShort: 'Address or token name',
  fieldKinds: 'Wallet, transaction, block, token', fieldCompact: 'Wallet, Tx, block, token',
  // On the narrowest screens the type menu, while it is left on "Any type", is named by this one short word.
  typeShort: 'Type',
  // Said in the help under the field while it is empty, on a device with a keyboard.
  shortcut: 'Press / to search from any page.'});
// The width at and under which the type menu is named by its short word.
const NARROW_TYPE = 480;
// The search field's hint, from the full sentence down to one word.
const HINTS = Object.freeze([LABELS.field, LABELS.fieldKinds, LABELS.fieldCompact, LABELS.fieldShort, LABELS.search]);
/** Index of the first (longest) hint whose drawn width fits the room; the last one when none does. */
export function fittingHint(widths, room) {
  if (!Array.isArray(widths) || !widths.length || !(room > 0)) return 0;
  const index = widths.findIndex(width => Number.isFinite(width) && width <= room);
  return index === -1 ? widths.length - 1 : index;
}
/** Every English phrase the header can show or speak, for language catalogs to cover. */
export const HEADER_TEXT = Object.freeze([...new Set([...Object.values(LABELS), ...SECTIONS.map(([, label]) => label), ...TYPES.map(([, label]) => label),
  ...Object.values(READY.detected), ...Object.values(READY.chosen), ...Object.values(TOUCH_READY),
  ...Object.values(PROBLEMS).flat(), NAME_READY, SEARCH_FAILED])]);

/**
 * The explorer page for an exact identifier, or a thrown Error whose message is a
 * plain sentence for the reader. The result is always a path of this explorer.
 * `origin` is this explorer's own origin: a pasted link to one of its pages is
 * reduced to the identifier it names and then checked like typed text.
 */
export function searchDestination(value, scope = 'auto', options = {}) {
  const result = route(value, scope, options || {});
  if (result.ok) return result.path;
  const [message, tip = null] = PROBLEMS[result.code];
  throw Object.assign(new Error(message), {code: result.code, tip});
}

/**
 * What the search box would do with this text right now, in plain words, using the
 * same rules as searchDestination. null for empty text. `ready` is true exactly when
 * searchDestination would return a page.
 */
export function searchHint(value, scope = 'auto', options = {}) {
  const result = route(value, scope, options || {});
  const touch = options?.touch === true;
  // Short partial text ("PEPE") is most likely a name: the hint first says what a search does now. It may still be
  // an address being typed, so the address length follows on a quieter line, with the count beside it.
  if (result.kind === 'name') {
    const message = touch ? TOUCH_READY.name : NAME_READY;
    if (result.partial) return Object.freeze({ready: true, kind: 'partial', message, tip: PROBLEMS.partial[0], progress: Object.freeze({length: result.length, needed: NEEDED.partial})});
    return Object.freeze({ready: true, kind: 'name', message, tip: null, progress: null});
  }
  if (result.ok) {
    const message = touch ? TOUCH_READY[result.detected && result.kind === 'contract' ? 'contractOrPool' : result.kind]
      : (result.detected ? READY.detected : READY.chosen)[result.kind];
    return Object.freeze({ready: true, kind: result.kind, message, tip: null, progress: null});
  }
  if (result.code === 'empty') return null;
  const [message, tip = null] = PROBLEMS[result.code], needed = NEEDED[result.code];
  return Object.freeze({ready: false, kind: result.code, message, tip, progress: needed ? Object.freeze({length: result.length, needed}) : null});
}

/**
 * The identifier named by a link to a page of this explorer, as {id, scope, path},
 * or null when the text is not such a link or its identifier is not valid. `scope`
 * is 'auto' when the identifier is recognisable on its own.
 */
export function searchLink(value, options = {}) {
  const {history = false, origin} = options || {};
  const result = inspect(value, 'auto', {history, origin});
  if (!result.ok || !result.linked) return null;
  const alone = inspect(result.id, 'auto', {history});
  return Object.freeze({id: result.id, scope: alone.ok && alone.path === result.path ? 'auto' : result.scope, path: result.path});
}

// The pool the XRS price is read from: the one pool every reader meets, known without asking the node.
const PRICE_POOL = 'xrs-xusdc-mainnet-v1';
/**
 * The header link that stays lit for a page. `blocks` is true where the Blocks link exists (Mainnet).
 * `from` is where a contract page was opened from ('pools' or 'contracts'), when the link said so.
 */
export function activeSection(pathname, {blocks = false, from = null} = {}) {
  if (typeof pathname !== 'string') return null;
  // A pool is a contract with its own list: its page lights Pools when it was opened from there, or is the
  // price pool opened by its address. This is the same rule the page uses for its "Back to Pools" link.
  const contract = /^\/contract\/([^/]+)$/.exec(pathname);
  if (contract && (from === 'pools' || from !== 'contracts' && contract[1] === PRICE_POOL)) return '/pools';
  if (pathname === '/history' || pathname.startsWith('/history/')) {
    if (/^\/history\/transactions?(?:\/|$)/.test(pathname)) return '/transactions';
    if (pathname.startsWith('/history/address/')) return '/balances';
    return BLOCKS;
  }
  if (/^\/block\/[^/]+$/.test(pathname)) return blocks ? BLOCKS : '/';
  if (pathname === '/') return '/';
  for (const [section, detail] of [['/transactions', 'tx'], ['/balances', 'account'], ['/tokens', 'token'], ['/contracts', 'contract']]) {
    if (pathname === section || new RegExp(`^/${detail}/[^/]+$`).test(pathname)) return section;
  }
  // One validator belongs to the validators list, and the watchlist to the wallets list.
  if (/^\/validator\/[^/]+$/.test(pathname)) return '/validators';
  if (pathname === '/watchlist') return '/balances';
  return ['/pools', '/validators', '/stats'].includes(pathname) ? pathname : null;
}

// What each kind of record is called in a heading and in the browser tab.
const RECORD_WORDS = Object.freeze({account: 'Wallet', address: 'Wallet', tx: 'Transaction', transaction: 'Transaction', block: 'Block',
  token: 'Token', contract: 'Contract', validator: 'Validator'});
const LIST_TITLES = Object.freeze({...Object.fromEntries(SECTIONS.filter(([to]) => to !== '/')), '/history': 'Blocks', '/history/transactions': 'Transactions', '/watchlist': 'Watchlist'});
/**
 * What the browser tab calls a page: the section's name ("Transactions") or the record it shows
 * ("Block 186,363", "Wallet 8TfDYQ…gAr8Tj"), so tabs, bookmarks and history entries can be told apart.
 * Null for the overview, which carries the site's own name. `count` writes a block number.
 */
export function pageTitle(pathname, {count = value => String(value)} = {}) {
  if (typeof pathname !== 'string' || !pathname || pathname.length > 400) return null;
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') || '/' : pathname;
  if (path === '/') return null;
  if (Object.hasOwn(LIST_TITLES, path)) return LIST_TITLES[path];
  const record = /^\/(account|tx|block|token|contract|validator)\/([^/]+)$/.exec(path) || /^\/history\/(address|transaction|block)\/([^/]+)$/.exec(path);
  if (!record) return 'Page not found';
  const word = RECORD_WORDS[record[1]];
  let id = record[2];
  try { id = decodeURIComponent(id); } catch { return word; }
  if (!PUBLIC_ID.test(id)) return word;
  if (word === 'Block' && /^\d{1,15}$/.test(id)) return `${word} ${count(Number(id))}`;
  return `${word} ${shortIdentifier(id)}`;
}

const ICONS = Object.freeze({
  search: 'M9 3.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11ZM13.1 13.1l3.4 3.4',
  menu: 'M3.5 6h13M3.5 10h13M3.5 14h13',
  close: 'M5 5l10 10M15 5L5 15',
  chevron: 'M6 8l4 4l4-4',
  ready: 'M10 2.75a7.25 7.25 0 1 0 0 14.5a7.25 7.25 0 0 0 0-14.5ZM6.9 10.2l2.1 2.1l4.1-4.3',
  help: 'M10 2.75a7.25 7.25 0 1 0 0 14.5a7.25 7.25 0 0 0 0-14.5ZM10 9.3v4M10 6.55v.1',
  error: 'M10 2.75a7.25 7.25 0 1 0 0 14.5a7.25 7.25 0 0 0 0-14.5ZM10 6.3v4.4M10 13.35v.1',
});

export function createNavigation(React, Link, useLocation, useNavigate, {network = 'mainnet'} = {}) {
  const h = React.createElement, mainnet = network === 'mainnet';
  const siteTitle = `Xeris ${(NETWORKS[network] || NETWORKS.mainnet).name} Explorer`;
  const links = SECTIONS.filter(([to]) => mainnet || to !== BLOCKS);
  const icon = (name, className) => h('svg', {className, viewBox: '0 0 20 20', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.75,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false'}, h('path', {d: ICONS[name]}));
  // This explorer's own origin, read when needed: a pasted link is only understood when it points here.
  const searchOptions = () => {
    let origin;
    try { origin = globalThis.location?.origin; } catch { origin = undefined; }
    return {history: mainnet, origin};
  };
  // A live pointer query also handles a keyboard in a narrow desktop window.
  let pointer;
  const touchKeyboard = () => {
    try { pointer ??= globalThis.matchMedia?.('(pointer: coarse)'); return pointer?.matches === true; }
    catch { return false; }
  };
  // On a phone the full hint would be cut off mid-word, so the field shows a shorter one there.
  // The narrowest phones have room for one word only.
  const media = {};
  const screenUpTo = width => {
    if (media[width] === undefined) { try { media[width] = globalThis.matchMedia?.(`(max-width: ${width}px)`) || null; } catch { media[width] = null; } }
    return media[width];
  };
  const hintFor = () => screenUpTo(380)?.matches === true ? LABELS.search : screenUpTo(520)?.matches === true ? LABELS.fieldShort : LABELS.field;
  const narrowType = () => screenUpTo(NARROW_TYPE)?.matches === true;
  return function Navigation() {
    const location = useLocation(), navigate = useNavigate();
    const [open, setOpen] = React.useState(false), [query, setQuery] = React.useState(''),
      [scope, setScope] = React.useState('auto'), [error, setError] = React.useState(null);
    const menuButton = React.useRef(null), keyboardNavigation = React.useRef(false), searchInput = React.useRef(null);
    const [fieldHint, setFieldHint] = React.useState(hintFor()), [narrow, setNarrow] = React.useState(narrowType());
    // The hints are also kept, unseen, beside the field. The page translator rewrites them like any
    // other text, so what is measured is the reader's own language, and the field shows the longest one that fits it.
    const hintCopies = React.useRef(null);
    React.useEffect(() => {
      const watched = [screenUpTo(380), screenUpTo(520), screenUpTo(NARROW_TYPE)].filter(query => query?.addEventListener), observers = [];
      const follow = () => {
        setNarrow(narrowType());
        try {
          const input = searchInput.current, copies = [...(hintCopies.current?.children || [])].map(node => node.textContent || '');
          const style = input && typeof input.clientWidth === 'number' && typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(input) : null;
          const pen = style && copies.length === HINTS.length ? globalThis.document?.createElement?.('canvas')?.getContext?.('2d') : null;
          // Search fields reserve space for a native clear control in WebKit and Chromium.
          const room = pen ? input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20 : 0;
          if (pen && room > 0) {
            pen.font = style.font || [style.fontWeight,style.fontSize,style.fontFamily].join(' ');
            setFieldHint(HINTS[fittingHint(copies.map(text => pen.measureText(text).width), room)]);
            return;
          }
        } catch { /* measuring is a refinement: the screen width decides instead */ }
        setFieldHint(hintFor());
      };
      follow();for (const query of watched) query.addEventListener('change', follow);
      const fonts = globalThis.document?.fonts;
      fonts?.addEventListener?.('loadingdone', follow);
      try { if (searchInput.current?.nodeType === 1 && typeof globalThis.ResizeObserver === 'function') { const sized = new globalThis.ResizeObserver(follow); sized.observe(searchInput.current); observers.push(sized); } } catch { /* optional */ }
      try { if (hintCopies.current?.nodeType === 1 && typeof globalThis.MutationObserver === 'function') { const reworded = new globalThis.MutationObserver(follow); reworded.observe(hintCopies.current, {subtree: true, childList: true, characterData: true}); observers.push(reworded); } } catch { /* optional */ }
      return () => {
        fonts?.removeEventListener?.('loadingdone', follow);
        for (const query of watched) query.removeEventListener('change', follow);
        for (const observer of observers) observer.disconnect();
      };
    }, []);
    const section = activeSection(location.pathname, {blocks: mainnet, from: location.state?.from});
    const firstPage = React.useRef(true);
    React.useEffect(() => {
      setOpen(false);setError(null);
      const page = globalThis.document, first = firstPage.current;
      firstPage.current = false;
      // The browser tab names the page. Both parts are written in English; the page's translator rewrites them.
      try { const label = pageTitle(location.pathname, {count: localCount}); if (page) page.title = label ? `${label} · ${siteTitle}` : siteTitle; } catch { /* the tab keeps its title */ }
      // After a page change, focus that was on a control the old page took with it moves to the new content,
      // so the keyboard and a screen reader carry on from there. An ordinary first load takes no focus.
      let lost = false;
      try { const active = page?.activeElement; lost = !first && (!active || active === page.body || active.isConnected === false); } catch { lost = false; }
      if (keyboardNavigation.current || lost) {
        keyboardNavigation.current = false;
        try { page?.getElementById('explorer-content')?.focus({preventScroll:true}); } catch { /* focus is a nicety */ }
      }
    }, [location.pathname]);
    React.useEffect(()=>{
      const target=globalThis.document;
      if(!target?.addEventListener)return;
      const focusSearch=event=>{
        if(event.key!=='/'||event.metaKey||event.ctrlKey||event.altKey||event.target?.matches?.('input, textarea, select, [contenteditable=true]'))return;
        event.preventDefault();searchInput.current?.focus();
      };
      target.addEventListener('keydown',focusSearch);return()=>target.removeEventListener('keydown',focusSearch);
    },[]);
    function markNavigation(event, to) {
      const plain = !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        && event.button === 0 && location.pathname !== to;
      // A page chosen with the keyboard, or from the open phone menu (which closes and takes the pressed
      // link with it, however it was pressed), hands focus to the new page's content.
      keyboardNavigation.current = plain && (event.detail === 0 || open);
    }
    function closeMenu(event) {
      if (event.key !== 'Escape') return;
      if (error) setError(null);
      if (!open) return;
      event.preventDefault();setOpen(false);menuButton.current?.focus();
    }
    // On iOS WebKit a primary press on the magnifier can blur the input
    // before click. That dismisses the keyboard and moves the button under
    // the finger. Keep the field focused until the native form submit.
    function keepSearchFocus(event) {
      const input = searchInput.current;
      if (event.button === 0 && input && input === event.currentTarget.ownerDocument.activeElement) event.preventDefault();
    }
    function submit(event) {
      event.preventDefault();
      let destination;
      try { destination = searchDestination(query, scope, searchOptions()); }
      catch (failure) {
        const known = typeof failure?.code === 'string';
        setError({message: known ? failure.message : SEARCH_FAILED, tip: known ? failure.tip : null});
        if (touchKeyboard()) searchInput.current?.focus?.({preventScroll:true});
        return;
      }
      // A tap can put focus on the submit button instead of the input.
      // Clear either one so the guide will not cover the result's Back link.
      if (touchKeyboard()) (event.currentTarget?.querySelector?.(':focus') || searchInput.current)?.blur?.();
      navigate(destination);setError(null);setQuery('');setOpen(false);
    }
    // A pasted link to a page of this explorer becomes the identifier it names.
    function paste(event) {
      try {
        const field = event.target, text = event.clipboardData?.getData?.('text');
        if (typeof text !== 'string' || !text) return;
        const current = typeof field?.value === 'string' ? field.value : '';
        if (current && !(field.selectionStart === 0 && field.selectionEnd === current.length)) return;
        const found = searchLink(text, searchOptions());
        if (!found) return;
        event.preventDefault();
        setQuery(found.id);setScope(found.scope);setError(null);
      } catch { /* the browser pastes the text as usual */ }
    }
    // Guidance is optional: if it cannot be worked out the field still searches.
    const touch = touchKeyboard();
    let hint = null;
    try { hint = error ? null : searchHint(query, scope, {...searchOptions(), touch}); } catch { hint = null; }
    // Whatever Enter would open reads as ready, short partial text that Enter looks up as a name included; its
    // count still shows what an address needs.
    const state = error ? 'error' : !hint ? 'idle' : hint.ready ? 'ready' : 'help';
    // The count measures an address. When the first line is the name search ("PEPE"), the address length is the
    // quieter second line, so the count ends that line; elsewhere it stands beside the whole hint.
    const count = hint?.progress ? h('span',{className:'explorer-search-count',translate:'no','aria-hidden':'true'},`${hint.progress.length} / ${hint.progress.needed}`) : null;
    const countOnTip = Boolean(count && hint.ready && hint.tip);
    // On focus, show the keyboard shortcut or the full guide to supported identifiers on touch screens.
    const tip = state === 'idle' && !query.trim();
    return h('header', {className:'explorer-header',onKeyDown:closeMenu,
      onBlur:event=>{if(open&&event.relatedTarget&&!event.currentTarget.contains(event.relatedTarget))setOpen(false);}},
      h('div', {className:'explorer-header-main'},
        h(Link, {to:'/',className:'explorer-wordmark','aria-label':LABELS.home,onClick:event=>markNavigation(event,'/')},
          h('img',{src:'/logos/logodark.png',alt:'',width:32,height:32}),
          h('span',{translate:'no'},'XERIS ',h('span',null,'Explorer'))),
        h('button',{className:'explorer-menu',type:'button',ref:menuButton,'aria-controls':'explorer-navigation','aria-expanded':open,
          onClick:()=>setOpen(!open)},icon(open?'close':'menu','explorer-menu-icon'),h('span',null,LABELS.menu)),
        h('div',{className:'explorer-search-field'},
          h('form',{className:'explorer-search',onSubmit:submit,role:'search'},
            icon('search','explorer-search-icon'),
            h('input',{ref:searchInput,type:'search','aria-label':LABELS.field,'aria-keyshortcuts':'/',placeholder:fieldHint,value:query,maxLength:512,
              onFocus:()=>setOpen(false),
              onChange:event=>{setQuery(event.target.value);setError(null);setOpen(false);},onPaste:paste,'aria-invalid':Boolean(error),
              'aria-describedby':error?'explorer-search-error':hint?'explorer-search-hint':undefined,
              autoComplete:'off',autoCapitalize:'none',autoCorrect:'off',spellCheck:false,enterKeyHint:'search'}),
            h('span',{className:'explorer-search-hints',ref:hintCopies,hidden:true,'aria-hidden':'true'},...HINTS.map(text=>h('span',{key:text},text))),
            // On the narrowest screens the closed field shows one short word over the menu; the open menu and a
            // screen reader still read every choice in full, "Any type" included.
            h('span',{className:`explorer-search-type${scope==='auto'?'':' is-chosen'}${scope==='auto'&&narrow?' is-short':''}`},
              scope==='auto'&&narrow&&h('span',{className:'explorer-search-type-short','aria-hidden':'true'},LABELS.typeShort),
              h('select',{'aria-label':LABELS.searchType,value:scope,onChange:event=>{setScope(event.target.value);setError(null);}},
                ...TYPES.map(([value,label])=>h('option',{key:value,value},label))),
              icon('chevron','explorer-search-type-icon')),
            h('button',{type:'submit','aria-label':LABELS.search,onMouseDown:keepSearchFocus},icon('search','explorer-search-submit-icon'),h('span',null,LABELS.search))),
          h('div',{className:`explorer-search-assist is-${tip?'tip':state}`},
            state!=='idle'&&icon(state,'explorer-search-assist-icon'),
            // The polite region is always present so its first words are announced; an error arrives as its own alert.
            h('p',{id:'explorer-search-hint',className:'explorer-search-hint',role:'status','aria-live':'polite'},
              hint&&h('span',null,hint.message),hint?.tip&&h('span',{className:'explorer-search-tip'},hint.tip,countOnTip&&' ',countOnTip&&count)),
            error&&h('p',{id:'explorer-search-error',className:'explorer-search-error',role:'alert'},
              h('span',null,error.message),error.tip&&h('span',{className:'explorer-search-tip'},error.tip)),
            !countOnTip&&count,
            hint?.ready&&!touch&&h('kbd',{className:'explorer-search-enter','aria-hidden':'true'},'↵'),
            tip&&h('p',{className:'explorer-search-shortcut-tip','aria-hidden':'true'},LABELS.shortcut),
            tip&&h('p',{className:'explorer-search-touch-tip','aria-hidden':'true'},LABELS.field)))),
      h('nav',{id:'explorer-navigation',className:`explorer-navigation${open?' is-open':''}`,'aria-label':LABELS.sections},
        ...links.map(([to,label])=>h(Link,{key:to,to,onClick:event=>{markNavigation(event,to);setOpen(false);},
          'aria-current':location.pathname===to?'page':section===to?'location':undefined},label)),
        // The standard footer controls remain a single source for language,
        // appearance and network selection, reachable from the phone menu.
        h('a',{className:'explorer-preferences',href:'#site-footer-preferences',onClick:event=>{
          setOpen(false);
          if(!globalThis.document?.getElementById?.('site-footer-preferences')){
            event.preventDefault();
            globalThis.document?.getElementById?.('site-footer')?.scrollIntoView?.();
          }
        }},LABELS.preferences)));
  };
}

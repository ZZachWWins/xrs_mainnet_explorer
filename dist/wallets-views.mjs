// The wallets list (/balances), the reader's watchlist (/watchlist) and the Watch button on a
// wallet's own page.
//
// Both lists come from one read of the node's balance map (address → raw XRS). The watchlist is
// kept in this browser only (src/watchlist.mjs): nothing about it is sent anywhere, and its
// balances come from that same map, never from one read per wallet.
//
// Every visible text is English and each sentence is one whole text; a sentence with a number in
// it has the number already written the reader's way (numbers.mjs), and a pattern in
// scripts/strings.config.json translates it. Addresses and figures carry translate="no".
import {createPageKit} from './page-kit.mjs';
import {fallbackKit} from './experience.mjs';
import {localCount, localNumber, localText} from './numbers.mjs';
import {shortIdentifier} from './activity.mjs';
import {formatDateTime, formatUTC, isoTime} from './chain-time.mjs';
import {createWatchlist, createTokenWatchlist, supplyChange, isWalletAddress, WATCH_LIMIT} from './watchlist.mjs';
import {tokenAmount, tokenLabel, wholeTokens, shortTokenId} from './token-amounts.mjs';
import {entryOf} from './verified-tokens.mjs';

export {isWalletAddress};
/** Rows on one page of either list, as on Transactions. */
export const PAGE_SIZE = 25;
/** Decimal places a list shows at most; the full figure is in the cell's title. */
export const SHOWN_DECIMALS = 4;
// The system program's own address is part of the chain itself, not a wallet anyone holds.
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const XRS_DECIMALS = 9;
const EMPTY = Symbol('empty watchlist');
const RAW = /^(?:0|[1-9]\d{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const attempt = (run, fallback = null) => { try { return run() ?? fallback; } catch { return fallback; } };

/** Exact raw units as digits, or null: a safe integer or a digit string up to u64. */
export function rawDigits(value) {
  const text = typeof value === 'bigint' ? value.toString() : typeof value === 'number' ? (Number.isSafeInteger(value) && value >= 0 ? String(value) : null)
    : typeof value === 'string' ? value : null;
  return text !== null && RAW.test(text) && BigInt(text) <= U64_MAX ? text : null;
}

/**
 * The wallets in a balance map, ready to list: real addresses only (the system program's own
 * address is left out), each with its exact raw balance as digits.
 */
export function walletRows(balances) {
  if (!balances || typeof balances !== 'object' || Array.isArray(balances)) return [];
  const rows = [];
  for (const [address, value] of Object.entries(balances)) {
    const raw = rawDigits(value);
    if (address === SYSTEM_PROGRAM || raw === null || !isWalletAddress(address)) continue;
    rows.push({address, raw});
  }
  return rows;
}

/**
 * Rows in one order. `key`: 'balance', 'age' (first recorded; wallets with no known time last)
 * or 'added' (the watchlist's own order, kept as given). Ties fall back to the address, so the
 * order never changes between two reads of the same figures.
 */
export function sortRows(rows, {key = 'balance', direction = 'desc', ages = new Map()} = {}) {
  const sign = direction === 'asc' ? 1 : -1, byAddress = (a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
  if (key === 'added') return rows.slice();
  return rows.slice().sort((a, b) => {
    if (key === 'age') {
      const x = ages.get(a.address)?.first_seen_slot, y = ages.get(b.address)?.first_seen_slot;
      if (x == null || y == null) return x == null && y == null ? byAddress(a, b) : x == null ? 1 : -1;
      return (x < y ? -1 : x > y ? 1 : 0) * sign || byAddress(a, b);
    }
    const x = a.raw === null ? -1n : BigInt(a.raw), y = b.raw === null ? -1n : BigInt(b.raw);
    return (x < y ? -1 : x > y ? 1 : 0) * sign || byAddress(a, b);
  });
}

/**
 * A raw XRS balance cut to at most SHOWN_DECIMALS places, never rounded up, in the reader's
 * writing: {whole: "164,524,476", fraction: ".5578", full: "164,524,476.557855331 XRS"}. The
 * fraction holds its separator, so a list can line the separators up. An amount too small to show
 * in four places is written "<0.0001". Null when the raw amount is not exact digits.
 */
export function balanceParts(value, decimals = SHOWN_DECIMALS) {
  const raw = rawDigits(value);
  if (raw === null) return null;
  const amount = BigInt(raw), base = 10n ** BigInt(XRS_DECIMALS);
  const whole = amount / base, rest = amount % base;
  const exact = rest ? String(rest).padStart(XRS_DECIMALS, '0').replace(/0+$/, '') : '';
  const grouped = whole.toLocaleString('en-US'), full = localText(`${grouped}${exact ? '.' + exact : ''} XRS`);
  if (whole === 0n && rest > 0n && exact.slice(0, decimals).replace(/0/g, '') === '') {
    const tiny = localNumber('0.' + '0'.repeat(decimals - 1) + '1');
    return {whole: '<' + tiny.slice(0, tiny.length - decimals - 1), fraction: tiny.slice(tiny.length - decimals - 1), full};
  }
  const kept = exact.slice(0, decimals).replace(/0+$/, '');
  if (!kept) return {whole: localCount(whole), fraction: '', full};
  const written = localNumber(`${grouped}.${kept}`);
  return {whole: written.slice(0, written.length - kept.length - 1), fraction: written.slice(written.length - kept.length - 1), full};
}

/**
 * Every fixed English string these views can show, for the page translator's catalog. The
 * sentences with a number in them are not here: each is one text a pattern answers
 * ("Showing 1–25 of 31 wallets").
 */
export const WALLETS_TEXT = Object.freeze([
  'Wallets', 'Every wallet on Xeris and the XRS it holds, largest first.', 'The wallets you watch, kept in this browser only and never sent anywhere.',
  'All wallets', 'Watching', 'Wallet lists', 'Wallet', 'First recorded', 'Balance (XRS)', 'Value', 'Stop watching',
  'Wallets, largest balance first', 'Wallets you watch', 'Wallets table', 'Sort wallets', 'Highest balance first', 'Lowest balance first',
  'Oldest recorded first', 'Newest recorded first', 'Newest watched first', 'Loading…', 'Wallets could not be loaded', 'The network could not be reached.',
  'Try again', 'No wallets yet', 'No transactions recorded', 'You are not watching any wallets yet', 'You are not watching any wallets yet.', 'Open a wallet and choose Watch.',
  'This browser is not keeping a watchlist for this site, as happens in some private windows.', 'Not available right now', 'Wallet pages',
  'First', 'Previous', 'Next', 'Last', 'Watch', 'Watch this wallet', 'Your watchlist is full. Stop watching a wallet to add this one.',
  'This browser could not save your watchlist.', 'Copy wallet address', '1 wallet',
]);

/**
 * The fixed English strings of the tokens part of the watchlist and of the Watch button on a
 * token's page. The supply change is the slot template TOKEN_CHANGE_TEMPLATE, whose {amount}
 * is a signed figure in its own translate="no" part.
 */
export const TOKEN_CHANGE_TEMPLATE = 'Total supply changed since your last visit: {amount}';
export const TOKEN_WATCH_TEXT = Object.freeze([
  'Tokens you follow', 'What each token\'s own page showed when you last opened it, kept in this browser only.', 'Tokens you follow, newest first',
  'The wallets and tokens you watch, kept in this browser only and never sent anywhere.',
  'Token', 'Total supply', 'Holders', 'Name hidden by Xeris', 'Stop watching', 'Watch', 'Watching', 'Watch this token',
  'Your list of tokens is full. Stop watching a token to add this one.', 'This browser could not save your watchlist.', 'Not available right now',
  TOKEN_CHANGE_TEMPLATE,
]);

// A slot template's words and places: [{text}|{slot}], from the reader's wording when it keeps every place once, else the English.
const PLACE = /\{([a-z]{1,12})\}/g;
const placesOf = text => [...String(text).matchAll(PLACE)].map(found => found[1]).sort().join(' ');
function templateParts(template, said) {
  const text = typeof said === 'string' && said.trim() && said.length <= 600 && placesOf(said) === placesOf(template) ? said : template;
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

/**
 * A change of the total supply ("+1000000000", "-500" raw units, from supplyChange) as whole tokens
 * with a sign: "+1,000", "−500" (a true minus), rounded down like every amount; null when the
 * decimals are not known. A change too small for the usual places is written in full
 * ("−0.0000005"), never as a sign before "<0.0001".
 */
export function signedTokens(change, decimals) {
  if (typeof change !== 'string' || !/^[+-]\d+$/.test(change)) return null;
  const figure = wholeTokens(change.slice(1), decimals);
  if (!figure) return null;
  return (change[0] === '-' ? '−' : '+') + (figure.shown.startsWith('<') ? figure.full : figure.shown);
}

/**
 * The Watch / Watching toggle on a token's page. `tools`: {storage, network, now, events, tokens}
 * (`tokens` replaces the store in tests). The component takes {token}: what the page read
 * ({token_id, symbol, name, decimals, current_supply, holder_count}). Pressing Watch keeps those
 * figures; while the page is open, the figures it hands over are kept for a token already
 * followed, so the watchlist can say how the total supply changed. Draws nothing where the
 * browser keeps no storage.
 */
export function createTokenWatchButton(React, tools = {}) {
  const h = React.createElement;
  const store = tools.tokens || createTokenWatchlist({storage: tools.storage ?? null, network: tools.network, now: tools.now, events: tools.events ?? null});
  const star = h('svg', {className: 'watch-toggle-icon', viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.75,
    strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false'},
    h('path', {d: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9L12 3.5Z'}));
  return function TokenWatchButton({token}) {
    const [, seen] = React.useState(0), [note, setNote] = React.useState('');
    const id = typeof token?.token_id === 'string' ? token.token_id : null;
    React.useEffect(() => store.subscribe(() => seen(value => value + 1)), []);
    // What the page read now is what the reader has seen of a token they follow.
    React.useEffect(() => { if (id) attempt(() => store.seen(token)); }, [id, token?.current_supply ?? token?.supply, token?.holder_count ?? token?.holders, token?.symbol, token?.decimals]);
    if (!id || !attempt(() => store.available(), false)) return null;
    const watching = attempt(() => store.has(id), false);
    const toggle = () => {
      if (watching) { setNote(attempt(() => store.remove(id), false) ? '' : 'This browser could not save your watchlist.'); return; }
      const result = attempt(() => store.add(token), 'unavailable');
      setNote(result === 'full' ? 'Your list of tokens is full. Stop watching a token to add this one.' : result === 'unavailable' || result === 'invalid' ? 'This browser could not save your watchlist.' : '');
      seen(value => value + 1);
    };
    return h('span', {className: 'watch-toggle-wrap'},
      h('button', {type: 'button', className: 'watch-toggle', 'aria-pressed': watching, onClick: toggle, title: watching ? 'Stop watching' : 'Watch this token'},
        star, h('span', null, watching ? 'Watching' : 'Watch')),
      h('span', {className: 'watch-toggle-note', role: 'status'}, note));
  };
}

/**
 * The Watch / Watching toggle for one wallet's page. `tools`: {storage, network, now, events, watchlist}
 * (`watchlist` replaces the store in tests). Returns a component taking {address}. It draws nothing
 * where the browser keeps no storage, and nothing for a text that is not a wallet address.
 */
export function createWatchButton(React, tools = {}) {
  const h = React.createElement;
  const store = tools.watchlist || createWatchlist({storage: tools.storage ?? null, network: tools.network, now: tools.now, events: tools.events ?? null});
  const star = h('svg', {className: 'watch-toggle-icon', viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.75,
    strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false'},
    h('path', {d: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9L12 3.5Z'}));
  return function WatchButton({address}) {
    const [, seen] = React.useState(0), [note, setNote] = React.useState('');
    React.useEffect(() => store.subscribe(() => seen(value => value + 1)), []);
    if (!isWalletAddress(address) || !attempt(() => store.available(), false)) return null;
    const watching = attempt(() => store.has(address), false);
    const toggle = () => {
      if (watching) { setNote(attempt(() => store.remove(address), false) ? '' : 'This browser could not save your watchlist.'); return; }
      const result = attempt(() => store.add(address), 'unavailable');
      setNote(result === 'full' ? 'Your watchlist is full. Stop watching a wallet to add this one.' : result === 'unavailable' ? 'This browser could not save your watchlist.' : '');
      seen(value => value + 1);
    };
    return h('span', {className: 'watch-toggle-wrap'},
      h('button', {type: 'button', className: 'watch-toggle', 'aria-pressed': watching, onClick: toggle, title: watching ? 'Stop watching' : 'Watch this wallet'},
        star, h('span', null, watching ? 'Watching' : 'Watch')),
      h('span', {className: 'watch-toggle-note', role: 'status'}, note));
  };
}

/**
 * `tools`: {Link, api, kit, network, storage, now, events} from bootstrap, and for tests `watchlist`
 * (a store) and `clipboard`. Returns the page component. Its props: `view` ('wallets' or
 * 'watchlist') and `Fallback` (the compiled wallets list).
 */
export function createWalletsViews(React, tools = {}) {
  const {Link = 'a', api = null, kit = null, network = 'mainnet', storage = null, now = () => Date.now(), events = globalThis.window ?? null,
    clipboard} = tools;
  const h = React.createElement;
  const K = kit || fallbackKit();
  const PK = createPageKit(React, {Link, kit: K, ...(clipboard ? {clipboard} : {})});
  const mainnet = network === 'mainnet';
  const store = tools.watchlist || createWatchlist({storage, network, now, events});
  const tokenStore = tools.tokens || createTokenWatchlist({storage, network, now, events});
  // A dash whose hidden words (and title, when one is given) say why there is no figure.
  const dash = (said = null) => h('span', {className: 'wallets-missing', title: said || undefined}, h('span', {'aria-hidden': 'true'}, '—'),
    h('span', {className: 'sr-only'}, said || 'Not available right now'));
  const spinner = () => h('span', {className: 'loading-circle', 'aria-hidden': 'true'});

  // One read of the balance map, shared by both views; `retry` reads it again.
  function useBalances() {
    const [state, setState] = React.useState({status: 'loading', rows: []}), [retry, setRetry] = React.useState(0);
    React.useEffect(() => {
      let alive = true;
      setState(previous => previous.status === 'ready' ? previous : {status: 'loading', rows: []});
      Promise.resolve().then(() => api.balances()).then(map => { if (alive) setState({status: 'ready', rows: walletRows(map)}); },
        () => { if (alive) setState(previous => previous.status === 'ready' ? previous : {status: 'error', rows: []}); });
      return () => { alive = false; };
    }, [retry]);
    return [state, () => setRetry(value => value + 1)];
  }
  // When each wallet was first recorded, where the Mainnet archive answers. Without it the column is not drawn.
  // A list the archive gave whole and current is kept in `wholeAges`: only then does a wallet missing from it have no recorded transaction.
  const wholeAges = new WeakSet();
  function useAges(wanted) {
    const [ages, setAges] = React.useState(null);
    React.useEffect(() => {
      if (!wanted || !mainnet || typeof api?.accountAges !== 'function') return undefined;
      let alive = true;
      Promise.resolve().then(() => api.accountAges()).then(value => {
        if (!alive || !Array.isArray(value?.data) || !value.data.length) return;
        const found = new Map(value.data.map(row => [row.address, row]));
        // A list marked stale is behind the node's list of wallets, so a missing wallet may only be newer than it.
        if (value.truncated === false && value.stale !== true) wholeAges.add(found);
        setAges(found);
      }, () => { /* the column stays away */ });
      return () => { alive = false; };
    }, [wanted]);
    return ages;
  }
  function useWatched() {
    const [, seen] = React.useState(0);
    React.useEffect(() => store.subscribe(() => seen(value => value + 1)), []);
    return {available: attempt(() => store.available(), false), items: attempt(() => store.list(), [])};
  }

  // The value of a raw balance in the reader's currency, repainted when the price or currency changes.
  function ValueCell({raw}) {
    const money = K.useMoney();
    if (!money || raw === null) return dash();
    return h('span', {className: 'wallets-value'}, h(K.Fiat, {raw, className: 'wallets-fiat', fallback: dash()}));
  }
  function Balance({raw}) {
    const parts = balanceParts(raw);
    if (!parts) return dash();
    return h('span', {className: 'wallets-amount', title: parts.full, translate: 'no'},
      h('span', {className: 'wallets-whole'}, parts.whole), h('span', {className: 'wallets-fraction'}, parts.fraction));
  }
  function FirstRecorded({row, whole = false}) {
    if (!row) return dash(whole ? 'No transactions recorded' : null);
    const at = isoTime(row.first_seen_timestamp_ms);
    if (at) return h('time', {dateTime: at, title: formatUTC(row.first_seen_timestamp_ms)}, formatDateTime(row.first_seen_timestamp_ms));
    return Number.isSafeInteger(row.first_seen_slot) ? h('span', null, `Block ${localCount(row.first_seen_slot)}`) : dash();
  }
  function WalletCell({address}) {
    return h('span', {className: 'wallets-identity'},
      h('span', {className: 'history-identifier-row is-compact'},
        h(Link, {to: '/account/' + address, title: address, translate: 'no', className: 'wallets-link'}, shortIdentifier(address)),
        h(PK.CopyButton, {value: address, label: 'Copy wallet address'})),
      h(K.NameTag, {address}));
  }

  // A heading a reader can sort by: a real button, with the order said by aria-sort and shown by an arrow.
  function SortHeading({name, label, sort, onSort, className = ''}) {
    const active = sort.key === name, order = active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none';
    return h('th', {scope: 'col', className: ('wallets-sortable ' + className).trim(), 'aria-sort': order},
      h('button', {type: 'button', className: 'wallets-sort' + (active ? ' is-active' : ''), onClick: () => onSort(name)},
        h('span', null, label), h('span', {className: 'wallets-sort-mark', 'aria-hidden': 'true'}, active ? (sort.direction === 'asc' ? '↑' : '↓') : '↕')));
  }

  function Table({rows, sort, onSort, ages, watch, onStop, stopRef}) {
    const showAges = Boolean(ages) && !watch;
    return h('div', {className: 'history-table-wrap history-list-wrap wallets-table-wrap', tabIndex: 0, role: 'region', 'aria-label': 'Wallets table'},
      h('table', {className: 'history-table wallets-table' + (watch ? ' is-watch' : '')},
        h('caption', {className: 'sr-only'}, watch ? 'Wallets you watch' : 'Wallets, largest balance first'),
        h('thead', null, h('tr', null,
          h('th', {scope: 'col'}, 'Wallet'),
          showAges ? h(SortHeading, {name: 'age', label: 'First recorded', sort, onSort}) : null,
          h(SortHeading, {name: 'balance', label: 'Balance (XRS)', sort, onSort, className: 'history-number'}),
          mainnet ? h('th', {scope: 'col', className: 'history-number has-hint'}, h(K.Term, {id: 'fiat-value'}, 'Value')) : null,
          watch ? h('th', {scope: 'col', className: 'wallets-action-heading'}, h('span', {className: 'sr-only'}, 'Stop watching')) : null)),
        h('tbody', null, ...rows.map(row => h('tr', {key: row.address},
          h('td', {'data-label': 'Wallet', className: 'wallets-cell-wallet'}, h(WalletCell, {address: row.address})),
          showAges ? h('td', {'data-label': 'First recorded', className: 'wallets-cell-age'}, h(FirstRecorded, {row: ages.get(row.address), whole: wholeAges.has(ages)})) : null,
          h('td', {'data-label': 'Balance (XRS)', className: 'history-number wallets-cell-balance'}, h(Balance, {raw: row.raw})),
          mainnet ? h('td', {'data-label': 'Value', className: 'history-number wallets-cell-value'}, h(ValueCell, {raw: row.raw})) : null,
          watch ? h('td', {className: 'wallets-cell-action'}, h('button', {type: 'button', className: 'wallets-stop', onClick: () => onStop(row.address), ref: stopRef(row.address),
            'aria-label': `Stop watching ${shortIdentifier(row.address)}`}, 'Stop watching')) : null)))));
  }

  // First / Previous / "Page 2 of 5" / Next / Last, as on Transactions.
  function Pager({index, pages, go}) {
    return h('nav', {className: 'history-pagination activity-pagination', 'aria-label': 'Wallet pages'},
      h('div', {className: 'history-pagination-controls'},
        h('button', {type: 'button', disabled: index === 0, onClick: () => go(0)}, 'First'),
        h('button', {type: 'button', disabled: index === 0, onClick: () => go(index - 1)}, 'Previous')),
      h('span', null, `Page ${localCount(index + 1)} of ${localCount(pages)}`),
      h('div', {className: 'history-pagination-controls is-end'},
        h('button', {type: 'button', disabled: index >= pages - 1, onClick: () => go(index + 1)}, 'Next'),
        h('button', {type: 'button', disabled: index >= pages - 1, onClick: () => go(pages - 1)}, 'Last')));
  }

  // On phones the headings are hidden (each row is a card), so the order is chosen here instead.
  function PhoneSort({sort, setSort, ages, watch}) {
    const options = [...(watch ? [['added:desc', 'Newest watched first']] : []), ['balance:desc', 'Highest balance first'], ['balance:asc', 'Lowest balance first'],
      ...(ages && !watch ? [['age:asc', 'Oldest recorded first'], ['age:desc', 'Newest recorded first']] : [])];
    return h('label', {className: 'wallets-phone-sort'}, h('span', null, 'Sort wallets'),
      h('select', {value: sort.key + ':' + sort.direction, onChange: event => {
        const [key, direction] = String(event.target.value).split(':'); setSort({key, direction});
      }}, ...options.map(([value, label]) => h('option', {key: value, value}, label))));
  }

  const SWITCH = [['wallets', '/balances', 'All wallets'], ['watchlist', '/watchlist', 'Watching']];
  function Switch({view}) {
    return h('nav', {className: 'wallets-switch', 'aria-label': 'Wallet lists'},
      ...SWITCH.map(([name, to, label]) => h(Link, {key: name, to, className: 'wallets-switch-choice', ...(view === name ? {'aria-current': 'page'} : {})}, label)));
  }

  // `following`: the reader follows tokens, so the watchlist goes on below; an empty list of wallets is then one quiet line.
  function Body({view, following = false}) {
    const watch = view === 'watchlist';
    const [balances, retry] = useBalances(), watched = useWatched(), ages = useAges(!watch);
    const [sort, setSortState] = React.useState(() => watch ? {key: 'added', direction: 'desc'} : {key: 'balance', direction: 'desc'});
    const [index, setIndex] = React.useState(0);
    // Where focus goes after Stop watching: the Stop watching button of a row still listed, kept by
    // address, or the empty state's heading once none is left. `pending` holds the choice until
    // that element is drawn.
    const stops = React.useRef(new Map()), pending = React.useRef(null);
    const stopRef = address => node => {
      if (!node) { if (stops.current.get(address)) stops.current.delete(address); return; }
      stops.current.set(address, node);
      if (pending.current === address) { pending.current = null; attempt(() => node.focus()); }
    };
    const emptyRef = node => { if (node && pending.current === EMPTY) { pending.current = null; attempt(() => node.focus()); } };
    const setSort = next => { setSortState(next); setIndex(0); };
    // A first click shows the most useful end: largest balances, or the earliest recorded wallets.
    // On the watchlist a third click on Balance goes back to the newest watched first.
    const onSort = key => setSort(sort.key !== key ? {key, direction: key === 'age' ? 'asc' : 'desc'}
      : watch && key === 'balance' && sort.direction === 'asc' ? {key: 'added', direction: 'desc'} : {key, direction: sort.direction === 'asc' ? 'desc' : 'asc'});
    if (watch && !watched.available) return h('section', {className: 'history-state wallets-state', role: 'status'},
      h('p', null, 'This browser is not keeping a watchlist for this site, as happens in some private windows.'));
    if (watch && !watched.items.length && following) return h('p', {className: 'wallets-section-lede wallets-none', tabIndex: -1, ref: emptyRef},
      h('span', null, 'You are not watching any wallets yet.'), ' ', h('span', null, 'Open a wallet and choose Watch.'));
    if (watch && !watched.items.length) return h('section', {className: 'history-state wallets-state'},
      h('h2', {tabIndex: -1, ref: emptyRef}, 'You are not watching any wallets yet'), h('p', null, 'Open a wallet and choose Watch.'));
    if (balances.status === 'loading') return h('div', {className: 'view-loading', role: 'status', 'aria-live': 'polite'}, spinner(), h('span', null, 'Loading…'));
    if (balances.status === 'error') return h('section', {className: 'history-state', role: 'alert'},
      h('h2', null, 'Wallets could not be loaded'), h('p', null, 'The network could not be reached.'),
      h('button', {type: 'button', onClick: retry}, 'Try again'));
    const known = new Map(balances.rows.map(row => [row.address, row.raw]));
    // The map lists only wallets that hold something, so a watched wallet missing from it holds 0 XRS.
    const rows = watch ? watched.items.map(item => ({address: item.address, raw: known.get(item.address) ?? '0'})) : balances.rows;
    if (!rows.length) return h('section', {className: 'history-state wallets-state'}, h('h2', null, 'No wallets yet'));
    const order = sort.key === 'age' && !ages ? {key: 'balance', direction: 'desc'} : sort;
    const sorted = sortRows(rows, {...order, ages: ages || new Map()});
    const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE)), at = Math.min(index, pages - 1);
    const shown = sorted.slice(at * PAGE_SIZE, (at + 1) * PAGE_SIZE);
    const first = at * PAGE_SIZE + 1, last = at * PAGE_SIZE + shown.length;
    const pager = pages > 1 ? h(Pager, {index: at, pages, go: next => setIndex(Math.max(0, Math.min(pages - 1, next)))}) : null;
    const stop = address => {
      const at = sorted.findIndex(row => row.address === address);
      const target = sorted[at + 1]?.address ?? sorted[at - 1]?.address ?? EMPTY;
      if (!attempt(() => store.remove(address), false)) return;
      const node = target === EMPTY ? null : stops.current.get(target);
      if (node) attempt(() => node.focus()); else pending.current = target;
    };
    return h(React.Fragment, null,
      h('div', {className: 'activity-toolbar wallets-toolbar'},
        h('p', {className: 'activity-range', role: 'status'}, pages > 1 ? `Showing ${localCount(first)}–${localCount(last)} of ${localCount(sorted.length)} wallets`
          : sorted.length === 1 ? '1 wallet' : `${localCount(sorted.length)} wallets`),
        h(PhoneSort, {sort: order, setSort, ages, watch})),
      pager,
      h(Table, {rows: shown, sort: order, onSort, ages, watch, onStop: stop, stopRef}),
      pager);
  }

  /* ---- Tokens you follow ---------------------------------------------------------- */

  const say = text => attempt(() => typeof K.t === 'function' ? K.t(text) : text, text);
  // Chain text: its own element, never translated, isolated so its direction cannot move its neighbours.
  const chain = text => h('bdi', {translate: 'no'}, text);
  // This browser's record is never trusted for a token on the Xeris list: the list's own symbol, name and
  // decimals name it and scale its figures, so an edited record cannot dress it up or move its decimal point.
  const listedAs = item => {
    const entry = attempt(() => entryOf(network, item.token_id));
    return entry ? {...item, symbol: entry.symbol, name: entry.name, decimals: entry.decimals} : item;
  };
  function TokenCell({item: kept, labelId}) {
    const item = listedAs(kept);
    const meta = {token_id: item.token_id, symbol: item.symbol, name: item.name, decimals: item.decimals ?? 0};
    const label = attempt(() => tokenLabel(meta, network), {symbol: null, showId: true, hidden: false});
    const idText = shortTokenId(item.token_id);
    return h('span', {className: 'token-follow-name'},
      h(Link, {to: '/token/' + encodeURIComponent(item.token_id), title: item.token_id, id: labelId, className: 'token-follow-link'},
        label.symbol !== null ? chain(label.symbol) : h('code', {translate: 'no'}, idText)),
      label.symbol !== null && label.showId ? h('code', {className: 'token-follow-id', translate: 'no', title: item.token_id}, idText) : null,
      label.hidden ? h('span', {className: 'token-follow-quiet'}, 'Name hidden by Xeris') : null);
  }
  function SupplyCell({item: kept, change}) {
    const item = listedAs(kept);
    const amount = item.supply === null ? null : attempt(() => tokenAmount(item.supply, item.token_id, item.decimals === null ? null : {token_id: item.token_id, symbol: item.symbol, name: item.name, decimals: item.decimals}, {network}));
    if (!amount) return dash();
    const signed = change ? signedTokens(change, item.decimals) : null;
    return h('span', {className: 'token-follow-supply'},
      h('span', {className: 'wallets-amount', translate: 'no', title: amount.kind === 'tokens' && amount.cut ? localText(amount.full) : undefined},
        amount.kind === 'tokens' ? localText(amount.number) : localText(amount.text)),
      signed ? h('span', {className: 'token-follow-change'}, ...templateParts(TOKEN_CHANGE_TEMPLATE, say('Total supply changed since your last visit: {amount}')).map((part, index) =>
        part.text !== undefined ? part.text : h('span', {key: 's' + index, translate: 'no', className: 'token-follow-delta'}, part.slot === 'amount' ? localText(signed) : ''))) : null);
  }
  function TokensFollowed({onEmpty}) {
    const [, seen] = React.useState(0);
    React.useEffect(() => tokenStore.subscribe(() => seen(value => value + 1)), []);
    const items = attempt(() => tokenStore.list(), []);
    // After Stop watching, focus goes to the Stop watching button of a token still listed (kept by ID until it is drawn).
    const stops = React.useRef(new Map()), pending = React.useRef(null);
    const stopRef = id => node => {
      if (!node) { stops.current.delete(id); return; }
      stops.current.set(id, node);
      if (pending.current === id) { pending.current = null; attempt(() => node.focus()); }
    };
    const stop = id => {
      const at = items.findIndex(item => item.token_id === id), target = items[at + 1]?.token_id ?? items[at - 1]?.token_id ?? null;
      if (!attempt(() => tokenStore.remove(id), false)) return;
      const node = target === null ? null : stops.current.get(target);
      if (node) attempt(() => node.focus()); else if (target !== null) pending.current = target; else attempt(() => onEmpty?.());
    };
    // The supply each token had when the reader last looked here, taken once when the list opens: the lines
    // stay while the page is open, and the next visit compares with what is shown now.
    const baseline = React.useRef(null);
    if (baseline.current === null) baseline.current = new Map(items.map(item => [item.token_id, item.shown]));
    React.useEffect(() => { attempt(() => tokenStore.markShown()); }, []);
    if (!items.length) return null;
    const changeOf = item => supplyChange({supply: item.supply, shown: baseline.current.has(item.token_id) ? baseline.current.get(item.token_id) : item.shown});
    return h('section', {className: 'token-follow', 'aria-labelledby': 'token-follow-title'},
      h('h2', {className: 'wallets-section-title', id: 'token-follow-title'}, 'Tokens you follow'),
      h('p', {className: 'wallets-section-lede'}, 'What each token\'s own page showed when you last opened it, kept in this browser only.'),
      h('div', {className: 'history-table-wrap history-list-wrap wallets-table-wrap', tabIndex: 0, role: 'region', 'aria-labelledby': 'token-follow-title'},
        h('table', {className: 'history-table wallets-table token-follow-table'},
          h('caption', {className: 'sr-only'}, 'Tokens you follow, newest first'),
          h('thead', null, h('tr', null,
            h('th', {scope: 'col'}, 'Token'),
            h('th', {scope: 'col', className: 'history-number'}, h(K.Term, {id: 'total-supply'}, 'Total supply')),
            h('th', {scope: 'col', className: 'history-number'}, h(K.Term, {id: 'holders-count'}, 'Holders')),
            h('th', {scope: 'col', className: 'wallets-action-heading'}, h('span', {className: 'sr-only'}, 'Stop watching')))),
          h('tbody', null, ...items.map((item, index) => {
            const labelId = 'token-follow-' + index;
            return h('tr', {key: item.token_id},
              h('td', {'data-label': 'Token', className: 'token-follow-cell-token'}, h(TokenCell, {item, labelId})),
              h('td', {'data-label': 'Total supply', className: 'history-number token-follow-cell-supply'}, h(SupplyCell, {item, change: changeOf(item)})),
              h('td', {'data-label': 'Holders', className: 'history-number token-follow-cell-holders'},
                Number.isSafeInteger(item.holders) ? h('span', {className: 'wallets-amount', translate: 'no'}, localCount(item.holders)) : dash()),
              h('td', {className: 'wallets-cell-action'}, h('button', {type: 'button', className: 'wallets-stop', 'aria-describedby': labelId,
                ref: stopRef(item.token_id), onClick: () => stop(item.token_id)}, 'Stop watching')));
          })))));
  }
  // The watchlist: the wallets, and under them the tokens, once the reader follows any.
  function Watchlist() {
    const [, seen] = React.useState(0);
    React.useEffect(() => tokenStore.subscribe(() => seen(value => value + 1)), []);
    const following = attempt(() => tokenStore.list().length > 0, false), holder = React.useRef(null);
    return h('div', {className: 'wallets-watchlist', tabIndex: -1, ref: holder},
      following ? h('h2', {className: 'wallets-section-title'}, 'Wallets you watch') : null,
      h(Body, {key: 'watchlist', view: 'watchlist', following}),
      h(TokensFollowed, {onEmpty: () => holder.current?.focus?.()}));
  }

  // The page header. On the watchlist it names the tokens too, once the reader follows any.
  function Header({watch}) {
    const [, seen] = React.useState(0);
    React.useEffect(() => watch ? attempt(() => tokenStore.subscribe(() => seen(value => value + 1))) : undefined, [watch]);
    const following = watch && attempt(() => tokenStore.list().length > 0, false);
    return h(PK.PageHeader, {title: 'Wallets', hint: 'wallet',
      lede: !watch ? 'Every wallet on Xeris and the XRS it holds, largest first.'
        : following ? 'The wallets and tokens you watch, kept in this browser only and never sent anywhere.'
          : 'The wallets you watch, kept in this browser only and never sent anywhere.'});
  }

  return function WalletsRoute({view = 'wallets', Fallback = null} = {}) {
    if (view !== 'wallets' && view !== 'watchlist') return Fallback ? h(Fallback) : null;
    if (!api || typeof api.balances !== 'function') return Fallback ? h(Fallback) : null;
    const watch = view === 'watchlist';
    return h('main', {className: 'history-view wallets-view'},
      h(Header, {watch}),
      h(Switch, {view}),
      watch ? h(Watchlist, null) : h(Body, {key: view, view}));
  };
}

export {WATCH_LIMIT};

// The wallets list (/balances), the reader's watchlist (/watchlist) and the Watch button on a
// wallet's own page.
//
// On Mainnet both lists come from the shared list of every wallet (api.accountsSnapshot(), built on
// the server by src/accounts-snapshot.mjs), asked for again while the page is in view and sent only
// when it changed. Until it answers, or when it cannot, the node's balance map stands in: its 100
// largest wallets, said as such. On Testnet both lists come from one read of the node's balance map
// (address → raw XRS), as before. The watchlist is kept in this browser only (src/watchlist.mjs):
// nothing about it is sent anywhere, and its balances come from the same list, never from one read
// per wallet.
//
// Every visible text is English and each sentence is one whole text; a sentence with a number in
// it has the number already written the reader's way (numbers.mjs), and a pattern in
// scripts/strings.config.json translates it. Addresses and figures carry translate="no".
import {createPageKit} from './page-kit.mjs';
import {fallbackKit} from './experience.mjs';
import {localCount, localNumber, localText, numberLocale} from './numbers.mjs';
import {shortIdentifier} from './activity.mjs';
import {formatDateTime, formatUTC, isoTime, relativeAge} from './chain-time.mjs';
import {createWatchlist, createTokenWatchlist, tokenChanges, isWalletAddress, WATCH_LIMIT} from './watchlist.mjs';
import {planRound, checkRound} from './token-watch-check.mjs';
import {unitPrice, ratioText, changeText} from './token-value.mjs';
import {tokenAmount, tokenLabel, wholeTokens, shortTokenId} from './token-amounts.mjs';
import {entryOf} from './verified-tokens.mjs';
import {tokenMark} from './asset-mark.mjs';

export {isWalletAddress};
/** Rows on one page of either list, as on Transactions. */
export const PAGE_SIZE = 25;
/** Decimal places a list shows at most; the full figure is in the cell's title. */
export const SHOWN_DECIMALS = 4;
/** The shared list's row flags (SNAPSHOT_FLAGS in accounts.mjs, which a test holds this copy to). */
export const LIST_FLAGS = Object.freeze({validator: 1, largest: 2, unlisted: 4, rechecking: 8, exposed: 16});
/** How often a page in view asks for the shared list again, at most and at least. */
export const POLL_LIMITS = Object.freeze({min: 10_000, max: 120_000});
/** How often a page showing the shared list is drawn again, so how old it is is judged against the time now. */
export const TICK_MS = 20_000;
// The system program's own address is part of the chain itself, not a wallet anyone holds.
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const XRS_DECIMALS = 9;
const EMPTY = Symbol('empty watchlist');
// Window events after which a page showing the shared list is drawn again at once (with 'visibilitychange' on the document).
const WAKE_EVENTS = Object.freeze(['pageshow', 'focus', 'online']);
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
    // Canonical digit strings compare by length, then digit by digit: no BigInt per comparison, so 40,000 rows sort at once.
    if (a.raw === null || b.raw === null) return a.raw === null && b.raw === null ? byAddress(a, b) : a.raw === null ? 1 : -1;
    const x = a.raw, y = b.raw;
    return (x.length - y.length || (x < y ? -1 : x > y ? 1 : 0)) * sign || byAddress(a, b);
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

/** A list older than this says how old it is. */
export const LIST_AGE_NOTE_MS = 300_000;
/**
 * How old the shared list is, from when the server wrote it (`observedAtMs`, the reader's clock):
 * `text` once it is more than LIST_AGE_NOTE_MS old ("This list was last updated 7 minutes ago."),
 * and `aged` once it is older than the server's limit for a balance (`recheckAfterMs`): every
 * balance in it was then read longer ago than that, so each one counts as re-checking.
 */
export function listAge(observedAtMs, recheckAfterMs, nowMs) {
  const ageMs = Number.isSafeInteger(observedAtMs) && Number.isSafeInteger(nowMs) ? nowMs - observedAtMs : NaN;
  if (!Number.isFinite(ageMs)) return {text: null, aged: false};
  const aged = Number.isSafeInteger(recheckAfterMs) && recheckAfterMs > 0 && ageMs > recheckAfterMs;
  if (ageMs <= LIST_AGE_NOTE_MS) return {text: null, aged};
  const minutes = Math.floor(ageMs / 60_000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  const text = minutes < 120 ? `This list was last updated ${localCount(minutes)} minutes ago.`
    : hours < 48 ? `This list was last updated ${localCount(hours)} hours ago.` : `This list was last updated ${localCount(days)} days ago.`;
  return {text, aged};
}

/**
 * Matching counts as behind once the newest block the server has checked for transactions was made more than this long
 * ago (the server's DEFAULT_LIMITS.matchLagMs). Normally that block is one to three minutes old: the archive runs about
 * one to two minutes behind the node, and the list is written again about every minute.
 */
export const MATCH_LAG_MS = 240_000;
/**
 * Whether the server's matching of new transactions to the wallets they name has fallen behind, judged now on the
 * reader's clock: how long ago the newest block it has checked was made, counted as the list's own age (`observedAtMs`
 * is when the server wrote it) plus how long before writing it that block was made (`meta.checkedThroughMs`, on the
 * server's clock, as `meta.updatedAtMs`). So a list that is not refreshed (a node that cannot be read, a site nobody
 * asked for a while) falls behind as surely as an archive that stops. Past MATCH_LAG_MS it is `behind`: the page says
 * which transactions have not been checked (those after `meta.throughSlot`) and marks every balance read at or before
 * that block, whose changes since then are all unchecked. The server marks the others it read more than MATCH_LAG_MS
 * before it answers; once the list itself is that old every balance in it was, so each one counts as re-checking here
 * too (`aged`). Null for an answer that does not say (an older server).
 */
export function matchState(meta, observedAtMs, nowMs) {
  if (!meta || meta.matchClock !== true || !Number.isSafeInteger(observedAtMs) || !Number.isSafeInteger(nowMs)) return null;
  const listAgeMs = Math.max(0, nowMs - observedAtMs);
  const lagMs = Number.isSafeInteger(meta.checkedThroughMs) && Number.isSafeInteger(meta.updatedAtMs)
    ? listAgeMs + Math.max(0, meta.updatedAtMs - meta.checkedThroughMs) : Infinity;
  const behind = lagMs > MATCH_LAG_MS;
  return {behind, aged: behind && listAgeMs > MATCH_LAG_MS, throughSlot: Number.isSafeInteger(meta.throughSlot) ? meta.throughSlot : null};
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
  // The shared list on Mainnet: what it holds, how current each balance is, and what stands in when it cannot be read.
  'Wallets on Xeris and the XRS each one holds, largest first.',
  'Showing the largest wallets only. The full list is not available right now.',
  'The full list of wallets is being put together. The largest wallets are shown until then.',
  'The full list of wallets is still being put together, so some wallets are missing for now.',
  'Until every balance is read, the order of the list may change.', 'Newer balances are ready.', 'Show them',
  'Reading…', 'Re-checking', 'Not in the archive listing yet', 'Not listed yet', 'About these figures',
  'Each balance is read from the node one wallet at a time, at the block shown with it. A wallet that a transaction names is marked Re-checking until it is read again. Some changes reach a wallet without a transaction that names it, such as block rewards, refunds and payouts from contracts: they show when the wallet is next read, and every balance read more than an hour ago is marked Re-checking.',
  'When new transactions have not been checked for more than four minutes, every balance read up to the last block checked, or more than four minutes ago, is marked Re-checking too.',
  'These are two different counts. The ledger also holds entries that are not wallets, such as order escrows. This list holds every address seen in indexed transactions, including some that have never held XRS.',
]);

/**
 * The fixed English strings of the tokens part of the watchlist and of the Watch button on a
 * token's page. The lines that say what changed ("Since your last visit: +1,000", "Since you
 * started watching it: up 24%", "Your last visit: 3 days ago") are each one text a pattern
 * answers; their figure is written the reader's way before the line is translated.
 */
export const TOKEN_WATCH_TEXT = Object.freeze([
  'Tokens you watch', 'Each time you open this page, a few tokens are checked again, the ones checked longest ago first.',
  'Tokens you watch, newest first', 'The wallets and tokens you watch, kept in this browser only and never sent anywhere.',
  'Token', 'Total supply', 'Holders', 'Price in the pool', 'Checked', 'Checking…', 'Could not be read right now', 'Checking tokens…',
  'The network could not be reached.', 'Check more tokens', 'Try again', 'Name hidden by Xeris', 'Stop watching', 'Watch', 'Watching', 'Watch this token',
  'Your list of tokens is full. Stop watching a token to add this one.', 'This browser could not save your watchlist.', 'Not available right now',
]);
/** The two leads of a change line: since the last visit, or since the token was added after it. */
export const CHANGE_LEADS = Object.freeze({visit: 'Since your last visit', watching: 'Since you started watching it'});
const QUOTE_SYMBOLS = Object.freeze({xrs_native: 'wXRS', xeris_usdc: 'xUSDC'});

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
    // What the page read now is what the reader has seen of a token they follow: its figures, whether they are a kept
    // copy, and the pool that priced it (or that none does), so a price the page reads later is handed over too.
    const price = token?.price;
    React.useEffect(() => { if (id) attempt(() => store.seen(token)); }, [id, token?.current_supply ?? token?.supply, token?.holder_count ?? token?.holders, token?.symbol, token?.decimals,
      token?.stale === true, price?.cleared === true, price?.pool ?? null, price?.rt ?? null, price?.rq ?? null]);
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
    clipboard, document: page = globalThis.document ?? null} = tools;
  // Timers of the shared list's polling, and the ticker that draws a page showing it again every TICK_MS; tests hand in
  // their own. A Node timer never keeps a test run alive.
  const timers = tools.timers || {set: (run, ms) => { const timer = setTimeout(run, ms); timer?.unref?.(); return timer; }, clear: timer => clearTimeout(timer)};
  const ticker = tools.ticker || {set: (run, ms) => { const timer = setInterval(run, ms); timer?.unref?.(); return timer; }, clear: timer => clearInterval(timer)};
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
  const clockNow = () => { try { const value = now(); return Number.isSafeInteger(value) ? value : Date.now(); } catch { return Date.now(); } };

  // Where both lists come from. On Mainnet: the shared list of every wallet, asked for again while the page is in
  // view (its ETag makes an unchanged list a short answer), at the pace the server gives. Until it first answers, or
  // when it cannot, the node's balance map stands in once: on Mainnet its 100 largest wallets, said as such. On
  // Testnet: one read of the node's balance map, as before. `retry` starts again. `onSettled` hears when the first
  // answer is in, whatever it was: the watchlist's token checks wait for it.
  // state.data: {source: 'snapshot', rows, meta, observedAtMs} | {source: 'largest', rows, reason} | null.
  // state.checkedAtMs: when the list was last asked for, answered or not. Every answer, "unchanged" and a failure too,
  // draws the page again (so it can say how old its list is) without replacing `data`, which would read as a newer list.
  // While the server says it asked for a newer list (`refreshAsked`, whatever the client's minute of grace for the site's
  // state), the next ask comes after POLL_LIMITS.min instead of the list's own pace, and twice that after an unchanged
  // answer to such an ask: when a refresh failed, or waits out a backoff, the newer list is shown at the next ask after
  // its writing. A ticker draws the page again every TICK_MS,
  // so its age is judged against the time now while no answer comes in, and a page back in view, shown again from the
  // back-forward cache, focused, back online or back from sleep is drawn again at once and asks at once if a read fell
  // due meanwhile by the wall clock: a machine that sleeps holds its timers back.
  const snapshotOn = mainnet && typeof api?.accountsSnapshot === 'function';
  const visible = () => attempt(() => page?.visibilityState !== 'hidden', true);
  const clampPoll = ms => Math.min(POLL_LIMITS.max, Math.max(POLL_LIMITS.min, Number.isSafeInteger(ms) ? ms : POLL_LIMITS.max));
  function useWallets(onSettled = null) {
    const [state, setState] = React.useState({status: 'loading', data: null}), [retry, setRetry] = React.useState(0), [, setDrawn] = React.useState(0);
    React.useEffect(() => {
      let alive = true, timer = null, etag = null, pace = POLL_LIMITS.max, settled = false, busy = false, overdue = false, fellBack = false, shown = false, quick = false;
      // By the wall clock: when the wait for the next ask began and how long it is, and when the ticker last ran.
      let waitFrom = clockNow(), wait = 0, tickedAt = clockNow(), ticking = null;
      setState(previous => previous.status === 'ready' ? previous : {status: 'loading', data: null});
      const settle = () => { if (!settled) { settled = true; attempt(() => onSettled?.()); } };
      // The node's balance map, never in place of a shared list already shown.
      const largest = reason => Promise.resolve().then(() => api.balances()).then(map => {
        if (alive) setState(previous => previous.data?.source === 'snapshot' ? previous : {status: 'ready', data: {source: 'largest', rows: walletRows(map), reason}});
      }, () => { if (alive) setState(previous => previous.status === 'ready' ? previous : {status: 'error', data: null}); });
      if (!snapshotOn) { largest(mainnet ? 'unavailable' : null).finally(settle); return () => { alive = false; }; }
      const later = ms => {
        if (!alive) return;
        if (timer !== null) timers.clear(timer);
        waitFrom = clockNow(); wait = ms;
        timer = timers.set(() => { timer = null; if (visible()) poll(); else overdue = true; }, ms);
      };
      async function poll() {
        if (busy || !alive) return;
        busy = true; overdue = false;
        try {
          const answer = await api.accountsSnapshot({etag});
          if (!alive) return;
          const checkedAtMs = clockNow();
          if (!answer?.notModified) {
            etag = answer.etag ?? null; shown = true; pace = clampPoll(answer.snapshot.pollAfterMs);
            setState({status: 'ready', checkedAtMs, data: {source: 'snapshot', rows: answer.snapshot.rows.filter(row => row.address !== SYSTEM_PROGRAM), meta: answer.snapshot,
              observedAtMs: answer.observedAtMs}});
          } else setState(previous => previous.data?.source === 'snapshot' ? {...previous, checkedAtMs} : previous);
          // An unchanged list keeps the pace its last copy gave.
          const asked = answer?.refreshAsked === true || answer?.refreshing === true;
          later(!asked ? pace : Math.min(pace, quick && answer.notModified ? 2 * POLL_LIMITS.min : POLL_LIMITS.min));
          quick = asked;
        } catch (cause) {
          if (!alive) return;
          quick = false;
          setState(previous => previous.data?.source === 'snapshot' ? {...previous, checkedAtMs: clockNow()} : previous);
          if (!shown && !fellBack && typeof api.balances === 'function') { fellBack = true; await largest(cause?.code === 'PREPARING' ? 'preparing' : 'unavailable'); }
          else if (!shown && typeof api.balances !== 'function') setState(previous => previous.status === 'ready' ? previous : {status: 'error', data: null});
          // A list still being built is asked for again soon; a site without the list (an older deploy) rarely.
          later(cause?.code === 'PREPARING' ? clampPoll(cause.retryAfterMs || 5000) : cause?.code === 'UNSUPPORTED_ENDPOINT' ? 300_000 : 60_000);
        } finally { busy = false; settle(); }
      }
      // A page out of view asks nothing. A read fell due when its timer fired out of view, or when its wait is over by the
      // wall clock though its timer has not fired (the machine slept with it).
      const late = () => overdue || timer !== null && clockNow() - waitFrom >= wait;
      const redraw = () => setDrawn(value => value + 1);
      const wake = () => { if (!alive) return; redraw(); if (visible() && !busy && late()) poll(); };
      const onVisible = () => { if (visible()) wake(); };
      // A tick far later than TICK_MS means the machine slept, or the page was frozen, in between: a missed interval.
      const onTick = () => {
        if (!alive) return;
        const at = clockNow(), missed = at - tickedAt > 2 * TICK_MS;
        tickedAt = at;
        if (missed) wake(); else redraw();
      };
      attempt(() => page?.addEventListener?.('visibilitychange', onVisible));
      for (const type of WAKE_EVENTS) attempt(() => events?.addEventListener?.(type, wake));
      ticking = attempt(() => ticker.set(onTick, TICK_MS));
      poll();
      return () => {
        alive = false;
        if (timer !== null) timers.clear(timer);
        if (ticking !== null) attempt(() => ticker.clear(ticking));
        attempt(() => page?.removeEventListener?.('visibilitychange', onVisible));
        for (const type of WAKE_EVENTS) attempt(() => events?.removeEventListener?.(type, wake));
      };
    }, [retry]);
    return [state, () => setRetry(value => value + 1)];
  }
  // Per list, worked out once: each wallet's row by address, and when each listed wallet was first recorded.
  const byAddress = new WeakMap(), firstSeen = new WeakMap(), marked = new WeakMap();
  // The same list with balances marked Re-checking: every balance read (`through` null), or every one read at or before
  // block `through` (matching has fallen behind, so its changes since that block are all unchecked). One copy per list
  // and rule, so the work above stays done once; `rechecking` counts the balances it shows as Re-checking.
  const markedList = (data, through = null) => {
    if (!marked.has(data)) marked.set(data, new Map());
    const copies = marked.get(data), key = through ?? 'all';
    if (!copies.has(key)) {
      let rechecking = 0;
      const rows = data.rows.map(row => {
        if (row.raw === null) return row;
        const mark = !(row.flags & LIST_FLAGS.rechecking) && (through === null || row.slot <= through);
        if (mark || row.flags & LIST_FLAGS.rechecking) rechecking++;
        return mark ? Object.freeze({...row, flags: (row.flags | LIST_FLAGS.rechecking) & ~LIST_FLAGS.exposed}) : row;
      });
      copies.set(key, {...data, rows, rechecking});
    }
    return copies.get(key);
  };
  const rowsByAddress = data => { if (!byAddress.has(data)) byAddress.set(data, new Map(data.rows.map(row => [row.address, row]))); return byAddress.get(data); };
  const listAges = data => {
    if (!firstSeen.has(data)) firstSeen.set(data, new Map(data.rows.filter(row => row.firstSeenSlot !== null && !(row.flags & LIST_FLAGS.unlisted))
      .map(row => [row.address, {first_seen_slot: row.firstSeenSlot, first_seen_timestamp_ms: row.firstSeenMs}])));
    return firstSeen.get(data);
  };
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
  // A balance as read. In the shared list: "Reading…" until it is first read, and "Re-checking" under one that may have
  // changed since (its title says at which block it was read). A watched wallet the list does not hold has a dash.
  // The title of a balance read at a known block says that block ("164,524,476.557855331 XRS · read at block 207,100"):
  // that title is translated, so translate="no" sits on the figures themselves.
  function Balance({row}) {
    if (row.raw === null) return row.missing ? dash(row.missing === 'unlisted' ? 'Not listed yet' : null)
      : row.flags !== undefined ? h('span', {className: 'wallets-reading'}, 'Reading…') : dash();
    const parts = balanceParts(row.raw);
    if (!parts) return dash();
    const amount = Number.isSafeInteger(row.slot)
      ? h('span', {className: 'wallets-amount', title: `${parts.full} · read at block ${localCount(row.slot)}`},
        h('span', {className: 'wallets-whole', translate: 'no'}, parts.whole), h('span', {className: 'wallets-fraction', translate: 'no'}, parts.fraction))
      : h('span', {className: 'wallets-amount', title: parts.full, translate: 'no'},
        h('span', {className: 'wallets-whole'}, parts.whole), h('span', {className: 'wallets-fraction'}, parts.fraction));
    if (!(row.flags & LIST_FLAGS.rechecking)) return amount;
    return h(React.Fragment, null, amount,
      h('span', {className: 'wallets-recheck', title: Number.isSafeInteger(row.slot) ? `Read at block ${localCount(row.slot)}` : undefined}, 'Re-checking'));
  }
  function FirstRecorded({row, whole = false, unlisted = false}) {
    if (unlisted) return dash('Not in the archive listing yet');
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

  function Table({rows, sort, onSort, ages, watch, onStop, stopRef, listed = false}) {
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
          showAges ? h('td', {'data-label': 'First recorded', className: 'wallets-cell-age'}, h(FirstRecorded, {row: ages.get(row.address), whole: wholeAges.has(ages),
            unlisted: listed && Boolean(row.flags & LIST_FLAGS.unlisted)})) : null,
          h('td', {'data-label': 'Balance (XRS)', className: 'history-number wallets-cell-balance'}, h(Balance, {row})),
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

  // The lines above a list that say what it holds and how current it is. Each is one whole text. `age` is listAge() of
  // the shared list: its first line, on both lists, once the list is more than a few minutes old. `match` is
  // matchState(): once the server's matching of new transactions has fallen behind, both lists say from which block on
  // transactions have not been checked, at once, whatever the list's own age. `rows`: the watchlist's own rows. `data`
  // is the list as drawn: with `rechecking`, its own count of balances shown as Re-checking (see markedList).
  function ListNotes({data, watch, age = null, match = null, rows = []}) {
    const lines = [];
    if (data.source === 'largest' && data.reason) lines.push(data.reason === 'preparing'
      ? 'The full list of wallets is being put together. The largest wallets are shown until then.'
      : 'Showing the largest wallets only. The full list is not available right now.');
    if (data.source === 'snapshot' && age?.text) lines.push(age.text);
    if (data.source === 'snapshot' && match?.behind && match.throughSlot !== null)
      lines.push(`Transactions after block ${localCount(match.throughSlot)} have not been checked yet.`);
    // Every balance in the list counts as re-checking: it is older than the limit for a balance, or matching fell behind
    // while the list itself is older than MATCH_LAG_MS.
    const aged = Boolean(age?.aged || match?.aged);
    const unattributedSlot = data.source === 'snapshot' ? data.meta.unattributedSlot ?? null : null;
    // The server names this block only while a balance shown as current was read before a transaction whose effects it
    // could not trace to the wallets they reach (a contract call, for one); those rows carry the exposed flag.
    const traced = Number.isSafeInteger(unattributedSlot) && !aged
      ? `Some balances read before block ${localCount(unattributedSlot)} may since have changed through contract activity.` : null;
    if (data.source === 'snapshot' && !watch) {
      const {listing, counts} = data.meta;
      const rechecking = data.rechecking ?? counts.rechecking;
      if (listing.status === 'listing' || listing.status === 'unavailable') lines.push('The full list of wallets is still being put together, so some wallets are missing for now.');
      if (counts.oldestSlot !== null) lines.push(counts.oldestSlot === counts.newestSlot ? `Balances read at block ${localCount(counts.oldestSlot)}.`
        : `Balances read between block ${localCount(counts.oldestSlot)} and block ${localCount(counts.newestSlot)}.`);
      if (counts.pending) lines.push(`Balances still being read: ${localCount(counts.pending)}`, 'Until every balance is read, the order of the list may change.');
      if (rechecking) lines.push(`Balances being checked again: ${localCount(rechecking)}`);
      if (traced) lines.push(traced);
    }
    // On the watchlist, while a watched wallet's balance is one of those.
    if (data.source === 'snapshot' && watch && traced && rows.some(row => row.raw !== null && row.flags & LIST_FLAGS.exposed && !(row.flags & LIST_FLAGS.rechecking)))
      lines.push(traced);
    if (!lines.length) return null;
    return h('div', {className: 'wallets-notes'}, ...lines.map((line, index) => h('p', {key: 'n' + index, className: 'wallets-note'}, line)));
  }
  // Below the Wallets list: how its figures are read, and its count beside the node's, said as two different counts.
  function AboutList({meta}) {
    const {node, listing, largest, counts} = meta;
    const extra = [];
    if (largest && largest.excluded) extra.push(`Largest ledger entries that are not wallets: ${localCount(largest.excluded)} of ${localCount(largest.count)}`);
    if (listing.truncated && listing.throughSlot !== null)
      extra.push(`This list stops at its limit of ${localCount(listing.limit)} wallets, so wallets first seen after block ${localCount(listing.throughSlot)} are not in it yet.`);
    else if (listing.throughSlot !== null && listing.throughSlot < node.slot)
      extra.push(`This list holds the wallets first seen up to block ${localCount(listing.throughSlot)}. The node is at block ${localCount(node.slot)}.`);
    if (counts.unlisted) extra.push(`Wallets the node reports that are not in the archive listing yet: ${localCount(counts.unlisted)}`);
    return h('details', {className: 'wallets-about'},
      h('summary', null, 'About these figures'),
      h('p', null, 'Each balance is read from the node one wallet at a time, at the block shown with it. A wallet that a transaction names is marked Re-checking until it is read again. Some changes reach a wallet without a transaction that names it, such as block rewards, refunds and payouts from contracts: they show when the wallet is next read, and every balance read more than an hour ago is marked Re-checking.'),
      h('p', null, 'When new transactions have not been checked for more than four minutes, every balance read up to the last block checked, or more than four minutes ago, is marked Re-checking too.'),
      h('p', null, `Ledger entries on the node: ${localCount(node.totalAccounts)}`),
      h('p', null, `Wallets in this list: ${localCount(counts.listed)}`),
      h('p', null, 'These are two different counts. The ledger also holds entries that are not wallets, such as order escrows. This list holds every address seen in indexed transactions, including some that have never held XRS.'),
      ...extra.map((line, index) => h('p', {key: 'x' + index}, line)));
  }

  // `following`: the reader follows tokens, so the watchlist goes on below; an empty list of wallets is then one quiet line.
  // `wallets` and `retry` come from useWallets() in the page that holds this list.
  function Body({view, following = false, wallets, retry}) {
    const watch = view === 'watchlist';
    const watched = useWatched();
    const latest = wallets.status === 'ready' ? wallets.data : null;
    const [sort, setSortState] = React.useState(() => watch ? {key: 'added', direction: 'desc'} : {key: 'balance', direction: 'desc'});
    const [index, setIndex] = React.useState(0);
    // While the reader pages, the rows stay as they were: a newer list waits behind a notice, so no row moves to a page
    // already seen. The first page, a new order and "Show them" take the newest list.
    const [held, setHeld] = React.useState(null);
    const kept = index > 0 && held ? held : latest;
    // How old the shared list is, and whether the server's matching has fallen behind, worked out again at every drawing
    // (each answer and each tick of the ticker). Once the list is older than the limit for a balance, or matching fell
    // behind while the list is older than MATCH_LAG_MS, every balance in it shows Re-checking: none is shown as current.
    // While matching is behind, every balance read up to the last block checked shows Re-checking from the first drawing
    // on: after a quiet spell, the first view of a list written before it says so before any newer list comes.
    const drawnAt = clockNow();
    const age = kept?.source === 'snapshot' ? listAge(kept.observedAtMs, kept.meta.recheckAfterMs ?? null, drawnAt) : null;
    const match = kept?.source === 'snapshot' ? matchState(kept.meta, kept.observedAtMs, drawnAt) : null;
    const data = age?.aged || match?.aged ? markedList(kept) : match?.behind && match.throughSlot !== null ? markedList(kept, match.throughSlot) : kept;
    const ages = useAges(!watch && latest?.source === 'largest');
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
    const setSort = next => { setSortState(next); setIndex(0); setHeld(null); };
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
    if (wallets.status === 'loading' || !data && wallets.status !== 'error') return h('div', {className: 'view-loading', role: 'status', 'aria-live': 'polite'}, spinner(), h('span', null, 'Loading…'));
    if (!data) return h('section', {className: 'history-state', role: 'alert'},
      h('h2', null, 'Wallets could not be loaded'), h('p', null, 'The network could not be reached.'),
      h('button', {type: 'button', onClick: retry}, 'Try again'));
    const snapshot = data.source === 'snapshot';
    // A watched wallet the list does not hold. On Testnet the node's map lists every wallet that holds something, so one
    // missing from it holds 0 XRS. On Mainnet it is not in the shared list yet, or past the 100 largest: a dash, never 0.
    const known = rowsByAddress(data);
    const rows = watch ? watched.items.map(item => known.get(item.address) ?? (mainnet ? {address: item.address, raw: null, missing: snapshot ? 'unlisted' : 'unknown'}
      : {address: item.address, raw: '0'})) : data.rows;
    if (!rows.length) return h('section', {className: 'history-state wallets-state'}, h('h2', null, 'No wallets yet'));
    const shownAges = snapshot ? listAges(data) : ages;
    const order = sort.key === 'age' && !shownAges ? {key: 'balance', direction: 'desc'} : sort;
    const sorted = sortRows(rows, {...order, ages: shownAges || new Map()});
    const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE)), at = Math.min(index, pages - 1);
    const shown = sorted.slice(at * PAGE_SIZE, (at + 1) * PAGE_SIZE);
    const first = at * PAGE_SIZE + 1, last = at * PAGE_SIZE + shown.length;
    const go = next => {
      const target = Math.max(0, Math.min(pages - 1, next));
      setHeld(target > 0 ? (index > 0 && held ? held : latest) : null); setIndex(target);
    };
    const pager = pages > 1 ? h(Pager, {index: at, pages, go}) : null;
    const stop = address => {
      const at = sorted.findIndex(row => row.address === address);
      const target = sorted[at + 1]?.address ?? sorted[at - 1]?.address ?? EMPTY;
      if (!attempt(() => store.remove(address), false)) return;
      const node = target === EMPTY ? null : stops.current.get(target);
      if (node) attempt(() => node.focus()); else pending.current = target;
    };
    const newer = index > 0 && held && latest && latest !== held;
    return h(React.Fragment, null,
      h('div', {className: 'activity-toolbar wallets-toolbar'},
        h('p', {className: 'activity-range', role: 'status'}, pages > 1 ? `Showing ${localCount(first)}–${localCount(last)} of ${localCount(sorted.length)} wallets`
          : sorted.length === 1 ? '1 wallet' : `${localCount(sorted.length)} wallets`),
        h(PhoneSort, {sort: order, setSort, ages: shownAges, watch})),
      h(ListNotes, {data, watch, age, match, rows}),
      newer ? h('p', {className: 'wallets-update', role: 'status'}, h('span', null, 'Newer balances are ready.'), ' ',
        h('button', {type: 'button', className: 'wallets-stop', onClick: () => setHeld(latest)}, 'Show them')) : null,
      pager,
      h(Table, {rows: shown, sort: order, onSort, ages: shownAges, watch, onStop: stop, stopRef, listed: snapshot}),
      pager,
      snapshot && !watch ? h(AboutList, {meta: data.meta}) : null);
  }

  /* ---- Tokens you watch ---------------------------------------------------------- */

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
        tokenMark(h, network, item.token_id, label.hidden), label.symbol !== null ? chain(label.symbol) : h('code', {translate: 'no'}, idText)),
      label.symbol !== null && label.showId ? h('code', {className: 'token-follow-id', translate: 'no', title: item.token_id}, idText) : null,
      label.hidden ? h('span', {className: 'token-follow-quiet'}, 'Name hidden by Xeris') : null);
  }
  // A figure of a watched token, with the lines under it that say how it changed (each one whole text).
  const changeLines = lines => lines.filter(Boolean).map((line, index) => h('span', {key: 'c' + index, className: 'token-follow-change'}, say(line)));
  const signedCount = value => (value > 0 ? '+' : '−') + localCount(Math.abs(value));
  function SupplyCell({item, lines}) {
    const amount = item.supply === null ? null : attempt(() => tokenAmount(item.supply, item.token_id, item.decimals === null ? null : {token_id: item.token_id, symbol: item.symbol, name: item.name, decimals: item.decimals}, {network}));
    if (!amount) return dash();
    return h('span', {className: 'token-follow-figure'},
      h('span', {className: 'wallets-amount', translate: 'no', title: amount.kind === 'tokens' && amount.cut ? localText(amount.full) : undefined},
        amount.kind === 'tokens' ? localText(amount.number) : localText(amount.text)),
      ...changeLines(lines));
  }
  function HoldersCell({item, lines}) {
    if (!Number.isSafeInteger(item.holders)) return dash();
    return h('span', {className: 'token-follow-figure'}, h('span', {className: 'wallets-amount', translate: 'no'}, localCount(item.holders)), ...changeLines(lines));
  }
  // The price in the pool the token's own page last priced it in, in that pool's terms ("0.000321 wXRS"), never money.
  function PriceCell({item, lines}) {
    const now = item.now, unit = QUOTE_SYMBOLS[item.quote];
    const price = item.pool && unit && now?.rt && now?.rq && item.decimals !== null
      ? attempt(() => unitPrice({token_a: item.token_id, token_b: item.quote, reserve_a: now.rt, reserve_b: now.rq, fee_bps: 0, is_active: true}, item.token_id, item.decimals)) : null;
    const figure = price ? attempt(() => ratioText(price.n, price.d)) : null;
    if (!figure) return dash();
    return h('span', {className: 'token-follow-figure token-follow-price'},
      h('span', {className: 'wallets-amount', translate: 'no'}, localText(figure) + ' ' + unit),
      h(Link, {to: '/contract/' + encodeURIComponent(item.pool), title: item.pool, className: 'token-follow-pool'}, h('code', {translate: 'no'}, shortTokenId(item.pool))),
      ...changeLines(lines));
  }
  // When the figures were read: an age, the full date in its title; "Checking…" while a check runs, and a quiet
  // note under the age after a check that failed.
  function CheckedCell({item, state, clock}) {
    if (state === 'checking') return h('span', {className: 'token-follow-checking'}, spinner(), h('span', null, 'Checking…'));
    const at = item.now?.at;
    return h('span', {className: 'token-follow-figure token-follow-checked'},
      Number.isSafeInteger(at) ? h('time', {dateTime: isoTime(at) || undefined, title: formatDateTime(at)}, relativeAge(at, clock)) : dash(),
      state === 'failed' ? h('span', {className: 'token-follow-note'}, 'Could not be read right now') : null);
  }
  /**
   * What changed for one watched token since the visit's base, as the lines each column shows under its figure:
   * {supply, holders, price}, each an array of whole texts ("Since your last visit: +1,000", "Since you started
   * watching it: down 4%"). No line where nothing changed or nothing can be said.
   */
  function linesOf(item, visit) {
    const change = attempt(() => tokenChanges(item, visit));
    if (!change) return {supply: [], holders: [], price: []};
    const lead = CHANGE_LEADS[change.lead] ?? CHANGE_LEADS.visit;
    const supply = change.supply ? signedTokens(change.supply, item.decimals) : null;
    return {supply: supply ? [`${lead}: ${localText(supply)}`] : [],
      holders: Number.isSafeInteger(change.holders) && change.holders !== 0 ? [`${lead}: ${signedCount(change.holders)}`] : [],
      price: change.price ? [attempt(() => changeText(change.price, {lead, locale: numberLocale()}))] : []};
  }
  // The checks can run only with a node client that reads a token's figures: Mainnet's exact read, Testnet's rows read.
  const canCheck = typeof api?.[mainnet ? 'token' : 'tokenRows'] === 'function' && typeof api?.poolState === 'function' &&
    (!mainnet || typeof api?.holdersPage === 'function');
  // Before the page is painted where the platform allows it, so the lines of the new visit are the first ones drawn.
  const useEarlyEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect;

  function TokensFollowed({onEmpty, after = null}) {
    const [, seen] = React.useState(0);
    React.useEffect(() => tokenStore.subscribe(() => seen(value => value + 1)), []);
    // The visit opens once, when the list is first drawn: a new one moves each token's base to what was shown
    // last time; a reload within the same visit keeps every line.
    const [visit, setVisit] = React.useState(undefined);
    useEarlyEffect(() => { setVisit(attempt(() => tokenStore.openVisit(clockNow()))); }, []);
    // The checks of this page view: each token's state ('checking' | 'failed' | 'checked'), the tokens tried so far,
    // and the round's state ('idle' | 'running' | 'done' | 'failed', with the entries that failed).
    const [states, setStates] = React.useState(() => new Map());
    const [round, setRound] = React.useState({status: 'idle', failed: [], pressed: null});
    const tried = React.useRef(new Set()), button = React.useRef(null), status = React.useRef(null), started = React.useRef(false);
    const items = attempt(() => tokenStore.list(), []);
    const run = (entries, pressed = null) => {
      if (!entries.length) return;
      for (const item of entries) tried.current.add(item.token_id);
      setRound({status: 'running', failed: [], pressed});
      const mark = (id, value) => setStates(previous => new Map(previous).set(id, value));
      // The XRS price is read once the wallets' balance read has settled, not when the round is planned: on a cold
      // load the money layer may not have it yet, and without it an xUSDC pool's price cannot be measured.
      Promise.resolve(after).catch(() => {}).then(() => checkRound(api, entries, {network, xrsQuote: attempt(() => K.money?.xrsQuote?.()), now: clockNow, store: tokenStore,
        onToken: (id, state) => mark(id, state === 'checking' ? 'checking' : state?.failed ? 'failed' : 'checked')}))
        .then(result => setRound({status: result.allFailed ? 'failed' : 'done', failed: entries.filter(item => result.failed.includes(item.token_id)), pressed}),
          () => setRound({status: 'failed', failed: entries, pressed}));
    };
    // One round by itself per page view, once the visit is open; it waits for the wallets' balance read (`after`).
    React.useEffect(() => {
      if (visit === undefined || started.current || !canCheck) return;
      started.current = true;
      run(planRound(attempt(() => tokenStore.list(), []), {now: clockNow(), done: tried.current}));
    }, [visit]);
    // After a round started by a button: focus stays on the button, or goes to the status line once there is no button.
    React.useEffect(() => {
      if (round.status === 'running' || !round.pressed) return;
      attempt(() => (button.current || status.current)?.focus?.());
    }, [round.status]);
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
    if (!items.length) return null;
    const opened = visit ?? null, clock = clockNow();
    const running = round.status === 'running';
    // "Try again" when every check of the last round failed; "Check more tokens" while a token is left that this page view has not tried.
    const next = round.status === 'failed' ? 'retry' : round.status === 'done' && planRound(items, {now: clock, done: tried.current}).length ? 'more' : null;
    const shownButton = running && round.pressed ? round.pressed : next;
    const press = () => {
      if (running) return;
      if (next === 'retry') run(round.failed.map(entry => items.find(item => item.token_id === entry.token_id)).filter(Boolean), 'retry');
      else run(planRound(items, {now: clockNow(), done: tried.current}), 'more');
    };
    const statusText = running ? 'Checking tokens…' : round.status === 'failed' ? 'The network could not be reached.' : '';
    const previous = opened?.previous ?? null;
    return h('section', {className: 'token-follow', 'aria-labelledby': 'token-follow-title'},
      h('h2', {className: 'wallets-section-title', id: 'token-follow-title'}, 'Tokens you watch'),
      h('p', {className: 'wallets-section-lede'}, 'Each time you open this page, a few tokens are checked again, the ones checked longest ago first.'),
      Number.isSafeInteger(previous) ? h('p', {className: 'token-follow-visit'},
        h('span', {title: formatDateTime(previous)}, say(`Your last visit: ${relativeAge(previous, clock)}`)), h(K.Hint, {id: 'last-visit'})) : null,
      h('div', {className: 'history-table-wrap history-list-wrap wallets-table-wrap', tabIndex: 0, role: 'region', 'aria-labelledby': 'token-follow-title'},
        h('table', {className: 'history-table wallets-table token-follow-table' + (mainnet ? '' : ' is-testnet')},
          h('caption', {className: 'sr-only'}, 'Tokens you watch, newest first'),
          h('thead', null, h('tr', null,
            h('th', {scope: 'col'}, 'Token'),
            h('th', {scope: 'col', className: 'history-number'}, h(K.Term, {id: 'total-supply'}, 'Total supply')),
            mainnet ? h('th', {scope: 'col', className: 'history-number'}, h(K.Term, {id: 'holders-count'}, 'Holders')) : null,
            h('th', {scope: 'col', className: 'history-number'}, h(K.Term, {id: 'pool-price'}, 'Price in the pool')),
            h('th', {scope: 'col'}, 'Checked'),
            h('th', {scope: 'col', className: 'wallets-action-heading'}, h('span', {className: 'sr-only'}, 'Stop watching')))),
          h('tbody', null, ...items.map((kept, index) => {
            const item = listedAs(kept), labelId = 'token-follow-' + index, lines = linesOf(item, opened), state = states.get(item.token_id) ?? null;
            return h('tr', {key: item.token_id},
              h('td', {'data-label': 'Token', className: 'token-follow-cell-token'}, h(TokenCell, {item: kept, labelId})),
              h('td', {'data-label': 'Total supply', className: 'history-number token-follow-cell-supply'}, h(SupplyCell, {item, lines: lines.supply})),
              mainnet ? h('td', {'data-label': 'Holders', className: 'history-number token-follow-cell-holders'}, h(HoldersCell, {item, lines: lines.holders})) : null,
              h('td', {'data-label': 'Price in the pool', className: 'history-number token-follow-cell-price'}, h(PriceCell, {item, lines: lines.price})),
              h('td', {'data-label': 'Checked', className: 'token-follow-cell-checked', 'aria-busy': state === 'checking' ? 'true' : undefined},
                h(CheckedCell, {item, state, clock})),
              h('td', {className: 'wallets-cell-action'}, h('button', {type: 'button', className: 'wallets-stop', 'aria-describedby': labelId,
                ref: stopRef(item.token_id), onClick: () => stop(item.token_id)}, 'Stop watching')));
          })))),
      // The button first, so it keeps its place at the start of the line whatever the status line says.
      h('div', {className: 'token-follow-round'},
        shownButton ? h('button', {type: 'button', className: 'wallets-stop token-follow-more', ref: button, onClick: press, 'aria-disabled': running ? 'true' : undefined},
          shownButton === 'retry' ? 'Try again' : 'Check more tokens') : null,
        h('p', {className: 'token-follow-status', role: 'status', 'aria-live': 'polite', tabIndex: -1, ref: status}, statusText)));
  }
  // The watchlist: the wallets, and under them the tokens, once the reader follows any. The tokens' checks wait for
  // the wallets' first answer (`after`), so the page never has more node reads in flight than the checks' own three.
  function Watchlist({wallets, retry, after}) {
    const [, seen] = React.useState(0);
    React.useEffect(() => tokenStore.subscribe(() => seen(value => value + 1)), []);
    const following = attempt(() => tokenStore.list().length > 0, false), holder = React.useRef(null);
    return h('div', {className: 'wallets-watchlist', tabIndex: -1, ref: holder},
      following ? h('h2', {className: 'wallets-section-title'}, 'Wallets you watch') : null,
      h(Body, {key: 'watchlist', view: 'watchlist', following, wallets, retry}),
      h(TokensFollowed, {onEmpty: () => holder.current?.focus?.(), after}));
  }

  // The page header. On the watchlist it names the tokens too, once the reader follows any. On Mainnet the list says it
  // holds every wallet only once the shared list holds every wallet the archive has listed, with no limit reached.
  function Header({watch, wallets}) {
    const [, seen] = React.useState(0);
    React.useEffect(() => watch ? attempt(() => tokenStore.subscribe(() => seen(value => value + 1))) : undefined, [watch]);
    const following = watch && attempt(() => tokenStore.list().length > 0, false);
    const listing = wallets?.data?.source === 'snapshot' ? wallets.data.meta.listing : null;
    const whole = !mainnet || Boolean(listing && (listing.status === 'complete' || listing.status === 'relisting') && !listing.truncated);
    return h(PK.PageHeader, {title: 'Wallets', hint: 'wallet',
      lede: !watch ? (whole ? 'Every wallet on Xeris and the XRS it holds, largest first.' : 'Wallets on Xeris and the XRS each one holds, largest first.')
        : following ? 'The wallets and tokens you watch, kept in this browser only and never sent anywhere.'
          : 'The wallets you watch, kept in this browser only and never sent anywhere.'});
  }

  // One source of wallets for the whole page, kept when the reader switches between the two lists.
  function Page({view}) {
    const watch = view === 'watchlist';
    const firstAnswer = React.useRef(null);
    if (!firstAnswer.current) { let settle; const promise = new Promise(resolve => { settle = resolve; }); firstAnswer.current = {promise, settle}; }
    const [wallets, retry] = useWallets(firstAnswer.current.settle);
    return h('main', {className: 'history-view wallets-view'},
      h(Header, {watch, wallets}),
      h(Switch, {view}),
      watch ? h(Watchlist, {wallets, retry, after: firstAnswer.current.promise}) : h(Body, {key: view, view, wallets, retry}));
  }

  return function WalletsRoute({view = 'wallets', Fallback = null} = {}) {
    if (view !== 'wallets' && view !== 'watchlist') return Fallback ? h(Fallback) : null;
    if (!api || typeof api.balances !== 'function' && !snapshotOn) return Fallback ? h(Fallback) : null;
    return h(Page, {view});
  };
}

export {WATCH_LIMIT};

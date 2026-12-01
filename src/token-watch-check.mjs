// Checking watched tokens again from the network, a few at a time. Each opening of the watchlist
// checks one round of the tokens checked longest ago; further rounds come only from the reader
// pressing a button, and a token is checked at most once in a page view. Only the node is read,
// through the same URLs the token's own page reads (so the CDN shares them), never the archive.
//
// Mainnet, per token: the exact token read; after it found the token, the first holders page (for
// the holder count); and the pool the token's own page last priced it in, if any. Testnet: one
// read of the round's token rows, then the pools; no holder reads (Testnet's holders route is not
// paged). Every read goes through one queue with at most CHECK_IN_FLIGHT in flight.
//
// A check is all or nothing: a read that fails, or answers with a copy the site kept, fails the
// whole check and nothing is stored for that token. A pool that is no longer a pool, is closed, too
// small, or no longer pairs the token with its quote token is an answer: the check stores no price.

import {pickPricePool} from './token-value.mjs';

/** Tokens checked in one round. */
export const CHECK_ROUND = 5;
/** Node reads in flight at once. */
export const CHECK_IN_FLIGHT = 3;
/** A token read this recently (by its page or another tab) is not checked again. */
export const RECENT_MS = 60_000;

const DIGITS = /^(?:0|[1-9]\d{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const units = value => typeof value === 'string' && DIGITS.test(value) && BigInt(value) <= U64_MAX ? value : null;
const QUOTES = new Set(['xrs_native', 'xeris_usdc']);

/**
 * The next round: the entries checked longest ago (`now.at` ascending; at equal moments the most
 * recently watched first), leaving out those read within RECENT_MS of `now` and those already
 * checked in this page view (`done`, a Set of token IDs), at most `size` of them.
 */
export function planRound(items, {now = Date.now(), done = new Set(), size = CHECK_ROUND} = {}) {
  if (!Array.isArray(items)) return [];
  const count = Number.isInteger(size) && size > 0 ? Math.min(size, CHECK_ROUND) : CHECK_ROUND;
  return items.filter(item => item && typeof item.token_id === 'string' && Number.isSafeInteger(item.now?.at) &&
      !done.has?.(item.token_id) && !(now - item.now.at < RECENT_MS))
    .sort((a, b) => a.now.at - b.now.at || b.added - a.added)
    .slice(0, count);
}

// A queue that lets at most `size` reads run at once, started in the order they were asked for.
function queue(size) {
  let running = 0;
  const waiting = [];
  const next = () => {
    if (running >= size || !waiting.length) return;
    running++;
    const {job, resolve, reject} = waiting.shift();
    Promise.resolve().then(job).then(resolve, reject).finally(() => { running--; next(); });
  };
  return job => new Promise((resolve, reject) => { waiting.push({job, resolve, reject}); next(); });
}

// The exact read's answer as {row, stale}, from `token(id, {withState: true})` or from a plain row.
function exactAnswer(answer) {
  if (answer && typeof answer === 'object' && 'row' in answer && typeof answer.stale === 'boolean') return {row: answer.row ?? null, stale: answer.stale};
  return {row: answer ?? null, stale: answer?.stale === true};
}
const failed = reason => { const error = new Error(reason); error.watchCheck = reason; return error; };

// The token's figures from a row of the node's token list; a row that is not well formed fails the check.
function rowFigures(row, id) {
  if (!row || typeof row !== 'object' || row.token_id !== id) throw failed('not-found');
  const supply = units(row.current_supply);
  if (supply === null) throw failed('unreadable');
  const decimals = Number.isInteger(row.decimals) && row.decimals >= 0 && row.decimals <= 18 ? row.decimals : null;
  return {supply, decimals, symbol: typeof row.symbol === 'string' ? row.symbol : null, name: typeof row.name === 'string' ? row.name : null};
}

/**
 * The price parts of a pool's live state for a token, under the token page's own rules: the pool
 * must be one pickPricePool() would take (open, both reserves above 0, quote side at least the
 * floor; an xUSDC side needs `xrsQuote`), pair the token with the entry's quote token, and hold no
 * more of the token than exists. {rt, rq} as digit text, or null.
 */
export function poolPriceParts(state, {pool, quote, tokenId, supply, xrsQuote = null}) {
  if (!state || typeof state !== 'object' || !QUOTES.has(quote)) return null;
  const choice = pickPricePool([{...state, id: pool}], {complete: false, xrsQuote, tokenId});
  if (!choice.pool) return null;
  const tokenIsA = state.token_a === tokenId;
  const other = tokenIsA ? state.token_b : state.token_a;
  if (other !== quote) return null;
  const rt = units(tokenIsA ? state.reserve_a : state.reserve_b), rq = units(tokenIsA ? state.reserve_b : state.reserve_a);
  if (!rt || !rq || rt === '0' || rq === '0') return null;
  if (supply !== null && BigInt(rt) > BigInt(supply)) return null;
  return {rt, rq};
}

/**
 * Checks one round of entries (from planRound) against `api` (the node client): token(id,
 * {optional, withState}), holdersPage(id, {limit, optional}), poolState(id, {optional}), and on
 * Testnet tokenRows(ids, {optional}). Options:
 *  - network: 'mainnet' | 'testnet';
 *  - xrsQuote: the XRS price ({numerator, denominator}) for measuring an xUSDC side, or null (a token priced in
 *    xUSDC then fails its check with reason 'price', keeping its stored figures);
 *  - after: a promise to wait for before the first read (the page's balances read), so the page never
 *    has more than CHECK_IN_FLIGHT node reads in flight;
 *  - inFlight: at most CHECK_IN_FLIGHT;
 *  - now: the clock, for each check's moment;
 *  - store: a token store (src/watchlist.mjs); each check that succeeds is handed to store.checked();
 *  - onToken(id, state): 'checking' when the token's first read starts, then {fresh} or {failed: reason}.
 * Resolves (never rejects) to {checked: [id], failed: [id], allFailed, fresh: Map<id, fresh>}, where
 * fresh = {at, supply, holders, rt, rq, pool, symbol, name, decimals}.
 */
export async function checkRound(api, items, {network = 'mainnet', xrsQuote = null, after = null, inFlight = CHECK_IN_FLIGHT, now = Date.now,
  store = null, onToken = null} = {}) {
  const entries = (Array.isArray(items) ? items : []).filter(item => item && typeof item.token_id === 'string').slice(0, CHECK_ROUND);
  const result = {checked: [], failed: [], allFailed: false, fresh: new Map()};
  if (!entries.length) return result;
  try { await after; } catch { /* the check runs whatever the earlier read did */ }
  const run = queue(Math.max(1, Math.min(CHECK_IN_FLIGHT, Number.isInteger(inFlight) ? inFlight : CHECK_IN_FLIGHT)));
  const clock = () => { try { const value = now(); return Number.isSafeInteger(value) ? value : Date.now(); } catch { return Date.now(); } };
  const tell = (id, state) => { try { onToken?.(id, state); } catch { /* a listener never stops the round */ } };
  const testnet = network === 'testnet';

  // Testnet: the round's rows in one read, shared by its tokens.
  let rows = null;
  if (testnet && typeof api?.tokenRows === 'function') {
    for (const item of entries) tell(item.token_id, 'checking');
    rows = run(() => api.tokenRows(entries.map(item => item.token_id), {optional: true})).then(answer => {
      if (!answer || answer.stale === true) throw failed('stale');
      const map = answer.rows instanceof Map ? answer.rows : new Map(Object.entries(answer.rows ?? {}));
      return map;
    });
    rows.catch(() => {});
  }

  const exact = async id => {
    if (rows) return (await rows).get(id) ?? null;
    // 'checking' is told when the read starts, not when it is queued behind others.
    const {row, stale} = exactAnswer(await run(() => { tell(id, 'checking'); return api.token(id, {optional: true, withState: true}); }));
    if (stale) throw failed('stale');
    return row;
  };
  const holders = async id => {
    const page = await run(() => api.holdersPage(id, {limit: 25, optional: true}));
    if (!page || page.stale === true || !Number.isSafeInteger(page.total) || page.total < 0) throw failed(page?.stale ? 'stale' : 'unreadable');
    return page.total;
  };
  const price = async (item, supply) => {
    if (item.pool == null || !QUOTES.has(item.quote)) return null;
    // Without the XRS price an xUSDC side cannot be measured against the floor. That is no answer about the pool, so
    // the check fails and the stored price, and what it is compared with, stay as they are.
    if (item.quote === 'xeris_usdc' && !xrsQuote) throw failed('price');
    const state = await run(() => api.poolState(item.pool, {optional: true}));
    // Not a pool any more: an answer, no price.
    if (state === null || state === undefined) return null;
    if (state.stale === true) throw failed('stale');
    return poolPriceParts(state, {pool: item.pool, quote: item.quote, tokenId: item.token_id, supply, xrsQuote});
  };

  async function one(item) {
    const id = item.token_id;
    const figures = rowFigures(await exact(id), id);
    // The holder count only after the token was found (the route answers 0 for an unknown ID).
    const [count, parts] = await Promise.all([testnet ? Promise.resolve(null) : holders(id), price(item, figures.supply)]);
    return {at: clock(), supply: figures.supply, holders: count, rt: parts?.rt ?? null, rq: parts?.rq ?? null,
      pool: parts ? item.pool : null, symbol: figures.symbol, name: figures.name, decimals: figures.decimals};
  }

  await Promise.all(entries.map(item => one(item).then(fresh => {
    result.checked.push(item.token_id); result.fresh.set(item.token_id, fresh);
    if (store && typeof store.checked === 'function') { try { store.checked(item.token_id, fresh); } catch { /* the page keeps its own figures */ } }
    tell(item.token_id, {fresh});
  }, error => {
    result.failed.push(item.token_id);
    tell(item.token_id, {failed: error?.watchCheck ?? 'unreachable'});
  })));
  result.allFailed = result.checked.length === 0 && result.failed.length > 0;
  return result;
}

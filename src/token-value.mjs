// Which pool may price a token, and what that price and an amount are worth in the
// pool's own terms. One hop only: a pool whose other side is wXRS or xUSDC. A pool
// with almost nothing on that side could be set to any price, so it must hold at
// least the floor. Every figure is an exact BigInt ratio; the one rounding happens
// where it is written. Nothing here reads the network or writes text for a reader:
// the page reads the pools, and money.mjs and money-views.mjs say the words.

export const XRS_TOKEN = 'xrs_native', USDC_TOKEN = 'xeris_usdc';
/** Raw-unit decimals of the two tokens a price can be quoted in. */
export const QUOTE_DECIMALS = Object.freeze({[XRS_TOKEN]: 9, [USDC_TOKEN]: 6});
/** The smallest quote side that may give a price: 1,000 XRS, or xUSDC worth that much. */
export const FLOOR_XRS_RAW = 1_000n * 10n ** 9n;
/** Why there is no price: complete list and no wXRS or xUSDC pool; none found in an incomplete list; closed or empty; under the floor. */
export const NO_PRICE_REASONS = Object.freeze(['no-pool', 'not-found', 'closed', 'too-small']);

const U64_MAX = 18_446_744_073_709_551_615n, BPS = 10_000n;
const RAW = /^(?:0|[1-9]\d{0,19})$/;
const pow10 = exponent => 10n ** BigInt(exponent);

/** A raw u64 amount from digit text, a bigint or a safe integer; else null. */
function raw(value) {
  try {
    if (typeof value === 'string') value = RAW.test(value) ? BigInt(value) : null;
    else if (typeof value === 'number') value = Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
    else if (typeof value !== 'bigint') value = null;
    return value !== null && value >= 0n && value <= U64_MAX ? value : null;
  } catch { return null; }
}
/** A raw amount that may be the sum of several u64 values (a holder list); else null. */
function bigRaw(value) {
  if (typeof value === 'string') return /^(?:0|[1-9]\d{0,39})$/.test(value) ? BigInt(value) : null;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  return raw(value);
}
const goodDecimals = decimals => Number.isInteger(decimals) && decimals >= 0 && decimals <= 18;
const goodFee = fee => Number.isInteger(fee) && fee >= 0 && fee < 10_000;
const isQuote = id => id === XRS_TOKEN || id === USDC_TOKEN;
const poolId = pool => [pool?.id, pool?.pool_id, pool?.contract_id].find(value => typeof value === 'string' && value) || null;

/** {num, den}: raw xUSDC per raw XRS, from a validated quote ({numerator, denominator}); else null. */
function xrsRatio(quote) {
  const num = raw(quote?.numerator), den = raw(quote?.denominator);
  return num && den ? {num, den} : null;
}

/**
 * Whether the pool pairs `tokenId` with wXRS or xUSDC, judged by its two token IDs alone:
 * {token, quote, tokenIsA}, or null. Without `tokenId`, the side that is not wXRS or xUSDC.
 */
function pairing(pool, tokenId) {
  if (!pool || typeof pool !== 'object') return null;
  const a = pool.token_a, b = pool.token_b;
  if (typeof a !== 'string' || typeof b !== 'string' || a === b) return null;
  if (tokenId === undefined || tokenId === null) tokenId = isQuote(a) && !isQuote(b) ? b : isQuote(b) && !isQuote(a) ? a : null;
  if (typeof tokenId !== 'string' || !tokenId) return null;
  const tokenIsA = a === tokenId, other = tokenIsA ? b : a;
  if (!tokenIsA && b !== tokenId || !isQuote(other)) return null;
  return {token: tokenId, quote: other, tokenIsA};
}

/**
 * The pool's two sides seen from `tokenId`: {token, quote, tokenRaw, quoteRaw, fee, active}, or null
 * when the pool does not pair this token with wXRS or xUSDC, or its reserves are not well formed.
 */
function sides(pool, tokenId) {
  const pair = pairing(pool, tokenId);
  if (!pair) return null;
  const reserveA = raw(pool.reserve_a), reserveB = raw(pool.reserve_b);
  if (reserveA === null || reserveB === null) return null;
  return {token: pair.token, quote: pair.quote, tokenRaw: pair.tokenIsA ? reserveA : reserveB, quoteRaw: pair.tokenIsA ? reserveB : reserveA,
    fee: goodFee(pool.fee_bps) ? pool.fee_bps : null, active: pool.is_active === true};
}

/**
 * The XRS price in the form pickPricePool takes ({numerator, denominator}: raw xUSDC per raw XRS),
 * worked out from the live reserves of the XRS / xUSDC pool itself ({token_a, token_b, reserve_a,
 * reserve_b, is_active}, either way round). For measuring an xUSDC side against the floor when money
 * has no XRS price (Testnet, or a failed price read); it is one fixed read whatever the number of
 * tokens. Null unless the pool is open and holds both sides.
 */
export function xrsQuoteFromPool(pool) {
  if (!pool || typeof pool !== 'object' || pool.is_active !== true) return null;
  const reserveA = raw(pool.reserve_a), reserveB = raw(pool.reserve_b);
  if (!reserveA || !reserveB) return null;
  if (pool.token_a === XRS_TOKEN && pool.token_b === USDC_TOKEN) return {numerator: String(reserveB), denominator: String(reserveA)};
  if (pool.token_a === USDC_TOKEN && pool.token_b === XRS_TOKEN) return {numerator: String(reserveA), denominator: String(reserveB)};
  return null;
}

/** The quote side in raw XRS units: wXRS as it is, xUSDC through the XRS price. Null when xUSDC has no price to compare with. */
function quoteSideXrs(side, ratio) {
  if (side.quote === XRS_TOKEN) return side.quoteRaw;
  return ratio ? side.quoteRaw * ratio.den / ratio.num : null;
}

/**
 * Chooses the pool that may price a token (5.1). `candidates` are the pools found holding it, each
 * {id, token_a, token_b, reserve_a, reserve_b, fee_bps, is_active} with live reserves from the node
 * (`pool_id` or `contract_id` may stand for `id`). Options: `complete` (true only when the list is the
 * archive's complete one), `xrsQuote` (the XRS price {numerator, denominator}, raw xUSDC per raw
 * XRS, used to measure an xUSDC side: money.xrsQuote(), or, when that is null, xrsQuoteFromPool() of
 * the XRS / xUSDC pool's live reserves), `floorXrsRaw` (default 1,000 XRS) and `tokenId` (the token
 * being priced; without it, the side that is not wXRS or xUSDC).
 *
 * Returns {pool, complete} for the open pool with the largest quote side at or above the floor, or
 * {none, complete}. An incomplete list never supports a claim about the pools it did not hold, so
 * without a price its answer is always 'not-found'. A complete list answers 'no-pool' (no pool pairs
 * the token with wXRS or xUSDC), 'too-small' (every open one is under the floor), 'closed' (every one
 * is closed or empty), or 'not-found' when a pool that pairs it cannot be judged: an xUSDC side with
 * no XRS price to measure it by, or figures that are not well formed.
 */
export function pickPricePool(candidates, {complete = false, xrsQuote = null, floorXrsRaw = FLOOR_XRS_RAW, tokenId} = {}) {
  complete = complete === true;
  const floor = raw(floorXrsRaw) ?? FLOOR_XRS_RAW, ratio = xrsRatio(xrsQuote);
  let best = null, open = 0, unmeasured = 0, paired = 0;
  const seen = new Set();
  for (const pool of Array.isArray(candidates) ? candidates : []) {
    // Not a pool of this token against wXRS or xUSDC at all: it says nothing about the price.
    if (!pairing(pool, tokenId)) continue;
    const id = poolId(pool);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    paired++;
    const side = sides(pool, tokenId);
    // It does pair the token, but a pool whose figures are not well formed cannot be judged:
    // neither "not traded", nor "closed", nor "too small".
    if (!id || !side || side.fee === null) { unmeasured++; continue; }
    if (!side.active || side.tokenRaw <= 0n || side.quoteRaw <= 0n) continue;
    open++;
    const size = quoteSideXrs(side, ratio);
    if (size === null) { unmeasured++; continue; }
    if (size < floor) continue;
    // Largest quote side wins; equal sizes go to the lower ID, so the choice never depends on read order.
    if (!best || size > best.size || size === best.size && id < best.id) best = {pool, size, id};
  }
  if (best) return {pool: best.pool, complete};
  // A pool on a page that was not read may still price the token.
  if (!complete || unmeasured) return {none: 'not-found', complete};
  if (!paired) return {none: 'no-pool', complete};
  return {none: open ? 'too-small' : 'closed', complete};
}

/**
 * The price of one whole token in the pool's terms, exact: n / d whole units of `quote`, where
 * n = reserve_quote × 10^dec_token and d = reserve_token × 10^dec_quote. `quoteSideRaw` is the quote
 * side in its raw units, shown beside the price. Null when the pool cannot price this token.
 */
export function unitPrice(pool, tokenId, decimals) {
  const side = sides(pool, tokenId);
  if (!side || !goodDecimals(decimals) || side.tokenRaw <= 0n || side.quoteRaw <= 0n) return null;
  return {n: side.quoteRaw * pow10(decimals), d: side.tokenRaw * pow10(QUOTE_DECIMALS[side.quote]), quote: side.quote, quoteSideRaw: String(side.quoteRaw)};
}

/**
 * What the pool would pay now for `amountRaw` of the token, after its fee, by the constant-product
 * rule the node itself follows: never amount × spot. The fee is rounded down on its own and taken from
 * the input (so a very small amount pays no fee), and the input less that fee buys
 * quote = reserve_quote × net / (reserve_token + net), rounded down: swapOutput() in market-samples.mjs.
 * {quoteRaw, quote}, quoteRaw in the quote token's raw units as digit text; null when it cannot be worked out.
 */
export function saleValue(pool, tokenId, amountRaw) {
  const side = sides(pool, tokenId), amount = raw(amountRaw);
  if (!side || amount === null || side.fee === null || side.tokenRaw <= 0n || side.quoteRaw <= 0n) return null;
  const net = amount - amount * BigInt(side.fee) / BPS;
  return {quoteRaw: String(side.quoteRaw * net / (side.tokenRaw + net)), quote: side.quote};
}

/**
 * The one add-up guard (1.3), with the reason: 'adds-up' when every figure is well formed and the
 * balances read so far plus the known pool reserves do not exceed the current supply; 'too-many'
 * when they do, the one case for "The network's list of holders for this token adds up to more than
 * exists, so the balances are not shown."; 'unreadable' when a figure is not well formed, which
 * supports no sentence at all (balances, shares and values are still left out, but that sentence is
 * not shown).
 */
export function holdersCheck(supplyRaw, balancesRaw, poolReservesRaw = []) {
  const supply = bigRaw(supplyRaw);
  if (supply === null || !Array.isArray(balancesRaw) || !Array.isArray(poolReservesRaw)) return 'unreadable';
  const amounts = [...balancesRaw, ...poolReservesRaw].map(bigRaw);
  if (amounts.includes(null)) return 'unreadable';
  let total = 0n;
  for (const amount of amounts) if ((total += amount) > supply) return 'too-many';
  return 'adds-up';
}

/**
 * true only when holdersCheck() says 'adds-up'. When it is false, no balance, share, top-10 sentence
 * or value of a holding is shown for the token; the "adds up to more than exists" sentence is shown
 * only when holdersCheck() says 'too-many', never for an input that could not be read.
 */
export function holdersAddUp(supplyRaw, balancesRaw, poolReservesRaw = []) {
  return holdersCheck(supplyRaw, balancesRaw, poolReservesRaw) === 'adds-up';
}

/**
 * Everything the price block needs, in one answer (5.1, 5.2). With no price: {none, complete}.
 * Otherwise {pool, price: unitPrice(...), via}, where `via` ({pool, quote}) is what money.fromRatio
 * and the Fiat view take, or null when only the pool's terms may be shown: a network lookalike, a
 * network other than Mainnet, or reserves that are a kept copy rather than a fresh read.
 * `xrsPool` (the XRS / xUSDC pool's live state) measures an xUSDC side when `xrsQuote` is missing,
 * so a token traded only against xUSDC keeps its pool-terms price without an XRS price; money
 * stays off then all the same, because money.fromRatio gives nothing without a price.
 */
export function tokenPrice(candidates, {tokenId, decimals, complete, xrsQuote, xrsPool, floorXrsRaw, network = 'mainnet', lookalike = false, stale = false} = {}) {
  if (!xrsRatio(xrsQuote)) xrsQuote = xrsQuoteFromPool(xrsPool);
  const choice = pickPricePool(candidates, {complete, xrsQuote, floorXrsRaw, tokenId});
  if (!choice.pool) return choice;
  const price = unitPrice(choice.pool, tokenId, decimals);
  if (!price) return {none: 'not-found', complete: choice.complete};
  const moneyAllowed = network === 'mainnet' && lookalike !== true && stale !== true && !isQuote(tokenId);
  return {pool: choice.pool, complete: choice.complete, price, via: moneyAllowed ? Object.freeze({pool: poolId(choice.pool), quote: price.quote}) : null};
}

/**
 * What a token's value would fetch now, for a wallet's balance of it (`amountRaw`): the same pool rule as
 * tokenPrice() (floor, pairing, largest quote side, ties to the lower ID) over `candidates` (live pool states
 * from the node), then what that pool would pay for the whole amount after its fee (saleValue), never
 * amount × price. Pools whose token side holds more than `supplyRaw` (the token's current supply) cannot be
 * real and are left out. Returns {pool, via: {pool, quote}, quote, quoteRaw, complete}, or {none, complete}
 * where none is one of NO_PRICE_REASONS or:
 *   'network'  the token is wXRS or xUSDC itself (valued without a pool), or the network is not Mainnet;
 *   'copy'     the token uses a network token's name (`lookalike`): no value, even through its own pool;
 *   'kept'     the chosen pool's figures are a copy the site kept (`stale`), not the node's answer now;
 *   'zero'     the pool would pay nothing for this amount.
 * Needs no decimals: the value stays in the quote token's raw units for money.fromRatio().
 */
export function holdingValue(candidates, {tokenId, amountRaw, supplyRaw = null, complete = false, xrsQuote = null, floorXrsRaw = FLOOR_XRS_RAW,
  network = 'mainnet', lookalike = false} = {}) {
  complete = complete === true;
  if (network !== 'mainnet' || isQuote(tokenId)) return {none: 'network', complete};
  if (lookalike === true) return {none: 'copy', complete};
  const supply = supplyRaw === null || supplyRaw === undefined ? null : bigRaw(supplyRaw);
  const real = (Array.isArray(candidates) ? candidates : []).filter(pool => {
    const side = supply === null ? null : sides(pool, tokenId);
    return !side || side.tokenRaw <= supply;
  });
  const choice = pickPricePool(real, {complete, xrsQuote, floorXrsRaw, tokenId});
  if (!choice.pool) return choice;
  if (choice.pool.stale === true) return {none: 'kept', complete: choice.complete};
  const sale = saleValue(choice.pool, tokenId, amountRaw);
  if (!sale) return {none: 'not-found', complete: choice.complete};
  if (sale.quoteRaw === '0') return {none: 'zero', complete: choice.complete};
  return {pool: choice.pool, via: Object.freeze({pool: poolId(choice.pool), quote: sale.quote}), quote: sale.quote, quoteRaw: sale.quoteRaw, complete: choice.complete};
}

/** The largest change priceChange() names as a figure; above it the change is "more than" this. */
export const CHANGE_CAP_PERCENT = 1_000_000n;
/**
 * How a pool price moved between two pairs of reserves, exactly: t0, q0 the token and quote sides then, t1, q1
 * now (raw units; the decimals cancel). The change is (q1/t1) / (q0/t0) − 1. Returns {direction: 'up'|'down'|'none',
 * percent, less, more}: percent is the whole percent as a BigInt, cut toward zero so it never says more than the
 * price moved (null for 'none'); `less` when it moved by less than 1%; `more` when it rose by more than
 * 1,000,000% (percent is then that cap). Null unless all four are raw amounts above 0.
 */
export function priceChange({q0, t0, q1, t1} = {}) {
  const [a, b, c, d] = [q0, t0, q1, t1].map(bigRaw);
  if (![a, b, c, d].every(value => value !== null && value > 0n)) return null;
  const num = c * b - a * d, den = a * d;
  if (num === 0n) return Object.freeze({direction: 'none', percent: null, less: false, more: false});
  const up = num > 0n, size = up ? num : -num;
  const more = up && size * 100n > CHANGE_CAP_PERCENT * den;
  const percent = more ? CHANGE_CAP_PERCENT : size * 100n / den;
  return Object.freeze({direction: up ? 'up' : 'down', percent, less: percent === 0n, more});
}

const percentWriters = new Map();
const percentOf = (whole, locale) => {
  let format = percentWriters.get(locale);
  if (!format) {
    try { format = new Intl.NumberFormat(locale, {style: 'percent', maximumFractionDigits: 0}); }
    catch { format = new Intl.NumberFormat('en-US', {style: 'percent', maximumFractionDigits: 0}); }
    if (percentWriters.size > 20) percentWriters.clear();
    percentWriters.set(locale, format);
  }
  // A whole percent of at most 1,000,000 is exact as a Number.
  return format.format(Number(whole) / 100);
};
/**
 * The words for a priceChange() answer. Without `lead`, the token page's line about the last 24 hours: "Up 18% in
 * the pool in the last 24 hours", "Down 4% …", "Up less than 1% …", "Down less than 1% …", "Up more than
 * 1,000,000% …", or "No change in the pool in the last 24 hours". With `lead` (fixed English words of the site, never
 * chain text), "{lead}: up 24%" and the same forms in lower case, and null for no change. The percent is written
 * by Intl in `locale` (English by default: the page turns its numbers into the reader's writing). Null for anything
 * that is not a change.
 */
export function changeText(change, {lead = null, locale = 'en-US'} = {}) {
  if (!change || typeof change !== 'object' || !['up', 'down', 'none'].includes(change.direction)) return null;
  if (lead !== null && (typeof lead !== 'string' || !lead)) return null;
  if (change.direction === 'none') return lead === null ? 'No change in the pool in the last 24 hours' : null;
  const percent = change.more ? 'more than ' + percentOf(CHANGE_CAP_PERCENT, locale) : change.less ? 'less than ' + percentOf(1n, locale)
    : typeof change.percent === 'bigint' && change.percent > 0n ? percentOf(change.percent, locale) : null;
  if (percent === null) return null;
  const word = change.direction === 'up' ? 'up' : 'down';
  return lead === null ? `${word[0].toUpperCase()}${word.slice(1)} ${percent} in the pool in the last 24 hours` : `${lead}: ${word} ${percent}`;
}

/**
 * The one writer of a pool price: the exact ratio n / d as decimal text with English grouping
 * ("10,000,000,000", "1,234", "0.000321"), which the page puts into the reader's number style with
 * localText(). It keeps `significant` significant digits (never fewer than the whole part has), at
 * most `maxPlaces` decimals, and is rounded down once, so it never shows a figure the pool does not
 * give (0.99999 is "0.9999", never "1"). Trailing zeros after the point are cut. Plain digits only,
 * never scientific notation, whatever the size. "0" for n = 0; null on bad input and for a ratio above
 * 0 that is smaller than the smallest figure `maxPlaces` can write (no figure, never 0).
 */
export function ratioText(n, d, {significant = 4, maxPlaces = 18} = {}) {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' || n < 0n || d <= 0n || !Number.isInteger(significant) || significant < 1 || significant > 18 ||
    !Number.isInteger(maxPlaces) || maxPlaces < 0 || maxPlaces > 36) return null;
  if (n === 0n) return '0';
  let places = 0;
  const enough = pow10(significant - 1);
  while (places < maxPlaces && n * pow10(places) / d < enough) places++;
  const scaled = n * pow10(places) / d;
  if (scaled === 0n) return null;     // smaller than the most places allowed: no figure, never 0
  const scale = pow10(places), whole = (scaled / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = places ? (scaled % scale).toString().padStart(places, '0').replace(/0+$/, '') : '';
  // Trailing zeros after the point say nothing in a price.
  return fraction ? `${whole}.${fraction}` : whole;
}

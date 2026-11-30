// Which pool may price a token, and what that price and an amount are worth in the
// pool's own terms. One hop only: a pool whose other side is wXRS or xUSDC. A pool
// with almost nothing on that side could be set to any price, so it must hold at
// least the floor. Every figure is an exact BigInt ratio; the one rounding happens
// where it is written. Nothing here reads the network or writes text for a reader:
// the page reads the pools, and money.mjs and money-views.mjs say the words.

export const XRS_TOKEN = 'xrs_native', USDC_TOKEN = 'xeris_usdc';
/** Raw-unit decimals of the two tokens a price can be quoted in. */
export const QUOTE_DECIMALS = Object.freeze({[XRS_TOKEN]: 9, [USDC_TOKEN]: 6});
/** The smallest quote side that may give a price: 1,000 XRS, or xUSDC worth that much (Q1). */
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
 * The pool's two sides seen from `tokenId`: {token, quote, tokenRaw, quoteRaw, fee}, or null when the
 * pool does not pair this token with wXRS or xUSDC, or its figures are not well formed.
 */
function sides(pool, tokenId) {
  if (!pool || typeof pool !== 'object') return null;
  const a = pool.token_a, b = pool.token_b;
  if (typeof a !== 'string' || typeof b !== 'string' || a === b) return null;
  if (tokenId === undefined || tokenId === null) tokenId = isQuote(a) && !isQuote(b) ? b : isQuote(b) && !isQuote(a) ? a : null;
  if (typeof tokenId !== 'string' || !tokenId) return null;
  const tokenIsA = a === tokenId, other = tokenIsA ? b : a;
  if (!tokenIsA && b !== tokenId || !isQuote(other)) return null;
  const reserveA = raw(pool.reserve_a), reserveB = raw(pool.reserve_b);
  if (reserveA === null || reserveB === null) return null;
  return {token: tokenId, quote: other, tokenRaw: tokenIsA ? reserveA : reserveB, quoteRaw: tokenIsA ? reserveB : reserveA,
    fee: goodFee(pool.fee_bps) ? pool.fee_bps : null, active: pool.is_active === true};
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
 * archive's complete one), `xrsQuote` (the live XRS price {numerator, denominator}, raw xUSDC per raw
 * XRS, used to measure an xUSDC side), `floorXrsRaw` (default 1,000 XRS) and `tokenId` (the token being
 * priced; without it, the side that is not wXRS or xUSDC).
 *
 * Returns {pool, complete} for the open pool with the largest quote side at or above the floor, or
 * {none, complete} where none is 'no-pool' (the complete list has no wXRS or xUSDC pool), 'not-found'
 * (none found in an incomplete list, or an xUSDC pool that cannot be measured without the XRS price),
 * 'too-small' (every open one is under the floor) or 'closed' (every one found is closed or empty).
 */
export function pickPricePool(candidates, {complete = false, xrsQuote = null, floorXrsRaw = FLOOR_XRS_RAW, tokenId} = {}) {
  complete = complete === true;
  const floor = raw(floorXrsRaw) ?? FLOOR_XRS_RAW, ratio = xrsRatio(xrsQuote);
  let best = null, open = 0, unmeasured = 0, paired = 0;
  const seen = new Set();
  for (const pool of Array.isArray(candidates) ? candidates : []) {
    const id = poolId(pool), side = id && !seen.has(id) ? sides(pool, tokenId) : null;
    // A pool whose figures are not well formed supports no claim, not even "closed".
    if (!side || side.fee === null) continue;
    seen.add(id);
    paired++;
    if (!side.active || side.tokenRaw <= 0n || side.quoteRaw <= 0n) continue;
    open++;
    const size = quoteSideXrs(side, ratio);
    if (size === null) { unmeasured++; continue; }
    if (size < floor) continue;
    // Largest quote side wins; equal sizes go to the lower ID, so the choice never depends on read order.
    if (!best || size > best.size || size === best.size && id < best.id) best = {pool, size, id};
  }
  if (best) return {pool: best.pool, complete};
  if (!paired) return {none: complete ? 'no-pool' : 'not-found', complete};
  if (unmeasured) return {none: 'not-found', complete};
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
 * rule the pool itself follows (both divisions round down): never amount × spot. {quoteRaw, quote},
 * quoteRaw in the quote token's raw units as digit text; null when it cannot be worked out.
 */
export function saleValue(pool, tokenId, amountRaw) {
  const side = sides(pool, tokenId), amount = raw(amountRaw);
  if (!side || amount === null || side.fee === null || side.tokenRaw <= 0n || side.quoteRaw <= 0n) return null;
  const net = amount * (BPS - BigInt(side.fee)) / BPS;
  return {quoteRaw: String(side.quoteRaw * net / (side.tokenRaw + net)), quote: side.quote};
}

/**
 * The one add-up guard (1.3): true only when every figure is well formed and the balances read so
 * far plus the known pool reserves do not exceed the current supply. When it is false, no balance,
 * share, top-10 sentence or value of a holding is shown for the token.
 */
export function holdersAddUp(supplyRaw, balancesRaw, poolReservesRaw = []) {
  const supply = bigRaw(supplyRaw);
  if (supply === null || !Array.isArray(balancesRaw) || !Array.isArray(poolReservesRaw)) return false;
  let total = 0n;
  for (const value of [...balancesRaw, ...poolReservesRaw]) {
    const amount = bigRaw(value);
    if (amount === null) return false;
    total += amount;
    if (total > supply) return false;
  }
  return true;
}

/**
 * Everything the price block needs, in one answer (5.1, 5.2). With no price: {none, complete}.
 * Otherwise {pool, price: unitPrice(...), via}, where `via` ({pool, quote}) is what money.fromRatio
 * and the Fiat view take, or null when only the pool's terms may be shown: a network lookalike, a
 * network other than Mainnet, or reserves that are a kept copy rather than a fresh read.
 */
export function tokenPrice(candidates, {tokenId, decimals, complete, xrsQuote, floorXrsRaw, network = 'mainnet', lookalike = false, stale = false} = {}) {
  const choice = pickPricePool(candidates, {complete, xrsQuote, floorXrsRaw, tokenId});
  if (!choice.pool) return choice;
  const price = unitPrice(choice.pool, tokenId, decimals);
  if (!price) return {none: 'not-found', complete: choice.complete};
  const moneyAllowed = network === 'mainnet' && lookalike !== true && stale !== true && !isQuote(tokenId);
  return {pool: choice.pool, complete: choice.complete, price, via: moneyAllowed ? Object.freeze({pool: poolId(choice.pool), quote: price.quote}) : null};
}

/**
 * The exact ratio n / d as plain decimal text ("0.000321"), rounded once (half up) to the fewest
 * places that keep `significant` significant digits, at most `maxPlaces`. For the pool's own terms
 * ("1 MVMNT = 0.000321 wXRS"); the page puts it into the reader's number style. Null on bad input.
 */
export function ratioText(n, d, {significant = 4, maxPlaces = 18} = {}) {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' || n < 0n || d <= 0n || !Number.isInteger(significant) || significant < 1 || significant > 18 ||
    !Number.isInteger(maxPlaces) || maxPlaces < 0 || maxPlaces > 36) return null;
  let places = 0;
  const enough = pow10(significant - 1);
  while (places < maxPlaces && n * pow10(places) / d < enough) places++;
  const scaled = (2n * n * pow10(places) + d) / (2n * d);
  if (scaled === 0n && n > 0n) return null;     // smaller than the most places allowed: no figure, never 0
  const text = scaled.toString().padStart(places + 1, '0');
  const whole = places ? `${text.slice(0, -places)}.${text.slice(-places)}` : text;
  // Trailing zeros after the point say nothing in a price.
  return places ? whole.replace(/\.?0+$/, '') : whole;
}

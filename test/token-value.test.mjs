// Which pool may price a token, its exact unit price, what an amount would sell for,
// and the holder add-up guard. Synthetic pools only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {swapOutput} from '../src/market-samples.mjs';
import {pickPricePool, unitPrice, saleValue, holdersAddUp, holdersCheck, tokenPrice, ratioText, xrsQuoteFromPool, FLOOR_XRS_RAW, QUOTE_DECIMALS, NO_PRICE_REASONS,
  priceChange, changeText, holdingValue}
  from '../src/token-value.mjs';

const XRS = 1_000_000_000n, USDC = 1_000_000n;
// 1 XRS = 0.01423 xUSDC: raw xUSDC per raw XRS, as the price pool gives it.
const XRS_QUOTE = {numerator: '1423', denominator: '100000000'};
const pool = (id, tokenA, tokenB, reserveA, reserveB, extra = {}) =>
  ({id, token_a: tokenA, token_b: tokenB, reserve_a: String(reserveA), reserve_b: String(reserveB), fee_bps: 30, is_active: true, ...extra});
// 1,000,000 MVMNT (6 decimals) against 1,204 wXRS.
const MVMNT = 'mvmnt_764612', MVMNT_POOL = pool('lp_mvmnt_764612_xrs_pool', MVMNT, 'xrs_native', 1_000_000n * USDC, 1_204n * XRS);
const equal = (a, b) => a.n * b.d === b.n * a.d;

test('the unit price is the hand ratio of the reserves, for 6, 9, 0 and 18 decimals', () => {
  // 1 MVMNT = 1,204 / 1,000,000 wXRS = 0.001204.
  const six = unitPrice(MVMNT_POOL, MVMNT, 6);
  assert.ok(equal(six, {n: 1204n, d: 1_000_000n}));
  assert.equal(six.quote, 'xrs_native'); assert.equal(six.quoteSideRaw, String(1_204n * XRS));
  assert.equal(ratioText(six.n, six.d), '0.001204');

  // 9 decimals, token on side b, priced in xUSDC: 250 xUSDC for 5,000 ABC = 0.05 xUSDC.
  const nine = unitPrice(pool('p9', 'xeris_usdc', 'abc_1', 250n * USDC, 5_000n * XRS), 'abc_1', 9);
  assert.ok(equal(nine, {n: 1n, d: 20n})); assert.equal(nine.quote, 'xeris_usdc'); assert.equal(nine.quoteSideRaw, String(250n * USDC));

  // 0 decimals: 3 whole units against 2,000 wXRS = 666.666… wXRS each, rounded down.
  const zero = unitPrice(pool('p0', 'whole_1', 'xrs_native', 3n, 2_000n * XRS), 'whole_1', 0);
  assert.ok(equal(zero, {n: 2_000n, d: 3n}));
  assert.equal(ratioText(zero.n, zero.d), '666.6');

  // 18 decimals: 7 tokens (7e18 raw, still a u64) against 1,500 wXRS = 214.2857… wXRS each.
  const eighteen = unitPrice(pool('p18', 'big_1', 'xrs_native', 7n * 10n ** 18n, 1_500n * XRS), 'big_1', 18);
  assert.ok(equal(eighteen, {n: 1_500n, d: 7n}));
  assert.equal(ratioText(eighteen.n, eighteen.d, {significant: 6}), '214.285');

  // A pool that does not hold the token, a bad decimals value or an empty side prices nothing.
  assert.equal(unitPrice(MVMNT_POOL, 'other_1', 6), null);
  for (const decimals of [-1, 19, 1.5, '6']) assert.equal(unitPrice(MVMNT_POOL, MVMNT, decimals), null);
  assert.equal(unitPrice({...MVMNT_POOL, reserve_a: '0'}, MVMNT, 6), null);
  assert.deepEqual(QUOTE_DECIMALS, {xrs_native: 9, xeris_usdc: 6});
});

test('a price is rounded once, at the end, and down', () => {
  // 0.01449 to two significant digits is 0.014. Rounding to four places first (0.0145) and then
  // to two digits would give 0.015.
  assert.equal(ratioText(1449n, 100_000n, {significant: 2}), '0.014');
  // Never a figure the pool does not give: 2/3 is 0.6666, and 0.99999 is not 1.
  assert.equal(ratioText(2n, 3n), '0.6666');
  assert.equal(ratioText(99_999n, 100_000n), '0.9999');
  assert.equal(ratioText(999_999n, 1_000n), '999.9');
  assert.equal(ratioText(1n, 8n), '0.125');
  assert.equal(ratioText(10n, 1n), '10');
  assert.equal(ratioText(0n, 5n), '0');
  // Smaller than the most places allowed: no figure rather than 0.
  assert.equal(ratioText(1n, 10n ** 30n), null);
  assert.equal(ratioText(1n, 10n ** 18n), '0.000000000000000001');
  assert.equal(ratioText(999n, 10n ** 21n), null, 'below the smallest figure 18 places can write');
  for (const bad of [[1, 2n], [1n, 0n], [-1n, 2n]]) assert.equal(ratioText(...bad), null);
});

test('a price of 1,000 or more is grouped, and never written in scientific notation', () => {
  // 10,000,000,000 wXRS against 1 unit of a 0-decimal token; 1,000,000 xUSDC against 1 token of 18 decimals.
  const huge = unitPrice(pool('a2_huge', 'qa_huge', 'xrs_native', 1n, 10_000_000_000n * XRS), 'qa_huge', 0);
  assert.equal(ratioText(huge.n, huge.d), '10,000,000,000');
  const d18 = unitPrice(pool('a3_usdc18', 'qa_usdc18', 'xeris_usdc', 10n ** 18n, 1_000_000n * USDC), 'qa_usdc18', 18);
  assert.equal(ratioText(d18.n, d18.d), '1,000,000');
  assert.equal(ratioText(12_345_678n, 10n), '1,234,567');
  assert.equal(ratioText(1_234_567n, 1_000n), '1,234');
  assert.equal(ratioText(1n, 1n), '1');
  // The largest u64 against 1 raw unit, with 18 decimals on the token: 29 whole digits, grouped.
  const max = unitPrice(pool('a_max', 'qa_max', 'xrs_native', 1n, 18_446_744_073_709_551_615n), 'qa_max', 18);
  assert.equal(ratioText(max.n, max.d), '18,446,744,073,709,551,615,000,000,000');
  assert.doesNotMatch(ratioText(10n ** 36n, 1n), /e|E/);
  assert.equal(ratioText(10n ** 36n, 1n), '1' + ',000'.repeat(12));
});

test('the sale value is what the pool would pay after its fee, always below the spot value', () => {
  // Selling 100,000 MVMNT (a tenth of the pool) at a 0.3% fee.
  const amount = 100_000n * USDC, sale = saleValue(MVMNT_POOL, MVMNT, String(amount));
  const net = amount - amount * 30n / 10_000n, reserveToken = 1_000_000n * USDC, reserveQuote = 1_204n * XRS;
  assert.deepEqual(sale, {quoteRaw: String(reserveQuote * net / (reserveToken + net)), quote: 'xrs_native'});
  const spot = amount * reserveQuote / reserveToken;
  assert.ok(BigInt(sale.quoteRaw) < spot, 'a large amount moves the price');
  // Even with no fee, a sale moves the price.
  const free = saleValue({...MVMNT_POOL, fee_bps: 0}, MVMNT, amount);
  assert.ok(BigInt(free.quoteRaw) < spot && BigInt(free.quoteRaw) > BigInt(sale.quoteRaw));
  assert.deepEqual(saleValue(MVMNT_POOL, MVMNT, '0'), {quoteRaw: '0', quote: 'xrs_native'});
  for (const bad of ['-1', '1.5', 'abc', '18446744073709551616', null]) assert.equal(saleValue(MVMNT_POOL, MVMNT, bad), null);
  assert.equal(saleValue({...MVMNT_POOL, fee_bps: 10_000}, MVMNT, amount), null);
});

test('the sale value takes the fee the node’s way: the fee rounded down on its own, then taken from the input', () => {
  // One raw unit into a pool of 10,000,000,000 XRS against 1 unit: the fee rounds down to nothing,
  // so the unit buys half the pool. Rounding the input after the fee instead would pay 0.
  const lopsided = pool('p_one', 'xrs_native', 'one_unit', 10n ** 19n, 1n);
  assert.deepEqual(saleValue(lopsided, 'one_unit', '1'), {quoteRaw: '5000000000000000000', quote: 'xrs_native'});
  assert.equal(saleValue(lopsided, 'one_unit', '1').quoteRaw, String(swapOutput(1n, 10n ** 19n, 1n, 30)));
  // Mainnet's 141-unit swap at block 192,727: 141 raw xUSDC into the XRS / xUSDC pool paid 9,905,883 raw XRS.
  const before = pool('xrs-xusdc-mainnet-v1', 'xrs_native', 'xeris_usdc', 2_466_055_293_455n + 9_905_883n, 35_101_886n - 141n);
  assert.deepEqual(saleValue(before, 'xeris_usdc', '141'), {quoteRaw: '9905883', quote: 'xrs_native'});
  // Every case agrees with the site's own replay of the pool (market-samples.mjs swapOutput).
  for (const [amount, fee] of [[1n, 30], [333n, 30], [334n, 30], [100_000n * USDC, 30], [7n, 0], [10n ** 12n, 9_999]]) {
    const sale = saleValue({...MVMNT_POOL, fee_bps: fee}, MVMNT, String(amount));
    assert.equal(sale.quoteRaw, String(swapOutput(1_000_000n * USDC, 1_204n * XRS, amount, fee)), `${amount} at ${fee}`);
  }
});

test('the open pool with the largest quote side at or above the floor gives the price', () => {
  const small = pool('a_small', MVMNT, 'xrs_native', 1_000n, 1_500n * XRS);
  const big = pool('b_big', MVMNT, 'xrs_native', 1_000n, 2_000n * XRS);
  assert.deepEqual(pickPricePool([small, big, MVMNT_POOL], {complete: true}), {pool: big, complete: true});
  // xUSDC is measured in XRS through the live price: 42.69 xUSDC is 3,000 XRS, more than 2,000.
  const dollars = pool('c_usdc', 'xeris_usdc', MVMNT, 42_690_000n, 1_000n);
  assert.equal(pickPricePool([small, big, dollars], {xrsQuote: XRS_QUOTE}).pool, dollars);
  // Equal sizes go to the lower ID, whatever the read order.
  const twin = pool('a_twin', MVMNT, 'xrs_native', 5n, 2_000n * XRS);
  assert.equal(pickPricePool([big, twin]).pool, twin);
  assert.equal(pickPricePool([twin, big]).pool, twin);
  // The floor is 1,000 XRS: exactly at it gives a price, one raw unit under does not.
  assert.equal(FLOOR_XRS_RAW, 1_000n * XRS);
  const atFloor = pool('at', MVMNT, 'xrs_native', 10n, FLOOR_XRS_RAW);
  assert.equal(pickPricePool([atFloor]).pool, atFloor);
  assert.deepEqual(pickPricePool([{...atFloor, reserve_b: String(FLOOR_XRS_RAW - 1n)}], {complete: true}), {none: 'too-small', complete: true});
  // The owner can set another floor.
  assert.equal(pickPricePool([atFloor], {complete: true, floorXrsRaw: 2_000n * XRS}).none, 'too-small');
  // Without a token ID, the side that is not wXRS or xUSDC is the token.
  assert.equal(pickPricePool([MVMNT_POOL]).pool, MVMNT_POOL);
  assert.equal(pickPricePool([MVMNT_POOL], {tokenId: MVMNT}).pool, MVMNT_POOL);
  // pool_id and contract_id stand for id.
  const {id, ...bare} = MVMNT_POOL;
  assert.equal(pickPricePool([{...bare, contract_id: id}]).pool.contract_id, id);
});

test('every case with no price names its reason, and an incomplete list never says there is none', () => {
  // Nothing found: "not traded" only when the list is complete.
  assert.deepEqual(pickPricePool([], {complete: true}), {none: 'no-pool', complete: true});
  assert.deepEqual(pickPricePool([]), {none: 'not-found', complete: false});
  assert.deepEqual(pickPricePool(null), {none: 'not-found', complete: false});
  // One hop only: a pool against another user token does not count.
  const hop = pool('hop', MVMNT, 'other_token', 1_000n, 5_000n * XRS);
  assert.deepEqual(pickPricePool([hop], {complete: true, tokenId: MVMNT}), {none: 'no-pool', complete: true});
  assert.deepEqual(pickPricePool([hop], {complete: false, tokenId: MVMNT}), {none: 'not-found', complete: false});
  // Closed, or open but empty on either side: said only of a complete list.
  assert.equal(pickPricePool([{...MVMNT_POOL, is_active: false}], {complete: true}).none, 'closed');
  assert.equal(pickPricePool([{...MVMNT_POOL, reserve_b: '0'}], {complete: true}).none, 'closed');
  assert.equal(pickPricePool([{...MVMNT_POOL, reserve_a: '0'}], {complete: true}).none, 'closed');
  // Under the floor beats closed: the reason names the pool that is open.
  const tiny = pool('tiny', MVMNT, 'xrs_native', 10n, 5n * XRS);
  assert.equal(pickPricePool([{...MVMNT_POOL, id: 'shut', is_active: false}, tiny], {complete: true}).none, 'too-small');
  // An incomplete list says neither "too small" nor "closed": a larger open pool may be on a page
  // that was not read (the node's first page of pools, and Testnet).
  for (const found of [[tiny], [{...MVMNT_POOL, is_active: false}], [{...MVMNT_POOL, reserve_a: '0'}], [{...MVMNT_POOL, id: 'shut', is_active: false}, tiny]])
    assert.deepEqual(pickPricePool(found, {tokenId: MVMNT}), {none: 'not-found', complete: false});
  // A priced pool on page 2 gives "No price found." even when page 1 holds a small one of the same token.
  const pageOne = [tiny], pageTwo = pool('wflb_big', MVMNT, 'xrs_native', 1_000n, 50_000n * XRS);
  assert.deepEqual(pickPricePool(pageOne), {none: 'not-found', complete: false});
  assert.equal(pickPricePool([...pageOne, pageTwo], {complete: true}).pool, pageTwo);
  // An xUSDC pool cannot be measured without the XRS price: not found, never "too small", even in a complete list.
  assert.deepEqual(pickPricePool([pool('u', 'xeris_usdc', MVMNT, 500n * USDC, 1n)], {complete: true}), {none: 'not-found', complete: true});
  // A pool that pairs the token with wXRS or xUSDC but whose figures cannot be read supports no claim:
  // never "not traded", "closed" or "too small".
  for (const bad of [{...MVMNT_POOL, fee_bps: 10_000}, {...MVMNT_POOL, fee_bps: -1}, {...MVMNT_POOL, reserve_a: '-5'}, {...MVMNT_POOL, reserve_b: '1.5'},
    {...MVMNT_POOL, id: ''}, {...MVMNT_POOL, is_active: false, reserve_b: 'x'}])
    assert.deepEqual(pickPricePool([bad], {complete: true}), {none: 'not-found', complete: true}, JSON.stringify(bad));
  // Entries that are not pools of this token at all leave a complete list with no wXRS or xUSDC pool.
  for (const bad of [{...MVMNT_POOL, token_b: MVMNT}, 'pool', null])
    assert.equal(pickPricePool([bad], {complete: true}).none, 'no-pool', JSON.stringify(bad));
  // A pool listed twice is counted once.
  assert.equal(pickPricePool([MVMNT_POOL, {...MVMNT_POOL, reserve_b: '1'}]).pool, MVMNT_POOL);
  // Every reason is one of the four the page has words for.
  for (const answer of [pickPricePool([]), pickPricePool([], {complete: true}), pickPricePool([{...MVMNT_POOL, is_active: false}], {complete: true})])
    assert.ok(NO_PRICE_REASONS.includes(answer.none));
});

test('the holder add-up guard trips when holders and pools hold more than exists', () => {
  assert.equal(holdersAddUp('1000', ['400', '300'], ['300']), true);
  assert.equal(holdersAddUp('1000', ['400', '300'], ['301']), false);
  assert.equal(holdersAddUp(1000n, [], []), true);
  assert.equal(holdersAddUp('0', [], []), true);
  // Testnet MVMNT: the listed balances add up to 1.938 times the supply.
  const supply = 1_000_000_000n * USDC;
  assert.equal(holdersAddUp(String(supply), [String(supply), String(supply * 938n / 1000n)], []), false);
  // Sums past the u64 range are still exact.
  const u64 = '18446744073709551615';
  assert.equal(holdersAddUp(u64, [u64, '1'], []), false);
  assert.equal(holdersAddUp(String(2n * BigInt(u64)), [u64, u64]), true);
  // Anything malformed is no support for showing balances, and no support for saying the list adds
  // up to more than exists either: its own answer, so the page does not show that sentence.
  for (const args of [[null, []], ['10', 'x'], ['10', ['1.5']], ['10', [-1]], ['abc', ['1']], ['10', ['1'], null], ['10', ['20', 'x']]]) {
    assert.equal(holdersAddUp(...args), false, JSON.stringify(args));
    assert.equal(holdersCheck(...args), 'unreadable', JSON.stringify(args));
  }
  assert.equal(holdersCheck('1000', ['400', '300'], ['301']), 'too-many');
  assert.equal(holdersCheck('1000', ['400', '300'], ['300']), 'adds-up');
});

test('money is allowed only on Mainnet, for a token that is not a network lookalike, from a fresh read', () => {
  const options = {tokenId: MVMNT, decimals: 6, xrsQuote: XRS_QUOTE};
  const priced = tokenPrice([MVMNT_POOL], options);
  assert.equal(priced.pool, MVMNT_POOL); assert.equal(priced.complete, false);
  assert.ok(equal(priced.price, {n: 1204n, d: 1_000_000n}));
  assert.deepEqual(priced.via, {pool: 'lp_mvmnt_764612_xrs_pool', quote: 'xrs_native'});
  // A lookalike, Testnet or a kept copy of the reserves: the pool's terms only.
  for (const extra of [{lookalike: true}, {network: 'testnet'}, {stale: true}]) {
    const answer = tokenPrice([MVMNT_POOL], {...options, ...extra});
    assert.ok(equal(answer.price, priced.price), JSON.stringify(extra));
    assert.equal(answer.via, null, JSON.stringify(extra));
  }
  // No price passes the reason through; bad decimals find no price.
  assert.deepEqual(tokenPrice([], {...options, complete: true}), {none: 'no-pool', complete: true});
  assert.deepEqual(tokenPrice([MVMNT_POOL], {...options, decimals: 40}), {none: 'not-found', complete: false});
});

test('without an XRS price, an xUSDC pool is measured with the XRS / xUSDC pool\'s own reserves', () => {
  // Testnet: money has no XRS price. 20,000 xUSDC is far above the floor at 1 XRS = 0.01423 xUSDC.
  const COIN = 'coin_1', usdcPool = pool('pool_COIN_xeris_usdc_100', COIN, 'xeris_usdc', 4_878_048_780n * USDC, 20_000n * USDC);
  const xrsPool = {pool_id: 'xrs-xusdc-mainnet-v1', token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: 100_000_000n * XRS, reserve_b: 1_423_000n * USDC,
    fee_bps: 30, is_active: true};
  const quote = xrsQuoteFromPool(xrsPool);
  assert.deepEqual(quote, {numerator: String(1_423_000n * USDC), denominator: String(100_000_000n * XRS)});
  // Either way round gives the same quote; a closed, empty or other pool gives none.
  assert.deepEqual(xrsQuoteFromPool({...xrsPool, token_a: 'xeris_usdc', token_b: 'xrs_native', reserve_a: xrsPool.reserve_b, reserve_b: xrsPool.reserve_a}), quote);
  for (const bad of [{...xrsPool, is_active: false}, {...xrsPool, reserve_b: 0n}, {...xrsPool, token_b: 'abc_1'}, {...xrsPool, reserve_a: '1.5'}, null])
    assert.equal(xrsQuoteFromPool(bad), null, String(bad && JSON.stringify(bad, (k, v) => typeof v === 'bigint' ? String(v) : v)));
  assert.equal(pickPricePool([usdcPool], {xrsQuote: quote}).pool, usdcPool);
  // tokenPrice takes the pool's state when the XRS price is missing: the pool-terms price is shown,
  // and on Testnet no money.
  const options = {tokenId: COIN, decimals: 6, xrsQuote: null, xrsPool, network: 'testnet'};
  const answer = tokenPrice([usdcPool], options);
  assert.equal(answer.pool, usdcPool);
  assert.ok(equal(answer.price, {n: 20_000n, d: 4_878_048_780n}));
  assert.equal(ratioText(answer.price.n, answer.price.d), '0.0000041');
  assert.equal(answer.price.quoteSideRaw, String(20_000n * USDC));
  assert.equal(answer.via, null);
  // Without either source the pool cannot be measured, and no price is found.
  assert.equal(tokenPrice([usdcPool], {...options, xrsPool: null}).none, 'not-found');
  // A well-formed money price is used before the pool's reserves.
  // A pool where 1 XRS costs 100,000 xUSDC puts 20,000 xUSDC under the floor.
  const under = {...xrsPool, reserve_b: 10n ** 19n};
  assert.equal(tokenPrice([usdcPool], {...options, xrsQuote: XRS_QUOTE, xrsPool: under}).pool, usdcPool);
  assert.equal(tokenPrice([usdcPool], {...options, xrsPool: under}).none, 'not-found');
});

// ---- How a pool price moved, and what a holding would fetch ----
test('a price change is exact, cut toward zero, and capped above 1,000,000%', () => {
  // Quote side 1,000 → 1,189 against 500 tokens both times: 18.9%, said as 18.
  assert.deepEqual(priceChange({q0: '1000', t0: '500', q1: '1189', t1: '500'}), {direction: 'up', percent: 18n, less: false, more: false});
  // −4.9%: down 4, never 5.
  assert.deepEqual(priceChange({q0: '1000', t0: '1000', q1: '951', t1: '1000'}), {direction: 'down', percent: 4n, less: false, more: false});
  // ±0.5%: less than 1 either way.
  assert.deepEqual(priceChange({q0: '1000', t0: '1000', q1: '1005', t1: '1000'}), {direction: 'up', percent: 0n, less: true, more: false});
  assert.deepEqual(priceChange({q0: '1000', t0: '1000', q1: '995', t1: '1000'}), {direction: 'down', percent: 0n, less: true, more: false});
  // ×10,001 is exactly +1,000,000%; anything above it is "more than".
  assert.deepEqual(priceChange({q0: '1000', t0: '1000', q1: '10001000', t1: '1000'}), {direction: 'up', percent: 1_000_000n, less: false, more: false});
  assert.deepEqual(priceChange({q0: '1000', t0: '1000', q1: '10001001', t1: '1000'}), {direction: 'up', percent: 1_000_000n, less: false, more: true});
  // The token side moving changes the price the other way: 1,000 for 500, then 1,000 for 400 is up 25%.
  assert.deepEqual(priceChange({q0: '1000', t0: '500', q1: '1000', t1: '400'}).percent, 25n);
  assert.deepEqual(priceChange({q0: '7', t0: '3', q1: '14', t1: '6'}), {direction: 'none', percent: null, less: false, more: false});
  // Reserves near the top of u64 stay exact: one raw unit in 18,446,744,073,709,551,614 is far less than 1%, but not nothing.
  const top = '18446744073709551615', below = '18446744073709551614';
  assert.deepEqual(priceChange({q0: below, t0: top, q1: top, t1: top}), {direction: 'up', percent: 0n, less: true, more: false});
  assert.deepEqual(priceChange({q0: top, t0: '1', q1: top, t1: top}), {direction: 'down', percent: 99n, less: false, more: false});
  assert.equal(priceChange({q0: '1', t0: top, q1: top, t1: '1'}).more, true);
  // BigInt and safe integers are taken too; zero, negative or malformed reserves give nothing.
  assert.equal(priceChange({q0: 1000n, t0: 500, q1: '1189', t1: 500n}).percent, 18n);
  for (const bad of [{q0: '0', t0: '1', q1: '1', t1: '1'}, {q0: '1', t0: '1', q1: '1', t1: '0'}, {q0: '-1', t0: '1', q1: '1', t1: '1'},
    {q0: '1.5', t0: '1', q1: '1', t1: '1'}, {q0: '1', t0: '1', q1: '1'}, {}]) assert.equal(priceChange(bad), null, JSON.stringify(bad));
  assert.equal(priceChange(), null);
});

test('a price change in words: the 24-hour line, or a line led by the page\'s own words', () => {
  const day = change => changeText(change);
  assert.equal(day(priceChange({q0: '1000', t0: '500', q1: '1189', t1: '500'})), 'Up 18% in the pool in the last 24 hours');
  assert.equal(day(priceChange({q0: '1000', t0: '1000', q1: '951', t1: '1000'})), 'Down 4% in the pool in the last 24 hours');
  assert.equal(day(priceChange({q0: '1000', t0: '1000', q1: '1005', t1: '1000'})), 'Up less than 1% in the pool in the last 24 hours');
  assert.equal(day(priceChange({q0: '1000', t0: '1000', q1: '995', t1: '1000'})), 'Down less than 1% in the pool in the last 24 hours');
  assert.equal(day(priceChange({q0: '1', t0: '1', q1: '20000', t1: '1'})), 'Up more than 1,000,000% in the pool in the last 24 hours');
  assert.equal(day(priceChange({q0: '1', t0: '1', q1: '5000', t1: '1'})), 'Up 499,900% in the pool in the last 24 hours');
  assert.equal(day(priceChange({q0: '1', t0: '1', q1: '1', t1: '1'})), 'No change in the pool in the last 24 hours');
  const visit = change => changeText(change, {lead: 'Since your last visit'});
  assert.equal(visit(priceChange({q0: '100', t0: '1', q1: '124', t1: '1'})), 'Since your last visit: up 24%');
  assert.equal(visit(priceChange({q0: '1000', t0: '1000', q1: '995', t1: '1000'})), 'Since your last visit: down less than 1%');
  assert.equal(visit(priceChange({q0: '1', t0: '1', q1: '20000', t1: '1'})), 'Since your last visit: up more than 1,000,000%');
  assert.equal(visit(priceChange({q0: '1', t0: '1', q1: '1', t1: '1'})), null);
  // Each line is one of the site's number sentences: only the percent is a number.
  for (const text of [day(priceChange({q0: '1000', t0: '500', q1: '1189', t1: '500'})), visit(priceChange({q0: '100', t0: '1', q1: '124', t1: '1'}))])
    assert.match(text, /^(?:Up|Since your last visit: up) (%?\d[\d.,’'\s]*%?)(?: in the pool in the last 24 hours)?$/);
  // Another locale writes the percent its own way.
  assert.equal(changeText(priceChange({q0: '1000', t0: '500', q1: '1189', t1: '500'}), {locale: 'de-DE'}), 'Up 18\u00a0% in the pool in the last 24 hours');
  for (const bad of [null, {}, {direction: 'sideways'}, {direction: 'up', percent: 5}, {direction: 'up', percent: 0n, less: false, more: false}])
    assert.equal(changeText(bad), null, String(bad?.direction));
  assert.equal(changeText(priceChange({q0: '1', t0: '1', q1: '2', t1: '1'}), {lead: ''}), null);
});

// The BIG pool of the stand-in network: 800,000,000 BIG (9 decimals) against 250,000 wXRS, fee 30 bps.
const BIG = 'lp_zbig_aaaaaa', BIG_POOL = pool('lp_zbig_aaaaaa_xrs_pool', BIG, 'xrs_native', 800_000_000n * XRS, 250_000n * XRS);
const SUPPLY = String(1_000_000_000n * XRS);

test('a holding is valued at what its pool would pay for the whole of it, not at the spot price', () => {
  const whole = holdingValue([BIG_POOL], {tokenId: BIG, amountRaw: String(800_000_000n * XRS), supplyRaw: SUPPLY, complete: true, xrsQuote: XRS_QUOTE});
  assert.equal(whole.quoteRaw, '124812218327491');
  assert.equal(whole.quote, 'xrs_native');
  assert.deepEqual(whole.via, {pool: 'lp_zbig_aaaaaa_xrs_pool', quote: 'xrs_native'});
  assert.equal(whole.pool, BIG_POOL);
  assert.equal(whole.complete, true);
  // The spot value would be the pool's whole side, twice as much.
  assert.notEqual(whole.quoteRaw, String(250_000n * XRS));
  assert.equal(whole.quoteRaw, saleValue(BIG_POOL, BIG, String(800_000_000n * XRS)).quoteRaw);
  // 100,000,000 BIG: 27,703.679 wXRS, against 31,250 at spot.
  assert.equal(holdingValue([BIG_POOL], {tokenId: BIG, amountRaw: String(100_000_000n * XRS), supplyRaw: SUPPLY, xrsQuote: XRS_QUOTE}).quoteRaw.slice(0, 8), '27703679');
});

test('a holding takes the same pool the token page would: floor, closed, empty, ties, and an xUSDC side measured by the XRS price', () => {
  // A property check over random pools: whenever there is a value, it comes from the pool tokenPrice chooses.
  let seed = 7;
  const next = limit => { seed = (seed * 1103515245 + 12345) % 2147483648; return BigInt(seed % limit); };
  for (let round = 0; round < 300; round++) {
    const candidates = Array.from({length: 1 + Number(next(4))}, (_, n) => {
      const quote = next(2) ? 'xrs_native' : 'xeris_usdc', tokenFirst = next(2) === 1n;
      const quoteSide = quote === 'xrs_native' ? next(3000) * XRS : next(60) * USDC, tokenSide = (1n + next(1_000_000)) * XRS;
      return pool('p' + next(5), tokenFirst ? MVMNT : quote, tokenFirst ? quote : MVMNT, tokenFirst ? tokenSide : quoteSide, tokenFirst ? quoteSide : tokenSide,
        {is_active: next(5) !== 0n});
    });
    const complete = next(2) === 1n, price = tokenPrice(candidates, {tokenId: MVMNT, decimals: 6, complete, xrsQuote: XRS_QUOTE});
    const value = holdingValue(candidates, {tokenId: MVMNT, amountRaw: String(1_000n * USDC), complete, xrsQuote: XRS_QUOTE});
    if (price.pool && value.pool) assert.equal(value.pool, price.pool, `round ${round}`);
    else if (!price.pool) assert.deepEqual(value, {none: price.none, complete: price.complete}, `round ${round}`);
    else assert.equal(value.none, 'zero', `round ${round}`);
  }
  // A pool that holds more of the token than exists is no real pool: the next one prices it.
  const fake = pool('a_fake_pool', MVMNT, 'xrs_native', 2_000_000n * USDC, 900_000n * XRS);
  const value = holdingValue([fake, MVMNT_POOL], {tokenId: MVMNT, amountRaw: String(10n * USDC), supplyRaw: String(1_000_000n * USDC), complete: true, xrsQuote: XRS_QUOTE});
  assert.equal(value.pool, MVMNT_POOL);
  assert.equal(holdingValue([fake, MVMNT_POOL], {tokenId: MVMNT, amountRaw: String(10n * USDC), complete: true, xrsQuote: XRS_QUOTE}).pool, fake);
  assert.deepEqual(holdingValue([fake], {tokenId: MVMNT, amountRaw: '1', supplyRaw: String(1_000_000n * USDC), complete: true, xrsQuote: XRS_QUOTE}),
    {none: 'no-pool', complete: true});
});

test('a network token, a copy of one, another network, a kept pool and a sale of nothing are never valued through a pool', () => {
  const options = {amountRaw: String(1_000n * USDC), supplyRaw: String(1_000_000n * USDC), complete: true, xrsQuote: XRS_QUOTE};
  for (const tokenId of ['xrs_native', 'xeris_usdc'])
    assert.deepEqual(holdingValue([MVMNT_POOL], {...options, tokenId}), {none: 'network', complete: true}, tokenId);
  assert.deepEqual(holdingValue([MVMNT_POOL], {...options, tokenId: MVMNT, network: 'testnet'}), {none: 'network', complete: true});
  assert.deepEqual(holdingValue([MVMNT_POOL], {...options, tokenId: MVMNT, lookalike: true}), {none: 'copy', complete: true});
  assert.deepEqual(holdingValue([{...MVMNT_POOL, stale: true}], {...options, tokenId: MVMNT}), {none: 'kept', complete: true});
  assert.deepEqual(holdingValue([MVMNT_POOL], {...options, tokenId: MVMNT, amountRaw: '0'}), {none: 'zero', complete: true});
  // A few raw units against a pool whose token side is far larger than its quote side fetch less than one raw unit: nothing.
  const deep = pool('deep_pool', MVMNT, 'xrs_native', 1_000_000n * USDC * 1_000_000n, 2_000n * XRS);
  assert.deepEqual(holdingValue([deep], {...options, supplyRaw: null, tokenId: MVMNT, amountRaw: '100'}), {none: 'zero', complete: true});
  // A balance that is not a raw amount: no value worked out.
  assert.deepEqual(holdingValue([MVMNT_POOL], {...options, tokenId: MVMNT, amountRaw: '-5'}), {none: 'not-found', complete: true});
  // No candidates at all: the token page's own answer.
  assert.deepEqual(holdingValue([], {...options, tokenId: MVMNT}), {none: 'no-pool', complete: true});
  assert.deepEqual(holdingValue([], {...options, tokenId: MVMNT, complete: false}), {none: 'not-found', complete: false});
});

test('a holding\'s value rests on the live reserves alone: figures an archive copy carries beside them change nothing', () => {
  const options = {tokenId: MVMNT, amountRaw: String(5_000n * USDC), supplyRaw: String(1_000_000n * USDC), complete: true, xrsQuote: XRS_QUOTE};
  const plain = holdingValue([MVMNT_POOL], options);
  const carried = holdingValue([{...MVMNT_POOL, quote_side_xrs: String(1_204_000n * XRS).padStart(20, '0'), read_at_slot: 1, pool_id: MVMNT_POOL.id}], options);
  assert.equal(carried.quoteRaw, plain.quoteRaw);
  assert.equal(plain.quoteRaw, saleValue(MVMNT_POOL, MVMNT, String(5_000n * USDC)).quoteRaw);
});

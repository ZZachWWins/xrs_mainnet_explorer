// One pool's trades, as the archive's replay worked them out (history-client poolTrades(), already
// checked row by row: every pair of rows balances, each row is what its kind says). This module turns a
// page of them into what a Trades table shows, and says whether the list reaches the node's present. It
// reads nothing and writes no words: the page names each row ("Bought {token}", "Sold {token}", "Trade",
// "Liquidity added", "Pool created") and formats the amounts.

export const XRS_TOKEN = 'xrs_native', USDC_TOKEN = 'xeris_usdc';
const QUOTES = new Set([XRS_TOKEN, USDC_TOKEN]);
const KINDS = ['swap', 'liquidity_added', 'pool_created'];
const RAW = /^(?:0|[1-9]\d{0,19})$/, ID = /^[A-Za-z0-9_-]{1,128}$/;
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const pow10 = n => 10n ** BigInt(n);
const goodDecimals = value => Number.isInteger(value) && value >= 0 && value <= 255;
const slotOf = value => Number.isSafeInteger(value) && value >= 0;

/**
 * Which side of a pool a trade is named by, and priced in ('a' or 'b'): the side that is not wXRS or xUSDC, as
 * the pool's chart prices it. In the XRS / xUSDC pool, where both sides are, wXRS (side a) is the base.
 * `quoted` is false when neither side is wXRS or xUSDC: such a pool's trades are a plain "Trade".
 */
export function tradeBase(tokenA, tokenB) {
  const quoteA = QUOTES.has(tokenA), quoteB = QUOTES.has(tokenB);
  if (quoteA && quoteB) return Object.freeze({base: tokenA === XRS_TOKEN ? 'a' : 'b', quoted: true});
  if (quoteA) return Object.freeze({base: 'b', quoted: true});
  return Object.freeze({base: 'a', quoted: quoteB});
}

const amount = (side, raw) => typeof raw === 'string' && RAW.test(raw) ? Object.freeze({side, raw}) : null;

/**
 * The rows of one trades page, newest first, for the Trades table and its phone cards alike: each
 *   {key, kind, what, slot, timeMs, signature, link, into, out, price, wallet}
 * - what: 'bought' | 'sold' (the base side paid out of / into the pool), 'trade' (a pool of two tokens that are
 *   neither wXRS nor xUSDC), 'liquidity' or 'created';
 * - link: where the When cell leads: '/tx/<signature>', or '/block/<slot>' for a launch pool's creation, which has no
 *   transaction of its own;
 * - into, out: [{side: 'a'|'b', raw}] in the pool's raw units (out is [] for liquidity added and a creation);
 * - price: {n, d}, the exact price after the row of 1 whole base token in whole quote tokens (ratioText(n, d));
 * - wallet: {address} (the wallet that signed), {launch: <launch contract ID>} for a launch pool's creation, or null.
 * The earliest exact figures of a launch pool proven from after its creation are not a trade, and are left out.
 * `meta` = {token_a, token_b, decimals: {a, b}} from the page's own exact token reads; `base` overrides tradeBase().
 * Null when the answer has no rows array or a side's decimals are not known (the section is then not drawn).
 */
export function tradeRows(answer, {meta, base} = {}) {
  try {
    const rows = answer?.data;
    if (!Array.isArray(rows) || !meta || !goodDecimals(meta.decimals?.a) || !goodDecimals(meta.decimals?.b)) return null;
    const naming = tradeBase(meta.token_a, meta.token_b), side = base === 'a' || base === 'b' ? base : naming.base;
    const launchId = answer.replay?.start?.launch_id ?? null;
    const out = [];
    for (const row of rows) {
      if (row?.kind === 'first_known') continue;
      if (!row || !KINDS.includes(row.kind) || !slotOf(row.slot) || !RAW.test(row.reserve_a ?? '') || !RAW.test(row.reserve_b ?? '')) return null;
      const signature = typeof row.signature === 'string' && SIGNATURE.test(row.signature) ? row.signature : null;
      // Only a launch pool's creation is ever without its transaction (the archive's answer is checked for it).
      if (signature === null && row.kind !== 'pool_created') return null;
      const a = BigInt(row.reserve_a), b = BigInt(row.reserve_b);
      const [n, d] = side === 'a' ? [b * pow10(meta.decimals.a), a * pow10(meta.decimals.b)] : [a * pow10(meta.decimals.b), b * pow10(meta.decimals.a)];
      let what, into, gone = [];
      if (row.kind === 'swap') {
        const paid = row.side === 'a' || row.side === 'b' ? row.side : null, other = paid === 'a' ? 'b' : 'a';
        const given = paid && amount(paid, row['in_' + paid]), taken = paid && amount(other, row['out_' + other]);
        if (!given || !taken) return null;
        what = !naming.quoted ? 'trade' : paid === side ? 'sold' : 'bought';
        into = [given]; gone = [taken];
      } else {
        into = [amount('a', row.in_a), amount('b', row.in_b)];
        if (into.includes(null)) return null;
        what = row.kind === 'pool_created' ? 'created' : 'liquidity';
      }
      const launch = signature === null ? (typeof row.launch_contract === 'string' && ID.test(row.launch_contract) ? row.launch_contract : launchId) : null;
      const wallet = signature !== null && typeof row.signer === 'string' && ADDRESS.test(row.signer) ? Object.freeze({address: row.signer})
        : launch !== null && ID.test(launch) ? Object.freeze({launch}) : null;
      out.push(Object.freeze({key: `${row.slot}:${row.position}:${row.ix}`, kind: row.kind, what, slot: row.slot,
        timeMs: Number.isSafeInteger(row.block_time_ms) && row.block_time_ms > 0 ? row.block_time_ms : null, signature,
        link: signature !== null ? '/tx/' + signature : '/block/' + row.slot, into: Object.freeze(into), out: Object.freeze(gone),
        price: a > 0n && b > 0n ? Object.freeze({n, d}) : null, wallet}));
    }
    return Object.freeze(out);
  } catch { return null; }
}

/**
 * The one ending line of a pool page's history (chart and trades together), from the chart's answer
 * (price-history poolPriceHistory(), status 'ready'): null when the history reaches the node's present (the
 * replay runs on the live reserves); otherwise {throughSlot, reason} for "Prices and trades up to block N." and
 * the sentence that goes with `reason`: 'waiting' (the result of a newer trade is not known yet), 'check' (newer
 * trades wait for the node's figures to confirm them), 'stopped' (a later change cannot be worked out), or
 * 'behind'. N is the archive's complete_through_slot (every trade up to that block is listed) when it gives one,
 * else the last event's block. `live` is the pool's state from the node now; a missing or kept copy of it, or a
 * trades page that is itself a kept copy (`stale`), never lets the list be called complete.
 * `trades` is the trades answer the table is drawn from. When the chart's answer is not 'ready' (the prices
 * read could not be checked, as when both first pages are copies the site kept while the archive is down) and
 * that trades answer is a kept copy with rows, the line still comes, from the trades answer alone: N is its
 * complete_through_slot, else its newest row's block, and the reason is read from its replay.
 */
export function tradesEnding(history, live, {stale = false, trades = null} = {}) {
  const ending = history?.status === 'ready' ? history.ending : null;
  if (!ending) return keptTradesEnding(trades, stale);
  if (!slotOf(ending.throughSlot)) return null;
  const current = ending.complete === true && live && typeof live === 'object' && live.stale !== true && stale !== true;
  if (current) return null;
  const through = slotOf(ending.completeThroughSlot) ? ending.completeThroughSlot : ending.throughSlot;
  return Object.freeze({throughSlot: through, reason: ['waiting', 'check', 'stopped'].includes(ending.reason) ? ending.reason : 'behind'});
}
function keptTradesEnding(trades, stale) {
  if (!trades || typeof trades !== 'object' || !Array.isArray(trades.data) || trades.data.length === 0) return null;
  if (stale !== true && trades.coverage?.stale !== true) return null;
  const through = slotOf(trades.complete_through_slot) ? trades.complete_through_slot : trades.data[0]?.slot;
  if (!slotOf(through)) return null;
  const replay = trades.replay && typeof trades.replay === 'object' ? trades.replay : {};
  const reason = replay.waiting_for === 'check' ? 'check' : ['waiting', 'stopped'].includes(replay.status) ? replay.status : 'behind';
  return Object.freeze({throughSlot: through, reason});
}

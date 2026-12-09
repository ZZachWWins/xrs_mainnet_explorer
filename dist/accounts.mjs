// Presentation metadata only: first indexed activity is not key creation.
import {localCount} from './numbers.mjs';

const RAW = /^(0|[1-9][0-9]{0,19})$/;
const MAX = 18446744073709551615n;
const integer = value => Number.isSafeInteger(value) && value >= 0;
export function validateAccountAges(value) {
  if (value?.coverage?.chain_id !== 'xeris-mainnet-v4' || !/^[a-f0-9]{64}$/.test(value.generation) ||
      value.basis !== 'earliest_indexed_activity' || !Array.isArray(value.data) || value.data.length > 100 ||
      typeof value.truncated !== 'boolean' || !integer(value.coverage.indexed_from) || value.coverage.indexed_from < 1 ||
      !integer(value.coverage.tip?.slot) || value.coverage.tip.slot < value.coverage.indexed_from) throw Error('Account age metadata unavailable');
  const seen = new Set();
  for (const row of value.data) {
    if (!row || typeof row.address !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.address) || seen.has(row.address) ||
        !integer(row.first_seen_slot) || row.first_seen_slot < value.coverage.indexed_from || row.first_seen_slot > value.coverage.tip.slot ||
        row.first_seen_timestamp_ms !== null && (!integer(row.first_seen_timestamp_ms) || row.first_seen_timestamp_ms < 1 || row.first_seen_timestamp_ms > 8640000000000000))
      throw Error('Invalid account age metadata');
    seen.add(row.address);
  }
  // `stale` carries the archive's own mark that this list is behind the chain: a wallet missing from it may be newer.
  return {data:value.data, basis:value.basis, truncated:value.truncated, stale:value.coverage.stale === true};
}
function accountPrice(feed, now, allowExpired) {
  const market = feed?.market;
  if (feed?.schema_version !== '2' || feed.chain_id !== 'xeris-mainnet-v4' || feed.status !== 'ready' ||
      market?.token_id !== 'native_xrs' || market.decimals !== '9' || market.quote_token_id !== 'xeris_usdc' ||
      market.quote_decimals !== '6' || market.price_pool_id !== 'xrs-xusdc-mainnet-v1' || market.price_basis !== 'pool_spot' ||
      typeof market.price_quote_raw_numerator !== 'string' || typeof market.price_xrs_raw_denominator !== 'string' ||
      !RAW.test(market.price_quote_raw_numerator) || !RAW.test(market.price_xrs_raw_denominator) ||
      BigInt(market.price_quote_raw_numerator) <= 0n || BigInt(market.price_quote_raw_numerator) > MAX ||
      BigInt(market.price_xrs_raw_denominator) <= 0n || BigInt(market.price_xrs_raw_denominator) > MAX ||
      typeof feed.observed_at_ms !== 'string' || typeof feed.expires_at_ms !== 'string' ||
      !/^[0-9]{1,16}$/.test(feed.observed_at_ms) || !/^[0-9]{1,16}$/.test(feed.expires_at_ms) ||
      !integer(now) || BigInt(feed.observed_at_ms) > BigInt(now) + 2000n ||
      !allowExpired && BigInt(feed.expires_at_ms) <= BigInt(now) || BigInt(feed.expires_at_ms) <= BigInt(feed.observed_at_ms) ||
      BigInt(feed.expires_at_ms) - BigInt(feed.observed_at_ms) > 20000n) throw Error('Current XRS valuation unavailable');
  return Object.freeze({numerator:market.price_quote_raw_numerator,denominator:market.price_xrs_raw_denominator,
    observedAtMs:feed.observed_at_ms,expiresAtMs:feed.expires_at_ms,...(allowExpired?{stale:true}:{})});
}
export function validateAccountPrice(feed, now = Date.now()) { return accountPrice(feed, now, false); }
// Previously verified same-network values remain useful for browsing after the
// live quote window. They are explicitly marked stale and never used to quote
// or execute a trade.
export function validateStoredAccountPrice(feed, now = Date.now()) { return accountPrice(feed, now, true); }
export function accountUSD(raw, quote, now = Date.now()) {
  try {
    if (!quote || !RAW.test(String(raw)) || typeof raw === 'number' && !Number.isSafeInteger(raw) || BigInt(raw) > MAX ||
        !RAW.test(quote.numerator) || !RAW.test(quote.denominator) || BigInt(quote.denominator) <= 0n || BigInt(quote.numerator) <= 0n ||
        !/^[0-9]{1,16}$/.test(quote.expiresAtMs) || !/^[0-9]{1,16}$/.test(quote.observedAtMs) || !integer(now) ||
        BigInt(quote.expiresAtMs) <= BigInt(quote.observedAtMs) || BigInt(now) + 2000n < BigInt(quote.observedAtMs)) return null;
    const numerator = BigInt(raw) * BigInt(quote.numerator), denominator = BigInt(quote.denominator) * 10000n;
    if (numerator > 0n && numerator < denominator) return '<$0.01';
    const cents = (numerator + denominator / 2n) / denominator;
    return '$' + (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + (cents % 100n).toString().padStart(2,'0');
  } catch { return null; }
}
export function sortAccounts(entries, ages = [], key = 'age', direction = 'asc') {
  const map = new Map(ages.map(row => [row.address,row])), sign = direction === 'desc' ? -1 : 1;
  return [...entries].sort(([a,av],[b,bv]) => {
    let comparison = 0;
    if (key === 'age') {
      const as = map.get(a)?.first_seen_slot, bs = map.get(b)?.first_seen_slot;
      if (as == null || bs == null) return as == null && bs == null ? a.localeCompare(b) : as == null ? 1 : -1;
      comparison = as < bs ? -1 : as > bs ? 1 : 0;
    } else if (key === 'balance') comparison = BigInt(av) < BigInt(bv) ? -1 : BigInt(av) > BigInt(bv) ? 1 : 0;
    else comparison = a.localeCompare(b);
    return comparison * sign || a.localeCompare(b);
  });
}
export function accountFirstSeen(row) {
  if (!row) return 'Unavailable';
  if (row.first_seen_timestamp_ms === null && integer(row.first_seen_slot) && row.first_seen_slot > 0) return 'Block ' + localCount(row.first_seen_slot);
  if (!integer(row.first_seen_timestamp_ms) || row.first_seen_timestamp_ms < 1) return 'Unavailable';
  const date = new Date(row.first_seen_timestamp_ms);
  if (!Number.isFinite(date.getTime())) return 'Unavailable';
  return date.toLocaleString('en-US',{month:'short',day:'numeric',year:'numeric',hour:'2-digit',minute:'2-digit',timeZone:'UTC'}) + ' UTC';
}

// ---- The shared list of every Mainnet wallet (built on the server by src/accounts-snapshot.mjs) ----
export const ACCOUNTS_SNAPSHOT_PATH = '/.netlify/functions/accounts';
export const ACCOUNTS_SNAPSHOT_SCHEMA = 'xeris-accounts-snapshot-v2';
/**
 * unlisted: not in the archive's listing yet; rechecking: the balance may have changed since it was read; exposed: shown
 * as current, but read before a transaction whose effects may reach wallets it does not name (tracking.unattributed_slot).
 */
export const SNAPSHOT_FLAGS = Object.freeze({validator: 1, largest: 2, unlisted: 4, rechecking: 8, exposed: 16});
/** The most rows a list may hold: the server's limit (40,000) and its headroom for wallets only the node reports. */
export const MAX_SNAPSHOT_ROWS = 41_000;
const SNAPSHOT_COLUMNS = 'address,balance_raw,balance_slot,first_seen_slot,first_seen_timestamp_ms,flags';
const LISTING_STATES = ['complete', 'relisting', 'listing', 'unavailable'];
const WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const maybe = (value, check) => value === null || check(value);
/**
 * The list as the browser uses it, checked field by field; anything else throws. Rows keep the
 * server's figures: `raw` is null while a balance is still being read, `slot` is the block it
 * was read at, and the counts the page shows are worked out here from the rows themselves.
 * `recheckAfterMs`: how old a balance may be before it counts as re-checking (null when the
 * server does not say). `unattributedSlot`: the last block with a transaction whose effects may
 * reach wallets it does not name, while a balance shown as current was read before it (or null);
 * those rows carry the exposed flag. `throughSlot`: every transaction up to this block has been
 * matched to the wallets it names (null before the archive first answered). `checkedThroughMs`:
 * when that block was made, on the server's clock, so every transaction made before then has been
 * matched (null: not known since the list began); `matchClock` is false for an answer from before
 * that field, which then says nothing about it.
 */
export function validateAccountsSnapshot(value) {
  const bad = () => { throw Error('Invalid account list'); };
  if (!plainObject(value) || value.schema !== ACCOUNTS_SNAPSHOT_SCHEMA || value.network !== 'mainnet' || value.chain_id !== 'xeris-mainnet-v4' ||
      !integer(value.updated_at_ms)) bad();
  const node = value.node, listing = value.listing, largest = value.largest, refresh = value.refresh, tracking = value.tracking, balances = value.balances;
  if (!plainObject(node) || ![node.slot, node.total_accounts, node.total_transactions, node.validator_count].every(integer)) bad();
  if (!plainObject(listing) || !LISTING_STATES.includes(listing.status) || !maybe(listing.tip_slot, integer) || !maybe(listing.through_slot, integer) ||
      !maybe(listing.count, integer) || typeof listing.truncated !== 'boolean' || !integer(listing.limit) || !maybe(listing.listed_at_ms, integer) ||
      typeof listing.stale !== 'boolean' || ['complete', 'relisting'].includes(listing.status) !== (listing.tip_slot !== null)) bad();
  if (!maybe(largest, item => plainObject(item) && integer(item.slot) && integer(item.count) && integer(item.excluded_entries) && item.excluded_entries <= item.count)) bad();
  if (!plainObject(tracking) || !maybe(tracking.through_slot, integer) || !integer(tracking.gap_slot) ||
      !(tracking.unattributed_slot === undefined || maybe(tracking.unattributed_slot, integer)) ||
      !(tracking.checked_through_ms === undefined || maybe(tracking.checked_through_ms, integer))) bad();
  if (!plainObject(refresh) || !integer(refresh.poll_after_ms)) bad();
  // Optional, so an answer from before these fields still reads.
  if (!(balances === undefined || plainObject(balances) && (balances.recheck_after_ms === undefined || integer(balances.recheck_after_ms) && balances.recheck_after_ms > 0))) bad();
  if (value.columns?.join?.(',') !== SNAPSHOT_COLUMNS || !Array.isArray(value.rows) || value.rows.length > MAX_SNAPSHOT_ROWS) bad();
  const seen = new Set(), rows = [];
  let pending = 0, rechecking = 0, unlisted = 0, oldest = null, newest = null;
  for (const row of value.rows) {
    if (!Array.isArray(row) || row.length !== 6) bad();
    const [address, raw, slot, firstSeenSlot, firstSeenMs, flags] = row;
    if (typeof address !== 'string' || !WALLET.test(address) || seen.has(address) || !maybe(raw, item => typeof item === 'string' && RAW.test(item) && BigInt(item) <= MAX) ||
        !maybe(slot, integer) || (raw === null) !== (slot === null) || !maybe(firstSeenSlot, integer) ||
        !maybe(firstSeenMs, item => integer(item) && item >= 1 && item <= 8640000000000000) || !Number.isInteger(flags) || flags < 0 || flags > 31 ||
        raw === null && flags & (SNAPSHOT_FLAGS.rechecking | SNAPSHOT_FLAGS.exposed) ||
        flags & SNAPSHOT_FLAGS.rechecking && flags & SNAPSHOT_FLAGS.exposed ||
        flags & SNAPSHOT_FLAGS.unlisted && (firstSeenSlot !== null || firstSeenMs !== null)) bad();
    seen.add(address);
    if (raw === null) pending++;
    else { oldest = oldest === null ? slot : Math.min(oldest, slot); newest = newest === null ? slot : Math.max(newest, slot); }
    if (flags & SNAPSHOT_FLAGS.rechecking) rechecking++;
    if (flags & SNAPSHOT_FLAGS.unlisted) unlisted++;
    rows.push(Object.freeze({address, raw, slot, firstSeenSlot, firstSeenMs, flags}));
  }
  return Object.freeze({
    updatedAtMs: value.updated_at_ms,
    node: Object.freeze({slot: node.slot, totalAccounts: node.total_accounts, totalTransactions: node.total_transactions, validatorCount: node.validator_count}),
    listing: Object.freeze({status: listing.status, tipSlot: listing.tip_slot, throughSlot: listing.through_slot, count: listing.count,
      truncated: listing.truncated, limit: listing.limit, listedAtMs: listing.listed_at_ms, stale: listing.stale}),
    largest: largest ? Object.freeze({slot: largest.slot, count: largest.count, excluded: largest.excluded_entries}) : null,
    pollAfterMs: refresh.poll_after_ms,
    recheckAfterMs: balances?.recheck_after_ms ?? null,
    unattributedSlot: tracking.unattributed_slot ?? null,
    throughSlot: tracking.through_slot,
    checkedThroughMs: tracking.checked_through_ms ?? null,
    matchClock: tracking.checked_through_ms !== undefined,
    counts: Object.freeze({listed: rows.length, pending, rechecking, unlisted, oldestSlot: oldest, newestSlot: newest}),
    rows: Object.freeze(rows),
  });
}

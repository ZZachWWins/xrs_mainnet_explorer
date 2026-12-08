// Server side of the Wallets page on Mainnet: one shared list of every wallet, kept in this site's
// Netlify Blobs store and served by netlify/functions/accounts.mjs at /.netlify/functions/accounts.
//
// Why a server list: the node answers its 100 largest balances (GET /balances) and otherwise one
// address at a time, so a browser cannot list every wallet without hundreds of reads. Here one
// refresh at a time (a Blobs lease) reads, for every visitor at once:
//  * /v2/stats, /balances (the 100 largest), /v2/validators and /v2/account/<address> from the node;
//  * /history/coverage, /history/transactions and /history/accounts from the history archive.
// A refresh runs only when a visitor asks for a list that is due, never on a timer of its own.
//
// What the list claims, and no more:
//  * Every wallet: every address the archive's /history/accounts listing has (the archive's
//    "earliest indexed activity"), plus addresses new activity names after that listing, plus any
//    wallet the node reports among its largest or as a validator. A listing is taken again when
//    the node's count of ledger entries changes after the archive has moved on, when the archive's
//    coverage changes (a replaced block, a filled gap) and on a timer; never because the archive's
//    transaction count differs from the node's (they count different things).
//  * Balances: each is as read from the node at the block shown with it ("balance_slot"), never
//    "as of" a single block for the whole list. A wallet a transaction named after its read is
//    flagged re-checking and read again first; so is one older than maxBalanceAgeMs, or read before
//    a stretch of activity that could not be matched (gap_slot). Changes the network makes without
//    a transaction naming the wallet (block rewards to producers, expired orders, channels or tasks
//    paying out) are found when the wallet is next read: producers are read every refresh, every
//    other wallet in turn, oldest read first.
//  * Matching activity to wallets uses the archive's own record of each transaction (every
//    instruction, its signer and every address it names), and its own counts: the archive's count
//    of transactions between two of its tips must equal the transactions read for that range. The
//    baseline moves only after such a full match. A failed, skipped or partial read leaves it where
//    it was and marks nothing, so the next refresh matches the whole range; a range too large to
//    read, or a change in the archive's coverage, moves the baseline with an explicit gap instead:
//    every balance read before it is flagged re-checking and read again at the bounded rotation
//    rate. Neither case can start a burst of reads.
//
// Load: requests go out one at a time, at least spacingMs apart (warmSpacingMs while balances are
// first read), at most maxRequestsPerRefresh per refresh and hourlyRequestCap per rolling hour
// (counted in the stored state, across all instances). Each refresh keeps balanceReserveMs of its
// time for balance reads, so paging the archive never stops balances from being read.
//
// Time: everything one invocation does, Blobs calls included, ends inside invocationBudgetMs (the
// platform's limit is 10 s). Each Blobs call has its own deadline, and the SDK's network calls go
// through a fetch that is aborted when the invocation's work is over.
//
// Size limit: at most maxAccounts (40,000) addresses are listed, oldest first. The answer is about
// 95 bytes per wallet, so 40,000 wallets come to under 4 MB (3.75 MB measured with 44-character
// addresses): inside the 6 MB the platform returns from a function and the 6 MiB the browser accepts. Past the limit the answer says so
// (listing.truncated, listing.through_slot) and the page names the limit; nothing is left out
// silently. Going further needs a paged list from the node or an "after" filter on the archive.
//
// Everything here is read-only: GET requests to fixed public origins. A request cannot choose an
// upstream, a network, a store or a key, and no log line holds an address, a URL or a body.
import {createHash} from 'node:crypto';
import {NETWORKS, parsePublicJSON} from './network.mjs';
import {parseArchiveJSON, validateCoverage} from './history-client.mjs';

export const ACCOUNTS_CHAIN = NETWORKS.mainnet.chainId;
export const ACCOUNTS_STORE = 'xeris-explorer-accounts';
export const STATE_KEY = 'mainnet/accounts-state-v2.json';
export const LEASE_KEY = 'mainnet/accounts-refresh-lease-v2.json';
export const SNAPSHOT_SCHEMA = 'xeris-accounts-snapshot-v2';
export const ACCOUNTS_FUNCTION_PATH = '/.netlify/functions/accounts';
export const SNAPSHOT_COLUMNS = Object.freeze(['address', 'balance_raw', 'balance_slot', 'first_seen_slot', 'first_seen_timestamp_ms', 'flags']);
// unlisted: not in the archive's last listing (yet); rechecking: the balance shown may have changed since it was read.
export const ACCOUNT_FLAGS = Object.freeze({validator: 1, largest: 2, unlisted: 4, rechecking: 8});
export const DEFAULT_ORIGINS = Object.freeze({archive: NETWORKS.mainnet.origin, node: NETWORKS.mainnet.origin});
export const DEFAULT_LIMITS = Object.freeze({
  // How soon a list may be refreshed again (only ever when a visitor asks for it).
  freshMs: 60_000,              // steady state
  warmFreshMs: 20_000,          // while balances are still unread, or many are known to have changed
  listingFreshMs: 10_000,       // while the archive is being listed
  // Pacing: one request at a time, at least this far apart (start to start).
  spacingMs: 250,
  warmSpacingMs: 500,
  requestTimeoutMs: 4_000,
  minimumRequestMs: 750,        // no request starts with less time left than this
  archivePageMinMs: 2_000,      // no archive page starts with less time left than this (a 100-row page took about 1 s, at most 1.1 s, in the dry run)
  balanceReserveMs: 1_500,      // archive pages stop this much earlier still, so balances are read every refresh
  // Time of one invocation, Blobs calls included: the upstream phase ends early enough for the
  // state write and the lease release to finish inside invocationBudgetMs even at their deadlines.
  invocationBudgetMs: 9_000,    // the platform's limit is 10 s; this leaves room for a cold start
  refreshBudgetMs: 6_000,       // upstream phase of a refresh (it also ends 3 s before the invocation's end)
  initialBudgetMs: 4_500,       // the first build, while its visitor waits with nothing to show yet
  storeTimeoutMs: 1_000,        // each Blobs read and lease write
  storeWriteTimeoutMs: 2_000,   // the state write
  leaseMs: 30_000,              // longer than any invocation, so a crashed refresh frees it
  leaseMarginMs: 2_000,
  failureBackoffMs: 15_000,     // no new refresh this soon after one that failed
  rateLimitBackoffMs: 30_000,   // pause after HTTP 429/503 from the node
  archiveBackoffMs: 60_000,     // pause of archive reads after the archive failed
  // Load caps.
  maxRequestsPerRefresh: 30,
  hourlyRequestCap: 2_400,      // all refreshes together, over a rolling hour
  maxBalanceReads: 24,          // per refresh, steady state
  warmBalanceReads: 12,         // per refresh, while balances are still unread or many are known to have changed
  maxValidatorReads: 6,         // per refresh: producers' balances change every block
  maxAgeReads: 24,              // per refresh, balances read again only because of their age or a gap (inside the read cap above)
  rotateAfterMs: 1_800_000,     // a balance this old is read again when a refresh has room (oldest first)
  maxBalanceAgeMs: 3_600_000,   // a balance older than this is flagged re-checking
  maxActivityPages: 5,          // /history/transactions pages per refresh: ranges up to 500 transactions are matched
  maxArchivePages: 30,          // /history/accounts pages per refresh
  archiveRelistMs: 1_800_000,   // list the archive again at least this often (while visited)
  relistMinMs: 120_000,         // and never sooner than this, or three times the last listing's duration
  validatorsRefreshMs: 600_000,
  maxAccounts: 40_000,          // listing limit; see "Size limit" above
  memoMs: 5_000,                // per-instance reuse of the stored list
  staleAfterMs: 300_000,        // older lists are marked stale in the response headers
  cdnSeconds: 5,                // how long Netlify's CDN may share one answer
});

const STATE_SCHEMA = 'xeris-accounts-state-v2';
const STATE_COLUMNS = ['address', 'first_seen_slot', 'first_seen_timestamp_ms', 'balance_raw', 'balance_slot', 'balance_read_at_ms', 'changed_slot', 'flags'];
const {validator: VALIDATOR, largest: LARGEST, unlisted: UNLISTED, rechecking: RECHECKING} = ACCOUNT_FLAGS;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, HASH = /^[a-f0-9]{64}$/, CURSOR = /^[A-Za-z0-9_-]{1,1024}$/, SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{32,100}$/;
// The system program's own address is part of the chain, not a wallet anyone holds (the page leaves it out too).
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const RAW = /^(0|[1-9][0-9]{0,19})$/, U64 = 18446744073709551615n;
const MAX_BODY = 4_194_304, MAX_STATE_BYTES = 16 * 1024 * 1024, MAX_HOLD_MS = 600_000, ROW_HEADROOM = 1_000;
// Instructions whose effect on XRS balances is fully named by the transaction: its signer and the addresses it names.
const ATTRIBUTABLE = new Set(['native_transfer', 'token_mint', 'token_transfer', 'token_burn', 'stake', 'unstake', 'pq_key_register', 'wrap_xrs', 'unwrap_xrs']);
const HOUR_MS = 3_600_000, BUCKET_MS = 300_000;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nullable = (value, check) => value === null || check(value);
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class UpstreamError extends Error {
  constructor(code, message, {status = null, retryAfterMs = 0} = {}) {
    super(message); this.name = 'UpstreamError';
    Object.assign(this, {code, status, retryAfterMs});
  }
}

/** True for a base58 text that is exactly 32 bytes: a wallet address (the same rule as the page's isWalletAddress). */
export function isAddress(value) {
  if (typeof value !== 'string' || !ADDRESS.test(value)) return false;
  let number = 0n;
  for (const char of value) number = number * 58n + BigInt(ALPHABET.indexOf(char));
  return value.match(/^1*/)[0].length + (number === 0n ? 0 : Math.ceil(number.toString(16).length / 2)) === 32;
}
const listable = address => address !== SYSTEM_PROGRAM && isAddress(address);

/** Canonical decimal string for a raw u64 amount, or null. Unsafe JSON integers arrive as strings. */
export function rawU64(value) {
  if (typeof value === 'number' ? !Number.isSafeInteger(value) || value < 0 : typeof value !== 'string') return null;
  const text = String(value);
  return RAW.test(text) && BigInt(text) <= U64 ? text : null;
}

function retryAfterMs(value, now) {
  if (typeof value !== 'string' || value.length > 64) return 0;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.min(300_000, Math.max(0, Math.ceil(delay))) : 0;
}

/**
 * Sequential GET requests: a minimum spacing between starts, a shared deadline and a request cap.
 * A request never starts with less than its minimum time left (`minimumMs`, or the call's own).
 * Archive answers are parsed as the archive's JSON, the node's with big integers kept as digits.
 */
export function createRequestGate({fetchImpl = fetch, clock = Date.now, sleep = defaultSleep, spacingMs = DEFAULT_LIMITS.spacingMs,
  timeoutMs = DEFAULT_LIMITS.requestTimeoutMs, minimumMs = DEFAULT_LIMITS.minimumRequestMs, deadlineMs, maxRequests = Infinity}) {
  let lastStart = -Infinity, requests = 0, active = 0, peak = 0, queue = Promise.resolve();
  async function perform(url, {minimum = minimumMs, archive = false} = {}) {
    if (requests >= maxRequests) throw new UpstreamError('BUDGET', 'Refresh request limit reached');
    const wait = Math.max(0, lastStart + spacingMs - clock());
    if (deadlineMs - clock() - wait < minimum) throw new UpstreamError('BUDGET', 'Refresh time budget reached');
    if (wait > 0) await sleep(wait);
    lastStart = clock(); requests++; active++; peak = Math.max(peak, active);
    const controller = new AbortController();
    let timer, reader;
    // A request cut short by the refresh's own deadline ran out of time (BUDGET), which is no upstream failure.
    const limit = Math.max(1, Math.min(timeoutMs, deadlineMs - clock())), cut = limit < timeoutMs;
    const expiry = () => cut ? new UpstreamError('BUDGET', 'Refresh time budget reached') : new UpstreamError('TIMEOUT', 'Upstream request timed out');
    const expired = new Promise((_, reject) => { timer = setTimeout(() => { reject(expiry()); controller.abort(); }, limit); });
    try {
      const response = await Promise.race([fetchImpl(url, {method: 'GET', headers: {accept: 'application/json'},
        redirect: 'error', cache: 'no-store', credentials: 'omit', signal: controller.signal}), expired]);
      const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (Number(response.headers.get('content-length') || 0) > MAX_BODY) throw new UpstreamError('INVALID', 'Upstream response is too large');
      let body;
      if (response.body) {
        reader = response.body.getReader();
        const chunks = []; let size = 0;
        while (true) {
          const {done, value} = await Promise.race([reader.read(), expired]);
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BODY) throw new UpstreamError('INVALID', 'Upstream response is too large');
          chunks.push(value);
        }
        reader = null;
        const bytes = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        let text;
        try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
        catch { throw new UpstreamError('INVALID', 'Upstream response is not UTF-8'); }
        // The node labels some valid JSON text/plain; HTML error pages are never parsed.
        if (['application/json', 'text/plain'].includes(type) && text) {
          try { body = archive ? parseArchiveJSON(text) : parsePublicJSON(text); } catch { body = undefined; }
        }
      }
      return {status: response.status, headers: response.headers, type, body};
    } catch (error) {
      if (reader) void reader.cancel().catch(() => {});
      if (error instanceof UpstreamError) throw error;
      throw controller.signal.aborted ? expiry() : new UpstreamError('TRANSPORT', 'Upstream request failed');
    } finally { clearTimeout(timer); active--; }
  }
  // Calls are chained, so even concurrent callers never overlap upstream.
  const get = (url, options) => { const task = queue.then(() => perform(url, options)); queue = task.catch(() => {}); return task; };
  return Object.freeze({get, stats: () => ({requests, peak}), left: () => deadlineMs - clock()});
}

// 429 and 503 are explicit "slow down" answers (nginx rate limits answer 503 by default) and pause
// every node read. Other 5xx answers and dropped connections are what the node's per-address
// connection caps produce under load: transient, per request.
function jsonBody(result, what, now) {
  const retry = retryAfterMs(result.headers.get('retry-after'), now);
  if (result.status === 429 || result.status === 503) throw new UpstreamError('RATE_LIMITED', `${what} is rate limited`, {status: result.status, retryAfterMs: retry});
  if (result.status >= 500) throw new UpstreamError('UNAVAILABLE', `${what} is unavailable`, {status: result.status, retryAfterMs: retry});
  if (result.status !== 200) throw new UpstreamError('HTTP', `${what} returned HTTP ${result.status}`, {status: result.status});
  if (!object(result.body)) throw new UpstreamError('INVALID', `${what} returned an invalid response`);
  return result.body;
}
const invalid = what => new UpstreamError('INVALID', `${what} returned an invalid response`);

export async function readStats(gate, origin, now = Date.now()) {
  const body = jsonBody(await gate.get(origin + '/v2/stats'), 'Node statistics', now), data = body.data;
  if (body.success !== true || !object(data) || ![data.current_slot, data.total_accounts, data.total_transactions, data.validator_count].every(integer))
    throw invalid('Node statistics');
  return {slot: data.current_slot, total_accounts: data.total_accounts, total_transactions: data.total_transactions, validator_count: data.validator_count};
}

/** The node's largest balances. Ledger entries that are not wallet addresses are counted, not listed. */
export async function readLargestBalances(gate, origin, now = Date.now()) {
  const body = jsonBody(await gate.get(origin + '/balances'), 'Largest balances', now), entries = Object.entries(body);
  if (entries.length > 1000) throw invalid('Largest balances');
  const balances = new Map(); let excluded = 0;
  for (const [key, value] of entries) {
    const raw = rawU64(value);
    if (raw === null || key.length > 128) throw invalid('Largest balances');
    if (listable(key)) balances.set(key, raw); else excluded++;
  }
  return {balances, size: entries.length, excluded};
}

export async function readValidators(gate, origin, now = Date.now()) {
  const body = jsonBody(await gate.get(origin + '/v2/validators'), 'Validators', now);
  if (body.success !== true || !Array.isArray(body.data) || body.data.length > 10_000) throw invalid('Validators');
  const addresses = new Set();
  for (const row of body.data) {
    if (!object(row) || typeof row.address !== 'string') throw invalid('Validators');
    if (listable(row.address)) addresses.add(row.address);
  }
  return addresses;
}

export async function readBalance(gate, origin, address, now = Date.now()) {
  if (!isAddress(address)) throw invalid('Account');
  const body = jsonBody(await gate.get(`${origin}/v2/account/${address}`), 'Account balance', now), data = body.data;
  const raw = object(data) ? rawU64(data.balance) : null;
  if (body.success !== true || !object(data) || data.address !== address || raw === null) throw invalid('Account balance');
  return raw;
}

// An archive answer must say it is Mainnet's, in its headers and its coverage. 410 is a cursor the
// archive no longer serves; 503 its own "busy" or "not built yet". Neither pauses node reads.
async function archiveRead(gate, url, what, now, minimum) {
  const result = await gate.get(url, {archive: true, minimum});
  const network = result.headers.get('x-xeris-network'), chain = result.headers.get('x-xeris-chain-id');
  if (network !== null && network !== 'mainnet' || chain !== null && chain !== ACCOUNTS_CHAIN)
    throw new UpstreamError('BINDING', `${what} answered for another network`);
  if (result.status === 410) throw new UpstreamError('EXPIRED', `${what} page expired`, {status: 410});
  if (result.status === 503 || result.status === 429)
    throw new UpstreamError(result.body?.error?.code === 'not_ready' ? 'NOT_READY' : result.status === 429 ? 'RATE_LIMITED' : 'UNAVAILABLE',
      `${what} is not ready`, {status: result.status, retryAfterMs: retryAfterMs(result.headers.get('retry-after'), now)});
  const body = jsonBody(result, what, now);
  if (network !== 'mainnet' || chain !== ACCOUNTS_CHAIN) throw new UpstreamError('INVALID', `${what} response is not bound to Mainnet`);
  let coverage;
  try { coverage = validateCoverage(body); } catch { throw invalid(what); }
  const revision = coverage.revision === undefined || coverage.revision === null ? null : coverage.revision;
  if (revision !== null && !integer(revision)) throw invalid(what);
  return {body, coverage: {tip_slot: coverage.tip.slot, tip_hash: coverage.tip.hash, transactions: coverage.counts.transactions,
    indexed_from: coverage.indexed_from, revision, gaps_key: gapsKey(coverage.gaps), stale: coverage.stale === true}};
}
function gapsKey(gaps) {
  return gaps.length ? createHash('sha256').update(JSON.stringify(gaps.map(gap => [gap.from, gap.to]))).digest('hex').slice(0, 16) : '';
}

/** The archive's coverage: its tip, its own transaction count, its revision and gaps. */
export async function readCoverage(gate, origin, now = Date.now()) {
  return (await archiveRead(gate, origin + '/history/coverage', 'Archive coverage', now)).coverage;
}

/**
 * One /history/transactions page, newest first, bound to Mainnet and (for continuation pages) to
 * the first page's tip. Each row is reduced to what matching needs: its slot, signature, the
 * addresses it names (its signer included), whether every instruction is of a kind whose balance
 * effects those addresses cover, and its block time.
 */
export async function readActivityPage(gate, origin, cursor = null, snapshotTip = null, now = Date.now(), minimum) {
  if (cursor !== null && !CURSOR.test(cursor)) throw invalid('Archive activity');
  const {body, coverage} = await archiveRead(gate, origin + '/history/transactions' + (cursor ? '?cursor=' + cursor : ''), 'Archive activity', now, minimum);
  const tip = body.snapshot_tip;
  if (!Array.isArray(body.data) || body.data.length > 100 || !object(tip) || !integer(tip.slot) || typeof tip.hash !== 'string' || !HASH.test(tip.hash) ||
      tip.slot > coverage.tip_slot || !(body.cursor === null || typeof body.cursor === 'string' && CURSOR.test(body.cursor)))
    throw invalid('Archive activity');
  if (snapshotTip && (tip.slot !== snapshotTip.slot || tip.hash !== snapshotTip.hash)) throw invalid('Archive activity');
  let previous = null;
  const rows = body.data.map(row => {
    if (!object(row) || typeof row.signature !== 'string' || !SIGNATURE.test(row.signature) || !integer(row.slot) || row.slot > tip.slot ||
        !integer(row.position) || !Array.isArray(row.addresses) || row.addresses.length > 1024 || !Array.isArray(row.instructions) || row.instructions.length > 256)
      throw invalid('Archive activity');
    if (previous && (row.slot > previous.slot || row.slot === previous.slot && row.position >= previous.position)) throw invalid('Archive activity');
    previous = row;
    const named = new Set(row.addresses.filter(listable));
    if (listable(row.signer)) named.add(row.signer);
    const types = row.instructions.map(item => object(item) && object(item.decoded) && typeof item.decoded.type === 'string' && item.decoded.type.length <= 64 ? item.decoded.type : 'unknown');
    const attributable = types.length > 0 && types.every(type => ATTRIBUTABLE.has(type));
    const time = integer(row.block_time_ms) && row.block_time_ms > 0 && row.block_time_ms <= 8_640_000_000_000_000 ? row.block_time_ms : null;
    return {slot: row.slot, signature: row.signature, named: [...named], attributable, types, time};
  });
  return {snapshotTip: {slot: tip.slot, hash: tip.hash}, coverage, rows, cursor: body.cursor};
}

/** One /history/accounts page, bound to Mainnet and (for continuation pages) to the first page's snapshot. */
export async function readArchivePage(gate, origin, cursor = null, snapshotTip = null, now = Date.now(), minimum) {
  if (cursor !== null && !CURSOR.test(cursor)) throw invalid('Account archive');
  const {body, coverage} = await archiveRead(gate, origin + '/history/accounts' + (cursor ? '?cursor=' + cursor : ''), 'Account archive', now, minimum);
  const tip = body.snapshot_tip;
  if (body.basis !== 'earliest_indexed_activity' || !Array.isArray(body.data) || body.data.length > 100 ||
      !object(tip) || !integer(tip.slot) || tip.slot < coverage.indexed_from || tip.slot > coverage.tip_slot || typeof tip.hash !== 'string' || !HASH.test(tip.hash) ||
      !(body.cursor === null || typeof body.cursor === 'string' && CURSOR.test(body.cursor)) || body.truncated !== (body.cursor !== null))
    throw invalid('Account archive');
  if (snapshotTip && (tip.slot !== snapshotTip.slot || tip.hash !== snapshotTip.hash)) throw invalid('Account archive');
  const rows = body.data.map(row => {
    if (!object(row) || typeof row.address !== 'string' || !ADDRESS.test(row.address) || !integer(row.first_seen_slot) ||
        row.first_seen_slot < coverage.indexed_from || row.first_seen_slot > tip.slot ||
        row.first_seen_timestamp_ms !== null && (!integer(row.first_seen_timestamp_ms) || row.first_seen_timestamp_ms < 1 || row.first_seen_timestamp_ms > 8_640_000_000_000_000))
      throw invalid('Account archive');
    return [row.address, row.first_seen_slot, row.first_seen_timestamp_ms];
  });
  return {snapshotTip: {slot: tip.slot, hash: tip.hash}, rows, cursor: body.cursor, coverage};
}

const after = (a, b) => a[1] > b[1] || a[1] === b[1] && a[0] > b[0];

/**
 * Continue (or start) listing the archive. Returns the finished listing, the progress to resume on
 * the next refresh, or the error that stopped it. A page that cannot start with `minimumMs` left
 * waits for the next refresh. Past maxAccounts the listing ends as truncated: the oldest addresses
 * are kept and the answer says through which block the list is whole.
 */
export async function listArchive(gate, origin, paging, {maxArchivePages, maxAccounts, minimumMs, clock = Date.now}) {
  let state = paging ? {...paging, rows: paging.rows.slice()} : null, pages = 0;
  const seen = new Set(state ? state.rows.map(row => row[0]) : []);
  while (pages < maxArchivePages) {
    let page;
    try { page = await readArchivePage(gate, origin, state?.cursor ?? null, state?.snapshot_tip ?? null, clock(), minimumMs); }
    catch (error) {
      if (error.code === 'BUDGET') return {paging: state, pages};
      // An expired cursor (a load-balanced copy behind the first page, or a replaced block) or an
      // answer that is not the archive's starts the listing again; "busy" keeps its place.
      return {paging: ['EXPIRED', 'BINDING', 'INVALID'].includes(error.code) ? null : state, pages, error};
    }
    pages++;
    if (!state) state = {snapshot_tip: page.snapshotTip, revision: page.coverage.revision, indexed_from: page.coverage.indexed_from,
      gaps_key: page.coverage.gaps_key, stale: page.coverage.stale, cursor: null, rows: [], skipped: 0, last: null, started_at_ms: clock(), pages: 0};
    state.pages++;
    let truncated = false;
    for (const row of page.rows) {
      const last = state.last;
      if (seen.has(row[0]) || last && !after(row, last)) return {paging: null, pages, error: invalid('Account archive')};
      seen.add(row[0]); state.last = [row[0], row[1]];
      if (!listable(row[0])) { state.skipped++; continue; }
      if (state.rows.length >= maxAccounts) { truncated = true; break; }
      state.rows.push(row);
    }
    state.cursor = page.cursor;
    if (!page.cursor || truncated) {
      const lastKept = state.rows.at(-1);
      return {paging: null, pages, listing: {rows: state.rows, tip_slot: state.snapshot_tip.slot, tip_hash: state.snapshot_tip.hash, revision: state.revision,
        indexed_from: state.indexed_from, gaps_key: state.gaps_key, stale: state.stale, truncated,
        // Whole through the tip, or (cut at the limit) through the block before the last listed address's.
        through_slot: truncated ? Math.max(0, (lastKept ? lastKept[1] : state.snapshot_tip.slot) - 1) : state.snapshot_tip.slot,
        skipped: state.skipped, started_at_ms: state.started_at_ms, pages: state.pages}};
    }
  }
  return {paging: state, pages};
}

/**
 * Matches the archive's transactions after the tracking baseline to the addresses they name.
 *  matched:    every transaction in (baseline, tip] was read: the archive's count says so.
 *  behind:     the archive answered from a tip below the baseline (a copy behind); nothing to do.
 *  gap:        the range cannot be matched (too many transactions, a changed coverage, counts that
 *              disagree); the caller moves the baseline with an explicit gap.
 *  incomplete: a read failed or the time ran out; the baseline stays and nothing is marked.
 */
export async function matchActivity(gate, origin, tracking, {maxActivityPages, minimumMs, clock = Date.now}) {
  let cursor = null, tip = null, coverage = null, expected = 0, pages = 0;
  const found = [], seen = new Set();
  const read = async () => {
    for (let attempt = 0; ; attempt++) {
      try { return await readActivityPage(gate, origin, cursor, tip, clock(), minimumMs); }
      catch (error) { if (attempt >= 1 || !['TRANSPORT', 'TIMEOUT', 'UNAVAILABLE'].includes(error.code)) throw error; }
    }
  };
  while (true) {
    if (pages >= maxActivityPages) return {status: 'incomplete', pages, error: new UpstreamError('BUDGET', 'Activity page limit reached')};
    let page;
    try { page = await read(); } catch (error) { return {status: 'incomplete', pages, error}; }
    pages++;
    if (!tip) {
      tip = page.snapshotTip; coverage = page.coverage;
      if (coverage.revision !== tracking.revision || coverage.indexed_from !== tracking.indexed_from || coverage.gaps_key !== tracking.gaps_key)
        return {status: 'gap', reason: 'coverage', pages, tip, coverage};
      if (tip.slot < tracking.slot) return {status: 'behind', pages, tip, coverage};
      expected = coverage.transactions - tracking.count;
      if (expected < 0 || tip.slot === tracking.slot && expected !== 0) return {status: 'gap', reason: 'counts', pages, tip, coverage};
      if (expected > maxActivityPages * 100) return {status: 'gap', reason: 'too_many', pages, tip, coverage};
    }
    let reached = false;
    for (const row of page.rows) {
      if (row.slot <= tracking.slot) { reached = true; break; }
      if (seen.has(row.signature)) return {status: 'gap', reason: 'counts', pages, tip, coverage};
      seen.add(row.signature); found.push(row);
    }
    // The archive's own count says how many transactions the range holds: all of them read is a match.
    if (found.length === expected) return {status: 'matched', pages, tip, coverage, transactions: found.reverse()};
    if (found.length > expected || reached || !page.cursor) return {status: 'gap', reason: 'counts', pages, tip, coverage};
    cursor = page.cursor;
  }
}

/** When the archive must be listed (again), or null. Never because two services count transactions differently. */
export function listingDue(state, coverage, stats, now, limits) {
  if (state.paging) return 'continue';
  const listing = state.listing;
  if (!listing) return 'first';
  if (!coverage) return null;
  const spacing = Math.max(limits.relistMinMs, 3 * (listing.duration_ms || 0));
  if (now - listing.listed_at_ms < spacing) return null;
  if (coverage.revision !== listing.revision || coverage.indexed_from !== listing.indexed_from || coverage.gaps_key !== listing.gaps_key) return 'coverage';
  if (state.relist) return state.relist;
  // New ledger entries the archive has had time to index, and that new activity did not already name.
  if (stats.total_accounts !== listing.node_accounts && coverage.tip_slot > listing.through_slot) return 'accounts';
  if (now - listing.listed_at_ms >= Math.max(limits.archiveRelistMs, spacing)) return 'timer';
  return null;
}

const emptyRow = address => ({address, firstSeenSlot: null, firstSeenMs: null, balance: null, balanceSlot: null, readAt: null, changedSlot: null, flags: 0});
const decodeRows = rows => rows.map(([address, firstSeenSlot, firstSeenMs, balance, balanceSlot, readAt, changedSlot, flags]) =>
  ({address, firstSeenSlot, firstSeenMs, balance, balanceSlot, readAt, changedSlot, flags}));
const byFirstSeen = (a, b) => a.firstSeenSlot === null || b.firstSeenSlot === null
  ? (a.firstSeenSlot === null) - (b.firstSeenSlot === null) || (a.address < b.address ? -1 : 1)
  : a.firstSeenSlot - b.firstSeenSlot || (a.address < b.address ? -1 : 1);
const encodeRows = rows => [...rows.values()].sort(byFirstSeen)
  .map(row => [row.address, row.firstSeenSlot, row.firstSeenMs, row.balance, row.balanceSlot, row.readAt, row.changedSlot, row.flags]);

/**
 * Rows in a new listing's order, keeping what is known about each balance. Rows the listing does
 * not have stay when activity first named them after its tip: they count as listed when matching
 * has been continuous since that tip (`continuous`), so nothing is missing between the two.
 * Rows the node reports (largest, validator, or a balance read above zero) stay too, marked unlisted.
 */
export function mergeListing(rows, listing, {continuous = false} = {}) {
  const next = new Map();
  for (const [address, firstSeenSlot, firstSeenMs] of listing.rows) {
    const old = rows.get(address) ?? emptyRow(address);
    next.set(address, {...old, firstSeenSlot, firstSeenMs, flags: old.flags & ~UNLISTED});
  }
  for (const row of rows.values()) {
    if (next.has(row.address)) continue;
    if (row.firstSeenSlot !== null && row.firstSeenSlot > listing.tip_slot) next.set(row.address, continuous ? {...row, flags: row.flags & ~UNLISTED} : row);
    else if (row.flags & (LARGEST | VALIDATOR) || row.balance !== null && row.balance !== '0') next.set(row.address, {...row, flags: row.flags | UNLISTED});
  }
  return next;
}

/** Balances to read this refresh, most needed first: never read, dropped from the largest, producers, named by activity, then the oldest. */
export function planBalanceReads(rows, {dropped = new Set(), largestRead = false, now, gapSlot = 0, cap, limits}) {
  const never = [], droppedRows = [], validators = [], changed = [], rotation = [];
  for (const row of rows.values()) {
    if (largestRead && row.flags & LARGEST) continue; // read this refresh with the node's largest balances
    if (row.balance === null) never.push(row);
    else if (dropped.has(row.address)) droppedRows.push(row);
    else if (row.flags & VALIDATOR) validators.push(row);
    else if (row.changedSlot !== null) changed.push(row);
    else if (row.balanceSlot < gapSlot || now - (row.readAt ?? 0) >= limits.rotateAfterMs) rotation.push(row);
  }
  const oldest = (a, b) => (a.readAt ?? 0) - (b.readAt ?? 0) || (a.address < b.address ? -1 : 1);
  return [...never.sort(byFirstSeen), ...droppedRows.sort(oldest), ...validators.sort(oldest).slice(0, limits.maxValidatorReads),
    ...changed.sort(oldest), ...rotation.sort(oldest).slice(0, limits.maxAgeReads)].slice(0, cap);
}

/** Warm-up (slower, fewer reads) while balances are unread or many are known to have changed. */
export function pacingFor(state, limits) {
  if (!state || !state.listing) return {mode: 'warm', spacingMs: limits.warmSpacingMs, reads: limits.warmBalanceReads};
  let unread = 0, changed = 0;
  for (const row of state.rows) { if (row[3] === null) unread++; else if (row[6] !== null) changed++; }
  return unread > 0 || changed > limits.maxBalanceReads ? {mode: 'warm', spacingMs: limits.warmSpacingMs, reads: limits.warmBalanceReads}
    : {mode: 'steady', spacingMs: limits.spacingMs, reads: limits.maxBalanceReads};
}

// The tracking baseline: every archive transaction up to `slot` (its count `count`) has been matched to the
// wallets it names, continuously since `from_slot`. `stalls` counts refreshes in a row that could not finish matching.
const startTracking = (coverage, now, from = coverage.tip_slot) => ({slot: coverage.tip_slot, hash: coverage.tip_hash, count: coverage.transactions,
  revision: coverage.revision, indexed_from: coverage.indexed_from, gaps_key: coverage.gaps_key, from_slot: from, stalls: 0, matched_at_ms: now});
// Refreshes in a row that may fail to finish matching before the range counts as a gap. A failed or skipped read
// alone never moves the baseline; one that keeps failing must not stop tracking for good.
const MAX_STALLS = 3;

/**
 * One bounded refresh. Throws only when the node's statistics cannot be read (nothing is refreshed
 * then); every other failure keeps what is already known and is recorded by its code.
 */
export async function refreshAccounts(previous, {gate, origins = DEFAULT_ORIGINS, limits = DEFAULT_LIMITS, clock = Date.now, mode = 'background',
  pacing = pacingFor(previous, limits)}) {
  const startedAt = clock(), errors = [];
  const counts = {archive_pages: 0, activity_pages: 0, activity_txs: 0, unattributable: 0, discovered: 0, over_limit: 0, balance_reads: 0, match: 'none', listing: null,
    replaced: false};
  const note = (where, error) => { if (errors.length < 10) errors.push(`${where}:${error?.code || 'ERROR'}`); };
  const stats = await readStats(gate, origins.node, startedAt);
  const prevNode = previous?.node ?? null;
  const rows = new Map((previous ? decodeRows(previous.rows) : []).map(row => [row.address, row]));
  const maxRows = limits.maxAccounts + ROW_HEADROOM;
  let listing = previous?.listing ?? null, paging = previous?.paging ?? null, tracking = previous?.tracking ?? null;
  let gapSlot = previous?.gap_slot ?? 0, relist = previous?.relist ?? null, archive = previous?.archive ?? null;
  let retryNotBefore = 0, archiveNotBefore = previous?.archive_retry_not_before_ms ?? 0;
  const backoff = error => { if (error?.code === 'RATE_LIMITED')
    retryNotBefore = Math.max(retryNotBefore, clock() + Math.max(limits.rateLimitBackoffMs, error.retryAfterMs || 0)); };
  const archiveBackoff = error => { if (error && error.code !== 'BUDGET')
    archiveNotBefore = Math.max(archiveNotBefore, clock() + Math.max(limits.archiveBackoffMs, error.retryAfterMs || 0)); };
  // A replaced ledger moves the node's transaction count (or its slot, far) backwards: every balance
  // already read is in doubt (each is read again, at the capped rate), matching starts again and the
  // archive is listed again.
  if (prevNode && (stats.total_transactions < prevNode.total_transactions || stats.slot + 150 < prevNode.slot)) {
    for (const row of rows.values()) if (row.balance !== null) row.changedSlot = stats.slot;
    tracking = null; relist = 'replaced'; counts.replaced = true;
  }

  // 1. The node's largest balances: read every refresh, as of this refresh's slot.
  const dropped = new Set();
  let top = null;
  try { top = await readLargestBalances(gate, origins.node, clock()); } catch (error) { note('largest', error); backoff(error); }
  if (top) {
    for (const row of rows.values()) if (row.flags & LARGEST) {
      row.flags &= ~LARGEST;
      if (!top.balances.has(row.address)) dropped.add(row.address);
    }
    for (const [address, balance] of top.balances) {
      if (!rows.has(address)) { if (rows.size >= maxRows) { counts.over_limit++; continue; } rows.set(address, {...emptyRow(address), flags: UNLISTED}); }
      Object.assign(rows.get(address), {balance, balanceSlot: stats.slot, readAt: startedAt, changedSlot: null});
      rows.get(address).flags |= LARGEST;
    }
  }

  // 2. The archive's coverage, then 3. its new activity matched to wallets, before any listing.
  let coverage = null;
  if (!retryNotBefore && startedAt >= archiveNotBefore) {
    try { coverage = await readCoverage(gate, origins.archive, clock()); }
    catch (error) { note('coverage', error); archiveBackoff(error); }
  }
  if (coverage) {
    archive = {tip_slot: coverage.tip_slot, stale: coverage.stale, revision: coverage.revision, checked_at_ms: startedAt};
    // Matching cannot cover the range: every balance read before the gap is flagged re-checking and read again at the
    // bounded rotation rate, and new wallets in the range are found by listing the archive again.
    const gap = (reason, at) => {
      counts.match = 'gap:' + reason;
      gapSlot = Math.max(gapSlot, at.tip_slot);
      tracking = startTracking(at, clock());
      if (!relist) relist = 'gap';
    };
    // Discovery of new wallets is whole only when the rows already hold every address up to the baseline.
    const whole = () => Boolean(listing && listing.revision === coverage.revision && listing.through_slot >= tracking.slot);
    if (!tracking) { tracking = startTracking(coverage, clock()); counts.match = 'start'; }
    else if (coverage.revision !== tracking.revision || coverage.indexed_from !== tracking.indexed_from || coverage.gaps_key !== tracking.gaps_key) gap('coverage', coverage);
    else if (coverage.tip_slot < tracking.slot) counts.match = 'behind';
    else if (coverage.transactions === tracking.count) {
      // New blocks without a transaction: nothing to match, and no new address.
      if (coverage.tip_slot > tracking.slot) {
        if (whole()) listing = {...listing, through_slot: coverage.tip_slot};
        tracking = startTracking(coverage, clock(), tracking.from_slot); counts.match = 'empty';
      }
    } else {
      const result = await matchActivity(gate, origins.archive, tracking, {maxActivityPages: limits.maxActivityPages, minimumMs: limits.archivePageMinMs, clock});
      counts.activity_pages = result.pages;
      if (result.status === 'matched') {
        counts.match = 'matched';
        const wholeRange = whole();
        for (const tx of result.transactions) {
          counts.activity_txs++;
          if (!tx.attributable) counts.unattributable++;
          for (const address of tx.named) {
            const row = rows.get(address);
            if (!row) {
              if (rows.size >= maxRows) { counts.over_limit++; continue; }
              // A wallet first named here. Its first transaction is this one when the rows were whole before it;
              // otherwise it waits, unlisted, for a listing to say so.
              rows.set(address, {...emptyRow(address), firstSeenSlot: tx.slot, firstSeenMs: tx.time, flags: wholeRange ? 0 : UNLISTED});
              counts.discovered++;
              continue;
            }
            if (row.firstSeenSlot === null) { // a wallet the node reported before any indexed transaction named it
              Object.assign(row, {firstSeenSlot: tx.slot, firstSeenMs: tx.time});
              if (wholeRange) row.flags &= ~UNLISTED;
            }
            if (row.balance !== null && tx.slot > row.balanceSlot) row.changedSlot = Math.max(row.changedSlot ?? 0, tx.slot);
          }
        }
        if (wholeRange) listing = {...listing, through_slot: result.tip.slot};
        tracking = startTracking({...result.coverage, tip_slot: result.tip.slot, tip_hash: result.tip.hash}, clock(), tracking.from_slot);
      } else if (result.status === 'gap') gap(result.reason, {...result.coverage, tip_slot: result.tip.slot, tip_hash: result.tip.hash});
      else if (result.status === 'behind') counts.match = 'behind';
      else {
        counts.match = 'incomplete';
        if (result.error?.code !== 'BUDGET') { note('activity', result.error); archiveBackoff(result.error); }
        // The baseline stays and nothing is marked. Only matching that keeps failing turns into a gap.
        tracking = {...tracking, stalls: (tracking.stalls || 0) + 1};
        if (tracking.stalls >= MAX_STALLS) gap('stalled', coverage);
      }
    }
  }

  // 4. Validators: producers, whose balances change with every block.
  let validators = null;
  const validatorsDue = !previous?.validators || previous.validators.validator_count !== stats.validator_count ||
    startedAt - previous.validators.observed_at_ms >= limits.validatorsRefreshMs;
  if (validatorsDue && !retryNotBefore) {
    try { validators = await readValidators(gate, origins.node, clock()); }
    catch (error) { if (error.code !== 'BUDGET') note('validators', error); backoff(error); }
  }
  if (validators) {
    for (const row of rows.values()) row.flags = validators.has(row.address) ? row.flags | VALIDATOR : row.flags & ~VALIDATOR;
    for (const address of validators) if (!rows.has(address) && rows.size < maxRows) rows.set(address, {...emptyRow(address), flags: UNLISTED | VALIDATOR});
  }

  // 5. The archive listing, when due, in the time left after the reserve for balance reads.
  const due = !retryNotBefore && clock() >= archiveNotBefore ? listingDue({listing, paging, relist}, coverage, stats, startedAt, limits) : null;
  if (due) {
    counts.listing = due;
    // Until the first listing is whole there is little else to read, so it keeps no reserve.
    const step = await listArchive(gate, origins.archive, due === 'continue' ? paging : null,
      {maxArchivePages: limits.maxArchivePages, maxAccounts: limits.maxAccounts, minimumMs: limits.archivePageMinMs + (listing ? limits.balanceReserveMs : 0), clock});
    counts.archive_pages = step.pages;
    paging = step.paging ?? null;
    if (step.error) { note('listing', step.error); archiveBackoff(step.error); }
    if (step.listing) {
      const fresh = step.listing;
      // A listing taken from a copy behind the last one (same revision, lower tip) is not used.
      if (listing && fresh.revision === listing.revision && fresh.tip_slot < listing.tip_slot) note('listing', {code: 'BEHIND'});
      else {
        // Matching has been continuous since the listing's tip: every wallet first seen after it was named by a
        // matched transaction and kept, so the rows are whole through the baseline.
        const continuous = !fresh.truncated && Boolean(tracking) && tracking.revision === fresh.revision && tracking.from_slot <= fresh.tip_slot;
        const merged = mergeListing(rows, fresh, {continuous});
        rows.clear(); for (const [address, row] of merged) rows.set(address, row);
        const through = fresh.truncated ? fresh.through_slot : continuous ? Math.max(fresh.tip_slot, tracking.slot) : fresh.tip_slot;
        listing = {tip_slot: fresh.tip_slot, tip_hash: fresh.tip_hash, revision: fresh.revision, indexed_from: fresh.indexed_from, gaps_key: fresh.gaps_key,
          stale: fresh.stale, count: fresh.rows.length, truncated: fresh.truncated, through_slot: through, skipped: fresh.skipped,
          listed_at_ms: clock(), duration_ms: Math.max(0, clock() - fresh.started_at_ms), pages: fresh.pages, node_accounts: stats.total_accounts};
        // A listing that ends before a gap it was asked for leaves the request standing.
        if (!(relist === 'gap' && tracking && !continuous && fresh.tip_slot < tracking.slot)) relist = null;
      }
    }
  }
  if (rows.size > maxRows) throw new Error('Account list exceeds its bound');

  // 6. Balances. A dropped connection gets one more try; three failed attempts in a row end the
  // reads for this refresh, and unread rows keep their place for the next one.
  let attempts = 0, failures = 0;
  if (!retryNotBefore) {
    reading: for (const row of planBalanceReads(rows, {dropped, largestRead: top !== null, now: startedAt, gapSlot, cap: pacing.reads, limits})) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempts >= pacing.reads * 2) break reading;
        attempts++;
        try {
          const balance = await readBalance(gate, origins.node, row.address, clock());
          Object.assign(row, {balance, balanceSlot: stats.slot, readAt: clock(), changedSlot: null});
          counts.balance_reads++; failures = 0;
          break;
        } catch (error) {
          if (error.code === 'BUDGET') break reading;
          note('balance', error); backoff(error);
          if (retryNotBefore) break reading;
          // An answer refused for one wallet moves on to the next; dropped connections in a row end the reads.
          if (!['TRANSPORT', 'TIMEOUT', 'UNAVAILABLE'].includes(error.code)) break;
          if (++failures >= 3) break reading;
        }
      }
    }
  }
  const {requests} = gate.stats();
  return {
    schema: STATE_SCHEMA, network: 'mainnet', chain_id: ACCOUNTS_CHAIN, updated_at_ms: clock(),
    node: {...stats, observed_at_ms: startedAt},
    largest: top ? {slot: stats.slot, size: top.size, excluded: top.excluded, observed_at_ms: startedAt} : previous?.largest ?? null,
    validators: validators ? {observed_at_ms: startedAt, count: validators.size, validator_count: stats.validator_count} : previous?.validators ?? null,
    archive, listing, paging, tracking, gap_slot: gapSlot, relist,
    retry_not_before_ms: retryNotBefore, archive_retry_not_before_ms: archiveNotBefore,
    hourly: previous?.hourly ?? [], columns: STATE_COLUMNS, rows: encodeRows(rows),
    last_refresh: {at_ms: startedAt, duration_ms: clock() - startedAt, mode, pacing: pacing.mode, requests, errors, ...counts},
  };
}

/** Stored state is trusted only in its exact shape; anything else is rebuilt from the sources. */
export function validateState(value, limits = DEFAULT_LIMITS) {
  const tip = item => object(item) && integer(item.slot) && typeof item.hash === 'string' && HASH.test(item.hash);
  const revision = item => item === null || integer(item);
  if (!object(value) || value.schema !== STATE_SCHEMA || value.network !== 'mainnet' || value.chain_id !== ACCOUNTS_CHAIN ||
      !integer(value.updated_at_ms) || !object(value.node) || !integer(value.node.slot) || !integer(value.node.total_accounts) ||
      !integer(value.node.total_transactions) || !integer(value.node.validator_count) || !integer(value.retry_not_before_ms) ||
      !integer(value.archive_retry_not_before_ms) || !integer(value.gap_slot) || !nullable(value.relist, item => typeof item === 'string' && item.length <= 32) ||
      JSON.stringify(value.columns) !== JSON.stringify(STATE_COLUMNS) || !Array.isArray(value.rows) || value.rows.length > limits.maxAccounts + ROW_HEADROOM ||
      !nullable(value.archive, item => object(item) && integer(item.tip_slot) && typeof item.stale === 'boolean') ||
      !nullable(value.listing, item => object(item) && integer(item.tip_slot) && integer(item.through_slot) && integer(item.count) && typeof item.truncated === 'boolean' &&
        revision(item.revision) && integer(item.indexed_from) && typeof item.gaps_key === 'string' && integer(item.listed_at_ms) && integer(item.node_accounts) && typeof item.stale === 'boolean') ||
      !nullable(value.paging, item => object(item) && Array.isArray(item.rows) && item.rows.length <= limits.maxAccounts && tip(item.snapshot_tip) &&
        (item.cursor === null || typeof item.cursor === 'string' && CURSOR.test(item.cursor)) && revision(item.revision) && integer(item.started_at_ms)) ||
      !nullable(value.tracking, item => object(item) && integer(item.slot) && integer(item.count) && revision(item.revision) && integer(item.indexed_from) &&
        typeof item.gaps_key === 'string' && integer(item.from_slot) && item.from_slot <= item.slot && integer(item.stalls)) ||
      !nullable(value.largest, item => object(item) && integer(item.slot) && integer(item.size) && integer(item.excluded)) ||
      !nullable(value.validators, item => object(item) && integer(item.observed_at_ms) && integer(item.validator_count)) ||
      !Array.isArray(value.hourly) || value.hourly.length > 24 || !value.hourly.every(item => Array.isArray(item) && item.length === 2 && item.every(integer)) ||
      !object(value.last_refresh) || !Array.isArray(value.last_refresh.errors))
    throw new Error('Invalid stored account state');
  const seen = new Set();
  for (const row of value.rows) {
    if (!Array.isArray(row) || row.length !== STATE_COLUMNS.length) throw new Error('Invalid stored account row');
    const [address, firstSeenSlot, firstSeenMs, balance, balanceSlot, readAt, changedSlot, flags] = row;
    if (typeof address !== 'string' || !ADDRESS.test(address) || seen.has(address) || !nullable(firstSeenSlot, integer) ||
        !nullable(firstSeenMs, integer) || !nullable(balance, item => rawU64(item) === item) || !nullable(balanceSlot, integer) ||
        !nullable(readAt, integer) || !nullable(changedSlot, integer) || !Number.isInteger(flags) || flags < 0 || flags > 7 ||
        (balance === null) !== (balanceSlot === null) || (balance === null) !== (readAt === null))
      throw new Error('Invalid stored account row');
    seen.add(address);
  }
  if (value.paging) for (const row of value.paging.rows)
    if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== 'string' || !ADDRESS.test(row[0]) || !integer(row[1]) || !nullable(row[2], integer))
      throw new Error('Invalid stored account listing');
  return value;
}

// While the archive is listed, then while balances are first read, a list is due sooner.
export function interval(state, limits) {
  if (state.paging || !state.listing) return limits.listingFreshMs;
  return pacingFor(state, limits).mode === 'warm' ? limits.warmFreshMs : limits.freshMs;
}
export function due(state, now, limits) {
  if (now < state.retry_not_before_ms) return false;
  const age = now - state.updated_at_ms;
  if (age < 0) return false; // another instance's clock is ahead; never refresh in a loop
  return age >= interval(state, limits);
}

/** Requests made in the rolling hour before `now`, from the state's five-minute buckets. */
export function hourlyRequests(state, now) {
  return (state?.hourly ?? []).filter(([start]) => start > now - HOUR_MS).reduce((sum, [, count]) => sum + count, 0);
}
function addRequests(hourly, now, count) {
  const start = now - now % BUCKET_MS, kept = hourly.filter(([at]) => at > now - HOUR_MS).map(item => item.slice());
  const bucket = kept.find(([at]) => at === start);
  if (bucket) bucket[1] += count; else if (count > 0) kept.push([start, count]);
  return kept.slice(-24);
}

/**
 * The public answer: every listed wallet with its balance and where each figure comes from. It is
 * a function of the stored state alone (no clock), so one stored list always has one ETag.
 * `rechecking` is judged against the time the list was written.
 */
export function publicSnapshot(state, limits = DEFAULT_LIMITS) {
  let pending = 0, unlisted = 0, rechecking = 0, read = 0, total = 0n, oldest = null, newest = null;
  const at = state.updated_at_ms, gapSlot = state.gap_slot;
  const rows = state.rows.map(([address, firstSeenSlot, firstSeenMs, balance, balanceSlot, readAt, changedSlot, flags]) => {
    let shown = flags & (VALIDATOR | LARGEST | UNLISTED);
    if (balance === null) pending++;
    else {
      read++; total += BigInt(balance);
      oldest = oldest === null ? balanceSlot : Math.min(oldest, balanceSlot);
      newest = newest === null ? balanceSlot : Math.max(newest, balanceSlot);
      if (changedSlot !== null || balanceSlot < gapSlot || at - readAt > limits.maxBalanceAgeMs) { shown |= RECHECKING; rechecking++; }
    }
    if (flags & UNLISTED) unlisted++;
    // Where a wallet was first seen is the listing's figure; an unlisted row has none yet.
    return flags & UNLISTED ? [address, balance, balanceSlot, null, null, shown] : [address, balance, balanceSlot, firstSeenSlot, firstSeenMs, shown];
  });
  const listing = state.listing;
  return {
    schema: SNAPSHOT_SCHEMA, network: 'mainnet', chain_id: ACCOUNTS_CHAIN, updated_at_ms: at,
    node: {slot: state.node.slot, total_accounts: state.node.total_accounts, total_transactions: state.node.total_transactions,
      validator_count: state.node.validator_count},
    listing: listing
      ? {status: state.paging ? 'relisting' : 'complete', tip_slot: listing.tip_slot, through_slot: listing.through_slot, count: listing.count,
        truncated: listing.truncated, limit: limits.maxAccounts, listed_at_ms: listing.listed_at_ms, stale: listing.stale}
      : {status: state.paging ? 'listing' : state.archive ? 'listing' : 'unavailable', tip_slot: null, through_slot: null, count: null,
        truncated: false, limit: limits.maxAccounts, listed_at_ms: null, stale: false},
    archive: state.archive ? {tip_slot: state.archive.tip_slot, stale: state.archive.stale} : null,
    largest: state.largest ? {slot: state.largest.slot, count: state.largest.size, excluded_entries: state.largest.excluded} : null,
    tracking: {through_slot: state.tracking ? state.tracking.slot : null, gap_slot: gapSlot},
    balances: {read, pending, rechecking, total_raw: total.toString(), oldest_slot: oldest, newest_slot: newest, recheck_after_ms: limits.maxBalanceAgeMs},
    counts: {listed: rows.length, unlisted, node_total_accounts: state.node.total_accounts},
    refresh: {poll_after_ms: interval(state, limits), last_errors: state.last_refresh.errors.slice(0, 10)},
    columns: SNAPSHOT_COLUMNS, rows,
  };
}

/** Same semantics as the Netlify Blobs calls used here; for tests, the preview and dry runs. */
export function createMemoryStore() {
  const entries = new Map(); let version = 0;
  return {
    entries,
    async getWithMetadata(key) { const entry = entries.get(key); return entry ? {data: entry.data, etag: entry.etag, metadata: {}} : null; },
    async set(key, data, options = {}) {
      const entry = entries.get(key);
      if (options.onlyIfNew && entry || options.onlyIfMatch !== undefined && entry?.etag !== options.onlyIfMatch) return {modified: false};
      const etag = `"m${++version}"`;
      entries.set(key, {data: String(data), etag});
      return {modified: true, etag};
    },
  };
}

class StoreError extends Error { constructor(message) { super(message); this.code = 'STORE'; } }
async function withDeadline(operation, ms) {
  let timer;
  try { return await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => reject(new StoreError('The store did not answer in time')), ms); })]); }
  finally { clearTimeout(timer); }
}
/** Every Blobs call of one invocation with its own deadline: the state write the longer one. */
function boundStore(raw, limits) {
  return {
    getWithMetadata: (key, options) => withDeadline(() => raw.getWithMetadata(key, options), limits.storeTimeoutMs),
    set: (key, value, options) => withDeadline(() => raw.set(key, value, options), key === STATE_KEY ? limits.storeWriteTimeoutMs : limits.storeTimeoutMs),
  };
}
/**
 * The fetch the Blobs SDK is given: each of its requests ends at the per-call limit, and all of
 * them end when the invocation's work is over, so the SDK's own retries cannot outlive it.
 */
export function boundedFetch(fetchImpl, signal, timeoutMs) {
  return (input, options = {}) => {
    const signals = [signal, AbortSignal.timeout(timeoutMs)];
    if (options.signal) signals.push(options.signal);
    return fetchImpl(input, {...options, signal: AbortSignal.any(signals)});
  };
}

const ETAG = /^(?:W\/)?"([^"]{1,128})"$/;
function matchesETag(header, tag) {
  if (typeof header !== 'string' || header.length > 2048) return false;
  const wanted = ETAG.exec(tag)?.[1];
  return header.split(',').some(part => { const value = part.trim(); return value === '*' || ETAG.exec(value)?.[1] === wanted; });
}

/**
 * GET handler for the list. Serves the stored list; when it is due, exactly one caller (holding
 * the lease) refreshes it: after the response when the platform offers context.waitUntil,
 * otherwise before responding. Only the very first build, whose visitor has nothing to look at
 * yet, uses the shorter initial budget. `getStore({fetch})` opens the Blobs store for one
 * invocation; `store` replaces it in tests and dry runs. `log` receives one JSON line per refresh.
 */
export function createAccountsSnapshotHandler({store = null, getStore = null, fetchImpl = globalThis.fetch, clock = Date.now, sleep = defaultSleep,
  origins = DEFAULT_ORIGINS, limits: overrides = {}, randomId = () => globalThis.crypto.randomUUID(), edgeCache = true,
  log = line => console.log(line), storeFetch = globalThis.fetch} = {}) {
  const limits = {...DEFAULT_LIMITS, ...overrides};
  if (Object.keys(overrides).some(key => !Object.hasOwn(DEFAULT_LIMITS, key) || !integer(overrides[key]))) throw new Error('Invalid account snapshot limits');
  if (!store && typeof getStore !== 'function') throw new Error('An account snapshot store is required');
  let memo = null, storeLoggedAt = -Infinity;
  const say = value => { try { log(JSON.stringify(value)); } catch { /* logging is best effort */ } };

  async function open(signal) {
    return boundStore(store ?? await withDeadline(() => getStore({fetch: boundedFetch(storeFetch, signal, limits.storeWriteTimeoutMs)}), limits.storeTimeoutMs), limits);
  }
  // The stored list with its rendered answer, reused for memoMs by one instance.
  const entry = (state, etag) => ({state, etag, rendered: null});
  async function load(remote, force = false) {
    const now = clock();
    if (!force && memo && now >= memo.readAt && now - memo.readAt < limits.memoMs) return memo.current;
    const result = await remote.getWithMetadata(STATE_KEY, {type: 'text', consistency: 'strong'});
    let current = null;
    if (result) {
      if (memo?.current && memo.current.etag === result.etag && memo.current.state) current = memo.current;
      else {
        let state = null;
        try { if (typeof result.data === 'string' && result.data.length <= MAX_STATE_BYTES) state = validateState(JSON.parse(result.data), limits); } catch { /* rebuilt below */ }
        current = entry(state, result.etag);
      }
    }
    memo = {current, readAt: now};
    return current;
  }
  function render(current) {
    if (!current.rendered) {
      const body = JSON.stringify(publicSnapshot(current.state, limits));
      current.rendered = {body, tag: `"acc2-${createHash('sha256').update(body).digest('hex').slice(0, 24)}"`};
    }
    return current.rendered;
  }
  async function acquireLease(remote, now) {
    const id = randomId(), value = JSON.stringify({id, until_ms: now + limits.leaseMs});
    const existing = await remote.getWithMetadata(LEASE_KEY, {type: 'text', consistency: 'strong'});
    if (existing) {
      let held = false;
      // A lease further ahead than any refresh or backoff (a skewed clock) is replaced.
      try { const lease = JSON.parse(existing.data); held = integer(lease?.until_ms) && lease.until_ms > now && lease.until_ms - now <= MAX_HOLD_MS; }
      catch { /* an unreadable lease is replaced */ }
      if (held) return null;
    }
    const written = await remote.set(LEASE_KEY, value, existing ? {onlyIfMatch: existing.etag} : {onlyIfNew: true});
    return written?.modified ? {id, etag: written.etag, until: now + limits.leaseMs} : null;
  }
  async function refresh(remote, mode, handlerStart) {
    const report = {mode, outcome: 'failed', duration_ms: 0, requests: 0};
    let lease = null, holdUntil = 0;
    try {
      try { lease = await acquireLease(remote, clock()); } catch (error) { report.outcome = 'failed:' + (error?.code || 'STORE'); return null; }
      if (!lease) { report.outcome = 'lease_held'; return null; }
      let latest;
      try { latest = await load(remote, true); } // another instance may have refreshed meanwhile
      catch (error) { report.outcome = 'failed:' + (error?.code || 'STORE'); return null; }
      if (latest?.state && !due(latest.state, clock(), limits)) { report.outcome = 'not_due'; return latest; }
      const previous = latest?.state ?? null;
      const used = hourlyRequests(previous, clock());
      report.hour_requests = used;
      const pacing = pacingFor(previous, limits);
      report.pacing = pacing.mode;
      const start = clock();
      const deadlineMs = Math.min(handlerStart + limits.invocationBudgetMs - limits.storeWriteTimeoutMs - limits.storeTimeoutMs,
        start + (mode === 'initial' ? limits.initialBudgetMs : limits.refreshBudgetMs), lease.until - limits.leaseMarginMs);
      const allowed = Math.min(limits.maxRequestsPerRefresh, limits.hourlyRequestCap - used);
      if (allowed < 3 || deadlineMs - start < 2 * limits.minimumRequestMs) {
        report.outcome = allowed < 3 ? 'hourly_cap' : 'skipped_time';
        // At the hourly cap, the next try waits for the oldest counted requests to leave the hour.
        if (allowed < 3 && previous) {
          const oldest = Math.min(...previous.hourly.map(([at]) => at).filter(at => at > clock() - HOUR_MS));
          const waited = {...previous, retry_not_before_ms: Math.max(previous.retry_not_before_ms, Number.isFinite(oldest) ? oldest + HOUR_MS : clock() + BUCKET_MS)};
          const written = await remote.set(STATE_KEY, JSON.stringify(waited), {onlyIfMatch: latest.etag}).catch(() => null);
          if (written?.modified) memo = {current: entry(waited, written.etag), readAt: clock()};
        }
        return null;
      }
      const gate = createRequestGate({fetchImpl, clock, sleep, spacingMs: pacing.spacingMs, timeoutMs: limits.requestTimeoutMs,
        minimumMs: limits.minimumRequestMs, deadlineMs, maxRequests: allowed});
      let next;
      try { next = await refreshAccounts(previous, {gate, origins, limits, clock, mode, pacing}); }
      catch (error) {
        report.requests = gate.stats().requests;
        report.outcome = 'failed:' + (error?.code || 'ERROR');
        // Keep the lease as a backoff, honouring an upstream Retry-After.
        holdUntil = clock() + Math.min(MAX_HOLD_MS, Math.max(limits.failureBackoffMs, error?.retryAfterMs || 0));
        return null;
      }
      next.hourly = addRequests(previous?.hourly ?? [], clock(), next.last_refresh.requests);
      Object.assign(report, {requests: next.last_refresh.requests, balance_reads: next.last_refresh.balance_reads, archive_pages: next.last_refresh.archive_pages,
        activity_pages: next.last_refresh.activity_pages, activity_txs: next.last_refresh.activity_txs, unattributable: next.last_refresh.unattributable,
        discovered: next.last_refresh.discovered, match: next.last_refresh.match, listing: next.last_refresh.listing, over_limit: next.last_refresh.over_limit,
        errors: next.last_refresh.errors});
      const body = JSON.stringify(next);
      if (body.length > MAX_STATE_BYTES) { report.outcome = 'failed:STATE_SIZE'; return null; }
      let written;
      try { written = await remote.set(STATE_KEY, body, latest ? {onlyIfMatch: latest.etag} : {onlyIfNew: true}); }
      catch (error) { report.outcome = 'failed:' + (error?.code || 'STORE'); return null; }
      if (!written?.modified) { report.outcome = 'conflict'; return null; }
      const current = entry(next, written.etag);
      memo = {current, readAt: clock()};
      const summary = publicSnapshot(next, limits);
      Object.assign(report, {outcome: 'written', rows: summary.counts.listed, pending: summary.balances.pending, rechecking: summary.balances.rechecking,
        unlisted: summary.counts.unlisted, listing_status: summary.listing.status, truncated: summary.listing.truncated});
      return current;
    } finally {
      report.duration_ms = clock() - handlerStart;
      if (lease) await remote.set(LEASE_KEY, JSON.stringify({id: lease.id, until_ms: holdUntil}), {onlyIfMatch: lease.etag}).catch(() => {});
      // One line per refresh attempt: counts and codes only, never an address, a URL or a body.
      say({accounts_refresh: report});
    }
  }
  const base = {'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': ACCOUNTS_CHAIN};
  const reply = (status, body, extra = {}) => new Response(JSON.stringify(body), {status, headers: {...base, 'cache-control': 'no-store, max-age=0', ...extra}});
  function serve(request, current, refreshing) {
    const now = clock(), state = current.state, {body, tag} = render(current);
    const headers = {...base, 'cache-control': 'no-store, max-age=0', etag: tag, 'x-xeris-observed-at': String(state.updated_at_ms),
      'x-xeris-snapshot-age': String(Math.max(0, Math.floor((now - state.updated_at_ms) / 1000))),
      ...(refreshing ? {'x-xeris-refreshing': '1'} : {}), ...(now - state.updated_at_ms > limits.staleAfterMs ? {'x-xeris-data-state': 'stale'} : {})};
    if (matchesETag(request.headers.get('if-none-match'), tag)) return new Response(null, {status: 304, headers});
    // Only a whole answer may be shared by the CDN, and only briefly; errors and 304s never are.
    if (edgeCache) Object.assign(headers, {'netlify-cdn-cache-control': `public, s-maxage=${limits.cdnSeconds}`, 'netlify-vary': 'query'});
    return new Response(body, {status: 200, headers});
  }
  const unavailable = (message, code = 'unavailable') => reply(503, {schema: SNAPSHOT_SCHEMA, status: code, message}, {'retry-after': '5'});
  return async function handle(request, context) {
    const handlerStart = clock();
    if (request.method !== 'GET') return reply(405, {schema: SNAPSHOT_SCHEMA, status: 'invalid_request', message: 'Only GET is supported.'}, {allow: 'GET'});
    let url;
    try { url = new URL(request.url); } catch { return reply(400, {schema: SNAPSHOT_SCHEMA, status: 'invalid_request', message: 'Invalid URL.'}); }
    if (url.pathname !== ACCOUNTS_FUNCTION_PATH) return reply(404, {schema: SNAPSHOT_SCHEMA, status: 'invalid_request', message: 'Unknown accounts route.'});
    if (url.search) return reply(400, {schema: SNAPSHOT_SCHEMA, status: 'invalid_request', message: 'The account list takes no query parameters.'});
    const run = new AbortController();
    let background = false;
    try {
      let remote, current;
      try { remote = await open(run.signal); current = await load(remote); }
      catch {
        if (clock() - storeLoggedAt > 60_000) { storeLoggedAt = clock(); say({accounts_store: 'unavailable'}); }
        return unavailable('Account storage is temporarily unavailable.');
      }
      if (current?.state && !due(current.state, clock(), limits)) return serve(request, current, false);
      if (current?.state && typeof context?.waitUntil === 'function') {
        background = true;
        context.waitUntil(refresh(remote, 'background', handlerStart).catch(() => null).finally(() => run.abort()));
        return serve(request, current, true);
      }
      const refreshed = await refresh(remote, current?.state ? 'sync' : 'initial', handlerStart).catch(() => null);
      if (refreshed?.state) return serve(request, refreshed, false);
      if (current?.state) return serve(request, current, true);
      return unavailable('The account list is being prepared.', 'building');
    } finally { if (!background) run.abort(); }
  };
}

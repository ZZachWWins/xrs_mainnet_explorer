import {validateAccountAges, validateAccountPrice, validateStoredAccountPrice} from './accounts.mjs';
import {NETWORKS, parsePublicJSON, verifyCheckpoint} from './network.mjs';

export class ExplorerError extends Error {
  constructor(message, {code = 'UNAVAILABLE', network, retryable = false, retryAfterMs = 0, status = null} = {}) {
    super(message); this.name = 'ExplorerError';
    Object.assign(this, {code, network, retryable, retryAfterMs, status});
  }
}
// A reader would not wait longer than a minute; the proxy passes on at most the same.
export const MAX_RETRY_AFTER_MS = 60_000;
// Retry-After is whole seconds or an HTTP date. Anything else means no server wait.
export function retryAfterMilliseconds(value, now = Date.now()) {
  if (typeof value !== 'string' || value.length > 128) return 0;
  const text = value.trim();
  const delay = /^\d+$/.test(text) ? Number(text) * 1000
    : /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text) ? Date.parse(text) - now : NaN;
  return Number.isFinite(delay) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(delay))) : 0;
}
// A shared answer from the CDN can be some seconds old. Its age comes from the CDN's own Age
// header, which counts seconds without any clock, and never from comparing the proxy's clock
// with this browser's: a browser clock that runs fast would add its whole lead to every answer.
// The proxy's read time (X-Xeris-Observed-At) is a cross-check only: an answer without it did
// not come through the proxy, and the age is never taken as more than that time allows. No
// answer is shared longer than 30 seconds, so a larger age is held to this limit. Without a
// readable Age the answer counts as read just now, as every answer did before.
export const MAX_ANSWER_AGE_MS = 32_000;
// Kept verified copies: at most this many, this many characters in all, and none older than
// 30 days once a newer read is written. The index may list more while copies are in use.
const VERIFIED_ENTRIES = 200, VERIFIED_CHARS = 1_000_000, VERIFIED_MAX_AGE_MS = 30 * 86_400_000, VERIFIED_INDEX_LIMIT = 1000;
// How long one live supply answer serves every caller, counted from the node's read of it.
export const SUPPLY_REUSE_MS = 5_000;
export function answerObservedAt(observed, age, now) {
  const count = (value, pattern) => {
    const text = typeof value === 'string' ? value.trim() : '';
    return pattern.test(text) ? Number(text) : NaN;
  };
  const readAt = count(observed, /^\d{1,16}$/), seconds = count(age, /^\d{1,9}$/);
  if (!Number.isSafeInteger(readAt) || readAt <= 0 || !Number.isSafeInteger(seconds)) return now;
  let ageMs = Math.min(seconds * 1000, MAX_ANSWER_AGE_MS);
  // A read time ahead of this clock says nothing (this clock may be slow); one behind it caps the age.
  if (readAt <= now) ageMs = Math.min(ageMs, now - readAt);
  return now - ageMs;
}

export function createExplorerAPI(network, {fetchImpl = fetch, onError = () => {}, onNotice = () => {}, onFreshness = () => {}, now = Date.now, getContext = () => '', readTimeoutMs, supplyTimeoutMs = 2000, cacheStorage} = {}) {
  if (!Object.hasOwn(NETWORKS, network)) throw new Error('Unknown network');
  const prefix = `/networks/${network}`;
  let identity, bindingFailure, lastSupply;
  const pending = new Map();
  const stalePaths = new Set();
  const retryNotBefore = new Map(), retryFailures = new Map();
  // When the answer last returned for a path was read from the node, newest paths last.
  const observedAt = new Map();
  const noteObserved = (path, at) => {
    observedAt.delete(path); observedAt.set(path, at);
    if (observedAt.size > 100) observedAt.delete(observedAt.keys().next().value);
  };
  if (cacheStorage === undefined) { try { cacheStorage = globalThis.localStorage; } catch { cacheStorage = null; } }
  const cachePrefix = `xeris:explorer:verified:v1:${network}:`, cacheIndexKey = `xeris:explorer:verified-index:v1:${network}`;
  const cacheKey = path => cachePrefix + encodeURIComponent(path);
  // Every store on this origin shares one storage quota, so the kept copies are bounded: an
  // index of [key, size, observedAtMs], oldest first, lets the oldest go first. A copy that is
  // standing in for a failed read right now is never the one to go.
  const cacheUsable = () => Boolean(cacheStorage?.getItem && cacheStorage.setItem && cacheStorage.removeItem);
  const indexEntry = entry => Array.isArray(entry) && entry.length === 3 && typeof entry[0] === 'string' && entry[0].startsWith(cachePrefix) &&
    Number.isSafeInteger(entry[1]) && entry[1] >= 0 && Number.isSafeInteger(entry[2]) && entry[2] >= 0;
  // The first write of each page, or one that finds the index unreadable, also takes in copies the
  // index does not list (kept before it existed, or by another tab at the same moment) and drops
  // entries whose copy is gone. A storage that cannot list its keys is left to the index alone.
  let cacheReconciled = false;
  const readCacheIndex = () => {
    let index = null;
    try {
      const raw = cacheStorage.getItem(cacheIndexKey);
      const list = typeof raw === 'string' && raw.length <= 262_144 ? JSON.parse(raw) : null;
      if (Array.isArray(list) && list.length <= VERIFIED_INDEX_LIMIT && list.every(indexEntry)) index = list;
    } catch { index = null; }
    if (index && cacheReconciled) return index;
    cacheReconciled = true;
    const known = new Map((index || []).map(entry => [entry[0], entry]));
    try {
      if (typeof cacheStorage.key !== 'function' || !Number.isSafeInteger(cacheStorage.length)) return index || [];
      const present = [];
      for (let i = 0; i < cacheStorage.length; i++) {
        const key = cacheStorage.key(i);
        if (typeof key === 'string' && key.startsWith(cachePrefix)) present.push(key);
      }
      return present.map(key => {
        if (known.has(key)) return known.get(key);
        const raw = cacheStorage.getItem(key);
        const size = typeof raw === 'string' ? raw.length : 0;
        // The envelope is written version, network, path, then observedAtMs, so its first match is the field.
        const observed = typeof raw === 'string' ? /"observedAtMs":(\d{1,16})[,}]/.exec(raw) : null;
        return [key, size, observed && Number.isSafeInteger(Number(observed[1])) ? Number(observed[1]) : 0];
      }).sort((a, b) => a[2] - b[2]);
    } catch { return index || []; }
  };
  const writeCacheIndex = index => { try { cacheStorage.setItem(cacheIndexKey, JSON.stringify(index)); } catch { /* Rebuilt from storage on the next page. */ } };
  // Removes a kept copy and its index entry.
  const forget = path => {
    try { cacheStorage?.removeItem?.(cacheKey(path)); } catch { /* Storage is optional. */ }
    try {
      if (!cacheUsable()) return;
      const key = cacheKey(path);
      writeCacheIndex(readCacheIndex().filter(entry => entry[0] !== key));
    } catch { /* The index is rebuilt from storage when it is wrong. */ }
  };
  const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...keys].sort().join(',');
  const cached = path => {
    try {
      if (!cacheStorage?.getItem) return null;
      const raw = cacheStorage.getItem(cacheKey(path));
      if (raw === null) return null;
      if (typeof raw !== 'string' || raw.length > 1_048_576) throw new Error('Invalid cache entry');
      const envelope = parsePublicJSON(raw);
      if (!exactKeys(envelope, ['version','network','path','observedAtMs','value']) || envelope.version !== 1 ||
          envelope.network !== network || envelope.path !== path || !Number.isSafeInteger(envelope.observedAtMs) ||
          envelope.observedAtMs <= 0 || envelope.observedAtMs > now() + 2000 || !envelope.value ||
          typeof envelope.value !== 'object' || Array.isArray(envelope.value)) throw new Error('Invalid cache entry');
      return envelope;
    } catch {
      forget(path);
      return null;
    }
  };
  const remember = (path, value, observedAtMs) => {
    try {
      if (!cacheStorage?.setItem) return;
      const encoded = JSON.stringify({version:1, network, path, observedAtMs, value});
      if (encoded.length > 1_048_576) return;
      const key = cacheKey(path);
      // A storage without the means to list or remove keeps today's plain write.
      if (!cacheUsable()) { cacheStorage.setItem(key, encoded); return; }
      const index = readCacheIndex().filter(entry => entry[0] !== key);
      index.push([key, encoded.length, observedAtMs]);
      index.sort((a, b) => a[2] - b[2]);
      // Never given up: the copy being written, copies standing in for a failed read right now, and the
      // network checkpoint. The checkpoint is read once per page, so it is soon the oldest copy; without it
      // no kept copy can be trusted, and an outage would leave nothing to show at all.
      const kept = new Set([key, cacheKey(checkpointPath), ...[...stalePaths].map(cacheKey)]);
      let total = index.reduce((sum, entry) => sum + entry[1], 0);
      // The oldest copy that may go; none when every copy left is the new one or in use.
      const evict = () => {
        const at = index.findIndex(entry => !kept.has(entry[0]));
        if (at < 0) return false;
        const [[old, size]] = index.splice(at, 1); total -= size;
        try { cacheStorage.removeItem(old); } catch { /* Storage is optional. */ }
        return true;
      };
      const oldest = now() - VERIFIED_MAX_AGE_MS;
      while ((index.length > VERIFIED_ENTRIES || total > VERIFIED_CHARS ||
          index.some(entry => entry[2] < oldest && !kept.has(entry[0]))) && evict());
      // When the origin quota is full, give up older copies rather than starve the other stores.
      for (;;) {
        try { cacheStorage.setItem(key, encoded); break; }
        catch { if (!evict()) { index.splice(index.findIndex(entry => entry[0] === key), 1); break; } }
      }
      writeCacheIndex(index);
    } catch { /* A full or unavailable cache never interrupts verified live reads. */ }
  };
  const retained = (path, retryAfterMs = 0) => {
    const value = cached(path);
    if (!value) return null;
    stalePaths.add(path); noteObserved(path, value.observedAtMs);
    try { onFreshness({state:'stale', observedAtMs:value.observedAtMs, path, retryAfterMs}); } catch { /* Presentation callbacks never invalidate verified data. */ }
    return value.value;
  };
  const error = (message, options) => new ExplorerError(message, {network, ...options});
  // Mainnet's node keeps only a recent live window, so its pinned historic
  // identity is exposed by a dedicated same-origin Function route. Testnet's
  // pinned slot is still available from its live endpoint.
  const checkpointPath = network === 'mainnet' ? '/identity/checkpoint'
    : `/v2/block/slot/${NETWORKS[network].checkpointSlot}`;
  // `retain: false` is for reads that are news or nothing (the network page's block pages): the
  // answer is not written to storage, and a failed read gives no kept copy and says nothing
  // about how fresh the rest of the site is. A copy kept by an earlier version is removed.
  const unkept = new Set();
  async function read(path, {identityCheck = false, reportError = true, timeoutMs, retain = true} = {}) {
    const context = getContext();
    const pendingKey = path + (timeoutMs === undefined ? '' : `|deadline:${timeoutMs}`) + (retain ? '' : '|unkept');
    if (!retain && !unkept.has(path)) { unkept.add(path); forget(path); }
    try {
      if (!identityCheck) await ready();
      if (bindingFailure) throw bindingFailure;
      const notBefore = retryNotBefore.get(path) || 0;
      if (notBefore > now()) {
        const value = retain ? retained(path, notBefore - now()) : null;
        if (value) return value;
        throw retryFailures.get(path) || error(`${NETWORKS[network].name}: updates are temporarily delayed`,
          {code:'RATE_LIMITED', retryable:true, retryAfterMs:notBefore-now()});
      }
      if (notBefore) { retryNotBefore.delete(path); retryFailures.delete(path); }
      if (!pending.has(pendingKey)) {
        const task = (async () => {
          const controller = new AbortController(); let timer;
          const timeout = timeoutMs ?? readTimeoutMs ?? (network === 'testnet' && path.startsWith('/v2/tokens') ? 25_000 : 12_000);
          const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
            controller.abort(); reject(error(`${NETWORKS[network].name}: the data request timed out`, {code: 'TIMEOUT', retryable: true}));
          }, timeout); });
          let reader;
          try {
            const response = await Promise.race([fetchImpl(prefix + path, {cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal}), deadline]);
            if (!response.ok) {
              if (response.body) void response.body.cancel().catch(() => {});
              throw error(`${NETWORKS[network].name}: this data is currently unavailable`, {
              code: response.status === 429 ? 'RATE_LIMITED' : response.status === 501 ? 'UNSUPPORTED_ENDPOINT' : 'HTTP_ERROR',
              status: response.status, retryable: response.status === 429 || response.status >= 500 && response.status !== 501,
              retryAfterMs: retryAfterMilliseconds(response.headers.get('retry-after'), now()),
            });
            }
            if (response.headers.get('x-xeris-network') !== network) throw error('Network response binding failed', {code: 'NETWORK_MISMATCH'});
            if (path === '/identity/checkpoint' && response.headers.get('x-xeris-chain-id') !== NETWORKS[network].chainId)
              throw error('Network chain binding failed', {code: 'NETWORK_MISMATCH'});
            const maximumBytes = 4_194_304;
            if (Number(response.headers.get('content-length') || 0) > maximumBytes) throw error('Public response exceeds size limit', {code: 'INVALID_RESPONSE'});
            if (!response.body) throw error('Missing public response', {code: 'INVALID_RESPONSE'});
            reader = response.body.getReader(); const chunks = []; let size = 0;
            while (true) {
              const {done, value} = await Promise.race([reader.read(), deadline]);
              if (done) break;
              size += value.byteLength;
              if (size > maximumBytes) throw error('Public response exceeds size limit', {code: 'INVALID_RESPONSE'});
              chunks.push(value);
            }
            const bytes = new Uint8Array(size); let offset = 0;
            for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
            let result;
            try { result = parsePublicJSON(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
            catch { throw error('Invalid public response', {code: 'INVALID_RESPONSE'}); }
            if (!result || typeof result !== 'object' || Array.isArray(result)) throw error('Invalid public response', {code: 'INVALID_RESPONSE'});
            if (result.success === false || result.error) throw error(`${NETWORKS[network].name}: requested record is unavailable`, {code: 'RECORD_UNAVAILABLE'});
            const state = response.headers.get('x-xeris-data-state') === 'stale' ? 'stale' : 'live';
            const observedAtMs = answerObservedAt(response.headers.get('x-xeris-observed-at'), response.headers.get('age'), now());
            stalePaths[state === 'stale' ? 'add' : 'delete'](path); noteObserved(path, observedAtMs);
            retryNotBefore.delete(path); retryFailures.delete(path);
            if (retain) remember(path, result, observedAtMs);
            // A good answer is news of the network whether or not a copy of it is kept.
            try { onFreshness({state, observedAtMs, path}); } catch { /* Presentation callbacks never invalidate verified data. */ }
            if (bindingFailure) throw bindingFailure;
            return result;
          } catch (cause) {
            if (reader) void reader.cancel().catch(() => {});
            if (cause?.code === 'NETWORK_MISMATCH') {
              bindingFailure = cause;
              forget(path);
            }
            const failure = cause instanceof ExplorerError ? cause :
              error(`${NETWORKS[network].name}: this data is currently unavailable`, {code: controller.signal.aborted ? 'TIMEOUT' : 'TRANSPORT_ERROR', retryable: true});
            if (failure.retryable && failure.retryAfterMs > 0) {
              retryNotBefore.set(path, now() + failure.retryAfterMs); retryFailures.set(path, failure);
            }
            const previous = retain && failure.retryable ? retained(path, failure.retryAfterMs) : null;
            if (previous) return previous;
            throw failure;
          } finally { clearTimeout(timer); }
        })();
        pending.set(pendingKey, task);
        // Delete before a later explicit retry; no settled response cache.
        task.then(() => { if (pending.get(pendingKey) === task) pending.delete(pendingKey); }, () => { if (pending.get(pendingKey) === task) pending.delete(pendingKey); });
      }
      const result = await pending.get(pendingKey);
      if (bindingFailure) throw bindingFailure;
      return result;
    } catch (cause) {
      if (reportError) onError(cause.message, context, cause);
      throw cause;
    }
  }
  async function probe() {
    const value = await read(checkpointPath, {identityCheck: true, reportError: false});
    try { return verifyCheckpoint(network, value); }
    catch {
      const mismatch = error('Network checkpoint mismatch; data display stopped', {code: 'NETWORK_MISMATCH'});
      bindingFailure = mismatch;
      forget(checkpointPath);
      throw mismatch;
    }
  }
  function ready() {
    if (bindingFailure) return Promise.reject(bindingFailure);
    if (!identity) {
      const attempt = probe();
      identity = attempt;
      // An unavailable transport can recover on a later caller. A real identity
      // mismatch remains latched, so retrying can never override a wrong chain.
      attempt.catch(cause => { if (cause.retryable && identity === attempt) identity = undefined; });
    }
    return identity;
  }
  // optional: a background read whose failure must not raise a page notice.
  async function list(path, key = 'data', {optional = false} = {}) {
    const context = getContext();
    const rows = []; let after = null; const seen = new Set();
    for (let page = 0; page < 20; page++) {
      const response = await read(path + '?limit=100' + (after ? '&after=' + encodeURIComponent(after) : ''), optional ? {reportError: false} : {});
      if (!Array.isArray(response[key]) || response[key].length > 100) throw new Error('Invalid or oversized list response');
      rows.push(...response[key]);
      // The count is written in the explorer's own English form, never the device's: the page
      // rewrites its numbers into the reader's chosen language, which may not be the device's.
      if (response.truncated === true && !optional) onNotice(`Showing ${response[key].length} core and recent tokens from ${Number(response.total).toLocaleString('en-US')} registered tokens. Direct token links open exact records.` +
        (response.omitted_count ? ` ${response.omitted_count} historical records are unavailable in this view.` : ''), context);
      if (!response.next_after) return rows;
      if (typeof response.next_after !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(response.next_after) || seen.has(response.next_after)) throw new Error('Incomplete list response');
      after = response.next_after; seen.add(after);
    }
    throw new Error('List exceeds the explorer display limit');
  }
  // The top-bar price and the page each read the supply feed, often a moment apart. The feed is
  // good for 20 seconds from the node's read, and a shared CDN answer can already be some
  // seconds into that, so a live answer is reused only while it is younger than a few seconds
  // by the node's read time and has not expired by this clock. A kept copy is never reused, so
  // every caller of a failing feed still asks again. The 10 and 15 second polls stay fresh.
  let lastSupplyRead;
  const SUPPLY_PATH = '/market/supply';
  async function supplyRead() {
    const last = lastSupplyRead, age = last ? now() - last.at : NaN;
    if (last && !bindingFailure && !stalePaths.has(SUPPLY_PATH) && age >= 0 && age < Math.min(SUPPLY_REUSE_MS, Number(last.feed.expires_at_ms) - now()))
      return last.feed;
    const feed = await read(SUPPLY_PATH, {reportError: false, timeoutMs: supplyTimeoutMs});
    lastSupplyRead = !stalePaths.has(SUPPLY_PATH) && feed && /^[0-9]{1,16}$/.test(feed.expires_at_ms)
      ? {feed, at: observedAt.get(SUPPLY_PATH) ?? now()} : undefined;
    return feed;
  }
  // optional: a background refresh whose failure must not raise a page notice.
  async function stats({optional = false} = {}) {
    const response = await read('/v2/stats', optional ? {reportError: false} : {});
    if (!response.data || !Number.isSafeInteger(response.data.current_slot)) throw new Error('Invalid network statistics');
    const result = {...response.data, num_validators: response.data.validator_count};
    if (network === 'mainnet') {
      try {
        const feed = await supplyRead();
        const retainedFeed = stalePaths.has(SUPPLY_PATH);
        const market = feed.market;
        if (feed.schema_version !== '2' || feed.chain_id !== 'xeris-mainnet-v4' || feed.status !== 'ready' ||
            feed.supply?.basis !== 'unlocked_on_chain_v2' || !/^[0-9]+$/.test(feed.supply?.circulating_raw) ||
            !/^[0-9]+$/.test(feed.expires_at_ms) || !retainedFeed && BigInt(feed.expires_at_ms) <= BigInt(now())) throw new Error('Live circulating supply unavailable');
        let marketCapRaw, marketCapDecimals;
        if (market?.token_id === 'native_xrs' && market?.quote_token_id === 'xeris_usdc' &&
            market?.valuation_basis === 'circulating_supply' && market?.price_basis === 'pool_spot' &&
            market?.circulating_raw === feed.supply.circulating_raw && /^[0-9]+$/.test(market?.market_cap_quote_raw) &&
            /^[0-9]+$/.test(market?.price_quote_raw_numerator) && /^[1-9][0-9]*$/.test(market?.price_xrs_raw_denominator) &&
            /^(0|[1-9][0-9]?)$/.test(market?.quote_decimals) && Number(market.quote_decimals) <= 18) {
          const expected = BigInt(feed.supply.circulating_raw) * BigInt(market.price_quote_raw_numerator) /
            BigInt(market.price_xrs_raw_denominator);
          if (expected === BigInt(market.market_cap_quote_raw)) {
            marketCapRaw = market.market_cap_quote_raw;
            marketCapDecimals = Number(market.quote_decimals);
          }
        }
        lastSupply = {raw: feed.supply.circulating_raw, expires: BigInt(feed.expires_at_ms),
          observedAt: feed.observed_at, mined: feed.mining?.total_mined_raw,
          marketCapRaw, marketCapDecimals, stale: retainedFeed};
      } catch (cause) {
        // A transport failure must not erase the last verified presentation
        // value. Invalid or wrong-chain data still clears it immediately.
        if (!(cause instanceof ExplorerError && cause.retryable)) lastSupply = undefined;
      }
      if (lastSupply) {
        const observed = lastSupply;
        result.circulating_supply = observed.raw;
        result.market_cap_quote_raw = observed.marketCapRaw;
        result.market_cap_quote_decimals = observed.marketCapDecimals;
        result.supply_observed_at = observed.observedAt;
        result.supply_stale = observed.stale || BigInt(now()) >= observed.expires;
        // Gross emitted amount is not labelled circulating or outstanding supply.
        result.total_mined_raw = observed.mined;
      } else lastSupply = undefined;
    }
    if (bindingFailure) throw bindingFailure;
    return result;
  }
  function normalizeBlock(block) {
    return block && {...block, transactions: block.transactions || block.txs || [],
      tx_count: block.transaction_count ?? block.tx_count ?? (block.transactions || block.txs || []).length};
  }
  const matchingRecord = (value, field, wanted) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value[field] !== wanted)
      throw error('The returned record does not match this page', {code: 'RECORD_MISMATCH'});
    return value;
  };
  return Object.freeze({network, ready, probe, stats,
    accountAges: async () => network === 'mainnet'
      ? validateAccountAges(await read('/history/accounts', {reportError:false}))
      : {data:[],basis:'unavailable',truncated:false},
    accountPrice: async () => {
      if (network !== 'mainnet') return null;
      const feed = await supplyRead();
      return stalePaths.has(SUPPLY_PATH) ? validateStoredAccountPrice(feed, now()) : validateAccountPrice(feed, now());
    },
    blocks: async () => {
      const response = await read('/v2/blocks?page=1&page_size=10');
      if (!Array.isArray(response.data)) throw new Error('Invalid blocks response');
      return response.data.map(normalizeBlock);
    },
    // A page of the node's newest blocks for the network page. It is a background read, so a
    // failure stays quiet, and nothing of it is kept: an old page of blocks is of no use later.
    // `stale` says the proxy itself answered with a copy it had kept, and `observedAtMs` is when
    // the node was read for it (a shared answer can be seconds old).
    recentBlocks: async (page = 1, pageSize = 100) => {
      if (!Number.isInteger(page) || page < 1 || page > 10 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100)
        throw error('Invalid blocks page', {code: 'INVALID_REQUEST'});
      const path = `/v2/blocks?page=${page}&page_size=${pageSize}`;
      const response = await read(path, {reportError: false, retain: false});
      if (!Array.isArray(response.data) || response.data.length > pageSize) throw error('Invalid blocks response', {code: 'INVALID_RESPONSE'});
      const total = response.pagination?.total;
      return {blocks: response.data.map(normalizeBlock), total: Number.isSafeInteger(total) && total >= 0 ? total : null, stale: stalePaths.has(path),
        observedAtMs: observedAt.get(path) ?? now()};
    },
    block: async (slot, {optional = false} = {}) => {
      if (!/^\d{1,16}$/.test(String(slot)) || !Number.isSafeInteger(Number(slot))) throw error('Invalid block slot', {code: 'INVALID_IDENTIFIER'});
      const value = (await read(`/v2/block/slot/${Number(slot)}`, optional ? {reportError: false, timeoutMs: 2000} : {})).data;
      return normalizeBlock(matchingRecord(value, 'slot', Number(slot)));
    },
    transactions: async (page = 1, pageSize = 20) => read(`/v2/transactions?page=${page}&page_size=${pageSize}`),
    // optional: a lookup whose "not held" answer is expected, so it is not reported to the page as a failure.
    transaction: async (signature, {optional = false} = {}) =>
      matchingRecord((await read(`/v2/tx/${encodeURIComponent(signature)}`, optional ? {reportError: false} : {})).data, 'signature', signature),
    account: async address => matchingRecord((await read(`/v2/account/${encodeURIComponent(address)}`)).data, 'address', address),
    accountTransactions: async (address, page = 1, pageSize = 20) => read(`/v2/account/${encodeURIComponent(address)}/transactions?page=${page}&page_size=${pageSize}`),
    validators: async ({optional = false} = {}) => (await read('/v2/validators', optional ? {reportError: false} : {})).data,
    search: async value => (await read(`/v2/search?q=${encodeURIComponent(value)}`)).data,
    balances: async () => {
      const result = await read('/balances');
      if (!result || Array.isArray(result) || Object.entries(result).some(([address, value]) =>
          !/^[A-Za-z0-9_-]{1,128}$/.test(address) || typeof value === 'number' && !Number.isSafeInteger(value) ||
          !/^(0|[1-9]\d{0,19})$/.test(String(value)) || BigInt(value) > 18446744073709551615n)) throw new Error('Invalid balance map');
      return result;
    },
    tokens: () => list('/v2/tokens'),
    token: async id => {
      const tokens = network === 'testnet' ? (await read(`/v2/tokens?token_id=${encodeURIComponent(id)}`)).data : await list('/v2/tokens');
      if (!Array.isArray(tokens)) throw new Error('Invalid token lookup');
      return tokens.find(token => token.token_id === id) || null;
    },
    holders: id => list(`/v2/token/${encodeURIComponent(id)}/holders`, 'holders'),
    contracts: () => list('/v2/contracts', 'contracts'),
    contract: async id => normalizeContract((await read(`/v2/contract/${encodeURIComponent(id)}`)), id),
    quote: async (id, token, amount) => (await read(`/v2/contract/${encodeURIComponent(id)}/quote?input_token=${encodeURIComponent(token)}&amount=${encodeURIComponent(amount)}`)).quote,
    pools: ({optional = false} = {}) => list('/v2/pools', 'pools', {optional}),
  });
}

export function normalizeContract(response, expectedId) {
  const contract = response?.contract || response?.data;
  if (!contract || (contract.contract_id || contract.id) !== expectedId || typeof contract.owner !== 'string') throw new Error('Invalid contract identity');
  if (contract.contract_type === 'Swap' && contract.state?.Swap) {
    const state = contract.state.Swap;
    if (typeof state.token_a !== 'string' || typeof state.token_b !== 'string' ||
        !/^(0|[1-9]\d*)$/.test(String(state.reserve_a)) || !/^(0|[1-9]\d*)$/.test(String(state.reserve_b)) ||
        !Number.isInteger(state.fee_bps) || state.fee_bps < 0 || state.fee_bps >= 10000) throw new Error('Invalid swap contract');
    return {...contract, contract_type: 'swap', state, params: state};
  }
  // Existing testnet v2 returns the normalized shape consumed by the UI.
  if (typeof contract.contract_type === 'string' && contract.contract_type === contract.contract_type.toLowerCase()) return contract;
  // Unknown raw enum variants are shown as raw records, never guessed dates or balances.
  return {...contract, raw_contract_type: contract.contract_type, contract_type: 'Recorded contract'};
}

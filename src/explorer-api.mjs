import {validateAccountAges, validateAccountPrice, validateStoredAccountPrice, validateAccountsSnapshot, ACCOUNTS_SNAPSHOT_PATH} from './accounts.mjs';
import {matchTrade, COIN_ID, SIGNATURE} from './trade-details.mjs';
import {NETWORKS, parsePublicJSON, verifyCheckpoint} from './network.mjs';
import {cursorPast, isCursorText, isShownId, isTokenId, justBelow, searchText, sortsBefore} from './token-ids.mjs';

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

// The network's own tokens, as the chain fixed them (the same facts as NETWORK_TOKENS in
// verified-tokens.mjs, which a test holds this copy to; that module is not in the site's core).
export const NETWORK_META = Object.freeze([
  Object.freeze({token_id: 'xeris_usdc', symbol: 'xUSDC', name: 'Xeris USD Coin', decimals: 6}),
  Object.freeze({token_id: 'xrs_native', symbol: 'wXRS', name: 'Wrapped XRS', decimals: 9}),
]);

// The longest tokenMeta() waits for the archive's names (gate and reads together) before the node is asked.
export const ARCHIVE_META_WAIT_MS = 2500;

export function createExplorerAPI(network, {fetchImpl = fetch, onError = () => {}, onNotice = () => {}, onFreshness = () => {}, now = Date.now, getContext = () => '', readTimeoutMs, supplyTimeoutMs = 2000, cacheStorage, archiveMeta = null,
  archiveGate = null, archiveWaitMs = ARCHIVE_META_WAIT_MS} = {}) {
  if (!Object.hasOwn(NETWORKS, network)) throw new Error('Unknown network');
  const prefix = `/networks/${network}`;
  let identity, bindingFailure, lastSupply;
  const pending = new Map();
  const stalePaths = new Set();
  // Every answer that is a copy kept from an earlier read rather than the node's answer now, so a
  // caller can tell (a price must not turn into money from reserves weeks old).
  const keptCopies = new WeakSet();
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
    keptCopies.add(value.value);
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
              // The proxy names two failures a page words in its own way: the node took too long,
              // or the answer was past the limits the proxy can carry.
              const named = response.status === 502 ? response.headers.get('x-xeris-error') : null;
              if (named === 'timeout') throw error(`${NETWORKS[network].name}: the data request timed out`, {code: 'TIMEOUT', status: 502, retryable: true});
              // An answer too large to carry is "too many to list here" only for a list read (listRead
              // says so); a record, block or account page keeps the plain failure and its recovery.
              throw Object.assign(error(`${NETWORKS[network].name}: this data is currently unavailable`, {
              code: response.status === 429 ? 'RATE_LIMITED' : response.status === 501 ? 'UNSUPPORTED_ENDPOINT' : 'HTTP_ERROR',
              status: response.status, retryable: response.status === 429 || response.status >= 500 && response.status !== 501,
              retryAfterMs: retryAfterMilliseconds(response.headers.get('retry-after'), now()),
            }), named === 'too_large' ? {tooLarge: true} : {});
            }
            if (response.headers.get('x-xeris-network') !== network) throw error('Network response binding failed', {code: 'NETWORK_MISMATCH'});
            if (path === '/identity/checkpoint' && response.headers.get('x-xeris-chain-id') !== NETWORKS[network].chainId)
              throw error('Network chain binding failed', {code: 'NETWORK_MISMATCH'});
            const maximumBytes = 4_194_304;
            const oversized = () => Object.assign(error('Public response exceeds size limit', {code: 'INVALID_RESPONSE'}), {tooLarge: true});
            if (Number(response.headers.get('content-length') || 0) > maximumBytes) throw oversized();
            if (!response.body) throw error('Missing public response', {code: 'INVALID_RESPONSE'});
            reader = response.body.getReader(); const chunks = []; let size = 0;
            while (true) {
              const {done, value} = await Promise.race([reader.read(), deadline]);
              if (done) break;
              size += value.byteLength;
              if (size > maximumBytes) throw oversized();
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
            if (state === 'stale') keptCopies.add(result);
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
  // Token, pool and contract lists are read one page at a time and never walked to the end: a page
  // costs one read whether the network has 2 tokens or a million.
  const LISTS = {tokens: {key: 'data', id: 'token_id'}, pools: {key: 'pools', id: 'pool_id'}, contracts: {key: 'contracts', id: 'contract_id'}};
  const tooMany = () => error('Too many to list here. Open a token or pool by its ID.', {code: 'TOO_MANY'});
  // One wording for every answer of the wrong shape, the one the catalog already has.
  const invalid = () => error('Invalid public response', {code: 'INVALID_RESPONSE'});
  // A request the caller should never have made, refused before any read; no visitor sees its words.
  const refused = code => new ExplorerError('Invalid request', {network, code});
  const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  // A list read whose answer is past the size this browser accepts is "too many to list here".
  const listRead = async (path, options) => {
    try { return await read(path, options); }
    catch (cause) { throw cause?.tooLarge ? tooMany() : cause; }
  };
  // One page out of a list answer. The node is trusted with nothing about paging: an answer longer
  // than asked is cut, and the last row kept gives the next cursor; an answer that still starts at
  // the cursor (Testnet ignores `after`) is read from the row after it. `cursorOf` turns a row's ID
  // into the cursor that carries on past it, or null; `stopped` says the list cannot be read further
  // although it may go on: no cursor can be made, or it would not move the list on.
  function onePage(answer, rows, idKey, limit, after, cursorOf = cursorPast) {
    let found = rows;
    const at = after == null ? -1 : rows.findIndex(row => row[idKey] === after || cursorOf(row[idKey]) === after);
    if (at >= 0) found = rows.slice(at + 1);
    const cut = found.length > limit;
    if (cut) found = found.slice(0, limit);
    // A cursor goes on only when it moves the list past where this page started.
    const onward = id => {
      const cursor = cursorOf(id);
      return cursor !== null && cursor !== after && (after == null || at >= 0 || sortsBefore(after, cursor)) ? cursor : null;
    };
    let next = null, stopped = false;
    if (cut) {
      next = onward(found.at(-1)?.[idKey]);
      stopped = next === null;
    } else if (answer.next_after != null) {
      next = onward(answer.next_after);
      stopped = next === null;
    }
    return {rows: found, next, cut, stopped, sliced: at >= 0};
  }
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const english = value => value.toLocaleString('en-US');
  // "Showing 100 of 64,131 tokens: …": how many are shown and which, how many there are in all, that
  // a token still opens by its ID, and, when the node says, how many it left out. Those are rows whose
  // ID no route can carry or whose record could not be read (see legacy-tokens.mjs), of any age: so
  // they are never called older, and the notice never promises that every token opens by its ID.
  const listNotice = (shown, total, left) =>
    `Showing ${english(shown)} of ${english(total)} tokens: the network's own tokens and the newest ones. You can still open a token by its ID.` +
    (!left ? '' : left === 1 ? ' 1 token cannot be shown here because its ID or record cannot be read.'
      : ` ${english(left)} tokens cannot be shown here because their IDs or records cannot be read.`);
  // Testnet's token list is one answer for every visitor: the network's own tokens and the newest
  // 100, read in this one spelling (the proxy takes no other) and cut here to the size asked.
  const TESTNET_LIST = 100;
  /**
   * One page of tokens, pools or contracts: {rows, next, total, cut, stopped, partial, stale?, lost?}.
   * `next` is the cursor of the following page or null; `total` is the node's count of the whole
   * list; `stopped` says the list goes on but cannot be read past this page; `stale: true` says the
   * answer is a copy the site kept, not the node's answer now; `lost: true` (Testnet, which sends whole lists)
   * says the cursor is not in the list at all, so no page follows it.
   */
  async function page(kind, {limit = 25, after = null, optional = false} = {}) {
    const list = Object.hasOwn(LISTS, kind) ? LISTS[kind] : null;
    if (!list || !Number.isInteger(limit) || limit < 1 || limit > 100 || after != null && !isCursorText(after) ||
        after != null && network === 'testnet' && kind === 'tokens') throw refused('INVALID_REQUEST');
    const context = getContext();
    const testnetTokens = network === 'testnet' && kind === 'tokens';
    const path = `/v2/${kind}?limit=${testnetTokens ? TESTNET_LIST : limit}` + (after == null ? '' : `&after=${encodeURIComponent(after)}`);
    // Only a first page is kept for an outage: a later page is soon out of step with the list.
    const answer = await listRead(path, {reportError: !optional, retain: after == null});
    const rows = answer[list.key];
    if (!Array.isArray(rows) || !rows.every(plainObject)) throw invalid();
    const result = onePage(answer, rows, list.id, limit, after);
    // Testnet's token list is the network's own tokens and the newest ones, out of all it has, and
    // the node may say how many tokens it left out because their IDs or records cannot be read.
    // Counts are written in the explorer's own English form, never the device's: the page rewrites
    // its numbers into the reader's chosen language, which may not be the device's.
    const partial = answer.truncated === true;
    // Without the node's count of all its tokens there is no notice to give.
    if (partial && !optional && count(answer.total) !== null) onNotice(listNotice(rows.length, answer.total, count(answer.omitted_count)), context);
    const total = count(answer.count ?? answer.total), stale = keptCopies.has(answer) ? {stale: true} : {};
    // Testnet sends a whole list and no cursor of its own: a cursor not in it (one carried over from
    // Mainnet, or a row since gone) has no page after it, and page 1 is not that page.
    if (network === 'testnet' && after != null && !result.sliced && !Object.hasOwn(answer, 'next_after'))
      return {rows: [], next: null, total, cut: false, stopped: true, partial, lost: true, ...stale};
    // Testnet's token list has no later page: what is past the size asked is simply not shown.
    return {rows: result.rows, next: testnetTokens ? null : result.next, total, cut: result.cut,
      stopped: testnetTokens ? false : result.stopped, partial, ...stale};
  }
  /**
   * One page of a token's holders: {rows, next, total (the node's holder_count), complete, stopped, stale?}.
   * `complete` says these rows are every holder: a first page, nothing cut, no next page, as many
   * rows as the count, and the node's answer now. `stale: true` says the list is a copy the site kept
   * (from storage, or one the proxy marked stale), not the node's answer now.
   */
  async function holdersPage(id, {limit = 25, after = null, optional = false} = {}) {
    if (!isTokenId(id)) throw refused('INVALID_IDENTIFIER');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || after != null && !isTokenId(after))
      throw refused('INVALID_REQUEST');
    const answer = await listRead(`/v2/token/${encodeURIComponent(id)}/holders?limit=${limit}` +
      (after == null ? '' : `&after=${encodeURIComponent(after)}`), {reportError: !optional, retain: after == null});
    if (answer.token_id !== undefined && answer.token_id !== id) throw error('The returned record does not match this page', {code: 'RECORD_MISMATCH'});
    const rows = answer.holders;
    if (!Array.isArray(rows) || !rows.every(row => plainObject(row) && typeof row.address === 'string')) throw invalid();
    // A holder cursor is a wallet address, which the proxy carries only in the ID's characters.
    const result = onePage(answer, rows, 'address', limit, after, address => isTokenId(address) ? address : null);
    const total = count(answer.holder_count);
    // A kept list is never called complete: holders may have changed since.
    const stale = keptCopies.has(answer);
    const complete = !stale && after == null && !result.sliced && !result.cut && !result.stopped && result.next === null &&
      answer.next_after == null && total !== null && result.rows.length === total;
    return {rows: result.rows, next: result.next, total, complete, stopped: result.stopped, ...(stale ? {stale: true} : {})};
  }
  // A token row read from a copy the site kept, marked so: never the node's answer now.
  const marked = (row, answer) => row && keptCopies.has(answer) ? {...row, stale: true} : row;
  // How many rows are read past IDs that sit between an exact read's cursor and its token.
  const EXACT_SCAN = 100;
  /**
   * One token by its exact ID, in one read, or null when the network has no such token. An ID the
   * node's routes cannot carry (Testnet has some with spaces) is never looked up and answers null,
   * as interface 7.1 fixes; a page that must tell "cannot be opened" from "no such token" asks
   * isTokenId() from token-ids.mjs before reading. On Testnet, a registry
   * past the proxy's limits is refused with the code TOO_LARGE_REGISTRY: the network answered, and
   * trying again will not help. A row from a copy the site kept comes marked `stale: true`, as pool
   * states and pages do. With `withState: true` the answer is {row, stale} instead (row null when the
   * network has no such token), so a caller that must never take a copy for the node's answer now
   * reads it in one place.
   */
  async function token(id, {optional = false, withState = false} = {}) {
    if (withState === true) {
      const row = await token(id, {optional});
      if (!row) return {row: null, stale: false};
      const {stale, ...rest} = row;
      return {row: rest, stale: stale === true};
    }
    if (!isTokenId(id)) return null;
    const options = optional ? {reportError: false} : {};
    if (network === 'testnet') {
      let answer;
      try { answer = await read(`/v2/tokens?token_id=${encodeURIComponent(id)}`, options); }
      catch (cause) {
        if (cause?.tooLarge) throw error(cause.message, {code: 'TOO_LARGE_REGISTRY', status: cause.status, retryable: false});
        throw cause;
      }
      if (!Array.isArray(answer.data) || !answer.data.every(plainObject)) throw invalid();
      return marked(answer.data.find(row => row.token_id === id) ?? null, answer);
    }
    // Mainnet: the first row after the cursor just below the ID is the token, or it does not exist.
    const after = `&after=${encodeURIComponent(justBelow(id))}`;
    const answer = await read(`/v2/tokens?limit=1${after}`, options);
    if (!Array.isArray(answer.data)) throw invalid();
    // No row at all: nothing sorts at or after the ID. A row that is not a token record is an
    // unreadable answer, never "no such token".
    if (!answer.data.length) return null;
    const row = answer.data[0];
    if (!plainObject(row) || typeof row.token_id !== 'string') throw invalid();
    if (row.token_id === id) return marked(row, answer);
    // A first row that sorts before the ID sits in the little room the cursor leaves (an ID made
    // of the cursor's own padding). The token may still follow it, so the page of rows is read
    // before anything is called missing; a wall of such rows is an unreadable answer, not "no such token".
    if (!sortsBefore(row.token_id, id)) return null;
    const wide = await read(`/v2/tokens?limit=${EXACT_SCAN}${after}`, options);
    if (!Array.isArray(wide.data) || !wide.data.every(entry => plainObject(entry) && typeof entry.token_id === 'string')) throw invalid();
    const found = wide.data.find(entry => entry.token_id === id);
    if (found) return marked(found, wide);
    // A row past the ID proves it absent. A short page proves the list ended only when the node
    // also says nothing follows: a node may send fewer rows than asked and go on.
    if (wide.data.some(entry => !sortsBefore(entry.token_id, id)) || wide.data.length < EXACT_SCAN && wide.next_after == null) return null;
    throw invalid();
  }
  // Symbols and decimals seen in this visit. A token's symbol and decimals do not change. On
  // Testnet, where every read of a token downloads the whole registry, the network's own two start
  // known, so they never cost a read or a place in it.
  const metaSeen = new Map(network === 'testnet' ? NETWORK_META.map(meta => [meta.token_id, meta]) : []);
  const ARCHIVE_META_MAX = 25, LATE = Symbol('late');
  // Testnet answers up to this many tokens in one read of its registry.
  const TESTNET_META_MAX = 25;
  const shortText = value => value == null || typeof value === 'string' && value.length <= 256;
  const metaOf = row => plainObject(row) && isTokenId(row.token_id) && Number.isInteger(row.decimals) && row.decimals >= 0 &&
    row.decimals <= 18 && shortText(row.symbol) && shortText(row.name)
    ? {token_id: row.token_id, symbol: row.symbol ?? null, name: row.name ?? null, decimals: row.decimals,
      ...(Number.isSafeInteger(row.read_at_slot) && row.read_at_slot >= 0 ? {read_at_slot: row.read_at_slot} : {})} : null;
  async function eachAtMost(items, size, work) {
    let next = 0;
    await Promise.all(Array.from({length: Math.min(size, items.length)}, async () => { while (next < items.length) await work(items[next++]); }));
  }
  /**
   * Symbol, name and decimals of each token: Map<id, {token_id, symbol, name, decimals, read_at_slot?}>.
   * The archive's one read first, when given; then exact reads, at most 3 at a time. Testnet makes
   * one read of up to 25 tokens, as every read there downloads the whole registry. A token that
   * could not be read is left out, and its amounts stay in raw units.
   * Whatever `archive` is used, the default or a caller's own, it is asked only when `archiveGate()`
   * (when given) says token routes may be asked, and the node is asked at most `archiveWaitMs` after
   * the archive was, however long the archive takes.
   */
  async function tokenMeta(ids, {archive = archiveMeta} = {}) {
    const wanted = [...new Set(Array.isArray(ids) ? ids.filter(isTokenId) : [])].slice(0, 100);
    const found = new Map();
    let missing = wanted.filter(id => {
      if (!metaSeen.has(id)) return true;
      found.set(id, metaSeen.get(id)); return false;
    });
    const keep = meta => {
      if (!meta || !missing.includes(meta.token_id) || found.has(meta.token_id)) return;
      found.set(meta.token_id, meta); metaSeen.set(meta.token_id, meta);
    };
    if (missing.length && typeof archive === 'function') {
      let timer, late = false;
      const deadline = new Promise(resolve => { timer = setTimeout(() => { late = true; resolve(LATE); }, archiveWaitMs); });
      const bounded = work => Promise.race([Promise.resolve().then(work).catch(() => null), deadline]);
      try {
        if (typeof archiveGate !== 'function' || await bounded(archiveGate) === true) {
          // The archive's meta route takes at most 25 IDs: one read per 25, one after another.
          for (let at = 0; at < missing.length && !late; at += ARCHIVE_META_MAX) {
            const ids = missing.slice(at, at + ARCHIVE_META_MAX);
            const answer = await bounded(() => archive(ids));
            if (Array.isArray(answer?.data)) answer.data.forEach(row => keep(metaOf(row)));
          }
        }
      } finally { clearTimeout(timer); }
      missing = missing.filter(id => !found.has(id));
    }
    if (network === 'testnet') {
      // The first 25 asked for, in the read's one spelling: distinct and in byte order (IDs are ASCII).
      missing = missing.slice(0, TESTNET_META_MAX);
      if (!missing.length) return found;
      const spelled = [...missing].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).join(',');
      try {
        const answer = await read(`/v2/tokens?ids=${spelled}`, {reportError: false, retain: false});
        if (Array.isArray(answer.data) && answer.data.length <= TESTNET_META_MAX) answer.data.forEach(row => keep(metaOf(row)));
      } catch { /* Left in raw units. */ }
      return found;
    }
    await eachAtMost(missing, 3, async id => {
      try { keep(metaOf(await token(id, {optional: true}))); } catch { /* Left in raw units. */ }
    });
    return found;
  }
  /**
   * Whole rows of up to 25 Testnet tokens in one read of the registry (the read tokenMeta() makes there,
   * in its one spelling: distinct IDs in byte order): {rows: Map<id, row>, stale}. A token the network
   * does not have is left out. Null on Mainnet, which has no such read, and for a list that is not 1 to
   * 25 IDs the routes can carry.
   */
  async function tokenRows(ids, {optional = false} = {}) {
    if (network !== 'testnet') return null;
    const wanted = Array.isArray(ids) ? [...new Set(ids)] : [];
    if (!wanted.length || wanted.length > TESTNET_META_MAX || !wanted.every(isTokenId)) return null;
    const spelled = wanted.sort((a, b) => a < b ? -1 : a > b ? 1 : 0).join(',');
    const answer = await read(`/v2/tokens?ids=${spelled}`, {reportError: !optional, retain: false});
    if (!Array.isArray(answer.data) || answer.data.length > TESTNET_META_MAX || !answer.data.every(plainObject)) throw invalid();
    const asked = new Set(wanted), rows = new Map();
    for (const row of answer.data) if (asked.has(row.token_id) && !rows.has(row.token_id)) rows.set(row.token_id, row);
    return {rows, stale: keptCopies.has(answer) || stalePaths.has(`/v2/tokens?ids=${spelled}`)};
  }
  // One contract's record, or null when the node holds no such contract.
  const contractRecord = async (id, optional) => {
    try {
      const answer = await read(`/v2/contract/${encodeURIComponent(id)}`, optional ? {reportError: false} : {});
      const contract = answer?.contract || answer?.data;
      if (!plainObject(contract)) throw invalid();
      if ((contract.contract_id || contract.id) !== id) throw error('The returned record does not match this page', {code: 'RECORD_MISMATCH'});
      return {answer, contract};
    } catch (cause) {
      if (cause?.code === 'RECORD_UNAVAILABLE') return null;
      throw cause;
    }
  };
  /** A launch contract's progress (launchState()), from one contract read; null when the ID is not a launch contract. */
  async function launch(contractId, {optional = false} = {}) {
    if (!isTokenId(contractId)) return null;
    const record = await contractRecord(contractId, optional);
    return record ? launchState(contractId, record.contract) : null;
  }
  /** A pool's live reserves, or null when the ID is not a pool. Reserves are raw digit strings. */
  async function poolState(poolId, {optional = false} = {}) {
    if (!isTokenId(poolId)) return null;
    const record = await contractRecord(poolId, optional);
    if (!record) return null;
    let pool;
    try { pool = normalizeContract(record.answer, poolId); } catch { throw invalid(); }
    const state = pool.contract_type === 'swap' ? pool.params || pool.state : null;
    if (!plainObject(state)) return null;
    const reserveA = rawAmount(state.reserve_a), reserveB = rawAmount(state.reserve_b);
    if (!isTokenId(state.token_a) || !isTokenId(state.token_b) || reserveA === null || reserveB === null ||
        !Number.isInteger(state.fee_bps) || state.fee_bps < 0 || state.fee_bps >= 10000) throw invalid();
    const active = typeof record.contract.is_active === 'boolean' ? record.contract.is_active
      : typeof state.is_active === 'boolean' ? state.is_active : null;
    // `stale: true`: these reserves are a copy the site kept, not the node's answer now.
    return {token_a: state.token_a, token_b: state.token_b, reserve_a: reserveA, reserve_b: reserveB, fee_bps: state.fee_bps, is_active: active,
      ...(keptCopies.has(record.answer) ? {stale: true} : {})};
  }
  /**
   * Tokens found by name on Testnet, through the proxy's filter of the registry: {rows, more, total},
   * or {timeout: true} when the network took too long. null on Mainnet, where the archive searches.
   */
  async function searchTokens(q) {
    if (network !== 'testnet') return null;
    const text = searchText(q);
    if (text === null) throw refused('INVALID_REQUEST');
    let answer;
    try { answer = await listRead(`/v2/tokens?q=${encodeURIComponent(text)}`, {reportError: false, retain: false}); }
    catch (cause) { if (cause?.code === 'TIMEOUT') return {timeout: true}; throw cause; }
    // A token whose ID the routes cannot carry (empty, or with spaces) comes marked `unlinked: true`:
    // it exists, and a page shows its ID written out with no link. Any other row needs an ID.
    // An unlinked row whose ID no page could show (too long, or broken text) is left out on its
    // own, so one stranger's token never stops the search for the tokens beside it.
    const row = value => plainObject(value) && (isTokenId(value.token_id) ? value.unlinked === undefined
      : value.unlinked === true && typeof value.token_id === 'string');
    if (!Array.isArray(answer.data) || answer.data.length > 25 || !answer.data.every(row)) throw invalid();
    const rows = answer.data.filter(value => !value.unlinked || isShownId(value.token_id));
    return {rows, more: answer.more === true, total: count(answer.total)};
  }
  // The earlier whole-list methods, kept for views that have not moved to page() yet. None walks a
  // list: each makes one read of up to 100 rows and refuses a list that goes on past it.
  const firstHundred = async (readPage, options) => {
    const result = await readPage({limit: 100, ...options});
    if (result.next !== null || result.stopped) throw tooMany();
    return result.rows;
  };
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
  // The shared list of every Mainnet wallet, from this site's accounts Function (src/accounts-snapshot.mjs builds it
  // on the server from the node and the archive, one list for every visitor). With `etag` it is sent only when it
  // changed: {notModified: true}. It is never kept in storage (it can be several MB); the page keeps its last copy.
  // `observedAtMs` is when the server wrote the list, from its age in seconds and the CDN's Age, never from comparing
  // clocks. A list still being built for the first time fails with code PREPARING and the wait the server asked for.
  // Like every other read, each answer (an unchanged one too) tells onFreshness whether the list is stale: the server
  // says so once it is more than five minutes old. `refreshing` (x-xeris-refreshing) says the answer was due and the
  // server asked for a newer list: after a quiet spell that is the normal first answer, and the newer list follows within
  // seconds, so a stale list said to be refreshing does not make the site's state 'delayed' at once. The server cannot
  // promise the refresh runs (another holds it, a backoff after failures, the hourly cap) or succeeds, so the excuse lasts
  // SNAPSHOT_REFRESH_GRACE_MS from when this client first heard it said of that list (x-xeris-observed-at names the list):
  // past that the same stale list is a delay of the site like any other stale read, and `refreshing` comes back false.
  // `refreshAsked` says the server asked for a newer list, whatever the grace: the page keeps asking again soon while it
  // is said, so a list written after a failed refresh is shown at its next ask. `stale` always comes back as the server
  // said it.
  const snapshotReads = new Map();
  const ETAG = /^(?:W\/)?"[\x21\x23-\x7e]{1,128}"$/;
  const SNAPSHOT_STALE_MS = 300_000, SNAPSHOT_REFRESH_GRACE_MS = 60_000;
  const snapshotObservedAt = headers => {
    const seconds = value => { const text = typeof value === 'string' ? value.trim() : ''; return /^\d{1,9}$/.test(text) ? Number(text) : 0; };
    return now() - seconds(headers.get('x-xeris-snapshot-age')) * 1000 - Math.min(seconds(headers.get('age')), 30) * 1000;
  };
  // The last list sent whole: an unchanged answer for its ETag is the same write, so it keeps the same time even when a
  // CDN answers "unchanged" without the server's own headers (then its age alone says whether it is stale).
  let lastSnapshot = null;
  // The list the server last said it was refreshing (its x-xeris-observed-at) and when this client first heard so.
  let refreshHeard = null;
  const snapshotFreshness = (headers, observedAtMs) => {
    const said = headers.get('x-xeris-data-state'), bare = said === null && headers.get('x-xeris-snapshot-age') === null;
    const stale = said === 'stale' || bare && now() - observedAtMs > SNAPSHOT_STALE_MS, list = headers.get('x-xeris-observed-at');
    const refreshAsked = headers.get('x-xeris-refreshing') === '1';
    let refreshing = refreshAsked && typeof list === 'string' && /^\d{1,16}$/.test(list);
    if (refreshing) {
      if (refreshHeard?.list !== list) refreshHeard = {list, at: now()};
      refreshing = now() - refreshHeard.at <= SNAPSHOT_REFRESH_GRACE_MS;
    }
    const state = stale && !refreshing ? 'stale' : 'live';
    try { onFreshness({state, observedAtMs, path: ACCOUNTS_SNAPSHOT_PATH}); } catch { /* Presentation callbacks never invalidate verified data. */ }
    return {stale, refreshing, refreshAsked};
  };
  function accountsSnapshot({etag = null} = {}) {
    if (network !== 'mainnet') return Promise.reject(refused('UNSUPPORTED_ENDPOINT'));
    const tag = typeof etag === 'string' && ETAG.test(etag) ? etag : null, key = tag || '';
    if (snapshotReads.has(key)) return snapshotReads.get(key);
    const task = (async () => {
      await ready();
      if (bindingFailure) throw bindingFailure;
      const controller = new AbortController(); let timer, reader;
      const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
        controller.abort(); reject(error(`${NETWORKS[network].name}: the data request timed out`, {code: 'TIMEOUT', retryable: true}));
      }, readTimeoutMs ?? 20_000); });
      try {
        const response = await Promise.race([fetchImpl(ACCOUNTS_SNAPSHOT_PATH, {cache: 'no-store', credentials: 'omit', redirect: 'error',
          signal: controller.signal, ...(tag ? {headers: {'if-none-match': tag}} : {})}), deadline]);
        const said = [response.headers.get('x-xeris-network'), response.headers.get('x-xeris-chain-id')];
        const bound = said[0] === network && said[1] === NETWORKS[network].chainId;
        if (response.status === 304) {
          if (response.body) void response.body.cancel().catch(() => {});
          // "Unchanged" carries no data, and a CDN may answer it without the function's own headers: only headers
          // that name another network are refused.
          if (!tag || said[0] !== null && said[0] !== network || said[1] !== null && said[1] !== NETWORKS[network].chainId)
            throw error('Invalid public response', {code: 'INVALID_RESPONSE'});
          const observedAtMs = lastSnapshot?.etag === tag ? lastSnapshot.observedAtMs : snapshotObservedAt(response.headers);
          return {notModified: true, etag: tag, observedAtMs, ...snapshotFreshness(response.headers, observedAtMs)};
        }
        if (!response.ok) {
          let code = response.status === 429 ? 'RATE_LIMITED' : response.status === 404 ? 'UNSUPPORTED_ENDPOINT' : 'HTTP_ERROR';
          // The server's own "being prepared" answer is small; anything else is not read.
          if (response.status === 503 && bound && Number(response.headers.get('content-length') || 0) <= 4096) {
            const text = await Promise.race([response.text(), deadline]).catch(() => '');
            try { if (JSON.parse(text)?.status === 'building') code = 'PREPARING'; } catch { /* a plain failure */ }
          } else if (response.body) void response.body.cancel().catch(() => {});
          throw error(`${NETWORKS[network].name}: this data is currently unavailable`, {code, status: response.status,
            retryable: response.status === 429 || response.status >= 500, retryAfterMs: retryAfterMilliseconds(response.headers.get('retry-after'), now())});
        }
        if (!bound) throw error('Network response binding failed', {code: 'NETWORK_MISMATCH'});
        // About 105 bytes a wallet: the server's limit of 40,000 wallets stays well inside this.
        const maximumBytes = 6_291_456;
        if (Number(response.headers.get('content-length') || 0) > maximumBytes || !response.body) throw error('Invalid public response', {code: 'INVALID_RESPONSE'});
        reader = response.body.getReader(); const chunks = []; let size = 0;
        while (true) {
          const {done, value} = await Promise.race([reader.read(), deadline]);
          if (done) break;
          size += value.byteLength;
          if (size > maximumBytes) throw error('Invalid public response', {code: 'INVALID_RESPONSE'});
          chunks.push(value);
        }
        reader = null;
        const bytes = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        let snapshot;
        // Every amount in it is a digit string, so plain JSON keeps every figure exact.
        try { snapshot = validateAccountsSnapshot(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes))); }
        catch { throw error('Invalid public response', {code: 'INVALID_RESPONSE'}); }
        const sent = response.headers.get('etag'), sentTag = typeof sent === 'string' && ETAG.test(sent) ? sent : null;
        const observedAtMs = snapshotObservedAt(response.headers);
        if (sentTag) lastSnapshot = {etag: sentTag, observedAtMs};
        return {snapshot, etag: sentTag, observedAtMs, ...snapshotFreshness(response.headers, observedAtMs)};
      } catch (cause) {
        if (reader) void reader.cancel().catch(() => {});
        throw cause instanceof ExplorerError ? cause
          : error(`${NETWORKS[network].name}: this data is currently unavailable`, {code: controller.signal.aborted ? 'TIMEOUT' : 'TRANSPORT_ERROR', retryable: true});
      } finally { clearTimeout(timer); }
    })();
    snapshotReads.set(key, task);
    const done = () => { if (snapshotReads.get(key) === task) snapshotReads.delete(key); };
    task.then(done, done);
    return task;
  }
  return Object.freeze({network, ready, probe, stats, accountsSnapshot,
    // A list the site kept, or one the proxy marks stale, is behind the chain like a list the archive
    // itself marks stale: `stale: true`, so a wallet missing from it is never called one with no transactions.
    accountAges: async () => {
      if (network !== 'mainnet') return {data:[],basis:'unavailable',truncated:false};
      const path = '/history/accounts', answer = await read(path, {reportError:false}), value = validateAccountAges(answer);
      return keptCopies.has(answer) || stalePaths.has(path) ? {...value, stale: true} : value;
    },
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
    // Optional, display-only enrichment. Never replace a node or archive record.
    indexedTrade: async (request, signal) => {
      if (network !== 'mainnet' || !request || !COIN_ID.test(request.id) || !SIGNATURE.test(request.signature) ||
          !Number.isSafeInteger(request.slot) || request.slot < 1) return null;
      const query = new URLSearchParams({coin:request.id, slot:String(request.slot), signature:request.signature});
      const response = await fetchImpl('/.netlify/functions/coin-trade?' + query,
        {cache:'no-store',credentials:'omit',redirect:'error',signal});
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return null;
      const text = await response.text();
      return text.length <= 16384 ? matchTrade(request,parsePublicJSON(text)) : null;
    },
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
    token, tokenMeta, tokenRows, page, holdersPage, launch, poolState, searchTokens,
    tokens: () => firstHundred(options => page('tokens', options)),
    holders: id => firstHundred(options => holdersPage(id, options)),
    contracts: () => firstHundred(options => page('contracts', options)),
    // A contract record. One the site kept (from storage, or marked stale by the proxy) comes with `stale: true` and
    // `observedAtMs`, when the node was read for it.
    contract: async id => {
      const path = `/v2/contract/${encodeURIComponent(id)}`, answer = await read(path), record = normalizeContract(answer, id);
      return keptCopies.has(answer) ? {...record, stale: true, observedAtMs: observedAt.get(path) ?? now()} : record;
    },
    quote: async (id, token, amount) => (await read(`/v2/contract/${encodeURIComponent(id)}/quote?input_token=${encodeURIComponent(token)}&amount=${encodeURIComponent(amount)}`)).quote,
    // The first page of pools only, for name tags: lists of pools read page().
    pools: async ({optional = false} = {}) => (await page('pools', {limit: 100, optional})).rows,
  });
}

const DESCRIPTION_MAX = 4096;
const rawAmount = value => (typeof value === 'number' ? Number.isSafeInteger(value) : typeof value === 'string') &&
  /^(0|[1-9]\d{0,19})$/.test(String(value)) && BigInt(value) <= 18446744073709551615n ? String(value) : null;
const plainRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/**
 * A launch contract's progress from its contract record (the node's `contract`, as read or as
 * normalizeContract() gives it), or null when it is not a launch contract, or a record of another ID.
 * Amounts are raw digit strings (raised and goal in XRS units, left in the token's units). A value the
 * node did not give in a readable form is null, never 0. `tokenId` is the token the launch made. Pure:
 * api.launch() and a launch contract's own page read the same facts the same way.
 */
export function launchState(contractId, contract) {
  if (!isTokenId(contractId) || !plainRecord(contract)) return null;
  const id = contract.contract_id ?? contract.id;
  if (id !== undefined && id !== contractId) return null;
  const type = contract.raw_contract_type ?? contract.contract_type;
  const state = type === 'Launchpad' ? contract.state?.Launchpad : null;
  if (!plainRecord(state)) return null;
  return {contractId, tokenId: isTokenId(state.token_id) ? state.token_id : null,
    creator: typeof state.creator === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(state.creator) ? state.creator : null,
    raised: rawAmount(state.xrs_collected), goal: rawAmount(state.target_liquidity_xrs), left: rawAmount(state.tokens_remaining),
    trades: Number.isSafeInteger(state.trade_count) && state.trade_count >= 0 ? state.trade_count : null,
    finished: typeof state.finalized === 'boolean' ? state.finalized : null,
    poolId: isTokenId(state.dex_pool_id) ? state.dex_pool_id : null,
    // What the maker wrote, cut to a fixed length (never dropped); null when it is not text, so an
    // unreadable value never reads as "nothing written".
    description: typeof state.description === 'string' ? Array.from(state.description.slice(0, 2 * DESCRIPTION_MAX)).slice(0, DESCRIPTION_MAX).join('') : null};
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

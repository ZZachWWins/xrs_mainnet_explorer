import {NETWORKS} from './network.mjs';
import {LEGACY_REGISTRY_MAX_BYTES, isIdsSelection, prepareLegacyRegistry, selectLegacyTokens, tooLarge} from './legacy-tokens.mjs';
import {isCursorText, searchText} from './token-ids.mjs';
const ID = '[A-Za-z0-9_-]{1,128}';
// Testnet's token list: the network's own tokens and the newest, in one size for every visitor.
const TESTNET_LIST = 100;
// The lists whose `after` cursor may be any printable ASCII: Testnet has IDs with spaces, and one
// such ID must never stop a pager. Every other identifier keeps the ID pattern.
const LISTS = new Set(['/v2/tokens', '/v2/pools', '/v2/contracts']);
const ROUTES = [
  /^\/v2\/(stats|blocks|transactions|validators|tokens|pools|contracts|search)$/,
  /^\/v2\/block\/slot\/\d{1,18}$/,
  new RegExp(`^/v2/(tx|account|contract)/${ID}$`),
  new RegExp(`^/v2/account/${ID}/transactions$`),
  new RegExp(`^/v2/token/${ID}/holders$`),
  new RegExp(`^/v2/contract/${ID}/quote$`),
  new RegExp(`^/contract/${ID}$`), /^\/balances$/, /^\/market\/supply$/, /^\/history\/accounts$/,
];
const RPC = new Set(['getSlot', 'getBalance', 'getTransaction', 'getSignaturesForAddress']);
export async function boundedBody(request, maximumBytes = 8192, timeoutMs = 3000) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = []; let size = 0; let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Request body timeout')), timeoutMs); });
  try {
    while (true) {
      const {done, value} = await Promise.race([reader.read(), expired]);
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) throw new Error('Request body too large');
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch (error) { void reader.cancel().catch(() => {}); throw error; }
  finally { clearTimeout(timer); }
}
function checkQuery(query, path = '') {
  const seen = new Set();
  for (const [key, value] of query) {
    if (seen.has(key)) throw new Error('Duplicate query field');
    seen.add(key);
    if (['page', 'page_size', 'limit'].includes(key)) {
      const max = key === 'page' ? 1_000_000 : 100;
      if (!/^[1-9]\d{0,6}$/.test(value) || Number(value) > max) throw new Error('Invalid pagination');
    } else if (key === 'after' && LISTS.has(path)) {
      if (!isCursorText(value)) throw new Error('Invalid list cursor');
    } else if (key === 'ids' && path === '/v2/tokens') {
      // Many tokens in one read (Testnet only): up to 25 IDs, distinct and in byte order, so one
      // set of tokens has one address.
      if (!isIdsSelection(value.split(','))) throw new Error('Invalid token identifiers');
    } else if (key === 'q' && path === '/v2/tokens') {
      // The name search (Testnet only): the text must already be in its searched form, so one
      // search has one address and the CDN shares it.
      if (searchText(value) !== value) throw new Error('Invalid name search');
    } else if (['after', 'input_token', 'token_id'].includes(key)) {
      if (!new RegExp(`^${ID}$`).test(value)) throw new Error('Invalid public identifier');
    } else if (key === 'amount') {
      if (!/^[1-9]\d{0,19}$/.test(value) || BigInt(value) > 18446744073709551615n) throw new Error('Invalid amount');
    } else if (key === 'q') {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error('Invalid search');
    } else throw new Error('Unsupported query field');
  }
}
export function routeRequest(input, method = 'GET', body = null) {
  const url = new URL(input, 'https://explorer.invalid');
  if (url.search.length > 2048 || /%|\\/.test(url.pathname)) throw new Error('Invalid proxy path');
  const match = url.pathname.match(/^\/(?:networks|\.netlify\/functions\/explorer)\/(mainnet|testnet)(\/.*)$/);
  if (!match) throw new Error('Unknown network route');
  const [, network, path] = match;
  checkQuery(url.searchParams, path);
  if (path === '/identity/checkpoint') {
    if (network !== 'mainnet' || method !== 'GET' || body || url.search) throw new Error('Archived checkpoint is Mainnet GET only');
    return {network, url: `${NETWORKS.mainnet.origin}/history/block/${NETWORKS.mainnet.checkpointSlot}`,
      method: 'GET', body: null, archiveCheckpoint: true};
  }
  if (path === '/rpc') {
    if (network !== 'mainnet' || method !== 'POST' || url.search || typeof body !== 'string' || body.length > 8192) throw new Error('Unsupported RPC');
    const request = JSON.parse(body);
    if (!request || request.jsonrpc !== '2.0' || !RPC.has(request.method) || !Array.isArray(request.params) ||
        Object.keys(request).some(k => !['id', 'jsonrpc', 'method', 'params'].includes(k))) throw new Error('Read-only RPC methods only');
    if (typeof request.id !== 'string' && !Number.isSafeInteger(request.id)) throw new Error('Invalid RPC ID');
    const [address, options] = request.params;
    if (request.method === 'getSlot' ? request.params.length !== 0 :
        typeof address !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,100}$/.test(address)) throw new Error('Invalid RPC parameters');
    if (request.method === 'getBalance' && request.params.length !== 1) throw new Error('Invalid RPC parameters');
    if (request.method === 'getTransaction' && (request.params.length !== 2 || options !== 'jsonParsed')) throw new Error('Invalid RPC parameters');
    if (request.method === 'getSignaturesForAddress' && (request.params.length !== 2 || !options ||
        Object.keys(options).join(',') !== 'limit' || !Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100)) throw new Error('Invalid RPC parameters');
    return {network, url: NETWORKS[network].origin + '/', method, body: JSON.stringify(request)};
  }
  if (method !== 'GET' || body || !ROUTES.some(r => r.test(path)) || (['/market/supply', '/history/accounts'].includes(path) && network !== 'mainnet')) throw new Error('Read-only explorer route required');
  if (path === '/history/accounts' && url.search) throw new Error('Account age lookup does not accept query parameters');
  if (network === 'testnet' && path === '/v2/tokens') {
    // Every Testnet token read is answered from one download of the whole registry, so each has
    // exactly one spelling: one field, written the one way the explorer writes it. A read spelled
    // any other way is refused, so no one can make the registry be downloaded again by reordering
    // or rewriting a read the CDN already shares.
    const fields = [...url.searchParams];
    const [key, value] = fields.length === 1 ? fields[0] : [];
    const selection = {tokenId: null, ids: null, limit: TESTNET_LIST, q: null};
    if (key === 'limit' && value === String(TESTNET_LIST)) { /* The network's own tokens and the newest. */ }
    else if (key === 'token_id') selection.tokenId = value;
    else if (key === 'ids') selection.ids = value.split(',');
    else if (key === 'q') selection.q = value;
    else throw new Error('Unsupported legacy registry query');
    if (url.search !== `?${key}=${key === 'q' ? encodeURIComponent(value) : value}`) throw new Error('Legacy registry query is not in its one spelling');
    return {network, url: NETWORKS[network].origin + path, method: 'GET', body: null, legacyTokens: selection};
  }
  if (url.searchParams.has('token_id') || url.searchParams.has('ids')) throw new Error('Exact legacy token lookup is Testnet only');
  // Mainnet's node ignores `q` on its token list and would answer the whole first page as if it matched.
  if (path === '/v2/tokens' && url.searchParams.has('q')) throw new Error('Token name search is Testnet only');
  // A list cursor is sent on in one spelling, so the node reads the same text the browser sent.
  const search = LISTS.has(path) && url.searchParams.has('after')
    ? '?' + [...url.searchParams].map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&') : url.search;
  const origin = path === '/market/supply' ? NETWORKS.mainnet.marketOrigin : NETWORKS[network].origin;
  return {network, url: origin + path + search, method: 'GET', body: null};
}
// The reads every open page repeats. Netlify's CDN may answer these for the given number
// of seconds, so many visitors share one read of the node instead of each making their own.
// Only a first page is shared: `query` lists the only fields the address may carry, `firstPage`
// requires page=1, `needs` lists fields it must carry, `fixed` fixes a field's value, and
// `network` limits a rule to one network. Later pages and everything else are never shared.
const SHARED_READS = new Map([
  ['/v2/stats', [{seconds: 2, query: []}]],
  ['/v2/blocks', [{seconds: 2, query: ['page', 'page_size'], firstPage: true}]],
  ['/v2/transactions', [{seconds: 2, query: ['page', 'page_size'], firstPage: true}]],
  ['/market/supply', [{seconds: 2, query: []}]],
  ['/v2/validators', [{seconds: 10, query: []}]],
  ['/v2/pools', [{seconds: 10, query: ['limit']}]],
  ['/v2/tokens', [{seconds: 30, query: ['limit']},
    // One token, read as the first row after the ID just below it.
    {seconds: 30, query: ['limit', 'after'], needs: ['limit', 'after'], fixed: {limit: '1'}},
    // Testnet reads, each answered from the whole registry and taken in one spelling only (above):
    // one token by its ID, up to 25 tokens by their IDs, and a name search, shared longest.
    {seconds: 30, query: ['token_id'], needs: ['token_id'], network: 'testnet'},
    {seconds: 30, query: ['ids'], needs: ['ids'], network: 'testnet'},
    {seconds: 60, query: ['q'], needs: ['q'], network: 'testnet'}]],
  ['/v2/contracts', [{seconds: 30, query: ['limit']}]],
]);
// Records shared by the shape of their address.
const SHARED_PATTERNS = [
  // One contract: a pool's reserves or a launch's progress.
  [new RegExp(`^/v2/contract/${ID}$`), [{seconds: 10, query: []}]],
  // The first page of a token's holders.
  [new RegExp(`^/v2/token/${ID}/holders$`), [{seconds: 10, query: ['limit']}]],
];
// The market feed is valid for 20 seconds after the node observed it, and pages ask for it
// again every 15 seconds. A copy is shared only while it would still have this long left
// once the CDN's time is up, so a shared copy never makes the price drop off a page.
export const SHARED_SUPPLY_LEFT_MS = 15_000;
/** How many seconds the CDN may share a GET answer at this address, or 0 when it may not. */
export function sharedSeconds(input, method = 'GET') {
  if (method !== 'GET') return 0;
  let url;
  try { url = new URL(input, 'https://explorer.invalid'); } catch { return 0; }
  const match = url.pathname.match(/^\/(?:networks|\.netlify\/functions\/explorer)\/(mainnet|testnet)(\/.*)$/);
  if (!match) return 0;
  const [, network, path] = match;
  const rules = SHARED_READS.get(path) || SHARED_PATTERNS.find(([pattern]) => pattern.test(path))?.[1];
  if (!rules) return 0;
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) return 0;
  const rule = rules.find(rule => (!rule.network || rule.network === network) &&
    keys.every(key => rule.query.includes(key)) && (rule.needs || []).every(key => keys.includes(key)) &&
    Object.entries(rule.fixed || {}).every(([key, value]) => url.searchParams.get(key) === value) &&
    (!rule.firstPage || url.searchParams.get('page') === '1'));
  return rule ? rule.seconds : 0;
}
// The site owner turns shared answers off by setting XERIS_EDGE_CACHE=off; anything else leaves them on.
export const edgeCacheOn = value => typeof value !== 'string' || value.trim().toLowerCase() !== 'off';
// A market feed is shared only with a readable expiry that leaves the margin above intact.
function supplyShareable(text, observedAt, seconds) {
  try {
    const expires = JSON.parse(text)?.expires_at_ms;
    return typeof expires === 'string' && /^\d{1,16}$/.test(expires) &&
      Number(expires) - observedAt >= seconds * 1000 + SHARED_SUPPLY_LEFT_MS;
  } catch { return false; }
}
// The node can answer 200 with an error in the body ({"success": false, "error": ...}), and
// the browser treats that, and any body that is not a plain object, as a failed read. Such an
// answer stays with the one visitor who asked, as every error does, so it is never shared.
function bodyShareable(text) {
  try {
    const value = JSON.parse(text);
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && value.success !== false && !value.error;
  } catch { return false; }
}
// The node, or anything in front of it, chooses this value. A reader would not wait
// longer than a minute, so a larger value is passed on as one minute.
function retryAfterHeader(value, now) {
  if (typeof value !== 'string' || value.length > 128) return null;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
  return Number.isFinite(seconds) && seconds >= 0 ? String(Math.min(60, seconds)) : null;
}
// One read of the node: its answer's text, the time the node was read and its headers. A refusal
// from the node (an error status, or a body that is not JSON text) is thrown as `upstream`, so the
// caller answers it in the node's own terms; a body past `maximumInput` is too large.
async function upstreamText(route, {fetchImpl, signal, deadline, now, maximumInput}) {
  const response = await Promise.race([fetchImpl(route.url, {method: route.method, body: route.body,
    headers: {'Accept': 'application/json', 'Content-Type': 'application/json', 'Cache-Control': 'no-cache'},
    redirect: 'error', cache: 'no-store', signal}), deadline]);
  const observedAt = now();
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const supportedType = route.archiveCheckpoint ? contentType === 'application/json'
    : ['application/json', 'text/plain'].includes(contentType);
  if (!response.ok || !supportedType) {
    if (response.body) void response.body.cancel().catch(() => {});
    throw Object.assign(new Error('Upstream refused'), {upstream: {status: response.status, retryAfter: response.headers.get('retry-after')}});
  }
  if (Number(response.headers.get('content-length') || 0) > maximumInput) throw tooLarge('Response too large');
  const reader = response.body.getReader(); let size = 0; const chunks = [];
  try {
    while (true) {
      const {done, value} = await Promise.race([reader.read(), deadline]);
      if (done) break;
      size += value.byteLength;
      if (size > maximumInput) throw tooLarge('Response too large');
      chunks.push(value);
    }
  } catch (error) { void reader.cancel().catch(() => {}); throw error; }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return {text: new TextDecoder('utf-8', {fatal: true}).decode(bytes), observedAt, response};
}
// Testnet's registry is one download of up to 24 MiB that every token read on Testnet is answered
// from. A warm Function keeps what one download gave (the checked registry, or the verdict that it
// is past the limits or unreadable) for this long, and every read in that time shares it, as do
// reads made while it is still on its way. A failed or slow download is not kept: the next read
// asks again. Kept per fetch function, so separate callers (and tests) never share one.
export const REGISTRY_REUSE_MS = 30_000;
const registryReads = new WeakMap();
function sharedRegistry(route, {fetchImpl, now, timeoutMs}) {
  const kept = registryReads.get(fetchImpl);
  if (kept && (kept.settledAt === null || now() - kept.settledAt < REGISTRY_REUSE_MS)) return kept.promise;
  const entry = {settledAt: null};
  entry.promise = (async () => {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
      controller.abort(); reject(Object.assign(new Error('Upstream deadline exceeded'), {code: 'TIMEOUT'}));
    }, timeoutMs); });
    try {
      const {text, observedAt} = await upstreamText(route, {fetchImpl, signal: controller.signal, deadline, now, maximumInput: LEGACY_REGISTRY_MAX_BYTES});
      try { return {registry: prepareLegacyRegistry(text), observedAt}; }
      catch (cause) { throw Object.assign(cause, {downloaded: true}); }
    } catch (cause) {
      if (controller.signal.aborted && cause?.code !== 'TIMEOUT') throw Object.assign(new Error('Upstream deadline exceeded'), {code: 'TIMEOUT'});
      throw cause;
    } finally { clearTimeout(timer); }
  })();
  registryReads.set(fetchImpl, entry);
  entry.promise.then(() => { entry.settledAt = now(); }, cause => {
    entry.settledAt = now();
    if (!(cause?.downloaded || cause?.code === 'TOO_LARGE') && registryReads.get(fetchImpl) === entry) registryReads.delete(fetchImpl);
  });
  return entry.promise;
}
// edgeCache: the deployed function passes true unless the owner turned it off; the local
// preview and tests leave it out, so their answers never carry the CDN's instructions.
export async function proxyResponse(request, {fetchImpl = fetch, timeoutMs, now = Date.now, edgeCache = false} = {}) {
  const headers = {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff'};
  let route;
  try {
    if (Number(request.headers.get('content-length') || 0) > 8192) throw new Error('Body too large');
    const body = request.method === 'POST' ? await boundedBody(request) : null;
    route = routeRequest(request.url, request.method, body);
  } catch {
    return new Response(JSON.stringify({success: false, error: 'Unsupported read-only explorer request'}), {status: 400, headers});
  }
  headers['X-Xeris-Network'] = route.network;
  const controller = new AbortController();
  const limitMs = timeoutMs ?? (route.legacyTokens ? 20_000 : 10_000);
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
    controller.abort(); reject(new Error('Upstream deadline exceeded'));
  }, limitMs); });
  try {
    let output, observedAt;
    if (route.legacyTokens) {
      const shared = await Promise.race([sharedRegistry(route, {fetchImpl, now, timeoutMs: limitMs}), deadline]);
      observedAt = shared.observedAt;
      output = JSON.stringify(selectLegacyTokens(shared.registry, route.legacyTokens));
    } else {
      const read = await upstreamText(route, {fetchImpl, signal: controller.signal, deadline, now, maximumInput: 4_194_304});
      const {text, response} = read;
      observedAt = read.observedAt;
      if (route.archiveCheckpoint) {
        // Never relay the archive response as identity evidence. Bind its
        // transport headers, declared coverage, slot and hash here, then expose
        // only the minimal shape consumed by the browser checkpoint verifier.
        const value = JSON.parse(text), pin = NETWORKS.mainnet;
        if (response.headers.get('x-xeris-network') !== 'mainnet' ||
            response.headers.get('x-xeris-chain-id') !== pin.chainId ||
            !value || typeof value !== 'object' || Array.isArray(value) ||
            value.coverage?.chain_id !== pin.chainId ||
            value.data?.slot !== pin.checkpointSlot || value.data?.hash !== pin.checkpointHash)
          throw new Error('Archived checkpoint identity mismatch');
        headers['X-Xeris-Chain-Id'] = pin.chainId;
        output = JSON.stringify({success: true, data: {slot: pin.checkpointSlot, hash: pin.checkpointHash}});
      } else { JSON.parse(text); output = text; } // Legacy REST can label valid JSON text/plain.
    }
    if (new TextEncoder().encode(output).byteLength > 4_194_304) throw tooLarge('Projected response too large');
    // The time the node was read travels with the answer, so a copy the CDN hands out a
    // moment later still shows its real age. The browser itself is always told not to keep it.
    const answered = {...headers, 'X-Xeris-Observed-At': String(observedAt)};
    const seconds = edgeCache ? sharedSeconds(request.url, request.method) : 0;
    if (seconds && bodyShareable(output) &&
        (!new URL(request.url).pathname.endsWith('/market/supply') || supplyShareable(output, observedAt, seconds))) {
      answered['Netlify-CDN-Cache-Control'] = `public, s-maxage=${seconds}`;
      answered['Netlify-Vary'] = 'query';
    }
    return new Response(output, {status: 200, headers: answered});
  } catch (cause) {
    if (cause?.upstream) {
      const {status, retryAfter: wait} = cause.upstream;
      const transient = status === 429 || status === 503;
      const retryAfter = transient ? retryAfterHeader(wait, now()) : null;
      if (retryAfter !== null) headers['Retry-After'] = retryAfter;
      return new Response(JSON.stringify({success: false, error: `${NETWORKS[route.network].name} endpoint unavailable`,
        error_code: status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_UNAVAILABLE', upstream_status: status}),
        {status: transient ? status : status === 404 || status === 405 ? 501 : 502, headers});
    }
    // The browser cannot read an error body, so the kind of failure also travels as a header: a
    // page can then say the search took too long, or that there are too many to list here.
    const code = controller.signal.aborted || cause?.code === 'TIMEOUT' ? 'TIMEOUT' : cause?.code === 'TOO_LARGE' ? 'TOO_LARGE' : 'UPSTREAM_UNAVAILABLE';
    return new Response(JSON.stringify({success: false, error: `${NETWORKS[route.network].name} data unavailable; no other network was queried`,
      error_code: code}), {status: 502, headers: {...headers, 'X-Xeris-Error': code.toLowerCase()}});
  } finally { clearTimeout(timer); }
}

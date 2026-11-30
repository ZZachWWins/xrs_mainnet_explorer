import test from 'node:test';
import assert from 'node:assert/strict';
import {NETWORKS} from '../src/network.mjs';
import {createExplorerAPI, ExplorerError, retryAfterMilliseconds} from '../src/explorer-api.mjs';
import {proxyResponse} from '../src/proxy.mjs';

const reply = (value, network = 'mainnet', options = {}) => new Response(JSON.stringify(value), {
  ...options, headers: {'x-xeris-network': network,
    ...(network === 'mainnet' ? {'x-xeris-chain-id': NETWORKS.mainnet.chainId} : {}), ...options.headers},
});
const identity = network => reply({success: true, data: {slot: 27201, hash: NETWORKS[network].checkpointHash}}, network);
const memoryStorage = () => {
  const values = new Map();
  return {getItem:key=>values.has(key)?values.get(key):null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)};
};

test('verified route data survives a transient outage and remains isolated by network', async () => {
  const cacheStorage=memoryStorage(),freshness=[];let offline=false;
  const fetchImpl=async url=>{
    if(offline)throw new TypeError('Synthetic outage');
    if(url.endsWith('/identity/checkpoint'))return identity('mainnet');
    if(url.endsWith('/v2/validators'))return reply({success:true,data:[{address:'validator-one'}]});
    throw new Error('Unexpected route '+url);
  };
  const live=createExplorerAPI('mainnet',{cacheStorage,fetchImpl});
  assert.deepEqual(await live.validators(),[{address:'validator-one'}]);
  offline=true;
  const retained=createExplorerAPI('mainnet',{cacheStorage,fetchImpl,onFreshness:value=>freshness.push(value)});
  assert.deepEqual(await retained.validators(),[{address:'validator-one'}]);
  assert.ok(freshness.some(value=>value.state==='stale'&&value.path==='/identity/checkpoint'));
  assert.ok(freshness.some(value=>value.state==='stale'&&value.path==='/v2/validators'));
  const testnet=createExplorerAPI('testnet',{cacheStorage,fetchImpl});
  await assert.rejects(testnet.ready(),error=>error.retryable===true);
});

test('one transient identity failure can recover without permitting another chain', async () => {
  const calls = []; let fail = true;
  const api = createExplorerAPI('mainnet', {fetchImpl: async url => {
    calls.push(url);
    if (url.endsWith('/identity/checkpoint')) {
      if (fail) { fail = false; throw new TypeError('Synthetic network interruption'); }
      return identity('mainnet');
    }
    return reply({success: true, data: []});
  }});
  await assert.rejects(api.ready(), e => e instanceof ExplorerError && e.code === 'TRANSPORT_ERROR' && e.retryable);
  assert.equal(calls.length, 1);
  assert.deepEqual(await api.validators(), []);
  assert.equal(calls.length, 3);
});

test('429 identity errors retain retry instructions and do not automatically retry', async () => {
  let calls = 0;
  const api = createExplorerAPI('mainnet', {fetchImpl: async () => {
    calls++; return reply({}, 'mainnet', {status: 429, headers: {'retry-after': '9'}});
  }});
  await assert.rejects(api.ready(), e => e.code === 'RATE_LIMITED' && e.status === 429 && e.retryAfterMs === 9000 && e.retryable);
  assert.equal(calls, 1);
});

test('retained route data honors per-path Retry-After without blocking other routes', async () => {
  const cacheStorage=memoryStorage();let clock=10_000,validatorCalls=0,blockCalls=0,busy=false;
  const fetchImpl=async url=>{
    if(url.endsWith('/identity/checkpoint'))return identity('mainnet');
    if(url.endsWith('/v2/validators')){
      validatorCalls++;
      if(busy)return reply({},'mainnet',{status:503,headers:{'retry-after':'30'}});
      return reply({success:true,data:[{address:'validator-one'}]});
    }
    if(url.endsWith('/v2/blocks?page=1&page_size=10')){blockCalls++;return reply({success:true,data:[]});}
    throw new Error('Unexpected route '+url);
  };
  const api=createExplorerAPI('mainnet',{cacheStorage,fetchImpl,now:()=>clock});
  assert.equal((await api.validators())[0].address,'validator-one');
  busy=true;
  assert.equal((await api.validators())[0].address,'validator-one');
  assert.equal(validatorCalls,2);
  clock+=29_999;
  assert.equal((await api.validators())[0].address,'validator-one');
  assert.equal(validatorCalls,2,'cached fallback must not re-probe before Retry-After');
  assert.deepEqual(await api.blocks(),[]);
  assert.equal(blockCalls,1,'backoff must remain isolated to the failed path');
  clock+=1;busy=false;
  assert.equal((await api.validators())[0].address,'validator-one');
  assert.equal(validatorCalls,3);
});

test('actual checkpoint/header mismatches remain latched even if next response would be valid', async () => {
  for (const wrong of [() => identity('testnet'),
    () => reply({success: true, data: {slot: 27201, hash: NETWORKS.mainnet.checkpointHash}}, 'mainnet', {headers: {'x-xeris-chain-id': 'xeris-mainnet-other'}}),
    () => reply({success: true, data: {slot: 27201, hash: NETWORKS.testnet.checkpointHash}})]) {
    let calls = 0;
    const api = createExplorerAPI('mainnet', {fetchImpl: async () => { calls++; return calls === 1 ? wrong() : identity('mainnet'); }});
    await assert.rejects(api.ready(), e => e.code === 'NETWORK_MISMATCH' && !e.retryable);
    await assert.rejects(api.ready(), e => e.code === 'NETWORK_MISMATCH');
    assert.equal(calls, 1);
  }
});

test('missing optional supply never replaces otherwise valid stats or emits global failure', async () => {
  const errors = []; let feedCalls = 0;
  const api = createExplorerAPI('mainnet', {onError: (...args) => errors.push(args), fetchImpl: async url => {
    if (url.endsWith('/identity/checkpoint')) return identity('mainnet');
    if (url.endsWith('/v2/stats')) return reply({success: true, data: {current_slot: 35000, validator_count: 3}});
    if (url.includes('/v2/pools')) return reply({}, 'mainnet', {status: 503});
    feedCalls++; return reply({}, 'mainnet', {status: 503, headers: {'retry-after': '10'}});
  }});
  const stats = await api.stats();
  assert.equal(stats.current_slot, 35000);
  assert.equal(stats.circulating_supply, undefined);
  assert.equal(feedCalls, 1);
  assert.equal(errors.length, 0);
});

test('optional supply deadline completes even when fetch ignores cancellation', async () => {
  const errors = [];
  const api = createExplorerAPI('mainnet', {supplyTimeoutMs: 5, onError: (...args) => errors.push(args), fetchImpl: async url => {
    if (url.endsWith('/identity/checkpoint')) return identity('mainnet');
    if (url.endsWith('/v2/stats')) return reply({success: true, data: {current_slot: 35001, validator_count: 3}});
    if (url.includes('/v2/pools')) return reply({}, 'mainnet', {status: 503});
    return new Promise(() => {});
  }});
  assert.equal((await api.stats()).current_slot, 35001);
  assert.equal(errors.length, 0);
});

test('optional history enrichment cannot report a global endpoint failure', async () => {
  const errors = [];
  const api = createExplorerAPI('mainnet', {onError: (...args) => errors.push(args), fetchImpl: async url =>
    url.endsWith('/identity/checkpoint') ? identity('mainnet') : reply({}, 'mainnet', {status: 501})});
  await assert.rejects(api.block(20000, {optional: true}), e => e.code === 'UNSUPPORTED_ENDPOINT' && !e.retryable);
  assert.equal(errors.length, 0);
  await assert.rejects(api.block(20000));
  assert.equal(errors.length, 1);
});

test('a stalled response body expires, cancels, and can be retried', async () => {
  let calls = 0, cancelled = false;
  const api = createExplorerAPI('mainnet', {readTimeoutMs: 5, fetchImpl: async () => {
    calls++;
    if (calls !== 1) return identity('mainnet');
    return new Response(new ReadableStream({cancel() { cancelled = true; return new Promise(() => {}); }}), {headers: {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId}});
  }});
  await assert.rejects(api.ready(), e => e.code === 'TIMEOUT' && e.retryable);
  assert.equal(cancelled, true);
  assert.equal(await api.ready(), true);
});

test('body size/UTF-8 bounds reject invalid data rather than fabricating an empty success', async () => {
  for (const body of [Uint8Array.of(0xff), new Uint8Array(4_194_305)]) {
    const api = createExplorerAPI('mainnet', {fetchImpl: async () => new Response(body, {headers: {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId}})});
    await assert.rejects(api.ready(), e => e.code === 'INVALID_RESPONSE' && !e.retryable);
  }
});

test('coalesced failures retain each caller route context instead of first caller only', async () => {
  let context = '/old', resolve;
  const errors = [];
  const api = createExplorerAPI('mainnet', {getContext: () => context, onError: (_, route) => errors.push(route), fetchImpl: async url =>
    url.endsWith('/identity/checkpoint') ? identity('mainnet') : new Promise(r => { resolve = r; })});
  await api.ready();
  const first = api.validators();
  await new Promise(r => setTimeout(r, 0));
  context = '/new'; const second = api.validators();
  await new Promise(r => setTimeout(r, 0));
  resolve(reply({}, 'mainnet', {status: 502}));
  await Promise.allSettled([first, second]);
  assert.deepEqual(errors, ['/old', '/new']);
});

test('Retry-After supports dates and bounded integer values without exposing arbitrary header text', async () => {
  const now = Date.parse('2026-11-23T00:00:00Z');
  assert.equal(retryAfterMilliseconds('Mon, 23 Nov 2026 00:00:12 GMT', now), 12000);
  assert.equal(retryAfterMilliseconds('999999999', now), 60000);
  assert.equal(retryAfterMilliseconds('nonsense', now), 0);
  assert.equal(retryAfterMilliseconds('Sun, 22 Nov 2026 23:59:00 GMT', now), 0);
  for (const status of [429, 503]) {
    let calls = 0;
    const response = await proxyResponse(new Request('https://explorer.example/networks/mainnet/v2/stats'), {
      now: () => now, fetchImpl: async () => { calls++; return new Response('busy', {status, headers: {'Retry-After': 'Mon, 23 Nov 2026 00:00:12 GMT'}}); },
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('retry-after'), '12');
    assert.equal(response.headers.get('x-xeris-network'), 'mainnet');
    assert.equal(calls, 1);
  }
});

test('the client waits at most one minute, whatever Retry-After says', async () => {
  const now = Date.parse('2026-11-23T00:00:00Z');
  for (const [value, ms] of [
    ['0', 0], ['7', 7000], ['60', 60000], ['61', 60000], ['86400', 60000], ['999999999', 60000],
    ['9'.repeat(400), 0], ['1'.repeat(100), 60000],
    ['-5', 0], ['-86400', 0], ['12.5', 0], ['1e3', 0], ['0x10', 0], ['Infinity', 0], ['', 0], ['soon', 0], ['2042', 60000], [' 42 ', 42000],
    ['Mon, 23 Nov 2026 00:00:30 GMT', 30000], ['Tue, 24 Nov 2026 00:00:00 GMT', 60000], ['Fri, 31 Dec 9999 23:59:59 GMT', 60000],
    ['Sun, 22 Nov 2026 00:00:00 GMT', 0], ['Mon, 99 Nov 2026 00:00:00 GMT', 0], ['tomorrow', 0],
  ]) assert.equal(retryAfterMilliseconds(value, now), ms, JSON.stringify(value));
  for (const value of [null, undefined, 42]) assert.equal(retryAfterMilliseconds(value, now), 0);
  // The error a page receives carries the capped wait, and a repeat read inside the wait stays capped.
  for (const asked of ['86400', 'Fri, 31 Dec 9999 23:59:59 GMT']) {
    let calls = 0;
    const api = createExplorerAPI('mainnet', {now: () => now, fetchImpl: async url => {
      if (url.endsWith('/identity/checkpoint')) return identity('mainnet');
      calls++; return reply({}, 'mainnet', {status: 429, headers: {'retry-after': asked}});
    }});
    await api.ready();
    await assert.rejects(api.validators(), e => e.retryable && e.retryAfterMs === 60000);
    await assert.rejects(api.validators(), e => e.code === 'RATE_LIMITED' && e.retryAfterMs <= 60000 && e.retryAfterMs > 0);
    assert.equal(calls, 1);
  }
});

test('proxy body deadline also bounds streams whose cancellation handler never settles', async () => {
  let cancelled = false;
  const response = await proxyResponse(new Request('https://explorer.example/networks/mainnet/v2/stats'), {
    timeoutMs: 5, fetchImpl: async () => new Response(new ReadableStream({cancel() { cancelled = true; return new Promise(() => {}); }}), {headers: {'Content-Type': 'application/json'}}),
  });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error_code, 'TIMEOUT');
  assert.equal(cancelled, true);
});

test('proxy rejects malformed UTF-8 even when replacement decoding would form valid JSON', async () => {
  const response = await proxyResponse(new Request('https://explorer.example/networks/mainnet/v2/stats'), {
    fetchImpl: async () => new Response(Uint8Array.of(123,34,97,34,58,34,255,34,125), {headers: {'Content-Type': 'application/json'}}),
  });
  assert.equal(response.status, 502);
});

test('optional enrichment cannot impose its shorter deadline on a primary block detail read', async () => {
  const resolves = [];
  const api = createExplorerAPI('mainnet', {fetchImpl: async url => url.endsWith('/identity/checkpoint') ? identity('mainnet') :
    new Promise(resolve => resolves.push(resolve))});
  await api.ready();
  const enrichment = api.block(35000, {optional: true});
  const detail = api.block(35000);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(resolves.length, 2);
  for (const resolve of resolves) resolve(reply({success: true, data: {slot: 35000, transactions: []}}));
  assert.equal((await enrichment).slot, 35000);
  assert.equal((await detail).slot, 35000);
});

test('the proxy passes on at most a one-minute Retry-After, whatever the node asks for', async () => {
  const now = Date.parse('2026-11-23T00:00:00Z');
  for (const [asked, relayed] of [['999999999', '60'], ['86400', '60'], ['61', '60'], ['60', '60'], ['7', '7'], ['Tue, 24 Nov 2026 00:00:00 GMT', '60'], ['Mon, 23 Nov 2026 00:00:30 GMT', '30']]) {
    const response = await proxyResponse(new Request('https://explorer.example/networks/mainnet/v2/stats'), {
      now: () => now, fetchImpl: async () => new Response('busy', {status: 429, headers: {'Retry-After': asked}})});
    assert.equal(response.status, 429); assert.equal(response.headers.get('retry-after'), relayed, asked);
  }
});

// ---- the page's own Refresh control while a server-requested wait runs ----
class PageNode {
  constructor(tag) { Object.assign(this, {tagName: tag.toUpperCase(), children: [], parentNode: null, attributes: new Map(), dataset: {}, style: {}, ownText: '', listeners: new Map()}); }
  get id() { return this.attributes.get('id') ?? ''; } set id(value) { this.attributes.set('id', String(value)); }
  get hidden() { return this.attributes.has('hidden'); } set hidden(value) { if (value) this.attributes.set('hidden', ''); else this.attributes.delete('hidden'); }
  get disabled() { return this.attributes.has('disabled'); } set disabled(value) { if (value) this.attributes.set('disabled', ''); else this.attributes.delete('disabled'); }
  get childElementCount() { return this.children.length; }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this.ownText = String(value); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  append(...nodes) { for (const node of nodes) { if (typeof node === 'string') this.ownText += node; else { node.parentNode = this; this.children.push(node); } } }
  replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null; this.children = []; this.ownText = ''; this.append(...nodes); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
  querySelectorAll() { return []; }
  querySelector(selector) { return this.descendants().find(node => node.tagName === selector.toUpperCase()) ?? null; }
  focus() {}
}

async function rateLimitedPage(retryAfter) {
  let now = 0, id = 0;
  const timers = new Map();
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };
  const clock = {
    setTimeout: (run, ms = 0) => { timers.set(++id, {run, at: now + Math.max(0, ms)}); return id; },
    clearTimeout: key => { timers.delete(key); }, setInterval: () => ++id, clearInterval: () => {},
    async advance(ms) {
      const until = now + ms; await settle();
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].run(); await settle();
      }
      now = until; await settle();
    },
  };
  const nodes = new Map(['network-status', 'network-freshness', 'data-notice', 'startup-loader', 'root', 'skip-to-content', 'loading-title', 'loading-detail']
    .map(name => { const node = new PageNode('div'); node.id = name; return [name, node]; }));
  const document = {title: '', activeElement: null, visibilityState: 'visible', documentElement: new PageNode('html'),
    createElement: tag => new PageNode(tag), getElementById: name => nodes.get(name) ?? null,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {}};
  const location = {url: new URL('https://explorer.example/?network=testnet'),
    get href() { return this.url.href; }, get pathname() { return this.url.pathname; }, get search() { return this.url.search; }, get hash() { return this.url.hash; },
    assign() {}, reload() {}};
  const history = {state: null, pushState(state, unused, url) { location.url = new URL(url, location.url); }, replaceState(state, unused, url) { location.url = new URL(url, location.url); }};
  const window = {document, location, history, addEventListener() {}};
  class MutationObserver { observe() {} disconnect() {} }
  // The checkpoint answers only once the interface has failed to load, so the connection panel is what the reader sees.
  let release; const held = new Promise(resolve => { release = resolve; });
  let checkpointCalls = 0;
  const fetchImpl = async () => { checkpointCalls++; await held; return reply({}, 'testnet', {status: 429, headers: {'retry-after': retryAfter}}); };
  const {startExplorer} = await import('../src/bootstrap.mjs');
  void startExplorer({window, MutationObserver, fetchImpl, storage: null, ...clock,
    importModule: specifier => specifier.startsWith('/assets/') ? Promise.reject(new Error('bundle unavailable')) : import(new URL('../src/' + specifier.slice(2), import.meta.url)),
    experienceImport: async () => { throw new Error('not published'); }});
  await clock.advance(1000);
  release(); await clock.advance(0);
  const root = nodes.get('root');
  return {clock, button: () => root.querySelector('button'), text: () => root.textContent, calls: () => checkpointCalls};
}

test('the Refresh control works again as soon as a server-requested wait ends', async () => {
  const page = await rateLimitedPage('2');
  assert.equal(page.button()?.disabled, true, 'Refresh waits while the network asks for a pause');
  assert.match(page.text(), /2 seconds/, 'the page says when Refresh will work again');
  await page.clock.advance(2000);
  // The automatic retry is still a few seconds away, but the reader may already try.
  assert.equal(page.calls(), 1);
  assert.equal(page.button().disabled, false, 'Refresh is usable once the wait is over');
  assert.doesNotMatch(page.text(), /seconds/);
});

test('a Retry-After of a day still leaves Refresh usable within a minute', async () => {
  const page = await rateLimitedPage('86400');
  assert.equal(page.button()?.disabled, true);
  assert.match(page.text(), /60 seconds/);
  await page.clock.advance(59_999);
  assert.equal(page.button().disabled, true);
  // At one minute the page either lets the reader refresh or is already refreshing on its own.
  await page.clock.advance(1);
  assert.ok(!page.button().disabled || page.calls() > 1, 'never disabled for longer than the capped wait');
});

test('the proxy names a too-large answer and a timeout, and the browser keeps them apart from other failures', async () => {
  const big = 'x'.repeat(4_194_305);
  const tooLarge = await proxyResponse(new Request('https://explorer.example/networks/mainnet/v2/pools?limit=25'), {
    fetchImpl: async () => new Response(big, {headers: {'Content-Type': 'application/json'}})});
  assert.equal(tooLarge.status, 502);
  assert.equal(tooLarge.headers.get('x-xeris-error'), 'too_large');
  assert.equal((await tooLarge.json()).error_code, 'TOO_LARGE');
  const broken = await proxyResponse(new Request('https://explorer.example/networks/mainnet/v2/pools?limit=25'), {
    fetchImpl: async () => new Response('not json', {headers: {'Content-Type': 'application/json'}})});
  assert.equal(broken.headers.get('x-xeris-error'), 'upstream_unavailable');
  // A too-large answer is marked as such but keeps the plain, retryable failure: only a list read
  // words it as "too many to list here".
  for (const [header, code, retryable] of [['too_large', 'HTTP_ERROR', true], ['timeout', 'TIMEOUT', true], ['upstream_unavailable', 'HTTP_ERROR', true], [null, 'HTTP_ERROR', true]]) {
    const api = createExplorerAPI('mainnet', {cacheStorage: null, fetchImpl: async url => url.endsWith('/identity/checkpoint') ? identity('mainnet')
      : reply({}, 'mainnet', {status: 502, headers: header ? {'x-xeris-error': header} : {}})});
    await assert.rejects(api.validators(), e => e.code === code && e.retryable === retryable && e.status === 502 &&
      e.tooLarge === (header === 'too_large' || undefined), String(header));
  }
  // Only a 502 from the proxy carries a name; the same header on another status is ignored.
  const api = createExplorerAPI('mainnet', {cacheStorage: null, fetchImpl: async url => url.endsWith('/identity/checkpoint') ? identity('mainnet')
    : reply({}, 'mainnet', {status: 503, headers: {'x-xeris-error': 'too_large'}})});
  await assert.rejects(api.validators(), e => e.code === 'HTTP_ERROR' && e.status === 503);
});

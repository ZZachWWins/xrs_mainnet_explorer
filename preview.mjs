// Local-only static preview with the same fixed read-only proxy as deployment.
import http from 'node:http';
import {readFile, stat} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {proxyResponse} from './src/proxy.mjs';
import {createHistoryFunction} from './netlify/functions/history.mjs';
import {previewFor, rewriteHead, isPreviewAgent, listedPreview} from './src/link-preview.mjs';
import * as builtList from './dist/verified-tokens.mjs';
// Preview uses the same fixed public cloud history source. It has no deployed
// Blobs context and never probes credentials; unavailable cloud data stays explicit.
const historyPreview=createHistoryFunction({adapter:{readCurrent:async()=>null,readGeneration:async()=>null,readJSON:async()=>null}});
const directory = fileURLToPath(new URL('./dist/', import.meta.url));
const types = {'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.svg': 'image/svg+xml', '.txt': 'text/plain', '.woff2': 'font/woff2', '.xml': 'application/xml'};
// PORT lets a second preview run beside the usual one; anything that is not a valid port means the usual one.
const port = /^[1-9][0-9]{0,4}$/.test(process.env.PORT || '') && Number(process.env.PORT) <= 65535 ? Number(process.env.PORT) : 8770;
let active = 0;
/**
 * The page rules in netlify.toml's [[redirects]] that answer with a published file
 * (to = "/index.html"), in order, so the preview answers page addresses exactly as the
 * host does: a real route gets the page with 200 and an unknown address gets it with 404.
 * Rules to Functions are left out; the preview serves those addresses itself below.
 * Null when the file cannot be read or holds a rule this reader does not understand, and
 * the preview then answers every address without an extension with the page, as before.
 */
export function readPageRules(toml) {
  try {
    const rules = [];
    for (const block of String(toml).replace(/^\s*#.*$/gm, '').split(/^\[\[redirects\]\]\s*$/m).slice(1)) {
      const body = block.split(/^\[/m)[0], field = name => new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, 'm').exec(body)?.[1];
      const from = JSON.parse(field('from')), to = JSON.parse(field('to')), status = Number(field('status') ?? 301), force = field('force') === 'true';
      if (to.startsWith('/.netlify/functions/')) continue;
      if (!/^\/[A-Za-z0-9_\/-]*(\/\*|\*)?$/.test(from) || !/^\/[A-Za-z0-9_.\/-]+$/.test(to) || ![200, 404].includes(status)) return null;
      rules.push({from, to, status, force});
    }
    return rules.length ? rules : null;
  } catch { return null; }
}
/** True when a netlify.toml `from` matches pathname. A trailing "*" matches the rest of the address; a trailing slash is ignored, as the host ignores it. */
function matches(from, pathname) {
  if (from.endsWith('*')) return pathname.startsWith(from.slice(0, -1));
  return pathname === from || (pathname.length > 1 && pathname.endsWith('/') && pathname.slice(0, -1) === from);
}
/**
 * What the host serves at pathname: {file, status} with file relative to dist/, or null
 * for a plain 404. Like Netlify: a forced rule wins, then a published file, then the first
 * rule that matches. isFile(relative) tells whether dist/ holds that file.
 */
export async function resolveStatic(pathname, rules, isFile) {
  const relative = pathname.replace(/^\/+/, '');
  if (!rules) return path.extname(relative) ? {file: relative, status: 200} : {file: 'index.html', status: 200};
  const forced = rules.find(rule => rule.force && matches(rule.from, pathname));
  if (!forced && relative && await isFile(relative)) return {file: relative, status: 200};
  if (!forced && !relative) return {file: 'index.html', status: 200};
  const rule = forced || rules.find(candidate => matches(candidate.from, pathname));
  return rule ? {file: rule.to.slice(1), status: rule.status} : null;
}
let pageRules = null;
try { pageRules = readPageRules(readFileSync(new URL('./netlify.toml', import.meta.url), 'utf8')); } catch { pageRules = null; }
if (!pageRules) console.warn('preview: netlify.toml page rules unreadable; every address without an extension answers the page');
/**
 * Development only (off unless PREVIEW_CACHE_SECONDS is set): remembers successful
 * upstream reads briefly so repeated local page loads do not burst the public node.
 * A remembered answer carries the time it was read, so the page shows its real age.
 * The network identity checkpoint is always read live, and the cache is bounded.
 */
export function createPreviewCache({seconds = 0, clock = Date.now, maxEntries = 200, maxBytes = 32 * 1024 * 1024} = {}) {
  const remembered = new Map(), inflight = new Map(); let bytes = 0;
  const drop = key => { const entry = remembered.get(key); if (entry) { bytes -= entry.value.body.length; remembered.delete(key); } };
  return async function upstream(key, read, ttl = seconds) {
    if (!seconds || !ttl || key.includes('/identity/checkpoint')) return read();
    const hit = remembered.get(key);
    // Age in whole seconds, as a CDN would send it: the page dates an answer by Age, not by the read time.
    if (hit && hit.until > clock()) return {...hit.value, headers: {...hit.value.headers, 'x-xeris-observed-at': String(hit.observedAt),
      'age': String(Math.max(0, Math.floor((clock() - hit.observedAt) / 1000)))}};
    if (hit) drop(key);
    if (inflight.has(key)) return inflight.get(key);
    const task = read().then(value => {
      if (value.status === 200 && value.body.length <= maxBytes / 4) {
        drop(key); const now = clock();
        remembered.set(key, {value, until: now + ttl * 1000, observedAt: now}); bytes += value.body.length;
        // Oldest first, until both bounds hold.
        while (remembered.size > maxEntries || bytes > maxBytes) drop(remembered.keys().next().value);
      }
      return value;
    }).finally(() => inflight.delete(key));
    inflight.set(key, task);
    return task;
  };
}
const cacheSeconds = Math.max(0, Math.min(3600, Number(process.env.PREVIEW_CACHE_SECONDS) || 0));
const upstream = createPreviewCache({seconds: cacheSeconds});
const settled = async result => ({status: result.status, headers: Object.fromEntries(result.headers), body: Buffer.from(await result.arrayBuffer())});
let ratesHandler, marketHistoryHandler, marketRecordHandler, accountsHandler;
// Exported so tests can listen on a free port; it listens by itself only when run directly (below).
export const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  try {
    if (url.pathname.startsWith('/.netlify/functions/history/')) {
      if(active>=20){response.writeHead(503,{'Cache-Control':'no-store'}).end();return;}
      active++;
      try{
        const read=async()=>settled(await historyPreview(new Request(url,{method:request.method})));
        const result=request.method==='GET'?await upstream('history:'+url.pathname+url.search,read):await read();
        response.writeHead(result.status,result.headers);response.end(result.body);
      }finally{active--;}
      return;
    }
    if (url.pathname === '/.netlify/functions/rates') {
      ratesHandler ||= (await import('./netlify/functions/rates.mjs')).default;
      const result = await settled(await ratesHandler(new Request(url, {method: request.method})));
      response.writeHead(result.status, result.headers); response.end(result.body);
      return;
    }
    if (url.pathname === '/.netlify/functions/coin-icon') {
      const {default:handler} = await import('./netlify/functions/coin-icon.mjs');
      const result = await settled(await handler(new Request(url, {method:request.method})));
      response.writeHead(result.status, result.headers); response.end(result.body);
      return;
    }
    if (url.pathname === '/.netlify/functions/ecosystem-volume') {
      // No live store in local preview. The browser gets the normal unavailable
      // state until it is given a complete, time-aligned fixture by a test.
      const {createEcosystemFunction} = await import('./netlify/functions/ecosystem-volume.mjs');
      const read = createEcosystemFunction({openStore:async()=>null,get:async()=>Response.json({data:null})});
      const result = await settled(await read(new Request(url, {method:request.method})));
      response.writeHead(result.status, result.headers); response.end(result.body);
      return;
    }
    if (url.pathname === '/.netlify/functions/market-volume') {
      const {createVolumeFunction} = await import('./netlify/functions/market-volume.mjs');
      const read = createVolumeFunction({openStore: async () => ({getWithMetadata: async () => null})});
      const result = await settled(await read(new Request(url, {method: request.method})));
      response.writeHead(result.status, result.headers); response.end(result.body);
      return;
    }
    // The preview has no Blobs store, so the price history answers from the committed seed alone,
    // and the recorder can be run by hand: it reads and checks the node, then reports that it had nowhere to store.
    if (url.pathname === '/.netlify/functions/market-history' || url.pathname === '/.netlify/functions/market-record') {
      if (url.pathname.endsWith('/market-history')) marketHistoryHandler ||= (await import('./netlify/functions/market-history.mjs'))
        .createMarketHistoryFunction({openStore: async () => { throw new Error('No Blobs store in the preview'); }});
      else marketRecordHandler ||= (await import('./netlify/functions/market-record.mjs'))
        .createMarketRecorder({openStore: async () => { throw new Error('No Blobs store in the preview'); }});
      const handler = url.pathname.endsWith('/market-history') ? marketHistoryHandler : marketRecordHandler;
      const result = await settled(await handler(new Request(url, {method: request.method})));
      response.writeHead(result.status, result.headers); response.end(result.body);
      return;
    }
    // The shared list of every Mainnet wallet. The preview has no Blobs store, so the list lives in memory for as long
    // as the preview runs; it is built from the same public sources, at the same pace, as on the site. A local run is
    // not production: it has the smaller hourly request cap of a deploy's own store.
    if (url.pathname === '/.netlify/functions/accounts') {
      if (!accountsHandler) {
        const accounts = await import('./src/accounts-snapshot.mjs');
        accountsHandler = accounts.createAccountsSnapshotHandler({store: accounts.createMemoryStore(), edgeCache: false, storeScope: () => 'deploy'});
      }
      const match = request.headers['if-none-match'];
      const result = await settled(await accountsHandler(new Request(url, {method: request.method, headers: typeof match === 'string' ? {'if-none-match': match} : {}})));
      response.writeHead(result.status, result.headers); response.end(result.status === 304 ? undefined : result.body);
      return;
    }
    if (url.pathname.startsWith('/networks/')) {
      if (active >= 20) { response.writeHead(503, {'Cache-Control': 'no-store'}).end(); return; }
      active++;
      try {
        const chunks = []; let size = 0;
        for await (const chunk of request) { size += chunk.length; if (size > 8192) throw new Error('Body too large'); chunks.push(chunk); }
        const init = {method: request.method, headers: {'Content-Type': 'application/json'}};
        if (request.method !== 'GET' && request.method !== 'HEAD') init.body = Buffer.concat(chunks);
        const read = async () => settled(await proxyResponse(new Request(url, init)));
        // The market feed is only valid for seconds, and the newest blocks and the chain's counters change every
        // few seconds, so those are held for a few seconds at most. Everything else is held for the full time.
        const head = /\/v2\/stats$/.test(url.pathname) || (/\/v2\/blocks$/.test(url.pathname) && (url.searchParams.get('page') || '1') === '1');
        const hold = url.pathname.includes('/market/') ? Math.min(5, cacheSeconds) : head ? Math.min(3, cacheSeconds) : cacheSeconds;
        const result = request.method === 'GET' ? await upstream('live:' + url.pathname + url.search, read, hold) : await read();
        response.writeHead(result.status, result.headers);
        response.end(result.body);
      } finally { active--; }
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('\0')) { response.writeHead(400).end(); return; }
    const inside = relative => { const full = path.resolve(directory, relative); return full.startsWith(directory) ? full : null; };
    const isFile = async relative => { const full = inside(relative); try { return Boolean(full) && (await stat(full)).isFile(); } catch { return false; } };
    const served = await resolveStatic(pathname, pageRules, isFile);
    if (!served) { response.writeHead(404, {'Content-Type': 'text/plain', 'Cache-Control': 'no-store'}).end('Not found'); return; }
    const {file: relative, status} = served;
    const full = inside(relative);
    if (!full) { response.writeHead(403).end(); return; }
    let data = await readFile(full);
    // Pages get the same per-address title and description the Edge Function writes when
    // deployed; like it, only on a page answered with 200. A preview fetcher also gets a token
    // on the built Xeris list named from its entry; nothing is read here, so no other token is.
    if (relative === 'index.html' && status === 200) {
      const preview = (isPreviewAgent(request.headers['user-agent']) && listedPreview(url.href, {list: builtList})) || previewFor(url.href);
      if (preview) data = Buffer.from(rewriteHead(data.toString('utf8'), preview, url.href));
    }
    response.writeHead(status, {'Content-Type': types[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    response.end(request.method === 'HEAD' ? undefined : data);
  } catch { response.writeHead(404, {'Cache-Control': 'no-store'}).end('Unavailable'); }
});
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
// Listens only when run directly, so tests can import the cache.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  server.listen(port, '127.0.0.1', () => console.log(`Explorer preview: http://127.0.0.1:${port}`));

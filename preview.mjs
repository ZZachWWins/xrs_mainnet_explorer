// Local-only static preview with the same fixed read-only proxy as deployment.
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {proxyResponse} from './src/proxy.mjs';
import {createHistoryFunction} from './netlify/functions/history.mjs';
// Preview uses the same fixed public cloud history source. It has no deployed
// Blobs context and never probes credentials; unavailable cloud data stays explicit.
const historyPreview=createHistoryFunction({adapter:{readCurrent:async()=>null,readGeneration:async()=>null,readJSON:async()=>null}});
const directory = fileURLToPath(new URL('./dist/', import.meta.url));
const types = {'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.svg': 'image/svg+xml'};
let active = 0;
// Development only (off unless PREVIEW_CACHE_SECONDS is set): remembers successful
// upstream reads briefly so repeated local page loads do not burst the public node.
const cacheSeconds = Math.max(0, Math.min(3600, Number(process.env.PREVIEW_CACHE_SECONDS) || 0)), remembered = new Map(), inflight = new Map();
async function upstream(key, read, seconds = cacheSeconds) {
  if (!cacheSeconds) return read();
  const hit = remembered.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (inflight.has(key)) return inflight.get(key);
  const task = read().then(value => {
    if (value.status === 200) { remembered.set(key, {value, until: Date.now() + seconds * 1000}); if (remembered.size > 5000) remembered.delete(remembered.keys().next().value); }
    return value;
  }).finally(() => inflight.delete(key));
  inflight.set(key, task);
  return task;
}
const settled = async result => ({status: result.status, headers: Object.fromEntries(result.headers), body: Buffer.from(await result.arrayBuffer())});
let ratesHandler;
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1:8770');
  try {
    if (url.pathname.startsWith('/api/history/')||url.pathname.startsWith('/.netlify/functions/history/')) {
      if(active>=20){response.writeHead(503,{'Cache-Control':'no-store'}).end();return;}
      active++;
      try{
        const read=async()=>settled(await historyPreview(new Request(url,{method:request.method})));
        const result=request.method==='GET'?await upstream('history:'+url.pathname+url.search,read):await read();
        response.writeHead(result.status,result.headers);response.end(result.body);
      }finally{active--;}
      return;
    }
    if (url.pathname === '/api/rates' || url.pathname === '/.netlify/functions/rates') {
      ratesHandler ||= (await import('./netlify/functions/rates.mjs')).default;
      const result = await settled(await ratesHandler(new Request(url, {method: request.method})));
      response.writeHead(result.status, result.headers); response.end(result.body);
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
        // The market feed is only valid for seconds, so it is held for a few seconds at most.
        const result = request.method === 'GET' ? await upstream('live:' + url.pathname + url.search, read, url.pathname.includes('/market/') ? Math.min(5, cacheSeconds) : cacheSeconds) : await read();
        response.writeHead(result.status, result.headers);
        response.end(result.body);
      } finally { active--; }
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('\0')) { response.writeHead(400).end(); return; }
    let relative = pathname.replace(/^\/+/, '') || 'index.html';
    if (!path.extname(relative)) relative = 'index.html';
    const full = path.resolve(directory, relative);
    if (!full.startsWith(directory)) { response.writeHead(403).end(); return; }
    const data = await readFile(full);
    response.writeHead(200, {'Content-Type': types[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    response.end(request.method === 'HEAD' ? undefined : data);
  } catch { response.writeHead(404, {'Cache-Control': 'no-store'}).end('Unavailable'); }
});
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
server.listen(8770, '127.0.0.1', () => console.log('Explorer preview: http://127.0.0.1:8770'));

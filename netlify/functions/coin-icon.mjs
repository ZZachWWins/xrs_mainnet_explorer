// Public, same-origin thumbnails only. Neither token metadata nor visitors
// supply external URLs. No wallet, viewer identifiers or referrer are sent.
import tokens from '../../data/verified-tokens.json' with {type:'json'};
import {launchId} from '../../src/asset-mark.mjs';

const HOST = 'https://launchpad.xerisweb.com';
const LIMIT = 64 * 1024;

function reply(status, body = null) {
  const ttl = status === 200 ? 45 : status === 204 ? 15 : 0;
  return new Response(body, {status, headers:{
    ...(body ? {'Content-Type':'image/webp'} : {}),
    'X-Content-Type-Options':'nosniff',
    'Cross-Origin-Resource-Policy':'same-origin',
    'Cache-Control':ttl ? 'public, max-age=10' : 'no-store',
    'Netlify-CDN-Cache-Control':ttl ? 'public, durable, s-maxage='+ttl : 'no-store'
  }});
}

async function read(response, mime) {
  const reader = response.body?.getReader();
  if (!reader) throw Error();
  try {
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim() !== mime ||
        Number(response.headers.get('content-length')) > LIMIT) throw Error();
    const bytes = new Uint8Array(LIMIT);
    let used = 0;
    for (;;) {
      const {value,done} = await reader.read();
      if (done) return bytes.slice(0,used);
      if (used + value.byteLength > LIMIT) throw Error();
      bytes.set(value,used);
      used += value.byteLength;
    }
  } finally { await reader.cancel().catch(()=>{}); }
}

// The public /64 rendition is a small still WebP. Reject animated containers,
// unrelated payloads and incorrect dimensions even with an image content type.
function thumbnail(bytes) {
  if (bytes.length < 30) return false;
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
  const at = n => view.getUint32(n,true);
  const word = n => String.fromCharCode(...bytes.subarray(n,n+4));
  if (word(0) !== 'RIFF' || at(4) !== bytes.length-8 || word(8) !== 'WEBP') return false;
  if (word(12) === 'VP8X') return at(16) === 10 && !(bytes[20]&2) &&
    (at(24)&0xffffff) === 63 && (at(26)>>>8) === 63;
  if (word(12) === 'VP8L') return bytes[20] === 0x2f &&
    (at(21)&0x3fff) === 63 && ((at(21)>>>14)&0x3fff) === 63;
  return word(12) === 'VP8 ' && (at(23)&0xffffff) === 0x2a019d &&
    view.getUint16(26,true) === 64 && view.getUint16(28,true) === 64;
}

export async function coinIcon(request, get) {
  if (request.method !== 'GET') return reply(405);
  const params = new URL(request.url).searchParams;
  const id = params.get('coin'), token = 'lp_'+id;
  if (params.size !== 1 || !id || launchId(token) !== id) return reply(400);
  if (tokens.hidden.mainnet.includes(token)) return reply(204);
  const options = {signal:AbortSignal.timeout(4200),credentials:'omit',redirect:'error'};
  try {
    const metadata = await read(await get(HOST+'/api/v1/coins/'+id,options),'application/json');
    const {data} = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(metadata));
    const picture = data?.picture;
    if (data?.id !== id || data.token_id !== token || data.name_hidden !== false ||
        picture?.status !== 'approved' || typeof picture.image_id !== 'string' ||
        !/^[A-Za-z0-9_-]{22}$/.test(picture.image_id)) return reply(204);
    const bytes = await read(await get(HOST+'/i/'+picture.image_id+'/64',options),'image/webp');
    return thumbnail(bytes) ? reply(200,bytes) : reply(204);
  } catch { return reply(204); }
}

export default request => coinIcon(request,fetch);

// Same-origin, read-only projection of one public Launchpad trade.
// No forwarded request headers, wallet connection, cookies or caller-provided hosts.
import {COIN_ID, SIGNATURE} from '../../src/trade-details.mjs';

const source = 'https://launchpad.xerisweb.com/api/v1/coins/';
const MAX = 16_384;
const empty = status => new Response(null, {status, headers:{'Cache-Control':'no-store'}});

async function smallJSON(response) {
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json') ||
      Number(response.headers.get('content-length')) > MAX || !response.body) throw Error('Trade unavailable');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8',{fatal:true});
  let length = 0, text = '';
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      length += value.length;
      if (length > MAX) throw Error('Trade too large');
      text += decoder.decode(value,{stream:true});
    }
  } finally { await reader.cancel().catch(()=>{}); }
}

export async function resolveTrade(request, fetchImpl) {
  if (request.method !== 'GET') return empty(405);
  const query = new URL(request.url).searchParams;
  const id = query.get('coin'), signature = query.get('signature'), slot = query.get('slot');
  if (Array.from(query).length !== 3 || !id || !COIN_ID.test(id) || !signature || !SIGNATURE.test(signature) ||
      !/^[1-9]\d{0,15}$/.test(slot) || !Number.isSafeInteger(Number(slot))) return empty(400);
  try {
    const url = source + id + '/trades?slot=' + slot + '&signature=' + signature;
    const result = await smallJSON(await fetchImpl(url,{signal:AbortSignal.timeout(4500),redirect:'error',credentials:'omit'}));
    if (result?.chain_id !== 'xeris-mainnet-v4' || result.coin?.id !== id || result.coin.token_id !== 'lp_'+id ||
        !Array.isArray(result.data) || result.data.length > 1) return empty(502);
    const trade = result.data[0];
    if (trade && (trade.sig !== signature || trade.slot !== Number(slot))) return empty(502);
    const {name,ticker,token_id} = result.coin;
    const data = [];
    if (trade) {
      const {sig,slot,src,side,trader,xrs_raw,tokens_raw,fee_raw,final} = trade;
      data.push({sig,slot,src,side,trader,xrs_raw,tokens_raw,fee_raw,final});
    }
    return Response.json({chain_id:result.chain_id,coin:{id,token_id,name,ticker},data},{headers:{
      'Cache-Control':'public, max-age=0, must-revalidate',
      'Netlify-CDN-Cache-Control':trade?.final===true?'public, durable, s-maxage=60':'public, s-maxage=2',
      'Netlify-Vary':'query=coin|signature|slot','X-Content-Type-Options':'nosniff'
    }});
  } catch { return empty(503); }
}

export default request => resolveTrade(request,fetch);

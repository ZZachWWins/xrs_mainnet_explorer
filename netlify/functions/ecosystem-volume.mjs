import {MARKET_STORE,boundedText} from '../../src/market-samples.mjs';
import {volumeDocument} from '../../src/market-rollup.mjs';
import {ecosystemVolume} from '../../src/ecosystem-volume.mjs';

async function defaultStore() {
  const {getStore} = await import('@netlify/blobs');
  return getStore({name:MARKET_STORE,consistency:'strong'});
}

const source = 'https://launchpad.xerisweb.com/api/v1/market-volume';
async function launches(get,signal) {
  const response = await get(source,{signal,redirect:'error',credentials:'omit',headers:{Accept:'application/json'}});
  if (!response.ok || !/^application\/json\b/i.test(response.headers.get('content-type'))) throw Error();
  const feed = JSON.parse(await boundedText(response.body,256*1024));
  return feed.data;
}

export function createEcosystemFunction({openStore=defaultStore,get=fetch,now=Date.now,timeout=4600}={}) {
  return async request => {
    const reply = (status,body) => Response.json(body,{status,headers:{
      'Cache-Control':status === 200 ? 'public, max-age=30' : 'no-store',
      'Netlify-CDN-Cache-Control':status === 200 ? 'public, durable, s-maxage=60' : 'no-store',
      'X-Content-Type-Options':'nosniff',...(status === 405 ? {Allow:'GET'} : {})
    }});
    if (request.method !== 'GET') return reply(405,{error:'method'});
    const url = new URL(request.url);
    if (url.pathname !== '/.netlify/functions/ecosystem-volume' || url.search || url.hash) return reply(400,{error:'request'});
    const ctrl = new AbortController();
    let timer;
    try {
      const [{volume},feed] = await Promise.race([
        Promise.all([Promise.resolve().then(openStore).then(volumeDocument),launches(get,ctrl.signal)]),
        new Promise((_,reject)=>{ timer=setTimeout(()=>reject(Error()),timeout); })
      ]);
      return reply(200,ecosystemVolume(volume,feed,now()));
    } catch { return reply(503,{error:'unavailable'}); }
    finally { clearTimeout(timer); ctrl.abort(); }
  };
}

export default createEcosystemFunction();

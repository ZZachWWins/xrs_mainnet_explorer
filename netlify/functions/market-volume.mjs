import {MARKET_STORE} from '../../src/market-samples.mjs';
import {volumeDocument} from '../../src/market-rollup.mjs';
import {describeVolume} from '../../src/market-volume.mjs';

async function defaultStore() {
  const {getStore} = await import('@netlify/blobs');
  return getStore({name: MARKET_STORE, consistency: 'strong'});
}

export function createVolumeFunction({openStore = defaultStore, timeout = 4000} = {}) {
  return async request => {
    const reply = (status, body) => Response.json(body, {status, headers: {
      'Cache-Control': status === 200 ? 'public, max-age=30, s-maxage=60' : 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(status === 405 ? {Allow: 'GET'} : {})
    }});
    if (request.method !== 'GET') return reply(405, {error: 'method'});
    const url = new URL(request.url);
    if (url.pathname !== '/.netlify/functions/market-volume' || url.search || url.hash)
      return reply(400, {error: 'request'});
    let timer;
    try {
      const {volume} = await Promise.race([
        Promise.resolve().then(openStore).then(volumeDocument),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeout); })
      ]);
      return reply(200, describeVolume(volume));
    } catch { return reply(503, {error: 'unavailable'}); }
    finally { clearTimeout(timer); }
  };
}

export default createVolumeFunction();

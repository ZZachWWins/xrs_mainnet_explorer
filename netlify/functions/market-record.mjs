// Records the XRS price, because the node keeps no history of it. Every five minutes
// it reads the price feed and the pool from the Mainnet node, through the same fixed
// proxy the browser uses, and adds one sample to this site's Blobs store when the
// price or reserves changed, or once an hour so a reader can tell "unchanged" from
// "not recording". A run never throws and never stores anything that fails a check;
// it logs one line saying what it did. Nothing a caller sends is read.
import history from './history.mjs';
import {advanceVolume} from '../../src/market-rollup.mjs';
import {proxyResponse} from '../../src/proxy.mjs';
import {parsePublicJSON} from '../../src/network.mjs';
import {MARKET_STORE, appendSample, marketSample} from '../../src/market-samples.mjs';

const ORIGIN = 'https://explorer.invalid/networks/mainnet';
// Each node read has the proxy's own 10 s deadline; the store gets its own, so a run
// always ends well inside the platform's 30 s limit for a scheduled function.
const STORE_MS = 8_000;

async function defaultStore() {
  const {getStore} = await import('@netlify/blobs');
  // The platform supplies this site's credentials; no token or site option is passed.
  return getStore({name: MARKET_STORE, consistency: 'strong'});
}

/** One read through the proxy, parsed so that large integers stay exact digit strings. */
async function nodeRead(path, fetchImpl, now) {
  const response = await proxyResponse(new Request(ORIGIN + path), {fetchImpl, now});
  if (response.status !== 200 || response.headers.get('x-xeris-network') !== 'mainnet') {
    void response.body?.cancel().catch(() => {});
    throw new Error(`The node answered ${response.status} for ${path}`);
  }
  return parsePublicJSON(await response.text());
}

async function deadline(operation, ms) {
  let timer;
  try { return await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The store did not answer in time')), ms); })]); }
  finally { clearTimeout(timer); }
}

export function createMarketRecorder({fetchImpl = fetch, now = Date.now, openStore = defaultStore, log = line => console.log(line), storeTimeoutMs = STORE_MS, recordVolume = null} = {}) {
  async function run() {
    let feed, pools;
    try { [feed, pools] = await Promise.all([nodeRead('/market/supply', fetchImpl, now), nodeRead('/v2/pools', fetchImpl, now)]); }
    catch { return {status: 'node_unavailable'}; }
    let sample;
    try { sample = marketSample(feed, pools, now()); }
    catch (error) { return {status: 'invalid_feed', reason: error.message}; }
    let store;
    try { store = await deadline(() => openStore(), storeTimeoutMs); }
    catch { return {status: 'store_unavailable', slot: sample.slot}; }
    // Both operations are independent. Archive lag must never delay or suppress a price write.
    const volume = recordVolume ? deadline(() => recordVolume(store, sample, history,
      {signal: AbortSignal.timeout(7400)}), 7500).catch(() => 'deferred') : null;
    let result;
    try { result = await deadline(() => appendSample(store, sample), storeTimeoutMs); }
    catch { result = {status: 'store_failed'}; }
    return {...result, slot: sample.slot, ...(volume ? {volume: await volume} : {})};
  }
  return async () => {
    let outcome;
    try { outcome = await run(); } catch { outcome = {status: 'failed'}; }
    // One plain line per run. Never the store's errors, credentials or the node's raw answers.
    const parts = [`market-record: ${outcome.status}`];
    if (outcome.kind) parts.push(outcome.kind);
    if (outcome.slot) parts.push(`slot ${outcome.slot}`);
    if (outcome.month) parts.push(`month ${outcome.month}`);
    if (outcome.volume) parts.push('volume ' + outcome.volume);
    if (outcome.reason) parts.push(`(${outcome.reason})`);
    try { log(parts.join(' ')); } catch { /* logging is best effort */ }
    // The platform ignores what a scheduled run returns; the preview shows it to whoever calls the path by hand.
    return new Response(JSON.stringify(outcome), {status: 200, headers: {'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff'}});
  };
}

export default createMarketRecorder({recordVolume: advanceVolume});

// Netlify reads the schedule from here: every five minutes, on the published production deploy only.
export const config = {schedule: '*/5 * * * *'};

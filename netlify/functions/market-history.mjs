// The XRS price over time, for charts and for "what it was worth then". It joins the
// committed seed (every price change from the pool's creation, rebuilt exactly from the
// archive) with the months the recorder has stored since, and returns the steps for one
// range, oldest first. Blobs being slow or unreadable never makes it fail: it then
// answers from the seed alone and says so. Only the method, path and range are read.
import SEED from '../../data/price-seed.json' with {type: 'json'};
import {CHAIN_ID, MARKET_STORE, MAX_MONTH_BYTES, POOL_ID, boundedText, checkSeed, monthKey, monthOf, nextMonth, previousMonth, readMonth, samePrice,
  servedRecorded, servedSeed} from '../../src/market-samples.mjs';

const PATHS = ['/.netlify/functions/market-history'];
const DAY_MS = 86_400_000;
const RANGES = {'7d': 7 * DAY_MS, '30d': 30 * DAY_MS, '90d': 90 * DAY_MS, all: null};
const MAX_SAMPLES = 2000, MAX_MONTHS = 120;
// The recorder stores a heartbeat in every UTC hour it runs, five minutes apart at most,
// so two recorded samples further apart than this mean it was not running in between.
export const GAP_MS = 70 * 60_000;
class RequestError extends Error { constructor(status) { super('Unsupported price history request'); this.status = status; } }

function check(request) {
  if (request?.method !== 'GET') throw new RequestError(405);
  if (typeof request.url !== 'string' || request.url.length > 2048 || /[#\\]/.test(request.url)) throw new RequestError(400);
  let url;
  try { url = new URL(request.url, 'https://explorer.invalid'); } catch { throw new RequestError(400); }
  // Exactly one field, range, with one of the four values.
  const keys = [...url.searchParams.keys()];
  if (!PATHS.includes(url.pathname) || keys.length !== 1 || keys[0] !== 'range' || !Object.hasOwn(RANGES, url.searchParams.get('range')))
    throw new RequestError(400);
  return url.searchParams.get('range');
}
function respond(status, body, good) {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff',
    // The public XRS chart on the main site reads this same series without credentials.
    ...(status === 200 ? {'access-control-allow-origin': 'https://xerisweb.com'} : {}),
    // Only a whole answer may be kept, by browsers and the CDN, and only for a minute.
    'cache-control': good ? 'public, max-age=60' : 'no-store', ...(good ? {'netlify-vary': 'query=range'} : {}), ...(status === 405 ? {allow: 'GET'} : {})}});
}
async function deadline(operation, ms) {
  let timer;
  try { return await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The store did not answer in time')), ms); })]); }
  finally { clearTimeout(timer); }
}
async function defaultStore() {
  const {getStore} = await import('@netlify/blobs');
  return getStore({name: MARKET_STORE});
}

/**
 * At most MAX_SAMPLES samples: every change point is kept, and heartbeats are left out
 * evenly until the rest fit, so the gaps they show stay visible. Should the changes alone
 * be too many, the newest ones are kept.
 */
export function thin(samples, limit = MAX_SAMPLES) {
  if (samples.length <= limit) return {samples, thinned: false};
  const last = samples.length - 1;
  const changes = samples.filter((sample, index) => sample.kind === 'change' || index === 0 || index === last);
  if (changes.length >= limit) return {samples: carryGaps(samples, new Set(changes.slice(-limit))), thinned: true};
  const heartbeats = samples.filter((sample, index) => !(sample.kind === 'change' || index === 0 || index === last));
  const room = limit - changes.length, keep = new Set(changes);
  heartbeats.forEach((sample, index) => { if (Math.floor((index + 1) * room / heartbeats.length) > Math.floor(index * room / heartbeats.length)) keep.add(sample); });
  return {samples: carryGaps(samples, keep), thinned: true};
}
// A gap before a sample that is left out is still a gap before the next one kept.
function carryGaps(samples, keep) {
  const kept = [];
  let gap = false;
  for (const sample of samples) {
    if (!keep.has(sample)) { gap ||= sample.gap_before === true; continue; }
    kept.push(gap && sample.gap_before === false ? {...sample, gap_before: true} : sample);
    gap = false;
  }
  return kept;
}

export function createMarketHistoryFunction({openStore = defaultStore, now = Date.now, seed = SEED, freshMs = 60_000, storeTimeoutMs = 2500,
  pauseMs = 60_000, log = line => console.log(line)} = {}) {
  // The seed is replayed once when the function starts; one that does not replay is not served.
  const feeBps = checkSeed(seed);
  const seeded = seed.entries.map(entry => servedSeed(entry, feeBps));
  const seededThroughMs = seed.checked.observed_at_ms, firstMonth = monthOf(seededThroughMs);
  // Kept for the life of this function instance, each per range: the last good answer, one shared read, and a pause after a
  // failure. The pause is per range so that a slow read of every month for 'all' never takes the recorded samples from 7d.
  const remembered = new Map(), pending = new Map(), pausedUntil = new Map(), skipped = new Set();
  let store = null;

  function months(from, to) {
    // The month before the range is read too: its last sample may be the price in force when the range begins.
    let month = previousMonth(monthOf(from));
    if (month < firstMonth) month = firstMonth;
    const wanted = [];
    for (const last = monthOf(to); month <= last; month = nextMonth(month)) wanted.push(month);
    return wanted.slice(-MAX_MONTHS);
  }
  // A month that the store returns but that fails its checks is left out, as if nothing were recorded that month, and
  // said once in the log; only the store itself failing or not answering in time fails the whole read.
  async function storedMonth(opened, month) {
    const raw = await opened.get(monthKey(month), {type: 'stream'});
    if (raw === null || raw === undefined) return null;
    const text = await boundedText(raw, MAX_MONTH_BYTES);
    try { return readMonth(JSON.parse(text), month); }
    catch (error) {
      if (!skipped.has(month)) {
        skipped.add(month);
        try { log(`market-history: skipped month ${month} (${error instanceof SyntaxError ? 'not JSON' : error.message})`); } catch { /* logging is best effort */ }
      }
      return null;
    }
  }
  async function recorded(from, to) {
    const opened = store ||= await openStore();
    // Every month is asked for at once, so a long range takes no longer than a short one.
    return (await Promise.all(months(from, to).map(month => storedMonth(opened, month)))).filter(Boolean);
  }
  // The seed holds every change up to seededThroughMs; after that, the recorder watched for GAP_MS after each sample it stored.
  function unwatched(previous, sample) {
    if (!previous || sample.time_ms <= seededThroughMs) return false;
    let watchedUntil = previous.source === 'recorded' ? previous.time_ms + GAP_MS : previous.time_ms;
    if (previous.time_ms <= seededThroughMs) watchedUntil = Math.max(watchedUntil, seededThroughMs);
    return sample.time_ms > watchedUntil;
  }
  const startOf = (range, toMs) => RANGES[range] === null ? seeded[0].time_ms : toMs - RANGES[range];
  // documents is null when the stored months could not be read: the answer is then the seed alone.
  function build(range, toMs, documents) {
    const fromMs = startOf(range, toMs);
    const stored = (documents ?? []).flatMap(document => document.samples).filter(sample => sample.observed_at_ms <= toMs).map(servedRecorded);
    const merged = [...seeded, ...stored].sort((a, b) => a.time_ms - b.time_ms || a.slot - b.slot);
    // A step is a change only when it differs from the step before it, across seed and records alike;
    // a sample whose block is older than the one before it is from a lagging read and is left out.
    // gap_before marks a sample with a stretch before it that nobody watched: the price may have changed at any time in it.
    const steps = [];
    for (const sample of merged) {
      const previous = steps.at(-1);
      if (previous && sample.slot < previous.slot) continue;
      steps.push({...sample, kind: sample.source === 'seed' || !previous || !samePrice(previous, sample) ? 'change' : 'heartbeat',
        gap_before: unwatched(previous, sample)});
    }
    let start = 0;
    for (let index = 0; index < steps.length && steps[index].time_ms <= fromMs; index++) start = index;
    const {samples, thinned} = thin(steps.slice(start));
    const since = documents?.length ? Math.min(...documents.map(document => document.recording_since_ms)) : null;
    return {chain_id: CHAIN_ID, pool_id: POOL_ID, range, from_ms: fromMs, to_ms: toMs, recording_since_ms: since, seeded_through_ms: seededThroughMs,
      recorded: documents === null ? 'unavailable' : 'included', thinned, xrs_decimals: 9, quote_decimals: 6, samples};
  }

  async function answer(range) {
    const kept = remembered.get(range), age = kept ? now() - kept.at : NaN;
    if (age >= 0 && age < freshMs) return respond(200, kept.body, true);
    const toMs = now();
    try {
      // A clock that steps backwards cannot stretch the pause.
      const left = (pausedUntil.get(range) ?? 0) - now();
      if (left > 0 && left <= pauseMs) throw new Error('The store is paused');
      if (!pending.has(range)) pending.set(range, deadline(() => recorded(startOf(range, toMs), toMs), storeTimeoutMs)
        .finally(() => pending.delete(range)));
      const documents = await pending.get(range);
      // Stored samples never reach past the recorder's own run, so the answer is built at the time asked.
      const body = build(range, toMs, documents);
      remembered.set(range, {at: toMs, body});
      return respond(200, body, true);
    } catch {
      if ((pausedUntil.get(range) ?? 0) <= now()) pausedUntil.set(range, now() + pauseMs);
      store = null;
      return respond(200, build(range, toMs, null), false);
    }
  }

  return async request => {
    let range;
    try { range = check(request); }
    catch (error) {
      const status = error instanceof RequestError ? error.status : 400;
      return respond(status, {error: {code: status === 405 ? 'method_not_allowed' : 'invalid_request'}}, false);
    }
    try { return await answer(range); }
    catch { return respond(503, {error: {code: 'price_history_unavailable'}}, false); }
  };
}

export default createMarketHistoryFunction();

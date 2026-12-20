// Same-origin source of currency exchange rates. The browser may only call its own
// origin, so this function asks ONE fixed public source for reference rates and
// returns a small checked document. Only the method and path of a request are
// read; nothing a caller sends can choose the source or is ever passed on to it.
import {BASE_CURRENCY, RATE_CODES} from '../../src/currencies.mjs';
import {decimalString, validateRates} from '../../src/rates.mjs';

const UPSTREAM = 'https://api.frankfurter.dev/v2/rates?base=' + BASE_CURRENCY, SOURCE = 'frankfurter.dev';
const PATHS = ['/api/rates', '/.netlify/functions/rates'];
const MAX_BYTES = 524_288, MAX_ROWS = 400, DAY_MS = 86_400_000, MAX_LAG_DAYS = 14, MAX_AGE_DAYS = 7;
// After a failed refresh the source is left alone for a while, longer if it asked.
const PAUSE_MS = 60_000, MAX_PAUSE_MS = 300_000;
class RequestError extends Error { constructor(status) { super('Unsupported rates request'); this.status = status; } }
const day = ms => new Date(ms).toISOString().slice(0, 10);

function check(request) {
  if (request?.method !== 'GET') throw new RequestError(405);
  // There is nothing for a caller to choose: any query, fragment or extra path is refused.
  if (typeof request.url !== 'string' || request.url.length > 2048 || /[?#\\]/.test(request.url)) throw new RequestError(400);
  let pathname;
  try { pathname = new URL(request.url, 'https://explorer.invalid').pathname; } catch { throw new RequestError(400); }
  if (!PATHS.includes(pathname)) throw new RequestError(400);
}
function respond(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff', 'cache-control': status === 200 && !body.stale ? 'public, max-age=900' : 'no-store', ...extra}});
}
async function readJSON(result, signal) {
  if (!result.body || Number(result.headers.get('content-length') || 0) > MAX_BYTES) throw new Error('Invalid rates response size');
  const reader = result.body.getReader(), chunks = []; let size = 0, empty = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, {once: true});
  try {
    if (signal.aborted) throw new Error('Rates request timed out');
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      // Only bytes count. A body that keeps sending empty pieces would never reach the size
      // bound and can keep the deadline from running, so only a few of them are let through.
      if (!ArrayBuffer.isView(value) || (!value.byteLength && ++empty > 8)) throw new Error('Unexpected rates response');
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error('Rates response too large');
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  } catch (error) { cancel(); throw error; }
  finally { signal.removeEventListener('abort', cancel); }
}
async function deadline(operation, ms, abort) {
  let timer;
  try { return await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => { abort(); reject(new Error('Rates request timed out')); }, ms); })]); }
  finally { clearTimeout(timer); }
}
// A row is kept only if the browser's own check would accept it as a one-rate document,
// so this function can never serve a date or rate the page would then refuse.
function usable(code, row, observed) {
  try { return validateRates({base: BASE_CURRENCY, as_of: row.date, rates: {[code]: decimalString(row.rate)}, observed_at_ms: observed, stale: false}, [code]).rates[code]; }
  catch { return null; }
}
function normalize(rows, codes, observed, latestDay = day(observed)) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw new Error('Unexpected rates response');
  const newest = new Map();
  for (const row of rows) {
    // A row quoted against another base would make every figure wrong: refuse the whole answer.
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.base !== BASE_CURRENCY) throw new Error('Unexpected rates response');
    if (typeof row.quote !== 'string' || !codes.includes(row.quote)) continue;
    const rate = usable(row.quote, row, observed);
    if (rate === null || row.date > latestDay) continue; // Unusable, or dated in the future.
    const seen = newest.get(row.quote);
    if (!seen || row.date > seen.date) newest.set(row.quote, {date: row.date, rate});
  }
  if (!newest.size) throw new Error('No usable rates');
  // Sources publish on different days (weekends, holidays), so dates differ a little.
  // The document carries one date, the latest; a rate far older than it is left out
  // rather than shown as if it were that recent.
  const asOf = [...newest.values()].reduce((latest, entry) => entry.date > latest ? entry.date : latest, '');
  const earliest = day(Date.parse(asOf) - MAX_LAG_DAYS * DAY_MS), rates = {};
  for (const code of codes) { const entry = newest.get(code); if (entry && entry.date >= earliest) rates[code] = entry.rate; }
  // Weekends and holidays leave a few days between publications; a table older than
  // a week means the source has stopped, so it is not presented as current.
  const document = {base: BASE_CURRENCY, as_of: asOf, rates, observed_at_ms: observed, source: SOURCE,
    stale: asOf < day(observed - MAX_AGE_DAYS * DAY_MS)};
  validateRates(document, codes);
  return Object.freeze(document);
}

// Fixed public source only. Requests cannot select an upstream, a currency list or a date.
export function createRatesFunction({fetchImpl = fetch, clock = Date.now, timeoutMs = 4000, codes = RATE_CODES, freshMs = 30 * 60_000,
  maxStaleMs = 48 * 3_600_000} = {}) {
  const wanted = Array.isArray(codes) ? [...new Set(codes)].filter(code => code !== BASE_CURRENCY) : [];
  if (!wanted.length || wanted.length > 100 || wanted.some(code => typeof code !== 'string' || !/^[A-Z0-9]{2,10}$/.test(code))) throw new TypeError('Invalid currency codes');
  if ([timeoutMs, freshMs, maxStaleMs].some(ms => !Number.isFinite(ms) || ms < 0)) throw new TypeError('Invalid rates timing');
  const listed = UPSTREAM + '&quotes=' + wanted.join(',');
  // Kept for the life of this function instance: the last good document, and one shared refresh.
  let remembered = null, pending = null, filtered = true, pausedUntil = 0;

  async function upstream(url, signal) {
    const result = await fetchImpl(url, {method: 'GET', headers: {accept: 'application/json'}, credentials: 'omit', redirect: 'error', cache: 'no-store', signal});
    const type = (result.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (result.status !== 200 || type !== 'application/json') {
      if (result.body) void result.body.cancel().catch(() => {});
      const asked = result.headers.get('retry-after') || '';
      throw Object.assign(new Error('Rates source unavailable'), {status: result.status,
        retryAfterMs: /^\d{1,6}$/.test(asked) ? Number(asked) * 1000 : 0});
    }
    return readJSON(result, signal);
  }
  async function refresh() {
    const controller = new AbortController();
    return deadline(async () => {
      let rows;
      try { rows = await upstream(filtered ? listed : UPSTREAM, controller.signal); }
      catch (error) {
        // The source refuses the whole request (422) if it stops listing even one of our
        // currencies. Ask for its full list instead and keep the ones we know, rather
        // than losing every rate. Still the same fixed source, within the same deadline.
        if (!filtered || error?.status !== 422) throw error;
        filtered = false;
        rows = await upstream(UPSTREAM, controller.signal);
      }
      // A publishing time zone can put tomorrow's rate in the latest feed.
      // The DEX and Launchpad reject the entire table if its date is ahead of
      // the observation. Ask the same source for today's UTC table once,
      // within this deadline. Never relabel a future rate as today's.
      const observed = clock(), today = day(observed);
      const latest = normalize(rows, wanted, observed, day(observed + 2 * DAY_MS));
      if (latest.as_of <= today) return latest;
      const dated = await upstream(UPSTREAM + '&date=' + today, controller.signal);
      return normalize(dated, wanted, observed);
    }, timeoutMs, () => controller.abort());
  }

  return async request => {
    try { check(request); }
    catch (error) {
      const status = error instanceof RequestError ? error.status : 400;
      return respond(status, {error: {code: status === 405 ? 'method_not_allowed' : 'invalid_request'}}, status === 405 ? {allow: 'GET'} : {});
    }
    try {
      const age = remembered ? clock() - remembered.observed_at_ms : NaN;
      if (age >= 0 && age < freshMs) return respond(200, remembered);
      try {
        // A clock that steps backwards cannot stretch the pause.
        const left = pausedUntil - clock();
        if (left > 0 && left <= MAX_PAUSE_MS) throw new Error('Rates source paused');
        // Requests that arrive together wait for the same upstream answer.
        return respond(200, await (pending ||= refresh().then(document => remembered = document, error => {
          pausedUntil = clock() + Math.min(MAX_PAUSE_MS, Math.max(PAUSE_MS, error?.retryAfterMs || 0));
          throw error;
        }).finally(() => { pending = null; })));
      } catch {
        // Yesterday's reference rate, labelled as such, is more useful than none.
        if (remembered && clock() - remembered.observed_at_ms < maxStaleMs) return respond(200, {...remembered, stale: true});
      }
    } catch { /* answered below */ }
    let wait = 0;
    try { wait = Math.ceil((pausedUntil - clock()) / 1000); } catch { /* no clock: no hint */ }
    return respond(503, {error: {code: 'rates_unavailable'}}, wait > 0 && wait <= MAX_PAUSE_MS / 1000 ? {'retry-after': String(wait)} : {});
  };
}
export default createRatesFunction();

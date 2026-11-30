// Exchange rates for showing dollar values in the reader's own currency. The
// browser only ever asks its own origin (the rates function). The answer is checked field
// by field before use, and the last good answer is kept so a short outage does not
// blank converted values. A kept answer is always marked stale, never passed off
// as current.
import {BASE_CURRENCY, RATE_CODES} from './currencies.mjs';

const DAY_MS = 86_400_000, MAX_AGE_MS = 7 * DAY_MS, MAX_BYTES = 262_144, MAX_STORED_CHARS = 65_536;
const CODE = /^[A-Z0-9]{2,10}$/, DATE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d{1,4}))?$/, PLAIN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

/**
 * "1.6625e-05" or 0.000016625 -> "0.000016625". Only the decimal point is moved, so
 * the digits given are the digits returned: no rounding and no float arithmetic.
 * Anything that is not a finite decimal number is null.
 */
export function decimalString(value) {
  if (typeof value === 'number') { if (!Number.isFinite(value)) return null; value = String(value); }
  if (typeof value !== 'string' || value.length > 64) return null;
  const match = NUMBER.exec(value);
  if (!match) return null;
  const [, sign, whole, fraction = '', exponent = '0'] = match, shift = Number(exponent);
  if (Math.abs(shift) > 400) return null; // Bounds the length of the result.
  let digits = whole + fraction, point = whole.length + shift;
  if (point <= 0) { digits = '0'.repeat(1 - point) + digits; point = 1; }
  else if (point > digits.length) digits += '0'.repeat(point - digits.length);
  const integer = digits.slice(0, point).replace(/^0+(?=\d)/, ''), rest = digits.slice(point).replace(/0+$/, '');
  const text = integer + (rest ? '.' + rest : '');
  return (sign && text !== '0' ? '-' : '') + text;
}

// A usable rate is plain digits with no exponent, from 1e-12 to 1e9. The range is
// read off the digits themselves, so rounding can never let a value slip through.
function rateText(value) {
  if (typeof value !== 'string' || value.length > 40 || !PLAIN.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  if (whole === '0' ? !/[1-9]/.test(fraction.slice(0, 12))
    : whole.length > 10 || (whole.length === 10 && (whole !== '1000000000' || /[1-9]/.test(fraction)))) return null;
  return decimalString(value);
}

function isDate(value) {
  if (typeof value !== 'string' || !DATE.test(value) || value < '2000-01-01') return false;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/**
 * Checks the document served by /api/rates and returns
 * {base, asOf, rates: {CODE: 'decimal string'}, observedAtMs, stale}, or throws.
 * A currency that is not asked for, or whose rate is not a usable number, is left
 * out; the document is refused only when nothing usable remains.
 */
export function validateRates(body, codes = RATE_CODES) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Rates document is not an object');
  if (body.base !== BASE_CURRENCY) throw new Error('Rates are not quoted against the US dollar');
  if (!isDate(body.as_of)) throw new Error('Rates have no valid date');
  if (!Number.isSafeInteger(body.observed_at_ms) || body.observed_at_ms <= 0) throw new Error('Rates have no valid observation time');
  if (typeof body.stale !== 'boolean') throw new Error('Rates do not say whether they are current');
  if (!body.rates || typeof body.rates !== 'object' || Array.isArray(body.rates)) throw new Error('Rates are missing');
  const rates = {};
  // Only the codes asked for are read, so nothing else in the document can reach the page.
  for (const code of Array.isArray(codes) ? codes : []) {
    if (typeof code !== 'string' || !CODE.test(code) || code === BASE_CURRENCY || !Object.hasOwn(body.rates, code)) continue;
    const text = rateText(body.rates[code]);
    if (text !== null) rates[code] = text;
  }
  if (!Object.keys(rates).length) throw new Error('Rates document has no usable rate');
  return Object.freeze({base: BASE_CURRENCY, asOf: body.as_of, rates: Object.freeze(rates), observedAtMs: body.observed_at_ms, stale: body.stale});
}

/**
 * load() resolves to the current rates, to the last good rates marked stale when
 * the request fails, or to null when there is nothing recent enough. It never rejects.
 */
// The function is asked at its own address, which the host always serves, like the history
// archive's. A friendlier address that depends on a rewrite rule can be missing on a deployment.
export const RATES_PATH = '/.netlify/functions/rates';
export function createRatesClient({fetchImpl = globalThis.fetch, storage = null, now = Date.now, path = RATES_PATH, timeoutMs = 6000,
  storageKey = 'xeris:explorer:rates:v1', maxStaleMs = 7 * DAY_MS} = {}) {
  // Same-origin only: a plain absolute path with no host, query, fragment or dot segment.
  if (typeof path !== 'string' || path.length > 128 || !/^(?:\/[A-Za-z0-9._-]+)+$/.test(path) || /\/\.{1,2}(?:\/|$)/.test(path))
    throw new TypeError('Rates path must be a plain same-origin path');
  if (typeof storageKey !== 'string' || !storageKey || storageKey.length > 128) throw new TypeError('Invalid rates storage key');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(maxStaleMs) || maxStaleMs < 0) throw new TypeError('Invalid rates timing');
  let last = null, inflight = null;

  const forget = () => { try { storage?.removeItem?.(storageKey); } catch { /* storage is optional */ } };
  function stored() {
    try {
      const raw = storage?.getItem?.(storageKey);
      if (raw === null || raw === undefined) return null;
      if (typeof raw !== 'string' || raw.length > MAX_STORED_CHARS) throw new Error('Invalid stored rates');
      return validateRates(JSON.parse(raw));
    } catch { forget(); return null; } // Anything unreadable is removed, never repaired or trusted.
  }
  function remember(rates) {
    last = rates;
    // Only checked values are written back, in the same shape the server sends.
    try { storage?.setItem?.(storageKey, JSON.stringify({base: rates.base, as_of: rates.asOf, rates: rates.rates, observed_at_ms: rates.observedAtMs, stale: false})); }
    catch { /* storage is optional */ }
  }
  function kept() {
    const copies = [last, stored()].filter(Boolean), time = now();
    // Age is measured from the server's observation time. A reader's clock that runs
    // up to a day behind is tolerated; a time further in the future is not believed.
    // Each copy is judged by itself, so one that is not believed cannot hide a good one.
    const recent = copies.filter(copy => time - copy.observedAtMs < maxStaleMs && time - copy.observedAtMs > -DAY_MS);
    const newest = recent.sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
    return newest ? Object.freeze({...newest, stale: true}) : null;
  }
  async function read() {
    const controller = new AbortController();
    let timer, reader;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Rates request timed out')); }, timeoutMs); });
    deadline.catch(() => {});
    try {
      const response = await Promise.race([fetchImpl(path, {method: 'GET', headers: {accept: 'application/json'}, credentials: 'omit',
        redirect: 'error', cache: 'no-store', signal: controller.signal}), deadline]);
      const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (response.status !== 200 || response.redirected || type !== 'application/json' || !response.body ||
          Number(response.headers.get('content-length') || 0) > MAX_BYTES) {
        void response.body?.cancel().catch(() => {});
        throw new Error('Rates response refused');
      }
      reader = response.body.getReader();
      const chunks = []; let size = 0, empty = 0;
      while (true) {
        const {done, value} = await Promise.race([reader.read(), deadline]);
        if (done) break;
        // Only bytes count. A body that keeps sending empty pieces would never reach the size
        // bound and can keep the timeout from running, so only a few of them are let through.
        if (!ArrayBuffer.isView(value) || (!value.byteLength && ++empty > 8)) throw new Error('Rates response refused');
        size += value.byteLength;
        if (size > MAX_BYTES) throw new Error('Rates response too large');
        chunks.push(value);
      }
      const bytes = new Uint8Array(size); let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
      return validateRates(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)));
    } catch (error) { if (reader) void reader.cancel().catch(() => {}); throw error; }
    finally { clearTimeout(timer); }
  }

  return Object.freeze({
    load() {
      // Callers that ask at the same moment share one request.
      // A table dated more than a week ago means its source stopped publishing: never shown as current.
      return inflight ||= read().then(rates => { remember(rates);
        return !rates.stale && Date.parse(rates.asOf + 'T00:00:00Z') < now() - MAX_AGE_MS - DAY_MS ? Object.freeze({...rates, stale: true}) : rates; })
        .catch(() => { try { return kept(); } catch { return null; } })
        .finally(() => { inflight = null; });
    },
  });
}

// Synthetic data only: no network, and no timer longer than a few milliseconds.
// Covers the same-origin rates function (one fixed source, checked and remembered)
// and the browser client that reads it (checked again, with a stale fallback).
import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {RATE_CODES} from '../src/currencies.mjs';
import {decimalString, validateRates, createRatesClient} from '../src/rates.mjs';
import defaultHandler, {createRatesFunction} from '../netlify/functions/rates.mjs';

const ORIGIN = 'https://explorer.example', NOON = Date.UTC(2026, 10, 30, 12, 0, 0), MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const FULL = 'https://api.frankfurter.dev/v2/rates?base=USD', LISTED = FULL + '&quotes=' + RATE_CODES.join(',');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return {promise, resolve, reject}; };
const row = (quote, rate, date = '2026-11-30', base = 'USD') => ({date, base, quote, rate});
const ROWS = [row('EUR', 0.91183), row('GBP', 0.76154), row('JPY', 159.46), row('IDR', 18344, '2026-11-29'), row('BTC', 0.000016625, '2026-11-28')];
const RATES = {EUR: '0.91183', GBP: '0.76154', JPY: '159.46', IDR: '18344', BTC: '0.000016625'};
const DOCUMENT = {base: 'USD', as_of: '2026-11-30', rates: RATES, observed_at_ms: NOON, source: 'frankfurter.dev', stale: false};
const NORMAL = {base: 'USD', asOf: '2026-11-30', rates: RATES, observedAtMs: NOON, stale: false};
const reply = (body, {status = 200, type = 'application/json; charset=utf-8', headers = {}} = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {status, headers: {'content-type': type, ...headers}});
// Real JSON behind leading JSON whitespace, exactly `total` bytes, sent in 64 KiB pieces: valid, only large.
function sized(total, body, state = {}) {
  const json = new TextEncoder().encode(JSON.stringify(body)), bytes = new Uint8Array(total).fill(32); let at = 0;
  bytes.set(json, total - json.length);
  return new Response(new ReadableStream({pull(controller) { if (at >= total) controller.close(); else controller.enqueue(bytes.slice(at, at += 65_536)); },
    cancel() { state.cancelled = true; }}), {headers: {'content-type': 'application/json'}});
}
// Headers arrive, the body never does.
const endless = state => new Response(new ReadableStream({pull() { return new Promise(() => {}); }, cancel() { state.cancelled = true; }}), {headers: {'content-type': 'application/json'}});
const hang = (state = {}) => (url, init) => new Promise((_, reject) => { state.signal = init.signal; init.signal.addEventListener('abort', () => reject(new Error('aborted'))); });
function source(answer = () => reply(ROWS)) {
  const calls = [];
  return {calls, fetchImpl: async (url, init) => { calls.push({url, init}); return answer(url, init, calls.length); }};
}
const get = (handler, path = '/api/rates', init = {}) => handler(new Request(ORIGIN + path, init));
async function served(response, status = 200) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const body = await response.json();
  // Only a current answer may be kept by a shared cache; a stale one or an error never.
  assert.equal(response.headers.get('cache-control'), status === 200 && !body.stale ? 'public, max-age=900' : 'no-store');
  return body;
}
const unavailable = async response => assert.deepEqual(await served(response, 503), {error: {code: 'rates_unavailable'}});
const refused = async answer => unavailable(await get(createRatesFunction({fetchImpl: source(answer).fetchImpl, clock: () => NOON})));
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {values, getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, String(value)); }, removeItem: key => { values.delete(key); }};
}
const KEY = 'xeris:explorer:rates:v1';
const page = (document = DOCUMENT) => async () => reply(document);
const offline = async () => { throw new TypeError('Failed to fetch'); };

test('a number is written out in full by moving its decimal point, never by rounding', () => {
  for (const [value, text] of [[1.6625e-05, '0.000016625'], ['1.6625e-05', '0.000016625'], [1.2e-8, '0.000000012'], ['5.9611E-4', '0.00059611'],
    [159.46, '159.46'], [18344, '18344'], ['18344.00', '18344'], ['0.50', '0.5'], ['2.5856e4', '25856'], ['1.4e+3', '1400'], ['1.5e1', '15'],
    [1e21, '1000000000000000000000'], [0, '0'], [-0, '0'], ['0e5', '0'], ['-0.0', '0'], ['-2.50e1', '-25'], [-0.75, '-0.75'],
    ['0.000000000000000000000000000001', '0.000000000000000000000000000001'], ['123456789012345678901234567890.5', '123456789012345678901234567890.5']])
    assert.equal(decimalString(value), text, String(value));
  for (const bad of [NaN, Infinity, -Infinity, '', ' ', 'abc', '1,5', ' 1', '1 ', '1e', 'e5', '0x10', '01', '.5', '5.', '+1', '--1', '1e99999', '1e401', '1.2.3',
    '9'.repeat(65), null, undefined, true, {}, [], [1], 1n, () => 1]) assert.equal(decimalString(bad), null, String(bad));
});

test('the function asks one fixed source for exactly the listed currencies and passes nothing on from the caller', async () => {
  const upstream = source(), handler = createRatesFunction({fetchImpl: upstream.fetchImpl, clock: () => NOON});
  const response = await get(handler, '/api/rates', {headers: {cookie: 'session=secret', authorization: 'Bearer secret', 'x-forwarded-for': '203.0.113.9', accept: 'text/html'}});
  assert.deepEqual(await served(response), DOCUMENT);
  assert.equal(upstream.calls.length, 1);
  const [{url, init}] = upstream.calls;
  assert.equal(url, LISTED);
  assert.deepEqual({...init, signal: null}, {method: 'GET', headers: {accept: 'application/json'}, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: null});
  assert.ok(init.signal instanceof AbortSignal); assert.equal(init.signal.aborted, false);
  assert.doesNotMatch(url + JSON.stringify(init), /secret|203\.0\.113|explorer\.example/);
  // The direct function route gives the same answer; neither route accepts anything else.
  assert.deepEqual(await served(await get(createRatesFunction({fetchImpl: source().fetchImpl, clock: () => NOON}), '/.netlify/functions/rates')), DOCUMENT);
});

test('rates written with exponents and rows from different days become plain decimals under the latest date', async () => {
  const text = '[{"date":"2026-11-28","base":"USD","quote":"BTC","rate":1.6625e-05},{"date":"2026-11-27","base":"USD","quote":"ETH","rate":5.9611E-4},' +
    '{"date":"2026-11-28","base":"USD","quote":"SOL","rate":1.2e-8},{"date":"2026-11-30","base":"USD","quote":"EUR","rate":0.91183},' +
    '{"date":"2026-11-29","base":"USD","quote":"VND","rate":2.5856e4},{"date":"2026-11-29","base":"USD","quote":"KRW","rate":1.4e+3}]';
  const body = await served(await get(createRatesFunction({fetchImpl: source(() => reply(text)).fetchImpl, clock: () => NOON})));
  assert.deepEqual(body, {...DOCUMENT, rates: {EUR: '0.91183', KRW: '1400', VND: '25856', BTC: '0.000016625', ETH: '0.00059611', SOL: '0.000000012'}});
  assert.ok(Object.values(body.rates).every(rate => /^\d+(\.\d+)?$/.test(rate)));
  // Every listed currency fits in one answer, in the fixed list order.
  const every = RATE_CODES.map((code, i) => row(code, Number((0.5 + i * 1.25).toFixed(2)), i % 3 ? '2026-11-29' : '2026-11-30'));
  const all = await served(await get(createRatesFunction({fetchImpl: source(() => reply(every.reverse())).fetchImpl, clock: () => NOON})));
  assert.deepEqual(Object.keys(all.rates), [...RATE_CODES]); assert.equal(all.as_of, '2026-11-30'); assert.equal(all.rates.GBP, '1.75');
});

test('an unknown currency or an unusable rate is left out without losing the rest', async () => {
  const rows = [row('EUR', 0.91183), row('XXX', 1.5, '2026-12-01'), row('USD', 1, '2026-12-02'), row('GBP', 0), row('JPY', -3, '2026-12-01'), row('CAD', 'abc'), row('AUD', null),
    row('CHF', 1e10), row('CNY', 1e-13), row('INR', 83.1, '2026-02-30'), row('BRL', 5.4, '2031-01-01'), row('MXN', 18.2, '2026-10-01'),
    row('KRW', '1300.50'), row('SGD', 1.31, '2026-11-27'), row('SGD', 1.34, '2026-11-29'), row('SGD', 1.32, '2026-11-28'), row('HKD', true), row('NZD', [1.7]),
    row('SEK', 10.9, 20261130), row('NOK', 11.1, 'yesterday'), {date: '2026-11-30', base: 'USD', rate: 4.2}, {date: '2026-11-30', base: 'USD', quote: 7, rate: 4.2},
    row('__proto__', 2), row('constructor', 2), row('AED', 1000000000), row('SAR', 0.000000000001), row('PLN', 1000000000.5)];
  const body = await served(await get(createRatesFunction({fetchImpl: source(() => reply(rows)).fetchImpl, clock: () => NOON})));
  // The date comes from the rows that were kept: later-dated rows that were left out (XXX, USD, JPY) do not set it.
  assert.deepEqual(body, {...DOCUMENT, rates: {EUR: '0.91183', KRW: '1300.5', SGD: '1.34', AED: '1000000000', SAR: '0.000000000001'}});
  // A rate two weeks older than the newest one is still shown; an older one is not passed off as recent.
  const lagging = [row('EUR', 0.9), row('GBP', 0.7, '2026-11-16'), row('JPY', 150, '2026-11-15')];
  assert.deepEqual((await served(await get(createRatesFunction({fetchImpl: source(() => reply(lagging)).fetchImpl, clock: () => NOON})))).rates, {EUR: '0.9', GBP: '0.7'});
});

test('a time zone rollover requests the UTC date once so all sites can use the table', async () => {
  for (const ahead of ['2026-12-01', '2026-12-02']) {
    const mock = source((url, init, call) => call === 1
      ? reply([row('EUR', 9, ahead),row('GBP', 0.8)])
      : reply([...ROWS, row('EUR', 8, ahead)]));
    const handler = createRatesFunction({fetchImpl: mock.fetchImpl, clock: () => NOON});
    assert.deepEqual(await served(await get(handler)), DOCUMENT);
    assert.deepEqual(await served(await get(handler)), DOCUMENT);
    assert.deepEqual(mock.calls.map(c => c.url), [LISTED, FULL + '&date=2026-11-30']);
    assert.equal(mock.calls[0].init.signal, mock.calls[1].init.signal);
    assert.equal(mock.calls[1].init.credentials, 'omit');
  }
});

test('a dated fallback still refuses future-only, mismatched-base or failed responses', async () => {
  const ahead = [row('EUR', 0.9, '2026-12-02'), row('GBP', 0.7, '2026-12-03')];
  for (const answer of [() => reply(ahead), () => reply([row('EUR', 0.91, '2026-11-30', 'JPY')]),
    () => reply('unavailable',{status:503})]) {
    const mock = source((url, init, call) => call === 1 ? reply(ahead) : answer());
    await unavailable(await get(createRatesFunction({fetchImpl:mock.fetchImpl, clock:()=>NOON})));
    assert.equal(mock.calls.length, 2);
  }
});

test('a wrong base, a body that is not a list, too many rows or no usable rate refuses the whole answer', async () => {
  await refused(() => reply([...ROWS, row('CAD', 1.4, '2026-11-30', 'EUR')]));
  await refused(() => reply([row('EUR', 0.9, '2026-11-30', 'usd')]));
  await refused(() => reply([{date: '2026-11-30', quote: 'EUR', rate: 0.9}]));
  await refused(() => reply({base: 'USD', rates: {EUR: 0.9}}));
  await refused(() => reply({0: ROWS[0], length: 1}));
  await refused(() => reply('"EUR"')); await refused(() => reply('null')); await refused(() => reply('0.9'));
  await refused(() => reply([]));
  await refused(() => reply([row('XXX', 1.5), row('USD', 1)]));
  await refused(() => reply([row('EUR', 0), row('GBP', 'free')]));
  await refused(() => reply([ROWS[0], null])); await refused(() => reply([ROWS[0], 'EUR'])); await refused(() => reply([ROWS[0], [ROWS[1]]]));
  await refused(() => reply(Array.from({length: 401}, () => ROWS[0])));
  await refused(() => reply('not json')); await refused(() => reply('[{"date":"2026-11-30","base":"USD","quote":"EUR","rate":0.9}')); await refused(() => reply(''));
  await refused(() => new Response(new Uint8Array([0x5b, 0x22, 0xff, 0xfe, 0x22, 0x5d]), {headers: {'content-type': 'application/json'}}));
  // Exactly at the row bound is still read.
  const most = Array.from({length: 400}, (_, i) => i ? row('XXX', 1) : ROWS[0]);
  assert.deepEqual((await served(await get(createRatesFunction({fetchImpl: source(() => reply(most)).fetchImpl, clock: () => NOON})))).rates, {EUR: '0.91183'});
  // A clock that is not a time cannot stamp an answer.
  for (const clock of [() => NaN, () => 1.5, () => -5, () => '1795996800000', () => { throw new Error('no clock'); }]) await unavailable(await get(createRatesFunction({fetchImpl: source().fetchImpl, clock})));
});

test('a non-JSON type, a failed status, an oversized body, a redirect or a slow source is refused', async () => {
  for (const type of ['text/html', 'text/plain; charset=utf-8', 'application/jsonp', 'application/json-seq', '']) await refused(() => reply(ROWS, {type}));
  await refused(() => new Response(JSON.stringify(ROWS)));
  for (const status of [201, 202, 206, 400, 404, 429, 500, 503]) await refused(() => reply(ROWS, {status}));
  // Size: a declared length over 512 KiB is refused unread; an undeclared one is cut off at the bound and cancelled.
  const accepted = answer => get(createRatesFunction({fetchImpl: source(answer).fetchImpl, clock: () => NOON})).then(served);
  await refused(() => reply(ROWS, {headers: {'content-length': '524289'}}));
  assert.deepEqual(await accepted(() => reply(ROWS, {headers: {'content-length': '524288'}})), DOCUMENT);
  await refused(() => sized(524_289, ROWS));
  assert.deepEqual(await accepted(() => sized(524_288, ROWS)), DOCUMENT);
  const large = {}; await refused(() => sized(900_000, ROWS, large)); assert.equal(large.cancelled, true);
  assert.deepEqual(await accepted(() => reply(ROWS, {type: 'Application/JSON'})), DOCUMENT);
  // Redirects are never followed: fetch is told to fail on one, and a relayed redirect status is not an answer.
  let asked = null;
  await unavailable(await get(createRatesFunction({clock: () => NOON, fetchImpl: async (url, init) => { asked = init.redirect; throw new TypeError('redirect mode is set to error'); }})));
  assert.equal(asked, 'error');
  for (const status of [301, 302, 307, 308]) await refused(() => reply(ROWS, {status, headers: {location: 'https://elsewhere.example/rates'}}));
  // Slow: the request is abandoned and aborted at the deadline, whether the headers or the body stall.
  const stalled = {};
  await unavailable(await get(createRatesFunction({fetchImpl: hang(stalled), clock: () => NOON, timeoutMs: 5})));
  assert.equal(stalled.signal.aborted, true);
  const body = {};
  await unavailable(await get(createRatesFunction({fetchImpl: async () => endless(body), clock: () => NOON, timeoutMs: 5})));
  assert.equal(body.cancelled, true);
  await unavailable(await get(createRatesFunction({fetchImpl: () => { throw new Error('no network'); }, clock: () => NOON})));
  await unavailable(await get(createRatesFunction({fetchImpl: async () => undefined, clock: () => NOON})));
});

test('anything but a plain GET of the rates path is refused before the source is asked', async () => {
  // Counted, not failed from inside: the function answers a source that throws with a plain "unavailable", so an
  // assert.fail in the source would be swallowed and the refusals below would still read as 405 or 400.
  let asked = 0;
  const never = async () => { asked++; throw new Error('the rate source must not be asked'); };
  const handler = createRatesFunction({fetchImpl: never, clock: () => NOON});
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    const response = await get(handler, '/api/rates', {method});
    assert.equal(response.headers.get('allow'), 'GET');
    if (method === 'HEAD') { assert.equal(response.status, 405); assert.equal(response.headers.get('cache-control'), 'no-store'); }
    else assert.deepEqual(await served(response, 405), {error: {code: 'method_not_allowed'}});
  }
  assert.equal((await get(handler, '/api/rates?base=EUR', {method: 'POST', body: '{"base":"EUR"}'})).status, 405);
  for (const path of ['/api/rates?base=EUR', '/api/rates?quotes=XAU', '/api/rates?', '/api/rates?url=https://elsewhere.example', '/api/rates#latest', '/api/rates/',
    '/api/rates/EUR', '/api/rates/2020-01-01', '/api/rates/../history/coverage', '/api/rates%2f', '/api/%72ates', '/api/rate', '/api/ratesx', '/api/history/coverage',
    '/', '/.netlify/functions/rates/', '/.netlify/functions/rates/EUR', '/.netlify/functions/rates?x=1', '/.netlify/functions/history', '//api/rates', '/API/RATES']) {
    const response = await get(handler, path);
    assert.deepEqual(await served(response, 400), {error: {code: 'invalid_request'}}, path);
    assert.equal(response.headers.get('allow'), null);
  }
  // Not a real Request: still an answer, never a throw.
  for (const [bad, status] of [[{method: 'GET', url: 5}, 400], [{method: 'GET', url: 'https://explorer.example/api/rates\\x'}, 400], [{method: 'GET', url: 'x'.repeat(3000)}, 400],
    [{method: 'GET'}, 400], [{}, 405], [null, 405], [undefined, 405]]) assert.equal((await handler(bad)).status, status);
  assert.equal(asked, 0, 'the rate source must not be asked');
  // The deployed handler is the same function with the real source; a refused request never reaches it.
  assert.equal(typeof defaultHandler, 'function');
  assert.deepEqual(await served(await get(defaultHandler, '/api/rates', {method: 'POST'}), 405), {error: {code: 'method_not_allowed'}});
  assert.deepEqual(await served(await get(defaultHandler, '/api/rates?quotes=EUR'), 400), {error: {code: 'invalid_request'}});
});

test('a good answer is kept for half an hour, so repeat requests do not ask the source again', async () => {
  let clock = NOON;
  const upstream = source((url, init, n) => reply([row('EUR', n === 1 ? 0.91183 : 0.92)])), handler = createRatesFunction({fetchImpl: upstream.fetchImpl, clock: () => clock});
  const first = await served(await get(handler));
  assert.deepEqual(first, {...DOCUMENT, rates: {EUR: '0.91183'}});
  for (const later of [1, MINUTE, 29 * MINUTE, 30 * MINUTE - 1]) { clock = NOON + later; assert.deepEqual(await served(await get(handler)), first); }
  assert.equal(upstream.calls.length, 1);
  clock = NOON + 30 * MINUTE;
  assert.deepEqual(await served(await get(handler)), {...DOCUMENT, rates: {EUR: '0.92'}, observed_at_ms: NOON + 30 * MINUTE});
  assert.equal(upstream.calls.length, 2);
  clock += 5 * MINUTE; await get(handler, '/.netlify/functions/rates'); assert.equal(upstream.calls.length, 2);
  // A clock that steps backwards does not make an answer look fresh.
  clock = NOON; assert.equal((await served(await get(handler))).observed_at_ms, NOON); assert.equal(upstream.calls.length, 3);
  // Separate instances keep separate memory, and the window can be turned off.
  const eager = source(), always = createRatesFunction({fetchImpl: eager.fetchImpl, clock: () => NOON, freshMs: 0});
  await get(always); await get(always); assert.equal(eager.calls.length, 2);
});

test('when the source fails the last good answer is served, marked stale, for at most 48 hours', async () => {
  let clock = NOON, online = true;
  const upstream = source(() => online ? reply(ROWS) : reply({status: 500, message: 'down'}, {status: 500}));
  const handler = createRatesFunction({fetchImpl: upstream.fetchImpl, clock: () => clock});
  assert.deepEqual(await served(await get(handler)), DOCUMENT);
  online = false;
  // Still inside the fresh window: served as current without asking.
  clock = NOON + 10 * MINUTE; assert.deepEqual(await served(await get(handler)), DOCUMENT); assert.equal(upstream.calls.length, 1);
  // Past it: the source is asked, fails, and the kept answer is labelled stale with its original time.
  for (const [later, calls] of [[31 * MINUTE, 2], [20 * HOUR, 3], [48 * HOUR - 1, 4]]) {
    clock = NOON + later;
    assert.deepEqual(await served(await get(handler)), {...DOCUMENT, stale: true});
    assert.equal(upstream.calls.length, calls);
  }
  // The source failed a moment ago, so it is not asked again yet.
  clock = NOON + 48 * HOUR; await unavailable(await get(handler)); assert.equal(upstream.calls.length, 4);
  clock = NOON + 30 * DAY; await unavailable(await get(handler)); assert.equal(upstream.calls.length, 5);
  // A stale answer is never remembered as fresh, and recovery replaces it once the pause has passed.
  // The source's rows are still dated a month back, so the new answer says it is not current.
  online = true; clock += MINUTE;
  assert.deepEqual(await served(await get(handler)), {...DOCUMENT, observed_at_ms: clock, stale: true});
  clock = NOON + 2 * HOUR; assert.deepEqual(await served(await get(handler)), {...DOCUMENT, observed_at_ms: clock});
  // A malformed answer is a failure like any other: the kept one is not replaced by it.
  const flaky = source((url, init, n) => n === 1 ? reply(ROWS) : reply([row('EUR', 0.5, '2026-11-30', 'GBP')]));
  let at = NOON; const guarded = createRatesFunction({fetchImpl: flaky.fetchImpl, clock: () => at});
  await get(guarded); at = NOON + HOUR;
  assert.deepEqual(await served(await get(guarded)), {...DOCUMENT, stale: true});
  // With nothing kept there is nothing to serve.
  await unavailable(await get(createRatesFunction({fetchImpl: offline, clock: () => NOON})));
  const brief = createRatesFunction({fetchImpl: source((url, init, n) => n === 1 ? reply(ROWS) : reply('', {status: 503})).fetchImpl, clock: () => at, maxStaleMs: HOUR});
  at = NOON; await get(brief); at = NOON + HOUR - 1; assert.equal((await served(await get(brief))).stale, true); at = NOON + HOUR; await unavailable(await get(brief));
});

test('requests that arrive together share one upstream call', async () => {
  const gate = deferred(), upstream = source(() => gate.promise), handler = createRatesFunction({fetchImpl: upstream.fetchImpl, clock: () => NOON});
  const waiting = Array.from({length: 8}, (_, i) => get(handler, i % 2 ? '/api/rates' : '/.netlify/functions/rates'));
  await tick(); assert.equal(upstream.calls.length, 1);
  gate.resolve(reply(ROWS));
  for (const response of await Promise.all(waiting)) assert.deepEqual(await served(response), DOCUMENT);
  assert.equal(upstream.calls.length, 1);
  // A shared failure answers everyone once, and the first request after the pause starts a new call.
  let clock = NOON;
  const broken = deferred(), failing = source((url, init, n) => n === 1 ? broken.promise : reply(ROWS)), second = createRatesFunction({fetchImpl: failing.fetchImpl, clock: () => clock});
  const blocked = Array.from({length: 5}, () => get(second));
  await tick(); broken.reject(new Error('connection reset'));
  for (const response of await Promise.all(blocked)) await unavailable(response);
  assert.equal(failing.calls.length, 1);
  clock = NOON + MINUTE;
  assert.deepEqual(await served(await get(second)), {...DOCUMENT, observed_at_ms: clock}); assert.equal(failing.calls.length, 2);
});

test('if the source stops listing one currency, the others are still served from its full list', async () => {
  let clock = NOON;
  const everything = [...ROWS, row('USD', 1), row('IRR', 1953695), row('XAU', 0.00024)];
  const upstream = source(url => url.includes('quotes=') ? reply({status: 422, message: 'invalid currency: SOL'}, {status: 422}) : reply(everything));
  const handler = createRatesFunction({fetchImpl: upstream.fetchImpl, clock: () => clock});
  assert.deepEqual(await served(await get(handler)), DOCUMENT);
  assert.deepEqual(upstream.calls.map(call => call.url), [LISTED, FULL]);
  assert.deepEqual({...upstream.calls[1].init, signal: null}, {method: 'GET', headers: {accept: 'application/json'}, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: null});
  // The refusal is remembered, so later refreshes do not pay for it again.
  clock = NOON + HOUR; assert.deepEqual(await served(await get(handler)), {...DOCUMENT, observed_at_ms: clock});
  assert.deepEqual(upstream.calls.map(call => call.url), [LISTED, FULL, FULL]);
  // Any other failure is not retried, and a full list that also fails is still a failure.
  const down = source(() => reply('', {status: 500}));
  await unavailable(await get(createRatesFunction({fetchImpl: down.fetchImpl, clock: () => NOON}))); assert.equal(down.calls.length, 1);
  const gone = source(() => reply({status: 422, message: 'invalid currency'}, {status: 422}));
  await unavailable(await get(createRatesFunction({fetchImpl: gone.fetchImpl, clock: () => NOON}))); assert.deepEqual(gone.calls.map(call => call.url), [LISTED, FULL]);
});

test('the function can only be made for a sane list of currencies and timings', () => {
  for (const codes of [[], ['USD'], null, 'EUR', ['eur'], ['EUR', 'G,BP'], ['EUR&base=GBP'], ['EUR', 7], Array.from({length: 101}, (_, i) => 'C' + i)]) assert.throws(() => createRatesFunction({codes}), TypeError);
  for (const bad of [{timeoutMs: NaN}, {freshMs: -1}, {maxStaleMs: Infinity}, {timeoutMs: '4000'}]) assert.throws(() => createRatesFunction(bad), TypeError);
  const upstream = source(() => reply([row('EUR', 0.9), row('GBP', 0.7), row('JPY', 150)]));
  return get(createRatesFunction({fetchImpl: upstream.fetchImpl, clock: () => NOON, codes: ['GBP', 'USD', 'EUR', 'GBP']})).then(async response => {
    assert.deepEqual((await served(response)).rates, {GBP: '0.7', EUR: '0.9'}); assert.equal(upstream.calls[0].url, FULL + '&quotes=GBP,EUR');
  });
});

test('the served document is checked field by field and only known, usable rates come back', () => {
  assert.deepEqual(validateRates(DOCUMENT), NORMAL);
  assert.deepEqual(validateRates({...DOCUMENT, stale: true}), {...NORMAL, stale: true});
  const result = validateRates(DOCUMENT); assert.ok(Object.isFrozen(result) && Object.isFrozen(result.rates));
  // Extra fields and currencies this build does not list are ignored, not trusted.
  const extra = JSON.parse('{"base":"USD","as_of":"2026-11-30","observed_at_ms":' + NOON + ',"stale":false,"source":"anyone","note":"<b>hi</b>",' +
    '"rates":{"EUR":"0.91183","XAU":"0.00024","USD":"1","__proto__":"5","constructor":"6","eur":"0.5"}}');
  assert.deepEqual(validateRates(extra), {...NORMAL, rates: {EUR: '0.91183'}});
  // The dollar is the base, so it is never a rate, even if a caller lists it.
  assert.deepEqual(validateRates({...DOCUMENT, rates: {...RATES, XAU: '0.00024', USD: '1'}}, ['XAU', 'GBP', 'USD', 5, 'gbp']), {...NORMAL, rates: {XAU: '0.00024', GBP: '0.76154'}});
  assert.throws(() => validateRates({...DOCUMENT, rates: {USD: '1'}}, ['USD']));
  // One unusable rate costs only that currency. Exponents, signs, numbers and out-of-range values are all unusable.
  const unusable = ['9.1e-1', '1E3', 0.9, 1, '', '0', '0.0', '0.000', '-1', '+1', '01', '1.', '.5', ' 1', '1 ', '1,5', '1_000', '0x1', 'NaN', 'Infinity',
    '0.0000000000009', '0.00000000000099999999999999999999', '1000000000.000001', '1000000001', '10000000000', '1' + '0'.repeat(40), null, undefined, true, {}, ['1'], '0.' + '1'.repeat(39)];
  for (const rate of unusable) assert.deepEqual(validateRates({...DOCUMENT, rates: {EUR: '0.9', GBP: rate}}).rates, {EUR: '0.9'}, String(rate));
  for (const [rate, text] of [['0.000000000001', '0.000000000001'], ['1000000000', '1000000000'], ['1000000000.000', '1000000000'], ['0.50', '0.5'], ['159.460', '159.46'],
    ['0.0000000000010000000000000001', '0.0000000000010000000000000001']]) assert.equal(validateRates({...DOCUMENT, rates: {GBP: rate}}).rates.GBP, text);
});

test('a wrong base, a bad date, a bad time or no usable rate refuses the whole document', () => {
  for (const body of [null, undefined, 'x', 5, [], [DOCUMENT], JSON.stringify(DOCUMENT), NORMAL]) assert.throws(() => validateRates(body));
  for (const base of ['EUR', 'usd', 'USD ', '', null, undefined, ['USD']]) assert.throws(() => validateRates({...DOCUMENT, base}));
  for (const as_of of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-11-31', '26-11-30', '2026-11-30T00:00:00Z', '2026/11/30', 'today', '1999-12-31', '', null, undefined, 20261130, NOON])
    assert.throws(() => validateRates({...DOCUMENT, as_of}), String(as_of));
  for (const observed_at_ms of [0, -1, 1.5, NaN, Infinity, 2 ** 53, String(NOON), null, undefined]) assert.throws(() => validateRates({...DOCUMENT, observed_at_ms}));
  for (const stale of ['false', 0, 1, null, undefined]) assert.throws(() => validateRates({...DOCUMENT, stale}));
  for (const rates of [null, undefined, [], ['0.9'], 'EUR', {}, {XAU: '0.5'}, {USD: '1'}, {EUR: 0.9}, {EUR: '9e-1'}, {eur: '0.9'}]) assert.throws(() => validateRates({...DOCUMENT, rates}));
  assert.throws(() => validateRates(DOCUMENT, [])); assert.throws(() => validateRates(DOCUMENT, null)); assert.throws(() => validateRates(DOCUMENT, 'EUR')); assert.throws(() => validateRates(DOCUMENT, ['USD']));
  assert.equal(validateRates({...DOCUMENT, as_of: '2028-02-29'}).asOf, '2028-02-29');
});

test('the client asks only its own origin, sends no credentials and returns checked current rates', async () => {
  const calls = [], storage = memoryStorage();
  const client = createRatesClient({fetchImpl: async (path, init) => { calls.push({path, init}); return reply({...DOCUMENT, rates: {...RATES, XAU: '0.00024', GBP: '9e-1'}}); }, storage, now: () => NOON + 5000});
  const rates = await client.load();
  assert.deepEqual(rates, {...NORMAL, rates: {EUR: '0.91183', JPY: '159.46', IDR: '18344', BTC: '0.000016625'}});
  // The function's own address: it does not depend on a rewrite rule being in place on the host.
  assert.equal(calls.length, 1); assert.equal(calls[0].path, '/.netlify/functions/rates');
  assert.deepEqual({...calls[0].init, signal: null}, {method: 'GET', headers: {accept: 'application/json'}, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: null});
  assert.ok(calls[0].init.signal instanceof AbortSignal); assert.equal(calls[0].init.signal.aborted, false);
  // What is kept for later is only what passed the check.
  assert.deepEqual([...storage.values.keys()], [KEY]);
  assert.deepEqual(JSON.parse(storage.values.get(KEY)), {base: 'USD', as_of: '2026-11-30', rates: rates.rates, observed_at_ms: NOON, stale: false});
  // Each load asks again, and the direct function route can be used instead.
  await client.load(); assert.equal(calls.length, 2);
  const direct = createRatesClient({fetchImpl: async path => { calls.push({path}); return reply(DOCUMENT, {type: 'application/json'}); }, path: '/.netlify/functions/rates', storageKey: 'other', now: () => NOON});
  assert.deepEqual(await direct.load(), NORMAL); assert.equal(calls.at(-1).path, '/.netlify/functions/rates');
  // When the function itself is serving kept rates, the reader is told so too.
  assert.deepEqual(await createRatesClient({fetchImpl: page({...DOCUMENT, stale: true}), now: () => NOON}).load(), {...NORMAL, stale: true});
});

test('when the request fails, the last good rates are returned marked stale, for at most seven days', async () => {
  let clock = NOON + MINUTE, respond = page();
  const storage = memoryStorage(), options = {fetchImpl: () => respond(), storage, now: () => clock};
  const client = createRatesClient(options);
  assert.deepEqual(await client.load(), NORMAL);
  respond = offline; clock = NOON + 2 * HOUR;
  assert.deepEqual(await client.load(), {...NORMAL, stale: true});
  // A later visit (a new client) finds the same rates in storage. Age counts from when the server observed them.
  for (const later of [3 * HOUR, 3 * DAY, 7 * DAY - 1]) { clock = NOON + later; assert.deepEqual(await createRatesClient(options).load(), {...NORMAL, stale: true}); }
  for (const later of [7 * DAY, 8 * DAY, 400 * DAY]) { clock = NOON + later; assert.equal(await createRatesClient(options).load(), null); assert.equal(await client.load(), null); }
  // A reader's clock that is a little behind the server's is tolerated; rates from far in the future are not believed.
  clock = NOON - HOUR; assert.deepEqual(await createRatesClient(options).load(), {...NORMAL, stale: true});
  clock = NOON - DAY; assert.equal(await createRatesClient(options).load(), null);
  // Recovery replaces the kept rates and clears the stale mark.
  clock = NOON + 9 * DAY; respond = page({...DOCUMENT, as_of: '2026-12-09', observed_at_ms: clock});
  assert.deepEqual(await client.load(), {...NORMAL, asOf: '2026-12-09', observedAtMs: clock});
  assert.equal(JSON.parse(storage.values.get(KEY)).as_of, '2026-12-09');
  // Without storage the last good answer is still kept for this visit; a shorter limit can be set.
  let online = true, at = NOON;
  const visit = createRatesClient({fetchImpl: () => online ? page()() : offline(), now: () => at, maxStaleMs: HOUR});
  assert.equal(await createRatesClient({fetchImpl: offline, now: () => at}).load(), null);
  assert.deepEqual(await visit.load(), NORMAL); online = false;
  at = NOON + HOUR - 1; assert.deepEqual(await visit.load(), {...NORMAL, stale: true});
  at = NOON + HOUR; assert.equal(await visit.load(), null);
  // Another tab may have stored something newer than this visit last saw: the newest wins.
  const shared = memoryStorage(); let up = true; at = NOON;
  const tab = createRatesClient({fetchImpl: () => up ? page()() : offline(), storage: shared, now: () => at});
  await tab.load(); up = false;
  shared.values.set(KEY, JSON.stringify({...DOCUMENT, as_of: '2026-12-01', observed_at_ms: NOON + DAY})); at = NOON + DAY + HOUR;
  assert.deepEqual(await tab.load(), {...NORMAL, asOf: '2026-12-01', observedAtMs: NOON + DAY, stale: true});
  // A stored copy stamped far in the future is not believed, and it must not hide the good answer this visit already has.
  const poisoned = memoryStorage(); let reachable = true; at = NOON + MINUTE;
  const visitor = createRatesClient({fetchImpl: () => reachable ? page()() : offline(), storage: poisoned, now: () => at});
  await visitor.load(); reachable = false;
  poisoned.values.set(KEY, JSON.stringify({...DOCUMENT, rates: {EUR: '5'}, observed_at_ms: NOON + 400 * DAY})); at = NOON + HOUR;
  assert.deepEqual(await visitor.load(), {...NORMAL, stale: true});
  // The same holds for a stored copy that is too old while the one in memory is recent.
  poisoned.values.set(KEY, JSON.stringify({...DOCUMENT, rates: {EUR: '5'}, observed_at_ms: NOON - 30 * DAY}));
  assert.deepEqual(await visitor.load(), {...NORMAL, stale: true});
});

test('stored rates that are corrupt are removed, never trusted', async () => {
  const corrupt = ['not json', '', '{', 'null', '[]', '5', '"USD"', JSON.stringify([DOCUMENT]), JSON.stringify({...DOCUMENT, base: 'EUR'}), JSON.stringify({...DOCUMENT, as_of: '2026-02-30'}),
    JSON.stringify({...DOCUMENT, observed_at_ms: 'now'}), JSON.stringify({...DOCUMENT, stale: 'no'}), JSON.stringify({...DOCUMENT, rates: {EUR: 0.9}}), JSON.stringify({...DOCUMENT, rates: {EUR: '9e-1', XAU: '1'}}),
    JSON.stringify(NORMAL), JSON.stringify({version: 1, value: DOCUMENT}), JSON.stringify({...DOCUMENT, padding: 'x'.repeat(70_000)})];
  for (const value of corrupt) {
    const storage = memoryStorage({[KEY]: value, 'xeris:explorer:other': 'untouched'});
    assert.equal(await createRatesClient({fetchImpl: offline, storage, now: () => NOON + MINUTE}).load(), null, value.slice(0, 40));
    assert.equal(storage.values.has(KEY), false, value.slice(0, 40)); assert.equal(storage.values.get('xeris:explorer:other'), 'untouched');
  }
  // Storage that hands back something that is not text is treated the same way.
  const odd = memoryStorage(); odd.values.set(KEY, DOCUMENT); odd.getItem = key => odd.values.get(key) ?? null;
  assert.equal(await createRatesClient({fetchImpl: offline, storage: odd, now: () => NOON}).load(), null); assert.equal(odd.values.has(KEY), false);
  // Rates that are merely too old are not corrupt: they are ignored, and replaced by the next good answer.
  const old = memoryStorage({[KEY]: JSON.stringify(DOCUMENT)});
  assert.equal(await createRatesClient({fetchImpl: offline, storage: old, now: () => NOON + 30 * DAY}).load(), null);
  // Corrupt storage never gets in the way of a good answer, which then overwrites it.
  const storage = memoryStorage({[KEY]: 'not json'});
  assert.deepEqual(await createRatesClient({fetchImpl: page(), storage, now: () => NOON}).load(), NORMAL);
  assert.equal(JSON.parse(storage.values.get(KEY)).observed_at_ms, NOON);
  // Stored rates are checked again on the way out: an unlisted currency or unusable rate is dropped.
  const mixed = memoryStorage({[KEY]: JSON.stringify({...DOCUMENT, rates: {EUR: '0.91183', GBP: '-1', XAU: '0.00024'}})});
  assert.deepEqual(await createRatesClient({fetchImpl: offline, storage: mixed, now: () => NOON + HOUR}).load(), {...NORMAL, rates: {EUR: '0.91183'}, stale: true});
});

test('load never rejects, whatever the network, the answer or storage does', async () => {
  const cancelled = {}, large = {}, stalled = {};
  const answers = [() => { throw new Error('fetch is unavailable'); }, offline, async () => undefined, async () => ({}), async () => ({status: 200, headers: new Headers({'content-type': 'application/json'})}),
    async () => reply({error: {code: 'rates_unavailable'}}, {status: 503}), async () => reply(DOCUMENT, {status: 404}), async () => reply(DOCUMENT, {status: 206}), async () => reply(DOCUMENT, {status: 302, headers: {location: '/elsewhere'}}),
    async () => reply(DOCUMENT, {type: 'text/html'}), async () => reply(DOCUMENT, {type: 'text/plain'}), async () => new Response(JSON.stringify(DOCUMENT)),
    async () => reply('not json'), async () => reply(''), async () => reply('[]'), async () => reply(ROWS), async () => reply({...DOCUMENT, base: 'EUR'}), async () => reply({...DOCUMENT, rates: {XAU: '1'}}),
    async () => reply(NORMAL), async () => new Response(new Uint8Array([0x7b, 0xff, 0x7d]), {headers: {'content-type': 'application/json'}}),
    async () => reply(DOCUMENT, {headers: {'content-length': '262145'}}), async () => sized(262_145, DOCUMENT), async () => sized(600_000, DOCUMENT, large),
    async () => Object.defineProperty(reply(DOCUMENT), 'redirected', {value: true}), async () => endless(cancelled), hang(stalled)];
  for (const [index, fetchImpl] of answers.entries()) assert.equal(await createRatesClient({fetchImpl, timeoutMs: 5, now: () => NOON}).load(), null, 'answer ' + index);
  assert.equal(large.cancelled, true); assert.equal(cancelled.cancelled, true); assert.equal(stalled.signal.aborted, true);
  // Exactly at the 256 KiB bound is still read.
  assert.deepEqual(await createRatesClient({fetchImpl: async () => sized(262_144, DOCUMENT), now: () => NOON}).load(), NORMAL);
  assert.deepEqual(await createRatesClient({fetchImpl: async () => reply(DOCUMENT, {headers: {'content-length': '262144'}}), now: () => NOON}).load(), NORMAL);
  // Storage that throws (private mode, blocked site data, quota) costs only the fallback.
  const broken = {getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('QuotaExceededError'); }, removeItem() { throw new Error('SecurityError'); }};
  assert.equal(await createRatesClient({fetchImpl: offline, storage: broken, now: () => NOON}).load(), null);
  const quota = createRatesClient({fetchImpl: page(), storage: broken, now: () => NOON});
  assert.deepEqual(await quota.load(), NORMAL);
  for (const storage of [{}, {getItem: 5}, 'localStorage', 7]) assert.equal(await createRatesClient({fetchImpl: offline, storage, now: () => NOON}).load(), null);
  // A clock that throws or is not a time cannot make kept rates look recent.
  for (const now of [() => { throw new Error('no clock'); }, () => NaN, () => undefined])
    assert.equal(await createRatesClient({fetchImpl: offline, storage: memoryStorage({[KEY]: JSON.stringify(DOCUMENT)}), now}).load(), null);
});

test('a body that never makes progress is given up on, not read until memory runs out', async () => {
  // Pieces that never add up: empty ones, or ones that are not bytes at all. Such a body never reaches the size
  // bound and can keep the timeout from running. This one ends by itself after 4000 pieces, so a reader that
  // does not give up still finishes and the count shows it.
  const idle = (state, piece) => new Response(new ReadableStream({pull(controller) { if (++state.pulls > 4000) controller.close(); else controller.enqueue(piece()); },
    cancel() { state.cancelled = true; }}), {headers: {'content-type': 'application/json'}});
  for (const piece of [() => new Uint8Array(0), () => 'text', () => ({byteLength: 0}), () => ({byteLength: -1}), () => ({byteLength: 'x'}), () => [1, 2, 3], () => 7, () => null]) {
    const browser = {pulls: 0}, upstream = {pulls: 0};
    assert.equal(await createRatesClient({fetchImpl: async () => idle(browser, piece), now: () => NOON}).load(), null);
    assert.ok(browser.cancelled && browser.pulls < 50, `the client read ${browser.pulls} pieces of ${String(piece())}`);
    await unavailable(await get(createRatesFunction({fetchImpl: async () => idle(upstream, piece), clock: () => NOON})));
    assert.ok(upstream.cancelled && upstream.pulls < 50, `the function read ${upstream.pulls} pieces of ${String(piece())}`);
  }
  // A few empty pieces among real ones are harmless.
  const mixed = body => {
    const bytes = new TextEncoder().encode(JSON.stringify(body)), none = () => new Uint8Array(0), parts = [none(), bytes.slice(0, 9), none(), none(), bytes.slice(9), none()];
    return new Response(new ReadableStream({pull(controller) { if (parts.length) controller.enqueue(parts.shift()); else controller.close(); }}), {headers: {'content-type': 'application/json'}});
  };
  assert.deepEqual(await createRatesClient({fetchImpl: async () => mixed(DOCUMENT), now: () => NOON}).load(), NORMAL);
  assert.deepEqual(await served(await get(createRatesFunction({fetchImpl: async () => mixed(ROWS), clock: () => NOON}))), DOCUMENT);
  // Bytes are bytes whichever realm made them (a frame, a test sandbox): they are not judged by their constructor.
  const foreign = body => { const bytes = runInNewContext('(values => Uint8Array.from(values))')([...new TextEncoder().encode(JSON.stringify(body))]); let sent = false;
    return new Response(new ReadableStream({pull(controller) { if (sent) controller.close(); else { sent = true; controller.enqueue(bytes); } }}), {headers: {'content-type': 'application/json'}}); };
  assert.deepEqual(await createRatesClient({fetchImpl: async () => foreign(DOCUMENT), now: () => NOON}).load(), NORMAL);
  assert.deepEqual(await served(await get(createRatesFunction({fetchImpl: async () => foreign(ROWS), clock: () => NOON}))), DOCUMENT);
});

test('callers that ask at the same moment share one request', async () => {
  const gate = deferred(); let calls = 0, respond = () => gate.promise;
  const client = createRatesClient({fetchImpl: () => { calls++; return respond(); }, now: () => NOON});
  const waiting = Array.from({length: 6}, () => client.load());
  await tick(); assert.equal(calls, 1);
  gate.resolve(reply(DOCUMENT));
  const results = await Promise.all(waiting);
  assert.ok(results.every(rates => rates === results[0])); assert.deepEqual(results[0], NORMAL); assert.ok(Object.isFrozen(results[0]) && Object.isFrozen(results[0].rates));
  assert.equal(calls, 1);
  // The shared request ends with its answer: a later load asks again, and a shared failure is shared too.
  const broken = deferred(); respond = () => broken.promise;
  const failing = [client.load(), client.load(), client.load()];
  await tick(); assert.equal(calls, 2); broken.reject(new Error('connection reset'));
  for (const rates of await Promise.all(failing)) assert.deepEqual(rates, {...NORMAL, stale: true});
  respond = page(); assert.deepEqual(await client.load(), NORMAL); assert.equal(calls, 3);
});

test('the client accepts exactly what the function serves: fresh, stale, then its own kept copy', async () => {
  let clock = NOON, online = true;
  const every = RATE_CODES.map((code, i) => row(code, i % 7 === 0 ? 1.25e-7 * (i + 1) : Number((0.5 + i * 1.25).toFixed(2)), i % 3 ? '2026-11-29' : '2026-11-30'));
  const upstream = source(() => online ? reply(every) : reply('', {status: 503}));
  const handler = createRatesFunction({fetchImpl: upstream.fetchImpl, clock: () => clock});
  // The page's fetch reaches the function the way the browser would: same origin, method and headers only.
  const seen = [], storage = memoryStorage();
  const fetchImpl = async (path, init) => { const response = await handler(new Request(ORIGIN + path, {method: init.method, headers: init.headers})); seen.push(response.status); return response; };
  const client = createRatesClient({fetchImpl, storage, now: () => clock + 1500});
  const fresh = await client.load();
  assert.deepEqual(Object.keys(fresh.rates), [...RATE_CODES]);
  assert.deepEqual({...fresh, rates: null}, {base: 'USD', asOf: '2026-11-30', rates: null, observedAtMs: NOON, stale: false});
  assert.equal(fresh.rates.EUR, '0.000000125'); assert.equal(fresh.rates.GBP, '1.75'); assert.ok(Object.values(fresh.rates).every(rate => /^(0|[1-9]\d*)(\.\d*[1-9])?$/.test(rate)));
  // The function's own bytes pass the client's check unchanged.
  const wire = await (await get(handler)).json();
  assert.deepEqual(validateRates(wire), fresh); assert.equal(wire.source, 'frankfurter.dev');
  // Source down: the function serves its kept answer as stale, and the reader is told.
  online = false; clock = NOON + 2 * HOUR;
  assert.deepEqual(await client.load(), {...fresh, stale: true}); assert.equal(seen.at(-1), 200);
  // Function has nothing recent enough: the browser's own kept copy is used, still stale, until it is a week old.
  clock = NOON + 3 * DAY;
  assert.deepEqual(await client.load(), {...fresh, stale: true}); assert.equal(seen.at(-1), 503);
  assert.deepEqual(await createRatesClient({fetchImpl, storage, now: () => clock}).load(), {...fresh, stale: true});
  clock = NOON + 7 * DAY; assert.equal(await client.load(), null);
  // Source back: current again once the function's pause after the last failure has passed.
  online = true; clock += MINUTE;
  assert.deepEqual(await client.load(), {...fresh, observedAtMs: clock}); assert.equal(seen.at(-1), 200);
});

test('a client cannot be pointed away from its own origin', () => {
  for (const path of ['https://elsewhere.example/api/rates', '//elsewhere.example/api/rates', 'api/rates', '', '/', '/api/rates?quotes=EUR', '/api/rates#x', '/api/../rates', '/api/./rates', '/api/rates/..',
    '/api//rates', '/api/rates/', '/api\\rates', '/api/ra tes', '/api/%2e%2e/x', '/' + 'a'.repeat(200), 5, null, ['/api/rates']]) assert.throws(() => createRatesClient({path}), TypeError, String(path));
  for (const bad of [{storageKey: ''}, {storageKey: 5}, {timeoutMs: NaN}, {timeoutMs: -1}, {maxStaleMs: Infinity}, {maxStaleMs: '7'}]) assert.throws(() => createRatesClient(bad), TypeError);
  for (const path of ['/api/rates', '/.netlify/functions/rates']) assert.equal(typeof createRatesClient({path}).load, 'function');
  assert.equal(typeof createRatesClient().load, 'function');
});

test('after a failed refresh the source is left alone for a minute, or as long as it asks up to five', async () => {
  let clock = NOON, answer = () => reply('', {status: 429, headers: {'retry-after': '3600'}});
  const upstream = source(() => answer()), handler = createRatesFunction({fetchImpl: upstream.fetchImpl, clock: () => clock});
  for (let i = 0; i < 50; i++) {
    const response = await get(handler);
    await unavailable(response);
    assert.equal(response.headers.get('retry-after'), '300');
  }
  assert.equal(upstream.calls.length, 1);
  clock = NOON + 5 * MINUTE; answer = () => reply(ROWS);
  assert.deepEqual(await served(await get(handler)), {...DOCUMENT, observed_at_ms: clock}); assert.equal(upstream.calls.length, 2);
  // Without a hint the pause is one minute; meanwhile the kept answer is served, stale and never shared.
  clock += HOUR; answer = () => reply('', {status: 500});
  for (let i = 0; i < 20; i++) assert.equal((await served(await get(handler))).stale, true);
  assert.equal(upstream.calls.length, 3);
  clock += MINUTE; answer = () => reply(ROWS);
  assert.equal((await served(await get(handler))).stale, false); assert.equal(upstream.calls.length, 4);
});

test('a table dated more than a week before the clock is served as not current', async () => {
  const old = await served(await get(createRatesFunction({fetchImpl: source(() => reply([row('EUR', 0.9, '2001-01-02')])).fetchImpl, clock: () => NOON})));
  assert.deepEqual(old, {...DOCUMENT, as_of: '2001-01-02', rates: {EUR: '0.9'}, stale: true});
  // A weekend or holiday gap is still current.
  const week = await served(await get(createRatesFunction({fetchImpl: source(() => reply([row('EUR', 0.9, '2026-11-23')])).fetchImpl, clock: () => NOON})));
  assert.equal(week.stale, false);
  // The browser applies the same rule to a document that claims to be current.
  const claimed = {...DOCUMENT, as_of: '2026-11-01', rates: {EUR: '0.9'}};
  assert.equal((await createRatesClient({fetchImpl: page(claimed), now: () => NOON}).load()).stale, true);
  assert.equal((await createRatesClient({fetchImpl: page({...claimed, as_of: '2026-11-23'}), now: () => NOON}).load()).stale, false);
});

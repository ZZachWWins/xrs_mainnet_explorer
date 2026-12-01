// Synthetic prices and rates only; no network, no real timers. Covers the exact
// value arithmetic, the formatting a reader sees, the live money service
// (currency choice, refresh, staleness, polling) and its React pieces.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {usdMicrosFromRaw, convertMicros, formatMoney, createMoney} from '../src/money.mjs';
import {createMoneyViews} from '../src/money-views.mjs';
import {CURRENCIES, CURRENCY_CODES} from '../src/currencies.mjs';
import {accountUSD} from '../src/accounts.mjs';
import {createExplorerAPI} from '../src/explorer-api.mjs';
import {createRatesClient} from '../src/rates.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (turns = 6) => { for (let i = 0; i < turns; i++) await tick(); };
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const U64 = '18446744073709551615';
const XRS = 1_000_000_000n, KEY = 'xeris:explorer:currency', NBSP = '\u00A0';
// 1 XRS = $0.01423: 1e9 raw units * 1423 / 1e8 = 14,230 millionths of a dollar.
const quote = (extra = {}) => ({numerator: '1423', denominator: '100000000', observedAtMs: String(NOW - 3000), expiresAtMs: String(NOW + 12_000), ...extra});
const rates = (extra = {}) => ({base: 'USD', asOf: '2026-11-30', observedAtMs: NOW - 60_000, stale: false,
  rates: {EUR: '0.91183', JPY: '149.52', KRW: '1391.4', BTC: '0.000016625', ETH: '0.00031', SOL: '0.0049'}, ...extra});
const UNSAFE = /NaN|Infinity|∞|undefined|null|\d[eE][+-]?\d/;

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {data, getItem: key => data.has(key) ? data.get(key) : null, setItem: (key, value) => { data.set(key, String(value)); }, removeItem: key => { data.delete(key); }};
}
function fakeTimers() {
  const timers = new Map();
  let next = 1;
  return {setInterval: (run, ms) => { timers.set(next, {run, ms}); return next++; }, clearInterval: id => { timers.delete(id); },
    fire: ms => { for (const timer of [...timers.values()]) if (timer.ms === ms) timer.run(); },
    intervals: () => [...timers.values()].map(timer => timer.ms).sort((a, b) => a - b)};
}
function fakeDocument() {
  const handlers = new Set();
  return {hidden: false, handlers, addEventListener: (type, handler) => { if (type === 'visibilitychange') handlers.add(handler); },
    removeEventListener: (type, handler) => { handlers.delete(handler); },
    setHidden(hidden) { this.hidden = hidden; for (const handler of [...handlers]) handler(); }};
}
/** A money service on a controllable clock, with loaders that count their calls. */
function harness({price = quote(), table = rates(), ...options} = {}) {
  const state = {clock: NOW, price, table, priceCalls: 0, rateCalls: 0, changes: 0};
  const read = value => { if (value instanceof Error) throw value; return typeof value === 'function' ? value() : value; };
  const money = createMoney({loadPrice: async () => { state.priceCalls++; return read(state.price); }, loadRates: async () => { state.rateCalls++; return read(state.table); },
    now: () => state.clock, ...options});
  money.subscribe(() => { state.changes++; });
  return {money, state};
}
async function ready(options) {
  const made = harness(options);
  await made.money.refresh();
  return made;
}

test('a raw XRS amount becomes exact millionths of a dollar, up to the top of the u64 range', () => {
  // 18,446,744,073,709,551,615 * 1423 / 1e8 = 262,497,168,168,886.919…, which rounds up.
  assert.equal(usdMicrosFromRaw(U64, quote()), 262_497_168_168_887n);
  assert.equal(usdMicrosFromRaw(BigInt(U64), quote()), 262_497_168_168_887n);
  assert.equal(usdMicrosFromRaw(1_000_000_000, quote()), 14_230n);
  assert.equal(usdMicrosFromRaw('0', quote()), 0n);
  // A float would lose the low digits of this product; BigInt must not.
  assert.equal(usdMicrosFromRaw(U64, {numerator: U64, denominator: '1'}), BigInt(U64) * BigInt(U64));
  assert.equal(formatMoney(usdMicrosFromRaw(U64, quote()), 'USD'), '$262,497,168.17');
  // Same answer as the accounts page helper that this replaces.
  for (const raw of [U64, '1000000000', '123456789012', '702740689'])
    assert.equal(formatMoney(usdMicrosFromRaw(raw, quote()), 'USD'), accountUSD(raw, quote(), NOW));
  assert.equal(formatMoney(convertMicros(262_497_168_168_887n, '0.91183'), 'EUR'), '€239,352,792.85');
  assert.equal(convertMicros(262_497_168_168_887n, '0.91183'), 239_352_792_851_436n);
});

test('halves round up, exactly once, and anything under a half rounds down', () => {
  assert.equal(usdMicrosFromRaw('1', {numerator: '1', denominator: '2'}), 1n);
  assert.equal(usdMicrosFromRaw('1', {numerator: '1', denominator: '3'}), 0n);
  assert.equal(usdMicrosFromRaw('2', {numerator: '1', denominator: '3'}), 1n);
  assert.equal(usdMicrosFromRaw('1', {numerator: '49', denominator: '100'}), 0n);
  assert.equal(convertMicros(3n, '0.5'), 2n);
  assert.equal(convertMicros(1n, '0.4999999'), 0n);
  assert.equal(convertMicros(1n, '0.5'), 1n);
  assert.equal(formatMoney(1_234_565_000n, 'USD'), '$1,234.57');
  assert.equal(formatMoney(1_234_564_999n, 'USD'), '$1,234.56');
  assert.equal(formatMoney(999_995_000n, 'USD'), '$1,000.00');
});

test('a positive value too small to show is "<$0.01", never $0.00 and never rounded up to a cent', () => {
  assert.equal(formatMoney(1n, 'USD'), '<$0.01');
  assert.equal(formatMoney(9_999n, 'USD'), '<$0.01');
  assert.equal(formatMoney(10_000n, 'USD'), '$0.01');
  assert.equal(formatMoney(0n, 'USD'), '$0.00');
  assert.equal(formatMoney(999_999n, 'JPY'), '<¥1');
  assert.equal(formatMoney(1n, 'BTC'), '₿0.00000100');                   // a millionth of a bitcoin is 100 satoshi
  assert.equal(formatMoney(1n, 'EUR', {locale: 'de-DE'}), `<0,01${NBSP}€`);
});

test('yen, won and the other whole-unit currencies never show decimals', () => {
  assert.equal(formatMoney(1_234_500_000n, 'JPY'), '¥1,235');
  assert.equal(formatMoney(1_234_499_999n, 'KRW'), '₩1,234');
  assert.equal(formatMoney(0n, 'JPY'), '¥0');
  const whole = CURRENCIES.filter(currency => currency.kind === 'fiat' && currency.digits === 0).map(currency => currency.code);
  assert.deepEqual(whole, ['JPY', 'KRW', 'HUF', 'IDR', 'VND', 'CLP', 'COP']);
  for (const code of whole) assert.match(formatMoney(98_765_400_000n, code), /98,765$/, code);
  for (const code of ['USD', 'EUR', 'GBP', 'INR', 'CHF']) assert.match(formatMoney(98_765_400_000n, code), /98,765\.40$/, code);
});

test('crypto amounts show their symbol and a fixed number of places', () => {
  assert.equal(formatMoney(47n, 'BTC'), '₿0.00004700');
  assert.equal(formatMoney(1_234_000_047n, 'BTC'), '₿1,234.00004700');
  assert.equal(formatMoney(1_500_000n, 'ETH'), 'Ξ1.500000');
  assert.equal(formatMoney(123_456_789n, 'SOL'), `SOL${NBSP}123.4568`);
  assert.equal(formatMoney(0n, 'BTC'), '₿0.00000000');
});

test('the service keeps satoshi precision that millionths of a bitcoin would lose', async () => {
  const {money} = await ready();
  money.setCurrency('BTC');
  // 200 XRS = $2.846; * 0.000016625 = 0.00004731475 BTC.
  assert.equal(convertMicros(2_846_000n, '0.000016625'), 47n);
  assert.equal(money.value(200n * XRS).text, '₿0.00004731');
  assert.equal(money.value(200n * XRS).code, 'BTC');
  // 1,000 XRS = $14.23; * 0.000016625 = 0.00023657375 BTC.
  assert.equal(money.value(1000n * XRS).text, '₿0.00023657');
  money.setCurrency('SOL');
  assert.equal(money.value(1000n * XRS).text, `SOL${NBSP}0.0697`);
  money.setCurrency('ETH');
  assert.equal(money.value(1000n * XRS).text, 'Ξ0.004411');
});

test('rates are read as exact decimal text, including exponent notation', () => {
  assert.equal(convertMicros(10n ** 12n, '1.6625e-05'), 16_625_000n);
  assert.equal(convertMicros(10n ** 12n, '0.000016625'), 16_625_000n);
  assert.equal(convertMicros(10n ** 12n, '1.6625E-5'), 16_625_000n);
  assert.equal(convertMicros(10n ** 12n, 1.6625e-5), 16_625_000n);
  assert.equal(convertMicros(10n ** 13n, 1e-7), 1_000_000n);          // String(1e-7) is "1e-7"
  assert.equal(convertMicros(1_000_000n, '1.5e+2'), 150_000_000n);
  assert.equal(convertMicros(1_000_000n, '1.5e2'), 150_000_000n);
  assert.equal(convertMicros(1_000_000n, '.5'), 500_000n);
  assert.equal(convertMicros(1_000_000n, ' 149.52 '), 149_520_000n);
  // 0.1 + 0.2 style float error must not appear: 3 * 0.1 is exactly 0.3.
  assert.equal(convertMicros(3_000_000_000_000_000_000_000n, '0.1'), 300_000_000_000_000_000_000n);
  // u64 dollars at 26,012.345678 per dollar: every digit of the product survives.
  assert.equal(convertMicros(BigInt(U64) * 1_000_000n, '26012.345678'), BigInt(U64) * 26_012_345_678n);
  assert.equal(convertMicros(BigInt(U64) * 1_000_000n, '26012.345678'), 479_843_083_478_930_768_379_763_169_970n);
});

test('a service given exponent-notation rates shows the same values as plain decimals', async () => {
  const plain = await ready(), exponent = await ready({table: rates({rates: {BTC: '1.6625e-05', JPY: '1.4952e2', EUR: 9.1183e-1}})});
  for (const code of ['BTC', 'JPY', 'EUR']) {
    plain.money.setCurrency(code); exponent.money.setCurrency(code);
    assert.equal(exponent.money.value(1000n * XRS).code, code);
    assert.equal(exponent.money.value(1000n * XRS).text, plain.money.value(1000n * XRS).text, code);
  }
  assert.equal(plain.money.value(1000n * XRS).text, '€12.98');
});

test('compact form is used only from one million up', () => {
  assert.equal(formatMoney(2_871_234_560_000n, 'USD', {compact: true}), '$2.87M');
  assert.equal(formatMoney(2_875_000_000_000n, 'USD', {compact: true}), '$2.88M');
  assert.equal(formatMoney(2_874_999_999_999n, 'USD', {compact: true}), '$2.87M');
  assert.equal(formatMoney(1_000_000_000_000n, 'USD', {compact: true}), '$1.00M');
  assert.equal(formatMoney(999_999_990_000n, 'USD', {compact: true}), '$999,999.99');
  assert.equal(formatMoney(12_340_000n, 'USD', {compact: true}), '$12.34');
  assert.equal(formatMoney(4_200_000_000_000_000n, 'USD', {compact: true}), '$4.20B');
  assert.equal(formatMoney(2_871_234_000_000n, 'JPY', {compact: true}), '¥2.87M');
  assert.equal(formatMoney(5_000_000_000_000n, 'BTC', {compact: true}), '₿5.00M');
  assert.equal(formatMoney(2_871_234_560_000n, 'USD'), '$2,871,234.56');
});

test('a small price gets enough digits to mean something', () => {
  assert.equal(formatMoney(14_230n, 'USD', {minSignificant: 4}), '$0.01423');
  assert.equal(formatMoney(1_234_567n, 'USD', {minSignificant: 4}), '$1.235');
  assert.equal(formatMoney(12_345_678n, 'USD', {minSignificant: 4}), '$12.35');
  assert.equal(formatMoney(123_456_789n, 'USD', {minSignificant: 4}), '$123.46');
  assert.equal(formatMoney(2_134_000n, 'JPY', {minSignificant: 4}), '¥2.134');
  assert.equal(formatMoney(0n, 'USD', {minSignificant: 4}), '$0.00');
  for (const odd of [0, -1, 2.5, 99, '4', NaN]) assert.equal(formatMoney(14_230n, 'USD', {minSignificant: odd}), '$0.01');
});

test('invalid amounts, quotes and rates are refused instead of guessed', () => {
  for (const raw of ['-1', '1.5', '01', '', ' 1', '1e3', '18446744073709551616', '999999999999999999999', null, undefined, 1.5, -1, NaN, Infinity, 2 ** 53, {}, [], true, -1n, BigInt(U64) + 1n])
    assert.equal(usdMicrosFromRaw(raw, quote()), null, String(raw));
  for (const bad of [null, undefined, {}, 'quote', 7, [], {numerator: '1423'}, {denominator: '100000000'}, quote({denominator: '0'}), quote({numerator: '0'}),
    quote({numerator: 1423}), quote({denominator: 100000000n}), quote({numerator: '-1'}), quote({numerator: '1.5'}), quote({denominator: '18446744073709551616'}), quote({numerator: '01423'})])
    assert.equal(usdMicrosFromRaw('1000000000', bad), null, JSON.stringify(bad, (key, value) => typeof value === 'bigint' ? `${value}n` : value));
  for (const micros of [1, '1', 1.5, null, undefined, -1n, 10n ** 41n, {}]) assert.equal(convertMicros(micros, '0.5'), null, String(micros));
  for (const rate of ['', '.', 'abc', '-1', '+1', '0', '0.000', '1e999', '1e-999', '1e', '1,5', '0x10', ' ', '1'.repeat(41), NaN, Infinity, -Infinity, -2, 0, null, undefined, {}, [], true, 5n])
    assert.equal(convertMicros(1_000_000n, rate), null, String(rate));
  for (const [micros, code, options] of [[1.5, 'USD'], ['12', 'USD'], [12, 'USD'], [-1n, 'USD'], [1n, 'XXX'], [1n, 'usd'], [1n, null], [1n], [10n ** 40n, 'USD'], [NaN, 'USD'], [null, 'USD'], [undefined, 'USD']])
    assert.equal(formatMoney(micros, code, options), '—', `${micros} ${code}`);
  // Odd options never throw; an unknown locale falls back to en-US.
  assert.equal(formatMoney(1_234_560_000n, 'USD', null), '$1,234.56');
  assert.equal(formatMoney(1_234_560_000n, 'USD', {locale: 'not a locale'}), '$1,234.56');
  assert.equal(formatMoney(1_234_560_000n, 'USD', {locale: 42, compact: 'yes'}), '$1,234.56');
  assert.equal(formatMoney(1_234_560_000n, 'EUR', {locale: 'de-DE'}), `1.234,56${NBSP}€`);
});

test('no amount of any size is ever shown as NaN, Infinity or exponent text', () => {
  for (const code of CURRENCY_CODES) {
    for (let exponent = 0; exponent <= 45; exponent++) {
      for (const options of [undefined, {compact: true}, {minSignificant: 4}, {locale: 'de-DE'}, {locale: 'ja-JP', compact: true}]) {
        const text = formatMoney(7n * 10n ** BigInt(exponent) + 3n, code, options);
        assert.ok(typeof text === 'string' && text.length > 0 && text.length <= 48 && !UNSAFE.test(text), `${code} 7e${exponent}: ${text}`);
      }
    }
  }
});

test('Testnet has no price, so every value is unavailable rather than $0', async () => {
  const {money, state} = await ready({price: null});
  assert.equal(state.priceCalls, 1);
  assert.deepEqual(money.snapshot(), {currency: 'USD', available: false, priceStale: false, priceObservedAtMs: null, ratesAsOf: '2026-11-30', ratesStale: false, usingFallbackUsd: false});
  assert.equal(money.value('1000000000'), null);
  assert.equal(money.value(0), null);
  assert.equal(money.value(U64, {compact: true}), null);
  assert.equal(money.unitPrice(), null);
  assert.equal(money.fromUsdMicros('2871234560000', {compact: true}), null);
  assert.equal(money.describe(), 'No XRS price is available right now, so estimated values are not shown.');
  money.setCurrency('EUR');
  assert.equal(money.value('1000000000'), null);
  // A first price that fails validation is no price either.
  for (const bad of [{}, 'price', 7, quote({denominator: '0'}), quote({numerator: 'abc'}), quote({observedAtMs: undefined}), quote({expiresAtMs: String(NOW - 4000)}), quote({observedAtMs: '-5'}), Error('offline')]) {
    const broken = await ready({price: bad});
    assert.equal(broken.money.snapshot().available, false);
    assert.equal(broken.money.value('1000000000'), null);
    assert.equal(broken.money.unitPrice(), null);
  }
});

test('values, the unit price and node-stated dollar amounts share one shape and one label', async () => {
  const {money} = await ready();
  assert.deepEqual(money.snapshot(), {currency: 'USD', available: true, priceStale: false, priceObservedAtMs: NOW - 3000, ratesAsOf: '2026-11-30', ratesStale: false, usingFallbackUsd: false});
  assert.deepEqual(money.value(1000n * XRS), {text: '$14.23', code: 'USD', title: 'Estimated from the XRS / xUSDC pool.', approximate: true, stale: false});
  assert.equal(money.value('1000000000000').text, '$14.23');
  assert.equal(money.value(1_000_000_000_000).text, '$14.23');
  assert.equal(money.value('0').text, '$0.00');
  assert.equal(money.value('1').text, '<$0.01');
  assert.equal(money.value(U64).text, '$262,497,168.17');
  assert.equal(money.value(U64, {compact: true}).text, '$262.50M');
  // Dust far below a millionth of a dollar is still "less than a cent", as on the accounts page.
  assert.equal(usdMicrosFromRaw('7', quote()), 0n);
  // 702,740,688 raw units is a hair under one cent; one more unit reaches it.
  assert.equal(money.value('702740688').text, '<$0.01');
  assert.equal(money.value('702740689').text, '$0.01');
  for (const raw of ['0', '1', '7', '702740688', '702740689', '1000000000', '123456789012', U64]) assert.equal(money.value(raw).text, accountUSD(raw, quote(), NOW), raw);
  for (const bad of ['-1', '1.5', null, undefined, 1.5, {}, BigInt(U64) + 1n]) assert.equal(money.value(bad), null);
  assert.equal(money.unitPrice().text, '$0.01423');
  assert.equal(money.unitPrice().approximate, true);
  assert.equal(money.fromUsdMicros('2871234560000', {compact: true}).text, '$2.87M');
  assert.equal(money.fromUsdMicros(2_871_234_560_000n).text, '$2,871,234.56');
  assert.equal(money.fromUsdMicros('287123456', {decimals: 2}).text, '$2,871,234.56');
  for (const bad of [null, undefined, 12, '-5', '1.5', '', -1n, {}]) assert.equal(money.fromUsdMicros(bad), null);
  assert.equal(money.fromUsdMicros('1', {decimals: 40}), null);
  money.setCurrency('JPY');
  assert.equal(money.value(1000n * XRS).text, '¥2,128');                 // 14.23 * 149.52 = 2127.6696
  assert.equal(money.unitPrice().text, '¥2.128');                        // 0.01423 * 149.52 = 2.1276696
  assert.equal(money.fromUsdMicros('2871234560000', {compact: true}).text, '¥429.31M');
  money.setCurrency('KRW');
  assert.equal(money.value(1000n * XRS).text, '₩19,800');                // 14.23 * 1391.4 = 19799.622
  money.setCurrency('BTC');
  assert.equal(money.unitPrice().text, '₿0.0000002366');                 // 0.01423 * 0.000016625 = 2.3657375e-7
  assert.equal(money.value('1').text, '<₿0.00000001');
  assert.equal(money.value(XRS).text, '₿0.00000024');
  assert.equal(Object.isFrozen(money), true);
  assert.equal(money.currencies, CURRENCIES);
});

test('the reader\'s locale shapes the numbers, and a broken locale falls back safely', async () => {
  let tag = 'de-DE';
  const {money} = await ready({locale: () => tag});
  money.setCurrency('EUR');
  assert.equal(money.value(100_000n * XRS).text, `1.297,53${NBSP}€`);
  tag = 'not a locale';
  assert.equal(money.value(100_000n * XRS).text, '€1,297.53');
  tag = null;
  assert.equal(money.value(100_000n * XRS).text, '€1,297.53');
  const thrower = await ready({locale: () => { throw Error('no navigator'); }});
  assert.equal(thrower.money.value(1000n * XRS).text, '$14.23');
});

test('the reference rate\'s day is written in the reader\'s locale, with a safe fallback', async () => {
  let tag = 'de-DE';
  const {money} = await ready({locale: () => tag});
  money.setCurrency('EUR');
  const day = locale => new Intl.DateTimeFormat(locale, {year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'}).format(new Date(Date.UTC(2026, 10, 30)));
  const title = text => `Estimated from the XRS / xUSDC pool. EUR uses the reference rate of ${text}.`;
  assert.notEqual(day('de-DE'), 'Nov 30, 2026');                        // the check below would prove nothing otherwise
  assert.equal(money.value(1000n * XRS).title, title(day('de-DE')));
  assert.ok(money.describe().endsWith(`EUR uses the reference rate of ${day('de-DE')}.`));
  tag = 'ja-JP';                                                         // a language change is read on the next title, not cached
  assert.equal(money.value(1000n * XRS).title, title(day('ja-JP')));
  for (const broken of ['not a locale', null, 42, 'x'.repeat(40)]) {
    tag = broken;
    assert.equal(money.value(1000n * XRS).title, title('Nov 30, 2026'));
  }
  const thrower = await ready({locale: () => { throw Error('no navigator'); }});
  thrower.money.setCurrency('EUR');
  assert.equal(thrower.money.value(1000n * XRS).title, title('Nov 30, 2026'));
});

test('switching currency tells every subscriber, is remembered, and ignores unknown codes', async () => {
  const storage = memoryStorage();
  const {money, state} = await ready({storage});
  const before = state.changes;
  let second = 0;
  money.subscribe(() => { throw Error('a broken listener'); });
  const unsubscribe = money.subscribe(() => { second++; });
  assert.equal(money.currency(), 'USD');
  assert.equal(money.setCurrency('EUR'), true);
  assert.equal(money.currency(), 'EUR');
  assert.equal(state.changes, before + 1);
  assert.equal(second, 1);                                              // the throwing listener did not stop this one
  assert.equal(storage.data.get(KEY), 'EUR');
  assert.equal(money.value(1000n * XRS).text, '€12.98');                 // 14.23 * 0.91183 = 12.9753409
  assert.equal(money.value(1000n * XRS).code, 'EUR');
  assert.equal(money.value(1000n * XRS).title, 'Estimated from the XRS / xUSDC pool. EUR uses the reference rate of Nov 30, 2026.');
  for (const unknown of ['DOGE', 'eur', '', null, undefined, 42, {}, ['EUR'], 'EUR ']) assert.equal(money.setCurrency(unknown), false);
  assert.equal(money.setCurrency('EUR'), true);                          // already selected: nothing to announce
  assert.equal(state.changes, before + 1);
  assert.equal(money.currency(), 'EUR');
  assert.equal(storage.data.get(KEY), 'EUR');
  unsubscribe(); unsubscribe();
  money.setCurrency('JPY');
  assert.equal(second, 1);
  assert.equal(state.changes, before + 2);
  assert.equal(typeof money.subscribe('not a function'), 'function');
  // The next visit starts in the remembered currency.
  assert.equal(createMoney({loadPrice: async () => null, loadRates: async () => null, storage}).currency(), 'JPY');
});

test('a corrupt or unknown stored preference is ignored, and storage that fails is survived', () => {
  const loaders = {loadPrice: async () => null, loadRates: async () => null};
  for (const stored of ['DOGE', 'eur', '{"code":"EUR"}', '', 'EUR\n', 'x'.repeat(5000), 123, {}, true]) {
    const storage = memoryStorage({[KEY]: stored});
    assert.equal(createMoney({...loaders, storage}).currency(), 'USD', String(stored));
    assert.equal(storage.data.has(KEY), false);                          // the bad entry is cleared
  }
  assert.equal(createMoney({...loaders, storage: memoryStorage({[KEY]: 'GBP'})}).currency(), 'GBP');
  assert.equal(createMoney({...loaders, storage: memoryStorage({'another:key': 'GBP'})}).currency(), 'USD');
  assert.equal(createMoney({...loaders, storage: memoryStorage({custom: 'CHF'}), storageKey: 'custom'}).currency(), 'CHF');
  const failing = {getItem() { throw Error('blocked'); }, setItem() { throw Error('full'); }, removeItem() { throw Error('blocked'); }};
  const money = createMoney({...loaders, storage: failing});
  assert.equal(money.currency(), 'USD');
  assert.equal(money.setCurrency('EUR'), true);
  assert.equal(money.currency(), 'EUR');
  assert.equal(createMoney({...loaders, storage: {}}).setCurrency('EUR'), true);
  assert.equal(createMoney(loaders).currency(), 'USD');
});

test('a failed price refresh keeps the last good price and says how old it is', async () => {
  const {money, state} = await ready();
  assert.equal(money.snapshot().priceStale, false);
  assert.equal(money.value(1000n * XRS).stale, false);
  state.clock = NOW + 10_000; state.price = Error('offline');
  const before = state.changes;
  await money.refresh();
  assert.equal(state.changes, before + 1);
  assert.deepEqual(money.snapshot(), {currency: 'USD', available: true, priceStale: true, priceObservedAtMs: NOW - 3000, ratesAsOf: '2026-11-30', ratesStale: false, usingFallbackUsd: false});
  assert.deepEqual(money.value(1000n * XRS), {text: '$14.23', code: 'USD', approximate: true, stale: true,
    title: 'Estimated from the XRS / xUSDC pool, last updated 13 secs ago. It may be out of date.'});
  assert.equal(money.unitPrice().title, 'Estimated from the XRS / xUSDC pool, last updated 13 secs ago. It may be out of date.');
  assert.equal(money.describe(), 'Estimated from the XRS / xUSDC pool, last updated 13 secs ago. It may be out of date.');
  // Still failing a minute later: the wording keeps up, so subscribers are told again.
  state.clock = NOW + 72_000; state.price = null;
  await money.refresh();
  assert.equal(state.changes, before + 2);
  assert.match(money.value(1000n * XRS).title, /last updated 1 min ago\. It may be out of date\.$/);
  // An unusable answer is a failure too, and never replaces the good price.
  state.price = quote({denominator: '0'});
  await money.refresh();
  assert.equal(money.value(1000n * XRS).text, '$14.23');
  assert.equal(money.snapshot().priceStale, true);
  // Recovery: a new quote is fresh again.
  state.price = quote({numerator: '2846', observedAtMs: String(NOW + 70_000), expiresAtMs: String(NOW + 85_000)});
  await money.refresh();
  assert.deepEqual(money.value(1000n * XRS), {text: '$28.46', code: 'USD', title: 'Estimated from the XRS / xUSDC pool.', approximate: true, stale: false});
  assert.equal(money.snapshot().priceObservedAtMs, NOW + 70_000);
});

test('a quote the node marks stale, an expired one, and an older one are all treated honestly', async () => {
  const marked = await ready({price: quote({stale: true, observedAtMs: String(NOW - 300_000), expiresAtMs: String(NOW - 285_000)})});
  assert.equal(marked.money.snapshot().priceStale, true);
  assert.equal(marked.money.value(1000n * XRS).stale, true);
  assert.equal(marked.money.value(1000n * XRS).title, 'Estimated from the XRS / xUSDC pool, last updated 5 mins ago. It may be out of date.');

  // No refresh has failed, but none has happened either: past expiry plus one poll it is out of date.
  const idle = await ready();
  idle.state.clock = NOW + 12_000 + 15_000 + 4_999;
  assert.equal(idle.money.snapshot().priceStale, false);
  idle.state.clock += 1;
  assert.equal(idle.money.snapshot().priceStale, true);
  assert.match(idle.money.value(XRS).title, /last updated 35 secs ago/);

  // The node's retained copy is older than the price on screen: keep ours, flag it.
  const {money, state} = await ready();
  state.price = quote({numerator: '9999', stale: true, observedAtMs: String(NOW - 60_000), expiresAtMs: String(NOW - 45_000)});
  await money.refresh();
  assert.equal(money.value(1000n * XRS).text, '$14.23');
  assert.equal(money.snapshot().priceObservedAtMs, NOW - 3000);
  assert.equal(money.snapshot().priceStale, true);
  // A live quote is taken as it comes, even if another server observed it a moment earlier.
  state.price = quote({numerator: '1500', observedAtMs: String(NOW - 5000), expiresAtMs: String(NOW + 10_000)});
  await money.refresh();
  assert.equal(money.value(1000n * XRS).text, '$15.00');
  assert.equal(money.snapshot().priceStale, false);
  // Numeric timestamps are accepted as well as digit strings.
  const numeric = await ready({price: quote({observedAtMs: NOW - 3000, expiresAtMs: NOW + 12_000})});
  assert.equal(numeric.money.snapshot().priceObservedAtMs, NOW - 3000);
});

test('a currency with no usable rate falls back to US dollars and says so', async () => {
  const {money, state} = await ready({table: rates({rates: {EUR: '0.91183', GBP: '0', CHF: 'n/a', CAD: -1.3, AUD: null, DOGE: '12'}})});
  money.setCurrency('GBP');
  assert.deepEqual(money.value(1000n * XRS), {text: '$14.23', code: 'USD', approximate: true, stale: false,
    title: 'Estimated from the XRS / xUSDC pool. Shown in US dollars because no GBP rate is available right now.'});
  assert.equal(money.snapshot().usingFallbackUsd, true);
  assert.equal(money.snapshot().currency, 'GBP');
  assert.equal(money.unitPrice().code, 'USD');
  assert.equal(money.fromUsdMicros('2871234560000', {compact: true}).text, '$2.87M');
  assert.match(money.describe(), /^Estimated from the XRS \/ xUSDC pool, updated just now\. Shown in US dollars because no GBP rate is available right now\.$/);
  for (const code of ['CHF', 'CAD', 'AUD', 'JPY']) { money.setCurrency(code); assert.equal(money.value(1000n * XRS).code, 'USD', code); assert.equal(money.snapshot().usingFallbackUsd, true); }
  money.setCurrency('EUR');
  assert.equal(money.value(1000n * XRS).code, 'EUR');
  assert.equal(money.snapshot().usingFallbackUsd, false);
  // The rate arrives later: subscribers are told and the value switches over.
  money.setCurrency('GBP');
  const before = state.changes;
  state.table = rates({rates: {GBP: '0.7874'}});
  await money.refresh();
  assert.equal(state.changes, before + 1);
  assert.equal(money.value(1000n * XRS).text, '£11.20');                 // 14.23 * 0.7874 = 11.204702
  assert.equal(money.snapshot().usingFallbackUsd, false);

  // No rate table at all (loader returns null, the wrong base, or junk).
  for (const table of [null, () => undefined, 'rates', [], {}, {base: 'EUR', rates: {EUR: '1'}}, {base: 'USD'}, {base: 'USD', rates: []}, {base: 'USD', rates: {DOGE: '1'}}, Error('offline')]) {
    const bare = await ready({table});
    bare.money.setCurrency('EUR');
    assert.equal(bare.money.value(1000n * XRS).text, '$14.23');
    assert.deepEqual(bare.money.snapshot(), {currency: 'EUR', available: true, priceStale: false, priceObservedAtMs: NOW - 3000, ratesAsOf: null, ratesStale: false, usingFallbackUsd: true});
  }
});

test('reference rates that fail to refresh are kept, dated, and flagged as possibly out of date', async () => {
  const {money, state} = await ready({price: quote({observedAtMs: String(NOW - 12_000)})});
  money.setCurrency('EUR');
  assert.equal(money.describe(), 'Estimated from the XRS / xUSDC pool, updated 12 secs ago. EUR uses the reference rate of Nov 30, 2026.');
  const before = state.changes;
  state.table = Error('offline');
  await money.refresh();
  assert.equal(state.changes, before + 1);
  assert.equal(money.snapshot().ratesStale, true);
  assert.equal(money.snapshot().ratesAsOf, '2026-11-30');
  assert.deepEqual(money.value(1000n * XRS), {text: '€12.98', code: 'EUR', approximate: true, stale: true,
    title: 'Estimated from the XRS / xUSDC pool. EUR uses the reference rate of Nov 30, 2026, which may be out of date.'});
  money.setCurrency('USD');
  assert.equal(money.value(1000n * XRS).stale, false);                   // dollars do not depend on the rates
  money.setCurrency('EUR');
  state.table = rates({asOf: '2026-12-01', stale: true, rates: {EUR: '0.9'}});
  await money.refresh();
  assert.match(money.describe(), /EUR uses the reference rate of Dec 1, 2026, which may be out of date\.$/);
  assert.equal(money.value(1000n * XRS).text, '€12.81');                 // 14.23 * 0.9 = 12.807
  // A date that is not a real day is not repeated to the reader.
  for (const asOf of ['2026-02-31', '30/11/2026', '', null, 20261130, '2026-11-30T00:00:00Z']) {
    state.table = rates({asOf});
    await money.refresh();
    assert.equal(money.snapshot().ratesAsOf, null);
    assert.equal(money.value(1000n * XRS).title, 'Estimated from the XRS / xUSDC pool. EUR uses a reference exchange rate.');
  }
});

test('refresh never rejects, whatever the loaders do', async () => {
  const hostile = {get numerator() { throw Error('trap'); }}, thenable = {then() { throw Error('bad thenable'); }};
  const cases = [
    {loadPrice: () => { throw Error('sync'); }, loadRates: () => { throw Error('sync'); }},
    {loadPrice: async () => { throw Error('async'); }, loadRates: () => Promise.reject(Error('async'))},
    {loadPrice: () => hostile, loadRates: () => ({base: 'USD', get rates() { throw Error('trap'); }})},
    {loadPrice: () => thenable, loadRates: () => thenable},
    {loadPrice: () => 42, loadRates: () => 'rates'},
    {loadPrice: null, loadRates: undefined},
    {},
  ];
  for (const loaders of cases) {
    const money = createMoney({...loaders, now: () => NOW});
    assert.equal(await money.refresh(), undefined);
    assert.equal(money.snapshot().available, false);
    assert.equal(money.value('1000000000'), null);
    assert.equal(money.describe(), 'No XRS price is available right now, so estimated values are not shown.');
  }
  assert.equal(await createMoney().refresh(), undefined);
  // One source failing does not hold back the other.
  const half = createMoney({loadPrice: async () => quote(), loadRates: () => { throw Error('offline'); }, now: () => NOW});
  await half.refresh();
  assert.equal(half.value(1000n * XRS).text, '$14.23');
  // A listener that throws during a refresh cannot make it reject either.
  half.subscribe(() => { throw Error('listener'); });
  half.setCurrency('EUR');
  assert.equal(await half.refresh(), undefined);
});

test('overlapping refreshes share one load per source', async () => {
  let releasePrice, releaseRates, priceCalls = 0, rateCalls = 0;
  const money = createMoney({now: () => NOW,
    loadPrice: () => { priceCalls++; return new Promise(resolve => { releasePrice = resolve; }); },
    loadRates: () => { rateCalls++; return new Promise(resolve => { releaseRates = resolve; }); }});
  const all = [money.refresh(), money.refresh(), money.refresh()];
  await settle();
  assert.deepEqual([priceCalls, rateCalls], [1, 1]);                     // both started, concurrently, once
  releaseRates(rates()); releasePrice(quote());
  await Promise.all(all);
  assert.equal(money.value(1000n * XRS).text, '$14.23');
  const later = money.refresh();
  assert.deepEqual([priceCalls, rateCalls], [2, 2]);                     // a later refresh loads again, at once
  releasePrice(quote()); releaseRates(rates());
  await later;
});

test('a loader that never answers is abandoned so a later refresh can succeed', async () => {
  let clock = NOW, calls = 0, releaseFirst;
  const money = createMoney({now: () => clock, loadRates: async () => rates(), loadTimeoutMs: 30_000,
    loadPrice: () => ++calls === 1 ? new Promise(resolve => { releaseFirst = resolve; }) : Promise.resolve(quote({observedAtMs: String(clock - 1000), expiresAtMs: String(clock + 14_000)}))});
  void money.refresh();
  await settle();
  clock += 29_999; void money.refresh(); await settle();
  assert.equal(calls, 1);                                                // still waiting on the first
  clock += 1; await money.refresh();
  assert.equal(calls, 2);
  assert.equal(money.snapshot().priceObservedAtMs, clock - 1000);
  // The abandoned call finally answers, with what would look like a newer price: it is ignored.
  releaseFirst(quote({numerator: '1', observedAtMs: String(clock + 500), expiresAtMs: String(clock + 15_000)}));
  await settle();
  assert.equal(money.snapshot().priceObservedAtMs, clock - 1000);
  assert.equal(money.value(1000n * XRS).text, '$14.23');
});

test('subscribers hear about real changes only', async () => {
  const {money, state} = harness();
  await money.refresh();
  assert.equal(state.changes, 2);                                        // price arrived, rates arrived
  await money.refresh();
  assert.equal(state.changes, 2);                                        // identical answers: nothing to repaint
  state.price = quote({numerator: '1500', observedAtMs: String(NOW - 1000)});
  await money.refresh();
  assert.equal(state.changes, 3);
  state.table = rates({rates: {EUR: '0.92'}});
  await money.refresh();
  assert.equal(state.changes, 4);
  const first = harness({price: null, table: null});
  await first.money.refresh(); await first.money.refresh();
  assert.equal(first.state.changes, 0);                                  // unavailable before, unavailable after
});

test('polling refreshes on its two schedules, pauses while the tab is hidden, and catches up on return', async () => {
  const timers = fakeTimers(), page = fakeDocument();
  const {money, state} = harness({setInterval: timers.setInterval, clearInterval: timers.clearInterval, document: page});
  money.start(); money.start();                                          // starting twice schedules once
  await settle();
  assert.deepEqual(timers.intervals(), [15_000, 1_800_000]);
  assert.equal(page.handlers.size, 1);
  assert.deepEqual([state.priceCalls, state.rateCalls], [1, 1]);         // values are there straight away
  assert.equal(money.value(1000n * XRS).text, '$14.23');

  state.clock += 15_000; timers.fire(15_000); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [2, 1]);
  state.clock += 1_800_000; timers.fire(1_800_000); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [2, 2]);

  page.setHidden(true); await settle();
  for (let i = 0; i < 5; i++) { state.clock += 15_000; timers.fire(15_000); }
  await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [2, 2]);         // nothing is fetched for a tab nobody sees

  state.price = quote({numerator: '2846', observedAtMs: String(state.clock - 2000), expiresAtMs: String(state.clock + 13_000)});
  page.setHidden(false); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [3, 2]);         // one price refresh; rates were not due
  assert.equal(money.value(1000n * XRS).text, '$28.46');

  // Away long enough to miss a rates poll: both are refreshed on return.
  page.setHidden(true);
  state.clock += 1_800_000; timers.fire(1_800_000); timers.fire(15_000); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [3, 2]);
  page.setHidden(false); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [4, 3]);

  money.stop(); money.stop();
  assert.deepEqual(timers.intervals(), []);
  assert.equal(page.handlers.size, 0);
  page.setHidden(false); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [4, 3]);
  money.start(); await settle();                                         // can be started again
  assert.deepEqual(timers.intervals(), [15_000, 1_800_000]);
  assert.deepEqual([state.priceCalls, state.rateCalls], [4, 3]);         // both were loaded a moment ago: no repeat
  money.stop();
  state.clock += 15_000; money.start(); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [5, 3]);         // the price is due again, the rates are not
  money.stop();
});

test('starting after an awaited refresh does not load everything twice', async () => {
  const timers = fakeTimers();
  const {money, state} = await ready({setInterval: timers.setInterval, clearInterval: timers.clearInterval});
  money.start(); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [1, 1]);
  money.stop();
  // Not awaited: the two calls share the loads that are already in flight.
  const other = harness({setInterval: timers.setInterval, clearInterval: timers.clearInterval});
  void other.money.refresh(); other.money.start(); await settle();
  assert.deepEqual([other.state.priceCalls, other.state.rateCalls], [1, 1]);
  other.money.stop();
});

test('rates that fail to load are retried within a minute, not at the next half-hour poll', async () => {
  const timers = fakeTimers(), page = fakeDocument();
  const {money, state} = harness({table: Error('offline'), setInterval: timers.setInterval, clearInterval: timers.clearInterval, document: page});
  money.setCurrency('EUR');
  money.start(); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [1, 1]);
  assert.equal(money.value(1000n * XRS).code, 'USD');
  for (let i = 0; i < 3; i++) { state.clock += 15_000; timers.fire(15_000); await settle(); }
  assert.deepEqual([state.priceCalls, state.rateCalls], [4, 1]);         // 45 seconds: too soon to ask again
  state.table = rates();
  state.clock += 15_000; timers.fire(15_000); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [5, 2]);
  assert.equal(money.value(1000n * XRS).code, 'EUR');
  for (let i = 0; i < 8; i++) { state.clock += 15_000; timers.fire(15_000); await settle(); }
  assert.deepEqual([state.priceCalls, state.rateCalls], [13, 2]);        // good rates go back to the slow schedule
  // A later failure keeps the rates on screen and retries soon, including on return to the tab.
  state.table = Error('offline');
  state.clock += 1_800_000; timers.fire(1_800_000); await settle();
  assert.equal(state.rateCalls, 3);
  assert.equal(money.snapshot().ratesStale, true);
  page.setHidden(true); state.clock += 30_000; page.setHidden(false); await settle();
  assert.equal(state.rateCalls, 3);
  page.setHidden(true); state.clock += 30_000; state.table = rates(); page.setHidden(false); await settle();
  assert.equal(state.rateCalls, 4);
  assert.equal(money.snapshot().ratesStale, false);
  money.stop();
});

test('rates the source itself marks out of date are asked for again within a minute', async () => {
  // The rates client answers a failed request with its last good copy, marked stale. That is
  // not a fresh answer, so it must not put the next attempt half an hour away.
  const timers = fakeTimers(), page = fakeDocument();
  const {money, state} = harness({table: rates({asOf: '2026-11-28', stale: true}), setInterval: timers.setInterval, clearInterval: timers.clearInterval, document: page});
  state.price = () => quote({observedAtMs: String(state.clock - 3000), expiresAtMs: String(state.clock + 12_000)});   // the price itself stays current
  money.setCurrency('EUR');
  money.start(); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [1, 1]);
  assert.equal(money.snapshot().ratesStale, true);
  assert.equal(money.value(1000n * XRS).title, 'Estimated from the XRS / xUSDC pool. EUR uses the reference rate of Nov 28, 2026, which may be out of date.');
  assert.equal(money.value(1000n * XRS).code, 'EUR');                    // the kept rate is still used, and flagged
  assert.equal(money.value(1000n * XRS).stale, true);
  for (let i = 0; i < 3; i++) { state.clock += 15_000; timers.fire(15_000); await settle(); }
  assert.equal(state.rateCalls, 1);                                      // 45 seconds: too soon to ask again
  state.clock += 15_000; timers.fire(15_000); await settle();
  assert.equal(state.rateCalls, 2);                                      // still out of date: asked again, kept
  assert.equal(money.snapshot().ratesStale, true);
  // Coming back to the tab a minute later asks again too, and this time the answer is current.
  page.setHidden(true); state.clock += 60_000; state.table = rates(); page.setHidden(false); await settle();
  assert.equal(state.rateCalls, 3);
  assert.equal(money.snapshot().ratesStale, false);
  assert.equal(money.value(1000n * XRS).stale, false);
  assert.equal(money.value(1000n * XRS).title, 'Estimated from the XRS / xUSDC pool. EUR uses the reference rate of Nov 30, 2026.');
  for (let i = 0; i < 8; i++) { state.clock += 15_000; timers.fire(15_000); await settle(); }
  assert.equal(state.rateCalls, 3);                                      // current rates go back to the slow schedule
  money.stop();
});

test('each subscription is its own: the same listener twice, and one removed while listeners are being told', async () => {
  const {money} = await ready();
  let twice = 0;
  const listener = () => { twice++; };
  const first = money.subscribe(listener), second = money.subscribe(listener);
  money.setCurrency('EUR');
  assert.equal(twice, 2);
  first(); first();                                                      // removing one (even twice) leaves the other
  money.setCurrency('JPY');
  assert.equal(twice, 3);
  second();
  money.setCurrency('GBP');
  assert.equal(twice, 3);
  // A listener that has been removed is not called, even if the removal happens mid-notification.
  const heard = [];
  let stopLater = () => {};
  money.subscribe(() => { heard.push('early'); stopLater(); });
  stopLater = money.subscribe(() => { heard.push('late'); });
  money.setCurrency('CHF');
  assert.deepEqual(heard, ['early']);
  // One added mid-notification waits for the next change.
  let added = 0, once = false;
  money.subscribe(() => { if (!once) { once = true; money.subscribe(() => { added++; }); } });
  money.setCurrency('USD');
  assert.equal(added, 0);
  money.setCurrency('EUR');
  assert.equal(added, 1);
});

test('start never throws: a timer that cannot be set, or an interval too long for one, is survived', async () => {
  const broken = harness({setInterval: () => { throw Error('no timers here'); }, clearInterval: () => { throw Error('no timers here'); }, document: fakeDocument()});
  assert.doesNotThrow(() => broken.money.start());
  await settle();
  assert.deepEqual([broken.state.priceCalls, broken.state.rateCalls], [1, 1]);   // values still load once
  assert.equal(broken.money.value(1000n * XRS).text, '$14.23');
  assert.doesNotThrow(() => broken.money.stop());
  // The second timer fails: the first must not be left running.
  const live = new Set();
  let made = 0;
  const half = harness({setInterval: () => { if (++made === 2) throw Error('no more timers'); live.add(made); return made; }, clearInterval: id => { live.delete(id); }});
  assert.doesNotThrow(() => half.money.start());
  assert.equal(live.size, 0);
  half.money.stop();
  // A page object that cannot be read is treated as a visible one.
  const timersFor = fakeTimers();
  const odd = harness({setInterval: timersFor.setInterval, clearInterval: timersFor.clearInterval, document: {get hidden() { throw Error('detached'); }}});
  odd.money.start(); await settle();
  assert.doesNotThrow(() => timersFor.fire(15_000));
  await settle();
  assert.equal(odd.state.priceCalls, 2);
  odd.money.stop();
  // A delay above 2^31-1 ms makes a real timer fire at once, over and over. It is capped instead.
  const timers = fakeTimers();
  const long = harness({setInterval: timers.setInterval, clearInterval: timers.clearInterval, priceIntervalMs: 1e13, ratesIntervalMs: 1e13});
  long.money.start();
  assert.deepEqual(timers.intervals(), [2_147_483_647, 2_147_483_647]);
  long.money.stop();
});

test('polling honours custom intervals and works without a document', async () => {
  const timers = fakeTimers();
  const {money, state} = harness({setInterval: timers.setInterval, clearInterval: timers.clearInterval, priceIntervalMs: 5000, ratesIntervalMs: 60_000});
  money.start(); await settle();
  assert.deepEqual(timers.intervals(), [5000, 60_000]);
  timers.fire(5000); timers.fire(60_000); await settle();
  assert.deepEqual([state.priceCalls, state.rateCalls], [2, 2]);
  money.stop();
  const odd = harness({setInterval: timers.setInterval, clearInterval: timers.clearInterval, priceIntervalMs: 0, ratesIntervalMs: NaN});
  odd.money.start();
  assert.deepEqual(timers.intervals(), [15_000, 1_800_000]);             // nonsense intervals fall back to the defaults
  odd.money.stop();
});

test('the node adapter plugs in as the price loader: live, retained through an outage, absent on Testnet', async () => {
  const at = 1795561609448, stored = new Map(), headers = {'x-xeris-network': 'mainnet', 'x-xeris-chain-id': 'xeris-mainnet-v4'};
  const cacheStorage = {getItem: key => stored.has(key) ? stored.get(key) : null, setItem: (key, value) => { stored.set(key, String(value)); }, removeItem: key => { stored.delete(key); }};
  const feed = {schema_version: '2', chain_id: 'xeris-mainnet-v4', status: 'ready', observed_at_ms: String(at), expires_at_ms: String(at + 20_000),
    market: {token_id: 'native_xrs', decimals: '9', quote_token_id: 'xeris_usdc', quote_decimals: '6', price_pool_id: 'xrs-xusdc-mainnet-v1', price_basis: 'pool_spot',
      price_quote_raw_numerator: '20101886', price_xrs_raw_denominator: '1412242079735'}};
  let clock = at, offline = false;
  const fetchImpl = async url => {
    if (offline) throw new TypeError('Synthetic outage');
    if (url.endsWith('/identity/checkpoint')) return new Response(JSON.stringify({success: true, data: {slot: 27201, hash: '0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3'}}), {headers});
    if (url.endsWith('/market/supply')) return new Response(JSON.stringify(feed), {headers});
    throw new Error('Unexpected route');
  };
  const api = createExplorerAPI('mainnet', {cacheStorage, fetchImpl, now: () => clock});
  const money = createMoney({loadPrice: () => api.accountPrice(), loadRates: async () => rates(), now: () => clock});
  await money.refresh();
  assert.equal(money.value('198999000000').text, '$2.83');
  assert.equal(money.value('200165828090408815').text, '$2,849,164.97');
  assert.equal(money.value('96000000').text, '<$0.01');
  assert.equal(money.unitPrice().text, '$0.01423');
  assert.equal(money.snapshot().priceStale, false);
  // The node cannot be reached: its adapter hands back the last verified quote, marked stale.
  offline = true; clock = at + 600_000;
  await money.refresh();
  assert.equal(money.value('198999000000').text, '$2.83');
  assert.equal(money.value('198999000000').stale, true);
  assert.equal(money.value('198999000000').title, 'Estimated from the XRS / xUSDC pool, last updated 10 mins ago. It may be out of date.');
  // Testnet has no market feed at all.
  const testnet = createMoney({loadPrice: () => createExplorerAPI('testnet', {cacheStorage: null, fetchImpl}).accountPrice(), loadRates: async () => rates(), now: () => clock});
  await testnet.refresh();
  assert.equal(testnet.snapshot().available, false);
  assert.equal(testnet.value('198999000000'), null);
});

test('the rates client plugs in as the rate loader: its kept copy is used, flagged, and replaced within a minute', async () => {
  const timers = fakeTimers(), stored = memoryStorage({'xeris:explorer:rates:v1':
    JSON.stringify({base: 'USD', as_of: '2026-11-28', rates: {EUR: '0.9'}, observed_at_ms: NOW - 2 * 86_400_000, stale: false})});
  let clock = NOW, offline = true, requests = 0;
  const fetchImpl = async () => {
    requests++;
    if (offline) throw new TypeError('Synthetic outage');
    return new Response(JSON.stringify({base: 'USD', as_of: '2026-11-30', rates: {EUR: '0.91183'}, observed_at_ms: clock - 1000, stale: false}), {headers: {'content-type': 'application/json'}});
  };
  const client = createRatesClient({fetchImpl, storage: stored, now: () => clock});
  const money = createMoney({loadPrice: async () => quote({observedAtMs: String(clock - 3000), expiresAtMs: String(clock + 12_000)}), loadRates: () => client.load(),
    now: () => clock, setInterval: timers.setInterval, clearInterval: timers.clearInterval});
  money.setCurrency('EUR');
  money.start(); await settle(12);
  // The first request fails: the copy kept from two days ago is used and says so.
  assert.equal(requests, 1);
  assert.deepEqual(money.value(1000n * XRS), {text: '€12.81', code: 'EUR', approximate: true, stale: true,
    title: 'Estimated from the XRS / xUSDC pool. EUR uses the reference rate of Nov 28, 2026, which may be out of date.'});
  // The connection is back a moment later. The reader is not left on old rates until the half-hour poll.
  offline = false;
  for (let i = 0; i < 4; i++) { clock += 15_000; timers.fire(15_000); await settle(12); }
  assert.equal(requests, 2);
  assert.deepEqual(money.value(1000n * XRS), {text: '€12.98', code: 'EUR', approximate: true, stale: false,
    title: 'Estimated from the XRS / xUSDC pool. EUR uses the reference rate of Nov 30, 2026.'});
  for (let i = 0; i < 8; i++) { clock += 15_000; timers.fire(15_000); await settle(12); }
  assert.equal(requests, 2);
  money.stop();
});

// A tiny stand-in for React: function components, useState and useEffect only.
function stubReact() {
  let current = null, cursor = 0;
  const React = {
    createElement: (type, props, ...children) => ({type, props: props || {}, children}),
    useState(initial) {
      const owner = current, slot = cursor++;
      if (owner.hooks.length <= slot) owner.hooks.push(initial);
      return [owner.hooks[slot], next => { if (!Object.is(owner.hooks[slot], next)) { owner.hooks[slot] = next; owner.root.dirty = true; } }];
    },
    useEffect(effect) {
      const owner = current, slot = cursor++;
      if (owner.hooks.length <= slot) { owner.hooks.push(null); owner.root.effects.push(effect); }
    },
  };
  function mount(element, {deferEffects = false} = {}) {
    const root = {dirty: false, effects: [], cleanups: [], instances: new Map(), renders: 0, tree: null};
    const expand = (node, path) => {
      if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}.${index}`));
      if (node === null || typeof node !== 'object') return node;
      if (typeof node.type === 'function') {
        if (!root.instances.has(path)) root.instances.set(path, {hooks: [], root});
        current = root.instances.get(path); cursor = 0; root.renders++;
        return expand(node.type(node.props), `${path}>`);
      }
      return {type: node.type, props: node.props, children: node.children.map((child, index) => expand(child, `${path}.${index}`))};
    };
    const paint = () => { root.dirty = false; root.tree = expand(element, 'root'); };
    const runEffects = () => { for (const effect of root.effects.splice(0)) { const cleanup = effect(); if (typeof cleanup === 'function') root.cleanups.push(cleanup); } };
    paint();
    if (!deferEffects) runEffects();
    return {get tree() { return root.tree; }, get renders() { return root.renders; }, get dirty() { return root.dirty; }, runEffects,
      flush() { if (!root.dirty) return false; paint(); runEffects(); return true; },
      unmount() { for (const cleanup of root.cleanups.splice(0)) cleanup(); }};
  }
  return {React, mount};
}
const textOf = node => node === null || node === undefined ? '' : typeof node === 'object' ? (Array.isArray(node) ? node : node.children).map(textOf).join('') : String(node);

test('Fiat renders an estimate and repaints when the currency or the price changes', async () => {
  const {money, state} = await ready();
  const {React, mount} = stubReact(), {Fiat, useMoney} = createMoneyViews(React, money);
  const view = mount(React.createElement(Fiat, {raw: String(1000n * XRS)}));
  assert.deepEqual(view.tree, {type: 'span', props: {className: 'fiat', title: 'Estimated from the XRS / xUSDC pool.', 'data-currency': 'USD'}, children: ['$14.23']});
  assert.equal(view.flush(), false);                                     // nothing changed, nothing to repaint

  money.setCurrency('EUR');
  assert.equal(view.flush(), true);
  assert.deepEqual(view.tree, {type: 'span', children: ['€12.98'],
    props: {className: 'fiat', title: 'Estimated from the XRS / xUSDC pool. EUR uses the reference rate of Nov 30, 2026.', 'data-currency': 'EUR'}});

  state.price = quote({numerator: '2846', observedAtMs: String(NOW - 1000)});
  await money.refresh();
  assert.equal(view.flush(), true);
  assert.equal(textOf(view.tree), '€25.95');                           // 28.46 * 0.91183 = 25.9506818

  // An out-of-date price is still shown, with a cue the styles can pick up.
  state.clock = NOW + 10_000; state.price = Error('offline');
  await money.refresh();
  assert.equal(view.flush(), true);
  assert.equal(view.tree.props['data-stale'], 'true');
  assert.match(view.tree.props.title, /last updated 11 secs ago\. It may be out of date\./);

  // After unmount the component no longer listens.
  const renders = view.renders;
  view.unmount();
  money.setCurrency('JPY');
  assert.equal(view.dirty, false);
  assert.equal(view.flush(), false);
  assert.equal(view.renders, renders);

  // useMoney hands back the service itself.
  let seen = null;
  mount(React.createElement(() => { seen = useMoney(); return null; }, null));
  assert.equal(seen, money);
});

test('Fiat shows its fallback while there is no estimate, and appears when a price arrives', async () => {
  const {money, state} = await ready({price: null});
  const {React, mount} = stubReact(), {Fiat} = createMoneyViews(React, money);
  const empty = mount(React.createElement(Fiat, {raw: '1000000000000'}));
  assert.equal(empty.tree, null);
  const dashed = mount(React.createElement(Fiat, {raw: '1000000000000', fallback: '—'}));
  assert.equal(dashed.tree, '—');
  state.price = quote();
  await money.refresh();
  assert.equal(empty.flush(), true); assert.equal(dashed.flush(), true);
  assert.equal(textOf(empty.tree), '$14.23');
  assert.equal(textOf(dashed.tree), '$14.23');
  // Bad amounts are simply unavailable; they never throw out of render.
  for (const raw of [undefined, null, 'abc', -5, 1.5, {}]) assert.equal(mount(React.createElement(Fiat, {raw, fallback: 'n/a'})).tree, 'n/a');
});

test('Fiat options: node-stated dollar amounts, compact, class names, prefixes and tiny values', async () => {
  const {money} = await ready();
  const {React, mount} = stubReact(), {Fiat} = createMoneyViews(React, money);
  const h = React.createElement, shown = props => mount(h(Fiat, props)).tree;
  assert.deepEqual(shown({usdMicros: '2871234560000', compact: true, prefix: '', className: 'stat-value'}),
    {type: 'span', props: {className: 'fiat stat-value', title: 'Estimated from the XRS / xUSDC pool.', 'data-currency': 'USD'}, children: ['$2.87M']});
  assert.equal(textOf(shown({usdMicros: 2_871_234_560_000n})), '$2,871,234.56');
  assert.equal(textOf(shown({usdMicros: '287123456', decimals: 2, compact: true})), '$2.87M');
  assert.equal(textOf(shown({raw: U64, compact: true})), '$262.50M');
  assert.equal(textOf(shown({raw: '1000000000000', prefix: 'about '})), 'about $14.23');
  assert.equal(textOf(shown({raw: '1'})), '<$0.01');                      // "≈ <$0.01" would say "roughly" twice
  assert.equal(textOf(shown({raw: '1', prefix: 'Value: '})), 'Value: <$0.01');
  assert.equal(textOf(shown({raw: '0'})), '$0.00');
  assert.equal(shown({raw: '1000000000000', className: 42, prefix: null}).props.className, 'fiat');
  assert.equal(textOf(shown({raw: '1000000000000', className: 42, prefix: null})), '$14.23');
  assert.equal(shown({usdMicros: 'not a number', fallback: 'n/a'}), 'n/a');
});

test('XrsWithFiat keeps the XRS amount first and the estimate secondary', async () => {
  const {money} = await ready();
  const {React, mount} = stubReact(), {XrsWithFiat} = createMoneyViews(React, money);
  const view = mount(React.createElement(XrsWithFiat, {raw: '1000000000000', text: '1,000 XRS'}));
  assert.deepEqual(view.tree, {type: 'span', props: {className: 'xrs-with-fiat'}, children: [
    {type: 'span', props: {className: 'xrs-amount'}, children: ['1,000 XRS']}, ' ',
    {type: 'span', props: {className: 'fiat fiat-secondary', title: 'Estimated from the XRS / xUSDC pool.', 'data-currency': 'USD'}, children: ['$14.23']}]});
  assert.equal(textOf(view.tree), '1,000 XRS $14.23');
  money.setCurrency('JPY');
  assert.equal(view.flush(), true);
  assert.equal(textOf(view.tree), '1,000 XRS ¥2,128');
  assert.equal(mount(React.createElement(XrsWithFiat, {raw: '1000000000000', text: '1,000 XRS', className: 'stacked'})).tree.props.className, 'xrs-with-fiat stacked');
  // With no price (Testnet) the amount stands alone.
  const none = await ready({price: null});
  const testnet = stubReact(), views = createMoneyViews(testnet.React, none.money);
  assert.equal(textOf(testnet.mount(testnet.React.createElement(views.XrsWithFiat, {raw: '1000000000000', text: '1,000 XRS'})).tree).trim(), '1,000 XRS');
});

test('a change that lands between render and subscription is not missed, and many values share one subscription', async () => {
  const {money} = await ready();
  let subscriptions = 0;
  const counted = {...money, subscribe: listener => { subscriptions++; return money.subscribe(listener); }};
  const {React, mount} = stubReact(), {Fiat} = createMoneyViews(React, counted);
  const late = mount(React.createElement(Fiat, {raw: '1000000000000'}), {deferEffects: true});
  assert.equal(textOf(late.tree), '$14.23');
  money.setCurrency('EUR');                                              // rendered, but not yet listening
  late.runEffects();
  assert.equal(late.flush(), true);
  assert.equal(textOf(late.tree), '€12.98');
  const rows = Array.from({length: 50}, (_, index) => mount(React.createElement(Fiat, {raw: String(BigInt(index + 1) * XRS)})));
  money.setCurrency('JPY');
  for (const row of rows) assert.equal(row.flush(), true);
  assert.equal(textOf(rows[49].tree), '¥106');                         // 50 XRS = $0.7115; * 149.52 = 106.38
  assert.equal(subscriptions, 1);
  // Asking for the views again (say, from a render path) gives the same components and no new subscription.
  const again = createMoneyViews(React, counted);
  assert.equal(again.Fiat, Fiat);
  assert.equal(subscriptions, 1);
  assert.notEqual(createMoneyViews(stubReact().React, counted).Fiat, Fiat);
  assert.equal(subscriptions, 2);
});

test('a value that stops listening while the others are being told is not updated afterwards', async () => {
  const {money} = await ready();
  // Two components driven by hand: updating the first unmounts the second.
  const updates = [0, 0], cleanups = [];
  const React = {createElement: () => null,
    useState: initial => { const index = cleanups.length; return [initial, () => { updates[index]++; if (index === 0) cleanups[1](); }]; },
    useEffect: effect => { cleanups.push(effect()); }};
  const {useMoney} = createMoneyViews(React, money);
  useMoney(); useMoney();
  money.setCurrency('EUR');
  assert.deepEqual(updates, [1, 0]);
  money.setCurrency('JPY');
  assert.deepEqual(updates, [2, 0]);
  cleanups[0]();
  money.setCurrency('USD');
  assert.deepEqual(updates, [2, 0]);
});

test('the views render text only and the styles use only the shared colour tokens', async () => {
  const [views, service, css] = await Promise.all(['../src/money-views.mjs', '../src/money.mjs', '../src/styles/20-money.css'].map(path => readFile(new URL(path, import.meta.url), 'utf8')));
  for (const source of [views, service]) assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|fetch\(|XMLHttpRequest|https?:\/\//);
  const allowed = new Set(['--x-bg', '--x-bg-elevated', '--x-bg-inset', '--x-bg-table', '--x-bg-hover', '--x-border', '--x-border-soft', '--x-text', '--x-text-body', '--x-text-dim',
    '--x-text-faint', '--x-accent', '--x-brand', '--x-brand-hover', '--x-on-brand', '--x-positive', '--x-positive-bg', '--x-positive-border', '--x-negative', '--x-negative-bg',
    '--x-negative-border', '--x-warning', '--x-focus', '--x-shadow']);
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const used = [...rules.matchAll(/var\((--[a-z0-9-]+)/g)].map(match => match[1]);
  assert.ok(used.length > 0);
  for (const name of used) assert.ok(allowed.has(name), name);
  assert.doesNotMatch(rules, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|url\(|@import|!important|animation|transition/i);
  for (const colour of [...rules.matchAll(/(?:^|[;{])\s*(?:color|background(?:-color)?|border(?:-[a-z]+)?-color|text-decoration-color|outline-color|fill|stroke)\s*:\s*([^;}]+)/g)])
    assert.match(colour[1].trim(), /^var\(--x-[a-z-]+\)$/, colour[0]);
  for (const selector of ['.fiat{', '.fiat-secondary{', '.xrs-with-fiat']) assert.ok(rules.includes(selector), selector);
  assert.match(rules, /\.fiat\{[^}]*tabular-nums/);
  assert.match(rules, /\.fiat-secondary\{[^}]*color:var\(--x-text-dim\)/);
});

test('US dollars show the plain dollar sign in every language', () => {
  for (const locale of ['en-US', 'es-ES', 'pt-BR', 'fr-FR', 'de-DE', 'zh-CN', 'ja-JP', 'ko-KR', 'ru-RU', 'hi-IN', 'id-ID', 'vi-VN', 'tr-TR', 'it-IT']) {
    const text = formatMoney(2_850_000n, 'USD', {locale});
    assert.match(text, /\$/, locale); assert.doesNotMatch(text, /US\$|USD|\$US/, locale);
  }
  assert.equal(formatMoney(2_850_000n, 'USD', {locale: 'en-US'}), '$2.85');
  // Other dollar currencies keep their own distinguishing symbol.
  assert.match(formatMoney(2_850_000n, 'CAD', {locale: 'en-US'}), /CA\$/);
});

test('a first price that could not be read is asked for again shortly, and only then', async () => {
  const waits = [], timers = [];
  const options = {setInterval: () => 1, clearInterval: () => {}, clearTimeout: () => {},
    setTimeout: (run, ms) => { waits.push(ms); timers.push(run); return timers.length; }};
  // The read fails twice, then answers.
  const failing = harness({price: new Error('busy'), ...options});
  failing.money.start(); await failing.money.refresh();
  assert.equal(failing.money.unitPrice(), null); assert.deepEqual(waits, [2_000]);
  timers.shift()(); await failing.money.refresh();
  assert.deepEqual(waits, [2_000, 5_000], 'the second wait is longer');
  failing.state.price = quote();
  timers.shift()(); await failing.money.refresh();
  assert.ok(failing.money.unitPrice()?.text, 'the price is on the page well before the next poll');
  assert.equal(timers.length, 0, 'nothing more is waiting once a price is there');
  failing.money.stop();

  // A network with no price is not a failure: nothing is asked again early.
  waits.length = 0;
  const none = harness({price: null, ...options});
  none.money.start(); await none.money.refresh();
  assert.deepEqual(waits, []);
  none.money.stop();

  // A price that fails later keeps the one on screen and waits for the ordinary poll.
  const later = harness(options);
  later.money.start(); await later.money.refresh();
  later.state.price = new Error('busy'); later.state.clock += 20_000;
  await later.money.refresh();
  assert.deepEqual(waits, []); assert.ok(later.money.unitPrice()?.text);
  later.money.stop();
});

// ---- A token valued through its own pool (token-value.mjs hands over the exact ratio) ----

const VIA_XRS = {pool: 'lp_mvmnt_764612_xrs_pool', quote: 'xrs_native'}, VIA_USDC = {pool: 'abc_usdc_pool', quote: 'xeris_usdc'};

test('a ratio in wXRS goes through the XRS price, rounded once, and names both pools', async () => {
  const {money} = await ready();
  // 1 MVMNT = 0.001204 wXRS, at $0.01423 per XRS = $0.00001713292.
  assert.deepEqual(money.fromRatio(1204n, 1_000_000n, {via: VIA_XRS, minSignificant: 4}), {text: '$0.00001713', code: 'USD', approximate: true, stale: false,
    title: 'Estimated from the pool lp_mvmnt_764612_xrs_pool and the XRS / xUSDC pool.'});
  // Digit text works as well as bigints; 1,000 wXRS is the same as 1,000 XRS.
  assert.equal(money.fromRatio('1000', '1', {via: VIA_XRS}).text, money.value(1000n * XRS).text);
  assert.equal(money.fromRatio(2n, 3n, {via: VIA_XRS, compact: true}).text, '<$0.01');
});

test('a token value is rounded once: $0.000014449 to three digits is $0.0000144, not $0.0000145', async () => {
  const {money} = await ready();
  assert.equal(money.fromRatio(14_449n, 1_000_000_000n, {via: VIA_USDC, minSignificant: 3}).text, '$0.0000144');
});

test('a ratio in xUSDC is dollars, and its sentence names only its own pool', async () => {
  const {money} = await ready();
  assert.deepEqual(money.fromRatio(5n, 2n, {via: VIA_USDC}), {text: '$2.50', code: 'USD', approximate: true, stale: false, title: 'Estimated from the pool abc_usdc_pool.'});
  assert.equal(money.provenance({via: VIA_USDC}), 'Estimated from the pool abc_usdc_pool.');
  assert.equal(money.provenance({via: VIA_USDC, withAge: true}), 'Estimated from the pool abc_usdc_pool.');
});

test('a token value follows the currency switch, in one spelling with the reference rate', async () => {
  const {money} = await ready();
  money.setCurrency('EUR');
  // 2.5 * 0.91183 = 2.279575.
  assert.deepEqual(money.fromRatio(5n, 2n, {via: VIA_USDC}), {text: '€2.28', code: 'EUR', approximate: true, stale: false,
    title: 'Estimated from the pool abc_usdc_pool. EUR uses the reference rate of Nov 30, 2026.'});
  assert.equal(money.fromRatio(1000n, 1n, {via: VIA_XRS}).title,
    'Estimated from the pool lp_mvmnt_764612_xrs_pool and the XRS / xUSDC pool. EUR uses the reference rate of Nov 30, 2026.');
  assert.equal(money.provenance({via: VIA_XRS, withAge: true}),
    'Estimated from the pool lp_mvmnt_764612_xrs_pool and the XRS / xUSDC pool, updated just now. EUR uses the reference rate of Nov 30, 2026.');
  assert.equal(money.provenance(), 'Estimated from the XRS / xUSDC pool. EUR uses the reference rate of Nov 30, 2026.');
  money.setCurrency('GBP');
  assert.equal(money.fromRatio(5n, 2n, {via: VIA_USDC}).title, 'Estimated from the pool abc_usdc_pool. Shown in US dollars because no GBP rate is available right now.');
});

test('no token value without a price, with an out-of-date price, or without a well-formed via', async () => {
  const none = await ready({price: null});
  assert.equal(none.money.fromRatio(5n, 2n, {via: VIA_USDC}), null);
  assert.equal(none.money.provenance({via: VIA_XRS}), null);
  assert.equal(none.money.xrsQuote(), null);

  const {money, state} = await ready();
  assert.deepEqual(money.xrsQuote(), {numerator: '1423', denominator: '100000000'});
  for (const via of [undefined, null, {}, {pool: 'a b', quote: 'xrs_native'}, {pool: 'p', quote: 'abc_1'}, {pool: 'x'.repeat(129), quote: 'xeris_usdc'}, 'p'])
    assert.equal(money.fromRatio(5n, 2n, {via}), null, JSON.stringify(via));
  assert.equal(money.provenance({via: {pool: 'a b', quote: 'xrs_native'}}), null);
  for (const [n, d] of [[5n, 0n], [-1n, 2n], [1.5, 2n], ['1e3', '1'], [5n, null]]) assert.equal(money.fromRatio(n, d, {via: VIA_USDC}), null, `${n}/${d}`);

  // The XRS price goes out of date: plain XRS values stay, marked; token values go, so only pool terms show.
  state.clock = NOW + 10_000; state.price = Error('offline');
  await money.refresh();
  assert.equal(money.value(1000n * XRS).stale, true);
  assert.equal(money.fromRatio(1000n, 1n, {via: VIA_XRS}), null);
  assert.equal(money.fromRatio(5n, 2n, {via: VIA_USDC}), null);
  // Its size can still be measured against the floor.
  assert.deepEqual(money.xrsQuote(), {numerator: '1423', denominator: '100000000'});
});

test('Fiat values a token through its pool from a ratio or a raw quote amount, and repaints on a currency switch', async () => {
  const {money} = await ready();
  const {React, mount} = stubReact(), {Fiat} = createMoneyViews(React, money);
  const unit = mount(React.createElement(Fiat, {via: VIA_XRS, ratio: {n: 1204n, d: 1_000_000n}, minSignificant: 4}));
  assert.deepEqual(unit.tree, {type: 'span', children: ['$0.00001713'],
    props: {className: 'fiat', title: 'Estimated from the pool lp_mvmnt_764612_xrs_pool and the XRS / xUSDC pool.', 'data-currency': 'USD'}});
  // A sale value arrives in the quote token's raw units: 2,500,000 raw xUSDC is $2.50.
  const sale = mount(React.createElement(Fiat, {via: VIA_USDC, raw: '2500000', className: 'fiat-secondary'}));
  assert.deepEqual(sale.tree, {type: 'span', children: ['$2.50'], props: {className: 'fiat fiat-secondary', title: 'Estimated from the pool abc_usdc_pool.', 'data-currency': 'USD'}});
  money.setCurrency('EUR');
  assert.equal(sale.flush(), true);
  assert.equal(textOf(sale.tree), '€2.28');
  // A via the kit does not know renders the fallback, never an XRS value of the raw figure.
  const odd = mount(React.createElement(Fiat, {via: {pool: 'p', quote: 'abc_1'}, raw: '1000000000', fallback: '—'}));
  assert.equal(odd.tree, '—');
});

test('NoPrice says why a token has no price, and "No price found." says only some pools were checked', async () => {
  const {money} = await ready();
  const {React, mount} = stubReact(), {NoPrice} = createMoneyViews(React, money);
  const shown = reason => mount(React.createElement(NoPrice, {reason})).tree;
  assert.deepEqual(shown('no-pool'), {type: 'span', props: {className: 'no-price'}, children: ['No price. It is not traded in a pool with XRS or xUSDC.']});
  assert.deepEqual(shown('not-found'), {type: 'span', props: {className: 'no-price', title: 'Only some pools were checked.'}, children: ['No price found.']});
  assert.deepEqual(shown('too-small').children, ['No price. Its pool is too small to give one.']);
  assert.deepEqual(shown('closed').children, ['No price. Its pool is closed.']);
  for (const reason of [undefined, 'toString', '__proto__', 'none']) assert.equal(shown(reason), null);
  // From a complete list (an xUSDC pool with no XRS price to measure it, or a pool that could not be
  // read), "No price found." does not say only some pools were checked; from an incomplete one it does.
  const withList = (reason, complete) => mount(React.createElement(NoPrice, {reason, complete})).tree;
  assert.deepEqual(withList('not-found', true), {type: 'span', props: {className: 'no-price'}, children: ['No price found.']});
  assert.equal(withList('not-found', false).props.title, 'Only some pools were checked.');
  assert.deepEqual(withList('no-pool', true).props, {className: 'no-price'});
});

// ---- Several holdings added up (a wallet's tokens on one page) ----
const MANY = "Estimated from each token's pool and the XRS / xUSDC pool. wXRS is counted at the XRS price.";

test('several holdings add up exactly and are rounded once: wXRS at the XRS price, xUSDC as dollars', async () => {
  const {money} = await ready();
  // 1,000 wXRS held and 500 wXRS a token would fetch (1,500 × $0.01423 = $21.345), plus $1 of xUSDC held and $2.50 fetched.
  const parts = {xrsRaw: String(1_500n * XRS), usdMicros: 3_500_000n};
  assert.deepEqual(money.fromParts(parts), {text: '$24.85', code: 'USD', approximate: true, stale: false, title: MANY});
  // Rounded once at the end, half up.
  assert.equal(money.fromParts({usdMicros: 15_000n}).text, '$0.02');
  assert.equal(money.fromParts({usdMicros: 10_000n}).text, '$0.01');
  assert.equal(money.fromParts({usdMicros: 4_999n}).text, '<$0.01');
  // Parts past u64 (several large holdings) stay exact.
  const big = 10n ** 30n;
  assert.equal(money.fromParts({xrsRaw: big}).text, money.fromParts({xrsRaw: String(big)}).text);
  assert.equal(money.fromParts({xrsRaw: '0', usdMicros: '0'}).text, '$0.00');
  assert.equal(money.fromParts({xrsRaw: String(1_000n * XRS)}).text, money.value(1_000n * XRS).text);
  assert.equal(money.fromParts({xrsRaw: String(1_000n * XRS)}, {compact: true}).text, '$14.23');
  assert.equal(money.provenance({many: true}), MANY);
  // Followed by the currency the reader picked, in the same words as every other value.
  money.setCurrency('EUR');
  assert.equal(money.fromParts(parts).title, MANY + ' EUR uses the reference rate of Nov 30, 2026.');
  money.setCurrency('GBP');
  assert.equal(money.fromParts(parts).title, MANY + ' Shown in US dollars because no GBP rate is available right now.');
});

test('no sum without a price, with an out-of-date price, or from parts that are not amounts', async () => {
  const none = await ready({price: null});
  assert.equal(none.money.fromParts({xrsRaw: '1'}), null);
  assert.equal(none.money.provenance({many: true}), null);
  const {money, state} = await ready();
  for (const parts of [{xrsRaw: -1n}, {xrsRaw: '1.5'}, {xrsRaw: '01'}, {usdMicros: 7}, {usdMicros: '1'.repeat(41)}, {xrsRaw: 10n ** 40n}, {xrsRaw: null}])
    assert.equal(money.fromParts(parts), null, String(Object.values(parts)[0]));
  assert.deepEqual(money.fromParts(), money.fromParts({}));
  state.clock = NOW + 10_000; state.price = Error('offline');
  await money.refresh();
  assert.equal(money.fromParts({xrsRaw: '1000'}), null);
});

test('Fiat adds up parts with the sum\'s own title, and repaints on a currency switch', async () => {
  const {money} = await ready();
  const {React, mount} = stubReact(), {Fiat} = createMoneyViews(React, money);
  const total = mount(React.createElement(Fiat, {parts: {xrsRaw: String(1_500n * XRS), usdMicros: '3500000'}, prefix: 'Value of the tokens listed on this page: about '}));
  assert.deepEqual(total.tree, {type: 'span', children: ['Value of the tokens listed on this page: about $24.85'],
    props: {className: 'fiat', title: MANY, 'data-currency': 'USD'}});
  money.setCurrency('EUR');
  assert.equal(total.flush(), true);
  assert.equal(textOf(total.tree), 'Value of the tokens listed on this page: about €22.65');
  const bad = mount(React.createElement(Fiat, {parts: {xrsRaw: 'x'}, fallback: null}));
  assert.equal(bad.tree, null);
});

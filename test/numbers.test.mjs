// How numbers are written for the reader: the reader's own grouping, decimal mark and short
// words, digit for digit. No network, no clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import {localNumber, localText, localCount, setNumberLocale, numberLocale} from '../src/numbers.mjs';

const NBSP = ' ', NNBSP = ' ';
// Intl may write a space-like group mark with either space; a reader cannot tell them apart.
const spaced = text => text.replace(/[  ]/g, ' ');

test('English, as the explorer writes numbers itself, is returned untouched', () => {
  for (const text of ['28,853,866.0369052', '0.014234', '189,941', '20', '-5', '1,234', '0.30'])
    for (const locale of ['en-US', 'en']) assert.equal(localNumber(text, locale), text);
  assert.equal(localText('Showing 1,201–1,225 of 5,157 transactions', 'en-US'), 'Showing 1,201–1,225 of 5,157 transactions');
  assert.equal(localText('201.89M XRS', 'en-US'), '201.89M XRS');
  assert.equal(localCount(189941, 'en-US'), '189,941');
});

test('a number is rewritten in the reader\'s grouping and decimal mark, digit for digit', () => {
  const big = '28,853,866.0369052';
  assert.equal(localNumber(big, 'de-DE'), '28.853.866,0369052');
  assert.equal(localNumber(big, 'es-ES'), '28.853.866,0369052');
  assert.equal(localNumber(big, 'pt-BR'), '28.853.866,0369052');
  assert.equal(localNumber(big, 'it-IT'), '28.853.866,0369052');
  assert.equal(localNumber(big, 'tr-TR'), '28.853.866,0369052');
  assert.equal(localNumber(big, 'id-ID'), '28.853.866,0369052');
  assert.equal(localNumber(big, 'vi-VN'), '28.853.866,0369052');
  assert.equal(spaced(localNumber(big, 'fr-FR')), '28 853 866,0369052');
  assert.equal(spaced(localNumber(big, 'ru-RU')), '28 853 866,0369052');
  assert.match(localNumber(big, 'de-CH'), /^28['’]853['’]866\.0369052$/);
  // India groups by thousand, then by hundreds: lakh and crore.
  assert.equal(localNumber(big, 'hi-IN'), '2,88,53,866.0369052');
  assert.equal(localNumber(big, 'en-IN'), '2,88,53,866.0369052');
  // The same writing as English: Chinese, Japanese, Korean.
  for (const locale of ['zh-CN', 'ja-JP', 'ko-KR']) assert.equal(localNumber(big, locale), big);
  // A fraction keeps every digit, trailing zeros included; nothing is rounded.
  assert.equal(localNumber('0.300000000', 'de-DE'), '0,300000000');
  assert.equal(localNumber('1,000.10', 'de-DE'), '1.000,10');
  assert.equal(localNumber('0.014234', 'fr-FR'), '0,014234');
});

test('figures larger than a floating-point number can hold stay exact', () => {
  const huge = '18,446,744,073,709,551,615.123456789';
  assert.equal(localNumber(huge, 'de-DE'), '18.446.744.073.709.551.615,123456789');
  assert.equal(localNumber(huge, 'hi-IN'), new Intl.NumberFormat('hi-IN').format(18446744073709551615n) + '.123456789');
  assert.equal(localCount(18446744073709551615n, 'de-DE'), '18.446.744.073.709.551.615');
});

test('a number written without grouping keeps none, and signs are kept', () => {
  assert.equal(localNumber('187554', 'de-DE'), '187554');
  assert.equal(localNumber('1234.5', 'de-DE'), '1234,5');
  assert.equal(localNumber('+1,234.5', 'de-DE'), '+1.234,5');
  assert.equal(localNumber('−1,234.5', 'de-DE'), '−1.234,5');
  assert.equal(localNumber('-1,234.5', 'de-DE'), '-1.234,5');
  // Spanish does not group a four-digit number: that is how Spanish is written.
  assert.equal(localNumber('1,234', 'es-ES'), '1234');
  assert.equal(localNumber('12,345', 'es-ES'), '12.345');
});

test('anything that is not one of the explorer\'s own numbers is returned exactly as it came', () => {
  for (const text of ['', ' ', '—', 'abc', '1,2', '1,23', '12,3456', '1.2.3', '138.197.116.81', '1e5', '0x1f', '1,234,56', '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj',
    '2026-11-29 23:57:43 UTC', '7:56:01 PM', ' 1,234', '1,234 ', '1 234', '１２３', '1,234.', '.5', '5.', 'NaN', 'Infinity', '9'.repeat(81)])
    assert.equal(localNumber(text, 'de-DE'), text, JSON.stringify(text));
  for (const odd of [null, undefined, 5, 5n, {}, [], true]) assert.equal(localNumber(odd, 'de-DE'), odd);
  // A locale that cannot be used leaves the text alone rather than failing.
  for (const locale of ['not a locale', '', 'x'.repeat(40), 5, null]) assert.equal(localNumber('1,234.5', locale), '1,234.5');
});

test('every number inside a text of ours is rewritten, and nothing else is touched', () => {
  assert.equal(localText('Showing 1,201–1,225 of 5,157 transactions', 'de-DE'), 'Showing 1.201–1.225 of 5.157 transactions');
  assert.equal(localText('28,853,866.0369052 XRS', 'de-DE'), '28.853.866,0369052 XRS');
  assert.equal(localText('−20 XRS', 'de-DE'), '−20 XRS');
  assert.equal(localText('Block 189,941', 'de-DE'), 'Block 189.941');
  assert.equal(localText('0.30%', 'de-DE'), '0,30%');
  assert.equal(localText('1 XRS = 0.014234 xUSDC', 'fr-FR'), '1 XRS = 0,014234 xUSDC');
  assert.equal(localText('Page 2 of 1,204 · 33.33% of 3,000 XRS', 'de-DE'), 'Page 2 of 1.204 · 33,33% of 3.000 XRS');
  // Not numbers of ours: versions, addresses, hashes, identifiers, times, lists.
  for (const text of ['v1.5 of the protocol', 'node 138.197.116.81', 'xrs-xusdc-mainnet-v1', '8TfDYQ…gAr8Tj', 'at 7:56:01 PM', 'slots 1, 2, 3', 'id a1,234b', 'x1,234', '1,234x',
    '2026-11-29 23:57:43 UTC', 'hash 0a401c139eef73f0', 'Nov 29, 2026, 7:56:01 PM EST', '1.2.3', 'ratio 1,2'])
    assert.equal(localText(text, 'de-DE'), text, text);
  for (const odd of [null, undefined, 5, '', 'x'.repeat(2001)]) assert.equal(localText(odd, 'de-DE'), odd);
});

test('a short figure uses the language\'s own short words', () => {
  // The words come from the platform's own data for each language, so they are compared with it.
  const short = (locale, value, digits) => new Intl.NumberFormat(locale, {notation: 'compact', compactDisplay: 'short', maximumFractionDigits: digits}).format(value);
  for (const locale of ['de-DE', 'fr-FR', 'ru-RU', 'ja-JP', 'zh-CN', 'ko-KR', 'hi-IN', 'es-ES', 'pt-BR', 'it-IT', 'tr-TR', 'id-ID', 'vi-VN', 'en-US']) {
    assert.equal(localText('201.89M XRS', locale), short(locale, 201_890_000, 2) + ' XRS', locale);
    assert.equal(localText('2.87M', locale), short(locale, 2_870_000, 2), locale);
    assert.equal(localText('3K blocks', locale), short(locale, 3000, 0) + ' blocks', locale);
  }
  // What a reader sees: German says "Mio.", Japanese counts in units of a hundred million.
  assert.equal(spaced(localText('201.89M XRS', 'de-DE')), '201,89 Mio. XRS');
  assert.equal(localText('201.89M XRS', 'ja-JP'), '2.02億 XRS');
  assert.equal(localText('201.89M XRS', 'en-US'), '201.89M XRS');
  // A capital letter that is part of a word is not a short figure.
  assert.equal(localText('2.5Mb and 3Kg', 'de-DE'), '2.5Mb and 3Kg');
});

test('counts follow the reader too, and odd values never throw', () => {
  assert.equal(localCount(1234567, 'de-DE'), '1.234.567');
  assert.equal(localCount(0, 'de-DE'), '0');
  assert.equal(localCount(1234567, 'hi-IN'), '12,34,567');
  assert.equal(localCount(1234.5, 'de-DE'), '1234,5');
  for (const odd of [NaN, Infinity, '12', null, undefined, {}]) assert.equal(localCount(odd, 'de-DE'), '—');
  assert.equal(localCount(1234, 'not a locale'), '1,234');
});

test('the reader\'s locale is set once for the whole page and falls back to English', () => {
  try {
    assert.equal(numberLocale(), 'en-US');
    setNumberLocale('de-DE'); assert.equal(numberLocale(), 'de-DE'); assert.equal(localNumber('1,234.5'), '1.234,5'); assert.equal(localText('5,157 transactions'), '5.157 transactions'); assert.equal(localCount(5157), '5.157');
    setNumberLocale(() => 'fr-FR'); assert.equal(spaced(localNumber('1,234.5')), '1 234,5');
    for (const bad of [() => { throw new Error('no'); }, () => 5, () => '', () => 'x'.repeat(40), null]) { setNumberLocale(bad); assert.equal(numberLocale(), 'en-US'); assert.equal(localNumber('1,234.5'), '1,234.5'); }
  } finally { setNumberLocale('en-US'); }
});

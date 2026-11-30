// The compiled views draw every figure through the page's number writer (ui_numbers.py with
// ui_numbers.json). The built bundle is read as text and its own helpers are run, with and without
// a writer, so no test needs the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {rawUnits} from '../src/network.mjs';
import {localNumber, localText, localCount} from '../src/numbers.mjs';
import {NUMBER_PATCHES, beforeNumberPatches} from './compiled-numbers.mjs';

const bundle = readFileSync(new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8');
const spaced = text => text.replace(/[  ]/g, ' ');
// The writer as the page hands it to the views (src/experience.mjs), fixed to one locale.
const writer = locale => ({
  text: value => typeof value === 'string' ? localText(value, locale) : value,
  count: value => typeof value === 'bigint' || Number.isSafeInteger(value) ? localCount(value, locale)
    : typeof value === 'number' && Number.isFinite(value) ? localNumber(String(value), locale) : value,
});
function helpers(numbers) {
  const start = bundle.indexOf('function XerisNativeAmount('), end = bundle.indexOf('function hs(');
  const tail = bundle.slice(end).match(/^function hs\([\s\S]*?\}/);
  assert.ok(start >= 0 && end > start && tail, 'build the repaired UI before testing');
  const scope = {window: {XerisExplorerFormat: rawUnits, ...(numbers ? {XerisExplorerNumbers: numbers} : {})}};
  vm.runInNewContext(bundle.slice(start, end) + tail[0], scope);
  return scope;
}

test('every number patch is in the built bundle exactly once and can be read back out', () => {
  assert.ok(NUMBER_PATCHES.length >= 40);
  const labels = new Set();
  for (const {label, before, after} of NUMBER_PATCHES) {
    assert.ok(!labels.has(label), 'two patches share the label ' + label); labels.add(label);
    assert.equal(bundle.split(after).length - 1, 1, label);
    assert.notEqual(before, after, label);
    // Each figure is handed to the writer, and drawn exactly as before when there is none.
    assert.match(after, /window\.XerisExplorerNumbers\?\.(?:text|count)\?\.\(/, label);
    assert.doesNotMatch(before, /XerisExplorerNumbers/, label);
  }
  const earlier = beforeNumberPatches(bundle);
  assert.doesNotMatch(earlier, /XerisExplorerNumbers/);
  for (const {label, before} of NUMBER_PATCHES) assert.equal(earlier.split(before).length - 1, 1, label);
  // The exact formatter itself is never localized: other code reads its English text back.
  assert.doesNotMatch(readFileSync(new URL('../src/network.mjs', import.meta.url), 'utf8'), /numbers\.mjs/);
});

test('a fallback is always parenthesized, so the patched views still parse', () => {
  // "a ?? b || c" is a syntax error; every fallback is written "??( ... )".
  for (const {label, after} of NUMBER_PATCHES) assert.doesNotMatch(after, /\)\?\?(?!\()/, label);
  assert.doesNotThrow(() => new vm.Script(bundle.slice(bundle.indexOf('function XerisNativeAmount('), bundle.indexOf('function hs('))));
});

test('without a writer the views draw exactly what they drew before', () => {
  const scope = helpers(null);
  assert.equal(scope.hs({tx_type: 'native_transfer', amount: '200100270457689476'}), '200,100,270.457689476 XRS');
  assert.equal(scope.hs({tx_type: 'native_transfer', amount: 'bad'}), '—');
});

test('with a writer an amount is drawn in the reader\'s grouping, exact to the last digit', () => {
  const german = helpers(writer('de-DE')), french = helpers(writer('fr-FR')), hindi = helpers(writer('hi-IN')), english = helpers(writer('en-US'));
  const row = {tx_type: 'native_transfer', amount: '28853866036905200'};
  assert.equal(english.hs(row), '28,853,866.0369052 XRS');
  assert.equal(german.hs(row), '28.853.866,0369052 XRS');
  assert.equal(spaced(french.hs(row)), '28 853 866,0369052 XRS');
  assert.equal(hindi.hs(row), '2,88,53,866.0369052 XRS');
  // Above what a floating-point number can hold: still every digit.
  assert.equal(german.hs({tx_type: 'native_transfer', amount: '18446744073709551615'}), '18.446.744.073,709551615 XRS');
  // What is not a figure is never touched.
  assert.equal(german.hs({tx_type: 'native_transfer', amount: 'bad'}), '—');
  assert.equal(german.hs({tx_type: 'token_transfer', amount: '1000000000'}), 'See details');
});

test('the writer handed to the views leaves anything that is not a figure alone', () => {
  const numbers = writer('de-DE');
  assert.equal(numbers.text('1,234.5'), '1.234,5'); assert.equal(numbers.text('—'), '—');
  for (const odd of [null, undefined, 5, {}, NaN]) assert.equal(numbers.text(odd), odd);
  assert.equal(numbers.count(1234567), '1.234.567'); assert.equal(numbers.count(2300.5), '2300,5'); assert.equal(numbers.count(12n), '12');
  for (const odd of [null, undefined, '187554', 'Unknown', NaN, Infinity]) assert.ok(Object.is(numbers.count(odd), odd));
});

test('links, copied values and exact text keep the explorer\'s own form', () => {
  // A block link is built from the raw number, never from the drawn one.
  for (const {label, after} of NUMBER_PATCHES) assert.doesNotMatch(after, /link:`[^`]*XerisExplorerNumbers|to:`[^`]*XerisExplorerNumbers|href[^,]*XerisExplorerNumbers/, label);
  // The figures other code reads back are still asked for in exact form.
  const earlier = beforeNumberPatches(bundle);
  assert.match(earlier, /replace\(\/,\/g,""\)/, 'the compact overview figure still strips English grouping from exact text');
  assert.match(bundle, /replace\(\/,\/g,""\)/);
});

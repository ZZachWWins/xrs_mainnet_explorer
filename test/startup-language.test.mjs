// How long the page waits before it draws: an English reader needs no catalog, a reader of
// another language waits a little for theirs (src/bootstrap.mjs readsEnglish).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../src/bootstrap.mjs', import.meta.url), 'utf8');
// bootstrap.mjs starts the page when it is imported, so the one pure function is read out of its source.
const body = /export function readsEnglish\(([\s\S]*?)\) \{([\s\S]*?)\n\}/.exec(source);
const readsEnglish = new Function('options', `const {storage = null, navigator = null} = options || {};${body[2]}`);

test('the reader\'s own choice decides, then the browser\'s first language; anything unreadable counts as English', () => {
  const chose = value => ({getItem: key => key === 'xeris:explorer:language' ? value : null});
  assert.equal(readsEnglish({storage: chose('de'), navigator: {language: 'en-US'}}), false);
  assert.equal(readsEnglish({storage: chose('en'), navigator: {languages: ['ja'], language: 'ja'}}), true);
  assert.equal(readsEnglish({storage: chose(null), navigator: {languages: ['pt-BR', 'en'], language: 'pt-BR'}}), false);
  assert.equal(readsEnglish({storage: null, navigator: {language: 'en-GB'}}), true);
  assert.equal(readsEnglish({storage: null, navigator: {language: 'en'}}), true);
  assert.equal(readsEnglish({storage: null, navigator: {language: 'eno'}}), false, 'a language whose code only starts with "en" is not English');
  assert.equal(readsEnglish({}), true);
  assert.equal(readsEnglish({storage: {getItem() { throw new Error('blocked'); }}, navigator: {language: 'fr'}}), true);
});

test('the start-up module waits longer for a catalog than for the optional modules, and the fallback panel cannot hide the number writer', () => {
  assert.match(source, /const EXPERIENCE_WAIT_MS = 300, LANGUAGE_WAIT_MS = 1500;/);
  assert.match(source, /readsEnglish\(\{storage: timeStorage, navigator: globalThis\.navigator\}\) \? EXPERIENCE_WAIT_MS : LANGUAGE_WAIT_MS/);
  // The list of last verified blocks once declared a local named "count", which hid the function that writes numbers and threw.
  const fallback = source.slice(source.indexOf('const mountArchiveFallback'), source.indexOf('const tagApi'));
  assert.doesNotMatch(fallback, /(?:const|let|var)[^;]*\bcount\s*=/, 'nothing in the fallback panel redeclares count');
  assert.match(fallback, /count\(block\.slot\)/);
  // A failed start is announced and takes the keyboard.
  const failure = source.slice(source.indexOf('export function showStartupFailure'), source.indexOf('export function readsEnglish'));
  assert.match(failure, /setAttribute\('role', 'alert'\)/); assert.match(failure, /skip\.href = '#explorer-content'/); assert.match(failure, /panel\.focus\(/);
  // The price in the top bar is read quietly: its failure does not mark the page's data as old.
  assert.match(source, /accountPrice: \(\) => quietly\('\/market\/supply', \(\) => api\.accountPrice\(\)\)/);
});

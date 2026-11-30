// The site serves its two typefaces itself, one file per script, each limited to a range of characters.
// A character outside every range is drawn in whatever font the reader's device has, which shows when it
// sits flush against a figure ("Ξ0.0012") or inside a label. These checks keep the ranges in step with
// the characters the explorer itself writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {CURRENCIES} from '../src/currencies.mjs';

const css = readFileSync(new URL('../static/fonts/fonts.css', import.meta.url), 'utf8');
const faces = [...css.matchAll(/@font-face\{([^}]*)\}/g)].map(([, body]) => ({
  family: /font-family:'([^']+)'/.exec(body)[1],
  file: /url\(\/fonts\/([^)]+)\)/.exec(body)[1],
  weight: /font-weight:(\d+) (\d+)/.exec(body).slice(1).map(Number),
  ranges: /unicode-range:([^;}]+)/.exec(body)[1].split(',').map(part => { const [low, high = low] = part.trim().replace(/^U\+/i, '').split('-'); return [parseInt(low, 16), parseInt(high, 16)]; }),
}));
const covered = (family, character) => { const point = character.codePointAt(0); return faces.some(face => face.family === family && face.ranges.some(([low, high]) => low <= point && point <= high)); };

test('every declared font file is in the repository, is published, and declares a variable weight range', () => {
  assert.ok(faces.length >= 10);
  for (const face of faces) {
    assert.ok(existsSync(new URL('../static/fonts/' + face.file, import.meta.url)), face.file + ' is in static/fonts');
    assert.ok(existsSync(new URL('../dist/fonts/' + face.file, import.meta.url)), face.file + ' is published');
    assert.ok(face.weight[0] <= 400 && face.weight[1] >= 700, face.file + ' covers regular to bold');
    for (const [low, high] of face.ranges) assert.ok(Number.isInteger(low) && Number.isInteger(high) && low <= high, face.file + ' has readable ranges');
  }
});

test('the symbols written flush against a figure are drawn in the page\'s own typeface', () => {
  // The symbols the explorer sets itself (₿, Ξ) and the ones the platform writes for its national currencies.
  const own = CURRENCIES.map(currency => currency.symbol).filter(symbol => typeof symbol === 'string' && /[^\x00-\x7f]/.test(symbol));
  assert.ok(own.includes('Ξ') && own.includes('₿'));
  const written = new Set(own.flatMap(symbol => [...symbol]));
  for (const {code} of CURRENCIES) {
    let symbol = '';
    try { symbol = new Intl.NumberFormat('en-US', {style: 'currency', currency: code, currencyDisplay: 'narrowSymbol'}).formatToParts(1).find(part => part.type === 'currency')?.value || ''; } catch { symbol = ''; }
    for (const character of symbol) if (character.codePointAt(0) > 0x7f) written.add(character);
  }
  // Two signs belong to scripts Inter does not draw at all (Thai, Bengali); a reader of those scripts has them in a device font.
  const elsewhere = new Set(['฿', '৳']);
  const missing = [...written].filter(character => !elsewhere.has(character) && !covered('Inter', character));
  assert.deepEqual(missing, [], 'not in any Inter file: ' + missing.map(character => `${character} (U+${character.codePointAt(0).toString(16).toUpperCase()})`).join(', '));
});

test('the punctuation and letters the interface is written in are in the page\'s own typeface, in every Latin and Cyrillic language', () => {
  for (const character of ['…', '–', '—', '·', '’', '‘', '“', '”', '×', '−', '↑', '↓', '€', '£', '¥', '°', '«', '»']) assert.ok(covered('Inter', character), `Inter draws "${character}"`);
  // Every letter of the shipped Latin and Cyrillic catalogs, so no word is drawn in two fonts.
  for (const code of ['es', 'pt', 'fr', 'de', 'it', 'tr', 'ru', 'id', 'vi']) {
    const catalog = JSON.parse(readFileSync(new URL(`../locales/${code}.json`, import.meta.url), 'utf8'));
    const letters = new Set([...Object.values(catalog.strings).join('') + catalog.patterns.map(pattern => pattern.replace).join('')].filter(character => /\p{L}/u.test(character) && /[\p{Script=Latin}\p{Script=Cyrillic}]/u.test(character)));
    const missing = [...letters].filter(character => !covered('Inter', character.normalize('NFC')));
    assert.deepEqual(missing, [], `${code}: letters outside every Inter file: ${missing.join(' ')}`);
  }
});

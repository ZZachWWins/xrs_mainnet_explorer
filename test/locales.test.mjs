// The shipped catalogs: every locales/<code>.json against locales/source.json, the text
// translators work from. A string added to the source without its translations shows in
// English to every reader of that language, so it fails here rather than on the live site.
// The checks are a function of (source, catalog), so the same code that passes on the real
// files is shown to fail on altered copies of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {LANGUAGE_CODES, DEFAULT_LANGUAGE} from '../src/languages.mjs';
import {validateCatalog, normalizeSource} from '../src/i18n.mjs';

const directory = new URL('../locales/', import.meta.url);
const read = name => JSON.parse(readFileSync(new URL(name, directory), 'utf8'));
const SOURCE = read('source.json');
const SHIPPED = readdirSync(directory).filter(name => name.endsWith('.json') && name !== 'source.json').sort();
const clone = value => structuredClone(value);

// The same names the runtime fills in (src/i18n.mjs) and the groups a pattern may use.
const placeholders = text => [...text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]{0,39})\}/g)].map(found => found[1]).sort().join(' ');
const groups = text => [...text.matchAll(/\$([1-9])/g)].map(found => found[1]).sort().join(' ');

/** Everything wrong with one catalog, as plain sentences; [] when it is complete. */
function catalogProblems(source, catalog, code) {
  const problems = [];
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return ['is not a catalog object'];
  if (catalog.code !== code) problems.push(`"code" is ${JSON.stringify(catalog.code)}, not "${code}"`);
  const strings = catalog.strings && typeof catalog.strings === 'object' && !Array.isArray(catalog.strings) ? catalog.strings : {};
  const patterns = Array.isArray(catalog.patterns) ? catalog.patterns : [];
  for (const key of source.strings) {
    if (!Object.hasOwn(strings, key)) { problems.push(`has no translation of "${key}"`); continue; }
    const text = strings[key];
    if (typeof text !== 'string' || !text.trim()) { problems.push(`has an empty translation of "${key}"`); continue; }
    if (placeholders(text) !== placeholders(key)) problems.push(`"${key}" keeps {${placeholders(key)}} but the translation has {${placeholders(text)}}`);
  }
  const wanted = new Set(source.strings);
  for (const key of Object.keys(strings)) if (!wanted.has(key)) problems.push(`translates "${key}", which the source no longer has`);

  const byMatch = new Map();
  for (const entry of patterns) {
    if (byMatch.has(entry?.match)) problems.push(`has the pattern ${entry?.match} twice`);
    byMatch.set(entry?.match, entry);
  }
  for (const original of source.patterns) {
    const entry = byMatch.get(original.match);
    if (!entry) { problems.push(`has no pattern ${original.match}`); continue; }
    if (typeof entry.replace !== 'string' || !entry.replace.trim()) { problems.push(`has an empty replacement for ${original.match}`); continue; }
    if (groups(entry.replace) !== groups(original.replace)) problems.push(`${original.match} uses $${groups(original.replace)} but the translation uses $${groups(entry.replace)}`);
    if (placeholders(entry.replace) !== placeholders(original.replace)) problems.push(`${original.match} keeps {${placeholders(original.replace)}} but the translation has {${placeholders(entry.replace)}}`);
  }
  const sourceMatches = new Set(source.patterns.map(entry => entry.match));
  for (const match of byMatch.keys()) if (!sourceMatches.has(match)) problems.push(`has the pattern ${match}, which the source no longer has`);

  // What the page will make of it: the runtime must take every string and every pattern, and
  // each source example must be caught by its own pattern, because the first match wins.
  let loaded = null;
  try { loaded = validateCatalog(catalog, code); } catch (error) { problems.push(`is refused by the page: ${error.message}`); }
  if (loaded) {
    for (const {index, reason} of loaded.skipped) problems.push(`pattern ${patterns[index]?.match} is left out by the page: ${reason}`);
    if (!loaded.skipped.length) {
      for (const original of source.patterns) {
        const example = normalizeSource(original.example);
        const first = loaded.patterns.findIndex(entry => entry.regex.test(example));
        if (first < 0) problems.push(`no pattern catches the source example "${original.example}"`);
        else if (patterns[first].match !== original.match) problems.push(`"${original.example}" is caught by ${patterns[first].match} before ${original.match}`);
      }
    }
  }
  return problems;
}

test('every language the explorer offers ships a catalog, and nothing else is in locales/', () => {
  const expected = LANGUAGE_CODES.filter(code => code !== DEFAULT_LANGUAGE).map(code => `${code}.json`).sort();
  assert.equal(expected.length, 13);
  assert.deepEqual(SHIPPED, expected);
});

test('the source catalog is the shape the checks below rely on', () => {
  assert.ok(Array.isArray(SOURCE.strings) && Array.isArray(SOURCE.patterns));
  // Floors, so an emptied source cannot make the comparison below pass vacuously.
  assert.ok(SOURCE.strings.length >= 999, `source.json has ${SOURCE.strings.length} strings`);
  assert.ok(SOURCE.patterns.length >= 136, `source.json has ${SOURCE.patterns.length} patterns`);
  assert.equal(new Set(SOURCE.strings).size, SOURCE.strings.length, 'no string is listed twice');
  assert.equal(new Set(SOURCE.patterns.map(entry => entry.match)).size, SOURCE.patterns.length, 'no pattern is listed twice');
  for (const key of SOURCE.strings) assert.equal(normalizeSource(key), key, `"${key}" is written the way the page looks it up`);
  for (const entry of SOURCE.patterns) {
    assert.equal(typeof entry.example, 'string', entry.match);
    assert.equal(typeof entry.replace, 'string', entry.match);
  }
  assert.ok(SOURCE.strings.some(key => placeholders(key)), 'some strings carry {placeholders}');
  assert.ok(SOURCE.patterns.some(entry => groups(entry.replace)), 'some patterns carry $n');
});

for (const name of SHIPPED) {
  const code = name.slice(0, -'.json'.length);
  test(`${name} translates every string and every pattern of the source, and nothing the source no longer has`, () => {
    const catalog = read(name);
    assert.deepEqual(catalogProblems(SOURCE, catalog, code), []);
    assert.equal(Object.keys(catalog.strings).length, SOURCE.strings.length);
    assert.equal(catalog.patterns.length, SOURCE.patterns.length);
  });
}

test('the catalog check fails on each way a catalog can fall behind the source', () => {
  const code = 'de', german = read('de.json');
  assert.deepEqual(catalogProblems(SOURCE, german, code), [], 'the real file is the starting point');
  const fails = (source, catalog, expected) => {
    const problems = catalogProblems(source, catalog, code);
    assert.ok(problems.some(problem => problem.includes(expected)), `expected "${expected}" in ${JSON.stringify(problems)}`);
  };
  const someKey = SOURCE.strings.find(key => placeholders(key)), plainKey = SOURCE.strings.find(key => !placeholders(key));
  const someGroups = SOURCE.patterns.find(entry => groups(entry.replace));

  // A string added to the source with no translation.
  fails({...SOURCE, strings: [...SOURCE.strings, 'A heading added today']}, german, 'has no translation of "A heading added today"');
  // A pattern added to the source.
  fails({...SOURCE, patterns: [...SOURCE.patterns, {match: '^Added (\\d+) today$', example: 'Added 3 today', replace: 'Added $1 today'}]}, german, 'has no pattern ^Added (\\d+) today$');
  // A string removed from the catalog, or left empty, or blank.
  let changed = clone(german); delete changed.strings[plainKey]; fails(SOURCE, changed, `has no translation of "${plainKey}"`);
  for (const blank of ['', '   ', null, 7]) { changed = clone(german); changed.strings[plainKey] = blank; fails(SOURCE, changed, 'translation'); }
  // A placeholder dropped, renamed or added.
  changed = clone(german); changed.strings[someKey] = changed.strings[someKey].replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/, ''); fails(SOURCE, changed, `"${someKey}" keeps`);
  changed = clone(german); changed.strings[someKey] = changed.strings[someKey].replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/, '{$1x}'); fails(SOURCE, changed, `"${someKey}" keeps`);
  changed = clone(german); changed.strings[plainKey] += ' {extra}'; fails(SOURCE, changed, `"${plainKey}" keeps`);
  // A pattern removed, emptied, or with a $n dropped or one it never had.
  const at = german.patterns.findIndex(entry => entry.match === someGroups.match);
  changed = clone(german); changed.patterns.splice(at, 1); fails(SOURCE, changed, `has no pattern ${someGroups.match}`);
  changed = clone(german); changed.patterns[at].replace = ' '; fails(SOURCE, changed, `has an empty replacement for ${someGroups.match}`);
  changed = clone(german); changed.patterns[at].replace = changed.patterns[at].replace.replace(/\$[1-9]/, ''); fails(SOURCE, changed, `${someGroups.match} uses`);
  changed = clone(german); changed.patterns[at].replace += ' $1'; fails(SOURCE, changed, `${someGroups.match} uses`);
  // Something the source no longer has.
  changed = clone(german); changed.strings['A heading removed last year'] = 'Eine alte Überschrift'; fails(SOURCE, changed, 'which the source no longer has');
  changed = clone(german); changed.patterns.push({match: '^Gone (\\d+)$', replace: 'Weg $1'}); fails(SOURCE, changed, 'which the source no longer has');
  // The wrong language, a pattern the page would leave out, and a pattern that catches another's example first.
  fails(SOURCE, {...clone(german), code: 'es'}, '"code" is "es"');
  changed = clone(german); changed.patterns[at].replace = 'kaputt $9'; fails(SOURCE, changed, 'is left out by the page');
  changed = clone(german); changed.patterns.unshift({...changed.patterns[at], match: '^.+$', replace: 'alles'}); fails(SOURCE, changed, 'is caught by ^.+$ before');
  assert.deepEqual(catalogProblems(SOURCE, null, code), ['is not a catalog object']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fold, FOLD_MAP} from '../src/token-fold.mjs';

const shared = JSON.parse(readFileSync(new URL('../services/history-index/token_fold.json', import.meta.url), 'utf8'));

test('fold gives every out of the shared vectors', () => {
  assert.ok(shared.vectors.length >= 30);
  for (const {in: input, out} of shared.vectors) assert.equal(fold(input), out, JSON.stringify(input));
});

test('the map is the shared file\'s map, character for character and pair for pair', () => {
  assert.deepEqual({...FOLD_MAP.single}, shared.single);
  assert.deepEqual(FOLD_MAP.sequences.map(pair => [...pair]), shared.sequences);
  assert.ok(Object.isFrozen(FOLD_MAP) && Object.isFrozen(FOLD_MAP.single) && Object.isFrozen(FOLD_MAP.sequences));
});

test('copies of xUSDC fold to the same text', () => {
  // Cyrillic х first, Cyrillic С last, a trailing space, a 5 for S.
  for (const copy of ['хUSDC', 'xUSDС', 'XUSDC ', 'xU5DC']) assert.equal(fold(copy), 'xusdc', copy);
  assert.equal(fold('XRS2'), 'xrs2');
  assert.notEqual(fold('XRS2'), fold('XRS'));
});

test('confusables are mapped before punctuation is removed, and pairs after', () => {
  assert.equal(fold('x|RS'), 'xirs');
  assert.equal(fold('r.n'), 'm');
  assert.equal(fold('v v'), 'w');
  assert.equal(fold('l1|'), 'iii');
});

test('fixed words fold like chain text', () => {
  assert.equal(fold('xerislist'), 'xerisiist');
  assert.equal(fold('Xeris list'), fold('xerislist'));
});

test('anything that is not text folds to the empty string', () => {
  for (const value of [undefined, null, 0, 12, {}, [], true, Symbol.iterator]) assert.equal(fold(value), '');
});

// build.py folds with its own copy of the steps (the Xeris list's duplicate-name and copy checks rest on it), so it is held
// to the same shared vectors, and to the archive's token_tables.fold on harder text, or the build and the site could part.
test('the build\'s fold gives every out of the shared vectors, and the archive\'s answer on harder text', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const extra = ['Vi11age  Green', 'ＸＵＳＤＣ', 'хUSDC', 'Wrapped\u200bXRS', 'Ⓧeris', 'X.R.S', 'ǅemo', 'ﬁre coin', 'Æther', 'İstanbul', 'ß', '½ coin',
    'x\u0301usdc', '𝐱𝐔𝐒𝐃𝐂', 'Xeris USD Coin', 'wXRS-2', '', ' ', 'ꞎ', 'Ⅻ', '٣', 'Ø', 'Ł', 'đ'];
  const program = 'import json, sys\nsys.path.insert(0, sys.argv[1])\nsys.path.insert(0, sys.argv[1] + "/services/history-index")\n'
    + 'import build, token_tables\nask = json.load(sys.stdin)\n'
    + 'print(json.dumps({"vectors": [build.token_fold(v["in"]) for v in ask["vectors"]], "extra": [[build.token_fold(t), token_tables.fold(t)] for t in ask["extra"]]}))\n';
  const run = spawnSync('python3', ['-B', '-c', program, root], {input: JSON.stringify({vectors: shared.vectors, extra}), encoding: 'utf8'});
  if (run.error) return; // python3 is not available here
  assert.equal(run.status, 0, run.stderr);
  const answer = JSON.parse(run.stdout);
  shared.vectors.forEach(({in: input, out}, index) => assert.equal(answer.vectors[index], out, JSON.stringify(input)));
  extra.forEach((text, index) => {
    const [built, archive] = answer.extra[index];
    assert.equal(built, archive, JSON.stringify(text));
    assert.equal(built, fold(text), JSON.stringify(text));
  });
});

// ---- Look-alikes in other scripts (review finding F1) and characters that draw as nothing (F4) ----
test('the review\'s look-alikes in Lisu, Cherokee, Armenian, small capitals and Latin chi fold to the reserved words', () => {
  for (const text of ['ꓫꓣꓢ', 'XRꓢ', 'XᎡS', 'ꭓRS', 'ХГЅ', 'XRՏ', '᙭ᖇᔕ', '🅧🅡🅢', '🇽🇷🇸']) assert.equal(fold(text), 'xrs', text);
  for (const text of ['xꓴꓢꓓꓚ', 'xUᏚᎠᏟ', 'xUSDↃ', '🆇🆄🆂🅳🅲']) assert.equal(fold(text), 'xusdc', text);
  for (const text of ['wXRՏ', 'ᴡxʀꜱ', 'Ꮃ X Ꭱ Ꮪ']) assert.equal(fold(text), 'wxrs', text);
  assert.equal(fold('Xer١s'), 'xeris');
  assert.equal(fold('ᴡʀᴀᴘᴘᴇᴅ xʀꜱ'), 'wrappedxrs');
  // Cherokee capitals reach the map through lower case.
  assert.equal(fold('ᏚᎠᏟ'), fold('ꮪꭰꮯ'));
  // '$' stays out of the map: "$MVMNT" is how people write a symbol (the copy check tries '$' as 's' itself).
  assert.equal(fold('$MVMNT'), 'mvmnt');
});

test('Hangul fillers draw as nothing and fold to nothing; other blanks are not letters, so step 4 drops them', () => {
  for (const blank of ['ㅤ', 'ﾠ', 'ᅟ', 'ᅠ', '⠀', '\u{1d159}', '​']) {
    assert.equal(fold(blank), '', blank.codePointAt(0).toString(16));
    assert.equal(fold(`X${blank}RS`), 'xrs');
  }
});

test('every character of the map is one fold can still see at step 3', () => {
  // A key that NFKC, lower case or the mark removal changes would never be reached, so it would do nothing.
  for (const [key, value] of Object.entries(FOLD_MAP.single)) {
    assert.equal(Array.from(key).length, 1, key);
    assert.equal(key.normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}/gu, ''), key, `U+${key.codePointAt(0).toString(16)}`);
    assert.match(value, /^[a-z]?$/, key);
  }
  assert.equal(typeof shared.single_source, 'string');
});

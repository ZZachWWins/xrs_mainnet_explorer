import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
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

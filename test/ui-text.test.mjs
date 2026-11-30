// Headings in the compiled views that read as one translation unit (ui_text.py), and the
// source catalog that translators work from. The built bundle is read as text; the patch
// module itself is run on small synthetic bundles, so no test needs the network.
import {beforeNumberPatches} from './compiled-numbers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// Read as these patches left it: the number writer's patches (ui_numbers.py, tested in ui-numbers.test.mjs) come after them.
const bundle = beforeNumberPatches(readFileSync(process.env.XERIS_TEST_BUNDLE || new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8'));
const catalog = JSON.parse(readFileSync(new URL('../locales/source.json', import.meta.url), 'utf8'));
const views = (() => {
  const start = bundle.indexOf('function XerisNativeAmount('), end = bundle.indexOf('function hv(){', start);
  assert.ok(start >= 0 && end > start, 'build the explorer before running these tests');
  return bundle.slice(start, end);
})();
const between = (from, to) => {
  const left = bundle.indexOf(`function ${from}(`), right = bundle.indexOf(`function ${to}(`, left);
  assert.ok(left >= 0 && right > left, `view ${from} is in the bundle`);
  return bundle.slice(left, right);
};
const count = (text, part) => text.split(part).length - 1;

// [view, the function after it, the heading as one text, its element and classes]
const HEADINGS = [
  ['rv', 'ul', 'Latest transactions', 'a.jsx("h1",{className:"text-4xl mb-2 text-white",children:'],
  ['lv', 'Xo', 'Network analytics', 'a.jsx("h1",{className:"text-4xl mb-2 text-white",children:'],
  ['pv', 'mv', 'Liquidity pools', 'a.jsx("h1",{className:"text-4xl mb-2 text-white",children:'],
  ['mv', 'hv', 'Network validators', 'a.jsx("h1",{className:"text-4xl mb-2 text-white",children:'],
];

test('each split heading is one plain sentence-case text in its own view', () => {
  for (const [view, next, heading, opening] of HEADINGS) {
    const text = between(view, next);
    assert.equal(count(text, `${opening}"${heading}"})`), 1, heading);
    const [lead, word] = heading.split(' ');
    assert.equal(count(text, `"${lead} ",a.jsx("span"`), 0, `${heading} keeps no two-tone span`);
    assert.equal(count(text, `children:"${word[0].toUpperCase() + word.slice(1)}"})]`), 0, `${heading} keeps no accented word`);
  }
  // The block page's title is "Block 123", the unit the history pages already use for a block.
  const block = between('sv', 'dl');
  assert.equal(count(block, 'a.jsx("h1",{className:"text-3xl font-display font-bold text-white",children:"Block "+t.slot})'), 1);
  assert.equal(count(block, '"Block ",a.jsxs("span"'), 0);
});

test('no heading in the compiled views is still split into words and a styled element', () => {
  const inline = '(?:span|strong|b|em|i|mark|small|a)';
  // Words first ("Latest " + <span>…</span>) or the styled element first (<span>…</span> + " pools").
  // A label that ends in a colon ("Status: " + value) keeps its order in every language and is allowed.
  const wordsFirst = new RegExp(`a\\.jsxs\\("h[1-6]",\\{[^{}]*children:\\["((?:[^"\\\\]|\\\\.)*)",a\\.jsxs?\\("${inline}"`, 'gu');
  const elementFirst = new RegExp(`a\\.jsxs\\("h[1-6]",\\{[^{}]*children:\\[a\\.jsxs?\\("${inline}",\\{[^{}]*\\}\\),"((?:[^"\\\\]|\\\\.)*)"`, 'gu');
  const split = [...views.matchAll(wordsFirst), ...views.matchAll(elementFirst)]
    .map(match => match[1]).filter(words => /\p{L}/u.test(words) && !/:\s*$/.test(words));
  assert.deepEqual(split, []);
});

test('the source catalog holds each heading and tab title whole, and not the loose words', () => {
  const strings = new Set(catalog.strings);
  for (const [, , heading] of HEADINGS) assert.ok(strings.has(heading), heading);
  for (const title of ['Xeris Explorer', 'Xeris Mainnet Beta Explorer', 'Xeris Testnet Explorer']) assert.ok(strings.has(title), title);
  for (const loose of ['Latest', 'Analytics']) assert.equal(strings.has(loose), false, loose);
  // "Block 123" is answered by the existing block pattern.
  assert.ok(catalog.patterns.some(pattern => new RegExp(pattern.match, 'u').test('Block 186363')));
});

// A synthetic bundle: each view in order, with the original split headings.
const split = (lead, word) => `a.jsxs("h1",{className:"text-4xl mb-2 text-white",children:["${lead}",a.jsx("span",{className:"text-brand-vibrant",children:"${word}"})]})`;
const BLOCK = 'a.jsxs("h1",{className:"text-3xl font-display font-bold text-white",children:["Block ",a.jsxs("span",{className:"text-brand-vibrant",children:["#",t.slot]})]})';
const synthetic = [
  `function sv(){return ${BLOCK}}function dl(){}`,
  `function rv(){return ${split('Latest ', 'Transactions')}}function ul(){}`,
  `function lv(){return ${split('Network ', 'Analytics')}}function Xo(){}`,
  `function pv(){return ${split('Liquidity ', 'Pools')}}`,
  `function mv(){return ${split('Network ', 'Validators')}}function hv(){}`,
].join('');

function runPatch(t, inputs) {
  const script = ['import sys, json', 'sys.path.insert(0, sys.argv[1])', 'import ui_text', 'results = []',
    'for text in json.loads(sys.stdin.read()):',
    '    try:',
    '        code, asserted = ui_text.apply(text); results.append([code, asserted])',
    '    except RuntimeError as error:',
    '        results.append(str(error))',
    'print(json.dumps(results))'].join('\n');
  const run = spawnSync('python3', ['-B', '-c', script, root], {input: JSON.stringify(inputs), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024});
  if (run.error) { t.skip('python3 is not available here'); return null; }
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('the patch module asserts every heading once and refuses a bundle it cannot patch completely', t => {
  const first = runPatch(t, [synthetic]);
  if (!first) return;
  const [[patched, asserted]] = first;
  assert.equal(asserted, 5);
  for (const heading of ['Latest transactions', 'Network analytics', 'Liquidity pools', 'Network validators']) assert.equal(count(patched, `children:"${heading}"})`), 1);
  assert.equal(count(patched, 'children:"Block "+t.slot})'), 1);
  assert.equal(count(patched, 'text-brand-vibrant'), 0);
  const [repeated, missingView, missingHeading, doubled] = runPatch(t, [
    patched,
    synthetic.replace('function Xo(){}', ''),
    synthetic.replace(split('Liquidity ', 'Pools'), '"Pools"'),
    synthetic.replace('function mv(){', `function mv(){${split('Network ', 'Validators')};`),
  ]);
  assert.equal(repeated, 'ui_text: the bundle already carries these patches');
  assert.equal(missingView, 'ui_text, lv: view boundary changed');
  assert.equal(missingHeading, 'ui_text, Liquidity pools heading: expected one match, found 0');
  assert.equal(doubled, 'ui_text, Network validators heading: expected one match, found 2');
});

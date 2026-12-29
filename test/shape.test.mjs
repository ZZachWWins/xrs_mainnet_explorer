// The site has one shape rule: no pill shapes anywhere. Fields, chips, tags and
// badges have small corners; only true circles (icons, dots, spinners) are round.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';

const root = new URL('../src/', import.meta.url);
const files = ['explorer.css', ...readdirSync(new URL('styles/', root)).filter(name => name.endsWith('.css')).sort().map(name => 'styles/' + name)];
// Selectors that draw a genuine circle: equal width and height, never text inside a capsule.
const CIRCLE = /(ring|circle|spinner|dot|pulse|avatar|glossary-button|glossary-mark|::before|::after|:before|:after)/;
const MAX_CORNER_PX = 16;

function rules(css) {
  const out = [], body = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) out.push({selector: match[1].trim(), declarations: match[2]});
  return out;
}

test('no stylesheet draws a pill shape', () => {
  const offenders = [];
  for (const file of files) {
    for (const {selector, declarations} of rules(readFileSync(new URL(file, root), 'utf8'))) {
      for (const radius of declarations.matchAll(/border(?:-[a-z]+){0,2}-radius\s*:\s*([^;]+)/g)) {
        const value = radius[1].replace(/!important/, '').trim();
        if (/var\(--x-radius/.test(value)) continue;
        const sizes = [...value.matchAll(/(\d*\.?\d+)(px|rem|em|%|vw|vh)?/g)].map(([, number, unit]) => ({number: Number(number), unit: unit || 'px'}));
        const round = sizes.some(({number, unit}) => unit === '%' ? number >= 40 : unit === 'px' ? number > MAX_CORNER_PX : number >= 1.25);
        if (round && !CIRCLE.test(selector)) offenders.push(`${file}: ${selector} { border-radius: ${value} }`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('the compiled interface has its pill-shaped chips squared off', () => {
  const shape = readFileSync(new URL('styles/90-shape.css', root), 'utf8');
  const bundle = readFileSync(new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8');
  const classes = new Set([...bundle.matchAll(/className:"([^"]*\brounded-full\b[^"]*)"/g)].map(match => match[1]));
  // Any rounded-full element that holds text or is a bar must be matched by an override; circles are left alone.
  const circle = name => /\b(w-\d+\s+h-\d+|h-\d+\s+w-\d+)\b/.test(name) || /\bp-\d\b/.test(name) && !/\bp[xy]-/.test(name) || /\bblur-/.test(name) || /animate-spin/.test(name);
  const covered = name => /\bpy-2\b/.test(name) && /\bpx-4\b/.test(name) || /\bpx-3\b/.test(name) && /\bpy-1\b/.test(name) || /\bpy-1\.5\b/.test(name) || /\bh-1\.5\b/.test(name) || /\bh-full\b/.test(name);
  assert.deepEqual([...classes].filter(name => !circle(name) && !covered(name)), []);
  for (const selector of ['.rounded-full.py-2.px-4', '.rounded-full.px-3.py-1', '.rounded-full.py-1\\.5', '.h-1\\.5.rounded-full']) assert.ok(shape.includes(selector));
});

test('a status is words and color: no dot and no box around the label', () => {
  const shape = readFileSync(new URL('styles/90-shape.css', root), 'utf8');
  assert.match(shape, /\.history-outcome::before,\.history-status::before\{content:none\}/);
  assert.match(shape, /\.history-outcome,\.history-status\{[^}]*border:0;[^}]*background:none/);
  assert.match(shape, /#network-status::before\{content:none\}/);
  // The override must stay last so nothing later can draw the dot or box again.
  assert.equal(files.at(-1), 'styles/90-shape.css');
});

test('a direction word and a lone figure are plain text, not boxed chips', () => {
  const shape = readFileSync(new URL('styles/90-shape.css', root), 'utf8');
  assert.match(shape, /\.activity-direction,[^{]*\{[^}]*padding:0;border:0;[^}]*background:none[;}]/);
  // Set like the text around it: the same size, no widened letters.
  assert.match(shape, /\.activity-direction,[^{]*\{[^}]*font-size:14px;line-height:1\.5;letter-spacing:normal\}/);
  assert.match(shape, /#root span\.w-fit\.rounded\.text-xs\.font-bold\{padding:0;[^}]*background:none/);
  // The compiled fee figure is the only element these classes select.
  const bundle = readFileSync(new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8');
  const chips = [...bundle.matchAll(/className:"([^"]*)"/g)].map(match => match[1].split(/\s+/))
    .filter(names => ['w-fit', 'rounded', 'text-xs', 'font-bold'].every(name => names.includes(name)));
  assert.ok(chips.length >= 1);
  for (const names of chips) assert.ok(names.includes('bg-brand-deep/50'));
});

test('controls and cards in the maintained stylesheets take their corners from the shape tokens', () => {
  // Only a token, a square corner, a true circle, or the corner of a decoration drawn by a pseudo-element.
  const token = /calc\(var\(--x-radius(?:-small|-card)?(?:,\d+px)?\)\s*-\s*1px\)|var\(--x-radius(?:-small|-card)?(?:,\d+px)?\)/g;
  const allowed = value => value === '50%' || value.replace(token, '').trim().split(/\s+/).every(part => part === '' || part === '0');
  const offenders = [];
  for (const file of ['explorer.css', 'styles/40-footer.css', 'styles/45-header.css', 'styles/70-home.css']) {
    for (const {selector, declarations} of rules(readFileSync(new URL(file, root), 'utf8'))) {
      for (const radius of declarations.matchAll(/border(?:-[a-z]+){0,2}-radius\s*:\s*([^;]+)/g)) {
        const value = radius[1].replace(/!important/, '').trim();
        if (!allowed(value) && !/::?(?:before|after)\b/.test(selector)) offenders.push(`${file}: ${selector} { border-radius: ${value} }`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('content boxes are rounded boxes: one card corner, larger than a control and far from a pill', () => {
  const shape = readFileSync(new URL('styles/90-shape.css', root), 'utf8');
  const tokens = Object.fromEntries([...shape.matchAll(/--x-radius(-small|-card)?:(\d+)px/g)].map(([, name, px]) => [name || '', Number(px)]));
  assert.deepEqual(Object.keys(tokens).sort(), ['', '-card', '-small']);
  assert.ok(tokens['-small'] < tokens[''] && tokens[''] < tokens['-card'] && tokens['-card'] <= 12, JSON.stringify(tokens));
  // On the overview every figure stands in its own rounded box, as do the lists and the three site links.
  const home = readFileSync(new URL('styles/70-home.css', root), 'utf8');
  for (const selector of ['.home-panel', '.home-stat', '.home-next-links a'])
    assert.match(home, new RegExp(selector.replace(/[.\s]/g, match => match === '.' ? '\\.' : '\\s') + '\\{[^}]*border-radius:var\\(--x-radius-card,10px\\)'), selector);
  assert.match(home, /\.home-stats\{[^}]*column-gap:var\(--home-gap\)/);
  assert.doesNotMatch(home, /\.home-stats\{[^}]*gap:1px/);
  // The same box shape on the other pages.
  const base = readFileSync(new URL('explorer.css', root), 'utf8');
  assert.match(base, /#root \.glass-card\{[^}]*border-radius:var\(--x-radius-card,10px\)/);
  assert.match(base, /\.history-record-section,[^{]*\{[^}]*border-radius:var\(--x-radius-card,10px\)/);
});

test('no box carries an accent stripe down one side', () => {
  // A colored bar on one edge of a box (a thick one-sided border, or an inset shadow used as one) is not part of this design.
  const offenders = [];
  for (const file of files) {
    for (const {selector, declarations} of rules(readFileSync(new URL(file, root), 'utf8'))) {
      for (const shadow of declarations.matchAll(/box-shadow\s*:\s*([^;]+)/g))
        if (/inset\s+-?[1-9]\d*px\s+0(?:px)?\s+0(?:px)?\s/.test(shadow[1] + ' ')) offenders.push(`${file}: ${selector} { box-shadow: ${shadow[1].trim()} }`);
      for (const side of declarations.matchAll(/border-(?:left|right|inline-start|inline-end)\s*:\s*([^;]+)/g)) {
        const width = /(\d*\.?\d+)px/.exec(side[1]);
        if (width && Number(width[1]) > 1) offenders.push(`${file}: ${selector} { one-sided border: ${side[1].trim()} }`);
      }
      for (const width of declarations.matchAll(/border-(?:left|right|inline-start|inline-end)-width\s*:\s*(\d*\.?\d+)px/g))
        if (Number(width[1]) > 1) offenders.push(`${file}: ${selector} { one-sided border width: ${width[1]}px }`);
    }
  }
  assert.deepEqual(offenders, []);
  // The compiled views have none either.
  const bundle = readFileSync(new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8');
  assert.deepEqual([...bundle.matchAll(/className:"([^"]*\bborder-[lr]-[2-9][^"]*)"/g)].map(match => match[1]), []);
});

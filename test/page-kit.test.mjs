// The headings every page shares and the copy button (src/page-kit.mjs). A tiny stand-in for
// React is enough: the kit only builds elements and keeps one piece of state.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createPageKit, RECORD_ICONS, PAGE_KIT_TEXT} from '../src/page-kit.mjs';

function harness(tools = {}) {
  const states = []; let at = 0;
  const React = {createElement: (type, props, ...children) => ({type, props: props || {}, children: children.flat().filter(child => child !== null && child !== undefined && child !== false)}),
    useState(initial) { const index = at++; if (!(index in states)) states[index] = initial; return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }]; }};
  const timers = [];
  const kit = createPageKit(React, {Link: 'Link', setTimeout: (run, ms) => { timers.push({run, ms}); return timers.length; }, ...tools});
  const draw = (Component, props) => { at = 0; return expand(Component(props)); };
  // Components nested inside are drawn too, each with its own run of state.
  const expand = node => !node || typeof node !== 'object' ? node : typeof node.type === 'function' ? expand(node.type({...node.props, children: node.children}))
    : {...node, children: node.children.map(expand)};
  return {kit, draw, timers, React};
}
const find = (node, test) => !node || typeof node !== 'object' ? [] : [...(test(node) ? [node] : []), ...node.children.flatMap(child => find(child, test))];
const cls = name => node => String(node.props.className || '').split(' ').includes(name);
const text = node => typeof node === 'string' ? node : !node || typeof node !== 'object' ? '' : node.children.map(text).join('');

test('a list page heading: the title, its explanation bubble, one sentence and a note on the right', () => {
  const Term = ({id, children}) => ({type: 'term', props: {id}, children});
  const {kit, draw} = harness({kit: {Term}});
  const head = draw(kit.PageHeader, {title: 'Validators', hint: 'validator', lede: 'The wallets that take turns adding blocks.', aside: 'Updated just now'});
  assert.equal(head.type, 'header'); assert.equal(head.props.className, 'page-head');
  const title = find(head, cls('page-title'))[0];
  assert.equal(title.type, 'h1'); assert.equal(text(title), 'Validators');
  assert.equal(find(title, node => node.type === 'term')[0].props.id, 'validator');
  assert.equal(text(find(head, cls('page-lede'))[0]), 'The wallets that take turns adding blocks.');
  assert.equal(text(find(head, cls('page-head-aside'))[0]), 'Updated just now');
  // Without a kit, or without a bubble, the heading is the plain word.
  const plain = harness().draw(harness().kit.PageHeader, {title: 'Tokens', hint: 'token'});
  assert.equal(text(find(plain, cls('page-title'))[0]), 'Tokens'); assert.equal(find(plain, cls('page-lede')).length, 0);
});

test('a record heading: the way back, an icon, what the record is, and its full identifier with a copy button', () => {
  const {kit, draw} = harness();
  const id = '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj';
  const head = draw(kit.RecordHeader, {back: {to: '/balances', label: 'Back to Wallets'}, icon: 'wallet', title: 'Wallet', id, copyLabel: 'Copy address'});
  const back = find(head, cls('record-back'))[0];
  assert.equal(back.type, 'Link'); assert.equal(back.props.to, '/balances'); assert.equal(text(back), 'Back to Wallets');
  assert.equal(find(head, cls('record-tile'))[0].props['aria-hidden'], 'true');
  assert.equal(find(head, cls('record-title'))[0].type, 'h1');
  // The identifier is chain data: shown whole and left alone by the page translator.
  const shown = find(head, cls('record-id'))[0];
  assert.equal(text(shown), id); assert.equal(shown.props.translate, 'no');
  const button = find(head, node => node.type === 'button')[0];
  assert.equal(button.props['aria-label'], 'Copy address 8TfDYQe6ceub…BUzxgAr8Tj');
  // An icon the kit does not have is left out rather than drawn wrong; no back link is drawn without an address.
  const bare = draw(kit.RecordHeader, {icon: 'rocket', title: 'Block 5', back: {label: 'Back'}});
  assert.equal(find(bare, cls('record-tile')).length, 0); assert.equal(find(bare, cls('record-back')).length, 0);
  assert.deepEqual(RECORD_ICONS, ['wallet', 'block', 'transaction', 'token', 'pool', 'contract', 'validator']);
});

test('the copy button copies, says so, and says when it could not', async () => {
  const copied = [];
  const good = harness({clipboard: () => ({writeText: async value => { copied.push(value); }})});
  let button = good.draw(good.kit.CopyButton, {value: 'abc', label: 'Copy hash'});
  assert.equal(button.props.title, 'Copy hash');
  await button.props.onClick();
  assert.deepEqual(copied, ['abc']);
  button = good.draw(good.kit.CopyButton, {value: 'abc', label: 'Copy hash'});
  assert.equal(button.props.title, 'Copied'); assert.ok(button.props.className.includes('is-copied'));
  good.timers.shift().run();
  assert.equal(good.draw(good.kit.CopyButton, {value: 'abc', label: 'Copy hash'}).props.title, 'Copy hash');
  const bad = harness({clipboard: () => null});
  await bad.draw(bad.kit.CopyButton, {value: 'abc'}).props.onClick();
  assert.equal(bad.draw(bad.kit.CopyButton, {value: 'abc'}).props.title, 'Copy failed. Try again.');
  for (const word of PAGE_KIT_TEXT) assert.equal(typeof word, 'string');
});

test('the shared headings use the design tokens only, and the page gutter is one token', () => {
  const css = readFileSync(new URL('../src/styles/26-page-kit.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const radius of css.match(/border-radius:[^;}]+/g) || []) assert.match(radius, /var\(--x-radius(?:-small|-card)?,/, radius);
  assert.match(css, /:root\{--x-gutter:40px\}/); assert.match(css, /@media\(max-width:767px\)\{:root\{--x-gutter:16px\}\}/);
  assert.doesNotMatch(css, /border-(?:left|right|inline-start|inline-end):\s*[2-9]/, 'no accent stripe down a side');
});

// Synthetic data only. Covers the glossary wording rules and the "?" help
// component, rendered with a minimal React stand-in and a fake document.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {GLOSSARY, glossaryEntry, createGlossary} from '../src/glossary.mjs';

const REQUIRED = ['block', 'slot', 'transaction', 'signature', 'address', 'balance', 'xrs', 'xusdc', 'fiat-value', 'market-cap',
  'circulating-supply', 'total-staked', 'validator', 'proposer', 'staking', 'token', 'pool', 'contract', 'outcome-confirmed',
  'outcome-included', 'outcome-failed', 'outcome-partial', 'outcome-recorded', 'direction', 'archive', 'live-node', 'block-time',
  'network', 'first-activity', 'wrapped-xrs', 'native-transfer', 'contract-call', 'token-transfer'];
const sentences = text => text.split(/(?<=[.!?])\s+(?=[A-Z0-9(+−])/);
const words = entry => `${entry.term} ${entry.short} ${entry.long}`;

// ---- A minimal React: function components, the three hooks the glossary may use, and refs. ----
function createReact() {
  const instances = new Map(), hosts = new Map();
  let frame = null, dirty = false, pending = [], element = null, tree = [], environment = {}, renders = 0, stale = 0;
  const hook = create => { const {instance} = frame, index = frame.index++; if (!(index in instance.hooks)) instance.hooks[index] = create(); return instance.hooks[index]; };
  const React = {
    createElement: (type, props, ...children) => ({type, props: props ?? {}, children}),
    useState(initial) {
      const cell = hook(() => {
        const state = {value: typeof initial === 'function' ? initial() : initial}, owner = frame.instance;
        state.set = next => {
          if (owner.dead) { stale++; return; }
          const value = typeof next === 'function' ? next(state.value) : next;
          if (!Object.is(value, state.value)) { state.value = value; dirty = true; }
        };
        return state;
      });
      return [cell.value, cell.set];
    },
    useRef: initial => hook(() => ({current: initial})),
    useEffect(run, deps) {
      const cell = hook(() => ({effect: true, deps: null, cleanup: null}));
      if (cell.deps === null || !deps || deps.some((value, index) => !Object.is(value, cell.deps[index]))) pending.push({cell, run});
      cell.deps = deps ?? [];
    },
  };
  class Host {
    constructor(type) { this.type = type; this.props = {}; this.children = []; this.parent = null; this.style = {}; this.topLayer = false; this.shows = 0; this.focused = 0; }
    contains(other) { for (let node = other; node; node = node.parent) if (node === this) return true; return false; }
    getBoundingClientRect() { return environment.layout(this); }
    focus() { this.focused++; environment.document.activeElement = this; }
    get text() { return this.children.map(child => typeof child === 'string' ? child : child.text).join(''); }
  }
  function build(node, path, parent, seen) {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (Array.isArray(node)) return node.flatMap((child, index) => build(child, `${path}.${index}`, parent, seen));
    if (typeof node !== 'object') return [String(node)];
    const key = `${path}/${typeof node.type === 'function' ? node.type.name : node.type}`;
    seen.add(key);
    if (typeof node.type === 'function') {
      if (!instances.has(key)) instances.set(key, {hooks: []});
      const outer = frame; frame = {instance: instances.get(key), index: 0};
      let rendered;
      try { rendered = node.type({...node.props, ...(node.children.length ? {children: node.children.length === 1 ? node.children[0] : node.children} : {})}); }
      finally { frame = outer; }
      return build(rendered, key, parent, seen);
    }
    if (!hosts.has(key)) { const made = new Host(node.type); if (environment.topLayer) made.showPopover = function () { this.shows++; if (environment.topLayer === 'refused') throw new Error('not connected'); this.topLayer = true; }; hosts.set(key, made); }
    const host = hosts.get(key), {ref, ...props} = node.props;
    Object.assign(host, {props, parent, style: {...props.style}, ref: ref ?? null});
    host.children = node.children.flatMap((child, index) => build(child, `${key}.${index}`, host, seen));
    if (ref) ref.current = host;
    return [host];
  }
  const drop = (store, seen, release) => { for (const [key, value] of store) if (!seen.has(key)) { store.delete(key); release(value); } };
  function commit() {
    for (let turn = 0; turn < 25; turn++) {
      dirty = false; pending = []; renders++;
      const seen = new Set();
      tree = element === null ? [] : build(element, 'root', null, seen);
      drop(hosts, seen, host => { if (host.ref?.current === host) host.ref.current = null; });
      drop(instances, seen, instance => { instance.dead = true; for (const cell of instance.hooks) if (cell?.effect) { cell.cleanup?.(); cell.cleanup = null; } });
      for (const {cell, run} of pending) { cell.cleanup?.(); const cleanup = run(); cell.cleanup = typeof cleanup === 'function' ? cleanup : null; }
      if (!dirty) return;
    }
    assert.fail('render did not settle');
  }
  const walk = function* (nodes) { for (const node of nodes) if (typeof node !== 'string') { yield node; yield* walk(node.children); } };
  return {
    React,
    render(next, options = {}) { environment = options; element = next; commit(); },
    unmount() { element = null; commit(); },
    /** Re-renders only when some state changed, as React does. */
    flush() { if (dirty) commit(); },
    get tree() { return tree; },
    get renders() { return renders; },
    /** State updates sent to a component after it was unmounted. */
    get stale() { return stale; },
    all: predicate => [...walk(tree)].filter(predicate),
    byClass(name) { return this.all(node => String(node.props.className ?? '').split(' ').includes(name)); },
  };
}

// ---- A fake document: listeners, a viewport and something to measure. ----
function createEnvironment({width = 390, height = 700, anchor = {left: 100, top: 100}, note = {width: 300, height: 120},
  origin = {left: 0, top: 0}, topLayer = true, measurable = true, resizeObserver = true} = {}) {
  const target = () => {
    const listeners = [];
    return {listeners,
      addEventListener(type, handler, capture = false) { listeners.push({type, handler, capture}); },
      removeEventListener(type, handler, capture = false) { const index = listeners.findIndex(l => l.type === type && l.handler === handler && l.capture === capture); if (index >= 0) listeners.splice(index, 1); },
      dispatch(type, event = {}) { for (const listener of listeners.filter(l => l.type === type)) listener.handler(event); }};
  };
  const view = Object.assign(target(), {innerWidth: width, innerHeight: height}), observers = [];
  if (resizeObserver) view.ResizeObserver = class {
    constructor(callback) { if (resizeObserver === 'refused') throw new Error('blocked'); this.callback = callback; this.targets = []; observers.push(this); }
    observe(element) { this.targets.push(element); }
    disconnect() { observers.splice(observers.indexOf(this), 1); }
  };
  const document = Object.assign(target(), {documentElement: {clientWidth: width, clientHeight: height}, body: {}, defaultView: view});
  document.activeElement = document.body;
  const state = {anchor: {...anchor}, note: {...note}, origin: {...origin}, measurable};
  const px = value => Number.parseFloat(value) || 0;
  const layout = host => {
    if (!state.measurable) throw new Error('layout is unavailable');
    if (host.props.className === 'glossary-button') return {left: state.anchor.left, top: state.anchor.top, width: 20, height: 20};
    const base = host.topLayer ? {left: 0, top: 0} : state.origin;
    return {left: base.left + px(host.style.left), top: base.top + px(host.style.top), width: state.note.width, height: state.note.height};
  };
  return {document, view, state, layout, topLayer, observers,
    /** Everything still attached to the page: event listeners and size observers. */
    listenerCount: () => document.listeners.length + view.listeners.length + observers.length};
}

function mount(build, options = {}) {
  const ui = createReact(), env = createEnvironment(options);
  const glossary = createGlossary(ui.React, {document: env.document});
  ui.render(build(ui.React.createElement, glossary), env);
  const button = (index = 0) => ui.byClass('glossary-button')[index];
  const press = (index = 0, event = {}) => { button(index).props.onClick(event); ui.flush(); };
  return {ui, env, glossary, button, press, notes: () => ui.all(node => node.props.role === 'note'), note: () => ui.all(node => node.props.role === 'note')[0] ?? null};
}

// ---- The words ----
test('every term a first-time reader meets has an entry', () => {
  for (const id of REQUIRED) assert.ok(Object.hasOwn(GLOSSARY, id), `missing glossary entry: ${id}`);
  assert.ok(Object.isFrozen(GLOSSARY));
  assert.throws(() => { 'use strict'; GLOSSARY.block.short = 'changed'; }, TypeError);
});

test('each entry is a term, one short plain sentence and one to three sentences of detail', () => {
  const terms = new Set();
  for (const [id, entry] of Object.entries(GLOSSARY)) {
    assert.match(id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, id);
    assert.deepEqual(Object.keys(entry), ['term', 'short', 'long'], id);
    assert.ok(Object.isFrozen(entry), id);
    for (const field of ['term', 'short', 'long']) {
      assert.equal(typeof entry[field], 'string', `${id}.${field}`);
      assert.equal(entry[field], entry[field].trim(), `${id}.${field} has stray space`);
      assert.doesNotMatch(entry[field], /[<>{}\n\t]| {2}/, `${id}.${field} must be plain text`);
    }
    // A term is the label the reader clicked, so it can be as long as the longest label ("Lifetime receiving wallets").
    assert.ok(entry.term.length >= 2 && entry.term.length <= 26, `${id} term length`);
    assert.ok(!terms.has(entry.term), `${id} repeats the term "${entry.term}"`); terms.add(entry.term);
    assert.ok(entry.short.length >= 20 && entry.short.length <= 110, `${id} short is ${entry.short.length} characters`);
    assert.match(entry.short, /^[A-Z"'].*\.$/, `${id} short is a sentence`);
    assert.equal(sentences(entry.short).length, 1, `${id} short is one sentence`);
    assert.ok(entry.long.length >= 40 && entry.long.length <= 240, `${id} long is ${entry.long.length} characters`);
    assert.match(entry.long, /^[A-Z"'].*\.$/, `${id} long ends as a sentence`);
    assert.ok(sentences(entry.long).length >= 1 && sentences(entry.long).length <= 3, `${id} long has ${sentences(entry.long).length} sentences`);
    assert.notEqual(entry.long, entry.short, `${id} long must add something`);
    // Sentences stay short enough to read on a phone, and jargon stays out.
    for (const sentence of [...sentences(entry.short), ...sentences(entry.long)]) assert.ok(sentence.split(/\s+/).length <= 30, `${id}: sentence is too long`);
    assert.doesNotMatch(words(entry), /\b(?:RPC|API|JSON|schema|endpoint|Merkle|cryptograph\w*|consensus|finality|proof[- ]of|PoH|bps|basis points|lamports?|utilis\w*|leverag\w*)\b/i, `${id} uses jargon`);
  }
});

test('no entry overclaims: nothing is promised, exact or risk-free', () => {
  // A stated number of seconds would be a promise of speed; the unit in "Transactions per second" is only a name.
  const banned = [/guarantee/i, /\binstant/i, /\bimmediate/i, /risk[- ]?free/i, /\balways\b/i, /\bnever\b/i, /\bsafe(?:ly|st|r|ty)?\b/i, /\bsecure/i, /\bprofit/i,
    /\bearn/i, /\byield/i, /\bAPY\b/i, /\binvest/i, /\bcertain(?:ly|ty)?\b/i, /\bexact(?:ly)?\b/i, /\bprecise/i, /\bperfect/i, /\b100\s?%/, /\birreversibl/i,
    /\bfinal(?:ity|ised|ized)?\b/i, /\btrustless/i, /\bunhackable/i, /cannot (?:fail|be lost|be changed)/i, /\d\s*(?:milli)?seconds?\b/i, /\bfastest\b/i,
    /\bmax(?:imum)? supply\b/i, /\bcapped\b/i, /\bbacked\b/i, /\bpegged\b/i, /\bredeem/i];
  for (const [id, entry] of Object.entries(GLOSSARY)) for (const pattern of banned) assert.doesNotMatch(words(entry), pattern, `${id} overclaims (${pattern})`);
});

test('every entry is a neutral definition: no disclaimer, warning or self-protective sentence', () => {
  // A help note says what a word means. It does not warn, hedge or explain what the explorer will not do.
  const hedges = [/promise/i, /\badvice\b/i, /\bestimate/i, /≈/, /read as a guide/i, /does not mean/i, /\bno value\b/i, /not guessed/i, /does not (?:claim|assume|show|know|label|work)/i,
    /do not assume/i, /not a sign of/i, /\bmay (?:show|differ|be out of date)\b/i, /not hidden/i, /does not make up/i, /cannot show/i, /\bthe explorer (?:does|could|cannot|will) not\b/i,
    /\bbe sure\b/i, /\bcheck the\b/i, /\bwarning\b/i, /\bat your own\b/i];
  for (const [id, entry] of Object.entries(GLOSSARY)) for (const pattern of hedges) assert.doesNotMatch(words(entry), pattern, `${id} hedges (${pattern})`);
});

test('money and status entries say where figures come from, in plain words', () => {
  const text = id => words(GLOSSARY[id]);
  assert.deepEqual(GLOSSARY['fiat-value'], {term: 'Value', short: 'What an amount is worth in dollars or your chosen currency, at the current XRS price.',
    long: 'The price comes from the on-chain XRS / xUSDC pool, with 1 xUSDC shown as $1. Other currencies are converted from dollars with a daily reference rate.'});
  assert.equal(GLOSSARY['market-cap'].short, 'What all circulating XRS is worth at the current XRS price.');
  assert.equal(GLOSSARY['market-cap'].long, 'It is the circulating supply multiplied by the XRS price in one on-chain pool, and it moves with that price.');
  assert.match(text('circulating-supply'), /supply feed/); assert.match(text('circulating-supply'), /multiplied by the XRS price/);
  assert.equal(GLOSSARY.xusdc.long, 'The explorer reads the XRS price from the XRS / xUSDC pool and shows 1 xUSDC as 1 US dollar.');
  assert.match(text('xrs'), /9 decimal places/);
  assert.match(text('network'), /Mainnet/); assert.match(text('network'), /Testnet/); assert.match(text('network'), /separate/);
  assert.match(text('first-activity'), /earliest transaction/); assert.match(text('first-activity'), /date and time/);
  assert.equal(GLOSSARY.stake.long, 'The Amount column shows how much XRS was staked. Unstake is the same step in reverse.');
  assert.match(text('staking'), /into and out of stake/); assert.match(text('staking'), /Validators page/);
  assert.match(text('validator'), /stake and the number of blocks it has proposed\.$/);
  assert.match(text('blocks-proposed'), /running count/);
  assert.match(text('outcome-recorded'), /neutral label/); assert.match(text('outcome-recorded'), /result of a transaction is unknown/);
  assert.match(text('outcome-included'), /in a block and its result is not known yet/);
  assert.match(text('outcome-partial'), /at least one did not/); assert.match(text('outcome-partial'), /separate instructions/);
  assert.match(text('holders'), /live node/); assert.match(text('pool'), /XRS \/ xUSDC pool\.$/);
  for (const way of ['In', 'Out', 'Self']) assert.match(text('direction'), new RegExp(`\\b${way}\\b`));
  // A row names the instruction that matters to the page being read, which is not always the
  // first one, so "+1" is explained as a count of the others and not as an order.
  assert.match(text('instruction'), /\+1/); assert.doesNotMatch(text('instruction'), /after the first/);
  assert.match(text('archive'), /Mainnet/); assert.match(text('live-node'), /only recent transactions/);
  // The outcome labels a reader sees map straight onto ids: 'outcome-' + label in lower case.
  for (const label of ['Confirmed', 'Included', 'Failed', 'Partial', 'Recorded', 'Success']) assert.equal(GLOSSARY['outcome-' + label.toLowerCase()].term, label);
});

test('the token pages\' words each have an entry, and every id those pages ask for exists', () => {
  // The token pages' entries: new, reused and changed.
  for (const id of ['lifetime-tokens', 'token-order', 'xeris-list', 'network-token', 'lookalike-token', 'lifetime-issued', 'supply-limit',
    'mint-authority', 'launchpad', 'launch-goal', 'pool-price', 'price-floor', 'token-value', 'holders-count', 'in-pools', 'token-movements',
    'wallet-tokens', 'receiving-wallets', 'total-supply', 'token-id', 'decimals', 'lifetime-sends', 'lifetime-burned', 'last-moved', 'day-change',
    'pool-trades', 'trade-wallet', 'search-order', 'launch-starter', 'last-visit']) assert.ok(Object.hasOwn(GLOSSARY, id), `missing glossary entry: ${id}`);
  // The ids the pages pass to term(), hint() or a header's hint, read from their source, so a new bubble cannot point at nothing.
  const asked = new Set();
  for (const file of ['token-views.mjs', 'market-views.mjs', 'money-views.mjs', 'wallet-views.mjs', 'wallets-views.mjs', 'history-views.mjs', 'navigation.mjs']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    for (const match of source.matchAll(/\b(?:term|hint)\(\s*'([a-z0-9-]+)'|\bhint:\s*'([a-z0-9-]+)'|\bHint,\s*\{id:\s*'([a-z0-9-]+)'/g)) asked.add(match[1] ?? match[2] ?? match[3]);
  }
  for (const id of ['xeris-list', 'holders-count', 'launch-starter', 'search-order', 'last-moved', 'last-visit', 'pool-trades', 'day-change'])
    assert.ok(asked.has(id), `the scan finds the id ${id}`);
  for (const id of asked) assert.ok(Object.hasOwn(GLOSSARY, id), `a page asks for the glossary id ${id}, which has no entry`);
  // The design's own words for these entries.
  assert.deepEqual(GLOSSARY['xeris-list'].short, 'Tokens whose ID the Xeris team has checked, since anyone can copy a name but not an ID.');
  assert.match(GLOSSARY['xeris-list'].long, /^"Made by the Xeris network" marks the network's own tokens\. "Checked by Xeris" marks a project token whose ID the team checked against what its maker published\. Tokens are added by hand/);
  // The list is kept by hand: the bubble offers no way to ask for a place on it and no time it takes.
  assert.doesNotMatch(GLOSSARY['xeris-list'].long, /\b(?:apply|request|submit|form|contact|within)\b/i);
  assert.deepEqual(GLOSSARY['receiving-wallets'], {term: 'Lifetime receiving wallets', short: 'How many different wallets have ever received this token.',
    long: "It counts a mint or a send that went through, over the chain's whole life. Trades in pools and launches are not counted here."});
  assert.deepEqual(GLOSSARY['lifetime-issued'], {term: 'Lifetime issued', short: 'All the units of this token ever issued.',
    long: 'It includes any units burned since. Total supply is what exists now.'});
  assert.deepEqual(GLOSSARY['token-value'], {term: 'Token value', short: 'What this amount would fetch right now.',
    long: "Most tokens are counted at what their pool would pay for the whole amount right now, after the pool's fee. A large amount moves the price, so it fetches less per token than a small one. wXRS is counted at the XRS price and xUSDC as dollars."});
  // A pool's page lists its trades and a launch contract's page its figures, so the bubble says where they are.
  assert.deepEqual(GLOSSARY['token-movements'], {term: 'Movements', short: 'Every issue, send and burn of this token.',
    long: "Trades in a pool are listed on the pool's page. A launch contract's page shows how much it has raised and how many trades it has had."});
  // What the archive does not count is named one way everywhere: trades in pools and launches.
  for (const id of ['receiving-wallets', 'wallet-tokens', 'lifetime-sends', 'last-moved']) {
    assert.match(words(GLOSSARY[id]), /trades in pools and launches/i, id);
    assert.doesNotMatch(words(GLOSSARY[id]), /launch buys|buys during a launch/i, id);
  }
  assert.equal(GLOSSARY['last-moved'].short, 'The last issue, send or burn of this token that went through.');
  assert.match(GLOSSARY['search-order'].long, /Being older does not make a token the real one: only the ID tells them apart\.$/);
  assert.equal(GLOSSARY['launch-starter'].short, "The wallet that started this token's launch.");
  assert.equal(GLOSSARY['day-change'].short, 'How the price in this pool moved, and how many trades the pool had, in the last 24 hours.');
  assert.equal(GLOSSARY['pool-trades'].short, 'Every trade in this pool that went through.');
  assert.equal(GLOSSARY['trade-wallet'].short, 'The wallet that signed the trade.');
  assert.equal(GLOSSARY['last-visit'].short, 'When you last opened this page.');
  assert.equal(GLOSSARY['holders-count'].long, 'It counts the holders the network lists. Tokens sitting in a pool are not counted as held by a wallet.');
  assert.match(GLOSSARY['token-id'].long, /^Anyone can copy a name or a symbol\. No one can copy an ID/);
  // The bubble sits on every "Right to issue more" row, whatever the token's issuing rule, so it says only what the node
  // reports: who holds the right. It claims no rule (who alone may mint, or that the supply limit holds) the page cannot know.
  assert.equal(GLOSSARY['mint-authority'].long,
    'The network names this wallet or contract as the one that may issue new units. "No one" means the network names nobody with this right.');
  assert.doesNotMatch(words(GLOSSARY['mint-authority']), /\bonly\b|up to the supply limit/i);
  // Whole-life counts say "Lifetime".
  for (const id of ['lifetime-tokens', 'lifetime-issued', 'receiving-wallets', 'lifetime-sends', 'lifetime-burned']) assert.match(GLOSSARY[id].term, /^Lifetime /, id);
});

test('token amounts are explained in whole tokens, with raw units only as the fallback', () => {
  for (const id of ['token-transfer', 'token-mint', 'token-burn']) {
    assert.match(GLOSSARY[id].long, /whole tokens, with the token's symbol/, id);
    assert.doesNotMatch(GLOSSARY[id].long, /Any amount on the row is in raw units/, id);
  }
  assert.match(GLOSSARY['token-transfer'].long, /If the symbol or decimals cannot be read, it is in raw units/);
  assert.match(GLOSSARY['raw-units'].long, /only when its symbol or decimals cannot be read/);
  // The Pools page has no "fee tier" any more.
  assert.doesNotMatch(words(GLOSSARY['pool-fee']), /fee tier/i);
  // Nothing on a token says verified, scam, safe, risk, locked, audit, freeze, trending or market cap.
  for (const id of ['xeris-list', 'network-token', 'lookalike-token', 'supply-limit', 'mint-authority', 'launchpad', 'launch-goal', 'pool-price',
    'price-floor', 'token-value', 'holders-count', 'in-pools', 'token-movements', 'wallet-tokens', 'receiving-wallets', 'lifetime-tokens', 'token-order']) {
    assert.doesNotMatch(words(GLOSSARY[id]), /\b(?:verified|unverified|scam|spam|suspicious|safe|risk\w*|locked|audit\w*|freeze|renounced|trending|hot|market cap)\b/i, id);
  }
});

test('glossaryEntry answers known ids and treats everything else as unknown', () => {
  assert.equal(glossaryEntry('block'), GLOSSARY.block);
  assert.equal(glossaryEntry('fiat-value').term, 'Value');
  for (const unknown of ['', 'Block', 'block ', 'nope', '__proto__', 'constructor', 'toString', 'hasOwnProperty', null, undefined, 0, 42, {}, [], ['block'], Symbol('block'), () => 'block'])
    assert.equal(glossaryEntry(unknown), null);
});

// ---- The component ----
test('Term renders its children followed by a labelled, collapsed "?" button', () => {
  const {ui, button, notes, env} = mount((h, {Term}) => h('p', null, h(Term, {id: 'block'}, 'Latest block')));
  const [term] = ui.byClass('glossary-term');
  assert.equal(term.type, 'span'); assert.equal(term.children[0], 'Latest block');
  assert.equal(term.children.at(-1), ui.byClass('glossary-hint')[0]);
  assert.equal(button().type, 'button'); assert.equal(button().props.type, 'button');
  assert.equal(button().props['aria-label'], 'What is Block?');
  assert.equal(button().props['aria-expanded'], 'false');
  assert.equal(button().props['aria-describedby'], undefined);
  assert.equal(button().text, '?'); assert.equal(button().children[0].props['aria-hidden'], 'true');
  assert.equal(notes().length, 0);
  // The live region exists before anything is opened, so the note is announced when it appears.
  assert.equal(ui.byClass('glossary-live')[0].props['aria-live'], 'polite');
  assert.equal(env.listenerCount(), 0);
  assert.equal(ui.tree[0].text, 'Latest block?');
});

test('pressing the button opens a note wired to it, and pressing again closes it', () => {
  const {ui, button, press, note, env} = mount((h, {Term}) => h(Term, {id: 'market-cap'}, 'XRS Market Cap'));
  let prevented = 0, stopped = 0;
  press(0, {preventDefault: () => prevented++, stopPropagation: () => stopped++});
  assert.equal(button().props['aria-expanded'], 'true');
  assert.equal(note().props.role, 'note');
  assert.match(note().props.id, /^glossary-note-\d+$/);
  assert.equal(button().props['aria-describedby'], note().props.id);
  assert.equal(note().parent, ui.byClass('glossary-live')[0]);
  assert.deepEqual(note().children.map(child => child.text), [GLOSSARY['market-cap'].term, GLOSSARY['market-cap'].short, GLOSSARY['market-cap'].long]);
  assert.ok(ui.byClass('glossary-hint')[0].contains(note()), 'the note stays inside the hint, so a press on it is not an outside press');
  // A help button must not trigger the sortable header, row or link around it.
  assert.deepEqual([prevented, stopped], [1, 1]);
  assert.ok(env.listenerCount() > 0);
  press();
  assert.equal(button().props['aria-expanded'], 'false'); assert.equal(button().props['aria-describedby'], undefined);
  assert.equal(note(), null); assert.equal(env.listenerCount(), 0);
  assert.doesNotThrow(() => press(0, undefined)); assert.equal(button().props['aria-expanded'], 'true');
});

test('Escape closes the note and hands focus back; other keys do nothing', () => {
  const {ui, button, press, note, env} = mount((h, {Term}) => h(Term, {id: 'slot'}, 'Slot'));
  press();
  for (const event of [{key: 'Enter'}, {key: 'a'}, {key: 'Esc'}, {}, undefined]) { env.document.dispatch('keydown', event); ui.flush(); }
  assert.ok(note());
  env.document.dispatch('keydown', {key: 'Escape'}); ui.flush();
  assert.equal(note(), null); assert.equal(button().props['aria-expanded'], 'false');
  assert.equal(button().focused, 1); assert.equal(env.document.activeElement, button());
  assert.equal(env.listenerCount(), 0);
});

test('Escape does not pull focus away from another control', () => {
  const {ui, button, press, note, env} = mount((h, {Term}) => h(Term, {id: 'slot'}, 'Slot'));
  press(); env.document.activeElement = {tagName: 'INPUT'};
  env.document.dispatch('keydown', {key: 'Escape'}); ui.flush();
  assert.equal(note(), null); assert.equal(button().focused, 0); assert.equal(env.listenerCount(), 0);
});

test('a press or focus anywhere else closes the note; a press inside it does not', () => {
  const {ui, button, press, note, env} = mount((h, {Term}) => h('div', null, h(Term, {id: 'pool'}, 'Pool'), h('a', {className: 'elsewhere'}, 'link')));
  const elsewhere = ui.byClass('elsewhere')[0];
  press();
  env.document.dispatch('pointerdown', {target: note().children[1]}); ui.flush(); assert.ok(note(), 'reading or selecting the note keeps it open');
  env.document.dispatch('pointerdown', {target: button()}); ui.flush(); assert.ok(note(), 'the button toggles by itself');
  env.document.dispatch('focusin', {target: button()}); ui.flush(); assert.ok(note());
  env.document.dispatch('pointerdown', {target: elsewhere}); ui.flush(); assert.equal(note(), null);
  press(); assert.ok(note());
  env.document.dispatch('focusin', {target: elsewhere}); ui.flush(); assert.equal(note(), null, 'tabbing away closes it');
  press();
  for (const target of [null, undefined, {}, 'text']) { env.document.dispatch('pointerdown', {target}); ui.flush(); assert.equal(note(), null); press(); }
  env.document.dispatch('pointerdown', undefined); ui.flush(); assert.equal(note(), null);
  assert.equal(button().props['aria-expanded'], 'false'); assert.equal(env.listenerCount(), 0);
});

test('only one note is open at a time, each with its own id', () => {
  const {ui, button, press, notes} = mount((h, {Term, Hint}) => h('div', null, h(Term, {id: 'block'}, 'Block'), h(Term, {id: 'slot'}, 'Slot'), h(Hint, {id: 'proposer'})));
  press(0); assert.equal(notes().length, 1); assert.equal(notes()[0].children[0].text, 'Block');
  const first = notes()[0].props.id;
  press(1); assert.equal(notes().length, 1); assert.equal(notes()[0].children[0].text, 'Slot');
  assert.notEqual(notes()[0].props.id, first);
  assert.deepEqual([0, 1, 2].map(index => button(index).props['aria-expanded']), ['false', 'true', 'false']);
  press(2); assert.equal(notes().length, 1); assert.equal(notes()[0].children[0].text, 'Proposer');
  press(2); assert.equal(notes().length, 0);
  // Reopening after everything closed works, and so does a second glossary on the same page.
  press(0); assert.equal(notes().length, 1);
  const other = mount((h, {Hint}) => h(Hint, {id: 'token'}));
  other.press(); ui.flush();
  assert.equal(other.notes().length, 1); assert.equal(notes().length, 0, 'a note from another glossary instance closes this one');
  assert.notEqual(other.note().props.id, first);
});

test('Hint is the button and note alone, for table headers', () => {
  const {ui, button, press, note} = mount((h, {Hint}) => h('th', {scope: 'col'}, 'Outcome', h(Hint, {id: 'outcome-confirmed'})));
  assert.equal(ui.byClass('glossary-term').length, 0);
  assert.deepEqual(ui.tree[0].children.map(child => typeof child === 'string' ? child : child.props.className), ['Outcome', 'glossary-hint']);
  assert.equal(button().props['aria-label'], 'What is Confirmed?');
  press(); assert.equal(note().children[0].text, 'Confirmed');
  // Only phrasing elements are used, so the hint is valid inside headers, labels and paragraphs.
  assert.deepEqual([...new Set(ui.all(node => ui.byClass('glossary-hint')[0].contains(node)).map(node => node.type))].sort(), ['button', 'span', 'strong']);
});

test('an unknown id adds nothing and never loses the label', () => {
  for (const id of ['nope', '', '__proto__', 'constructor', null, undefined, 7, {}]) {
    const {ui} = mount((h, {Term, Hint}) => h('p', null, h(Term, {id}, 'Plain label'), h(Hint, {id}), h(Term, {id}, 'a', h('b', null, 'c')), h(Term, {id})));
    assert.equal(ui.tree[0].text, 'Plain labelac');
    assert.deepEqual(ui.all(node => node !== ui.tree[0]).map(node => node.type), ['b']);
  }
});

test('Term keeps several children in order, and falls back to the term when given none', () => {
  const {ui} = mount((h, {Term}) => h('p', null, h(Term, {id: 'xrs'}, h('em', null, 'Native'), ' coin'), h(Term, {id: 'staking'})));
  const [mixed, bare] = ui.byClass('glossary-term');
  assert.deepEqual(mixed.children.map(child => typeof child === 'string' ? child : child.type), ['em', ' coin', 'span']);
  assert.equal(bare.children[0], 'Staking');
  assert.equal(ui.byClass('glossary-button').length, 2);
});

test('a note whose id stops being known closes without leaving listeners behind', () => {
  const ui = createReact(), env = createEnvironment(), {Term} = createGlossary(ui.React, {document: env.document});
  const show = id => ui.render(ui.React.createElement(Term, {id}, 'Label'), env);
  show('block'); ui.byClass('glossary-button')[0].props.onClick(); ui.flush();
  assert.equal(ui.all(node => node.props.role === 'note').length, 1);
  show('slot'); assert.equal(ui.all(node => node.props.role === 'note')[0].children[0].text, 'Slot');
  show('gone'); assert.equal(ui.tree[0], 'Label'); assert.equal(env.listenerCount(), 0);
  ui.unmount(); assert.equal(env.listenerCount(), 0);
});

test('a press inside the note does not reach a clickable row or header around it', () => {
  // The note is a DOM descendant of whatever holds its "?", so without this a press on the
  // help text would bubble up and sort the column or open the row it sits in.
  const {press, note} = mount((h, {Hint}) => h('th', {onClick() {}}, 'Outcome', h(Hint, {id: 'outcome-failed'})));
  press();
  let stopped = 0, prevented = 0;
  note().props.onClick({stopPropagation: () => stopped++, preventDefault: () => prevented++});
  assert.equal(stopped, 1);
  assert.equal(prevented, 0, 'selecting or reading the text is left alone');
  assert.doesNotThrow(() => { note().props.onClick(undefined); note().props.onClick({}); });
  assert.ok(note(), 'the press does not close the note either');
});

test('a note whose id stops being known does not come back by itself', () => {
  // A header hint can follow page data (a transaction type, say). Once its id is not a
  // glossary entry the note is closed for good: it must not pop open again later, and
  // it must not sit beside a second open note.
  const ui = createReact(), env = createEnvironment(), {Hint} = createGlossary(ui.React, {document: env.document});
  const h = ui.React.createElement, notes = () => ui.all(node => node.props.role === 'note');
  const show = id => { ui.render(h('div', null, h(Hint, {id: 'block'}), h(Hint, {id})), env); };
  const button = term => ui.all(node => node.props['aria-label'] === `What is ${term}?`)[0];
  show('stake'); button('Stake').props.onClick(); ui.flush();
  assert.deepEqual(notes().map(node => node.children[0].text), ['Stake']);
  show('not-a-term'); assert.equal(notes().length, 0); assert.equal(env.listenerCount(), 0);
  button('Block').props.onClick(); ui.flush();
  assert.deepEqual(notes().map(node => node.children[0].text), ['Block']);
  show('unstake');
  assert.deepEqual(notes().map(node => node.children[0].text), ['Block'], 'the earlier note stays closed');
  assert.equal(button('Unstake').props['aria-expanded'], 'false');
  // It still opens when asked, and still closes the other one.
  button('Unstake').props.onClick(); ui.flush();
  assert.deepEqual(notes().map(node => node.children[0].text), ['Unstake']);
  ui.unmount(); assert.equal(env.listenerCount(), 0); assert.equal(ui.stale, 0);
});

test('createGlossary accepts a missing or malformed options argument', () => {
  for (const options of [undefined, null, {}, {document: null}, 'text', 7, []]) {
    const ui = createReact();
    let made;
    assert.doesNotThrow(() => { made = createGlossary(ui.React, options); });
    assert.deepEqual(Object.keys(made), ['Term', 'Hint']);
    ui.render(ui.React.createElement(made.Term, {id: 'block'}, 'Block'), {layout: () => { throw new Error('no layout'); }});
    assert.equal(ui.byClass('glossary-button')[0].props['aria-label'], 'What is Block?');
  }
});

test('unmounting an open note removes its listeners and frees the next one to open', () => {
  const first = mount((h, {Term}) => h(Term, {id: 'block'}, 'Block'));
  first.press(); assert.ok(first.env.listenerCount() > 0);
  first.ui.unmount(); assert.equal(first.env.listenerCount(), 0);
  const second = mount((h, {Term}) => h(Term, {id: 'slot'}, 'Slot'));
  assert.doesNotThrow(() => second.press()); assert.ok(second.note());
  assert.equal(first.ui.stale, 0, 'nothing keeps talking to the note that was removed');
});

// ---- Placement ----
test('the note opens under its button, centred, and hidden until it has been placed', () => {
  const {note, press} = mount((h, {Hint}) => h(Hint, {id: 'block'}), {anchor: {left: 185, top: 100}});
  press();
  // Button centre is 195; a 300px note is centred on it and sits 8px under the 20px button.
  assert.deepEqual(note().props.style, {left: '45px', top: '128px'});
  assert.equal(note().props.className, 'glossary-popover is-placed');
  assert.equal(note().props.popover, 'manual'); assert.equal(note().shows, 1, 'shown in the top layer, clear of scrolling tables');
});

test('on a phone the note stays inside the screen at either edge and flips above near the bottom', () => {
  const at = (anchor, options = {}) => { const view = mount((h, {Hint}) => h(Hint, {id: 'block'}), {anchor, ...options}); view.press(); return view.note().props.style; };
  assert.deepEqual(at({left: 4, top: 100}), {left: '12px', top: '128px'});
  assert.deepEqual(at({left: 366, top: 100}), {left: '78px', top: '128px'});   // 390 - 12 - 300
  assert.deepEqual(at({left: 185, top: 650}), {left: '45px', top: '522px'});   // above: 650 - 8 - 120
  // Too tall for either side: it overlaps rather than leaving the screen.
  assert.deepEqual(at({left: 185, top: 150}, {height: 300, note: {width: 300, height: 260}}), {left: '45px', top: '28px'});
  assert.deepEqual(at({left: 185, top: 150}, {height: 200, note: {width: 300, height: 400}}), {left: '45px', top: '12px'});
  // A note as wide as a very small screen allows is pinned to the left margin.
  assert.deepEqual(at({left: 250, top: 40}, {width: 280, note: {width: 256, height: 120}}), {left: '12px', top: '68px'});
});

test('without the top layer, a transformed ancestor is corrected for', () => {
  const {note, press, env, ui} = mount((h, {Hint}) => h(Hint, {id: 'block'}), {anchor: {left: 185, top: 100}, topLayer: false, origin: {left: 40, top: 300}});
  press();
  assert.equal(note().shows, 0);
  assert.deepEqual(note().props.style, {left: '5px', top: '-172px'});
  assert.deepEqual(env.layout(note()), {left: 45, top: 128, width: 300, height: 120});
  // Measuring again changes nothing, so scrolling a long page does not re-render the note.
  const before = note().props.style, renders = ui.renders;
  for (const type of ['resize', 'scroll', 'scroll']) { env.view.dispatch(type); ui.flush(); }
  assert.equal(note().props.style, before); assert.equal(ui.renders, renders);
});

test('the note follows its button on resize and scroll, and closes once the button is out of view', () => {
  const {note, press, env, ui, button} = mount((h, {Hint}) => h(Hint, {id: 'block'}), {anchor: {left: 185, top: 100}});
  press();
  env.state.anchor.top = 60; env.view.dispatch('scroll'); ui.flush();
  assert.deepEqual(note().props.style, {left: '45px', top: '88px'});
  env.document.documentElement.clientWidth = 330; env.state.anchor.left = 300; env.view.dispatch('resize'); ui.flush();
  assert.deepEqual(note().props.style, {left: '18px', top: '88px'});
  env.state.anchor.top = -40; env.view.dispatch('scroll'); ui.flush();
  assert.equal(note(), null); assert.equal(button().props['aria-expanded'], 'false'); assert.equal(env.listenerCount(), 0);
});

test('the note is placed again when its own size changes, as when a font loads or its text is translated', () => {
  const {note, press, env, ui} = mount((h, {Hint}) => h(Hint, {id: 'block'}), {anchor: {left: 185, top: 650}});
  press();
  assert.deepEqual(note().props.style, {left: '45px', top: '522px'});
  assert.equal(env.observers.length, 1); assert.deepEqual(env.observers[0].targets, [note()]);
  env.state.note.height = 200; env.observers[0].callback([]); ui.flush();
  assert.deepEqual(note().props.style, {left: '45px', top: '442px'});   // still above the button: 650 - 8 - 200
  press(); assert.equal(env.observers.length, 0, 'the observer is released when the note closes');
  // A browser without the observer, or one that refuses it, still places the note on open.
  for (const resizeObserver of [false, 'refused']) {
    const view = mount((h, {Hint}) => h(Hint, {id: 'block'}), {anchor: {left: 185, top: 100}, resizeObserver}); view.press();
    assert.deepEqual(view.note().props.style, {left: '45px', top: '128px'});
    view.press(); assert.equal(view.env.listenerCount(), 0);
  }
});

test('when the page cannot be measured the note falls back to a bottom sheet', () => {
  const {note, press, env, ui} = mount((h, {Hint}) => h(Hint, {id: 'block'}), {measurable: false});
  press();
  assert.equal(note().props.className, 'glossary-popover is-sheet'); assert.equal(note().props.style, undefined);
  env.view.dispatch('scroll'); ui.flush(); assert.equal(note().props.className, 'glossary-popover is-sheet');
  for (const broken of [{width: 0}, {note: {width: 0, height: 0}}, {anchor: {left: NaN, top: 10}}]) {
    const view = mount((h, {Hint}) => h(Hint, {id: 'block'}), broken); view.press();
    assert.equal(view.note().props.className, 'glossary-popover is-sheet');
  }
});

test('with no document at all the component still renders and toggles', () => {
  for (const document of [null, undefined, {}]) {
    const ui = createReact(), {Term} = createGlossary(ui.React, document === undefined ? undefined : {document});
    ui.render(ui.React.createElement(Term, {id: 'block'}, 'Block'), {layout: () => { throw new Error('no layout'); }});
    const button = () => ui.byClass('glossary-button')[0];
    button().props.onClick(); ui.flush();
    assert.equal(button().props['aria-expanded'], 'true');
    assert.equal(ui.all(node => node.props.role === 'note')[0].props.className, 'glossary-popover is-sheet');
    button().props.onClick(); ui.flush();
    assert.equal(button().props['aria-expanded'], 'false');
  }
});

test('a note that refuses the top layer, or a document that refuses listeners, is still usable', () => {
  const ui = createReact(), env = createEnvironment({topLayer: 'refused', origin: {left: 10, top: 20}});
  env.document.addEventListener = () => { throw new Error('blocked'); };
  env.view.removeEventListener = () => { throw new Error('blocked'); };
  const {Hint} = createGlossary(ui.React, {document: env.document});
  ui.render(ui.React.createElement(Hint, {id: 'block'}), env);
  ui.byClass('glossary-button')[0].props.onClick(); ui.flush();
  const note = ui.all(node => node.props.role === 'note')[0];
  assert.equal(note.shows, 1); assert.equal(note.topLayer, false);
  assert.equal(note.props.className, 'glossary-popover is-placed');
  assert.deepEqual(env.layout(note), {left: 12, top: 128, width: 300, height: 120});
  ui.byClass('glossary-button')[0].props.onClick(); ui.flush();
  assert.equal(ui.all(node => node.props.role === 'note').length, 0);
});

// ---- The stylesheet ----
test('the stylesheet takes every colour from the design tokens and keeps the agreed sizes', async () => {
  const css = (await readFile(new URL('../src/styles/30-glossary.css', import.meta.url), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
  const allowed = new Set(['--x-bg', '--x-bg-elevated', '--x-bg-inset', '--x-bg-table', '--x-bg-hover', '--x-border', '--x-border-soft', '--x-text', '--x-text-body',
    '--x-text-dim', '--x-text-faint', '--x-accent', '--x-brand', '--x-brand-hover', '--x-on-brand', '--x-positive', '--x-positive-bg', '--x-positive-border',
    '--x-negative', '--x-negative-bg', '--x-negative-border', '--x-warning', '--x-focus', '--x-shadow']);
  const used = [...css.matchAll(/var\(\s*(--[\w-]+)/g)].map(match => match[1]);
  assert.ok(used.length >= 8);
  for (const name of used) assert.ok(allowed.has(name), `${name} is not a shared colour token`);
  const tokens = await readFile(new URL('../src/styles/00-tokens.css', import.meta.url), 'utf8');
  for (const name of new Set(used)) assert.ok(tokens.split(name + ':').length >= 3, `${name} must be defined for both themes`);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(|(?<![-\w])(?:white|black|red|blue|gr[ae]y)(?![-\w])/i, 'no colour literals');
  // Colour and surface properties only ever use tokens (or nothing at all).
  for (const [, property, value] of css.matchAll(/(?:^|[;{\s])(color|background|background-color|border-color|outline|box-shadow|border):([^;}]+)/g))
    assert.match(value, /var\(--x-|^(?:transparent|none|inherit|0)$/, `${property}:${value}`);
  assert.match(css, /\.glossary-button\{[^}]*width:20px;height:20px/);
  assert.match(css, /any-pointer:coarse\)\{[^@]*\.glossary-button\{[^}]*width:44px;height:44px/);
  assert.match(css, /\.glossary-mark\{[^}]*width:20px;height:20px[^}]*border-radius:50%/);
  assert.match(css, /\.glossary-popover\{[^}]*max-width:min\(320px,calc\(100vw - 24px\)\)/);
  assert.match(css, /\.glossary-popover\{[^}]*font:400 14px\/1\.5 Inter/);
  assert.match(css, /\.glossary-popover\{[^}]*background:var\(--x-bg-elevated\)[^}]*box-shadow:var\(--x-shadow\)/);
  assert.match(css, /\.glossary-popover\{[^}]*border:1px solid var\(--x-border\)/);
  assert.match(css, /prefers-reduced-motion:reduce\)\{[^@]*transition:none[^@]*animation:none/);
  assert.match(css, /:focus-visible\{outline:2px solid var\(--x-focus\)/);
  // The note is a scroll box only so that a very long one can scroll. It must not hold the page
  // still: with scroll containment, a wheel or a finger on a note that fits scrolls nothing at all.
  assert.doesNotMatch(css, /overscroll-behavior(?:-[xy]|-block|-inline)?\s*:\s*(?:contain|none)/);
  // Every class the component renders is styled, and nothing styles a class it does not render.
  const source = await readFile(new URL('../src/glossary.mjs', import.meta.url), 'utf8');
  const rendered = new Set([...source.matchAll(/glossary-[a-z-]+|is-(?:placed|sheet)/g)].map(match => match[0]).filter(name => !name.startsWith('glossary-note')));
  const styled = new Set([...css.matchAll(/\.((?:glossary|is)-[a-z-]+)/g)].map(match => match[1]));
  for (const name of styled) assert.ok(rendered.has(name), `.${name} is styled but never rendered`);
  for (const name of rendered) assert.ok(styled.has(name) || name === 'glossary-live', `.${name} is rendered but not styled`);
});

test('the module is dependency-free, uses only the agreed React surface and never writes HTML', async () => {
  const source = await readFile(new URL('../src/glossary.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|document\.write|\beval\(|new Function/);
  assert.deepEqual([...new Set([...source.matchAll(/React\.(\w+)/g)].map(match => match[1]))].sort(), ['createElement', 'useEffect', 'useRef', 'useState']);
  assert.doesNotMatch(source, /\bfetch\(|localStorage|sessionStorage|setTimeout|setInterval/);
});

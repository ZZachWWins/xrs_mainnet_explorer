// Values in the reader's currency, the few help marks and name tags inside the
// compiled views (ui_money.py). The built bundle is read as text and its real view
// functions are rendered with a small stand-in for React and a stub kit whose
// pieces leave markers, so each test can see exactly which raw amount a value was
// asked for. A value is shown plainly, like the amount beside it: no "≈" and no
// sentence about it, on any network and with or without a price.
import {beforeNumberPatches} from './compiled-numbers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {fallbackKit} from '../src/experience.mjs';
import {rawUnits, compactUSD} from '../src/network.mjs';
import * as loaders from '../src/view-loaders.mjs';

// Read as these patches left it: the number writer's patches (ui_numbers.py, tested in ui-numbers.test.mjs) come after them.
// These tests read the bundle as it is before the number patches, where a bare count still goes through the
// machine's own toLocaleString(). The expected figure is written the same way, whatever language the machine is set to.
const DEVICE_ZERO = (0).toLocaleString();
const bundle = beforeNumberPatches(readFileSync(process.env.XERIS_TEST_BUNDLE || new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8'));
const start = bundle.indexOf('function XerisNativeAmount('), end = bundle.indexOf('function hv(){', start);
assert.ok(start >= 0 && end > start, 'build the explorer before running these tests');
const componentSource = bundle.slice(start, end);
const count = (text, part) => text.split(part).length - 1;
const between = (from, to) => { const left = bundle.indexOf(`function ${from}(`), right = bundle.indexOf(`function ${to}(`, left); assert.ok(left >= 0 && right > left); return bundle.slice(left, right); };

// Synthetic identities only.
const address = index => '1'.repeat(31) + '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[index];
const signature = index => '5'.repeat(87) + '123456789'[index];
const tick = () => new Promise(resolve => setImmediate(resolve));

const element = (type, props, key) => ({element: true, type, props: props || {}, key});
function nodes(node, predicate) { return node && typeof node === 'object' ? [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => nodes(child, predicate))] : []; }
function text(node) { return typeof node === 'string' ? node : node ? node.children.map(text).join(' ') : ''; }
// The same text as a reader meets it: one space between pieces, none at the ends.
const tidy = node => text(node).replace(/\s+/g, ' ').trim();
// The pieces directly inside a node, as an array of this realm (rendered arrays come from the view's own).
const inside = node => Array.from(node.children);
const marked = (tree, className) => nodes(tree, node => node.props.className === className);
// Every value a view shows is plain: the view never asks the kit to put a mark in front of it.
const fiatRaws = tree => marked(tree, 'fiat-marker').map(node => { assert.equal(node.props['data-prefix'], ''); return node.props['data-raw']; });
// The help marks in a tree, in reading order (a label with its mark, or a mark alone).
const terms = tree => nodes(tree, node => node.props['data-term'] !== undefined).map(node => node.props['data-term']);
const withClass = (tree, name) => nodes(tree, node => typeof node.props.className === 'string' && node.props.className.split(' ').includes(name));
// Wording these views must never print: an approximate sign, or a sentence about what a value is or why it is missing.
const NOTES = /≈|estimat|approx|unavailable|pool price|real trade|practice|no value|not a quote/i;

/** A kit that behaves like the real one at its edges and leaves markers where it renders. */
function stubKit({priced = true} = {}) {
  const calls = {value: [], micros: []};
  const money = {
    value(raw, options) { calls.value.push([raw, options?.compact === true]); return priced && /^(0|[1-9]\d{0,19})$/.test(raw) ? {text: `value-of-${raw}`, code: 'USD', title: 'where the price comes from'} : null; },
    unitPrice: () => priced ? {text: '$0.01423', code: 'USD', title: 'where the price comes from'} : null,
    fromUsdMicros(micros, options) { calls.micros.push([micros, options?.decimals]); return priced ? {text: `micros-${micros}`, code: 'USD', title: 'where the price comes from'} : null; },
    snapshot: () => ({available: priced}),
  };
  // Like the kit's own component, it puts nothing in front of a value unless the caller asks for it.
  function Fiat({raw, usdMicros, compact = false, className = '', prefix = '', fallback = null, decimals}) {
    const value = usdMicros != null ? money.fromUsdMicros(usdMicros, {compact, decimals}) : money.value(raw, {compact});
    return value ? element('span', {className: 'fiat-marker', 'data-raw': raw, 'data-usd-micros': usdMicros, 'data-decimals': decimals,
      'data-compact': compact === true, 'data-class': className, 'data-prefix': prefix, children: prefix + value.text}) : fallback;
  }
  return {...fallbackKit(), money, calls, useMoney: () => money, Fiat,
    Term: ({id, children}) => element('span', {className: 'term-marker', 'data-term': id, children}),
    Hint: ({id}) => element('span', {className: 'hint-marker', 'data-term': id}),
    NameTag: ({address: value}) => element('span', {className: 'name-tag-marker', 'data-address': value, children: 'Known address'})};
}

/**
 * Renders one compiled view, nested components included, with hooks kept per component.
 * `kit` is the kit itself, or a function given the stand-in React that returns it.
 */
function harness(name, {api = {}, params = {}, kit = stubKit(), page = {}} = {}) {
  const stores = new Map(), pending = [], timers = new Map();
  let current = null, dirty = false, timerId = 0;
  const React = {
    Fragment: 'Fragment',
    useState(initial) { const store = current, index = store.at++; if (!(index in store.state)) store.state[index] = typeof initial === 'function' ? initial() : initial;
      return [store.state[index], value => { const next = typeof value === 'function' ? value(store.state[index]) : value; if (!Object.is(next, store.state[index])) { store.state[index] = next; dirty = true; } }]; },
    useRef(initial) { const store = current, index = store.refAt++; return store.refs[index] || (store.refs[index] = {current: initial}); },
    useEffect(effect, deps) { const store = current, index = store.effectAt++, old = store.effects[index];
      if (!old || !deps || deps.some((value, at) => value !== old.deps[at])) pending.push(() => { old?.cleanup?.(); store.effects[index] = {deps: deps || [], cleanup: effect()}; }); },
    createElement: (type, props, ...children) => element(type, {...props, children}, props?.key),
  };
  function resolve(node, path) {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) return node.flatMap((child, index) => resolve(child, `${path}/${child?.key ?? index}`));
    assert.equal(node.element, true, 'a view rendered something that is not an element or text');
    if (typeof node.type === 'function') {
      const id = `${path}<${node.type.name}>`;
      if (!stores.has(id)) stores.set(id, {state: [], refs: [], effects: []});
      const store = stores.get(id), outer = current;
      Object.assign(store, {at: 0, refAt: 0, effectAt: 0}); current = store;
      try { return resolve(node.type(node.props), id); } finally { current = outer; }
    }
    return [{type: node.type, props: node.props, children: resolve(node.props.children, `${path}/${String(node.type)}`)}];
  }
  // Icons and router pieces from the recovered bundle are opaque names here; the view
  // bodies, their hooks, the loaders and the formatting are the real ones.
  const knownGlobals = new Set(Object.getOwnPropertyNames(globalThis)), scope = {};
  for (const word of componentSource.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) if (!knownGlobals.has(word[0])) scope[word[0]] = word[0];
  const selected = {network: 'mainnet', balances: async () => ({}), accountAges: async () => ({data: [], basis: 'earliest_indexed_activity', truncated: false}),
    accountPrice: async () => { throw new Error('views must not read the price themselves'); }, validators: async () => [], stats: async () => ({current_slot: 1}),
    pools: async () => [], tokens: async () => [], transactions: async () => ({data: [], pagination: {page: 1, total_pages: 1, total: 0}}),
    account: async value => ({address: value, balance: '0', stake: '0', blocks_proposed: 0}), block: async () => null, transaction: async () => null,
    accountTransactions: async () => ({data: [], pagination: {page: 1, total_pages: 1, total: 0}}), ...api};
  const history = () => null; history.AccountActivity = () => null; history.RecentActivity = () => null;
  const jsx = (type, props, key) => element(type, props, key);
  if (typeof kit === 'function') kit = kit(React);
  Object.assign(scope, {a: {jsx, jsxs: jsx}, v: React, A: 'Link', $r: () => params, console: {error() {}, warn() {}, log() {}},
    document: {hidden: false, addEventListener() {}, removeEventListener() {}},
    q: value => value ? typeof value === 'string' ? value : Array.from(value).map(byte => byte.toString(16).padStart(2, '0')).join('') : '',
    Qo: (...parts) => parts.filter(Boolean).join(' '),
    setInterval: (callback, delay) => { const id = ++timerId; timers.set(id, {callback, delay, repeat: true}); return id; }, clearInterval: id => timers.delete(id),
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, {callback, delay, repeat: false}); return id; }, clearTimeout: id => timers.delete(id),
    window: {XerisExplorerAPI: selected, XerisExplorerFormat: rawUnits, XerisExplorerUSD: compactUSD, XerisExplorerViews: loaders,
      XerisExplorerNavigation: () => () => null, XerisExplorerHistory: () => history, XerisExplorerKit: () => kit, ...page},
    sf: selected.stats, cf: selected.validators, uf: selected.balances, Ur: selected.tokens, cg: selected.pools, ng: selected.account,
    yc: selected.accountTransactions, tn: selected.block, tg: selected.transaction, of: selected.transactions});
  vm.runInNewContext(componentSource + ';globalThis.__view=' + name + ';globalThis.__helpers={XerisMoneyRaw,XerisMoneyFiat,XerisMoneyXrs,XerisMoneyRowAmount,XerisMoneyMarketCap,hs}', scope, {timeout: 2000});
  return {kit, helpers: scope.__helpers,
    render() { for (let pass = 0; pass < 12; pass++) { dirty = false; const tree = resolve(element(scope.__view, {}), 'root'); while (pending.length) pending.shift()(); if (!dirty) return tree[0]; } assert.fail('the view did not settle'); },
    async settled() { await tick(); await tick(); await tick(); return this.render(); },
    timer(delay) { for (const [id, timer] of [...timers]) if (timer.delay === delay) { if (!timer.repeat) timers.delete(id); timer.callback(); } },
    timerDelays: () => [...timers.values()].map(timer => timer.delay),
    dispose() { for (const store of stores.values()) for (const item of store.effects) item?.cleanup?.(); }};
}

test('every currency, help and name-tag patch is present exactly once in the built views', () => {
  const expected = {
    ov: ['children:"Wallet"', '," Back to Wallets"]', 'className:"wallet-identity"', 'a.jsx(XerisKit.NameTag,{address:e})',
      'className:"text-sm font-bold text-text-dim uppercase tracking-widest",children:"Balance"})',
      'a.jsx(XerisMoneyWalletValue,{raw:t?t.balance:null})', 'a.jsx(XerisKit.Term,{id:"staking",children:"Staked"})', 'XerisMoneyXrs(t?t.stake:null,"stacked")',
      'a.jsx(XerisKit.Term,{id:"blocks-proposed",children:"Lifetime blocks proposed"})', 'XerisMoneyCount(t.blocks_proposed)'],
    nv: ['"data-label":"Value"},XerisMoneyFiat(raw,{empty:"—"})', 'h("th",{scope:"col",className:"data-table-header accounts-number"},"Value")', 'h(XerisKit.NameTag,{address:account})',
      '"Wallets")', 'className:"accounts-identity"'],
    mv: ['XerisMoneyAmount(o.stake,window.XerisExplorerFormat(o.stake,9,0),"stacked")', 'a.jsx("th",{className:"data-table-header text-right",children:"Stake (XRS)"})',
      'a.jsx("th",{className:"data-table-header text-right",children:"Lifetime blocks proposed"})', 'XerisMoneyCount(o.blocks_proposed)'],
    lv: ['a.jsx(XerisMoneyPrice,{})', 'XerisMoneyMarketCap(e==null?void 0:e.market_cap_quote_raw,e==null?void 0:e.market_cap_quote_decimals)', 'XerisMoneyWhole(e.total_staked)',
      'a.jsx(XerisKit.Term,{id:"market-cap",children:"Market cap"})', 'children:"XRS price"})', 'children:"Circulating supply"})', 'children:"Total supply"})',
      'children:"Total staked"})', 'children:"Registered validators"})', '"Supply and value"]'],
    rv: ['children:XerisMoneyRowAmount(o,"stacked")'],
    sv: ['children:XerisMoneyRowAmount(u,"stacked")'],
    av: ['children:XerisMoneyRowAmount(t||{},"stacked")', 'children:XerisMoneyXrs(t?.meta?.fee??t?.fee,"stacked")', 'className:"text-xs text-text-dim uppercase font-bold block mb-1",children:"Fee"})'],
  };
  const following = {ov: 'XerisOwnerAddress', nv: 'rv', mv: 'hv', lv: 'Xo', rv: 'ul', sv: 'dl', av: 'Xs'};
  for (const [view, parts] of Object.entries(expected)) for (const part of parts) assert.equal(count(between(view, following[view]), part), 1, `${view}: ${part}`);
  // Help marks: two on the wallet page (Staked, Lifetime blocks proposed), one on the network page (Market cap), and none
  // anywhere else in these views. A table column heading never carries one.
  const marks = {ov: 2, lv: 1};
  for (const [view, next] of Object.entries(following)) {
    const source = between(view, next);
    assert.equal(count(source, 'XerisKit.Term'), marks[view] || 0, view + ' labels with a help mark');
    assert.equal(count(source, 'XerisKit.Hint'), 0, view + ' has no help mark standing alone');
    assert.equal(count(source, 'prefix:'), 0, view + ' asks for nothing in front of a value');
    for (const wording of ['≈', 'pool price', 'real trade', 'no value', 'for practice', 'Est. value']) assert.equal(count(source, wording), 0, `${view}: ${wording}`);
  }
  for (const helper of ['XerisMoneyRaw', 'XerisMoneyOn', 'XerisMoneyFiat', 'XerisMoneyAmount', 'XerisMoneyXrs', 'XerisMoneyRowAmount', 'XerisMoneyCount', 'XerisMoneyWhole',
    'XerisMoneyMarketCap', 'XerisMoneyPrice', 'XerisMoneyWalletValue']) {
    assert.equal(count(bundle, `function ${helper}(`), 1, helper);
    assert.equal(count(componentSource, `function ${helper}(`), 1, helper + ' sits with the view code');
  }
  // The amount formatter keeps its shape for the tests that evaluate it alone, and the app shell stays free of these helpers.
  assert.equal(count(componentSource, '"See details"}function XerisMoneyRaw('), 1);
  // Wherever these patches ask the kit for a value they ask for the value alone: no mark in front of it, no help
  // mark beside it, and no timer or state of their own to decide what to say while a price is missing.
  const helpers = componentSource.slice(componentSource.indexOf('function XerisMoneyRaw('), componentSource.indexOf('function ug('));
  assert.equal(count(helpers, 'function '), 11, 'only the money helpers sit between the amount formatter and the next view');
  assert.equal(count(helpers, 'a.jsx(XerisKit.Fiat,{'), 3);
  for (const absent of ['prefix', '≈', 'XerisKit.Term', 'XerisKit.Hint', 'setTimeout', 'useState', 'useEffect', 'stimat', 'unavailable', 'Testnet'])
    assert.equal(count(helpers, absent), 0, absent);
  assert.equal(count(helpers, 'lead:"1 XRS = "'), 1);
  for (const [view, next] of Object.entries(following)) assert.equal(count(between(view, next), 'XerisKit.Fiat') + count(between(view, next), 'XerisKit.XrsWithFiat'), 0, view + ' asks for values only through these helpers');
  assert.equal(count(bundle.slice(end, bundle.indexOf('class XerisExplorerBoundary', end)), 'XerisMoney'), 0);
});

test('labels the patches replace are gone, no note about values is left, and the wallets list no longer reads the price by itself', () => {
  for (const old of ['Account Details', 'Current Balance', 'Transactions on live node', 'Staked XRS', 'Est. value', 'Tokenomics', 'Back to Accounts',
    'xUSDC valued at US$1']) assert.equal(count(bundle, old), 0, old);
  const list = between('nv', 'rv');
  for (const gone of ['accountUSD', 'accountPrice', 'setQuote', 'priceStatus', 'priceRequest', 'setClock']) assert.equal(count(list, gone), 0, gone);
  // An explorer shows what is on the chain. No view explains its values, apologises for a missing one, or tells a
  // Testnet reader what their coins are worth.
  for (const note of ['Values are estimates', 'Estimated at the current pool price', 'A real trade can get a different rate', 'Actual trade proceeds',
    'Estimated value is unavailable', 'Testnet XRS is for practice', 'accounts-price-note', 'wallet-value-note', 'wallet-value-missing'])
    assert.equal(count(bundle, note), 0, note);
  // The styles for those notes went with them.
  const styles = readFileSync(new URL('../src/styles/60-compiled-money.css', import.meta.url), 'utf8');
  for (const unused of ['wallet-value-note', 'wallet-value-missing']) assert.equal(count(styles, unused), 0, unused);
});

test('raw amounts reach the kit only as exact unsigned integers', () => {
  const {helpers} = harness('mv');
  assert.equal(helpers.XerisMoneyRaw('200165828090408815'), '200165828090408815');
  assert.equal(helpers.XerisMoneyRaw(1500000000), '1500000000');
  assert.equal(helpers.XerisMoneyRaw('18446744073709551615'), '18446744073709551615');
  assert.equal(helpers.XerisMoneyRaw('0'), '0');
  for (const bad of [null, undefined, '', '01', '1.5', '-1', '1e9', ' 1', '18446744073709551616', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, {}, [], true])
    assert.equal(helpers.XerisMoneyRaw(bad), null, String(bad));
  // No value is asked for an amount that is missing or malformed.
  assert.equal(helpers.XerisMoneyFiat(null, {empty: '—'}), '—');
  assert.equal(helpers.XerisMoneyFiat('1.5'), null);
  assert.equal(helpers.XerisMoneyXrs(undefined), '—');
  assert.equal(helpers.XerisMoneyXrs('0'), '0 XRS');
  assert.equal(helpers.XerisMoneyRowAmount({tx_type: 'token_transfer', amount: '1000000000'}), 'See details');
  assert.equal(helpers.XerisMoneyRowAmount({tx_type: 'native_transfer', amount: '1.5'}), '—');
  assert.equal(helpers.XerisMoneyMarketCap(undefined, 6), '—');
  assert.equal(helpers.XerisMoneyMarketCap('12a', 6), '—');
});

test('wallet page shows the balance, its value directly beneath, the price of 1 XRS, the stake value and a name tag', async () => {
  const wallet = address(0), ui = harness('ov', {params: {address: wallet}, api: {account: async value => ({address: value, balance: '28853866036905200', stake: '1000000000000', blocks_proposed: 62436})}});
  try {
    ui.render(); const tree = await ui.settled();
    assert.equal(text(nodes(tree, node => node.type === 'h1')[0]), 'Wallet');
    assert.match(text(tree), /28,853,866\.0369052/);
    const card = withClass(tree, 'wallet-value'); assert.equal(card.length, 1);
    const value = marked(card[0], 'fiat-marker'); assert.equal(value.length, 1);
    assert.equal(value[0].props['data-raw'], '28853866036905200'); assert.equal(value[0].props['data-class'], 'wallet-value-amount');
    assert.equal(value[0].props['data-compact'], false, 'a wallet is shown its value in full, never shortened');
    // Under the balance: the value, then the price of 1 XRS. Two plain lines, nothing else.
    assert.deepEqual(inside(card[0]).map(child => [child.props.className, text(child)]), [['wallet-value-line', 'value-of-28853866036905200'], ['wallet-value-rate', '1 XRS = $0.01423']]);
    assert.deepEqual(terms(card[0]), [], 'no help mark beside the value');
    const rate = withClass(card[0], 'fiat'); assert.equal(rate.length, 1); assert.equal(rate[0].props['data-currency'], 'USD'); assert.equal(rate[0].props.translate, 'no');
    assert.deepEqual(fiatRaws(tree), ['28853866036905200', '1000000000000']);
    const facts = withClass(tree, 'wallet-fact').map(text); assert.equal(facts.length, 2);
    assert.match(facts[0], /^1,000 XRS\s+value-of-1000000000000$/); assert.equal(facts[1], '62,436');
    // The two cards are headed in plain words; help marks stay on the two staking terms only.
    const label = nodes(tree, node => node.type === 'h2'); assert.deepEqual(label.map(text), ['Balance', 'Staking']); assert.deepEqual(label.flatMap(terms), []);
    assert.deepEqual(terms(tree), ['staking', 'blocks-proposed']);
    assert.deepEqual(marked(tree, 'term-marker').map(text), ['Staked', 'Lifetime blocks proposed']); assert.equal(marked(tree, 'hint-marker').length, 0);
    assert.deepEqual(marked(tree, 'name-tag-marker').map(node => node.props['data-address']), [wallet]);
    assert.equal(nodes(tree, node => node.props.translate === 'no' && text(node) === wallet).length, 1);
    assert.doesNotMatch(text(tree), /live node|Account Details|Testnet/); assert.doesNotMatch(text(tree), NOTES);
    // The value needs no timer of its own: it is there when the kit has a price and absent when it has none.
    assert.deepEqual(ui.timerDelays(), []);
  } finally { ui.dispose(); }
});

test('wallet page accepts a numeric balance, and asks for no value when the balance is missing or not exact', async () => {
  for (const [balance, expected] of [[1500000000, ['1500000000']], [null, []], [Number.MAX_SAFE_INTEGER + 1, []], ['12.5', []]]) {
    const ui = harness('ov', {params: {address: address(1)}, api: {account: async value => ({address: value, balance, stake: '0', blocks_proposed: 0})}});
    try {
      ui.render(); const tree = await ui.settled();
      assert.deepEqual(fiatRaws(tree), expected, String(balance));
      // A wallet that stakes nothing and has proposed no blocks has no stake card: it would only say two zeros (F39).
      assert.equal(withClass(tree, 'wallet-fact').length, 0); assert.doesNotMatch(text(tree), /Staked|Staking|Lifetime blocks proposed/);
      assert.deepEqual(nodes(tree, node => typeof node.props.className === 'string' && node.props.className.startsWith('grid ')).map(node => node.props.className), ['grid grid-cols-1 gap-8 mb-12']);
      // Without an exact balance the value line is empty; the price of 1 XRS does not depend on the balance.
      if (!expected.length) assert.equal(text(withClass(tree, 'wallet-value-line')[0]), '');
      assert.equal(text(withClass(tree, 'wallet-value-rate')[0]), '1 XRS = $0.01423');
      assert.doesNotMatch(text(tree), NOTES);
    } finally { ui.dispose(); }
  }
});

test('wallet page with no price shows the balance alone, with no sentence and no timer, and nothing about value on Testnet', async () => {
  const account = async value => ({address: value, balance: '5000000000', stake: '7000000000', blocks_proposed: 3});
  // Everything the page says when it has no value to show: the same labels and amounts as ever, and not a word more.
  // ("Known address" is the stub's name tag.)
  const expected = ['Back to Wallets', 'Wallet', address(2), 'Known address', 'Balance', '5 XRS', 'Staking', 'Staked', '7 XRS', 'Lifetime blocks proposed', '3'].join(' ');
  let ui = harness('ov', {params: {address: address(2)}, kit: stubKit({priced: false}), api: {account}});
  try {
    ui.render(); let tree = await ui.settled();
    // On Mainnet the two lines are kept, empty, so the card does not grow when a price arrives.
    const card = withClass(tree, 'wallet-value'); assert.equal(card.length, 1); assert.deepEqual(fiatRaws(tree), []);
    assert.deepEqual(inside(card[0]).map(child => [child.props.className, text(child)]), [['wallet-value-line', ''], ['wallet-value-rate', '']]);
    assert.equal(tidy(tree), expected);
    // Waiting changes nothing: there is no timer, and a later render says exactly the same.
    assert.deepEqual(ui.timerDelays(), []); ui.timer(6000); tree = ui.render();
    assert.equal(tidy(tree), expected); assert.doesNotMatch(text(tree), /\$/); assert.doesNotMatch(text(tree), NOTES);
  } finally { ui.dispose(); }
  assert.deepEqual(ui.timerDelays(), []);
  // Testnet: no value, no room kept for one, and no remark about it, whether or not a price exists somewhere.
  for (const priced of [false, true]) {
    ui = harness('ov', {params: {address: address(2)}, kit: stubKit({priced}), api: {network: 'testnet', account}});
    try {
      ui.render(); const tree = await ui.settled();
      assert.equal(withClass(tree, 'wallet-value').length, 0); assert.equal(withClass(tree, 'wallet-value-note').length, 0);
      assert.equal(nodes(tree, node => typeof node.props.className === 'string' && /wallet-value/.test(node.props.className)).length, 0);
      assert.doesNotMatch(text(tree), /Testnet/); assert.doesNotMatch(text(tree), NOTES); assert.deepEqual(ui.timerDelays(), []);
      if (!priced) { assert.deepEqual(fiatRaws(tree), []); assert.equal(tidy(tree), expected); assert.equal(withClass(tree, 'value-room').length, 0); }
    } finally { ui.dispose(); }
  }
});

test('views render as before when no experience module is available', async () => {
  const wallet = harness('ov', {params: {address: address(3)}, kit: fallbackKit(), api: {account: async value => ({address: value, balance: '5000000000', stake: '7000000000', blocks_proposed: 3})}});
  try {
    wallet.render(); const tree = await wallet.settled();
    assert.match(text(tree), /Balance/); assert.match(text(tree), /7 XRS/); assert.equal(withClass(tree, 'wallet-value').length, 0); assert.doesNotMatch(text(tree), /\$/); assert.doesNotMatch(text(tree), NOTES);
  } finally { wallet.dispose(); }
  const list = harness('nv', {kit: fallbackKit(), api: {balances: async () => ({[address(0)]: '1000000000'})}});
  try {
    list.render(); const tree = await list.settled();
    assert.deepEqual(marked(tree, 'accounts-number accounts-usd').map(text), ['—']); assert.doesNotMatch(text(tree), NOTES);
  } finally { list.dispose(); }
  const stats = harness('lv', {kit: fallbackKit(), api: {stats: async () => ({current_slot: 5, total_staked: 3000000000000, market_cap_quote_raw: '2873436208402', market_cap_quote_decimals: 6}), validators: async () => []}});
  try {
    stats.render(); const tree = await stats.settled();
    assert.match(text(tree), /Market cap\s+\$2\.87M/); assert.match(text(tree), /Total staked\s+3,000 XRS/); assert.match(text(tree), /XRS price\s+—/); assert.doesNotMatch(text(tree), NOTES);
  } finally { stats.dispose(); }
});

test('wallets list values every row through the kit, keeps sorting and names known addresses', async () => {
  const addresses = [0, 1, 2].map(address), balances = {[addresses[0]]: '2000000000', [addresses[1]]: '200165828090408815', [addresses[2]]: '0'};
  let priceReads = 0; const kit = stubKit();
  const ui = harness('nv', {kit, api: {balances: async () => balances, accountPrice: async () => { priceReads++; return null; },
    accountAges: async () => ({basis: 'earliest_indexed_activity', truncated: false, data: addresses.map((value, index) => ({address: value, first_seen_slot: index + 1, first_seen_timestamp_ms: null}))})}});
  const rows = tree => nodes(tree, node => node.type === 'tr' && node.props.className === 'data-table-row');
  try {
    ui.render(); let tree = await ui.settled();
    assert.equal(text(nodes(tree, node => node.type === 'h1')[0]), 'Wallets');
    assert.deepEqual(rows(tree).map(row => fiatRaws(row)), [['2000000000'], ['200165828090408815'], ['0']]);
    for (const [index, row] of rows(tree).entries()) {
      const cell = nodes(row, node => node.props['data-label'] === 'Value'); assert.equal(cell.length, 1);
      assert.equal(text(cell[0]), 'value-of-' + balances[addresses[index]], 'the cell holds the value and nothing else');
      assert.equal(marked(cell[0], 'fiat-marker')[0].props['data-compact'], false);
      assert.equal(marked(row, 'name-tag-marker').length, 1);
      assert.equal(marked(row, 'name-tag-marker')[0].props['data-address'], nodes(row, node => node.type === 'Link')[0].props.to.slice('/account/'.length));
    }
    // Column headings are plain words: no help mark on "Value" or on any other heading, and none anywhere on the list.
    assert.deepEqual(nodes(tree, node => node.type === 'th').map(tidy), ['Wallet', 'First recorded ↑', 'Balance (XRS)', 'Value']);
    assert.deepEqual(terms(tree), []);
    // Nothing under the table explains the values.
    assert.equal(withClass(tree, 'accounts-price-note').length, 0); assert.doesNotMatch(text(tree), NOTES);
    assert.deepEqual(nodes(tree, node => node.type === 'p').map(text).filter(line => /value|price|rate|dollar|currency/i.test(line)), []);
    // Sorting by balance still orders the rows, and their values follow.
    const sort = nodes(tree, node => node.type === 'button' && /Balance \(XRS\)/.test(text(node))); assert.equal(sort.length, 1); sort[0].props.onClick(); tree = ui.render();
    assert.deepEqual(rows(tree).map(row => fiatRaws(row)[0]), ['200165828090408815', '2000000000', '0']);
    // The shared price belongs to the kit: the list neither reads it nor keeps a timer for it.
    assert.equal(priceReads, 0); assert.deepEqual(ui.timerDelays(), []);
  } finally { ui.dispose(); }
});

test('wallets list shows a dash, never a zero, while no price is available, and has no value column on Testnet', async () => {
  const balances = async () => ({[address(4)]: '1000000000'});
  let ui = harness('nv', {kit: stubKit({priced: false}), api: {balances}});
  try { ui.render(); const tree = await ui.settled(); assert.deepEqual(marked(tree, 'accounts-number accounts-usd').map(text), ['—']); assert.doesNotMatch(text(tree), /\$/); assert.doesNotMatch(text(tree), NOTES); }
  finally { ui.dispose(); }
  // Testnet has no price, so the list has no value column there (never a column of dashes), even if the kit
  // could price the amount, and nothing is asked of the kit.
  for (const priced of [false, true]) {
    const kit = stubKit({priced}); ui = harness('nv', {kit, api: {network: 'testnet', balances}});
    try {
      ui.render(); const tree = await ui.settled(); assert.deepEqual(marked(tree, 'accounts-number accounts-usd').map(text), []);
      assert.deepEqual(nodes(tree, node => node.type === 'th').map(tidy), ['Wallet ↑', 'Balance (XRS)']);
      assert.doesNotMatch(text(tree), /\$|Testnet/); assert.doesNotMatch(text(tree), NOTES); assert.deepEqual(terms(tree), []);
      assert.equal(marked(tree, 'fiat-marker').length, 0); assert.deepEqual(kit.calls, {value: [], micros: []});
    } finally { ui.dispose(); }
  }
});

test('validators show each stake with its value, and no value for a missing stake', async () => {
  const validators = [{address: address(5), stake: '1000000000000', blocks_proposed: 62436}, {address: address(6), stake: 2500000000000, blocks_proposed: 7}, {address: address(7), stake: null, blocks_proposed: null}];
  const ui = harness('mv', {api: {validators: async () => validators}});
  try {
    ui.render(); const tree = await ui.settled(), rows = nodes(tree, node => node.type === 'tr' && node.props.className === 'data-table-row group');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(row => fiatRaws(row)), [['1000000000000'], ['2500000000000'], []]);
    const stake = withClass(rows[0], 'xrs-with-fiat'); assert.equal(stake.length, 1);
    assert.match(text(stake[0]), /^1,000\s+value-of-1000000000000$/); assert.match(text(rows[0]), /62,436/);
    // On Mainnet the stacked amount keeps room for its value, so the row does not grow when the price arrives.
    assert.equal(stake[0].props.className, 'xrs-with-fiat stacked value-room');
    assert.equal(marked(rows[0], 'fiat-marker')[0].props['data-class'], 'fiat-secondary');
    assert.match(text(rows[2]), /—/);
    // Column headings are plain words, and the page carries no help mark at all.
    assert.deepEqual(nodes(tree, node => node.type === 'th').map(tidy), ['#', 'Identity / Address', 'Stake (XRS)', 'Status', 'Lifetime blocks proposed']);
    assert.deepEqual(terms(tree), []); assert.doesNotMatch(text(tree), NOTES);
  } finally { ui.dispose(); }
  // With no price the stake stands alone on Mainnet, and on Testnet no value is asked for even where one could be given.
  for (const [network, priced] of [['mainnet', false], ['testnet', false], ['testnet', true]]) {
    const kit = stubKit({priced}), bare = harness('mv', {kit, api: {network, validators: async () => validators}});
    try {
      bare.render(); const tree = await bare.settled(), rows = nodes(tree, node => node.type === 'tr' && node.props.className === 'data-table-row group');
      assert.equal(marked(tree, 'fiat-marker').length, 0); assert.match(text(rows[0]), /1,000/); assert.doesNotMatch(text(tree), /\$|value-of/); assert.doesNotMatch(text(tree), NOTES);
      assert.equal(withClass(tree, 'value-room').length, network === 'mainnet' ? 2 : 0);
      if (network === 'testnet') assert.deepEqual(kit.calls, {value: [], micros: []});
    } finally { bare.dispose(); }
  }
});

test('network figures put price and market cap in the reader\'s currency and value the total stake', async () => {
  const stats = {current_slot: 9, circulating_supply: '201873234000000000', total_staked: 3000000000000, market_cap_quote_raw: '2873436208402', market_cap_quote_decimals: 6};
  const kit = stubKit(), ui = harness('lv', {kit, api: {stats: async () => stats, validators: async () => []}});
  try {
    ui.render(); const tree = await ui.settled();
    const cap = marked(tree, 'fiat-marker').filter(node => node.props['data-usd-micros'] !== undefined); assert.equal(cap.length, 1); assert.equal(cap[0].props['data-prefix'], '');
    assert.equal(cap[0].props['data-usd-micros'], '2873436208402'); assert.equal(cap[0].props['data-decimals'], 6); assert.equal(cap[0].props['data-compact'], true);
    assert.deepEqual(kit.calls.micros.at(-1), ['2873436208402', 6]);
    const staked = marked(tree, 'fiat-marker').filter(node => node.props['data-raw'] !== undefined); assert.equal(staked.length, 1); assert.equal(staked[0].props['data-prefix'], '');
    assert.equal(staked[0].props['data-raw'], '3000000000000'); assert.equal(staked[0].props['data-compact'], true);
    // A single figure in a card keeps no empty line for its value: the card reads evenly with or without a price.
    assert.deepEqual(withClass(tree, 'money-stack').map(node => node.props.className), ['money-stack']); assert.equal(withClass(tree, 'value-room').length, 0);
    // The supply card, row by row: a plain label and its figure. The price has nothing in front of it.
    const card = nodes(tree, node => node.type === 'section' && /Supply and value/.test(text(node))); assert.equal(card.length, 1);
    const rows = nodes(card[0], node => node.props.className === 'flex justify-between items-center').map(row => inside(row).map(tidy));
    assert.deepEqual(rows, [['XRS price', '$0.01423'], ['Market cap', 'micros-2873436208402'], ['Circulating supply', '201,873,234 XRS'], ['Total supply', '—'],
      ['Total staked', '3,000 XRS value-of-3000000000000'], ['Registered validators', DEVICE_ZERO]]);
    // "Market cap" is the one label on the page with a help mark.
    assert.deepEqual(terms(tree), ['market-cap']); assert.deepEqual(marked(tree, 'term-marker').map(text), ['Market cap']); assert.equal(marked(tree, 'hint-marker').length, 0);
    assert.doesNotMatch(text(tree), NOTES);
  } finally { ui.dispose(); }
  // Testnet: no price row, no market cap row, no value under the stake and no help mark, even if a price existed.
  for (const priced of [false, true]) {
    const testnet = harness('lv', {kit: stubKit({priced}), api: {network: 'testnet', stats: async () => ({current_slot: 9, total_staked: 3000000000000}), validators: async () => []}});
    try {
      testnet.render(); const tree = await testnet.settled(); assert.doesNotMatch(text(tree), /XRS price|Market cap|\$|value-of|Testnet/); assert.doesNotMatch(text(tree), NOTES);
      assert.match(text(tree), /Total staked\s+3,000 XRS/); assert.deepEqual(terms(tree), []); assert.equal(marked(tree, 'fiat-marker').length, 0);
      assert.equal(withClass(tree, 'money-stack').length, 1); assert.equal(withClass(tree, 'value-room').length, 0);
      assert.deepEqual(testnet.kit.calls, {value: [], micros: []});
    } finally { testnet.dispose(); }
  }
});

test('market cap stays unavailable, not zero, when the feed gives no figure', async () => {
  const ui = harness('lv', {api: {stats: async () => ({current_slot: 9}), validators: async () => []}});
  try { ui.render(); const tree = await ui.settled(); assert.match(text(tree), /Market cap\s+—/); assert.equal(marked(tree, 'fiat-marker').length, 0); assert.doesNotMatch(text(tree), NOTES); }
  finally { ui.dispose(); }
  // With a figure from the feed but no price yet, the row shows the feed's own dollar figure, plainly.
  const feed = harness('lv', {kit: stubKit({priced: false}), api: {stats: async () => ({current_slot: 9, market_cap_quote_raw: '2873436208402', market_cap_quote_decimals: 6}), validators: async () => []}});
  try { feed.render(); const tree = await feed.settled(); assert.match(text(tree), /XRS price\s+—\s+Market cap\s+\$2\.87M/); assert.doesNotMatch(text(tree), NOTES); }
  finally { feed.dispose(); }
});

test('live transaction rows value native XRS amounts only', async () => {
  const from = address(8), to = address(9);
  const rowsData = [{signature: signature(0), block_slot: 12, timestamp: 1700000000000, from, to, tx_type: 'native_transfer', amount: '20000000000'},
    {signature: signature(1), block_slot: 12, timestamp: 1700000000000, from, to, tx_type: 'token_transfer', amount: '15000000'},
    {signature: signature(2), block_slot: 12, timestamp: 1700000000000, from, to, tx_type: 'stake', amount: 1000000000000}];
  const list = harness('rv', {api: {transactions: async () => ({data: rowsData, pagination: {page: 1, total_pages: 1, total: 3}})}});
  try {
    list.render(); const tree = await list.settled(), rows = nodes(tree, node => node.type === 'tr' && node.props.className === 'data-table-row');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(row => fiatRaws(row)), [['20000000000'], [], ['1000000000000']]);
    assert.equal(tidy(withClass(rows[0], 'xrs-with-fiat')[0]), '20 XRS value-of-20000000000');
    assert.match(text(rows[1]), /See details/); assert.doesNotMatch(text(rows[1]), /value-of|\$/); assert.doesNotMatch(text(tree), NOTES); assert.deepEqual(terms(tree), []);
  } finally { list.dispose(); }
  // The same rows on Testnet are the amounts alone.
  const testnet = harness('rv', {kit: stubKit(), api: {network: 'testnet', transactions: async () => ({data: rowsData, pagination: {page: 1, total_pages: 1, total: 3}})}});
  try {
    testnet.render(); const tree = await testnet.settled(), rows = nodes(tree, node => node.type === 'tr' && node.props.className === 'data-table-row');
    assert.equal(rows.length, 3); assert.equal(marked(tree, 'fiat-marker').length, 0); assert.match(text(rows[0]), /20 XRS/); assert.match(text(rows[2]), /1,000 XRS/);
    assert.doesNotMatch(text(tree), /value-of|\$/); assert.doesNotMatch(text(tree), NOTES); assert.deepEqual(testnet.kit.calls, {value: [], micros: []});
  } finally { testnet.dispose(); }
  const block = harness('sv', {params: {slot: '12'}, api: {block: async () => ({slot: 12, hash: 'ab'.repeat(32), parent_hash: 'cd'.repeat(32), poh_timestamp: 1700000000000, tx_count: 2, transactions: rowsData.slice(0, 2)})}});
  try {
    block.render(); const tree = await block.settled(), rows = nodes(tree, node => node.type === 'tr' && node.props.className === 'data-table-row');
    assert.deepEqual(rows.map(row => fiatRaws(row)), [['20000000000'], []]); assert.doesNotMatch(text(tree), NOTES); assert.deepEqual(terms(tree), []);
  } finally { block.dispose(); }
});

test('live transaction detail values the amount and the reported fee, and never a token amount', async () => {
  const base = {signature: signature(3), block_slot: 12, poh_timestamp: 1700000000000, status: 'confirmed', from: address(8), to: address(9)};
  let ui = harness('av', {params: {signature: signature(3)}, api: {transaction: async () => ({...base, tx_type: 'native_transfer', amount: '20000000000', fee: 1000000})}});
  try {
    ui.render(); const tree = await ui.settled();
    assert.deepEqual(fiatRaws(tree), ['20000000000', '1000000']);
    assert.match(text(tree), /Amount\s+20 XRS\s+value-of-20000000000\s+Fee\s+0\.001 XRS\s+value-of-1000000/);
    // "Fee" is a plain label here: the page carries no help mark.
    assert.deepEqual(terms(tree), []); assert.doesNotMatch(text(tree), NOTES);
  } finally { ui.dispose(); }
  ui = harness('av', {params: {signature: signature(3)}, api: {transaction: async () => ({...base, tx_type: 'token_transfer', amount: '20000000000'})}});
  try { ui.render(); const tree = await ui.settled(); assert.deepEqual(fiatRaws(tree), []); assert.match(text(tree), /See details/); assert.doesNotMatch(text(tree), /value-of|\$/); assert.doesNotMatch(text(tree), NOTES); }
  finally { ui.dispose(); }
});

test('token units are never given a money value: pools, tokens and contracts stay in their own units', async () => {
  const views = {iv: 'cv', cv: 'uv', uv: 'dv', dv: 'fv', pv: 'mv'};
  for (const [view, next] of Object.entries(views)) for (const part of ['XerisMoney', 'XerisKit.Fiat', 'XerisKit.XrsWithFiat']) assert.equal(count(between(view, next), part), 0, `${view}: ${part}`);
  const pools = [{pool_id: 'pool-one', token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2466055199338', reserve_b: '35101886', fee_bps: 30}];
  const ui = harness('pv', {api: {pools: async () => pools, tokens: async () => [{token_id: 'xrs_native', decimals: 9}, {token_id: 'xeris_usdc', decimals: 6}]}});
  try {
    ui.render(); const tree = await ui.settled();
    assert.match(text(tree), /2,466\.055199338\s+wXRS/); assert.match(text(tree), /35\.101886\s+xUSDC/);
    assert.equal(marked(tree, 'fiat-marker').length, 0); assert.doesNotMatch(text(tree), /\$|≈/); assert.deepEqual(ui.kit.calls, {value: [], micros: []});
  } finally { ui.dispose(); }
});

test('with the real money module a value reads like the amount beside it: the currency symbol and the figure', async t => {
  // These modules are part of the tree: one that fails to load is a failure here, not a skipped test.
  const modules = await Promise.all(['money', 'money-views', 'glossary'].map(name => import(`../src/${name}.mjs`)));
  const [{createMoney}, {createMoneyViews}, {createGlossary}] = modules, now = Date.UTC(2026, 10, 30, 12, 0, 0);
  // 1 XRS = $0.01423: 1e9 raw units * 1423 / 1e8 = 14,230 millionths of a dollar.
  let price = null;
  const money = createMoney({now: () => now, setInterval: () => 0, clearInterval() {},
    loadRates: async () => ({base: 'USD', asOf: '2026-11-30', observedAtMs: now - 60_000, stale: false, rates: {EUR: '0.91183'}}),
    loadPrice: async () => price && {numerator: '1423', denominator: '100000000', observedAtMs: String(now - 3000), expiresAtMs: String(now + 12_000)}});
  const kit = React => ({...fallbackKit(), money, ...createMoneyViews(React, money), ...createGlossary(React, {document: null})});
  const shown = tree => withClass(tree, 'fiat').map(text), wallet = address(0);
  const account = async value => ({address: value, balance: '1000000000000000', stake: '2500000000000', blocks_proposed: 62436});
  const page = harness('ov', {kit, params: {address: wallet}, api: {account}});
  try {
    // Before a price arrives: the balance and the facts, nothing else.
    page.render(); let tree = await page.settled();
    assert.deepEqual(shown(tree), []); assert.match(text(tree), /1,000,000\s+XRS/); assert.doesNotMatch(text(tree), /\$/); assert.doesNotMatch(text(tree), NOTES);
    // Once it has: "$14,230.00" under the balance, "1 XRS = $0.01423" under that, and the stake's value under the stake.
    price = true; await money.refresh(); tree = page.render();
    assert.deepEqual(shown(tree), ['$14,230.00', '1 XRS = $0.01423', '$35.58']);
    assert.equal(text(withClass(tree, 'wallet-value-line')[0]), '$14,230.00'); assert.equal(text(withClass(tree, 'wallet-value-rate')[0]), '1 XRS = $0.01423');
    assert.equal(tidy(withClass(tree, 'wallet-fact')[0]), '2,500 XRS $35.58');
    assert.deepEqual(withClass(tree, 'fiat').map(node => node.props['data-currency']), ['USD', 'USD', 'USD']);
    // The real help marks: one beside "Staked", one beside "Lifetime blocks proposed", none beside the balance or its value.
    assert.deepEqual(withClass(tree, 'glossary-term').map(node => tidy(node).replace(/ \?$/, '')), ['Staked', 'Lifetime blocks proposed']);
    assert.equal(withClass(tree, 'glossary-button').length, 2);
    // Another currency repaints every figure in place, still with nothing in front of it.
    assert.equal(money.setCurrency('EUR'), true); tree = page.render();
    assert.deepEqual(shown(tree), ['€12,975.34', '1 XRS = €0.01298', '€32.44']);
    assert.deepEqual(withClass(tree, 'fiat').map(node => node.props['data-currency']), ['EUR', 'EUR', 'EUR']);
    assert.doesNotMatch(text(tree), NOTES); assert.equal(money.setCurrency('USD'), true);
  } finally { page.dispose(); }
  const balances = {[address(1)]: '1000000000000', [address(2)]: '0', [address(3)]: '1'};
  const list = harness('nv', {kit, api: {balances: async () => balances}});
  try {
    list.render(); const tree = await list.settled();
    assert.deepEqual(marked(tree, 'accounts-number accounts-usd').map(text), ['$14.23', '$0.00', '<$0.01']);
    assert.equal(withClass(tree, 'glossary-button').length, 0); assert.doesNotMatch(text(tree), NOTES);
  } finally { list.dispose(); }
  const validators = harness('mv', {kit, api: {validators: async () => [{address: address(5), stake: '1000000000000', blocks_proposed: 7}]}});
  try {
    validators.render(); const tree = await validators.settled();
    assert.deepEqual(shown(tree), ['$14.23']); assert.equal(withClass(tree, 'glossary-button').length, 0); assert.doesNotMatch(text(tree), NOTES);
  } finally { validators.dispose(); }
  const stats = {current_slot: 9, circulating_supply: '201873234000000000', total_staked: '100000000000000000', market_cap_quote_raw: '2873436208402', market_cap_quote_decimals: 6};
  const network = harness('lv', {kit, api: {stats: async () => stats, validators: async () => []}});
  try {
    network.render(); const tree = await network.settled();
    assert.deepEqual(shown(tree), ['$0.01423', '$2.87M', '$1.42M']);
    assert.match(tidy(tree), /XRS price \$0\.01423 Market cap \? \$2\.87M Circulating supply 201,873,234 XRS Total supply — Total staked 100,000,000 XRS \$1\.42M Registered validators /);
    assert.ok(tidy(tree).includes('Registered validators ' + DEVICE_ZERO));
    assert.deepEqual(withClass(tree, 'glossary-term').map(node => tidy(node).replace(/ \?$/, '')), ['Market cap']); assert.equal(withClass(tree, 'glossary-button').length, 1);
    assert.doesNotMatch(text(tree), NOTES);
  } finally { network.dispose(); }
});

// The wallet page's own top: what it draws for an address that is no wallet, when the stake card is drawn, and the Watch button.
const MISSING = 'No wallet found';
test('an address that is no wallet gets one calm page and is never sent to the node', async () => {
  for (const [typed, why] of [['notarealaddress', 'not an address at all'], ['8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzx', 'cut off: allowed characters, too few bytes'],
    ['8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8T0', 'a character base58 never uses']]) {
    let reads = 0;
    const ui = harness('ov', {params: {address: typed}, api: {account: async () => { reads++; throw new Error('must not be read'); },
      accountTransactions: async () => { reads++; throw new Error('must not be read'); }}});
    try {
      ui.render(); const tree = await ui.settled();
      assert.equal(reads, 0, why);
      assert.equal(tree.type, 'main'); assert.equal(tree.props.className, 'history-view wallet-missing-view');
      assert.deepEqual(nodes(tree, node => node.type === 'h1').map(tidy), [MISSING], why);
      assert.deepEqual(nodes(tree, node => node.type === 'h2').map(tidy), ['No wallet with this address was found on Xeris Mainnet Beta.']);
      // What was typed is shown back as it is, never translated.
      const echo = withClass(tree, 'wallet-missing-address'); assert.equal(echo.length, 1); assert.equal(tidy(echo[0]), typed); assert.equal(echo[0].props.translate, 'no');
      assert.match(tidy(tree), /Check that the address is complete and has no typing mistakes\. If it belongs to the other network, choose that network at the foot of the page\./);
      // Ways on: back to Wallets (twice: the back link and the plain link) and the search box.
      assert.deepEqual(nodes(tree, node => node.type === 'Link').map(node => node.props.to), ['/balances', '/balances']);
      assert.deepEqual(nodes(tree, node => node.type === 'button').map(tidy), ['Search again']);
      // Nothing of a wallet is half drawn, and nothing asks the reader to try again.
      assert.doesNotMatch(tidy(tree), /Balance|Staked|Lifetime|Try again|could not|XRS|—/);
      assert.equal(withClass(tree, 'wallet-value').length, 0);
    } finally { ui.dispose(); }
  }
  const testnet = harness('ov', {params: {address: 'notarealaddress'}, api: {network: 'testnet'}});
  try {
    testnet.render(); const tree = await testnet.settled();
    assert.deepEqual(nodes(tree, node => node.type === 'h2').map(tidy), ['No wallet with this address was found on Xeris Testnet.']);
  } finally { testnet.dispose(); }
});

test('a node answer that names no wallet says so; a failure that may pass keeps the wallet and asks to try again', async () => {
  const failing = (code, retryable) => async () => { throw Object.assign(new Error('read failed'), {code, retryable}); };
  for (const code of ['UNSUPPORTED_ENDPOINT', 'RECORD_UNAVAILABLE']) {
    const ui = harness('ov', {params: {address: address(4)}, api: {account: failing(code, false)}});
    try {
      ui.render(); const tree = await ui.settled();
      assert.deepEqual(nodes(tree, node => node.type === 'h1').map(tidy), [MISSING], code);
      assert.equal(tidy(withClass(tree, 'wallet-missing-address')[0]), address(4));
    } finally { ui.dispose(); }
  }
  const busy = harness('ov', {params: {address: address(4)}, api: {account: failing('RATE_LIMITED', true)}});
  try {
    busy.render(); const tree = await busy.settled();
    assert.deepEqual(nodes(tree, node => node.type === 'h1').map(tidy), ['Wallet']);
    assert.match(tidy(tree), /We could not refresh this account yet\. Try again\./);
  } finally { busy.dispose(); }
  // A real address the chain has never seen is an ordinary empty wallet: 0 XRS, not an error.
  const empty = harness('ov', {params: {address: address(5)}, api: {account: async value => ({address: value, balance: 0, stake: 0, is_validator: false, blocks_proposed: 0})}});
  try {
    empty.render(); const tree = await empty.settled();
    assert.deepEqual(nodes(tree, node => node.type === 'h1').map(tidy), ['Wallet']); assert.match(tidy(tree), /Balance 0 XRS/);
    assert.doesNotMatch(tidy(tree), new RegExp(MISSING));
  } finally { empty.dispose(); }
});

test('the stake card is drawn for a wallet that stakes, has proposed blocks or is a validator, and never for two zeros', async () => {
  const facts = async account => {
    const ui = harness('ov', {params: {address: address(6)}, api: {account: async value => ({address: value, ...account})}});
    try { ui.render(); const tree = await ui.settled(); return {cards: withClass(tree, 'wallet-facts').length, grid: nodes(tree, node => typeof node.props.className === 'string' && node.props.className.startsWith('grid '))[0].props.className, text: tidy(tree)}; }
    finally { ui.dispose(); }
  };
  for (const account of [{balance: '5', stake: '1000000000', blocks_proposed: 0}, {balance: '5', stake: 0, blocks_proposed: 12}, {balance: '5', stake: '0', blocks_proposed: 0, is_validator: true}]) {
    const seen = await facts(account);
    assert.equal(seen.cards, 1, JSON.stringify(account)); assert.equal(seen.grid, 'grid grid-cols-1 md:grid-cols-2 gap-8 mb-12');
    assert.match(seen.text, /Staking Staked .* Lifetime blocks proposed/);
  }
  const plain = await facts({balance: '5', stake: 0, blocks_proposed: 0, is_validator: false});
  assert.equal(plain.cards, 0); assert.equal(plain.grid, 'grid grid-cols-1 gap-8 mb-12'); assert.doesNotMatch(plain.text, /Staking|Staked|Lifetime blocks proposed/);
});

test('the Watch button sits beside the address once the wallets module hands it over, and is simply absent without it', async () => {
  const asked = [];
  const WatchButton = ({address: value}) => element('button', {className: 'watch-marker', 'aria-pressed': false, children: 'Watch ' + value});
  const ui = harness('ov', {params: {address: address(7)}, page: {XerisExplorerWatch: React => { asked.push(typeof React.createElement); return Promise.resolve(WatchButton); }}});
  try {
    // The button is asked for when the wallet is drawn, and arrives a moment later.
    ui.render(); await ui.settled(); const tree = await ui.settled();
    assert.deepEqual(asked, ['function'], 'asked once, with the page\'s own React');
    const identity = withClass(tree, 'wallet-identity'); assert.equal(identity.length, 1);
    assert.deepEqual(withClass(identity[0], 'watch-marker').map(tidy), ['Watch ' + address(7)]);
  } finally { ui.dispose(); }
  // A module that fails to arrive leaves the address and its name tag exactly as they were.
  const failed = harness('ov', {params: {address: address(7)}, page: {XerisExplorerWatch: () => Promise.reject(new Error('offline'))}});
  try {
    failed.render(); await failed.settled(); const tree = await failed.settled();
    assert.equal(withClass(tree, 'watch-marker').length, 0); assert.match(tidy(withClass(tree, 'wallet-identity')[0]), new RegExp(address(7) + ' Known address$'));
  } finally { failed.dispose(); }
});

test('the patch module refuses a bundle it cannot patch completely', t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const script = ['import sys, json', 'sys.path.insert(0, sys.argv[1])', 'import ui_money', 'results = []',
    'for text in json.loads(sys.stdin.read()):',
    '    try:',
    '        ui_money.apply(text); results.append("patched")',
    '    except RuntimeError as error:',
    '        results.append(str(error))',
    'print(json.dumps(results))'].join('\n');
  const run = spawnSync('python3', ['-B', '-c', script, root], {input: JSON.stringify(['', 'const XerisKit=window.XerisExplorerKit(v);function hv(){}', bundle]), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024});
  if (run.error) { t.skip('python3 is not available here'); return; }
  assert.equal(run.status, 0, run.stderr);
  const [empty, changed, repeated] = JSON.parse(run.stdout);
  assert.match(empty, /^ui_money: the views no longer receive the experience kit$/);
  assert.match(changed, /^ui_money, helper functions: expected one match, found 0$/);
  assert.match(repeated, /^ui_money: the bundle already carries these patches$/);
});

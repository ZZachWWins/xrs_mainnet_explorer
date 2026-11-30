// The home page ("/", compiled view tv) as reworked by ui_home.py. These tests read
// the generated bundle, so run them after "python3 build.py". All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {rawUnits, compactUSD} from '../src/network.mjs';
import * as loaders from '../src/view-loaders.mjs';
import {fallbackKit} from '../src/experience.mjs';

const bundle = readFileSync(process.env.XERIS_TEST_BUNDLE || new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8');
const start = bundle.indexOf('function XerisNativeAmount('), end = bundle.indexOf('function hv(){', start);
assert.ok(start >= 0 && end > start, 'Expected generated explorer component boundaries');
const componentSource = bundle.slice(start, end);
const viewStart = bundle.indexOf('function tv('), viewEnd = bundle.indexOf('function nv(', viewStart);
assert.ok(viewStart >= 0 && viewEnd > viewStart, 'Expected the home view between tv and nv');
const homeSource = bundle.slice(viewStart, viewEnd);

const LINKS = ['https://dex.xerisweb.com', 'https://launchpad.xerisweb.com', 'https://xerisweb.com'];
const tick = () => new Promise(resolve => setImmediate(resolve));
const jsx = (type, props = {}, key) => ({type, props: props || {}, key});
const nodes = (node, predicate) => node && typeof node === 'object'
  ? [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => nodes(child, predicate))] : [];
const text = node => typeof node === 'string' ? node : node ? node.children.map(text).join(' ') : '';
const byClass = (tree, name) => nodes(tree, node => typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(name));
const one = (found, what) => { assert.equal(found.length, 1, 'Expected exactly one ' + what); return found[0]; };

// A small renderer: function components are called with their own hook state, so the
// components behind the view (strips, cells, links) run for real. Host elements become
// {type, props, children}; strings stay strings.
function harness({network = 'mainnet', kit = () => fallbackKit(), api = {}} = {}) {
  const instances = new Map(), pending = [], timers = new Map();
  let current = null, dirty = false, timerId = 0;
  const React = {
    Fragment: 'Fragment',
    useState(initial) {
      const self = current, index = self.at++;
      if (!(index in self.state)) self.state[index] = typeof initial === 'function' ? initial() : initial;
      return [self.state[index], value => {
        const next = typeof value === 'function' ? value(self.state[index]) : value;
        if (!Object.is(next, self.state[index])) { self.state[index] = next; dirty = true; }
      }];
    },
    useRef(initial) { const self = current, index = self.refAt++; return self.refs[index] || (self.refs[index] = {current: initial}); },
    useEffect(effect, deps) {
      const self = current, index = self.effectAt++, old = self.effects[index];
      if (!old || !deps || deps.some((value, i) => !Object.is(value, old.deps?.[i])))
        pending.push(() => { old?.cleanup?.(); self.effects[index] = {deps, cleanup: effect()}; });
    },
    createElement(type, props, ...values) {
      const {key, ...rest} = props || {};
      return jsx(type, {...rest, ...(values.length ? {children: values.length === 1 ? values[0] : values} : {})}, key);
    },
  };
  function expand(node, path) {
    if (node == null || typeof node === 'boolean') return [];
    if (Array.isArray(node)) return node.flatMap((child, index) => expand(child, `${path}.${child?.key ?? index}`));
    if (typeof node !== 'object') return [String(node)];
    if (typeof node.type === 'function') {
      const id = `${path}/${node.type.name}`;
      if (!instances.has(id)) instances.set(id, {state: [], refs: [], effects: []});
      const self = instances.get(id), previous = current;
      current = self; self.at = self.refAt = self.effectAt = 0;
      try { return expand(node.type(node.props), id); } finally { current = previous; }
    }
    const inside = expand(node.props.children, `${path}/${String(node.type)}`);
    return node.type === 'Fragment' ? inside : [{type: node.type, props: node.props, children: inside}];
  }
  // Identifiers from outside the component span (icons, router pieces) are opaque names.
  const known = new Set(Object.getOwnPropertyNames(globalThis)), scope = {};
  for (const word of componentSource.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) if (!known.has(word[0])) scope[word[0]] = word[0];
  const selected = {network, blocks: async () => [], stats: async () => { throw new Error('offline'); }, transactions: async () => ({data: []}),
    block: async () => null, accountPrice: async () => null, ...api};
  const History = () => null;
  History.RecentActivity = function RecentActivity(props) { return jsx('p', {className: 'recent-stub', 'data-props': JSON.stringify(props), children: 'Recent activity list'}); };
  Object.assign(scope, {a: {jsx, jsxs: jsx}, v: React, A: 'Link', console: {error() {}, warn() {}, log() {}},
    q: value => typeof value === 'string' ? value : '',
    setInterval: (callback, delay) => { const id = ++timerId; timers.set(id, {callback, delay}); return id; }, clearInterval: id => timers.delete(id),
    window: {XerisExplorerAPI: selected, XerisExplorerFormat: rawUnits, XerisExplorerUSD: compactUSD, XerisExplorerViews: loaders,
      XerisExplorerNavigation: () => () => null, XerisExplorerHistory: () => History, XerisExplorerKit: React => kit(React)}});
  vm.runInNewContext(componentSource + ';globalThis.__home=tv', scope, {timeout: 1000});
  return {
    render() {
      for (let pass = 0; pass < 10; pass++) {
        dirty = false;
        const tree = expand(jsx(scope.__home, {}), 'root');
        while (pending.length) pending.shift()();
        if (!dirty) return one(tree, 'root element');
      }
      assert.fail('The home view did not settle');
    },
    async settled() { await tick(); await tick(); await tick(); return this.render(); },
    timer(delay) { for (const timer of [...timers.values()]) if (timer.delay === delay) timer.callback(); },
    dispose() { for (const self of instances.values()) for (const effect of self.effects) effect?.cleanup?.(); },
  };
}

// A kit whose answers no built-in formatter could produce (euros), so a figure on
// the page proves the view asked the kit for it.
function stubKit({price = true} = {}) {
  const calls = {useMoney: 0, unitPrice: 0, fromUsdMicros: [], fiat: [], hints: []};
  const estimate = textValue => price ? {text: textValue, code: 'EUR', title: 'Estimated from the XRS/xUSDC pool price.', stale: false} : null;
  const money = {unitPrice() { calls.unitPrice++; return estimate('€0.01310'); },
    fromUsdMicros(micros, options) { calls.fromUsdMicros.push([micros, options]); return estimate('€2.64M'); },
    describe: () => 'Estimated from the XRS/xUSDC pool price, updated just now.'};
  const create = React => ({...fallbackKit(), money,
    useMoney() { calls.useMoney++; return money; },
    Fiat({raw, compact, prefix = ''}) { calls.fiat.push({raw, compact, prefix}); return price ? React.createElement('span', {className: 'fiat'}, prefix + '€39.30') : null; },
    Hint({id}) { calls.hints.push(id); return React.createElement('button', {type: 'button', className: 'hint-stub', 'data-hint': id}, '?'); },
    NameTag: () => React.createElement('span', {className: 'name-tag'}, 'Validator'),
    shortAddress: value => value.slice(0, 4) + '…' + value.slice(-4)});
  return {create, calls};
}

const proposer = '86TZWQYSiRkccYEAWfU2zbTvwcDouRFFWJ4TLkuYmkB1';
const blockRows = (count, extra = {}) => Array.from({length: count}, (_, index) => ({slot: 187447 - index, hash: (index + 1).toString(16).padStart(2, '0').repeat(32),
  tx_count: index === 1 ? 3 : index === 2 ? 1 : 0, poh_timestamp: Date.now() - 12_000 - index * 4000, ...extra}));
const liveStats = {current_slot: 187447, total_transactions: 113, total_accounts: 30, total_staked: 3000000000000, num_validators: 3,
  circulating_supply: '201870584986301008', market_cap_quote_raw: '2873430514793', market_cap_quote_decimals: 6, supply_stale: false};
const statCell = (tree, label) => one(byClass(tree, 'home-stat').filter(cell => text(byClass(cell, 'home-stat-label')[0]).startsWith(label)), label + ' figure');
const statValue = (tree, label) => text(byClass(statCell(tree, label), 'home-stat-value')[0]).replace(/\s+/g, ' ').trim();
const hintsOf = cell => nodes(cell, node => node.props['data-hint']).map(node => node.props['data-hint']);

test('every asserted home patch is present in the built bundle', () => {
  for (const expected of [
    'homeMainnet=window.XerisExplorerAPI.network==="mainnet"', 'homeBlocks=Array.isArray(e)?e.slice(0,',
    'a.jsxs("main",{className:"home max-w-7xl mx-auto px-10 pt-16",children:[',
    'a.jsx(XerisHomeWelcome,{}),homeMainnet?a.jsx(XerisHomeMarket,{stats:l,status:statsStatus}):a.jsx(XerisHomeTestnet,{})',
    'a.jsx(XerisHomeNetwork,{stats:l,status:statsStatus,blocks:e,blocksStatus:blocksStatus,mainnet:homeMainnet})',
    'a.jsxs("div",{className:"home-lists",children:[a.jsxs("section",{className:"home-panel home-list home-blocks"',
    'a.jsx("h2",{id:"home-blocks-title",children:"Latest blocks"})', 'XerisHomeUpdated(x,g,blocksStatus,homeMainnet)',
    'homeMainnet&&a.jsxs(A,{to:"/history/blocks",className:"home-more",children:["View all blocks"',
    'a.jsx("div",{className:"home-table-wrap",children:a.jsxs("table",{className:"home-table w-full text-left border-collapse"',
    'a.jsx("th",{scope:"col",className:"data-table-header",children:"Block"})',
    'homeProducers?["Produced by",a.jsx(XerisKit.Hint,{id:"proposer"})]:["Hash",a.jsx(XerisKit.Hint,{id:"hash"})]',
    'a.jsx("th",{scope:"col",className:"data-table-header home-col-count",children:"Transactions"})',
    'a.jsx("th",{scope:"col",className:"data-table-header text-right",children:"Time"})',
    'homeBlocks.length>0?homeBlocks.map((b,C)=>',
    'a.jsx("span",{className:"home-count-phrase",children:XerisHomeCount(b.tx_count)===1?"1 transaction":`${XerisHomeCount(b.tx_count).toLocaleString("en-US")} transactions`})',
    'a.jsx(XerisHomeProducer,{address:b.proposer})',
    'className:"home-col-count py-4 "+(b.tx_count?"font-bold text-white":"text-text-dim")',
    'a.jsxs("section",{className:"home-panel home-list home-activity"', 'a.jsx("h2",{id:"home-activity-title",children:"Latest transactions"})',
    'a.jsxs(A,{to:"/transactions",className:"home-more",children:["All transactions"',
    'a.jsx(XerisHistoryRoute.RecentActivity,{})]})]}),a.jsx(XerisHomeNext,{})]})}',
    // Honest states and the timed block rows that earlier repairs added are still here.
    'children:"Loading recent blocks…"', 'blocksStatus==="unavailable"?"Recent blocks are updating.":"No blocks found in the retained window."',
    'window.XerisExplorerViews.relativeAge(b.poh_timestamp)', 'window.XerisExplorerViews.formatDateTime(b.poh_timestamp)',
    'window.XerisExplorerViews.dashboardLoader(window.XerisExplorerAPI,',
  ]) assert.ok(homeSource.includes(expected), 'Missing home patch: ' + expected);
  for (const component of ['Arrow', 'Estimate', 'CompactXrs', 'Count', 'Updated', 'Stat', 'Welcome', 'Testnet', 'Market', 'Network', 'Producer', 'Next'])
    assert.equal(homeSource.split(`function XerisHome${component}(`).length, 2, `Expected one XerisHome${component} inside the view span`);
  // The confusing pieces are gone: the ten-block sum, the orphan card and the duplicate panel.
  for (const removed of ['TXS (10 Blocks)', 'Live Chain', 'POH SLOT', 'OBSERVED', 'Recorded TXS', 'Current Slot', 'XRS Market Cap', '"Recent Activity"', 'a.jsx(er,', 'animate-in fade-in', 'overflow-x-auto'])
    assert.ok(!homeSource.includes(removed), 'Still on the home page: ' + removed);
  // Outside its own span the home transform changed nothing that names it.
  assert.equal(bundle.split('XerisHome').length - 1, homeSource.split('XerisHome').length - 1);
});

test('the home transform refuses a changed or already reworked view with a labelled error', t => {
  const script = 'import sys, ui_home\ntry:\n    ui_home.apply(sys.stdin.read())\n    print("applied")\nexcept RuntimeError as error:\n    print("refused:", error)\n';
  const run = source => spawnSync('python3', ['-B', '-c', script], {cwd: fileURLToPath(new URL('..', import.meta.url)), input: source, encoding: 'utf8'});
  const changed = run('function tv(){return null}function nv(){}');
  if (changed.error) { t.skip('python3 is not available'); return; }
  assert.match(changed.stdout, /^refused: home derived values: expected one match, found 0/);
  assert.match(run('function nv(){}').stdout, /^refused: home: view boundary changed/);
  assert.match(run(bundle).stdout, /^refused: home: the view was already reworked/);
});

test('Mainnet home welcomes a newcomer and prices the market strip through the kit', async () => {
  const kit = stubKit(), ui = harness({kit: kit.create, api: {blocks: async () => blockRows(10, {proposer}), stats: async () => liveStats}});
  try {
    ui.render(); const tree = await ui.settled(), page = text(tree);
    assert.equal(tree.type, 'main'); assert.match(tree.props.className, /(^| )home( |$)/);
    assert.equal(text(one(nodes(tree, node => node.type === 'h1'), 'page heading')), 'Explore the Xeris network');
    assert.match(page, /Look up any wallet, transaction or block/);
    assert.equal(nodes(tree, node => node.type === 'input' || node.type === 'form').length, 0, 'The header owns the only search box');

    const market = one(byClass(tree, 'home-market'), 'market strip');
    assert.ok(kit.calls.useMoney > 0 && kit.calls.unitPrice > 0, 'The price comes from the money store');
    // The node's own market cap, in xUSDC raw units, converted by the store (compact) and not recomputed here.
    const [micros, options] = kit.calls.fromUsdMicros.at(-1);
    assert.equal(micros, '2873430514793'); assert.equal(options.compact, true);
    assert.equal(statValue(market, 'XRS price'), '≈ €0.01310');
    assert.equal(statValue(market, 'Market cap'), '≈ €2.64M');
    assert.equal(statValue(market, 'Circulating supply'), '201.87M XRS');
    assert.equal(byClass(statCell(market, 'Circulating supply'), 'home-stat-value')[0].props.title, '201,870,584.986301008 XRS');
    assert.doesNotMatch(text(market), /\$/, 'No built-in dollar figure when the kit prices the strip');
    for (const [label, hint] of [['XRS price', 'fiat-value'], ['Market cap', 'market-cap'], ['Circulating supply', 'circulating-supply']])
      assert.deepEqual(hintsOf(statCell(market, label)), [hint]);
    // Each estimate carries the sign, its provenance and is never offered for translation.
    const estimates = byClass(market, 'fiat');
    assert.equal(estimates.length, 2);
    for (const value of estimates) { assert.match(text(value), /^≈/); assert.equal(value.props.title, 'Estimated from the XRS/xUSDC pool price.'); assert.equal(value.props.translate, 'no'); assert.equal(value.props['data-currency'], 'EUR'); }
    const cue = one(byClass(market, 'home-cue'), 'estimate cue');
    assert.equal(text(cue), 'Estimates, based on one on-chain pool price'); assert.equal(cue.props.title, 'Estimated from the XRS/xUSDC pool price, updated just now.');
    assert.equal(nodes(market, node => node.props['data-stale'] || /is-delayed/.test(node.props.className || '')).length, 0, 'A fresh feed is not marked delayed');

    const network = one(byClass(tree, 'home-network'), 'network strip');
    assert.equal(statValue(network, 'Latest block'), '187,447');
    assert.match(text(byClass(statCell(network, 'Latest block'), 'home-stat-sub')[0]), /^\d+ secs ago$/);
    assert.equal(statValue(network, 'Transactions'), '113');
    assert.equal(statValue(network, 'Wallets'), '30');
    assert.equal(statValue(network, 'Validators'), '3');
    assert.equal(statValue(network, 'Total staked'), '3,000 XRS');
    assert.equal(text(byClass(statCell(network, 'Total staked'), 'home-stat-sub')[0]), '≈ €39.30');
    // The view asks for the "≈" itself: an estimate is marked as one whatever the kit's default prefix is.
    assert.deepEqual(kit.calls.fiat.at(-1), {raw: '3000000000000', compact: true, prefix: '≈ '});
    for (const [label, hint] of [['Latest block', 'block'], ['Transactions', 'transaction'], ['Wallets', 'address'], ['Validators', 'validator'], ['Total staked', 'total-staked']])
      assert.deepEqual(hintsOf(statCell(network, label)), [hint]);
    assert.equal(nodes(tree, node => node.props.translate === 'no' && text(node) === 'XRS').length, 2, 'Currency codes are kept out of translation');

    // Latest blocks beside latest transactions, each with its way onward.
    const blocks = one(byClass(tree, 'home-blocks'), 'blocks panel'), activity = one(byClass(tree, 'home-activity'), 'transactions panel');
    assert.equal(text(nodes(blocks, node => node.type === 'h2')[0]), 'Latest blocks'); assert.equal(text(nodes(activity, node => node.type === 'h2')[0]), 'Latest transactions');
    assert.equal(text(one(nodes(blocks, node => node.type === 'Link' && node.props.to === '/history/blocks'), 'archive link')).trim(), 'View all blocks');
    assert.equal(text(one(nodes(activity, node => node.type === 'Link' && node.props.to === '/transactions'), 'transactions link')).trim(), 'All transactions');
    assert.equal(one(byClass(activity, 'recent-stub'), 'maintained activity list').props['data-props'], '{}');
    const rows = nodes(blocks, node => node.type === 'tr' && node.props.className === 'data-table-row');
    assert.ok(rows.length >= 5 && rows.length < 10, 'A short list, not the whole ten-block window');
    assert.deepEqual(nodes(blocks, node => node.type === 'th').map(node => text(node).replace(/\s*\?$/, '').trim()), ['Block', 'Produced by', 'Transactions', 'Time']);
    assert.equal(nodes(rows[0], node => node.type === 'Link' && node.props.to === '/block/187447').length, 1);
    const producer = one(nodes(rows[0], node => node.type === 'Link' && node.props.to === '/account/' + proposer), 'producer link');
    assert.equal(text(producer), '86TZ…mkB1'); assert.equal(producer.props.translate, 'no'); assert.equal(producer.props.title, proposer);
    // A block's time keeps its date; a count reads as a number in its column and as a phrase on a phone.
    assert.match(text(rows[0].children.at(-1)), /secs ago/); assert.match(text(rows[0].children.at(-1)), /20\d\d/);
    assert.deepEqual(rows.slice(0, 3).map(row => text(byClass(row, 'home-count-phrase')[0])), ['0 transactions', '3 transactions', '1 transaction']);
    assert.deepEqual(rows.slice(0, 3).map(row => text(byClass(row, 'home-col-count')[0])), ['0', '3', '1']);
    assert.doesNotMatch(page, /TXS|Live Chain|POH|10 Blocks/i);
  } finally { ui.dispose(); }
});

test('without a money store the market cap is the existing dollar figure and no price is invented', async () => {
  const ui = harness({api: {blocks: async () => blockRows(3), stats: async () => liveStats}});
  try {
    ui.render(); const tree = await ui.settled(), market = one(byClass(tree, 'home-market'), 'market strip');
    assert.equal(compactUSD(liveStats.market_cap_quote_raw, 6), '$2.87M');
    assert.equal(statValue(market, 'Market cap'), '≈ $2.87M');
    assert.match(statValue(market, 'XRS price'), /^— Not available right now$/);
    assert.equal(statValue(market, 'Circulating supply'), '201.87M XRS');
    // No producers reported: the table falls back to the block hash, marked as chain data.
    const blocks = one(byClass(tree, 'home-blocks'), 'blocks panel');
    assert.deepEqual(nodes(blocks, node => node.type === 'th').map(node => text(node).trim()), ['Block', 'Hash', 'Transactions', 'Time']);
    const hash = one(byClass(nodes(blocks, node => node.type === 'tr' && node.props.className === 'data-table-row')[0], 'home-col-hash'), 'hash cell');
    assert.equal(text(hash), '01'.repeat(32)); assert.equal(hash.props.translate, 'no');
    assert.equal(nodes(tree, node => node.type === 'Link' && String(node.props.to).startsWith('/account/')).length, 0);
  } finally { ui.dispose(); }
});

test('a market cap that is not in six-decimal units is never sent through the currency conversion', async () => {
  const kit = stubKit(), ui = harness({kit: kit.create, api: {stats: async () => ({...liveStats, market_cap_quote_raw: '287343051479300', market_cap_quote_decimals: 8, supply_stale: true})}});
  try {
    ui.render(); const tree = await ui.settled(), market = one(byClass(tree, 'home-market'), 'market strip');
    assert.deepEqual(kit.calls.fromUsdMicros, []);
    assert.equal(statValue(market, 'Market cap'), '≈ $2.87M');
    // A supply feed held past its expiry is said to be delayed, in words and on both figures that depend on it,
    // without adding a line: a cell keeps its height whatever its state.
    assert.equal(text(one(byClass(market, 'home-cue'), 'market cue')), 'Estimates. Market cap and supply are delayed.');
    const cap = one(byClass(statCell(market, 'Market cap'), 'fiat'), 'market cap estimate');
    assert.equal(cap.props['data-stale'], 'true'); assert.equal(cap.props.title, 'Delayed: the last verified figure is shown.');
    const supply = byClass(statCell(market, 'Circulating supply'), 'home-stat-value')[0];
    assert.match(supply.props.className, /(^| )is-delayed( |$)/); assert.equal(supply.props.title, 'Delayed: the last verified figure is shown.');
    assert.equal(byClass(market, 'home-stat-sub').length, 0);
  } finally { ui.dispose(); }
});

test('a price the kit cannot stand behind is unavailable, not zero', async () => {
  const kit = stubKit({price: false}), ui = harness({kit: kit.create, api: {stats: async () => ({...liveStats, market_cap_quote_raw: undefined, circulating_supply: undefined})}});
  try {
    ui.render(); const tree = await ui.settled(), market = one(byClass(tree, 'home-market'), 'market strip');
    for (const label of ['XRS price', 'Market cap', 'Circulating supply']) assert.equal(statValue(market, label), '— Not available right now');
    assert.equal(byClass(market, 'fiat').length, 0); assert.doesNotMatch(text(market), /[0-9]/);
    assert.equal(text(byClass(statCell(tree, 'Total staked'), 'home-stat-sub')[0]), '', 'The staked value keeps its line but shows no estimate');
  } finally { ui.dispose(); }
});

test('Testnet shows network facts, says its coins have no value and shows no fiat anywhere', async () => {
  const kit = stubKit(), ui = harness({network: 'testnet', kit: kit.create, api: {blocks: async () => blockRows(4, {proposer}),
    stats: async () => ({current_slot: 187447, total_transactions: 9, total_accounts: 4, total_staked: 5000000000, num_validators: 2})}});
  try {
    ui.render(); const tree = await ui.settled(), page = text(tree);
    assert.equal(byClass(tree, 'home-market').length, 0);
    assert.doesNotMatch(page, /XRS price|Market cap|Circulating supply|Estimates/);
    const note = one(byClass(tree, 'home-note'), 'Testnet note');
    assert.match(text(note), /You are viewing Testnet\./); assert.match(text(note), /Testnet coins are for practice and have no value/);
    assert.deepEqual([kit.calls.useMoney, kit.calls.unitPrice, kit.calls.fromUsdMicros.length, kit.calls.fiat.length], [0, 0, 0, 0], 'Testnet never asks for a price');
    assert.equal(byClass(tree, 'fiat').length, 0); assert.doesNotMatch(page, /[≈$€]/);
    const network = one(byClass(tree, 'home-network'), 'network strip');
    assert.equal(statValue(network, 'Latest block'), '187,447'); assert.equal(statValue(network, 'Transactions'), '9');
    assert.equal(statValue(network, 'Wallets'), '4'); assert.equal(statValue(network, 'Validators'), '2'); assert.equal(statValue(network, 'Total staked'), '5 XRS');
    assert.equal(byClass(statCell(network, 'Total staked'), 'home-stat-sub').length, 0);
    // The full archive is Mainnet only, so Testnet offers no link into it.
    assert.equal(nodes(tree, node => node.type === 'Link' && node.props.to === '/history/blocks').length, 0);
    assert.equal(nodes(tree, node => node.type === 'Link' && node.props.to === '/transactions').length, 1);
    assert.match(text(one(byClass(tree, 'home-updated').filter(node => /Refreshes/.test(text(node))), 'refresh cue')), /every 30 seconds/);
  } finally { ui.dispose(); }
});

test('figures that are loading or unavailable are never shown as zero', async () => {
  let failStats, failBlocks;
  const kit = stubKit({price: false}), ui = harness({kit: kit.create, api: {
    stats: () => new Promise((_, reject) => { failStats = reject; }), blocks: () => new Promise((_, reject) => { failBlocks = reject; })}});
  try {
    let tree = ui.render();
    const values = () => byClass(tree, 'home-stat-value').map(node => text(node).trim());
    assert.equal(values().length, 8);
    for (const value of values()) assert.equal(value, 'Loading…');
    assert.equal(byClass(tree, 'home-skeleton').length, 8);
    assert.equal(nodes(tree, node => node.props.className === 'view-loading' && /Loading recent blocks/.test(text(node))).length, 1);

    failStats(new Error('offline')); failBlocks(new Error('offline')); tree = await ui.settled();
    for (const value of values()) assert.equal(value, '— Not available right now');
    assert.doesNotMatch(byClass(tree, 'home-stats').map(text).join(' '), /[0-9]/, 'No digit stands in for a missing figure');
    assert.equal(text(one(nodes(tree, node => node.props.role === 'status' && /figures/.test(text(node))), 'status note')), 'Network figures are updating. This page retries automatically.');
    assert.match(text(one(byClass(tree, 'home-blocks'), 'blocks panel')), /Recent blocks are updating\./);
    assert.doesNotMatch(text(tree), /No blocks found/);
  } finally { ui.dispose(); }
});

test('a real zero is shown as zero, and the last good figures stay through a failed refresh', async () => {
  let fail = false;
  const zero = {current_slot: 0, total_transactions: 0, total_accounts: 0, total_staked: 0, num_validators: 0};
  const ui = harness({network: 'testnet', api: {stats: async () => { if (fail) throw new Error('offline'); return zero; }, blocks: async () => { if (fail) throw new Error('offline'); return blockRows(2); }}});
  try {
    ui.render(); let tree = await ui.settled();
    for (const label of ['Transactions', 'Wallets', 'Validators']) assert.equal(statValue(tree, label), '0');
    assert.equal(statValue(tree, 'Total staked'), '0 XRS');
    assert.equal(text(byClass(one(byClass(tree, 'home-network'), 'network strip'), 'home-cue')[0]), '');
    fail = true; ui.timer(30000); tree = await ui.settled();
    assert.equal(statValue(tree, 'Latest block'), '187,447'); assert.equal(statValue(tree, 'Total staked'), '0 XRS');
    assert.equal(text(byClass(one(byClass(tree, 'home-network'), 'network strip'), 'home-cue')[0]), 'Showing the last figures received.');
    assert.match(text(one(byClass(one(byClass(tree, 'home-blocks'), 'blocks panel'), 'home-updated'), 'updated cue')), /^Last updated /);
  } finally { ui.dispose(); }
});

test('the only links off the site are the three Xeris destinations, opened safely', async () => {
  for (const network of ['mainnet', 'testnet']) {
    const ui = harness({network, kit: stubKit().create, api: {blocks: async () => blockRows(6, {proposer}), stats: async () => liveStats}});
    try {
      ui.render(); const tree = await ui.settled();
      const next = one(byClass(tree, 'home-next'), 'next steps row');
      assert.equal(text(nodes(next, node => node.type === 'h2')[0]), 'New to Xeris?');
      const anchors = nodes(tree, node => node.type === 'a');
      assert.deepEqual(anchors.map(node => node.props.href), LINKS);
      for (const anchor of anchors) {
        assert.equal(anchor.props.target, '_blank'); assert.equal(anchor.props.rel, 'noopener noreferrer');
        assert.equal(text(byClass(anchor, 'home-next-text')[0]).trim().split(/\s+/).length, 5, 'Each destination has a five-word description');
        assert.match(text(anchor), /Opens in a new tab/);
      }
      assert.deepEqual(anchors.map(node => text(byClass(node, 'home-next-name')[0])), ['DEX', 'Launchpad', 'Xeris']);
      // Nothing else on the page points off the site, in any attribute.
      const external = nodes(tree, node => Object.values(node.props).some(value => typeof value === 'string' && /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(value)));
      assert.deepEqual(external.map(node => node.props.href), LINKS);
    } finally { ui.dispose(); }
  }
  assert.deepEqual([...homeSource.matchAll(/https?:\/\/[^"'`\s)]+/g)].map(match => match[0]), LINKS);
});

test('home styles take every colour from the design tokens and reach the built stylesheet', () => {
  const css = readFileSync(new URL('../src/styles/70-home.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const tokens = readFileSync(new URL('../src/styles/00-tokens.css', import.meta.url), 'utf8');
  assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|color-mix)\(/gi) || [], [], 'No literal colour: both themes read the same tokens');
  const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map(match => match[1]));
  assert.ok(used.size > 8);
  for (const name of used) {
    assert.match(name, /^--x-/, name + ' is not a design token');
    // The two shape tokens belong to the site's shape rule and always carry a fallback here.
    if (/^--x-radius/.test(name)) assert.ok(!css.includes(`var(${name})`), name + ' needs its fallback');
    else assert.ok(tokens.includes(name + ':'), name + ' is not defined in 00-tokens.css');
  }
  // Motion is optional: the waiting bar only pulses when motion is welcome, and hover movement is switched off on request.
  assert.match(css, /@media\(prefers-reduced-motion:no-preference\)\{\.home-skeleton\{animation:/);
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)\{[^}]*transition:none/);
  assert.equal((css.match(/animation:/g) || []).length, 1);
  const built = readFileSync(new URL('../dist/experience.css', import.meta.url), 'utf8');
  for (const rule of ['.home-panel{', '.home-stats{', '.home-lists{', '.home-next{']) assert.ok(built.includes(rule), 'Missing from the built stylesheet: ' + rule);
});

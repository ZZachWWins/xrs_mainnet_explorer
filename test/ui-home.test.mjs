// The home page ("/", compiled view tv) as reworked by ui_home.py. These tests read
// the generated bundle, so run them after "python3 build.py". All data is synthetic.
import {beforeNumberPatches} from './compiled-numbers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {rawUnits, compactUSD} from '../src/network.mjs';
import * as loaders from '../src/view-loaders.mjs';
import {fallbackKit} from '../src/experience.mjs';
import {SITE_LINKS} from '../src/site-links.mjs';

// Read as these patches left it: the number writer's patches (ui_numbers.py, tested in ui-numbers.test.mjs) come after them.
const bundle = beforeNumberPatches(readFileSync(process.env.XERIS_TEST_BUNDLE || new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8'));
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
  History.EcosystemVolume = () => jsx('div', {className: 'volume-stub'});
  History.RecentActivity = function RecentActivity(props) { return jsx('p', {className: 'recent-stub', 'data-props': JSON.stringify(props), children: 'Recent activity list'}); };
  // The page itself: only whether the tab is hidden, and who listens for that changing.
  const page = {hidden: false, watchers: new Set(),
    addEventListener(type, listener) { assert.equal(type, 'visibilitychange'); this.watchers.add(listener); },
    removeEventListener(type, listener) { assert.equal(type, 'visibilitychange'); this.watchers.delete(listener); }};
  Object.assign(scope, {a: {jsx, jsxs: jsx}, v: React, A: 'Link', console: {error() {}, warn() {}, log() {}}, document: page,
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
    page, window:scope.window, show(visible) { page.hidden = !visible; for (const watcher of [...page.watchers]) watcher(); },
    dispose() { for (const self of instances.values()) for (const effect of self.effects) effect?.cleanup?.(); },
  };
}

// A kit whose answers no built-in formatter could produce (euros), so a figure on
// the page proves the view asked the kit for it. Its Fiat prints any prefix it is
// handed and its NameTag always has a name to offer, so the page can only stay free
// of "≈" and of tags by not asking for them.
function stubKit({price = true, stale = false} = {}) {
  const calls = {useMoney: 0, unitPrice: 0, fromUsdMicros: [], fiat: [], hints: [], tags: 0};
  const figure = textValue => price ? {text: textValue, code: 'EUR', title: 'From the XRS / xUSDC pool price.', stale} : null;
  const money = {unitPrice() { calls.unitPrice++; return figure('€0.01310'); },
    fromUsdMicros(micros, options) { calls.fromUsdMicros.push([micros, options]); return figure('€2.64M'); },
    describe: () => 'From the XRS / xUSDC pool price, updated just now.'};
  const create = React => ({...fallbackKit(), money,
    useMoney() { calls.useMoney++; return money; },
    Fiat(props) { calls.fiat.push({...props}); return price ? React.createElement('span', {className: 'fiat', title: 'From the XRS / xUSDC pool price.'}, (props.prefix ?? '') + '€39.30') : null; },
    Hint({id}) { calls.hints.push(id); return React.createElement('button', {type: 'button', className: 'hint-stub', 'data-hint': id}, '?'); },
    NameTag() { calls.tags++; return React.createElement('span', {className: 'name-tag'}, 'Validator'); },
    shortAddress: value => value.slice(0, 4) + '…' + value.slice(-4)});
  return {create, calls};
}

const proposer = '86TZWQYSiRkccYEAWfU2zbTvwcDouRFFWJ4TLkuYmkB1';
const blockRows = (count, extra = {}) => Array.from({length: count}, (_, index) => ({slot: 187447 - index, hash: (index + 1).toString(16).padStart(2, '0').repeat(32),
  tx_count: index === 1 ? 3 : index === 2 ? 1 : 0, poh_timestamp: Date.now() - 12_000 - index * 4000, ...extra}));
const liveStats = {current_slot: 187447, total_transactions: 113, total_accounts: 30, total_staked: 3000000000000, num_validators: 3,
  circulating_supply: '201870584986301008', market_cap_quote_raw: '2873430514793', market_cap_quote_decimals: 6, supply_stale: false};
const DELAYED = 'Delayed: the last verified figure is shown.';
const figuresOf = tree => one(byClass(tree, 'home-figures'), 'figures panel');
const labelsOf = tree => byClass(tree, 'home-stat-label').map(label => text(label).replace(/\s*\?$/, '').trim());
const statCell = (tree, label) => one(byClass(tree, 'home-stat').filter(cell => text(byClass(cell, 'home-stat-label')[0]).startsWith(label)), label + ' figure');
const statValue = (tree, label) => text(byClass(statCell(tree, label), 'home-stat-value')[0]).replace(/\s+/g, ' ').trim();
const kinds = node => Array.from(node.children, child => child.type);
const hintsOf = cell => nodes(cell, node => node.props['data-hint']).map(node => node.props['data-hint']);
// Everything a reader can see or hover: the text and every string attribute.
const everyString = tree => [text(tree), ...nodes(tree, () => true).flatMap(node => Object.values(node.props).filter(value => typeof value === 'string'))].join('\n');
// What the page must never say again: a caveat, a cue or a caption that explains the obvious.
const NOTES = /≈|estimat|approx|pool price|delayed|no value|practice|refreshes|newest first|three places|last updated|retries|last figures/i;

test('every asserted home patch is present in the built bundle', () => {
  for (const expected of [
    'homeMainnet=window.XerisExplorerAPI.network==="mainnet"', 'homeBlocks=Array.isArray(e)?e.slice(0,',
    'a.jsxs("main",{className:"home max-w-7xl mx-auto px-10 pt-16","data-feed":homeFeed,children:[',
    'a.jsxs("div",{className:"home-panel home-overview",children:[',
    'a.jsx(XerisHomePicker,{chart:homeChart,selected:homeFeed,choose:setHomeFeed})',
    'a.jsx(XerisHomeWelcome,{}),a.jsx(XerisHomeFigures,{stats:l,status:statsStatus,blocks:e,blocksStatus:blocksStatus,mainnet:homeMainnet})]}),',
    'a.jsxs("div",{className:"home-lists",children:[a.jsxs("section",{className:"home-panel home-list home-blocks"',
    'a.jsxs("div",{className:"home-list-head",children:[a.jsx("h2",{id:"home-blocks-title",children:"Latest blocks"}),homeMainnet&&',
    'homeMainnet&&a.jsxs(A,{to:"/history/blocks",className:"home-more","aria-label":"View all blocks",children:["View all"',
    'a.jsx("div",{className:"home-table-wrap",children:a.jsxs("table",{className:"home-table w-full text-left border-collapse"',
    'a.jsx("th",{scope:"col",className:"data-table-header",children:"Block"})',
    'a.jsx("th",{scope:"col",className:"data-table-header home-col-wide",children:homeProducers?"Produced by":"Hash"})',
    'a.jsx("th",{scope:"col",className:"data-table-header home-col-count",children:"Transactions"})',
    'a.jsx("th",{scope:"col",className:"data-table-header text-right",children:"Time"})',
    'homeBlocks.length>0?homeBlocks.map((b,C)=>',
    'a.jsx("span",{className:"home-count-phrase",children:XerisHomeCount(b.tx_count)===1?"1 transaction":`${XerisHomeCount(b.tx_count).toLocaleString("en-US")} transactions`})',
    'a.jsx(XerisHomeProducer,{address:b.proposer})',
    'className:"home-col-count py-4 "+(b.tx_count?"font-bold text-white":"text-text-dim")',
    'a.jsxs("section",{className:"home-panel home-list home-activity"',
    'a.jsxs("div",{className:"home-list-head",children:[a.jsx("h2",{id:"home-activity-title",children:"Latest transactions"}),a.jsxs(A,{to:"/transactions"',
    'a.jsxs(A,{to:"/transactions",className:"home-more","aria-label":"View all transactions",children:["View all"',
    'a.jsx(XerisHistoryRoute.RecentActivity,{})]})]}),a.jsx(XerisHomeNext,{})]})}',
    // Honest states and the timed block rows that earlier repairs added are still here.
    'children:"Loading recent blocks…"', 'blocksStatus==="unavailable"?"Recent blocks are updating.":"No blocks found in the retained window."',
    'window.XerisExplorerViews.relativeAge(b.poh_timestamp)', 'XerisHomeWhen(b.poh_timestamp)', 'views.formatDateTime(value)',
    'window.XerisExplorerViews.dashboardLoader(window.XerisExplorerAPI,',
  ]) assert.ok(homeSource.includes(expected), 'Missing home patch: ' + expected);
  const components = [...homeSource.matchAll(/function XerisHome([A-Za-z]+)\(/g)].map(match => match[1]);
  assert.deepEqual(components, ['Arrow', 'Money', 'CompactXrs', 'Count', 'Width', 'Stat', 'When', 'Welcome', 'Picker', 'Market', 'Figures', 'Producer', 'Next']);
  // The confusing pieces are gone: the ten-block sum, the orphan card and the duplicate panel.
  for (const removed of ['TXS (10 Blocks)', 'Live Chain', 'POH SLOT', 'OBSERVED', 'Recorded TXS', 'Current Slot', 'XRS Market Cap', '"Recent Activity"', 'a.jsx(er,', 'animate-in fade-in', 'overflow-x-auto'])
    assert.ok(!homeSource.includes(removed), 'Still on the home page: ' + removed);
  // So are the notes, cues and captions: the page shows figures and says each thing once.
  for (const removed of ['≈', 'prefix', 'Estimate', 'estimate', 'pool price', 'Refreshes every', 'Newest first', 'Three places', 'Last updated', 'retries automatically',
    'last figures received', 'no value', 'for practice', 'home-kicker', 'home-cue', 'home-note', 'home-updated', 'home-approx', 'is-delayed', 'XRS market', 'XerisKit.NameTag', 'XerisKit.Term'])
    assert.ok(!homeSource.includes(removed), 'Still on the home page: ' + removed);
  // Help marks: one call site, asked for by five figures. The owner asked for the explanation bubbles: besides the
  // three market terms, the price box and the lifetime count say what they measure (this changes the old three).
  assert.equal(homeSource.split('XerisKit.Hint').length - 1, 1);
  assert.deepEqual([...homeSource.matchAll(/hint:"([a-z-]+)"/g)].map(match => match[1]), ['xrs-price', 'market-cap', 'circulating-supply', 'total-staked', 'lifetime-transactions']);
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

test('the build reads the Xeris sites whatever their order, quotes or wording, and names a broken entry', t => {
  const script = 'import sys, json, ui_home\ntry:\n    print(json.dumps(ui_home._site_links(sys.stdin.read())))\nexcept RuntimeError as error:\n    print("refused:", error)\n';
  const run = source => spawnSync('python3', ['-B', '-c', script], {cwd: fileURLToPath(new URL('..', import.meta.url)), input: source, encoding: 'utf8'});
  const current = run(readFileSync(new URL('../src/site-links.mjs', import.meta.url), 'utf8'));
  if (current.error) { t.skip('python3 is not available'); return; }
  assert.deepEqual(JSON.parse(current.stdout), SITE_LINKS.map(link => [link.label, link.description, link.href]));
  const reworded = run(`export const SITE_LINKS = Object.freeze([
  Object.freeze({href: "https://dex.xerisweb.com", id: 'dex', description: 'Swap the network\\'s tokens', label: "DEX"}),
  {id: 'docs', label: 'Docs', description: "It's all written down", href: 'https://docs.xerisweb.org'},
]);`);
  assert.deepEqual(JSON.parse(reworded.stdout), [['DEX', "Swap the network's tokens", 'https://dex.xerisweb.com'], ['Docs', "It's all written down", 'https://docs.xerisweb.org']]);
  assert.match(run("export const SITE_LINKS = Object.freeze([{id: 'dex', label: 'DEX', href: 'https://dex.xerisweb.com'}]);").stdout, /^refused: home links: each site/);
  assert.match(run('export const OTHER = 1;').stdout, /^refused: home links: no SITE_LINKS list/);
});

test('Mainnet home shows the coin and the chain as plain figures, priced through the kit', async () => {
  const kit = stubKit(), ui = harness({kit: kit.create, api: {blocks: async () => blockRows(10, {proposer}), stats: async () => liveStats}});
  try {
    ui.render(); const tree = await ui.settled(), page = text(tree);
    assert.equal(tree.type, 'main'); assert.match(tree.props.className, /(^| )home( |$)/);
    assert.equal(text(one(nodes(tree, node => node.type === 'h1'), 'page heading')), 'Network figures');
    assert.equal(byClass(tree, 'home-lede').length, 0, 'No second explanation of the search field');
    assert.equal(one(byClass(tree, 'home-watchlist'), 'watchlist shortcut').props.to, '/watchlist');
    assert.equal(nodes(tree, node => node.type === 'input' || node.type === 'form').length, 0, 'The header owns the only search box');

    // One labelled panel with four market figures and four network figures.
    const figures = figuresOf(tree);
    assert.equal(figures.props['aria-label'], 'Network figures');
    assert.match(one(byClass(figures, 'home-stats'), 'figures grid').props.className, /(^| )is-mainnet( |$)/);
    assert.deepEqual(labelsOf(figures), ['XRS price', 'Market cap', 'Circulating supply', 'Total staked', 'Latest block', 'Lifetime transactions', 'Wallets', 'Validators']);
    assert.deepEqual(nodes(tree, node => /^h[2-6]$/.test(node.type)).map(text), ['Latest blocks', 'Latest transactions', 'New to Xeris?']);

    assert.ok(kit.calls.useMoney > 0 && kit.calls.unitPrice > 0, 'The price comes from the money store');
    // The node's own market cap, in xUSDC raw units, converted by the store (compact) and not recomputed here.
    const [micros, options] = kit.calls.fromUsdMicros.at(-1);
    assert.equal(micros, '2873430514793'); assert.equal(options.compact, true);
    assert.equal(statValue(figures, 'XRS price'), '€0.01310');
    assert.equal(statValue(figures, 'Market cap'), '€2.64M');
    assert.equal(statValue(figures, 'Circulating supply'), '201.87M XRS');
    assert.equal(byClass(statCell(figures, 'Circulating supply'), 'home-stat-value')[0].props.title, '201,870,584.986301008 XRS');
    assert.doesNotMatch(text(figures), /\$/, 'No built-in dollar figure when the kit prices the page');
    // A value in money is the figure and nothing else; where its price comes from is in its title only.
    const money = ['XRS price', 'Market cap'].map(label => one(byClass(statCell(figures, label), 'fiat'), label + ' value'));
    assert.deepEqual(money.map(text), ['€0.01310', '€2.64M']);
    for (const value of money) { assert.equal(value.props.title, 'From the XRS / xUSDC pool price.'); assert.equal(value.props.translate, 'no'); assert.equal(value.props['data-currency'], 'EUR'); assert.equal(value.props['data-stale'], undefined); }

    assert.equal(statValue(figures, 'Latest block'), '187,447');
    assert.match(text(byClass(statCell(figures, 'Latest block'), 'home-stat-sub')[0]), /^\d+ secs ago$/);
    assert.equal(statValue(figures, 'Lifetime transactions'), '113');
    assert.equal(statValue(figures, 'Wallets'), '30');
    assert.equal(statValue(figures, 'Validators'), '3');
    assert.equal(statValue(figures, 'Total staked'), '3,000 XRS');
    assert.equal(text(byClass(statCell(figures, 'Total staked'), 'home-stat-sub')[0]), '€39.30');
    // The kit is asked for the value alone: the view hands it no prefix to print.
    assert.deepEqual(kit.calls.fiat.at(-1), {raw: '3000000000000', compact: true});
    for (const label of ['XRS price', 'Market cap', 'Circulating supply', 'Latest block', 'Lifetime transactions', 'Wallets', 'Validators'])
      assert.equal(byClass(statCell(figures, label), 'home-stat-sub').length, label === 'Latest block' || label === 'Lifetime transactions' ? 1 : 0, label + ' second line');
    // A count since the first block says so and names the network it is counted on.
    assert.equal(text(byClass(statCell(figures, 'Lifetime transactions'), 'home-stat-sub')[0]), 'On Xeris Mainnet Beta');
    assert.equal(nodes(tree, node => node.props.translate === 'no' && text(node) === 'XRS').length, 2, 'Currency codes are kept out of translation');
    // Each figure carries its drawn width in digits (a comma, point or space counts as half), so the stylesheet can
    // fit a long one to its cell instead of cutting it, and does not shrink one that only looks long.
    const drawn = shown => [...shown].reduce((sum, mark) => sum + (/[\s.,]/.test(mark) ? .5 : 1), 0);
    const figure = label => one(byClass(statCell(figures, label), 'home-figure'), label + ' figure');
    for (const [label, shown, unit] of [['XRS price', '€0.01310', false], ['Market cap', '€2.64M', false], ['Circulating supply', '201.87M', true], ['Total staked', '3,000', true],
      ['Latest block', '187,447', false], ['Lifetime transactions', '113', false], ['Wallets', '30', false], ['Validators', '3', false]]) {
      assert.equal(figure(label).props.style['--home-chars'], drawn(shown), label + ' width');
      assert.equal(/(^| )has-unit( |$)/.test(figure(label).props.className), unit, label + ' unit');
      // The number is one piece and its unit another, so the unit can take the line under it instead of the number shrinking.
      assert.equal(text(one(byClass(figure(label), 'home-figure-number'), label + ' number')), shown);
      assert.equal(byClass(figure(label), 'home-unit').length, unit ? 1 : 0, label + ' unit piece');
    }

    // Five help marks on the whole page, each on the box it explains; the plain counts (Latest block, Wallets,
    // Validators) need none.
    const helped = [['XRS price', 'xrs-price'], ['Market cap', 'market-cap'], ['Circulating supply', 'circulating-supply'], ['Total staked', 'total-staked'], ['Lifetime transactions', 'lifetime-transactions']];
    assert.deepEqual(hintsOf(tree), helped.map(([, hint]) => hint));
    for (const [label, hint] of helped) assert.deepEqual(hintsOf(statCell(figures, label)), [hint]);
    for (const label of ['Latest block', 'Wallets', 'Validators']) assert.deepEqual(hintsOf(statCell(figures, label)), [], label);
    assert.deepEqual([...new Set(kit.calls.hints)].sort(), helped.map(([, hint]) => hint).sort());

    // Latest blocks beside latest transactions, each with its way onward.
    const blocks = one(byClass(tree, 'home-blocks'), 'blocks panel'), activity = one(byClass(tree, 'home-activity'), 'transactions panel');
    assert.equal(text(nodes(blocks, node => node.type === 'h2')[0]), 'Latest blocks'); assert.equal(text(nodes(activity, node => node.type === 'h2')[0]), 'Latest transactions');
    const allBlocks = one(nodes(blocks, node => node.type === 'Link' && node.props.to === '/history/blocks'), 'archive link');
    assert.equal(text(allBlocks).trim(), 'View all'); assert.equal(allBlocks.props['aria-label'], 'View all blocks');
    const allTransactions = one(nodes(activity, node => node.type === 'Link' && node.props.to === '/transactions'), 'transactions link');
    assert.equal(text(allTransactions).trim(), 'View all'); assert.equal(allTransactions.props['aria-label'], 'View all transactions');
    assert.equal(one(byClass(activity, 'recent-stub'), 'maintained activity list').props['data-props'], '{}');
    // A list heading is its title and its link: no caption under either.
    for (const head of byClass(tree, 'home-list-head')) assert.deepEqual(kinds(head), ['h2', 'Link']);
    const rows = nodes(blocks, node => node.type === 'tr' && node.props.className === 'data-table-row');
    assert.ok(rows.length >= 5 && rows.length < 10, 'A short list, not the whole ten-block window');
    assert.deepEqual(nodes(blocks, node => node.type === 'th').map(text), ['Block', 'Produced by', 'Transactions', 'Time']);
    assert.equal(nodes(rows[0], node => node.type === 'Link' && node.props.to === '/block/187447').length, 1);
    const producer = one(nodes(rows[0], node => node.type === 'Link' && node.props.to === '/account/' + proposer), 'producer link');
    assert.equal(text(producer), '86TZ…mkB1'); assert.equal(producer.props.translate, 'no'); assert.equal(producer.props.title, proposer);
    // "Produced by" already says who these are: no tag is repeated on every row, even though the kit has one to give.
    assert.equal(byClass(tree, 'name-tag').length, 0); assert.equal(kit.calls.tags, 0); assert.doesNotMatch(text(blocks), /Validator/);
    for (const row of rows) assert.deepEqual(kinds(byClass(row, 'home-col-wide')[0]), ['Link']);
    // A block's time keeps its date; a count reads as a number in its column and as a phrase on a phone.
    assert.match(text(rows[0].children.at(-1)), /secs ago/); assert.match(text(rows[0].children.at(-1)), /20\d\d/);
    // The date and the time are two pieces that each stay whole, so a narrow cell breaks only between them.
    const when = byClass(rows[0], 'home-when');
    assert.equal(when.length, 2); assert.match(text(when[0]), /20\d\d$/); assert.match(text(when[1]), /^\d{1,2}:\d{2}:\d{2}/);
    for (const piece of when) assert.equal(piece.props.translate, 'no');
    assert.deepEqual(rows.slice(0, 3).map(row => text(byClass(row, 'home-count-phrase')[0])), ['0 transactions', '3 transactions', '1 transaction']);
    assert.deepEqual(rows.slice(0, 3).map(row => text(byClass(row, 'home-col-count')[0])), ['0', '3', '1']);
    assert.doesNotMatch(page, /TXS|Live Chain|POH|10 Blocks/i);

    // Nothing a reader can see says "about", "estimate" or explains the obvious, and nothing announces a status.
    assert.doesNotMatch(page, NOTES);
    assert.ok(!everyString(tree).includes('≈'), 'No "≈" in any text or attribute');
    assert.equal(nodes(tree, node => node.props.role === 'status').length, 0);
    for (const gone of ['home-cue', 'home-kicker', 'home-note', 'home-updated', 'home-approx', 'home-market', 'home-network']) assert.equal(byClass(tree, gone).length, 0, gone);
  } finally { ui.dispose(); }
});

test('without a money store the market cap is the existing dollar figure and no price is invented', async () => {
  const ui = harness({api: {blocks: async () => blockRows(3), stats: async () => liveStats}});
  try {
    ui.render(); const tree = await ui.settled(), figures = figuresOf(tree);
    assert.equal(compactUSD(liveStats.market_cap_quote_raw, 6), '$2.87M');
    assert.equal(statValue(figures, 'Market cap'), '$2.87M');
    assert.equal(statValue(figures, 'XRS price'), '— Not available right now');
    assert.equal(statValue(figures, 'Circulating supply'), '201.87M XRS');
    assert.equal(text(byClass(statCell(figures, 'Total staked'), 'home-stat-sub')[0]), '', 'No value is made up for the stake');
    assert.ok(!everyString(tree).includes('≈')); assert.doesNotMatch(text(tree), NOTES);
    // No producers reported: the table falls back to the block hash, marked as chain data.
    const blocks = one(byClass(tree, 'home-blocks'), 'blocks panel');
    assert.deepEqual(nodes(blocks, node => node.type === 'th').map(text), ['Block', 'Hash', 'Transactions', 'Time']);
    const hash = one(byClass(nodes(blocks, node => node.type === 'tr' && node.props.className === 'data-table-row')[0], 'home-col-hash'), 'hash cell');
    assert.equal(text(hash), '01'.repeat(32)); assert.equal(hash.props.translate, 'no');
    assert.equal(nodes(tree, node => node.type === 'Link' && String(node.props.to).startsWith('/account/')).length, 0);
  } finally { ui.dispose(); }
});

test('a market cap that is not in six-decimal units is never sent through the currency conversion', async () => {
  const kit = stubKit(), ui = harness({kit: kit.create, api: {stats: async () => ({...liveStats, market_cap_quote_raw: '287343051479300', market_cap_quote_decimals: 8, supply_stale: true})}});
  try {
    ui.render(); const tree = await ui.settled(), figures = figuresOf(tree);
    assert.deepEqual(kit.calls.fromUsdMicros, []);
    assert.equal(statValue(figures, 'Market cap'), '$2.87M');
    // A supply feed held past its expiry keeps showing both figures it feeds. Only their hover titles say so:
    // no line is added and no word on the page changes.
    const cap = one(byClass(statCell(figures, 'Market cap'), 'fiat'), 'market cap value');
    assert.equal(text(cap), '$2.87M'); assert.equal(cap.props['data-stale'], 'true'); assert.equal(cap.props.title, DELAYED);
    assert.equal(statValue(figures, 'Circulating supply'), '201.87M XRS');
    assert.equal(byClass(statCell(figures, 'Circulating supply'), 'home-stat-value')[0].props.title, DELAYED);
    assert.equal(byClass(statCell(figures, 'Market cap'), 'home-stat-sub').length, 0); assert.equal(byClass(statCell(figures, 'Circulating supply'), 'home-stat-sub').length, 0);
    assert.doesNotMatch(text(tree), NOTES); assert.ok(!everyString(tree).includes('≈'));
  } finally { ui.dispose(); }
});

test('a figure from an older price keeps showing, with its age in the hover title only', async () => {
  const kit = stubKit({stale: true}), ui = harness({kit: kit.create, api: {stats: async () => liveStats}});
  try {
    ui.render(); const tree = await ui.settled(), figures = figuresOf(tree);
    assert.equal(statValue(figures, 'XRS price'), '€0.01310'); assert.equal(statValue(figures, 'Market cap'), '€2.64M');
    for (const label of ['XRS price', 'Market cap']) {
      const value = one(byClass(statCell(figures, label), 'fiat'), label + ' value');
      assert.equal(value.props['data-stale'], 'true'); assert.equal(value.props.title, 'From the XRS / xUSDC pool price.');
    }
    assert.doesNotMatch(text(tree), NOTES);
    const css = readFileSync(new URL('../src/styles/70-home.css', import.meta.url), 'utf8');
    assert.match(css, /\.home-stats \.fiat\[data-stale="true"\]\{text-decoration:none;cursor:inherit\}/, 'An older figure is not underlined on the home page');
  } finally { ui.dispose(); }
});

test('a price the kit cannot stand behind is unavailable, not zero', async () => {
  const kit = stubKit({price: false}), ui = harness({kit: kit.create, api: {stats: async () => ({...liveStats, market_cap_quote_raw: undefined, circulating_supply: undefined})}});
  try {
    ui.render(); const tree = await ui.settled(), figures = figuresOf(tree);
    for (const label of ['XRS price', 'Market cap', 'Circulating supply']) {
      assert.equal(statValue(figures, label), '— Not available right now');
      assert.doesNotMatch(text(statCell(figures, label)), /[0-9]/, label + ' shows no digit');
    }
    assert.equal(byClass(figures, 'fiat').length, 0); assert.doesNotMatch(text(figures), /[$€]/);
    assert.equal(statValue(figures, 'Total staked'), '3,000 XRS');
    assert.equal(text(byClass(statCell(figures, 'Total staked'), 'home-stat-sub')[0]), '', 'The staked value keeps its line but shows no figure');
  } finally { ui.dispose(); }
});

test('Testnet shows the network figures alone: no prices, no note and no fiat anywhere', async () => {
  const kit = stubKit(), ui = harness({network: 'testnet', kit: kit.create, api: {blocks: async () => blockRows(4, {proposer}),
    stats: async () => ({current_slot: 187447, total_transactions: 9, total_accounts: 4, total_staked: 5000000000, num_validators: 2,
      circulating_supply: '201870584986301008', market_cap_quote_raw: '2873430514793', market_cap_quote_decimals: 6})}});
  try {
    ui.render(); const tree = await ui.settled(), page = text(tree);
    const figures = figuresOf(tree);
    assert.doesNotMatch(one(byClass(figures, 'home-stats'), 'figures grid').props.className, /is-mainnet/);
    assert.deepEqual(labelsOf(figures), ['Latest block', 'Lifetime transactions', 'Wallets', 'Validators', 'Total staked']);
    assert.doesNotMatch(page, /XRS price|Market cap|Circulating supply|prices/);
    // The lifetime count names the network it is counted on, and that is the only mention of it.
    assert.equal(page.match(/Testnet/g).length, 1); assert.match(page, /Lifetime transactions \? 9 On Xeris Testnet/);
    // No chart or chart control on Testnet. All five counts stay visible.
    assert.deepEqual(Array.from(tree.children, node => node.props.className.split(' ').at(-1)), ['home-overview', 'home-feed-tools', 'home-lists', 'home-next']);
    assert.deepEqual(Array.from(one(byClass(tree, 'home-feed-picker'), 'feed picker').children,text), ['Transactions','Blocks']);
    assert.equal(byClass(tree, 'home-expand').length, 0);
    assert.equal(byClass(tree, 'home-note').length, 0); assert.equal(nodes(tree, node => node.type === 'p').length, 1, 'Only the stand-in list is a paragraph');
    assert.deepEqual([kit.calls.useMoney, kit.calls.unitPrice, kit.calls.fromUsdMicros.length, kit.calls.fiat.length], [0, 0, 0, 0], 'Testnet never asks for a price');
    assert.equal(byClass(tree, 'fiat').length, 0); assert.doesNotMatch(everyString(tree), /[≈$€]/); assert.doesNotMatch(page, NOTES);
    assert.equal(statValue(figures, 'Latest block'), '187,447'); assert.equal(statValue(figures, 'Lifetime transactions'), '9');
    assert.equal(statValue(figures, 'Wallets'), '4'); assert.equal(statValue(figures, 'Validators'), '2'); assert.equal(statValue(figures, 'Total staked'), '5 XRS');
    assert.equal(byClass(statCell(figures, 'Total staked'), 'home-stat-sub').length, 0);
    assert.deepEqual(hintsOf(tree), ['lifetime-transactions', 'total-staked']);
    // The full archive is Mainnet only, so Testnet offers no link into it.
    assert.equal(nodes(tree, node => node.type === 'Link' && node.props.to === '/history/blocks').length, 0);
    assert.equal(nodes(tree, node => node.type === 'Link' && node.props.to === '/transactions').length, 2, 'The count and the full list both open transactions');
    assert.deepEqual(kinds(byClass(one(byClass(tree, 'home-blocks'), 'blocks panel'), 'home-list-head')[0]), ['h2']);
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
    // Layout knows which values carry a unit and which have captions even
    // before the supply, stake and last block time have arrived.
    const slots = () => byClass(tree, 'home-stat').map(cell => [
      byClass(cell, 'home-stat-value')[0].props.className.includes('has-unit'),
      byClass(cell, 'home-stat-sub').length
    ]);
    const loadingSlots = slots();
    assert.deepEqual(loadingSlots, [[false,0],[false,0],[true,0],[true,1],[false,1],[false,1],[false,0],[false,0]]);
    assert.equal(nodes(tree, node => node.props.className === 'view-loading' && /Loading recent blocks/.test(text(node))).length, 1);

    failStats(new Error('offline')); failBlocks(new Error('offline')); tree = await ui.settled();
    assert.deepEqual(slots(), loadingSlots);
    for (const value of values()) assert.equal(value, '— Not available right now');
    for (const value of byClass(tree, 'home-stat-value')) assert.equal(text(one(byClass(value, 'home-missing'), 'dash')), '—');
    assert.doesNotMatch(byClass(tree, 'home-stats').map(text).join(' '), /[0-9]/, 'No digit stands in for a missing figure');
    // The blocks list says once that it is waiting; the figures add no sentence of their own.
    assert.match(text(one(byClass(tree, 'home-blocks'), 'blocks panel')), /Recent blocks are updating\./);
    assert.doesNotMatch(text(figuresOf(tree)).replace(/Not available right now/g, ''), /[a-z]{4,} [a-z]{3,} [a-z]{3,}/, 'No sentence inside the figures panel');
    assert.doesNotMatch(text(tree), /No blocks found/); assert.doesNotMatch(text(tree), NOTES);
  } finally { ui.dispose(); }
});

test('the overview reads only what it shows, and reads nothing while its tab is hidden', async () => {
  const calls = {blocks: 0, stats: 0, transactions: 0};
  const ui = harness({network: 'mainnet', api: {blocks: async () => { calls.blocks++; return blockRows(2); },
    stats: async () => { calls.stats++; return {current_slot: 9, total_transactions: 5, total_accounts: 3, total_staked: 0, num_validators: 3}; },
    transactions: async () => { calls.transactions++; return {data: []}; }}});
  try {
    ui.render(); await ui.settled();
    assert.deepEqual(calls, {blocks: 1, stats: 1, transactions: 0}, 'the list of latest transactions reads its own rows; the overview asks for none');
    ui.timer(10000); await ui.settled();
    assert.deepEqual(calls, {blocks: 2, stats: 2, transactions: 0});
    // The reader switches to another tab: the timer keeps ticking but nothing is read.
    ui.show(false); ui.timer(10000); ui.timer(10000); await ui.settled();
    assert.deepEqual(calls, {blocks: 2, stats: 2, transactions: 0});
    // Back on the tab: one read at once, so the figures are current without waiting for the next tick.
    ui.show(true); await ui.settled();
    assert.deepEqual(calls, {blocks: 3, stats: 3, transactions: 0});
    assert.equal(ui.page.watchers.size, 1);
  } finally { ui.dispose(); }
  assert.equal(ui.page.watchers.size, 0, 'leaving the page stops watching the tab');
});

test('a real zero is shown as zero, and the last good figures stay through a failed refresh', async () => {
  let fail = false;
  const zero = {current_slot: 0, total_transactions: 0, total_accounts: 0, total_staked: 0, num_validators: 0};
  const ui = harness({network: 'testnet', api: {stats: async () => { if (fail) throw new Error('offline'); return zero; }, blocks: async () => { if (fail) throw new Error('offline'); return blockRows(2); }}});
  try {
    ui.render(); let tree = await ui.settled();
    for (const label of ['Lifetime transactions', 'Wallets', 'Validators']) assert.equal(statValue(tree, label), '0');
    assert.equal(statValue(tree, 'Total staked'), '0 XRS');
    const before = text(tree).replace(/\d+ secs? ago|just now/g, 'age');
    fail = true; ui.timer(30000); tree = await ui.settled();
    assert.equal(statValue(tree, 'Latest block'), '187,447'); assert.equal(statValue(tree, 'Total staked'), '0 XRS');
    for (const label of ['Lifetime transactions', 'Wallets', 'Validators']) assert.equal(statValue(tree, label), '0');
    // The page reads exactly as it did: the figures stay and no line appears to comment on them.
    assert.equal(text(tree).replace(/\d+ secs? ago|just now/g, 'age'), before);
    assert.equal(nodes(one(byClass(tree, 'home-blocks'), 'blocks panel'), node => node.type === 'tr' && node.props.className === 'data-table-row').length, 2);
  } finally { ui.dispose(); }
});

test('the only links off the site are the three Xeris destinations, opened safely', async () => {
  for (const network of ['mainnet', 'testnet']) {
    const ui = harness({network, kit: stubKit().create, api: {blocks: async () => blockRows(6, {proposer}), stats: async () => liveStats}});
    try {
      ui.render(); const tree = await ui.settled();
      const next = one(byClass(tree, 'home-next'), 'row of Xeris sites');
      // A heading and the three links: no caption between them.
      assert.deepEqual(kinds(next), ['h2', 'ul']);
      assert.equal(text(next.children[0]), 'New to Xeris?'); assert.equal(next.props['aria-labelledby'], next.children[0].props.id);
      const anchors = nodes(tree, node => node.type === 'a');
      assert.deepEqual(anchors.map(node => node.props.href), LINKS);
      for (const anchor of anchors) {
        assert.equal(anchor.props.target, '_blank'); assert.equal(anchor.props.rel, 'noopener noreferrer');
        assert.match(text(anchor), /Opens in a new tab/);
      }
      assert.deepEqual(anchors.map(node => text(byClass(node, 'home-next-name')[0])), ['DEX', 'Launchpad', 'Xeris']);
      // Each site is described in the same words as in the footer: both read them from src/site-links.mjs.
      assert.deepEqual(anchors.map(node => text(byClass(node, 'home-next-text')[0])), SITE_LINKS.map(link => link.description));
      assert.deepEqual(SITE_LINKS.map(link => link.description), ['Swap tokens on Xeris', 'Discover and launch new tokens', 'About the Xeris network']);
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
  // The page's own variables carry a figure's drawn width for the fitting rule, and the space between the figure
  // boxes (less on a phone): never a colour.
  for (const local of ['--home-chars', '--home-gap']) assert.ok(used.delete(local), local + ' is expected');
  assert.deepEqual([...css.matchAll(/(--home-[a-z-]+):([^;}]+)/g)].map(match => match[1] + ':' + match[2]), ['--home-gap:16px', '--home-gap:12px']);
  for (const name of used) {
    assert.match(name, /^--x-/, name + ' is not a design token');
    // The shape tokens belong to the site's shape rule and always carry a fallback here.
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

test('home styles draw no dot, pill, badge or shouting label, and stay readable at every age', () => {
  const css = readFileSync(new URL('../src/styles/70-home.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // Every corner is one of the site's shape tokens: a rounded box for a figure, a list or a site link,
  // small corners for what sits inside one. A box with no frame of its own has square (0) corners.
  const corners = [...css.matchAll(/border(?:-[a-z]+){0,2}-radius:([^;}]+)/g)].map(match => match[1]);
  assert.ok(corners.length >= 5);
  for (const corner of corners) assert.match(corner, /^(?:0|var\(--x-radius(?:-small)?,[46]px\)|var\(--x-radius-card,10px\))$/, 'Unexpected corner: ' + corner);
  // Keep the shared stat boxes on Network and Validators. On the dashboard they share one surface.
  assert.ok(corners.filter(corner => corner === 'var(--x-radius-card,10px)').length >= 3);
  assert.match(css, /\.home-stat\{[^}]*border:1px solid var\(--x-border-soft\);border-radius:var\(--x-radius-card,10px\)/);
  assert.match(css, /\.home-overview \.home-stat\{[^}]*background:none;box-shadow:none;border:0;border-radius:0/);
  // No drawn marks (a dot before a label, say), no capitals forced on a label and no wide letter-spacing.
  assert.doesNotMatch(css, /::?(?:before|after)\b|[{;\s]content:/);
  assert.doesNotMatch(css, /text-transform:(?!none)/);
  for (const spacing of css.matchAll(/letter-spacing:(-?[\d.]+)em/g)) assert.ok(Number(spacing[1]) <= 0, 'Letter-spacing is never widened: ' + spacing[0]);
  assert.doesNotMatch(css, /≈|name-tag|home-(?:kicker|cue|note|updated|approx)|is-delayed/);
  // Type: nothing under 13px, and line heights with room.
  const sizes = [...css.matchAll(/font:[^;}]*?\b(\d+(?:\.\d+)?)px\//g), ...css.matchAll(/font-size:(\d+(?:\.\d+)?)px/g)].map(match => Number(match[1]));
  assert.ok(sizes.length > 15); assert.ok(Math.min(...sizes) >= 13, 'Smallest text is ' + Math.min(...sizes) + 'px');
  // The one size that is not a fixed pixel value is a long figure fitted to its cell: never over the full size, never under 15px.
  // Its unit is not part of the sum: a unit that does not fit beside the number takes the line under it.
  const fitted = '@supports(width:1cqw){.home-figure{font-size:min(1em,max(15px,calc(100cqw/(var(--home-chars,1)*.62))))}}';
  assert.equal(css.split(fitted).length, 2, 'Expected the fitted figure rule exactly once');
  assert.doesNotMatch(css.replace(fitted, ''), /font(?:-size)?:[^;}]*\d(?:em|rem|%|cqw)[,)/;}]/, 'Every other size is a fixed pixel value');
  assert.match(css, /#root \.home-welcome h1,[^{]+\{[^}]*font:700 18px\/1\.35/, 'The ledger and activity headings share a baseline');
  assert.match(css, /\.home-stat-value\{[^}]*container-type:inline-size[^}]*white-space:nowrap;text-overflow:ellipsis\}/);
  const figure = /\.home-stat-value\{[^}]*font:700 (\d+)px\/(\d+)px/.exec(css), label = /\.home-stat-label\{[^}]*font:500 (\d+)px\/([\d.]+)/.exec(css);
  assert.ok(Number(figure[1]) >= 24 && Number(figure[2]) >= Number(figure[1]) * 1.3); assert.ok(Number(label[1]) >= 13 && Number(label[2]) >= 1.4);
  assert.match(css, /\.home-stat-value\{[^}]*font-variant-numeric:tabular-nums/);
  assert.match(css, /\.home-figure\{display:inline-flex;flex-wrap:wrap;/);
  // A label breaks between words, never inside one, except a single word longer than the box (hyphenated, German).
  assert.match(css, /\.home-stat-label\{[^}]*overflow-wrap:break-word/); assert.doesNotMatch(css, /\.home-stat-label\{[^}]*anywhere/);
  assert.match(css, /\.home-stat-label\{hyphens:auto;hyphenate-limit-chars:14 6 6\}/);
  // Japanese, Chinese and Korean break between phrases, never with keep-all (which would stop all breaking).
  // The one place it is used is a Japanese figure label, whose translation marks its own break (a zero-width
  // space), so a katakana word is never cut in two; a label with no mark still breaks rather than overflow.
  const japaneseLabel = ':lang(ja) .home-stat-label{word-break:keep-all;text-wrap:wrap}';
  assert.ok(css.includes(japaneseLabel)); assert.match(css, /word-break:auto-phrase/); assert.doesNotMatch(css.replace(japaneseLabel, ''), /keep-all/);
  assert.equal(JSON.parse(readFileSync(new URL('../locales/ja.json', import.meta.url), 'utf8')).strings['Lifetime transactions'], '累計\u200bトランザクション');
  // A label's "?" keeps its reserved room on the label's last line in every language, so it is never left alone on a line.
  assert.match(css, /\.home-stat-label\.has-hint\{padding-inline-end:24px\}/); assert.match(css, /\.home-stat-label \.glossary-hint\{margin-inline-end:-24px\}/);
  assert.doesNotMatch(css, /home-stat-label(?:\.has-hint)?(?: \.glossary-hint)?\{(?:padding|margin)-inline-end:0\}/);
  // The line under a figure wraps instead of being cut with an ellipsis.
  assert.match(css, /\.home-stat-sub\{[^}]*white-space:normal/);
  // The shared transactions list is drawn like the blocks beside it: ruled rows, no box around each row.
  assert.match(css, /\.home-activity \.recent-activity li\{[^}]*border:0;border-bottom:1px solid var\(--x-border-soft\);border-radius:0;background:none/);
  // The shared transactions list is set at this page's sizes where it stands on the home page.
  assert.match(css, /\.home-activity \.recent-signature\{[^}]*font-size:14px;line-height:20px\}/);
  assert.match(css, /\.home-activity \.recent-value strong\{font-size:15px;line-height:20px;/);
  assert.match(css, /\.home-activity \.recent-value span\{font-size:13px;line-height:18px\}/);
  assert.match(css, /\.home-activity \.recent-meta\{font:400 13px\/18px/);
  // Native XRS and TokenAmount put the selected-currency figure first. Token units
  // and the pair of participants can wrap without being clipped.
  assert.match(css, /\.home-activity \.recent-value \.token-amount\{display:flex;flex-direction:column/);
  assert.match(css, /\.home-activity \.recent-value :is\(strong,span,time\)\{white-space:normal;overflow-wrap:anywhere;max-width:100%/);
  assert.match(css, /\.home-activity \.recent-value \.fiat\{order:-1;/);
  assert.match(css, /\.home-activity\{container:transactions \/ inline-size/);
  const compact=css.slice(css.indexOf('@container transactions (max-width:548px)'),css.indexOf('@container transactions (max-width:340px)'));
  assert.match(compact, /\.recent-summary,\.home-activity \.recent-id\{display:contents/);
  assert.match(compact, /\.recent-route\{grid-area:3 \/ 1 \/ auto \/ -1/);
  assert.match(compact, /\.recent-value\{grid-area:1 \/ 2/);
  assert.match(compact, /\.recent-signature\{[^}]*min-height:44px/);
  assert.match(compact, /\.recent-party,[^{]+\{[^}]*min-height:44px/);
  // Targets a finger can hit.
  for (const target of [/\.home-more\{[^}]*min-height:44px/, /#root \.home-table td a\{[^}]*min-height:44px/, /\.home-next-links a\{[^}]*min-height:(?:4[4-9]|[5-9]\d)px/])
    assert.match(css, target);
});

test('phone controls reveal the same figures and streams without restarting the loaders', async () => {
  const reads={blocks:0,stats:0};
  const ui=harness({kit:stubKit().create,api:{
    blocks:async()=>{reads.blocks++;return blockRows(6);},
    stats:async()=>{reads.stats++;return liveStats;}
  }});
  try {
    ui.render();let tree=await ui.settled();
    const picker=()=>one(byClass(tree,'home-feed-picker'),'feed picker');
    const expand=()=>one(byClass(tree,'home-expand'),'more figures control');
    const selected=()=>Array.from(picker().children.filter(button=>button.props['aria-pressed']),text);
    assert.equal(picker().props.role,'group');
    assert.deepEqual(Array.from(picker().children,text),['Transactions','Blocks','Charts']);
    assert.deepEqual(selected(),['Transactions']);
    assert.equal(expand().props['aria-expanded'],false);
    for (const node of [...picker().children,expand()]) {
      assert.equal(node.type,'button');
      assert.equal(node.props.type,'button');
      assert.equal(nodes(tree,n=>n.props.id===node.props['aria-controls']).length,1);
    }
    for (const id of ['blocks','volume','activity']) {
      const button=one(picker().children.filter(node=>node.props['aria-controls']==='home-'+id),id);
      button.props.onClick();tree=ui.render();
      assert.equal(tree.props['data-feed'],id);
      assert.deepEqual(selected(),[text(button)]);
      assert.equal(byClass(tree,'volume-stub').length,1);
      assert.equal(byClass(tree,'recent-stub').length,1);
    }
    for (const expanded of [true,false]) {
      expand().props.onClick();tree=ui.render();
      assert.equal(expand().props['aria-expanded'],expanded);
      assert.equal(one(byClass(tree,'home-welcome'),'metric header').props['data-expanded'],expanded);
    }
    assert.deepEqual(reads,{blocks:1,stats:1});
    const jumps=byClass(tree,'home-stat-link');
    assert.deepEqual(jumps.map(node=>[text(node),node.props.to]),[
      ['187,447','/block/187447'],['113','/transactions'],['30','/balances'],['3','/validators']
    ]);
    assert.ok(jumps.every(node=>node.props.translate==='no'));
  } finally {ui.dispose();}
});

test('only deliberate feed selection scrolls, with a return to the search field and support for reduced motion', async()=>{
  const ui=harness(), moves=[];
  let notify,closed=false,reduce=false;
  const input={focus:options=>moves.push(['focus',options.preventScroll])};
  ui.page.querySelector=selector=>selector==='.network-bar'?{offsetHeight:45}:input;
  Object.assign(ui.window,{
    IntersectionObserver:class {
      constructor(callback,options){notify=callback;assert.equal(options.rootMargin,'-45px 0px 0px');}
      observe(element){assert.equal(element,input);}
      disconnect(){closed=true;}
    },
    scrollBy:({top,behavior})=>moves.push([top,behavior]),
    scrollTo:(x,y)=>moves.push([x,y]),
    matchMedia:query=>({matches:reduce&&query==='(prefers-reduced-motion: reduce)'})
  });
  try {
    ui.render();let tree=await ui.settled();
    const shortcut=()=>one(byClass(tree,'home-feed-search'),'return to search');
    const choose=(index,top)=>{
      const tab=one(byClass(tree,'home-feed-picker'),'feed picker').children[index];
      const controls={offsetHeight:46,getBoundingClientRect:()=>({top})};
      tab.props.onClick({currentTarget:{closest:()=>controls}});
      tree=ui.render();
    };
    assert.equal(shortcut().props.hidden,true);
    assert.deepEqual(moves,[]);
    choose(1,390);notify([{isIntersecting:false}]);tree=ui.render();
    assert.equal(shortcut().props.hidden,false);
    choose(2,45);
    ui.timer(10000);ui.show(false);ui.show(true);tree=await ui.settled();
    assert.deepEqual(moves,[[345,'smooth']]);
    reduce=true;choose(0,156);
    shortcut().props.onClick();notify([{isIntersecting:true}]);tree=ui.render();
    assert.equal(shortcut().props.hidden,true);
    assert.deepEqual(moves,[[345,'smooth'],[111,'auto'],[0,0],['focus',true]]);
  } finally {ui.dispose();}
  assert.equal(closed,true);
});

test('missing counts never generate a fake block or wallet link', async()=>{
  const ui=harness();
  try {
    ui.render();const tree=await ui.settled();
    assert.equal(byClass(tree,'home-stat-link').length,0);
    assert.equal(one(byClass(tree,'home-watchlist'),'watchlist').props.to,'/watchlist');
  } finally {ui.dispose();}
});

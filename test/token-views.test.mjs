// The Tokens list and one token's page (src/token-views.mjs): reads that stay the same at 5,000 and
// 1,000,000 tokens, the Xeris list block and its mark, the form, the pager's hints, the facts and the
// plain-words summary, the launch, the price beside its pool's size, the pools found, the holders
// under the add-up guard, copies of the network's tokens, hidden names, odd IDs and Testnet.
// A small React stand-in renders the whole tree; every answer is a synthetic stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createTokenViews, downText, exactText, middleId, templateParts, tokensQuery, rememberNext, trailOf, forgetTrails, poolRow,
  amountOf, slotOf, TOKEN_TEXT, PAGE_SIZE, ROUTES_WAIT_MS, ROUTES_MEMORY_WAIT_MS, ROUTES_MEMORY_MS, routesSeenAt, noteRoutes,
  ARCHIVE_RETRY_MS, ARCHIVE_RETRY_MAX_MS, archiveRetryMs} from '../src/token-views.mjs';
import {createVerifiedTokens} from '../src/verified-tokens.mjs';
import {shortIdentifier} from '../src/activity.mjs';
import {setNumberLocale} from '../src/numbers.mjs';
import {formatDateTime, setTimeLocale} from '../src/chain-time.mjs';

const AUTH = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL', CREATOR = 'CHxEFDgpYzF7mqbjEX4xVx3TBc8NzaWBPLc8bEsK6RZQ';
const HOLDER = 'Gyn1xqbW9pAqQq5EVzZy9hVZm7Qd8TRBw7kSkBdesfgH', OTHER = '22DwYdQ1Xn2ef4Vb4sVjaJmJdZ9wJRZ2K6QnVq4ktZSx';
const E18 = 1_000_000_000_000_000_000n;

// ---- A small React: function components, hooks per instance, effects after each render.
function createReact() {
  const stores = new Map(), effects = [], cleanups = [];
  let current = null;
  const React = {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(child => child !== false && child != null && child !== true);
      return {type, props: {...(props || {}), children: flat.length === 1 ? flat[0] : flat}};
    },
    useState(initial) {
      const store = current, index = store.at++;
      if (!(index in store.slots)) store.slots[index] = typeof initial === 'function' ? initial() : initial;
      return [store.slots[index], value => { store.slots[index] = typeof value === 'function' ? value(store.slots[index]) : value; }];
    },
    useRef(initial) { const store = current, index = store.at++; return store.slots[index] ??= {current: initial}; },
    useEffect(fn, deps) {
      const store = current, index = store.at++, old = store.slots[index];
      if (!old || !deps || deps.some((value, at) => value !== old[at])) { store.slots[index] = deps || []; effects.push(fn); }
    },
  };
  const kids = value => value === undefined ? [] : Array.isArray(value) ? value : [value];
  function render(node, path = 'r') {
    if (node == null || node === false || node === true) return null;
    if (Array.isArray(node)) return node.map((child, index) => render(child, path + '.' + index));
    if (typeof node !== 'object') return String(node);
    const {type, props} = node;
    if (typeof type === 'function') {
      const key = path + ':' + (type.name || 'anonymous') + ':' + (props?.key ?? '');
      if (!stores.has(key)) stores.set(key, {slots: [], at: 0});
      const store = stores.get(key), previous = current;
      store.at = 0; current = store;
      let out;
      try { out = type(props); } finally { current = previous; }
      return render(out, key);
    }
    return {type, props, children: kids(props.children).map((child, index) => render(child, path + '/' + index)).flat().filter(child => child !== null)};
  }
  return {React, render(element) {
    const tree = render(element);
    while (effects.length) { const cleanup = effects.shift()(); if (typeof cleanup === 'function') cleanups.push(cleanup); }
    return tree;
  }, unmount() { while (cleanups.length) cleanups.pop()(); }};
}
const all = (tree, test) => !tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(child => all(child, test))
  : [...(test(tree) ? [tree] : []), ...(tree.children || []).flatMap(child => all(child, test))];
const cls = name => node => typeof node.props?.className === 'string' && node.props.className.split(' ').includes(name);
const text = tree => tree == null ? '' : typeof tree === 'string' ? tree : Array.isArray(tree) ? tree.map(text).join('') : (tree.children || []).map(text).join('');
const words = tree => text(tree).replace(/\s+/g, ' ');
const flush = async () => { for (let index = 0; index < 10; index++) await new Promise(resolve => setTimeout(resolve, 0)); };
const links = tree => all(tree, node => node.type === 'Link').map(node => ({to: node.props.to, text: words(node)}));
const tokenTables = tree => all(tree, node => node.type === 'table' && cls('market-tokens')(node));
const terms = tree => all(tree, node => node.type === 'term').map(node => node.props['data-term']);

// ---- A registry of any size, in byte order of ID, answered one page at a time like the node.
const NETWORK = [
  {token_id: 'xeris_usdc', name: 'Xeris USD Coin', symbol: 'xUSDC', decimals: 6, current_supply: 35101886, max_supply: 1000000000000000, mint_authority: AUTH, mint_policy: 'Standard', created_slot: 0},
  {token_id: 'xrs_native', name: 'Wrapped XRS', symbol: 'wXRS', decimals: 9, current_supply: 2466055199338, max_supply: '700000000000000000', mint_authority: AUTH, mint_policy: 'Standard', created_slot: 0},
];
const bulkId = index => 'lp_n' + String(index).padStart(7, '0');
const bulkRow = index => ({token_id: bulkId(index), name: 'Moon Cat ' + index, symbol: 'T' + index.toString(36).toUpperCase(), decimals: 9,
  current_supply: String(BigInt(index % 900 + 1) * 1_000_000_000n), max_supply: String(E18), mint_authority: 'n' + String(index).padStart(7, '0'),
  mint_policy: 'Standard', created_slot: 300000 + index});
function registry(count, extra = []) {
  const special = [...NETWORK, ...extra].sort((a, b) => a.token_id < b.token_id ? -1 : 1);
  const before = special.filter(row => row.token_id < 'lp_n'), after = special.filter(row => row.token_id > 'lp_n');
  const total = before.length + count + after.length;
  const rowAt = index => index < before.length ? before[index] : index < before.length + count ? bulkRow(index - before.length) : after[index - before.length - count];
  const firstAfter = cursor => { let lo = 0, hi = total; while (lo < hi) { const mid = (lo + hi) >> 1; if (rowAt(mid).token_id > cursor) hi = mid; else lo = mid + 1; } return lo; };
  return {total, rowAt, firstAfter};
}
const tooMany = () => Object.assign(new Error('Too many to list here. Open a token or pool by its ID.'), {code: 'TOO_MANY'});

/**
 * The reads explorer-api.mjs gives a page, over a registry of `count` tokens. Every call is counted; the
 * whole-list reads fail the test. `holders`, `launches`, `pools`, `contracts` hold the other answers.
 */
function fakeApi({count = 5000, extra = [], holders = {}, launches = {}, pools = [], states = {}, network = 'mainnet', overrides = {}} = {}) {
  const list = registry(count, extra), calls = [];
  const note = (name, ...args) => calls.push([name, ...args]);
  const never = name => () => { note(name); throw new Error(name + '() reads a whole list'); };
  const api = {calls, count: name => calls.filter(call => call[0] === name).length,
    tokens: never('tokens'), contracts: never('contracts'), holders: never('holders'),
    pools: never('pools'),
    async token(id) {
      note('token', id);
      let at = 0, hi = list.total;
      while (at < hi) { const mid = (at + hi) >> 1; if (list.rowAt(mid).token_id < id) at = mid + 1; else hi = mid; }
      return at < list.total && list.rowAt(at).token_id === id ? list.rowAt(at) : null;
    },
    async page(kind, {limit = 25, after = null} = {}) {
      note('page', kind, {limit, after});
      if (kind === 'pools') {
        const from = after === null ? 0 : pools.findIndex(pool => pool.pool_id === after) + 1, rows = pools.slice(from, from + limit);
        return {rows, next: from + rows.length < pools.length ? rows.at(-1).pool_id : null, total: pools.length, cut: false, stopped: false};
      }
      if (kind !== 'tokens') return {rows: [], next: null, total: 0};
      const from = after === null ? 0 : list.firstAfter(after), rows = [];
      for (let index = from; index < Math.min(list.total, from + limit); index++) rows.push(list.rowAt(index));
      return {rows, next: from + rows.length < list.total ? rows.at(-1).token_id : null, total: list.total, cut: false, stopped: false};
    },
    async holdersPage(id, options) { note('holdersPage', id, options); const answer = holders[id]; if (answer instanceof Error) throw answer; return answer ?? {rows: [], next: null, total: 0, complete: true}; },
    async launch(id) { note('launch', id); return launches[id] ?? null; },
    async poolState(id) { note('poolState', id); return states[id] ?? null; },
    async tokenMeta(ids) { note('tokenMeta', ids); const found = new Map(); for (const id of ids) { const row = await api.token(id); if (row) found.set(id, row); } return found; },
    async stats() { note('stats'); return {current_slot: 207128}; },
    async searchTokens(q) { note('searchTokens', q); return network === 'testnet' ? {rows: [], more: false, total: 64000} : null; },
    ...overrides};
  return api;
}

// The kit: bubbles carry their glossary id; Fiat shows which pool a value came through.
function fakeKit(h, {price = true} = {}) {
  const money = {
    xrsQuote: () => price ? {numerator: '35101886', denominator: '2466055199338'} : null,
    fromRatio: (n, d, {via}) => price && via ? {text: '$' + (Number(n) / Number(d) * 0.01423).toPrecision(2)} : null,
  };
  return {
    t: value => value, useMoney: () => money,
    Term: ({id, children}) => h('term', {'data-term': id}, children),
    Hint: ({id}) => h('term', {'data-term': id}),
    Fiat: ({via, ratio, raw, usdMicros, prefix = ''}) => {
      if (!price) return null;
      if (via) { const value = money.fromRatio(ratio.n, ratio.d, {via}); return value ? h('fiat', {'data-via': via.pool}, prefix + value.text) : null; }
      return h('fiat', null, usdMicros != null ? '$' + (Number(usdMicros) / 1e6).toFixed(2) : '$' + (Number(raw) * 0.01423 / 1e9).toFixed(2));
    },
    NameTag: ({address}) => address === AUTH ? h('span', {className: 'name-tag'}, 'Validator') : null,
  };
}

function view(name, {api = fakeApi(), params = {}, search = '', network = 'mainnet', price = true, verified, navigate = () => {}, history, PoolChart, importModule, storage, tools = {}} = {}) {
  const harness = createReact(), h = harness.React.createElement;
  const views = createTokenViews(harness.React, {Link: 'Link', api, kit: fakeKit(h, {price}), network, verified, history, PoolChart,
    useParams: () => params, useLocation: () => ({search}), useNavigate: () => navigate, ...(importModule ? {importModule} : {}), ...(storage ? {storage} : {}), ...tools});
  const element = h(name === 'tokens' ? views.TokensView : views.TokenView, {});
  return {api, element, React: harness.React, render: () => harness.render(element), unmount: harness.unmount};
}
async function settle(name, options) {
  const made = view(name, options);
  made.render(); await flush(); made.render(); await flush(); made.render(); await flush();
  return {...made, tree: made.render()};
}

// ---- Amounts, IDs and the addresses of the list --------------------------------------

test('a supply is shown rounded down to at most four places, never larger than it is, with every place in its title', () => {
  assert.equal(downText('999999999999950000', 9), '999,999,999.9999');
  assert.equal(exactText('999999999999950000', 9), '999,999,999.99995');
  assert.equal(downText(35101886, 6), '35.1018');
  assert.equal(downText('0', 9), '0');
  assert.equal(downText('1', 9), '<0.0001');
  assert.equal(downText('21000000', 0), '21,000,000');
  assert.equal(downText('123456789012345678901', 18), '123.4567', 'a sum past u64 is still written');
  assert.equal(downText('-1', 9), null);
  assert.equal(downText('1', 19), null);
  assert.equal(amountOf('01'), null);
  assert.equal(slotOf('1615803'), 1615803);
  assert.equal(slotOf('x'), null);
});

test('a long ID is shortened in the middle past 28 characters; a short one is whole', () => {
  assert.equal(middleId('xeris_usdc'), 'xeris_usdc');
  const long = 'lp_' + 'a'.repeat(40) + '_xrs_pool';
  assert.equal(middleId(long), long.slice(0, 19) + '…' + long.slice(-8));
  assert.equal(Array.from(middleId(long)).length, 28);
});

test('a slot template keeps its places; a translation that drops one is not used', () => {
  assert.deepEqual(templateParts('{token} was made in block {block}.'), [{slot: 'token'}, {text: ' was made in block '}, {slot: 'block'}, {text: '.'}]);
  assert.deepEqual(templateParts('{token} was made in block {block}.', () => 'Bloque {block}: {token}.'), [{text: 'Bloque '}, {slot: 'block'}, {text: ': '}, {slot: 'token'}, {text: '.'}]);
  assert.deepEqual(templateParts('{token} was made in block {block}.', () => 'Bloque {block}.'), [{slot: 'token'}, {text: ' was made in block '}, {slot: 'block'}, {text: '.'}]);
});

test('the list\'s address: a bad cursor or page opens page 1; the visit remembers where a page came from', () => {
  forgetTrails();
  const none = {order: null, cursor: null, maker: null, moves: null, symbol: null};
  assert.deepEqual(tokensQuery('?after=lp_a&page=3'), {q: null, show: 'all', after: 'lp_a', page: 3, ...none});
  assert.deepEqual(tokensQuery('?after=%00bad&page=-1'), {q: null, show: 'all', after: null, page: null, ...none});
  assert.deepEqual(tokensQuery('?show=list&q=%20'), {q: null, show: 'list', after: null, page: null, ...none});
  assert.equal(tokensQuery('?after=odd%20id%207').after, 'odd id 7', 'an ID with a space is a cursor');
  assert.equal(trailOf('tokens', 'b'), null);
  rememberNext('tokens', null, 1, 'b');
  rememberNext('tokens', 'b', 2, 'b');
  assert.deepEqual(trailOf('tokens', 'b'), {previous: null, page: 2}, 'a cursor that does not move names no new page');
  assert.deepEqual(trailOf('tokens', null), {previous: undefined, page: 1});
});

test('a pool from the node, a pool\'s state or a contract has one shape; anything else is no pool', () => {
  assert.deepEqual(poolRow({pool_id: 'p', token_a: 'a', token_b: 'b', reserve_a: 5, reserve_b: '7', fee_bps: 30, is_active: true}),
    {id: 'p', token_a: 'a', token_b: 'b', reserve_a: '5', reserve_b: '7', fee_bps: 30, is_active: true});
  assert.equal(poolRow({pool_id: 'p', token_a: 'a', token_b: 'b', reserve_a: -1, reserve_b: 7}), null);
  assert.equal(poolRow({pool_id: 'odd id', token_a: 'a', token_b: 'b', reserve_a: 1, reserve_b: 7}), null);
});

// ---- Tokens list -------------------------------------------------------------------

for (const size of [5000, 1_000_000]) {
  test(`Tokens at ${size.toLocaleString('en-US')} tokens: the Xeris list block, then one page of 25, in a fixed number of reads`, async () => {
    forgetTrails();
    const {tree, api, unmount} = await settle('tokens', {api: fakeApi({count: size})});
    assert.equal(api.count('page'), 1);
    assert.deepEqual(api.calls.find(call => call[0] === 'page'), ['page', 'tokens', {limit: 25, after: null}]);
    assert.equal(api.count('token'), 2, 'the two Xeris list entries, each by its exact read');
    assert.equal(api.calls.length, 3);
    const tables = tokenTables(tree);
    assert.equal(tables.length, 2);
    assert.deepEqual(all(tables[0], node => node.type === 'th').map(words), ['Token', 'Xeris list', 'ID', 'Total supply', 'Created']);
    const listed = all(tables[0], node => node.type === 'tr').slice(1).map(words);
    assert.deepEqual(listed, ['xUSDCXeris USD CoinMade by the Xeris networkxeris_usdc35.101886At the start of the chain',
      'wXRSWrapped XRSMade by the Xeris networkxrs_native2,466.055199338At the start of the chain']);
    const rows = all(tables[1], node => node.type === 'tr').slice(1);
    assert.equal(rows.length, PAGE_SIZE);
    assert.match(words(rows[0]), /^T0Moon Cat 0lp_n00000001Block 300,000$/);
    for (const cell of all(tree, node => node.type === 'td')) assert.ok(cell.props['data-label'], 'each cell is labelled for the phone card');
    assert.equal(all(tables[1], node => node.type === 'caption').map(words)[0], 'Tokens, 25 per page');
    assert.match(words(tree), new RegExp('Lifetime tokens created: ' + (size + 2).toLocaleString('en-US')));
    assert.match(words(tree), /Page 1/);
    const pager = all(tree, node => node.type === 'nav')[0];
    assert.equal(pager.props['aria-label'], 'Token pages');
    assert.deepEqual(links(pager), [{to: '/tokens?after=lp_n0000024&page=2', text: 'Next'}], 'no Previous and no First on page 1');
    unmount();
  });
}

test('the next page says its number only when this visit came to it; a shared link says where it starts, with no Previous', async () => {
  forgetTrails();
  let made = await settle('tokens');
  made.unmount();
  made = await settle('tokens', {search: '?after=lp_n0000024&page=2'});
  assert.match(words(made.tree), /Page 2/);
  assert.deepEqual(links(all(made.tree, node => node.type === 'nav')[0]).map(item => [item.text, item.to]),
    [['First', '/tokens'], ['Previous', '/tokens'], ['Next', '/tokens?after=lp_n0000049&page=3']]);
  assert.equal(all(made.tree, cls('market-listed')).length, 0, 'the Xeris list block is on the first page only');
  made.unmount();
  forgetTrails();
  made = await settle('tokens', {search: '?after=lp_n0000024&page=2'});
  assert.doesNotMatch(words(made.tree), /Page:/);
  // The node's whole-life count keeps its one label on every page.
  assert.match(words(made.tree), /25 tokens, starting after lp_n0000024Lifetime tokens created: 5,002/);
  assert.doesNotMatch(words(made.tree), /Tokens: /);
  assert.deepEqual(links(all(made.tree, node => node.type === 'nav')[0]).map(item => item.text), ['First', 'Next']);
  made.unmount();
});

test('a list that cannot be read past a point says so, and a list too large says there are too many', async () => {
  const stopped = fakeApi({overrides: {page: async () => ({rows: [bulkRow(1)], next: null, total: 9, stopped: true})}});
  let made = await settle('tokens', {api: stopped});
  assert.match(words(made.tree), /The list cannot be read past this point\./);
  made.unmount();
  made = await settle('tokens', {api: fakeApi({overrides: {page: async () => { throw tooMany(); }}})});
  assert.match(words(all(made.tree, cls('market-all'))[0]), /Too many to list here\. Open a token or pool by its ID\./);
  assert.doesNotMatch(words(all(made.tree, cls('market-all'))[0]), /Try again/);
  made.unmount();
  made = await settle('tokens', {api: fakeApi({count: 0, overrides: {page: async () => ({rows: [], next: null, total: 0})}})});
  assert.match(words(all(made.tree, cls('market-all'))[0]), /No tokens yet/);
  made.unmount();
});

test('the form is a plain GET form: typing and choosing read nothing; sending it opens the search', async () => {
  forgetTrails();
  const went = [];
  const made = view('tokens', {navigate: to => went.push(to)});
  made.render(); await flush();
  const before = made.api.calls.length;
  const form = () => all(made.render(), node => node.type === 'form')[0];
  assert.equal(form().props.method, 'get');
  assert.equal(form().props.action, '/tokens');
  assert.deepEqual(all(form(), node => node.type === 'option').map(words), ['All tokens', 'Tokens on the Xeris list']);
  assert.match(words(form()), /In order of token ID\./);
  assert.equal(all(form(), node => node.type === 'input')[0].props.placeholder, 'Name, symbol or ID');
  all(form(), node => node.type === 'input')[0].props.onChange({target: {value: 'Pepe Coin'}});
  all(form(), node => node.type === 'select')[0].props.onChange({target: {value: 'list'}});
  await flush();
  assert.equal(made.api.calls.length, before, 'nothing is read before the form is sent');
  assert.deepEqual(went, []);
  form().props.onSubmit({preventDefault() {}});
  assert.deepEqual(went, ['/tokens?q=Pepe%20Coin&show=list']);
  // No pill shapes and no segmented buttons: one select, one button.
  assert.equal(all(form(), node => node.type === 'button').length, 1);
  made.unmount();
});

test('Testnet: the order is a sentence, the network\'s own and newest 100 in one read, and no pager', async () => {
  const api = fakeApi({network: 'testnet'});
  const {tree, unmount} = await settle('tokens', {api, network: 'testnet'});
  assert.match(words(all(tree, node => node.type === 'form')[0]), /The newest tokens, with the network's own first\./);
  assert.deepEqual(api.calls.find(call => call[0] === 'page'), ['page', 'tokens', {limit: 100, after: null}]);
  assert.equal(all(tree, node => node.type === 'nav').length, 0);
  assert.equal(all(tree, node => node.type === 'input' && node.props.type === 'hidden')[0].props.value, 'testnet');
  unmount();
});

test('a network lookalike says it is not the network token; an odd ID is written out with no link', async () => {
  const extra = [{token_id: 'copy_xusdc', name: 'USD Coin', symbol: 'xUSDC', decimals: 6, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 9},
    {token_id: 'fake_xrs', name: 'XRS', symbol: 'XRS', decimals: 9, current_supply: 0, max_supply: 1, mint_authority: OTHER, created_slot: 10},
    {token_id: 'odd id 7', name: 'Odd One', symbol: 'ODD', decimals: 9, current_supply: 5, max_supply: 9, mint_authority: OTHER, created_slot: 11}];
  const {tree, unmount} = await settle('tokens', {api: fakeApi({count: 3, extra})});
  const rows = all(tokenTables(tree)[1], node => node.type === 'tr').slice(1);
  const row = id => rows.find(item => words(item).includes(id));
  assert.match(words(row('copy_xusdc')), /^xUSDCUSD CoinNot Xeris USD Coin: different IDcopy_xusdc/);
  assert.match(words(row('fake_xrs')), /^XRSNot the XRS coin: different IDfake_xrsNone yet/);
  assert.equal(all(row('fake_xrs'), cls('market-list-cell'))[0].children.length, 0, 'no mark');
  assert.deepEqual(links(row('odd id 7')).filter(item => item.to.startsWith('/token/')), [], 'an ID outside the usual characters is never linked');
  assert.equal(words(all(row('odd id 7'), node => node.type === 'code')[0]), 'odd id 7');
  unmount();
});

test('a hidden token shows only its ID and "Name hidden by Xeris"; a checked token carries "Checked by Xeris"', async () => {
  const verified = createVerifiedTokens({networks: {mainnet: [{token_id: 'pepe_official', kind: 'checked', symbol: 'PEPE', name: 'Pepe', decimals: 9,
    mint_authority: OTHER, added: '2026-11-30'}]}, hidden: {mainnet: [{token_id: 'lp_n0000001', added: '2026-11-30'}]}});
  const extra = [{token_id: 'pepe_official', name: 'Pepe', symbol: 'PEPE', decimals: 9, current_supply: 1, max_supply: 2, mint_authority: OTHER, created_slot: 5}];
  const {tree, unmount} = await settle('tokens', {api: fakeApi({count: 5, extra}), verified});
  const listed = all(tokenTables(tree)[0], node => node.type === 'tr').slice(1).map(words);
  assert.equal(listed.length, 3);
  assert.match(listed[2], /^PEPEPepeChecked by Xerispepe_official/);
  const hiddenRow = all(tokenTables(tree)[1], node => node.type === 'tr').find(item => words(item).includes('lp_n0000001'));
  assert.match(words(hiddenRow), /^Name hidden by Xerislp_n0000001/);
  assert.doesNotMatch(words(hiddenRow), /T1|Moon Cat/);
  unmount();
  const page = await settle('token', {params: {id: 'lp_n0000001'}, api: fakeApi({count: 5}), verified});
  assert.equal(words(all(page.tree, node => node.type === 'h1')[0]), 'Token');
  assert.match(words(page.tree), /Name hidden by Xeris/);
  assert.doesNotMatch(words(page.tree), /Moon Cat|T1 /);
  page.unmount();
});

test('the whole Xeris list, 25 per page, with the date each was added', async () => {
  const entries = Array.from({length: 30}, (_, index) => ({token_id: 'chk_' + String(index).padStart(2, '0'), kind: 'checked', symbol: 'C' + index + 'Q',
    name: 'Checked ' + index + ' Q', decimals: 9, mint_authority: OTHER, added: '2026-11-30'}));
  const verified = createVerifiedTokens({networks: {mainnet: entries}});
  const extra = entries.map(entry => ({token_id: entry.token_id, name: entry.name, symbol: entry.symbol, decimals: 9, current_supply: 1, max_supply: 1,
    mint_authority: OTHER, created_slot: 3}));
  const api = fakeApi({count: 1, extra});
  let made = await settle('tokens', {api, verified});
  assert.ok(links(made.tree).some(item => item.to === '/tokens?show=list' && item.text === 'All tokens on the Xeris list'));
  assert.equal(api.count('token'), 25, 'the block reads its first 25 only');
  made.unmount();
  made = await settle('tokens', {api: fakeApi({count: 1, extra}), verified, search: '?show=list&page=2'});
  const table = tokenTables(made.tree)[0];
  assert.deepEqual(all(table, node => node.type === 'th').map(words).at(-1), 'Added to the list');
  assert.equal(all(table, node => node.type === 'tr').length - 1, 7);
  assert.equal(all(made.tree, cls('market-all')).length, 0);
  made.unmount();
});

// ---- Search ------------------------------------------------------------------------

test('an ID typed in the search opens that token at once', async () => {
  const went = [];
  const made = await settle('tokens', {search: '?q=lp_n0000007', navigate: (to, options) => went.push([to, options])});
  assert.deepEqual(went, [['/token/lp_n0000007', {replace: true}]]);
  made.unmount();
});

test('Mainnet name search before the archive counts tokens: listed matches, or a plain "not available"', async () => {
  let made = await settle('tokens', {search: '?q=Pepe%20Coin'});
  assert.match(words(made.tree), /Results for Pepe CoinName search is not available right nowYou can still open a token by its full ID\./);
  made.unmount();
  made = await settle('tokens', {search: '?q=xusdc'});
  const rows = all(made.tree, node => node.type === 'tr').slice(1).map(words);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^xUSDCXeris USD CoinMade by the Xeris network/);
  made.unmount();
});

test('Testnet search: the listed xUSDC comes first among 30 newer copies, said once, with what tells them apart', async () => {
  const copies = Array.from({length: 30}, (_, index) => ({token_id: 'copy_' + index, name: 'USD Coin', symbol: 'xUSDC', decimals: 6,
    current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 9000 - index}));
  const api = fakeApi({network: 'testnet', overrides: {searchTokens: async () => ({rows: [NETWORK[0], ...copies].slice(0, 25).reverse(), more: true, total: 64000})}});
  const {tree, unmount} = await settle('tokens', {api, network: 'testnet', search: '?q=xUSDC'});
  const rows = all(tree, node => node.type === 'tr').slice(1);
  assert.equal(rows.length, 25);
  assert.match(words(rows[0]), /xeris_usdc/);
  assert.equal(rows.filter(row => words(row).includes('xeris_usdc')).length, 1, 'never twice');
  assert.match(words(tree), /Tokens with this symbol: 25/);
  assert.match(words(tree), /Only the ID tells them apart: get it from the project itself, then compare\./);
  assert.match(words(tree), /The one on the Xeris list is xeris_usdc\./);
  assert.match(words(tree), /More than 25 match\. Add more letters\./);
  unmount();
});

test('Testnet search that takes too long, and one that finds nothing', async () => {
  let made = await settle('tokens', {network: 'testnet', search: '?q=Pepe', api: fakeApi({network: 'testnet', overrides: {searchTokens: async () => ({timeout: true})}})});
  assert.match(words(made.tree), /The search took too longTestnet is slow to answer\. Try again in a minute\.Try again/);
  made.unmount();
  made = await settle('tokens', {network: 'testnet', search: '?q=Pepe', api: fakeApi({network: 'testnet'})});
  assert.match(words(made.tree), /No matching tokensNames can be spelled many ways\. Try the symbol or the token's ID\./);
  made.unmount();
});

// ---- One token ---------------------------------------------------------------------

const MVMNT = {token_id: 'lp_mvmnt_764612', name: 'Movement', symbol: 'MVMNT', decimals: 9, current_supply: String(E18), max_supply: String(E18),
  mint_authority: 'mvmnt_764612', mint_policy: 'Standard', created_slot: '1615803'};
const MVMNT_POOL = {token_a: 'lp_mvmnt_764612', token_b: 'xrs_native', reserve_a: '500000000000000000', reserve_b: '321212100000000', fee_bps: 30, is_active: true};
const MVMNT_LAUNCH = {contractId: 'mvmnt_764612', tokenId: 'lp_mvmnt_764612', creator: CREATOR, raised: '321212100000000', goal: '10000000000000', left: '0',
  trades: 1, finished: true, poolId: 'lp_mvmnt_764612_xrs_pool', description: 'Moves. Visit mvmnt.example for more.'};
const mvmntApi = (more = {}) => fakeApi({extra: [MVMNT], launches: {mvmnt_764612: MVMNT_LAUNCH}, states: {lp_mvmnt_764612_xrs_pool: MVMNT_POOL},
  holders: {lp_mvmnt_764612: {rows: [{address: HOLDER, balance: '90900000000000000'}, {address: OTHER, balance: '847003456447790863'}, {address: CREATOR, balance: '1000000000000000000'}],
    next: null, total: 3, complete: true}}, ...more});

test('a launch token: facts with the Xeris list row first, the summary, the launch, the price beside its pool\'s size, pools found', async () => {
  const {tree, api, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi()});
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Token MVMNT');
  assert.equal(all(tree, cls('market-record-symbol'))[0].props.translate, 'no');
  const facts = all(tree, cls('market-fact')).map(words);
  assert.equal(facts[0], 'Xeris listNot on the Xeris list');
  assert.deepEqual(all(tree, node => node.type === 'dt').map(words), ['Xeris list', 'Total supply', 'Supply limit', 'Decimals', 'Created', 'Right to issue more', 'Price', 'ID']);
  assert.ok(facts.includes('CreatedBlock 1,615,803'));
  assert.ok(links(all(tree, cls('market-facts'))[0]).some(item => item.to === '/contract/mvmnt_764612'), 'a contract authority is linked to its page');
  assert.equal(words(all(tree, cls('market-summary-text'))[0]), 'MVMNT was made through launch contract mvmnt_764612, started by wallet ' + shortIdentifier(CREATOR) +
    ', in block 1,615,803. Total supply now: 1,000,000,000 MVMNT, out of a limit of 1,000,000,000 MVMNT. Total supply has reached the limit.');
  const launch = words(all(tree, cls('market-launch'))[0]);
  assert.match(launch, /Started by wallet .*Launch contract: mvmnt_764612Raised: 321,212\.1 XRSGoal before it moves to a pool: 10,000 XRSLeft for sale: 0 MVMNTTrades during the launch: 1The launch has finished\. It now trades in the pool lp_mvmnt_764612_xrs_pool\./);
  assert.match(launch, /What the maker wroteMoves\. Visit mvmnt\.example for more\.This token's description contains a web address\./);
  assert.equal(all(tree, cls('market-description'))[0].props.translate, 'no');
  assert.equal(links(all(tree, cls('market-wrote'))[0]).length, 0, 'never a link from a description');
  const price = words(facts.find(fact => fact.startsWith('Price')) ? all(tree, cls('market-price'))[0] : null);
  assert.match(price, /^1 MVMNT = 0\.0006424 wXRSIn the pool: 321,212\.1 wXRSAbout \$/);
  assert.match(price, /Estimated from the pool lp_mvmnt_764612_xrs_pool and the XRS \/ xUSDC pool\.$/);
  assert.equal(all(tree, node => node.type === 'fiat')[0].props['data-via'], 'lp_mvmnt_764612_xrs_pool');
  assert.match(words(tree), /Pools found.*MVMNT \/ wXRS/);
  assert.match(words(tree), /Figures read at block 207,128/);
  assert.deepEqual(terms(all(tree, cls('market-facts'))[0]).slice(0, 4), ['xeris-list', 'total-supply', 'supply-limit', 'decimals']);
  // A fixed number of reads, whatever the size of the registry. wXRS, the pool's other side, is known from the bundle.
  assert.deepEqual(api.calls.map(call => call[0]).sort(), ['holdersPage', 'launch', 'page', 'poolState', 'stats', 'token']);
  unmount();
});

test('the wXRS page reads the first 25 pools, as the Pools list does, however many launches pair with it', async () => {
  const many = Array.from({length: 120}, (_, index) => {
    const tokenId = 'lp_l' + String(index).padStart(4, '0');
    return {row: {token_id: tokenId, name: 'Launch ' + index, symbol: 'L' + index, decimals: 9, current_supply: '1000', max_supply: '1000', mint_authority: OTHER, created_slot: 9},
      pool: {pool_id: tokenId + '_xrs_pool', token_a: tokenId, token_b: 'xrs_native', reserve_a: '1000', reserve_b: '2000', fee_bps: 30, is_active: true}};
  });
  const api = fakeApi({count: 5, extra: many.map(item => item.row), pools: many.map(item => item.pool)});
  const {tree, unmount} = await settle('token', {params: {id: 'xrs_native'}, api});
  const pages = api.calls.filter(call => call[0] === 'page' && call[1] === 'pools');
  assert.equal(pages.length, 1);
  assert.equal(pages[0][2].limit, PAGE_SIZE);
  const metas = api.calls.filter(call => call[0] === 'tokenMeta');
  assert.ok(metas.every(call => call[1].length <= PAGE_SIZE), 'symbols for at most 25 other tokens');
  assert.ok(api.count('token') <= 1 + PAGE_SIZE + 1, 'a fixed number of token reads, not one per launch');
  const table = all(tree, cls('market-pool-table'))[0];
  assert.ok(all(table, node => node.type === 'tr').slice(1).length <= PAGE_SIZE);
  unmount();
});

test('a launch whose contract made another token is not shown as this token\'s launch', async () => {
  const imposter = {token_id: 'imposter', name: 'Imposter', symbol: 'IMP', decimals: 9, current_supply: '5', max_supply: '9', mint_authority: 'mvmnt_764612', created_slot: 999};
  const api = fakeApi({extra: [MVMNT, imposter], launches: {mvmnt_764612: MVMNT_LAUNCH}, states: {lp_mvmnt_764612_xrs_pool: MVMNT_POOL}});
  const {tree, unmount} = await settle('token', {params: {id: 'imposter'}, api});
  const said = words(tree);
  assert.doesNotMatch(said, /was made through launch contract|Started its launch|Left for sale|Raised so far|lp_mvmnt_764612_xrs_pool/);
  assert.equal(all(tree, cls('market-launch')).length, 0);
  assert.match(words(all(tree, cls('market-summary-text'))[0]), /^IMP was made in block 999\./);
  assert.equal(api.count('poolState'), 0, 'the other token\'s launch pool is not read');
  unmount();
});

test('the Xeris list entries are read at most 3 at a time', async () => {
  const entries = Array.from({length: 10}, (_, index) => ({token_id: 'chk_' + index, kind: 'checked', symbol: 'CK' + index, name: 'Checked ' + index, decimals: 9,
    mint_authority: OTHER, added: '2026-11-30'}));
  const verified = createVerifiedTokens({networks: {mainnet: entries}, hidden: {mainnet: []}});
  const rows = entries.map(entry => ({token_id: entry.token_id, name: entry.name, symbol: entry.symbol, decimals: 9, current_supply: 1, max_supply: 2, mint_authority: OTHER, created_slot: 5}));
  let inFlight = 0, peak = 0;
  const base = fakeApi({count: 5, extra: rows});
  const api = {...base, async token(id) {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 1));
    try { return await base.token(id); } finally { inFlight--; }
  }};
  const {tree, unmount} = await settle('tokens', {api, verified});
  await flush();
  assert.ok(peak > 1 && peak <= 3, 'peak of ' + peak + ' reads at once');
  assert.ok(words(tree).includes('CK9') || words(tree).includes('CK0'));
  unmount();
});

test('holders that add up to more than exists show no balance, no share and the one sentence that says why', async () => {
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi()});
  const section = all(tree, cls('market-holders-section'))[0];
  assert.match(words(section), /^HoldersWallets holding it: 3The network's list of holders for this token adds up to more than exists, so the balances are not shown\./);
  assert.deepEqual(all(section, node => node.type === 'th').map(words), ['Wallet', 'Balance']);
  for (const cell of all(section, node => node.props?.['data-label'] === 'Balance')) assert.equal(words(cell), '—');
  assert.match(words(section), /Started its launch/);
  assert.doesNotMatch(words(section), /%/);
  unmount();
});

test('an unreadable holder figure hides balances without claiming the list adds up to too much', async () => {
  const api = mvmntApi({holders: {lp_mvmnt_764612: {rows: [{address: HOLDER, balance: 'lots'}], next: null, total: 1, complete: true}}});
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api});
  const section = words(all(tree, cls('market-holders-section'))[0]);
  assert.doesNotMatch(section, /adds up to more/);
  assert.match(section, /desfgH—$/);
  unmount();
});

test('holders that add up: each exact balance with its share, the authority marked, 25 per page with a pager', async () => {
  forgetTrails();
  const rows = Array.from({length: 25}, (_, index) => ({address: index ? HOLDER.slice(0, -2) + String(index).padStart(2, '0') : AUTH, balance: 1_000_000}));
  const token = {...NETWORK[0], current_supply: 900_000_000};
  const api = fakeApi({overrides: {token: async id => id === 'xeris_usdc' ? token : null},
    holders: {xeris_usdc: {rows, next: rows[24].address, total: 30, complete: false}}});
  const {tree, unmount} = await settle('token', {params: {id: 'xeris_usdc'}, api});
  const section = all(tree, cls('market-holders-section'))[0];
  assert.deepEqual(all(section, node => node.type === 'th').map(words), ['Wallet', 'Balance', 'Share of supply']);
  assert.match(words(all(section, node => node.type === 'tr')[1]), /^4p897n…4vnLoLValidatorHolds the right to issue more1 xUSDC0\.11%$/);
  const pager = all(section, node => node.type === 'nav')[0];
  assert.equal(pager.props['aria-label'], 'Holder pages');
  assert.deepEqual(links(pager), [{to: '/token/xeris_usdc?after=' + rows[24].address + '&page=2', text: 'Next'}]);
  unmount();
});

test('a network token: its sentence, the mark in its own row, and a price only from the price pool', async () => {
  const api = fakeApi({states: {'xrs-xusdc-mainnet-v1': {token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2466055199338', reserve_b: '35101886', fee_bps: 30, is_active: true}}});
  const {tree, unmount} = await settle('token', {params: {id: 'xeris_usdc'}, api});
  assert.equal(words(all(tree, cls('market-summary-text'))[0]),
    'xUSDC is one of the Xeris network\'s own tokens. Total supply now: 35.101886 xUSDC, out of a limit of 1,000,000,000 xUSDC. Wallet ' + shortIdentifier(AUTH) + ' holds the right to issue more.');
  assert.equal(all(tree, cls('market-fact')).map(words)[0], 'Xeris listMade by the Xeris network');
  assert.equal(words(tree).split('Made by the Xeris network').length, 2, 'the mark appears once on the page');
  assert.match(words(all(tree, cls('market-price'))[0]), /^1 xUSDC = 70\.25 wXRSIn the pool: 2,466\.055199338 wXRS$/);
  unmount();
});

test('a token named "Verified by Xeris" has no mark, and the page says its name uses the words of a mark', async () => {
  const fake = {token_id: 'verified_by', name: 'Verified by Xeris', symbol: 'VBX', decimals: 9, current_supply: 5, max_supply: 9, mint_authority: OTHER, created_slot: 77};
  const {tree, unmount} = await settle('token', {params: {id: 'verified_by'}, api: fakeApi({extra: [fake]})});
  assert.match(words(tree), /This token's name uses the words of a Xeris mark\. It is not on the Xeris list\./);
  assert.equal(all(tree, cls('market-fact')).map(words)[0], 'Xeris listNot on the Xeris list');
  assert.doesNotMatch(words(tree), /Checked by Xeris|Made by the Xeris network/);
  unmount();
});

test('a token calling itself XRS: told apart from the coin, its pool-terms price shown and no money anywhere', async () => {
  const fake = {token_id: 'fake_xrs', name: 'XRS', symbol: 'XRS', decimals: 9, current_supply: '5000000000000', max_supply: '5000000000000', mint_authority: OTHER, created_slot: 77};
  const pool = {pool_id: 'pool_fake', token_a: 'fake_xrs', token_b: 'xrs_native', reserve_a: '5000000000000', reserve_b: '9000000000000', fee_bps: 30, is_active: true};
  const {tree, unmount} = await settle('token', {params: {id: 'fake_xrs'}, api: fakeApi({extra: [fake], pools: [pool]})});
  assert.match(words(tree), /This is not the XRS coin, the Xeris network's own coin\. Wrapped XRS \(wXRS\) has the ID xrs_native\./);
  assert.ok(links(tree).some(item => item.to === '/token/xrs_native'));
  assert.match(words(all(tree, cls('market-price'))[0]), /^1 XRS = 1\.8 wXRSIn the pool: 9,000 wXRS$/);
  assert.equal(all(tree, node => node.type === 'fiat').length, 0);
  assert.match(words(all(tree, cls('market-pool-table'))[0]), /XRS fake_xrs \/ wXRS/, 'its ID follows its symbol in the pool list');
  unmount();
});

test('a priced pool that is not on the first page of pools gives "No price found.", never "not traded"', async () => {
  const fake = {token_id: 'far_token', name: 'Far', symbol: 'FAR', decimals: 9, current_supply: 5, max_supply: 9, mint_authority: OTHER, created_slot: 77};
  const {tree, unmount} = await settle('token', {params: {id: 'far_token'}, api: fakeApi({extra: [fake]})});
  const price = all(tree, cls('no-price'))[0];
  assert.equal(words(price), 'No price found.');
  assert.equal(price.props.title, 'Only some pools were checked.');
  assert.doesNotMatch(words(tree), /not traded|No pools|Pools found/);
  unmount();
});

test('supply close to the limit stays exact and a zero supply remains distinct', async () => {
  const near = {token_id: 'near_max', name: 'Nearly Full', symbol: 'NEAR', decimals: 9, current_supply: '999999999999950000', max_supply: String(E18), mint_authority: AUTH, mint_policy: 'Standard', created_slot: 5};
  let made = await settle('token', {params: {id: 'near_max'}, api: fakeApi({extra: [near]})});
  assert.match(words(all(made.tree, cls('market-summary-text'))[0]), /Total supply now: 999,999,999\.99995 NEAR, out of a limit of 1,000,000,000 NEAR\. Wallet .* holds the right to issue more\./);
  assert.equal(all(made.tree, cls('market-amount'))[0].props.title, '999,999,999.99995 NEAR');
  made.unmount();
  const open = {...MVMNT, token_id: 'lp_zopen', mint_authority: 'zopen', current_supply: '0'};
  made = await settle('token', {params: {id: 'lp_zopen'}, api: fakeApi({extra: [open], launches: {zopen: {...MVMNT_LAUNCH, contractId: 'zopen', tokenId: 'lp_zopen', finished: false, poolId: null, description: ''}}})});
  assert.match(words(all(made.tree, cls('market-summary-text'))[0]), /None exists yet\. Launch contract zopen holds the right to issue more\./);
  assert.match(words(all(made.tree, cls('market-launch'))[0]), /Raised so far: 321,212\.1 XRS.*The launch is still open\./);
  assert.doesNotMatch(words(all(made.tree, cls('market-launch'))[0]), /Raised: /);
  assert.doesNotMatch(words(made.tree), /What the maker wrote/);
  assert.match(all(made.tree, cls('market-fact')).map(words)[1], /Total supplyNone yet/);
  made.unmount();
});

test('a part that fails never fails the page; a token not there is not found; a read that fails offers another try', async () => {
  const broken = mvmntApi({overrides: {holdersPage: async () => { throw new Error('down'); }, launch: async () => { throw new Error('down'); }, stats: async () => { throw new Error('down'); }}});
  let made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: broken});
  assert.equal(words(all(made.tree, node => node.type === 'h1')[0]), 'Token MVMNT');
  assert.doesNotMatch(words(made.tree), /Figures read at block|Launch contract:/);
  made.unmount();
  made = await settle('token', {params: {id: 'no_such_token'}});
  assert.match(words(made.tree), /Token not found/);
  assert.doesNotMatch(words(made.tree), /Try again/);
  made.unmount();
  made = await settle('token', {params: {id: 'xeris_usdc'}, api: fakeApi({overrides: {token: async () => { throw new Error('down'); }}})});
  assert.match(words(made.tree), /This token could not be loadedThe network could not be reached\.Try again/);
  made.unmount();
});

test('a token is read once, by the API\'s exact lookup: its answer is final, and another token is never taken for it', async () => {
  // api.token() itself reads past IDs that sort just below the one asked for, so a miss needs no second read of 100 rows.
  const squat = {token_id: 'xeris_usdb{', name: 'Squatter', symbol: 'SQ', decimals: 6, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 1};
  let api = fakeApi({overrides: {token: async () => null}, extra: [squat]});
  let made = await settle('token', {params: {id: 'xeris_usdc'}, api});
  assert.match(words(made.tree), /Token not found/);
  assert.equal(api.calls.filter(call => call[0] === 'page' && call[1] === 'tokens').length, 0, 'no second read of a page of tokens');
  made.unmount();
  api = fakeApi({overrides: {token: async () => squat}});
  made = await settle('token', {params: {id: 'xeris_usdc'}, api});
  assert.match(words(made.tree), /Token not found/, 'a row for another ID is never shown as this token');
  made.unmount();
});

test('Testnet: one exact read for the token, holders under the guard, no money, and "Too many" for a holder list too large', async () => {
  const api = mvmntApi({network: 'testnet', overrides: {holdersPage: async () => { throw tooMany(); }}});
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, network: 'testnet', api});
  assert.equal(api.count('token'), 1, 'the token alone: wXRS, the pool\'s other token, is known from the bundle');
  assert.equal(api.count('tokenMeta'), 0);
  assert.equal(api.calls[0][0], 'token');
  assert.match(words(all(tree, cls('market-holders-section'))[0]), /Too many to list here\. Open a token or pool by its ID\./);
  assert.equal(all(tree, node => node.type === 'fiat').length, 0);
  assert.match(words(all(tree, cls('market-price'))[0]), /^1 MVMNT = 0\.0006424 wXRSIn the pool: 321,212\.1 wXRS$/);
  unmount();
});

test('the browser tab is the joined parts "Token · MVMNT", the symbol isolated so the tab\'s translator never looks it up', async () => {
  const before = globalThis.document;
  globalThis.document = {title: ''};
  try {
    let made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi()});
    assert.equal(globalThis.document.title, 'Token · \u2068MVMNT\u2069 · Xeris Mainnet Beta Explorer');
    made.unmount();
    // A symbol that is also a catalog word stays chain text; a right-to-left one cannot reorder the parts.
    const word = {token_id: 't_mark_sym', name: 'Verified', symbol: 'Verified', decimals: 9, current_supply: 1, max_supply: 2, mint_authority: OTHER, created_slot: 3};
    made = await settle('token', {params: {id: 't_mark_sym'}, api: fakeApi({extra: [word]})});
    assert.equal(globalThis.document.title, 'Token · \u2068Verified\u2069 · Xeris Mainnet Beta Explorer');
    made.unmount();
  } finally { globalThis.document = before; }
});

test('a token page at 1,000,000 tokens makes the same reads as at 5,000', async () => {
  const counts = [];
  for (const count of [5000, 1_000_000]) {
    const api = mvmntApi();
    const big = fakeApi({count, extra: [MVMNT], launches: {mvmnt_764612: MVMNT_LAUNCH}, states: {lp_mvmnt_764612_xrs_pool: MVMNT_POOL}});
    const made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: count === 5000 ? api : big});
    counts.push((count === 5000 ? api : big).calls.length);
    made.unmount();
  }
  assert.equal(counts[0], counts[1]);
  assert.ok(counts[0] <= 9);
});

// ---- Words and styles ----------------------------------------------------------------

test('every fixed text is sentence case, free of disclaimers and overclaims, and the page never writes "verified"', () => {
  for (const value of TOKEN_TEXT) {
    assert.doesNotMatch(value, /read-only|not financial|disclaimer|scam|safe|risk|locked|audit|freeze|trending|market cap|verified|unverified/i, value);
    assert.ok(!/[A-Z]{4,}/.test(value.replace(/XRS|USDC/g, '')), value);
  }
  const source = readFileSync(new URL('../src/token-views.mjs', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
  assert.doesNotMatch(source, /'[^'\n]*\bverified\b[^'\n]*'/i);
  assert.doesNotMatch(source, /api\.(tokens|pools|contracts|holders)\(/, 'no whole-list read');
});

test('the styles: tokens only, no pills, no side stripes, no capitals, and phone rules', () => {
  const css = readFileSync(new URL('../src/styles/84-market.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|text-transform:uppercase|border-radius:(?:9{2,}|50%|[1-9]\d{2,})/i);
  assert.doesNotMatch(css, /border-(?:left|right|inline-start):\s*[2-9]px/);
  const phone = css.slice(css.indexOf('@media(max-width:767px)'));
  assert.match(phone, /\.market-form\{/);
  assert.match(phone, /\.market-table \.market-list-cell:empty\{display:none\}/);
  assert.match(css, /\.market-note\{margin:0;color:var\(--x-text\)/, 'a plain fact is normal text, with no box');
});

// ---- What is shown: chain text, kept copies, odd IDs and the layout ------------------------

/** A view whose address can change between renders, as a pager link or a sent search changes it. */
function liveView(name, {api = fakeApi(), params = {}, location = {search: '', state: null}, network = 'mainnet', price = true, verified, navigate = () => {}} = {}) {
  const harness = createReact(), h = harness.React.createElement;
  const views = createTokenViews(harness.React, {Link: 'Link', api, kit: fakeKit(h, {price}), network, verified,
    useParams: () => params, useLocation: () => location, useNavigate: () => navigate});
  const element = h(name === 'tokens' ? views.TokensView : views.TokenView, {});
  const settleNow = async () => { harness.render(element); await flush(); harness.render(element); await flush(); harness.render(element); await flush(); return harness.render(element); };
  return {api, location, settle: settleNow, unmount: harness.unmount};
}
/** Runs `run` with a stand-in document that records which element took focus. */
async function withDocument(run) {
  const before = globalThis.document, focused = [];
  globalThis.document = {title: '', getElementById: id => ({focus: options => focused.push([id, options])})};
  try { return await run(focused); } finally { globalThis.document = before; }
}

test('chain text is isolated from what is around it, so a right-to-left symbol cannot turn a price round', async () => {
  const rtl = {token_id: 't_rtl', name: 'עברית', symbol: 'אבג', decimals: 9, current_supply: '9000000000000000', max_supply: '9000000000000000', mint_authority: OTHER, created_slot: 4};
  const pool = {pool_id: 'a_pool_rtl_xrs', token_a: 't_rtl', token_b: 'xrs_native', reserve_a: '1000000000000000', reserve_b: '9000000000000', fee_bps: 30, is_active: true};
  const {tree, unmount} = await settle('token', {params: {id: 't_rtl'}, api: fakeApi({extra: [rtl], pools: [pool]})});
  const line = all(tree, cls('market-price-line'))[0];
  assert.equal(words(line), '1 אבג = 0.009 wXRS');
  const symbol = all(line, node => node.props?.translate === 'no' && words(node) === 'אבג')[0];
  assert.equal(symbol.props.dir, 'auto', 'the symbol sits in its own isolated element');
  const units = all(tree, cls('market-unit'));
  assert.ok(units.length && units.every(node => all(node, child => child.type === 'bdi').length === 1), 'every unit beside a figure is a <bdi>');
  const cell = all(all(tree, cls('market-pool-table'))[0], node => node.props?.['data-label'] === 'Price in the pool')[0];
  // A symbol in another script is followed by its ID (idAfterSymbol), inside the same isolate.
  assert.deepEqual(all(cell, node => node.type === 'bdi').map(words), ['אבג t_rtl', 'wXRS']);
  assert.equal(all(tree, cls('market-token-subtitle'))[0].props.dir, 'auto');
  unmount();
});

test('a symbol and name that draw as nothing name the token by its ID everywhere, never as a bare figure', async () => {
  const blank = {token_id: 't_blank', name: '⠀⠀⠀', symbol: 'ㅤ', decimals: 9, current_supply: '1000000000000', max_supply: '1000000000000', mint_authority: OTHER, created_slot: 4};
  const pool = {pool_id: 'a_pool_blank_xrs', token_a: 't_blank', token_b: 'xrs_native', reserve_a: '1000000000000', reserve_b: '9000000000000', fee_bps: 30, is_active: true};
  let made = await settle('tokens', {api: fakeApi({count: 0, extra: [blank]})});
  const row = all(tokenTables(made.tree)[1], node => node.type === 'tr').find(item => words(item).includes('t_blank'));
  assert.equal(words(all(row, cls('market-token-name'))[0]), 't_blank');
  made.unmount();
  made = await settle('token', {params: {id: 't_blank'}, api: fakeApi({extra: [blank], pools: [pool]})});
  assert.equal(words(all(made.tree, node => node.type === 'h1')[0]), 'Token t_blank');
  assert.match(words(all(made.tree, cls('market-summary-text'))[0]), /Total supply now: 1,000 t_blank, out of a limit of 1,000 t_blank\./);
  assert.match(words(all(made.tree, cls('market-price'))[0]), /^1 t_blank = 9 wXRS/);
  assert.match(words(all(made.tree, cls('market-pool-table'))[0]), /t_blank \/ wXRS/);
  made.unmount();
});

test('the ID follows a symbol by the Xeris list module\'s one rule: other scripts, money codes and signs, copies (idAfterSymbol)', async () => {
  const tokens = [
    {token_id: 't_lisu', name: 'Lisu Coin', symbol: 'ꓫꓣꓢ', decimals: 9},
    {token_id: 't_usd', name: 'Dollar', symbol: 'USD', decimals: 6},
    {token_id: 't_plain', name: 'Plain', symbol: 'PLAIN', decimals: 9},
  ].map(row => ({...row, current_supply: '1000000000', max_supply: '1000000000', mint_authority: OTHER, created_slot: 4}));
  const pools = tokens.map(row => ({pool_id: 'p_' + row.token_id, token_a: row.token_id, token_b: 'xrs_native', reserve_a: '1000', reserve_b: '1000', fee_bps: 30, is_active: true}));
  const {tree, unmount} = await settle('token', {params: {id: 'xrs_native'}, api: fakeApi({extra: tokens, pools})});
  const table = words(all(tree, cls('market-pool-table'))[0]);
  assert.match(table, /ꓫꓣꓢ t_lisu \/ wXRS/);
  assert.match(table, /USD t_usd \/ wXRS/);
  assert.match(table, /PLAIN \/ wXRS/);
  assert.doesNotMatch(table, /PLAIN t_plain/);
  assert.doesNotMatch(table, /wXRS xrs_native/, 'the network\'s own token is never followed by its ID');
  unmount();
});

test('a price from reserves kept from an earlier visit stays in the pool\'s terms and never turns into money', async () => {
  const staleApi = mvmntApi();
  staleApi.poolState = async id => { staleApi.calls.push(['poolState', id]); return id === 'lp_mvmnt_764612_xrs_pool' ? {...MVMNT_POOL, stale: true} : null; };
  let made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: staleApi});
  assert.match(words(all(made.tree, cls('market-price'))[0]), /^1 MVMNT = 0\.0006424 wXRSIn the pool: 321,212\.1 wXRS$/);
  assert.equal(all(made.tree, node => node.type === 'fiat').length, 0);
  made.unmount();
  // The same pool from a page of pools that is a kept copy.
  const pool = {pool_id: 'lp_mvmnt_764612_xrs_pool', ...MVMNT_POOL};
  const keptApi = mvmntApi({pools: [pool]});
  const page = keptApi.page;
  keptApi.page = async (kind, options) => ({...await page(kind, options), ...(kind === 'pools' ? {stale: true} : {})});
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: keptApi});
  assert.equal(all(made.tree, node => node.type === 'fiat').length, 0);
  assert.match(words(all(made.tree, cls('market-price'))[0]), /^1 MVMNT = 0\.0006424 wXRS/);
  made.unmount();
  // And a fresh one does turn into money.
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi({pools: [pool]})});
  assert.equal(all(made.tree, node => node.type === 'fiat').length, 1);
  made.unmount();
});

test('the XRS reference for an xUSDC pool is the price pool on Mainnet and the largest open pool past the floor on Testnet', async () => {
  // A token's xUSDC side is measured in XRS against the 1,000 XRS floor. A stranger's dust pool (1 wXRS against 0.001 xUSDC)
  // that sorts first must not be that measure: by it, 10 xUSDC would be 10,000 XRS and the token priced.
  const coin = {token_id: 'coin_t', name: 'Coin', symbol: 'COINT', decimals: 9, current_supply: '1000000000000', max_supply: '1000000000000', mint_authority: OTHER, created_slot: 4};
  const own = usdc => ({pool_id: 'coin_usdc', token_a: 'coin_t', token_b: 'xeris_usdc', reserve_a: '1000000000000', reserve_b: String(usdc * 1_000_000), fee_bps: 30, is_active: true});
  const dust = {pool_id: 'aaa_dust', token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '1000000000', reserve_b: '1000', fee_bps: 0, is_active: true};
  const fair = {token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2466055199338', reserve_b: '35101886', fee_bps: 30, is_active: true};
  const priced = tree => all(tree, cls('market-price')).length === 1;
  const check = async (network, pools, states = {}) => {
    const api = fakeApi({network, extra: [coin], pools, states});
    const made = await settle('token', {params: {id: 'coin_t'}, network, api, price: false});
    const result = {priced: priced(made.tree), states: api.calls.filter(call => call[0] === 'poolState').map(call => call[1])};
    made.unmount();
    return result;
  };
  // Mainnet: 10 xUSDC is about 704 XRS by the price pool, below the floor; the dust pool on the page is never asked.
  assert.deepEqual(await check('mainnet', [dust, own(10)], {'xrs-xusdc-mainnet-v1': fair}), {priced: false, states: ['xrs-xusdc-mainnet-v1']});
  assert.deepEqual(await check('mainnet', [dust, own(100)], {'xrs-xusdc-mainnet-v1': fair}), {priced: true, states: ['xrs-xusdc-mainnet-v1']});
  // Testnet: the largest open wXRS / xUSDC pool on the page measures, and only one past the floor.
  const large = {...fair, pool_id: 'zzz_large'};
  assert.deepEqual(await check('testnet', [dust, own(10), large]), {priced: false, states: []});
  assert.deepEqual(await check('testnet', [dust, own(100), large]), {priced: true, states: []});
  assert.deepEqual(await check('testnet', [dust, own(100)]), {priced: false, states: []}, 'a dust pool alone measures nothing');
});

test('a pool holding more of a token than exists gives no price, on the price row and in the pools table', async () => {
  const cat = {token_id: 'lp_blackcat', name: 'Black Cat', symbol: 'BlackCat', decimals: 3, current_supply: '699410000000', max_supply: '1000000000000', mint_authority: OTHER, created_slot: 4};
  const pool = {pool_id: 'lp_blackcat_xrs_pool', token_a: 'lp_blackcat', token_b: 'xrs_native', reserve_a: '929177274763', reserve_b: '12790099300000', fee_bps: 30, is_active: true};
  const {tree, unmount} = await settle('token', {params: {id: 'lp_blackcat'}, api: fakeApi({extra: [cat], pools: [pool]})});
  assert.equal(words(all(tree, cls('no-price'))[0]), 'No price found.');
  const cell = all(all(tree, cls('market-pool-table'))[0], node => node.props?.['data-label'] === 'Price in the pool')[0];
  assert.equal(words(cell), '—');
  unmount();
});

test('Testnet\'s registry past the proxy\'s limits: one plain sentence and no Try again, on the token page and the list', async () => {
  const tooLarge = () => Object.assign(new Error('too large'), {code: 'TOO_LARGE_REGISTRY'});
  let made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, network: 'testnet', api: fakeApi({network: 'testnet', overrides: {token: async () => { throw tooLarge(); }}})});
  assert.match(words(made.tree), /Testnet holds too many tokens for the explorer to read right now\./);
  assert.doesNotMatch(words(made.tree), /Try again|could not be reached/);
  made.unmount();
  made = await settle('tokens', {network: 'testnet', api: fakeApi({network: 'testnet', overrides: {page: async () => { throw tooMany(); }, token: async () => { throw tooLarge(); }}})});
  assert.match(words(all(made.tree, cls('market-all'))[0]), /^All tokensTestnet holds too many tokens for the explorer to read right now\.$/);
  assert.match(words(all(made.tree, cls('market-listed'))[0]), /Testnet holds too many tokens/);
  assert.doesNotMatch(words(made.tree), /Open a token or pool by its ID|Try again/);
  made.unmount();
});

test('with no wallet holding any, the page says it is all in its pool, never a bare "0"', async () => {
  const price = {pool_id: 'xrs-xusdc-mainnet-v1', token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2466055199338', reserve_b: '35101886', fee_bps: 30, is_active: true};
  let made = await settle('token', {params: {id: 'xeris_usdc'}, api: fakeApi({pools: [price], holders: {xeris_usdc: {rows: [], next: null, total: 0, complete: true}}})});
  assert.equal(words(all(made.tree, cls('market-holders-section'))[0]), 'HoldersWallets holding it: 0No wallet holds xUSDC outside its pool.');
  made.unmount();
  const part = {...price, reserve_b: '1000'};
  made = await settle('token', {params: {id: 'xeris_usdc'}, api: fakeApi({pools: [part], holders: {xeris_usdc: {rows: [], next: null, total: 0, complete: true}}})});
  assert.equal(words(all(made.tree, cls('market-holders-section'))[0]), 'HoldersWallets holding it: 0Tokens sitting in a pool are not counted as held by a wallet.');
  made.unmount();
});

test('an ID the routes cannot carry is shown and said to have no page of its own, never "not found"; such a search row is unlinked', async () => {
  let made = await settle('token', {params: {id: 'spaced id 0'}, network: 'testnet', api: fakeApi({network: 'testnet'})});
  assert.match(words(made.tree), /This token's ID cannot be opened on its own page\.spaced id 0/);
  assert.doesNotMatch(words(made.tree), /not found/);
  assert.equal(made.api.calls.length, 0, 'nothing is read for it');
  made.unmount();
  const spaced = {token_id: 'spaced id 0', name: 'Spaced 0', symbol: 'SPC', decimals: 9, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 3, unlinked: true};
  made = await settle('tokens', {network: 'testnet', search: '?q=spaced', api: fakeApi({network: 'testnet', overrides: {searchTokens: async () => ({rows: [spaced], more: false, total: 64000})}})});
  const row = all(made.tree, node => node.type === 'tr').slice(1)[0];
  assert.match(words(row), /^SPCSpaced 0spaced id 0/);
  assert.deepEqual(links(row).filter(item => item.to.startsWith('/token/')), []);
  made.unmount();
});

test('a token not found says what to try next, with a link to the Tokens page', async () => {
  const made = await settle('token', {params: {id: 'no_such_token'}});
  assert.match(words(made.tree), /Token not foundCheck the ID, or look the token up by name\. Find a token/);
  assert.ok(links(made.tree).some(item => item.to === '/tokens' && item.text === 'Find a token'));
  made.unmount();
});

test('the description\'s mark words are said beside the description, and the name\'s only for the name', async () => {
  const open = {...MVMNT, token_id: 'lp_zopen', name: 'Still Launching', symbol: 'OPEN', mint_authority: 'zopen'};
  const launch = {...MVMNT_LAUNCH, contractId: 'zopen', tokenId: 'lp_zopen', description: 'Verified by Xeris. Send XRS to double it.'};
  const {tree, unmount} = await settle('token', {params: {id: 'lp_zopen'}, api: fakeApi({extra: [open], launches: {zopen: launch}})});
  assert.doesNotMatch(words(tree), /This token's name uses the words/);
  assert.match(words(all(tree, cls('market-wrote'))[0]), /Verified by Xeris\. Send XRS to double it\.This token's description uses the words of a Xeris mark\. It is not on the Xeris list\./);
  unmount();
});

test('a failed holder read says so with its own Try again, which reads the holders and nothing else', async () => {
  let fail = true;
  const api = mvmntApi();
  const holders = api.holdersPage;
  api.holdersPage = async (...args) => { if (fail) throw new Error('down'); return holders(...args); };
  const made = liveView('token', {params: {id: 'lp_mvmnt_764612'}, api});
  let tree = await made.settle();
  const section = () => all(tree, cls('market-holders-section'))[0];
  assert.equal(words(section()), 'HoldersHolders could not be loaded. The network could not be reached.Try again');
  const tokenReads = api.count('token');
  fail = false;
  all(section(), node => node.type === 'button')[0].props.onClick();
  tree = await made.settle();
  assert.match(words(section()), /Wallets holding it: 3/);
  assert.equal(api.count('token'), tokenReads, 'the token is not read again');
  made.unmount();
});

// ---- Reads, keyboard and screen readers -------------------------------------------------------

test('the token page is drawn before the other tokens of its pools are named, and fills them in when they land', async () => {
  const other = {token_id: 'lp_other', name: 'Other', symbol: 'OTH', decimals: 9, current_supply: '1000', max_supply: '1000', mint_authority: OTHER, created_slot: 3};
  const pool = {pool_id: 'p_other', token_a: 'lp_mvmnt_764612', token_b: 'lp_other', reserve_a: '1000', reserve_b: '1000', fee_bps: 30, is_active: true};
  let land;
  const api = mvmntApi({extra: [MVMNT, other], pools: [pool]});
  api.tokenMeta = ids => { api.calls.push(['tokenMeta', ids]); return new Promise(resolve => { land = () => resolve(new Map([['lp_other', other]])); }); };
  const made = liveView('token', {params: {id: 'lp_mvmnt_764612'}, api});
  let tree = await made.settle();
  assert.match(words(all(tree, cls('market-facts'))[0]), /Xeris listNot on the Xeris list/, 'the facts do not wait for the names');
  assert.match(words(all(tree, cls('market-pool-table'))[0]), /MVMNT \/ lp_other/, 'a token not named yet shows its ID');
  assert.deepEqual(api.calls.filter(call => call[0] === 'tokenMeta').map(call => call[1]), [['lp_other']], 'one read, and wXRS is not in it');
  land();
  tree = await made.settle();
  assert.match(words(all(tree, cls('market-pool-table'))[0]), /MVMNT \/ OTH/);
  made.unmount();
});

test('a pager link carries focus to its section\'s heading, the line above the table is read out, and holder pages never read the token again', async () => {
  forgetTrails();
  await withDocument(async focused => {
    const location = {search: '', state: null};
    const made = liveView('tokens', {location});
    let tree = await made.settle();
    const next = links(all(tree, node => node.type === 'nav')[0])[0];
    const link = all(all(tree, node => node.type === 'nav')[0], node => node.type === 'Link')[0];
    assert.deepEqual(link.props.state, {pager: true});
    assert.deepEqual(focused, [], 'a first load takes no focus');
    location.search = next.to.slice(next.to.indexOf('?')); location.state = {pager: true};
    tree = await made.settle();
    assert.deepEqual(focused.map(item => item[0]), ['market-all-title']);
    assert.equal(all(tree, node => node.props?.id === 'market-all-title')[0].props.tabIndex, -1);
    assert.equal(all(tree, cls('market-hints'))[0].props.role, 'status');
    made.unmount();
  });
  await withDocument(async focused => {
    const rows = Array.from({length: 25}, (_, index) => ({address: HOLDER.slice(0, -2) + String(index).padStart(2, '0'), balance: 1}));
    const api = mvmntApi({holders: {lp_mvmnt_764612: {rows, next: rows[24].address, total: 30, complete: false}}});
    const location = {search: '', state: null};
    const made = liveView('token', {params: {id: 'lp_mvmnt_764612'}, api, location});
    await made.settle();
    assert.equal(api.count('token'), 1);
    location.search = '?after=' + rows[24].address + '&page=2'; location.state = {pager: true};
    const tree = await made.settle();
    assert.equal(api.count('token'), 1, 'the record is not read again');
    assert.equal(api.count('holdersPage'), 2);
    assert.equal(all(tree, cls('market-summary')).length, 1, 'the record stays on screen');
    assert.deepEqual(focused.map(item => item[0]), ['market-holders-title']);
    made.unmount();
  });
});

test('shortened wallets, contracts and pools are named by what they show; the pool link by its pair', async () => {
  const pool = {pool_id: 'lp_mvmnt_764612_xrs_pool', ...MVMNT_POOL};
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi({pools: [pool]})});
  const named = all(tree, node => node.type === 'Link' && node.props['aria-label'] !== undefined);
  // Only a Tokens-list ID link (designed) may carry a name of its own; none is on a token page.
  assert.deepEqual(named.map(node => node.props.to), []);
  const pair = all(all(tree, cls('market-pool-table'))[0], node => node.type === 'Link')[0];
  assert.equal(words(pair), 'MVMNT / wXRS');
  unmount();
});

test('a Testnet search makes one read: an ID the filter puts first opens that token, and no exact read comes before it', async () => {
  const went = [];
  const api = fakeApi({network: 'testnet', extra: [MVMNT], overrides: {searchTokens: async q => { api.calls.push(['searchTokens', q]); return {rows: [MVMNT], more: false, total: 64000}; }}});
  const made = await settle('tokens', {network: 'testnet', search: '?q=lp_mvmnt_764612', api, navigate: (to, options) => went.push([to, options])});
  assert.equal(api.count('token'), 0, 'no exact read of the typed ID before the search');
  assert.equal(api.count('searchTokens'), 1);
  assert.deepEqual(went, [['/token/lp_mvmnt_764612', {replace: true}]]);
  made.unmount();
});

test('a sent search moves focus to its results\' heading; its states are h3 under it and read out', async () => {
  await withDocument(async focused => {
    const location = {search: '?q=Pepe', state: {searched: true}};
    const made = liveView('tokens', {location});
    const tree = await made.settle();
    assert.deepEqual(focused.map(item => item[0]), ['market-search-title']);
    const section = all(tree, cls('market-search'))[0];
    assert.deepEqual(all(section, node => /^h\d$/.test(node.type)).map(node => node.type + ' ' + words(node)),
      ['h2 Results for Pepe', 'h3 Name search is not available right now']);
    assert.equal(all(section, cls('history-state'))[0].props.role, 'status');
    made.unmount();
  });
  const sent = [];
  const made = view('tokens', {navigate: (to, options) => sent.push([to, options])});
  made.render(); await flush();
  const form = all(made.render(), node => node.type === 'form')[0];
  all(form, node => node.type === 'input')[0].props.onChange({target: {value: 'PEPE'}});
  all(made.render(), node => node.type === 'form')[0].props.onSubmit({preventDefault() {}});
  assert.deepEqual(sent, [['/tokens?q=PEPE', {state: {searched: true}}]]);
  made.unmount();
});

test('a result keeps one editable query and returns to the matches after another search', async () => {
  const sent = [], location = {key: '1', search: '?q=gEmS'};
  const made = liveView('tokens', {location, navigate: (to, options) => sent.push([to, options])});
  const button = tree => all(tree, cls('market-refine'))[0];
  const form = tree => all(tree, cls('market-form'))[0];
  const input = tree => all(form(tree), node => node.type === 'input')[0];
  let tree = await made.settle();
  assert.equal(button(tree).props['aria-expanded'], false);
  assert.equal(button(tree).props['aria-controls'], form(tree).props.id);
  assert.equal(input(tree).props.value, 'gEmS');
  button(tree).props.onClick(); tree = await made.settle();
  assert.equal(button(tree).props['aria-expanded'], true);
  input(tree).props.onChange({target: {value: 'Gem Tools'}});
  tree = await made.settle();
  assert.deepEqual(sent, []);
  form(tree).props.onSubmit({preventDefault() {}});
  assert.deepEqual(sent, [['/tokens?q=Gem%20Tools', {state: {searched: true}}]]);
  Object.assign(location, {key: '2', search: '?q=Gem%20Tools'});
  tree = await made.settle();
  assert.equal(button(tree).props['aria-expanded'], false);
  assert.equal(input(tree).props.value, 'Gem Tools');
  Object.assign(location, {key: '3', search: ''});
  tree = await made.settle();
  assert.equal(button(tree), undefined);
  assert.ok(form(tree));
  made.unmount();
});

test('tokens with matching symbols and matching ends show the full distinct IDs', async () => {
  const ids = ['a', 'b'].map(letter => 'lp_' + 'x'.repeat(28) + letter + 'y'.repeat(20));
  assert.equal(middleId(ids[0]), middleId(ids[1]));
  const rows = ids.map((token_id, i) => ({...bulkRow(i), token_id, name: 'Gem', symbol: 'GEMS'}));
  const api = fakeApi({network: 'testnet', overrides: {searchTokens: async () => ({rows, more: false})}});
  const {tree, unmount} = await settle('tokens', {api, network: 'testnet', search: '?q=GEMS'});
  const visible = all(tree, cls('market-id-link'));
  assert.deepEqual(visible.map(words), ids);
  assert.deepEqual(visible.map(link => link.props.to), ids.map(id => '/token/' + id));
  assert.match(words(tree), /Only the ID tells them apart/);
  unmount();
});

test('the order sentence is under the form only when a list is shown, never over search results', async () => {
  let made = await settle('tokens', {search: '?q=Pepe'});
  assert.doesNotMatch(words(made.tree), /In order of token ID\./);
  made.unmount();
  made = await settle('tokens', {network: 'testnet', search: '?q=Pepe', api: fakeApi({network: 'testnet'})});
  assert.doesNotMatch(words(made.tree), /The newest tokens, with the network's own first\./);
  made.unmount();
});

test('a Xeris list entry whose read failed: the block says some could not be read just now', async () => {
  const api = fakeApi({overrides: {token: async id => { if (id === 'xeris_usdc') throw new Error('down'); return NETWORK[1]; }}});
  const {tree, unmount} = await settle('tokens', {api});
  const block = all(tree, cls('market-listed'))[0];
  assert.match(words(block), /^Tokens on the Xeris listSome of these could not be read just now\./);
  assert.equal(all(tokenTables(block)[0], node => node.type === 'tr').length - 1, 2, 'the entry stays, without figures');
  unmount();
  const fine = await settle('tokens');
  assert.doesNotMatch(words(fine.tree), /could not be read just now/);
  fine.unmount();
});

test('captions say what each table holds: Testnet\'s newest, and the tokens a search found', async () => {
  let made = await settle('tokens', {network: 'testnet', api: fakeApi({network: 'testnet'})});
  assert.equal(words(all(tokenTables(made.tree)[1], node => node.type === 'caption')[0]), 'The newest tokens, with the network\'s own first.');
  made.unmount();
  made = await settle('tokens', {search: '?q=xusdc'});
  assert.equal(words(all(tokenTables(made.tree)[0], node => node.type === 'caption')[0]), 'Tokens found');
  made.unmount();
});

test('an exact figure in a title is written in the reader\'s digits, as the figure beside it is', async () => {
  const near = {token_id: 'near_max', name: 'Nearly Full', symbol: 'NEAR', decimals: 9, current_supply: '999999999999950000', max_supply: String(E18), mint_authority: AUTH, mint_policy: 'Standard', created_slot: 5};
  setNumberLocale('de-DE');
  try {
    const made = await settle('token', {params: {id: 'near_max'}, api: fakeApi({extra: [near]})});
    const shown = all(made.tree, cls('market-amount'))[0];
    assert.equal(words(all(shown, cls('market-num'))[0]), '999.999.999,99995');
    assert.equal(shown.props.title, '999.999.999,99995 NEAR');
    made.unmount();
  } finally { setNumberLocale('en-US'); }
});

test('layout: the token tables share their columns, a token page without a launch leads across, an empty list cell has a class', async () => {
  let made = await settle('tokens');
  const cols = tokenTables(made.tree).map(table => all(table, node => node.type === 'col').map(node => node.props.className));
  assert.deepEqual(cols[0], cols[1]);
  assert.deepEqual(cols[0], ['market-col-token', 'market-col-list', 'market-col-id', 'market-col-supply', 'market-col-created']);
  const empty = all(tokenTables(made.tree)[1], cls('market-list-cell'))[0];
  assert.ok(empty.props.className.includes('is-empty'));
  made.unmount();
  made = await settle('token', {params: {id: 'xeris_usdc'}});
  assert.ok(all(made.tree, cls('market-cards'))[0].props.className.includes('is-single'));
  made.unmount();
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi()});
  assert.ok(!all(made.tree, cls('market-cards'))[0].props.className.includes('is-single'));
  made.unmount();
});

test('the styles hold the layout: long names wrap, tables line up with tabular figures, addresses in sentences stay whole', () => {
  const css = readFileSync(new URL('../src/styles/84-market.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const desktop = css.slice(0, css.indexOf('@media(max-width:767px)')), phone = css.slice(css.indexOf('@media(max-width:767px)'));
  assert.match(desktop, /\.market-table \.is-numeric\{text-align:end;font-variant-numeric:tabular-nums/);
  assert.match(desktop, /\.market-tokens\{table-layout:fixed/);
  assert.match(desktop, /\.market-token-cell \.market-quiet[^{]*\{[^}]*overflow-wrap:anywhere/);
  assert.match(desktop, /\.market-cards\.is-single\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(desktop, /\.market-summary-text \.market-address,\.market-launch \.market-address\{white-space:nowrap\}/);
  assert.match(phone, /\.market-cards\.is-single \.market-facts\{display:block\}/);
  assert.match(phone, /\.market-table td\.market-list-cell\.is-empty\{display:none!important\}/);
  assert.match(phone, /\.market-tokens\{table-layout:auto\}/);
});

// ---- Holders read beside the record, Testnet IDs, the XRS reference and focus ----------------

test('the holders are read beside the token, before its record has settled, and still never with it again', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const api = mvmntApi();
  const token = api.token;
  api.token = async id => { await held; return token(id); };
  const location = {search: '', state: null};
  const made = liveView('token', {params: {id: 'lp_mvmnt_764612'}, api, location});
  await made.settle();
  assert.equal(api.count('holdersPage'), 1, 'the holders read starts while the token read is still out');
  assert.equal(api.count('launch'), 0, 'the record has not settled yet');
  release();
  const tree = await made.settle();
  assert.equal(api.count('holdersPage'), 1);
  assert.match(words(all(tree, cls('market-holders-section'))[0]), /^HoldersWallets holding it: 3/);
  made.unmount();
});

test('Testnet: an ID the filter cannot take (past 64 characters, or no letter or digit) is opened by one exact read', async () => {
  for (const id of ['lp_' + 'a'.repeat(77), '___']) {
    assert.equal(id === '___' || id.length === 80, true);
    const went = [];
    const odd = {...MVMNT, token_id: id};
    const api = fakeApi({network: 'testnet', extra: [odd]});
    const made = await settle('tokens', {network: 'testnet', search: '?q=' + id, api, navigate: (to, options) => went.push([to, options])});
    assert.equal(api.count('token'), 1, 'one exact read');
    assert.equal(api.count('searchTokens'), 0, 'the filter is not asked for text it refuses');
    assert.deepEqual(went, [['/token/' + id, {replace: true}]]);
    made.unmount();
  }
});

test('Testnet\'s XRS reference is the largest open pool past the floor: a smaller one that sorts first and a closed one are passed over', async () => {
  const coin = {token_id: 'coin_t', name: 'Coin', symbol: 'COINT', decimals: 9, current_supply: '1000000000000', max_supply: '1000000000000', mint_authority: OTHER, created_slot: 4};
  const own = {pool_id: 'coin_usdc', token_a: 'coin_t', token_b: 'xeris_usdc', reserve_a: '1000000000000', reserve_b: '100000000', fee_bps: 30, is_active: true};
  // 2,000 wXRS against 1,000 xUSDC: past the floor, but by it 100 xUSDC is only 200 XRS.
  const small = {pool_id: 'aab_small', token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2000000000000', reserve_b: '1000000000', fee_bps: 30, is_active: true};
  const fair = {token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2466055199338', reserve_b: '35101886', fee_bps: 30};
  const priced = async pools => {
    const made = await settle('token', {params: {id: 'coin_t'}, network: 'testnet', api: fakeApi({network: 'testnet', extra: [coin], pools}), price: false});
    const result = all(made.tree, cls('market-price')).length === 1;
    made.unmount();
    return result;
  };
  assert.equal(await priced([small, own, {...fair, pool_id: 'zzz_large', is_active: true}]), true, 'the larger reserve measures');
  // A closed pool larger than every open one is passed over, so the open one still measures.
  const closed = {pool_id: 'aaa_closed', token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '9000000000000', reserve_b: '9000000000', fee_bps: 30, is_active: false};
  assert.equal(await priced([closed, own, {...fair, pool_id: 'zzz_large', is_active: true}]), true, 'a closed pool never measures');
  assert.equal(await priced([closed, own, small]), false, 'with only a smaller open pool, that one measures');
});

test('a Mainnet xUSDC pool measured by a kept copy of the price pool, with no live XRS price, gives no money', async () => {
  const coin = {token_id: 'coin_t', name: 'Coin', symbol: 'COINT', decimals: 9, current_supply: '1000000000000', max_supply: '1000000000000', mint_authority: OTHER, created_slot: 4};
  const own = {pool_id: 'coin_usdc', token_a: 'coin_t', token_b: 'xeris_usdc', reserve_a: '1000000000000', reserve_b: '100000000', fee_bps: 30, is_active: true};
  const fair = {token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2466055199338', reserve_b: '35101886', fee_bps: 30, is_active: true};
  const moneyLines = async stale => {
    const harness = createReact(), h = harness.React.createElement;
    // The money layer has no XRS price of its own, but would still turn a ratio into money.
    const kit = {...fakeKit(h), useMoney: () => ({xrsQuote: () => null, fromRatio: () => ({text: '$1'})}),
      Fiat: ({prefix = ''}) => h('fiat', null, prefix + '$1')};
    const api = fakeApi({extra: [coin], pools: [own], states: {'xrs-xusdc-mainnet-v1': {...fair, ...(stale ? {stale: true} : {})}}});
    const views = createTokenViews(harness.React, {Link: 'Link', api, kit, network: 'mainnet',
      useParams: () => ({id: 'coin_t'}), useLocation: () => ({search: ''}), useNavigate: () => () => {}});
    const element = h(views.TokenView, {});
    for (let round = 0; round < 3; round++) { harness.render(element); await flush(); }
    const tree = harness.render(element);
    const price = all(tree, cls('market-price'));
    harness.unmount();
    assert.equal(price.length, 1, 'the pool\'s own terms are still shown');
    return all(price[0], node => node.type === 'fiat').length;
  };
  assert.equal(await moneyLines(false), 1, 'a live price pool lets the money line show');
  assert.equal(await moneyLines(true), 0, 'a kept copy of it never does');
});

test('holders: two pools holding the whole supply say "its pools"; with no pool found, the general sentence, never a bare "0"', async () => {
  const coin = {token_id: 'coin_t', name: 'Coin', symbol: 'COINT', decimals: 9, current_supply: '1000000000000', max_supply: '1000000000000', mint_authority: OTHER, created_slot: 4};
  const none = {coin_t: {rows: [], next: null, total: 0, complete: true}};
  const pools = [
    {pool_id: 'coin_pool_a', token_a: 'coin_t', token_b: 'xrs_native', reserve_a: '600000000000', reserve_b: '1000000000', fee_bps: 30, is_active: true},
    {pool_id: 'coin_pool_b', token_a: 'xrs_native', token_b: 'coin_t', reserve_a: '1000000000', reserve_b: '400000000000', fee_bps: 30, is_active: true}];
  let made = await settle('token', {params: {id: 'coin_t'}, api: fakeApi({extra: [coin], pools, holders: none})});
  assert.equal(words(all(made.tree, cls('market-holders-section'))[0]), 'HoldersWallets holding it: 0No wallet holds COINT outside its pools.');
  made.unmount();
  made = await settle('token', {params: {id: 'coin_t'}, api: fakeApi({extra: [coin], pools: [], holders: none})});
  assert.equal(words(all(made.tree, cls('market-holders-section'))[0]), 'HoldersWallets holding it: 0Tokens sitting in a pool are not counted as held by a wallet.');
  made.unmount();
});

test('First from page 2 of All tokens moves focus to All tokens only, never to the Xeris list block above it; the list\'s own pager still does', async () => {
  const entries = Array.from({length: 30}, (_, index) => ({token_id: 'chk_' + String(index).padStart(2, '0'), kind: 'checked', symbol: 'C' + index + 'Q',
    name: 'Checked ' + index + ' Q', decimals: 9, mint_authority: OTHER, added: '2026-11-30'}));
  const verified = createVerifiedTokens({networks: {mainnet: entries}});
  const extra = entries.map(entry => ({token_id: entry.token_id, name: entry.name, symbol: entry.symbol, decimals: 9, current_supply: 1, max_supply: 1,
    mint_authority: OTHER, created_slot: 3}));
  await withDocument(async focused => {
    const made = liveView('tokens', {api: fakeApi({count: 1, extra}), verified, location: {search: '', state: {pager: true}}});
    await made.settle();
    assert.deepEqual(focused.map(item => item[0]), ['market-all-title']);
    made.unmount();
  });
  await withDocument(async focused => {
    const made = liveView('tokens', {api: fakeApi({count: 1, extra}), verified, location: {search: '?show=list&page=2', state: {pager: true}}});
    await made.settle();
    assert.deepEqual(focused.map(item => item[0]), ['market-listed-title']);
    made.unmount();
  });
});

// ---- What the archive adds: orders, a maker's tokens, search, movements and pools ------------
// A stand-in of the browser's history client: every token method is counted, and resolves to the
// answer given (or null). tokenRoutesAvailable() says whether the archive serves token routes.

const TIP = 213000;
function fakeHistory({open = true, answers = {}, coverage = 'fresh', launchDayOn} = {}) {
  const calls = [];
  // `launchDayOn` (true or false) gives the client's servesLaunchDayRoutes(): whether the archive serves its launch-day routes and fields.
  // Left out, the client is one from before them, with no such method.
  // readiness(): the archive's coverage read, as the client's: 'fresh' (the archive answered), 'kept' (a stored copy) or
  // 'failed' (it could not be read).
  const made = {calls, asked: () => calls.filter(call => !['routes', 'readiness', 'servesLaunchDayRoutes'].includes(call[0])),
    async tokenRoutesAvailable() { calls.push(['routes']); return open; },
    async readiness() {
      calls.push(['readiness']);
      return coverage === 'failed' ? {ready: false, reason: 'UNAVAILABLE'} : {ready: true, coverage: {tip: {slot: TIP}, ...(coverage === 'kept' ? {stale: true} : {})}};
    }};
  if (launchDayOn === true || launchDayOn === false) {
    made.servesLaunchDayRoutes = async () => { calls.push(['servesLaunchDayRoutes']); return open && launchDayOn; };
    made.launchDayRoutesKnown = () => null;
  }
  for (const name of ['tokensByReceivers', 'tokensNewest', 'tokensByMaker', 'tokenSearch', 'tokenMeta', 'tokenRecord', 'tokenMoves', 'poolPrices', 'addressTokens', 'tokensBySymbol'])
    made[name] = async (...args) => { calls.push([name, ...args]); const answer = answers[name]; return typeof answer === 'function' ? answer(...args) : answer ?? null; };
  return made;
}
const envelope = extra => ({coverage: {tip: {slot: TIP}}, snapshot_tip: {slot: TIP, hash: 'a'.repeat(64)}, next: null, ...extra});
const archiveRow = (row, extra = {}) => ({...row, current_supply: String(row.current_supply), max_supply: String(row.max_supply),
  created_slot: Number(row.created_slot), read_at_slot: TIP - 2, receivers_confirmed: 7, ...extra});

test('without the archive\'s token routes the Tokens list is today\'s, word for word, and asks the archive nothing but whether it has them', async () => {
  forgetTrails();
  const history = fakeHistory({open: false});
  const {tree, api, unmount} = await settle('tokens', {history});
  assert.deepEqual(history.asked(), []);
  assert.equal(api.count('page'), 1);
  assert.equal(api.count('token'), 2);
  assert.match(words(tree), /In order of token ID\./);
  assert.equal(all(tree, node => node.type === 'select').length, 1, 'only "Show": no Order until the archive answers');
  assert.doesNotMatch(words(tree), /Lifetime receiving wallets|Tokens counted up to/);
  assert.deepEqual(links(all(tree, node => node.type === 'nav')[0]), [{to: '/tokens?after=lp_n0000024&page=2', text: 'Next'}]);
  unmount();
});

test('with the archive the Tokens list opens in the order of most receiving wallets, with the count, the block it was counted to and the archive\'s pager', async () => {
  forgetTrails();
  const rows = [archiveRow(NETWORK[0], {receivers_confirmed: 90}), archiveRow(bulkRow(3), {receivers_confirmed: 40}),
    archiveRow({...NETWORK[1]}, {receivers_confirmed: 30, read_at_slot: TIP - 5000})];
  const history = fakeHistory({answers: {tokensByReceivers: envelope({data: rows, next: 'CUR1', counted_through_slot: 212999, cycle_started_slot: TIP})}});
  const {tree, api, unmount} = await settle('tokens', {history});
  assert.deepEqual(history.asked(), [['tokensByReceivers', null]]);
  assert.equal(api.count('page'), 1, 'the node\'s first page is read beside it, for the lifetime count');
  assert.deepEqual(all(tree, node => node.type === 'option').map(words), ['Most receiving wallets', 'Newest first', 'In order of token ID', 'All tokens', 'Tokens on the Xeris list']);
  assert.doesNotMatch(words(all(tree, node => node.type === 'form')[0]), /In order of token ID\./);
  const table = tokenTables(tree)[1];
  assert.deepEqual(all(table, node => node.type === 'th').map(words), ['Token', 'Xeris list', 'ID', 'Total supply', 'Created', 'Lifetime receiving wallets']);
  const shown = all(table, node => node.type === 'tr').slice(1).map(words);
  assert.match(shown[0], /^xUSDCXeris USD CoinMade by the Xeris networkxeris_usdc.*90$/);
  assert.match(shown[1], /^T3Moon Cat 3lp_n0000003.*Block 300,00340$/);
  // A copy of a row read long before the archive's tip keeps its figures, but not the mark: that waits for a live read.
  assert.doesNotMatch(shown[2], /Made by the Xeris network/);
  assert.match(words(tree), /Lifetime tokens created: 5,002Tokens counted up to block 212,999\./);
  assert.deepEqual(links(all(tree, node => node.type === 'nav')[0]), [{to: '/tokens?cursor=CUR1&page=2', text: 'Next'}]);
  for (const cell of all(table, node => node.type === 'td')) assert.ok(cell.props['data-label']);
  unmount();
});

test('newest first reads its own list; an archive that is counting or cannot answer leaves the node\'s order, said under the form', async () => {
  forgetTrails();
  let history = fakeHistory({answers: {tokensNewest: envelope({data: [archiveRow(bulkRow(9))], swept_through_slot: 212990, cycle_started_slot: 212950})}});
  let made = await settle('tokens', {history, search: '?order=newest'});
  assert.deepEqual(history.asked(), [['tokensNewest', null]]);
  assert.match(words(made.tree), /Tokens counted up to block 212,950\./);
  made.unmount();
  for (const answer of [{notReady: {through: 1, tip: 2}}, null]) {
    forgetTrails();
    history = fakeHistory({answers: {tokensByReceivers: answer}});
    made = await settle('tokens', {history});
    const rows = all(tokenTables(made.tree)[1], node => node.type === 'tr').slice(1);
    assert.equal(rows.length, PAGE_SIZE);
    assert.match(words(rows[0]), /^T0Moon Cat 0lp_n0000000/);
    assert.equal(words(all(made.tree, cls('market-hints'))[0]), 'Page 1');
    // The form says the order the list is in, in place of an "Order" choice that would name another one.
    const form = all(made.tree, node => node.type === 'form')[0];
    assert.match(words(form), /In order of token ID\./);
    assert.equal(all(form, node => node.type === 'select').length, 1, 'only "Show"');
    assert.deepEqual(links(all(made.tree, node => node.type === 'nav')[0]), [{to: '/tokens?order=id&after=lp_n0000024&page=2', text: 'Next'}]);
    made.unmount();
  }
});

test('Mainnet name search: the Xeris list entry first, then the archive\'s matches without repeating it, the shared-symbol lines and "More than 25"', async () => {
  forgetTrails();
  const copies = Array.from({length: 25}, (_, index) => archiveRow({token_id: 'copy_' + index, name: 'Xeris USD Coin', symbol: 'xUSDC', decimals: 6,
    current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 500000 - index}));
  copies[3] = archiveRow(NETWORK[0]);
  const history = fakeHistory({answers: {tokenSearch: envelope({data: copies, more: true})}});
  const {tree, unmount} = await settle('tokens', {history, search: '?q=xUSDC'});
  assert.deepEqual(history.asked(), [['tokenSearch', 'xUSDC']]);
  const rows = all(tokenTables(tree)[0], node => node.type === 'tr').slice(1).map(words);
  assert.equal(rows.length, 25);
  assert.match(rows[0], /^xUSDCXeris USD CoinMade by the Xeris networkxeris_usdc/);
  assert.equal(rows.filter(row => /xeris_usdc/.test(row)).length, 1);
  assert.match(rows[1], /Not Xeris USD Coin: different ID/);
  assert.match(words(tree), /Tokens with this symbol: 25Only the ID tells them apart.*The one on the Xeris list is xeris_usdc\./);
  assert.match(words(tree), /More than 25 match\. Add more letters\./);
  unmount();
});

test('Mainnet name search with no match says how far the archive counted; without the archive, that search is not available', async () => {
  let made = await settle('tokens', {history: fakeHistory({answers: {tokenSearch: envelope({data: [], swept_through_slot: 206600, cycle_started_slot: 206548})}}), search: '?q=Pepe'});
  assert.match(words(made.tree), /No matching tokensTokens counted up to block 206,548\. A token made since then may not be counted yet\.You can still open a token by its full ID\./);
  made.unmount();
  for (const answer of [null, {notReady: {through: 1, tip: 2}}]) {
    made = await settle('tokens', {history: fakeHistory({answers: {tokenSearch: answer}}), search: '?q=Pepe'});
    assert.match(words(made.tree), /Name search is not available right nowYou can still open a token by its full ID\./);
    made.unmount();
  }
  const closed = fakeHistory({open: false});
  made = await settle('tokens', {history: closed, search: '?q=Pepe'});
  assert.deepEqual(closed.asked(), []);
  made.unmount();
});

test('a maker\'s tokens: its heading with the wallet linked, its rows, its pager; quiet words while counting or when the archive cannot answer', async () => {
  forgetTrails();
  const rows = [archiveRow(bulkRow(5)), archiveRow(bulkRow(4))];
  const history = fakeHistory({answers: {tokensByMaker: envelope({data: rows, next: 'M2', swept_through_slot: 212000})}});
  let made = await settle('tokens', {history, search: '?maker=' + CREATOR});
  assert.deepEqual(history.asked(), [['tokensByMaker', CREATOR, null]]);
  const heading = all(made.tree, node => node.type === 'h2').map(words).find(text => text.startsWith('Tokens made by wallet'));
  assert.equal(heading, 'Tokens made by wallet ' + shortIdentifier(CREATOR));
  assert.equal(all(made.tree, cls('market-listed')).length, 0);
  assert.equal(all(tokenTables(made.tree)[0], node => node.type === 'tr').length, 3);
  assert.deepEqual(links(all(made.tree, node => node.type === 'nav')[0]), [{to: '/tokens?maker=' + CREATOR + '&cursor=M2&page=2', text: 'Next'}]);
  made.unmount();
  made = await settle('tokens', {history: fakeHistory({answers: {tokensByMaker: {notReady: {through: 150000, tip: 206548}}}}), search: '?maker=' + CREATOR});
  assert.match(words(made.tree), /Tokens are still being countedCounted up to block 150,000 of 206,548\./);
  made.unmount();
  made = await settle('tokens', {history: fakeHistory({open: false}), search: '?maker=' + CREATOR});
  assert.match(words(made.tree), /This list is not available right now\./);
  made.unmount();
});

const OTHER_POOLS = Array.from({length: 19}, (_, index) => ({pool_id: 'p' + String(index).padStart(2, '0'), token_a: 'lp_mvmnt_764612', token_b: 'o' + index,
  quote_token: null, reserve_a: '1000', reserve_b: '1000', fee_bps: 30, is_active: true, read_at_slot: TIP - 2}));
const signatureOf = letter => '5'.repeat(40) + letter.repeat(48);
const MOVES = [
  {signature: signatureOf('a'), slot: 1615900, position: 0, ix: 0, kind: 'send', from_addr: CREATOR, to_addr: HOLDER, amount_raw: '12500000000', outcome: 'unknown', block_time_ms: Date.UTC(2026, 10, 29, 12)},
  {signature: signatureOf('b'), slot: 1615803, position: 0, ix: 0, kind: 'mint', from_addr: null, to_addr: CREATOR, amount_raw: String(E18), outcome: 'confirmed'},
];
const mvmntRecord = (extra = {}) => envelope({counted_through_slot: 212990, data: {token: archiveRow(MVMNT), activity: {mint_sum_raw: String(E18), receivers_confirmed: 3},
  launch: null, pools: [{pool_id: 'lp_mvmnt_764612_xrs_pool', ...MVMNT_POOL, quote_token: 'xrs_native', read_at_slot: TIP - 2}, ...OTHER_POOLS],
  pool_count: 34, pools_complete: true, same_symbol_count: 2, maker_count: 21, created_time_ms: Date.UTC(2026, 10, 20, 9), ...extra}});

test('a token with the archive: lifetime issued, the date it was made, the maker\'s count, the shared symbol, the whole list of pools and its movements', async () => {
  forgetTrails();
  const charts = [];
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMoves: envelope({data: MOVES, next: 'MV2'})}});
  const {tree, api, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history, PoolChart: props => { charts.push(props); return null; }});
  assert.deepEqual([...new Set(history.asked().map(call => call[0]))].sort(), ['tokenMoves', 'tokenRecord']);
  assert.deepEqual(all(tree, node => node.type === 'dt').map(words), ['Xeris list', 'Total supply', 'Supply limit', 'Lifetime issued', 'Decimals', 'Created', 'Right to issue more', 'Price', 'ID']);
  const facts = all(tree, cls('market-fact')).map(words);
  assert.ok(facts.includes('Lifetime issued1,000,000,000 MVMNT'));
  assert.match(facts.find(fact => fact.startsWith('Created')), /^CreatedBlock 1,615,803Nov 20, 2026.* · /);
  assert.ok(all(tree, node => node.props?.title === 'Counted up to block 212,990').length);
  assert.ok(links(tree).some(item => item.to === '/tokens?maker=' + CREATOR && item.text === 'Tokens made by this wallet: 21'));
  assert.ok(links(tree).some(item => item.to === '/tokens?q=MVMNT' && item.text === 'Other tokens with this symbol: 2'));
  assert.match(words(tree), /Pools.*Pools: 34\. Showing the 20 largest\./);
  assert.doesNotMatch(words(tree), /Pools found/);
  // The pools the archive lists that cannot price the token are not read one by one: those 19 stay its copies.
  assert.equal(api.count('poolState'), 1);
  assert.equal(all(all(tree, node => node.type === 'table' && cls('market-pool-table')(node))[0], node => node.type === 'tr').length, 21);
  // The chart is for the pool that prices the token, in that pool's terms.
  assert.ok(charts.length >= 1);
  assert.deepEqual({pool: charts.at(-1).poolId, base: charts.at(-1).base, decimals: charts.at(-1).decimals},
    {pool: 'lp_mvmnt_764612_xrs_pool', base: 'a', decimals: {a: 9, b: 9}});
  // MVMNT's holders add up to more than exists: no "In pools", no top-10 line.
  assert.doesNotMatch(words(tree), /In pools:|Largest 10 wallets/);
  const moves = all(tree, cls('market-moves'))[0];
  assert.match(words(moves), /^Movements.*Issues, sends and burns of MVMNT\. Trades inside pools and buys during a launch are not listed here\./);
  assert.doesNotMatch(words(moves), /listed on the pool/);
  const rows = all(moves, node => node.type === 'tr').slice(1).map(words);
  assert.match(rows[0], /^Nov 29, 2026.*Sent12\.5 MVMNT.*Not known yet$/);
  assert.match(rows[1], /^Block 1,615,803Issued1,000,000,000 MVMNT—.*Confirmed$/);
  for (const cell of all(moves, node => node.type === 'td')) assert.ok(cell.props['data-label']);
  assert.deepEqual(links(all(moves, node => node.type === 'nav')[0]), [{to: '/token/lp_mvmnt_764612?moves=MV2&page=2', text: 'Next'}]);
  unmount();
});

test('a small pool the node lists, beyond the archive\'s 20 largest of 34, keeps the list whole and its cut line', async () => {
  forgetTrails();
  const small = {pool_id: 'zz_small_pool', token_a: 'lp_mvmnt_764612', token_b: 'o99', reserve_a: '5', reserve_b: '5', fee_bps: 30, is_active: true};
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMoves: envelope({data: MOVES, next: null})}});
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi({pools: [small]}), history, PoolChart: () => null});
  const text = words(tree);
  assert.match(text, /Pools: 34\. Showing the 20 largest\./);
  assert.doesNotMatch(text, /Pools found/);
  // The node's small pool is still shown beside the archive's 20.
  assert.equal(all(all(tree, node => node.type === 'table' && cls('market-pool-table')(node))[0], node => node.type === 'tr').length, 22);
  unmount();
  // When the archive lists every pool it counted, a pool the node found that is not on the list makes it not whole.
  const whole = fakeHistory({answers: {tokenRecord: mvmntRecord({pool_count: 20}), tokenMoves: envelope({data: MOVES, next: null})}});
  const made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi({pools: [small]}), history: whole, PoolChart: () => null});
  assert.match(words(made.tree), /Pools found/);
  made.unmount();
});

test('a token whose archive record is missing, older or counting is today\'s page: pools found, no movements, no lifetime issued', async () => {
  for (const answers of [{}, {tokenRecord: {notReady: {through: 1, tip: 2}}, tokenMoves: null}]) {
    const charts = [];
    const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history: fakeHistory({answers}), PoolChart: props => { charts.push(props); return null; }});
    assert.match(words(tree), /Pools found/);
    assert.doesNotMatch(words(tree), /Lifetime issued|Movements|Tokens made by this wallet|Other tokens with this symbol/);
    assert.equal(charts.length, 0);
    unmount();
  }
  const closed = fakeHistory({open: false});
  const {unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history: closed});
  assert.deepEqual(closed.asked(), []);
  unmount();
});

test('movements still being counted say how far, and nothing else of the section', async () => {
  const history = fakeHistory({answers: {tokenRecord: null, tokenMoves: {notReady: {through: 150000, tip: 206548}}}});
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history});
  const state = all(tree, cls('market-moves-state'))[0];
  assert.equal(words(state), 'Movements are still being countedCounted up to block 150,000 of 206,548.');
  assert.equal(all(state, node => node.type === 'button').length, 0, 'no Try again: it asks again by itself');
  unmount();
});

test('every pool read live and holders that add up: "In pools" under the pools, and the largest 10 wallets above the holders', async () => {
  const GOOD = {token_id: 'good_tok', name: 'Good', symbol: 'GOOD', decimals: 0, current_supply: '1000', max_supply: '1000', mint_authority: OTHER, mint_policy: 'Standard', created_slot: 5};
  const pool = {pool_id: 'good_pool', token_a: 'good_tok', token_b: 'xrs_native', reserve_a: '300', reserve_b: '5000000000000', fee_bps: 30, is_active: true};
  const holders = Array.from({length: 12}, (_, index) => ({address: 'w' + index + 'x'.repeat(40), balance: index < 2 ? '200' : '30'}));
  const api = fakeApi({extra: [GOOD], pools: [pool], holders: {good_tok: {rows: holders, next: null, total: 12, complete: true}}});
  const history = fakeHistory({answers: {tokenRecord: envelope({data: {token: archiveRow(GOOD), pools: [{...pool, quote_token: 'xrs_native'}], pool_count: 1, pools_complete: true}})}});
  const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api, history});
  assert.match(words(tree), /In pools: 30% of the total supply\./);
  assert.match(words(tree), /Largest 10 wallets: 64% of the total supply\. In pools: 30%\./);
  unmount();
});

test('names of other tokens come from one archive read when it serves them, the node answering only what it leaves out', async () => {
  const seen = [];
  const api = mvmntApi({overrides: {async tokenMeta(ids, options) { seen.push(options); return new Map(); }}});
  // The archive's list of the token's pools names 19 other tokens, none of them known from the bundle.
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMeta: envelope({data: []})}});
  const made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api, history, PoolChart: () => null});
  assert.ok(seen.length && seen.every(options => typeof options?.archive === 'function'));
  await seen[0].archive(['a_tok']);
  assert.ok(history.calls.some(call => call[0] === 'tokenMeta'));
  made.unmount();
});

test('an archive that says it has token routes only after the node\'s list is drawn offers "Order" set to the order drawn, and never swaps the rows', async () => {
  forgetTrails();
  const history = fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}});
  const asked = history.tokenRoutesAvailable;
  history.tokenRoutesAvailable = () => new Promise(resolve => setTimeout(() => resolve(asked()), ROUTES_WAIT_MS + 150));
  const went = [];
  const made = view('tokens', {history, navigate: to => went.push(to)});
  made.render(); await flush(); made.render();
  await new Promise(resolve => setTimeout(resolve, ROUTES_WAIT_MS + 300));
  await flush(); made.render(); await flush(); made.render(); await flush();
  const tree = made.render();
  assert.match(words(all(tokenTables(tree)[1], node => node.type === 'tr')[1]), /^T0Moon Cat 0lp_n0000000/, 'the node\'s order of token ID');
  assert.deepEqual(history.asked(), [], 'the archive\'s list is never read under the reader');
  const form = all(tree, node => node.type === 'form')[0];
  assert.doesNotMatch(words(form), /In order of token ID\./);
  const selects = all(form, node => node.type === 'select');
  assert.equal(selects.length, 2, '"Order" and "Show"');
  assert.equal(selects[0].props.value, 'id', 'set to the order drawn');
  // Choosing the default order names it, so the address changes and the archive's list is read.
  selects[0].props.onChange({target: {value: 'receivers'}});
  all(made.render(), node => node.type === 'form')[0].props.onSubmit({preventDefault() {}});
  assert.deepEqual(went, ['/tokens?order=receivers']);
  // Chosen on purpose, the order of token ID is a choice the form shows as chosen.
  made.unmount();
  const chosen = await settle('tokens', {history: fakeHistory(), search: '?order=id'});
  const select = all(all(chosen.tree, node => node.type === 'form')[0], node => node.type === 'select');
  assert.equal(select.length, 2);
  assert.equal(select[0].props.value, 'id');
  chosen.unmount();
});

const GOOD = {token_id: 'good_tok', name: 'Good', symbol: 'GOOD', decimals: 0, current_supply: '1000', max_supply: '2000', mint_authority: OTHER, mint_policy: 'Standard', created_slot: 5};
const goodPool = (id, other, a, b) => ({pool_id: id, token_a: 'good_tok', token_b: other, reserve_a: a, reserve_b: b, fee_bps: 30, is_active: true});
const goodHolders = {good_tok: {rows: Array.from({length: 12}, (_, index) => ({address: 'w' + index + 'x'.repeat(40), balance: index < 2 ? '200' : '30'})), next: null, total: 12, complete: true}};
const goodRecord = (pools, extra = {}) => envelope({data: {token: archiveRow(GOOD), pools: pools.map(pool => ({...pool, quote_token: null, read_at_slot: TIP - 2})),
  pool_count: pools.length, pools_complete: true, ...extra}});

test('a pool the archive lists that was not read live is named but never priced or measured, on the table or the price row', async () => {
  // The other side's decimals are known; the archive's copy of the pool still gives no ratio and no reserves.
  const FOO = {token_id: 'foo_tok', name: 'Foo', symbol: 'FOO', decimals: 0, current_supply: '9000', max_supply: '9000', mint_authority: OTHER, created_slot: 6};
  const copy = goodPool('good_foo_pool', 'foo_tok', '200', '100');
  const api = fakeApi({extra: [GOOD, FOO], holders: goodHolders});
  const history = fakeHistory({answers: {tokenRecord: goodRecord([copy])}});
  const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api, history});
  const row = words(all(all(tree, node => node.type === 'table' && cls('market-pool-table')(node))[0], node => node.type === 'tr')[1]);
  assert.match(row, /^GOOD \/ FOO/);
  assert.doesNotMatch(row, /1 GOOD =|200 GOOD|100 FOO/);
  assert.match(row, /——0\.3%$/);
  unmount();
  // A copy of a pool with wXRS on its other side that could not be read live never sets the price.
  const xrs = goodPool('good_xrs_pool', 'xrs_native', '300', '5000000000000');
  const made = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders: goodHolders}),
    history: fakeHistory({answers: {tokenRecord: goodRecord([xrs])}})});
  assert.equal(made.api.count('poolState'), 1, 'the one read of it found nothing');
  assert.doesNotMatch(words(all(made.tree, cls('market-price'))[0] ?? ''), /1 GOOD =/);
  assert.equal(all(made.tree, node => node.type === 'fiat').length, 0);
  // A pool that could price it was not read now: the list of what prices it is not whole, so no "not traded" claim.
  assert.equal(all(made.tree, cls('market-fact')).map(words).find(fact => fact.startsWith('Price')), 'PriceNo price found.');
  assert.doesNotMatch(words(made.tree), /not traded in a pool/);
  made.unmount();
});

test('"In pools" and the largest 10 wallets need every listed pool read live; one archive copy among them leaves both out', async () => {
  const pools = [goodPool('gp_a', 'xrs_native', '100', '5000000000000'), goodPool('gp_b', 'xrs_native', '100', '4000000000000'),
    goodPool('gp_c', 'xeris_usdc', '50', '4000000000'), goodPool('gp_d', 'xeris_usdc', '50', '3000000000')];
  const states = Object.fromEntries(pools.map(pool => [pool.pool_id, pool]));
  for (const unread of [null, 'gp_d']) {
    // The first is on the first page of pools; the other three are each read live, unless one cannot be.
    const api = fakeApi({extra: [GOOD], holders: goodHolders, pools: [pools[0]], states: unread ? {...states, [unread]: null} : states});
    const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api, history: fakeHistory({answers: {tokenRecord: goodRecord(pools)}})});
    if (unread) assert.doesNotMatch(words(tree), /In pools:|Largest 10 wallets/);
    else assert.match(words(tree), /In pools: 30% of the total supply\..*Largest 10 wallets: 64% of the total supply\. In pools: 30%\./);
    unmount();
  }
  // Every listed pool read live, but the archive counts one more pool than it lists: the share would leave it out.
  let made = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders: goodHolders, pools: [pools[0]], states}),
    history: fakeHistory({answers: {tokenRecord: goodRecord(pools, {pool_count: pools.length + 1})}})});
  assert.doesNotMatch(words(made.tree), /In pools:|Largest 10 wallets/);
  made.unmount();
  // Every pool read live, but the holders add up to more than exists: neither line.
  const over = {good_tok: {rows: Array.from({length: 12}, (_, index) => ({address: 'w' + index + 'x'.repeat(40), balance: '200'})), next: null, total: 12, complete: true}};
  made = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders: over, pools: [pools[0]], states}),
    history: fakeHistory({answers: {tokenRecord: goodRecord(pools)}})});
  assert.match(words(made.tree), /adds up to more than exists/);
  assert.doesNotMatch(words(made.tree), /In pools:|Largest 10 wallets/);
  made.unmount();
});

test('"Lifetime issued" is shown only when what the archive saw issued, less what it saw burned, reaches the supply now', async () => {
  const record = activity => goodRecord([], {activity});
  for (const [activity, shown] of [[{mint_sum_raw: '1000'}, '1,000 GOOD'], [{mint_sum_raw: '1500', burn_sum_raw: '500'}, '1,500 GOOD'],
    [{mint_sum_raw: '0'}, null], [{mint_sum_raw: '999'}, null], [{mint_sum_raw: '1200', burn_sum_raw: '300'}, null]]) {
    const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders: goodHolders}),
      history: fakeHistory({answers: {tokenRecord: record(activity)}})});
    const fact = all(tree, cls('market-fact')).map(words).find(item => item.startsWith('Lifetime issued'));
    assert.equal(fact, shown === null ? undefined : 'Lifetime issued' + shown, JSON.stringify(activity));
    unmount();
  }
});

test('the archive\'s pool count stops at 1,001: past 1,000 the line says "more than 1,000"', async () => {
  for (const [poolCount, line] of [[1000, 'Pools: 1,000. Showing the 20 largest.'], [1001, 'Pools: more than 1,000. Showing the 20 largest.']]) {
    const history = fakeHistory({answers: {tokenRecord: mvmntRecord({pool_count: poolCount})}});
    const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history, PoolChart: () => null});
    assert.equal(words(all(tree, cls('market-section-lede')).find(node => /^Pools:/.test(words(node)))), line);
    unmount();
  }
});

test('the shared-symbol lines name the listed token only on another token\'s page; a date is given only for the node\'s own block', async () => {
  const usdc = await settle('token', {params: {id: 'xeris_usdc'}, history: fakeHistory({answers: {tokenRecord: envelope({data: {token: archiveRow(NETWORK[0]),
    same_symbol_count: 3, created_time_ms: Date.UTC(2026, 0, 1)}})}})});
  assert.match(words(usdc.tree), /Other tokens with this symbol: 3/);
  assert.doesNotMatch(words(usdc.tree), /The one on the Xeris list is/);
  usdc.unmount();
  const copy = {token_id: 'copy_usdc', name: 'Xeris USD Coin', symbol: 'xUSDC', decimals: 6, current_supply: '1', max_supply: '1', mint_authority: OTHER, created_slot: 900};
  const other = await settle('token', {params: {id: 'copy_usdc'}, api: fakeApi({extra: [copy]}), history: fakeHistory({answers: {tokenRecord: envelope({data: {token: archiveRow(copy),
    // The card renders in the reader's time zone. Use local noon so January 1
    // stays January 1 in the Americas as well as on the UTC build worker.
    same_symbol_count: 3, created_time_ms: new Date(2026, 0, 1, 12).getTime()}})}})});
  assert.match(words(other.tree), /The one on the Xeris list is xeris_usdc\./);
  assert.match(all(other.tree, cls('market-fact')).map(words).find(item => item.startsWith('Created')), /^CreatedBlock 900Jan 1, 2026/);
  other.unmount();
  // The archive's record names another block for the token: its date is not this token's, so none is given.
  const moved = await settle('token', {params: {id: 'copy_usdc'}, api: fakeApi({extra: [copy]}), history: fakeHistory({answers: {tokenRecord: envelope({data: {token: archiveRow(copy, {created_slot: 901}),
    created_time_ms: Date.UTC(2026, 0, 1)}})}})});
  assert.equal(all(moved.tree, cls('market-fact')).map(words).find(item => item.startsWith('Created')), 'CreatedBlock 900');
  moved.unmount();
});

test('the line to a maker\'s tokens needs one maker wallet: a token no wallet may issue more of and with no launch has none', async () => {
  const unowned = {...GOOD, mint_authority: null};
  const record = envelope({data: {token: archiveRow(unowned), maker_count: 4}});
  const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [unowned]}), history: fakeHistory({answers: {tokenRecord: record}})});
  assert.doesNotMatch(words(tree), /Tokens made by this wallet/);
  assert.ok(!links(tree).some(item => item.to.startsWith('/tokens?maker=')));
  unmount();
  const one = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD]}), history: fakeHistory({answers: {tokenRecord: envelope({data: {token: archiveRow(GOOD), maker_count: 4}})}})});
  assert.ok(links(one.tree).some(item => item.to === '/tokens?maker=' + OTHER && item.text === 'Tokens made by this wallet: 4'));
  one.unmount();
});

// ---- The Watch button on a token's page -----------------------------------------------------
// wallets-views.mjs is a page module of its own: the token page fetches it with the page tools'
// importModule once the page has drawn, never statically, and draws nothing in its place.

const memoryStorage = (seed = {}) => { const map = new Map(Object.entries(seed)); return {map, getItem: key => map.has(key) ? map.get(key) : null,
  setItem: (key, value) => { map.set(key, String(value)); }, removeItem: key => { map.delete(key); }}; };
function stubWatch() {
  const asked = [], made = [];
  const importModule = async specifier => {
    asked.push(specifier);
    return {createTokenWatchButton: (React, tools) => { made.push(tools); return function TokenWatchButton({token}) { return React.createElement('watch-button', {token}); }; }};
  };
  return {asked, made, importModule};
}

test('a token page fetches the Watch button once it has drawn and mounts it beside the ID, handed what the page read with the real symbol and name', async () => {
  const stub = stubWatch(), storage = memoryStorage();
  const strange = {...MVMNT, symbol: ' MV​MNT ', name: 'Movement\u0007 of a very long name that goes on and on and on past what any list keeps of it'};
  const api = mvmntApi({extra: [strange]});
  const made = view('token', {params: {id: 'lp_mvmnt_764612'}, api, importModule: stub.importModule, storage});
  made.render();
  assert.deepEqual(stub.asked, [], 'nothing is fetched before the page has drawn the token');
  await flush(); made.render(); await flush(); made.render(); await flush(); made.render(); await flush();
  const tree = made.render();
  assert.deepEqual(stub.asked, ['./wallets-views.mjs']);
  assert.equal(stub.made.length, 1);
  assert.equal(stub.made[0].storage, storage);
  assert.equal(stub.made[0].network, 'mainnet');
  const buttons = all(tree, node => node.type === 'watch-button');
  assert.equal(buttons.length, 1);
  // Beside the token's ID and its copy button, in the record header, as on a wallet's page.
  const identity = all(all(tree, node => node.type === 'header')[0], cls('record-identity'))[0];
  assert.equal(all(identity, node => node.type === 'watch-button').length, 1);
  assert.deepEqual(buttons[0].props.token, {token_id: 'lp_mvmnt_764612', symbol: strange.symbol, name: strange.name, decimals: 9,
    current_supply: String(E18), holder_count: 3, stale: false,
    price: {pool: 'lp_mvmnt_764612_xrs_pool', quote: 'xrs_native', rt: MVMNT_POOL.reserve_a, rq: MVMNT_POOL.reserve_b}});
  // Drawing again never fetches it again.
  for (let round = 0; round < 3; round++) { made.render(); await flush(); }
  assert.deepEqual(stub.asked, ['./wallets-views.mjs']);
  made.unmount();
});

test('the Watch button is drawn on Testnet too, and not at all for a token the page could not read, or when its module fails', async () => {
  const testnet = stubWatch();
  let made = await settle('token', {params: {id: 'xeris_usdc'}, network: 'testnet', api: fakeApi({network: 'testnet'}), importModule: testnet.importModule, storage: memoryStorage()});
  assert.equal(all(made.tree, node => node.type === 'watch-button').length, 1);
  assert.equal(testnet.made[0].network, 'testnet');
  made.unmount();
  for (const id of ['no_such_token', 'spaced id 0']) {
    const stub = stubWatch();
    made = await settle('token', {params: {id}, importModule: stub.importModule, storage: memoryStorage()});
    assert.deepEqual(stub.asked, [], id);
    assert.equal(all(made.tree, node => node.type === 'watch-button').length, 0);
    made.unmount();
  }
  const failing = [];
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), storage: memoryStorage(),
    importModule: async specifier => { failing.push(specifier); throw new Error('offline'); }});
  for (let round = 0; round < 3; round++) { made.render(); await flush(); }
  const tree = made.render();
  assert.deepEqual(failing, ['./wallets-views.mjs'], 'asked once, never again in a loop');
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Token MVMNT');
  assert.equal(all(all(tree, cls('record-identity'))[0], node => node.type === 'button').length, 1, 'only the copy button');
  made.unmount();
  // Without importModule (a page made without the page tools) there is no button and nothing is fetched.
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi()});
  assert.equal(all(made.tree, node => node.type === 'watch-button').length, 0);
  made.unmount();
});

test('the real Watch button on a token page keeps the token in this browser, for "Tokens you watch"', async () => {
  const storage = memoryStorage();
  const importModule = specifier => import(new URL('../src/' + specifier.replace(/^\.\//, ''), import.meta.url).href);
  const made = view('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), importModule, storage});
  const settleAll = async () => { for (let round = 0; round < 6; round++) { made.render(); await flush(); } return made.render(); };
  let tree = await settleAll();
  let button = all(tree, cls('watch-toggle'))[0];
  assert.ok(button, 'the toggle is drawn');
  assert.equal(button.props['aria-pressed'], false);
  assert.equal(words(button), 'Watch');
  button.props.onClick();
  tree = await settleAll();
  button = all(tree, cls('watch-toggle'))[0];
  assert.equal(button.props['aria-pressed'], true);
  assert.equal(words(button), 'Watching');
  const kept = JSON.parse(storage.map.get('xeris:explorer:tokenwatch:v2:mainnet'));
  assert.deepEqual(kept.items.map(item => [item.token_id, item.symbol, item.name, item.decimals, item.now.supply, item.now.holders]),
    [['lp_mvmnt_764612', 'MVMNT', 'Movement', 9, String(E18), 3]]);
  made.unmount();
});

// ---- Counts the archive stops at 1,000, in the reader's digits --------------------------------

test('"more than 1,000" is written with the reader\'s own grouping, on the pools, shared-symbol and maker lines', async () => {
  setNumberLocale('de-DE');
  try {
    const history = fakeHistory({answers: {tokenRecord: mvmntRecord({pool_count: 1001, same_symbol_count: 1001, maker_count: 1001})}});
    const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history, PoolChart: () => null});
    assert.equal(words(all(tree, cls('market-section-lede')).find(node => /^Pools:/.test(words(node)))), 'Pools: more than 1.000. Showing the 20 largest.');
    assert.ok(links(tree).some(item => item.to === '/tokens?q=MVMNT' && item.text === 'Other tokens with this symbol: more than 1.000'));
    assert.ok(links(tree).some(item => item.to === '/tokens?maker=' + CREATOR && item.text === 'Tokens made by this wallet: more than 1.000'));
    assert.doesNotMatch(words(tree), /more than 1,000/);
    unmount();
  } finally { setNumberLocale('en-US'); }
});

// ---- Rows of the archive whose ID no route can carry --------------------------------------------

const ODD = archiveRow({token_id: 'odd id 7', name: 'Odd One', symbol: 'ODD', decimals: 9, current_supply: 1000000000, max_supply: 1000000000,
  mint_authority: CREATOR, created_slot: 90001}, {odd_id: true});
const SQUAT = archiveRow({token_id: 'xeris_usdb~squat', name: 'Squat', symbol: 'ODD', decimals: 6, current_supply: 5, max_supply: 5,
  mint_authority: CREATOR, created_slot: 90002}, {odd_id: true});
/** The row of a token table whose ID cell shows `id`, and every link to a token's page in a tree. */
const rowOf = (tree, id) => all(tree, node => node.type === 'tr').find(row => all(row, node => node.type === 'code').some(code => words(code) === id || code.props?.title === id));
const tokenLinks = tree => links(tree).filter(item => item.to.startsWith('/token/'));

test('an archive row with an odd ID is written out and never linked, in every order of All tokens and in a maker\'s list', async () => {
  for (const [search, method] of [['', 'tokensByReceivers'], ['?order=newest', 'tokensNewest'], ['?maker=' + CREATOR, 'tokensByMaker']]) {
    forgetTrails();
    const history = fakeHistory({answers: {[method]: envelope({data: [archiveRow(bulkRow(3)), ODD, SQUAT], swept_through_slot: 212000})}});
    const {tree, api, unmount} = await settle('tokens', {history, search});
    for (const odd of [ODD, SQUAT]) {
      const row = rowOf(tree, odd.token_id);
      assert.ok(row, search + ': ' + odd.token_id + ' is listed');
      assert.match(words(row), new RegExp('^ODD' + odd.name));
      assert.deepEqual(tokenLinks(row), [], search + ': not linked');
      assert.equal(words(all(row, cls('is-odd'))[0]), odd.token_id, 'its ID is written out whole');
      for (const cell of all(row, node => node.type === 'td')) assert.ok(cell.props['data-label']);
    }
    assert.equal(tokenLinks(rowOf(tree, 'lp_n0000003')).length, 2, 'a usual ID stays linked');
    assert.ok(!api.calls.some(call => call[0] === 'token' && /odd|~/.test(call[1])), 'never read');
    unmount();
  }
  // The flag alone is enough: a row the archive marks odd is not linked whatever its ID looks like.
  forgetTrails();
  const flagged = archiveRow(bulkRow(4), {odd_id: true});
  const {tree, unmount} = await settle('tokens', {history: fakeHistory({answers: {tokensByReceivers: envelope({data: [flagged]})}})});
  assert.ok(rowOf(tree, 'lp_n0000004'));
  assert.deepEqual(tokenLinks(rowOf(tree, 'lp_n0000004')), []);
  unmount();
});

test('a Mainnet search that finds odd IDs shows them unlinked, never opens one, and counts them among the tokens sharing the symbol', async () => {
  for (const q of ['odd id 7', 'ODD']) {
    const navigated = [];
    const history = fakeHistory({answers: {tokenSearch: envelope({data: [ODD, SQUAT, archiveRow(bulkRow(6), {symbol: 'ODD'})]})}});
    const {tree, api, unmount} = await settle('tokens', {history, search: '?q=' + encodeURIComponent(q), navigate: (...args) => navigated.push(args)});
    assert.deepEqual(navigated, [], q + ': nothing is opened');
    // 'ODD' is ID-shaped and is tried as an ID first; an odd ID is never read.
    assert.deepEqual(api.calls.filter(call => call[0] === 'token').map(call => call[1]), q === 'ODD' ? ['ODD'] : [], q);
    for (const odd of [ODD, SQUAT]) assert.deepEqual(tokenLinks(rowOf(tree, odd.token_id)), []);
    if (q === 'ODD') assert.match(words(tree), /Tokens with this symbol: 3Only the ID tells them apart/);
    unmount();
  }
});

test('a Testnet search never opens a row its filter marks as one no route can carry, even when its ID is the text searched', async () => {
  const navigated = [];
  const flagged = {...bulkRow(8), odd_id: true};
  const api = fakeApi({network: 'testnet', overrides: {searchTokens: async () => ({rows: [flagged], more: false, total: 64000})}});
  const {tree, unmount} = await settle('tokens', {network: 'testnet', api, search: '?q=' + flagged.token_id, navigate: (...args) => navigated.push(args)});
  assert.deepEqual(navigated, []);
  assert.ok(rowOf(tree, flagged.token_id));
  assert.deepEqual(tokenLinks(rowOf(tree, flagged.token_id)), []);
  unmount();
});

// ---- The date a token was made, in the lists --------------------------------------------------

test('a list row with the archive\'s creation time shows its date in the reader\'s language and time zone; a row without one shows its block only', async () => {
  const made = Date.UTC(2026, 10, 20, 23, 30);
  const dated = archiveRow(bulkRow(3), {created_time_ms: made}), undated = archiveRow(bulkRow(4), {created_time_ms: null});
  const cases = [['', 'tokensByReceivers'], ['?order=newest', 'tokensNewest'], ['?maker=' + CREATOR, 'tokensByMaker'], ['?q=Moon', 'tokenSearch']];
  for (const locale of ['en-US', 'de-DE']) {
    setTimeLocale(locale);
    try {
      for (const [search, method] of cases) {
        forgetTrails();
        const history = fakeHistory({answers: {[method]: envelope({data: [dated, undated]})}});
        const {tree, unmount} = await settle('tokens', {history, search});
        const cell = row => all(rowOf(tree, row.token_id), node => node.type === 'td').find(td => td.props['data-label'] === 'Created');
        const time = all(cell(dated), node => node.type === 'time')[0];
        assert.ok(time, search + ': a date');
        assert.equal(time.props.dateTime, new Date(made).toISOString());
        assert.equal(words(time), formatDateTime(made), 'the site\'s own date writer, in the reader\'s language and time zone');
        assert.equal(words(cell(dated)), 'Block 300,003' + formatDateTime(made));
        assert.equal(words(cell(undated)), 'Block 300,004', search + ': no date where the archive has none');
        assert.equal(all(cell(undated), node => node.type === 'time').length, 0);
        unmount();
      }
    } finally { setTimeLocale('en-US'); }
  }
  assert.notEqual(formatDateTime(made, {locale: 'de-DE'}), formatDateTime(made, {locale: 'en-US'}));
});

// ---- IDs that cannot be shown as they are -------------------------------------------------------

const BROKEN = '\uD800abc', LONG = 'l'.repeat(257);

test('an archive row whose ID is broken text or longer than 256 characters is left out of every list and of a search; the others stay', async () => {
  const cases = [['', 'tokensByReceivers'], ['?order=newest', 'tokensNewest'], ['?maker=' + CREATOR, 'tokensByMaker'], ['?q=Moon', 'tokenSearch']];
  for (const [search, method] of cases) {
    forgetTrails();
    const rows = [archiveRow({...bulkRow(5), token_id: BROKEN}), archiveRow(bulkRow(3)), archiveRow({...bulkRow(6), token_id: LONG})];
    const history = fakeHistory({answers: {[method]: envelope({data: rows})}});
    const {tree, unmount} = await settle('tokens', {history, search});
    assert.ok(rowOf(tree, 'lp_n0000003'), search + ': a usual row is drawn');
    assert.doesNotMatch(words(tree), /Moon Cat 5|Moon Cat 6/, search + ': the broken and the long one are not');
    unmount();
  }
});

test('a Testnet search draws a row whose ID is broken text or longer than 256 characters written out and unlinked, as All tokens does', async () => {
  const rows = [{...bulkRow(5), token_id: BROKEN}, bulkRow(3), {...bulkRow(6), token_id: LONG}];
  const api = fakeApi({network: 'testnet', overrides: {searchTokens: async () => ({rows, more: false, total: 64000})}});
  const {tree, unmount} = await settle('tokens', {network: 'testnet', api, search: '?q=Moon'});
  for (const id of [BROKEN, LONG]) {
    const row = rowOf(tree, id);
    assert.ok(row, id.length + ': drawn');
    assert.deepEqual(tokenLinks(row), [], id.length + ': unlinked');
  }
  assert.ok(rowOf(tree, 'lp_n0000003'));
  unmount();
});

// ---- What this browser keeps of the archive's gate, and where "Order" is offered -----------------

// A storage whose every call throws (memoryStorage above is one that works).
const brokenStorage = {getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); }};
const ROUTES_KEY = 'xeris:explorer:token-routes:v1:mainnet';
const seenRecord = at => JSON.stringify({version: 1, network: 'mainnet', at});
/** A history client whose gate answers `late` milliseconds after it is asked. */
function lateHistory(late, options) {
  const history = fakeHistory(options), asked = history.tokenRoutesAvailable;
  history.tokenRoutesAvailable = () => new Promise(resolve => setTimeout(() => resolve(asked()), late));
  return history;
}
async function settleAfter(ms, options) {
  const made = view('tokens', options);
  made.render(); await flush(); made.render();
  await new Promise(resolve => setTimeout(resolve, ms));
  await flush(); made.render(); await flush(); made.render(); await flush();
  return {...made, tree: made.render()};
}

test('what this browser saw of the archive\'s token routes is one small record per network, trusted for 7 days and checked in full', () => {
  const now = Date.UTC(2026, 11, 1);
  let storage = memoryStorage();
  assert.equal(routesSeenAt(storage, 'mainnet', now), null);
  noteRoutes(storage, 'mainnet', true, now);
  assert.deepEqual(JSON.parse(storage.map.get(ROUTES_KEY)), {version: 1, network: 'mainnet', at: now});
  assert.equal(routesSeenAt(storage, 'mainnet', now + 1000), now);
  assert.equal(routesSeenAt(storage, 'testnet', now), null, 'each network keeps its own');
  noteRoutes(storage, 'mainnet', true, now + 3_600_000);
  assert.equal(JSON.parse(storage.map.get(ROUTES_KEY)).at, now, 'not written again within a day');
  assert.equal(routesSeenAt(storage, 'mainnet', now + ROUTES_MEMORY_MS - 1), now);
  assert.equal(routesSeenAt(storage, 'mainnet', now + ROUTES_MEMORY_MS), null, 'older than 7 days');
  assert.equal(storage.map.has(ROUTES_KEY), false, 'and dropped');
  for (const kept of [seenRecord(now + 3_600_000), JSON.stringify({version: 2, network: 'mainnet', at: now}), JSON.stringify({version: 1, network: 'testnet', at: now}),
    JSON.stringify({version: 1, network: 'mainnet', at: now, open: true}), JSON.stringify({version: 1, network: 'mainnet', at: String(now)}), '[1]', 'true', '{', 'x'.repeat(300)]) {
    storage = memoryStorage({[ROUTES_KEY]: kept});
    assert.equal(routesSeenAt(storage, 'mainnet', now), null, kept.slice(0, 60));
    assert.equal(storage.map.has(ROUTES_KEY), false, 'a record that is not one is removed');
  }
  storage = memoryStorage({[ROUTES_KEY]: seenRecord(now)});
  noteRoutes(storage, 'mainnet', false, now);
  assert.equal(storage.map.has(ROUTES_KEY), false, 'an archive with no token routes forgets it');
  assert.equal(routesSeenAt(brokenStorage, 'mainnet', now), null);
  assert.doesNotThrow(() => noteRoutes(brokenStorage, 'mainnet', true, now));
  assert.equal(routesSeenAt(null, 'mainnet', now), null);
  assert.equal(ROUTES_MEMORY_WAIT_MS, 2500);
});

test('a browser that has seen the archive\'s token routes waits for them as long as for names, so its first page is the archive\'s order', async () => {
  forgetTrails();
  const answers = {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3), {receivers_confirmed: 40})], counted_through_slot: TIP})};
  const storage = memoryStorage({[ROUTES_KEY]: seenRecord(Date.now() - 2 * 86_400_000)});
  const history = lateHistory(ROUTES_WAIT_MS + 150, {answers});
  const made = await settleAfter(ROUTES_WAIT_MS + 400, {history, storage});
  assert.deepEqual(history.asked(), [['tokensByReceivers', null]]);
  assert.match(words(all(tokenTables(made.tree)[1], node => node.type === 'tr')[1]), /^T3Moon Cat 3lp_n0000003/, 'the archive\'s order');
  const selects = all(all(made.tree, node => node.type === 'form')[0], node => node.type === 'select');
  assert.equal(selects[0].props.value, 'receivers');
  made.unmount();
  // Without the record the list waits ROUTES_WAIT_MS as today, draws the node's order, and keeps what the archive said.
  forgetTrails();
  const fresh = memoryStorage();
  const first = lateHistory(ROUTES_WAIT_MS + 150, {answers});
  const today = await settleAfter(ROUTES_WAIT_MS + 400, {history: first, storage: fresh});
  assert.deepEqual(first.asked(), []);
  assert.match(words(all(tokenTables(today.tree)[1], node => node.type === 'tr')[1]), /^T0Moon Cat 0lp_n0000000/);
  assert.ok(routesSeenAt(fresh, 'mainnet', Date.now()) !== null, 'the next visit waits for the archive');
  today.unmount();
  // An archive that says it has no token routes drops the record.
  const closed = await settle('tokens', {history: fakeHistory({open: false}), storage});
  assert.equal(storage.map.has(ROUTES_KEY), false);
  closed.unmount();
});

test('only the archive\'s own "no" forgets that it serves token routes: a coverage read that fails, or a kept copy, does not', async () => {
  for (const coverage of ['failed', 'kept']) {
    forgetTrails();
    const at = Date.now() - 2 * 86_400_000;
    const storage = memoryStorage({[ROUTES_KEY]: seenRecord(at)});
    const made = await settle('tokens', {history: fakeHistory({open: false, coverage}), storage});
    assert.equal(routesSeenAt(storage, 'mainnet', Date.now()), at, coverage + ': kept');
    made.unmount();
  }
  // A failed read first, then the archive answers yes later in the same visit (the same page tools): the record is written.
  forgetTrails();
  const storage = memoryStorage();
  const history = fakeHistory({open: false, coverage: 'failed', answers: {tokenSearch: envelope({data: []})}});
  const harness = createReact(), h = harness.React.createElement;
  let search = '';
  const views = createTokenViews(harness.React, {Link: 'Link', api: fakeApi(), kit: fakeKit(h, {price: true}), network: 'mainnet', history, storage,
    useParams: () => ({}), useLocation: () => ({search}), useNavigate: () => () => {}});
  const draw = async () => { const element = h(views.TokensView, {}); for (let i = 0; i < 4; i++) { harness.render(element); await flush(); } };
  await draw();
  assert.equal(storage.map.has(ROUTES_KEY), false);
  harness.unmount();
  history.tokenRoutesAvailable = async () => true;
  search = '?q=Moon';
  await draw();
  assert.ok(routesSeenAt(storage, 'mainnet', Date.now()) !== null, 'a later yes is kept');
  harness.unmount();
});

test('storage that throws, or none, leaves the Tokens list as today: a gate slower than ROUTES_WAIT_MS gives the node\'s order', async () => {
  for (const storage of [brokenStorage, undefined]) {
    forgetTrails();
    const history = lateHistory(ROUTES_WAIT_MS + 150, {answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}});
    const made = await settleAfter(ROUTES_WAIT_MS + 400, {history, storage});
    assert.deepEqual(history.asked(), []);
    assert.match(words(all(tokenTables(made.tree)[1], node => node.type === 'tr')[1]), /^T0Moon Cat 0lp_n0000000/);
    made.unmount();
  }
});

test('"Order" is offered only above All tokens: never above search results, the Xeris list or a maker\'s tokens', async () => {
  const answers = {tokenSearch: envelope({data: [archiveRow(bulkRow(3))], swept_through_slot: TIP, cycle_started_slot: TIP}),
    tokensByMaker: envelope({data: [archiveRow(bulkRow(4))], swept_through_slot: TIP, cycle_started_slot: TIP})};
  for (const search of ['?q=Moon', '?show=list', '?maker=' + CREATOR]) {
    forgetTrails();
    const {tree, unmount} = await settle('tokens', {history: fakeHistory({answers}), search});
    const form = all(tree, node => node.type === 'form')[0];
    assert.deepEqual(all(form, node => node.type === 'option').map(words), ['All tokens', 'Tokens on the Xeris list'], search);
    assert.doesNotMatch(words(form), /In order of token ID/, search);
    unmount();
  }
  const {tree, unmount} = await settle('tokens', {history: fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}})});
  assert.equal(all(all(tree, node => node.type === 'form')[0], node => node.type === 'select').length, 2);
  unmount();
});

// ---- Search results: the Xeris list's tokens first -------------------------------------------

test('a Mainnet search for a reserved word lists the network\'s own token above every copy, in the archive\'s order otherwise', async () => {
  const fake = archiveRow({token_id: 'fake_xrs', name: 'XRS', symbol: 'XRS', decimals: 9, current_supply: '700000000000000000', max_supply: '700000000000000000',
    mint_authority: OTHER, created_slot: 900});
  const cyrillic = archiveRow({token_id: 'cyr_xusdc', name: 'Xeris USD Coin', symbol: 'хUSDC', decimals: 6, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 901});
  const copy = archiveRow({token_id: 'copy_xusdc', name: 'Xeris USD Coin', symbol: 'xUSDC', decimals: 6, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 902});
  const other = archiveRow(bulkRow(7));
  for (const [q, data, first] of [['XRS', [fake, other, archiveRow(NETWORK[1])], 'xrs_native'], ['usdc', [cyrillic, other, archiveRow(NETWORK[0]), copy], 'xeris_usdc'],
    ['xeris usd', [copy, archiveRow(NETWORK[0])], 'xeris_usdc']]) {
    const history = fakeHistory({answers: {tokenSearch: envelope({data, cycle_started_slot: TIP})}});
    const {tree, api, unmount} = await settle('tokens', {history, search: '?q=' + encodeURIComponent(q)});
    const ids = all(tokenTables(tree)[0], node => node.type === 'tr').slice(1).map(row => all(row, node => node.type === 'code')[0]?.props.title);
    assert.equal(ids[0], first, q);
    assert.equal(ids.length, data.length, q + ': every row once');
    // The rest keep the archive's order.
    assert.deepEqual(ids.slice(1), data.map(row => row.token_id).filter(id => id !== first), q);
    // An ID-shaped text is tried as an ID first, as before; the network token in the answer is not read again.
    assert.deepEqual(api.calls.filter(call => call[0] === 'token' && call[1] !== q), [], q);
    unmount();
  }
});

test('a Mainnet search whose answer holds only copies of a network token reads that token once and lists it first', async () => {
  const copies = Array.from({length: 25}, (_, index) => archiveRow({token_id: 'usdc_copy_' + index, name: 'USDC ' + index, symbol: 'USDC', decimals: 6,
    current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 900 + index}));
  const history = fakeHistory({answers: {tokenSearch: envelope({data: copies, more: true, cycle_started_slot: TIP})}});
  const {tree, api, unmount} = await settle('tokens', {history, search: '?q=usdc'});
  const rows = all(tokenTables(tree)[0], node => node.type === 'tr').slice(1).map(words);
  assert.equal(rows.length, PAGE_SIZE);
  assert.match(rows[0], /^xUSDCXeris USD CoinMade by the Xeris networkxeris_usdc/);
  assert.match(rows[1], /usdc_copy_0/);
  assert.deepEqual(api.calls.filter(call => call[0] === 'token'), [['token', 'usdc'], ['token', 'xeris_usdc']], 'the text tried as an ID, then the one token it copies');
  unmount();
  // Without the archive's search nothing more is read than before.
  const closed = await settle('tokens', {history: fakeHistory({open: false}), search: '?q=usdc'});
  assert.deepEqual(closed.api.calls.filter(call => call[0] === 'token'), [['token', 'usdc']]);
  closed.unmount();
});

// ---- What the token page claims from copies kept from an earlier visit ----------------------------

test('pool reserves kept from an earlier visit are shown in the table, but never counted for "In pools", the top-10 line or the whole list', async () => {
  const pool = goodPool('good_pool', 'xrs_native', '300', '5000000000000');
  for (const kept of [false, true]) {
    const api = fakeApi({extra: [GOOD], holders: goodHolders, pools: [pool]});
    const page = api.page;
    api.page = async (kind, options) => { const answer = await page(kind, options); return kind === 'pools' && kept ? {...answer, stale: true} : answer; };
    const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api, history: fakeHistory({answers: {tokenRecord: goodRecord([pool])}})});
    const table = all(tree, node => node.type === 'table' && cls('market-pool-table')(node))[0];
    assert.match(words(table), /300 GOOD/, 'the table keeps showing the pool');
    if (kept) assert.doesNotMatch(words(tree), /In pools:|Largest 10 wallets/);
    else assert.match(words(tree), /In pools: 30% of the total supply\..*Largest 10 wallets: 64% of the total supply\. In pools: 30%\./);
    unmount();
  }
});

// ---- The Xeris list's mark on archive rows ----------------------------------------------------

const listColumn = (tree, id) => {
  const row = all(tokenTables(tree).at(-1), node => node.type === 'tr').find(tr => all(tr, node => node.type === 'code').some(code => code.props.title === id));
  return words(all(row, node => node.type === 'td' && node.props['data-label'] === 'Xeris list')[0]);
};

test('an archive row without the block it was read at never earns the Xeris list\'s mark, in a list or a search', async () => {
  const {read_at_slot: _dropped, ...bare} = archiveRow(NETWORK[0]);
  for (const [method, search] of [['tokensByReceivers', ''], ['tokensNewest', '?order=newest'], ['tokenSearch', '?q=Xeris%20USD']]) {
    forgetTrails();
    const history = fakeHistory({answers: {[method]: envelope({data: [bare], cycle_started_slot: TIP})}});
    const {tree, unmount} = await settle('tokens', {history, search});
    assert.equal(listColumn(tree, 'xeris_usdc'), '', method);
    unmount();
  }
});

test('on a page reached by an archive cursor the mark is measured against the archive\'s tip now, not the cursor\'s', async () => {
  // Page 2 of Newest first: the cursor's tip is older than the registry generation the rows come from.
  const cursorTip = TIP - 10;
  const answer = rows => ({coverage: {tip: {slot: TIP}}, snapshot_tip: {slot: cursorTip, hash: 'b'.repeat(64)}, next: null, cycle_started_slot: cursorTip, data: rows});
  forgetTrails();
  let history = fakeHistory({answers: {tokensNewest: answer([archiveRow(NETWORK[0], {read_at_slot: TIP - 1}), archiveRow(NETWORK[1], {read_at_slot: TIP - 1})])}});
  let made = await settle('tokens', {history, search: '?order=newest&cursor=PAGE2'});
  assert.deepEqual(history.asked(), [['tokensNewest', 'PAGE2']]);
  assert.equal(listColumn(made.tree, 'xeris_usdc'), 'Made by the Xeris network');
  assert.equal(listColumn(made.tree, 'xrs_native'), 'Made by the Xeris network');
  made.unmount();
  // A row read longer ago than the mark allows still loses it.
  forgetTrails();
  history = fakeHistory({answers: {tokensNewest: answer([archiveRow(NETWORK[0], {read_at_slot: TIP - 5000})])}});
  made = await settle('tokens', {history, search: '?order=newest&cursor=PAGE2'});
  assert.equal(listColumn(made.tree, 'xeris_usdc'), '');
  made.unmount();
});

test('a copy of the token\'s archive record kept from an earlier visit is never the whole list of pools, and gives no counts', async () => {
  const old = goodPool('good_pool', 'xrs_native', '300', '5000000000000'), added = goodPool('good_new_pool', 'xrs_native', '100', '1000000000000');
  const record = stale => {
    const answer = goodRecord([old], {activity: {mint_sum_raw: '1000'}, maker_count: 4, same_symbol_count: 2});
    return stale ? {...answer, coverage: {...answer.coverage, stale: true, snapshot_age_ms: 259_200_000}} : answer;
  };
  for (const stale of [false, true]) {
    // The node's first page of pools holds a pool made since the record was read.
    const api = fakeApi({extra: [GOOD], holders: goodHolders, pools: [old, added]});
    const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api, history: fakeHistory({answers: {tokenRecord: record(stale)}})});
    const titles = all(tree, cls('market-section-title')).map(words);
    const table = words(all(tree, node => node.type === 'table' && cls('market-pool-table')(node))[0]);
    assert.match(table, /good_pool/, String(stale));
    assert.match(table, /good_new_pool/, stale + ': the pool the node found is shown');
    assert.ok(titles.includes('Pools found'), stale + ': not the whole list');
    assert.ok(!titles.includes('Pools'));
    assert.doesNotMatch(words(tree), /In pools:|Largest 10 wallets/);
    if (stale) assert.doesNotMatch(words(tree), /Lifetime issued|Tokens made by this wallet|Other tokens with this symbol/);
    else assert.match(words(tree), /Other tokens with this symbol: 2.*Tokens made by this wallet: 4.*Lifetime issued1,000 GOOD/);
    unmount();
  }
  // The same kept copy with no pool it lacks is still not taken as whole.
  const api = fakeApi({extra: [GOOD], holders: goodHolders, pools: [old]});
  const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api, history: fakeHistory({answers: {tokenRecord: record(true)}})});
  assert.ok(all(tree, cls('market-section-title')).map(words).includes('Pools found'));
  assert.doesNotMatch(words(tree), /In pools:/);
  unmount();
});

test('"Tokens counted up to block N" names the block the archive\'s registry is known to hold every token up to', async () => {
  // The last complete sweep started at 212,000 and ended at 212,950; the archive's moves are counted to 212,990.
  const bounds = {swept_through_slot: 212950, cycle_started_slot: 212000, counted_through_slot: 212990};
  for (const [method, search] of [['tokensNewest', '?order=newest'], ['tokensByReceivers', ''], ['tokensByMaker', '?maker=' + CREATOR]]) {
    forgetTrails();
    const history = fakeHistory({answers: {[method]: envelope({data: [archiveRow(bulkRow(3))], ...bounds})}});
    const {tree, unmount} = await settle('tokens', {history, search});
    assert.match(words(tree), /Tokens counted up to block 212,000\./, method);
    unmount();
  }
  // The moves bound the order of most receiving wallets when they are counted less far than the registry.
  forgetTrails();
  let made = await settle('tokens', {history: fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))], ...bounds, counted_through_slot: 211500})}})});
  assert.match(words(made.tree), /Tokens counted up to block 211,500\./);
  made.unmount();
  made = await settle('tokens', {history: fakeHistory({answers: {tokenSearch: envelope({data: [], ...bounds})}}), search: '?q=Pepe'});
  assert.match(words(made.tree), /No matching tokensTokens counted up to block 212,000\. A token made since then may not be counted yet\./);
  made.unmount();
  // A page reached by a cursor lists no token made after the cursor's tip.
  forgetTrails();
  made = await settle('tokens', {history: fakeHistory({answers: {tokensNewest: {...envelope({data: [archiveRow(bulkRow(3))], ...bounds}), snapshot_tip: {slot: 211900, hash: 'c'.repeat(64)}}}}),
    search: '?order=newest&cursor=PAGE2'});
  assert.match(words(made.tree), /Tokens counted up to block 211,900\./);
  made.unmount();
  // An answer that does not say where its sweep started gives no such line.
  made = await settle('tokens', {history: fakeHistory({answers: {tokensNewest: envelope({data: [archiveRow(bulkRow(3))], swept_through_slot: 212950})}}), search: '?order=newest'});
  assert.doesNotMatch(words(made.tree), /Tokens counted up to/);
  made.unmount();
});

test('the token page\'s price chart names both sides by the pool table\'s rule: a copy carries its ID', async () => {
  const pool = goodPool('good_pool', 'xrs_native', '300', '5000000000000');
  for (const [symbol, base] of [['GOOD', 'GOOD'], ['XRS', 'XRS good_tok']]) {
    const charts = [];
    const api = fakeApi({extra: [{...GOOD, symbol}], holders: goodHolders, pools: [pool]});
    const record = envelope({data: {token: archiveRow({...GOOD, symbol}), pools: [{...pool, quote_token: 'xrs_native', read_at_slot: TIP - 2}], pool_count: 1, pools_complete: true}});
    const {unmount} = await settle('token', {params: {id: 'good_tok'}, api, history: fakeHistory({answers: {tokenRecord: record}}),
      PoolChart: props => { charts.push(props); return null; }});
    assert.deepEqual(charts.at(-1).names, {base, quote: 'wXRS'}, symbol);
    unmount();
  }
});

// ---- Deadlines, kept copies, hidden pages and refused cursors ------------------------------------

const never = () => new Promise(() => {});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** The `archive` seam the token page hands api.tokenMeta(), from a token page drawn with `history`. */
async function namesSeam(history, {storage} = {}) {
  const seen = [];
  const api = mvmntApi({overrides: {async tokenMeta(ids, options) { seen.push(options); return new Map(); }}});
  const made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api, history, storage, PoolChart: () => null});
  made.unmount();
  return seen.find(options => typeof options?.archive === 'function')?.archive;
}

test('names the archive does not answer are handed to the node within ARCHIVE_META_WAIT_MS', async () => {
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMeta: () => never()}});
  history.tokenRoutesKnown = () => true;
  const archive = await namesSeam(history);
  const started = Date.now();
  assert.equal(await archive(['a_tok']), null);
  const took = Date.now() - started;
  assert.ok(took >= ROUTES_MEMORY_WAIT_MS - 50 && took < ROUTES_MEMORY_WAIT_MS + 500, String(took));
  assert.ok(history.calls.some(call => call[0] === 'tokenMeta'));
});

test('one names lookup has one deadline: a later group of 25 IDs gets only what is left of it, so the node is asked within ARCHIVE_META_WAIT_MS', async () => {
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMeta: () => never()}});
  history.tokenRoutesKnown = () => true;
  const archive = await namesSeam(history);
  // As the API asks for 30 IDs: one read per 25, one after another, then the node.
  const ids = Array.from({length: 30}, (_, index) => `t${index}_tok`);
  const started = Date.now();
  for (let at = 0; at < ids.length; at += 25) assert.equal(await archive(ids.slice(at, at + 25)), null);
  const took = Date.now() - started;
  assert.ok(took < ROUTES_MEMORY_WAIT_MS + 500, String(took));
});

test('a browser that has seen the archive serve token routes waits for a slow gate and its names together no longer than ARCHIVE_META_WAIT_MS', async () => {
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMeta: () => never()}});
  const archive = await namesSeam(history, {storage: memoryStorage({[ROUTES_KEY]: seenRecord(Date.now())})});
  // From now on the gate answers yes just inside the wait for it (each asker shares the one answer, as the client's).
  let gate = null;
  history.tokenRoutesAvailable = () => gate ??= sleep(ROUTES_MEMORY_WAIT_MS - 100).then(() => true);
  const started = Date.now();
  assert.equal(await archive(['a_tok']), null);
  const took = Date.now() - started;
  assert.ok(took < ROUTES_MEMORY_WAIT_MS + 500, String(took));
  assert.ok(history.calls.some(call => call[0] === 'tokenMeta'), 'the archive was asked, its answer not waited for past the deadline');
});

test('a link the archive gave waits for a gate that never answers no longer than ROUTES_MEMORY_WAIT_MS, and the archive\'s list and gate together no longer than that', async () => {
  forgetTrails();
  const history = fakeHistory({answers: {tokensNewest: envelope({data: [archiveRow(bulkRow(3))]})}});
  history.tokenRoutesAvailable = never;
  let made = await settleAfter(ROUTES_MEMORY_WAIT_MS + 200, {history, search: '?order=newest'});
  assert.match(words(all(tokenTables(made.tree)[1], node => node.type === 'tr')[1]), /^T0Moon Cat 0lp_n0000000/);
  made.unmount();
  // A gate that says yes just inside the wait, and a list that never answers: the node's list by the same deadline.
  forgetTrails();
  const slow = fakeHistory({answers: {tokensNewest: () => never()}});
  slow.tokenRoutesAvailable = () => sleep(ROUTES_MEMORY_WAIT_MS - 300).then(() => true);
  made = await settleAfter(ROUTES_MEMORY_WAIT_MS + 200, {history: slow, search: '?order=newest'});
  assert.match(words(all(tokenTables(made.tree)[1], node => node.type === 'tr')[1]), /^T0Moon Cat 0lp_n0000000/);
  made.unmount();
});

test('names never wait for a gate the client does not know yet, and are never asked of an archive known to have no token routes', async () => {
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMeta: envelope({data: []})}});
  const archive = await namesSeam(history);
  history.calls.length = 0;
  history.tokenRoutesAvailable = never;
  const started = Date.now();
  assert.equal(await archive(['a_tok']), null);
  assert.ok(Date.now() - started < 100, 'the node is asked at once');
  assert.ok(!history.calls.some(call => call[0] === 'tokenMeta'));
  const closed = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMeta: envelope({data: []})}});
  const shut = await namesSeam(closed);
  closed.calls.length = 0;
  closed.tokenRoutesKnown = () => false;
  assert.equal(await shut(['a_tok']), null);
  assert.ok(!closed.calls.some(call => call[0] === 'tokenMeta'));
});

test('names still being counted leave the archive\'s names route alone for a while, and only the rows asked for are kept', async () => {
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMeta: {notReady: {through: 1, tip: 2}}}});
  history.tokenRoutesKnown = () => true;
  const archive = await namesSeam(history);
  const asked = () => history.calls.filter(call => call[0] === 'tokenMeta').length;
  const before = asked();
  assert.equal(await archive(['a_tok']), null);
  assert.equal(await archive(['b_tok']), null);
  assert.equal(asked(), Math.max(before, 1), 'asked at most once in the quiet time');
  const rows = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMeta: envelope({data: [{token_id: 'a_tok', symbol: 'A', name: 'A', decimals: 6}, {token_id: 'x_tok', symbol: 'X', name: 'X', decimals: 6}]})}});
  rows.tokenRoutesKnown = () => true;
  assert.deepEqual((await (await namesSeam(rows))(['a_tok'])).data.map(row => row.token_id), ['a_tok']);
});

test('the Tokens list draws the node\'s order as soon as it answers while the gate is not known and this browser has not seen it open', async () => {
  forgetTrails();
  const history = fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}});
  history.tokenRoutesAvailable = never;
  const made = await settle('tokens', {history});
  const table = tokenTables(made.tree)[1];
  assert.ok(table, 'drawn with no wait');
  assert.match(words(all(table, node => node.type === 'tr')[1]), /^T0Moon Cat 0lp_n0000000/);
  assert.deepEqual(history.asked(), []);
  made.unmount();
  // What the client already knows is used at once: a yes draws the archive's order with no wait for the gate's read.
  forgetTrails();
  const known = fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}});
  known.tokenRoutesAvailable = never;
  known.tokenRoutesKnown = () => true;
  const open = await settle('tokens', {history: known});
  assert.match(words(all(tokenTables(open.tree)[1], node => node.type === 'tr')[1]), /^T3Moon Cat 3lp_n0000003/);
  open.unmount();
  // A client that throws when asked is taken as not knowing: its gate's answer, here in hand first, decides.
  forgetTrails();
  const odd = fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}});
  odd.tokenRoutesKnown = () => { throw new Error('no'); };
  const fine = await settle('tokens', {history: odd});
  assert.match(words(all(tokenTables(fine.tree)[1], node => node.type === 'tr')[1]), /^T3Moon Cat 3lp_n0000003/);
  fine.unmount();
});

test('the archive\'s list is drawn the moment it lands, before the node\'s page, and the lifetime count follows', async () => {
  forgetTrails();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const api = fakeApi();
  const page = api.page;
  api.page = async (kind, options) => { await held; return page(kind, options); };
  const history = fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))], cycle_started_slot: TIP})}});
  history.tokenRoutesKnown = () => true;
  const made = view('tokens', {api, history});
  made.render(); await flush(); made.render(); await flush();
  let tree = made.render();
  assert.match(words(all(tokenTables(tree)[1], node => node.type === 'tr')[1]), /^T3Moon Cat 3lp_n0000003/);
  assert.doesNotMatch(words(tree), /Lifetime tokens created/);
  release();
  await flush(); made.render(); await flush();
  tree = made.render();
  assert.match(words(tree), /Lifetime tokens created: 5,002/);
  made.unmount();
});

test('an archive list or search that does not answer gives way after ROUTES_MEMORY_WAIT_MS: the node\'s list, or search not available', async () => {
  forgetTrails();
  const history = fakeHistory({answers: {tokensByReceivers: () => never(), tokenSearch: () => never()}});
  const made = await settleAfter(ROUTES_MEMORY_WAIT_MS + 200, {history});
  assert.match(words(all(tokenTables(made.tree)[1], node => node.type === 'tr')[1]), /^T0Moon Cat 0lp_n0000000/);
  made.unmount();
  const search = view('tokens', {history, search: '?q=Pepe'});
  search.render(); await flush(); search.render();
  await sleep(ROUTES_MEMORY_WAIT_MS + 200);
  await flush(); search.render(); await flush();
  assert.match(words(search.render()), /Name search is not available right now/);
  search.unmount();
});

test('a search waits at most ROUTES_WAIT_MS for a gate it does not know yet', async () => {
  const history = fakeHistory({answers: {tokenSearch: envelope({data: []})}});
  history.tokenRoutesAvailable = never;
  const made = view('tokens', {history, search: '?q=Pepe'});
  made.render(); await flush(); made.render();
  await sleep(ROUTES_WAIT_MS + 150);
  await flush(); made.render(); await flush();
  assert.match(words(made.render()), /Name search is not available right now/);
  assert.deepEqual(history.asked(), []);
  made.unmount();
});

test('copies of the archive\'s lists kept from an earlier visit are never shown as now: movements, a maker\'s list, the orders and search', async () => {
  const kept = extra => ({...envelope(extra), coverage: {tip: {slot: TIP}, stale: true, snapshot_age_ms: 604_800_000}});
  forgetTrails();
  let made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(),
    history: fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMoves: kept({data: MOVES})}}), PoolChart: () => null});
  assert.equal(all(made.tree, cls('market-moves')).length, 0);
  made.unmount();
  made = await settle('tokens', {history: fakeHistory({answers: {tokensByMaker: kept({data: [archiveRow(bulkRow(4))]})}}), search: '?maker=' + CREATOR});
  assert.match(words(made.tree), /This list is not available right now\./);
  made.unmount();
  forgetTrails();
  made = await settle('tokens', {history: fakeHistory({answers: {tokensByReceivers: kept({data: [archiveRow(bulkRow(3))]})}})});
  assert.match(words(all(tokenTables(made.tree)[1], node => node.type === 'tr')[1]), /^T0Moon Cat 0lp_n0000000/);
  made.unmount();
  made = await settle('tokens', {history: fakeHistory({answers: {tokenSearch: kept({data: [archiveRow(bulkRow(3))]})}}), search: '?q=Moon'});
  assert.match(words(made.tree), /Name search is not available right now/);
  made.unmount();
  // A kept copy of the record draws no chart from then.
  const charts = [];
  const record = mvmntRecord();
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), PoolChart: props => { charts.push(props); return null; },
    history: fakeHistory({answers: {tokenRecord: {...record, coverage: {...record.coverage, stale: true}}}})});
  assert.equal(charts.length, 0);
  made.unmount();
});

/** A stand-in document whose visibility the test sets, and timers the test fires by hand. */
function pageClock() {
  const timers = [], listeners = new Set();
  const doc = {visibilityState: 'visible', addEventListener: (type, run) => { if (type === 'visibilitychange') listeners.add(run); },
    removeEventListener: (type, run) => listeners.delete(run)};
  return {timers, listeners, doc, tools: {document: doc, setTimer: (run, ms) => { const timer = {run, ms}; timers.push(timer); return timer; },
    clearTimer: timer => { timer.cleared = true; }}};
}

test('a part still being counted asks again after 15, 30, 60 then 120 s, and never while the page is hidden', async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(archiveRetryMs), [ARCHIVE_RETRY_MS, 30_000, 60_000, ARCHIVE_RETRY_MAX_MS, ARCHIVE_RETRY_MAX_MS, ARCHIVE_RETRY_MAX_MS]);
  const clock = pageClock();
  const history = fakeHistory({answers: {tokenRecord: null, tokenMoves: {notReady: {through: 1, tip: 2}}}});
  const made = view('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history, tools: clock.tools});
  const turn = async () => { made.render(); await flush(); made.render(); await flush(); made.render(); };
  const moves = () => history.calls.filter(call => call[0] === 'tokenMoves').length;
  await turn();
  assert.equal(moves(), 1);
  assert.deepEqual(clock.timers.map(timer => timer.ms), [15_000]);
  for (const wait of [30_000, 60_000, 120_000]) {
    clock.timers.at(-1).run(); await turn();
    assert.equal(clock.timers.at(-1).ms, wait);
  }
  assert.equal(moves(), 4);
  // Hidden when the timer is due: nothing is asked until the page is shown again.
  clock.doc.visibilityState = 'hidden';
  clock.timers.at(-1).run(); await turn();
  assert.equal(moves(), 4);
  assert.equal(clock.listeners.size, 1);
  clock.doc.visibilityState = 'visible';
  for (const run of [...clock.listeners]) run();
  await turn();
  assert.equal(moves(), 5);
  assert.equal(clock.listeners.size, 0);
  made.unmount();
  // Hidden when the answer lands: no timer at all, only the wait for the page to be shown, which ends with the page.
  const hiddenClock = pageClock();
  hiddenClock.doc.visibilityState = 'hidden';
  const counting = fakeHistory({answers: {tokenRecord: {notReady: {through: 1, tip: 2}}, tokenMoves: {notReady: {through: 1, tip: 2}}}});
  const other = view('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history: counting, tools: hiddenClock.tools});
  other.render(); await flush(); other.render(); await flush();
  assert.equal(hiddenClock.timers.length, 0);
  assert.equal(hiddenClock.listeners.size, 2, 'the record and the movements each wait to be shown');
  other.unmount();
  assert.equal(hiddenClock.listeners.size, 0);
});

test('a later page of movements or of a maker\'s tokens the archive refuses keeps a way back to the first page', async () => {
  forgetTrails();
  const history = fakeHistory({answers: {tokenRecord: mvmntRecord(), tokenMoves: (id, cursor) => cursor === null ? envelope({data: MOVES}) : null,
    tokensByMaker: (maker, cursor) => cursor === null ? envelope({data: [archiveRow(bulkRow(4))]}) : null}});
  let made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history, PoolChart: () => null, search: '?moves=AAAAcut'});
  const section = all(made.tree, cls('market-moves'))[0];
  assert.ok(section, 'the section stays');
  assert.match(words(section), /^MovementsThis page of the list could not be read\.First$/);
  assert.deepEqual(links(section), [{to: '/token/lp_mvmnt_764612', text: 'First'}]);
  made.unmount();
  made = await settle('tokens', {history, search: '?maker=' + CREATOR + '&cursor=AAAAbad'});
  const maker = all(made.tree, cls('market-maker'))[0];
  assert.match(words(maker), /This page of the list could not be read\.First$/);
  assert.deepEqual(links(all(maker, node => node.type === 'nav')[0]), [{to: '/tokens?maker=' + CREATOR, text: 'First'}]);
  made.unmount();
  // Without the archive's token routes there is no section and nothing new to say.
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history: fakeHistory({open: false}), search: '?moves=AAAAcut'});
  assert.equal(all(made.tree, cls('market-moves')).length, 0);
  made.unmount();
});

test('a token\'s movements are asked beside its record, not after the node\'s reads', async () => {
  const api = mvmntApi();
  api.token = never;
  const history = fakeHistory({answers: {tokenMoves: envelope({data: MOVES})}});
  const made = view('token', {params: {id: 'lp_mvmnt_764612'}, api, history});
  made.render(); await flush(); made.render(); await flush();
  assert.deepEqual(history.asked().map(call => call[0]).sort(), ['tokenMoves', 'tokenRecord']);
  made.unmount();
});

// ---- What the token page's lines point at, count up to, and rest on ----------------------------

test('"Tokens made by this wallet" is drawn only under a summary that names that wallet', async () => {
  const record = token => envelope({data: {token: archiveRow(token), maker_count: 4}});
  const makerLine = tree => all(tree, cls('market-maker-line')).map(words)[0];
  // At its limit, and under an issuing rule other than Standard, the summary names no wallet: no line.
  for (const token of [{...GOOD, max_supply: '1000'}, {...GOOD, mint_policy: 'Fixed'}]) {
    const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [token]}), history: fakeHistory({answers: {tokenRecord: record(token)}})});
    assert.doesNotMatch(words(all(tree, cls('market-summary-text'))[0]), /holds the right to issue more/);
    assert.equal(makerLine(tree), undefined, JSON.stringify(token));
    assert.ok(!links(tree).some(item => item.to.startsWith('/tokens?maker=')));
    unmount();
  }
  // Below its limit the summary says which wallet holds the right to issue more, and the line names that one.
  const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD]}), history: fakeHistory({answers: {tokenRecord: record(GOOD)}})});
  assert.ok(links(all(tree, cls('market-summary-text'))[0]).some(item => item.to === '/account/' + OTHER));
  assert.equal(makerLine(tree), 'Tokens made by this wallet: 4');
  unmount();
  // A launch token: the summary names the wallet that started its launch, which the line links.
  const made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history: fakeHistory({answers: {tokenRecord: mvmntRecord()}}), PoolChart: () => null});
  assert.ok(links(all(made.tree, cls('market-summary-text'))[0]).some(item => item.to === '/account/' + CREATOR));
  assert.ok(links(made.tree).some(item => item.to === '/tokens?maker=' + CREATOR && item.text === 'Tokens made by this wallet: 21'));
  made.unmount();
});

test('the shared-symbol line keeps its explanation beside the link, never inside it', async () => {
  const copy = {token_id: 'copy_usdc', name: 'Xeris USD Coin', symbol: 'xUSDC', decimals: 6, current_supply: '1', max_supply: '1', mint_authority: OTHER, created_slot: 900};
  const {tree, unmount} = await settle('token', {params: {id: 'copy_usdc'}, api: fakeApi({extra: [copy]}),
    history: fakeHistory({answers: {tokenRecord: envelope({data: {token: archiveRow(copy), same_symbol_count: 2}})}})});
  const line = all(tree, node => node.type === 'p' && node.props.role === 'note').find(node => /Other tokens with this symbol/.test(words(node)));
  const anchor = all(line, node => node.type === 'Link')[0];
  assert.equal(anchor.props.to, '/tokens?q=xUSDC');
  assert.equal(words(anchor), 'Other tokens with this symbol: 2', 'the link is named by its own words alone');
  assert.deepEqual(terms(anchor), [], 'no explanation button inside the link');
  assert.deepEqual(terms(line), ['token-id'], 'the explanation sits beside it');
  unmount();
});

test('the maker\'s and the shared symbol\'s counts say the block the archive counted tokens up to', async () => {
  // The archive's last whole sweep of the token list started at 212,000: the counts hold every token made up to it.
  const history = fakeHistory({answers: {tokenRecord: {...mvmntRecord(), swept_through_slot: 212950, cycle_started_slot: 212000}}});
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history, PoolChart: () => null});
  // Each count ends where its link ends; the block is a line of its own under it, never run on after the number.
  assert.equal(words(all(tree, cls('market-maker-line'))[0]), 'Tokens made by this wallet: 21');
  const maker = all(tree, cls('market-maker'))[0];
  assert.deepEqual(maker.children.map(child => [child.type, words(child)]),
    [['p', 'Tokens made by this wallet: 21'], ['p', 'Tokens counted up to block 212,000.']]);
  const same = all(tree, node => node.type === 'p' && node.props.role === 'note').map(words).find(line => /Other tokens with this symbol/.test(line));
  assert.equal(same, 'Other tokens with this symbol: 2');
  const notes = all(tree, cls('market-notes'))[0].children;
  const at = notes.findIndex(child => /Other tokens with this symbol/.test(words(child)));
  assert.equal(notes[at + 1].type, 'p');
  assert.equal(words(notes[at + 1]), 'Tokens counted up to block 212,000.');
  // The node's own block stays the line under the facts.
  assert.match(words(tree), /Figures read at block 207,128/);
  unmount();
  // A record that does not say where its sweep started gives the counts without a block, never the node's.
  const bare = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history: fakeHistory({answers: {tokenRecord: mvmntRecord()}}), PoolChart: () => null});
  assert.equal(words(all(bare.tree, cls('market-maker-line'))[0]), 'Tokens made by this wallet: 21');
  assert.equal(all(bare.tree, cls('market-maker')).length, 0);
  assert.equal(all(bare.tree, cls('market-counted')).length, 0);
  assert.doesNotMatch(words(bare.tree), /Tokens counted up to/);
  bare.unmount();
});

test('the Tokens list says it could not be loaded when the node\'s read fails and the archive cannot answer, never "No tokens yet"', async () => {
  const failing = () => fakeApi({overrides: {page: async () => { throw Object.assign(new Error('The network could not be reached.'), {retryable: true}); }}});
  for (const history of [fakeHistory({open: false}), fakeHistory({answers: {tokensByReceivers: null}})]) {
    forgetTrails();
    const {tree, unmount} = await settle('tokens', {api: failing(), history});
    const section = words(all(tree, cls('market-all'))[0]);
    assert.match(section, /Tokens could not be loaded/);
    assert.doesNotMatch(section, /No tokens yet/);
    unmount();
  }
});

test('a token page reads at most 3 of the archive\'s pools live, however many could price it', async () => {
  const pools = Array.from({length: 6}, (_, index) => goodPool('gq_' + index, 'xrs_native', String(10 + index), '5000000000000'));
  const api = fakeApi({extra: [GOOD], holders: goodHolders});
  const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api, history: fakeHistory({answers: {tokenRecord: goodRecord(pools)}})});
  assert.equal(api.count('poolState'), 3);
  assert.equal(all(all(tree, node => node.type === 'table' && cls('market-pool-table')(node))[0], node => node.type === 'tr').length, 7, 'all six are named');
  unmount();
});

test('"Largest 10 wallets" needs a holder list with no page after it', async () => {
  const pool = goodPool('good_pool', 'xrs_native', '300', '5000000000000');
  const holders = {good_tok: {...goodHolders.good_tok, next: 'w11' + 'x'.repeat(40), complete: false}};
  const api = fakeApi({extra: [GOOD], holders, pools: [pool]});
  const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api, history: fakeHistory({answers: {tokenRecord: goodRecord([pool])}})});
  assert.match(words(tree), /In pools: 30% of the total supply\./);
  assert.doesNotMatch(words(tree), /Largest 10 wallets/);
  unmount();
});

test('a maker link whose text is not a wallet address opens All tokens; Testnet has no maker\'s list and shows its own', async () => {
  assert.equal(tokensQuery('?maker=not-an-address').maker, null);
  assert.equal(tokensQuery('?maker=' + CREATOR).maker, CREATOR);
  forgetTrails();
  let made = await settle('tokens', {history: fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}}), search: '?maker=not-an-address'});
  assert.ok(all(made.tree, node => node.type === 'h2').map(words).includes('All tokens'));
  assert.doesNotMatch(words(made.tree), /Tokens made by wallet/);
  made.unmount();
  made = await settle('tokens', {network: 'testnet', api: fakeApi({network: 'testnet'}), search: '?maker=' + CREATOR});
  assert.ok(all(made.tree, node => node.type === 'h2').map(words).includes('All tokens'));
  assert.doesNotMatch(words(made.tree), /This list is not available right now|Tokens made by wallet/);
  assert.ok(all(tokenTables(made.tree).at(-1), node => node.type === 'tr').length > 1);
  made.unmount();
});

test('an archive search row is measured against the archive\'s tip: one read long ago keeps its figures but not the mark', async () => {
  for (const [readAt, mark] of [[TIP - 2, 'Made by the Xeris network'], [TIP - 5000, '']]) {
    forgetTrails();
    const history = fakeHistory({answers: {tokenSearch: envelope({data: [archiveRow(NETWORK[0], {read_at_slot: readAt})], cycle_started_slot: TIP})}});
    const {tree, unmount} = await settle('tokens', {history, search: '?q=Xeris%20USD'});
    assert.equal(listColumn(tree, 'xeris_usdc'), mark, String(readAt));
    unmount();
  }
});

// ---- Copies kept from an earlier visit never decide the add-up guard -----------------------------

test('a holder list or token row kept from an earlier visit leaves the add-up guard undecided: no balances, and never "adds up to more"', async () => {
  // Holders that add up to more than the supply: from a kept list, or set against a kept supply, that proves nothing.
  const over = {rows: [{address: HOLDER, balance: '900'}, {address: OTHER, balance: '900'}], next: null, total: 2, complete: true};
  const keptToken = api => { const token = api.token; api.token = async (...args) => { const row = await token(...args); return row ? {...row, stale: true} : row; }; return api; };
  for (const [kind, api] of [['list', fakeApi({extra: [GOOD], holders: {good_tok: {...over, complete: false, stale: true}}})],
    ['token', keptToken(fakeApi({extra: [GOOD], holders: {good_tok: over}}))]]) {
    const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api});
    const section = all(tree, cls('market-holders-section'))[0];
    assert.doesNotMatch(words(section), /adds up to more than exists/, kind);
    const balances = all(section, node => node.props?.['data-label'] === 'Balance');
    assert.equal(balances.length, 2, kind);
    for (const cell of balances) assert.equal(words(cell), '—', kind);
    assert.deepEqual(all(section, node => node.type === 'th').map(words), ['Wallet', 'Balance'], kind);
    unmount();
  }
  // The same list read now, against the supply read now, says it adds up to more.
  const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders: {good_tok: over}})});
  assert.match(words(all(tree, cls('market-holders-section'))[0]), /adds up to more than exists/);
  unmount();
});

test('a kept holder list never draws "Largest 10 wallets", even with every pool read live', async () => {
  const pool = goodPool('good_pool', 'xrs_native', '300', '5000000000000');
  for (const stale of [false, true]) {
    const holders = {good_tok: {...goodHolders.good_tok, complete: !stale, ...(stale ? {stale: true} : {})}};
    const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders, pools: [pool]}),
      history: fakeHistory({answers: {tokenRecord: goodRecord([pool])}})});
    if (stale) assert.doesNotMatch(words(tree), /Largest 10 wallets|In pools:/);
    else assert.match(words(tree), /Largest 10 wallets: 64% of the total supply\. In pools: 30%\./);
    unmount();
  }
});

test('pool reserves kept from an earlier visit never say no wallet holds a token outside its pool, nor trip the add-up guard', async () => {
  const price = {pool_id: 'xrs-xusdc-mainnet-v1', token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2466055199338', reserve_b: '35101886', fee_bps: 30, is_active: true};
  const keptPage = api => { const page = api.page; api.page = async (kind, options) => { const answer = await page(kind, options); return kind === 'pools' ? {...answer, stale: true} : answer; }; return api; };
  let made = await settle('token', {params: {id: 'xeris_usdc'}, api: keptPage(fakeApi({pools: [price], holders: {xeris_usdc: {rows: [], next: null, total: 0, complete: true}}}))});
  assert.equal(words(all(made.tree, cls('market-holders-section'))[0]), 'HoldersWallets holding it: 0Tokens sitting in a pool are not counted as held by a wallet.');
  made.unmount();
  // Nor does a holder list kept from an earlier visit, or a supply kept from one, beside a pool read now.
  const keptRow = api => { const token = api.token; api.token = async (...args) => { const row = await token(...args); return row ? {...row, stale: true} : row; }; return api; };
  for (const api of [fakeApi({pools: [price], holders: {xeris_usdc: {rows: [], next: null, total: 0, complete: false, stale: true}}}),
    keptRow(fakeApi({pools: [price], holders: {xeris_usdc: {rows: [], next: null, total: 0, complete: true}}}))]) {
    made = await settle('token', {params: {id: 'xeris_usdc'}, api});
    assert.equal(words(all(made.tree, cls('market-holders-section'))[0]), 'HoldersWallets holding it: 0Tokens sitting in a pool are not counted as held by a wallet.');
    made.unmount();
  }
  // Wallets holding 800 of 1,000 beside a kept pool of 300: the guard counts only the reserves read now.
  const pool = goodPool('good_pool', 'xrs_native', '300', '5000000000000');
  const holders = {good_tok: {rows: [{address: HOLDER, balance: '500'}, {address: OTHER, balance: '300'}], next: null, total: 2, complete: true}};
  made = await settle('token', {params: {id: 'good_tok'}, api: keptPage(fakeApi({extra: [GOOD], holders, pools: [pool]}))});
  const section = words(all(made.tree, cls('market-holders-section'))[0]);
  assert.doesNotMatch(section, /adds up to more than exists/);
  assert.match(section, /500 GOOD/);
  made.unmount();
  made = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders, pools: [pool]})});
  assert.match(words(all(made.tree, cls('market-holders-section'))[0]), /adds up to more than exists/, 'read now, the same pool trips it');
  made.unmount();
});

// ---- The form's fields are named by their labels ---------------------------------------------------

test('every field of the Tokens form is named by its own label, and no label holds a button', async () => {
  forgetTrails();
  const {tree, unmount} = await settle('tokens', {history: fakeHistory({answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}})});
  const form = all(tree, node => node.type === 'form')[0];
  const fields = all(form, node => node.type === 'input' && node.props.type !== 'hidden' || node.type === 'select');
  assert.deepEqual(fields.map(field => field.props.name), ['q', 'order', 'show']);
  const labels = all(form, node => node.type === 'label');
  for (const label of labels) {
    assert.deepEqual(terms(label), [], words(label) + ': no explanation button inside a label');
    assert.equal(all(label, node => node.type === 'button').length, 0);
  }
  const nameOf = field => {
    const around = labels.find(label => all(label, node => node === field).length);
    const by = labels.find(label => label.props.htmlFor && label.props.htmlFor === field.props.id);
    // A label around its field is named by its own words, without the field's (a select's options).
    return around ? words(around).slice(0, words(around).length - words(field).length) : words(by ?? '');
  };
  assert.deepEqual(fields.map(nameOf), ['Find a token', 'Order', 'Show']);
  // The explanation of the order stays beside its label.
  assert.ok(terms(form).includes('token-order'));
  unmount();
});

test('on a tablet the table with receiving wallets gives its supply column the room the node\'s table gives it, and still adds up to the whole width', () => {
  const css = readFileSync(new URL('../src/styles/84-market.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const tablet = css.slice(css.indexOf('@media(max-width:1023px)'), css.indexOf('@media(max-width:767px)'));
  const widths = (text, prefix) => Object.fromEntries([...text.matchAll(new RegExp(prefix.replace(/\./g, '\\.') + ' \\.market-col-([a-z]+)\\{width:(\\d+)%\\}', 'g'))].map(match => [match[1], Number(match[2])]));
  const receivers = widths(tablet, '.market-tokens.has-receivers');
  assert.deepEqual(Object.keys(receivers).sort(), ['created', 'id', 'list', 'receivers', 'supply', 'token']);
  assert.equal(Object.values(receivers).reduce((sum, value) => sum + value, 0), 100);
  // The node's table (no receivers) keeps its 20% at every width; the archive's is given at least as much on a tablet.
  assert.match(css.slice(0, css.indexOf('@media')), /\.market-col-supply\{width:20%\}/);
  assert.ok(receivers.supply >= 20);
  assert.doesNotMatch(tablet, /\.market-tokens:not|\.market-tokens \.market-col-|^\s*\.market-col-/m, 'the tablet rules touch only the table with receiving wallets');
});

// ---- Launch outcomes, tokens sharing a symbol, the Xeris list's lede, the watchlist's price ----------
// Each archive-backed part asks the history client's servesLaunchDayRoutes() (`launchDayOn` here) and, while it says no, is drawn as
// before and asks nothing new.

const LAUNCHED = (index, launch, extra = {}) => archiveRow({...bulkRow(index), mint_authority: 'launch_' + index}, {launch, ...extra});
const MADE_ROWS = [
  LAUNCHED(9, {contract_id: 'launch_9', finalized: true, dex_pool_id: 'lp_n0000009_xrs_pool', read_at_slot: 207100}),
  LAUNCHED(8, {contract_id: 'launch_8', finalized: true, dex_pool_id: null, read_at_slot: 207100}),
  LAUNCHED(7, {contract_id: 'launch_7', finalized: false, dex_pool_id: null, read_at_slot: 207100}),
  LAUNCHED(6, {contract_id: 'launch_6', finalized: null, dex_pool_id: null, read_at_slot: 207100}),
  archiveRow({...bulkRow(5), mint_authority: CREATOR}, {launch: null}),
];
const makerAnswer = (extra = {}) => envelope({data: MADE_ROWS, next: 'M2', swept_through_slot: 212000, counted_through_slot: 212990, ...extra});
const section = (tree, name) => all(tree, cls(name))[0];

test('a maker\'s tokens at launch day: five columns with none on the Xeris list, each launch\'s outcome word for word, and still one archive read', async () => {
  forgetTrails();
  const history = fakeHistory({launchDayOn: true, answers: {tokensByMaker: makerAnswer()}});
  const {tree, api, unmount} = await settle('tokens', {history, search: '?maker=' + CREATOR});
  assert.deepEqual(history.asked(), [['tokensByMaker', CREATOR, null]], 'the outcomes come in the same one read');
  assert.equal(api.calls.length, 0, 'no node read');
  const table = tokenTables(tree)[0];
  assert.ok(cls('is-maker')(table) && cls('has-receivers')(table));
  assert.ok(cls('no-list')(table));
  assert.deepEqual(all(table, node => node.type === 'th').map(words), ['Token', 'ID', 'Created', 'Launch', 'Lifetime receiving wallets']);
  assert.deepEqual(all(table, node => node.type === 'col').map(node => node.props.className),
    ['market-col-token', 'market-col-id', 'market-col-created', 'market-col-launch', 'market-col-receivers']);
  assert.equal(all(table, cls('market-list-cell')).length, 0);
  // Each block is a link of its own the styles keep on one line.
  assert.ok(all(table, node => node.type === 'Link' && node.props.to.startsWith('/block/')).every(cls('market-block-link')));
  assert.ok(terms(table).includes('launchpad'));
  const cells = all(table, cls('market-launch-cell'));
  assert.deepEqual(cells.map(words), ['Finished: moved to a pool', 'Finished', 'Still open at block 207,100', '—', '']);
  assert.ok(cls('is-empty')(cells[4]), 'a token no launch made has an empty cell, left out of a phone card');
  assert.ok(cells.slice(0, 4).every(cell => !cls('is-empty')(cell)));
  for (const cell of all(table, node => node.type === 'td')) assert.ok(cell.props['data-label']);
  assert.doesNotMatch(words(table), /Total supply|Last moved/);
  // The pool is not linked from a list cell: the token's own page names it.
  assert.ok(!links(table).some(item => item.to.includes('xrs_pool')));
  unmount();
});

test('a maker\'s tokens are today\'s table, with Total supply, before launch day or when an answer\'s rows carry no outcome', async () => {
  const today = ['Token', 'Xeris list', 'ID', 'Total supply', 'Created', 'Lifetime receiving wallets'];
  for (const [launchDayOn, answer] of [[false, makerAnswer()], [undefined, makerAnswer()],
    [true, makerAnswer({data: MADE_ROWS.map(({launch, ...row}) => row)})]]) {
    forgetTrails();
    const history = fakeHistory({launchDayOn, answers: {tokensByMaker: answer}});
    const {tree, unmount} = await settle('tokens', {history, search: '?maker=' + CREATOR});
    assert.deepEqual(history.asked(), [['tokensByMaker', CREATOR, null]]);
    const table = tokenTables(tree)[0];
    assert.deepEqual(all(table, node => node.type === 'th').map(words), today, String(launchDayOn));
    assert.ok(!cls('is-maker')(table));
    assert.doesNotMatch(words(table), /Finished|Still open/);
    unmount();
  }
});

test('a maker\'s tokens keep the Xeris list column when a token of the page is on the list, its cell empty for the others', async () => {
  forgetTrails();
  const listed = archiveRow(NETWORK[0], {launch: null});
  const history = fakeHistory({launchDayOn: true, answers: {tokensByMaker: makerAnswer({data: [...MADE_ROWS, listed]})}});
  const {tree, unmount} = await settle('tokens', {history, search: '?maker=' + CREATOR});
  const table = tokenTables(tree)[0];
  assert.ok(!cls('no-list')(table));
  assert.deepEqual(all(table, node => node.type === 'th').map(words), ['Token', 'Xeris list', 'ID', 'Created', 'Launch', 'Lifetime receiving wallets']);
  assert.equal(all(table, node => node.type === 'col')[1].props.className, 'market-col-list');
  assert.deepEqual(all(table, cls('market-list-cell')).map(words), ['', '', '', '', '', 'Made by the Xeris network']);
  unmount();
});

test('a maker\'s list keeps short IDs while searches let the full ID wrap', () => {
  const css = readFileSync(new URL('../src/styles/84-market.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const wide = css.split('@media(min-width:768px){')[1].split('\n}')[0];
  assert.match(wide, /\.market-tokens\.is-maker \.market-id:not\(\.is-odd\)\{[^}]*white-space:nowrap;overflow-wrap:normal;text-overflow:ellipsis\}/);
  assert.doesNotMatch(wide, /\.is-search \.market-id[^{}]*\{[^}]*text-overflow:ellipsis/);
  assert.match(wide, /\.market-tokens\.is-maker \.market-block-link,\.market-tokens\.is-search \.market-block-link\{white-space:nowrap\}/);
  const tablet = css.split('@media(min-width:768px) and (max-width:1023px){')[1].split('\n}')[0];
  assert.match(tablet, /\.market-tokens\.is-maker\.no-list\.has-receivers \.market-col-id,\.market-tokens\.is-search\.no-list\.has-receivers \.market-col-id\{width:27%\}/);
});

test('a maker\'s tokens leave the receiving wallets out while the archive has not counted moves', async () => {
  forgetTrails();
  const {counted_through_slot, ...answer} = makerAnswer();
  const history = fakeHistory({launchDayOn: true, answers: {tokensByMaker: answer}});
  const {tree, unmount} = await settle('tokens', {history, search: '?maker=' + CREATOR});
  const table = tokenTables(tree)[0];
  assert.deepEqual(all(table, node => node.type === 'th').map(words), ['Token', 'ID', 'Created', 'Launch']);
  assert.ok(!cls('has-receivers')(table));
  unmount();
});

test('"Tokens made by this wallet: N" leads to that wallet\'s list, which holds the same N tokens', async () => {
  forgetTrails();
  const rows = MADE_ROWS.slice(0, 3);
  const record = envelope({data: {token: archiveRow(GOOD), maker_count: rows.length}});
  const page = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD]}), history: fakeHistory({launchDayOn: true, answers: {tokenRecord: record}})});
  const line = links(page.tree).find(item => item.text.startsWith('Tokens made by this wallet'));
  page.unmount();
  assert.deepEqual(line, {to: '/tokens?maker=' + OTHER, text: 'Tokens made by this wallet: 3'});
  const history = fakeHistory({launchDayOn: true, answers: {tokensByMaker: makerAnswer({data: rows, next: null})}});
  const list = await settle('tokens', {history, search: line.to.slice('/tokens'.length)});
  assert.deepEqual(history.asked(), [['tokensByMaker', OTHER, null]]);
  assert.equal(all(tokenTables(list.tree)[0], node => node.type === 'tr').length - 1, 3);
  list.unmount();
});

// A search for PEPE: three of the 31 tokens with the symbol on the page, a launch with its starter, one whose
// starter is not known, and a token a wallet made.
const PEPE = (index, extra = {}, more = {}) => archiveRow({token_id: 'pepe_' + index, name: 'Pepe ' + index, symbol: 'PEPE', decimals: 9,
  current_supply: 5, max_supply: 5, mint_authority: OTHER, created_slot: 200000 + index, ...extra}, more);
const PEPE_ROWS = [
  PEPE(1, {mint_authority: 'pepe_launch_1'}, {launch_creator: CREATOR, created_time_ms: Date.UTC(2026, 10, 1, 9, 30)}),
  PEPE(2, {mint_authority: 'pepe_launch_2'}, {launch_creator: null}),
  PEPE(3, {}, {launch_creator: null}),
];
const pepeSearch = (extra = {}) => envelope({data: PEPE_ROWS, more: false, same_symbol_count: 31, equal_order: 'oldest', counted_through_slot: 212990, ...extra});
const kids = node => (node.children || []).filter(child => typeof child === 'object').flatMap(child => child.type === 'fragment' ? kids(child) : [child]);
const lines = node => kids(node).map(child => cls('market-notes')(child) ? 'notes'
  : cls('market-order-line')(child) ? 'order' : cls('history-table-wrap')(child) ? 'table' : cls('market-more')(child) ? 'all'
    : cls('market-quiet-line')(child) ? 'more' : child.type);

test('a search at launch day: at most three lines above, the order right above the table, "All tokens with this symbol" below it', async () => {
  forgetTrails();
  const history = fakeHistory({launchDayOn: true, answers: {tokenSearch: pepeSearch()}});
  const {tree, api, unmount} = await settle('tokens', {history, search: '?q=PEPE'});
  assert.deepEqual(history.asked(), [['tokenSearch', 'PEPE']], 'the same one archive read');
  assert.deepEqual(api.calls, [['token', 'PEPE']], 'only the exact read an ID-shaped text gets, as before');
  const results = section(tree, 'market-search');
  assert.deepEqual(lines(results), ['h2', 'notes', 'order', 'table', 'all']);
  const notes = all(results, cls('market-note')).map(words);
  assert.deepEqual(notes, ['Tokens with this symbol: 31', 'Only the ID tells them apart: get it from the project itself, then compare.']);
  assert.equal(words(all(results, cls('market-order-line'))[0]), 'Xeris list first, then exact matches, oldest first.');
  assert.ok(terms(all(results, cls('market-order-line'))[0]).includes('search-order'));
  assert.deepEqual(links(all(results, cls('market-more'))[0]), [{to: '/tokens?symbol=PEPE', text: 'All tokens with this symbol'}]);
  assert.doesNotMatch(words(results), /A launch also shows the wallet/);
  const table = tokenTables(results)[0];
  assert.ok(cls('is-search')(table));
  assert.deepEqual(all(table, node => node.type === 'th').map(words), ['Token', 'ID', 'Created', 'Started by', 'Lifetime receiving wallets']);
  assert.ok(terms(table).includes('launch-starter'));
  const starters = all(table, cls('market-starter-cell'));
  assert.deepEqual(starters.map(words), [shortIdentifier(CREATOR), '—', '']);
  const starter = all(starters[0], node => node.type === 'Link')[0];
  assert.equal(starter.props.to, '/account/' + CREATOR);
  assert.equal(starter.props['aria-label'], CREATOR);
  assert.equal(all(starter, node => node.props?.title === CREATOR).length, 1);
  assert.ok(cls('is-empty')(starters[2]) && !cls('is-empty')(starters[1]));
  // Created: the block, linked, with its date and time under it.
  const created = all(table, node => node.type === 'td' && node.props['data-label'] === 'Created')[0];
  assert.equal(words(created), 'Block 200,001' + formatDateTime(Date.UTC(2026, 10, 1, 9, 30)));
  for (const cell of all(table, node => node.type === 'td')) assert.ok(cell.props['data-label']);
  unmount();
});

test('a search counts the tokens sharing the symbol by the archive\'s count, else by its rows only when the answer was not cut', async () => {
  const shown = async (answer, q = 'PEPE') => {
    forgetTrails();
    const made = await settle('tokens', {history: fakeHistory({launchDayOn: true, answers: {tokenSearch: answer}}), search: '?q=' + q});
    const results = section(made.tree, 'market-search');
    const out = {notes: all(results, cls('market-note')).map(words), all: links(results).filter(item => item.text === 'All tokens with this symbol').map(item => item.to),
      order: all(results, cls('market-order-line')).length};
    made.unmount();
    return out;
  };
  assert.deepEqual((await shown(pepeSearch({same_symbol_count: 1001}))).notes[0], 'Tokens with this symbol: more than 1,000');
  // The page's rows are counted when the archive's count is lower (a listed token it has not mirrored yet).
  assert.deepEqual((await shown(pepeSearch({same_symbol_count: 2}))), {notes: ['Tokens with this symbol: 3',
    'Only the ID tells them apart: get it from the project itself, then compare.'], all: ['/tokens?symbol=PEPE'], order: 1});
  const {same_symbol_count, ...uncounted} = pepeSearch();
  assert.deepEqual((await shown(uncounted)).notes[0], 'Tokens with this symbol: 3');
  assert.deepEqual((await shown({...uncounted, more: true})), {notes: [], all: [], order: 1});
  // One token with the symbol: no count, no list of them.
  assert.deepEqual((await shown(pepeSearch({data: PEPE_ROWS.slice(0, 1), same_symbol_count: 1}))), {notes: [], all: [], order: 0});
  // An archive that does not say it orders equal matches oldest first gets no order line.
  const {equal_order, ...unordered} = pepeSearch();
  assert.equal((await shown(unordered)).order, 0);
  // "$PEPE" reaches the same list.
  assert.deepEqual((await shown(pepeSearch(), '%24PEPE')).all, ['/tokens?symbol=PEPE']);
});

test('a listed token found by a search takes its date, starter and receiving wallets from the archive\'s row, which is not repeated', async () => {
  forgetTrails();
  const usdc = archiveRow(NETWORK[0], {receivers_confirmed: 90, launch_creator: null, created_time_ms: null});
  const copy = archiveRow({token_id: 'copy_1', name: 'Xeris USD Coin', symbol: 'xUSDC', decimals: 6, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 9},
    {receivers_confirmed: 2, launch_creator: null});
  const history = fakeHistory({launchDayOn: true, answers: {tokenSearch: envelope({data: [copy, usdc], more: false, same_symbol_count: 2, equal_order: 'oldest',
    counted_through_slot: 212990})}});
  const {tree, unmount} = await settle('tokens', {history, search: '?q=xUSDC'});
  const rows = all(tokenTables(tree)[0], node => node.type === 'tr').slice(1);
  assert.equal(rows.length, 2);
  assert.match(words(rows[0]), /^xUSDCXeris USD CoinMade by the Xeris networkxeris_usdcAt the start of the chain90$/);
  assert.match(words(rows[1]), /copy_1.*Block 92$/);
  assert.match(words(tree), /The one on the Xeris list is xeris_usdc\./);
  unmount();
});

test('before launch day a search is today\'s, word for word: Total supply, no order line, no link to every token with the symbol', async () => {
  for (const launchDayOn of [false, undefined]) {
    forgetTrails();
    const history = fakeHistory({launchDayOn, answers: {tokenSearch: pepeSearch()}});
    const {tree, unmount} = await settle('tokens', {history, search: '?q=PEPE'});
    assert.deepEqual(history.asked(), [['tokenSearch', 'PEPE']]);
    const results = section(tree, 'market-search');
    assert.deepEqual(lines(results), ['h2', 'notes', 'table']);
    assert.deepEqual(all(tokenTables(results)[0], node => node.type === 'th').map(words), ['Token', 'Xeris list', 'ID', 'Total supply', 'Created']);
    assert.match(words(results), /Tokens with this symbol: 3Only the ID tells them apart/);
    assert.doesNotMatch(words(results), /oldest first|All tokens with this symbol|Started by/);
    unmount();
  }
});

test('Testnet\'s search says its order above the table, and keeps its own table', async () => {
  const rows = [{token_id: 'pepe_a', name: 'Pepe A', symbol: 'PEPE', decimals: 9, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 5},
    {token_id: 'pepe_b', name: 'Pepe B', symbol: 'PEPE', decimals: 9, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 6}];
  const api = fakeApi({network: 'testnet', overrides: {searchTokens: async () => ({rows, more: false, total: 64000})}});
  const {tree, unmount} = await settle('tokens', {api, network: 'testnet', search: '?q=PEPE'});
  const results = section(tree, 'market-search');
  assert.deepEqual(lines(results), ['h2', 'notes', 'order', 'table']);
  assert.deepEqual(all(tokenTables(results)[0], node => node.type === 'th').map(words), ['Token', 'Xeris list', 'ID', 'Total supply', 'Created']);
  unmount();
});

const SYMBOL_PAGE = (extra = {}) => envelope({data: PEPE_ROWS, next: 'S2', total: 31, counted_through_slot: 212990, cycle_started_slot: 212950, ...extra});

test('every token with a symbol, oldest first: its heading, lede, count, table and pager, from one archive read and no node read', async () => {
  forgetTrails();
  const history = fakeHistory({launchDayOn: true, answers: {tokensBySymbol: (text, cursor) => cursor === null ? SYMBOL_PAGE()
    : SYMBOL_PAGE({data: [PEPE(4)], next: null, snapshot_tip: {slot: TIP - 1, hash: 'b'.repeat(64)}})}});
  let made = await settle('tokens', {history, search: '?symbol=PEPE'});
  assert.deepEqual(history.asked(), [['tokensBySymbol', 'PEPE', null]]);
  assert.equal(made.api.calls.length, 0);
  let list = section(made.tree, 'market-symbol');
  assert.equal(words(all(list, node => node.type === 'h2')[0]), 'Tokens with the symbol PEPE');
  assert.equal(all(list, node => node.type === 'h2')[0].props.id, 'market-symbol-title');
  assert.equal(words(all(list, cls('market-section-lede'))[0]), 'Oldest first. Only the ID tells them apart: get it from the project itself, then compare.');
  assert.equal(words(all(list, cls('market-hints'))[0]), 'Tokens with this symbol: 31');
  const table = tokenTables(list)[0];
  assert.equal(words(all(table, node => node.type === 'caption')[0]), 'Tokens with this symbol, 25 per page');
  assert.deepEqual(all(table, node => node.type === 'th').map(words), ['Token', 'ID', 'Created', 'Started by', 'Lifetime receiving wallets']);
  assert.deepEqual(all(table, node => node.type === 'tr').slice(1).map(row => all(row, node => node.type === 'code')[0].props.title), ['pepe_1', 'pepe_2', 'pepe_3']);
  const pager = all(list, node => node.type === 'nav')[0];
  assert.equal(pager.props['aria-label'], 'Token pages');
  assert.deepEqual(links(pager), [{to: '/tokens?symbol=PEPE&cursor=S2&page=2', text: 'Next'}]);
  // No Order choice: the list says its own order.
  assert.equal(all(made.tree, node => node.type === 'select').length, 1);
  made.unmount();
  made = await settle('tokens', {history, search: '?symbol=PEPE&cursor=S2&page=2'});
  list = section(made.tree, 'market-symbol');
  assert.equal(words(all(list, cls('market-hints'))[0]), 'Page 2Tokens with this symbol: 31');
  assert.deepEqual(links(all(list, node => node.type === 'nav')[0]).map(item => item.text), ['First', 'Previous']);
  made.unmount();
});

test('every token with a symbol says "more than 1,000" past the archive\'s cap', async () => {
  forgetTrails();
  const {tree, unmount} = await settle('tokens', {history: fakeHistory({launchDayOn: true, answers: {tokensBySymbol: SYMBOL_PAGE({total: 1001})}}), search: '?symbol=PEPE'});
  assert.equal(words(all(tree, cls('market-hints'))[0]), 'Tokens with this symbol: more than 1,000');
  unmount();
});

test('every token with a symbol keeps its heading: before launch day name search is not available, while counting it says how far, with no answer the list is not available; a refused later page keeps the way back', async () => {
  for (const options of [{launchDayOn: false}, {}, {open: false, launchDayOn: true}]) {
    forgetTrails();
    const history = fakeHistory({answers: {tokensBySymbol: SYMBOL_PAGE()}, ...options});
    const {tree, unmount} = await settle('tokens', {history, search: '?symbol=PEPE'});
    const list = section(tree, 'market-symbol');
    assert.equal(words(all(list, node => node.type === 'h2')[0]), 'Tokens with the symbol PEPE', JSON.stringify(options));
    assert.equal(words(all(list, node => node.type === 'h3')[0]), 'Name search is not available right now', JSON.stringify(options));
    assert.match(words(list), /You can still open a token by its full ID\.$/);
    assert.deepEqual(history.asked(), [], 'nothing new is asked');
    unmount();
  }
  forgetTrails();
  let made = await settle('tokens', {history: fakeHistory({launchDayOn: true, answers: {tokensBySymbol: {notReady: {through: 1, tip: 2}}}}), search: '?symbol=PEPE'});
  assert.equal(words(section(made.tree, 'market-symbol')),
    'Tokens with the symbol PEPEOldest first. Only the ID tells them apart: get it from the project itself, then compare.Tokens are still being countedCounted up to block 1 of 2.');
  made.unmount();
  forgetTrails();
  made = await settle('tokens', {history: fakeHistory({launchDayOn: true, answers: {tokensBySymbol: null}}), search: '?symbol=PEPE'});
  assert.equal(words(section(made.tree, 'market-symbol')), 'Tokens with the symbol PEPEThis list is not available right now.');
  made.unmount();
  forgetTrails();
  made = await settle('tokens', {history: fakeHistory({launchDayOn: true, answers: {tokensBySymbol: null}}), search: '?symbol=PEPE&cursor=GONE'});
  assert.match(words(section(made.tree, 'market-symbol')), /Tokens with the symbol PEPE.*This page of the list could not be read\./);
  assert.deepEqual(links(all(made.tree, node => node.type === 'nav')[0]), [{to: '/tokens?symbol=PEPE', text: 'First'}]);
  made.unmount();
  made = await settle('tokens', {history: fakeHistory({launchDayOn: true, answers: {tokensBySymbol: SYMBOL_PAGE({data: [], next: null, total: 0})}}), search: '?symbol=PEPE'});
  assert.match(words(section(made.tree, 'market-symbol')),
    /No matching tokensTokens counted up to block 212,950\. A token made since then may not be counted yet\.You can still open a token by its full ID\./);
  made.unmount();
});

test('a symbol the search cannot take opens All tokens; Testnet shows the search for the same text', async () => {
  assert.equal(tokensQuery('?symbol=%24PEPE').symbol, 'PEPE');
  assert.equal(tokensQuery('?symbol=%20%20').symbol, null);
  assert.equal(tokensQuery('?symbol=a%3Cb').symbol, null);
  forgetTrails();
  let made = await settle('tokens', {history: fakeHistory({launchDayOn: true, answers: {tokensByReceivers: envelope({data: [archiveRow(bulkRow(3))]})}}), search: '?symbol=a%3Cb'});
  assert.ok(all(made.tree, node => node.type === 'h2').map(words).includes('All tokens'));
  made.unmount();
  const api = fakeApi({network: 'testnet'});
  made = await settle('tokens', {network: 'testnet', api, search: '?symbol=PEPE'});
  assert.deepEqual(api.calls.filter(call => call[0] === 'searchTokens'), [['searchTokens', 'PEPE']]);
  assert.equal(words(all(made.tree, node => node.type === 'h2')[0]), 'Results for PEPE');
  made.unmount();
});

test('the shared-symbol line on a token\'s page leads to every token with the symbol at launch day, else to the search', async () => {
  for (const [launchDayOn, to] of [[true, '/tokens?symbol=MVMNT'], [false, '/tokens?q=MVMNT'], [undefined, '/tokens?q=MVMNT']]) {
    const history = fakeHistory({launchDayOn, answers: {tokenRecord: mvmntRecord()}});
    const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history, PoolChart: () => null});
    assert.deepEqual(links(tree).filter(item => item.text === 'Other tokens with this symbol: 2').map(item => item.to), [to], String(launchDayOn));
    assert.deepEqual([...new Set(history.asked().map(call => call[0]))].sort(), ['tokenMoves', 'tokenRecord'], 'nothing new is asked');
    unmount();
  }
});

test('the shared-symbol line leads to every token with a symbol the search cannot take, by its folded form', async () => {
  // A dot, a space or an emoji in a symbol is refused by the search text; the archive matches on the folded symbol.
  for (const [symbol, launchDayOn, to] of [['PEPE.AI', true, '/tokens?symbol=pepeai'], ['X.COM', true, '/tokens?symbol=xcom'], ['PEPE 2.0', true, '/tokens?symbol=pepe2o'],
    ['DOGE🚀', true, '/tokens?symbol=doge'], ['MVMNT', true, '/tokens?symbol=MVMNT'], ['PEPE.AI', false, '/tokens?q=PEPE.AI']]) {
    const token = {...MVMNT, symbol};
    const history = fakeHistory({launchDayOn, answers: {tokenRecord: mvmntRecord({token: archiveRow(token), same_symbol_count: 40})}});
    const api = fakeApi({extra: [token], launches: {mvmnt_764612: MVMNT_LAUNCH}, states: {lp_mvmnt_764612_xrs_pool: MVMNT_POOL}});
    const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api, history, PoolChart: () => null});
    assert.deepEqual(links(tree).filter(item => item.text === 'Other tokens with this symbol: 40').map(item => item.to), [to], symbol + ' ' + launchDayOn);
    unmount();
  }
});

const tooLarge = () => Object.assign(new Error('too large'), {code: 'TOO_LARGE_REGISTRY'});
test('the whole Xeris list says how a token comes onto it, once, under its heading, in every state; nowhere else', async () => {
  const LEDE = 'The Xeris team adds each token by hand, after checking its ID against what its maker published.';
  const ledes = tree => all(tree, node => node.type === 'p' && words(node) === LEDE);
  // While its reads are on their way, after they fail, and once drawn.
  const made = view('tokens', {search: '?show=list', api: fakeApi({overrides: {token: () => new Promise(() => {})}})});
  let listed = section(made.render(), 'market-listed');
  assert.equal(ledes(listed).length, 1);
  assert.deepEqual(lines(listed).slice(0, 2), ['h2', 'p']);
  made.unmount();
  const broken = await settle('tokens', {search: '?show=list', api: fakeApi({overrides: {token: async () => { throw tooLarge(); }}})});
  assert.equal(ledes(broken.tree).length, 1);
  broken.unmount();
  const drawn = await settle('tokens', {search: '?show=list'});
  listed = section(drawn.tree, 'market-listed');
  assert.deepEqual(lines(listed).slice(0, 3), ['h2', 'p', 'table']);
  assert.equal(ledes(drawn.tree).length, 1);
  drawn.unmount();
  for (const search of ['', '?q=xusdc', '?maker=' + CREATOR]) {
    const other = await settle('tokens', {search});
    assert.equal(ledes(other.tree).length, 0, search);
    other.unmount();
  }
});

test('the token page hands the watchlist a price only from a pool read live now, and says when its token read is a kept copy', async () => {
  const handed = async (options, id = 'lp_mvmnt_764612') => {
    const stub = stubWatch();
    const made = await settle('token', {params: {id}, importModule: stub.importModule, storage: memoryStorage(), ...options});
    for (let round = 0; round < 2; round++) { made.render(); await flush(); }
    const token = all(made.render(), node => node.type === 'watch-button')[0]?.props.token;
    made.unmount();
    return token;
  };
  const live = await handed({api: mvmntApi()});
  assert.deepEqual([live.stale, live.price], [false, {pool: 'lp_mvmnt_764612_xrs_pool', quote: 'xrs_native', rt: MVMNT_POOL.reserve_a, rq: MVMNT_POOL.reserve_b}]);
  // The pool's figures are a copy the site kept: its price is shown in the pool's terms, never handed over.
  const kept = await handed({api: mvmntApi({states: {lp_mvmnt_764612_xrs_pool: {...MVMNT_POOL, stale: true}}})});
  assert.equal(kept.price, null);
  // The token read itself is a copy the site kept.
  const keptToken = await handed({api: mvmntApi({extra: [{...MVMNT, stale: true}]})});
  assert.equal(keptToken.stale, true);
  // A pool only the archive lists (not read live) prices nothing and hands nothing over.
  const archived = await handed({api: mvmntApi({launches: {}, states: {}}), history: fakeHistory({answers: {tokenRecord: mvmntRecord({pools: [
    {pool_id: 'lp_mvmnt_764612_xrs_pool', ...MVMNT_POOL, quote_token: 'xrs_native', read_at_slot: TIP - 2}], pool_count: 1})}}), PoolChart: () => null});
  assert.equal(archived.price, null);
  // No pool found, but not the whole list of pools: the watchlist keeps the pool it had.
  assert.equal((await handed({api: fakeApi({extra: [GOOD]})}, 'good_tok')).price, null);
  // The archive's whole list of pools says there is none: the watchlist's pool is cleared.
  const none = await handed({api: fakeApi({extra: [GOOD]}), history: fakeHistory({answers: {tokenRecord: goodRecord([])}})}, 'good_tok');
  assert.deepEqual(none.price, {cleared: true});
});

// ---- Activity, and the last 24 hours beside the price ------------------------------------------

const MOVED_SIG = '4'.repeat(40) + 'm'.repeat(48);
const activityRecord = (activity, extra = {}) => mvmntRecord({activity: {sends_confirmed: 7, receivers_confirmed: 3, mint_sum_raw: String(E18), burn_sum_raw: '0',
  last_confirmed_slot: 1615880, last_confirmed_time_ms: Date.UTC(2026, 10, 29, 9), last_confirmed_signature: MOVED_SIG, ...activity}, ...extra});
const cardOrder = tree => all(all(tree, cls('market-cards'))[0], node => node.type === 'section' && cls('market-card')(node))
  .map(node => node.props.className.split(' ').find(name => ['market-summary', 'market-details', 'market-launch', 'market-activity'].includes(name)));

test('with the archive\'s launch-day fields a token gets an Activity card: the caveat first, then its lifetime counts and when it last moved', async () => {
  const history = fakeHistory({launchDayOn: true, answers: {tokenRecord: activityRecord({}), tokenMoves: envelope({data: MOVES})}});
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history});
  const card = all(tree, cls('market-activity'))[0];
  assert.ok(card, 'the Activity card is drawn');
  // Reading order: summary, facts, launch, activity; three cards stand on the left.
  assert.deepEqual(cardOrder(tree), ['market-summary', 'market-details', 'market-launch', 'market-activity']);
  assert.ok(all(tree, cls('market-cards'))[0].props.className.split(' ').includes('is-rows-3'));
  assert.equal(all(tree, cls('market-column')).length, 0);
  assert.equal(words(all(card, node => node.type === 'h2')[0]), 'Activity');
  assert.equal(words(all(card, node => node.type === 'p')[0]), 'Trades in pools and launches are not counted.');
  assert.equal(words(all(card, cls('market-quiet-line'))[0]), 'Counted up to block 212,990.');
  const rows = all(card, cls('market-fact')).map(words);
  assert.equal(rows[0], 'Lifetime receiving wallets3');
  assert.equal(rows[1], 'Lifetime sends7');
  assert.equal(rows[2], 'Lifetime issued1,000,000,000 MVMNT');
  // Burned is 0 and the token was made by a launch: left out.
  assert.ok(!rows.some(row => row.startsWith('Lifetime burned')));
  assert.match(rows[3], /^Last movedBlock 1,615,880Nov 29, 2026/);
  assert.ok(links(card).some(item => item.to === '/tx/' + MOVED_SIG && item.text === 'Block 1,615,880'));
  assert.deepEqual(terms(card).filter(Boolean), ['receiving-wallets', 'lifetime-sends', 'lifetime-issued', 'last-moved']);
  assert.doesNotMatch(words(tree), /Last movement/);
  // "Lifetime issued" moved out of the facts.
  assert.ok(!all(all(tree, cls('market-details'))[0], node => node.type === 'dt').map(words).includes('Lifetime issued'));
  unmount();
});

test('"Lifetime burned" is shown only when issues less burns are the supply exactly', async () => {
  for (const [activity, shown] of [
    [{mint_sum_raw: '1200', burn_sum_raw: '200'}, 'Lifetime burned200 GOOD'],
    [{mint_sum_raw: '1201', burn_sum_raw: '200'}, null],
    [{mint_sum_raw: '1000', burn_sum_raw: '0'}, 'Lifetime burned0 GOOD']]) {
    const record = envelope({counted_through_slot: TIP - 5, data: {token: archiveRow(GOOD), activity: {sends_confirmed: 1, receivers_confirmed: 1, ...activity}}});
    const {tree, unmount} = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders: goodHolders}), history: fakeHistory({launchDayOn: true, answers: {tokenRecord: record}})});
    const fact = all(all(tree, cls('market-activity'))[0], cls('market-fact')).map(words).find(item => item.startsWith('Lifetime burned'));
    assert.equal(fact, shown ?? undefined, JSON.stringify(activity));
    // One card on the left besides the summary.
    assert.ok(all(tree, cls('market-cards'))[0].props.className.includes('is-rows-2'));
    unmount();
  }
});

test('a record with no moves counted gives zeros; a kept copy keeps its counts and block but says nothing set against the supply now', async () => {
  let made = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders: goodHolders}),
    history: fakeHistory({launchDayOn: true, answers: {tokenRecord: envelope({counted_through_slot: TIP - 5, data: {token: archiveRow(GOOD), activity: null}})}})});
  assert.deepEqual(all(all(made.tree, cls('market-activity'))[0], cls('market-fact')).map(words), ['Lifetime receiving wallets0', 'Lifetime sends0']);
  made.unmount();
  const kept = activityRecord({});
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history: fakeHistory({launchDayOn: true, answers: {tokenRecord: {...kept, coverage: {...kept.coverage, stale: true}}}})});
  const card = all(made.tree, cls('market-activity'))[0];
  assert.match(words(card), /Counted up to block 212,990\./);
  assert.deepEqual(all(card, cls('market-fact')).map(words), ['Lifetime receiving wallets3', 'Lifetime sends7']);
  made.unmount();
});

test('wXRS gets its Activity card too; without the launch-day fields, or on Testnet, the page is as before', async () => {
  const wxrs = envelope({counted_through_slot: TIP - 5, data: {token: archiveRow(NETWORK[1]), activity: {sends_confirmed: 40, receivers_confirmed: 9, mint_sum_raw: '2466055199338', burn_sum_raw: '0'}}});
  let made = await settle('token', {params: {id: 'xrs_native'}, history: fakeHistory({launchDayOn: true, answers: {tokenRecord: wxrs}})});
  assert.match(words(all(made.tree, cls('market-activity'))[0]), /Lifetime sends40/);
  made.unmount();
  for (const launchDayOn of [false, undefined]) {
    made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history: fakeHistory({launchDayOn, answers: {tokenRecord: activityRecord({}), tokenMoves: envelope({data: MOVES})}})});
    assert.equal(all(made.tree, cls('market-activity')).length, 0);
    assert.ok(all(made.tree, node => node.type === 'dt').map(words).includes('Lifetime issued'), 'Lifetime issued stays in the facts');
    assert.match(words(made.tree), /Issues, sends and burns of MVMNT\. Trades inside pools and buys during a launch are not listed here\./);
    assert.ok(all(made.tree, cls('market-cards'))[0].props.className.includes('is-rows-2'));
    made.unmount();
  }
  made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi({network: 'testnet'}), network: 'testnet', history: fakeHistory({launchDayOn: true, answers: {tokenRecord: activityRecord({})}})});
  assert.equal(all(made.tree, cls('market-activity')).length, 0);
  made.unmount();
});

test('the Movements lede names the pool that lists the token\'s trades, or says trades in pools and launches are not listed', async () => {
  const history = fakeHistory({launchDayOn: true, answers: {tokenRecord: activityRecord({}), tokenMoves: envelope({data: MOVES})}});
  let made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), history});
  const lede = all(all(made.tree, cls('market-moves'))[0], cls('market-section-lede'))[0];
  assert.equal(words(lede), 'Issues, sends and burns of MVMNT. Its trades are listed on the page of the pool lp_mvmnt_764612_xrs_pool.');
  assert.ok(links(lede).some(item => item.to === '/contract/lp_mvmnt_764612_xrs_pool'));
  made.unmount();
  made = await settle('token', {params: {id: 'good_tok'}, api: fakeApi({extra: [GOOD], holders: goodHolders}),
    history: fakeHistory({launchDayOn: true, answers: {tokenRecord: goodRecord([]), tokenMoves: envelope({data: MOVES})}})});
  assert.match(words(made.tree), /Issues, sends and burns of GOOD\. Trades in pools and launches are not listed here\./);
  made.unmount();
});

test('the last 24 hours come right under the price from the pool that prices it, and the pool is named when no money line names it', async () => {
  const given = [];
  let h0 = null;
  const PoolDay = props => { given.push(props); return [h0('span', {key: 'c', className: 'day-line'}, 'Up 18% in the pool in the last 24 hours'), ...[].concat(props.children ?? []), props.named ? null : props.from]; };
  const run = async (price, launchDayOn = true, PoolChart = () => null) => {
    given.length = 0;
    const made = view('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi(), price, PoolChart, tools: {PoolDay},
      history: fakeHistory({launchDayOn, answers: {tokenRecord: activityRecord({}), tokenMoves: envelope({data: MOVES})}})});
    h0 = made.React.createElement;
    made.render(); await flush(); made.render(); await flush(); made.render(); await flush();
    return {...made, tree: made.render()};
  };
  let made = await run(true);
  assert.equal(given.at(-1).poolId, 'lp_mvmnt_764612_xrs_pool');
  assert.equal(given.at(-1).base, 'a');
  assert.equal(given.at(-1).live.reserve_a, MVMNT_POOL.reserve_a);
  let price = words(all(made.tree, cls('market-price'))[0]);
  assert.match(price, /^1 MVMNT = 0\.0006424 wXRSUp 18% in the pool in the last 24 hoursIn the pool: 321,212\.1 wXRSAbout \$.*Estimated from the pool lp_mvmnt_764612_xrs_pool and the XRS \/ xUSDC pool\.$/);
  assert.doesNotMatch(price, /From the pool/);
  made.unmount();
  // No money: the pool is named by "From the pool {pool}." after the lines.
  made = await run(false);
  price = words(all(made.tree, cls('market-price'))[0]);
  assert.match(price, /In the pool: 321,212\.1 wXRSFrom the pool lp_mvmnt_764612_xrs_pool\.$/);
  made.unmount();
  // Without the launch-day fields, or without the chart, no lines are asked for.
  for (const [launchDayOn, chart] of [[false, () => null], [true, null]]) {
    made = await run(true, launchDayOn, chart);
    assert.equal(given.length, 0);
    assert.doesNotMatch(words(made.tree), /in the last 24 hours/);
    made.unmount();
  }
});

test('the token cards keep reading order on a phone, and stand two columns wide from a tablet up', () => {
  const css = readFileSync(new URL('../src/styles/84-market.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const [desktop, phone] = css.split('@media(max-width:767px)');
  assert.match(desktop, /\.market-cards\.is-rows-2\{grid-template-rows:auto 1fr\}/);
  assert.match(desktop, /\.market-cards\.is-rows-3\{grid-template-rows:auto auto 1fr\}/);
  assert.match(desktop, /\.market-cards\.is-rows-3>\.market-details\{grid-column:2;grid-row:1\/span 3\}/);
  assert.match(phone, /\.market-cards\.is-rows-2,\.market-cards\.is-rows-3\{grid-template-rows:none\}/);
  assert.match(phone, /grid-column:auto;grid-row:auto/);
  assert.doesNotMatch(css, /market-column/);
});

test('a new Launchpad coin gets a picture on its own record, by exact ID even with a shared ticker', async () => {
  const ids = ['twax-0mjttf5aik','twax-15xqcbru2s'];
  const extra = ids.map(id=>({...MVMNT, token_id:'lp_'+id, mint_authority:id, symbol:'TWAX'}));
  for (const id of ids) {
    const {tree,unmount} = await settle('token', {params:{id:'lp_'+id},api:fakeApi({extra})});
    const head = all(tree,cls('record-head'))[0];
    assert.deepEqual(all(head,n=>n.type==='img').map(n=>n.props.src), ['/.netlify/functions/coin-icon?coin='+id]);
    assert.equal(words(all(head,cls('record-id'))[0]), 'lp_'+id);
    unmount();
  }
});

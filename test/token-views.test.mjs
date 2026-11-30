// The Tokens list and one token's page (src/token-views.mjs): reads that stay the same at 5,000 and
// 1,000,000 tokens, the Xeris list block and its mark, the form, the pager's hints, the facts and the
// plain-words summary, the launch, the price beside its pool's size, the pools found, the holders
// under the add-up guard, copies of the network's tokens, hidden names, odd IDs and Testnet.
// A small React stand-in renders the whole tree; every answer is a synthetic stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createTokenViews, downText, exactText, middleId, templateParts, tokensQuery, rememberNext, trailOf, forgetTrails, poolRow,
  amountOf, slotOf, TOKEN_TEXT, PAGE_SIZE} from '../src/token-views.mjs';
import {createVerifiedTokens} from '../src/verified-tokens.mjs';
import {shortIdentifier} from '../src/activity.mjs';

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

function view(name, {api = fakeApi(), params = {}, search = '', network = 'mainnet', price = true, verified, navigate = () => {}} = {}) {
  const harness = createReact(), h = harness.React.createElement;
  const views = createTokenViews(harness.React, {Link: 'Link', api, kit: fakeKit(h, {price}), network, verified,
    useParams: () => params, useLocation: () => ({search}), useNavigate: () => navigate});
  const element = h(name === 'tokens' ? views.TokensView : views.TokenView, {});
  return {api, element, render: () => harness.render(element), unmount: harness.unmount};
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
  assert.deepEqual(tokensQuery('?after=lp_a&page=3'), {q: null, show: 'all', after: 'lp_a', page: 3});
  assert.deepEqual(tokensQuery('?after=%00bad&page=-1'), {q: null, show: 'all', after: null, page: null});
  assert.deepEqual(tokensQuery('?show=list&q=%20'), {q: null, show: 'list', after: null, page: null});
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
    assert.deepEqual(listed, ['xUSDCXeris USD CoinMade by the Xeris networkxeris_usdc35.1018At the start of the chain',
      'wXRSWrapped XRSMade by the Xeris networkxrs_native2,466.0551At the start of the chain']);
    const rows = all(tables[1], node => node.type === 'tr').slice(1);
    assert.equal(rows.length, PAGE_SIZE);
    assert.match(words(rows[0]), /^T0Moon Cat 0lp_n00000001Block 300,000$/);
    for (const cell of all(tree, node => node.type === 'td')) assert.ok(cell.props['data-label'], 'each cell is labelled for the phone card');
    assert.equal(all(tables[1], node => node.type === 'caption').map(words)[0], 'Tokens, 25 per page');
    assert.match(words(tree), new RegExp('Lifetime tokens created: ' + (size + 2).toLocaleString('en-US')));
    assert.match(words(tree), /Page: 1/);
    const pager = all(tree, node => node.type === 'nav')[0];
    assert.equal(pager.props['aria-label'], 'Tokens pages');
    assert.deepEqual(links(pager), [{to: '/tokens?after=lp_n0000024&page=2', text: 'Next'}], 'no Previous and no First on page 1');
    unmount();
  });
}

test('the next page says its number only when this visit came to it; a shared link says where it starts, with no Previous', async () => {
  forgetTrails();
  let made = await settle('tokens');
  made.unmount();
  made = await settle('tokens', {search: '?after=lp_n0000024&page=2'});
  assert.match(words(made.tree), /Page: 2/);
  assert.deepEqual(links(all(made.tree, node => node.type === 'nav')[0]).map(item => [item.text, item.to]),
    [['First', '/tokens'], ['Previous', '/tokens'], ['Next', '/tokens?after=lp_n0000049&page=3']]);
  assert.equal(all(made.tree, cls('market-listed')).length, 0, 'the Xeris list block is on the first page only');
  made.unmount();
  forgetTrails();
  made = await settle('tokens', {search: '?after=lp_n0000024&page=2'});
  assert.doesNotMatch(words(made.tree), /Page:/);
  assert.match(words(made.tree), /25 tokens, starting after lp_n0000024Tokens: 5,002/);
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
  assert.match(words(made.tree), /Tokens named Pepe CoinName search is not available right nowYou can still open a token by its full ID\./);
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
  assert.match(words(made.tree), /No token found with this nameNames can be spelled many ways\. Try the symbol or the token's ID\./);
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
  assert.match(launch, /Started by wallet .*Launch contract: mvmnt_764612Raised so far: 321,212\.1 XRSGoal before it moves to a pool: 10,000 XRSLeft for sale: 0 MVMNTTrades during the launch: 1The launch has finished\. It now trades in the pool lp_mvmnt_764612_xrs_pool\./);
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
  // A fixed number of reads, whatever the size of the registry.
  assert.deepEqual(api.calls.map(call => call[0]).sort(), ['holdersPage', 'launch', 'page', 'poolState', 'stats', 'token', 'token', 'tokenMeta']);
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

test('holders that add up: each balance rounded down with its share, the authority marked, 25 per page with a pager', async () => {
  forgetTrails();
  const rows = Array.from({length: 25}, (_, index) => ({address: index ? HOLDER.slice(0, -2) + String(index).padStart(2, '0') : AUTH, balance: 1_000_000}));
  const token = {...NETWORK[0], current_supply: 900_000_000};
  const api = fakeApi({overrides: {token: async id => id === 'xeris_usdc' ? token : null},
    holders: {xeris_usdc: {rows, next: rows[24].address, total: 30, complete: false}}});
  const {tree, unmount} = await settle('token', {params: {id: 'xeris_usdc'}, api});
  const section = all(tree, cls('market-holders-section'))[0];
  assert.deepEqual(all(section, node => node.type === 'th').map(words), ['Wallet', 'Balance', 'Share of the total supply']);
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
    'xUSDC is made by the Xeris network. Total supply now: 35.1018 xUSDC, out of a limit of 1,000,000,000 xUSDC. Wallet ' + shortIdentifier(AUTH) + ' holds the right to issue more.');
  assert.equal(all(tree, cls('market-fact')).map(words)[0], 'Xeris listMade by the Xeris network');
  assert.equal(words(tree).split('Made by the Xeris network').length, 2, 'the mark appears once on the page');
  assert.match(words(all(tree, cls('market-price'))[0]), /^1 xUSDC = 70\.25 wXRSIn the pool: 2,466\.0551 wXRS$/);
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

test('supply close to the limit is rounded down; zero supply says none exists yet; the open launch says so', async () => {
  const near = {token_id: 'near_max', name: 'Nearly Full', symbol: 'NEAR', decimals: 9, current_supply: '999999999999950000', max_supply: String(E18), mint_authority: AUTH, mint_policy: 'Standard', created_slot: 5};
  let made = await settle('token', {params: {id: 'near_max'}, api: fakeApi({extra: [near]})});
  assert.match(words(all(made.tree, cls('market-summary-text'))[0]), /Total supply now: 999,999,999\.9999 NEAR, out of a limit of 1,000,000,000 NEAR\. Wallet .* holds the right to issue more\./);
  assert.equal(all(made.tree, cls('market-amount'))[0].props.title, '999,999,999.99995 NEAR');
  made.unmount();
  const open = {...MVMNT, token_id: 'lp_zopen', mint_authority: 'zopen', current_supply: '0'};
  made = await settle('token', {params: {id: 'lp_zopen'}, api: fakeApi({extra: [open], launches: {zopen: {...MVMNT_LAUNCH, contractId: 'zopen', tokenId: 'lp_zopen', finished: false, poolId: null, description: ''}}})});
  assert.match(words(all(made.tree, cls('market-summary-text'))[0]), /None exists yet\. Launch contract zopen holds the right to issue more\./);
  assert.match(words(all(made.tree, cls('market-launch'))[0]), /The launch is still open\./);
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

test('a token hidden behind IDs that sort just below it is still found by one more page read, and only by an exact match', async () => {
  const squat = {token_id: 'xeris_usdb{', name: 'Squatter', symbol: 'SQ', decimals: 6, current_supply: 1, max_supply: 1, mint_authority: OTHER, created_slot: 1};
  const api = fakeApi({overrides: {token: async () => null}, extra: [squat]});
  const {tree, unmount} = await settle('token', {params: {id: 'xeris_usdc'}, api});
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Token xUSDC');
  assert.ok(api.calls.some(call => call[0] === 'page' && call[1] === 'tokens' && call[2].limit === 100));
  unmount();
});

test('Testnet: one exact read for the token, holders under the guard, no money, and "Too many" for a holder list too large', async () => {
  const api = mvmntApi({network: 'testnet', overrides: {holdersPage: async () => { throw tooMany(); }}});
  const {tree, unmount} = await settle('token', {params: {id: 'lp_mvmnt_764612'}, network: 'testnet', api});
  assert.equal(api.count('token'), 2, 'the token, and the pool\'s other token for its symbol');
  assert.equal(api.calls[0][0], 'token');
  assert.match(words(all(tree, cls('market-holders-section'))[0]), /Too many to list here\. Open a token or pool by its ID\./);
  assert.equal(all(tree, node => node.type === 'fiat').length, 0);
  assert.match(words(all(tree, cls('market-price'))[0]), /^1 MVMNT = 0\.0006424 wXRSIn the pool: 321,212\.1 wXRS$/);
  unmount();
});

test('the browser tab is the joined parts "Token · MVMNT", so no pattern ever holds a symbol', async () => {
  const before = globalThis.document;
  globalThis.document = {title: ''};
  try {
    const made = await settle('token', {params: {id: 'lp_mvmnt_764612'}, api: mvmntApi()});
    assert.equal(globalThis.document.title, 'Token · MVMNT · Xeris Mainnet Beta Explorer');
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

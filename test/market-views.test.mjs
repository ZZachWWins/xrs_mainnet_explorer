// Tokens, one token, pools, contracts and one contract (src/market-views.mjs): what each page
// shows from answers shaped like the node's today, the exact amounts, the plain words, the
// bubbles, the loading and failure states, the pool's price history with and without its
// module, and the page's styles. A small React stand-in renders the whole tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as chartsModule from '../src/charts.mjs';
import {createMarketViews, unitsText, ratioText, poolPriceText, percentText, shareFraction, feeFraction, contractKind, clean, pairName,
  poolShape, samplePrice, samplePicoDollars, stepPath, stepArea, unwatched, heldIndex, rawAmount, tickFigure, MARKET_TEXT, PRICE_POOL} from '../src/market-views.mjs';
import {setNumberLocale} from '../src/numbers.mjs';
import {ratioText as tokenValueRatio} from '../src/token-value.mjs';
import {shortIdentifier} from '../src/activity.mjs';
import {createVerifiedTokens} from '../src/verified-tokens.mjs';

const OWNER = 'HJBaUVbGbRm1JFt6kuC9koxvx2H5NuPsxt4cMuR315iX', V1 = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL';
const SIG = '2DbuhMZLxsRxQkSUiYrnhkHbuPR4hTmRszVjiRTFKqsyAXAgqKNVd5DpT2ch23c9bp5dFU36DGCw8FmX7wX2Moqz';

// ---- A small React: function and class components, hooks per instance.
function createReact() {
  const stores = new Map(), effects = [], cleanups = [];
  let current = null;
  const React = {
    Fragment: 'fragment',
    Component: class { constructor(props) { this.props = props; this.state = {}; } },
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
      const key = path + ':' + (type.name || 'anonymous');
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
const flush = async () => { for (let index = 0; index < 8; index++) await new Promise(resolve => setTimeout(resolve, 0)); };
const terms = tree => all(tree, node => node.type === 'term').map(node => node.props['data-term']);
const links = tree => all(tree, node => node.type === 'Link').map(node => ({to: node.props.to, text: words(node)}));

// ---- Answers shaped like the node's today (see the node-data map).
const TOKENS = [
  {created_slot: 0, current_supply: 35101886, decimals: 6, max_supply: 1000000000000000, mint_authority: V1, mint_policy: 'Standard', name: 'Xeris USD Coin', rwa_metadata: null, symbol: 'xUSDC', token_id: 'xeris_usdc'},
  {created_slot: 0, current_supply: 2466055199338, decimals: 9, max_supply: '700000000000000000', mint_authority: V1, mint_policy: 'Standard', name: 'Wrapped XRS', rwa_metadata: null, symbol: 'wXRS', token_id: 'xrs_native'},
];
const POOLS = [{apr: 0.05, fee_bps: 30, is_active: true, lp_holder_count: 2, pool_id: PRICE_POOL, price_a_in_b: '0.00001423', price_b_in_a: '70254.20797441',
  reserve_a: 2466055199338, reserve_b: 35101886, token_a: 'xrs_native', token_b: 'xeris_usdc', total_lp_shares: 9302619198, total_value_locked: 70.203772, volume_24h: 0.03321271992964857}];
const CONTRACTS = [{contract_id: 'xeris_pq_keys', created_slot: 0, is_active: true, owner: 'protocol', type: 'PqKeyRegistry'},
  {contract_id: PRICE_POOL, created_slot: 27201, is_active: true, owner: OWNER, type: 'Swap'}];
const SWAP_STATE = {fee_bps: 30, lp_shares: {BURNED_LIQUIDITY_000000000000000000000: 1000, [OWNER]: 9302618198}, price_observations: [],
  reserve_a: 2466055199338, reserve_b: 35101886, token_a: 'xrs_native', token_b: 'xeris_usdc', total_shares: 9302619198};
const SWAP = {contract_id: PRICE_POOL, contract_type: 'swap', created_slot: 27201, is_active: true, owner: OWNER, state: SWAP_STATE, params: SWAP_STATE};
const REGISTRY = {contract_id: 'xeris_pq_keys', contract_type: 'Recorded contract', raw_contract_type: 'PqKeyRegistry', created_slot: 0, is_active: true, owner: 'protocol',
  state: {PqKeys: {total_pq_transactions: 0, total_registered: 3, total_rotations: 0, keys: {[V1]: {active: true, pq_public_key_bytes: [103, 165, 7]}}}}};

// The node reads as explorer-api.mjs gives them: one page, one exact token, symbols by ID, one pool's state.
// The whole-list reads (tokens(), holders(), contracts(), pools()) fail the test if a page ever calls them.
const pageOf = (rows, total = rows.length) => ({rows, next: null, total, cut: false, stopped: false});
function fakeApi(overrides = {}) {
  const calls = [];
  const answer = (name, value) => (...args) => { calls.push(name); const result = overrides[name] ?? value; return typeof result === 'function' ? result(...args) : Promise.resolve(result); };
  const never = name => () => { calls.push(name); throw new Error(name + '() reads a whole list'); };
  return {calls, tokens: never('tokens'), holders: never('holders'), contracts: never('contracts'), pools: never('pools'),
    token: answer('token', id => Promise.resolve(TOKENS.find(row => row.token_id === id) || null)),
    tokenMeta: answer('tokenMeta', ids => Promise.resolve(new Map(TOKENS.filter(row => ids.includes(row.token_id)).map(row => [row.token_id, row])))),
    page: answer('page', kind => Promise.resolve(pageOf(kind === 'pools' ? POOLS : kind === 'contracts' ? CONTRACTS : TOKENS))),
    poolState: answer('poolState', id => Promise.resolve(id === PRICE_POOL ? {...SWAP_STATE, is_active: true} : null)),
    contract: answer('contract', id => Promise.resolve(id === PRICE_POOL ? SWAP : REGISTRY))};
}

// The kit: bubbles carry their glossary id; a value shows which amount it was asked for; the price is $0.01423.
// `ratios`: the money also prices a token through its pool and the XRS / xUSDC pool (xrsQuote and fromRatio).
function fakeKit(h, {price = true, ratios = false} = {}) {
  const money = {
    ...(ratios ? {xrsQuote: () => ({numerator: '35101886', denominator: '2466055199338'}),
      fromRatio: (n, d, {via}) => via ? {text: '$' + (Number(n) / Number(d) * 0.01423).toPrecision(2)} : null} : {}),
    unitPrice: () => price ? {text: '$0.01423'} : null,
    fromUsdMicros: (micros, {decimals = 6, minSignificant} = {}) => {
      if (!price) return null;
      const value = Number(BigInt(micros)) / 10 ** decimals;
      return {text: '$' + (minSignificant ? value.toPrecision(minSignificant) : value.toFixed(2))};
    },
  };
  return {
    t: value => value, useMoney: () => price ? money : null,
    Term: ({id, children}) => h('term', {'data-term': id}, children),
    Hint: ({id}) => h('term', {'data-term': id}),
    Fiat: ({raw, usdMicros, decimals, className}) => !price ? null : h('fiat', {className, 'data-raw': raw ?? null, 'data-micros': usdMicros ?? null, 'data-decimals': decimals ?? null},
      usdMicros != null ? '$' + (Number(usdMicros) / 10 ** (decimals ?? 6)).toFixed(2) : raw != null ? '$' + (Number(raw) * 0.01423 / 1e9).toFixed(2) : ''),
    NameTag: ({address}) => address === V1 ? h('span', {className: 'name-tag'}, 'Validator') : null,
  };
}

const START = Date.UTC(2026, 10, 24, 1, 19, 44), NOW = Date.UTC(2026, 10, 30, 12);
function sample(timeMs, a, b, event, slot) {
  return {timeMs, kind: 'change', source: 'seed', slot, blockHash: null, signature: SIG, event, numerator: String(b), denominator: String(a),
    reserveA: String(a), reserveB: String(b), totalLpShares: null, feeBps: 30, circulatingRaw: null, marketCapQuoteRaw: null};
}
const HISTORY = {range: 'all', fromMs: START, toMs: NOW, recordingSinceMs: null, seededThroughMs: NOW, recordedIncluded: false, thinned: false, samples: [
  sample(START, 709700000000, 10099031, 'pool_created', 27201),
  sample(Date.UTC(2026, 10, 24, 18, 45, 2), 1412242079735, 20101886, 'liquidity_added', 47595),
  sample(Date.UTC(2026, 10, 28, 19, 30, 56), 2466055199338, 35101886, 'liquidity_added', 156168),
  {...sample(Date.UTC(2026, 10, 30, 6), 2466055199338, 35101886, null, 192000), kind: 'heartbeat', source: 'recorded', signature: null, blockHash: 'a'.repeat(64)}]};

function page(view, {api = fakeApi(), params = {}, location = null, price = true, importModule, network = 'mainnet', verified, wording = null, history, ratios = false, tools: more = {}} = {}) {
  const harness = createReact(), h = harness.React.createElement;
  const loads = [];
  const imports = importModule ?? (async path => {
    if (path === './charts.mjs') return chartsModule;
    if (path === './price-history.mjs') return {createPriceHistory: () => ({load: async range => { loads.push(range); return {...HISTORY, range}; }})};
    throw new Error('Unknown module ' + path);
  });
  const kit = fakeKit(h, {price, ratios});
  if (wording) kit.t = value => wording[value] ?? value;
  const Route = createMarketViews(harness.React, {Link: 'Link', api, kit, network, useParams: () => params, useLocation: () => location,
    useNavigate: () => () => {}, importModule: imports, now: () => NOW, verified, history, ...more});
  const element = h(Route, {view, Fallback: () => h('compiled', null, 'compiled view')});
  return {api, loads, element, render: () => harness.render(element), unmount: harness.unmount};
}
async function settle(view, options) {
  const made = page(view, options);
  made.render(); await flush(); made.render(); await flush();
  return {...made, tree: made.render()};
}

// ---- Exact amounts and plain words ---------------------------------------------------

test('amounts are whole tokens worked out digit by digit with each token\'s decimals', () => {
  setNumberLocale('en-US');
  assert.equal(unitsText(2466055199338, 9), '2,466.055199338');
  assert.equal(unitsText('35101886', 6), '35.101886');
  assert.equal(unitsText(2466055199338, 9, {places: 2}), '2,466.06');
  assert.equal(unitsText(35101886, 6, {places: 2}), '35.10');
  assert.equal(unitsText(1, 6, {places: 2}), '<0.01');
  assert.equal(unitsText('18446744073709551615', 9), '18,446,744,073.709551615');
  assert.equal(unitsText('18446744073709551616', 9), null);
  for (const bad of [-1, 1.5, '01', 'x', null, 2 ** 60]) assert.equal(unitsText(bad, 6), null, String(bad));
  assert.equal(unitsText(1, 19), null);
  assert.equal(rawAmount('0'), 0n);
});

test('a pool\'s price is said the way people say it, never as the raw-unit ratio', () => {
  assert.equal(poolPriceText(2466055199338, 9, 35101886, 6), '0.01423');
  assert.equal(poolPriceText(35101886, 6, 2466055199338, 9), '70.25');
  assert.equal(poolPriceText(0, 9, 1, 6), null);
  assert.equal(ratioText(1n, 3n), '0.3333');
  assert.equal(ratioText(0n, 3n), '0');
  // Dollars for one whole XRS: numerator × 10^9 / denominator / 10^6.
  const at = {numerator: '35101886', denominator: '2466055199338'};
  assert.ok(Math.abs(samplePrice(at) - 0.014234) < 1e-6);
  assert.equal(samplePicoDollars(at), 14234022826n);
});

test('fees and shares are percents in the reader\'s writing, never 100% unless it is all', () => {
  assert.equal(percentText(feeFraction(30), 'en-US'), '0.3%');
  assert.equal(percentText(feeFraction(30), 'de-DE'), '0,3 %');
  assert.equal(percentText(feeFraction(100), 'en-US'), '1%');
  assert.equal(feeFraction(10_000), null);
  assert.equal(shareFraction(5, 5), 1);
  assert.equal(percentText(shareFraction(999999, 1000000), 'en-US'), '99.99%');
  assert.equal(percentText(shareFraction(1, 10_000_000), 'en-US'), '<0.01%');
  assert.equal(shareFraction(6, 5), null);
  assert.equal(percentText(null), '—');
});

test('a contract\'s kind is plain words; an unknown one is the node\'s name in sentence case', () => {
  assert.deepEqual(contractKind('Swap'), {name: 'Liquidity pool', known: true});
  assert.deepEqual(contractKind('PqKeyRegistry'), {name: 'Post-quantum key registry', known: true});
  assert.deepEqual(contractKind('TimeLockV2'), {name: 'Time lock v2', known: false});
  assert.deepEqual(contractKind(''), {name: 'Contract', known: true});
  assert.equal(clean('x‮USDC\n  coin'), 'xUSDC coin');
  assert.equal(clean('a'.repeat(50), 10), 'a'.repeat(9) + '…');
  const tokens = new Map(TOKENS.map(row => [row.token_id, row]));
  assert.equal(pairName(poolShape(POOLS[0]), tokens), 'wXRS / xUSDC');
  assert.equal(pairName(poolShape(POOLS[0]), new Map()), 'xrs_native / xeris_usdc');
  assert.equal(poolShape({token_a: 'a', token_b: 'b', reserve_a: -1, reserve_b: 1}), null);
});

test('the price line holds level until a change, then moves straight to the new level', () => {
  assert.equal(stepPath([10, 50, 90], [100, 80, 60], 120), 'M10,100H50V80H90V60H120');
  assert.equal(stepPath([], [], 10), '');
  assert.equal(heldIndex([10, 50, 90], 70), 1);
  assert.equal(heldIndex([10, 50, 90], 5), 0);
  assert.equal(heldIndex([], 5), -1);
});

test('a stretch nobody watched breaks the price line where the price differs on either side', () => {
  const at = (numerator, denominator, gapBefore) => ({numerator: String(numerator), denominator: String(denominator), gapBefore});
  assert.equal(unwatched(at(1, 2), at(3, 4, true)), true);
  assert.equal(unwatched(at(1, 2), at(2, 4, true)), false, 'the same price on both sides held through');
  assert.equal(unwatched(at(1, 2), at(3, 4, false)), false);
  // The earlier level ends at its own point; the line starts again at the point after the gap.
  assert.equal(stepPath([10, 50, 90], [100, 80, 60], 120, [false, false, true]), 'M10,100H50V80M90,60H120');
  assert.equal(stepArea([10, 50, 90], [100, 80, 60], 120, 200, [false, false, true]), 'M10,100H50V80H50V200H10ZM90,60H120V200H90Z');
  assert.equal(stepArea([10, 50], [100, 80], 120, 200), 'M10,100H50V80H120V200H10Z');
});

// ---- Pages ---------------------------------------------------------------------------

test('the Tokens and token addresses are drawn by the token pages, and never read a whole list', async () => {
  const api = fakeApi();
  const {tree, unmount} = await settle('tokens', {api});
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Tokens');
  assert.match(words(all(tree, cls('page-lede'))[0]), /^Every token on Xeris\. Look one up by name, symbol or ID\.$/);
  assert.ok(!api.calls.includes('tokens') && !api.calls.includes('holders') && !api.calls.includes('contracts'));
  unmount();
  const one = await settle('token', {params: {id: 'xeris_usdc'}, api: fakeApi()});
  assert.equal(words(all(one.tree, node => node.type === 'h1')[0]), 'Token xUSDC');
  assert.ok(!one.api.calls.includes('tokens'));
  one.unmount();
});

test('Pools: the price pool keeps its box, then every pool in a table of 25 with the pair, its price, what it holds and the fee', async () => {
  const {tree, api, unmount} = await settle('pools');
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Pools');
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Pools hold two tokens so people can swap one for the other. The price comes from what is in them.');
  const card = all(tree, cls('market-pool'))[0];
  assert.equal(words(all(card, cls('market-pool-title'))[0]), 'wXRS / xUSDC');
  const shown = words(card);
  assert.match(shown, /XRS price1 XRS = \$0\.014231 wXRS = 0\.01423 xUSDC/);
  assert.match(shown, /Liquidity\$70\.202,466\.055199338 wXRS\$35\.0935\.101886 xUSDC\$35\.10/);
  assert.match(shown, /Pool fee0\.3%/);
  assert.deepEqual(terms(card), ['xrs-price', 'liquidity', 'pool-fee']);
  assert.ok(links(card).some(item => item.to === '/contract/' + PRICE_POOL && item.text === 'View pool'));
  // The node's apr, volume and value fields are not measured figures, and the raw ratio is never shown.
  assert.doesNotMatch(shown, /0\.05\b|0\.0332|70\.2037|0\.00001423|WXRS|XUSDC|VIEW/);
  assert.match(words(tree), /All poolsPage 1Pools: 1/);
  const table = all(tree, cls('market-pool-table'))[0];
  assert.deepEqual(all(table, node => node.type === 'th').map(words), ['Pair', 'Price in the pool', 'In the pool', 'Fee']);
  assert.match(words(all(table, node => node.type === 'tr')[1]), /^wXRS \/ xUSDCxrs-xusdc-mainnet-v11 wXRS = 0\.01423 xUSDC2,466\.055199338 wXRS35\.101886 xUSDC0\.3%$/);
  for (const cell of all(table, node => node.type === 'td')) assert.ok(cell.props['data-label']);
  assert.deepEqual(api.calls.filter(call => call === 'page'), ['page']);
  assert.ok(!api.calls.includes('tokens'));
  unmount();
});

test('Pools: one page per read, the pager carries the cursor, and a later page has no price box', async () => {
  const asked = [];
  const api = fakeApi({page: (kind, options) => { asked.push([kind, options]); return Promise.resolve({...pageOf(POOLS, 66), next: PRICE_POOL}); }});
  let made = await settle('pools', {api});
  assert.deepEqual(asked[0], ['pools', {limit: 25, after: null}]);
  assert.match(words(made.tree), /Pools: 66/);
  const pager = all(made.tree, node => node.type === 'nav')[0];
  assert.equal(pager.props['aria-label'], 'Pool pages');
  assert.deepEqual(links(pager), [{to: '/pools?after=' + PRICE_POOL + '&page=2', text: 'Next'}]);
  made.unmount();
  made = await settle('pools', {api, location: {search: '?after=' + PRICE_POOL + '&page=2'}});
  assert.deepEqual(asked.at(-1), ['pools', {limit: 25, after: PRICE_POOL}]);
  assert.equal(all(made.tree, cls('market-pool')).length, 0);
  assert.match(words(made.tree), /Page 2/);
  assert.deepEqual(links(all(made.tree, node => node.type === 'nav')[0]).map(item => item.text), ['First', 'Previous', 'Next']);
  made.unmount();
});

test('without a price the pool still reads in its own terms', async () => {
  const {tree, unmount} = await settle('pools', {price: false});
  assert.match(words(all(tree, cls('market-pool'))[0]), /XRS price1 wXRS = 0\.01423 xUSDCLiquidity2,466\.055199338 wXRS35\.101886 xUSDCPool fee0\.3%/);
  unmount();
});

test('a list past the size the browser takes says there are too many to list, not that the network failed', async () => {
  const tooMany = () => Promise.reject(Object.assign(new Error('Too many to list here. Open a token or pool by its ID.'), {code: 'TOO_MANY'}));
  for (const view of ['pools', 'contracts']) {
    const {tree, unmount} = await settle(view, {api: fakeApi({page: tooMany})});
    assert.match(words(tree), /Too many to list here\. Open a token or pool by its ID\./);
    assert.doesNotMatch(words(tree), /could not be loaded|Try again/);
    unmount();
  }
});

test('Contracts: 25 per page, plain kinds as words, the network as owner, an owner address as a link, and active as a word', async () => {
  const {tree, api, unmount} = await settle('contracts');
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Contracts');
  assert.deepEqual(all(tree, node => node.type === 'th').map(words), ['Contract', 'Kind', 'Owner', 'Status']);
  assert.deepEqual(terms(all(tree, node => node.type === 'thead')[0]), ['contract-owner']);
  const rows = all(tree, node => node.type === 'tr').slice(1);
  assert.match(words(rows[0]), /^xeris_pq_keysPost-quantum key registryNetworkActive$/);
  assert.match(words(rows[1]), /^xrs-xusdc-mainnet-v1wXRS \/ xUSDCLiquidity poolHJBaUV…R315iXActive$/);
  assert.ok(links(rows[1]).some(item => item.to === '/account/' + OWNER));
  // A kind is never a boxed chip.
  for (const cell of all(tree, node => node.props?.['data-label'] === 'Kind')) assert.deepEqual(all(cell, node => /chip|badge|rounded|uppercase/.test(node.props?.className || '')), []);
  assert.ok(!api.calls.includes('contracts') && !api.calls.includes('tokens'));
  unmount();
});

test('a pool\'s page: named by its pair, the pool first, its facts beside it, its history, and the raw state closed at the end', async () => {
  const {tree, loads, unmount} = await settle('contract', {params: {id: PRICE_POOL}});
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'wXRS / xUSDC pool');
  assert.deepEqual(links(all(tree, cls('record-head'))[0])[0], {to: '/pools', text: 'Back to Pools'});
  const lead = words(all(tree, cls('market-lead'))[0]);
  assert.match(lead, /1 XRS = \$0\.01423.*\$70\.20.*2,466\.055199338 wXRS.*35\.101886 xUSDC.*0\.3%/);
  const facts = words(all(tree, cls('market-facts'))[0]);
  assert.match(facts, /KindLiquidity poolOwnerHJBaUV…R315iXTokenswXRSxUSDCShare of supplywXRS 100%xUSDC 100%Created inBlock 27,201StatusActive/);
  assert.deepEqual(loads, ['all']);
  const frame = all(tree, cls('chart-frame'))[0];
  assert.match(words(frame), /^Price over time/);
  assert.deepEqual(all(frame, node => node.type === 'button').map(words), ['7 days', '30 days', '90 days', 'All', 'Show table']);
  const step = all(frame, cls('market-step'))[0];
  assert.match(step.props.d, /^M[\d.]+,[\d.]+H[\d.]+V[\d.]+H/);
  // No round dot anywhere in the drawing.
  assert.deepEqual(all(frame, node => node.type === 'circle'), []);
  const events = all(tree, cls('market-events'))[0];
  const rows = all(events, node => node.type === 'tr').slice(1);
  assert.equal(rows.length, 3, 'only the changes, newest first');
  assert.match(words(rows[2]), /Pool created709\.7 wXRS10\.099031 xUSDC\$0\.01423/);
  assert.ok(links(rows[0]).some(item => item.to === '/tx/' + SIG));
  const raw = all(tree, cls('market-raw'))[0];
  assert.equal(raw.type, 'details');
  assert.ok(!raw.props.open);
  assert.equal(words(all(raw, node => node.type === 'summary')[0]), 'Contract state as the node reports it');
  assert.doesNotMatch(words(tree), /read-only|raw token units/i);
  assert.doesNotMatch(words(tree), /SWAP|XRS-XUSDC|Contract Data|Reserve A/);
  unmount();
});

test('a moment inside a stretch nobody watched shows no price on the chart\'s pointer, and a recorded moment still does', async () => {
  const samples = [...HISTORY.samples.slice(0, 2), {...HISTORY.samples[2], gapBefore: true}];
  let asked = null;
  const priceAt = (list, timeMs) => { asked = timeMs; return null; };
  const importModule = async path => path === './charts.mjs' ? chartsModule
    : {priceAt, createPriceHistory: () => ({load: async () => ({...HISTORY, samples})})};
  const made = page('contract', {params: {id: PRICE_POOL}, importModule});
  made.render(); await flush(); made.render(); await flush();
  let tree = made.render();
  const step = all(tree, cls('market-step'))[0];
  const moves = [...step.props.d.matchAll(/M([\d.]+),/g)].map(match => Number(match[1]));
  assert.equal(moves.length, 2, 'the line starts again after the gap');
  const before = Number(step.props.d.slice(0, step.props.d.lastIndexOf('M')).match(/H([\d.]+)V[\d.]+$/)[1]);
  const plot = () => all(made.render(), cls('chart-plot'))[0];
  const box = {getBoundingClientRect: () => ({left: 0, width: 640})};
  plot().props.onPointerMove({currentTarget: box, clientX: (before + moves[1]) / 2});
  tree = made.render();
  assert.match(words(all(tree, cls('chart-tip'))[0]), /1 XRS = —$/);
  assert.ok(asked > samples[1].timeMs && asked < samples[2].timeMs, 'the history module is asked for that moment');
  plot().props.onPointerMove({currentTarget: box, clientX: before - 0.2});
  tree = made.render();
  assert.match(words(all(tree, cls('chart-tip'))[0]), /1 XRS = \$0\.01423/);
  made.unmount();
});

test('a pool\'s page is whole without its history when the module cannot be fetched', async () => {
  const {tree, unmount} = await settle('contract', {params: {id: PRICE_POOL}, importModule: () => Promise.reject(new Error('missing'))});
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'wXRS / xUSDC pool');
  assert.doesNotMatch(words(tree), /Price over time|Pool history|Loading/);
  assert.equal(all(tree, cls('market-raw')).length, 1);
  unmount();
});

test('a pool\'s page is whole without its history when the history read gives nothing', async () => {
  const importModule = async path => path === './charts.mjs' ? chartsModule : {createPriceHistory: () => ({load: async () => null})};
  const {tree, unmount} = await settle('contract', {params: {id: PRICE_POOL}, importModule});
  assert.doesNotMatch(words(tree), /Price over time|Pool history/);
  unmount();
});

test('a pool opened from Contracts goes back to Contracts; on Testnet no history is asked for', async () => {
  let fetched = 0;
  const importModule = async () => { fetched++; throw new Error('not asked'); };
  const {tree, unmount} = await settle('contract', {params: {id: PRICE_POOL}, location: {state: {from: 'contracts'}}, network: 'testnet', importModule});
  assert.deepEqual(links(all(tree, cls('record-head'))[0])[0], {to: '/contracts', text: 'Back to Contracts'});
  assert.equal(fetched, 0);
  unmount();
});

// A user token calling itself "XRS", and a token the Xeris list hides, each in a pool with wXRS.
const FAKE_XRS = {token_id: 'fake_xrs', name: 'XRS', symbol: 'XRS', decimals: 9, current_supply: '5000000000000', max_supply: '5000000000000', mint_authority: OWNER, created_slot: 77};
const SECRET = {token_id: 'secret_tok', name: 'Rude Name', symbol: 'RUDE', decimals: 9, current_supply: '5000000000000', max_supply: '5000000000000', mint_authority: OWNER, created_slot: 78};
const userPool = token => ({contract_id: 'pool_' + token, contract_type: 'swap', created_slot: 90, is_active: true, owner: OWNER,
  state: {token_a: token, token_b: 'xrs_native', reserve_a: 5000000000000, reserve_b: 9000000000000, fee_bps: 30}});
const userApi = () => {
  const rows = [...TOKENS, FAKE_XRS, SECRET], pools = [FAKE_XRS, SECRET].map(token => ({pool_id: 'pool_' + token.token_id, ...userPool(token.token_id).state, is_active: true}));
  return fakeApi({token: id => Promise.resolve(rows.find(row => row.token_id === id) || null),
    tokenMeta: ids => Promise.resolve(new Map(rows.filter(row => ids.includes(row.token_id)).map(row => [row.token_id, row]))),
    contract: id => Promise.resolve(id.startsWith('pool_') ? userPool(id.slice(5)) : REGISTRY),
    page: kind => Promise.resolve(pageOf(kind === 'pools' ? pools : kind === 'contracts'
      ? pools.map(pool => ({contract_id: pool.pool_id, created_slot: 90, is_active: true, owner: OWNER, type: 'Swap'})) : rows))});
};
const hiding = () => createVerifiedTokens({networks: {mainnet: []}, hidden: {mainnet: [{token_id: 'secret_tok', added: '2026-11-30'}]}});

test('a pool of a token calling itself XRS names it with its ID after the symbol, in the title, the facts and the figures', async () => {
  const {tree, unmount} = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi()});
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'XRS fake_xrs / wXRS pool');
  const facts = words(all(tree, cls('market-facts'))[0]);
  assert.match(facts, /TokensXRS fake_xrswXRS/);
  assert.match(facts, /Share of supplyXRS fake_xrs 100%/);
  assert.match(words(all(tree, cls('market-lead'))[0]), /1 XRS fake_xrs = 1\.80? wXRS.*5,000 XRS fake_xrs/);
  unmount();
  // The title is a slot template: a translation moves the word "pool", and the pair stays chain text in its own part.
  const moved = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), wording: {'{pair} pool': 'Pool {pair}'}});
  const heading = all(moved.tree, node => node.type === 'h1')[0];
  assert.equal(words(heading), 'Pool XRS fake_xrs / wXRS');
  assert.equal(all(heading, cls('market-pair'))[0].props.translate, 'no');
  moved.unmount();
});

test('a pool of a hidden token names it only by its ID, never by its name or symbol', async () => {
  const {tree, unmount} = await settle('contract', {params: {id: 'pool_secret_tok'}, api: userApi(), verified: hiding()});
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'secret_tok / wXRS pool');
  assert.match(words(all(tree, cls('market-facts'))[0]), /Tokenssecret_tokwXRS/);
  assert.doesNotMatch(words(all(tree, cls('market-cards'))[0]), /RUDE|Rude Name/);
  unmount();
});

test('Contracts names its pools by the same rule, from the first page of pools, and never reads the whole list of pools', async () => {
  const api = userApi();
  const {tree, unmount} = await settle('contracts', {api, verified: hiding()});
  const rows = all(tree, node => node.type === 'tr').slice(1).map(words);
  assert.match(rows[0], /^pool_fake_xrsXRS fake_xrs \/ wXRS/);
  assert.match(rows[1], /^pool_secret_toksecret_tok \/ wXRS/);
  assert.doesNotMatch(words(tree), /RUDE/);
  assert.ok(!api.calls.includes('pools'), 'the whole list of pools is never read');
  unmount();
});

test('another contract: its kind as the title, its plain facts, the registry\'s addresses and the same closed raw state', async () => {
  const {tree, unmount} = await settle('contract', {params: {id: 'xeris_pq_keys'}});
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Post-quantum key registry');
  assert.deepEqual(links(all(tree, cls('record-head'))[0])[0], {to: '/contracts', text: 'Back to Contracts'});
  assert.match(words(all(tree, cls('market-facts'))[0]), /KindPost-quantum key registryOwnerNetworkCreated inAt the start of the chainStatusActiveRegistered keys3/);
  assert.ok(words(tree).includes('Registered addresses' + shortIdentifier(V1) + 'Validator'));
  // Byte lists stay on one line each in the raw state.
  assert.match(words(all(tree, node => node.type === 'pre')[0]), /\[103, 165, 7\]/);
  unmount();
});

test('a contract the node does not hold is not found, with no try again; one that cannot be read still offers it', async () => {
  let made = await settle('contract', {params: {id: 'nope'}, api: fakeApi({contract: () => Promise.reject(Object.assign(new Error('Contract not found'), {status: 404}))})});
  assert.equal(words(all(made.tree, node => node.type === 'h1')[0]), 'Contract');
  assert.match(words(made.tree), /Contract not found/);
  assert.doesNotMatch(words(made.tree), /could not be|Try again/);
  made.unmount();
  made = await settle('contract', {params: {id: 'nope'}, api: fakeApi({contract: () => Promise.resolve(null)})});
  assert.match(words(made.tree), /Contract not found/);
  made.unmount();
  made = await settle('contract', {params: {id: PRICE_POOL}, api: fakeApi({contract: () => Promise.reject(Object.assign(new Error('busy'), {status: 404, retryable: true}))})});
  assert.match(words(made.tree), /This contract could not be loaded\s*The network could not be reached\.\s*Try again/);
  made.unmount();
});

test('an address the module does not draw shows the compiled view', () => {
  const made = page('validators');
  assert.match(words(made.render()), /compiled view/);
});

test('every fixed text is sentence case and free of disclaimers', () => {
  for (const value of MARKET_TEXT) {
    assert.doesNotMatch(value, /read-only|not financial|disclaimer|about these values/i, value);
    assert.ok(!/[A-Z]{4,}/.test(value.replace(/XRS|USDC/g, '')), value);
  }
});

test('the page\'s styles use tokens, shape tokens and no capitals', () => {
  const css = readFileSync(new URL('../src/styles/84-market.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|text-transform:uppercase|letter-spacing:\.[1-9]/i);
  for (const corner of [...css.matchAll(/border(?:-[a-z]+){0,2}-radius:([^;}]+)/g)].map(match => match[1]))
    assert.match(corner, /^(?:0|var\(--x-radius(?:-small|-card)?,(?:4|6|10)px\))$/, 'corner ' + corner);
  assert.doesNotMatch(css, /border-(?:left|right):\s*[2-9]px/);
  assert.match(css, /@media\(max-width:767px\)/);
  // The raw state keeps its open and closed arrow; two amounts in a phone card start at the label's edge.
  assert.match(css, /\.market-raw summary\{display:list-item/);
  assert.doesNotMatch(css, /market-raw summary\{display:flex/);
  const phone = css.slice(css.indexOf('@media(max-width:767px)'));
  assert.match(phone, /\.market-table \.market-stack\{align-items:flex-start\}/);
});

test('the build publishes the page module without preloading it and routes the five addresses through it', () => {
  const read = path => readFileSync(new URL('../dist/' + path, import.meta.url), 'utf8');
  assert.ok(read('market-views.mjs').includes('createMarketViews'));
  assert.ok(!read('index.html').includes('href="/market-views.mjs"'));
  const bundle = read('assets/explorer-ui.js');
  for (const [path, view, fallback] of [['/tokens', 'tokens', 'iv'], ['/token/:id', 'token', 'cv'], ['/pools', 'pools', 'pv'], ['/contracts', 'contracts', 'uv'], ['/contract/:id', 'contract', 'dv']])
    assert.ok(bundle.includes(`path:"${path}",element:a.jsx(typeof XerisMarketRoute==="function"?XerisMarketRoute:${fallback},{view:"${view}",Fallback:${fallback}})`), path);
  const styles = read('experience.css');
  assert.ok(styles.indexOf('.market-card') > 0 && styles.indexOf('.market-card') < styles.lastIndexOf('.name-tag{padding:0'));
});

// ---- Drawn before named, owners, and one price writer ----------------------------------------

const LAUNCH_POOLS = Array.from({length: 25}, (_, index) => {
  const id = 'lp_m' + String(index).padStart(4, '0');
  return {pool_id: id + '_xrs_pool', token_a: id, token_b: 'xrs_native', reserve_a: '1000000000', reserve_b: '2000000000', fee_bps: 30, is_active: true};
});
const LAUNCH_TOKENS = LAUNCH_POOLS.map(pool => ({token_id: pool.token_a, symbol: 'M' + pool.token_a.slice(-4), name: 'Moon ' + pool.token_a.slice(-4), decimals: 9}));

test('Pools are drawn as soon as the page of pools arrives, and the symbols fill in after one read; the network\'s own need none', async () => {
  let land;
  const metas = [];
  const api = fakeApi({page: kind => Promise.resolve(pageOf(kind === 'pools' ? [...POOLS, ...LAUNCH_POOLS] : [])),
    tokenMeta: ids => { metas.push(ids); return new Promise(resolve => { land = () => resolve(new Map(LAUNCH_TOKENS.slice(0, 10).map(row => [row.token_id, row]))); }); }});
  const made = page('pools', {api});
  made.render(); await flush(); made.render(); await flush();
  let tree = made.render();
  const table = () => all(tree, cls('market-pool-table'))[0];
  assert.ok(table(), 'the table is drawn before the symbols land');
  assert.equal(all(table(), node => node.type === 'tr').length - 1, 26);
  assert.match(words(table()), /lp_m0000 \/ wXRS/, 'a token not named yet shows its ID');
  assert.match(words(all(tree, cls('market-pool'))[0]), /wXRS \/ xUSDC/, 'the price pool is named from the bundle at once');
  assert.equal(metas.length, 1, 'one read for the symbols');
  assert.ok(!metas[0].includes('xrs_native') && !metas[0].includes('xeris_usdc'), 'never for the network\'s own tokens');
  land(); await flush(); made.render(); await flush();
  tree = made.render();
  assert.match(words(table()), /M0000 \/ wXRS/);
  assert.match(words(table()), /lp_m0024 \/ wXRS/, 'a token the read missed keeps its ID');
  assert.equal(api.calls.filter(name => name === 'token').length, 0, 'no second, one-by-one pass for the ones it missed');
  made.unmount();
});

test('Contracts are drawn before their pools are named, with one read of symbols and none one by one', async () => {
  const contracts = LAUNCH_POOLS.map(pool => ({contract_id: pool.pool_id, created_slot: 9, is_active: true, owner: '__launchpad_pool__', type: 'Swap'}));
  let land;
  const api = fakeApi({page: kind => Promise.resolve(pageOf(kind === 'pools' ? LAUNCH_POOLS : contracts)),
    tokenMeta: () => new Promise(resolve => { land = () => resolve(new Map(LAUNCH_TOKENS.map(row => [row.token_id, row]))); })});
  const made = page('contracts', {api});
  made.render(); await flush(); made.render(); await flush();
  let tree = made.render();
  assert.equal(all(tree, node => node.type === 'tr').length - 1, 25);
  assert.match(words(tree), /lp_m0000 \/ wXRS/);
  land(); await flush(); made.render(); await flush();
  tree = made.render();
  assert.match(words(tree), /M0000 \/ wXRS/);
  assert.equal(api.calls.filter(name => name === 'token').length, 0);
  made.unmount();
});

test('a launch pool\'s owner is the launchpad, never a wallet link; any other name that is not an address is written out unlinked', async () => {
  const contracts = [{contract_id: 'lp_zbig_aaaaaa_xrs_pool', created_slot: 9, is_active: true, owner: '__launchpad_pool__', type: 'Swap'},
    {contract_id: 'odd_owner', created_slot: 9, is_active: true, owner: 'some_module', type: 'Escrow'}, ...CONTRACTS];
  const {tree, unmount} = await settle('contracts', {api: fakeApi({page: kind => Promise.resolve(pageOf(kind === 'contracts' ? contracts : []))})});
  const owners = all(tree, node => node.props?.['data-label'] === 'Owner');
  assert.equal(words(owners[0]), 'Launchpad');
  assert.equal(words(owners[1]), 'some_module');
  assert.deepEqual(links(owners[0]), []);
  assert.deepEqual(links(owners[1]), []);
  assert.equal(links(owners[3])[0].to, '/account/' + OWNER, 'a wallet address is still a link');
  unmount();
});

test('a pool\'s price is written by the one writer, the same on its page as on its token\'s page and in the Pools list', async () => {
  // One NINE (9 decimals) for one wXRS: the token page writes "1"; the pool page wrote "1.0000" before.
  const nine = {token_id: 'qa_nines', symbol: 'NINE', name: 'Nines', decimals: 9, current_supply: '1000000000000', max_supply: '1000000000000', mint_authority: OWNER, created_slot: 9};
  const state = {fee_bps: 30, reserve_a: '1000000000000', reserve_b: '1000000000000', token_a: 'qa_nines', token_b: 'xrs_native'};
  const pool = {contract_id: 'a7_nines', contract_type: 'swap', created_slot: 9, is_active: true, owner: '__launchpad_pool__', state, params: state};
  const api = fakeApi({contract: () => Promise.resolve(pool), token: id => Promise.resolve(id === 'qa_nines' ? nine : TOKENS.find(row => row.token_id === id) ?? null)});
  const {tree, unmount} = await settle('contract', {api, params: {id: 'a7_nines'}});
  assert.equal(words(all(tree, cls('market-figure-mid'))[0]), '1 NINE = 1 wXRS');
  assert.equal(poolPriceText('1000000000000', 9, '1000000000000', 9), '1');
  assert.equal(poolPriceText('1', 0, '10000000000000000000', 9), tokenValueRatio(10_000_000_000_000_000_000n, 1_000_000_000n));
  unmount();
});

test('a pool\'s own page isolates each symbol of its price, so one written right to left cannot reorder it', async () => {
  const rtl = {token_id: 't_rtl', symbol: 'אבג', name: 'עברית', decimals: 9, current_supply: '9000000000000000', max_supply: '9000000000000000', mint_authority: OWNER, created_slot: 9};
  const state = {fee_bps: 30, reserve_a: '1000000000000000', reserve_b: '9000000000000', token_a: 't_rtl', token_b: 'xrs_native'};
  const pool = {contract_id: 'a_pool_rtl_xrs', contract_type: 'swap', created_slot: 9, is_active: true, owner: OWNER, state, params: state};
  const api = fakeApi({contract: () => Promise.resolve(pool), token: id => Promise.resolve(id === 't_rtl' ? rtl : TOKENS.find(row => row.token_id === id) ?? null)});
  const {tree, unmount} = await settle('contract', {api, params: {id: 'a_pool_rtl_xrs'}});
  const price = all(tree, cls('market-figure-mid'))[0];
  assert.deepEqual(all(price, node => node.type === 'bdi').map(words), ['אבג t_rtl', 'wXRS']);
  unmount();
});

test('a pool\'s token links are named by the symbol they show, never by the bare ID (WCAG 2.5.3)', async () => {
  const {tree, unmount} = await settle('contract', {params: {id: PRICE_POOL}});
  const tokens = all(all(tree, cls('market-facts'))[0], node => node.type === 'Link' && /^\/token\//.test(node.props.to));
  assert.deepEqual(tokens.map(node => [node.props.to, words(node), node.props['aria-label']]),
    [['/token/xrs_native', 'wXRS', undefined], ['/token/xeris_usdc', 'xUSDC', undefined]]);
  unmount();
});

// ---- Any pool's past prices, rebuilt by the archive ------------------------------------------

const archivePool = ({result, open = true}) => {
  const asked = [], imported = [];
  const history = {tokenRoutesAvailable: async () => open};
  const importModule = async path => {
    imported.push(path);
    if (path === './charts.mjs') return chartsModule;
    if (path === './price-history.mjs') return {createPriceHistory: options => ({load: async () => null,
      pool: async (poolId, given) => { asked.push({poolId, given, client: options.historyClient === history}); return result; }})};
    throw new Error('Unknown module ' + path);
  };
  return {history, importModule, asked, imported};
};
const replayed = (a, b, slot, timeMs) => ({...sample(timeMs, a, b, 'swap', slot), source: 'archive', feeBps: null});
const READY = (() => {
  const samples = [replayed(5000000000000, 9000000000000, 100, START), replayed(4000000000000, 11250000000000, 500, NOW - 3_600_000)];
  return {status: 'ready', value: {range: 'all', fromMs: START, toMs: NOW - 3_600_000, recordingSinceMs: null, seededThroughMs: null, recordedIncluded: false, thinned: false, samples},
    points: samples.map(item => ({x: item.timeMs, y: Number(item.numerator) / Number(item.denominator), sample: item})),
    ending: {complete: false, throughSlot: 500, reason: 'stopped'}, start: {complete: true, fromSlot: 100},
    priceOf: item => ({n: BigInt(item.numerator) * 10n ** 9n, d: BigInt(item.denominator) * 10n ** 9n})};
})();

test('a pool that is not the price pool: its prices over time from the archive in its own terms, ending where the replay stopped', async () => {
  const made = archivePool({result: READY});
  const {tree, unmount} = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.equal(made.asked.length >= 1, true);
  assert.deepEqual({pool: made.asked[0].poolId, base: made.asked[0].given.base, decimals: made.asked[0].given.decimals, live: made.asked[0].given.live, created: made.asked[0].given.createdSlot, client: made.asked[0].client},
    {pool: 'pool_fake_xrs', base: 'a', decimals: {a: 9, b: 9}, live: {reserve_a: '5000000000000', reserve_b: '9000000000000'}, created: 90, client: true});
  const text = words(tree);
  // The replay stopped at block 500: the chart holds the trades before it, never "every" trade.
  assert.match(text, /Price over timePrice of 1 XRS fake_xrs in wXRS\. Rebuilt from confirmed trades in this pool\./);
  assert.doesNotMatch(text, /every confirmed trade/);
  assert.match(text, /Prices up to block 500\./);
  assert.doesNotMatch(text, /Pool history/, 'the events are in the chart\'s own table view');
  unmount();
});

test('a pool the archive cannot rebuild says so; with no token routes nothing is fetched, not even the chart\'s code', async () => {
  let made = archivePool({result: {status: 'not-replayable'}});
  let shown = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.match(words(shown.tree), /Past prices for this pool are not available\./);
  shown.unmount();
  for (const [result, open] of [[null, true], [READY, false]]) {
    made = archivePool({result, open});
    shown = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
    assert.doesNotMatch(words(shown.tree), /Price over time|Past prices|Prices up to/);
    if (!open) assert.deepEqual(made.imported, []);
    shown.unmount();
  }
  // Testnet has no archive: nothing is asked.
  made = archivePool({result: READY});
  shown = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule, network: 'testnet'});
  assert.deepEqual(made.asked, []);
  shown.unmount();
});

test('a pool\'s chart says "every confirmed trade" only when it holds every one from the pool\'s start to its live reserves', async () => {
  const live = {...READY, ending: {complete: true, throughSlot: 500, reason: 'live'}};
  for (const [result, every, lines] of [
    [live, true, []],
    [{...live, olderLeftOut: true, start: {complete: false, fromSlot: 100}}, false, ['Prices from block 100 on.']],
    [{...READY, ending: {complete: false, throughSlot: 500, reason: 'waiting'}}, false, ['Prices up to block 500.']],
    [{...READY, ending: {complete: false, throughSlot: 500, reason: 'behind'}}, false, ['Prices up to block 500.']],
    [READY, false, ['Prices up to block 500.']]]) {
    const made = archivePool({result});
    const {tree, unmount} = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
    const summary = words(all(tree, cls('chart-summary'))[0]);
    assert.equal(summary, 'Price of 1 XRS fake_xrs in wXRS. ' + (every ? 'Rebuilt from every confirmed trade in this pool.' : 'Rebuilt from confirmed trades in this pool.'), JSON.stringify(result.ending));
    for (const line of lines) assert.ok(all(tree, cls('market-quiet-line')).map(words).includes(line), line);
    unmount();
  }
});

test('a pool\'s chart says what is priced in what: its words, its accessible name and its pointer, each symbol named by the pool table\'s rule', async () => {
  const made = archivePool({result: READY});
  const shown = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule,
    wording: {'Price of 1 {base} in {quote}.': 'Preis von 1 {base} in {quote}.'}});
  const {tree, unmount} = shown;
  const pair = all(tree, cls('market-chart-pair'))[0];
  assert.equal(words(pair), 'Preis von 1 XRS fake_xrs in wXRS.');
  // Each symbol sits in its own isolated place, never translated.
  assert.deepEqual(all(pair, node => node.type === 'bdi').map(node => [words(node), node.props.translate]), [['XRS fake_xrs', 'no'], ['wXRS', 'no']]);
  const plot = all(tree, cls('chart-plot'))[0];
  assert.equal(plot.props['aria-label'], 'Preis von 1 XRS fake_xrs in wXRS.');
  // The pointer says the price of one base token in the quote token.
  plot.props.onKeyDown({key: 'End', preventDefault() {}});
  const tip = words(all(shown.render(), cls('chart-tip'))[0]);
  assert.match(tip, /1 XRS fake_xrs = [\d.,]+ wXRS/);
  unmount();
});

test('a pool chart\'s axis figure is the tick exactly: round ticks stay round, no digit is made up, and a tick above 0 is never 0', () => {
  for (const [tick, want] of [[0, '0'], [1e5, '100,000'], [2e5, '200,000'], [4e5, '400,000'], [1e6, '1,000,000'], [1.5e6, '1,500,000'],
    [1e20, '100,000,000,000,000,000,000'], [0.1 + 0.2, '0.3'], [0.00025, '0.00025'], [4e-19, '0.0000000000000000004'], [1e-20, '0.00000000000000000001']]) {
    assert.equal(tickFigure(tick), want, String(tick));
  }
  // Too small for 36 places, or not a tick at all: no figure.
  for (const tick of [1e-40, -1, NaN, Infinity, '5', null]) assert.equal(tickFigure(tick), '', String(tick));
});

// A pool whose side a is worth a lot of side b (1 wXRS = hundreds of thousands of a launch token), or almost nothing.
const priced = (prices, priceOf) => {
  const samples = prices.map((y, index) => replayed(1000000000, Math.round(y * 1e9), 100 + index, START + index * 3_600_000));
  return {status: 'ready', value: {range: 'all', fromMs: START, toMs: START + prices.length * 3_600_000, recordingSinceMs: null, seededThroughMs: null, recordedIncluded: false, thinned: false, samples},
    points: samples.map((item, index) => ({x: item.timeMs, y: prices[index], sample: item})),
    ending: {complete: true, throughSlot: 100 + prices.length, reason: 'live'}, start: {complete: true, fromSlot: 100}, priceOf};
};
const yTicks = tree => all(tree, node => node.type === 'text' && cls('chart-tick')(node) && node.props.textAnchor === 'end').map(words);

test('a pool chart writes its round axis ticks exactly, never 199,999 for 200,000', async () => {
  const made = archivePool({result: priced([180000, 420000], item => ({n: BigInt(item.numerator), d: BigInt(item.denominator)}))});
  const {tree, unmount} = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  const ticks = yTicks(tree);
  assert.ok(ticks.includes('200,000') && ticks.includes('400,000'), ticks.join(' / '));
  assert.ok(ticks.every(tick => !/99,999/.test(tick)), ticks.join(' / '));
  unmount();
});

test('a pool chart gives a figure to a price far below 1e-18, on its pointer and in its table, and its ticks are not 0', async () => {
  const made = archivePool({result: priced([2e-19, 4e-19], () => ({n: 1n, d: 10n ** 19n}))});
  const shown = await settle('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  const ticks = yTicks(shown.tree);
  assert.ok(ticks.length > 1 && ticks.slice(1).every(tick => tick !== '0' && /^0\.0+[1-9]/.test(tick)), ticks.join(' / '));
  all(shown.tree, cls('chart-plot'))[0].props.onKeyDown({key: 'End', preventDefault() {}});
  assert.equal(words(all(shown.render(), cls('chart-tip-value'))[0]), '1 XRS fake_xrs = 0.0000000000000000001 wXRS');
  all(shown.render(), cls('chart-toggle'))[0].props.onClick();
  const cells = all(shown.render(), node => node.type === 'td').map(words).filter(cell => /wXRS/.test(cell));
  assert.deepEqual(cells, ['0.0000000000000000001 wXRS', '0.0000000000000000001 wXRS']);
  shown.unmount();
});

test('a pool chart drawn from a kept copy of the contract is told the live reserves are stale, so it never runs to now on them', async () => {
  const made = archivePool({result: READY});
  const api = userApi(), read = api.contract;
  api.contract = id => read(id).then(contract => ({...contract, stale: true}));
  const {unmount} = await settle('contract', {params: {id: 'pool_fake_xrs'}, api, history: made.history, importModule: made.importModule});
  assert.deepEqual(made.asked[0].given.live, {reserve_a: '5000000000000', reserve_b: '9000000000000', stale: true});
  unmount();
});

test('the XRS / xUSDC pool keeps its recorded history and never asks the archive to rebuild its prices', async () => {
  const made = archivePool({result: {...READY, ending: {complete: true, throughSlot: 500, reason: 'live'}}});
  const {tree, unmount} = await settle('contract', {params: {id: PRICE_POOL}, history: made.history, importModule: made.importModule});
  assert.equal(made.asked.length, 0);
  assert.doesNotMatch(words(tree), /Rebuilt from/);
  unmount();
});

test('a chart\'s range buttons keep to their box on a 320-wide phone: the group never passes the box and each button gives up space down to 44px', () => {
  const css = readFileSync(new URL('../src/styles/80-charts.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = selector => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selectors]) => selectors.split(',').map(item => item.trim()).includes(selector)).map(([, , body]) => body).join(';');
  assert.match(rule('.chart-ranges'), /max-width:100%/);
  assert.match(rule('.chart-ranges'), /min-width:0/);
  assert.match(rule('.chart-frame .chart-range'), /flex:0 1 auto/);
  assert.match(rule('.chart-frame .chart-range'), /min-width:44px/);
  assert.match(css, /@media\(max-width:359px\)\{\s*\.chart-frame \.chart-range\{padding-inline:8px\}/);
});

test('a chart\'s range buttons keep to their box in every language: the controls may shrink below their buttons, so the group\'s 100% is the box, not the buttons', () => {
  // A flex item keeps min-width:auto by default and grows to fit its buttons; the group's max-width:100% would then follow
  // the buttons, and on a 360-wide phone the Italian "Tutte" and French "Toutes" would push the page sideways.
  const css = readFileSync(new URL('../src/styles/80-charts.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = selector => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selectors]) => selectors.split(',').map(item => item.trim()).includes(selector)).map(([, , body]) => body).join(';');
  assert.match(rule('.chart-controls'), /(^|;)min-width:0(;|$)/);
  assert.match(rule('.chart-controls'), /(^|;)max-width:100%(;|$)/);
});

// ---- A pool's trades, its last 24 hours and a launch contract's own page ------------------------------
const settleMore = async (view, options) => { const made = page(view, options); for (let round = 0; round < 5; round++) { made.render(); await flush(); } return {...made, tree: made.render()}; };

// The archive with its launch-day routes: servesLaunchDayRoutes() says so, and every trades read is counted.
const launchDay = ({prices = READY, day = null, trades = null, launchDayOn = true, open = true} = {}) => {
  const asked = [], imported = [], dayAsked = [];
  const history = {tokenRoutesAvailable: async () => open, servesLaunchDayRoutes: async () => open && launchDayOn, launchDayRoutesKnown: () => null,
    poolTrades: async (poolId, cursor) => { asked.push([poolId, cursor]); return typeof trades === 'function' ? trades(poolId, cursor) : trades; }};
  const importModule = async path => {
    imported.push(path);
    if (path === './charts.mjs') return chartsModule;
    if (path === './price-history.mjs') return {createPriceHistory: () => ({load: async range => ({...HISTORY, range}), pool: async () => prices,
      day: async (poolId, options) => { dayAsked.push({poolId, ...options}); return day; }})};
    throw new Error('Unknown module ' + path);
  };
  return {history, importModule, asked, imported, dayAsked};
};
const TRADER = 'CHxEFDgpYzF7mqbjEX4xVx3TBc8NzaWBPLc8bEsK6RZQ';
const trade = (slot, kind, reserves, amounts = {}, extra = {}) => ({slot, position: 0, ix: 0, kind, signature: SIG, side: null, in_a: null, in_b: null, out_a: null, out_b: null,
  reserve_a: reserves[0], reserve_b: reserves[1], signer: TRADER, block_time_ms: START + slot * 1000, ...amounts, ...extra});
// pool_fake_xrs: token a is the user's "XRS" (9 decimals), token b wXRS. Newest first: wXRS paid in (bought), "XRS" paid in (sold), the creation.
const TRADE_ROWS = [
  trade(500, 'swap', ['5000000000000', '9000000000000'], {side: 'b', in_b: '1000000000', out_a: '555000000'}),
  trade(400, 'swap', ['5000555000000', '8999000000000'], {side: 'a', in_a: '2000000000', out_b: '3500000000'}),
  trade(100, 'pool_created', ['4998555000000', '9002500000000'], {in_a: '4998555000000', in_b: '9002500000000'}),
];
const tradesPage = (extra = {}) => ({data: TRADE_ROWS, next: null, coverage: {tip: {slot: 600}}, snapshot_tip: {slot: 600},
  replay: {status: 'running', through_slot: 500, start: null, waiting_for: null}, complete_through_slot: 600, ...extra});
const LIVE = {...READY, ending: {complete: true, throughSlot: 500, reason: 'live', completeThroughSlot: 600}};
const quietLines = tree => all(tree, cls('market-quiet-line')).map(words);

test('a pool\'s page lists its trades under its chart: Bought or Sold by the side that is not wXRS, what went in and out, the price after and the wallet', async () => {
  const made = launchDay({prices: LIVE, trades: tradesPage(), day: {trades: {count: 412, more: false, throughSlot: 207128}, change: null}});
  const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.deepEqual(made.asked, [['pool_fake_xrs', null]]);
  const section = all(tree, cls('market-trades-section'))[0];
  assert.equal(words(all(section, node => node.type === 'h2')[0]), 'Trades');
  assert.deepEqual(terms(section).slice(0, 1), ['pool-trades']);
  assert.equal(words(all(section, cls('market-section-lede'))[0]), 'Newest first, with liquidity added and the pool\'s creation. Each price is for 1 XRS fake_xrs.');
  assert.deepEqual(all(section, node => node.type === 'th').map(words), ['When', 'What', 'Into the pool', 'Out of the pool', 'Price after', 'Wallet']);
  assert.equal(words(all(section, node => node.type === 'caption')[0]), 'Trades, 25 per page');
  const cells = label => all(section, node => node.type === 'td' && node.props['data-label'] === label).map(words);
  assert.deepEqual(cells('What'), ['Bought XRS fake_xrs', 'Sold XRS fake_xrs', 'Pool created']);
  assert.deepEqual(cells('Into the pool'), ['1 wXRS', '2 XRS fake_xrs', '4,998.555 XRS fake_xrs9,002.5 wXRS']);
  assert.deepEqual(cells('Out of the pool'), ['0.555 XRS fake_xrs', '3.5 wXRS', '—']);
  assert.deepEqual(cells('Price after'), ['1.8 wXRS', '1.799 wXRS', '1.801 wXRS']);
  assert.ok(links(section).some(item => item.to === '/tx/' + SIG));
  assert.ok(links(section).some(item => item.to === '/account/' + TRADER));
  // The phone card's head: what it was, then when.
  assert.match(words(all(section, cls('market-trade-head'))[0]), /^Bought XRS fake_xrs · /);
  // No money in any cell.
  assert.equal(all(section, node => node.type === 'fiat').length, 0);
  // The history reaches the node's present: no ending line. The count of the last 24 hours, dated by its block.
  const lines = quietLines(tree);
  assert.ok(!lines.some(line => /up to block/.test(line)), lines.join(' | '));
  const count = all(tree, cls('market-day-trades'))[0];
  assert.equal(words(count), 'Trades in the last 24 hours: 412');
  assert.equal(count.props.title, 'Counted up to block 207,128');
  assert.deepEqual(made.dayAsked.map(item => [item.poolId, item.base]), [['pool_fake_xrs', 'a']]);
  // The chart's table view points to the Trades table, and its swaps are called trades.
  assert.doesNotMatch(words(tree), /Swap/);
  unmount();
});

test('with its trades listed, a pool chart\'s table view points to the Trades table and calls each swap a trade', async () => {
  const made = launchDay({prices: LIVE, trades: tradesPage()});
  const shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  all(shown.tree, cls('chart-toggle'))[0].props.onClick();
  const table = all(shown.render(), cls('chart-table'))[0];
  assert.equal(words(all(table, node => node.type === 'caption')[0]), 'Price after each change, newest first. The Trades table below lists each one.');
  const what = all(table, node => node.type === 'tr').slice(1).map(row => words(all(row, node => node.type === 'td').at(-1)));
  assert.deepEqual(what, ['Trade', 'Trade']);
  shown.unmount();
});

test('a pool with only its creation says "No trades yet." above its one row', async () => {
  const made = launchDay({prices: LIVE, trades: tradesPage({data: [TRADE_ROWS[2]]})});
  const shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  try {
    const section = all(shown.tree, cls('market-trades-section'))[0];
    assert.equal(words(all(section, cls('market-no-trades'))[0] ?? []), 'No trades yet.');
    assert.deepEqual(all(section, node => node.type === 'td' && node.props['data-label'] === 'What').map(words), ['Pool created']);
  } finally { shown.unmount(); }
  // With trades in it, the line is not drawn.
  const full = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: launchDay({prices: LIVE, trades: tradesPage()}).history,
    importModule: made.importModule});
  assert.equal(all(full.tree, cls('market-no-trades')).length, 0);
  full.unmount();
});

test('a token\'s price block names the pool of its last 24 hours once: by the money\'s source line, else by "From the pool {pool}."', async () => {
  // A plain token with one pool against wXRS, so its price may be shown in money.
  const MOON = {token_id: 'moon_tok', name: 'Moon', symbol: 'MOON', decimals: 9, current_supply: '5000000000000', max_supply: '5000000000000', mint_authority: OWNER, created_slot: 79};
  const rows = [...TOKENS, MOON], pool = {pool_id: 'pool_moon_tok', ...userPool('moon_tok').state, is_active: true};
  const api = () => fakeApi({token: id => Promise.resolve(rows.find(row => row.token_id === id) || null),
    tokenMeta: ids => Promise.resolve(new Map(rows.filter(row => ids.includes(row.token_id)).map(row => [row.token_id, row]))),
    contract: id => Promise.resolve(id === 'pool_moon_tok' ? userPool('moon_tok') : REGISTRY),
    page: kind => Promise.resolve(pageOf(kind === 'pools' ? [pool] : kind === 'contracts' ? [] : rows))});
  const tip = {coverage: {tip: {slot: 600}}, snapshot_tip: {slot: 600, hash: 'a'.repeat(64)}, next: null};
  for (const ratios of [true, false]) {
    const made = launchDay({prices: LIVE, trades: tradesPage(), day: {trades: {count: 412, more: false, throughSlot: 207128}, change: null}});
    Object.assign(made.history, {readiness: async () => ({ready: true, coverage: {tip: {slot: 600}}}),
      tokenRecord: async () => ({...tip, data: {token: {...MOON, read_at_slot: 598}, pools: [{...pool, read_at_slot: 598, quote_token: null}], pool_count: 1, pools_complete: true}}),
      tokenMoves: async () => ({...tip, data: []})});
    const shown = await settleMore('token', {params: {id: 'moon_tok'}, api: api(), ratios, history: made.history, importModule: made.importModule});
    const price = words(all(shown.tree, cls('market-price'))[0]);
    assert.deepEqual(made.dayAsked.map(item => item.poolId), ['pool_moon_tok']);
    assert.match(price, /Trades in the last 24 hours: 412/);
    if (ratios) {
      assert.match(price, /Estimated from the pool pool_moon_tok and the XRS \/ xUSDC pool\.$/);
      assert.doesNotMatch(price, /From the pool/);
    } else {
      assert.match(price, /In the pool: 9,000 wXRSFrom the pool pool_moon_tok\.$/);
    }
    shown.unmount();
  }
});

test('one ending line for chart and trades together, with what it waits for; the chart\'s own "Prices up to" line is not drawn', async () => {
  for (const [ending, sentence] of [
    [{complete: false, throughSlot: 500, reason: 'waiting', completeThroughSlot: 480}, 'The result of a newer trade is not known yet.'],
    [{complete: false, throughSlot: 500, reason: 'check', completeThroughSlot: 480}, 'Newer trades are shown once the node\'s figures for this pool confirm them.'],
    [{complete: false, throughSlot: 500, reason: 'behind', completeThroughSlot: 480}, null]]) {
    const made = launchDay({prices: {...READY, ending}, trades: tradesPage({replay: {status: ending.reason === 'behind' ? 'running' : 'waiting', through_slot: 480}})});
    const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
    const lines = quietLines(tree);
    assert.equal(lines.filter(line => line === 'Prices and trades up to block 480.').length, 1, lines.join(' | '));
    assert.ok(!lines.some(line => /^Prices up to block/.test(line)));
    if (sentence) assert.ok(lines.includes(sentence), lines.join(' | '));
    assert.equal(all(tree, cls('market-trades-section')).length, 1);
    unmount();
  }
  // A replay that stopped: the line says so, and no trades are asked for.
  const made = launchDay({prices: READY, trades: tradesPage()});
  const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.ok(quietLines(tree).includes('A later change to this pool cannot be worked out, so newer trades are not listed.'));
  assert.deepEqual(made.asked, []);
  unmount();
});

test('a launch pool that cannot be rebuilt says so with its count of the last 24 hours, and its trades are never asked for', async () => {
  for (const [prices, line] of [[{status: 'not-replayable'}, 'Past prices and trades for this pool are not available.'],
    [{status: 'checking'}, 'Past prices and trades for this pool are being checked against the node\'s figures. They are shown here only if they match exactly.']]) {
    const made = launchDay({prices, trades: tradesPage(), day: {trades: {count: 0, more: false}, change: null}});
    const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
    assert.deepEqual(quietLines(tree), [line, 'No trades in the last 24 hours']);
    assert.deepEqual(made.asked, []);
    assert.equal(all(tree, cls('market-trades-section')).length, 0);
    unmount();
  }
  const made = launchDay({prices: {status: 'not-replayable'}, day: {trades: {count: 10000, more: true}, change: null}});
  const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.ok(quietLines(tree).includes('Trades in the last 24 hours: more than 10,000'));
  unmount();
});

test('a launch pool proven from a later trade says where its history starts and where it was checked; its creation names the launch and links its block', async () => {
  const launch = {from: 'later', fromSlot: 300, checkedThroughSlot: 450, launchId: 'fake_launch'};
  const created = {...TRADE_ROWS[2], signature: null, signer: null, launch_contract: 'fake_launch'};
  const made = launchDay({prices: {...LIVE, launch, start: {complete: false, fromSlot: 300, fromKind: 'first_known'}},
    trades: tradesPage({data: [TRADE_ROWS[0], created], replay: {status: 'running', through_slot: 500, start: {from: 'later', from_slot: 300, checked_through_slot: 450, launch_id: 'fake_launch'}, waiting_for: null}})});
  const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  const lines = quietLines(tree);
  // Where the prices come from is said once, by the chart; this line adds only where they were checked.
  assert.ok(lines.includes('Checked against the node\'s own figures for this pool at block 450.'), lines.join(' | '));
  assert.ok(!lines.some(line => /^Worked out from/.test(line)), lines.join(' | '));
  assert.ok(lines.includes('Prices and trades from block 300 on. Earlier ones cannot be worked out exactly.'));
  assert.ok(!lines.includes('Prices from block 300 on.'));
  const row = all(all(tree, cls('market-trades'))[0], node => node.type === 'tr').at(-1);
  assert.ok(links(row).some(item => item.to === '/block/100'));
  assert.equal(words(all(row, node => node.props?.['data-label'] === 'Wallet')[0]), 'Launch fake_launch');
  assert.ok(links(row).some(item => item.to === '/contract/fake_launch'));
  unmount();
});

// A launch pool proven from its earliest exact figures at `from` (the pool was created at block 90): chart and trades answers.
const provenLater = (from, data) => {
  const launch = {from: 'later', fromSlot: from, checkedThroughSlot: 450, launchId: 'fake_launch'};
  return launchDay({prices: {...LIVE, launch, start: {complete: false, fromSlot: from, fromKind: 'first_known'}},
    trades: tradesPage({data, replay: {status: 'running', through_slot: 500, start: {from: 'later', from_slot: from, checked_through_slot: 450, launch_id: 'fake_launch'}, waiting_for: null}})});
};

test('a launch pool proven from a later trade with no trade listed since says "No trades since block N.", never "No trades yet."', async () => {
  const made = provenLater(300, []);
  const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  const section = all(tree, cls('market-trades-section'))[0];
  assert.equal(words(all(section, cls('market-no-trades'))[0] ?? []), 'No trades since block 300.');
  assert.doesNotMatch(words(tree), /No trades yet/);
  unmount();
});

test('a launch pool proven from its creation block says only where its prices and trades start; a later start also says earlier ones cannot be worked out', async () => {
  for (const [from, line] of [[90, 'Prices and trades from block 90 on.'], [300, 'Prices and trades from block 300 on. Earlier ones cannot be worked out exactly.']]) {
    const made = provenLater(from, [TRADE_ROWS[0]]);
    const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
    const lines = quietLines(tree);
    assert.ok(lines.includes(line), lines.join(' | '));
    assert.equal(lines.filter(item => /^Prices and trades from block/.test(item)).length, 1, lines.join(' | '));
    unmount();
  }
});

test('the Trades lede names the pool\'s creation only when the list can reach it', async () => {
  const made = provenLater(300, [TRADE_ROWS[0]]);
  const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.equal(words(all(tree, cls('market-section-lede'))[0]), 'Newest first, with liquidity added. Each price is for 1 XRS fake_xrs.');
  unmount();
  // A pool whose trades run back to its creation keeps the full sentence, even past the chart's first page.
  const whole = launchDay({prices: {...LIVE, olderLeftOut: true, start: {complete: false, fromSlot: 400}}, trades: tradesPage({next: 'NEXT_1'})});
  const shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: whole.history, importModule: whole.importModule});
  assert.equal(words(all(shown.tree, cls('market-section-lede'))[0]), 'Newest first, with liquidity added and the pool\'s creation. Each price is for 1 XRS fake_xrs.');
  shown.unmount();
});

test('a kept copy of the trades, with no chart to read, is drawn with its ending line and no count of the last 24 hours', async () => {
  const made = launchDay({prices: null, trades: tradesPage({coverage: {tip: {slot: 600}, stale: true}, complete_through_slot: 480})});
  const {tree, unmount} = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.ok(quietLines(tree).includes('Prices and trades up to block 480.'));
  assert.equal(all(tree, cls('market-trades-section')).length, 1);
  assert.equal(all(tree, cls('market-day-trades')).length, 0);
  unmount();
});

test('trades still being counted say how far; a later page is a link of its own and the pager is labelled', async () => {
  let made = launchDay({prices: LIVE, trades: {notReady: {through: 150000, tip: 206548}}});
  let shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.match(words(shown.tree), /Trades are still being counted.*Counted up to block 150,000 of 206,548\./);
  shown.unmount();
  made = launchDay({prices: LIVE, trades: tradesPage({next: 'NEXT_1'})});
  shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  const pager = all(shown.tree, node => node.type === 'nav' && node.props['aria-label'] === 'Trade pages')[0];
  assert.ok(links(pager).some(item => item.to.startsWith('/contract/pool_fake_xrs?trades=NEXT_1') && item.text === 'Next'));
  shown.unmount();
  // A page the archive refuses opens the first page.
  made = launchDay({prices: LIVE, trades: (id, cursor) => cursor ? null : tradesPage()});
  shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), location: {search: '?trades=OLD_1'}, history: made.history, importModule: made.importModule});
  assert.deepEqual(made.asked, [['pool_fake_xrs', 'OLD_1'], ['pool_fake_xrs', null]]);
  assert.equal(all(shown.tree, cls('market-trades-section')).length, 1);
  shown.unmount();
});

/** A stand-in document whose visibility the test sets, and timers the test fires by hand. */
function pageClock() {
  const timers = [], listeners = new Set();
  const doc = {visibilityState: 'visible', addEventListener: (type, run) => { if (type === 'visibilitychange') listeners.add(run); },
    removeEventListener: (type, run) => listeners.delete(run), getElementById: () => null};
  return {timers, listeners, doc, tools: {document: doc, setTimer: (run, ms) => { const timer = {run, ms}; timers.push(timer); return timer; },
    clearTimer: timer => { timer.cleared = true; }}};
}

test('trades still being counted are asked for again after a growing wait and drawn once ready; a closed page asks no more', async () => {
  const clock = pageClock();
  let ready = false;
  const made = launchDay({prices: LIVE, trades: () => ready ? tradesPage() : {notReady: {through: 150000, tip: 206548}}});
  const shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule, tools: clock.tools});
  const turn = async () => { for (let round = 0; round < 4; round++) { shown.render(); await flush(); } return shown.render(); };
  assert.equal(made.asked.length, 1);
  assert.deepEqual(clock.timers.map(timer => timer.ms), [15_000]);
  clock.timers.at(-1).run(); await turn();
  assert.equal(made.asked.length, 2);
  assert.deepEqual(clock.timers.map(timer => timer.ms), [15_000, 30_000]);
  ready = true;
  clock.timers.at(-1).run();
  const tree = await turn();
  assert.deepEqual(made.asked, [['pool_fake_xrs', null], ['pool_fake_xrs', null], ['pool_fake_xrs', null]]);
  assert.equal(all(tree, cls('market-trades')).length, 1);
  assert.doesNotMatch(words(tree), /still being counted/);
  assert.equal(clock.timers.length, 2, 'a ready answer sets no timer');
  shown.unmount();
  // A page closed while it waits clears its timer.
  const other = pageClock();
  const waiting = launchDay({prices: LIVE, trades: {notReady: {through: 1, tip: 2}}});
  const closed = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: waiting.history, importModule: waiting.importModule, tools: other.tools});
  closed.unmount();
  assert.equal(other.timers.length, 1);
  assert.equal(other.timers[0].cleared, true);
});

test('trades still being counted are never asked for again while the page is hidden, only once it is shown', async () => {
  const clock = pageClock();
  clock.doc.visibilityState = 'hidden';
  const made = launchDay({prices: LIVE, trades: {notReady: {through: 150000, tip: 206548}}});
  const shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule, tools: clock.tools});
  assert.equal(made.asked.length, 1);
  assert.equal(clock.timers.length, 0);
  assert.equal(clock.listeners.size, 1);
  clock.doc.visibilityState = 'visible';
  for (const run of [...clock.listeners]) run();
  for (let round = 0; round < 4; round++) { shown.render(); await flush(); }
  assert.equal(made.asked.length, 2);
  // Hidden again when the timer is due: nothing is asked, it waits to be shown.
  clock.doc.visibilityState = 'hidden';
  clock.timers.at(-1).run();
  for (let round = 0; round < 4; round++) { shown.render(); await flush(); }
  assert.equal(made.asked.length, 2);
  assert.equal(clock.listeners.size, 1);
  shown.unmount();
  assert.equal(clock.listeners.size, 0);
});

test('without the launch-day routes, and on Testnet, a pool\'s page is as before and asks for no trades', async () => {
  let made = launchDay({prices: READY, trades: tradesPage(), launchDayOn: false});
  let shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule});
  assert.ok(quietLines(shown.tree).includes('Prices up to block 500.'));
  assert.doesNotMatch(words(shown.tree), /Prices and trades|Trades/);
  assert.deepEqual(made.asked, []);
  shown.unmount();
  made = launchDay({prices: LIVE, trades: tradesPage()});
  shown = await settleMore('contract', {params: {id: 'pool_fake_xrs'}, api: userApi(), history: made.history, importModule: made.importModule, network: 'testnet'});
  assert.deepEqual(made.asked, []);
  assert.equal(all(shown.tree, cls('market-trades-section')).length, 0);
  shown.unmount();
});

test('the XRS / xUSDC pool lists its trades in place of its table of changes, which comes back only when they cannot be read', async () => {
  const rows = [trade(500, 'swap', [String(SWAP_STATE.reserve_a), String(SWAP_STATE.reserve_b)], {side: 'b', in_b: '1000000', out_a: '70000000000'})];
  let made = launchDay({trades: tradesPage({data: rows, complete_through_slot: 600})});
  let shown = await settleMore('contract', {params: {id: PRICE_POOL}, history: made.history, importModule: made.importModule});
  assert.equal(all(shown.tree, cls('market-trades-section')).length, 1);
  assert.doesNotMatch(words(shown.tree), /Pool history/);
  // xUSDC paid in buys wXRS; the newest row holds what the node holds now, so no ending line.
  assert.equal(words(all(shown.tree, node => node.props?.['data-label'] === 'What')[0]), 'Bought wXRS');
  assert.ok(!quietLines(shown.tree).some(line => /up to block/.test(line)));
  shown.unmount();
  made = launchDay({trades: null});
  shown = await settleMore('contract', {params: {id: PRICE_POOL}, history: made.history, importModule: made.importModule});
  assert.equal(all(shown.tree, cls('market-trades-section')).length, 0);
  assert.match(words(shown.tree), /Pool history/);
  shown.unmount();
});

test('the XRS / xUSDC pool keeps its table of changes while its trades are still being counted, for the whole visit', async () => {
  const clock = pageClock();
  let ready = false;
  const rows = [trade(500, 'swap', [String(SWAP_STATE.reserve_a), String(SWAP_STATE.reserve_b)], {side: 'b', in_b: '1000000', out_a: '70000000000'})];
  const made = launchDay({trades: () => ready ? tradesPage({data: rows, complete_through_slot: 600}) : {notReady: {through: 150000, tip: 206548}}});
  const shown = await settleMore('contract', {params: {id: PRICE_POOL}, history: made.history, importModule: made.importModule,
    tools: {...clock.tools, fetchImpl: async () => new Response(null, {status: 503})}});
  const check = tree => {
    assert.ok(all(tree, node => node.type === 'h2').map(words).includes('Pool history'));
    assert.doesNotMatch(words(tree), /still being counted/);
    assert.equal(all(tree, cls('market-trades-section')).length, 0);
  };
  check(shown.tree);
  assert.equal(made.asked.length, 1);
  // Only the separate volume panel polls. Its refresh must never request Trades again or replace the table.
  assert.deepEqual(clock.timers.map(timer => timer.ms), [300000]);
  ready = true;
  await clock.timers[0].run();
  for (let round = 0; round < 4; round++) { shown.render(); await flush(); }
  check(shown.render());
  assert.equal(made.asked.length, 1);
  shown.unmount();
});

test('the XRS / xUSDC pool never draws its table of changes while it is still asked whether trades can be listed', async () => {
  for (const open of [true, false]) {
    let answer;
    const made = launchDay({trades: tradesPage({data: [trade(500, 'swap', [String(SWAP_STATE.reserve_a), String(SWAP_STATE.reserve_b)], {side: 'b', in_b: '1000000', out_a: '70000000000'})], complete_through_slot: 600})});
    made.history.servesLaunchDayRoutes = () => new Promise(resolve => { answer = resolve; });
    const shown = await settleMore('contract', {params: {id: PRICE_POOL}, history: made.history, importModule: made.importModule});
    // The recorded history is ready; the archive has not answered yet.
    assert.ok(all(shown.tree, cls('market-frame')).length > 0 || /Price over time/.test(words(shown.tree)));
    assert.doesNotMatch(words(shown.tree), /Pool history/);
    assert.equal(all(all(shown.tree, cls('market-history'))[0], cls('view-loading')).length, 1);
    assert.deepEqual(made.asked, [], 'no trades are asked for before the archive says it lists them');
    answer(open);
    for (let round = 0; round < 5; round++) { shown.render(); await flush(); }
    const tree = shown.render();
    assert.equal(all(tree, cls('market-trades-section')).length, open ? 1 : 0);
    assert.equal(/Pool history/.test(words(tree)), !open);
    shown.unmount();
  }
});

// A launch contract as the node reports it.
const LAUNCH_CONTRACT = {contract_id: 'big_launch', contract_type: 'Recorded contract', raw_contract_type: 'Launchpad', created_slot: 200010, is_active: true, owner: OWNER,
  state: {Launchpad: {token_id: 'lp_big', creator: OWNER, xrs_collected: '250000000000000', target_liquidity_xrs: '10000000000000', tokens_remaining: '0',
    trade_count: 412, finalized: true, dex_pool_id: 'lp_big_xrs_pool', description: 'The biggest launch.'}}};
const BIG = {token_id: 'lp_big', name: 'Big Launch', symbol: 'BIG', decimals: 9, current_supply: '1000000000000000000', max_supply: '1000000000000000000', mint_authority: 'big_launch', created_slot: 200010};

test('a launch contract\'s own page: the Launch card first, naming its token, then its facts; a kept copy says when it was read', async () => {
  const api = fakeApi({contract: () => Promise.resolve(LAUNCH_CONTRACT), token: id => Promise.resolve(id === 'lp_big' ? BIG : null)});
  let shown = await settleMore('contract', {params: {id: 'big_launch'}, api});
  assert.equal(words(all(shown.tree, node => node.type === 'h1')[0]), 'Launch contract');
  const card = all(shown.tree, cls('market-launch'))[0];
  const lines = all(card, node => node.type === 'li').map(words);
  assert.equal(lines[0], 'Token: BIG');
  assert.ok(links(card).some(item => item.to === '/token/lp_big' && item.text === 'BIG'));
  assert.ok(!lines.some(line => line.startsWith('Launch contract:')), 'the page is that contract');
  assert.ok(lines.includes('Left for sale: 0 BIG'));
  assert.ok(lines.includes('Trades during the launch: 412'));
  assert.match(words(card), /What the maker wroteThe biggest launch\./);
  assert.ok(all(shown.tree, cls('market-fact')).map(words).includes('KindLaunch contract'));
  // The card comes before the facts.
  const cards = all(all(shown.tree, cls('market-cards'))[0], node => node.type === 'section').map(node => node.props.className);
  assert.ok(cards[0].includes('market-launch'));
  assert.deepEqual(api.calls.filter(name => name === 'token'), ['token']);
  assert.doesNotMatch(words(shown.tree), /Last updated/);
  shown.unmount();
  // A copy the site kept; the token could not be read: named by its ID, and no amount left for sale.
  const kept = fakeApi({contract: () => Promise.resolve({...LAUNCH_CONTRACT, stale: true, observedAtMs: NOW - 3 * 60_000}), token: () => Promise.reject(new Error('down'))});
  shown = await settleMore('contract', {params: {id: 'big_launch'}, api: kept});
  const words2 = words(all(shown.tree, cls('market-launch'))[0]);
  assert.match(words2, /^Launch.*Token: lp_big/);
  assert.doesNotMatch(words2, /Left for sale/);
  assert.match(words2, /Last updated .+ago/);
  shown.unmount();
});

test('a launch contract of a hidden token shows no maker\'s text, whether or not its token could be read', async () => {
  const verified = createVerifiedTokens({networks: {mainnet: []}, hidden: {mainnet: [{token_id: 'lp_big', added: '2026-11-30'}]}});
  for (const token of [id => Promise.resolve(id === 'lp_big' ? BIG : null), () => Promise.reject(new Error('down')), () => Promise.resolve(null)]) {
    const shown = await settleMore('contract', {params: {id: 'big_launch'}, api: fakeApi({contract: () => Promise.resolve(LAUNCH_CONTRACT), token}), verified});
    const card = words(all(shown.tree, cls('market-launch'))[0]);
    assert.match(card, /Token: lp_big/);
    assert.doesNotMatch(card, /What the maker wrote|The biggest launch|BIG|Big Launch/);
    shown.unmount();
  }
});

test('a trade is a five-line card on a phone: what and when first, the table\'s own When and What cells hidden', () => {
  const css = readFileSync(new URL('../src/styles/84-market.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const [desktop, phone] = css.split('@media(max-width:767px)');
  assert.match(desktop, /\.market-trades \.market-trade-head\{display:none\}/);
  assert.match(phone, /#root \.market-trades td\.market-trade-head\{display:block/);
  assert.match(phone, /#root \.market-trades td\.market-trade-when,#root \.market-trades td\.market-trade-what\{display:none\}/);
  assert.match(phone, /\.market-trades tr\{grid-template-columns:minmax\(0,1fr\)\}/);
  // Each of the four other lines holds its label and its value side by side, the value to the right, as the Details card's rows.
  assert.match(phone, /#root \.market-trades td\[data-label\]\{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;[^}]*\}/);
  assert.match(phone, /#root \.market-trades td\[data-label\]::before\{display:inline;margin:0\}/);
  assert.match(phone, /#root \.market-trades td\[data-label\]>\*\{[^}]*margin-left:auto[^}]*text-align:end[^}]*\}/);
  assert.match(phone, /#root \.market-trades \.market-stack\{align-items:flex-end\}/);
  // The line rule comes before the one that hides the When and What cells, so it never shows them again.
  assert.ok(phone.indexOf('#root .market-trades td[data-label]{') < phone.indexOf('#root .market-trades td.market-trade-when,'));
});

test('the 24-hour change line is in normal weight and the text colour, so the price and its dollar line stay the only bold figures', () => {
  const css = readFileSync(new URL('../src/styles/84-market.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /\.market-day-change\{color:var\(--x-text\);font-weight:400\}/);
});

function volumeFixture() {
  const day = {trades: 3, xrs_raw: '189000000001', xusdc_raw:'2600000', fee_xrs_raw:'1', fee_xusdc_raw:'1900'};
  return {chain_id: 'xeris-mainnet-v4', pool_id: PRICE_POOL, slot: 100, as_of_ms: NOW, day_end_ms: NOW,
    day, all: {...day, trades: 700, xrs_raw:'9999000000000000000009'}};
}

test('XRS volume switches periods, isolates networks and rejects incomplete or mismatched totals', async () => {
  const doc = volumeFixture(), {day} = doc;
  let calls = 0;
  const tools = {fetchImpl: async path => {
    calls++; assert.equal(path, '/.netlify/functions/market-volume');
    return Response.json(doc);
  }};
  for (const [view, params] of [['pools', {}], ['contract',{id:PRICE_POOL}], ['token',{id:'xrs_native'}]]) {
    const result = await settle(view, {params, tools});
    try {
      const panel = all(result.tree, cls('market-volume'))[0];
      assert.ok(panel, view);
      assert.match(words(panel), /189\.000000001XRS/);
      assert.match(words(panel), /0\.000000001XRS/);
      all(panel, n => n.type === 'button')[1].props.onClick();
      assert.match(words(all(result.render(), cls('market-volume'))[0]), /9,999,000,000,000\.000000009XRS/);
    } finally { result.unmount(); }
  }
  assert.equal(calls, 3);
  const other = await settle('pools', {network: 'testnet', tools});
  other.unmount(); assert.equal(calls, 3);
  for (const invalid of [{pool_id: 'other'}, {chain_id: 'other'}, {day: null}, {all: {...day, trades: 1}},
    {day: {...day, fee_xrs_raw: 'NaN'}}, {day_end_ms: NOW - 1}]) {
    const result = await settle('pools', {tools: {fetchImpl: async () => Response.json({...doc, ...invalid})}});
    try { assert.match(words(all(result.tree, cls('market-volume'))[0]), /Unavailable/); }
    finally { result.unmount(); }
  }
});

test('the pool dates delayed figures before their amounts, expires both periods and recovers on a fresh checkpoint', async () => {
  const clock = pageClock();
  let time = NOW, response = volumeFixture(), reads = 0;
  const tools = {...clock.tools, now: () => time, fetchImpl: async () => {
    reads++;
    return response ? Response.json(response) : new Response(null, {status: 503});
  }};
  const result = await settle('pools', {tools});
  const panel = () => all(result.render(), cls('market-volume'))[0];
  const poll = () => clock.timers.findLast(timer => timer.ms === 300000).run();
  try {
    time += 1200000;
    assert.match(words(panel()), /Last 24 hours.*Swap volume.*Verified through/);
    time++;
    clock.timers.find(timer => timer.ms === 1200001).run();
    assert.match(words(panel()), /Last recorded.*Swap volume.*189\.000000001XRS/);
    assert.doesNotMatch(words(panel()), /Last 24 hours|Verified through/);
    all(panel(), node => node.type === 'button')[1].props.onClick();
    assert.match(words(panel()), /Last recorded.*9,999,000,000,000\.000000009XRS/);
    time = NOW + 3600000;
    clock.timers.find(timer => timer.ms === 2399999).run();
    assert.equal(reads, 1);
    assert.match(words(panel()), /Trades are still being counted/);
    assert.equal(all(panel(), cls('market-vol-columns')).length, 0);
    assert.equal(all(panel(), cls('market-vol-period')).length, 0);
    response = null;
    await poll();
    assert.match(words(panel()), /Trades are still being counted/);
    response = {...volumeFixture(), slot: 101, as_of_ms: time, day_end_ms: time};
    await poll();
    assert.match(words(panel()), /9,999,000,000,000\.000000009XRS.*Verified through/);
    response = null;
    await poll();
    assert.match(words(panel()), /Last recorded.*9,999,000,000,000\.000000009XRS/);
    response = volumeFixture();
    await poll();
    assert.ok(links(panel()).some(link => link.to === '/block/101'));
  } finally { result.unmount(); }
  assert.equal(clock.listeners.size, 0);
  assert.ok(clock.timers.at(-1).cleared);
});

test('an expired first checkpoint never advertises a current zero or lifetime figure', async () => {
  const tools = {fetchImpl: async () => Response.json(volumeFixture()), now: () => NOW + 2 * 86400000};
  const result = await settle('pools', {tools});
  try {
    const panel = all(result.tree, cls('market-volume'))[0];
    assert.match(words(panel), /Trades are still being counted/);
    assert.doesNotMatch(words(panel), /Verified through|Swap volume|Last 24 hours|All time|Pool fees earned/);
  } finally { result.unmount(); }
});

test('a launch record only wears its own public coin picture, including when another token shares the name', async () => {
  const id = 'twax-0mjttf5aik', token = 'lp_' + id;
  const hidden = createVerifiedTokens({networks:{mainnet:[]}, hidden:{mainnet:[{token_id:token, added:'2026-11-30'}]}});
  for (const [tokenId, verified, visible] of [[token, undefined, true], [token, hidden, false], ['lp_twax-15xqcbru2s', undefined, false]]) {
    const launch = {...LAUNCH_CONTRACT, contract_id:id, state:{Launchpad:{...LAUNCH_CONTRACT.state.Launchpad, token_id:tokenId}}};
    const api = fakeApi({contract:async()=>launch, token:async()=>({...BIG, symbol:'TWAX', token_id:tokenId, mint_authority:id})});
    const shown = await settleMore('contract', {params:{id}, api, verified});
    const head = all(shown.tree, cls('record-head'))[0];
    assert.deepEqual(all(head, n=>n.type==='img').map(n=>n.props.src), visible ? ['/.netlify/functions/coin-icon?coin='+id] : []);
    assert.equal(words(all(head, cls('record-id'))[0]), id);
    shown.unmount();
  }
});

test('pool headers show a pair only when both assets have known artwork sources', async () => {
  const token = 'lp_twax-0mjttf5aik';
  const hidden = createVerifiedTokens({networks:{mainnet:[]},hidden:{mainnet:[{token_id:token,added:'2026-11-30'}]}});
  for (const [id, verified, visible] of [[token, undefined, true], [token, hidden, false], ['fake_xrs', undefined, false]]) {
    const api = fakeApi({contract:async()=>userPool(id), token:async key=>key===id ? {...BIG, token_id:id, symbol:'TWAX'} : TOKENS.find(t=>t.token_id===key)});
    const shown = await settle('contract', {params:{id:'pool_'+id}, api, verified});
    const head = all(shown.tree, cls('record-head'))[0];
    assert.ok(head);
    assert.deepEqual(all(head,n=>n.type==='img').map(n=>n.props.src), visible ? ['/.netlify/functions/coin-icon?coin=twax-0mjttf5aik','/logos/logodark.png'] : []);
    shown.unmount();
  }
});

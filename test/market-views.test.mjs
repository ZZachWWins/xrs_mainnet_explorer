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
function fakeKit(h, {price = true} = {}) {
  const money = {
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

function page(view, {api = fakeApi(), params = {}, location = null, price = true, importModule, network = 'mainnet', verified, wording = null, history} = {}) {
  const harness = createReact(), h = harness.React.createElement;
  const loads = [];
  const imports = importModule ?? (async path => {
    if (path === './charts.mjs') return chartsModule;
    if (path === './price-history.mjs') return {createPriceHistory: () => ({load: async range => { loads.push(range); return {...HISTORY, range}; }})};
    throw new Error('Unknown module ' + path);
  });
  const kit = fakeKit(h, {price});
  if (wording) kit.t = value => wording[value] ?? value;
  const Route = createMarketViews(harness.React, {Link: 'Link', api, kit, network, useParams: () => params, useLocation: () => location,
    useNavigate: () => () => {}, importModule: imports, now: () => NOW, verified, history});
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
  assert.match(shown, /Liquidity\$70\.202,466\.06 wXRS\$35\.0935\.10 xUSDC\$35\.10/);
  assert.match(shown, /Pool fee0\.3%/);
  assert.deepEqual(terms(card), ['xrs-price', 'liquidity', 'pool-fee']);
  assert.ok(links(card).some(item => item.to === '/contract/' + PRICE_POOL && item.text === 'View pool'));
  // The node's apr, volume and value fields are not measured figures, and the raw ratio is never shown.
  assert.doesNotMatch(shown, /0\.05\b|0\.0332|70\.2037|0\.00001423|WXRS|XUSDC|VIEW/);
  assert.match(words(tree), /All poolsPage 1Pools: 1/);
  const table = all(tree, cls('market-pool-table'))[0];
  assert.deepEqual(all(table, node => node.type === 'th').map(words), ['Pair', 'Price in the pool', 'In the pool', 'Fee']);
  assert.match(words(all(table, node => node.type === 'tr')[1]), /^wXRS \/ xUSDCxrs-xusdc-mainnet-v11 wXRS = 0\.01423 xUSDC2,466\.0551 wXRS35\.1018 xUSDC0\.3%$/);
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
  assert.match(words(all(tree, cls('market-pool'))[0]), /XRS price1 wXRS = 0\.01423 xUSDCLiquidity2,466\.06 wXRS35\.10 xUSDCPool fee0\.3%/);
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

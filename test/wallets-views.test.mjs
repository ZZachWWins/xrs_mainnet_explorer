// The wallets list, the watchlist and the Watch button, from a balance map shaped like the chain
// today. A small React stand-in renders the whole tree; the node, the archive, the storage and the
// kit are fakes. Nothing here reaches a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createWalletsViews, createWatchButton, balanceParts, walletRows, sortRows, rawDigits, WALLETS_TEXT, PAGE_SIZE} from '../src/wallets-views.mjs';
import {createWatchlist, watchKey, createTokenWatchlist, tokenWatchKey, recordTokenSeen} from '../src/watchlist.mjs';
import {createTokenWatchButton, signedTokens, TOKEN_WATCH_TEXT, TOKEN_CHANGE_TEMPLATE} from '../src/wallets-views.mjs';
import {setNumberLocale} from '../src/numbers.mjs';
import {fallbackKit} from '../src/experience.mjs';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const A = '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj', V = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL', C = '86TZWQYSiRkccYEAWfU2zbTvwcDouRFFWJ4TLkuYmkB1';
const SYSTEM = '11111111111111111111111111111111';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const made = index => { let n = (1n << 255n) + BigInt(index), text = ''; while (n > 0n) { text = ALPHABET[Number(n % 58n)] + text; n /= 58n; } return text; };

// ---- A small React: function components with hooks per instance, effects run after each render.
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
    if (Array.isArray(node)) return node.map((child, index) => render(child, path + '.' + (child?.props?.key ?? index)));
    if (typeof node !== 'object') return String(node);
    const {type, props} = node;
    if (typeof type === 'function') {
      const key = path + ':' + (type.name || 'anonymous') + (props?.key != null ? '#' + props.key : '');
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
const words = tree => text(tree).replace(/\s+/g, ' ').trim();
const tick = () => new Promise(resolve => setImmediate(resolve));

// A kit that leaves markers: a Term names its glossary id, a value names its raw amount.
function stubKit({priced = true} = {}) {
  const el = (type, props, ...children) => ({type, props: {...props, children: children.length === 1 ? children[0] : children}});
  return {...fallbackKit(), money: priced ? {} : null, useMoney: () => priced ? {} : null,
    Term: ({id, children}) => el('span', {className: 'term-marker', 'data-term': id}, children),
    Fiat: ({raw, className}) => el('span', {className: 'fiat ' + className, 'data-raw': raw}, 'value-of-' + raw),
    NameTag: ({address}) => address === V ? el('span', {className: 'name-tag'}, 'Validator') : null};
}
function memory(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {data, getItem: key => data.has(key) ? data.get(key) : null, setItem: (key, value) => data.set(key, String(value)), removeItem: key => data.delete(key)};
}
// A balance map shaped like the chain today: big balances arrive as digit strings, the system program has an entry of its own.
function balances(extra = 0) {
  const map = {[A]: '28853866036905200', [V]: '164524476557855331', [C]: 643391743054672, [SYSTEM]: 5, 'pool_like-id': 7, [made(0)]: 5000000, [made(1)]: 100000000000};
  for (let index = 0; index < extra; index++) map[made(10 + index)] = 1000000000 * (index + 1);
  return map;
}
function page({view = 'wallets', api = {}, kit = stubKit(), network = 'mainnet', storage = memory(), watchlist} = {}) {
  const {React, render, unmount} = createReact();
  let reads = 0;
  const live = {balances: async () => { reads++; return balances(); }, accountAges: async () => { throw new Error('archive unavailable'); }, ...api};
  const store = watchlist || createWatchlist({storage, now: () => T0, network});
  const Route = createWalletsViews(React, {Link: 'Link', api: live, kit, network, storage, now: () => T0, events: null, watchlist: store});
  return {React, store, reads: () => reads, draw: () => render(React.createElement(Route, {view, Fallback: () => 'compiled list'})),
    async settled() { this.draw(); await tick(); await tick(); this.draw(); await tick(); return this.draw(); }, unmount};
}
const rowsOf = tree => all(tree, node => node.type === 'tr').slice(1);
const cell = (row, label) => row.children.find(node => node.props['data-label'] === label);

test('balances are cut to four places without rounding up, and line up on the separator', () => {
  setNumberLocale('en-US');
  assert.deepEqual(balanceParts('164524476557855331'), {whole: '164,524,476', fraction: '.5578', full: '164,524,476.557855331 XRS'});
  assert.deepEqual(balanceParts(100000000000), {whole: '100', fraction: '', full: '100 XRS'});
  assert.deepEqual(balanceParts('756408800000000'), {whole: '756,408', fraction: '.8', full: '756,408.8 XRS'});
  assert.deepEqual(balanceParts('5000000'), {whole: '0', fraction: '.005', full: '0.005 XRS'});
  assert.deepEqual(balanceParts('99999'), {whole: '<0', fraction: '.0001', full: '0.000099999 XRS'});
  assert.deepEqual(balanceParts('100000'), {whole: '0', fraction: '.0001', full: '0.0001 XRS'});
  assert.deepEqual(balanceParts('5'), {whole: '<0', fraction: '.0001', full: '0.000000005 XRS'});
  assert.deepEqual(balanceParts('0'), {whole: '0', fraction: '', full: '0 XRS'});
  assert.deepEqual(balanceParts('18446744073709551615'), {whole: '18,446,744,073', fraction: '.7095', full: '18,446,744,073.709551615 XRS'});
  for (const bad of [null, '', '1.5', '-1', '18446744073709551616', 1.5, Number.MAX_SAFE_INTEGER + 2, 'abc']) assert.equal(balanceParts(bad), null, String(bad));
  // In the reader's writing: German groups with dots and separates with a comma.
  setNumberLocale('de-DE');
  try { assert.deepEqual(balanceParts('164524476557855331'), {whole: '164.524.476', fraction: ',5578', full: '164.524.476,557855331 XRS'}); }
  finally { setNumberLocale('en-US'); }
  assert.equal(rawDigits(12n), '12'); assert.equal(rawDigits(-1), null);
});

test('the list holds real wallets only, and sorts by balance or by when each was first recorded', () => {
  const rows = walletRows(balances());
  assert.deepEqual(rows.map(row => row.address).sort(), [A, V, C, made(0), made(1)].sort(), 'no system program, no id that is not an address');
  assert.deepEqual(walletRows(null), []); assert.deepEqual(walletRows([1]), []);
  assert.deepEqual(sortRows(rows).map(row => row.address), [V, A, C, made(1), made(0)]);
  assert.deepEqual(sortRows(rows, {key: 'balance', direction: 'asc'}).map(row => row.address), [made(0), made(1), C, A, V]);
  const ages = new Map([[C, {first_seen_slot: 5}], [A, {first_seen_slot: 90}]]);
  assert.deepEqual(sortRows(rows, {key: 'age', direction: 'asc', ages}).map(row => row.address).slice(0, 2), [C, A]);
  assert.deepEqual(sortRows(rows, {key: 'age', direction: 'desc', ages}).map(row => row.address).slice(0, 2), [A, C]);
  // A watched wallet whose balance is not in the map goes last when sorted by balance.
  assert.deepEqual(sortRows([{address: A, raw: null}, {address: C, raw: '1'}]).map(row => row.address), [C, A]);
});

test('the Wallets list: its heading, the switch, largest first, sortable headings that say so, links, values and paging', async () => {
  const ui = page({api: {balances: async () => balances(30)}});
  const tree = await ui.settled();
  assert.equal(tree.type, 'main'); assert.equal(tree.props.className, 'history-view wallets-view');
  const title = all(tree, node => node.type === 'h1')[0];
  assert.equal(words(title), 'Wallets'); assert.deepEqual(all(title, node => node.props?.['data-term']).map(node => node.props['data-term']), ['wallet']);
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Every wallet on Xeris and the XRS it holds, largest first.');
  assert.equal(all(tree, cls('record-back')).length, 0, 'a list page has no back link');
  // The switch: two links, the current one marked as the page.
  const choices = all(tree, cls('wallets-switch-choice'));
  assert.deepEqual(choices.map(node => [node.props.to, words(node), node.props['aria-current'] ?? null]), [['/balances', 'All wallets', 'page'], ['/watchlist', 'Watching', null]]);
  // Headings: Wallet is plain; Balance is a sort button showing its order; Value carries the one bubble.
  const headings = all(tree, node => node.type === 'th');
  assert.deepEqual(headings.map(words), ['Wallet', 'Balance (XRS)↓', 'Value']);
  assert.equal(headings[1].props['aria-sort'], 'descending'); assert.equal(all(headings[1], node => node.type === 'button').length, 1);
  assert.equal(all(headings[1], cls('wallets-sort-mark'))[0].props['aria-hidden'], 'true');
  assert.equal(headings[0].props['aria-sort'], undefined);
  assert.deepEqual(all(tree, node => node.props?.['data-term']).map(node => node.props['data-term']), ['wallet', 'fiat-value']);
  // 35 wallets (system program left out): 25 on the first page, largest first.
  const rows = rowsOf(tree); assert.equal(rows.length, PAGE_SIZE);
  assert.equal(words(all(tree, cls('activity-range'))[0]), 'Showing 1–25 of 35 wallets');
  const first = rows[0], link = all(cell(first, 'Wallet'), node => node.type === 'Link')[0];
  assert.deepEqual([link.props.to, words(link), link.props.title, link.props.translate], ['/account/' + V, '4p897n…4vnLoL', V, 'no']);
  assert.match(words(cell(first, 'Wallet')), /Validator$/, 'the name tag follows');
  assert.equal(all(cell(first, 'Wallet'), cls('history-copy')).length, 1, 'a small copy control right after the address');
  const balance = all(cell(first, 'Balance (XRS)'), cls('wallets-amount'))[0];
  assert.deepEqual([words(balance), balance.props.title, balance.props.translate], ['164,524,476.5578', '164,524,476.557855331 XRS', 'no']);
  assert.doesNotMatch(words(cell(first, 'Balance (XRS)')), /XRS/, 'the unit is in the heading, not in every cell');
  assert.equal(all(cell(first, 'Value'), node => node.props?.['data-raw'])[0].props['data-raw'], '164524476557855331');
  assert.equal(all(cell(first, 'Value'), cls('wallets-value')).length, 1, 'the figure style sits on a span inside the cell');
  assert.ok(cell(first, 'Balance (XRS)').props.className.includes('history-number'));
  // Two pagers (above and below), each First / Previous / Page 1 of 2 / Next / Last.
  const pagers = all(tree, cls('history-pagination')); assert.equal(pagers.length, 2);
  assert.equal(words(pagers[0]), 'FirstPreviousPage 1 of 2NextLast');
  all(pagers[0], node => node.type === 'button' && words(node) === 'Next')[0].props.onClick();
  let next = ui.draw();
  assert.equal(words(all(next, cls('activity-range'))[0]), 'Showing 26–35 of 35 wallets'); assert.equal(rowsOf(next).length, 10);
  // Sorting by balance the other way starts again on the first page, smallest first.
  all(all(next, node => node.type === 'th')[1], node => node.type === 'button')[0].props.onClick();
  next = ui.draw();
  assert.equal(all(next, node => node.type === 'th')[1].props['aria-sort'], 'ascending');
  assert.match(words(all(next, node => node.type === 'th')[1]), /↑$/);
  assert.equal(all(rowsOf(next)[0], node => node.type === 'Link')[0].props.to, '/account/' + made(0));
  assert.equal(words(all(rowsOf(next)[0], cls('wallets-amount'))[0]), '0.005');
  // The phone order control offers the useful orders only.
  assert.deepEqual(all(next, node => node.type === 'option').map(words), ['Highest balance first', 'Lowest balance first']);
  ui.unmount();
});

test('First recorded is shown only when the archive answers, and can be sorted', async () => {
  const ages = {data: [{address: C, first_seen_slot: 5, first_seen_timestamp_ms: T0 - 86_400_000}, {address: A, first_seen_slot: 900, first_seen_timestamp_ms: null}],
    basis: 'earliest_indexed_activity', truncated: false};
  const ui = page({api: {accountAges: async () => ages}});
  const tree = await ui.settled();
  const headings = all(tree, node => node.type === 'th');
  assert.deepEqual(headings.map(words), ['Wallet', 'First recorded↕', 'Balance (XRS)↓', 'Value']);
  assert.equal(headings[1].props['aria-sort'], 'none');
  const byAddress = new Map(rowsOf(tree).map(row => [all(row, node => node.type === 'Link')[0].props.to.slice(9), row]));
  assert.equal(all(cell(byAddress.get(C), 'First recorded'), node => node.type === 'time').length, 1);
  assert.equal(words(cell(byAddress.get(A), 'First recorded')), 'Block 900');
  // A wallet missing from a whole list has no recorded transaction: its dash says so, out loud and in its title.
  const none = all(cell(byAddress.get(V), 'First recorded'), node => node.props?.className === 'wallets-missing')[0];
  assert.equal(words(none), '—No transactions recorded'); assert.equal(none.props.title, 'No transactions recorded');
  all(headings[1], node => node.type === 'button')[0].props.onClick();
  const sorted = ui.draw();
  assert.equal(all(sorted, node => node.type === 'th')[1].props['aria-sort'], 'ascending', 'oldest first on the first click');
  assert.deepEqual(rowsOf(sorted).slice(0, 2).map(row => all(row, node => node.type === 'Link')[0].props.to), ['/account/' + C, '/account/' + A]);
  assert.deepEqual(all(sorted, node => node.type === 'option').map(words), ['Highest balance first', 'Lowest balance first', 'Oldest recorded first', 'Newest recorded first']);
  ui.unmount();
});

test('a wallet missing from a cut-short list of first dates keeps a plain dash, since it may simply be past the cut', async () => {
  const ages = {data: [{address: C, first_seen_slot: 5, first_seen_timestamp_ms: T0 - 86_400_000}], basis: 'earliest_indexed_activity', truncated: true};
  const ui = page({api: {accountAges: async () => ages}});
  const tree = await ui.settled();
  const byAddress = new Map(rowsOf(tree).map(row => [all(row, node => node.type === 'Link')[0].props.to.slice(9), row]));
  const missing = all(cell(byAddress.get(V), 'First recorded'), node => node.props?.className === 'wallets-missing')[0];
  assert.equal(words(missing), '—Not available right now'); assert.equal(missing.props.title, undefined);
  ui.unmount();
});

test('a wallet missing from a whole list the archive marks stale keeps a plain dash, since it may be newer than the list', async () => {
  const ages = {data: [{address: C, first_seen_slot: 5, first_seen_timestamp_ms: T0 - 86_400_000}], basis: 'earliest_indexed_activity', truncated: false, stale: true};
  const ui = page({api: {accountAges: async () => ages}});
  const tree = await ui.settled();
  const byAddress = new Map(rowsOf(tree).map(row => [all(row, node => node.type === 'Link')[0].props.to.slice(9), row]));
  const missing = all(cell(byAddress.get(V), 'First recorded'), node => node.props?.className === 'wallets-missing')[0];
  assert.equal(words(missing), '—Not available right now'); assert.equal(missing.props.title, undefined);
  ui.unmount();
});

test('Testnet has no value column, and the kit without money shows a dash in it on Mainnet', async () => {
  const testnet = page({network: 'testnet'});
  let tree = await testnet.settled();
  assert.deepEqual(all(tree, node => node.type === 'th').map(words), ['Wallet', 'Balance (XRS)↓']); testnet.unmount();
  const plain = page({kit: fallbackKit()});
  tree = await plain.settled();
  assert.deepEqual(all(tree, node => node.type === 'th').map(words), ['Wallet', 'Balance (XRS)↓', 'Value']);
  assert.match(words(cell(rowsOf(tree)[0], 'Value')), /^—Not available right now$/); plain.unmount();
});

test('loading, could-not-load with Try again, and nothing to list are each one calm state', async () => {
  let fail = true, calls = 0;
  const ui = page({api: {balances: async () => { calls++; if (fail) throw Object.assign(new Error('down'), {retryable: true}); return balances(); }}});
  assert.equal(words(all(ui.draw(), cls('view-loading'))[0]), 'Loading…');
  let tree = await ui.settled();
  const state = all(tree, cls('history-state'))[0];
  assert.equal(state.props.role, 'alert'); assert.equal(words(state), 'Wallets could not be loadedThe network could not be reached.Try again');
  fail = false; all(state, node => node.type === 'button')[0].props.onClick();
  tree = await ui.settled();
  assert.equal(calls, 2); assert.equal(rowsOf(tree).length, 5); ui.unmount();
  const empty = page({api: {balances: async () => ({})}});
  tree = await empty.settled();
  assert.equal(words(all(tree, cls('history-state'))[0]), 'No wallets yet'); empty.unmount();
  // A view this module does not draw, or no node to read from, falls back to the compiled list.
  const {React, render} = createReact();
  const Route = createWalletsViews(React, {api: null});
  assert.equal(render(React.createElement(Route, {view: 'wallets', Fallback: () => 'compiled list'})), 'compiled list');
  const Other = createWalletsViews(React, {api: {balances: async () => ({})}});
  assert.equal(render(React.createElement(Other, {view: 'something', Fallback: () => 'compiled list'})), 'compiled list');
});

test('the watchlist: an empty list says how to add one, rows come from the same one read, and Stop watching removes', async () => {
  const storage = memory();
  let ui = page({view: 'watchlist', storage});
  let tree = await ui.settled();
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'The wallets you watch, kept in this browser only and never sent anywhere.');
  assert.deepEqual(all(tree, cls('wallets-switch-choice')).map(node => node.props['aria-current'] ?? null), [null, 'page']);
  assert.equal(words(all(tree, cls('history-state'))[0]), 'You are not watching any wallets yetOpen a wallet and choose Watch.');
  ui.unmount();
  // Three watched wallets, one of which the balance map does not list.
  const store = createWatchlist({storage, now: () => T0});
  let clock = T0; const timed = createWatchlist({storage, now: () => clock});
  timed.add(C); clock += 10; timed.add(A); clock += 10; timed.add(made(500));
  ui = page({view: 'watchlist', storage, watchlist: store});
  tree = await ui.settled();
  assert.equal(ui.reads(), 1, 'one read of the balance map, not one per wallet');
  assert.deepEqual(all(tree, node => node.type === 'th').map(words), ['Wallet', 'Balance (XRS)↕', 'Value', 'Stop watching']);
  assert.deepEqual(rowsOf(tree).map(row => all(row, node => node.type === 'Link')[0].props.to), ['/account/' + made(500), '/account/' + A, '/account/' + C], 'newest watched first');
  // The map lists only wallets that hold something: one missing from it holds 0 XRS, worth 0 — never a dash.
  assert.equal(words(cell(rowsOf(tree)[0], 'Balance (XRS)')), '0');
  assert.equal(all(cell(rowsOf(tree)[0], 'Value'), node => node.props?.['data-raw'])[0].props['data-raw'], '0');
  assert.doesNotMatch(words(rowsOf(tree)[0]), /Not available/);
  assert.equal(words(all(tree, cls('activity-range'))[0]), '3 wallets');
  assert.deepEqual(all(tree, node => node.type === 'option').map(words), ['Newest watched first', 'Highest balance first', 'Lowest balance first']);
  // Each Stop watching button hands its element to the page, so focus can move on after a removal.
  const focused = [];
  const attach = drawn => rowsOf(drawn).forEach(row => {
    const button = all(row, cls('wallets-stop'))[0], address = all(row, node => node.type === 'Link')[0].props.to.slice(9);
    button.props.ref({focus: () => focused.push(address)});
  });
  attach(tree);
  const stop = all(rowsOf(tree)[1], cls('wallets-stop'))[0];
  assert.deepEqual([words(stop), stop.props['aria-label']], ['Stop watching', 'Stop watching 8TfDYQ…gAr8Tj']);
  stop.props.onClick();
  tree = ui.draw();
  assert.deepEqual(rowsOf(tree).map(row => all(row, node => node.type === 'Link')[0].props.to), ['/account/' + made(500), '/account/' + C]);
  assert.equal(store.has(A), false);
  assert.deepEqual(focused, [C], 'focus moves to the next row\'s Stop watching button, not back to the top of the page');
  attach(tree);
  all(rowsOf(tree)[1], cls('wallets-stop'))[0].props.onClick();
  tree = ui.draw();
  assert.deepEqual(focused, [C, made(500)], 'the last row hands focus to the one before it');
  all(rowsOf(tree)[0], cls('wallets-stop'))[0].props.onClick();
  tree = ui.draw();
  const heading = all(tree, node => node.type === 'h2')[0];
  assert.equal(words(heading), 'You are not watching any wallets yet'); assert.equal(heading.props.tabIndex, -1);
  let headingFocused = false; heading.props.ref({focus: () => { headingFocused = true; }});
  assert.equal(headingFocused, true, 'with none left, the empty state\'s heading takes focus');
  ui.unmount();
  // One wallet is "1 wallet".
  const single = memory(); createWatchlist({storage: single, now: () => T0}).add(A);
  ui = page({view: 'watchlist', storage: single});
  assert.equal(words(all(await ui.settled(), cls('activity-range'))[0]), '1 wallet'); ui.unmount();
});

test('on the watchlist a third click on Balance goes back to the newest watched first', async () => {
  const storage = memory();
  let clock = T0; const timed = createWatchlist({storage, now: () => clock});
  timed.add(V); clock += 10; timed.add(made(0)); clock += 10; timed.add(A);
  const ui = page({view: 'watchlist', storage, watchlist: timed});
  let tree = await ui.settled();
  const order = drawn => rowsOf(drawn).map(row => all(row, node => node.type === 'Link')[0].props.to.slice(9));
  const balanceHeading = drawn => all(drawn, node => node.type === 'th')[1];
  const click = drawn => all(balanceHeading(drawn), node => node.type === 'button')[0].props.onClick();
  assert.deepEqual(order(tree), [A, made(0), V]);
  click(tree); tree = ui.draw();
  assert.deepEqual([balanceHeading(tree).props['aria-sort'], order(tree)], ['descending', [V, A, made(0)]]);
  click(tree); tree = ui.draw();
  assert.deepEqual([balanceHeading(tree).props['aria-sort'], order(tree)], ['ascending', [made(0), A, V]]);
  click(tree); tree = ui.draw();
  assert.deepEqual([balanceHeading(tree).props['aria-sort'], order(tree)], ['none', [A, made(0), V]]);
  assert.equal(all(tree, node => node.type === 'select')[0].props.value, 'added:desc');
  ui.unmount();
  // On the Wallets list Balance only turns between its two directions.
  const list = page();
  tree = await list.settled();
  click(tree); tree = list.draw(); click(tree); tree = list.draw();
  assert.equal(balanceHeading(tree).props['aria-sort'], 'descending');
  list.unmount();
});

test('the watchlist without storage says so in one plain sentence', async () => {
  for (const storage of [null, {getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }}]) {
    const ui = page({view: 'watchlist', storage});
    const tree = await ui.settled();
    const state = all(tree, cls('history-state'))[0];
    assert.equal(words(state), 'This browser is not keeping a watchlist for this site, as happens in some private windows.');
    assert.equal(all(tree, node => node.type === 'table').length, 0);
    ui.unmount();
  }
});

test('the Watch button: a real toggle with aria-pressed, an outline star, and nothing where it cannot work', () => {
  const {React, render} = createReact(), storage = memory();
  const Button = createWatchButton(React, {storage, network: 'mainnet', now: () => T0});
  const draw = address => render(React.createElement(Button, {address}));
  let tree = draw(A);
  const button = all(tree, node => node.type === 'button')[0];
  assert.deepEqual([button.props.type, button.props['aria-pressed'], words(button), button.props.className], ['button', false, 'Watch', 'watch-toggle']);
  assert.equal(all(button, node => node.type === 'svg')[0].props['aria-hidden'], 'true');
  assert.equal(all(button, node => node.type === 'circle').length, 0, 'no dot');
  button.props.onClick();
  tree = draw(A);
  assert.deepEqual([all(tree, node => node.type === 'button')[0].props['aria-pressed'], words(all(tree, node => node.type === 'button')[0])], [true, 'Watching']);
  assert.equal(JSON.parse(storage.data.get(watchKey('mainnet'))).items[0].address, A);
  all(tree, node => node.type === 'button')[0].props.onClick();
  assert.equal(all(draw(A), node => node.type === 'button')[0].props['aria-pressed'], false);
  // Not an address, or no storage: no button at all.
  assert.equal(draw('notarealaddress'), null);
  const {React: R2, render: render2} = createReact();
  const Nowhere = createWatchButton(R2, {storage: null});
  assert.equal(render2(R2.createElement(Nowhere, {address: A})), null);
  // A full list says so beside the button, and the wallet is not added.
  const fullStorage = memory(), full = createWatchlist({storage: fullStorage, now: () => T0});
  for (let index = 0; index < 100; index++) full.add(made(index));
  const {React: R3, render: render3} = createReact();
  const Full = createWatchButton(R3, {watchlist: full});
  all(render3(R3.createElement(Full, {address: A})), node => node.type === 'button')[0].props.onClick();
  tree = render3(R3.createElement(Full, {address: A}));
  assert.equal(words(all(tree, cls('watch-toggle-note'))[0]), 'Your watchlist is full. Stop watching a wallet to add this one.');
  assert.equal(full.has(A), false);
});

/* ---- Tokens you watch ----------------------------------------------------------------- */

const followed = (storage, clock = () => T0) => createTokenWatchlist({storage, now: clock});
const tokenSection = tree => all(tree, cls('token-follow'))[0];
const tokenRows = tree => all(all(tokenSection(tree), node => node.type === 'tbody')[0], node => node.type === 'tr');

test('the watchlist shows no tokens part, and makes no change, until the reader follows a token', async () => {
  const storage = memory(); createWatchlist({storage, now: () => T0}).add(A);
  const ui = page({view: 'watchlist', storage});
  const tree = await ui.settled();
  assert.equal(tokenSection(tree), undefined);
  assert.deepEqual(all(tree, cls('wallets-section-title')), [], 'no new heading over the wallets either');
  assert.equal(storage.data.has(tokenWatchKey('mainnet')), false);
  ui.unmount();
});

test('Tokens you watch: under the wallets, each with its symbol, supply as last seen, holders and the change since the last visit', async () => {
  setNumberLocale('en-US');
  let clock = T0;
  const storage = memory(), tokens = followed(storage, () => clock);
  tokens.add({token_id: 'lp_mvmnt_764612', symbol: 'MVMNT', name: 'Movement', decimals: 9, current_supply: '1000000000000000', holder_count: 3});
  clock += 10;
  tokens.add({token_id: 'fake_xrs_1', symbol: 'XRS', name: 'Totally XRS', decimals: 0, current_supply: '1000', holder_count: 1});
  clock += 10;
  tokens.add({token_id: 'odd_token', decimals: null});
  // Later visits to the tokens' own pages: 500 MVMNT burned, 1,000 more fake XRS issued.
  recordTokenSeen({storage, now: () => clock}, {token_id: 'lp_mvmnt_764612', current_supply: '999500000000000', holder_count: 4});
  recordTokenSeen({storage, now: () => clock}, {token_id: 'fake_xrs_1', current_supply: '2000'});
  const fetches = []; const saved = globalThis.fetch; globalThis.fetch = (...args) => { fetches.push(args); throw new Error('no network'); };
  let ui;
  try {
    ui = page({view: 'watchlist', storage});
    let tree = await ui.settled();
    assert.deepEqual(all(tree, cls('wallets-section-title')).map(words), ['Wallets you watch', 'Tokens you watch']);
    assert.equal(ui.reads(), 1, 'the tokens part reads nothing: only the wallets\' one balance read');
    const section = tokenSection(tree);
    assert.equal(section.type, 'section'); assert.equal(section.props['aria-labelledby'], 'token-follow-title');
    assert.equal(words(all(section, cls('wallets-section-lede'))[0]), 'What each token\'s own page showed when you last opened it, kept in this browser only.');
    assert.deepEqual(all(section, node => node.type === 'th').map(words), ['Token', 'Total supply', 'Holders', 'Stop watching']);
    assert.deepEqual(all(section, node => node.props?.['data-term']).map(node => node.props['data-term']), ['total-supply', 'holders-count']);
    const rows = tokenRows(tree);
    assert.deepEqual(rows.map(row => all(row, node => node.type === 'Link')[0].props.to), ['/token/odd_token', '/token/fake_xrs_1', '/token/lp_mvmnt_764612']);
    const [odd, fake, mvmnt] = rows;
    // MVMNT: its symbol as chain text, whole tokens, the new holder count, and the burn since the last visit.
    assert.equal(words(cell(mvmnt, 'Token')), 'MVMNT');
    assert.equal(all(cell(mvmnt, 'Token'), node => node.type === 'bdi')[0].props.translate, 'no');
    assert.equal(words(all(cell(mvmnt, 'Total supply'), cls('wallets-amount'))[0]), '999,500');
    assert.equal(words(all(cell(mvmnt, 'Total supply'), cls('token-follow-change'))[0]), 'Total supply changed since your last visit: −500');
    assert.equal(all(cell(mvmnt, 'Total supply'), cls('token-follow-delta'))[0].props.translate, 'no', 'the figure is its own part');
    assert.equal(words(cell(mvmnt, 'Holders')), '4');
    // A user token calling itself "XRS" is followed by its ID, so it never passes for the coin.
    assert.equal(words(cell(fake, 'Token')), 'XRSfake_xrs_1');
    assert.equal(words(all(cell(fake, 'Total supply'), cls('token-follow-change'))[0]), 'Total supply changed since your last visit: +1,000');
    // A token whose figures were never read: its ID, and a dash for each figure.
    assert.equal(words(cell(odd, 'Token')), 'odd_token');
    assert.match(words(cell(odd, 'Total supply')), /Not available right now/); assert.match(words(cell(odd, 'Holders')), /Not available right now/);
    assert.equal(all(odd, cls('token-follow-change')).length, 0);
    // The visit is remembered at once, and the lines stay while the page is open.
    assert.equal(followed(storage).list().find(item => item.token_id === 'lp_mvmnt_764612').shown.supply, '999500000000000');
    tree = ui.draw();
    assert.equal(all(tokenSection(tree), cls('token-follow-change')).length, 2);
    // Stop watching takes the token off, and focus goes to the next row's button.
    const focused = [];
    tokenRows(tree).forEach(row => all(row, cls('wallets-stop'))[0].props.ref({focus: () => focused.push(all(row, node => node.type === 'Link')[0].props.to)}));
    const stop = all(tokenRows(tree)[1], cls('wallets-stop'))[0];
    assert.equal(words(stop), 'Stop watching'); assert.equal(stop.props['aria-describedby'], 'token-follow-1');
    assert.equal(all(tokenRows(tree)[1], node => node.props?.id === 'token-follow-1').length, 1, 'the button is described by its token\'s name');
    stop.props.onClick();
    tree = ui.draw();
    assert.deepEqual(tokenRows(tree).map(row => all(row, node => node.type === 'Link')[0].props.to), ['/token/odd_token', '/token/lp_mvmnt_764612']);
    assert.deepEqual(focused, ['/token/lp_mvmnt_764612']);
    ui.unmount();
  } finally { globalThis.fetch = saved; }
  assert.deepEqual(fetches, []);
  // The next visit: nothing has changed since, so no line.
  const again = page({view: 'watchlist', storage});
  assert.equal(all(tokenSection(await again.settled()), cls('token-follow-change')).length, 0);
  again.unmount();
});

test('a token on the Xeris list is named and scaled by the list, never by what this browser kept', async () => {
  setNumberLocale('en-US');
  const storage = memory(), tokens = followed(storage);
  // A kept record edited to dress the real xUSDC up as something else, with its decimal point moved.
  tokens.add({token_id: 'xeris_usdc', symbol: 'Checked by Xeris', name: 'Anything', decimals: 0, current_supply: '35101886', holder_count: 3});
  // A token not on the list keeps what its own page showed.
  tokens.add({token_id: 'tok_plain', symbol: 'PLAIN', name: 'Plain', decimals: 2, current_supply: '12345', holder_count: 1});
  const ui = page({view: 'watchlist', storage});
  const [plain, usdc] = tokenRows(await ui.settled());
  assert.equal(words(cell(usdc, 'Token')), 'xUSDC'); assert.doesNotMatch(words(usdc), /Checked by Xeris/);
  assert.equal(words(all(cell(usdc, 'Total supply'), cls('wallets-amount'))[0]), '35.1018');
  assert.equal(words(cell(plain, 'Token')), 'PLAIN'); assert.equal(words(all(cell(plain, 'Total supply'), cls('wallets-amount'))[0]), '123.45');
  ui.unmount();
});

test('with tokens followed and no wallet watched, the wallets part is one quiet line, not an empty box', async () => {
  const storage = memory(), tokens = followed(storage);
  tokens.add({token_id: 'lp_mvmnt_764612', symbol: 'MVMNT', name: 'Movement', decimals: 9, current_supply: '1000', holder_count: 3});
  const ui = page({view: 'watchlist', storage});
  let tree = await ui.settled();
  assert.deepEqual(all(tree, cls('wallets-section-title')).map(words), ['Wallets you watch', 'Tokens you watch']);
  assert.deepEqual(all(tree, cls('history-state')), []);
  const line = all(tree, cls('wallets-none'))[0];
  assert.equal(line.type, 'p'); assert.equal(words(line), 'You are not watching any wallets yet. Open a wallet and choose Watch.');
  assert.equal(tokenRows(tree).length, 1);
  // With the last token gone the page is the wallets' own again, and its empty state is the usual one.
  all(tokenRows(tree)[0], cls('wallets-stop'))[0].props.onClick();
  tree = ui.draw();
  assert.equal(words(all(tree, cls('history-state'))[0]), 'You are not watching any wallets yetOpen a wallet and choose Watch.');
  assert.equal(all(tree, cls('wallets-none')).length, 0);
  ui.unmount();
});

test('the watchlist\'s lede names the tokens once the reader follows one, and goes back when none is left', async () => {
  const storage = memory(), tokens = followed(storage);
  let ui = page({view: 'watchlist', storage});
  assert.equal(words(all(await ui.settled(), cls('page-lede'))[0]), 'The wallets you watch, kept in this browser only and never sent anywhere.');
  ui.unmount();
  tokens.add({token_id: 'lp_mvmnt_764612', symbol: 'MVMNT', name: 'Movement', decimals: 9, current_supply: '1000', holder_count: 3});
  ui = page({view: 'watchlist', storage});
  let tree = await ui.settled();
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'The wallets and tokens you watch, kept in this browser only and never sent anywhere.');
  all(tokenRows(tree)[0], cls('wallets-stop'))[0].props.onClick();
  tree = ui.draw();
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'The wallets you watch, kept in this browser only and never sent anywhere.');
  ui.unmount();
  // The Wallets list keeps its own lede whatever is followed.
  ui = page({view: 'wallets', storage});
  tokens.add({token_id: 'lp_mvmnt_764612', symbol: 'MVMNT', name: 'Movement', decimals: 9, current_supply: '1000', holder_count: 3});
  assert.equal(words(all(await ui.settled(), cls('page-lede'))[0]), 'Every wallet on Xeris and the XRS it holds, largest first.');
  ui.unmount();
  assert.ok(TOKEN_WATCH_TEXT.includes('The wallets and tokens you watch, kept in this browser only and never sent anywhere.'));
});

test('the change of a supply is written in whole tokens with a true minus, rounded down like every amount', () => {
  setNumberLocale('en-US');
  assert.equal(signedTokens('-500000000000', 9), '−500');
  assert.equal(signedTokens('+1000', 0), '+1,000');
  assert.equal(signedTokens('+1', 6), '+0.000001');
  assert.equal(signedTokens('-500', 9), '−0.0000005', 'a burn too small for four places is written in full');
  assert.equal(signedTokens('+123456789', 6), '+123.4567');
  assert.equal(signedTokens('+5', null), null); assert.equal(signedTokens('5', 0), null); assert.equal(signedTokens(null, 0), null);
});

test('the Watch button on a token\'s page: a toggle that keeps what the page read, and keeps it fresh for a followed token', () => {
  let clock = T0;
  const storage = memory(), tokens = followed(storage, () => clock);
  const {React, render} = createReact();
  const Button = createTokenWatchButton(React, {tokens});
  const read = {token_id: 'lp_mvmnt_764612', symbol: 'MVMNT', name: 'Movement', decimals: 9, current_supply: '1000', holder_count: 3};
  let tree = render(React.createElement(Button, {token: read}));
  const button = () => all(tree, node => node.type === 'button')[0];
  assert.deepEqual([words(button()), button().props['aria-pressed'], button().props.title], ['Watch', false, 'Watch this token']);
  assert.equal(tokens.has('lp_mvmnt_764612'), false, 'opening a token\'s page follows nothing');
  button().props.onClick();
  tree = render(React.createElement(Button, {token: read}));
  assert.deepEqual([words(button()), button().props['aria-pressed'], button().props.title], ['Watching', true, 'Stop watching']);
  assert.equal(tokens.list()[0].supply, '1000');
  // The page is opened again later and reads a lower supply: the entry takes it, and the change is kept for the watchlist.
  clock += 1000;
  tree = render(React.createElement(Button, {token: {...read, current_supply: '500'}}));
  assert.deepEqual([tokens.list()[0].supply, tokens.list()[0].shown.supply], ['500', '1000']);
  button().props.onClick();
  tree = render(React.createElement(Button, {token: read}));
  assert.equal(tokens.has('lp_mvmnt_764612'), false);
  // Nothing where storage is not kept, or without a token.
  const {React: R2, render: render2} = createReact();
  assert.equal(render2(R2.createElement(createTokenWatchButton(R2, {storage: null}), {token: read})), null);
  assert.equal(render2(R2.createElement(createTokenWatchButton(R2, {tokens}), {token: null})), null);
  // A full list says so beside the button, and the token is not added.
  const full = followed(memory(), () => clock++);
  for (let index = 0; index < 100; index++) full.add({token_id: 'token_' + index});
  const {React: R3, render: render3} = createReact();
  const Full = createTokenWatchButton(R3, {tokens: full});
  all(render3(R3.createElement(Full, {token: read})), node => node.type === 'button')[0].props.onClick();
  tree = render3(R3.createElement(Full, {token: read}));
  assert.equal(words(all(tree, cls('watch-toggle-note'))[0]), 'Your list of tokens is full. Stop watching a token to add this one.');
  assert.equal(full.has('lp_mvmnt_764612'), false);
});

test('the tokens part\'s words are listed, and its styles keep to the design rules', () => {
  const source = readFileSync(new URL('../src/wallets-views.mjs', import.meta.url), 'utf8');
  for (const phrase of TOKEN_WATCH_TEXT) assert.ok(source.includes(`'${phrase.replaceAll('\'', '\\\'')}'`) || phrase === TOKEN_CHANGE_TEMPLATE, phrase);
  assert.ok(TOKEN_WATCH_TEXT.includes('Total supply changed since your last visit: {amount}'));
  for (const banned of [/verified/i, /scam/i, /safe/i, /disclaimer/i, /\d/]) assert.doesNotMatch(TOKEN_WATCH_TEXT.join(' '), banned);
  // One word for one act: the button says Watch, so the list and every line about it do too.
  assert.doesNotMatch([...TOKEN_WATCH_TEXT, ...WALLETS_TEXT].join(' '), /follow/i);
  const css = readFileSync(new URL('../src/styles/87-token-wallet.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, 'colors come from tokens');
  assert.doesNotMatch(css, /border-radius/, 'no shape of its own: no pills');
  assert.doesNotMatch(css, /border-(?:left|right|inline-start|inline-end)\s*:/, 'no stripe down a side');
  assert.doesNotMatch(css, /text-transform\s*:\s*uppercase/);
  assert.match(css, /@media\(max-width:767px\)\{[\s\S]*token-follow-table[\s\S]*wallet-tokens-table/);
  // On a phone two figures share a line: a long one (a supply of twenty digits) breaks inside its cell instead of running over the next.
  const phone = css.slice(css.indexOf('@media(max-width:767px)'));
  for (const figure of ['.token-follow-table .wallets-amount', '.token-follow-table .token-follow-delta', '.wallet-tokens-table .wallet-token-num']) {
    const rule = [...phone.matchAll(/([^{}]*)\{([^}]*)\}/g)].find(found => found[1].split(',').map(part => part.trim()).includes(figure));
    assert.ok(rule, figure);
    assert.match(rule[2], /white-space:normal/, figure); assert.match(rule[2], /overflow-wrap:anywhere/, figure);
  }
});

test('the page wording is listed, plain and calm, and the styles keep to the design rules', () => {
  const source = readFileSync(new URL('../src/wallets-views.mjs', import.meta.url), 'utf8');
  for (const phrase of WALLETS_TEXT) assert.ok(source.includes(`'${phrase}'`), phrase);
  for (const banned of [/read-only/i, /disclaimer/i, /financial advice/i, /estimat/i, /≈/, /\bACCOUNTS?\b/, /\bWALLETS\b/]) assert.doesNotMatch(WALLETS_TEXT.join(' '), banned);
  const css = readFileSync(new URL('../src/styles/86-wallets.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, 'colors come from tokens');
  for (const radius of css.matchAll(/border(?:-[a-z]+){0,2}-radius\s*:\s*([^;}]+)/g))
    assert.match(radius[1].trim(), /^(?:var\(--x-radius(?:-small|-card)?(?:,\d+px)?\)|0)$/, radius[0]);
  assert.doesNotMatch(css, /border-(?:left|right|inline-start|inline-end)\s*:\s*[2-9]/);
  // The two choices of the switch touch at every width, and the frame's nav gap on phones does not part them.
  for (const rule of css.matchAll(/([^{}]*\bwallets-switch)\{([^}]*)\}/g)) assert.match(rule[2], /(?:^|;)gap:0(?:;|$)/, rule[0]);
  assert.match(css, /#root nav\.wallets-switch/);
  // A phone card's labels stay alike: the figure style is on the figure inside a cell, never on the cell.
  for (const rule of css.matchAll(/([^{}]*)\{([^}]*)\}/g))
    if (/wallets-cell-(?:value|balance)(?![\w-])(?:\s*[,{]|$)/.test(rule[1].trim())) assert.doesNotMatch(rule[2], /(?:^|;)\s*(?:font|color)\s*:/, rule[0]);
});

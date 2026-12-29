// The wallets list, the watchlist and the Watch button, from a balance map shaped like the chain
// today. A small React stand-in renders the whole tree; the node, the archive, the storage and the
// kit are fakes. Nothing here reaches a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createWalletsViews, createWatchButton, balanceParts, walletRows, sortRows, rawDigits, WALLETS_TEXT, PAGE_SIZE, listAge, LIST_AGE_NOTE_MS, POLL_LIMITS, TICK_MS, matchState, MATCH_LAG_MS, LIST_FLAGS} from '../src/wallets-views.mjs';
import {createWatchlist, watchKey, createTokenWatchlist, tokenWatchKey, recordTokenSeen} from '../src/watchlist.mjs';
import {createTokenWatchButton, signedTokens, TOKEN_WATCH_TEXT, CHANGE_LEADS} from '../src/wallets-views.mjs';
import {CHECK_ROUND} from '../src/token-watch-check.mjs';
import {setNumberLocale} from '../src/numbers.mjs';
import {fallbackKit} from '../src/experience.mjs';
import {validateAccountsSnapshot} from '../src/accounts.mjs';
import {DEFAULT_LIMITS} from '../src/accounts-snapshot.mjs';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const A = '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj', V = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL', C = '86TZWQYSiRkccYEAWfU2zbTvwcDouRFFWJ4TLkuYmkB1';
const SYSTEM = '11111111111111111111111111111111';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const made = index => { let n = (1n << 255n) + BigInt(index), text = ''; while (n > 0n) { text = ALPHABET[Number(n % 58n)] + text; n /= 58n; } return text; };

// ---- A small React: function components with hooks per instance, effects run after each render.
function createReact() {
  const stores = new Map(), effects = [], cleanups = [];
  // Object refs are attached to the drawn node (which can take focus) and cleared once that node is gone, before effects run.
  const focus = {node: null};
  let attached = new Set(), drawing = new Set();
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
    const out = {type, props, children: []};
    if (props?.ref && typeof props.ref === 'object') {
      Object.defineProperty(out, 'focus', {value: () => { focus.node = out; }});
      props.ref.current = out; drawing.add(props.ref);
    }
    out.children = kids(props.children).map((child, index) => render(child, path + '/' + index)).flat().filter(child => child !== null);
    return out;
  }
  return {React, focused: () => focus.node, render(element) {
    drawing = new Set();
    const tree = render(element);
    for (const ref of attached) if (!drawing.has(ref)) ref.current = null;
    attached = drawing;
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
function page({view = 'wallets', api = {}, kit = stubKit(), network = 'mainnet', storage = memory(), watchlist, now = () => T0, tools = {}} = {}) {
  const {React, render, unmount, focused} = createReact();
  let reads = 0;
  const live = {balances: async () => { reads++; return balances(); }, accountAges: async () => { throw new Error('archive unavailable'); }, ...api};
  const store = watchlist || createWatchlist({storage, now: () => T0, network});
  // A ticker that never ticks unless a test hands in its own.
  const Route = createWalletsViews(React, {Link: 'Link', api: live, kit, network, storage, now, events: null, ticker: {set: () => 1, clear() {}}, watchlist: store, ...tools});
  return {React, store, focused, reads: () => reads, draw: () => render(React.createElement(Route, {view, Fallback: () => 'compiled list'})),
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
  // Without the shared list of every wallet, Mainnet's list is the node's largest wallets, and says so.
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Wallets on Xeris and the XRS each one holds, largest first.');
  assert.deepEqual(all(tree, cls('wallets-note')).map(words), ['Showing the largest wallets only. The full list is not available right now.']);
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
  assert.deepEqual([words(balance), balance.props.title, balance.props.translate], ['164,524,476.557855331', '164,524,476.557855331 XRS', 'no']);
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
  // On Mainnet the node's map holds only its largest wallets, so one missing from it may hold anything: a dash, never 0.
  assert.equal(words(cell(rowsOf(tree)[0], 'Balance (XRS)')), '—Not available right now');
  assert.equal(words(cell(rowsOf(tree)[0], 'Value')), '—Not available right now');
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

test('on Testnet nothing changes: one read of the balance map, a watched wallet missing from it holds 0, no notes', async () => {
  const storage = memory();
  createWatchlist({storage, now: () => T0, network: 'testnet'}).add(made(500));
  let snapshots = 0;
  const api = {accountsSnapshot: async () => { snapshots++; throw new Error('never asked on Testnet'); }};
  let ui = page({view: 'watchlist', storage, network: 'testnet', api});
  let tree = await ui.settled();
  assert.equal(words(cell(rowsOf(tree)[0], 'Balance (XRS)')), '0');
  assert.doesNotMatch(words(rowsOf(tree)[0]), /Not available/);
  ui.unmount();
  ui = page({view: 'wallets', storage, network: 'testnet', api});
  tree = await ui.settled();
  assert.equal(ui.reads(), 1); assert.equal(snapshots, 0);
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Every wallet on Xeris and the XRS it holds, largest first.');
  assert.equal(all(tree, cls('wallets-notes')).length, 0); assert.equal(all(tree, cls('wallets-about')).length, 0);
  ui.unmount();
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

test('Tokens you watch: under the wallets, each with its symbol, figures as last read, and what changed since the reader started watching', async () => {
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
    assert.equal(ui.reads(), 1, 'without a node client that reads tokens, the tokens part reads nothing: only the wallets\' one balance read');
    const section = tokenSection(tree);
    assert.equal(section.type, 'section'); assert.equal(section.props['aria-labelledby'], 'token-follow-title');
    assert.equal(words(all(section, cls('wallets-section-lede'))[0]),
      'Each time you open this page, a few tokens are checked again, the ones checked longest ago first.');
    assert.equal(all(section, cls('token-follow-visit')).length, 0, 'a first visit has no last visit to name');
    assert.deepEqual(all(section, node => node.type === 'th').map(words), ['Token', 'Total supply', 'Holders', 'Price in the pool', 'Checked', 'Stop watching']);
    assert.deepEqual(all(section, node => node.props?.['data-term']).map(node => node.props['data-term']), ['total-supply', 'holders-count', 'pool-price']);
    const rows = tokenRows(tree);
    assert.deepEqual(rows.map(row => all(row, node => node.type === 'Link')[0].props.to), ['/token/odd_token', '/token/fake_xrs_1', '/token/lp_mvmnt_764612']);
    const [odd, fake, mvmnt] = rows;
    // MVMNT: its symbol as chain text, whole tokens, the new holder count, and the burn since the last visit.
    assert.equal(words(cell(mvmnt, 'Token')), 'MVMNT');
    assert.equal(all(cell(mvmnt, 'Token'), node => node.type === 'bdi')[0].props.translate, 'no');
    assert.equal(words(all(cell(mvmnt, 'Total supply'), cls('wallets-amount'))[0]), '999,500');
    const line = all(cell(mvmnt, 'Total supply'), cls('token-follow-change'))[0];
    assert.equal(words(line), 'Since you started watching it: −500');
    assert.equal(line.props.translate, undefined, 'the line is one text, the figure inside it written the reader\'s way');
    assert.equal(words(all(cell(mvmnt, 'Holders'), cls('wallets-amount'))[0]), '4');
    assert.equal(words(all(cell(mvmnt, 'Holders'), cls('token-follow-change'))[0]), 'Since you started watching it: +1');
    // A user token calling itself "XRS" is followed by its ID, so it never passes for the coin.
    assert.equal(words(cell(fake, 'Token')), 'XRSfake_xrs_1');
    assert.equal(words(all(cell(fake, 'Total supply'), cls('token-follow-change'))[0]), 'Since you started watching it: +1,000');
    assert.equal(all(cell(fake, 'Holders'), cls('token-follow-change')).length, 0, 'no line where nothing changed');
    // A token whose figures were never read: its ID, and a dash for each figure.
    assert.equal(words(cell(odd, 'Token')), 'odd_token');
    assert.match(words(cell(odd, 'Total supply')), /Not available right now/); assert.match(words(cell(odd, 'Holders')), /Not available right now/);
    assert.equal(all(odd, cls('token-follow-change')).length, 0);
    // The visit is remembered at once, and the lines stay while the page is open.
    assert.equal(followed(storage).list().find(item => item.token_id === 'lp_mvmnt_764612').shown.supply, '999500000000000');
    tree = ui.draw();
    assert.equal(all(tokenSection(tree), cls('token-follow-change')).length, 3);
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
  // A reload within the same visit keeps the lines.
  const reload = page({view: 'watchlist', storage, now: () => T0 + 60_000});
  assert.equal(all(tokenSection(await reload.settled()), cls('token-follow-change')).length, 2);
  reload.unmount();
  // The next visit, more than half an hour later: nothing has changed since, so no line, and the last visit is named.
  const again = page({view: 'watchlist', storage, now: () => T0 + 60_000 + 3 * 3_600_000});
  const next = tokenSection(await again.settled());
  assert.equal(all(next, cls('token-follow-change')).length, 0);
  assert.equal(words(all(next, cls('token-follow-visit'))[0]), 'Your last visit: 3 hrs ago');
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
  assert.equal(words(all(cell(usdc, 'Total supply'), cls('wallets-amount'))[0]), '35.101886');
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
  // The Wallets list keeps its own lede whatever is followed (on Mainnet without the shared list, the hedged one).
  ui = page({view: 'wallets', storage});
  tokens.add({token_id: 'lp_mvmnt_764612', symbol: 'MVMNT', name: 'Movement', decimals: 9, current_supply: '1000', holder_count: 3});
  assert.equal(words(all(await ui.settled(), cls('page-lede'))[0]), 'Wallets on Xeris and the XRS each one holds, largest first.');
  ui.unmount();
  ui = page({view: 'wallets', storage, network: 'testnet'});
  assert.equal(words(all(await ui.settled(), cls('page-lede'))[0]), 'Every wallet on Xeris and the XRS it holds, largest first.');
  ui.unmount();
  assert.ok(TOKEN_WATCH_TEXT.includes('The wallets and tokens you watch, kept in this browser only and never sent anywhere.'));
});

test('the change of a supply is written in whole tokens with a true minus and all significant decimals', () => {
  setNumberLocale('en-US');
  assert.equal(signedTokens('-500000000000', 9), '−500');
  assert.equal(signedTokens('+1000', 0), '+1,000');
  assert.equal(signedTokens('+1', 6), '+0.000001');
  assert.equal(signedTokens('-500', 9), '−0.0000005', 'a burn too small for four places is written in full');
  assert.equal(signedTokens('+123456789', 6), '+123.456789');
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
  for (const phrase of TOKEN_WATCH_TEXT) assert.ok(source.includes(`'${phrase.replaceAll('\'', '\\\'')}'`), phrase);
  // Words the list no longer says.
  for (const gone of ['Total supply changed since your last visit', 'Tokens checked now', 'Could not check now', 'What each token\'s own page showed']) {
    assert.ok(!TOKEN_WATCH_TEXT.some(phrase => phrase.includes(gone)), gone); assert.ok(!source.includes(gone), gone);
  }
  for (const banned of [/verified/i, /scam/i, /safe/i, /disclaimer/i, /\d/]) assert.doesNotMatch(TOKEN_WATCH_TEXT.join(' '), banned);
  // One word for one act: the button says Watch, so the list and every line about it do too.
  assert.doesNotMatch([...TOKEN_WATCH_TEXT, ...WALLETS_TEXT].join(' '), /follow/i);
  const css = readFileSync(new URL('../src/styles/87-token-wallet.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, 'colors come from tokens');
  assert.doesNotMatch(css, /border-radius/, 'no shape of its own: no pills');
  assert.doesNotMatch(css, /border-(?:left|right|inline-start|inline-end)\s*:/, 'no stripe down a side');
  assert.doesNotMatch(css, /text-transform\s*:\s*uppercase/);
  assert.match(css, /@media\(max-width:767px\)\{[\s\S]*token-follow-table[\s\S]*wallet-tokens-table/);
  // Below 380 px each of the watchlist's figures takes the whole card.
  const narrow = css.slice(css.indexOf('@media(max-width:550px)'));
  for (const name of ['token-follow-cell-supply', 'token-follow-cell-holders', 'token-follow-cell-price', 'token-follow-cell-checked']) assert.ok(narrow.includes(name), name);
  // On a phone two figures share a line: a long one (a supply of twenty digits) breaks inside its cell instead of running over the next.
  const phone = css.slice(css.indexOf('@media(max-width:767px)'));
  for (const figure of ['.token-follow-table .wallets-amount', '.token-follow-table .token-follow-change', '.wallet-tokens-table .wallet-token-num']) {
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

/* ---- Checking watched tokens again ------------------------------------------------------- */

const HOUR = 3_600_000;
const XRS_UNITS = n => String(BigInt(n) * 1_000_000_000n);
/**
 * A node that answers token reads as the explorer's client does: the exact read as {row, stale}, the first page of
 * holders with its count, a pool's live state, and on Testnet the rows of several tokens in one read. `gate` holds
 * every token read until it is opened; `fail(id)` makes a token's reads fail. Counts reads and reads in flight.
 */
function tokenNode({rows, pools = {}, fail = () => false} = {}) {
  const asked = {exact: [], holders: [], pools: [], rows: [], inFlight: 0, most: 0, balances: 0};
  let open = null;
  const gate = {promise: Promise.resolve(), hold() { this.promise = new Promise(resolve => { open = resolve; }); }, open: () => open?.()};
  const read = async work => {
    asked.inFlight++; asked.most = Math.max(asked.most, asked.inFlight);
    try { await gate.promise; await tick(); return work(); } finally { asked.inFlight--; }
  };
  let release = null;
  const balancesRead = new Promise(resolve => { release = () => resolve(balances()); });
  const api = {
    balances: () => { asked.balances++; return balancesRead; },
    token: (id, options) => { asked.exact.push([id, options]); return read(() => { if (fail(id)) throw new Error('down'); return {row: rows[id] ? {token_id: id, ...rows[id]} : null, stale: false}; }); },
    holdersPage: (id, options) => { asked.holders.push([id, options]); return read(() => { if (fail(id)) throw new Error('down'); return {rows: [], total: rows[id].holders, complete: false, next: null}; }); },
    poolState: id => { asked.pools.push(id); return read(() => pools[id] ?? null); },
    tokenRows: ids => { asked.rows.push(ids); return read(() => ({rows: new Map(ids.filter(id => rows[id]).map(id => [id, {token_id: id, ...rows[id]}])), stale: false})); },
  };
  return {asked, api, gate, releaseBalances: () => release()};
}
async function until(ui, done, turns = 80) {
  let tree = ui.draw();
  for (let turn = 0; turn < turns && !done(tree); turn++) { await tick(); tree = ui.draw(); }
  return tree;
}
// Seven watched tokens, watched an hour apart, the oldest first; the newest one priced in its pool.
function sevenWatched(storage, {network = 'mainnet'} = {}) {
  let clock = T0 - 10 * HOUR;
  const tokens = createTokenWatchlist({storage, now: () => clock, network});
  const rows = {};
  for (let index = 0; index < 7; index++) {
    const id = 'tok_w' + index;
    rows[id] = {symbol: 'W' + index, name: 'Watched ' + index, decimals: 0, current_supply: String(1000 + index), holders: 10 + index};
    const price = index === 6 ? {pool: 'pool_w6', quote: 'xrs_native', rt: '1000', rq: XRS_UNITS(2000)} : null;
    tokens.add({token_id: id, symbol: 'W' + index, name: 'Watched ' + index, decimals: 0, current_supply: '1000', holder_count: 10, price});
    clock += HOUR;
  }
  return rows;
}
const rowOf = (tree, symbol) => tokenRows(tree).find(row => words(cell(row, 'Token')) === symbol);
const statusOf = tree => words(all(tokenSection(tree), cls('token-follow-status'))[0]);
const moreButton = tree => all(tokenSection(tree), cls('token-follow-more'))[0];

test('each visit checks the five tokens checked longest ago, after the wallets\' balance read, three reads at a time; a button checks the rest', async () => {
  setNumberLocale('en-US');
  const storage = memory(), rows = sevenWatched(storage);
  // Since the reader watched them: the supply of each went up by its index, its holders too, and the newest one's
  // price rose by 24% in its pool.
  const pools = {pool_w6: {token_a: 'tok_w6', token_b: 'xrs_native', reserve_a: '1000', reserve_b: XRS_UNITS(2480), fee_bps: 30, is_active: true}};
  const node = tokenNode({rows, pools});
  node.gate.hold();
  const ui = page({view: 'watchlist', storage, api: node.api});
  try {
    let tree = await ui.settled();
    const order = () => tokenRows(ui.draw()).map(row => words(cell(row, 'Token')));
    const before = order();
    assert.deepEqual(before, ['W6', 'W5', 'W4', 'W3', 'W2', 'W1', 'W0'], 'newest watched first');
    // Nothing is read for the tokens while the wallets' balance read is still out.
    assert.deepEqual([node.asked.exact.length, node.asked.holders.length, node.asked.pools.length], [0, 0, 0]);
    assert.equal(statusOf(tree), 'Checking tokens…');
    node.releaseBalances();
    tree = await until(ui, drawn => all(tokenSection(drawn), cls('token-follow-checking')).length > 0);
    // Each token says it is being checked only while its own read runs.
    const checking = all(tokenSection(tree), cls('token-follow-checking'));
    assert.ok(checking.length >= 1 && checking.length <= 3, String(checking.length));
    assert.equal(words(checking[0]), 'Checking…');
    assert.equal(all(tokenSection(tree), node => node.props?.['aria-busy'] === 'true').length, checking.length);
    node.gate.open();
    tree = await until(ui, drawn => statusOf(drawn) === '' && Boolean(moreButton(drawn)));
    // The five checked longest ago: W0 to W4. Three reads at most at once.
    assert.deepEqual(node.asked.exact.map(([id]) => id).sort(), ['tok_w0', 'tok_w1', 'tok_w2', 'tok_w3', 'tok_w4']);
    assert.equal(CHECK_ROUND, 5);
    assert.ok(node.asked.exact.every(([, options]) => options.withState === true && options.optional === true));
    assert.ok(node.asked.most <= 3, 'reads at once: ' + node.asked.most);
    assert.deepEqual(order(), before, 'rows keep their places after a round');
    // A checked token's new figures, each with its line; the age it was read.
    const w3 = rowOf(tree, 'W3');
    assert.equal(words(all(cell(w3, 'Total supply'), cls('wallets-amount'))[0]), '1,003');
    assert.equal(words(all(cell(w3, 'Total supply'), cls('token-follow-change'))[0]), 'Since you started watching it: +3');
    assert.equal(words(all(cell(w3, 'Holders'), cls('token-follow-change'))[0]), 'Since you started watching it: +3');
    assert.equal(words(cell(w3, 'Checked')), 'just now');
    assert.equal(all(cell(rowOf(tree, 'W6'), 'Checked'), node => node.type === 'time')[0].props.title !== undefined, true);
    // The second round, by the button: the two left, then no button.
    const button = moreButton(tree);
    assert.equal(words(button), 'Check more tokens'); assert.equal(button.type, 'button');
    button.props.onClick();
    tree = await until(ui, drawn => statusOf(drawn) === '' && !moreButton(drawn) && node.asked.exact.length === 7);
    assert.deepEqual(node.asked.exact.map(([id]) => id).slice(5).sort(), ['tok_w5', 'tok_w6']);
    assert.equal(node.asked.exact.length, 7, 'no token is checked twice in one page view');
    assert.deepEqual(node.asked.pools, ['pool_w6'], 'only the pool its own page priced it in');
    // The price in the pool, in the pool's terms, with the pool linked and the change since watching.
    const price = cell(rowOf(tree, 'W6'), 'Price in the pool');
    assert.equal(words(all(price, cls('wallets-amount'))[0]), '2.48 wXRS');
    assert.equal(all(price, cls('wallets-amount'))[0].props.translate, 'no');
    const pool = all(price, node => node.type === 'Link')[0];
    assert.deepEqual([pool.props.to, words(pool)], ['/contract/pool_w6', 'pool_w6']);
    assert.equal(words(all(price, cls('token-follow-change'))[0]), 'Since you started watching it: up 24%');
    // A token with no pool: a dash that says the figure is not available.
    assert.equal(words(cell(rowOf(tree, 'W2'), 'Price in the pool')), '—Not available right now');
    // No money anywhere in the tokens part, and no count of checks.
    assert.equal(all(tokenSection(tree), cls('fiat')).length, 0);
    assert.doesNotMatch(words(tokenSection(tree)), /Tokens checked now|\$/);
    assert.equal(node.asked.balances, 1);
  } finally { ui.unmount(); }
});

test('when every check of a round fails the page says the network could not be reached and offers Try again for those tokens', async () => {
  setNumberLocale('en-US');
  const storage = memory(), rows = sevenWatched(storage);
  let down = true;
  const node = tokenNode({rows, fail: () => down});
  const ui = page({view: 'watchlist', storage, api: node.api});
  try {
    await ui.settled();
    node.releaseBalances();
    let tree = await until(ui, drawn => statusOf(drawn) === 'The network could not be reached.');
    const w0 = rowOf(tree, 'W0');
    // The figures stay as they were, with the age they were read and a quiet note.
    assert.equal(words(all(cell(w0, 'Total supply'), cls('wallets-amount'))[0]), '1,000');
    assert.equal(words(all(cell(w0, 'Checked'), cls('token-follow-note'))[0]), 'Could not be read right now');
    assert.match(words(cell(w0, 'Checked')), /^10 hrs ago/);
    assert.equal(all(tokenSection(tree), cls('token-follow-status'))[0].props.role, 'status');
    const button = moreButton(tree);
    assert.equal(words(button), 'Try again');
    down = false;
    button.props.onClick();
    tree = await until(ui, drawn => statusOf(drawn) === '' && words(moreButton(drawn) ?? '') === 'Check more tokens');
    assert.deepEqual(node.asked.exact.map(([id]) => id).slice(5).sort(), ['tok_w0', 'tok_w1', 'tok_w2', 'tok_w3', 'tok_w4'], 'the same five, read again');
    assert.equal(all(cell(rowOf(tree, 'W0'), 'Checked'), cls('token-follow-note')).length, 0);
  } finally { ui.unmount(); }
});

test('on Testnet the list has no Holders column and a round is one read of the tokens\' rows', async () => {
  setNumberLocale('en-US');
  const storage = memory(), rows = sevenWatched(storage, {network: 'testnet'});
  const node = tokenNode({rows});
  const ui = page({view: 'watchlist', storage, api: node.api, network: 'testnet'});
  try {
    await ui.settled();
    node.releaseBalances();
    const tree = await until(ui, drawn => statusOf(drawn) === '' && Boolean(moreButton(drawn)));
    const section = tokenSection(tree);
    assert.deepEqual(all(section, node => node.type === 'th').map(words), ['Token', 'Total supply', 'Price in the pool', 'Checked', 'Stop watching']);
    assert.deepEqual(tokenRows(tree)[0].children.map(node => node.props['data-label'] ?? null), ['Token', 'Total supply', 'Price in the pool', 'Checked', null]);
    assert.deepEqual(node.asked.rows, [['tok_w0', 'tok_w1', 'tok_w2', 'tok_w3', 'tok_w4']]);
    assert.deepEqual([node.asked.exact.length, node.asked.holders.length], [0, 0]);
  } finally { ui.unmount(); }
});

test('every word of the tokens part is a listed string or one of its patterns, and a symbol never sits inside one', async () => {
  setNumberLocale('en-US');
  const storage = memory(), rows = sevenWatched(storage);
  const pools = {pool_w6: {token_a: 'tok_w6', token_b: 'xrs_native', reserve_a: '1000', reserve_b: XRS_UNITS(1900), fee_bps: 30, is_active: true}};
  const node = tokenNode({rows, pools});
  const ui = page({view: 'watchlist', storage, api: node.api});
  try {
    await ui.settled();
    node.releaseBalances();
    let tree = await until(ui, drawn => Boolean(moreButton(drawn)));
    moreButton(tree).props.onClick();
    tree = await until(ui, drawn => statusOf(drawn) === '' && !moreButton(drawn));
    const shown = [];
    (function walk(node) {
      if (!node || typeof node !== 'object' || node.props?.translate === 'no' || node.type === 'bdi') return;
      for (const child of node.children || []) if (typeof child === 'string' && /\p{L}{2}/u.test(child)) shown.push(child);
      (node.children || []).forEach(walk);
    })(tokenSection(tree));
    const N = '\\d[\\d,]*', P = '%?\\d[\\d.,]*%?';
    const leads = Object.values(CHANGE_LEADS).map(lead => lead.replace(/ /g, ' '));
    const patterns = [new RegExp(`^(?:${leads.join('|')}): [+−]${N}$`),
      new RegExp(`^(?:${leads.join('|')}): (?:up|down) (?:less than |more than )?${P}$`), /^Your last visit: .+$/, /^(?:just now|\d.* ago)$/];
    const unknown = [...new Set(shown)].filter(text => !TOKEN_WATCH_TEXT.includes(text) && !patterns.some(rule => rule.test(text)));
    assert.deepEqual(unknown, []);
    assert.ok(shown.includes('Since you started watching it: down 5%'), shown.join(' | '));
    assert.deepEqual(CHANGE_LEADS, {visit: 'Since your last visit', watching: 'Since you started watching it'});
  } finally { ui.unmount(); }
});

test('a token priced in an xUSDC pool keeps its price when the XRS price arrives after the page opens', async () => {
  setNumberLocale('en-US');
  const storage = memory();
  const tokens = createTokenWatchlist({storage, now: () => T0 - HOUR, network: 'mainnet'});
  tokens.add({token_id: 'tok_dollar', symbol: 'DOLR', name: 'Dollar token', decimals: 0, current_supply: '1000', holder_count: 5,
    price: {pool: 'pool_dollar', quote: 'xeris_usdc', rt: '1000', rq: String(20_000n * 1_000_000n)}});
  const rows = {tok_dollar: {symbol: 'DOLR', name: 'Dollar token', decimals: 0, current_supply: '1000', holders: 5}};
  // The pool now holds more dollars for the same tokens: a higher price, measured only with the XRS price.
  const pools = {pool_dollar: {token_a: 'tok_dollar', token_b: 'xeris_usdc', reserve_a: '1000', reserve_b: String(25_000n * 1_000_000n), fee_bps: 30, is_active: true}};
  const node = tokenNode({rows, pools});
  // The money layer has no XRS price yet when the list mounts; it answers before the wallets' balance read settles.
  const kit = stubKit();
  const ui = page({view: 'watchlist', storage, api: node.api, kit});
  try {
    await ui.settled();
    kit.money.xrsQuote = () => ({numerator: '1423', denominator: '100000000'});
    node.releaseBalances();
    const tree = await until(ui, drawn => statusOf(drawn) === '' && node.asked.pools.length === 1 && !all(tokenSection(drawn), cls('token-follow-checking')).length);
    assert.deepEqual(node.asked.pools, ['pool_dollar']);
    const entry = createTokenWatchlist({storage, network: 'mainnet'}).list()[0];
    assert.deepEqual([entry.now.rt, entry.now.rq], ['1000', String(25_000n * 1_000_000n)], 'the check keeps a price for the xUSDC pool');
    const price = cell(rowOf(tree, 'DOLR'), 'Price in the pool');
    assert.equal(words(all(price, cls('wallets-amount'))[0]), '25 xUSDC');
    assert.equal(words(all(price, cls('token-follow-change'))[0]), 'Since you started watching it: up 25%');
  } finally { ui.unmount(); }
});

test('after a round started by a button, focus stays on the button, or goes to the status line once no button is left', async () => {
  setNumberLocale('en-US');
  const storage = memory(), rows = sevenWatched(storage);
  let down = true;
  const node = tokenNode({rows, fail: () => down});
  const ui = page({view: 'watchlist', storage, api: node.api});
  try {
    await ui.settled();
    node.releaseBalances();
    let tree = await until(ui, drawn => statusOf(drawn) === 'The network could not be reached.');
    assert.equal(ui.focused(), null, 'the round a visit starts by itself moves no focus');
    // Try again, and every check fails again: the Try again button is still there, and keeps focus.
    moreButton(tree).props.onClick();
    tree = await until(ui, drawn => node.asked.exact.length === 10 && statusOf(drawn) === 'The network could not be reached.');
    assert.equal(words(moreButton(tree)), 'Try again');
    assert.equal(ui.focused(), moreButton(tree));
    // Try again works, then Check more tokens checks the last two: no button is left, so focus goes to the status line.
    down = false;
    moreButton(tree).props.onClick();
    tree = await until(ui, drawn => statusOf(drawn) === '' && words(moreButton(drawn) ?? '') === 'Check more tokens');
    assert.equal(ui.focused(), moreButton(tree));
    moreButton(tree).props.onClick();
    tree = await until(ui, drawn => statusOf(drawn) === '' && !moreButton(drawn) && node.asked.exact.length === 17);
    assert.equal(moreButton(tree), undefined);
    assert.equal(ui.focused(), all(tokenSection(tree), cls('token-follow-status'))[0]);
  } finally { ui.unmount(); }
});

test('the Watch button hands over a price the token\'s page reads after its first paint', () => {
  let clock = T0;
  const storage = memory(), tokens = followed(storage, () => clock);
  const handed = [];
  const store = {...tokens, seen: reading => { handed.push(reading); return tokens.seen(reading); }};
  const {React, render} = createReact();
  const Button = createTokenWatchButton(React, {tokens: store});
  const read = {token_id: 'lp_mvmnt_764612', symbol: 'MVMNT', name: 'Movement', decimals: 0, current_supply: '1000', holder_count: 3};
  let tree = render(React.createElement(Button, {token: read}));
  all(tree, node => node.type === 'button')[0].props.onClick();
  tree = render(React.createElement(Button, {token: read}));
  const before = handed.length;
  // A moment later, the same figures, now with the pool's price.
  const price = {pool: 'pool_mvmnt', quote: 'xrs_native', rt: '1000', rq: XRS_UNITS(2000)};
  clock += 1000;
  render(React.createElement(Button, {token: {...read, price}}));
  assert.equal(handed.length, before + 1, 'the price is handed over');
  assert.deepEqual(handed.at(-1).price, price);
  const entry = tokens.list()[0];
  assert.deepEqual([entry.pool, entry.now.rt, entry.now.rq], ['pool_mvmnt', '1000', XRS_UNITS(2000)]);
  // Drawn again with nothing new: nothing more is handed over.
  render(React.createElement(Button, {token: {...read, price: {...price}}}));
  assert.equal(handed.length, before + 1);
});

/* ---- Mainnet's shared list of every wallet ----------------------------------------------------- */

const LIST_COLUMNS = ['address', 'balance_raw', 'balance_slot', 'first_seen_slot', 'first_seen_timestamp_ms', 'flags'];
// A list as the server writes it, checked as the browser checks it.
function list(rows, {listing = {}, poll = 60_000, extra = {}} = {}) {
  return validateAccountsSnapshot({schema: 'xeris-accounts-snapshot-v2', network: 'mainnet', chain_id: 'xeris-mainnet-v4', updated_at_ms: T0,
    node: {slot: 400000, total_accounts: 308, total_transactions: 1154, validator_count: 3},
    listing: {status: 'complete', tip_slot: 399990, through_slot: 399990, count: rows.length, truncated: false, limit: 40000, listed_at_ms: T0, stale: false, ...listing},
    largest: {slot: 400000, count: 100, excluded_entries: 2}, tracking: {through_slot: 399990, gap_slot: 0},
    refresh: {poll_after_ms: poll, last_errors: []}, columns: LIST_COLUMNS, rows, ...extra});
}
// V and A largest, C re-checking, made(0) still unread, made(1) not in the archive listing yet, and 25 small wallets.
function listRows({bump = 0} = {}) {
  return [[V, '164524476557855331', 400000, 1, T0 - 1_000_000_000, 3], [A, '28853866036905200', 400000, 58694, T0 - 500_000_000, 2],
    [C, '643391743054672', 399900, 5, T0 - 900_000_000, 8], [made(0), null, null, 200, T0 - 800_000_000, 0], [made(1), '100000000000', 399950, null, null, 4],
    ...Array.from({length: 25}, (_, index) => [made(10 + index), String((index + 1) * 1_000_000_000 + (index === 0 ? bump : 0)), 400000, 300 + index, null, 0])];
}
function fakeTimers() {
  const queue = new Map(); let id = 0;
  return {queue, set: (run, ms) => { queue.set(++id, {run, ms}); return id; }, clear: timer => { queue.delete(timer); },
    delays: () => [...queue.values()].map(item => item.ms),
    run() { const [key, item] = [...queue][0]; queue.delete(key); item.run(); }};
}
function fakeDocument() {
  const listeners = new Set();
  return {visibilityState: 'visible', addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn),
    fire() { for (const fn of listeners) fn(); }, listening: () => listeners.size};
}
const byWallet = tree => new Map(rowsOf(tree).map(row => [all(row, node => node.type === 'Link')[0].props.to.slice(9), row]));

test('Mainnet reads the shared list: the whole lede, the blocks the balances were read at, and each row\'s own state', async () => {
  setNumberLocale('en-US');
  const timers = fakeTimers();
  const ui = page({api: {accountsSnapshot: async () => ({snapshot: list(listRows()), etag: '"e1"', observedAtMs: T0})}, tools: {timers, document: fakeDocument()}});
  let tree = await ui.settled();
  assert.equal(ui.reads(), 0, 'the node\'s balance map is not read');
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Every wallet on Xeris and the XRS it holds, largest first.');
  assert.deepEqual(all(tree, cls('wallets-note')).map(words), ['Balances read between block 399,900 and block 400,000.', 'Balances still being read: 1',
    'Until every balance is read, the order of the list may change.', 'Balances being checked again: 1']);
  assert.equal(words(all(tree, cls('activity-range'))[0]), 'Showing 1–25 of 30 wallets');
  assert.deepEqual(all(tree, node => node.type === 'th').map(words), ['Wallet', 'First recorded↕', 'Balance (XRS)↓', 'Value']);
  const rows = byWallet(tree);
  assert.equal(all(cell(rows.get(V), 'First recorded'), node => node.type === 'time').length, 1);
  assert.equal(words(cell(rows.get(made(34)), 'First recorded')), 'Block 324');
  const unlisted = all(cell(rows.get(made(1)), 'First recorded'), cls('wallets-missing'))[0];
  assert.deepEqual([words(unlisted), unlisted.props.title], ['—Not in the archive listing yet', 'Not in the archive listing yet']);
  const recheck = all(cell(rows.get(C), 'Balance (XRS)'), cls('wallets-recheck'))[0];
  assert.deepEqual([words(recheck), recheck.props.title], ['Re-checking', 'Read at block 399,900']);
  assert.equal(all(cell(rows.get(C), 'Balance (XRS)'), cls('wallets-amount')).length, 1, 'the balance as read stays in view');
  assert.equal(all(cell(rows.get(A), 'Balance (XRS)'), cls('wallets-recheck')).length, 0);
  // The wallet still being read sorts last, with no figure.
  all(all(tree, cls('history-pagination'))[0], node => node.type === 'button' && words(node) === 'Last')[0].props.onClick();
  tree = ui.draw();
  const lastRow = rowsOf(tree).at(-1);
  assert.equal(all(lastRow, node => node.type === 'Link')[0].props.to, '/account/' + made(0));
  assert.equal(words(cell(lastRow, 'Balance (XRS)')), 'Reading…'); assert.equal(words(cell(lastRow, 'Value')), '—Not available right now');
  // About these figures: the two counts side by side, each said for what it is.
  const about = all(tree, cls('wallets-about'))[0];
  assert.equal(about.type, 'details'); assert.equal(words(all(about, node => node.type === 'summary')[0]), 'About these figures');
  const lines = all(about, node => node.type === 'p').map(words);
  assert.ok(lines.includes('Ledger entries on the node: 308')); assert.ok(lines.includes('Wallets in this list: 30'));
  assert.ok(lines.includes('These are two different counts. The ledger also holds entries that are not wallets, such as order escrows. This list holds every address seen in indexed transactions, including some that have never held XRS.'));
  assert.ok(lines.includes('Largest ledger entries that are not wallets: 2 of 100'));
  assert.ok(lines.includes('This list holds the wallets first seen up to block 399,990. The node is at block 400,000.'));
  assert.ok(lines.includes('Wallets the node reports that are not in the archive listing yet: 1'));
  ui.unmount();
  assert.equal(timers.queue.size, 0, 'leaving the page stops the polling');
});

test('the shared list is asked for again at the server\'s pace with its ETag, kept when unchanged, and never while the page is hidden', async () => {
  const timers = fakeTimers(), doc = fakeDocument(), asked = [];
  const answers = [{snapshot: list(listRows(), {poll: 1000}), etag: '"e1"'}, {notModified: true, etag: '"e1"'}, {snapshot: list(listRows({bump: 7}), {poll: 600_000}), etag: '"e2"'}];
  const ui = page({api: {accountsSnapshot: async ({etag}) => { asked.push(etag); return answers.shift(); }}, tools: {timers, document: doc}});
  let tree = await ui.settled();
  assert.deepEqual(asked, [null]);
  assert.deepEqual(timers.delays(), [10_000], 'the server\'s pace, never faster than every 10 s');
  timers.run(); tree = await ui.settled();
  assert.deepEqual(asked, [null, '"e1"']);
  assert.equal(rowsOf(tree).length, PAGE_SIZE, 'an unchanged list stays as it is');
  assert.deepEqual(timers.delays(), [10_000], 'and keeps its pace');
  // Hidden: the read that falls due waits until the page is in view again.
  doc.visibilityState = 'hidden'; timers.run(); await tick();
  assert.equal(asked.length, 2);
  doc.visibilityState = 'visible'; doc.fire(); tree = await ui.settled();
  assert.deepEqual(asked, [null, '"e1"', '"e1"']);
  assert.deepEqual(timers.delays(), [120_000], 'never slower than every 2 minutes');
  ui.unmount();
  assert.equal(doc.listening(), 0);
});

test('while the reader pages, a newer list waits behind a notice; Show them takes it, and the first page always shows the newest', async () => {
  const timers = fakeTimers();
  const answers = [{snapshot: list(listRows()), etag: '"e1"'}, {snapshot: list(listRows({bump: 50_000_000_000})), etag: '"e2"'}];
  const ui = page({api: {accountsSnapshot: async () => answers.shift()}, tools: {timers, document: fakeDocument()}});
  let tree = await ui.settled();
  all(all(tree, cls('history-pagination'))[0], node => node.type === 'button' && words(node) === 'Next')[0].props.onClick();
  tree = ui.draw();
  const before = rowsOf(tree).map(row => all(row, node => node.type === 'Link')[0].props.to);
  // made(10) grows past every other small wallet: in the new list it moves up to page 1.
  timers.run(); tree = await ui.settled();
  assert.deepEqual(rowsOf(tree).map(row => all(row, node => node.type === 'Link')[0].props.to), before, 'the rows of the page in view stay put');
  const notice = all(tree, cls('wallets-update'))[0];
  assert.equal(words(notice), 'Newer balances are ready. Show them'); assert.equal(notice.props.role, 'status');
  all(notice, node => node.type === 'button')[0].props.onClick();
  tree = ui.draw();
  assert.equal(all(tree, cls('wallets-update')).length, 0);
  assert.notDeepEqual(rowsOf(tree).map(row => all(row, node => node.type === 'Link')[0].props.to), before);
  assert.equal(words(all(tree, cls('activity-range'))[0]), 'Showing 26–30 of 30 wallets');
  ui.unmount();
});

test('until the shared list answers, or when it cannot, the node\'s largest wallets stand in and say so', async () => {
  const timers = fakeTimers();
  let mode = 'preparing';
  const api = {accountsSnapshot: async () => {
    if (mode === 'preparing') throw Object.assign(new Error('being prepared'), {code: 'PREPARING', retryable: true, retryAfterMs: 5000});
    if (mode === 'down') throw Object.assign(new Error('down'), {code: 'HTTP_ERROR', retryable: true});
    return {snapshot: list(listRows()), etag: '"e1"'};
  }};
  let ui = page({api, tools: {timers, document: fakeDocument()}});
  let tree = await ui.settled();
  assert.equal(ui.reads(), 1);
  assert.deepEqual(all(tree, cls('wallets-note')).map(words), ['The full list of wallets is being put together. The largest wallets are shown until then.']);
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Wallets on Xeris and the XRS each one holds, largest first.');
  assert.equal(rowsOf(tree).length, 5);
  assert.deepEqual(timers.delays(), [10_000]);
  mode = 'ok'; timers.run(); tree = await ui.settled();
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Every wallet on Xeris and the XRS it holds, largest first.');
  assert.equal(all(tree, cls('wallets-note')).map(words).includes('The full list of wallets is being put together. The largest wallets are shown until then.'), false);
  assert.equal(words(all(tree, cls('activity-range'))[0]), 'Showing 1–25 of 30 wallets');
  assert.equal(ui.reads(), 1, 'the stand-in is read once');
  // A list that once answered is kept through a later failure.
  mode = 'down'; timers.run(); tree = await ui.settled();
  assert.equal(words(all(tree, cls('activity-range'))[0]), 'Showing 1–25 of 30 wallets');
  ui.unmount();
  mode = 'down';
  ui = page({api, tools: {timers: fakeTimers(), document: fakeDocument()}});
  tree = await ui.settled();
  assert.deepEqual(all(tree, cls('wallets-note')).map(words), ['Showing the largest wallets only. The full list is not available right now.']);
  ui.unmount();
});

test('a list still being put together, or cut at its limit, never claims to hold every wallet', async () => {
  const listing = page({api: {accountsSnapshot: async () => ({snapshot: list(listRows().slice(0, 3), {listing: {status: 'listing', tip_slot: null, through_slot: null, count: null, listed_at_ms: null}}), etag: '"e"'})},
    tools: {timers: fakeTimers(), document: fakeDocument()}});
  let tree = await listing.settled();
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Wallets on Xeris and the XRS each one holds, largest first.');
  assert.ok(all(tree, cls('wallets-note')).map(words).includes('The full list of wallets is still being put together, so some wallets are missing for now.'));
  listing.unmount();
  const cut = page({api: {accountsSnapshot: async () => ({snapshot: list(listRows(), {listing: {truncated: true, through_slot: 399000, limit: 40000}}), etag: '"e"'})},
    tools: {timers: fakeTimers(), document: fakeDocument()}});
  tree = await cut.settled();
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Wallets on Xeris and the XRS each one holds, largest first.');
  assert.ok(all(all(tree, cls('wallets-about'))[0], node => node.type === 'p').map(words)
    .includes('This list stops at its limit of 40,000 wallets, so wallets first seen after block 399,000 are not in it yet.'));
  cut.unmount();
});

test('the watchlist on Mainnet takes its balances from the shared list; a wallet it does not hold yet has a dash that says so', async () => {
  const storage = memory();
  let clock = T0; const timed = createWatchlist({storage, now: () => clock});
  timed.add(A); clock += 10; timed.add(made(500)); clock += 10; timed.add(made(0));
  const ui = page({view: 'watchlist', storage, watchlist: timed, api: {accountsSnapshot: async () => ({snapshot: list(listRows()), etag: '"e"'})},
    tools: {timers: fakeTimers(), document: fakeDocument()}});
  const tree = await ui.settled();
  assert.equal(ui.reads(), 0);
  const rows = byWallet(tree);
  assert.equal(words(all(cell(rows.get(A), 'Balance (XRS)'), cls('wallets-amount'))[0]), '28,853,866.0369052');
  const missing = all(cell(rows.get(made(500)), 'Balance (XRS)'), cls('wallets-missing'))[0];
  assert.deepEqual([words(missing), missing.props.title], ['—Not listed yet', 'Not listed yet']);
  assert.equal(words(cell(rows.get(made(0)), 'Balance (XRS)')), 'Reading…');
  assert.equal(all(tree, cls('wallets-notes')).length, 0); assert.equal(all(tree, cls('wallets-about')).length, 0);
  ui.unmount();
});

/* ---- How old the shared list is, what it cannot trace, and the block of each balance ---------------------------- */

// The translator's own patterns: every sentence with a number in it must be one of them.
const SOURCE = JSON.parse(readFileSync(new URL('../locales/source.json', import.meta.url), 'utf8'));
const patternOf = text => SOURCE.patterns.find(pattern => new RegExp(pattern.match, 'u').test(text)) ?? null;
const HOUR_MS = 3_600_000;

test('listAge: whole minutes, hours or days once the list is more than five minutes old, and aged past the server\'s limit for a balance', () => {
  setNumberLocale('en-US');
  assert.equal(LIST_AGE_NOTE_MS, 300_000);
  const cases = [[300_000, null, false], [300_001, 'This list was last updated 5 minutes ago.', false], [7 * 60_000 + 59_000, 'This list was last updated 7 minutes ago.', false],
    [HOUR_MS, 'This list was last updated 60 minutes ago.', false], [HOUR_MS + 1, 'This list was last updated 60 minutes ago.', true],
    [119 * 60_000, 'This list was last updated 119 minutes ago.', true], [120 * 60_000, 'This list was last updated 2 hours ago.', true],
    [48 * HOUR_MS - 1, 'This list was last updated 47 hours ago.', true], [48 * HOUR_MS, 'This list was last updated 2 days ago.', true],
    [1500 * 24 * HOUR_MS, 'This list was last updated 1,500 days ago.', true]];
  for (const [age, text, aged] of cases) {
    assert.deepEqual(listAge(T0, HOUR_MS, T0 + age), {text, aged}, String(age));
    if (text) assert.ok(patternOf(text), 'a pattern the translator knows: ' + text);
  }
  // Without the server's limit nothing is aged; without a time nothing is said; a clock behind the server's says nothing.
  assert.deepEqual(listAge(T0, null, T0 + 2 * HOUR_MS), {text: 'This list was last updated 2 hours ago.', aged: false});
  assert.deepEqual(listAge(undefined, HOUR_MS, T0), {text: null, aged: false});
  assert.deepEqual(listAge(T0, HOUR_MS, Number.NaN), {text: null, aged: false});
  assert.deepEqual(listAge(T0, HOUR_MS, T0 - 600_000), {text: null, aged: false});
});

test('an old shared list says how old it is on both lists; past the limit for a balance every balance shows Re-checking, never as current', async () => {
  setNumberLocale('en-US');
  const timers = fakeTimers(), answers = [];
  let clock = T0;
  const extra = {tracking: {through_slot: 399990, gap_slot: 0, unattributed_slot: 399950}, balances: {recheck_after_ms: HOUR_MS}};
  const api = {accountsSnapshot: async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next; }};
  answers.push({snapshot: list(listRows(), {extra}), etag: '"e1"', observedAtMs: T0, stale: false, refreshing: false});
  const ui = page({api, now: () => clock, tools: {timers, document: fakeDocument()}});
  let tree = await ui.settled();
  let notes = all(tree, cls('wallets-note')).map(words);
  assert.equal(notes.some(line => line.startsWith('This list was last updated')), false, 'a list just written says nothing of its age');
  const traced = 'Some balances read before block 399,950 may since have changed through contract activity.';
  assert.ok(notes.includes(traced)); assert.ok(patternOf(traced));
  assert.ok(notes.includes('Balances being checked again: 1'));
  // Seven minutes on the server has nothing newer: the unchanged answer draws the page again, with the list's age first.
  clock = T0 + 7 * 60_000;
  answers.push({notModified: true, etag: '"e1"', observedAtMs: T0, stale: true, refreshing: true});
  timers.run(); tree = await ui.settled();
  notes = all(tree, cls('wallets-note')).map(words);
  assert.equal(notes[0], 'This list was last updated 7 minutes ago.');
  assert.ok(notes.includes(traced));
  assert.equal(all(cell(byWallet(tree).get(A), 'Balance (XRS)'), cls('wallets-recheck')).length, 0, 'still inside the hour: shown as read');
  // Past the hour: every balance read is Re-checking, the count says so, and the note on contract activity gives way to it.
  clock = T0 + 61 * 60_000;
  answers.push({notModified: true, etag: '"e1"', observedAtMs: T0, stale: true, refreshing: true});
  timers.run(); tree = await ui.settled();
  notes = all(tree, cls('wallets-note')).map(words);
  assert.equal(notes[0], 'This list was last updated 61 minutes ago.');
  assert.ok(notes.includes('Balances being checked again: 29')); assert.equal(notes.includes(traced), false);
  const rows = rowsOf(tree);
  assert.equal(rows.length, PAGE_SIZE);
  for (const row of rows) {
    const balance = cell(row, 'Balance (XRS)');
    assert.equal(all(balance, cls('wallets-recheck')).length, 1, words(row));
    assert.equal(all(balance, cls('wallets-amount')).length, 1, 'the balance as read stays in view');
  }
  // A failed ask draws the page again too: the age goes on.
  clock = T0 + 3 * HOUR_MS;
  answers.push(Object.assign(new Error('down'), {code: 'HTTP_ERROR', retryable: true}));
  timers.run(); tree = await ui.settled();
  assert.equal(all(tree, cls('wallets-note')).map(words)[0], 'This list was last updated 3 hours ago.');
  ui.unmount();
  // The watchlist says the same, and its balances from that list are Re-checking too.
  const storage = memory();
  createWatchlist({storage, now: () => T0}).add(A);
  answers.push({snapshot: list(listRows(), {extra}), etag: '"e1"', observedAtMs: T0, stale: true, refreshing: false});
  const watching = page({view: 'watchlist', storage, api, now: () => T0 + 2 * HOUR_MS, tools: {timers: fakeTimers(), document: fakeDocument()}});
  tree = await watching.settled();
  assert.deepEqual(all(tree, cls('wallets-note')).map(words), ['This list was last updated 2 hours ago.']);
  assert.equal(all(cell(byWallet(tree).get(A), 'Balance (XRS)'), cls('wallets-recheck')).length, 1);
  watching.unmount();
});

// The page's ticker and window, by hand: tick() runs what an interval would; fire(type) what the window would.
function fakeTicker() {
  const running = new Map(); let id = 0;
  return {set: (run, ms) => { running.set(++id, {run, ms}); return id; }, clear: timer => { running.delete(timer); },
    delays: () => [...running.values()].map(item => item.ms), tick() { for (const item of running.values()) item.run(); }};
}
function fakeWindow() {
  const listeners = new Map();
  return {addEventListener: (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn), fire: type => { for (const fn of listeners.get(type) ?? []) fn({type}); },
    listening: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0), types: () => [...listeners].filter(([, set]) => set.size).map(([type]) => type).sort()};
}

test('matchState: matching is behind once the newest block checked was made more than MATCH_LAG_MS ago on the reader\'s clock: the list\'s age plus how old that block was when the list was written', () => {
  assert.equal(MATCH_LAG_MS, DEFAULT_LIMITS.matchLagMs, 'the page and the server judge the same limit');
  assert.ok(MATCH_LAG_MS >= 180_000 && MATCH_LAG_MS <= 240_000);
  const meta = {matchClock: true, checkedThroughMs: T0 - 60_000, updatedAtMs: T0, throughSlot: 399990};
  assert.equal(matchState({...meta, matchClock: false}, T0, T0 + HOUR_MS), null, 'an answer from before the field says nothing');
  assert.equal(matchState(null, T0, T0), null);
  assert.equal(matchState(meta, undefined, T0), null);
  // The block was made a minute before the list was written: behind once the list's age and that minute pass the limit.
  assert.deepEqual(matchState(meta, T0, T0 + MATCH_LAG_MS - 60_000), {behind: false, aged: false, throughSlot: 399990});
  assert.deepEqual(matchState(meta, T0, T0 + MATCH_LAG_MS - 59_999), {behind: true, aged: false, throughSlot: 399990});
  // Every balance in the list counts as re-checking only once the list itself is older than the limit too.
  assert.deepEqual(matchState(meta, T0, T0 + MATCH_LAG_MS), {behind: true, aged: false, throughSlot: 399990});
  assert.deepEqual(matchState(meta, T0, T0 + MATCH_LAG_MS + 1), {behind: true, aged: true, throughSlot: 399990});
  // Not known since the baseline began: behind at once; a list written just now is not aged.
  assert.deepEqual(matchState({...meta, checkedThroughMs: null}, T0, T0), {behind: true, aged: false, throughSlot: 399990});
  assert.deepEqual(matchState({...meta, checkedThroughMs: null, throughSlot: null}, T0, T0 + MATCH_LAG_MS + 1), {behind: true, aged: true, throughSlot: null});
  // A reader's clock behind the server's counts the list as just written.
  assert.deepEqual(matchState(meta, T0, T0 - 600_000), {behind: false, aged: false, throughSlot: 399990});
});

test('once matching has fallen behind both lists say from which block transactions have not been checked, and every balance read up to that block is Re-checking; with an old list every balance is', async () => {
  setNumberLocale('en-US');
  const timers = fakeTimers(), ticker = fakeTicker(), answers = [];
  let clock = T0;
  const behind = 'Transactions after block 399,990 have not been checked yet.';
  assert.ok(patternOf(behind), 'a pattern the translator knows');
  const traced = 'Some balances read before block 399,950 may since have changed through contract activity.';
  // The newest block checked was made three minutes before the list was written.
  const extra = {tracking: {through_slot: 399990, checked_through_ms: T0 - 180_000, gap_slot: 0, unattributed_slot: 399950}};
  const rows = listRows().map(row => row[0] === made(12) ? [...row.slice(0, 5), LIST_FLAGS.exposed] : row);
  const api = {accountsSnapshot: async () => answers.shift()};
  answers.push({snapshot: list(rows, {extra}), etag: '"e1"', observedAtMs: T0, stale: false, refreshing: false});
  const ui = page({api, now: () => clock, tools: {timers, ticker, document: fakeDocument()}});
  let tree = await ui.settled();
  let notes = all(tree, cls('wallets-note')).map(words);
  assert.equal(notes.includes(behind), false, 'three minutes behind: within the tolerance');
  assert.ok(notes.includes(traced)); assert.ok(notes.includes('Balances being checked again: 1'));
  const marked = address => all(cell(byWallet(tree).get(address), 'Balance (XRS)'), cls('wallets-recheck')).length;
  assert.equal(marked(made(1)), 0);
  // Past the limit, no answer needed (a tick of the ticker): the line comes first. A balance read at or before that block
  // (made(1), at block 399,950) may have changed in a transaction not checked yet: Re-checking. One read after it (A, at
  // block 400,000) holds every change up to its own block, and is still shown as read.
  clock = T0 + MATCH_LAG_MS - 180_000 + 1_000; ticker.tick(); tree = await ui.settled();
  notes = all(tree, cls('wallets-note')).map(words);
  assert.equal(notes[0], behind);
  assert.ok(notes.includes(traced)); assert.ok(notes.includes('Balances being checked again: 2'));
  assert.equal(marked(made(1)), 1); assert.equal(marked(A), 0); assert.equal(marked(made(34)), 0);
  // Once the list is older than the limit as well, every balance read is Re-checking, and the note on contract activity
  // gives way to that.
  clock = T0 + MATCH_LAG_MS + 1_000; ticker.tick(); tree = await ui.settled();
  notes = all(tree, cls('wallets-note')).map(words);
  assert.equal(notes[0], behind);
  assert.ok(notes.includes('Balances being checked again: 29')); assert.equal(notes.includes(traced), false);
  for (const row of rowsOf(tree)) assert.equal(all(cell(row, 'Balance (XRS)'), cls('wallets-recheck')).length, 1, words(row));
  clock = T0 + LIST_AGE_NOTE_MS + 1_000; ticker.tick(); tree = await ui.settled();
  assert.deepEqual(all(tree, cls('wallets-note')).map(words).slice(0, 2), ['This list was last updated 5 minutes ago.', behind]);
  ui.unmount();
  // The watchlist says the same, and marks the same.
  const storage = memory();
  createWatchlist({storage, now: () => T0}).add(A); createWatchlist({storage, now: () => T0}).add(made(1));
  answers.push({snapshot: list(rows, {extra}), etag: '"e1"', observedAtMs: T0, stale: false, refreshing: false});
  const watching = page({view: 'watchlist', storage, api, now: () => T0 + MATCH_LAG_MS - 179_000, tools: {timers: fakeTimers(), ticker: fakeTicker(), document: fakeDocument()}});
  tree = await watching.settled();
  assert.deepEqual(all(tree, cls('wallets-note')).map(words), [behind]);
  assert.equal(marked(A), 0); assert.equal(marked(made(1)), 1);
  watching.unmount();
  // Matching that keeps up says nothing; nor does an answer from a server that does not say when its newest block checked was made.
  for (const tracking of [{through_slot: 399990, checked_through_ms: T0 - 60_000, gap_slot: 0}, {through_slot: 399990, gap_slot: 0}]) {
    answers.push({snapshot: list(listRows(), {extra: {tracking}}), etag: '"e2"', observedAtMs: T0, stale: false, refreshing: false});
    const quiet = page({api, now: () => T0 + MATCH_LAG_MS - 61_000, tools: {timers: fakeTimers(), ticker: fakeTicker(), document: fakeDocument()}});
    tree = await quiet.settled();
    assert.equal(all(tree, cls('wallets-note')).map(words).some(line => line.startsWith('Transactions after block')), false, JSON.stringify(tracking));
    quiet.unmount();
  }
});

test('the first view after a quiet spell on a Mainnet-like chain: a list written before the spell says at once that transactions after its newest block checked have not been checked, and marks the balances read up to it', async () => {
  setNumberLocale('en-US');
  // A list as the server writes it on Mainnet: its newest block checked is the archive's tip, about a minute behind the
  // node (12 to 26 blocks behind in round 5's live reads, and up to 110 s just before a late publication); the rows
  // were read at the node's slot, or earlier.
  // Nobody visits for `spell` minutes; then one visitor opens the page, and its first answer is that list, being refreshed.
  for (const [spell, tipAge] of [[1, 110_000], [2, 58_000], [2, 110_000], [3, 58_000], [4, 58_000], [5, 110_000]]) {
    const written = T0 - spell * 60_000, extra = {updated_at_ms: written, tracking: {through_slot: 399990, checked_through_ms: written - tipAge, gap_slot: 0}};
    const ui = page({api: {accountsSnapshot: async () => ({snapshot: list(listRows(), {extra}), etag: '"e1"', observedAtMs: written, stale: spell >= 5, refreshing: true})},
      now: () => T0, tools: {timers: fakeTimers(), ticker: fakeTicker(), document: fakeDocument()}});
    const tree = await ui.settled(), notes = all(tree, cls('wallets-note')).map(words);
    const said = notes.includes('Transactions after block 399,990 have not been checked yet.');
    const lag = T0 - (written - tipAge), label = `spell ${spell} min, tip ${tipAge / 1000} s behind: ${lag / 1000} s`;
    // Said at once whenever the newest block checked is older than the limit, never only after a newer list fails to come.
    assert.equal(said, lag > MATCH_LAG_MS, label);
    const recheck = address => all(cell(byWallet(tree).get(address), 'Balance (XRS)'), cls('wallets-recheck')).length;
    if (said) { assert.equal(notes[0], 'Transactions after block 399,990 have not been checked yet.', label); assert.equal(recheck(made(1)), 1, label); }
    // Otherwise the list is no older than a list on a site visited all the time: its newest block checked at most
    // MATCH_LAG_MS old, as the dry runs of normal running show (up to about three minutes).
    else assert.ok(lag <= MATCH_LAG_MS, label);
    ui.unmount();
  }
});

test('the watchlist says a watched balance may have changed through contract activity while one of its rows is exposed, and only then', async () => {
  setNumberLocale('en-US');
  const traced = 'Some balances read before block 399,950 may since have changed through contract activity.';
  const extra = {tracking: {through_slot: 399990, checked_through_ms: T0, gap_slot: 0, unattributed_slot: 399950}};
  const exposedRows = listRows().map(row => row[0] === made(12) ? [...row.slice(0, 5), LIST_FLAGS.exposed] : row);
  const notesFor = async (watched, rows, now = T0) => {
    const storage = memory(), store = createWatchlist({storage, now: () => T0});
    for (const address of watched) store.add(address);
    const ui = page({view: 'watchlist', storage, api: {accountsSnapshot: async () => ({snapshot: list(rows, {extra}), etag: '"e1"', observedAtMs: T0})}, now: () => now,
      tools: {timers: fakeTimers(), ticker: fakeTicker(), document: fakeDocument()}});
    const tree = await ui.settled();
    ui.unmount();
    return all(tree, cls('wallets-note')).map(words);
  };
  assert.deepEqual(await notesFor([A, made(12)], exposedRows), [traced]);
  assert.deepEqual(await notesFor([A, made(13)], exposedRows), [], 'no watched row is exposed');
  assert.deepEqual(await notesFor([made(12)], listRows()), [], 'the server flags no watched row');
  // A row the server already marks Re-checking says so itself; past the hour every balance is Re-checking instead.
  assert.deepEqual(await notesFor([made(12)], listRows().map(row => row[0] === made(12) ? [...row.slice(0, 5), LIST_FLAGS.rechecking] : row)), []);
  assert.deepEqual(await notesFor([made(12)], exposedRows, T0 + 2 * HOUR_MS), ['This list was last updated 2 hours ago.',
    'Transactions after block 399,990 have not been checked yet.']);
});

test('a page drawn again on a ticker and when it wakes: its age is judged at the time now, and a read that fell due while the machine slept is made at once', async () => {
  setNumberLocale('en-US');
  const timers = fakeTimers(), ticker = fakeTicker(), doc = fakeDocument(), win = fakeWindow();
  let clock = T0, asked = 0;
  const extra = {tracking: {through_slot: 399990, checked_through_ms: T0, gap_slot: 0}};
  const api = {accountsSnapshot: async () => { asked++; return {notModified: asked > 1, snapshot: list(listRows(), {extra}), etag: '"e1"', observedAtMs: T0}; }};
  const ui = page({api, now: () => clock, tools: {timers, ticker, document: doc, events: win}});
  let tree = await ui.settled();
  assert.equal(asked, 1);
  assert.deepEqual(ticker.delays(), [TICK_MS]); assert.ok(TICK_MS >= 15_000 && TICK_MS <= 30_000);
  assert.deepEqual(timers.delays(), [60_000]);
  assert.deepEqual(win.types(), ['focus', 'online', 'pageshow']); assert.equal(doc.listening(), 1);
  // A tick on time draws the page again and asks nothing: the next read is not due.
  clock = T0 + TICK_MS; ticker.tick(); tree = await ui.settled();
  assert.equal(asked, 1);
  assert.equal(all(tree, cls('wallets-note')).map(words).some(line => line.startsWith('This list was last updated')), false);
  // Coming back into view, shown again from the back-forward cache, focused or online before the read is due: drawn
  // again, nothing asked.
  for (const type of ['pageshow', 'focus', 'online']) { win.fire(type); await ui.settled(); }
  doc.fire(); await ui.settled();
  assert.equal(asked, 1);
  // The machine sleeps half an hour: the clock moves on, no timer fires. The first tick after waking is far later than
  // TICK_MS, a missed interval: the page is drawn with its age and every balance Re-checking, and asks at once.
  clock = T0 + 30 * 60_000;
  tree = ui.draw();
  assert.equal(all(tree, cls('wallets-note')).map(words)[0], 'This list was last updated 30 minutes ago.', 'judged at the time now when drawn');
  ticker.tick(); tree = await ui.settled();
  assert.equal(asked, 2, 'a read that fell due by the wall clock is made at once');
  const notes = all(tree, cls('wallets-note')).map(words);
  assert.deepEqual(notes.slice(0, 2), ['This list was last updated 30 minutes ago.', 'Transactions after block 399,990 have not been checked yet.']);
  for (const row of rowsOf(tree)) if (all(cell(row, 'Balance (XRS)'), cls('wallets-amount')).length)
    assert.equal(all(cell(row, 'Balance (XRS)'), cls('wallets-recheck')).length, 1, words(row));
  assert.deepEqual(timers.delays(), [60_000], 'one timer, set again from the answer');
  // Waking by an event does the same, without a tick: focus after the next wait has run out on the wall clock.
  clock += 61_000; win.fire('focus'); await ui.settled();
  assert.equal(asked, 3);
  // A page out of view is drawn again when it comes back, and asks then.
  doc.visibilityState = 'hidden'; clock += 61_000; ticker.tick(); win.fire('focus'); await ui.settled();
  assert.equal(asked, 3, 'out of view: nothing asked');
  doc.visibilityState = 'visible'; doc.fire(); await ui.settled();
  assert.equal(asked, 4);
  ui.unmount();
  assert.equal(win.listening(), 0); assert.equal(doc.listening(), 0); assert.deepEqual(ticker.delays(), [], 'the ticker stops with the page');
  // Testnet has no shared list: no ticker and no listeners.
  const quiet = fakeTicker(), quietWindow = fakeWindow();
  const testnet = page({network: 'testnet', tools: {timers: fakeTimers(), ticker: quiet, document: fakeDocument(), events: quietWindow}});
  await testnet.settled();
  assert.deepEqual(quiet.delays(), []); assert.equal(quietWindow.listening(), 0);
  testnet.unmount();
});

test('while the server writes a newer list the page asks again after 10 s, and every 20 s while the answer is unchanged', async () => {
  const timers = fakeTimers(), asked = [];
  const answers = [{snapshot: list(listRows()), etag: '"e1"', observedAtMs: T0, refreshing: true},
    {notModified: true, etag: '"e1"', observedAtMs: T0, refreshing: true}, {notModified: true, etag: '"e1"', observedAtMs: T0, refreshing: true},
    {snapshot: list(listRows({bump: 7})), etag: '"e2"', observedAtMs: T0, refreshing: true}, {snapshot: list(listRows({bump: 9})), etag: '"e3"', observedAtMs: T0, refreshing: false}];
  const ui = page({api: {accountsSnapshot: async ({etag}) => { asked.push(etag); return answers.shift(); }}, tools: {timers, document: fakeDocument()}});
  await ui.settled();
  const delays = [timers.delays()];
  for (let index = 0; index < 4; index++) { timers.run(); await ui.settled(); delays.push(timers.delays()); }
  assert.equal(POLL_LIMITS.min, 10_000);
  assert.deepEqual(delays, [[10_000], [20_000], [20_000], [10_000], [60_000]]);
  assert.deepEqual(asked, [null, '"e1"', '"e1"', '"e1"', '"e2"']);
  // Never slower than the list's own pace: while the archive is listed (every 10 s) an unchanged answer is asked again in 10 s.
  const listing = fakeTimers(), quick = [{snapshot: list(listRows(), {poll: 10_000}), etag: '"l1"', observedAtMs: T0, refreshing: true},
    {notModified: true, etag: '"l1"', observedAtMs: T0, refreshing: true}];
  const busy = page({api: {accountsSnapshot: async () => quick.shift()}, tools: {timers: listing, document: fakeDocument()}});
  await busy.settled(); listing.run(); await busy.settled();
  assert.deepEqual(listing.delays(), [10_000]);
  ui.unmount(); busy.unmount();
});

test('after a quiet spell whose first refreshes fail, the page keeps asking every 10 to 20 s past the client\'s minute of grace, and shows the newer list at its next ask', async () => {
  setNumberLocale('en-US');
  const timers = fakeTimers(), asked = [];
  let clock = T0 + 10 * 60_000;
  const written = T0, extra = {tracking: {through_slot: 399990, checked_through_ms: T0 - 60_000, gap_slot: 0}};
  // The answers the client gives: the list from before the spell, excused for its first minute (`refreshing`), then a
  // delay of the site, while the server keeps saying it asked for a newer list (`refreshAsked`); then the newer list.
  const old = {etag: '"q1"', observedAtMs: written, stale: true};
  const answers = [{...old, snapshot: list(listRows(), {extra}), refreshing: true, refreshAsked: true},
    {...old, notModified: true, refreshing: true, refreshAsked: true},
    {...old, notModified: true, refreshing: false, refreshAsked: true},
    {...old, notModified: true, refreshing: false, refreshAsked: true},
    {snapshot: list(listRows({bump: 5}), {extra: {tracking: {through_slot: 399990, checked_through_ms: T0 + 10 * 60_000, gap_slot: 0}, updated_at_ms: T0 + 11 * 60_000}}),
      etag: '"q2"', observedAtMs: T0 + 11 * 60_000, stale: false, refreshing: false, refreshAsked: false}];
  const opened = clock, times = [];
  const ui = page({api: {accountsSnapshot: async ({etag}) => { asked.push(etag); times.push(clock - opened); return answers.shift(); }}, now: () => clock,
    tools: {timers, document: fakeDocument()}});
  let tree = await ui.settled();
  assert.ok(all(tree, cls('wallets-note')).map(words).includes('This list was last updated 10 minutes ago.'));
  // Each ask comes after the delay the last answer set, on the page's clock.
  for (let index = 0; index < 4; index++) { clock += timers.delays()[0]; timers.run(); tree = await ui.settled(); }
  assert.deepEqual(times, [0, 10_000, 30_000, 50_000, 70_000], 'asked every 10 to 20 s, the grace or not');
  assert.deepEqual(asked, [null, '"q1"', '"q1"', '"q1"', '"q1"']);
  // The newer list is shown, without the age line, and the page goes back to the list's own pace.
  assert.equal(all(tree, cls('wallets-note')).map(words).some(line => line.startsWith('This list was last updated')), false);
  assert.deepEqual(timers.delays(), [60_000]);
  ui.unmount();
});

test('each balance read at a known block says that block in its title, a text the translator knows, and only the figures are kept from translation', async () => {
  setNumberLocale('en-US');
  const ui = page({api: {accountsSnapshot: async () => ({snapshot: list(listRows()), etag: '"e1"', observedAtMs: T0})}, tools: {timers: fakeTimers(), document: fakeDocument()}});
  const tree = await ui.settled();
  const amount = all(cell(byWallet(tree).get(V), 'Balance (XRS)'), cls('wallets-amount'))[0];
  assert.equal(amount.props.title, '164,524,476.557855331 XRS · read at block 400,000');
  assert.equal(amount.props.translate, undefined, 'the title is translated');
  assert.deepEqual(amount.children.map(child => child.props.translate), ['no', 'no']);
  assert.equal(words(amount), '164,524,476.557855331');
  const pattern = patternOf(amount.props.title);
  assert.equal(pattern?.replace, '$1 XRS · read at block $2');
  // A balance Re-checking keeps the same title on its figure, and says the block again on its mark.
  const recheck = all(cell(byWallet(tree).get(C), 'Balance (XRS)'), node => typeof node.props?.title === 'string');
  assert.deepEqual(recheck.map(node => node.props.title), ['643,391.743054672 XRS · read at block 399,900', 'Read at block 399,900']);
  // About these figures says what the marks mean.
  const about = all(all(tree, cls('wallets-about'))[0], node => node.type === 'p').map(words);
  const explained = 'Each balance is read from the node one wallet at a time, at the block shown with it. A wallet that a transaction names is marked Re-checking until it is read again. Some changes reach a wallet without a transaction that names it, such as block rewards, refunds and payouts from contracts: they show when the wallet is next read, and every balance read more than an hour ago is marked Re-checking.';
  assert.equal(about[0], explained); assert.ok(WALLETS_TEXT.includes(explained)); assert.ok(SOURCE.strings.includes(explained));
  ui.unmount();
  // On Testnet the node's map gives no block: the figure alone, as before.
  const testnet = page({network: 'testnet', tools: {timers: fakeTimers(), document: fakeDocument()}});
  const plain = all(cell(byWallet(await testnet.settled()).get(V), 'Balance (XRS)'), cls('wallets-amount'))[0];
  assert.deepEqual([plain.props.title, plain.props.translate], ['164,524,476.557855331 XRS', 'no']);
  testnet.unmount();
});

test('watching two tokens with matching symbols keeps each picture bound to its own link', async () => {
  const storage = memory(), tokens = followed(storage);
  const ids = ['twax-0mjttf5aik','twax-15xqcbru2s'];
  for (const id of ids) tokens.add({token_id:'lp_'+id, symbol:'TWAX', name:'Together', decimals:9, current_supply:'1000', holder_count:3});
  const ui = page({view:'watchlist', storage});
  const shows = all(await ui.settled(), cls('token-follow-link'));
  assert.equal(shows.length, 2);
  for (const id of ids) {
    const link = shows.find(el=>el.props.to==='/token/lp_'+id);
    assert.deepEqual(all(link,n=>n.type==='img').map(n=>n.props.src), ['/.netlify/functions/coin-icon?coin='+id]);
  }
  ui.unmount();
});

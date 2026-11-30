// Synthetic public data only. Covers what the maintained transaction, wallet and block
// views add for a first-time reader: plain values, the plain-language summary, name tags,
// the direction filter and the CSV download, on pages that stay calm: one sentence-case
// heading per section, few help marks, no disclaimers. Every view must also read the
// same when no experience kit is available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHistoryViews, csvCell, activityCsv, collectActivity, saveTextFile, CSV_COLUMNS, EXPORT_ROW_CAP} from '../src/history-views.mjs';
import {activityFromArchive, activityFromLive, createActivityFeed} from '../src/activity.mjs';
import {createBlockTimes} from '../src/chain-time.mjs';
import {fallbackKit} from '../src/experience.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (turns = 12) => { for (let i = 0; i < turns; i++) await tick(); };
const WALLET = 'A'.repeat(44), OTHER = 'B'.repeat(44), VALIDATOR = 'V'.repeat(44), SYSTEM = '1'.repeat(32);
const signature = n => String(n).padStart(4, '0') + 'S'.repeat(84);
const coverage = {chain_id: 'xeris-mainnet-v4', indexed_from: 1, tip: {slot: 1000, hash: 'b'.repeat(64)}, counts: {blocks: 1000, transactions: 130}, gaps: []};
const AT = Date.UTC(2026, 10, 29, 12, 0, 0);
const archived = (n, slot, {from = WALLET, to = OTHER, amount = '1000000000', type = 'native_transfer', status = 'confirmed', decoded = null, ...extra} = {}) => ({
  signature: signature(n), slot, signer: from, status, wire_base64: 'AA==', block_time_ms: AT + slot * 1000,
  instructions: [{index: 0, program_id: SYSTEM, decoded: decoded || {type, from, to, amount_raw: amount}}], ...extra});
const liveRow = (n, slot, extra = {}) => ({signature: signature(n), block_slot: slot, from: WALLET, to: OTHER, amount: 2_000_000_000, status: 'confirmed', tx_type: 'native_transfer', timestamp: AT + slot * 1000, ...extra});
function archiveClient(records, {tip = 1000, pageSize = 100, onPage = () => {}, failAfter = Infinity} = {}) {
  let pages = 0;
  return {network: 'mainnet', readiness: async () => ({ready: true, coverage}),
    page: async (kind, cursor, address) => {
      onPage(kind, cursor, address);
      if (++pages > failAfter) throw new Error('archive offline');
      const start = cursor ? Number(cursor) : 0, data = records.slice(start, start + pageSize);
      return {data, cursor: start + pageSize < records.length ? String(start + pageSize) : null, coverage, snapshot_tip: {slot: tip, hash: 'b'.repeat(64)}};
    },
    record: async (kind, id) => { const found = records.find(tx => tx.signature === id); if (!found) throw Object.assign(new Error('none'), {code: 'NOT_INDEXED'}); return {coverage, data: found}; }};
}
const liveApi = (rows, calls = []) => ({
  accountTransactions: async (address, page, size) => { calls.push(['account', address, page, size]); return {data: rows.slice((page - 1) * size, page * size), pagination: {total: rows.length, page, page_size: size, total_pages: Math.max(1, Math.ceil(rows.length / size))}}; },
  transactions: async (page, size) => { calls.push(['all', page, size]); return {data: rows.slice((page - 1) * size, page * size), pagination: {total: rows.length, page, page_size: size, total_pages: Math.max(1, Math.ceil(rows.length / size))}}; },
  block: async () => null});
const liveOnly = {network: 'mainnet', readiness: async () => ({ready: false, reason: 'UNAVAILABLE'}), page: async () => assert.fail('no archive rows'), record: async () => { throw new Error('down'); }};
const quietTimes = () => createBlockTimes({minIntervalMs: 0, sleep: async () => {}, readers: []});

// Minimal recursive renderer: expands function components with per-instance hook state.
// A component may return an element, text, nothing or a list, as it may in the browser.
function mount(build) {
  const stores = new Map(), cleanups = new Map(), FRAGMENT = 'fragment';
  let current = null;
  const flat = value => Array.isArray(value) ? value.flatMap(flat) : value === false || value === true || value == null ? [] : [value];
  function expand(node, path) {
    if (Array.isArray(node)) return flat(node.map((child, i) => expand(child, path + '/' + i)));
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const id = path + '<' + (node.props.key ?? node.type.name) + '>', store = stores.get(id) || {state: [], memo: [], effects: []};
      stores.set(id, store); let s = 0, m = 0, e = 0;
      current = {
        useState(initial) { const n = s++; if (!(n in store.state)) store.state[n] = typeof initial === 'function' ? initial() : initial; return [store.state[n], v => { store.state[n] = typeof v === 'function' ? v(store.state[n]) : v; }]; },
        useMemo(fn, deps) { const n = m++, old = store.memo[n]; if (!old || deps.some((v, i) => v !== old.deps[i])) store.memo[n] = {deps, value: fn()}; return store.memo[n].value; },
        useRef(initial) { const n = m++; return (store.memo[n] ||= {current: initial}); },
        useEffect(fn, deps) { const n = e++, old = store.effects[n]; if (!old || deps.some((v, i) => v !== old.deps[i])) { old?.cleanup?.(); store.effects[n] = {deps, cleanup: fn()}; cleanups.set(id + n, () => store.effects[n]?.cleanup?.()); } },
      };
      return expand(node.type({...node.props, children: node.children.length === 1 ? node.children[0] : node.children}), id);
    }
    const children = flat(node.children.map((child, i) => expand(child, path + '/' + i)));
    return node.type === FRAGMENT ? children : {...node, children};
  }
  const React = {Fragment: FRAGMENT, createElement: (type, props, ...children) => ({type, props: props || {}, children: flat(children)}),
    useState: v => current.useState(v), useMemo: (f, d) => current.useMemo(f, d), useRef: v => current.useRef(v), useEffect: (f, d) => current.useEffect(f, d)};
  const root = build(React), render = () => ({type: 'root', props: {}, children: flat([expand(root(), 'root')])});
  return {React, render, dispose: () => { for (const stop of cleanups.values()) stop(); },
    async ready(turns = 6) { for (let i = 0; i < turns; i++) { render(); await settle(); } return render(); }};
}
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : node && typeof node === 'object' ? (node.children || []).map(text).join(' ') : '';
const find = (node, predicate) => node && typeof node === 'object' ? [...(predicate(node) ? [node] : []), ...(node.children || []).flatMap(child => find(child, predicate))] : [];
const withClass = name => node => String(node.props?.className || '').split(' ').includes(name);
const button = (tree, label) => find(tree, node => node.type === 'button' && text(node).replace(/\s+/g, ' ').trim().startsWith(label))[0];
const links = (tree, prefix) => find(tree, node => node.type === 'Link' && String(node.props.to).startsWith(prefix));
const bodyRows = tree => find(tree, node => node.type === 'tr').filter(row => row.children.some(cell => cell.type === 'td'));
const clean = node => text(node).replace(/\s+/g, ' ').trim();
const helpMarks = tree => find(tree, withClass('glossary-button')).map(node => node.props['data-term']);
const headings = (tree, level) => find(tree, node => node.type === level).map(clean);
// Small all-caps lines above headings, estimate marks and caveat wording: none of it belongs on a page.
const assertCalm = tree => {
  assert.equal(find(tree, node => /(?:^| )(?:history-panel-kicker|history-eyebrow|history-tabs|fiat-note)(?: |$)/.test(String(node.props?.className || ''))).length, 0, 'no kicker, eyebrow, link-button row or value note');
  assert.doesNotMatch(text(tree), /≈|estimate|not the price|not financial|does not promise|read as a guide|Nothing has been hidden/i);
  assert.doesNotMatch(text(tree), /WHAT HAPPENED|TRANSACTION SUMMARY|BLOCK SUMMARY|WHAT CHANGED|WHAT IT ASKED FOR|CONTENTS|ACTIVITY|VERIFIED ARCHIVE|COMPLETE HISTORY|RECENT ACTIVITY/);
};

// A stand-in for the experience kit: 1 XRS is worth $2 while a price is available.
function kitFor(React, {price = true, tags = {}} = {}) {
  const h = React.createElement;
  const money = {
    value: raw => price && typeof raw === 'string' && /^\d+$/.test(raw) ? {text: '$' + (Number(raw) / 1e9 * 2).toFixed(2), code: 'USD', title: 'Estimated from the pool price.'} : null,
    snapshot: () => ({available: price, currency: 'USD'}), currency: () => 'USD', subscribe: () => () => {}};
  // The stand-in would show any prefix it is handed, so a view that asks for "≈" is caught.
  const Fiat = ({raw, className = '', prefix = '', fallback = null}) => {
    const value = money.value(raw);
    return value ? h('span', {className: ('fiat ' + className).trim(), 'data-currency': value.code}, prefix + value.text) : fallback;
  };
  const part = (type, value, more = {}) => ({type, value, ...more});
  return {...fallbackKit(), money, useMoney: () => money, Fiat,
    Hint: ({id}) => h('button', {type: 'button', className: 'glossary-button', 'data-term': id}, '?'),
    NameTag: ({address}) => tags[address] ? h('span', {className: 'name-tag'}, tags[address]) : null,
    shortAddress: value => value.slice(0, 4) + '…' + value.slice(-4),
    outcomeSentence: status => status === 'confirmed' ? 'This transaction went through.' : 'Its outcome is not available yet.',
    describeActivity: row => ({verb: 'sent', headline: '', parts: [part('address', row.from), part('text', ' sent '),
      part('amount', row.native ? row.amount : '5 units', {raw: row.amountRaw, native: row.native}),
      ...(row.token ? [part('text', ' of token '), part('token', row.token)] : []), part('text', ' to '),
      part(row.toKind === 'contract' ? 'contract' : 'address', row.to)]})};
}
const walletView = (client, api, options = {}) => mount(React => {
  const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, search: ''}), client,
    {api, blockTimes: quietTimes(), kit: options.kit === null ? null : kitFor(React, options)});
  return () => React.createElement(View.AccountActivity, {address: WALLET});
});
const recordView = (client, kind, id, options = {}) => mount(React => {
  const View = createHistoryViews(React, 'Link', () => ({pathname: `/history/${kind}/${id}`, search: ''}), client,
    {api: liveApi([]), blockTimes: quietTimes(), kit: options.kit === null ? null : kitFor(React, options)});
  return () => React.createElement(View, {kind});
});

test('every CSV field is quoted, quotes are doubled and nothing can start a spreadsheet formula', () => {
  assert.equal(csvCell('plain'), '"plain"');
  assert.equal(csvCell('say "hi", twice'), '"say ""hi"", twice"');
  assert.equal(csvCell('line one\nline two'), '"line one\nline two"');
  assert.equal(csvCell(null), '""'); assert.equal(csvCell(undefined), '""'); assert.equal(csvCell(42), '"42"');
  for (const risky of ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx', '\rx', '=HYPERLINK("http://example.test","x")'])
    assert.ok(csvCell(risky).startsWith('"\'' + risky[0]), `${JSON.stringify(risky)} is neutralised`);
  assert.equal(csvCell('=1+1'), '"\'=1+1"'); assert.equal(csvCell('a=b'), '"a=b"'); assert.equal(csvCell('1-2'), '"1-2"');
});

test('the CSV holds every row with exact amounts, UTC times and a value only where one is honest', () => {
  const kit = kitFor({createElement: () => null});
  const rows = [
    activityFromArchive(archived(1, 900), WALLET),
    activityFromArchive(archived(2, 800, {from: OTHER, to: WALLET, amount: '19581200000000', status: 'partial'}), WALLET),
    activityFromArchive(archived(3, 700, {decoded: {type: 'token_transfer', from: WALLET, to: OTHER, amount_raw: '5000', token_id: 'token-1'}}), WALLET),
    activityFromArchive(archived(4, 600, {decoded: {type: 'contract_call', contract_id: '-pool', method: 'swap'}}), WALLET),
    {...activityFromLive(liveRow(5, 500, {timestamp: undefined}), WALLET), type: '=cmd|" /C calc"!A0'},
  ];
  const csv = activityCsv(rows, {money: kit.money});
  assert.ok(csv.endsWith('\r\n'));
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 6);
  assert.equal(lines[0], CSV_COLUMNS.map(name => `"${name}"`).join(','));
  assert.deepEqual([...CSV_COLUMNS], ['signature', 'block', 'time_utc', 'type', 'direction', 'from', 'to', 'amount', 'amount_unit', 'value', 'value_currency', 'outcome', 'token']);
  assert.doesNotMatch(lines[0], /estimat|current_price/, 'the value column is plainly named');
  const cells = line => [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map(match => match[1].replace(/""/g, '"'));
  assert.deepEqual(cells(lines[1]), [signature(1), '900', '2026-11-29T12:15:00.000Z', 'Native transfer', 'sent', WALLET, OTHER, '1', 'XRS', '$2.00', 'USD', 'Confirmed', '']);
  // A large amount stays exact and ungrouped; the received side is named; a partial outcome is not called confirmed.
  assert.deepEqual(cells(lines[2]).slice(4), ['received', OTHER, WALLET, '19581.2', 'XRS', '$39162.40', 'USD', 'Partial', '']);
  // Token units are never given an XRS unit or a value.
  assert.deepEqual(cells(lines[3]).slice(7), ['5000', 'raw units', '', '', 'Confirmed', 'token-1']);
  // A contract id that starts with "-" and a hostile type cannot run as formulas; no amount is invented.
  assert.deepEqual(cells(lines[4]).slice(6, 11), ["'-pool", '', '', '', '']);
  assert.match(lines[5], /,"'=cmd\|"" \/C calc""!A0",/);
  assert.equal(cells(lines[5])[2], '', 'an unknown block time is left empty, not guessed');
  // Without a price (Testnet, or no quote yet) no value is written, and never a zero.
  for (const money of [null, kitFor({createElement: () => null}, {price: false}).money, {value() { throw new Error('offline'); }}]) {
    const plain = activityCsv(rows, {money}).trimEnd().split('\r\n').slice(1).map(cells);
    assert.ok(plain.every(row => row[9] === '' && row[10] === ''));
    assert.deepEqual(plain[0].slice(7, 9), ['1', 'XRS']);
  }
  assert.equal(activityCsv(null), CSV_COLUMNS.map(name => `"${name}"`).join(',') + '\r\n');
});

test('collecting a history walks every archive page once and reports honestly what it holds', async () => {
  const records = Array.from({length: 230}, (_, i) => archived(i + 1, 900 - i, i % 10 === 0 ? {from: OTHER, to: WALLET} : {})), pages = [], progress = [];
  const feed = createActivityFeed({api: liveApi([]), history: archiveClient(records, {onPage: (...args) => pages.push(args)}), address: WALLET, pageSize: 25});
  const all = await collectActivity(feed, {pause: async () => {}, onProgress: count => progress.push(count)});
  assert.deepEqual([all.rows.length, all.mode, all.walked, all.capped, all.complete, all.cancelled], [230, 'archive', true, false, true, false]);
  assert.equal(new Set(all.rows.map(row => row.signature)).size, 230); assert.equal(pages.length, 3);
  assert.deepEqual(all.counts, {in: 23, out: 207, self: 0}); assert.equal(progress.at(-1), 230);
  // A second walk reuses what is loaded: nothing is fetched again.
  await collectActivity(feed, {pause: async () => {}}); assert.equal(pages.length, 3);
  // The cap stops the walk and says so; the list is then not called complete.
  const capped = await collectActivity(feed, {cap: 60, pause: async () => {}});
  assert.deepEqual([capped.rows.length, capped.capped, capped.walked, capped.complete], [60, true, false, false]);
  assert.equal(EXPORT_ROW_CAP, 5000);
});

test('a live-node walk is recent activity only, is paced, and a failed page is an error, never a short list', async () => {
  const rows = Array.from({length: 70}, (_, i) => liveRow(i + 1, 500 - i)), pauses = [];
  const live = await collectActivity(createActivityFeed({api: liveApi(rows), history: liveOnly, address: WALLET, pageSize: 25}), {pause: async ms => { pauses.push(ms); }});
  assert.deepEqual([live.rows.length, live.mode, live.walked, live.complete, live.capped], [70, 'live', true, false, false]);
  assert.ok(pauses.length >= 2 && pauses.every(ms => ms >= 100), 'live pages are requested with a pause between them');
  const short = await collectActivity(createActivityFeed({api: liveApi(rows), history: liveOnly, address: WALLET, pageSize: 25}), {liveCap: 50, pause: async () => {}});
  assert.deepEqual([short.rows.length, short.capped, short.complete], [50, true, false]);
  const records = Array.from({length: 230}, (_, i) => archived(i + 1, 900 - i));
  const broken = createActivityFeed({api: liveApi([]), history: archiveClient(records, {failAfter: 1}), address: WALLET, pageSize: 25});
  await assert.rejects(collectActivity(broken, {pause: async () => {}}), /archive offline/);
  const stopped = await collectActivity(createActivityFeed({api: liveApi([]), history: archiveClient(records), address: WALLET, pageSize: 25}), {active: () => false});
  assert.deepEqual([stopped.cancelled, stopped.complete, stopped.rows.length], [true, false, 0]);
});

test('a file is saved through a temporary object URL that is always released', () => {
  const made = [], revoked = [], events = [], timers = [];
  class FakeBlob { constructor(parts, options) { this.parts = parts; this.type = options.type; } }
  const anchor = {click() { events.push('click:' + this.download + ':' + this.href); }, remove() { events.push('removed'); }};
  const env = {Blob: FakeBlob, URL: {createObjectURL: blob => { made.push(blob); return 'blob:test/1'; }, revokeObjectURL: url => revoked.push(url)},
    document: {createElement: tag => { assert.equal(tag, 'a'); return anchor; }, body: {appendChild: node => events.push('added:' + (node === anchor))}},
    setTimeout: (run, ms) => { timers.push(ms); run(); }};
  assert.equal(saveTextFile({name: 'history.csv', text: 'a,b\r\n'}, env), true);
  assert.deepEqual(events, ['added:true', 'click:history.csv:blob:test/1', 'removed']);
  assert.deepEqual([made.length, made[0].parts[0], made[0].type], [1, 'a,b\r\n', 'text/csv;charset=utf-8']);
  assert.deepEqual(revoked, ['blob:test/1']); assert.equal(timers.length, 1);
  // A click that throws still releases the URL and reports the failure.
  anchor.click = () => { throw new Error('blocked'); };
  assert.equal(saveTextFile({name: 'history.csv', text: 'x'}, env), false); assert.equal(revoked.length, 2);
  // A page that cannot save files says so instead of throwing.
  assert.equal(saveTextFile({name: 'history.csv', text: 'x'}, {}), false); assert.equal(saveTextFile({name: 'history.csv', text: 'x'}, null), false);
});

test('the wallet table shows a value under XRS amounts, never under token amounts, with name tags beside known addresses', async () => {
  const records = [archived(1, 990, {to: VALIDATOR, amount: '200000000000'}),
    archived(2, 950, {decoded: {type: 'token_transfer', from: WALLET, to: OTHER, amount_raw: '5000', token_id: 'token-1'}}),
    archived(3, 900, {decoded: {type: 'contract_call', contract_id: 'pool-1', method: 'swap'}})];
  const ui = walletView(archiveClient(records), liveApi([]), {tags: {[VALIDATOR]: 'Validator', 'pool-1': 'Liquidity pool'}});
  try {
    const tree = await ui.ready(), rows = bodyRows(tree);
    assert.equal(rows.length, 3);
    const amount = row => find(row, withClass('activity-amount'))[0];
    assert.equal(clean(amount(rows[0])), '−200 XRS $400.00', 'a dollar value is plain, with no "≈" before it');
    assert.equal(find(amount(rows[0]), withClass('fiat'))[0].props['data-currency'], 'USD');
    assert.equal(text(amount(rows[1])), '5000 raw units'); assert.equal(find(amount(rows[1]), withClass('fiat')).length, 0);
    assert.equal(find(amount(rows[1]), withClass('activity-fiat')).length, 0, 'no value line is reserved for a token amount');
    assert.equal(find(amount(rows[2]), withClass('fiat')).length, 0);
    // The viewed wallet is named in words; the other side is a link with its tag.
    assert.match(text(rows[0]), /This wallet/);
    assert.deepEqual(links(rows[0], '/account/').map(node => node.props.to), ['/account/' + VALIDATOR]);
    assert.deepEqual(find(rows[0], withClass('name-tag')).map(text), ['Validator']);
    assert.equal(links(rows[1], '/token/').length, 0); assert.equal(find(rows[1], withClass('name-tag')).length, 0);
    assert.deepEqual(links(rows[2], '/contract/').map(node => node.props.to), ['/contract/pool-1']);
    assert.deepEqual(find(rows[2], withClass('name-tag')).map(text), ['Liquidity pool']);
    // Chain data is marked so a translated page never rewrites it.
    assert.ok(links(rows[0], '/account/').every(node => node.props.translate === 'no'));
    assert.equal(find(amount(rows[0]), withClass('activity-amount-xrs'))[0].props.translate, 'no');
    // The wallet's transactions carry no help marks at all: not on the summary, the filter or any column heading.
    assert.deepEqual(helpMarks(tree), []);
    assert.deepEqual(find(tree, node => node.type === 'th').map(clean), ['Transaction', 'Block', 'Time', 'Type', 'From', 'Direction', 'To', 'Amount', 'Outcome']);
    // The archive holds the wallet's whole history, so its count is a lifetime count and says which network it is for.
    assert.deepEqual(find(tree, node => node.type === 'dt').map(clean), ['Lifetime transactions', 'Received / sent', 'First activity', 'Latest activity']);
    assert.equal(clean(find(tree, withClass('activity-fact-note'))[0]), 'On Xeris Mainnet Beta');
    // One sentence-case heading, nothing stacked above it, and no note about values.
    assert.deepEqual(headings(tree, 'h2'), ['Transactions']);
    assertCalm(tree);
    // A status is words only: the element holds its label and nothing else.
    const outcome = find(rows[0], withClass('history-outcome'))[0];
    assert.deepEqual(outcome.children, ['Confirmed']); assert.equal(outcome.props.className, 'history-outcome is-positive');
    // The direction label is the usual explorer word, with its meaning as a tooltip.
    const way = find(rows[0], withClass('activity-direction'))[0];
    assert.deepEqual([way.children, way.props.title], [['Out'], 'Sent from this wallet']);
  } finally { ui.dispose(); }
});

test('with no price the table shows the amount alone, with no empty line kept under it; with no kit it reads the same', async () => {
  const records = [archived(1, 990, {amount: '200000000000'})];
  const unpriced = walletView(archiveClient(records), liveApi([]), {price: false});
  try {
    const tree = await unpriced.ready(), cell = find(bodyRows(tree)[0], withClass('activity-amount'))[0];
    assert.equal(text(cell).trim(), '−200 XRS'); assert.doesNotMatch(text(tree), /≈|\$/);
    const stack = find(cell, withClass('activity-amount-stack'))[0];
    assert.deepEqual(stack.children.map(node => node.props.className), ['activity-amount-xrs']);
    assert.equal(find(tree, withClass('activity-fiat')).length + find(tree, withClass('is-reserved')).length, 0);
  } finally { unpriced.dispose(); }
  const bare = walletView(archiveClient(records), liveApi([]), {kit: null});
  try {
    const tree = await bare.ready(), cell = find(bodyRows(tree)[0], withClass('activity-amount'))[0];
    assert.equal(text(cell).trim(), '−200 XRS'); assert.equal(find(cell, withClass('activity-fiat')).length, 0);
    assert.doesNotMatch(text(tree), /≈|\$/); assert.equal(find(tree, withClass('name-tag')).length, 0);
    assert.match(text(tree), /Showing 1–1 of 1 transaction\b/); assert.match(text(tree), /Received \/ sent\s+0 \/ 1/);
    assert.ok(button(tree, 'Download CSV')); assert.ok(button(tree, 'Received'));
  } finally { bare.dispose(); }
});

test('Testnet shows no value', async () => {
  const testnet = {network: 'testnet', readiness: async () => assert.fail('no archive on Testnet'), page: async () => assert.fail('no archive on Testnet')};
  const ui = walletView(testnet, liveApi([liveRow(1, 50), liveRow(2, 40)]), {price: false});
  try {
    const tree = await ui.ready();
    assert.equal(bodyRows(tree).length, 2); assert.doesNotMatch(text(tree), /≈|\$/);
    assert.equal(find(tree, withClass('activity-fiat')).length, 0);
    assert.equal(clean(find(tree, withClass('activity-source'))[0]), 'Recent transactions only.');
  } finally { ui.dispose(); }
});

test('Received and Sent read the whole history first, then filter and page it', async () => {
  const records = Array.from({length: 130}, (_, i) => archived(i + 1, 900 - i, i % 10 === 0 ? {from: OTHER, to: WALLET} : {})), pages = [];
  const ui = walletView(archiveClient(records, {onPage: (...args) => pages.push(args)}), liveApi([]));
  try {
    let tree = await ui.ready();
    assert.equal(bodyRows(tree).length, 25); assert.equal(pages.length, 1);
    const pressed = () => find(ui.render(), withClass('activity-filter')).map(node => [clean(node), node.props['aria-pressed']]);
    assert.deepEqual(pressed().map(choice => choice[1]), [true, false, false]);
    // Until the history is complete the filter shows no totals.
    assert.deepEqual(pressed().map(choice => choice[0]), ['All', 'Received', 'Sent']);
    // The filter is one labelled group of real buttons, with the download beside it and no help mark.
    const tools = find(tree, withClass('activity-actions'))[0], group = find(tools, withClass('activity-filters'))[0];
    assert.deepEqual([group.props.role, group.props['aria-label']], ['group', 'Show transactions']);
    assert.equal(clean(find(tools, withClass('activity-filter-label'))[0]), 'Show');
    assert.deepEqual(find(tools, node => node.type === 'button').map(node => [node.props.type, clean(node)]), [['button', 'All'], ['button', 'Received'], ['button', 'Sent'], ['button', 'Download CSV']]);
    assert.deepEqual(helpMarks(tools), []);
    button(tree, 'Received').props.onClick();
    tree = ui.render();
    assert.match(text(tree), /Reading the full history to filter it/); assert.equal(bodyRows(tree).length, 0);
    tree = await ui.ready();
    assert.equal(pages.length, 2, 'the remaining archive page was read for the filter');
    assert.equal(bodyRows(tree).length, 13); assert.match(text(tree), /Showing 1–13 of 13 received transactions/);
    assert.ok(bodyRows(tree).every(row => text(find(row, withClass('activity-direction'))[0]) === 'In'));
    assert.deepEqual(pressed(), [['All 130', false], ['Received 13', true], ['Sent 117', false]]);
    assert.equal(find(tree, withClass('activity-scope')).length, 0, 'a complete history needs no caveat');
    assert.equal(clean(find(tree, withClass('activity-source'))[0]), 'Full history through block 1,000.');
    // The summary now knows the totals and the first activity as well.
    assert.match(text(tree), /Received \/ sent\s+13 \/ 117/);
    button(tree, 'Sent').props.onClick();
    tree = await ui.ready();
    assert.equal(bodyRows(tree).length, 25); assert.match(text(tree), /Showing 1–25 of 117 sent transactions/); assert.match(text(tree), /Page 1 of 5/);
    find(tree, node => node.type === 'button' && text(node) === 'Last')[0].props.onClick();
    tree = await ui.ready();
    assert.equal(bodyRows(tree).length, 17); assert.match(text(tree), /Showing 101–117 of 117 sent transactions/);
    button(tree, 'All').props.onClick();
    tree = await ui.ready();
    assert.equal(bodyRows(tree).length, 25); assert.match(text(tree), /Showing 1–25 of 130 transactions/);
  } finally { ui.dispose(); }
});

test('a filter over a partial history says what it covers, and an empty or failed one never hides rows silently', async () => {
  const live = walletView(liveOnly, liveApi(Array.from({length: 20}, (_, i) => liveRow(i + 1, 100 - i))));
  try {
    button(await live.ready(), 'Received').props.onClick();
    const tree = await live.ready();
    assert.equal(clean(find(tree, withClass('activity-scope'))[0]), 'This filter covers recent transactions only.');
    assert.equal(clean(find(tree, withClass('activity-source'))[0]), 'Recent transactions only. Full history is updating. Load full history');
    // The empty result is said once, by its heading, with the way back beside it.
    const empty = find(tree, withClass('history-state'))[0];
    assert.equal(clean(empty), 'No received transactions Show all transactions');
    assert.equal(text(tree).match(/No received transactions/g).length, 1);
    assert.ok(button(tree, 'Show all transactions'));
  } finally { live.dispose(); }
  const records = Array.from({length: 230}, (_, i) => archived(i + 1, 900 - i));
  const broken = walletView(archiveClient(records, {failAfter: 1}), liveApi([]));
  try {
    button(await broken.ready(), 'Sent').props.onClick();
    let tree = await broken.ready();
    assert.equal(clean(find(tree, withClass('history-state'))[0]), 'The filter could not be applied This wallet’s full history could not be loaded. Try again Show all transactions');
    assert.equal(bodyRows(tree).length, 0);
    assert.ok(button(tree, 'Try again'));
    button(tree, 'Show all transactions').props.onClick();
    tree = await broken.ready();
    assert.equal(bodyRows(tree).length, 25); assert.doesNotMatch(text(tree), /could not be applied/);
  } finally { broken.dispose(); }
});

test('a wallet with nothing to list says so once, with no filter or download beside it', async () => {
  const none = walletView(archiveClient([]), liveApi([]));
  try {
    const tree = await none.ready();
    assert.equal(bodyRows(tree).length, 0);
    assert.equal(clean(find(tree, withClass('history-state'))[0]), 'This wallet has no transactions');
    assert.equal(text(tree).match(/no transactions/gi).length, 1);
    assert.equal(find(tree, withClass('activity-actions')).length, 0); assert.equal(find(tree, node => node.type === 'button').length, 0);
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), '');
    assert.equal(clean(find(tree, withClass('activity-source'))[0]), 'Full history through block 1,000.');
    assert.match(text(tree), /Lifetime transactions\s+0\s+On Xeris Mainnet Beta/); assert.match(text(tree), /First activity\s+None/);
    assertCalm(tree);
  } finally { none.dispose(); }
  // When only the live node answers, the heading claims no more than "recent".
  const recent = walletView(liveOnly, liveApi([]));
  try {
    const tree = await recent.ready();
    assert.equal(clean(find(tree, withClass('history-state'))[0]), 'No recent transactions');
    assert.equal(clean(find(tree, withClass('activity-source'))[0]), 'Recent transactions only. Full history is updating. Load full history');
    assert.equal(find(tree, withClass('activity-actions')).length, 0);
  } finally { recent.dispose(); }
});

test('Download CSV saves the whole wallet history, not just the page on screen', async () => {
  const records = Array.from({length: 130}, (_, i) => archived(i + 1, 900 - i, i % 10 === 0 ? {from: OTHER, to: WALLET} : {})), saved = [];
  const original = {document: globalThis.document, create: URL.createObjectURL, revoke: URL.revokeObjectURL};
  const anchor = {click() { saved.push({name: this.download, href: this.href}); }, remove() {}};
  globalThis.document = {createElement: () => anchor, body: {appendChild() {}}};
  const blobs = [], revoked = [];
  URL.createObjectURL = blob => { blobs.push(blob); return 'blob:test/' + blobs.length; };
  URL.revokeObjectURL = url => revoked.push(url);
  const ui = walletView(archiveClient(records), liveApi([]));
  try {
    let tree = await ui.ready();
    assert.equal(bodyRows(tree).length, 25);
    await button(tree, 'Download CSV').props.onClick();
    tree = await ui.ready();
    assert.equal(saved.length, 1); assert.match(saved[0].name, /^xeris-mainnet-AAAAAAAA-transactions-\d{4}-\d{2}-\d{2}\.csv$/);
    assert.deepEqual([...new Uint8Array(await blobs[0].arrayBuffer()).slice(0, 3)], [0xEF, 0xBB, 0xBF], 'the file opens as UTF-8 in a spreadsheet');
    const lines = (await blobs[0].text()).replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    assert.equal(lines[0], '"signature","block","time_utc","type","direction","from","to","amount","amount_unit","value","value_currency","outcome","token"');
    assert.equal(lines.length, 131); assert.ok(lines[1].startsWith(`"${signature(1)}","900","2026-11-29T12:15:00.000Z","Native transfer","received","${OTHER}","${WALLET}","1","XRS","$2.00","USD","Confirmed"`));
    assert.ok(lines.at(-1).startsWith(`"${signature(130)}","771",`));
    assert.equal(clean(find(tree, withClass('activity-export-status'))[0]), 'Saved 130 transactions as a CSV file.');
    assert.equal(bodyRows(tree).length, 25, 'the list on screen is unchanged');
  } finally {
    ui.dispose(); await settle();
    if (original.document === undefined) delete globalThis.document; else globalThis.document = original.document;
    URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke;
  }
});

test('a download that cannot be prepared says so and saves nothing', async () => {
  const records = Array.from({length: 230}, (_, i) => archived(i + 1, 900 - i));
  const ui = walletView(archiveClient(records, {failAfter: 1}), liveApi([]));
  try {
    let tree = await ui.ready();
    await button(tree, 'Download CSV').props.onClick();
    tree = await ui.ready();
    const status = find(tree, withClass('activity-export-status'))[0];
    assert.match(text(status), /could not be prepared, so nothing was saved/); assert.equal(status.props.role, 'alert');
    assert.equal(bodyRows(tree).length, 25);
  } finally { ui.dispose(); }
});

test('a transaction opens with one plain sentence whose addresses, contract and token are links', async () => {
  const transfer = archived(1, 990, {to: VALIDATOR, amount: '200000000000'});
  const ui = recordView(archiveClient([transfer]), 'transaction', transfer.signature, {tags: {[VALIDATOR]: 'Validator', [SYSTEM]: 'System program'}});
  try {
    const tree = await ui.ready(), story = find(tree, withClass('tx-story'))[0], headline = find(story, withClass('tx-headline'))[0];
    assert.equal(headline.type, 'h2');
    assert.deepEqual(links(headline, '/account/').map(node => [node.props.to, text(node), node.props.title]),
      [['/account/' + WALLET, 'AAAA…AAAA', WALLET], ['/account/' + VALIDATOR, 'VVVV…VVVV', VALIDATOR]]);
    assert.equal(clean(headline), 'AAAA…AAAA sent 200 XRS $400.00 to VVVV…VVVV Validator');
    assert.deepEqual(find(headline, withClass('name-tag')).map(text), ['Validator']);
    // The sentence is the heading of the first box: nothing sits above it, and the status is alone in the top right corner.
    const top = story.children[0];
    assert.equal(top.props.className, 'tx-story-top');
    assert.deepEqual(top.children.map(node => [node.type, node.props.className]), [['h2', 'tx-headline'], ['p', 'tx-story-status']]);
    assert.equal(clean(top.children[1]), 'Confirmed');
    assert.deepEqual(find(story, withClass('history-outcome')).map(node => node.children), [['Confirmed']]);
    // Under it: one sentence that does not say the status again, then the time and the block.
    assert.equal(clean(find(story, withClass('tx-outcome'))[0]), 'This transaction went through.');
    assert.equal(text(story).match(/Confirmed/g).length, 1, 'the status is said once in this box');
    assert.equal(find(story, node => node.type === 'time')[0].props.dateTime, '2026-11-29T12:16:30.000Z');
    assert.deepEqual(links(story, '/block/').map(node => node.props.to), ['/block/990']);
    assert.deepEqual(story.children.map(node => node.props.className), ['tx-story-top', 'tx-outcome', 'tx-when']);
    // The page top is a breadcrumb and a title; no row of link-buttons follows it.
    const crumb = find(tree, withClass('history-breadcrumb'))[0];
    assert.equal(clean(crumb), 'Overview / Transactions / Transaction');
    assert.deepEqual(find(crumb, node => node.type === 'Link').map(node => node.props.to), ['/', '/transactions']);
    assert.deepEqual(headings(tree, 'h1'), ['Transaction details']);
    assert.deepEqual(find(tree, withClass('history-hero'))[0].children.map(clean), ['Transaction details']);
    assert.doesNotMatch(text(tree), /Verified archive|Verified blocks|Verified transactions/);
    // No link to the live node's copy: the node keeps a transaction only briefly, so the link would lead back here.
    assert.deepEqual(find(tree, node => node.type === 'Link' && /source=live/.test(node.props.to)), []);
    assert.doesNotMatch(text(tree), /live node view/i);
    // Each section has one sentence-case heading, and nothing is drawn for results the transaction does not have.
    assert.deepEqual(headings(tree, 'h2').slice(1), ['Native transfer', 'Instructions']);
    assert.doesNotMatch(text(tree), /Results|no separately verified results/);
    assertCalm(tree);
    // The technical detail is all still there, with its amounts valued plainly.
    assert.match(text(tree), /Signed wire data and raw record/);
    assert.deepEqual(find(tree, node => node.type === 'dt').map(node => clean(node).replace(' ?', '')).slice(0, 9), ['Signature', 'Block', 'Outcome', 'Time', 'From', 'To', 'Amount', 'Signer', 'Instructions']);
    assert.ok(find(tree, withClass('xrs-with-fiat')).length >= 2, 'the summary amount and the instruction amount both carry a value');
    const values = find(tree, withClass('fiat'));
    assert.ok(values.length >= 3 && values.every(node => text(node) === '$400.00'), 'every value on the page is a plain figure');
    assert.ok(find(tree, withClass('name-tag')).map(text).includes('System program'));
    // Help marks are kept for the three least familiar words, each beside its own label, and nowhere else.
    assert.deepEqual(helpMarks(tree), ['signature', 'signer', 'instruction']);
    assert.deepEqual(find(tree, node => node.type === 'dt' && helpMarks(node).length > 0).map(node => clean(node).replace(' ?', '')), ['Signature', 'Signer', 'Instructions']);
    for (const level of ['h1', 'h2', 'h3', 'th']) assert.deepEqual(find(tree, node => node.type === level).flatMap(helpMarks), [], `no help mark in a ${level}`);
    // What the archive covers is one closed line after the record.
    const main = find(tree, node => node.type === 'main')[0], coverageNode = main.children.at(-1);
    assert.deepEqual([coverageNode.type, coverageNode.props.className, coverageNode.props.open], ['details', 'history-coverage', undefined]);
    assert.equal(clean(coverageNode.children[0]), 'Archive coverage Blocks 1–1,000');
  } finally { ui.dispose(); }
  const call = archived(2, 980, {decoded: {type: 'token_transfer', from: WALLET, to: OTHER, amount_raw: '5000', token_id: 'token-1'}});
  const token = recordView(archiveClient([call]), 'transaction', call.signature);
  try {
    const headline = find(await token.ready(), withClass('tx-headline'))[0];
    assert.deepEqual(links(headline, '/token/').map(node => node.props.to), ['/token/token-1']);
    assert.equal(find(headline, withClass('fiat')).length, 0, 'a token amount is never given a value');
    const tree = await token.ready();
    assert.doesNotMatch(text(tree), /≈|\$/); assert.match(text(tree), /Amount\s+5000 raw units/);
    assert.deepEqual(helpMarks(tree), ['signature', 'signer', 'instruction'], 'raw units and the token carry no help mark');
  } finally { token.dispose(); }
  const swap = archived(3, 970, {decoded: {type: 'contract_call', contract_id: 'pool-1', method: 'swap'}, status: 'weird'});
  const contract = recordView(archiveClient([swap]), 'transaction', swap.signature);
  try {
    const tree = await contract.ready(), headline = find(tree, withClass('tx-headline'))[0];
    assert.deepEqual(links(headline, '/contract/').map(node => node.props.to), ['/contract/pool-1']);
    assert.equal(text(find(tree, withClass('history-outcome'))[0]), 'Recorded');
    assert.equal(clean(find(tree, withClass('tx-outcome'))[0]), 'Its outcome is not available yet.');
    assert.equal(find(tree, withClass('history-outcome'))[0].props.className, 'history-outcome is-neutral');
  } finally { contract.dispose(); }
});

test('recorded results get their own section, named in plain words, only when the transaction has some', async () => {
  const transfer = archived(4, 960, {effects: [
    {receipt_id: 'r1', tx_type: 'native_transfer', from: WALLET, to: OTHER, amount_raw: '1000000000', validation: 'wire_fields_match'},
    {receipt_id: 'r2', tx_type: 'token_transfer', from: WALLET, to: VALIDATOR, amount_raw: '5000'},
    {receipt_id: 'r3', tx_type: 'something_new', from: WALLET, to: OTHER}]});
  const ui = recordView(archiveClient([transfer]), 'transaction', transfer.signature, {tags: {[VALIDATOR]: 'Validator'}});
  try {
    const tree = await ui.ready();
    assert.deepEqual(headings(tree, 'h2').slice(1), ['Native transfer', 'Results', 'Instructions']);
    const table = find(tree, withClass('history-effects-table'))[0];
    assert.deepEqual(find(table, node => node.type === 'th').map(clean), ['Type', 'From', 'To', 'Amount', 'Validation']);
    const cells = bodyRows(table).map(row => row.children.map(clean));
    assert.deepEqual(cells.map(row => [row[0], row[3], row[4]]), [['Native transfer', '1 XRS $2.00', 'Verified'], ['Token transfer', '5000 raw units', 'Not reported'], ['something_new', '—', 'Not reported']]);
    assert.deepEqual(find(bodyRows(table)[1], withClass('name-tag')).map(text), ['Validator']);
    assert.match(text(tree), /Amount\s+Several amounts, listed below/);
    assert.deepEqual(helpMarks(tree), ['signature', 'signer', 'instruction']); assertCalm(tree);
  } finally { ui.dispose(); }
});

test('a sentence part that is not a safe identifier is shown as text, never turned into a link', async () => {
  const transfer = archived(1, 990);
  const ui = mount(React => {
    const kit = {...kitFor(React), describeActivity: () => ({parts: [{type: 'address', value: '../../evil?x=1'}, {type: 'text', value: ' did something to '}, {type: 'contract', value: 'javascript:alert(1)'}, null, {type: 'amount'}]})};
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/history/transaction/' + transfer.signature, search: ''}), archiveClient([transfer]), {api: liveApi([]), blockTimes: quietTimes(), kit});
    return () => React.createElement(View, {kind: 'transaction'});
  });
  try {
    const headline = find(await ui.ready(), withClass('tx-headline'))[0];
    assert.equal(find(headline, node => node.type === 'Link').length, 0);
    assert.match(text(headline), /\.\.\/\.\.\/evil\?x=1\s+did something to\s+javascript:alert\(1\)/);
  } finally { ui.dispose(); }
  // A describer that throws leaves the page standing, with the transaction type as its headline.
  const failing = mount(React => {
    const kit = {...kitFor(React), describeActivity() { throw new Error('boom'); }, outcomeSentence() { throw new Error('boom'); }};
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/history/transaction/' + transfer.signature, search: ''}), archiveClient([transfer]), {api: liveApi([]), blockTimes: quietTimes(), kit});
    return () => React.createElement(View, {kind: 'transaction'});
  });
  try { assert.equal(text(find(await failing.ready(), withClass('tx-headline'))[0]), 'Native transfer'); } finally { failing.dispose(); }
});

test('block pages keep one help mark, on Proposer, and tag a known proposer', async () => {
  const block = {slot: 77, hash: 'c'.repeat(64), previous_hash: 'd'.repeat(64), proposer: VALIDATOR, transaction_count: 1, transactions: [signature(1)], poh_timestamp: AT};
  const client = {network: 'mainnet', readiness: async () => ({ready: true, coverage}), record: async () => ({coverage, data: block}), page: async () => ({coverage, data: [block], cursor: null})};
  const detail = recordView(client, 'block', '77', {tags: {[VALIDATOR]: 'Validator · Atlas'}});
  try {
    const tree = await detail.ready();
    assert.deepEqual(find(tree, withClass('name-tag')).map(text), ['Validator · Atlas']);
    assert.deepEqual(helpMarks(tree), ['proposer']);
    assert.deepEqual(find(tree, node => node.type === 'dt').map(clean).slice(0, 6), ['Block hash', 'Previous block hash', 'Proposer ?', 'Produced', 'Produced (UTC)', 'Transactions']);
    const crumb = find(tree, withClass('history-breadcrumb'))[0];
    assert.equal(clean(crumb), 'Overview / Blocks / Block');
    assert.deepEqual(find(crumb, node => node.type === 'Link').map(node => node.props.to), ['/', '/history/blocks']);
    assert.deepEqual([headings(tree, 'h1'), headings(tree, 'h2')], [['Block details'], ['Block 77', 'Transactions']]);
    assert.deepEqual(links(tree, '/tx/').map(node => node.props.to), ['/tx/' + signature(1)]);
    assert.deepEqual(find(tree, node => node.type === 'Link' && /source=live/.test(node.props.to)).map(node => [node.props.to, clean(node)]), [['/block/77?source=live', 'Open live node view']]);
    assertCalm(tree);
    assert.equal(find(tree, node => node.type === 'main')[0].children.at(-1).props.className, 'history-coverage');
  } finally { detail.dispose(); }
  const list = recordView(client, 'blocks', 'blocks', {tags: {[VALIDATOR]: 'Validator · Atlas'}});
  try {
    const tree = await list.ready();
    // Column headings are plain words: no help mark in any of them.
    assert.deepEqual(find(tree, node => node.type === 'th').map(clean), ['Block', 'Hash', 'Proposer', 'Transactions', 'Time']);
    assert.deepEqual(helpMarks(tree), []);
    assert.deepEqual(find(bodyRows(tree)[0], withClass('name-tag')).map(text), ['Validator · Atlas']);
    assert.equal(clean(find(tree, withClass('history-breadcrumb'))[0]), 'Overview / Blocks'); assert.deepEqual(headings(tree, 'h1'), ['Blocks']);
    assertCalm(tree);
    // The list comes first; what the archive covers is one closed line after it.
    const main = find(tree, node => node.type === 'main')[0], order = main.children.map(node => node.props.className || node.type);
    assert.deepEqual(order, ['history-breadcrumb', 'history-hero', 'history-pagination', 'history-table-wrap', 'history-pagination', 'history-coverage']);
    assert.equal(main.children.at(-1).type, 'details');
  } finally { list.dispose(); }
});

test('the transactions page and a wallet activity page open with a breadcrumb and a title, then the list', async () => {
  const records = [archived(1, 990, {amount: '200000000000'})];
  const page = (kind, pathname) => mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname, search: ''}), archiveClient(records), {api: liveApi([]), blockTimes: quietTimes(), kit: kitFor(React)});
    return () => React.createElement(View, {kind, Fallback: () => null});
  });
  const all = page('transactions', '/transactions');
  try {
    const tree = await all.ready(), main = find(tree, node => node.type === 'main')[0];
    assert.equal(clean(find(tree, withClass('history-breadcrumb'))[0]), 'Overview / Transactions');
    assert.deepEqual([headings(tree, 'h1'), headings(tree, 'h2')], [['Transactions'], []]);
    assert.deepEqual(main.children.map(node => node.props.className), ['history-breadcrumb', 'history-hero', 'activity-panel', 'history-coverage']);
    assert.deepEqual(find(main.children[1], node => node.type === 'Link').length, 0, 'no links under the title');
    assert.equal(find(tree, withClass('activity-actions')).length, 0, 'the whole-network list has no wallet filter');
    assert.deepEqual(find(tree, node => node.type === 'th').map(clean), ['Transaction', 'Block', 'Time', 'Type', 'From', 'To', 'Amount', 'Outcome']);
    assert.deepEqual(helpMarks(tree), []); assertCalm(tree);
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 1–1 of 1 transaction');
  } finally { all.dispose(); }
  const wallet = page('address', '/history/address/' + WALLET);
  try {
    const tree = await wallet.ready(), hero = find(tree, withClass('history-hero'))[0];
    assert.equal(clean(find(tree, withClass('history-breadcrumb'))[0]), 'Overview / Activity for AAAAAAAAAAAA…AAAAAAAAAA');
    // One quiet text link is kept where it is useful: back to the wallet's balance.
    assert.deepEqual(find(hero, node => node.type === 'Link').map(node => [node.props.to, clean(node)]), [['/account/' + WALLET, 'Balance and wallet details']]);
    assert.deepEqual(helpMarks(tree), []); assertCalm(tree);
  } finally { wallet.dispose(); }
});

test('the dashboard card puts the value on the line that already holds the time', async () => {
  const records = [archived(1, 990, {amount: '200000000000'}), archived(2, 950, {decoded: {type: 'contract_call', contract_id: 'pool-1', method: 'swap'}})];
  for (const [options, valued] of [[{}, true], [{price: false}, false], [{kit: null}, false]]) {
    const ui = mount(React => {
      const View = createHistoryViews(React, 'Link', () => ({pathname: '/', search: ''}), archiveClient(records), {api: liveApi([]), blockTimes: quietTimes(), kit: options.kit === null ? null : kitFor(React, options)});
      return () => React.createElement(View.RecentActivity, {});
    });
    try {
      const items = find(await ui.ready(), node => node.type === 'li');
      assert.equal(items.length, 2);
      assert.match(text(items[0]), /200 XRS/); assert.equal(/\$400\.00/.test(text(items[0])), valued); assert.doesNotMatch(text(items[0]), /≈/);
      assert.equal(find(items[0], node => node.type === 'time').length, 1);
      assert.match(text(items[1]), /Contract call/); assert.doesNotMatch(text(items[1]), /≈|\$/);
    } finally { ui.dispose(); }
  }
});

test('with no kit every maintained view renders, links and explains itself exactly as plain text', async () => {
  const transfer = archived(1, 990, {to: VALIDATOR, amount: '200000000000'});
  const ui = recordView(archiveClient([transfer]), 'transaction', transfer.signature, {kit: null});
  try {
    const tree = await ui.ready();
    assert.equal(text(find(tree, withClass('tx-headline'))[0]), 'Native transfer');
    assert.equal(text(find(find(tree, withClass('tx-story'))[0], withClass('history-outcome'))[0]), 'Confirmed');
    assert.match(text(tree), /Amount\s+200 XRS/); assert.doesNotMatch(text(tree), /≈|\$/);
    assert.equal(find(tree, withClass('name-tag')).length + find(tree, withClass('glossary-button')).length + find(tree, withClass('fiat')).length, 0);
    assert.ok(links(tree, '/account/').length >= 3);
  } finally { ui.dispose(); }
});

test('the maintained views work with the real experience modules', async t => {
  let modules;
  try { modules = await Promise.all(['money-views', 'glossary', 'plain'].map(name => import(`../src/${name}.mjs`))); }
  catch { t.skip('experience modules are not present'); return; }
  const [moneyViews, glossary, plain] = modules;
  const transfer = archived(1, 990, {to: VALIDATOR, amount: '200000000000'});
  const ui = mount(React => {
    const base = kitFor(React), views = moneyViews.createMoneyViews(React, base.money), terms = glossary.createGlossary(React, {document: null});
    const kit = {...base, ...views, Term: terms.Term, Hint: terms.Hint, describeActivity: plain.describeActivity, outcomeSentence: plain.outcomeSentence, shortAddress: plain.shortAddress};
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/history/transaction/' + transfer.signature, search: ''}), archiveClient([transfer]), {api: liveApi([]), blockTimes: quietTimes(), kit});
    return () => React.createElement(View, {kind: 'transaction'});
  });
  try {
    const tree = await ui.ready(), headline = find(tree, withClass('tx-headline'))[0];
    assert.deepEqual(links(headline, '/account/').map(node => node.props.to), ['/account/' + WALLET, '/account/' + VALIDATOR]);
    assert.match(text(headline), /200 XRS/); assert.deepEqual(find(headline, withClass('fiat')).map(text), ['$400.00']);
    assert.deepEqual(find(tree, withClass('glossary-button')).map(node => node.props['aria-label']), ['What is Signature?', 'What is Signer?', 'What is Instruction?']);
    assert.equal(clean(find(tree, withClass('tx-outcome'))[0]), 'This transaction went through.');
    assert.equal(clean(find(tree, withClass('tx-story-status'))[0]), 'Confirmed');
    assert.doesNotMatch(text(tree), /≈|estimate/i);
  } finally { ui.dispose(); }
});

test('view styles use design tokens only and keep the card layout rules', async () => {
  const css = await readFile(new URL('../src/styles/50-views.css', import.meta.url), 'utf8');
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(rules, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'colours come from var(--x-*) tokens');
  assert.match(rules, /var\(--x-/); assert.match(rules, /@container activity \(max-width:1060px\)/);
  assert.match(rules, /prefers-reduced-motion:reduce/);
  // The filter and the download are the same height, with the same small corners.
  assert.match(rules, /\.history-view \.activity-filter\{[^}]*min-height:44px/); assert.match(rules, /\.history-view \.activity-download\{[^}]*min-height:44px[^}]*border-radius:var\(--x-radius\)/);
  assert.match(rules, /\.activity-filter:first-child\{border-start-start-radius:var\(--x-radius\);border-end-start-radius:var\(--x-radius\)\}/);
  // The chosen filter is bold and carries a check mark, so it is not marked by colour alone.
  assert.match(rules, /\.activity-filter\[aria-pressed="true"\]\{[^}]*font-weight:700/);
  assert.match(rules, /\.activity-filter\[aria-pressed="true"\]::before\{content:"";[^}]*border-width:0 2px 2px 0;transform:rotate\(45deg\)\}/);
  // No pill anywhere: every corner in this file is square or one of the two small radius tokens.
  const corners = [...rules.matchAll(/border(?:-[a-z]+){0,2}-radius\s*:\s*([^;}]+)/g)].map(match => match[1].trim());
  assert.ok(corners.length >= 4); assert.deepEqual(corners.filter(value => !/^(?:0|var\(--x-radius(?:-small)?\))$/.test(value)), []);
  // A status is plain coloured words (90-shape.css): this file draws no dot and no box for one.
  assert.doesNotMatch(rules, /\.history-outcome[^{]*::before|\.history-outcome[^{]*\{[^}]*(?:border|background)/);
  assert.doesNotMatch(rules, /activity-chip|fiat-note|tx-outcome-text|is-reserved/); assert.doesNotMatch(rules, /\.activity-fiat\{[^}]*min-height/);
  const source = await readFile(new URL('../src/history-views.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|document\.write/);
  // Nothing is left of the estimate marks, the caveat notes or the stacked all-caps lines.
  for (const [name, content] of [['50-views.css', css], ['history-views.mjs', source]]) assert.doesNotMatch(content, /≈|estimat|history-panel-kicker|history-eyebrow|history-tabs/i, name);
});

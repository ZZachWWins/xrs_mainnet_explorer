// Synthetic public data only. Covers what the maintained transaction, wallet and block
// views add for a first-time reader: plain values, the plain-language summary, name tags,
// the direction filter and the CSV download, on pages that stay calm: one sentence-case
// heading per section, a "?" on the words that need one, no disclaimers. Every view must also read the
// same when no experience kit is available.
import test, {afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHistoryViews, blockPageWindow, blockPageSlots, readBlockSlots, blockFromNode, transactionFromNode, LIVE_BLOCK_WINDOW, csvCell, activityCsv, collectActivity, saveTextFile, CSV_COLUMNS, EXPORT_ROW_CAP} from '../src/history-views.mjs';
import {activityFromArchive, activityFromLive, createActivityFeed} from '../src/activity.mjs';
import {createBlockTimes} from '../src/chain-time.mjs';
import {fallbackKit} from '../src/experience.mjs';
import {describeActivity, outcomeSentence} from '../src/plain.mjs';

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
// A request a fake archive must never get is recorded here and checked after every test. An assert.fail inside the
// fake would be caught by the page, which shows an archive error as live rows or an error state, and so could never fail.
const refused = [];
const refuse = what => { refused.push(what); throw new Error(what); };
afterEach(() => assert.deepEqual(refused.splice(0), [], 'a request was made that must not be'));
const liveOnly = {network: 'mainnet', readiness: async () => ({ready: false, reason: 'UNAVAILABLE'}), page: async () => refuse('no archive rows'), record: async () => { throw new Error('down'); }};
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
    // A label with its "?", as the real Term draws it.
    Term: ({id, children}) => h('span', {className: 'glossary-term'}, children, h('button', {type: 'button', className: 'glossary-button', 'data-term': id}, '?')),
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
    {api: liveApi([]), blockTimes: quietTimes(), kit: options.kit === null ? null : kitFor(React, options), slotReadGapMs: 0});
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
    assert.deepEqual(find(amount(rows[0]), n => n.type === 'img').map(n=>n.props.src), ['/logos/logodark.png']);
    assert.equal(clean(amount(rows[0])), '−200 XRS $400.00', 'a dollar value is plain, with no "≈" before it');
    assert.equal(find(amount(rows[0]), withClass('fiat'))[0].props['data-currency'], 'USD');
    // A token whose symbol and decimals are not known keeps its raw units, grouped, with its ID after them.
    assert.equal(text(amount(rows[1])), '5,000 raw units token-1'); assert.equal(find(amount(rows[1]), withClass('fiat')).length, 0);
    assert.equal(find(amount(rows[1]), withClass('activity-fiat')).length, 0, 'no value line is reserved for a token amount');
    assert.equal(find(amount(rows[2]), withClass('fiat')).length, 0);
    // One column names the other side ("To …", "From …"); the viewed wallet is never written out on its own row.
    assert.doesNotMatch(text(tree), /This wallet/);
    assert.equal(clean(find(rows[0], withClass('activity-cell-party'))[0]), 'To VVVVVV…VVVVVV Validator');
    assert.deepEqual(links(rows[0], '/account/').map(node => node.props.to), ['/account/' + VALIDATOR]);
    assert.deepEqual(find(rows[0], withClass('name-tag')).map(text), ['Validator']);
    // The token's ID after the amount opens the token; nothing else on the row does.
    assert.deepEqual(links(rows[1], '/token/').map(node => node.props.to), ['/token/token-1']); assert.equal(find(rows[1], withClass('name-tag')).length, 0);
    assert.deepEqual(links(rows[2], '/contract/').map(node => node.props.to), ['/contract/pool-1']);
    assert.deepEqual(find(rows[2], withClass('name-tag')).map(text), ['Liquidity pool']);
    // Chain data is marked so a translated page never rewrites it.
    assert.ok(links(rows[0], '/account/').every(node => node.props.translate === 'no'));
    assert.equal(find(amount(rows[0]), withClass('activity-amount-xrs'))[0].props.translate, 'no');
    // Three bubbles, no more: the lifetime count, and the two headings that hide a meaning (Type and Outcome).
    assert.deepEqual(helpMarks(tree), ['lifetime-transactions', 'transaction-type', 'outcome']);
    assert.deepEqual(find(tree, node => node.type === 'th').map(clean), ['Transaction', 'Block', 'Time', 'Type ?', 'Other party', 'Amount', 'Outcome ?']);
    // The headings with a bubble are marked, so they stay above the cards as a small key where the table turns into cards.
    assert.deepEqual(find(tree, node => node.type === 'th' && node.props.className === 'has-hint').map(clean), ['Type ?', 'Outcome ?']);
    // The archive holds the wallet's whole history, so its count is a lifetime count and says which network it is for.
    assert.deepEqual(find(tree, node => node.type === 'dt').map(clean), ['Lifetime transactions ?', 'Received / sent', 'First activity', 'Latest activity']);
    assert.equal(clean(find(tree, withClass('activity-fact-note'))[0]), 'On Xeris Mainnet Beta');
    // One sentence-case heading, nothing stacked above it, and no note about values.
    assert.deepEqual(headings(tree, 'h2'), ['Transactions']);
    assertCalm(tree);
    // A status is words only: the element holds its label and nothing else.
    const outcome = find(rows[0], withClass('history-outcome'))[0];
    assert.deepEqual(outcome.children, ['Confirmed']); assert.equal(outcome.props.className, 'history-outcome is-positive');
    // The sign and colour of the amount carry the direction; no separate In or Out word is printed.
    assert.equal(find(tree, withClass('activity-direction')).length, 0);
    assert.deepEqual(find(rows[0], withClass('activity-with-word')).map(text), ['To']);
    // The type opens the transaction, so a card that leaves out the signature still leads to it.
    assert.deepEqual(find(rows[0], withClass('activity-type')).map(node => [node.props.to, text(node)]), [['/tx/' + signature(1), 'Native transfer']]);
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
  const testnet = {network: 'testnet', readiness: async () => refuse('no archive on Testnet'), page: async () => refuse('no archive on Testnet')};
  const ui = walletView(testnet, liveApi([liveRow(1, 50), liveRow(2, 40)]), {price: false});
  try {
    const tree = await ui.ready();
    assert.equal(bodyRows(tree).length, 2); assert.doesNotMatch(text(tree), /≈|\$/);
    assert.equal(find(tree, withClass('activity-fiat')).length, 0);
    assert.equal(clean(find(tree, withClass('activity-source'))[0]), 'Recent transactions only.');
  } finally { ui.dispose(); }
});

test('Back restores the wallet filter, page and expanded overview only for the original visit', async () => {
  const records = Array.from({length: 60}, (_, i) => archived(i + 1, 900 - i));
  let entry = 'original', mountNumber = 0;
  const ui = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/account/' + WALLET, key: entry}), archiveClient(records),
      {api: liveApi([]), blockTimes: quietTimes(), kit: kitFor(React)});
    return () => React.createElement(View.AccountActivity, {address: WALLET, key: mountNumber});
  });
  try {
    let tree = await ui.ready();
    button(tree, 'Overview').props.onClick();
    button(tree, 'Sent').props.onClick();
    tree = await ui.ready();
    button(tree, 'Next').props.onClick();
    tree = await ui.ready();
    assert.match(clean(tree), /Showing 26–50 of 60 sent transactions/);
    entry = 'another'; mountNumber++;
    tree = await ui.ready();
    assert.equal(button(tree, 'All').props['aria-pressed'], true);
    assert.equal(button(tree, 'Overview').props['aria-expanded'], false);
    assert.match(clean(tree), /Showing 1–25 of 60 transactions/);
    entry = 'original'; mountNumber++;
    tree = await ui.ready();
    assert.equal(button(tree, 'Sent').props['aria-pressed'], true);
    assert.equal(button(tree, 'Overview').props['aria-expanded'], true);
    assert.match(clean(tree), /Showing 26–50 of 60 sent transactions/);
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
    assert.ok(bodyRows(tree).every(row => text(find(row, withClass('activity-with-word'))[0]) === 'From'));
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
    // Nothing to press but the bubble on the lifetime count.
    assert.equal(find(tree, withClass('activity-actions')).length, 0); assert.equal(find(tree, node => node.type === 'button' && !withClass('glossary-button')(node)).length, 0);
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), '');
    assert.equal(clean(find(tree, withClass('activity-source'))[0]), 'Full history through block 1,000.');
    assert.match(text(tree), /Lifetime transactions \?\s+0\s+On Xeris Mainnet Beta/); assert.match(text(tree), /First activity\s+None/);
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
    assert.equal(lines[0], '"signature","block","time_utc","type","direction","from","to","amount","amount_unit","value","value_currency","outcome","token","token_symbol","token_decimals","amount_tokens"');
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
    // Every identifier on the page is shortened the one way: six characters, "…", six characters.
    assert.deepEqual(links(headline, '/account/').map(node => [node.props.to, text(node), node.props.title]),
      [['/account/' + WALLET, 'AAAAAA…AAAAAA', WALLET], ['/account/' + VALIDATOR, 'VVVVVV…VVVVVV', VALIDATOR]]);
    assert.equal(clean(headline), 'AAAAAA…AAAAAA sent 200 XRS $400.00 to VVVVVV…VVVVVV Validator');
    assert.deepEqual(find(headline, withClass('name-tag')).map(text), ['Validator']);
    // The sentence is the heading of the first box. The outcome is alone in the top right corner, with the
    // bubble that explains that very outcome; under the sentence, when and in which block. Nothing is said twice.
    const top = story.children[0];
    assert.equal(top.props.className, 'tx-story-top');
    assert.deepEqual(top.children.map(node => [node.type, node.props.className]), [['h2', 'tx-headline'], ['p', 'tx-story-status']]);
    assert.equal(clean(top.children[1]), 'Confirmed ?');
    assert.deepEqual(helpMarks(top.children[1]), ['outcome-confirmed']);
    assert.equal(text(tree).match(/Confirmed/g).length, 1, 'the outcome is said once on the page');
    assert.equal(find(story, node => node.type === 'time')[0].props.dateTime, '2026-11-29T12:16:30.000Z');
    assert.deepEqual(links(story, '/block/').map(node => node.props.to), ['/block/990']);
    assert.deepEqual(story.children.map(node => node.props.className), ['tx-story-top', 'tx-when']);
    // The page top: the way back to Transactions, what the record is, and its full signature with a copy button.
    const head = find(tree, withClass('record-head'))[0];
    assert.deepEqual(find(head, node => node.type === 'Link').map(node => [node.props.to, clean(node)]), [['/transactions', 'Back to Transactions']]);
    // The shortened signature in the heading is held in one piece (word joiners around its "…"), so a phone never
    // breaks the line inside it; the browser tab keeps the plain text.
    assert.deepEqual(headings(tree, 'h1'), [`Transaction ${transfer.signature.slice(0, 6)}\u2060…\u2060${transfer.signature.slice(-6)}`]);
    assert.equal(clean(find(head, withClass('record-id'))[0]), transfer.signature);
    assert.equal(find(head, withClass('page-copy')).length, 1);
    assert.deepEqual(helpMarks(head), ['signature']);
    assert.equal(find(tree, withClass('history-breadcrumb')).length, 0, 'no breadcrumb');
    assert.doesNotMatch(text(tree), /Verified archive|Verified blocks|Verified transactions/);
    // No link to the live node's copy: the node keeps a transaction only briefly, so the link would lead back here.
    assert.deepEqual(find(tree, node => node.type === 'Link' && /source=live/.test(node.props.to)), []);
    assert.doesNotMatch(text(tree), /live node|Archive coverage/i);
    // The second box is headed by the kind of transaction, with the bubble for that kind.
    assert.deepEqual(headings(tree, 'h2').slice(1), ['Native transfer ?', 'Instructions']);
    assert.deepEqual(helpMarks(find(tree, node => node.type === 'h2')[1]), ['native-transfer']);
    assert.doesNotMatch(text(tree), /Results|no separately verified results/);
    assertCalm(tree);
    // It holds only what the sentence does not say: the full addresses, the signer and the number of steps.
    assert.deepEqual(find(tree, node => node.type === 'dt').map(node => clean(node).replace(' ?', '')), ['From', 'To', 'Signer', 'Instructions']);
    // The one instruction repeats nothing the sentence said: its name and program, and its values under "Decoded fields".
    const step = find(tree, withClass('history-instruction'))[0];
    assert.equal(find(step, node => node.type === 'dt').length, 0);
    assert.match(text(step), /Decoded fields/);
    // The built-in program is named in words, with its row of 1s kept in the link's title and the copy button.
    // On a plain XRS transfer it is the "System program", with the bubble that describes exactly that.
    assert.deepEqual(find(step, node => node.type === 'Link').map(node => [node.props.to, text(node), node.props.title]), [['/account/' + SYSTEM, 'System program', SYSTEM]]);
    assert.deepEqual(helpMarks(step), ['system-program']);
    const values = find(tree, withClass('fiat'));
    assert.ok(values.length >= 1 && values.every(node => text(node) === '$400.00'), 'every value on the page is a plain figure');
    // Bubbles: the signature, the outcome, the kind, the signer, the instructions and the system program.
    assert.deepEqual(helpMarks(tree), ['signature', 'outcome-confirmed', 'native-transfer', 'signer', 'instruction', 'system-program']);
    // The raw record is one closed box at the end, and its copy actions are named in words.
    const main = find(tree, node => node.type === 'main')[0], raw = main.children.at(-1);
    assert.deepEqual([raw.type, raw.props.className, raw.props.open], ['details', 'history-raw', undefined]);
    assert.equal(clean(raw.children[0]), 'Signed wire data and raw record');
    assert.deepEqual(find(raw, node => node.type === 'button').map(clean), ['Copy signed wire', 'Copy raw record']);
  } finally { ui.dispose(); }
  const call = archived(2, 980, {decoded: {type: 'token_transfer', from: WALLET, to: OTHER, amount_raw: '5000', token_id: 'token-1'}});
  const token = recordView(archiveClient([call]), 'transaction', call.signature);
  try {
    const headline = find(await token.ready(), withClass('tx-headline'))[0];
    assert.deepEqual(links(headline, '/token/').map(node => node.props.to), ['/token/token-1']);
    assert.equal(find(headline, withClass('fiat')).length, 0, 'a token amount is never given a value');
    const tree = await token.ready();
    assert.doesNotMatch(text(tree), /≈|\$/);
    assert.deepEqual(helpMarks(tree), ['signature', 'outcome-confirmed', 'token-transfer', 'signer', 'instruction'], 'raw units, the token and the built-in program carry no help mark');
    // The same program under a token transfer is not a plain XRS transfer, so it is the "Built-in program", with no bubble.
    assert.deepEqual(find(find(tree, withClass('history-instruction'))[0], node => node.type === 'Link' && node.props.title === SYSTEM).map(text), ['Built-in program']);
  } finally { token.dispose(); }
  const swap = archived(3, 970, {decoded: {type: 'contract_call', contract_id: 'pool-1', method: 'swap'}, status: 'weird'});
  const contract = recordView(archiveClient([swap]), 'transaction', swap.signature);
  try {
    const tree = await contract.ready(), headline = find(tree, withClass('tx-headline'))[0];
    assert.deepEqual(links(headline, '/contract/').map(node => node.props.to), ['/contract/pool-1']);
    assert.equal(clean(find(tree, withClass('history-outcome'))[0]), 'Recorded ?');
    assert.deepEqual(helpMarks(find(tree, withClass('history-outcome'))[0]), ['outcome-recorded']);
    assert.equal(find(tree, withClass('history-outcome'))[0].props.className, 'history-outcome is-neutral');
    // A contract call runs under the built-in program too: it is named "Built-in program" and never given the
    // bubble that says the program only carries plain XRS transfers.
    const step = find(tree, withClass('history-instruction'))[0];
    assert.deepEqual(find(find(step, withClass('history-program'))[0], node => node.type === 'Link').map(node => [text(node), node.props.title]), [['Built-in program', SYSTEM]]);
    assert.deepEqual(helpMarks(step), []);
    assert.ok(!helpMarks(tree).includes('system-program'));
  } finally { contract.dispose(); }
});

function receiptView(tx, node, calls, search = '', page) {
  return mount(React => {
    const api = {...liveApi([]), transaction: async (id, options) => {
      calls.push([id, options]);
      if (node instanceof Error) throw node;
      return node;
    }};
    const kit = {...kitFor(React), describeActivity, outcomeSentence};
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/tx/' + tx.signature, search}), archiveClient([tx]), {api, blockTimes: quietTimes(), kit, document: page});
    return () => React.createElement(View, {kind: 'transaction', Fallback: () => null});
  });
}

test('the phone receipt puts the outcome first and keeps one full signature with its copy button on resize', async () => {
  const tx = archived(1, 990);
  let resize;
  const media = {
    matches: true,
    addEventListener(type, listener) { assert.equal(type, 'change'); resize = listener; },
    removeEventListener(type, listener) { assert.equal(listener, resize); resize = null; }
  };
  const ui = receiptView(tx, null, [], '', {defaultView: {matchMedia: () => media}});
  try {
    for (const compact of [true, false, true]) {
      if (resize) { media.matches = compact; resize(); }
      const tree = await ui.ready();
      const top = find(tree, withClass('tx-story-top'))[0];
      assert.deepEqual(top.children.map(node => node.props.className),
        compact ? ['tx-story-status', 'tx-headline'] : ['tx-headline', 'tx-story-status']);
      const location = find(tree, withClass(compact ? 'tx-participants' : 'record-head'))[0];
      assert.equal(clean(find(location, withClass('record-id'))[0]), tx.signature);
      assert.equal(find(location, withClass('page-copy')).length, 1);
      assert.equal(find(tree, withClass('record-id')).length, 1);
      assert.equal(find(tree, withClass('page-copy')).length, 1);
    }
  } finally { ui.dispose(); }
  assert.equal(resize, null);
});

test('an unsuccessful or uncertain receipt shows the request and the actual outcome without claiming a transfer', async () => {
  for (const status of ['failed', 'partial', 'pending', 'included', 'queued', 'unrecognized']) {
    const tx = archived(1, 990, {status, amount: '11100000001'}), ui = receiptView(tx, null, []);
    try {
      const tree = await ui.ready(), story = find(tree, withClass('tx-story'))[0];
      assert.match(clean(story), /Native transfer · 11\.100000001 XRS \$22\.20/);
      assert.doesNotMatch(clean(story), /sent|received/);
      assert.equal(clean(find(story, withClass('tx-story-note'))[0]), outcomeSentence(status));
      assert.deepEqual(links(find(tree, withClass('tx-participants'))[0], '/account/').map(node => node.props.to),
        ['/account/' + WALLET, '/account/' + OTHER, '/account/' + WALLET]);
      assert.equal(clean(find(story, withClass('tx-fee'))[0]), 'Fee Not reported');
    } finally { ui.dispose(); }
  }
});

test('a network fee is exact, separate from the amount and shown only for the matching receipt', async () => {
  const tx = archived(1, 990, {block_hash: 'b'.repeat(64)});
  const node = liveRow(1, 990, {block_hash: tx.block_hash, meta: {fee: '100000001'}});
  for (const [archive, reply, expected, read] of [
    [tx, node, '0.100000001 XRS $0.20', true],
    [{...tx, fee: 0}, node, '0 XRS $0.00', false],
    [{...tx, meta: {fee: 500000000}}, node, '0.5 XRS $1.00', false],
    [{...tx, slot: 1}, node, 'Not reported', false],
    [tx, {...node, signature: signature(2)}, 'Not reported', true],
    [tx, {...node, block_slot: 991}, 'Not reported', true],
    [tx, {...node, block_hash: 'c'.repeat(64)}, 'Not reported', true],
    [tx, {...node, meta: {fee: Number.MAX_SAFE_INTEGER + 1}}, 'Not reported', true],
    [tx, {...node, meta: {fee: '18446744073709551616'}}, 'Not reported', true],
    [tx, new Error('offline'), 'Not reported', true],
  ]) {
    const calls = [], ui = receiptView(archive, reply, calls);
    try {
      const tree = await ui.ready(), raw = find(tree, withClass('history-raw'))[0];
      assert.deepEqual(calls, read ? [[tx.signature, {optional: true}]] : []);
      assert.equal(clean(find(tree, withClass('tx-fee'))[0]), 'Fee ' + expected);
      assert.match(clean(find(tree, withClass('tx-headline'))[0]), /sent 1 XRS \$2\.00/);
      assert.deepEqual(JSON.parse(text(find(raw, n => n.type === 'pre').at(-1))), archive);
    } finally { ui.dispose(); }
  }
  const calls = [], live = receiptView(tx, {...node, status: undefined, error: 'failed', block_slot: 0}, calls, '?source=live');
  try {
    const tree = await live.ready();
    assert.equal(calls.length, 1, 'the live receipt is never read twice');
    assert.equal(clean(find(tree, withClass('tx-fee'))[0]), 'Fee 0.100000001 XRS $0.20');
    assert.equal(clean(find(tree, withClass('tx-story-note'))[0]), outcomeSentence('failed'));
    assert.equal(links(tree, '/block/').length, 0);
  } finally { live.dispose(); }
});

test('recorded results get their own section, named in plain words, only when the transaction has some', async () => {
  const transfer = archived(4, 960, {effects: [
    {receipt_id: 'r1', tx_type: 'native_transfer', from: WALLET, to: OTHER, amount_raw: '1000000000', validation: 'wire_fields_match'},
    {receipt_id: 'r2', tx_type: 'token_transfer', from: WALLET, to: VALIDATOR, amount_raw: '5000'},
    {receipt_id: 'r3', tx_type: 'something_new', from: WALLET, to: OTHER}]});
  const ui = recordView(archiveClient([transfer]), 'transaction', transfer.signature, {tags: {[VALIDATOR]: 'Validator'}});
  try {
    const tree = await ui.ready();
    assert.deepEqual(headings(tree, 'h2').slice(1), ['Native transfer ?', 'Results', 'Instructions']);
    const table = find(tree, withClass('history-effects-table'))[0];
    assert.deepEqual(find(table, node => node.type === 'th').map(clean), ['Type ?', 'From', 'To', 'Amount', 'Validation']);
    const cells = bodyRows(table).map(row => row.children.map(clean));
    assert.deepEqual(cells.map(row => [row[0], row[3], row[4]]), [['Native transfer', '1 XRS $2.00', 'Verified'], ['Token transfer', '5000 raw units', 'Not reported'], ['something_new', '—', 'Not reported']]);
    assert.deepEqual(find(bodyRows(table)[1], withClass('name-tag')).map(text), ['Validator']);
    assert.match(text(tree), /Amount\s+Several amounts, listed below/);
    assert.deepEqual(helpMarks(tree), ['signature', 'outcome-confirmed', 'native-transfer', 'signer', 'instruction', 'transaction-type', 'system-program']); assertCalm(tree);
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

test('a block page names its block, says in one sentence when it was produced and what it holds, and says each fact once', async () => {
  const block = {slot: 77, hash: 'c'.repeat(64), previous_hash: 'd'.repeat(64), proposer: VALIDATOR, transaction_count: 1, transactions: [signature(1)], poh_timestamp: AT};
  // The archive's tip is 23 blocks ahead: the node still holds this block.
  const near = {...coverage, tip: {slot: 100, hash: 'b'.repeat(64)}, counts: {blocks: 100, transactions: 10}};
  const blockClient = tip => ({network: 'mainnet', readiness: async () => ({ready: true, coverage: tip}), record: async () => ({coverage: tip, data: block}), page: async () => ({coverage: tip, data: [block], cursor: null})});
  const client = blockClient(near);
  const page = {title: 'Xeris Mainnet Beta Explorer'};
  const detail = mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname: '/block/77', search: ''}), client,
      {api: liveApi([]), blockTimes: quietTimes(), kit: kitFor(React, {tags: {[VALIDATOR]: 'Validator · Atlas'}}), document: page});
    return () => React.createElement(View, {kind: 'block'});
  });
  try {
    const tree = await detail.ready();
    // The top: the way back to Blocks, the block's name, and its full hash with a copy button and its bubble.
    const head = find(tree, withClass('record-head'))[0];
    assert.deepEqual(find(head, node => node.type === 'Link' && node.props.className === 'record-back').map(node => [node.props.to, clean(node)]), [['/history/blocks', 'Back to Blocks']]);
    assert.deepEqual(headings(tree, 'h1'), ['Block 77']);
    assert.equal(clean(find(head, withClass('record-id'))[0]), 'c'.repeat(64));
    assert.equal(find(tree, withClass('history-breadcrumb')).length, 0, 'no breadcrumb');
    // The header names the browser tab from the address; the page itself leaves the title alone.
    assert.equal(page.title, 'Xeris Mainnet Beta Explorer');
    // The previous and next blocks sit beside the heading, as full-height links.
    assert.deepEqual(find(head, withClass('history-adjacent-link')).map(node => [node.props.to, clean(node)]),
      [['/history/block/76', '← Block 76'], ['/history/block/78', 'Block 78 →']]);
    // One plain sentence: when it was produced (once) and what it holds.
    assert.match(clean(find(tree, withClass('block-sentence'))[0]), /^Produced on .+ \(.+\), with 1 transaction\.$/);
    assert.equal(find(tree, node => node.type === 'time').length, 1, 'the produced time is shown once');
    assert.deepEqual(find(tree, node => node.type === 'dt').map(clean), ['Produced by ?', 'Previous block hash']);
    assert.deepEqual(find(tree, withClass('name-tag')).map(text), ['Validator · Atlas']);
    // Bubbles: the hash beside the hash, and the validator that produced it.
    assert.deepEqual(helpMarks(tree), ['hash', 'proposer']);
    assert.deepEqual(headings(tree, 'h2'), ['Transactions']);
    // Signatures are shortened the one way the site uses.
    assert.deepEqual(links(tree, '/tx/').map(node => [node.props.to, text(node)]), [['/tx/' + signature(1), '0001SS…SSSSSS']]);
    // No note about where the record came from; the live node's copy is offered in words, inside the raw record.
    assert.doesNotMatch(text(tree), /Archive coverage|Open live node view|Proposer|Produced \(UTC\)/);
    const main = find(tree, node => node.type === 'main')[0], raw = main.children.at(-1);
    assert.deepEqual([raw.type, raw.props.className], ['details', 'history-raw']);
    assert.deepEqual(find(raw, node => node.type === 'Link').map(node => [node.props.to, clean(node)]), [['/block/77?source=live', 'Same block, read from the node']]);
    assert.deepEqual(find(raw, node => node.type === 'button').map(clean), ['Copy raw record']);
    assert.equal(find(tree, withClass('history-record-actions')).length, 0, 'no unlabelled copy icon beside a heading');
    assertCalm(tree);
  } finally { detail.dispose(); }
  assert.equal(page.title, 'Xeris Mainnet Beta Explorer', 'leaving the page gives the tab its own name back');
  // A block far behind the tip has left the node, so the node's copy is not offered: the link would only reload this page.
  for (const [tip, offered] of [[77 + LIVE_BLOCK_WINDOW - 1, true], [77 + LIVE_BLOCK_WINDOW, false], [5000, false]]) {
    const far = {...coverage, tip: {slot: tip, hash: 'b'.repeat(64)}, counts: {blocks: tip, transactions: 10}};
    const old = mount(React => {
      const View = createHistoryViews(React, 'Link', () => ({pathname: '/block/77', search: ''}), blockClient(far), {api: liveApi([]), blockTimes: quietTimes(), kit: kitFor(React)});
      return () => React.createElement(View, {kind: 'block'});
    });
    try {
      const tree = await old.ready(), raw = find(tree, withClass('history-raw'))[0];
      assert.deepEqual(find(raw, node => node.type === 'Link').map(node => node.props.to), offered ? ['/block/77?source=live'] : [], `tip ${tip}`);
      assert.doesNotMatch(text(raw), offered ? /^$/ : /read from the node/);
    } finally { old.dispose(); }
  }
});

test('a block or transaction too new for the archive is drawn like any other, from the node', async () => {
  const Fallback = () => null;
  const nodeBlock = {slot: 1005, hash: 'e'.repeat(64), merkle_root: 'f'.repeat(64), nonce: '9540691196319778694', proposer: VALIDATOR, poh_timestamp: AT, transaction_count: 1, transactions: [signature(7)]};
  const nodeTx = {signature: signature(7), block_slot: 1005, block_hash: 'e'.repeat(64), from: WALLET, to: OTHER, amount: 36000000000, amount_xrs: 36, status: 'confirmed', tx_type: 'native_transfer',
    confirmations: 3, details: null, instructions: [{index: 0, status: 'confirmed'}], poh_timestamp: AT};
  const notIndexed = async () => { throw Object.assign(new Error('not yet'), {code: 'NOT_INDEXED', coverage}); };
  const client = {network: 'mainnet', readiness: async () => ({ready: true, coverage}), record: notIndexed, page: async () => assert.fail('no list')};
  const api = {...liveApi([]), block: async slot => slot === 1005 ? nodeBlock : null, transaction: async id => id === nodeTx.signature ? nodeTx : null};
  const open = (kind, pathname, search = '') => mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname, search}), client, {api, blockTimes: quietTimes(), kit: kitFor(React)});
    return () => React.createElement(View, {kind, Fallback});
  });
  for (const search of ['', '?source=live']) {
    const ui = open('block', '/block/1005', search);
    try {
      const tree = await ui.ready();
      assert.equal(find(tree, node => node.type === Fallback).length, 0, 'never the old page');
      const head = find(tree, withClass('record-head'))[0];
      assert.deepEqual(find(head, withClass('record-back')).map(clean), ['Back to Blocks']);
      assert.deepEqual(headings(tree, 'h1'), ['Block 1,005']);
      assert.equal(clean(find(head, withClass('record-id'))[0]), 'e'.repeat(64));
      // The block before it is opened by number; the node does not say what follows yet.
      assert.deepEqual(find(head, withClass('history-adjacent-link')).map(node => [node.props.to, clean(node)]), [['/block/1004', '← Block 1,004']]);
      assert.match(clean(find(tree, withClass('block-sentence'))[0]), /^Produced on .+, with 1 transaction\.$/);
      // The node does not report the previous block's hash, and no row says something untrue about it.
      assert.deepEqual(find(tree, node => node.type === 'dt').map(clean), ['Produced by ?']);
      assert.doesNotMatch(text(tree), /N\/A|Back to Dashboard|Block Hash|Parent Hash|Processed at|First produced block/);
      assert.deepEqual(helpMarks(tree), ['hash', 'proposer']);
      const raw = find(tree, withClass('history-raw'))[0];
      assert.equal(clean(raw.children[0]), 'Raw node record');
      assert.match(text(raw), /9540691196319778694/, 'the raw record is the node answer as it came');
      assert.deepEqual(find(raw, node => node.type === 'Link'), [], 'no link to the node from the node');
      assertCalm(tree);
    } finally { ui.dispose(); }
  }
  const ui = open('transaction', '/tx/' + nodeTx.signature);
  try {
    const tree = await ui.ready();
    assert.equal(find(tree, node => node.type === Fallback).length, 0);
    assert.deepEqual(find(find(tree, withClass('record-head'))[0], withClass('record-back')).map(clean), ['Back to Transactions']);
    assert.equal(clean(find(tree, withClass('tx-headline'))[0]), 'AAAAAA…AAAAAA sent 36 XRS $72.00 to BBBBBB…BBBBBB');
    assert.deepEqual(headings(tree, 'h2').slice(1), ['Native transfer ?', 'Instructions']);
    // The node names no signer and no program, so neither is made up.
    assert.deepEqual(find(tree, node => node.type === 'dt').map(node => clean(node).replace(' ?', '')), ['From', 'To', 'Instructions']);
    assert.equal(find(tree, withClass('history-program')).length, 0);
    assert.equal(clean(find(tree, withClass('history-raw'))[0].children[0]), 'Raw node record');
    assertCalm(tree);
  } finally { ui.dispose(); }
  // A node answer that is not a whole record still hands over to the old view rather than drawing a page of dashes.
  assert.equal(blockFromNode({slot: 7}), null); assert.equal(transactionFromNode({signature: signature(1)}), null);
  assert.deepEqual(transactionFromNode({...nodeTx, amount: '164524476557855331', tx_type: 'contract_call', details: {contract_id: 'pool-1', method: 'swap', note: '<b>'}}).instructions[0].decoded,
    {type: 'contract_call', from: WALLET, to: OTHER, contract_id: 'pool-1', method: 'swap', amount_raw: '164524476557855331'});
});

test('the Blocks list shows 25 blocks a page with the same pager as Transactions, and two bubbles on its headings', async () => {
  const blocks = Array.from({length: 130}, (_, i) => ({slot: 1000 - i, hash: String(1000 - i).padStart(64, '0'), proposer: VALIDATOR, transaction_count: i % 5 ? 0 : 3, poh_timestamp: AT}));
  const reads = [];
  const client = {network: 'mainnet', readiness: async () => ({ready: true, coverage}),
    page: async (kind, cursor) => { reads.push(cursor); const start = cursor ? Number(cursor) : 0; return {coverage, data: blocks.slice(start, start + 100), cursor: start + 100 < blocks.length ? String(start + 100) : null, snapshot_tip: {slot: 1000}}; },
    // The last pages are read block by block, by number.
    record: async (kind, slot) => { assert.equal(kind, 'block'); assert.equal(typeof slot, 'number'); slotReads.push(slot); return {coverage, data: {slot, hash: String(slot).padStart(64, '0'), proposer: VALIDATOR, transaction_count: 0, transactions: [], poh_timestamp: AT}}; }};
  const slotReads = [];
  const list = recordView(client, 'blocks', 'blocks', {tags: {[VALIDATOR]: 'Validator · Atlas'}});
  try {
    let tree = await list.ready();
    // The top: the menu's word with its bubble and one plain sentence, no breadcrumb.
    assert.deepEqual(headings(tree, 'h1'), ['Blocks ?']); assert.deepEqual(helpMarks(find(tree, withClass('page-head'))[0]), ['block']);
    assert.equal(clean(find(tree, withClass('page-lede'))[0]), 'Each block is a batch of transactions added to the chain, newest first.');
    assert.equal(find(tree, withClass('history-breadcrumb')).length, 0);
    assert.deepEqual(find(tree, node => node.type === 'th').map(clean), ['Block', 'Hash ?', 'Produced by ?', 'Transactions', 'Time']);
    assert.deepEqual(helpMarks(find(tree, node => node.type === 'thead')[0]), ['hash', 'proposer']);
    assert.equal(bodyRows(tree).length, 25);
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 1–25 of 1,000 blocks');
    // Like Transactions: First and Previous on the left, Next and Last on the right.
    assert.match(clean(find(tree, withClass('history-pagination'))[0]), /^First Previous Page 1 of 40 Next Last$/);
    assert.deepEqual(find(find(tree, withClass('history-pagination'))[0], withClass('is-end'))[0].children.map(clean), ['Next', 'Last']);
    // A validator is not tagged "Validator" on every row; a block with nothing in it shows a quiet 0.
    assert.deepEqual(find(bodyRows(tree)[0], withClass('name-tag')).map(text), []);
    assert.deepEqual(bodyRows(tree).slice(0, 2).map(row => find(row, withClass('block-cell-count'))[0].props.className), ['history-number block-cell-count', 'history-number block-cell-count is-zero']);
    // On the first page, First and Previous cannot be used. They are marked unavailable but never disabled, so a
    // button that was just pressed keeps the keyboard's focus; pressing one does nothing.
    for (const label of ['First', 'Previous']) { const off = button(tree, label); assert.equal(off.props['aria-disabled'], 'true'); assert.equal('disabled' in off.props, false); off.props.onClick(); }
    tree = list.render(); assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 1–25 of 1,000 blocks');
    assert.equal(button(tree, 'Next').props['aria-disabled'], undefined);
    for (let step = 0; step < 3; step++) { button(tree, 'Next').props.onClick(); tree = await list.ready(); }
    // The next press needs the archive's next hundred. While it loads, the page before stays on screen: the same
    // rows, both pagers in place but unavailable, and the status line says what is happening. No spinner takes over.
    button(tree, 'Next').props.onClick(); tree = list.render();
    assert.equal(find(tree, node => node.type === 'main')[0].props['aria-busy'], true);
    assert.equal(bodyRows(tree).length, 25); assert.equal(clean(find(bodyRows(tree)[0], withClass('block-cell-number'))[0]), '925');
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Loading blocks…'); assert.equal(find(tree, withClass('view-loading')).length, 0);
    assert.equal(find(tree, withClass('history-pagination')).length, 2);
    assert.ok(find(tree, node => node.type === 'button' && ['First', 'Previous', 'Next', 'Last'].includes(clean(node))).every(node => node.props['aria-disabled'] === 'true'));
    assert.deepEqual(find(tree, withClass('activity-refreshing')).length, 1);
    button(tree, 'Next').props.onClick(); tree = await list.ready();
    // The fifth page of 25 is the first of the archive's second page of 100.
    assert.deepEqual(reads, [null, '100']);
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 101–125 of 1,000 blocks');
    assert.equal(clean(find(bodyRows(tree)[0], withClass('block-cell-number'))[0]), '900');
    button(tree, 'Previous').props.onClick(); tree = await list.ready();
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 76–100 of 1,000 blocks');
    button(tree, 'First').props.onClick(); tree = await list.ready();
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 1–25 of 1,000 blocks');
    assertCalm(tree);
    // Last: the archive numbers its blocks 1 to 1,000 with no gap, so the last page is blocks 25 down to 1, read by number.
    assert.deepEqual(slotReads, []);
    button(tree, 'Last').props.onClick(); tree = await list.ready(10);
    assert.deepEqual(slotReads, Array.from({length: 25}, (_, i) => 25 - i));
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 976–1,000 of 1,000 blocks');
    assert.deepEqual(bodyRows(tree).map(row => clean(find(row, withClass('block-cell-number'))[0])).slice(0, 2).concat(clean(find(bodyRows(tree).at(-1), withClass('block-cell-number'))[0])), ['25', '24', '1']);
    assert.match(clean(find(tree, withClass('history-pagination'))[0]), /^First Previous Page 40 of 40 Next Last$/);
    assert.equal(button(tree, 'Next').props['aria-disabled'], 'true'); assert.equal(button(tree, 'Last').props['aria-disabled'], 'true');
    // Previous from there reads the page before it the same way.
    slotReads.length = 0; button(tree, 'Previous').props.onClick(); tree = await list.ready(10);
    assert.deepEqual([slotReads[0], slotReads.at(-1), slotReads.length], [50, 26, 25]);
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 951–975 of 1,000 blocks');
    button(tree, 'First').props.onClick(); tree = await list.ready();
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 1–25 of 1,000 blocks');
    // The list comes first; what the archive covers is one closed line after it.
    const main = find(tree, node => node.type === 'main')[0], order = main.children.map(node => node.props.className || node.type);
    assert.deepEqual(order, ['page-head', 'activity-toolbar', 'history-pagination activity-pagination', 'div', 'history-pagination activity-pagination', 'history-coverage']);
    // The table sits in a plain holder that only dims while another page loads.
    assert.deepEqual(main.children[3].children.map(node => node.props.className), ['history-table-wrap history-list-wrap']);
    assert.equal(main.children.at(-1).type, 'details');
  } finally { list.dispose(); }
});

test('on a phone the Blocks cards keep their two bubbles in a key row, and the pager is laid out as the Transactions one', async () => {
  const css = await readFile(new URL('../src/explorer.css', import.meta.url), 'utf8');
  const phone = [...css.matchAll(/@media screen and \(max-width:767px\)\{([\s\S]*?)\n\}/g)].map(match => match[1]).join('\n');
  assert.match(phone, /\.history-block-table thead\{display:block\}/);
  assert.match(phone, /\.history-block-table thead tr\{display:flex;/);
  assert.match(phone, /\.history-block-table thead th\{display:none;/);
  assert.match(phone, /\.history-block-table thead th\.has-hint\{display:block\}/);
  const pager = /@media screen and \(max-width:660px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] || '';
  assert.match(pager, /\.history-view>\.history-pagination\.activity-pagination>span\{grid-column:1\/-1;grid-row:1\}/);
  assert.match(pager, /\.history-pagination-controls\{grid-row:2;display:grid;grid-template-columns:1fr 1fr/);
});

test('blockPageWindow cuts each archive page of 100 into four pages of 25', () => {
  const first = {cursor: null, offset: 0, index: 0};
  assert.deepEqual(blockPageWindow({stack: [first], part: 0, rows: 100, cursor: 'x', total: 1000}),
    {part: 0, start: 0, end: 25, first: 1, last: 25, index: 0, hasPrevious: false, hasNext: true, pageCount: 40});
  assert.deepEqual(blockPageWindow({stack: [first], part: -1, rows: 100, cursor: 'x'}),
    {part: 3, start: 75, end: 100, first: 76, last: 100, index: 3, hasPrevious: true, hasNext: true, pageCount: null});
  const second = {cursor: 'x', offset: 100, index: 4};
  assert.deepEqual(blockPageWindow({stack: [first, second], part: 1, rows: 30, cursor: null, total: 130}),
    {part: 1, start: 25, end: 30, first: 126, last: 130, index: 5, hasPrevious: true, hasNext: false, pageCount: 6});
  assert.equal(blockPageWindow({stack: [first], part: 9, rows: 0}).first, 0);
});

test('the last Blocks pages are counted down from the tip, only for an archive with every block from 1 and no gap', async () => {
  const whole = {indexed_from: 1, gaps: []};
  assert.deepEqual(blockPageSlots({tip: 1000, coverage: whole, index: 39}), Array.from({length: 25}, (_, i) => 25 - i));
  assert.deepEqual(blockPageSlots({tip: 1010, coverage: whole, index: 40}), Array.from({length: 10}, (_, i) => 10 - i));
  assert.deepEqual(blockPageSlots({tip: 1000, coverage: whole, index: 0}).slice(0, 2), [1000, 999]);
  assert.equal(blockPageSlots({tip: 1000, coverage: whole, index: 40}), null);
  assert.equal(blockPageSlots({tip: 1000, coverage: {indexed_from: 5, gaps: []}, index: 0}), null);
  assert.equal(blockPageSlots({tip: 1000, coverage: {indexed_from: 1, gaps: [{from: 3, to: 4}]}, index: 0}), null);
  // Read two at a time; a block that does not match its number fails the whole page.
  let open = 0, most = 0;
  const client = {record: async (kind, slot) => { open++; most = Math.max(most, open); await tick(); open--; return {data: {slot}}; }};
  assert.deepEqual((await readBlockSlots(client, [5, 4, 3, 2, 1], {gapMs: 0})).map(row => row.slot), [5, 4, 3, 2, 1]);
  assert.equal(most, 2);
  await assert.rejects(readBlockSlots({record: async () => ({data: {slot: 9}})}, [3], {gapMs: 0}));
});

test('the transactions page opens with its title, bubble and one sentence; a wallet activity page with the record heading', async () => {
  const records = [archived(1, 990, {amount: '200000000000'})];
  const page = (kind, pathname) => mount(React => {
    const View = createHistoryViews(React, 'Link', () => ({pathname, search: ''}), archiveClient(records), {api: liveApi([]), blockTimes: quietTimes(), kit: kitFor(React)});
    return () => React.createElement(View, {kind, Fallback: () => null});
  });
  const all = page('transactions', '/transactions');
  try {
    const tree = await all.ready(), main = find(tree, node => node.type === 'main')[0];
    assert.equal(find(tree, withClass('history-breadcrumb')).length, 0);
    assert.deepEqual([headings(tree, 'h1'), headings(tree, 'h2')], [['Transactions ?'], []]);
    assert.equal(clean(find(tree, withClass('page-lede'))[0]), 'Every transaction on Xeris, newest first.');
    // No note about the archive follows the list.
    assert.deepEqual(main.children.map(node => node.props.className), ['page-head', 'activity-panel']);
    assert.deepEqual(find(main.children[0], node => node.type === 'Link').length, 0, 'no links under the title');
    assert.equal(find(tree, withClass('activity-actions')).length, 0, 'the whole-network list has no wallet filter');
    assert.deepEqual(find(tree, node => node.type === 'th').map(clean), ['Transaction', 'Block', 'Time', 'Type ?', 'From', 'To', 'Amount', 'Outcome ?']);
    assert.deepEqual(helpMarks(tree), ['transaction', 'transaction-type', 'outcome']); assertCalm(tree);
    assert.equal(clean(find(tree, withClass('activity-range'))[0]), 'Showing 1–1 of 1 transaction');
    // On a card the block number follows the time, and the type leads to the transaction.
    const row = bodyRows(tree)[0];
    assert.deepEqual(find(row, withClass('activity-card-block')).map(clean), ['Block 990']);
    assert.deepEqual(find(row, withClass('activity-type')).map(node => node.props.to), ['/tx/' + signature(1)]);
  } finally { all.dispose(); }
  const wallet = page('address', '/history/address/' + WALLET);
  try {
    const tree = await wallet.ready(), head = find(tree, withClass('record-head'))[0];
    assert.deepEqual(headings(tree, 'h1'), ['Wallet transactions']);
    assert.equal(clean(find(head, withClass('record-id'))[0]), WALLET);
    // One quiet text link is kept where it is useful: back to the wallet's balance.
    assert.deepEqual(find(head, node => node.type === 'Link').map(node => [node.props.to, clean(node)]), [['/balances', 'Back to Wallets'], ['/account/' + WALLET, 'Balance and wallet details']]);
    assertCalm(tree);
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
      assert.match(clean(items[0]), /200 XRS/); assert.equal(/\$400\.00/.test(text(items[0])), valued); assert.doesNotMatch(text(items[0]), /≈/);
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
  // These modules are part of the tree: one that fails to load is a failure here, not a skipped test.
  const modules = await Promise.all(['money-views', 'glossary', 'plain'].map(name => import(`../src/${name}.mjs`)));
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
    assert.deepEqual(find(tree, withClass('glossary-button')).map(node => node.props['aria-label']),
      ['What is Signature?', 'What is Confirmed?', 'What is Native transfer?', 'What is Signer?', 'What is Instruction?', 'What is System program?']);
    assert.equal(find(tree, withClass('tx-outcome')).length, 0);
    assert.equal(clean(find(tree, withClass('tx-story-status'))[0]), 'Confirmed ?');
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

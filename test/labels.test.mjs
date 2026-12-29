// The names directory in the page (src/labels.mjs and the kit's NameTag in src/experience.mjs).
// Synthetic addresses only; no network: fetch, timers and the node's lists are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as labelsModule from '../src/labels.mjs';
import {startExperience} from '../src/experience.mjs';

const {createLabels, readDirectory, isAddress, directoryName, directoryNote, SYSTEM_ADDRESS, NAMES_URL, NAME_KINDS} = labelsModule;

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Base58 text of a byte list, the way the chain writes an address. */
function base58(bytes) {
  let number = 0n;
  for (const byte of bytes) number = number * 256n + BigInt(byte);
  let text = '';
  for (; number > 0n; number /= 58n) text = BASE58[Number(number % 58n)] + text;
  for (const byte of bytes) { if (byte !== 0) break; text = '1' + text; }
  return text;
}
const address = (seed, length = 32) => base58(Array.from({length}, (_, i) => (seed * 31 + i * 7 + 1) % 256));
const TREASURY = address(1), EXCHANGE = address(2), BRIDGE = address(3), VALIDATOR = address(4), OTHER = address(5), POOL = address(6);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

/** A fetch stand-in that answers every request with one response and records what was asked. */
function server(answer) {
  const calls = [];
  const fetch = (url, init) => { calls.push({url, init}); return typeof answer === 'function' ? answer(url, init) : answer; };
  return {fetch, calls};
}
function response(body, {status = 200, type = 'application/json; charset=utf-8', length = null} = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = {'content-type': type, 'content-length': length === null ? String(text.length) : String(length)};
  return Promise.resolve({status, ok: status >= 200 && status < 300, headers: {get: name => headers[name.toLowerCase()] ?? null}, text: async () => text});
}
const directory = (...names) => ({version: 1, names});
const GOOD = directory(
  {address: TREASURY, name: 'Treasury', kind: 'treasury', note: 'Holds the funds the team set aside.'},
  {address: EXCHANGE, name: 'Example Exchange', kind: 'exchange'},
  {address: BRIDGE, name: 'Bridge', kind: 'bridge'});
const chain = {validators: async () => [{address: VALIDATOR}], pools: async () => [{pool_id: POOL}]};

test('the test addresses are real 32-byte addresses and the helpers agree with the rules', () => {
  for (const value of [TREASURY, EXCHANGE, BRIDGE, VALIDATOR, OTHER, POOL, SYSTEM_ADDRESS, base58(new Array(32).fill(255))]) assert.equal(isAddress(value), true, value);
  // 31 and 33 bytes, characters base58 leaves out, the wrong type, and a 32-byte shape that decodes to more.
  for (const value of [address(1, 31), address(1, 33), TREASURY.slice(0, -1) + '0', TREASURY.replace(/.$/, 'l'), 'z'.repeat(44), '1'.repeat(31), '1'.repeat(33), '', null, 5, [TREASURY]])
    assert.equal(isAddress(value), false, String(value));
  assert.equal(NAMES_URL, '/names.json');
  assert.deepEqual(NAME_KINDS, ['team', 'treasury', 'exchange', 'bridge', 'partner', 'other']);
  assert.equal(directoryName('  Team   Wallet '), 'Team Wallet'); assert.equal(directoryName("O'Neil & Co. - Ops"), "O'Neil & Co. - Ops"); assert.equal(directoryName('Café 24'), 'Café 24');
  assert.equal(directoryNote(undefined), ''); assert.equal(directoryNote('  One   plain sentence. '), 'One plain sentence.'); assert.equal(directoryNote('two\nlines'), null);
});

test('a good file names its addresses for an address, a contract and no kind, never for a token', async () => {
  const {fetch, calls} = server(() => response(GOOD)), labels = createLabels({api: chain, fetch});
  let heard = 0; labels.subscribe(() => heard++);
  assert.equal(labels.label(TREASURY), null, 'nothing is named before the file arrives');
  assert.equal(await labels.load(), undefined);
  assert.equal(calls.length, 1); assert.equal(calls[0].url, '/names.json');
  assert.equal(calls[0].init.credentials, 'omit'); assert.equal(calls[0].init.redirect, 'error'); assert.equal(calls[0].init.method, 'GET');
  const treasury = labels.label(TREASURY);
  assert.deepEqual(treasury, {name: 'Treasury', kind: 'treasury', source: 'directory', note: 'Holds the funds the team set aside.'});
  assert.ok(Object.isFrozen(treasury)); assert.throws(() => { 'use strict'; treasury.name = 'Mine'; }, TypeError);
  assert.deepEqual(labels.label(EXCHANGE), {name: 'Example Exchange', kind: 'exchange', source: 'directory'});
  for (const type of [undefined, null, 'address', 'contract']) assert.equal(labels.label(TREASURY, type), treasury, String(type));
  for (const type of ['token', 'text', 'amount']) assert.equal(labels.label(TREASURY, type), null, type);
  // A wallet the file does not name still has no name; the chain's own tags are as they were.
  assert.equal(labels.label(OTHER), null);
  assert.deepEqual(labels.label(VALIDATOR), {name: 'Validator', kind: 'validator'});
  assert.deepEqual(labels.label(SYSTEM_ADDRESS), {name: 'System program', kind: 'system'});
  assert.ok(heard >= 1);
  // The file is read once per page, however often the lists are read again.
  await labels.load(); await labels.load();
  const again = createLabels({api: chain, fetch, ttlMs: 0});
  await again.load(); await again.load(); await again.load();
  assert.equal(calls.length, 2);
});

test('an HTML page, a missing file or any failure reads as no names, quietly', async () => {
  const html = '<!doctype html><html><body><div id="root"></div></body></html>';
  const answers = [
    () => response(html, {type: 'text/html; charset=UTF-8'}),            // a missing file on this host: the page itself, status 200
    () => response(JSON.stringify(GOOD), {type: 'text/html'}),           // JSON sent as a page is still not read
    () => response(JSON.stringify(GOOD), {type: ''}),
    () => response(GOOD, {status: 404}), () => response(GOOD, {status: 204}), () => response(GOOD, {status: 500}),
    () => response(GOOD, {length: 5_000_000}), () => response('x'.repeat(1_048_577)),
    () => response('{"version": 1, "names": ['), () => response('null'), () => response('[]'), () => response('"names"'),
    () => response({version: 2, names: GOOD.names}), () => response({version: '1', names: GOOD.names}), () => response({names: GOOD.names}),
    () => response({version: 1, names: {0: GOOD.names[0]}}), () => response({...GOOD, extra: true}),
    () => Promise.reject(new TypeError('Failed to fetch')), () => { throw new Error('sync'); }, () => null, () => Promise.resolve({}),
    () => Promise.resolve({status: 200, headers: {get: () => 'application/json'}, text: () => Promise.reject(new Error('cut off'))}),
    () => Promise.resolve({status: 200, headers: {get() { throw new Error('headers'); }}}),
  ];
  for (const [index, answer] of answers.entries()) {
    const labels = createLabels({api: chain, fetch: server(answer).fetch});
    assert.equal(await labels.load(), undefined, String(index));
    assert.equal(labels.label(TREASURY), null, String(index));
    assert.deepEqual(labels.label(VALIDATOR), {name: 'Validator', kind: 'validator'}, String(index));
  }
  // No fetch at all (a test, an old browser): nothing is read and nothing breaks.
  for (const fetch of [undefined, null, 'fetch', {}]) {
    const labels = createLabels({api: chain, fetch});
    await labels.load(); assert.equal(labels.label(TREASURY), null);
  }
});

test('a slow answer never holds back the chain\'s tags and is given up after its deadline', async () => {
  const timers = [];
  const wait = (run, ms) => { timers.push({run, ms}); return timers.length; }, cleared = [];
  let signal = null;
  const fetch = (url, init) => { signal = init.signal; return new Promise(() => {}); };
  const labels = createLabels({api: chain, fetch, setTimeout: wait, clearTimeout: id => cleared.push(id), namesWaitMs: 4000});
  let settled = false;
  const loading = labels.load().then(() => { settled = true; });
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  assert.deepEqual(labels.label(VALIDATOR), {name: 'Validator', kind: 'validator'}, 'the validators are tagged while the file is still on its way');
  assert.equal(settled, false); assert.equal(labels.load(), labels.load());
  assert.equal(timers.length, 1); assert.equal(timers[0].ms, 4000);
  timers[0].run();
  await loading;
  assert.equal(settled, true); assert.equal(labels.label(TREASURY), null); assert.equal(signal?.aborted, true);
  assert.deepEqual(cleared, [1]);
  // Odd deadlines fall back to the default.
  for (const namesWaitMs of [0, -1, NaN, 'soon', Infinity]) {
    const seen = [];
    const slow = createLabels({fetch: () => new Promise(() => {}), setTimeout: (run, ms) => { seen.push(ms); }, clearTimeout: () => {}, namesWaitMs});
    void slow.load(); await settle(); assert.deepEqual(seen, [6000], String(namesWaitMs));
  }
});

test('malformed entries are left out one by one and the good ones are kept', async () => {
  const thrower = {get address() { throw new Error('getter'); }, name: 'Getter', kind: 'team'};
  const bad = [null, 5, 'text', [], [TREASURY, 'Name', 'team'], {},
    {address: OTHER, name: 'No Kind'}, {address: OTHER, name: 'Wrong Kind', kind: 'validator'}, {address: OTHER, name: 'Kind Case', kind: 'Team'},
    {address: OTHER, kind: 'team'}, {address: OTHER, name: 7, kind: 'team'}, {address: OTHER, name: '   ', kind: 'team'},
    {address: OTHER, name: 'Extra Key', kind: 'team', url: 'https://example.com'}, {address: OTHER, name: 'Owner', kind: 'team', owner: 'x'},
    {address: address(7, 31), name: 'Short Key', kind: 'team'}, {address: address(7, 33), name: 'Long Key', kind: 'team'},
    {address: OTHER.toLowerCase(), name: 'Lower Case', kind: 'team'}, {address: ' ' + OTHER, name: 'Spaced Key', kind: 'team'},
    {address: SYSTEM_ADDRESS, name: 'Free Money', kind: 'other'}, {address: 'pool-1', name: 'Not An Address', kind: 'other'},
    {address: OTHER, name: 'Bad Note', kind: 'team', note: 'two\nlines'}, {address: OTHER, name: 'Number Note', kind: 'team', note: 5},
    {address: OTHER, name: 'Long Note', kind: 'team', note: 'n'.repeat(161)}];
  const labels = createLabels({fetch: server(() => response(directory(...bad, ...GOOD.names, {address: OTHER, name: 'Partner', kind: 'partner', note: ''}))).fetch});
  await labels.load();
  assert.equal(labels.label(TREASURY).name, 'Treasury'); assert.equal(labels.label(EXCHANGE).name, 'Example Exchange'); assert.equal(labels.label(BRIDGE).name, 'Bridge');
  // An empty note is no note.
  assert.deepEqual(labels.label(OTHER), {name: 'Partner', kind: 'partner', source: 'directory'});
  assert.equal(labels.label(SYSTEM_ADDRESS).name, 'System program');
  // Read directly (a getter cannot travel as JSON), an entry that throws is left out on its own too.
  const direct = readDirectory(directory(thrower, ...bad, GOOD.names[0]));
  assert.deepEqual([...direct.keys()], [TREASURY]); assert.equal(readDirectory(directory(...bad)).size, 0);
  // At most 2,000 entries are read.
  const many = Array.from({length: 2001}, (_, i) => ({address: base58([9, i >> 8, i & 255, ...new Array(29).fill(7)]), name: 'Name ' + i, kind: 'other'}));
  const read = readDirectory(directory(...many));
  assert.equal(read.size, 2000); assert.equal(read.has(many[2000].address), false);
});

test('hostile text is refused or kept as plain text, and a name cannot pose as the explorer\'s own words', () => {
  const refused = ['<script>alert(1)</script>', '<b>Bold</b>', 'Tre‮asury', 'Zero​Width', 'Line\nBreak', 'Tab\tName', 'Null\u0000', 'Rocket 🚀',
    'Ⅷ Roman', 'Validаtor', 'x'.repeat(33), '', '   ', '-Leading', '.Dot', "'Quote", '1234', '...', 'Name/Slash', 'Name:Colon', 'Name_Under', 'Name,Comma',
    'Validator', 'validators', 'VALIDATOR', 'Validator 7', 'Xeris Validator', 'Validator-1', 'Pool', 'Xeris pool', 'Liquidity pool', 'Liquidity Pool',
    'System program', 'System', 'Program', 'Token', 'Tokens', 'wXRS', 'xUSDC', 'XRS', 'Contract', 'Block', 'Transactions', 'Wallet', 'wallets', 'Your wallet',
    'This wallet', 'Address', 'Account', 'Xeris', 'Xeris Explorer', 'Named by Xeris', 'Produced by', 'Unknown', 'Mainnet Beta', 'Testnet', 'Watchlist', 'You', 'To', 'From',
    {toString: () => 'Object'}, ['Array'], 7, null];
  for (const name of refused) assert.equal(directoryName(name), '', JSON.stringify(String(name)));
  for (const name of ['Treasury', 'Team wallet', 'Xeris Treasury', 'Xeris Foundation', 'Bridge Vault', "Founder's Fund", 'R&D', 'Ops 2', 'Zoë Labs', 'A'.repeat(32), 'Liquidity'])
    assert.equal(directoryName(name), name, name);
  // A note is the owner's own sentence: markup in it is only text, hidden characters are refused.
  assert.equal(directoryNote('<img src=x onerror=alert(1)> stays text'), '<img src=x onerror=alert(1)> stays text');
  for (const note of ['Right‮to left', 'Zero​width', 'Bell\u0007', 'Line\r\nbreak', 7, null, {}, 'n'.repeat(161)]) assert.equal(directoryNote(note), null, JSON.stringify(String(note)));
});

test('a repeated address or a repeated name keeps only the first entry', () => {
  const read = readDirectory(directory(
    {address: TREASURY, name: 'Treasury', kind: 'treasury'}, {address: TREASURY, name: 'Second Treasury', kind: 'team'},
    {address: EXCHANGE, name: 'TREASURY', kind: 'exchange'}, {address: BRIDGE, name: 'treasury ', kind: 'bridge'},
    {address: OTHER, name: 'Other', kind: 'other'}));
  assert.deepEqual([...read.keys()], [TREASURY, OTHER]);
  assert.equal(read.get(TREASURY).name, 'Treasury');
});

test('a chain tag stays as it is, and an owner name sits beside it only when it says something else', async () => {
  const validators = async () => [{address: VALIDATOR, name: 'Acme Staking'}, {address: OTHER}, {address: EXCHANGE}];
  const names = directory({address: VALIDATOR, name: 'Acme Staking', kind: 'partner'}, {address: OTHER, name: 'Xeris Foundation', kind: 'team'},
    {address: POOL, name: 'Partner Vault', kind: 'partner'}, {address: EXCHANGE, name: 'ACME staking ', kind: 'exchange'});
  const labels = createLabels({api: {validators, pools: async () => [{pool_id: POOL}]}, fetch: server(() => response(names)).fetch});
  await labels.load();
  // The same words as the chain's own tag add nothing.
  assert.deepEqual(labels.label(VALIDATOR), {name: 'Validator · Acme Staking', kind: 'validator'});
  const joined = labels.label(OTHER);
  assert.equal(joined.name, 'Validator · Xeris Foundation'); assert.equal(joined.kind, 'validator');
  assert.deepEqual(joined.directory, {name: 'Xeris Foundation', kind: 'team', source: 'directory'});
  assert.equal(joined.source, undefined, 'the joined tag is the chain\'s tag; the owner\'s part says where it came from');
  assert.ok(Object.isFrozen(joined)); assert.equal(labels.label(OTHER), joined, 'the joined tag stays the same object');
  assert.equal(labels.label(OTHER, 'address'), joined);
  // A pool id shaped like a wallet is a pool only when a contract is asked about.
  assert.equal(labels.label(POOL, 'contract').name, 'Liquidity pool · Partner Vault');
  assert.equal(labels.label(POOL).name, 'Partner Vault'); assert.equal(labels.label(POOL).source, 'directory');
});

// ---- the tag on the page ----
function fakeReact() {
  const h = (type, props, ...children) => ({type, props: props || {}, children: children.flat()});
  return {createElement: h, Fragment: 'fragment', useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}], useEffect: () => {}, useMemo: fn => fn(), useRef: current => ({current})};
}
const expand = node => {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object') return node;
  if (typeof node.type === 'function') return expand(node.type({...node.props, children: node.children}));
  return {...node, children: node.children.map(expand)};
};
const textOf = node => typeof node === 'string' ? node : node && typeof node === 'object' ? (node.children || []).map(textOf).join('') : '';
async function pageKit(names, {translate = text => text} = {}) {
  const i18n = {t: (text, params) => translate(text, params), observe() {}, locale: () => 'en-US', language: () => 'en'};
  const modules = {'./labels.mjs': labelsModule, './i18n.mjs': {createI18n: () => i18n}};
  const experience = startExperience({api: {validators: async () => [{address: VALIDATOR}], pools: async () => []}, network: 'mainnet', document: null,
    importModule: async path => path in modules ? modules[path] : null, fetch: server(() => response(names)).fetch, deadlineMs: 20});
  await experience.ready;
  for (let turn = 0; turn < 5; turn++) await settle();
  const React = fakeReact(), kit = experience.kit(React);
  return (address, type) => expand(React.createElement(kit.NameTag, type === undefined ? {address} : {address, type}));
}

test('a name tag shows the owner\'s name as text, says who named it, and is never translated', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const tag = await pageKit(directory({address: TREASURY, name: 'Treasury', kind: 'treasury', note: hostile}, {address: VALIDATOR, name: 'Xeris Foundation', kind: 'team'},
    {address: EXCHANGE, name: 'Example Exchange', kind: 'exchange'}), {translate: text => text === 'Named by Xeris' ? 'Von Xeris benannt' : text});
  const treasury = tag(TREASURY);
  assert.equal(treasury.type, 'span'); assert.equal(treasury.props.className, 'name-tag is-treasury is-named');
  assert.equal(treasury.props.title, `Treasury · Von Xeris benannt · ${hostile} · ${TREASURY}`);
  // Who named it is also said inside the tag, out of sight, for touch screens and screen readers that never show a title.
  assert.equal(textOf(treasury), 'Treasury · Von Xeris benannt');
  const hidden = treasury.children.at(-1);
  assert.equal(hidden.props.className, 'site-visually-hidden'); assert.deepEqual(hidden.children, [' · Von Xeris benannt']);
  const name = treasury.children[0];
  assert.equal(name.type, 'span'); assert.equal(name.props.translate, 'no'); assert.deepEqual(name.children, ['Treasury']);
  assert.equal(Object.keys(treasury.props).some(key => /dangerously|html/i.test(key)), false, 'the text is never handed over as markup');
  assert.equal(tag(EXCHANGE).props.title, `Example Exchange · Von Xeris benannt · ${EXCHANGE}`);
  // Beside a validator's own tag: the chain's word stays translatable, the owner's name does not.
  const joined = tag(VALIDATOR);
  assert.equal(textOf(joined), 'Validator\u00A0·\u00A0Xeris Foundation · Von Xeris benannt'); assert.equal(joined.props.className, 'name-tag is-validator is-named');
  assert.equal(joined.children.at(-1).props.className, 'site-visually-hidden');
  assert.equal(joined.children[0], 'Validator'); assert.equal(joined.children[2].props.translate, 'no');
  assert.equal(joined.props.title, `Validator · Xeris Foundation · Von Xeris benannt · ${VALIDATOR}`);
  // A wallet nobody named has no tag, and the chain's own tags keep their old title.
  assert.equal(tag(OTHER), null);
  const plain = await pageKit(directory());
  assert.equal(plain(TREASURY), null);
  assert.deepEqual(plain(VALIDATOR).props, {className: 'name-tag is-validator', title: `Validator · ${VALIDATOR}`});
  // A tag the chain gives is not marked as the owner's.
  assert.equal(textOf(plain(VALIDATOR)), 'Validator');
});

test('a token id never carries a directory name, even one shaped like a named address', async () => {
  const labels = createLabels({api: {...chain, tokens: async () => [{token_id: TREASURY, symbol: 'xFAKE'}]}, fetch: server(() => response(GOOD)).fetch});
  await labels.load();
  assert.equal(labels.label(TREASURY).name, 'Treasury');
  assert.deepEqual(labels.label(TREASURY, 'token'), {name: 'xFAKE', kind: 'token'});
  assert.equal(labels.label(EXCHANGE, 'token'), null);
  // The kit's tag, given a token id the directory also names: no tag at all (the page reads no token
  // registry for tags), so never the owner's name or "Named by Xeris" beside a token.
  const tag = await pageKit(GOOD);
  assert.equal(tag(TREASURY, 'token'), null); assert.equal(tag(EXCHANGE, 'token'), null);
  assert.equal(textOf(tag(TREASURY)), 'Treasury · Named by Xeris', 'the same id read as a wallet keeps its name');
});

test('the site\'s tag sources are the validators and the first page of pools, never the token registry', async () => {
  const calls = [];
  const api = {
    validators: async options => { calls.push(['validators', options]); return [{address: VALIDATOR}]; },
    page: async (kind, options) => { calls.push(['page', kind, options]); return {rows: [{pool_id: POOL}], next: 'p_next', total: 300}; },
    pools: async () => { calls.push(['pools']); throw new Error('the whole list is never read for a tag'); },
    tokens: async () => { calls.push(['tokens']); throw new Error('the token registry is never read for a tag'); },
  };
  const experience = startExperience({api, network: 'mainnet', document: null,
    importModule: async path => path === './labels.mjs' ? labelsModule : null, deadlineMs: 20});
  await experience.ready;
  for (let turn = 0; turn < 5; turn++) await settle();
  // One quiet read of the first page of pools (no cursor), and no read of tokens or of every pool.
  assert.deepEqual(calls.filter(([name]) => name !== 'validators'), [['page', 'pools', {optional: true}]]);
  assert.deepEqual(experience.labels.label(POOL, 'contract'), {name: 'Liquidity pool', kind: 'pool'});
  // An api without page() (an older one) still gives only its first page through pools(); tokens stay unread.
  const older = [];
  const old = startExperience({api: {validators: async () => [], pools: async options => { older.push(['pools', options]); return [{pool_id: POOL}]; },
    tokens: async () => { older.push(['tokens']); return []; }}, network: 'testnet', document: null,
  importModule: async path => path === './labels.mjs' ? labelsModule : null, deadlineMs: 20});
  await old.ready;
  for (let turn = 0; turn < 5; turn++) await settle();
  assert.deepEqual(older, [['pools', {optional: true}]]);
  // In the source too: the object handed to createLabels has no tokens member.
  const {readFile} = await import('node:fs/promises');
  const source = await readFile(new URL('../src/experience.mjs', import.meta.url), 'utf8');
  const sources = source.match(/const tagSources = \{([\s\S]*?)\};\n/);
  assert.ok(sources, 'experience.mjs names its tag sources in one object');
  assert.deepEqual([...sources[1].matchAll(/(?:^|,)\s*(\w+):/g)].map(match => match[1]), ['validators', 'pools']);
  assert.doesNotMatch(sources[1], /tokens/);
});

test('the token id in an instruction and in a transaction sentence asks for a token tag', async () => {
  const {readFile} = await import('node:fs/promises');
  const views = await readFile(new URL('../src/history-views.mjs', import.meta.url), 'utf8');
  assert.match(views, /h\(Identifier,\{value:decoded\.token_id,to:'\/token\/'\+decoded\.token_id,label:'Copy token ID',tag:'token'\}\)/);
  assert.match(views, /h\(K\.NameTag,\{address:value,type:tag==='token'\?'token':null\}\)/);
  assert.match(views, /h\(K\.NameTag,\{address:id,type:part\.type==='token'\?'token':null\}\)/);
});

test('a long name is cut short inside a table or a sentence, and shown whole on the record itself', async () => {
  const {readFile} = await import('node:fs/promises');
  const css = await readFile(new URL('../src/styles/50-views.css', import.meta.url), 'utf8');
  const rule = css.match(/^table \.name-tag,\.tx-party \.name-tag,\.wallet-party-address \.name-tag\{([^}]*)\}/m);
  assert.ok(rule, 'tables, sentences and the party list cap a name tag');
  assert.match(rule[1], /display:inline-block/); assert.match(rule[1], /max-width:16ch/);
  assert.match(rule[1], /overflow:hidden/); assert.match(rule[1], /text-overflow:ellipsis/);
  assert.doesNotMatch(css, /wallet-identity[^{]*\.name-tag\{[^}]*max-width:\d/, 'the record header keeps the whole name');
});

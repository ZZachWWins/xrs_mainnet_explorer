import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHistoryFunction} from '../netlify/functions/history.mjs';
import {createHistoryClient, validateTokenAnswer, validTokenCoverage, tokenSearchText, HistoryError} from '../src/history-client.mjs';

// Stand-in answers shaped as the archive's token routes answer (services/history-index/README.md), with
// synthetic public-looking data only.
const chain = 'xeris-mainnet-v4', generation = 'a'.repeat(64), now = 1_800_000_000_000;
const tip = {slot: 5000, hash: 'b'.repeat(64)};
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let value = bytes.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n), text = '';
  while (value > 0n) { text = ALPHABET[Number(value % 58n)] + text; value /= 58n; }
  const zeros = bytes.findIndex(byte => byte !== 0);
  return '1'.repeat(zeros === -1 ? bytes.length : zeros) + text;
}
const ADDRESS = base58(Uint8Array.from({length: 32}, (_, n) => n + 1));
const OTHER = base58(Uint8Array.from({length: 32}, (_, n) => 90 - n));
const SIGNATURE = base58(Uint8Array.from({length: 64}, (_, n) => 200 - n));
const coverage = (tokens = {wire: {status: 'ready', through_slot: 5000}, mirror: {status: 'ready', swept_through_slot: 4990}, search_mode: 'trigram'}) =>
  ({chain_id: chain, indexed_from: 1, tip: {...tip}, counts: {blocks: 5000, transactions: 40}, gaps: [], list_page_size: 100, block_shard_size: 1000,
    stale: false, revision: 3, ...(tokens === null ? {} : {tokens})});
const registry = (token_id, extra = {}) => ({token_id, symbol: 'MVMNT', name: 'Movement Token', decimals: 9, current_supply: '1000000000000000000',
  max_supply: '1000000000000000000', mint_authority: ADDRESS, mint_policy: 'Standard', created_slot: 1200, read_at_slot: 4990, receivers_confirmed: 4, ...extra});
const innerCursor = before => Buffer.from(JSON.stringify({kind: 'x', address: null, revision: 3, tip_slot: 5000, tip_hash: tip.hash, before})).toString('base64url');
const envelope = (data, extra = {}) => ({generation, coverage: coverage(), data, ...extra});
const move = (slot, position, ix, extra = {}) => ({token_id: 'lp_mvmnt_764612', slot, position, ix, signature: SIGNATURE, kind: 'send', from_addr: ADDRESS,
  to_addr: OTHER, amount_raw: '12500000000', outcome: 'confirmed', block_time_ms: now - 60_000, ...extra});
const event = (slot, position, ix, extra = {}) => ({pool_id: 'xrs-xusdc-mainnet-v1', slot, position, ix, kind: 'swap', amount_in: '5000', side: 'a',
  reserve_a: '35000000000', reserve_b: '35000000', total_lp_shares: '1000000', block_time_ms: now - 120_000, ...extra});
const record = (extra = {}) => ({token: registry('lp_mvmnt_764612'), activity: {first_seen_slot: 1200, last_slot: 4800, sends_confirmed: 10, sends_all: 11,
  mints_confirmed: 1, mint_sum_raw: '1000000000000000000', burns_confirmed: 0, burn_sum_raw: '0', receivers_confirmed: 4},
launch: {contract_id: 'launch_mvmnt', creator: ADDRESS, xrs_collected: '5000000000', target: '10000000000', tokens_remaining: '0', trade_count: 7,
  finalized: true, dex_pool_id: 'pool_mvmnt', description: 'Plain words from the maker.', read_at_slot: 4990},
pools: [{pool_id: 'pool_mvmnt', quote_token: 'xrs_native', quote_side_xrs: '00000000005000000000', read_at_slot: 4990}],
pool_count: 1, pools_complete: true, same_symbol_count: 0, maker_count: 1, created_time_ms: now - 86_400_000, ...extra});
// One good answer for every route, keyed by the archive path the Function asks for.
const answers = () => ({
  '/tokens/receivers': envelope([registry('lp_mvmnt_764612'), registry('xeris_usdc', {receivers_confirmed: 2, symbol: 'xUSDC'})],
    {cursor: innerCursor([2, 'xeris_usdc']), truncated: true, swept_through_slot: 4990, cycle_started_slot: 4000}),
  '/tokens/newest': envelope([registry('lp_mvmnt_764612'), registry('xeris_usdc', {created_slot: null})], {cursor: null, truncated: false}),
  [`/tokens/maker/${ADDRESS}`]: envelope([registry('lp_mvmnt_764612')], {cursor: null, truncated: false}),
  '/tokens/search?q=MVMNT': envelope([registry('lp_mvmnt_764612')], {more: false}),
  '/tokens/meta?ids=lp_mvmnt_764612,xeris_usdc': envelope([{token_id: 'xeris_usdc', symbol: 'xUSDC', name: 'Xeris USD Coin', decimals: 6, read_at_slot: 4990}]),
  '/token/lp_mvmnt_764612': envelope(record()),
  '/token/lp_mvmnt_764612/moves': envelope([move(4800, 2, 1), move(4800, 2, 0), move(4700, 0, 0)],
    {cursor: innerCursor([4700, 0, 0]), truncated: true, counted_through_slot: 5000}),
  '/pool/xrs-xusdc-mainnet-v1/prices': envelope([event(4900, 1, 0), event(4000, 0, 0, {kind: 'pool_created', amount_in: null, side: null})],
    {cursor: null, truncated: false, replay: {status: 'running', through_slot: 5000, waiting_signature: null, stopped_reason: null}}),
  [`/address/${ADDRESS}/tokens`]: envelope([{token_id: 'xeris_usdc', first_slot: 4000, last_slot: 4800, received_moves: 2, moves: 3},
    {token_id: 'lp_mvmnt_764612', first_slot: 1200, last_slot: 1300, received_moves: 1, moves: 1}], {cursor: null, truncated: false, total: 2}),
});
const reply = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {status,
  headers: {'content-type': 'application/json', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': chain, ...headers}});
const CLOUD = 'https://explorer-api.xerisweb.com/history';
function store() {
  const calls = [];
  return {calls, readCurrent: async () => { calls.push('current'); return null; }, readGeneration: async () => { calls.push('generation'); return null; },
    readJSON: async () => { calls.push('json'); return null; }};
}
// A Function over a stand-in archive: `serve(path)` gives the answer for one archive path.
function fn(serve, options = {}) {
  const urls = [], adapter = store();
  const handle = createHistoryFunction({adapter, clock: () => now, edgeCache: true, ...options, fetchImpl: async url => {
    urls.push(url); assert.ok(url.startsWith(CLOUD)); return serve(url.slice(CLOUD.length));
  }});
  return {urls, adapter, handle};
}
const archive = (table = answers()) => path => path === '/coverage' ? reply({generation, coverage: coverage(), data: null})
  : table[path] ? reply(table[path]) : reply({generation, coverage: coverage(), data: null}, 404);
async function call(handle, path) {
  const result = await handle(new Request('https://explorer.example' + path));
  return {status: result.status, headers: result.headers, body: await result.json()};
}

test('the Function forwards every token route to the cloud archive and passes on only checked fields', async () => {
  const {urls, adapter, handle} = fn(archive());
  for (const path of Object.keys(answers())) {
    const result = await call(handle, '/.netlify/functions/history' + path);
    assert.equal(result.status, 200, path);
    assert.equal(result.body.coverage.source, 'cloud', path);
    assert.equal(result.headers.get('cache-control'), 'no-store', path);
    assert.equal(result.headers.get('x-xeris-chain-id'), chain);
  }
  assert.deepEqual(urls, Object.keys(answers()).map(path => CLOUD + path));
  assert.deepEqual(adapter.calls, []);
  // The archive's own cursor is wrapped and bound to the route that gave it.
  const first = await call(handle, '/api/history/tokens/receivers');
  const wrapped = JSON.parse(Buffer.from(first.body.cursor, 'base64url').toString());
  assert.deepEqual(wrapped, {v: 1, source: 'cloud', key: 'tokens/receivers:', cursor: innerCursor([2, 'xeris_usdc'])});
  assert.equal(first.body.truncated, true);
  assert.equal(first.body.swept_through_slot, 4990);
  assert.equal(first.body.cycle_started_slot, 4000);
  const moves = await call(handle, '/api/history/token/lp_mvmnt_764612/moves');
  assert.equal(moves.body.counted_through_slot, 5000);
  assert.deepEqual((await call(handle, '/api/history/pool/xrs-xusdc-mainnet-v1/prices')).body.replay.status, 'running');
  assert.equal((await call(handle, `/api/history/address/${ADDRESS}/tokens`)).body.total, 2);
});

test('a later page goes to the archive with its own cursor only, and a cursor from another route is refused', async () => {
  const {urls, handle} = fn(path => path.startsWith('/tokens/receivers?cursor=')
    ? reply(envelope([registry('zz_token', {receivers_confirmed: 1})], {cursor: null, truncated: false})) : archive()(path));
  const first = await call(handle, '/api/history/tokens/receivers');
  const second = await call(handle, '/api/history/tokens/receivers?cursor=' + first.body.cursor);
  assert.equal(second.status, 200);
  assert.equal(urls.at(-1), CLOUD + '/tokens/receivers?cursor=' + innerCursor([2, 'xeris_usdc']));
  assert.equal(second.body.cursor, null);
  const reads = urls.length;
  const wrap = (key, cursor, source = 'cloud') => Buffer.from(JSON.stringify({v: 1, source, key, cursor})).toString('base64url');
  for (const cursor of [
    wrap('tokens/newest:', innerCursor([2, 'xeris_usdc'])), // another order
    wrap('tokens/receivers:', innerCursor([2, 'xeris_usdc']), 'blobs'), // the stored snapshot holds no token tables
    wrap('tokens/receivers:', innerCursor([4700, 0, 0])), // another order's keys
    wrap('tokens/receivers:', innerCursor([2, 'xeris\u0007usdc'])), // an ID with a control character, which the archive never lists
    wrap('tokens/receivers:', innerCursor([2, 'x'.repeat(129)])), // an ID longer than any listed one
    wrap('tokens/receivers:', innerCursor([2, 'xeris_usdé'])), // a letter outside ASCII
    wrap('tokens/receivers:', Buffer.from('{"before":[1,"a"]}').toString('base64url')), // not the archive's cursor
    wrap('tokens/receivers:', 'not-base64-json'),
    'bad!cursor',
  ]) assert.equal((await call(handle, '/api/history/tokens/receivers?cursor=' + cursor)).status, 400, cursor);
  const movesCursor = (await call(handle, '/api/history/token/lp_mvmnt_764612/moves')).body.cursor;
  assert.equal((await call(handle, '/api/history/token/xeris_usdc/moves?cursor=' + movesCursor)).status, 400, 'a cursor of another token');
  assert.equal(urls.length, reads + 1);
});

test('identifiers, q, ids and query keys are checked before anything is read', async () => {
  const {urls, adapter, handle} = fn(archive());
  const long = 'a'.repeat(129);
  for (const path of [
    '/api/history/token/' + long, '/api/history/token/bad.id', '/api/history/token/a%20b', '/api/history/token/x?cursor=abc',
    '/api/history/token/lp_mvmnt_764612/moves?limit=100',
    '/api/history/pool/' + long + '/prices', '/api/history/tokens/maker/' + ADDRESS.slice(0, -1), '/api/history/tokens/maker/xeris_usdc',
    '/api/history/address/' + '1'.repeat(44) + '/tokens', '/api/history/address/xeris_usdc/tokens',
    '/api/history/tokens/receivers?sort=newest', '/api/history/tokens/newest?cursor=a&cursor=b',
    '/api/history/tokens/search', '/api/history/tokens/search?q=', '/api/history/tokens/search?q=a&q=b', '/api/history/tokens/search?q=' + 'a'.repeat(65),
    '/api/history/tokens/search?q=%24MVMNT', '/api/history/tokens/search?q=a%2Fb', '/api/history/tokens/search?q=%20%20', '/api/history/tokens/search?q=MVMNT&cursor=a',
    '/api/history/tokens/search?q=https%3A%2F%2Fexample.com', '/api/history/tokens/search?q=%F0%9F%9A%80',
    // Not yet in its searched form (full-width letters, an outer space, a mark on nothing): the
    // browser client never sends these, and taking them would give one search two addresses.
    '/api/history/tokens/search?q=%EF%BC%B8%EF%BC%B2%EF%BC%B3', '/api/history/tokens/search?q=%20MVMNT',
    '/api/history/tokens/search?q=MVMNT%E3%80%80', '/api/history/tokens/search?q=%CC%81a', '/api/history/tokens/search?q=---',
    '/api/history/tokens/search?q=' + encodeURIComponent('a'.repeat(1025)),
    '/api/history/tokens/meta', '/api/history/tokens/meta?ids=', '/api/history/tokens/meta?ids=a,,b', '/api/history/tokens/meta?ids=a,a',
    '/api/history/tokens/meta?ids=' + Array.from({length: 26}, (_, n) => 't' + n).join(','), '/api/history/tokens/meta?ids=a%20b',
    '/api/history/tokens/meta?ids=' + Array.from({length: 9}, (_, n) => String(n).repeat(128)).join(','),
  ]) assert.equal((await call(handle, path)).status, 400, path);
  for (const path of ['/api/history/tokens', '/api/history/token/lp_mvmnt_764612/holders', '/api/history/tokens/maker'])
    assert.equal((await call(handle, path)).status, 404, path);
  assert.deepEqual(urls, []);
  assert.deepEqual(adapter.calls, []);
  // Letters and digits of any script with their marks, spaces, "_" and "-" are taken, already in
  // their searched form; the archive gets them in the one spelling.
  for (const [q, sent] of [['ペペ', encodeURIComponent('ペペ')], ['XRS', 'XRS'], ['Wrapped XRS', 'Wrapped+XRS'], ['x_usdc-2', 'x_usdc-2'],
    ['नमस्ते', encodeURIComponent('नमस्ते')], ['שָׁלוֹם', encodeURIComponent('שָׁלוֹם')]]) {
    const before = urls.length;
    assert.notEqual((await call(handle, '/api/history/tokens/search?q=' + encodeURIComponent(q))).status, 400, q);
    assert.equal(urls[before], CLOUD + '/tokens/search?q=' + sent, q);
  }
});

test('an answer of the wrong shape is unavailable, never passed on, and the stored snapshot is not read', async () => {
  const cases = {
    'unknown row key': ['/tokens/newest', body => { body.data[0].price = '1'; }],
    'name too long': ['/tokens/newest', body => { body.data[0].name = 'n'.repeat(65); }],
    'symbol too long': ['/tokens/newest', body => { body.data[0].symbol = 's'.repeat(21); }],
    'amount as a number': ['/tokens/newest', body => { body.data[0].current_supply = 5; }],
    'amount past u64': ['/tokens/newest', body => { body.data[0].current_supply = '18446744073709551616'; }],
    'amount with a leading zero': ['/tokens/newest', body => { body.data[0].max_supply = '05'; }],
    'ID outside the pattern': ['/tokens/newest', body => { body.data[0].token_id = 'xeris usdc'; }],
    'newest out of order': ['/tokens/newest', body => { body.data.reverse(); }],
    'row repeated': ['/tokens/receivers', body => { body.data[1] = body.data[0]; }],
    'receivers out of order': ['/tokens/receivers', body => { body.data[1].receivers_confirmed = 9; }],
    'page too long': ['/tokens/receivers', body => { body.data = Array.from({length: 26}, (_, n) => registry('t' + n, {receivers_confirmed: 1})); }],
    'truncated without a cursor': ['/tokens/receivers', body => { body.cursor = null; }],
    'cursor and next both': ['/tokens/receivers', body => { body.next = null; }],
    'cursor not the archive\'s': ['/tokens/receivers', body => { body.cursor = 'abc'; body.truncated = true; }],
    'cursor on a search': ['/tokens/search?q=MVMNT', body => { body.cursor = innerCursor([1, 'a']); }],
    'more as text': ['/tokens/search?q=MVMNT', body => { body.more = 'true'; }],
    'meta row not asked for': ['/tokens/meta?ids=lp_mvmnt_764612,xeris_usdc', body => { body.data[0].token_id = 'xrs_native'; }],
    'meta extra key': ['/tokens/meta?ids=lp_mvmnt_764612,xeris_usdc', body => { body.data[0].current_supply = '1'; }],
    'record for another token': ['/token/lp_mvmnt_764612', body => { body.data.token.token_id = 'xeris_usdc'; }],
    'record unknown key': ['/token/lp_mvmnt_764612', body => { body.data.holders = 5; }],
    'same symbol past its cap': ['/token/lp_mvmnt_764612', body => { body.data.same_symbol_count = 1002; }],
    'pools complete as text': ['/token/lp_mvmnt_764612', body => { body.data.pools_complete = 'yes'; }],
    'more pools than counted': ['/token/lp_mvmnt_764612', body => { body.data.pool_count = 0; }],
    'pools smallest first': ['/token/lp_mvmnt_764612', body => { body.data.pools.push({pool_id: 'pool_b', quote_token: 'xrs_native', quote_side_xrs: '00000000009000000000'}); body.data.pool_count = 2; }],
    'description too long': ['/token/lp_mvmnt_764612', body => { body.data.launch.description = 'd'.repeat(281); }],
    'activity sum as a number': ['/token/lp_mvmnt_764612', body => { body.data.activity.mint_sum_raw = 1; }],
    'move kind': ['/token/lp_mvmnt_764612/moves', body => { body.data[0].kind = 'transfer'; }],
    'move outcome': ['/token/lp_mvmnt_764612/moves', body => { body.data[0].outcome = 'partial'; }],
    'move of another token': ['/token/lp_mvmnt_764612/moves', body => { body.data[0].token_id = 'xeris_usdc'; }],
    'move above the tip': ['/token/lp_mvmnt_764612/moves', body => { body.data[0].slot = 5001; }],
    'moves oldest first': ['/token/lp_mvmnt_764612/moves', body => { body.data.reverse(); }],
    'move signature': ['/token/lp_mvmnt_764612/moves', body => { body.data[0].signature = ADDRESS; }],
    'prices of another pool': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.data[0].pool_id = 'pool_mvmnt'; }],
    'prices event kind': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.data[0].kind = 'remove'; }],
    'replay status': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.replay.status = 'done'; }],
    'prices page too long': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.data = Array.from({length: 501}, (_, n) => event(4900 - n, 0, 0)); }],
    'wallet row of another wallet': [`/address/${ADDRESS}/tokens`, body => { body.data[0].address = OTHER; }],
    'wallet total past its cap': [`/address/${ADDRESS}/tokens`, body => { body.total = 1002; }],
    'wallet total below the page': [`/address/${ADDRESS}/tokens`, body => { body.total = 1; }],
    'wallet page too long': [`/address/${ADDRESS}/tokens`, body => { body.data = Array.from({length: 11}, (_, n) => ({token_id: 't' + n, first_slot: 10, last_slot: 10})); body.total = 11; }],
    'wallet first after last': [`/address/${ADDRESS}/tokens`, body => { body.data[0].first_slot = 4900; }],
    'coverage of another chain': ['/tokens/newest', body => { body.coverage.chain_id = 'xeris-testnet'; }],
    'no data': ['/tokens/newest', body => { body.data = null; }],
  };
  for (const [name, [path, change]] of Object.entries(cases)) {
    const table = answers(); change(table[path]);
    const {adapter, handle} = fn(archive(table));
    const result = await call(handle, '/api/history' + path);
    assert.equal(result.status, 503, name);
    assert.equal(result.body.error.code, 'archive_unavailable', name);
    assert.equal(result.body.data, undefined, name);
    assert.equal(result.headers.get('netlify-cdn-cache-control'), null, name);
    assert.deepEqual(adapter.calls, [], name);
  }
});

test('a token table still being counted is relayed as not_ready with its progress and the wait asked for', async () => {
  const progress = {status: 'building', complete_through_slot: 20000, tip_slot: 191809, swept_tokens: 1200, registry_count: 64000};
  const notReady = (extra = {}) => ({generation, coverage: coverage(), data: null, progress, error: {code: 'not_ready', message: 'Not ready.'}, ...extra});
  for (const [retry, sent] of [['20', '20'], [null, '2'], ['900', '30']]) {
    const {adapter, handle} = fn(() => reply(notReady(), 503, retry ? {'retry-after': retry} : {}));
    const result = await call(handle, '/api/history/tokens/newest');
    assert.equal(result.status, 503);
    assert.deepEqual(result.body, {generation: null, coverage: null, error: {code: 'not_ready', message: 'This part of the archive is still being counted.'}, progress});
    assert.equal(result.headers.get('retry-after'), sent);
    assert.equal(result.headers.get('netlify-cdn-cache-control'), null);
    assert.deepEqual(adapter.calls, []);
  }
  // Other 503s keep today's behaviour: unavailable, with the wait, and no progress passed on.
  for (const body of [notReady({progress: {...progress, status: 'Building!'}}), notReady({progress: {...progress, extra: 1}}), {error: 'Archive busy'},
    notReady({error: {code: 'archive_unavailable'}})]) {
    const {handle} = fn(() => reply(body, 503, {'retry-after': '5'}));
    const result = await call(handle, '/api/history/token/lp_mvmnt_764612');
    assert.equal(result.status, 503);
    assert.equal(result.body.error.code, 'archive_unavailable');
    assert.equal(result.body.progress, undefined);
    assert.equal(result.headers.get('retry-after'), '5');
  }
  // A not_ready answer from another chain is not relayed.
  const {handle} = fn(() => reply(notReady(), 503, {'x-xeris-chain-id': 'xeris-testnet'}));
  assert.equal((await call(handle, '/api/history/tokens/newest')).body.error.code, 'archive_unavailable');
});

test('an archive older than its token routes is relayed as not_deployed; a token it does not hold is not found', async () => {
  const {adapter, handle} = fn(path => path.startsWith('/token/') ? reply({generation, coverage: coverage(), data: null}, 404)
    : reply({error: 'Unknown history endpoint'}, 404));
  const old = await call(handle, '/api/history/tokens/newest');
  assert.equal(old.status, 404);
  assert.deepEqual(old.body, {generation: null, coverage: null, error: {code: 'not_deployed', message: 'The archive does not serve this route yet.'}});
  const missing = await call(handle, '/api/history/token/nothing_here');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'not_found');
  assert.equal(missing.body.coverage.source, 'cloud');
  assert.equal(missing.headers.get('netlify-cdn-cache-control'), null);
  assert.deepEqual(adapter.calls, []);
});

test('the CDN may share the listed first pages, a pool\'s first prices page among them, for 15 seconds; every other answer stays no-store', async () => {
  const {handle} = fn(path => path.startsWith('/tokens/search?q=') ? reply(envelope([], {more: false})) : archive()(path));
  const shared = ['/api/history/tokens/receivers', '/api/history/tokens/newest', `/api/history/tokens/maker/${ADDRESS}`, '/api/history/token/lp_mvmnt_764612',
    '/api/history/token/lp_mvmnt_764612/moves', '/api/history/pool/xrs-xusdc-mainnet-v1/prices', '/api/history/tokens/search?q=MVMNT', '/.netlify/functions/history/tokens/search?q=Wrapped+XRS',
    '/api/history/tokens/search?q=%E3%83%9A%E3%83%9A', '/api/history/tokens/search?' + new URLSearchParams({q: 'नमस्ते'})];
  for (const path of shared) {
    const result = await call(handle, path);
    assert.equal(result.status, 200, path);
    assert.equal(result.headers.get('netlify-cdn-cache-control'), 'public, s-maxage=15', path);
    assert.equal(result.headers.get('netlify-vary'), 'query', path);
    assert.equal(result.headers.get('cache-control'), 'no-store', path);
  }
  const first = await call(handle, '/api/history/tokens/receivers');
  const moves = await call(handle, '/api/history/token/lp_mvmnt_764612/moves');
  const notShared = ['/api/history/tokens/meta?ids=lp_mvmnt_764612,xeris_usdc',
    `/api/history/address/${ADDRESS}/tokens`, '/api/history/coverage',
    '/api/history/tokens/receivers?cursor=' + first.body.cursor, '/api/history/token/lp_mvmnt_764612/moves?cursor=' + moves.body.cursor,
    // Not yet in its one shared spelling: answered, but not shared, so no second copy of a search is kept.
    '/api/history/tokens/search?q=Wrapped%20XRS', '/api/history/tokens/search?q=%4DVMNT'];
  for (const path of notShared) {
    const result = await call(handle, path);
    assert.ok([200, 404].includes(result.status), path);
    assert.equal(result.headers.get('netlify-cdn-cache-control'), null, path);
    assert.equal(result.headers.get('cache-control'), 'no-store', path);
  }
  // A later prices page, a pool the archive does not hold, a table still being counted and an archive that is down
  // are never shared.
  const table = answers(), prices = table['/pool/xrs-xusdc-mainnet-v1/prices'];
  Object.assign(prices, {cursor: innerCursor([4000, 0, 0]), truncated: true});
  const paged = fn(archive(table));
  const firstPrices = await call(paged.handle, '/api/history/pool/xrs-xusdc-mainnet-v1/prices');
  assert.equal(firstPrices.headers.get('netlify-cdn-cache-control'), 'public, s-maxage=15');
  assert.equal(typeof firstPrices.body.cursor, 'string');
  const later = await call(paged.handle, '/api/history/pool/xrs-xusdc-mainnet-v1/prices?cursor=' + firstPrices.body.cursor);
  assert.equal(later.headers.get('netlify-cdn-cache-control'), null, 'a later prices page');
  const progress = {status: 'building', complete_through_slot: 4000, tip_slot: 5000, swept_tokens: 3, registry_count: 2};
  for (const [label, serve] of [
    ['not held', path => path === '/coverage' ? archive()(path) : reply({generation, coverage: coverage(), data: null}, 404)],
    ['not ready', () => reply({generation, coverage: coverage(), data: null, progress, error: {code: 'not_ready'}}, 503, {'retry-after': '5'})],
    ['down', () => reply({error: 'Archive busy'}, 503)],
    ['wrong shape', () => reply({...prices, replay: {status: 'done'}})]]) {
    const result = await call(fn(serve).handle, '/api/history/pool/xrs-xusdc-mainnet-v1/prices');
    assert.notEqual(result.status, 200, label);
    assert.equal(result.headers.get('netlify-cdn-cache-control'), null, label);
    assert.equal(result.headers.get('cache-control'), 'no-store', label);
  }
  // The site owner's switch turns sharing off.
  const off = fn(archive(), {edgeCache: false});
  assert.equal((await call(off.handle, '/api/history/tokens/newest')).headers.get('netlify-cdn-cache-control'), null);
});

test('a token route never reads the stored snapshot, even with the cloud archive down', async () => {
  for (const fetchImpl of [async () => { throw Error('offline fixture'); }, async () => new Response('<html>SPA</html>', {headers: {'content-type': 'text/html'}}),
    async () => reply({error: 'Archive busy'}, 429, {'retry-after': '3'}), async () => reply({generation, coverage: coverage(), data: []}, 410)]) {
    const adapter = store(), handle = createHistoryFunction({adapter, fetchImpl, clock: () => now});
    for (const path of Object.keys(answers())) {
      const result = await call(handle, '/api/history' + path);
      assert.ok([503, 410].includes(result.status), path);
    }
    assert.deepEqual(adapter.calls, []);
  }
});

// The stored copy's newest block, made this very moment: an old copy, or one of unknown age, is no answer.
const storedTip = clock => ({readJSON: async () => ({data: {[coverage().tip.slot]: {poh_timestamp: clock()}}})});

test('a token route never falls back to the stored snapshot, even one that would answer it', async () => {
  // A stored snapshot that answers every path, so a fallback would show.
  const asked = [];
  const snapshot = async request => { asked.push(new URL(request.url).pathname); return reply({generation, coverage: coverage(), data: []}); };
  for (const fetchImpl of [async () => { throw Error('offline fixture'); }, async () => reply({error: 'Archive busy'}, 503, {'retry-after': '3'})]) {
    const handle = createHistoryFunction({adapter: storedTip(() => now), snapshot, fetchImpl, clock: () => now});
    for (const path of Object.keys(answers())) assert.equal((await call(handle, '/api/history' + path)).status, 503, path);
    // Other routes still fall back, which shows the stand-in is reached.
    assert.equal((await call(handle, '/api/history/blocks')).status, 200);
  }
  assert.deepEqual(asked, ['/api/history/blocks', '/api/history/blocks']);
});

test('a coverage part about tokens that cannot be trusted is dropped, so the browser asks no token route', async () => {
  for (const tokens of [{wire: 'ready'}, {wire: {status: 'Ready!'}, mirror: 'ready'}, {wire: 'ready', mirror: 'ready', extra: 1}, 'ready',
    {wire: {status: 'ready', note: 'free text here'}, mirror: 'ready'}]) {
    const {handle} = fn(() => reply({generation, coverage: coverage(tokens), data: null}));
    const result = await call(handle, '/api/history/coverage');
    assert.equal(result.status, 200);
    assert.equal(result.body.coverage.tokens, undefined, JSON.stringify(tokens));
    assert.equal(validTokenCoverage(tokens), false);
  }
  const {handle} = fn(() => reply({generation, coverage: coverage(), data: null}));
  assert.deepEqual((await call(handle, '/api/history/coverage')).body.coverage.tokens, coverage().tokens);
});

const ANCHORS = {status: 'ready', bound: 3, derived: 2, confirmed: 2, unprovable: 0, h1_differs: 1, disagreements: 0, diverged: 0, lost: null};
const withAnchors = anchors => ({wire: {status: 'ready', through_slot: 5000, routes: 2}, mirror: {status: 'ready', swept_through_slot: 4990},
  search_mode: 'trigram', anchors});

test('coverage with the pool anchor counts keeps its token part, and the new routes stay on', async () => {
  assert.equal(validTokenCoverage(withAnchors(ANCHORS)), true);
  assert.equal(validTokenCoverage(withAnchors({status: 'starting'})), true);
  const {handle} = fn(() => reply({generation, coverage: coverage(withAnchors(ANCHORS)), data: null}));
  assert.deepEqual((await call(handle, '/api/history/coverage')).body.coverage.tokens, withAnchors(ANCHORS));
  const {client} = browser(path => path === '/coverage' ? reply({generation, coverage: coverage(withAnchors(ANCHORS)), data: null}) : archive4()(path));
  assert.equal(await client.tokenRoutesAvailable(), true);
  assert.equal(await client.servesLaunchDayRoutes(), true);
});

test('anchor counts of the wrong shape are dropped on their own; the rest of the token part is kept', async () => {
  for (const anchors of [null, 'ready', [], {bound: 3}, {status: 'Ready!'}, {...ANCHORS, bound: -1}, {...ANCHORS, lost: '2'}, {...ANCHORS, bound: 1.5},
    {...ANCHORS, note: 1}, {...ANCHORS, status: 3}]) {
    assert.equal(validTokenCoverage(withAnchors(anchors)), false, JSON.stringify(anchors));
    const {handle} = fn(() => reply({generation, coverage: coverage(withAnchors(anchors)), data: null}));
    const {anchors: dropped, ...rest} = withAnchors(anchors);
    assert.deepEqual((await call(handle, '/api/history/coverage')).body.coverage.tokens, rest, JSON.stringify(anchors));
    const {client} = browser(path => path === '/coverage' ? reply({generation, coverage: coverage(withAnchors(anchors)), data: null}) : archive4()(path));
    assert.equal(await client.servesLaunchDayRoutes(), true, JSON.stringify(anchors));
  }
  // A token part that is wrong apart from its anchors is still dropped whole.
  const bad = {...withAnchors(ANCHORS), wire: 'Ready!'};
  const {handle} = fn(() => reply({generation, coverage: coverage(bad), data: null}));
  assert.equal((await call(handle, '/api/history/coverage')).body.coverage.tokens, undefined);
});

test('a token record with its registry fields at the top of data is passed on in the nested form', async () => {
  const {token, ...rest} = record();
  const table = answers(); table['/token/lp_mvmnt_764612'] = envelope({...token, ...rest});
  const {handle} = fn(archive(table));
  const result = await call(handle, '/api/history/token/lp_mvmnt_764612');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.data, record());
});

test('the search text rule: loose (the browser) turns text into its searched form, NFKC first, then outer white space and one leading $ dropped; strict (the Function) takes only text already in that form', () => {
  assert.equal(tokenSearchText('$MVMNT', {loose: true}), 'MVMNT');
  // NFKC runs before the "$" is dropped: a full-width dollar becomes "$" and goes too.
  assert.equal(tokenSearchText('\uFF04PEPE', {loose: true}), 'PEPE');
  assert.equal(tokenSearchText(' $ PEPE ', {loose: true}), 'PEPE');
  assert.equal(tokenSearchText('\uFF04PEPE'), null);
  assert.equal(tokenSearchText('  ＸＲＳ  ', {loose: true}), 'XRS');
  assert.equal(tokenSearchText('ﾍﾟﾍﾟ', {loose: true}), 'ペペ');
  // Not loose (the Function): only text already in its searched form, never changed.
  for (const notYet of ['$MVMNT', ' MVMNT', 'ﾍﾟﾍﾟ', 'ＸＲＳ', 'á']) assert.equal(tokenSearchText(notYet), null, notYet);
  assert.equal(tokenSearchText('a'.repeat(64)), 'a'.repeat(64));
  assert.equal(tokenSearchText('ペペ'), 'ペペ');
  for (const refused of ['', ' ', '--', 'a'.repeat(65), 'a/b', 'a.b', '🚀', '\ud800', 'x\u0000', null, 42]) assert.equal(tokenSearchText(refused, {loose: true}), null, String(refused));
});

test('the archive client and the Function follow the shared name-search cases', async () => {
  const {vectors} = JSON.parse(readFileSync(new URL('../services/history-index/token_search.json', import.meta.url), 'utf8'));
  assert.equal(vectors.length, 37);
  const {handle, urls} = fn(path => path.startsWith('/tokens/search?q=') ? reply(envelope([], {more: false})) : archive()(path));
  for (const {in: text, out} of vectors) {
    const label = JSON.stringify(text);
    assert.equal(tokenSearchText(text, {loose: true}), out, label);
    // The Function takes a text exactly when it is already its own searched form, and shares it
    // in the one spelling the browser client writes.
    assert.equal(tokenSearchText(text), out === text ? text : null, label);
    const before = urls.length;
    const answer = await call(handle, '/api/history/tokens/search?' + new URLSearchParams({q: text}));
    if (out === text) {
      assert.equal(answer.status, 200, label);
      assert.equal(answer.headers.get('netlify-cdn-cache-control'), 'public, s-maxage=15', label);
      assert.equal(urls[before], CLOUD + '/tokens/search?' + new URLSearchParams({q: out}), label);
    } else {
      assert.equal(answer.status, 400, label);
      assert.equal(urls.length, before, label);
    }
  }
  // What the browser client sends for each is what the Function takes and shares.
  const {client, asked} = browser(path => path.startsWith('/tokens/search') ? reply(envelope([], {more: false})) : archive()(path));
  for (const {in: text, out} of vectors) {
    const before = asked.length;
    const answer = await client.tokenSearch(text);
    if (out === null) { assert.equal(answer, null, JSON.stringify(text)); continue; }
    assert.deepEqual(answer.data, [], JSON.stringify(text));
    const path = asked.slice(before).find(item => item.startsWith('/tokens/search'));
    assert.equal(path, '/tokens/search?' + new URLSearchParams({q: out}), JSON.stringify(text));
  }
});

test('names written with marks on their letters (Hindi, Thai, Hebrew) can be searched; a mark on its own cannot', async () => {
  for (const name of ['नमस्ते', 'สวัสดี', 'שָׁלוֹם', 'ไทย', 'Café', 'e\u0301x']) assert.equal(tokenSearchText(name, {loose: true}), name.normalize('NFKC'), name);
  // A mark must follow a letter, a digit or another mark; enclosing marks are not letters.
  for (const refused of ['\u0301a', 'a \u0301', 'a-\u093f', 'a\u20dd', '\u0e31']) assert.equal(tokenSearchText(refused, {loose: true}), null, JSON.stringify(refused));
  // The Hindi visitor's search reaches the archive, and the Function passes it on.
  const {client, asked} = browser(path => path.startsWith('/tokens/search') ? reply(envelope([], {more: false})) : archive()(path));
  assert.deepEqual((await client.tokenSearch('नमस्ते')).data, []);
  assert.deepEqual(asked, ['/coverage', '/tokens/search?' + new URLSearchParams({q: 'नमस्ते'})]);
});

test('the validator returns a clean copy and refuses rows that only look right', () => {
  const body = answers()['/tokens/receivers'];
  const clean = validateTokenAnswer('tokens/receivers', {...body, extra_field: 'dropped'});
  assert.equal(clean.extra_field, undefined);
  assert.equal(clean.cursor, body.cursor);
  assert.equal(clean.truncated, true);
  // The archive may call its continuation `next`; it is passed on as `cursor`.
  const {cursor, ...rest} = body;
  assert.equal(validateTokenAnswer('tokens/receivers', {...rest, next: cursor}).cursor, cursor);
  assert.throws(() => validateTokenAnswer('tokens/unknown', body), error => error instanceof HistoryError && error.code === 'INVALID_ARCHIVE');
  const lone = structuredClone(body); lone.data[0].name = 'bad \ud800 text';
  assert.throws(() => validateTokenAnswer('tokens/receivers', lone), error => error.code === 'INVALID_ARCHIVE');
});

// ---- The browser client ----
// A client whose requests go through the real Function to a stand-in archive.
function browser(serve, {network = 'mainnet', storage = null, clock = () => now} = {}) {
  const asked = [], {handle, urls} = fn(serve);
  const client = createHistoryClient(network, {cacheStorage: storage, now: clock, fetchImpl: async path => {
    asked.push(path.replace('/.netlify/functions/history', '')); return handle(new Request('https://explorer.example' + path));
  }});
  return {client, asked, urls};
}
const tokenMethods = client => [client.tokensByReceivers(), client.tokensNewest(), client.tokensByMaker(ADDRESS), client.tokenSearch('MVMNT'),
  client.tokenMeta(['xeris_usdc', 'lp_mvmnt_764612']), client.tokenRecord('lp_mvmnt_764612'), client.tokenMoves('lp_mvmnt_764612'),
  client.poolPrices('xrs-xusdc-mainnet-v1'), client.addressTokens(ADDRESS)];
const withoutTokens = path => path === '/coverage' ? reply({generation, coverage: coverage(null), data: null}) : archive()(path);

test('while coverage has no tokens part, every token method is null after one coverage read and nothing else', async () => {
  const {client, asked} = browser(withoutTokens);
  assert.deepEqual(await Promise.all(tokenMethods(client)), Array(9).fill(null));
  assert.deepEqual(await Promise.all(tokenMethods(client)), Array(9).fill(null));
  assert.equal(await client.tokenRoutesAvailable(), false);
  assert.deepEqual(asked, ['/coverage']);
  // A coverage read the page already made settles it too: no second coverage read.
  const other = browser(withoutTokens);
  assert.equal((await other.client.readiness()).ready, true);
  assert.deepEqual(await Promise.all(tokenMethods(other.client)), Array(9).fill(null));
  assert.deepEqual(other.asked, ['/coverage']);
});

test('a page that starts the history section and a token section together reads coverage once', async () => {
  const {client, asked} = browser(archive());
  const [ready, newest] = await Promise.all([client.readiness(), client.tokensNewest()]);
  assert.equal(ready.ready, true);
  assert.equal(newest.data.length, 2);
  assert.deepEqual(asked, ['/coverage', '/tokens/newest']);
  // Started the other way round, too; and a failed read is shared the same way.
  const other = browser(archive());
  await Promise.all([other.client.tokenRecord('lp_mvmnt_764612'), other.client.readiness(), other.client.tokenSearch('MVMNT')]);
  assert.deepEqual(other.asked.filter(path => path === '/coverage'), ['/coverage']);
  const down = browser(() => reply({error: 'down'}, 500));
  const [notReady, none] = await Promise.all([down.client.readiness(), down.client.tokensNewest()]);
  assert.equal(notReady.ready, false);
  assert.equal(none, null);
  assert.deepEqual(down.asked, ['/coverage']);
});

test('Testnet never asks: every token method is null at once', async () => {
  const {client, asked} = browser(archive(), {network: 'testnet'});
  assert.deepEqual(await Promise.all(tokenMethods(client)), Array(9).fill(null));
  assert.equal(await client.tokenRoutesAvailable(), false);
  assert.deepEqual(asked, []);
});

test('with token routes served, each method resolves to data, next and coverage', async () => {
  const {client, asked} = browser(archive());
  const [receivers, newest, maker, search, meta, held, moves, prices, wallet] = await Promise.all(tokenMethods(client));
  assert.deepEqual(receivers.data.map(row => row.token_id), ['lp_mvmnt_764612', 'xeris_usdc']);
  assert.equal(typeof receivers.next, 'string');
  assert.equal(receivers.coverage.chain_id, chain);
  assert.equal(receivers.swept_through_slot, 4990);
  assert.equal(newest.next, null);
  assert.equal(maker.data.length, 1);
  assert.equal(search.more, false);
  assert.deepEqual(meta.data.map(row => row.symbol), ['xUSDC']);
  assert.equal(held.data.token.token_id, 'lp_mvmnt_764612');
  assert.equal(held.data.pools_complete, true);
  assert.equal(moves.counted_through_slot, 5000);
  assert.equal(prices.replay.status, 'running');
  assert.equal(wallet.total, 2);
  assert.equal(await client.tokenRoutesAvailable(), true);
  assert.equal(asked.filter(path => path === '/coverage').length, 1);
  // The next page goes with the cursor the first page gave.
  await client.tokensByReceivers(receivers.next);
  assert.equal(asked.at(-1), '/tokens/receivers?cursor=' + receivers.next);
});

test('an archive older than its token routes makes every method null, and it is not asked again in the visit', async () => {
  let reads = 0;
  const {client, asked} = browser(path => { reads++; return path === '/coverage' ? reply({generation, coverage: coverage(), data: null}) : reply({error: 'Unknown history endpoint'}, 404); });
  assert.equal(await client.tokensNewest(), null);
  const after = reads;
  assert.deepEqual(await Promise.all(tokenMethods(client)), Array(9).fill(null));
  assert.equal(await client.tokenRoutesAvailable(), false);
  assert.equal(reads, after);
  assert.deepEqual(asked, ['/coverage', '/tokens/newest']);
});

// The archive deployed today checks query keys before it matches the path (only `q` on
// /history/search, else only `cursor`), so a search or a names read is refused as a plain 503
// there, not as an unknown endpoint. Copied from its dispatch() here.
const olderArchive = path => {
  const url = new URL('https://x.invalid' + path), allowed = url.pathname === '/search' ? ['q'] : ['cursor'];
  if (path === '/coverage') return reply({generation, coverage: coverage(), data: null});
  if ([...url.searchParams.keys()].some(key => !allowed.includes(key))) return reply({error: 'Archive request unavailable'}, 503, {'retry-after': '2'});
  return reply({error: 'Unknown history endpoint'}, 404);
};
test('on the archive deployed today, search and names are unavailable; only a path-only route teaches not_deployed', async () => {
  const {handle} = fn(olderArchive);
  for (const path of ['/tokens/search?q=MVMNT', '/tokens/meta?ids=xeris_usdc']) {
    const result = await call(handle, '/api/history' + path);
    assert.equal(result.status, 503, path);
    assert.equal(result.body.error.code, 'archive_unavailable', path);
    assert.equal(result.headers.get('retry-after'), '2', path);
  }
  for (const path of ['/tokens/newest', '/token/lp_mvmnt_764612', '/tokens/receivers?cursor=' + Buffer.from(JSON.stringify({v: 1, source: 'cloud', key: 'tokens/receivers:', cursor: innerCursor([2, 'xeris_usdc'])})).toString('base64url')])
    assert.equal((await call(handle, '/api/history' + path)).body.error.code, 'not_deployed', path);
  // In the browser: a search is null (the page says search is not available), asked again only after the wait;
  // once a path-only route has answered not_deployed, nothing more is asked in the visit.
  let clock = now;
  const {client, asked} = browser(olderArchive, {clock: () => clock});
  assert.equal(await client.tokenSearch('MVMNT'), null);
  assert.equal(await client.tokenSearch('MVMNT'), null);
  assert.deepEqual(asked, ['/coverage', '/tokens/search?q=MVMNT']);
  assert.equal(await client.tokenRoutesAvailable(), true);
  assert.equal(await client.tokenRecord('lp_mvmnt_764612'), null);
  assert.equal(await client.tokenRoutesAvailable(), false);
  clock += 10_000;
  assert.deepEqual(await Promise.all(tokenMethods(client)), Array(9).fill(null));
  assert.deepEqual(asked, ['/coverage', '/tokens/search?q=MVMNT', '/token/lp_mvmnt_764612']);
});

test('a table still being counted gives notReady with how far it has come, and is not asked again before the wait', async () => {
  let clock = now, reads = 0;
  const progress = {status: 'building', complete_through_slot: 4000, tip_slot: 5000, swept_tokens: 3, registry_count: 2};
  const {client} = browser(path => { if (path === '/coverage') return reply({generation, coverage: coverage(), data: null}); reads++;
    return reply({generation, coverage: coverage(), data: null, progress, error: {code: 'not_ready'}}, 503, {'retry-after': '10'}); }, {clock: () => clock});
  assert.deepEqual(await client.tokenRecord('lp_mvmnt_764612'), {notReady: {through: 4000, tip: 5000}});
  assert.deepEqual(await client.tokenRecord('lp_mvmnt_764612'), {notReady: {through: 4000, tip: 5000}});
  assert.equal(reads, 1);
  clock += 11_000;
  await client.tokenRecord('lp_mvmnt_764612');
  assert.equal(reads, 2);
});

test('during the wait a table still being counted asks for, a kept copy is not shown in its place', async () => {
  let clock = now, counting = false;
  const progress = {status: 'building', complete_through_slot: 4000, tip_slot: 5000, swept_tokens: 3, registry_count: 2};
  const {client} = browser(path => counting && path !== '/coverage'
    ? reply({generation, coverage: coverage(), data: null, progress, error: {code: 'not_ready'}}, 503, {'retry-after': '10'})
    : archive()(path), {storage: memoryStorage(), clock: () => clock});
  assert.equal((await client.tokenRecord('lp_mvmnt_764612')).data.token.token_id, 'lp_mvmnt_764612');
  counting = true;
  assert.deepEqual(await client.tokenRecord('lp_mvmnt_764612'), {notReady: {through: 4000, tip: 5000}});
  clock += 5_000;
  assert.deepEqual(await client.tokenRecord('lp_mvmnt_764612'), {notReady: {through: 4000, tip: 5000}});
});

test('a coverage copy that is stale or from the stored snapshot is trusted for a minute only', async () => {
  for (const change of [c => { c.stale = true; }, null]) {
    let clock = now, coverageReads = 0, cloudUp = true;
    const serve = path => {
      if (path === '/coverage') { coverageReads++; if (!cloudUp) return Promise.reject(Error('offline fixture'));
        const c = coverage(); if (change) change(c); return reply({generation, coverage: c, data: null}); }
      return archive()(path);
    };
    // Without a change, the copy is the stored snapshot's: the cloud is down and Blobs answers coverage.
    const asked = [];
    const snapshot = async () => reply({generation, coverage: coverage(), data: null});
    const handle = createHistoryFunction({adapter: storedTip(() => clock), snapshot, clock: () => clock, edgeCache: true,
      fetchImpl: async url => serve(url.slice(CLOUD.length))});
    const client = createHistoryClient('mainnet', {now: () => clock, fetchImpl: async path => { asked.push(path); return handle(new Request('https://explorer.example' + path)); }});
    if (!change) cloudUp = false;
    assert.equal(await client.tokenRoutesAvailable(), true);
    assert.equal(await client.tokenRoutesAvailable(), true);
    assert.equal(coverageReads, 1, 'within the minute');
    clock += 61_000;
    await client.tokenRoutesAvailable();
    assert.equal(coverageReads, 2, change ? 'stale' : 'blobs');
  }
  // A fresh copy from the archive itself settles it for the visit.
  let clock = now;
  const {client, asked} = browser(archive(), {clock: () => clock});
  await client.tokenRoutesAvailable(); clock += 3_600_000; await client.tokenRoutesAvailable();
  assert.deepEqual(asked, ['/coverage']);
});

test('names kept for the visit stop at 5,000; the oldest are read again', async () => {
  const meta = token_id => ({token_id, symbol: 'T', name: 'Token', decimals: 6, read_at_slot: 4990});
  const {client, asked} = browser(path => path === '/coverage' ? reply({generation, coverage: coverage(), data: null})
    : reply(envelope(new URL('https://x.invalid' + path).searchParams.get('ids').split(',').map(meta))));
  const ids = Array.from({length: 5001}, (_, n) => 't' + String(n).padStart(5, '0'));
  for (let at = 0; at < ids.length; at += 1000) assert.equal((await client.tokenMeta(ids.slice(at, at + 1000))).data.length, Math.min(1000, ids.length - at));
  const reads = asked.length;
  assert.equal((await client.tokenMeta([ids[5000]])).data.length, 1);
  assert.equal(asked.length, reads, 'the newest is still kept');
  assert.equal((await client.tokenMeta([ids[0]])).data.length, 1);
  assert.deepEqual(asked.slice(reads), ['/tokens/meta?ids=' + ids[0]], 'the oldest was let go');
});

test('an outage, a wrong shape or a missing token is null, never an error the page has to catch', async () => {
  const withCoverage = answer => path => path === '/coverage' ? reply({generation, coverage: coverage(), data: null}) : answer();
  for (const serve of [withCoverage(() => reply({error: 'Archive busy'}, 503)), withCoverage(() => reply(envelope([{token_id: 1}]))),
    withCoverage(() => reply({generation, coverage: coverage(), data: null}, 404)), path => path === '/coverage' ? reply({error: 'down'}, 503) : archive()(path)]) {
    const {client} = browser(serve);
    assert.deepEqual(await Promise.all(tokenMethods(client)), Array(9).fill(null));
  }
});

test('arguments the archive could never hold are null without a request', async () => {
  const {client, asked} = browser(archive());
  for (const answer of [client.tokenRecord('xeris usdc'), client.tokenRecord('a'.repeat(129)), client.tokenMoves('lp_mvmnt_764612', 'bad cursor'),
    client.tokensByMaker(ADDRESS.slice(0, -1)), client.addressTokens('xeris_usdc'), client.tokenSearch('a/b'), client.tokenSearch(''),
    client.tokenMeta('xeris_usdc'), client.poolPrices(null)]) assert.equal(await answer, null);
  assert.deepEqual(asked, []);
});

test('a search is sent spelled the one way the CDN shares it: no leading $, outer spaces dropped, NFKC', async () => {
  const {client, asked, urls} = browser(path => path.startsWith('/tokens/search') ? reply(envelope([], {more: false})) : archive()(path));
  for (const q of ['$MVMNT', ' ＸＲＳ ', 'Wrapped XRS', 'ペペ']) assert.deepEqual((await client.tokenSearch(q)).data, [], q);
  assert.deepEqual(asked.slice(1), ['/tokens/search?q=MVMNT', '/tokens/search?q=XRS', '/tokens/search?q=Wrapped+XRS', '/tokens/search?q=%E3%83%9A%E3%83%9A']);
  assert.equal(urls.length, 5);
});

test('names of tokens are read 25 at a time and kept for the visit', async () => {
  const ids = Array.from({length: 30}, (_, n) => 'tok_' + String(n).padStart(2, '0'));
  const meta = token_id => ({token_id, symbol: 'T' + token_id.slice(4), name: 'Token ' + token_id.slice(4), decimals: 6, read_at_slot: 4990});
  const {client, asked} = browser(path => {
    if (path === '/coverage') return reply({generation, coverage: coverage(), data: null});
    const wanted = new URL('https://x.invalid' + path).searchParams.get('ids').split(',');
    return reply(envelope(wanted.filter(id => id !== 'tok_29').map(meta)));
  });
  const first = await client.tokenMeta([...ids, ids[0], 'bad id']);
  assert.equal(first.data.length, 29);
  assert.deepEqual(asked.slice(1).map(path => path.split('=')[1].split(',').length), [25, 5]);
  const second = await client.tokenMeta(ids.slice(0, 10));
  assert.equal(second.data.length, 10);
  assert.equal(second.coverage.chain_id, chain);
  assert.equal(asked.length, 3);
  // A token the archive did not know is asked for again (it may be new), alone.
  await client.tokenMeta(['tok_29', 'tok_01']);
  assert.deepEqual(asked.slice(3), ['/tokens/meta?ids=tok_29']);
  // Long IDs: a read stays within 1,024 characters.
  const long = Array.from({length: 10}, (_, n) => String(n).repeat(128));
  const other = browser(path => path === '/coverage' ? reply({generation, coverage: coverage(), data: null}) : reply(envelope([])));
  assert.deepEqual((await other.client.tokenMeta(long)).data, []);
  assert.ok(other.asked.slice(1).every(path => path.length - '/tokens/meta?ids='.length <= 1024));
  assert.equal(other.asked.length, 1 + 2);
});

test('first pages and records are kept for a later outage; later pages, searches and names are not', async () => {
  const storage = memoryStorage();
  let up = true;
  const table = answers();
  table['/tokens/receivers?cursor=' + innerCursor([2, 'xeris_usdc'])] = envelope([registry('zz_token', {receivers_confirmed: 1})], {cursor: null, truncated: false});
  const {client} = browser(path => up ? archive(table)(path) : Promise.reject(Error('offline fixture')), {storage});
  const first = await client.tokensByReceivers();
  assert.deepEqual((await client.tokensByReceivers(first.next)).data.map(row => row.token_id), ['zz_token']);
  await client.tokenRecord('lp_mvmnt_764612');
  await client.tokenSearch('MVMNT');
  await client.tokenMeta(['xeris_usdc']);
  const kept = [...storage.values.keys()].filter(key => key.startsWith('xeris:explorer:history:v1:')).map(key => decodeURIComponent(key.slice(26))).sort();
  assert.deepEqual(kept, ['/coverage', '/token/lp_mvmnt_764612', '/tokens/receivers']);
  up = false;
  const retained = await client.tokenRecord('lp_mvmnt_764612');
  assert.equal(retained.coverage.stale, true);
  assert.equal(retained.data.token.token_id, 'lp_mvmnt_764612');
  assert.equal(await client.tokenSearch('XRS'), null);
});
const memoryStorage = () => { const values = new Map(); return {values, getItem: key => values.has(key) ? values.get(key) : null,
  setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key), get length() { return values.size; },
  key: i => [...values.keys()][i] ?? null}; };

// ---- Registry rows whose IDs hold other printable ASCII (odd_id) ----
// The archive lists them as token_tables.registry_fields() writes them: odd_id true exactly when
// the ID is printable ASCII outside the usual characters.
const odd = (token_id, extra = {}) => registry(token_id, {odd_id: true, symbol: 'ODD', name: 'Odd One', receivers_confirmed: 0, created_slot: 900, ...extra});
const oddTable = () => {
  const table = answers();
  table['/tokens/receivers'] = envelope([registry('lp_mvmnt_764612', {odd_id: false}), odd('odd id 7'), odd('xeris_usdb~squat')],
    {cursor: innerCursor([0, 'xeris_usdb~squat']), truncated: true});
  table['/tokens/newest'] = envelope([registry('lp_mvmnt_764612'), odd('odd id 7', {created_slot: 900}), odd('lp_zbig_aaaaa`x', {created_slot: 899})],
    {cursor: innerCursor([899, 'lp_zbig_aaaaa`x']), truncated: true});
  table[`/tokens/maker/${ADDRESS}`] = envelope([odd('a "quoted" \\ id', {mint_authority: ADDRESS})], {cursor: innerCursor([900, 'a "quoted" \\ id']), truncated: true});
  table['/tokens/search?q=Squatter'] = envelope([odd('xeris_usdb~squat'), odd('xeris_usdb{'), odd('odd id 7', {mint_authority: 'odd id 7'})], {more: false});
  return table;
};

test('a registry row with an odd ID reaches the page: receivers, newest, maker and search, through the Function and the client', async () => {
  const {client, urls} = browser(archive(oddTable()));
  const receivers = await client.tokensByReceivers();
  assert.deepEqual(receivers.data.map(row => [row.token_id, row.odd_id]), [['lp_mvmnt_764612', false], ['odd id 7', true], ['xeris_usdb~squat', true]]);
  const newest = await client.tokensNewest();
  assert.deepEqual(newest.data.map(row => row.token_id), ['lp_mvmnt_764612', 'odd id 7', 'lp_zbig_aaaaa`x']);
  const made = await client.tokensByMaker(ADDRESS);
  assert.deepEqual(made.data.map(row => row.token_id), ['a "quoted" \\ id']);
  const search = await client.tokenSearch('Squatter');
  assert.deepEqual(search.data.map(row => row.token_id), ['xeris_usdb~squat', 'xeris_usdb{', 'odd id 7']);
  // A launch token with an odd ID is made by a launch contract of the same odd ID: its authority is carried as written.
  assert.equal(search.data[2].mint_authority, 'odd id 7');
  // Each order's next page goes on from the odd ID the last page ended on.
  for (const [read, path, before] of [[() => client.tokensByReceivers(receivers.next), '/tokens/receivers', [0, 'xeris_usdb~squat']],
    [() => client.tokensNewest(newest.next), '/tokens/newest', [899, 'lp_zbig_aaaaa`x']],
    [() => client.tokensByMaker(ADDRESS, made.next), `/tokens/maker/${ADDRESS}`, [900, 'a "quoted" \\ id']]]) {
    assert.equal(await read(), null, 'the stand-in holds no second page, so the archive answers 404');
    assert.equal(urls.at(-1), CLOUD + path + '?cursor=' + innerCursor(before), path);
  }
});

test('the odd_id rule is pinned: a row that breaks it, or carries text no listed ID can hold, is refused whole', async () => {
  const cases = {
    'odd ID not marked odd': ['/tokens/receivers', body => { delete body.data[1].odd_id; }],
    'odd ID marked not odd': ['/tokens/newest', body => { body.data[1].odd_id = false; }],
    'usual ID marked odd': ['/tokens/receivers', body => { body.data[0].odd_id = true; }],
    'usual ID marked odd as 1': ['/tokens/newest', body => { body.data[0].odd_id = 1; }],
    'odd ID with a control character': ['/tokens/search?q=Squatter', body => { body.data[0].token_id = 'xeris\u0007usdb'; }],
    'odd ID with a tab': ['/tokens/search?q=Squatter', body => { body.data[0].token_id = 'xeris\tusdb'; }],
    'odd ID outside ASCII': ['/tokens/search?q=Squatter', body => { body.data[0].token_id = 'xeris_usdbé'; }],
    'odd ID too long': ['/tokens/search?q=Squatter', body => { body.data[0].token_id = ' '.repeat(129); }],
    'empty ID marked odd': ['/tokens/search?q=Squatter', body => { body.data[0].token_id = ''; }],
    'odd authority on a usual row': ['/tokens/receivers', body => { body.data[0].mint_authority = 'odd id 7'; }],
    'authority with a control character': ['/tokens/search?q=Squatter', body => { body.data[2].mint_authority = 'odd\u0000id'; }],
    'authority with a lone surrogate': ['/tokens/search?q=Squatter', body => { body.data[2].mint_authority = 'odd\ud800'; }],
    'authority past 128 characters': ['/tokens/search?q=Squatter', body => { body.data[2].mint_authority = 'é'.repeat(129); }],
    'empty authority': ['/tokens/search?q=Squatter', body => { body.data[2].mint_authority = ''; }],
    'record of a usual ID marked odd': ['/token/lp_mvmnt_764612', body => { body.data.token.odd_id = true; }],
  };
  for (const [name, [path, change]] of Object.entries(cases)) {
    const table = oddTable(); change(table[path]);
    const result = await call(fn(archive(table)).handle, '/api/history' + path);
    assert.equal(result.status, 503, name);
    assert.equal(result.body.error.code, 'archive_unavailable', name);
  }
  // What the archive can write as an odd row's authority (any text without control characters, to 128 code points) passes.
  for (const authority of ['odd id 7', 'é'.repeat(128), '𝕏'.repeat(128), null]) {
    const table = oddTable(); table['/tokens/search?q=Squatter'].data[2].mint_authority = authority;
    assert.equal((await call(fn(archive(table)).handle, '/api/history/tokens/search?q=Squatter')).status, 200, String(authority));
  }
  // An odd ID of 128 characters, or of one space, is a listed ID.
  for (const id of ['~'.repeat(128), ' ']) {
    const table = oddTable(); table['/tokens/search?q=Squatter'].data[0].token_id = id;
    assert.equal((await call(fn(archive(table)).handle, '/api/history/tokens/search?q=Squatter')).status, 200, JSON.stringify(id));
  }
});

test("a list order's cursor may end on an odd ID; a wallet's tokens' cursor may not", async () => {
  const {urls, handle} = fn(path => path.includes('?cursor=') ? reply(envelope([], {cursor: null, truncated: false, ...(path.startsWith('/address/') ? {total: 0} : {})}))
    : archive(oddTable())(path));
  const wrap = (key, cursor) => Buffer.from(JSON.stringify({v: 1, source: 'cloud', key, cursor})).toString('base64url');
  for (const [route, before] of [['tokens/receivers', [0, 'odd id 7']], ['tokens/newest', [900, 'xeris_usdb~squat']], [`tokens/maker/${ADDRESS}`, [900, ' ']]]) {
    const key = route.startsWith('tokens/maker/') ? 'tokens/maker:' + ADDRESS : route + ':';
    const result = await call(handle, `/api/history/${route}?cursor=` + wrap(key, innerCursor(before)));
    assert.equal(result.status, 200, route);
    assert.equal(urls.at(-1), CLOUD + `/${route}?cursor=` + innerCursor(before), route);
  }
  const reads = urls.length;
  for (const id of ['odd id 7', 'xeris_usdb~squat'])
    assert.equal((await call(handle, `/api/history/address/${ADDRESS}/tokens?cursor=` + wrap('address/tokens:' + ADDRESS, innerCursor([1200, id])))).status, 400, id);
  assert.equal(urls.length, reads);
  // An upstream wallet page whose cursor ends on an odd ID is unavailable.
  const table = answers();
  Object.assign(table[`/address/${ADDRESS}/tokens`], {cursor: innerCursor([1200, 'odd id 7']), truncated: true});
  assert.equal((await call(fn(archive(table)).handle, `/api/history/address/${ADDRESS}/tokens`)).status, 503);
});

test("a cursor ending on the longest odd ID still fits: 128 characters, each written as two in the archive's JSON", async () => {
  // The archive's canonical cursor (sorted keys).
  const canonicalCursor = (kind, address, before, numbers) => Buffer.from(JSON.stringify({address, before, kind, revision: numbers, tip_hash: tip.hash,
    tip_slot: numbers})).toString('base64url');
  const big = Number.MAX_SAFE_INTEGER;
  for (const [route, kind, address] of [['/tokens/receivers', 'tokens_receivers', null], ['/tokens/newest', 'tokens_newest', null],
    [`/tokens/maker/${ADDRESS}`, 'tokens_maker', ADDRESS]]) {
    for (const id of ['"'.repeat(128), '\\'.repeat(128)]) {
      // Every number as large as the Function takes; the maker order's key also holds the address, so
      // there the revision and slots have ten digits (a slot of ten digits is centuries away).
      const numbers = address ? 9_999_999_999 : big;
      const cursor = canonicalCursor(kind, address, [numbers, id], numbers);
      // The maker order's is past the 640 characters other routes' cursors keep to.
      assert.ok(cursor.length > (address ? 640 : 600), `${kind}: ${cursor.length}`);
      const table = answers();
      table[route] = envelope([odd(id, {created_slot: 4000, receivers_confirmed: 0})], {cursor, truncated: true});
      const {handle, urls} = fn(path => path.includes('?cursor=') ? reply(envelope([], {cursor: null, truncated: false})) : archive(table)(path));
      const result = await call(handle, '/api/history' + route);
      assert.equal(result.status, 200, kind);
      assert.ok(result.body.cursor.length <= 1024, kind);
      assert.equal((await call(handle, '/api/history' + route + '?cursor=' + result.body.cursor)).status, 200, kind);
      assert.equal(urls.at(-1), CLOUD + route + '?cursor=' + cursor, kind);
    }
  }
  // Longer than the archive can write: refused.
  const table = answers();
  table['/tokens/newest'] = envelope([registry('lp_mvmnt_764612')], {cursor: 'A'.repeat(681), truncated: true});
  assert.equal((await call(fn(archive(table)).handle, '/api/history/tokens/newest')).status, 503);
});

// ---- Block times in the registry orders ----
test("list rows may carry the block time their token was made, only for a block at or below the answer's tip", async () => {
  const made = now - 86_400_000;
  for (const path of ['/tokens/receivers', '/tokens/newest', `/tokens/maker/${ADDRESS}`, '/tokens/search?q=MVMNT']) {
    const table = answers();
    for (const row of table[path].data) row.created_time_ms = row.created_slot ? made : null;
    const result = await call(fn(archive(table)).handle, '/api/history' + path);
    assert.equal(result.status, 200, path);
    assert.equal(result.body.data[0].created_time_ms, made, path);
    for (const [name, change] of [['above the tip', row => { row.created_slot = tip.slot + 1; }], ['no block', row => { row.created_slot = null; }],
      ['the first block', row => { row.created_slot = 0; }], ['not a time', row => { row.created_time_ms = 0; }],
      ['as text', row => { row.created_time_ms = String(made); }]]) {
      const bad = answers(); bad[path].data[0].created_time_ms = made; change(bad[path].data[0]);
      assert.equal((await call(fn(archive(bad)).handle, '/api/history' + path)).status, 503, `${path}: ${name}`);
    }
  }
  // Under an older tip, a token made after it carries no time.
  const table = answers();
  table['/tokens/receivers'] = envelope([registry('lp_mvmnt_764612', {created_slot: 4500, created_time_ms: made})], {snapshot_tip: {slot: 4000, hash: tip.hash}});
  assert.equal((await call(fn(archive(table)).handle, '/api/history/tokens/receivers')).status, 503);
  table['/tokens/receivers'].data[0].created_time_ms = null;
  assert.equal((await call(fn(archive(table)).handle, '/api/history/tokens/receivers')).status, 200);
  const {client} = browser(archive(table));
  assert.equal((await client.tokensByReceivers()).data[0].created_time_ms, null);
});

test('every row of the four token lists says the block it was read at; a list with a row that does not is refused whole', async () => {
  const lists = [['/tokens/receivers', 'tokens/receivers', client => client.tokensByReceivers()],
    ['/tokens/newest', 'tokens/newest', client => client.tokensNewest()],
    [`/tokens/maker/${ADDRESS}`, 'tokens/maker', client => client.tokensByMaker(ADDRESS)],
    ['/tokens/search?q=MVMNT', 'tokens/search', client => client.tokenSearch('MVMNT')]];
  for (const [path, kind, method] of lists) {
    assert.equal((await call(fn(archive()).handle, '/api/history' + path)).status, 200, path);
    for (const [name, change] of [['left out', row => { delete row.read_at_slot; }], ['null', row => { row.read_at_slot = null; }],
      ['as text', row => { row.read_at_slot = '4990'; }], ['below zero', row => { row.read_at_slot = -1; }]]) {
      const bad = answers(); change(bad[path].data.at(-1));
      // The Function passes nothing on, and the browser's own check refuses the same answer.
      assert.equal((await call(fn(archive(bad)).handle, '/api/history' + path)).status, 503, `${path}: ${name}`);
      assert.throws(() => validateTokenAnswer(kind, bad[path]), HistoryError, `${kind}: ${name}`);
      const {client} = browser(archive(bad));
      assert.equal(await method(client), null, `${path}: ${name}`);
    }
  }
});

test('tokenRoutesKnown answers at once without a read: true, false, or null while only a coverage read could tell', async () => {
  // Testnet and an unknown Mainnet: no read either way.
  const testnet = browser(archive(), {network: 'testnet'});
  assert.equal(testnet.client.tokenRoutesKnown(), false);
  assert.deepEqual(testnet.asked, []);
  let clock = now;
  const served = browser(archive(), {clock: () => clock});
  assert.equal(served.client.tokenRoutesKnown(), null);
  assert.deepEqual(served.asked, []);
  // While the coverage read is on its way, still not known.
  const pending = served.client.tokenRoutesAvailable();
  assert.equal(served.client.tokenRoutesKnown(), null);
  assert.equal(await pending, true);
  assert.equal(served.client.tokenRoutesKnown(), true);
  clock += 3_600_000;
  assert.equal(served.client.tokenRoutesKnown(), true, 'a fresh answer settles it for the visit');
  assert.deepEqual(served.asked, ['/coverage']);
  // Coverage without a tokens part, read by another section: known not to serve them.
  const without = browser(withoutTokens);
  await without.client.readiness();
  assert.equal(without.client.tokenRoutesKnown(), false);
  // An archive that answers a token route with not_deployed.
  const older = browser(path => path === '/coverage' ? reply({generation, coverage: coverage(), data: null}) : reply({error: 'Unknown history endpoint'}, 404));
  await older.client.tokenRecord('lp_mvmnt_764612');
  assert.equal(older.client.tokenRoutesKnown(), false);
});

test('tokenRoutesKnown is null again once a kept or failed coverage answer has run out, and never throws', async () => {
  let clock = now, broken = false;
  const staleCoverage = path => { if (path !== '/coverage') return archive()(path); const c = coverage(); c.stale = true; return reply({generation, coverage: c, data: null}); };
  const stale = browser(staleCoverage, {clock: () => clock});
  assert.equal(await stale.client.tokenRoutesAvailable(), true);
  assert.equal(stale.client.tokenRoutesKnown(), true);
  clock += 61_000;
  assert.equal(stale.client.tokenRoutesKnown(), null);
  assert.deepEqual(stale.asked, ['/coverage']);
  // A coverage read that failed: the node answers for a minute, then only a new read could tell.
  const down = browser(() => reply({error: 'down'}, 500), {clock: () => clock});
  assert.equal(await down.client.tokenRoutesAvailable(), false);
  assert.equal(down.client.tokenRoutesKnown(), false);
  clock += 61_000;
  assert.equal(down.client.tokenRoutesKnown(), null);
  const odd = browser(staleCoverage, {clock: () => { if (broken) throw Error('clock fixture'); return now; }});
  await odd.client.tokenRoutesAvailable();
  broken = true;
  assert.equal(odd.client.tokenRoutesKnown(), null);
});

// ---- Launch-day routes and fields (coverage.tokens.wire.routes 2) ----
const LAUNCH_WALLET = base58(Uint8Array.from({length: 32}, (_, n) => 7 + n));
const SIGNATURE_B = base58(Uint8Array.from({length: 64}, (_, n) => 100 + n));
const routes2 = () => coverage({wire: {status: 'ready', through_slot: 5000, routes: 2}, mirror: {status: 'ready', swept_through_slot: 4990}, search_mode: 'trigram'});
const envelope4 = (data, extra = {}) => ({generation, coverage: routes2(), data, ...extra});
const trade = (slot, kind, reserves, amounts = {}, extra = {}) => ({slot, position: 0, ix: 0, kind, signature: SIGNATURE, side: null, in_a: null, in_b: null,
  out_a: null, out_b: null, reserve_a: reserves[0], reserve_b: reserves[1], signer: ADDRESS, block_time_ms: now - (5000 - slot) * 1000, ...amounts, ...extra});
// A pool made at 4000, liquidity added, a trade paying wXRS (a) in, a trade paying xUSDC (b) in; newest first.
const tradeRowsFixture = () => [
  trade(4300, 'swap', ['983000', '511'], {side: 'b', in_b: '10', out_a: '19000'}, {signature: SIGNATURE_B}),
  trade(4200, 'swap', ['1002000', '501'], {side: 'a', in_a: '1000', out_b: '0'}),
  trade(4100, 'liquidity_added', ['1001000', '501'], {in_a: '1000', in_b: '1'}),
  trade(4000, 'pool_created', ['1000000', '500'], {in_a: '1000000', in_b: '500'}),
];
const RUNNING = {status: 'running', through_slot: 5000, waiting_signature: null, stopped_reason: null};
const recentFixture = (extra = {}) => ({since_slot: 4100, through_slot: 5000, through_ms: now - 4000, swaps: 412, unknown: 0,
  open: {slot: 4050, reserve_a: '1000000', reserve_b: '500'}, ...extra});
const answers4 = () => ({
  ...answers(),
  '/tokens/receivers': envelope4([registry('lp_mvmnt_764612')], {cursor: null, truncated: false}),
  [`/tokens/maker/${ADDRESS}`]: envelope4([
    registry('lp_mvmnt_764612', {mint_authority: 'launch_mvmnt', launch: {contract_id: 'launch_mvmnt', finalized: true, dex_pool_id: 'pool_mvmnt', read_at_slot: 4990}}),
    registry('own_token', {created_slot: 1100, launch: null})], {cursor: null, truncated: false}),
  '/tokens/search?q=MVMNT': envelope4([registry('lp_mvmnt_764612', {launch_creator: LAUNCH_WALLET}), registry('mvmnt_copy', {created_slot: 1300, launch_creator: null})],
    {more: false, same_symbol_count: 31, equal_order: 'oldest'}),
  '/tokens/symbol?q=MVMNT': envelope4([registry('lp_mvmnt_764612', {launch_creator: LAUNCH_WALLET}), registry('mvmnt_b', {created_slot: 1300}),
    registry('mvmnt_a', {created_slot: 1300})], {cursor: innerCursor([1300, 'mvmnt_a']), truncated: true, total: 31}),
  '/token/lp_mvmnt_764612': envelope4(record({activity: {...record().activity, last_confirmed_slot: 4700, last_confirmed_time_ms: now - 300_000,
    last_confirmed_signature: SIGNATURE}})),
  '/pool/xrs-xusdc-mainnet-v1/prices': envelope4([event(4900, 1, 0), event(4000, 0, 0, {kind: 'pool_created', amount_in: null, side: null})],
    {cursor: null, truncated: false, replay: {...RUNNING}, complete_through_slot: 5000, recent: recentFixture()}),
  '/pool/xrs-xusdc-mainnet-v1/trades': envelope4(tradeRowsFixture(), {cursor: null, truncated: false, replay: {...RUNNING}, complete_through_slot: 5000}),
});
const archive4 = (table = answers4()) => path => path === '/coverage' ? reply({generation, coverage: routes2(), data: null})
  : table[path] ? reply(table[path]) : reply({generation, coverage: routes2(), data: null}, 404);

test('every route still passes its answer from an archive without the launch-day fields, and passes them on from one with them', async () => {
  for (const table of [answers(), answers4()]) {
    const {handle} = fn(archive(table));
    for (const path of Object.keys(table)) assert.equal((await call(handle, '/api/history' + path)).status, 200, path);
  }
  const {handle} = fn(archive(answers4()));
  const prices = (await call(handle, '/api/history/pool/xrs-xusdc-mainnet-v1/prices')).body;
  assert.deepEqual(prices.recent, recentFixture());
  assert.equal(prices.complete_through_slot, 5000);
  const search = (await call(handle, '/api/history/tokens/search?q=MVMNT')).body;
  assert.equal(search.same_symbol_count, 31);
  assert.equal(search.equal_order, 'oldest');
  assert.equal(search.data[0].launch_creator, LAUNCH_WALLET);
  const symbol = (await call(handle, '/api/history/tokens/symbol?q=MVMNT')).body;
  assert.equal(symbol.total, 31);
  assert.deepEqual(JSON.parse(Buffer.from(symbol.cursor, 'base64url').toString()), {v: 1, source: 'cloud', key: 'tokens/symbol:MVMNT', cursor: innerCursor([1300, 'mvmnt_a'])});
  const trades = (await call(handle, '/api/history/pool/xrs-xusdc-mainnet-v1/trades')).body;
  assert.equal(trades.data.length, 4);
  assert.equal(trades.complete_through_slot, 5000);
  assert.equal(trades.replay.status, 'running');
  const maker = (await call(handle, `/api/history/tokens/maker/${ADDRESS}`)).body;
  assert.deepEqual(maker.data.map(row => row.launch?.finalized ?? null), [true, null]);
  assert.equal((await call(handle, '/api/history/token/lp_mvmnt_764612')).body.data.activity.last_confirmed_slot, 4700);
});

test('each launch-day key is refused on a route it does not belong to, and where it belongs only in its own shape', async () => {
  const cases = {
    'recent on moves': ['/token/lp_mvmnt_764612/moves', body => { body.recent = recentFixture(); }],
    'recent on trades': ['/pool/xrs-xusdc-mainnet-v1/trades', body => { body.recent = recentFixture(); }],
    'complete_through_slot on moves': ['/token/lp_mvmnt_764612/moves', body => { body.complete_through_slot = 5000; }],
    'same_symbol_count on newest': ['/tokens/newest', body => { body.same_symbol_count = 3; }],
    'equal_order on the symbol list': ['/tokens/symbol?q=MVMNT', body => { body.equal_order = 'oldest'; }],
    'total on a search': ['/tokens/search?q=MVMNT', body => { body.total = 2; }],
    'launch_creator on newest': ['/tokens/newest', body => { body.data[0].launch_creator = LAUNCH_WALLET; }],
    'launch_creator on receivers': ['/tokens/receivers', body => { body.data[0].launch_creator = LAUNCH_WALLET; }],
    'launch_creator on a maker row': [`/tokens/maker/${ADDRESS}`, body => { body.data[0].launch_creator = LAUNCH_WALLET; }],
    'launch on a newest row': ['/tokens/newest', body => { body.data[0].launch = null; }],
    'launch on a search row': ['/tokens/search?q=MVMNT', body => { body.data[0].launch = null; }],
    'last moved on a maker row': [`/tokens/maker/${ADDRESS}`, body => { body.data[0].last_moved_slot = 4700; }],
    'launch_creator not an address': ['/tokens/search?q=MVMNT', body => { body.data[0].launch_creator = 'launch_mvmnt'; }],
    'launch_creator of 31 bytes': ['/tokens/search?q=MVMNT', body => { body.data[0].launch_creator = base58(Uint8Array.from({length: 31}, (_, n) => n + 1)); }],
    'same symbol count past its cap': ['/tokens/search?q=MVMNT', body => { body.same_symbol_count = 1002; }],
    'another equal order': ['/tokens/search?q=MVMNT', body => { body.equal_order = 'newest'; }],
    'launch outcome with an extra key': [`/tokens/maker/${ADDRESS}`, body => { body.data[0].launch.raised = '1'; }],
    'launch outcome finalized as 1': [`/tokens/maker/${ADDRESS}`, body => { body.data[0].launch.finalized = 1; }],
    'launch outcome read above the tip': [`/tokens/maker/${ADDRESS}`, body => { body.data[0].launch.read_at_slot = 5001; }],
    'launch outcome of another contract': [`/tokens/maker/${ADDRESS}`, body => { body.data[0].launch.contract_id = 'launch_other'; }],
    'launch outcome pool not an ID': [`/tokens/maker/${ADDRESS}`, body => { body.data[0].launch.dex_pool_id = 'a pool'; }],
    'symbol rows newest first': ['/tokens/symbol?q=MVMNT', body => { body.data.reverse(); }],
    'symbol rows of one block, lower ID first': ['/tokens/symbol?q=MVMNT', body => { body.data.splice(1, 2, body.data[2], body.data[1]); }],
    'symbol row without a block': ['/tokens/symbol?q=MVMNT', body => { body.data[2].created_slot = null; }],
    'symbol total below the page': ['/tokens/symbol?q=MVMNT', body => { body.total = 2; }],
    'symbol total past its cap': ['/tokens/symbol?q=MVMNT', body => { body.total = 1002; }],
    'symbol without a total': ['/tokens/symbol?q=MVMNT', body => { delete body.total; }],
    'last confirmed half set': ['/token/lp_mvmnt_764612', body => { body.data.activity.last_confirmed_signature = null; }],
    'last confirmed key missing': ['/token/lp_mvmnt_764612', body => { delete body.data.activity.last_confirmed_time_ms; }],
    'last confirmed above the last move': ['/token/lp_mvmnt_764612', body => { body.data.activity.last_confirmed_slot = 4801; }],
    'last confirmed below the first': ['/token/lp_mvmnt_764612', body => { body.data.activity.last_confirmed_slot = 1199; }],
    'last confirmed signature not one': ['/token/lp_mvmnt_764612', body => { body.data.activity.last_confirmed_signature = ADDRESS; }],
    'last confirmed time without a slot': ['/token/lp_mvmnt_764612', body => { Object.assign(body.data.activity, {last_confirmed_slot: null, last_confirmed_signature: null}); }],
    'recent swaps past the cap': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.swaps = 10_002; }],
    'recent through past the tip': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.through_slot = 5001; }],
    'recent since after through': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.since_slot = 5000; body.recent.through_slot = 4999; }],
    'recent unknown as 2': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.unknown = 2; }],
    'recent extra key': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.trades = 1; }],
    'recent open at its since block': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.open.slot = 4100; }],
    'recent open with a zero reserve': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.open.reserve_b = '0'; }],
    'recent through time not a time': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.through_ms = 0; }],
    'complete through past the tip': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.complete_through_slot = 5001; }],
    'replay start with an extra key': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.replay.start = {from: 'later', from_slot: 4000, checked_through_slot: 4900, launch_id: 'mvmnt', note: 1}; }],
    'replay start from elsewhere': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.replay.start = {from: 'middle', from_slot: 4000, checked_through_slot: 4900, launch_id: 'mvmnt'}; }],
    'replay start checked past the tip': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.replay.start = {from: 'later', from_slot: 4000, checked_through_slot: 5001, launch_id: 'mvmnt'}; }],
    'waiting for a check while running': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.replay.waiting_for = 'check'; }],
    'waiting for something else': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { Object.assign(body.replay, {status: 'waiting', waiting_for: 'node'}); }],
    'earliest figures not the oldest': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { Object.assign(body.data[0], {kind: 'first_known', signature: null, amount_in: null}); }],
    'earliest figures with a transaction': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { Object.assign(body.data[1], {kind: 'first_known'}); }],
    'earliest figures with an amount': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { Object.assign(body.data[1], {kind: 'first_known', signature: null, amount_in: '5'}); }],
  };
  for (const [name, [path, change]] of Object.entries(cases)) {
    const table = answers4(); change(table[path]);
    const result = await call(fn(archive4(table)).handle, '/api/history' + path);
    assert.equal(result.status, 503, name);
    assert.equal(result.body.error.code, 'archive_unavailable', name);
  }
  // What the rules allow passes: a search row without a starter, a maker row of a launch still open or of
  // unknown outcome, no move that went through yet, nothing to count in the last 24 hours.
  for (const [name, [path, change]] of Object.entries({
    'starter not known': ['/tokens/search?q=MVMNT', body => { body.data[0].launch_creator = null; }],
    'launch open': [`/tokens/maker/${ADDRESS}`, body => { Object.assign(body.data[0].launch, {finalized: false, dex_pool_id: null}); }],
    'outcome not known': [`/tokens/maker/${ADDRESS}`, body => { body.data[0].launch.finalized = null; }],
    'no confirmed move': ['/token/lp_mvmnt_764612', body => { Object.assign(body.data.activity, {last_confirmed_slot: null, last_confirmed_time_ms: null, last_confirmed_signature: null}); }],
    'confirmed move without a time': ['/token/lp_mvmnt_764612', body => { body.data.activity.last_confirmed_time_ms = null; }],
    'recent null': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent = null; }],
    'recent without a start price': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.open = null; }],
    'recent at the cap': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.recent.swaps = 10_001; }],
    'complete through unknown': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.complete_through_slot = null; }],
    'waiting for a check': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { Object.assign(body.replay, {status: 'waiting', waiting_for: 'check',
      start: {from: 'creation', from_slot: 4000, checked_through_slot: 4900, launch_id: 'mvmnt_764612'}}); }],
    'being checked': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { body.data = []; body.replay = {status: 'stopped', through_slot: null, waiting_signature: null,
      stopped_reason: 'not_proven', start: null, waiting_for: null}; }],
    'earliest exact figures last': ['/pool/xrs-xusdc-mainnet-v1/prices', body => { Object.assign(body.data[1], {kind: 'first_known', signature: null, amount_in: null}); }],
  })) {
    const table = answers4(); change(table[path]);
    assert.equal((await call(fn(archive4(table)).handle, '/api/history' + path)).status, 200, name);
  }
});

test('the last 24 hours come with a first prices page only', async () => {
  const table = answers4(), prices = table['/pool/xrs-xusdc-mainnet-v1/prices'];
  Object.assign(prices, {cursor: innerCursor([4000, 0, 0]), truncated: true});
  prices.data[1].kind = 'swap';
  const later = innerCursor([3999, 0, 0]);
  const {handle} = fn(path => path.startsWith('/pool/xrs-xusdc-mainnet-v1/prices?cursor=')
    ? reply(envelope4([event(3000, 0, 0)], {cursor: null, truncated: false, replay: RUNNING, recent: path.endsWith(later) ? recentFixture() : null}))
    : archive4(table)(path));
  const first = await call(handle, '/api/history/pool/xrs-xusdc-mainnet-v1/prices');
  assert.equal(first.status, 200);
  assert.equal(first.body.recent.swaps, 412);
  // A later page with `recent` in any form, even null, is refused.
  const wrap = cursor => Buffer.from(JSON.stringify({v: 1, source: 'cloud', key: 'pool/prices:xrs-xusdc-mainnet-v1', cursor})).toString('base64url');
  assert.equal((await call(handle, '/api/history/pool/xrs-xusdc-mainnet-v1/prices?cursor=' + first.body.cursor)).status, 503);
  assert.equal((await call(handle, '/api/history/pool/xrs-xusdc-mainnet-v1/prices?cursor=' + wrap(later))).status, 503);
  // The browser's own check says the same.
  assert.throws(() => validateTokenAnswer('pool/prices', {...prices, recent: recentFixture()}, {id: 'xrs-xusdc-mainnet-v1', cursor: true}), HistoryError);
  assert.equal(validateTokenAnswer('pool/prices', {...prices, recent: recentFixture()}, {id: 'xrs-xusdc-mainnet-v1'}).recent.swaps, 412);
});

test('a trades page must follow from row to row and each row must be what its kind says', async () => {
  const launchStart = {from: 'creation', from_slot: 4000, checked_through_slot: 4900, launch_id: 'mvmnt_764612'};
  const cases = {
    'a pair that does not balance': body => { body.data[1].in_a = '1001'; },
    'a trade with both sides in': body => { body.data[1].in_b = '1'; },
    'a trade with nothing out': body => { body.data[1].out_b = null; },
    'a payout with nothing paid in': body => { Object.assign(body.data[1], {in_a: '0', out_b: '1', reserve_a: '1001000', reserve_b: '500'});
      Object.assign(body.data[0], {reserve_a: '982000', reserve_b: '510'}); },
    'a trade out on its own side': body => { body.data[1].out_a = '0'; },
    'a trade without a side': body => { body.data[1].side = null; },
    'liquidity with an out': body => { body.data[2].out_a = '0'; },
    'liquidity with one side': body => { body.data[2].in_b = null; },
    'a creation not last': body => { body.data.splice(2, 0, {...body.data[3], slot: 4150}); },
    'a creation on a page with a next one': body => { Object.assign(body, {cursor: innerCursor([4000, 0, 0]), truncated: true}); },
    'a creation that is not its reserves': body => { body.data[3].in_a = '999999'; },
    'a creation with an out': body => { body.data[3].out_b = '0'; },
    'a signer of 31 bytes': body => { body.data[0].signer = base58(Uint8Array.from({length: 31}, (_, n) => n + 1)); },
    'a row without a transaction': body => { body.data[0].signature = null; },
    'a creation without a transaction in a deployed pool': body => { body.data[3].signature = null; body.data[3].signer = null; },
    'a launch contract on a deployed pool': body => { body.data[3].launch_contract = 'mvmnt_764612'; },
    'a zero reserve': body => { body.data[1].reserve_b = '0'; },
    'rows oldest first': body => { body.data.reverse(); },
    'a row above the tip': body => { body.data[0].slot = 5001; },
    'a row of another pool': body => { body.data[0].pool_id = 'pool_mvmnt'; },
    'a kind not known': body => { body.data[1].kind = 'remove_liquidity'; },
    'an unknown row key': body => { body.data[1].amount_in = '1000'; },
    'a page too long': body => { body.data = Array.from({length: 26}, (_, n) => trade(4900 - n, 'swap', ['1000', '1000'], {side: 'a', in_a: '0', out_b: '0'})); },
    'earliest figures with amounts': body => { Object.assign(body.data[3], {kind: 'first_known', signature: null, signer: null}); },
    'earliest figures not last': body => { Object.assign(body.data[2], {kind: 'first_known', signature: null, signer: null, in_a: null, in_b: null}); },
    'a launch creation naming another launch': body => { body.replay.start = launchStart; Object.assign(body.data[3], {signature: null, signer: null, launch_contract: 'other_launch'}); },
    'a launch creation with a signer and no transaction': body => { body.replay.start = launchStart; Object.assign(body.data[3], {signature: null}); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const table = answers4(); change(table['/pool/xrs-xusdc-mainnet-v1/trades']);
    const result = await call(fn(archive4(table)).handle, '/api/history/pool/xrs-xusdc-mainnet-v1/trades');
    assert.equal(result.status, 503, name);
  }
  for (const [name, change] of Object.entries({
    'a launch pool proven from its creation': body => { body.replay.start = launchStart; Object.assign(body.data[3], {signature: null, signer: null, launch_contract: 'mvmnt_764612'}); },
    'a launch creation that does not name its launch': body => { body.replay.start = launchStart; Object.assign(body.data[3], {signature: null, signer: null}); },
    'a launch pool proven from later': body => { body.replay.start = {...launchStart, from: 'later', from_slot: 4100};
      body.data.splice(3, 1); Object.assign(body.data[2], {kind: 'first_known', signature: null, signer: null, in_a: null, in_b: null}); },
    'a trade that fetched nothing': body => { body.data[1].out_b = '0'; },
    'a swap of nothing': body => { Object.assign(body.data[1], {in_a: '0', out_b: '0', reserve_a: '1001000'}); body.data[0].reserve_a = '982000'; },
    'a signer that is not a wallet': body => { body.data[0].signer = null; },
    'a time not known': body => { body.data[0].block_time_ms = null; },
  })) {
    const table = answers4(); change(table['/pool/xrs-xusdc-mainnet-v1/trades']);
    assert.equal((await call(fn(archive4(table)).handle, '/api/history/pool/xrs-xusdc-mainnet-v1/trades')).status, 200, name);
  }
});

test('the trades and symbol routes check their identifiers and query keys before anything is read', async () => {
  const {urls, handle} = fn(archive4());
  for (const path of ['/api/history/pool/' + 'a'.repeat(129) + '/trades', '/api/history/pool/bad.id/trades', '/api/history/pool/x/trades?limit=5',
    '/api/history/pool/x/trades?cursor=bad!', '/api/history/tokens/symbol', '/api/history/tokens/symbol?q=', '/api/history/tokens/symbol?q=%24MVMNT',
    '/api/history/tokens/symbol?q=%20MVMNT', '/api/history/tokens/symbol?q=a&q=b', '/api/history/tokens/symbol?q=MVMNT&sort=new',
    '/api/history/tokens/symbol?cursor=abc', '/api/history/tokens/symbol?q=' + 'a'.repeat(65)])
    assert.equal((await call(handle, path)).status, 400, path);
  assert.deepEqual(urls, []);
  // A symbol page's cursor is bound to its text: another text's, or a search's, is refused.
  const first = await call(handle, '/api/history/tokens/symbol?q=MVMNT');
  assert.equal(urls.at(-1), CLOUD + '/tokens/symbol?q=MVMNT');
  const reads = urls.length;
  const wrap = (key, cursor) => Buffer.from(JSON.stringify({v: 1, source: 'cloud', key, cursor})).toString('base64url');
  for (const cursor of [wrap('tokens/symbol:PEPE', innerCursor([1300, 'mvmnt_a'])), wrap('tokens/search:', innerCursor([1300, 'mvmnt_a'])),
    wrap('tokens/symbol:MVMNT', innerCursor([4000, 0, 0]))])
    assert.equal((await call(handle, '/api/history/tokens/symbol?q=MVMNT&cursor=' + cursor)).status, 400);
  assert.equal(urls.length, reads);
  await call(handle, '/api/history/tokens/symbol?q=MVMNT&cursor=' + first.body.cursor);
  assert.equal(urls.at(-1), CLOUD + '/tokens/symbol?q=MVMNT&cursor=' + innerCursor([1300, 'mvmnt_a']));
});

test('first pages of trades, a symbol\'s tokens and a maker\'s tokens are shared for 15 seconds; later pages are not', async () => {
  const table = answers4();
  Object.assign(table['/pool/xrs-xusdc-mainnet-v1/trades'], {cursor: innerCursor([4100, 0, 0]), truncated: true});
  table['/pool/xrs-xusdc-mainnet-v1/trades'].data.splice(3, 1);
  const {handle} = fn(path => path.includes('cursor=') ? reply(envelope4([], {cursor: null, truncated: false, ...(path.startsWith('/tokens/symbol') ? {total: 31} : {})}))
    : archive4(table)(path));
  const firsts = {};
  for (const path of ['/api/history/pool/xrs-xusdc-mainnet-v1/trades', '/api/history/tokens/symbol?q=MVMNT', `/api/history/tokens/maker/${ADDRESS}`]) {
    const result = await call(handle, path);
    assert.equal(result.status, 200, path);
    assert.equal(result.headers.get('netlify-cdn-cache-control'), 'public, s-maxage=15', path);
    firsts[path] = result.body.cursor;
  }
  const trades = await call(handle, '/api/history/pool/xrs-xusdc-mainnet-v1/trades?cursor=' + firsts['/api/history/pool/xrs-xusdc-mainnet-v1/trades']);
  assert.equal(trades.status, 200);
  assert.equal(trades.headers.get('netlify-cdn-cache-control'), null);
  const symbol = await call(handle, '/api/history/tokens/symbol?q=MVMNT&cursor=' + firsts['/api/history/tokens/symbol?q=MVMNT']);
  assert.equal(symbol.status, 200);
  assert.equal(symbol.headers.get('netlify-cdn-cache-control'), null);
  // The same text in another spelling than the browser client writes is answered but not shared.
  for (const path of ['/api/history/tokens/symbol?q=%4DVMNT', '/api/history/tokens/symbol?q=MVMN%54']) {
    const spelled = await call(handle, path);
    assert.equal(spelled.status, 200, path);
    assert.equal(spelled.headers.get('netlify-cdn-cache-control'), null, path);
  }
  const wrapped = await call(handle, '/api/history/tokens/symbol?q=Wrapped%20XRS');
  assert.equal(wrapped.headers.get('netlify-cdn-cache-control'), null);
});

test('launch-day routes are on only with token routes served at level 2; below it the new methods ask nothing at all', async () => {
  for (const wire of [{status: 'ready', through_slot: 5000}, {status: 'ready', through_slot: 5000, routes: 1}, {status: 'ready', through_slot: 5000, routes: 3}]) {
    const tokens = {wire, mirror: {status: 'ready', swept_through_slot: 4990}};
    const {client, asked} = browser(path => path === '/coverage' ? reply({generation, coverage: coverage(tokens), data: null}) : archive4()(path));
    assert.equal(client.launchDayRoutesKnown(), null);
    assert.equal(await client.servesLaunchDayRoutes(), false, JSON.stringify(wire));
    assert.equal(client.launchDayRoutesKnown(), false);
    assert.equal(await client.poolTrades('xrs-xusdc-mainnet-v1'), null);
    assert.equal(await client.tokensBySymbol('MVMNT'), null);
    assert.deepEqual(asked, ['/coverage'], JSON.stringify(wire));
  }
  for (const serve of [withoutTokens, path => path === '/coverage' ? reply({error: 'down'}, 503) : archive4()(path)]) {
    const {client, asked} = browser(serve);
    assert.equal(await client.servesLaunchDayRoutes(), false);
    assert.equal(await client.poolTrades('xrs-xusdc-mainnet-v1'), null);
    assert.equal(await client.tokensBySymbol('MVMNT'), null);
    assert.deepEqual(asked, ['/coverage']);
  }
  const testnet = browser(archive4(), {network: 'testnet'});
  assert.equal(await testnet.client.servesLaunchDayRoutes(), false);
  assert.equal(await testnet.client.poolTrades('xrs-xusdc-mainnet-v1'), null);
  assert.deepEqual(testnet.asked, []);
  const {client} = browser(archive4());
  assert.equal(await client.servesLaunchDayRoutes(), true);
  assert.equal(client.launchDayRoutesKnown(), true);
});

test('with routes at level 2 the client reads trades and a symbol\'s tokens, and passes the new fields on', async () => {
  const {client, asked} = browser(archive4());
  const trades = await client.poolTrades('xrs-xusdc-mainnet-v1');
  assert.deepEqual(trades.data.map(row => row.kind), ['swap', 'swap', 'liquidity_added', 'pool_created']);
  assert.equal(trades.complete_through_slot, 5000);
  assert.equal(trades.replay.status, 'running');
  assert.equal(trades.next, null);
  const symbol = await client.tokensBySymbol('$MVMNT');
  assert.equal(symbol.total, 31);
  assert.equal(typeof symbol.next, 'string');
  const prices = await client.poolPrices('xrs-xusdc-mainnet-v1');
  assert.deepEqual(prices.recent, recentFixture());
  assert.equal(prices.complete_through_slot, 5000);
  const search = await client.tokenSearch('MVMNT');
  assert.equal(search.same_symbol_count, 31);
  assert.equal(search.equal_order, 'oldest');
  assert.equal(await client.tokensBySymbol('MVMNT', symbol.next), null, 'the stand-in holds no second page');
  assert.deepEqual(asked, ['/coverage', '/pool/xrs-xusdc-mainnet-v1/trades', '/tokens/symbol?q=MVMNT', '/pool/xrs-xusdc-mainnet-v1/prices',
    '/tokens/search?q=MVMNT', '/tokens/symbol?q=MVMNT&cursor=' + symbol.next]);
  // Arguments the archive could never hold ask nothing.
  const reads = asked.length;
  for (const answer of [client.poolTrades('bad id'), client.poolTrades('x', 'bad cursor'), client.tokensBySymbol('a/b'), client.tokensBySymbol('MVMNT', 'bad!')])
    assert.equal(await answer, null);
  assert.equal(asked.length, reads);
  // An archive older than the trades route makes it null, never an error.
  const older = browser(path => path.endsWith('/trades') ? reply({error: 'Unknown history endpoint'}, 404) : archive4()(path));
  assert.equal(await older.client.poolTrades('xrs-xusdc-mainnet-v1'), null);
});

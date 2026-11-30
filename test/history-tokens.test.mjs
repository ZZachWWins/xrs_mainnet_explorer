import test from 'node:test';
import assert from 'node:assert/strict';
import {createHistoryFunction} from '../netlify/functions/history.mjs';
import {createHistoryClient, validateTokenAnswer, validTokenCoverage, tokenSearchText, HistoryError} from '../src/history-client.mjs';

// Stand-in answers shaped as the archive's token routes are specified (design 3.3), with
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
const CLOUD = 'https://mainnetrpc.xerisweb.com/history';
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
    wrap('tokens/receivers:', innerCursor([2, 'xeris usdc'])), // an ID outside the pattern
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
    '/api/history/tokens/meta', '/api/history/tokens/meta?ids=', '/api/history/tokens/meta?ids=a,,b', '/api/history/tokens/meta?ids=a,a',
    '/api/history/tokens/meta?ids=' + Array.from({length: 26}, (_, n) => 't' + n).join(','), '/api/history/tokens/meta?ids=a%20b',
    '/api/history/tokens/meta?ids=' + Array.from({length: 9}, (_, n) => String(n).repeat(128)).join(','),
  ]) assert.equal((await call(handle, path)).status, 400, path);
  for (const path of ['/api/history/tokens', '/api/history/token/lp_mvmnt_764612/holders', '/api/history/tokens/maker'])
    assert.equal((await call(handle, path)).status, 404, path);
  assert.deepEqual(urls, []);
  assert.deepEqual(adapter.calls, []);
  // Letters and digits of any script, spaces, "_" and "-" are taken; the archive gets the NFKC form.
  for (const [q, sent] of [['ペペ', 'ペペ'], ['ＸＲＳ', 'XRS'], ['Wrapped XRS', 'Wrapped+XRS'], ['x_usdc-2', 'x_usdc-2']]) {
    const before = urls.length;
    await call(handle, '/api/history/tokens/search?q=' + encodeURIComponent(q));
    assert.equal(urls[before], CLOUD + '/tokens/search?q=' + (sent === 'ペペ' ? encodeURIComponent(sent) : sent), q);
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

test('the CDN may share the listed first pages for 15 seconds; every other answer stays no-store', async () => {
  const {handle} = fn(path => path.startsWith('/tokens/search?q=') ? reply(envelope([], {more: false})) : archive()(path));
  const shared = ['/api/history/tokens/receivers', '/api/history/tokens/newest', '/api/history/token/lp_mvmnt_764612',
    '/api/history/token/lp_mvmnt_764612/moves', '/api/history/tokens/search?q=MVMNT', '/.netlify/functions/history/tokens/search?q=Wrapped+XRS',
    '/api/history/tokens/search?q=%E3%83%9A%E3%83%9A'];
  for (const path of shared) {
    const result = await call(handle, path);
    assert.equal(result.status, 200, path);
    assert.equal(result.headers.get('netlify-cdn-cache-control'), 'public, s-maxage=15', path);
    assert.equal(result.headers.get('netlify-vary'), 'query', path);
    assert.equal(result.headers.get('cache-control'), 'no-store', path);
  }
  const first = await call(handle, '/api/history/tokens/receivers');
  const moves = await call(handle, '/api/history/token/lp_mvmnt_764612/moves');
  const notShared = [`/api/history/tokens/maker/${ADDRESS}`, '/api/history/tokens/meta?ids=lp_mvmnt_764612,xeris_usdc',
    '/api/history/pool/xrs-xusdc-mainnet-v1/prices', `/api/history/address/${ADDRESS}/tokens`, '/api/history/coverage',
    '/api/history/tokens/receivers?cursor=' + first.body.cursor, '/api/history/token/lp_mvmnt_764612/moves?cursor=' + moves.body.cursor,
    // Not yet in its one shared spelling: answered, but not shared, so no second copy of a search is kept.
    '/api/history/tokens/search?q=%EF%BC%B8%EF%BC%B2%EF%BC%B3', '/api/history/tokens/search?q=Wrapped%20XRS', '/api/history/tokens/search?q=%20MVMNT'];
  for (const path of notShared) {
    const result = await call(handle, path);
    assert.ok([200, 404].includes(result.status), path);
    assert.equal(result.headers.get('netlify-cdn-cache-control'), null, path);
    assert.equal(result.headers.get('cache-control'), 'no-store', path);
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

test('a token record with its registry fields at the top of data is passed on in the nested form', async () => {
  const {token, ...rest} = record();
  const table = answers(); table['/token/lp_mvmnt_764612'] = envelope({...token, ...rest});
  const {handle} = fn(archive(table));
  const result = await call(handle, '/api/history/token/lp_mvmnt_764612');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.data, record());
});

test('the search text rule: one leading $ and outer spaces go only in the browser, then NFKC, 1 to 64 letters or digits', () => {
  assert.equal(tokenSearchText('$MVMNT', {loose: true}), 'MVMNT');
  assert.equal(tokenSearchText('  ＸＲＳ  ', {loose: true}), 'XRS');
  assert.equal(tokenSearchText('$MVMNT'), null);
  assert.equal(tokenSearchText('ﾍﾟﾍﾟ'), 'ペペ');
  assert.equal(tokenSearchText('a'.repeat(64)), 'a'.repeat(64));
  for (const refused of ['', ' ', '--', 'a'.repeat(65), 'a/b', 'a.b', '🚀', '\ud800', 'x\u0000', null, 42]) assert.equal(tokenSearchText(refused, {loose: true}), null, String(refused));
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

// Synthetic data only: fake registries stand in for the node, and no network is used.
// Covers the token reads that cost the same with 2 tokens or a million: one token by its exact
// ID, one page of a list, one page of holders, a launch, a pool, symbols for amounts, and the
// Testnet name search.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {NETWORKS} from '../src/network.mjs';
import {createExplorerAPI, NETWORK_META, ARCHIVE_META_WAIT_MS, launchState as launchStateOf} from '../src/explorer-api.mjs';
import {NETWORK_TOKENS} from '../src/verified-tokens.mjs';
import {proxyResponse, routeRequest} from '../src/proxy.mjs';
import {ID_ORDER, TOP, TOP_RUN, cursorPast, isCursorText, isTokenId, justBelow, searchText, sortsBefore} from '../src/token-ids.mjs';

const answer = (value, network, headers = {}) => new Response(JSON.stringify(value), {headers: {'x-xeris-network': network,
  ...(network === 'mainnet' ? {'x-xeris-chain-id': NETWORKS.mainnet.chainId} : {}), ...headers}});
const identity = network => answer({success: true, data: {slot: 27201, hash: NETWORKS[network].checkpointHash}}, network);
const isIdentity = (network, path) => path === (network === 'mainnet' ? '/identity/checkpoint' : '/v2/block/slot/27201');

// A node that keeps its tokens in byte order of ID and honours limit and after, as Mainnet's does.
// The rows are made only when read, so a registry of a million costs nothing until a page is asked for.
function fakeRegistry(size, {idOf = i => 'tok_' + String(i).padStart(7, '0'), honourLimit = true} = {}) {
  const ids = Array.from({length: size}, (_, i) => idOf(i)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const row = id => ({token_id: id, name: 'Name ' + id, symbol: 'S' + id.slice(-4), decimals: 9, current_supply: '1000', max_supply: '1000',
    mint_authority: '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL', mint_policy: 'Standard', created_slot: 5});
  return {ids, list(query) {
    const limit = Math.max(1, Math.min(100, Number(query.get('limit') || 100)));
    const after = query.get('after');
    // The first ID sorting after the cursor, by binary search.
    let low = 0, high = ids.length;
    if (after !== null) while (low < high) { const mid = (low + high) >> 1; if (ids[mid] <= after) low = mid + 1; else high = mid; }
    const taken = ids.slice(low, honourLimit ? low + limit : ids.length);
    const more = low + taken.length < ids.length;
    return {success: true, count: ids.length, data: taken.map(row), next_after: more ? taken.at(-1) : null};
  }};
}
function nodeAPI(network, routes, options = {}) {
  const calls = [];
  const api = createExplorerAPI(network, {cacheStorage: null, ...options, fetchImpl: async url => {
    const path = url.slice(`/networks/${network}`.length);
    if (isIdentity(network, path)) return identity(network);
    calls.push(path);
    const target = new URL(path, 'https://node.invalid');
    const reply = routes(target.pathname, target.searchParams, path);
    return reply instanceof Response ? reply : answer(reply ?? {success: false, error: 'Not found'}, network);
  }});
  return {api, calls};
}

test('the cursor just below each ID leaves no room for another ID', () => {
  assert.equal(ID_ORDER, [...ID_ORDER].sort().join(''), 'the alphabet is in byte order');
  const pad = TOP.repeat(TOP_RUN);
  assert.equal(TOP, '\u{10FFFF}'); assert.equal(TOP_RUN, 32);
  assert.equal(justBelow('-'), ',' + pad);
  assert.equal(justBelow('a-'), 'a,' + pad);
  assert.equal(justBelow('0'), '/' + pad);
  assert.equal(justBelow('A'), '@' + pad);
  assert.equal(justBelow('a'), '`' + pad);
  assert.equal(justBelow('_'), '^' + pad);
  assert.equal(justBelow('xeris_usdc'), 'xeris_usdb' + pad);
  for (const bad of ['', 'a b', 'a'.repeat(129), 'é', null]) assert.throws(() => justBelow(bad));
  for (const id of ['-', '0', '9', 'A', 'Z', '_', 'a', 'z', 'a-', 'a0', 'ab', 'lp_mvmnt_764612', 'z'.repeat(128)]) {
    assert.ok(isCursorText(justBelow(id)), id); assert.ok(sortsBefore(justBelow(id), id), id);
  }
  // The node does not keep IDs to the usual characters. An ID made to sit just under a token,
  // whatever it is written with, sorts before the cursor, so the token is still the first row after it.
  for (const [id, squatters] of [
    ['xeris_usdc', ['xeris_usdb', 'xeris_usdb~', 'xeris_usdb{', 'xeris_usdb' + 'z'.repeat(300), 'xeris_usdb\u00e9', 'xeris_usdb\uffff', 'xeris_usdb\u{10FFFE}', 'xeris_usdb' + TOP.repeat(TOP_RUN - 1) + '~']],
    ['abA', ['ab:', 'ab@', 'ab9zzz', 'ab@~~~', 'ab@' + TOP]],
    ['a-', ['a', 'a ', 'a,', 'a,~', 'a+zzz']],
    ['-', ['', ' ', ',', ',~~']]])
    for (const squatter of squatters) assert.ok(sortsBefore(squatter, justBelow(id)), `${JSON.stringify(squatter)} would hide ${id}`);
  // Only an ID that holds the whole run of the top character can sort in between.
  const between = justBelow('xeris_usdc') + 'x';
  assert.ok(sortsBefore(justBelow('xeris_usdc'), between)); assert.ok(sortsBefore(between, 'xeris_usdc'));
  // The order is the order of the text's bytes, not of its UTF-16 units.
  assert.equal(sortsBefore('\uffff', TOP), true); assert.equal('\uffff' < TOP, false);
  assert.equal(sortsBefore('a', 'a'), false); assert.equal(sortsBefore('a', 'ab'), true); assert.equal(sortsBefore('b', 'ab'), false);
});
test('IDs, cursors and searched text each have their own rule', () => {
  assert.equal(isTokenId('lp_mvmnt_764612'), true);
  for (const bad of ['', 'a b', 'a/b', 'a'.repeat(129), 7]) assert.equal(isTokenId(bad), false);
  // A cursor is the last ID of a page, and IDs may hold any text: refusing one would stop the list for everyone.
  for (const good of ['with space', '~!@#$%^&*()', 'a'.repeat(256), ' ', 'café', 'ペペ', justBelow('z'.repeat(128))]) assert.equal(isCursorText(good), true, good);
  for (const bad of ['', 'a'.repeat(257), 'tab\there', 'new\nline', 'del\u007f', 'c1\u0085', '\ud800', 'x\udc00', null]) assert.equal(isCursorText(bad), false);
  assert.equal(searchText('  $PEPE '), 'PEPE');
  assert.equal(searchText('ＰＥＰＥ'), 'PEPE');
  assert.equal(searchText('Wrapped XRS'), 'Wrapped XRS');
  assert.equal(searchText('ペペ'), 'ペペ');
  assert.equal(searchText('$'.repeat(2) + 'A'), null, 'only one $ is removed');
  for (const bad of ['', '   ', 'pe.pe', '<b>', 'a'.repeat(65), null]) assert.equal(searchText(bad), null);
  assert.equal(searchText('ペ'.repeat(64)), 'ペ'.repeat(64));
});
test('searched text follows every case of the one written rule, token_search.json', () => {
  const {vectors} = JSON.parse(readFileSync(new URL('../services/history-index/token_search.json', import.meta.url), 'utf8'));
  assert.equal(vectors.length, 37);
  for (const {in: text, out} of vectors) assert.equal(searchText(text), out, JSON.stringify(text));
  // Over 1,024 UTF-16 units is refused before anything else, even when trimming would leave a name.
  assert.equal(searchText(' '.repeat(1020) + 'PEPE'), 'PEPE');
  assert.equal(searchText(' '.repeat(1021) + 'PEPE'), null);
  assert.equal(searchText('😀'.repeat(512)), null);
  // Broken text (a lone surrogate) is refused, wherever it stands.
  for (const broken of ['\ud800PEPE', 'PEPE\udc00', 'PE\ud83dPE', ' PEPE\ud800 ']) assert.equal(searchText(broken), null, JSON.stringify(broken));
  // White space is Unicode's own list: U+FEFF is not white space and stays (and is refused);
  // U+0085 and U+2028 are, and go from the ends.
  assert.equal(searchText('﻿PEPE'), null);
  assert.equal(searchText('\u0085PEPE '), 'PEPE');
  // A digit carries marks like a letter; a mark after a space, "_" or "-" does not.
  assert.equal(searchText('1́'), '1́');
  assert.equal(searchText('a-ि'), null);
  // Its searched form is its own searched form.
  for (const {out} of vectors) if (out !== null) assert.equal(searchText(out), out, out);
});

test('one Mainnet token is one read, found and not found, in registries of 5,000 and 1,000,000', async () => {
  for (const size of [5_000, 1_000_000]) {
    const registry = fakeRegistry(size);
    const {api, calls} = nodeAPI('mainnet', (path, query) => path === '/v2/tokens' ? registry.list(query) : null);
    for (const id of [registry.ids[0], registry.ids[size >> 1], registry.ids.at(-1)]) {
      const before = calls.length;
      assert.equal((await api.token(id)).token_id, id);
      assert.equal(calls.length - before, 1, 'one read per token');
      assert.match(calls.at(-1), /^\/v2\/tokens\?limit=1&after=/);
    }
    // An ID between two others, past the last, and before the first: not found, never another token.
    for (const id of ['tok_0000000a', 'zzz', '-']) {
      const before = calls.length;
      assert.equal(await api.token(id), null, id);
      assert.equal(calls.length - before, 1);
    }
  }
});
test('IDs made of "-" are read like any other, one read each', async () => {
  const registry = fakeRegistry(4, {idOf: i => ['-', 'a', 'a-', 'a--'][i]});
  const {api, calls} = nodeAPI('mainnet', (path, query) => path === '/v2/tokens' ? registry.list(query) : null);
  const pad = encodeURIComponent(TOP.repeat(TOP_RUN));
  assert.equal((await api.token('-')).token_id, '-');
  assert.equal(calls.at(-1), '/v2/tokens?limit=1&after=%2C' + pad);
  assert.equal((await api.token('a-')).token_id, 'a-');
  assert.equal(calls.at(-1), '/v2/tokens?limit=1&after=a%2C' + pad);
  assert.equal((await api.token('a--')).token_id, 'a--');
  assert.equal((await api.token('a')).token_id, 'a');
  assert.equal(calls.filter(path => path.startsWith('/v2/tokens')).length, 4);
});
// A node that lists in the byte order of the IDs, whatever they are written with.
function byteRegistry(ids) {
  const sorted = [...ids].sort((a, b) => (a === b ? 0 : sortsBefore(a, b) ? -1 : 1));
  return query => {
    const after = query.get('after'), limit = Number(query.get('limit') || 100);
    const rows = sorted.filter(id => after == null || sortsBefore(after, id)).slice(0, limit);
    return {success: true, count: sorted.length, data: rows.map(id => ({token_id: id, symbol: 'S', name: 'N', decimals: 9})), next_after: null};
  };
}
test('an ID made to sit just under a token cannot hide it', async () => {
  // Before the cursor was tightened, each of these rows was answered instead of the token after it,
  // and the real token's page said "Token not found".
  const ids = ['xeris_usdb', 'xeris_usdb~', 'xeris_usdb{squat', 'xeris_usdb\u00e9', 'xeris_usdb' + 'z'.repeat(200), 'xeris_usdc',
    'xrs_nativ', 'xrs_nativd~', 'xrs_nativ`', 'xrs_native', 'abA', 'ab:', 'ab@~'];
  const {api, calls} = nodeAPI('mainnet', (path, query) => path === '/v2/tokens' ? byteRegistry(ids)(query) : null);
  for (const id of ['xeris_usdc', 'xrs_native', 'abA']) {
    const before = calls.length;
    assert.equal((await api.token(id)).token_id, id);
    assert.equal(calls.length - before, 1, `${id} is one read`);
  }
  assert.equal(await api.token('xeris_usdd', {optional: true}), null);
});
test('an ID that holds the cursor itself is looked past, and a wall of them is never "no such token"', async () => {
  const cursor = justBelow('xeris_usdc');
  // Two such IDs: the token is found by one wider read from the same cursor.
  const two = nodeAPI('mainnet', (path, query) => byteRegistry([cursor + 'a', cursor + 'b', 'xeris_usdc', 'xrs_native'])(query));
  assert.equal((await two.api.token('xeris_usdc')).token_id, 'xeris_usdc');
  assert.deepEqual(two.calls.filter(path => path.startsWith('/v2/tokens')).map(path => new URL(path, 'https://x.invalid').searchParams.get('limit')), ['1', '100']);
  assert.equal(new URL(two.calls.at(-1), 'https://x.invalid').searchParams.get('after'), cursor);
  // The token does not exist: the wider read reaches a row past where it would be.
  const absent = nodeAPI('mainnet', (path, query) => byteRegistry([cursor + 'a', 'xrs_native'])(query));
  assert.equal(await absent.api.token('xeris_usdc', {optional: true}), null);
  // The list ends inside the gap: nothing more can follow, so the token does not exist.
  const ends = nodeAPI('mainnet', (path, query) => byteRegistry([cursor + 'a'])(query));
  assert.equal(await ends.api.token('xeris_usdc', {optional: true}), null);
  // A hundred of them: the token may or may not follow, so the answer is unreadable, not "not found".
  const wall = nodeAPI('mainnet', (path, query) => byteRegistry([...Array.from({length: 100}, (_, i) => cursor + String(i).padStart(3, '0')), 'xeris_usdc'])(query));
  await assert.rejects(wall.api.token('xeris_usdc', {optional: true}), {code: 'INVALID_RESPONSE'});
  // A wider answer that is not a list of rows is refused too.
  const broken = nodeAPI('mainnet', (path, query) => query.get('limit') === '1' ? {success: true, data: [{token_id: cursor + 'a'}], next_after: null} : {success: true, data: [5]});
  await assert.rejects(broken.api.token('xeris_usdc', {optional: true}), {code: 'INVALID_RESPONSE'});
});
test('an exact read that answers another order or a longer page still names only the token asked for', async () => {
  // The node ignores limit: the first row is still the one wanted.
  const loose = fakeRegistry(500, {honourLimit: false});
  const {api} = nodeAPI('mainnet', (path, query) => loose.list(query));
  assert.equal((await api.token(loose.ids[10])).token_id, loose.ids[10]);
  // A node in another order answers some other row first: that is "not found", not the other token.
  const other = nodeAPI('mainnet', () => ({success: true, data: [{token_id: 'xrs_native'}], next_after: null}));
  assert.equal(await other.api.token('xeris_usdc'), null);
  // An ID the routes cannot carry is never read and answers null, as interface 7.1 fixes: a page
  // tells it apart from a missing token with isTokenId(), never by a failed read that offers a retry.
  for (const id of ['with space', '', 'a'.repeat(129)]) assert.equal(await other.api.token(id), null);
  assert.equal(other.calls.length, 1);
  const testnet = nodeAPI('testnet', () => ({success: true, data: []}));
  assert.equal(await testnet.api.token('spaced id 0'), null);
  assert.equal(testnet.calls.length, 0);
});
test('an unreadable exact answer is never "no such token"', async () => {
  // A first row that is not a token record.
  for (const row of [5, null, 'xeris_usdc', [], {token_id: 7}]) {
    const {api} = nodeAPI('mainnet', () => ({success: true, data: [row], next_after: null}));
    await assert.rejects(api.token('xeris_usdc', {optional: true}), {code: 'INVALID_RESPONSE'}, JSON.stringify(row));
  }
  // No row at all: nothing sorts at or after the ID, so there is no such token.
  assert.equal(await nodeAPI('mainnet', () => ({success: true, data: [], next_after: null})).api.token('xeris_usdc'), null);
  // The wider read: a short page proves the end of the list only when the node says nothing follows.
  const cursor = justBelow('xeris_usdc');
  const short = next => nodeAPI('mainnet', () => ({success: true, data: [{token_id: cursor + 'a'}], next_after: next}));
  assert.equal(await short(null).api.token('xeris_usdc', {optional: true}), null);
  await assert.rejects(short(cursor + 'a').api.token('xeris_usdc', {optional: true}), {code: 'INVALID_RESPONSE'});
  // Testnet: a row that is not a record is an unreadable answer too.
  const testnet = nodeAPI('testnet', () => ({success: true, data: [5]}));
  await assert.rejects(testnet.api.token('lp_mvmnt_764612', {optional: true}), {code: 'INVALID_RESPONSE'});
});
test('a Testnet token past the registry limits says so: the network answered, and trying again will not help', async () => {
  const {api} = nodeAPI('testnet', () => new Response('{}', {status: 502, headers: {'x-xeris-network': 'testnet', 'x-xeris-error': 'too_large'}}));
  await assert.rejects(api.token('lp_mvmnt_764612'), {code: 'TOO_LARGE_REGISTRY', retryable: false});
  // Any other failure keeps its own code and its retry.
  const down = nodeAPI('testnet', () => new Response('{}', {status: 502, headers: {'x-xeris-network': 'testnet'}}));
  await assert.rejects(down.api.token('lp_mvmnt_764612'), {code: 'HTTP_ERROR', retryable: true});
  const slow = nodeAPI('testnet', () => new Response('{}', {status: 502, headers: {'x-xeris-network': 'testnet', 'x-xeris-error': 'timeout'}}));
  await assert.rejects(slow.api.token('lp_mvmnt_764612'), {code: 'TIMEOUT'});
});
test('one Testnet token is one exact token_id read', async () => {
  const {api, calls} = nodeAPI('testnet', (path, query) => ({success: true, data: [{token_id: query.get('token_id'), decimals: 9, mint_policy: 'Standard'}]}));
  assert.equal((await api.token('lp_mvmnt_764612')).mint_policy, 'Standard');
  assert.deepEqual(calls, ['/v2/tokens?token_id=lp_mvmnt_764612']);
});

test('a page of tokens is one read at any size, and its cursor leads to the next page', async () => {
  for (const size of [5_000, 1_000_000]) {
    const registry = fakeRegistry(size);
    const {api, calls} = nodeAPI('mainnet', (path, query) => registry.list(query));
    const first = await api.page('tokens');
    assert.equal(first.rows.length, 25); assert.equal(first.total, size); assert.equal(first.cut, false);
    assert.equal(first.next, registry.ids[24]);
    const second = await api.page('tokens', {after: first.next});
    assert.equal(second.rows[0].token_id, registry.ids[25]);
    assert.deepEqual(calls, ['/v2/tokens?limit=25', `/v2/tokens?limit=25&after=${registry.ids[24]}`]);
  }
});
test('a page cuts an answer longer than asked and goes on from the last row it kept', async () => {
  // Pools and contracts may ignore limit (Mainnet's pool route is not known to honour it).
  const pools = Array.from({length: 66}, (_, i) => ({pool_id: 'pool_' + String(i).padStart(2, '0')}));
  const {api, calls} = nodeAPI('mainnet', (path, query) => {
    const after = query.get('after'), at = after === null ? 0 : pools.findIndex(pool => pool.pool_id > after);
    return {success: true, count: 66, pools: at < 0 ? [] : pools.slice(at), next_after: null};
  });
  const first = await api.page('pools');
  assert.equal(first.rows.length, 25); assert.equal(first.cut, true); assert.equal(first.next, 'pool_24'); assert.equal(first.total, 66);
  const second = await api.page('pools', {after: first.next});
  assert.equal(second.rows[0].pool_id, 'pool_25'); assert.equal(second.next, 'pool_49');
  const third = await api.page('pools', {after: second.next});
  assert.equal(third.rows.length, 16); assert.equal(third.next, null); assert.equal(third.cut, false); assert.equal(third.stopped, false);
  assert.equal(calls.length, 3);
});
test('a page of a node that ignores after (Testnet) is read from the row after the cursor', async () => {
  const contracts = Array.from({length: 195}, (_, i) => ({contract_id: 'c' + (1000 - i)}));
  const {api} = nodeAPI('testnet', () => ({success: true, count: 195, contracts}));
  const first = await api.page('contracts');
  assert.equal(first.next, 'c976');
  const second = await api.page('contracts', {after: first.next});
  assert.equal(second.rows[0].contract_id, 'c975'); assert.equal(second.rows.length, 25);
  const last = await api.page('contracts', {after: 'c809'});
  assert.deepEqual(last.rows.map(row => row.contract_id), ['c808', 'c807', 'c806']); assert.equal(last.next, null);
  // Testnet's token list has no pages: it is the network's own tokens and the newest ones.
  await assert.rejects(api.page('tokens', {after: 'a'}), {code: 'INVALID_REQUEST'});
});
test('an ID with a space as the next cursor pages on', async () => {
  const {api, calls} = nodeAPI('mainnet', (path, query) => query.get('after') === null
    ? {success: true, data: [{token_id: 'a'}, {token_id: 'odd id'}], next_after: 'odd id'}
    : {success: true, data: [{token_id: 'p'}], next_after: null});
  const first = await api.page('tokens', {limit: 2});
  assert.equal(first.next, 'odd id'); assert.equal(first.stopped, false);
  const second = await api.page('tokens', {limit: 2, after: first.next});
  assert.equal(second.rows[0].token_id, 'p');
  assert.equal(calls.at(-1), '/v2/tokens?limit=2&after=odd%20id');
  // The proxy sends it on to the node in the same spelling.
  let target;
  await proxyResponse(new Request('https://explorer.example/networks/mainnet' + calls.at(-1)), {
    fetchImpl: async url => { target = url; return new Response('{"success":true,"data":[]}', {headers: {'content-type': 'application/json'}}); }});
  assert.equal(target, 'https://explorer-api.xerisweb.com/v2/tokens?limit=2&after=odd%20id');
});
test('a repeated, empty or unprintable cursor stops the pager', async () => {
  for (const next of ['same', '', '\ud800', 'a'.repeat(257), 'ab\u0007', 5]) {
    const {api} = nodeAPI('mainnet', () => ({success: true, data: [{token_id: 'x'}], next_after: next}));
    const result = await api.page('tokens', {after: 'same'});
    assert.equal(result.next, null, String(next)); assert.equal(result.stopped, true);
  }
  // An ID written with other letters is a cursor like any other: one such token must not end the list.
  for (const next of ['é', 'ペペ', 'with space']) {
    const {api} = nodeAPI('mainnet', () => ({success: true, data: [{token_id: 'x'}], next_after: next}));
    assert.deepEqual(await api.page('tokens', {after: 'same'}).then(page => [page.next, page.stopped]), [next, false]);
  }
  // A cut whose last row is the cursor itself cannot advance.
  const {api} = nodeAPI('mainnet', () => ({success: true, data: [{token_id: 'b'}, {token_id: 'c'}], next_after: null}));
  assert.deepEqual(await api.page('tokens', {limit: 1, after: 'a'}).then(page => [page.next, page.stopped]), ['b', false]);
  const twice = ['a', ...Array.from({length: 24}, (_, i) => 'r' + String(i).padStart(2, '0')), 'a', 'z'].map(id => ({token_id: id}));
  const looping = nodeAPI('mainnet', () => ({success: true, data: twice, next_after: null}));
  assert.deepEqual(await looping.api.page('tokens', {after: 'a'}).then(page => [page.rows.length, page.cut, page.next, page.stopped]), [25, true, null, true]);
  // An empty ID goes on from the first text after it that can be sent.
  const blank = nodeAPI('mainnet', () => ({success: true, data: [{token_id: ''}, {token_id: 'c'}], next_after: null}));
  assert.deepEqual(await blank.api.page('tokens', {limit: 1}).then(page => [page.next, page.stopped]), [' ', false]);
});
test('the cursor past an ID that cannot be sent passes over only IDs that could not be sent either', () => {
  for (const id of ['a', 'with space', 'ペペ', 'a'.repeat(256)]) assert.equal(cursorPast(id), id);
  assert.equal(cursorPast('zz_ctl\u0007'), 'zz_ctl ');
  assert.equal(cursorPast('zz\u0000tail'), 'zz ');
  assert.equal(cursorPast('del\u007f'), 'del\u00a0');
  assert.equal(cursorPast('c1\u0085x'), 'c1\u00a0');
  assert.equal(cursorPast(''), ' ');
  const long = 'zz_long' + 'x'.repeat(300);
  assert.equal(cursorPast(long), long.slice(0, 254) + TOP);
  // Never half a character: a cut that would split a pair keeps the pair out.
  const pairs = 'a' + '😀'.repeat(200);
  assert.equal(cursorPast(pairs), pairs.slice(0, 253) + TOP);
  for (const id of ['zz_ctl\u0007', 'del\u007f', 'c1\u0085x', '', long, pairs, 'x\ty' + 'z'.repeat(400)]) {
    const cursor = cursorPast(id);
    assert.ok(isCursorText(cursor), JSON.stringify(id)); assert.ok(sortsBefore(id, cursor), JSON.stringify(id));
  }
  // What sorts between the ID and its cursor could not be a cursor itself.
  for (const [id, between] of [['zz_ctl\u0007', ['zz_ctl\u0008', 'zz_ctl\u001f~']], ['del\u007f', ['del\u0080', 'del\u009fz']]])
    for (const other of between) { assert.ok(sortsBefore(id, other) && sortsBefore(other, cursorPast(id))); assert.equal(isCursorText(other), false); }
  for (const bad of [null, 5, '\ud800', 'a' + '\udc00'.repeat(3)]) assert.equal(cursorPast(bad), null);
  // An ID that is the top character all the way past the cut has no text after it short enough.
  assert.equal(cursorPast(TOP.repeat(200)), null);
});
test('one token with a control character or an over-long ID never stops the list (tokens, pools and contracts)', async () => {
  // Before, the pager stopped at such a row ('The list cannot be read past this point.'), and every later token was out of reach.
  const ctl = 'zz_ctl\u0007', long = 'zz_long' + 'x'.repeat(300);
  for (const [kind, key, idKey] of [['tokens', 'data', 'token_id'], ['pools', 'pools', 'pool_id'], ['contracts', 'contracts', 'contract_id']]) {
    for (const trap of [ctl, long]) {
      const ids = [...Array.from({length: 24}, (_, i) => 'zz_a' + String(i).padStart(2, '0')), trap, 'zz_more', 'zz_zafter'].sort((a, b) => sortsBefore(a, b) ? -1 : 1);
      const routes = (path, query, raw, limit = Number(query.get('limit'))) => {
        const after = query.get('after');
        const rows = ids.filter(id => after === null || sortsBefore(after, id));
        const taken = rows.slice(0, limit), more = taken.length < rows.length;
        return {success: true, count: ids.length, [key]: taken.map(id => ({[idKey]: id})), next_after: more ? taken.at(-1) : null};
      };
      const {api, calls} = nodeAPI('mainnet', routes);
      const first = await api.page(kind);
      assert.equal(first.rows.at(-1)[idKey], trap); assert.equal(first.stopped, false, kind);
      assert.equal(first.next, cursorPast(trap));
      const second = await api.page(kind, {after: first.next});
      assert.deepEqual(second.rows.map(row => row[idKey]), ['zz_more', 'zz_zafter'], kind);
      // The proxy takes the cursor and sends it on.
      assert.doesNotThrow(() => routeRequest('/networks/mainnet' + calls.at(-1)));
      // A node that sends more than asked (and no cursor) is cut and carried on the same way.
      const loose = nodeAPI('mainnet', (path, query, raw) => ({...routes(path, query, raw, 100), next_after: null}));
      const cut = await loose.api.page(kind);
      assert.equal(cut.cut, true); assert.equal(cut.next, cursorPast(trap)); assert.equal(cut.stopped, false);
    }
  }
});
test('a page refuses a bad request and a bad answer', async () => {
  const {api, calls} = nodeAPI('mainnet', () => ({success: true, data: [1, 2]}));
  for (const [kind, options] of [['blocks', {}], ['tokens', {limit: 0}], ['tokens', {limit: 101}], ['tokens', {after: ''}], ['tokens', {after: 'a'.repeat(257)}], ['tokens', {after: 'tab\there'}]])
    await assert.rejects(api.page(kind, options), {code: 'INVALID_REQUEST'});
  assert.equal(calls.length, 0);
  await assert.rejects(api.page('tokens'), {code: 'INVALID_RESPONSE'});
});
test('only a first page is kept for an outage', async () => {
  const values = new Map();
  const cacheStorage = {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)};
  const {api} = nodeAPI('mainnet', () => ({success: true, data: [{token_id: 'a'}], next_after: null}), {cacheStorage});
  await api.page('tokens');
  await api.page('tokens', {after: 'a'});
  const kept = [...values.keys()].filter(key => key.includes(':verified:')).map(key => decodeURIComponent(key.split(':mainnet:')[1]));
  assert.deepEqual(kept.filter(path => path.startsWith('/v2/tokens')), ['/v2/tokens?limit=25']);
});
test('a record, block or account answer past the size limits keeps the plain failure, never "too many"', async () => {
  const notices = [];
  const {api} = nodeAPI('mainnet', () => new Response('{}', {status: 502, headers: {'x-xeris-network': 'mainnet', 'x-xeris-error': 'too_large'}}),
    {onError: message => notices.push(message)});
  for (const read of [() => api.contract('xeris_pq_keys'), () => api.block(123)])
    await assert.rejects(read(), e => e.code !== 'TOO_MANY' && e.retryable === true && !/Too many/.test(e.message));
  assert.ok(notices.length > 0 && notices.every(message => !/Too many/.test(message)));
});
test('a Testnet list past the size limits is "too many", not a failed read', async () => {
  const {api} = nodeAPI('testnet', () => new Response('{}', {status: 502, headers: {'x-xeris-network': 'testnet', 'x-xeris-error': 'too_large'}}));
  await assert.rejects(api.page('pools'), {code: 'TOO_MANY'});
  await assert.rejects(api.holdersPage('lp_mvmnt_764612'), {code: 'TOO_MANY'});
  const big = nodeAPI('testnet', () => new Response(new Uint8Array(4_194_305), {headers: {'x-xeris-network': 'testnet'}}));
  await assert.rejects(big.api.page('contracts'), {code: 'TOO_MANY'});
});

const holders = n => Array.from({length: n}, (_, i) => ({address: 'Holder' + String(i).padStart(3, '0') + 'x'.repeat(30), balance: 10}));
test('a holders page is complete only when its length equals the count and nothing follows', async () => {
  const cases = [
    [{holder_count: 3, holders: holders(3), next_after: null}, true],
    [{holder_count: 3, holders: holders(3)}, true], // Testnet sends no cursor at all.
    [{holder_count: 4, holders: holders(3), next_after: null}, false],
    [{holder_count: 3, holders: holders(3), next_after: holders(3)[2].address}, false],
    [{holder_count: 0, holders: [], next_after: null}, true],
    [{holders: holders(3), next_after: null}, false],
    [{holder_count: 30, holders: holders(30), next_after: null}, false], // cut to 25
  ];
  for (const [reply, complete] of cases) {
    const {api, calls} = nodeAPI('mainnet', () => ({token_id: 'tok', ...reply}));
    const page = await api.holdersPage('tok');
    assert.equal(page.complete, complete, JSON.stringify(reply).slice(0, 80));
    assert.equal(page.total, reply.holder_count ?? null);
    assert.ok(page.rows.length <= 25);
    assert.deepEqual(calls, ['/v2/token/tok/holders?limit=25']);
  }
  // A later page is never the whole list, and a wallet's balance asks for up to 100.
  const {api, calls} = nodeAPI('mainnet', () => ({token_id: 'tok', holder_count: 40, holders: holders(40), next_after: null}));
  const first = await api.holdersPage('tok');
  const second = await api.holdersPage('tok', {after: first.next});
  assert.equal(second.rows[0].address, holders(40)[25].address); assert.equal(second.complete, false); assert.equal(second.next, null);
  assert.equal((await api.holdersPage('tok', {limit: 100})).complete, true);
  assert.equal(calls.at(-1), '/v2/token/tok/holders?limit=100');
  // Even when a later page happens to hold as many rows as the count.
  const later = nodeAPI('mainnet', () => ({token_id: 'tok', holder_count: 3, holders: holders(3), next_after: null}));
  const after = await later.api.holdersPage('tok', {after: 'Earlier' + 'x'.repeat(30)});
  assert.equal(after.rows.length, 3); assert.equal(after.complete, false);
});
test('a holders page refuses another token and bad cursors', async () => {
  const {api} = nodeAPI('mainnet', () => ({token_id: 'other', holder_count: 0, holders: []}));
  await assert.rejects(api.holdersPage('tok'), {code: 'RECORD_MISMATCH'});
  await assert.rejects(api.holdersPage('with space'), {code: 'INVALID_IDENTIFIER'});
  await assert.rejects(api.holdersPage('tok', {after: 'a b'}), {code: 'INVALID_REQUEST'});
  const odd = nodeAPI('mainnet', () => ({token_id: 'tok', holder_count: 9, holders: holders(2), next_after: 'not an address'}));
  assert.deepEqual(await odd.api.holdersPage('tok').then(page => [page.next, page.stopped, page.complete]), [null, true, false]);
});

const launchState = {created_slot: 1615803, creator: 'CHxEFDgpLeAcvPHgLpY4MHSNjbVdMQ5obyCpyPTj6RZQ', creator_reward_bps: 100,
  description: 'A plain description', dex_pool_id: 'lp_mvmnt_764612_xrs_pool', finalized: true, image_url: 'https://image.invalid/x.png',
  name: 'Xeris MoVeMeNT', symbol: 'MVMNT', target_liquidity_xrs: 10000000000000, token_id: 'lp_mvmnt_764612', tokens_remaining: 0,
  total_supply: 1000000000000000000, trade_count: 1, xeris_fees_accrued: 2517900000000, xrs_collected: 321212100000000};
test('a launch is one contract read, with raw amounts and nothing guessed', async () => {
  const {api, calls} = nodeAPI('testnet', path => path === '/v2/contract/mvmnt_764612'
    ? {success: true, contract: {contract_id: 'mvmnt_764612', contract_type: 'Launchpad', is_active: true, owner: launchState.creator, state: {Launchpad: launchState}}}
    : path === '/v2/contract/open_launch'
      ? {success: true, contract: {contract_id: 'open_launch', contract_type: 'Launchpad', owner: 'x', state: {Launchpad: {...launchState,
        finalized: false, dex_pool_id: null, tokens_remaining: '1000000000000000000', xrs_collected: -1, trade_count: 'many', creator: 'not base58 0OIl'}}}}
      : path === '/v2/contract/pool' ? {success: true, contract: {contract_id: 'pool', contract_type: 'Swap', owner: 'x', state: {Swap: {}}}} : null);
  assert.deepEqual(await api.launch('mvmnt_764612'), {contractId: 'mvmnt_764612', tokenId: 'lp_mvmnt_764612', creator: launchState.creator,
    raised: '321212100000000', goal: '10000000000000', left: '0', trades: 1, finished: true, poolId: 'lp_mvmnt_764612_xrs_pool',
    description: 'A plain description'});
  assert.deepEqual(calls, ['/v2/contract/mvmnt_764612']);
  // What the maker wrote is cut to a fixed length, never dropped; a value that is not text is null.
  const said = nodeAPI('testnet', path => {
    const description = {'/v2/contract/long': 'word '.repeat(1000), '/v2/contract/odd': 42, '/v2/contract/blank': ''}[path];
    return {success: true, contract: {contract_id: path.slice('/v2/contract/'.length), contract_type: 'Launchpad', owner: 'x', state: {Launchpad: {...launchState, description}}}};
  });
  assert.equal((await said.api.launch('long')).description, 'word '.repeat(1000).slice(0, 4096));
  assert.equal((await said.api.launch('odd')).description, null);
  assert.equal((await said.api.launch('blank')).description, '');
  const open = await api.launch('open_launch');
  assert.deepEqual([open.finished, open.poolId, open.left, open.raised, open.trades, open.creator], [false, null, '1000000000000000000', null, null, null]);
  // Not a launch, not held by the node, or an ID the routes cannot carry.
  assert.equal(await api.launch('pool'), null);
  assert.equal(await api.launch('missing'), null);
  assert.equal(await api.launch('with space'), null);
});
test('a pool state is one contract read of live reserves', async () => {
  const swap = {fee_bps: 30, lp_shares: {}, reserve_a: 2466055293455, reserve_b: 35101886, token_a: 'xrs_native', token_b: 'xeris_usdc', total_shares: 9302619198};
  const {api, calls} = nodeAPI('mainnet', path => ({
    '/v2/contract/xrs-xusdc-mainnet-v1': {success: true, contract: {contract_id: 'xrs-xusdc-mainnet-v1', contract_type: 'Swap', is_active: true, owner: 'o', state: {Swap: swap}}},
    '/v2/contract/big': {success: true, contract: {contract_id: 'big', contract_type: 'Swap', owner: 'o', state: {Swap: {...swap, reserve_a: '1000000000000000000'}}}},
    '/v2/contract/launch': {success: true, contract: {contract_id: 'launch', contract_type: 'Launchpad', owner: 'o', state: {Launchpad: launchState}}},
    '/v2/contract/broken': {success: true, contract: {contract_id: 'broken', contract_type: 'Swap', owner: 'o', state: {Swap: {...swap, reserve_a: -5}}}},
    '/v2/contract/elsewhere': {success: true, contract: {contract_id: 'other', contract_type: 'Swap', owner: 'o', state: {Swap: swap}}},
  })[path]);
  assert.deepEqual(await api.poolState('xrs-xusdc-mainnet-v1'), {token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '2466055293455',
    reserve_b: '35101886', fee_bps: 30, is_active: true});
  assert.deepEqual(calls, ['/v2/contract/xrs-xusdc-mainnet-v1']);
  const big = await api.poolState('big');
  assert.equal(big.reserve_a, '1000000000000000000'); assert.equal(big.is_active, null);
  assert.equal(await api.poolState('launch'), null);
  assert.equal(await api.poolState('missing'), null);
  // Every wrong-shaped answer and every refused request keeps one wording, so none is a new text to translate.
  await assert.rejects(api.poolState('broken'), {code: 'INVALID_RESPONSE', message: 'Invalid public response'});
  await assert.rejects(api.page('tokens', {limit: 0}), {code: 'INVALID_REQUEST', message: 'Invalid request'});
  await assert.rejects(api.holdersPage('with space'), {code: 'INVALID_IDENTIFIER', message: 'Invalid request'});
  await assert.rejects(api.poolState('elsewhere'), {code: 'RECORD_MISMATCH'});
});

test('symbols for amounts: the archive first, then exact reads at most 3 at a time, each token once per visit', async () => {
  const registry = fakeRegistry(1_000_000);
  let open = 0, most = 0;
  const {api, calls} = nodeAPI('mainnet', (path, query) => registry.list(query));
  const slow = createExplorerAPI('mainnet', {cacheStorage: null, fetchImpl: async url => {
    const path = url.slice('/networks/mainnet'.length);
    if (isIdentity('mainnet', path)) return identity('mainnet');
    open++; most = Math.max(most, open);
    await new Promise(resolve => setTimeout(resolve, 2));
    open--;
    return answer(registry.list(new URL(path, 'https://node.invalid').searchParams), 'mainnet');
  }});
  const ids = registry.ids.slice(0, 10);
  const meta = await slow.tokenMeta([...ids, ids[0], 'with space']);
  assert.equal(meta.size, 10); assert.ok(most <= 3, `at most 3 at a time, saw ${most}`);
  assert.deepEqual(meta.get(ids[0]), {token_id: ids[0], symbol: 'S' + ids[0].slice(-4), name: 'Name ' + ids[0], decimals: 9});
  // The archive answers some; the rest are read from the node; a second call reads nothing.
  const archive = async wanted => ({data: wanted.slice(0, 2).map(id => ({token_id: id, symbol: 'A', name: 'Archived', decimals: 6, read_at_slot: 200}))});
  const found = await api.tokenMeta(ids.slice(0, 4), {archive});
  assert.equal(found.get(ids[0]).read_at_slot, 200); assert.equal(found.get(ids[0]).decimals, 6);
  assert.equal(found.get(ids[3]).decimals, 9);
  assert.equal(calls.length, 2);
  await api.tokenMeta(ids.slice(0, 4));
  assert.equal(calls.length, 2);
  // An archive that fails or is not ready leaves the node to answer; a token that cannot be read is
  // left out (here the third, whose read starts after "tok_0000001zzz…").
  const quiet = nodeAPI('mainnet', (path, query) => query.get('after')?.startsWith('tok_0000001') ? new Response('', {status: 503, headers: {'x-xeris-network': 'mainnet'}}) : registry.list(query));
  const partial = await quiet.api.tokenMeta(registry.ids.slice(0, 3), {archive: async () => { throw new Error('down'); }});
  assert.deepEqual([...partial.keys()].sort(), [registry.ids[0], registry.ids[1]]);
  assert.equal((await quiet.api.tokenMeta([registry.ids[3]], {archive: async () => ({notReady: {through: 1, tip: 2}})})).size, 1);
});
test('symbols for amounts ask the archive 25 IDs at a time, as its meta route takes', async () => {
  const {api, calls} = nodeAPI('mainnet', (path, query) => fakeRegistry(40).list(query));
  const asked = [];
  const archive = async wanted => {
    asked.push(wanted.length);
    if (wanted.length > 25) throw new Error('refused: at most 25 IDs');
    return {data: wanted.map(id => ({token_id: id, symbol: 'A', name: 'Archived', decimals: 6, read_at_slot: 9}))};
  };
  const ids = Array.from({length: 30}, (_, i) => 'tok_' + String(i).padStart(7, '0'));
  const found = await api.tokenMeta(ids, {archive});
  assert.deepEqual(asked, [25, 5]); assert.equal(found.size, 30); assert.equal(calls.length, 0);
});
test('a caller\'s own archive seam that never answers still lets the node name the tokens within the wait', async () => {
  const registry = fakeRegistry(40);
  const ids = registry.ids.slice(0, 30);
  const asked = [];
  const {api, calls} = nodeAPI('mainnet', (path, query) => registry.list(query), {archiveWaitMs: 60});
  const started = Date.now();
  // The first 25 never answer: the next 25 are not asked, and every token comes from the node.
  const found = await api.tokenMeta(ids, {archive: wanted => { asked.push(wanted.length); return new Promise(() => {}); }});
  const took = Date.now() - started;
  assert.equal(found.size, 30);
  assert.deepEqual(asked, [25], 'the wait covers every names read, not each one');
  assert.ok(calls.length > 0);
  assert.ok(took < 1000, `the node was asked after the wait, not after the archive (${took} ms)`);
  // The wait is 2.5 s unless told otherwise.
  assert.equal(ARCHIVE_META_WAIT_MS, 2500);
});
test('the archive gate holds for every archive seam: closed asks nothing, a gate later than the wait hands over to the node', async () => {
  const registry = fakeRegistry(10);
  for (const [gate, archiveAsked] of [[() => false, false], [async () => false, false], [() => new Promise(() => {}), false], [async () => true, true], [() => { throw Error('gate'); }, false]]) {
    let asked = 0;
    const {api} = nodeAPI('mainnet', (path, query) => registry.list(query), {archiveWaitMs: 60, archiveGate: gate});
    const archive = async wanted => { asked++; return {data: wanted.map(id => ({token_id: id, symbol: 'A', name: 'Archived', decimals: 6, read_at_slot: 9}))}; };
    const found = await api.tokenMeta(registry.ids.slice(0, 2), {archive});
    assert.equal(found.size, 2);
    assert.equal(asked > 0, archiveAsked, String(gate));
    assert.equal(found.get(registry.ids[0]).symbol === 'A', archiveAsked);
  }
});
test('symbols for amounts on Testnet: up to 25 tokens in one read of the registry, never the network\'s own', async () => {
  const reads = [];
  const api = createExplorerAPI('testnet', {cacheStorage: null, fetchImpl: async url => {
    const path = url.slice('/networks/testnet'.length);
    if (isIdentity('testnet', path)) return identity('testnet');
    reads.push(path);
    const ids = new URL(path, 'https://node.invalid').searchParams.get('ids')?.split(',') ?? [];
    return answer({success: true, data: ids.filter(id => id !== 'tok_gone').map(id => ({token_id: id, symbol: 'T', decimals: 9})), coverage: 'exact_tokens'}, 'testnet');
  }});
  // Before, each token was a read of its own, at most 5 a call: the Pools page made 9 downloads of the registry.
  const wanted = ['tok_9', 'xeris_usdc', ...Array.from({length: 8}, (_, i) => 'tok_' + i), 'xrs_native', 'tok_gone', 'tok_0'];
  const meta = await api.tokenMeta(wanted);
  assert.deepEqual(reads, ['/v2/tokens?ids=tok_0,tok_1,tok_2,tok_3,tok_4,tok_5,tok_6,tok_7,tok_9,tok_gone']);
  assert.equal(meta.size, 11);
  // The network's own tokens are written into the site, as verified-tokens.mjs has them.
  assert.deepEqual(meta.get('xeris_usdc'), {token_id: 'xeris_usdc', symbol: 'xUSDC', name: 'Xeris USD Coin', decimals: 6});
  assert.deepEqual(meta.get('xrs_native'), {token_id: 'xrs_native', symbol: 'wXRS', name: 'Wrapped XRS', decimals: 9});
  const facts = rows => [...rows].sort((a, b) => a.token_id < b.token_id ? -1 : 1).map(({token_id, symbol, name, decimals}) => ({token_id, symbol, name, decimals}));
  for (const network of ['mainnet', 'testnet']) assert.deepEqual(facts(NETWORK_META), facts(NETWORK_TOKENS[network]));
  // Known tokens cost nothing; the first 25 unknown ones are one read; a failed read leaves them in raw units.
  await api.tokenMeta(['tok_1', 'xrs_native']);
  assert.equal(reads.length, 1);
  const many = Array.from({length: 40}, (_, i) => 'many_' + String(i).padStart(2, '0'));
  assert.equal((await api.tokenMeta(many)).size, 25);
  assert.equal(reads.length, 2); assert.equal(reads[1].split(',').length, 25);
  const down = nodeAPI('testnet', () => new Response('{}', {status: 502, headers: {'x-xeris-network': 'testnet', 'x-xeris-error': 'too_large'}}));
  assert.deepEqual([...(await down.api.tokenMeta(['tok_1', 'xeris_usdc'])).keys()], ['xeris_usdc']);
  // The read is in the one spelling the proxy takes.
  assert.equal(routeRequest('/networks/testnet' + reads[0]).legacyTokens.ids.length, 10);
});
test('a Testnet name search is one read of the proxy filter; Mainnet has none', async () => {
  const rows = Array.from({length: 3}, (_, i) => ({token_id: 'pepe_' + i, symbol: 'PEPE', decimals: 9}));
  const {api, calls} = nodeAPI('testnet', () => ({success: true, data: rows, total: 64084, more: false, coverage: 'name_search', next_after: null}));
  assert.deepEqual(await api.searchTokens(' $PEPE '), {rows, more: false, total: 64084});
  assert.deepEqual(calls, ['/v2/tokens?q=PEPE']);
  await api.searchTokens('ペペ');
  assert.equal(calls.at(-1), '/v2/tokens?q=%E3%83%9A%E3%83%9A');
  // Names written with marks on their letters (Hindi, Thai, Hebrew) are searched as written.
  for (const name of ['नमस्ते', 'สวัสดี', 'שָׁלוֹם']) {
    await api.searchTokens(name);
    assert.equal(calls.at(-1), '/v2/tokens?q=' + encodeURIComponent(name), name);
  }
  await assert.rejects(api.searchTokens('<b>'), {code: 'INVALID_REQUEST'});
  const mainnet = nodeAPI('mainnet', () => ({}));
  assert.equal(await mainnet.api.searchTokens('PEPE'), null);
  assert.equal(mainnet.calls.length, 0);
  // More than 25 rows or rows without an ID are refused.
  const loud = nodeAPI('testnet', () => ({success: true, data: Array.from({length: 26}, (_, i) => ({token_id: 't' + i}))}));
  await assert.rejects(loud.api.searchTokens('t'), {code: 'INVALID_RESPONSE'});
});
test('a Testnet name search that takes too long says so', async () => {
  // The proxy's deadline passed: it names the timeout in a header the browser can read.
  const slow = nodeAPI('testnet', () => new Response('{}', {status: 502, headers: {'x-xeris-network': 'testnet', 'x-xeris-error': 'timeout'}}));
  assert.deepEqual(await slow.api.searchTokens('PEPE'), {timeout: true});
  // The browser's own deadline passed.
  const stuck = createExplorerAPI('testnet', {cacheStorage: null, readTimeoutMs: 5, fetchImpl: async (url, {signal}) => {
    if (url.endsWith('/v2/block/slot/27201')) return identity('testnet');
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  }});
  assert.deepEqual(await stuck.searchTokens('PEPE'), {timeout: true});
  // Any other failure is not called slow.
  const down = nodeAPI('testnet', () => new Response('{}', {status: 502, headers: {'x-xeris-network': 'testnet'}}));
  await assert.rejects(down.api.searchTokens('PEPE'), {code: 'HTTP_ERROR'});
});
test('the proxy filters the Testnet registry by name and names a timeout', async () => {
  const data = [{token_id: 'xeris_usdc', symbol: 'xUSDC', name: 'Xeris USD Coin', decimals: 6, created_slot: 0},
    {token_id: 'copy', symbol: 'хUSDC', name: 'Copy', decimals: 6, created_slot: 9}, {token_id: 'other', symbol: 'ABC', name: 'Other', decimals: 6, created_slot: 9}];
  const response = await proxyResponse(new Request('https://explorer.example/networks/testnet/v2/tokens?q=xUSDC'), {
    fetchImpl: async () => new Response(JSON.stringify({success: true, data}), {headers: {'content-type': 'application/json'}})});
  const body = await response.json();
  // Equal matches oldest first: the network's own token was made before its copy.
  assert.deepEqual(body.data.map(row => row.token_id), ['xeris_usdc', 'copy']);
  const late = await proxyResponse(new Request('https://explorer.example/networks/testnet/v2/tokens?q=xUSDC'), {timeoutMs: 5,
    fetchImpl: (url, {signal}) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))});
  assert.equal(late.status, 502); assert.equal(late.headers.get('x-xeris-error'), 'timeout');
  assert.equal((await late.json()).error_code, 'TIMEOUT');
});

test('the earlier list methods never walk a list', async () => {
  const registry = fakeRegistry(5_000);
  const {api, calls} = nodeAPI('mainnet', (path, query) => path === '/v2/tokens' ? registry.list(query)
    : path === '/v2/pools' ? {success: true, count: 300, pools: Array.from({length: 100}, (_, i) => ({pool_id: 'p' + i})), next_after: 'p99'} : null);
  await assert.rejects(api.tokens(), {code: 'TOO_MANY'});
  // Pools for name tags: the first page only.
  assert.equal((await api.pools({optional: true})).length, 100);
  assert.deepEqual(calls, ['/v2/tokens?limit=100', '/v2/pools?limit=100']);
});

test('a Testnet pools or contracts cursor that is not in the list is lost, never page 1 shown as the page after it', async () => {
  // Before, a cursor carried over from Mainnet (or a pool since gone) showed the first 25 rows as if they followed it.
  for (const [kind, key, idKey] of [['pools', 'pools', 'pool_id'], ['contracts', 'contracts', 'contract_id']]) {
    const rows = Array.from({length: 66}, (_, i) => ({[idKey]: 'row_' + String(i).padStart(2, '0')}));
    const {api} = nodeAPI('testnet', () => ({success: true, count: 66, [key]: rows}));
    const lost = await api.page(kind, {after: 'lp_n0000014_abcdef_xrs_pool'});
    assert.deepEqual(lost.rows, []); assert.equal(lost.lost, true); assert.equal(lost.next, null); assert.equal(lost.total, 66);
    // A cursor that is in the list still pages on, and the first page is not lost.
    const second = await api.page(kind, {after: 'row_24'});
    assert.equal(second.rows[0][idKey], 'row_25'); assert.equal(second.lost, undefined);
    assert.equal((await api.page(kind)).lost, undefined);
    // A short list with the cursor not in it is lost too.
    const small = nodeAPI('testnet', () => ({success: true, count: 2, [key]: rows.slice(0, 2)}));
    assert.equal((await small.api.page(kind, {after: 'gone'})).lost, true);
  }
  // A node that pages (it sends next_after) is trusted to have started after the cursor; Mainnet always pages.
  const paging = nodeAPI('testnet', () => ({success: true, pools: [{pool_id: 'b'}], next_after: null}));
  assert.deepEqual((await paging.api.page('pools', {after: 'a'})).rows, [{pool_id: 'b'}]);
  const mainnet = nodeAPI('mainnet', () => ({success: true, pools: [{pool_id: 'b'}]}));
  assert.equal((await mainnet.api.page('pools', {after: 'a'})).lost, undefined);
});
test('a page and a pool state say when they are a copy kept from an earlier visit', async () => {
  const values = new Map();
  const cacheStorage = {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)};
  const swap = {fee_bps: 30, reserve_a: 100, reserve_b: 200, token_a: 'big', token_b: 'xrs_native'};
  let down = false;
  const {api} = nodeAPI('mainnet', path => {
    if (down) return new Response('{}', {status: 503, headers: {'x-xeris-network': 'mainnet'}});
    return path === '/v2/pools' ? {success: true, count: 1, pools: [{pool_id: 'big_pool'}], next_after: null}
      : {success: true, contract: {contract_id: 'big_pool', contract_type: 'Swap', is_active: true, owner: 'o', state: {Swap: swap}}};
  }, {cacheStorage});
  const fresh = [await api.page('pools'), await api.poolState('big_pool')];
  assert.deepEqual(fresh.map(value => value.stale), [undefined, undefined]);
  down = true;
  // Before, these came back from the kept copy looking like the node's answer now, and a price turned into money from them.
  const [page, pool] = [await api.page('pools', {optional: true}), await api.poolState('big_pool', {optional: true})];
  assert.equal(page.stale, true); assert.deepEqual(page.rows, [{pool_id: 'big_pool'}]);
  assert.equal(pool.stale, true); assert.equal(pool.reserve_a, '100');
  down = false;
  assert.equal((await api.poolState('big_pool')).stale, undefined);
});
test('a token and its holders say when they are a copy kept from an earlier visit, and a kept holder list is never complete', async () => {
  for (const network of ['mainnet', 'testnet']) {
    const values = new Map();
    const cacheStorage = {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)};
    const row = {token_id: 'big', symbol: 'BIG', name: 'Big', decimals: 6, current_supply: '300', max_supply: '300'};
    const holders = [{address: 'wallet_a', balance: '200'}, {address: 'wallet_b', balance: '100'}];
    let down = false;
    const {api} = nodeAPI(network, pathname => {
      if (down) return new Response('{}', {status: 503, headers: {'x-xeris-network': network}});
      if (pathname === '/v2/token/big/holders') return {success: true, token_id: 'big', holder_count: 2, holders, next_after: null};
      if (pathname === '/v2/tokens') return {success: true, data: [row], truncated: false, next_after: null};
      return null;
    }, {cacheStorage});
    const fresh = [await api.token('big'), await api.holdersPage('big')];
    assert.equal(fresh[0].stale, undefined, network); assert.equal(fresh[1].stale, undefined, network);
    assert.equal(fresh[1].complete, true, network);
    down = true;
    const [token, list] = [await api.token('big', {optional: true}), await api.holdersPage('big', {optional: true})];
    assert.equal(token.stale, true, network); assert.equal(token.current_supply, '300', network);
    assert.equal(list.stale, true, network); assert.equal(list.complete, false, network);
    assert.deepEqual(list.rows, holders, network); assert.equal(list.total, 2, network);
    // The names of a kept token still serve its amounts, unmarked.
    const meta = await api.tokenMeta(['big']);
    if (network === 'mainnet') assert.deepEqual(meta.get('big'), {token_id: 'big', symbol: 'BIG', name: 'Big', decimals: 6});
    down = false;
    assert.equal((await api.token('big')).stale, undefined, network);
    const again = await api.holdersPage('big');
    assert.equal(again.stale, undefined, network); assert.equal(again.complete, true, network);
  }
});
test('the Testnet token list is read in its one spelling and cut here to the size asked', async () => {
  const data = Array.from({length: 100}, (_, i) => ({token_id: 't' + i}));
  const {api, calls} = nodeAPI('testnet', () => ({success: true, data, total: 64084, truncated: true, next_after: null}));
  const page = await api.page('tokens', {limit: 25, optional: true});
  assert.equal(page.rows.length, 25); assert.equal(page.next, null); assert.equal(page.stopped, false);
  await api.page('tokens', {limit: 100, optional: true});
  assert.deepEqual(calls, ['/v2/tokens?limit=100', '/v2/tokens?limit=100']);
  assert.doesNotThrow(() => routeRequest('/networks/testnet' + calls[0]));
});
test('the Testnet token list says in plain words how many it shows, of how many, and how many it left out because they cannot be read', async () => {
  const data = Array.from({length: 100}, (_, i) => ({token_id: 't' + i}));
  // The left-out tokens are those whose ID or record cannot be read, of any age, and none of them
  // opens by its ID: the words never call them older, nor promise that every token opens by its ID.
  const plain = 'Showing 100 of 64,131 tokens: the network\'s own tokens and the newest ones. You can still open a token by its ID.';
  const one = ' 1 token cannot be shown here because its ID or record cannot be read.';
  const many = n => ` ${n} tokens cannot be shown here because their IDs or records cannot be read.`;
  for (const [omitted, words] of [[undefined, plain], [0, plain], [1, plain + one],
    [16, plain + many('16')], [1012, plain + many('1,012')], ['16', plain]]) {
    const notices = [];
    const {api} = nodeAPI('testnet', () => ({success: true, data, total: 64131, truncated: true, next_after: null,
      ...(omitted === undefined ? {} : {omitted_count: omitted})}), {onNotice: message => notices.push(message)});
    await api.page('tokens', {limit: 100});
    assert.deepEqual(notices, [words], String(omitted));
    // A read that may fail quietly says nothing either.
    await api.page('tokens', {limit: 100, optional: true});
    assert.equal(notices.length, 1);
  }
  // Without the count of all tokens there is no notice; a whole list needs none.
  for (const extra of [{total: undefined}, {total: '64131'}, {truncated: false}]) {
    const notices = [];
    const {api} = nodeAPI('testnet', () => ({success: true, data, total: 64131, truncated: true, next_after: null, ...extra}), {onNotice: message => notices.push(message)});
    await api.page('tokens', {limit: 100});
    assert.deepEqual(notices, [], JSON.stringify(extra));
  }
});
test('a registry download that took too long is asked again by the next visitor', async () => {
  let downloads = 0;
  const stuck = (url, {signal}) => { downloads++; return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))); };
  for (let i = 0; i < 2; i++) {
    const response = await proxyResponse(new Request('https://explorer.example/networks/testnet/v2/tokens?token_id=pepe'), {fetchImpl: stuck, timeoutMs: 5});
    assert.equal(response.status, 502); assert.equal(response.headers.get('x-xeris-error'), 'timeout');
    // The download's own deadline is the same as the first visitor's; let it pass.
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(downloads, 2);
});
test('a Testnet name search passes on a token whose ID has no page, marked so, and refuses an unmarked one', async () => {
  // Before, the answer for 'spaced' was refused as unreadable once the proxy found such tokens.
  const rows = [{token_id: 'spaced_ok', symbol: 'SPX', decimals: 9}, {token_id: 'spaced id 0', symbol: 'SP0', decimals: 9, unlinked: true},
    {token_id: '', symbol: 'NOID', decimals: 9, unlinked: true}];
  const {api} = nodeAPI('testnet', () => ({success: true, data: rows, total: 3, more: false}));
  assert.deepEqual((await api.searchTokens('spaced')).rows, rows);
  for (const bad of [{token_id: 'spaced id 0', decimals: 9}, {token_id: 'fine', unlinked: true}, {token_id: 7, unlinked: true}]) {
    const odd = nodeAPI('testnet', () => ({success: true, data: [bad]}));
    await assert.rejects(odd.api.searchTokens('spaced'), {code: 'INVALID_RESPONSE'}, JSON.stringify(bad).slice(0, 60));
  }
  // A marked row whose ID no page could show (too long, or broken text) is left out on its own:
  // the tokens beside it are still found.
  for (const id of ['x '.repeat(129), 'bad \uD800 id']) {
    const kept = nodeAPI('testnet', () => ({success: true, data: [{token_id: id, symbol: 'SP1', decimals: 9, unlinked: true}, rows[0]]}));
    assert.deepEqual((await kept.api.searchTokens('spaced')).rows, [rows[0]]);
  }
});
test('one stranger token with an over-long spaced ID never stops a Testnet name search', async () => {
  // Before, the proxy passed this row on, the search refused the whole answer, and the page said
  // the network could not be reached: 'pepe_real' could not be found by name by anyone.
  const data = [{token_id: 'xrs_native', symbol: 'wXRS', name: 'Wrapped XRS', decimals: 9, created_slot: 1},
    {token_id: 'pepe a' + 'x'.repeat(300), symbol: 'PEPE', name: 'Pepe', decimals: 0, created_slot: 9},
    {token_id: 'pepe_real', symbol: 'PEPE', name: 'Pepe', decimals: 0, created_slot: 5}];
  const node = async () => new Response(JSON.stringify({success: true, data}), {headers: {'content-type': 'application/json'}});
  const api = createExplorerAPI('testnet', {cacheStorage: null, fetchImpl: async url => {
    const path = url.slice('/networks/testnet'.length);
    if (isIdentity('testnet', path)) return identity('testnet');
    return proxyResponse(new Request('https://explorer.example' + url), {fetchImpl: node});
  }});
  // 'pe' is also inside 'Wrapped XRS'.
  for (const [q, ids] of [['pepe', ['pepe_real']], ['pe', ['pepe_real', 'xrs_native']]])
    assert.deepEqual((await api.searchTokens(q)).rows.map(row => row.token_id), ids, q);
});

// ---- Reads that must never take a copy for the node's answer now ----
const keptStorage = () => { const values = new Map();
  return {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)}; };

test('an exact token read can say in one answer whether it is the node\'s answer now: {row, stale}', async () => {
  for (const network of ['mainnet', 'testnet']) {
    const row = {token_id: 'big', symbol: 'BIG', name: 'Big', decimals: 6, current_supply: '300', max_supply: '300'};
    let mode = 'live';
    const {api} = nodeAPI(network, pathname => {
      if (mode === 'down') return new Response('{}', {status: 503, headers: {'x-xeris-network': network}});
      if (pathname === '/v2/tokens') return answer({success: true, data: [row], truncated: false, next_after: null}, network,
        mode === 'proxy-stale' ? {'x-xeris-data-state': 'stale'} : {});
      return null;
    }, {cacheStorage: keptStorage()});
    assert.deepEqual(await api.token('big', {withState: true}), {row, stale: false}, network);
    mode = 'down';
    assert.deepEqual(await api.token('big', {optional: true, withState: true}), {row, stale: true}, network);
    // A copy the proxy itself marks stale is a copy too.
    mode = 'proxy-stale';
    assert.deepEqual(await api.token('big', {withState: true}), {row, stale: true}, network);
    mode = 'live';
    assert.deepEqual(await api.token('missing', {withState: true}), {row: null, stale: false}, network);
    assert.deepEqual(await api.token('with space', {withState: true}), {row: null, stale: false}, network);
    // Without it, the answer is as before.
    assert.deepEqual(await api.token('big'), row, network);
  }
});

test('a holders page the proxy marks stale is a kept copy: marked, and never complete', async () => {
  const holders = [{address: 'wallet_a', balance: '200'}, {address: 'wallet_b', balance: '100'}];
  let stale = false;
  const {api} = nodeAPI('mainnet', () => answer({success: true, token_id: 'big', holder_count: 2, holders, next_after: null}, 'mainnet',
    stale ? {'x-xeris-data-state': 'stale'} : {}));
  assert.deepEqual([(await api.holdersPage('big')).stale, (await api.holdersPage('big')).complete], [undefined, true]);
  stale = true;
  const kept = await api.holdersPage('big');
  assert.deepEqual([kept.stale, kept.complete, kept.rows], [true, false, holders]);
});

test('whole rows of up to 25 Testnet tokens are one read of the registry, in its one spelling; Mainnet has no such read', async () => {
  const reads = [];
  let stale = false;
  const {api} = nodeAPI('testnet', (pathname, query, path) => {
    reads.push(path);
    const ids = query.get('ids')?.split(',') ?? [];
    return answer({success: true, data: ids.filter(id => id !== 'tok_gone').map(id => ({token_id: id, symbol: 'T', decimals: 9, current_supply: '5'})),
      coverage: 'exact_tokens'}, 'testnet', stale ? {'x-xeris-data-state': 'stale'} : {});
  });
  const read = await api.tokenRows(['tok_b', 'tok_a', 'tok_gone', 'tok_a']);
  assert.deepEqual(reads, ['/v2/tokens?ids=tok_a,tok_b,tok_gone']);
  assert.deepEqual([...read.rows.keys()], ['tok_a', 'tok_b']);
  assert.equal(read.rows.get('tok_a').current_supply, '5');
  assert.equal(read.stale, false);
  assert.equal(routeRequest('/networks/testnet' + reads[0]).legacyTokens.ids.length, 3);
  stale = true;
  assert.equal((await api.tokenRows(['tok_a'])).stale, true);
  // Nothing is asked for a list the read cannot carry, nor on Mainnet.
  const before = reads.length;
  for (const ids of [[], ['with space'], Array.from({length: 26}, (_, i) => 'tok_' + i), 'tok_a', null]) assert.equal(await api.tokenRows(ids), null);
  assert.equal(reads.length, before);
  const mainnet = nodeAPI('mainnet', () => ({}));
  assert.equal(await mainnet.api.tokenRows(['tok_a']), null);
  assert.deepEqual(mainnet.calls, []);
  // A wrong-shaped answer is refused, never read as "not found".
  const odd = nodeAPI('testnet', () => ({success: true, data: 'rows'}));
  await assert.rejects(odd.api.tokenRows(['tok_a'], {optional: true}), {code: 'INVALID_RESPONSE'});
});

test('a launch\'s facts are worked out the same from a contract record the page already holds as from api.launch()', async () => {
  const contract = {contract_id: 'mvmnt_764612', contract_type: 'Launchpad', is_active: true, owner: launchState.creator, state: {Launchpad: launchState}};
  const {api} = nodeAPI('testnet', path => path === '/v2/contract/mvmnt_764612' ? {success: true, contract} : null);
  const viaApi = await api.launch('mvmnt_764612');
  assert.deepEqual(launchStateOf('mvmnt_764612', contract), viaApi);
  // The contract page holds the normalized record (an unknown kind keeps its raw name aside).
  const normalized = await api.contract('mvmnt_764612');
  assert.equal(normalized.contract_type, 'Recorded contract');
  assert.deepEqual(launchStateOf('mvmnt_764612', normalized), viaApi);
  // Not a launch, a record of another contract, or nothing at all.
  assert.equal(launchStateOf('mvmnt_764612', {...contract, contract_type: 'Swap'}), null);
  assert.equal(launchStateOf('other_launch', contract), null);
  assert.equal(launchStateOf('with space', contract), null);
  for (const value of [null, 'x', [], {contract_type: 'Launchpad'}, {contract_type: 'Launchpad', state: {Launchpad: 'x'}}])
    assert.equal(launchStateOf('mvmnt_764612', value), null, JSON.stringify(value));
});

test('a contract record the site kept says so, and when the node was read for it', async () => {
  let down = false, clock = 1_800_000_000_000;
  const contract = {contract_id: 'mvmnt_764612', contract_type: 'Launchpad', owner: launchState.creator, state: {Launchpad: launchState}};
  const {api} = nodeAPI('mainnet', () => down ? new Response('{}', {status: 503, headers: {'x-xeris-network': 'mainnet'}}) : {success: true, contract},
    {cacheStorage: keptStorage(), now: () => clock});
  const fresh = await api.contract('mvmnt_764612');
  assert.deepEqual([fresh.stale, fresh.observedAtMs], [undefined, undefined]);
  const readAt = clock;
  clock += 3_600_000; down = true;
  const kept = await api.contract('mvmnt_764612');
  assert.deepEqual([kept.stale, kept.observedAtMs], [true, readAt]);
  assert.deepEqual(launchStateOf('mvmnt_764612', kept), launchStateOf('mvmnt_764612', fresh));
});

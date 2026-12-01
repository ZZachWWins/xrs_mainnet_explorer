import test from 'node:test';
import assert from 'node:assert/strict';
import {projectLegacyTokens, prepareLegacyRegistry, selectLegacyTokens, LEGACY_REGISTRY_MAX_BYTES} from '../src/legacy-tokens.mjs';
const token = (token_id, created_slot = 0) => ({token_id, name: token_id, symbol: 'XRS', decimals: 9,
  max_supply: '700000000000000000', current_supply: '200307010815068434', created_slot});
const registry = data => JSON.stringify({success: true, data});

test('partial legacy view reserves core assets and orders latest tokens numerically', () => {
  const rows = [token('older', 9), token('newer', 10), token('xrs_native'), token('xeris_usdc'), token('latest', 100)];
  const result = projectLegacyTokens(registry(rows), {limit: 4});
  assert.deepEqual(result.data.map(t => t.token_id), ['xrs_native', 'xeris_usdc', 'latest', 'newer']);
  assert.equal(result.total, 5); assert.equal(result.truncated, true);
  assert.equal(result.coverage, 'core_and_latest'); assert.equal(result.next_after, null);
});
test('exact token lookup works outside the displayed latest set', () => {
  const rows = Array.from({length: 200}, (_, i) => token('token_' + i, i));
  const result = projectLegacyTokens(registry(rows), {tokenId: 'token_0'});
  assert.equal(result.data[0].token_id, 'token_0'); assert.equal(result.total, 200);
  assert.equal(result.truncated, false); assert.equal(result.coverage, 'exact_token');
  assert.deepEqual(projectLegacyTokens(registry(rows), {tokenId: 'missing'}).data, []);
});
test('unsafe supply integers remain exact and escaped strings are untouched', () => {
  const text = '{"success":true,"data":[{"token_id":"exact","name":"A \\"12345678901234567890\\"","decimals":9,"max_supply":18446744073709551615,"current_supply":200307010815068434,"created_slot":12}]}';
  const result = projectLegacyTokens(text).data[0];
  assert.equal(result.current_supply, '200307010815068434');
  assert.equal(result.max_supply, '18446744073709551615');
  assert.equal(result.name, 'A "12345678901234567890"');
});
test('large legacy registry is projected to a bounded response', () => {
  const rows = Array.from({length: 64_084}, (_, i) => ({...token('token_' + i, i), unused_metadata: 'x'.repeat(80)}));
  const text = registry(rows);
  assert.ok(text.length > 4 * 1024 * 1024 && text.length < LEGACY_REGISTRY_MAX_BYTES);
  const result = projectLegacyTokens(text);
  assert.equal(result.data.length, 100); assert.equal(result.data[0].token_id, 'token_64083');
  assert.ok(JSON.stringify(result).length < 100_000);
});
test('an unbounded or unsuccessful registry, or a bad selection, is refused', () => {
  for (const text of ['[01]', '{"success":false,"data":[]}', '{"success":true,"data":{}}']) assert.throws(() => projectLegacyTokens(text), text);
  assert.throws(() => projectLegacyTokens(' '.repeat(LEGACY_REGISTRY_MAX_BYTES + 1)));
  assert.throws(() => projectLegacyTokens(registry([]), {tokenId: '../other'}));
  assert.throws(() => projectLegacyTokens(registry([]), {limit: 101}));
});
test('one malformed or repeated row is left out and counted; the rest of the registry still answers', () => {
  // Before, each of these rows, however old, made every Testnet token read fail.
  const rows = [token('xrs_native', 1), token('good', 50), null, 7, [], {token_id: 12, decimals: 9},
    {...token('bad_decimals'), decimals: 19}, {...token('bad_supply'), current_supply: '-1'},
    {...token('bad_max'), max_supply: '18446744073709551616'}, {...token('bad_slot'), created_slot: -1}, {...token('half_slot'), created_slot: 1.5},
    token('twice', 9), {...token('twice', 10), name: 'Imposter'}];
  for (const selection of [{}, {tokenId: 'xrs_native'}, {q: 'good'}, {ids: ['good', 'xrs_native']}]) {
    const result = projectLegacyTokens(registry(rows), selection);
    assert.equal(result.invalid_count, 11, JSON.stringify(selection)); assert.equal(result.omitted_count, 11);
    assert.equal(result.total, rows.length);
  }
  assert.deepEqual(projectLegacyTokens(registry(rows)).data.map(row => row.token_id), ['xrs_native', 'good']);
  assert.deepEqual(projectLegacyTokens(registry(rows), {tokenId: 'xrs_native'}).data.map(row => row.token_id), ['xrs_native']);
  // An ID written twice is neither copy: asking for it, or for a row that could not be read, is an
  // unreadable answer, never "no such token".
  for (const tokenId of ['twice', 'bad_decimals', 'bad_slot']) assert.throws(() => projectLegacyTokens(registry(rows), {tokenId}), tokenId);
  assert.deepEqual(projectLegacyTokens(registry(rows), {q: 'twice'}).data, []);
  assert.deepEqual(projectLegacyTokens(registry(rows), {ids: ['good', 'twice']}).data.map(row => row.token_id), ['good']);
});
test('unrouteable historical IDs are explicitly counted, not silently represented as complete', () => {
  const result = projectLegacyTokens(registry([token('valid'), token('with spaces'), token(''), token('bad/id')]));
  assert.equal(result.total, 4); assert.equal(result.omitted_count, 3); assert.equal(result.invalid_count, 0);
  assert.equal(result.truncated, true); assert.deepEqual(result.data.map(row => row.token_id), ['valid']);
});
test('a token whose ID the routes cannot carry is found by its name, symbol or written-out ID, and says it has no page', () => {
  // Before, a search for these answered nothing at all, as if no such token existed.
  const rows = [named('spaced id 0', 'SP0', 'Spaced 0', 7), named('', 'NOID', 'No ID', 8), named('spaced_ok', 'SPX', 'Spaced fine', 9)];
  const found = projectLegacyTokens(registry(rows), {q: 'spaced'}).data;
  assert.deepEqual(found.map(row => [row.token_id, row.unlinked ?? false]), [['spaced_ok', false], ['spaced id 0', true]]);
  assert.deepEqual(projectLegacyTokens(registry(rows), {q: 'spaced id 0'}).data.map(row => row.token_id), ['spaced id 0']);
  assert.deepEqual(projectLegacyTokens(registry(rows), {q: 'NOID'}).data, [{token_id: '', symbol: 'NOID', name: 'No ID', decimals: 9, created_slot: '8', unlinked: true}]);
  // They are still never answered by an exact read: the routes cannot carry their IDs.
  assert.throws(() => projectLegacyTokens(registry(rows), {tokenId: 'spaced id 0'}));
});
test('a token whose ID no page could show as it is is left out and counted, never found by name', () => {
  // Before, an over-long spaced ID was answered to a search, and the explorer refused the whole answer.
  const rows = [named('pepe a' + 'x'.repeat(300), 'PEPE', 'Pepe', 9), named('pepe \uD800', 'PEPE', 'Pepe', 8),
    named('pepe b', 'PEPE', 'Pepe', 7), named('pepe_real', 'PEPE', 'Pepe', 5), named('y '.repeat(128), 'PEPE', 'Pepe', 4)];
  const found = projectLegacyTokens(registry(rows), {q: 'pepe'});
  assert.deepEqual(found.data.map(row => row.token_id), ['y '.repeat(128), 'pepe_real', 'pepe b']);
  assert.equal(found.invalid_count, 2); assert.equal(found.omitted_count, 4);
});
test('up to 25 tokens are answered from one read of the registry, each only by its exact ID', () => {
  const rows = Array.from({length: 60}, (_, i) => token('t' + String(i).padStart(2, '0'), i));
  const result = projectLegacyTokens(registry(rows), {ids: ['t03', 't10', 't59', 'zz_missing']});
  assert.deepEqual(result.data.map(row => row.token_id), ['t03', 't10', 't59']);
  assert.equal(result.coverage, 'exact_tokens'); assert.equal(result.truncated, false); assert.equal(result.next_after, null);
  // One spelling only: 1 to 25 IDs, distinct and in byte order, and nothing else asked with them.
  const ids = Array.from({length: 26}, (_, i) => 't' + String(i).padStart(2, '0'));
  for (const bad of [[], ids, ['t10', 't03'], ['t03', 't03'], ['a b'], ['t03', ''], 't03'])
    assert.throws(() => projectLegacyTokens(registry(rows), {ids: bad}), JSON.stringify(bad));
  assert.throws(() => projectLegacyTokens(registry(rows), {ids: ['t03'], tokenId: 't03'}));
  assert.throws(() => projectLegacyTokens(registry(rows), {ids: ['t03'], q: 't03'}));
  assert.equal(projectLegacyTokens(registry(rows), {ids: ids.slice(0, 25)}).data.length, 25);
});
test('a registry is read and checked once and answers every selection from that', () => {
  const rows = [token('xeris_usdc', 0), token('xrs_native', 0), named('pepe', 'PEPE', 'Pepe', 9), token('older', 3)];
  const prepared = prepareLegacyRegistry(registry(rows));
  assert.deepEqual(selectLegacyTokens(prepared, {limit: 3}).data.map(row => row.token_id), ['xeris_usdc', 'xrs_native', 'pepe']);
  assert.deepEqual(selectLegacyTokens(prepared, {q: 'PEPE'}).data.map(row => row.token_id), ['pepe']);
  assert.deepEqual(selectLegacyTokens(prepared, {tokenId: 'older'}).data.map(row => row.token_id), ['older']);
  assert.deepEqual(selectLegacyTokens(prepared, {ids: ['older', 'pepe']}).data.map(row => row.token_id), ['older', 'pepe']);
  // A second search of the same registry gives the same answer.
  assert.deepEqual(selectLegacyTokens(prepared, {q: 'PEPE'}).data.map(row => row.token_id), ['pepe']);
});

test('a registry body with an unclosed string is refused in linear time', async () => {
  // Every later quote would restart a scan to the end of the body if grammar were not checked first.
  const text = '{"success":true,"data":[' + '"' + '\\"'.repeat(80_000);
  const started = performance.now();
  assert.throws(() => projectLegacyTokens(text, {limit: 100}));
  assert.ok(performance.now() - started < 500, 'refused quickly');
  // The proxy answers before its own deadline instead of being held by the scan.
  const {proxyResponse} = await import('../src/proxy.mjs');
  const response = await proxyResponse(new Request('https://explorer.example/networks/testnet/v2/tokens?limit=100'), {timeoutMs: 1000,
    fetchImpl: async () => new Response(text, {headers: {'content-type': 'application/json'}})});
  assert.equal(response.status, 502);
  assert.ok(performance.now() - started < 1000);
});

// The Testnet name search: the proxy filters the registry it already reads.
const named = (token_id, symbol, name, created_slot) => ({token_id, symbol, name, decimals: 9, created_slot});
test('a name search answers the exact ID, then the same folded symbol or name oldest first, then starts, then contains, newest first', () => {
  const rows = [
    named('pepe', 'FROG', 'Frog', 1),
    named('contains_old', 'XPEPEX', 'Other', 2), named('contains_new', 'ZZ', 'My pepe coin', 30),
    named('starts_old', 'PEPECOIN', 'Starts', 3), named('starts_name', 'QQ', 'Pepe the frog', 40),
    named('same_old', 'PEPE', 'First', 4), named('same_new', 'pepe', 'Second', 50), named('same_cyrillic', 'РЕРЕ', 'Third', 5),
    named('unrelated', 'XRS', 'Nothing', 60),
  ];
  const result = projectLegacyTokens(registry(rows), {q: 'pepe'});
  assert.deepEqual(result.data.map(row => row.token_id),
    ['pepe', 'same_old', 'same_cyrillic', 'same_new', 'starts_name', 'starts_old', 'contains_new', 'contains_old']);
  assert.equal(result.coverage, 'name_search'); assert.equal(result.more, false); assert.equal(result.truncated, false);
  assert.equal(result.next_after, null); assert.equal(result.total, rows.length);
  // The ID itself is compared exactly, never folded.
  assert.deepEqual(projectLegacyTokens(registry(rows), {q: 'PEPE'}).data.map(row => row.token_id).slice(0, 1), ['same_old']);
});
test('a token whose name is exactly the text searched comes before longer names that start with it', () => {
  // Before, 'Wild Flux 12' was ranked with every newer 'Wild Flux 12…' and left out past 25 of them.
  const rows = [named('wild_flux_0000012', 'WFC', 'Wild Flux 12', 12),
    ...Array.from({length: 40}, (_, i) => named('wild_flux_00129' + String(i).padStart(2, '0'), 'WF' + i, 'Wild Flux 129' + String(i).padStart(2, '0'), 1000 + i)),
    named('same_symbol', 'Wild Flux 12', 'Other', 5), named('same_id', 'X', 'Other', 1)];
  const found = projectLegacyTokens(registry(rows), {q: 'Wild Flux 12'});
  assert.deepEqual(found.data.slice(0, 3).map(row => row.token_id), ['same_symbol', 'wild_flux_0000012', 'wild_flux_0012939']);
  assert.equal(found.more, true);
  // The order of the tiers: exact ID, the same symbol, the same name, then starts, then contains.
  const tiers = [named('wild', 'A1', 'B1', 1), named('t_symbol', 'WILD', 'B2', 2), named('t_name', 'A3', 'wild', 3),
    named('t_starts', 'WILDER', 'B4', 40), named('t_contains', 'A5', 'the wild one', 50)];
  assert.deepEqual(projectLegacyTokens(registry(tiers), {q: 'wild'}).data.map(row => row.token_id), ['wild', 't_symbol', 't_name', 't_starts', 't_contains']);
});
test('a name search answers at most 25 and says when more matched', () => {
  const rows = Array.from({length: 40}, (_, i) => named('copy_' + i, 'xUSDC', 'Copy', i));
  const result = projectLegacyTokens(registry([...rows, named('xeris_usdc', 'xUSDC', 'Xeris USD Coin', 0)]), {q: 'xUSDC'});
  assert.equal(result.data.length, 25); assert.equal(result.more, true); assert.equal(result.truncated, true);
  // The token made first is not pushed off the page by 40 made after it.
  assert.deepEqual(result.data.slice(0, 3).map(row => row.token_id), ['xeris_usdc', 'copy_0', 'copy_1']);
  // Exactly 25 is not more.
  assert.equal(projectLegacyTokens(registry(rows.slice(0, 25)), {q: 'xusdc'}).more, false);
  // Nothing matched.
  assert.deepEqual(projectLegacyTokens(registry(rows), {q: 'nothing'}).data, []);
});
test('a name search is refused unless its text is already in the searched form', () => {
  for (const q of ['', ' pepe', 'pepe ', '$pepe', 'pe.pe', 'a'.repeat(65), 'ＰＥＰＥ', 'x/y', 5])
    assert.throws(() => projectLegacyTokens(registry([]), {q}), String(q));
  assert.throws(() => projectLegacyTokens(registry([]), {q: 'pepe', tokenId: 'pepe'}));
  // Text of any script with its marks, spaces, _ and - are searched; a text with no letter or digit is not.
  for (const q of ['ペペ', 'Pepe Coin', 'a_b-c', 'Ünïcode', 'नमस्ते']) assert.doesNotThrow(() => projectLegacyTokens(registry([]), {q}));
  for (const q of ['_', '---', '_ _', '\u0301a', 'a\u20dd']) assert.throws(() => projectLegacyTokens(registry([named('_', 'A', 'A', 1)]), {q}), q);
});
test('names written with marks on their letters (Hindi, Thai, Hebrew) are found', () => {
  const rows = [
    named('hindi_coin', 'नमस्ते', 'नमस्ते दुनिया', 10), named('hindi_name', 'NAMASTE', 'मेरा नमस्ते टोकन', 11),
    named('thai_coin', 'สวัสดี', 'เหรียญสวัสดี', 12), named('hebrew_coin', 'שָׁלוֹם', 'מטבע שָׁלוֹם', 13),
    named('other', 'XRS', 'Nothing', 14),
  ];
  const ids = q => projectLegacyTokens(registry(rows), {q}).data.map(row => row.token_id);
  // The same symbol first, then a name that starts with it, then one that contains it.
  assert.deepEqual(ids('नमस्ते'), ['hindi_coin', 'hindi_name']);
  assert.deepEqual(ids('สวัสดี'), ['thai_coin']);
  assert.deepEqual(ids('שָׁלוֹם'), ['hebrew_coin']);
  // A word inside a name, with its marks.
  assert.deepEqual(ids('दुनिया'), ['hindi_coin']);
  assert.deepEqual(ids('מטבע'), ['hebrew_coin']);
});
test('a name search of the whole Testnet registry stays well inside the proxy deadline', () => {
  const rows = Array.from({length: 64_084}, (_, i) => named('token_' + i, 'SYM' + i, 'Token number ' + i, i));
  const text = registry(rows), started = performance.now();
  const result = projectLegacyTokens(text, {q: 'number 6'});
  assert.equal(result.data.length, 25); assert.equal(result.more, true);
  assert.ok(performance.now() - started < 10_000);
});
test('the issuing rule is kept when it is short text, so the page can say who may issue more', () => {
  const rows = [{...token('standard'), mint_policy: 'Standard'}, {...token('long'), mint_policy: 'x'.repeat(33)},
    {...token('odd'), mint_policy: 7}, {...token('none')}];
  const result = projectLegacyTokens(registry(rows), {limit: 10});
  const policy = Object.fromEntries(result.data.map(row => [row.token_id, row.mint_policy]));
  assert.deepEqual(policy, {standard: 'Standard', long: undefined, odd: undefined, none: undefined});
  assert.equal(projectLegacyTokens(registry(rows), {tokenId: 'standard'}).data[0].mint_policy, 'Standard');
});
test('a registry past the proxy limits is refused as too large, not as unreadable', () => {
  assert.throws(() => projectLegacyTokens(' '.repeat(LEGACY_REGISTRY_MAX_BYTES + 1)), {code: 'TOO_LARGE'});
  const rows = '{"token_id":"a","decimals":0},'.repeat(100_001).slice(0, -1);
  assert.throws(() => projectLegacyTokens(`{"success":true,"data":[${rows}]}`), {code: 'TOO_LARGE'});
  assert.throws(() => projectLegacyTokens('{"success":false,"data":[]}'), error => error.code !== 'TOO_LARGE');
});

test('equal matches come oldest first, symbol and name together: a known block first, then the higher ID within a block', () => {
  const rows = [named('by_name_new', 'NAMEX', 'pepe', 90), named('by_symbol_new', 'PEPE', 'Other', 80), named('by_name_old', 'NAMEY', 'Pepe', 3),
    named('same_block_a', 'PEPE', 'A', 10), named('same_block_b', 'PEPE', 'B', 10), named('no_block', 'PEPE', 'Unknown'),
    named('starts_new', 'PEPEX', 'S', 99), named('starts_old', 'PEPEY', 'S', 1)];
  delete rows[5].created_slot;
  assert.deepEqual(projectLegacyTokens(registry(rows), {q: 'pepe'}).data.map(row => row.token_id),
    ['by_name_old', 'same_block_b', 'same_block_a', 'by_symbol_new', 'by_name_new', 'no_block', 'starts_new', 'starts_old']);
  // Blocks are compared as numbers, not as text.
  const wide = [named('late', 'PEPE', 'L', 100), named('early', 'PEPE', 'E', 99)];
  assert.deepEqual(projectLegacyTokens(registry(wide), {q: 'PEPE'}).data.map(row => row.token_id), ['early', 'late']);
});

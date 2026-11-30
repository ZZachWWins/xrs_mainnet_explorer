import test from 'node:test';
import assert from 'node:assert/strict';
import {projectLegacyTokens, LEGACY_REGISTRY_MAX_BYTES} from '../src/legacy-tokens.mjs';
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
test('malformed, ambiguous, unbounded or unsuccessful registries are rejected', () => {
  for (const text of ['[01]', '{"success":false,"data":[]}', registry([token('same'), token('same')]),
    registry([{...token('bad'), decimals: 19}]),
    registry([{...token('bad'), current_supply: '-1'}]), registry([{...token('bad'), max_supply: '18446744073709551616'}])]) assert.throws(() => projectLegacyTokens(text));
  assert.throws(() => projectLegacyTokens(' '.repeat(LEGACY_REGISTRY_MAX_BYTES + 1)));
  assert.throws(() => projectLegacyTokens(registry([]), {tokenId: '../other'}));
  assert.throws(() => projectLegacyTokens(registry([]), {limit: 101}));
});
test('unrouteable historical IDs are explicitly counted, not silently represented as complete', () => {
  const result = projectLegacyTokens(registry([token('valid'), token('with spaces'), token(''), token('bad/id')]));
  assert.equal(result.total, 4); assert.equal(result.omitted_count, 3);
  assert.equal(result.truncated, true); assert.deepEqual(result.data.map(row => row.token_id), ['valid']);
});

test('a registry body with an unclosed string is refused in linear time', async () => {
  // Every later quote would restart a scan to the end of the body if grammar were not checked first.
  const text = '{"success":true,"data":[' + '"' + '\\"'.repeat(80_000);
  const started = performance.now();
  assert.throws(() => projectLegacyTokens(text, {limit: 100}));
  assert.ok(performance.now() - started < 500, 'refused quickly');
  // The proxy answers before its own deadline instead of being held by the scan.
  const {proxyResponse} = await import('../src/proxy.mjs');
  const response = await proxyResponse(new Request('https://explorer.example/networks/testnet/v2/tokens'), {timeoutMs: 1000,
    fetchImpl: async () => new Response(text, {headers: {'content-type': 'application/json'}})});
  assert.equal(response.status, 502);
  assert.ok(performance.now() - started < 1000);
});

// The Testnet name search: the proxy filters the registry it already reads.
const named = (token_id, symbol, name, created_slot) => ({token_id, symbol, name, decimals: 9, created_slot});
test('a name search answers the exact ID, then the same folded symbol, then starts, then contains, newest first in each', () => {
  const rows = [
    named('pepe', 'FROG', 'Frog', 1),
    named('contains_old', 'XPEPEX', 'Other', 2), named('contains_new', 'ZZ', 'My pepe coin', 30),
    named('starts_old', 'PEPECOIN', 'Starts', 3), named('starts_name', 'QQ', 'Pepe the frog', 40),
    named('same_old', 'PEPE', 'First', 4), named('same_new', 'pepe', 'Second', 50), named('same_cyrillic', 'РЕРЕ', 'Third', 5),
    named('unrelated', 'XRS', 'Nothing', 60),
  ];
  const result = projectLegacyTokens(registry(rows), {q: 'pepe'});
  assert.deepEqual(result.data.map(row => row.token_id),
    ['pepe', 'same_new', 'same_cyrillic', 'same_old', 'starts_name', 'starts_old', 'contains_new', 'contains_old']);
  assert.equal(result.coverage, 'name_search'); assert.equal(result.more, false); assert.equal(result.truncated, false);
  assert.equal(result.next_after, null); assert.equal(result.total, rows.length);
  // The ID itself is compared exactly, never folded.
  assert.deepEqual(projectLegacyTokens(registry(rows), {q: 'PEPE'}).data.map(row => row.token_id).slice(0, 1), ['same_new']);
});
test('a name search answers at most 25 and says when more matched', () => {
  const rows = Array.from({length: 40}, (_, i) => named('copy_' + i, 'xUSDC', 'Copy', i));
  const result = projectLegacyTokens(registry([...rows, named('xeris_usdc', 'xUSDC', 'Xeris USD Coin', 0)]), {q: 'xUSDC'});
  assert.equal(result.data.length, 25); assert.equal(result.more, true); assert.equal(result.truncated, true);
  assert.equal(result.data[0].token_id, 'copy_39');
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

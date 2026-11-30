import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as site from '../src/verified-tokens.mjs';
import {createVerifiedTokens, NETWORK_TOKENS, RESERVED, MARK_WORDS, MARK_FRESH_SLOTS, WEB_ADDRESS} from '../src/verified-tokens.mjs';

const MAIN_AUTHORITY = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL';
const TEST_AUTHORITY = '8evPjjozSHNcoGRcv7zzxwan9sf3ubJ8q9CFzms6AK97';
const dataFile = JSON.parse(readFileSync(new URL('../data/verified-tokens.json', import.meta.url), 'utf8'));
// Node rows as /v2/tokens answers them (synthetic copies of public rows).
const usdcRow = {token_id: 'xeris_usdc', symbol: 'xUSDC', name: 'Xeris USD Coin', decimals: 6, mint_authority: MAIN_AUTHORITY};
const wxrsRow = {token_id: 'xrs_native', symbol: 'wXRS', name: 'Wrapped XRS', decimals: 9, mint_authority: MAIN_AUTHORITY};
const userRow = (token_id, symbol, name = symbol, extra = {}) => ({token_id, symbol, name, decimals: 9, mint_authority: 'CHxEFDexampleWallet1111111111111111111116RZQ', ...extra});
const checked = (fields = {}) => ({token_id: 'vg_123', kind: 'checked', symbol: 'VG', name: 'Village Green', decimals: 9,
  mint_authority: 'vg_launch_7e6d59', added: '2026-11-01', ...fields});
const ownerList = (mainnet = [], hidden = []) => ({version: 1, networks: {mainnet: [...dataFile.networks.mainnet, ...mainnet], testnet: dataFile.networks.testnet},
  hidden: {mainnet: hidden, testnet: []}});

test('the data file ships the network\'s own tokens for each network and nothing else', () => {
  assert.deepEqual(Object.keys(dataFile), ['version', 'networks', 'hidden']);
  assert.equal(dataFile.version, 1);
  assert.deepEqual(Object.keys(dataFile.networks), ['mainnet', 'testnet']);
  assert.deepEqual(dataFile.hidden, {mainnet: [], testnet: []});
  for (const network of ['mainnet', 'testnet']) {
    // The file and the module's own copy never drift apart.
    assert.deepEqual(dataFile.networks[network], NETWORK_TOKENS[network].map(entry => ({...entry})));
    assert.ok(dataFile.networks[network].every(entry => entry.kind === 'network'));
  }
  assert.equal(NETWORK_TOKENS.testnet[0].mint_authority, TEST_AUTHORITY);
});

test('a bundle without the owner\'s data still knows the network tokens and the reserved set', () => {
  for (const network of ['mainnet', 'testnet']) assert.deepEqual(site.listed(network).map(e => e.token_id), ['xeris_usdc', 'xrs_native']);
  assert.deepEqual(RESERVED, ['xrs', 'xeris', 'usdc', 'xusdc', 'wxrs', 'xerisusdcoin', 'wrappedxrs']);
  assert.equal(site.markOf(usdcRow, 'mainnet'), 'network');
  assert.equal(site.networkLookalikeOf(userRow('fake_1', 'xUSDC'), 'mainnet')?.token_id, 'xeris_usdc');
  assert.equal(site.hidden('mainnet', 'anything'), false);
  const bare = createVerifiedTokens(null);
  assert.equal(bare.markOf(wxrsRow, 'mainnet'), 'network');
  assert.ok(Object.isFrozen(site.listed('mainnet')) && Object.isFrozen(site.listed('mainnet')[0]) && Object.isFrozen(RESERVED));
});

test('the build step has one line to replace with the owner\'s list', () => {
  const source = readFileSync(new URL('../src/verified-tokens.mjs', import.meta.url), 'utf8');
  assert.equal(source.split('\nconst OWNER_LIST = null; // owner-list\n').length, 2);
});

test('an unknown network is refused', () => {
  assert.throws(() => site.listed('devnet'));
  assert.throws(() => site.markOf(usdcRow, undefined));
});

test('the mark shows only while symbol, decimals and mint authority still match', () => {
  assert.equal(site.markOf(usdcRow, 'mainnet'), 'network');
  assert.equal(site.markOf({...usdcRow, decimals: '6'}, 'mainnet'), 'network');
  assert.equal(site.markOf({...usdcRow, symbol: 'XUSDC'}, 'mainnet'), null);
  assert.equal(site.markOf({...usdcRow, decimals: 9}, 'mainnet'), null);
  assert.equal(site.markOf({...usdcRow, decimals: undefined}, 'mainnet'), null);
  assert.equal(site.markOf({...usdcRow, mint_authority: TEST_AUTHORITY}, 'mainnet'), null);
  assert.equal(site.markOf({...usdcRow, mint_authority: undefined}, 'mainnet'), null);
  // Testnet's tokens have Testnet's authority.
  assert.equal(site.markOf({...usdcRow, mint_authority: TEST_AUTHORITY}, 'testnet'), 'network');
  assert.equal(site.markOf(usdcRow, 'testnet'), null);
  for (const row of [null, undefined, {}, userRow('mvmnt', 'MVMNT'), {token_id: 'xeris_usdc'}]) assert.equal(site.markOf(row, 'mainnet'), null);
});

test('in lists, an archive copy carries the mark only when it was read recently', () => {
  const row = {...usdcRow, read_at_slot: 200_000};
  assert.equal(site.markOf(row, 'mainnet', {tipSlot: 200_000 + MARK_FRESH_SLOTS}), 'network');
  assert.equal(site.markOf({...row, read_at_slot: '200000'}, 'mainnet', {tipSlot: 201_000}), 'network');
  assert.equal(site.markOf(row, 'mainnet', {tipSlot: 200_001 + MARK_FRESH_SLOTS}), null);
  assert.equal(site.markOf(row, 'mainnet'), null, 'no tip, no proof it is recent');
  assert.equal(site.markOf(row, 'mainnet', {tipSlot: 199_999}), null);
  assert.equal(site.markOf({...row, read_at_slot: 'soon'}, 'mainnet', {tipSlot: 200_000}), null);
});

test('copies of the network\'s tokens are named, with the token they are not', () => {
  const lookalike = (symbol, name = 'Some token') => site.networkLookalikeOf(userRow('copy_1', symbol, name), 'mainnet');
  for (const symbol of ['хUSDC', 'xUSDС', 'XUSDC ', 'xU5DC', 'xusdc2', 'usdcx', 'USDC', 'x-usdc']) {
    assert.equal(lookalike(symbol)?.token_id, 'xeris_usdc', symbol);
    assert.equal(lookalike(symbol).coin, undefined);
  }
  for (const symbol of ['wXRS', 'vvXRS', 'WXRS2']) assert.equal(lookalike(symbol)?.token_id, 'xrs_native', symbol);
  assert.equal(lookalike('MOON', 'Wrapped  XRS')?.token_id, 'xrs_native');
  assert.equal(lookalike('XUC', 'Xeris USD Coin')?.token_id, 'xeris_usdc');
  // The XRS coin itself: "Not the XRS coin: different ID".
  for (const symbol of ['XRS', 'XR5', 'XRS2', 'X.R.S', 'Xeris', 'xerisusd']) {
    const hit = lookalike(symbol);
    assert.equal(hit?.coin, true, symbol);
    assert.equal(hit.token_id, 'xrs_native');
  }
  // Ending a symbol with a reserved word is a copy too.
  assert.equal(lookalike('MYUSDC')?.token_id, 'xeris_usdc');
  assert.equal(lookalike('SUPERXRS')?.coin, true);
  for (const symbol of ['MVMNT', 'PEPE', 'ペペ', 'WFLB', '', 'XR', 'MXRSX']) assert.equal(lookalike(symbol), null, symbol);
  assert.equal(site.networkLookalikeOf(null, 'mainnet'), null);
  assert.equal(site.networkLookalikeOf({token_id: 'odd', symbol: 7}, 'mainnet'), null);
  // The real tokens are never copies of themselves, even if their row changed.
  assert.equal(site.networkLookalikeOf(usdcRow, 'mainnet'), null);
  assert.equal(site.networkLookalikeOf({...wxrsRow, symbol: 'XRS'}, 'testnet'), null);
  // A Testnet copy points at Testnet's token.
  assert.equal(site.networkLookalikeOf(userRow('copy_1', 'xUSDC'), 'testnet').mint_authority, TEST_AUTHORITY);
});

test('a name is a copy only when it is a network word, or starts or ends with a network token\'s own word', () => {
  const byName = name => site.networkLookalikeOf(userRow('named_1', 'ROCK', name), 'mainnet');
  // Honest tokens on this network carry its name: a name that only starts or ends with xrs, xeris or usdc is not a copy.
  // "Xeris MoVeMeNT" is a real Testnet token.
  for (const name of ['Xeris Rocket 9', 'Xeris MoVeMeNT', 'USDC Killer', 'Moon XRS', 'The Xeris Fund', 'Super USDC', 'XRS Dog', 'Xeris Gold'])
    assert.equal(byName(name), null, name);
  // So such a token keeps its place: the owner may also check a project token with such a name.
  const list = createVerifiedTokens(ownerList([checked({token_id: 'xg_1', symbol: 'XGLD', name: 'Xeris Gold'})]));
  assert.equal(list.entryOf('mainnet', 'xg_1')?.kind, 'checked');
  // A name that is exactly a reserved word is a copy: "XRS" and "Xeris" name the coin, "USDC" names xUSDC.
  assert.equal(byName('XRS')?.coin, true);
  assert.equal(byName('X e r i s')?.coin, true);
  assert.equal(byName('usdc')?.token_id, 'xeris_usdc');
  assert.equal(byName('Wrapped XRS')?.token_id, 'xrs_native');
  // Starting or ending with xUSDC, wXRS, "Xeris USD Coin" or "Wrapped XRS" is a copy.
  assert.equal(byName('xUSDC Classic')?.token_id, 'xeris_usdc');
  assert.equal(byName('My xUSDC')?.token_id, 'xeris_usdc');
  assert.equal(byName('wXRS 2')?.token_id, 'xrs_native');
  assert.equal(byName('Real Wrapped XRS')?.token_id, 'xrs_native');
  assert.equal(byName('Xeris USD Coin v2')?.token_id, 'xeris_usdc');
  // Starting with "Xeris USD" is a copy of xUSDC; ending with it is not.
  assert.equal(byName('Xeris USD')?.token_id, 'xeris_usdc');
  assert.equal(byName('Xeris USDT')?.token_id, 'xeris_usdc');
  assert.equal(byName('Not Xeris USD'), null);
  // The symbol rule is unchanged: a symbol that starts or ends with xrs, xeris or usdc is still a copy.
  assert.equal(site.networkLookalikeOf(userRow('named_2', 'XRSDOG', 'Xeris Rocket 9'), 'mainnet')?.coin, true);
  assert.equal(site.networkLookalikeOf(userRow('named_3', 'USDCK', 'USDC Killer'), 'mainnet')?.token_id, 'xeris_usdc');
  // The mark-words rule is unchanged: the name still may not use the words of a Xeris mark.
  assert.equal(site.markWords(userRow('named_4', 'ROCK', 'Verified by Xeris'), 'mainnet'), true);
  assert.equal(site.markWords(userRow('named_5', 'ROCK', 'Xeris Rocket 9'), 'mainnet'), false);
});

test('a name, symbol or description using the words of a Xeris mark is called out', () => {
  const uses = (fields) => site.markWords(userRow('mark_1', 'MARK', 'Mark', fields), 'mainnet');
  assert.deepEqual(MARK_WORDS, ['verifiedbyxeris', 'checkedbyxeris', 'madebythexerisnetwork', 'namedbyxeris', 'xerislist']);
  assert.equal(uses({name: 'Verified by Xeris'}), true);
  assert.equal(uses({name: 'Verified by Xer1s'}), true);
  assert.equal(uses({name: 'Сhecked by Xeris'}), true);
  assert.equal(uses({symbol: 'XERIS-LIST!'}), true);
  assert.equal(uses({name: 'On the Xeris list'}), true);
  assert.equal(uses({name: 'Named by Xeris'}), true);
  assert.equal(uses({description: 'Proudly made by the Xeris network.'}), true);
  // A word in front whose last letter joins the mark word's first letter when folded.
  for (const name of ['Dev verified by Xeris', 'Dev Verified by Xeris', 'Dev, verified by Xeris!', 'Dev - Verified by Xeris',
    'Partner named by Xeris']) assert.equal(uses({name}), true, name);
  assert.equal(uses({description: 'Our dev verified by Xeris'}), true);
  assert.equal(uses({}), false);
  assert.equal(uses({name: 'Xeris MoVeMeNT', description: 'A launch'}), false);
  assert.equal(uses({name: null, symbol: undefined, description: 12}), false);
  assert.equal(site.markWords(null, 'mainnet'), false);
  // On the list, it is not a copy of a mark.
  assert.equal(site.markWords({...usdcRow, description: 'Made by the Xeris network'}, 'mainnet'), false);
});

test('a checked project token is listed, marked, and makes no lookalikes', () => {
  const list = createVerifiedTokens(ownerList([checked()]));
  assert.deepEqual(list.listed('mainnet').map(e => e.token_id), ['xeris_usdc', 'xrs_native', 'vg_123']);
  assert.deepEqual(list.listed('testnet').map(e => e.token_id), ['xeris_usdc', 'xrs_native']);
  const real = userRow('vg_123', 'VG', 'Village Green', {mint_authority: 'vg_launch_7e6d59'});
  assert.equal(list.markOf(real, 'mainnet'), 'checked');
  assert.equal(list.markOf(real, 'testnet'), null);
  const copy = userRow('vg_copy', 'VG', 'Village Green');
  assert.equal(list.markOf(copy, 'mainnet'), null);
  assert.equal(list.networkLookalikeOf(copy, 'mainnet'), null);
  assert.equal(list.markWords(copy, 'mainnet'), false);
  assert.deepEqual(list.listedMatching('mainnet', 'vg').map(e => e.token_id), ['vg_123']);
  assert.deepEqual(list.listedMatching('mainnet', 'village  green').map(e => e.token_id), ['vg_123']);
  assert.equal(list.entryOf('mainnet', 'vg_123').name, 'Village Green');
});

test('search finds the list\'s entries by folded symbol or name', () => {
  assert.deepEqual(site.listedMatching('mainnet', 'xUSDC').map(e => e.token_id), ['xeris_usdc']);
  assert.deepEqual(site.listedMatching('mainnet', 'хUSDC').map(e => e.token_id), ['xeris_usdc']);
  assert.deepEqual(site.listedMatching('mainnet', 'Wrapped XRS').map(e => e.token_id), ['xrs_native']);
  assert.deepEqual(site.listedMatching('mainnet', 'xus'), []);
  assert.deepEqual(site.listedMatching('mainnet', '!!!'), []);
  assert.deepEqual(site.listedMatching('mainnet', null), []);
});

test('the web-address rule is shared, so the build refuses what the browser would drop', () => {
  for (const text of ['see example.com', 'https://x', 'www.pepe', 'Dr.Pepe', 'pepe.io/x']) assert.ok(WEB_ADDRESS.test(text), text);
  for (const text of ['Village Green', 'Dr. Pepe', 'V.2', 'X.R.S', '3.14']) assert.ok(!WEB_ADDRESS.test(text), text);
  // An entry the shared rule calls a web address is not listed.
  const list = createVerifiedTokens(ownerList([checked({token_id: 'drp_1', symbol: 'DRP', name: 'Dr.Pepe'})]));
  assert.equal(list.entryOf('mainnet', 'drp_1'), null);
});

test('entries the build would refuse never take effect', () => {
  const bad = [
    checked({kind: 'network', token_id: 'xeris_usdc', symbol: 'FAKE', name: 'Fake', mint_authority: 'someone'}),
    checked({token_id: 'xrs_native'}), checked({token_id: 'bad id'}), checked({kind: 'trusted'}),
    checked({symbol: 'USDC2', token_id: 'a1'}), checked({name: 'Xeris USD Gold', token_id: 'a2', symbol: 'XG'}),
    checked({name: 'XRS', token_id: 'a2b', symbol: 'XG2'}),
    checked({symbol: '', token_id: 'a3'}), checked({symbol: 'S'.repeat(21), token_id: 'a4'}), checked({name: 'N'.repeat(65), token_id: 'a5'}),
    checked({symbol: 'A\u0000B', token_id: 'a6'}), checked({name: 'see example.com', token_id: 'a7'}),
    checked({decimals: 19, token_id: 'a8'}), checked({decimals: '9', token_id: 'a9'}), checked({mint_authority: 'a b', token_id: 'a10'}),
    checked({added: 'yesterday', token_id: 'a11'}), checked({note: 'Visit https://example.org', token_id: 'a12'}),
    checked({note: 'x'.repeat(141), token_id: 'a13'}), null, 'vg_123', [],
  ];
  const list = createVerifiedTokens(ownerList(bad));
  assert.deepEqual(list.listed('mainnet').map(e => e.token_id), ['xeris_usdc', 'xrs_native']);
  // The network's own entries always come from the module, never from the file.
  assert.equal(list.markOf(usdcRow, 'mainnet'), 'network');
  assert.equal(list.markOf({...usdcRow, symbol: 'FAKE', mint_authority: 'someone'}, 'mainnet'), null);
  // A repeat of an earlier entry's ID, folded symbol or folded name is left out; a note is kept.
  const second = createVerifiedTokens(ownerList([checked({note: 'Checked on the project\'s own chat.'}), checked({token_id: 'vg_2', name: 'Other'}),
    checked({token_id: 'vg_3', symbol: 'V G', name: 'Other'}), checked({token_id: 'vg_4', symbol: 'VG4', name: 'Vi11age Green'}), checked()]));
  assert.deepEqual(second.listed('mainnet').map(e => e.token_id), ['xeris_usdc', 'xrs_native', 'vg_123']);
  assert.equal(second.entryOf('mainnet', 'vg_123').note, 'Checked on the project\'s own chat.');
  for (const odd of [undefined, {}, {networks: 'x'}, {networks: {mainnet: 'x'}, hidden: {mainnet: 'x'}}]) {
    assert.deepEqual(createVerifiedTokens(odd).listed('mainnet').map(e => e.token_id), ['xeris_usdc', 'xrs_native']);
  }
});

test('the list holds at most 500 entries per network', () => {
  const many = Array.from({length: 600}, (_, i) => checked({token_id: `p_${i}`, symbol: `P${i}`, name: `Project ${i}`}));
  assert.equal(createVerifiedTokens(ownerList(many)).listed('mainnet').length, 500);
});

test('hidden token IDs are hidden on their own network only', () => {
  const list = createVerifiedTokens(ownerList([checked()], [{token_id: 'lp_rude_123456', added: '2026-11-30'}, {token_id: 'xeris_usdc', added: '2026-11-30'},
    {token_id: 'vg_123', added: '2026-11-30'}, {token_id: 'bad id', added: '2026-11-30'}, null]));
  assert.equal(list.hidden('mainnet', 'lp_rude_123456'), true);
  assert.equal(list.hidden('testnet', 'lp_rude_123456'), false);
  assert.equal(list.hidden('mainnet', 'lp_other'), false);
  assert.equal(list.hidden('mainnet', undefined), false);
  // A listed token is never hidden.
  assert.equal(list.hidden('mainnet', 'xeris_usdc'), false);
  assert.equal(list.hidden('mainnet', 'vg_123'), false);
  assert.equal(list.markOf(usdcRow, 'mainnet'), 'network');
  assert.equal(list.hidden('mainnet', 'bad id'), false);
  const many = Array.from({length: 1200}, (_, i) => ({token_id: `h_${i}`, added: '2026-11-30'}));
  const capped = createVerifiedTokens(ownerList([], many));
  assert.equal(capped.hidden('mainnet', 'h_999'), true);
  assert.equal(capped.hidden('mainnet', 'h_1000'), false);
});

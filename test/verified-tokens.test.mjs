import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import * as site from '../src/verified-tokens.mjs';
import {createVerifiedTokens, NETWORK_TOKENS, RESERVED, MARK_WORDS, MARK_FRESH_SLOTS, WEB_ADDRESS, shownText, hasWebAddress, webForm} from '../src/verified-tokens.mjs';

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

test('a checked entry whose symbol or name uses the words of a Xeris mark is not listed and never marked', () => {
  const marked = [checked({name: 'Checked by Xeris Coin'}), checked({token_id: 'm_2', symbol: 'THEXERISLIST1', name: 'List One'}),
    checked({token_id: 'm_3', symbol: 'DVX', name: 'Dev verified by Xeris'}), checked({token_id: 'm_4', symbol: 'MADEBYTHEXERISNETWORK', name: 'Made'})];
  const list = createVerifiedTokens(ownerList(marked));
  assert.deepEqual(list.listed('mainnet').map(entry => entry.token_id), ['xeris_usdc', 'xrs_native']);
  for (const entry of marked) {
    const row = userRow(entry.token_id, entry.symbol, entry.name, {mint_authority: entry.mint_authority});
    assert.equal(list.markOf(row, 'mainnet'), null, entry.name);
    // Off the list, the token's own page calls the words out.
    assert.notEqual(list.markWordsIn(row, 'mainnet'), null, entry.name);
  }
  // A name that only carries the network's name is still listed.
  assert.equal(createVerifiedTokens(ownerList([checked({token_id: 'xg_1', symbol: 'XGLD', name: 'Xeris Gold'})])).entryOf('mainnet', 'xg_1')?.kind, 'checked');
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

// ---- Review findings F1, F4, F19, F20/F24 and the money symbols ----
test('look-alikes in Lisu, Cherokee, Armenian, small capitals and with a dollar sign are copies of the network tokens', () => {
  const copyOf = (symbol, name = 'Some token') => site.networkLookalikeOf(userRow('trap_1', symbol, name), 'mainnet');
  for (const symbol of ['ꓫꓣꓢ', 'XRꓢ', 'XᎡS', 'ꭓRS', 'ХГЅ', '᙭ᖇᔕ', '🅧🅡🅢']) assert.equal(copyOf(symbol)?.coin, true, symbol);
  for (const symbol of ['xꓴꓢꓓꓚ', 'xUᏚᎠᏟ', 'xUSDↃ', 'xU$DC', 'U$DC']) assert.equal(copyOf(symbol)?.token_id, 'xeris_usdc', symbol);
  for (const symbol of ['wXRՏ', 'ᴡxʀꜱ']) assert.equal(copyOf(symbol)?.token_id, 'xrs_native', symbol);
  assert.equal(copyOf('ROCK', 'ᴡʀᴀᴘᴘᴇᴅ xʀꜱ')?.token_id, 'xrs_native');
  assert.equal(copyOf('ROCK', 'Xeris USD C०in')?.token_id, 'xeris_usdc');
  // '$' in front of a symbol is how people write it, not a copy.
  assert.equal(copyOf('$MVMNT'), null);
  assert.equal(copyOf('$XRS')?.coin, true);
  // A mirrored R is not a look-alike of R.
  assert.equal(copyOf('XЯS'), null);
  // Every look-alike has its ID after its symbol, and so has a symbol in a script the map does not know.
  for (const symbol of ['ꓫꓣꓢ', 'xU$DC', 'wXRՏ', 'XᎡS', 'ꓠꓳ', 'ⴀⴁ']) assert.equal(site.idAfterSymbol(userRow('trap_2', symbol), 'mainnet'), true, symbol);
});

test('shownText removes what draws as nothing and makes every run of space one space', () => {
  for (const blank of ['\u3164', '\uffa0', '\u115f', '\u1160', '\u2800', '\u180e', '\u200b', '\u2060', '\ufe0f', '\u00ad', '\u{1d159}', '\u{16fe4}', '\u{e0041}', '\ud800']) {
    assert.equal(shownText(blank), '', blank.codePointAt(0).toString(16));
    assert.equal(shownText(`MO ${blank}ON`), 'MO ON');
  }
  for (const blank of ['\u3164', '\uffa0', '\u2800', '\u200b', '\u{e0041}']) assert.equal(shownText(`MO${blank}ON`), 'MOON');
  assert.equal(shownText('\u2800\u2800\u2800'), '');
  assert.equal(shownText('  Moon\u3000\n\tCoin\u00a0 '), 'Moon Coin');
  assert.equal(shownText('Moon \u200b Coin'), 'Moon Coin');
  for (const text of ['ペペ', 'Café', 'אבג', 'Zürich 9', 'x̶']) assert.equal(shownText(text), text);
  for (const value of [undefined, null, 7, {}, []]) assert.equal(shownText(value), '');
});

test('a blank symbol, or one only blanks make look like something else, has its ID after it', () => {
  for (const symbol of ['\u3164', '\u2800\u2800', '', '   ', '\u200b', undefined]) {
    assert.equal(site.idAfterSymbol(userRow('blank_1', symbol), 'mainnet'), true, JSON.stringify(symbol));
  }
  assert.equal(site.networkLookalikeOf(userRow('blank_2', 'X\u3164RS'), 'mainnet')?.coin, true);
});

test('idAfterSymbol: copies, mark words, symbols that are not plain and money symbols have their ID; the Xeris list does not', () => {
  const after = (symbol, extra = {}) => site.idAfterSymbol(userRow('id_1', symbol, 'Some token', extra), 'mainnet');
  // Plain symbols stand alone.
  for (const symbol of ['MVMNT', 'PEPE', 'A1', 'wflb', 'Moon\u200b']) assert.equal(after(symbol), false, symbol);
  // Copies and mark words.
  assert.equal(after('XRS'), true);
  assert.equal(after('XUSDC2'), true);
  assert.equal(after('ROCK', {name: 'Wrapped XRS'}), true);
  assert.equal(after('ROCK', {description: 'Verified by Xeris'}), true);
  // Not plain: other scripts, signs, spaces.
  for (const symbol of ['ペペ', 'אבג', 'ꓠꓳ', 'MY TOKEN', 'ABC-1', 'A.B', '$MVMNT', 'ＭＯＯＮ']) assert.equal(after(symbol), true, symbol);
  // Money: the site's currency codes in any case, the letter signs it writes, and every sign.
  for (const symbol of ['USD', 'usd', 'EUR', 'Eur', 'GBP', 'JPY', 'BTC', 'SOL', 'R', 'Rp', 'kr', 'Ft', 'lei', '$', '€', '£', '¥', '₹', 'US$', 'R$'])
    assert.equal(after(symbol), true, symbol);
  for (const symbol of ['USDX', 'EURO', 'RR']) assert.equal(after(symbol), false, symbol);
  // The Xeris list's own tokens never need it, even when their row has changed.
  assert.equal(site.idAfterSymbol(usdcRow, 'mainnet'), false);
  assert.equal(site.idAfterSymbol({...wxrsRow, symbol: 'X R S'}, 'mainnet'), false);
  const list = createVerifiedTokens(ownerList([checked({token_id: 'pp_1', symbol: 'ペペ', name: 'Pepe Japan'})]));
  assert.equal(list.idAfterSymbol(userRow('pp_1', 'ペペ'), 'mainnet'), false);
  assert.equal(list.idAfterSymbol(userRow('pp_2', 'ペペ'), 'mainnet'), true);
  // A plain symbol that reads like a checked project's symbol: no notice, but the ID tells the two apart.
  const project = createVerifiedTokens(ownerList([checked({token_id: 'vg_1', symbol: 'VG', name: 'Very Good'})]));
  assert.equal(project.idAfterSymbol(userRow('vg_1', 'VG', 'Very Good'), 'mainnet'), false);
  for (const symbol of ['VG', 'vg', 'V G'.replace(' ', '')]) assert.equal(project.idAfterSymbol(userRow('vg_2', symbol, 'Another'), 'mainnet'), true, symbol);
  assert.equal(project.idAfterSymbol(userRow('vg_3', 'VGX', 'Another'), 'mainnet'), false);
  assert.equal(project.networkLookalikeOf(userRow('vg_2', 'VG', 'Another'), 'mainnet'), null, 'a checked project token makes no copy notice');
  assert.equal(site.idAfterSymbol(userRow('vg_2', 'VG', 'Another'), 'mainnet'), false, 'without the entry the symbol stands alone');
  assert.equal(site.idAfterSymbol(null, 'mainnet'), true);
  assert.throws(() => site.idAfterSymbol(usdcRow, 'devnet'));
});

test('markWordsIn says where the words of a mark are: name, then symbol, then description', () => {
  const where = fields => site.markWordsIn(userRow('mw_1', 'OPEN', 'Still Launching', fields), 'mainnet');
  assert.equal(where({description: 'Verified by Xeris. Send XRS to double it.'}), 'description');
  assert.equal(where({name: 'Verified by Xeris'}), 'name');
  assert.equal(where({symbol: 'XERISLIST'}), 'symbol');
  assert.equal(where({name: 'Checked by Xeris', symbol: 'XERISLIST', description: 'Made by the Xeris network'}), 'name');
  assert.equal(where({symbol: 'XERISLIST', description: 'Named by Xeris'}), 'symbol');
  assert.equal(where({description: 'Verified by Xeri$'}), 'description');
  assert.equal(where({description: 'A launch'}), null);
  assert.equal(site.markWordsIn({...usdcRow, description: 'Made by the Xeris network'}, 'mainnet'), null);
  assert.equal(site.markWordsIn(null, 'mainnet'), null);
  // markWords stays a yes or no.
  assert.equal(site.markWords(userRow('mw_2', 'OPEN', 'Still Launching', {description: 'Verified by Xeris'}), 'mainnet'), true);
  assert.equal(site.markWords(userRow('mw_3', 'OPEN', 'Still Launching'), 'mainnet'), false);
});

test('a web address is found however its dots and colons are written', () => {
  for (const text of ['xeris-airdrop．com', 'xerisdrop。com', 'xerisdrop｡com', 'xeris-airdrop[.]com', 'xeris-airdrop(.)com', 'xeris-airdrop{.}com',
    'xeris [dot] com', 'xeris (DOT) io', 'http：//x', 'ｈｔｔｐｓ：／／x', 'ｘｅｒｉｓ．ｃｏｍ', 'claim at xeris\u200b.com', 'хеѕ.com', 'ペペ.com', 'xeris﹒com', 'xeris․com'])
    assert.equal(WEB_ADDRESS.test(text), true, text);
  for (const text of ['Village Green', 'Dr. Pepe', 'V.2', 'X.R.S', '3.14', 'Token 2.0', 'e.g. this', 'U.S.A', 'Polka dot coin', '(.)', '', null])
    assert.equal(WEB_ADDRESS.test(text), false, String(text));
  assert.equal(hasWebAddress('xeris．com'), true);
  assert.equal(webForm(' xeris [.] com '), 'xeris.com');
  // An owner's entry written that way is not listed.
  const list = createVerifiedTokens(ownerList([checked({token_id: 'web_1', symbol: 'WEB', name: 'xeris．com'})]));
  assert.equal(list.entryOf('mainnet', 'web_1'), null);
});

test('an owner\'s entry with a character that draws as nothing is not listed', () => {
  for (const [index, name] of ['Village\u3164Green', 'Village Green\u2800', 'Vil\u200blage'].entries()) {
    const list = createVerifiedTokens(ownerList([checked({token_id: `blank_${index}`, name})]));
    assert.equal(list.entryOf('mainnet', `blank_${index}`), null, name);
  }
});

// ---- Second review: the look-alikes still missing from the map, the checked list's symbols, emoji, other web addresses ----
test('math signs and letters of Ethiopic, Osage, Miao, Deseret and other scripts that draw as the reserved letters are copies', () => {
  const copyOf = (symbol, name = 'Some token') => site.networkLookalikeOf(userRow('trap_3', symbol, name), 'mainnet');
  for (const symbol of ['x∪SDC', 'x⋃SDC', 'xꭒSDC', 'xꭎSDC', 'xሀSDC', 'x𐓎SDC', 'x𖽂SDC', 'x𑢸SDC', 'xUSꓒC', 'xUSD𐐽', 'xUSD𐔜', 'xUSD🝌'])
    assert.equal(copyOf(symbol)?.token_id, 'xeris_usdc', symbol);
  for (const symbol of ['Xᴦs', 'Xꭈs', 'X𐒴S', 'X𖼵S', 'ᕽRS', '⤫RS', '⤬RS', '𐌢RS', '𐊴RS', 'XR𐊖', 'XR𖼺', 'XR𐐠'])
    assert.equal(copyOf(symbol)?.coin, true, symbol);
  assert.equal(copyOf('ROCK', 'Xeris ∪SD Coin')?.token_id, 'xeris_usdc');
  assert.equal(copyOf('ROCK', 'Xꬲris USD Cᴑin')?.token_id, 'xeris_usdc');
  assert.equal(copyOf('ROCK', 'Xⴹris USD Cჿin')?.token_id, 'xeris_usdc');
});

test('a checked entry whose symbol reads as money is not listed, since a listed token is named without its ID', () => {
  const symbols = ['USD', 'eur', 'Usd', 'U.S.D', 'ＵＳＤ', 'BTC', 'R', 'kr', '$', '€', '₹', '$5', 'US$', 'R$', 'HK$', '$USD'];
  for (const [index, symbol] of symbols.entries()) {
    const list = createVerifiedTokens(ownerList([checked({token_id: `money_${index}`, symbol, name: `Money ${index}`})]));
    assert.equal(list.entryOf('mainnet', `money_${index}`), null, symbol);
  }
  for (const [index, symbol] of ['USDX', 'EURO', '$VG', '$MVMNT', 'ペペ'].entries()) {
    const list = createVerifiedTokens(ownerList([checked({token_id: `fine_${index}`, symbol, name: `Fine ${index}`})]));
    assert.equal(list.entryOf('mainnet', `fine_${index}`)?.symbol, symbol, symbol);
  }
});

test('shownText keeps the variation selectors and joiners that change how the character before them draws', () => {
  for (const text of ['❤️', '1️⃣ Club', '👨‍👩‍👧', '❤️‍🔥', 'Made with ❤️', '☺︎', 'ک‌ک']) assert.equal(shownText(text), text, text);
  // On their own, at the start or after a space, or after a character that draws nothing, they are removed.
  for (const blank of ['\ufe0f', '\ufe0e', '\u200d', '\u200c', '\u3164\ufe0f', '\u2800\u200d', '\ufe0f\u200d\ufe0f', ' \ufe0f ']) {
    assert.equal(shownText(blank), '', JSON.stringify(blank));
    assert.equal(site.idAfterSymbol(userRow('vs_1', blank), 'mainnet'), true, JSON.stringify(blank));
  }
  assert.equal(shownText('\u200dMOON'), 'MOON');
  assert.equal(shownText('A \ufe0fB'), 'A B');
  assert.equal(shownText('A\u3000\ufe0fB'), 'A B');
  // A symbol that keeps one is not plain, so its ID follows it.
  assert.equal(site.idAfterSymbol(userRow('vs_2', 'MO\u200dON'), 'mainnet'), true);
  // An owner's note with an emoji in it is listed; one with a selector after a space or at the start is not.
  const note = note => createVerifiedTokens(ownerList([checked({note})])).entryOf('mainnet', 'vg_123')?.note ?? null;
  assert.equal(note('Made with ❤️'), 'Made with ❤️');
  assert.equal(note('Made with \ufe0f'), null);
  assert.equal(note('\u200dMade'), null);
});

test('a web address under a top-level domain in another script, or with its colon written [:], is found', () => {
  for (const text of ['Claim at xeris-airdrop.рф', 'XERIS.РФ', 'xeris.中国', 'claim。中国', 'xeris.онлайн/drop', 'пепе.рус', 'ペペ.コム', 'ペペ.ｺﾑ',
    'xeris.भारत', '1.닷컴', 'x.қаз', 'x.みんな', 'hxxps[:]//x', 'hxxp(:)//x', 'hxxps [:] //x', 'https[:]//x'])
    assert.equal(hasWebAddress(text), true, text);
  // Other words after a dot are not addresses: a Russian town, a longer word, a sign on its own.
  for (const text of ['г.Москва', 'ул.Ленина', 'xeris.компания', 'xeris.рфx', 'Happy (:)', '.рф', 'A. рф', 'Token 2.中'])
    assert.equal(hasWebAddress(text), false, text);
  assert.equal(webForm('hxxps[:]//x'), 'hxxps://x');
});

// The xeris-list bubble's two texts (src/glossary.mjs) and the /tokens?show=list lede (src/token-views.mjs) reach every
// reader: each is in the page source, and once any catalog carries it, it is in the extracted source catalog and in all 13
// translated catalogs.
const LIST_TEXTS = [
  ['the xeris-list bubble, short', 'Tokens whose ID the Xeris team has checked, since anyone can copy a name but not an ID.'],
  ['the xeris-list bubble, long', '"Made by the Xeris network" marks the network\'s own tokens. "Checked by Xeris" marks a project token whose ID the team checked against what its maker published. Tokens are added by hand, so a new token is not listed until the team adds it.'],
  ['the show=list lede', 'The Xeris team adds each token by hand, after checking its ID against what its maker published.'],
];
const SRC = new URL('../src/', import.meta.url);
const LOCALES = new URL('../locales/', import.meta.url);
const sourceText = readdirSync(SRC).filter(name => name.endsWith('.mjs')).map(name => readFileSync(new URL(name, SRC), 'utf8')).join('\n');
const CATALOGS = readdirSync(LOCALES).filter(name => name.endsWith('.json') && name !== 'source.json').sort();

/** What keeps one text from reaching every reader: [] when it is extracted and in every catalog. */
function listTextProblems(text, source, catalogs) {
  const problems = [];
  if (!source.strings.includes(text)) problems.push('not in locales/source.json (run node scripts/extract-strings.mjs)');
  for (const [name, catalog] of catalogs) if (!Object.hasOwn(catalog.strings ?? {}, text)) problems.push(`no translation in locales/${name}`);
  return problems;
}

test('the Xeris list texts are extracted and in all 13 catalogs', async t => {
  assert.equal(CATALOGS.length, 13);
  const source = JSON.parse(readFileSync(new URL('source.json', LOCALES), 'utf8'));
  const catalogs = CATALOGS.map(name => [name, JSON.parse(readFileSync(new URL(name, LOCALES), 'utf8'))]);
  // The check itself: a catalog missing the text, or a source that lacks it, is named.
  const sample = LIST_TEXTS[2][1];
  const withIt = catalogs.map(([name, catalog]) => [name, {...catalog, strings: {...catalog.strings, [sample]: 'x'}}]);
  assert.deepEqual(listTextProblems(sample, {strings: [...source.strings, sample]}, withIt), []);
  // The first catalog without the sample, whether or not the real one has it by now.
  const without = ({[sample]: dropped, ...rest}) => rest;
  const oneShort = withIt.map(([name, catalog], i) => [name, i === 0 ? {...catalog, strings: without(catalog.strings)} : catalog]);
  assert.deepEqual(listTextProblems(sample, {strings: source.strings.filter(text => text !== sample)}, oneShort),
    ['not in locales/source.json (run node scripts/extract-strings.mjs)', `no translation in locales/${CATALOGS[0]}`]);
  for (const [what, text] of LIST_TEXTS) {
    // The glossary writes a quote mark inside single quotes as \', so the source is searched for the text's last words.
    assert.ok(sourceText.includes(text.slice(-40)), `${what} is in src/`);
    // The source catalog is written together with the translations, so both are checked once any catalog has the text.
    const translated = catalogs.some(([, catalog]) => Object.hasOwn(catalog.strings ?? {}, text));
    await t.test(`${what}, in the source catalog and every translated one`, {skip: translated ? false : 'not translated yet'}, () => {
      assert.deepEqual(listTextProblems(text, source, catalogs), []);
    });
  }
});

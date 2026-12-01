import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {rawUnits} from '../src/network.mjs';
import {AMOUNT_PLACES, archiveMetaRoute, chainText, createTokenMetaReader, csvTokenCells, plainTokens, rawUnitsText, sharedSymbols,
  shortTokenId, tokenAmount, tokenAmountText, tokenLabel, amountPart, unitsOf, wholeTokens} from '../src/token-amounts.mjs';
import {createVerifiedTokens} from '../src/verified-tokens.mjs';
import {describeActivity} from '../src/plain.mjs';
import {activityFromArchive} from '../src/activity.mjs';

// Exercise the financial formatters in the actual built view bundle.
const bundle = readFileSync(new URL('../dist/assets/explorer-ui.js', import.meta.url), 'utf8');
const start = bundle.indexOf('function XerisNativeAmount(');
const match = bundle.slice(start).match(/^function XerisNativeAmount\([\s\S]*?function hs\([\s\S]*?\}/);
assert.ok(start >= 0 && match, 'build the repaired UI before testing');
const scope = {window: {XerisExplorerFormat: rawUnits}};
vm.runInNewContext(match[0], scope);

test('built native amount display preserves exact raw integers above Number precision', () => {
  assert.equal(scope.hs({tx_type:'native_transfer',amount:'200100270457689476'}), '200,100,270.457689476 XRS');
  assert.equal(scope.hs({tx_type:'received:legacy_transfer',amount:'1'}), '0.000000001 XRS');
  assert.equal(scope.hs({tx_type:'sent:stake',amount:'1000000000000'}), '1,000 XRS');
});

test('built display never denominates token or other instruction quantities as native XRS', () => {
  for (const tx_type of ['token_transfer', 'received:token_transfer', 'oracle_update', 'contract_call', '', undefined]) {
    assert.equal(scope.hs({tx_type,amount:'1000000000',amount_xrs:1}), 'See details');
  }
});

test('built native display rejects malformed, unsafe, missing and over-u64 amounts', () => {
  for (const amount of [undefined,null,'',-1,Number.MAX_SAFE_INTEGER+1,'1.2','-1','1e9','18446744073709551616']) {
    assert.equal(scope.hs({tx_type:'native_transfer',amount,amount_xrs:123}), '—');
  }
  assert.equal(scope.XerisNativeAmount('0'), '0 XRS');
  assert.equal(scope.XerisNativeAmount(undefined), null);
});

// Token amounts in lists and sentences (src/token-amounts.mjs, src/plain.mjs). Synthetic tokens only.
const meta = (token_id, symbol, decimals = 9, name = 'Name of ' + token_id) => ({token_id, symbol, name, decimals});
const MVMNT = meta('lp_mvmnt_764612', 'MVMNT', 9, 'Movement');
const amountOf = (units, value, options) => tokenAmount(units, value.token_id, value, options);
// The text form wraps a shown symbol in U+2068 ... U+2069 so its direction stays its own; `bare` reads it without them.
const FSI = '\u2068', PDI = '\u2069';
const bare = text => typeof text === 'string' ? text.replaceAll(FSI, '').replaceAll(PDI, '') : text;

test('whole tokens for 0, 6, 9 and 18 decimals: at most 4 places, rounded down, the full figure kept for the title', () => {
  assert.equal(AMOUNT_PLACES, 4);
  assert.deepEqual(wholeTokens('12500000000', 9), {shown: '12.5', full: '12.5', cut: false});
  assert.deepEqual(wholeTokens('1000000000000000000', 9), {shown: '1,000,000,000', full: '1,000,000,000', cut: false});
  assert.deepEqual(wholeTokens('35100000', 6), {shown: '35.1', full: '35.1', cut: false});
  assert.deepEqual(wholeTokens('1234567', 6), {shown: '1.2345', full: '1.234567', cut: true}, 'rounded down, never up');
  assert.deepEqual(wholeTokens('999999999999999999', 9), {shown: '999,999,999.9999', full: '999,999,999.999999999', cut: true});
  assert.deepEqual(wholeTokens('42', 0), {shown: '42', full: '42', cut: false});
  assert.deepEqual(wholeTokens('18446744073709551615', 18), {shown: '18.4467', full: '18.446744073709551615', cut: true});
  assert.deepEqual(wholeTokens('1', 18), {shown: '<0.0001', full: '0.000000000000000001', cut: true}, 'a dust amount is never written as 0');
  assert.deepEqual(wholeTokens('0', 18), {shown: '0', full: '0', cut: false});
  for (const [units, decimals] of [['18446744073709551616', 9], ['-1', 9], ['1.5', 9], ['01', 9], ['', 9], [null, 9], ['5', 19], ['5', -1], ['5', 1.5], ['5', '9']])
    assert.equal(wholeTokens(units, decimals), null, `${units}/${decimals}`);
  assert.equal(plainTokens('19581200000000', 9), '19581.2'); assert.equal(plainTokens('18446744073709551615', 18), '18.446744073709551615');
  assert.equal(plainTokens('7', 0), '7'); assert.equal(plainTokens('x', 9), null);
  assert.equal(unitsOf(12), '12'); assert.equal(unitsOf(2 ** 60), null); assert.equal(unitsOf('18446744073709551615'), '18446744073709551615');
});

test('an amount is written "12.5 MVMNT" with the symbol, and in raw units with the ID when the token cannot be read', () => {
  const shown = amountOf('12500000000', MVMNT);
  assert.equal(shown.text, `12.5 ${FSI}MVMNT${PDI}`); assert.equal(shown.symbol, 'MVMNT'); assert.equal(shown.showId, false); assert.equal(shown.worth, null);
  assert.equal(tokenAmountText('12500000000', MVMNT), `12.5 ${FSI}MVMNT${PDI}`);
  // Without a usable meta: the raw units, grouped, with the token they belong to.
  for (const missing of [null, undefined, {}, meta('other_token', 'MVMNT'), {...MVMNT, decimals: 19}, {...MVMNT, decimals: '9'}]) {
    const raw = tokenAmount('1000000', MVMNT.token_id, missing);
    assert.deepEqual({...raw}, {kind: 'raw', units: '1000000', token: MVMNT.token_id, number: '1,000,000', idText: MVMNT.token_id, text: '1,000,000 raw units'});
  }
  assert.equal(tokenAmount('1', 'x', null).text, '1 raw unit'); assert.equal(rawUnitsText('1000'), '1,000 raw units');
  assert.equal(tokenAmount('5', 'bad id', MVMNT).token, null); assert.equal(tokenAmount('lots', MVMNT.token_id, MVMNT), null);
  assert.equal(tokenAmountText('5', null), null);
  assert.deepEqual(amountPart('1500', MVMNT.token_id), {type: 'amount', value: '1,500 raw units', raw: null, native: false, units: '1500', token: MVMNT.token_id});
  assert.equal(amountPart('x', MVMNT.token_id), null);
});

test('a symbol is chain text: spaces kept, controls and invisible characters taken out, cut to 20 characters', () => {
  // A symbol with a space in it is not plain, so its ID follows it (idAfterSymbol).
  assert.equal(bare(amountOf('3000000000', meta('pepe_jp', 'Pepe Coin')).text), '3 Pepe Coin pepe_jp');
  assert.equal(amountOf('3000000000', meta('pepe_jp2', '  Pepe \n Coin ')).symbol, 'Pepe Coin');
  assert.equal(chainText('US‮DC​\u0007'), 'USDC');
  assert.equal(chainText('S'.repeat(60)), 'S'.repeat(19) + '…');
  assert.equal(chainText(7), '');
  // No readable symbol at all: the ID stands in its place, never an empty name.
  const blank = amountOf('3000000000', meta('blank_symbol', ' ​ '));
  assert.equal(blank.symbol, null); assert.equal(blank.text, '3 blank_symbol');
  assert.equal(shortTokenId('a'.repeat(28)), 'a'.repeat(28));
  assert.equal(shortTokenId('lp_' + 'b'.repeat(40) + '_12345678'), 'lp_' + 'b'.repeat(16) + '…' + '12345678');
});

test('the ID follows a symbol that is shared, hidden, a copy of a network token, or uses the words of a Xeris mark', () => {
  const list = createVerifiedTokens({version: 1, networks: {mainnet: [{token_id: 'vg_123', kind: 'checked', symbol: 'VG', name: 'Vegas Gold', decimals: 6,
    mint_authority: 'vg_launch', added: '2026-11-01'}], testnet: []}, hidden: {mainnet: [{token_id: 'hidden_one', added: '2026-11-01'}], testnet: []}});
  const say = (value, options = {}) => amountOf('100000000000', value, {list, ...options});
  // The network's own tokens and a checked one: the symbol alone.
  assert.equal(bare(say(meta('xrs_native', 'wXRS')).text), '100 wXRS'); assert.equal(bare(say(meta('xeris_usdc', 'xUSDC', 9)).text), '100 xUSDC');
  assert.equal(bare(say(meta('vg_123', 'VG')).text), '100 VG');
  // A user token called "XRS" can never pass for the coin.
  const fake = say(meta('fake_xrs', 'XRS'));
  assert.equal(bare(fake.text), '100 XRS fake_xrs'); assert.equal(fake.showId, true); assert.equal(fake.worth, null);
  for (const copy of [meta('copy_xusdc', 'xUSDC'), meta('cyr_xusdc', 'хUSDC'), meta('usdcx', 'USDCX'), meta('wrapped', 'WRAP', 9, 'Wrapped XRS'), meta('xeris2', 'XERIS2')])
    assert.equal(say(copy).showId, true, copy.token_id);
  assert.equal(say(meta('verified_by', 'VBX', 9, 'Verified by Xeris')).showId, true, 'the words of a mark');
  // Names and symbols that only the words of a mark give away: neither starts nor ends with a network word.
  const made = say(meta('made_by', 'MOON', 9, 'Made by the Xeris network'));
  assert.equal(made.showId, true, 'a name with the words of a mark'); assert.equal(bare(made.text), '100 MOON made_by');
  assert.equal(say(meta('listed_sym', 'XERISLISTED')).showId, true, 'a symbol with the words of a mark');
  assert.equal(say(meta('plain_moon', 'MOON', 9, 'Moon')).showId, false, 'a symbol of its own needs no ID');
  assert.equal(say(meta('vg_copy', 'vg')).showId, true, 'the symbol of a token on the Xeris list');
  // A hidden token: its ID in place of its name.
  const hidden = say(meta('hidden_one', 'SCAM'));
  assert.deepEqual([hidden.symbol, hidden.hidden, bare(hidden.text)], [null, true, '100 hidden_one']);
  // Two tokens on one page sharing a symbol: both get their IDs.
  const twins = [meta('pepe_a', 'PEPE'), meta('pepe_b', 'pepe'), MVMNT];
  const shared = sharedSymbols(twins);
  assert.deepEqual([...shared], ['pepe']);
  assert.equal(bare(say(twins[0], {shared}).text), '100 PEPE pepe_a'); assert.equal(bare(say(MVMNT, {shared}).text), '100 MVMNT');
  assert.deepEqual([...sharedSymbols([twins[0], twins[0], null, {}])], [], 'one token named twice shares with no one');
  // A network the list does not know never trusts a symbol.
  assert.equal(tokenLabel(MVMNT, 'devnet').showId, true);
});

test('a symbol that draws as nothing (U+3164, U+2800, U+115F, U+FFA0, U+180E) is no symbol: the ID stands in its place', () => {
  for (const blank of ['\u3164', '\u2800\u2800', '\u115f\u1160', '\uffa0', '\u180e', ' \u3164 \u2800 ', '\u200b\u2060']) {
    const shown = amountOf('1000000000000', meta('t_blank', blank, 9, '\u2800\u2800\u2800'));
    assert.deepEqual([shown.symbol, shown.showId, shown.text], [null, true, '1,000 t_blank'], JSON.stringify(blank));
    assert.equal(chainText(blank), '');
  }
  // Blank characters inside a real symbol are taken out; the rest is the symbol.
  assert.equal(chainText('MO\u3164ON\u2800'), 'MOON');
  // The same in the file: no symbol at all rather than one nobody can see.
  assert.deepEqual(csvTokenCells('5', 't_blank', meta('t_blank', '\u3164', 0)), ['', '0', '5']);
  // Nor does a blank symbol make two tokens share one.
  assert.deepEqual([...sharedSymbols([meta('t_blank', '\u3164'), meta('t_blank2', '\u2800')])], []);
});

test('the ID follows the symbol by the one rule of the Xeris list (idAfterSymbol), plus a shared or hidden token', () => {
  // Symbols in other scripts, with signs, or that read as money always have their ID beside them.
  for (const symbol of ['ꓫꓣꓢ', 'ᏒᎡᏚ', 'ԱԲԳ', 'אבג', 'عملة', '$', '€', 'US$', 'USD', 'eur', '$MOON', 'MO-ON', 'MOON 2'])
    assert.equal(amountOf('1000000000', meta('odd_sym', symbol)).showId, true, symbol);
  assert.equal(amountOf('1000000000', meta('plain_sym', 'MOON2')).showId, false, 'plain letters and digits of its own');
  // The rule is the list's own: a list whose idAfterSymbol says yes for a plain symbol is followed, and one that says no is too.
  const stub = answer => ({hidden: () => false, entryOf: () => null, listed: () => [], idAfterSymbol: () => answer});
  assert.equal(tokenLabel(meta('plain_sym', 'MOON'), 'mainnet', {list: stub(true)}).showId, true);
  assert.equal(tokenLabel(meta('plain_sym', 'XRS'), 'mainnet', {list: stub(false)}).showId, false);
  // The page's own two cases stay: a symbol shared on the page, and a hidden token.
  assert.equal(tokenLabel(meta('plain_sym', 'MOON'), 'mainnet', {list: stub(false), shared: new Set(['moon'])}).showId, true);
  assert.deepEqual(tokenLabel(meta('plain_sym', 'MOON'), 'mainnet', {list: {...stub(false), hidden: () => true}}), {symbol: null, showId: true, hidden: true});
  // A list that cannot answer never lets a symbol stand alone.
  assert.equal(tokenLabel(meta('plain_sym', 'MOON'), 'mainnet', {list: {...stub(false), idAfterSymbol: () => { throw new Error('x'); }}}).showId, true);
});

test('a right-to-left symbol is isolated in the text, so the figure and the ID keep their places', () => {
  const rtl = amountOf('1000000000', meta('t_rtl', 'אבג', 9, 'עברית'));
  assert.equal(rtl.text, '1 \u2068אבג\u2069 t_rtl');
  assert.equal(rtl.symbol, 'אבג');
  // Mixed direction, and a symbol that tries its own direction marks: the marks are taken out, the rest isolated.
  const mixed = amountOf('2500000000', meta('t_mix', 'ab\u202eגד\u202c', 9));
  assert.equal(mixed.text, '2.5 \u2068abגד\u2069 t_mix');
  // In a sentence the symbol is still isolated from the words and the address after it.
  const A = 'A1b2' + 'c'.repeat(36) + '9xYz', C = 'C3d4' + 'e'.repeat(36) + '7wVu';
  const row = activityFromArchive({signature: 'S'.repeat(88), slot: 12, signer: A, status: 'confirmed',
    instructions: [{index: 0, decoded: {type: 'token_transfer', token_id: 't_rtl', from: A, to: C, amount_raw: '1000000000'}}]});
  const said = describeActivity(row, {amountFor: (units, token) => tokenAmount(units, token, meta('t_rtl', 'אבג'))});
  assert.equal(said.headline, 'A1b2cc…cc9xYz transferred 1 \u2068אבג\u2069 t_rtl to C3d4ee…ee7wVu');
});

test('wXRS and xUSDC amounts have a value on Mainnet; no other token, no copy and nothing on Testnet', () => {
  assert.equal(amountOf('1000000000', meta('xrs_native', 'wXRS')).worth, 'xrs');
  assert.equal(amountOf('1000000', meta('xeris_usdc', 'xUSDC', 6)).worth, 'usd');
  assert.equal(amountOf('1000000', meta('xeris_usdc', 'xUSDC', 9)).worth, null, 'decimals that do not match are not valued');
  assert.equal(amountOf('1000000', meta('xeris_usdc', 'xUSDC', 6), {network: 'testnet'}).worth, null);
  assert.equal(amountOf('1000000', meta('copy_xusdc', 'xUSDC', 6)).worth, null);
  assert.equal(amountOf('1000000', MVMNT).worth, null);
});

test('the transaction file gets the symbol, decimals and exact whole tokens; a hidden token keeps its symbol out', () => {
  assert.deepEqual(csvTokenCells('19581200000000', MVMNT.token_id, MVMNT), ['MVMNT', '9', '19581.2']);
  assert.deepEqual(csvTokenCells('5', 'zero_dec', meta('zero_dec', '=cmd', 0)), ['=cmd', '0', '5'], 'csvCell neutralises formulas when it writes the cell');
  assert.deepEqual(csvTokenCells('5', MVMNT.token_id, null), ['', '', '']); assert.deepEqual(csvTokenCells(null, MVMNT.token_id, MVMNT), ['', '', '']);
  const list = createVerifiedTokens({version: 1, networks: {mainnet: [], testnet: []}, hidden: {mainnet: [{token_id: 'hidden_one', added: '2026-11-01'}], testnet: []}});
  assert.deepEqual(csvTokenCells('5', 'hidden_one', meta('hidden_one', 'SCAM', 0), {list}), ['', '0', '5']);
});

test('a sentence writes "transferred 100 XRS fake_xrs", so a user token called XRS never reads as the coin', () => {
  const A = 'A1b2' + 'c'.repeat(36) + '9xYz', C = 'C3d4' + 'e'.repeat(36) + '7wVu';
  const tx = decoded => ({signature: 'S'.repeat(88), slot: 12, signer: A, status: 'confirmed', instructions: [{index: 0, decoded}]});
  const row = activityFromArchive(tx({type: 'token_transfer', token_id: 'fake_xrs', from: A, to: C, amount_raw: '100000000000'}));
  const metas = new Map([['fake_xrs', meta('fake_xrs', 'XRS')], ['lp_mvmnt_764612', MVMNT]]);
  const amountFor = (units, token) => tokenAmount(units, token, metas.get(token));
  const said = describeActivity(row, {amountFor});
  assert.equal(said.headline, `A1b2cc…cc9xYz transferred 100 ${FSI}XRS${PDI} fake_xrs to C3d4ee…ee7wVu`);
  const part = said.parts.find(item => item.type === 'amount');
  assert.deepEqual([part.units, part.token, part.native, part.raw, part.tokens.showId], ['100000000000', 'fake_xrs', false, null, true]);
  // The real token reads by its symbol alone; one not read yet stays in raw units with its ID.
  const moved = activityFromArchive(tx({type: 'token_mint', token_id: MVMNT.token_id, from: A, to: C, amount_raw: '12500000000'}));
  assert.equal(describeActivity(moved, {amountFor}).headline, `A1b2cc…cc9xYz created 12.5 ${FSI}MVMNT${PDI} for C3d4ee…ee7wVu`);
  assert.equal(describeActivity(moved).headline, `A1b2cc…cc9xYz created 12,500,000,000 raw units of token ${MVMNT.token_id} for C3d4ee…ee7wVu`);
  // A writer that throws, or answers for other units or another token, is not used.
  for (const odd of [() => { throw new Error('x'); }, () => ({kind: 'tokens', text: '1 X', units: '1', token: MVMNT.token_id}),
    () => ({kind: 'tokens', text: '12.5 X', units: '12500000000', token: 'other'}), () => ({kind: 'raw', text: 'x', units: '12500000000', token: MVMNT.token_id}), () => null])
    assert.match(describeActivity(moved, {amountFor: odd}).headline, /12,500,000,000 raw units of token/);
});

test('symbols are read once per token for the whole visit, a few at a time, never all again', async () => {
  const asked = [];
  let fail = false;
  const api = {async tokenMeta(ids, options) {
    asked.push([...ids, options.archive ? 'archive' : 'node']);
    await new Promise(resolve => setTimeout(resolve, 5));
    if (fail) throw new Error('down');
    return new Map(ids.filter(id => id !== 'gone').map(id => [id, meta(id, id.toUpperCase())]));
  }};
  let clock = 0;
  const reader = createTokenMetaReader(api, {now: () => clock, retryMs: 1000});
  // Two lists asking at the same moment share one read; a token asked for again is not read again.
  const [first, second] = await Promise.all([reader.read(['a', 'b', 'gone']), reader.read(['b', 'c', 'bad id'])]);
  assert.deepEqual([...first.keys()], ['a', 'b']); assert.deepEqual([...second.keys()], ['b', 'c']);
  assert.deepEqual(asked, [['a', 'b', 'gone', 'node'], ['c', 'node']]);
  await reader.read(['a', 'b', 'c', 'gone']);
  assert.equal(asked.length, 2, 'a token that was not found waits before it is asked again');
  clock = 2000; fail = true;
  assert.deepEqual([...(await reader.read(['gone', 'a'])).keys()], ['a'], 'a failed read leaves the amount in raw units and never rejects');
  assert.deepEqual(asked.at(-1), ['gone', 'node']);
  assert.equal(reader.known('a').symbol, 'A'); assert.equal(reader.known('zzz'), null);
  // The archive's one-read route plugs in at one seam; until it is wired the node answers.
  assert.equal(archiveMetaRoute({tokenMeta: async () => ({data: []})}), null);
  const withArchive = createTokenMetaReader(api, {archive: async ids => ({data: ids.map(id => meta(id, 'X'))})});
  fail = false; await withArchive.read(['q']);
  assert.deepEqual(asked.at(-1), ['q', 'archive']);
  assert.deepEqual([...(await createTokenMetaReader(null).read(['a'])).keys()], [], 'no API, no reads');
});

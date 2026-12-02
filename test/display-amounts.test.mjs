import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {rawUnits} from '../src/network.mjs';
import {AMOUNT_PLACES, archiveMetaRoute, chainText, createTokenMetaReader, csvTokenCells, plainTokens, rawUnitsText, sharedSymbols,
  shortTokenId, tokenAmount, tokenAmountText, tokenLabel, amountPart, unitsOf, wholeTokens} from '../src/token-amounts.mjs';
import {tokenRoutesWithin, TOKEN_GATE_WAIT_MS} from '../src/history-client.mjs';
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
  // The archive's one-read route plugs in at one seam; a history client without its gate gives none, and the node answers.
  assert.equal(archiveMetaRoute({tokenMeta: async () => ({data: []})}), null);
  assert.equal(archiveMetaRoute(null), null);
  const withArchive = createTokenMetaReader(api, {archive: async ids => ({data: ids.map(id => meta(id, 'X'))})});
  fail = false; await withArchive.read(['q']);
  assert.deepEqual(asked.at(-1), ['q', 'archive']);
  assert.deepEqual([...(await createTokenMetaReader(null).read(['a'])).keys()], [], 'no API, no reads');
});

// ---- The archive names every token on a page in one read ----

// A history client in miniature: its gate, its meta method, and every call it was given.
function fakeHistory({available = true, answer = ids => ({data: ids.map(id => ({...meta(id, id.toUpperCase()), read_at_slot: 900}))}), delayMs = 0} = {}) {
  const calls = [];
  return {calls, client: {
    async tokenRoutesAvailable() { calls.push('gate'); return typeof available === 'function' ? available() : available; },
    async tokenMeta(ids) {
      calls.push(['meta', ...ids]);
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      return typeof answer === 'function' ? answer(ids) : answer;
    }}};
}
const metaCalls = calls => calls.filter(call => Array.isArray(call)).length;

test('the archive seam asks only once the archive serves token routes, 25 IDs a read, and gives the node back every other case', async () => {
  // Not redeployed yet (or Testnet): the gate says no, so the meta route is never asked.
  const old = fakeHistory({available: false});
  assert.equal(await archiveMetaRoute(old.client)(['a', 'b']), null);
  assert.deepEqual(old.calls, ['gate']);
  // Ready: one read of the IDs asked for (at most 25, distinct, well formed); rows for other tokens are dropped.
  const ready = fakeHistory({answer: ids => ({data: [...ids.map(id => ({...meta(id, 'S' + id), read_at_slot: 900})), meta('stranger', 'X'), {token_id: 't1', decimals: 40}]})});
  const ids = Array.from({length: 30}, (_, i) => 't' + i);
  const answer = await archiveMetaRoute(ready.client)([...ids, 't0', 'bad id']);
  assert.deepEqual(ready.calls, ['gate', ['meta', ...ids.slice(0, 25)]]);
  assert.deepEqual(answer.data.map(row => row.token_id), ids.slice(0, 25));
  assert.equal(answer.data[0].read_at_slot, 900, 'the archive read slot is kept, so no mark is given from it without a tip slot');
  assert.equal(await archiveMetaRoute(ready.client)([]), null);
  assert.equal(ready.calls.length, 2, 'nothing asked for no IDs');
  // A failure, a malformed answer, or no answer at all: the node answers instead.
  for (const bad of [null, {data: 'x'}, () => { throw new Error('down'); }])
    assert.equal(await archiveMetaRoute(fakeHistory({answer: bad}).client)(['a']), null);
  assert.equal(await archiveMetaRoute(fakeHistory({available: () => { throw new Error('down'); }}).client)(['a']), null);
  // An archive slower than the wait is not waited for.
  const slow = fakeHistory({delayMs: 200});
  assert.equal(await archiveMetaRoute(slow.client, {waitMs: 20})(['a']), null);
});

test('the archive seam waits on a gate the client does not know yet for a short while only, and not at all on a known one', async () => {
  // Known closed: no gate read, no names read.
  const closed = fakeHistory({available: () => assert.fail('not read')});
  closed.client.tokenRoutesKnown = () => false;
  assert.equal(await archiveMetaRoute(closed.client)(['a']), null);
  assert.deepEqual(closed.calls, []);
  // Known open: the names read is made without asking the gate.
  const open = fakeHistory({available: () => assert.fail('not read')});
  open.client.tokenRoutesKnown = () => true;
  assert.deepEqual((await archiveMetaRoute(open.client)(['a'])).data.map(row => row.token_id), ['a']);
  assert.deepEqual(open.calls, [['meta', 'a']]);
  // Not known, and the coverage read is slow: this call hands over to the node after the short wait and reads no names;
  // the read it started goes on, and the next call uses the archive.
  let answerGate;
  const pending = fakeHistory({available: () => new Promise(resolve => { answerGate = resolve; })});
  let known = null;
  pending.client.tokenRoutesKnown = () => known;
  const started = Date.now();
  assert.equal(await archiveMetaRoute(pending.client, {gateMs: 40})(['a']), null);
  assert.ok(Date.now() - started < 1000);
  assert.equal(metaCalls(pending.calls), 0);
  answerGate(true); known = true;
  assert.equal((await archiveMetaRoute(pending.client, {gateMs: 40})(['a'])).data.length, 1);
  // The short wait is 400 ms.
  assert.equal(TOKEN_GATE_WAIT_MS, 400);
  // A client whose tokenRoutesKnown throws counts as not knowing.
  assert.equal(await tokenRoutesWithin({tokenRoutesKnown: () => { throw Error('x'); }, tokenRoutesAvailable: async () => true}), true);
  assert.equal(await tokenRoutesWithin(null), false);
});

test('while the archive is still counting its token tables, the meta route is left alone for a minute', async () => {
  let clock = 1000;
  const counting = fakeHistory({answer: {notReady: {through: 5, tip: 9}}});
  const route = archiveMetaRoute(counting.client, {now: () => clock});
  assert.equal(await route(['a']), null);
  assert.equal(metaCalls(counting.calls), 1);
  // Another seam over the same client (another page of the visit) knows it too.
  assert.equal(await archiveMetaRoute(counting.client, {now: () => clock})(['b']), null);
  clock += 59_000; assert.equal(await route(['c']), null);
  assert.equal(metaCalls(counting.calls), 1, 'no read while it is being counted');
  clock += 2000; await route(['d']);
  assert.equal(metaCalls(counting.calls), 2, 'asked again after the minute');
});

// The made-up Mainnet of scripts/scale-preview.mjs: its node answers and its archive behind the real history Function,
// with the real browser client and the real explorer API in front, wired as src/bootstrap.mjs wires them.
const AUTHORITY = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL';
const REAL_TOKENS = [
  {id: 'xeris_usdc', text: `{"created_slot":0,"current_supply":35101886,"decimals":6,"max_supply":1000000000000000,"mint_authority":"${AUTHORITY}","mint_policy":"Standard","name":"Xeris USD Coin","rwa_metadata":null,"symbol":"xUSDC","token_id":"xeris_usdc"}`},
  {id: 'xrs_native', text: `{"created_slot":0,"current_supply":2466055293455,"decimals":9,"max_supply":700000000000000000,"mint_authority":"${AUTHORITY}","mint_policy":"Standard","name":"Wrapped XRS","rwa_metadata":null,"symbol":"wXRS","token_id":"xrs_native"}`},
];
async function scaleStack(state) {
  const {CHAIN, archiveResponse, createScaleArchive, createScaleWorld} = await import('../scripts/scale-archive.mjs');
  const {createHistoryFunction} = await import('../netlify/functions/history.mjs');
  const {createHistoryClient} = await import('../src/history-client.mjs');
  const {createExplorerAPI} = await import('../src/explorer-api.mjs');
  const {NETWORKS} = await import('../src/network.mjs');
  const NOW = 1796100000000, TIP = {slot: 212901, hash: 'c'.repeat(64)};
  const world = createScaleWorld({tokens: 5000, pools: 300, realTokens: REAL_TOKENS});
  const archive = createScaleArchive(world, {state});
  const envelope = () => {
    const coverage = {chain_id: CHAIN, indexed_from: 1, tip: {...TIP}, counts: {blocks: TIP.slot, transactions: 158}, gaps: [], list_page_size: 100,
      block_shard_size: 1000, revision: 0, stale: false, verified_at_ms: NOW - 5000};
    return {generation: 'a'.repeat(64), coverage, data: coverage};
  };
  const headers = {'content-type': 'application/json', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': CHAIN};
  const archiveAsked = [], nodeAsked = [];
  const handle = createHistoryFunction({adapter: {readCurrent: async () => null, readGeneration: async () => null, readJSON: async () => null},
    clock: () => NOW, edgeCache: false, fetchImpl: async url => {
      const path = String(url).slice('https://explorer-api.xerisweb.com'.length); archiveAsked.push(path);
      if (path === '/history/coverage') return archiveResponse({status: 200, body: archive.coverage(envelope()), headers});
      const answer = state === 'old' ? null : archive.answer(path, envelope());
      return answer ? archiveResponse(answer) : new Response(JSON.stringify({error: 'Unknown history endpoint'}), {status: 404, headers});
    }});
  const history = createHistoryClient('mainnet', {cacheStorage: null, fetchImpl: path => handle(new Request('https://explorer.example' + path))});
  const node = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body),
    {status, headers: {'content-type': 'application/json', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': NETWORKS.mainnet.chainId}});
  const api = createExplorerAPI('mainnet', {cacheStorage: null, archiveMeta: archiveMetaRoute(history), fetchImpl: async url => {
    const path = String(url).slice('/networks/mainnet'.length);
    if (path === '/identity/checkpoint') return node({success: true, data: {slot: 27201, hash: NETWORKS.mainnet.checkpointHash}});
    nodeAsked.push(path);
    const target = new URL(path, 'https://node.invalid'), text = world.node(decodeURIComponent(target.pathname), target.searchParams);
    return text === null ? node({success: false, error: 'Not found'}, 404) : node(text);
  }});
  return {history, api, archiveAsked, nodeAsked};
}

test('a page of 25 token rows is named by one archive read when the archive is ready, and by the node exactly as before when it is not', async () => {
  for (const state of ['ready', 'counting', 'old']) {
    const stack = await scaleStack(state);
    // The page's tokens: 24 launch tokens of the made-up registry and the network's own xUSDC.
    const first = await stack.api.page('tokens', {limit: 25, after: 'lp_n0001000'});
    stack.nodeAsked.length = 0;
    const ids = [...first.rows.slice(0, 24).map(row => row.token_id), 'xeris_usdc'];
    assert.equal(new Set(ids).size, 25);
    const reader = createTokenMetaReader(stack.api, {archive: archiveMetaRoute(stack.history)});
    const named = await reader.read(ids);
    assert.deepEqual([...named.keys()].sort(), [...ids].sort(), state + ': every token is named');
    for (const id of ids) assert.equal(named.get(id).symbol, first.rows.find(row => row.token_id === id)?.symbol ?? 'xUSDC', state);
    const metaReads = stack.archiveAsked.filter(path => path.startsWith('/history/tokens/meta'));
    const exactReads = stack.nodeAsked.filter(path => path.startsWith('/v2/tokens'));
    if (state === 'ready') {
      assert.equal(metaReads.length, 1, 'one archive read names the whole page');
      assert.deepEqual(exactReads, [], 'and the node is not asked');
      // The archive's copy carries its read slot: no Xeris-list mark from it without the tip, even with the right authority.
      const usdc = named.get('xeris_usdc');
      assert.equal(Number.isSafeInteger(usdc.read_at_slot), true);
      const list = createVerifiedTokens();
      assert.equal(list.markOf({...usdc, mint_authority: AUTHORITY}, 'mainnet'), null);
      assert.equal(list.markOf({...usdc, mint_authority: AUTHORITY}, 'mainnet', {tipSlot: usdc.read_at_slot + 1}), 'network');
    } else {
      // Counting: asked once and told to wait; before the redeploy: never asked. Either way the node names each token, as before.
      assert.equal(metaReads.length, state === 'counting' ? 1 : 0, state);
      assert.ok(exactReads.length >= 25 && exactReads.length <= 50, `${state}: ${exactReads.length} exact reads`);
      assert.ok(exactReads.every(path => /^\/v2\/tokens\?limit=\d+&after=/.test(path)), state);
      // The next page of the visit does not ask the archive again.
      const more = (await stack.api.page('tokens', {limit: 5, after: 'lp_n0004000'})).rows.map(row => row.token_id);
      await reader.read(more);
      assert.equal(stack.archiveAsked.filter(path => path.startsWith('/history/tokens/meta')).length, metaReads.length, state);
    }
    assert.ok(stack.archiveAsked.filter(path => path === '/history/coverage').length <= 1, state + ': coverage is read once');
  }
});

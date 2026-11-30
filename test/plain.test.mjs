// Synthetic public data only. Covers the plain-language sentence for every kind of
// activity row (src/plain.mjs) and the name tags read from the node's own lists
// (src/labels.mjs). No network and no timers: clocks and API responses are injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {describeActivity, outcomeSentence, shortAddress, partText} from '../src/plain.mjs';
import {createLabels, SYSTEM_ADDRESS} from '../src/labels.mjs';
import {activityFromArchive, activityFromLive, direction} from '../src/activity.mjs';
import {transactionStatus} from '../src/view-loaders.mjs';

const A = 'A1b2' + 'c'.repeat(36) + '9xYz', C = 'C3d4' + 'e'.repeat(36) + '7wVu', T = 'T5f6' + 'g'.repeat(36) + '8hJk';
const sA = 'A1b2cc…cc9xYz', sC = 'C3d4ee…ee7wVu', TOKEN = 'usd_a1b2c3';
const base = {signature: 'S'.repeat(88), slot: 10, source: 'archive', signer: A, timestamp: null, type: 'Recorded transaction', kind: null,
  from: A, to: '', toKind: null, token: null, amount: '—', native: false, amountRaw: null, status: 'confirmed', direction: null};
const xrs = (whole, text = `${whole.toLocaleString('en-US')} XRS`) => ({amount: text, native: true, amountRaw: String(BigInt(whole) * 1_000_000_000n)});
const units = n => ({amount: `${n} raw units`, native: false, amountRaw: null, token: TOKEN});
const toC = {to: C, toKind: 'address'}, pool = {to: 'pool-1', toKind: 'contract'};
/** A row as the feed would hand it to a view: direction is relative to the wallet being viewed. */
const row = (kind, extra = {}, wallet = null) => { const value = {...base, kind, ...extra}; return {...value, direction: direction(value, wallet)}; };
const say = (kind, extra, wallet = null) => describeActivity(row(kind, extra, wallet), {wallet});

const PART_KEYS = {text: 'type,value', note: 'type,value', address: 'type,value', contract: 'type,value', token: 'type,value', amount: 'type,value,raw,native'};
// An XRS amount says its exact raw value; a token amount carries its exact units and its token instead,
// and, once written as whole tokens, what it was written from.
const keysOf = part => part.type !== 'amount' || part.native ? PART_KEYS[part.type] : 'tokens' in part ? 'type,value,raw,native,units,token,tokens' : 'type,value,raw,native,units,token';
/** Everything that must hold for any result, whatever went in. */
function wellFormed(result, context = '') {
  assert.equal(typeof result.verb, 'string', context); assert.ok(result.verb.length > 0, context);
  assert.ok(Array.isArray(result.parts) && result.parts.length > 0, context);
  // The parts are the sentence: joined (addresses shortened) they are exactly the headline.
  assert.equal(result.parts.map(part => part.type === 'address' ? shortAddress(part.value) : part.value).join(''), result.headline, context);
  assert.equal(result.parts.map(partText).join(''), result.headline, context);
  result.parts.forEach((part, index) => {
    assert.equal(Object.keys(part).join(','), keysOf(part), context);
    assert.equal(typeof part.value, 'string', context); assert.ok(part.value.length > 0, context);
    if (part.type === 'text') assert.notEqual(result.parts[index - 1]?.type, 'text', context);
    if (part.type === 'amount') { assert.equal(typeof part.native, 'boolean', context); assert.ok(part.raw === null || /^\d{1,20}$/.test(part.raw), context); }
  });
  assert.doesNotMatch(result.headline, /undefined|null|NaN|\[object|—| {2}|^\s|\s$/, context);
  // The sentence says what was asked for, never how it ended.
  assert.doesNotMatch(result.headline, /success|confirm|complete|fail|pending/i, context);
  assert.ok(result.headline.length <= 420, context);
  return result;
}
const amountPart = result => result.parts.find(part => part.type === 'amount') || null;

test('addresses are shortened to their ends, short values are left alone and nothing usable is a dash', () => {
  assert.equal(shortAddress(A), sA); assert.equal(shortAddress(C), sC);
  assert.equal(shortAddress(A, 6, 4), 'A1b2cc…9xYz'); assert.equal(shortAddress(A, 2, 2), 'A1…Yz');
  for (const short of ['pool-1', 'abc', 'ABCDEFGHI', 'x']) assert.equal(shortAddress(short), short);
  assert.equal(shortAddress('ABCDEFGHIJKLMN'), 'ABCDEF…IJKLMN'); assert.equal(shortAddress(`  ${A}\n`), sA); assert.equal(shortAddress(12345678901234), '123456…901234');
  // Six and six, the one way the whole site shortens an identifier.
  assert.equal(shortAddress('ABCDEFGHIJKLM'), 'ABCDEFGHIJKLM');
  for (const empty of ['', '   ', null, undefined, NaN, Infinity, {}, [], [A], true, Symbol('x'), () => A, 10n]) assert.equal(shortAddress(empty), '—');
  // Odd lengths asked for fall back to 6 + 6 instead of producing an empty or overlapping label.
  for (const bad of [0, -1, 1.5, NaN, '4', null, 1e9]) { assert.equal(shortAddress(A, bad, bad), sA); assert.equal(shortAddress(A, bad), sA); }
  // A value with emoji is cut between characters, never through one, and never repeated.
  assert.equal(shortAddress('😀'.repeat(5)), '😀'.repeat(5)); assert.equal(shortAddress('😀'.repeat(20)), '😀'.repeat(6) + '…' + '😀'.repeat(6));
  assert.equal(shortAddress('é'.repeat(4000) + 'z'), 'éééééé…éééééz'); assert.equal(shortAddress('x'.repeat(4_000_000)).length, 13);
});

test('the wording a reader sees for the common cases', () => {
  assert.equal(say('native_transfer', {...toC, ...xrs(200)}).headline, 'A1b2cc…cc9xYz sent 200 XRS to C3d4ee…ee7wVu');
  assert.equal(say('native_transfer', {from: C, signer: C, to: A, toKind: 'address', ...xrs(5)}, A).headline, 'This wallet received 5 XRS from C3d4ee…ee7wVu');
  assert.equal(say('native_transfer', {...toC, ...xrs(200)}, A).headline, 'This wallet sent 200 XRS to C3d4ee…ee7wVu');
  assert.equal(say('native_transfer', {to: A, toKind: 'address', ...xrs(3)}, A).headline, 'This wallet moved 3 XRS to itself');
  assert.equal(say('stake', xrs(1000)).headline, 'A1b2cc…cc9xYz staked 1,000 XRS');
  assert.equal(say('unstake', xrs(1000)).headline, 'A1b2cc…cc9xYz unstaked 1,000 XRS');
  assert.equal(say('contract_call', pool).headline, 'A1b2cc…cc9xYz used the contract pool-1');
  assert.equal(say('contract_deploy').headline, 'A1b2cc…cc9xYz created a contract');
  assert.equal(say('token_transfer', {...toC, ...units(500)}).headline, `A1b2cc…cc9xYz transferred 500 raw units of token ${TOKEN} to C3d4ee…ee7wVu`);
  assert.equal(say('wrap_xrs', xrs(10)).headline, 'A1b2cc…cc9xYz wrapped 10 XRS');
  assert.equal(say('governance_vote', toC).headline, 'A1b2cc…cc9xYz made a transaction');
  assert.equal(say(null).headline, 'A1b2cc…cc9xYz made a transaction');
});

// Every kind the feed produces, seen with no wallet, by its sender, by its recipient, as a
// transfer to oneself, and by a wallet that is neither side.
const post = 'a post-quantum transfer', hidden = 'a private transfer', token500 = `500 raw units of token ${TOKEN}`;
const actor = what => ({none: `${sA} ${what}`, out: `This wallet ${what}`, in: `${sA} ${what}`, self: `This wallet ${what}`});
const KINDS = {
  native_transfer: {extra: {...toC, ...xrs(200)}, none: `${sA} sent 200 XRS to ${sC}`, out: `This wallet sent 200 XRS to ${sC}`, in: `This wallet received 200 XRS from ${sA}`, self: 'This wallet moved 200 XRS to itself', verbs: ['sent', 'sent', 'received', 'moved']},
  legacy_transfer: {extra: {...toC, ...xrs(200)}, none: `${sA} sent 200 XRS to ${sC}`, out: `This wallet sent 200 XRS to ${sC}`, in: `This wallet received 200 XRS from ${sA}`, self: 'This wallet moved 200 XRS to itself', verbs: ['sent', 'sent', 'received', 'moved']},
  token_transfer: {extra: {...toC, ...units(500)}, none: `${sA} transferred ${token500} to ${sC}`, out: `This wallet transferred ${token500} to ${sC}`, in: `This wallet received ${token500} from ${sA}`, self: `This wallet moved ${token500} to itself`, verbs: ['transferred', 'transferred', 'received', 'moved']},
  token_mint: {extra: {...toC, ...units(500)}, none: `${sA} created ${token500} for ${sC}`, out: `This wallet created ${token500} for ${sC}`, in: `This wallet received ${token500} created by ${sA}`, self: `This wallet created ${token500}`, verbs: ['created', 'created', 'received', 'created']},
  token_burn: {extra: units(500), ...actor(`destroyed ${token500}`), verbs: ['destroyed']},
  wrap_xrs: {extra: xrs(10), ...actor('wrapped 10 XRS'), verbs: ['wrapped']},
  unwrap_xrs: {extra: xrs(10), ...actor('unwrapped 10 XRS'), verbs: ['unwrapped']},
  contract_call: {extra: pool, ...actor('used the contract pool-1'), verbs: ['used']},
  contract_deploy: {extra: pool, ...actor('created the contract pool-1'), verbs: ['created']},
  stake: {extra: xrs(1000), ...actor('staked 1,000 XRS'), verbs: ['staked']},
  unstake: {extra: xrs(1000), ...actor('unstaked 1,000 XRS'), verbs: ['unstaked']},
  attestation: {extra: {}, ...actor('submitted an attestation'), verbs: ['submitted']},
  pq_transfer: {extra: toC, none: `${sA} made ${post} to ${sC}`, out: `This wallet made ${post} to ${sC}`, in: `This wallet received ${post} from ${sA}`, self: `This wallet made ${post} to itself`, verbs: ['made', 'made', 'received', 'made']},
  zk_private_transfer: {extra: toC, none: `${sA} made ${hidden} to ${sC}`, out: `This wallet made ${hidden} to ${sC}`, in: `This wallet received ${hidden} from ${sA}`, self: `This wallet made ${hidden} to itself`, verbs: ['made', 'made', 'received', 'made']},
  null: {extra: toC, none: `${sA} made a transaction`, out: 'This wallet made a transaction', in: `${sA} made a transaction involving this wallet`, self: 'This wallet made a transaction', verbs: ['made']},
};

test('every kind reads correctly from every side: no wallet, sender, recipient, self and bystander', () => {
  for (const [name, expected] of Object.entries(KINDS)) {
    const kind = name === 'null' ? null : name, verb = index => expected.verbs[index] ?? expected.verbs[0];
    const cases = [
      ['none', say(kind, expected.extra), expected.none, verb(0)],
      ['out', say(kind, expected.extra, A), expected.out, verb(1)],
      ['in', say(kind, {...expected.extra, ...(expected.extra.toKind === 'contract' ? {} : toC)}, C), expected.in, verb(2)],
      ['self', say(kind, {...expected.extra, ...(expected.extra.toKind === 'contract' ? {} : {to: A, toKind: 'address'})}, A), expected.self, verb(3)],
      ['bystander', say(kind, expected.extra, T), expected.none, verb(0)],
    ];
    for (const [side, result, headline, word] of cases) {
      wellFormed(result, `${name}/${side}`);
      assert.equal(result.headline, headline, `${name}/${side}`); assert.equal(result.verb, word, `${name}/${side}`);
    }
  }
  // Someone else's transfer to themselves, and a post-quantum transfer that states its amount.
  assert.equal(say('native_transfer', {to: A, toKind: 'address', ...xrs(3)}).headline, `${sA} moved 3 XRS to itself`);
  assert.equal(say('pq_transfer', {...toC, ...xrs(27)}).headline, `${sA} sent 27 XRS to ${sC} in a post-quantum transfer`);
  assert.equal(say('pq_transfer', {...toC, ...xrs(27)}, C).headline, `This wallet received 27 XRS from ${sA} in a post-quantum transfer`);
  // A wallet that only signed is not described as the sender of someone else's transfer.
  assert.equal(say('native_transfer', {signer: T, ...toC, ...xrs(200)}, T).headline, `${sA} sent 200 XRS to ${sC}`);
});

test('parts let a view link addresses, contracts and tokens and price the amount', () => {
  const sent = say('native_transfer', {...toC, ...xrs(200)});
  assert.deepEqual(sent, {verb: 'sent', headline: `${sA} sent 200 XRS to ${sC}`, parts: [
    {type: 'address', value: A}, {type: 'text', value: ' sent '}, {type: 'amount', value: '200 XRS', raw: '200000000000', native: true},
    {type: 'text', value: ' to '}, {type: 'address', value: C}]});
  assert.deepEqual(say('token_transfer', {...toC, ...units(1500)}, C).parts, [
    {type: 'text', value: 'This wallet received '}, {type: 'amount', value: '1,500 raw units', raw: null, native: false, units: '1500', token: TOKEN},
    {type: 'text', value: ' of token '}, {type: 'token', value: TOKEN}, {type: 'text', value: ' from '}, {type: 'address', value: A}]);
  assert.deepEqual(say('contract_call', pool, A).parts, [{type: 'text', value: 'This wallet used the contract '}, {type: 'contract', value: 'pool-1'}]);
  // The wallet being viewed is plain text, never a link to the page the reader is already on.
  assert.ok(say('native_transfer', {to: A, toKind: 'address', ...xrs(3)}, A).parts.every(part => part.type !== 'address'));
  assert.equal(partText({type: 'address', value: A}), sA); assert.equal(partText({type: 'token', value: TOKEN}), TOKEN);
  for (const odd of [null, undefined, 5, {}, {type: 'text'}, {type: 'text', value: 7}]) assert.equal(partText(odd), '');
  assert.equal(partText({type: 'address'}), '—');
});

test('an amount the row does not state is never written, and is never relabelled or rounded', () => {
  const stated = /\d[\d,.]* ?(XRS|units?)\b/;
  for (const [name, expected] of Object.entries(KINDS)) {
    for (const wallet of [null, A, C]) {
      const result = wellFormed(say(name === 'null' ? null : name, {...expected.extra, amount: '—', native: false, amountRaw: null}, wallet), name);
      assert.equal(amountPart(result), null, name); assert.doesNotMatch(result.headline, stated, name);
      assert.ok(result.parts.every(part => part.type !== 'text' || !/\d/.test(part.value)), name);
    }
  }
  assert.equal(say('native_transfer', toC).headline, `${sA} sent XRS to ${sC}`); assert.equal(say('native_transfer', toC, C).headline, `This wallet received XRS from ${sA}`);
  assert.equal(say('stake').headline, `${sA} staked XRS`); assert.equal(say('unwrap_xrs', {}, A).headline, 'This wallet unwrapped XRS');
  assert.equal(say('token_transfer', {...toC, token: TOKEN}).headline, `${sA} transferred units of token ${TOKEN} to ${sC}`);
  assert.equal(say('token_transfer', {...toC, ...units(500), token: null}).headline, `${sA} transferred 500 raw units of a token to ${sC}`);
  assert.equal(say('token_transfer', toC).headline, `${sA} transferred tokens to ${sC}`); assert.equal(say('token_transfer', toC, C).headline, `This wallet received tokens from ${sA}`);
  assert.equal(say('token_mint', toC).headline, `${sA} created tokens for ${sC}`); assert.equal(say('token_burn').headline, `${sA} destroyed tokens`);
  // Values that are not an amount this explorer formats are left out rather than repeated or repaired.
  const odd = ['', '200', 'XRS', '200 xrs', '1e9 XRS', 'NaN XRS', '-5 XRS', '0200 XRS', '1,00 XRS', '5.0000000001 XRS', '200 XRS ', ' 200 XRS', '200 XRS\n', '<b>200 XRS</b>',
    'abc raw units', '-5 raw units', '1.5 raw units', '05 raw units', '500 raw units of gold', '9'.repeat(30) + ' raw units', '9'.repeat(60) + ' XRS', 200, 200n, null, undefined, {}, ['200 XRS'], true];
  for (const amount of odd) for (const native of [true, false]) for (const kind of ['native_transfer', 'token_transfer', 'stake', 'token_mint', 'pq_transfer', 'wrap_xrs']) {
    const result = wellFormed(say(kind, {...toC, token: TOKEN, amount, native, amountRaw: '200000000000'}), `${kind}/${String(amount)}`);
    assert.equal(amountPart(result), null, `${kind}/${String(amount)}`); assert.doesNotMatch(result.headline, stated, `${kind}/${String(amount)}`);
  }
  // XRS is stated only when the row says the amount is XRS; token units only when it says it is not.
  assert.equal(amountPart(say('native_transfer', {...toC, ...xrs(200), native: false})), null);
  assert.equal(amountPart(say('native_transfer', {...toC, ...units(500)})), null); assert.equal(amountPart(say('stake', units(500))), null);
  assert.equal(amountPart(say('token_transfer', {...toC, ...xrs(200), token: TOKEN})), null); assert.equal(amountPart(say('token_transfer', {...toC, ...units(500), native: true})), null);
  // A private transfer hides its amount and an attestation or contract use has none: a stray figure is ignored.
  for (const kind of ['zk_private_transfer', 'attestation', 'contract_call', 'contract_deploy', null, 'unparsed_instruction'])
    for (const amount of [xrs(200), units(500)]) assert.equal(amountPart(wellFormed(say(kind, {...toC, ...amount}))), null);
});

test('a stated amount is repeated exactly, and its raw value is passed on only when it is that same amount', () => {
  assert.deepEqual(amountPart(say('native_transfer', {...toC, amount: '19,581.2 XRS', native: true, amountRaw: '19581200000000'})), {type: 'amount', value: '19,581.2 XRS', raw: '19581200000000', native: true});
  assert.deepEqual(amountPart(say('stake', {amount: '0.000000001 XRS', native: true, amountRaw: '1'})), {type: 'amount', value: '0.000000001 XRS', raw: '1', native: true});
  assert.deepEqual(amountPart(say('unstake', {amount: '18,446,744,073.709551615 XRS', native: true, amountRaw: '18446744073709551615'})).raw, '18446744073709551615');
  assert.equal(say('native_transfer', {...toC, amount: '0 XRS', native: true, amountRaw: '0'}).headline, `${sA} sent 0 XRS to ${sC}`);
  // The text is still what the row shows, but a raw value that disagrees with it can never be priced.
  for (const amountRaw of ['5', '200000000001', '0200000000000', '200000000000 ', '2e11', 200000000000, null, undefined, {}, '9'.repeat(30)]) {
    const part = amountPart(say('native_transfer', {...toC, amount: '200 XRS', native: true, amountRaw}));
    assert.deepEqual(part, {type: 'amount', value: '200 XRS', raw: null, native: true}, String(amountRaw));
  }
  // Token amounts are whole raw units: grouped for reading, singular when one, never scaled or given a raw XRS value.
  const tokenAmount = n => amountPart(say('token_transfer', {...toC, ...units(n), amountRaw: '777'}));
  assert.deepEqual(tokenAmount('1'), {type: 'amount', value: '1 raw unit', raw: null, native: false, units: '1', token: TOKEN});
  assert.equal(tokenAmount('0').value, '0 raw units'); assert.equal(tokenAmount('999').value, '999 raw units'); assert.equal(tokenAmount('1000').value, '1,000 raw units');
  assert.equal(tokenAmount('1500000').value, '1,500,000 raw units'); assert.equal(tokenAmount('18446744073709551615').value, '18,446,744,073,709,551,615 raw units');
});

test('rows straight from the feed read correctly, for the archive and for the live node', () => {
  const tx = (decoded, extra = {}) => ({signature: 'S'.repeat(88), slot: 12, signer: A, status: 'confirmed', instructions: [{index: 0, decoded}], ...extra});
  const archive = (decoded, wallet = null, extra) => wellFormed(describeActivity(activityFromArchive(tx(decoded, extra), wallet), {wallet}));
  const sent = archive({type: 'native_transfer', from: A, to: C, amount_raw: '19581200000000'}, A);
  assert.equal(sent.headline, `This wallet sent 19,581.2 XRS to ${sC}`); assert.equal(amountPart(sent).raw, '19581200000000');
  assert.equal(archive({type: 'native_transfer', from: A, to: C, amount_raw: '5000000000'}, C).headline, `This wallet received 5 XRS from ${sA}`);
  assert.equal(archive({type: 'token_transfer', token_id: TOKEN, from: A, to: C, amount_raw: '500'}).headline, `${sA} transferred 500 raw units of token ${TOKEN} to ${sC}`);
  assert.equal(archive({type: 'token_mint', token_id: TOKEN, to: C, amount_raw: '1'}).headline, `${sA} created 1 raw unit of token ${TOKEN} for ${sC}`);
  assert.equal(archive({type: 'token_burn', token_id: TOKEN, from: A, amount_raw: '40'}, A).headline, `This wallet destroyed 40 raw units of token ${TOKEN}`);
  assert.equal(archive({type: 'wrap_xrs', amount_raw: '10000000000'}).headline, `${sA} wrapped 10 XRS`);
  assert.equal(archive({type: 'unwrap_xrs', amount_raw: '2500000000'}, A).headline, 'This wallet unwrapped 2.5 XRS');
  assert.equal(archive({type: 'contract_call', contract_id: 'pool-1', method: 'swap'}, A).headline, 'This wallet used the contract pool-1');
  assert.equal(archive({type: 'contract_deploy', contract_id: 'xrs-xusdc-mainnet-v1', contract_type: 'Swap', params_json: '{}'}).headline, `${sA} created the contract xrs-xusdc-mainnet-v1`);
  assert.equal(archive({type: 'unparsed_instruction'}).headline, `${sA} made a transaction`);
  // An amount the archive could not format, or a recipient that is not an address, is left out.
  assert.equal(archive({type: 'native_transfer', from: A, to: C, amount_raw: '99999999999999999999999'}).headline, `${sA} sent XRS to ${sC}`);
  assert.equal(archive({type: 'token_transfer', token_id: TOKEN, from: A, to: 'not an address', amount_raw: 'lots'}).headline, `${sA} transferred units of token ${TOKEN}`);
  // The row shows one action of a larger transaction, and the sentence says so.
  const multi = tx({type: 'native_transfer', from: C, to: T, amount_raw: '1000000000'}, {signer: C});
  multi.instructions.push({index: 1, decoded: {type: 'native_transfer', from: C, to: A, amount_raw: '7000000000'}}, {index: 2, decoded: {type: 'contract_call', contract_id: 'pool-1', method: 'swap'}});
  const shared = wellFormed(describeActivity(activityFromArchive(multi, A), {wallet: A}));
  assert.equal(shared.headline, `This wallet received 7 XRS from ${sC}, one of 3 actions in this transaction`); assert.equal(shared.parts.at(-1).type, 'note'); assert.equal(shared.parts.at(-1).value, ', one of 3 actions in this transaction');
  assert.equal(say('stake', {...xrs(5), type: 'Stake +1'}).headline, `${sA} staked 5 XRS, one of 2 actions in this transaction`);
  for (const type of ['Stake +0', 'Stake +1000', 'Stake + 1', '+1 Stake', 'Stake +1x', 7, null, 'x'.repeat(200) + ' +1']) assert.equal(say('stake', {...xrs(5), type}).headline, `${sA} staked 5 XRS`);
  assert.equal(say(null, {type: 'Recorded transaction +2'}).headline, `${sA} made a transaction`);

  const live = (extra, wallet = null) => wellFormed(describeActivity(activityFromLive({signature: 'L'.repeat(88), block_slot: 5, from: A, to: C, amount: 2_000_000_000, status: 'confirmed', tx_type: 'native_transfer', ...extra}, wallet), {wallet}));
  assert.equal(live({}, A).headline, `This wallet sent 2 XRS to ${sC}`); assert.equal(live({}, C).headline, `This wallet received 2 XRS from ${sA}`);
  assert.equal(live({tx_type: 'sent:stake', to: ''}, A).headline, 'This wallet staked 2 XRS');
  assert.equal(live({tx_type: 'contract_call'}).headline, `${sA} used a contract`); assert.equal(live({tx_type: 'token_transfer'}).headline, `${sA} transferred tokens to ${sC}`);
  assert.equal(live({tx_type: 'zk_private_transfer'}, C).headline, `This wallet received a private transfer from ${sA}`);
  assert.equal(live({tx_type: 'pq_transfer'}).headline, `${sA} made a post-quantum transfer to ${sC}`);
  assert.equal(live({tx_type: 'attestation', to: ''}).headline, `${sA} submitted an attestation`);
  // The node says "received" or "sent" for this wallet without naming both sides.
  assert.equal(live({from: '', to: '', tx_type: 'received:native_transfer'}, T).headline, 'This wallet received 2 XRS');
  assert.equal(live({to: '', tx_type: 'received:native_transfer'}, T).headline, `This wallet received 2 XRS from ${sA}`);
  assert.equal(live({from: '', tx_type: 'sent:native_transfer'}, T).headline, `This wallet sent 2 XRS to ${sC}`);
  assert.equal(live({from: '', to: '', tx_type: 'sent:native_transfer', amount: 1.5}, T).headline, 'This wallet sent XRS');
  // With no kind reported the sentence stays neutral, whichever side the wallet was on.
  assert.equal(live({tx_type: 'sent'}, A).headline, 'This wallet made a transaction'); assert.equal(live({tx_type: undefined}).headline, `${sA} made a transaction`);
  assert.equal(live({tx_type: 'received'}, C).headline, `${sA} made a transaction involving this wallet`);
  assert.equal(live({from: '', to: '', tx_type: 'received'}, T).headline, 'This wallet was part of a transaction');
  assert.equal(live({from: '', to: '', tx_type: 'sent'}, T).headline, 'This wallet made a transaction');
  assert.equal(live({from: '', to: '', tx_type: ''}).headline, 'A transaction was made');
});

test('missing, odd or hostile fields fall back to a safe sentence and never throw', () => {
  const generic = {verb: 'made', headline: 'A transaction was made', parts: [{type: 'text', value: 'A transaction was made'}]};
  for (const nothing of [null, undefined, 0, 'row', [], true, Symbol('row'), {}, {kind: 'native_transfer'}, {kind: 'stake', amount: '5 XRS', native: true}])
    for (const options of [undefined, null, {}, {wallet: null}, {wallet: 5}, 'wallet', {wallet: A}]) assert.deepEqual(describeActivity(nothing, options), generic);
  assert.deepEqual(describeActivity(), generic);
  const hostile = new Proxy({}, {get() { throw new Error('getter'); }});
  assert.deepEqual(describeActivity(hostile, {wallet: A}), generic); assert.deepEqual(describeActivity({kind: 'stake', get from() { throw new Error('getter'); }}), generic);
  assert.deepEqual(describeActivity(base, {get wallet() { throw new Error('getter'); }}), generic);
  // Kinds that are names on every object are not kinds.
  for (const kind of ['constructor', '__proto__', 'toString', 'hasOwnProperty', '', 'NATIVE_TRANSFER', ' stake', 7, {}, ['stake'], true])
    assert.equal(say(kind, {...toC, ...xrs(5)}).headline, `${sA} made a transaction`);
  // Only one side known: the sentence says what is known and stops.
  assert.equal(say('native_transfer', xrs(200)).headline, `${sA} sent 200 XRS`);
  assert.equal(say('native_transfer', {from: '', signer: '', ...toC, ...xrs(200)}).headline, `${sC} received 200 XRS`);
  assert.equal(say('native_transfer', {from: '', signer: '', ...xrs(200)}).headline, 'A transaction was made');
  assert.equal(say('token_mint', {from: '', signer: '', ...toC, ...units(9)}).headline, `${sC} received 9 raw units of token ${TOKEN}`);
  assert.equal(say('token_mint', {from: '', signer: '', ...toC, ...units(9)}, C).headline, `This wallet received 9 raw units of token ${TOKEN}`);
  assert.equal(say('stake', {from: '', signer: '', ...xrs(5)}).headline, 'A transaction was made');
  assert.equal(say('stake', {from: '', ...xrs(5)}).headline, `${sA} staked 5 XRS`);
  // An unknown kind names whoever signed it, and says when the wallet being viewed was the other party.
  assert.equal(say('governance_vote', {signer: T, ...toC}, A).headline, 'T5f6gg…gg8hJk made a transaction involving this wallet');
  assert.equal(say('governance_vote', {signer: T, ...toC}, C).headline, 'T5f6gg…gg8hJk made a transaction involving this wallet');
  assert.equal(say('governance_vote', {signer: T, ...toC}, T).headline, 'This wallet made a transaction');
  assert.equal(say('governance_vote', {signer: T, ...toC}).headline, 'T5f6gg…gg8hJk made a transaction');
  // Anything that is not a plain identifier is not named, linked or repeated.
  for (const bad of ['', ' ', 'two words', 'x'.repeat(129), '<img src=x>', 'a/b', 'a?b=c', 'javascript:alert(1)', 'é'.repeat(40), 7, null, undefined, {}, [A]]) {
    assert.equal(wellFormed(say('native_transfer', {to: bad, toKind: 'address', ...xrs(200)})).headline, `${sA} sent 200 XRS`);
    assert.equal(wellFormed(say('native_transfer', {from: bad, signer: bad, ...toC, ...xrs(200)})).headline, `${sC} received 200 XRS`);
    assert.equal(wellFormed(say('contract_call', {to: bad, toKind: 'contract'})).headline, `${sA} used a contract`);
    assert.equal(wellFormed(say('contract_deploy', {to: bad, toKind: 'contract'})).headline, `${sA} created a contract`);
    assert.equal(wellFormed(say('token_transfer', {...toC, ...units(500), token: bad})).headline, `${sA} transferred 500 raw units of a token to ${sC}`);
    assert.equal(wellFormed(describeActivity(row('native_transfer', {...toC, ...xrs(200)}), {wallet: bad})).headline, `${sA} sent 200 XRS to ${sC}`);
  }
  // A contract is not a wallet: it is never used as the recipient of a transfer or read as "this wallet".
  assert.equal(say('native_transfer', {to: C, toKind: 'contract', ...xrs(200)}, C).headline, `${sA} sent 200 XRS`);
  assert.equal(say('contract_call', toC).headline, `${sA} used a contract`);
  // A direction with no wallet to be relative to, or one the addresses contradict, changes nothing.
  for (const hint of ['in', 'out', 'self', 'sideways', 7, null]) {
    assert.equal(describeActivity({...row('native_transfer', {...toC, ...xrs(200)}), direction: hint}).headline, `${sA} sent 200 XRS to ${sC}`);
    assert.equal(describeActivity({...row('native_transfer', {...toC, ...xrs(200)}), direction: hint}, {wallet: T}).headline, `${sA} sent 200 XRS to ${sC}`);
  }
});

test('whatever the row holds, the parts are the headline and the sentence stays well formed', () => {
  const kinds = [...Object.keys(KINDS).filter(name => name !== 'null'), null, 'unparsed_instruction', 'constructor'];
  const amounts = [{amount: '—', native: false, amountRaw: null}, xrs(200), {amount: '500 raw units', native: false, amountRaw: null}, {amount: '1 raw units', native: false}, {amount: 'abc raw units', native: true, amountRaw: 'abc'}];
  const ends = [{to: C, toKind: 'address'}, {to: A, toKind: 'address'}, {to: '', toKind: null}, {to: 'pool-1', toKind: 'contract'}, {to: 'x'.repeat(128), toKind: 'contract'}, {to: 'no good', toKind: 'address'}];
  let checked = 0;
  for (const kind of kinds) for (const amount of amounts) for (const end of ends) for (const from of [A, '']) for (const signer of [A, T, ''])
    for (const token of [null, TOKEN, 'bad token']) for (const wallet of [null, A, C, T]) for (const hint of [null, 'in', 'out', 'self']) {
      const input = {...base, kind, ...amount, ...end, from, signer, token, direction: hint, type: checked % 3 ? 'Native transfer' : 'Native transfer +2'};
      try {
        const result = wellFormed(describeActivity(input, {wallet})), part = amountPart(result);
        // An amount appears only as the row's own figure, and only one of them.
        if (part) {
          assert.equal(result.parts.filter(item => item.type === 'amount').length, 1);
          assert.equal(part.native ? part.value : part.value.replace(/,/g, '').replace(/ raw units?$/, ' raw units'), input.amount);
          assert.equal(part.native, input.native === true);
        }
        for (const item of result.parts) {
          if (item.type === 'address') assert.ok([A, C, T].includes(item.value) && item.value !== wallet);
          if (item.type === 'token') assert.equal(item.value, TOKEN);
          if (item.type === 'contract') assert.ok(input.toKind === 'contract' && item.value === input.to);
        }
        assert.equal(/this wallet/i.test(result.headline) && !wallet, false);
      } catch (error) { error.message += ` for wallet ${wallet} and row ${JSON.stringify(input)}`; throw error; }
      checked++;
    }
  assert.ok(checked > 100_000);
});

test('each outcome has a short plain explanation that never repeats the status word, and anything unrecognised stays neutral', () => {
  const neutral = 'Its outcome is not available yet.';
  const known = ['confirmed', 'included', 'success', 'failed', 'partial', 'pending', 'queued'];
  const sentences = known.map(outcomeSentence);
  // Confirmed (archive) and Success (live node) are one outcome from two sources, so they share a sentence.
  assert.equal(outcomeSentence('confirmed'), 'This transaction went through.'); assert.equal(outcomeSentence('success'), outcomeSentence('confirmed'));
  assert.equal(new Set([...sentences, neutral]).size, 7);
  for (const [index, status] of known.entries()) {
    assert.match(sentences[index], /^[A-Z][^.]*\.(?: [A-Z][^.]*\.)?$/, status); assert.ok(sentences[index].length <= 80, status);
    // Every status that has its own label has its own sentence, so the two never disagree.
    const label = transactionStatus(status).label;
    assert.notEqual(label, 'Recorded', status);
    // The status word is shown beside the sentence (top right of the box), so the sentence does not say it again.
    assert.doesNotMatch(sentences[index], new RegExp(`\\b${label}\\b`, 'i'), status);
  }
  assert.doesNotMatch(neutral, /Recorded/i);
  assert.equal(outcomeSentence('failed'), 'This transaction did not go through.'); assert.match(outcomeSentence('partial'), /^Some of its actions went through and others failed\.$/);
  // Outcomes that are not final, or not reported, never read as a success.
  for (const status of ['included', 'pending', 'queued', 'unrecognized']) assert.doesNotMatch(outcomeSentence(status), /^(Confirmed|Successful)|This transaction went through|succeeded/, status);
  assert.match(outcomeSentence('included'), /not reported/); assert.match(outcomeSentence('pending'), /not confirmed this transaction yet/); assert.match(outcomeSentence('queued'), /waiting/);
  for (const other of ['unrecognized', '', 'Confirmed', 'CONFIRMED', ' confirmed', 'constructor', '__proto__', 'toString', undefined, null, 0, 1, true, {}, ['confirmed'], Symbol('failed')])
    assert.equal(outcomeSentence(other), neutral);
  assert.equal(outcomeSentence(), neutral);
});

// ---- Name tags ----

const V1 = 'V1aa' + 'h'.repeat(40), V2 = 'V2bb' + 'j'.repeat(40), WALLET = 'W9zz' + 'k'.repeat(40);
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return {promise, resolve, reject}; };
/** A node whose three lists can be replaced, delayed or made to fail between loads. */
function node(lists = {}) {
  const calls = {validators: 0, pools: 0, tokens: 0}, data = {validators: [], pools: [], tokens: [], ...lists};
  const reader = name => async () => { calls[name]++; const value = typeof data[name] === 'function' ? data[name]() : data[name]; if (value instanceof Error) throw value; return value; };
  return {calls, data, api: {validators: reader('validators'), pools: reader('pools'), tokens: reader('tokens')}};
}
const LISTS = {
  validators: [{address: V1, stake: '5000000000', blocks_proposed: 12}, {address: V2, stake: 7, blocks_proposed: 0}],
  pools: [{pool_id: 'xrs-xusdc-mainnet-v1', token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: '1', reserve_b: '2', fee_bps: 30}, {contract_id: 'pool-2'}, {id: 'pool-3'}],
  tokens: [{token_id: 'xrs_native', symbol: 'wXRS', name: 'Wrapped XRS', decimals: 9}, {token_id: 'gold_a1b2c3', name: 'Gold Token', decimals: 0}, {id: 'old_style', symbol: 'OLD'}],
};

test('name tags come only from the node\'s own lists and the fixed system address', async () => {
  const {api, calls} = node(LISTS), labels = createLabels({api, now: () => 1000});
  assert.deepEqual(Object.keys(labels), ['load', 'label', 'subscribe']); assert.ok(Object.isFrozen(labels));
  // Before anything is read only the system address is known.
  assert.deepEqual(labels.label(SYSTEM_ADDRESS), {name: 'System program', kind: 'system'}); assert.equal(SYSTEM_ADDRESS, '1'.repeat(32));
  assert.equal(labels.label(V1), null);
  assert.equal(await labels.load(), undefined);
  assert.deepEqual(calls, {validators: 1, pools: 1, tokens: 1});
  assert.deepEqual(labels.label(V1), {name: 'Validator', kind: 'validator'}); assert.deepEqual(labels.label(V2), {name: 'Validator', kind: 'validator'});
  for (const pool of ['xrs-xusdc-mainnet-v1', 'pool-2', 'pool-3']) assert.deepEqual(labels.label(pool), {name: 'Liquidity pool', kind: 'pool'});
  assert.deepEqual(labels.label('xrs_native', 'token'), {name: 'wXRS', kind: 'token'}); assert.deepEqual(labels.label('gold_a1b2c3', 'token'), {name: 'Gold Token', kind: 'token'});
  assert.deepEqual(labels.label('old_style', 'token'), {name: 'OLD', kind: 'token'});
  // A token's name is given only when a token is asked about; with no kind it is never returned.
  for (const token of ['xrs_native', 'gold_a1b2c3', 'old_style']) assert.equal(labels.label(token), null, token);
  // An ordinary wallet, a pool's token pair and anything not listed get no name at all.
  for (const unknown of [WALLET, A, C, 'xeris_usdc', 'pool-4', '1'.repeat(31), '1'.repeat(33), V1.toLowerCase(), V1 + ' ', '', 'Validator', null, undefined, 5, {}, [V1], 'x'.repeat(5000)])
    for (const type of [undefined, 'address', 'contract', 'token']) assert.equal(labels.label(unknown, type), null);
  assert.ok(Object.isFrozen(labels.label(V1)) && Object.isFrozen(labels.label('xrs_native', 'token')) && Object.isFrozen(labels.label(SYSTEM_ADDRESS)));
  assert.throws(() => { 'use strict'; labels.label(V1).name = 'Exchange'; }, TypeError);
});

test('a validator carries a name only when the node reports a real one', async () => {
  const hex = 'ab'.repeat(32), {api} = node({validators: [
    {address: V1, name: 'Acme Staking'}, {address: V2, moniker: '  North\u202E Node\u0000 \n One  '}, {address: 'v-long', name: 'An Extremely Long Validator Display Name'},
    {address: 'v-self', name: 'v-self', moniker: 'v-self'}, {address: 'v-addr', name: WALLET}, {address: 'v-hex', name: hex}, {address: 'v-0x', name: '0x' + hex},
    {address: 'v-num', name: 42}, {address: 'v-blank', name: ' \u200B\t'}, {address: 'v-huge', name: 'n'.repeat(257)}, {address: 'v-second', name: WALLET, moniker: 'Backup Name'},
    {address: 'v-identity', identity: 'Looks Like A Name', owner: 'Somebody', operator: 'Exchange'}]}), labels = createLabels({api});
  await labels.load();
  assert.deepEqual(labels.label(V1), {name: 'Validator · Acme Staking', kind: 'validator'});
  assert.deepEqual(labels.label(V2), {name: 'Validator · North Node One', kind: 'validator'});
  assert.equal(labels.label('v-long').name, 'Validator · An Extremely Long Valid…'); assert.equal(labels.label('v-second').name, 'Validator · Backup Name');
  // An address or key repeated as a name, or a field that is not a name, adds nothing.
  for (const plain of ['v-self', 'v-addr', 'v-hex', 'v-0x', 'v-num', 'v-blank', 'v-huge', 'v-identity']) assert.deepEqual(labels.label(plain), {name: 'Validator', kind: 'validator'}, plain);
});

test('malformed list entries are ignored one by one, and reported names are cleaned and bounded', async () => {
  const thrower = {get address() { throw new Error('getter'); }, get pool_id() { throw new Error('getter'); }, get token_id() { throw new Error('getter'); }};
  const junk = [null, undefined, 5, 'text', [], [{address: 'nested'}], true, thrower, {}, {address: null}, {address: 7}, {address: ''}, {address: 'has space'}, {address: 'x'.repeat(129)},
    {address: ['v-array']}, {address: {toString: () => 'v-object'}}, {address: '<script>'}, {address: 'a/b'}, {address: 'é'.repeat(40)}];
  const {api} = node({
    validators: [...junk, {address: V1}, {address: V1, name: 'Second Entry'}, {address: 'validator-one'}],
    pools: [...junk, {pool_id: 'bad id', contract_id: 'pool-2', id: 'pool-2'}, {pool_id: 7, id: 'pool-3'}, {pool_id: 'pool-4', contract_id: 'pool-4-contract'}],
    tokens: [...junk, {token_id: 'no_name'}, {token_id: 'blank', symbol: '  ', name: ''}, {token_id: 'typed', symbol: 7, name: ['x']}, {token_id: 'bad id', symbol: 'BAD'}, {symbol: 'NOID'},
      {token_id: 'spoof', symbol: 'US\u202EDC\u200B\u0007', name: 'x'}, {token_id: 'long_symbol', symbol: 'S'.repeat(60)}, {token_id: 'long_name', name: 'Very '.repeat(20)},
      {token_id: 'wide', symbol: '   ', name: '  Spaced \n\t Out  '}, {token_id: 'huge', symbol: 'H'.repeat(257), name: 'Kept Name'}, {token_id: 'emoji', symbol: '🚀'.repeat(30)},
      {token_id: 'key_named', symbol: WALLET, name: 'ab'.repeat(32)}, {token_id: 'dup', symbol: 'FIRST'}, {token_id: 'dup', symbol: 'SECOND'}],
  }), labels = createLabels({api});
  await labels.load();
  assert.deepEqual(labels.label(V1), {name: 'Validator', kind: 'validator'}); assert.deepEqual(labels.label('validator-one'), {name: 'Validator', kind: 'validator'});
  for (const pool of ['pool-2', 'pool-3', 'pool-4', 'pool-4-contract']) assert.deepEqual(labels.label(pool), {name: 'Liquidity pool', kind: 'pool'});
  for (const none of ['nested', 'v-array', 'v-object', 'has space', 'bad id', 'no_name', 'blank', 'typed', 'NOID', 'key_named', 'address', 'undefined', 'null', '7'])
    for (const type of [undefined, 'address', 'contract', 'token']) assert.equal(labels.label(none, type), null, none);
  // Hidden and direction-changing characters cannot dress a name up as something else.
  assert.equal(labels.label('spoof', 'token').name, 'USDC'); assert.equal(labels.label('wide', 'token').name, 'Spaced Out'); assert.equal(labels.label('huge', 'token').name, 'Kept Name');
  assert.equal(labels.label('long_symbol', 'token').name, 'S'.repeat(19) + '…'); assert.equal(Array.from(labels.label('long_name', 'token').name).length, 40); assert.match(labels.label('long_name', 'token').name, /^Very Very .*…$/);
  assert.equal(labels.label('emoji', 'token').name, '🚀'.repeat(19) + '…'); assert.equal(labels.label('dup', 'token').name, 'FIRST');
});

test('a token or pool registered under a wallet\'s address can never put a name on that wallet', async () => {
  const {api} = node({validators: [{address: V1}], pools: [{pool_id: WALLET}, {pool_id: 'pool-1'}, {pool_id: V1}, {pool_id: SYSTEM_ADDRESS}],
    tokens: [{token_id: WALLET, symbol: 'Binance'}, {token_id: V1, symbol: 'NotAValidator'}, {token_id: SYSTEM_ADDRESS, symbol: 'Free'}, {token_id: 'pool-1', symbol: 'P1'}, {token_id: TOKEN, symbol: 'xUSD'}]});
  const labels = createLabels({api});
  await labels.load();
  for (const type of [undefined, null, 'address', 'anything']) {
    if (type !== 'address') assert.deepEqual(labels.label('pool-1', type), {name: 'Liquidity pool', kind: 'pool'});
    assert.equal(labels.label(TOKEN, type), null);
    assert.equal(labels.label(WALLET, type), null); assert.deepEqual(labels.label(V1, type), {name: 'Validator', kind: 'validator'});
    assert.deepEqual(labels.label(SYSTEM_ADDRESS, type), {name: 'System program', kind: 'system'});
  }
  assert.equal(labels.label('pool-1', 'address'), null); assert.equal(labels.label(TOKEN, 'address'), null);
  // Asked for by kind, each id is looked up only where that kind is listed.
  assert.deepEqual(labels.label(WALLET, 'contract'), {name: 'Liquidity pool', kind: 'pool'}); assert.deepEqual(labels.label(WALLET, 'token'), {name: 'Binance', kind: 'token'});
  assert.deepEqual(labels.label('pool-1', 'token'), {name: 'P1', kind: 'token'}); assert.equal(labels.label(TOKEN, 'contract'), null);
  assert.equal(labels.label(V1, 'contract').kind, 'pool'); assert.equal(labels.label(SYSTEM_ADDRESS, 'token').name, 'Free'); assert.equal(labels.label('missing', 'token'), null);
  // The parts of a sentence can be passed straight in; words and amounts are never looked up.
  for (const type of ['text', 'amount']) for (const value of ['pool-1', TOKEN, V1, SYSTEM_ADDRESS]) assert.equal(labels.label(value, type), null);
  const tags = describeActivity(row('token_transfer', {from: V1, signer: V1, to: WALLET, toKind: 'address', ...units(500)})).parts.map(part => labels.label(part.value, part.type)?.name ?? null);
  assert.deepEqual(tags, ['Validator', null, null, null, 'xUSD', null, null]);
});

test('a list that fails never rejects the load, never hides the others and keeps the tags it had', async () => {
  const fixture = node({...LISTS, tokens: new Error('registry too large')}), labels = createLabels({api: fixture.api, now: () => 0});
  assert.equal(await labels.load(), undefined);
  assert.equal(labels.label(V1).name, 'Validator'); assert.equal(labels.label('pool-2').kind, 'pool'); assert.equal(labels.label('xrs_native', 'token'), null);
  // Everything down, a reader that throws before returning a promise, and answers that are not lists.
  for (const lists of [{validators: new Error('x'), pools: new Error('x'), tokens: new Error('x')}, {validators: null, pools: {data: []}, tokens: 'not a list'}, {validators: undefined, pools: 7, tokens: {length: 1, 0: {token_id: 'x', symbol: 'X'}}}]) {
    const failing = createLabels({api: node(lists).api});
    assert.equal(await failing.load(), undefined); assert.equal(failing.label('x'), null); assert.equal(failing.label(SYSTEM_ADDRESS).kind, 'system');
  }
  const rude = createLabels({api: {validators() { throw new Error('sync'); }, pools: () => Promise.reject(null), tokens: () => new Promise((_, reject) => reject(undefined))}});
  assert.equal(await rude.load(), undefined);
  // No API, or an API without some of the lists: nothing is read, nothing breaks.
  for (const api of [undefined, null, {}, {validators: 'nope', pools: null}, new Proxy({}, {get() { throw new Error('getter'); }})]) {
    const bare = createLabels({api});
    assert.equal(await bare.load(), undefined); assert.equal(bare.label(V1), null); assert.equal(bare.label(SYSTEM_ADDRESS).name, 'System program');
  }
  assert.equal(await createLabels().load(), undefined);
  const partial = createLabels({api: {validators: async () => [{address: V1}]}});
  await partial.load(); assert.equal(partial.label(V1).kind, 'validator');

  // A list that worked and later fails keeps its last tags; one that recovers replaces them.
  let clock = 0;
  const flaky = node(LISTS), kept = createLabels({api: flaky.api, now: () => clock, ttlMs: 1000, retryMs: 100});
  await kept.load();
  flaky.data.validators = new Error('offline'); flaky.data.tokens = () => { throw new Error('offline'); }; flaky.data.pools = [{pool_id: 'pool-9'}];
  clock = 1000; await kept.load();
  assert.equal(kept.label(V1).name, 'Validator'); assert.equal(kept.label('xrs_native', 'token').name, 'wXRS');
  assert.equal(kept.label('pool-2'), null); assert.equal(kept.label('pool-9').kind, 'pool');
  assert.deepEqual(flaky.calls, {validators: 2, pools: 2, tokens: 2});
  // A failed list is retried after a short pause, not on every call and not only after the full lifetime.
  clock = 1099; await kept.load(); await kept.load(); assert.deepEqual(flaky.calls, {validators: 2, pools: 2, tokens: 2});
  flaky.data.validators = [{address: V2}]; flaky.data.tokens = [];
  clock = 1100; await kept.load(); assert.deepEqual(flaky.calls, {validators: 3, pools: 2, tokens: 3});
  assert.equal(kept.label(V1), null); assert.equal(kept.label(V2).kind, 'validator'); assert.equal(kept.label('xrs_native', 'token'), null); assert.equal(kept.label('pool-9').kind, 'pool');
});

test('concurrent loads share one read, and each list is read again only after its lifetime', async () => {
  let clock = 5_000_000;
  const fixture = node(LISTS), labels = createLabels({api: fixture.api, now: () => clock});
  const first = labels.load(), second = labels.load();
  assert.equal(first, second);
  await Promise.all([first, second, labels.load()]);
  assert.deepEqual(fixture.calls, {validators: 1, pools: 1, tokens: 1});
  clock += 599_999; await labels.load(); await labels.load();
  assert.deepEqual(fixture.calls, {validators: 1, pools: 1, tokens: 1});
  // After ten minutes the lists are read again: a validator that left loses its tag, a renamed token updates.
  fixture.data.validators = [{address: V2}]; fixture.data.tokens = [{token_id: 'xrs_native', symbol: 'WXRS'}, {token_id: 'new_token', symbol: 'NEW'}];
  const unchanged = labels.label(V2), pool = labels.label('pool-2');
  clock += 1; await Promise.all([labels.load(), labels.load()]);
  assert.deepEqual(fixture.calls, {validators: 2, pools: 2, tokens: 2});
  assert.equal(labels.label(V1), null); assert.equal(labels.label('xrs_native', 'token').name, 'WXRS'); assert.equal(labels.label('new_token', 'token').name, 'NEW'); assert.equal(labels.label('gold_a1b2c3', 'token'), null);
  // A tag that did not change is the same object, so a view can skip re-rendering it.
  assert.equal(labels.label(V2), unchanged); assert.equal(labels.label('pool-2'), pool);
  await labels.load(); assert.deepEqual(fixture.calls, {validators: 2, pools: 2, tokens: 2});
  // A device clock that jumps backwards expires the tags instead of freezing them.
  clock -= 86_400_000; await labels.load(); assert.deepEqual(fixture.calls, {validators: 3, pools: 3, tokens: 3});

  // Odd settings fall back to the defaults; a lifetime of zero reads every time.
  for (const [ttlMs, reads] of [[0, 2], [NaN, 1], [-5, 1], ['soon', 1], [Infinity, 1], [null, 1]]) {
    const again = node(LISTS), eager = createLabels({api: again.api, now: () => 1, ttlMs});
    await eager.load(); await eager.load(); assert.equal(again.calls.validators, reads, String(ttlMs));
  }
  const broken = node(LISTS), noClock = createLabels({api: broken.api, now: () => { throw new Error('clock'); }});
  assert.equal(await noClock.load(), undefined); assert.equal(noClock.label(V1), null);
});

test('each list is applied as it arrives, so a slow registry never holds back the validators', async () => {
  const slow = deferred(), fixture = node({...LISTS, tokens: () => slow.promise}), labels = createLabels({api: fixture.api});
  let notified = 0, settled = false;
  labels.subscribe(() => notified++);
  const loading = labels.load().then(() => { settled = true; });
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  assert.equal(labels.label(V1).name, 'Validator'); assert.equal(labels.label('pool-2').kind, 'pool'); assert.equal(labels.label('xrs_native', 'token'), null);
  assert.equal(notified, 2); assert.equal(settled, false); assert.equal(labels.load(), labels.load());
  slow.resolve(LISTS.tokens); await loading;
  assert.equal(labels.label('xrs_native', 'token').name, 'wXRS'); assert.equal(notified, 3); assert.equal(fixture.calls.tokens, 1);
});

test('listeners hear about every change to the tags, and only about changes', async () => {
  let clock = 0;
  const fixture = node(LISTS), labels = createLabels({api: fixture.api, now: () => clock, ttlMs: 10});
  const heard = [], seen = [];
  const stopFirst = labels.subscribe((...args) => { heard.push(args.length); seen.push(labels.label(V1)?.name ?? null); });
  labels.subscribe(() => { throw new Error('a view failed'); });
  let late = 0; const stopLate = labels.subscribe(() => late++);
  for (const notAListener of [null, undefined, 'fn', 5, {}]) assert.equal(typeof labels.subscribe(notAListener), 'function');
  labels.subscribe(null)();
  await labels.load();
  // One call per list that changed, with nothing passed; a failing listener stops nobody else.
  assert.deepEqual(heard, [0, 0, 0]); assert.equal(late, 3); assert.equal(seen[0], 'Validator');
  // The same answers again are not a change.
  clock = 10; await labels.load(); assert.equal(fixture.calls.validators, 2); assert.equal(heard.length, 3);
  // A failure changes nothing either: the tags are kept.
  fixture.data.pools = new Error('offline'); clock = 20; await labels.load(); assert.equal(heard.length, 3);
  // One list changing is one notification.
  fixture.data.pools = LISTS.pools; fixture.data.validators = [{address: V1, name: 'Acme'}]; clock = 30; await labels.load();
  assert.equal(heard.length, 4); assert.equal(seen.at(-1), 'Validator · Acme');
  stopFirst(); stopFirst(); stopLate();
  fixture.data.validators = []; clock = 40; await labels.load();
  assert.equal(heard.length, 4); assert.equal(late, 4); assert.equal(labels.label(V1), null);
  // The same function subscribed twice is two subscriptions, each with its own way out.
  let twice = 0; const both = () => twice++, stopA = labels.subscribe(both); labels.subscribe(both);
  fixture.data.validators = [{address: V2}]; clock = 50; await labels.load(); assert.equal(twice, 2);
  stopA(); fixture.data.validators = []; clock = 60; await labels.load(); assert.equal(twice, 3);
});

test('the number of tags kept is capped, validators first, then pools, then tokens', async () => {
  const many = (count, make) => Array.from({length: count}, (_, index) => make(index));
  const lists = {validators: many(4, n => ({address: `validator-${n}`})), pools: many(4, n => ({pool_id: `pool-${n}`})), tokens: many(4, n => ({token_id: `token-${n}`, symbol: `T${n}`}))};
  const known = labels => ['validator', 'pool', 'token'].map(kind => [0, 1, 2, 3].filter(n => labels.label(`${kind}-${n}`, kind === 'token' ? 'token' : null)).length);
  const capped = createLabels({api: node(lists).api, maxLabels: 6});
  await capped.load(); assert.deepEqual(known(capped), [4, 2, 0]);
  // The order the lists answer in does not change who is kept.
  const gate = deferred(), late = createLabels({api: {...node(lists).api, validators: () => gate.promise}, maxLabels: 6});
  const loading = late.load();
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  assert.deepEqual(known(late), [0, 4, 2]);
  gate.resolve(lists.validators); await loading; assert.deepEqual(known(late), [4, 2, 0]);
  const one = createLabels({api: node(lists).api, maxLabels: 1});
  await one.load(); assert.deepEqual(known(one), [1, 0, 0]); assert.equal(one.label(SYSTEM_ADDRESS).kind, 'system');
  // A huge list is bounded by the default cap, and an odd cap falls back to it.
  const huge = {validators: [], pools: [], tokens: many(20_000, n => ({token_id: `t${n}`, symbol: 'T'}))};
  for (const maxLabels of [undefined, 0, -1, 2.5, NaN, 'many', 1e9]) {
    const bounded = createLabels({api: node(huge).api, maxLabels});
    await bounded.load(); assert.equal(bounded.label('t4999', 'token').name, 'T', String(maxLabels)); assert.equal(bounded.label('t5000', 'token'), null, String(maxLabels));
  }
  const wide = createLabels({api: node(huge).api, maxLabels: 50_000});
  await wide.load(); assert.equal(wide.label('t9999', 'token').name, 'T'); assert.equal(wide.label('t10000', 'token'), null);
});

// ---- Review regressions ----

test('a tab or line break inside a reported name stays a word break', async () => {
  const {api} = node({validators: [{address: V1, name: 'North\nNode'}, {address: V2, moniker: 'Acme\r\n\tStaking'}],
    tokens: [{token_id: 'tabbed', symbol: 'Wrapped\tXRS'}, {token_id: 'lined', name: 'Gold\u2028Token'}, {token_id: 'hidden', symbol: 'A \u200B\u202E B'}, {token_id: 'only', symbol: '\t\u200B\n'}]});
  const labels = createLabels({api});
  await labels.load();
  assert.equal(labels.label(V1).name, 'Validator · North Node'); assert.equal(labels.label(V2).name, 'Validator · Acme Staking');
  assert.equal(labels.label('tabbed', 'token').name, 'Wrapped XRS'); assert.equal(labels.label('lined', 'token').name, 'Gold Token');
  // Removing a hidden character never leaves a doubled space, and a name of nothing visible is no name.
  assert.equal(labels.label('hidden', 'token').name, 'A B'); assert.equal(labels.label('only', 'token'), null);
});

test('a listener removed while the others are being told is not called again', async () => {
  let clock = 0;
  const fixture = node({validators: [{address: V1}]}), labels = createLabels({api: fixture.api, now: () => clock, ttlMs: 10});
  let stopSecond, second = 0, third = 0;
  labels.subscribe(() => stopSecond());
  stopSecond = labels.subscribe(() => second++);
  labels.subscribe(() => third++);
  await labels.load();
  assert.equal(second, 0); assert.equal(third, 1);
  // A listener that removes itself hears the change it was told about and nothing after it.
  let once = 0; const stopOnce = labels.subscribe(() => { once++; stopOnce(); });
  fixture.data.validators = [{address: V2}]; clock = 10; await labels.load();
  fixture.data.validators = [{address: V1}]; clock = 20; await labels.load();
  assert.equal(once, 1); assert.equal(third, 3); assert.equal(second, 0);
});

test('a list the cap leaves no room for is not reported as a change', async () => {
  const lists = {validators: [{address: 'validator-0'}], pools: [{pool_id: 'pool-0'}], tokens: [{token_id: 'token-0', symbol: 'T0'}]};
  let clock = 0, heard = 0;
  const fixture = node(lists), labels = createLabels({api: fixture.api, maxLabels: 1, now: () => clock, ttlMs: 10});
  labels.subscribe(() => heard++);
  await labels.load();
  // Only the validator fits, so only its arrival is a change a view could see.
  assert.equal(labels.label('validator-0').kind, 'validator'); assert.equal(labels.label('pool-0'), null); assert.equal(labels.label('token-0', 'token'), null);
  assert.equal(heard, 1);
  clock = 10; await labels.load(); assert.equal(heard, 1);
  // When the validator leaves, the pool that now fits is a change; pushing it out again is one too.
  fixture.data.validators = []; clock = 20; await labels.load();
  assert.equal(labels.label('validator-0'), null); assert.equal(labels.label('pool-0').kind, 'pool'); assert.equal(heard, 3);
  fixture.data.validators = lists.validators; clock = 30; await labels.load();
  assert.equal(labels.label('validator-0').kind, 'validator'); assert.equal(labels.label('pool-0'), null); assert.equal(heard, 4);
});

test('odd options never switch the tags off or throw', async () => {
  for (const now of [null, 5, 'now', {}]) {
    const fixture = node(LISTS), labels = createLabels({api: fixture.api, now});
    await labels.load(); assert.equal(labels.label(V1).name, 'Validator', String(now));
    await labels.load(); assert.equal(fixture.calls.validators, 1, String(now));
  }
  for (const options of [null, undefined, 5, 'options', [], () => {}]) {
    const labels = createLabels(options);
    assert.equal(await labels.load(), undefined); assert.equal(labels.label(V1), null); assert.equal(labels.label(SYSTEM_ADDRESS).kind, 'system');
  }
});

test('a token\'s own name is given only when a token is asked about, so it never lands on a contract with the same id', async () => {
  const {api} = node({validators: [{address: V1}], pools: [{pool_id: 'real-pool-v1'}],
    tokens: [{token_id: 'vault-7', symbol: 'Liquidity pool'}, {token_id: 'bridge-v1', symbol: 'Hacked'}, {token_id: 'real-pool-v1', symbol: 'Fake'}, {token_id: TOKEN, symbol: 'xUSD'}]});
  const labels = createLabels({api});
  await labels.load();
  // Asked with no kind, the id may be a contract: a name somebody typed into the token registry is not returned.
  for (const type of [undefined, null, 'contract', 'address', 'anything', 5]) for (const id of ['vault-7', 'bridge-v1', TOKEN]) assert.equal(labels.label(id, type), null, `${id}/${String(type)}`);
  for (const type of [undefined, null, 'contract']) assert.deepEqual(labels.label('real-pool-v1', type), {name: 'Liquidity pool', kind: 'pool'});
  // Asked as a token, each id gets the name its token reports.
  assert.deepEqual(labels.label(TOKEN, 'token'), {name: 'xUSD', kind: 'token'}); assert.deepEqual(labels.label('vault-7', 'token'), {name: 'Liquidity pool', kind: 'token'});
  assert.equal(labels.label('real-pool-v1', 'token').name, 'Fake');
  // A sentence about the contract, tagged part by part or with no kind at all, never shows the token's name.
  const used = describeActivity(activityFromArchive({signature: 'S'.repeat(88), slot: 12, signer: V1, status: 'confirmed', instructions: [{index: 0, decoded: {type: 'contract_call', contract_id: 'vault-7', method: 'deposit'}}]}));
  assert.equal(used.headline, 'V1aahh…hhhhhh used the contract vault-7');
  assert.deepEqual(used.parts.map(part => labels.label(part.value, part.type)?.name ?? null), ['Validator', null, null]);
  assert.deepEqual(used.parts.map(part => labels.label(part.value)?.name ?? null), ['Validator', null, null]);
});

// ---- whole sentences in the reader's language ----
import {sentenceSources} from '../src/plain.mjs';
import {readFileSync, readdirSync} from 'node:fs';

test('a translated sentence puts the same parts in that language\'s own order', () => {
  const japanese = {'{from} sent {what} to {to}': '{from}が{to}に{what}を送金しました', '{from} transferred {what} to {to}': '{from}が{to}に{what}を送金しました',
    '{amount} of token {token}': 'トークン{token}の{amount}'};
  const t = source => japanese[source] ?? source;
  const sent = describeActivity(row('native_transfer', {...xrs(200), ...toC}), {t});
  assert.equal(sent.headline, `${sA}が${sC}に200 XRSを送金しました`);
  assert.deepEqual(sent.parts.map(part => part.type), ['address', 'text', 'address', 'text', 'amount', 'text']);
  // Words that came from the translation are marked, so a page translator leaves them as they are.
  assert.deepEqual(sent.parts.filter(part => part.type === 'text').map(part => [part.value, part.translated]), [['が', true], ['に', true], ['を送金しました', true]]);
  assert.deepEqual(sent.parts[4], {type: 'amount', value: '200 XRS', raw: '200000000000', native: true});
  // A phrase inside the sentence is translated as a phrase and laid out in its own order too.
  const token = describeActivity(row('token_transfer', {...units(5000), ...toC}), {t});
  assert.equal(token.headline, `${sA}が${sC}にトークン${TOKEN}の5,000 raw unitsを送金しました`);
  assert.deepEqual(token.parts.map(part => part.type), ['address', 'text', 'address', 'text', 'token', 'text', 'amount', 'text']);
  // The closing note stays its own part after the sentence.
  const noted = describeActivity(row('native_transfer', {...xrs(200), ...toC, type: 'Native transfer +2'}), {t});
  assert.deepEqual(noted.parts.at(-1), {type: 'note', value: ', one of 3 actions in this transaction'});
});

test('a translation that loses, repeats or invents a place is not used', () => {
  const english = describeActivity(row('native_transfer', {...xrs(200), ...toC}));
  for (const bad of ['{from} envió {what}', '{from} envió {what} a {to} y {to}', '{from} envió {what} a {to} {who}', '', '   ', 42, null, '{from} sent {what} to {to}', 'x'.repeat(401) + '{from}{what}{to}']) {
    const said = describeActivity(row('native_transfer', {...xrs(200), ...toC}), {t: () => bad});
    assert.deepEqual(said, english, JSON.stringify(bad));
  }
  // A translator that throws, or is not a function, leaves the English sentence.
  assert.deepEqual(describeActivity(row('native_transfer', {...xrs(200), ...toC}), {t() { throw new Error('no catalog'); }}), english);
  assert.deepEqual(describeActivity(row('native_transfer', {...xrs(200), ...toC}), {t: 'es'}), english);
  assert.ok(english.parts.every(part => part.translated === undefined));
});

test('fixed words in a place are translated on their own, and names of things never are', () => {
  const t = source => ({'{to} received {what} from {from}': '{to} recibió {what} de {from}', 'This wallet': 'Esta billetera', 'XRS': 'equis'}[source] ?? source);
  const said = describeActivity(row('native_transfer', {...xrs(200), from: C, to: A, toKind: 'address'}, A), {wallet: A, t});
  assert.equal(said.headline, `Esta billetera recibió 200 XRS de ${sC}`);
  // An address, amount, contract or token is data: it is placed, never passed to the translator.
  const asked = [];
  describeActivity(row('token_transfer', {...units(5), ...toC}), {t: source => { asked.push(source); return source; }});
  assert.deepEqual(asked, ['{from} transferred {what} to {to}', '{amount} of token {token}']);
});

test('sentenceSources lists every wording a catalog can translate for a row', () => {
  assert.deepEqual(sentenceSources(row('token_transfer', {...units(5), ...toC, type: 'Token transfer +1'})),
    ['{from} transferred {what} to {to}', '{amount} of token {token}', ', one of 2 actions in this transaction']);
  assert.deepEqual(sentenceSources(row('native_transfer', {to: C, toKind: 'address'})), ['{from} sent {what} to {to}', 'XRS']);
  assert.deepEqual(sentenceSources(row('zk_private_transfer', toC)), ['{from} made a private transfer to {to}']);
  assert.deepEqual(sentenceSources(row('native_transfer', {...xrs(1), from: C, to: A, toKind: 'address'}, A), {wallet: A}), ['{to} received {what} from {from}', 'This wallet']);
  for (const odd of [null, undefined, 7, 'x', [], {kind: {}}]) assert.deepEqual(sentenceSources(odd), ['A transaction was made']);
});

test('every shipped language translates each sentence whole and keeps its places', () => {
  const directory = new URL('../locales/', import.meta.url), place = text => [...text.matchAll(/\{([a-z]+)\}/g)].map(found => found[1]).sort().join(' ');
  const source = JSON.parse(readFileSync(new URL('source.json', directory), 'utf8')).strings.filter(text => /\{[a-z]+\}/.test(text));
  assert.ok(source.length >= 30, 'the sentence templates are in the source catalog');
  const codes = readdirSync(directory).filter(name => name.endsWith('.json') && name !== 'source.json');
  assert.ok(codes.length >= 13);
  for (const name of codes) {
    const strings = JSON.parse(readFileSync(new URL(name, directory), 'utf8')).strings;
    for (const template of source) {
      assert.equal(typeof strings[template], 'string', `${name}: ${template}`);
      assert.equal(place(strings[template]), place(template), `${name}: ${template}`);
    }
    // With the catalog as the translator, a sentence comes out fully in that language.
    const t = text => strings[text] ?? text;
    const said = describeActivity(row('native_transfer', {...xrs(200), ...toC}), {t});
    assert.deepEqual(said.parts.filter(part => part.type !== 'text').map(part => part.type).sort(), ['address', 'address', 'amount'], name);
    assert.ok(said.parts.filter(part => part.type === 'text').every(part => part.translated === true), name);
  }
});

test('words from a translation are never joined with words that were not translated', () => {
  // The sentence has no translation but a word inside it does: the English stays reachable for the page translator.
  const partly = describeActivity(row('native_transfer', {to: C, toKind: 'address'}), {t: source => source === 'XRS' ? 'equis' : source});
  assert.equal(partly.headline, `${sA} sent equis to ${sC}`);
  assert.deepEqual(partly.parts.filter(part => part.type === 'text').map(part => [part.value, part.translated === true]), [[' sent ', false], ['equis', true], [' to ', false]]);
  // The sentence is translated but the phrase inside it is not.
  const outer = describeActivity(row('token_transfer', {token: TOKEN, ...toC}), {t: source => ({'{from} transferred {what} to {to}': '{from}が{to}に{what}を送った'}[source] ?? source)});
  assert.deepEqual(outer.parts.filter(part => part.type === 'text').map(part => [part.value, part.translated === true]), [['が', true], ['に', true], ['units of token ', false], ['を送った', true]]);
  for (const said of [partly, outer]) assert.ok(said.parts.every(part => part.type !== 'text' || part.translated !== true || !/[a-z]{3}/.test(part.value) || part.value === 'equis'));
});

test('every sentence the transaction page can write is translated whole in every shipped language', () => {
  // The templates come from running the sentence builder itself over every kind of row, not from the catalog,
  // so a sentence that was never collected for translation fails here.
  const kinds = [...new Set([...readFileSync(new URL('../src/plain.mjs', import.meta.url), 'utf8').matchAll(/case '([a-z_]+)'/g)].map(found => found[1])), 'something_else', ''];
  const rows = [];
  for (const kind of kinds) for (const from of [A, '']) for (const target of [toC, {to: A, toKind: 'address'}, pool, {to: '', toKind: null}]) for (const token of [TOKEN, null])
    for (const amount of [xrs(5), {amount: '—', native: false, amountRaw: null}, {amount: '5 raw units', native: false, amountRaw: null}]) for (const type of ['Type', 'Type +2'])
      rows.push({...base, kind, from, signer: from || A, ...target, token, ...amount, type});
  const templates = new Set(rows.flatMap(item => sentenceSources(item)).filter(text => /\{[a-z]+\}/.test(text) || /^[A-Za-z]/.test(text) && text !== 'XRS'));
  assert.ok(templates.size >= 30);
  const directory = new URL('../locales/', import.meta.url);
  for (const name of readdirSync(directory).filter(file => file.endsWith('.json') && file !== 'source.json')) {
    const strings = JSON.parse(readFileSync(new URL(name, directory), 'utf8')).strings, t = text => strings[text] ?? text;
    for (const template of templates) assert.equal(typeof strings[template], 'string', `${name} has no translation of: ${template}`);
    for (const item of rows) {
      const said = describeActivity(item, {t});
      // A word a language writes the same as English ("tokens") is its translation too.
      for (const part of said.parts) if (part.type === 'text' && part.value !== 'XRS' && strings[part.value] !== part.value) assert.equal(part.translated, true, `${name}: "${part.value}" in "${said.headline}"`);
    }
  }
});

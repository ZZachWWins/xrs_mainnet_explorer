// A pool's trades as a Trades table shows them, and the one ending line of a pool page's history.
// Synthetic archive answers only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {tradeRows, tradeBase, tradesEnding} from '../src/pool-trades.mjs';
import {ratioText} from '../src/token-value.mjs';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let value = bytes.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n), text = '';
  while (value > 0n) { text = ALPHABET[Number(value % 58n)] + text; value /= 58n; }
  return text;
}
const WALLET = base58(Uint8Array.from({length: 32}, (_, n) => n + 1));
const SIGNATURE = base58(Uint8Array.from({length: 64}, (_, n) => 200 - n));
const row = (slot, kind, reserves, amounts = {}, extra = {}) => ({slot, position: 0, ix: 0, kind, signature: SIGNATURE, side: null, in_a: null, in_b: null,
  out_a: null, out_b: null, reserve_a: reserves[0], reserve_b: reserves[1], signer: WALLET, block_time_ms: 1_800_000_000_000 + slot, ...amounts, ...extra});
// wXRS (9 decimals) is token a, MVMNT (6 decimals) token b: a launch pool's order.
const META = {token_a: 'xrs_native', token_b: 'lp_mvmnt_764612', decimals: {a: 9, b: 6}};
const page = (rows, replay = {status: 'running', through_slot: 900}) => ({data: rows, next: null, replay, complete_through_slot: 900});
// Newest first: MVMNT paid in (sold), wXRS paid in (bought), liquidity added, the creation.
const ROWS = () => [
  row(400, 'swap', ['990000000000', '2020000000'], {side: 'b', in_b: '20000000', out_a: '10000000000'}),
  row(300, 'swap', ['1000000000000', '2000000000'], {side: 'a', in_a: '1000000000', out_b: '1996000'}),
  row(200, 'liquidity_added', ['999000000000', '2001996000'], {in_a: '9000000000', in_b: '1996000'}),
  row(100, 'pool_created', ['990000000000', '2000000000'], {in_a: '990000000000', in_b: '2000000000'}),
];

test('a trade is Bought or Sold by the side that is not wXRS or xUSDC, whichever side of the pool it is on', () => {
  const rows = tradeRows(page(ROWS()), {meta: META});
  assert.deepEqual(rows.map(item => item.what), ['sold', 'bought', 'liquidity', 'created']);
  assert.deepEqual(rows[0].into, [{side: 'b', raw: '20000000'}]);
  assert.deepEqual(rows[0].out, [{side: 'a', raw: '10000000000'}]);
  assert.deepEqual(rows[2].into, [{side: 'a', raw: '9000000000'}, {side: 'b', raw: '1996000'}]);
  assert.deepEqual(rows[2].out, []);
  // The price after is of 1 MVMNT in wXRS: 990 wXRS for 2,020 MVMNT = 0.4900 (written 0.49).
  assert.equal(ratioText(rows[0].price.n, rows[0].price.d), '0.49');
  assert.equal(ratioText(rows[3].price.n, rows[3].price.d), '0.495');
  // The same pool the other way round (MVMNT as token a) names the trades the same way.
  const flipped = ROWS().map(item => ({...item, reserve_a: item.reserve_b, reserve_b: item.reserve_a, in_a: item.in_b, in_b: item.in_a,
    out_a: item.out_b, out_b: item.out_a, side: item.side === 'a' ? 'b' : item.side === 'b' ? 'a' : null}));
  const other = tradeRows(page(flipped), {meta: {token_a: 'lp_mvmnt_764612', token_b: 'xrs_native', decimals: {a: 6, b: 9}}});
  assert.deepEqual(other.map(item => item.what), ['sold', 'bought', 'liquidity', 'created']);
  assert.equal(ratioText(other[0].price.n, other[0].price.d), '0.49');
  // Against xUSDC too.
  assert.deepEqual(tradeBase('xeris_usdc', 'abc_1'), {base: 'b', quoted: true});
  assert.deepEqual(tradeBase('abc_1', 'xeris_usdc'), {base: 'a', quoted: true});
});

test('a pool of two tokens that are neither wXRS nor xUSDC has a plain Trade; the XRS / xUSDC pool is named by wXRS', () => {
  const neutral = tradeRows(page(ROWS()), {meta: {token_a: 'abc_1', token_b: 'def_2', decimals: {a: 9, b: 6}}});
  assert.deepEqual(neutral.map(item => item.what), ['trade', 'trade', 'liquidity', 'created']);
  assert.deepEqual(tradeBase('abc_1', 'def_2'), {base: 'a', quoted: false});
  // wXRS is token a of the price pool: xUSDC paid in buys wXRS.
  const price = tradeRows(page(ROWS()), {meta: {token_a: 'xrs_native', token_b: 'xeris_usdc', decimals: {a: 9, b: 6}}});
  assert.deepEqual(price.map(item => item.what), ['bought', 'sold', 'liquidity', 'created']);
  assert.deepEqual(tradeBase('xrs_native', 'xeris_usdc'), {base: 'a', quoted: true});
  assert.deepEqual(tradeBase('xeris_usdc', 'xrs_native'), {base: 'b', quoted: true});
  // A page may price the other side on purpose.
  assert.deepEqual(tradeRows(page(ROWS()), {meta: META, base: 'a'}).map(item => item.what), ['bought', 'sold', 'liquidity', 'created']);
});

test('each row links its transaction and names the wallet that signed; a trade that fetched nothing still shows', () => {
  const rows = tradeRows(page(ROWS()), {meta: META});
  assert.equal(rows[0].link, '/tx/' + SIGNATURE);
  assert.deepEqual(rows[0].wallet, {address: WALLET});
  assert.equal(rows[0].timeMs, 1_800_000_000_400);
  assert.equal(rows[0].key, '400:0:0');
  const zero = ROWS(); zero[1] = {...zero[1], out_b: '0', signer: null, block_time_ms: null};
  const read = tradeRows(page(zero), {meta: META});
  assert.deepEqual(read[1].out, [{side: 'b', raw: '0'}]);
  assert.equal(read[1].wallet, null);
  assert.equal(read[1].timeMs, null);
  assert.ok(Object.isFrozen(read) && Object.isFrozen(read[1]));
});

test('a launch pool\'s creation has no transaction: it links its block and names the launch, in every layout the page draws', () => {
  const start = {from: 'creation', from_slot: 100, checked_through_slot: 800, launch_id: 'mvmnt_764612'};
  const rows = ROWS(); rows[3] = {...rows[3], signature: null, signer: null, launch_contract: 'mvmnt_764612'};
  const created = tradeRows(page(rows, {status: 'running', through_slot: 900, start}), {meta: META}).at(-1);
  // The table's When cell and the phone card's head take the same link and wallet from the row.
  assert.deepEqual([created.what, created.link, created.signature, created.wallet], ['created', '/block/100', null, {launch: 'mvmnt_764612'}]);
  // Without the row naming it, the launch is the one the history was proven for.
  rows[3] = {...rows[3]}; delete rows[3].launch_contract;
  assert.deepEqual(tradeRows(page(rows, {status: 'running', through_slot: 900, start}), {meta: META}).at(-1).wallet, {launch: 'mvmnt_764612'});
  // Any other row without a transaction is not a row this page can draw.
  const broken = ROWS(); broken[0] = {...broken[0], signature: null};
  assert.equal(tradeRows(page(broken), {meta: META}), null);
});

test('the earliest exact figures of a launch pool proven from later are not a trade and are left out', () => {
  const rows = ROWS().slice(0, 3);
  rows[2] = {...rows[2], kind: 'first_known', signature: null, signer: null, in_a: null, in_b: null};
  const read = tradeRows(page(rows, {status: 'running', through_slot: 900, start: {from: 'later', from_slot: 200, checked_through_slot: 800, launch_id: 'l'}}), {meta: META});
  assert.deepEqual(read.map(item => item.what), ['sold', 'bought']);
  assert.deepEqual(tradeRows(page([rows[2]]), {meta: META}), []);
});

test('no rows without both decimals, or from an answer that is not a page of trades', () => {
  for (const meta of [null, {...META, decimals: {a: 9}}, {...META, decimals: {a: 9, b: -1}}, {...META, decimals: null}])
    assert.equal(tradeRows(page(ROWS()), {meta}), null, JSON.stringify(meta));
  for (const answer of [null, {}, {data: 'rows'}]) assert.equal(tradeRows(answer, {meta: META}), null);
  const odd = ROWS(); odd[0] = {...odd[0], kind: 'remove_liquidity'};
  assert.equal(tradeRows(page(odd), {meta: META}), null);
  const sideless = ROWS(); sideless[0] = {...sideless[0], side: null};
  assert.equal(tradeRows(page(sideless), {meta: META}), null);
  assert.deepEqual(tradeRows(page([]), {meta: META}), []);
});

test('the ending line: none when the history runs on the live reserves, else up to the last complete block and why', () => {
  const ready = (ending) => ({status: 'ready', ending: {complete: false, throughSlot: 850, reason: 'behind', completeThroughSlot: 900, ...ending}});
  const live = {reserve_a: '1', reserve_b: '1'};
  assert.equal(tradesEnding(ready({complete: true, reason: 'live'}), live), null);
  // The list is never called complete without the node's reserves now, or from a kept copy of them or of the page.
  assert.deepEqual(tradesEnding(ready({complete: true, reason: 'live'}), null), {throughSlot: 900, reason: 'behind'});
  assert.deepEqual(tradesEnding(ready({complete: true, reason: 'live'}), {...live, stale: true}), {throughSlot: 900, reason: 'behind'});
  assert.deepEqual(tradesEnding(ready({complete: true, reason: 'live'}), live, {stale: true}), {throughSlot: 900, reason: 'behind'});
  for (const reason of ['waiting', 'check', 'stopped', 'behind']) assert.deepEqual(tradesEnding(ready({reason}), live), {throughSlot: 900, reason}, reason);
  // Without the archive's complete-through block, the last event's.
  assert.deepEqual(tradesEnding(ready({completeThroughSlot: null, reason: 'waiting'}), live), {throughSlot: 850, reason: 'waiting'});
  for (const history of [null, {status: 'not-replayable'}, {status: 'checking'}, {status: 'ready'}, ready({throughSlot: -1})])
    assert.equal(tradesEnding(history, live), null, JSON.stringify(history));
});

test('a kept trades page with no checked prices answer still ends with the block it reaches, never as if current', () => {
  const live = {reserve_a: '1', reserve_b: '1'};
  const kept = (extra = {}) => ({...page(ROWS()), coverage: {stale: true}, ...extra});
  // Both first pages are copies the site kept, so the chart's answer is null.
  assert.deepEqual(tradesEnding(null, live, {stale: true, trades: kept({replay: {status: 'running', through_slot: 95}, complete_through_slot: 95})}),
    {throughSlot: 95, reason: 'behind'});
  // The page's own stale mark is enough without the option.
  assert.deepEqual(tradesEnding(null, live, {trades: kept()}), {throughSlot: 900, reason: 'behind'});
  assert.deepEqual(tradesEnding({status: 'checking'}, null, {stale: true, trades: kept({complete_through_slot: null})}), {throughSlot: 400, reason: 'behind'});
  assert.deepEqual(tradesEnding(null, live, {stale: true, trades: kept({replay: {status: 'waiting', waiting_for: 'check'}})}), {throughSlot: 900, reason: 'check'});
  for (const status of ['waiting', 'stopped'])
    assert.deepEqual(tradesEnding(null, live, {stale: true, trades: kept({replay: {status}})}), {throughSlot: 900, reason: status}, status);
  // A fresh trades page, an empty one, or none at all leaves the line to the chart's answer.
  assert.equal(tradesEnding(null, live, {trades: page(ROWS())}), null);
  assert.equal(tradesEnding(null, live, {stale: true, trades: kept({data: []})}), null);
  assert.equal(tradesEnding(null, live, {stale: true}), null);
});

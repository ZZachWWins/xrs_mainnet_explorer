import test from 'node:test';
import assert from 'node:assert/strict';
import {createHistoryClient} from '../src/history-client.mjs';

const generation = 'a'.repeat(64);
const coverage = {chain_id: 'xeris-mainnet-v4', indexed_from: 1, tip: {slot: 47625, hash: 'b'.repeat(64)}, counts: {blocks: 47625, transactions: 16},
  gaps: [], block_shard_size: 1000, list_page_size: 100};
const reply = (value, status = 200) => new Response(JSON.stringify(value), {status,
  headers: {'content-type': 'application/json', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': 'xeris-mainnet-v4'}});
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let value = bytes.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n), text = '';
  while (value > 0n) { text = ALPHABET[Number(value % 58n)] + text; value /= 58n; }
  return '1'.repeat(bytes.findIndex(byte => byte !== 0) === -1 ? bytes.length : bytes.findIndex(byte => byte !== 0)) + text;
}
const ADDRESS = base58(Uint8Array.from({length: 32}, (_, n) => n + 1));
const SIGNATURE = base58(Uint8Array.from({length: 64}, (_, n) => 200 - n));
// The archive's own answer to an identifier it refuses.
const refusal = () => reply({generation: null, coverage: null, error: {code: 'invalid_request', message: 'Invalid identifier.'}}, 400);

test('block 0, block numbers with leading zeros and wrong-length keys are not found, and nothing is asked', async () => {
  const asked = [];
  const client = createHistoryClient('mainnet', {cacheStorage: null, fetchImpl: async path => { asked.push(path); return refusal(); }});
  const notFound = error => error.code === 'NOT_INDEXED';
  for (const slot of [0, '0', '007', '00', '01234']) await assert.rejects(client.record('block', slot), notFound, String(slot));
  await assert.rejects(client.record('transaction', SIGNATURE.slice(0, 60)), notFound);
  await assert.rejects(client.record('transaction', ADDRESS), notFound);
  // 32 to 44 base58 characters that do not make a 32-byte key, a signature, and characters outside base58.
  for (const address of ['1'.repeat(32) + '2', 'z'.repeat(44), SIGNATURE, ADDRESS.slice(0, -1) + '0', ADDRESS.slice(0, -1) + '_'])
    await assert.rejects(client.page('address', null, address), notFound, address);
  assert.deepEqual(asked, []);
});

test('real identifiers still reach the archive, and its refusal of one reads as not found, not as an outage', async () => {
  const asked = [];
  const client = createHistoryClient('mainnet', {cacheStorage: null, fetchImpl: async path => { asked.push(path); return refusal(); }});
  await assert.rejects(client.record('block', 12), error => error.code === 'NOT_INDEXED' && error.status === 400);
  await assert.rejects(client.record('block', 'c'.repeat(64)), error => error.code === 'NOT_INDEXED');
  await assert.rejects(client.record('transaction', SIGNATURE), error => error.code === 'NOT_INDEXED');
  await assert.rejects(client.page('address', null, ADDRESS), error => error.code === 'NOT_INDEXED');
  assert.deepEqual(asked.map(path => path.replace('/.netlify/functions/history', '')),
    ['/block/12', '/block/' + 'c'.repeat(64), '/transaction/' + SIGNATURE, '/address/' + ADDRESS]);
  // A refused page cursor and a refused list are still errors of the archive, not "not found".
  await assert.rejects(client.page('address', 'abc', ADDRESS), error => error.code === 'UNAVAILABLE');
  await assert.rejects(client.page('blocks', 'abc'), error => error.code === 'UNAVAILABLE');
  await assert.rejects(client.readiness().then(value => { if (!value.ready) throw value.error; }), error => error.code === 'UNAVAILABLE');
});

test('a real outage on a record is still an outage', async () => {
  const client = createHistoryClient('mainnet', {cacheStorage: null, fetchImpl: async () => reply({generation, coverage, error: {code: 'archive_unavailable'}}, 503)});
  await assert.rejects(client.record('block', 12), error => error.code === 'UNAVAILABLE');
  await assert.rejects(client.page('address', null, ADDRESS), error => error.code === 'UNAVAILABLE');
});

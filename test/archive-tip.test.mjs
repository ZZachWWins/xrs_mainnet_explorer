// The history client remembers how far the archive said it reaches, so a block newer than that is
// left to the live node instead of being asked for and answered "not found". Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHistoryClient} from '../src/history-client.mjs';

const chain = 'xeris-mainnet-v4', generation = 'a'.repeat(64);
const coverage = (slot, stale = false) => ({chain_id: chain, indexed_from: 1, tip: {slot, hash: 'b'.repeat(64)}, counts: {blocks: slot, transactions: 40},
  gaps: [], list_page_size: 100, block_shard_size: 1000, stale, revision: 3});
const reply = (body, status = 200) => new Response(JSON.stringify(body), {status,
  headers: {'content-type': 'application/json', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': chain}});

test('the archive tip is known from a fresh answer, for a minute, and from a "not found" answer too', async () => {
  let clock = 1_800_000_000_000, tip = 5000, stale = false;
  const asked = [];
  const client = createHistoryClient('mainnet', {cacheStorage: null, now: () => clock, fetchImpl: async path => {
    asked.push(path.replace('/.netlify/functions/history', ''));
    if (path.endsWith('/coverage')) return reply({generation, coverage: coverage(tip, stale), data: null});
    return reply({generation, coverage: coverage(tip, stale), error: {code: 'not_found', message: 'No matching record.'}}, 404);
  }});
  assert.equal(client.archiveTip(), null, 'nothing is known before the first answer');
  assert.equal((await client.readiness()).ready, true);
  assert.equal(client.archiveTip(), 5000);
  clock += 59_000; assert.equal(client.archiveTip(), 5000);
  clock += 2_000; assert.equal(client.archiveTip(), null, 'an old tip is not trusted: the archive has moved on');
  // A record the archive does not hold still says how far it reaches.
  tip = 5060;
  await assert.rejects(client.record('block', 6000), {code: 'NOT_INDEXED'});
  assert.equal(client.archiveTip(), 5060);
  // An answer that says it is out of date teaches nothing.
  clock += 61_000; tip = 5100; stale = true;
  await client.readiness();
  assert.equal(client.archiveTip(), null);
  // Testnet has no archive.
  assert.equal(createHistoryClient('testnet', {cacheStorage: null, fetchImpl: async () => { throw new Error('never asked'); }}).archiveTip(), null);
});

test('a tip that is not known is learnt from one shared coverage read, at most once a minute of its own', async () => {
  let clock = 1_800_000_000_000, mode = 'fresh';
  const asked = [];
  const client = createHistoryClient('mainnet', {cacheStorage: null, now: () => clock, fetchImpl: async path => {
    asked.push(path.replace('/.netlify/functions/history', ''));
    if (mode === 'down') return reply({error: 'down'}, 500);
    return reply({generation, coverage: coverage(5000, mode === 'stale'), data: null});
  }});
  // Three readers at once, and the page's own coverage read: one read.
  const learnt = await Promise.all([client.learnArchiveTip(), client.learnArchiveTip(), client.readiness(), client.learnArchiveTip()]);
  assert.deepEqual([learnt[0], learnt[1], learnt[3]], [5000, 5000, 5000]);
  assert.deepEqual(asked, ['/coverage']);
  // Known: no read.
  assert.equal(await client.learnArchiveTip(), 5000);
  assert.equal(asked.length, 1);
  // Out of date and the archive down: not known, and not asked again within the minute.
  clock += 61_000; mode = 'down';
  assert.equal(await client.learnArchiveTip(), null);
  assert.equal(await client.learnArchiveTip(), null);
  assert.equal(asked.length, 2);
  // A copy that says it is out of date (the stored snapshot) leaves archiveTip() unknown, but the
  // blocks up to the tip it reports are held: it is the floor for a minute, without a read of its own.
  clock += 61_000; mode = 'stale';
  assert.equal(await client.learnArchiveTip(), 5000);
  assert.equal(client.archiveTip(), null);
  assert.equal(asked.length, 3);
  clock += 30_000;
  assert.equal(await client.learnArchiveTip(), 5000);
  assert.equal(asked.length, 3);
  clock += 61_000; mode = 'fresh';
  assert.equal(await client.learnArchiveTip(), 5000);
  // Testnet has no archive and asks nothing.
  assert.equal(await createHistoryClient('testnet', {cacheStorage: null, fetchImpl: async () => { throw new Error('never asked'); }}).learnArchiveTip(), null);
});

test('while the archive answers from its stored snapshot, a block it holds is still asked of it', async () => {
  let clock = 1_800_000_000_000, down = false;
  const asked = [];
  const client = createHistoryClient('mainnet', {cacheStorage: null, now: () => clock, fetchImpl: async path => {
    path = path.replace('/.netlify/functions/history', ''); asked.push(path);
    if (down) return reply({error: 'down'}, 500);
    if (path === '/coverage') return reply({generation, coverage: coverage(5000, true), data: null});
    return reply({generation, coverage: coverage(5000, true), data: {slot: 12, poh_timestamp: 1_790_000_000_000}});
  }});
  // The same rule as the page's block-time reader: the archive is asked only at or below the tip it gives.
  const fromArchive = async slot => { const tip = await client.learnArchiveTip(); return Number.isSafeInteger(tip) && slot <= tip; };
  assert.equal(await fromArchive(12), true, 'a block the snapshot holds is asked of the archive');
  assert.equal(await fromArchive(6000), false, 'a block after the snapshot\'s tip is left to the live node');
  assert.deepEqual(asked, ['/coverage']);
  // Once the minute has passed and the archive is down with nothing kept, nothing is known.
  clock += 61_000; down = true;
  assert.equal(await fromArchive(12), false);
});

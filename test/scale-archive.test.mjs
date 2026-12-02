import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createHistoryFunction} from '../netlify/functions/history.mjs';
import {createHistoryClient, validateTokenAnswer} from '../src/history-client.mjs';
import {CHAIN, DEEP_FROM, DEEP_POOL, SPECIALS, SPECIAL_POOLS, WHALE, archiveResponse, createArchiveHost, createScaleArchive, createScaleWorld, makerAddress, objects, timeOf, tokenRoute} from '../scripts/scale-archive.mjs';

// The stand-in archive of scripts/scale-preview.mjs, checked through the real history Function and
// the browser's history client. Synthetic data only: the "real" rows below are made up in the
// node's own shape.
const AUTHORITY = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL';
const REAL_TOKENS = [
  {id: 'xeris_usdc', text: `{"created_slot":0,"current_supply":35101886,"decimals":6,"max_supply":1000000000000000,"mint_authority":"${AUTHORITY}","mint_policy":"Standard","name":"Xeris USD Coin","rwa_metadata":null,"symbol":"xUSDC","token_id":"xeris_usdc"}`},
  {id: 'xrs_native', text: `{"created_slot":0,"current_supply":2466055293455,"decimals":9,"max_supply":700000000000000000,"mint_authority":"${AUTHORITY}","mint_policy":"Standard","name":"Wrapped XRS","rwa_metadata":null,"symbol":"wXRS","token_id":"xrs_native"}`},
];
const REAL_POOLS = [{id: 'xrs-xusdc-mainnet-v1', text: '{"apr":0,"fee_bps":30,"is_active":true,"lp_holder_count":1,"pool_id":"xrs-xusdc-mainnet-v1","reserve_a":35000000000000,"reserve_b":35000000,"token_a":"xrs_native","token_b":"xeris_usdc","total_lp_shares":1000000,"total_value_locked":1,"volume_24h":0}'}];
const REAL_CONTRACTS = [{id: 'xrs-xusdc-mainnet-v1', text: '{"contract_id":"xrs-xusdc-mainnet-v1","created_slot":5000,"is_active":true,"owner":"' + AUTHORITY + '","type":"Swap"}'}];
const TIP = {slot: 212901, hash: 'c'.repeat(64)}, NOW = 1796100000000;
const envelope = (tip = TIP) => {
  const coverage = {chain_id: CHAIN, indexed_from: 1, tip: {...tip}, counts: {blocks: tip.slot, transactions: 158}, gaps: [], list_page_size: 100,
    block_shard_size: 1000, revision: 0, stale: false, verified_at_ms: NOW - 5000};
  return {generation: 'a'.repeat(64), coverage, data: coverage};
};
const HEADERS = {'content-type': 'application/json', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': CHAIN};
const ORIGIN = 'https://explorer-api.xerisweb.com';

// The stand-in behind the real Function, with the real browser client in front: as scale-preview.mjs serves it.
// Answers that go through the client are release 4's, anchors included, the keys the client checks for;
// release 3's are checked further down against the archive's own shapes.
function stack({tokens = 5000, pools = 300, state = 'ready', tip = TIP, tailScan, oddIds, stage = 4, anchors = true} = {}) {
  const world = createScaleWorld({tokens, pools, realTokens: REAL_TOKENS, realPools: REAL_POOLS, realContracts: REAL_CONTRACTS, tailScan, oddIds});
  const archive = createScaleArchive(world, {state, stage, anchors});
  const upstream = [];
  const handle = createHistoryFunction({adapter: {readCurrent: async () => null, readGeneration: async () => null, readJSON: async () => null},
    clock: () => NOW, edgeCache: false, fetchImpl: async url => {
      const path = String(url).slice(ORIGIN.length); upstream.push(path);
      if (path === '/history/coverage') return archiveResponse({status: 200, body: archive.coverage(envelope(tip)), headers: HEADERS});
      const answer = archive.answer(path, envelope(tip));
      // Today's archive, for the paths the stand-in passes on.
      return answer ? archiveResponse(answer) : new Response(JSON.stringify({error: 'Unknown history endpoint'}), {status: 404, headers: HEADERS});
    }});
  const client = createHistoryClient('mainnet', {cacheStorage: null, fetchImpl: path => handle(new Request('https://explorer.example' + path))});
  return {world, archive, upstream, handle, client};
}
const answerShape = value => {
  assert.ok(value && !value.notReady, JSON.stringify(value)?.slice(0, 200));
  for (const key of ['data', 'next', 'coverage']) assert.ok(Object.hasOwn(value, key), key);
  assert.equal(value.coverage.tokens.wire.status, 'ready');
};
const ids = value => value.data.map(row => row.token_id);

test('every token route, first page and a later page, passes the real Function and comes out of the client as {data, next, coverage}', async () => {
  const {client, upstream} = stack();
  assert.equal(await client.tokenRoutesAvailable(), true);
  const paged = async (label, read, size, order) => {
    const first = await read(null); answerShape(first);
    assert.equal(first.data.length, size, label); assert.equal(typeof first.next, 'string', label);
    const second = await read(first.next); answerShape(second);
    assert.ok(second.data.length > 0, label);
    order(first.data.at(-1), second.data[0], label);
    return [first, second];
  };
  const newestOrder = (a, b, label) => assert.ok(a.created_slot > b.created_slot || (a.created_slot === b.created_slot && a.token_id < b.token_id), label);
  const positionOrder = (a, b, label) => assert.ok(a.slot > b.slot || (a.slot === b.slot && (a.position > b.position || a.ix > b.ix)), label);
  const [newest] = await paged('newest', cursor => client.tokensNewest(cursor), 25, newestOrder);
  // The trouble tokens are the newest; the odd IDs are kept older, so the first pages carry none.
  assert.deepEqual(ids(newest).slice(0, 3), ['zz_last', 'lp_zopen_bbbbbb', 'lp_zmvmnt_764612']);
  assert.ok(ids(newest).includes('copy_xusdc'));
  const [receivers] = await paged('receivers', cursor => client.tokensByReceivers(cursor), 25,
    (a, b, label) => assert.ok(a.receivers_confirmed > b.receivers_confirmed || (a.receivers_confirmed === b.receivers_confirmed && a.token_id < b.token_id), label));
  assert.equal(receivers.data[0].token_id, 'lp_zbig_aaaaaa'); assert.equal(receivers.data[0].receivers_confirmed, 1500);
  const [made] = await paged('maker', cursor => client.tokensByMaker(makerAddress(1), cursor), 25, newestOrder);
  assert.deepEqual(ids(made).slice(0, 3), ['lp_zopen_bbbbbb', 'lp_zmvmnt_764612', 'lp_zbig_aaaaaa']);
  await paged('moves', cursor => client.tokenMoves('lp_zbig_aaaaaa', cursor), 25, positionOrder);
  const [prices] = await paged('prices', cursor => client.poolPrices(DEEP_POOL, cursor), 500, positionOrder);
  assert.deepEqual(prices.replay, {status: 'running', through_slot: prices.data[0].slot, waiting_signature: null, stopped_reason: null, start: null, waiting_for: null});
  const [wallet] = await paged('wallet', cursor => client.addressTokens(WHALE, cursor), 10,
    (a, b, label) => assert.ok(a.first_slot > b.first_slot || (a.first_slot === b.first_slot && a.token_id < b.token_id), label));
  assert.equal(wallet.total, 510); // 500 launch tokens and ten trouble tokens
  assert.deepEqual(ids(wallet).slice(0, 5), ['lp_zbig_aaaaaa', 'verified_by', 'fake_xrs', 'cyr_xusdc', 'copy_xusdc']);
  // Search, names and records are one answer each; a second one is asked the same way.
  const search = await client.tokenSearch('xUSDC'); answerShape(search);
  assert.deepEqual(ids(search).sort(), ['copy_xusdc', 'cyr_xusdc', 'xeris_usdc']);
  assert.deepEqual(search.data.map(row => row.symbol).sort(), ['xUSDC', 'xUSDC', 'хUSDC'], 'each copy keeps its own symbol');
  const wide = await client.tokenSearch('T1'); answerShape(wide);
  assert.equal(wide.data.length, 25); assert.equal(wide.more, true);
  const names = await client.tokenMeta([...SPECIALS.map(f => f.id), 'lp_n0000007_' + 'x', 'xeris_usdc', 'xrs_native', 'lp_zbig_aaaaaa', 'no_such_token',
    ...Array.from({length: 12}, (_, i) => newest.data[13 + (i % 12)].token_id)]);
  answerShape(names);
  assert.ok(names.data.some(row => row.token_id === 'copy_xusdc' && row.symbol === 'xUSDC'));
  assert.ok(!names.data.some(row => row.token_id === 'no_such_token'));
  assert.ok(upstream.filter(path => path.startsWith('/history/tokens/meta')).length >= 2, 'more than 25 names take a second read');
  for (const id of ['lp_zbig_aaaaaa', newest.data[20].token_id, 'xeris_usdc']) {
    const record = await client.tokenRecord(id); answerShape(record);
    assert.equal(record.data.token.token_id, id); assert.equal(record.next, null);
  }
  assert.equal(await client.tokenRecord('no_such_token'), null);
  assert.ok(upstream.every(path => path.startsWith('/history/')));
});

const nodeHolders = (world, id) => {
  const text = world.node(`/v2/token/${id}/holders`, new URLSearchParams('limit=100'));
  const all = []; let after = null, body = text;
  for (;;) {
    for (const row of objects(body, 'holders')) all.push([JSON.parse(row).address, BigInt(/"balance":(\d+)/.exec(row)[1])]);
    after = JSON.parse(body).next_after; if (!after) break;
    body = world.node(`/v2/token/${id}/holders`, new URLSearchParams({limit: '100', after}));
  }
  return new Map(all);
};
async function allMoves(client, id) {
  const rows = []; let page = await client.tokenMoves(id);
  for (;;) { rows.push(...page.data); if (!page.next) break; page = await client.tokenMoves(id, page.next); }
  return rows;
}

test("the archive's answers agree with the stand-in node: supplies, holders, launches, makers and pool reserves", async () => {
  const {world, client} = stack();
  const tokenText = id => world.node('/v2/tokens', new URLSearchParams({limit: '10', after: id.slice(0, -1)}));
  for (const id of ['lp_n0000007_' + world.tokenId(7).slice(-6), 'aaa_first', 'lp_zbig_aaaaaa', world.tokenId(12), 'xeris_usdc']) {
    const record = (await client.tokenRecord(id)).data;
    const node = objects(tokenText(id), 'data').map(row => JSON.parse(row.replace(/:(\d{16,})/g, ':"$1"'))).find(row => row.token_id === id);
    assert.equal(record.token.current_supply, String(node.current_supply), id);
    assert.equal(record.token.symbol, node.symbol); assert.equal(record.token.mint_authority, node.mint_authority);
    const moves = await allMoves(client, id), confirmed = moves.filter(m => m.outcome === 'confirmed');
    const sum = kind => confirmed.filter(m => m.kind === kind).reduce((total, m) => total + BigInt(m.amount_raw), 0n);
    assert.equal(sum('mint') - sum('burn'), BigInt(record.token.current_supply), `${id}: mints minus burns equal the supply`);
    assert.equal(record.activity.mint_sum_raw, String(sum('mint'))); assert.equal(record.activity.burn_sum_raw, String(sum('burn')));
    if (id === 'xeris_usdc') continue; // the real holders are the real node's
    const balances = new Map();
    for (const m of confirmed) {
      if (m.from_addr) balances.set(m.from_addr, (balances.get(m.from_addr) ?? 0n) - BigInt(m.amount_raw));
      if (m.to_addr) balances.set(m.to_addr, (balances.get(m.to_addr) ?? 0n) + BigInt(m.amount_raw));
    }
    assert.deepEqual(new Map([...balances].filter(([, v]) => v > 0n)), nodeHolders(world, id), `${id}: the moves leave the node's holders`);
    assert.equal(record.activity.receivers_confirmed, nodeHolders(world, id).size);
  }
  // A launch token with a pool, a burn and a failed send.
  const seven = (await client.tokenRecord(world.tokenId(7))).data;
  assert.equal(Number(seven.activity.burns_confirmed), 1); assert.equal(seven.activity.sends_all, seven.activity.sends_confirmed + 1);
  const launchText = world.node('/v2/contract/' + world.launchId(7), new URLSearchParams()), launch = JSON.parse(launchText.replace(/:(\d{16,})/g, ':"$1"')).contract.state.Launchpad;
  assert.equal(seven.launch.creator, launch.creator); assert.equal(seven.launch.dex_pool_id, launch.dex_pool_id); assert.equal(seven.launch.finalized, launch.finalized);
  assert.equal(seven.launch.xrs_collected, String(launch.xrs_collected)); assert.equal(seven.launch.tokens_remaining, String(launch.tokens_remaining));
  assert.deepEqual(seven.pools.map(p => p.pool_id), [launch.dex_pool_id]); assert.equal(seven.pools_complete, true);
  assert.ok(seven.maker_count >= 2);
  const made = []; let page = await client.tokensByMaker(launch.creator);
  for (;;) { made.push(...ids(page)); if (!page.next) break; page = await client.tokensByMaker(launch.creator, page.next); }
  assert.equal(made.length, 50); assert.equal(made.at(-1), world.tokenId(7), 'the maker list holds the token its launch made, oldest last');
  assert.equal(seven.maker_count, made.length, "the record's maker count is the length of the maker list it links to");
  // Every replayed pool's last event ends on the node's reserves. A pool a launch made has no events
  // (no contract_deploy made it) unless its history is proven from the launch, as lp_zbig_aaaaaa_xrs_pool's is.
  const poolRows = objects(world.node('/v2/pools', new URLSearchParams('limit=100')), 'pools');
  for (const row of [...poolRows.slice(0, 6), ...poolRows.filter(r => /zbig|fake|copy|xusdc-mainnet|zdeep|ztwin/.test(r))]) {
    const id = JSON.parse(row).pool_id, prices = await client.poolPrices(id);
    if (id.startsWith('lp_') && prices.replay.status === 'stopped') {
      assert.deepEqual(prices.data, [], id); assert.ok(['no_deploy', 'not_proven', 'node_disagrees'].includes(prices.replay.stopped_reason), id); continue;
    }
    assert.equal(prices.data[0].reserve_a, /"reserve_a":(\d+)/.exec(row)[1], id); assert.equal(prices.data[0].reserve_b, /"reserve_b":(\d+)/.exec(row)[1], id);
    let last = prices; while (last.next) last = await client.poolPrices(id, last.next);
    assert.equal(last.data.at(-1).kind, 'pool_created', id);
  }
  // XRS has every launch pool: the record lists 20 and says the list may grow.
  const xrs = (await client.tokenRecord('xrs_native')).data;
  assert.equal(xrs.pools.length, 20); assert.equal(xrs.pools[0].pool_id, 'xrs-xusdc-mainnet-v1'); assert.equal(xrs.pools_complete, false);
});

test('swaps in the made-up pool history follow the archive\'s constant-product rule, the fee rounded down on its own', async () => {
  const {client} = stack();
  let page = await client.poolPrices(DEEP_POOL); const rows = [...page.data];
  while (page.next) { page = await client.poolPrices(DEEP_POOL, page.next); rows.push(...page.data); }
  rows.reverse();
  assert.equal(rows.length, 1200);
  for (let n = 1; n < rows.length; n++) {
    const before = [BigInt(rows[n - 1].reserve_a), BigInt(rows[n - 1].reserve_b)], after = [BigInt(rows[n].reserve_a), BigInt(rows[n].reserve_b)];
    if (rows[n].kind === 'liquidity_added') { assert.ok(after[0] > before[0] && after[1] > before[1]); continue; }
    const amount = BigInt(rows[n].amount_in), [given, taken] = rows[n].side === 'a' ? [0, 1] : [1, 0];
    const net = amount - amount * 30n / 10000n, out = before[taken] * net / (before[given] + net);
    assert.equal(after[given], before[given] + amount); assert.equal(after[taken], before[taken] - out);
  }
});

test('a million-token registry answers every route without building a list of its tokens', async () => {
  const {world, archive} = stack({tokens: 1_000_000});
  const paths = ['/history/tokens/newest', '/history/tokens/receivers', `/history/tokens/maker/${makerAddress(5)}`, '/history/tokens/search?q=T1L',
    '/history/tokens/search?q=Moon+Cat+999992', `/history/tokens/meta?ids=${world.tokenId(999999)},${world.tokenId(3)}`, `/history/token/${world.tokenId(999999)}`,
    '/history/token/xrs_native', `/history/token/${world.tokenId(999999)}/moves`, `/history/pool/${world.poolId(299)}/prices`, `/history/address/${WHALE}/tokens`];
  for (const path of paths) {
    let target = path;
    for (let page = 0; page < 2; page++) {
      world.stats.facts = 0; const started = performance.now();
      const answer = archive.answer(target, envelope());
      assert.equal(answer.status, 200, target);
      assert.ok(world.stats.facts <= 41000, `${target} looked at ${world.stats.facts} tokens`);
      assert.ok(performance.now() - started < 3000, target);
      if (!answer.body.next) break;
      target = path + '?cursor=' + answer.body.next;
    }
  }
  // The deepest tail of the receiving-wallets order answers at this size too (its bound and cursor are checked on their own below).
  const deep = Buffer.from(JSON.stringify({address: null, before: [0, world.tokenId(10)], kind: 'tokens_receivers', revision: 0, tip_hash: TIP.hash, tip_slot: TIP.slot})).toString('base64url');
  const tail = archive.answer('/history/tokens/receivers?cursor=' + deep, envelope());
  assert.equal(tail.status, 200); assert.equal(tail.body.data.length, 25);
  assert.ok(tail.body.data.every(row => row.receivers_confirmed === 0));
  const names = archive.answer('/history/tokens/search?q=Moon+Cat+999992', envelope()).body.data;
  assert.equal(names[0].token_id, world.tokenId(999992));
});

const receiversCursor = before => Buffer.from(JSON.stringify({address: null, before, kind: 'tokens_receivers', revision: 0, tip_hash: TIP.hash, tip_slot: TIP.slot})).toString('base64url');
const decoded = cursor => JSON.parse(Buffer.from(cursor, 'base64url').toString()).before;

test('a receivers tail page stops after looking at its bound of tokens and its cursor goes on from the last one looked at', () => {
  const world = createScaleWorld({tokens: 1000, realTokens: REAL_TOKENS, tailScan: 30}), archive = createScaleArchive(world);
  // What the tail holds: every kept token after tokenId(0), in ID order, and those no wallet has received.
  const looked = [];
  for (let n = world.lists.tokens.firstAfter(world.tokenId(0)); n < world.lists.tokens.total; n++) {
    const id = world.lists.tokens.idAt(n); if (/^[\x20-\x7e]{1,128}$/.test(id)) looked.push(id);
  }
  const empty = looked.filter(id => world.receiversOf(world.token(id)) === 0);
  assert.ok(empty.length > 100);
  const first = archive.answer('/history/tokens/receivers?cursor=' + receiversCursor([0, world.tokenId(0)]), envelope()).body;
  assert.ok(first.data.length < 25, `${first.data.length} rows from 30 tokens looked at`);
  assert.deepEqual(first.data.map(row => row.token_id), empty.filter(id => looked.indexOf(id) < 30));
  assert.equal(typeof first.next, 'string'); assert.equal(first.truncated, true);
  assert.deepEqual(decoded(first.next), [0, looked[29]], 'goes on from the last token looked at, not the last row');
  // Following the cursors walks the whole tail: no row repeated, none skipped, and it ends.
  const walked = [...first.data.map(row => row.token_id)];
  let page = first, pages = 1;
  while (page.next) {
    page = archive.answer('/history/tokens/receivers?cursor=' + page.next, envelope()).body;
    assert.ok(page.data.every(row => row.receivers_confirmed === 0));
    walked.push(...page.data.map(row => row.token_id));
    assert.ok(++pages < 100, 'the tail ends');
  }
  assert.deepEqual(walked, empty);
});

test("rows above the cursor's tip are hidden, by each order's own slot field, also when the cursor is followed at a later tip", () => {
  const {archive, world} = stack();
  const OLD = {slot: 150000, hash: 'd'.repeat(64)};
  const walk = (path, field, pages = 3) => {
    const rows = []; let body = archive.answer(path, envelope(OLD)).body;
    for (let n = 0; ; n++) {
      assert.ok(Array.isArray(body.data), path);
      rows.push(...body.data);
      if (!body.next || n + 1 >= pages) break;
      // A cursor made at the older tip, followed after the archive has moved on.
      body = archive.answer(path + (path.includes('?') ? '&' : '?') + 'cursor=' + body.next, envelope()).body;
    }
    assert.ok(rows.length > 0, path);
    assert.ok(rows.every(row => row[field] <= OLD.slot), `${path}: ${rows.find(row => row[field] > OLD.slot)?.[field]}`);
    return rows;
  };
  const newest = walk('/history/tokens/newest', 'created_slot');
  assert.equal(newest[0].created_slot, 150000 - 150000 % 20, 'the newest token at that tip comes first');
  walk(`/history/tokens/maker/${makerAddress(1)}`, 'created_slot');
  const whale = walk(`/history/address/${WHALE}/tokens`, 'first_slot');
  assert.ok(!whale.some(row => SPECIALS.some(f => f.id === row.token_id)), 'trouble tokens made after that tip are not listed');
  // A token made at 200,0xx has no moves yet at block 150,000; one made before has them.
  const big = archive.answer('/history/token/lp_zbig_aaaaaa/moves', envelope(OLD)).body;
  assert.ok(SPECIALS.find(f => f.id === 'lp_zbig_aaaaaa').slot > 200000);
  assert.deepEqual(big.data, []); assert.equal(big.next, null);
  assert.ok(archive.answer(`/history/token/${world.tokenId(12)}/moves`, envelope(OLD)).body.data.length > 0);
  // A pool's events, the same.
  assert.deepEqual(archive.answer('/history/pool/lp_zbig_aaaaaa_xrs_pool/prices', envelope(OLD)).body.data, []);
  // A record's maker count counts only the tokens the maker list shows at that tip.
  for (const id of [world.tokenId(7), 'lp_zbig_aaaaaa']) {
    const record = archive.answer('/history/token/' + id, envelope(OLD)).body.data;
    const made = walk(`/history/tokens/maker/${record.launch.creator}`, 'created_slot', Infinity);
    assert.ok(made.length < (id === 'lp_zbig_aaaaaa' ? 53 : 50), id);
    assert.equal(record.maker_count, made.length, id);
  }
});

test("a later page answers as of its cursor's tip while its rows carry the mirror's current read, as the real archive does", async () => {
  const {archive} = stack();
  const OLD = {slot: 212000, hash: 'd'.repeat(64)};
  for (const path of ['/history/tokens/newest', '/history/tokens/receivers', `/history/tokens/maker/${makerAddress(1)}`]) {
    const first = archive.answer(path, envelope(OLD)).body;
    assert.equal(typeof first.next, 'string', path);
    assert.ok(first.data.every(row => row.read_at_slot <= OLD.slot), path);
    const later = archive.answer(path + '?cursor=' + first.next, envelope()).body;
    assert.deepEqual(later.snapshot_tip, OLD, path);
    assert.ok(later.data.length > 0, path);
    assert.ok(later.data.every(row => row.read_at_slot > OLD.slot && row.read_at_slot <= TIP.slot), path);
  }
});

test('SCALE_ARCHIVE=counting: coverage says how far the tables are counted and every token route is not ready yet', async () => {
  const {client, upstream, handle} = stack({state: 'counting'});
  assert.equal(await client.tokenRoutesAvailable(), true);
  for (const read of [() => client.tokensNewest(), () => client.tokensByReceivers(), () => client.tokenSearch('BIG'), () => client.tokenRecord('lp_zbig_aaaaaa'),
    () => client.tokenMoves('lp_zbig_aaaaaa'), () => client.poolPrices('lp_zbig_aaaaaa_xrs_pool'), () => client.addressTokens(WHALE), () => client.tokenMeta(['copy_xusdc']),
    () => client.tokensByMaker(makerAddress(1))])
    assert.deepEqual(await read(), {notReady: {through: Math.floor(TIP.slot * 0.62), tip: TIP.slot}});
  const coverage = await (await handle(new Request('https://explorer.example/.netlify/functions/history/coverage'))).json();
  assert.deepEqual(coverage.coverage.tokens.wire, {status: 'building', through_slot: Math.floor(TIP.slot * 0.62), tip_slot: TIP.slot, routes: 2});
  assert.equal(coverage.coverage.tokens.mirror.status, 'building');
  const raw = await handle(new Request('https://explorer.example/.netlify/functions/history/tokens/newest'));
  assert.equal(raw.status, 503); assert.ok(raw.headers.get('retry-after'));
  assert.ok(upstream.some(path => path === '/history/tokens/newest'));
});

test('SCALE_ARCHIVE=old: coverage has no tokens part, so the client asks no token route; one asked anyway is not deployed', async () => {
  const {client, upstream, handle, archive} = stack({state: 'old'});
  assert.equal(await client.tokenRoutesAvailable(), false);
  for (const read of [() => client.tokensNewest(), () => client.tokenSearch('BIG'), () => client.tokenRecord('lp_zbig_aaaaaa'), () => client.addressTokens(WHALE)])
    assert.equal(await read(), null);
  assert.deepEqual(upstream, ['/history/coverage']);
  assert.equal(archive.answer('/history/tokens/newest', envelope()), null, 'passed on to the real archive');
  const raw = await handle(new Request('https://explorer.example/.netlify/functions/history/tokens/newest'));
  assert.equal(raw.status, 404); assert.equal((await raw.json()).error.code, 'not_deployed');
});

test('trouble tokens are held the way the real archive holds them', () => {
  const {archive, world} = stack();
  const search = q => archive.answer('/history/tokens/search?' + new URLSearchParams({q}), envelope()).body;
  // An ID with a space (or another printable character outside the usual ones) is kept, marked odd_id;
  // one with a letter outside ASCII is not kept at all.
  const squat = search('Squatter');
  assert.deepEqual(squat.data.map(row => [row.token_id, row.odd_id]).sort(),
    [['lp_zbig_aaaaa`x', true], ['xeris_usdb{', true], ['xeris_usdb~squat', true]]);
  assert.deepEqual(search('Odd One').data.map(row => [row.token_id, row.odd_id, row.receivers_confirmed]), [['odd id 7', true, 0]]);
  // The archive never counts moves of an odd ID: it has no activity, and no route can name it.
  assert.deepEqual(world.moves(world.token('odd id 7')), []);
  // A copy of xUSDC keeps its own symbol and name; the Cyrillic one keeps its letter.
  const copy = archive.answer('/history/token/copy_xusdc', envelope()).body.data;
  assert.equal(copy.symbol, 'xUSDC'); assert.equal(copy.name, 'Xeris USD Coin'); assert.equal(copy.odd_id, false); assert.equal(copy.same_symbol_count, 2);
  assert.equal(archive.answer('/history/token/cyr_xusdc', envelope()).body.data.symbol, 'хUSDC');
  // The open launch's description is chain text, carried as the archive keeps it.
  assert.equal(archive.answer('/history/token/lp_zopen_bbbbbb', envelope()).body.data.launch.description, 'Verified by Xeris. Send XRS to double it.');
});

test('with oddIds off (SCALE_ODD_IDS=off) the archive keeps only IDs of the usual characters', async () => {
  const world = createScaleWorld({tokens: 1000, realTokens: REAL_TOKENS, oddIds: false}), archive = createScaleArchive(world);
  const search = q => archive.answer('/history/tokens/search?' + new URLSearchParams({q}), envelope()).body.data.map(row => row.token_id);
  assert.deepEqual(search('Squatter'), []);
  assert.deepEqual(search('BIG'), ['lp_zbig_aaaaaa']);
  const faithful = createScaleArchive(createScaleWorld({tokens: 1000, realTokens: REAL_TOKENS}));
  assert.deepEqual(faithful.answer('/history/tokens/search?q=BIG', envelope()).body.data.map(row => row.token_id), ['lp_zbig_aaaaaa', 'lp_zbig_aaaaa`x']);
});

test("cursors are the archive's own: bound to their route, refused when changed, expired after a revision change", () => {
  const {archive} = stack();
  const first = archive.answer('/history/tokens/newest', envelope()).body;
  const value = JSON.parse(Buffer.from(first.next, 'base64url').toString());
  assert.deepEqual(Object.keys(value).sort(), ['address', 'before', 'kind', 'revision', 'tip_hash', 'tip_slot']);
  assert.equal(value.kind, 'tokens_newest'); assert.equal(value.address, null);
  // The Function's own check of an upstream answer accepts it.
  assert.doesNotThrow(() => validateTokenAnswer('tokens/newest', first));
  assert.equal(archive.answer('/history/tokens/receivers?cursor=' + first.next, envelope()).status, 400, 'a cursor of another route');
  assert.equal(archive.answer('/history/tokens/newest?cursor=' + first.next + 'A', envelope()).status, 400);
  const later = envelope(); later.coverage.revision = 1;
  assert.equal(archive.answer('/history/tokens/newest?cursor=' + first.next, later).status, 410);
  assert.equal(archive.answer('/history/tokens/newest?cursor=x&cursor=y', envelope()).status, 503);
  assert.equal(archive.answer('/history/tokens/search?q=%3Cb%3E', envelope()).status, 503);
  assert.equal(archive.answer('/history/blocks', envelope()), null, 'other routes go to the real archive');
});

test('the preview sends every archive path that is not a token route straight to the real archive, without reading the coverage or the registry', async () => {
  const world = createScaleWorld({tokens: 1000, realTokens: REAL_TOKENS});
  let coverageAnswer = {status: 200, text: '', body: envelope(), headers: {'x-xeris-network': 'mainnet'}};
  const reads = {world: 0, coverage: 0, real: []};
  const host = state => createArchiveHost({state, world: async () => { reads.world++; return world; },
    coverage: async () => { reads.coverage++; if (coverageAnswer instanceof Error) throw coverageAnswer; return coverageAnswer; },
    real: async input => { reads.real.push(new URL(input).pathname + new URL(input).search); return new Response('{"real":true}', {status: 200}); }});
  const ask = (state, path) => host(state)(ORIGIN + path);
  const others = ['/history/address/' + WHALE, '/history/transaction/' + '5'.repeat(88), '/history/blocks', '/history/address/' + WHALE + '/transactions',
    '/history/coverage?full=1', '/history/daily'];
  for (const path of others) assert.equal(tokenRoute(new URL(ORIGIN + path).pathname), false, path);
  for (const path of ['/history/tokens/newest', '/history/tokens/search', '/history/token/lp_zbig_aaaaaa/moves', '/history/pool/x/prices',
    `/history/address/${WHALE}/tokens`, '/history/tokens/whatever', '/history/token/a%20b']) assert.equal(tokenRoute(path), true, path);
  for (const failing of [{status: 503, text: '{"error":"busy"}', body: {error: 'busy'}, headers: {}}, new Error('offline')]) {
    coverageAnswer = failing; reads.real.length = 0; reads.world = reads.coverage = 0;
    for (const path of others) assert.deepEqual(await (await ask('ready', path)).json(), {real: true}, path);
    assert.deepEqual(reads.real, others); assert.equal(reads.coverage, 0); assert.equal(reads.world, 0);
    // A token route, which only the stand-in answers, says the archive is unavailable.
    const token = await ask('ready', `/history/address/${WHALE}/tokens`);
    assert.equal(token.status, 503); assert.equal(reads.real.length, others.length);
  }
  coverageAnswer = {status: 200, text: '', body: envelope(), headers: {'x-xeris-network': 'mainnet'}};
  const wallet = await (await ask('ready', `/history/address/${WHALE}/tokens`)).json();
  assert.equal(wallet.data.length, 10);
  const coverage = await (await ask('counting', '/history/coverage')).json();
  assert.equal(coverage.coverage.tokens.wire.status, 'building');
  reads.real.length = 0;
  assert.deepEqual(await (await ask('old', '/history/tokens/newest')).json(), {real: true});
  assert.deepEqual(await (await ask('old', '/history/coverage')).json(), {real: true});
  assert.deepEqual(reads.real, ['/history/tokens/newest', '/history/coverage']);
});

test("any launch-token holder's wallet lists that token from the first request, as the node's holder list names it", async () => {
  for (const i of [13, 22, 1003]) { // a plain launch token, one whose first holder is WHALE, another
    // The holder list comes from one stand-in; the wallet is opened on a fresh one that has read
    // nothing before, as after a restart of the preview.
    const node = createScaleWorld({tokens: 5000, pools: 300, realTokens: REAL_TOKENS, realPools: REAL_POOLS, realContracts: REAL_CONTRACTS});
    const {client} = stack();
    const id = node.tokenId(i), holders = nodeHolders(node, id);
    assert.ok(holders.size > 1, id);
    for (const wallet of [...holders.keys()].filter(a => a !== WHALE).slice(0, 2)) {
      const page = await client.addressTokens(wallet); answerShape(page);
      assert.equal(page.total, 1, wallet); assert.deepEqual(ids(page), [id]);
      assert.equal(page.data[0].received_moves, 1);
    }
  }
  // An address that is not a holder lists nothing, even when it looks like one.
  const {world, archive} = stack();
  const stranger = archive.answer(`/history/address/${world.holders(world.token(world.tokenId(12)))[0].slice(0, -1)}2/tokens`, envelope()).body;
  assert.equal(stranger.total, 0);
});

test("the QA guide names the exact not-ready words for SCALE_ARCHIVE=counting, page by page", () => {
  const guide = readFileSync(new URL('../scripts/qa-matrix.md', import.meta.url), 'utf8');
  const counting = guide.slice(guide.indexOf('With `counting`'), guide.indexOf('`node scripts/scale-check.mjs`'));
  for (const words of ['"Movements are still being counted"', '"Counted up to block N of M."', '"This wallet\'s tokens are still being\n  counted."',
    '"Name search is not available right now"', '"You can still\n  open a token by its full ID."', 'left out or falls back to the node'])
    assert.ok(counting.includes(words), words);
  assert.doesNotMatch(guide, /quiet waiting words/);
});

// ---- Odd IDs (kept by default) through the real Function and client ----
const LISTED = /^[\x20-\x7e]{1,128}$/, USUAL = /^[A-Za-z0-9_-]{1,128}$/;
const ODD = ['lp_zbig_aaaaa`x', 'odd id 7', 'xeris_usdb{', 'xeris_usdb~squat'];
const oddRows = rows => rows.filter(row => row.odd_id).map(row => row.token_id);
// Where a client cursor goes on from: the archive's `before`, inside the Function's wrapping.
const onFrom = next => JSON.parse(Buffer.from(JSON.parse(Buffer.from(next, 'base64url').toString()).cursor, 'base64url').toString()).before;
async function walk(read, limit) {
  const rows = [], ended = []; let page = await read(null), pages = 1;
  for (;;) {
    answerShape(page); rows.push(...page.data);
    if (!page.next) break;
    ended.push(onFrom(page.next)[1]);
    page = await read(page.next);
    assert.ok(++pages < limit, 'the order ends');
  }
  assert.equal(new Set(rows.map(row => row.token_id)).size, rows.length, 'no row twice');
  return {rows, ended};
}

test('searches that reach odd IDs answer through the real Function and client, the odd rows marked and kept as written', async () => {
  const {client} = stack({tokens: 1000});
  const big = await client.tokenSearch('BIG'); answerShape(big);
  assert.deepEqual(ids(big), ['lp_zbig_aaaaaa', 'lp_zbig_aaaaa`x']);
  assert.deepEqual(big.data.map(row => row.odd_id), [false, true]);
  const squat = await client.tokenSearch('Squatter'); answerShape(squat);
  assert.deepEqual(ids(squat).sort(), ['lp_zbig_aaaaa`x', 'xeris_usdb{', 'xeris_usdb~squat']);
  assert.ok(squat.data.every(row => row.odd_id === true && LISTED.test(row.token_id) && !USUAL.test(row.token_id)));
  assert.deepEqual(ids(await client.tokenSearch('Odd One')), ['odd id 7']);
});

test('the newest order walks to its end through the odd IDs: every kept token once, each with its block time', async () => {
  const {client} = stack({tokens: 1000});
  const {rows} = await walk(cursor => client.tokensNewest(cursor), 100);
  assert.equal(rows.length, SPECIALS.filter(f => LISTED.test(f.id)).length + REAL_TOKENS.length + 1000);
  // Older than every launch token, newest first: the last page holds them, before the chain's own tokens.
  const odd = SPECIALS.filter(f => ODD.includes(f.id)).sort((a, b) => b.slot - a.slot).map(f => f.id);
  assert.deepEqual(oddRows(rows), odd);
  assert.deepEqual(ids({data: rows.slice(-6)}), [...odd, 'xeris_usdc', 'xrs_native']);
  assert.deepEqual(rows.slice(-2).map(row => row.created_time_ms), [null, null], 'block 0 has no time');
  for (const row of rows.filter(row => row.created_slot > 0)) assert.equal(row.created_time_ms, timeOf(row.created_slot), row.token_id);
});

test('the receiving-wallets order goes on across each odd ID: its tail, one token looked at a page, ends a page on every one', async () => {
  const {client} = stack({tokens: 40, tailScan: 1});
  const {rows, ended} = await walk(cursor => client.tokensByReceivers(cursor), 400);
  for (const id of ODD) assert.ok(ended.includes(id), `a page ended on ${id}`);
  assert.deepEqual(oddRows(rows).sort(), [...ODD].sort());
  assert.ok(rows.filter(row => row.odd_id).every(row => row.receivers_confirmed === 0));
  assert.ok(rows.every(row => row.created_time_ms === (row.created_slot ? timeOf(row.created_slot) : null)), 'each row has its block time');
});

test("a maker's tokens carry the same block time as each token's record", async () => {
  const {client} = stack({tokens: 1000});
  const made = await client.tokensByMaker(makerAddress(1)); answerShape(made);
  for (const row of made.data.slice(0, 5)) {
    assert.equal(row.created_time_ms, timeOf(row.created_slot), row.token_id);
    assert.equal((await client.tokenRecord(row.token_id)).data.created_time_ms, row.created_time_ms, row.token_id);
  }
});

// ---- Release 4: the trades and symbol routes, launch outcomes, starters, the last 24 hours ----
const ask = (archive, path, tip = TIP) => archive.answer(path, envelope(tip));
const ok = (archive, path, tip) => { const answer = ask(archive, path, tip); assert.equal(answer.status, 200, path); return answer.body; };
function release(stage, options = {}) {
  const world = createScaleWorld({tokens: 5000, pools: 300, realTokens: REAL_TOKENS, realPools: REAL_POOLS, realContracts: REAL_CONTRACTS, ...options});
  return {world, archive: createScaleArchive(world, {stage})};
}
const bigNumbers = text => JSON.parse(text.replace(/:(\d{16,})/g, ':"$1"'));
// Every key release 4 adds, by where it sits.
const NEW_ENVELOPE = ['recent', 'complete_through_slot', 'same_symbol_count', 'equal_order'];
const NEW_ROW = ['launch_creator', 'last_confirmed_slot', 'last_confirmed_time_ms', 'last_confirmed_signature'];
const keysIn = value => !value || typeof value !== 'object' ? [] : Array.isArray(value) ? value.flatMap(keysIn)
  : Object.entries(value).flatMap(([key, item]) => [key, ...keysIn(item)]);
const RELEASE_PATHS = ['/history/tokens/newest', '/history/tokens/receivers', `/history/tokens/maker/${makerAddress(1)}`, '/history/tokens/search?q=PEPE',
  '/history/tokens/search?q=BIG', '/history/token/lp_zbig_aaaaaa', '/history/token/zdeep_aaaaaa', '/history/token/lp_zbig_aaaaaa/moves',
  `/history/pool/${DEEP_POOL}/prices`, '/history/pool/pool_fake_xrs_usdc/prices', '/history/pool/lp_zbig_aaaaaa_xrs_pool/prices', `/history/address/${WHALE}/tokens`,
  '/history/tokens/meta?ids=lp_zbig_aaaaaa,zdeep_aaaaaa'];

test('release 3 answers carry none of the keys or routes release 4 adds, and release 4 differs from it only by them', () => {
  const three = release(3), four = release(4);
  assert.deepEqual(three.archive.coverage(envelope()).coverage.tokens.wire, {status: 'ready', through_slot: TIP.slot, tip_slot: TIP.slot});
  assert.deepEqual(four.archive.coverage(envelope()).coverage.tokens.wire, {status: 'ready', through_slot: TIP.slot, tip_slot: TIP.slot, routes: 2});
  const counting = createScaleArchive(four.world, {state: 'counting'}).coverage(envelope()).coverage.tokens.wire;
  assert.equal(counting.routes, 2, 'the release says so while it counts too');
  // Release 4's keys taken out: the envelope's at the top, the rows' wherever they sit in data, and routes from coverage.
  const strip = value => {
    const out = JSON.parse(JSON.stringify({...value, data: undefined}));
    for (const key of NEW_ENVELOPE) delete out[key];
    delete out.coverage.tokens.wire.routes;
    delete out.coverage.tokens.anchors;
    if (out.replay) { delete out.replay.start; delete out.replay.waiting_for; }
    out.data = JSON.parse(JSON.stringify(value.data, (key, item) => NEW_ROW.includes(key) ? undefined : item));
    return out;
  };
  const byId = (a, b) => a.token_id < b.token_id ? -1 : 1;
  for (const path of RELEASE_PATHS) {
    const old = ok(three.archive, path), now = ok(four.archive, path);
    for (const key of NEW_ENVELOPE) assert.ok(!Object.hasOwn(old, key), `${path}: ${key}`);
    for (const key of NEW_ROW) assert.ok(!keysIn(old.data).includes(key), `${path}: ${key}`);
    assert.ok(!Object.hasOwn(old.coverage.tokens.wire, 'routes'), path);
    if (path.includes('/maker/')) assert.ok(old.data.every(row => !Object.hasOwn(row, 'launch')), path);
    // Release 4 without its own keys is release 3, apart from the search order, which it changes
    // on purpose, and a launch's pool, whose replay it now has.
    const bare = strip(now);
    if (path.includes('/maker/')) for (const row of bare.data) delete row.launch;
    if (path.startsWith('/history/tokens/search')) {
      // A cut answer holds the oldest 25 instead of the newest 25; a whole one the same rows.
      if (old.more) { assert.equal(bare.data.length, old.data.length, path); bare.data = old.data = []; }
      bare.data.sort(byId); old.data.sort(byId);
    }
    if (path.includes('lp_zbig_aaaaaa_xrs_pool')) {
      // Release 4 serves the history it proved for this launch pool; release 3 kept nothing of it.
      assert.deepEqual([old.replay, old.data], [null, []]);
      Object.assign(bare, {replay: null, data: [], next: null, truncated: false});
    }
    assert.deepEqual(bare, old, path);
  }
  // The two new routes are not routes of release 3: it refuses them as it refuses any unknown token path.
  for (const path of [`/history/pool/${DEEP_POOL}/trades`, '/history/tokens/symbol?q=PEPE']) {
    assert.equal(ask(three.archive, path).status, 503, path);
    assert.equal(ask(four.archive, path).status, 200, path);
  }
});

test("a launch's pool not bound to its launch is kept as calls: no prices or trades, replay stopped (no_deploy), and its last 24 hours counted from the calls", () => {
  const {archive, world} = release(4);
  const id = world.poolId(0), prices = ok(archive, `/history/pool/${id}/prices`);
  assert.deepEqual(prices.data, []); assert.equal(prices.next, null);
  assert.deepEqual(prices.replay, {status: 'stopped', through_slot: null, waiting_signature: null, stopped_reason: 'no_deploy', start: null, waiting_for: null});
  assert.equal(prices.complete_through_slot, null);
  const {recent} = prices;
  assert.deepEqual(Object.keys(recent).sort(), ['open', 'since_slot', 'swaps', 'through_ms', 'through_slot', 'unknown']);
  assert.equal(recent.through_slot, TIP.slot); assert.equal(recent.through_ms, NOW - 5000, "the tip's time is the archive's verified time");
  assert.ok(recent.since_slot < recent.through_slot);
  assert.ok(timeOf(recent.since_slot) >= recent.through_ms - 86400000 && timeOf(recent.since_slot - 1) < recent.through_ms - 86400000);
  assert.equal(recent.open, null, 'nothing replayed, so no price a day ago');
  const trades = ok(archive, `/history/pool/${id}/trades`);
  assert.deepEqual(trades.data, []); assert.equal(trades.replay.stopped_reason, 'no_deploy');
  assert.equal(trades.complete_through_slot, null); assert.ok(!Object.hasOwn(trades, 'recent'), 'the trades route never carries recent');
  // Every tenth bulk pool has a call whose outcome is not known yet.
  for (const j of [0, 9]) {
    const bulk = ok(archive, `/history/pool/${world.poolId(j)}/prices`);
    assert.equal(bulk.replay.stopped_reason, 'no_deploy'); assert.equal(bulk.recent.unknown, j === 9 ? 1 : 0);
  }
  // An unknown pool: no replay, nothing counted.
  const none = ok(archive, '/history/pool/no_such_pool/prices');
  assert.equal(none.replay, null); assert.equal(none.complete_through_slot, null); assert.equal(none.recent.swaps, 0);
});

// Every trades page of a pool, newest first.
function allTrades(archive, id) {
  const rows = []; let body = ok(archive, `/history/pool/${id}/trades`);
  for (;;) { rows.push(...body.data); if (!body.next) return rows; body = ok(archive, `/history/pool/${id}/trades?cursor=${body.next}`); }
}
const balanced = rows => {
  const n = value => BigInt(value ?? 0);
  for (let k = 0; k + 1 < rows.length; k++) for (const side of ['a', 'b'])
    assert.equal(n(rows[k + 1]['reserve_' + side]) + n(rows[k]['in_' + side]) - n(rows[k]['out_' + side]), n(rows[k]['reserve_' + side]), String(rows[k].slot));
};

test('launch pools in each state of their proof: from the creation, from a later trade, waiting at a gate, being checked, and not provable', () => {
  const {archive, world} = release(4);
  const anchors = createScaleArchive(world, {anchors: true}).coverage(envelope()).coverage.tokens.anchors;
  assert.ok(!Object.hasOwn(archive.coverage(envelope()).coverage.tokens, 'anchors'), 'only when asked');
  assert.deepEqual(anchors, {status: 'ready', bound: 4, derived: 0, confirmed: 3, unprovable: 1, h1_differs: 0, disagreements: 0, diverged: 0, lost: 0});
  // From the creation: a trade every 62 blocks since, the oldest row the creation with the launch's own figures and no transaction.
  const big = 'lp_zbig_aaaaaa_xrs_pool', bigPrices = ok(archive, `/history/pool/${big}/prices`);
  const made = world.pool(big).slot;
  assert.deepEqual(bigPrices.replay, {status: 'running', through_slot: bigPrices.data[0].slot, waiting_signature: null, stopped_reason: null,
    start: {from: 'creation', from_slot: made, checked_through_slot: TIP.slot - 6, launch_id: 'zbig_aaaaaa'}, waiting_for: null});
  assert.equal(bigPrices.complete_through_slot, TIP.slot);
  const created = bigPrices.data.at(-1);
  assert.deepEqual([created.kind, created.slot, created.signature, created.reserve_a, created.reserve_b],
    ['pool_created', made, null, String(10n ** 18n), String(250000n * 1000000000n)]);
  const live = bigNumbers(world.node(`/v2/contract/${big}`, new URLSearchParams())).contract.state.Swap;
  assert.deepEqual([bigPrices.data[0].reserve_a, bigPrices.data[0].reserve_b], [String(live.reserve_a), String(live.reserve_b)]);
  const bigTrades = allTrades(archive, big);
  assert.equal(ok(archive, `/history/pool/${big}/trades`).replay.start.from, 'creation');
  assert.equal(bigTrades.length, bigPrices.data.length);
  balanced(bigTrades);
  const creation = bigTrades.at(-1);
  assert.deepEqual([creation.kind, creation.signature, creation.signer, creation.launch_contract], ['pool_created', null, null, 'zbig_aaaaaa']);
  assert.ok(bigTrades.slice(0, -1).every(row => row.kind === 'swap' && row.signature && !Object.hasOwn(row, 'launch_contract')));
  // Its last 24 hours: every trade since it was made (younger than the day), and no price from before it.
  assert.equal(bigPrices.recent.swaps, bigPrices.data.length - 1); assert.ok(bigPrices.recent.swaps > 150 && bigPrices.recent.swaps < 415);
  assert.equal(bigPrices.recent.open, null);
  // From a later trade: the oldest row is the earliest exact figures, which the trades list does not show.
  const later = 'lp_zmvmnt_764612_xrs_pool', laterPrices = ok(archive, `/history/pool/${later}/prices`);
  const earliest = laterPrices.data.at(-1);
  assert.deepEqual([earliest.kind, earliest.signature, earliest.amount_in], ['first_known', null, null]);
  assert.deepEqual(laterPrices.replay.start, {from: 'later', from_slot: earliest.slot, checked_through_slot: TIP.slot - 6, launch_id: 'zmvmnt_764612'});
  // Its earliest exact figures follow a trade after the block it was created in, so earlier trades are missing.
  assert.ok(earliest.slot > SPECIAL_POOLS.find(pool => pool.id === later).slot);
  const laterTrades = ok(archive, `/history/pool/${later}/trades`).data;
  assert.equal(laterTrades.length, laterPrices.data.length - 1);
  assert.ok(laterTrades.every(row => row.kind !== 'first_known' && row.kind !== 'pool_created'));
  balanced([...laterTrades, {...earliest, in_a: null, in_b: null, out_a: null, out_b: null}]);
  // Waiting at a gate: served up to it, waiting for a read to check it.
  const gated = ok(archive, '/history/pool/lp_zsnack_cccccc_xrs_pool/prices');
  assert.equal(gated.replay.status, 'waiting'); assert.equal(gated.replay.waiting_for, 'check');
  assert.equal(gated.replay.start.from, 'creation'); assert.match(gated.replay.waiting_signature, /^[1-9A-HJ-NP-Za-km-z]{64,90}$/);
  assert.equal(gated.complete_through_slot, gated.data[0].slot + 29);
  assert.ok(gated.data.length > 1);
  // Being checked, and not provable: nothing drawn.
  for (const [id, reason] of [['lp_ztwin_eeeeee_xrs_pool', 'not_proven'], ['lp_zsmall_gggggg_xrs_pool', 'node_disagrees']]) {
    for (const route of ['prices', 'trades']) {
      const body = ok(archive, `/history/pool/${id}/${route}`);
      assert.deepEqual(body.data, [], id);
      assert.deepEqual(body.replay, {status: 'stopped', through_slot: null, waiting_signature: null, stopped_reason: reason, start: null, waiting_for: null});
      assert.equal(body.complete_through_slot, null);
    }
  }
  // Release 3 draws none of them, and its replays keep their four keys.
  const three = release(3).archive;
  for (const id of [big, later, 'lp_zsnack_cccccc_xrs_pool', 'lp_ztwin_eeeeee_xrs_pool']) {
    const body = ok(three, `/history/pool/${id}/prices`);
    assert.deepEqual([body.data, body.replay], [[], null], id);
  }
  assert.ok(!Object.hasOwn(three.coverage(envelope()).coverage.tokens, 'anchors'));
  assert.deepEqual(Object.keys(ok(three, `/history/pool/${DEEP_POOL}/prices`).replay).sort(), ['status', 'stopped_reason', 'through_slot', 'waiting_signature']);
});

test('zdeep_pool, made by a contract_deploy, replays to the tip: 48 trade pages that balance pair by pair, and a day with a price to compare', () => {
  const {archive, world} = release(4);
  const rows = []; let body = ok(archive, `/history/pool/${DEEP_POOL}/trades`), pages = 1;
  assert.equal(body.complete_through_slot, TIP.slot); assert.equal(body.replay.status, 'running');
  for (;;) {
    assert.ok(body.data.length <= 25); assert.ok(!Object.hasOwn(body, 'recent'));
    rows.push(...body.data);
    if (!body.next) break;
    body = ok(archive, `/history/pool/${DEEP_POOL}/trades?cursor=${body.next}`); pages++;
  }
  assert.equal(pages, 48); assert.equal(rows.length, 1200);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['block_time_ms', 'in_a', 'in_b', 'ix', 'kind', 'out_a', 'out_b', 'position', 'reserve_a', 'reserve_b', 'side',
    'signature', 'signer', 'slot']);
  const created = rows.at(-1);
  assert.equal(created.kind, 'pool_created');
  assert.deepEqual([created.in_a, created.in_b, created.out_a, created.out_b], [created.reserve_a, created.reserve_b, null, null]);
  const n = value => BigInt(value ?? 0);
  for (let k = 0; k < rows.length - 1; k++) {
    const newer = rows[k], older = rows[k + 1];
    assert.ok(newer.slot > older.slot);
    // Each pair balances: what the pool held before, plus what went in, less what came out.
    assert.equal(n(older.reserve_a) + n(newer.in_a) - n(newer.out_a), n(newer.reserve_a), String(newer.slot));
    assert.equal(n(older.reserve_b) + n(newer.in_b) - n(newer.out_b), n(newer.reserve_b), String(newer.slot));
    if (newer.kind === 'swap') {
      const paid = newer.side === 'a' ? 'in_a' : 'in_b', other = newer.side === 'a' ? 'in_b' : 'in_a';
      assert.ok(n(newer[paid]) > 0n); assert.equal(newer[other], null);
      assert.equal(newer[newer.side === 'a' ? 'out_a' : 'out_b'], null); assert.notEqual(newer[newer.side === 'a' ? 'out_b' : 'out_a'], null);
    } else {
      assert.equal(newer.kind, 'liquidity_added'); assert.equal(newer.out_a, null); assert.equal(newer.out_b, null);
    }
    assert.ok(newer.signer === null || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(newer.signer));
  }
  assert.equal(rows.filter(row => row.signer === null).length, 120, 'one signer in ten is not an address');
  // The newest row holds what the node says the pool holds.
  const live = bigNumbers(world.node(`/v2/contract/${DEEP_POOL}`, new URLSearchParams())).contract.state.Swap;
  assert.deepEqual([rows[0].reserve_a, rows[0].reserve_b], [String(live.reserve_a), String(live.reserve_b)]);
  // The first prices page: the day's swaps counted from the events, and the reserves just before it.
  const prices = ok(archive, `/history/pool/${DEEP_POOL}/prices`);
  const {recent} = prices;
  assert.equal(prices.complete_through_slot, TIP.slot);
  assert.equal(recent.swaps, rows.filter(row => row.kind === 'swap' && row.slot >= recent.since_slot).length);
  assert.ok(recent.swaps > 300);
  const before = rows.find(row => row.slot < recent.since_slot);
  assert.deepEqual(recent.open, {slot: before.slot, reserve_a: before.reserve_a, reserve_b: before.reserve_b});
  assert.notDeepEqual([recent.open.reserve_a, recent.open.reserve_b], [rows[0].reserve_a, rows[0].reserve_b], 'the price moved in the day');
  // Later pages carry no recent.
  assert.ok(!Object.hasOwn(ok(archive, `/history/pool/${DEEP_POOL}/prices?cursor=${prices.next}`), 'recent'));
  // A pool made after the window began has no price from before it (at that tip the archive's
  // verified time is days later, so the tip's own block time is used).
  const young = ok(archive, `/history/pool/${DEEP_POOL}/prices`, {slot: DEEP_FROM + 620, hash: 'e'.repeat(64)});
  assert.equal(young.recent.open, null); assert.equal(young.data.length, 11);
});

test("the node's zdeep_pool follows the archive tip it was last told, so its reserves are the newest event's", async () => {
  const world = createScaleWorld({tokens: 1000, realTokens: REAL_TOKENS});
  const reserves = () => bigNumbers(world.node(`/v2/contract/${DEEP_POOL}`, new URLSearchParams())).contract.state.Swap;
  const first = reserves();
  assert.equal(String(first.reserve_a), String(world.events(world.pool(DEEP_POOL), TIP.slot).at(-1).ra));
  const later = TIP.slot + 6200;
  const host = createArchiveHost({world: async () => world, coverage: async () => ({status: 200, body: envelope({slot: later, hash: 'f'.repeat(64)}), headers: {}}),
    real: async () => new Response('{}')});
  const answer = await (await host(`${ORIGIN}/history/pool/${DEEP_POOL}/prices`)).json();
  assert.equal(answer.data[0].slot, DEEP_FROM + Math.floor((later - DEEP_FROM) / 62) * 62);
  assert.equal(String(reserves().reserve_a), answer.data[0].reserve_a, 'the node now ends where the archive does');
  assert.notEqual(String(reserves().reserve_a), String(first.reserve_a));
  // The pools list names the same reserves.
  const listed = objects(world.node('/v2/pools', new URLSearchParams({limit: '5', after: 'zdeep'})), 'pools').map(bigNumbers);
  assert.equal(String(listed.find(row => row.pool_id === DEEP_POOL).reserve_a), answer.data[0].reserve_a);
  assert.throws(() => createArchiveHost({stage: 5, world: async () => world, coverage: async () => null, real: async () => null}));
});

test('zdeep_pool keeps 1,200 events (48 trade pages) at a later tip: it was made later on the same grid, and its newest event is at the tip', () => {
  const {archive, world} = release(4);
  const later = {slot: TIP.slot + 160 * 62 + 17, hash: 'f'.repeat(64)};
  world.setTip(later.slot);
  const rows = []; let body = ok(archive, `/history/pool/${DEEP_POOL}/trades`, later), pages = 1;
  rows.push(...body.data);
  while (body.next) { body = ok(archive, `/history/pool/${DEEP_POOL}/trades?cursor=${body.next}`, later); rows.push(...body.data); pages++; }
  assert.equal(pages, 48); assert.equal(rows.length, 1200);
  assert.equal(rows[0].slot, DEEP_FROM + 1359 * 62);
  const created = rows.at(-1), n = value => BigInt(value ?? 0);
  assert.equal(created.kind, 'pool_created'); assert.equal(created.slot, DEEP_FROM + 160 * 62);
  assert.deepEqual([created.in_a, created.in_b], [created.reserve_a, created.reserve_b]);
  const next = rows.at(-2);
  assert.equal(n(created.reserve_a) + n(next.in_a) - n(next.out_a), n(next.reserve_a));
  assert.equal(n(created.reserve_b) + n(next.in_b) - n(next.out_b), n(next.reserve_b));
  // The node names the same creation and ends on the same reserves.
  const node = bigNumbers(world.node(`/v2/contract/${DEEP_POOL}`, new URLSearchParams())).contract;
  assert.equal(node.created_slot, created.slot);
  assert.deepEqual([String(node.state.Swap.reserve_a), String(node.state.Swap.reserve_b)], [rows[0].reserve_a, rows[0].reserve_b]);
  const listed = objects(world.node('/v2/contracts', new URLSearchParams({limit: '5', after: 'zdeep'})), 'contracts').map(bigNumbers);
  assert.equal(listed.find(row => row.contract_id === DEEP_POOL).created_slot, created.slot);
  // The day still has swaps to count and a price from before it.
  const {recent} = ok(archive, `/history/pool/${DEEP_POOL}/prices`, later);
  assert.ok(recent.swaps > 300); assert.notEqual(recent.open, null);
});

test("a record's activity says the last confirmed move, never a newer failed or unknown one", () => {
  const {archive, world} = release(4);
  for (const id of ['lp_zbig_aaaaaa', world.tokenId(7), 'zdeep_aaaaaa']) {
    const {activity} = ok(archive, '/history/token/' + id).data;
    const confirmed = world.moves(world.token(id)).filter(m => m.outcome === 'confirmed').at(-1);
    assert.equal(activity.last_confirmed_slot, confirmed.slot, id);
    assert.equal(activity.last_confirmed_signature, confirmed.signature, id);
    assert.equal(activity.last_confirmed_time_ms, timeOf(confirmed.slot), id);
    assert.ok(activity.first_seen_slot <= activity.last_confirmed_slot && activity.last_confirmed_slot <= activity.last_slot, id);
    if (id === 'lp_zbig_aaaaaa') assert.ok(activity.last_confirmed_slot < activity.last_slot, 'its newest send has no known outcome');
  }
  // A token that never moved has no activity at all.
  assert.equal(ok(archive, '/history/token/pepe_jp').data.activity, null);
});

test("a maker's tokens carry each launch's outcome, only for a launch the token's own authority names", () => {
  const {archive, world} = release(4);
  const rows = []; let body = ok(archive, `/history/tokens/maker/${makerAddress(1)}`);
  for (;;) { rows.push(...body.data); if (!body.next) break; body = ok(archive, `/history/tokens/maker/${makerAddress(1)}?cursor=${body.next}`); }
  const by = id => rows.find(row => row.token_id === id);
  assert.deepEqual(by('lp_zbig_aaaaaa').launch, {contract_id: 'zbig_aaaaaa', finalized: true, dex_pool_id: 'lp_zbig_aaaaaa_xrs_pool', read_at_slot: TIP.slot - 2});
  assert.deepEqual(by('lp_zdone_jjjjjj').launch, {contract_id: 'zdone_jjjjjj', finalized: true, dex_pool_id: null, read_at_slot: TIP.slot - 2});
  assert.deepEqual(by('lp_zopen_bbbbbb').launch, {contract_id: 'zopen_bbbbbb', finalized: false, dex_pool_id: null, read_at_slot: TIP.slot - 2});
  for (const row of rows) {
    assert.equal(row.launch.contract_id, row.mint_authority, row.token_id);
    assert.deepEqual(Object.keys(row.launch).sort(), ['contract_id', 'dex_pool_id', 'finalized', 'read_at_slot']);
    assert.ok(!Object.hasOwn(row, 'last_moved_slot'));
  }
  assert.ok(rows.some(row => row.launch.finalized === true && row.launch.dex_pool_id) && rows.some(row => row.launch.finalized === false));
  assert.equal(ok(archive, '/history/token/lp_zbig_aaaaaa').data.maker_count, rows.length, 'the count is the list');
  // A token its maker issued from a wallet has no launch.
  const deep = ok(archive, `/history/tokens/maker/${world.token('zdeep_aaaaaa').authority}`).data;
  assert.deepEqual(deep.map(row => [row.token_id, row.launch]), [['zdeep_aaaaaa', null]]);
});

test('search puts equal matches oldest first, counts the symbol, and names a launch starter only when the creator is the owner', () => {
  const {archive, world} = release(4);
  const pepe = ok(archive, '/history/tokens/search?q=PEPE');
  assert.equal(pepe.equal_order, 'oldest'); assert.equal(pepe.same_symbol_count, 31); assert.equal(pepe.more, true);
  assert.equal(pepe.data.length, 25);
  const slots = pepe.data.map(row => row.created_slot);
  assert.deepEqual(slots, [...slots].sort((a, b) => a - b), 'oldest first');
  assert.equal(pepe.data[0].token_id, world.tokenId(3));
  for (const row of pepe.data) assert.equal(row.launch_creator, world.launch(world.launchId(Number(row.token_id.slice(4, 11)))).creator, row.token_id);
  // The copy whose launch contract is owned by another wallet than the creator it names: no starter.
  const again = ok(archive, '/history/tokens/search?q=Pepe+Again').data;
  assert.deepEqual(again.map(row => [row.token_id, row.launch_creator]), [['lp_zpepe_iiiiii', null]]);
  // Tokens not made by a launch have none; a search with no symbol match counts none.
  const xusdc = ok(archive, '/history/tokens/search?q=xUSDC');
  assert.ok(xusdc.data.every(row => row.launch_creator === null));
  assert.equal(xusdc.same_symbol_count, 3);
  assert.equal(ok(archive, '/history/tokens/search?q=Moon+Cat').same_symbol_count, 0);
});

test('the symbol list pages every token with a symbol, oldest first, its cursors bound to the symbol', () => {
  const {archive} = release(4);
  const first = ok(archive, '/history/tokens/symbol?q=PEPE');
  assert.equal(first.total, 31); assert.equal(first.data.length, 25); assert.equal(first.truncated, true);
  const second = ok(archive, '/history/tokens/symbol?q=PEPE&cursor=' + first.next);
  assert.equal(second.data.length, 6); assert.equal(second.next, null);
  const rows = [...first.data, ...second.data];
  assert.equal(new Set(rows.map(row => row.token_id)).size, 31);
  for (let k = 1; k < rows.length; k++) {
    assert.ok(rows[k - 1].created_slot < rows[k].created_slot || (rows[k - 1].created_slot === rows[k].created_slot && rows[k - 1].token_id > rows[k].token_id));
  }
  assert.equal(rows.at(-1).token_id, 'lp_zpepe_iiiiii'); assert.equal(rows.at(-1).launch_creator, null);
  assert.ok(rows.every(row => row.created_time_ms === timeOf(row.created_slot) && Number.isInteger(row.receivers_confirmed)));
  // The text is folded as the search folds it, and a cursor holds to it.
  assert.equal(ok(archive, '/history/tokens/symbol?q=%24pepe').total, 31);
  assert.equal(ask(archive, '/history/tokens/symbol?q=BIG&cursor=' + first.next).status, 400);
  for (const bad of ['/history/tokens/symbol', '/history/tokens/symbol?q=%3Cb%3E', '/history/tokens/symbol?q=PEPE&ids=a', '/history/tokens/symbol?cursor=' + first.next])
    assert.equal(ask(archive, bad).status, 503, bad);
  const later = envelope(); later.coverage.revision = 1;
  assert.equal(archive.answer('/history/tokens/symbol?q=PEPE&cursor=' + first.next, later).status, 410);
});

test('WHALE holds launch tokens priced by a pool against wXRS, one against xUSDC, two pools, a pool too small, and one whose holders add up to more than its supply', () => {
  const {archive, world} = release(4);
  const held = []; let body = ok(archive, `/history/address/${WHALE}/tokens`);
  for (;;) { held.push(...body.data.map(row => row.token_id)); if (!body.next) break; body = ok(archive, `/history/address/${WHALE}/tokens?cursor=${body.next}`); }
  const holdersOf = id => bigNumbers(world.node(`/v2/token/${id}/holders`, new URLSearchParams('limit=100')));
  const XRS_RAW = 10n ** 9n, USDC_RAW = 10n ** 6n;
  const want = {lp_zsnack_cccccc: [['lp_zsnack_cccccc_xrs_pool', 'xrs_native', 5000n * XRS_RAW]], lp_zdollar_dddddd: [['lp_zdollar_dddddd_usdc_pool', 'xeris_usdc', 2000n * USDC_RAW]],
    lp_ztwin_eeeeee: [['lp_ztwin_eeeeee_xrs_pool', 'xrs_native', 3000n * XRS_RAW], ['pool_ztwin_usdc', 'xeris_usdc', 1500n * USDC_RAW]],
    lp_zsmall_gggggg: [['lp_zsmall_gggggg_xrs_pool', 'xrs_native', 40n * XRS_RAW]], lp_zodd_ffffff: [['lp_zodd_ffffff_xrs_pool', 'xrs_native', 5000n * XRS_RAW]]};
  for (const [id, pools] of Object.entries(want)) {
    assert.ok(held.includes(id), id);
    const holders = holdersOf(id), supply = BigInt(world.token(id).supply);
    assert.equal(holders.holder_count, 12, id); assert.equal(holders.holders[0].address, WHALE, id);
    const sum = holders.holders.reduce((total, row) => total + BigInt(row.balance), 0n);
    const record = ok(archive, '/history/token/' + id).data;
    // What the holders hold and what the pools hold add up to the supply, so a balance and a value can be worked out.
    const pooled = record.pools.reduce((total, row) => total + BigInt(row.token_a === id ? row.reserve_a : row.reserve_b), 0n);
    if (id === 'lp_zodd_ffffff') assert.ok(sum * 10n >= supply * 18n && sum * 10n <= supply * 19n, 'holders add up to about 1.9 times the supply');
    else assert.equal(sum + pooled, supply, id);
    assert.equal(record.launch.dex_pool_id, pools[0][0], id); assert.equal(record.launch.finalized, true, id);
    assert.deepEqual(record.pools.map(p => p.pool_id).sort(), pools.map(([pool]) => pool).sort(), id);
    for (const [pool, quote, side] of pools) {
      const row = record.pools.find(p => p.pool_id === pool);
      assert.equal(row.quote_token, quote, pool); assert.equal(BigInt(row.token_a === quote ? row.reserve_a : row.reserve_b), side, pool);
    }
  }
  assert.equal(body.total, 510);
});

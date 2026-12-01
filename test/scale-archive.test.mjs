import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createHistoryFunction} from '../netlify/functions/history.mjs';
import {createHistoryClient, validateTokenAnswer} from '../src/history-client.mjs';
import {CHAIN, SPECIALS, WHALE, archiveResponse, createArchiveHost, createScaleArchive, createScaleWorld, makerAddress, objects, timeOf, tokenRoute} from '../scripts/scale-archive.mjs';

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
const ORIGIN = 'https://mainnetrpc.xerisweb.com';

// The stand-in behind the real Function, with the real browser client in front: as scale-preview.mjs serves it.
function stack({tokens = 5000, pools = 300, state = 'ready', tip = TIP, tailScan, oddIds} = {}) {
  const world = createScaleWorld({tokens, pools, realTokens: REAL_TOKENS, realPools: REAL_POOLS, realContracts: REAL_CONTRACTS, tailScan, oddIds});
  const archive = createScaleArchive(world, {state});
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
  const [prices] = await paged('prices', cursor => client.poolPrices('lp_zbig_aaaaaa_xrs_pool', cursor), 500, positionOrder);
  assert.deepEqual(prices.replay, {status: 'running', through_slot: prices.data[0].slot, waiting_signature: null, stopped_reason: null});
  const [wallet] = await paged('wallet', cursor => client.addressTokens(WHALE, cursor), 10,
    (a, b, label) => assert.ok(a.first_slot > b.first_slot || (a.first_slot === b.first_slot && a.token_id < b.token_id), label));
  assert.equal(wallet.total, 505); // 500 launch tokens and five trouble tokens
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
  // Every pool's last event ends on the node's reserves.
  const poolRows = objects(world.node('/v2/pools', new URLSearchParams('limit=100')), 'pools');
  for (const row of [...poolRows.slice(0, 6), ...poolRows.filter(r => /zbig|fake|copy|xusdc-mainnet/.test(r))]) {
    const id = JSON.parse(row).pool_id, prices = await client.poolPrices(id);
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
  let page = await client.poolPrices('lp_zbig_aaaaaa_xrs_pool'); const rows = [...page.data];
  while (page.next) { page = await client.poolPrices('lp_zbig_aaaaaa_xrs_pool', page.next); rows.push(...page.data); }
  rows.reverse();
  assert.equal(rows.length, 1201);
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
  assert.deepEqual(coverage.coverage.tokens.wire, {status: 'building', through_slot: Math.floor(TIP.slot * 0.62), tip_slot: TIP.slot});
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

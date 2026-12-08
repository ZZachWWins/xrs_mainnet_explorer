// The shared list of every Mainnet wallet (src/accounts-snapshot.mjs), against a fake node and a fake
// history archive that answer like the real ones: the node's stats, its 100 largest balances (big
// amounts as bare JSON integers, ledger entries that are not wallets among them), validators and one
// balance per address; the archive's coverage, its transactions newest first and its accounts oldest
// first, both paged with cursors bound to a tip and a revision. Time is the world's own clock, moved
// by every request and every pause, so budgets and pacing are exact. Nothing here reaches a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAccountsSnapshotHandler, createMemoryStore, createRequestGate, refreshAccounts, publicSnapshot, validateState, listingDue,
  matchActivity, mergeListing, planBalanceReads, pacingFor, isAddress, rawU64, boundedFetch, due, hourlyRequests,
  DEFAULT_LIMITS, STATE_KEY, LEASE_KEY, ACCOUNT_FLAGS, SNAPSHOT_COLUMNS, UpstreamError,
} from '../src/accounts-snapshot.mjs';
import {validateAccountsSnapshot, SNAPSHOT_FLAGS, ACCOUNTS_SNAPSHOT_SCHEMA, MAX_SNAPSHOT_ROWS} from '../src/accounts.mjs';
import {LIST_FLAGS} from '../src/wallets-views.mjs';

const CHAIN = 'xeris-mainnet-v4', T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
const NODE = 'https://node.test', ARCHIVE = 'https://archive.test', ORIGINS = Object.freeze({node: NODE, archive: ARCHIVE});
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const made = index => { let n = (1n << 255n) + BigInt(index), text = ''; while (n > 0n) { text = ALPHABET[Number(n % 58n)] + text; n /= 58n; } return text; };
const SYSTEM = '11111111111111111111111111111111';
const XRS = 1_000_000_000n;
const hashOf = (slot, revision) => (BigInt(slot) * 1_000_003n + BigInt(revision)).toString(16).padStart(64, '0');
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const unb64 = text => JSON.parse(Buffer.from(text, 'base64url').toString());
// JSON text with bigints as bare integers, as the node writes amounts past 2^53.
const jsonText = value => JSON.stringify(value, (key, item) => typeof item === 'bigint' ? `__big${item}__` : item).replace(/"__big(\d+)__"/g, '$1');
const tick = () => new Promise(resolve => setImmediate(resolve));

/**
 * A chain: `wallets` addresses, the first `validators` of them producers, each first seen at its own
 * slot; the node a little ahead of the archive. `transfer`, `call` and `advance` add activity; the
 * archive indexes up to `archiveTip`. `fail(url)` may answer a request instead of the world: a
 * Response, or 'drop' for a lost connection.
 */
function world({wallets = 306, validators = 3, escrows = 2, latency = {node: 100, archive: 400}} = {}) {
  const w = {
    clock: T0, slot: 400_000, archiveTip: 399_990, revision: 7, indexedFrom: 1, gaps: [], stale: false, accountsReady: true,
    accounts: new Map(), txs: [], validators: [], escrows, latency, requests: [], fail: () => null, positions: new Map(),
  };
  // First seen spread over the archive's blocks, in order, so every wallet is listed at the archive's tip.
  for (let index = 0; index < wallets; index++) {
    const address = made(index), first = 1 + Math.floor(index * (390_000 / wallets));
    w.accounts.set(address, {balance: BigInt(index + 1) * 10n * XRS + BigInt(index), first, time: T0 - (wallets - index) * 60_000});
  }
  // A few large holders, so the node's largest balances are past 2^53 raw units.
  w.accounts.get(made(5)).balance = 164_524_476_557_855_331n; w.accounts.get(made(9)).balance = 28_853_866_036_905_200n;
  for (let index = 0; index < validators; index++) w.validators.push(made(index));
  w.now = () => w.clock;
  w.sleep = async ms => { w.clock += ms; };
  w.tx = ({signer, named, types, slot = ++w.slot}) => {
    const position = w.positions.get(slot) ?? 0; w.positions.set(slot, position + 1);
    const tx = {slot, position, signature: made(1_000_000 + w.txs.length) + 'x', signer, addresses: [...new Set([signer, ...named])].sort(), types, time: T0 + slot};
    w.txs.push(tx);
    for (const address of tx.addresses) if (!w.accounts.has(address)) w.accounts.set(address, {balance: 0n, first: slot, time: tx.time});
    return tx;
  };
  w.transfer = (from, to, amount = XRS) => {
    const tx = w.tx({signer: from, named: [to], types: ['native_transfer']});
    w.accounts.get(from).balance -= amount; w.accounts.get(to).balance += amount;
    return tx;
  };
  // Indexes everything up to the node's slot.
  w.index = () => { w.archiveTip = w.slot; };
  w.coverage = () => ({chain_id: CHAIN, indexed_from: w.indexedFrom, tip: {slot: w.archiveTip, hash: hashOf(w.archiveTip, w.revision)},
    counts: {blocks: w.archiveTip, transactions: w.txs.filter(tx => tx.slot <= w.archiveTip).length}, gaps: w.gaps, revision: w.revision,
    stale: w.stale, list_page_size: 100, block_shard_size: 1000});
  const archiveHeaders = {'content-type': 'application/json', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': CHAIN};
  const answer = (body, status = 200, headers = archiveHeaders) => new Response(jsonText(body), {status, headers});
  const envelope = () => ({generation: 'a'.repeat(64), coverage: w.coverage()});
  function archive(url) {
    const cursor = url.searchParams.get('cursor');
    if (url.pathname === '/history/coverage') return answer({...envelope(), data: w.coverage()});
    let tip = {slot: w.archiveTip, hash: hashOf(w.archiveTip, w.revision)}, before = null;
    if (cursor) {
      const value = unb64(cursor);
      if (value.revision !== w.revision || value.tip_hash !== hashOf(value.tip_slot, w.revision)) return answer({error: 'stale or mismatched cursor'}, 410);
      tip = {slot: value.tip_slot, hash: value.tip_hash}; before = value.before;
    }
    if (url.pathname === '/history/transactions') {
      const rows = w.txs.filter(tx => tx.slot <= tip.slot && (!before || tx.slot < before[0] || tx.slot === before[0] && tx.position < before[1]))
        .sort((a, b) => b.slot - a.slot || b.position - a.position);
      const page = rows.slice(0, 100), more = rows.length > 100, last = page.at(-1);
      return answer({...envelope(), snapshot_tip: tip, cursor: more ? b64({kind: 'transactions', revision: w.revision, tip_slot: tip.slot, tip_hash: tip.hash, before: [last.slot, last.position]}) : null,
        data: page.map(tx => ({signature: tx.signature, signer: tx.signer, slot: tx.slot, position: tx.position, addresses: tx.addresses, block_time_ms: tx.time,
          instructions: tx.types.map((type, index) => ({index, program_id: SYSTEM, decoded: {type}}))}))});
    }
    if (url.pathname === '/history/accounts') {
      if (!w.accountsReady) return answer({...envelope(), data: null, error: {code: 'not_ready', message: 'First recorded activity is not ready yet.'}}, 503, {...archiveHeaders, 'retry-after': '20'});
      const rows = [...w.accounts].map(([address, account]) => ({address, first_seen_slot: account.first, first_seen_timestamp_ms: account.time}))
        .filter(row => row.first_seen_slot <= tip.slot && (!before || row.first_seen_slot > before[0] || row.first_seen_slot === before[0] && row.address > before[1]))
        .sort((a, b) => a.first_seen_slot - b.first_seen_slot || (a.address < b.address ? -1 : 1));
      const page = rows.slice(0, 100), more = rows.length > 100, last = page.at(-1);
      return answer({...envelope(), basis: 'earliest_indexed_activity', snapshot_tip: tip, truncated: more, data: page,
        cursor: more ? b64({kind: 'accounts', revision: w.revision, tip_slot: tip.slot, tip_hash: tip.hash, before: [last.first_seen_slot, last.address]}) : null});
    }
    return answer({error: 'Unknown history endpoint'}, 404);
  }
  function node(url) {
    const json = body => new Response(jsonText(body), {headers: {'content-type': 'application/json'}});
    if (url.pathname === '/v2/stats') return json({success: true, data: {current_slot: w.slot, total_accounts: w.accounts.size + w.escrows,
      total_transactions: w.txs.length, validator_count: w.validators.length}});
    if (url.pathname === '/balances') {
      const entries = [...w.accounts].map(([address, account]) => [address, account.balance]);
      for (let index = 0; index < w.escrows; index++) entries.push(['__escrow_order_' + index, 5n * XRS * 1_000_000n]);
      return json(Object.fromEntries(entries.sort((a, b) => a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0).slice(0, 100)));
    }
    if (url.pathname === '/v2/validators') return json({success: true, data: w.validators.map(address => ({address, stake: 1}))});
    const match = /^\/v2\/account\/([1-9A-HJ-NP-Za-km-z]+)$/.exec(url.pathname);
    if (match) return json({success: true, data: {address: match[1], balance: w.accounts.get(match[1])?.balance ?? 0n}});
    return new Response('not found', {status: 404});
  }
  w.fetch = async (input, init = {}) => {
    const url = new URL(input), from = url.origin === ARCHIVE ? 'archive' : 'node';
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error');
    w.requests.push({at: w.clock, path: url.pathname, search: url.search, from});
    w.clock += w.latency[from];
    const instead = w.fail(url, from);
    if (instead === 'drop') throw new TypeError('fetch failed');
    if (instead) return instead;
    return from === 'archive' ? archive(url) : node(url);
  };
  return w;
}

// One refresh, outside the handler: a gate with the given pacing over the world.
async function refresh(w, previous, {limits = DEFAULT_LIMITS, budget = limits.refreshBudgetMs, mode = 'background'} = {}) {
  const pacing = pacingFor(previous, limits);
  const gate = createRequestGate({fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, spacingMs: pacing.spacingMs, timeoutMs: limits.requestTimeoutMs,
    minimumMs: limits.minimumRequestMs, deadlineMs: w.clock + budget, maxRequests: limits.maxRequestsPerRefresh});
  const before = w.requests.length;
  const state = await refreshAccounts(previous, {gate, origins: ORIGINS, limits, clock: w.now, mode, pacing});
  validateState(JSON.parse(JSON.stringify(state)), limits);
  return {state, requests: w.requests.slice(before)};
}
const rowOf = (state, address) => state.rows.find(row => row[0] === address);
// A refresh that reads no single balance (as when its time runs out before any).
const NO_READS = Object.freeze({...DEFAULT_LIMITS, maxBalanceReads: 0, warmBalanceReads: 0});
const shown = state => validateAccountsSnapshot(JSON.parse(JSON.stringify(publicSnapshot(state))));
// Refreshes, 20 s apart as in the warm-up, until every balance is read (or the limit of refreshes is reached). The
// listing is then taken as fresh, so a test's own refreshes start with no listing due.
async function warm(w, state = null, {limit = 80, limits = DEFAULT_LIMITS} = {}) {
  for (let index = 0; index < limit; index++) {
    ({state} = await refresh(w, state, {limits}));
    w.clock += 20_000;
    if (state.listing && !state.paging && state.rows.every(row => row[3] !== null)) break;
  }
  return {...state, listing: {...state.listing, listed_at_ms: w.clock, duration_ms: 1000}};
}

test('addresses and amounts: strict 32-byte base58 wallets, exact u64 digits', () => {
  assert.equal(isAddress(made(1)), true); assert.equal(isAddress(SYSTEM), true);
  for (const bad of ['', '0OIl' + made(1).slice(4), made(1) + '1', '1111', '__escrow_order_1', null, 5]) assert.equal(isAddress(bad), false, String(bad));
  assert.equal(rawU64('18446744073709551615'), '18446744073709551615'); assert.equal(rawU64(5), '5');
  for (const bad of ['18446744073709551616', '01', '-1', '1.5', 1.5, -1, Number.MAX_SAFE_INTEGER + 1, null]) assert.equal(rawU64(bad), null, String(bad));
});

test('the request gate: one request at a time, spaced, inside its deadline and its request limit', async () => {
  const w = world();
  const gate = createRequestGate({fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, spacingMs: 500, minimumMs: 750, deadlineMs: T0 + 2600, maxRequests: 10});
  const answers = await Promise.all([1, 2, 3].map(() => gate.get(NODE + '/v2/stats')));
  assert.ok(answers.every(answer => answer.status === 200 && answer.body.success === true));
  const starts = w.requests.map(request => request.at - T0);
  assert.deepEqual(starts, [0, 500, 1000], 'concurrent callers are queued and spaced start to start');
  assert.equal(gate.stats().peak, 1);
  await gate.get(NODE + '/v2/stats');
  await assert.rejects(gate.get(NODE + '/v2/stats'), error => error.code === 'BUDGET', 'less than the minimum time left: no request starts');
  const capped = createRequestGate({fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, deadlineMs: w.clock + 60_000, maxRequests: 1});
  await capped.get(NODE + '/v2/stats');
  await assert.rejects(capped.get(NODE + '/v2/stats'), error => error.code === 'BUDGET');
  // A body past 4 MiB is refused while it is read.
  const big = createRequestGate({fetchImpl: async () => new Response('x'.repeat(4_194_305), {headers: {'content-type': 'application/json'}}), clock: w.now, sleep: w.sleep,
    deadlineMs: w.clock + 60_000});
  await assert.rejects(big.get(NODE + '/balances'), error => error.code === 'INVALID');
  const dropped = createRequestGate({fetchImpl: async () => { throw new TypeError('fetch failed'); }, clock: w.now, sleep: w.sleep, deadlineMs: w.clock + 60_000});
  await assert.rejects(dropped.get(NODE + '/balances'), error => error.code === 'TRANSPORT');
  // A request that runs into the refresh's deadline ran out of time; one past its own timeout failed.
  const hanging = (input, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const cut = createRequestGate({fetchImpl: hanging, clock: Date.now, minimumMs: 10, timeoutMs: 4000, deadlineMs: Date.now() + 40});
  await assert.rejects(cut.get(NODE + '/v2/stats'), error => error.code === 'BUDGET');
  const slow = createRequestGate({fetchImpl: hanging, clock: Date.now, minimumMs: 10, timeoutMs: 30, deadlineMs: Date.now() + 10_000});
  await assert.rejects(slow.get(NODE + '/v2/stats'), error => error.code === 'TIMEOUT');
});

test('the first build lists every wallet the archive has, with the node\'s largest balances, and says what is still unread', async () => {
  const w = world();
  let {state, requests} = await refresh(w, null, {budget: DEFAULT_LIMITS.initialBudgetMs});
  assert.ok(requests.length <= DEFAULT_LIMITS.maxRequestsPerRefresh);
  assert.deepEqual(requests.slice(0, 3).map(request => request.path), ['/v2/stats', '/balances', '/history/coverage']);
  // The first visitor's short budget lists part of the archive: the list says it is still being put together.
  assert.ok(state.paging && !state.listing);
  let early = shown(state);
  // Until the listing is whole: the node's largest wallets (98 of its 100 entries; 2 are order escrows) and its 3 producers.
  assert.equal(early.listing.status, 'listing'); assert.equal(early.counts.listed, 101);
  assert.ok(early.rows.every(row => row.flags & SNAPSHOT_FLAGS.unlisted));
  w.clock += 10_000;
  ({state} = await refresh(w, state));
  assert.equal(state.listing.count, 306); assert.equal(state.listing.truncated, false); assert.equal(state.paging, null);
  assert.equal(state.rows.length, 306);
  const snapshot = shown(state);
  assert.equal(snapshot.listing.status, 'complete'); assert.equal(snapshot.counts.listed, 306); assert.equal(snapshot.counts.unlisted, 0);
  // The node's largest 100 entries include two order escrows: counted, never listed.
  assert.deepEqual(snapshot.largest, {slot: w.slot, count: 100, excluded: 2});
  assert.equal(snapshot.counts.pending, 306 - 98 - snapshot.rows.filter(row => row.raw !== null && !(row.flags & SNAPSHOT_FLAGS.largest)).length);
  // Big amounts arrive as bare JSON integers and are kept digit for digit.
  assert.equal(snapshot.rows.find(row => row.address === made(5)).raw, '164524476557855331');
  // First recorded comes from the archive listing.
  const first = snapshot.rows.find(row => row.address === made(0));
  assert.deepEqual([first.firstSeenSlot, first.firstSeenMs, first.flags & SNAPSHOT_FLAGS.unlisted], [1, w.accounts.get(made(0)).time, 0]);
  assert.equal(snapshot.node.totalAccounts, 308, 'the node counts its two escrow entries as ledger entries');
});

test('warm-up reads slowly (500 ms apart, at most 12 balances a refresh), then every balance is read and the total is complete', async () => {
  const w = world();
  let state = (await refresh(w, null)).state;
  w.clock += 20_000;
  let refreshes = 0;
  while (state.rows.some(row => row[3] === null)) {
    assert.equal(pacingFor(state, DEFAULT_LIMITS).mode, 'warm');
    const before = w.requests.length;
    ({state} = await refresh(w, state));
    const made_ = w.requests.slice(before);
    for (let index = 1; index < made_.length; index++) assert.ok(made_[index].at - made_[index - 1].at >= 500, 'warm-up spacing');
    assert.ok(state.last_refresh.balance_reads <= 12, 'warm-up reads at most 12 balances a refresh');
    assert.ok(made_.length <= DEFAULT_LIMITS.maxRequestsPerRefresh);
    w.clock += 20_000; refreshes++;
    assert.ok(refreshes < 60, 'warm-up ends');
  }
  const snapshot = shown(state);
  assert.equal(snapshot.counts.pending, 0);
  const total = [...w.accounts.values()].reduce((sum, account) => sum + account.balance, 0n);
  assert.equal(publicSnapshot(state).balances.total_raw, total.toString(), 'the total covers every wallet');
  assert.equal(pacingFor(state, DEFAULT_LIMITS).mode, 'steady');
  // Steady state: 250 ms apart, at most 24 balances.
  w.clock += 60_000;
  const before = w.requests.length;
  ({state} = await refresh(w, state));
  const steady = w.requests.slice(before);
  for (let index = 1; index < steady.length; index++) assert.ok(steady[index].at - steady[index - 1].at >= 250);
});

test('activity: wallets a transaction names after their read are flagged re-checking, then read first and cleared', async () => {
  const w = world();
  let state = await warm(w);
  assert.equal(shown(state).counts.rechecking, 0);
  w.transfer(made(200), made(201), 3n * XRS);
  w.index();
  let snapshot;
  // The refresh reads the archive's new transaction, flags both wallets, and reads them again at once.
  const {state: next, requests} = await refresh(w, state);
  assert.equal(next.last_refresh.match, 'matched'); assert.equal(next.last_refresh.activity_txs, 1);
  const reads = requests.filter(request => request.path.startsWith('/v2/account/')).map(request => request.path.slice(12));
  // Producers first (their balances change every block), then the wallets activity named.
  assert.deepEqual(reads.slice(0, 3).sort(), [made(0), made(1), made(2)].sort());
  assert.deepEqual(reads.slice(3, 5).sort(), [made(200), made(201)].sort());
  snapshot = shown(next);
  assert.equal(snapshot.rows.find(row => row.address === made(201)).raw, w.accounts.get(made(201)).balance.toString());
  assert.equal(snapshot.counts.rechecking, 0);
  // With no balance read in a refresh, the flags stay and the page says so.
  w.transfer(made(202), made(203)); w.index(); w.clock += 60_000;
  const flagged = (await refresh(w, next, {limits: NO_READS})).state;
  snapshot = shown(flagged);
  assert.equal(flagged.last_refresh.match, 'matched');
  const row = snapshot.rows.find(item => item.address === made(203));
  assert.ok(row.flags & SNAPSHOT_FLAGS.rechecking, 'flagged until read again');
  assert.equal(snapshot.counts.rechecking >= 2, true);
  assert.equal(rowOf(flagged, made(203))[6], w.slot, 'the block of the change is kept');
});

test('a failed or skipped activity read marks nothing and moves nothing: the next refresh matches the whole range, without a burst of reads', async () => {
  const w = world();
  let state = await warm(w);
  const baseline = state.tracking.slot;
  w.transfer(made(10), made(11)); w.transfer(made(12), made(13)); w.index();
  // The archive's transactions answer fails twice (a lost connection gets one more try): nothing is marked.
  w.fail = (url, from) => from === 'archive' && url.pathname === '/history/transactions' ? 'drop' : null;
  w.clock += 60_000;
  let result = await refresh(w, state);
  state = result.state;
  assert.equal(state.last_refresh.match, 'incomplete');
  assert.deepEqual(state.last_refresh.errors, ['activity:TRANSPORT']);
  assert.equal(state.tracking.slot, baseline, 'the baseline stays');
  assert.equal(state.tracking.stalls, 1);
  assert.equal(shown(state).counts.rechecking, 0, 'a failed read never marks every wallet changed');
  assert.ok(result.state.last_refresh.balance_reads <= DEFAULT_LIMITS.maxBalanceReads);
  // Archive reads pause for a minute after a failure; node reads go on.
  assert.ok(state.archive_retry_not_before_ms > w.clock);
  w.fail = () => null;
  w.clock += 61_000;
  result = await refresh(w, state);
  state = result.state;
  assert.equal(state.last_refresh.match, 'matched'); assert.equal(state.last_refresh.activity_txs, 2);
  assert.equal(state.tracking.stalls, 0); assert.ok(state.tracking.slot > baseline);
  // Skipped for lack of time: the same.
  w.transfer(made(14), made(15)); w.index(); w.clock += 60_000;
  const before = state.tracking;
  state = (await refresh(w, state, {budget: 1400})).state;
  assert.equal(state.last_refresh.match, 'incomplete'); assert.deepEqual(state.last_refresh.errors, []);
  assert.equal(state.tracking.slot, before.slot);
});

test('matching that keeps failing becomes an explicit gap: balances read before it are re-checked at the capped rate', async () => {
  const w = world();
  let state = await warm(w);
  w.transfer(made(20), made(21)); w.index();
  w.fail = (url, from) => from === 'archive' && url.pathname === '/history/transactions' ? new Response('busy', {status: 502}) : null;
  for (let index = 0; index < 3; index++) {
    w.clock += 61_000;
    state = (await refresh(w, state)).state;
  }
  assert.equal(state.last_refresh.match, 'gap:stalled');
  assert.equal(state.gap_slot, w.archiveTip); assert.equal(state.relist, 'gap');
  const snapshot = shown(state);
  assert.ok(snapshot.counts.rechecking > 150, 'balances read before the gap are flagged');
  w.fail = () => null;
  // They are read again oldest first, never more than the refresh's cap at a time.
  for (let index = 0; index < 4; index++) {
    w.clock += 60_000;
    const {state: next, requests} = await refresh(w, state);
    assert.ok(next.last_refresh.balance_reads <= DEFAULT_LIMITS.maxBalanceReads);
    assert.ok(requests.length <= DEFAULT_LIMITS.maxRequestsPerRefresh);
    assert.ok(shown(next).counts.rechecking < shown(state).counts.rechecking);
    state = next;
  }
});

test('more activity than a refresh can match is a gap at once, and the archive is listed again for new wallets', async () => {
  const w = world();
  let state = await warm(w);
  for (let index = 0; index < 520; index++) w.transfer(made(30), made(31));
  w.index(); w.clock += 60_000;
  state = (await refresh(w, state)).state;
  assert.equal(state.last_refresh.match, 'gap:too_many');
  assert.equal(state.last_refresh.activity_pages, 1, 'one page tells the count; nothing more is read');
  assert.ok(shown(state).counts.rechecking > 150);
  // The last listing is too recent to take again yet: the request stands.
  assert.equal(state.relist, 'gap'); assert.equal(state.last_refresh.listing, null);
  w.clock += DEFAULT_LIMITS.relistMinMs;
  state = (await refresh(w, state)).state;
  assert.equal(state.last_refresh.listing, 'gap');
  assert.equal(state.relist, null); assert.ok(state.listing.through_slot >= state.tracking.slot, 'whole through the baseline again');
});

test('contract calls are matched by the addresses they name, and counted as effects the transaction may not name in full', async () => {
  const w = world();
  let state = await warm(w);
  w.tx({signer: made(40), named: [made(41)], types: ['contract_call']}); w.index(); w.clock += 60_000;
  state = (await refresh(w, state, {limits: NO_READS})).state;
  assert.equal(state.last_refresh.unattributable, 1);
  assert.ok(rowOf(state, made(40))[6] !== null && rowOf(state, made(41))[6] !== null);
});

test('new wallets named by activity join the list with their first transaction; no listing is needed', async () => {
  const w = world();
  let state = await warm(w);
  const fresh = made(9000);
  w.transfer(made(50), fresh, 2n * XRS); w.index(); w.clock += 60_000;
  const {state: next, requests} = await refresh(w, state);
  assert.equal(next.last_refresh.discovered, 1); assert.equal(next.last_refresh.listing, null);
  assert.equal(requests.filter(request => request.path === '/history/accounts').length, 0);
  const row = shown(next).rows.find(item => item.address === fresh);
  assert.deepEqual([row.firstSeenSlot, row.flags & SNAPSHOT_FLAGS.unlisted, row.raw], [w.slot, 0, '2000000000']);
  assert.equal(next.listing.through_slot, w.archiveTip);
});

test('a lasting difference between the node\'s and the archive\'s counts never lists the archive again; a change in the node\'s count does, once the archive has moved on', async () => {
  const w = world({escrows: 5});
  let state = await warm(w);
  const listedAt = state.listing.listed_at_ms;
  // The node has 5 more ledger entries than the archive has wallets, and more transactions than the archive indexed.
  for (let index = 0; index < 10; index++) {
    w.transfer(made(60), made(61)); w.clock += 61_000;
    state = (await refresh(w, state)).state;
    assert.equal(state.last_refresh.listing, null, 'no listing because two services count differently');
  }
  assert.equal(state.listing.listed_at_ms, listedAt);
  // A change in the node's count while discovery is whole (the archive keeps up) is new wallets already found.
  w.index(); w.transfer(made(62), made(9100)); w.index(); w.clock += 130_000;
  state = (await refresh(w, state)).state;
  assert.equal(state.last_refresh.listing, null); assert.equal(state.last_refresh.discovered, 1);
  // After a gap the rows are not whole, so a changed count lists the archive again.
  const gapped = {...state, relist: null, listing: {...state.listing, through_slot: state.listing.through_slot - 10}};
  assert.equal(listingDue({listing: gapped.listing, paging: null, relist: null}, {tip_slot: w.archiveTip, revision: w.revision, indexed_from: 1, gaps_key: ''},
    {total_accounts: w.accounts.size + w.escrows + 1}, w.clock + 1, DEFAULT_LIMITS), 'accounts');
  // And on a timer, at most every half hour.
  assert.equal(listingDue({listing: state.listing, paging: null, relist: null}, {tip_slot: w.archiveTip, revision: w.revision, indexed_from: 1, gaps_key: ''},
    {total_accounts: state.listing.node_accounts}, state.listing.listed_at_ms + 1_800_000, DEFAULT_LIMITS), 'timer');
  assert.equal(listingDue({listing: state.listing, paging: null, relist: null}, {tip_slot: w.archiveTip, revision: w.revision + 1, indexed_from: 1, gaps_key: ''},
    {total_accounts: state.listing.node_accounts}, state.listing.listed_at_ms + 130_000, DEFAULT_LIMITS), 'coverage');
});

test('a listing from a copy of the archive behind the last one is not used; wallets newer than a listing are carried forward', async () => {
  const w = world();
  let state = await warm(w);
  const before = state.rows.length, tip = state.listing.tip_slot;
  w.transfer(made(70), made(9200)); w.index(); w.clock += 60_000;
  state = (await refresh(w, state)).state;
  assert.equal(state.rows.length, before + 1);
  // The next listing comes from a copy behind (same revision, an older tip).
  const realTip = w.archiveTip;
  w.archiveTip = tip - 500;
  state = {...state, relist: 'gap', listing: {...state.listing, listed_at_ms: w.clock - 3_600_000}};
  w.clock += 60_000;
  state = (await refresh(w, state)).state;
  assert.ok(state.last_refresh.errors.includes('listing:BEHIND'));
  assert.equal(state.listing.tip_slot, tip); assert.equal(state.rows.length, before + 1);
  // A real newer listing keeps the wallet named after its tip.
  w.archiveTip = realTip;
  const merged = mergeListing(new Map([[made(9300), {address: made(9300), firstSeenSlot: realTip + 5, firstSeenMs: 1, balance: '7', balanceSlot: 1, readAt: 1, changedSlot: null, flags: ACCOUNT_FLAGS.unlisted}]]),
    {rows: [], tip_slot: realTip}, {continuous: true});
  assert.equal(merged.get(made(9300)).flags & ACCOUNT_FLAGS.unlisted, 0);
  const kept = mergeListing(new Map([[made(9301), {address: made(9301), firstSeenSlot: 3, firstSeenMs: 1, balance: '7', balanceSlot: 1, readAt: 1, changedSlot: null, flags: 0}],
    [made(9302), {address: made(9302), firstSeenSlot: 3, firstSeenMs: 1, balance: '0', balanceSlot: 1, readAt: 1, changedSlot: null, flags: 0}]]), {rows: [], tip_slot: realTip});
  assert.equal(kept.get(made(9301)).flags & ACCOUNT_FLAGS.unlisted, ACCOUNT_FLAGS.unlisted, 'a wallet with a balance stays, marked unlisted');
  assert.equal(kept.has(made(9302)), false, 'an empty wallet the archive no longer lists goes');
});

test('the listing limit is visible: past it the list says where it stops, and nothing is dropped silently', async () => {
  const w = world({wallets: 650});
  const limits = {...DEFAULT_LIMITS, maxAccounts: 500};
  let state = null;
  for (let index = 0; index < 6 && !state?.listing; index++) { ({state} = await refresh(w, state, {limits})); w.clock += 20_000; }
  assert.equal(state.listing.truncated, true); assert.equal(state.listing.count, 500);
  const lastKept = w.accounts.get(made(499)).first;
  assert.equal(state.listing.through_slot, lastKept - 1);
  const snapshot = validateAccountsSnapshot(JSON.parse(JSON.stringify(publicSnapshot(state, limits))));
  assert.deepEqual([snapshot.listing.truncated, snapshot.listing.limit, snapshot.listing.throughSlot], [true, 500, lastKept - 1]);
  // Wallets past the limit that the node reports among its largest stay in the list, marked unlisted.
  assert.ok(snapshot.counts.unlisted > 0);
  assert.ok(snapshot.rows.length <= limits.maxAccounts + 1000);
});

test('relisting keeps time for balance reads in every refresh; the first listing pages as far as the time allows', async () => {
  const w = world({wallets: 2500, latency: {node: 100, archive: 900}});
  let state = null, refreshes = 0;
  while (!state?.listing) { ({state} = await refresh(w, state)); w.clock += 10_000; refreshes++; assert.ok(refreshes < 20); }
  assert.ok(refreshes > 1, 'a large first listing spans refreshes'); assert.equal(state.listing.count, 2500);
  // A relisting by the timer: pages stop early enough for balance reads.
  w.clock += 1_900_000;
  const {state: next} = await refresh(w, state);
  assert.equal(next.last_refresh.listing, 'timer');
  assert.ok(next.paging, 'the relisting continues next time');
  assert.ok(next.last_refresh.balance_reads > 0, 'balances were read in the same refresh');
  // The published list keeps the last whole listing while the new one is taken.
  assert.equal(shown(next).listing.status, 'relisting');
});

test('the archive saying "not ready" keeps the listing\'s place and its wait; an expired page starts the listing again', async () => {
  const w = world({wallets: 450});
  let state = (await refresh(w, null, {budget: 4000})).state;
  assert.ok(state.paging && state.paging.rows.length > 0, 'part of the listing is taken');
  const kept = state.paging.rows.length;
  w.accountsReady = false; w.clock += 20_000;
  state = (await refresh(w, state)).state;
  assert.ok(state.last_refresh.errors.includes('listing:NOT_READY'));
  assert.equal(state.paging.rows.length, kept, 'its place is kept');
  assert.ok(state.archive_retry_not_before_ms >= w.clock + 19_000 - 5000, 'the archive\'s Retry-After is honoured');
  w.accountsReady = true; w.revision++; w.clock = state.archive_retry_not_before_ms + 1;
  state = (await refresh(w, state)).state;
  assert.ok(state.last_refresh.errors.includes('listing:EXPIRED'));
  assert.equal(state.paging, null);
  w.clock = state.archive_retry_not_before_ms + 1;
  state = (await refresh(w, state)).state;
  assert.equal(state.listing.count, 450); assert.equal(state.listing.revision, w.revision);
});

test('the node asking to slow down pauses every node read; a replaced ledger puts every balance in doubt', async () => {
  const w = world();
  let state = await warm(w);
  w.fail = (url, from) => from === 'node' && url.pathname.startsWith('/v2/account/') ? new Response('slow down', {status: 429, headers: {'retry-after': '90'}}) : null;
  state = {...state, rows: state.rows.map(row => row[0] === made(80) ? [...row.slice(0, 6), w.slot, row[7]] : row)};
  w.clock += 60_000;
  const {state: limited, requests} = await refresh(w, state);
  assert.equal(requests.filter(request => request.path.startsWith('/v2/account/')).length, 1);
  assert.ok(limited.retry_not_before_ms >= w.clock + 80_000);
  assert.equal(due(limited, w.clock + 60_000, DEFAULT_LIMITS), false);
  w.fail = () => null;
  // The node's slot goes far backwards: a replaced ledger.
  w.slot -= 1000; w.clock = limited.retry_not_before_ms + 1;
  const replaced = (await refresh(w, limited, {budget: 1500})).state;
  assert.equal(replaced.last_refresh.replaced, true); assert.equal(replaced.relist, 'replaced');
  assert.ok(shown(replaced).counts.rechecking > 150);
});

test('stored state is trusted only in its exact shape, and one stored list always renders the same answer', async () => {
  const w = world();
  const state = await warm(w);
  assert.doesNotThrow(() => validateState(JSON.parse(JSON.stringify(state))));
  for (const broken of [{...state, schema: 'x'}, {...state, rows: [...state.rows, state.rows[0]]}, {...state, rows: [[made(1), 1, null, '5', null, 1, null, 0]]},
    {...state, tracking: {...state.tracking, from_slot: state.tracking.slot + 1}}, {...state, hourly: [[1]]}, {...state, rows: [['bad', null, null, null, null, null, null, 0]]}])
    assert.throws(() => validateState(JSON.parse(JSON.stringify(broken))));
  assert.equal(JSON.stringify(publicSnapshot(state)), JSON.stringify(publicSnapshot(JSON.parse(JSON.stringify(state)))));
  // The browser's checks agree with what the server writes.
  assert.deepEqual(SNAPSHOT_FLAGS, ACCOUNT_FLAGS); assert.deepEqual(LIST_FLAGS, ACCOUNT_FLAGS);
  assert.deepEqual(publicSnapshot(state).columns, SNAPSHOT_COLUMNS);
  assert.equal(publicSnapshot(state).schema, ACCOUNTS_SNAPSHOT_SCHEMA);
  assert.equal(MAX_SNAPSHOT_ROWS, DEFAULT_LIMITS.maxAccounts + 1000);
});

test('planBalanceReads: never read first, then wallets dropped from the largest, producers, changed, the oldest, inside the cap', () => {
  const row = (index, extra) => [made(index), {address: made(index), firstSeenSlot: index, firstSeenMs: null, balance: '1', balanceSlot: 10, readAt: T0, changedSlot: null, flags: 0, ...extra}];
  const rows = new Map([row(1, {balance: null, balanceSlot: null, readAt: null}), row(2, {}), row(3, {flags: ACCOUNT_FLAGS.validator}), row(4, {changedSlot: 12}),
    row(5, {readAt: T0 - 2_000_000}), row(6, {}), row(7, {balanceSlot: 5})]);
  const plan = planBalanceReads(rows, {dropped: new Set([made(2)]), now: T0, gapSlot: 6, cap: 24, limits: DEFAULT_LIMITS}).map(item => item.address);
  assert.deepEqual(plan, [made(1), made(2), made(3), made(4), made(5), made(7)]);
  assert.equal(planBalanceReads(rows, {now: T0, cap: 2, limits: DEFAULT_LIMITS}).length, 2);
});

// ---- The handler: the store, the lease, the answer and its headers, the log -------------------------

function handlerFor(w, {store = createMemoryStore(), limits = {}, edgeCache = true, logs = []} = {}) {
  let id = 0;
  const handler = createAccountsSnapshotHandler({store, fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, origins: ORIGINS, limits, edgeCache,
    log: line => logs.push(line), randomId: () => 'lease-' + ++id});
  return {handler, store, logs};
}
const ask = (handler, headers = {}, context, path = '/.netlify/functions/accounts', method = 'GET') =>
  handler(new Request('https://explorer.test' + path, {method, headers}), context);

test('the handler: the first visitor waits for the first build; then the list is served with an ETag, a short CDN life, and 304 when unchanged', async () => {
  const w = world();
  const {handler, logs} = handlerFor(w);
  // The first visitor's short budget: the node's largest wallets and the start of the listing.
  const early = await ask(handler);
  assert.equal(early.status, 200);
  assert.equal(validateAccountsSnapshot(await early.json()).listing.status, 'listing');
  assert.equal(JSON.parse(logs[0]).accounts_refresh.mode, 'initial');
  w.clock += DEFAULT_LIMITS.listingFreshMs;
  const first = await ask(handler);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(first.headers.get('netlify-cdn-cache-control'), 'public, s-maxage=5');
  assert.equal(first.headers.get('netlify-vary'), 'query');
  assert.equal(first.headers.get('x-xeris-network'), 'mainnet'); assert.equal(first.headers.get('x-xeris-chain-id'), CHAIN);
  const tag = first.headers.get('etag');
  assert.match(tag, /^"acc2-[a-f0-9]{24}"$/);
  const body = validateAccountsSnapshot(await first.json());
  assert.equal(body.counts.listed, 306); assert.equal(body.listing.status, 'complete');
  assert.equal(logs.length, 2);
  const line = JSON.parse(logs[1]).accounts_refresh;
  assert.equal(line.mode, 'sync'); assert.equal(line.outcome, 'written'); assert.ok(line.requests > 0); assert.ok(line.duration_ms <= DEFAULT_LIMITS.invocationBudgetMs);
  // Unchanged: 304, no body, and nothing the CDN may keep.
  const again = await ask(handler, {'if-none-match': tag});
  assert.equal(again.status, 304); assert.equal(await again.text(), '');
  assert.equal(again.headers.get('netlify-cdn-cache-control'), null);
  assert.equal(again.headers.get('etag'), tag);
  assert.equal((await ask(handler, {'if-none-match': 'W/' + tag + ', "other"'})).status, 304);
  assert.equal((await ask(handler, {'if-none-match': '"other"'})).status, 200);
  // Without the edge cache, no CDN header at all.
  const plain = handlerFor(w, {edgeCache: false});
  assert.equal((await ask(plain.handler)).headers.get('netlify-cdn-cache-control'), null);
});

test('the handler: only GET at its own address without a query; every error is no-store', async () => {
  const w = world();
  const {handler} = handlerFor(w);
  for (const [path, method, status] of [['/.netlify/functions/accounts', 'POST', 405], ['/.netlify/functions/accounts?x=1', 'GET', 400], ['/.netlify/functions/other', 'GET', 404]]) {
    const response = await ask(handler, {}, undefined, path, method);
    assert.equal(response.status, status, path + ' ' + method);
    assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0');
    assert.equal(response.headers.get('netlify-cdn-cache-control'), null);
  }
  assert.equal(w.requests.length, 0);
  // A first build that cannot read the node: 503 "building", retry in 5 s, never cached.
  w.fail = () => 'drop';
  const building = await ask(handler);
  assert.equal(building.status, 503); assert.equal(building.headers.get('retry-after'), '5');
  assert.equal(building.headers.get('cache-control'), 'no-store, max-age=0'); assert.equal(building.headers.get('netlify-cdn-cache-control'), null);
  assert.equal((await building.json()).status, 'building');
});

test('the handler: a due list is served at once and refreshed after the answer; one refresh at a time across instances', async () => {
  const w = world();
  const store = createMemoryStore(), logs = [];
  const one = handlerFor(w, {store, logs}), two = handlerFor(w, {store, logs});
  await ask(one.handler);
  w.clock += 60_000;
  const pending = [];
  const context = {waitUntil: promise => pending.push(promise)};
  const served = await ask(one.handler, {}, context);
  assert.equal(served.status, 200); assert.equal(served.headers.get('x-xeris-refreshing'), '1');
  // A second instance sees the lease and leaves the refresh alone.
  const other = await ask(two.handler, {}, {waitUntil: promise => pending.push(promise)});
  assert.equal(other.status, 200);
  await Promise.all(pending);
  const outcomes = logs.map(line => JSON.parse(line).accounts_refresh.outcome);
  assert.deepEqual(outcomes.slice(1).sort(), ['lease_held', 'written']);
  // The lease is given back after the refresh.
  assert.equal(JSON.parse(store.entries.get(LEASE_KEY).data).until_ms, 0);
});

test('the handler: the hourly request cap stops refreshes and says until when', async () => {
  const w = world();
  const store = createMemoryStore(), logs = [];
  const {handler} = handlerFor(w, {store, logs, limits: {hourlyRequestCap: 18}});
  let before = 0;
  for (let index = 0; index < 5 && !logs.some(line => JSON.parse(line).accounts_refresh.outcome === 'hourly_cap'); index++) {
    before = w.requests.length; await ask(handler); w.clock += 20_000;
  }
  const last = JSON.parse(logs.at(-1)).accounts_refresh;
  assert.equal(last.outcome, 'hourly_cap'); assert.equal(w.requests.length, before, 'no request past the cap');
  assert.ok(w.requests.length <= 18, 'the cap holds across refreshes');
  const state = JSON.parse(store.entries.get(STATE_KEY).data);
  assert.ok(hourlyRequests(state, w.clock) > 0);
  assert.ok(state.retry_not_before_ms > w.clock, 'the next try waits for the hour to roll on');
});

test('the handler: Blobs calls that hang end at their own deadlines, inside the invocation\'s budget', async () => {
  const w = world();
  const hang = () => new Promise(() => {});
  const logs = [];
  const limits = {storeTimeoutMs: 60, storeWriteTimeoutMs: 80};
  // A store that never answers: 503 within the read deadline, logged once without detail.
  const stuck = handlerFor(w, {store: {getWithMetadata: hang, set: hang}, logs, limits});
  let started = performance.now();
  const response = await ask(stuck.handler);
  assert.equal(response.status, 503);
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual(logs.map(line => JSON.parse(line)), [{accounts_store: 'unavailable'}]);
  // A store whose state write hangs: the refresh ends at the write deadline and keeps serving what it had.
  const memory = createMemoryStore();
  const slowWrite = {getWithMetadata: memory.getWithMetadata.bind(memory), set: (key, value, options) => key === STATE_KEY && w.blockWrites ? hang() : memory.set(key, value, options)};
  const writes = handlerFor(w, {store: slowWrite, logs, limits});
  await ask(writes.handler);
  w.blockWrites = true; w.clock += 60_000;
  started = performance.now();
  const served = await ask(writes.handler);
  assert.equal(served.status, 200);
  assert.ok(performance.now() - started < 2000);
  assert.equal(JSON.parse(logs.at(-1)).accounts_refresh.outcome, 'failed:STORE');
  // The SDK's own fetch is bounded per call and ends with the invocation.
  const controller = new AbortController();
  const slow = boundedFetch((input, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))), controller.signal, 50);
  await assert.rejects(slow('https://blobs.test/x'), error => error.name === 'TimeoutError');
  const ended = boundedFetch((input, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))), controller.signal, 10_000);
  const waiting = ended('https://blobs.test/y');
  controller.abort();
  await assert.rejects(waiting, /aborted/);
});

test('the handler: one log line per refresh attempt, with counts and codes and never an address', async () => {
  const w = world();
  const logs = [];
  const {handler} = handlerFor(w, {logs});
  await ask(handler);
  for (let index = 0; index < 3; index++) { w.transfer(made(index + 100), made(index + 101)); w.index(); w.clock += 61_000; await ask(handler); }
  w.fail = (url, from) => from === 'node' && url.pathname === '/v2/stats' ? 'drop' : null;
  w.clock += 61_000; await ask(handler);
  assert.equal(logs.length, 5);
  const lines = logs.map(line => JSON.parse(line).accounts_refresh);
  for (const line of lines) {
    assert.ok(['initial', 'sync', 'background'].includes(line.mode));
    assert.ok(Number.isInteger(line.duration_ms) && Number.isInteger(line.requests));
  }
  assert.equal(lines.at(-1).outcome, 'failed:TRANSPORT');
  assert.ok(lines.slice(1, 4).every(line => line.outcome === 'written' && line.match === 'matched'));
  const text = logs.join('\n');
  for (const address of w.accounts.keys()) assert.ok(!text.includes(address), 'no address in the log');
  assert.doesNotMatch(text, /https?:\/\//);
});

test('scale: 30,000 wallets are listed whole, every refresh stays inside its request cap, and the answer stays inside 6 MiB', async () => {
  const w = world({wallets: 30_000, latency: {node: 80, archive: 250}});
  let state = null, refreshes = 0, most = 0;
  while (!state?.listing) {
    const before = w.requests.length;
    ({state} = await refresh(w, state));
    most = Math.max(most, w.requests.length - before);
    w.clock += 10_000; refreshes++;
    assert.ok(refreshes < 60);
  }
  assert.equal(state.listing.count, 30_000); assert.equal(state.listing.truncated, false);
  assert.ok(most <= DEFAULT_LIMITS.maxRequestsPerRefresh);
  const text = JSON.stringify(publicSnapshot(state));
  assert.ok(text.length < 6_291_456, `the answer is ${text.length} bytes`);
  const snapshot = validateAccountsSnapshot(JSON.parse(text));
  assert.equal(snapshot.counts.listed, 30_000);
  // Balances are read from the next refresh on, inside the cap.
  w.clock += 20_000;
  const {state: next, requests} = await refresh(w, state);
  assert.ok(requests.length <= DEFAULT_LIMITS.maxRequestsPerRefresh); assert.ok(next.last_refresh.balance_reads > 0);
});

test('matchActivity on its own: matched, behind and coverage gaps', async () => {
  const w = world();
  const state = (await refresh(w, null)).state;
  const gate = () => createRequestGate({fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, deadlineMs: w.clock + 60_000});
  w.transfer(made(1), made(2)); w.index();
  let result = await matchActivity(gate(), ARCHIVE, state.tracking, {maxActivityPages: 5, minimumMs: 750, clock: w.now});
  assert.equal(result.status, 'matched'); assert.equal(result.transactions.length, 1);
  result = await matchActivity(gate(), ARCHIVE, {...state.tracking, slot: w.archiveTip + 10}, {maxActivityPages: 5, minimumMs: 750, clock: w.now});
  assert.equal(result.status, 'behind');
  result = await matchActivity(gate(), ARCHIVE, {...state.tracking, revision: w.revision - 1}, {maxActivityPages: 5, minimumMs: 750, clock: w.now});
  assert.deepEqual([result.status, result.reason], ['gap', 'coverage']);
  result = await matchActivity(gate(), ARCHIVE, {...state.tracking, count: state.tracking.count + 5}, {maxActivityPages: 5, minimumMs: 750, clock: w.now});
  assert.deepEqual([result.status, result.reason], ['gap', 'counts']);
  assert.ok(new UpstreamError('X', 'y') instanceof Error);
});

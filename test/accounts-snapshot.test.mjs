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
  matchActivity, mergeListing, planBalanceReads, pacingFor, isAddress, rawU64, boundedFetch, due, hourlyRequests, countHour, mergeHourly, capHour, judgedAt, accountsStoreScope,
  nodePace, DEFAULT_LIMITS, STATE_KEY, LEASE_KEY, MARK_KEY, ACCOUNT_FLAGS, SNAPSHOT_COLUMNS, UpstreamError,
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
  // `effects` and `receipt`: what the archive keeps from the node's receipt (receipt_effects, receipt), when given.
  w.tx = ({signer, named, types, slot = ++w.slot, effects, receipt}) => {
    const position = w.positions.get(slot) ?? 0; w.positions.set(slot, position + 1);
    const tx = {slot, position, signature: made(1_000_000 + w.txs.length) + 'x', signer, addresses: [...new Set([signer, ...named])].sort(), types, time: T0 + slot,
      effects, receipt};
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
          instructions: tx.types.map((type, index) => ({index, program_id: SYSTEM, decoded: {type}})),
          ...(tx.effects !== undefined ? {receipt_effects: tx.effects} : {}), ...(tx.receipt !== undefined ? {receipt: tx.receipt} : {})}))});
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
// listing is then taken as fresh, so a test's own refreshes start with no listing due. The archive has indexed every
// block the node has made meanwhile: this world's node makes a block only with a transaction, so an archive left a few
// blocks behind it would be a halted chain whose last blocks are never checked, and matching would fall behind.
async function warm(w, state = null, {limit = 80, limits = DEFAULT_LIMITS} = {}) {
  for (let index = 0; index < limit; index++) {
    w.index();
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
  // A timer that fires a millisecond early never brings two starts closer than the spacing.
  const early = world(), earlySleep = async ms => { early.clock += Math.max(1, ms - 1); };
  const hasty = createRequestGate({fetchImpl: early.fetch, clock: early.now, sleep: earlySleep, spacingMs: 500, deadlineMs: early.clock + 60_000});
  for (let index = 0; index < 3; index++) await hasty.get(NODE + '/v2/stats');
  const gaps = early.requests.slice(1).map((request, index) => request.at - early.requests[index].at);
  assert.ok(gaps.length === 2 && gaps.every(gap => gap >= 500), String(gaps));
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
  assert.deepEqual([DEFAULT_LIMITS.spacingMs, DEFAULT_LIMITS.warmSpacingMs], [250, 500]);
  w.clock += 60_000;
  const before = w.requests.length;
  ({state} = await refresh(w, state));
  const steady = w.requests.slice(before);
  assert.ok(steady.length > 3 && state.last_refresh.balance_reads <= DEFAULT_LIMITS.maxBalanceReads);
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
  // At most the few oldest (so rotation never stalls) and the producers whose read is due (their balances change every
  // block) come before the wallets activity named, which are read in the same refresh.
  const named = [made(200), made(201)], producers = [made(0), made(1), made(2)];
  assert.ok(named.every(address => reads.includes(address)), 'the wallets named are read at once');
  const ahead = reads.slice(0, Math.min(...named.map(address => reads.indexOf(address))));
  assert.ok(ahead.filter(address => !producers.includes(address)).length <= DEFAULT_LIMITS.rotationReads, JSON.stringify(ahead));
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
  // Skipped for lack of time: the same. (The node's three reads, 500 ms apart, leave too little for an archive page.)
  w.transfer(made(14), made(15)); w.index(); w.clock += 60_000;
  const before = state.tracking;
  state = (await refresh(w, state, {budget: 2400})).state;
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
  // The listing goes on where it stopped, 10 s later, until it is whole.
  for (let index = 0; index < 3 && state.paging; index++) { w.clock += DEFAULT_LIMITS.listingFreshMs; state = (await refresh(w, state)).state; }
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
  for (let index = 0; index < 3 && state.paging; index++) { w.clock += DEFAULT_LIMITS.listingFreshMs; state = (await refresh(w, state)).state; }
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

test('planBalanceReads: never read first, then wallets dropped from the largest, the oldest few, producers, changed, the other oldest, inside the cap', () => {
  const row = (index, extra) => [made(index), {address: made(index), firstSeenSlot: index, firstSeenMs: null, balance: '1', balanceSlot: 10, readAt: T0, changedSlot: null, flags: 0, ...extra}];
  const old = DEFAULT_LIMITS.validatorReadAfterMs + 1;
  const rows = new Map([row(1, {balance: null, balanceSlot: null, readAt: null}), row(2, {}), row(3, {flags: ACCOUNT_FLAGS.validator, readAt: T0 - old}), row(4, {changedSlot: 12}),
    row(5, {readAt: T0 - 2_000_000}), row(6, {}), row(7, {balanceSlot: 5})]);
  const plan = planBalanceReads(rows, {dropped: new Set([made(2)]), now: T0, gapSlot: 6, cap: 24, limits: DEFAULT_LIMITS}).map(item => item.address);
  // made(5) (read 33 minutes ago) and made(7) (read before a gap) are the oldest: ahead of the producer and the changed wallet.
  assert.equal(DEFAULT_LIMITS.rotationReads, 3);
  assert.deepEqual(plan, [made(1), made(2), made(5), made(7), made(3), made(4)]);
  assert.equal(planBalanceReads(rows, {now: T0, cap: 2, limits: DEFAULT_LIMITS}).length, 2);
  // Without that reserve the oldest come last, as before.
  assert.deepEqual(planBalanceReads(rows, {dropped: new Set([made(2)]), now: T0, gapSlot: 6, cap: 24, limits: {...DEFAULT_LIMITS, rotationReads: 0}}).map(item => item.address),
    [made(1), made(2), made(3), made(4), made(5), made(7)]);
  // A producer read less than validatorReadAfterMs ago waits, unless a transaction named it.
  const recent = new Map([row(3, {flags: ACCOUNT_FLAGS.validator, readAt: T0 - 60_000}), row(8, {flags: ACCOUNT_FLAGS.validator, readAt: T0 - 60_000, changedSlot: 12})]);
  assert.deepEqual(planBalanceReads(recent, {now: T0, cap: 24, limits: DEFAULT_LIMITS}).map(item => item.address), [made(8)]);
  assert.deepEqual(planBalanceReads(recent, {now: T0 + DEFAULT_LIMITS.validatorReadAfterMs, cap: 24, limits: DEFAULT_LIMITS}).map(item => item.address), [made(3), made(8)]);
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

// ---- Round 3: a state that cannot be written, the receipt's wallets, the age rule when served, previews ----------

test('the handler: a state write that keeps failing (an error, a conflict, a hang) keeps the lease as a growing backoff, and the lease counts the hour so the cap holds', async () => {
  const hang = () => new Promise(() => {});
  const CAP = 120, HOUR = 3_600_000;
  for (const [how, firstWritten] of [['error', true], ['conflict', true], ['hang', true], ['error', false], ['hang', false]]) {
    const w = world(), memory = createMemoryStore(), name = `${how}${firstWritten ? '' : ', never written'}`;
    // Each log line with the world's time it was written at.
    const lines = {items: [], push(line) { this.items.push({at: w.clock, ...JSON.parse(line).accounts_refresh}); }};
    const store = {getWithMetadata: (key, options) => memory.getWithMetadata(key, options), set: (key, value, options) => {
      if (key !== STATE_KEY || !w.failWrites) return memory.set(key, value, options);
      if (how === 'error') return Promise.reject(Object.assign(new Error('blobs unavailable'), {code: 'STORE'}));
      return how === 'conflict' ? Promise.resolve({modified: false}) : hang();
    }};
    const {handler} = handlerFor(w, {store, logs: lines, limits: {hourlyRequestCap: CAP, storeTimeoutMs: 30, storeWriteTimeoutMs: 30}});
    if (firstWritten) { await ask(handler); assert.equal(lines.items[0].outcome, 'written', name); }
    w.failWrites = true;
    const start = w.clock, expected = how === 'conflict' ? 'conflict' : 'failed:STORE';
    // A visitor every 2 seconds for 90 minutes: each is answered at once, with what was last written (or "building").
    while (w.clock < start + 90 * 60_000) {
      w.clock += 2_000;
      const response = await ask(handler);
      assert.equal(response.status, firstWritten ? 200 : 503, name);
    }
    // At most the cap in any rolling hour, the requests of the first write included.
    const times = w.requests.map(request => request.at);
    for (let first = 0, last = 0; first < times.length; first++) {
      while (last < times.length && times[last] < times[first] + HOUR) last++;
      assert.ok(last - first <= CAP, `${name}: ${last - first} requests in the hour from ${times[first] - start} ms`);
    }
    const failed = lines.items.filter(line => line.outcome === expected);
    assert.ok(failed.length >= 6, name);
    // Each refresh that made requests and saved nothing holds the lease: 15 s, doubled each time in a row, up to 2 minutes.
    failed.forEach((line, index) => {
      assert.ok(line.requests > 0, name);
      assert.equal(line.failures, index + 1, name);
      assert.equal(line.backoff_ms, Math.min(DEFAULT_LIMITS.failureBackoffMaxMs, DEFAULT_LIMITS.failureBackoffMs * 2 ** index), name);
    });
    // No refresh that reads anything starts before the hold of the one before it ends; the visitors in between wait for nothing.
    const working = lines.items.filter(line => line.requests > 0 || line.outcome === 'hourly_cap');
    for (let index = 1; index < working.length; index++) {
      const before = working[index - 1], after = working[index];
      if (before.backoff_ms !== undefined) assert.ok(after.at - after.duration_ms >= before.at + before.backoff_ms, `${name}: refresh ${index} started inside the hold`);
    }
    assert.ok(lines.items.filter(line => line.outcome === 'lease_held').length > 100, name);
    // The cap is reached: the lease is then held until the oldest counted requests leave the hour.
    const capped = lines.items.filter(line => line.outcome === 'hourly_cap');
    assert.ok(capped.length > 0, name);
    for (const line of capped) assert.ok(line.backoff_ms > 0 && line.backoff_ms <= 600_000 && line.requests === 0, name);
    // The hour is counted in the lease record, which can still be written: the state's own count stopped with its last write.
    const lease = JSON.parse(memory.entries.get(LEASE_KEY).data);
    const lastHour = w.requests.filter(request => request.at > w.clock - HOUR).length;
    assert.ok(countHour(lease.hourly, w.clock) >= lastHour, `${name}: the lease counts ${countHour(lease.hourly, w.clock)} of ${lastHour}`);
    assert.ok(lease.failures >= failed.length, name);
    if (firstWritten) assert.ok(hourlyRequests(JSON.parse(memory.entries.get(STATE_KEY).data), w.clock) < lastHour, name);
    else assert.equal(memory.entries.has(STATE_KEY), false, name);
  }
});

test('the handler: once a state write works again the backoff ends and the count goes on from the lease', async () => {
  const w = world(), memory = createMemoryStore(), logs = [];
  const store = {getWithMetadata: (key, options) => memory.getWithMetadata(key, options),
    set: (key, value, options) => key === STATE_KEY && w.failWrites ? Promise.reject(Object.assign(new Error('blobs'), {code: 'STORE'})) : memory.set(key, value, options)};
  const {handler} = handlerFor(w, {store, logs});
  await ask(handler);
  w.failWrites = true;
  for (let index = 0; index < 3; index++) { w.clock += 130_000; await ask(handler); }
  const counted = countHour(JSON.parse(memory.entries.get(LEASE_KEY).data).hourly, w.clock);
  assert.equal(JSON.parse(memory.entries.get(LEASE_KEY).data).failures, 3);
  w.failWrites = false; w.clock += 130_000; await ask(handler);
  const line = JSON.parse(logs.at(-1)).accounts_refresh;
  assert.equal(line.outcome, 'written'); assert.equal(line.backoff_ms, undefined);
  assert.ok(line.hour_requests >= counted, 'the requests only the lease recorded still count');
  const lease = JSON.parse(memory.entries.get(LEASE_KEY).data), state = JSON.parse(memory.entries.get(STATE_KEY).data);
  assert.deepEqual([lease.until_ms, lease.failures], [0, 0]);
  assert.ok(hourlyRequests(state, w.clock) >= counted + line.requests, 'the state now holds the whole hour');
});

test('a transaction\'s receipt names wallets too: they are matched like its own addresses, and one whose receipt cannot be read is left to the age rule', async () => {
  const w = world();
  let state = await warm(w);
  // A contract call naming made(60) and made(61), whose matched receipts (receipt_effects.addresses, as the archive
  // keeps them) also name made(62) and made(63). The archive's own receipt record ({source, evidence}) names nobody.
  w.tx({signer: made(60), named: [made(61)], types: ['contract_call'],
    effects: {source: 'node-receipt-snapshot', snapshot_tip: {slot: w.slot, hash: hashOf(w.slot, w.revision)}, effects: [], addresses: [made(60), made(62), made(63)], validation: {}},
    receipt: {source: 'node-receipt-snapshot', evidence: {slot: w.slot, meta: {instructionOutcomes: [{index: 0, ok: true}], err: null}}}});
  // A transfer whose receipt_effects record cannot be read: the wallets it reaches are not known in full.
  w.tx({signer: made(70), named: [made(71)], types: ['native_transfer'], effects: {addresses: 'garbled'}});
  const last = w.slot;
  w.index(); w.clock += 60_000;
  state = (await refresh(w, state, {limits: NO_READS})).state;
  assert.equal(state.last_refresh.match, 'matched');
  for (const index of [60, 61, 62, 63, 70, 71]) assert.notEqual(rowOf(state, made(index))[6], null, 'marked re-checking: ' + index);
  assert.equal(rowOf(state, made(64))[6], null, 'a wallet nothing names is left as read');
  assert.equal(state.last_refresh.unattributable, 2, 'the contract call and the receipt that cannot be read');
  // The answer names the last such block while a balance shown as current was read before it.
  assert.equal(shown(state).unattributedSlot, last);
  assert.equal(publicSnapshot(state).tracking.unattributed_slot, last);
  // Once every balance shown as current was read at or after it, there is nothing left to say.
  const reread = {...state, rows: state.rows.map(row => row[3] === null || row[6] !== null ? row : [...row.slice(0, 4), Math.max(row[4], last), ...row.slice(5)])};
  assert.equal(publicSnapshot(reread).tracking.unattributed_slot, null);
  // And once the age rule marks every balance, neither.
  const later = validateAccountsSnapshot(JSON.parse(JSON.stringify(publicSnapshot(state, DEFAULT_LIMITS, state.updated_at_ms + 2 * DEFAULT_LIMITS.maxBalanceAgeMs))));
  assert.equal(later.unattributedSlot, null);
  assert.equal(later.counts.rechecking, later.counts.listed - later.counts.pending);
});

test('the age rule is judged when the list is served: a list nobody could refresh for hours marks every balance, with one ETag a minute', async () => {
  const w = world();
  const state = await warm(w), limits = DEFAULT_LIMITS;
  const at = served => JSON.stringify(publicSnapshot(state, limits, judgedAt(state, served)));
  // Within one minute, one answer; the rule is judged at the minute's end, never before the list was written.
  const minute = Math.ceil(state.updated_at_ms / 60_000) * 60_000;
  assert.equal(at(minute + 1_000), at(minute + 59_000));
  assert.equal(judgedAt(state, state.updated_at_ms - 120_000), state.updated_at_ms);
  // A balance is marked at most a minute before it is an hour old, and from then on, even while matching keeps up (here
  // the list is as written but its match is as recent as the answer: a list refreshed every minute whose rotation lags).
  const reads = state.rows.filter(row => row[3] !== null).map(row => row[5]).sort((a, b) => a - b);
  const oldest = reads[0], newest = reads.at(-1);
  const kept = served => ({...state, tracking: {...state.tracking, checked_through_ms: judgedAt(state, served)}});
  const rechecking = served => publicSnapshot(kept(served), limits, judgedAt(state, served)).balances.rechecking;
  assert.equal(rechecking(oldest + limits.maxBalanceAgeMs - 61_000), 0);
  assert.ok(rechecking(oldest + limits.maxBalanceAgeMs + 1) > 0);
  assert.equal(rechecking(newest + limits.maxBalanceAgeMs + 1), reads.length);
  // As written, the newest block checked is as old as the list (this archive holds every block the node has): once it
  // is more than matchLagMs old, matching is behind, and each balance read more than matchLagMs before the answer is
  // marked. That is judged at the start of the answer's minute: never before it is so, and at most a minute after.
  const asWritten = served => JSON.parse(at(served)).balances.rechecking, checked = state.tracking.checked_through_ms;
  assert.equal(checked, state.last_refresh.at_ms, 'a refresh that matched every block the node has checked through its own start');
  assert.equal(asWritten(checked + limits.matchLagMs), 0);
  for (const served of [checked + limits.matchLagMs + 60_001, newest + limits.matchLagMs + 60_001]) {
    const lagAt = judgedAt(state, served) - 60_000, older = reads.filter(read => lagAt - read > limits.matchLagMs).length;
    assert.ok(lagAt <= served && older > 0); assert.equal(asWritten(served), older);
  }
  assert.equal(asWritten(newest + limits.matchLagMs + 60_001), reads.length);
  // Through the handler: the node is down for two hours, so the stored list stays as written.
  const memory = createMemoryStore();
  await memory.set(STATE_KEY, JSON.stringify(state));
  const {handler} = handlerFor(w, {store: memory});
  w.fail = () => 'drop';
  w.clock = state.updated_at_ms + 2 * 3_600_000;
  w.clock += 60_000 - w.clock % 60_000 + 5_000; // five seconds into a minute
  const first = await ask(handler);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-xeris-data-state'), 'stale'); assert.equal(first.headers.get('x-xeris-refreshing'), '1');
  const body = validateAccountsSnapshot(await first.json());
  assert.equal(body.counts.rechecking, reads.length, 'no balance read hours ago is shown as current');
  assert.equal(body.recheckAfterMs, limits.maxBalanceAgeMs);
  // Later in the same minute: the same ETag, so an unchanged list is a 304.
  w.clock += 40_000;
  const again = await ask(handler, {'if-none-match': first.headers.get('etag')});
  assert.equal(again.status, 304); assert.equal(again.headers.get('etag'), first.headers.get('etag'));
  assert.equal(again.headers.get('x-xeris-data-state'), 'stale');
});

test('deploy previews keep a list of their own: only a production deploy opens the site\'s store, and each refresh\'s log line names the store', async () => {
  assert.equal(accountsStoreScope({deploy: {context: 'production'}}), 'site');
  assert.equal(accountsStoreScope(undefined, 'production'), 'site');
  for (const [context, environment] of [[{deploy: {context: 'deploy-preview'}}, 'production'], [{deploy: {context: 'branch-deploy'}}, null], [undefined, 'deploy-preview'],
    [undefined, 'branch-deploy'], [undefined, 'dev'], [undefined, undefined], [{}, null], [{deploy: {context: 7}}, null]])
    assert.equal(accountsStoreScope(context, environment), 'deploy', JSON.stringify([context, environment]));
  // The store the function file opens: the site's store for production only, a store of the deploy otherwise, with the
  // same name and options. The function file itself exports nothing but its handler.
  const {openAccountsStore} = await import('../src/accounts-snapshot.mjs');
  assert.deepEqual(Object.keys(await import('../netlify/functions/accounts.mjs')), ['default']);
  const opened = [], blobs = {getStore: options => { opened.push(['site', options]); return 'site-store'; },
    getDeployStore: options => { opened.push(['deploy', options]); return 'deploy-store'; }};
  const fetch = () => null;
  assert.equal(await openAccountsStore({fetch, context: {deploy: {context: 'production'}}}, {blobs, environment: undefined}), 'site-store');
  assert.equal(await openAccountsStore({fetch, context: {deploy: {context: 'deploy-preview'}}}, {blobs, environment: 'production'}), 'deploy-store');
  assert.equal(await openAccountsStore({fetch, context: undefined}, {blobs, environment: 'branch-deploy'}), 'deploy-store');
  assert.equal(await openAccountsStore({fetch, context: undefined}, {blobs, environment: undefined}), 'deploy-store');
  assert.deepEqual(opened.map(([scope, options]) => [scope, options.name, options.consistency, options.fetch === fetch]),
    [['site', 'xeris-explorer-accounts', 'strong', true], ...Array(3).fill(['deploy', 'xeris-explorer-accounts', 'strong', true])]);
  // The log line says which store a refresh used.
  const w = world(), logs = [];
  const handler = createAccountsSnapshotHandler({store: createMemoryStore(), fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, origins: ORIGINS,
    log: line => logs.push(line), storeScope: context => accountsStoreScope(context, 'production')});
  await ask(handler, {}, {deploy: {context: 'deploy-preview'}});
  w.clock += DEFAULT_LIMITS.listingFreshMs;
  await ask(handler, {}, {deploy: {context: 'production'}});
  assert.deepEqual(logs.map(line => JSON.parse(line).accounts_refresh.store), ['deploy', 'site']);
});

/* ---- Round 4: matching that falls behind, the exposed flag, the deploy cap, an unreadable lease, lost releases ---------- */

test('the check clock: a refresh dates the newest block its matching reached from the node\'s slot and the chain\'s pace, never late; one that does not reach the archive\'s tip says why and leaves the clock where it was', async () => {
  const w = world();
  let state = await warm(w);
  assert.equal(state.last_refresh.lag, null); assert.equal(state.tracking.stalls, 0);
  // This archive holds every block the node has: every transaction made before the refresh began is matched.
  assert.equal(state.tracking.checked_through_ms, state.last_refresh.at_ms);
  // When each block was made: `blocks` makes `count` of them evenly over the `wait` before now.
  const madeAt = new Map();
  const blocks = (count, wait) => {
    const from = w.slot;
    for (let k = 1; k <= count; k++) madeAt.set(from + k, w.clock - wait + Math.round(k * wait / count));
    w.slot += count;
  };
  // One refresh, `wait` after the last: `expected` is the lag it reports (null: it kept up).
  const step = async (expected, change = () => {}, wait = 61_000) => {
    w.clock += wait; change(wait);
    const before = state.tracking;
    state = (await refresh(w, state, {limits: NO_READS})).state;
    assert.equal(state.last_refresh.lag, expected, `lag ${expected}: ${JSON.stringify(state.last_refresh)}`);
    assert.equal(state.tracking.stalls, expected ? before.stalls + 1 : 0, `stalls after ${expected}`);
    assert.ok(state.tracking.checked_through_ms >= before.checked_through_ms, 'the clock never goes back');
    return before;
  };
  // Balances marked for the lag alone, out of all that could be (NO_READS: no balance is read again; every one was read
  // in the warm-up). Wallets a matched transaction named stay marked for that until they are read again.
  const unchanged = () => new Set(state.rows.filter(row => row[3] !== null && row[6] === null).map(row => row[0]));
  const marked = () => publicSnapshot(state, DEFAULT_LIMITS, state.updated_at_ms).rows
    .filter(row => row[5] & ACCOUNT_FLAGS.rechecking && unchanged().has(row[0])).length;
  // Those read more than matchLagMs before the answer: all but the node's largest, read in every refresh.
  const readLongAgo = () => state.rows.filter(row => unchanged().has(row[0]) && state.updated_at_ms - row[5] > DEFAULT_LIMITS.matchLagMs).length;
  // A halted chain whose every block is matched keeps up: checked through each refresh's start.
  await step(null); assert.equal(state.tracking.checked_through_ms, state.last_refresh.at_ms);
  // Normal running: about 18 blocks a minute, the archive 20 blocks behind the node (12 to 26 in round 5's live reads), with
  // and without transactions. The clock is the archive's tip block's time, a few seconds early, never late, and the
  // answer is well inside matchLagMs.
  for (let index = 0; index < 6; index++) {
    await step(null, wait => {
      if (index === 2) w.transfer(made(20), made(21));
      blocks(index ? 18 : 25, wait); w.archiveTip = w.slot - 20;
    });
    const truth = madeAt.get(state.tracking.slot), checked = state.tracking.checked_through_ms;
    assert.ok(checked <= truth && truth - checked < 15_000, `step ${index}: checked ${checked - truth} ms from the tip block's time`);
    assert.ok(state.updated_at_ms - checked < DEFAULT_LIMITS.matchLagMs / 2); assert.equal(marked(), 0);
  }
  assert.ok(state.node.pace_ms > 3_000 && state.node.pace_ms < 4_000, `the measured pace: ${state.node.pace_ms} ms a block`);
  // An archive more than matchLagSlots behind the node: the refresh says so ('far'), and the clock is that block's
  // time, so it is already that much older.
  await step('far', wait => { blocks(18, wait); w.archiveTip = w.slot - DEFAULT_LIMITS.matchLagSlots - 1; });
  const far = state.tracking.checked_through_ms;
  assert.ok(far <= madeAt.get(state.tracking.slot) && state.last_refresh.at_ms - far > DEFAULT_LIMITS.matchLagSlots * 3_000);
  // The archive stands still while the node moves on; says it is stale while its tip is behind the node's slot; answers
  // from behind the baseline; cannot be read; is not asked, in the pause after that failure: the clock stays.
  await step('still', wait => blocks(18, wait));
  await step('stale', wait => { blocks(18, wait); w.archiveTip = w.slot - 10; w.stale = true; });
  await step('behind', wait => { blocks(18, wait); w.stale = false; w.archiveTip = state.tracking.slot - 3; });
  await step('coverage', wait => { blocks(18, wait); w.archiveTip = w.slot; w.fail = (url, from) => from === 'archive' ? 'drop' : null; });
  assert.deepEqual(state.last_refresh.errors, ['coverage:TRANSPORT']);
  // The last answer's word that the archive was current is not served while it cannot be read.
  assert.equal(publicSnapshot(state).archive.stale, true);
  await step('paused', () => { w.fail = () => null; }, 10_000);
  assert.equal(state.tracking.stalls, 6); assert.equal(state.tracking.checked_through_ms, far);
  // Five minutes on, matching is behind: every balance read more than matchLagMs before the answer is marked.
  assert.ok(state.updated_at_ms - far > DEFAULT_LIMITS.matchLagMs); assert.ok(readLongAgo() > 150); assert.equal(marked(), readLongAgo());
  // Matching that cannot finish leaves it too, and keeps its own count for the gap it turns into.
  w.transfer(made(22), made(23)); w.index();
  await step('incomplete', () => { w.fail = (url, from) => from === 'archive' && url.pathname === '/history/transactions' ? 'drop' : null; });
  assert.equal(state.tracking.incomplete, 1); assert.equal(state.tracking.checked_through_ms, far);
  // An archive that says it is stale but holds every block the (halted) node has: matched through the refresh's start.
  await step('stale', () => { w.fail = () => null; w.index(); w.stale = true; });
  assert.equal(state.tracking.checked_through_ms, state.last_refresh.at_ms); assert.equal(marked(), 0);
  // Once it keeps up again the archive's word is served again.
  await step(null, () => { w.stale = false; });
  assert.equal(publicSnapshot(state).archive.stale, false); assert.equal(state.tracking.checked_through_ms, state.last_refresh.at_ms);
  assert.deepEqual([state.tracking.incomplete, state.tracking.stalls], [0, 0]);
  // A chain that halts while the archive stays a few blocks behind it, saying nothing: nothing moves, so the clock keeps
  // the time of the archive's tip block, and matching falls behind once that is matchLagMs ago (round 5: 535 s unsaid).
  await step(null, wait => { blocks(18, wait); w.archiveTip = w.slot - 15; });
  const halted = state.tracking.checked_through_ms;
  for (let minute = 1; minute <= 4; minute++) await step(null);
  assert.equal(state.tracking.checked_through_ms, halted, 'a halt does not move the clock while blocks are unmatched');
  assert.ok(readLongAgo() > 150); assert.equal(marked(), readLongAgo());
  // Then the archive indexes the halted node's last blocks: checked through the refresh's start.
  await step(null, () => w.index());
  assert.equal(state.tracking.checked_through_ms, state.last_refresh.at_ms); assert.equal(marked(), 0);
});

test('nodePace: when the node\'s slot was first seen, and the chain\'s pace measured between refreshes, smoothed and bounded', () => {
  const limits = DEFAULT_LIMITS, at = T0;
  // No record (a first refresh, or a list from before these fields): seen now, at limits.blockMs.
  assert.deepEqual(nodePace(null, {slot: 100}, at, limits), {seenAt: at, pace: limits.blockMs});
  assert.deepEqual(nodePace({slot: 100, observed_at_ms: at - 60_000}, {slot: 118}, at, limits), {seenAt: at, pace: limits.blockMs});
  // The same slot (a halt): first seen when it was first seen, at the pace so far.
  assert.deepEqual(nodePace({slot: 100, seen_at_ms: at - 300_000, pace_ms: 3_300}, {slot: 100}, at, limits), {seenAt: at - 300_000, pace: 3_300});
  // A slot further on: seen now; a measure counts an eighth.
  assert.deepEqual(nodePace({slot: 100, seen_at_ms: at - 60_000, pace_ms: 3_400}, {slot: 120}, at, limits), {seenAt: at, pace: Math.round((7 * 3_400 + 3_000) / 8)});
  // A measure across a halt, or refreshes moments apart, counts at most twice or half the pace so far.
  assert.equal(nodePace({slot: 100, seen_at_ms: at - 3_600_000, pace_ms: 3_400}, {slot: 101}, at, limits).pace, Math.round((7 * 3_400 + 6_800) / 8));
  assert.equal(nodePace({slot: 100, seen_at_ms: at - 1_000, pace_ms: 3_400}, {slot: 200}, at, limits).pace, Math.round((7 * 3_400 + 1_700) / 8));
  // A slot that went back (a replaced ledger), or a record from a clock ahead of this one: seen now, nothing measured.
  assert.deepEqual(nodePace({slot: 100, seen_at_ms: at - 60_000, pace_ms: 3_300}, {slot: 90}, at, limits), {seenAt: at, pace: 3_300});
  assert.deepEqual(nodePace({slot: 100, seen_at_ms: at + 60_000, pace_ms: 3_300}, {slot: 120}, at, limits), {seenAt: at, pace: 3_300});
});

test('matching lag is judged when the list is served: once the newest block checked is more than matchLagMs old, every balance read longer ago than that is marked Re-checking, and the answer says through which block and when it was made', async () => {
  const w = world();
  let state = await warm(w);
  // The archive goes down while the node works (a block every 3.4 s): the list is still written every minute, and the
  // node's largest balances are read every time, but nothing is matched.
  w.fail = (url, from) => from === 'archive' ? 'drop' : null;
  const checked = state.tracking.checked_through_ms, limits = DEFAULT_LIMITS;
  const rechecking = served => served.rows.filter(row => row[1] !== null && row[5] & ACCOUNT_FLAGS.rechecking).length;
  const older = (current, at, ms) => current.rows.filter(row => row[3] !== null && (row[6] !== null || at - row[5] > ms)).length;
  const behindFrom = [];
  for (let minute = 1; minute <= 7; minute++) {
    w.clock += 60_000; w.slot += 18;
    state = (await refresh(w, state, {limits: NO_READS})).state;
    const at = state.updated_at_ms, served = publicSnapshot(state, limits, at);
    assert.equal(served.tracking.checked_through_ms, checked); assert.equal(served.tracking.through_slot, state.tracking.slot);
    if (at - checked <= limits.matchLagMs) assert.equal(rechecking(served), 0, `minute ${minute}: inside the tolerance`);
    else {
      behindFrom.push(minute);
      // Every balance read more than matchLagMs before the answer is marked; the largest, read in this refresh, are not.
      assert.equal(rechecking(served), older(state, at, limits.matchLagMs), `minute ${minute}`);
      assert.ok(rechecking(served) > 200);
      for (const row of served.rows) if (row[5] & ACCOUNT_FLAGS.largest) assert.equal(row[5] & ACCOUNT_FLAGS.rechecking, 0);
    }
  }
  // Four minutes after the last block checked was made (round 4: five minutes after a refresh that kept up began).
  assert.equal(behindFrom[0], 4);
  // The browser reads both fields.
  const list = shown(state);
  assert.deepEqual([list.throughSlot, list.checkedThroughMs, list.matchClock], [state.tracking.slot, checked, true]);
  // The same list once matching keeps up again marks nothing for it.
  const caughtUp = {...state, tracking: {...state.tracking, checked_through_ms: state.updated_at_ms - 1_000}};
  assert.equal(rechecking(publicSnapshot(caughtUp, limits, caughtUp.updated_at_ms)), 0);
  // Not known since the baseline began (null): the same as a block that is too old.
  const never = {...state, tracking: {...state.tracking, checked_through_ms: null}};
  assert.equal(rechecking(publicSnapshot(never, limits, state.updated_at_ms)), older(state, state.updated_at_ms, limits.matchLagMs));
  assert.equal(shown(never).checkedThroughMs, null);
  // A stored list without the field: the answer says null, so the page counts matching as behind until a refresh dates it.
  const older2 = {...state, tracking: (({checked_through_ms, ...rest}) => rest)(state.tracking)};
  assert.equal(publicSnapshot(validateState(JSON.parse(JSON.stringify(older2)), limits), limits, state.updated_at_ms).tracking.checked_through_ms, null);
});

test('a balance shown as current but read before a matched transaction with effects it may not name is served with the exposed flag; a marked one is not', async () => {
  const w = world();
  let state = await warm(w);
  w.tx({signer: made(40), named: [made(41)], types: ['contract_call']});
  const slot = w.slot;
  w.index(); w.clock += 60_000;
  state = (await refresh(w, state, {limits: NO_READS})).state;
  const served = publicSnapshot(state), flags = new Map(served.rows.map(row => [row[0], row[5]]));
  assert.equal(served.tracking.unattributed_slot, slot);
  for (const address of [made(40), made(41)]) assert.equal(flags.get(address) & (ACCOUNT_FLAGS.rechecking | ACCOUNT_FLAGS.exposed), ACCOUNT_FLAGS.rechecking, 'named: Re-checking');
  assert.equal(flags.get(made(50)) & ACCOUNT_FLAGS.exposed, ACCOUNT_FLAGS.exposed, 'read before it and shown as current');
  for (const row of served.rows) {
    if (row[1] === null) assert.equal(row[5] & ACCOUNT_FLAGS.exposed, 0, 'unread');
    else if (row[2] >= slot) assert.equal(row[5] & ACCOUNT_FLAGS.exposed, 0, 'read at or after it');
    else assert.equal(row[5] & (ACCOUNT_FLAGS.exposed | ACCOUNT_FLAGS.rechecking) && 1, 1, 'every balance read before it is marked one way or the other');
  }
  assert.ok(served.rows.filter(row => row[5] & ACCOUNT_FLAGS.exposed).length > 150);
  // The browser keeps the flag; stored rows never hold it.
  assert.equal(shown(state).rows.find(row => row.address === made(50)).flags & SNAPSHOT_FLAGS.exposed, SNAPSHOT_FLAGS.exposed);
  for (const row of state.rows) assert.equal(row[7] & (ACCOUNT_FLAGS.exposed | ACCOUNT_FLAGS.rechecking), 0);
  // Past the hour every balance is Re-checking and none is exposed.
  const late = publicSnapshot(state, DEFAULT_LIMITS, state.updated_at_ms + 2 * DEFAULT_LIMITS.maxBalanceAgeMs);
  assert.equal(late.rows.filter(row => row[5] & ACCOUNT_FLAGS.exposed).length, 0); assert.equal(late.tracking.unattributed_slot, null);
});

test('the hourly cap: production\'s store has the site\'s cap, every other store (a deploy preview, a branch deploy, a local run) a much smaller one', async () => {
  assert.deepEqual([DEFAULT_LIMITS.hourlyRequestCap, DEFAULT_LIMITS.deployHourlyRequestCap], [2_400, 300]);
  const counted = {};
  for (const scope of ['deploy', 'site', null]) {
    const w = world(), logs = [];
    let id = 0;
    const handler = createAccountsSnapshotHandler({store: createMemoryStore(), fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, origins: ORIGINS, edgeCache: false,
      log: line => logs.push(JSON.parse(line).accounts_refresh), randomId: () => 'lease-' + ++id, storeScope: () => scope,
      limits: {deployHourlyRequestCap: 90, hourlyRequestCap: 600}});
    // A visitor every 5 s for 20 minutes, through the warm-up.
    for (let index = 0; index < 240; index++) { await ask(handler); w.clock += 5_000; }
    counted[scope] = {requests: w.requests.length, capped: logs.filter(line => line.outcome === 'hourly_cap').length};
    if (scope) assert.ok(logs.every(line => line.store === scope));
  }
  assert.ok(counted.deploy.requests <= 90 && counted.deploy.capped > 0, JSON.stringify(counted));
  assert.ok(counted.site.requests > 90 && counted.site.requests <= 600, JSON.stringify(counted));
  // A handler that cannot tell its store (no storeScope) keeps the site's cap: production's function always says.
  assert.equal(counted[null].requests, counted.site.requests);
});

test('the handler: a lease that is there but cannot be read is replaced by one that holds as long as a lease may, with the longest backoff after it, and nothing is refreshed then', async () => {
  for (const unreadable of ['{not json', JSON.stringify({id: 'x', until_ms: 'soon', hourly: [], failures: 0}), JSON.stringify({id: 'x', until_ms: 1, hourly: 'many', failures: 0})]) {
    const w = world(), memory = createMemoryStore(), logs = [];
    const store = {getWithMetadata: (key, options) => memory.getWithMetadata(key, options),
      set: (key, value, options) => key === STATE_KEY && w.failWrites ? Promise.reject(Object.assign(new Error('blobs'), {code: 'STORE'})) : memory.set(key, value, options)};
    const {handler} = handlerFor(w, {store, logs});
    await ask(handler);
    assert.equal(JSON.parse(logs.at(-1)).accounts_refresh.outcome, 'written');
    await memory.set(LEASE_KEY, unreadable);
    w.clock += 61_000;
    const requests = w.requests.length, at = w.clock;
    assert.equal((await ask(handler)).status, 200, 'the list is still served');
    const line = JSON.parse(logs.at(-1)).accounts_refresh;
    assert.deepEqual([line.outcome, line.backoff_ms, line.failures, line.requests], ['lease_unreadable', 600_000, 4, 0], unreadable);
    assert.equal(w.requests.length, requests, 'no request');
    // Its hour is never started from nothing: the refresh mark's hour (the last refresh at its whole allowance) merged with
    // the list's, and one refresh more at its whole allowance for a refresh whose mark may not have landed yet.
    const lease = JSON.parse(memory.entries.get(LEASE_KEY).data), listed = JSON.parse(memory.entries.get(STATE_KEY).data);
    const mark = JSON.parse(memory.entries.get(MARK_KEY).data);
    assert.deepEqual([lease.until_ms, lease.failures], [at + 600_000, 4]);
    assert.ok(countHour(mark.hourly, at) >= countHour(listed.hourly, at), 'the mark counts the last refresh at its whole allowance');
    assert.equal(countHour(lease.hourly, at), countHour(mergeHourly(at, mark.hourly, listed.hourly), at) + DEFAULT_LIMITS.maxRequestsPerRefresh);
    assert.equal(line.hour_requests, countHour(lease.hourly, at), 'the log line says the hour it counts');
    // While it holds, nothing is refreshed.
    for (let index = 0; index < 9; index++) { w.clock += 60_000; await ask(handler); }
    assert.equal(w.requests.length, requests);
    assert.ok(logs.slice(-9).every(item => JSON.parse(item).accounts_refresh.outcome === 'lease_held'));
    // After it, a refresh that saves nothing holds the lease for the longest backoff at once.
    w.clock = at + 600_001; w.failWrites = true;
    await ask(handler);
    const after = JSON.parse(logs.at(-1)).accounts_refresh;
    assert.deepEqual([after.outcome, after.failures, after.backoff_ms > 0 && after.backoff_ms <= DEFAULT_LIMITS.failureBackoffMaxMs], ['failed:STORE', 5, true]);
    assert.ok(after.requests > 0);
  }
});

test('the handler: with every lease release lost and every state write failing, the hour never counts past the cap, and refreshes start again as old requests leave it', async () => {
  const CAP = 120, HOUR = 3_600_000;
  for (const how of ['error', 'hang']) {
    const w = world(), memory = createMemoryStore(), logs = {items: [], push(line) { this.items.push({at: w.clock, ...JSON.parse(line).accounts_refresh}); }};
    let lost = 0;
    const store = {getWithMetadata: (key, options) => memory.getWithMetadata(key, options), set: (key, value, options) => {
      if (key === STATE_KEY && w.failWrites) return how === 'error' ? Promise.reject(Object.assign(new Error('blobs'), {code: 'STORE'})) : new Promise(() => {});
      // A release writes the lease under the id it was taken with: every one of them is lost.
      const held = memory.entries.get(LEASE_KEY);
      if (key === LEASE_KEY && held && JSON.parse(held.data).id === JSON.parse(value).id) {
        lost++;
        return how === 'error' ? Promise.reject(Object.assign(new Error('blobs'), {code: 'STORE'})) : new Promise(() => {});
      }
      return memory.set(key, value, options);
    }};
    const {handler} = handlerFor(w, {store, logs, limits: {hourlyRequestCap: CAP, storeTimeoutMs: 5, storeWriteTimeoutMs: 5}});
    await ask(handler);
    w.failWrites = true;
    const start = w.clock;
    // A visitor every 5 s for two and a half hours.
    while (w.clock < start + 150 * 60_000) {
      w.clock += 5_000;
      await ask(handler);
      const lease = JSON.parse(memory.entries.get(LEASE_KEY).data);
      assert.ok(countHour(lease.hourly, w.clock) <= CAP, `${how}: the lease counts ${countHour(lease.hourly, w.clock)}`);
    }
    assert.ok(lost > 10, how);
    // At most the cap in any rolling hour.
    const times = w.requests.map(request => request.at);
    for (let first = 0, last = 0; first < times.length; first++) {
      while (last < times.length && times[last] < times[first] + HOUR) last++;
      assert.ok(last - first <= CAP, `${how}: ${last - first} requests in the hour from ${times[first] - start} ms`);
    }
    // The cap is reached, and refreshes start again once the requests counted first leave the hour (65 minutes of
    // five-minute buckets), not an hour after the last visitor.
    const working = logs.items.filter(line => line.requests > 0), capped = logs.items.filter(line => line.outcome === 'hourly_cap');
    assert.ok(capped.length > 0, how);
    const firstCap = capped[0].at, resumed = working.find(line => line.at > firstCap);
    assert.ok(resumed && resumed.at - working[0].at <= 72 * 60_000, `${how}: resumed ${resumed && (resumed.at - working[0].at) / 60_000} min after the first`);
    assert.ok(working.filter(line => line.at > start + 90 * 60_000).length > 0, `${how}: still refreshing in the last hour`);
  }
});

/* ---- Round 5: the check clock, an hour never started from nothing ---------------------------------------------------- */

test('the handler: a lease record that cannot be read, or is lost, while state writes fail never starts the hour from nothing: a deploy\'s store stays inside its cap in every rolling hour', async () => {
  const HOUR = 3_600_000, CAP = DEFAULT_LIMITS.deployHourlyRequestCap;
  for (const how of ['unreadable', 'lost']) {
    const w = world(), memory = createMemoryStore(), logs = [];
    await memory.set(STATE_KEY, JSON.stringify(await warm(w)));
    const store = {getWithMetadata: (key, options) => memory.getWithMetadata(key, options),
      set: (key, value, options) => key === STATE_KEY && w.failWrites ? Promise.reject(Object.assign(new Error('blobs'), {code: 'STORE'})) : memory.set(key, value, options)};
    let id = 0;
    const handler = createAccountsSnapshotHandler({store, fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, origins: ORIGINS, edgeCache: false,
      log: line => logs.push({at: w.clock, ...JSON.parse(line).accounts_refresh}), randomId: () => 'lease-' + ++id, storeScope: () => 'deploy'});
    // Every state write fails from the start; a visitor every 5 s for two and a half hours, a transfer a minute. Twenty-five
    // minutes in (the hour's cap reached by then), the lease record reads back as text that cannot be read, or is gone.
    w.failWrites = true;
    const start = w.clock, before = w.requests.length;
    let broken = false;
    while (w.clock < start + 150 * 60_000) {
      w.clock += 5_000;
      if (w.clock % 60_000 < 5_000) { w.transfer(made(20 + (w.clock / 60_000 % 40 | 0)), made(80 + (w.clock / 60_000 % 40 | 0))); w.index(); }
      if (!broken && w.clock - start >= 25 * 60_000) {
        broken = true;
        if (how === 'lost') memory.entries.delete(LEASE_KEY);
        else memory.entries.set(LEASE_KEY, {...memory.entries.get(LEASE_KEY), data: '{garbled'});
      }
      const pending = [];
      await handler(new Request('https://explorer.test/.netlify/functions/accounts'), {waitUntil: promise => pending.push(promise)});
      await Promise.all(pending);
    }
    assert.ok(logs.some(line => line.outcome === 'hourly_cap'), how);
    if (how === 'unreadable') assert.ok(logs.some(line => line.outcome === 'lease_unreadable'), how);
    // At most the cap in any rolling hour (round 5: 343 and 465 requests).
    const times = w.requests.slice(before).map(request => request.at);
    let worst = 0;
    for (let first = 0, last = 0; first < times.length; first++) {
      while (last < times.length && times[last] < times[first] + HOUR) last++;
      worst = Math.max(worst, last - first);
    }
    assert.ok(worst <= CAP, `${how}: ${worst} requests in one hour`);
    // And refreshes go on once the hour counted for the lost record has passed.
    assert.ok(times.some(at => at > start + 100 * 60_000), `${how}: refreshing again later`);
  }
});

/* ---- Round 6: the refresh mark ------------------------------------------------------------------------------------ */

// The most requests in any rolling hour among request times (ms, in order).
const worstHour = times => {
  let worst = 0;
  for (let first = 0, last = 0; first < times.length; first++) {
    while (last < times.length && times[last] < times[first] + 3_600_000) last++;
    worst = Math.max(worst, last - first);
  }
  return worst;
};
// A handler over `memory` whose state writes fail while `w.failWrites` is set; log lines keep the world's time they were written at.
function markedHandler(w, memory, scope, logs) {
  const store = {getWithMetadata: (key, options) => memory.getWithMetadata(key, options),
    set: (key, value, options) => key === STATE_KEY && w.failWrites ? Promise.reject(Object.assign(new Error('blobs'), {code: 'STORE'})) : memory.set(key, value, options)};
  let id = 0;
  return createAccountsSnapshotHandler({store, fetchImpl: w.fetch, clock: w.now, sleep: w.sleep, origins: ORIGINS, edgeCache: false,
    log: line => logs.push({at: w.clock, ...JSON.parse(line).accounts_refresh}), randomId: () => 'lease-' + ++id, storeScope: () => scope});
}
const visit = async handler => {
  const pending = [];
  const response = await handler(new Request('https://explorer.test/.netlify/functions/accounts'), {waitUntil: promise => pending.push(promise)});
  await Promise.all(pending);
  return response;
};

test('the handler: every refresh writes the refresh mark before its first request; with the lease record gone the hour is the mark\'s, and a store with neither a mark nor a list starts from nothing only on an instance that has counted none of its requests', async () => {
  const w = world(), memory = createMemoryStore(), logs = [];
  const handler = markedHandler(w, memory, 'deploy', logs);
  // A new store: no lease record, no mark, no list. The first build starts from nothing, and marks itself first.
  let requestsAtMark = null;
  const set = memory.set.bind(memory);
  memory.set = (key, value, options) => { if (key === MARK_KEY && requestsAtMark === null) requestsAtMark = w.requests.length; return set(key, value, options); };
  await visit(handler);
  assert.equal(requestsAtMark, 0, 'the mark is written before the first request');
  const first = JSON.parse(memory.entries.get(MARK_KEY).data);
  assert.deepEqual(Object.keys(first).sort(), ['failures', 'hourly', 'started_ms']);
  assert.equal(countHour(first.hourly, w.clock), DEFAULT_LIMITS.maxRequestsPerRefresh, 'the first build counted at its whole allowance');
  assert.equal(logs[0].hour_requests, w.requests.length, 'the log line counts the requests made, its own included');
  // State writes fail from now on, and the lease record is lost: the next refresh counts the mark's hour and one refresh more.
  w.failWrites = true; w.clock += 61_000;
  memory.entries.delete(LEASE_KEY);
  const before = JSON.parse(memory.entries.get(MARK_KEY).data), at = w.clock;
  await visit(handler);
  const line = logs.at(-1);
  assert.equal(line.outcome, 'failed:STORE');
  const lease = JSON.parse(memory.entries.get(LEASE_KEY).data), listed = JSON.parse(memory.entries.get(STATE_KEY).data);
  assert.ok(countHour(lease.hourly, w.clock) >= countHour(mergeHourly(at, before.hourly, listed.hourly), at) + DEFAULT_LIMITS.maxRequestsPerRefresh + line.requests);
  assert.equal(line.failures, 1);
  // The mark also keeps how many refreshes in a row had failed before the last one started, and a lease record that is
  // lost takes its backoff count from it: none had here, so after the next loss a failure counts as the first again.
  const mark = JSON.parse(memory.entries.get(MARK_KEY).data);
  assert.equal(mark.failures, 0, 'the refreshes in a row that failed before this one');
  memory.entries.delete(LEASE_KEY); w.clock += 20_000;
  await visit(handler);
  assert.deepEqual([logs.at(-1).outcome, logs.at(-1).failures], ['failed:STORE', 1]);
  // With the list, the lease record and the mark all gone, the store looks new. This instance has counted its requests
  // in the last 65 minutes, so its hour goes on from its own count (the hour as its last refresh left it, which the lease
  // record held), and one refresh more for a refresh whose mark may not have landed. Round 6 started it from nothing.
  const kept = JSON.parse(memory.entries.get(LEASE_KEY).data);
  assert.ok(countHour(kept.hourly, w.clock) > 2 * DEFAULT_LIMITS.maxRequestsPerRefresh, 'the hour so far, two lost records included');
  for (const key of [STATE_KEY, LEASE_KEY, MARK_KEY]) memory.entries.delete(key);
  w.failWrites = false; w.clock += 20_000;
  await visit(handler);
  assert.equal(logs.at(-1).mode, 'initial'); assert.equal(logs.at(-1).outcome, 'written');
  const goesOn = countHour(kept.hourly, w.clock) + DEFAULT_LIMITS.maxRequestsPerRefresh + logs.at(-1).requests;
  assert.equal(countHour(JSON.parse(memory.entries.get(STATE_KEY).data).hourly, w.clock), goesOn, 'the same instance: not from nothing');
  assert.equal(logs.at(-1).hour_requests, goesOn);
  // A new instance (a cold start, or another instance) has counted nothing of this store: to it the store is new, and
  // the hour starts from nothing. Nothing else can carry the hour then.
  for (const key of [STATE_KEY, LEASE_KEY, MARK_KEY]) memory.entries.delete(key);
  const fresh = [], newcomer = markedHandler(w, memory, 'deploy', fresh);
  w.clock += 20_000;
  await visit(newcomer);
  assert.deepEqual([fresh.at(-1).mode, fresh.at(-1).outcome], ['initial', 'written']);
  assert.equal(countHour(JSON.parse(memory.entries.get(STATE_KEY).data).hourly, w.clock), fresh.at(-1).requests, 'a new instance: from nothing');
  // A mark that cannot be read, with no list and no lease record, counts the hour as full.
  for (const key of [STATE_KEY, LEASE_KEY]) memory.entries.delete(key);
  memory.entries.set(MARK_KEY, {...memory.entries.get(MARK_KEY), data: '{garbled'});
  const requests = w.requests.length; w.clock += 20_000;
  await visit(handler);
  assert.deepEqual([logs.at(-1).outcome, logs.at(-1).hour_requests, w.requests.length], ['hourly_cap', DEFAULT_LIMITS.deployHourlyRequestCap, requests]);
});

test('the handler: a deploy\'s store with no list, every state write failing and its lease record deleted every 5, 10 or 16 minutes stays inside its cap in every rolling hour, and its log never counts fewer requests than were made', async () => {
  const HOUR = 3_600_000, CAP = DEFAULT_LIMITS.deployHourlyRequestCap;
  for (const every of [5, 10, 16]) {
    const w = world(), memory = createMemoryStore(), logs = [];
    const handler = markedHandler(w, memory, 'deploy', logs);
    // A new preview whose state writes always fail, so it never stores a list. A visitor every 5 s for three hours, a
    // transfer a minute, and every `every` minutes the lease record is deleted (round 5: 336 to 480 requests in an hour).
    w.failWrites = true;
    const start = w.clock;
    let deleted = start;
    while (w.clock < start + 180 * 60_000) {
      w.clock += 5_000;
      if (w.clock % 60_000 < 5_000) { w.transfer(made(20 + (w.clock / 60_000 % 40 | 0)), made(80 + (w.clock / 60_000 % 40 | 0))); w.index(); }
      if (w.clock - deleted >= every * 60_000) { deleted = w.clock; memory.entries.delete(LEASE_KEY); }
      assert.equal((await visit(handler)).status, 503, 'nothing to serve but "building"');
    }
    const times = w.requests.map(request => request.at);
    assert.ok(worstHour(times) <= CAP, `every ${every} min: ${worstHour(times)} requests in one hour`);
    // Every line that counts the hour counts at least the requests made in the hour before it (round 5: 32 to 72 logged).
    const counted = logs.filter(line => line.hour_requests !== undefined);
    assert.ok(counted.length > 20, `every ${every} min`);
    for (const line of counted) {
      const made = times.filter(at => at > line.at - HOUR && at <= line.at).length;
      assert.ok(line.hour_requests >= made, `every ${every} min: logged ${line.hour_requests}, made ${made} at ${(line.at - start) / 60_000} min`);
    }
    // A pause at the cap ends as the hour rolls on: no stretch of more than 66 minutes passes without the first build being
    // tried again (each loss counts one refresh more than may have run, so repeated losses fill the hour sooner).
    const tried = [start, ...times, start + 180 * 60_000];
    for (let index = 1; index < tried.length; index++)
      assert.ok(tried[index] - tried[index - 1] <= 66 * 60_000, `every ${every} min: nothing tried from ${(tried[index - 1] - start) / 60_000} min`);
  }
});

test('the handler: a lease record lost or garbled while the site is quiet costs no refresh: the hour comes from the refresh mark, so time in which no refresh ran counts for nothing', async () => {
  for (const scope of ['site', 'deploy']) for (const quietMin of [2, 30, 240]) for (const loss of ['deleted', 'garbled']) {
    const name = `${scope}, quiet ${quietMin} min, ${loss}`;
    const w = world(), memory = createMemoryStore(), logs = [];
    await memory.set(STATE_KEY, JSON.stringify(await warm(w)));
    const handler = markedHandler(w, memory, scope, logs);
    // Ten visitors a minute apart, with a transfer each, and every state write working.
    for (let index = 0; index < 10; index++) { w.clock += 60_000; w.transfer(made(20 + index), made(60 + index)); w.index(); await visit(handler); }
    assert.ok(logs.every(line => line.outcome === 'written'), name);
    // A quiet spell, at the end of which the lease record is deleted or garbled. Then a visitor a minute.
    w.clock += quietMin * 60_000;
    if (loss === 'deleted') memory.entries.delete(LEASE_KEY);
    else memory.entries.set(LEASE_KEY, {...memory.entries.get(LEASE_KEY), data: '{garbled'});
    const back = w.clock, from = logs.length;
    let written = null;
    for (let index = 0; index < 30 && written === null; index++) {
      await visit(handler);
      written = logs.slice(from).find(line => line.outcome === 'written')?.at ?? null;
      w.clock += 60_000;
    }
    // Deleted: the first visitor's refresh runs. Garbled: the record is replaced by a 10-minute hold, and the first visitor
    // after it refreshes. Round 5 counted the spell as refreshes that might have run: 42 to 64 minutes with no new list.
    assert.ok(written !== null, name);
    const after = written - back;
    if (loss === 'deleted') assert.ok(after < 60_000, `${name}: first written ${after / 60_000} min after`);
    else assert.ok(after >= 600_000 && after < 12 * 60_000, `${name}: first written ${after / 60_000} min after`);
    assert.ok(!logs.slice(from).some(line => line.outcome === 'hourly_cap'), name);
  }
});

/* ---- Round 7: the instance's own count of the hour ---------------------------------------------------------------- */

// A handler over `memory` like markedHandler's, with the store's records lost on a schedule (`spec`): the lease record
// and the mark deleted (or garbled) together every `every` seconds, at the first lease read after that (or at any store
// call or upstream request, `anytime`); the mark deleted on its own every `markEvery` seconds; mark writes that say they
// landed and did not (`markLost`); or the lease record and the mark lost right after every release (`afterRelease`).
function lossyHandler(w, memory, scope, logs, spec) {
  let last = w.clock, markLast = w.clock;
  const ids = new Set();
  const hit = (key, how) => {
    if (how === 'delete') memory.entries.delete(key);
    else if (how === 'garble' && memory.entries.has(key)) memory.entries.set(key, {...memory.entries.get(key), data: '{garbled'});
  };
  const tick = () => {
    if (spec.every && w.clock - last >= spec.every * 1_000) { last = w.clock; hit(LEASE_KEY, spec.lease); hit(MARK_KEY, spec.mark); }
    if (spec.markEvery && w.clock - markLast >= spec.markEvery * 1_000) { markLast = w.clock; hit(MARK_KEY, 'delete'); }
  };
  const store = {
    getWithMetadata: (key, options) => { if (spec.anytime || key === LEASE_KEY) tick(); return memory.getWithMetadata(key, options); },
    set: async (key, value, options) => {
      if (spec.anytime) tick();
      if (key === STATE_KEY && w.failWrites) throw Object.assign(new Error('blobs'), {code: 'STORE'});
      if (key === MARK_KEY && spec.markLost) return {modified: true, etag: '"lost"'};
      if (key === LEASE_KEY) {
        const id = JSON.parse(value).id, release = ids.has(id);
        ids.add(id);
        const result = await memory.set(key, value, options);
        if (release && spec.afterRelease) { hit(LEASE_KEY, 'delete'); hit(MARK_KEY, spec.afterRelease); }
        return result;
      }
      return memory.set(key, value, options);
    },
  };
  let id = 0;
  const fetchImpl = (input, init) => { if (spec.anytime) tick(); return w.fetch(input, init); };
  return createAccountsSnapshotHandler({store, fetchImpl, clock: w.now, sleep: w.sleep, origins: ORIGINS, edgeCache: false,
    log: line => logs.push({at: w.clock, ...JSON.parse(line).accounts_refresh}), randomId: () => 'lease-' + ++id, storeScope: () => scope});
}
// Every log line that counts the hour counts at least the requests made in the hour before it, and never more than the cap.
function assertHonest(logs, times, cap, name) {
  const counted = logs.filter(line => line.hour_requests !== undefined);
  assert.ok(counted.length > 10, name);
  for (const line of counted) {
    const made = times.filter(at => at > line.at - 3_600_000 && at <= line.at).length;
    assert.ok(line.hour_requests >= made && line.hour_requests <= cap, `${name}: logged ${line.hour_requests}, made ${made}, cap ${cap}`);
  }
}

test('capHour: a count merged from several records is trimmed to the cap oldest first, so at every later moment it is the smaller of the merged count and the cap', () => {
  const at = T0 - T0 % 300_000, cap = 300;
  // Under the cap: the merged count as it is.
  assert.deepEqual(capHour([[at - 600_000, 40], [at, 60]], at, cap), [[at - 600_000, 40], [at, 60]]);
  // Over it (the same requests counted where a refresh started in one record and where it ended in another): oldest first.
  const merged = mergeHourly(at, [[at - 1_200_000, 120], [at - 600_000, 30]], [[at - 900_000, 150], [at - 300_000, 90], [at, 30]]);
  assert.equal(countHour(merged, at), 420);
  const capped = capHour(merged, at, cap);
  assert.deepEqual(capped, [[at - 900_000, 150], [at - 600_000, 30], [at - 300_000, 90], [at, 30]]);
  for (let t = at; t <= at + 4_200_000; t += 60_000) assert.equal(countHour(capped, t), Math.min(countHour(merged, t), cap), `${(t - at) / 60_000} min on`);
  // A bucket partly cut, and buckets outside the hour left out.
  assert.deepEqual(capHour([[at - 4_200_000, 500], [at - 600_000, 200], [at, 200]], at, cap), [[at - 600_000, 100], [at, 200]]);
});

test('the handler: a deploy\'s store with no list, every state write failing, and its lease record and refresh mark both lost (together every 100 s, 5 or 13 minutes, on schedules of their own, with mark writes that do not land, or after every refresh) stays inside its cap in every rolling hour, and its log never counts fewer requests than were made', async () => {
  const CAP = DEFAULT_LIMITS.deployHourlyRequestCap;
  const cases = [
    ['together every 100 s', {every: 100, lease: 'delete', mark: 'delete'}],
    ['together every 5 min', {every: 300, lease: 'delete', mark: 'delete'}],
    ['together every 13 min', {every: 780, lease: 'delete', mark: 'delete'}],
    ['together every 5 min, at any store call or request', {every: 300, lease: 'delete', mark: 'delete', anytime: true}],
    ['the lease record every 5 min, the mark every 7 min', {every: 300, lease: 'delete', markEvery: 420}],
    ['the lease record every 100 s, mark writes lost', {every: 100, lease: 'delete', markLost: true}],
    ['both after every release', {afterRelease: 'delete'}],
    ['together every 5 min, a stored state that fails its checks', {every: 300, lease: 'delete', mark: 'delete', garbled: true}],
  ];
  for (const [name, spec] of cases) {
    const w = world(), memory = createMemoryStore(), logs = [];
    if (spec.garbled) await memory.set(STATE_KEY, '{"not":"a state"}');
    const handler = lossyHandler(w, memory, 'deploy', logs, spec);
    // A new preview whose state writes always fail, so it never stores a list: a visitor every 5 s for three hours and a
    // transfer a minute. Round 6 made 344 to 864 requests in a rolling hour here, and 3,288 with both lost after every
    // refresh, while its log said at most 80.
    w.failWrites = true;
    const start = w.clock;
    while (w.clock < start + 180 * 60_000) {
      w.clock += 5_000;
      if (w.clock % 60_000 < 5_000) { w.transfer(made(20 + (w.clock / 60_000 % 40 | 0)), made(80 + (w.clock / 60_000 % 40 | 0))); w.index(); }
      assert.equal((await visit(handler)).status, 503, `${name}: nothing to serve but "building"`);
    }
    const times = w.requests.map(request => request.at);
    assert.ok(worstHour(times) <= CAP, `${name}: ${worstHour(times)} requests in one hour`);
    assertHonest(logs, times, CAP, name);
    // The pause at the cap ends as the hour rolls on: the first build is still tried in the last hour.
    assert.ok(times.some(at => at > start + 120 * 60_000), `${name}: refreshing again later`);
  }
});

test('the handler: production\'s store with a stored list, every state write failing, a visit every 2 s, and its lease record and refresh mark lost every 5 s or after every refresh stays inside its cap in every rolling hour: the hour no longer rests on the backoff spacing refreshes', async () => {
  const CAP = DEFAULT_LIMITS.hourlyRequestCap;
  const cases = [
    ['the lease record deleted and the mark garbled every 5 s', {every: 5, lease: 'delete', mark: 'garble'}],
    ['the lease record deleted after every release, the mark garbled', {afterRelease: 'garble'}],
    ['both deleted after every release', {afterRelease: 'delete'}],
  ];
  for (const [name, spec] of cases) {
    const w = world(), memory = createMemoryStore(), logs = [];
    await memory.set(STATE_KEY, JSON.stringify(await warm(w)));
    const handler = lossyHandler(w, memory, 'site', logs, spec);
    // Without a mark that can be read, round 6 counted one refresh per 15 s since the list fell due, as the backoff would
    // space them; with the lease record lost too, refreshes ran at almost every visit, and the reviewer's model made 2,820
    // and 2,959 requests in a rolling hour against the cap of 2,400.
    w.failWrites = true;
    const start = w.clock;
    while (w.clock < start + 70 * 60_000) {
      w.clock += 2_000;
      if (w.clock % 60_000 < 2_000) { w.transfer(made(20 + (w.clock / 60_000 % 40 | 0)), made(80 + (w.clock / 60_000 % 40 | 0))); w.index(); }
      await visit(handler);
    }
    const times = w.requests.map(request => request.at).filter(at => at > start);
    assert.ok(worstHour(times) <= CAP, `${name}: ${worstHour(times)} requests in one hour`);
    assertHonest(logs, times, CAP, name);
  }
});

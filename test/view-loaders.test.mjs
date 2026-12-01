import test from 'node:test';
import assert from 'node:assert/strict';
import {createBlockTimes} from '../src/chain-time.mjs';
import {loadAccountView, enrichTransactionTimes, loadTransactionsView, dashboardLoader, loadPoolsView, archiveNames} from '../src/view-loaders.mjs';
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b;}); return {promise,resolve,reject}; };
// dashboardLoader catches every callback's throw inside Promise.allSettled, so an assert.fail
// guard there could never fail its test. Guards record their calls instead, and each test
// asserts that none happened.
const guards = () => { const unexpected = []; return {unexpected, never: name => value => { unexpected.push([name, value?.message ?? value]); }}; };

test('account balance renders while slow history remains pending', async () => {
  const history = deferred(), seen = [];
  const cancel = loadAccountView({account: async address => ({address,balance:'0'}),accountTransactions: () => history.promise}, 'owner', 1,
    {account: value => seen.push(value),accountError: assert.fail,history() {},historyError() {}});
  await tick(); assert.deepEqual(seen, [{address:'owner',balance:'0'}]); cancel(); history.resolve({data:[]});
});
test('history failure cannot replace a real balance with zero', async () => {
  const seen = [], errors = [];
  loadAccountView({account: async address => ({address,balance:'200307010815068434'}), accountTransactions: async () => {throw Error('offline');}}, 'owner', 1,
    {account:value=>seen.push(value),accountError:assert.fail,history:assert.fail,historyError:e=>errors.push(e.message)});
  await tick(); assert.equal(seen[0].balance,'200307010815068434'); assert.deepEqual(errors,['offline']);
});
test('account transport failure emits an error without fabricated account data', async () => {
  const values = [], errors = [];
  loadAccountView({account: async () => {throw Error('offline');},accountTransactions:async()=>({data:[]})}, 'owner', 1,
    {account:v=>values.push(v),accountError:e=>errors.push(e.message),history() {},historyError:assert.fail});
  await tick(); assert.deepEqual(values,[]); assert.deepEqual(errors,['offline']);
});
test('responses arriving after navigation cannot update the next account', async () => {
  const a=deferred(),h=deferred(),seen=[];
  const cancel=loadAccountView({account:()=>a.promise,accountTransactions:()=>h.promise},'old',1,
    {account:v=>seen.push(v),history:v=>seen.push(v),accountError:assert.fail,historyError:assert.fail});
  cancel();a.resolve({address:'old',balance:'99'});h.resolve({data:[]});await tick();assert.deepEqual(seen,[]);
});
test('timestamp enrichment times every row with bounded, cached optional reads', async () => {
  let inflight=0,maximum=0;const calls=[];
  const rows=Array.from({length:20},(_,i)=>({signature:String(i),block_slot:i+1}));
  const api={block:async(slot,options)=>{calls.push([slot,options]);maximum=Math.max(maximum,++inflight);await tick();inflight--;return {slot,poh_timestamp:1795000000000+slot};}};
  const times=createBlockTimes({concurrency:4,minIntervalMs:0,sleep:async()=>{},readers:[async slot=>(await api.block(slot,{optional:true})).poh_timestamp]});
  const result=await enrichTransactionTimes(api,rows,()=>true,times);
  assert.ok(maximum>1&&maximum<=4);assert.equal(calls.length,20);assert.deepEqual(calls[0][1],{optional:true});
  assert.deepEqual(result.map(row=>row.timestamp),rows.map(row=>1795000000000+row.block_slot));
  // A block's time never changes: the same rows cost no further reads.
  await enrichTransactionTimes(api,rows,()=>true,times);assert.equal(calls.length,20);
});
test('a block whose time cannot be read leaves its row intact and untimed', async () => {
  const rows=[{signature:'a',block_slot:1},{signature:'b',block_slot:2},{signature:'c',block_slot:2,timestamp:5_000_000_000_000}];
  const api={block:async slot=>{if(slot===1)throw Error('offline');return {slot,poh_timestamp:1795000000000};}};
  const result=await enrichTransactionTimes(api,rows,()=>true,createBlockTimes({minIntervalMs:0,sleep:async()=>{},readers:[async slot=>(await api.block(slot)).poh_timestamp]}));
  assert.equal(result.length,3);assert.equal(result[0].timestamp,undefined);assert.equal(result[1].timestamp,1795000000000);assert.equal(result[2].timestamp,5_000_000_000_000);
});
test('an obsolete transaction page cannot replace the current page', async () => {
  const pending=deferred(),seen=[];
  const cancel=loadTransactionsView({transactions:()=>pending.promise},1,{rows:r=>seen.push(r),error:assert.fail});
  cancel();pending.resolve({data:[]});await tick();assert.deepEqual(seen,[]);
});
test('dashboard refreshes do not overlap or erase other sections on a partial failure', async () => {
  const blocks=deferred();let count=0;const seen=[];const {unexpected,never}=guards();
  const loader=dashboardLoader({blocks:()=>{count++;return blocks.promise},stats:async()=>{throw Error('offline')},transactions:async()=>({data:[]})},
    {blocks:r=>seen.push(r),blocksError:never('blocksError'),stats:never('stats'),statsError:e=>seen.push(e.message),transactions:r=>seen.push(r),transactionsError:never('transactionsError')});
  const one=loader.refresh();await loader.refresh();assert.equal(count,1);blocks.resolve([{slot:1}]);await one;
  assert.deepEqual(unexpected,[]);assert.ok(seen.includes('offline'));assert.ok(seen.some(v=>Array.isArray(v)&&v[0]?.slot===1));loader.dispose();
});
test('a block-time lookup that has not answered never holds the next dashboard refresh', async t => {
  const held = deferred(); let count = 0; const seen = []; const {unexpected, never} = guards();
  // The shared pool, without pacing, so nothing here waits in real time.
  globalThis.XerisExplorerBlockTimes = createBlockTimes({minIntervalMs: 0, sleep: async () => {}, readers: [async slot => (await held.promise).slot === slot ? (await held.promise).poh_timestamp : null]});
  t.after(() => { delete globalThis.XerisExplorerBlockTimes; });
  const loader = dashboardLoader({blocks: async () => { count++; return []; }, stats: async () => ({}),
    transactions: async () => ({data: [{signature: 'a', block_slot: 7}]})},
    {blocks() {}, blocksError: never('blocksError'), stats() {}, statsError: never('statsError'), transactions: rows => seen.push(rows[0].timestamp ?? null), transactionsError: never('transactionsError')});
  await loader.refresh(); await loader.refresh();
  assert.equal(count, 2); assert.deepEqual(seen, [null, null]);
  held.resolve({slot: 7, poh_timestamp: 1_799_000_000_000});
  for (let i = 0; i < 6; i++) await tick();
  // Only the newest lookup may complete the rows; the older one is superseded.
  assert.deepEqual(seen, [null, null, 1_799_000_000_000]); assert.deepEqual(unexpected, []); loader.dispose();
});

// The compiled Pools view (drawn only when the page module cannot load) reads one page of pools and
// the decimals of the tokens on it, never the whole token or pool list.
const NO_WHOLE_LIST = {tokens: () => assert.fail('tokens() reads the whole token list'), pools: () => assert.fail('pools() reads a list of 100'),
  contracts: () => assert.fail('contracts() reads a list')};
test('the compiled Pools view reads one page of 25 and the decimals of its tokens only, never of the network\'s own two', async () => {
  const calls = [], seen = {};
  const api = {...NO_WHOLE_LIST,
    page: async (kind, options) => { calls.push(['page', kind, options]); return {rows: [{pool_id: 'p1', token_a: 'xrs_native', token_b: 'lp_a'}, {pool_id: 'p2', token_a: 'xrs_native', token_b: 'lp_b'}], next: 'p2'}; },
    tokenMeta: async ids => { calls.push(['meta', ids]); return new Map([['xrs_native', {decimals: 9}], ['lp_a', {decimals: 6}], ['lp_b', {decimals: 'x'}]]); }};
  loadPoolsView(api, {pools: rows => { seen.pools = rows; }, error: assert.fail, decimals: value => { seen.decimals = {...value}; }});
  for (let i = 0; i < 6; i++) await tick();
  assert.deepEqual(calls, [['page', 'pools', {limit: 25}], ['meta', ['lp_a', 'lp_b']]], 'wXRS is known without a read');
  assert.equal(seen.pools.length, 2);
  assert.deepEqual(seen.decimals, {xeris_usdc: 6, xrs_native: 9, lp_a: 6});
});
test('pools stay shown when their tokens cannot be looked up, and a failed page is an error, not an empty list', async () => {
  const seen = [];
  loadPoolsView({...NO_WHOLE_LIST, page: async () => ({rows: [{pool_id: 'p1', token_a: 'a', token_b: 'b'}]}), tokenMeta: async () => { throw Error('offline'); }},
    {pools: rows => seen.push(['pools', rows.length]), error: assert.fail, decimals: value => seen.push(['decimals', Object.keys(value).length])});
  for (let i = 0; i < 6; i++) await tick();
  assert.deepEqual(seen, [['pools', 1], ['decimals', 2]], 'the network\'s own two are still known');
  const errors = [];
  loadPoolsView({...NO_WHOLE_LIST, page: async () => { throw Error('offline'); }, tokenMeta: assert.fail},
    {pools: assert.fail, error: e => errors.push(e.message), decimals: value => errors.push(Object.keys(value).length)});
  for (let i = 0; i < 6; i++) await tick();
  assert.deepEqual(errors, ['offline', 2]);
});
test('a page of only the network\'s own pools makes no symbol read at all', async () => {
  let metas = 0, seen = null;
  loadPoolsView({...NO_WHOLE_LIST, page: async () => ({rows: [{pool_id: 'p1', token_a: 'xrs_native', token_b: 'xeris_usdc'}]}), tokenMeta: async () => { metas++; return new Map(); }},
    {pools: () => {}, error: assert.fail, decimals: value => { seen = {...value}; }});
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(metas, 0);
  assert.deepEqual(seen, {xeris_usdc: 6, xrs_native: 9});
});
test('a pools page that arrives after the view has gone emits nothing', async () => {
  const pending = deferred(), seen = [];
  const cancel = loadPoolsView({...NO_WHOLE_LIST, page: () => pending.promise, tokenMeta: async () => new Map()}, {pools: r => seen.push(r), error: e => seen.push(e), decimals: d => seen.push(d)});
  cancel(); pending.resolve({rows: []}); for (let i = 0; i < 6; i++) await tick(); assert.deepEqual(seen, []);
});

test('with the archive\'s client the compiled Pools view names its tokens through the archive, which is asked only once it serves token routes', async () => {
  for (const open of [true, false]) {
    const asked = [], options = [];
    const history = {tokenRoutesAvailable: async () => open, tokenMeta: async ids => { asked.push(ids); return {data: [{token_id: 'lp_a', symbol: 'A', name: 'A', decimals: 6}]}; }};
    const api = {...NO_WHOLE_LIST, page: async () => ({rows: [{pool_id: 'p1', token_a: 'xrs_native', token_b: 'lp_a'}]}),
      tokenMeta: async (ids, given) => { options.push(given); const answer = await given.archive(ids); return new Map((answer?.data || []).map(row => [row.token_id, row])); }};
    let seen = null;
    loadPoolsView(api, {pools: () => {}, error: assert.fail, decimals: value => { seen = {...value}; }}, {history});
    for (let i = 0; i < 8; i++) await tick();
    assert.equal(typeof options[0]?.archive, 'function');
    assert.deepEqual(asked, open ? [['lp_a']] : [], 'no archive request while it has no token routes');
    assert.equal(seen.lp_a, open ? 6 : undefined);
  }
  assert.equal(archiveNames(null), null);
  assert.equal(archiveNames({tokenMeta: async () => null}), null, 'a client without the routes question is never asked');
  assert.equal(await archiveNames({tokenRoutesAvailable: async () => { throw Error('offline'); }, tokenMeta: assert.fail})(['x']), null);
});

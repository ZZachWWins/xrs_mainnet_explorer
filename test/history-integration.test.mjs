import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHistoryClient} from '../src/history-client.mjs';
import {loadHistoryRoute} from '../src/history-views.mjs';
import {createHistoryFunction} from '../netlify/functions/history.mjs';
import {searchDestination} from '../src/navigation.mjs';

const generation='a'.repeat(64);
const coverage={chain_id:'xeris-mainnet-v4',indexed_from:1,tip:{slot:47625,hash:'b'.repeat(64)},counts:{blocks:47625,transactions:16},gaps:[],block_shard_size:1000,list_page_size:100};
const body=data=>({generation,coverage,data});
const response=(data,status=200,network='mainnet',headers={})=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','x-xeris-network':network,'x-xeris-chain-id':'xeris-mainnet-v4',...headers}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const memoryStorage=()=>{const values=new Map();return{getItem:key=>values.has(key)?values.get(key):null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)}};

test('verified history pages remain browsable across a transient reload outage',async()=>{
  const cacheStorage=memoryStorage(),block={slot:47625,hash:'b'.repeat(64),transaction_count:0,transactions:[],proposer:'1'.repeat(32),poh_timestamp:1795545129854};
  let offline=false,clock=1795561609448;const fetchImpl=async path=>{
    if(offline)throw Error('Synthetic outage');
    if(path.endsWith('/coverage'))return response(body(coverage));
    if(path.endsWith('/blocks'))return response({...body([block]),snapshot_tip:coverage.tip,cursor:null});
    throw Error('Unexpected route '+path);
  };
  const live=createHistoryClient('mainnet',{cacheStorage,fetchImpl,now:()=>clock});
  assert.equal((await live.readiness()).ready,true);assert.equal((await live.page('blocks')).data[0].slot,47625);
  offline=true;clock+=60_000;
  const restored=createHistoryClient('mainnet',{cacheStorage,fetchImpl,now:()=>clock});
  const gate=await restored.readiness(),page=await restored.page('blocks');
  assert.equal(gate.ready,true);assert.equal(gate.coverage.stale,true);assert.equal(gate.coverage.snapshot_age_ms,60_000);
  assert.equal(page.data[0].slot,47625);assert.equal(page.coverage.stale,true);
});

test('retained history pages honor Retry-After without blocking a different archive path',async()=>{
  const cacheStorage=memoryStorage(),block={slot:47625,hash:'b'.repeat(64),transaction_count:0,transactions:[],proposer:'1'.repeat(32)};
  let clock=10_000,busy=false,blockCalls=0,coverageCalls=0;
  const fetchImpl=async path=>{
    if(path.endsWith('/blocks')){blockCalls++;return busy?response({error:{code:'busy'}},503,'mainnet',{'retry-after':'20'}):response({...body([block]),snapshot_tip:coverage.tip,cursor:null});}
    if(path.endsWith('/coverage')){coverageCalls++;return response(body(coverage));}
    throw Error('Unexpected route '+path);
  };
  const client=createHistoryClient('mainnet',{cacheStorage,fetchImpl,now:()=>clock});
  assert.equal((await client.page('blocks')).data[0].slot,47625);
  busy=true;assert.equal((await client.page('blocks')).coverage.stale,true);assert.equal(blockCalls,2);
  clock+=19_999;assert.equal((await client.page('blocks')).coverage.stale,true);assert.equal(blockCalls,2);
  assert.equal((await client.readiness()).ready,true);assert.equal(coverageCalls,1);
  clock+=1;busy=false;assert.equal((await client.page('blocks')).data[0].slot,47625);assert.equal(blockCalls,3);
});

test('unpublished manifest produces honest 503 and fixed Mainnet identity without writes',async()=>{
  let reads=0;const handle=createHistoryFunction({fetchImpl:async()=>{throw Error('offline fixture');},adapter:{async readCurrent(){reads++;return null;},async readGeneration(){throw Error('unexpected');},async readJSON(){throw Error('unexpected');}}});
  const result=await handle(new Request('https://example.test/api/history/coverage'));assert.equal(result.status,503);assert.equal(result.headers.get('x-xeris-network'),'mainnet');
  const data=await result.json();assert.equal(data.coverage,null);assert.equal(data.generation,null);assert.equal(reads,1);
  const alias=await handle(new Request('https://example.test/.netlify/functions/history/coverage'));assert.equal(alias.status,503);
});
test('Function refuses network overrides and writes before accessing storage',async()=>{
  let calls=0;const handle=createHistoryFunction({fetchImpl:async()=>{throw Error('offline fixture');},adapter:{async readCurrent(){calls++;},async readGeneration(){calls++;},async readJSON(){calls++;}}});
  assert.equal((await handle(new Request('https://example.test/api/history/coverage?network=testnet'))).status,400);
  assert.equal((await handle(new Request('https://example.test/api/history/coverage',{method:'POST'}))).status,405);
  assert.equal((await handle(new Request('https://example.test/networks/testnet/history'))).status,404);assert.equal(calls,0);
});
test('Testnet does not contact the Mainnet archive, including explicit history routes',async()=>{
  const client=createHistoryClient('testnet',{fetchImpl:async()=>{throw Error('network must not be contacted');}});
  assert.deepEqual(await client.readiness(),{ready:false,reason:'disabled'});
  await assert.rejects(client.page('blocks'),e=>e.code==='DISABLED');
});
test('ready archive requires matching chain, layout, nonempty bounded coverage and network headers',async()=>{
  for(const [data,network] of [[body(coverage),'testnet'],[{...body(coverage),coverage:{...coverage,chain_id:'xeris-testnet'}},'mainnet'],[{...body(coverage),coverage:{...coverage,tip:null}},'mainnet']]){
    const client=createHistoryClient('mainnet',{fetchImpl:async()=>response(data,200,network)});assert.equal((await client.readiness()).ready,false);
  }
  const requests=[];const client=createHistoryClient('mainnet',{fetchImpl:async(path,options)=>{requests.push({path,options});return response(body(coverage));}});
  assert.equal((await client.readiness()).ready,true);assert.equal(requests[0].path,'/.netlify/functions/history/coverage');assert.equal(requests[0].options.redirect,'error');assert.equal(requests[0].options.credentials,'omit');
});
test('an archive that is away is an error with another try, one that is not this archive is unavailable, and neither is asked for rows',async()=>{
  for(const [gate,status,code] of [[{ready:false,reason:'UNAVAILABLE',error:{code:'UNAVAILABLE',retryAfterMs:9}},'error','UNAVAILABLE'],[{ready:false,reason:'UNAVAILABLE'},'error','UNAVAILABLE'],
    [{ready:false,reason:'INVALID_ARCHIVE',error:{code:'INVALID_ARCHIVE'}},'unavailable'],[{ready:false,reason:'disabled'},'unavailable']]){
    const events=[];let rows=0;loadHistoryRoute({readiness:async()=>gate,page:async()=>{rows++;}}, {kind:'transactions'},value=>events.push(value));
    await tick();assert.equal(events.length,1);assert.equal(events[0].status,status);assert.equal(events[0].error?.code,code);assert.equal(rows,0);
  }
});
test('old transaction absent from activated archive stays not-indexed, never silently falls back',async()=>{
  const paths=[];const signature='3XjqbLivVquemCZEiKfbYbcxku9a12NMbyNpbFsSFjT4Am4FTfrttjyRPE1KB6xaQK4SDxGV2VvBccyxMMhhkn36';
  const client=createHistoryClient('mainnet',{fetchImpl:async path=>{paths.push(path);return path.endsWith('/coverage')?response(body(coverage)):response({...body(null),error:{code:'not_indexed'}},404);}});
  const events=[];loadHistoryRoute(client,{kind:'transaction',id:signature},value=>events.push(value));
  await tick();await tick();assert.equal(events[0].status,'error');assert.equal(events[0].error.code,'NOT_INDEXED');assert.equal(events[0].error.coverage.indexed_from,1);assert.equal(paths.length,2);assert.ok(paths.every(p=>p.startsWith('/.netlify/functions/history/')));
});
test('stale route responses cannot replace a newer page',async()=>{
  let finish;const client={readiness:async()=>({ready:true}),record:()=>new Promise(resolve=>{finish=resolve;})};const events=[];
  const dispose=loadHistoryRoute(client,{kind:'block',id:'1'},v=>events.push(v));await tick();dispose();finish(body({slot:1}));await tick();assert.deepEqual(events,[]);
});
test('Mainnet search keeps live-capable slot, signature and account routes; only hashes require archive',()=>{
  const opts={history:true};assert.equal(searchDestination('1','auto',opts),'/block/1');
  assert.equal(searchDestination('F'.repeat(64),'auto',opts),'/history/block/'+'f'.repeat(64));
  assert.equal(searchDestination('3'.repeat(88),'tx',opts),'/tx/'+'3'.repeat(88));
  assert.equal(searchDestination('H'.repeat(44),'account',opts),'/account/'+'H'.repeat(44));
  assert.equal(searchDestination('1'),'/block/1');assert.throws(()=>searchDestination('f'.repeat(64),'block'));
});
test('build includes history routes and keeps source/SDK server-only with pinned dependency',async()=>{
  const bundle=await readFile(new URL('../dist/assets/explorer-ui.js',import.meta.url),'utf8');assert.match(bundle,/path:"\/history\/address\/:id"/);assert.match(bundle,/kind:"transaction",Fallback:av/);
  const html=await readFile(new URL('../dist/index.html',import.meta.url),'utf8');assert.match(html,/data-network="mainnet" aria-pressed="true"/);assert.match(html,/data-network="testnet" aria-pressed="false"/);assert.doesNotMatch(html,/@netlify|history-index\/blobs/);
  const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url)));const lock=JSON.parse(await readFile(new URL('../package-lock.json',import.meta.url)));
  assert.equal(pkg.dependencies['@netlify/blobs'],'11.1.11');assert.equal(lock.packages['node_modules/@netlify/blobs'].version,'11.1.11');assert.ok(lock.packages['node_modules/@netlify/blobs'].integrity.startsWith('sha512-'));
});

import {createHistoryViews} from '../src/history-views.mjs';
function viewHarness(client,pathname='/history/blocks'){
  const state=[],refs=[],effects=[];let at=0,refAt=0,effectAt=0;const location={pathname,search:'?network=mainnet'};
  const React={Fragment:'fragment',createElement:(type,props,...children)=>({type,props:props||{},children:children.flat().filter(v=>v!==false&&v!=null)}),
    useState(initial){const n=at++;if(!(n in state))state[n]=initial;return[state[n],v=>{state[n]=typeof v==='function'?v(state[n]):v;}];},
    useRef(initial){const n=refAt++;return refs[n]||(refs[n]={current:initial});},
    useEffect(fn,deps){const n=effectAt++,old=effects[n];if(!old||deps.some((v,i)=>v!==old.deps[i])){old?.cleanup?.();effects[n]={deps,cleanup:fn()};}}};
  const View=createHistoryViews(React,'Link',()=>location,client);
  return {location,render(props={kind:'blocks'}){at=0;refAt=0;effectAt=0;return View(props);}};
}
function textOf(node){if(typeof node==='string'||typeof node==='number')return String(node);return node&&typeof node==='object'?(node.children||[]).map(textOf).join(' '):'';}
function findNodes(node,predicate){return node&&typeof node==='object'?[...(predicate(node)?[node]:[]),...(node.children||[]).flatMap(child=>findNodes(child,predicate))]:[];}
test('ready view renders honest coverage, records, paging, and never stale records across routes',async()=>{
  const block={slot:47625,hash:'b'.repeat(64),transaction_count:0,transactions:[],proposer:'1'.repeat(32),poh_timestamp:1795545129854};
  const client={network:'mainnet',readiness:async()=>({ready:true}),page:async()=>({...body([block]),cursor:'next_cursor'}),record:async()=>body({...block,slot:1})};
  const ui=viewHarness(client);ui.render();await tick();await tick();let tree=ui.render();assert.match(textOf(tree),/Archive coverage\s+Blocks 1–47,625/);assert.match(textOf(tree),/Transactions\s+16/);assert.match(textOf(tree),/47,625/);
  const next=findNodes(tree,n=>n.type==='button'&&textOf(n)==='Next')[0];assert.equal(next.props.disabled,undefined,'a pager button is never disabled, so it never drops focus');assert.equal(next.props['aria-disabled'],undefined);next.props.onClick();ui.render();await tick();await tick();assert.match(textOf(ui.render()),/Page 2/);
  ui.location.pathname='/history/block/1';tree=ui.render({kind:'block'});assert.match(textOf(tree),/Loading block…/);assert.doesNotMatch(textOf(tree),/47,625/);
  await tick();await tick();tree=ui.render({kind:'block'});assert.match(textOf(tree),/No transactions in this block/);
});
test('view fallback is explicit; Testnet returns its existing component without archive reads',async()=>{
  const Fallback=()=>null;let calls=0;const ui=viewHarness({network:'mainnet',readiness:async()=>{calls++;return{ready:false};}});
  ui.location.pathname='/block/1';ui.render({kind:'block',Fallback});await tick();const tree=ui.render({kind:'block',Fallback});assert.match(textOf(tree),/Recent network activity remains visible/);assert.ok(findNodes(tree,n=>n.type===Fallback).length);
  const testnet=viewHarness({network:'testnet',readiness:async()=>{throw Error('must not call');}});assert.equal(testnet.render({Fallback}).type,Fallback);assert.equal(calls,1);
});
import {notHeld} from '../src/history-views.mjs';
// A record page with both sources: the archive (client) and the live node (api).
function recordHarness({client,api,pathname,search='',options={}}){
  const state=[],refs=[],effects=[];let at=0,refAt=0,effectAt=0;const location={pathname,search};
  const React={Fragment:'fragment',createElement:(type,props,...children)=>({type,props:props||{},children:children.flat().filter(v=>v!==false&&v!=null)}),
    useState(initial){const n=at++;if(!(n in state))state[n]=initial;return[state[n],v=>{state[n]=typeof v==='function'?v(state[n]):v;}];},
    useRef(initial){const n=refAt++;return refs[n]||(refs[n]={current:initial});},
    useEffect(fn,deps){const n=effectAt++,old=effects[n];if(!old||deps.some((v,i)=>v!==old.deps[i])){old?.cleanup?.();effects[n]={deps,cleanup:fn()};}}};
  const View=createHistoryViews(React,'Link',()=>location,client,{api,...options});
  const render=props=>{at=0;refAt=0;effectAt=0;return View.HistoryRoute?View.HistoryRoute(props):View(props);};
  return {location,render,async settled(props){render(props);for(let turn=0;turn<6;turn++){await tick();render(props);}return render(props);}};
}
const SIGNATURE_A='4'.repeat(88);
const unavailable=()=>Object.assign(new Error('requested record is unavailable'),{code:'RECORD_UNAVAILABLE',retryable:false});
const busy=()=>Object.assign(new Error('this data is currently unavailable'),{code:'TRANSPORT_ERROR',retryable:true});
const notIndexed=()=>Object.assign(new Error('not in the archive'),{code:'NOT_INDEXED'});
const archivedTransaction={signature:SIGNATURE_A,slot:9,status:'confirmed',signer:'1'.repeat(32),instructions:[],effects:[],block_time_ms:1795545129854};

test('a link to the live view of a transaction the node no longer keeps shows its record from the archive, never an error',async()=>{
  const Fallback=()=>null;let asked=0,archived=0;
  const client={network:'mainnet',readiness:async()=>({ready:true}),record:async()=>{archived++;return body(archivedTransaction);}};
  const api={transaction:async(id,options)=>{asked++;assert.equal(id,SIGNATURE_A);assert.deepEqual(options,{optional:true});throw unavailable();},block:async()=>null};
  const ui=recordHarness({client,api,pathname:'/tx/'+SIGNATURE_A,search:'?source=live&network=mainnet'});
  // While the node is asked the page waits; it does not hand over to a view that would only report a failure.
  const first=ui.render({kind:'transaction',Fallback});assert.match(textOf(first),/Loading transaction…/);assert.equal(findNodes(first,n=>n.type===Fallback).length,0);
  const tree=await ui.settled({kind:'transaction',Fallback});
  assert.equal(asked,1);assert.equal(archived,1);assert.equal(findNodes(tree,n=>n.type===Fallback).length,0);
  // The page is named after its record, and the archive's copy fills it.
  assert.equal(findNodes(tree,n=>n.props?.title===`Transaction ${'4'.repeat(6)}\u2060…\u2060${'4'.repeat(6)}`).length,1);assert.doesNotMatch(textOf(tree),/Not found|could not|Try again/);
  // The record offers no link back to the live view it could not come from.
  assert.equal(findNodes(tree,n=>n.type==='Link'&&/source=live/.test(n.props.to||'')).length,0);
});

test('the live view is shown when the node has the record, and also when the node cannot be asked right now',async()=>{
  const Fallback=()=>null;
  for(const transaction of [async()=>({signature:SIGNATURE_A}),async()=>{throw busy();}]){
    let archived=0;
    const client={network:'mainnet',readiness:async()=>({ready:true}),record:async()=>{archived++;return body(archivedTransaction);}};
    const ui=recordHarness({client,api:{transaction,block:async()=>null},pathname:'/tx/'+SIGNATURE_A,search:'?source=live'});
    const tree=await ui.settled({kind:'transaction',Fallback});
    assert.equal(tree.type,Fallback);assert.equal(archived,0,'the archive is not read for a live view that can be shown');
  }
  // A block the node holds: its live view, asked quietly.
  let options=null;
  const client={network:'mainnet',readiness:async()=>({ready:true}),record:async()=>{throw Error('must not read the archive');}};
  const ui=recordHarness({client,api:{transaction:async()=>null,block:async(slot,given)=>{options=[slot,given];return{slot:7};}},pathname:'/block/7',search:'?source=live'});
  assert.equal((await ui.settled({kind:'block',Fallback})).type,Fallback);assert.deepEqual(options,[7,{optional:true}]);
});

test('a transaction too new for the archive is shown from the live node, and only one that neither has is Not found',async()=>{
  const Fallback=()=>null;
  const client={network:'mainnet',readiness:async()=>({ready:true}),record:async()=>{throw notIndexed();}};
  // The node has it: its view, with no "Not found" in between.
  let ui=recordHarness({client,api:{transaction:async()=>({signature:SIGNATURE_A}),block:async()=>null},pathname:'/tx/'+SIGNATURE_A});
  const seen=[];ui.render({kind:'transaction',Fallback});for(let turn=0;turn<6;turn++){await tick();seen.push(textOf(ui.render({kind:'transaction',Fallback})));}
  assert.ok(seen.every(text=>!/Not found/.test(text)),'never flashes Not found while the node is asked');
  assert.equal(ui.render({kind:'transaction',Fallback}).type,Fallback);
  // Neither has it: Not found, with a way to try again that asks both once more.
  let asks=0;
  ui=recordHarness({client,api:{transaction:async()=>{asks++;throw unavailable();},block:async()=>null},pathname:'/tx/'+SIGNATURE_A});
  let tree=await ui.settled({kind:'transaction',Fallback});
  assert.match(textOf(tree),/Not found/);assert.equal(findNodes(tree,n=>n.type===Fallback).length,0);assert.equal(asks,1);
  findNodes(tree,n=>n.type==='button'&&textOf(n)==='Try again')[0].props.onClick();
  tree=await ui.settled({kind:'transaction',Fallback});assert.equal(asks,2);assert.match(textOf(tree),/Not found/);
  // Without a live node to ask (no api), the archive's answer stands as before.
  ui=recordHarness({client,api:null,pathname:'/tx/'+SIGNATURE_A});
  assert.match(textOf(await ui.settled({kind:'transaction',Fallback})),/Not found/);
});

test('a record the archive cannot answer for right now is shown from the live node when the node has it',async()=>{
  const Fallback=()=>null,down=()=>Object.assign(new Error('History is temporarily unavailable'),{code:'UNAVAILABLE'});
  const client={network:'mainnet',readiness:async()=>({ready:true}),record:async()=>{throw down();}};
  // The node has it: its view, never "History is updating" for good.
  let ui=recordHarness({client,api:{transaction:async()=>({signature:SIGNATURE_A}),block:async()=>null},pathname:'/tx/'+SIGNATURE_A});
  assert.equal((await ui.settled({kind:'transaction',Fallback})).type,Fallback);
  ui=recordHarness({client,api:{transaction:async()=>null,block:async slot=>({slot})},pathname:'/block/7'});
  assert.equal((await ui.settled({kind:'block',Fallback})).type,Fallback);
  // The node does not hold it either: the page says history is updating (not "Not found") and offers another try.
  let asks=0;
  ui=recordHarness({client,api:{transaction:async()=>{asks++;throw unavailable();},block:async()=>null},pathname:'/tx/'+SIGNATURE_A});
  const tree=await ui.settled({kind:'transaction',Fallback});
  assert.equal(asks,1);assert.match(textOf(tree),/History is updating/);assert.doesNotMatch(textOf(tree),/Not found/);
  assert.equal(findNodes(tree,n=>n.type==='button'&&textOf(n)==='Try again').length,1);
});

const nodeTransaction={signature:'3'.repeat(88),block_slot:9,tx_type:'native_transfer',from:'1'.repeat(32),to:'2'.repeat(32),amount:5,status:'confirmed',poh_timestamp:1795545129854};
const nodeBlock={slot:1,hash:'c'.repeat(64),proposer:'1'.repeat(32),poh_timestamp:1795545129854,transactions:[]};
// The archive as it answers while it is away: /coverage itself is a 503.
const awayClient=paths=>createHistoryClient('mainnet',{fetchImpl:async path=>{paths.push(path);return response({error:{code:'archive_unavailable'},coverage:null,generation:null},503);}});

test('with the archive away a transaction and a block keep the current design: the node\'s record, or History is updating with Try again',async()=>{
  const Fallback=()=>null;
  for(const [kind,pathname,held] of [['transaction','/tx/'+nodeTransaction.signature,nodeTransaction],['block','/block/1',nodeBlock]]){
    const paths=[];let answer=async()=>held;
    const api={transaction:(...given)=>answer(...given),block:(...given)=>answer(...given)};
    let tree=await recordHarness({client:awayClient(paths),api,pathname}).settled({kind,Fallback});
    assert.equal(findNodes(tree,n=>n.type===Fallback).length,0);assert.equal(findNodes(tree,n=>/^Back to /.test(n.props?.back?.label||'')).length,1);
    assert.doesNotMatch(textOf(tree),/History is updating|Not found/);assert.deepEqual(paths,['/.netlify/functions/history/coverage']);
    // Older than what the node keeps, or a node that cannot be asked either: said so, never "Not found", and asked again on request.
    for(const failure of [unavailable,busy]){
      answer=async()=>{throw failure();};
      const ui=recordHarness({client:awayClient([]),api,pathname});tree=await ui.settled({kind,Fallback});
      assert.equal(findNodes(tree,n=>n.type===Fallback).length,0);assert.match(textOf(tree),/History is updating/);assert.doesNotMatch(textOf(tree),/Not found/);
      answer=async()=>held;findNodes(tree,n=>n.type==='button'&&textOf(n)==='Try again')[0].props.onClick();
      assert.doesNotMatch(textOf(await ui.settled({kind,Fallback})),/History is updating/);
    }
  }
  // A block by its hash cannot be asked of the node: the same message and button.
  const tree=await recordHarness({client:awayClient([]),api:{transaction:async()=>null,block:async()=>null},pathname:'/history/block/'+'c'.repeat(64)}).settled({kind:'block'});
  assert.match(textOf(tree),/History is updating/);assert.equal(findNodes(tree,n=>n.type==='button'&&textOf(n)==='Try again').length,1);
});

// Interval callbacks are fired by hand, so no test waits in real time.
async function withTimers(run){
  const saved=[globalThis.setInterval,globalThis.clearInterval,globalThis.document],timers=new Map();let id=0;
  globalThis.setInterval=(call,ms)=>{timers.set(++id,{call,ms});return id;};globalThis.clearInterval=key=>{timers.delete(key);};
  try{await run({timers,async fire(){for(const {call} of [...timers.values()])await call();for(let turn=0;turn<6;turn++)await tick();}});}
  finally{[globalThis.setInterval,globalThis.clearInterval]=saved;if(saved[2]===undefined)delete globalThis.document;else globalThis.document=saved[2];}
}
const listBlock=slot=>({slot,hash:slot.toString(16).padStart(64,'0'),transaction_count:0,transactions:[],proposer:'1'.repeat(32),poh_timestamp:1795545129854});

test('Blocks comes back by itself within a minute of the archive, asked once a minute and never while hidden',()=>withTimers(async({timers,fire})=>{
  const paths=[];let away=true;
  const client=createHistoryClient('mainnet',{fetchImpl:async path=>{paths.push(path);
    return away?response({error:{code:'archive_unavailable'},coverage:null,generation:null},503):path.endsWith('/coverage')?response(body(coverage)):response({...body([listBlock(47625)]),snapshot_tip:coverage.tip,cursor:null});}});
  const ui=recordHarness({client,api:null,pathname:'/history/blocks'});
  let tree=await ui.settled({kind:'blocks'});
  assert.match(textOf(tree),/History is updating/);assert.equal(findNodes(tree,n=>n.type==='button'&&textOf(n)==='Try again').length,1);
  assert.equal(paths.length,1);assert.deepEqual([...timers.values()].map(timer=>timer.ms),[20_000]);
  for(let turn=1;turn<=30;turn++){
    await fire();tree=ui.render({kind:'blocks'});
    assert.match(textOf(tree),/History is updating/);assert.doesNotMatch(textOf(tree),/Loading/,'the message stays while the archive is asked');
    assert.equal(paths.length,1+Math.floor(turn/3),'one request a minute');
  }
  globalThis.document={hidden:true};for(let turn=0;turn<9;turn++)await fire();assert.equal(paths.length,11,'a hidden page asks nothing');delete globalThis.document;
  away=false;for(let turn=0;turn<3;turn++)await fire();
  tree=await ui.settled({kind:'blocks'});assert.match(textOf(tree),/47,625/);assert.doesNotMatch(textOf(tree),/History is updating/);
  assert.equal(timers.size,0,'a list that is there asks nothing more');const count=paths.length;assert.equal(count,13);
  await fire();assert.equal(paths.length,count);
}));

test('Try again on Blocks asks at once, and a page left behind stops asking',()=>withTimers(async({timers,fire})=>{
  const paths=[],client=awayClient(paths),ui=recordHarness({client,api:null,pathname:'/history/blocks'});
  let tree=await ui.settled({kind:'blocks'});
  findNodes(tree,n=>n.type==='button'&&textOf(n)==='Try again')[0].props.onClick();tree=await ui.settled({kind:'blocks'});
  assert.equal(paths.length,2);assert.match(textOf(tree),/History is updating/);assert.equal(timers.size,1);
  ui.location.pathname='/history/block/'+'c'.repeat(64);await ui.settled({kind:'block'});
  assert.equal(timers.size,0);const count=paths.length;await fire();assert.equal(paths.length,count);
}));

test('the last page of Blocks, read block by block, comes back too and waits longer while only part of it can be read',()=>withTimers(async({timers,fire})=>{
  let away=false,part=false;const slots=[];
  const down=()=>Object.assign(new Error('away'),{code:'UNAVAILABLE'}),whole={...coverage,tip:{slot:260,hash:'b'.repeat(64)},counts:{blocks:260,transactions:0}};
  const client={network:'mainnet',readiness:async()=>({ready:true}),page:async()=>({generation,coverage:whole,snapshot_tip:whole.tip,data:Array.from({length:100},(_,n)=>listBlock(260-n)),cursor:'next'}),
    record:async(kind,slot)=>{slots.push(slot);if(away||part&&slot!==10)throw down();return{generation,coverage:whole,data:listBlock(slot)};}};
  const ui=recordHarness({client,api:null,pathname:'/history/blocks',options:{slotReadGapMs:0}});
  let tree=await ui.settled({kind:'blocks'});
  away=true;findNodes(tree,n=>n.type==='button'&&textOf(n)==='Last')[0].props.onClick();tree=await ui.settled({kind:'blocks'});
  assert.match(textOf(tree),/History is updating/);assert.equal(timers.size,1);
  slots.length=0;for(let turn=0;turn<30;turn++)await fire();assert.deepEqual(slots,Array(10).fill(10),'one block a minute, not the whole page');
  away=false;part=true;let whole25=0;
  for(let turn=0;turn<90;turn++){slots.length=0;await fire();await ui.settled({kind:'blocks'});if(slots.length>1)whole25++;}
  assert.ok(whole25>=2&&whole25<=5,'half an hour: '+whole25);
  part=false;for(let turn=0;turn<96;turn++)await fire();
  tree=await ui.settled({kind:'blocks'});assert.doesNotMatch(textOf(tree),/History is updating/);assert.match(textOf(tree),/Showing 251–260 of 260 blocks/);assert.equal(timers.size,0);
}));

test('a later page of Blocks whose snapshot expired starts the list again from its newest page',async()=>{
  const expired=()=>Object.assign(new Error('This archive page expired.'),{code:'EXPIRED'});
  const block=slot=>({slot,hash:'a'.repeat(64),transaction_count:0,proposer:'1'.repeat(32),block_time_ms:1795545129854});
  const cursors=[];let dead=false;
  const client={network:'mainnet',readiness:async()=>({ready:true}),page:async(kind,cursor)=>{
    cursors.push(cursor??null);
    if(cursor&&dead)throw expired();
    return {...body(Array.from({length:100},(_,index)=>block(1000-index-(cursor?100:0)))),cursor:cursor?null:'next-page'};
  }};
  const ui=recordHarness({client,api:null,pathname:'/history/blocks'});
  let tree=await ui.settled({kind:'blocks'});
  assert.match(textOf(tree),/1,000/);
  // Walk to the last part of the first hundred, then on to the next hundred, whose cursor has died meanwhile.
  const press=async label=>{const button=findNodes(tree,n=>n.type==='button'&&textOf(n)===label&&!n.props.disabled&&!n.props['aria-disabled'])[0];assert.ok(button,label);button.props.onClick();tree=await ui.settled({kind:'blocks'});};
  for(let step=0;step<3;step++)await press('Next');
  dead=true;await press('Next');
  // No error is left on the page and no dead cursor is asked for twice: the list is back on its newest page.
  assert.doesNotMatch(textOf(tree),/History is updating|Try again/);assert.match(textOf(tree),/1,000/);
  assert.equal(cursors.filter(cursor=>cursor==='next-page').length,1);
  // The reader asked for the next page and got the first: one status line says why.
  const notice=/New blocks arrived while this list was open, so it starts again from the newest block\./;
  const said=findNodes(tree,n=>n.props?.role==='status'&&notice.test(textOf(n)));
  assert.equal(said.length,1);assert.match(textOf(tree),/Page 1/);
  // It is said once: after the next page change it is gone.
  dead=false;await press('Next');
  assert.doesNotMatch(textOf(tree),notice);assert.match(textOf(tree),/Page 2/);
});

test('a page of Blocks that fails to load hands the keyboard to the page content, not to the top of the document',async()=>{
  const down=()=>Object.assign(new Error('History is temporarily unavailable'),{code:'UNAVAILABLE'});
  const block=slot=>({slot,hash:'a'.repeat(64),transaction_count:0,proposer:'1'.repeat(32),block_time_ms:1795545129854});
  let failing=false;
  const client={network:'mainnet',readiness:async()=>({ready:true}),page:async(kind,cursor)=>{
    if(cursor&&failing)throw down();
    return {...body(Array.from({length:100},(_,index)=>block(1000-index-(cursor?100:0)))),cursor:cursor?null:'next-page'};
  }};
  const original=globalThis.document,focused=[],pageBody={},next={isConnected:true};let active=pageBody;
  globalThis.document={body:pageBody,get activeElement(){return active;},getElementById:id=>{assert.equal(id,'explorer-content');return{focus:options=>focused.push(options)};}};
  try{
    const ui=recordHarness({client,api:null,pathname:'/history/blocks'});
    let tree=await ui.settled({kind:'blocks'});
    const press=()=>{const button=findNodes(tree,n=>n.type==='button'&&textOf(n)==='Next'&&!n.props['aria-disabled'])[0];assert.ok(button);button.props.onClick();};
    // The reader tabs to Next and presses it. Pages within the loaded hundred keep the button, so focus stays on it.
    active=next;
    for(let step=0;step<3;step++){press();tree=await ui.settled({kind:'blocks'});}
    assert.deepEqual(focused,[]);
    // The next hundred cannot be read: the list and both pagers give way to the message, and the pressed button goes with them.
    failing=true;press();next.isConnected=false;active=pageBody;
    tree=await ui.settled({kind:'blocks'});
    assert.match(textOf(tree),/History is updating/);assert.equal(findNodes(tree,n=>n.type==='button'&&textOf(n)==='Try again').length,1);
    assert.deepEqual(focused,[{preventScroll:true}]);
  }finally{if(original===undefined)delete globalThis.document;else globalThis.document=original;}
});

test('a Try again button that gives way to what it asked for hands the keyboard to the page content',async()=>{
  const Fallback=()=>null,original=globalThis.document,focused=[],pageBody={},pressedButton={isConnected:true};let active=pageBody;
  globalThis.document={body:pageBody,get activeElement(){return active;},getElementById:id=>{assert.equal(id,'explorer-content');return{focus:options=>focused.push(options)};}};
  try{
    let found=false;
    const answer=body(archivedTransaction);
    const client={network:'mainnet',readiness:async()=>({ready:true}),record:async()=>{if(!found)throw notIndexed();return answer;}};
    const ui=recordHarness({client,api:{transaction:async()=>{throw unavailable();},block:async()=>null},pathname:'/tx/'+SIGNATURE_A});
    let tree=await ui.settled({kind:'transaction',Fallback});
    assert.match(textOf(tree),/Not found/);assert.deepEqual(focused,[],'drawing the page takes no focus');
    // The reader tabs to Try again and presses it; the archive now has the record, so the button is gone when the page draws again.
    active=pressedButton;found=true;
    findNodes(tree,n=>n.type==='button'&&textOf(n)==='Try again')[0].props.onClick();
    ui.render({kind:'transaction',Fallback});assert.deepEqual(focused,[],'while the pressed button is still there, focus stays on it');
    pressedButton.isConnected=false;active=pageBody;
    tree=await ui.settled({kind:'transaction',Fallback});
    assert.doesNotMatch(textOf(tree),/Not found/);assert.deepEqual(focused,[{preventScroll:true}],'focus moves to the content once, not on every draw');
    // A reader who moved focus somewhere else in the meantime is left alone.
    active={isConnected:true};await ui.settled({kind:'transaction',Fallback});assert.equal(focused.length,1);
  }finally{if(original===undefined)delete globalThis.document;else globalThis.document=original;}
});

test('only a definite answer from the node counts as not holding a record',()=>{
  for(const error of [unavailable(),{code:'RECORD_MISMATCH'},{code:'INVALID_IDENTIFIER'},{code:'HTTP_ERROR',status:404,retryable:false}])assert.equal(notHeld(error),true);
  for(const error of [busy(),{code:'RATE_LIMITED',retryable:true,status:429},{code:'TIMEOUT',retryable:true},{code:'HTTP_ERROR',status:500,retryable:true},{code:'NETWORK_MISMATCH'},null,undefined,'x'])assert.equal(notHeld(error),false);
});

test('unpublished Mainnet searches show the node\'s record in the current design and preserve the account balance route',async()=>{
  const source=await readFile(new URL('../dist/assets/explorer-ui.js',import.meta.url),'utf8');
  const start=source.indexOf('function hv(){'),end=source.indexOf('class XerisExplorerBoundary',start);
  const jsx=(type,props)=>({type,props}),names=['Zh','ev','Wh','Ce','tv','nv','rv','lv','sv','av','ov','iv','cv','uv','dv','pv','mv','A','XerisHistoryRoute'];
  const shell=Function('a',...names,source.slice(start,end)+';return hv;')({jsx,jsxs:jsx},...names.map(name=>name))();
  const routes=shell.props.children.props.children[1].props.children.props.children;
  let manifestReads=0;
  const client=createHistoryClient('mainnet',{fetchImpl:async path=>{assert.equal(path,'/.netlify/functions/history/coverage');manifestReads++;return response({error:{code:'unavailable'},coverage:null,generation:null},503);}});
  for(const [input,scope,pattern,fallback] of [['1','block','/block/:slot','sv'],['3'.repeat(88),'tx','/tx/:signature','av']]){
    const path=searchDestination(input,scope,{history:true}),route=routes.find(v=>v.props.path===pattern);
    assert.equal(path.split('/')[1],pattern.split('/')[1]);assert.equal(route.props.element.type,'XerisHistoryRoute');assert.equal(route.props.element.props.Fallback,fallback);
    const api={transaction:async()=>nodeTransaction,block:async()=>nodeBlock};
    const ui=recordHarness({client,api,pathname:path}),props=route.props.element.props,tree=await ui.settled(props);
    assert.doesNotMatch(textOf(tree),/Recent network activity remains visible|Try again/);assert.equal(findNodes(tree,n=>n.type===fallback).length,0);
    assert.equal(findNodes(tree,n=>/^Back to /.test(n.props?.back?.label||'')).length,1);
  }
  assert.equal(manifestReads,2);
  const address='H'.repeat(44);assert.equal(searchDestination(address,'auto',{history:true}),'/account/'+address);
  const account=routes.find(v=>v.props.path==='/account/:address');assert.equal(account.props.element.type,'ov');assert.deepEqual(account.props.element.props,{});
  // The wallet page embeds the complete activity panel instead of linking away to it.
  const wallet=source.slice(source.indexOf('function ov('),source.indexOf('function iv('));
  assert.equal(wallet.split('a.jsx(XerisHistoryRoute.AccountActivity,{address:e})').length,2);assert.doesNotMatch(wallet,/Address history|Oldest listed activity|N\/A/);
});
test('history loading names the view and reuses the accessible existing loading circle',()=>{
  const ui=viewHarness({network:'mainnet',readiness:()=>new Promise(()=>{})},'/history/block/7');
  const tree=ui.render({kind:'block'}),loading=findNodes(tree,n=>n.props.className==='view-loading')[0];
  assert.equal(loading.props.role,'status');assert.equal(loading.props['aria-live'],'polite');assert.match(textOf(loading),/Loading block…/);
  const circle=findNodes(loading,n=>n.props.className==='loading-circle')[0];assert.equal(circle.props['aria-hidden'],'true');
});
test('history page cache retains recent pages but evicts older data beyond 20 entries',async()=>{
  const calls=[];const client={network:'mainnet',readiness:async()=>({ready:true}),page:async(kind,cursor)=>{
    calls.push(cursor);const page=cursor===null?0:Number(cursor);
    return {...body([{slot:page+1,hash:String(page).padStart(64,'0'),transaction_count:0,poh_timestamp:1795545129854}]),cursor:String(page+1)};
  }};
  const ui=viewHarness(client);async function ready(){ui.render();await tick();await tick();return ui.render();}
  let tree=await ready();
  for(let page=1;page<=20;page++){findNodes(tree,n=>n.type==='button'&&textOf(n)==='Next')[0].props.onClick();tree=await ready();}
  assert.equal(calls.length,21);assert.match(textOf(tree),/Page 21/);
  findNodes(tree,n=>n.type==='button'&&textOf(n)==='Previous')[0].props.onClick();tree=await ready();assert.equal(calls.length,21);
  for(let page=18;page>=0;page--){findNodes(tree,n=>n.type==='button'&&textOf(n)==='Previous')[0].props.onClick();tree=await ready();}
  assert.match(textOf(tree),/Page 1/);assert.equal(calls.length,22);assert.equal(calls.at(-1),null);
});
test('history view labels source, stale snapshot age and pagination snapshot separately',async()=>{
  const client={network:'mainnet',readiness:async()=>({ready:true}),page:async()=>({...body([]),coverage:{...coverage,source:'blobs',stale:true,snapshot_age_ms:7_200_000},snapshot_tip:{slot:47600,hash:'c'.repeat(64)},cursor:null})};
  const ui=viewHarness(client);ui.render();await tick();await tick();const text=textOf(ui.render());
  assert.match(text,/Source: verified stored snapshot\. 2 hours old/);assert.match(text,/Blocks 1–47,625\s+Updating/);assert.match(text,/List snapshot through block 47,600\./);assert.match(text,/Archive coverage\s+Blocks 1–47,625/);
});

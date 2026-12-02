import test from 'node:test';
import assert from 'node:assert/strict';
import {createHistoryFunction} from '../netlify/functions/history.mjs';
import {createHistoryApiHandler} from '../services/history-index/read-api.mjs';
import {createHistoryClient, HistoryError, validateDaily} from '../src/history-client.mjs';

const chain='xeris-mainnet-v4',generation='a'.repeat(64),now=1_800_000_000_000;
const proposer='6Y4eJNvk'+'a'.repeat(36),other='4p897nUz'+'b'.repeat(36);
const kinds=extra=>({native_transfer:0,token_transfer:0,token_mint:0,token_burn:0,contract_call:0,contract_deploy:0,wrap_xrs:0,unwrap_xrs:0,unparsed_instruction:0,...extra});
const empty=day=>({day,first_slot:null,last_slot:null,blocks:0,proposers:{},transactions:{total:0,confirmed:0,partial:0,failed:0,unknown:0},
  kinds:kinds(),xrs_moved_raw:'0',xrs_unknown_raw:'0',token_transfers:{},active:0,new:0,finished:true});
// Two days with blocks around one day without any, plus one undated block.
function good(){
  return {generation,coverage:{chain_id:chain,indexed_from:1,tip:{slot:60,hash:'b'.repeat(64)},counts:{blocks:60,transactions:5},gaps:[],
    list_page_size:100,block_shard_size:1000,stale:false,revision:0},
  data:{complete_through_slot:60,undated:{blocks:1,transactions:1},days:[
    {day:'2026-11-23',first_slot:1,last_slot:30,blocks:30,proposers:{[proposer]:20,[other]:10},
      transactions:{total:3,confirmed:1,partial:0,failed:1,unknown:1},kinds:kinds({native_transfer:2,token_transfer:1}),
      xrs_moved_raw:'18446744073709551615',xrs_unknown_raw:'9007199254740999',token_transfers:{xeris_usdc:{total:1,confirmed:1}},active:2,new:2,finished:true},
    empty('2026-11-24'),
    {day:'2026-11-25',first_slot:32,last_slot:60,blocks:29,proposers:{[proposer]:29},
      transactions:{total:1,confirmed:0,partial:0,failed:0,unknown:1},kinds:kinds({contract_call:1}),
      xrs_moved_raw:'0',xrs_unknown_raw:'0',token_transfers:{},active:1,new:0,finished:false}]}};
}
const response=(body,status=200,headers={})=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','x-xeris-network':'mainnet','x-xeris-chain-id':chain,...headers}});
const memoryStorage=()=>{const values=new Map();return{values,getItem:key=>values.has(key)?values.get(key):null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key),get length(){return values.size},key:i=>[...values.keys()][i]??null}};
function adapter(){
  const calls=[];
  return {calls,readCurrent:async()=>{calls.push('current');return null;},readGeneration:async()=>{calls.push('generation');return null;},readJSON:async()=>{calls.push('json');return null;}};
}
async function call(handle,path){const result=await handle(new Request('https://explorer.example'+path));return {status:result.status,headers:result.headers,body:await result.json()};}

test('the Function forwards the daily route to the cloud archive and checks the whole answer',async()=>{
  const urls=[],store=adapter();
  const handle=createHistoryFunction({adapter:store,clock:()=>now,fetchImpl:async url=>{urls.push(url);return response(good());}});
  for(const path of ['/.netlify/functions/history/daily','/api/history/daily']){
    const result=await call(handle,path);
    assert.equal(result.status,200);assert.equal(result.body.coverage.source,'cloud');assert.equal(result.headers.get('cache-control'),'no-store');
    assert.deepEqual(result.body.data,good().data);
  }
  assert.deepEqual(urls,['https://explorer-api.xerisweb.com/history/daily','https://explorer-api.xerisweb.com/history/daily']);
  assert.deepEqual(store.calls,[]);
});

test('the Function refuses an identifier or any query on the daily route before reading',async()=>{
  let reads=0;const store=adapter();
  const handle=createHistoryFunction({adapter:store,fetchImpl:async()=>{reads++;return response(good());}});
  for(const path of ['/api/history/daily/1','/api/history/daily?cursor=abc','/api/history/daily?days=7','/api/history/daily?q=1']){
    assert.equal((await call(handle,path)).status,400,path);
  }
  assert.equal(reads,0);assert.deepEqual(store.calls,[]);
});

test('a summary still being built, an older service and a malformed answer all reach the browser as unavailable',async()=>{
  const notReady={...good(),data:null,daily:{status:'building',complete_through_slot:20000,tip_slot:191809},error:{code:'not_ready',message:'The daily summary is not ready yet.'}};
  const broken=good();broken.data.days[0].transactions.unknown=0;
  const cases=[
    [async()=>response(notReady,503),'2'],
    [async()=>response(notReady,503,{'retry-after':'20'}),'20'],
    [async()=>response({error:'Unknown history endpoint'},404),null],
    [async()=>response(broken),null],
    [async()=>new Response('<html>SPA</html>',{headers:{'content-type':'text/html'}}),null],
    [async()=>{throw Error('offline fixture');},null]];
  for(const [fetchImpl,retry] of cases){
    const store=adapter(),handle=createHistoryFunction({adapter:store,fetchImpl,clock:()=>now});
    const result=await call(handle,'/api/history/daily');
    assert.equal(result.status,503);assert.equal(result.body.error.code,'archive_unavailable');assert.equal(result.body.data,undefined);
    assert.equal(result.headers.get('retry-after'),retry);
    // The stored snapshot has no summary: it answers unavailable without reading anything.
    assert.deepEqual(store.calls,[]);
  }
});

test('a cloud answer naming another chain fails closed on the daily route',async()=>{
  const wrong=good();wrong.coverage.chain_id='xeris-testnet';
  for(const fetchImpl of [async()=>response(wrong),async()=>response(good(),200,{'x-xeris-network':'testnet'})]){
    const handle=createHistoryFunction({adapter:adapter(),fetchImpl});
    assert.equal((await call(handle,'/api/history/daily')).status,503);
  }
});

test('the stored-snapshot reader answers unavailable for the daily route, not another shape',async()=>{
  const store=adapter(),handle=createHistoryApiHandler({adapter:store,basePath:'/api/history'});
  const result=await call(handle,'/api/history/daily');
  assert.equal(result.status,503);assert.equal(result.body.error.code,'archive_unavailable');
  assert.equal(result.body.generation,null);assert.equal(result.body.coverage,null);assert.equal(result.body.data,undefined);
  assert.equal((await call(handle,'/api/history/daily?cursor=abc')).status,400);
  assert.equal((await call(handle,'/api/history/daily/2026-11-23')).status,404);
  assert.deepEqual(store.calls,[]);
});

test('the daily validator accepts a whole answer and returns it unchanged',()=>{
  const body=good();assert.equal(validateDaily(body),body);assert.deepEqual(body,good());
  const none=good();none.coverage.counts={blocks:1,transactions:1};none.data.days=[];none.data.undated={blocks:1,transactions:1};none.coverage.tip.slot=60;
  assert.equal(validateDaily(none),none);
  const later=good();later.data.days[2].kinds.stake_xrs=0;assert.equal(validateDaily(later),later);
});

test('the daily validator refuses every malformed field',()=>{
  const day=(n,change)=>body=>change(body.data.days[n],body);
  const mutations={
    'missing data':body=>{body.data=null;},
    'extra data key':body=>{body.data.more=1;},
    'through behind the tip':body=>{body.data.complete_through_slot=59;},
    'days not a list':body=>{body.data.days={};},
    'too many days':body=>{body.data.days=Array.from({length:10_001},(_,i)=>empty(new Date(Date.UTC(2000,0,1+i)).toISOString().slice(0,10)));},
    'undated shape':body=>{body.data.undated={blocks:1};},
    'undated negative':body=>{body.data.undated.blocks=-1;},
    'undated count':body=>{body.data.undated.transactions=2;},
    'missing day key':day(0,d=>{delete d.new;}),
    'extra day key':day(0,d=>{d.fees='0';}),
    'day text':day(0,d=>{d.day='23 November 2026';}),
    'impossible date':day(0,d=>{d.day='2026-02-30';}),
    'days out of order':body=>{body.data.days.reverse();},
    'day skipped':body=>{body.data.days.splice(1,1);},
    'day repeated':body=>{body.data.days[1].day='2026-11-23';},
    'blocks not an integer':day(0,d=>{d.blocks=30.5;}),
    'blocks do not add up':day(0,d=>{d.blocks=29;d.proposers={[proposer]:19,[other]:10};}),
    'first slot below coverage':day(0,d=>{d.first_slot=0;}),
    'first after last':day(0,d=>{d.first_slot=31;}),
    'last beyond the summary':day(2,d=>{d.last_slot=61;}),
    'more blocks than slots':day(2,d=>{d.first_slot=33;}),
    'slot on an empty day':day(1,d=>{d.first_slot=31;}),
    'empty first day':body=>{body.data.days[0]=empty('2026-11-23');body.data.undated.blocks=31;body.data.undated.transactions=4;},
    'proposer key':day(0,d=>{d.proposers={'not-an-address':20,[other]:10};}),
    'proposer count zero':day(2,d=>{d.proposers={[proposer]:29,[other]:0};}),
    'proposers exceed blocks':day(0,d=>{d.proposers[other]=11;}),
    'proposers not an object':day(0,d=>{d.proposers=[];}),
    'outcome missing':day(0,d=>{delete d.transactions.partial;}),
    'outcome extra':day(0,d=>{d.transactions.success=1;}),
    'outcomes do not add up':day(0,d=>{d.transactions.total=4;}),
    'outcome negative':day(0,d=>{d.transactions.failed=-1;d.transactions.unknown=3;}),
    'kind name':day(0,d=>{d.kinds['Native Transfer']=1;}),
    'kind above total':day(0,d=>{d.kinds.native_transfer=4;}),
    'kind not an integer':day(0,d=>{d.kinds.native_transfer='2';}),
    'too many kinds':day(0,d=>{for(let i=0;i<60;i++)d.kinds['kind_'+i]=0;}),
    'moved as a number':day(0,d=>{d.xrs_moved_raw=5;}),
    'moved with a sign':day(0,d=>{d.xrs_moved_raw='-5';}),
    'moved with leading zero':day(0,d=>{d.xrs_moved_raw='05';}),
    'moved too long':day(0,d=>{d.xrs_moved_raw='1'.repeat(41);}),
    'unknown amount as a fraction':day(0,d=>{d.xrs_unknown_raw='1.5';}),
    'amount on an idle day':day(1,d=>{d.xrs_unknown_raw='1';}),
    'token shape':day(0,d=>{d.token_transfers.xeris_usdc={total:1};}),
    'token confirmed above total':day(0,d=>{d.token_transfers.xeris_usdc.confirmed=2;}),
    'token with no transfer':day(0,d=>{d.token_transfers.xeris_usdc={total:0,confirmed:0};}),
    'token id with a space':day(0,d=>{d.token_transfers={'xeris usdc':{total:1,confirmed:1}};}),
    'token on an idle day':day(1,d=>{d.token_transfers={xeris_usdc:{total:1,confirmed:0}};}),
    'active above transactions':day(2,d=>{d.active=2;}),
    'new above active':day(2,d=>{d.new=2;}),
    'active not an integer':day(0,d=>{d.active=null;}),
    'finished day open':day(0,d=>{d.finished=false;}),
    'last day finished':day(2,d=>{d.finished=true;}),
    'finished as text':day(1,d=>{d.finished='true';}),
    'blocks short of coverage':body=>{body.coverage.counts.blocks=61;},
    'transactions short of coverage':body=>{body.coverage.counts.transactions=6;},
    'coverage':body=>{body.coverage.list_page_size=50;},
    'generation':body=>{body.generation='A'.repeat(64);},
  };
  for(const [name,mutate] of Object.entries(mutations)){
    const body=good();mutate(body);
    assert.throws(()=>validateDaily(body),error=>error instanceof HistoryError&&error.code==='INVALID_ARCHIVE',name);
  }
});

test('daily() returns a checked answer and keeps it for an outage',async()=>{
  const cacheStorage=memoryStorage();let clock=now,state='good',calls=0;
  const client=createHistoryClient('mainnet',{cacheStorage,now:()=>clock,fetchImpl:async path=>{
    calls++;assert.equal(path,'/.netlify/functions/history/daily');
    if(state==='good')return response(good());
    if(state==='busy')return response({generation:null,coverage:null,error:{code:'archive_unavailable'}},503,{'retry-after':'20'});
    throw Error('offline fixture');
  }});
  const first=await client.daily();assert.deepEqual(first.data,good().data);assert.equal(first.coverage.stale,false);
  state='busy';clock+=5_000;
  const retained=await client.daily();assert.equal(retained.coverage.stale,true);assert.equal(retained.coverage.snapshot_age_ms,5_000);assert.deepEqual(retained.data,good().data);
  // Inside the wait the archive asked for, the retained copy is served without asking again.
  clock+=19_000;assert.equal((await client.daily()).coverage.stale,true);assert.equal(calls,2);
  clock+=1_000;state='offline';assert.equal((await client.daily()).coverage.stale,true);assert.equal(calls,3);
});

test('daily() resolves to null when the route is not deployed or the summary is not ready',async()=>{
  const answers=[
    ()=>response({generation:null,coverage:null,error:{code:'invalid_request',message:'Unknown history endpoint.'}},404),
    ()=>response({error:'not implemented'},501),
    ()=>response({generation:null,coverage:null,error:{code:'archive_unavailable'}},503),
    ()=>response({generation:null,coverage:null,error:{code:'archive_unavailable'}},503,{'retry-after':'5'}),
    ()=>response({...good(),data:null},404),
    ()=>new Response('<html>SPA</html>',{status:200,headers:{'content-type':'text/html','x-xeris-network':'mainnet','x-xeris-chain-id':chain}}),
    // The host's own error pages when the Function fails or times out carry no binding headers.
    ()=>new Response('<html>Bad gateway</html>',{status:502,headers:{'content-type':'text/html'}}),
    ()=>new Response('<html>Gateway timeout</html>',{status:504,headers:{'content-type':'text/html'}}),
    ()=>{throw Error('offline fixture');}];
  for(const answer of answers){
    const client=createHistoryClient('mainnet',{cacheStorage:memoryStorage(),now:()=>now,fetchImpl:async()=>answer()});
    assert.equal(await client.daily(),null);
  }
});

test('a gateway error page serves the retained copy, but a wrong binding still fails closed',async()=>{
  let clock=now,state='good';
  const client=createHistoryClient('mainnet',{cacheStorage:memoryStorage(),now:()=>clock,fetchImpl:async()=>{
    if(state==='good')return response(good());
    if(state==='gateway')return new Response('<html>Bad gateway</html>',{status:502,headers:{'content-type':'text/html'}});
    if(state==='other chain')return response({error:'gone'},502,{'x-xeris-chain-id':'xeris-testnet'});
    return new Response('<html>SPA</html>',{status:200,headers:{'content-type':'text/html'}});
  }});
  await client.daily();state='gateway';clock+=1_000;
  assert.equal((await client.daily()).coverage.stale,true);
  for(state of ['other chain','unbound ok'])
    await assert.rejects(client.daily(),error=>error.code==='INVALID_ARCHIVE',state);
});

test('daily() refuses a malformed answer and never keeps it',async()=>{
  const cacheStorage=memoryStorage(),broken=good();broken.data.days[2].finished=true;
  let state='broken';
  const client=createHistoryClient('mainnet',{cacheStorage,now:()=>now,fetchImpl:async()=>{if(state==='broken')return response(broken);throw Error('offline fixture');}});
  await assert.rejects(client.daily(),error=>error.code==='INVALID_ARCHIVE');
  assert.equal([...cacheStorage.values.keys()].some(key=>key.includes('daily')),false);
  state='offline';assert.equal(await client.daily(),null);
});

test('daily() is a Mainnet read',async()=>{
  let calls=0;const client=createHistoryClient('testnet',{cacheStorage:null,fetchImpl:async()=>{calls++;return response(good());}});
  await assert.rejects(client.daily(),error=>error.code==='DISABLED');assert.equal(calls,0);
});

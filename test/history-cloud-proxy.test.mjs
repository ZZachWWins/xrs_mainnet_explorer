import test from 'node:test';
import assert from 'node:assert/strict';
import {createHistoryFunction} from '../netlify/functions/history.mjs';
import {createHistoryClient} from '../src/history-client.mjs';

const generation='a'.repeat(64),chain='xeris-mainnet-v4',now=1_800_000_000_000;
const address='11111111111111111111111111111111',signature='1'.repeat(64);
const tip={slot:101,hash:'b'.repeat(64)};
const coverage={chain_id:chain,indexed_from:1,tip,counts:{blocks:101,transactions:1},gaps:[],block_shard_size:1000,list_page_size:100,stale:false};
const block={slot:101,hash:tip.hash,proposer:address,transaction_count:0,transactions:[],poh_timestamp:now-3_600_000};
const tx={slot:101,signature,signer:address,instructions:[{index:0,decoded:{amount_raw:'18446744073709551615'}}],wire_base64:'AA=='};
const payload=data=>({generation,coverage:structuredClone(coverage),data});
const response=(body,status=200,headers={})=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','x-xeris-network':'mainnet','x-xeris-chain-id':chain,...headers}});
const offline=async()=>{throw Error('offline fixture');};
function fixture(){
  const page=(data,cursor=null)=>({data,cursor,snapshot_tip:tip});
  const files=new Map([
    ['blocks/0.json',{'101':block}],['hashes/bb.json',{[tip.hash]:101}],
    ['lists/blocks/1.json',page([block],'next')],['lists/blocks/2.json',page([block])],
    ['lists/transactions/1.json',page([tx])],[`transactions/${signature}.json`,tx],
    [`addresses/${address}/1.json`,page([tx],'next')],[`addresses/${address}/2.json`,page([tx])]
  ]);
  const manifest={generation,coverage,indexed_from:1,tip,files:[...files.keys()].map(path=>({path}))};
  const calls=[];
  const adapter={
    async readCurrent(){calls.push(['current']);return {manifest};},
    async readGeneration(id){calls.push(['generation',id]);assert.equal(id,generation);return manifest;},
    async readJSON(path,{generation:id}){calls.push(['json',path,id]);assert.equal(id,generation);if(!files.has(path))throw Error('missing');return {generation:id,data:structuredClone(files.get(path))};}
  };
  return {adapter,calls,files};
}
async function request(handle,path,init){const response=await handle(new Request('https://explorer.example'+path,init));return {status:response.status,headers:response.headers,body:await response.json()};}
const handler=(fetchImpl,options={})=>{const store=fixture();return {...store,handle:createHistoryFunction({adapter:store.adapter,fetchImpl,clock:()=>now,...options})};};

test('cloud primary is fixed, anonymous, read-only and supports direct Function path',async()=>{
  let call;const {handle,calls}=handler(async(url,options)=>{call={url,options};return response(payload(coverage));});
  const result=await request(handle,'/.netlify/functions/history/coverage',{headers:{authorization:'must-not-forward',cookie:'must-not-forward'}});
  assert.equal(result.status,200);assert.equal(call.url,'https://explorer-api.xerisweb.com/history/coverage');
  assert.deepEqual(call.options.headers,{accept:'application/json','cache-control':'no-cache'});assert.equal(call.options.credentials,'omit');assert.equal(call.options.redirect,'error');assert.equal(call.options.method,'GET');
  assert.equal(result.body.coverage.source,'cloud');assert.equal(result.body.coverage.stale,false);assert.equal(result.headers.get('cache-control'),'no-store');assert.deepEqual(calls,[]);
});
test('invalid requests fail before any source reads',async()=>{
  let reads=0;const {handle,calls}=handler(async()=>{reads++;throw Error('unexpected');});
  for(const path of ['/api/history/coverage?network=testnet','/api/history/search?q=1&q=2','/api/history/blocks?limit=20','/api/history/block/0','/api/history/block/9007199254740992','/api/history/address/'+'1'.repeat(44),'/api/history/transaction/'+'1'.repeat(63),'/api/history/search?q=https://example.com','/api/history/blocks?cursor=bad']){
    assert.equal((await request(handle,path)).status,400,path);
  }
  const post=await request(handle,'/api/history/coverage',{method:'POST'});assert.equal(post.status,405);assert.equal(post.headers.get('allow'),'GET');assert.equal(reads,0);assert.deepEqual(calls,[]);
});
test('cloud not-indexed and expired outcomes never silently switch to Blobs',async()=>{
  const {handle,calls}=handler(async url=>url.includes('transaction')?response({...payload(null),error:{code:'not_indexed'}},404):response({error:{code:'expired'}},410));
  const missing=await request(handle,'/api/history/transaction/'+signature);assert.equal(missing.status,404);assert.equal(missing.body.coverage.source,'cloud');
  assert.equal((await request(handle,'/api/history/blocks')).status,410);assert.deepEqual(calls,[]);
});
test('offline or HTML cloud falls back to a labelled same-generation stored snapshot',async()=>{
  for(const fetchImpl of [offline,async()=>new Response('<html>SPA</html>',{headers:{'content-type':'text/html'}})]){
    const {handle,calls}=handler(fetchImpl);const result=await request(handle,'/api/history/coverage');
    assert.equal(result.status,200);assert.equal(result.body.coverage.source,'blobs');assert.equal(result.body.coverage.stale,true);assert.equal(result.body.coverage.snapshot_age_ms,3_600_000);assert.deepEqual(result.body.data,result.body.coverage);
    assert.ok(calls.some(v=>v[0]==='json'&&v[1]==='blocks/0.json'&&v[2]===generation));
  }
});
test('explicit wrong-chain evidence fails closed without concealing it with a snapshot',async()=>{
  for(const fetchImpl of [async()=>response(payload(coverage),200,{'x-xeris-network':'testnet'}),async()=>response({...payload(coverage),coverage:{...coverage,chain_id:'wrong'}})]){
    const {handle,calls}=handler(fetchImpl);assert.equal((await request(handle,'/api/history/coverage')).status,503);assert.deepEqual(calls,[]);
  }
});
test('a stored copy older than a day, or of unknown age, is never an answer',async()=>{
  const day=24*60*60*1000,tipTime=now-3_600_000,busy=async()=>new Response('',{status:503,headers:{'retry-after':'7'}});
  const paths=['coverage','blocks','transactions','block/101','transaction/'+signature,'address/'+address,'search?q='+address];
  for(const path of paths)for(const [clock,status] of [[tipTime+day,200],[tipTime+day+1,503],[tipTime+26*day,503]]){
    const result=await request(handler(offline,{clock:()=>clock}).handle,'/api/history/'+path);
    assert.equal(result.status,status,path);
    if(status===503)assert.deepEqual([result.body.coverage,result.body.error.code],[null,'archive_unavailable']);
  }
  // A busy archive is asked again after the wait it named.
  const refused=await request(handler(busy,{clock:()=>tipTime+26*day}).handle,'/api/history/blocks');
  assert.deepEqual([refused.status,refused.headers.get('retry-after')],[503,'7']);
  // A list begun while the copy was young enough starts again; it does not go on in the old copy.
  let at=now;const {handle}=handler(offline,{clock:()=>at});
  const {cursor}=(await request(handle,'/api/history/blocks')).body;at=tipTime+day+1;
  const next=await request(handle,'/api/history/blocks?cursor='+cursor);
  assert.deepEqual([next.status,next.body.error.code],[410,'expired']);
  // A copy that cannot say when its newest block was made.
  const {handle:unknown,files}=handler(offline);const {poh_timestamp,...rest}=files.get('blocks/0.json')['101'];files.set('blocks/0.json',{'101':rest});
  assert.equal((await request(unknown,'/api/history/transactions')).status,503);
});
test('a stored copy kept in the browser counts from its newest block, not from the visit that kept it',async()=>{
  const day=24*60*60*1000,tipTime=now-3_600_000,values=new Map();
  const cacheStorage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key),key:n=>[...values.keys()][n]??null,get length(){return values.size;}};
  const visit=(clock,fetchImpl)=>createHistoryClient('mainnet',{now:()=>clock,cacheStorage,fetchImpl});
  const {handle}=handler(offline),stored=path=>handle(new Request('https://explorer.example'+path));
  const reads=client=>[client.page('transactions'),client.page('blocks'),client.record('transaction',signature)];
  const first=await Promise.all(reads(visit(now,stored)));
  assert.ok(first.every(value=>value.coverage.source==='blobs'));
  for(const value of await Promise.all(reads(visit(tipTime+day,offline))))assert.equal(value.coverage.tip.slot,101);
  for(const clock of [tipTime+day+1,now+26*day])for(const read of reads(visit(clock,offline)))await assert.rejects(read,error=>error.code==='UNAVAILABLE');
  // One that cannot say when its newest block was made.
  for(const [key,text] of values)if(text.includes('snapshot_tip_timestamp_ms'))values.set(key,text.replace(/"snapshot_tip_timestamp_ms":\d+/,'"snapshot_tip_timestamp_ms":null'));
  for(const read of reads(visit(now,offline)))await assert.rejects(read,error=>error.code==='UNAVAILABLE');
  // A copy of the archive's own answer stays what it was: shown as old, however long the outage.
  values.clear();await visit(now,async()=>response({...payload([block]),coverage:{...coverage,source:'cloud'},cursor:null,snapshot_tip:tip})).page('blocks');
  const kept=await visit(now+2*day,offline).page('blocks');
  assert.deepEqual([kept.coverage.source,kept.coverage.stale,kept.coverage.snapshot_age_ms],['cloud',true,2*day]);
});
test('cloud continuation remains on cloud and forwards only the inner cursor',async()=>{
  let healthy=true;const urls=[];const {handle,calls}=handler(async url=>{urls.push(url);if(!healthy)throw Error('down');return response({...payload([block]),cursor:'cloud_inner'});});
  const first=await request(handle,'/api/history/blocks');const cursor=first.body.cursor;
  assert.notEqual(cursor,'cloud_inner');assert.equal(JSON.parse(Buffer.from(cursor,'base64url')).source,'cloud');
  assert.equal((await request(handle,'/api/history/blocks?cursor='+cursor)).status,200);assert.ok(urls.at(-1).endsWith('?cursor=cloud_inner'));
  healthy=false;assert.equal((await request(handle,'/api/history/blocks?cursor='+cursor)).status,503);assert.deepEqual(calls,[]);
  const before=urls.length;assert.equal((await request(handle,'/api/history/transactions?cursor='+cursor)).status,400);assert.equal(urls.length,before);
});
test('Blobs continuation stays on its stored generation after cloud recovers',async()=>{
  let healthy=false,reads=0;const {handle,calls}=handler(async()=>{reads++;if(!healthy)throw Error('down');return response(payload([]));});
  const first=await request(handle,'/api/history/blocks');healthy=true;
  const next=await request(handle,'/api/history/blocks?cursor='+first.body.cursor);
  assert.equal(next.status,200);assert.equal(next.body.coverage.source,'blobs');assert.equal(next.body.cursor,null);assert.equal(reads,1);assert.ok(calls.some(v=>v[0]==='generation'&&v[1]===generation));
});
test('search address cursor continues on matching address only',async()=>{
  const {handle}=handler(offline);const first=await request(handle,'/api/history/search?q='+address);
  assert.equal(first.status,200);assert.equal(first.body.type,'address');assert.equal(first.body.data.transactions[0].signature,signature);
  const cursor=first.body.data.cursor;assert.equal((await request(handle,'/api/history/address/'+address+'?cursor='+cursor)).status,200);
  assert.equal((await request(handle,'/api/history/transactions?cursor='+cursor)).status,400);
});
test('timeouts and oversized bodies are bounded and can use the verified snapshot',async()=>{
  for(const fetchImpl of [async()=>new Promise(()=>{}),async()=>response({},200,{'content-length':'4194305'}),async()=>new Response(new Uint8Array([255]),{headers:{'content-type':'application/json','x-xeris-network':'mainnet','x-xeris-chain-id':chain}})]){
    const {handle}=handler(fetchImpl,{cloudTimeoutMs:10});const result=await request(handle,'/api/history/coverage');assert.equal(result.status,200);assert.equal(result.body.coverage.source,'blobs');
  }
});
test('cloud body deadline cancels an unfinished stream even if fetch ignores abort',async()=>{
  let cancelled=false;
  const fetchImpl=async()=>new Response(new ReadableStream({pull(){return new Promise(()=>{});},cancel(){cancelled=true;return new Promise(()=>{});}}),{headers:{'content-type':'application/json','x-xeris-network':'mainnet','x-xeris-chain-id':chain}});
  const {handle}=handler(fetchImpl,{cloudTimeoutMs:10});const result=await request(handle,'/api/history/coverage');assert.equal(result.status,200);assert.equal(result.body.coverage.source,'blobs');assert.equal(cancelled,true);
});
test('unavailable or stalled fallback stays unavailable and does not leak internal errors',async()=>{
  const adapter={readCurrent:async()=>null,readGeneration:async()=>null,readJSON:async()=>null};
  const handle=createHistoryFunction({adapter,fetchImpl:offline});assert.equal((await request(handle,'/api/history/coverage')).status,503);
  adapter.readCurrent=async()=>new Promise(()=>{});
  const stalled=createHistoryFunction({adapter,fetchImpl:offline,fallbackTimeoutMs:10});const result=await request(stalled,'/api/history/coverage');assert.equal(result.status,503);assert.equal(result.body.coverage,null);
});
test('browser client uses direct Function, validates search and never contacts Mainnet in Testnet',async()=>{
  const {handle}=handler(async url=>{
    const q=new URL(url).searchParams.get('q');
    return response({...payload(q===signature?tx:q===address?{address,transactions:[tx],cursor:null,snapshot_tip:tip}:block),type:q===signature?'transaction':q===address?'address':'block'});
  });
  const paths=[];const fetchImpl=async(path,options)=>{paths.push(path);return handle(new Request('https://explorer.example'+path,options));};
  const client=createHistoryClient('mainnet',{fetchImpl});
  assert.equal((await client.search('101')).data.slot,101);assert.equal((await client.search(signature)).data.instructions[0].decoded.amount_raw,'18446744073709551615');assert.equal((await client.search(address)).data.address,address);
  assert.ok(paths.every(path=>path.startsWith('/.netlify/functions/history/search?q=')));
  const testnet=createHistoryClient('testnet',{fetchImpl});const count=paths.length;await assert.rejects(testnet.search('101'),e=>e.code==='DISABLED');assert.equal(paths.length,count);
  const mismatch=createHistoryClient('mainnet',{fetchImpl:async()=>response({...payload(block),type:'block'})});await assert.rejects(mismatch.search('100'),e=>e.code==='INVALID_ARCHIVE');
});
test('browser pagination validates its original snapshot when current coverage advances',async()=>{
  const later={...coverage,tip:{slot:102,hash:'c'.repeat(64)},counts:{blocks:102,transactions:1}};
  const body={generation,coverage:later,data:[block],snapshot_tip:tip,cursor:null};
  const client=createHistoryClient('mainnet',{fetchImpl:async()=>response(body)});
  const page=await client.page('blocks');assert.equal(page.coverage.tip.slot,102);assert.equal(page.snapshot_tip.slot,101);
  for(const snapshot_tip of [undefined,{slot:103,hash:tip.hash},{slot:100,hash:tip.hash},{slot:101,hash:'invalid'}]){
    const invalid=createHistoryClient('mainnet',{fetchImpl:async()=>response({...body,snapshot_tip})});await assert.rejects(invalid.page('blocks'),e=>e.code==='INVALID_ARCHIVE');
  }
});

test('a rate-limited archive host is reported as a bounded retry, or answered from the stored snapshot',async()=>{
  const busy=headers=>async()=>new Response('<html>429 Too Many Requests</html>',{status:429,headers:{'content-type':'text/html',...headers}});
  const empty={readCurrent:async()=>null,readGeneration:async()=>null,readJSON:async()=>null};
  for(const [headers,expected] of [[{},'2'],[{'retry-after':'7'},'7'],[{'retry-after':'9000'},'2'],[{'retry-after':'120'},'30'],[{'retry-after':'soon'},'2']]){
    const result=await createHistoryFunction({adapter:empty,fetchImpl:busy(headers),clock:()=>now})(new Request('https://explorer.example/api/history/block/101'));
    assert.equal(result.status,503);assert.equal(result.headers.get('retry-after'),expected);assert.equal(result.headers.get('x-xeris-network'),'mainnet');
    assert.equal((await result.json()).error.code,'archive_unavailable');
  }
  // The browser client waits as asked instead of hammering the same record.
  let reads=0,clock=now;
  const handler=createHistoryFunction({adapter:empty,fetchImpl:async()=>{reads++;return busy({'retry-after':'5'})();},clock:()=>now});
  const client=createHistoryClient('mainnet',{cacheStorage:null,now:()=>clock,fetchImpl:path=>handler(new Request('https://explorer.example'+path))});
  await assert.rejects(client.record('block',101),{code:'UNAVAILABLE',retryAfterMs:5000});await assert.rejects(client.record('block',101),{code:'UNAVAILABLE'});assert.equal(reads,1);
  clock+=5001;await assert.rejects(client.record('block',101));assert.equal(reads,2);
  const stored=await createHistoryFunction({adapter:fixture().adapter,fetchImpl:busy({}),clock:()=>now})(new Request('https://explorer.example/api/history/block/101'));
  assert.equal(stored.status,200);assert.equal(stored.headers.get('retry-after'),null);assert.equal((await stored.json()).coverage.source,'blobs');
});
test('after a cloud failure the older stored snapshot can confirm a record but never report it missing',async()=>{
  const busy=async()=>new Response('busy',{status:429,headers:{'content-type':'text/plain','retry-after':'5'}});
  for(const [fetchImpl,retryAfter] of [[busy,'5'],[offline,null]]){
    const {handle}=handler(fetchImpl);
    // Slot 102 and this signature are newer than the snapshot, which only knows slot 101.
    for(const path of ['/api/history/block/102','/api/history/transaction/'+'1'.repeat(63)+'2','/api/history/search?q=102']){
      const result=await request(handle,path);
      assert.equal(result.status,503,path);assert.equal(result.headers.get('retry-after'),retryAfter,path);assert.equal(result.body.error.code,'archive_unavailable');assert.equal(result.body.coverage,null);
    }
    assert.equal((await request(handle,'/api/history/block/101')).status,200);
  }
  // The browser keeps showing its own copy of the record instead of calling it missing.
  let healthy=true;const {handle}=handler(async()=>healthy?response(payload({...block,slot:101})):busy());
  const values=new Map(),cacheStorage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
  const client=createHistoryClient('mainnet',{cacheStorage,now:()=>now,fetchImpl:(path,init)=>handle(new Request('https://explorer.example'+path,init))});
  assert.equal((await client.record('block','101')).coverage.stale,false);healthy=false;
  const kept=await client.record('block','101');assert.equal(kept.data.slot,101);assert.equal(kept.coverage.stale,true);
});

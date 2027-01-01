import test from 'node:test';
import assert from 'node:assert/strict';
import {createArchiveRecorder} from '../src/archive-recorder.mjs';
import {readdir} from 'node:fs/promises';

test('the collector is not scheduled, and no address reports a copy that nothing adds to (AUTOMATIC-BACKUP.md)',async()=>{
  const functions=await readdir(new URL('../netlify/functions/',import.meta.url));
  assert.deepEqual(functions.filter(name=>/^archive-(record|status)/.test(name)),[]);
});
test('collector uses only fixed public source and persists bounded catch-up progress',async()=>{
  let slot=0;const requests=[],calls=[];
  const archive={current:async()=>slot?{manifest:{tip:{slot},source_tip:{slot:50000}}}:null,
    append:async batch=>{slot=batch.next_after_slot;calls.push(slot);return {status:'recorded',slot,source_slot:50000};}};
  const run=createArchiveRecorder({archive,clock:()=>0,log:()=>{},fetchImpl:async(url,init)=>{requests.push([url,init]);return new Response(JSON.stringify({next_after_slot:slot+1000}),{headers:{'content-type':'application/json','x-xeris-chain-id':'xeris-mainnet-v4','x-xeris-network':'mainnet'}});}});
  assert.equal((await (await run(new Request('https://attacker.invalid/?source=bad'))).json()).batches,4);
  assert.deepEqual(calls,[1000,2000,3000,4000]);
  assert.ok(requests.every(([url,init])=>url.startsWith('https://explorer-api.xerisweb.com/history/backup?after_slot=')&&init.method==='GET'&&init.redirect==='error'&&init.credentials==='omit'&&init.signal instanceof AbortSignal));
});
test('HTTP failures, wrong-chain headers and oversized bodies never reach storage append',async()=>{
  for(const response of [()=>new Response('no',{status:503}),()=>new Response('{}',{headers:{'content-type':'application/json','x-xeris-chain-id':'testnet','x-xeris-network':'mainnet'}}),()=>new Response('{}',{headers:{'content-type':'application/json','x-xeris-chain-id':'xeris-mainnet-v4','x-xeris-network':'mainnet','content-length':'5000000'}})]){
    let writes=0;const run=createArchiveRecorder({archive:{current:async()=>null,append:async()=>{writes++;}},clock:()=>0,log:()=>{},fetchImpl:async()=>response()});
    assert.equal((await (await run()).json()).status,'retry');assert.equal(writes,0);
  }
});
test('a hung storage read cannot keep the scheduled handler waiting indefinitely',async()=>{
  let writes=0;const run=createArchiveRecorder({archive:{current:()=>new Promise(()=>{}),append:async()=>{writes++;}},ioTimeoutMs:5,log:()=>{}});
  const result=await Promise.race([run().then(r=>r.json()),new Promise((_,reject)=>setTimeout(()=>reject(new Error('handler remained stuck')),200))]);
  assert.equal(result.status,'retry');assert.equal(writes,0);
});
test('a busy archive retries the same committed position with smaller batches',async()=>{
  let slot=0;const urls=[];
  const run=createArchiveRecorder({clock:()=>0,log:()=>{},archive:{current:async()=>slot?{manifest:{tip:{slot},source_tip:{slot:50000}}}:null,append:async b=>{slot=b.next_after_slot;return {status:'recorded',slot,source_slot:50000};}},
    fetchImpl:async url=>{urls.push(url);if(urls.length===1)return new Response('busy',{status:503});return new Response(JSON.stringify({next_after_slot:slot+1000}),{headers:{'content-type':'application/json','x-xeris-chain-id':'xeris-mainnet-v4','x-xeris-network':'mainnet'}});}});
  const result=await (await run()).json();assert.equal(result.slot,4000);assert.ok(urls[0].endsWith('after_slot=0&limit=10000'));assert.ok(urls[1].endsWith('after_slot=0&limit=1000'));assert.ok(urls.slice(1).every(url=>url.endsWith('&limit=1000')));
});
test('wrong-network busy responses and malformed successful responses never trigger a smaller-batch retry',async()=>{
  for(const response of [()=>new Response('busy',{status:503,headers:{'x-xeris-chain-id':'testnet'}}),()=>new Response('malformed',{headers:{'content-type':'application/json','x-xeris-chain-id':'xeris-mainnet-v4','x-xeris-network':'mainnet'}})]){
    let calls=0;const run=createArchiveRecorder({archive:{current:async()=>null,append:async()=>assert.fail('must not write')},clock:()=>0,log:()=>{},fetchImpl:async()=>{calls++;return response();}});
    assert.equal((await (await run()).json()).status,'retry');assert.equal(calls,1);
  }
});

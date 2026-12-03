import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createIncrementalHistoryStore,createAutomaticHistoryAdapter,HISTORY_CHAIN,HISTORY_CHECKPOINT,INCREMENTAL_PREFIX} from './incremental-blobs.mjs';
import {createHistoryApiHandler} from './read-api.mjs';
import {createHistoryFunction} from '../../netlify/functions/history.mjs';
import {validateCoverage} from '../../src/history-client.mjs';

const hash=n=>n===HISTORY_CHECKPOINT.slot?HISTORY_CHECKPOINT.hash:createHash('sha256').update('block-'+n).digest('hex');
const address='1'.repeat(32),other='2'.repeat(32);
const signature=(()=>{let n=BigInt('0x'+'07'.repeat(64)),s='';const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';while(n){s=alphabet[Number(n%58n)]+s;n/=58n;}return s;})();
const stream=data=>new Response(data).body;
function memory(){const data=new Map();let revision=0;const calls=[];return {data,calls,
  async get(key){calls.push(['get',key]);return data.has(key)?stream(data.get(key).bytes):null;},
  async getWithMetadata(key){const value=data.get(key);return value?{data:stream(value.bytes),etag:value.etag}:null;},
  async set(key,value,options={}){calls.push(['set',key]);const old=data.get(key);if(options.onlyIfNew&&old||options.onlyIfMatch&&old?.etag!==options.onlyIfMatch)return {modified:false};const etag=String(++revision);data.set(key,{bytes:Buffer.from(typeof value==='string'?value:new Uint8Array(value)),etag});return {modified:true,etag};}
};}
function batch(after,last,{txSlot=1,status='unknown',source=last}={}){
  const blocks=[];for(let slot=after+1;slot<=last;slot++)blocks.push({slot,hash:hash(slot),previous_hash:slot===1?'':hash(slot-1),transaction_count:slot===txSlot?1:0,transactions:slot===txSlot?[signature]:[],poh_timestamp:1000+slot});
  const transactions=txSlot>after&&txSlot<=last?[{signature,signatures:[signature],slot:txSlot,block_hash:hash(txSlot),position:0,addresses:[address],backup_addresses:[address,other],wire_base64:'AQ==',status,receipt:null,instructions:[]}]:[];
  return {schema_version:1,chain_id:HISTORY_CHAIN,checkpoint:HISTORY_CHECKPOINT,generation:'a'.repeat(64),indexed_from:1,source_tip:{slot:source,hash:hash(source)},previous:{slot:after,hash:after?hash(after):''},blocks,transactions,next_after_slot:last,complete:last===source,coverage:{chain_id:HISTORY_CHAIN,indexed_from:1,tip:{slot:source,hash:hash(source)},gaps:[],revision:0,verified_at_ms:100000,stale:false}};
}
async function setup(last=10){const store=memory(),archive=createIncrementalHistoryStore({store,clock:()=>100000});await archive.append(batch(0,last));return {store,archive};}

test('bounded batches reuse sealed objects and atomically advance a separate chain-specific checkpoint',async()=>{
  const {store,archive}=await setup(1000),before=await archive.current();
  const sealed=before.manifest.refs['blocks/0.json'];
  const result=await archive.append(batch(1000,1002));const after=await archive.current();
  assert.equal(result.slot,1002);assert.deepEqual(after.manifest.refs['blocks/0.json'],sealed);
  assert.equal(after.manifest.transaction_count,1);assert.equal(after.manifest.coverage.counts.blocks,1002);
  assert.ok([...store.data.keys()].every(key=>key.startsWith(INCREMENTAL_PREFIX)));
  assert.equal(store.calls.filter(([kind])=>kind==='set').at(-1)[1],INCREMENTAL_PREFIX+'current.json');
  assert.equal((await archive.readObject(after.manifest,`transactions/${signature}.json`)).record.backup_addresses,undefined);
  assert.equal(after.manifest.address_counts[other],1);
});
test('wrong chain, gap, parent, checkpoint, coverage, missing transaction and changed signed bytes never activate',async()=>{
  const changes=[b=>{b.chain_id='xeris-testnet';},b=>{b.blocks[0].slot++;},b=>{b.previous.hash='0'.repeat(64);},b=>{b.checkpoint={...HISTORY_CHECKPOINT,hash:'f'.repeat(64)};},b=>{b.coverage.gaps=[{from:2,to:2}];},b=>{b.transactions=[];},b=>{b.transactions[0].wire_base64='Ag==';},b=>{b.coverage.stale=true;},b=>{b.coverage.verified_at_ms=0;},b=>{b.coverage.verified_at_ms=200000;},b=>{b.generation='wrong';},b=>{b.coverage.tip={slot:9,hash:hash(9)};},b=>{b.coverage.indexed_from=2;}];
  for(const change of changes){const {archive}=await setup();const before=await archive.current(),candidate=batch(0,10);change(candidate);await assert.rejects(archive.append(candidate));assert.equal((await archive.current()).manifest.generation,before.manifest.generation);}
});
test('late outcomes and receipt participants reconcile without duplicating transactions or rewinding tip',async()=>{
  const {archive}=await setup(20);await archive.append(batch(0,5,{status:'confirmed',source:20}),{repair:true});
  const current=await archive.current();assert.equal(current.manifest.tip.slot,20);assert.equal(current.manifest.repair_after,5);
  assert.equal(current.manifest.transaction_count,1);assert.equal(current.manifest.address_counts[address],1);
  assert.equal(current.manifest.outcomes.confirmed,1);assert.equal(current.manifest.outcomes.unknown,0);
  assert.equal((await archive.readObject(current.manifest,`transactions/${signature}.json`)).record.status,'confirmed');
  await archive.append(batch(0,5,{status:'unknown',source:20}),{repair:true});assert.equal((await archive.current()).manifest.outcomes.confirmed,1);
  await assert.rejects(archive.append(batch(0,5,{status:'failed',source:20}),{repair:true}),/Conflicting execution outcome/);
});
test('concurrent collectors cannot overwrite a successful publication',async()=>{
  const {archive}=await setup();const before=await archive.current();await archive.append(batch(10,11),{before});
  const winner=(await archive.current()).manifest.generation;
  await assert.rejects(archive.append(batch(10,12),{before}),/checkpoint conflict/);
  assert.equal((await archive.current()).manifest.generation,winner);
});
test('interrupted staging preserves last generation and retry resumes with collision checks',async()=>{
  const {store,archive}=await setup(),original=store.set.bind(store),prior=await archive.current();let failure=true;
  store.set=async(key,...args)=>{if(failure&&key.includes('/objects/'))throw new Error('interrupted');return original(key,...args);};
  await assert.rejects(archive.append(batch(10,12)));assert.equal((await archive.current()).manifest.generation,prior.manifest.generation);
  failure=false;await archive.append(batch(10,12));assert.equal((await archive.current()).manifest.tip.slot,12);
});
test('tampered content and manifest fail digest verification; deadline prevents checkpoint advancement',async()=>{
  const {archive,store}=await setup(),prior=await archive.current();
  await assert.rejects(archive.append(batch(10,12),{deadline:()=>{throw new Error('deadline');}}),/deadline/);
  assert.equal((await archive.current()).manifest.generation,prior.manifest.generation);
  const ref=prior.manifest.refs['blocks/0.json'];store.data.get(INCREMENTAL_PREFIX+'objects/'+ref.sha256).bytes=Buffer.from('{}');
  await assert.rejects(archive.readObject(prior.manifest,'blocks/0.json'),/integrity/);
});
test('legacy snapshot remains selected while new history is below its checkpoint',async()=>{
  const {archive}=await setup();const legacy={readCurrent:async()=>({manifest:{generation:'legacy',tip:{slot:50257}}}),readGeneration:async g=>({generation:g}),readJSON:async()=>({data:'legacy'})};
  const adapter=createAutomaticHistoryAdapter({legacy,incremental:archive});assert.equal((await adapter.readCurrent()).manifest.generation,'legacy');assert.deepEqual(await adapter.readJSON('blocks/0.json',{generation:'legacy'}),{data:'legacy'});
  await assert.rejects(adapter.readGeneration((await archive.current()).manifest.generation),/generation is unavailable/);
});
test('existing shards are prefetched with bounded parallel reads rather than one round-trip per block prefix',async()=>{
  const {store,archive}=await setup(1000),original=store.get.bind(store);let active=0,maximum=0,reads=0;
  store.get=async(key,...args)=>{if(key.includes('/objects/')){active++;reads++;maximum=Math.max(active,maximum);await new Promise(resolve=>setTimeout(resolve,1));try{return await original(key,...args);}finally{active--;}}return original(key,...args);};
  await archive.append(batch(1000,2000));assert.ok(reads>200);assert.ok(maximum>1);assert.ok(maximum<=8);
});
test('transaction/address indexes split into bounded sorted pages and late participants update only their page',async()=>{
  const encode=n=>{let value=BigInt('0x'+'07'.repeat(60)+n.toString(16).padStart(8,'0')),s='';const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';while(value){s=alphabet[Number(value%58n)]+s;value/=58n;}return s;};
  function busy(after,last){const result=batch(after,last,{txSlot:0});for(const block of result.blocks){const sig=encode(block.slot);block.transactions=[sig];block.transaction_count=1;result.transactions.push({signature:sig,signatures:[sig],slot:block.slot,position:0,block_hash:block.hash,addresses:[address],backup_addresses:block.slot===1?[address]:[address,other],wire_base64:'AQ==',status:'unknown',instructions:[],receipt:null});}return result;}
  const store=memory(),archive=createIncrementalHistoryStore({store,clock:()=>100000});await archive.append(busy(0,1200));
  const first=(await archive.current()).manifest;assert.ok(first.lists.transactions.length>1);assert.equal(first.transaction_count,1200);
  for(const pages of Object.values(first.lists))for(const page of pages)assert.ok(page.count<=1000);
  const sealed=first.lists.transactions[0].path,ref=first.refs[sealed];await archive.append(busy(1200,1201));
  assert.deepEqual((await archive.current()).manifest.refs[sealed],ref);
  const repair=busy(0,1);repair.source_tip={slot:1201,hash:hash(1201)};repair.coverage.tip=repair.source_tip;repair.complete=false;repair.transactions[0].backup_addresses=[address,other];
  await archive.append(repair,{repair:true});const final=(await archive.current()).manifest;
  assert.equal(final.transaction_count,1201);assert.equal(final.address_counts[other],1201);assert.equal(final.lists[other][0].first.slot,1);
  const rows=await archive.readObject(final,final.lists[other][0].path);assert.equal(rows[0].slot,1);assert.equal(rows[1].slot,2);
  assert.ok(!Object.hasOwn(final.refs,'indexes/transactions.json'));assert.deepEqual(final.refs[sealed],ref);
  for(const [after,last]of [[1201,11201],[11201,21201],[21201,27201]])await archive.append(batch(after,last,{txSlot:0}));
  const adapter=createAutomaticHistoryAdapter({incremental:archive,legacy:{readCurrent:async()=>null}}),generation=(await adapter.readCurrent()).manifest.generation;
  for(const prefix of ['lists/transactions','addresses/'+other]){
    const firstPage=(await adapter.readJSON(prefix+'/1.json',{generation})).data;assert.equal(firstPage.data[0].slot,1201);assert.equal(firstPage.data.at(-1).slot,1102);
    const crossing=(await adapter.readJSON(prefix+'/8.json',{generation})).data;assert.equal(crossing.data[0].slot,501);assert.equal(crossing.data.at(-1).slot,402);
    const lastPage=(await adapter.readJSON(prefix+'/13.json',{generation})).data;assert.equal(lastPage.data.length,1);assert.equal(lastPage.data[0].slot,1);assert.equal(lastPage.cursor,null);
  }
});
test('v2 supports historical block/hash/transaction/address search and stable generation-bound pagination',async()=>{
  const store=memory(),archive=createIncrementalHistoryStore({store,clock:()=>100000});
  for(const [first,last]of [[0,10000],[10000,20000],[20000,27202]])await archive.append(batch(first,last,{source:27202}));
  const adapter=createAutomaticHistoryAdapter({incremental:archive,legacy:{readCurrent:async()=>null}}),handle=createHistoryApiHandler({adapter});
  const get=async path=>{const response=await handle(new Request('https://fixture/api/history'+path));assert.equal(response.status,200,path);return response.json();};
  for(const path of ['/block/1','/block/'+hash(1),'/transaction/'+signature,'/address/'+address,'/search?q='+signature])await get(path);
  const first=await get('/blocks');assert.equal(first.data[0].slot,27202);assert.equal(first.data.at(-1).slot,27103);
  await archive.append(batch(27202,27203));const second=await get('/blocks?cursor='+first.cursor);
  assert.equal(second.generation,first.generation);assert.equal(second.data[0].slot,27102);
  const latest=await get('/blocks');assert.equal(latest.data[0].slot,27203);assert.notEqual(latest.generation,first.generation);
  const publicHistory=createHistoryFunction({adapter,clock:()=>100000,fetchImpl:async()=>new Response('offline',{status:503})});
  const response=await publicHistory(new Request('https://fixture/.netlify/functions/history/transactions'));assert.equal(response.status,200);
  const payload=await response.json();assert.equal(validateCoverage(payload).source,'blobs');assert.equal(payload.data[0].signature,signature);
});

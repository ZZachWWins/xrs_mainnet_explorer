import {createHash} from 'node:crypto';
import {createHistoryBlobAdapter, safeArchivePath} from './blobs.mjs';

export const HISTORY_CHAIN = 'xeris-mainnet-v4';
export const HISTORY_CHECKPOINT = Object.freeze({slot:27201,hash:'0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3'});
export const INCREMENTAL_PREFIX = `chains/${HISTORY_CHAIN}/incremental/`;
const HASH=/^[a-f0-9]{64}$/, GEN=HASH, ADDRESS=/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, SIG=/^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const MAX_OBJECT=8*1024*1024, MAX_MANIFEST=4*1024*1024, MAX_FILES=50_000;
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const need=(v,message)=>{if(!v)throw new Error(message);};
const digest=v=>createHash('sha256').update(v).digest('hex');
const bytes=v=>Buffer.from(JSON.stringify(v));
const decode=v=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(v));
const tip=v=>object(v)&&integer(v.slot)&&(v.slot===0?v.hash==='':HASH.test(v.hash));
const sameTip=(a,b)=>a.slot===b.slot&&a.hash===b.hash;
const order=(a,b)=>a.slot-b.slot||a.position-b.position;
async function parallel(items,operation){let at=0;const results=new Array(items.length);await Promise.all(Array.from({length:Math.min(8,items.length)},async()=>{while(at<items.length){const i=at++;results[i]=await operation(items[i]);}}));return results;}
const indexKey=entry=>({slot:entry.slot,position:entry.position});
function pageAt(pages,entry){let low=0,high=pages.length;while(low<high){const mid=(low+high)>>>1;if(order(pages[mid].last,entry)<0)low=mid+1;else high=mid;}return Math.min(low,Math.max(0,pages.length-1));}

async function readBytes(value,limit){
  need(value!==null&&value!==undefined,'Missing archive object');
  if(!value.getReader){const result=Buffer.from(value);need(result.length<=limit,'Archive object too large');return result;}
  const reader=value.getReader(),chunks=[];let total=0;
  try {while(true){const {value,done}=await reader.read();if(done)break;total+=value.byteLength;need(total<=limit,'Archive object too large');chunks.push(value);}return Buffer.concat(chunks,total);}
  catch(error){void reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
}
function validateManifest(m){
  need(object(m)&&m.schema_version===2&&m.chain_id===HISTORY_CHAIN&&GEN.test(m.generation)&&tip(m.tip)&&m.tip.slot>0
    &&tip(m.source_tip)&&m.source_tip.slot>=m.tip.slot&&integer(m.updated_at_ms)&&object(m.refs)&&object(m.address_counts)
    &&integer(m.transaction_count)&&object(m.outcomes)&&object(m.coverage)&&object(m.lists)&&integer(m.next_index_id),'Invalid incremental manifest');
  need(Object.keys(m.refs).length<=MAX_FILES,'Too many archive objects');
  for(const [path,ref]of Object.entries(m.refs))need(safeArchivePath(path)&&object(ref)&&HASH.test(ref.sha256)&&integer(ref.bytes)&&ref.bytes>0&&ref.bytes<=MAX_OBJECT,'Invalid archive reference');
  for(const [address,count]of Object.entries(m.address_counts))need(ADDRESS.test(address)&&integer(count)&&count>0,'Invalid address index');
  const pagePaths=new Set();
  for(const [key,pages]of Object.entries(m.lists)){
    need((key==='transactions'||ADDRESS.test(key))&&Array.isArray(pages)&&pages.length<=MAX_FILES,'Invalid list index');let count=0,last=null;
    for(const p of pages){need(object(p)&&/^indexes\/pages\/[0-9]+\.json$/.test(p.path)&&m.refs[p.path]&&!pagePaths.has(p.path)
      &&integer(p.count)&&p.count>0&&p.count<=1000&&object(p.first)&&object(p.last)&&integer(p.first.slot)&&integer(p.first.position)&&integer(p.last.slot)&&integer(p.last.position)
      &&order(p.first,p.last)<=0&&(!last||order(last,p.first)<0),'Invalid sorted index page');pagePaths.add(p.path);last=p.last;count+=p.count;}
    need(count===(key==='transactions'?m.transaction_count:m.address_counts[key]),'Index count mismatch');
  }
  need(Array.isArray(m.lists.transactions)&&Object.keys(m.address_counts).every(a=>Array.isArray(m.lists[a])),'Missing list index');
  need(m.coverage.chain_id===HISTORY_CHAIN&&m.coverage.indexed_from===1&&sameTip(m.coverage.tip,m.tip)
    &&m.coverage.counts?.blocks===m.tip.slot&&m.coverage.counts?.transactions===m.transaction_count&&Array.isArray(m.coverage.gaps)&&m.coverage.gaps.length===0,'Invalid incremental coverage');
  const {generation,...body}=m;need(generation===digest(bytes(body)),'Incremental manifest digest mismatch');
  return m;
}

/** Immutable, content-addressed shards. Only the small checkpoint is replaced, using CAS.
 * Existing v1 generations remain available; neither catch-up nor a failed batch deletes them.
 * This copies the archive's verified public evidence, not independent consensus validation.
 */
export function createIncrementalHistoryStore({store,openStore,clock=Date.now}={}){
  let pending;const manifests=new Map();
  async function client(){if(!pending)pending=Promise.resolve(store??(openStore?openStore():(async()=>{const {getStore}=await import('@netlify/blobs');return getStore({name:'xeris-explorer-history',consistency:'strong'});})()));return pending;}
  async function readGeneration(generation){
    need(GEN.test(generation),'Invalid incremental generation');
    if(manifests.has(generation))return manifests.get(generation);
    const raw=await (await client()).get(INCREMENTAL_PREFIX+`manifests/${generation}.json`,{type:'stream',consistency:'strong'});
    if(raw===null)throw new Error('Archive generation is unavailable');
    const m=validateManifest(decode(await readBytes(raw,MAX_MANIFEST)));need(m.generation===generation,'Generation mismatch');
    if(manifests.size>=2)manifests.delete(manifests.keys().next().value);manifests.set(generation,m);return m;
  }
  async function current(){
    const result=await (await client()).getWithMetadata(INCREMENTAL_PREFIX+'current.json',{type:'stream',consistency:'strong'});
    if(result===null)return null;
    const p=decode(await readBytes(result.data,4096));
    need(object(p)&&p.schema_version===2&&p.chain_id===HISTORY_CHAIN&&GEN.test(p.generation)&&tip(p.tip)&&typeof result.etag==='string'&&result.etag,'Invalid incremental checkpoint');
    const manifest=await readGeneration(p.generation);need(sameTip(p.tip,manifest.tip),'Checkpoint mismatch');return {manifest,etag:result.etag};
  }
  async function readObject(manifest,path){
    const ref=manifest.refs[path];if(!ref)return null;
    const raw=await (await client()).get(INCREMENTAL_PREFIX+'objects/'+ref.sha256,{type:'stream',consistency:'strong'});
    const data=await readBytes(raw,ref.bytes);need(data.length===ref.bytes&&digest(data)===ref.sha256,'Archive object integrity failure');return decode(data);
  }
  async function immutable(key,data){
    const remote=await client(),result=await remote.set(key,data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength),{onlyIfNew:true});
    if(result?.modified===true)return;
    const old=await readBytes(await remote.get(key,{type:'stream',consistency:'strong'}),data.length);
    need(old.length===data.length&&digest(old)===digest(data),'Immutable archive collision');
  }
  async function append(batch,{before,deadline=()=>{},repair=false}={}){
    if(before===undefined)before=await current();
    const prior=before?.manifest,oldTip=prior?.tip??{slot:0,hash:''};
    need(object(batch)&&batch.schema_version===1&&batch.chain_id===HISTORY_CHAIN&&sameTip(batch.checkpoint??{},HISTORY_CHECKPOINT)
      &&tip(batch.previous)&&batch.previous.slot<=oldTip.slot&&tip(batch.source_tip)&&batch.source_tip.slot>=oldTip.slot
      &&batch.indexed_from===1&&Array.isArray(batch.blocks)&&batch.blocks.length<=10000&&Array.isArray(batch.transactions)
      &&HASH.test(batch.generation)&&batch.coverage?.chain_id===HISTORY_CHAIN&&batch.coverage.indexed_from===1&&sameTip(batch.coverage.tip??{},batch.source_tip)
      &&batch.coverage.stale===false&&integer(batch.coverage.verified_at_ms)&&batch.coverage.verified_at_ms>0
      &&clock()-batch.coverage.verified_at_ms>=0&&clock()-batch.coverage.verified_at_ms<=120000
      &&Array.isArray(batch.coverage.gaps)&&batch.coverage.gaps.length===0,'Invalid archive batch binding');
    const refs={...(prior?.refs??{})},changed=new Map(),cache=new Map();
    const lists=structuredClone(prior?.lists??{transactions:[]});let nextIndexId=prior?.next_index_id??0;
    async function load(path,fallback){if(changed.has(path))return changed.get(path);if(cache.has(path))return cache.get(path);const value=prior?await readObject(prior,path):null;const result=value??fallback;cache.set(path,result);return result;}
    async function edit(path,fallback){if(!changed.has(path))changed.set(path,structuredClone(await load(path,fallback)));return changed.get(path);}
    async function storedBlock(slot){const shard=await load(`blocks/${Math.floor(slot/1000)}.json`,{});return shard[String(slot)];}
    async function insert(key,entry){
      const pages=lists[key]??(lists[key]=[]);let at=pageAt(pages,entry),page=pages[at];
      if(!page){page={path:`indexes/pages/${nextIndexId++}.json`,count:0,first:indexKey(entry),last:indexKey(entry)};pages.push(page);}
      const values=await edit(page.path,[]);need(Array.isArray(values)&&values.length===page.count,'Index page contents mismatch');
      const existing=values.find(value=>order(value,entry)===0);if(existing){need(existing.signature===entry.signature,'Conflicting index membership');return false;}
      values.push(entry);values.sort(order);
      if(values.length>1000){const right=values.splice(500),path=`indexes/pages/${nextIndexId++}.json`;changed.set(path,right);pages.splice(at+1,0,{path,count:right.length,first:indexKey(right[0]),last:indexKey(right.at(-1))});}
      Object.assign(page,{count:values.length,first:indexKey(values[0]),last:indexKey(values.at(-1))});return true;
    }
    // Read only the old shards this batch can touch, with bounded concurrency.
    // Hundreds of sequential hash-prefix reads would exhaust a scheduled run.
    const paths=new Set([`blocks/${Math.floor(batch.previous.slot/1000)}.json`]);
    for(const block of batch.blocks){need(object(block)&&integer(block.slot)&&HASH.test(block.hash),'Invalid archive block');paths.add(`blocks/${Math.floor(block.slot/1000)}.json`);paths.add(`hashes/${block.hash.slice(0,2)}.json`);}
    for(const tx of batch.transactions){need(object(tx)&&SIG.test(tx.signature)&&integer(tx.slot)&&integer(tx.position)&&Array.isArray(tx.addresses)
      &&(tx.backup_addresses===undefined||Array.isArray(tx.backup_addresses)),'Invalid backup transaction');paths.add(`transactions/${tx.signature}.json`);
      for(const key of ['transactions',...(tx.backup_addresses??tx.addresses)]){const pages=lists[key];if(pages?.length)paths.add(pages[pageAt(pages,tx)].path);}}
    await parallel([...paths].filter(path=>refs[path]),async path=>{deadline();cache.set(path,await readObject(prior,path));deadline();});
    if(batch.previous.slot===0)need(batch.previous.hash==='','Invalid genesis parent');
    else need((await storedBlock(batch.previous.slot))?.hash===batch.previous.hash,'Archive continuation does not join stored history');
    const transactions=new Map();for(const tx of batch.transactions){need(object(tx)&&SIG.test(tx.signature)&&!transactions.has(tx.signature),'Duplicate or invalid transaction');transactions.set(tx.signature,tx);}
    const addressCounts={...(prior?.address_counts??{})},outcomes={...(prior?.outcomes??{})};let transactionCount=prior?.transaction_count??0,last=batch.previous;
    for(const block of batch.blocks){
      deadline();need(object(block)&&block.slot===last.slot+1&&HASH.test(block.hash)&&block.previous_hash===last.hash&&Array.isArray(block.transactions)
        &&block.transaction_count===block.transactions.length,'Noncontiguous or malformed archive block');
      if(block.slot===HISTORY_CHECKPOINT.slot)need(block.hash===HISTORY_CHECKPOINT.hash,'Pinned checkpoint mismatch');
      const previous=block.slot<=oldTip.slot?await storedBlock(block.slot):null;
      if(previous)need(previous.hash===block.hash&&JSON.stringify(previous.transactions)===JSON.stringify(block.transactions),'Stored canonical history changed');
      else need(block.slot>oldTip.slot,'Stored history gap');
      const shard=await edit(`blocks/${Math.floor(block.slot/1000)}.json`,{});shard[String(block.slot)]=block;
      const hashes=await edit(`hashes/${block.hash.slice(0,2)}.json`,{});need(hashes[block.hash]===undefined||hashes[block.hash]===block.slot,'Duplicate block hash');hashes[block.hash]=block.slot;
      for(let position=0;position<block.transactions.length;position++){
        const signature=block.transactions[position],incoming=transactions.get(signature);
        need(SIG.test(signature)&&incoming&&incoming.slot===block.slot&&incoming.block_hash===block.hash&&incoming.position===position
          &&Array.isArray(incoming.addresses)&&typeof incoming.wire_base64==='string'&&incoming.wire_base64.length>0
          &&['unknown','confirmed','partial','failed'].includes(incoming.status),'Transaction coverage mismatch');
        transactions.delete(signature);
        const {backup_addresses,...candidate}=incoming,path=`transactions/${signature}.json`,stored=await load(path,null),old=stored?.record;
        let tx=candidate;
        if(old)need(old.slot===tx.slot&&old.position===tx.position&&old.block_hash===tx.block_hash&&old.wire_base64===tx.wire_base64,'Immutable transaction changed');
        else {need(!previous,'Stored transaction missing');need(await insert('transactions',{signature,slot:tx.slot,position}),'Duplicate transaction index');transactionCount++;}
        if(old&&old.status!=='unknown'){need(tx.status==='unknown'||tx.status===old.status,'Conflicting execution outcome');if(tx.status==='unknown')tx=old;}
        if(old)outcomes[old.status]=(outcomes[old.status]??0)-1;outcomes[tx.status]=(outcomes[tx.status]??0)+1;
        need(backup_addresses===undefined||Array.isArray(backup_addresses),'Invalid backup address membership');
        const addresses=new Set(backup_addresses??tx.addresses);need(addresses.size<=4096&&[...addresses].every(a=>ADDRESS.test(a)),'Invalid transaction addresses');
        const indexed=new Set(stored?.indexed_addresses??[]);
        for(const address of addresses){if(!indexed.has(address)){need(await insert(address,{signature,slot:tx.slot,position}),'Duplicate address index');addressCounts[address]=(addressCounts[address]??0)+1;indexed.add(address);}}
        changed.set(path,{record:tx,indexed_addresses:[...indexed].sort()});
      }
      last={slot:block.slot,hash:block.hash};
    }
    need(transactions.size===0&&batch.next_after_slot===last.slot&&last.slot<=batch.source_tip.slot
      &&batch.complete===(last.slot===batch.source_tip.slot),'Incomplete archive batch');
    if(last.slot===batch.source_tip.slot)need(last.hash===batch.source_tip.hash,'Source tip mismatch');
    need(repair||last.slot>=oldTip.slot,'Batch must reach stored tip');
    const scannedTo=last.slot;if(last.slot<oldTip.slot)last=oldTip;
    if(!last.slot)return {status:'empty',slot:0};
    let objectsWritten=0,bytesWritten=0;
    const writes=[...changed];let nextWrite=0;
    await Promise.all(Array.from({length:Math.min(8,writes.length)},async()=>{while(nextWrite<writes.length){const [path,value]=writes[nextWrite++];deadline();const data=bytes(value);need(data.length>0&&data.length<=MAX_OBJECT,'Archive shard limit reached');const ref={sha256:digest(data),bytes:data.length};if(refs[path]?.sha256===ref.sha256)continue;await immutable(INCREMENTAL_PREFIX+'objects/'+ref.sha256,data);refs[path]=ref;objectsWritten++;bytesWritten+=data.length;}}));
    const coverage={chain_id:HISTORY_CHAIN,indexed_from:1,tip:last,counts:{blocks:last.slot,transactions:transactionCount},gaps:[],genesis_block_present:true,
      execution_outcomes:outcomes,block_shard_size:1000,list_page_size:100,revision:batch.coverage.revision??0,
      canonical_basis:'Public Sydney archive evidence with pinned checkpoint and contiguous parent links; not independent consensus validation.',
      address_coverage:batch.coverage.address_coverage,raw_wire_coverage:batch.coverage.raw_wire_coverage,source:'blobs',stale:true};
    const body={schema_version:2,chain_id:HISTORY_CHAIN,tip:last,source_tip:batch.source_tip,updated_at_ms:clock(),repair_after:repair?(scannedTo>=last.slot?0:scannedTo):(prior?.repair_after??0),refs,lists,next_index_id:nextIndexId,address_counts:addressCounts,transaction_count:transactionCount,outcomes,coverage};
    const manifest={generation:digest(bytes(body)),...body};validateManifest(manifest);facade(manifest);
    const data=bytes(manifest);need(data.length<=MAX_MANIFEST,'Archive manifest limit reached');deadline();await immutable(INCREMENTAL_PREFIX+`manifests/${manifest.generation}.json`,data);deadline();
    const result=await (await client()).set(INCREMENTAL_PREFIX+'current.json',JSON.stringify({schema_version:2,chain_id:HISTORY_CHAIN,generation:manifest.generation,tip:last}),before?{onlyIfMatch:before.etag}:{onlyIfNew:true});
    need(result?.modified===true,'Archive checkpoint conflict');
    return {status:'recorded',slot:last.slot,source_slot:batch.source_tip.slot,generation:manifest.generation,objects:objectsWritten,bytes:bytesWritten};
  }
  return {current,readGeneration,readObject,append};
}

// Present v2 through the established read-only API. Lists are assembled at the
// immutable generation's tip; old numbered pages never need to be rewritten.
function facade(m){
  const paths=Object.keys(m.refs).filter(p=>!p.startsWith('indexes/'));
  const add=(prefix,count)=>{for(let i=1;i<=Math.max(1,Math.ceil(count/100));i++)paths.push(`${prefix}/${i}.json`);};
  add('lists/blocks',m.tip.slot);add('lists/transactions',m.transaction_count);
  for(const [address,count]of Object.entries(m.address_counts))add('addresses/'+address,count);
  need(paths.length<=MAX_FILES,'Archive read index limit reached');
  return {schema_version:1,chain_id:HISTORY_CHAIN,generation:m.generation,indexed_from:1,tip:m.tip,coverage:m.coverage,files:paths.map(path=>({path}))};
}
export function createAutomaticHistoryAdapter({store,openStore,legacy,incremental}={}){
  const old=legacy??createHistoryBlobAdapter({chainId:HISTORY_CHAIN,store});
  const next=incremental??createIncrementalHistoryStore({store,openStore});
  const kinds=new Map();
  function remember(generation,kind){if(kinds.size>=128)kinds.delete(kinds.keys().next().value);kinds.set(generation,kind);}
  async function isIncremental(generation){
    if(kinds.has(generation))return kinds.get(generation);
    try{await next.readGeneration(generation);remember(generation,true);return true;}
    catch(error){if(error.message!=='Archive generation is unavailable'&&error.message!=='Invalid incremental generation')throw error;remember(generation,false);return false;}
  }
  async function readCurrent(){
    const [first,second]=await Promise.allSettled([old.readCurrent(),next.current()]);
    const v1=first.status==='fulfilled'?first.value:null,v2=second.status==='fulfilled'?second.value:null;
    if(v2&&v2.manifest.tip.slot>=HISTORY_CHECKPOINT.slot&&v2.manifest.tip.slot>=(v1?.manifest.tip.slot??0)){remember(v2.manifest.generation,true);return {manifest:facade(v2.manifest),etag:v2.etag};}
    if(!v1&&(first.status==='rejected'||second.status==='rejected'))throw new Error('Archive data unavailable');
    if(v1)remember(v1.manifest.generation,false);return v1;
  }
  async function checkedGeneration(generation){const m=await next.readGeneration(generation);if(m.tip.slot<HISTORY_CHECKPOINT.slot)throw new Error('Archive generation is unavailable');return m;}
  async function readGeneration(generation){return await isIncremental(generation)?facade(await checkedGeneration(generation)):old.readGeneration(generation);}
  async function readJSON(path,{generation}={}){
    generation??=(await readCurrent())?.manifest.generation;
    if(!await isIncremental(generation))return old.readJSON(path,{generation});
    need(safeArchivePath(path),'Invalid archive path');const m=await checkedGeneration(generation);
    if(m.refs[path]){const value=await next.readObject(m,path);return {generation,data:path.startsWith('transactions/')?value?.record:value};}
    const match=/^(lists\/(blocks|transactions)|addresses\/([1-9A-HJ-NP-Za-km-z]{32,44}))\/([1-9][0-9]*)\.json$/.exec(path);
    need(match,'Unknown archive path');const page=Number(match[4]);need(integer(page)&&page<=MAX_FILES,'Invalid archive page');
    let data,more;
    if(match[2]==='blocks'){
      const high=m.tip.slot-(page-1)*100,low=Math.max(1,high-99);need(high>=1,'Missing archive page');
      const shards=new Map();data=[];for(let slot=high;slot>=low;slot--){const key=Math.floor(slot/1000);if(!shards.has(key))shards.set(key,await next.readObject(m,`blocks/${key}.json`));const value=shards.get(key)?.[String(slot)];need(value?.slot===slot,'Incomplete archive block index');data.push(value);}more=low>1;
    }else{
      const key=match[3]??'transactions',pages=m.lists[key];need(Array.isArray(pages),'Missing archive list');
      const count=match[3]?m.address_counts[key]:m.transaction_count,offset=(page-1)*100;need(offset<count||page===1,'Missing archive page');
      let skip=offset;const entries=[];
      for(let i=pages.length-1;i>=0&&entries.length<100;i--){const descriptor=pages[i];if(skip>=descriptor.count){skip-=descriptor.count;continue;}
        const values=await next.readObject(m,descriptor.path);need(Array.isArray(values)&&values.length===descriptor.count,'Incomplete archive index page');
        entries.push(...values.slice(Math.max(0,values.length-skip-(100-entries.length)),values.length-skip).reverse());skip=0;}
      data=await parallel(entries,async entry=>(await next.readObject(m,`transactions/${entry.signature}.json`))?.record);need(data.every(object),'Incomplete archive transaction index');more=offset+data.length<count;
    }
    return {generation,data:{data,cursor:more?'next':null,snapshot_tip:m.tip}};
  }
  return {readCurrent,readGeneration,readJSON};
}

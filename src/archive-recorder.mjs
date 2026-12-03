import {createIncrementalHistoryStore} from '../services/history-index/incremental-blobs.mjs';

const SOURCE='https://explorer-api.xerisweb.com/history/backup';
const MAX_BYTES=4*1024*1024,RUN_MS=25_000,READ_MS=8_000;
async function sourceBatch(after,fetchImpl,remaining,limit=10000){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),Math.min(READ_MS,remaining));
  try{
    const response=await fetchImpl(`${SOURCE}?after_slot=${after}&limit=${limit}`,{method:'GET',headers:{accept:'application/json'},redirect:'error',credentials:'omit',cache:'no-store',signal:controller.signal});
    if(response.status!==200||response.headers.get('x-xeris-chain-id')!=='xeris-mainnet-v4'||response.headers.get('x-xeris-network')!=='mainnet'
      ||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')||Number(response.headers.get('content-length')??0)>MAX_BYTES||!response.body){
      void response.body?.cancel().catch(()=>{});const error=new Error('Archive source unavailable');
      error.busy=[429,503].includes(response.status)&&(!response.headers.has('x-xeris-chain-id')||response.headers.get('x-xeris-chain-id')==='xeris-mainnet-v4')
        &&(!response.headers.has('x-xeris-network')||response.headers.get('x-xeris-network')==='mainnet');throw error;}
    const reader=response.body.getReader(),chunks=[];let total=0;
    const cancel=()=>{void reader.cancel().catch(()=>{});};controller.signal.addEventListener('abort',cancel,{once:true});
    try{while(true){const {value,done}=await reader.read();if(done)break;total+=value.byteLength;if(total>MAX_BYTES)throw new Error('Archive batch too large');chunks.push(value);}if(controller.signal.aborted)throw new Error('Archive read timed out');return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,total)));}
    catch(error){cancel();throw error;}finally{controller.signal.removeEventListener('abort',cancel);reader.releaseLock();}
  }finally{clearTimeout(timer);}
}

/** Invoked only by Netlify's scheduled-function dispatcher, never a public write route.
 * No caller-supplied URL, network, credentials or payload enters the collector.
 * A bounded run resumes its next batch from the immutable manifest's CAS checkpoint.
 */
export function createArchiveRecorder({archive=createIncrementalHistoryStore(),fetchImpl=fetch,clock=Date.now,runMs=RUN_MS,ioTimeoutMs=READ_MS,log=console.info}={}){
  return async()=>{
    const end=clock()+runMs;let batches=0,last=null,status='unchanged',stopped=false,limit=10000;
    const deadline=()=>{if(stopped||clock()>=end)throw new Error('Archive run deadline');};
    async function step(operation,maximum=end-clock()){
      deadline();let timer;
      try{return await Promise.race([operation(),new Promise((_,reject)=>{timer=setTimeout(()=>{stopped=true;reject(new Error('Archive operation deadline'));},Math.max(1,Math.min(maximum,end-clock())));})]);}
      finally{clearTimeout(timer);}
    }
    async function take(after){
      try{return await step(()=>sourceBatch(after,fetchImpl,end-clock(),limit),ioTimeoutMs);}
      catch(error){if(!error.busy||limit===1000||end-clock()<=10_000)throw error;limit=1000;return step(()=>sourceBatch(after,fetchImpl,end-clock(),limit),ioTimeoutMs);}
    }
    try{
      // Maximum four bounded batches also limits invocation work when a test clock
      // stands still. The next scheduled invocation continues any unfinished catch-up.
      for(let iteration=0;iteration<4&&end-clock()>10_000;iteration++){
        deadline();const before=await step(()=>archive.current(),ioTimeoutMs),tip=before?.manifest.tip.slot??0;
        const batch=await take(tip);deadline();
        last=await step(()=>archive.append(batch,{before,deadline}));batches++;status=last.status;
        if(last.slot===last.source_slot){
          // Sweep older receipts too: outcomes can arrive long after their block.
          // This never rewinds the published tip or silently accepts changed blocks.
          if(end-clock()>10_000){const current=await step(()=>archive.current(),ioTimeoutMs);const repair=await take(current.manifest.repair_after??0);deadline();await step(()=>archive.append(repair,{before:current,deadline,repair:true}));batches++;}
          break;
        }
      }
    }catch{stopped=true;status=batches?'partial':'retry';}
    const result={status,batches,...(last?{slot:last.slot,source_slot:last.source_slot}: {})};
    try{log(JSON.stringify({archive_record:result}));}catch{/* Logging must not change checkpoint behavior. */}
    return new Response(JSON.stringify(result),{headers:{'content-type':'application/json','cache-control':'no-store'}});
  };
}

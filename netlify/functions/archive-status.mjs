import {createIncrementalHistoryStore,HISTORY_CHAIN,HISTORY_CHECKPOINT} from '../../services/history-index/incremental-blobs.mjs';

// Public progress only. This endpoint cannot start a collector or change storage.
export function createArchiveStatus({archive=createIncrementalHistoryStore(),clock=Date.now}={}){
  return async request=>{
    const headers={'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff','x-xeris-network':'mainnet','x-xeris-chain-id':HISTORY_CHAIN};
    const respond=(status,body)=>new Response(JSON.stringify(body),{status,headers});
    if(request.method!=='GET')return respond(405,{error:'Only GET is supported.'});
    if(new URL(request.url).search)return respond(400,{error:'No query parameters are supported.'});
    try{
      const current=await archive.current(),m=current?.manifest;
      if(!m)return respond(200,{chain_id:HISTORY_CHAIN,status:'not_started',stored_tip:null,source_tip:null});
      const age=Math.max(0,clock()-m.updated_at_ms);
      return respond(200,{chain_id:HISTORY_CHAIN,status:age>180000?'delayed':m.tip.slot<m.source_tip.slot?'catching_up':'current',
        generation:m.generation,stored_tip:m.tip,source_tip:m.source_tip,blocks:m.tip.slot,transactions:m.transaction_count,
        checkpoint_recorded:m.tip.slot>=HISTORY_CHECKPOINT.slot,last_success_ms:m.updated_at_ms,age_ms:age,receipt_recheck_after:m.repair_after??0});
    }catch{return respond(503,{chain_id:HISTORY_CHAIN,status:'unavailable'});}
  };
}
export default createArchiveStatus();

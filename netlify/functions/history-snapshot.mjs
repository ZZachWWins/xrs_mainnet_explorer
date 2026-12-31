import {createAutomaticHistoryAdapter} from '../../services/history-index/incremental-blobs.mjs';
import {createHistoryApiHandler} from '../../services/history-index/read-api.mjs';
import {storedTipTime} from '../../services/history-index/stored-age.mjs';

// Direct read-only access to the activated immutable Mainnet snapshot.
// Requests cannot choose a network, store, token, source URL or write operation.
export function createHistorySnapshotFunction({adapter=createAutomaticHistoryAdapter(),clock=Date.now}={}) {
  // The shared API accepts dot-free base paths; only this fixed public prefix maps.
  const publicPath='/.netlify/functions/history-snapshot',internalPath='/api/history-snapshot';
  const handle=createHistoryApiHandler({adapter,basePath:internalPath});
  return async request=>{
    const url=new URL(request.url);
    url.pathname=url.pathname.startsWith(publicPath+'/')?internalPath+url.pathname.slice(publicPath.length):'/unknown-snapshot-route';
    const result=await handle(new Request(url,request));
    const headers=new Headers(result.headers);
    headers.set('x-xeris-network','mainnet');
    headers.set('x-xeris-chain-id','xeris-mainnet-v4');
    const text=await result.text(),body=JSON.parse(text);
    // The same rule as for the copy behind /history: older than a day, or of unknown age, is no answer.
    if(body.coverage&&await storedTipTime(adapter,body,clock()).catch(()=>null)===null)
      return new Response(JSON.stringify({generation:null,coverage:null,error:{code:'archive_unavailable',message:'Historical archive is temporarily unavailable.'}}),{status:503,headers});
    return new Response(text,{status:result.status,headers});
  };
}
export default createHistorySnapshotFunction();

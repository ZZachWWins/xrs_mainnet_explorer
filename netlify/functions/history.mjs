import {createAutomaticHistoryAdapter} from '../../services/history-index/incremental-blobs.mjs';
import {createHistoryApiHandler} from '../../services/history-index/read-api.mjs';
import {parseArchiveJSON, validateCoverage, validateDaily, validateTokenAnswer, validTokenCoverage, validTokenAnchors, validTokenProgress,
  tokenSearchText, tokenMetaIds, TOKEN_KINDS} from '../../src/history-client.mjs';
import {edgeCacheOn} from '../../src/proxy.mjs';

const CHAIN='xeris-mainnet-v4', CLOUD='https://explorer-api.xerisweb.com/history';
const MAX_BYTES=4_194_304, ID=/^[A-Za-z0-9_-]{1,128}$/, BASE58=/^[1-9A-HJ-NP-Za-km-z]+$/;
const HASH=/^[a-f0-9]{64}$/, CURSOR=/^[A-Za-z0-9_-]{1,1024}$/;
// The archive's own cursor, inside the one this Function writes. A list order's cursor can end on
// a listed ID of 128 characters, each '"' or '\\' written as two in its JSON: up to 668 characters
// with every number at its largest, so token routes take up to 680. Every other route's, 640.
const CLOUD_CURSOR_MAX=640, TOKEN_CURSOR_MAX=680;
// An ID the archive lists (printable ASCII); only a list order's cursor may end on one.
const LISTED_ID=/^[\x20-\x7e]{1,128}$/;
// How long Netlify's CDN may share the first page of a busy token read.
const SHARED_SECONDS=15;
// The stored copy stands in while the archive is away. Older than this it is no answer: lists would
// end weeks ago with nothing on the page to say how long. The page then says "unavailable" and asks again.
const STORED_MAX_AGE_MS=24*60*60*1000;
class RequestError extends Error {constructor(status,message){super(message);this.status=status;}}
class BindingError extends Error {}
class StoredTooOld extends Error {}
// The archive host refused a burst. The wait it asked for is passed on, bounded.
class BusyError extends Error {constructor(seconds){super('Cloud history busy');this.retryAfter=seconds;}}
const need=(ok,message)=>{if(!ok)throw new RequestError(400,message);};
function base58Size(id,expected){
  if(!BASE58.test(id)||id.length<expected||id.length>Math.ceil(expected*1.366))return false;
  const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';let value=0n;
  for(const char of id)value=value*58n+BigInt(alphabet.indexOf(char));
  return id.match(/^1*/)[0].length+(value===0n?0:Math.ceil(value.toString(16).length/2))===expected;
}
const address=id=>base58Size(id,32),signature=id=>base58Size(id,64);
const slot=id=>/^[1-9][0-9]{0,15}$/.test(id)&&Number.isSafeInteger(Number(id));
const tokenId=id=>ID.test(id);
// Token routes: the path after /api/history/, the kind it names and which identifier it holds.
const TOKEN_ROUTES=[
  [/^tokens\/(receivers|newest|search|meta|symbol)$/,match=>({kind:'tokens/'+match[1]})],
  [/^tokens\/maker\/([^/]+)$/,match=>({kind:'tokens/maker',id:match[1],check:address})],
  [/^token\/([^/]+)$/,match=>({kind:'token',id:match[1],check:tokenId})],
  [/^token\/([^/]+)\/moves$/,match=>({kind:'token/moves',id:match[1],check:tokenId})],
  [/^pool\/([^/]+)\/prices$/,match=>({kind:'pool/prices',id:match[1],check:tokenId})],
  [/^pool\/([^/]+)\/trades$/,match=>({kind:'pool/trades',id:match[1],check:tokenId})],
  [/^address\/([^/]+)\/tokens$/,match=>({kind:'address/tokens',id:match[1],check:address})],
];
// Inside a token route's cursor: the archive's own base64 JSON, bound to one order. Its
// `before` holds the last row's order keys; anything else is refused before any read.
// The registry orders (by receiving wallets, by created slot) go on from a listed ID; a wallet's
// tokens, from a usual one.
const BEFORE={
  'number-id':value=>value.length===2&&Number.isSafeInteger(value[0])&&value[0]>=0&&typeof value[1]==='string'&&ID.test(value[1]),
  'number-listed':value=>value.length===2&&Number.isSafeInteger(value[0])&&value[0]>=0&&typeof value[1]==='string'&&LISTED_ID.test(value[1]),
  'slot-listed':value=>value.length===2&&(value[0]===null||Number.isSafeInteger(value[0])&&value[0]>=0)&&typeof value[1]==='string'&&LISTED_ID.test(value[1]),
  'position':value=>value.length===3&&value.every(item=>Number.isSafeInteger(item)&&item>=0),
};
function tokenCursor(kind,cursor){
  if(typeof cursor!=='string'||cursor.length>TOKEN_CURSOR_MAX||!CURSOR.test(cursor))return false;
  try{
    const bytes=Buffer.from(cursor,'base64url');if(bytes.toString('base64url')!==cursor)return false;
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    return value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')==='address,before,kind,revision,tip_hash,tip_slot'
      &&Array.isArray(value.before)&&BEFORE[TOKEN_KINDS[kind].before](value.before)&&Number.isSafeInteger(value.tip_slot)&&value.tip_slot>=0
      &&typeof value.tip_hash==='string'&&HASH.test(value.tip_hash)&&Number.isSafeInteger(value.revision)&&value.revision>=0;
  }catch{return false;}
}
function tokenRoute(url,rest){
  let selected=null;
  for(const [pattern,make] of TOKEN_ROUTES){const match=pattern.exec(rest);if(match){selected=make(match);break;}}
  if(!selected)return null;
  const {kind,check}=selected,rule=TOKEN_KINDS[kind];let {id}=selected;
  if(id!==undefined)need(ID.test(id)&&check(id),'Invalid identifier.');
  const allowed=kind==='tokens/symbol'?['q','cursor']:rule.paged?['cursor']:kind==='tokens/search'?['q']:kind==='tokens/meta'?['ids']:[];
  for(const key of url.searchParams.keys())need(allowed.includes(key)&&url.searchParams.getAll(key).length===1,'Unknown or repeated query parameter.');
  // Every token with one symbol: the text as a search takes it, strictly; its pages' cursors are bound to that text.
  let symbolText=null;
  if(kind==='tokens/symbol'){
    symbolText=tokenSearchText(url.searchParams.get('q'));need(symbolText!==null,'Unsupported search text.');
    id=symbolText;
  }
  const result={url,kind,id,token:true,continuation:null,shared:false};
  if(kind==='tokens/search'){
    // Only text already in its searched form is taken (the site's one rule, searchText in
    // src/token-ids.mjs, the form the browser client sends), and only the one spelling the
    // browser client writes is shared: one shared copy per search.
    const q=tokenSearchText(url.searchParams.get('q'));need(q!==null,'Unsupported search text.');
    result.shared=url.search==='?'+new URLSearchParams({q});
    url.search='?'+new URLSearchParams({q});
  }
  if(kind==='tokens/meta'){
    const ids=tokenMetaIds(url.searchParams.get('ids'));need(ids!==null,'Invalid token list.');
    result.ids=ids;url.search='?ids='+ids.join(',');
  }
  if(url.searchParams.has('cursor')){
    const encoded=url.searchParams.get('cursor');need(CURSOR.test(encoded),'Invalid cursor.');
    try{
      const bytes=Buffer.from(encoded,'base64url');need(bytes.toString('base64url')===encoded,'Noncanonical cursor.');
      result.continuation=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    }catch(error){if(error instanceof RequestError)throw error;throw new RequestError(400,'Invalid cursor.');}
    const value=result.continuation;
    // Token routes are answered by the cloud archive only, so a continuation names it.
    need(value&&typeof value==='object'&&Object.keys(value).sort().join(',')==='cursor,key,source,v'&&value.v===1&&value.source==='cloud'
      &&value.key===kind+':'+(id||'')&&tokenCursor(kind,value.cursor),'Mismatched cursor.');
    url.search='?cursor='+value.cursor;
  }
  if(symbolText!==null){
    const spelled='?'+new URLSearchParams({q:symbolText});
    // Only the one spelling the browser client writes is shared, as for a search.
    result.shared=!result.continuation&&url.search===spelled;
    url.search=spelled+(result.continuation?'&cursor='+result.continuation.cursor:'');
  }
  // Shared by the CDN: first pages of the busiest token reads only (and searches, above). A pool's first prices
  // page is the same for every visitor of a traded token's page, and the largest answer the page reads; its first
  // trades page, a maker's first page of tokens and the first page of a symbol's tokens are read by every visitor
  // of those pages alike.
  if(['tokens/receivers','tokens/newest','tokens/maker','token','token/moves','pool/prices','pool/trades'].includes(kind))result.shared=!result.continuation;
  return result;
}
function route(request){
  if(request.method!=='GET')throw new RequestError(405,'Only GET is supported.');
  need(typeof request.url==='string'&&request.url.length<=4096&&!request.url.includes('\\'),'Invalid URL.');
  const url=new URL(request.url);
  if(url.pathname.startsWith('/.netlify/functions/history/'))url.pathname='/api/history/'+url.pathname.slice('/.netlify/functions/history/'.length);
  if(url.pathname.startsWith('/api/history/')){const token=tokenRoute(url,url.pathname.slice('/api/history/'.length));if(token)return token;}
  const match=/^\/api\/history\/(coverage|daily|blocks|transactions|search|block|transaction|address)(?:\/([^/]+))?$/.exec(url.pathname);
  if(!match)throw new RequestError(404,'Unknown history endpoint.');
  const [,kind,id]=match;
  need((id!==undefined)===['block','transaction','address'].includes(kind),'Invalid identifier.');
  if(id){need(ID.test(id),'Invalid identifier.');need(kind==='block'?(slot(id)||HASH.test(id)):kind==='transaction'?signature(id):address(id),'Invalid identifier.');}
  const allowed=kind==='search'?['q']:['blocks','transactions','address'].includes(kind)?['cursor']:[];
  for(const key of url.searchParams.keys())need(allowed.includes(key)&&url.searchParams.getAll(key).length===1,'Unknown or repeated query parameter.');
  if(kind==='search'){
    const q=url.searchParams.get('q');need(typeof q==='string'&&ID.test(q)&&(HASH.test(q)||slot(q)||signature(q)||address(q)),'Unsupported search identifier.');
  }
  let continuation=null;
  if(url.searchParams.has('cursor')){
    const encoded=url.searchParams.get('cursor');need(CURSOR.test(encoded),'Invalid cursor.');
    try{
      const bytes=Buffer.from(encoded,'base64url');need(bytes.toString('base64url')===encoded,'Noncanonical cursor.');
      continuation=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      need(continuation&&Object.keys(continuation).sort().join(',')==='cursor,key,source,v'&&continuation.v===1&&['cloud','blobs'].includes(continuation.source)&&continuation.key===kind+':'+(id||'')&&typeof continuation.cursor==='string'&&continuation.cursor.length<=CLOUD_CURSOR_MAX&&CURSOR.test(continuation.cursor),'Mismatched cursor.');
    }catch(error){if(error instanceof RequestError)throw error;throw new RequestError(400,'Invalid cursor.');}
    url.searchParams.set('cursor',continuation.cursor);
  }
  return {url,kind,id,continuation};
}
function wrappedCursor(cursor,source,key,limit=CLOUD_CURSOR_MAX){
  if(cursor===null||cursor===undefined)return cursor;
  if(typeof cursor!=='string'||cursor.length>limit||!CURSOR.test(cursor))throw new Error('Invalid upstream cursor');
  const encoded=Buffer.from(JSON.stringify({v:1,source,key,cursor})).toString('base64url');
  if(encoded.length>1024)throw new Error('Oversized wrapped cursor');return encoded;
}
function stamp(body,source,selected,now,tipTimestamp=null){
  if(body?.coverage?.chain_id&&body.coverage.chain_id!==CHAIN)throw new BindingError('History body network mismatch');
  if(!Number.isSafeInteger(now)||now<0)throw new Error('Invalid clock');
  validateCoverage(body);
  // A `tokens` part the browser could not trust is dropped: it then asks no token route.
  // Anchor counts of the wrong shape are dropped on their own: the token routes do not depend on them.
  const tokens=body.coverage.tokens;
  if(tokens!==null&&typeof tokens==='object'&&!Array.isArray(tokens)&&tokens.anchors!==undefined&&!validTokenAnchors(tokens.anchors)){
    const {anchors,...rest}=tokens;body.coverage={...body.coverage,tokens:rest};}
  if(body.coverage.tokens!==undefined&&!validTokenCoverage(body.coverage.tokens)){body.coverage={...body.coverage};delete body.coverage.tokens;}
  // The summary is checked whole here too: a wrong shape is unavailable, never passed on.
  if(selected.kind==='daily'&&body.data!==null)validateDaily(body);
  if(selected.token)body=tokenBody(body,selected);
  body.coverage={...body.coverage,source,
    snapshot_tip_timestamp_ms:tipTimestamp,
    snapshot_age_ms:tipTimestamp===null?null:Math.max(0,now-tipTimestamp)};
  if(source==='blobs')body.coverage.stale=true;
  if(selected.kind==='coverage')body.data=body.coverage;
  if(Object.hasOwn(body,'cursor'))body.cursor=wrappedCursor(body.cursor,source,selected.kind+':'+(selected.id||''),selected.token?TOKEN_CURSOR_MAX:CLOUD_CURSOR_MAX);
  if(selected.kind==='search'&&body.type==='address'){
    if(!body.data||body.data.address!==selected.url.searchParams.get('q'))throw new Error('Address result mismatch');
    body.data.cursor=wrappedCursor(body.data.cursor,source,'address:'+body.data.address);
  }
  return body;
}
// A token answer is rebuilt from its checked fields only; its cursor is checked inside too.
function tokenBody(body,selected){
  if(selected.status===404&&body.data===null)
    return {generation:body.generation,coverage:body.coverage,data:null,error:{code:'not_found',message:'Not in the archive\'s token tables.'}};
  if(selected.status!==200)throw new Error('Unexpected token answer');
  const clean=validateTokenAnswer(selected.kind,body,{id:selected.id,ids:selected.ids,cursor:Boolean(selected.continuation)});
  if(clean.cursor!==undefined&&clean.cursor!==null&&!tokenCursor(selected.kind,clean.cursor))throw new Error('Invalid upstream token cursor');
  return clean;
}
function response(status,body,extra={}){
  return new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','x-xeris-network':'mainnet','x-xeris-chain-id':CHAIN,...extra}});
}
async function readBody(result,signal=null){
  if(!result.body||Number(result.headers.get('content-length')||0)>MAX_BYTES)throw new Error('Invalid response size');
  const reader=result.body.getReader(),chunks=[];let size=0;
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal?.addEventListener('abort',cancel,{once:true});
  try{
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_BYTES)throw new Error('Response too large');chunks.push(value);}
    const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length;}
    return parseArchiveJSON(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  }catch(error){cancel();throw error;}
  finally{signal?.removeEventListener('abort',cancel);}
}
async function deadline(operation,ms,abort=()=>{}){
  let timer;
  try{return await Promise.race([operation(),new Promise((_,reject)=>{timer=setTimeout(()=>{abort();reject(new Error('History request timed out'));},ms);})]);}
  finally{clearTimeout(timer);}
}

// Fixed public sources only. Requests cannot select an upstream, network, token or store.
// Setting XERIS_EDGE_CACHE=off in the site's environment stops the CDN from sharing any answer.
export function createHistoryFunction({adapter=createAutomaticHistoryAdapter(),fetchImpl=fetch,clock=Date.now,cloudTimeoutMs=3500,fallbackTimeoutMs=4500,
  edgeCache=edgeCacheOn(globalThis.process?.env?.XERIS_EDGE_CACHE),snapshot=createHistoryApiHandler({adapter,basePath:'/api/history'})}={}){
  async function cloud(selected){
    const controller=new AbortController();
    return deadline(async()=>{
      const path=selected.url.pathname.slice('/api/history'.length)+selected.url.search;
      const result=await fetchImpl(CLOUD+path,{method:'GET',headers:{accept:'application/json','cache-control':'no-cache'},credentials:'omit',redirect:'error',cache:'no-store',signal:controller.signal});
      const network=result.headers.get('x-xeris-network'),chain=result.headers.get('x-xeris-chain-id');
      if(network&&network!=='mainnet'||chain&&chain!==CHAIN){if(result.body)void result.body.cancel().catch(()=>{});throw new BindingError('Cloud history network mismatch');}
      const json=['application/json','application/json; charset=utf-8'].includes((result.headers.get('content-type')||'').toLowerCase());
      if(result.status===429||result.status===503){
        const asked=result.headers.get('retry-after')||'',wait=/^\d{1,3}$/.test(asked)?Math.min(30,Math.max(1,Number(asked))):2;
        // A token table still being counted says how far it has come; that is passed on.
        if(selected.token&&result.status===503&&json&&network==='mainnet'&&chain===CHAIN){
          const body=await readBody(result,controller.signal).catch(()=>null);
          if(body?.error?.code==='not_ready'&&validTokenProgress(body.progress))
            return response(503,{generation:null,coverage:null,error:{code:'not_ready',message:'This part of the archive is still being counted.'},progress:body.progress},{'retry-after':String(wait)});
        }else if(result.body)void result.body.cancel().catch(()=>{});
        throw new BusyError(wait);
      }
      if(!json||network!=='mainnet'||chain!==CHAIN||![200,404,410].includes(result.status)){
        if(result.body)void result.body.cancel().catch(()=>{});throw new Error('Cloud history unavailable');
      }
      const body=await readBody(result,controller.signal);
      if(result.status===410)return response(410,{generation:null,coverage:null,error:{code:'expired',message:'Restart history pagination.'}});
      // An archive older than its token routes: said plainly, so the browser stops asking.
      if(selected.token&&result.status===404&&body?.error==='Unknown history endpoint')
        return response(404,{generation:null,coverage:null,error:{code:'not_deployed',message:'The archive does not serve this route yet.'}});
      const stamped=stamp(body,'cloud',{...selected,status:result.status},clock());
      return response(result.status,stamped,result.status===200&&selected.shared&&edgeCache?{'netlify-cdn-cache-control':`public, s-maxage=${SHARED_SECONDS}`,'netlify-vary':'query'}:{});
    },cloudTimeoutMs,()=>controller.abort());
  }
  async function blobs(selected){
    return deadline(async()=>{
      const result=await snapshot(new Request(selected.url));const body=await readBody(result);
      if(body.coverage){
        let timestamp=null;
        // Tip time is read from the same integrity-checked immutable generation.
        const slot=body.coverage.tip.slot;
        const shard=await adapter.readJSON(`blocks/${Math.floor(slot/1000)}.json`,{generation:body.generation});
        const value=shard?.data?.[String(slot)]?.poh_timestamp;
        if(Number.isSafeInteger(value)&&value>0&&value<=clock())timestamp=value;
        if(timestamp===null||clock()-timestamp>STORED_MAX_AGE_MS)throw new StoredTooOld();
        stamp(body,'blobs',selected,clock(),timestamp);
      }
      return response(result.status,body);
    },fallbackTimeoutMs);
  }
  return async request=>{
    try{
      const selected=route(request);
      if(selected.continuation?.source==='blobs')return await blobs(selected).catch(error=>{
        // A list begun in a copy that is now too old starts again, from the archive.
        if(error instanceof StoredTooOld)return response(410,{generation:null,coverage:null,error:{code:'expired',message:'Restart history pagination.'}});
        throw error;
      });
      // The stored snapshot holds no token tables, so a token route never reads it.
      if(selected.token)return await cloud(selected);
      try{return await cloud(selected);}
      catch(error){
        // A continuation never changes data source. Explicit wrong-chain evidence
        // also fails closed, rather than being hidden behind a snapshot.
        if(error instanceof BindingError||selected.continuation)throw error;
        // The stored snapshot is older than the cloud archive, so it can confirm that a
        // record exists but never that it is missing. Anything but a 200 is reported as
        // unavailable, with the wait the archive host asked for when it was busy.
        const stored=await blobs(selected).catch(()=>null);
        if(stored?.status===200)return stored;
        throw error instanceof BusyError?error:new Error('Historical archive unavailable');
      }
    }catch(error){
      const status=error instanceof RequestError?error.status:503;
      return response(status,{generation:null,coverage:null,error:{code:status===503?'archive_unavailable':'invalid_request',message:status===503?'Historical archive is temporarily unavailable.':error.message}},
        status===405?{allow:'GET'}:error instanceof BusyError?{'retry-after':String(error.retryAfter)}:{});
    }
  };
}
export default createHistoryFunction();

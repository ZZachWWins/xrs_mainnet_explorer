const CHAIN = 'xeris-mainnet-v4', HASH = /^[a-f0-9]{64}$/, MAX_TEXT = 4_194_304;
// Kept small: every store on this origin shares one storage quota.
const CACHE_PREFIX = 'xeris:explorer:history:v1:', CACHE_INDEX = 'xeris:explorer:history-index:v1', CACHE_CHARS = 1_000_000, CACHE_ENTRIES = 40;
const TOKEN = /"(?:\\[\s\S]|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
/**
 * JSON.parse that keeps integers beyond 2^53 as their exact digits (same result as
 * parsePublicJSON) in linear time. The text is parsed once first, which validates it
 * and guarantees every string is closed, so the token scan below never backtracks.
 * Most answers hold no 16-digit run and no 3-digit exponent, so no number can be
 * unsafe or nonfinite and the first parse is the answer.
 */
export function parseArchiveJSON(text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) throw new Error('Invalid public response size');
  const value = JSON.parse(text);
  if (!/\d{16}|[eE][+-]?\d{3}/.test(text)) return value;
  return JSON.parse(text.replace(TOKEN, token => {
    if (token[0] === '"') return token;
    if (!Number.isFinite(Number(token))) throw new Error('Nonfinite public number');
    return /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token)) ? JSON.stringify(token) : token;
  }));
}
// The direct Function route remains usable when a site's SPA rewrite shadows /api.
const HISTORY_BASE='/.netlify/functions/history';
const integer = value => Number.isSafeInteger(value) && value >= 0;
// The archive refuses an identifier it could never hold (block 0, a block number with leading
// zeros, an address or signature of the wrong length) as an invalid request. Those are "not
// found" for a reader, so they are told apart here with the archive's own rules, before any
// request, instead of reading as an outage.
const BASE58=/^[1-9A-HJ-NP-Za-km-z]+$/,BASE58_ALPHABET='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Size(id,expected){
  if(!BASE58.test(id)||id.length<expected||id.length>Math.ceil(expected*1.366))return false;
  let value=0n;for(const char of id)value=value*58n+BigInt(BASE58_ALPHABET.indexOf(char));
  return id.match(/^1*/)[0].length+(value===0n?0:Math.ceil(value.toString(16).length/2))===expected;
}
const holdable={block:id=>/^[1-9][0-9]{0,15}$/.test(id)&&Number.isSafeInteger(Number(id))||HASH.test(id),
  transaction:id=>base58Size(id,64),address:id=>base58Size(id,32)};
const RECORD_PATH=/^\/(block|transaction|address)\/([^/?]+)/;
const retryAfterMilliseconds=(value,clock)=>{if(typeof value!=='string'||value.length>128)return 0;
  const delay=/^\d+$/.test(value)?Number(value)*1000:Date.parse(value)-clock;
  // A reader would not wait longer than a minute; a larger value from upstream is not obeyed.
  return Number.isFinite(delay)?Math.min(60_000,Math.max(0,Math.ceil(delay))):0};
export class HistoryError extends Error {
  constructor(code, message, {coverage = null, generation = null, retryAfterMs = 0, status = null} = {}) {
    super(message);this.code=code;this.coverage=coverage;this.generation=generation;this.retryAfterMs=retryAfterMs;this.status=status;
  }
}
export function validateCoverage(body) {
  const c=body?.coverage;
  if (!body || typeof body.generation!=='string' || !HASH.test(body.generation) || !c || c.chain_id!==CHAIN
    || !integer(c.indexed_from) || c.indexed_from<1 || !integer(c.tip?.slot) || c.tip.slot<c.indexed_from || !HASH.test(c.tip?.hash)
    || !integer(c.counts?.blocks) || c.counts.blocks<1 || !integer(c.counts?.transactions)
    || c.list_page_size!==100 || c.block_shard_size!==1000 || !Array.isArray(c.gaps)) throw new HistoryError('INVALID_ARCHIVE','Historical archive identity or coverage is invalid.');
  if (c.block_shard_size!==1000 || c.gaps.some(g=>!integer(g.from)||!integer(g.to)||g.from<1||g.to<g.from||g.to>c.tip.slot)) throw new HistoryError('INVALID_ARCHIVE','Historical archive coverage is invalid.');
  if(c.source!==undefined&&(!['cloud','blobs'].includes(c.source)||c.source==='blobs'&&c.stale!==true)
    ||c.stale!==undefined&&typeof c.stale!=='boolean'
    ||c.snapshot_age_ms!=null&&!integer(c.snapshot_age_ms)
    ||c.snapshot_tip_timestamp_ms!=null&&!integer(c.snapshot_tip_timestamp_ms))throw new HistoryError('INVALID_ARCHIVE','Historical archive provenance is invalid.');
  return c;
}
// Daily summary bounds: about 27 years of days, and far more producers, kinds and
// tokens per day than the chain has; anything larger is refused, not trimmed.
const DAILY_DAYS=10_000,DAILY_KEYS=1000,DAILY_KINDS=64,DAY_MS=86_400_000;
const DAILY_OUTCOMES=['confirmed','partial','failed','unknown'];
const DAILY_DAY_KEYS=['day','first_slot','last_slot','blocks','proposers','transactions','kinds','xrs_moved_raw','xrs_unknown_raw','token_transfers','active','new','finished'];
const plainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const exactKeys=(value,keys)=>plainObject(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
const counts=(value,limit,keyTest,valueTest)=>{if(!plainObject(value))return false;const entries=Object.entries(value);
  return entries.length<=limit&&entries.every(([key,count])=>keyTest(key)&&valueTest(count));};
/**
 * Checks a /daily answer field by field. Days are consecutive UTC dates, every block
 * and transaction of the archive is counted once (in a day or as undated), and only
 * the last day is still going. Throws INVALID_ARCHIVE on anything else.
 */
export function validateDaily(body) {
  const c=validateCoverage(body),d=body.data,bad=()=>{throw new HistoryError('INVALID_ARCHIVE','Historical daily summary is invalid.');};
  if(!exactKeys(d,['complete_through_slot','days','undated'])||d.complete_through_slot!==c.tip.slot||!Array.isArray(d.days)||d.days.length>DAILY_DAYS
    ||!exactKeys(d.undated,['blocks','transactions'])||!integer(d.undated.blocks)||!integer(d.undated.transactions))bad();
  let blocks=d.undated.blocks,transactions=d.undated.transactions,previous=null;
  d.days.forEach((day,position)=>{
    if(!exactKeys(day,DAILY_DAY_KEYS)||typeof day.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day.day))bad();
    const time=Date.parse(day.day+'T00:00:00Z');
    if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==day.day||previous!==null&&time!==previous+DAY_MS)bad();
    previous=time;
    const t=day.transactions;
    if(!integer(day.blocks)||!exactKeys(t,['total',...DAILY_OUTCOMES])||!integer(t.total)||DAILY_OUTCOMES.some(k=>!integer(t[k]))
      ||DAILY_OUTCOMES.reduce((sum,k)=>sum+t[k],0)!==t.total||day.finished!==(position<d.days.length-1))bad();
    if(day.blocks===0){
      // A calendar day with no block: only the edges of the list must hold blocks.
      if(day.first_slot!==null||day.last_slot!==null||t.total!==0||position===0||position===d.days.length-1)bad();
    }else if(!integer(day.first_slot)||!integer(day.last_slot)||day.first_slot<c.indexed_from||day.first_slot>day.last_slot
      ||day.last_slot>d.complete_through_slot||day.blocks>day.last_slot-day.first_slot+1)bad();
    let produced=0;
    if(!counts(day.proposers,DAILY_KEYS,key=>/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key),value=>integer(value)&&value>0&&(produced+=value)<=day.blocks))bad();
    if(!counts(day.kinds,DAILY_KINDS,key=>/^[a-z][a-z0-9_]{0,63}$/.test(key),value=>integer(value)&&value<=t.total))bad();
    if(!counts(day.token_transfers,DAILY_KEYS,key=>/^[\x21-\x7e]{1,128}$/.test(key),value=>exactKeys(value,['total','confirmed'])
      &&integer(value.total)&&value.total>0&&integer(value.confirmed)&&value.confirmed<=value.total))bad();
    if([day.xrs_moved_raw,day.xrs_unknown_raw].some(v=>typeof v!=='string'||!/^(?:0|[1-9][0-9]{0,39})$/.test(v))
      ||!integer(day.active)||!integer(day.new)||day.active>t.total||day.new>day.active
      ||t.total===0&&(day.xrs_moved_raw!=='0'||day.xrs_unknown_raw!=='0'||Object.keys(day.token_transfers).length>0))bad();
    blocks+=day.blocks;transactions+=t.total;
  });
  if(blocks!==c.counts.blocks||transactions!==c.counts.transactions)bad();
  return body;
}
function validateRecord(kind,row,coverage) {
  if(!row||typeof row!=='object'||!integer(row.slot)||row.slot<coverage.indexed_from||row.slot>coverage.tip.slot)throw new HistoryError('INVALID_ARCHIVE','Historical record is outside its declared coverage.');
  if(kind==='block'){
    if(typeof row.hash!=='string'||!HASH.test(row.hash)||!integer(row.transaction_count)||!Array.isArray(row.transactions)||row.transactions.length!==row.transaction_count||row.transactions.some(v=>typeof v!=='string')||typeof row.proposer!=='string')throw new HistoryError('INVALID_ARCHIVE','Historical block is malformed.');
  }else if(typeof row.signature!=='string'||typeof row.signer!=='string'||!Array.isArray(row.instructions)||row.instructions.some(v=>!v||typeof v!=='object'||!integer(v.index))||typeof row.wire_base64!=='string')throw new HistoryError('INVALID_ARCHIVE','Historical transaction is malformed.');
  return row;
}
export function createHistoryClient(network,{fetchImpl=fetch,timeoutMs=10_000,cacheStorage,now=Date.now}={}) {
  if (!['mainnet','testnet'].includes(network)) throw new Error('Unknown network');
  if(cacheStorage===undefined){try{cacheStorage=globalThis.localStorage}catch{cacheStorage=null}}
  const retryNotBefore=new Map(),retryFailures=new Map();
  const cacheKey=path=>CACHE_PREFIX+encodeURIComponent(path);
  const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
  const cached=path=>{try{
    if(!cacheStorage?.getItem)return null;const raw=cacheStorage.getItem(cacheKey(path));if(raw===null)return null;
    if(typeof raw!=='string'||raw.length>1_048_576)throw Error('invalid cache');const envelope=parseArchiveJSON(raw);
    if(!exact(envelope,['version','path','observedAtMs','value'])||envelope.version!==1||envelope.path!==path||!integer(envelope.observedAtMs)||
      envelope.observedAtMs<1||envelope.observedAtMs>now()+2000||!envelope.value||typeof envelope.value!=='object'||Array.isArray(envelope.value))throw Error('invalid cache');
    validateCoverage(envelope.value);return envelope;
  }catch{try{cacheStorage?.removeItem?.(cacheKey(path))}catch{}return null}};
  // Index of cached keys, oldest first, with their sizes. Without one (first run, or
  // an unreadable index) every earlier history entry is removed: none can be evicted later.
  const readIndex=()=>{
    try{const raw=cacheStorage.getItem(CACHE_INDEX);const list=typeof raw==='string'&&raw.length<=65_536?JSON.parse(raw):null;
      if(Array.isArray(list)&&list.length<=CACHE_ENTRIES&&list.every(e=>Array.isArray(e)&&e.length===2&&typeof e[0]==='string'&&e[0].startsWith(CACHE_PREFIX)&&integer(e[1])))return list;}catch{}
    try{const keys=[];for(let i=0;i<cacheStorage.length;i++){const key=cacheStorage.key(i);if(typeof key==='string'&&key.startsWith(CACHE_PREFIX))keys.push(key);}
      keys.forEach(key=>cacheStorage.removeItem(key));}catch{}
    return[];
  };
  const remember=(path,value)=>{try{
    if(!cacheStorage?.setItem)return;const key=cacheKey(path),encoded=JSON.stringify({version:1,path,observedAtMs:now(),value});
    if(encoded.length>1_048_576)return;
    const index=readIndex().filter(([k])=>k!==key);index.push([key,encoded.length]);
    let total=index.reduce((sum,[,size])=>sum+size,0);
    const evict=()=>{const [old,size]=index.shift();total-=size;try{cacheStorage.removeItem(old)}catch{}};
    while(index.length>1&&(index.length>CACHE_ENTRIES||total>CACHE_CHARS))evict();
    // When the origin quota is full, give up older cached answers rather than starve other stores.
    for(;;){try{cacheStorage.setItem(key,encoded);break}catch{if(index.length<=1){index.length=0;break}evict()}}
    try{cacheStorage.setItem(CACHE_INDEX,JSON.stringify(index))}catch{}
  }catch{}};
  const retained=path=>{const stored=cached(path);if(!stored)return null;const age=Math.max(0,now()-stored.observedAtMs);
    return{...stored.value,coverage:{...stored.value.coverage,stale:true,snapshot_age_ms:age}}};
  async function read(path,{persist=true,check=null}={}) {
    if(network!=='mainnet') throw new HistoryError('DISABLED','Historical archive is available on Mainnet. Testnet remains selected.');
    if(!/^\/(coverage|blocks|transactions|block\/[^/?]+|transaction\/[^/?]+|address\/[^/?]+)(\?cursor=[A-Za-z0-9_-]+)?$/.test(path)&&!/^\/search\?q=[A-Za-z0-9_-]{1,128}$/.test(path)&&path!=='/daily') throw new HistoryError('INVALID_REQUEST','Unsupported history request.');
    const target=RECORD_PATH.exec(path);
    if(target&&!holdable[target[1]](target[2]))throw new HistoryError('NOT_INDEXED','No matching record: the archive holds nothing under this identifier.');
    const notBefore=retryNotBefore.get(path)||0;
    if(notBefore>now()){
      const fallback=retained(path);if(fallback)return fallback;
      throw retryFailures.get(path)||new HistoryError('UNAVAILABLE','Historical archive is temporarily unavailable.',{retryAfterMs:notBefore-now()});
    }
    if(notBefore){retryNotBefore.delete(path);retryFailures.delete(path)}
    const controller=new AbortController();let timer,reader;
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new HistoryError('UNAVAILABLE','Historical archive request timed out.'));},timeoutMs);});
    try {
      const response=await Promise.race([fetchImpl(HISTORY_BASE+path,{method:'GET',credentials:'omit',redirect:'error',cache:'no-store',signal:controller.signal}),deadline]);
      if(response.headers.get('x-xeris-network')!=='mainnet'||response.headers.get('x-xeris-chain-id')!==CHAIN){
        // A gateway error page (the Function crashed or timed out at the edge) carries
        // neither header: that is an outage, not a wrong archive. A header that names
        // another network or chain, or an OK answer without them, still fails closed.
        if(!response.ok&&response.headers.get('x-xeris-network')===null&&response.headers.get('x-xeris-chain-id')===null)
          throw new HistoryError('UNAVAILABLE','Historical archive is not published or is temporarily unavailable.',{retryAfterMs:0,status:response.status});
        throw new HistoryError('INVALID_ARCHIVE','Historical archive network binding failed.');
      }
      if(!response.body||Number(response.headers.get('content-length')||0)>4_194_304) throw new HistoryError('INVALID_ARCHIVE','Historical archive response is invalid.');
      reader=response.body.getReader();const chunks=[];let size=0;
      while(true){const {done,value}=await Promise.race([reader.read(),deadline]);if(done)break;size+=value.byteLength;if(size>4_194_304)throw new HistoryError('INVALID_ARCHIVE','Historical archive response is too large.');chunks.push(value);}
      const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length;}
      const body=parseArchiveJSON(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      if(!response.ok){
        if(response.status===404&&body.coverage){validateCoverage(body);throw new HistoryError('NOT_INDEXED','No matching record in this archive generation.',body);}
        const retryAfterMs=response.status===429||response.status===503?retryAfterMilliseconds(response.headers.get('retry-after'),now()):0;
        // Should the archive's rules ever be stricter than the check above, a refused record or
        // address identifier is still "not found". A refused list cursor stays an error.
        if(response.status===400&&target&&!path.includes('?'))throw new HistoryError('NOT_INDEXED','No matching record: the archive holds nothing under this identifier.',{status:400});
        throw new HistoryError(response.status===410?'EXPIRED':'UNAVAILABLE',response.status===410?'This archive page expired. Start again from the latest snapshot.':'Historical archive is not published or is temporarily unavailable.',{retryAfterMs,status:response.status});
      }
      // A checked answer only is kept, so a retained copy is never a malformed one.
      validateCoverage(body);if(check)check(body);retryNotBefore.delete(path);retryFailures.delete(path);if(persist)remember(path,body);return body;
    }catch(error){if(reader)void reader.cancel().catch(()=>{});const failure=error instanceof HistoryError?error:new HistoryError('UNAVAILABLE','Historical archive is not published or is temporarily unavailable.');
      if(failure.code==='UNAVAILABLE'&&failure.retryAfterMs>0){retryNotBefore.set(path,now()+failure.retryAfterMs);retryFailures.set(path,failure)}
      const fallback=failure.code==='UNAVAILABLE'?retained(path):null;if(fallback)return fallback;throw failure;}
    finally{clearTimeout(timer);}
  }
  const id=value=>{if(typeof value!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value))throw new HistoryError('INVALID_REQUEST','Invalid history identifier.');return value;};
  return Object.freeze({network,
    readiness:async()=>{if(network!=='mainnet')return{ready:false,reason:'disabled'};try{const value=await read('/coverage');return{ready:true,...value};}catch(error){return{ready:false,reason:error.code,error};}},
    page:async(kind,cursor=null,address=null)=>{
      if(!['blocks','transactions','address'].includes(kind)||cursor!==null&&(typeof cursor!=='string'||cursor.length>1024||!/^[A-Za-z0-9_-]+$/.test(cursor)))throw new HistoryError('INVALID_REQUEST','Invalid history page.');
      // A cursor embeds the archive tip, so a page under one is never asked for again: not stored.
      const value=await read('/'+(kind==='address'?'address/'+id(address):kind)+(cursor?'?cursor='+cursor:''),{persist:!cursor});
      if(!Array.isArray(value.data)||value.data.length>100||value.cursor!==null&&(typeof value.cursor!=='string'||value.cursor.length>1024||!/^[A-Za-z0-9_-]+$/.test(value.cursor)))throw new HistoryError('INVALID_ARCHIVE','Historical archive page is invalid.');
      if(!integer(value.snapshot_tip?.slot)||value.snapshot_tip.slot<value.coverage.indexed_from||value.snapshot_tip.slot>value.coverage.tip.slot||!HASH.test(value.snapshot_tip.hash)||value.data.some(row=>row?.slot>value.snapshot_tip.slot))throw new HistoryError('INVALID_ARCHIVE','Historical page snapshot is invalid.');
      value.data.forEach(row=>validateRecord(kind==='blocks'?'block':'transaction',row,value.coverage));
      return value;
    },
    search:async(identifier)=>{
      const query=id(String(identifier)),value=await read('/search?q='+query);
      if(value.type==='address'){
        const row=value.data;
        if(!row||row.address!==query||!Array.isArray(row.transactions)||row.transactions.length>100||row.cursor!==null&&(typeof row.cursor!=='string'||row.cursor.length>1024||!/^[A-Za-z0-9_-]+$/.test(row.cursor)))throw new HistoryError('INVALID_ARCHIVE','Historical address search is invalid.');
        if(!integer(row.snapshot_tip?.slot)||row.snapshot_tip.slot<value.coverage.indexed_from||row.snapshot_tip.slot>value.coverage.tip.slot||!HASH.test(row.snapshot_tip.hash)||row.transactions.some(tx=>tx?.slot>row.snapshot_tip.slot))throw new HistoryError('INVALID_ARCHIVE','Historical address snapshot is invalid.');
        row.transactions.forEach(tx=>validateRecord('transaction',tx,value.coverage));
      }else{
        if(!['block','transaction'].includes(value.type))throw new HistoryError('INVALID_ARCHIVE','Historical search type is invalid.');
        const row=validateRecord(value.type,value.data,value.coverage);
        if(value.type==='transaction'?row.signature!==query:HASH.test(query)?row.hash!==query:row.slot!==Number(query))throw new HistoryError('INVALID_ARCHIVE','Historical search does not match this query.');
      }
      return value;
    },
    // One small answer for every chart that counts by day. Resolves to null while the
    // archive does not serve it (route not deployed, summary not built yet, or down
    // with no retained copy), so callers keep to what they did before.
    daily:async()=>{
      let value;
      try{value=await read('/daily',{check:validateDaily});}
      catch(error){if(error instanceof HistoryError&&['UNAVAILABLE','NOT_INDEXED'].includes(error.code))return null;throw error;}
      return validateDaily(value);
    },
    record:async(kind,identifier)=>{
      if(!['block','transaction'].includes(kind))throw new HistoryError('INVALID_REQUEST','Invalid record type.');
      // Block-time readers ask by numeric slot and keep only the timestamp themselves,
      // so those answers are not stored; record pages ask with the identifier text of their link.
      const value=await read('/'+kind+'/'+id(String(identifier)),{persist:typeof identifier!=='number'});const row=validateRecord(kind,value.data,value.coverage);
      if(!row||typeof row!=='object'||(kind==='transaction'?row.signature!==identifier:/^[a-f0-9]{64}$/.test(String(identifier))?row.hash!==identifier:row.slot!==Number(identifier)))throw new HistoryError('INVALID_ARCHIVE','Historical archive record does not match this link.');
      return value;
    }
  });
}

import {nativeMark, tokenMark} from './asset-mark.mjs';
import {liveContract, tradeAmount, tradeCall, tradeIdentity} from './trade-details.mjs';
import {transactionStatus} from './view-loaders.mjs';
import {shortIdentifier, formatRawXrs, instructionLabel, instructionAmount, activityFromArchive, archiveInstructions, createActivityFeed, typeTerm, tokenUnits, TOKEN_KINDS} from './activity.mjs';
import {formatDateTime, formatUTC, isoTime, relativeAge, timestampMs, createBlockTimes} from './chain-time.mjs';
import {fallbackKit} from './experience.mjs';
import {localText, localCount} from './numbers.mjs';
import {createPageKit} from './page-kit.mjs';
export {shortIdentifier, formatRawXrs, instructionLabel, instructionAmount};

const MAX_CACHED_PAGES=20;
const ACTIVITY_PAGE_SIZE=25;
// The archive hands out blocks 100 at a time; the list shows them 25 to a page, like Transactions.
const BLOCK_PAGE_SIZE=25;
const SYSTEM_PROGRAM='11111111111111111111111111111111';
// The built-in program carries every instruction on Mainnet; only a plain XRS transfer is what its bubble describes.
const PLAIN_TRANSFERS=['native_transfer','legacy_transfer'];
// The node keeps about its newest 1,000 blocks, and the archive tip trails the node by up to about 30. A block
// this close to the archive tip can still be read from the node, so only such a block offers the node's copy.
export const LIVE_BLOCK_WINDOW=950;
// Blocks read one by one (the last pages of the Blocks list) are asked for two at a time, a little apart.
const SLOT_READS_AT_ONCE=2,SLOT_READ_GAP_MS=120;
const REFRESH_MS=20_000;
const TIME_RETRIES=4,TIME_RETRY_MS=21_000;
// A download or a filter walks the whole history once. The archive is walked in full up
// to this many rows; the live node is asked for far fewer, and slowly.
export const EXPORT_ROW_CAP=5000;
const LIVE_ROW_CAP=1000,LIVE_PAGE_PAUSE_MS=150,EXPORT_TIME_SLOTS=400,EXPORT_TIME_BUDGET_MS=30_000;
const RAW_AMOUNT=/^(?:0|[1-9]\d{0,19})$/,SAFE_ID=/^[A-Za-z0-9_-]{1,128}$/;
const NATIVE_INSTRUCTIONS=['native_transfer','wrap_xrs','unwrap_xrs','stake','unstake'],NATIVE_EFFECTS=['native_transfer','stake','unstake'];
const completed=status=>status==='confirmed'||status==='success';

export function formatHistoryTimestamp(value) {
  return typeof value==='number'&&Number.isFinite(value)&&Number.isFinite(new Date(value).getTime())?new Date(value).toISOString():'—';
}

export function relativeHistoryAge(value, now=Date.now()) {
  if(typeof value!=='number'||!Number.isFinite(value)||value<=0||value>now+60_000)return'—';
  const elapsed=Math.max(0,now-value);
  if(elapsed<60_000)return'Less than a minute ago';
  if(elapsed<3_600_000)return`${Math.floor(elapsed/60_000)}m ago`;
  if(elapsed<86_400_000)return`${Math.floor(elapsed/3_600_000)}h ago`;
  return`${Math.floor(elapsed/86_400_000)}d ago`;
}

export function adjacentArchivedSlots(slot,coverage) {
  if(!Number.isSafeInteger(slot)||!Number.isSafeInteger(coverage?.indexed_from)||!Number.isSafeInteger(coverage?.tip?.slot))return{previous:null,next:null,previousState:'unavailable',nextState:'unavailable'};
  const missing=candidate=>Array.isArray(coverage.gaps)&&coverage.gaps.some(gap=>Number.isSafeInteger(gap?.from)&&Number.isSafeInteger(gap?.to)&&candidate>=gap.from&&candidate<=gap.to);
  const previous=slot>coverage.indexed_from&&!missing(slot-1)?slot-1:null,next=slot<coverage.tip.slot&&!missing(slot+1)?slot+1:null;
  return{previous,next,previousState:previous!==null?'available':slot===coverage.indexed_from?'boundary':'unavailable',
    nextState:next!==null?'available':slot===coverage.tip.slot?'boundary':'unavailable'};
}

/** True when the live node answered that it does not hold a record, as opposed to not answering. */
export function notHeld(error) {
  return error?.retryable!==true&&(['RECORD_UNAVAILABLE','RECORD_MISMATCH','INVALID_IDENTIFIER','NOT_FOUND'].includes(error?.code)||error?.status===404);
}

const NODE_ID=/^[A-Za-z0-9_-]{1,128}$/,NODE_TYPE=/^[a-z][a-z0-9_]{0,39}$/;
const nodeId=value=>typeof value==='string'&&NODE_ID.test(value)?value:null;
const nodeRaw=value=>Number.isSafeInteger(value)&&value>=0?String(value):typeof value==='string'&&/^(?:0|[1-9]\d{0,19})$/.test(value)?value:null;
const nodeTime=value=>Number.isSafeInteger(value)&&value>0?value:typeof value==='string'&&/^\d{1,16}$/.test(value)?Number(value):null;

/**
 * A block as the live node serves it (/v2/block/slot/N), in the archive's field names, so the block
 * page draws it the same way. The node does not report the previous block's hash. Null when the answer
 * is not a usable block.
 */
export function blockFromNode(value) {
  if(!value||typeof value!=='object'||!Number.isSafeInteger(value.slot)||value.slot<1||!nodeId(value.hash))return null;
  const transactions=(Array.isArray(value.transactions)?value.transactions:[]).filter(signature=>nodeId(signature));
  return{slot:value.slot,hash:value.hash,proposer:nodeId(value.proposer),poh_timestamp:nodeTime(value.poh_timestamp),
    previous_hash:nodeId(value.previous_hash),transaction_count:transactions.length,transactions};
}

/**
 * A transaction as the live node serves it (/v2/tx/SIG), in the archive's field names: one instruction of
 * the node's type, with its sender, recipient and raw amount. The node names no signer and no program.
 * Null when the answer is not a usable transaction.
 */
export function transactionFromNode(value) {
  if(!value||typeof value!=='object'||!nodeId(value.signature)||!Number.isSafeInteger(value.block_slot)||value.block_slot<0)return null;
  const details=value.details&&typeof value.details==='object'&&!Array.isArray(value.details)?value.details:{};
  const trade = liveContract(value);
  const decoded=trade || {type:typeof value.tx_type==='string'&&NODE_TYPE.test(value.tx_type)?value.tx_type:'unknown'};
  for(const [field,read] of [['from',value.from],['to',value.to],['token_id',details.token_id],['contract_id',details.contract_id],['method',details.method]])if(nodeId(read))decoded[field]=read;
  const amount=nodeRaw(value.amount);if(!trade&&amount!==null)decoded.amount_raw=amount;
  return{signature:value.signature,slot:value.block_slot,status:typeof value.status==='string'?value.status:value.error?'failed':null,block_time_ms:nodeTime(value.poh_timestamp),
    block_hash:nodeId(value.block_hash),instructions:[{index:0,program_id:null,decoded}]};
}

/** The record the node answered with, in the archive's shape, or null. */
export const recordFromNode=(kind,value)=>kind==='block'?blockFromNode(value):kind==='transaction'?transactionFromNode(value):null;

/**
 * The slots shown on one page of the Blocks list when it is read block by block. Only an archive that holds
 * every block from 1 to its tip, with no gap, numbers its blocks this plainly, so only then is this used:
 * page `index` (0 is the newest) of `size` blocks under the list's `tip`. Null otherwise.
 */
export function blockPageSlots({tip,coverage,index,size=BLOCK_PAGE_SIZE}) {
  if(!Number.isSafeInteger(tip)||tip<1||coverage?.indexed_from!==1||!Array.isArray(coverage?.gaps)||coverage.gaps.length>0||!Number.isSafeInteger(index)||index<0)return null;
  const top=tip-index*size;
  if(top<1)return null;
  return Array.from({length:Math.min(size,top)},(_,i)=>top-i);
}

/** Reads the given block slots from the archive, a few at a time, newest first. A failed read rejects. */
export async function readBlockSlots(client,slots,{atOnce=SLOT_READS_AT_ONCE,gapMs=SLOT_READ_GAP_MS,active=()=>true,pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}) {
  const found=new Array(slots.length);let next=0;
  const worker=async()=>{
    while(next<slots.length&&active()){
      const at=next++,slot=slots[at],value=await client.record('block',slot);
      if(value?.data?.slot!==slot)throw Object.assign(new Error('The block does not match its slot'),{code:'RECORD_MISMATCH'});
      found[at]=value.data;
      if(gapMs>0&&next<slots.length)await pause(gapMs);
    }
  };
  await Promise.all(Array.from({length:Math.max(1,Math.min(atOnce,slots.length))},worker));
  return found.filter(Boolean);
}

export function loadHistoryRoute(client, {kind, id, cursor}, emit) {
  let active=true;
  Promise.resolve().then(()=>client.readiness()).then(async gate=>{
    if(!active)return;
    // An archive that is away for now is an error with another try, and a record page then asks the node; the
    // rest (another network, an answer that is not this archive's) stays without one.
    if(!gate.ready){emit(gate.reason==='UNAVAILABLE'?{status:'error',error:gate.error??{code:'UNAVAILABLE'}}:{status:'unavailable',gate});return;}
    try {
      const response=await (['block','transaction'].includes(kind)?client.record(kind,id):client.page(kind,cursor,kind==='address'?id:null));
      if(active)emit({status:'ready',response});
    }catch(error){if(active)emit({status:'error',error});}
  }).catch(error=>{if(active)emit({status:'error',error});});
  return()=>{active=false;};
}

/**
 * One CSV field. Every field is quoted and its quotes doubled. Text that a spreadsheet
 * would run as a formula (it starts with = + - @, a tab or a carriage return) gets a
 * leading single quote, so opening the file can never execute anything.
 */
export function csvCell(value) {
  let text=value===null||value===undefined?'':String(value);
  if(/^[=+\-@\t\r]/.test(text))text="'"+text;
  return'"'+text.replace(/"/g,'""')+'"';
}

// "19581.2": the exact XRS amount as a plain decimal, with no grouping, for a spreadsheet.
function exactXrs(raw) {
  if(typeof raw!=='string'||!RAW_AMOUNT.test(raw)||formatRawXrs(raw)===null)return null;
  const digits=raw.padStart(10,'0'),fraction=digits.slice(-9).replace(/0+$/,'');
  return digits.slice(0,-9)+(fraction?'.'+fraction:'');
}

export const CSV_COLUMNS=Object.freeze(['signature','block','time_utc','type','direction','from','to','amount','amount_unit',
  'value','value_currency','outcome','token']);
// Added after them when the file is written with `tokenCells`: the token's symbol and decimals and the
// amount in whole tokens, exact and ungrouped. `amount` and `amount_unit` keep the raw units.
export const CSV_TOKEN_COLUMNS=Object.freeze(['token_symbol','token_decimals','amount_tokens']);
const DIRECTION_WORDS={in:'received',out:'sent',self:'self'};
// A byte-order mark at the start of the file tells a spreadsheet the text is UTF-8.
const UTF8_MARK=String.fromCharCode(0xFEFF);

/**
 * The rows of a transaction list as CSV text. `timeFor(row)` gives a block time in
 * milliseconds (or null) and `money` is the optional value store. A value is written
 * only for an exact XRS amount and only when a price exists. Token amounts stay in raw
 * units and are never given a value. With `tokenCells(row)` ([symbol, decimals, whole tokens],
 * src/token-amounts.mjs csvTokenCells) the CSV_TOKEN_COLUMNS are added after the others.
 */
export function activityCsv(rows,{timeFor=row=>row?.timestamp??null,money=null,tokenCells=null}={}) {
  const withTokens=typeof tokenCells==='function';
  const lines=[[...CSV_COLUMNS,...(withTokens?CSV_TOKEN_COLUMNS:[])].map(csvCell).join(',')];
  for(const row of Array.isArray(rows)?rows:[]){
    if(!row||typeof row!=='object')continue;
    const xrs=row.native===true?exactXrs(row.amountRaw):null;
    const units=xrs===null&&row.native!==true?(typeof row.units==='string'&&RAW_AMOUNT.test(row.units)?[row.units,row.units]
      :typeof row.amount==='string'?/^(\d{1,20}) raw units$/.exec(row.amount):null):null;
    let tokenColumns=['','',''];
    if(withTokens&&units){try{const cells=tokenCells(row);if(Array.isArray(cells)&&cells.length===3)tokenColumns=cells.map(cell=>cell==null?'':String(cell));}catch{/* left empty */}}
    let worth=null,time=null;
    if(xrs!==null&&money){try{worth=money.value(row.amountRaw);}catch{worth=null;}}
    try{time=isoTime(timeFor(row));}catch{time=null;}
    const priced=typeof worth?.text==='string'&&worth.text!==''&&typeof worth.code==='string';
    lines.push([row.signature,Number.isSafeInteger(row.slot)?row.slot:'',time||'',row.type,DIRECTION_WORDS[row.direction]||'',row.from,row.to,
      xrs??(units?units[1]:''),xrs!==null?'XRS':units?'raw units':'',priced?worth.text:'',priced?worth.code:'',
      transactionStatus(row.status).label,row.token,...(withTokens?tokenColumns:[])].map(csvCell).join(','));
  }
  return lines.join('\r\n')+'\r\n';
}

/**
 * Walks an activity feed from its first page to its end and returns every row once.
 * `walked` is true when the end was reached; `capped` when the walk stopped at the
 * row limit with more remaining. Only an archive walk that reached the end, with no
 * reported gap, is the complete history; a live-node walk is recent activity only.
 * A failed page rejects, so a partial list is never mistaken for a whole one.
 */
export async function collectActivity(feed,{cap=EXPORT_ROW_CAP,liveCap=LIVE_ROW_CAP,active=()=>true,onProgress=()=>{},
  pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}) {
  const rows=[],seen=new Set();
  let last=null,limit=cap,index=0,cancelled=false;
  for(;;index++){
    if(!active()){cancelled=true;break;}
    const page=await feed.page(index);
    last=page;
    if(page.mode!=='archive')limit=Math.min(cap,liveCap);
    for(const row of page.rows)if(row&&typeof row.signature==='string'&&!seen.has(row.signature)&&rows.length<limit){seen.add(row.signature);rows.push(row);}
    try{onProgress(rows.length);}catch{/* progress is only a courtesy */}
    if(!page.hasNext||!page.rows.length||rows.length>=limit)break;
    // The live node is asked gently. Archive pages are already in memory; the walk only
    // steps aside now and then so the page stays responsive.
    if(page.mode!=='archive')await pause(LIVE_PAGE_PAUSE_MS);else if(index%8===7)await pause(0);
  }
  const mode=last?.mode==='archive'?'archive':'live',walked=!cancelled&&Boolean(last)&&(!last.hasNext||!last.rows.length),gap=Boolean(last?.gap);
  return{rows,mode,walked,capped:!cancelled&&Boolean(last?.hasNext)&&rows.length>=limit,gap,cancelled,complete:mode==='archive'&&walked&&!gap,
    counts:{in:rows.filter(row=>row.direction==='in').length,out:rows.filter(row=>row.direction==='out').length,self:rows.filter(row=>row.direction==='self').length}};
}

/**
 * Hands text to the browser as a file to save, through a temporary object URL that
 * is always released afterwards. Returns false when the page cannot save files.
 */
export function saveTextFile({name,text,type='text/csv;charset=utf-8'},env=globalThis) {
  const page=env?.document,urls=env?.URL,BlobType=env?.Blob;
  if(!page?.createElement||!page.body?.appendChild||typeof urls?.createObjectURL!=='function'||typeof BlobType!=='function')return false;
  let url=null,anchor=null;
  try{
    url=urls.createObjectURL(new BlobType([text],{type}));
    anchor=page.createElement('a');
    anchor.href=url;anchor.download=name;anchor.rel='noopener';anchor.hidden=true;
    page.body.appendChild(anchor);anchor.click();
    return true;
  }catch{return false;}
  finally{
    try{anchor?.remove?.();}catch{/* it was never attached */}
    if(url!==null){
      const release=()=>{try{urls.revokeObjectURL(url);}catch{/* already released */}};
      // The browser needs the URL for a moment after the click to start the download.
      try{if(typeof env.setTimeout==='function')env.setTimeout(release,4000)?.unref?.();else release();}catch{release();}
    }
  }
}

function csvFileName(network,address,now=new Date()) {
  const who=typeof address==='string'&&/^[A-Za-z0-9]{8,}$/.test(address)?address.slice(0,8):'wallet';
  let day='';try{day='-'+now.toISOString().slice(0,10);}catch{day='';}
  return`xeris-${network==='mainnet'?'mainnet':'testnet'}-${who}-transactions${day}.csv`;
}

/**
 * Where one 25-block page of the Blocks list sits in the archive's 100-block pages.
 * `stack` holds the archive pages already walked ({cursor, offset, index}: the archive cursor of
 * the page, how many blocks come before it and the number of the 25-block page it starts), `part` the 25-block slice of the last one and
 * `rows` how many blocks that archive page holds. Returns the slice and the numbers the
 * pager needs. A part past the end of the page (or -1, "its last part") is clamped.
 */
export function blockPageWindow({stack,part,rows,cursor=null,size=BLOCK_PAGE_SIZE,total=null}) {
  const parts=Math.max(1,Math.ceil(rows/size)),at=part<0||part>=parts?parts-1:part,offset=stack.at(-1)?.offset??0;
  const start=at*size,end=Math.min(rows,start+size),first=offset+start+1,last=offset+end;
  const index=(stack.at(-1)?.index??0)+at;
  return{part:at,start,end,first:rows?first:0,last,index,hasPrevious:stack.length>1||at>0,hasNext:end<rows||Boolean(cursor),
    pageCount:Number.isSafeInteger(total)&&total>0?Math.max(1,Math.ceil(total/size)):null};
}

// How long a status line holds the words it has just announced before it is emptied again.
const SPOKEN_MS=2000;
export function createHistoryViews(React,Link,useLocation,client,{api=null,blockTimes=null,kit=null,importModule=path=>import(path),document:page=globalThis.document,slotReadGapMs=SLOT_READ_GAP_MS,spokenMs=SPOKEN_MS}={}) {
  const h=React.createElement;
  // The experience kit adds values in the reader's currency, glossary help and name tags.
  // Each piece renders nothing when its feature is missing, so every view reads the same without it.
  const K=kit||fallbackKit();
  // The headings every page shares: one for a list, one for a single record.
  const PK=createPageKit(React,{Link,kit:K});
  const attempt=(run,fallback=null)=>{try{return run()??fallback;}catch{return fallback;}};
  // Keep the reader's choices for Back and Forward, scoped to one router entry.
  // A new visit to the same URL starts fresh. Store only controls, never the
  // records or the feed, and do not add a history step for a filter change.
  const visits=new Map();
  function useEntryState(name,initial) {
    const location=useLocation(),key=location?.key&&location.key+':'+location.pathname;
    const [value,setValue]=React.useState(()=>visits.get(key)?.[name]??initial);
    React.useEffect(()=>{
      if(!key)return;
      const choices=visits.get(key)||{};
      visits.delete(key);
      visits.set(key,{...choices,[name]:value});
      if(visits.size>MAX_CACHED_PAGES)visits.delete(visits.keys().next().value);
    },[key,name,value]);
    return [value,setValue];
  }
  HistoryRoute.useEntryState=useEntryState;
  // A "?" beside a label, and a label with its "?" (a glossary id from src/glossary.mjs).
  const hint=id=>id?h(K.Hint,{id}):null;
  const term=(id,label)=>id?h(K.Term,{id},label):label;
  // The value of a raw XRS amount in the reader's currency, shown plainly.
  const fiat=(raw,props={})=>h(K.Fiat,{raw,...props});
  const mainnet=client.network==='mainnet';
  const mark=(id,hidden=false)=>tokenMark(h, client.network, id, hidden);
  const amountMark=row=>row.native&&row.amount!=='—'?nativeMark(h):row.trade?.side==='buy'?mark('xrs_native'):null;
  // Archive first: it holds every block. The live node answers for blocks newer than the archive tip.
  const times=blockTimes||createBlockTimes({readers:[
    async slot=>client.network==='mainnet'?(await client.record('block',slot)).data.poh_timestamp:null,
    async slot=>api?(await api.block(slot,{optional:true}))?.poh_timestamp:null]});
  const loadingText={blocks:'Loading blocks…',block:'Loading block…',transaction:'Loading transaction…'};
  const link=(to,text,props={})=>h(Link,{to,...props},text);
  const duration=value=>value==null?'—':value<60_000?'Less than a minute old':value<3_600_000?`${Math.floor(value/60_000)} minutes old`:value<86_400_000?`${Math.floor(value/3_600_000)} hours old`:`${Math.floor(value/86_400_000)} days old`;
  // Counts and amounts are written by the same writer, in the reader's own grouping, so the two always
  // use the same separators and no number can be misread by a factor of 1,000.
  const numeric=value=>Number.isSafeInteger(value)?localCount(value):'—';
  // An amount as the explorer writes it ("28,853,866.0369052 XRS"), drawn the reader's way.
  const shown=text=>typeof text==='string'?localText(text):text;
  // Each sentence is its own element, so each can be translated on its own.
  const sentences=(...parts)=>parts.filter(Boolean).flatMap((text,index)=>[index?' ':null,h('span',{key:index},text)]).filter(Boolean);
  const spinner=()=>h('span',{className:'loading-circle','aria-hidden':'true'});

  // Token amounts ("12.5 MVMNT") are written by their own module, fetched the first time a list or a
  // transaction names a token, so no page waits for it; until it arrives (or if it cannot) the amount stays in
  // raw units. Symbols and decimals are read through the API's tokenMeta(): at most one read per token for the
  // whole visit, shared by every list and page.
  const tokenNetwork=client.network==='testnet'?'testnet':'mainnet';
  let amounts=null,amountsTask=null,metaReader=null;
  const loadAmounts=()=>amountsTask||(amountsTask=Promise.resolve().then(()=>importModule('./token-amounts.mjs')).then(module=>{
    if(typeof module?.tokenAmount!=='function'||typeof module.createTokenMetaReader!=='function')throw new Error('The token amounts module is not usable');
    metaReader=module.createTokenMetaReader(api,{archive:attempt(()=>module.archiveMetaRoute(client))});
    amounts=module;
    return module;
  }).catch(error=>{amountsTask=null;throw error;}));
  const tokenIdsOf=rows=>[...new Set((rows||[]).filter(row=>row&&typeof row.units==='string'&&typeof row.token==='string'&&SAFE_ID.test(row.token)).map(row=>row.token))];
  // amountFor(units, token) for the tokens of one page: their meta is read once and the page drawn again. A
  // symbol two tokens on the page share is followed by each token's ID.
  function useTokenAmounts(ids) {
    const wanted=[...new Set((ids||[]).filter(id=>typeof id==='string'&&SAFE_ID.test(id)))].sort(),key=wanted.join(' ');
    const [,setRead]=React.useState(0);
    React.useEffect(()=>{
      if(!key)return undefined;
      let active=true;
      loadAmounts().then(()=>metaReader.read(wanted)).then(()=>{if(active)setRead(value=>value+1);},()=>{});
      return()=>{active=false;};
    },[key]);
    if(!amounts||!metaReader||!key)return null;
    const shared=attempt(()=>amounts.sharedSymbols(wanted.map(id=>metaReader.known(id)).filter(Boolean)));
    return(units,token)=>attempt(()=>amounts.tokenAmount(units,token,metaReader.known(token),{network:tokenNetwork,shared}));
  }
  // The token-amounts module's shortTokenId rule, for the moments that module is not loaded (or never loads).
  const shortId=id=>id.length>28?id.slice(0,19)+'…'+id.slice(-8):id;
  const groupDigits=digits=>String(digits).replace(/\B(?=(\d{3})+(?!\d))/g,',');
  // Keep the exact figure intact. The asset mark belongs with the unit if
  // the unit moves to a second line. Large values get their own row on phones.
  const recentSize=digits=>digits.length>21?'max':digits.length>13?'long':undefined;
  function recentFigure(digits,unit,art,title) {
    return h('strong',{className:'recent-quantity','data-size':recentSize(digits),translate:'no',title},
      h('bdi',{className:'recent-digits'},shown(digits)),' ',
      h('bdi',{className:'recent-unit'},art,unit));
  }
  /**
   * Every transaction surface shows the same exact units, including fractional
   * amounts below one ten-thousandth. Only the fiat equivalent can be compact.
   * The symbol links to the token with its ID in the title and accessible name, the shortened ID
   * after a symbol that could be taken for another token's, and the value in a quiet line when the amount has one.
   * A hidden token's ID stands in place of its symbol. Without the token's symbol and decimals: its raw units,
   * with the token's ID in the quiet line. `stack` puts the quiet lines under the amount (lists).
   */
  function TokenAmount({units,token,value=null,sign='',stack=false,compact=false,strong=false,recent=false}) {
    // The ID is quiet text (the dim small words used beside a party), never the value line's class.
    const quiet=(key,content,props={})=>h('span',{key,className:'activity-with-word token-amount-quiet',...props},stack?null:' ',content);
    const idLink=(text,props={})=>link('/token/'+token,text,{title:token,translate:'no',...props});
    const figure=(content,props={})=>h(strong?'strong':'span',props,...[].concat(content));
    if(!value||value.kind!=='tokens'){
      const digits=groupDigits(units);
      const raw=units==='1'?'1 raw unit':`${digits} raw units`;
      const linked=token&&SAFE_ID.test(token)?idLink(value?.idText||shortId(token),{className:'token-amount-id','aria-label':token}):null;
      return h('span',{className:stack?'activity-amount-stack token-amount':'token-amount'},
        recent?h('strong',{'data-size':recentSize(digits)},shown(raw)):
          figure([mark(token,value?.hidden),shown(raw)].filter(Boolean),{className:stack?'activity-amount-xrs':undefined}),
        linked?quiet('id',recent?h('bdi',{className:'recent-unit'},mark(token,value?.hidden),linked):linked):null);
    }
    const name=value.symbol!==null
      ?idLink(value.symbol,{className:'token-amount-symbol','aria-label':`${value.symbol} ${token}`})
      :idLink(value.idText,{className:'token-amount-id','aria-label':token});
    const worth=value.worth==='xrs'?h(K.Fiat,{raw:units,prefix:'About ',compact,className:stack?'activity-fiat':'fiat-secondary'})
      :value.worth==='usd'?h(K.Fiat,{usdMicros:units,prefix:'About ',compact,className:stack?'activity-fiat':'fiat-secondary'}):null;
    return h('span',{className:stack?'activity-amount-stack token-amount':'token-amount'},
      // The symbol is chain text in a <bdi>: a right-to-left or mixed symbol cannot move the figure, the words or the ID.
      recent?recentFigure(value.full,name,mark(token,value.hidden),value.cut?shown(value.full):undefined):
      figure([mark(token,value.hidden),sign+shown(value.full),' ',h('bdi',{key:'name',translate:'no'},name)],
        {className:stack?'activity-amount-xrs':undefined,...(value.cut?{title:shown(value.full)}:{})}),
      value.symbol!==null&&value.showId?quiet('id',value.idText,{translate:'no',title:token}):null,
      worth);
  }

  function CopyButton({value,label='Copy'}) {
    const [state,setState]=React.useState('idle');
    async function copy() {
      try {
        if(!globalThis.navigator?.clipboard?.writeText)throw Error('Clipboard unavailable');
        await globalThis.navigator.clipboard.writeText(String(value));
        setState('copied');globalThis.setTimeout(()=>setState('idle'),1800);
      }catch{setState('error');globalThis.setTimeout(()=>setState('idle'),2200);}
    }
    const feedback=state==='copied'?'Copied':state==='error'?'Copy failed. Try again.':label;
    const icon=h('svg',{viewBox:'0 0 24 24','aria-hidden':'true',focusable:'false'},
      h('rect',{x:'9',y:'9',width:'10',height:'10',rx:'1'}),
      h('path',{d:'M15 9V6a1 1 0 0 0-1-1H6a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h3'}));
    return h('button',{type:'button',className:`history-copy${state==='copied'?' is-copied':''}`,onClick:copy,
      'aria-label':`${feedback} ${shortIdentifier(value)}`,title:feedback},icon,
      h('span',{className:'sr-only','aria-live':'polite'},feedback));
  }

  // A copy action written out in words, for a whole record rather than one identifier ("Copy raw record").
  function CopyTextButton({value,label}) {
    const [state,setState]=React.useState('idle');
    async function copy() {
      try {
        if(!globalThis.navigator?.clipboard?.writeText)throw Error('Clipboard unavailable');
        await globalThis.navigator.clipboard.writeText(String(value));
        setState('copied');globalThis.setTimeout(()=>setState('idle'),1800);
      }catch{setState('error');globalThis.setTimeout(()=>setState('idle'),2200);}
    }
    return h('button',{type:'button',className:'history-quiet-action history-copy-text',onClick:copy},
      h('span',{'aria-live':'polite'},state==='copied'?'Copied':state==='error'?'Copy failed. Try again.':label));
  }

  // `tag` adds the name tag of a known address (validator, system program, pool): under it, or beside it in a table row.
  // A compact identifier is shortened the one way the whole site uses: six characters, "…", six characters.
  function Identifier({value,to=null,compact=false,label='Copy',tag=false}) {
    const shown=compact?shortIdentifier(value):String(value??'—');
    const content=to?link(to,shown,{title:String(value),translate:'no'}):h('code',{title:String(value),translate:'no'},shown);
    const row=h('span',{className:`history-identifier-row${compact?' is-compact':''}`},content,h(CopyButton,{value,label}));
    return tag?h('span',{className:'history-identifier-stack'+(tag==='inline'?' is-inline':'')},row,h(K.NameTag,{address:value,type:tag==='token'?'token':null})):row;
  }

  // One shared clock keeps every "ago" label on the page moving together.
  function useNow(interval=20_000) {
    const [now,setNow]=React.useState(()=>Date.now());
    React.useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),interval);return()=>clearInterval(timer);},[interval]);
    return now;
  }

  function Time({value,relative=true}) {
    const exact=isoTime(value);
    if(exact===null)return'—';
    return h('time',{dateTime:exact,title:formatUTC(value)},relative?relativeAge(value):formatDateTime(value));
  }

  // Age and full local date together, so a time is never ambiguous about its day.
  function TimeCell({value,pending=false,now}) {
    const exact=isoTime(value);
    if(exact===null)return h('span',{className:'activity-time is-missing',title:pending?'Reading block time':'Block time is not available yet'},pending?'…':'—');
    return h('time',{className:'activity-time',dateTime:exact,title:formatUTC(value)},
      h('span',{className:'activity-age'},relativeAge(value,now)),h('span',{className:'activity-date'},formatDateTime(value)));
  }

  /** Block time for one slot, resolved through the shared cache. */
  function useBlockTime(slot,known=null) {
    const [value,setValue]=React.useState(()=>timestampMs(known)??times.get(slot));
    React.useEffect(()=>{
      let active=true,attempts=0,timer;const ready=timestampMs(known)??times.get(slot);setValue(ready);
      const run=()=>times.load(slot).then(found=>{
        if(!active)return;
        if(found!==null)setValue(found);else if(++attempts<TIME_RETRIES)timer=setTimeout(run,TIME_RETRY_MS*attempts);
      });
      if(ready===null)run();
      return()=>{active=false;clearTimeout(timer);};
    },[slot,known]);
    return value;
  }

  // How much of the chain the archive holds, at the end of the Blocks list only (a record that was
  // found needs no note about where it came from). It stays closed until opened.
  // `snapshot` is the block a paged list is pinned to, when it has one.
  function Coverage({value,snapshot=null}) {
    if(!value)return null;
    const gaps=Array.isArray(value.gaps)?value.gaps:[];
    return h('details',{className:'history-coverage'},
      h('summary',null,h('span',{className:'history-coverage-title'},term('archive-coverage','Archive coverage')),
        h('span',{className:'history-coverage-range'},`Blocks ${numeric(value.indexed_from)}–${numeric(value.tip?.slot)}`),
        value.stale&&h('span',{className:'history-status is-delayed'},'Updating')),
      h('dl',{className:'history-metrics'},
        h('div',null,h('dt',null,'Blocks'),h('dd',null,numeric(value.counts?.blocks))),
        h('div',null,h('dt',null,'Transactions'),h('dd',null,numeric(value.counts?.transactions))),
        h('div',null,h('dt',null,'First block'),h('dd',null,numeric(value.indexed_from))),
        h('div',null,h('dt',null,'Gaps'),h('dd',null,numeric(gaps.length)))),
      h('p',{className:'history-provenance'},...sentences(
        value.source==='cloud'?'Source: current cloud archive.':value.source==='blobs'?`Source: verified stored snapshot. ${duration(value.snapshot_age_ms)}.`:'Source: captured Mainnet archive.',
        Number.isSafeInteger(snapshot?.slot)&&`List snapshot through block ${numeric(snapshot.slot)}.`)),
      gaps.length>0&&h('details',{className:'history-gaps'},h('summary',null,'Coverage gaps'),h('pre',null,JSON.stringify(gaps,null,2))));
  }

  const details=(label,value,help=null)=>h('div',{className:'history-detail'},h('dt',null,label,hint(help)),h('dd',null,value));
  const statusTone=status=>completed(status)?' is-positive':status==='failed'?' is-negative':['partial','pending','queued'].includes(status)?' is-pending':' is-neutral';
  // A status is plain coloured words: no dot and no box. `explained` adds the bubble for that very outcome.
  const statusBadge=(status,explained=false)=>{
    const outcome=transactionStatus(status);
    return h('span',{className:'history-outcome'+statusTone(status)},explained?term(outcome.term,outcome.label):outcome.label);
  };
  // A column heading with its "?": only the headings that hide a meaning carry one.
  const heading=(name,id=null)=>h('th',{key:name,scope:'col',className:id?'has-hint':undefined},term(id,name));
  const firstDecoded=tx=>tx?.instructions?.find(ix=>ix?.decoded)?.decoded||null;
  const transactionType=tx=>{
    const labels=(tx?.instructions||[]).map(ix=>instructionLabel(ix?.decoded));
    return labels.length>1?`${labels[0]} +${labels.length-1}`:labels[0]||'Recorded transaction';
  };
  // {text, raw}. raw is set only when the text is an exact XRS amount: a token amount in
  // raw units is never given a value, because its worth is not known here.
  const instructionValue=decoded=>{
    const text=instructionAmount(decoded),moved=tokenUnits(decoded);
    return{text,raw:decoded&&NATIVE_INSTRUCTIONS.includes(decoded.type)&&text.endsWith(' XRS')?decoded.amount_raw:null,units:moved?.units??null,token:moved?.token??null};
  };
  // A result names no token; it is the transaction's token only when every token step names the same one.
  const effectValue=(effect,token=null)=>{
    if(typeof effect?.amount_raw!=='string')return{text:'—',raw:null};
    if(!NATIVE_EFFECTS.includes(effect.tx_type)){
      const units=TOKEN_KINDS.includes(effect.tx_type)&&token&&RAW_AMOUNT.test(effect.amount_raw)?effect.amount_raw:null;
      return{text:`${effect.amount_raw} raw units`,raw:null,units,token:units?token:null};
    }
    const text=formatRawXrs(effect.amount_raw);
    return text?{text,raw:effect.amount_raw}:{text:'—',raw:null};
  };
  const soleToken=tx=>{
    const named=[...new Set((Array.isArray(tx?.instructions)?tx.instructions:[]).map(ix=>tokenUnits(ix?.decoded)?.token).filter(Boolean))];
    return named.length===1?named[0]:null;
  };
  const transactionValue=tx=>{
    const effects=Array.isArray(tx?.effects)?tx.effects:[];
    if(effects.length===1&&typeof effects[0].amount_raw==='string')return effectValue(effects[0],soleToken(tx));
    if(effects.length>1)return{text:'Several amounts, listed below',raw:null};
    return instructionValue(firstDecoded(tx));
  };
  // A receipt shows every digit without requiring a hover. Lists keep the shorter figure.
  const amountNode=(value,amountFor=null)=>value.units&&value.token?h(TokenAmount,{units:value.units,token:value.token,value:amountFor?.(value.units,value.token)??null})
    :value.raw?h('span',{className:'xrs-with-fiat'},h('span',{className:'xrs-amount',translate:'no'},nativeMark(h),shown(value.text)),' ',fiat(value.raw,{className:'fiat-secondary'})):shown(value.text);

  function Party({value,kind='address'}) {
    if(!value)return h('span',{className:'activity-party is-empty'},'—');
    return h('span',{className:'activity-party-stack'},
      link((kind==='contract'?'/contract/':kind==='token'?'/token/':'/account/')+value,shortIdentifier(value),{title:value,className:'activity-party',translate:'no'}),
      h(K.NameTag,{address:value}));
  }

  // On a wallet's own list one column names the other side: "To 6Vci5F…UMb7tw" for money sent,
  // "From 9w1q4q…XZ6SGn" for money received. The sign and colour of the amount carry the direction.
  function OtherParty({row,wallet}) {
    const side=(word,value,kind='address')=>value&&value!==wallet
      ?h('span',{className:'activity-with'},h('span',{className:'activity-with-word'},word),' ',h(Party,{value,kind}))
      :h(Party,{value:''});
    if(row.direction==='self')return h('span',{className:'activity-party is-self'},'To itself');
    if(row.direction==='in')return side('From',row.from);
    const to=row.to?side('To',row.to,row.toKind||'address'):row.token?side('To',row.token,'token'):null;
    if(row.direction==='out')return to||h(Party,{value:''});
    // The wallet only took part (it signed for others, say): both sides are named.
    return h('span',{className:'activity-with-both'},side('From',row.from),to);
  }

  // The list of transactions, for the whole chain or for one wallet. On a wide screen it is a table;
  // where the panel is narrow every row becomes a short card of three lines: what it was and how much,
  // who it went between and its value, then when and how it ended. The two headings that hide a
  // meaning (Type and Outcome) carry their "?", and stay above the cards as a small key.
  function ActivityTable({rows,wallet=null,timeFor,settled,now,amountFor=null}) {
    const columns=[['Transaction'],['Block'],['Time'],['Type','transaction-type'],...(wallet?[['Other party']]:[['From'],['To']]),['Amount'],['Outcome','outcome']];
    return h('div',{className:'history-table-wrap history-list-wrap',tabIndex:0,role:'region','aria-label':'Transactions table'},h('table',{className:'history-table history-transaction-table activity-table'+(wallet?' is-wallet':'')},
      h('caption',{className:'sr-only'},wallet?'Transactions involving this wallet, newest first':'Transactions, newest first'),
      h('thead',null,h('tr',null,...columns.map(([name,id])=>heading(name,id)))),
      h('tbody',null,...rows.map(row=>{
        const tokenAmount=typeof row.units==='string'&&typeof row.token==='string'?(amountFor?.(row.units,row.token)??null):null;
        // A token amount is signed only when it changed this wallet's balance that way: a send either way, tokens
        // issued to it, tokens it burned. Issuing tokens to someone else takes nothing from the issuer.
        const tokenSigned=tokenAmount?.kind==='tokens'&&(row.kind==='token_transfer'||row.kind==='token_mint'&&row.direction==='in'||row.kind==='token_burn'&&row.direction==='out');
        // A signed instruction is still visible on a failed or unconfirmed row. Its amount
        // is not evidence that this wallet was credited or debited.
        const counted=completed(row.status)&&(row.native&&row.amount!=='—'||tokenSigned);
        const sign=counted?(row.direction==='in'?'+':row.direction==='out'?'−':''):'';
        const priced=row.native===true&&typeof row.amountRaw==='string',slot=Number.isSafeInteger(row.slot);
        return h('tr',{key:row.signature},
          h('td',{'data-label':'Transaction',className:'activity-cell-signature'},h(Identifier,{value:row.signature,to:'/tx/'+row.signature,compact:true,label:'Copy transaction signature'})),
          h('td',{'data-label':'Block',className:'activity-cell-block'},slot?link('/block/'+row.slot,numeric(row.slot)):'—'),
          h('td',{'data-label':'Time',className:'activity-cell-time'},h(TimeCell,{value:timeFor(row),pending:!settled,now}),
            // On a card the block number follows the time on its line.
            slot?h('span',{className:'activity-card-block'},link('/block/'+row.slot,`Block ${numeric(row.slot)}`)):null),
          // Open the transaction from either its type or its signature.
          h('td',{'data-label':'Type',className:'activity-cell-type'},link('/tx/'+row.signature,row.type,{className:'activity-type'})),
          ...(wallet?[h('td',{key:'party','data-label':'Other party',className:'activity-cell-party'},h(OtherParty,{row,wallet}))]
            :[h('td',{key:'from','data-label':'From',className:'activity-cell-from'},h(Party,{value:row.from})),
              h('td',{key:'to','data-label':'To',className:'activity-cell-to'},row.to?h(Party,{value:row.to,kind:row.toKind||'address'}):row.token?h(Party,{value:row.token,kind:'token'}):h(Party,{value:''}))]),
          h('td',{'data-label':'Amount',className:'history-number activity-amount activity-cell-amount'+(sign==='+'?' is-in':sign==='−'?' is-out':'')},
            typeof row.units==='string'&&typeof row.token==='string'?h(TokenAmount,{units:row.units,token:row.token,value:tokenAmount,sign,stack:true})
              :h('span',{className:'activity-amount-stack'},h('span',{className:'activity-amount-xrs',...(row.native?{translate:'no'}:{})},amountMark(row),sign+shown(row.amount)),
                priced?fiat(row.amountRaw,{className:'activity-fiat'}):null)),
          h('td',{'data-label':'Outcome',className:'activity-cell-outcome'},statusBadge(row.status)));
      }))));
  }

  // First / Previous / "Page 2 of 5" / Next / Last. `jumpLast` is false where the last page cannot be
  // reached in one step.
  function pagerNav({label,index,pageCount,hasNext,busy,go,jumpLast=true}) {
    const last=pageCount&&jumpLast?pageCount-1:null;
    // A button that cannot be used right now is marked unavailable but stays in place and keeps the keyboard's
    // focus: a disabled button would drop focus to the top of the page the moment it was pressed.
    const step=(text,off,target)=>h('button',{type:'button','aria-disabled':off?'true':undefined,onClick:()=>{if(!off)go(target);}},text);
    return h('nav',{className:'history-pagination activity-pagination','aria-label':label},
      h('div',{className:'history-pagination-controls'},step('First',busy||index===0,0),step('Previous',busy||index===0,index-1)),
      h('span',null,`Page ${numeric(index+1)}${pageCount?` of ${numeric(pageCount)}`:''}`),
      h('div',{className:'history-pagination-controls is-end'},step('Next',busy||!hasNext,index+1),
        last!==null&&step('Last',busy||index>=last,last)));
  }
  // A control the page removes once it is pressed ("Try again" gives way to the list it asked for) would
  // leave the keyboard at the top of the document. `keep()` is called by such a control; when the page
  // has drawn again and focus has nowhere to be, it moves to the page content.
  function useFocusKeeper() {
    const pressed=React.useRef(null),drawn=React.useRef(0);
    drawn.current++;
    // Looked at after every draw of the page that holds the control.
    React.useEffect(()=>{
      const from=pressed.current;
      if(!from||!page)return;
      const active=attempt(()=>page.activeElement);
      if(active===from&&from.isConnected!==false)return;
      pressed.current=null;
      if(!active||active===page.body||active.isConnected===false)attempt(()=>{page.getElementById('explorer-content')?.focus({preventScroll:true});});
    },[drawn.current]);
    return()=>{pressed.current=attempt(()=>page?.activeElement)||null;};
  }

  /**
   * Paged transaction list for a wallet or the whole chain. Reads the complete
   * archive and adds newer live rows. A wallet can also be filtered by direction
   * and saved as a CSV file; both read the whole history first.
   */
  // Whether the node lists this address among its validators: the same list that gives it the "Validator" tag.
  // The tags may arrive after the page: their list says when it changes, and a list that arrives later is
  // picked up at the panel's next repaint (its clock repaints it every 20 seconds).
  function useValidator(address) {
    const [,seen]=React.useState(0),labels=attempt(()=>K.labels);
    React.useEffect(()=>address&&typeof labels?.subscribe==='function'?attempt(()=>labels.subscribe(()=>seen(value=>value+1)),undefined):undefined,[address,labels]);
    return Boolean(address)&&attempt(()=>labels?.label(address,'address')?.kind==='validator',false);
  }
  function ActivityPanel({address=null,summary=false,onCount=null}) {
    const [version,setVersion]=React.useState(0);
    const [showOverview,setShowOverview]=useEntryState('overview',false);
    const feed=React.useMemo(()=>createActivityFeed({api,history:client,address,pageSize:ACTIVITY_PAGE_SIZE}),[address,version]);
    const [index,setIndex]=useEntryState('activityPage',0),[retry,setRetry]=React.useState(0);
    const [stored,setStored]=React.useState({status:'loading'}),[clock,setClock]=React.useState({settled:false,version:0});
    const [choice,setChoice]=useEntryState('direction',{way:'all',index:0,retry:0}),[full,setFull]=React.useState({status:'idle'}),[stamp,setStamp]=React.useState(0),[download,setDownload]=React.useState({status:'idle'});
    const alive=React.useRef(true),latest=React.useRef(null),returns=React.useRef(0),spoken=React.useRef(null),sayTimer=React.useRef(null),keep=useFocusKeeper();
    const [said,setSaid]=React.useState('');
    const validator=useValidator(address);
    React.useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
    const key=index+':'+retry,now=useNow();
    latest.current={feed,index,key};
    // While a recent-only first page is replaced by full history, its rows stay on screen.
    const state=stored.feed===feed&&stored.key===key?stored:{status:'loading',previous:stored.feed===feed||stored.result?.mode==='live'&&stored.result.page===0&&index===0?stored.result:null};
    React.useEffect(()=>{
      let active=true;
      feed.page(index).then(result=>{if(active)setStored({status:'ready',feed,key,result});})
        .catch(()=>{if(active)setStored({status:'error',feed,key});});
      return()=>{active=false;};
    },[feed,key]);
    const result=state.result||state.previous||null,rows=result?.rows||[];
    // Whoever holds this panel may want to know whether there is anything to list (the wallet page offers charts only then).
    React.useEffect(()=>{if(result&&onCount)attempt(()=>onCount(Number.isSafeInteger(result.total)?result.total:rows.length));},[result]);
    // The first page keeps itself current: new transactions appear without a reload,
    // and a wallet that fell back to the live node returns to full history by itself.
    React.useEffect(()=>{
      if(index!==0||state.status!=='ready')return;
      let active=true,ticks=0,running=false,newest=state.result.rows[0]?.signature;
      if(state.result.mode==='archive')returns.current=0;
      // An archive that was not ready is asked again every minute. One that was ready but could not
      // give this list is asked less and less often, so a lasting failure never reloads the list in a loop.
      const every=state.result.archiveReady?3*2**Math.min(returns.current,5):3;
      const timer=setInterval(async()=>{
        if(running||globalThis.document?.hidden)return;
        running=true;ticks++;
        try{
          if(state.result.mode==='live'&&client.network==='mainnet'&&ticks%every===0&&(await client.readiness()).ready){
            if(active){if(state.result.archiveReady)returns.current++;setVersion(value=>value+1);}
            return;
          }
          if(await feed.refresh()){
            const fresh=await feed.page(0);
            if(!active)return;
            setStored({status:'ready',feed,key,result:fresh});
            // A filtered list is read again only when something new has actually arrived.
            if(fresh.rows[0]?.signature!==newest){newest=fresh.rows[0]?.signature;setStamp(value=>value+1);}
          }
        }catch{/* The visible rows stay; the next tick tries again. */}
        finally{running=false;}
      },REFRESH_MS);
      return()=>{active=false;clearInterval(timer);};
    },[feed,key,state.status]);
    // After the whole history has been read, the summary can show its totals and first activity.
    const refreshSummary=()=>{
      const at=latest.current;
      if(at?.feed!==feed)return;
      feed.page(at.index).then(fresh=>{if(alive.current&&latest.current.feed===feed&&latest.current.key===at.key)setStored({status:'ready',feed,key:at.key,result:fresh});}).catch(()=>{});
    };
    // A direction filter needs every transaction, so the whole history is read before it is applied.
    const filtering=Boolean(address)&&choice.way!=='all',all=full.feed===feed?full:{status:'idle'};
    React.useEffect(()=>{
      if(!filtering)return;
      let active=true,reported=0;
      setFull(previous=>previous.feed===feed&&previous.status==='ready'?previous:{feed,status:'loading',loaded:0});
      collectActivity(feed,{active:()=>active,onProgress:loaded=>{
        if(!active||loaded-reported<100)return;
        reported=loaded;setFull(previous=>previous.feed===feed&&previous.status==='loading'?{feed,status:'loading',loaded}:previous);
      }}).then(data=>{if(!active||data.cancelled)return;setFull({feed,status:'ready',data});refreshSummary();})
        .catch(()=>{if(active)setFull({feed,status:'error'});});
      return()=>{active=false;};
    },[feed,filtering,stamp,choice.retry]);
    const matches=React.useMemo(()=>filtering&&all.status==='ready'?all.data.rows.filter(row=>row.direction===choice.way):null,[filtering,choice.way,all.status==='ready'?all.data:null]);
    const filterPages=matches?Math.max(1,Math.ceil(matches.length/feed.pageSize)):1,filterIndex=Math.min(choice.index,filterPages-1);
    const picked=React.useMemo(()=>matches?matches.slice(filterIndex*feed.pageSize,(filterIndex+1)*feed.pageSize):null,[matches,filterIndex]);
    const shown=picked||rows,timed=filtering?picked:state.status==='ready'?state.result:null;
    React.useEffect(()=>{
      if(!timed)return;
      let active=true;setClock(value=>({settled:false,version:value.version}));
      for(const row of shown)if(row.timestamp!==null)times.remember(row.slot,row.timestamp);
      const wanted=shown.map(row=>row.slot);
      for(const edge of [result?.first,result?.latest])if(edge)wanted.push(edge.slot);
      let attempts=0,timer;
      const run=()=>times.resolve(wanted,{active:()=>active,onProgress:()=>setClock(value=>({settled:false,version:value.version+1}))}).then(()=>{
        if(!active)return;
        setClock(value=>({settled:true,version:value.version+1}));
        // A block time that could not be read is tried again; the row is never left untimed for good.
        if(++attempts<TIME_RETRIES&&wanted.some(slot=>Number.isSafeInteger(slot)&&times.get(slot)===null))timer=setTimeout(run,TIME_RETRY_MS*attempts);
      });
      run();
      return()=>{active=false;clearTimeout(timer);};
    },[timed]);
    const timeFor=row=>row?row.timestamp??times.get(row.slot):null;
    const amountFor=useTokenAmounts(tokenIdsOf(shown));
    // A page that then fails to load replaces the list and its pager: keep() hands focus on when the pressed button is gone.
    const go=next=>{keep();setIndex(Math.max(0,next));};
    const busy=state.status==='loading';
    const from=rows.length?index*feed.pageSize+1:0,to=index*feed.pageSize+rows.length;

    // Saves the wallet's whole history as a CSV file: every page is read first, then the
    // block times that are still unknown, and the file says in its columns what it holds.
    async function saveCsv() {
      if(download.status==='working')return;
      const report=value=>{if(alive.current)setDownload({feed,...value});};
      report({status:'working',step:'rows',loaded:0});
      try{
        let reported=0;
        const data=await collectActivity(feed,{active:()=>alive.current,onProgress:loaded=>{if(loaded-reported>=100){reported=loaded;report({status:'working',step:'rows',loaded});}}});
        if(data.cancelled)return;
        for(const row of data.rows)if(row.timestamp!==null)times.remember(row.slot,row.timestamp);
        const wanted=[...new Set(data.rows.filter(row=>timeFor(row)===null&&Number.isSafeInteger(row.slot)).map(row=>row.slot))].slice(0,EXPORT_TIME_SLOTS);
        if(wanted.length){
          const progress=()=>report({status:'working',step:'times',done:wanted.filter(slot=>times.get(slot)!==null).length,total:wanted.length});
          progress();
          // Block times are read at the node's pace; after a fair wait the file is written with the ones that arrived.
          const deadline=Date.now()+EXPORT_TIME_BUDGET_MS;
          await times.resolve(wanted,{active:()=>alive.current&&Date.now()<deadline,onProgress:progress});
        }
        if(!alive.current)return;
        // The token columns: each token's symbol and decimals, read once (the API reads at most 100 tokens a call).
        const tokens=tokenIdsOf(data.rows).slice(0,100);
        if(tokens.length){
          report({status:'working',step:'tokens',loaded:data.rows.length});
          await loadAmounts().then(()=>metaReader.read(tokens)).catch(()=>{});
          if(!alive.current)return;
        }
        const tokenCells=row=>amounts&&metaReader?amounts.csvTokenCells(row.units,row.token,metaReader.known(row.token),{network:tokenNetwork}):['','',''];
        const saved=saveTextFile({name:csvFileName(client.network,address),text:UTF8_MARK+activityCsv(data.rows,{timeFor,money:K.money,tokenCells})});
        report(saved?{status:'done',count:data.rows.length,capped:data.capped,recent:data.mode!=='archive',gap:data.gap,untimed:data.rows.filter(row=>timeFor(row)===null).length}:{status:'error'});
        setFull(previous=>previous.feed===feed&&previous.status==='loading'?previous:{feed,status:'ready',data});
        refreshSummary();
      }catch{report({status:'error'});}
    }

    const pick=way=>setChoice(value=>({way,index:0,retry:value.retry}));
    const known=result?.counts||(all.status==='ready'&&all.data.complete?all.data.counts:null);
    const working=download.feed===feed&&download.status==='working';
    // One row of tools: what to show on the left, the download on the right. The chosen
    // filter is marked by weight and a check mark (drawn in the stylesheet), not by colour alone.
    // A wallet with nothing to list has nothing to filter or download, so the row is left out.
    const actions=address&&result&&(rows.length>0||filtering)?h('div',{className:'activity-actions'},
      h('div',{className:'activity-filter-group'},h('span',{className:'activity-filter-label','aria-hidden':'true'},'Show'),
        h('div',{className:'activity-filters',role:'group','aria-label':'Show transactions'},
          ...[['all','All',result.total],['in','Received',known?.in],['out','Sent',known?.out]].map(([way,text,count])=>
            h('button',{type:'button',key:way,className:'activity-filter','aria-pressed':choice.way===way,onClick:()=>pick(way)},
              h('span',null,text),Number.isSafeInteger(count)?h('span',{className:'activity-filter-count'},numeric(count)):null)))),
      h('button',{type:'button',className:'activity-download',title:working?'Preparing the file…':'Download CSV',disabled:working,'aria-busy':working,onClick:saveCsv},
        h('svg',{viewBox:'0 0 24 24','aria-hidden':'true',focusable:'false'},h('path',{d:'M12 4v11m0 0-4-4m4 4 4-4M5 19h14'})),
        h('span',null,working?'Preparing the file…':'Download CSV'))):null;
    const saving=download.feed!==feed||download.status==='idle'?null
      :download.status==='working'?h('p',{className:'activity-export-status',role:'status'},spinner(),
        h('span',null,download.step==='times'?`Reading block times: ${numeric(download.done)} of ${numeric(download.total)}`
          :download.loaded===1?'Loading the full history: 1 transaction so far'
          :download.loaded?`Loading the full history: ${numeric(download.loaded)} transactions so far`:'Loading the full history…'))
      :download.status==='done'?h('p',{className:'activity-export-status is-done',role:'status'},h('span',null,...sentences(
        download.count===1?'Saved 1 transaction as a CSV file.':`Saved ${numeric(download.count)} transactions as a CSV file.`,
        download.capped&&`Only the newest ${numeric(download.count)} are included.`,
        download.recent&&'The file holds recent transactions only.',
        download.gap&&'The newest transactions are not in the archive yet.',
        download.untimed===1?'1 has a block number but no time yet.':download.untimed>1&&`${numeric(download.untimed)} have a block number but no time yet.`)))
      :h('p',{className:'activity-export-status is-failed',role:'alert'},'The file could not be prepared, so nothing was saved. Please try again.');

    const first=numeric(filterIndex*feed.pageSize+1),last=numeric(filterIndex*feed.pageSize+(picked?picked.length:0)),found=matches?numeric(matches.length):'',plural=matches?.length===1?'':'s';
    // An empty list is said once, by its own heading below.
    const range=!result?'':filtering?(!matches||matches.length===0?''
        :choice.way==='in'?`Showing ${first}–${last} of ${found} received transaction${plural}`:`Showing ${first}–${last} of ${found} sent transaction${plural}`)
      :rows.length===0?'':`Showing ${numeric(from)}–${numeric(to)}${result.total!==null?` of ${numeric(result.total)}`:''} transaction${result.total===1?'':'s'}`;
    // The range is read out when the reader changes what is listed (another page, a filter) and when the list
    // first arrives; the list's own refresh every few seconds changes the visible line without a word. The
    // status line holds the words only for a moment and is then emptied, so a screen reader that browses the
    // page later meets the one visible, current line and never an older copy beside it.
    const spokenKey=[index,choice.way,filterIndex].join(':'),settled=Boolean(range)&&(filtering?Boolean(matches):state.status==='ready');
    React.useEffect(()=>()=>{clearTimeout(sayTimer.current);},[]);
    React.useEffect(()=>{
      if(!settled||spoken.current===spokenKey)return;
      spoken.current=spokenKey;setSaid(range);
      clearTimeout(sayTimer.current);
      sayTimer.current=setTimeout(()=>{if(alive.current)setSaid('');},spokenMs);
      attempt(()=>{sayTimer.current?.unref?.();});
    },[spokenKey,settled]);
    // A filter covers the history that could be read; when that is not all of it, one line says what it covers.
    const scope=!matches?null:all.data.capped?`This filter covers the newest ${numeric(all.data.rows.length)} transactions.`
      :all.data.mode!=='archive'?'This filter covers recent transactions only.'
      :all.data.gap?'This filter does not cover the newest transactions yet.':null;
    // Where the list comes from, in one short line.
    const source=!result?null:result.mode==='archive'
      ?sentences(`${result.gap?'History':'Full history'} through block ${numeric(result.tip)}${result.pendingArchive?`, plus ${numeric(result.pendingArchive)} newer transaction${result.pendingArchive===1?'':'s'}`:''}.`,
        result.gap?'Some newer transactions are not listed yet.':result.stale?'Newer blocks are being added.':null)
      :sentences(mainnet?'Recent transactions only. Full history is updating.':'Recent transactions only.');
    const pager=result&&(index>0||result.hasNext)?pagerNav({label:'Transaction pages',index,pageCount:result.pageCount,hasNext:result.hasNext,busy,go}):null;
    const filterPager=matches&&filterPages>1?pagerNav({label:'Filtered transaction pages',index:filterIndex,pageCount:filterPages,hasNext:filterIndex<filterPages-1,busy:false,
      go:next=>setChoice(value=>({...value,index:Math.max(0,Math.min(next,filterPages-1))}))}):null;
    const fact=(label,value,note=null)=>h('div',null,h('dt',null,label),h('dd',null,value),note&&h('dd',{className:'activity-fact-note'},note));
    // A wallet with no transaction to its name says so in words, never with a dash that reads as missing data.
    // The heading below already says "This wallet has no transactions", so the facts say only "None" and the page says it once.
    const nothing=result?.total===0?result.mode==='archive'?'None':'No recent transactions':null;
    const edge=row=>{const value=timeFor(row);return row?value!==null?[formatDateTime(value),relativeAge(value,now)]:[`Block ${numeric(row.slot)}`,clock.settled?null:'Reading block time…']:[nothing||'—',null];};
    const overview=summary&&result?h('dl',{className:'history-metrics activity-summary'},
      // The archive holds every transaction the wallet ever made, so its count is a lifetime count and says so.
      fact(result.mode==='archive'&&result.total!==null?term('lifetime-transactions','Lifetime transactions'):'Transactions',result.total!==null?numeric(result.total):`${numeric(index*feed.pageSize+rows.length)}+`,
        result.mode!=='archive'?'Recent only':result.total===null?'Full history':mainnet?'On Xeris Mainnet Beta':'On Xeris Testnet'),
      fact('Received / sent',result.counts?`${numeric(result.counts.in)} / ${numeric(result.counts.out)}`:'—',result.counts?.self?`${numeric(result.counts.self)} to itself`:null),
      fact('First activity',...(result.first?edge(result.first):[nothing||'—',result.mode==='archive'&&result.first===null&&rows.length?'Open the last page to load it':null])),
      fact('Latest activity',...edge(result.latest))):null;
    // The narrow view keeps the newest transaction in reach. The complete dates and
    // counts are one tap away, and always visible beside one another on a wide screen.
    const latestTime=overview&&timeFor(result.latest);
    const overviewToggle=overview&&rows.length>0&&h('button',{type:'button',className:'wallet-overview-toggle',
      'aria-expanded':showOverview,onClick:()=>setShowOverview(open=>!open)},
      h('span',null,'Overview'),
      latestTime?h('span',null,h('span',null,'Latest activity'),' ',h('span',null,relativeAge(latestTime,now))):null);
    const table=list=>h(ActivityTable,{rows:list,wallet:address,timeFor,settled:clock.settled,now,amountFor});
    const body=state.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,'Transactions could not be loaded'),
        h('p',null,'The network could not be reached.'),
        h('button',{type:'button',onClick:()=>{keep();setRetry(value=>value+1);}},'Try again')):
      !result?h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),h('span',null,address?'Loading this wallet’s transactions…':'Loading transactions…')):
      filtering?(
        all.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,'The filter could not be applied'),
          h('p',null,'This wallet’s full history could not be loaded.'),
          h('div',{className:'history-state-actions'},h('button',{type:'button',onClick:()=>{keep();setChoice(value=>({...value,retry:value.retry+1}));}},'Try again'),
            h('button',{type:'button',className:'history-quiet-action',onClick:()=>{keep();pick('all');}},'Show all transactions'))):
        !matches?h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),
          h('span',null,all.loaded?`Reading the full history to filter it: ${numeric(all.loaded)} transactions so far`:'Reading the full history to filter it…')):
        matches.length===0?h('section',{className:'history-state'},h('h2',null,choice.way==='in'?'No received transactions':'No sent transactions'),
          h('button',{type:'button',className:'history-quiet-action',onClick:()=>{keep();pick('all');}},'Show all transactions')):
        h(React.Fragment,null,filterPager,table(picked),filterPager)):
      rows.length===0?h('section',{className:'history-state'},h('h2',null,result.mode!=='archive'?'No recent transactions':address?'This wallet has no transactions':'No transactions found'),
        validator&&h('p',null,'Validators are paid for the blocks they produce, and those payments are not transactions.')):
      h(React.Fragment,null,pager,h('div',{className:busy?'activity-refreshing':null},table(rows)),pager);
    return h('div',{className:'activity-panel','aria-busy':busy||working||(filtering&&all.status==='loading')},
      overviewToggle,overview,
      state.status!=='error'&&actions,
      state.status!=='error'&&saving,
      result&&state.status!=='error'&&h('div',{className:'activity-toolbar'},h('p',{className:'activity-range'},range),h('p',{className:'sr-only',role:'status'},said),
        h('p',{className:'activity-source'+(result.gap||result.mode==='live'&&client.network==='mainnet'?' is-limited':'')},...source,
        result.mode==='live'&&client.network==='mainnet'&&h('button',{type:'button',className:'activity-inline-action',onClick:()=>{go(0);setVersion(value=>value+1);}},'Load full history'))),
      scope&&state.status!=='error'&&h('p',{className:'activity-scope',role:'status'},scope),
      body);
  }

  // The Blocks list. Hash and Produced by are the two headings a newcomer cannot guess, so they
  // carry the "?". A block with no transactions shows its 0 quietly, so the busy ones stand out.
  function blockTable(rows) {
    return h('div',{className:'history-table-wrap history-list-wrap',tabIndex:0,role:'region','aria-label':'Blocks table'},h('table',{className:'history-table history-block-table'},
      h('caption',{className:'sr-only'},'Blocks, newest first'),
      h('thead',null,h('tr',null,heading('Block'),heading('Hash','hash'),heading('Produced by','proposer'),
        h('th',{key:'count',scope:'col',className:'history-number'},'Transactions'),heading('Time'))),
      h('tbody',null,...rows.map(block=>h('tr',{key:block.hash},
        h('td',{'data-label':'Block',className:'block-cell-number'},link('/block/'+block.slot,numeric(block.slot))),
        h('td',{'data-label':'Hash',className:'block-cell-hash'},h(Identifier,{value:block.hash,to:'/history/block/'+block.hash,compact:true,label:'Copy block hash'})),
        h('td',{'data-label':'Produced by',className:'block-cell-producer'},block.proposer?h(Identifier,{value:block.proposer,to:'/account/'+block.proposer,compact:true,label:'Copy validator address'}):'—'),
        h('td',{'data-label':'Transactions',className:'history-number block-cell-count'+(block.transaction_count===0?' is-zero':'')},numeric(block.transaction_count)),
        h('td',{'data-label':'Time',className:'block-cell-time'},h(TimeCell,{value:block.poh_timestamp})))))));
  }

  // Stepping to the block before or after is the main way around a block page, so each step is a
  // full-height link beside the heading.
  // A block read from the node is newer than the archive: the one before it is opened by its number, and the
  // one after it may not exist yet.
  function AdjacentBlocks({value,coverage,fromNode=false}) {
    const {previous,next,previousState,nextState}=fromNode
      ?{previous:value.slot>1?value.slot-1:null,next:null,previousState:value.slot>1?'available':'boundary',nextState:'unavailable'}
      :adjacentArchivedSlots(value.slot,coverage);
    return h('nav',{className:'history-adjacent','aria-label':'Previous and next block'},
      previous!==null?link((fromNode?'/block/':'/history/block/')+previous,`← Block ${numeric(previous)}`,{className:'history-adjacent-link',rel:'prev'}):h('span',{className:'history-adjacent-end'},previousState==='boundary'?'First block':'Previous block not available'),
      next!==null?link('/history/block/'+next,`Block ${numeric(next)} →`,{className:'history-adjacent-link',rel:'next'}):h('span',{className:'history-adjacent-end'},nextState==='boundary'?'Latest block':'Next block not available'));
  }

  // The program an instruction ran. The built-in one is named in words; its row of 1s stays in the link's title and the copy.
  // It carries every instruction on Mainnet, so it is the "System program" with its bubble only on a plain XRS
  // transfer, the one thing that bubble describes; under a contract call, a mint or a wrap it is the "Built-in program".
  function Program({value,type=null}) {
    if(!value)return null;
    if(value===SYSTEM_PROGRAM){
      const plain=PLAIN_TRANSFERS.includes(type);
      return h('span',{className:'history-identifier-row history-program'},
        plain?h('span',{className:'glossary-term'},link('/account/'+value,'System program',{title:value}),hint('system-program'))
          :link('/account/'+value,'Built-in program',{title:value}),
        h(CopyButton,{value,label:'Copy program address'}));
    }
    return h(Identifier,{value,to:'/account/'+value,compact:true,label:'Copy program address',tag:true});
  }

  // One step of a transaction. `told` is true when the sentence at the top of the page already says
  // who sent what to whom for this step, so only its name and program are shown and its values stay
  // in "Decoded fields".
  function Instruction({instruction,told=false,amountFor=null}) {
    const decoded=instruction?.decoded||{},facts=[];
    if(decoded.token_id)facts.push(['Token',h(Identifier,{value:decoded.token_id,to:'/token/'+decoded.token_id,label:'Copy token ID',tag:'token'})]);
    if(decoded.contract_id)facts.push(['Contract',h(Identifier,{value:decoded.contract_id,to:'/contract/'+decoded.contract_id,label:'Copy contract ID',tag:true})]);
    if(decoded.method)facts.push(['Method',h('code',{translate:'no'},decoded.method)]);
    const call=tradeCall(decoded);
    if(call){
      const buy=call.side==='buy';
      facts.push(['Signed input',tradeAmount(call.input,buy?'wXRS':call.token)]);
      if(call.minimum!==null)facts.push(['Minimum output',tradeAmount(call.minimum,buy?call.token:'wXRS')]);
    }
    if(!told){
      for(const side of ['from','to'])if(decoded[side])facts.push([side==='from'?'From':'To',h(Identifier,{value:decoded[side],to:'/account/'+decoded[side],compact:true,label:`Copy ${side} address`,tag:true})]);
      if(decoded.amount_raw)facts.push(['Amount',amountNode(instructionValue(decoded),amountFor)]);
    }
    return h('article',{className:'history-instruction'},
      h('div',{className:'history-instruction-heading'},h('div',null,h('span',null,`Instruction ${instruction.index+1}`),h('h3',null,instructionLabel(decoded))),
        h(Program,{value:instruction.program_id,type:decoded.type})),
      facts.length?h('dl',{className:'history-facts'},...facts.map(([label,value])=>details(label,value))):null,
      h('details',null,h('summary',null,'Decoded fields'),h('pre',null,JSON.stringify(decoded,null,2))));
  }

  // What the transaction changed, one row per recorded result.
  function Effects({effects,token=null,amountFor=null}) {
    const kind=effect=>{const label=instructionLabel({type:effect.tx_type});return label==='Unparsed instruction'?effect.tx_type||'—':label;};
    return h('div',{className:'history-table-wrap',tabIndex:0,role:'region','aria-label':'Transaction results'},h('table',{className:'history-table history-effects-table'},
      h('caption',{className:'sr-only'},'Results of this transaction'),h('thead',null,h('tr',null,heading('Type','transaction-type'),heading('From'),heading('To'),
        h('th',{key:'Amount',scope:'col',className:'history-number'},'Amount'),heading('Validation'))),
      h('tbody',null,...effects.map((effect,index)=>h('tr',{key:effect.receipt_id||index},h('td',{'data-label':'Type'},kind(effect)),
        h('td',{'data-label':'From'},effect.from?h(Identifier,{value:effect.from,to:'/account/'+effect.from,compact:true,label:'Copy sender address',tag:'inline'}):'—'),
        h('td',{'data-label':'To'},effect.to?h(Identifier,{value:effect.to,to:'/account/'+effect.to,compact:true,label:'Copy recipient address',tag:'inline'}):'—'),
        h('td',{'data-label':'Amount',className:'history-number'},amountNode(effectValue(effect,token),amountFor)),
        h('td',{'data-label':'Validation'},effect.validation==='wire_fields_match'?'Verified':'Not reported'))))));
  }

  function BlockTimeDetail({slot,known=null}) {
    const value=useBlockTime(slot,known),now=useNow();
    if(value===null)return h('span',{className:'activity-time is-missing'},`Block ${numeric(slot)} time is not available yet`);
    return h('time',{dateTime:isoTime(value),title:formatUTC(value)},`${formatDateTime(value)} (${relativeAge(value,now)})`);
  }

  // The block page's one plain sentence: when it was produced and what it holds, as one text.
  function BlockSentence({slot,known=null,count=null}) {
    const value=useBlockTime(slot,known),now=useNow(),n=Number.isSafeInteger(count)&&count>=0?count:null;
    if(value===null)return n===null?null:h('span',null,n===0?'This block holds no transactions.':n===1?'This block holds 1 transaction.':`This block holds ${numeric(n)} transactions.`);
    const when=`${formatDateTime(value)} (${relativeAge(value,now)})`;
    return h('time',{dateTime:isoTime(value),title:formatUTC(value)},n===null?`Produced on ${when}.`:n===0?`Produced on ${when}, with no transactions.`
      :n===1?`Produced on ${when}, with 1 transaction.`:`Produced on ${when}, with ${numeric(n)} transactions.`);
  }

  // One piece of the plain-language sentence: words stay words, and every address,
  // contract or token becomes a link to its own page, shortened the one way the site uses.
  function storyPart(part,index) {
    const value=typeof part?.value==='string'?part.value:'',id=SAFE_ID.test(value)?value:null;
    const linked=(to,text)=>h('span',{key:index,className:'tx-party'},link(to+id,text,{title:id,translate:'no'}),h(K.NameTag,{address:id,type:part.type==='token'?'token':null}));
    if(part.type==='address'&&id)return linked('/account/',shortIdentifier(id));
    if(part.type==='contract'&&id)return linked('/contract/',id.length>28?shortIdentifier(id):id);
    if(part.type==='token'&&id)return linked('/token/',id.length>28?shortIdentifier(id):id);
    if(part.type==='amount'&&part.tokens?.kind==='tokens'&&typeof part.units==='string'&&typeof part.token==='string'&&SAFE_ID.test(part.token)){
      return h('span',{key:index,className:'tx-amount'},h(TokenAmount,{units:part.units,token:part.token,value:part.tokens,strong:true}));
    }
    if(part.type==='amount'){
      const priced=part.native===true&&typeof part.raw==='string';
      return h('span',{key:index,className:'tx-amount'},h('strong',priced?{translate:'no'}:null,priced?nativeMark(h):null,shown(value)),priced?' ':null,priced?fiat(part.raw,{className:'fiat-secondary'}):null);
    }
    if(part.type==='note')return h('span',{key:index,className:'tx-note'},value);
    // Words already laid out in the reader's language are final; the page translator leaves them alone.
    return part.translated===true?h('span',{key:index,translate:'no'},value):value;
  }

  // A network fee is distinct from a swap fee and from the amount in an instruction.
  // Archived transactions generally omit it. Only look up a recent receipt, and never
  // combine records whose signature, slot or (when both report it) block hash differs.
  function TransactionFee({value,raw,checkFee}) {
    const read=record=>nodeRaw(record?.meta?.fee??record?.fee);
    const direct=read(raw),{signature,slot,block_hash}=value;
    const lookup=checkFee&&direct===null;
    const [receipt,setReceipt]=React.useState(null);
    React.useEffect(()=>{
      if(!lookup)return;
      let active=true;
      Promise.resolve().then(()=>api.transaction(signature,{optional:true})).then(found=>{
        if(!active)return;
        const same=found?.signature===signature&&found.block_slot===slot&&(!block_hash||!found.block_hash||found.block_hash===block_hash);
        setReceipt({fee:same?read(found):null});
      },()=>{if(active)setReceipt({fee:null});});
      return()=>{active=false;};
    },[lookup,signature,slot,block_hash]);
    const fee=direct??(lookup?receipt?.fee:null),amount=formatRawXrs(fee);
    return h('span',{className:'tx-fee'},h('span',null,'Fee'),' ',
      amount?h('span',{className:'tx-fee-amount'},h('bdi',{translate:'no'},shown(amount)),' ',fiat(fee,{className:'fiat-secondary'}))
        :h('span',null,lookup&&!receipt?'…':'Not reported'));
  }

  function useTransactionParts(row,amountFor) {
    // The sentence is laid out in the reader's language, so it is drawn again once that language has loaded.
    const language=attempt(()=>K.i18n,null),[,languageLoaded]=React.useState(0);
    attempt(()=>K.useMoney());
    React.useEffect(()=>{
      let showing=true;
      attempt(()=>{const ready=language?.ready;if(ready&&typeof ready.then==='function')ready.then(()=>{if(showing)languageLoaded(count=>count+1);},()=>{});});
      return()=>{showing=false;};
    },[language]);
    // "Sent" or "received" is a claim about execution. Until it is confirmed, show
    // the requested action, its input and the network's actual outcome instead.
    const said=attempt(()=>completed(row.status)&&typeof K.describeActivity==='function'?K.describeActivity(row,{t:K.t,...(amountFor?{amountFor}:{})}):null);
    return Array.isArray(said?.parts)?said.parts.filter(part=>part&&typeof part.value==='string'&&part.value):[];
  }

  /** What a transaction did, how it ended and when, in words a first-time reader can follow. */
  function TransactionStory({value,raw,row,parts,requested,amountFor,checkFee,compact}) {
    const done=completed(value.status);
    const note=!done&&attempt(()=>K.outcomeSentence(value.status));
    const contract=row.trade?.contract||(!done&&row.toKind==='contract'?row.to:null);
    const inBlock=Number.isSafeInteger(value.slot)&&value.slot>0;
    const headline=h('h2',{key:'action',className:'tx-headline'},
      contract?[h('span',{key:'type'},row.type),' · ',storyPart({type:'contract',value:contract},'contract')]:
      parts.length?parts.map(storyPart):h('span',null,transactionType(value)),
      requested?h('span',{className:'tx-requested'},' · ',amountNode(requested,amountFor)):null);
    const outcome=h('p',{key:'outcome',className:'tx-story-status'},statusBadge(value.status,true));
    return h('section',{className:'history-record-section tx-story'},
      // Keep keyboard order the same as reading order at both widths.
      h('div',{className:'tx-story-top'},compact?[outcome,headline]:[headline,outcome]),
      note?h('p',{className:'tx-story-note'},note):null,
      h('p',{className:'tx-when'},
        inBlock?h(BlockTimeDetail,{slot:value.slot,known:value.block_time_ms}):null,
        inBlock?link('/block/'+value.slot,`Block ${numeric(value.slot)}`):null,
        h(TransactionFee,{value,raw,checkFee,key:[value.signature,value.slot,value.block_hash].join(':')})));
  }

  // The closed box at the end of a record: the record exactly as stored, and the actions on it, named in words.
  const rawRecord=(title,value,{wire=null,live=null}={})=>{
    const json=JSON.stringify(value,null,2);
    return h('details',{className:'history-raw'},h('summary',null,title),
      h('div',{className:'history-raw-actions'},wire!==null&&h(CopyTextButton,{value:wire,label:'Copy signed wire'}),h(CopyTextButton,{value:json,label:'Copy raw record'}),
        live&&link(live,'Same block, read from the node',{className:'history-quiet-link'})),
      wire!==null&&h('pre',null,wire),h('pre',null,json));
  };

  // The body of one block or one transaction, under its RecordHeader. Each fact is said once.
  // `raw` is the record exactly as its source sent it; `fromNode` is true when that source is the live node.
  function record(kind,value,{livePath=null,raw=value,fromNode=false,checkFee=false,compact=false}={}) {
    if(kind==='block'){
      const count=Number.isSafeInteger(value.transaction_count)?value.transaction_count:Array.isArray(value.transactions)?value.transactions.length:null;
      const list=Array.isArray(value.transactions)?value.transactions:[];
      return h(React.Fragment,null,
        h('section',{className:'history-record-section block-summary'},
          h('p',{className:'block-sentence'},h(BlockSentence,{slot:value.slot,known:value.poh_timestamp,count})),
          h('dl',{className:'history-details'},
            details('Produced by',value.proposer?h(Identifier,{value:value.proposer,to:'/account/'+value.proposer,label:'Copy validator address',tag:true}):'—','proposer'),
            // Every block after the first has one before it; the node alone does not say its hash, so then the row is left out.
            value.previous_hash?details('Previous block hash',h(Identifier,{value:value.previous_hash,to:'/history/block/'+value.previous_hash,label:'Copy previous block hash'}))
              :value.slot===1?details('Previous block hash','First produced block'):null)),
        h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('h2',null,'Transactions')),
          list.length?h('ol',{className:'history-record-list'},...list.map((signature,index)=>h('li',{key:signature},h('span',null,String(index+1).padStart(2,'0')),
            h(Identifier,{value:signature,to:'/tx/'+signature,compact:true,label:'Copy transaction signature'})))):h('p',{className:'history-empty-inline'},'No transactions in this block.')),
        rawRecord(fromNode?'Raw node record':'Raw archive record',raw,{live:livePath?livePath+'?source=live':null}));
    }
    return h(TransactionRecord,{value,raw,fromNode,checkFee,compact,key:value.signature});
  }
  // The signed inputs remain available while the optional trade index catches up.
  // Key the component by transaction and input so navigation cannot reuse a result.
  function TradeDetails({request,call,status}) {
    const [state,setState]=React.useState({stage:request?'loading':'unavailable',result:null});
    const [attemptNo,setAttempt]=React.useState(0);
    const available=Boolean(request && typeof api?.indexedTrade==='function');
    React.useEffect(()=>{
      if(!available)return undefined;
      let active=true,next=null,budget=3,deadline;
      const controller=new AbortController();
      async function load(){
        let result=null;
        deadline=setTimeout(()=>controller.abort(),6000);
        try{result=await api.indexedTrade(request,controller.signal);}catch{/* Keep the signed call visible. */}
        clearTimeout(deadline);
        if(!active)return;
        setState({stage:result?'ready':'unavailable',result});
        if(!result?.final&&!controller.signal.aborted&&budget-- > 0)next=setTimeout(load,result?18000:6500);
      }
      load();
      return()=>{active=false;clearTimeout(next);clearTimeout(deadline);controller.abort();};
    },[available,attemptNo]);
    const {result}=state, buy=call.side==='buy';
    const pending=available&&state.stage==='loading';
    const ticker=result?.ticker||call.token, pay=buy?'wXRS':ticker, receive=buy?ticker:'wXRS';
    const failed=['failed','error','reverted','partial'].includes(status);
    const note=failed?'The call did not complete. The signed amount is shown for reference.':
      pending?'Checking the Launchpad trade record…':
      !result?'No matching trade result yet. The minimum is the signed limit.':
      result.final?'Matched to the final Launchpad trade by signature and block.':
      'The Launchpad trade is provisional. Its amounts can change until final.';
    const moneyLeg=(label,raw,symbol,token)=>h('div',{className:'coin-leg'},
      h('dt',null,label),h('dd',null,raw===null?(pending?'Checking…':'Unavailable'):
        h('bdi',{translate:'no'},mark(token),shown(tradeAmount(raw,symbol))),
        raw!==null&&token==='xrs_native'?fiat(raw,{className:'fiat-secondary'}):null));
    return h('section',{className:'history-record-section coin-trade','aria-label':'Coin trade details'},
      h('div',{className:'coin-trade-id'},
        h('h2',null,link('/token/'+call.token,result?.name?result.name+' ('+result.ticker+')':ticker,{translate:'no'})),
        result?h('span',{translate:'no'},call.token):null),
      h('dl',{className:'coin-flow'},
        moneyLeg(result?.final?'Paid':'Signed input',call.input,pay,buy?'xrs_native':call.token),
        h('div',{className:'coin-flow-arrow','aria-hidden':true},'→'),
        moneyLeg(result?.final?'Received':result?'Provisional output':'Trade output',result?.output??null,receive,buy?call.token:'xrs_native')),
      h('dl',{className:'coin-limits'},
        call.minimum!==null?details('Minimum output',h('bdi',{translate:'no'},shown(tradeAmount(call.minimum,receive)))):null,
        result?details(call.src==='pool'&&!buy?'Fee impact in wXRS':'Trading fee included',h('bdi',{translate:'no'},shown(tradeAmount(result.fee,'wXRS')))):null),
      h('div',{className:'coin-trade-status'},h('span',{role:'status'},note),
        available&&!pending&&!result?.final?h('button',{type:'button',className:'activity-inline-action',onClick:()=>{
          setState({stage:'loading',result:null});setAttempt(n=>n+1);
        }},'Refresh trade'):null));
  }

  // One transaction's body. The tokens it moves are read once, so its amounts are written as whole tokens.
  function TransactionRecord({value,raw,fromNode,checkFee,compact}) {
    value={...value,instructions:archiveInstructions(value)};
    const effects=Array.isArray(value.effects)?value.effects:Array.isArray(value.receipt_effects?.effects)?value.receipt_effects.effects:[];
    const summary=activityFromArchive(value),amount=transactionValue({...value,effects});
    const token=soleToken(value);
    const amountFor=useTokenAmounts((Array.isArray(value.instructions)?value.instructions:[]).map(ix=>tokenUnits(ix?.decoded)?.token).filter(Boolean));
    const instructions=Array.isArray(value.instructions)?value.instructions:[];
    // The sentence at the top names the sender, the amount and the recipient whenever the kit can write it.
    const parts=useTransactionParts(summary,amountFor),told=parts.length>0;
    const requested=!completed(value.status)&&!summary.trade&&instructions.length===1&&(summary.native||summary.units)
      ?instructionValue(firstDecoded(value)):null;
    const lone=told&&instructions.length===1&&(()=>{
      const decoded=instructions[0]?.decoded||{};
      return(!decoded.from||decoded.from===summary.from)&&(!decoded.to||decoded.to===summary.to)&&(!decoded.amount_raw||instructionAmount(decoded)===summary.amount);
    })();
    const sameResult=told&&effects.length===1&&instructions.length===1&&effects[0]?.tx_type===summary.kind
      &&effects[0].from===summary.from&&effects[0].to===summary.to&&effects[0].amount_raw===instructions[0]?.decoded?.amount_raw;
    return h(React.Fragment,null,
      h(TransactionStory,{value,raw,row:summary,parts,requested,amountFor,checkFee,compact}),
      summary.trade&&h(TradeDetails,{key:[value.signature,value.slot,summary.from,summary.trade.contract,summary.trade.side,summary.trade.input,summary.trade.minimum,value.status].join(':'),
        call:summary.trade,status:value.status,request:mainnet?tradeIdentity(value,summary.trade):null}),
      // The heading is the kind of transaction, with the bubble that explains that kind.
      h('section',{className:'history-record-section tx-participants'},h('div',{className:'history-section-heading'},h('h2',null,term(typeTerm(instructions[0]?.decoded?.type),transactionType(value)))),
        h('dl',{className:'history-details'},
          compact&&value.signature&&details('Signature',h('div',{className:'record-identity'},
            h('span',{className:'record-id',translate:'no'},value.signature),
            h(PK.CopyButton,{value:value.signature,label:'Copy transaction signature'})),'signature'),
          // The sentence shortens both sides; their full addresses, with a copy button each, are here.
          details('From',summary.from?h(Identifier,{value:summary.from,to:'/account/'+summary.from,label:'Copy sender address',tag:true}):'—'),
          details('To',summary.to?h(Identifier,{value:summary.to,to:(summary.toKind==='contract'?'/contract/':'/account/')+summary.to,label:'Copy recipient',tag:true}):'—'),
          !summary.trade&&((!told&&!requested)||effects.length>1)&&details('Amount',amountNode(amount,amountFor)),
          value.signer&&details('Signer',h(Identifier,{value:value.signer,to:'/account/'+value.signer,label:'Copy signer address',tag:true}),'signer'),
          details('Instructions',numeric(instructions.length),'instruction'))),
      effects.length>0&&h('details',{className:'history-record-section tx-disclosure tx-results',open:!sameResult},
        h('summary',null,h('h2',null,'Results')),h(Effects,{effects,token,amountFor})),
      h('details',{className:'history-record-section tx-disclosure tx-instructions',open:instructions.length>1},
        h('summary',null,h('h2',null,'Instructions')),
        ...instructions.map(instruction=>h(Instruction,{instruction,told:lone,amountFor,key:instruction.index}))),
      rawRecord(fromNode?'Raw node record':'Signed wire data and raw record',raw,{wire:!fromNode&&typeof value.wire_base64==='string'?value.wire_base64:null}));
  }

  const FIRST_PAGE=Object.freeze({cursor:null,offset:0,index:0});
  const phone=attempt(()=>page?.defaultView?.matchMedia('(max-width: 767px)'));
  function HistoryRoute({kind='blocks',Fallback=null}) {
    const location=useLocation(),key=kind+':'+location.pathname;
    const id=location.pathname.split('/').filter(Boolean).at(-1);
    const wantsLive=Boolean(Fallback)&&new URLSearchParams(location.search).get('source')==='live';
    const [pages,setPages]=React.useState({key,stack:[FIRST_PAGE],part:0}),[stored,setState]=React.useState({status:'loading'}),[retry,setRetry]=React.useState(0);
    // The last pages of the Blocks list are read block by block: `jump` is {index, tip}, the page and the tip it counts from.
    const [slotted,setSlotted]=React.useState({key:null,status:'idle'}),[restarted,setRestarted]=React.useState(null);
    const cache=React.useRef(new Map()),shown=React.useRef(null),returns=React.useRef(0),keep=useFocusKeeper();
    const isActivity=kind==='transactions'||kind==='address';
    const stack=pages.key===key?pages.stack:[FIRST_PAGE],part=pages.key===key?pages.part:0,cursor=stack.at(-1).cursor,cacheKey=key+':'+(cursor||'first');
    const jump=pages.key===key&&pages.jump?pages.jump:null,jumpKey=jump?`${key}:${jump.tip}:${jump.index}:${retry}`:null;
    const state=stored.key===cacheKey?stored:{status:'loading'};
    // One record can be on the live node, in the archive, or in both: the node keeps only its newest
    // records and the archive runs a little behind it. So before either view gives up, the other source
    // is asked, and a reader who opens a record gets it from whichever one has it.
    const isBlock=kind==='block',isTransaction=kind==='transaction',isRecord=isTransaction||isBlock&&/^\d+$/.test(id);
    // On a narrow screen, the full signature belongs with the other full IDs
    // after the outcome. Render it once, in the same order as its copy action.
    const [compact,setCompact]=React.useState(()=>Boolean(phone?.matches));
    React.useEffect(()=>{
      if(!isTransaction||!phone?.addEventListener)return;
      const resize=()=>setCompact(phone.matches);
      resize();
      phone.addEventListener('change',resize);
      return()=>phone.removeEventListener('change',resize);
    },[isTransaction]);
    const canAsk=Boolean(Fallback)&&mainnet&&isRecord&&typeof(kind==='transaction'?api?.transaction:api?.block)==='function';
    const [asked,setAsked]=React.useState({key:null,held:null,value:null}),askKey=key+':'+retry;
    // true: the node has it. false: the node answered that it does not. 'unknown': it could not be asked. null: asking.
    const held=asked.key===askKey?asked.held:null;
    const live=wantsLive&&!(canAsk&&held===false);
    // The archive has no such record yet, or cannot be asked right now: either way the node may still hold it.
    const missing=!live&&state.status==='error'&&(state.error?.code==='NOT_INDEXED'||state.error?.code==='UNAVAILABLE');
    const asking=canAsk&&(wantsLive||missing);
    React.useEffect(()=>{
      if(!asking)return undefined;
      let active=true;
      const settle=(held,value=null)=>{if(active)setAsked({key:askKey,held,value});};
      Promise.resolve().then(()=>kind==='transaction'?api.transaction(id,{optional:true}):api.block(Number(id),{optional:true}))
        .then(value=>settle(Boolean(value),value),error=>settle(notHeld(error)?false:'unknown'));
      return()=>{active=false;};
    },[askKey,asking]);
    const settled=value=>{
      // A later page of a list whose snapshot has since been replaced cannot be read again: the list starts over from its newest page.
      if(value.status==='error'&&value.error?.code==='EXPIRED'&&cursor){cache.current.clear();setRestarted(key);setPages({key,stack:[FIRST_PAGE],part:0});return;}
      const tagged={...value,key:cacheKey};
      if(value.status==='ready'){cache.current.set(cacheKey,tagged);while(cache.current.size>MAX_CACHED_PAGES)cache.current.delete(cache.current.keys().next().value);}
      setState(tagged);
    };
    React.useEffect(()=>{
      if(client.network!=='mainnet'||live||isActivity)return;
      if(cache.current.has(cacheKey)){
        const cached=cache.current.get(cacheKey);cache.current.delete(cacheKey);cache.current.set(cacheKey,cached);setState(cached);return;
      }
      setState({status:'loading',key:cacheKey});
      return loadHistoryRoute(client,{kind,id,cursor},settled);
    },[key,cursor,live,retry]);
    React.useEffect(()=>{
      if(!jumpKey)return undefined;
      const slots=blockPageSlots({tip:jump.tip,coverage:jump.coverage,index:jump.index});
      if(!slots){setSlotted({key:jumpKey,status:'error'});return undefined;}
      let active=true;setSlotted({key:jumpKey,status:'loading'});
      readBlockSlots(client,slots,{gapMs:slotReadGapMs,active:()=>active})
        .then(rows=>{if(active)setSlotted(rows.length===slots.length?{key:jumpKey,status:'ready',rows}:{key:jumpKey,status:'error'});},()=>{if(active)setSlotted({key:jumpKey,status:'error'});});
      return()=>{active=false;};
    },[jumpKey]);
    // A list of blocks that could not be read comes back by itself, like Transactions: asked about once a minute, only
    // while somebody looks, with the message and its button in place until there is something to show.
    const listFailed=mainnet&&!isActivity&&!isBlock&&!isTransaction&&state.status==='error',slotsFailed=Boolean(jumpKey)&&slotted.key===jumpKey&&slotted.status==='error';
    React.useEffect(()=>{
      if(!jump)returns.current=0;
      if(!listFailed&&!slotsFailed)return undefined;
      let active=true,running=false,ticks=0,stop=null;
      // The last pages take 25 reads each: when the archive gives one of their blocks and the page fails all the same, they wait longer and longer.
      const every=slotsFailed?3*2**Math.min(returns.current,5):3;
      const timer=setInterval(async()=>{
        if(running||globalThis.document?.hidden)return;
        if(++ticks%every!==0)return;
        running=true;
        try{
          if(slotsFailed){
            const slot=blockPageSlots({tip:jump.tip,coverage:jump.coverage,index:jump.index})?.[0];
            if(slot===undefined||(await client.record('block',slot))?.data?.slot!==slot||!active)return;
            returns.current++;keep();setRetry(value=>value+1);
          }else await new Promise(resolve=>{
            stop=loadHistoryRoute(client,{kind,id,cursor},value=>{
              resolve();
              if(value.status==='ready'||value.error?.code==='EXPIRED'){keep();settled(value);}
            });
          });
        }catch{/* The message stays; the next turn asks again. */}
        finally{running=false;}
      },REFRESH_MS);
      timer?.unref?.();
      return()=>{active=false;clearInterval(timer);stop?.();};
    },[cacheKey,listFailed,slotsFailed,jumpKey]);
    // A record page is named after its record ("Block 186,363", "Transaction 2DbuhM…X2Moqz"); the header gives the browser tab the same name.
    // The node's own answer, in the archive's shape, for a record the node holds and the archive may not yet.
    const fromNode=held===true?recordFromNode(kind,asked.value):null;
    const archived=(isBlock||isTransaction)&&state.status==='ready'?state.response?.data||null:null;
    const loaded=archived||(live||missing?fromNode:null);
    const shortSlot=/^\d{1,15}$/.test(id)?Number(id):null;
    const recordTitle=isTransaction?`Transaction ${shortIdentifier(loaded?.signature||id)}`
      :isBlock?(Number.isSafeInteger(loaded?.slot)?`Block ${numeric(loaded.slot)}`:shortSlot!==null?`Block ${numeric(shortSlot)}`:'Block'):null;
    // On the page the shortened signature stays in one piece: a phone breaks the line before it, never inside it.
    const headingTitle=isTransaction&&recordTitle?recordTitle.replace('…','\u2060…\u2060'):recordTitle;
    const recordTop=(value,fromLive=false,coverage=null)=>{
      const recordId=isBlock?value?.hash||(shortSlot===null?id:null):compact&&value?.signature?null:value?.signature||id;
      return h(PK.RecordHeader,{back:isBlock?{to:'/history/blocks',label:'Back to Blocks'}:{to:'/transactions',label:'Back to Transactions'},icon:isBlock?'block':'transaction',
        title:headingTitle,id:recordId,copyLabel:isBlock?'Copy block hash':'Copy transaction signature',tag:recordId?hint(isBlock?'hash':'signature'):null,
        aside:isBlock&&value?h(AdjacentBlocks,{value,coverage,fromNode:fromLive}):null});
    };
    // A record the node holds and the archive does not yet is drawn like any other, from the node's answer.
    const nodePage=()=>h('main',{className:'history-view'},recordTop(fromNode,true),record(kind,fromNode,{raw:asked.value,fromNode:true,compact}));
    if(live){
      // While the node is being asked, the page waits rather than showing a view that may have nothing to show.
      if(canAsk&&held===null)return h('main',{className:'history-view','aria-busy':true},
        h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),h('span',null,loadingText[kind]||loadingText.blocks)));
      return fromNode?nodePage():h(Fallback);
    }
    if(isActivity&&(mainnet||api)){
      return h('main',{className:'history-view'},
        kind==='address'
          ?h(PK.RecordHeader,{back:{to:'/balances',label:'Back to Wallets'},icon:'wallet',title:'Wallet transactions',id,copyLabel:'Copy address',
            aside:link('/account/'+id,'Balance and wallet details',{className:'history-quiet-link'})})
          :h(PK.PageHeader,{title:'Transactions',hint:'transaction',lede:'Every transaction on Xeris, newest first.'}),
        h(ActivityPanel,{key:kind+':'+id,address:kind==='address'?id:null,summary:kind==='address'}));
    }
    if(client.network!=='mainnet')return Fallback?h(Fallback):h('main',{className:'history-view'},h('h1',null,'Historical archive'),h('p',null,'The archive covers Mainnet. Choose Mainnet to browse its full history.'));
    // From here on the page is a Mainnet archive page: the block list, one block or one transaction.
    const response=state.response,isList=!isBlock&&!isTransaction;
    // The node's copy of a block is offered only while the node can still hold it.
    const tipSlot=response?.coverage?.tip?.slot;
    const recent=Number.isSafeInteger(archived?.slot)&&Number.isSafeInteger(tipSlot)&&tipSlot>=archived.slot&&tipSlot-archived.slot<LIVE_BLOCK_WINDOW;
    const livePath=isBlock&&recent?'/block/'+archived.slot:null;
    const checkFee=isTransaction&&recent&&canAsk&&!wantsLive;
    // Too new for the archive, but the live node has it: the node's answer fills the same page until the archive catches up.
    if(missing&&canAsk&&held===true)return fromNode?nodePage():h(Fallback);
    const waiting=state.status==='loading'||missing&&canAsk&&held===null;
    if(state.status==='unavailable'&&Fallback)return h(React.Fragment,null,
      h('aside',{className:'history-fallback',role:'status'},h('strong',null,'History is updating. '),'Recent network activity remains visible.'),h(Fallback));
    // The top of the page: a list's title with its bubble and one sentence, or a record's way back, name and full identifier.
    const top=isList?h(PK.PageHeader,{title:'Blocks',hint:'block',lede:'Each block is a batch of transactions added to the chain, newest first.'})
      :recordTop(archived,false,response?.coverage);
    // Each archive page of up to 100 blocks is shown 25 at a time, the same as Transactions. `busy` draws a
    // page that is being replaced: its rows stay, and its pager keeps its place but cannot be used.
    const listBody=(response,stack,part,busy)=>{
      const total=Number.isSafeInteger(response.coverage?.counts?.blocks)?response.coverage.counts.blocks:null;
      const at=blockPageWindow({stack,part,rows:response.data.length,cursor:response.cursor,total});
      // The archive hands out pages only from the newest end. Its blocks are numbered 1 to its tip with no gap,
      // so the last page (and each one before it, from there) is read block by block from those numbers.
      const tip=Number.isSafeInteger(response.snapshot_tip?.slot)?response.snapshot_tip.slot:response.coverage?.tip?.slot;
      const reachable=Boolean(jump)||blockPageSlots({tip,coverage:response.coverage,index:0})!==null;
      const pageCount=jump?Math.ceil(jump.tip/BLOCK_PAGE_SIZE):reachable?Math.ceil(tip/BLOCK_PAGE_SIZE):at.pageCount;
      const toSlots=index=>setPages({key,stack:[FIRST_PAGE],part:0,jump:{index,tip:jump?.tip??tip,coverage:jump?.coverage??response.coverage}});
      const go=target=>{
        // The pressed button may be gone when the page has drawn again (a failed read replaces the list): focus is handed on.
        keep();if(restarted)setRestarted(null);
        if(target<=0)return setPages({key,stack:[FIRST_PAGE],part:0});
        if(jump)return toSlots(Math.min(target,pageCount-1));
        if(reachable&&target>=pageCount-1)return toSlots(pageCount-1);
        if(target<at.index)return at.part>0?setPages({key,stack,part:at.part-1}):setPages({key,stack:stack.slice(0,-1),part:-1});
        if(at.end<response.data.length)return setPages({key,stack,part:at.part+1});
        if(response.cursor)return setPages({key,stack:[...stack,{cursor:response.cursor,offset:(stack.at(-1).offset||0)+response.data.length,index:at.index+1}],part:0});
        return undefined;
      };
      const read=jump?(slotted.key===jumpKey?slotted:{status:'loading'}):null,reading=Boolean(read&&read.status==='loading');
      const rows=jump?read.rows||[]:response.data.slice(at.start,at.end);
      const index=jump?jump.index:at.index,first=jump?jump.index*BLOCK_PAGE_SIZE+1:at.first,last=jump?first+rows.length-1:at.last;
      const hasNext=jump?jump.index<pageCount-1:at.hasNext;
      const pager=index>0||hasNext?pagerNav({label:'Block pages',index,pageCount,hasNext,busy:busy||reading,go,jumpLast:reachable||Boolean(jump)}):null;
      const shownTotal=jump?jump.tip:reachable?tip:total;
      const range=!rows.length?'':shownTotal!==null?`Showing ${numeric(first)}–${numeric(last)} of ${numeric(shownTotal)} blocks`:`Showing ${numeric(first)}–${numeric(last)} blocks`;
      const list=reading?h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),h('span',null,loadingText.blocks))
        :read&&read.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,'History is updating'),h('p',null,'Please try again in a moment.'),
          h('button',{type:'button',onClick:()=>{keep();setRetry(value=>value+1);}},'Try again'))
        :rows.length?h('div',{className:busy?'activity-refreshing':null},blockTable(rows)):h('section',{className:'history-state'},h('h2',null,'No blocks on this page'));
      return h(React.Fragment,null,
        range&&h('div',{className:'activity-toolbar'},h('p',{className:'activity-range',role:'status'},busy?loadingText.blocks:range)),
        // Said once, after a later page could no longer be read and the list went back to its start.
        restarted===key&&!busy&&!jump?h('p',{className:'activity-scope',role:'status'},'New blocks arrived while this list was open, so it starts again from the newest block.'):null,
        pager,list,rows.length?pager:null,
        // How much of the chain the archive holds is said once, at the end of the list.
        Coverage({value:response.coverage,snapshot:response.snapshot_tip}));
    };
    let body=null;
    if(!waiting&&state.status==='ready'&&isList){shown.current={key,response,stack,part};body=listBody(response,stack,part,false);}
    // While another page of the same list loads, the page before it stays on screen, so the pressed button
    // keeps its place and its focus, and the page does not jump.
    const kept=waiting&&isList&&shown.current?.key===key&&shown.current.response.data.length?shown.current:null;
    return h('main',{className:'history-view','aria-busy':waiting},
      top,
      kept?listBody(kept.response,kept.stack,kept.part,true):
      waiting?h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),h('span',null,loadingText[kind]||loadingText.blocks)):
      state.status==='unavailable'?h('section',{className:'history-state',role:'status'},h('h2',null,'History is updating'),h('p',null,'Recent activity is on the overview.'),link('/','Open overview',{className:'history-primary-action'})):
      state.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,state.error.code==='NOT_INDEXED'?'Not found':'History is updating'),
        h('p',null,state.error.code==='NOT_INDEXED'?'Check that the number, hash or signature is complete and that you are on the right network.':'Please try again in a moment.'),
        h('button',{type:'button',onClick:()=>{keep();cache.current.clear();if(state.error?.code==='EXPIRED')setPages({key,stack:[FIRST_PAGE],part:0});setRetry(value=>value+1);}},'Try again')):
      isList?body:record(kind,response.data,{livePath,checkFee,compact}));
  }
  // The wallet's charts are their own module, fetched the first time a reader opens them, so
  // the list never waits for them and keeps working when they cannot be loaded.
  let walletCharts=null;
  const loadWalletCharts=()=>walletCharts||(walletCharts=Promise.resolve().then(()=>importModule('./wallet-views.mjs')).then(module=>{
    if(typeof module?.createWalletViews!=='function')throw new Error('The charts module is not usable');
    return module.createWalletViews(React,{kit:K,link,collect:collectActivity,times,api,history:client,network:client.network,
      feedFor:address=>createActivityFeed({api,history:client,address,pageSize:100})});
  }).catch(error=>{walletCharts=null;throw error;}));
  // A chart that fails while drawing takes only the charts with it, never the page.
  const ChartsBoundary=typeof React.Component==='function'?class extends React.Component{
    constructor(props){super(props);this.state={failed:false};}
    static getDerivedStateFromError(){return{failed:true};}
    render(){return this.state.failed?this.props.fallback:this.props.children;}
  }:null;
  function WalletChartsView({address}) {
    const [state,setState]=React.useState({status:'loading'}),[turn,setTurn]=React.useState(0);
    React.useEffect(()=>{
      let active=true;setState({status:'loading'});
      loadWalletCharts().then(views=>{if(active)setState({status:'ready',views});},()=>{if(active)setState({status:'error'});});
      return()=>{active=false;};
    },[turn]);
    const failed=h('section',{className:'history-state',role:'alert'},h('p',null,'Charts could not be loaded.'),
      h('button',{type:'button',onClick:()=>setTurn(value=>value+1)},'Try again'));
    if(state.status==='error')return failed;
    if(state.status!=='ready')return h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),h('span',null,'Loading charts…'));
    const drawn=h(state.views.WalletCharts,{key:address,address});
    return ChartsBoundary?h(ChartsBoundary,{key:address+':'+turn,fallback:failed},drawn):drawn;
  }
  // A wallet's tokens, from the same module as the charts. It is fetched only once the archive has shown that
  // it serves token routes, so while the archive has no token tables the page loads nothing more and says nothing new.
  function WalletTokensView({address,onAvailable}) {
    const [views,setViews]=React.useState(null);
    React.useEffect(()=>{
      let active=true;
      Promise.resolve().then(()=>typeof client.tokenRoutesAvailable==='function'?client.tokenRoutesAvailable():false)
        .then(ready=>ready?loadWalletCharts():null).then(found=>{if(active&&found?.WalletTokens)setViews(found);},()=>{});
      return()=>{active=false;};
    },[]);
    if(!views)return null;
    const drawn=h(views.WalletTokens,{key:address,address,onAvailable});
    return ChartsBoundary?h(ChartsBoundary,{key:address,fallback:null},drawn):drawn;
  }
  // The chosen view is kept in the address, so a link or a reload opens the same one. The
  // address is rewritten in place: nothing is loaded again, and Back still leaves the wallet.
  function rememberView(view) {
    attempt(()=>{
      const page=globalThis.location,past=globalThis.history;
      if(typeof page?.href!=='string'||typeof past?.replaceState!=='function')return null;
      const url=new URL(page.href);
      if(view==='charts'||view==='tokens')url.searchParams.set('view',view);else url.searchParams.delete('view');
      past.replaceState(past.state??null,'',url.pathname+url.search+url.hash);
      return null;
    });
  }
  const WALLET_VIEWS=[['list','List'],['charts','Charts']];
  // Keep tokens one tap away from the balance, even with many pages of transactions.
  // A wallet with no token records keeps the simple List / Charts choice. Both panes
  // stay mounted when switching to tokens so filters, pages and reads are preserved.
  HistoryRoute.AccountActivity=function AccountActivity({address}) {
    const location=useLocation();
    const asked=()=>{
      const view=mainnet&&attempt(()=>new URLSearchParams(location?.search||'').get('view'));
      return view==='charts'||view==='tokens'?view:'list';
    };
    const [chosen,setChosen]=React.useState({address,view:asked()}),[listed,setListed]=React.useState({address,count:null});
    const [tokensFor,setTokensFor]=React.useState(null);
    const tokens=mainnet&&tokensFor===address;
    const requested=chosen.address===address?chosen.view:asked();
    const view=requested==='tokens'&&!tokens?'list':requested;
    const choose=next=>{if(next===view)return;setChosen({address,view:next});rememberView(next);};
    // A wallet with nothing to list has nothing to chart, so the switch waits for the first transaction.
    const charts=mainnet&&(view==='charts'||listed.address===address&&listed.count>0);
    const choices=tokens?[['list','Transactions'],['tokens','Tokens'],...(charts?[WALLET_VIEWS[1]]:[])]:WALLET_VIEWS;
    return h('section',{className:'history-view activity-embedded wallet-activity','aria-label':tokens?'Wallet':'Transactions for this wallet'},
      h('div',{className:'history-section-heading'+(tokens?' has-tokens':'')},
        !tokens&&h('h2',null,'Transactions'),
        (charts||tokens)&&h('div',{className:'wallet-view-switch',role:'group','aria-label':'View'},
          ...choices.map(([value,label])=>h('button',{key:value,type:'button',className:'wallet-view-choice',
            'aria-pressed':view===value,onClick:()=>choose(value)},label)))),
      h('div',{hidden:view==='tokens'},
        tokens&&h('h2',{className:'sr-only'},view==='charts'?'Charts':'Transactions'),
        view==='charts'?h(WalletChartsView,{key:address,address})
          :h(ActivityPanel,{key:address,address,summary:true,onCount:count=>setListed(previous=>previous.address===address&&previous.count===count?previous:{address,count})})),
      mainnet&&h('div',{hidden:view!=='tokens'},h(WalletTokensView,{key:address,address,onAvailable:setTokensFor})));
  };
  // Fetch the optional volume card only when Mainnet's dashboard is open.
  // Neither the block list nor a transaction page waits on a market request.
  HistoryRoute.EcosystemVolume=function EcosystemVolume() {
    const [View,setView]=React.useState(null),[attempts,retry]=React.useState(0);
    React.useEffect(()=>{
      let active=true;
      importModule('./ecosystem-views.mjs').then(module=>{
        if(active)setView(()=>module.createEcosystemView(React,{kit:K,Link}));
      }).catch(()=>{if(active)setView(false);});
      return ()=>{active=false;};
    },[attempts]);
    // On a phone the chart has its own selector. A missing optional module
    // should leave that selection with an explanation and a way to retry.
    if(View===false)return h('section',{className:'home-panel eco-stage'},
      h('h2',null,'Ecosystem volume'),h('span',{role:'status'},'Not available right now'),
      h('button',{type:'button',onClick:()=>{setView(null);retry(n=>n+1);}},'Try again'));
    return View?h(View):h('div',{className:'home-panel eco-stage','aria-hidden':true});
  };
  // Dashboard card: the newest transactions on the network, each with its time.
  HistoryRoute.RecentActivity=function RecentActivity({limit=6}) {
    const [build,setBuild]=React.useState(0),returns=React.useRef(0);
    const feed=React.useMemo(()=>createActivityFeed({api,history:client,pageSize:ACTIVITY_PAGE_SIZE}),[build]);
    const [state,setState]=React.useState({status:'loading',rows:[]}),[,setVersion]=React.useState(0),now=useNow(10_000);
    React.useEffect(()=>{
      let active=true,running=false,shown=[],ticks=0,last=null;
      const show=async()=>{
        const page=await feed.page(0),rows=page.rows.slice(0,limit);
        if(!active)return;
        last=page;if(page.mode==='archive')returns.current=0;
        shown=rows;
        setState({...page,status:'ready',rows});
        for(const row of rows)if(row.timestamp!==null)times.remember(row.slot,row.timestamp);
        await times.resolve(rows.map(row=>row.slot),{active:()=>active});
        if(active)setVersion(value=>value+1);
      };
      show().catch(()=>{if(active)setState(value=>value.status==='ready'?value:{status:'error',rows:[]});});
      const timer=setInterval(async()=>{
        if(running||globalThis.document?.hidden)return;
        running=true;ticks++;
        try{
          // Like the wallet list, a card that fell back to the live node returns to the archive by itself;
          // its rows stay on screen until the new list arrives.
          const every=last?.archiveReady?3*2**Math.min(returns.current,5):3;
          if(last?.mode==='live'&&mainnet&&ticks%every===0&&(await client.readiness()).ready){
            if(active){if(last.archiveReady)returns.current++;setBuild(value=>value+1);}
            return;
          }
          if(!last||await feed.refresh())await show();
          else if(shown.some(row=>row.timestamp===null&&times.get(row.slot)===null)){await times.resolve(shown.map(row=>row.slot),{active:()=>active});if(active)setVersion(value=>value+1);}
        }catch{/* keep the visible rows */}finally{running=false;}
      },REFRESH_MS);
      return()=>{active=false;clearInterval(timer);};
    },[feed]);
    const amountFor=useTokenAmounts(tokenIdsOf(state.rows));
    if(state.status==='loading')return h('div',{className:'view-loading',role:'status'},spinner(),h('span',null,'Loading recent activity…'));
    const updating=state.status==='error'||state.gap||state.stale||state.mode==='live'&&mainnet;
    if(!state.rows.length)return h('p',{className:'recent-empty',...(updating?{role:'status','aria-live':'polite'}:{})},updating?'Updating history…':'No transactions recorded yet.');
    // A participant is independently navigable. An unexpected contract name
    // from an archive still reads as text, never as part of a route.
    const party=(id,kind)=>{
      if(!id)return null;
      const label=shortIdentifier(id),props={title:id,className:'recent-party',translate:'no'};
      return SAFE_ID.test(id)?link((kind==='contract'?'/contract/':'/account/')+id,label,props):h('bdi',props,label);
    };
    return h(React.Fragment,null,updating&&h('p',{className:'activity-source',role:'status','aria-live':'polite'},'Updating history…'),
      h('div',{className:'recent-columns','aria-hidden':'true'},h('span',null,'Transaction'),h('span',null,'Value'),h('span',null,'Time')),
      h('ol',{className:'recent-activity'},...state.rows.map(row=>{
        const value=row.timestamp??times.get(row.slot),priced=row.native===true&&typeof row.amountRaw==='string';
        const native=(row.native||row.trade?.side==='buy')&&/^([\d,.]+) (w?XRS)$/.exec(row.amount);
        const single=['stake','unstake'].includes(row.kind);
        const sender=party(row.from||(single?row.to:null)),recipient=single?null:party(row.to,row.toKind);
        return h('li',{key:row.signature},
          h('div',{className:'recent-summary'},
            h('span',{className:'recent-id'},
              link('/tx/'+row.signature,shortIdentifier(row.signature),{title:row.signature,className:'recent-signature',translate:'no'}),
              h('span',{className:'recent-type'},h('span',null,row.type),!completed(row.status)&&statusBadge(row.status))),
            (sender||recipient)&&h('span',{className:'recent-route'},
              sender&&h('span',{className:'home-sr'},single?'Wallet':'From'),sender,
              sender&&recipient?h('span',{className:'recent-arrow','aria-hidden':'true'},'→'):null,
              recipient&&h('span',{className:'home-sr'},'To'),recipient)),
          h('div',{className:'recent-value'},
            priced?fiat(row.amountRaw,{compact:true,className:'recent-fiat'}):null,
            typeof row.units==='string'&&typeof row.token==='string'
              ?h(TokenAmount,{units:row.units,token:row.token,value:amountFor?.(row.units,row.token)??null,compact:true,strong:true,recent:true})
              :native?recentFigure(native[1],native[2],amountMark(row))
              :h('strong',row.native&&row.amount!=='—'?{translate:'no'}:null,amountMark(row),shown(row.amount))),
          h('span',{className:'recent-meta'},value!==null
            ?h('time',{dateTime:isoTime(value),title:formatDateTime(value)+' · '+formatUTC(value)},relativeAge(value,now))
            :h('span',null,`Block ${numeric(row.slot)}`)));
      })));
  };
  HistoryRoute.blockTimes=times;
  return HistoryRoute;
}

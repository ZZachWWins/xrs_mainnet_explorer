import {transactionStatus} from './view-loaders.mjs';
import {shortIdentifier, formatRawXrs, instructionLabel, instructionAmount, activityFromArchive, createActivityFeed} from './activity.mjs';
import {formatDateTime, formatUTC, isoTime, relativeAge, timestampMs, createBlockTimes} from './chain-time.mjs';
import {fallbackKit} from './experience.mjs';
export {shortIdentifier, formatRawXrs, instructionLabel, instructionAmount};

const MAX_CACHED_PAGES=20;
const ACTIVITY_PAGE_SIZE=25;
const REFRESH_MS=20_000;
const TIME_RETRIES=4,TIME_RETRY_MS=21_000;
// A download or a filter walks the whole history once. The archive is walked in full up
// to this many rows; the live node is asked for far fewer, and slowly.
export const EXPORT_ROW_CAP=5000;
const LIVE_ROW_CAP=1000,LIVE_PAGE_PAUSE_MS=150,EXPORT_TIME_SLOTS=400,EXPORT_TIME_BUDGET_MS=30_000;
const RAW_AMOUNT=/^(?:0|[1-9]\d{0,19})$/,SAFE_ID=/^[A-Za-z0-9_-]{1,128}$/;
const NATIVE_INSTRUCTIONS=['native_transfer','wrap_xrs','unwrap_xrs','stake','unstake'],NATIVE_EFFECTS=['native_transfer','stake','unstake'];
const OUTCOME_HELP={confirmed:'outcome-confirmed',included:'outcome-included',failed:'outcome-failed',partial:'outcome-partial',success:'outcome-success'};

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

export function loadHistoryRoute(client, {kind, id, cursor}, emit) {
  let active=true;
  Promise.resolve().then(()=>client.readiness()).then(async gate=>{
    if(!active)return;
    if(!gate.ready){emit({status:'unavailable',gate});return;}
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
  'estimated_value_at_current_price','value_currency','outcome','token']);
const DIRECTION_WORDS={in:'received',out:'sent',self:'self'};
// A byte-order mark at the start of the file tells a spreadsheet the text is UTF-8.
const UTF8_MARK=String.fromCharCode(0xFEFF);

/**
 * The rows of a transaction list as CSV text. `timeFor(row)` gives a block time in
 * milliseconds (or null) and `money` is the optional value store. A value is written
 * only for an exact XRS amount and only when a price exists; it is today's estimate,
 * as the column name says. Token amounts stay in raw units and are never given a value.
 */
export function activityCsv(rows,{timeFor=row=>row?.timestamp??null,money=null}={}) {
  const lines=[CSV_COLUMNS.map(csvCell).join(',')];
  for(const row of Array.isArray(rows)?rows:[]){
    if(!row||typeof row!=='object')continue;
    const xrs=row.native===true?exactXrs(row.amountRaw):null;
    const units=xrs===null&&typeof row.amount==='string'?/^(\d{1,20}) raw units$/.exec(row.amount):null;
    let worth=null,time=null;
    if(xrs!==null&&money){try{worth=money.value(row.amountRaw);}catch{worth=null;}}
    try{time=isoTime(timeFor(row));}catch{time=null;}
    const priced=typeof worth?.text==='string'&&worth.text!==''&&typeof worth.code==='string';
    lines.push([row.signature,Number.isSafeInteger(row.slot)?row.slot:'',time||'',row.type,DIRECTION_WORDS[row.direction]||'',row.from,row.to,
      xrs??(units?units[1]:''),xrs!==null?'XRS':units?'raw units':'',priced?worth.text:'',priced?worth.code:'',
      transactionStatus(row.status).label,row.token].map(csvCell).join(','));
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

export function createHistoryViews(React,Link,useLocation,client,{api=null,blockTimes=null,kit=null}={}) {
  const h=React.createElement;
  // The experience kit adds values in the reader's currency, glossary help and name tags.
  // Each piece renders nothing when its feature is missing, so every view reads the same without it.
  const K=kit||fallbackKit();
  const attempt=(run,fallback=null)=>{try{return run()??fallback;}catch{return fallback;}};
  const hint=id=>id?h(K.Hint,{id}):null;
  // An estimated value. It always carries the "≈" itself, whatever the kit's own default is.
  const fiat=(raw,props={})=>h(K.Fiat,{raw,prefix:'≈ ',...props});
  const mainnet=client.network==='mainnet';
  // A second line is kept for the value only where one is expected, so a row never grows when the price arrives.
  const expectsValue=Boolean(K.money)&&mainnet;
  // Archive first: it holds every block. The live node answers for blocks newer than the archive tip.
  const times=blockTimes||createBlockTimes({readers:[
    async slot=>client.network==='mainnet'?(await client.record('block',slot)).data.poh_timestamp:null,
    async slot=>api?(await api.block(slot,{optional:true}))?.poh_timestamp:null]});
  const titles={blocks:'Verified block history',transactions:'Verified transaction history',block:'Block details',transaction:'Transaction details',address:'Address activity'};
  const loadingTitles={...titles,address:'Address history'};
  const link=(to,text,props={})=>h(Link,{to,...props},text);
  const duration=value=>value==null?'—':value<60_000?'Less than a minute old':value<3_600_000?`${Math.floor(value/60_000)} minutes old`:value<86_400_000?`${Math.floor(value/3_600_000)} hours old`:`${Math.floor(value/86_400_000)} days old`;
  const numeric=value=>Number.isSafeInteger(value)?value.toLocaleString():'—';
  // Each sentence is its own element, so each can be translated on its own.
  const sentences=(...parts)=>parts.filter(Boolean).flatMap((text,index)=>[index?' ':null,h('span',{key:index},text)]).filter(Boolean);
  const spinner=()=>h('span',{className:'loading-circle','aria-hidden':'true'});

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

  // `tag` adds the name tag of a known address (validator, system program, pool): under it, or beside it in a table row.
  function Identifier({value,to=null,compact=false,label='Copy',leading=12,trailing=10,tag=false}) {
    const shown=compact?shortIdentifier(value,leading,trailing):String(value??'—');
    const content=to?link(to,shown,{title:String(value),translate:'no'}):h('code',{title:String(value),translate:'no'},shown);
    const row=h('span',{className:`history-identifier-row${compact?' is-compact':''}`},content,h(CopyButton,{value,label}));
    return tag?h('span',{className:'history-identifier-stack'+(tag==='inline'?' is-inline':'')},row,h(K.NameTag,{address:value})):row;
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

  // Says once, where estimates are shown, which price they use. Nothing is rendered without a price.
  function ValueNote({text}) {
    const money=K.useMoney();
    if(!attempt(()=>money?.snapshot?.().available===true,false))return null;
    return h('p',{className:'fiat-note'},h('span',null,text),hint('fiat-value'));
  }

  // Help for the ≈ figure, shown only while there is a figure to explain.
  function ValueHint() {
    const money=K.useMoney();
    return attempt(()=>money?.snapshot?.().available===true,false)?hint('fiat-value'):null;
  }

  function Coverage({value}) {
    if(!value)return null;
    return h('section',{className:'history-coverage','aria-label':'Archive coverage'},
      h('div',{className:'history-coverage-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'VERIFIED ARCHIVE COVERAGE',hint('archive-coverage')),
        h('h2',null,`Blocks ${numeric(value.indexed_from)}–${numeric(value.tip?.slot)}`)),
        h('span',{className:`history-status${value.stale?' is-delayed':' is-confirmed'}`},value.stale?'Updating':'Snapshot verified')),
      h('p',{className:'sr-only'},`Indexed blocks ${numeric(value.indexed_from)}–${numeric(value.tip?.slot)}`),
      h('p',{className:'sr-only'},`${numeric(value.counts?.transactions)} transactions`),
      h('dl',{className:'history-metrics'},
        h('div',null,h('dt',null,'Blocks in the archive'),h('dd',null,numeric(value.counts?.blocks))),
        h('div',null,h('dt',null,'Transactions'),h('dd',null,numeric(value.counts?.transactions))),
        h('div',null,h('dt',null,'History starts'),h('dd',null,`From block ${numeric(value.indexed_from)}`)),
        h('div',null,h('dt',null,'Known gaps'),h('dd',null,numeric(value.gaps?.length)))),
      h('p',{className:'history-provenance'},value.source==='cloud'?'Source: current cloud archive.':value.source==='blobs'?`Source: verified stored snapshot. ${duration(value.snapshot_age_ms)}.`:'Source: captured Mainnet archive.'),
      value.stale&&h('p',{className:'history-delay',role:'status'},'The records below remain visible while newer activity is added.'),
      value.gaps.length>0&&h('details',{className:'history-gaps'},h('summary',null,'Review coverage gaps'),h('pre',null,JSON.stringify(value.gaps,null,2))));
  }

  const details=(label,value,help=null)=>h('div',{className:'history-detail'},h('dt',null,label,typeof help==='string'?hint(help):help),h('dd',null,value));
  const statusTone=status=>['confirmed','success'].includes(status)?' is-positive':['failed'].includes(status)?' is-negative':['partial','pending','queued'].includes(status)?' is-pending':' is-neutral';
  const statusBadge=status=>{const value=transactionStatus(status);return h('span',{className:'history-outcome'+statusTone(status),title:value.label},value.label);};
  const outcomeHelp=status=>Object.hasOwn(OUTCOME_HELP,status)?OUTCOME_HELP[status]:['pending','queued'].includes(status)?null:'outcome-recorded';
  const firstDecoded=tx=>tx?.instructions?.find(ix=>ix?.decoded)?.decoded||null;
  // Glossary entry for a transaction type, e.g. native_transfer -> "native-transfer". An unknown type has no entry and shows no help.
  const typeHelp=decoded=>typeof decoded?.type==='string'&&/^[a-z_]{1,40}$/.test(decoded.type)?(decoded.type==='legacy_transfer'?'native-transfer':decoded.type.replace(/_/g,'-')):null;
  const transactionType=tx=>{
    const labels=(tx?.instructions||[]).map(ix=>instructionLabel(ix?.decoded));
    return labels.length>1?`${labels[0]} +${labels.length-1}`:labels[0]||'Recorded transaction';
  };
  // {text, raw}. raw is set only when the text is an exact XRS amount: a token amount in
  // raw units is never given a value, because its worth is not known here.
  const instructionValue=decoded=>{
    const text=instructionAmount(decoded);
    return{text,raw:decoded&&NATIVE_INSTRUCTIONS.includes(decoded.type)&&text.endsWith(' XRS')?decoded.amount_raw:null};
  };
  const effectValue=effect=>{
    if(typeof effect?.amount_raw!=='string')return{text:'—',raw:null};
    if(!NATIVE_EFFECTS.includes(effect.tx_type))return{text:`${effect.amount_raw} raw units`,raw:null};
    const text=formatRawXrs(effect.amount_raw);
    return text?{text,raw:effect.amount_raw}:{text:'—',raw:null};
  };
  const transactionValue=tx=>{
    const effects=Array.isArray(tx?.effects)?tx.effects:[];
    if(effects.length===1&&typeof effects[0].amount_raw==='string')return effectValue(effects[0]);
    if(effects.length>1)return{text:'Several amounts, listed below',raw:null};
    return instructionValue(firstDecoded(tx));
  };
  // An XRS amount with its estimated value after it; anything else as it is, with help for raw units.
  const amountNode=value=>value.raw?h('span',{className:'xrs-with-fiat'},h('span',{className:'xrs-amount',translate:'no'},value.text),' ',fiat(value.raw,{className:'fiat-secondary'}))
    :value.text.endsWith(' raw units')?h('span',null,value.text,hint('raw-units')):value.text;

  const DIRECTIONS={in:['IN','Received by this wallet'],out:['OUT','Sent from this wallet'],self:['SELF','Sent to itself']};
  function Party({value,kind='address',wallet=null}) {
    if(!value)return h('span',{className:'activity-party is-empty'},'—');
    if(value===wallet)return h('span',{className:'activity-party is-self',title:value},'This wallet');
    return h('span',{className:'activity-party-stack'},
      link((kind==='contract'?'/contract/':kind==='token'?'/token/':'/account/')+value,shortIdentifier(value,6,6),{title:value,className:'activity-party',translate:'no'}),
      h(K.NameTag,{address:value}));
  }

  function ActivityTable({rows,wallet=null,timeFor,settled,now}) {
    const columns=[['Transaction','signature'],['Block','block'],['Time'],['Type'],['From'],...(wallet?[['Direction',null,true]]:[]),['To'],['Amount'],['Outcome','outcome-confirmed']];
    return h('div',{className:'history-table-wrap',tabIndex:0,role:'region','aria-label':'Transactions table'},h('table',{className:'history-table history-transaction-table activity-table'},
      h('caption',{className:'sr-only'},wallet?'Transactions involving this wallet, newest first':'Transactions, newest first'),
      h('thead',null,h('tr',null,...columns.map(([name,help,hidden],index)=>h('th',{key:index,scope:'col'},hidden?h('span',{className:'sr-only'},name):name,hint(help))))),
      h('tbody',null,...rows.map(row=>{
        const way=DIRECTIONS[row.direction],sign=row.native&&row.amount!=='—'?(row.direction==='in'?'+':row.direction==='out'?'−':''):'';
        const priced=row.native===true&&typeof row.amountRaw==='string';
        return h('tr',{key:row.signature},
          h('td',{'data-label':'Transaction'},h(Identifier,{value:row.signature,to:'/tx/'+row.signature,compact:true,leading:8,trailing:6,label:'Copy transaction signature'})),
          h('td',{'data-label':'Block',className:'history-number'},Number.isSafeInteger(row.slot)?link('/block/'+row.slot,numeric(row.slot)):'—'),
          h('td',{'data-label':'Time'},h(TimeCell,{value:timeFor(row),pending:!settled,now})),
          h('td',{'data-label':'Type'},row.type),
          h('td',{'data-label':'From'},h(Party,{value:row.from,wallet})),
          wallet&&h('td',{'data-label':'Direction',className:'activity-direction-cell'},way?h('span',{className:'activity-direction is-'+row.direction,title:way[1]},way[0]):h('span',{className:'activity-direction is-other',title:'This wallet took part in the transaction'},'—')),
          h('td',{'data-label':'To'},row.to?h(Party,{value:row.to,kind:row.toKind||'address',wallet}):row.token?h(Party,{value:row.token,kind:'token'}):h(Party,{value:''})),
          h('td',{'data-label':'Amount',className:'history-number activity-amount'+(sign==='+'?' is-in':sign==='−'?' is-out':'')},
            h('span',{className:'activity-amount-stack'},h('span',{className:'activity-amount-xrs',...(row.native?{translate:'no'}:{})},sign+row.amount),
              priced?fiat(row.amountRaw,{className:'activity-fiat',fallback:expectsValue?h('span',{className:'activity-fiat is-reserved','aria-hidden':'true'}):null}):null)),
          h('td',{'data-label':'Outcome'},statusBadge(row.status)));
      }))));
  }

  function pagerNav({label,index,pageCount,hasNext,busy,go}) {
    const last=pageCount?pageCount-1:null;
    return h('nav',{className:'history-pagination activity-pagination','aria-label':label},
      h('div',{className:'history-pagination-controls'},h('button',{type:'button',disabled:busy||index===0,onClick:()=>go(0)},'First'),h('button',{type:'button',disabled:busy||index===0,onClick:()=>go(index-1)},'Previous')),
      h('span',null,`Page ${numeric(index+1)}${pageCount?` of ${numeric(pageCount)}`:''}`),
      h('div',{className:'history-pagination-controls is-end'},h('button',{type:'button',disabled:busy||!hasNext,onClick:()=>go(index+1)},'Next'),
        last!==null&&h('button',{type:'button',disabled:busy||index>=last,onClick:()=>go(last)},'Last')));
  }

  /**
   * Paged transaction list for a wallet or the whole chain. Reads the complete
   * archive, adds newer live rows, and says plainly which source answered. A wallet
   * can also be filtered by direction and saved as a CSV file; both read the whole
   * history first and say so when they could not.
   */
  function ActivityPanel({address=null,summary=false,onCoverage=null}) {
    const [version,setVersion]=React.useState(0);
    const feed=React.useMemo(()=>createActivityFeed({api,history:client,address,pageSize:ACTIVITY_PAGE_SIZE}),[address,version]);
    const [view,setView]=React.useState({feed,index:0,retry:0}),[stored,setStored]=React.useState({status:'loading'}),[clock,setClock]=React.useState({settled:false,version:0});
    const [choice,setChoice]=React.useState({way:'all',index:0,retry:0}),[full,setFull]=React.useState({status:'idle'}),[stamp,setStamp]=React.useState(0),[download,setDownload]=React.useState({status:'idle'});
    const alive=React.useRef(true),latest=React.useRef(null);
    React.useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
    const index=view.feed===feed?view.index:0,key=index+':'+view.retry,now=useNow();
    latest.current={feed,index,key};
    const state=stored.feed===feed&&stored.key===key?stored:{status:'loading',previous:stored.feed===feed?stored.result:null};
    React.useEffect(()=>{
      let active=true;
      feed.page(index).then(result=>{if(active){setStored({status:'ready',feed,key,result});onCoverage?.(result.coverage||null);}})
        .catch(()=>{if(active)setStored({status:'error',feed,key});});
      return()=>{active=false;};
    },[feed,key]);
    const result=state.result||state.previous||null,rows=result?.rows||[];
    // The first page keeps itself current: new transactions appear without a reload,
    // and a wallet that fell back to the live node returns to full history by itself.
    React.useEffect(()=>{
      if(index!==0||state.status!=='ready')return;
      let active=true,ticks=0,running=false,newest=state.result.rows[0]?.signature;
      const timer=setInterval(async()=>{
        if(running||globalThis.document?.hidden)return;
        running=true;ticks++;
        try{
          if(state.result.mode==='live'&&client.network==='mainnet'&&ticks%3===0&&(await client.readiness()).ready){if(active)setVersion(value=>value+1);return;}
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
    const go=next=>setView({feed,index:Math.max(0,next),retry:view.feed===feed?view.retry:0});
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
        const saved=saveTextFile({name:csvFileName(client.network,address),text:UTF8_MARK+activityCsv(data.rows,{timeFor,money:K.money})});
        report(saved?{status:'done',count:data.rows.length,capped:data.capped,recent:data.mode!=='archive',gap:data.gap,untimed:data.rows.filter(row=>timeFor(row)===null).length}:{status:'error'});
        setFull(previous=>previous.feed===feed&&previous.status==='loading'?previous:{feed,status:'ready',data});
        refreshSummary();
      }catch{report({status:'error'});}
    }

    const pick=way=>setChoice(value=>({way,index:0,retry:value.retry}));
    const known=result?.counts||(all.status==='ready'&&all.data.complete?all.data.counts:null);
    const working=download.feed===feed&&download.status==='working';
    const actions=address&&result?h('div',{className:'activity-actions'},
      h('div',{className:'activity-filters',role:'group','aria-label':'Filter transactions'},
        ...[['all','All',result.total],['in','Received',known?.in],['out','Sent',known?.out]].map(([way,text,count])=>
          h('button',{type:'button',key:way,className:'activity-chip','aria-pressed':choice.way===way,onClick:()=>pick(way)},
            h('span',null,text),Number.isSafeInteger(count)?h('span',{className:'activity-chip-count'},numeric(count)):null)),
        hint('direction')),
      h('button',{type:'button',className:'activity-download',disabled:working||(rows.length===0&&!filtering),'aria-busy':working,onClick:saveCsv},
        h('svg',{viewBox:'0 0 24 24','aria-hidden':'true',focusable:'false'},h('path',{d:'M12 4v11m0 0-4-4m4 4 4-4M5 19h14'})),
        h('span',null,working?'Preparing the file…':'Download CSV'))):null;
    const saving=download.feed!==feed||download.status==='idle'?null
      :download.status==='working'?h('p',{className:'activity-export-status',role:'status'},spinner(),
        h('span',null,download.step==='times'?`Reading block times: ${numeric(download.done)} of ${numeric(download.total)}`
          :download.loaded?`Loading the full history: ${numeric(download.loaded)} transactions so far`:'Loading the full history…'))
      :download.status==='done'?h('p',{className:'activity-export-status is-done',role:'status'},h('span',null,...sentences(
        download.count===1?'Saved 1 transaction as a CSV file.':`Saved ${numeric(download.count)} transactions as a CSV file.`,
        download.capped&&`Only the newest ${numeric(download.count)} are included.`,
        download.recent&&(mainnet?'The archive is not available right now, so the file holds only the recent transactions kept by the live node.':'The file holds the recent transactions kept by the node.'),
        download.gap&&'Some newer transactions may be missing until the archive catches up.',
        download.untimed===1?'1 has no time yet. Its block number is included.':download.untimed>1&&`${numeric(download.untimed)} have no time yet. Their block numbers are included.`)))
      :h('p',{className:'activity-export-status is-failed',role:'alert'},'The file could not be prepared, so nothing was saved. Please try again.');

    const first=numeric(filterIndex*feed.pageSize+1),last=numeric(filterIndex*feed.pageSize+(picked?picked.length:0)),found=matches?numeric(matches.length):'',plural=matches?.length===1?'':'s';
    const range=!result?'':filtering?(!matches?'':matches.length===0?(choice.way==='in'?'No received transactions':'No sent transactions')
        :choice.way==='in'?`Showing ${first}–${last} of ${found} received transaction${plural}`:`Showing ${first}–${last} of ${found} sent transaction${plural}`)
      :rows.length===0?'No transactions':`Showing ${numeric(from)}–${numeric(to)}${result.total!==null?` of ${numeric(result.total)}`:''} transaction${result.total===1?'':'s'}`;
    // A filter is only as complete as the history behind it; when that is partial, the list says so.
    const scope=!matches?null:all.data.capped?`This filter covers the newest ${numeric(all.data.rows.length)} transactions. Older ones are not included.`
      :all.data.mode!=='archive'?(mainnet?'This filter covers only the recent transactions kept by the live node.':'This filter covers the recent transactions kept by the node.')
      :all.data.gap?'This filter covers the transactions loaded so far. Some newer ones may be missing until the archive catches up.':null;
    const source=!result?null:result.mode==='archive'
      ?sentences(`${result.gap?'History':'Complete history'} from the verified archive through block ${numeric(result.tip)}${result.pendingArchive?`, plus ${numeric(result.pendingArchive)} newer from the live node`:''}.`,
        result.gap?'The archive is behind; some transactions between it and the newest rows may be missing until it catches up.':result.stale?'The archive is catching up to the newest blocks.':null)
      :sentences(client.network==='mainnet'?'The archive is updating, so this list shows only the recent transactions kept by the live node. Older activity may be missing.'
        :'Recent transactions kept by the node. Older activity may not appear.');
    const pager=result&&(index>0||result.hasNext)?pagerNav({label:'Transaction pages',index,pageCount:result.pageCount,hasNext:result.hasNext,busy,go}):null;
    const filterPager=matches&&filterPages>1?pagerNav({label:'Filtered transaction pages',index:filterIndex,pageCount:filterPages,hasNext:filterIndex<filterPages-1,busy:false,
      go:next=>setChoice(value=>({...value,index:Math.max(0,Math.min(next,filterPages-1))}))}):null;
    const fact=(label,help,value,note=null)=>h('div',null,h('dt',null,label,hint(help)),h('dd',null,value),note&&h('dd',{className:'activity-fact-note'},note));
    const edge=row=>{const value=timeFor(row);return row?value!==null?[formatDateTime(value),relativeAge(value,now)]:[`Block ${numeric(row.slot)}`,clock.settled?null:'Reading block time…']:['—',null];};
    const overview=summary&&result?h('dl',{className:'history-metrics activity-summary'},
      fact('Transactions','transaction',result.total!==null?numeric(result.total):`${numeric(index*feed.pageSize+rows.length)}+`,result.mode==='archive'?'Full history':'Recent only'),
      fact('Received / sent','direction',result.counts?`${numeric(result.counts.in)} / ${numeric(result.counts.out)}`:'—',result.counts?.self?`${numeric(result.counts.self)} to itself`:null),
      fact('First activity','first-activity',...(result.first?edge(result.first):[result.total===0?'None':'—',result.first===null&&rows.length?'Open the last page to load it':null])),
      fact('Latest activity',null,...edge(result.latest))):null;
    const table=list=>h(ActivityTable,{rows:list,wallet:address,timeFor,settled:clock.settled,now});
    const valued=shown.some(row=>row.native===true&&typeof row.amountRaw==='string');
    const body=state.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,'Transactions could not be loaded'),
        h('p',null,mainnet?'The explorer could not reach the archive or the live node just now. This is a connection problem, not an empty list. Nothing has been hidden or replaced.'
          :'The explorer could not reach the node just now. This is a connection problem, not an empty list. Nothing has been hidden or replaced.'),
        h('button',{type:'button',onClick:()=>setView({feed,index,retry:view.retry+1})},'Try again')):
      !result?h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),h('span',null,address?'Loading this wallet’s transactions…':'Loading transactions…')):
      filtering?(
        all.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,'The filter could not be applied'),
          h('p',null,'The explorer could not read this wallet’s full history, so it cannot tell which transactions were received or sent. Nothing has been hidden.'),
          h('div',{className:'history-state-actions'},h('button',{type:'button',onClick:()=>setChoice(value=>({...value,retry:value.retry+1}))},'Try again'),
            h('button',{type:'button',className:'history-quiet-action',onClick:()=>pick('all')},'Show all transactions'))):
        !matches?h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),
          h('span',null,all.loaded?`Reading the full history to filter it: ${numeric(all.loaded)} transactions so far`:'Reading the full history to filter it…')):
        matches.length===0?h('section',{className:'history-state'},h('h2',null,choice.way==='in'?'No received transactions':'No sent transactions'),
          h('p',null,all.data.complete?(choice.way==='in'?'This wallet has not received anything in its recorded history.':'This wallet has not sent anything in its recorded history.')
            :(choice.way==='in'?'None of the transactions that could be loaded were received by this wallet.':'None of the transactions that could be loaded were sent by this wallet.')),
          h('button',{type:'button',className:'history-quiet-action',onClick:()=>pick('all')},'Show all transactions')):
        h(React.Fragment,null,filterPager,table(picked),filterPager)):
      rows.length===0?h('section',{className:'history-state'},h('h2',null,'No transactions found'),h('p',null,result.mode==='archive'?(address?'No transactions involving this wallet have been recorded yet.':'There are no transactions on this page.')
        :!mainnet?(address?'The node has no recent transactions for this wallet. It keeps only recent activity, so older transactions may not appear.':'The node has no recent transactions to show.')
        :address?'The live node has no transactions for this wallet. The full archive is not available right now, so older activity may exist.'
        :'The live node has no transactions to show. The full archive is not available right now, so older activity may exist.')):
      h(React.Fragment,null,pager,h('div',{className:busy?'activity-refreshing':null},table(rows)),pager);
    return h('div',{className:'activity-panel','aria-busy':busy||working||(filtering&&all.status==='loading')},
      overview,
      state.status!=='error'&&actions,
      state.status!=='error'&&saving,
      result&&state.status!=='error'&&h('div',{className:'activity-toolbar'},h('p',{className:'activity-range',role:'status'},range),h('p',{className:'activity-source'+(result.gap||result.mode==='live'&&client.network==='mainnet'?' is-limited':'')},...source,
        result.mode==='live'&&client.network==='mainnet'&&h('button',{type:'button',className:'activity-inline-action',onClick:()=>setVersion(value=>value+1)},'Load full history'))),
      scope&&state.status!=='error'&&h('p',{className:'activity-scope',role:'status'},scope),
      body,
      result&&state.status!=='error'&&valued&&h(ValueNote,{text:'≈ values are estimates at the current XRS price, not the price at the time of each transaction.'}));
  }

  function blockTable(rows) {
    const columns=[['Block','block'],['Hash','hash'],['Proposer','proposer'],['Transactions'],['Time','block-time']];
    return h('div',{className:'history-table-wrap',tabIndex:0,role:'region','aria-label':'Verified blocks table'},h('table',{className:'history-table history-block-table'},
      h('caption',{className:'sr-only'},'Verified archived blocks'),
      h('thead',null,h('tr',null,...columns.map(([name,help])=>h('th',{key:name,scope:'col'},name,hint(help))))),
      h('tbody',null,...rows.map(block=>h('tr',{key:block.hash},
        h('td',{'data-label':'Block'},link('/block/'+block.slot,numeric(block.slot))),
        h('td',{'data-label':'Hash'},h(Identifier,{value:block.hash,to:'/history/block/'+block.hash,compact:true,label:'Copy block hash'})),
        h('td',{'data-label':'Proposer'},block.proposer?h(Identifier,{value:block.proposer,to:'/account/'+block.proposer,compact:true,label:'Copy proposer address',tag:'inline'}):'—'),
        h('td',{'data-label':'Transactions',className:'history-number'},numeric(block.transaction_count)),
        h('td',{'data-label':'Time'},h(TimeCell,{value:block.poh_timestamp})))))));
  }

  function AdjacentBlocks({value,coverage}) {
    const {previous,next,previousState,nextState}=adjacentArchivedSlots(value.slot,coverage);
    return h('nav',{className:'history-adjacent','aria-label':'Adjacent archived blocks'},
      previous?link('/history/block/'+previous,`← Block ${numeric(previous)}`):h('span',null,previousState==='boundary'?'First block in the archive':'No previous archived block'),
      next?link('/history/block/'+next,`Block ${numeric(next)} →`):h('span',null,nextState==='boundary'?'Latest archived block':'No next archived block'));
  }

  function Instruction({instruction}) {
    const decoded=instruction?.decoded||{},facts=[];
    if(decoded.token_id)facts.push(['Token',h('span',{className:'history-identifier-stack'},link('/token/'+decoded.token_id,decoded.token_id,{translate:'no'}),h(K.NameTag,{address:decoded.token_id})),'token']);
    if(decoded.contract_id)facts.push(['Contract',h('span',{className:'history-identifier-stack'},link('/contract/'+decoded.contract_id,decoded.contract_id,{translate:'no'}),h(K.NameTag,{address:decoded.contract_id})),'contract']);
    if(decoded.method)facts.push(['Method',h('code',{translate:'no'},decoded.method)]);
    for(const side of ['from','to'])if(decoded[side])facts.push([side==='from'?'From':'To',h(Identifier,{value:decoded[side],to:'/account/'+decoded[side],compact:true,label:`Copy ${side} address`,tag:true})]);
    if(decoded.amount_raw)facts.push(['Amount',amountNode(instructionValue(decoded))]);
    return h('article',{className:'history-instruction'},
      h('div',{className:'history-instruction-heading'},h('div',null,h('span',null,`Instruction ${instruction.index+1}`),h('h3',null,instructionLabel(decoded))),
        instruction.program_id&&h(Identifier,{value:instruction.program_id,to:'/account/'+instruction.program_id,compact:true,label:'Copy program address',tag:true})),
      facts.length?h('dl',{className:'history-facts'},...facts.map(([label,value,help])=>details(label,value,help))):null,
      h('details',null,h('summary',null,'Decoded fields'),h('pre',null,JSON.stringify(decoded,null,2))));
  }

  function Effects({value}) {
    const effects=Array.isArray(value.effects)?value.effects:[];
    if(!effects.length)return h('p',{className:'history-empty-inline'},'The archive holds no separately verified results for this transaction. What it asked for is listed under Instructions below.');
    return h('div',{className:'history-table-wrap',tabIndex:0,role:'region','aria-label':'Verified transaction results'},h('table',{className:'history-table history-effects-table'},
      h('caption',{className:'sr-only'},'Verified results of this transaction'),h('thead',null,h('tr',null,...['Type','From','To','Amount','Validation'].map(v=>h('th',{key:v,scope:'col'},v)))),
      h('tbody',null,...effects.map((effect,index)=>h('tr',{key:effect.receipt_id||index},h('td',{'data-label':'Type'},effect.tx_type||'—'),
        h('td',{'data-label':'From'},effect.from?h(Identifier,{value:effect.from,to:'/account/'+effect.from,compact:true,label:'Copy sender address',tag:'inline'}):'—'),
        h('td',{'data-label':'To'},effect.to?h(Identifier,{value:effect.to,to:'/account/'+effect.to,compact:true,label:'Copy recipient address',tag:'inline'}):'—'),
        h('td',{'data-label':'Amount',className:'history-number'},amountNode(effectValue(effect))),
        h('td',{'data-label':'Validation'},effect.validation==='wire_fields_match'?'Verified':'Not reported'))))));
  }

  function RecordActions({value,livePath}) {
    return h('div',{className:'history-record-actions'},livePath&&link(livePath+'?source=live','Open live node view',{className:'history-secondary-action'}),
      h(CopyButton,{value:JSON.stringify(value,null,2),label:'Copy raw record'}));
  }

  function BlockTimeDetail({slot,known=null}) {
    const value=useBlockTime(slot,known),now=useNow();
    if(value===null)return h('span',{className:'activity-time is-missing'},`Block ${numeric(slot)} time is not available yet`);
    return h('time',{dateTime:isoTime(value),title:formatUTC(value)},`${formatDateTime(value)} (${relativeAge(value,now)})`);
  }

  // One piece of the plain-language sentence: words stay words, and every address,
  // contract or token becomes a link to its own page.
  function storyPart(part,index) {
    const value=typeof part?.value==='string'?part.value:'',id=SAFE_ID.test(value)?value:null;
    const linked=(to,text)=>h('span',{key:index,className:'tx-party'},link(to+id,text,{title:id,translate:'no'}),h(K.NameTag,{address:id}));
    if(part.type==='address'&&id){const short=attempt(()=>K.shortAddress(id,6,6),id);return linked('/account/',typeof short==='string'&&short?short:id);}
    if(part.type==='contract'&&id)return linked('/contract/',id.length>28?shortIdentifier(id,10,8):id);
    if(part.type==='token'&&id)return linked('/token/',id.length>28?shortIdentifier(id,10,8):id);
    if(part.type==='amount'){
      const priced=part.native===true&&typeof part.raw==='string';
      return h('span',{key:index,className:'tx-amount'},h('strong',priced?{translate:'no'}:null,value),priced?' ':null,priced?fiat(part.raw,{className:'fiat-secondary'}):null);
    }
    return value;
  }

  /** What a transaction did, how it ended and when, in words a first-time reader can follow. */
  function TransactionStory({value,row}) {
    const said=attempt(()=>typeof K.describeActivity==='function'?K.describeActivity(row):null);
    const parts=Array.isArray(said?.parts)?said.parts.filter(part=>part&&typeof part.value==='string'&&part.value):[];
    const outcome=attempt(()=>K.outcomeSentence(value.status),'');
    const priced=parts.some(part=>part.type==='amount'&&part.native===true&&typeof part.raw==='string');
    return h('section',{className:'history-record-section tx-story'},
      h('p',{className:'history-panel-kicker'},'WHAT HAPPENED'),
      h('h2',{className:'tx-headline'},...(parts.length?parts.map(storyPart):[transactionType(value)])),
      h('p',{className:'tx-outcome'},statusBadge(value.status),h('span',{className:'tx-outcome-text'},typeof outcome==='string'&&outcome?h('span',null,outcome):null,hint(outcomeHelp(value.status)))),
      h('p',{className:'tx-when'},h(BlockTimeDetail,{slot:value.slot,known:value.block_time_ms}),h('span',{className:'tx-when-divider','aria-hidden':'true'},'·'),
        link('/block/'+value.slot,`Block ${numeric(value.slot)}`)),
      priced&&h(ValueNote,{text:'The ≈ value is an estimate at the current XRS price, not the price when this transaction happened.'}));
  }

  function record(kind,value,coverage,livePath) {
    if(kind==='block')return h(React.Fragment,null,
      h(AdjacentBlocks,{value,coverage}),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'BLOCK SUMMARY'),h('h2',null,`Block ${numeric(value.slot)}`)),h(RecordActions,{value,livePath})),
        h('dl',{className:'history-details'},details('Block hash',h(Identifier,{value:value.hash,label:'Copy block hash'}),'hash'),
          details('Previous block hash',value.previous_hash?h(Identifier,{value:value.previous_hash,to:'/history/block/'+value.previous_hash,label:'Copy previous block hash'}):'First produced block'),
          details('Proposer',h(Identifier,{value:value.proposer,to:'/account/'+value.proposer,label:'Copy proposer address',tag:true}),'proposer'),
          details('Produced',h(BlockTimeDetail,{slot:value.slot,known:value.poh_timestamp}),'block-time'),details('Produced (UTC)',formatUTC(value.poh_timestamp)),details('Transactions',numeric(value.transaction_count),'transaction'))),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'CONTENTS'),h('h2',null,'Transactions'))),
        value.transactions.length?h('ol',{className:'history-record-list'},...value.transactions.map((signature,index)=>h('li',{key:signature},h('span',null,String(index+1).padStart(2,'0')),h(Identifier,{value:signature,to:'/tx/'+signature,compact:true,label:'Copy transaction signature'})))):h('p',{className:'history-empty-inline'},'No transactions in this block.')),
      h('details',{className:'history-raw'},h('summary',null,'Raw archive record'),h('pre',null,JSON.stringify(value,null,2))));
    const summary=activityFromArchive(value),amount=transactionValue(value);
    return h(React.Fragment,null,
      h(TransactionStory,{value,row:summary}),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'TRANSACTION SUMMARY'),h('h2',null,transactionType(value),hint(typeHelp(firstDecoded(value))))),h(RecordActions,{value,livePath})),
        h('dl',{className:'history-details'},details('Signature',h(Identifier,{value:value.signature,label:'Copy transaction signature'}),'signature'),details('Block',link('/block/'+value.slot,numeric(value.slot)),'block'),
          details('Outcome',statusBadge(value.status),outcomeHelp(value.status)),details('Time',h(BlockTimeDetail,{slot:value.slot,known:value.block_time_ms})),
          details('From',summary.from?h(Identifier,{value:summary.from,to:'/account/'+summary.from,label:'Copy sender address',tag:true}):'—','address'),
          details('To',summary.to?h(Identifier,{value:summary.to,to:(summary.toKind==='contract'?'/contract/':'/account/')+summary.to,label:'Copy recipient',tag:true}):'—',summary.toKind==='contract'?'contract':'address'),
          details('Amount',amountNode(amount),amount.raw?h(ValueHint):null),details('Signer',h(Identifier,{value:value.signer,to:'/account/'+value.signer,label:'Copy signer address',tag:true}),'signer'),
          details('Instructions',numeric(value.instructions?.length),'instruction'))),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'WHAT CHANGED'),h('h2',null,'Verified results'))),h(Effects,{value})),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'WHAT IT ASKED FOR'),h('h2',null,'Instructions',hint('instruction')))),
        ...value.instructions.map(instruction=>h(Instruction,{instruction,key:instruction.index}))),
      h('details',{className:'history-raw'},h('summary',null,'Signed wire data and raw record'),h(CopyButton,{value:value.wire_base64,label:'Copy signed wire'}),h('pre',null,value.wire_base64),h('pre',null,JSON.stringify(value,null,2))));
  }

  function Pagination({stack,response,onFirst,onPrevious,onNext}) {
    return h('nav',{className:'history-pagination','aria-label':'Archive pages'},h('div',{className:'history-pagination-controls'},
      h('button',{type:'button',disabled:stack.length===1,onClick:onFirst},'First'),h('button',{type:'button',disabled:stack.length===1,onClick:onPrevious},'Previous')),
      h('span',null,`Page ${stack.length} · ${response.data.length.toLocaleString()} records`),
      h('button',{type:'button',disabled:!response.cursor,onClick:onNext},'Next'));
  }

  const heroCopy={blocks:'Every block in the verified archive, newest first.',transactions:'Every transaction in the verified archive, newest first.',
    block:'When this block was produced, which validator produced it and the transactions it holds.',
    transaction:'What this transaction did, who was involved and how it ended.',address:'Archived activity for this public address.'};

  function HistoryRoute({kind='blocks',Fallback=null}) {
    const location=useLocation(),key=kind+':'+location.pathname;
    const id=location.pathname.split('/').filter(Boolean).at(-1);
    const live=Fallback&&new URLSearchParams(location.search).get('source')==='live';
    const [pages,setPages]=React.useState({key,stack:[null]}),[stored,setState]=React.useState({status:'loading'}),[retry,setRetry]=React.useState(0);
    const cache=React.useRef(new Map()),[feedCoverage,setFeedCoverage]=React.useState(null);
    const isActivity=kind==='transactions'||kind==='address';
    const stack=pages.key===key?pages.stack:[null],cursor=stack.at(-1),cacheKey=key+':'+(cursor||'first');
    const state=stored.key===cacheKey?stored:{status:'loading'};
    React.useEffect(()=>{
      if(client.network!=='mainnet'||live||isActivity)return;
      if(cache.current.has(cacheKey)){
        const cached=cache.current.get(cacheKey);cache.current.delete(cacheKey);cache.current.set(cacheKey,cached);setState(cached);return;
      }
      setState({status:'loading',key:cacheKey});
      return loadHistoryRoute(client,{kind,id,cursor},value=>{
        const tagged={...value,key:cacheKey};
        if(value.status==='ready'){cache.current.set(cacheKey,tagged);while(cache.current.size>MAX_CACHED_PAGES)cache.current.delete(cache.current.keys().next().value);}
        setState(tagged);
      });
    },[key,cursor,live,retry]);
    if(live)return h(Fallback);
    if(isActivity&&(mainnet||api)){
      const heading=kind==='address'?`Activity for ${shortIdentifier(id)}`:'Transactions';
      return h('main',{className:'history-view'},
        h('nav',{className:'history-breadcrumb','aria-label':'Breadcrumb'},link('/','Overview'),h('span',{'aria-hidden':'true'},'/'),h('span',{'aria-current':'page'},heading)),
        h('div',{className:'history-hero'},h('div',null,h('p',{className:'history-eyebrow'},mainnet?'XERIS MAINNET · COMPLETE HISTORY':'XERIS TESTNET · RECENT ACTIVITY'),h('h1',null,heading),
          h('p',null,kind==='address'?'Every recorded transaction involving this wallet, newest first.':mainnet?'Every recorded transaction on the network, newest first, with its block time.':'Recent transactions on the network, newest first, with their block time.')),
          kind==='address'&&h(Identifier,{value:id,label:'Copy address'})),
        h('nav',{'aria-label':'Related views',className:'history-tabs'},kind==='address'&&link('/account/'+id,'Balance and wallet details'),mainnet&&link('/history/blocks','Verified blocks'),
          kind==='transactions'&&Fallback&&link('/transactions?source=live','Live node view')),
        h(ActivityPanel,{key:kind+':'+id,address:kind==='address'?id:null,summary:kind==='address',onCoverage:setFeedCoverage}),
        mainnet&&Coverage({value:feedCoverage}));
    }
    if(client.network!=='mainnet')return Fallback?h(Fallback):h('main',{className:'history-view'},h('h1',null,'Historical archive'),h('p',null,'The archive covers Mainnet. Choose Mainnet to browse its full history.'));
    const response=state.response,isList=['blocks','transactions','address'].includes(kind);
    const livePath=kind==='transaction'?'/tx/'+id:kind==='block'&&/^\d+$/.test(id)?'/block/'+id:kind==='address'?'/account/'+id:null;
    if(state.status==='unavailable'&&Fallback)return h(React.Fragment,null,
      h('aside',{className:'history-fallback',role:'status'},h('strong',null,'History is updating. '),'Recent network activity remains visible.'),h(Fallback));
    const title=kind==='address'?`Activity for ${shortIdentifier(id)}`:titles[kind];
    const pagination=response&&isList?Pagination({stack,response,onFirst:()=>setPages({key,stack:[null]}),onPrevious:()=>setPages({key,stack:stack.slice(0,-1)}),onNext:()=>setPages({key,stack:[...stack,response.cursor]})}):null;
    // A single record leads with the record itself; how much the archive covers follows it.
    const coverage=Coverage({value:response?.coverage||state.error?.coverage}),recordFirst=!isList&&state.status==='ready';
    return h('main',{className:'history-view','aria-busy':state.status==='loading'},
      h('nav',{className:'history-breadcrumb','aria-label':'Breadcrumb'},link('/','Overview'),h('span',{'aria-hidden':'true'},'/'),link('/history','Verified archive'),h('span',{'aria-hidden':'true'},'/'),h('span',{'aria-current':'page'},title)),
      h('div',{className:'history-hero'},h('div',null,h('p',{className:'history-eyebrow'},'XERIS MAINNET · VERIFIED ARCHIVE'),h('h1',null,title),
        h('p',null,heroCopy[kind]||heroCopy.blocks)),
        kind==='address'&&h(Identifier,{value:id,label:'Copy address'})),
      h('nav',{'aria-label':'Historical views',className:'history-tabs'},link('/history/blocks','Verified blocks'),link('/history/transactions','Verified transactions'),livePath&&link(livePath+'?source=live','Live node view')),
      !recordFirst&&coverage,
      isList&&response?.snapshot_tip&&h('p',{className:'history-snapshot'},`These pages use the archive snapshot through block ${numeric(response.snapshot_tip.slot)} for consistent pagination.`),
      state.status==='loading'?h('div',{className:'view-loading',role:'status','aria-live':'polite'},spinner(),h('span',null,`Loading ${loadingTitles[kind].toLowerCase()}… Checking archive coverage.`)):
      state.status==='unavailable'?h('section',{className:'history-state',role:'status'},h('h2',null,'History is updating'),h('p',null,'The archive is catching up. Recent activity is still available from the overview.'),link('/','Open overview',{className:'history-primary-action'})):
      state.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,state.error.code==='NOT_INDEXED'?'Not in the archive':'History is updating'),
        h('p',null,state.error.code==='NOT_INDEXED'?'The archive does not hold this record. Check that the number, hash or signature is complete and that you are on the right network.':'The archive could not be read just now. Please try again in a moment.'),
        h('button',{type:'button',onClick:()=>{cache.current.clear();setRetry(value=>value+1);}},'Try again')):
      isList?h(React.Fragment,null,pagination,response.data.length?blockTable(response.data):
        h('section',{className:'history-state'},h('h2',null,kind==='address'?'No archived activity':'No records on this page'),h('p',null,kind==='address'?'The archive holds no transactions for this address.':'There are no records on this archive page.')),pagination):record(kind,response.data,response.coverage,livePath),
      recordFirst&&coverage);
  }
  // Embedded in the wallet page: the complete transaction list for one address.
  HistoryRoute.AccountActivity=function AccountActivity({address}) {
    return h('section',{className:'history-view activity-embedded','aria-label':'Transactions for this wallet'},
      h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'ACTIVITY'),h('h2',null,'Transactions'))),
      h(ActivityPanel,{key:address,address,summary:true}));
  };
  // Dashboard card: the newest transactions on the network, each with its time.
  HistoryRoute.RecentActivity=function RecentActivity({limit=6}) {
    const feed=React.useMemo(()=>createActivityFeed({api,history:client,pageSize:ACTIVITY_PAGE_SIZE}),[]);
    const [state,setState]=React.useState({status:'loading',rows:[]}),[,setVersion]=React.useState(0),now=useNow(10_000);
    React.useEffect(()=>{
      let active=true,running=false,shown=[];
      const show=async()=>{
        const rows=(await feed.page(0)).rows.slice(0,limit);
        if(!active)return;
        shown=rows;
        setState({status:'ready',rows});
        for(const row of rows)if(row.timestamp!==null)times.remember(row.slot,row.timestamp);
        await times.resolve(rows.map(row=>row.slot),{active:()=>active});
        if(active)setVersion(value=>value+1);
      };
      show().catch(()=>{if(active)setState(value=>value.status==='ready'?value:{status:'error',rows:[]});});
      const timer=setInterval(async()=>{
        if(running||globalThis.document?.hidden)return;
        running=true;
        try{
          if(await feed.refresh())await show();
          else if(shown.some(row=>row.timestamp===null&&times.get(row.slot)===null)){await times.resolve(shown.map(row=>row.slot),{active:()=>active});if(active)setVersion(value=>value+1);}
        }catch{/* keep the visible rows */}finally{running=false;}
      },REFRESH_MS);
      return()=>{active=false;clearInterval(timer);};
    },[feed]);
    if(state.status==='loading')return h('div',{className:'view-loading',role:'status'},spinner(),h('span',null,'Loading recent activity…'));
    if(!state.rows.length)return h('p',{className:'recent-empty'},state.status==='error'?'Recent activity is updating.':'No transactions recorded yet.');
    return h('ol',{className:'recent-activity'},...state.rows.map(row=>{
      const value=row.timestamp??times.get(row.slot),priced=row.native===true&&typeof row.amountRaw==='string';
      return h('li',{key:row.signature},
        h('div',null,link('/tx/'+row.signature,shortIdentifier(row.signature,6,4),{title:row.signature,className:'recent-signature',translate:'no'}),
          h('span',{className:'recent-route',translate:'no'},row.from?shortIdentifier(row.from,4,4):'—',' → ',row.to?shortIdentifier(row.to,4,4):'—')),
        h('div',{className:'recent-value'},h('strong',row.native&&row.amount!=='—'?{translate:'no'}:null,row.amount==='—'?row.type:row.amount),
          h('span',{className:'recent-meta'},priced?fiat(row.amountRaw,{compact:true,className:'recent-fiat'}):null,
            value!==null?h('time',{dateTime:isoTime(value),title:formatDateTime(value)+' · '+formatUTC(value)},relativeAge(value,now)):h('span',null,`Block ${numeric(row.slot)}`))));
    }));
  };
  HistoryRoute.blockTimes=times;
  return HistoryRoute;
}

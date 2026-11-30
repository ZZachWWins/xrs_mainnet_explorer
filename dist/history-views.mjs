import {transactionStatus} from './view-loaders.mjs';
import {shortIdentifier, formatRawXrs, instructionLabel, instructionAmount, activityFromArchive, createActivityFeed} from './activity.mjs';
import {formatDateTime, formatUTC, isoTime, relativeAge, timestampMs, createBlockTimes} from './chain-time.mjs';
export {shortIdentifier, formatRawXrs, instructionLabel, instructionAmount};

const MAX_CACHED_PAGES=20;
const ACTIVITY_PAGE_SIZE=25;
const REFRESH_MS=20_000;
const TIME_RETRIES=4,TIME_RETRY_MS=21_000;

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

export function createHistoryViews(React,Link,useLocation,client,{api=null,blockTimes=null}={}) {
  const h=React.createElement;
  // Archive first: it holds every block. The live node answers for blocks newer than the archive tip.
  const times=blockTimes||createBlockTimes({readers:[
    async slot=>client.network==='mainnet'?(await client.record('block',slot)).data.poh_timestamp:null,
    async slot=>api?(await api.block(slot,{optional:true}))?.poh_timestamp:null]});
  const titles={blocks:'Verified block history',transactions:'Verified transaction history',block:'Block details',transaction:'Transaction details',address:'Address activity'};
  const loadingTitles={...titles,address:'Address history'};
  const link=(to,text,props={})=>h(Link,{to,...props},text);
  const duration=value=>value==null?'—':value<60_000?'Less than a minute old':value<3_600_000?`${Math.floor(value/60_000)} minutes old`:value<86_400_000?`${Math.floor(value/3_600_000)} hours old`:`${Math.floor(value/86_400_000)} days old`;
  const numeric=value=>Number.isSafeInteger(value)?value.toLocaleString():'—';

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

  function Identifier({value,to=null,compact=false,label='Copy',leading=12,trailing=10}) {
    const shown=compact?shortIdentifier(value,leading,trailing):String(value??'—');
    const content=to?link(to,shown,{title:String(value)}):h('code',{title:String(value)},shown);
    return h('span',{className:`history-identifier-row${compact?' is-compact':''}`},content,h(CopyButton,{value,label}));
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
      let active=true,attempt=0,timer;const ready=timestampMs(known)??times.get(slot);setValue(ready);
      const run=()=>times.load(slot).then(found=>{
        if(!active)return;
        if(found!==null)setValue(found);else if(++attempt<TIME_RETRIES)timer=setTimeout(run,TIME_RETRY_MS*attempt);
      });
      if(ready===null)run();
      return()=>{active=false;clearTimeout(timer);};
    },[slot,known]);
    return value;
  }

  function Coverage({value}) {
    if(!value)return null;
    return h('section',{className:'history-coverage','aria-label':'Archive coverage'},
      h('div',{className:'history-coverage-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'VERIFIED ARCHIVE COVERAGE'),
        h('h2',null,`Blocks ${numeric(value.indexed_from)}–${numeric(value.tip?.slot)}`)),
        h('span',{className:`history-status${value.stale?' is-delayed':' is-confirmed'}`},value.stale?'Updating':'Snapshot verified')),
      h('p',{className:'sr-only'},`Indexed blocks ${numeric(value.indexed_from)}–${numeric(value.tip?.slot)}`),
      h('p',{className:'sr-only'},`${numeric(value.counts?.transactions)} transactions`),
      h('dl',{className:'history-metrics'},
        h('div',null,h('dt',null,'Indexed blocks'),h('dd',null,numeric(value.counts?.blocks))),
        h('div',null,h('dt',null,'Transactions'),h('dd',null,numeric(value.counts?.transactions))),
        h('div',null,h('dt',null,'History range'),h('dd',null,`From block ${numeric(value.indexed_from)}`)),
        h('div',null,h('dt',null,'Reported gaps'),h('dd',null,numeric(value.gaps?.length)))),
      h('p',{className:'history-provenance'},value.source==='cloud'?'Source: current cloud archive.':value.source==='blobs'?`Source: verified stored snapshot. ${duration(value.snapshot_age_ms)}.`:'Source: captured Mainnet archive.'),
      value.stale&&h('p',{className:'history-delay',role:'status'},'The records below remain visible while newer activity is added.'),
      value.gaps.length>0&&h('details',{className:'history-gaps'},h('summary',null,'Review coverage gaps'),h('pre',null,JSON.stringify(value.gaps,null,2))));
  }

  const details=(label,value)=>h('div',{className:'history-detail'},h('dt',null,label),h('dd',null,value));
  const statusTone=status=>['confirmed','success'].includes(status)?' is-positive':['failed'].includes(status)?' is-negative':['partial','pending','queued'].includes(status)?' is-pending':' is-neutral';
  const statusBadge=status=>{const value=transactionStatus(status);return h('span',{className:'history-outcome'+statusTone(status),title:value.label},value.label);};
  const firstDecoded=tx=>tx?.instructions?.find(ix=>ix?.decoded)?.decoded||null;
  const transactionType=tx=>{
    const labels=(tx?.instructions||[]).map(ix=>instructionLabel(ix?.decoded));
    return labels.length>1?`${labels[0]} +${labels.length-1}`:labels[0]||'Recorded transaction';
  };
  const transactionAmount=tx=>{
    const effects=Array.isArray(tx?.effects)?tx.effects:[];
    if(effects.length===1&&typeof effects[0].amount_raw==='string')return ['native_transfer','stake','unstake'].includes(effects[0].tx_type)?formatRawXrs(effects[0].amount_raw)||'—':`${effects[0].amount_raw} raw units`;
    if(effects.length>1)return'Multiple effects';
    return instructionAmount(firstDecoded(tx));
  };

  const DIRECTIONS={in:['IN','Received by this address'],out:['OUT','Sent from this address'],self:['SELF','Sent to itself']};
  function Party({value,kind='address',wallet=null}) {
    if(!value)return h('span',{className:'activity-party is-empty'},'—');
    if(value===wallet)return h('span',{className:'activity-party is-self',title:value+' (this address)'},shortIdentifier(value,6,6));
    return link(kind==='contract'?'/contract/'+value:'/account/'+value,shortIdentifier(value,6,6),{title:value,className:'activity-party'});
  }

  function ActivityTable({rows,wallet=null,timeFor,settled,now}) {
    const headings=['Transaction','Block','Time','Type','From',...(wallet?['']:[]),'To','Amount','Outcome'];
    return h('div',{className:'history-table-wrap',tabIndex:0,role:'region','aria-label':'Transactions table'},h('table',{className:'history-table history-transaction-table activity-table'},
      h('caption',{className:'sr-only'},wallet?'Transactions involving this address, newest first':'Transactions, newest first'),
      h('thead',null,h('tr',null,...headings.map((v,index)=>h('th',{key:index,scope:'col'},v||h('span',{className:'sr-only'},'Direction'))))),
      h('tbody',null,...rows.map(row=>{
        const way=DIRECTIONS[row.direction],sign=row.native&&row.amount!=='—'?(row.direction==='in'?'+':row.direction==='out'?'−':''):'';
        return h('tr',{key:row.signature},
          h('td',{'data-label':'Transaction'},h(Identifier,{value:row.signature,to:'/tx/'+row.signature,compact:true,leading:8,trailing:6,label:'Copy transaction signature'})),
          h('td',{'data-label':'Block',className:'history-number'},Number.isSafeInteger(row.slot)?link('/block/'+row.slot,numeric(row.slot)):'—'),
          h('td',{'data-label':'Time'},h(TimeCell,{value:timeFor(row),pending:!settled,now})),
          h('td',{'data-label':'Type'},row.type),
          h('td',{'data-label':'From'},h(Party,{value:row.from,wallet})),
          wallet&&h('td',{'data-label':'Direction',className:'activity-direction-cell'},way?h('span',{className:'activity-direction is-'+row.direction,title:way[1]},way[0]):h('span',{className:'activity-direction is-other',title:'This address took part in the transaction'},'—')),
          h('td',{'data-label':'To'},row.to?h(Party,{value:row.to,kind:row.toKind||'address',wallet}):row.token?link('/token/'+row.token,shortIdentifier(row.token,6,6),{title:row.token,className:'activity-party'}):h(Party,{value:''})),
          h('td',{'data-label':'Amount',className:'history-number activity-amount'+(sign==='+'?' is-in':sign==='−'?' is-out':'')},sign+row.amount),
          h('td',{'data-label':'Outcome'},statusBadge(row.status)));
      }))));
  }

  /**
   * Paged transaction list for a wallet or the whole chain. Reads the complete
   * archive, adds newer live rows, and says plainly which source answered.
   */
  function ActivityPanel({address=null,summary=false,onCoverage=null}) {
    const [version,setVersion]=React.useState(0);
    const feed=React.useMemo(()=>createActivityFeed({api,history:client,address,pageSize:ACTIVITY_PAGE_SIZE}),[address,version]);
    const [view,setView]=React.useState({feed,index:0,retry:0}),[stored,setStored]=React.useState({status:'loading'}),[clock,setClock]=React.useState({settled:false,version:0});
    const index=view.feed===feed?view.index:0,key=index+':'+view.retry,now=useNow();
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
      let active=true,ticks=0,running=false;
      const timer=setInterval(async()=>{
        if(running||globalThis.document?.hidden)return;
        running=true;ticks++;
        try{
          if(state.result.mode==='live'&&client.network==='mainnet'&&ticks%3===0&&(await client.readiness()).ready){if(active)setVersion(value=>value+1);return;}
          if(await feed.refresh()){const fresh=await feed.page(0);if(active)setStored({status:'ready',feed,key,result:fresh});}
        }catch{/* The visible rows stay; the next tick tries again. */}
        finally{running=false;}
      },REFRESH_MS);
      return()=>{active=false;clearInterval(timer);};
    },[feed,key,state.status]);
    React.useEffect(()=>{
      if(state.status!=='ready')return;
      let active=true;setClock(value=>({settled:false,version:value.version}));
      for(const row of rows)if(row.timestamp!==null)times.remember(row.slot,row.timestamp);
      const wanted=rows.map(row=>row.slot);
      for(const edge of [result.first,result.latest])if(edge)wanted.push(edge.slot);
      let attempt=0,timer;
      const run=()=>times.resolve(wanted,{active:()=>active,onProgress:()=>setClock(value=>({settled:false,version:value.version+1}))}).then(()=>{
        if(!active)return;
        setClock(value=>({settled:true,version:value.version+1}));
        // A block time that could not be read is tried again; the row is never left untimed for good.
        if(++attempt<TIME_RETRIES&&wanted.some(slot=>Number.isSafeInteger(slot)&&times.get(slot)===null))timer=setTimeout(run,TIME_RETRY_MS*attempt);
      });
      run();
      return()=>{active=false;clearTimeout(timer);};
    },[state.status==='ready'?state.result:null]);
    const timeFor=row=>row?row.timestamp??times.get(row.slot):null;
    const go=next=>setView({feed,index:Math.max(0,next),retry:view.feed===feed?view.retry:0});
    const busy=state.status==='loading',lastPage=result?.pageCount?result.pageCount-1:null;
    const from=rows.length?index*feed.pageSize+1:0,to=index*feed.pageSize+rows.length;
    const range=!result?'':rows.length===0?'No transactions':`Showing ${numeric(from)}–${numeric(to)}${result.total!==null?` of ${numeric(result.total)}`:''} transaction${result.total===1?'':'s'}`;
    const source=!result?null:result.mode==='archive'
      ?`${result.gap?'History':'Complete history'} from the verified archive through block ${numeric(result.tip)}${result.pendingArchive?`, plus ${numeric(result.pendingArchive)} newer from the live node`:''}.${result.gap?' The archive is behind; some transactions between it and the newest rows may be missing until it catches up.':result.stale?' The archive is catching up to the newest blocks.':''}`
      :client.network==='mainnet'?'The archive is updating, so this list shows only the recent transactions kept by the live node. Older activity may be missing.'
      :'Recent transactions kept by the node. Older activity may not appear.';
    const pager=result&&(index>0||result.hasNext)?h('nav',{className:'history-pagination activity-pagination','aria-label':'Transaction pages'},
      h('div',{className:'history-pagination-controls'},h('button',{type:'button',disabled:busy||index===0,onClick:()=>go(0)},'First'),h('button',{type:'button',disabled:busy||index===0,onClick:()=>go(index-1)},'Previous')),
      h('span',null,`Page ${numeric(index+1)}${result.pageCount?` of ${numeric(result.pageCount)}`:''}`),
      h('div',{className:'history-pagination-controls is-end'},h('button',{type:'button',disabled:busy||!result.hasNext,onClick:()=>go(index+1)},'Next'),
        lastPage!==null&&h('button',{type:'button',disabled:busy||index>=lastPage,onClick:()=>go(lastPage)},'Last'))):null;
    const fact=(label,value,note=null)=>h('div',null,h('dt',null,label),h('dd',null,value),note&&h('dd',{className:'activity-fact-note'},note));
    const edge=row=>{const value=timeFor(row);return row?value!==null?[formatDateTime(value),relativeAge(value,now)]:[`Block ${numeric(row.slot)}`,clock.settled?null:'Reading block time…']:['—',null];};
    const overview=summary&&result?h('dl',{className:'history-metrics activity-summary'},
      fact('Transactions',result.total!==null?numeric(result.total):`${numeric(index*feed.pageSize+rows.length)}+`,result.mode==='archive'?'Full history':'Recent only'),
      fact('Received / sent',result.counts?`${numeric(result.counts.in)} / ${numeric(result.counts.out)}`:'—',result.counts?.self?`${numeric(result.counts.self)} to itself`:null),
      fact('First activity',...(result.first?edge(result.first):[result.total===0?'None':'—',result.first===null&&rows.length?'Open the last page to load it':null])),
      fact('Latest activity',...edge(result.latest))):null;
    return h('div',{className:'activity-panel','aria-busy':busy},
      overview,
      result&&h('div',{className:'activity-toolbar'},h('p',{className:'activity-range',role:'status'},range),h('p',{className:'activity-source'+(result.gap||result.mode==='live'&&client.network==='mainnet'?' is-limited':'')},source,
        result.mode==='live'&&client.network==='mainnet'&&h('button',{type:'button',className:'activity-inline-action',onClick:()=>setVersion(value=>value+1)},'Load full history'))),
      state.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,'Transactions could not be loaded'),h('p',null,'The explorer could not reach the archive or the live node. Nothing has been hidden or replaced.'),
        h('button',{type:'button',onClick:()=>setView({feed,index,retry:view.retry+1})},'Try again')):
      !result?h('div',{className:'view-loading',role:'status','aria-live':'polite'},h('span',{className:'loading-circle','aria-hidden':'true'}),h('span',null,address?'Loading transactions for this address…':'Loading transactions…')):
      rows.length===0?h('section',{className:'history-state'},h('h2',null,'No transactions found'),h('p',null,result.mode==='archive'?(address?'This address has no transactions in the archive or on the live node.':'There are no transactions on this page.'):'The live node has no indexed transactions here. The full archive is not available right now, so older activity cannot be ruled out.')):
      h(React.Fragment,null,pager,h('div',{className:busy?'activity-refreshing':null},h(ActivityTable,{rows,wallet:address,timeFor,settled:clock.settled,now})),pager));
  }

  function blockTable(rows) {
    return h('div',{className:'history-table-wrap',tabIndex:0,role:'region','aria-label':'Verified blocks table'},h('table',{className:'history-table history-block-table'},
      h('caption',{className:'sr-only'},'Verified archived blocks'),
      h('thead',null,h('tr',null,...['Block','Hash','Proposer','Transactions','Time'].map(v=>h('th',{key:v,scope:'col'},v)))),
      h('tbody',null,...rows.map(block=>h('tr',{key:block.hash},
        h('td',{'data-label':'Block'},link('/block/'+block.slot,numeric(block.slot))),
        h('td',{'data-label':'Hash'},h(Identifier,{value:block.hash,to:'/history/block/'+block.hash,compact:true,label:'Copy block hash'})),
        h('td',{'data-label':'Proposer'},block.proposer?h(Identifier,{value:block.proposer,to:'/account/'+block.proposer,compact:true,label:'Copy proposer address'}):'—'),
        h('td',{'data-label':'Transactions',className:'history-number'},numeric(block.transaction_count)),
        h('td',{'data-label':'Time'},h(TimeCell,{value:block.poh_timestamp})))))));
  }

  function AdjacentBlocks({value,coverage}) {
    const {previous,next,previousState,nextState}=adjacentArchivedSlots(value.slot,coverage);
    return h('nav',{className:'history-adjacent','aria-label':'Adjacent archived blocks'},
      previous?link('/history/block/'+previous,`← Block ${numeric(previous)}`):h('span',null,previousState==='boundary'?'Start of retained history':'No previous archived block'),
      next?link('/history/block/'+next,`Block ${numeric(next)} →`):h('span',null,nextState==='boundary'?'Latest archived block':'No next archived block'));
  }

  function Instruction({instruction}) {
    const decoded=instruction?.decoded||{},facts=[];
    if(decoded.token_id)facts.push(['Token',link('/token/'+decoded.token_id,decoded.token_id)]);
    if(decoded.contract_id)facts.push(['Contract',link('/contract/'+decoded.contract_id,decoded.contract_id)]);
    if(decoded.method)facts.push(['Method',decoded.method]);
    for(const label of ['from','to'])if(decoded[label])facts.push([label==='from'?'From':'To',h(Identifier,{value:decoded[label],to:'/account/'+decoded[label],compact:true,label:`Copy ${label} address`})]);
    if(decoded.amount_raw)facts.push(['Amount',instructionAmount(decoded)]);
    return h('article',{className:'history-instruction'},
      h('div',{className:'history-instruction-heading'},h('div',null,h('span',null,`Instruction ${instruction.index+1}`),h('h3',null,instructionLabel(decoded))),
        instruction.program_id&&h(Identifier,{value:instruction.program_id,to:'/account/'+instruction.program_id,compact:true,label:'Copy program address'})),
      facts.length?h('dl',{className:'history-facts'},...facts.map(([label,value])=>details(label,value))):null,
      h('details',null,h('summary',null,'Decoded fields'),h('pre',null,JSON.stringify(decoded,null,2))));
  }

  function Effects({value}) {
    const effects=Array.isArray(value.effects)?value.effects:[];
    if(!effects.length)return h('p',{className:'history-empty-inline'},'No independently verified receipt effects are available for this record. Instruction data remains visible below.');
    return h('div',{className:'history-table-wrap',tabIndex:0,role:'region','aria-label':'Verified transaction effects'},h('table',{className:'history-table history-effects-table'},
      h('caption',{className:'sr-only'},'Verified transaction receipt effects'),h('thead',null,h('tr',null,...['Type','From','To','Amount','Validation'].map(v=>h('th',{key:v,scope:'col'},v)))),
      h('tbody',null,...effects.map((effect,index)=>h('tr',{key:effect.receipt_id||index},h('td',{'data-label':'Type'},effect.tx_type||'—'),
        h('td',{'data-label':'From'},effect.from?h(Identifier,{value:effect.from,to:'/account/'+effect.from,compact:true,label:'Copy sender address'}):'—'),
        h('td',{'data-label':'To'},effect.to?h(Identifier,{value:effect.to,to:'/account/'+effect.to,compact:true,label:'Copy recipient address'}):'—'),
        h('td',{'data-label':'Amount',className:'history-number'},typeof effect.amount_raw==='string'?`${effect.amount_raw} raw units`:'—'),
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

  function record(kind,value,coverage,livePath) {
    if(kind==='block')return h(React.Fragment,null,
      h(AdjacentBlocks,{value,coverage}),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'BLOCK SUMMARY'),h('h2',null,`Block ${numeric(value.slot)}`)),h(RecordActions,{value,livePath})),
        h('dl',{className:'history-details'},details('Block hash',h(Identifier,{value:value.hash,label:'Copy block hash'})),
          details('Previous hash',value.previous_hash?h(Identifier,{value:value.previous_hash,to:'/history/block/'+value.previous_hash,label:'Copy previous block hash'}):'First produced block'),
          details('Proposer',h(Identifier,{value:value.proposer,to:'/account/'+value.proposer,label:'Copy proposer address'})),
          details('Produced',h(BlockTimeDetail,{slot:value.slot,known:value.poh_timestamp})),details('Produced (UTC)',formatUTC(value.poh_timestamp)),details('Transactions',numeric(value.transaction_count)))),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'CONTENTS'),h('h2',null,'Transactions'))),
        value.transactions.length?h('ol',{className:'history-record-list'},...value.transactions.map((signature,index)=>h('li',{key:signature},h('span',null,String(index+1).padStart(2,'0')),h(Identifier,{value:signature,to:'/tx/'+signature,compact:true,label:'Copy transaction signature'})))):h('p',{className:'history-empty-inline'},'No transactions in this block.')),
      h('details',{className:'history-raw'},h('summary',null,'Raw archive record'),h('pre',null,JSON.stringify(value,null,2))));
    const summary=activityFromArchive(value);
    return h(React.Fragment,null,
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'TRANSACTION SUMMARY'),h('h2',null,transactionType(value))),h(RecordActions,{value,livePath})),
        h('dl',{className:'history-details'},details('Signature',h(Identifier,{value:value.signature,label:'Copy transaction signature'})),details('Block',link('/block/'+value.slot,numeric(value.slot))),
          details('Outcome',statusBadge(value.status)),details('Time',h(BlockTimeDetail,{slot:value.slot,known:value.block_time_ms})),
          details('From',summary.from?h(Identifier,{value:summary.from,to:'/account/'+summary.from,label:'Copy sender address'}):'—'),
          details('To',summary.to?h(Identifier,{value:summary.to,to:(summary.toKind==='contract'?'/contract/':'/account/')+summary.to,label:'Copy recipient'}):'—'),
          details('Amount',transactionAmount(value)),details('Signer',h(Identifier,{value:value.signer,to:'/account/'+value.signer,label:'Copy signer address'})),
          details('Instructions',numeric(value.instructions?.length)))),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'EXECUTION'),h('h2',null,'Verified effects'))),h(Effects,{value})),
      h('section',{className:'history-record-section'},h('div',{className:'history-section-heading'},h('div',null,h('p',{className:'history-panel-kicker'},'SIGNED MESSAGE'),h('h2',null,'Instructions'))),
        ...value.instructions.map(instruction=>h(Instruction,{instruction,key:instruction.index}))),
      h('details',{className:'history-raw'},h('summary',null,'Signed wire data and raw record'),h(CopyButton,{value:value.wire_base64,label:'Copy signed wire'}),h('pre',null,value.wire_base64),h('pre',null,JSON.stringify(value,null,2))));
  }

  function Pagination({stack,response,onFirst,onPrevious,onNext}) {
    return h('nav',{className:'history-pagination','aria-label':'Archive pages'},h('div',{className:'history-pagination-controls'},
      h('button',{type:'button',disabled:stack.length===1,onClick:onFirst},'First'),h('button',{type:'button',disabled:stack.length===1,onClick:onPrevious},'Previous')),
      h('span',null,`Page ${stack.length} · ${response.data.length.toLocaleString()} records`),
      h('button',{type:'button',disabled:!response.cursor,onClick:onNext},'Next'));
  }

  function HistoryRoute({kind='blocks',Fallback=null}) {
    const location=useLocation(),key=kind+':'+location.pathname;
    const id=location.pathname.split('/').filter(Boolean).at(-1);
    const live=Fallback&&new URLSearchParams(location.search).get('source')==='live';
    const [pages,setPages]=React.useState({key,stack:[null]}),[stored,setState]=React.useState({status:'loading'}),[retry,setRetry]=React.useState(0);
    const cache=React.useRef(new Map()),[feedCoverage,setFeedCoverage]=React.useState(null);
    const isActivity=kind==='transactions'||kind==='address',mainnet=client.network==='mainnet';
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
          h('p',null,kind==='address'?'Every recorded transaction involving this address, newest first.':mainnet?'Every recorded transaction on the network, newest first, with its block time.':'Recent transactions on the network, newest first, with their block time.')),
          kind==='address'&&h(Identifier,{value:id,label:'Copy address'})),
        h('nav',{'aria-label':'Related views',className:'history-tabs'},kind==='address'&&link('/account/'+id,'Balance and account details'),mainnet&&link('/history/blocks','Verified blocks'),
          kind==='transactions'&&Fallback&&link('/transactions?source=live','Live node view')),
        h(ActivityPanel,{key:kind+':'+id,address:kind==='address'?id:null,summary:kind==='address',onCoverage:setFeedCoverage}),
        mainnet&&Coverage({value:feedCoverage}));
    }
    if(client.network!=='mainnet')return Fallback?h(Fallback):h('main',{className:'history-view'},h('h1',null,'Historical archive'),h('p',null,'Choose Mainnet to browse its full retained history.'));
    const response=state.response,isList=['blocks','transactions','address'].includes(kind);
    const livePath=kind==='transaction'?'/tx/'+id:kind==='block'&&/^\d+$/.test(id)?'/block/'+id:kind==='address'?'/account/'+id:null;
    if(state.status==='unavailable'&&Fallback)return h(React.Fragment,null,
      h('aside',{className:'history-fallback',role:'status'},h('strong',null,'History is updating. '),'Recent network activity remains visible.'),h(Fallback));
    const title=kind==='address'?`Activity for ${shortIdentifier(id)}`:titles[kind];
    const pagination=response&&isList?Pagination({stack,response,onFirst:()=>setPages({key,stack:[null]}),onPrevious:()=>setPages({key,stack:stack.slice(0,-1)}),onNext:()=>setPages({key,stack:[...stack,response.cursor]})}):null;
    return h('main',{className:'history-view','aria-busy':state.status==='loading'},
      h('nav',{className:'history-breadcrumb','aria-label':'Breadcrumb'},link('/','Overview'),h('span',{'aria-hidden':'true'},'/'),link('/history','Verified archive'),h('span',{'aria-hidden':'true'},'/'),h('span',{'aria-current':'page'},title)),
      h('div',{className:'history-hero'},h('div',null,h('p',{className:'history-eyebrow'},'XERIS MAINNET · VERIFIED ARCHIVE'),h('h1',null,title),
        h('p',null,kind==='address'?'Immutable archived activity associated with this public address.':'Integrity-checked chain records with explicit archive coverage.')),
        kind==='address'&&h(Identifier,{value:id,label:'Copy address'})),
      h('nav',{'aria-label':'Historical views',className:'history-tabs'},link('/history/blocks','Verified blocks'),link('/history/transactions','Verified transactions'),livePath&&link(livePath+'?source=live','Live node view')),
      Coverage({value:response?.coverage||state.error?.coverage}),
      isList&&response?.snapshot_tip&&h('p',{className:'history-snapshot'},`These pages use the archive snapshot through block ${numeric(response.snapshot_tip.slot)} for consistent pagination.`),
      state.status==='loading'?h('div',{className:'view-loading',role:'status','aria-live':'polite'},h('span',{className:'loading-circle','aria-hidden':'true'}),h('span',null,`Loading ${loadingTitles[kind].toLowerCase()}… Checking archive coverage.`)):
      state.status==='unavailable'?h('section',{className:'history-state',role:'status'},h('h2',null,'History is updating'),h('p',null,'Recent explorer views remain available while retained records catch up.'),link('/','Open overview',{className:'history-primary-action'})):
      state.status==='error'?h('section',{className:'history-state',role:'alert'},h('h2',null,state.error.code==='NOT_INDEXED'?'Record outside retained history':'History is updating'),h('p',null,state.error.code==='NOT_INDEXED'?'This record is outside the current retained range.':'Try again shortly while the explorer refreshes this history.'),
        h('button',{type:'button',onClick:()=>{cache.current.clear();setRetry(value=>value+1);}},'Retry archive')):
      isList?h(React.Fragment,null,pagination,response.data.length?blockTable(response.data):
        h('section',{className:'history-state'},h('h2',null,kind==='address'?'No archived activity':'No records on this page'),h('p',null,kind==='address'?'This address has no transactions in the currently retained archive coverage.':'There are no records in this archive page.')),pagination):record(kind,response.data,response.coverage,livePath));
  }
  // Embedded in the wallet page: the complete transaction list for one address.
  HistoryRoute.AccountActivity=function AccountActivity({address}) {
    return h('section',{className:'history-view activity-embedded','aria-label':'Transactions for this address'},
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
    if(state.status==='loading')return h('div',{className:'view-loading',role:'status'},h('span',{className:'loading-circle','aria-hidden':'true'}),h('span',null,'Loading recent activity…'));
    if(!state.rows.length)return h('p',{className:'recent-empty'},state.status==='error'?'Recent activity is updating.':'No transactions recorded yet.');
    return h('ol',{className:'recent-activity'},...state.rows.map(row=>{
      const value=row.timestamp??times.get(row.slot);
      return h('li',{key:row.signature},
        h('div',null,link('/tx/'+row.signature,shortIdentifier(row.signature,6,4),{title:row.signature,className:'recent-signature'}),
          h('span',{className:'recent-route'},row.from?shortIdentifier(row.from,4,4):'—',' → ',row.to?shortIdentifier(row.to,4,4):'—')),
        h('div',{className:'recent-value'},h('strong',null,row.amount==='—'?row.type:row.amount),
          value!==null?h('time',{dateTime:isoTime(value),title:formatDateTime(value)+' · '+formatUTC(value)},relativeAge(value,now)):h('span',null,`Block ${numeric(row.slot)}`)));
    }));
  };
  HistoryRoute.blockTimes=times;
  return HistoryRoute;
}

import {formatDateTime} from './chain-time.mjs';
import {numberLocale} from './numbers.mjs';
import {compactUSD} from './network.mjs';

const ranges = {'1h':[60,12],'6h':[360,24],'24h':[1440,24],all:[0,0]};
const venues = ['xrs','graduated','curve'];
const amount = n => typeof n === 'string' && /^(0|[1-9]\d{0,39})$/.test(n);
const positive = n => Number.isSafeInteger(n) && n > 0;
const ageLimit = 3600000;

export function validEcosystem(stats, now) {
  if (stats?.chain_id !== 'xeris-mainnet-v4' || stats.pool_id !== 'xrs-xusdc-mainnet-v1' ||
      !positive(stats.slot) || !positive(stats.as_of_ms) || stats.as_of_ms > now+5000 ||
      now-stats.as_of_ms >= ageLimit || Math.floor(stats.as_of_ms/60000)*60000 !== stats.end_ms) return false;
  for (const [key,[,count]] of Object.entries(ranges)) {
    const row = stats.periods?.[key];
    if (!Number.isSafeInteger(row?.trades) || row.trades < 0 || !amount(row.total) ||
        !venues.every(v=>amount(row[v])) || venues.reduce((n,v)=>n+BigInt(row[v]),0n) !== BigInt(row.total)) return false;
    if (count) {
      if (!Array.isArray(row.bars) || row.bars.length !== count || !row.bars.every(amount)) return false;
      // Two independently rounded XRS amounts per bar. Reject any larger discrepancy.
      const diff = row.bars.reduce((n,v)=>n+BigInt(v),0n)-BigInt(row.total);
      if (diff < -BigInt(count) || diff > BigInt(count)) return false;
    }
  }
  return true;
}

export function createEcosystemView(React,{kit,Link,fetchImpl=globalThis.fetch,now=Date.now,page=globalThis.document}) {
  const h = React.createElement;
  const say = text => kit.t?.(text) || text;
  function Stage({waiting,retry}) {
    return h('section',{className:'home-panel eco-stage'},
      h('h2',null,say('Ecosystem volume')),
      h('span',{role:'status'},say(waiting?'Loading…':'Trades are still being counted')),
      !waiting && h('button',{type:'button',onClick:retry},say('Try again')));
  }
  function Timeline({bars,range,end,money}) {
    const [pick,select] = React.useState(null);
    const index = pick ?? bars.length-1;
    const minutes = ranges[range][0]/bars.length;
    const fmt = new Intl.DateTimeFormat(numberLocale(),{hour:'numeric',minute:'2-digit'});
    const date = new Intl.DateTimeFormat(numberLocale(),{month:'short',day:'numeric'});
    const timeAt = i => end-(bars.length-i)*minutes*60000;
    const clock = i => fmt.format(timeAt(i));
    // Keep both endpoints on one line even in a narrow wallet view. A
    // wrapping date can otherwise move the next control during a pointer tap.
    const edge = i => range === '24h' ? date.format(timeAt(i)) : clock(i);
    const interval = clock(index)+' – '+clock(index+1);
    const maximum = Math.max(...bars.map(Number));
    const position = event => {
      const rect = event.currentTarget.getBoundingClientRect();
      select(Math.max(0,Math.min(bars.length-1,Math.floor((event.clientX-rect.left)*bars.length/rect.width))));
    };
    const keys = event => {
      const next = {ArrowLeft:index-1,ArrowDown:index-1,ArrowRight:index+1,ArrowUp:index+1,Home:0,End:bars.length-1};
      if (!Object.hasOwn(next,event.key)) return;
      event.preventDefault();
      select(Math.max(0,Math.min(bars.length-1,next[event.key])));
    };
    return h('div',{className:'eco-graph'},
      h('div',{className:'eco-bars',role:'slider',tabIndex:0,'aria-label':say('Trading volume'),
        'aria-valuemin':1,'aria-valuemax':bars.length,'aria-valuenow':index+1,
        'aria-valuetext':interval+' · '+money(bars[index]).text,
        onKeyDown:keys,onFocus:()=>select(v=>v ?? bars.length-1),onBlur:()=>select(null),
        onPointerDown:position,onPointerMove:position,onPointerCancel:()=>select(null),
        onPointerLeave:event=>{if (event.pointerType==='mouse') select(null);}},
        bars.map((v,i)=>h('span',{key:i,className:i===pick?'is-active':'','aria-hidden':true},
          h('i',{style:{height:(maximum?100*Number(v)/maximum:0)+'%'},className:v==='0'?'is-empty':''})))),
      h('div',{className:'eco-axis',translate:'no'},pick === null
        ? [h('span',{key:'a'},edge(0)),h('span',{key:'b'},edge(bars.length))]
        : [h('span',{key:'a'},interval),h('strong',{key:'b'},money(bars[index]).text)]));
  }

  return function EcosystemVolume() {
    const currency = kit.useMoney();
    const [state,set] = React.useState({waiting:true});
    const [range,choose] = React.useState('24h');
    const [turn,retry] = React.useState(0);
    React.useEffect(()=>{
      let live=true, timer, controller;
      const stop=()=>{ clearTimeout(timer); controller?.abort(); };
      const read=async()=>{
        stop();
        if (!live || page?.hidden) return;
        const task=controller=new AbortController();
        const deadline=setTimeout(()=>task.abort(),7200);
        let result;
        try {
          const response=await fetchImpl('/.netlify/functions/ecosystem-volume',
            {signal:task.signal,credentials:'omit',redirect:'error'});
          if (!response.ok) throw Error();
          const data=await response.json();
          if (validEcosystem(data,now())) result=data;
        } catch { /* Never substitute the primary pool alone for the combined total. */ }
        finally { clearTimeout(deadline); }
        if (!live || page?.hidden || controller!==task) return;
        set(previous=>{
          const old=previous.data;
          if (result && (!old || result.slot>=old.slot)) return {data:result};
          return old && validEcosystem(old,now()) ? {data:old,delayed:true} : {};
        });
        timer=setTimeout(read,result?60000:30000);
      };
      page?.addEventListener('visibilitychange',read);
      read();
      return ()=>{live=false;stop();page?.removeEventListener('visibilitychange',read);};
    },[turn]);

    const stats=state.data;
    if (!stats) return h(Stage,{waiting:state.waiting,retry:()=>{set({waiting:true});retry(n=>n+1);}});
    const row=stats.periods[range];
    const money=(raw,compact=false)=>{
      const value=currency?.fromUsdMicros(raw,{compact});
      return value?.text && value.text!=='—' ? value : {text:compactUSD(raw,6),code:'USD'};
    };
    const total=money(row.total);
    const cutoff = new Intl.DateTimeFormat(numberLocale(),{month:'short',day:'numeric',
      hour:'numeric',minute:'2-digit',timeZoneName:'short'}).format(stats.end_ms);
    const delayed=state.delayed || now()-stats.as_of_ms>1200000;
    const labels={xrs:'XRS / xUSDC',curve:say('Launchpad curves'),graduated:say('Graduated pools')};
    const slice=venue=>{
      const value=money(row[venue]);
      return h('div',{key:venue,className:'eco-venue eco-'+venue},
        h('dt',null,h('i',{'aria-hidden':true}),venue==='xrs'
          ? h(Link,{to:'/contract/xrs-xusdc-mainnet-v1',translate:'no',title:say('Volume and fees')},labels.xrs)
          : labels[venue]),
        h('dd',{translate:'no'},value.text));
    };
    return h('section',{className:'home-panel ecosystem','aria-labelledby':'eco-heading'},
      h('div',{className:'eco-top'},
        h('h2',{id:'eco-heading'},say('Ecosystem volume')),
        h('div',{className:'eco-range',role:'group','aria-label':say('Time range')},
          Object.keys(ranges).map(key=>h('button',{key,type:'button','aria-pressed':key===range,
            onClick:()=>choose(key)},key==='all'?say('All time'):key)))),
      h('div',{className:'eco-body'},
        h('div',{className:'eco-sum'},
          h('div',{className:'eco-total',translate:'no'},h('strong',null,'≈\u2009'+total.text),h('span',null,total.code)),
          h('div',{className:'eco-count'},say('Trades'),' ',h('b',{translate:'no'},row.trades.toLocaleString(numberLocale())))),
        row.bars ? h(Timeline,{key:range,bars:row.bars,range,end:stats.end_ms,money})
          : h('div',{className:'eco-share','aria-hidden':true},
              ...venues.map(v=>h('i',{key:v,className:'eco-'+v,style:{flexGrow:Number(row[v])}}))),
        h('dl',{className:'eco-venues'},...venues.map(slice))),
      h('div',{className:'eco-bottom'},
        h('div',null,say(delayed?'Last recorded':'Through'),' ',
          h('time',{dateTime:new Date(stats.end_ms).toISOString(),translate:'no',title:formatDateTime(stats.end_ms)},cutoff)),
        h('details',null,h('summary',null,say('How volume is measured')),
          h('p',null,say('Each trade counts once. XRS volume uses the pool price at the time shown. One xUSDC is valued at one US dollar.')),
          h('p',null,say('Transfers, wrapping and liquidity deposits are excluded.')))));
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import seed from '../data/volume-seed.json' with {type:'json'};
import {ecosystemVolume} from '../src/ecosystem-volume.mjs';
import {createEcosystemFunction} from '../netlify/functions/ecosystem-volume.mjs';

const minute = 30_000_000, ms = minute * 60000 + 10000, now = ms + 600000;
const t = (value, n) => ({trades:n,xusdc_raw:String(value),xrs_raw:String(value*1000),fee_xrs_raw:'0',fee_xusdc_raw:'0'});
// 1 XRS = 2 xUSDC here. Include a swap in the partial minute on each source,
// plus an older trade beyond the day. Only the all-time amount includes it.
const volume = {...seed,through:{...seed.through,ms,reserve_a:'1000000000',reserve_b:'2000000'},
  all:t(18000000,5), minutes:[[minute-1440,t(2000000,1)],[minute-360,t(3000000,1)],
    [minute-1,t(5000000,1)],[minute,t(7000000,1)]]};
const feed={chain_id:seed.chain_id,final_slot:seed.through.slot+7,as_of_ms:now,coins:3,first_minute:minute-1440,
  all:{trades:7,curve_xrs_raw:'17000000000',pool_xrs_raw:'30000000000'},
  minutes:[[minute-1440,'3000000000','0',1],[minute-360,'5000000000','0',1],
    [minute-60,'0','13000000000',2],[minute,'7000000000','0',1],[minute+1,'0','17000000000',1]]};
const get = data => async () => Response.json({data});
const openStore=async()=>({getWithMetadata:async()=>({etag:'m',data:JSON.stringify({volume})})});
const url='https://explorer.xerisweb.com/.netlify/functions/ecosystem-volume';
const request=new Request(url);
test('common end, inclusive starts, one leg per swap, and no future trades in any range',()=>{
  const out=ecosystemVolume(volume,feed,now);
  assert.equal(out.end_ms,minute*60000);
  assert.deepEqual(out.periods.all,{total:'57000000',xrs:'11000000',curve:'20000000',graduated:'26000000',trades:9});
  for(const [key,total,trades,bins] of [['24h',52000000,7,24],['6h',44000000,5,24],['1h',31000000,3,12]]) {
    const row=out.periods[key];
    assert.equal(row.total,String(total));
    assert.equal(row.trades,trades);
    assert.equal(row.bars.length,bins);
    assert.equal(row.bars.reduce((acc,v)=>acc+BigInt(v),0n),BigInt(total));
    assert.equal(row.bars.at(-1),key==='24h'?'31000000':'5000000');
  }
});

test('no number on an incomplete feed, crossed network, unaligned slots, stale data, bad totals or duplicates',()=>{
  for(const patch of [{chain_id:'testnet'},{coins:0},{coins:-1},{final_slot:seed.through.slot-1},{as_of_ms:now-180001},
      {as_of_ms:now+10000},{first_minute:minute-1439},{minutes:[...feed.minutes,feed.minutes.at(-1)]},
      {minutes:[[minute,'1','0',0]]},{minutes:[[minute,'-1','0',1]]},{minutes:[[minute,'0','0',1]]},
      {minutes:[[minute+11,'1','0',1]]},{minutes:[[minute,'2.3','0',1]]},
      {all:{...feed.all,trades:2}},{all:{...feed.all,pool_xrs_raw:'1'}}])
    assert.throws(()=>ecosystemVolume(volume,{...feed,...patch},now));
  assert.throws(()=>ecosystemVolume(volume,null,now));
  assert.throws(()=>ecosystemVolume(volume,feed,now+60*60000));
});
test('preserves very large values, distinguishes zero from unavailable, rounds after summing a whole venue',()=>{
  const huge='10000000000000000000000001';
  const stats=ecosystemVolume(volume,{...feed,minutes:[],all:{trades:1,curve_xrs_raw:huge,pool_xrs_raw:'0'}},now);
  assert.equal(stats.periods.all.curve,'20000000000000000000000');
  assert.equal(stats.periods['24h'].curve,'0');
  const zero=ecosystemVolume({...volume,minutes:[],all:t(0,0)},
    {...feed,coins:0,minutes:[],all:{trades:0,curve_xrs_raw:'0',pool_xrs_raw:'0'}},now);
  assert.equal(zero.periods['1h'].total,'0');
});
test('one fixed public read, no visitor inputs or provider text, bounded response, short shared cache',async()=>{
  let calls=0;
  const run=createEcosystemFunction({now:()=>now,openStore,get:async (source,opts)=>{
    calls++;
    assert.equal(source,'https://launchpad.xerisweb.com/api/v1/market-volume');
    assert.equal(opts.redirect,'error');assert.equal(opts.credentials,'omit');
    return Response.json({data:feed,other:'private'});
  }});
  assert.equal((await run(new Request(url+'?pool=anything'))).status,400);
  assert.equal((await run(new Request(url,{method:'POST'}))).status,405);
  const ok=await run(request);
  assert.equal(ok.status,200);
  assert.match(ok.headers.get('netlify-cdn-cache-control'),/s-maxage=60/);
  assert.deepEqual(await ok.json(),ecosystemVolume(volume,feed,now));
  assert.equal(calls,1);
  for (const read of [get(null),async()=>new Response('provider text'),async()=>{throw Error('provider text');},
      async()=>Response.json({data:feed,huge:'x'.repeat(270000)}),async()=>new Promise(()=>{})]) {
    const res=await createEcosystemFunction({openStore,get:read,now:()=>now,timeout:30})(request);
    assert.equal(res.status,503);
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.deepEqual(await res.json(),{error:'unavailable'});
  }
});

import {validEcosystem} from '../src/ecosystem-views.mjs';
test('the dashboard rejects stale or internally inconsistent money and chart data',()=>{
  const good=ecosystemVolume(volume,feed,now);
  assert.equal(validEcosystem(good,now),true);
  assert.equal(validEcosystem(good,ms+3600000),false);
  for (const change of [
    x=>{x.end_ms+=1;},x=>{x.periods.all.trades=-1;},x=>{x.periods['24h'].total='190000';},
    x=>{x.periods['24h'].bars[0]='30300';},x=>{x.periods['6h'].bars.splice(1,1);},
    x=>{x.periods['1h'].xrs='4.5';},x=>{delete x.periods.all;},x=>{x.chain_id='testnet';}
  ]){
    const detail=structuredClone(good);
    change(detail);
    assert.equal(validEcosystem(detail,now),false);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {validateAccountAges,validateAccountPrice,validateStoredAccountPrice,accountUSD,sortAccounts,accountFirstSeen} from '../src/accounts.mjs';
import {createExplorerAPI} from '../src/explorer-api.mjs';
import {routeRequest} from '../src/proxy.mjs';
const now=1795561609448;
const quote={numerator:'20101886',denominator:'1412242079735',observedAtMs:String(now),expiresAtMs:String(now+20000)};
const feed={schema_version:'2',chain_id:'xeris-mainnet-v4',status:'ready',observed_at_ms:quote.observedAtMs,expires_at_ms:quote.expiresAtMs,
  market:{token_id:'native_xrs',decimals:'9',quote_token_id:'xeris_usdc',quote_decimals:'6',price_pool_id:'xrs-xusdc-mainnet-v1',price_basis:'pool_spot',price_quote_raw_numerator:quote.numerator,price_xrs_raw_denominator:quote.denominator}};
const a='4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL',b='6Vci5FsC9YAdHQo74ARMME7RA25ab4chfFzAv3UMb7tw';
const ages={basis:'earliest_indexed_activity',generation:'a'.repeat(64),coverage:{chain_id:'xeris-mainnet-v4',indexed_from:1,tip:{slot:52200}},truncated:false,
  data:[{address:a,first_seen_slot:1,first_seen_timestamp_ms:now-100000},{address:b,first_seen_slot:32924,first_seen_timestamp_ms:now-50000}]};
test('USD estimates use exact raw balances and verified reserve ratio, including tiny and zero values',()=>{
  assert.equal(accountUSD('198999000000',quote,now),'$2.83');
  assert.equal(accountUSD('200165828090408815',quote,now),'$2,849,164.97');
  assert.equal(accountUSD('96000000',quote,now),'<$0.01');
  assert.equal(accountUSD('0',quote,now),'$0.00');
  assert.equal(accountUSD(200165828090408815,quote,now),null);
  assert.equal(accountUSD('18446744073709551616',quote,now),null);
});
test('last verified quotes remain displayable while refresh waits and invalid prices never become zero',()=>{
  assert.deepEqual(validateAccountPrice(feed,now),quote);
  assert.deepEqual(validateStoredAccountPrice(feed,now+86400000),{...quote,stale:true});
  assert.equal(accountUSD('198999000000',quote,now+19999),'$2.83');
  assert.equal(accountUSD('198999000000',quote,now+20000),'$2.83');
  assert.equal(accountUSD('198999000000',quote,now+86400000),'$2.83');
  for(const changed of [{chain_id:'testnet'},{expires_at_ms:String(now)},{expires_at_ms:String(now+20001)},{observed_at_ms:String(now+2001)},
    {market:{...feed.market,price_xrs_raw_denominator:'0'}},{market:{...feed.market,quote_token_id:'unverified'}},{market:{...feed.market,price_basis:'fixed'}}])
    assert.throws(()=>validateAccountPrice({...feed,...changed},now));
});
test('a verified cached feed restores the last market value across a transient reload outage',async()=>{
  const values=new Map(),cacheStorage={getItem:key=>values.has(key)?values.get(key):null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)};
  const headers={'x-xeris-network':'mainnet','x-xeris-chain-id':'xeris-mainnet-v4'};let offline=false;
  const fetchImpl=async url=>{
    if(offline)throw new TypeError('Synthetic outage');
    if(url.endsWith('/identity/checkpoint'))return new Response(JSON.stringify({success:true,data:{slot:27201,hash:'0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3'}}),{headers});
    if(url.endsWith('/market/supply'))return new Response(JSON.stringify(feed),{headers});
    throw new Error('Unexpected route');
  };
  const live=createExplorerAPI('mainnet',{cacheStorage,fetchImpl,now:()=>now});
  assert.deepEqual(await live.accountPrice(),quote);
  offline=true;
  const retained=createExplorerAPI('mainnet',{cacheStorage,fetchImpl,now:()=>now+86400000});
  const restored=await retained.accountPrice();
  assert.deepEqual(restored,{...quote,stale:true});
  assert.equal(accountUSD('198999000000',restored,now+86400000),'$2.83');
});
test('a first-recorded list kept from an earlier visit, or marked stale by the proxy, is said to be behind the chain',async()=>{
  const values=new Map(),cacheStorage={getItem:key=>values.has(key)?values.get(key):null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key),
    get length(){return values.size;},key:index=>[...values.keys()][index]??null};
  const headers={'x-xeris-network':'mainnet','x-xeris-chain-id':'xeris-mainnet-v4'};let mode='live';
  const fetchImpl=async url=>{
    if(url.endsWith('/identity/checkpoint'))return new Response(JSON.stringify({success:true,data:{slot:27201,hash:'0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3'}}),{headers});
    if(url.endsWith('/history/accounts')){
      if(mode==='down')return new Response('',{status:503,headers});
      return new Response(JSON.stringify(ages),{headers:mode==='marked'?{...headers,'x-xeris-data-state':'stale'}:headers});
    }
    throw new Error('Unexpected route');
  };
  const live=createExplorerAPI('mainnet',{cacheStorage,fetchImpl,now:()=>now});
  assert.equal((await live.accountAges()).stale,false);
  mode='down';
  const later=createExplorerAPI('mainnet',{cacheStorage,fetchImpl,now:()=>now+86400000});
  const kept=await later.accountAges();
  assert.equal(kept.data.length,2,'the kept list is still given');
  assert.equal(kept.stale,true);
  mode='marked';
  assert.equal((await createExplorerAPI('mainnet',{cacheStorage:null,fetchImpl,now:()=>now}).accountAges()).stale,true);
  // A fresh answer after that is current again.
  mode='live';
  assert.equal((await createExplorerAPI('mainnet',{cacheStorage,fetchImpl,now:()=>now}).accountAges()).stale,false);
});
test('default order is oldest recorded activity regardless of balances; unknown age is last in both directions',()=>{
  const entries=[[b,'2000000000000'],['unknown','99999999999999999'],[a,'1']];
  assert.deepEqual(sortAccounts(entries,ages.data).map(v=>v[0]),[a,b,'unknown']);
  assert.deepEqual(sortAccounts(entries,ages.data,'age','desc').map(v=>v[0]),[b,a,'unknown']);
  assert.deepEqual(sortAccounts(entries,ages.data,'balance','desc').map(v=>v[0]),['unknown',b,a]);
  assert.deepEqual(entries[0],[b,'2000000000000']);
});
test('age metadata must bind to mainnet coverage and preserves missing dates honestly',()=>{
  assert.equal(validateAccountAges(ages).data[1].first_seen_slot,32924);
  // The archive's mark that the list is behind the chain is kept, so a view can tell an old list from a current one.
  assert.equal(validateAccountAges(ages).stale,false);
  assert.equal(validateAccountAges({...ages,coverage:{...ages.coverage,stale:true}}).stale,true);
  assert.match(accountFirstSeen(ages.data[0]),/2026.*UTC$/);
  assert.equal(accountFirstSeen(null),'Unavailable');
  const withoutDate={...ages.data[0],first_seen_timestamp_ms:null};
  assert.equal(validateAccountAges({...ages,data:[withoutDate]}).data[0].first_seen_slot,1);
  assert.equal(accountFirstSeen(withoutDate),'Block 1');
  for(const changed of [{coverage:{...ages.coverage,chain_id:'testnet'}},{data:[ages.data[0],ages.data[0]]},{data:[{...ages.data[0],first_seen_slot:60000}]},
    {data:[{...ages.data[0],first_seen_timestamp_ms:NaN}]},{basis:'creation'}]) assert.throws(()=>validateAccountAges({...ages,...changed}));
});
test('Testnet never queries Mainnet pricing or account age routes',async()=>{
  let calls=0;const api=createExplorerAPI('testnet',{fetchImpl:async()=>{calls++;throw Error('not allowed');}});
  assert.equal(await api.accountPrice(),null);assert.deepEqual(await api.accountAges(),{data:[],basis:'unavailable',truncated:false});assert.equal(calls,0);
});
test('age proxy exposes only the fixed mainnet readonly endpoint without query overrides',()=>{
  assert.equal(routeRequest('/networks/mainnet/history/accounts').url,'https://explorer-api.xerisweb.com/history/accounts');
  for(const path of ['/networks/testnet/history/accounts','/networks/mainnet/history/accounts?limit=100','/networks/mainnet/history/accounts?after=x'])assert.throws(()=>routeRequest(path));
  assert.throws(()=>routeRequest('/networks/mainnet/history/accounts','POST','{}'));
});
test('the top-bar price and the page share one live supply answer for a few seconds, never past its validity',async()=>{
  const headers={'x-xeris-network':'mainnet','x-xeris-chain-id':'xeris-mainnet-v4'};
  let clock=now,age=null,validity=20000,offline=false,dataState=null,supplyReads=0;
  const fetchImpl=async url=>{
    if(url.endsWith('/identity/checkpoint'))return new Response(JSON.stringify({success:true,data:{slot:27201,hash:'0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3'}}),{headers});
    if(url.endsWith('/v2/stats'))return new Response(JSON.stringify({success:true,data:{current_slot:51000,validator_count:3}}),{headers});
    if(url.endsWith('/market/supply')){
      supplyReads++;if(offline)throw new TypeError('Synthetic outage');
      const observed=clock-(age===null?0:Number(age)*1000);
      const body={...feed,observed_at_ms:String(observed),expires_at_ms:String(observed+validity),
        supply:{basis:'unlocked_on_chain_v2',circulating_raw:'200165828090408815'}};
      return new Response(JSON.stringify(body),{headers:{...headers,'x-xeris-observed-at':String(observed),...(age===null?{}:{age}),...(dataState?{'x-xeris-data-state':dataState}:{})}});
    }
    throw new Error('Unexpected route');
  };
  const values=new Map(),cacheStorage={getItem:key=>values.has(key)?values.get(key):null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)};
  const api=createExplorerAPI('mainnet',{cacheStorage,fetchImpl,now:()=>clock});
  // The page's statistics and the top-bar price a moment apart: one read.
  assert.equal((await api.stats()).circulating_supply,'200165828090408815');
  clock+=1200;assert.equal((await api.accountPrice()).observedAtMs,String(now));
  assert.equal(supplyReads,1);
  // The next poll, seconds later, reads the feed again.
  clock+=4000;await api.accountPrice();assert.equal(supplyReads,2);
  // A shared answer already 4 s old is reused for only one more second.
  clock+=10_000;age='4';await api.stats();assert.equal(supplyReads,3);
  clock+=900;await api.accountPrice();assert.equal(supplyReads,3);
  clock+=200;await api.accountPrice();assert.equal(supplyReads,4);
  // An answer that expires by this clock within the window is not handed out again.
  clock+=10_000;age=null;validity=1000;await api.stats();clock+=1500;await api.accountPrice();assert.equal(supplyReads,6);
  // A copy the proxy marks stale is never reused either, however recent its own time.
  clock+=10_000;validity=20000;dataState='stale';
  assert.equal((await api.stats()).supply_stale,true);clock+=500;await api.accountPrice();
  assert.equal(supplyReads,8);dataState=null;
  // A kept copy served during an outage is never reused: each caller asks the feed again.
  clock+=10_000;offline=true;
  assert.equal((await api.accountPrice()).stale,true);assert.equal((await api.stats()).supply_stale,true);
  assert.equal(supplyReads,10);
});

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

// ---- The shared list of every Mainnet wallet, as the browser reads and checks it ----
import {validateAccountsSnapshot as checkList,SNAPSHOT_FLAGS,ACCOUNTS_SNAPSHOT_PATH,MAX_SNAPSHOT_ROWS} from '../src/accounts.mjs';
const listBody=(rows,extra={})=>({schema:'xeris-accounts-snapshot-v2',network:'mainnet',chain_id:'xeris-mainnet-v4',updated_at_ms:now,
  node:{slot:400000,total_accounts:308,total_transactions:1154,validator_count:3},
  listing:{status:'complete',tip_slot:399990,through_slot:399990,count:rows.length,truncated:false,limit:40000,listed_at_ms:now,stale:false},
  archive:{tip_slot:399990,stale:false},largest:{slot:400000,count:100,excluded_entries:2},tracking:{through_slot:399990,gap_slot:0},
  balances:{read:0,pending:0,rechecking:0,total_raw:'0',oldest_slot:null,newest_slot:null,recheck_after_ms:3600000},
  counts:{listed:rows.length,unlisted:0,node_total_accounts:308},refresh:{poll_after_ms:60000,last_errors:[]},
  columns:['address','balance_raw','balance_slot','first_seen_slot','first_seen_timestamp_ms','flags'],rows,...extra});
const listRows=[[a,'8050259211663691',400000,1,now-100000,SNAPSHOT_FLAGS.validator|SNAPSHOT_FLAGS.largest],[b,null,null,32924,now-50000,0],
  ['6YQ5q7LgXLyjVbedgD62175zRgFaPoD7sjmZe7Ad7ySa','7800001000000000',399950,null,null,SNAPSHOT_FLAGS.unlisted|SNAPSHOT_FLAGS.rechecking]];
test('the shared list is checked field by field: rows keep exact digits, the block each was read at, and its own counts',()=>{
  const list=checkList(listBody(listRows));
  assert.equal(list.rows.length,3);assert.deepEqual(list.rows[0],{address:a,raw:'8050259211663691',slot:400000,firstSeenSlot:1,firstSeenMs:now-100000,flags:3});
  assert.deepEqual(list.counts,{listed:3,pending:1,rechecking:1,unlisted:1,oldestSlot:399950,newestSlot:400000});
  assert.deepEqual(list.largest,{slot:400000,count:100,excluded:2});assert.equal(list.pollAfterMs,60000);assert.equal(list.node.totalAccounts,308);
  for(const broken of [{schema:'v1'},{network:'testnet'},{chain_id:'other'},{rows:[listRows[0],listRows[0]]},{rows:[[a,'1.5',1,1,null,0]]},{rows:[[a,'18446744073709551616',1,1,null,0]]},
    {rows:[[a,'5',null,1,null,0]]},{rows:[[b,null,null,1,null,SNAPSHOT_FLAGS.rechecking]]},{rows:[[a,'5',1,7,null,SNAPSHOT_FLAGS.unlisted]]},{rows:[[a,'5',1,1,null,32]]},
    {rows:[[b,null,null,1,null,SNAPSHOT_FLAGS.exposed]]},{rows:[[a,'5',1,1,null,SNAPSHOT_FLAGS.exposed|SNAPSHOT_FLAGS.rechecking]]},
    {rows:[['not-an-address','5',1,1,null,0]]},{columns:['address']},{listing:{status:'complete',tip_slot:null,through_slot:null,count:null,truncated:false,limit:1,listed_at_ms:null,stale:false}},
    {listing:{status:'done',tip_slot:1,through_slot:1,count:1,truncated:false,limit:1,listed_at_ms:1,stale:false}},{refresh:{}},{largest:{slot:1,count:1,excluded_entries:2}}])
    assert.throws(()=>checkList(listBody(listRows,broken)),undefined,JSON.stringify(broken));
  assert.throws(()=>checkList({...listBody([]),rows:{length:MAX_SNAPSHOT_ROWS+1}}));
});
test('the shared list says how old a balance may be, through which block matching has checked and when that block was made, and, when it matters, the last block with effects it could not trace; all optional',()=>{
  const list=checkList(listBody(listRows));
  assert.deepEqual([list.recheckAfterMs,list.unattributedSlot,list.throughSlot,list.checkedThroughMs,list.matchClock],[3600000,null,399990,null,false]);
  const traced=checkList(listBody([[a,'5',399940,1,null,SNAPSHOT_FLAGS.exposed],...listRows.slice(1)],
    {tracking:{through_slot:399990,checked_through_ms:now-62000,gap_slot:0,unattributed_slot:399950}}));
  assert.deepEqual([traced.unattributedSlot,traced.throughSlot,traced.checkedThroughMs,traced.matchClock],[399950,399990,now-62000,true]);
  assert.equal(traced.rows[0].flags,SNAPSHOT_FLAGS.exposed);
  // A block not known since the list began says so with null.
  const never=checkList(listBody(listRows,{tracking:{through_slot:null,checked_through_ms:null,gap_slot:0}}));
  assert.deepEqual([never.throughSlot,never.checkedThroughMs,never.matchClock],[null,null,true]);
  // An answer from before these fields still reads.
  const older=listBody(listRows);delete older.balances;
  assert.deepEqual([checkList(older).recheckAfterMs,checkList(older).unattributedSlot],[null,null]);
  for(const broken of [{balances:{recheck_after_ms:0}},{balances:{recheck_after_ms:'3600000'}},{balances:[]},{tracking:{through_slot:1,gap_slot:0,unattributed_slot:'5'}},
    {tracking:{through_slot:1,gap_slot:0,unattributed_slot:-1}},{tracking:{through_slot:1,gap_slot:0,checked_through_ms:'5'}},{tracking:{through_slot:1,gap_slot:0,checked_through_ms:-1}}])
    assert.throws(()=>checkList(listBody(listRows,broken)),undefined,JSON.stringify(broken));
});
test('accountsSnapshot(): one read of the site\'s own function, sent again only when it changed, never kept in storage',async()=>{
  const headers={'x-xeris-network':'mainnet','x-xeris-chain-id':'xeris-mainnet-v4'};let mode='ok',asked=[],clock=now;
  const fetchImpl=async(url,init={})=>{
    if(url.endsWith('/identity/checkpoint'))return new Response(JSON.stringify({success:true,data:{slot:27201,hash:'0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3'}}),{headers});
    assert.equal(url,ACCOUNTS_SNAPSHOT_PATH);asked.push(init.headers?.['if-none-match']??null);
    assert.equal(init.cache,'no-store');assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error');
    if(mode==='building')return new Response(JSON.stringify({schema:'xeris-accounts-snapshot-v2',status:'building'}),{status:503,headers:{...headers,'retry-after':'5'}});
    if(mode==='busy')return new Response('',{status:503,headers});
    if(mode==='missing')return new Response('',{status:404});
    if(mode==='plain304')return new Response(null,{status:304});
    if(mode==='other304')return new Response(null,{status:304,headers:{'x-xeris-network':'testnet'}});
    if(init.headers?.['if-none-match']==='"acc2-1"')return new Response(null,{status:304,headers:{...headers,'x-xeris-snapshot-age':'4',age:'2'}});
    if(mode==='unbound')return new Response(JSON.stringify(listBody(listRows)),{headers:{'x-xeris-network':'mainnet'}});
    if(mode==='huge')return new Response('x',{headers:{...headers,'content-length':'7000000'}});
    if(mode==='bad')return new Response(JSON.stringify(listBody(listRows,{rows:[[a,'1.5',1,1,null,0]]})),{headers});
    return new Response(JSON.stringify(listBody(listRows)),{headers:{...headers,etag:'"acc2-1"','x-xeris-snapshot-age':'3'}});
  };
  const values=new Map(),cacheStorage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)};
  const api=createExplorerAPI('mainnet',{cacheStorage,fetchImpl,now:()=>clock});
  const first=await api.accountsSnapshot();
  assert.equal(first.etag,'"acc2-1"');assert.equal(first.snapshot.rows.length,3);assert.equal(first.observedAtMs,now-3000);
  assert.equal(values.size>0?[...values.keys()].some(key=>key.includes('accounts')):false,false,'the list is never written to storage');
  const same=await api.accountsSnapshot({etag:first.etag});
  // Unchanged is the same write: it keeps the time its whole answer gave, whatever the 304's own age says.
  assert.deepEqual(same,{notModified:true,etag:'"acc2-1"',observedAtMs:now-3000,stale:false,refreshing:false,refreshAsked:false});
  assert.deepEqual(asked,[null,'"acc2-1"']);
  // Two callers at once share one read.
  asked=[];await Promise.all([api.accountsSnapshot(),api.accountsSnapshot()]);assert.equal(asked.length,1);
  // A CDN's 304 without the function's headers is still "unchanged"; one naming another network is refused.
  mode='plain304';assert.equal((await api.accountsSnapshot({etag:'"acc2-9"'})).notModified,true);
  mode='other304';await assert.rejects(api.accountsSnapshot({etag:'"acc2-9"'}),error=>error.code==='INVALID_RESPONSE');
  mode='building';await assert.rejects(api.accountsSnapshot(),error=>error.code==='PREPARING'&&error.retryable&&error.retryAfterMs===5000);
  mode='busy';await assert.rejects(api.accountsSnapshot(),error=>error.code==='HTTP_ERROR'&&error.retryable);
  mode='missing';await assert.rejects(api.accountsSnapshot(),error=>error.code==='UNSUPPORTED_ENDPOINT');
  mode='unbound';await assert.rejects(api.accountsSnapshot(),error=>error.code==='NETWORK_MISMATCH');
  mode='huge';await assert.rejects(api.accountsSnapshot(),error=>error.code==='INVALID_RESPONSE');
  mode='bad';await assert.rejects(api.accountsSnapshot(),error=>error.code==='INVALID_RESPONSE');
  // The other paths of the API keep working: an unbound answer here latches nothing.
  mode='ok';assert.equal((await api.accountsSnapshot()).snapshot.rows.length,3);
  // Testnet has no shared list.
  await assert.rejects(createExplorerAPI('testnet',{cacheStorage:null,fetchImpl}).accountsSnapshot(),error=>error.code==='UNSUPPORTED_ENDPOINT');
});
test('accountsSnapshot(): every answer, an unchanged one too, tells onFreshness how old the list is, and says when a newer one is being written: as an excuse for a minute at most, and as asked for as long as the server says it',async()=>{
  const headers={'x-xeris-network':'mainnet','x-xeris-chain-id':'xeris-mainnet-v4'};let clock=now,extra={},plain=false;const seen=[];
  const fetchImpl=async(url,init={})=>{
    if(url.endsWith('/identity/checkpoint'))return new Response(JSON.stringify({success:true,data:{slot:27201,hash:'0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3'}}),{headers});
    if(init.headers?.['if-none-match'])return new Response(null,{status:304,headers:plain?{}:{...headers,etag:'"acc2-1"',...extra}});
    return new Response(JSON.stringify(listBody(listRows)),{headers:{...headers,etag:'"acc2-1"',...extra}});
  };
  const api=createExplorerAPI('mainnet',{cacheStorage:null,fetchImpl,now:()=>clock,onFreshness:event=>seen.push(event)});
  // The server's headers for a list written `age` seconds ago (x-xeris-observed-at names it), stale or not, being refreshed or not.
  const said=(age,{stale=false,refreshing=false,written=clock-age*1000}={})=>({'x-xeris-snapshot-age':String(age),'x-xeris-observed-at':String(written),
    ...(stale?{'x-xeris-data-state':'stale'}:{}),...(refreshing?{'x-xeris-refreshing':'1'}:{})});
  // A list written 20 s ago, with a newer one being written: live, and "refreshing".
  extra=said(20,{refreshing:true});
  const first=await api.accountsSnapshot();
  assert.deepEqual([first.stale,first.refreshing,first.refreshAsked,first.observedAtMs],[false,true,true,now-20_000]);
  assert.deepEqual(seen.at(-1),{state:'live',observedAtMs:now-20_000,path:ACCOUNTS_SNAPSHOT_PATH});
  // After a quiet spell the first answer is a stale list being refreshed: the newer one follows within seconds, so that is
  // no delay of the site yet (the page's own lines say how far behind the list is).
  clock+=600_000;const quiet=clock-400_000;extra=said(400,{stale:true,refreshing:true,written:quiet});
  const woke=await api.accountsSnapshot();
  assert.deepEqual([woke.stale,woke.refreshing,woke.observedAtMs],[true,true,clock-400_000]);
  assert.equal(seen.at(-1).state,'live');
  clock+=30_000;extra=said(430,{stale:true,refreshing:true,written:quiet});
  const unchanged=await api.accountsSnapshot({etag:'"acc2-1"'});
  assert.deepEqual(unchanged,{notModified:true,etag:'"acc2-1"',observedAtMs:quiet,stale:true,refreshing:true,refreshAsked:true});
  assert.equal(seen.at(-1).state,'live');
  // A refresh that keeps failing: the server says "refreshing" on every due answer, but a minute after this client first
  // heard it of that list, the same stale list is a delay of the site. The server still asked for a newer list, so the
  // page keeps asking again soon (refreshAsked).
  for(const wait of [31_000,60_000,600_000]){
    clock+=wait;extra=said(Math.round((clock-quiet)/1000),{stale:true,refreshing:true,written:quiet});
    const still=await api.accountsSnapshot({etag:'"acc2-1"'});
    assert.deepEqual([still.stale,still.refreshing,still.refreshAsked],[true,false,true],String(wait));
    assert.deepEqual(seen.at(-1),{state:'stale',observedAtMs:quiet,path:ACCOUNTS_SNAPSHOT_PATH});
  }
  // A newer list, being refreshed again after another quiet spell: excused again, for its own minute.
  clock+=60_000;const later=clock-330_000;extra=said(330,{stale:true,refreshing:true,written:later});
  const next=await api.accountsSnapshot();
  assert.deepEqual([next.stale,next.refreshing],[true,true]);assert.equal(seen.at(-1).state,'live');
  // Without a newer one being written, a stale list is a delay at once; a "refreshing" that does not name its list is no excuse.
  extra=said(330,{stale:true,written:later});
  const settled=await api.accountsSnapshot({etag:'"acc2-1"'});
  assert.deepEqual([settled.stale,settled.refreshing,settled.refreshAsked],[true,false,false]);
  assert.deepEqual(seen.at(-1),{state:'stale',observedAtMs:later,path:ACCOUNTS_SNAPSHOT_PATH});
  extra={'x-xeris-snapshot-age':'330','x-xeris-data-state':'stale','x-xeris-refreshing':'1'};
  const unnamed=await api.accountsSnapshot();
  assert.deepEqual([unnamed.stale,unnamed.refreshing,unnamed.refreshAsked],[true,false,true]);assert.equal(seen.at(-1).state,'stale');
  // A CDN's bare 304 carries none of the server's headers: the list's own age says it is stale.
  plain=true;
  const bare=await api.accountsSnapshot({etag:first.etag});
  assert.deepEqual([bare.stale,bare.refreshing,bare.refreshAsked],[true,false,false]);
  assert.equal(seen.filter(event=>event.path===ACCOUNTS_SNAPSHOT_PATH).length,10,'one event per answer');
  // A callback that throws never costs the answer.
  const loud=createExplorerAPI('mainnet',{cacheStorage:null,fetchImpl,now:()=>clock,onFreshness:()=>{throw new Error('presentation');}});
  plain=false;extra={};
  assert.equal((await loud.accountsSnapshot()).snapshot.rows.length,3);
});

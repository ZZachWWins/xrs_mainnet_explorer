import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createExplorerAPI} from '../src/explorer-api.mjs';
import {NETWORKS, rawUnits} from '../src/network.mjs';
import {transactionStatus} from '../src/view-loaders.mjs';
const reply = (data, network = 'mainnet') => new Response(JSON.stringify({success:true,data}), {headers:{'x-xeris-network':network,
  ...(network === 'mainnet' ? {'x-xeris-chain-id':NETWORKS.mainnet.chainId} : {})}});
const make = handler => createExplorerAPI('mainnet', {fetchImpl:async url => url.endsWith('/identity/checkpoint')
  ? reply({slot:27201,hash:NETWORKS.mainnet.checkpointHash}) : handler(url)});
const tick = () => new Promise(resolve=>setTimeout(resolve,0));

test('detail records must match the requested block, signature and account', async () => {
  const api = make(async url => reply(url.includes('/block/') ? {slot:5} : url.includes('/tx/') ? {signature:'other'} : {address:'other'}));
  await assert.rejects(api.block(6), e=>e.code==='RECORD_MISMATCH');
  await assert.rejects(api.transaction('wanted'), e=>e.code==='RECORD_MISMATCH');
  await assert.rejects(api.account('wanted'), e=>e.code==='RECORD_MISMATCH');
  assert.equal((await api.block('5')).slot,5);
});
test('a wrong network header after startup stops subsequent reads', async () => {
  let calls=0;
  const api=make(async()=>{calls++;return reply([], 'testnet');});
  await api.ready();
  await assert.rejects(api.validators(),e=>e.code==='NETWORK_MISMATCH');
  await assert.rejects(api.token('xeris_usdc'),e=>e.code==='NETWORK_MISMATCH');
  await assert.rejects(api.page('tokens'),e=>e.code==='NETWORK_MISMATCH');
  assert.equal(calls,1);
});
test('in-flight records and optional supply cannot bypass a newly latched network failure', async () => {
  let resolveValidators;
  const api=make(async url=>url.endsWith('/validators')?new Promise(resolve=>{resolveValidators=resolve;}):reply([], 'testnet'));
  await api.ready();
  const pending=api.validators();
  const rejected=assert.rejects(pending,e=>e.code==='NETWORK_MISMATCH');
  await tick();
  await assert.rejects(api.page('tokens'),e=>e.code==='NETWORK_MISMATCH');
  resolveValidators(reply([{address:'old-record'}]));
  await rejected;
  const supplyMismatch=make(async url=>url.endsWith('/v2/stats')?reply({current_slot:35000,validator_count:3}):reply({},'testnet'));
  await assert.rejects(supplyMismatch.stats(),e=>e.code==='NETWORK_MISMATCH');
});
test('registry pages cannot silently exceed the requested bound or use malformed cursors', async () => {
  // An answer longer than asked is cut to the limit, and the last row kept is the next cursor.
  const long=await make(async()=>reply(Array.from({length:101},(_,i)=>({token_id:'t'+String(i).padStart(3,'0')})))).page('tokens',{limit:25});
  assert.equal(long.rows.length,25); assert.equal(long.cut,true); assert.equal(long.next,'t024');
  // A cursor that is not printable text is never sent on: the list goes on from the first text after it
  // that can be sent (so one stranger's token cannot stop it), and stops only when there is none.
  const page=await make(async()=>new Response(JSON.stringify({data:[{token_id:'a'}],next_after:'x\ny'}),{headers:{'x-xeris-network':'mainnet'}})).page('tokens');
  assert.equal(page.next,'x '); assert.equal(page.stopped,false);
  const broken=await make(async()=>new Response(JSON.stringify({data:[{token_id:'a'}],next_after:'x\ud800'}),{headers:{'x-xeris-network':'mainnet'}})).page('tokens');
  assert.equal(broken.next,null); assert.equal(broken.stopped,true);
  await assert.rejects(make(async()=>reply({})).page('tokens',{after:'x\ny'}),{code:'INVALID_REQUEST'});
});
test('reported partial/failed/unknown outcomes cannot appear as a green success',()=>{
  assert.equal(transactionStatus('confirmed').color,'text-green-400');
  assert.equal(transactionStatus('partial').label,'Partial');
  assert.equal(transactionStatus('failed').color,'text-red-400');
  for(const value of [undefined,null,'', 'unrecognized']) assert.equal(transactionStatus(value).color,'text-text-dim');
});
test('built pool formatter preserves zero-decimal and raw balances without unsafe-number rounding',()=>{
  const source=readFileSync(new URL('../dist/assets/explorer-ui.js',import.meta.url),'utf8');
  const formatter=source.slice(source.indexOf('function Sc('),source.indexOf('function pv('));
  const scope={window:{XerisExplorerFormat:rawUnits}};vm.runInNewContext(formatter,scope);
  assert.equal(scope.Sc('123456789',0),'123,456,789');
  assert.equal(scope.Sc('18446744073709551615',9),'18,446,744,073.709551615');
  assert.equal(scope.Sc('1000000',undefined),'1,000,000 raw units');
  assert.equal(scope.Sc(Number.MAX_SAFE_INTEGER+1,0),'—');
  assert.equal(rawUnits('18446744073709551616'),'—');
});
// The audit statement is said once, in full, in the footer on every route; the top bar stays clean.
test('built explorer presents the scoped security audit status on every route',()=>{
  const html=readFileSync(new URL('../dist/index.html',import.meta.url),'utf8');
  const footer=readFileSync(new URL('../dist/footer.mjs',import.meta.url),'utf8');
  assert.match(footer,/'Security audited\. Built on the CertiK-audited Xeris L1 core\.'/);
  assert.doesNotMatch(html,/SECURITY AUDITED|network-audit/);
});

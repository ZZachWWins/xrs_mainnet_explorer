import test from 'node:test';
import assert from 'node:assert/strict';
import {activityFromArchive,activityFromLive} from '../src/activity.mjs';
import {transactionFromNode} from '../src/history-views.mjs';
import {tradeAmount,tradeCall,tradeIdentity,matchTrade} from '../src/trade-details.mjs';
import {resolveTrade} from '../netlify/functions/coin-trade.mjs';

const id='coin-abcdefghij',token='lp_'+id,signer='B'.repeat(44),signature='A'.repeat(87),slot=4578;
const decoded={type:'contract_call',contract_id:id,method:'buy_tokens',args_json:{xrs_amount:3998000000000,min_tokens_out:'1017708037842617'}};
const tx={signature,slot,signer,status:'unknown',instructions:[{decoded}]};
const call=tradeCall(decoded),req=tradeIdentity(tx,call);
const coin={name:'Example coin',ticker:'COIN',id,token_id:token};
const row={sig:signature,slot,trader:signer,src:'curve',side:'buy',xrs_raw:'3998000000000',tokens_raw:'1038477589635323',fee_raw:'70764600000',final:true};
const payload={chain_id:'xeris-mainnet-v4',coin,data:[row]};

test('Launchpad calls display exact signed inputs, never a summary zero or the minimum as received',()=>{
  const live={tx_type:'contract_call:buy_tokens',details:{contract_id:id,method:'buy_tokens',args:decoded.args_json},
    from:signer,to:id,signature,block_slot:slot,status:'confirmed',amount:0,amount_xrs:0};
  for (const value of [activityFromArchive(tx),activityFromLive(live),activityFromArchive(transactionFromNode(live))]) {
    assert.equal(value.type,'Launchpad buy');assert.equal(value.kind,'contract_call');
    assert.equal(value.amount,'3,998 wXRS');assert.equal(value.to,id);assert.equal(value.token,token);
    assert.equal(value.native,false);assert.equal(value.amountRaw,null);assert.equal(value.trade.minimum,'1017708037842617');
  }
  assert.deepEqual(tradeIdentity(transactionFromNode(live),call),req);
  const result=matchTrade(req,payload);
  assert.equal(tradeAmount(result.output,result.ticker),'1,038,477.589635323 COIN');
  assert.equal(tradeAmount(result.fee,'wXRS'),'70.7646 wXRS');
  assert.equal(tradeAmount(call.minimum,'COIN'),'1,017,708.037842617 COIN');
  assert.equal(tradeAmount('18446744073709551615','COIN'),'18,446,744,073.709551615 COIN');
  assert.equal(tradeAmount(9007199254740992,'COIN'),'—');
  assert.equal(activityFromLive({...live,to:'wrong'}).trade,undefined);
  assert.equal(activityFromArchive({...tx,instructions:[...tx.instructions,...tx.instructions]}).trade,undefined);
});

test('sales show tokens in and wXRS after the included fee only once',()=>{
  const sell={...decoded,method:'sell_tokens',args_json:{token_amount:'380775239191398',min_xrs_out:'1205888751575'}};
  const sale=tradeCall(sell);
  const data=[{...row,side:'sell',xrs_raw:'1252671002845',tokens_raw:sale.input,fee_raw:'22172276749'}];
  assert.equal(activityFromArchive({...tx,instructions:[{decoded:sell}]}).units,sale.input);
  const result=matchTrade(tradeIdentity(tx,sale),{...payload,data});
  assert.equal(tradeAmount(result.output,'wXRS'),'1,230.498726096 wXRS');
  assert.equal(matchTrade({...req,...sale,minimum:'1230498726097'},{...payload,data}),null);
  const bytes=Buffer.alloc(16);
  bytes.writeBigUInt64LE(BigInt(sale.input),0);bytes.writeBigUInt64LE(BigInt(sale.minimum),8);
  const pool=tradeCall({type:'contract_call',method:'swap_a_to_b',contract_id:token+'_xrs_pool',args_base64:bytes.toString('base64')});
  assert.equal(pool.src,'pool');assert.equal(pool.input,sale.input);
  assert.deepEqual(matchTrade(tradeIdentity(tx,pool),{...payload,data:[{...data[0],src:'pool'}]}),result);
  assert.equal(tradeCall({...decoded,method:'swap_a_to_b'}),null);
});

test('unverified, ambiguous and mismatched trades stay separate from the signed call',()=>{
  for (const patch of [{signature:''},{signer:'?'},{slot:0},{status:'failed'},{status:'partial'}])
    assert.equal(tradeIdentity({...tx,...patch},call),null);
  for (const patch of [{trader:'x'},{slot:slot+1},{sig:'x'},{side:'sell'},{src:'pool'},{xrs_raw:'1'},{tokens_raw:'1'},
    {tokens_raw:'18446744073709551616'},{fee_raw:'3998000000000'},{final:'false'}])
    assert.equal(matchTrade(req,{...payload,data:[{...row,...patch}]}),null);
  for (const patch of [{data:[]},{data:[row,row]},{chain_id:'testnet'},{coin:{...coin,id:'copy'}},{coin:{...coin,token_id:'other'}}])
    assert.equal(matchTrade(req,{...payload,...patch}),null);
  assert.equal(matchTrade(req,{...payload,data:[{...row,final:false}]}).final,false);
  for(const args_json of [{},{xrs_amount:1.5},{xrs_amount:123,min_tokens_out:-1},{xrs_amount:0}])
    assert.equal(tradeCall({...decoded,args_json}),null);
});

test('trade endpoint binds the public coin, slot and signature and omits extraneous data',async()=>{
  const url='https://example.com/.netlify/functions/coin-trade?coin='+id+'&slot='+slot+'&signature='+signature;
  const read=async (path,init)=>{
    assert.equal(path,'https://launchpad.xerisweb.com/api/v1/coins/'+id+'/trades?slot='+slot+'&signature='+signature);
    assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error');assert.equal(init.headers,undefined);
    return Response.json({...payload,data:[{...row,extra:'redacted'}]});
  };
  const reply=await resolveTrade(new Request(url),read);
  assert.equal(reply.status,200);assert.deepEqual(await reply.json(),payload);
  assert.equal((await resolveTrade(new Request(url+'&slot=2'),read)).status,400);
  assert.equal((await resolveTrade(new Request(url,{method:'POST'}),read)).status,405);
  assert.equal((await resolveTrade(new Request(url),async()=>Response.json({...payload,data:[{...row,slot:1}]}))).status,502);
  assert.equal((await resolveTrade(new Request(url),async()=>Response.json({pad:'0'.repeat(16385)}))).status,503);
});

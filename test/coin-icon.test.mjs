import test from 'node:test';
import assert from 'node:assert/strict';
import {coinIcon} from '../netlify/functions/coin-icon.mjs';
import {nativeMark,tokenMark} from '../src/asset-mark.mjs';

const id = 'test-0123456789', image_id = 'a'.repeat(22);
const data = {id,token_id:'lp_'+id,name_hidden:false,picture:{status:'approved',image_id}};
const route = 'https://example.test/.netlify/functions/coin-icon?coin=';
const request = new Request(route+id);
const h = (name,props,child)=>({name,props,child});
const webp = Buffer.from('524946461600000057454250565038580a000000000000003f00003f0000','hex');

test('native XRS, wXRS, xUSDC and public launch art are distinct from ticker text',()=>{
  assert.match(nativeMark(h).props.className,/asset-xrs/);
  assert.match(tokenMark(h,'mainnet','xrs_native').props.className,/asset-wrapped/);
  assert.equal(tokenMark(h,'mainnet','xeris_usdc').child.props.src,'/logos/usdc.png');
  for(const symbol of ['XRS','USDC','TWAX','lp_'+id+'_xrs_pool',null]) assert.equal(tokenMark(h,'mainnet',symbol),null);
  assert.equal(tokenMark(h,'testnet',data.token_id),null);
  assert.equal(tokenMark(h,'mainnet',data.token_id,true),null);
  const mark = tokenMark(h,'mainnet',data.token_id);
  assert.equal(mark.props['aria-hidden'],true);
  assert.equal(mark.child.props.alt,'');
  const target = {currentTarget:{dataset:{}}};
  mark.child.props.onLoad(target);
  assert.equal(target.currentTarget.dataset.ready,'true');
  mark.child.props.onError(target);
  assert.equal(target.currentTarget.dataset.ready,undefined);
});

test('public coin id resolves a single small still image without external browser URLs',async()=>{
  const calls = [];
  const response = await coinIcon(request,async(url,options)=>{
    calls.push(url);
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    return calls.length === 1 ? Response.json({data}) : new Response(webp,{headers:{'Content-Type':'image/webp'}});
  });
  assert.deepEqual(calls,['https://launchpad.xerisweb.com/api/v1/coins/'+id,'https://launchpad.xerisweb.com/i/'+image_id+'/64']);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('Content-Type'),'image/webp');
  assert.equal(response.headers.get('X-Content-Type-Options'),'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),webp);
});

test('no image for missing, mismatched, hidden, removed or malformed public records',async()=>{
  for(const change of [{token_id:'lp_else-0123456789'},{id:'other'},{name_hidden:true},{picture:null},
    {picture:{status:'removed',image_id}},{picture:{status:'approved',image_id:'not-an-id'}}]) {
    let calls=0;
    const res=await coinIcon(request,async()=>{calls++;return Response.json({data:{...data,...change}});});
    assert.equal(res.status,204); assert.equal(calls,1);
  }
  for(const bytes of [Buffer.from('missing'),Buffer.alloc(65537),Buffer.from(webp).fill(1,24,26),Buffer.from(webp).fill(2,20,21)]) {
    const res=await coinIcon(request,async url=>url.endsWith('/64')?new Response(bytes,{headers:{'Content-Type':'image/webp'}}):Response.json({data}));
    assert.equal(res.status,204);
  }
  for(const text of ['TWAX',id+'&coin='+id,'lp_'+id,'ab/cd-'+id,'a'.repeat(60)+'-'+id]) {
    let called=false;
    const res=await coinIcon(new Request(route+text),async()=>{called=true;});
    assert.equal(res.status,400); assert.equal(called,false);
  }
});

import {visibleThumbnails,refreshThumbnail} from '../src/asset-mark.mjs';

const src = tokenMark(h,'mainnet',data.token_id).child.props.src;
function slot(url = src, top = 1, header = false) {
  return {dataset:{thumbnail:url},isConnected:true,src:url,
    closest:selector=>selector === '.record-tile' && header,
    getBoundingClientRect:()=>({left:90,right:115,top,bottom:top+25,width:25,height:25}),
    setAttribute(name,value){this[name]=value;}, getAttribute(name){return this[name];},
    removeAttribute(name){delete this[name];}};
}

test('visible transfers share one thumbnail check, with a bounded batch and token header first',()=>{
  const header = slot(src,5,true), copy = slot(), outside = slot(src,550);
  const many = Array.from({length:8},(_,i)=>slot(src.replace('test','coin'+i)));
  const batch=visibleThumbnails([...many,slot('/unknown'),outside,copy,header],{innerHeight:540,innerWidth:390},Date.now());
  assert.equal(batch.length,3);
  assert.equal(batch[0].src,src);
  assert.deepEqual(batch[0].images,[copy,header]);
  assert.equal(visibleThumbnails([slot(src,-50),outside,slot(src+'?other')],{innerHeight:540,innerWidth:390},Date.now()).length,0);
});

test('art can arrive after launch, be replaced or withdrawn without ever reaching another record',async()=>{
  const img=slot(),left=slot(),changed=slot(),row={src,images:[img,left,changed]};
  const read=async(url,options)=>{
    assert.equal(url,src);
    assert.equal(options.mode,'same-origin');
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    left.isConnected=false;
    changed.dataset.thumbnail=src.replace('test','next');
    return new Response(webp,{headers:{'Content-Type':'image/webp'}});
  };
  await refreshThumbnail(row,read);
  assert.equal(img.src,'data:image/webp;base64,'+webp.toString('base64'));
  assert.equal(left.src,src);
  assert.equal(changed.src,src);
  const original=img.src;
  for (const bad of [new Response('html'),new Response(null,{status:503}),new Response(Buffer.alloc(65537),{headers:{'Content-Type':'image/webp'}})]) {
    await refreshThumbnail(row,async()=>bad);
    assert.equal(img.src,original);
  }
  img.dataset.ready='true';
  await refreshThumbnail(row,async()=>new Response(null,{status:204}));
  assert.equal(img.dataset.ready,undefined);
  assert.equal(img.src,undefined);
  await refreshThumbnail(row,read);
  assert.equal(img.src,original);
  await refreshThumbnail({...row,src:'https://other.example'},async()=>assert.fail('foreign source'));
});

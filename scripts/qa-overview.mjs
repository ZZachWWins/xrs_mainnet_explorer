#!/usr/bin/env node
// Standalone offline dashboard test. Run python3 build.py, then
// NODE_PATH=<directory containing playwright> node scripts/qa-overview.mjs [--all] [--shots <directory>]
// No server, profile, live endpoints, wallet or account access. Every request is intercepted.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {extname,resolve,sep} from 'node:path';
import {NETWORKS} from '../src/network.mjs';
import {LANGUAGE_CODES} from '../src/languages.mjs';
import {localText} from '../src/numbers.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const root=resolve(fileURLToPath(new URL('../dist/',import.meta.url)));
const origin='https://overview.invalid';
const types={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css',
  '.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2','.ico':'image/x-icon','.json':'application/json'};
const args=process.argv.slice(2);
const shots=args.includes('--shots')?args[args.indexOf('--shots')+1]:null;
if(shots)await mkdir(shots,{recursive:true});

function identifier(index,length=44) {
  const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  return String(index%3+2)+Array.from({length:length-1},(_,i)=>alphabet[(i*i*index+i*3+index*(i%7)+7)%58]).join('');
}

function volumeFixture(slot,now) {
  const periods={};
  for(const [key,n,multiplier] of [['1h',12,1],['6h',24,4],['24h',24,17],['all',0,120]]){
    const bars=[17,43,9,24,31,51,32,44,63,18,10,8,15,54,22,28,34,46,20,29,18,25,31,38]
      .slice(0,n).map(value=>String(value*2340000*multiplier+1000000));
    const total=n?bars.reduce((sum,value)=>sum+Number(value),0):91000000000;
    const xrs=Math.floor(total*.56),graduated=Math.floor(total*.16);
    periods[key]={total:String(total),trades:58*multiplier,xrs:String(xrs),graduated:String(graduated),
      curve:String(total-xrs-graduated),...(n?{bars}:{})};
  }
  const observed=now-120000;
  return {chain_id:NETWORKS.mainnet.chainId,pool_id:'xrs-xusdc-mainnet-v1',slot,
    as_of_ms:observed,end_ms:Math.floor(observed/60000)*60000,periods};
}

function fixtures({network,stale,unavailable,failed,reads,precision=false}) {
  const now=Date.now(),slot=851302;
  const amounts=['13000000000000','5941239000000','1234000000000','900000000','4789800000000','402000000000'];
  const kinds=['native_transfer','stake','contract_call','native_transfer','wrap_xrs','native_transfer'];
  const rows=Array.from({length:6},(_,i)=>({signature:identifier(i+1,88),block_slot:slot-i,from:identifier(i),
    to:i===2?'xrs-xusdc-mainnet-v1':identifier(i+1),amount:amounts[i],status:i===3&&failed?'failed':'confirmed',
    tx_type:kinds[i],timestamp:now-i*12000-5000}));
  const records=rows.map((row,i)=>({signature:row.signature,slot:row.block_slot,signer:row.from,status:row.status,
    wire_base64:'AA==',block_time_ms:row.timestamp,instructions:[{index:0,decoded:i===2
      ?{type:row.tx_type,contract_id:row.to,method:'swap'}
      :{type:row.tx_type,from:row.from,to:row.to,amount_raw:row.amount}}]}));
  const blocks=rows.map((row,i)=>({slot:row.block_slot,proposer:identifier((i*3)%7),poh_timestamp:row.timestamp,
    hash:'a'.repeat(64),transaction_count:[7,2,1,4,2,9][i]}));
  const coverage={chain_id:NETWORKS.mainnet.chainId,indexed_from:1,tip:{slot,hash:'b'.repeat(64)},
    counts:{blocks:slot,transactions:128743},gaps:[],block_shard_size:1000,list_page_size:100};
  const tokens=[];
  if(precision){
    coverage.tokens={wire:{routes:2},mirror:'ready'};
    for(const [index,token_id,symbol,decimals,amount_raw] of [
      [1,'lp_gems-0123456789','GEMS',9,'10454930973565184'],
      [2,'xeris_usdc','xUSDC',6,'4991299'],
      [3,'qa_large','BIG',0,'18446744073709551615'],
      [4,'qa_small','NANO',18,'1'],
      [5,'xrs_native','wXRS',9,'18446744073709551615']
    ]){
      tokens.push({token_id,symbol,name:symbol,decimals,read_at_slot:slot});
      records[index].instructions[0].decoded={type:'token_transfer',from:identifier(index),to:identifier(index+1),amount_raw,token_id};
    }
  }
  const history=data=>({generation:'a'.repeat(64),coverage,snapshot_tip:coverage.tip,cursor:null,data});
  const circulating='201870584986301008',volume=volumeFixture(slot,now);
  return async route=>{
    const request=route.request(),url=new URL(request.url()),p=url.pathname;
    if(request.method()!=='GET'||url.origin!==origin)return route.abort();
    const old=Boolean(stale)&&p.endsWith('/market/supply');
    const headers={'x-xeris-network':network,...(NETWORKS[network].chainId?{'x-xeris-chain-id':NETWORKS[network].chainId}:{}),
      'x-xeris-observed-at':String(Date.now()-(old?23000:0)),age:old?'23':'0','x-xeris-data-state':old?'stale':'live'};
    const json=(value,status=200)=>route.fulfill({json:value,status,headers});
    const ok=data=>json({success:true,data});
    if(p.startsWith('/networks/')||p.startsWith('/.netlify/'))reads.push(p);
    if(p.endsWith('/identity/checkpoint')||p.endsWith('/v2/block/slot/27201'))
      return ok({slot:NETWORKS[network].checkpointSlot,hash:NETWORKS[network].checkpointHash});
    if(p.endsWith('/v2/stats'))return ok({current_slot:slot,total_transactions:128743,
      total_accounts:4832,validator_count:24,total_staked:'2848251890000000'});
    if(p.endsWith('/market/supply'))return unavailable?json({status:'unavailable'}):json({
      schema_version:'2',chain_id:NETWORKS.mainnet.chainId,status:'ready',
      supply:{basis:'unlocked_on_chain_v2',circulating_raw:circulating},
      observed_at_ms:String(Date.now()-(old?23000:500)),expires_at_ms:String(Date.now()+(old?-4000:19000)),
      market:{token_id:'native_xrs',quote_token_id:'xeris_usdc',valuation_basis:'circulating_supply',price_basis:'pool_spot',
        price_pool_id:'xrs-xusdc-mainnet-v1',circulating_raw:circulating,market_cap_quote_raw:String(BigInt(circulating)*14680n/1000000000n),
        price_quote_raw_numerator:'14680',price_xrs_raw_denominator:'1000000000',quote_decimals:'6',decimals:'9'}});
    if(p.endsWith('/v2/blocks'))return ok(blocks);
    if(p.endsWith('/v2/transactions'))return ok(rows);
    if(p.endsWith('/v2/pools'))return json({pools:[]});
    if(p.endsWith('/v2/validators'))return ok([]);
    if(p.endsWith('/history/coverage'))return json(history(coverage));
    if(p.includes('/history/tokens/meta'))return json(history(tokens));
    if(p.endsWith('/v2/tokens'))return json({tokens});
    if(p.endsWith('/history/transactions'))return json(history(records));
    if(p.includes('/history/transaction/'))return json(history(records.find(record=>record.signature===p.split('/').at(-1))));
    if(p.includes('/history/block/'))return json(history({...blocks[0],transactions:[records[0].signature],transaction_count:1,previous_hash:'c'.repeat(64)}));
    if(p.includes('/v2/account/')&&p.endsWith('/transactions'))return json({success:true,data:rows,pagination:{page:1,page_size:25,total:rows.length,total_pages:1}});
    if(p.includes('/v2/account/'))return ok({address:p.split('/').at(-1),balance:'109816123456789',stake:'0',blocks_proposed:0});
    if(p.includes('/history/address/'))return json(history(records));
    if(p.includes('/v2/tx/'))return ok({...rows.find(row=>row.signature===p.split('/').at(-1)),fee:'1000000'});
    if(p.endsWith('/ecosystem-volume'))return json(volume);
    if(p.endsWith('/rates'))return json({base:'USD',as_of:new Date(now).toISOString().slice(0,10),
      rates:{EUR:'0.95',JPY:'153.6',BRL:'5.6',VND:'26000',BTC:'0.000012'},observed_at_ms:now,stale:false});
    const file=resolve(root,p==='/'?'index.html':'.'+p);
    return file.startsWith(root+sep)&&types[extname(file)]
      ?route.fulfill({path:file,contentType:types[extname(file)]}):route.abort();
  };
}

// Inspect the rendered glyphs, including variable-length translations and money.
async function layout(page,stage) {
  const report=await page.evaluate(()=>{
    const errors=[];
    if(document.documentElement.scrollWidth>innerWidth)errors.push('document scrolls horizontally');
    const rects=node=>[...node.getClientRects()].filter(rect=>rect.width&&rect.height);
    const selectors=['.home-stat-label','.home-stat-value','.home-stat-sub','.home-feed-picker button',
      '.home-list-head a','.recent-value','.recent-id','.recent-route','.recent-meta','.eco-total','.eco-venue',
      '.home-col-block','.home-table th','.home-when','.explorer-wordmark','.explorer-menu','#network-status','#network-freshness'];
    for(const element of document.querySelectorAll(selectors.join(','))){
      const box=element.getBoundingClientRect();
      if(!box.width||!box.height)continue;
      // Compact blocks keep the absolute timestamp for screen readers.
      if(element.matches('.home-when')&&box.width===1&&box.height===1&&getComputedStyle(element).clipPath!=='none')continue;
      if(box.left<-.5||box.right>innerWidth+.5)errors.push(element.className+' out of frame');
      if(element.classList.contains('home-stat-label')){
        // Transparent padding on the info control can extend past its drawn
        // edge. Check each line of type and the visible icon against the cell.
        const range=document.createRange(), cell=element.closest('.home-stat').getBoundingClientRect();
        range.selectNodeContents(element);
        for(const line of rects(range)){
          if(line.right>cell.right+1||line.left<cell.left-1)errors.push('stat label leaves cell '+element.textContent);
        }
      } else if(element.clientWidth&&element.scrollWidth>element.clientWidth+2)
        errors.push(element.className+' exceeds width '+element.scrollWidth+'/'+element.clientWidth);
    }
    for(const row of document.querySelectorAll('.recent-activity li')){
      const targets=[...row.querySelectorAll('a')].flatMap(rects);
      for(const [i,a] of targets.entries())for(const b of targets.slice(i+1)){
        if(Math.min(a.right,b.right)>Math.max(a.left,b.left)+1&&Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top)+1)
          errors.push('overlapping record links');
      }
    }
    const input=document.querySelector('.explorer-search input'),style=getComputedStyle(input);
    const width=input.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)-16;
    const pen=document.createElement('canvas').getContext('2d');
    pen.font=style.font||[style.fontWeight,style.fontSize,style.fontFamily].join(' ');
    if(pen.measureText(input.placeholder).width>width+1)errors.push('clipped placeholder '+input.placeholder);
    return errors;
  });
  assert.deepEqual(report,[],stage+': '+report.join(', '));
}

async function focusedFeed(page){
  await page.waitForFunction(()=>{
    const status=document.querySelector('.network-bar').getBoundingClientRect();
    const tabs=document.querySelector('.home-feed-tools').getBoundingClientRect();
    return Math.abs(status.top)<1&&Math.abs(tabs.top-status.bottom)<2;
  });
  await page.locator('.home-feed-search').waitFor({state:'visible'});
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
}

// Release the live block before the stats. The age can arrive while the
// surrounding values are still loaders. No timer decides which state we test.
async function delayedFigures(browser,{width,height,network='mainnet'}){
  const name='delayed-figures-'+width,phone=width<500;
  const page=await browser.newPage({viewport:{width,height},isMobile:phone,hasTouch:phone,serviceWorkers:'block'});
  const blocks=Promise.withResolvers(),stats=Promise.withResolvers();
  try {
    page.setDefaultTimeout(6000);
    const respond=fixtures({network,reads:[]});
    await page.route('**/*',async route=>{
      const path=new URL(route.request().url()).pathname;
      if(path.endsWith('/v2/blocks'))await blocks.promise;
      if(path.endsWith('/v2/stats')||path.endsWith('/market/supply'))await stats.promise;
      return respond(route);
    });
    await page.goto(origin+'/?network='+network,{waitUntil:'domcontentloaded'});
    const loader=page.locator('.home-stat .home-skeleton').first();
    await loader.waitFor({state:'visible'});
    if(!phone)await page.locator('.eco-bars').waitFor();
    await page.evaluate(()=>document.fonts.ready);
    const top=()=>page.locator(phone?'.home-feed-tools':'.home-lists').evaluate(el=>el.getBoundingClientRect().top);
    const initial=await top();
    blocks.resolve();
    await page.locator('.home-stat-value a[href*="/block/"]').waitFor();
    const withAge=await top();
    stats.resolve();
    await loader.waitFor({state:'detached'});
    const settled=await top();
    assert.ok([initial,withAge].every(y=>Math.abs(y-settled)<1),[initial,withAge,settled].join(' → '));
    return {name};
  }catch(error){throw new Error(name+': '+error.message);}
  finally{blocks.resolve();stats.resolve();await page.close();}
}

async function verify(browser,options){
  const {width,height=width<500?844:960,theme='dark',network='mainnet',language='en',currency='USD',stale=false,unavailable=false,failed=false}=options;
  const name=options.name||[width,theme,language,currency,network].join('-');
  const page=await browser.newPage({viewport:{width,height},isMobile:width<500,hasTouch:width<500,serviceWorkers:'block'});
  const errors=[],reads=[];
  const screenshot=async(suffix='',fullPage=false)=>{
    if(shots&&options.name)await page.screenshot({path:resolve(shots,name+suffix+'.png'),fullPage});
  };
  try {
    page.setDefaultTimeout(6000);
    if(options.reducedMotion)await page.emulateMedia({reducedMotion:'reduce'});
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{if(new URL(request.url()).origin!==origin)errors.push('external request');});
    await page.addInitScript(preferences=>{
      for(const [key,value] of Object.entries(preferences))localStorage.setItem('xeris:explorer:'+key,value);
    },{theme,language,currency});
    await page.route('**/*',fixtures({network,stale,unavailable,failed,reads}));
    await page.goto(origin+'/?network='+network);
    const picker=page.locator('.home-feed-picker'),menu=page.locator('.explorer-menu'),home=page.locator('main.home');
    const pick=async id=>{
      const tab=picker.locator('[aria-controls="home-'+id+'"]');
      if(width<500)await tab.tap();else await tab.click();
      await focusedFeed(page);
    };
    const activity=home.locator('.recent-activity'),first=activity.locator('li').first();
    await first.waitFor({state:'visible'});
    await page.waitForFunction(lang=>document.documentElement.lang===lang,language);
    await page.evaluate(()=>document.fonts.ready);
    const mainnet=network==='mainnet';
    if(mainnet)await home.locator('.eco-bars').waitFor({state:'attached'});
    if(mainnet&&!unavailable){
      await first.locator('.fiat[data-currency="'+currency+'"]').waitFor({state:'visible'});
      assert.ok((await first.locator('.recent-value').innerText()).includes('XRS'));
      const currencies=await first.locator('.recent-value').evaluate(el=>{
        const primary=el.querySelector('.fiat'),secondary=el.querySelector('strong');
        return primary.getBoundingClientRect().top<secondary.getBoundingClientRect().top;
      });
      assert.ok(currencies,'fiat before precise token amount');
    } else {
      assert.equal(await first.locator('.fiat').count(),0);
      if(mainnet)assert.equal(await home.locator('.home-stat .home-missing').count(),3);
      else assert.equal(reads.some(path=>/market\/supply|ecosystem-volume/.test(path)),false);
    }
    assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
    assert.equal(await page.locator('html').getAttribute('data-freshness'),stale?'delayed':'live');
    if(stale)assert.equal(await first.locator('.fiat[data-stale=true]').count(),1);
    assert.equal(await first.locator('a.recent-party').count(),2);
    assert.equal(await first.locator('.recent-route .home-sr').count(),2,'participants need accessible direction labels');
    const route=async link=>new URL(await link.getAttribute('href'),origin).pathname;
    assert.equal(await route(first.locator('.recent-signature')),'/tx/'+identifier(1,88));
    assert.equal(await route(first.locator('a.recent-party').first()),'/account/'+identifier(0));
    assert.equal(await route(first.locator('a.recent-party').last()),'/account/'+identifier(1));
    assert.equal(await route(activity.locator('li').nth(2).locator('a.recent-party').last()),'/contract/xrs-xusdc-mainnet-v1');
    assert.equal(await route(home.locator('.home-watchlist')),'/watchlist');
    if(failed)assert.equal(await activity.locator('.history-outcome.is-negative').count(),1);
    await layout(page,'initial');
    const firstRow=Math.round((await first.boundingBox()).y);
    assert.equal(await page.evaluate(()=>scrollY),0,'a cold load moved the page');
    if(mainnet&&language==='en'){
      if(height>=580)assert.ok(firstRow<height,'initial record off screen at '+firstRow);
      else {const button=await picker.boundingBox();assert.ok(button.y+button.height<=height,'picker is clipped at startup');}
    }
    await screenshot();
    await screenshot('-page',true);
    if(width<=1059){
      assert.ok(await picker.isVisible());
      if(width<=767&&mainnet){
        const toggle=home.locator('.home-expand');
        assert.equal(await home.locator('.home-stat:visible').count(),4);
        await toggle.click();
        assert.equal(await home.locator('.home-stat:visible').count(),8);
        await layout(page,'more metrics');
        await screenshot('-expanded');
        await toggle.click();
      }
      await pick('blocks');
      assert.equal(await activity.isVisible(),false);
      await home.locator('.home-blocks').waitFor({state:'visible'});
      await layout(page,'blocks');
      const producer=home.locator('.home-producer').first();
      assert.ok(await producer.isVisible(),'producer absent in compact blocks view');
      assert.equal(await route(producer),'/account/'+identifier(0));
      if(width<500&&language==='en'){
        const fourth=await home.locator('.home-blocks tbody tr').nth(3).boundingBox();
        assert.ok(fourth.y+fourth.height<=height,'the first four blocks should fit after a deliberate selection');
      }
      await screenshot('-blocks');
      if(mainnet){
        await pick('volume');
        await home.locator('.eco-bars').waitFor({state:'visible'});
        await layout(page,'chart');
        if(width<500&&language==='en'){
          const venues=await home.locator('.eco-venues').boundingBox();
          assert.ok(venues.y+venues.height<=height,'the entire chart and breakdown should fit after selection');
          const pool=await home.locator('.eco-venue a').boundingBox();
          assert.ok(pool.height>=44,'the pool must have a touch-sized link');
          assert.ok(await home.locator('.eco-range').evaluate(group=>{
            const selected=group.querySelector('[aria-pressed=true]');
            const fill=getComputedStyle(selected).backgroundColor;
            return [...group.querySelectorAll('button')].every(btn=>btn===selected||getComputedStyle(btn).backgroundColor!==fill);
          }),'only the selected range should be highlighted on a touch screen');
        }
        await screenshot('-volume');
        const range=home.locator('.eco-range button').first();
        await range.click();await pick('activity');await pick('volume');
        assert.equal(await range.getAttribute('aria-pressed'),'true','time range lost on switch');
      } else assert.equal(await picker.locator('button').count(),2);
      await pick('activity');
      const shortcut=home.locator('.home-feed-search');
      await shortcut.click();
      await page.waitForFunction(()=>scrollY===0&&document.activeElement===document.querySelector('.explorer-search input'));
      await shortcut.waitFor({state:'hidden'});
      await page.locator('.explorer-search input').blur();
    } else {
      assert.equal(await picker.isVisible(),false);
      assert.ok(await home.locator('.home-blocks').isVisible());
    }
    if(width<=900){
      await menu.click();
      await page.locator('.explorer-preferences').waitFor({state:'visible'});
      await layout(page,'open menu');
      await page.keyboard.press('Escape');
      assert.equal(await menu.getAttribute('aria-expanded'),'false');
      await menu.click();
    }
    const search=page.locator('.explorer-search input');
    await page.keyboard.press('/');
    assert.ok(await search.evaluate(el=>el===document.activeElement));
    if(width<=900)assert.equal(await menu.getAttribute('aria-expanded'),'false');
    if(width<500){
      const guide=page.locator('.explorer-search-touch-tip');
      assert.ok(await guide.isVisible());
      assert.equal(await guide.textContent(),await search.getAttribute('aria-label'));
    }
    await search.fill('851302');
    await page.locator('.explorer-search-assist.is-ready').waitFor({state:'visible'});
    assert.ok(await search.evaluate(el=>el.getBoundingClientRect().height>=44));
    assert.deepEqual(errors,[]);
    return {name,firstRow};
  } catch(error){
    if(shots)await page.screenshot({path:resolve(shots,'fail-'+name+'.png')}).catch(()=>{});
    const state=await page.evaluate(()=>[scrollY,document.querySelector('main.home')?.dataset.feed,
      document.querySelector('.network-bar')?.getBoundingClientRect().bottom,document.querySelector('.home-feed-tools')?.getBoundingClientRect().top]);
    throw new Error(name+': '+error.message+' '+JSON.stringify(state));
  } finally {await page.close();}
}

// The iPhone SE wallet browser leaves 446 CSS pixels above its own controls.
// A fresh page must not inherit the position of a tapped row. History traversal
// should restore both the position and the panel that the reader left.
async function walletNavigation(browser) {
  const page=await browser.newPage({viewport:{width:375,height:446},isMobile:true,hasTouch:true,deviceScaleFactor:2,serviceWorkers:'block'});
  const errors=[];
  const snapshot=async suffix=>{if(shots)await page.screenshot({path:resolve(shots,'wallet-se-'+suffix+'.png')});};
  try {
    page.setDefaultTimeout(6000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(()=>{
      window.wideFrames=new Set();
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copiedId=value;}}});
      new MutationObserver(()=>{
        const width=document.documentElement?.scrollWidth;
        if(width>innerWidth)window.wideFrames.add(width);
      }).observe(document,{childList:true,attributes:true,subtree:true});
    });
    await page.route('**/*',fixtures({network:'mainnet',reads:[]}));
    await page.goto(origin+'/?network=mainnet');
    const signatures=page.locator('.recent-signature'),back=page.locator('.record-back');
    await signatures.first().waitFor();
    await page.evaluate(()=>document.fonts.ready);
    const currency=page.locator('.quick-controls .site-field.is-currency select');
    await currency.focus();
    assert.ok(await currency.evaluate(element=>{
      const {x,y,width,height}=element.getBoundingClientRect();
      return width>=44&&height>=44&&document.activeElement===element&&document.elementFromPoint(x+width/2,y+height/2)===element;
    }),'native currency control must retain its focus and tap area');
    await currency.blur();
    const scroll=async y=>page.evaluate(value=>window.scrollTo(0,value),y);
    const check=async y=>{
      await page.waitForFunction(value=>Math.abs(window.scrollY-value)<=1,y);
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375);
      assert.ok(Math.abs(await page.evaluate(()=>window.scrollY)-y)<=1,'position changed after render');
    };
    for(const [i,y] of [[0,234],[4,746]]){
      await scroll(y);await check(y);
      await snapshot('list-'+y);
      await signatures.nth(i).tap();
      await page.locator('.tx-story').waitFor();await check(0);
      const target=await back.boundingBox();
      assert.ok(target.y>=0&&target.y+target.height<=446,'receipt return link must be inside the viewport');
      const story=await page.locator('.tx-story').boundingBox();
      const identifier=page.locator('.record-id');
      assert.equal(await identifier.count(),1);
      assert.ok(story.y<320&&(await identifier.boundingBox()).y>=story.y+story.height,'the receipt must lead with the action');
      assert.ok(await page.locator('.tx-story-status').evaluate(n=>n===n.parentElement.firstElementChild),'status first for keyboard users');
      await snapshot('receipt-'+y);
      const help=page.locator('.tx-story .glossary-button'),rect=await help.boundingBox();
      assert.ok(rect.width>=44&&rect.height>=44,'the actual button must be reachable on a touch screen');
      assert.ok(await help.evaluate(n=>{
        const {x,y,width,height}=n.getBoundingClientRect();
        return [[0,20],[0,-20],[20,0],[-20,0],[19,19],[-19,19],[19,-19],[-19,-19]]
          .every(([dx,dy])=>document.elementFromPoint(x+width/2+dx,y+height/2+dy)?.closest('button')===n);
      }),'other links must not cover the help area');
      await page.touchscreen.tap(rect.x+22,rect.y+42);
      await page.locator('.glossary-popover').waitFor({state:'visible'});
      await page.keyboard.press('Escape');
      await page.locator('.page-copy').tap();
      assert.equal(await identifier.innerText(),new URL(page.url()).pathname.split('/').at(-1));
      assert.equal(await page.evaluate(()=>window.copiedId),await identifier.innerText());
      await scroll(350);
      await page.goBack();await signatures.first().waitFor();await check(y);
      await page.goForward();await page.locator('.tx-story').waitFor();await check(350);
      await page.goBack();await signatures.first().waitFor();await check(y);
    }
    const pick=page.locator('[aria-controls="home-blocks"]');
    await pick.tap();await focusedFeed(page);
    const more=page.locator('.home-blocks .home-more');
    await more.scrollIntoViewIfNeeded();
    const lastBlock=await page.evaluate(()=>scrollY);
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await check(lastBlock);
    await more.tap();
    await page.waitForURL('**/history/blocks?network=mainnet');await check(0);
    await page.goBack();await page.locator('.home-blocks').waitFor();
    assert.equal(await pick.getAttribute('aria-pressed'),'true');
    await check(lastBlock);
    await page.locator('.explorer-menu').tap();
    await page.locator('.explorer-preferences').tap();
    await page.waitForFunction(()=>location.hash==='#site-footer-preferences'&&window.scrollY>0);
    assert.deepEqual(await page.evaluate(()=>[...window.wideFrames]),[],'all frames must fit the wallet viewport');
    assert.deepEqual(errors,[]);
    return {name:'wallet-navigation'};
  } catch(error){
    await snapshot('failed');
    const state=await page.evaluate(()=>[location.href,window.scrollY,document.querySelector('main.home')?.dataset.feed]);
    throw new Error(error.stack+'\n'+JSON.stringify(state));
  } finally {await page.close();}
}

// The wallet keyboard resizes the actual webview. Simulate that change after
// focus and restore the height on submit, including a tap on the search icon.
async function walletSearch(browser,{width,height,keyboard,theme='dark'}){
  const page=await browser.newPage({viewport:{width,height},isMobile:true,hasTouch:true,serviceWorkers:'block'});
  const name='search-'+width,errors=[];
  const snapshot=async tag=>{if(shots)await page.screenshot({path:resolve(shots,name+'-'+tag+'.png')});};
  const visible=async (selector,limit)=>{
    const el=page.locator(selector);await el.waitFor({state:'visible'});
    // Measure the settled page, after the existing route entrance animation.
    await el.evaluate(node=>Promise.all(document.getAnimations()
      .filter(animation=>animation.effect?.target?.contains(node)&&Number.isFinite(animation.effect.getComputedTiming().endTime))
      .map(animation=>animation.finished.catch(()=>{}))));
    const box=await el.boundingBox();
    assert.ok(box.y>=0&&box.y+box.height<=limit+1,selector+' outside '+limit+'px at '+box.y+'–'+(box.y+box.height));
    return box;
  };
  const input=page.locator('.explorer-search input'),submit=page.locator('.explorer-search button');
  async function lookup(value,selector,tag,tap=false){
    await input.tap();await page.setViewportSize({width,height:keyboard});
    await input.fill(value);await visible('.explorer-search-assist.is-ready',keyboard);
    await snapshot(tag+'-query');
    if(tap){
      // Pin the real screen coordinates. Re-resolving the button locator
      // after blur would hide a jump during keyboard dismissal.
      const box=await submit.boundingBox(),x=box.x+box.width/2,y=box.y+box.height/2;
      await page.mouse.move(x,y);await page.mouse.down();
      assert.ok(await input.evaluate(el=>el===document.activeElement),'a press must not dismiss the keyboard');
      assert.equal((await submit.boundingBox()).y,box.y);
      await page.mouse.move(3,3);await page.mouse.up();
      assert.equal(new URL(page.url()).pathname,'/','dragging away should cancel activation');
      await input.evaluate(el=>{
        window.searchTrace=[];
        for(const type of ['pointerdown','mousedown','click','submit','blur'])
          el.form.addEventListener(type,event=>window.searchTrace.push(event.type),{capture:true,once:true});
      });
      await page.touchscreen.tap(x,y);
      const sequence=await page.evaluate(()=>window.searchTrace);
      assert.ok(sequence.includes('pointerdown')&&sequence.includes('click')&&sequence.includes('submit')
        &&sequence.indexOf('blur')>sequence.indexOf('submit'),'keyboard closed before activation '+sequence);
    }else await input.press('Enter');
    await page.setViewportSize({width,height});
    await visible(selector,height);
    await page.locator('.explorer-search-assist').waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>window.scrollY),0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    await snapshot(tag);
  }
  try{
    page.setDefaultTimeout(6000);
    page.on('pageerror',err=>errors.push(err.message));
    await page.addInitScript(theme=>localStorage.setItem('xeris:explorer:theme',theme),theme);
    await page.route('**/*',fixtures({network:'mainnet',reads:[]}));
    await page.goto(origin+'/?network=mainnet');
    await page.locator('.recent-signature').first().waitFor();await page.evaluate(()=>document.fonts.ready);
    const charts=page.locator('[aria-controls="home-volume"]');
    await charts.tap();await focusedFeed(page);
    await page.locator('.home-feed-search').tap();
    await page.waitForFunction(()=>scrollY===0&&document.activeElement===document.querySelector('.explorer-search input'));
    await page.setViewportSize({width,height:keyboard});
    for(const selector of ['.explorer-search input','.explorer-search select','.explorer-search button']){
      const box=await visible(selector,keyboard);assert.ok(box.width>=44&&box.height>=44,selector+' must remain touch-sized');
    }
    await visible('#network-status',keyboard);
    await visible('.explorer-search-assist.is-tip',keyboard);await snapshot('focus');
    await page.keyboard.type('851302');
    await page.touchscreen.tap(3,3);await page.setViewportSize({width,height});
    assert.ok(await input.evaluate(el=>el!==document.activeElement),'tapping outside should dismiss the keyboard');
    assert.equal(await input.inputValue(),'851302');
    assert.equal(new URL(page.url()).pathname,'/');
    await input.tap();await page.setViewportSize({width,height:keyboard});
    await input.fill('???');await submit.tap();
    await visible('.explorer-search-assist.is-error',keyboard);await snapshot('error');
    assert.ok(await input.evaluate(el=>el===document.activeElement),'correct an invalid query without reopening the keyboard');
    await lookup('851302','.block-sentence','block',true);
    await visible('.record-back',height);await visible('.record-head .page-copy',height);
    assert.equal(await page.locator('.record-id').innerText(),'a'.repeat(64));
    await page.goBack();await page.locator('.home-volume').waitFor();
    assert.equal(await charts.getAttribute('aria-pressed'),'true','Back should return to the original tab after a single tap');
    assert.equal(await page.evaluate(()=>scrollY),0);
    await page.goForward();await visible('.block-sentence',height);
    await lookup(identifier(0),'.wallet-balance','wallet');
    await lookup(identifier(1,88),'.tx-when','receipt');
    assert.equal(await page.locator('.record-id').innerText(),identifier(1,88));
    assert.deepEqual(errors,[]);return {name};
  } catch(error){await snapshot('failure');throw new Error(name+': '+error.message);}
  finally{await page.close();}
}

async function exactOverview(browser,{width,theme='dark',language='en'}){
  const page=await browser.newPage({viewport:{width,height:960},isMobile:width<500,hasTouch:width<500,serviceWorkers:'block'});
  const name='amounts-'+width+(language==='en'?'':'-'+language);
  try{
    page.setDefaultTimeout(6000);
    await page.addInitScript(({theme,language})=>{
      localStorage.setItem('xeris:explorer:theme',theme);
      localStorage.setItem('xeris:explorer:language',language);
    },{theme,language});
    await page.route('**/*',fixtures({network:'mainnet',reads:[],precision:true}));
    await page.goto(origin+'/?network=mainnet');
    await page.locator('.recent-digits').nth(5).waitFor();
    await page.evaluate(()=>document.fonts.ready);
    if(width<500){
      await page.locator('[aria-controls="home-activity"]').tap();await focusedFeed(page);
    }
    const values=await page.locator('.recent-digits').evaluateAll(nodes=>nodes.map(node=>{
      const range=document.createRange();range.selectNodeContents(node);
      const cell=node.closest('.recent-value').getBoundingClientRect(),number=range.getBoundingClientRect();
      const unit=node.nextElementSibling, symbol=unit.querySelector('a'), icon=unit.querySelector('.asset-mark');
      const aligned=!icon||!symbol||Math.abs(icon.getBoundingClientRect().y+icon.offsetHeight/2-symbol.getBoundingClientRect().y-symbol.offsetHeight/2)<2;
      return [node.textContent,range.getClientRects().length===1&&number.left>=cell.left-1&&number.right<=cell.right+1,aligned];
    }));
    const amounts=['13,000','10,454,930.973565184','4.991299','18,446,744,073,709,551,615','0.000000000000000001','18,446,744,073.709551615'];
    assert.deepEqual(values,amounts.map(amount=>[localText(amount,language),true,true]),'a number wrapped or its icon detached');
    await layout(page,name);
    if(shots)await page.screenshot({path:resolve(shots,name+'.png')});
    return {name};
  }catch(error){throw new Error(name+': '+error.message);}
  finally{await page.close();}
}

const cases=[
  {check:delayedFigures,width:393,height:580},
  {check:delayedFigures,width:375,height:446,network:'testnet'},
  {check:delayedFigures,width:1440,height:960},
  {check:walletSearch,width:375,height:446,keyboard:145},
  {check:walletSearch,width:393,height:580,keyboard:216,theme:'light'},
  {check:walletSearch,width:411,height:639,keyboard:327},
  ...[320,375,1140,1440].map((width,i)=>({check:exactOverview,width,theme:i%2?'dark':'light'})),
  {check:exactOverview,width:1140,language:'hi'},
  {name:'desktop',width:1440},{name:'desktop-light',width:1440,theme:'light'},
  {name:'mobile',width:390},{name:'wallet',width:393,height:580},{name:'mobile-light',width:390,theme:'light'},
  {name:'wallet-se',width:375,height:446},{name:'wallet-se-light',width:375,height:446,theme:'light',reducedMotion:true},
  {name:'wallet-light',width:393,height:580,theme:'light'},
  {name:'wallet-android',width:411,height:639},{name:'wallet-android-light',width:411,height:639,theme:'light'},
  {name:'tablet',width:820},{name:'delayed',width:390,stale:true},{name:'missing',width:390,unavailable:true},
  {name:'failed',width:390,failed:true},{name:'testnet',width:390,network:'testnet'},
  {name:'small',width:320,language:'pt',currency:'BRL'},{name:'translated',width:1060,theme:'light',language:'de',currency:'EUR'}
];
if(args.includes('--all')){
  for(const [index,language] of LANGUAGE_CODES.entries())for(const width of [320,393,768,1060,1360]){
    cases.push({width,language,theme:(width+index)%2?'light':'dark',currency:['EUR','JPY','BTC','VND','BRL'][index%5]});
  }
}
const browser=await chromium.launch({headless:true});
const results=[],failures=[];
try {
  try{results.push(await walletNavigation(browser));}
  catch(error){failures.push(error.message);console.error('wallet navigation',error.message);}
  for(let start=0;start<cases.length;start+=3){
    await Promise.all(cases.slice(start,start+3).map(async config=>{
      try{results.push(await (config.check||verify)(browser,config));}
      catch(error){failures.push(error.message);console.error(error.message);}
    }));
  }
} finally {await browser.close();}
console.log('Offline overview checks:',results.length,'passed,',failures.length,'failed.');
for(const {name,firstRow} of results)if(['mobile','wallet','desktop'].includes(name))console.log(name,'first transaction at',firstRow,'px');
if(failures.length)process.exitCode=1;

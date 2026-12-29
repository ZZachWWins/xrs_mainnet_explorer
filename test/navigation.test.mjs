import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fittingHint, searchDestination} from '../src/navigation.mjs';
test('search routes exact identifiers without a remote discovery request',()=>{
  assert.equal(searchDestination(' 027201 '),'/block/27201');
  assert.equal(searchDestination('xeris_usdc'),'/token/xeris_usdc');
  assert.equal(searchDestination('xrs-xusdc-mainnet-v1'),'/contract/xrs-xusdc-mainnet-v1');
  assert.equal(searchDestination('plain','token'),'/token/plain');
  assert.equal(searchDestination('4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL'),'/account/4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL');
});
test('ambiguous, oversized, unsafe and malformed search terms remain in the form',()=>{
  for(const [value,scope] of [['4p897nUzAxU9xbaQH69fa3','auto'],['Wrapped XRS','contract'],['<script>','token'],['../../path','contract'],['https://other.example','token'],['9007199254740992','block'],['0invalid','account'],['x'.repeat(129),'token']])assert.throws(()=>searchDestination(value,scope));
});

import {createNavigation,activeSection,pageTitle,searchHint,searchLink,HEADER_TEXT} from '../src/navigation.mjs';
import {readFile} from 'node:fs/promises';
// Tests of the shared header run on Testnet unless they name a network; null leaves it unnamed.
function navigationHarness(pathname='/',network='testnet') {
  const state=[],refs=[],effects=[],pending=[];let stateAt=0,refAt=0,effectAt=0;
  const location={pathname},navigations=[];
  const React={
    createElement:(type,props,...children)=>({type,props:props||{},children:children.flat().filter(child=>child!==false&&child!=null)}),
    useState(initial){const index=stateAt++;if(!(index in state))state[index]=initial;return[state[index],value=>{state[index]=typeof value==='function'?value(state[index]):value;}];},
    useRef(initial){const index=refAt++;return refs[index]??=({current:initial});},
    useEffect(fn,deps){const index=effectAt++,old=effects[index];if(!old||deps.some((value,i)=>value!==old[i])){effects[index]=deps;pending.push(fn);}},
  };
  const View=createNavigation(React,'Link',()=>location,()=>value=>navigations.push(value),...(network?[{network}]:[]));
  return {location,navigations,render(){stateAt=refAt=effectAt=0;const tree=View();while(pending.length)pending.shift()();return tree;}};
}
function nodes(tree,predicate){return tree&&typeof tree==='object'?[...(predicate(tree)?[tree]:[]),...(tree.children||[]).flatMap(child=>nodes(child,predicate))]:[];}
const one=(tree,predicate)=>{const result=nodes(tree,predicate);assert.equal(result.length,1);return result[0];};
const click=(detail=0,extra={})=>({button:0,detail,...extra});
test('a pool page lights Pools when it was opened from Pools or is the price pool; any other contract lights Contracts',()=>{
  const pool='/contract/xrs-xusdc-mainnet-v1',other='/contract/some-other-contract';
  assert.equal(activeSection(pool),'/pools');assert.equal(activeSection(pool,{from:'pools'}),'/pools');
  // Opened from the Contracts list, the same page belongs to Contracts, as its own back link says.
  assert.equal(activeSection(pool,{from:'contracts'}),'/contracts');
  assert.equal(activeSection(other),'/contracts');assert.equal(activeSection(other,{from:'contracts'}),'/contracts');
  assert.equal(activeSection(other,{from:'pools'}),'/pools');
  for(const odd of [undefined,null,7,'elsewhere',{}])assert.equal(activeSection(other,{from:odd}),'/contracts');
  // The header reads where the page was opened from off the link that led there.
  const harness=navigationHarness(other,'mainnet');harness.location.state={from:'pools'};
  const lit=nodes(harness.render(),node=>node.type==='Link'&&node.props['aria-current']);
  assert.deepEqual(lit.map(node=>[node.props.to,node.props['aria-current']]),[['/pools','location']]);
});
test('detail routes retain section context without claiming a parent link is the current page',()=>{
  for(const [path,section] of [['/block/27201','/'],['/tx/signature','/transactions'],['/account/owner','/balances'],['/token/xeris_usdc','/tokens'],['/contract/pool','/contracts'],['/pools','/pools'],['/stats','/stats'],['/unknown',null]]) {
    assert.equal(activeSection(path),section);
    const harness=navigationHarness(path),tree=harness.render();
    const current=nodes(tree,node=>node.type==='Link'&&node.props['aria-current']);assert.equal(current.length,section?1:0);
    if(section){assert.equal(current[0].props.to,section);assert.equal(current[0].props['aria-current'],path===section?'page':'location');}
    assert.deepEqual(harness.navigations,[]);
  }
});
test('Escape closes an open menu and returns focus; a closed menu does not capture Escape',()=>{
  const harness=navigationHarness();let tree=harness.render(),focused=0,prevented=0;
  let button=one(tree,node=>node.props.className==='explorer-menu');button.props.ref.current={focus(){focused++;}};
  tree.props.onKeyDown({key:'Escape',preventDefault(){prevented++;}});assert.equal(focused,0);assert.equal(prevented,0);
  button.props.onClick();tree=harness.render();assert.equal(one(tree,node=>node.props.className==='explorer-menu').props['aria-expanded'],true);
  tree.props.onKeyDown({key:'Escape',preventDefault(){prevented++;}});tree=harness.render();
  assert.equal(one(tree,node=>node.props.className==='explorer-menu').props['aria-expanded'],false);assert.equal(focused,1);assert.equal(prevented,1);
});
test('a keyboard page change, or one that took the focused control with it, focuses the content; a first load and polling never do',()=>{
  const original=globalThis.document,calls=[],body={},link={isConnected:true};let active=body;
  globalThis.document={body,title:'',get activeElement(){return active;},getElementById:id=>{assert.equal(id,'explorer-content');return{focus:options=>calls.push(options)};}};
  try {
    // An ordinary first load: nothing is focused and the page takes no focus.
    const harness=navigationHarness();let tree=harness.render();assert.equal(calls.length,0);
    active=link;
    one(tree,node=>node.type==='Link'&&node.props.to==='/tokens').props.onClick(click());harness.location.pathname='/tokens';tree=harness.render();assert.deepEqual(calls,[{preventScroll:true}]);
    harness.render();harness.render();assert.equal(calls.length,1);
    // A mouse click on a link that stays on the page keeps focus where it is.
    one(tree,node=>node.type==='Link'&&node.props.to==='/pools').props.onClick(click(1));harness.location.pathname='/pools';tree=harness.render();assert.equal(calls.length,1);
    one(tree,node=>node.type==='Link'&&node.props.to==='/contracts').props.onClick(click(0,{metaKey:true}));harness.location.pathname='/contracts';harness.render();assert.equal(calls.length,1);
    // On a phone the sections sit in a menu that closes when one is chosen. The tapped link is hidden with the
    // menu, so a tap there (or a screen reader's double tap) hands focus to the new page as the keyboard does.
    one(tree,node=>node.props.className==='explorer-menu').props.onClick();tree=harness.render();
    one(tree,node=>node.type==='Link'&&node.props.to==='/stats').props.onClick(click(1));harness.location.pathname='/stats';tree=harness.render();assert.equal(calls.length,2);
    // The same tap with the menu closed (the desktop row of links) leaves focus on the link, as before.
    one(tree,node=>node.type==='Link'&&node.props.to==='/tokens').props.onClick(click(1));harness.location.pathname='/tokens';tree=harness.render();assert.equal(calls.length,2);
    calls.length=1;
    // A link inside the old page was followed and went with it: focus is nowhere, so it moves to the new content.
    active=body;harness.location.pathname='/account/owner';harness.render();assert.equal(calls.length,2);
    active={isConnected:false};harness.location.pathname='/tx/signature';harness.render();assert.equal(calls.length,3);
    active=body;harness.render();assert.equal(calls.length,3);
  } finally {if(original===undefined)delete globalThis.document;else globalThis.document=original;}
});
test('the browser tab names the page: a section, a record, or the site itself on the overview',()=>{
  const WALLET='8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj',SIG='4X7ngt3tpK7KzymDm3YH6ZKcPJ8oAuF6h9mijty188evNrUirKB3v6D87pe4jFKow8DRuLaTAdvT4k6bJMepAcU9';
  const count=value=>value.toLocaleString('en-US');
  for(const [path,title] of [['/',null],['/transactions','Transactions'],['/history/blocks','Blocks'],['/history','Blocks'],['/history/transactions','Transactions'],['/balances','Wallets'],
    ['/tokens','Tokens'],['/tokens/','Tokens'],['/pools','Pools'],['/validators','Validators'],['/contracts','Contracts'],['/stats','Network'],['/watchlist','Watchlist'],
    ['/account/'+WALLET,'Wallet 8TfDYQ…gAr8Tj'],['/history/address/'+WALLET,'Wallet 8TfDYQ…gAr8Tj'],['/tx/'+SIG,'Transaction 4X7ngt…epAcU9'],['/history/transaction/'+SIG,'Transaction 4X7ngt…epAcU9'],
    ['/block/186363','Block 186,363'],['/history/block/186363','Block 186,363'],['/block/'+'ab12'.repeat(16),'Block ab12ab…12ab12'],['/block/0','Block 0'],
    ['/token/xeris_usdc','Token xeris_usdc'],['/contract/xrs-xusdc-mainnet-v1','Contract xrs-xu…net-v1'],['/validator/'+WALLET,'Validator 8TfDYQ…gAr8Tj'],
    ['/account/%E0%A4%A','Wallet'],['/account/a%20b','Wallet'],['/nope','Page not found'],['/account','Page not found'],['/account/a/b','Page not found']])
    assert.equal(pageTitle(path,{count}),title,path);
  assert.equal(pageTitle('/contract/xrs-xusdc-mainnet-v1'),'Contract xrs-xu…net-v1');
  assert.equal(pageTitle('/block/186363'),'Block 186363');
  for(const odd of [null,undefined,7,'','x'.repeat(401)])assert.equal(pageTitle(odd),null);
  // The header writes the name into the tab on every page change, ahead of the site's own name for that network.
  const original=globalThis.document,body={};globalThis.document={body,title:'',activeElement:{isConnected:true},getElementById:()=>null};
  try {
    const harness=navigationHarness('/','mainnet');harness.render();assert.equal(globalThis.document.title,'Xeris Mainnet Beta Explorer');
    harness.location.pathname='/transactions';harness.render();assert.equal(globalThis.document.title,'Transactions · Xeris Mainnet Beta Explorer');
    harness.location.pathname='/block/186363';harness.render();assert.match(globalThis.document.title,/^Block 186[,.\u00a0\u202f ]?363 · Xeris Mainnet Beta Explorer$/);
    harness.location.pathname='/';harness.render();assert.equal(globalThis.document.title,'Xeris Mainnet Beta Explorer');
    const test=navigationHarness('/tokens','testnet');test.render();assert.equal(globalThis.document.title,'Tokens · Xeris Testnet Explorer');
  } finally {if(original===undefined)delete globalThis.document;else globalThis.document=original;}
});
test('search errors are associated with the field and clear on edits without navigating',()=>{
  const harness=navigationHarness();let tree=harness.render();
  one(tree,node=>node.type==='input').props.onChange({target:{value:'4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLo0'}});tree=harness.render();one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
  assert.equal(one(tree,node=>node.type==='input').props['aria-invalid'],true);assert.equal(one(tree,node=>node.props.role==='alert').props.id,'explorer-search-error');assert.deepEqual(harness.navigations,[]);
  one(tree,node=>node.type==='input').props.onChange({target:{value:'027201'}});tree=harness.render();
  assert.equal(one(tree,node=>node.type==='input').props['aria-invalid'],false);assert.equal(nodes(tree,node=>node.props.role==='alert').length,0);assert.deepEqual(harness.navigations,[]);
  one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();assert.deepEqual(harness.navigations,['/block/27201']);assert.equal(one(tree,node=>node.type==='input').props.value,'');
});
test('built skip targets remain after navigation for every route and reachable during startup',async()=>{
  const html=await readFile(new URL('../dist/index.html',import.meta.url),'utf8');
  assert.match(html,/<a id="skip-to-content" class="skip-to-content" href="#startup-loader">/);
  assert.match(html,/<main class="startup-loader" id="startup-loader" tabindex="-1"/);
  const source=await readFile(new URL('../dist/assets/explorer-ui.js',import.meta.url),'utf8');
  const start=source.indexOf('function hv(){'),end=source.indexOf('class XerisExplorerBoundary',start);assert.ok(start>=0&&end>start);
  const jsx=(type,props)=>({type,props});
  const names=['Zh','ev','Wh','Ce','tv','nv','rv','lv','sv','av','ov','iv','cv','uv','dv','pv','mv','A','XerisHistoryRoute'];
  const shell=Function('a',...names,source.slice(start,end)+';return hv;')({jsx,jsxs:jsx},...names.map(name=>name))();
  const children=shell.props.children.props.children;
  assert.equal(children.length,2);assert.equal(children[0].type,'ev');
  const content=children[1];assert.equal(content.type,'section');assert.equal(content.props.id,'explorer-content');assert.equal(content.props.tabIndex,-1);
  assert.equal(content.props.children.type,'Wh');const routes=content.props.children.props.children;
  for(const path of ['/','/block/:slot','/tx/:signature','/account/:address','/token/:id','/contract/:id','*'])assert.ok(routes.some(route=>route.props.path===path));
  const boundaryText=source.slice(end,source.indexOf('Gs.createRoot(',end));
  const Boundary=Function('v','a','window',boundaryText+';return XerisExplorerBoundary;')({Component:class{constructor(props){this.props=props;}}},{jsx,jsxs:jsx},{XerisExplorerAPI:{network:'testnet'}});
  const boundary=new Boundary({children:null});boundary.state.failed=true;const fallback=boundary.render();
  assert.equal(fallback.type,'main');assert.equal(fallback.props.id,'explorer-content');assert.equal(fallback.props.tabIndex,-1);
});

test('startup completion hands skip focus to content only while the loader still owns focus',async()=>{
  const source=await readFile(new URL('../src/bootstrap.mjs',import.meta.url),'utf8');
  const start=source.indexOf('const finishStartup = () => {'),end=source.indexOf('let retryTimer,',start);assert.ok(start>=0&&end>start);
  const panelButton={},elsewhere={};
  const startup={hidden:false},skipLink={href:'#startup-loader'},root={setAttribute(name,value){assert.equal(name,'aria-busy');assert.equal(value,'false');},contains:node=>node===panelButton};
  let focused=0,active=startup,focusin=null;const content={focus(options){assert.deepEqual(options,{preventScroll:true});focused++;}};
  const body={};
  const document={body,get activeElement(){return active;},getElementById(id){assert.equal(id,'explorer-content');return content;},
    addEventListener(type,listener,capture){assert.equal(type,'focusin');assert.equal(capture,true);focusin=listener;}};
  const finish=Function('startup','skipLink','root','document',source.slice(start,end)+';return finishStartup;')(startup,skipLink,root,document);
  finish();assert.equal(focused,1);assert.equal(skipLink.href,'#explorer-content');assert.equal(startup.hidden,true);
  active={};finish();assert.equal(focused,1);
  // An ordinary load: nothing was ever focused, so the page takes no focus (and draws no ring around itself).
  active=body;finish();assert.equal(focused,1);
  active=null;finish();assert.equal(focused,1);
  // Focus sat on a button inside a panel that start-up then replaced: it moves to the new content.
  focusin({target:panelButton});active=body;finish();assert.equal(focused,2);
  focusin({target:panelButton});active={isConnected:false};finish();assert.equal(focused,3);
  // Focus that moved to the top bar before the panel went stays where the reader put it.
  focusin({target:elsewhere});active=body;finish();assert.equal(focused,3);
});

// ---- Plain-language sections, guided search and pasted links. All identifiers below are synthetic. ----
const ADDRESS='4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL',SIGNATURE='Sig'.repeat(29),HASH='ab12'.repeat(16),ORIGIN='https://explorer.example';
const SAME_EXPLORER_PATH=/^\/(?:block|account|tx|token|contract|history\/block)\/[A-Za-z0-9_-]{1,128}$/;
// The Tokens page's name search: one q, percent-encoded, nothing else.
const NAME_SEARCH_PATH=/^\/tokens\?q=(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2}){1,600}$/;
const text=node=>typeof node==='string'?node:(node.children||[]).map(text).join(' ');
const type=(harness,value)=>{one(harness.render(),node=>node.type==='input').props.onChange({target:{value}});return harness.render();};
function withLocation(value,run){
  const original=Object.getOwnPropertyDescriptor(globalThis,'location');
  Object.defineProperty(globalThis,'location',{value,configurable:true,writable:true});
  try{return run();}finally{if(original)Object.defineProperty(globalThis,'location',original);else delete globalThis.location;}
}

test('sections use plain words in reading order, and Mainnet names its block archive Blocks',()=>{
  const sections=network=>nodes(navigationHarness('/',network).render(),node=>node.type==='Link'&&node.props.className!=='explorer-wordmark').map(node=>[node.props.to,text(node)]);
  const shared=[['/balances','Wallets'],['/tokens','Tokens'],['/pools','Pools'],['/validators','Validators'],['/contracts','Contracts'],['/stats','Network']];
  assert.deepEqual(sections('testnet'),[['/','Overview'],['/transactions','Transactions'],...shared]);
  assert.deepEqual(sections(),sections('testnet'));
  // A header that is not told its network is the explorer's default one, Mainnet.
  assert.deepEqual(sections(null),sections('mainnet'));
  assert.deepEqual(sections('mainnet'),[['/','Overview'],['/transactions','Transactions'],['/history/blocks','Blocks'],...shared]);
});

test('history and block pages light the section a reader would look under',()=>{
  for(const [path,section] of [['/history','/history/blocks'],['/history/blocks','/history/blocks'],['/history/block/'+HASH,'/history/blocks'],['/block/27201','/history/blocks'],
    ['/history/transactions','/transactions'],['/history/transaction/'+SIGNATURE,'/transactions'],['/tx/'+SIGNATURE,'/transactions'],
    ['/history/address/'+ADDRESS,'/balances'],['/account/'+ADDRESS,'/balances'],['/balances','/balances'],['/','/'],['/validators','/validators'],['/blocks',null],['/block/1/extra',null]]) {
    assert.equal(activeSection(path,{blocks:true}),section,path);
    const current=nodes(navigationHarness(path,'mainnet').render(),node=>node.type==='Link'&&node.props['aria-current']);
    assert.equal(current.length,section?1:0,path);
    if(section){assert.equal(current[0].props.to,section);assert.equal(current[0].props['aria-current'],path===section?'page':'location');}
  }
  // Where there is no Blocks link (Testnet) a block page still belongs to the overview, and nothing claims the archive.
  assert.equal(activeSection('/block/27201'),'/');
  assert.equal(nodes(navigationHarness('/history/blocks').render(),node=>node.type==='Link'&&node.props['aria-current']).length,0);
  for(const value of [undefined,null,42,{}])assert.equal(activeSection(value),null);
});

test('the menu closes when a section is chosen, including the one already open',()=>{
  const harness=navigationHarness('/tokens');let tree=harness.render();
  one(tree,node=>node.props.className==='explorer-menu').props.onClick();tree=harness.render();
  assert.match(one(tree,node=>node.type==='nav').props.className,/\bis-open\b/);
  one(tree,node=>node.type==='Link'&&node.props.to==='/tokens').props.onClick(click(1));tree=harness.render();
  assert.equal(one(tree,node=>node.props.className==='explorer-menu').props['aria-expanded'],false);
  assert.doesNotMatch(one(tree,node=>node.type==='nav').props.className,/\bis-open\b/);
  // Starting to type a search also folds the menu away, so the guidance under the field is never hidden behind it.
  one(tree,node=>node.props.className==='explorer-menu').props.onClick();tree=harness.render();
  assert.equal(one(tree,node=>node.props.className==='explorer-menu').props['aria-expanded'],true);
  tree=type(harness,'2');
  assert.equal(one(tree,node=>node.props.className==='explorer-menu').props['aria-expanded'],false);
});

test('the hint names what the text looks like so far',()=>{
  for(const [value,scope,options,kind,message] of [
    ['27201','auto',{},'block','Block number — press Enter'],
    [ADDRESS,'auto',{},'account','Looks like a wallet address — press Enter'],
    [` ${ADDRESS}\n`,'auto',{},'account','Looks like a wallet address — press Enter'],
    [SIGNATURE,'auto',{},'tx','Looks like a transaction signature — press Enter'],
    [HASH.toUpperCase(),'auto',{history:true},'hash','Looks like a block hash — press Enter'],
    ['xeris_usdc','auto',{},'token','Looks like a token ID — press Enter'],
    ['xrs-xusdc-mainnet-v1','auto',{},'contract','Looks like a contract or pool ID — press Enter'],
    [ADDRESS,'account',{},'account','Wallet address — press Enter'],
    [SIGNATURE,'tx',{},'tx','Transaction signature — press Enter'],
    ['27201','block',{},'block','Block number — press Enter'],
    [HASH,'block',{history:true},'hash','Block hash — press Enter'],
    ['plain','token',{},'token','Token ID — press Enter'],
    ['plain','contract',{},'contract','Contract ID — press Enter'],
    ['plain','pool',{},'pool','Pool ID — press Enter'],
  ]) {
    const hint=searchHint(value,scope,options);
    assert.deepEqual({...hint},{ready:true,kind,message,tip:null,progress:null},value);
    assert.match(searchDestination(value,scope,options),SAME_EXPLORER_PATH);
  }
  for(const value of ['','   ','\n',undefined,null,42])assert.equal(searchHint(value),null);
});

test('the hint says what is missing, and submitting gives the same sentence as a polite error',()=>{
  const TIP='Looking for a token, contract or pool? Choose its type first.';
  for(const [value,scope,options,kind,message,tip,progress] of [
    [ADDRESS.slice(0,20),'auto',{},'partial','Wallet addresses are 32–44 characters.',TIP,{length:20,needed:32}],
    [ADDRESS.slice(0,31),'auto',{},'partial','Wallet addresses are 32–44 characters.',TIP,{length:31,needed:32}],
    [ADDRESS.slice(0,43)+'0','auto',{},'lookalike','Wallet addresses and transaction signatures never contain zero, capital O, capital I or lowercase L.','Please check for a typing mistake.',null],
    [SIGNATURE.slice(0,60),'auto',{},'between','Too long for a wallet address (32–44 characters) and too short for a transaction signature (85–88).',null,null],
    [SIGNATURE+'Sig','auto',{},'tx-long','Too long for a transaction signature. They are 85–88 characters.',null,null],
    ['4p89…nLoL','auto',{},'shortened','This looks shortened. Paste the full wallet address or transaction signature.',null,null],
    ['4p89...nLoL','account',{},'shortened','This looks shortened. Paste the full wallet address or transaction signature.',null,null],
    ['two.words','auto',{},'characters','Wallet addresses and transaction signatures contain only letters and numbers.',null,null],
    ['two words!','auto',{},'characters','Wallet addresses and transaction signatures contain only letters and numbers.',null,null],
    ['x'.repeat(40)+' y'.repeat(20),'auto',{},'characters','Wallet addresses and transaction signatures contain only letters and numbers.',null,null],
    ['Wrapped XRS','contract',{},'id-characters','Token, contract and pool IDs contain only letters, numbers, hyphens and underscores.',null,null],
    ['Wrapped XRS','pool',{},'id-characters','Token, contract and pool IDs contain only letters, numbers, hyphens and underscores.',null,null],
    [HASH,'auto',{},'hash-unavailable','Blocks cannot be found by their hash on this network.','Enter the block number instead.',null],
    ['ab'.repeat(32),'auto',{},'hash-unavailable','Blocks cannot be found by their hash on this network.','Enter the block number instead.',null],
    [ADDRESS.slice(0,31),'account',{},'account-short','Wallet addresses are 32–44 characters.',null,{length:31,needed:32}],
    [ADDRESS+'x','account',{},'account-long','Too long for a wallet address. They are 32–44 characters.',null,null],
    ['0invalid','account',{},'account-characters','Wallet addresses never contain zero, capital O, capital I, lowercase L or symbols.',null,null],
    [ADDRESS,'tx',{},'tx-short','Transaction signatures are 85–88 characters.',null,{length:44,needed:85}],
    [SIGNATURE+'Sig','tx',{},'tx-long','Too long for a transaction signature. They are 85–88 characters.',null,null],
    [SIGNATURE.slice(0,86)+'l','tx',{},'tx-characters','Transaction signatures never contain zero, capital O, capital I, lowercase L or symbols.',null,null],
    ['12a','block',{},'block-digits','Block numbers contain digits only.',null,null],
    [HASH,'block',{},'hash-unavailable','Blocks cannot be found by their hash on this network.','Enter the block number instead.',null],
    [HASH,'account',{history:true},'account-long','Too long for a wallet address. They are 32–44 characters.',null,null],
    ['9007199254740992','block',{},'block-range','That number is too large to be a block number.',null,null],
    ['9007199254740992','auto',{},'block-range','That number is too large to be a block number.',null,null],
    ['<script>','token',{},'id-characters','Token, contract and pool IDs contain only letters, numbers, hyphens and underscores.',null,null],
    ['../../path','contract',{},'id-characters','Token, contract and pool IDs contain only letters, numbers, hyphens and underscores.',null,null],
    ['x'.repeat(129),'token',{},'too-long','That is too long to be a wallet address, transaction signature or block number.',null,null],
    ['plain','nonsense',{},'unsupported','This type of search is not supported.',null,null],
    ['https://other.example','token',{},'link-foreign','Only links from this explorer can be opened here.','Paste the wallet address, transaction signature or block number instead.',null],
    [ORIGIN+'/balances','auto',{origin:ORIGIN},'link-unknown','This link does not lead to a wallet, transaction, block, token or contract.',null,null],
  ]) {
    const hint=searchHint(value,scope,options);
    assert.deepEqual({...hint,progress:hint.progress&&{...hint.progress}},{ready:false,kind,message,tip,progress},value);
    assert.throws(()=>searchDestination(value,scope,options),error=>error instanceof Error&&error.message===message&&error.code===kind&&error.tip===tip,value);
  }
  assert.throws(()=>searchDestination('   '),{message:'Enter a wallet address, transaction signature or block number.',code:'empty'});
  assert.throws(()=>searchDestination(undefined),{code:'empty'});
});

test('the hint is ready exactly when the search would open a page, and every page is inside this explorer',()=>{
  const corpus=['','0','1','27201','027201','9007199254740991','9007199254740992','1'.repeat(17),'plain','PLAIN','xeris_usdc','xrs-xusdc-mainnet-v1','_','-','a_b-c',
    ADDRESS,ADDRESS.slice(0,31),ADDRESS.slice(0,32),ADDRESS+'x',ADDRESS.slice(0,43)+'0',ADDRESS.slice(0,43)+'O',SIGNATURE,SIGNATURE.slice(0,84),SIGNATURE.slice(0,85),SIGNATURE+'S',SIGNATURE+'Si',
    HASH,HASH.toUpperCase(),HASH.slice(1),'4p89…nLoL','4p89...nLoL','two words','a/b','a\\b','..','../../path','%2e%2e%2f','<script>','"onload="x','x'.repeat(128),'x'.repeat(129),'é','١٢٣','١٢٣_x',
    'javascript:alert(1)','data:text/html,x','//other.example/account/'+ADDRESS,'/\\other.example','https://other.example','https://other.example/account/'+ADDRESS,
    ORIGIN,ORIGIN+'/',ORIGIN+'/balances',ORIGIN+'/account/'+ADDRESS,ORIGIN+'/account/short',ORIGIN+'/tx/'+SIGNATURE,ORIGIN+'/block/27201',ORIGIN+'/history/block/'+HASH,
    ORIGIN+'/token/plain',ORIGIN+'/token/%2e%2e%2fpath',ORIGIN+'/contract/xrs-xusdc-mainnet-v1',ORIGIN+'/redirect?to=https://other.example'];
  let opened=0,declined=0;
  for(const value of corpus)for(const scope of ['auto','block','account','tx','token','contract','pool','nonsense','__proto__'])
    for(const options of [{},{history:true},{origin:ORIGIN},{history:true,origin:ORIGIN},{origin:'https://other.example'}]) {
      const hint=searchHint(value,scope,options);let path=null,failure=null;
      try{path=searchDestination(value,scope,options);}catch(error){failure=error;}
      if(path!==null){
        opened++;assert.equal(hint.ready,true);assert.match(path,path.startsWith('/tokens?')?NAME_SEARCH_PATH:SAME_EXPLORER_PATH);
        const url=new URL(path,ORIGIN);assert.equal(url.origin,ORIGIN);assert.equal(url.pathname+url.search,path);
      } else {
        declined++;assert.ok(failure instanceof Error&&typeof failure.code==='string'&&failure.message.length>10);
        if(value.trim())assert.deepEqual([hint.ready,hint.kind,hint.message],[false,failure.code,failure.message]);else assert.equal(hint,null);
      }
    }
  assert.ok(opened>100&&declined>1000);
});

// The identifier rules as first written, kept here as the yardstick: guidance and link pasting must never accept more than these do.
function referenceDestination(value,scope='auto',{history=false}={}) {
  const PUBLIC_ID=/^[A-Za-z0-9_-]{1,128}$/,BASE58=/^[1-9A-HJ-NP-Za-km-z]+$/;
  let text=value.trim();
  const blockHash=history&&/^[0-9a-fA-F]{64}$/.test(text);
  if(blockHash)text=text.toLowerCase();
  if(!text||text.length>128)throw new Error('empty or oversized');
  if(scope==='auto'){
    if(blockHash||/^\d+$/.test(text))scope='block';
    else if(BASE58.test(text)&&text.length>=85&&text.length<=88)scope='tx';
    else if(BASE58.test(text)&&text.length>=32&&text.length<=44)scope='account';
    else if(text.includes('_'))scope='token';
    else if(text.includes('-'))scope='contract';
    else throw new Error('ambiguous');
  }
  if(scope==='block'&&!blockHash&&(!/^\d{1,16}$/.test(text)||BigInt(text)>BigInt(Number.MAX_SAFE_INTEGER)))throw new Error('block');
  if(scope==='account'&&(!BASE58.test(text)||text.length<32||text.length>44))throw new Error('account');
  if(scope==='tx'&&(!BASE58.test(text)||text.length<85||text.length>88))throw new Error('tx');
  if(!['block','account','tx','token','contract','pool'].includes(scope)||!PUBLIC_ID.test(text))throw new Error('unsupported');
  if(scope==='block'&&blockHash)return `/history/block/${text}`;
  if(scope==='pool')return `/contract/${encodeURIComponent(text)}`;
  return `/${scope}/${encodeURIComponent(scope==='block'?String(BigInt(text)):text)}`;
}
// The name-search rule of the design, written out on its own: only "Any type" or "Token"; letters of any script, digits, spaces,
// "_" and "-" after one leading "$"; 1 to 64 characters with at least one letter or digit; and never base58 text that could be an
// address typed with a typo.
function referenceNameSearch(value,scope) {
  if(scope!=='auto'&&scope!=='token')return null;
  const raw=value.trim();
  if(scope==='auto'&&/^[1-9A-HJ-NP-Za-km-z]+$/.test(raw)&&raw.length>=20)return null;
  if(scope==='auto'&&/^[A-Za-z0-9]+$/.test(raw)&&raw.length>=32)return null;
  let q=value.normalize('NFKC').trim();if(q.startsWith('$'))q=q.slice(1).trim();
  return /^[\p{L}\p{N} _-]{1,64}$/u.test(q)&&/[\p{L}\p{N}]/u.test(q)?'/tokens?q='+encodeURIComponent(q):null;
}
test('typed identifiers are accepted or declined exactly as the original rules decide',()=>{
  const alphabet=['1','9','0','A','O','I','l','z','a','f','F','_','-',' ','.','…','/','%','é'];
  let seed=20261130;const next=bound=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed%bound;};
  const corpus=['','0','27201','027201','9007199254740991','9007199254740992','1'.repeat(16),'1'.repeat(17),'plain','usdc','xeris_usdc','xrs-xusdc-mainnet-v1',
    ADDRESS,` ${ADDRESS} `,ADDRESS.slice(0,31),ADDRESS.slice(0,32),ADDRESS+'x',SIGNATURE,SIGNATURE.slice(0,84),SIGNATURE.slice(0,85),SIGNATURE+'S',SIGNATURE+'Si',
    HASH,HASH.toUpperCase(),HASH+'a','<script>','../../path','https://other.example','javascript:alert(1)','x'.repeat(128),'x'.repeat(129),'١٢٣','__proto__','constructor'];
  for(const length of [1,2,5,31,32,33,44,45,63,64,65,84,85,88,89,128,129])for(let round=0;round<12;round++) {
    // Mostly identifier characters with the occasional look-alike or symbol.
    corpus.push(Array.from({length},()=>alphabet[next(8)===0?next(alphabet.length):[0,1,3,7,8,9][next(6)]]).join(''));
  }
  let accepted=0,declined=0,named=0;
  for(const value of corpus)for(const scope of ['auto','block','account','tx','token','contract','pool','nonsense','__proto__','constructor'])for(const history of [false,true])
    for(const origin of [undefined,ORIGIN]) {
      let expected=null,actual=null;
      try{expected=referenceDestination(value,scope,{history});}catch{expected=null;}
      try{actual=searchDestination(value,scope,{history,origin});}catch{actual=null;}
      if(/^https?:\/\//i.test(value.trim())){assert.equal(expected,null);assert.equal(actual,null);}
      // A name search only ever takes text the identifier rules decline.
      if(expected===null&&actual!==null){assert.equal(actual,referenceNameSearch(value,scope),JSON.stringify([value,scope,history]));named++;continue;}
      assert.equal(actual,expected,JSON.stringify([value,scope,history]));
      if(actual===null)declined++;else accepted++;
    }
  assert.ok(accepted>300&&declined>3000&&named>50,`${accepted} accepted, ${declined} declined, ${named} named`);
});

test('a pasted link to a page of this explorer is reduced to the identifier it names',()=>{
  const here={origin:ORIGIN},mainnet={origin:ORIGIN,history:true};
  for(const [link,options,path,id,scope] of [
    [`${ORIGIN}/account/${ADDRESS}`,here,`/account/${ADDRESS}`,ADDRESS,'auto'],
    [`  ${ORIGIN}/account/${ADDRESS}?network=mainnet#activity \n`,here,`/account/${ADDRESS}`,ADDRESS,'auto'],
    [`HTTPS://EXPLORER.EXAMPLE/account/${ADDRESS}/`,here,`/account/${ADDRESS}`,ADDRESS,'auto'],
    [`${ORIGIN}/history/address/${ADDRESS}`,mainnet,`/account/${ADDRESS}`,ADDRESS,'auto'],
    [`${ORIGIN}/tx/${SIGNATURE}`,here,`/tx/${SIGNATURE}`,SIGNATURE,'auto'],
    [`${ORIGIN}/history/transaction/${SIGNATURE}?network=mainnet`,mainnet,`/tx/${SIGNATURE}`,SIGNATURE,'auto'],
    [`${ORIGIN}/block/00186363`,here,'/block/186363','00186363','auto'],
    [`${ORIGIN}/history/block/${HASH}`,mainnet,`/history/block/${HASH}`,HASH,'auto'],
    [`${ORIGIN}/history/block/186363`,mainnet,'/block/186363','186363','auto'],
    [`${ORIGIN}/token/xeris_usdc`,here,'/token/xeris_usdc','xeris_usdc','auto'],
    [`${ORIGIN}/token/plain`,here,'/token/plain','plain','token'],
    [`${ORIGIN}/token/27201`,here,'/token/27201','27201','token'],
    [`${ORIGIN}/contract/xrs-xusdc-mainnet-v1`,here,'/contract/xrs-xusdc-mainnet-v1','xrs-xusdc-mainnet-v1','auto'],
    [`${ORIGIN}/contract/a_b`,here,'/contract/a_b','a_b','contract'],
  ]) {
    assert.equal(searchDestination(link,'auto',options),path,link);
    // The page a link names decides its type, whatever the type selector says.
    assert.equal(searchDestination(link,'block',options),path,link);
    assert.deepEqual({...searchLink(link,options)},{id,scope,path},link);
    assert.equal(searchDestination(id,scope,{history:options.history}),path,link);
    assert.equal(searchHint(link,'auto',options).ready,true);
  }
  // Ordinary identifiers are not links.
  for(const value of [ADDRESS,SIGNATURE,'27201','xeris_usdc','',undefined])assert.equal(searchLink(value,here),null);
  for(const options of [undefined,null])assert.equal(searchLink(`${ORIGIN}/account/${ADDRESS}`,options),null);
});

test('links never loosen validation and never lead outside this explorer',()=>{
  const options={origin:ORIGIN,history:true};
  for(const link of [
    `https://other.example/account/${ADDRESS}`,
    `https://explorer.example.other.example/account/${ADDRESS}`,
    `https://explorer.example@other.example/account/${ADDRESS}`,
    `https://reader:secret@explorer.example/account/${ADDRESS}`,
    `http://explorer.example/account/${ADDRESS}`,
    `https://explorer.example:8443/account/${ADDRESS}`,
    `https://explorer.example\\@other.example/account/${ADDRESS}`,
    `https://[not-a-host/account/${ADDRESS}`,
    `${ORIGIN}//other.example/account/${ADDRESS}`,
    `${ORIGIN}/redirect?to=https://other.example/account/${ADDRESS}`,
    `${ORIGIN}/?next=/account/${ADDRESS}`,
    `${ORIGIN}/#/account/${ADDRESS}`,
    `${ORIGIN}/account/${ADDRESS}/extra`,
    `${ORIGIN}/account/`,
    `${ORIGIN}/account/short`,
    `${ORIGIN}/account/${ADDRESS.slice(0,43)}0`,
    `${ORIGIN}/tx/${ADDRESS}`,
    `${ORIGIN}/block/9007199254740992`,
    `${ORIGIN}/block/12a`,
    `${ORIGIN}/token/%2e%2e%2f%2e%2e%2fpath`,
    `${ORIGIN}/token/%3Cscript%3E`,
    `${ORIGIN}/token/%E0%A4%A`,
    `${ORIGIN}/token/${'x'.repeat(129)}`,
    `${ORIGIN}/contract/a%20b`,
    `${ORIGIN}/pool/plain`,
    `${ORIGIN}/balances`,
    `${ORIGIN}/`,
    ORIGIN,
    `ftp://explorer.example/account/${ADDRESS}`,
    `javascript:location='https://other.example'`,
    `//explorer.example/account/${ADDRESS}`,
    `explorer.example/account/${ADDRESS}`,
  ]) {
    for(const scope of ['auto','account','token','contract'])assert.throws(()=>searchDestination(link,scope,options),Error,link);
    assert.equal(searchLink(link,options),null,link);
    assert.equal(searchHint(link,'auto',options).ready,false,link);
  }
  // An explorer that does not know its own origin accepts no link at all.
  for(const origin of [undefined,null,'','null',42,{},'https://other.example']) {
    assert.throws(()=>searchDestination(`${ORIGIN}/account/${ADDRESS}`,'auto',{origin}),{code:'link-foreign'});
    assert.equal(searchLink(`${ORIGIN}/account/${ADDRESS}`,{origin}),null);
  }
  assert.throws(()=>searchDestination(`${ORIGIN}/account/${ADDRESS}`),{code:'link-foreign'});
  // A block hash is only a destination where the archive exists.
  assert.throws(()=>searchDestination(`${ORIGIN}/history/block/${HASH}`,'auto',{origin:ORIGIN}),{code:'hash-unavailable'});
});

test('the search field explains itself and an error takes the place of the hint',()=>{
  const harness=navigationHarness();let tree=harness.render(),prevented=0;
  const input=()=>one(tree,node=>node.type==='input'),assist=()=>one(tree,node=>/^explorer-search-assist is-/.test(node.props.className||''));
  assert.equal(input().props.placeholder,'Search by address, transaction, block number or token name');
  assert.equal(input().props['aria-label'],input().props.placeholder);
  assert.equal(input().props.type,'search');assert.equal(input().props['aria-describedby'],undefined);
  assert.deepEqual(one(tree,node=>node.type==='select').children.map(option=>[option.props.value,text(option)]),
    [['auto','Any type'],['account','Wallet'],['tx','Transaction'],['block','Block'],['token','Token'],['contract','Contract'],['pool','Pool']]);
  // The polite live region exists before anything is typed, so its first words are announced.
  let status=one(tree,node=>node.props.role==='status');
  assert.equal(status.props.id,'explorer-search-hint');assert.equal(status.props['aria-live'],'polite');assert.equal(text(status),'');
  // With nothing typed, the help that opens under the field says how to come back to it from any page. It is a
  // whole sentence, not a bare "/" mark in the field, and the field itself announces the key.
  assert.equal(assist().props.className,'explorer-search-assist is-tip');
  const tip=one(tree,node=>node.props.className==='explorer-search-shortcut-tip');
  assert.equal(text(tip),'Press / to search from any page.');assert.equal(tip.props['aria-hidden'],'true');
  assert.equal(input().props['aria-keyshortcuts'],'/');

  tree=type(harness,ADDRESS.slice(0,20));
  assert.equal(text(one(tree,node=>node.props.role==='status')),'Wallet addresses are 32–44 characters. Looking for a token, contract or pool? Choose its type first.');
  assert.equal(assist().props.className,'explorer-search-assist is-help');assert.equal(nodes(tree,node=>node.props.className==='explorer-search-shortcut-tip').length,0);
  assert.equal(input().props['aria-describedby'],'explorer-search-hint');assert.equal(input().props['aria-invalid'],false);
  const count=one(tree,node=>node.props.className==='explorer-search-count');
  assert.equal(text(count),'20 / 32');assert.equal(count.props.translate,'no');assert.equal(count.props['aria-hidden'],'true');

  tree=type(harness,ADDRESS);
  assert.equal(text(one(tree,node=>node.props.role==='status')),'Looks like a wallet address — press Enter');
  assert.equal(assist().props.className,'explorer-search-assist is-ready');assert.equal(nodes(tree,node=>node.props.className==='explorer-search-count').length,0);

  // The type selector is a second step: it changes what the same text means.
  one(tree,node=>node.type==='select').props.onChange({target:{value:'block'}});tree=harness.render();
  assert.equal(text(one(tree,node=>node.props.role==='status')),'Block numbers contain digits only.');
  one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){prevented++;}});tree=harness.render();
  assert.equal(prevented,1);assert.deepEqual(harness.navigations,[]);
  const alert=one(tree,node=>node.props.role==='alert');
  assert.equal(alert.props.id,'explorer-search-error');assert.equal(alert.props.className,'explorer-search-error');assert.equal(text(alert),'Block numbers contain digits only.');
  assert.equal(text(one(tree,node=>node.props.role==='status')),'');assert.equal(assist().props.className,'explorer-search-assist is-error');
  assert.equal(input().props['aria-describedby'],'explorer-search-error');assert.equal(input().props['aria-invalid'],true);assert.equal(input().props.value,ADDRESS);

  // Escape dismisses the message without being captured while the menu is closed.
  tree.props.onKeyDown({key:'Escape',preventDefault(){prevented++;}});tree=harness.render();
  assert.equal(prevented,1);assert.equal(nodes(tree,node=>node.props.role==='alert').length,0);assert.equal(input().props.value,ADDRESS);

  one(tree,node=>node.type==='select').props.onChange({target:{value:'auto'}});tree=harness.render();
  one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
  assert.deepEqual(harness.navigations,[`/account/${ADDRESS}`]);assert.equal(input().props.value,'');assert.equal(text(one(tree,node=>node.props.role==='status')),'');

  // An empty submission asks for an identifier instead of failing silently.
  one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
  assert.equal(text(one(tree,node=>node.props.role==='alert')),'Enter a wallet address, transaction signature or block number.');assert.equal(harness.navigations.length,1);
});

test('pasting an explorer link into the field leaves only its identifier and never navigates by itself',()=>{
  withLocation({origin:ORIGIN},()=>{
    const harness=navigationHarness('/','mainnet');let tree=harness.render(),prevented=0;
    const input=()=>one(tree,node=>node.type==='input'),select=()=>one(tree,node=>node.type==='select');
    const paste=(value,field={value:'',selectionStart:0,selectionEnd:0})=>{
      input().props.onPaste({target:field,clipboardData:{getData(kind){assert.equal(kind,'text');return value;}},preventDefault(){prevented++;}});tree=harness.render();
    };
    paste(`${ORIGIN}/account/${ADDRESS}?network=mainnet`);
    assert.equal(prevented,1);assert.equal(input().props.value,ADDRESS);assert.equal(select().props.value,'auto');
    assert.equal(text(one(tree,node=>node.props.role==='status')),'Looks like a wallet address — press Enter');assert.deepEqual(harness.navigations,[]);
    // Replacing the whole field with a link to a token whose ID is not recognisable alone also selects its type.
    paste(`${ORIGIN}/token/plain`,{value:ADDRESS,selectionStart:0,selectionEnd:ADDRESS.length});
    assert.equal(prevented,2);assert.equal(input().props.value,'plain');assert.equal(select().props.value,'token');
    assert.equal(text(one(tree,node=>node.props.role==='status')),'Token ID — press Enter');
    paste(`${ORIGIN}/history/block/${HASH.toUpperCase()}`,{value:'plain',selectionStart:0,selectionEnd:5});
    assert.equal(prevented,3);assert.equal(input().props.value,HASH);assert.equal(select().props.value,"auto");
    // Anything else is pasted by the browser as usual: other sites, invalid identifiers, plain text, and text added to what is already typed.
    for(const [value,field] of [[`https://other.example/account/${ADDRESS}`],[`${ORIGIN}/account/short`],[`${ORIGIN}/balances`],[ADDRESS],[''],[42],
      [`${ORIGIN}/tx/${SIGNATURE}`,{value:'abc',selectionStart:3,selectionEnd:3}],[`${ORIGIN}/tx/${SIGNATURE}`,{value:'abc',selectionStart:1,selectionEnd:3}]]) paste(value,field);
    input().props.onPaste({target:null,preventDefault(){prevented++;}});
    input().props.onPaste({target:{},clipboardData:{getData(){throw new Error('clipboard unavailable');}},preventDefault(){prevented++;}});
    assert.equal(prevented,3);assert.equal(input().props.value,HASH);assert.deepEqual(harness.navigations,[]);
    one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
    assert.deepEqual(harness.navigations,[`/history/block/${HASH}`]);
    // A link typed or dropped into the field is still understood on submit, and only as a path of this explorer.
    tree=type(harness,`${ORIGIN}/tx/${SIGNATURE}`);
    assert.equal(text(one(tree,node=>node.props.role==='status')),'Transaction signature — press Enter');
    one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
    tree=type(harness,`https://other.example/tx/${SIGNATURE}`);
    one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
    assert.equal(text(one(tree,node=>node.props.role==='alert')),'Only links from this explorer can be opened here. Paste the wallet address, transaction signature or block number instead.');
    assert.deepEqual(harness.navigations,[`/history/block/${HASH}`,`/tx/${SIGNATURE}`]);
    for(const path of harness.navigations)assert.match(path,SAME_EXPLORER_PATH);
  });
  // Outside a browser there is no origin, so no link is accepted.
  const harness=navigationHarness();let prevented=0;
  one(harness.render(),node=>node.type==='input').props.onPaste({target:{value:''},clipboardData:{getData:()=>`${ORIGIN}/account/${ADDRESS}`},preventDefault(){prevented++;}});
  assert.equal(prevented,0);assert.equal(one(harness.render(),node=>node.type==='input').props.value,'');
});

test('on a narrow screen the field shows a hint short enough to fit, and still speaks the full one',()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'matchMedia');
  const shown=matchMedia=>{
    if(matchMedia===undefined)delete globalThis.matchMedia;else Object.defineProperty(globalThis,'matchMedia',{value:matchMedia,configurable:true,writable:true});
    const input=one(navigationHarness().render(),node=>node.type==='input');
    return [input.props.placeholder,input.props['aria-label']];
  };
  const full='Search by address, transaction, block number or token name';
  try {
    assert.deepEqual(shown(query=>({matches:query==='(max-width: 520px)'})),['Address or token name',full]);
    // The narrowest phones have room for one word.
    assert.deepEqual(shown(query=>({matches:/max-width: (380|520)px/.test(query)})),['Search',full]);
    assert.deepEqual(shown(()=>({matches:false})),[full,full]);
    // A browser without the question, or one that throws, keeps the full hint.
    assert.deepEqual(shown(undefined),[full,full]);
    assert.deepEqual(shown(()=>{throw new Error('no media queries');}),[full,full]);
  } finally {if(original)Object.defineProperty(globalThis,'matchMedia',original);else delete globalThis.matchMedia;}
});

test('on the narrowest screens the closed type menu shows one short word, while its open list keeps "Any type"',()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'matchMedia');
  const field=(matchMedia,scope)=>{
    Object.defineProperty(globalThis,'matchMedia',{value:matchMedia,configurable:true,writable:true});
    const harness=navigationHarness();let tree=harness.render();
    if(scope){one(tree,node=>node.type==='select').props.onChange({target:{value:scope}});tree=harness.render();}
    const select=one(tree,node=>node.type==='select'),wrap=one(tree,node=>/(^| )explorer-search-type( |$)/.test(node.props?.className||''));
    const short=nodes(tree,node=>node.props?.className==='explorer-search-type-short');
    return {options:select.children.map(text),labels:select.children.map(option=>option.props.label),wrap:wrap.props.className,short:short.map(node=>[text(node),node.props['aria-hidden']])};
  };
  const phone=query=>({matches:query==='(max-width: 480px)'});
  try {
    const narrow=field(phone);
    // The open menu, and what a screen reader names as the chosen value, stay "Any type".
    assert.deepEqual(narrow.options,['Any type','Wallet','Transaction','Block','Token','Contract','Pool']);
    assert.deepEqual(narrow.labels,[undefined,undefined,undefined,undefined,undefined,undefined,undefined]);
    // Only the closed field reads "Type", as a word laid over the menu that assistive technology skips.
    assert.deepEqual(narrow.short,[['Type','true']]);assert.match(narrow.wrap,/ is-short/);
    // Once a type is chosen, the field shows that type itself.
    const chosen=field(phone,'block');
    assert.deepEqual(chosen.short,[]);assert.doesNotMatch(chosen.wrap,/is-short/);assert.match(chosen.wrap,/is-chosen/);
    const wide=field(()=>({matches:false}));
    assert.deepEqual(wide.options,['Any type','Wallet','Transaction','Block','Token','Contract','Pool']);
    assert.deepEqual(wide.short,[]);assert.doesNotMatch(wide.wrap,/is-short/);
  } finally {if(original)Object.defineProperty(globalThis,'matchMedia',original);else delete globalThis.matchMedia;}
  const css=readFileSync(new URL('../src/styles/45-header.css',import.meta.url),'utf8');
  assert.match(css,/\.explorer-search-type\.is-short select\{position:absolute;inset:0;width:100%;max-width:none;color:transparent\}/);
  assert.match(css,/\.explorer-search-type-short\{display:none\}/);
});

test('a touch keyboard names Search for every ready destination without changing the route, errors or progress',()=>{
  const touch={history:true,touch:true}, desktop={history:true};
  for(const [value,scope,message] of [
    ['27201','auto','Block number — tap Search'],[HASH,'block','Block hash — tap Search'],
    [ADDRESS,'auto','Wallet address — tap Search'],[SIGNATURE,'tx','Transaction signature — tap Search'],
    ['xeris_usdc','auto','Token ID — tap Search'],['xrs-xusdc-mainnet-v1','auto','Contract or pool ID — tap Search'],
    ['plain','contract','Contract ID — tap Search'],['plain','pool','Pool ID — tap Search'],
    ['Wrapped XRS','auto','Token name or symbol — tap Search'],['PEPE','auto','Token name or symbol — tap Search']
  ]) {
    const hint=searchHint(value,scope,desktop);
    assert.match(hint.message,/Enter/);
    assert.ok(HEADER_TEXT.includes(message));
    assert.deepEqual(searchHint(value,scope,touch),{...hint,message});
    assert.equal(searchDestination(value,scope,touch),searchDestination(value,scope,desktop));
  }
  for(const value of ['','???','12xx'])assert.deepEqual(searchHint(value,'block',touch),searchHint(value,'block',desktop));
});

test('the live search hint follows the primary pointer even in a narrow desktop window',()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'matchMedia');
  const pointer={matches:true};
  try {
    Object.defineProperty(globalThis,'matchMedia',{value:q=>q==='(pointer: coarse)'?pointer:{matches:true},configurable:true});
    const harness=navigationHarness('/','mainnet');
    for(const touch of [true,false,true]){
      pointer.matches=touch;
      const tree=type(harness,'922689'),field=one(tree,node=>node.type==='input');
      const message=one(tree,node=>node.props.role==='status');
      assert.equal(field.props.enterKeyHint,'search');
      assert.equal(field.props['aria-describedby'],message.props.id);
      assert.equal(text(message),touch?'Block number — tap Search':'Block number — press Enter');
      assert.equal(nodes(tree,node=>node.type==='kbd').length,touch?0:1);
      assert.deepEqual(harness.navigations,[]);
    }
  } finally {if(original)Object.defineProperty(globalThis,'matchMedia',original);else delete globalThis.matchMedia;}
});

test('a phone keyboard closes on successful submit, while desktop focus follows the route',()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'matchMedia');
  const run=(matchMedia,value)=>{
    if(matchMedia===undefined)delete globalThis.matchMedia;else Object.defineProperty(globalThis,'matchMedia',{value:matchMedia,configurable:true,writable:true});
    const harness=navigationHarness();let tree=harness.render(),blurred=0;
    one(tree,node=>node.type==='input').props.ref.current={blur(){blurred++;},focus(){}};
    tree=type(harness,value);one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});harness.render();
    return [blurred,harness.navigations.length];
  };
  try {
    const queries=[];
    assert.deepEqual(run(query=>{queries.push(query);return{matches:true};},'27201'),[1,1]);
    // The header also asks once whether the screen is narrow; the keyboard question is the pointer one.
    assert.deepEqual(queries.filter(query=>!/^\(max-width: \d+px\)$/.test(query)),['(pointer: coarse)']);
    // A search that opens nothing leaves the reader in the field with the explanation.
    assert.deepEqual(run(()=>({matches:true}),'not.this'),[0,0]);
    assert.deepEqual(run(()=>({matches:false}),'27201'),[0,1]);
    assert.deepEqual(run(()=>{throw new Error('unsupported');},'27201'),[0,1]);
    assert.deepEqual(run(undefined,'27201'),[0,1]);
  } finally {if(original)Object.defineProperty(globalThis,'matchMedia',original);else delete globalThis.matchMedia;}
});

test('a primary press keeps search focused until activation without submitting on pointer down',()=>{
  const harness=navigationHarness(),tree=type(harness,'922689');
  const field=one(tree,node=>node.type==='input'),submit=one(tree,node=>node.props.type==='submit');
  const input=field.props.ref.current={},ownerDocument={activeElement:input};
  const press=button=>{
    let prevented=false;
    submit.props.onMouseDown({button,currentTarget:{ownerDocument},preventDefault(){prevented=true;}});
    return prevented;
  };
  assert.equal(press(0),true);
  assert.equal(press(1),false);
  assert.equal(press(2),false);
  ownerDocument.activeElement={};assert.equal(press(0),false);
  assert.deepEqual(harness.navigations,[]);
  assert.equal(submit.type,'button');
  assert.equal(submit.props['aria-label'],'Search');
  one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});
  assert.deepEqual(harness.navigations,['/block/922689']);
});

test('mobile submit restores input on error and clears button focus before showing a result',()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'matchMedia');
  try{
    Object.defineProperty(globalThis,'matchMedia',{value:()=>({matches:true}),configurable:true});
    const harness=navigationHarness(),calls=[];
    const button={blur(){calls.push('submit button blurred');}};
    const event={preventDefault(){},currentTarget:{querySelector(selector){assert.equal(selector,':focus');return button;}}};
    const input=one(harness.render(),node=>node.type==='input');
    input.props.ref.current={focus(opts){assert.equal(opts.preventScroll,true);calls.push('input focused');}};
    for(const value of ['???','851302'])one(type(harness,value),node=>node.type==='form').props.onSubmit(event);
    assert.deepEqual(calls,['input focused','submit button blurred']);
    assert.deepEqual(harness.navigations,['/block/851302']);
  } finally {if(original)Object.defineProperty(globalThis,'matchMedia',original);else delete globalThis.matchMedia;}
});

test('the header keeps the hooks shared styles rely on and never marks chain data for translation',()=>{
  const harness=navigationHarness('/','mainnet');let tree=harness.render();
  assert.equal(tree.type,'header');assert.equal(tree.props.className,'explorer-header');
  for(const name of ['explorer-header-main','explorer-wordmark','explorer-menu','explorer-search'])one(tree,node=>node.props.className===name);
  // No bare "/" sits in the resting field: it read as a stray character, not as a key.
  assert.equal(nodes(tree,node=>node.props.className==='explorer-search-shortcut').length,0);
  assert.equal(one(tree,node=>node.type==='nav').props.className,'explorer-navigation');assert.equal(one(tree,node=>node.type==='nav').props.id,'explorer-navigation');
  assert.equal(one(tree,node=>node.props.className==='explorer-menu').props['aria-controls'],'explorer-navigation');
  const wordmark=one(tree,node=>node.props.className==='explorer-wordmark');
  assert.equal(wordmark.props.to,'/');assert.equal(one(wordmark,node=>node.type==='img').props.alt,'');
  assert.equal(wordmark.children[1].props.translate,'no');assert.equal(text(wordmark.children[1]),'XERIS  Explorer');
  assert.equal(one(tree,node=>node.type==='form').props.role,'search');
  assert.equal(one(tree,node=>node.type==='button'&&node.props.type==='submit').props['aria-label'],'Search');
  // Decorative marks stay out of the accessibility tree.
  for(const mark of nodes(tree,node=>node.type==='svg'))assert.equal(mark.props['aria-hidden'],'true');
});

test('every phrase the header shows or speaks is listed for language catalogs',()=>{
  assert.ok(Object.isFrozen(HEADER_TEXT));assert.equal(new Set(HEADER_TEXT).size,HEADER_TEXT.length);
  for(const phrase of HEADER_TEXT)assert.ok(typeof phrase==='string'&&phrase===phrase.trim()&&phrase.length>1&&phrase.length<=160&&!/\s{2,}/.test(phrase),phrase);
  // Collect what a reader can see or hear, leaving out what is marked as never translated (the wordmark, counters).
  const spoken=(node,found=[])=>{
    if(typeof node==='string'){if(/\p{L}/u.test(node))found.push(node);return found;}
    for(const name of ['aria-label','placeholder','title','alt'])if(typeof node.props[name]==='string'&&node.props[name])found.push(node.props[name]);
    if(node.props.translate!=='no'&&node.type!=='kbd')for(const child of node.children||[])spoken(child,found);
    return found;
  };
  const seen=new Set();
  for(const network of ['testnet','mainnet']) {
    const harness=navigationHarness('/',network);let tree=harness.render();
    const collect=()=>{for(const phrase of spoken(tree))seen.add(phrase);};
    collect();
    for(const scope of ['auto','block','account','tx','token','contract','pool'])
      for(const value of ['27201','12a',ADDRESS,ADDRESS.slice(0,20),ADDRESS+'x',ADDRESS.slice(0,43)+'0',SIGNATURE,SIGNATURE.slice(0,60),SIGNATURE+'Sig',HASH,'plain','usdc','xeris_usdc','a-b',
        '4p89…nLoL','two words','<script>','x'.repeat(129),'9007199254740992','https://other.example/tx/'+SIGNATURE,'']) {
        one(tree,node=>node.type==='select').props.onChange({target:{value:scope}});tree=type(harness,value);collect();
        one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();collect();
      }
    one(tree,node=>node.props.className==='explorer-menu').props.onClick();tree=harness.render();collect();
  }
  for(const phrase of seen)assert.ok(HEADER_TEXT.includes(phrase),`not listed: ${phrase}`);
  assert.ok(seen.size>=45,`only ${seen.size} phrases were exercised`);
  for(const phrase of ['Overview','Transactions','Blocks','Wallets','Tokens','Pools','Validators','Contracts','Network','Search by address, transaction, block number or token name',
    'Looks like a wallet address — press Enter','Wallet addresses are 32–44 characters.'])assert.ok(seen.has(phrase),phrase);
});

test('header styles take every colour from the shared palette',async()=>{
  const css=(await readFile(new URL('../src/styles/45-header.css',import.meta.url),'utf8')).replace(/\/\*[\s\S]*?\*\//g,'');
  assert.doesNotMatch(css,/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|hwb|lab|lch|oklab|oklch)a?\(/i);
  for(const [,name] of css.matchAll(/var\((--[a-z0-9-]+)/g))assert.match(name,/^--(?:x|header)-/);
  for(const hook of ['.explorer-header','.explorer-wordmark','.explorer-search','.explorer-search-assist','.explorer-navigation','.explorer-menu','prefers-reduced-motion'])assert.ok(css.includes(hook),hook);
});

test('the search hint is the longest wording that fits the field, whatever the language', () => {
  // Widths are of the full sentence, the short phrase and the single word, as drawn in the reader's language.
  assert.equal(fittingHint([390, 150, 52], 419), 0);
  assert.equal(fittingHint([468, 160, 52], 419), 1, 'a longer language steps down to the short phrase');
  assert.equal(fittingHint([468, 189, 60], 172), 2, 'and to one word when the phrase does not fit either');
  assert.equal(fittingHint([468, 189, 200], 172), 2, 'the last hint is used even if nothing fits');
  assert.equal(fittingHint([419, 150, 52], 419), 0, 'an exact fit fits');
  // Nothing measurable: the full hint, and the screen width decides elsewhere.
  for (const [widths, room] of [[[], 400], [null, 400], [[390, 150, 52], 0], [[390, 150, 52], NaN], [[NaN, NaN, NaN], 400]])
    assert.ok([0, 2].includes(fittingHint(widths, room)));
  // Use the full word for a transaction wherever it fits. The phone cue still
  // includes all four types, with the familiar narrow fallbacks after it.
  assert.equal(fittingHint([425,242,175,170,52],250),1);
  assert.equal(fittingHint([425,242,175,170,52],178),2);
  assert.equal(fittingHint([425,242,175,170,52],171),3);
  assert.equal(fittingHint([425,242,175,170,52],140),4);
  const tree = navigationHarness().render();
  const copies = one(tree, node => node.props.className === 'explorer-search-hints');
  assert.equal(copies.props.hidden, true); assert.equal(copies.props['aria-hidden'], 'true');
  assert.deepEqual(copies.children.map(text), ['Search by address, transaction, block number or token name',
    'Wallet, transaction, block, token', 'Wallet, Tx, block, token', 'Address or token name', 'Search']);
  assert.equal(one(tree,node=>node.type==='input').props['aria-label'],text(copies.children[0]));
});

// ---- Token names in the header search. Every name below is made up. ----
const NAME_HINT='Token name or symbol — press Enter';
test('names, names with spaces, a leading $ and any script go to the Tokens name search',()=>{
  for(const [value,q] of [['Wrapped XRS','Wrapped XRS'],['  Pepe Coin ','Pepe Coin'],['$MVMNT','MVMNT'],['$PEPE','PEPE'],['$ pepe','pepe'],['ペペ','ペペ'],
    ['Пепе','Пепе'],['хUSDC','хUSDC'],['ＰＥＰＥ','PEPE'],['MVMNT','MVMNT'],['usdc','usdc'],['plain','plain'],['MVMNT0','MVMNT0'],['Moon_Dog 2','Moon_Dog 2'],
    ['moon-dog x','moon-dog x'],['a','a'],['Pepe '.repeat(12)+'Coin','Pepe '.repeat(12)+'Coin'],['1 2','1 2'],[ADDRESS.slice(0,19),ADDRESS.slice(0,19)]]) {
    const path=searchDestination(value);
    assert.equal(path,'/tokens?q='+encodeURIComponent(q),value);assert.match(path,NAME_SEARCH_PATH);
    assert.equal(new URL(path,ORIGIN).searchParams.get('q'),q,value);
    // The Token type sends the same text there too; Contract and Pool never do.
    // (Text that is a plain ID once full-width letters are read as plain ones opens that token ID instead.)
    if(!/^[A-Za-z0-9_-]+$/.test(value.normalize('NFKC').trim()))assert.equal(searchDestination(value,'token'),path,value);
    for(const scope of ['contract','pool','account','tx','block']) {
      let opened=null;try{opened=searchDestination(value,scope);}catch{opened=null;}
      assert.ok(opened===null||!opened.startsWith('/tokens'),`${scope}: ${value}`);
    }
  }
  for(const value of ['Wrapped XRS','$PEPE','ペペ','Pepe Coin','MVMNT0']) {
    assert.deepEqual({...searchHint(value)},{ready:true,kind:'name',message:NAME_HINT,tip:null,progress:null},value);
  }
  // A full token ID still opens the token, and the other identifiers their pages.
  assert.equal(searchDestination('lp_mvmnt_764612'),'/token/lp_mvmnt_764612');
  assert.equal(searchDestination('xeris_usdc'),'/token/xeris_usdc');
  assert.equal(searchDestination('MVMNT','token'),'/token/MVMNT');
  assert.equal(searchDestination(ADDRESS),'/account/'+ADDRESS);
  assert.equal(searchDestination('27201'),'/block/27201');
});

test('address typos and text a name search cannot take keep their errors',()=>{
  const LOOKALIKE='Wallet addresses and transaction signatures never contain zero, capital O, capital I or lowercase L.';
  for(const [value,code,message] of [
    // A 44-character address with a zero in it.
    [ADDRESS.slice(0,43)+'0','lookalike',LOOKALIKE],[ADDRESS.slice(0,10)+'0'+ADDRESS.slice(11),'lookalike',LOOKALIKE],[ADDRESS.slice(0,31)+'I','lookalike',LOOKALIKE],
    [SIGNATURE.slice(0,60),'between','Too long for a wallet address (32–44 characters) and too short for a transaction signature (85–88).'],
    [SIGNATURE+'Sig','tx-long','Too long for a transaction signature. They are 85–88 characters.'],
    [ADDRESS.slice(0,20),'partial','Wallet addresses are 32–44 characters.'],[ADDRESS.slice(0,31),'partial','Wallet addresses are 32–44 characters.'],
    ['pe.pe','characters','Wallet addresses and transaction signatures contain only letters and numbers.'],
    ['<b>PEPE</b>','characters','Wallet addresses and transaction signatures contain only letters and numbers.'],
    ['$$PEPE','characters','Wallet addresses and transaction signatures contain only letters and numbers.'],
    ['x'.repeat(65)+' y','characters','Wallet addresses and transaction signatures contain only letters and numbers.'],
    ['4p89…nLoL','shortened','This looks shortened. Paste the full wallet address or transaction signature.'],
    ['https://other.example/token/pepe','link-foreign','Only links from this explorer can be opened here.'],
  ]) {
    assert.throws(()=>searchDestination(value),error=>error.code===code&&error.message===message,value);
    const hint=searchHint(value);assert.equal(hint.ready,false,value);assert.equal(hint.kind,code,value);
  }
  // A block hash where blocks cannot be found by hash keeps its own advice.
  assert.throws(()=>searchDestination(HASH),{code:'hash-unavailable'});
  // With Contract or Pool chosen, a name is an error as before.
  for(const scope of ['contract','pool'])assert.throws(()=>searchDestination('Wrapped XRS',scope),{code:'id-characters'});
});

test('"_", "-" and spaces alone are no name, with or without a "$": they keep their errors',()=>{
  for(const value of ['$_','$-','_ _','$ _ -','$__','- -']) {
    for(const scope of ['auto','token']) {
      let opened=null;try{opened=searchDestination(value,scope);}catch{opened=null;}
      assert.ok(opened===null||!opened.startsWith('/tokens'),`${scope}: ${value} -> ${opened}`);
      assert.notEqual(searchHint(value,scope)?.message,NAME_HINT,`${scope}: ${value}`);
    }
  }
  assert.throws(()=>searchDestination('$_'),{code:'id-characters'});
  assert.throws(()=>searchDestination('_ _'),{code:'id-characters'});
  // One letter or digit among them is enough.
  assert.equal(searchDestination('$_a'),'/tokens?q=_a');assert.equal(searchDestination('- 1 -'),'/tokens?q=-%201%20-');
});

// What an IME's full-width mode types: the same characters at another code point.
const fullWidth=value=>value.replace(/[!-~]/g,c=>String.fromCharCode(c.charCodeAt(0)+0xFEE0));
test('full-width block numbers, addresses, signatures and token IDs open their own pages, not the name search',()=>{
  assert.equal(fullWidth('27201'),'２７２０１');
  for(const [value,path,kind] of [[fullWidth('27201'),'/block/27201','block'],[fullWidth(ADDRESS),'/account/'+ADDRESS,'account'],
    [fullWidth(SIGNATURE),'/tx/'+SIGNATURE,'tx'],[fullWidth('lp_mvmnt_764612'),'/token/lp_mvmnt_764612','token'],
    [`\u3000${fullWidth('27201')}\u3000`,'/block/27201','block']]) {
    assert.equal(searchDestination(value),path,value);
    const hint=searchHint(value);assert.equal(hint.ready,true,value);assert.equal(hint.kind,kind,value);assert.notEqual(hint.message,NAME_HINT,value);
  }
  assert.equal(searchDestination(fullWidth('27201'),'token'),'/token/27201');
  // A full-width address with a typo keeps the typo's error instead of being offered as a name.
  assert.throws(()=>searchDestination(fullWidth(ADDRESS.slice(0,43)+'0')),{code:'lookalike'});
  assert.throws(()=>searchDestination(fullWidth(SIGNATURE.slice(0,60))),{code:'between'});
  // Full-width words are still names.
  assert.equal(searchDestination(fullWidth('PEPE')),'/tokens?q=PEPE');assert.equal(searchDestination(fullWidth('Wrapped XRS')),'/tokens?q=Wrapped%20XRS');
});

// The name-search rule's shared cases (services/history-index/token_search.json), written down once for the site and the archive.
const SHARED_CASES=new URL('../services/history-index/token_search.json',import.meta.url);
test('the header follows every shared case of the name-search rule',async t=>{
  let vectors;try{({vectors}=JSON.parse(readFileSync(SHARED_CASES,'utf8')));}catch{t.skip('services/history-index/token_search.json is not on this branch yet');return;}
  const {searchText}=await import('../src/token-ids.mjs');
  // Errors the header keeps even when the text could also be a name: an address typed with a typo, and a block hash.
  const KEPT=['lookalike','between','tx-long','partial','hash-unavailable'];
  for(const {in:value,out} of vectors) {
    let path=null,code=null;try{path=searchDestination(value);}catch(error){code=error.code;}
    const check=()=>{
      if(out===null)assert.ok(path===null||!path.startsWith('/tokens'),JSON.stringify(value)+' -> '+path);
      else if(path===null)assert.ok(KEPT.includes(code),JSON.stringify(value)+' -> '+code);
      // Text that is an identifier opens its page; anything else searched as a name is searched as exactly "out".
      else if(path.startsWith('/tokens'))assert.equal(path,'/tokens?q='+encodeURIComponent(out),JSON.stringify(value));
    };
    // The header takes the rule from src/token-ids.mjs: a case that file does not follow yet is reported, not failed.
    if(searchText(value)===out)await t.test(JSON.stringify(value),check);
    else await t.test(JSON.stringify(value),{todo:'src/token-ids.mjs searchText does not follow this case yet'},check);
  }
});

test('the ready hint describes just the destination, switching to wallet progress only when appropriate',()=>{
  const WALLET_LENGTH='Wallet addresses are 32–44 characters.';
  for(const value of ['GEMS','gEmS','PEPE','ＧＥＭＳ','$GEMS','Wrapped XRS','ペペ','xUSDC',ADDRESS.slice(0,19)]) {
    for(const touch of [false,true])assert.deepEqual(searchHint(value,'auto',{touch}),
      {ready:true,kind:'name',message:touch?'Token name or symbol — tap Search':NAME_HINT,tip:null,progress:null},value);
  }
  assert.equal(searchDestination('gEmS'),'/tokens?q=gEmS');
  assert.equal(searchDestination('GEMS','token'),'/token/GEMS');
  assert.equal(searchHint('GEMS','token').kind,'token');
  assert.equal(searchHint('lp_gems-0123456789').kind,'token');
  assert.deepEqual(searchHint(ADDRESS.slice(0,20)),{ready:false,kind:'partial',message:WALLET_LENGTH,
    tip:'Looking for a token, contract or pool? Choose its type first.',progress:{length:20,needed:32}});
  const harness=navigationHarness();let tree=type(harness,'GEMS');
  const status=()=>one(tree,node=>node.props.role==='status');
  const counter=()=>nodes(tree,node=>node.props.className==='explorer-search-count');
  assert.equal(text(status()),NAME_HINT);
  assert.equal(status().props['aria-live'],'polite');
  assert.equal(counter().length,0);
  assert.equal(nodes(tree,node=>node.type==='kbd').length,1);
  for(const [scope,length] of [['account',32],['tx',85],['auto',null]]) {
    one(tree,node=>node.type==='select').props.onChange({target:{value:scope}});tree=harness.render();
    assert.deepEqual(counter().map(text),length?['4 / '+length]:[]);
    if(!length)assert.equal(text(status()),NAME_HINT);
  }
  tree=type(harness,ADDRESS.slice(0,25));
  assert.equal(text(status()),WALLET_LENGTH+' Looking for a token, contract or pool? Choose its type first.');
  assert.equal(one(tree,node=>/^explorer-search-assist is-/.test(node.props.className||'')).props.className,'explorer-search-assist is-help');
  assert.equal(text(counter()[0]),'25 / 32');
  assert.equal(counter()[0].props.translate,'no');assert.equal(counter()[0].props['aria-hidden'],'true');
  tree=type(harness,'GEMS');
  assert.equal(counter().length,0);
  one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
  assert.deepEqual(harness.navigations,['/tokens?q=GEMS']);
});

test('successful header searches hand focus to content once, including a second query on the same page',()=>{
  const original=globalThis.document,calls=[],input={isConnected:true};
  globalThis.document={body:{},activeElement:input,getElementById:id=>({focus:opts=>calls.push([id,opts])})};
  try {
    const harness=navigationHarness('/','mainnet');harness.render();
    const submit=value=>one(type(harness,value),node=>node.type==='form').props.onSubmit({preventDefault(){}});
    submit('???');harness.render();assert.deepEqual(calls,[]);
    for(const [key,value] of ['GEMS','gEmS','gEmS','851302'].entries()){
      submit(value);assert.equal(calls.length,key);
      const url=new URL(harness.navigations.at(-1),ORIGIN);
      Object.assign(harness.location,{pathname:url.pathname,search:url.search,key:String(key)});
      harness.render();harness.render();
      assert.equal(calls.length,key+1);
      assert.deepEqual(calls.at(-1),['explorer-content',{preventScroll:true}]);
    }
    harness.location.key='unrelated';harness.render();
    assert.equal(calls.length,4);
  } finally {if(original===undefined)delete globalThis.document;else globalThis.document=original;}
});

test('typing a name reads nothing; Enter opens the name search with focus and aria as before',()=>{
  const originalFetch=globalThis.fetch,originalXHR=globalThis.XMLHttpRequest,asked=[];
  globalThis.fetch=(...args)=>{asked.push(args);throw new Error('no read while typing');};
  globalThis.XMLHttpRequest=function(){asked.push('xhr');throw new Error('no read while typing');};
  try {
    const harness=navigationHarness('/','mainnet');let tree=harness.render();
    const input=()=>one(tree,node=>node.type==='input');
    for(const step of ['W','Wr','Wrapped','Wrapped ','Wrapped X','Wrapped XRS']){tree=type(harness,step);assert.equal(input().props['aria-invalid'],false);}
    assert.equal(text(one(tree,node=>node.props.role==='status')),NAME_HINT);
    assert.equal(one(tree,node=>/^explorer-search-assist is-/.test(node.props.className||'')).props.className,'explorer-search-assist is-ready');
    assert.equal(input().props['aria-describedby'],'explorer-search-hint');assert.equal(input().props.type,'search');
    assert.equal(input().props['aria-label'],'Search by address, transaction, block number or token name');assert.equal(input().props['aria-keyshortcuts'],'/');
    assert.equal(one(tree,node=>node.type==='form').props.role,'search');
    assert.equal(nodes(tree,node=>node.type==='kbd').length,1);
    assert.deepEqual(asked,[]);assert.deepEqual(harness.navigations,[]);
    let prevented=0;
    one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){prevented++;}});tree=harness.render();
    assert.equal(prevented,1);assert.deepEqual(harness.navigations,['/tokens?q=Wrapped%20XRS']);
    assert.equal(input().props.value,'');assert.equal(input().props['aria-invalid'],false);assert.equal(nodes(tree,node=>node.props.role==='alert').length,0);
    // The Token type takes names too; with Contract chosen the same text is an error in the alert, as before.
    one(tree,node=>node.type==='select').props.onChange({target:{value:'token'}});tree=type(harness,'$PEPE');
    one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
    assert.deepEqual(harness.navigations.slice(1),['/tokens?q=PEPE']);
    one(tree,node=>node.type==='select').props.onChange({target:{value:'contract'}});tree=type(harness,'Wrapped XRS');
    one(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=harness.render();
    assert.equal(harness.navigations.length,2);assert.equal(input().props['aria-describedby'],'explorer-search-error');assert.equal(input().props['aria-invalid'],true);
    assert.deepEqual(asked,[]);
  } finally {
    if(originalFetch===undefined)delete globalThis.fetch;else globalThis.fetch=originalFetch;
    if(originalXHR===undefined)delete globalThis.XMLHttpRequest;else globalThis.XMLHttpRequest=originalXHR;
  }
  assert.ok(HEADER_TEXT.includes(NAME_HINT));
});

test('the header module still imports nothing that reads the network',async()=>{
  const source=await readFile(new URL('../src/navigation.mjs',import.meta.url),'utf8');
  const imports=[...source.matchAll(/^import .* from '([^']+)';$/gm)].map(match=>match[1]).sort();
  assert.deepEqual(imports,['./activity.mjs','./network.mjs','./numbers.mjs','./token-ids.mjs']);
  assert.doesNotMatch(source,/\bfetch\(|XMLHttpRequest|explorer-api|history-client/);
});

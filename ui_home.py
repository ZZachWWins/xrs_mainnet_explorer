"""Asserted rework of the recovered compiled dashboard (the "/" view, function tv).

build.py calls apply(code) as one of its last steps, with the fully patched
bundle. No original source is claimed: the view keeps its hooks, its loader and
every honest state it already had (loading, updating, unavailable never shown
as zero). The transforms below only change what a visitor reads:

  Network figures and Mainnet volume share a row. Below them, blocks and
  transactions are both visible on wide screens. The phone picker changes
  what is visible without remounting a read or resetting a chart.

The page shows what is on the chain and says each thing once: a value in money is
a plain figure, and where its price comes from stays in its hover title.

Discipline is the same as ui_reliability.py: every replacement is scoped to the
text between "function tv(" and "function nv(" and asserts that its anchor
occurs exactly once, raising RuntimeError with a clear label otherwise.
The shared figures and the dashboard layout live in src/styles/70-home.css.
"""

import re
from pathlib import Path

# The only sites the home page links out to, read from src/site-links.mjs: the one place they live, so
# the "New to Xeris?" boxes and the footer describe each site in the same words. Each entry is read as a
# set of quoted fields, in any order and with either quote, so a change of wording or layout there keeps
# building; only an entry without its label, description or https address stops the build.
SITE_LINKS = Path(__file__).resolve().parent / 'src' / 'site-links.mjs'
_SITE_LIST = re.compile(r"SITE_LINKS\s*=\s*Object\.freeze\(\[(.*?)\]\)\s*;", re.S)
_SITE_ENTRY = re.compile(r"\{([^{}]*)\}")
_SITE_FIELD = re.compile(r"""(\w+)\s*:\s*(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)")""")


def _unquote(value):
    return re.sub(r"\\(.)", r"\1", value)


def _site_links(source=None):
    source = SITE_LINKS.read_text(encoding='utf-8') if source is None else source
    found = _SITE_LIST.search(source)
    if not found:
        raise RuntimeError(f'home links: no SITE_LINKS list in {SITE_LINKS.name}')
    links = []
    for entry in _SITE_ENTRY.findall(found.group(1)):
        fields = {m.group(1): _unquote(m.group(2) if m.group(2) is not None else m.group(3))
                  for m in _SITE_FIELD.finditer(entry)}
        label, description, href = fields.get('label'), fields.get('description'), fields.get('href')
        if not label or not description or not href or not href.startswith('https://'):
            raise RuntimeError(f'home links: each site in {SITE_LINKS.name} needs a label, a description and an https address')
        links.append((label, description, href))
    if not links:
        raise RuntimeError(f'home links: no Xeris sites in {SITE_LINKS.name}')
    return tuple(links)


EXTERNAL_LINKS = _site_links()

# Rows of the latest-blocks table; the list beside it shows a similar height.
BLOCK_ROWS = 6

# Components the view uses. They sit directly after tv, so they stay inside the
# view's own span of the bundle. In the bundle React is "v", Link is "A" and the
# experience kit is XerisKit; every piece of the kit renders nothing when its
# feature is unavailable. Text only: nothing here builds markup from data.
HELPERS = r'''
function XerisHomeArrow({external}){
  return v.createElement("svg",{className:"home-arrow",viewBox:"0 0 16 16",width:16,height:16,"aria-hidden":"true",focusable:"false"},
    v.createElement("path",{d:external?"M5.5 10.5l5-5M6 5.5h4.5V10":"M3 8h10M9 4l4 4-4 4"}));
}
// A value from the money store, shown as a plain figure. Where its price comes from is the store's own
// account, kept in the title; late means the figure behind it is a delayed one, and the title says that instead.
function XerisHomeMoney(value,late){
  if(!value||typeof value.text!=="string"||!value.text)return null;
  return v.createElement("span",{className:"fiat",translate:"no",title:late?"Delayed: the last verified figure is shown.":typeof value.title==="string"&&value.title?value.title:void 0,
    "data-currency":value.code,...(value.stale||late?{"data-stale":"true"}:{})},value.text);
}
function XerisHomeCompactXrs(raw){
  const whole=window.XerisExplorerFormat(raw,9,0);
  if(whole==="—")return null;
  const units=BigInt(whole.replace(/,/g,""));
  for(const[suffix,size]of[["T",1000000000000n],["B",1000000000n],["M",1000000n]]){
    if(units<size)continue;
    const cut=units*100n/size;
    return (cut/100n).toString()+"."+(cut%100n).toString().padStart(2,"0")+suffix;
  }
  return whole;
}
function XerisHomeCount(count){
  return Number.isSafeInteger(count)&&count>0?count:0;
}
// One figure. value null: unavailable, shown as a dash and never as zero. sub null: the second line is
// kept empty so the cell does not grow when its text arrives; sub undefined: the figure has no second line.
// A cell never changes height with its state, so nothing below it moves. text is what the figure reads as:
// its width lets the stylesheet fit a long figure to its cell, so no digit is ever cut off.
// How wide a figure is drawn, in digits: a comma, a point or a space is about half as wide as a digit.
function XerisHomeWidth(text){
  let width=0;
  for(const mark of String(text))width+=/[\s.,'’·:]/.test(mark)?.5:1;
  return Math.max(1,width);
}
// The number keeps its full size. Where the number and its unit do not fit on one line together, the unit
// moves to the line under the number instead of the number shrinking; only a number too long for the
// cell on its own is set smaller.
function XerisHomeStat({label,hint,value,text,unit,sub,title,loading,to}){
  const h=v.createElement;
  return h("div",{className:"home-stat"},
    h("dt",{className:"home-stat-label"+(hint?" has-hint":"")},label,hint?h(XerisKit.Hint,{id:hint}):null),
    h("dd",{className:"home-stat-value"+(unit?" has-unit":""),title:title||(!loading&&value==null?"Not available right now":void 0)},
      loading?h("span",{className:"home-skeleton"},h("span",{className:"home-sr"},"Loading…")):
      value==null?[h("span",{key:"mark",className:"home-missing","aria-hidden":"true"},"—"),h("span",{key:"text",className:"home-sr"},"Not available right now")]:
      h("span",{className:"home-figure"+(unit?" has-unit":""),style:{"--home-chars":XerisHomeWidth(text==null?value:text)}},
        h("span",{className:"home-figure-number"},to?h(A,{to,className:"home-stat-link",translate:"no"},value):value),unit?h("span",{className:"home-unit",translate:"no"},unit):null)),
    sub===void 0?null:h("dd",{className:"home-stat-sub"},loading?null:sub));
}
// A block's date and its time as two pieces that each stay whole, so a line can break only between them:
// never inside the date ("30 / 日") or the time. The pieces come from the reader's own date format.
function XerisHomeWhen(value){
  const views=window.XerisExplorerViews,written=views.formatDateTime(value);
  const clock=/\d{1,2}[:.]\d{2}[:.]\d{2}/.exec(written);
  if(!clock)return written;
  const words=written.slice(0,clock.index).split(/\s+/).filter(Boolean),lead=[];
  // A word with no digit just before the clock ("PM" in Korean, "下午" in Chinese) belongs to the time.
  while(words.length&&!/\d/.test(words[words.length-1]))lead.unshift(words.pop());
  const date=words.join(" ").replace(/[\s,]+$/,""),time=[...lead,written.slice(clock.index)].join(" ");
  if(!date)return written;
  return[v.createElement("span",{key:"date",className:"home-when",translate:"no"},date)," ",v.createElement("span",{key:"time",className:"home-when",translate:"no"},time)];
}
function XerisHomeWelcome(){
  const h=v.createElement,[expanded,setExpanded]=XerisHistoryRoute.useEntryState?.("figures",false)??v.useState(false);
  return h("header",{className:"home-welcome","data-expanded":expanded},
    h("div",{className:"home-title"},
      h("h1",{id:"home-overview-title"},"Network figures"),
      window.XerisExplorerAPI.network==="mainnet"&&h("button",{type:"button",className:"home-expand",
        "aria-expanded":expanded,"aria-controls":"home-stats","aria-labelledby":"home-overview-title",
        onClick:()=>setExpanded(before=>!before)},
        h("svg",{viewBox:"0 0 20 20",width:20,height:20,"aria-hidden":"true",focusable:"false"},
          h("path",{d:"M5 8l5 5 5-5"})))),
    h(A,{to:"/watchlist",className:"home-watchlist"},
      h("svg",{viewBox:"0 0 20 20",width:17,height:17,"aria-hidden":"true",focusable:"false"},
        h("path",{d:"M5 3.25h10v13.5L10 13l-5 3.75Z"})),
      h("span",null,"Watchlist")));
}
function XerisHomePicker({chart,selected,choose}){
  const h=v.createElement,[shortcut,showShortcut]=v.useState(false);
  const field=()=>document.querySelector?.(".explorer-search input");
  v.useEffect(()=>{
    const input=field();
    if(!input)return;
    if(!window.IntersectionObserver){showShortcut(true);return}
    const header=document.querySelector(".network-bar");
    const observer=new window.IntersectionObserver(([entry])=>showShortcut(!entry.isIntersecting),
      {rootMargin:"-"+(header?.offsetHeight||0)+"px 0px 0px"});
    observer.observe(input);
    return()=>observer.disconnect();
  },[]);
  // Only an explicit choice brings the feed into view. Restoring a history
  // entry or receiving new data must leave the reader's position alone.
  function select(event,id){
    choose(id);
    const controls=event?.currentTarget?.closest?.(".home-feed-tools");
    if(!controls||!controls.offsetHeight)return;
    const status=document.querySelector?.(".network-bar");
    const top=controls.getBoundingClientRect().top-(status?.offsetHeight||0);
    if(Math.abs(top)>1)window.scrollBy?.({top,behavior:window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches?"auto":"smooth"});
  }
  function search(){
    window.scrollTo?.(0,0);
    field()?.focus({preventScroll:true});
  }
  const choices=[["activity","Transactions"],["blocks","Blocks"]];
  if(chart)choices.push(["volume","Charts"]);
  return h("div",{className:"home-feed-tools"},
    h("div",{className:"home-feed-picker",role:"group","aria-label":"Activity"},
      choices.map(([id,label])=>h("button",{key:id,type:"button","aria-pressed":selected===id,
        "aria-controls":"home-"+id,onClick:event=>select(event,id)},label))),
    h("button",{className:"home-feed-search",type:"button","aria-label":"Search",hidden:!shortcut,onClick:search},
      h("svg",{viewBox:"0 0 20 20",width:20,height:20,"aria-hidden":"true",focusable:"false"},
        h("path",{d:"M14 8.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 1 1 11 0Zm-1.5 4 5 5"}))));
}
// Price, market cap and supply: Mainnet only, so Testnet never asks the money store for anything.
function XerisHomeMarket({stats,status}){
  const h=v.createElement,money=XerisKit.useMoney(),loading=status==="loading"&&!stats;
  let priceValue=null,capValue=null,capText="";
  try{priceValue=money?money.unitPrice():null}catch{priceValue=null}
  // A supply feed held past its expiry keeps showing; the two figures it feeds say so in their titles.
  const late=stats!=null&&stats.supply_stale===true;
  const price=XerisHomeMoney(priceValue,false),priceText=price?priceValue.text:"";
  let cap=null;
  if(stats!=null&&stats.market_cap_quote_raw){
    try{capValue=money&&stats.market_cap_quote_decimals===6?money.fromUsdMicros(String(stats.market_cap_quote_raw),{compact:true}):null}catch{capValue=null}
    cap=XerisHomeMoney(capValue,late);
    if(cap)capText=capValue.text;
    else{
      const dollars=window.XerisExplorerUSD(stats.market_cap_quote_raw,stats.market_cap_quote_decimals);
      if(typeof dollars==="string"&&dollars!=="—"){capText=dollars;cap=h("span",{className:"fiat",translate:"no","data-currency":"USD",...(late?{"data-stale":"true",title:"Delayed: the last verified figure is shown."}:{})},dollars)}
    }
  }
  const supply=stats!=null&&stats.circulating_supply?XerisHomeCompactXrs(stats.circulating_supply):null;
  return[
    h(XerisHomeStat,{key:"price",label:"XRS price",hint:"xrs-price",value:price?h(A,{to:"/contract/xrs-xusdc-mainnet-v1",title:"Volume and fees"},price):null,text:priceText,loading:loading&&!price}),
    h(XerisHomeStat,{key:"cap",label:"Market cap",hint:"market-cap",value:cap,text:capText,loading}),
    h(XerisHomeStat,{key:"supply",label:"Circulating supply",hint:"circulating-supply",value:supply,unit:"XRS",
      title:!supply?void 0:late?"Delayed: the last verified figure is shown.":window.XerisExplorerFormat(stats.circulating_supply,9,9)+" XRS",loading})];
}
// Every figure in one panel. Mainnet: four over four, the coin first and then the chain. Testnet: the chain alone.
function XerisHomeFigures({stats,status,blocks,blocksStatus,mainnet}){
  const h=v.createElement,format=window.XerisExplorerFormat,views=window.XerisExplorerViews;
  const count=value=>{const text=value==null?"—":format(value,0,0);return text==="—"?null:text};
  const loading=status==="loading"&&!stats;
  const top=Array.isArray(blocks)&&blocks[0]&&Number.isSafeInteger(blocks[0].slot)?blocks[0]:null;
  const reported=stats&&Number.isSafeInteger(stats.current_slot)?stats.current_slot:null;
  // The newest block is the one the list below starts with, unless the list is behind the network's own report.
  const listed=top!==null&&(reported===null||blocksStatus==="ready"||top.slot>=reported);
  const slot=count(listed?top.slot:reported),age=listed?views.relativeAge(top.poh_timestamp):"—";
  // Only a reported number is a link. Use the raw slot in the URL, never the
  // locale-specific grouping characters in the reader's copy of the number.
  const transactions=count(stats&&stats.total_transactions),wallets=count(stats&&stats.total_accounts),validators=count(stats&&stats.num_validators);
  const exact=stats&&stats.total_staked!=null?format(stats.total_staked,9,0):"—";
  // Whole XRS in full; only a figure too long for its cell is shortened, with the exact amount kept in the title.
  const staked=exact==="—"?null:exact.length>11?XerisHomeCompactXrs(stats.total_staked):exact;
  const stake=h(XerisHomeStat,{key:"staked",label:"Total staked",hint:"total-staked",value:staked,unit:"XRS",
    title:staked&&staked!==exact?exact+" XRS":void 0,
    sub:!mainnet?void 0:staked?h(XerisKit.Fiat,{raw:String(stats.total_staked),compact:true}):null,loading});
  return h("section",{className:"home-panel home-figures","aria-label":"Network figures"},
    h("dl",{className:"home-stats"+(mainnet?" is-mainnet":""),id:"home-stats"},
      mainnet?h(XerisHomeMarket,{key:"market",stats,status}):null,
      mainnet?stake:null,
      h(XerisHomeStat,{key:"block",label:"Latest block",value:slot,to:"/block/"+(listed?top.slot:reported),
        sub:age==="—"?null:h("span",{title:views.formatUTC(top.poh_timestamp)},age),loading:slot===null&&(loading||blocksStatus==="loading")}),
      // A count since the first block says so, and names the network it is counted on.
      h(XerisHomeStat,{key:"transactions",label:"Lifetime transactions",hint:"lifetime-transactions",value:transactions,to:"/transactions",
        sub:h("span",{className:"home-sr"},mainnet?"On Xeris Mainnet Beta":"On Xeris Testnet"),loading}),
      h(XerisHomeStat,{key:"wallets",label:"Wallets",value:wallets,to:"/balances",loading}),
      h(XerisHomeStat,{key:"validators",label:"Validators",value:validators,to:"/validators",loading}),
      mainnet?null:stake));
}
function XerisHomeProducer({address}){
  const h=v.createElement;
  if(!XerisOwnerAddress(address))return h("span",{className:"home-missing"},"—");
  return h(A,{to:"/account/"+address,className:"home-producer font-mono",translate:"no",title:address},XerisKit.shortAddress(address));
}
function XerisHomeNext(){
  const h=v.createElement,links=@LINKS@;
  return h("section",{className:"home-next","aria-labelledby":"home-next-title"},
    h("h2",{id:"home-next-title"},"New to Xeris?"),
    h("ul",{className:"home-next-links"},links.map(link=>h("li",{key:link.href},
      h("a",{href:link.href,target:"_blank",rel:"noopener noreferrer"},
        h("span",{className:"home-next-name",translate:"no"},link.name),
        h("span",{className:"home-next-text"},link.text),
        h(XerisHomeArrow,{external:true}),
        h("span",{className:"home-sr"},"Opens in a new tab"))))));
}
'''


def _links_literal():
    def text(value):
        if '"' in value or '\\' in value or '\n' in value:
            raise RuntimeError('home links: unexpected character in link text')
        return '"' + value + '"'
    return '[' + ','.join('{name:%s,text:%s,href:%s}' % (text(name), text(description), text(href))
                          for name, description, href in EXTERNAL_LINKS) + ']'


def apply(code):
    """Returns (code, number_of_asserted_patches). Raises RuntimeError if the view changed."""
    asserted = 0

    def one(text, before, after, label):
        nonlocal asserted
        count = text.count(before)
        if count != 1:
            raise RuntimeError(f'home {label}: expected one match, found {count}')
        asserted += 1
        return text.replace(before, after, 1)

    def span(text, start, end, after, label):
        if text.count(start) != 1 or text.count(end) != 1:
            raise RuntimeError(f'home {label}: scoped span is no longer unique')
        left = text.index(start)
        if text.find(end, left) < 0:
            raise RuntimeError(f'home {label}: scoped span is out of order')
        right = text.index(end, left) + len(end)
        return one(text, text[left:right], after, label)

    def home(text):
        if 'XerisHome' in text:
            raise RuntimeError('home: the view was already reworked')
        # Values the layout needs. The ten-block transaction sum is gone with its card.
        text = one(text, 'const S=Array.isArray(e)?e.reduce((b,C)=>b+(C.tx_count||0),0):0;',
            'const homeMainnet=window.XerisExplorerAPI.network==="mainnet",homeBlocks=Array.isArray(e)?e.slice(0,%d):[],'
            'homeProducers=homeBlocks.length===0||homeBlocks.some(b=>b&&XerisOwnerAddress(b.proposer)),'
            'homeChart=!!(homeMainnet&&XerisHistoryRoute.EcosystemVolume);'
            'const [homeFeed,setHomeFeed]=XerisHistoryRoute.useEntryState?.("feed","activity")??v.useState("activity");' % BLOCK_ROWS, 'derived values')
        text = one(text, 'a.jsxs("main",{className:"max-w-7xl mx-auto px-10 pt-16 animate-in fade-in duration-700",children:[',
            'a.jsxs("main",{className:"home max-w-7xl mx-auto px-10 pt-16","data-feed":homeFeed,children:[', 'page container')
        # Six separate stat cards (one orphaned on its own row) become a welcome and one panel of figures.
        text = span(text, 'a.jsxs("div",{className:"grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4 mb-12",children:[',
            'color:"text-brand-vibrant",color:"text-text-dim"})]}),',
            'a.jsxs("div",{className:"home-panel home-overview",children:['
            'a.jsx(XerisHomeWelcome,{}),a.jsx(XerisHomeFigures,{stats:l,status:statsStatus,blocks:e,blocksStatus:blocksStatus,mainnet:homeMainnet})]}),'
            'a.jsx(XerisHomePicker,{chart:homeChart,selected:homeFeed,choose:setHomeFeed}),'
            'homeChart&&a.jsx("div",{id:"home-volume",className:"home-volume",children:a.jsx(XerisHistoryRoute.EcosystemVolume,{})}),',
            'welcome and figures')
        text = one(text, 'a.jsxs("div",{className:"grid grid-cols-1 lg:grid-cols-3 gap-8",children:[a.jsxs("section",{className:"glass-card lg:col-span-2",children:[',
            'a.jsxs("div",{className:"home-lists",children:[a.jsxs("section",{className:"home-panel home-list home-blocks",id:"home-blocks","aria-labelledby":"home-blocks-title",children:[',
            'two-column lists')
        text = one(text, 'a.jsxs("div",{className:"flex justify-between items-center mb-8",children:[a.jsx("h2",{className:"text-xl",children:"Latest Blocks"}),'
            'x&&a.jsxs("span",{className:"text-[10px] text-text-dim",children:["Updated ",g<5?"just now":`${g}s ago`]})]})',
            'a.jsxs("div",{className:"home-list-head",children:[a.jsx("h2",{id:"home-blocks-title",children:"Latest blocks"}),'
            'homeMainnet&&a.jsxs(A,{to:"/history/blocks",className:"home-more","aria-label":"View all blocks",children:["View all",a.jsx(XerisHomeArrow,{})]})]})',
            'blocks heading and archive link')
        # The table fits every supported width (counts tuck under the block on phones), so it is not a scroll region
        # and the keyboard does not stop on an empty scroller.
        text = one(text, 'a.jsx("div",{className:"w-full overflow-x-auto",children:a.jsxs("table",{className:"w-full text-left border-collapse",children:[',
            'a.jsx("div",{className:"home-table-wrap",children:a.jsxs("table",{className:"home-table w-full text-left border-collapse",children:[',
            'blocks table')
        text = one(text, 'a.jsx("th",{className:"data-table-header",children:"Slot"})',
            'a.jsx("th",{scope:"col",className:"data-table-header",children:"Block"})', 'block column name')
        # Who produced a block says more to a newcomer than its hash; the hash stays where no producer is reported.
        # (With no rows yet the heading already reads "Produced by", so it does not change as the rows arrive.)
        text = one(text, 'a.jsx("th",{className:"data-table-header",children:"Hash"})',
            'a.jsx("th",{scope:"col",className:"data-table-header home-col-wide",children:homeProducers?"Produced by":"Hash"})',
            'producer or hash column name')
        text = one(text, 'a.jsx("th",{className:"data-table-header",children:"TXS"})',
            'a.jsx("th",{scope:"col",className:"data-table-header home-col-count",children:"Transactions"})', 'transaction count column name')
        text = one(text, 'a.jsx("th",{className:"data-table-header text-right",children:"Time"})',
            'a.jsx("th",{scope:"col",className:"data-table-header text-right",children:"Time"})', 'time column scope')
        text = one(text, 'e.length>0?e.map((b,C)=>{var E;return a.jsxs("tr",{className:"data-table-row",children:[',
            'homeBlocks.length>0?homeBlocks.map((b,C)=>{var E;return a.jsxs("tr",{className:"data-table-row",children:[', 'block rows')
        # On a phone the count sits under the block number as a phrase, and its column steps aside for the time.
        text = one(text, 'a.jsx("td",{className:"py-4 font-display font-bold text-brand-vibrant",children:a.jsx(A,{to:`/block/${b.slot}`,className:"hover:underline",children:(E=b.slot)==null?void 0:E.toLocaleString()})})',
            'a.jsxs("td",{className:"home-col-block py-4",children:[a.jsx(A,{to:`/block/${b.slot}`,className:"font-display font-bold text-brand-vibrant hover:underline",children:(E=b.slot)==null?void 0:E.toLocaleString()}),'
            'a.jsx("span",{className:"home-count-phrase",children:XerisHomeCount(b.tx_count)===1?"1 transaction":`${XerisHomeCount(b.tx_count).toLocaleString("en-US")} transactions`})]})', 'block cell with phone count')
        text = one(text, 'a.jsx("td",{className:"py-4 font-mono text-[10px] text-text-dim truncate max-w-[150px]",children:b.hash?q(b.hash):"..."})',
            'homeProducers?a.jsx("td",{className:"home-col-wide py-4",children:a.jsx(XerisHomeProducer,{address:b.proposer})}):'
            'a.jsx("td",{className:"home-col-wide home-col-hash py-4 font-mono text-[10px] text-text-dim truncate max-w-[150px]",translate:"no",title:b.hash?q(b.hash):void 0,children:b.hash?q(b.hash):"—"})',
            'producer or hash cell')
        text = one(text, 'a.jsx("td",{className:"py-4 font-bold text-white",children:b.tx_count||0})',
            'a.jsx("td",{className:"home-col-count py-4 "+(b.tx_count?"font-bold text-white":"text-text-dim"),children:b.tx_count||0})', 'quiet empty blocks')
        # The date and the time each stay whole: a narrow row breaks between them, never inside either.
        text = one(text, 'children:window.XerisExplorerViews.relativeAge(b.poh_timestamp)}),window.XerisExplorerViews.formatDateTime(b.poh_timestamp)]})',
            'children:window.XerisExplorerViews.relativeAge(b.poh_timestamp)}),XerisHomeWhen(b.poh_timestamp)]})', 'block date and time pieces')
        # "Live Chain" repeated the slot, transaction and account figures; the figures panel now holds them once.
        text = span(text, 'a.jsxs("div",{className:"space-y-6",children:[a.jsxs("section",{className:"glass-card bg-brand-blue/5 border-brand-blue/20",children:[',
            'a.jsx("h2",{className:"text-sm",children:"Recent Activity"}),',
            'a.jsxs("section",{className:"home-panel home-list home-activity",id:"home-activity","aria-labelledby":"home-activity-title",children:[a.jsxs("div",{className:"home-list-head",children:['
            'a.jsx("h2",{id:"home-activity-title",children:"Latest transactions"}),',
            'duplicate live panel removed')
        text = one(text, 'a.jsx(A,{to:"/transactions",className:"text-brand-vibrant text-[10px] font-bold uppercase hover:underline",children:"All transactions"})',
            'a.jsxs(A,{to:"/transactions",className:"home-more","aria-label":"View all transactions",children:["View all",a.jsx(XerisHomeArrow,{})]})', 'all transactions link')
        # One wrapper fewer closes here (the old right-hand column), then the last row and the components.
        text = one(text, 'a.jsx(XerisHistoryRoute.RecentActivity,{})]})]})]})]})}',
            'a.jsx(XerisHistoryRoute.RecentActivity,{})]})]}),a.jsx(XerisHomeNext,{})]})}' + HELPERS.replace('@LINKS@', _links_literal()),
            'next steps row and components')
        return text

    start, end = 'function tv(', 'function nv('
    if code.count(start) != 1 or code.count(end) != 1:
        raise RuntimeError('home: view boundary changed')
    left = code.index(start)
    if code.find(end, left) < 0:
        raise RuntimeError('home: view boundary changed')
    right = code.index(end, left)
    return code[:left] + home(code[left:right]) + code[right:], asserted

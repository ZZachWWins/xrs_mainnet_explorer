"""Asserted rework of the recovered compiled dashboard (the "/" view, function tv).

build.py calls apply(code) as one of its last steps, with the fully patched
bundle. No original source is claimed: the view keeps its hooks, its loader and
every honest state it already had (loading, updating, unavailable never shown
as zero). The transforms below only change what a first-time visitor reads:

  welcome band -> market strip (Mainnet) or a "no value" note (Testnet)
  -> network strip -> latest blocks beside latest transactions -> where next.

Discipline is the same as ui_reliability.py: every replacement is scoped to the
text between "function tv(" and "function nv(" and asserts that its anchor
occurs exactly once, raising RuntimeError with a clear label otherwise.
Layout and colour live in src/styles/70-home.css.
"""

# The only sites the home page links out to. Each description is five words.
EXTERNAL_LINKS = (
    ('DEX', 'Swap one token for another', 'https://dex.xerisweb.com'),
    ('Launchpad', 'Discover and launch new tokens', 'https://launchpad.xerisweb.com'),
    ('Xeris', 'Learn about the Xeris network', 'https://xerisweb.com'),
)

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
// An estimate from the money store, always marked as one. Its title is the store's own account of where the
// value comes from; late means the figure behind it is a delayed one, and the title says that instead.
function XerisHomeEstimate(value,late){
  if(!value||typeof value.text!=="string"||!value.text)return null;
  return v.createElement("span",{className:"fiat",translate:"no",title:late?"Delayed: the last verified figure is shown.":typeof value.title==="string"&&value.title?value.title:void 0,
    "data-currency":value.code,...(value.stale||late?{"data-stale":"true"}:{})},value.text.startsWith("<")?null:v.createElement("span",{className:"home-approx"},"≈ "),value.text);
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
function XerisHomeUpdated(at,seconds,status,mainnet){
  if(!at)return"\u00a0";
  if(status==="ready"&&seconds<(mainnet?15:35))return mainnet?"Refreshes every 10 seconds":"Refreshes every 30 seconds";
  return[v.createElement("span",{key:"label"},"Last updated"),v.createElement("span",{key:"age"},window.XerisExplorerViews.relativeAge(at))];
}
// One figure. value null: unavailable, shown as a dash and never as zero. sub null: the second line is
// kept empty so the cell does not grow when its text arrives; sub undefined: the figure has no second line.
// A cell never changes height with its state, so nothing below it moves.
function XerisHomeStat({label,hint,value,sub,title,loading,span,late}){
  const h=v.createElement;
  return h("div",{className:"home-stat"+(span?" "+span:"")},
    h("dt",{className:"home-stat-label"},label,hint?h(XerisKit.Hint,{id:hint}):null),
    h("dd",{className:"home-stat-value"+(late&&value!=null&&!loading?" is-delayed":""),title:title||void 0},
      loading?h("span",{className:"home-skeleton"},h("span",{className:"home-sr"},"Loading…")):
      value==null?[h("span",{key:"mark",className:"home-missing","aria-hidden":"true"},"—"),h("span",{key:"text",className:"home-sr"},"Not available right now")]:value),
    sub===void 0?null:h("dd",{className:"home-stat-sub"},loading?null:sub));
}
function XerisHomeWelcome(){
  const h=v.createElement;
  return h("header",{className:"home-welcome"},
    h("h1",null,"Explore the Xeris network"),
    h("p",{className:"home-lede"},"Look up any wallet, transaction or block with the search above, and follow the network as it happens."));
}
function XerisHomeTestnet(){
  const h=v.createElement;
  return h("p",{className:"home-note"},
    h("strong",null,"You are viewing Testnet."),
    h("span",null,"Testnet coins are for practice and have no value, so no prices are shown here."));
}
function XerisHomeMarket({stats,status}){
  const h=v.createElement,money=XerisKit.useMoney(),loading=status==="loading"&&!stats;
  let priceValue=null,capValue=null,capText="",source="";
  try{priceValue=money?money.unitPrice():null}catch{priceValue=null}
  try{source=money?String(money.describe()||""):""}catch{source=""}
  // A supply feed held past its expiry is said so once, in the strip's own line, and marked on both figures it feeds.
  const late=stats!=null&&stats.supply_stale===true;
  const price=XerisHomeEstimate(priceValue,false);
  let cap=null;
  if(stats!=null&&stats.market_cap_quote_raw){
    try{capValue=money&&stats.market_cap_quote_decimals===6?money.fromUsdMicros(String(stats.market_cap_quote_raw),{compact:true}):null}catch{capValue=null}
    cap=XerisHomeEstimate(capValue,late);
    if(cap)capText=capValue.text;
    else{
      const dollars=window.XerisExplorerUSD(stats.market_cap_quote_raw,stats.market_cap_quote_decimals);
      if(typeof dollars==="string"&&dollars!=="—"){capText=dollars;cap=h("span",{className:"fiat",translate:"no","data-currency":"USD",...(late?{"data-stale":"true",title:"Delayed: the last verified figure is shown."}:{})},h("span",{className:"home-approx"},"≈ "),dollars)}
    }
  }
  const supply=stats!=null&&stats.circulating_supply?XerisHomeCompactXrs(stats.circulating_supply):null;
  // Long figures (a price in bitcoin, say) take a row of their own on a phone and a smaller size elsewhere, so nothing is cut off.
  const rows=capText.length>8||(supply?supply.length:0)>8?" is-row":"";
  return h("section",{className:"home-panel home-market","aria-labelledby":"home-market-title"},
    h("div",{className:"home-panel-head"},
      h("h2",{id:"home-market-title",className:"home-kicker"},"XRS market"),
      h("p",{className:"home-cue",title:source||void 0},late&&(cap||supply)?"Estimates. Market cap and supply are delayed.":"Estimates, based on one on-chain pool price")),
    h("dl",{className:"home-stats home-stats-market"},
      h(XerisHomeStat,{label:"XRS price",hint:"fiat-value",value:price,loading:loading&&!price,span:"is-row"+(price&&priceValue.text.length>10?" is-long":"")}),
      h(XerisHomeStat,{label:"Market cap",hint:"market-cap",value:cap,loading,span:(capText.length>10?"is-long":"")+rows}),
      h(XerisHomeStat,{label:"Circulating supply",hint:"circulating-supply",
        value:supply?[supply," ",h("span",{key:"unit",className:"home-unit",translate:"no"},"XRS")]:null,
        title:!supply?void 0:late?"Delayed: the last verified figure is shown.":window.XerisExplorerFormat(stats.circulating_supply,9,9)+" XRS",late,loading,span:rows})));
}
function XerisHomeNetwork({stats,status,blocks,blocksStatus,mainnet}){
  const h=v.createElement,format=window.XerisExplorerFormat,views=window.XerisExplorerViews;
  const count=value=>{const text=value==null?"—":format(value,0,0);return text==="—"?null:text};
  const long=text=>text&&text.length>10?"is-long":"";
  const loading=status==="loading"&&!stats;
  const top=Array.isArray(blocks)&&blocks[0]&&Number.isSafeInteger(blocks[0].slot)?blocks[0]:null;
  const reported=stats&&Number.isSafeInteger(stats.current_slot)?stats.current_slot:null;
  // The newest block is the one the list below starts with, unless the list is behind the network's own report.
  const listed=top!==null&&(reported===null||blocksStatus==="ready"||top.slot>=reported);
  const slot=count(listed?top.slot:reported),age=listed?views.relativeAge(top.poh_timestamp):"—";
  const transactions=count(stats&&stats.total_transactions),wallets=count(stats&&stats.total_accounts),validators=count(stats&&stats.num_validators);
  const exact=stats&&stats.total_staked!=null?format(stats.total_staked,9,0):"—";
  // Whole XRS in full; only a figure too long for its cell is shortened, with the exact amount kept in the title.
  const staked=exact==="—"?null:exact.length>11?XerisHomeCompactXrs(stats.total_staked):exact;
  const note=status==="unavailable"?"Network figures are updating. This page retries automatically.":status==="stale"?"Showing the last figures received.":null;
  return h("section",{className:"home-panel home-network","aria-labelledby":"home-network-title"},
    h("div",{className:"home-panel-head"},
      h("h2",{id:"home-network-title",className:"home-kicker"},"Network"),
      h("p",{className:"home-cue",role:"status"},note)),
    h("dl",{className:"home-stats home-stats-network"},
      h(XerisHomeStat,{label:"Latest block",hint:"block",value:slot,span:long(slot),
        sub:age==="—"?null:h("span",{title:views.formatUTC(top.poh_timestamp)},age),loading:slot===null&&(loading||blocksStatus==="loading")}),
      h(XerisHomeStat,{label:"Transactions",hint:"transaction",value:transactions,span:long(transactions),loading}),
      h(XerisHomeStat,{label:"Wallets",hint:"address",value:wallets,span:long(wallets),loading}),
      h(XerisHomeStat,{label:"Validators",hint:"validator",value:validators,span:long(validators),loading}),
      // The staked estimate asks for its "≈" itself, so it reads as an estimate whatever the kit's own default is.
      h(XerisHomeStat,{label:"Total staked",hint:"total-staked",
        value:staked?[staked," ",h("span",{key:"unit",className:"home-unit",translate:"no"},"XRS")]:null,
        title:staked&&staked!==exact?exact+" XRS":void 0,
        sub:!mainnet?void 0:staked?h(XerisKit.Fiat,{raw:String(stats.total_staked),compact:true,prefix:"≈ "}):null,loading,span:"is-row"+(staked&&staked.length>8?" is-long":"")})));
}
function XerisHomeProducer({address}){
  const h=v.createElement;
  if(!XerisOwnerAddress(address))return h("span",{className:"home-missing"},"—");
  return h("span",{className:"home-producer"},
    h(A,{to:"/account/"+address,className:"font-mono",translate:"no",title:address},XerisKit.shortAddress(address)),
    h(XerisKit.NameTag,{address}));
}
function XerisHomeNext(){
  const h=v.createElement,links=@LINKS@;
  return h("section",{className:"home-next","aria-labelledby":"home-next-title"},
    h("div",{className:"home-next-intro"},
      h("h2",{id:"home-next-title"},"New to Xeris?"),
      h("p",null,"Three places to go next.")),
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
            'homeProducers=homeBlocks.length===0||homeBlocks.some(b=>b&&XerisOwnerAddress(b.proposer));' % BLOCK_ROWS, 'derived values')
        text = one(text, 'a.jsxs("main",{className:"max-w-7xl mx-auto px-10 pt-16 animate-in fade-in duration-700",children:[',
            'a.jsxs("main",{className:"home max-w-7xl mx-auto px-10 pt-16",children:[', 'page container')
        # Six separate stat cards (one orphaned on its own row) become a welcome band and two strips.
        text = span(text, 'a.jsxs("div",{className:"grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4 mb-12",children:[',
            'color:"text-brand-vibrant",color:"text-text-dim"})]}),',
            'a.jsx(XerisHomeWelcome,{}),homeMainnet?a.jsx(XerisHomeMarket,{stats:l,status:statsStatus}):a.jsx(XerisHomeTestnet,{}),'
            'a.jsx(XerisHomeNetwork,{stats:l,status:statsStatus,blocks:e,blocksStatus:blocksStatus,mainnet:homeMainnet}),',
            'welcome, market and network strips')
        text = one(text, 'a.jsxs("div",{className:"grid grid-cols-1 lg:grid-cols-3 gap-8",children:[a.jsxs("section",{className:"glass-card lg:col-span-2",children:[',
            'a.jsxs("div",{className:"home-lists",children:[a.jsxs("section",{className:"home-panel home-list home-blocks","aria-labelledby":"home-blocks-title",children:[',
            'two-column lists')
        text = one(text, 'a.jsxs("div",{className:"flex justify-between items-center mb-8",children:[a.jsx("h2",{className:"text-xl",children:"Latest Blocks"}),'
            'x&&a.jsxs("span",{className:"text-[10px] text-text-dim",children:["Updated ",g<5?"just now":`${g}s ago`]})]})',
            'a.jsxs("div",{className:"home-list-head",children:[a.jsxs("div",{children:[a.jsx("h2",{id:"home-blocks-title",children:"Latest blocks"}),'
            'a.jsx("p",{className:"home-updated",children:XerisHomeUpdated(x,g,blocksStatus,homeMainnet)})]}),'
            'homeMainnet&&a.jsxs(A,{to:"/history/blocks",className:"home-more",children:["View all blocks",a.jsx(XerisHomeArrow,{})]})]})',
            'blocks heading and archive link')
        # The table fits every supported width (its second column steps aside on a phone), so it is not a scroll region
        # and the keyboard does not stop on an empty scroller.
        text = one(text, 'a.jsx("div",{className:"w-full overflow-x-auto",children:a.jsxs("table",{className:"w-full text-left border-collapse",children:[',
            'a.jsx("div",{className:"home-table-wrap",children:a.jsxs("table",{className:"home-table w-full text-left border-collapse",children:[',
            'blocks table')
        text = one(text, 'a.jsx("th",{className:"data-table-header",children:"Slot"})',
            'a.jsx("th",{scope:"col",className:"data-table-header",children:"Block"})', 'block column name')
        # Who produced a block says more to a newcomer than its hash; the hash stays where no producer is reported.
        # (With no rows yet the heading already reads "Produced by", so it does not change as the rows arrive.)
        text = one(text, 'a.jsx("th",{className:"data-table-header",children:"Hash"})',
            'a.jsxs("th",{scope:"col",className:"data-table-header home-col-wide",children:homeProducers?["Produced by",a.jsx(XerisKit.Hint,{id:"proposer"})]:["Hash",a.jsx(XerisKit.Hint,{id:"hash"})]})',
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
        # "Live Chain" repeated the slot, transaction and account figures; the network strip now holds them once.
        text = span(text, 'a.jsxs("div",{className:"space-y-6",children:[a.jsxs("section",{className:"glass-card bg-brand-blue/5 border-brand-blue/20",children:[',
            'a.jsx("h2",{className:"text-sm",children:"Recent Activity"}),',
            'a.jsxs("section",{className:"home-panel home-list home-activity","aria-labelledby":"home-activity-title",children:[a.jsxs("div",{className:"home-list-head",children:['
            'a.jsxs("div",{children:[a.jsx("h2",{id:"home-activity-title",children:"Latest transactions"}),a.jsx("p",{className:"home-updated",children:"Newest first"})]}),',
            'duplicate live panel removed')
        text = one(text, 'a.jsx(A,{to:"/transactions",className:"text-brand-vibrant text-[10px] font-bold uppercase hover:underline",children:"All transactions"})',
            'a.jsxs(A,{to:"/transactions",className:"home-more",children:["All transactions",a.jsx(XerisHomeArrow,{})]})', 'all transactions link')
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

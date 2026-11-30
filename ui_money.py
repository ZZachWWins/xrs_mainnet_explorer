"""Values in the reader's currency, a few help marks and name tags inside the recovered compiled views.

build.py calls apply(code) on the fully patched bundle. Every change below asserts
that its anchor occurs exactly once inside the view that owns it, so a changed
bundle stops the build with a named error and can never silently skip a patch.

The views read one constant, XerisKit (src/experience.mjs). When a feature is not
available its piece renders nothing, so each view still works exactly as before.
A value is written the way the amount beside it is: plainly, with its currency
symbol. Where there is no value to show (no price yet, Testnet, an amount whose
exact raw XRS integer is not known) the spot stays empty, or holds a dash in a
table cell that would otherwise be blank. No view adds a sentence about it.
Help marks are kept to the three terms a newcomer is least likely to know:
"Staked" and "Blocks proposed" on a wallet, and "Market cap" on the network page.
"""

# Small functions appended to the bundle. They may use v (React), a (the JSX runtime),
# XerisKit, XerisNativeAmount and hs. None of them builds markup from data.
#   XerisMoneyRaw          exact raw XRS units as digit text, or null (never a rounded number)
#   XerisMoneyOn           whether values are shown at all: the kit has a money store and the network is Mainnet
#   XerisMoneyFiat         the value of a raw amount in the reader's currency, or `empty`
#   XerisMoneyAmount       an XRS text followed by its value; zero and unknown amounts stay plain text. Its "value-room"
#                          class keeps the value's line free before the price arrives, so a table row never grows
#   XerisMoneyXrs          a raw amount as "… XRS" with its value, or a dash
#   XerisMoneyRowAmount    hs(row) with a value when the row's amount is native XRS
#   XerisMoneyCount        a whole number with thousands separators
#   XerisMoneyWhole        whole XRS with a short value underneath (network totals)
#   XerisMoneyMarketCap    the feed's xUSDC market cap in the reader's currency
#   XerisMoneyPrice        the price of 1 XRS (after `lead`, when given), repainted when the price or currency changes
#   XerisMoneyWalletValue  on Mainnet, the wallet's value under its balance and the price of 1 XRS under that
HELPERS = r'''
function XerisMoneyRaw(value){if(typeof value==="bigint")value=value.toString();else if(typeof value==="number")value=Number.isSafeInteger(value)&&value>=0?String(value):null;return typeof value==="string"&&/^(0|[1-9][0-9]{0,19})$/.test(value)&&BigInt(value)<=18446744073709551615n?value:null}
function XerisMoneyOn(){return Boolean(XerisKit.money)&&window.XerisExplorerAPI.network==="mainnet"}
function XerisMoneyFiat(raw,options){const exact=XerisMoneyRaw(raw),{compact=false,className="",empty=null}=options||{};return exact===null||!XerisMoneyOn()?empty:a.jsx(XerisKit.Fiat,{raw:exact,compact,className,fallback:empty})}
function XerisMoneyAmount(raw,text,className){const exact=XerisMoneyRaw(raw);return exact===null||exact==="0"||typeof text!=="string"||text==="—"||!XerisMoneyOn()?text:a.jsxs("span",{className:"xrs-with-fiat"+(className?" "+className:"")+" value-room",children:[a.jsx("span",{className:"xrs-amount",children:text})," ",a.jsx(XerisKit.Fiat,{raw:exact,className:"fiat-secondary"})]})}
function XerisMoneyXrs(raw,className){const text=XerisNativeAmount(raw);return text===null?"—":XerisMoneyAmount(raw,text,className)}
function XerisMoneyRowAmount(row,className){const text=hs(row);return typeof text==="string"&&text.endsWith(" XRS")?XerisMoneyAmount(row.amount,text,className):text}
function XerisMoneyCount(value){const text=window.XerisExplorerFormat(value,0,0);return text==="—"?String(value):text}
function XerisMoneyWhole(raw){const text=window.XerisExplorerFormat(raw,9,0);return text==="—"?"—":a.jsxs("span",{className:"money-stack",children:[a.jsx("span",{className:"money-stack-amount",children:text+" XRS"}),XerisMoneyFiat(raw,{compact:true,className:"fiat-secondary"})]})}
function XerisMoneyMarketCap(raw,decimals){const known=typeof raw==="string"&&/^[0-9]{1,40}$/.test(raw);let usd="—";try{const text=known?window.XerisExplorerUSD(raw,decimals):"—";if(typeof text==="string"&&text&&text!=="—")usd=text}catch{}return known&&XerisKit.money?a.jsx(XerisKit.Fiat,{usdMicros:raw,decimals,compact:true,fallback:usd}):usd}
function XerisMoneyPrice({empty="—",lead=""}){const money=XerisKit.useMoney();let unit=null;try{unit=money?money.unitPrice():null}catch{}return unit&&typeof unit.text==="string"&&unit.text?a.jsx("span",{className:"fiat",translate:"no","data-currency":unit.code,title:unit.title,children:lead+unit.text}):empty}
function XerisMoneyWalletValue({raw}){return XerisMoneyOn()?a.jsxs("div",{className:"wallet-value",children:[a.jsx("p",{className:"wallet-value-line",children:XerisMoneyFiat(raw,{className:"wallet-value-amount"})}),a.jsx("p",{className:"wallet-value-rate",children:a.jsx(XerisMoneyPrice,{empty:null,lead:"1 XRS = "})})]}):null}
'''


def apply(code):
    asserted = 0

    def one(text, before, after, label):
        nonlocal asserted
        count = text.count(before)
        if count != 1:
            raise RuntimeError(f'ui_money, {label}: expected one match, found {count}')
        asserted += 1
        return text.replace(before, after, 1)

    def span(text, start, end, after, label):
        if text.count(start) != 1 or text.count(end) != 1:
            raise RuntimeError(f'ui_money, {label}: scoped span is no longer unique')
        left = text.index(start)
        right = text.index(end, left) + len(end)
        return one(text, text[left:right], after, label)

    def view(name, following, transform):
        nonlocal code
        start, end = f'function {name}(', f'function {following}('
        if code.count(start) != 1 or code.count(end) != 1:
            raise RuntimeError(f'ui_money, {name}: view boundary changed')
        left, right = code.index(start), code.index(end, code.index(start))
        code = code[:left] + transform(code[left:right]) + code[right:]

    def term(identifier, label):
        return 'a.jsx(XerisKit.Term,{id:"' + identifier + '",children:"' + label + '"})'

    if 'function XerisMoneyRaw(' in code:
        raise RuntimeError('ui_money: the bundle already carries these patches')
    if code.count('const XerisKit=window.XerisExplorerKit(v)') != 1:
        raise RuntimeError('ui_money: the views no longer receive the experience kit')
    # The helpers follow the amount formatter they build on, inside the block of view code.
    code = one(code, 'XerisNativeAmount(row.amount)||"—":"See details"}',
        'XerisNativeAmount(row.amount)||"—":"See details"}' + HELPERS.strip('\n') + '\n', 'helper functions')

    # 1) Wallet page: the balance with its value under it, and plain labels. Help stays on the two staking terms.
    def wallet(text):
        text = one(text, 'children:"Account Details"', 'children:"Wallet"', 'wallet title')
        text = one(text, '," Back to Accounts"]', '," Back to Wallets"]', 'wallet return link')
        address = ('a.jsxs("div",{className:"flex items-center justify-center md:justify-start gap-2 bg-brand-deep/30 py-2 px-4 rounded-full '
            'border border-brand-muted/20 w-fit mx-auto md:mx-0",children:[a.jsx("span",{className:"font-mono text-sm text-brand-vibrant '
            'break-all",children:e}),a.jsx(Xo,{text:e})]})')
        text = one(text, address, 'a.jsxs("div",{className:"wallet-identity",children:[' +
            address.replace(' w-fit mx-auto md:mx-0"', ' w-fit"').replace('break-all",children:e}', 'break-all",translate:"no",children:e}') +
            ',a.jsx(XerisKit.NameTag,{address:e})]})', 'wallet address and name tag')
        text = one(text, 'className:"text-sm font-bold text-text-dim uppercase tracking-widest",children:"Current Balance"',
            'className:"text-sm font-bold text-text-dim uppercase tracking-widest",children:"Balance"', 'wallet balance label')
        balance = ('a.jsxs("div",{className:"text-4xl font-display font-black text-white mb-2",children:[t&&t.balance!=null?'
            'window.XerisExplorerFormat(t.balance,9,9):"—"," ",a.jsx("span",{className:"text-lg text-brand-vibrant font-bold",children:"XRS"})]})')
        text = one(text, balance, balance.replace('font-bold",children:"XRS"', 'font-bold",translate:"no",children:"XRS"') +
            ',a.jsx(XerisMoneyWalletValue,{raw:t?t.balance:null})', 'wallet value under the balance')
        # The activity panel below already counts the wallet's transactions (and says whether that is its full history).
        text = one(text, 'a.jsxs("div",{className:"flex justify-between items-center py-2 border-b border-brand-muted/10",children:['
            'a.jsx("span",{className:"text-text-dim text-sm",children:"Transactions on live node"}),a.jsx("span",{className:"text-white font-bold text-lg",'
            'children:historyStatus==="ready"&&Number.isSafeInteger(m.total)?m.total.toLocaleString():"—"})]}),', '', 'wallet duplicate transaction count')
        text = one(text, 'a.jsx("span",{className:"text-text-dim text-sm",children:"Staked XRS"}),a.jsxs("span",{className:"text-red-400 font-mono text-sm",'
            'children:[t&&t.stake!=null?window.XerisExplorerFormat(t.stake,9,9):"—",t&&t.stake!=null?" XRS":""]})',
            'a.jsx("span",{className:"text-text-dim text-sm",children:' + term('staking', 'Staked') + '}),a.jsx("span",{className:"wallet-fact",'
            'children:XerisMoneyXrs(t?t.stake:null,"stacked")})', 'wallet stake and its value')
        text = one(text, 'a.jsx("span",{className:"text-text-dim text-sm",children:"Blocks Proposed"}),a.jsxs("span",{className:"text-green-400 font-mono text-sm",'
            'children:t&&t.blocks_proposed!=null?String(t.blocks_proposed):"—"})',
            'a.jsx("span",{className:"text-text-dim text-sm",children:' + term('blocks-proposed', 'Blocks proposed') + '}),a.jsx("span",{className:"wallet-fact",'
            'children:t&&t.blocks_proposed!=null?XerisMoneyCount(t.blocks_proposed):"—"})', 'wallet blocks proposed')
        return text
    view('ov', 'XerisOwnerAddress', wallet)

    # 2) Wallets list: the value column follows the reader's currency through the shared price.
    def wallets(text):
        text = one(text, '\n  const[quote,setQuote]=v.useState(null),[priceStatus,setPriceStatus]=v.useState(api.network==="mainnet"?"loading":"unavailable"),[,setClock]=v.useState(0);',
            '', 'wallets own price state')
        text = one(text, 'const ageRequest=v.useRef(null),priceRequest=v.useRef(null);', 'const ageRequest=v.useRef(null);', 'wallets own price request')
        text = span(text, '\n  v.useEffect(()=>{\n    if(api.network!=="mainnet")return;\n    let alive=true,reading=false;',
            'return()=>{alive=false;clearInterval(timer);clearInterval(clock)};\n  },[refresh]);', '', 'wallets own price polling')
        text = one(text, '\n  const priced=views.accountUSD("0",quote,Date.now())!==null;', '', 'wallets own price check')
        text = one(text, '\n  const priceMessage=null;', '', 'wallets price message')
        text = one(text, ',priceMessage&&metadata("price",priceStatus,priceMessage))', ')', 'wallets price status line')
        text = one(text, 'const age=ageMap.get(account),usd=views.accountUSD(raw,quote,Date.now());', 'const age=ageMap.get(account);', 'wallets per-row dollar text')
        text = one(text, 'h("td",{className:"accounts-number accounts-usd","data-label":"Est. value (USD)"},usd??"—")',
            'h("td",{className:"accounts-number accounts-usd","data-label":"Value"},XerisMoneyFiat(raw,{empty:"—"}))', 'wallets value in the chosen currency')
        text = one(text, 'h("th",{scope:"col",className:"data-table-header accounts-number"},"Est. value (USD)")',
            'h("th",{scope:"col",className:"data-table-header accounts-number"},"Value")', 'wallets value heading')
        text = one(text, 'h(A,{to:"/account/"+account,className:"font-mono hover:underline",title:account},account),',
            'h("span",{className:"accounts-identity"},h(A,{to:"/account/"+account,className:"font-mono hover:underline",title:account},account),'
            'h(XerisKit.NameTag,{address:account})),', 'wallets name tags')
        text = one(text, '\n    api.network==="mainnet"&&h("p",{className:"accounts-price-note"},"Estimated at the current pool price, with xUSDC valued at US$1. '
            'Actual trade proceeds vary with fees and price impact."),', '', 'wallets note about values')
        for before, after, label in [
            ('h("h1",{className:"text-4xl mb-2 text-white"},"Accounts")', 'h("h1",{className:"text-4xl mb-2 text-white"},"Wallets")', 'title'),
            ('"Native XRS balances on the selected network."', '"Every wallet on the selected network and the XRS it holds."', 'introduction'),
            ('h("span",null,"Search accounts")', 'h("span",null,"Search wallets")', 'search label'),
            ('ready?entries.length.toLocaleString()+" accounts":"Network accounts"', 'ready?entries.length.toLocaleString()+" wallets":"Network wallets"', 'count'),
            ('error?"Retry accounts":"Refresh accounts"', 'error?"Retry wallets":"Refresh wallets"', 'refresh button'),
            ('h("span",null,"Sort accounts")', 'h("span",null,"Sort wallets")', 'sort label'),
            ('"aria-label":"Sort accounts"', '"aria-label":"Sort wallets"', 'sort control name'),
            ('setError("We could not refresh accounts yet. Try again.")', 'setError("We could not refresh wallets yet. Try again.")', 'refresh failure'),
            ('"Showing the latest saved account data."', '"Showing the latest saved wallet data."', 'retained rows notice'),
            ('"aria-label":"Accounts and balances"', '"aria-label":"Wallets and balances"', 'table name'),
            ('sortHeader("address","Account","accounts-address-heading")', 'sortHeader("address","Wallet","accounts-address-heading")', 'address heading'),
            ('loading("Loading accounts…")', 'loading("Loading wallets…")', 'loading message'),
            ('h("td",{className:"accounts-address","data-label":"Account"}', 'h("td",{className:"accounts-address","data-label":"Wallet"}', 'address cell label'),
            ('label:"Copy account address"', 'label:"Copy wallet address"', 'copy label'),
            ('query?"No accounts match this search.":"No accounts are indexed yet."', 'query?"No wallets match this search.":"No wallets are indexed yet."', 'empty states'),
            ('of ${sorted.length} matching accounts`:"0 matching accounts"', 'of ${sorted.length} matching wallets`:"0 matching wallets"', 'page summary'),
            ('"Previous accounts"', '"Previous wallets"', 'previous page'),
            ('"Next accounts"', '"Next wallets"', 'next page'),
            ('"Network accounts ordered by first recorded activity."', '"Wallets are ordered by first recorded activity unless you choose another order."', 'ordering note'),
        ]:
            text = one(text, before, after, 'wallets ' + label)
        if 'accountUSD' in text or 'accountPrice' in text or 'quote' in text:
            raise RuntimeError('ui_money, wallets: a separate price read remains in the list')
        return text
    view('nv', 'rv', wallets)

    # 3) Validators: each stake with its value under it. Column headings stay plain text.
    def validators(text):
        text = one(text, 'a.jsx("th",{className:"data-table-header text-right",children:"Blocks Proposed"})',
            'a.jsx("th",{className:"data-table-header text-right",children:"Blocks proposed"})', 'validator blocks heading')
        text = one(text, 'children:o.stake!=null?window.XerisExplorerFormat(o.stake,9,0):"—"',
            'children:o.stake!=null?XerisMoneyAmount(o.stake,window.XerisExplorerFormat(o.stake,9,0),"stacked"):"—"', 'validator stake value')
        text = one(text, 'children:o.blocks_proposed!=null?String(o.blocks_proposed):"—"', 'children:o.blocks_proposed!=null?XerisMoneyCount(o.blocks_proposed):"—"',
            'validator blocks proposed with separators')
        return text
    view('mv', 'hv', validators)

    # 4) Network figures: price and market cap in the reader's currency, and total stake with a compact value.
    # Market cap is the value of the circulating supply, so that row is not given the same figure twice.
    # "Market cap" is the one label here with a help mark.
    def network(text):
        row = lambda label, value: ('a.jsxs("div",{className:"flex justify-between items-center",children:[a.jsx("span",{className:"text-xs text-text-dim",children:' +
            label + '}),a.jsx("span",{className:"text-sm font-display font-bold text-white",children:' + value + '})]})')
        market = ('window.XerisExplorerAPI.network==="mainnet"&&' + row('"XRS price"', 'a.jsx(XerisMoneyPrice,{})') +
            ',window.XerisExplorerAPI.network==="mainnet"&&' + row(term('market-cap', 'Market cap'),
            'XerisMoneyMarketCap(e==null?void 0:e.market_cap_quote_raw,e==null?void 0:e.market_cap_quote_decimals)') + ',')
        text = one(text, 'a.jsx(Ha,{size:18,className:"text-brand-vibrant"}),"Tokenomics"]', 'a.jsx(Ha,{size:18,className:"text-brand-vibrant"}),"Supply and value"]', 'network supply heading')
        circulating = ('a.jsxs("div",{className:"flex justify-between items-center",children:[a.jsx("span",{className:"text-xs text-text-dim",children:"Circulating Supply"}),'
            'a.jsx("span",{className:"text-sm font-display font-bold text-white",children:e!=null&&e.circulating_supply?window.XerisExplorerFormat(e.circulating_supply,9,0)+" XRS":"—"})]})')
        text = one(text, circulating, market + row('"Circulating supply"', 'e!=null&&e.circulating_supply?window.XerisExplorerFormat(e.circulating_supply,9,0)+" XRS":"—"'),
            'network price and market cap')
        text = one(text, 'a.jsx("span",{className:"text-xs text-text-dim",children:"Total Supply"})', 'a.jsx("span",{className:"text-xs text-text-dim",children:"Total supply"})', 'network total supply label')
        text = one(text, 'a.jsxs("div",{className:"flex justify-between items-center",children:[a.jsx("span",{className:"text-xs text-text-dim",children:"Total Staked"}),'
            'a.jsxs("span",{className:"text-sm font-display font-bold text-brand-vibrant",children:[(e.total_staked/1e9).toLocaleString(void 0,{maximumFractionDigits:0})," XRS"]})]})',
            row('"Total staked"', 'XerisMoneyWhole(e.total_staked)'), 'network staked value')
        text = one(text, 'a.jsx("span",{className:"text-xs text-text-dim",children:"Registered Validators"})',
            'a.jsx("span",{className:"text-xs text-text-dim",children:"Registered validators"})', 'network validators label')
        return text
    view('lv', 'Xo', network)

    # 5) Live block, transaction and transaction-list views (Testnet, and Mainnet with ?source=live).
    view('rv', 'ul', lambda text: one(text, 'className:"py-4 text-right font-display font-bold text-white",children:hs(o)',
        'className:"py-4 text-right font-display font-bold text-white",children:XerisMoneyRowAmount(o,"stacked")', 'live transaction list amounts'))
    view('sv', 'dl', lambda text: one(text, 'className:"py-4 text-right font-bold text-white",children:hs(u)',
        'className:"py-4 text-right font-bold text-white",children:XerisMoneyRowAmount(u,"stacked")', 'live block transaction amounts'))

    def transaction(text):
        text = one(text, 'className:"text-2xl font-display font-bold text-white",children:hs(t||{})',
            'className:"text-2xl font-display font-bold text-white",children:XerisMoneyRowAmount(t||{},"stacked")', 'live transaction amount')
        text = one(text, 'children:XerisNativeAmount(t?.meta?.fee??t?.fee)??"—"', 'children:XerisMoneyXrs(t?.meta?.fee??t?.fee,"stacked")', 'live transaction fee')
        return text
    view('av', 'Xs', transaction)

    # 6) Token, pool and contract views print token units only (wrapped XRS is a token, and pool reserves are raw
    # token units), so nothing in them is given a money value.
    return code, asserted

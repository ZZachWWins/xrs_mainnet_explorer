# qa-matrix: the whole-site quality gate

Loads every page in every theme at every width in a real browser and reports what a
careful reviewer would look for. Re-run it after any visual or data change.

```sh
python3 build.py                       # the preview serves dist/
PREVIEW_CACHE_SECONDS=120 npm run dev  # preview on http://127.0.0.1:8770 (leave running)
NODE_PATH=$(npm root -g) node scripts/qa-matrix.mjs --shots
```

Exit code `0` clean, `1` failures found, `2` the run could not be carried out
(preview not running, browser missing, stopped early).

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--out <dir>` | `$QA_MATRIX_OUT`, else `<tmp>/xeris-qa-matrix` | Where `report.json` and `shots/` go |
| `--pages a,b` | nineteen Mainnet pages (thirteen on Testnet; see [Pages](#pages)) | Paths to load |
| `--themes light,dark` | both | Themes to force |
| `--widths 1360,820,390` | all three | Viewport widths in CSS px (480 and below is treated as a phone) |
| `--network mainnet\|testnet` | `mainnet` | Added to every address as `?network=` |
| `--stand-in` | off | The site runs against a stand-in Mainnet node (a large stand-in token registry, not in this repository; see [Pages](#pages)): also load the pages whose records exist only there |
| `--currency EUR` | reader's default | Saved currency choice |
| `--lang es` | reader's default | Saved language choice |
| `--shots` | off | Full-page screenshot per load: `<out>/shots/<page>__<theme>__<width>.png` |
| `--base <url>` | `$QA_MATRIX_BASE`, else `http://127.0.0.1:8770` | Site to test |
| `--pause <ms>` | 400 | Rest between loads (three times that when the page changes) |
| `--settle <ms>` | 1200 | Extra wait after the network goes quiet |
| `--tabs <n>` | 8 | Tab presses for the focus check (0 skips it) |
| `--top <n>` | 8 | Offenders listed per check in the console summary |
| `--tolerate-upstream` | off | Report 429/5xx from the data proxy as warnings |

A full default run is 114 loads and takes about 11 minutes (longer when the public
node is busy, because such loads are tried a second time).

## Pages

Every page is loaded by its address, with `?network=` added. The default lists hold
only pages whose records exist on that network's real node, so a page that is missing
there never fails a run against the live network.

- **Mainnet** (19): Overview, Transactions, one wallet, one transaction, one block,
  Wallets, the watchlist, Tokens, the xUSDC token, Pools, Contracts, the XRS / xUSDC
  pool, Validators, one validator, Network, the archive's blocks, and three token
  pages that exist at any size: the Xeris list (`/tokens?show=list`), a token search
  (`/tokens?q=MVMNT`, which on Mainnet says "Name search is not available right now"
  until the archive has its token routes) and a later page of the Tokens list opened
  from a shared link (`/tokens?after=xeris_usdc`).
- **Testnet** (13): the nine list pages, plus the Xeris list, a token search
  (`/tokens?q=MVMNT`), a launch token (`/token/lp_mvmnt_764612`) and a pool that is
  not the price pool (`/contract/lp_mvmnt_764612_xrs_pool`). Testnet's node does not
  page, so there is no later page of the Tokens list there.
- **Stand-in** (`--stand-in`, 29): the Mainnet pages plus records that exist only in
  the stand-in node: its MVMNT launch (`/token/lp_zmvmnt_764612`), its pool
  (`/contract/lp_zmvmnt_764612_xrs_pool`), a copy of xUSDC (`/token/copy_xusdc`), a
  search that finds it beside the real one (`/tokens?q=xUSDC`) and a later Tokens page
  (`/tokens?after=aaa_first`). Its 300 pools also give `/pools` a pager. Five more pages
  show what the archive's token tables add: the newest tokens (`/tokens?order=newest`),
  one maker's tokens (`/tokens?maker=…`), a token with movements and a price chart
  (`/token/lp_zbig_aaaaaa`), its pool (`/contract/lp_zbig_aaaaaa_xrs_pool`) and a wallet
  with a long list of tokens (`/account/…`). Run it once in each archive state (below).

The stand-in node is `scripts/scale-preview.mjs`: the explorer's own preview server in front
of a made-up registry. It answers the Mainnet node's token, pool, contract and holder lists
with as many tokens as you ask for, answers the archive's token routes for the same tokens
(`scripts/scale-archive.mjs` builds both), and passes everything else to the real network.
Start it on a port of its own and point `--base` at it:

    SCALE_TOKENS=1000000 SCALE_POOLS=300 PORT=8780 node scripts/scale-preview.mjs
    node scripts/qa-matrix.mjs --stand-in --base http://127.0.0.1:8780

The archive behind it is in one of three states, chosen by `SCALE_ARCHIVE` when it starts.
Look at the pages that use the archive in all three:

| `SCALE_ARCHIVE` | Coverage (`/history/coverage`) | Token routes | What the pages should do |
| --- | --- | --- | --- |
| `ready` (default) | carries `tokens`, every part ready | answered for the made-up registry | show every archive part |
| `counting` | carries `tokens`, the tables still being counted | 503 `not_ready` with the archive's progress | see the list below |
| `old` | no `tokens` part (the real archive today) | passed to the real archive, which has none | look and read exactly as they do today, without the archive's token tables; no token route is asked |

With `counting`, look for these exact words, and for nothing else in their place:

- token page (`/token/<id>`): the Movements section says "Movements are still being counted"
  with "Counted up to block N of M." (M is the archive's latest block, N about 62% of it);
- wallet (`/account/<address>`): the Tokens section says "This wallet's tokens are still being
  counted.";
- name search (`/tokens?q=BIG`): "Name search is not available right now" with "You can still
  open a token by its full ID." (an ID typed in full still opens its token).

Every other part that uses the archive is left out or falls back to the node, as it does without the archive's token tables
(the tokens list in ID order from the node, "Pools found", "No price found.", no dates, no
"Lifetime issued", no maker or shared-symbol lines), and every node part shows as usual.

`node scripts/scale-check.mjs` opens the token pages against it and prints what each page
asked the network for, with the archive routes it asked; it fails when a page walks a whole
list. Its default list includes a wallet with a long Tokens list (`WHALE` in
`scripts/scale-archive.mjs`). Any holder listed on a launch token's page (`/token/lp_n…`) also
works: its wallet lists that one token, from the first visit. Run against the plain
`node preview.mjs` or the real site, `--stand-in` only reports the extra pages as
"not found" or empty. The pages rely on these records of the stand-in:

- a token `aaa_first`, so `/tokens?after=aaa_first` is a later page of the Tokens list;
- a token `copy_xusdc` with the symbol `xUSDC` and the name `Xeris USD Coin`, so its page
  and `/tokens?q=xUSDC` show a copy beside the real xUSDC;
- a finished launch token `lp_zmvmnt_764612` (MVMNT), with its launch contract
  `zmvmnt_764612` and its pool `lp_zmvmnt_764612_xrs_pool` (MVMNT and XRS);
- more than 25 pools, so `/pools` has a pager;
- a finished launch token `lp_zbig_aaaaaa` (BIG) with its pool `lp_zbig_aaaaaa_xrs_pool`, many
  holders, movements and trades;
- the maker wallet `GeTRV7R78XAptvQzN1a54Lz5ZEhbjubJVJtePjHhxpB5` (it made `lp_zbig_aaaaaa`,
  `lp_zmvmnt_764612` and many more) and the wallet
  `13XeyKzfPpQjxPnhcP3JKbTLjFE8JCuoNYdX1La5aF4z`, which holds more than 1,000 tokens.

In the archive (`ready`), the same tokens have creation slots, moves that add up to their
supply and leave the node's holders, pool histories that end on the node's reserves, 101 maker
wallets (the one behind `lp_zbig_aaaaaa`, `lp_zmvmnt_764612` and `lp_zopen_bbbbbb` has made
many more), and
tokens kept the way the real archive keeps them: an ID with a space or another unusual
printable character (`odd id 7`, `xeris_usdb~squat`) is marked `odd_id` and never has moves,
one with a letter outside ASCII is not kept, and each copy of xUSDC keeps its own symbol.
The history Function refuses any answer that holds an `odd_id` row today, so a search that
reaches one (`/tokens?q=BIG` finds ``lp_zbig_aaaaa`x``) or the last pages of "Newest first"
are unavailable on the stand-in, as they would be on the real archive. Start the stand-in with
`SCALE_ODD_IDS=off` to leave those tokens out of the archive while looking at the pages.

Once the real Mainnet lists more than 25 pools, add a later page of Pools with
`--pages` (`/pools?after=<the 25th pool's ID>`), or move it into the Mainnet list.
To look at one page only, pass it with `--pages`.

## How a load works

Loads are strictly one at a time in one browser, page by page, so the preview's
cache (`PREVIEW_CACHE_SECONDS`) serves most reads and the public node is not burst. Each load gets
a fresh browser profile with the theme (and currency and language, if given) saved
before any page script runs; the browser's own light/dark preference matches the
theme, and widths of 480 and below behave as a touch phone. The tool waits for the
page to load, the network to go quiet (nothing requested or awaited for half a
second), the explorer to finish starting and every "Loading…" message to go away,
then the settle delay. It sets `<html data-theme>` once more, runs the checks, takes
the screenshot and finally presses Tab for the focus check. Apart from that
attribute the page is only read, never changed.

If the data proxy answered 429 or 5xx before the checks ran, the page may be showing
less than usual, so the load is repeated once after five seconds. An address that
is still busy on the second try is not retried again in that run.

## Checks

Every finding has a level. `fail` makes the run exit 1. `warn` needs a person to
look. `info` is context. Repeats are grouped: one finding per element path (and
colour pair), with a `count`, one example `locator` you can paste into
`document.querySelector`, and a text sample.

| Check | Fails when | Notes |
| --- | --- | --- |
| `load` | the page answers 4xx/5xx, crashes, or is still loading after 15s | `warn` when the saved theme was not the one the page came up in |
| `errors` | an uncaught script error, a `console.error`, a failed request or a 4xx/5xx answer | A 404 for an optional experience module (`/money.mjs`, `/footer.mjs` …) is `info`; requests the page itself abandoned are `info`. `upstream` = the node behind the data proxy was busy |
| `overflow` | the document is wider than the viewport | Lists the outermost elements sticking out and by how many px |
| `clipped` | text is cut by a box that hides overflow (`cut`), pushed wholly out of sight sideways (`hidden`), runs out of its own box (`spill`), runs past a page edge that hides overflow (`page edge`), is squeezed into a column so narrow that an ordinary word breaks over three or more lines (`squeezed`), or a placeholder or select value does not fit | Scroll containers are never reported. A placeholder shortened with an ellipsis is `warn`. With `text-overflow: ellipsis`: a long unbroken identifier is `info`, other text is `warn` when a `title`/`aria-label` nearby carries the full text and `fail` otherwise. A word broken once is `warn`. `box` (`info`) is a box that overflows without cutting visible text, usually decoration |
| `contrast` | text is below 4.5:1, or below 3:1 for large text (24px and up, or 18.66px and up in bold) | Every visible text node, form value and placeholder. The background is found by compositing every translucent ancestor background, pseudo-element backdrop and `opacity` group down to an opaque colour. A plain gradient is treated as the range of its stops: a failure is reported only when the text fails against the whole range |
| `contrast-unknown` | never (`warn`) | Text over a picture, a blend mode, a colour filter, or a gradient where it passes in some places and not others (`range` gives the best and worst case). Nothing is guessed |
| `names` | a link, button or other control has no accessible name | Name = `aria-labelledby`, `aria-label`, text content, image `alt`, `title` |
| `alt` | an `<img>` has no `alt` attribute (empty `alt=""` is fine), or a `role="img"` has no name | |
| `labels` | an input, select or textarea has no `<label>`, `aria-label`, `aria-labelledby` or `title` | A placeholder is a hint, not a label |
| `targets` | phone widths only: a control is smaller than 40×40 CSS px | The label of a checkbox and a positioned pseudo-element count toward the size. A link inside a sentence is `info` |
| `focus` | one of the first elements reached with Tab shows no outline or box-shadow change on itself or its two nearest ancestors | `warn` when only border, background or text changes, or when the ring is under 3:1 against what is behind it |
| `keyboard` | never (`warn`) | Something with a pointer cursor that is not a link, button or other focusable control: mouse only |
| `leftovers` | visible text, a `title`, `aria-label`, `alt`, placeholder or the page title contains `NaN`, `undefined`, `null`, `Infinity`, `[object`, `N/A`, `Invalid Date`, or a currency sign with no amount beside it | Inside `pre`/`code` (raw data views) these are `info`. `$XRS` is a ticker; `R$ 5` and `5 €` are amounts |
| `notices` | never (`info`) | What the page itself says is wrong (`role="alert"`, the data notice) |

Disabled controls, text hidden from view (including screen-reader-only text) and
invisible text are skipped.

## Output

`<out>/report.json`, rewritten after every page so a stopped run still leaves a
report (`complete: false`):

- `totals`: loads, loads with failures, findings per level and check, distinct findings.
- `summary`: each distinct finding once, with the pages, themes and widths it was
  seen at and one example load. Start here.
- `results`: one entry per load in page, theme, width order: `counts`, `findings`
  (sorted by check, level, severity, path), `stats` (including `closestPasses`, the
  five text colours that pass contrast with the least to spare) and `screenshot`.

The console prints one line per load as it finishes, then totals per check, the
tightest contrast pass of the run and the worst offenders. Screenshots are written
as each load finishes, so the first ones can be opened while the run continues.

## Limits

- The background is worked out from the element's ancestors. Something positioned
  over or under the text from elsewhere in the document is not seen; check the
  screenshot when in doubt.
- Text drawn by pseudo-element `content`, canvas or images is not read.
- Hover, open menus and dialogs are not exercised: the page is checked as it loads.
- Accessible names follow the common cases of the specification, not all of it.

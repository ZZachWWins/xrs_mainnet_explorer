# Xeris network explorer

A public, read-only block explorer for the Xeris L1, prepared for `ZZachWWins/xrs_mainnet_explorer` and Netlify. **The explorer opens on Mainnet.** Testnet is chosen in the footer of every page. The site never signs, builds or sends transactions.

© Xeris Technologies LLC

## Security status

**Security audited.** Application security review completed. Built on the CertiK-audited Xeris L1 core. CertiK coverage applies to the protocol modules and code versions identified in its published reports; application code is reviewed and maintained separately.

This repository contains no signing keys, live journal, operator service secrets or node consensus changes.

## What a visitor gets

- **Wallet pages with complete, timed history.** On Mainnet, `/account/<address>` walks the verified history archive (every transaction since block 1) and adds live-node rows newer than the archive tip, without duplicates. Every row shows its age and its full local date with a named time zone. The list refreshes itself. Balances do not wait for history.
- **Value in the reader's currency.** Every XRS amount is shown with what it is worth. The XRS price comes from the on-chain XRS/xUSDC pool (pool `xrs-xusdc-mainnet-v1`, read from the Mainnet `/market/supply` feed), with 1 xUSDC shown as $1. Other currencies convert that dollar value with a public reference rate. There are 48 currencies (45 national currencies plus BTC, ETH and SOL), switched live without a reload. Testnet has no price, so no value is shown there.
- **Day and night themes.** In Auto, the theme follows local sunrise and sunset, worked out from the device clock and time zone alone (no location request). Readers can also pick Light or Dark. The choice is saved in the browser.
- **14 languages.** English, Spanish, Portuguese, French, German, Italian, Turkish, Russian, Chinese (Simplified), Japanese, Korean, Hindi, Indonesian and Vietnamese. On a first visit the page opens in the language the reader's browser is set to, and a choice made in the explorer is remembered. Addresses and hashes are never translated.
- **Numbers the reader's way.** Amounts, counts and block numbers are grouped and punctuated as the reader's language and region write them (`28.853.866,04` in German, `2,88,53,866.04` in Indian English and Hindi), and short figures use that language's own words (`201,89 Mio.`). Every digit is kept; nothing is rounded by being shown. Downloads, copied values and links keep one exact form.
- **Wallet charts.** Beside a wallet's transaction list, a Charts view shows its balance over time, XRS in and out per day, the wallets it receives from and sends to most, and a calendar of the days it was active. The charts use the wallet's newest 1,000 transactions, or its newest 300 while archive rows carry no block time (see Operations), and say so when a history is longer.
- **Tokens at any number of tokens.** Every token page reads one page of 25 or its own record, never the whole list, so it opens as fast with 2 tokens as with a million.
  - `/tokens` opens with **Tokens on the Xeris list**: the network's own tokens (xUSDC and Wrapped XRS) and any project token the owner has checked (see [Xeris list](#xeris-list)), then **All tokens** in order of token ID, 25 to a page, with "Lifetime tokens created". Its form finds a token by name, symbol or ID (`/tokens?q=…`); a full token ID opens that token straight away. `/tokens?show=list` lists the whole Xeris list with the date each entry was added. A later page (`/tokens?after=…`) can be shared and reloaded.
  - `/token/<id>` says first what the token is and who controls it: the Xeris list row, total supply and its limit in whole tokens, decimals, the block it was made in, which wallet or launch contract holds the right to issue more, and a plain summary sentence. Then its launch (who started it, raised so far, the goal, what is left, and whether it has moved to a pool), its price in a pool beside how much that pool holds, the pools found for it, and its holders 25 to a page.
  - Amounts read "12.5 MVMNT" in every list and sentence; raw units are only the fallback when a token's symbol or decimals cannot be read.
  - A token whose symbol copies a network token ("xUSDC", "XRS2", "USDC") or whose name is one ("Wrapped XRS"), and a token whose name uses the words of a Xeris mark, is named as such: its ID shows after its symbol, its page names the real token, and it never gets a money value. The mark itself ("Made by the Xeris network", "Checked by Xeris") sits in its own column and fact row, where a token's own text can never appear.
  - Nothing is guessed: a figure that cannot be read is "—", a pool list that may be incomplete is headed "Pools found" and "No price found.", and no token is called safe, risky, verified or trending.
- **Pools and contracts.** `/pools` keeps the XRS / xUSDC price pool's card and lists every pool 25 to a page with its pair, its price, what it holds and its fee. A pool's page shows the XRS price over time (7, 30 or 90 days, or all of it) for the price pool, and a table of every change to what the pool holds, each linked to its transaction. `/contracts` lists the programs stored on the chain, 25 to a page, with their kind and owner in plain words.
- **Validators.** `/validators` lists every validator with its stake, its share of the stake, its lifetime blocks proposed and its latest block. Each validator has its own page: the same figures, a timeline of the blocks it produced among the newest 1,000, a table of its latest blocks, and blocks per day once the archive publishes its daily summary (see [History archive](#history-archive)). The node reports only a validator's address, stake and blocks proposed, so nothing else is claimed about it.
- **Wallets and a watchlist.** `/balances` lists every wallet with its XRS balance and its value, largest first, 25 to a page; Balance and First recorded can be sorted from their headings. A wallet page has a Watch button, and `/watchlist` (the "Watching" choice on the Wallets page) lists the wallets a reader follows with their live balance and value. The watchlist is kept in that reader's browser only, one list per network, at most 100 wallets; there is no account and nothing is sent anywhere. An address that is mistyped, cut off or not an address gets one plain "No wallet found" page with what to check.
- **Blocks and transactions.** The Transactions and Blocks lists, one transaction and one block share one page design: a title that names the page or the record, the full identifier with a copy button, one plain sentence saying what happened or when the block was produced, and the facts below it. A block or transaction too new for the archive is read from the live node and drawn on the same page, so the newest records look like every other. The Blocks list pages First, Previous, Next and Last like Transactions; its last pages are read block by block. On phones each row becomes a short card.
- **Pages that name themselves.** The browser tab names the page ("Transactions", "Block 186,363", "Wallet 8TfDYQ…gAr8Tj") ahead of the site's name, in the reader's language, so tabs, bookmarks and history entries can be told apart.
- **Lifetime counts.** A count that covers the whole life of the chain, a wallet or a validator says so: "Lifetime transactions" with "On Xeris Mainnet Beta" under it, "Lifetime blocks proposed".
- **Network page.** Live figures and charts of how the chain is running: block time, blocks produced by each validator, transactions per day, validators and supply.
- **Plain-language transactions.** Each transaction is described in one plain sentence, built only from what its record states.
- **Help for terms.** A small "?" beside a word such as block, slot, fee, liquidity, stake or total supply opens a short, plain explanation. There are about 95 of them, on every page, in every language, all written in `src/glossary.mjs`.
- **Name tags.** Validators, pools (from the first page of pools) and the system program are named from lists the node publishes; no page reads the token list for a tag. Any other address is named only if the owner lists it in the names directory (see [Names directory](#names-directory)); the explorer never guesses a name or an owner.
- **Guided search.** The header search recognises the shape of what was typed (block number, address, signature, hash, pasted explorer link) and says where it will go. It never queries the network to guess.
- **Link previews.** A link to any page, shared in a chat app or a social network or shown in search results, names what it points to ("Wallet 8TfDYQe6…Ar8Tj", "Block 186,363") with a one-line description and the explorer's card picture. See [Link previews](#link-previews).
- **Footer.** Currency, language and appearance settings, the Mainnet/Testnet switch, the explorer's sections, and links to the DEX, the Launchpad and the company site. The top bar repeats the currency and language controls; the appearance choice is in the footer only.

## Where the code lives

| Feature | Files |
| --- | --- |
| Network choice and checkpoints | `src/network.mjs` (`DEFAULT_NETWORK`), `src/bootstrap.mjs` |
| Live data and the server proxy | `src/explorer-api.mjs`, `src/proxy.mjs`, `netlify/functions/explorer.mjs` |
| Transaction lists and times | `src/activity.mjs`, `src/chain-time.mjs`, `src/history-client.mjs`, `src/history-views.mjs` |
| Currencies and values | `src/currencies.mjs`, `src/money.mjs`, `src/money-views.mjs`, `src/rates.mjs`, `netlify/functions/rates.mjs` |
| XRS price history | `netlify/functions/market-record.mjs`, `netlify/functions/market-history.mjs`, `src/market-samples.mjs`, `src/price-history.mjs`, `data/price-seed.json`, `scripts/build-price-seed.mjs` |
| Themes | `src/theme-core.js` (runs before first paint), `src/theme.mjs` |
| Languages | `src/languages.mjs`, `src/i18n.mjs`, `locales/` |
| Numbers in the reader's writing | `src/numbers.mjs` (the writer), `ui_numbers.py` with `ui_numbers.json` (where the compiled views draw through it) |
| Charts | `src/charts.mjs` (the chart kit), `src/styles/80-charts.css` |
| Network page | `src/telemetry.mjs` (what is read and how often), `src/network-views.mjs`, `src/styles/81-network.css` |
| Wallet charts | `src/wallet-insights.mjs` (the statistics), `src/wallet-views.mjs`, `src/styles/82-wallet-charts.css` |
| Shared page headings | `src/page-kit.mjs` (page title, record title with back link and copy button), `src/styles/26-page-kit.css` |
| Tokens, pools and contracts | `src/token-views.mjs` (the Tokens list, search and one token), `src/market-views.mjs` (pools and contracts), `src/styles/84-market.css` |
| Token reads, amounts and prices | `src/token-ids.mjs` (IDs and list cursors), `src/explorer-api.mjs` (one page or one record per read), `src/token-amounts.mjs` ("12.5 MVMNT"), `src/token-value.mjs` (which pool prices a token, and how) |
| The Xeris list and copies of network tokens | `data/verified-tokens.json` (checked by `build.py` and written into the published `verified-tokens.mjs`), `src/verified-tokens.mjs`, `src/token-fold.mjs` with `services/history-index/token_fold.json` (how names are compared) |
| Validators | `src/validator-views.mjs`, `src/styles/85-validators.css` |
| Wallets list and watchlist | `src/wallets-views.mjs`, `src/watchlist.mjs` (the store, in the reader's browser), `src/styles/86-wallets.css`; the wallet page itself is patched in `ui_money.py` and `ui_reliability.py` |
| Every Mainnet wallet (the shared list) | `src/accounts-snapshot.mjs` (built on the server), `netlify/functions/accounts.mjs`, `validateAccountsSnapshot` in `src/accounts.mjs` and `accountsSnapshot()` in `src/explorer-api.mjs` (read in the browser) |
| Transaction sentences | `src/plain.mjs` |
| Help for terms | `src/glossary.mjs` |
| Name tags and the names directory | `src/labels.mjs`, `data/names.json` (checked and published by `build.py`) |
| Header, search and browser tab names | `src/navigation.mjs` |
| Typefaces | `static/fonts/` (Inter and Plus Jakarta Sans, one file per script: Latin, Latin Extended, Vietnamese, Cyrillic, Greek; with their licences), published as `/fonts/`. `test/fonts-coverage.test.mjs` checks they cover what the explorer writes. Chinese, Japanese, Korean and Hindi use the reader's own system font. |
| Footer and outside links | `src/footer.mjs`, `src/site-links.mjs` |
| Link previews | `src/link-preview.mjs`, `netlify/edge-functions/link-preview.js`, `scripts/og-card.html`, `scripts/build-og-card.mjs`, `static/og.png` |
| Loading, recovery and view reads | `src/view-loaders.mjs`, `src/connection-recovery.mjs` |

The links to the DEX (`https://dex.xerisweb.com`), Launchpad (`https://launchpad.xerisweb.com`) and company site (`https://xerisweb.com`) are set only in `src/site-links.mjs`. Only https links to those hosts are rendered.

## Networks

The network a visitor lands on is the `DEFAULT_NETWORK` constant in `src/network.mjs`, set to `mainnet`. To change it, edit that constant, rebuild, test and redeploy.

- Deep links use `?network=mainnet` or `?network=testnet`. Internal links, history navigation and copied links keep the network.
- The footer switch reloads the page, which clears all in-memory state and requests.
- The network choice is not saved in the browser. A visit without `?network=` always opens on Mainnet.

What the browser does save: the reader's theme, currency and language, the last good exchange rates (always marked as old when reused), and public, unchangeable chain data (verified pages for outage recovery, archive pages and settled block times). Every storage read and write is optional; private browsing works without it.

## How it is built

The supplied UI was a compiled Vite deployment without its editable React source. `vendor/` keeps the supplied JS, CSS and images byte for byte. It is **not presented as recovered original source**. Original license notices remain inside the vendor bundle.

`python3 build.py` writes `dist/`:

1. Copies the vendor bundle and replaces its data layer with `src/explorer-api.mjs`.
2. Applies asserted patches to the compiled views, in this order: base repairs in `build.py`, then `ui_reliability.py`, then `ui_money.py` (values in the reader's currency, help marks, name tags), `ui_home.py` (the overview page), `ui_text.py` (headings that translate as one sentence) and `ui_numbers.py` (every figure the compiled views draw goes through the number writer; its replacement table is `ui_numbers.json`). Every patch checks that its anchor occurs exactly once, so a changed bundle stops the build with a named error instead of silently skipping a fix.
3. Copies the maintained modules from `src/`. The core modules are always loaded by `src/bootstrap.mjs`. Page modules (the Network page, the wallet charts, tokens and pools, validators, the wallets list) are published too but loaded only when their page or tab is opened; if one cannot load, the compiled page it replaces, or the plain transaction list, is shown instead.
4. Copies the optional experience layer. `src/experience.mjs` loads money, themes, languages, help, name tags and the footer one by one. The explorer works without any of them; a missing or failed module only removes its own feature.
5. Concatenates `src/styles/*.css` in file-name order into `dist/experience.css`. `00-tokens.css` comes first, so both themes share one palette; `90-shape.css` must stay last. `src/explorer.css` is published as its own file.
6. Copies `locales/*.json` (except `source.json`, which is a build input only).
7. Publishes `static/og.png` as `/og.png` (the link-preview picture), the typefaces in `static/fonts/` as `/fonts/` (the page asks no other company for its fonts) and the checked names directory as `/names.json`, and writes `/robots.txt`, which lets every crawler read every page.
8. Writes `dist/index.html` and `dist/build-manifest.json`, which records SHA-256 hashes of the source UI, the patched UI and every built file.

`dist/` is committed. Rebuild and commit it with every source change.

## Working on it

Requirements: Node 22.12 or later and Python 3. The build, preview and tests need no accounts, keys, database or secret environment variables. Netlify installs the one pinned dependency (`@netlify/blobs` 11.1.11) for the history Functions; to install it locally:

```bash
npm ci --ignore-scripts
```

Build and test:

```bash
python3 build.py
npm test
```

`npm test` runs `node --test test/*.test.mjs services/history-index/*.test.mjs`. Tests use synthetic public responses only and never contact a node or need the network, and they do not depend on the machine's language or time zone. `test/committed-dist.test.mjs` builds into a temporary folder and compares it, file by file, with the committed `dist/`; if it names a file, run `python3 build.py` and commit `dist/`. Netlify runs the same suite before every build (see [Deployment](#deployment)).

Preview:

```bash
npm run dev
```

This runs `preview.mjs`, which serves `dist/` at `http://127.0.0.1:8770` with the same fixed read-only proxy as the deployed site, plus the rates, history, price history and accounts routes at their `/.netlify/functions/…` addresses (the accounts list lives in memory there, built from the same public sources at the same pace). It answers page addresses by the `[[redirects]]` page rules in `netlify.toml`, as the host does: a published file is served as itself, a real page address gets the page with 200 and anything else gets it with 404. It reads `dist/` fresh, so rebuild and reload. The preview proxies the public node, which rate-limits bursts. To avoid repeating reads while you work, let the preview remember successful reads for a while (0 to 3600 seconds; the network checkpoint is always read live):

```bash
PREVIEW_CACHE_SECONDS=120 npm run dev
```

Load one page at a time against the public node.

The preview listens on port 8770. To run a second one beside it, set `PORT`, for example `PORT=8771 npm run dev`.

### Design rules

`test/shape.test.mjs` enforces the shape rules on `src/explorer.css` and every file in `src/styles/`:

- Controls (fields, buttons, chips, tags) have small corners, taken from `--x-radius-small` and `--x-radius`.
- Content boxes (cards, panels, the overview figures) are rounded boxes, using `--x-radius-card`.
- No pill shapes. Only true circles (icons, spinners) may be fully round. Pill-shaped chips in the compiled bundle are squared off in `90-shape.css`.
- No status dots and no box drawn around a one-word label. A status is a word and a color.

### Text and languages

Every string a reader can see is listed in `locales/source.json`, which is also the lookup key for every translation. Regenerate it after any UI change:

```bash
python3 build.py
node scripts/extract-strings.mjs
node scripts/extract-strings.mjs --strict
```

`--strict` exits 1 when anything needs attention (text built at run time with no pattern, config entries that match nothing). Hand-maintained inputs live only in `scripts/strings.config.json`. Run `node scripts/extract-strings.mjs --help` for every option.

To check that everything the running preview shows is covered (needs Playwright installed globally):

```bash
NODE_PATH=$(npm root -g) node scripts/extract-strings.mjs --crawl
```

To update a language, see what its catalog is missing or no longer needs, then edit `locales/<code>.json`:

```bash
node scripts/extract-strings.mjs --check locales/es.json
```

To add a language:

1. Add it to `LANGUAGES` in `src/languages.mjs` (code, English name, native name, default locale).
2. Create its catalog: `node scripts/extract-strings.mjs --stub <code> > locales/<code>.json`, then translate every entry.
3. Update the expected list in `test/i18n.test.mjs`.
4. Run `node scripts/extract-strings.mjs --check locales/<code>.json`, `python3 build.py` and `npm test`.

### Whole-site check

`scripts/qa-matrix.mjs` loads every page in both themes at three widths in a real browser, one load at a time, and reports script errors, overflow, cut-off text, low contrast, unnamed or unreachable controls, and broken money or time text. It needs the preview running. `scripts/qa-matrix.md` explains every check and option.

```bash
NODE_PATH=$(npm root -g) node scripts/qa-matrix.mjs --shots
NODE_PATH=$(npm root -g) node scripts/qa-matrix.mjs --network testnet --lang ja --currency EUR
```

## Deployment

Netlify imports this repository with the committed `netlify.toml`: build `python3 build.py && npm test`, publish `dist`, functions `netlify/functions`, Node 24. The site is built and the test suite then runs against that build, in about ten seconds, with nothing but the build image's Node and Python 3 and the dependency Netlify installs; if any test fails, the build fails and the previous deploy stays live. The deploy log shows the failing test. Deploy the **repository**, including its Functions; uploading only `dist` leaves out the API proxy, the rates source and the history archive.

| Route | Function | Purpose |
| --- | --- | --- |
| `/networks/<network>/…` | `explorer.mjs` | Read-only proxy to the selected network's node |
| `/.netlify/functions/rates` | `rates.mjs` | Exchange rates from one fixed public source |
| `/.netlify/functions/history/…` | `history.mjs` | Mainnet history archive |
| `/.netlify/functions/history-snapshot/…` | `history-snapshot.mjs` | Direct read of the stored Mainnet snapshot; `503` once its newest block is more than a day old |
| (deploy event) | `archive-publish.mjs` | Publishes the reviewed archive snapshot after a production deploy |
| (every five minutes) | `market-record.mjs` | Records the XRS price into Blobs |
| `/.netlify/functions/market-history?range=7d\|30d\|90d\|all` | `market-history.mjs` | The XRS price over time |
| `/.netlify/functions/accounts` | `accounts.mjs` | Every Mainnet wallet with its balance, for the Wallets list and the watchlist (see [Every wallet](#every-wallet-mainnet)) |

One Edge Function, `netlify/edge-functions/link-preview.js`, is declared in `netlify.toml` for the page addresses only (see [Link previews](#link-previews)).

Page addresses: `netlify.toml` lists every route the explorer draws (`/`, the list pages, `/account/*`, `/tx/*`, `/block/*`, `/token/*`, `/contract/*`, `/validator/*`, `/watchlist`, `/history` and `/history/*`) as rewrites to `index.html` with status 200. Every other address that is not a published file gets the same page with status **404**, so the explorer shows its own "not found" view while crawlers, browsers and monitors see a missing page as missing: `/robots.txt` is the real file, and a mistyped address, a missing script or catalog and `/api/…` answer 404. None of these rules is forced, so anything the build publishes is always served as itself. A new route in the explorer needs its own line there; `test/host-routes.test.mjs` fails until it has one. To check after a deploy:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://explorer.xerisweb.com/tokens        # 200
curl -s -o /dev/null -w '%{http_code}\n' https://explorer.xerisweb.com/no-such-page  # 404
curl -s https://explorer.xerisweb.com/robots.txt                                    # User-agent: *
```

## Link previews

Crawlers from chat apps, social networks and search engines do not run the page's scripts, so they read only the head of `index.html`.

- **Defaults.** `build.py` writes a full set of tags into every page: the title and description, `og:site_name`, `og:type`, `og:title`, `og:description`, `og:image` (`https://explorer.xerisweb.com/og.png`, 1200 by 630, with alt text), `twitter:card` (`summary_large_image`) and `theme-color`. The site's public address is the `SITE_ORIGIN` constant in `src/link-preview.mjs`; `build.py` reads it from there.
- **Per page.** On Netlify, the Edge Function `link-preview` rewrites only the title, description, `og:title`, `og:description` and `og:url` for each page address, taken from the address alone: "Wallet 8TfDYQe6…Ar8Tj · Xeris Explorer" with "Balance, transactions and charts for this wallet on Xeris Mainnet Beta.", "Transaction …", "Block 186,363", "Token xeris_usdc", one line for each list page and the Network page, and "on Testnet" for `?network=testnet`. It never reads the node or the archive. An address that does not validate keeps the defaults. Any error, any answer that is not a 200 HTML page, and any page over 64 KB is passed on unchanged. A crawler that asks for only part of the page with a `Range` header (Facebook's does) is sent the whole page, so it still sees the preview. It sets no cookie and changes no caching or security header. All the logic is in `src/link-preview.mjs` (`previewFor`, `rewriteHead`), which `test/link-preview.test.mjs` covers, and the local preview uses the same code, so `curl http://127.0.0.1:8770/account/<address> | head -30` shows the result.
- **The picture.** `static/og.png` is drawn from `scripts/og-card.html` (the site's logo, colors and typefaces). To change it, edit that page, then run the following and rebuild:

```bash
NODE_PATH=$(npm root -g) node scripts/build-og-card.mjs
python3 build.py
```

The script needs Playwright. It draws with the site's own typefaces in `static/fonts/`, so it needs no network, and it writes nothing unless the fonts and logo loaded and everything fits.

To check a preview after deploying:

```bash
curl -s https://explorer.xerisweb.com/block/186363 | grep -E 'og:|<title|description'
```

Then paste a page address into the **Sharing Debugger** that Facebook offers (it also refreshes Facebook's stored copy) and the **Card Validator** that X offers (X now shows the card itself only in the post composer). Chat apps keep their own copy of a preview for a while, so a changed preview can take time to show there.

## Data boundaries

Live browser reads use same-origin `/networks/<network>/…`; Mainnet archive reads, the list of every Mainnet wallet and exchange rates ask their functions at their own same-origin addresses (`/.netlify/functions/history/…`, `/.netlify/functions/accounts` and `/.netlify/functions/rates`), which the host always serves; there are no shorter `/api/…` addresses (they answer 404). The site's Content Security Policy allows connections, scripts, styles and fonts from its own origin only; the two typefaces are served from `/fonts/`, so opening the explorer asks no other company for anything.

The live Function and the local preview use the same fixed route validator in `src/proxy.mjs`. They permit only bounded explorer GET routes and an explicit read-only RPC method list. They reject write methods, unknown networks, arbitrary upstream URLs, excessive pagination and redirects, and they do not forward browser credentials. Every response tells the browser `Cache-Control: no-store` and carries an explicit network header; a few hot first-page reads may be shared by Netlify's CDN for a few seconds (see Operations). Failed reads never fall back to another chain or fabricate an empty successful response.

Before loading the interface, each network must match its independently checked slot 27201 checkpoint. Mainnet's live node window has aged past that slot, so the same-origin `/networks/mainnet/identity/checkpoint` route reads only the fixed archived record shown below. The Function requires the upstream `X-Xeris-Network` and `X-Xeris-Chain-Id` headers, `coverage.chain_id`, and the exact pinned slot and hash before returning a minimal identity response. It never accepts a browser-selected archive source.

| Network | Fixed identity source | Checkpoint hash |
| --- | --- | --- |
| Mainnet | `https://explorer-api.xerisweb.com/history/block/27201` | `0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3` |
| Testnet | `http://138.197.116.81:50008/v2/block/slot/27201` | `04a25302888ed7988efe33b427d9409ab6ba8c144cb0993ed515e57bbbef7fc7` |

The Testnet upstream comes from the supplied existing deployment. Browser traffic stays HTTPS when hosted, but the Function-to-Testnet hop is currently HTTP. The supplied `https://rpc.xerisweb.com` did not expose usable explorer REST or JSON-RPC routes during verification. Moving the Testnet upstream behind working HTTPS is a follow-up infrastructure change; this project does not alter servers or DNS. A pinned historic checkpoint prevents accidental network mixing; it is not cryptographic verification of every returned record.

After startup, every detail read is bound to the requested block slot, signature or address, and a wrong network header stops further reads. A temporary transport or rate-limit failure keeps the last verified screen and recovers on its own with bounded backoff; a checkpoint or network mismatch stays stopped.

Other limits that remain explicit:

- Where the Mainnet node does not expose a route, the page says the data is unavailable and never borrows Testnet data. Token metadata and issued supply stay visible when holders are unavailable. Wrapped XRS holders come from the token registry, never from native balance holders.
- **Tokens, pools and contracts are read one page or one record at a time.** A list page reads one page of 25 (`/v2/tokens`, `/v2/pools`, `/v2/contracts` with `limit` and an `after=` cursor) and cuts any longer answer itself. One token is read exactly with `/v2/tokens?limit=1&after=<the ID just below it>` and accepted only when the row's ID is the one asked for, otherwise "not found", never a wrong token. A token page adds its first page of holders, its launch or pool contract (`/v2/contract/<id>`) and a few pool reads, at most 3 at a time, so no read count grows with the number of tokens.
- **Chain text stays chain text.** A token's name, symbol and description are cleaned, cut to a fixed length, shown as plain text in their own untranslated part, never translated and never used to load anything (no images, no links from a description).
- **The Xeris list ships inside the site.** `build.py` checks `data/verified-tokens.json` and writes it into the published `verified-tokens.mjs`, so the browser makes no separate read and the list cannot fail to load. It is also published as `/verified-tokens.json` for anyone to read. Even a build without the file knows the network's two tokens and the words a copy is recognised by.
- **What the token pages take from the archive.** The token pages read the node first and never wait for the archive. Once the archive is redeployed with its token tables (see Operations) and `/history/coverage` lists `tokens`, this same site begins to use them, with no further site update: name search on Mainnet, the Tokens list's orders (most receiving wallets, newest first) and a maker's tokens, creation dates, "Lifetime issued", the whole list of a token's pools, a token's movements, a price chart for every pool, a wallet's tokens on its page, and one archive read that names all the tokens on a page. Until then, and whenever the archive cannot answer, the Tokens list is in order of token ID, name search works on Testnet only (on Mainnet a full token ID still opens the token, and a name gets "Name search is not available right now"), a token's pools are headed "Pools found", a missing price reads "No price found.", and the other parts are left out; the only pool with a price chart is then the XRS / xUSDC pool. While the archive is still counting, each part says so in plain words ("Movements are still being counted", "This wallet's tokens are still being counted.") or shows what the node knows. Nothing on these pages claims a whole list it has not read, and no price or money value is ever taken from the archive's copy of a pool: live reserves always come from the node.
- **What the launch-day pages take from the archive.** Once `/history/coverage` says `"routes": 2` under `tokens.wire`, the same site also shows: a pool's Trades list (`/history/pool/<id>/trades`, 25 a page, each amount worked out by replaying the pool's own rule) with "Prices and trades up to block N." when the list does not reach the node's present; the trades of the last 24 hours and, for a replayed pool, how its price in the pool moved since then, on the pool page and beside a token's price (from the `recent` part of the pool's first prices page, shown only when that count is as of the archive's newest block and within five minutes of the reader's clock); a launch pool's history only when the archive has proven it against the node's own figures for that pool, saying from which block; a token's Activity card (lifetime sends, issued and burned, and the last move that went through); each launch's outcome on a maker's tokens; who started each launch and the oldest-first order in name search; and the list of every token sharing a symbol (`/tokens?symbol=`). A wallet's token values and the watchlist's checks come from the node, never from the archive's copy of a pool. Without `"routes": 2` all of these are left out and the pages are as described above.
- Testnet has no history archive. Its transaction lists come from the live node and cover only what the node keeps. Testnet never contacts the Mainnet archive.
- The Testnet token endpoint ignores pagination and `sort` and returns its whole registry (about 64,000 tokens), larger than Netlify's response limit. Only that fixed endpoint receives a bounded 24 MiB upstream allowance (at most 100,000 rows); `src/legacy-tokens.mjs` keeps exact raw integers, projects core assets plus the newest tokens into a stated 100-record listing, and answers a name search (`q`, at most 25 matches) from the same registry. Exact `token_id` lookups still work for tokens outside the listing. A Testnet registry, pool list or holder list past its limit shows "Too many to list here. Open a token or pool by its ID." instead of an error. All other upstream routes and all browser output stay capped at 4 MiB.
- Circulating supply is read only from the Mainnet `/market/supply` schema-v2 `unlocked_on_chain_v2` feed. A missing or stale feed shows unavailable. Testnet circulating supply is unavailable.
- Raw integers above JavaScript's exact-number range stay strings. Amounts and fees are formatted from exact raw integers, and values in other currencies use exact integer arithmetic, rounded once.
- The inherited swap calculator is left out because its quote route is not available on the public Mainnet endpoint.

## Names directory

You can give a public name to an address you vouch for, such as your exchange, bridge, team or treasury wallets. The name then appears beside that address wherever the explorer shows a name tag: the wallet page, the parties of a transaction, the validators list. The explorer never guesses a name. Names come only from the chain's own lists (validators, pools, the system program) and from this file.

**Where:** `data/names.json`. Edit it by hand. A change goes live with the next deploy: the build checks the file and publishes it as `/names.json`.

```json
{
  "version": 1,
  "names": [
    {"address": "<base58 address>", "name": "Treasury", "kind": "treasury", "note": "Holds the funds the team set aside."}
  ]
}
```

- `address`: a Xeris address (32 bytes in base58). The system program address cannot be used.
- `name`: up to 32 characters: letters (accented ones too), digits, spaces and `. & ' -`. It starts with a letter or a digit and has at least one letter.
- `kind`: one of `team`, `treasury`, `exchange`, `bridge`, `partner`, `other`.
- `note` (optional): one plain sentence of up to 160 characters. It shows when someone hovers over the name.

The build stops and says what is wrong if a rule is broken:

- The file has only `version` (which must be 1) and `names`; an entry has only `address`, `name`, `kind` and `note`; no key appears twice.
- Each address appears once and no two entries share a name, whatever the letter case. At most 2,000 entries.
- A name cannot look like the explorer's own words or like another kind of record: "Validator", "Pool", "System program", "Wallet", "Token", "Xeris" and the like are refused, and so is any name containing a word such as validator, pool, program, system, token, contract, block or transaction.

Hovering over a name shows "Named by Xeris", then the note if there is one, then the address. Where the chain already tags the address (a validator, say), the chain's tag stays and your name is added beside it ("Validator · Xeris Foundation"). The file ships with an empty list. Add only addresses you actually vouch for.

## Xeris list

The Xeris list is the short, public list of tokens at the top of the Tokens page. It marks the network's own tokens "Made by the Xeris network" and the project tokens you have checked "Checked by Xeris". It is also where you hide a token's name. Anyone can copy a token's name or symbol, but no one can copy its ID, so every entry is an ID.

**Where:** `data/verified-tokens.json`. Edit it by hand. A change goes live with the next deploy: the build checks the file, writes it into the site and publishes it as `/verified-tokens.json`. The file ships with the network's two tokens on each network (xUSDC `xeris_usdc` and Wrapped XRS `xrs_native`) and nothing hidden. Leave those four entries as they are; the build refuses any change to them.

**To mark a project token "Checked by Xeris"** (for a new launch, follow [On launch day](#on-launch-day) below, which does these checks for you), first get its ID from the project itself and open `/token/<that ID>` on the explorer to see its symbol, name, decimals and the wallet or contract under "Right to issue more". Then add one line to the network's list, after the two network tokens, with those exact values and today's date:

```json
    "mainnet": [
      {"token_id": "xeris_usdc", …},
      {"token_id": "xrs_native", …},
      {"token_id": "vg_123", "kind": "checked", "symbol": "VG", "name": "Village Green", "decimals": 9, "mint_authority": "vg_launch_7e6d59", "added": "2026-12-01", "note": "Checked with the project's team."}
    ],
```

- `token_id`: the token's ID, 1 to 128 letters, digits, `_` or `-`.
- `kind`: `checked` (only the network's own two tokens are `network`).
- `symbol` (1 to 20 characters) and `name` (1 to 64): exactly as the token's page shows them. The mark shows only while the token still has this symbol, these decimals and this mint authority, so a token that changes any of them loses it until you update the line.
- `decimals`: a whole number from 0 to 18.
- `mint_authority`: the wallet address or contract ID that holds the right to issue more.
- `added`: the date you added it, written like `2026-12-01`.
- `note` (optional): up to 140 characters, shown when someone hovers over the mark.
- Don't forget the comma between two entries.

**To hide a token's name**, symbol and description (for a rude or misleading name), add its ID to the network's `hidden` list with today's date. Its pages then show only its ID and "Name hidden by Xeris":

```json
  "hidden": {"mainnet": [{"token_id": "lp_rude_123456", "added": "2026-12-01"}], "testnet": []}
```

The build stops and names the entry if a rule is broken:

- The file has only `version` (which must be 1), `networks` and `hidden`, each with `mainnet` and `testnet` and no other network; an entry has only the keys above; no key appears twice; the file is at most 64 KB.
- The `network` entries of each network are exactly the network's two tokens as `src/verified-tokens.mjs` writes them.
- No token ID appears twice on one network, and a listed token cannot also be hidden. At most 500 listed and 1,000 hidden tokens per network.
- No two listed tokens have symbols, or names, that read the same once spaces, punctuation, letter case and look-alike letters are set aside ("V G", "Vi11age Green").
- A checked token cannot look like one of the network's own: its symbol cannot be, start with or end with XRS, Xeris, USDC, xUSDC, wXRS, Xeris USD Coin or Wrapped XRS, and its name cannot be one of those, start or end with xUSDC, wXRS, Xeris USD Coin or Wrapped XRS, or start with Xeris USD. A name such as "Xeris Gold" is fine.
- A checked token's symbol and name do not use the words of a Xeris mark ("Checked by Xeris", "Made by the Xeris network", "Verified by Xeris", "Named by Xeris", "Xeris list"), however they are spaced, spelled with look-alike letters or with `$` for S. Otherwise the mark would stand beside a name that says it again.
- A symbol, name or note holds no web address (`Dr.Pepe` counts as one), no line break or hidden character, no space at either end and no two spaces together.
- A date is a real date, written like `2026-12-01`, and not after today. Write the date of your own day: the build goes by UTC and also accepts the day after, so a time zone ahead of UTC never stops it.

Tokens that copy the network's own are found without this file: a token whose symbol is, starts with or ends with one of the words above, or whose name follows the name rule above, shows its ID after its symbol, gets no money value, and its page names the real token. A checked token never makes other tokens look like copies; a token with the same symbol only gets the plain line "The one on the Xeris list is …" in search.

### On launch day

The same day a token is launched, its maker's announcement gives its ID, and the token can be on the list within one deploy. Nothing on the site changes for a token until its line is in `data/verified-tokens.json` and deployed; until then its page says "Not on the Xeris list".

*Once, before the first launch:* keep a clone of the repository with Python 3, Node 22.12 or later and `npm ci` done. Then, in it, run the script on a token that is already listed: `node scripts/list-entry.mjs mainnet xrs_native --maker 4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL`. It must end with `The build would refuse this line: ... the same token ID is already mainnet entry 2` (code 1): that proves the live site answers the script's exact read. If it says `The site at https://explorer.xerisweb.com refused the read ...; it may be older than this script`, the live site is older than this procedure: deploy `main` first and run it again. (`curl -s https://explorer.xerisweb.com/verified-tokens.json` printing JSON is not enough: that file is older than the read the script makes.)

1. **Get the ID.** Your own launch: the Launchpad shows it after launching; it is `lp_` followed by the launch contract's ID. Someone else's: only from the project's own announcement, and only if the project named its launch wallet before launching. Never from a reply, a direct message or a search result.
2. **Check it.** Run `node scripts/list-entry.mjs mainnet <ID> --maker <launch wallet>` (`testnet` for Testnet). It reads the token and its launch contract through the explorer, checks that the token names its launch contract, that the launch contract names this token and was started by the wallet you gave, and that the build accepts the line; then it prints the line. `--date 2026-12-01` sets the date (default: today on your computer); `--origin http://localhost:8770` reads through the preview instead. It ends with code 0 when it printed a line, 1 when it refused (it says why; this includes a live site too old to answer its read), 2 when the network could not be reached (nothing was checked). A token made in the last minute may not be found yet: try again in 30 seconds. To check by hand instead: open `/token/<ID>`; the heading's symbol and name are the announced ones; "Decimals: 9"; "Right to issue more" links launch contract `<C>`, and `<ID>` is `lp_<C>`; the Launch card says "Started by wallet <launch wallet>"; the page shows no notice that it copies a network token or uses the words of a Xeris mark. Then open `/contract/<C>` and see that it is a launch.
3. **Add the line** the script printed at the end of the network's list, as one line, with a comma after the line before it. For example:

   ```json
   {"token_id": "lp_vg_7e6d59", "kind": "checked", "symbol": "VG", "name": "Village Green", "decimals": 9, "mint_authority": "vg_7e6d59", "added": "2026-12-01"}
   ```

   Keep `symbol`, `name`, `decimals` and `mint_authority` exactly as printed (a `\u` in them is how the script writes a character that is not plain ASCII; JSON reads it back as that character). You may add `"note"` (up to 140 characters, no web address), shown when someone hovers over the mark.
4. **Build and test:** `python3 build.py && npm test` (about half a minute). The build stops and names the line it refuses:

   | Refused (the build's message, shortened) | Why |
   | --- | --- |
   | `unknown key 'mint_authoriy'`, `'added' is missing`, `not valid JSON` | a typo would otherwise drop the line without a word |
   | `"decimals" must be a whole number from 0 to 18, got '9'` | write `9`, not `"9"`: the mark compares numbers |
   | `"token_id" must be 1 to 128 letters, digits, _ or -` | only such IDs can be read exactly and linked |
   | `the symbol 'USD' reads as money` | a listed token is named without its ID, so it must not pass for money |
   | `would make it a copy of a network token` (symbol `XRS2`, name `Xeris USD Gold`) | the words of xUSDC, wXRS and XRS stay theirs |
   | `uses the words of a Xeris mark` | the mark's own words cannot appear in a listed name |
   | `looks like a web address`, `space at one end`, `hidden character` | such text cannot be shown beside the mark |
   | `reads the same as the symbol of mainnet entry 3` | two listed tokens must never be told apart only by their ID |
   | `this token is on the Xeris list ..., so it cannot be hidden` | one token, one state |
   | `"added" is 2026-12-05, which is after today` | dates are facts (the day after today in UTC is allowed) |
   | `only xeris_usdc and xrs_native are the network's own tokens` | `kind` is `"checked"` for every project token |
5. **Look at it:** `npm run dev`, then open `http://localhost:8770/token/<ID>`: the Xeris list row says "Checked by Xeris". Then `/tokens` (it is under "Tokens on the Xeris list"), `/tokens?show=list` (with today's date) and `/tokens?q=<symbol>` (listed first). If the page says "Not on the Xeris list", the line's symbol, decimals or mint authority differ from the chain: fix them.
6. **Publish:** commit `data/verified-tokens.json` with what the build changed in `dist/` (`verified-tokens.json`, `verified-tokens.mjs` and `build-manifest.json`; `git status` shows them) and get it onto `main`. A pull request also gives a Netlify deploy preview.
7. **Confirm it is live:** once the Netlify deploy log says "Published", `curl -s https://explorer.xerisweb.com/verified-tokens.json | grep -c '"<ID>"'` prints 1, and `/token/<ID>` shows "Checked by Xeris".

**How long it takes to reach visitors.** The build and tests take about half a minute; on Netlify add the queue, the build image's start, `npm ci` and the upload of the Functions and the edge function (the deploy log shows the real time after the first one). Publishing replaces everything the CDN holds, and pages and modules are served with `Cache-Control: no-cache` and an ETag, so every page loaded after "Published" has the new list. A tab that was already open keeps the old list until it is reloaded. Nothing else holds it back: the archive, the 30-second sharing of token reads and the link previews (which use the built list) all follow the deploy. Chat apps keep the preview they already made for a shared link.

**Taking an entry off.** Delete its line (for a rude or misleading name, also add `{"token_id": ..., "added": ...}` to `hidden` in the same edit; the build refuses a token that is both listed and hidden), then steps 4 to 7, with the same timing. Faster, in an emergency: in Netlify, Deploys, the previous deploy, "Publish deploy" (no build; it takes seconds). Netlify then stops publishing new deploys on its own until you turn that back on, so fix the file on `main` and turn it back on. After the archive has been redeployed with stage 4, publish only a deploy at stage 4 or later: an older site refuses the archive's new fields and loses its token lists and token records (see "Order of the site and archive deploys" under [Operations](#operations)). Without any action, a listed token that changes its symbol, decimals or mint authority loses the mark on its page within 30 seconds.

## History archive

The Mainnet history comes from the cloud archive service in `services/history-index/` (see its `README.md` and `CLOUD-OPERATIONS.txt`), served at `https://explorer-api.xerisweb.com/history`.

`netlify/functions/history.mjs` reads that service first. If it is unreachable, the Function falls back to the stored snapshot in the Netlify Blobs store `xeris-explorer-history` (chain `xeris-mainnet-v4`). The snapshot is older than the cloud archive, so it can confirm that a record exists but never that one is missing, and it answers only while its newest block is at most a day old. A page that started in one source keeps that source. A busy archive's requested wait is passed on as `Retry-After`. If neither source answers, the page says so and offers a retry; it never shows an empty history.

`netlify/functions/archive-publish.mjs` publishes the reviewed snapshot fixed in its `INITIAL_ARCHIVE` constant into Blobs after a production deploy of `main`. Changing that snapshot is a source change. Netlify provides the Blobs context automatically; no token belongs in the browser bundle or the repository.

The local preview reads the same cloud archive but has no Blobs store, so it has no snapshot fallback.

Archive service tests, from the repository root:

```bash
python3 -m unittest discover -s services/history-index -p 'test_*.py'
node --test services/history-index/*.test.mjs
```

## XRS price history

The node reports only the current XRS price, the spot price of the XRS/xUSDC pool (`price_quote_raw_numerator / price_xrs_raw_denominator` on `/market/supply`, which is exactly `reserve_b / reserve_a`). It keeps no history, so the explorer keeps its own. The price changes only when someone swaps or changes the pool's liquidity, so the history is a short list of steps.

**The past** is `data/price-seed.json`: every change from the pool's creation (slot 27201) to when the file was built, rebuilt from the archive by replaying the pool's deployment, swaps and deposits (constant product, 0.30% taken from the input, amounts rounded down). The replay lands on the node's reserves to the unit, and the file records the reserves it was checked against. To rebuild it, start the preview (`npm run dev`) and run `node scripts/build-price-seed.mjs`. It reads the archive through the preview, one request a second, and writes nothing unless the replay ends on the reserves the node reports at that moment.

**The present** is recorded by `netlify/functions/market-record.mjs`, a scheduled function that runs every five minutes (its schedule is in the file). Each run reads `/market/supply` and `/v2/pools` from the Mainnet node through the same proxy code as the browser, checks them with the same rules as the page's price, and stores one sample only when the price or reserves changed, plus one heartbeat in each UTC hour, so that a gap of more than an hour means the recorder was not running. A sample holds the time the node gave, the block slot and hash, the price, both reserves, the pool's shares and fee, and the circulating supply and market cap when they check out. Samples go to the Netlify Blobs store `xeris-explorer-market`, one document per UTC month at `chains/xeris-mainnet-v4/price/<YYYY-MM>.json` (at most 9,000 samples or 4 MiB), written with compare-and-swap so two runs never lose each other's sample. A run never throws and never stores a sample that fails a check; it logs one line, such as `market-record: stored change slot 192000 month 2026-12` or `market-record: unchanged slot 192000 month 2026-12`.

**The reader** is `GET /.netlify/functions/market-history?range=7d|30d|90d|all`. It joins the seed with the stored months and returns the steps for that range, oldest first, at most 2,000 (heartbeats are left out evenly first; changes are kept). The first sample may be older than the range: it is the price in force when the range begins. A whole answer is kept for a minute (`Cache-Control: public, max-age=60`). If Blobs is slow or unreadable it answers from the seed alone, with `"recorded": "unavailable"` and `Cache-Control: no-store`, and leaves Blobs alone for a minute for that range only. A stored month that fails its checks is left out on its own, as if nothing were recorded that month, and the function logs `market-history: skipped month <YYYY-MM>` once. In the browser, `src/price-history.mjs` reads it, checks every field again, and offers `priceAt` and `usdMicrosAt` for what an amount was worth at a given time. It keeps short answers in storage for the same minute and nothing longer. No page uses it yet.

**Stretches nobody watched.** A sample has `"gap_before": true` when nothing watched the pool between it and the sample before: the time between the end of the seed (`seeded_through_ms`) and the recorder's first run, and any time the recorder was not running (two recorded samples more than 70 minutes apart). A change in such a stretch could have happened at any moment in it, so the sample after it only says when it was first seen. For a time inside such a stretch, `priceAt` and `usdMicrosAt` give `null` unless the price is the same on both sides.

In the preview there is no Blobs store: the reader answers from the seed alone, and the recorder can be run by hand at `http://127.0.0.1:8770/.netlify/functions/market-record`, which reads and checks the node and then reports `store_unavailable`.

**What the owner needs to do:** nothing beyond deploying `main`. Netlify reads the schedule from the function file, and scheduled functions run only on the published production deploy, never on deploy previews or branch deploys. Blobs needs no setup: the site's functions get its store automatically. To check it after a deploy:

1. In the Netlify dashboard, open the site's function logs and choose `market-record`. The function is marked as scheduled with its next run, and each run leaves one `market-record:` line. The first run says `stored change`; later ones mostly say `unchanged`, with a `stored heartbeat` once an hour.
2. Open `https://explorer.xerisweb.com/.netlify/functions/market-history?range=7d`. After the first run, `"recorded"` is `"included"` and `"recording_since_ms"` is the time of the first sample.
3. A run that says `invalid_feed`, `node_unavailable` or `store_failed` stored nothing; the next run tries again on its own.
4. A run that says `month_unreadable ... month <YYYY-MM>` (or a `market-history: skipped month <YYYY-MM>` line) found a stored month that fails its checks. Nothing rewrites it. To recover, delete the key `chains/xeris-mainnet-v4/price/<YYYY-MM>.json` from the `xeris-explorer-market` store (Netlify dashboard, Blobs); the next run starts that month again. To bring back the changes it held, rebuild the seed as below.
5. To fill a stretch nobody watched (after the recorder stopped, or a month was deleted), rebuild the seed with `node scripts/build-price-seed.mjs` and deploy. The seed then holds every change up to the new `seeded_through_ms`, from the archive, at its real time. Rebuilding it right before a deploy that first turns recording on keeps the first stretch short.

## Every wallet (Mainnet)

The node answers its 100 largest balances (`/balances`) and otherwise one address at a time, so a browser cannot list every wallet. On Mainnet the Wallets list and the watchlist therefore read one shared list, `GET /.netlify/functions/accounts`, built on the server by `src/accounts-snapshot.mjs` and kept in Netlify Blobs: `mainnet/accounts-state-v2.json`, with a lease at `mainnet/accounts-refresh-lease-v2.json` and a refresh mark at `mainnet/accounts-refresh-mark-v2.json`. Testnet is unchanged: one read of its node's balance map.

**Where it is kept.** `openAccountsStore` in `src/accounts-snapshot.mjs` picks the store. `netlify/functions/accounts.mjs` only exports the handler.
- **A production deploy** uses the site's store `xeris-explorer-accounts`, which every production deploy and rollback shares. It may make 2,400 upstream requests an hour.
- **Everything else** uses a store of its own deploy (`getDeployStore`): deploy previews, branch deploys, local runs, and anything that does not say what it is. So a preview never reads or writes production's list, lease or hourly count, and production builds its own list after a merge. Each of these stores may make 300 upstream requests an hour (`deployHourlyRequestCap`). `npm run dev` keeps its list in memory, under the same cap.
- **The total.** The upstream load is therefore at most 2,400 requests an hour, plus 300 for each preview, branch deploy or local run that someone is visiting.
- **How it decides.** The platform's `context.deploy.context` says which deploy it is, and the `CONTEXT` variable is asked only when it does not. The log line names the store.
- **Renaming the keys.** Because production's deploys share one store, a change to what is stored must rename all three keys (for example `accounts-state-v3`), so that an older deploy never reads a format it does not know. A new field that older code ignores and newer code does not require needs no new key.

**What it holds.** Every address the history archive lists in `/history/accounts` (earliest indexed activity), plus addresses that new archive transactions name, plus any wallet the node reports among its largest or as a validator (marked "Not in the archive listing yet" until a listing has it).
- **What is left out.** The system program and ledger entries that are not wallet addresses (such as order escrows, `__escrow_order_<id>`) are never listed. The page shows the node's count and the list's count as two different counts.
- **The limit.** The list holds at most 40,000 wallets, oldest first (an answer of under 4 MB). Past that, the answer says `listing.truncated` with the block through which it is whole, and the page names the limit. Going further needs a paged list from the node or an "after" filter on the archive.

**How current it is.** Each balance is read from the node at the block shown with it, which is also in the balance's title, for example "164,524,476.557855331 XRS · read at block 400,000". The page shows the range of blocks and how many balances are still being read. It shows "Re-checking" under any balance that may have changed since it was read:
- a transaction in the archive named the wallet after the read. That covers its signer, the addresses it names, and the participants of its node receipts that the archive matched (`receipt_effects.addresses`);
- the read is more than an hour old when the list is served;
- matching has fallen behind, and the read is more than 4 minutes old when the list is served, or was made at or before the last block checked (see "When matching falls behind");
- the read came before a stretch of activity that could not be matched.

**Matching activity.** Activity is matched with the archive's own counts. The baseline moves only when every transaction between two archive tips was read, so a failed or skipped read marks nothing and starts no burst of reads. Three such refreshes in a row, or more than 500 transactions at once, become an explicit gap instead.

**When matching falls behind.** New transactions can be matched only up to the archive's tip, and the archive runs behind the node. The state keeps when the newest block that matching has checked was made, `tracking.checked_through_ms`, on the server's clock. That block is `tracking.through_slot`.
- **How the block is dated.** The state keeps when the node's slot was first seen (`node.seen_at_ms`) and the chain's pace, measured between refreshes (`node.pace_ms`: 3.4 s a block until measured, each new measurement counted at one eighth and kept within half and twice the last). A tip `n` blocks behind the node's slot is dated `n + 1` blocks before that slot was first seen, a block early rather than late, and never before a refresh that saw the node short of it. A tip at the node's slot counts as made when the refresh started. So the archive's own lag behind the node counts, and the clock never goes back.
- **When it moves.** Only when a refresh's matching reached the archive's tip, that is, every transaction up to it was matched. That includes a tip more than 35 blocks behind the node (`matchLagSlots`, logged as `far`), because the block's own date already says how far behind it is, and a `stale` archive whose tip is at or past the node's slot. It stays where it was when a coverage read fails, during a back-off, with a tip behind the baseline, with `stale` otherwise, with a tip that stands still while the node moves on, and when matching could not finish. The log's `match_lag` says which it was (`coverage`, `paused`, `behind`, `stale`, `still`, `far` or `incomplete`).
- **A halted chain** keeps up once every block it made is matched, because the tip is then at the node's slot. While its archive stays behind it, matching is behind, as at any other time.
- **The threshold: 4 minutes** (`matchLagMs` on the server, `MATCH_LAG_MS` on the page). Normally the newest block checked is one to three minutes old when a list is served. The live archive publishes about every 50 s and ran 12 to 29 blocks (about 45 to 105 s) behind the node in round 5's reads and its verification's, and a list is written about once a minute and judged by the minute. In the model's normal running, 3 minutes showed the line below twice, and 3.5 and 4 minutes never did.
- **What the answer does.** Once `checked_through_ms` is more than 4 minutes before the start of the answer's minute (or before the list was written, if that is later), every balance read more than 4 minutes before then is marked "Re-checking". Like the hour rule, this is judged when the list is served. The answer gives `tracking.checked_through_ms` and `tracking.through_slot`. While coverage cannot be read, it says `archive.stale: true`, never the last good answer's `false`.
- **What the page does.** It adds the list's own age to how old the newest block checked was when the list was written. Once that is more than 4 minutes, both lists say "Transactions after block N have not been checked yet." at once, whatever the list's own age, and every balance read at or before block N shows "Re-checking". Once the list itself is also more than 4 minutes old, every balance read shows "Re-checking". The page works this out again at every drawing.
- **How long a changed balance can look current.** On a Mainnet-like chain in the model: a block every 3.2 s, the archive publishing every 55 s about 17 blocks behind the node, and a page open throughout. The figures in parentheses are the most that round 6's runs measured, over every timing and fault they tried.
  - **With nothing wrong:** up to about 3 minutes with no mark and no line (180 s), and up to about 3.5 minutes with the archive further behind than any live read (210 s, with the archive 26 blocks behind at each publication and up to 40 between, a block every 3.65 s and the archive publishing every 50 s; the live reads found 12 to 29 blocks). That is the archive's own lag plus one refresh to match the transfer and read the wallet again.
  - **With the archive down, failing, frozen or far behind while the node works, or the node down:** the "not checked" line comes within about 260 s of the change (255 s). That follows from the rule while the chain runs: the line appears at the page's first drawing after the newest block checked is 4 minutes old, and the page draws itself at least every 20 s.
  - **The mark** on the balance itself came within about 4.6 minutes in every run (275 s, with only the archive's activity listing failing). That figure is measured, not derived from the rules. The line covers only balances read at or before the newest block checked. One read after it is marked once the read is more than 4 minutes old at the start of the minute an answer is served in, or once the list itself is more than 4 minutes old, so its mark can come after the line. Round 4's code gave 396 s before the line, and up to 430 s before the mark.
  - With a halted chain whose archive stays behind: 291 s, because the node's last block is dated from when a refresh first saw it, up to a minute after it was made. Round 4's code gave 535 s.
  - Round 4's figure of 110 to 120 s came from a model whose archive had no lag: its tip was always at the node's slot. Round 3 showed such balances as current for up to 49 minutes.

**Changes no transaction names.** Some changes reach a wallet without a transaction that names it: block rewards, expired orders, channels or tasks, and a contract paying a wallet its call does not name, which no node receipt records. They show when the wallet is next read.
- **Producers** are read again every 2.5 minutes (`validatorReadAfterMs`), and at once when a transaction names them.
- **Every other wallet** is read in turn, oldest read first, once its last read is half an hour old. Each refresh reads three of the oldest (`rotationReads`) ahead of producers and named wallets, so busy blocks never stop the rotation.
- **Measured in the model.** The run had about 300 wallets, one tab open and the production origin's latencies, over 2 and 6 hours, with activity anywhere from none to one transfer a minute. The oldest read was 30 to 33 minutes old, and no balance was Re-checking. With a node that answers in 500 ms the oldest read was 42 to 54 minutes old, and in 700 ms, 54 to 70. Until a wallet is read again, the hour rule marks its balance.
- **The note.** Some matched transactions may reach wallets they do not name: a contract call, a kind the matcher does not know, or a receipt record that cannot be read.
  - The answer gives the block of such a transaction as `tracking.unattributed_slot`.
  - It flags each balance shown as current that was read before that block as `exposed` (flag 16).
  - It gives the block only while some balance is flagged.
  - The Wallets list then says "Some balances read before block N may since have changed through contract activity.". The watchlist says the same while one of the watched wallets is flagged.
- **Receipt imports.** The archive adds `receipt_effects` only to the transactions covered by an imported node receipt snapshot (`import_receipts` in `services/history-index/history_index.py`). Transactions without it are matched by their own addresses. No snapshot has been imported on the live archive yet, so today this adds no wallet.

**How old the list is.** The list is refreshed only when someone asks, so after a quiet spell the first answer can be old.
- **The age rules are judged when the list is served,** rounded up to the minute, so one stored list has one `ETag` a minute. A list written hours ago marks every balance it read more than an hour before.
- **The headers.** Every answer carries `x-xeris-observed-at` and `x-xeris-snapshot-age`. Once the list is more than 5 minutes old it also carries `x-xeris-data-state: stale`. When the list was due and the server started a refresh for it, the answer carries `x-xeris-refreshing: 1`. The server cannot promise that refresh runs or succeeds: another may hold the lease, a backoff or the hourly cap may stop it, or it may fail. So every answer for a due list says it, a failing one too.
- **The browser** reads these headers on a 200 and on a 304, and reports the state as it does for its other reads, with one exception. A stale list said to be refreshing does not make the site "delayed" for its first minute: 60 s from when this browser first heard `x-xeris-refreshing: 1` said of that list, which `x-xeris-observed-at` names. After a quiet spell that is the normal first answer, and the newer list usually follows within seconds. Past the minute, the same list makes the site "delayed", as any other stale read does. A newer list starts its own minute, and an answer without `x-xeris-observed-at` gets none. The grace is for the site's state only: the page goes on asking early for as long as the server says it asked for a newer list (below).
- **The page.**
  - **After a quiet spell.** The newest block checked was already a minute or two old when the list was written. So after a spell of about 2.5 minutes or more, the first view already says "Transactions after block N have not been checked yet." and marks every balance read at or before block N. After a shorter spell the first view may say nothing, and a balance it shows as current may have changed up to about 4 minutes before, including changes made just before the spell. In the model with a transfer every 10 s (twelve timings for each spell), the first view showed that line in every timing from a spell of 2.25 minutes, in 10 of 12 at 2 minutes, and in none at 1 minute or less. The longest a changed balance had been shown as current there, with no mark and no line, was 225 s.
  - Once the list is more than 4 minutes old, every balance read shows "Re-checking". Once it is more than 5 minutes old, the page also says "This list was last updated N minutes ago." (in hours from 2 hours, in days from 2 days). On Netlify, where the refresh runs after the answer, the first visitor after a quiet spell sees this until the page asks again: about 10 seconds later, or 30 seconds when the refresh takes longer than 10 seconds.
  - Once the list is older than `balances.recheck_after_ms` (an hour), every balance read is shown as "Re-checking".
  - While the server says it asked for a newer list (`x-xeris-refreshing: 1`), the page asks again after 10 s, and every 20 s while the answer is unchanged, for as long as the server says it, past the browser's minute of grace too. So when the first refreshes after a quiet spell fail, the page shows the newer list at its next ask after the list is written.
  - **Redrawing.**
    - The page draws itself again every 20 s, so these lines keep up while no answer comes.
    - It also draws itself at once when it comes back into view, is shown again from the back-forward cache, gets focus or comes back online. If its next read fell due meanwhile by the wall clock, it asks at once.
    - A tick that comes more than 40 s after the last one counts the same way, because the machine slept or the page was frozen.

**Load.** A refresh runs only when a visitor asks for a list that is due, one at a time across instances (the lease). A list is due every 10 s while listing, every 20 s while balances are first read, then every minute.
- **Requests.** Requests go out one at a time, at least 250 ms apart (500 ms while balances are first read). There are at most 30 per refresh, and per rolling hour at most 2,400 for production's store and 300 for any other store.
- **The hourly count.** The hour is counted in the stored state, in the lease record and in each instance's memory, each five-minute bucket at the largest figure, and never past the cap.
  - A refresh writes the lease when it starts, already counting its largest possible number of requests, but never more than the room the hour has left. With fewer than 3 left, it does not start.
  - It writes the lease again when it ends.
  - Before its first request it also writes the refresh mark, `mainnet/accounts-refresh-mark-v2.json`: when it started (`started_ms`), the hour with this refresh counted at its largest possible number of requests (`hourly`), and the failed refreshes in a row before it (`failures`). If that write fails, the refresh makes no request and logs `failed:STORE`. The mark is read only when the lease record is missing or cannot be read.
  - Each instance of the function also keeps its own count of the hour in memory while it runs: the hour as each of its refreshes left it, its own requests included, and as the stored list it read counted it. It is not written anywhere, so it is lost when the instance stops, and another instance has its own.
  - The cap therefore holds while the state cannot be written, when the lease's releases are lost, and when the lease record and the mark are both lost on an instance that has counted the store's requests in the last 65 minutes. The count stops at the cap, and refreshes start again as old requests leave the hour.
- **Backoff.** A refresh that made requests and saved nothing keeps the lease as a backoff: 15 s, doubled for each such refresh in a row up to 2 minutes, and longer if the node sends `Retry-After`. That covers a failed or conflicting state write, a state too large, a store that hangs, and an upstream failure.
- **A lease that cannot be read.** A lease record that is there but is not a lease is replaced by one that holds for 10 minutes, with the longest backoff after it. Nothing is refreshed then, and the log says `lease_unreadable`.
- **A lease record that is lost.** When the lease record is missing or cannot be read, the hour comes from the refresh mark, merged with the stored list's hour and the instance's own count, plus 30 requests for a refresh that may have been running before its mark was written, up to the cap. The backoff's count of failed refreshes in a row comes from the mark too, as it stood when the last refresh started, so it can be one short; the hold itself is lost with the record.
  - Time in which no refresh started adds nothing. On a quiet site the next visitor's refresh runs at once, or after the 10-minute hold for a record that cannot be read.
  - Each such loss can count up to 30 requests that were never made, and the mark counts the last refresh at its largest possible number. Losses repeated every few minutes therefore fill the hour before the requests really made do, and refreshes then pause until it rolls on.
  - Without a mark that can be read (one deleted by hand, or garbled) but with a stored list, the hour is the list's own hour, merged with the instance's own count, plus 30 requests for every refresh that may have run since the list was written: two, and one more for each 15 s beyond the list's own interval, up to the cap. While state writes fail, that soon is the cap, and refreshes pause until the hour rolls on, up to about 65 minutes. The 15 s is the backoff's spacing. When the lease record is lost too, refreshes can run closer together than that, and then only the instance's own count holds the requests it made itself.
  - With no stored list and no mark that can be read, a lease record or a mark that cannot be read counts the hour as full.
  - With no stored list, no mark and no lease record, an instance that has counted the store's requests in the last 65 minutes goes on from its own count, plus 30 requests. Only an instance that has counted none starts the hour from nothing; that is what a store nothing has used looks like.
  - **What remains.** A new instance (after a cold start, or a second instance running beside the first) has counted nothing. If the lease record and the mark are both lost from a store with no list, it starts the hour from nothing, and the requests made before then are not counted: the store can then go past its cap in that rolling hour, and `hour_requests` can count fewer requests than were made. Likewise, an instance's own count holds only the requests it made or read in the stored list: when records are lost, requests that another instance made and could not record are in that instance's count only.
- **Listing the archive again.** Each refresh keeps time for balance reads when it lists the archive again. The archive is listed again:
  - on a timer, every half hour while visited;
  - when its coverage changes (a new revision, a filled gap);
  - when the node's count of ledger entries changes after the archive has moved on.

  It is never listed again because the archive and the node count transactions differently.
- **Deadlines.** Every Blobs call has its own deadline (1 s, or 2 s for the state write), and the whole invocation ends within 9 s.
- **Caching.** A whole answer may be shared by Netlify's CDN for 5 s (`Netlify-CDN-Cache-Control: public, s-maxage=5`, unless `XERIS_EDGE_CACHE=off`) and carries an `ETag`. The page asks again with `If-None-Match` and gets `304` while nothing changed. Errors are never cached.

**Logs.** There is one line per refresh attempt, `{"accounts_refresh":{...}}`. It holds:
- the mode (`initial`, `sync`, `background`) and the store (`site` or `deploy`);
- the outcome: `written`, `not_due`, `lease_held`, `lease_unreadable`, `hourly_cap`, `skipped_time`, `conflict` or `failed:<code>`;
- the time taken, the requests, and the rolling hour as the cap counts it, this refresh's own requests included (`hour_requests`, on a `lease_unreadable` line too). It counts at least the requests made in that hour. It can count more: a refresh whose real number is not known counts at its largest possible number, and each lost lease record adds 30 (see "A lease record that is lost"). It can count fewer only in the case under "What remains";
- balance reads, and archive and activity pages;
- the counts of rows, and of unread and re-checking balances;
- error codes such as `balance:TRANSPORT`;
- `match_lag` and `match_stalls`, when the refresh's matching did not reach the archive's tip, or reached a tip more than 35 blocks behind the node (`far`);
- `backoff_ms` and `failures`, when the lease is left held.

No line holds an address, a URL or a body. A store that cannot be read logs `{"accounts_store":"unavailable"}` at most once a minute per instance.

**First run.**
- The first visitor gets the node's largest wallets while the archive is listed. With the page open, the full list follows after about 20 to 30 seconds.
- The remaining balances are read about 8 a refresh (at most 12) while the page is open, so about 300 wallets take 15 to 20 minutes of visits. Against the production origin, that was 4 requests for the first answer and then about 11 per refresh.
- Production does this again after a merge, in its own store. Deleting the Blobs key starts it again.
- **On a preview.** The cap of 300 an hour stops the warm-up short.
  - With one tab open, the cap is reached after about 20 minutes. By then the list is complete and all but a few balances are read.
  - Refreshes then wait until the first requests leave the hour, about 65 minutes after the first one.
  - Meanwhile the page says how old the list is and that transactions have not been checked, and it marks the balances "Re-checking".
  - From then on, each hour has about 20 to 25 minutes of refreshes.

## Operations

- **Block times.** `services/history-index/cloud_archive.py` adds `block_time_ms` to every transaction row it serves. Redeploy the cloud archive service for archive rows to arrive with their block times. Until then, the browser looks up one block per distinct block, paced, to show each row's time. The site works with either version of the service.
- **First recorded times on the wallets list.** The list shows a "First recorded" column, and offers it as a sort order, only when the archive service answers `/history/accounts`. A deployed service that does not answer that route (HTTP 503) leaves the column out. The current service keeps one first-recorded row per address as it refreshes, so the route is one cheap read; for a few minutes after a redeploy it answers 503 while it builds those rows, and the column appears by itself once it is done. Redeploying the current `services/history-index` brings the column back (steps in `services/history-index/CLOUD-OPERATIONS.txt`).
- **Daily summary.** The archive service keeps one row per UTC day (blocks, producers, transactions by outcome and kind, XRS moved, token transfers, active and new signers) and serves it at `/history/daily`; the browser reads it with `history.daily()`, which resolves to null until the service, its reverse proxy and the site all have the route. After redeploying the service it builds the summary over about ten refreshes; the steps, the proxy line and how to go back are in `services/history-index/CLOUD-OPERATIONS.txt`.
- **Token tables in the archive.** The archive service now also counts tokens: every token, every issue, send and burn, every pool and every trade, in tables of their own that never hold up its other routes (if they fail, only the token parts pause). For that, the archive host needs two new files beside the others, `services/history-index/token_tables.py` and `services/history-index/token_fold.json`; the steps (check the host's SQLite, back up, copy the files, restart, watch `tokens` in `/history/coverage`) and how to go back are under "DEPLOYING THE TOKEN TABLES" in `services/history-index/CLOUD-OPERATIONS.txt`. The site asks for token routes only once `/history/coverage` lists `tokens`, so the token pages keep working before, during and after the redeploy; when the tables are ready, the pages begin to use them on their own (see [Data boundaries](#data-boundaries)). If the archive's web server lists the paths it forwards rather than the whole `/history/` prefix, add `/history/tokens/`, `/history/token/`, `/history/pool/` and `/history/address/<address>/tokens`.
- **The Xeris list.** To mark a project token "Checked by Xeris" or hide a token's name, add one line to `data/verified-tokens.json` and deploy (see [Xeris list](#xeris-list)). For a token launched today, [On launch day](#on-launch-day) gives the steps, and `node scripts/list-entry.mjs` checks the token and prints its line. A mistake stops the build with a message naming the line, and the live site keeps its previous deploy.
- **Order of the site and archive deploys.** The archive release that adds trades, 24-hour activity and launch facts to its token routes (stage 4) changes what those routes answer, so the two go out in this order: (1) deploy the site that knows the new fields; it shows nothing new yet, because the archive does not say it has them. Note this deploy in Netlify's deploy list. (2) Redeploy the archive (see `services/history-index/CLOUD-OPERATIONS.txt`); once `/history/coverage` says `"routes": 2` under `tokens.wire`, the new parts appear on their own. (3) From then on, roll the site back only to the deploy noted in step 1 or a later one. After the archive has been redeployed with stage 4, publish only a deploy at stage 4 or later: an older site refuses the archive's new fields and loses its token lists and token records. Rolling the archive back instead is always safe for the site: without `"routes": 2` it shows the token pages as before.
- **Archive under load.** The archive service answers up to 8 requests at once, each on its own thread and each with a time limit. When all 8 are taken it answers at once with HTTP 503 and `Retry-After: 2`, which the site passes on and the browser honours, so one slow or stalled request can no longer hold up everyone else.
- **Rate limits.** The public node rate-limits bursts with HTTP 429, and the archive answers a few reads in a burst with HTTP 503 and `Retry-After`. Block-time reads are paced, at most two at a time. A block whose source asked for a wait is read again after that wait while the other blocks carry on; other failures back off and are retried. Settled block times are remembered in the browser. Errors keep `Retry-After` from the node. When testing against the public node, load one page at a time and use `PREVIEW_CACHE_SECONDS` in the preview.
- **Shared answers for the hottest reads.** Every open page polls the same few node reads, so `src/proxy.mjs` lets Netlify's CDN answer them for a few seconds and many visitors share one read of the node. Only a `GET` that answered 200 is shared, and only at these addresses (either network):

  | Address | Shared for |
  | --- | --- |
  | `/v2/stats`, `/market/supply` (no query), `/v2/blocks` and `/v2/transactions` with `page=1` (and at most `page_size`) | 2 s |
  | `/v2/validators` (no query), `/v2/pools` (at most `limit`) | 10 s |
  | `/v2/contract/<id>` (no query: a pool's reserves or a launch's progress), `/v2/token/<id>/holders` (at most `limit`: the first page) | 10 s |
  | `/v2/tokens`, `/v2/contracts` (at most `limit`) | 30 s |
  | One token: `/v2/tokens?limit=1&after=…` (exactly these two) | 30 s |
  | A Testnet name search: `/v2/tokens?q=…` (Testnet only) | 60 s |

  Other detail lookups, any later page or other `after=` cursor, `/identity/checkpoint`, `/rpc`, `/balances`, `/history/*` and every error are never shared. The browser is still told `Cache-Control: no-store, max-age=0`; the CDN's own instruction is `Netlify-CDN-Cache-Control: public, s-maxage=<seconds>` with `Netlify-Vary: query`, so each query string is its own entry, and nothing allows an expired copy to be served. The network is part of the address and `X-Xeris-Network` travels inside the stored answer, so Mainnet and Testnet never share an entry. The market feed is valid for 20 seconds after the node observed it, so it is shared only while it would still have 15 seconds left once its 2 seconds are up; otherwise it is passed on unshared, as before. A 200 answer whose body reports an error (`"success": false` or an `error` field) or is not a plain object is never shared either, since the browser treats it as a failed read. Every 200 answer carries `X-Xeris-Observed-At`, the time in ms the function read the node. The browser works out a shared answer's age from the CDN's `Age` header, which needs no clock, so a visitor whose clock runs fast or slow still sees the real age ("Updated … ago", kept copies, the Network page's freshness line). It takes an age of at most 32 seconds and never more than `X-Xeris-Observed-At` allows by its own clock; an answer without `Age` or without `X-Xeris-Observed-At` counts as read just now. While the page is live, its "Updated" line only moves forward, so a longer-shared answer arriving after a fresher one does not make it look older.

  To turn sharing off, set the environment variable `XERIS_EDGE_CACHE` to `off` in the site's settings (Site configuration → Environment variables, scope Functions) and trigger a new deploy; delete it, or set any other value, and redeploy to turn it back on. A deploy also clears everything the CDN holds. The local preview never sends the CDN instruction and keeps its own `PREVIEW_CACHE_SECONDS` cache.

  To check it on the live site, run each command twice within two seconds. They send `Cache-Control: no-cache` and `Pragma: no-cache` because every browser read does (the explorer reads with `cache: 'no-store'`, and browsers then add both); a check without them could show hits that visitors never get.

  ```bash
  # 1. Shared: the second answer shows a hit in Cache-Status (and an Age) and the same X-Xeris-Observed-At.
  curl -s -o /dev/null -D - -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' 'https://explorer.xerisweb.com/networks/mainnet/v2/stats' | grep -iE '^(cache-status|age|cache-control|x-xeris-network|x-xeris-observed-at):'
  # 2. Never shared: Cache-Status never shows a hit and X-Xeris-Observed-At changes on every answer.
  curl -s -o /dev/null -D - -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' 'https://explorer.xerisweb.com/networks/mainnet/v2/blocks?page=2&page_size=10' | grep -iE '^(cache-status|age|x-xeris-observed-at):'
  # 3. Networks apart: each answer names its own network and has its own read time.
  for n in mainnet testnet; do curl -s -o /dev/null -D - -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' "https://explorer.xerisweb.com/networks/$n/v2/stats" | grep -iE '^(cache-status|x-xeris-network|x-xeris-observed-at):'; done
  ```

  After each deploy, confirm three things with these commands. The second answer to the first command shows a hit even with the two request headers above; if it never does, the CDN is passing every browser read to the function, and the browser's reads in `src/explorer-api.mjs` should change from `cache: 'no-store'` to `cache: 'default'` (the answers still say `no-store`, so the browser keeps nothing). That hit also carries an `Age` header; without one, pages simply count each answer as read just now. And `Cache-Control` still reads `no-store, max-age=0`.

  The Network page's "Response time" tile times this browser's read of the newest blocks; while answers are shared it shows how quickly the explorer answers, which is often faster than the node itself.
- **Exchange rates.** `netlify/functions/rates.mjs` asks one fixed source (`api.frankfurter.dev`, base USD) and returns a small checked document, cached for 15 minutes. After a failed refresh it waits before asking again. Callers cannot choose the source or pass anything to it.

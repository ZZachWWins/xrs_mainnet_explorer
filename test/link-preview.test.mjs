// Link previews: what a shared link to each page shows (src/link-preview.mjs), the Edge
// Function that writes it into the page (netlify/edge-functions/link-preview.js) and the
// default tags in the built index.html. No network; the edge wrapper gets stand-in pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {previewFor, rewriteHead, canonicalUrl, escapeHTML, SITE_ORIGIN, DEFAULT_TITLE, DEFAULT_DESCRIPTION, NETWORK_NAMES, PREVIEW_PATHS,
  MAX_PAGE_BYTES, DEFAULT_NETWORK, PREVIEW_AGENTS, PREVIEW_DEADLINE_MS, PREVIEW_IN_FLIGHT, PREVIEW_MAX_BYTES, PREVIEW_MEMO, TITLE_MAX,
  DESCRIPTION_MAX, isPreviewAgent, tokenPreview, poolPreview, listedPreview, namedPreview, namedPreviewResult, readPaths, previewTarget,
  dayOf} from '../src/link-preview.mjs';
import linkPreview, {createLinkPreview} from '../netlify/edge-functions/link-preview.js';
import {NETWORKS, DEFAULT_NETWORK as PAGE_DEFAULT_NETWORK} from '../src/network.mjs';
import {createVerifiedTokens} from '../src/verified-tokens.mjs';
import {createExplorerAPI} from '../src/explorer-api.mjs';
import {server as localPreview} from '../preview.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SITE = 'https://explorer.example';
const WALLET = '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj';
const VALIDATOR = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL';
const SIGNATURE = '3XjqbLivVquemCZEiKfbYbcxku9a12NMbyNpbFsSFjT4Am4FTfrttjyRPE1KB6xaQK4SDxGV2VvBccyxMMhhkn36';
const at = path => SITE + path;

// The head as build.py writes it, cut down to the marked lines and their neighbours.
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<title data-preview="title">Xeris Explorer</title>
<meta name="description" content="${DEFAULT_DESCRIPTION}" data-preview="description">
<meta property="og:site_name" content="Xeris Explorer">
<meta property="og:title" content="Xeris Explorer" data-preview="og:title">
<meta property="og:description" content="${DEFAULT_DESCRIPTION}" data-preview="og:description">
<!--preview:og:url-->
<meta property="og:image" content="${SITE_ORIGIN}/og.png">
</head><body><p>Xeris Explorer</p>
<!--preview:og:url-->
<title data-preview="title">In the body</title></body></html>`;

test('every page of the explorer gets its own plain title and description', () => {
  const cases = [
    ['/account/' + WALLET, 'Wallet 8TfDYQe6…Ar8Tj · Xeris Explorer', 'Balance, transactions and charts for this wallet on Xeris Mainnet Beta.'],
    ['/tx/' + SIGNATURE, 'Transaction 3XjqbLiv…MMhhkn36 · Xeris Explorer', 'What this transaction did, its outcome and its block on Xeris Mainnet Beta.'],
    ['/block/186363', 'Block 186,363 · Xeris Explorer', 'The time, producer and transactions of block 186,363 on Xeris Mainnet Beta.'],
    ['/block/0', 'Block 0 · Xeris Explorer', 'The time, producer and transactions of block 0 on Xeris Mainnet Beta.'],
    ['/token/xeris_usdc', 'Token xeris_usdc · Xeris Explorer', 'Supply, holders and price of this token on Xeris Mainnet Beta.'],
    ['/token/' + 'lp_' + 'z'.repeat(30) + '_764612', 'Token lp_zzzzzzz…z_764612 · Xeris Explorer', 'Supply, holders and price of this token on Xeris Mainnet Beta.'],
    ['/contract/xrs-xusdc-mainnet-v1', 'Contract xrs-xusdc-mainnet-v1 · Xeris Explorer', 'Type, owner and recorded state of this contract on Xeris Mainnet Beta.'],
    ['/contract/' + 'a'.repeat(40) + 'tail0123', 'Contract aaaaaaaaaa…tail0123 · Xeris Explorer', 'Type, owner and recorded state of this contract on Xeris Mainnet Beta.'],
    ['/validator/' + VALIDATOR, 'Validator 4p897nUz…vnLoL · Xeris Explorer', 'Stake and blocks produced by this validator on Xeris Mainnet Beta.'],
    ['/', DEFAULT_TITLE, DEFAULT_DESCRIPTION],
    ['/transactions', 'Transactions · Xeris Explorer', 'The newest transactions on Xeris Mainnet Beta, with what each one did.'],
    ['/history/blocks', 'Blocks · Xeris Explorer', 'The newest blocks on Xeris Mainnet Beta, with when each was made and what it holds.'],
    ['/balances', 'Wallets · Xeris Explorer', 'The largest XRS balances on Xeris Mainnet Beta.'],
    ['/tokens', 'Tokens · Xeris Explorer', 'Tokens created on Xeris Mainnet Beta, with their supply.'],
    ['/pools', 'Pools · Xeris Explorer', 'Liquidity pools on Xeris Mainnet Beta, with their reserves and price.'],
    ['/contracts', 'Contracts · Xeris Explorer', 'Contracts on Xeris Mainnet Beta, with their type and owner.'],
    ['/validators', 'Validators · Xeris Explorer', 'The validators of Xeris Mainnet Beta, with their stake and the blocks they produced.'],
    ['/stats', 'Network · Xeris Explorer', 'Block times, validators and daily activity on Xeris Mainnet Beta, as they happen.'],
    ['/watchlist', 'Watchlist · Xeris Explorer', 'Watch the wallets and tokens you care about. The list stays in your own browser.'],
  ];
  for (const [path, title, description] of cases) assert.deepEqual(previewFor(at(path)), {title, description}, path);
  // Other query fields (a wallet's chosen view, a tracking tag) change nothing.
  assert.deepEqual(previewFor(at('/account/' + WALLET + '?view=charts&utm_source=x')), previewFor(at('/account/' + WALLET)));
  assert.deepEqual(previewFor(new URL(at('/tokens'))), previewFor(at('/tokens')));
  // Every list and detail description is one sentence.
  for (const [path] of cases) assert.match(previewFor(at(path)).description, /^[A-Z][^.]*\.( [A-Z][^.]*\.)?$/, path);
});

test('?network=testnet says Testnet, and ?network=mainnet is the same as no choice', () => {
  assert.deepEqual(previewFor(at('/account/' + WALLET + '?network=testnet')),
    {title: 'Wallet 8TfDYQe6…Ar8Tj on Testnet · Xeris Explorer', description: 'Balance and transactions for this wallet on Xeris Testnet.'});
  assert.deepEqual(previewFor(at('/block/186363?network=testnet')),
    {title: 'Block 186,363 on Testnet · Xeris Explorer', description: 'The time, producer and transactions of block 186,363 on Xeris Testnet.'});
  assert.deepEqual(previewFor(at('/?network=testnet')),
    {title: 'Testnet · Xeris Explorer', description: 'Look up any wallet, transaction, block or token on Xeris Testnet, the practice network.'});
  assert.equal(previewFor(at('/tokens?network=testnet')).title, 'Tokens on Testnet · Xeris Explorer');
  assert.deepEqual(previewFor(at('/token/lp_mvmnt_764612?network=testnet')),
    {title: 'Token lp_mvmnt_764612 on Testnet · Xeris Explorer', description: 'Supply, holders and price of this token on Xeris Testnet.'});
  assert.deepEqual(previewFor(at('/tx/' + SIGNATURE + '?network=mainnet')), previewFor(at('/tx/' + SIGNATURE)));
  // The names are the ones the footer switch shows.
  assert.deepEqual(NETWORK_NAMES, Object.fromEntries(Object.entries(NETWORKS).map(([key, value]) => [key, value.name])));
  // An address without ?network shows the page's default network, so the preview names the same one.
  assert.equal(DEFAULT_NETWORK, PAGE_DEFAULT_NETWORK);
});

test('an address that is not exactly an explorer page gets no preview, so the defaults stand', () => {
  const longId = 'a'.repeat(129);
  const bad = [
    // Wrong shapes and lengths.
    '/account/' + WALLET.slice(0, -1) + '0', '/account/' + WALLET.slice(0, 20), '/account/' + SIGNATURE, '/validator/' + SIGNATURE,
    '/tx/' + WALLET, '/tx/' + SIGNATURE + 'zz', '/tx/' + '1' + SIGNATURE.slice(0, -1), '/tx/' + SIGNATURE.slice(0, -2),
    '/block/01', '/block/-1', '/block/1.5', '/block/99999999999999999', '/block/1e5', '/block/', '/block',
    '/token/' + longId, '/contract/' + longId, '/token/a.b', '/token/a b', '/token/xeris_usdc/holders',
    // Markup, quotes, control characters and encoding tricks.
    '/token/<script>alert(1)</script>', '/token/"onmouseover="x', "/token/x'y", '/token/%3Cb%3E', '/token/%78eris_usdc', '/account/%38TfDYQe6',
    '/token/x%00', '/token/x%0Ay', '/token/\u0000x', '/token/x\ty', '/token/‮x', '/token/ｘeris', '/tokens%2F', '/%2Ftokens',
    // Pages that are not declared, trailing slashes, files and other routes.
    '/tokens/', '/account/' + WALLET + '/', '/history', '/history/transactions', '/history/block/5', '/index.html', '/og.png', '/robots.txt',
    '/networks/mainnet/v2/stats', '/.netlify/functions/rates', '/assets/explorer-ui.js', '/locales/es.json', '//tokens', '/TOKENS', '/nope',
  ];
  for (const path of bad) assert.equal(previewFor(at(path)), null, JSON.stringify(path));
  for (const query of ['?network=devnet', '?network=testnet&network=mainnet', '?network=', '?network=Testnet', '?network=testnet%00'])
    assert.equal(previewFor(at('/tokens' + query)), null, query);
  // The page reads its network from the decoded query, so the preview does too.
  assert.deepEqual(previewFor(at('/tokens?network=%74estnet')), previewFor(at('/tokens?network=testnet')));
  for (const value of [undefined, null, 42, {}, '', 'not a url', '/tokens', at('/tokens?' + 'x'.repeat(2100))]) assert.equal(previewFor(value), null, String(value).slice(0, 40));
});

test('the address a preview settles on is the public site, the page and Testnet when chosen', () => {
  assert.equal(canonicalUrl(at('/account/' + WALLET + '?view=charts')), SITE_ORIGIN + '/account/' + WALLET);
  assert.equal(canonicalUrl(at('/block/7?network=testnet')), SITE_ORIGIN + '/block/7?network=testnet');
  assert.equal(canonicalUrl(at('/block/7?network=mainnet')), SITE_ORIGIN + '/block/7');
  assert.equal(canonicalUrl(at('/?network=testnet')), SITE_ORIGIN + '/?network=testnet');
  assert.equal(canonicalUrl(at('/token/<b>')), null);
  assert.equal(SITE_ORIGIN, 'https://explorer.xerisweb.com');
});

test('rewriteHead changes exactly the marked values and nothing else', () => {
  const url = at('/block/186363?network=testnet');
  const written = rewriteHead(PAGE, previewFor(url), url);
  const before = PAGE.split('\n'), after = written.split('\n');
  assert.equal(after.length, before.length);
  const changed = before.map((line, index) => line === after[index] ? null : index).filter(index => index !== null);
  assert.deepEqual(changed, [2, 3, 5, 6, 7]);
  assert.equal(after[2], '<title data-preview="title">Block 186,363 on Testnet · Xeris Explorer</title>');
  assert.equal(after[3], '<meta name="description" content="The time, producer and transactions of block 186,363 on Xeris Testnet." data-preview="description">');
  assert.equal(after[5], '<meta property="og:title" content="Block 186,363 on Testnet · Xeris Explorer" data-preview="og:title">');
  assert.equal(after[6], '<meta property="og:description" content="The time, producer and transactions of block 186,363 on Xeris Testnet." data-preview="og:description">');
  assert.equal(after[7], '<meta property="og:url" content="https://explorer.xerisweb.com/block/186363?network=testnet" data-preview="og:url">');
  // The body keeps its own lines, even ones shaped like markers.
  assert.ok(written.endsWith('</head><body><p>Xeris Explorer</p>\n<!--preview:og:url-->\n<title data-preview="title">In the body</title></body></html>'));
  // Writing twice from the written page is not possible (the og:url placeholder is gone), so it is left as it is.
  assert.equal(rewriteHead(written, previewFor(at('/tokens')), at('/tokens')), written);
});

test('rewriteHead escapes everything it writes', () => {
  const url = at('/tokens');
  const written = rewriteHead(PAGE, {title: '<script>alert("x")</script> & \'y\'', description: 'a\u0000b\nc"d>e'}, url);
  assert.match(written, /<title data-preview="title">&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;y&#39;<\/title>/);
  assert.match(written, /content="abc&quot;d&gt;e" data-preview="description"/);
  assert.doesNotMatch(written.slice(0, written.indexOf('</head>')), /<script/);
  assert.equal(escapeHTML('<a href="x">\'&\u0007</a>'), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&lt;/a&gt;');
});

test('rewriteHead is a no-op on a page without every marker exactly once, and on anything it cannot use', () => {
  const url = at('/tokens'), preview = previewFor(url);
  const plain = '<!doctype html><html><head><title>Other</title><meta name="description" content="x"></head><body></body></html>';
  assert.equal(rewriteHead(plain, preview, url), plain);
  const missing = PAGE.replace('<!--preview:og:url-->\n<meta property="og:image"', '<meta property="og:image"');
  assert.equal(rewriteHead(missing, preview, url), missing);
  const twice = PAGE.replace('<meta property="og:site_name" content="Xeris Explorer">', '<meta property="og:title" content="Again" data-preview="og:title">');
  assert.equal(rewriteHead(twice, preview, url), twice);
  const shared = PAGE.replace('<title data-preview="title">Xeris Explorer</title>', '<title data-preview="title">Xeris Explorer</title><meta name="x">');
  assert.equal(rewriteHead(shared, preview, url), shared, 'a marked tag must be alone on its line');
  const noHead = PAGE.replace('</head>', '');
  assert.equal(rewriteHead(noHead, preview, url), noHead);
  assert.equal(rewriteHead(PAGE, null, url), PAGE);
  assert.equal(rewriteHead(PAGE, {title: 1, description: 'x'}, url), PAGE);
  assert.equal(rewriteHead(PAGE, preview, at('/token/<b>')), PAGE);
  assert.equal(rewriteHead(null, preview, url), null);
});

// ---- the Edge Function, with stand-in pages from context.next() ----
const html = (body = PAGE, init = {}) => new Response(body, {status: 200, ...init, headers: {'content-type': 'text/html; charset=UTF-8', ...init.headers}});
function context(response) {
  const calls = [];
  const requests = [];
  return {calls, requests, next: async request => { calls.push('next'); requests.push(request); return typeof response === 'function' ? response() : response; }};
}
const request = (path, init) => new Request(at(path), init);

test('the Edge Function writes the preview into the page and keeps every header but the length', async () => {
  const origin = html(PAGE, {headers: {'cache-control': 'no-cache', 'content-security-policy': "default-src 'self'", 'x-frame-options': 'DENY', etag: '"abc"',
    'content-length': String(new TextEncoder().encode(PAGE).length)}});
  const ctx = context(origin);
  const response = await linkPreview(request('/account/' + WALLET), ctx);
  assert.equal(response.status, 200);
  assert.deepEqual(ctx.calls, ['next']);
  for (const [name, value] of [['cache-control', 'no-cache'], ['content-security-policy', "default-src 'self'"], ['x-frame-options', 'DENY'], ['etag', '"abc"'],
    ['content-type', 'text/html; charset=UTF-8']]) assert.equal(response.headers.get(name), value, name);
  assert.equal(response.headers.get('content-length'), null);
  assert.equal(response.headers.get('set-cookie'), null);
  const text = await response.text();
  assert.match(text, /<title data-preview="title">Wallet 8TfDYQe6…Ar8Tj · Xeris Explorer<\/title>/);
  assert.equal(text, rewriteHead(PAGE, previewFor(at('/account/' + WALLET)), at('/account/' + WALLET)));
});

test('a crawler that asks for part of the page is sent the whole page with the preview written in', async () => {
  const path = '/account/' + WALLET;
  const ctx = context(html());
  const response = await linkPreview(request(path, {headers: {range: 'bytes=0-524287', 'if-range': '"abc"', 'user-agent': 'facebookexternalhit/1.1'}}), ctx);
  assert.equal(ctx.requests.length, 1);
  const sent = ctx.requests[0];
  assert.equal(sent.headers.get('range'), null);
  assert.equal(sent.headers.get('if-range'), null);
  assert.equal(sent.headers.get('user-agent'), 'facebookexternalhit/1.1');
  assert.equal(sent.url, at(path));
  assert.equal(sent.method, 'GET');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), rewriteHead(PAGE, previewFor(at(path)), at(path)));
  // Without a Range header the request reaches the site exactly as it came.
  const plain = context(html()), original = request(path);
  await linkPreview(original, plain);
  assert.equal(plain.requests[0], original);
});

test('the Edge Function leaves an address that does not validate to the site without fetching the page', async () => {
  for (const path of ['/token/<b>', '/account/short', '/tokens/', '/history', '/networks/mainnet/v2/stats']) {
    const ctx = context(html());
    assert.equal(await linkPreview(request(path), ctx), undefined, path);
    assert.deepEqual(ctx.calls, [], path);
  }
  for (const method of ['HEAD', 'POST']) {
    const ctx = context(html());
    assert.equal(await linkPreview(request('/tokens', {method}), ctx), undefined, method);
    assert.deepEqual(ctx.calls, []);
  }
});

test('the Edge Function passes through error, non-HTML, encoded, oversized and unmarked answers unchanged', async () => {
  const path = '/tx/' + SIGNATURE;
  const passes = async (origin, why) => {
    const response = await linkPreview(request(path), context(origin));
    assert.equal(response, origin, why);
    return response;
  };
  for (const status of [301, 304, 404, 500, 503]) await passes(new Response(status === 304 ? null : 'x', {status, headers: {'content-type': 'text/html'}}), 'status ' + status);
  await passes(html(PAGE, {headers: {'content-type': 'application/json'}}), 'json');
  await passes(html(PAGE, {headers: {'content-type': 'text/htmlx'}}), 'look-alike type');
  await passes(new Response(PAGE, {status: 200}), 'no type');
  await passes(html(PAGE, {headers: {'content-encoding': 'gzip'}}), 'compressed');
  await passes(html(PAGE, {headers: {'content-length': String(MAX_PAGE_BYTES + 1)}}), 'declared too large');
  await passes(html(PAGE, {headers: {'content-length': 'lots'}}), 'unreadable length');
  await passes(html('<!doctype html><html><head><title>Other</title></head></html>'), 'no markers');
  await passes(html(new Uint8Array([0x3c, 0xff, 0xfe, 0x3e])), 'not UTF-8');
  // Too large without a declared length: the original page still arrives whole.
  const big = PAGE.replace('</head>', '<!--' + 'x'.repeat(MAX_PAGE_BYTES) + '--></head>');
  const response = await passes(html(big), 'streamed too large');
  assert.equal(await response.text(), big);
  // A smaller limit applies the same way.
  const small = createLinkPreview({maxBytes: 100}), origin = html();
  assert.equal(await small(request(path), context(origin)), origin);
  // The untouched page can still be read after the copy was.
  const unmarked = html('<!doctype html><head></head>');
  assert.equal(await (await linkPreview(request(path), context(unmarked))).text(), '<!doctype html><head></head>');
});

test('a page that fails while it is read is passed on as it came, and a failed fetch hands the request back to the site', async () => {
  let pulls = 0;
  const failing = new ReadableStream({pull(controller) { if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('<!doctype html>')); else controller.error(new Error('cut off')); }});
  const origin = html(failing);
  assert.equal(await linkPreview(request('/tokens'), context(origin)), origin);
  assert.equal(await linkPreview(request('/tokens'), {next: async () => { throw new Error('site down'); }}), undefined);
});

test('netlify.toml declares the Edge Function for exactly the page addresses', () => {
  const toml = readFileSync(join(ROOT, 'netlify.toml'), 'utf8');
  const declared = [...toml.matchAll(/\[\[edge_functions\]\]\s*\n\s*path = "([^"]+)"\s*\n\s*function = "([^"]+)"/g)];
  assert.deepEqual(declared.map(match => match[2]).filter(name => name !== 'link-preview'), []);
  assert.deepEqual(declared.map(match => match[1]), [...PREVIEW_PATHS]);
  assert.equal((toml.match(/\[\[edge_functions\]\]/g) || []).length, PREVIEW_PATHS.length);
  for (const path of PREVIEW_PATHS) assert.doesNotMatch(path, /^\/(networks|\.netlify|assets|locales)\b|\.[a-z]+$/);
  // Each declared address has a preview, and nothing undeclared does.
  for (const path of PREVIEW_PATHS) {
    const sample = path.replace('/account/*', '/account/' + WALLET).replace('/validator/*', '/validator/' + VALIDATOR).replace('/tx/*', '/tx/' + SIGNATURE)
      .replace('/block/*', '/block/5').replace(/\*$/, 'xeris_usdc');
    assert.ok(previewFor(at(sample)), path);
  }
});

// ---- the defaults in the built page ----
let built;
function build() {
  if (built) return built;
  const out = mkdtempSync(join(tmpdir(), 'xeris-preview-'));
  const run = spawnSync('python3', ['-B', join(ROOT, 'build.py'), '--out', out], {encoding: 'utf8'});
  if (run.error) return (built = {skip: 'python3 is not available here'});
  assert.equal(run.status, 0, run.stderr);
  process.on('exit', () => rmSync(out, {recursive: true, force: true}));
  return (built = {out, html: readFileSync(join(out, 'index.html'), 'utf8')});
}

test('the built index.html carries each default tag once, each marked line alone, and the site publishes og.png and robots.txt', t => {
  const page = build(); if (page.skip) return t.skip(page.skip);
  const {html: index, out} = page;
  const head = index.slice(0, index.indexOf('</head>')), lines = head.split('\n');
  const once = [
    '<title data-preview="title">Xeris Explorer</title>',
    `<meta name="description" content="${DEFAULT_DESCRIPTION}" data-preview="description">`,
    '<meta name="theme-color" content="#010414">',
    '<meta property="og:site_name" content="Xeris Explorer">',
    '<meta property="og:type" content="website">',
    '<meta property="og:title" content="Xeris Explorer" data-preview="og:title">',
    `<meta property="og:description" content="${DEFAULT_DESCRIPTION}" data-preview="og:description">`,
    '<!--preview:og:url-->',
    '<meta property="og:image" content="https://explorer.xerisweb.com/og.png">',
    '<meta property="og:image:type" content="image/png">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="Xeris Explorer. Look up any wallet, transaction, block or token on the Xeris network.">',
    '<meta name="twitter:card" content="summary_large_image">',
  ];
  for (const line of once) {
    assert.equal(lines.filter(candidate => candidate === line).length, 1, line);
    assert.equal(index.split(line).length - 1, 1, line + ' appears once in the page');
  }
  for (const name of ['<title', 'name="description"', 'property="og:title"', 'property="og:description"', 'property="og:image"', 'name="twitter:card"', 'name="theme-color"',
    'property="og:site_name"', 'property="og:type"'])
    assert.equal(head.split(name).length - 1, 1, name);
  assert.doesNotMatch(index, /rel="canonical"|og:url"/);
  // The page's defaults are the module's defaults, and every page address rewrites it.
  const url = at('/contract/xrs-xusdc-mainnet-v1');
  assert.notEqual(rewriteHead(index, previewFor(url), url), index);
  assert.match(rewriteHead(index, previewFor(at('/')), at('/')), /<meta property="og:url" content="https:\/\/explorer\.xerisweb\.com\/" data-preview="og:url">/);
  const png = readFileSync(join(out, 'og.png'));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  assert.ok(png.length < 1_000_000, 'small enough for every crawler');
  assert.equal(readFileSync(join(out, 'robots.txt'), 'utf8'), 'User-agent: *\nAllow: /\n');
  const manifest = JSON.parse(readFileSync(join(out, 'build-manifest.json'), 'utf8'));
  for (const name of ['og.png', 'robots.txt']) assert.ok(manifest.files[name], name + ' is listed in the manifest');
});

// ---- cards that name the token, read for preview fetchers only ----
const NOW = Date.UTC(2026, 11, 1, 12);
const AGENT = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const S = text => '⁨' + text + '⁩';
const SNACK_AUTHORITY = 'SnackAuth1111';
const OWNER_LIST = {version: 1, networks: {
  mainnet: [{token_id: 'snack_aaaaaa', kind: 'checked', symbol: 'SNACK', name: 'Snack Token', decimals: 6, mint_authority: SNACK_AUTHORITY, added: '2026-11-30'},
    {token_id: 'long_named', kind: 'checked', symbol: 'LONG', name: 'N'.repeat(64), decimals: 6, mint_authority: SNACK_AUTHORITY, added: '2026-11-30'}],
  testnet: []}, hidden: {mainnet: [{token_id: 'hide_me', added: '2026-11-30'}], testnet: []}};
const LIST = createVerifiedTokens(OWNER_LIST);
const BIG = {token_id: 'lp_big_1a2b3c', symbol: 'BIG', name: 'Big Launch', decimals: 9, current_supply: '1000000000000000000',
  max_supply: '1000000000000000000', mint_authority: 'BigAuth'};
const SNACK = {token_id: 'snack_aaaaaa', symbol: 'SNACK', name: 'Snack Token', decimals: 6, current_supply: '2500000000', mint_authority: SNACK_AUTHORITY};
const USDC = {token_id: 'xeris_usdc', symbol: 'xUSDC', name: 'Xeris USD Coin', decimals: 6, current_supply: '5000000', mint_authority: VALIDATOR};
const swap = (id, a, b, {reserveA = '5000000000000', reserveB = '2500000000', active = true, type = 'Swap'} = {}) => ({contract_id: id, owner: WALLET,
  contract_type: type, is_active: active, state: type === 'Swap' ? {Swap: {token_a: a, token_b: b, reserve_a: reserveA, reserve_b: reserveB, fee_bps: 30}} : {Launchpad: {token_id: a}}});
const plainCard = path => previewFor(at(path));
const unescape = text => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** A node answer as the site's proxy gives it. */
const nodeAnswer = (value, {status = 200, observedAt = NOW - 5000, headers = {}} = {}) => new Response(
  typeof value === 'string' || value instanceof Uint8Array ? value : JSON.stringify(value),
  {status, headers: {'content-type': 'application/json; charset=utf-8', 'x-xeris-network': 'mainnet',
    ...(observedAt === null ? {} : {'x-xeris-observed-at': String(observedAt)}), ...headers}});

/** A stand-in for the site's proxy to Mainnet: exact token reads by cursor and contract records; every call is kept. */
function fakeNode({tokens = [], contracts = {}, answer = null, delay = null} = {}) {
  const rows = [...tokens].sort((a, b) => a.token_id < b.token_id ? -1 : 1);
  const calls = [];
  let open = 0, most = 0;
  const fetchImpl = async (url, init) => {
    calls.push({url: String(url), init});
    open++; most = Math.max(most, open);
    try {
      if (delay) await delay(init, String(url));
      const path = String(url).slice((SITE_ORIGIN + '/networks/mainnet').length);
      const custom = answer?.(path, init);
      if (custom) return custom;
      const query = new URL(path, 'http://stand-in');
      if (query.pathname === '/v2/tokens') {
        const after = query.searchParams.get('after'), row = rows.find(candidate => candidate.token_id > after);
        return nodeAnswer({success: true, data: row ? [row] : [], next_after: null});
      }
      const contract = /^\/v2\/contract\/(.+)$/.exec(query.pathname);
      if (contract && contracts[contract[1]]) return nodeAnswer({success: true, contract: contracts[contract[1]]});
      return nodeAnswer({success: false, error: 'Not found'}, {status: 404});
    } finally { open--; }
  };
  return {fetchImpl, calls, most: () => most};
}
const edgeWith = (node, options = {}) => createLinkPreview({list: LIST, fetchImpl: node.fetchImpl, now: () => NOW, ...options});
async function cardOf(response) {
  const text = await response.text();
  return {title: unescape(/<title data-preview="title">([^<]*)<\/title>/.exec(text)[1]),
    description: unescape(/<meta name="description" content="([^"]*)" data-preview="description">/.exec(text)[1]), text};
}
const shared = async (edge, path, {agent = AGENT, headers = {}} = {}) =>
  cardOf(await edge(new Request(at(path), {headers: agent === null ? headers : {'user-agent': agent, ...headers}}), context(html())));
const pick = ({title, description}) => ({title, description});

test('only the link-preview fetchers of chat apps and social networks are preview agents', () => {
  for (const agent of [AGENT, 'Twitterbot/1.0', 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'Mozilla/5.0 (compatible; Discordbot/2.0)',
    'TelegramBot (like TwitterBot)', 'WhatsApp/2.23.20.0', 'LinkedInBot/1.0', 'Mastodon/4.2.0 (http.rb/5.1.1; +https://mastodon.social/)'])
    assert.equal(isPreviewAgent(agent), true, agent);
  for (const agent of [BROWSER, 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'curl/8.4.0', '', null, undefined, 42, 'x'.repeat(520) + 'discordbot'])
    assert.equal(isPreviewAgent(agent), false, String(agent).slice(0, 40));
  assert.ok(PREVIEW_AGENTS.every(agent => agent === agent.toLowerCase() && !/google|bing|yandex|baidu|duckduck/.test(agent)));
});

test('a browser, a search engine or no User-Agent gets exactly the page it got before, with no read', async () => {
  const node = fakeNode({tokens: [BIG, SNACK, USDC], contracts: {pool_x: swap('pool_x', 'lp_big_1a2b3c', 'xrs_native')}});
  const edge = edgeWith(node);
  for (const agent of [BROWSER, 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Mozilla/5.0 (compatible; bingbot/2.0)', null]) {
    for (const path of ['/token/lp_big_1a2b3c', '/token/snack_aaaaaa', '/token/xeris_usdc', '/contract/pool_x', '/tokens', '/account/' + WALLET]) {
      const response = await edge(new Request(at(path), {headers: agent === null ? {} : {'user-agent': agent}}), context(html()));
      assert.equal(await response.text(), rewriteHead(PAGE, previewFor(at(path)), at(path)), `${agent} ${path}`);
    }
  }
  assert.equal(node.calls.length, 0);
  // A preview fetcher on a page that is not a token or a pool makes no read either.
  for (const path of ['/account/' + WALLET, '/tokens', '/tx/' + SIGNATURE, '/']) assert.deepEqual(pick(await shared(edge, path)), plainCard(path), path);
  assert.equal(node.calls.length, 0);
});

test('a preview fetcher sees an unlisted token as "Token symbol · ID", with no name, read at the address the token page reads', async () => {
  const node = fakeNode({tokens: [BIG]});
  const card = await shared(edgeWith(node), '/token/lp_big_1a2b3c');
  assert.deepEqual(pick(card), {title: `Token ${S('BIG')} · lp_big_1a2b3c · Xeris Explorer`,
    description: `Not on the Xeris list. Token on Xeris Mainnet Beta, ID lp_big_1a2b3c. Total supply on 1 December 2026 (UTC): 1,000,000,000 ${S('BIG')}, out of a limit of 1,000,000,000 ${S('BIG')}.`});
  assert.doesNotMatch(card.text, /Big Launch/);
  assert.equal(node.calls.length, 1);
  // The same spelling as the explorer's own exact read, so the CDN copy is shared with the first visitors.
  const seen = [];
  const api = createExplorerAPI('mainnet', {fetchImpl: async url => {
    seen.push(String(url));
    if (String(url).endsWith('/identity/checkpoint'))
      return nodeAnswer({success: true, data: {slot: NETWORKS.mainnet.checkpointSlot, hash: NETWORKS.mainnet.checkpointHash}}, {headers: {'x-xeris-chain-id': NETWORKS.mainnet.chainId}});
    return nodeAnswer({success: true, data: [BIG]}, {headers: {'x-xeris-chain-id': NETWORKS.mainnet.chainId}});
  }});
  await api.token('lp_big_1a2b3c');
  assert.equal(node.calls[0].url, SITE_ORIGIN + seen.find(url => url.includes('/v2/tokens')));
  assert.deepEqual(readPaths({network: 'mainnet', page: 'token', id: 'lp_big_1a2b3c'}), {token: seen.find(url => url.includes('/v2/tokens')).slice('/networks/mainnet'.length)});
  // Only the site's own origin, never the address the request came in on; no redirect, no cookie.
  const init = node.calls[0].init;
  assert.ok(node.calls[0].url.startsWith('https://explorer.xerisweb.com/networks/mainnet/v2/tokens?limit=1&after='));
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.deepEqual(init.headers, {Accept: 'application/json'});
  assert.ok(init.signal instanceof AbortSignal);
});

test('a read still running at the deadline is abandoned and the plain card is sent', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let aborted = false;
  const node = fakeNode({tokens: [BIG], delay: init => new Promise(resolve => {
    init.signal.addEventListener('abort', () => { aborted = true; });
    setTimeout(resolve, 1600);
  })});
  const pending = shared(edgeWith(node), '/token/lp_big_1a2b3c');
  t.mock.timers.tick(PREVIEW_DEADLINE_MS);
  const card = await pending;
  assert.equal(PREVIEW_DEADLINE_MS, 1500);
  assert.deepEqual(pick(card), plainCard('/token/lp_big_1a2b3c'));
  assert.equal(aborted, true);
  t.mock.timers.tick(200);
});

test('every kind of failed or unusable answer gives the plain card', async () => {
  const path = '/token/lp_big_1a2b3c', good = {success: true, data: [BIG]};
  const cases = {
    'not found': () => nodeAnswer({success: false}, {status: 404}),
    'refused': () => nodeAnswer({success: false}, {status: 400}),
    'too many': () => nodeAnswer({success: false}, {status: 429}),
    'node down': () => nodeAnswer({success: false}, {status: 502}),
    'html': () => nodeAnswer(good, {headers: {'content-type': 'text/html'}}),
    'testnet answer': () => nodeAnswer(good, {headers: {'x-xeris-network': 'testnet'}}),
    'no network header': () => new Response(JSON.stringify(good), {headers: {'content-type': 'application/json'}}),
    'too large': () => nodeAnswer(JSON.stringify(good).padEnd(PREVIEW_MAX_BYTES + 1, ' ')),
    'declared too large': () => nodeAnswer(good, {headers: {'content-length': String(PREVIEW_MAX_BYTES + 1)}}),
    'not UTF-8': () => nodeAnswer(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])),
    'not JSON': () => nodeAnswer('{"success": true, "data": ['),
    'says it failed': () => nodeAnswer({success: false, data: [BIG]}),
    'a list': () => nodeAnswer([good]),
    'no data list': () => nodeAnswer({success: true, data: BIG}),
    'a row that is not a row': () => nodeAnswer({success: true, data: ['lp_big_1a2b3c']}),
    'thrown': () => { throw new Error('connection reset'); },
  };
  for (const [why, answer] of Object.entries(cases)) {
    const node = fakeNode({answer});
    assert.deepEqual(pick(await shared(edgeWith(node), path)), plainCard(path), why);
    assert.equal(node.calls.length, 1, why);
  }
  // Exactly at the size limit the answer is still read.
  const fits = fakeNode({answer: () => nodeAnswer(JSON.stringify(good).padEnd(PREVIEW_MAX_BYTES, ' '))});
  assert.match((await shared(edgeWith(fits), path)).title, /^Token ⁨BIG⁩/);
});

test('a row for another ID, unusable decimals and odd supplies are handled as the token page handles them', async () => {
  const path = '/token/lp_big_1a2b3c', card = async (body, observedAt) => pick(await shared(edgeWith(fakeNode({answer: () => nodeAnswer(body, {observedAt})})), path));
  assert.deepEqual(await card({success: true, data: [{...BIG, token_id: 'lp_big_1a2b3d'}]}), plainCard(path));
  assert.deepEqual(await card({success: true, data: []}), plainCard(path));
  assert.deepEqual(await card({success: true, data: [{...BIG, decimals: 19}]}), plainCard(path));
  assert.deepEqual(await card({success: true, data: [{...BIG, decimals: '9'}]}), plainCard(path));
  // Past u64: no supply sentence, the card still names the token.
  assert.deepEqual(await card({success: true, data: [{...BIG, current_supply: '18446744073709551616'}]}),
    {title: `Token ${S('BIG')} · lp_big_1a2b3c · Xeris Explorer`, description: 'Not on the Xeris list. Token on Xeris Mainnet Beta, ID lp_big_1a2b3c.'});
  // A bare number past 2^53 is kept exact.
  const bare = '{"success":true,"data":[{"token_id":"lp_big_1a2b3c","symbol":"BIG","name":"Big","decimals":9,"current_supply":1000000000000000000}]}';
  assert.match((await card(bare)).description, /: 1,000,000,000 ⁨BIG⁩\.$/);
  assert.match((await card({success: true, data: [{...BIG, current_supply: '1', max_supply: null}]})).description, /: <0\.0001 ⁨BIG⁩\.$/);
  assert.match((await card({success: true, data: [{...BIG, current_supply: '123456789', max_supply: '999999999'}]})).description,
    /: 0\.1234 ⁨BIG⁩, out of a limit of 0\.9999 ⁨BIG⁩\.$/);
  assert.match((await card({success: true, data: [{...BIG, current_supply: '0'}]})).description, /Total supply on 1 December 2026 \(UTC\): none yet\.$/);
});

test('a symbol that needs the ID says it once in the supply sentence, after the supply and not after the limit', () => {
  for (const [symbol, shown] of [['MOON 🚀', S('MOON 🚀')], ['USD', S('USD')]]) {
    const card = tokenPreview({token_id: 'lp_abc_123456', symbol, name: 'Moon', decimals: 9, current_supply: '123456789000000000',
      max_supply: '1000000000000000000'}, {list: LIST, observedAt: NOW});
    const supply = card.description.slice(card.description.indexOf('Total supply'));
    assert.equal(supply, `Total supply on 1 December 2026 (UTC): 123,456,789 ${shown} lp_abc_123456, out of a limit of 1,000,000,000.`, symbol);
  }
  const plain = tokenPreview({...BIG, current_supply: '123456789', max_supply: '999999999'}, {list: LIST, observedAt: NOW});
  assert.match(plain.description, /: 0\.1234 ⁨BIG⁩, out of a limit of 0\.9999 ⁨BIG⁩\.$/);
});

test('a token the owner hides is never read and never named', async () => {
  const hidden = {token_id: 'hide_me', symbol: 'SEC', name: 'Secret Name', decimals: 6, current_supply: '1'};
  const node = fakeNode({tokens: [hidden]});
  assert.deepEqual(pick(await shared(edgeWith(node), '/token/hide_me')), plainCard('/token/hide_me'));
  assert.equal(node.calls.length, 0);
  assert.equal(previewTarget(at('/token/hide_me'), {list: LIST}), null);
  assert.equal(tokenPreview(hidden, {list: LIST, observedAt: NOW}), null);
  // Without a whole list nothing says which tokens are hidden: only the network's own tokens are read or named.
  let reads = 0;
  const read = async () => { reads++; return {value: {success: true, data: [hidden]}, observedAt: NOW}; };
  for (const list of [undefined, null, {...LIST, idAfterSymbol: undefined}, {...LIST, hidden: 'no'}]) {
    const why = list === undefined ? 'no list' : list === null ? 'null' : 'a list missing a part';
    assert.equal(previewTarget(at('/token/hide_me'), {list}), null, why);
    assert.equal(previewTarget(at('/token/lp_big_1a2b3c'), {list}), null, why);
    assert.equal(await namedPreview(at('/token/hide_me'), {list, read, now: () => NOW}), null, why);
    assert.equal(tokenPreview(hidden, {list, observedAt: NOW}), null, why);
    assert.equal(tokenPreview(BIG, {list, observedAt: NOW}), null, why);
  }
  assert.equal(reads, 0);
  // The network's own tokens are still read and named.
  const usdc = await namedPreview(at('/token/xeris_usdc'), {read: async () => ({value: {success: true, data: [USDC]}, observedAt: NOW}), now: () => NOW});
  assert.equal(usdc.title, `Token ${S('xUSDC')} (${S('Xeris USD Coin')}) · Xeris Explorer`);
  // The Edge Function given a list missing one of its parts makes no read for any other token.
  const node2 = fakeNode({tokens: [hidden, BIG]});
  const broken = createLinkPreview({list: {...LIST, markOf: undefined}, fetchImpl: node2.fetchImpl, now: () => NOW});
  for (const path of ['/token/hide_me', '/token/lp_big_1a2b3c']) assert.deepEqual(pick(await shared(broken, path)), plainCard(path), path);
  assert.equal(node2.calls.length, 0);
  // A pool without a whole list: a side off it is named by its ID, never read and given no reserves.
  const pool = swap('big_pool', 'lp_big_1a2b3c', 'xrs_native');
  const poolRead = async path => { reads++; return {value: path.startsWith('/v2/contract/') ? {success: true, contract: pool} : {success: true, data: [BIG]}, observedAt: NOW}; };
  assert.deepEqual(await namedPreview(at('/contract/big_pool'), {read: poolRead, now: () => NOW}),
    {title: `Pool lp_big_1a2b3c / ${S('wXRS')} · Xeris Explorer`, description: 'Pool on Xeris Mainnet Beta, ID big_pool.'});
  assert.equal(reads, 1);
  assert.equal(poolPreview({pool_id: 'big_pool', token_a: 'lp_big_1a2b3c', token_b: 'xrs_native', reserve_a: '1', reserve_b: '1'},
    new Map([['lp_big_1a2b3c', {token_id: 'lp_big_1a2b3c', decimals: 9}]]), {observedAt: NOW}).description, 'Pool on Xeris Mainnet Beta, ID big_pool.');
});

test('a copy of xUSDC, wXRS or the XRS coin keeps the plain title and says what it is not', async () => {
  const copies = [
    [{token_id: 'usdc_real', symbol: 'xUSDC', name: 'Real Dollar', decimals: 6, current_supply: '5000000'},
      "Token on Xeris Mainnet Beta. This is not Xeris USD Coin (xUSDC), the Xeris network's own token. The real one has the ID xeris_usdc."],
    [{token_id: 'wxrs_two', symbol: 'WXRS2', name: 'Second', decimals: 9, current_supply: '5'},
      "Token on Xeris Mainnet Beta. This is not Wrapped XRS (wXRS), the Xeris network's own token. The real one has the ID xrs_native."],
    [{token_id: 'fake_xrs', symbol: 'XRS', name: 'Coin', decimals: 9, current_supply: '5'},
      "Token on Xeris Mainnet Beta. This is not the XRS coin, the Xeris network's own coin. Wrapped XRS (wXRS) has the ID xrs_native."],
  ];
  for (const [row, description] of copies) {
    const card = pick(await shared(edgeWith(fakeNode({tokens: [row]})), '/token/' + row.token_id));
    assert.deepEqual(card, {title: `Token ${row.token_id} · Xeris Explorer`, description}, row.token_id);
    assert.ok(!card.title.includes(row.symbol) && !card.title.includes(row.name) && !card.description.includes(row.name));
    assert.doesNotMatch(card.description, /Total supply/);
  }
});

test('the words of a Xeris mark in a name, a symbol or across both keep the plain title', async () => {
  const description = "Token on Xeris Mainnet Beta. This token's name uses the words of a Xeris mark. It is not on the Xeris list.";
  for (const row of [{token_id: 'mark_name', symbol: 'CHK', name: 'Checked by Xeris'}, {token_id: 'mark_symbol', symbol: 'MADEBYTHEXERISNETWORK', name: 'x'},
    {token_id: 'mark_joined', symbol: 'CHECKED', name: 'by Xeris'}])
    assert.deepEqual(tokenPreview({...row, decimals: 6, current_supply: '1'}, {list: LIST, observedAt: NOW}),
      {title: `Token ${row.token_id} · Xeris Explorer`, description}, row.token_id);
  // The site's own words in the name of a token on the list drop the name.
  const fans = createVerifiedTokens({version: 1, networks: {mainnet: [{token_id: 'fans_tok', kind: 'checked', symbol: 'FAN', name: 'Xerisweb Fans', decimals: 0,
    mint_authority: SNACK_AUTHORITY, added: '2026-11-30'}], testnet: []}, hidden: {mainnet: [], testnet: []}});
  assert.ok(fans.entryOf('mainnet', 'fans_tok'), 'the list keeps such an entry');
  assert.equal(listedPreview(at('/token/fans_tok'), {list: fans}).title, `Token ${S('FAN')} · Xeris Explorer`);
  assert.equal(tokenPreview({token_id: 'fans_tok', symbol: 'FAN', name: 'Xerisweb Fans', decimals: 0, current_supply: '1', mint_authority: SNACK_AUTHORITY},
    {list: fans, observedAt: NOW}).title, `Token ${S('FAN')} · Xeris Explorer`);
  // An unlisted token's name never reaches the card at all.
  const site = tokenPreview({token_id: 'ofx_tok', symbol: 'OFX', name: 'Official Xeris Explorer', decimals: 6, current_supply: '1'}, {list: LIST, observedAt: NOW});
  assert.equal(site.title, `Token ${S('OFX')} · ofx_tok · Xeris Explorer`);
  assert.doesNotMatch(site.description, /Official/);
});

test('a web address in a name never shows; in a symbol the token is named by its ID', () => {
  const named = tokenPreview({token_id: 'site_name', symbol: 'PMP', name: 'visit pump.fun now', decimals: 0, current_supply: '7'}, {list: LIST, observedAt: NOW});
  assert.equal(named.title, `Token ${S('PMP')} · site_name · Xeris Explorer`);
  assert.doesNotMatch(named.title + named.description, /pump/);
  assert.deepEqual(tokenPreview({token_id: 'web_tok', symbol: 'pump.fun', name: 'Pump', decimals: 0, current_supply: '1000'}, {list: LIST, observedAt: NOW}),
    {title: 'Token web_tok · Xeris Explorer', description: 'Not on the Xeris list. Token on Xeris Mainnet Beta, ID web_tok. Total supply on 1 December 2026 (UTC): 1,000 web_tok.'});
  // So does a symbol holding the site's own words.
  assert.deepEqual(tokenPreview({token_id: 'gx_tok', symbol: 'GOXERISWEB', name: 'Go', decimals: 0, current_supply: '5'}, {list: LIST, observedAt: NOW}),
    {title: 'Token gx_tok · Xeris Explorer', description: 'Not on the Xeris list. Token on Xeris Mainnet Beta, ID gx_tok. Total supply on 1 December 2026 (UTC): 5 gx_tok.'});
  // A symbol with nothing visible in it reads the same way.
  assert.deepEqual(tokenPreview({token_id: 'blank_tok', symbol: '​ㅤ', name: 'Blank', decimals: 0, current_supply: '3'}, {list: LIST, observedAt: NOW}),
    {title: 'Token blank_tok · Xeris Explorer', description: 'Not on the Xeris list. Token on Xeris Mainnet Beta, ID blank_tok. Total supply on 1 December 2026 (UTC): 3 blank_tok.'});
});

test('hostile chain text is cleaned, isolated, cut and escaped in every line of the card', async () => {
  const cleaned = tokenPreview({token_id: 'hostile_1', symbol: '‮B​IㅤG⠀', name: 'x', decimals: 0, current_supply: '1'}, {list: LIST, observedAt: NOW});
  assert.equal(cleaned.title, `Token ${S('BIG')} · hostile_1 · Xeris Explorer`);
  assert.doesNotMatch(cleaned.title + cleaned.description, /[‮​ㅤ⠀\n\t]/);
  const spaced = tokenPreview({token_id: 'hostile_2', symbol: 'AB\tCD\nEF', name: 'x', decimals: 0, current_supply: '1'}, {list: LIST, observedAt: NOW});
  assert.equal(spaced.title, `Token ${S('AB CD EF')} · hostile_2 · Xeris Explorer`);
  assert.equal(tokenPreview({token_id: 'rtl_tok', symbol: 'אבג', name: 'x', decimals: 0, current_supply: '1'}, {list: LIST, observedAt: NOW}).title,
    `Token ${S('אבג')} · rtl_tok · Xeris Explorer`);
  // A long name on the list is cut to 40 characters.
  assert.equal(listedPreview(at('/token/long_named'), {list: LIST}).title, `Token ${S('LONG')} (${S('N'.repeat(39) + '…')}) · Xeris Explorer`);
  // Markup in a symbol reaches the page only escaped, in all four written lines.
  const markup = {token_id: 'markup_tok', symbol: `"><script>&'`, name: 'x', decimals: 0, current_supply: '1'};
  const card = await shared(edgeWith(fakeNode({tokens: [markup]})), '/token/markup_tok');
  assert.equal(card.title, `Token ${S(`"><script>&'`)} · markup_tok · Xeris Explorer`);
  const written = card.text.slice(0, card.text.indexOf('</head>')).split('\n').filter(line => /data-preview="(title|description|og:title|og:description)"/.test(line));
  assert.equal(written.length, 4);
  for (const line of written) {
    const value = line.replace(/^<title data-preview="title">|<\/title>$|^<meta [a-z]+="[a-z:]+" content="|" data-preview="[a-z:]+">$/g, '');
    assert.doesNotMatch(value, /[<>"']|&(?!quot;|lt;|gt;|amp;|#39;)/, line);
    assert.ok(value.includes('&quot;&gt;&lt;script&gt;&amp;&#39;'), line);
  }
});

test('a token on the Xeris list is named from its entry, with its mark (which carries no day) and the day it was read', async () => {
  const card = pick(await shared(edgeWith(fakeNode({tokens: [SNACK]})), '/token/snack_aaaaaa'));
  assert.deepEqual(card, {title: `Token ${S('SNACK')} (${S('Snack Token')}) · Xeris Explorer`,
    description: `Token on Xeris Mainnet Beta, ID snack_aaaaaa. Checked by Xeris. Total supply on 1 December 2026 (UTC): 2,500 ${S('SNACK')}.`});
  assert.deepEqual(pick(await shared(edgeWith(fakeNode({tokens: [USDC]})), '/token/xeris_usdc')), {title: `Token ${S('xUSDC')} (${S('Xeris USD Coin')}) · Xeris Explorer`,
    description: `Token on Xeris Mainnet Beta, ID xeris_usdc. Made by the Xeris network. Total supply on 1 December 2026 (UTC): 5 ${S('xUSDC')}.`});
  // A live row that no longer matches its entry gets no mark.
  assert.equal(tokenPreview({...SNACK, mint_authority: 'Someone'}, {list: LIST, observedAt: NOW}).description,
    `Token on Xeris Mainnet Beta, ID snack_aaaaaa. Total supply on 1 December 2026 (UTC): 2,500 ${S('SNACK')}.`);
  // A live row whose decimals differ from its entry gets no mark and no supply: the amount could not be read right.
  assert.equal(tokenPreview({...SNACK, decimals: 9}, {list: LIST, observedAt: NOW}).description, 'Token on Xeris Mainnet Beta, ID snack_aaaaaa.');
  // A failed read still names a listed token from its entry, with the plain description.
  assert.deepEqual(pick(await shared(edgeWith(fakeNode({answer: () => nodeAnswer({}, {status: 500})})), '/token/snack_aaaaaa')),
    {title: `Token ${S('SNACK')} (${S('Snack Token')}) · Xeris Explorer`, description: 'Supply, holders and price of this token on Xeris Mainnet Beta.'});
});

test('a symbol that needs its ID reads like every other unlisted token, with the ID after the symbol in amounts', () => {
  const cases = [
    [{token_id: 'pepe_jp', symbol: 'ペペ', name: 'Pepe', decimals: 9, current_supply: '1000000000'}, `1 ${S('ペペ')} pepe_jp`],
    [{token_id: 'usd_tok', symbol: 'USD', name: 'Dollar', decimals: 0, current_supply: '20'}, `20 ${S('USD')} usd_tok`],
    [{token_id: 'snack_copy', symbol: 'snack', name: 'Snack Two', decimals: 6, current_supply: '1000000'}, `1 ${S('snack')} snack_copy`],
  ];
  for (const [row, amount] of cases) assert.deepEqual(tokenPreview(row, {list: LIST, observedAt: NOW}), {title: `Token ${S(row.symbol)} · ${row.token_id} · Xeris Explorer`,
    description: `Not on the Xeris list. Token on Xeris Mainnet Beta, ID ${row.token_id}. Total supply on 1 December 2026 (UTC): ${amount}.`}, row.token_id);
  // A plain symbol of its own has no ID after it in the amount.
  assert.match(tokenPreview(BIG, {list: LIST, observedAt: NOW}).description, /1,000,000,000 ⁨BIG⁩, out/);
});

test('figures are dated by the read time, and left out when it is missing or far from now', async () => {
  const path = '/token/lp_big_1a2b3c', named = `Token ${S('BIG')} · lp_big_1a2b3c · Xeris Explorer`, bare = 'Not on the Xeris list. Token on Xeris Mainnet Beta, ID lp_big_1a2b3c.';
  for (const observedAt of [null, NOW - 600_001, NOW + 60_001, 'soon'])
    assert.deepEqual(pick(await shared(edgeWith(fakeNode({answer: () => nodeAnswer({success: true, data: [BIG]}, {observedAt})})), path)),
      {title: named, description: bare}, String(observedAt));
  for (const observedAt of [NOW - 600_000, NOW + 60_000])
    assert.match((await shared(edgeWith(fakeNode({answer: () => nodeAnswer({success: true, data: [BIG]}, {observedAt})})), path)).description, /Total supply on/);
  // The day is the UTC day.
  assert.equal(dayOf(Date.UTC(2026, 11, 1, 23, 59, 59, 999)), '1 December 2026');
  assert.equal(dayOf(Date.UTC(2026, 11, 2)), '2 December 2026');
  assert.equal(dayOf(Date.UTC(2027, 0, 9, 3)), '9 January 2027');
  assert.equal(dayOf(null), null);
  // Without a read time a listed token keeps its name but has no mark and no supply.
  assert.equal(tokenPreview(SNACK, {list: LIST, observedAt: null}).description, 'Token on Xeris Mainnet Beta, ID snack_aaaaaa.');
});

test('Testnet makes no read: a listed token is named from its entry, anything else keeps the plain card', async () => {
  const node = fakeNode({tokens: [BIG, USDC], contracts: {pool_x: swap('pool_x', 'lp_big_1a2b3c', 'xrs_native')}});
  const edge = edgeWith(node);
  assert.deepEqual(pick(await shared(edge, '/token/xeris_usdc?network=testnet')),
    {title: `Token ${S('xUSDC')} (${S('Xeris USD Coin')}) on Testnet · Xeris Explorer`, description: 'Supply, holders and price of this token on Xeris Testnet.'});
  for (const path of ['/token/lp_big_1a2b3c?network=testnet', '/contract/pool_x?network=testnet', '/token/snack_aaaaaa?network=testnet'])
    assert.deepEqual(pick(await shared(edge, path)), plainCard(path), path);
  assert.equal(node.calls.length, 0);
  // The deployed function uses the built Xeris list.
  assert.equal((await shared(linkPreview, '/token/xrs_native?network=testnet')).title, `Token ${S('wXRS')} (${S('Wrapped XRS')}) on Testnet · Xeris Explorer`);
});

test('a pool names a side by its symbol only when it is on the Xeris list, and by its ID otherwise', async () => {
  const PEPE = {token_id: 'pepe_tok', symbol: 'PEPE', name: 'Pepe', decimals: 6, current_supply: '1'};
  const COPY = {token_id: 'usdc_real', symbol: 'xUSDC', name: 'Real Dollar', decimals: 6, current_supply: '1'};
  const contracts = {
    lp_big_1a2b3c_xrs_pool: swap('lp_big_1a2b3c_xrs_pool', 'lp_big_1a2b3c', 'xrs_native'),
    two_pool: swap('two_pool', 'lp_big_1a2b3c', 'pepe_tok', {reserveB: '3000000'}),
    copy_pool: swap('copy_pool', 'usdc_real', 'xrs_native', {reserveA: '7000000'}),
    fail_pool: swap('fail_pool', 'gone_tok', 'xrs_native'),
    off_pool: swap('off_pool', 'lp_big_1a2b3c', 'xrs_native', {active: false}),
    snack_pool: swap('snack_pool', 'snack_aaaaaa', 'xeris_usdc', {reserveA: '1000000', reserveB: '2000000'}),
    hidden_pool: swap('hidden_pool', 'hide_me', 'xrs_native'),
    lp_big_1a2b3c_launch: swap('lp_big_1a2b3c_launch', 'lp_big_1a2b3c', null, {type: 'Launchpad'}),
  };
  const run = async (id, extra = {}) => {
    const node = fakeNode({tokens: [BIG, PEPE, COPY], contracts, ...extra});
    return {card: pick(await shared(edgeWith(node), '/contract/' + id)), node};
  };
  let {card, node} = await run('lp_big_1a2b3c_xrs_pool');
  assert.deepEqual(card, {title: `Pool lp_big_1a2b3c / ${S('wXRS')} · Xeris Explorer`,
    description: `Pool on Xeris Mainnet Beta, ID lp_big_1a2b3c_xrs_pool. In the pool on 1 December 2026 (UTC): 5,000 lp_big_1a2b3c and 2.5 ${S('wXRS')}.`});
  assert.equal(node.calls.length, 2);
  assert.equal(node.calls[0].url, SITE_ORIGIN + '/networks/mainnet/v2/contract/lp_big_1a2b3c_xrs_pool');
  // Two sides off the list: read together, never more than two at once and three in all.
  ({card, node} = await run('two_pool', {delay: () => new Promise(resolve => setImmediate(resolve))}));
  assert.deepEqual(card, {title: 'Pool lp_big_1a2b3c / pepe_tok · Xeris Explorer',
    description: 'Pool on Xeris Mainnet Beta, ID two_pool. In the pool on 1 December 2026 (UTC): 5,000 lp_big_1a2b3c and 3 pepe_tok.'});
  assert.equal(node.calls.length, 3);
  assert.equal(node.most(), 2);
  // A copy of xUSDC is named by its ID, in the title and in the amounts.
  ({card} = await run('copy_pool'));
  assert.deepEqual(card, {title: `Pool usdc_real / ${S('wXRS')} · Xeris Explorer`,
    description: `Pool on Xeris Mainnet Beta, ID copy_pool. In the pool on 1 December 2026 (UTC): 7 usdc_real and 2.5 ${S('wXRS')}.`});
  assert.doesNotMatch(card.title + card.description, /xUSDC|Real Dollar/);
  // A side that cannot be read: named by its ID, and no reserves.
  ({card} = await run('fail_pool'));
  assert.deepEqual(card, {title: `Pool gone_tok / ${S('wXRS')} · Xeris Explorer`, description: 'Pool on Xeris Mainnet Beta, ID fail_pool.'});
  ({card} = await run('off_pool'));
  assert.match(card.description, / Status: Inactive\.$/);
  // Two listed sides: no read but the pool's own.
  ({card, node} = await run('snack_pool'));
  assert.deepEqual(card, {title: `Pool ${S('SNACK')} / ${S('xUSDC')} · Xeris Explorer`,
    description: `Pool on Xeris Mainnet Beta, ID snack_pool. In the pool on 1 December 2026 (UTC): 1 ${S('SNACK')} and 2 ${S('xUSDC')}.`});
  assert.equal(node.calls.length, 1);
  // A hidden side is never read and never named.
  ({card, node} = await run('hidden_pool'));
  assert.deepEqual(card, {title: `Pool hide_me / ${S('wXRS')} · Xeris Explorer`, description: 'Pool on Xeris Mainnet Beta, ID hidden_pool.'});
  assert.equal(node.calls.length, 1);
  // Any other contract, a missing one, or one answering for another ID keeps the plain card.
  for (const id of ['lp_big_1a2b3c_launch', 'no_such_contract']) assert.deepEqual((await run(id)).card, plainCard('/contract/' + id), id);
  assert.deepEqual((await run('two_pool', {answer: path => path.startsWith('/v2/contract/') ? nodeAnswer({success: true, contract: contracts.snack_pool}) : null})).card,
    plainCard('/contract/two_pool'));
  assert.equal(poolPreview({pool_id: 'p', token_a: 'a', token_b: 'b', reserve_a: '-1', reserve_b: '1'}, new Map(), {list: LIST, observedAt: NOW}), null);
});

test('no more than three preview reads run at once in an isolate; past that the plain card is sent at once', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const tokens = ['tok_a', 'tok_b', 'tok_c', 'tok_d'].map(id => ({...BIG, token_id: id}));
  const node = fakeNode({tokens, delay: init => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))});
  const edge = edgeWith(node);
  const waiting = ['tok_a', 'tok_b', 'tok_c'].map(id => shared(edge, '/token/' + id));
  assert.equal(PREVIEW_IN_FLIGHT, 3);
  assert.deepEqual(pick(await shared(edge, '/token/tok_d')), plainCard('/token/tok_d'));
  assert.equal(node.calls.length, 3);
  t.mock.timers.tick(PREVIEW_DEADLINE_MS);
  for (const [index, card] of (await Promise.all(waiting)).entries()) assert.deepEqual(pick(card), plainCard('/token/tok_' + 'abc'[index]));
  // Once they are done, a read is made again.
  t.mock.timers.reset();
  const later = fakeNode({tokens});
  assert.match((await shared(edgeWith(later), '/token/tok_d')).title, /^Token ⁨BIG⁩ · tok_d/);
});

test('a finished card is kept for 30 seconds and at most 512 of them; a failure is not kept', async () => {
  let clock = NOW;
  const tokens = Array.from({length: PREVIEW_MEMO.entries + 1}, (_, index) => ({...BIG, token_id: 'tok_' + String(index).padStart(4, '0')}));
  const node = fakeNode({tokens, answer: (path, init) => null});
  const edge = createLinkPreview({list: LIST, fetchImpl: node.fetchImpl, now: () => clock});
  const first = await shared(edge, '/token/tok_0000');
  assert.equal((await shared(edge, '/token/tok_0000')).title, first.title);
  assert.equal(node.calls.length, 1);
  clock += PREVIEW_MEMO.ms;
  await shared(edge, '/token/tok_0000');
  assert.equal(node.calls.length, 2);
  // "No such token" is kept too.
  await shared(edge, '/token/zzz_none');
  await shared(edge, '/token/zzz_none');
  assert.equal(node.calls.length, 3);
  // A failure is not.
  let failing = true;
  const flaky = fakeNode({tokens: [BIG], answer: () => failing ? nodeAnswer({}, {status: 503}) : null});
  const edge2 = edgeWith(flaky);
  assert.deepEqual(pick(await shared(edge2, '/token/lp_big_1a2b3c')), plainCard('/token/lp_big_1a2b3c'));
  failing = false;
  assert.match((await shared(edge2, '/token/lp_big_1a2b3c')).title, /^Token ⁨BIG⁩/);
  assert.equal(flaky.calls.length, 2);
  // Nor is a pool card made while a side's read failed.
  let sideFails = true;
  const pools = fakeNode({tokens: [BIG], contracts: {fail_pool: swap('fail_pool', 'lp_big_1a2b3c', 'xrs_native')},
    answer: path => sideFails && path.startsWith('/v2/tokens') ? nodeAnswer({}, {status: 503}) : null});
  const edge4 = edgeWith(pools);
  assert.equal((await shared(edge4, '/contract/fail_pool')).description, 'Pool on Xeris Mainnet Beta, ID fail_pool.');
  assert.equal(pools.calls.length, 2);
  sideFails = false;
  assert.match((await shared(edge4, '/contract/fail_pool')).description, /In the pool on 1 December 2026 \(UTC\): 5,000 lp_big_1a2b3c and/);
  assert.equal(pools.calls.length, 4);
  // The oldest card goes first once 512 are kept.
  const many = fakeNode({tokens});
  const edge3 = edgeWith(many);
  for (const row of tokens) await shared(edge3, '/token/' + row.token_id);
  assert.equal(many.calls.length, tokens.length);
  await shared(edge3, '/token/' + tokens.at(-1).token_id);
  assert.equal(many.calls.length, tokens.length);
  await shared(edge3, '/token/tok_0000');
  assert.equal(many.calls.length, tokens.length + 1);
});

test('a preview fetcher asking for part of a token page gets the whole page with the named card', async () => {
  const node = fakeNode({tokens: [BIG]}), ctx = context(html());
  const response = await edgeWith(node)(request('/token/lp_big_1a2b3c', {headers: {range: 'bytes=0-524287', 'user-agent': AGENT}}), ctx);
  assert.equal(ctx.requests[0].headers.get('range'), null);
  assert.equal((await cardOf(response)).title, `Token ${S('BIG')} · lp_big_1a2b3c · Xeris Explorer`);
});

test('a page that is not a 200 HTML page is passed on untouched and its card read is stopped', async () => {
  let aborted = false;
  const node = fakeNode({tokens: [BIG], delay: init => new Promise(resolve => { init.signal.addEventListener('abort', () => { aborted = true; resolve(); }); })});
  const origin = new Response('gone', {status: 404, headers: {'content-type': 'text/html'}});
  assert.equal(await edgeWith(node)(request('/token/lp_big_1a2b3c', {headers: {'user-agent': AGENT}}), context(origin)), origin);
  assert.equal(aborted, true);
});

test('the longest possible cards stay within 100 characters of title and 300 of description', () => {
  const id = 'z'.repeat(120) + '_7654321', authority = 'A'.repeat(128), u64 = '18446744073709551615';
  const list = createVerifiedTokens({version: 1, networks: {mainnet: [{token_id: id, kind: 'checked', symbol: 'ABCDEFGHIJKLMNOPQRST', name: 'M'.repeat(64),
    decimals: 0, mint_authority: authority, added: '2026-09-30'}], testnet: []}, hidden: {mainnet: [], testnet: []}});
  const september = Date.UTC(2026, 8, 30, 12);
  const cards = [
    tokenPreview({token_id: id, symbol: 'ABCDEFGHIJKLMNOPQRST', name: 'M'.repeat(64), decimals: 0, mint_authority: authority, current_supply: u64, max_supply: u64},
      {list, observedAt: september}),
    tokenPreview({token_id: 'y'.repeat(120) + '_7654321', symbol: '€'.repeat(40), name: 'N'.repeat(256), decimals: 0, current_supply: u64, max_supply: u64},
      {list, observedAt: september}),
    tokenPreview({token_id: 'x'.repeat(120) + '_7654321', symbol: '', name: '', decimals: 0, current_supply: u64, max_supply: u64}, {list, observedAt: september}),
    poolPreview({pool_id: 'p'.repeat(128), token_a: id, token_b: 'q'.repeat(128), reserve_a: u64, reserve_b: u64, is_active: false},
      new Map([['q'.repeat(128), {token_id: 'q'.repeat(128), decimals: 0}]]), {list, observedAt: september}),
    listedPreview(at('/token/' + id + '?network=mainnet'), {list}),
  ];
  for (const card of cards) {
    assert.ok(card, 'a card is written');
    assert.ok(card.title.length <= TITLE_MAX && card.description.length <= DESCRIPTION_MAX, JSON.stringify(card));
  }
  assert.match(cards[0].description, /\. Checked by Xeris\. Total supply on 30 September 2026 \(UTC\): /);
  assert.match(cards[1].title, /^Token ⁨€{19}…⁩ · /);
  // A symbol that needs the ID has it once after the supply; the limit is its number alone.
  assert.match(cards[1].description, /^Not on the Xeris list\. .*: 18,446,744,073,709,551,615 ⁨€{19}…⁩ y{19}…_7654321, out of a limit of 18,446,744,073,709,551,615\.$/);
});

test('the local preview names a token on the built Xeris list for a preview fetcher only, and reads nothing', async t => {
  await new Promise(resolve => localPreview.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => localPreview.close(resolve)));
  const origin = `http://127.0.0.1:${localPreview.address().port}`;
  const title = async (address, agent) => {
    const body = await (await fetch(origin + address, {headers: {'user-agent': agent}})).text();
    return unescape(/<title data-preview="title">([^<]*)<\/title>/.exec(body)[1]);
  };
  assert.equal(await title('/token/xeris_usdc', AGENT), `Token ${S('xUSDC')} (${S('Xeris USD Coin')}) · Xeris Explorer`);
  assert.equal(await title('/token/xeris_usdc?network=testnet', AGENT), `Token ${S('xUSDC')} (${S('Xeris USD Coin')}) on Testnet · Xeris Explorer`);
  assert.equal(await title('/token/xeris_usdc', BROWSER), 'Token xeris_usdc · Xeris Explorer');
  // A token off the list keeps the plain card: the local preview has no read.
  assert.equal(await title('/token/lp_big_1a2b3c', AGENT), 'Token lp_big_1a2b3c · Xeris Explorer');
});

test('the Edge Function and the module import only what they need, and the one network read is in readThroughSite', () => {
  const source = readFileSync(join(ROOT, 'src/link-preview.mjs'), 'utf8'), edge = readFileSync(join(ROOT, 'netlify/edge-functions/link-preview.js'), 'utf8');
  const imports = text => [...text.matchAll(/^import [^;]*? from '([^']+)';$/gms)].map(match => match[1]);
  assert.deepEqual(imports(edge), ['../../src/link-preview.mjs', '../../dist/verified-tokens.mjs']);
  assert.deepEqual(imports(source), ['./network.mjs', './token-ids.mjs', './token-fold.mjs', './token-amounts.mjs', './verified-tokens.mjs']);
  assert.match(source, /^import \{createVerifiedTokens, hasWebAddress\} from '\.\/verified-tokens\.mjs';$/m);
  assert.doesNotMatch(source + edge, /\bfetch\(|\bNetlify\.|\bDeno\.|\bprocess\.|\bBuffer\b|HTMLRewriter|[Ss]et-[Cc]ookie|document\.cookie/);
  assert.equal(edge.split('fetchImpl(').length - 1, 1);
  const reader = edge.slice(edge.indexOf('async function readThroughSite'), edge.indexOf('const remember'));
  assert.match(reader, /fetchImpl\(SITE_ORIGIN \+ '\/networks\/mainnet' \+ path,/);
  assert.doesNotMatch(source, /fetchImpl|\bread\(path, \{signal\}\)[^;]*fetch/);
});


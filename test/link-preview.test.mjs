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
  MAX_PAGE_BYTES, DEFAULT_NETWORK} from '../src/link-preview.mjs';
import linkPreview, {createLinkPreview} from '../netlify/edge-functions/link-preview.js';
import {NETWORKS, DEFAULT_NETWORK as PAGE_DEFAULT_NETWORK} from '../src/network.mjs';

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
    ['/watchlist', 'Watchlist · Xeris Explorer', 'Follow the wallets you care about. The list stays in your own browser.'],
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

test('the Edge Function and the module stay free of platform imports', () => {
  const source = readFileSync(join(ROOT, 'src/link-preview.mjs'), 'utf8'), edge = readFileSync(join(ROOT, 'netlify/edge-functions/link-preview.js'), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.deepEqual([...edge.matchAll(/^import .* from '([^']+)';$/gm)].map(match => match[1]), ['../../src/link-preview.mjs']);
  assert.doesNotMatch(source + edge, /\bfetch\(|\bNetlify\.|\bDeno\.|\bprocess\.|\bBuffer\b|HTMLRewriter|[Ss]et-[Cc]ookie/);
});

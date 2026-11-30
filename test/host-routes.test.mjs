// The host's address rules (netlify.toml [[redirects]]) and the
// local preview that follows them. No network: the preview is only asked for pages and files.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {readPageRules, resolveStatic, server} from '../preview.mjs';
import {PREVIEW_PATHS} from '../src/link-preview.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOML = readFileSync(join(ROOT, 'netlify.toml'), 'utf8');
const RULES = readPageRules(TOML);
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'dist/build-manifest.json'), 'utf8'));
const published = relative => Object.hasOwn(MANIFEST.files, relative);
// The link-preview addresses plus the archive pages, whose /history/* already covers /history/blocks.
const PAGES = [...new Set([...PREVIEW_PATHS.filter(page => !page.startsWith('/history/')), '/history', '/history/*'])];
const WALLET = '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj';
// Every [[redirects]] block, functions included, in order.
const redirects = TOML.replace(/^\s*#.*$/gm, '').split(/^\[\[redirects\]\]\s*$/m).slice(1).map(block => block.split(/^\[/m)[0]);

test('netlify.toml answers every page address with the page and 200, and everything else with status 404', () => {
  assert.ok(RULES, 'the page rules parse');
  const pages = RULES.filter(rule => rule.status === 200);
  assert.deepEqual(pages.map(rule => rule.from).sort(), [...PAGES].sort(), 'the 200 rules are the link-preview addresses plus /history and /history/*');
  for (const rule of RULES) {
    assert.equal(rule.to, '/index.html', rule.from);
    // Forced, a rule would hide published files such as robots.txt behind the page.
    assert.equal(rule.force, false, rule.from);
  }
  assert.deepEqual(RULES.at(-1), {from: '/*', to: '/index.html', status: 404, force: false}, 'the last rule is the 404 one');
  assert.equal(RULES.filter(rule => rule.from === '/*').length, 1);
  assert.match(redirects.at(-1), /from = "\/\*"/, 'nothing comes after the 404 rule');
});

test('the shorter /api addresses, which the host never applied, are gone from the host and the preview alike', () => {
  const live = TOML.replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(live, /"\/api\//, 'no redirect or header rule names /api/...');
  assert.equal(redirects.filter(block => /\/\.netlify\/functions\//.test(block)).length, 1, 'only /networks/* is rewritten to a Function');
  const preview = readFileSync(join(ROOT, 'preview.mjs'), 'utf8');
  assert.doesNotMatch(preview, /'\/api\/(rates|history)/, 'the preview does not serve /api addresses the host does not');
});

test('every route the explorer draws is a page address on the host', async () => {
  const bundle = readFileSync(join(ROOT, 'dist/assets/explorer-ui.js'), 'utf8');
  const routes = [...new Set([...bundle.matchAll(/path:"(\/[^"]*)"/g)].map(match => match[1]))];
  assert.ok(routes.length >= 15, 'routes are found in the compiled views');
  for (const route of routes) {
    const sample = route.replace(/:[A-Za-z]+/g, WALLET);
    assert.deepEqual(await resolveStatic(sample, RULES, async () => false), {file: 'index.html', status: 200}, route);
  }
  for (const page of [...PAGES, ...PREVIEW_PATHS]) {
    const sample = page.replace('*', WALLET);
    assert.deepEqual(await resolveStatic(sample, RULES, async () => false), {file: 'index.html', status: 200}, page);
    if (page !== '/' && !page.endsWith('*')) assert.equal((await resolveStatic(page + '/', RULES, async () => false)).status, 200, page + '/');
  }
});

test('every file the build publishes is served as itself, and a missing file or unknown address answers 404', async () => {
  const files = Object.keys(MANIFEST.files);
  for (const name of ['robots.txt', 'og.png', 'index.html', 'favicon.ico', 'assets/explorer-ui.js', 'bootstrap.mjs']) assert.ok(files.includes(name), name);
  for (const name of files) assert.deepEqual(await resolveStatic('/' + name, RULES, async relative => published(relative)), {file: name, status: 200}, name);
  // Files a later build may publish are served the same way, whatever their address.
  for (const name of ['names.json', 'fonts/inter-latin.woff2', 'sitemap.xml', 'account/notes.txt', 'history/data.json'])
    assert.deepEqual(await resolveStatic('/' + name, RULES, async relative => relative === name), {file: name, status: 200}, name);
  for (const address of ['/robots.txt', '/sitemap.xml', '/assets/nope.js', '/locales/xx.json', '/foo', '/acount/x', '/api/rates', '/api/history/coverage', '/history-x', '/tokensx'])
    assert.deepEqual(await resolveStatic(address, RULES, async () => false), {file: 'index.html', status: 404}, address);
});

test('the preview falls back to its old answers when the page rules cannot be read', async () => {
  for (const broken of ['', 'not toml', '[[redirects]]\n  from = "/a/:id"\n  to = "/index.html"\n  status = 200\n', '[[redirects]]\n  from = "/a"\n  to = "/index.html"\n  status = 302\n',
    '[[redirects]]\n  from = "/a"\n  status = 200\n']) assert.equal(readPageRules(broken), null, JSON.stringify(broken));
  assert.deepEqual(await resolveStatic('/anything', null, async () => false), {file: 'index.html', status: 200});
  assert.deepEqual(await resolveStatic('/robots.txt', null, async () => false), {file: 'robots.txt', status: 200});
});

test('the running preview answers pages, files and unknown addresses as the host does', async t => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = async address => { const response = await fetch(origin + address); return {status: response.status, type: response.headers.get('content-type'), body: await response.text()}; };
  const page = await get('/account/' + WALLET);
  assert.equal(page.status, 200);
  assert.match(page.body, /<title data-preview="title">Wallet 8TfDYQe6/, 'a page gets its link preview');
  const robots = await get('/robots.txt');
  assert.deepEqual([robots.status, robots.type], [200, 'text/plain']);
  assert.ok(robots.body.startsWith('User-agent: *'));
  assert.equal((await get('/og.png')).type, 'image/png');
  for (const address of ['/foo', '/assets/nope.js', '/api/rates', '/api/history/coverage']) {
    const missing = await get(address);
    assert.deepEqual([missing.status, missing.type], [404, 'text/html'], address);
    assert.match(missing.body, /<title data-preview="title">Xeris Explorer</, 'an unknown address keeps the default head');
  }
});

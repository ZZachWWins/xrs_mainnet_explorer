#!/usr/bin/env node
// Opens token pages on a preview and counts what each page asks the network for.
// Use: node scripts/scale-check.mjs [/path ...]   against scripts/scale-preview.mjs on port 8780, or
//      SCALE_BASE=http://127.0.0.1:<port> node scripts/scale-check.mjs. One line per page; exit 1 when a page
//      fails to load, walks a whole list or asks for more than SCALE_BUDGET reads of one kind.
import {createRequire} from 'node:module';
const {chromium} = createRequire(import.meta.url)('playwright');
const BASE = process.env.SCALE_BASE || process.env.SHOT_BASE || 'http://127.0.0.1:8780';
const BUDGET = Number(process.env.SCALE_BUDGET || 40);   // most reads any one page may make
const pages = process.argv.slice(2).length ? process.argv.slice(2) : [
  '/tokens', '/tokens?after=lp_n0499999_zzzzzz', '/tokens?q=BIG', '/token/xeris_usdc', '/token/lp_zbig_aaaaaa',
  '/token/lp_zmvmnt_764612', '/token/lp_zopen_bbbbbb', '/token/copy_xusdc', '/token/fake_xrs', '/token/verified_by',
  '/token/lp_n0500000_78f2a1', '/token/no_such_token_here', '/pools', '/contracts', '/contract/lp_zbig_aaaaaa_xrs_pool',
  '/contract/zopen_bbbbbb', '/contract/xrs-xusdc-mainnet-v1',
];
const kind = url => {
  const u = new URL(url), p = decodeURIComponent(u.pathname);
  if (p.startsWith('/.netlify/functions/history/')) return 'archive';
  const m = /^\/networks\/(mainnet|testnet)(\/.*)$/.exec(p); if (!m) return null;
  const r = m[2];
  if (r === '/v2/tokens') return 'tokens'; if (r === '/v2/pools') return 'pools'; if (r === '/v2/contracts') return 'contracts';
  if (/^\/v2\/token\/.+\/holders$/.test(r)) return 'holders'; if (/^\/v2\/contract\/[^/]+$/.test(r)) return 'contract';
  return 'other';
};
const browser = await chromium.launch();
let failed = false;
for (const target of pages) {
  const context = await browser.newContext({viewport: {width: 1360, height: 900}});
  const page = await context.newPage();
  const counts = {}; const lists = []; const errors = [];
  page.on('request', request => { const k = kind(request.url()); if (!k) return; counts[k] = (counts[k] || 0) + 1;
    if (['tokens', 'pools', 'contracts'].includes(k)) lists.push(new URL(request.url()).search); });
  page.on('pageerror', error => errors.push(String(error).slice(0, 160)));
  // A path that names its network keeps it ("/tokens?network=testnet"); every other page is opened on Mainnet.
  const url = BASE + target + (/[?&]network=/.test(target) ? '' : (target.includes('?') ? '&' : '?') + 'network=mainnet');
  const started = Date.now();
  try { await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 30000}); } catch (error) { errors.push('goto: ' + String(error).slice(0, 120)); }
  // Settled when no request of ours has started for 2.5 s (or 25 s have passed).
  let last = -1, quiet = 0;
  while (Date.now() - started < 25000 && quiet < 5) { await page.waitForTimeout(500); const total = Object.values(counts).reduce((a, b) => a + b, 0); quiet = total === last ? quiet + 1 : 0; last = total; }
  const text = await page.evaluate(() => (document.querySelector('#explorer-content') || document.body).innerText.replace(/\s+/g, ' ').slice(0, 220)).catch(() => '');
  const rows = await page.evaluate(() => document.querySelectorAll('#explorer-content tbody tr').length).catch(() => 0);
  const most = Math.max(0, ...['tokens', 'pools', 'contracts', 'holders', 'contract', 'archive'].map(k => counts[k] || 0));
  const broken = /could not be loaded|display limit|Something went wrong/i.test(text);
  const walked = lists.filter(search => /limit=100/.test(search)).length > 2;
  const bad = broken || walked || most > BUDGET || errors.length;
  if (bad) failed = true;
  console.log(`${bad ? 'FAIL' : 'ok  '} ${target}\n      reads ${JSON.stringify(counts)}  rows ${rows}  ${((Date.now() - started) / 1000).toFixed(1)}s${walked ? '  WALKS THE LIST' : ''}${errors.length ? '  errors ' + JSON.stringify(errors) : ''}\n      ${text}`);
  await context.close();
}
await browser.close();
process.exit(failed ? 1 : 0);

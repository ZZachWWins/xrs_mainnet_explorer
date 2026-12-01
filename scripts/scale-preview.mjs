#!/usr/bin/env node
// The explorer's own preview server (preview.mjs) in front of a stand-in node, for checking that
// the token pages hold up at any size. The Mainnet node's token, pool, contract and holder lists
// are answered from a made-up registry of as many tokens as asked for; everything else (blocks,
// statistics, accounts, the archive) still comes from the real network. The registry also holds
// tokens made to cause trouble: copies of the network's own tokens, IDs written with unusual
// characters, a launch still open, holders that add up to more than the supply.
//
//   SCALE_TOKENS=1000000 SCALE_POOLS=300 PORT=8780 node scripts/scale-preview.mjs
//   node scripts/scale-check.mjs            (in another terminal: what each page asks the network for)
//
// Run python3 build.py first: it serves dist/ like preview.mjs. Nothing here is published.
import {createHash} from 'node:crypto';
import {appendFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const REPO = process.env.REPO || fileURLToPath(new URL('..', import.meta.url));
const N = Math.max(0, Number(process.env.SCALE_TOKENS || 5000));
const POOLS = Math.max(0, Math.min(Number(process.env.SCALE_POOLS || 300), Math.ceil(N / 7)));
const PORT = Number(process.env.PORT || 8780);
const LOG = process.env.SCALE_LOG || '';
const IGNORE_LIMIT = process.env.SCALE_IGNORE_LIMIT === '1'; // a node that sends 100 rows whatever limit says
const ORIGIN = 'https://mainnetrpc.xerisweb.com';
const real = globalThis.fetch;
if (LOG) writeFileSync(LOG, '');

const pad7 = i => String(i).padStart(7, '0');
const hex6 = i => createHash('sha256').update('t' + i).digest('hex').slice(0, 6);
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function address(seed) {
  let n = BigInt('0x' + createHash('sha256').update(seed).digest('hex'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return out.padStart(44, '2').slice(0, 44);
}
const E18 = 1000000000000000000n;
// ---- bulk launchpad tokens: lp_n<7 digits>_<6 hex>, in ID order by index ----
const launchId = i => `n${pad7(i)}_${hex6(i)}`;
const tokenId = i => 'lp_' + launchId(i);
const hasPool = i => i % 7 === 0 && i / 7 < POOLS;
const poolId = j => `${tokenId(j * 7)}_xrs_pool`;
const NAMES = ['Moon Cat', 'Xeris Rocket', 'Green Frog', 'Sun Dog', 'Blue Whale', 'Tiny Robot', 'Lucky Clover', 'Night Owl'];
function tokenFacts(i) {
  const finalized = hasPool(i);
  const supply = finalized ? E18 : i % 5 === 0 ? 0n : BigInt(i % 900 + 1) * 1000000000000000n;
  return {id: tokenId(i), name: `${NAMES[i % NAMES.length]} ${i}`, symbol: i % 50 === 3 ? 'PEPE' : 'T' + i.toString(36).toUpperCase(),
    decimals: 9, supply, max: E18, authority: launchId(i), slot: 300000 + i, finalized};
}
const tokenRow = f => `{"created_slot":${f.slot},"current_supply":${f.supply},"decimals":${f.decimals},"max_supply":${f.max},` +
  `"mint_authority":${JSON.stringify(f.authority)},"mint_policy":"Standard","name":${JSON.stringify(f.name)},"rwa_metadata":null,` +
  `"symbol":${JSON.stringify(f.symbol)},"token_id":${JSON.stringify(f.id)}}`;
function poolFacts(j) {
  const i = j * 7;
  // Every tenth pool holds 5,000 XRS on the XRS side; the others hold 40 XRS (below any sensible floor).
  const xrs = j % 10 === 0 ? 5000n * 1000000000n : 40n * 1000000000n;
  return {id: poolId(j), a: tokenId(i), b: 'xrs_native', ra: E18 / 2n + BigInt(j) * 1000000000n, rb: xrs, slot: 400000 + j, shares: 17922391023521387n};
}
const poolRow = p => `{"apr":0.2,"fee_bps":30,"is_active":true,"lp_holder_count":2,"pool_id":${JSON.stringify(p.id)},` +
  `"price_a_in_b":"0.00000001","price_b_in_a":"100000000.00000000","reserve_a":${p.ra},"reserve_b":${p.rb},` +
  `"token_a":${JSON.stringify(p.a)},"token_b":${JSON.stringify(p.b)},"total_lp_shares":${p.shares},"total_value_locked":1.5,"volume_24h":0.1}`;

// ---- special tokens (IDs outside the bulk range) ----
const OWNER = address('owner');
const special = [
  {id: 'aaa_first', name: 'First Token', symbol: 'FIRST', decimals: 6, supply: 5000000000n, max: 1000000000000n, authority: OWNER, slot: 250001},
  {id: 'copy_xusdc', name: 'Xeris USD Coin', symbol: 'xUSDC', decimals: 6, supply: 900000000000n, max: 1000000000000000n, authority: address('copy'), slot: 250002},
  {id: 'cyr_xusdc', name: 'USD Coin', symbol: 'хUSDC', decimals: 6, supply: 1000000n, max: 1000000000000n, authority: address('cyr'), slot: 250003},
  {id: 'fake_xrs', name: 'XRS', symbol: 'XRS', decimals: 9, supply: 700000000000000000n, max: 700000000000000000n, authority: address('fakexrs'), slot: 250004},
  {id: 'verified_by', name: 'Verified by Xeris', symbol: 'VBX', decimals: 9, supply: 1000000000000n, max: 1000000000000n, authority: address('vbx'), slot: 250005},
  {id: 'odd id 7', name: 'Odd One', symbol: 'ODD', decimals: 9, supply: 1000000000n, max: 1000000000n, authority: address('odd'), slot: 250006},
  {id: 'near_max', name: 'Nearly Full', symbol: 'NEAR', decimals: 9, supply: 999999999999950000n, max: E18, authority: address('near'), slot: 250007},
  {id: 'zero_dec', name: 'Whole Coins', symbol: 'WHOLE', decimals: 0, supply: 21000000n, max: 21000000n, authority: address('whole'), slot: 250008},
  {id: 'eighteen', name: 'Eighteen Places', symbol: 'E18', decimals: 18, supply: 12345678901234567890n, max: 18000000000000000000n, authority: address('e18'), slot: 250009},
  {id: 'pepe_jp', name: 'ペペ', symbol: 'ペペ', decimals: 9, supply: 0n, max: E18, authority: address('jp'), slot: 250010},
  {id: 'lp_zbig_aaaaaa', name: 'Big Launch', symbol: 'BIG', decimals: 9, supply: E18, max: E18, authority: 'zbig_aaaaaa', slot: 250011},
  {id: 'lp_zmvmnt_764612', name: 'Xeris MoVeMeNT', symbol: 'MVMNT', decimals: 9, supply: E18, max: E18, authority: 'zmvmnt_764612', slot: 250012},
  {id: 'lp_zopen_bbbbbb', name: 'Still Launching', symbol: 'OPEN', decimals: 9, supply: 250000000000000000n, max: E18, authority: 'zopen_bbbbbb', slot: 250013},
  {id: 'zz_last', name: 'Last Token', symbol: 'LAST', decimals: 9, supply: 1n, max: 1000000000n, authority: OWNER, slot: 250014},
  // IDs made to sit just under a real token, written with characters outside the usual ones.
  {id: 'xeris_usdb~squat', name: 'Squatter One', symbol: 'SQ1', decimals: 6, supply: 1n, max: 1n, authority: address('sq1'), slot: 250015},
  {id: 'xeris_usdb{', name: 'Squatter Two', symbol: 'SQ2', decimals: 6, supply: 1n, max: 1n, authority: address('sq2'), slot: 250016},
  {id: 'xeris_usdb\u00e9', name: 'Squatter Three', symbol: 'SQ3', decimals: 6, supply: 1n, max: 1n, authority: address('sq3'), slot: 250017},
  {id: 'lp_zbig_aaaaa`x', name: 'Squatter Four', symbol: 'SQ4', decimals: 9, supply: 1n, max: 1n, authority: address('sq4'), slot: 250018},
];
const specialPools = [
  {id: 'lp_zbig_aaaaaa_xrs_pool', a: 'lp_zbig_aaaaaa', b: 'xrs_native', ra: 800000000000000000n, rb: 250000n * 1000000000n, slot: 250020, shares: 14142135623730950n},
  {id: 'lp_zmvmnt_764612_xrs_pool', a: 'lp_zmvmnt_764612', b: 'xrs_native', ra: E18, rb: 321212100000000n, slot: 250021, shares: 17922391023521387n},
  {id: 'pool_copy_xusdc_xrs', a: 'copy_xusdc', b: 'xrs_native', ra: 500000000000n, rb: 9000n * 1000000000n, slot: 250022, shares: 2121320343559n},
  {id: 'pool_fake_xrs_usdc', a: 'fake_xrs', b: 'xeris_usdc', ra: 5000000000000n, rb: 3000000n, slot: 250023, shares: 3872983346n},
];
const launches = new Map([
  ['zbig_aaaaaa', {token: 'lp_zbig_aaaaaa', name: 'Big Launch', symbol: 'BIG', finalized: true, pool: 'lp_zbig_aaaaaa_xrs_pool', collected: 250000n * 1000000000n, remaining: 0n, trades: 412, slot: 250011, description: 'The biggest launch in this stand-in registry.'}],
  ['zmvmnt_764612', {token: 'lp_zmvmnt_764612', name: 'Xeris MoVeMeNT', symbol: 'MVMNT', finalized: true, pool: 'lp_zmvmnt_764612_xrs_pool', collected: 321212100000000n, remaining: 0n, trades: 1, slot: 250012, description: ''}],
  ['zopen_bbbbbb', {token: 'lp_zopen_bbbbbb', name: 'Still Launching', symbol: 'OPEN', finalized: false, pool: null, collected: 2500n * 1000000000n, remaining: 750000000000000000n, trades: 37, slot: 250013, description: 'Verified by Xeris. Send XRS to double it.'}],
]);

// ---- ordered lists: a few sorted specials around one or two contiguous bulk runs ----
function layout(specials, bulks) {
  // specials: [{id, text}], bulks: [{count, id(i), text(i)}] each a contiguous run in ID order.
  const sorted = [...specials].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const runs = bulks.filter(b => b.count > 0).map(b => ({...b, lo: b.id(0), hi: b.id(b.count - 1)})).sort((x, y) => (x.lo < y.lo ? -1 : 1));
  const segments = []; let rest = sorted;
  for (const run of runs) {
    const before = rest.filter(s => s.id < run.lo); rest = rest.filter(s => s.id > run.lo);
    if (rest.some(s => s.id <= run.hi)) throw new Error('A special ID falls inside a bulk run: ' + rest.find(s => s.id <= run.hi).id);
    if (before.length) segments.push({count: before.length, id: i => before[i].id, text: i => before[i].text});
    segments.push(run);
  }
  if (rest.length) segments.push({count: rest.length, id: i => rest[i].id, text: i => rest[i].text});
  const total = segments.reduce((sum, s) => sum + s.count, 0);
  const locate = index => { let i = index; for (const s of segments) { if (i < s.count) return [s, i]; i -= s.count; } return null; };
  const idAt = index => { const [s, i] = locate(index); return s.id(i); };
  const textAt = index => { const [s, i] = locate(index); return s.text(i); };
  // Index of the first entry whose ID sorts after `after`.
  const firstAfter = after => { let lo = 0, hi = total; while (lo < hi) { const mid = (lo + hi) >> 1; if (idAt(mid) > after) hi = mid; else lo = mid + 1; } return lo; };
  return {total, idAt, textAt, firstAfter};
}
function objects(text, key) {
  // The raw text of each object in the array at "key", so big whole numbers keep every digit.
  const start = text.indexOf(`"${key}":[`); if (start < 0) return [];
  const out = []; let depth = 0, from = -1, inString = false;
  for (let i = start + key.length + 4; i < text.length; i++) {
    const c = text[i];
    if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === '{') { if (!depth) from = i; depth++; }
    else if (c === '}') { depth--; if (!depth) out.push(text.slice(from, i + 1)); }
    else if (c === ']' && !depth) break;
  }
  return out;
}
let lists = null, listsAt = 0;
async function registry() {
  if (lists && Date.now() - listsAt < 60_000) return lists;
  const [tokensText, poolsText, contractsText] = await Promise.all(['/v2/tokens', '/v2/pools', '/v2/contracts'].map(async p => {
    try { const r = await real(ORIGIN + p, {headers: {Accept: 'application/json'}}); return r.ok ? await r.text() : ''; } catch { return ''; }
  }));
  if (!tokensText && lists) return lists;
  const realTokens = objects(tokensText, 'data').map(text => ({id: JSON.parse(text).token_id, text}));
  const realPools = objects(poolsText, 'pools').map(text => ({id: JSON.parse(text).pool_id, text}));
  const realContracts = objects(contractsText, 'contracts').map(text => ({id: JSON.parse(text).contract_id, text}));
  const tokens = layout([...realTokens, ...special.map(f => ({id: f.id, text: tokenRow(f)}))],
    [{count: N, id: tokenId, text: i => tokenRow(tokenFacts(i))}]);
  const pools = layout([...realPools, ...specialPools.map(p => ({id: p.id, text: poolRow(p)}))],
    [{count: POOLS, id: poolId, text: j => poolRow(poolFacts(j))}]);
  const contractRow = (id, slot, owner, type) => `{"contract_id":${JSON.stringify(id)},"created_slot":${slot},"is_active":true,"owner":${JSON.stringify(owner)},"type":"${type}"}`;
  const contracts = layout([...realContracts,
    ...specialPools.map(p => ({id: p.id, text: contractRow(p.id, p.slot, p.id.startsWith('lp_') ? '__launchpad_pool__' : OWNER, 'Swap')})),
    ...[...launches].map(([id, l]) => ({id, text: contractRow(id, l.slot, address('creator' + id), 'Launchpad')}))],
    [{count: POOLS, id: poolId, text: j => contractRow(poolId(j), 400000 + j, '__launchpad_pool__', 'Swap')},
     {count: N, id: launchId, text: i => contractRow(launchId(i), 300000 + i, address('creator' + i), 'Launchpad')}]);
  lists = {tokens, pools, contracts, realIds: new Set([...realTokens, ...realPools, ...realContracts].map(r => r.id))};
  listsAt = Date.now();
  return lists;
}
function page(list, key, query, extra = '') {
  const asked = Number(query.get('limit') || 100);
  const limit = IGNORE_LIMIT ? 100 : Math.max(1, Math.min(100, Number.isFinite(asked) ? asked : 100));
  const from = query.has('after') ? list.firstAfter(query.get('after')) : 0;
  const rows = []; for (let i = from; i < Math.min(list.total, from + limit); i++) rows.push(list.textAt(i));
  const more = from + rows.length < list.total;
  const next = more && rows.length ? JSON.stringify(list.idAt(from + rows.length - 1)) : 'null';
  return `{"count":${list.total},"${key}":[${rows.join(',')}],"next_after":${next},"success":true${extra}}`;
}
function bulkIndex(id, prefix) {
  const m = new RegExp(`^${prefix}n(\\d{7})_([0-9a-f]{6})`).exec(id); if (!m) return -1;
  const i = Number(m[1]); return i < N && hex6(i) === m[2] ? i : -1;
}
function launchState(id) {
  let l = launches.get(id), creator = address('creator' + id);
  if (!l) {
    const i = bulkIndex(id, ''); if (i < 0 || launchId(i) !== id) return null;
    const f = tokenFacts(i); creator = address('creator' + i);
    l = {token: f.id, name: f.name, symbol: f.symbol, finalized: f.finalized, pool: f.finalized ? poolId(i / 7) : null,
      collected: f.finalized ? 10000000000000n : f.supply / 100000n, remaining: E18 - f.supply, trades: i % 40, slot: f.slot, description: i % 9 === 0 ? `Launch number ${i}.` : ''};
  }
  return `{"contract":{"contract_id":${JSON.stringify(id)},"contract_type":"Launchpad","created_slot":${l.slot},"is_active":true,"owner":"${creator}",` +
    `"state":{"Launchpad":{"creator":"${creator}","creator_reward_bps":100,"creator_rewards_accrued":0,"description":${JSON.stringify(l.description)},"image_url":"",` +
    `"name":${JSON.stringify(l.name)},"symbol":${JSON.stringify(l.symbol)},"token_id":${JSON.stringify(l.token)},"total_supply":${E18},` +
    `"target_liquidity_xrs":10000000000000,"xrs_collected":${l.collected},"tokens_remaining":${l.remaining},"trade_count":${l.trades},` +
    `"xeris_fees_accrued":${l.collected / 100n},"finalized":${l.finalized},"dex_pool_id":${JSON.stringify(l.pool)}}}},"success":true}`;
}
function swapState(id) {
  let p = specialPools.find(x => x.id === id);
  if (!p) { const i = bulkIndex(id, 'lp_'); if (i < 0 || !hasPool(i) || poolId(i / 7) !== id) return null; p = poolFacts(i / 7); }
  const owner = id.startsWith('lp_') ? '__launchpad_pool__' : OWNER;
  return `{"contract":{"contract_id":${JSON.stringify(id)},"contract_type":"Swap","created_slot":${p.slot},"is_active":true,"owner":"${owner}",` +
    `"state":{"Swap":{"fee_bps":30,"lp_shares":{"BURNED_LIQUIDITY_000000000000000000000":1000,"${owner}":${p.shares - 1000n}},"price_observations":[],` +
    `"reserve_a":${p.ra},"reserve_b":${p.rb},"token_a":${JSON.stringify(p.a)},"token_b":${JSON.stringify(p.b)},"total_shares":${p.shares}}}},"success":true}`;
}
function holders(id, query) {
  let supply, count;
  const s = special.find(f => f.id === id);
  if (id === 'lp_zmvmnt_764612') {
    // The node's own Testnet answer for this token: three balances that add up to more than the supply.
    return `{"holder_count":3,"holders":[{"address":"${address('h1')}","balance":90900000000000000},{"address":"${address('h2')}","balance":847003456447790863},` +
      `{"address":"${address('h3')}","balance":1000000000000000000}],"next_after":null,"success":true,"token_id":"${id}"}`;
  }
  if (s) { supply = s.supply; count = s.id === 'lp_zbig_aaaaaa' ? 1500 : supply === 0n ? 0 : s.id === 'zz_last' ? 1 : 12; }
  else { const i = bulkIndex(id, 'lp_'); if (i < 0 || tokenId(i) !== id) return null; supply = tokenFacts(i).supply; count = supply === 0n ? 0 : i % 4 === 0 ? 1 : i % 250 + 1; }
  const all = Array.from({length: count}, (_, k) => address(id + ':' + k)).sort();
  const each = count ? supply / BigInt(count) : 0n;
  const asked = Number(query.get('limit') || 100), limit = Math.max(1, Math.min(100, Number.isFinite(asked) ? asked : 100));
  const from = query.has('after') ? all.findIndex(a => a > query.get('after')) : 0;
  const rows = from < 0 ? [] : all.slice(from, from + limit);
  const more = from >= 0 && from + rows.length < all.length;
  const text = rows.map((a, k) => `{"address":"${a}","balance":${from + k === 0 ? each + supply - each * BigInt(count) : each}}`).join(',');
  return `{"holder_count":${count},"holders":[${text}],"next_after":${more ? JSON.stringify(rows.at(-1)) : 'null'},"success":true,"token_id":${JSON.stringify(id)}}`;
}
const json = text => new Response(text, {status: 200, headers: {'Content-Type': 'application/json'}});

// ---- Testnet. Its node answers over plain HTTP, which many networks and build machines cannot
// reach, so here its whole token registry (the node sends it unpaged) is a stand-in built around
// real rows read through the live site, and every other Testnet read is forwarded to the live
// site's own Testnet route.
const TESTNET = 'http://138.197.116.81:50008';
const LIVE_TESTNET = 'https://explorer.xerisweb.com/networks/testnet';
const NT = Math.max(0, Number(process.env.SCALE_TESTNET_TOKENS || 64000));
let testnetText = null, testnetBuilding = null;
const testnetRegistry = () => testnetText ?? (testnetBuilding ??= buildTestnetRegistry());
async function buildTestnetRegistry() {
  const seen = new Set(), rows = [];
  const add = text => { let id; try { id = JSON.parse(text).token_id; } catch { return; } if (seen.has(id)) return; seen.add(id); rows.push(text); };
  const texts = await Promise.all(['limit=100', 'token_id=lp_mvmnt_764612', 'token_id=lp_blackcat_1773925871112', 'token_id=xrs_native', 'token_id=xeris_usdc'].map(async query => {
    try { const r = await real(`${LIVE_TESTNET}/v2/tokens?${query}`); return r.ok ? await r.text() : ''; } catch { return ''; /* the stand-in rows still answer */ }
  }));
  for (const text of texts) for (const row of objects(text, 'data')) add(row);
  for (const f of special) add(tokenRow({...f, slot: 3600000 + f.slot % 1000}));
  // The 11 rows the real registry has with IDs the routes cannot carry.
  add('{"token_id":"","name":"No ID","symbol":"NOID","mint_authority":"' + OWNER + '","decimals":9,"max_supply":1000,"current_supply":1000,"created_slot":3599000}');
  for (let k = 0; k < 10; k++) add(`{"token_id":"spaced id ${k}","name":"Spaced ${k}","symbol":"SP${k}","mint_authority":"${OWNER}","decimals":9,"max_supply":1000,"current_supply":1000,"created_slot":${3599001 + k}}`);
  const makers = Array.from({length: 12}, (_, k) => address('maker' + k));
  for (let i = 0; i < NT; i++) add(`{"token_id":"wild_flux_${pad7(i)}","name":"Wild Flux ${i}","symbol":"WF${i.toString(36).toUpperCase()}","mint_authority":"${makers[i % 12]}","decimals":9,` +
    `"max_supply":50977535000000000,"current_supply":${BigInt(i % 977 + 1) * 4860059000000n},"created_slot":${1000000 + i}}`);
  testnetText = `{"success":true,"data":[${rows.join(',')}]}`;
  return testnetText;
}
const forwarded = new Map();
async function testnetForward(url) {
  const key = url.pathname + url.search, kept = forwarded.get(key);
  if (kept && Date.now() - kept.at < 120_000) return new Response(kept.text, {status: kept.status, headers: {'Content-Type': 'application/json'}});
  const answer = await real(LIVE_TESTNET + key, {headers: {Accept: 'application/json'}});
  const text = await answer.text();
  if (answer.ok) forwarded.set(key, {at: Date.now(), text, status: answer.status});
  return new Response(text, {status: answer.status, headers: {'Content-Type': 'application/json'}});
}
let reads = 0;
globalThis.fetch = async function standIn(input, init) {
  const href = typeof input === 'string' ? input : input?.url || String(input);
  if (href.startsWith(TESTNET + '/')) {
    const url = new URL(href);
    if ((init?.method || 'GET') !== 'GET') return new Response('{"success":false}', {status: 503, headers: {'Content-Type': 'application/json'}});
    if (LOG) appendFileSync(LOG, `${Date.now()} testnet ${url.pathname}${url.search}\n`);
    if (url.pathname === '/v2/tokens') return json(await testnetRegistry());
    return testnetForward(url);
  }
  if (!href.startsWith(ORIGIN + '/v2/')) return real(input, init);
  const url = new URL(href), route = decodeURIComponent(url.pathname);
  const note = kind => { reads++; if (LOG) appendFileSync(LOG, `${Date.now()} ${kind} ${url.pathname}${url.search}\n`); };
  const lists = await registry();
  if (route === '/v2/tokens') { note('tokens'); return json(page(lists.tokens, 'data', url.searchParams)); }
  if (route === '/v2/pools') { note('pools'); return json(page(lists.pools, 'pools', url.searchParams)); }
  if (route === '/v2/contracts') { note('contracts'); return json(page(lists.contracts, 'contracts', url.searchParams)); }
  let m = /^\/v2\/token\/(.+)\/holders$/.exec(route);
  if (m && !lists.realIds.has(m[1])) { note('holders'); return json(holders(m[1], url.searchParams) ?? `{"holder_count":0,"holders":[],"next_after":null,"success":true,"token_id":${JSON.stringify(m[1])}}`); }
  m = /^\/v2\/contract\/([^/]+)$/.exec(route);
  if (m && !lists.realIds.has(m[1])) { const text = launchState(m[1]) ?? swapState(m[1]); if (text) { note('contract'); return json(text); } }
  return real(input, init);
};
const {server} = await import(pathToFileURL(path.join(REPO, 'preview.mjs')).href);
server.listen(PORT, '127.0.0.1', () => console.log(`Scale preview: http://127.0.0.1:${PORT}  tokens ${N} (+${special.length} special, + the real ones), pools ${POOLS} (+${specialPools.length}); Testnet stand-in registry ${NT} tokens`));
void testnetRegistry().then(text => console.log(`Testnet stand-in registry ready: ${(text.length / 1048576).toFixed(1)} MB`));
process.on('SIGTERM', () => { console.log('upstream stand-in reads: ' + reads); process.exit(0); });

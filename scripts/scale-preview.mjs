#!/usr/bin/env node
// The explorer's own preview server (preview.mjs) in front of a stand-in node and a stand-in
// archive, for checking that the token pages hold up at any size. The Mainnet node's token, pool,
// contract and holder lists are answered from a made-up registry of as many tokens as asked for
// (scripts/scale-archive.mjs describes it), and the archive's token routes over the same tokens;
// everything else (blocks, statistics, accounts, the rest of the archive) still comes from the
// real network. The registry also holds tokens made to cause trouble: copies of the network's own
// tokens, IDs written with unusual characters, a launch still open, holders that add up to more
// than the supply.
//
//   SCALE_TOKENS=1000000 SCALE_POOLS=300 PORT=8780 node scripts/scale-preview.mjs
//   node scripts/scale-check.mjs            (in another terminal: what each page asks the network for)
//
// The archive's state, chosen by SCALE_ARCHIVE:
//   ready     (the default) /history/coverage carries a `tokens` part saying the token tables are
//             ready, and every token route (/history/tokens/receivers, newest, maker/<address>,
//             search?q=, symbol?q=, meta?ids=, /history/token/<id>[/moves],
//             /history/pool/<id>/prices and trades, and /history/address/<address>/tokens) is
//             answered here for the made-up registry.
//   counting  coverage carries a `tokens` part with the tables still being counted (the wire part
//             at 62% of the tip, the mirror on its first pass), and every token route answers
//             503 not_ready with the archive's progress object.
//   old       today's real archive: coverage has no `tokens` part and token routes are passed to
//             the real archive (which has none), as the site sees it before the redeploy.
// The archive's release, chosen by --stage (or SCALE_STAGE):
//   4         (the default) the release with the trades list, the symbol list, the last confirmed
//             move, launch outcomes, starters and the last 24 hours of each pool; coverage's wire
//             part says routes 2.
//   3         the release before it: the same answers without any of those keys or routes, so a
//             site can be looked at as it is before the archive is redeployed with them.
//   SCALE_TOKENS=1000000 node scripts/scale-preview.mjs --stage 3
// In release 4 five launch pools show each state of a launch pool's proven history (their pool
// pages): lp_zbig_aaaaaa_xrs_pool proven from its creation, lp_zmvmnt_764612_xrs_pool from a later
// trade, lp_zsnack_cccccc_xrs_pool waiting at a gate for the node's figures, lp_ztwin_eeeeee_xrs_pool
// still being checked and lp_zsmall_gggggg_xrs_pool not provable. SCALE_ANCHORS=on adds the counts
// of them to coverage (tokens.anchors), as the archive sends them; a site whose client does not
// know that key then treats the token routes as unavailable.
// SCALE_ODD_IDS=off leaves the tokens whose IDs hold a space or another unusual printable
// character out of the archive's answers. By default they are in them, marked odd_id, as the
// real archive keeps them, and the pages show them written out with no link.
// SCALE_LOG=<file> writes one line per stood-in read (node and archive) for counting.
//
// Run python3 build.py first: it serves dist/ like preview.mjs. Nothing here is published.
import {appendFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {ARCHIVE_STAGES, ARCHIVE_STATES, OWNER, SPECIALS, SPECIAL_POOLS, address, createArchiveHost, createScaleWorld, objects, tokenRow} from './scale-archive.mjs';

const REPO = process.env.REPO || fileURLToPath(new URL('..', import.meta.url));
const N = Math.max(0, Number(process.env.SCALE_TOKENS || 5000));
const POOLS = Math.max(0, Math.min(Number(process.env.SCALE_POOLS || 300), Math.ceil(N / 7)));
const PORT = Number(process.env.PORT || 8780);
const LOG = process.env.SCALE_LOG || '';
const IGNORE_LIMIT = process.env.SCALE_IGNORE_LIMIT === '1'; // a node that sends 100 rows whatever limit says
const STATE = process.env.SCALE_ARCHIVE || 'ready';
if (!ARCHIVE_STATES.includes(STATE)) throw new Error(`SCALE_ARCHIVE must be one of: ${ARCHIVE_STATES.join(', ')}`);
const stageAt = process.argv.indexOf('--stage');
const STAGE = Number(stageAt >= 0 ? process.argv[stageAt + 1] : process.env.SCALE_STAGE || 4);
if (!ARCHIVE_STAGES.includes(STAGE)) throw new Error(`--stage must be one of: ${ARCHIVE_STAGES.join(', ')}`);
const ORIGIN = 'https://mainnetrpc.xerisweb.com';
const real = globalThis.fetch;
if (LOG) writeFileSync(LOG, '');
const pad7 = i => String(i).padStart(7, '0');
const json = text => new Response(text, {status: 200, headers: {'Content-Type': 'application/json'}});

// The made-up Mainnet, built around the real node's own rows (read again once a minute).
let world = null, worldAt = 0;
async function registry() {
  if (world && Date.now() - worldAt < 60_000) return world;
  const [tokensText, poolsText, contractsText] = await Promise.all(['/v2/tokens', '/v2/pools', '/v2/contracts'].map(async p => {
    try { const r = await real(ORIGIN + p, {headers: {Accept: 'application/json'}}); return r.ok ? await r.text() : ''; } catch { return ''; }
  }));
  if (!tokensText && world) return world;
  const rows = (text, key, field) => objects(text, key).map(row => ({id: JSON.parse(row)[field], text: row}));
  world = createScaleWorld({tokens: N, pools: POOLS, ignoreLimit: IGNORE_LIMIT, oddIds: process.env.SCALE_ODD_IDS !== 'off',
    realTokens: rows(tokensText, 'data', 'token_id'), realPools: rows(poolsText, 'pools', 'pool_id'), realContracts: rows(contractsText, 'contracts', 'contract_id')});
  worldAt = Date.now();
  return world;
}
// The real archive's coverage, read at most every five seconds: the envelope of every token answer.
let coverageKept = null;
async function realCoverage() {
  if (coverageKept && Date.now() - coverageKept.at < 5000) return coverageKept;
  const answer = await real(ORIGIN + '/history/coverage', {headers: {Accept: 'application/json'}});
  const text = await answer.text();
  let body = null; try { body = JSON.parse(text); } catch { /* passed on as it came */ }
  const kept = {at: Date.now(), status: answer.status, text, body, headers: Object.fromEntries(answer.headers)};
  if (answer.ok && body?.coverage?.tip) coverageKept = kept;
  return kept;
}
// Only /history/coverage and the token routes are the stand-in's; every other archive path goes
// straight to the real archive, without reading the coverage or the registry.
let reads = 0;
const archiveHost = createArchiveHost({state: STATE, stage: STAGE, anchors: process.env.SCALE_ANCHORS === 'on', world: registry, coverage: realCoverage, real,
  onRead: (status, target) => { reads++; if (LOG) appendFileSync(LOG, `${Date.now()} archive ${status} ${target}\n`); }});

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
  for (const f of SPECIALS) add(tokenRow({...f, slot: 3600000 + f.slot % 1000}));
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
globalThis.fetch = async function standIn(input, init) {
  const href = typeof input === 'string' ? input : input?.url || String(input);
  if (href.startsWith(TESTNET + '/')) {
    const url = new URL(href);
    if ((init?.method || 'GET') !== 'GET') return new Response('{"success":false}', {status: 503, headers: {'Content-Type': 'application/json'}});
    if (LOG) appendFileSync(LOG, `${Date.now()} testnet ${url.pathname}${url.search}\n`);
    if (url.pathname === '/v2/tokens') return json(await testnetRegistry());
    return testnetForward(url);
  }
  if (href.startsWith(ORIGIN + '/history/')) return archiveHost(href, input, init);
  if (!href.startsWith(ORIGIN + '/v2/')) return real(input, init);
  const url = new URL(href), route = decodeURIComponent(url.pathname);
  const current = await registry();
  // The node's pool zdeep_pool holds what the archive's history of it ends on at the archive's tip.
  try { const known = await realCoverage(); current.setTip(known?.body?.coverage?.tip?.slot); } catch { /* the last tip known stays */ }
  const text = current.node(route, url.searchParams);
  if (text === null) return real(input, init);
  reads++; if (LOG) appendFileSync(LOG, `${Date.now()} ${current.kindOf(route)} ${url.pathname}${url.search}\n`);
  return json(text);
};
const {server} = await import(pathToFileURL(path.join(REPO, 'preview.mjs')).href);
server.listen(PORT, '127.0.0.1', () => console.log(`Scale preview: http://127.0.0.1:${PORT}  tokens ${N} (+${SPECIALS.length} special, + the real ones), ` +
  `pools ${POOLS} (+${SPECIAL_POOLS.length}); archive ${STATE}, stage ${STAGE}; Testnet stand-in registry ${NT} tokens`));
void testnetRegistry().then(text => console.log(`Testnet stand-in registry ready: ${(text.length / 1048576).toFixed(1)} MB`));
process.on('SIGTERM', () => { console.log('upstream stand-in reads: ' + reads); process.exit(0); });

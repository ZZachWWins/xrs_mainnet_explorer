// A made-up Mainnet for checking the token pages at any size: the node's token, pool, contract
// and holder answers (createScaleWorld) and the archive's token routes over the same tokens
// (createScaleArchive), shaped as services/history-index/token_tables.py and
// cloud_archive.py answer them. scripts/scale-preview.mjs serves both in front of the built site;
// test/scale-archive.test.mjs passes every answer through the real history Function and the
// browser's history client. Nothing here reads the network.
//
// The world: N launchpad tokens lp_n<7 digits>_<6 hex> (made by one of 101 maker wallets, every
// seventh with a pool while SCALE_POOLS lasts), a few dozen tokens made to cause trouble (copies
// of the network's tokens, IDs with unusual characters, a launch still open, holders that add up
// to more than the supply) and the real node's own rows, passed in by the caller.
// Every number is worked out from a token's index, so a million tokens cost nothing until asked
// for, and no answer builds a list of every token:
// - created slots: launch tokens 100,000-200,000 in ID order; the trouble tokens just after
//   (newest first), except those whose IDs the archive keeps aside (odd_id), which are older;
// - holders: the node's holder list (a launch token's holders have addresses that name the
//   token, holderAddress, so a wallet's Tokens list needs no memory of earlier reads); a token's
//   moves are a mint to its first holder, a send to each other holder, now and then a failed send and a burn, so mints minus burns equal the
//   supply and each holder ends with the node's balance (the stand-in MVMNT keeps its node trap:
//   three balances that add up to more than its supply);
// - one wallet, WHALE, is the first holder of every tenth launch token and of five trouble
//   tokens, so its page has a long Tokens list;
// - a pool's events are swaps and added liquidity worked backwards from the node's reserves
//   with the constant-product rule the archive replays (fee rounded down on its own), after a
//   pool_created event, so the last event ends on the node's reserves.
// Trouble tokens are kept as the real archive keeps them: an ID with a space or another printable
// ASCII character outside the usual ones is in the registry with odd_id true and never has moves;
// one with a letter outside ASCII is not kept at all (createScaleWorld's oddIds: false leaves out
// the odd_id rows too, for looking at pages without them).
// Every registry row of a list carries created_time_ms, the made-up block time of its created
// slot (timeOf), as the token record does: null for block 0 and for a block above the answer's tip.
// The archive's search ranks by its own steps over the tokens it can find without a scan: exact
// IDs, equal symbols and names (worked back from the made-up naming), the trouble and real
// tokens, and the newest 20,000 launch tokens. Its prefix and substring steps therefore see only
// those; the real archive sees every token.
import {createHash} from 'node:crypto';
import {fold} from '../src/token-fold.mjs';
import {searchText} from '../src/token-ids.mjs';

export const CHAIN = 'xeris-mainnet-v4';
export const ARCHIVE_STATES = Object.freeze(['ready', 'counting', 'old']);
const E18 = 10n ** 18n, U64_MAX = 2n ** 64n - 1n;
const RECENT_CAP = 10001, DAY_MS = 86400000;
const PAGE = 25, PRICES_PAGE = 500, ADDRESS_PAGE = 10, POOLS_SHOWN = 20, CAP = 1001, TAIL_SCAN = 20000, META_IDS = 25;
export const SEARCH_WINDOW = 20000;
const TOKEN_ID = /^[A-Za-z0-9_-]{1,128}$/, LISTED_ID = /^[\x20-\x7e]{1,128}$/, ACCOUNT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const XRS = 'xrs_native', USDC = 'xeris_usdc', PRICE_POOL = 'xrs-xusdc-mainnet-v1';
export const BULK_FROM = 100000, BULK_SPAN = 100000, SPECIAL_FROM = 200001, ODD_FROM = 90001;
// Block times as the real Mainnet has them (about 3.36 s a block around block 100,000).
export const timeOf = slot => 1795714257544 + (slot - 100000) * 3362;

// ---- names and keys ----
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = 0n; for (const byte of bytes) n = n * 256n + BigInt(byte);
  let out = ''; while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (let z = 0; z < bytes.length && bytes[z] === 0; z++) out = '1' + out;
  return out;
}
/** A wallet address (32 bytes in base58) made from a seed text. */
export function address(seed) {
  let n = BigInt('0x' + createHash('sha256').update(seed).digest('hex'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return out.padStart(44, '2').slice(0, 44);
}
const signatureOf = seed => base58(createHash('sha512').update(seed).digest());
/** True for text that is a 32-byte address in base58 (the archive's rule for a launch's creator and a signer). */
export function address32(text) {
  if (typeof text !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return false;
  let n = 0n; for (const c of text) n = n * 58n + BigInt(B58.indexOf(c));
  let size = 0; while (n > 0n) { size++; n >>= 8n; }
  for (let z = 0; text[z] === '1'; z++) size++;
  return size === 32;
}
/**
 * Holder k of launch token i: the 32 bytes [1, i in 4 bytes, k in 2 bytes, 25 bytes of a hash], so a
 * wallet page can tell from the address alone which launch token the wallet holds.
 */
export const holderAddress = (i, k) => base58(Buffer.concat([Buffer.from([1, (i >>> 24) & 255, (i >>> 16) & 255, (i >>> 8) & 255, i & 255, (k >> 8) & 255, k & 255]),
  createHash('sha256').update(`holder:${i}:${k}`).digest().subarray(0, 25)]));
// [i, k] of an address made by holderAddress, or null.
function holderOf(text) {
  if (typeof text !== 'string' || !ACCOUNT.test(text) || text[0] === '1') return null;
  let n = 0n; for (const c of text) n = n * 58n + BigInt(B58.indexOf(c));
  if (n >= 2n ** 256n) return null;
  const raw = Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
  if (raw[0] !== 1) return null;
  const i = raw.readUInt32BE(1), k = raw.readUInt16BE(5);
  return holderAddress(i, k) === text ? [i, k] : null;
}
// Starts with "1" (a zero first byte), so it is the first of every holder list it is in.
export const WHALE = base58(Buffer.concat([Buffer.from([0]), createHash('sha256').update('whale').digest().subarray(0, 31)]));
export const MAKER_COUNT = 101;
export const makerAddress = m => address('maker' + m);
const MAKERS = new Map(Array.from({length: MAKER_COUNT}, (_, m) => [makerAddress(m), m]));
export const OWNER = address('owner');
const pad7 = i => String(i).padStart(7, '0');
const hex6 = i => createHash('sha256').update('t' + i).digest('hex').slice(0, 6);
const bytes = text => Buffer.from(text, 'utf8');
const byteCompare = (a, b) => Buffer.compare(bytes(a), bytes(b));
const lowerAscii = text => text.replace(/[A-Z]/g, c => c.toLowerCase());
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}⠀]/gu;
// The archive's stored and searched form of a name or symbol.
export const searchable = text => typeof text === 'string' ? fold(text.replace(IGNORABLE, '').normalize('NFKC').replace(IGNORABLE, '')) : '';
const cut = (text, limit) => typeof text === 'string' ? Array.from(text.replace(/[\p{Cc}\p{Cs}]/gu, '')).slice(0, limit).join('') : '';

// ---- the trouble tokens (IDs outside the launch range) ----
const SPECIAL_TOKENS = [
  {id: 'aaa_first', name: 'First Token', symbol: 'FIRST', decimals: 6, supply: 5000000000n, max: 1000000000000n, authority: OWNER},
  {id: 'copy_xusdc', name: 'Xeris USD Coin', symbol: 'xUSDC', decimals: 6, supply: 900000000000n, max: 1000000000000000n, authority: address('copy')},
  {id: 'cyr_xusdc', name: 'USD Coin', symbol: 'хUSDC', decimals: 6, supply: 1000000n, max: 1000000000000n, authority: address('cyr')},
  {id: 'fake_xrs', name: 'XRS', symbol: 'XRS', decimals: 9, supply: 700000000000000000n, max: 700000000000000000n, authority: address('fakexrs')},
  {id: 'verified_by', name: 'Verified by Xeris', symbol: 'VBX', decimals: 9, supply: 1000000000000n, max: 1000000000000n, authority: address('vbx')},
  {id: 'odd id 7', name: 'Odd One', symbol: 'ODD', decimals: 9, supply: 1000000000n, max: 1000000000n, authority: address('odd')},
  {id: 'near_max', name: 'Nearly Full', symbol: 'NEAR', decimals: 9, supply: 999999999999950000n, max: E18, authority: address('near')},
  {id: 'zero_dec', name: 'Whole Coins', symbol: 'WHOLE', decimals: 0, supply: 21000000n, max: 21000000n, authority: address('whole')},
  {id: 'eighteen', name: 'Eighteen Places', symbol: 'E18', decimals: 18, supply: 12345678901234567890n, max: 18000000000000000000n, authority: address('e18')},
  {id: 'pepe_jp', name: 'ペペ', symbol: 'ペペ', decimals: 9, supply: 0n, max: E18, authority: address('jp')},
  {id: 'lp_zbig_aaaaaa', name: 'Big Launch', symbol: 'BIG', decimals: 9, supply: E18, max: E18, authority: 'zbig_aaaaaa'},
  {id: 'lp_zmvmnt_764612', name: 'Xeris MoVeMeNT', symbol: 'MVMNT', decimals: 9, supply: E18, max: E18, authority: 'zmvmnt_764612'},
  {id: 'lp_zopen_bbbbbb', name: 'Still Launching', symbol: 'OPEN', decimals: 9, supply: 250000000000000000n, max: E18, authority: 'zopen_bbbbbb'},
  {id: 'zz_last', name: 'Last Token', symbol: 'LAST', decimals: 9, supply: 1n, max: 1000000000n, authority: OWNER},
  // IDs made to sit just under a real token, written with characters outside the usual ones.
  {id: 'xeris_usdb~squat', name: 'Squatter One', symbol: 'SQ1', decimals: 6, supply: 1n, max: 1n, authority: address('sq1')},
  {id: 'xeris_usdb{', name: 'Squatter Two', symbol: 'SQ2', decimals: 6, supply: 1n, max: 1n, authority: address('sq2')},
  {id: 'xeris_usdbé', name: 'Squatter Three', symbol: 'SQ3', decimals: 6, supply: 1n, max: 1n, authority: address('sq3')},
  {id: 'lp_zbig_aaaaa`x', name: 'Squatter Four', symbol: 'SQ4', decimals: 9, supply: 1n, max: 1n, authority: address('sq4')},
  // Launch tokens WHALE holds with fewer than 100 holders, so its Tokens list has values to work
  // out: a pool against wXRS, one against xUSDC, two pools to choose from, a pool too small to
  // count and a token whose holder list adds up to more than its supply. Made just before the
  // other trouble tokens (fixed slots), so the newest lists start as before.
  {id: 'lp_zsnack_cccccc', name: 'Whale Snack', symbol: 'SNACK', decimals: 9, supply: E18, max: E18, authority: 'zsnack_cccccc', slot: 199990},
  {id: 'lp_zdollar_dddddd', name: 'Dollar Snack', symbol: 'DOLR', decimals: 9, supply: E18, max: E18, authority: 'zdollar_dddddd', slot: 199991},
  {id: 'lp_ztwin_eeeeee', name: 'Twin Pools', symbol: 'TWIN', decimals: 9, supply: E18, max: E18, authority: 'ztwin_eeeeee', slot: 199992},
  {id: 'lp_zsmall_gggggg', name: 'Small Pool', symbol: 'SMALL', decimals: 9, supply: E18, max: E18, authority: 'zsmall_gggggg', slot: 199993},
  {id: 'lp_zodd_ffffff', name: 'Odd Sums', symbol: 'ODD', decimals: 9, supply: E18, max: E18, authority: 'zodd_ffffff', slot: 199994},
  // A launch whose contract owner is not the wallet it names as its creator (no starter is shown),
  // and a finished launch that names no pool.
  {id: 'lp_zpepe_iiiiii', name: 'Pepe Again', symbol: 'PEPE', decimals: 9, supply: 300000000000000000n, max: E18, authority: 'zpepe_iiiiii', slot: 199995},
  {id: 'lp_zdone_jjjjjj', name: 'Done Without Pool', symbol: 'DONE', decimals: 9, supply: E18, max: E18, authority: 'zdone_jjjjjj', slot: 199996},
  // A token made by a wallet, whose pool (zdeep_pool, made by a contract_deploy) trades every 62
  // blocks: the one pool here with a replayed history that reaches the present.
  {id: 'zdeep_aaaaaa', name: 'Deep Pool', symbol: 'DEEP', decimals: 9, supply: 100000000000000000n, max: E18, authority: address('deep'), slot: 138000},
];
let normal = 0, odd = 0;
/** The trouble tokens with their created slots: newest of all, except odd IDs (older than every launch token) and those with a slot of their own. */
export const SPECIALS = Object.freeze(SPECIAL_TOKENS.map(f => Object.freeze({...f, policy: 'Standard',
  slot: f.slot ?? (TOKEN_ID.test(f.id) ? SPECIAL_FROM + normal++ : ODD_FROM + odd++)})));
const SPECIAL_SLOT = id => SPECIALS.find(f => f.id === id).slot;
// zdeep_pool: one event every DEEP_EVERY blocks on the grid that starts at DEEP_FROM, and at every
// tip exactly its newest DEEP_EVENTS (1,200, 48 pages of trades): at block DEEP_TIP (the tip the
// tests use, and the tip the stand-in node assumes until it is told the archive's) it was made at
// DEEP_FROM; at a later tip it was made later, on the same grid, so its newest event stays live
// and the count stays at 1,200 however long a preview runs.
export const DEEP_POOL = 'zdeep_pool', DEEP_EVERY = 62, DEEP_EVENTS = 1200, DEEP_TIP = 212901,
  DEEP_FROM = DEEP_TIP - (DEEP_EVENTS - 1) * DEEP_EVERY;
// Pool slots come after their tokens' moves (a token's moves run for up to about 1,500 blocks).
// Pools whose ID starts with lp_ are made by a launch when it finishes (owner __launchpad_pool__,
// no contract_deploy): the archive keeps their calls, and replays one only from a state the node's
// own reads prove (token_tables.update_pool_anchors). `proof` says how far that went for the five
// that show each case (release 4): 'creation' (proven from its creation, its history served),
// 'later' (proven from a later trade on, the oldest row its earliest exact figures), 'gate' (served
// up to a call that could have changed the pool, waiting for a read to check it), 'checking' (not
// proven yet: nothing served) and 'unprovable' (the node's reads disagree with every history).
// Every other launch pool is not bound to its launch and is not replayed (no_deploy).
export const SPECIAL_POOLS = Object.freeze([
  // A swap every 62 blocks from the block after its creation, for ever: its reserves at the creation
  // are the launch's own figures (total supply, XRS collected); the node's are those after the newest.
  {id: 'lp_zbig_aaaaaa_xrs_pool', a: 'lp_zbig_aaaaaa', b: XRS, ra: E18, rb: 250000n * 1000000000n, slot: SPECIAL_FROM + 1600, shares: 14142135623730950n, fee: 30, events: 0, every: 62, grid: true, proof: 'creation'},
  {id: 'lp_zmvmnt_764612_xrs_pool', a: 'lp_zmvmnt_764612', b: XRS, ra: E18, rb: 321212100000000n, slot: SPECIAL_FROM + 1601, shares: 17922391023521387n, fee: 30, events: 4, every: 900, proof: 'later'},
  {id: 'pool_copy_xusdc_xrs', a: 'copy_xusdc', b: XRS, ra: 500000000000n, rb: 9000n * 1000000000n, slot: SPECIAL_FROM + 1602, shares: 2121320343559n, fee: 30, events: 20},
  {id: 'pool_fake_xrs_usdc', a: 'fake_xrs', b: USDC, ra: 5000000000000n, rb: 3000000n, slot: SPECIAL_FROM + 1603, shares: 3872983346n, fee: 30, events: 6},
  {id: 'lp_zsnack_cccccc_xrs_pool', a: 'lp_zsnack_cccccc', b: XRS, ra: 400000000000000000n, rb: 5000n * 1000000000n, slot: 199990 + 1600, shares: 44721359549995n, fee: 30, events: 3, proof: 'gate'},
  {id: 'lp_zdollar_dddddd_usdc_pool', a: 'lp_zdollar_dddddd', b: USDC, ra: 300000000000000000n, rb: 2000n * 1000000n, slot: 199991 + 1600, shares: 774596669241n, fee: 30, events: 3},
  {id: 'lp_ztwin_eeeeee_xrs_pool', a: 'lp_ztwin_eeeeee', b: XRS, ra: 200000000000000000n, rb: 3000n * 1000000000n, slot: 199992 + 1600, shares: 24494897427831n, fee: 30, events: 3, proof: 'checking'},
  {id: 'pool_ztwin_usdc', a: 'lp_ztwin_eeeeee', b: USDC, ra: 100000000000000000n, rb: 1500n * 1000000n, slot: 199992 + 1601, shares: 387298334620n, fee: 30, events: 12},
  {id: 'lp_zsmall_gggggg_xrs_pool', a: 'lp_zsmall_gggggg', b: XRS, ra: 500000000000000000n, rb: 40n * 1000000000n, slot: 199993 + 1600, shares: 4472135954999n, fee: 30, events: 3, proof: 'unprovable'},
  {id: 'lp_zodd_ffffff_xrs_pool', a: 'lp_zodd_ffffff', b: XRS, ra: 400000000000000000n, rb: 5000n * 1000000000n, slot: 199994 + 1600, shares: 44721359549995n, fee: 30, events: 3},
  {id: DEEP_POOL, a: 'zdeep_aaaaaa', b: XRS, ra: 50000000000000000n, rb: 25000n * 1000000000n, slot: DEEP_FROM, shares: 1118033988749894n, fee: 30, events: 0, periodic: true},
].map(p => Object.freeze({...p, launchPool: p.id.startsWith('lp_')})));
/** A launch pool whose proven history is served (release 4): from its creation, from a later trade, or up to a gate. */
export const servedProof = p => ['creation', 'later', 'gate'].includes(p?.proof);
// The launch pool waiting at a gate: the call that could have changed it comes this many blocks after its newest event.
export const GATE_AFTER = 30;
const LAUNCH_DEFAULTS = {creator: makerAddress(1), target: 10000000000000n, trades: 0, description: ''};
const SPECIAL_LAUNCHES = new Map([
  ['zbig_aaaaaa', {token: 'lp_zbig_aaaaaa', name: 'Big Launch', symbol: 'BIG', finalized: true, pool: 'lp_zbig_aaaaaa_xrs_pool', collected: 250000n * 1000000000n, remaining: 0n, trades: 412, description: 'The biggest launch in this stand-in registry.'}],
  ['zmvmnt_764612', {token: 'lp_zmvmnt_764612', name: 'Xeris MoVeMeNT', symbol: 'MVMNT', finalized: true, pool: 'lp_zmvmnt_764612_xrs_pool', collected: 321212100000000n, remaining: 0n, trades: 1, description: ''}],
  ['zopen_bbbbbb', {token: 'lp_zopen_bbbbbb', name: 'Still Launching', symbol: 'OPEN', finalized: false, pool: null, collected: 2500n * 1000000000n, remaining: 750000000000000000n, trades: 37, description: 'Verified by Xeris. Send XRS to double it.'}],
  ...[['zsnack_cccccc', 'lp_zsnack_cccccc', 'Whale Snack', 'SNACK', 'lp_zsnack_cccccc_xrs_pool'], ['zdollar_dddddd', 'lp_zdollar_dddddd', 'Dollar Snack', 'DOLR', 'lp_zdollar_dddddd_usdc_pool'],
    ['ztwin_eeeeee', 'lp_ztwin_eeeeee', 'Twin Pools', 'TWIN', 'lp_ztwin_eeeeee_xrs_pool'], ['zsmall_gggggg', 'lp_zsmall_gggggg', 'Small Pool', 'SMALL', 'lp_zsmall_gggggg_xrs_pool'],
    ['zodd_ffffff', 'lp_zodd_ffffff', 'Odd Sums', 'ODD', 'lp_zodd_ffffff_xrs_pool']].map(([id, token, name, symbol, pool]) =>
    [id, {token, name, symbol, finalized: true, pool, collected: 10000000000000n, remaining: 0n, trades: 120, creator: makerAddress(3)}]),
  ['zpepe_iiiiii', {token: 'lp_zpepe_iiiiii', name: 'Pepe Again', symbol: 'PEPE', finalized: false, pool: null, collected: 3000n * 1000000000n, remaining: 700000000000000000n, trades: 9,
    creator: makerAddress(4), owner: address('pepe-owner')}],
  ['zdone_jjjjjj', {token: 'lp_zdone_jjjjjj', name: 'Done Without Pool', symbol: 'DONE', finalized: true, pool: null, collected: 10000000000000n, remaining: 0n, trades: 64}],
].map(([id, l]) => [id, Object.freeze({...LAUNCH_DEFAULTS, ...l, contract: id, slot: SPECIAL_SLOT(l.token)})]));
// Trouble tokens whose first holder is WHALE, so its wallet page shows copies beside launch tokens.
const WHALE_SPECIALS = new Set(['copy_xusdc', 'cyr_xusdc', 'fake_xrs', 'verified_by', 'lp_zbig_aaaaaa',
  'lp_zsnack_cccccc', 'lp_zdollar_dddddd', 'lp_ztwin_eeeeee', 'lp_zsmall_gggggg', 'lp_zodd_ffffff']);
// The bulk launch tokens named PEPE: every fiftieth from the fourth, among the first 1,500, so 30
// of them (31 with lp_zpepe_iiiiii) at any size: two pages of tokens with this symbol.
const PEPE_BELOW = 1500;
const bulkPepe = i => i % 50 === 3 && i < PEPE_BELOW;
const NAMES = ['Moon Cat', 'Xeris Rocket', 'Green Frog', 'Sun Dog', 'Blue Whale', 'Tiny Robot', 'Lucky Clover', 'Night Owl'];
const NAME_FOLDS = NAMES.map(searchable);

/** The node row of one token, as the Mainnet node writes it (big whole numbers as JSON numbers). */
export const tokenRow = f => `{"created_slot":${f.slot},"current_supply":${f.supply},"decimals":${f.decimals},"max_supply":${f.max},` +
  `"mint_authority":${JSON.stringify(f.authority)},"mint_policy":"Standard","name":${JSON.stringify(f.name)},"rwa_metadata":null,` +
  `"symbol":${JSON.stringify(f.symbol)},"token_id":${JSON.stringify(f.id)}}`;
const poolRow = p => `{"apr":0.2,"fee_bps":${p.fee},"is_active":true,"lp_holder_count":2,"pool_id":${JSON.stringify(p.id)},` +
  `"price_a_in_b":"0.00000001","price_b_in_a":"100000000.00000000","reserve_a":${p.ra},"reserve_b":${p.rb},` +
  `"token_a":${JSON.stringify(p.a)},"token_b":${JSON.stringify(p.b)},"total_lp_shares":${p.shares},"total_value_locked":1.5,"volume_24h":0.1}`;
const contractRow = (id, slot, owner, type) => `{"contract_id":${JSON.stringify(id)},"created_slot":${slot},"is_active":true,"owner":${JSON.stringify(owner)},"type":"${type}"}`;

/** The raw text of each object in the array at "key", so big whole numbers keep every digit. */
export function objects(text, key) {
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
const wholeField = (text, key) => { const m = new RegExp(`"${key}":(\\d+)`).exec(text); return m ? BigInt(m[1]) : null; };

// An ordered list: a few sorted single entries around contiguous runs of made-up entries.
function layout(specials, bulks) {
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
// A small cache that forgets its oldest entries.
function kept(limit) {
  const map = new Map();
  return (key, make) => { if (map.has(key)) return map.get(key); const value = make(); if (map.size >= limit) map.delete(map.keys().next().value); map.set(key, value); return value; };
}

/**
 * The made-up Mainnet. `realTokens`, `realPools` and `realContracts` are the real node's own rows
 * ({id, text}), kept beside the made-up ones. `tailScan` is how many tokens one page of the
 * receiving-wallets order looks at in its tail (tokens no wallet has received) before it stops
 * and hands out a cursor to go on from there: 20,000, as the real archive's read_receivers.
 */
export function createScaleWorld({tokens = 5000, pools = 300, realTokens = [], realPools = [], realContracts = [], ignoreLimit = false, oddIds = true, tailScan = TAIL_SCAN} = {}) {
  const N = Math.max(0, Math.floor(Number(tokens) || 0));
  const POOLS = Math.max(0, Math.min(Math.floor(Number(pools) || 0), Math.ceil(N / 7)));
  const stats = {facts: 0};
  // ---- launch tokens by index ----
  const launchId = i => `n${pad7(i)}_${hex6(i)}`;
  const tokenId = i => 'lp_' + launchId(i);
  const hasPool = i => i % 7 === 0 && i / 7 < POOLS;
  const poolId = j => `${tokenId(j * 7)}_xrs_pool`;
  const createdSlot = i => BULK_FROM + Math.floor(i * BULK_SPAN / Math.max(N, 1));
  // The first index whose created slot is at least s.
  const firstAtSlot = s => {
    let i = s <= BULK_FROM ? 0 : Math.min(N, Math.ceil((s - BULK_FROM) * Math.max(N, 1) / BULK_SPAN));
    while (i > 0 && createdSlot(i - 1) >= s) i--; while (i < N && createdSlot(i) < s) i++;
    return i;
  };
  const bulkSupply = i => hasPool(i) ? E18 : i % 5 === 0 ? 0n : BigInt(i % 900 + 1) * 1000000000000000n;
  const bulkCount = i => bulkSupply(i) === 0n ? 0 : i % 4 === 0 ? 1 : i % 250 + 1;
  function bulkFacts(i) {
    stats.facts++;
    return {id: tokenId(i), i, kind: 'bulk', name: `${NAMES[i % NAMES.length]} ${i}`, symbol: bulkPepe(i) ? 'PEPE' : 'T' + i.toString(36).toUpperCase(),
      decimals: 9, supply: bulkSupply(i), max: E18, authority: launchId(i), policy: 'Standard', slot: createdSlot(i), finalized: hasPool(i)};
  }
  function bulkIndex(id, prefix = 'lp_', caseless = false) {
    const m = new RegExp(`^${prefix}n(\\d{7})_([0-9a-f]{6})`, caseless ? 'i' : '').exec(id); if (!m) return -1;
    const i = Number(m[1]); return i < N && hex6(i) === m[2].toLowerCase() ? i : -1;
  }
  // The first launch token whose ID sorts after `after` (IDs grow with the index).
  const bulkFirstAfter = after => { let lo = 0, hi = N; while (lo < hi) { const mid = (lo + hi) >> 1; if (byteCompare(tokenId(mid), after) > 0) hi = mid; else lo = mid + 1; } return lo; };
  // ---- the real node's rows ----
  const real = realTokens.map(({id, text}) => {
    let row = {}; try { row = JSON.parse(text); } catch { /* the text is kept as it is */ }
    return {id, kind: 'real', text, name: typeof row.name === 'string' ? row.name : '', symbol: typeof row.symbol === 'string' ? row.symbol : '',
      decimals: Number.isInteger(row.decimals) ? row.decimals : null, supply: wholeField(text, 'current_supply') ?? 0n, max: wholeField(text, 'max_supply'),
      authority: typeof row.mint_authority === 'string' ? row.mint_authority : null, policy: typeof row.mint_policy === 'string' ? row.mint_policy : null,
      slot: Number.isSafeInteger(row.created_slot) ? row.created_slot : null};
  });
  const contractSlot = new Map(realContracts.map(({id, text}) => { try { return [id, JSON.parse(text).created_slot]; } catch { return [id, null]; } }));
  const realPoolFacts = realPools.map(({id, text}) => {
    let row = {}; try { row = JSON.parse(text); } catch { /* kept as text */ }
    const slot = contractSlot.get(id);
    return {id, kind: 'real', text, a: row.token_a, b: row.token_b, ra: wholeField(text, 'reserve_a') ?? 0n, rb: wholeField(text, 'reserve_b') ?? 0n,
      fee: Number.isInteger(row.fee_bps) ? row.fee_bps : 30, active: row.is_active !== false, slot: Number.isSafeInteger(slot) && slot > 0 ? slot : 1, events: 30};
  });
  const specials = SPECIALS.map(f => ({...f, kind: 'special'}));
  const named = new Map([...real, ...specials].map(t => [t.id, t]));
  function token(id) {
    if (typeof id !== 'string') return null;
    const i = bulkIndex(id); if (i >= 0 && tokenId(i) === id) return bulkFacts(i);
    return named.get(id) ?? null;
  }
  // ---- launches ----
  function launch(contractId) {
    const l = SPECIAL_LAUNCHES.get(contractId); if (l) return l;
    const i = bulkIndex(contractId, ''); if (i < 0 || launchId(i) !== contractId) return null;
    const supply = bulkSupply(i), finalized = hasPool(i);
    return {contract: contractId, token: tokenId(i), name: `${NAMES[i % NAMES.length]} ${i}`, symbol: bulkFacts(i).symbol, finalized,
      pool: finalized ? poolId(i / 7) : null, collected: finalized ? 10000000000000n : supply / 100000n, remaining: E18 - supply, trades: i % 40,
      slot: createdSlot(i), creator: makerAddress(i % MAKER_COUNT), target: 10000000000000n, description: i % 9 === 0 ? `Launch number ${i}.` : ''};
  }
  const specialLaunchOf = new Map([...SPECIAL_LAUNCHES.values()].map(l => [l.token, l.contract]));
  const launchOf = t => t.kind === 'bulk' ? launch(launchId(t.i)) : specialLaunchOf.has(t.id) ? launch(specialLaunchOf.get(t.id)) : null;
  // ---- pools ----
  function bulkPool(j) {
    const i = j * 7;
    // Every tenth pool holds 5,000 XRS on the XRS side; the others hold 40 XRS (below any sensible floor).
    const xrs = j % 10 === 0 ? 5000n * 1000000000n : 40n * 1000000000n;
    // A launch's pool: a swap every 400 to 2,200 blocks from its making; every tenth has a call
    // in the last day whose outcome is not known yet.
    return {id: poolId(j), j, kind: 'bulk', a: tokenId(i), b: XRS, ra: E18 / 2n + BigInt(j) * 1000000000n, rb: xrs, slot: createdSlot(i) + 1600,
      shares: 17922391023521387n, fee: 30, active: true, events: 2 + j % 30, launchPool: true, every: 400 + (j % 7) * 300, unknown: j % 10 === 9};
  }
  // ---- zdeep_pool: one event every DEEP_EVERY blocks for ever, worked out forwards ----
  // Every fiftieth event adds 0.2% to both sides; the others swap 0.05% of the side paid in, two
  // in three of them buying DEEP for one day (414 events) and selling it the next, so the price
  // rises and falls by day without drifting away. The node's reserves are those after the newest
  // event at the tip it was last told of (setTip), as a live pool's are. The events are worked out
  // on the whole grid from DEEP_FROM; the pool's history at a tip is the newest DEEP_EVENTS of
  // them, the oldest of which is its creation (with the reserves after that grid event), and the
  // node's created slot is that event's.
  let tipHint = DEEP_TIP;
  const setTip = slot => { if (Number.isSafeInteger(slot) && slot > 0) tipHint = slot; };
  const deepEvents = [];
  function deepThrough(slot) {
    const start = SPECIAL_POOLS.find(p => p.id === DEEP_POOL);
    if (!Number.isSafeInteger(slot)) slot = tipHint;
    if (slot < DEEP_FROM) return [];
    const count = Math.floor((slot - DEEP_FROM) / DEEP_EVERY) + 1, first = Math.max(0, count - DEEP_EVENTS);
    if (!deepEvents.length) deepEvents.push({kind: 'pool_created', amount_in: null, side: null, ra: start.ra, rb: start.rb});
    while (deepEvents.length < count) {
      const k = deepEvents.length, last = deepEvents[k - 1];
      let A = last.ra, B = last.rb;
      if (k % 50 === 0) { deepEvents.push({kind: 'liquidity_added', amount_in: null, side: null, ra: A + A / 500n, rb: B + B / 500n}); continue; }
      const buying = k % 828 < 414, side = (k % 3 === 0) === buying ? 'a' : 'b';
      const x = (side === 'a' ? A : B) / 2000n, net = x - x * 30n / 10000n;
      if (side === 'a') { const out = B * net / (A + net); A += x; B -= out; } else { const out = A * net / (B + net); B += x; A -= out; }
      deepEvents.push({kind: 'swap', amount_in: x, side, ra: A, rb: B});
    }
    return deepEvents.slice(first, count).map((e, n) => ({...e, ...(n === 0 ? {kind: 'pool_created', amount_in: null, side: null} : {}),
      slot: DEEP_FROM + (first + n) * DEEP_EVERY, position: 0, ix: 0, signature: signatureOf(DEEP_POOL + '#' + (first + n))}));
  }
  // ---- a launch pool on a grid (lp_zbig_aaaaaa_xrs_pool): created with the launch's figures, then a
  // swap every p.every blocks from the block after, worked out forwards; two in three buy the token
  // for a day and sell it the next. The node's reserves are those after the newest swap at the tip.
  const gridEvents = new Map();
  function gridThrough(p, slot) {
    if (!Number.isSafeInteger(slot)) slot = tipHint;
    if (slot < p.slot) return [];
    const list = gridEvents.get(p.id) ?? [{kind: 'pool_created', amount_in: null, side: null, ra: p.ra, rb: p.rb}];
    gridEvents.set(p.id, list);
    const count = slot === p.slot ? 1 : Math.floor((slot - p.slot - 1) / p.every) + 2;
    while (list.length < count) {
      const k = list.length, last = list[k - 1];
      let A = last.ra, B = last.rb;
      const buying = k % 828 < 414, side = (k % 3 === 0) === buying ? 'a' : 'b';
      const x = (side === 'a' ? A : B) / 2000n, net = x - x * BigInt(p.fee) / 10000n;
      if (side === 'a') { const out = B * net / (A + net); A += x; B -= out; } else { const out = A * net / (B + net); B += x; A -= out; }
      list.push({kind: 'swap', amount_in: x, side, ra: A, rb: B});
    }
    return list.slice(0, count).map((e, n) => ({...e, slot: n === 0 ? p.slot : p.slot + 1 + (n - 1) * p.every, position: 0, ix: 0,
      signature: signatureOf(p.id + '#' + n)}));
  }
  const namedPools = new Map([...SPECIAL_POOLS.map(p => ({...p, kind: 'special', active: true})), ...realPoolFacts.map(p => ({...p, launchPool: false}))].map(p => [p.id, p]));
  function pool(id) {
    if (typeof id !== 'string') return null;
    const i = bulkIndex(id); if (i >= 0 && hasPool(i) && poolId(i / 7) === id) return bulkPool(i / 7);
    const p = namedPools.get(id) ?? null;
    if (p?.grid) { const now = gridThrough(p, Math.max(tipHint, p.slot)).at(-1); return {...p, ra: now.ra, rb: now.rb}; }
    if (!p?.periodic) return p;
    const history = deepThrough(Math.max(tipHint, DEEP_FROM)), now = history.at(-1);
    return {...p, ra: now.ra, rb: now.rb, slot: history[0].slot};
  }
  const poolsByToken = new Map();
  for (const p of namedPools.values()) for (const side of [p.a, p.b]) if (typeof side === 'string') poolsByToken.set(side, [...(poolsByToken.get(side) || []), p.id]);
  // ---- holders and moves ----
  const burnOf = t => t.kind === 'bulk' ? (t.i % 3 === 1 && t.supply > 0n ? t.supply / 1000n + 1n : 0n) : t.id === 'aaa_first' ? 1000000n : 0n;
  const holderCount = t => {
    if (t.kind === 'bulk') return bulkCount(t.i);
    if (t.kind === 'real') return t.supply > 0n && t.authority ? 1 : 0;
    if (t.id === 'lp_zmvmnt_764612') return 3;
    return t.id === 'lp_zbig_aaaaaa' ? 1500 : t.supply === 0n ? 0 : t.id === 'zz_last' ? 1 : 12;
  };
  const isWhaleToken = t => t.kind === 'bulk' ? t.i % 10 === 2 : WHALE_SPECIALS.has(t.id);
  const holderMemo = kept(4000);
  /** The node's holder list of a token, in the node's order (sorted addresses). */
  function holders(t) {
    return holderMemo(t.id, () => {
      if (t.kind === 'real') return t.supply > 0n && t.authority ? [t.authority] : [];
      if (t.id === 'lp_zmvmnt_764612') return ['h1', 'h2', 'h3'].map(address).sort();
      const count = holderCount(t); if (!count) return [];
      const whale = isWhaleToken(t);
      const rest = Array.from({length: whale ? count - 1 : count}, (_, k) => t.kind === 'bulk' ? holderAddress(t.i, whale ? k + 1 : k) : address(t.id + ':' + (whale ? k + 1 : k))).sort();
      return whale ? [WHALE, ...rest] : rest;
    });
  }
  const moveMemo = kept(256);
  /** A token's moves, oldest first, as the archive's token_move rows (slot, position 0, ix 0). */
  function moves(t) {
    return moveMemo(t.id, () => {
      if (!TOKEN_ID.test(t.id)) return []; // the archive's wire tables keep only IDs of the usual characters
      const list = holders(t), burn = burnOf(t);
      if (!list.length || t.supply + burn === 0n) return [];
      const each = t.supply / BigInt(list.length), c = Math.max(1, t.slot ?? 1), out = [];
      const add = (kind, from, to, amount, outcome = 'confirmed') => out.push({slot: c + out.length, position: 0, ix: 0, kind, from, to, amount, outcome,
        signature: signatureOf(t.id + ':' + out.length)});
      add('mint', null, list[0], t.supply + burn);
      for (let k = 1; k < list.length; k++) add('send', list[0], list[k], each);
      if (list.length > 1 && (t.kind === 'bulk' ? t.i % 6 === 1 : t.id === 'lp_zbig_aaaaaa')) add('send', list[0], list[1], each, t.kind === 'bulk' ? 'failed' : 'unknown');
      if (burn > 0n) add('burn', list[0], null, burn);
      return out;
    });
  }
  const receiversOf = t => TOKEN_ID.test(t.id) && t.supply + burnOf(t) > 0n ? holders(t).length : 0;
  const receiversFast = t => t.kind === 'bulk' ? bulkCount(t.i) : receiversOf(t);
  function activity(t) {
    const list = moves(t); if (!list.length) return null;
    const confirmed = list.filter(m => m.outcome === 'confirmed'), sum = kind => confirmed.filter(m => m.kind === kind).reduce((a, m) => a + m.amount, 0n);
    return {first_seen_slot: list[0].slot, last_slot: list.at(-1).slot, sends_confirmed: confirmed.filter(m => m.kind === 'send').length,
      sends_all: list.filter(m => m.kind === 'send').length, mints_confirmed: confirmed.filter(m => m.kind === 'mint').length, mint_sum_raw: String(sum('mint')),
      burns_confirmed: confirmed.filter(m => m.kind === 'burn').length, burn_sum_raw: String(sum('burn')),
      receivers_confirmed: new Set(confirmed.filter(m => m.to).map(m => m.to)).size};
  }
  /** One wallet's address_token row for a token, from its confirmed moves; null when it has none. */
  function holding(t, wallet) {
    let row = null;
    for (const m of moves(t)) {
      if (m.outcome !== 'confirmed' || (m.from !== wallet && m.to !== wallet)) continue;
      row ??= {token_id: t.id, first_slot: m.slot, last_slot: m.slot, received_moves: 0, moves: 0};
      row.last_slot = m.slot; row.moves++; if (m.to === wallet && m.kind !== 'burn') row.received_moves++;
    }
    return row;
  }
  // The tokens a wallet holds: those of the trouble and real tokens, known from the start, and the
  // one launch token its address names (holderAddress), if the node lists it as a holder of it.
  let fixedHolders = null;
  function walletTokens(wallet) {
    if (!fixedHolders) {
      fixedHolders = new Map();
      for (const t of [...specials, ...real]) if (TOKEN_ID.test(t.id)) for (const a of holders(t)) if (a !== WHALE) fixedHolders.set(a, [...(fixedHolders.get(a) || []), t.id]);
    }
    const out = [...(fixedHolders.get(wallet) || [])], named = holderOf(wallet);
    if (named) {
      const [i, k] = named, count = i < N ? bulkCount(i) : 0;
      if (count && k < count && (k > 0 || !isWhaleToken({kind: 'bulk', i}))) out.push(tokenId(i));
    }
    return out;
  }
  // ---- node answers ----
  const lists = (() => {
    const tokensList = layout([...real.map(t => ({id: t.id, text: t.text})), ...specials.map(f => ({id: f.id, text: tokenRow(f)}))],
      [{count: N, id: tokenId, text: i => tokenRow(bulkFacts(i))}]);
    const poolsList = layout([...realPoolFacts.map(p => ({id: p.id, text: p.text})), ...SPECIAL_POOLS.map(p => ({id: p.id, get text() { return poolRow(pool(p.id)); }}))],
      [{count: POOLS, id: poolId, text: j => poolRow(bulkPool(j))}]);
    const contractsList = layout([...realContracts,
      ...SPECIAL_POOLS.map(p => ({id: p.id, get text() { return contractRow(p.id, pool(p.id).slot, p.id.startsWith('lp_') ? '__launchpad_pool__' : OWNER, 'Swap'); }})),
      ...[...SPECIAL_LAUNCHES.values()].map(l => ({id: l.contract, text: contractRow(l.contract, l.slot, l.owner ?? l.creator, 'Launchpad')}))],
    [{count: POOLS, id: poolId, text: j => contractRow(poolId(j), bulkPool(j).slot, '__launchpad_pool__', 'Swap')},
      {count: N, id: launchId, text: i => contractRow(launchId(i), createdSlot(i), makerAddress(i % MAKER_COUNT), 'Launchpad')}]);
    return {tokens: tokensList, pools: poolsList, contracts: contractsList};
  })();
  const realIds = new Set([...real, ...realPoolFacts, ...realContracts].map(r => r.id));
  function page(list, key, query) {
    const asked = Number(query.get('limit') || 100);
    const limit = ignoreLimit ? 100 : Math.max(1, Math.min(100, Number.isFinite(asked) ? asked : 100));
    const from = query.has('after') ? list.firstAfter(query.get('after')) : 0;
    const rows = []; for (let i = from; i < Math.min(list.total, from + limit); i++) rows.push(list.textAt(i));
    const more = from + rows.length < list.total;
    const next = more && rows.length ? JSON.stringify(list.idAt(from + rows.length - 1)) : 'null';
    return `{"count":${list.total},"${key}":[${rows.join(',')}],"next_after":${next},"success":true}`;
  }
  function launchAnswer(id) {
    const l = launch(id); if (!l) return null;
    return `{"contract":{"contract_id":${JSON.stringify(id)},"contract_type":"Launchpad","created_slot":${l.slot},"is_active":true,"owner":"${l.owner ?? l.creator}",` +
      `"state":{"Launchpad":{"creator":"${l.creator}","creator_reward_bps":100,"creator_rewards_accrued":0,"description":${JSON.stringify(l.description)},"image_url":"",` +
      `"name":${JSON.stringify(l.name)},"symbol":${JSON.stringify(l.symbol)},"token_id":${JSON.stringify(l.token)},"total_supply":${E18},` +
      `"target_liquidity_xrs":${l.target},"xrs_collected":${l.collected},"tokens_remaining":${l.remaining},"trade_count":${l.trades},` +
      `"xeris_fees_accrued":${l.collected / 100n},"finalized":${l.finalized},"dex_pool_id":${JSON.stringify(l.pool)}}}},"success":true}`;
  }
  function swapAnswer(id) {
    const p = pool(id); if (!p || p.kind === 'real') return null;
    const owner = id.startsWith('lp_') ? '__launchpad_pool__' : OWNER;
    return `{"contract":{"contract_id":${JSON.stringify(id)},"contract_type":"Swap","created_slot":${p.slot},"is_active":true,"owner":"${owner}",` +
      `"state":{"Swap":{"fee_bps":${p.fee},"lp_shares":{"BURNED_LIQUIDITY_000000000000000000000":1000,"${owner}":${p.shares - 1000n}},"price_observations":[],` +
      `"reserve_a":${p.ra},"reserve_b":${p.rb},"token_a":${JSON.stringify(p.a)},"token_b":${JSON.stringify(p.b)},"total_shares":${p.shares}}}},"success":true}`;
  }
  /** The launch tokens WHALE holds so its Tokens list shows values (not Odd Sums, whose holders add up to too much). */
  const VALUE_TOKENS = new Set(['lp_zsnack_cccccc', 'lp_zdollar_dddddd', 'lp_ztwin_eeeeee', 'lp_zsmall_gggggg']);
  /** What the stood-in pools hold of one token, from their fixed reserves. */
  const pooledOf = id => SPECIAL_POOLS.reduce((sum, p) => sum + (p.a === id ? p.ra : 0n) + (p.b === id ? p.rb : 0n), 0n);
  function holdersAnswer(id, query) {
    const t = token(id) ?? null;
    const empty = `{"holder_count":0,"holders":[],"next_after":null,"success":true,"token_id":${JSON.stringify(id)}}`;
    if (!t || t.kind === 'real') return empty;
    if (id === 'lp_zmvmnt_764612') {
      // The node's own Testnet answer for this token: three balances that add up to more than the supply.
      return `{"holder_count":3,"holders":[{"address":"${address('h1')}","balance":90900000000000000},{"address":"${address('h2')}","balance":847003456447790863},` +
        `{"address":"${address('h3')}","balance":1000000000000000000}],"next_after":null,"success":true,"token_id":"${id}"}`;
    }
    const all = holders(t), count = all.length;
    // Odd Sums: as the Testnet node lists lp_mvmnt_764612, holders adding up to 1.9 times the supply. The other
    // tokens WHALE holds for values share what their pools do not hold, so holders and pools add up to the supply.
    const inflated = id === 'lp_zodd_ffffff', held = VALUE_TOKENS.has(id) ? t.supply - pooledOf(id) : t.supply;
    const each = !count ? 0n : inflated ? t.supply * 19n / 120n : held / BigInt(count);
    const asked = Number(query.get('limit') || 100), limit = Math.max(1, Math.min(100, Number.isFinite(asked) ? asked : 100));
    const from = query.has('after') ? all.findIndex(a => a > query.get('after')) : 0;
    const rows = from < 0 ? [] : all.slice(from, from + limit);
    const more = from >= 0 && from + rows.length < all.length;
    const text = rows.map((a, k) => `{"address":"${a}","balance":${from + k === 0 && !inflated ? each + held - each * BigInt(count) : each}}`).join(',');
    return `{"holder_count":${count},"holders":[${text}],"next_after":${more ? JSON.stringify(rows.at(-1)) : 'null'},"success":true,"token_id":${JSON.stringify(id)}}`;
  }
  /** The node's answer (JSON text) for one stood-in Mainnet route, or null when the real node answers it. */
  function node(route, query) {
    if (route === '/v2/tokens') return page(lists.tokens, 'data', query);
    if (route === '/v2/pools') return page(lists.pools, 'pools', query);
    if (route === '/v2/contracts') return page(lists.contracts, 'contracts', query);
    let m = /^\/v2\/token\/(.+)\/holders$/.exec(route);
    if (m && !realIds.has(m[1])) return holdersAnswer(m[1], query);
    m = /^\/v2\/contract\/([^/]+)$/.exec(route);
    if (m && !realIds.has(m[1])) return launchAnswer(m[1]) ?? swapAnswer(m[1]);
    return null;
  }
  const kindOf = route => route === '/v2/tokens' ? 'tokens' : route === '/v2/pools' ? 'pools' : route === '/v2/contracts' ? 'contracts'
    : /\/holders$/.test(route) ? 'holders' : 'contract';
  // ---- pool events ----
  const eventMemo = kept(64);
  /**
   * A pool's events, oldest first: pool_created, then swaps and added liquidity ending on the
   * node's reserves; for zdeep_pool, those at or below tipSlot (the node's tip when not given).
   */
  function events(p, tipSlot = tipHint) {
    if (p.periodic) return deepThrough(tipSlot);
    if (p.grid) return gridThrough(p, tipSlot);
    return eventMemo(p.id, () => {
      const fee = BigInt(p.fee), back = [];
      let A = p.ra, B = p.rb;
      for (let t = p.events - 1; t >= 0 && A > 0n && B > 0n; t--) {
        if (t % 10 === 9) {
          const da = A / 100n, db = B / 100n;
          if (da < 1n || db < 1n) break;
          back.push({kind: 'liquidity_added', amount_in: null, side: null, ra: A, rb: B}); A -= da; B -= db; continue;
        }
        const side = t % 3 === 0 ? 'b' : 'a', after = side === 'a' ? [A, B] : [B, A];
        const x = after[0] / 200n; if (x < 1n) break;
        const before = after[0] - x, net = x - x * fee / 10000n;
        // The reserve before the swap whose output leaves exactly the reserve after it.
        const left = o => o - o * net / (before + net);
        let o = after[1] * (before + net) / before;
        while (o > 0n && left(o) > after[1]) o--;
        while (left(o) < after[1]) o++;
        if (left(o) !== after[1] || o > U64_MAX) break;
        back.push({kind: 'swap', amount_in: x, side, ra: A, rb: B});
        if (side === 'a') { A = before; B = o; } else { B = before; A = o; }
      }
      return [{kind: 'pool_created', amount_in: null, side: null, ra: A, rb: B}, ...back.reverse()]
        .map((e, n) => ({...e, slot: p.slot + n, position: 0, ix: 0, signature: signatureOf(p.id + '#' + n)}));
    });
  }
  // ---- orders without lists ----
  // Launch tokens i ≡ r (mod q), newest first (created slot down, then ID up), from below `before` ([slot, id]).
  function* bulkNewest(before, tipSlot, q = 1, r = 0) {
    if (!N || r >= N) return;
    const limit = Math.min(before ? before[0] : tipSlot, tipSlot);
    let i = firstAtSlot(limit + 1) - 1;
    if (i < 0) return;
    i -= ((i - r) % q + q) % q;
    while (i >= 0) {
      const s = createdSlot(i), group = [];
      while (i >= 0 && createdSlot(i) === s) { group.push(i); i -= q; }
      for (const g of group.reverse()) if (!before || s < before[0] || byteCompare(tokenId(g), before[1]) > 0) yield {slot: s, id: tokenId(g), i: g};
    }
  }
  const newestKey = (x, y) => x.slot !== y.slot ? y.slot - x.slot : byteCompare(x.id, y.id);
  function* merged(a, b, key) {
    let x = a.next(), y = b.next();
    while (!x.done || !y.done) {
      if (y.done || (!x.done && key(x.value, y.value) <= 0)) { yield x.value; x = a.next(); } else { yield y.value; y = b.next(); }
    }
  }
  // The archive's registry keeps printable ASCII IDs only; with oddIds false, only IDs of the usual characters.
  const archivedId = id => LISTED_ID.test(id) && (oddIds || TOKEN_ID.test(id));
  const archived = t => archivedId(t.id);
  const namedNewest = (before, tipSlot, keep) => [...specials, ...real].filter(t => archived(t) && t.slot !== null && t.slot <= tipSlot && keep(t)
    && (!before || t.slot < before[0] || (t.slot === before[0] && byteCompare(t.id, before[1]) > 0))).map(t => ({slot: t.slot, id: t.id, t})).sort(newestKey)[Symbol.iterator]();
  const take = (iterator, count) => { const out = []; for (const item of iterator) { out.push(item.t ?? bulkFacts(item.i)); if (out.length >= count) break; } return out; };
  const newest = (before, tipSlot, count) => take(merged(bulkNewest(before, tipSlot), namedNewest(before, tipSlot, () => true), newestKey), count);
  const madeBy = (t, wallet) => t.authority === wallet || launchOf(t)?.creator === wallet;
  function byMaker(wallet, before, tipSlot, count) {
    const m = MAKERS.get(wallet);
    const bulk = m === undefined ? [][Symbol.iterator]() : bulkNewest(before, tipSlot, MAKER_COUNT, m);
    return take(merged(bulk, namedNewest(before, tipSlot, t => madeBy(t, wallet)), newestKey), count);
  }
  // How many of the indexes below n are r modulo q.
  const countBelow = (q, r, n = N) => n > r ? Math.floor((n - 1 - r) / q) + 1 : 0;
  // The tokens a wallet made, counted as the maker list lists them: created at or below the tip.
  const makerCount = (wallet, tipSlot) => {
    const m = MAKERS.get(wallet);
    return (m === undefined ? 0 : countBelow(MAKER_COUNT, m, firstAtSlot(tipSlot + 1)))
      + [...specials, ...real].filter(t => archived(t) && t.slot !== null && t.slot <= tipSlot && madeBy(t, wallet)).length;
  };
  // Receivers: launch tokens with exactly r receiving wallets, ID order, after `after`.
  function* bulkGroup(r, after) {
    let i = after ? bulkFirstAfter(after) : 0;
    if (r >= 2) { i += ((r - 1 - i) % 250 + 250) % 250; for (; i < N; i += 250) if (bulkCount(i) === r) yield {id: tokenId(i), i}; }
    else for (; i < N; i++) if (bulkCount(i) === r) yield {id: tokenId(i), i};
  }
  const idKey = (x, y) => byteCompare(x.id, y.id);
  const groups = () => [...new Set([...(N ? Array.from({length: 250}, (_, k) => k + 1) : []),
    ...[...specials, ...real].filter(archived).map(receiversOf).filter(r => r > 0)])].sort((a, b) => b - a);
  function byReceivers(before, page) {
    const rows = [];
    if (!before || before[0] > 0) {
      outer: for (const r of groups()) {
        if (before && r > before[0]) continue;
        const after = before && r === before[0] ? before[1] : '';
        const named = [...specials, ...real].filter(t => archived(t) && receiversOf(t) === r && byteCompare(t.id, after) > 0).map(t => ({id: t.id, t})).sort(idKey);
        for (const item of merged(bulkGroup(r, after), named[Symbol.iterator](), idKey)) {
          rows.push({t: item.t ?? bulkFacts(item.i), receivers: r});
          if (rows.length > page) break outer;
        }
      }
      before = null;
    }
    let resume = null;
    if (rows.length <= page) {
      // Tokens no wallet has received yet, in ID order, looking at no more than tailScan (20,000) a page.
      let after = before ? before[1] : '', scanned = 0, index = after ? lists.tokens.firstAfter(after) : 0;
      while (index < lists.tokens.total && scanned < tailScan) {
        const id = lists.tokens.idAt(index++); if (!archivedId(id)) continue;
        scanned++; after = id;
        const t = token(id); if (!t || receiversFast(t) > 0) continue;
        rows.push({t, receivers: 0}); if (rows.length > page) break;
      }
      if (rows.length <= page && scanned === tailScan) resume = [0, after];
    }
    return {rows, resume};
  }
  // ---- search ----
  const foldMemo = kept(60000);
  const folds = t => foldMemo(t.id, () => ({symbol: searchable(t.symbol), name: searchable(t.name)}));
  const INVERSE = {o: ['O', '0'], i: ['I', '1', 'L'], s: ['S', '5'], m: ['M', 'RN'], w: ['W', 'VV']};
  function bulkBySymbol(folded) {
    if (folded === 'pepe') return Array.from({length: countBelow(50, 3, Math.min(N, PEPE_BELOW))}, (_, k) => bulkFacts(3 + 50 * k));
    if (!folded.startsWith('t') || folded.length > 12) return [];
    let options = [''];
    for (const c of folded.slice(1)) {
      const choices = INVERSE[c] ?? (/[a-z]/.test(c) && c !== 'l' ? [c.toUpperCase()] : /[2346789]/.test(c) ? [c] : []);
      options = options.flatMap(o => choices.map(ch => o + ch)); if (!options.length || options.length > 4096) return [];
    }
    const out = [];
    for (const text of options) {
      if (!text || (text.length > 1 && text[0] === '0')) continue;
      const i = parseInt(text, 36);
      if (i < N && !bulkPepe(i) && i.toString(36).toUpperCase() === text && searchable('T' + text) === folded) out.push(bulkFacts(i));
    }
    return out;
  }
  function bulkByName(folded) {
    const out = [];
    NAME_FOLDS.forEach((start, k) => {
      if (!folded.startsWith(start)) return;
      const digits = Array.from(folded.slice(start.length), c => ({o: '0', i: '1', s: '5'})[c] ?? (/[2346789]/.test(c) ? c : 'x')).join('');
      if (!/^\d{1,7}$/.test(digits) || (digits.length > 1 && digits[0] === '0')) return;
      const i = Number(digits);
      if (i < N && i % NAMES.length === k && searchable(`${NAMES[k]} ${i}`) === folded) out.push(bulkFacts(i));
    });
    return out;
  }
  // Equal matches oldest first (created slot up, then ID down; tokens without a slot last, by ID).
  const oldestFirst = (a, b) => (a.slot === null) - (b.slot === null) || (a.slot === null ? byteCompare(a.id, b.id) : a.slot - b.slot || byteCompare(b.id, a.id));
  /** The search's steps; with oldest, its equal symbols and names are one group, oldest first. */
  function search(q, page, {oldest = false} = {}) {
    const folded = searchable(q), found = new Map(); let more = false;
    const window = [];
    for (let i = N - 1; i >= Math.max(0, N - SEARCH_WINDOW); i--) window.push(bulkFacts(i));
    const exact = TOKEN_ID.test(q) ? (() => { const i = bulkIndex(q, 'lp_', true); return i >= 0 && tokenId(i).length === q.length ? [bulkFacts(i)] : []; })() : [];
    const pool = new Map();
    for (const t of [...real, ...specials.filter(archived), ...exact, ...(folded ? [...bulkBySymbol(folded), ...bulkByName(folded)] : []), ...window]) pool.set(t.id, t);
    const all = [...pool.values()];
    const keep = rows => { for (const t of rows) { if (found.has(t.id)) continue; if (found.size === page) { more = true; return; } found.set(t.id, t); } };
    const newestFirst = (a, b) => (b.slot ?? -1) - (a.slot ?? -1) || byteCompare(a.id, b.id);
    const by = key => (a, b) => byteCompare(key(a), key(b)) || newestFirst(a, b);
    const end = folded + '\u{10FFFF}';
    if (TOKEN_ID.test(q)) keep(all.filter(t => lowerAscii(t.id) === lowerAscii(q)).slice(0, page + 1));
    if (folded && oldest) keep(all.filter(t => folds(t).symbol === folded || folds(t).name === folded).sort(oldestFirst).slice(0, page + 1));
    if (folded) {
      if (!oldest) keep(all.filter(t => folds(t).symbol === folded).sort(newestFirst).slice(0, page + 1));
      if (!more && !oldest) keep(all.filter(t => folds(t).name === folded).sort(newestFirst).slice(0, page + 1));
      if (!more) keep(all.filter(t => byteCompare(folds(t).symbol, folded) > 0 && byteCompare(folds(t).symbol, end) < 0).sort(by(t => folds(t).symbol)).slice(0, page + 1));
      if (!more) keep(all.filter(t => byteCompare(folds(t).name, folded) >= 0 && byteCompare(folds(t).name, end) < 0).sort(by(t => folds(t).name)).slice(0, page + 1));
    }
    if (!more && TOKEN_ID.test(q)) {
      const low = lowerAscii(q);
      keep(all.filter(t => lowerAscii(t.id) >= low && lowerAscii(t.id) < low + '\x7f').sort((a, b) => byteCompare(lowerAscii(a.id), lowerAscii(b.id))).slice(0, page + 1));
    }
    if (!more && folded.length >= 3) {
      keep(all.filter(t => lowerAscii(t.id).includes(folded) || folds(t).symbol.includes(folded) || folds(t).name.includes(folded))
        .sort((a, b) => byteCompare(b.id, a.id)).slice(0, page + 1));
    }
    return {rows: [...found.values()], more};
  }
  // Every kept token whose folded symbol is `folded`, uncapped (the stand-in has at most a few dozen).
  const withSymbol = folded => folded ? [...bulkBySymbol(folded), ...[...specials, ...real].filter(x => archived(x) && folds(x).symbol === folded)] : [];
  const symbolCount = folded => Math.min(CAP, withSymbol(folded).length);
  const sameSymbolCount = t => {
    const f = folds(t).symbol; if (!f) return 0;
    return Math.min(CAP, withSymbol(f).length - 1);
  };
  /** One page of the tokens with a folded symbol, oldest first, made at or below the tip, after `before` ([created_slot, id]). */
  const bySymbol = (folded, before, tipSlot, count) => withSymbol(folded)
    .filter(t => t.slot !== null && t.slot <= tipSlot && (!before || t.slot > before[0] || (t.slot === before[0] && byteCompare(t.id, before[1]) < 0)))
    .sort(oldestFirst).slice(0, count);
  /**
   * The wallet that started a token's launch, as the archive gives it: only when the token's own
   * mint authority is that launch, the launch names the token, and the launch's creator is a
   * 32-byte address equal to the contract's owner; otherwise null.
   */
  const starterOf = t => {
    const l = launchOf(t);
    if (!l || t.authority !== l.contract || l.token !== t.id) return null;
    return address32(l.creator) && (l.owner ?? l.creator) === l.creator ? l.creator : null;
  };
  /** A token's newest confirmed issue, send or burn, or null. */
  const lastConfirmed = t => moves(t).findLast(m => m.outcome === 'confirmed') ?? null;
  /**
   * What the archive's 24-hour window finds in a pool between two blocks: its confirmed swap calls
   * (capped at 10,001), whether a call's outcome is not known yet, and the reserves after its last
   * event before the window. A launch's pool that is not replayed has calls and no events; one whose
   * proven history is served is counted as a replayed pool is (its calls are its events).
   */
  function recentOf(p, since, through) {
    if (p.launchPool && !servedProof(p)) {
      const start = p.slot + 1, every = p.every ?? 1200;
      const n0 = Math.max(0, Math.ceil((since - start) / every)), n1 = Math.floor((through - start) / every);
      return {swaps: Math.min(RECENT_CAP, Math.max(0, n1 - n0 + 1)), unknown: p.unknown && n1 >= n0 ? 1 : 0, open: null};
    }
    let swaps = 0, open = null;
    for (const e of events(p, through)) {
      if (e.slot < since) open = e;
      else if (e.slot <= through && e.kind === 'swap') swaps++;
    }
    return {swaps: Math.min(RECENT_CAP, swaps), unknown: 0, open: open && {slot: open.slot, reserve_a: String(open.ra), reserve_b: String(open.rb)}};
  }
  // ---- pools of a token ----
  const priceReserves = () => { const p = namedPools.get(PRICE_POOL); return p ? (p.a === XRS ? [p.ra, p.rb] : [p.rb, p.ra]) : null; };
  function quoteSide(quote, raw) {
    if (quote === XRS) return String(raw < 10n ** 20n ? raw : 10n ** 20n - 1n).padStart(20, '0');
    if (quote === USDC) { const r = priceReserves(); if (!r || r[1] <= 0n) return null; const v = raw * r[0] / r[1]; return String(v < 10n ** 20n ? v : 10n ** 20n - 1n).padStart(20, '0'); }
    return null;
  }
  function poolsOf(t) {
    const listed = (poolsByToken.get(t.id) || []).map(pool);
    if (t.kind === 'bulk' && hasPool(t.i)) listed.push(bulkPool(t.i / 7));
    const rank = p => { const quote = p.a === t.id ? p.b : p.a; return {p, quote, side: quoteSide(quote, p.a === t.id ? p.rb : p.ra)}; };
    const order = (x, y) => x.side !== null && y.side !== null ? (x.side < y.side ? 1 : x.side > y.side ? -1 : byteCompare(x.p.id, y.p.id))
      : x.side !== null ? -1 : y.side !== null ? 1 : byteCompare(x.p.id, y.p.id);
    let ranked = listed.map(rank).sort(order), count = listed.length;
    if (t.id === XRS && POOLS) {
      // Every launch pool trades against XRS: their quote side is the launch token, which has no XRS value.
      const extra = []; for (let j = 0; j < POOLS && extra.length < POOLS_SHOWN; j++) extra.push(rank(bulkPool(j)));
      ranked = [...ranked, ...extra].sort(order); count += POOLS;
    }
    return {shown: ranked.slice(0, POOLS_SHOWN), count: Math.min(count, CAP)};
  }
  return {N, POOLS, stats, lists, node, kindOf, realIds, token, launch, launchOf, pool, holders, moves, activity, holding, walletTokens,
    events, newest, byMaker, makerCount, byReceivers, search, sameSymbolCount, symbolCount, bySymbol, starterOf, lastConfirmed, recentOf, setTip,
    poolsOf, receiversOf, bulkNewest, folds,
    tokenId, poolId, launchId, isWhaleToken, whaleCount: () => Math.min(CAP, countBelow(10, 2) + WHALE_SPECIALS.size)};
}

// ---- the archive ----
const sortKeys = value => Array.isArray(value) ? value.map(sortKeys) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])])) : value;
// The archive's canonical JSON (Python json.dumps with sorted keys, compact, ASCII only).
const canonical = value => JSON.stringify(sortKeys(value)).replace(/[\u0080-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const HASH = /^[a-f0-9]{64}$/;
const CURSOR_ROUTES = ['tokens_receivers', 'tokens_newest', 'tokens_maker', 'tokens_symbol', 'token_moves', 'pool_prices', 'pool_trades', 'address_tokens'];
/** The archive releases the stand-in can answer as: 3 before the trades and symbol routes, 4 with them. */
export const ARCHIVE_STAGES = Object.freeze([3, 4]);
class Refused extends Error { constructor(status, body) { super('refused'); this.status = status; this.body = body; } }
const unavailable = () => new Refused(503, {error: 'Archive request unavailable'});
// token_tables.match(): (kind, identifier) for a token route, null for any other path. The symbol
// list's identifier is its folded text (its cursors are bound to it).
function match(path, params, stage = 4) {
  const keys = [...new Set(params.keys())];
  let found = (stage >= 4 ? /^\/history\/tokens\/(receivers|newest|search|meta|symbol)$/ : /^\/history\/tokens\/(receivers|newest|search|meta)$/).exec(path);
  if (found) {
    const kind = 'tokens_' + found[1];
    const allowed = kind === 'tokens_search' ? ['q'] : kind === 'tokens_meta' ? ['ids'] : kind === 'tokens_symbol' ? ['q', 'cursor'] : ['cursor'];
    if (!keys.every(k => allowed.includes(k)) || (['tokens_search', 'tokens_meta', 'tokens_symbol'].includes(kind) && !keys.includes(allowed[0]))) throw unavailable();
    if (kind !== 'tokens_symbol') return [kind, null];
    const text = searchText(params.get('q'));
    if (text === null) throw unavailable();
    return [kind, searchable(text)];
  }
  const routes = [[/^\/history\/tokens\/maker\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, 'tokens_maker', ['cursor']],
    [/^\/history\/token\/([A-Za-z0-9_-]{1,128})$/, 'token', []], [/^\/history\/token\/([A-Za-z0-9_-]{1,128})\/moves$/, 'token_moves', ['cursor']],
    [/^\/history\/pool\/([A-Za-z0-9_-]{1,128})\/prices$/, 'pool_prices', ['cursor']],
    [/^\/history\/address\/([1-9A-HJ-NP-Za-km-z]{32,44})\/tokens$/, 'address_tokens', ['cursor']]];
  if (stage >= 4) routes.push([/^\/history\/pool\/([A-Za-z0-9_-]{1,128})\/trades$/, 'pool_trades', ['cursor']]);
  for (const [pattern, kind, allowed] of routes) {
    found = pattern.exec(path);
    if (found) { if (!keys.every(k => allowed.includes(k))) throw unavailable(); return [kind, found[1]]; }
  }
  if (/^\/history\/(tokens|token|pool)(\/|$)/.test(path) || /^\/history\/address\/[^/]+\/tokens$/.test(path)) throw unavailable();
  return null;
}
const integer = (n, low = 0) => Number.isSafeInteger(n) && n >= low;
function validBefore(kind, before) {
  if (!Array.isArray(before)) return false;
  if (['tokens_receivers', 'tokens_newest', 'tokens_maker', 'tokens_symbol'].includes(kind)) return before.length === 2 && integer(before[0]) && typeof before[1] === 'string' && LISTED_ID.test(before[1]);
  if (['token_moves', 'pool_prices', 'pool_trades'].includes(kind)) return before.length === 3 && integer(before[0], 1) && integer(before[1]) && before[1] < 4096 && integer(before[2]) && before[2] < 256;
  if (kind === 'address_tokens') return before.length === 2 && integer(before[0], 1) && typeof before[1] === 'string' && TOKEN_ID.test(before[1]);
  return false;
}
const encodeCursor = (kind, ident, revision, tip, before) =>
  Buffer.from(canonical({kind, address: ident, revision, tip_slot: tip.slot, tip_hash: tip.hash, before})).toString('base64url');
// cloud_archive.validate_cursor(), except that the tip block is not looked up: a cursor naming
// the current tip with another hash, or a later tip, or another revision, has expired.
function readCursor(kind, ident, cursor, coverage) {
  if (cursor === null) return null;
  const invalid = () => new Refused(400, {error: {code: 'invalid_cursor', message: 'Invalid pagination cursor.'}});
  if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(cursor)) throw invalid();
  const raw = Buffer.from(cursor, 'base64url');
  if (raw.toString('base64url') !== cursor) throw invalid();
  let value; try { value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw)); } catch { throw invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'address,before,kind,revision,tip_hash,tip_slot'
    || value.kind !== kind || value.address !== ident || !integer(value.revision) || !integer(value.tip_slot, 1) || typeof value.tip_hash !== 'string'
    || !HASH.test(value.tip_hash) || !validBefore(kind, value.before)) throw invalid();
  const tip = coverage.tip;
  if (value.revision !== (coverage.revision ?? 0) || value.tip_slot > tip.slot || (value.tip_slot === tip.slot && value.tip_hash !== tip.hash))
    throw new Refused(410, {error: {code: 'cursor_expired', message: 'Archive page expired; restart pagination.'}});
  return {tip: {slot: value.tip_slot, hash: value.tip_hash}, before: value.before};
}
const JSON_HEADERS = {'content-type': 'application/json', 'cache-control': 'no-store', 'x-xeris-network': 'mainnet', 'x-xeris-chain-id': CHAIN};
// The first block whose made-up time is at or after `ms` (timeOf turned round).
const firstAtTime = ms => 100000 + Math.ceil((ms - timeOf(100000)) / 3362);

/**
 * The archive's token routes over a world, in one of three states:
 * - ready: /history/coverage carries `tokens` and every token route answers;
 * - counting: coverage carries `tokens` with the wire tables part of the way and the mirror not
 *   through its first pass, and every token route answers 503 not_ready with its progress;
 * - old: today's archive: coverage has no `tokens` and token routes are not answered here
 *   (answer() gives null, so the caller passes them to the real archive, which says it has no such route).
 * and as one of two releases (stage):
 * - 4 (the default): coverage's wire part says routes 2; the trades route (/history/pool/<id>/trades)
 *   and the symbol list (/history/tokens/symbol?q=) answer; a record's activity says the last
 *   confirmed move; maker rows carry their launch; search rows carry the launch's starter, equal
 *   matches come oldest first and the answer counts the symbol; a pool's first prices page carries
 *   the last 24 hours (recent) and every prices and trades page how far it is complete;
 * - 3: the release before, with none of those keys or routes.
 * In both, a pool made by a launch (lp_..._xrs_pool) has no events, as the archive cannot replay
 * it; release 4 keeps its calls, so its replay says stopped (no_deploy) and recent counts them.
 * Answers are built on an envelope ({generation, coverage}) of the real archive's /history/coverage.
 */
export function createScaleArchive(world, {state = 'ready', stage = 4, anchors: withAnchors = false} = {}) {
  if (!ARCHIVE_STATES.includes(state)) throw new Error(`SCALE_ARCHIVE must be one of ${ARCHIVE_STATES.join(', ')}`);
  if (!ARCHIVE_STAGES.includes(stage)) throw new Error(`the archive stage must be one of ${ARCHIVE_STAGES.join(', ')}`);
  const four = stage >= 4;
  const readAt = tip => Math.max(0, tip.slot - 2);
  // Release 4's count of launch pools bound and proven (coverage.tokens.anchors), as SPECIAL_POOLS' proof says.
  // The archive always sends it; it is for the operator and no page reads it, so the stand-in adds it
  // only when asked (withAnchors), as a browser client that does not know the key refuses the coverage.
  const proofs = SPECIAL_POOLS.map(p => p.proof).filter(Boolean);
  const anchors = {status: state === 'ready' ? 'ready' : 'building', bound: proofs.filter(proof => proof !== 'unprovable').length, derived: 0,
    confirmed: proofs.filter(proof => ['creation', 'later', 'gate'].includes(proof)).length, unprovable: proofs.filter(proof => proof === 'unprovable').length,
    h1_differs: 0, disagreements: 0, diverged: 0, lost: 0};
  const tokensPart = coverage => {
    const tip = coverage.tip.slot, routes = four ? {routes: 2} : {}, more = four && withAnchors ? {anchors: {...anchors}} : {};
    return state === 'ready'
      ? {wire: {status: 'ready', through_slot: tip, tip_slot: tip, ...routes}, mirror: {status: 'ready', swept_through_slot: readAt(coverage.tip), cycle_started_slot: Math.max(0, tip - 400)}, search_mode: 'trigram', ...more}
      : {wire: {status: 'building', through_slot: Math.floor(tip * 0.62), tip_slot: tip, ...routes}, mirror: {status: 'building', swept_through_slot: null, cycle_started_slot: Math.max(0, tip - 400)}, search_mode: 'trigram', ...more};
  };
  /** The real /history/coverage answer with the `tokens` part this state gives it. */
  function coverage(body) {
    if (state === 'old' || !body?.coverage?.tip) return body;
    const tokens = tokensPart(body.coverage), out = {...body, coverage: {...body.coverage, tokens}};
    if (body.data && typeof body.data === 'object' && body.data.tip) out.data = {...body.data, tokens};
    return out;
  }
  // The block time a token was made, as the archive's stamps() gives it: none for block 0 or a block past the tip.
  const madeAt = (t, tip) => t.slot && t.slot <= tip.slot ? timeOf(t.slot) : null;
  // read: the tip the mirror's copy was read at. The real archive serves a later page as of its
  // cursor's tip, but its rows as the mirror holds them now, so their read_at_slot can be above that tip.
  function registryOut(t, tip, receivers, read = tip) {
    const out = {token_id: t.id, name: cut(t.name, 64), symbol: cut(t.symbol, 20), decimals: t.decimals, current_supply: t.supply === null ? null : String(t.supply),
      max_supply: t.max === null ? null : String(t.max), mint_authority: cut(t.authority, 128) || null, mint_policy: cut(t.policy, 32) || null,
      created_slot: t.slot, created_time_ms: madeAt(t, tip), odd_id: !TOKEN_ID.test(t.id), rwa_hash: null, read_at_slot: readAt(read)};
    if (receivers !== undefined) out.receivers_confirmed = receivers;
    return out;
  }
  // A search or symbol-list row: release 4 adds the launch's starter.
  const foundOut = (t, tip, now) => ({...registryOut(t, tip, world.receiversOf(t), now), ...(four ? {launch_creator: world.starterOf(t)} : {})});
  // A maker-list row: release 4 adds its launch, only when the token's own authority is that launch.
  function madeOut(t, tip, now) {
    const out = registryOut(t, tip, world.receiversOf(t), now);
    if (!four) return out;
    const l = world.launchOf(t);
    out.launch = l && t.authority === l.contract && l.token === t.id
      ? {contract_id: l.contract, finalized: l.finalized, dex_pool_id: l.pool, read_at_slot: readAt(now)} : null;
    return out;
  }
  const moveOut = m => ({signature: m.signature, slot: m.slot, position: m.position, ix: m.ix, kind: m.kind, from_addr: m.from, to_addr: m.to,
    amount_raw: String(m.amount), outcome: m.outcome, block_time_ms: timeOf(m.slot)});
  const eventOut = e => ({signature: e.signature, slot: e.slot, position: e.position, ix: e.ix, kind: e.kind, amount_in: e.amount_in === null ? null : String(e.amount_in),
    side: e.side, reserve_a: String(e.ra), reserve_b: String(e.rb), total_lp_shares: null, block_time_ms: timeOf(e.slot)});
  // The wallet that signed a pool's event n: a 32-byte address, none for one in ten.
  const signerOf = (p, n) => n % 10 === 9 ? null : base58(createHash('sha256').update(`signer:${p.id}#${n}`).digest());
  // A trades row: what went into and came out of the pool, from the event before it; a pool's
  // creation (no event before it) put in both its reserves. A launch pool's creation has no
  // transaction of its own (no signature or signer) and names the launch that made the pool.
  function tradeOut(p, e, previous, n) {
    let ins = [String(e.ra), String(e.rb)], outs = [null, null];
    if (previous) {
      const gain = (now, then) => String(now > then ? now - then : 0n), loss = (now, then) => String(then > now ? then - now : 0n);
      if (e.kind === 'swap') {
        ins = e.side === 'a' ? [gain(e.ra, previous.ra), null] : [null, gain(e.rb, previous.rb)];
        outs = e.side === 'a' ? [null, loss(e.rb, previous.rb)] : [loss(e.ra, previous.ra), null];
      } else ins = [gain(e.ra, previous.ra), gain(e.rb, previous.rb)];
    }
    const launched = four && p.launchPool && e.kind === 'pool_created';
    return {signature: e.signature, slot: e.slot, position: e.position, ix: e.ix, kind: e.kind, side: e.side, in_a: ins[0], in_b: ins[1], out_a: outs[0], out_b: outs[1],
      reserve_a: String(e.ra), reserve_b: String(e.rb), signer: launched ? null : signerOf(p, n), block_time_ms: timeOf(e.slot),
      ...(launched ? {launch_contract: launchOfPool(p)} : {})};
  }
  const launchOfPool = p => /^lp_([A-Za-z0-9_-]+)_xrs_pool$/.exec(p.id)?.[1] ?? null;
  /**
   * The events a pool's answers are drawn from: a deployed pool's every event; release 4's proven
   * launch pools theirs (a launch pool's creation has no signature, and a pool proven from a later
   * trade starts at its earliest exact figures: those after its first trade past its creation, or
   * in its creation block when it had none yet); every other launch pool none.
   */
  function servedEvents(p, tipSlot) {
    if (!p || (p.launchPool && !(four && servedProof(p)))) return [];
    const list = world.events(p, tipSlot);
    if (!p.launchPool) return list;
    if (p.proof !== 'later') return list.map((e, n) => n > 0 ? e : {...e, signature: null});
    return (list.length > 1 ? list.slice(1) : list).map((e, n) => n > 0 ? e : {...e, kind: 'first_known', amount_in: null, side: null, signature: null});
  }
  const below = (row, before) => !before || row.slot < before[0] || (row.slot === before[0] && (row.position < before[1] || (row.position === before[1] && row.ix < before[2])));
  // A pool's replay as the archive keeps it: none for an unknown pool; for a launch's pool none
  // before release 4 (its calls were not kept); from release 4 as its proof says (no_deploy for one
  // not bound to its launch); else running to its newest event. Release 4 adds start (where a
  // launch pool's proven history starts) and waiting_for to every replay.
  function replayOf(p, list, tip) {
    if (!p) return null;
    const plain = {start: null, waiting_for: null};
    if (!p.launchPool) return {status: 'running', through_slot: list.at(-1)?.slot ?? null, waiting_signature: null, stopped_reason: null, ...(four ? plain : {})};
    if (!four) return null;
    if (!servedProof(p)) {
      const reason = p.proof === 'checking' ? 'not_proven' : p.proof === 'unprovable' ? 'node_disagrees' : 'no_deploy';
      return {status: 'stopped', through_slot: null, waiting_signature: null, stopped_reason: reason, ...plain};
    }
    const newest = list.at(-1)?.slot ?? null;
    const start = {from: p.proof === 'later' ? 'later' : 'creation', from_slot: list[0]?.slot ?? p.slot,
      // The block of the node's read that last matched: before the gate for a pool waiting at one.
      checked_through_slot: p.proof === 'gate' ? newest ?? p.slot : Math.max(list[0]?.slot ?? p.slot, tip.slot - 6), launch_id: launchOfPool(p)};
    if (p.proof === 'gate') {
      return {status: 'waiting', through_slot: newest, waiting_signature: signatureOf(p.id + '#gate'), stopped_reason: null, start, waiting_for: 'check'};
    }
    return {status: 'running', through_slot: newest, waiting_signature: null, stopped_reason: null, start, waiting_for: null};
  }
  // The block up to which every call of a pool is in its history (release 4): the tip for a
  // replay that runs, the block before the gate for a launch pool waiting at one, else none.
  function completeOf(p, list, tip) {
    const replay = replayOf(p, list, tip);
    if (!replay || replay.status === 'stopped') return null;
    if (replay.waiting_for === 'check') return Math.min(tip.slot, (list.at(-1)?.slot ?? p.slot) + GATE_AFTER - 1);
    return tip.slot;
  }
  // The last 24 hours of a pool, measured back from the tip's time. The tip's time is the real
  // archive's own verified time when the envelope has one within a day of the made-up block time,
  // so the window is the real last day; the made-up block times (timeOf) place its first block.
  function recentOf(p, tip, envelope) {
    const verified = envelope?.coverage?.verified_at_ms;
    const throughMs = Number.isSafeInteger(verified) && tip.slot === envelope.coverage.tip?.slot && Math.abs(verified - timeOf(tip.slot)) <= DAY_MS
      ? verified : timeOf(tip.slot);
    const since = Math.max(1, Math.min(tip.slot, firstAtTime(throughMs - DAY_MS)));
    const found = p ? world.recentOf(p, since, tip.slot) : {swaps: 0, unknown: 0, open: null};
    return {since_slot: since, through_slot: tip.slot, through_ms: throughMs, ...found};
  }
  function record(t, tip) {
    const pools = world.poolsOf(t), launch = world.launchOf(t), activity = world.activity(t);
    const makers = [...new Set([launch?.creator, t.authority].filter(m => typeof m === 'string' && ACCOUNT.test(m)))];
    if (four && activity) {
      const last = world.lastConfirmed(t);
      Object.assign(activity, {last_confirmed_slot: last?.slot ?? null, last_confirmed_time_ms: last ? timeOf(last.slot) : null, last_confirmed_signature: last?.signature ?? null});
    }
    return {...registryOut(t, tip), activity,
      launch: launch && {contract_id: launch.contract, token_id: launch.token, creator: launch.creator, xrs_collected: String(launch.collected), target: String(launch.target),
        tokens_remaining: String(launch.remaining), trade_count: launch.trades, finalized: launch.finalized, dex_pool_id: launch.pool,
        description: cut(launch.description, 280), read_at_slot: readAt(tip)},
      pools: pools.shown.map(({p, quote}) => ({pool_id: p.id, token_a: p.a, token_b: p.b, quote_token: quote, reserve_a: String(p.ra), reserve_b: String(p.rb),
        fee_bps: p.fee, is_active: p.active, read_at_slot: readAt(tip)})),
      pool_count: pools.count,
      // Complete for every token but XRS, whose pools grow with each finished launch.
      pools_complete: t.id !== XRS,
      same_symbol_count: world.sameSymbolCount(t),
      maker_count: Math.min(CAP, makers.reduce((sum, m) => sum + world.makerCount(m, tip.slot), 0)),
      created_time_ms: madeAt(t, tip)};
  }
  function walletRows(wallet, before, tip, count) {
    if (wallet === WHALE) {
      const rows = [];
      const specials = SPECIALS.filter(f => world.isWhaleToken({...f, kind: 'special'}) && f.slot <= tip.slot)
        .map(f => ({slot: f.slot, id: f.id, t: world.token(f.id)}))
        .filter(x => !before || x.slot < before[0] || (x.slot === before[0] && byteCompare(x.id, before[1]) > 0))
        .sort((x, y) => x.slot !== y.slot ? y.slot - x.slot : byteCompare(x.id, y.id));
      let bulk = world.bulkNewest(before, tip.slot, 10, 2), b = bulk.next(), s = 0;
      while (rows.length < count && (!b.done || s < specials.length)) {
        const next = s < specials.length && (b.done || specials[s].slot > b.value.slot || (specials[s].slot === b.value.slot && byteCompare(specials[s].id, b.value.id) < 0))
          ? specials[s++].t : (() => { const t = world.token(b.value.id); b = bulk.next(); return t; })();
        const row = world.holding(next, WHALE); if (row) rows.push(row);
      }
      return {rows, total: world.whaleCount()};
    }
    const all = world.walletTokens(wallet).map(id => world.token(id)).filter(Boolean).map(t => world.holding(t, wallet)).filter(Boolean)
      .sort((x, y) => x.first_slot !== y.first_slot ? y.first_slot - x.first_slot : byteCompare(x.token_id, y.token_id));
    return {rows: all.filter(r => r.first_slot <= tip.slot && (!before || r.first_slot < before[0] || (r.first_slot === before[0] && byteCompare(r.token_id, before[1]) > 0))).slice(0, count),
      total: Math.min(CAP, all.length)};
  }
  /**
   * One request to the archive host (path with its query) over the real coverage envelope:
   * {status, body, headers}, or null when the path is not a token route here (pass it on).
   */
  function answer(target, envelope) {
    const url = new URL(target, 'http://archive.invalid');
    if (url.pathname === '/history/coverage') return null;
    if (state === 'old') return null;
    let route;
    try {
      if (target.length > 2048 || url.pathname.includes('%')) throw unavailable();
      route = match(url.pathname, url.searchParams, stage);
      if (!route) return null;
      for (const key of new Set(url.searchParams.keys())) if (url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key).length > 1024) throw unavailable();
    } catch (error) {
      if (error instanceof Refused) return {status: error.status, body: error.body, headers: {...JSON_HEADERS, ...(error.status === 503 ? {'retry-after': '2'} : {})}};
      throw error;
    }
    const [kind, ident] = route;
    const base = coverage(envelope), result = {generation: base.generation, coverage: base.coverage};
    const reply = (status, body) => ({status, body, headers: {...JSON_HEADERS, ...(status === 503 ? {'retry-after': '2'} : {})}});
    try {
      const position = readCursor(kind, ident, url.searchParams.get('cursor'), base.coverage);
      if (state === 'counting') {
        const tokens = base.coverage.tokens, counted = Math.floor(world.lists.tokens.total * 0.4);
        return reply(503, {...result, data: null, progress: {status: 'building', complete_through_slot: tokens.wire.through_slot, tip_slot: base.coverage.tip.slot,
          swept_tokens: counted, registry_count: counted}, error: {code: 'not_ready', message: 'The token tables are not ready yet.'}});
      }
      const now = base.coverage.tip, tip = position?.tip ?? now, before = position?.before ?? null;
      const paged = CURSOR_ROUTES.includes(kind);
      Object.assign(result, {snapshot_tip: tip, counted_through_slot: base.coverage.tokens.wire.through_slot,
        swept_through_slot: base.coverage.tokens.mirror.swept_through_slot, cycle_started_slot: base.coverage.tokens.mirror.cycle_started_slot});
      let rows, extra = null, resume = null, page = kind === 'token_moves' ? PAGE : kind === 'pool_prices' ? PRICES_PAGE : kind === 'address_tokens' ? ADDRESS_PAGE : PAGE;
      if (kind === 'tokens_receivers') {
        const found = world.byReceivers(before, page);
        rows = found.rows.map(({t, receivers}) => registryOut(t, tip, receivers, now)); resume = found.resume;
        extra = row => [row.receivers_confirmed, row.token_id];
      } else if (kind === 'tokens_newest') {
        rows = world.newest(before, tip.slot, page + 1).map(t => registryOut(t, tip, world.receiversOf(t), now));
        extra = row => [row.created_slot, row.token_id];
      } else if (kind === 'tokens_maker') {
        rows = world.byMaker(ident, before, tip.slot, page + 1).map(t => madeOut(t, tip, now));
        extra = row => [row.created_slot, row.token_id];
      } else if (kind === 'tokens_symbol') {
        rows = world.bySymbol(ident, before, tip.slot, page + 1).map(t => foundOut(t, tip, now));
        extra = row => [row.created_slot, row.token_id];
        result.total = world.symbolCount(ident);
      } else if (kind === 'tokens_search') {
        const q = searchText(url.searchParams.get('q'));
        if (q === null) throw unavailable();
        const found = world.search(q, page, {oldest: four});
        Object.assign(result, {data: found.rows.map(t => foundOut(t, tip, now)), more: found.more, next: null, truncated: false});
        if (four) Object.assign(result, {same_symbol_count: world.symbolCount(searchable(q)), equal_order: 'oldest'});
        return reply(200, result);
      } else if (kind === 'tokens_meta') {
        const text = url.searchParams.get('ids') ?? '';
        const ids = text.length >= 1 && text.length <= 1024 ? text.split(',') : [];
        if (!ids.length || ids.length > META_IDS || !ids.every(id => TOKEN_ID.test(id))) throw unavailable();
        const data = [...new Set(ids)].map(id => world.token(id)).filter(Boolean)
          .map(t => ({token_id: t.id, symbol: cut(t.symbol, 20), name: cut(t.name, 64), decimals: t.decimals, read_at_slot: readAt(tip)}));
        return reply(200, {...result, data, next: null, truncated: false});
      } else if (kind === 'token') {
        const t = world.token(ident);
        return t ? reply(200, {...result, data: record(t, tip), next: null, truncated: false}) : reply(404, {...result, data: null, next: null, truncated: false});
      } else if (kind === 'token_moves') {
        const t = world.token(ident), list = t ? world.moves(t) : [];
        rows = [];
        for (let n = list.length - 1; n >= 0 && rows.length <= page; n--) if (list[n].slot <= tip.slot && below(list[n], before)) rows.push(moveOut(list[n]));
        extra = row => [row.slot, row.position, row.ix];
      } else if (kind === 'pool_prices' || kind === 'pool_trades') {
        const p = world.pool(ident), list = servedEvents(p, tip.slot);
        rows = [];
        for (let n = list.length - 1; n >= 0 && rows.length <= page; n--) {
          if (list[n].slot > tip.slot || !below(list[n], before)) continue;
          // The earliest exact figures are a price, not a trade: the trades route only reads them as the row before the first trade.
          if (kind === 'pool_trades' && list[n].kind === 'first_known') continue;
          rows.push(kind === 'pool_prices' ? eventOut(list[n]) : tradeOut(p, list[n], list[n - 1] ?? null, n));
        }
        extra = row => [row.slot, row.position, row.ix];
        const upTo = list.filter(e => e.slot <= tip.slot);
        result.replay = replayOf(p, upTo, tip);
        if (four) {
          // Every call of a replayed pool is replayed up to the tip, or up to the gate a launch pool waits at; a pool not replayed has no such block.
          result.complete_through_slot = completeOf(p, upTo, tip);
          if (kind === 'pool_prices' && !position) result.recent = recentOf(p, tip, envelope);
        }
      } else {
        const found = walletRows(ident, before, tip, page + 1);
        rows = found.rows; result.total = found.total;
        extra = row => [row.first_slot, row.token_id];
      }
      result.next = null; result.truncated = false;
      if (paged) {
        const more = rows.length > page; rows = rows.slice(0, page);
        const revision = base.coverage.revision ?? 0;
        if (more) Object.assign(result, {next: encodeCursor(kind, ident, revision, tip, extra(rows.at(-1))), truncated: true});
        else if (resume) Object.assign(result, {next: encodeCursor(kind, ident, revision, tip, resume), truncated: true});
      }
      result.data = rows;
      return reply(200, result);
    } catch (error) {
      if (error instanceof Refused) return reply(error.status, error.body);
      return reply(503, {error: 'Archive request unavailable'});
    }
  }
  return {state, stage, coverage, answer, tokensPart};
}

/** A fetch Response for an answer() result. */
export const archiveResponse = ({status, body, headers}) => new Response(JSON.stringify(body), {status, headers});

/**
 * True when an archive path is one of the token routes the stand-in answers (or refuses, as the
 * real archive's token_tables.match() refuses a malformed one); false for every other /history/ path.
 */
export function tokenRoute(pathname) {
  try { return match(pathname, new URLSearchParams()) !== null; } catch { return true; }
}

/**
 * The archive host as scripts/scale-preview.mjs serves it: /history/coverage (exactly, without a
 * query) and the token routes are answered by the stand-in over the real archive's coverage; every
 * other /history/ path goes to the real archive untouched, before the registry or the coverage is
 * read. world() resolves to the current world; coverage() to the real /history/coverage answer as
 * {status, text, body, headers}; real is the real fetch; onRead(status, target) is told of each
 * answer given here. In the 'old' state every path goes to the real archive. stage is the archive
 * release answered (4, or 3 for the one before). Each answer also tells the world the archive's
 * tip, so the node's zdeep_pool holds what the archive's history ends on.
 */
export function createArchiveHost({state = 'ready', stage = 4, anchors = false, world, coverage, real, onRead = () => {}}) {
  if (!ARCHIVE_STATES.includes(state)) throw new Error(`SCALE_ARCHIVE must be one of ${ARCHIVE_STATES.join(', ')}`);
  if (!ARCHIVE_STAGES.includes(stage)) throw new Error(`the archive stage must be one of ${ARCHIVE_STAGES.join(', ')}`);
  return async function archiveHost(href, input = href, init = undefined) {
    const url = new URL(href), target = url.pathname + url.search;
    const isCoverage = url.pathname === '/history/coverage' && !url.search;
    if (state === 'old' || (!isCoverage && !tokenRoute(url.pathname))) return real(input, init);
    let envelope = null;
    try { envelope = await coverage(); } catch { /* no coverage: the archive is unavailable */ }
    if (!envelope) return archiveResponse({status: 503, body: {error: 'Archive request unavailable'}, headers: {...JSON_HEADERS, 'retry-after': '2'}});
    // Without the real archive's coverage there is no envelope: its own answer is passed on.
    if (!envelope.body?.coverage?.tip) {
      const headers = {...envelope.headers}; delete headers['content-encoding']; delete headers['content-length'];
      return new Response(envelope.text, {status: envelope.status, headers});
    }
    const current = await world();
    current.setTip?.(envelope.body.coverage.tip.slot);
    const archive = createScaleArchive(current, {state, stage, anchors});
    if (isCoverage) {
      onRead(envelope.status, target);
      return archiveResponse({status: envelope.status, body: archive.coverage(envelope.body), headers: {...JSON_HEADERS,
        'x-xeris-network': envelope.headers?.['x-xeris-network'] || 'mainnet', 'x-xeris-chain-id': envelope.headers?.['x-xeris-chain-id'] || CHAIN}});
    }
    const answer = archive.answer(target, envelope.body);
    if (!answer) return real(input, init);
    onRead(answer.status, target);
    return archiveResponse(answer);
  };
}

import {searchText} from './token-ids.mjs';

const CHAIN = 'xeris-mainnet-v4', HASH = /^[a-f0-9]{64}$/, MAX_TEXT = 4_194_304;
// Kept small: every store on this origin shares one storage quota.
const CACHE_PREFIX = 'xeris:explorer:history:v1:', CACHE_INDEX = 'xeris:explorer:history-index:v1', CACHE_CHARS = 1_000_000, CACHE_ENTRIES = 40;
const TOKEN = /"(?:\\[\s\S]|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
/**
 * JSON.parse that keeps integers beyond 2^53 as their exact digits (same result as
 * parsePublicJSON) in linear time. The text is parsed once first, which validates it
 * and guarantees every string is closed, so the token scan below never backtracks.
 * Most answers hold no 16-digit run and no 3-digit exponent, so no number can be
 * unsafe or nonfinite and the first parse is the answer.
 */
export function parseArchiveJSON(text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) throw new Error('Invalid public response size');
  const value = JSON.parse(text);
  if (!/\d{16}|[eE][+-]?\d{3}/.test(text)) return value;
  return JSON.parse(text.replace(TOKEN, token => {
    if (token[0] === '"') return token;
    if (!Number.isFinite(Number(token))) throw new Error('Nonfinite public number');
    return /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token)) ? JSON.stringify(token) : token;
  }));
}
// The direct Function route remains usable when a site's SPA rewrite shadows /api.
const HISTORY_BASE='/.netlify/functions/history';
const integer = value => Number.isSafeInteger(value) && value >= 0;
// The archive refuses an identifier it could never hold (block 0, a block number with leading
// zeros, an address or signature of the wrong length) as an invalid request. Those are "not
// found" for a reader, so they are told apart here with the archive's own rules, before any
// request, instead of reading as an outage.
const BASE58=/^[1-9A-HJ-NP-Za-km-z]+$/,BASE58_ALPHABET='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Size(id,expected){
  if(!BASE58.test(id)||id.length<expected||id.length>Math.ceil(expected*1.366))return false;
  let value=0n;for(const char of id)value=value*58n+BigInt(BASE58_ALPHABET.indexOf(char));
  return id.match(/^1*/)[0].length+(value===0n?0:Math.ceil(value.toString(16).length/2))===expected;
}
const holdable={block:id=>/^[1-9][0-9]{0,15}$/.test(id)&&Number.isSafeInteger(Number(id))||HASH.test(id),
  transaction:id=>base58Size(id,64),address:id=>base58Size(id,32)};
const RECORD_PATH=/^\/(block|transaction|address)\/([^/?]+)/;
// Token routes as this client asks for them (q is written the way URLSearchParams writes it).
const TOKEN_PATH=/^\/(?:tokens\/(?:receivers|newest|maker\/[^/?]+)(?:\?cursor=[A-Za-z0-9_-]+)?|tokens\/search\?q=[A-Za-z0-9%+._*-]{1,1024}|tokens\/symbol\?q=[A-Za-z0-9%+._*-]{1,1024}(?:&cursor=[A-Za-z0-9_-]+)?|tokens\/meta\?ids=[A-Za-z0-9_,-]{1,1024}|token\/[^/?]+|(?:token\/[^/?]+\/moves|pool\/[^/?]+\/(?:prices|trades)|address\/[^/?]+\/tokens)(?:\?cursor=[A-Za-z0-9_-]+)?)$/;
const retryAfterMilliseconds=(value,clock)=>{if(typeof value!=='string'||value.length>128)return 0;
  const delay=/^\d+$/.test(value)?Number(value)*1000:Date.parse(value)-clock;
  // A reader would not wait longer than a minute; a larger value from upstream is not obeyed.
  return Number.isFinite(delay)?Math.min(60_000,Math.max(0,Math.ceil(delay))):0};
export class HistoryError extends Error {
  constructor(code, message, {coverage = null, generation = null, retryAfterMs = 0, status = null} = {}) {
    super(message);this.code=code;this.coverage=coverage;this.generation=generation;this.retryAfterMs=retryAfterMs;this.status=status;
  }
}
export function validateCoverage(body) {
  const c=body?.coverage;
  if (!body || typeof body.generation!=='string' || !HASH.test(body.generation) || !c || c.chain_id!==CHAIN
    || !integer(c.indexed_from) || c.indexed_from<1 || !integer(c.tip?.slot) || c.tip.slot<c.indexed_from || !HASH.test(c.tip?.hash)
    || !integer(c.counts?.blocks) || c.counts.blocks<1 || !integer(c.counts?.transactions)
    || c.list_page_size!==100 || c.block_shard_size!==1000 || !Array.isArray(c.gaps)) throw new HistoryError('INVALID_ARCHIVE','Historical archive identity or coverage is invalid.');
  if (c.block_shard_size!==1000 || c.gaps.some(g=>!integer(g.from)||!integer(g.to)||g.from<1||g.to<g.from||g.to>c.tip.slot)) throw new HistoryError('INVALID_ARCHIVE','Historical archive coverage is invalid.');
  if(c.source!==undefined&&(!['cloud','blobs'].includes(c.source)||c.source==='blobs'&&c.stale!==true)
    ||c.stale!==undefined&&typeof c.stale!=='boolean'
    ||c.snapshot_age_ms!=null&&!integer(c.snapshot_age_ms)
    ||c.snapshot_tip_timestamp_ms!=null&&!integer(c.snapshot_tip_timestamp_ms))throw new HistoryError('INVALID_ARCHIVE','Historical archive provenance is invalid.');
  return c;
}
// Daily summary bounds: about 27 years of days, and far more producers, kinds and
// tokens per day than the chain has; anything larger is refused, not trimmed.
const DAILY_DAYS=10_000,DAILY_KEYS=1000,DAILY_KINDS=64,DAY_MS=86_400_000;
const DAILY_OUTCOMES=['confirmed','partial','failed','unknown'];
const DAILY_DAY_KEYS=['day','first_slot','last_slot','blocks','proposers','transactions','kinds','xrs_moved_raw','xrs_unknown_raw','token_transfers','active','new','finished'];
const plainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const exactKeys=(value,keys)=>plainObject(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
const counts=(value,limit,keyTest,valueTest)=>{if(!plainObject(value))return false;const entries=Object.entries(value);
  return entries.length<=limit&&entries.every(([key,count])=>keyTest(key)&&valueTest(count));};
/**
 * Checks a /daily answer field by field. Days are consecutive UTC dates, every block
 * and transaction of the archive is counted once (in a day or as undated), and only
 * the last day is still going. Throws INVALID_ARCHIVE on anything else.
 */
export function validateDaily(body) {
  const c=validateCoverage(body),d=body.data,bad=()=>{throw new HistoryError('INVALID_ARCHIVE','Historical daily summary is invalid.');};
  if(!exactKeys(d,['complete_through_slot','days','undated'])||d.complete_through_slot!==c.tip.slot||!Array.isArray(d.days)||d.days.length>DAILY_DAYS
    ||!exactKeys(d.undated,['blocks','transactions'])||!integer(d.undated.blocks)||!integer(d.undated.transactions))bad();
  let blocks=d.undated.blocks,transactions=d.undated.transactions,previous=null;
  d.days.forEach((day,position)=>{
    if(!exactKeys(day,DAILY_DAY_KEYS)||typeof day.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day.day))bad();
    const time=Date.parse(day.day+'T00:00:00Z');
    if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==day.day||previous!==null&&time!==previous+DAY_MS)bad();
    previous=time;
    const t=day.transactions;
    if(!integer(day.blocks)||!exactKeys(t,['total',...DAILY_OUTCOMES])||!integer(t.total)||DAILY_OUTCOMES.some(k=>!integer(t[k]))
      ||DAILY_OUTCOMES.reduce((sum,k)=>sum+t[k],0)!==t.total||day.finished!==(position<d.days.length-1))bad();
    if(day.blocks===0){
      // A calendar day with no block: only the edges of the list must hold blocks.
      if(day.first_slot!==null||day.last_slot!==null||t.total!==0||position===0||position===d.days.length-1)bad();
    }else if(!integer(day.first_slot)||!integer(day.last_slot)||day.first_slot<c.indexed_from||day.first_slot>day.last_slot
      ||day.last_slot>d.complete_through_slot||day.blocks>day.last_slot-day.first_slot+1)bad();
    let produced=0;
    if(!counts(day.proposers,DAILY_KEYS,key=>/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key),value=>integer(value)&&value>0&&(produced+=value)<=day.blocks))bad();
    if(!counts(day.kinds,DAILY_KINDS,key=>/^[a-z][a-z0-9_]{0,63}$/.test(key),value=>integer(value)&&value<=t.total))bad();
    if(!counts(day.token_transfers,DAILY_KEYS,key=>/^[\x21-\x7e]{1,128}$/.test(key),value=>exactKeys(value,['total','confirmed'])
      &&integer(value.total)&&value.total>0&&integer(value.confirmed)&&value.confirmed<=value.total))bad();
    if([day.xrs_moved_raw,day.xrs_unknown_raw].some(v=>typeof v!=='string'||!/^(?:0|[1-9][0-9]{0,39})$/.test(v))
      ||!integer(day.active)||!integer(day.new)||day.active>t.total||day.new>day.active
      ||t.total===0&&(day.xrs_moved_raw!=='0'||day.xrs_unknown_raw!=='0'||Object.keys(day.token_transfers).length>0))bad();
    blocks+=day.blocks;transactions+=t.total;
  });
  if(blocks!==c.counts.blocks||transactions!==c.counts.transactions)bad();
  return body;
}
// ---- Token routes (archive token tables) ----
// One check per answer, run by the Function before it passes an answer on and again by the
// browser. Every row has known keys only, each of a fixed type and bound; a wrong shape is
// refused whole (the section is then left out), never trimmed into something that looks right.
/** The level of `coverage.tokens.wire.routes` that serves the launch-day routes and fields. */
export const LAUNCH_DAY_ROUTES_LEVEL=2;
const U64=18446744073709551615n,U128=(1n<<128n)-1n,TOKEN_ID=/^[A-Za-z0-9_-]{1,128}$/,WIRE_CURSOR=/^[A-Za-z0-9_-]{1,1024}$/;
const digitsWithin=max=>value=>typeof value==='string'&&/^(?:0|[1-9][0-9]{0,38})$/.test(value)&&BigInt(value)<=max;
const u64=digitsWithin(U64),u128=digitsWithin(U128);
const anyOf=(...checks)=>value=>checks.some(check=>check(value));
const nil=value=>value===null,maybe=check=>anyOf(nil,check);
const tokenId=value=>typeof value==='string'&&TOKEN_ID.test(value);
// The archive also lists tokens whose IDs hold other printable ASCII (a space, '~'): such a
// registry row says odd_id true, and no route path can name it.
const LISTED_ID=/^[\x20-\x7e]{1,128}$/;
const listedId=value=>typeof value==='string'&&LISTED_ID.test(value);
// A mint authority as the archive writes it for any row: its text without control characters
// or lone surrogates, 1 to 128 code points.
const authorityText=value=>typeof value==='string'&&value.length>0&&[...value].length<=128&&!/[\p{Cc}\p{Cs}]/u.test(value);
// Chain text: a string of at most `limit` characters (as the archive cuts it), well formed.
const chainText=limit=>value=>typeof value==='string'&&value.length<=limit*2&&[...value].length<=limit&&!/\p{Cs}/u.test(value)&&!value.includes('\u0000');
const upTo=limit=>value=>integer(value)&&value<=limit;
const flag=value=>typeof value==='boolean'||value===0||value===1;
const statusWord=value=>typeof value==='string'&&/^[a-z][a-z0-9_]{0,31}$/.test(value);
const timeMs=value=>integer(value)&&value>0;
const signatureText=value=>typeof value==='string'&&base58Size(value,64);
const rankText=value=>typeof value==='string'&&/^[0-9]{20}$/.test(value);
const schema=(required,optional={})=>({required,optional});
const REGISTRY=schema({token_id:listedId,symbol:maybe(chainText(20)),name:maybe(chainText(64)),decimals:upTo(255)},
  {current_supply:maybe(u64),max_supply:maybe(u64),mint_authority:maybe(authorityText),mint_policy:maybe(chainText(32)),created_slot:maybe(integer),
    created_time_ms:maybe(timeMs),fold_symbol:maybe(chainText(1024)),fold_name:maybe(chainText(4096)),odd_id:flag,rwa_hash:maybe(value=>typeof value==='string'&&HASH.test(value)),
    generation:integer,read_at_slot:integer,receivers_confirmed:integer});
const address32=value=>typeof value==='string'&&base58Size(value,32);
// A registry row as the search and symbol lists give it: also the wallet that started its launch, when
// the archive could bind that launch to the token (its creator is its owner).
const REGISTRY_FOUND=schema(REGISTRY.required,{...REGISTRY.optional,launch_creator:maybe(address32)});
// A maker's row: also the outcome of the launch that made it, or null for a token a wallet made itself.
const LAUNCH_OUTCOME=schema({contract_id:tokenId,finalized:value=>value===null||typeof value==='boolean',dex_pool_id:maybe(tokenId),read_at_slot:integer});
const MADE=schema(REGISTRY.required,{...REGISTRY.optional,launch:maybe(value=>shaped(value,LAUNCH_OUTCOME))});
// The last issue, send or burn that went through: three keys given together, or none (an older archive).
const LAST_CONFIRMED=['last_confirmed_slot','last_confirmed_time_ms','last_confirmed_signature'];
const ACTIVITY=schema({},{token_id:tokenId,first_seen_slot:maybe(integer),last_slot:maybe(integer),sends_confirmed:integer,sends_all:integer,mints_confirmed:integer,
  mint_sum_raw:u128,burns_confirmed:integer,burn_sum_raw:u128,receivers_confirmed:integer,
  last_confirmed_slot:maybe(value=>integer(value)&&value>=1),last_confirmed_time_ms:maybe(timeMs),last_confirmed_signature:maybe(signatureText)});
const activityRow=value=>{
  if(!shaped(value,ACTIVITY))return false;
  const given=LAST_CONFIRMED.filter(key=>Object.hasOwn(value,key));
  if(!given.length)return true;
  if(given.length!==LAST_CONFIRMED.length)return false;
  const slot=value.last_confirmed_slot;
  // Slot and signature are set together; a time only with a slot.
  if((slot===null)!==(value.last_confirmed_signature===null)||slot===null&&value.last_confirmed_time_ms!==null)return false;
  return slot===null||integer(value.first_seen_slot)&&integer(value.last_slot)&&value.first_seen_slot<=slot&&slot<=value.last_slot;
};
const LAUNCH=schema({contract_id:tokenId},{token_id:maybe(tokenId),creator:maybe(tokenId),xrs_collected:maybe(u64),target:maybe(u64),tokens_remaining:maybe(u64),
  trade_count:maybe(integer),finalized:maybe(flag),dex_pool_id:maybe(tokenId),description:maybe(chainText(280)),read_at_slot:integer});
const POOL=schema({pool_id:tokenId},{token_id:tokenId,quote_token:maybe(tokenId),quote_side_xrs:maybe(rankText),read_at_slot:integer,token_a:tokenId,token_b:tokenId,
  reserve_a:maybe(u64),reserve_b:maybe(u64),fee_bps:maybe(upTo(10_000)),is_active:flag,generation:integer});
const MOVE=schema({slot:integer,position:integer,ix:integer,signature:signatureText,kind:value=>['mint','send','burn'].includes(value),
  amount_raw:u64,outcome:value=>['confirmed','failed','unknown'].includes(value)},
  {token_id:tokenId,from_addr:maybe(tokenId),to_addr:maybe(tokenId),block_time_ms:maybe(timeMs)});
// `first_known`: the pool's state after a trade, the oldest figures that could be proven exactly (a
// launch pool whose history starts after its creation). Only ever the oldest event.
const EVENT_KINDS=['pool_created','liquidity_added','swap','first_known'];
const EVENT=schema({slot:integer,position:integer,ix:integer,kind:value=>EVENT_KINDS.includes(value)},
  {pool_id:tokenId,signature:maybe(signatureText),amount_in:maybe(u64),side:maybe(anyOf(tokenId,value=>value===0||value===1)),reserve_a:maybe(u64),reserve_b:maybe(u64),
    total_lp_shares:maybe(u128),block_time_ms:maybe(timeMs)});
// Where a launch pool's proven history starts, and the block of the node's figures it was checked against.
const REPLAY_START=schema({from:value=>value==='creation'||value==='later',from_slot:integer,checked_through_slot:integer,launch_id:tokenId});
const REPLAY=schema({status:value=>['running','waiting','stopped'].includes(value)},
  {pool_id:tokenId,through_slot:maybe(integer),waiting_signature:maybe(signatureText),stopped_reason:maybe(chainText(128)),
    start:maybe(value=>shaped(value,REPLAY_START)),waiting_for:value=>value===null||value==='outcome'||value==='check'});
const positiveU64=value=>u64(value)&&value!=='0';
// The last 24 hours of a pool, on the first prices page only.
const RECENT_OPEN=schema({slot:integer,reserve_a:positiveU64,reserve_b:positiveU64});
const RECENT=schema({since_slot:integer,through_slot:integer,through_ms:timeMs,swaps:upTo(10_001),unknown:value=>value===0||value===1,
  open:maybe(value=>shaped(value,RECENT_OPEN))});
// One row of a pool's trades: what went into and out of the pool, worked out from the replay.
const TRADE_KINDS=['pool_created','liquidity_added','swap','first_known'];
const TRADE=schema({slot:value=>integer(value)&&value>=1,position:integer,ix:integer,kind:value=>TRADE_KINDS.includes(value),signature:maybe(signatureText),
  reserve_a:positiveU64,reserve_b:positiveU64},
  {pool_id:tokenId,side:value=>value===null||value==='a'||value==='b',in_a:maybe(u64),in_b:maybe(u64),out_a:maybe(u64),out_b:maybe(u64),
    signer:maybe(address32),block_time_ms:maybe(timeMs),launch_contract:tokenId});
const HOLDING=schema({token_id:tokenId,first_slot:integer,last_slot:integer},{address:tokenId,received_moves:integer,moves:integer});
const META=schema({token_id:tokenId,symbol:maybe(chainText(20)),name:maybe(chainText(64)),decimals:upTo(255)},{read_at_slot:integer});
const PROGRESS=schema({status:statusWord},{complete_through_slot:maybe(integer),tip_slot:maybe(integer),swept_tokens:maybe(integer),registry_count:maybe(integer)});
/**
 * A registry row by the archive's own rule (token_tables.registry_fields): odd_id is true exactly
 * when the ID is printable ASCII outside the usual characters. Only such an odd row may carry an
 * ID, or a mint authority, that no link can hold; a usual row keeps both to the usual characters.
 */
const registryRow=(row,rule=REGISTRY)=>shaped(row,rule)&&((row.odd_id===true||row.odd_id===1)
  ?!tokenId(row.token_id)
  :tokenId(row.token_id)&&(row.mint_authority===undefined||maybe(tokenId)(row.mint_authority)));
const shaped=(value,{required,optional})=>plainObject(value)&&Object.keys(value).every(key=>Object.hasOwn(required,key)||Object.hasOwn(optional,key))
  &&Object.entries(required).every(([key,check])=>Object.hasOwn(value,key)&&check(value[key]))
  &&Object.entries(optional).every(([key,check])=>!Object.hasOwn(value,key)||check(value[key]));
/** The token routes, by the kind name the Function and this client use for them. */
export const TOKEN_KINDS=Object.freeze({
  'tokens/receivers':{page:25,paged:true,before:'number-listed'},
  'tokens/newest':{page:25,paged:true,before:'slot-listed'},
  'tokens/maker':{page:25,paged:true,before:'slot-listed'},
  'tokens/search':{page:25,paged:false},
  'tokens/symbol':{page:25,paged:true,before:'slot-listed'},
  'tokens/meta':{page:25,paged:false},
  'token':{page:null,paged:false},
  'token/moves':{page:25,paged:true,before:'position'},
  'pool/prices':{page:500,paged:true,before:'position'},
  'pool/trades':{page:25,paged:true,before:'position'},
  'address/tokens':{page:10,paged:true,before:'number-id'},
});
/**
 * Name-search text, by the site's one rule (searchText in token-ids.mjs, written down in
 * services/history-index/token_search.json). Loose, as the browser takes what a visitor typed:
 * the searched form of the text, or null when it cannot be searched. Not loose, as the Function
 * takes a request: the text itself only when it is already in its searched form
 * (searchText(text) === text), else null, so one search has one address and one shared answer.
 */
export function tokenSearchText(value,{loose=false}={}){
  const text=searchText(value);
  return loose||text===value?text:null;
}
/** The `ids` list of a meta read: 1 to 25 distinct token IDs, at most 1,024 characters joined. */
export function tokenMetaIds(value){
  if(typeof value!=='string'||value.length<1||value.length>1024)return null;
  const ids=value.split(',');
  return ids.length<=25&&ids.every(tokenId)&&new Set(ids).size===ids.length?ids:null;
}
// The pool anchor keeper's counts in /coverage (`tokens.anchors`), for the operator: a status word and
// these counts only, each a whole number or null. Nothing on a page reads it.
const ANCHOR_COUNTS=['bound','derived','confirmed','unprovable','h1_differs','disagreements','diverged','lost'];
/** `coverage.tokens.anchors`: {status, bound, derived, confirmed, unprovable, h1_differs, disagreements, diverged, lost}, the counts optional. */
export const validTokenAnchors=value=>plainObject(value)&&statusWord(value.status)
  &&Object.entries(value).every(([key,item])=>key==='status'||ANCHOR_COUNTS.includes(key)&&(item===null||integer(item)));
/** The `tokens` part of /coverage: status words and slots only, and the anchor counts. Anything else counts as absent. */
export function validTokenCoverage(value){
  const part=value=>statusWord(value)||plainObject(value)&&Object.keys(value).length<=8
    &&Object.entries(value).every(([key,item])=>/^[a-z][a-z0-9_]{0,63}$/.test(key)&&(item===null||statusWord(item)||integer(item)));
  return plainObject(value)&&Object.keys(value).every(key=>['wire','mirror','search_mode','anchors'].includes(key))
    &&part(value.wire)&&part(value.mirror)&&(value.search_mode===undefined||statusWord(value.search_mode))
    &&(value.anchors===undefined||validTokenAnchors(value.anchors));
}
/** The progress object of a 503 not_ready answer from a token route. */
export const validTokenProgress=value=>shaped(value,PROGRESS);
// A registry record may come nested ({token, activity, …}) or with the registry fields at the
// top of `data`; it is always passed on nested.
const RECORD_KEYS=['token','activity','launch','pools','pool_count','pools_complete','same_symbol_count','maker_count','created_time_ms'];
function tokenRecordData(data,id,bad){
  if(!plainObject(data))bad();
  let record=data;
  if(!Object.hasOwn(data,'token')){
    record={token:{}};
    for(const [key,value] of Object.entries(data))(RECORD_KEYS.includes(key)?record:record.token)[key]=value;
  }
  if(Object.keys(record).some(key=>!RECORD_KEYS.includes(key))||!registryRow(record.token)||record.token.token_id!==id)bad();
  for(const [key,valid] of [['activity',maybe(activityRow)],['launch',maybe(value=>shaped(value,LAUNCH))],
    ['pool_count',integer],['pools_complete',value=>typeof value==='boolean'],['same_symbol_count',upTo(1001)],['maker_count',upTo(1001)],['created_time_ms',maybe(timeMs)]])
    if(Object.hasOwn(record,key)&&!valid(record[key]))bad();
  if(record.activity?.token_id!==undefined&&record.activity.token_id!==id)bad();
  if(Object.hasOwn(record,'pools')){
    const pools=record.pools;
    if(!Array.isArray(pools)||pools.length>20||pools.some(pool=>!shaped(pool,POOL)||pool.token_id!==undefined&&pool.token_id!==id)
      ||new Set(pools.map(pool=>pool.pool_id)).size!==pools.length||Object.hasOwn(record,'pool_count')&&record.pool_count<pools.length)bad();
    // Largest first by the ranking value; rows without one come last.
    for(let n=1;n<pools.length;n++){const a=pools[n-1].quote_side_xrs??'',b=pools[n].quote_side_xrs??'';if(b!==''&&(a===''||a<b))bad();}
  }
  return record;
}
const descending=(rows,key)=>rows.every((row,n)=>{if(n===0)return true;const a=key(rows[n-1]),b=key(row);
  for(let i=0;i<a.length;i++){if(a[i]>b[i])return true;if(a[i]<b[i])return false;}return false;});
// Envelope keys that belong to some routes only.
const ENVELOPE_KEYS=[['recent',['pool/prices']],['complete_through_slot',['pool/prices','pool/trades']],
  ['same_symbol_count',['tokens/search']],['equal_order',['tokens/search']],['total',['address/tokens','tokens/symbol']]];
const none=value=>value===undefined||value===null;
/**
 * One trade row by its kind: a creation puts both reserves in, liquidity added puts both sides in,
 * a trade puts one side in and takes the other out, and the earliest exact figures carry no amounts.
 * Only a launch pool's creation, in a history proven from the node's figures, may have no
 * transaction (and so no signer); it may then name the launch contract that made the pool.
 */
function tradeRow(row,replay){
  const ins=[row.in_a,row.in_b],outs=[row.out_a,row.out_b];
  if(row.kind==='first_known')return row.signature===null&&none(row.signer)&&none(row.side)&&[...ins,...outs].every(none)&&row.launch_contract===undefined;
  const launchCreation=row.kind==='pool_created'&&replay?.start!=null;
  if(row.signature===null&&(!launchCreation||!none(row.signer)))return false;
  if(row.launch_contract!==undefined&&(!launchCreation||row.launch_contract!==replay.start.launch_id))return false;
  switch(row.kind){
    case 'pool_created':return none(row.side)&&row.in_a===row.reserve_a&&row.in_b===row.reserve_b&&outs.every(none);
    case 'liquidity_added':return none(row.side)&&ins.every(value=>!none(value))&&outs.every(none);
    case 'swap':{
      if(row.side!=='a'&&row.side!=='b')return false;
      const [paid,other,gave,kept]=row.side==='a'?[row.in_a,row.in_b,row.out_b,row.out_a]:[row.in_b,row.in_a,row.out_a,row.out_b];
      // A swap of nothing pays nothing out; nothing comes out of the pool without something paid in.
      return !none(paid)&&none(other)&&!none(gave)&&none(kept)&&(BigInt(paid)>0n||BigInt(gave)===0n);}
  }
  return false;
}
/**
 * Checks one answer of a token route (after its coverage) and returns a clean copy that holds
 * the known envelope fields only. `request` names what was asked: `id` (token, pool or
 * address) and, for a meta read, `ids`. Throws INVALID_ARCHIVE on any wrong shape.
 */
export function validateTokenAnswer(kind,body,request={}){
  const rule=TOKEN_KINDS[kind],bad=()=>{throw new HistoryError('INVALID_ARCHIVE','Historical token answer is invalid.');};
  if(!rule)bad();
  const coverage=validateCoverage(body),out={generation:body.generation,coverage,data:body.data};
  // The archive's envelope names its continuation `cursor`; `next` is taken as the same field.
  if(Object.hasOwn(body,'cursor')&&Object.hasOwn(body,'next'))bad();
  const cursor=Object.hasOwn(body,'cursor')?body.cursor:body.next;
  if(rule.paged){
    if(!(cursor===null||cursor===undefined||typeof cursor==='string'&&WIRE_CURSOR.test(cursor)))bad();
    out.cursor=cursor??null;
    if(body.truncated!==undefined&&(typeof body.truncated!=='boolean'||body.truncated!==(out.cursor!==null)))bad();
    out.truncated=out.cursor!==null;
  }else if(cursor!==undefined&&cursor!==null)bad();
  for(const key of ['counted_through_slot','swept_through_slot','cycle_started_slot'])
    if(body[key]!==undefined){if(!integer(body[key]))bad();out[key]=body[key];}
  if(body.snapshot_tip!==undefined){const tip=body.snapshot_tip;
    if(!exactKeys(tip,['slot','hash'])||!integer(tip.slot)||tip.slot>coverage.tip.slot||!HASH.test(tip.hash))bad();out.snapshot_tip=tip;}
  const rows=body.data,tipSlot=out.snapshot_tip?.slot??coverage.tip.slot;
  const list=check=>{if(!Array.isArray(rows)||rows.length>rule.page||rows.some(row=>!check(row)))bad();};
  const unique=key=>{if(new Set(rows.map(key)).size!==rows.length)bad();};
  // A listed token's block time: only for a block the answer's tip has reached (never block 0).
  const madeAt=row=>row.created_time_ms===undefined||row.created_time_ms===null
    ||integer(row.created_slot)&&row.created_slot>0&&row.created_slot<=tipSlot;
  // A listed row always says the block it was read at (registry_out): a Xeris-list mark is measured
  // against it, so a row without it could otherwise keep a mark however old it is.
  const listed=(row,rule=REGISTRY)=>registryRow(row,rule)&&madeAt(row)&&integer(row.read_at_slot);
  // Envelope keys a route may carry; on any other route the answer is refused, so a key is only ever
  // read where its rules were checked.
  for(const [key,kinds] of ENVELOPE_KEYS)if(Object.hasOwn(body,key)&&!kinds.includes(kind))bad();
  // A first page is one asked without a cursor; a caller that does not say counts as asking for one.
  const firstPage=request.cursor===undefined||request.cursor===null||request.cursor===false;
  const replayOf=()=>{
    const replay=body.replay??body.pool_replay;
    if(Object.hasOwn(body,'replay')&&Object.hasOwn(body,'pool_replay')||replay!==undefined&&replay!==null&&(!shaped(replay,REPLAY)
      ||replay.pool_id!==undefined&&replay.pool_id!==request.id
      // Waiting for something is said only by a replay that waits; a start is never past the tip.
      ||replay.waiting_for!==undefined&&replay.waiting_for!==null&&replay.status!=='waiting'
      ||replay.start!=null&&(replay.start.from_slot>tipSlot||replay.start.checked_through_slot>tipSlot)))bad();
    return replay??null;
  };
  const completeThrough=()=>{
    if(!Object.hasOwn(body,'complete_through_slot'))return;
    const value=body.complete_through_slot;
    if(value!==null&&!(integer(value)&&value<=tipSlot))bad();
    out.complete_through_slot=value;
  };
  // A pool's creation, or its earliest exact figures, is its oldest event: nothing older can follow it.
  const oldestOnly=kinds=>rows.every((row,n)=>!kinds.includes(row.kind)||n===rows.length-1&&out.cursor===null);
  switch(kind){
    case 'tokens/receivers':
      list(row=>listed(row)&&integer(row.receivers_confirmed));unique(row=>row.token_id);
      if(rows.some((row,n)=>n>0&&rows[n-1].receivers_confirmed<row.receivers_confirmed))bad();
      break;
    case 'tokens/newest':
      list(row=>listed(row)&&Object.hasOwn(row,'created_slot'));unique(row=>row.token_id);
      if(rows.some((row,n)=>n>0&&(rows[n-1].created_slot??-1)<(row.created_slot??-1)))bad();
      break;
    case 'tokens/maker':
      // A launch's outcome belongs to the launch that made the token: its contract is the token's mint authority.
      list(row=>listed(row,MADE)&&Object.hasOwn(row,'created_slot')&&(row.launch===undefined||row.launch===null
        ||row.launch.contract_id===row.mint_authority&&row.launch.read_at_slot<=tipSlot));unique(row=>row.token_id);
      if(rows.some((row,n)=>n>0&&(rows[n-1].created_slot??-1)<(row.created_slot??-1)))bad();
      break;
    case 'tokens/search':
      list(row=>listed(row,REGISTRY_FOUND));unique(row=>row.token_id);
      if(body.more!==undefined){if(typeof body.more!=='boolean')bad();out.more=body.more;}
      if(body.search_mode!==undefined){if(!statusWord(body.search_mode))bad();out.search_mode=body.search_mode;}
      if(body.same_symbol_count!==undefined){if(!upTo(1001)(body.same_symbol_count))bad();out.same_symbol_count=body.same_symbol_count;}
      if(body.equal_order!==undefined){if(body.equal_order!=='oldest')bad();out.equal_order=body.equal_order;}
      break;
    case 'tokens/symbol':
      // Oldest first: made in a known block, in block order, the higher ID first within one block.
      list(row=>listed(row,REGISTRY_FOUND)&&integer(row.created_slot)&&row.created_slot<=tipSlot);unique(row=>row.token_id);
      if(rows.some((row,n)=>n>0&&(rows[n-1].created_slot>row.created_slot||rows[n-1].created_slot===row.created_slot&&rows[n-1].token_id<=row.token_id)))bad();
      if(!upTo(1001)(body.total)||body.total<rows.length)bad();
      out.total=body.total;
      break;
    case 'tokens/meta':{
      const asked=new Set(request.ids||[]);
      list(row=>shaped(row,META)&&asked.has(row.token_id));unique(row=>row.token_id);
      break;}
    case 'token':
      out.data=tokenRecordData(rows,request.id,bad);
      break;
    case 'token/moves':
      list(row=>shaped(row,MOVE)&&(row.token_id===undefined||row.token_id===request.id)&&row.slot<=tipSlot);
      if(!descending(rows,row=>[row.slot,row.position,row.ix]))bad();
      break;
    case 'pool/prices':
      list(row=>shaped(row,EVENT)&&(row.pool_id===undefined||row.pool_id===request.id)&&row.slot<=tipSlot
        &&(row.kind!=='first_known'||row.signature===null&&none(row.amount_in)));
      if(!descending(rows,row=>[row.slot,row.position,row.ix])||!oldestOnly(['first_known']))bad();
      out.replay=replayOf();
      completeThrough();
      if(Object.hasOwn(body,'recent')){
        const recent=body.recent;
        if(!firstPage||recent!==null&&(!shaped(recent,RECENT)||recent.since_slot>recent.through_slot||recent.through_slot>tipSlot
          ||recent.open!==null&&recent.open.slot>=recent.since_slot))bad();
        out.recent=recent;
      }
      break;
    case 'pool/trades':{
      const replay=out.replay=replayOf();
      completeThrough();
      list(row=>shaped(row,TRADE)&&(row.pool_id===undefined||row.pool_id===request.id)&&row.slot<=tipSlot&&tradeRow(row,replay));
      if(!descending(rows,row=>[row.slot,row.position,row.ix])||!oldestOnly(['first_known','pool_created']))bad();
      // Each row follows from the one before it: the older reserves, plus what went in, less what came out.
      for(let n=0;n+1<rows.length;n++){const newer=rows[n],older=rows[n+1];
        for(const side of ['a','b'])
          if(BigInt(older['reserve_'+side])+BigInt(newer['in_'+side]??0)-BigInt(newer['out_'+side]??0)!==BigInt(newer['reserve_'+side]))bad();}
      break;}
    case 'address/tokens':
      list(row=>shaped(row,HOLDING)&&(row.address===undefined||row.address===request.id)&&row.first_slot<=row.last_slot&&row.first_slot<=tipSlot
        &&(row.received_moves===undefined||row.moves===undefined||row.received_moves<=row.moves));
      unique(row=>row.token_id);
      if(rows.some((row,n)=>n>0&&rows[n-1].first_slot<row.first_slot))bad();
      if(!upTo(1001)(body.total)||body.total<rows.length)bad();
      out.total=body.total;
      break;
  }
  return out;
}
function validateRecord(kind,row,coverage) {
  if(!row||typeof row!=='object'||!integer(row.slot)||row.slot<coverage.indexed_from||row.slot>coverage.tip.slot)throw new HistoryError('INVALID_ARCHIVE','Historical record is outside its declared coverage.');
  if(kind==='block'){
    if(typeof row.hash!=='string'||!HASH.test(row.hash)||!integer(row.transaction_count)||!Array.isArray(row.transactions)||row.transactions.length!==row.transaction_count||row.transactions.some(v=>typeof v!=='string')||typeof row.proposer!=='string')throw new HistoryError('INVALID_ARCHIVE','Historical block is malformed.');
  }else if(typeof row.signature!=='string'||typeof row.signer!=='string'||!Array.isArray(row.instructions)||row.instructions.some(v=>!v||typeof v!=='object'||!integer(v.index))||typeof row.wire_base64!=='string')throw new HistoryError('INVALID_ARCHIVE','Historical transaction is malformed.');
  return row;
}
/** How long a names read waits for the archive's token gate when the client does not know it yet. */
export const TOKEN_GATE_WAIT_MS=400;
/**
 * Whether token routes may be asked now, waiting at most `waitMs` for the answer: true or false at once when
 * `history.tokenRoutesKnown()` knows it (a client without that method counts as not knowing), otherwise
 * `tokenRoutesAvailable()` raced against the wait, false when it is later. The read it starts goes on, so a later
 * call knows. Never rejects.
 */
export async function tokenRoutesWithin(history,waitMs=TOKEN_GATE_WAIT_MS,{setTimer=globalThis.setTimeout,clearTimer=globalThis.clearTimeout}={}){
  let known=null;
  try{known=typeof history?.tokenRoutesKnown==='function'?history.tokenRoutesKnown():null;}catch{known=null;}
  if(known===true||known===false)return known;
  if(typeof history?.tokenRoutesAvailable!=='function')return false;
  let timer;
  const late=new Promise(resolve=>{timer=setTimer(()=>resolve(false),waitMs);});
  const asked=Promise.resolve().then(()=>history.tokenRoutesAvailable()).then(value=>value===true,()=>false);
  try{return await Promise.race([asked,late]);}finally{clearTimer(timer);}
}

export function createHistoryClient(network,{fetchImpl=fetch,timeoutMs=10_000,cacheStorage,now=Date.now}={}) {
  if (!['mainnet','testnet'].includes(network)) throw new Error('Unknown network');
  if(cacheStorage===undefined){try{cacheStorage=globalThis.localStorage}catch{cacheStorage=null}}
  const retryNotBefore=new Map(),retryFailures=new Map();
  const cacheKey=path=>CACHE_PREFIX+encodeURIComponent(path);
  const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
  const cached=path=>{try{
    if(!cacheStorage?.getItem)return null;const raw=cacheStorage.getItem(cacheKey(path));if(raw===null)return null;
    if(typeof raw!=='string'||raw.length>1_048_576)throw Error('invalid cache');const envelope=parseArchiveJSON(raw);
    if(!exact(envelope,['version','path','observedAtMs','value'])||envelope.version!==1||envelope.path!==path||!integer(envelope.observedAtMs)||
      envelope.observedAtMs<1||envelope.observedAtMs>now()+2000||!envelope.value||typeof envelope.value!=='object'||Array.isArray(envelope.value))throw Error('invalid cache');
    validateCoverage(envelope.value);return envelope;
  }catch{try{cacheStorage?.removeItem?.(cacheKey(path))}catch{}return null}};
  // Index of cached keys, oldest first, with their sizes. Without one (first run, or
  // an unreadable index) every earlier history entry is removed: none can be evicted later.
  const readIndex=()=>{
    try{const raw=cacheStorage.getItem(CACHE_INDEX);const list=typeof raw==='string'&&raw.length<=65_536?JSON.parse(raw):null;
      if(Array.isArray(list)&&list.length<=CACHE_ENTRIES&&list.every(e=>Array.isArray(e)&&e.length===2&&typeof e[0]==='string'&&e[0].startsWith(CACHE_PREFIX)&&integer(e[1])))return list;}catch{}
    try{const keys=[];for(let i=0;i<cacheStorage.length;i++){const key=cacheStorage.key(i);if(typeof key==='string'&&key.startsWith(CACHE_PREFIX))keys.push(key);}
      keys.forEach(key=>cacheStorage.removeItem(key));}catch{}
    return[];
  };
  const remember=(path,value)=>{try{
    if(!cacheStorage?.setItem)return;const key=cacheKey(path),encoded=JSON.stringify({version:1,path,observedAtMs:now(),value});
    if(encoded.length>1_048_576)return;
    const index=readIndex().filter(([k])=>k!==key);index.push([key,encoded.length]);
    let total=index.reduce((sum,[,size])=>sum+size,0);
    const evict=()=>{const [old,size]=index.shift();total-=size;try{cacheStorage.removeItem(old)}catch{}};
    while(index.length>1&&(index.length>CACHE_ENTRIES||total>CACHE_CHARS))evict();
    // When the origin quota is full, give up older cached answers rather than starve other stores.
    for(;;){try{cacheStorage.setItem(key,encoded);break}catch{if(index.length<=1){index.length=0;break}evict()}}
    try{cacheStorage.setItem(CACHE_INDEX,JSON.stringify(index))}catch{}
  }catch{}};
  // A kept copy of the stored snapshot counts from its newest block, not from the visit that kept it:
  // more than a day old, or of unknown age, it is ignored.
  const outdated=c=>c.source==='blobs'&&!(now()-c.snapshot_tip_timestamp_ms<=DAY_MS&&integer(c.snapshot_tip_timestamp_ms));
  const retained=path=>{const stored=cached(path);if(!stored||outdated(stored.value.coverage))return null;const age=Math.max(0,now()-stored.observedAtMs);
    return{...stored.value,coverage:{...stored.value.coverage,stale:true,snapshot_age_ms:age}}};
  // The newest block the archive said it holds, from its last fresh answer. A block after it is
  // not asked for (the live node has it), which saves a "not found" answer for every new block.
  let tipSeen=null;
  const sawTip=body=>{const slot=body?.coverage?.tip?.slot;if(body?.coverage?.stale!==true&&Number.isSafeInteger(slot))tipSeen={slot,at:now()};};
  const archiveTip=()=>tipSeen&&now()-tipSeen.at<60_000?tipSeen.slot:null;
  async function read(path,{persist=true,check=null}={}) {
    if(network!=='mainnet') throw new HistoryError('DISABLED','Historical archive is available on Mainnet. Testnet remains selected.');
    if(!/^\/(coverage|blocks|transactions|block\/[^/?]+|transaction\/[^/?]+|address\/[^/?]+)(\?cursor=[A-Za-z0-9_-]+)?$/.test(path)&&!/^\/search\?q=[A-Za-z0-9_-]{1,128}$/.test(path)&&path!=='/daily'
      &&!TOKEN_PATH.test(path)) throw new HistoryError('INVALID_REQUEST','Unsupported history request.');
    const target=RECORD_PATH.exec(path);
    if(target&&!holdable[target[1]](target[2]))throw new HistoryError('NOT_INDEXED','No matching record: the archive holds nothing under this identifier.');
    const notBefore=retryNotBefore.get(path)||0;
    if(notBefore>now()){
      // Still being counted: said again until the wait the archive asked for has passed.
      if(retryFailures.get(path)?.code==='NOT_READY')throw retryFailures.get(path);
      const fallback=retained(path);if(fallback)return fallback;
      throw retryFailures.get(path)||new HistoryError('UNAVAILABLE','Historical archive is temporarily unavailable.',{retryAfterMs:notBefore-now()});
    }
    if(notBefore){retryNotBefore.delete(path);retryFailures.delete(path)}
    const controller=new AbortController();let timer,reader;
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new HistoryError('UNAVAILABLE','Historical archive request timed out.'));},timeoutMs);});
    try {
      const response=await Promise.race([fetchImpl(HISTORY_BASE+path,{method:'GET',credentials:'omit',redirect:'error',cache:'no-store',signal:controller.signal}),deadline]);
      if(response.headers.get('x-xeris-network')!=='mainnet'||response.headers.get('x-xeris-chain-id')!==CHAIN){
        // A gateway error page (the Function crashed or timed out at the edge) carries
        // neither header: that is an outage, not a wrong archive. A header that names
        // another network or chain, or an OK answer without them, still fails closed.
        if(!response.ok&&response.headers.get('x-xeris-network')===null&&response.headers.get('x-xeris-chain-id')===null)
          throw new HistoryError('UNAVAILABLE','Historical archive is not published or is temporarily unavailable.',{retryAfterMs:0,status:response.status});
        throw new HistoryError('INVALID_ARCHIVE','Historical archive network binding failed.');
      }
      if(!response.body||Number(response.headers.get('content-length')||0)>4_194_304) throw new HistoryError('INVALID_ARCHIVE','Historical archive response is invalid.');
      reader=response.body.getReader();const chunks=[];let size=0;
      while(true){const {done,value}=await Promise.race([reader.read(),deadline]);if(done)break;size+=value.byteLength;if(size>4_194_304)throw new HistoryError('INVALID_ARCHIVE','Historical archive response is too large.');chunks.push(value);}
      const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length;}
      const body=parseArchiveJSON(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      if(!response.ok){
        if(response.status===404&&body.coverage){validateCoverage(body);sawTip(body);throw new HistoryError('NOT_INDEXED','No matching record in this archive generation.',body);}
        const retryAfterMs=response.status===429||response.status===503?retryAfterMilliseconds(response.headers.get('retry-after'),now()):0;
        // An archive older than its token routes, and a token table still being counted.
        if(response.status===404&&body?.error?.code==='not_deployed')throw new HistoryError('NOT_DEPLOYED','The archive does not serve this route yet.',{status:404});
        if(response.status===503&&body?.error?.code==='not_ready'&&validTokenProgress(body.progress))
          throw Object.assign(new HistoryError('NOT_READY','This part of the archive is still being counted.',{retryAfterMs,status:503}),{progress:body.progress});
        // Should the archive's rules ever be stricter than the check above, a refused record or
        // address identifier is still "not found". A refused list cursor stays an error.
        if(response.status===400&&target&&!path.includes('?'))throw new HistoryError('NOT_INDEXED','No matching record: the archive holds nothing under this identifier.',{status:400});
        throw new HistoryError(response.status===410?'EXPIRED':'UNAVAILABLE',response.status===410?'This archive page expired. Start again from the latest snapshot.':'Historical archive is not published or is temporarily unavailable.',{retryAfterMs,status:response.status});
      }
      // A checked answer only is kept, so a retained copy is never a malformed one.
      validateCoverage(body);if(check)check(body);sawTip(body);retryNotBefore.delete(path);retryFailures.delete(path);if(persist)remember(path,body);return body;
    }catch(error){if(reader)void reader.cancel().catch(()=>{});const failure=error instanceof HistoryError?error:new HistoryError('UNAVAILABLE','Historical archive is not published or is temporarily unavailable.');
      if(['UNAVAILABLE','NOT_READY'].includes(failure.code)&&failure.retryAfterMs>0){retryNotBefore.set(path,now()+failure.retryAfterMs);retryFailures.set(path,failure)}
      const fallback=failure.code==='UNAVAILABLE'?retained(path):null;if(fallback)return fallback;throw failure;}
    finally{clearTimeout(timer);}
  }
  const id=value=>{if(typeof value!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value))throw new HistoryError('INVALID_REQUEST','Invalid history identifier.');return value;};
  // Token routes are asked for only once /coverage has shown the archive serves them
  // (`coverage.tokens`). A fresh answer from the archive itself settles it for the visit;
  // a kept or stored copy is trusted for a minute only. An archive that answers a token
  // route with not_deployed is not asked again during the visit. Only a route without query
  // keys other than `cursor` can teach that: an archive older than the token routes refuses
  // `q` and `ids` before it looks at the path, as a plain 503, so a search or a names read
  // there is unavailable (null, asked again only after the wait it gives), not not_deployed.
  let tokenGate=null,coverageRead=null,notDeployed=false,metaCoverage=null;const metaKept=new Map();
  // A copy from the stored snapshot is always marked stale (validateCoverage refuses one that is
  // not), as is a kept copy, so `stale` alone tells a fresh answer from the archive.
  const learnTokens=body=>{const c=body?.coverage;if(!c)return;
    const available=validTokenCoverage(c.tokens);
    tokenGate={available,routes:available&&plainObject(c.tokens.wire)&&integer(c.tokens.wire.routes)?c.tokens.wire.routes:null,settled:c.stale!==true,until:now()+60_000};};
  // One /coverage read in flight at a time, shared by readiness() and the token gate, so a
  // page that starts both in the same moment asks once.
  const readCoverage=()=>coverageRead??=read('/coverage').then(value=>{learnTokens(value);return value;}).finally(()=>{coverageRead=null;});
  // The archive's tip, learnt when it is not known from the /coverage read the page shares (joined while one is on
  // its way, never a second at once, and at most one a minute of its own). Null when it is still not known (the
  // archive is down and nothing was kept): a caller then leaves the block to the live node.
  // An answer marked stale (the Function's stored snapshot, or a copy the site kept) does not change
  // archiveTip(), but it still says the archive holds every block up to the tip it reports, as the snapshot does:
  // for a minute it is the floor below which a block's time is asked of the archive, so older blocks keep their
  // dates while the node's window has aged past them.
  let tipAskedAt=null,tipFloor=null;
  const floorTip=()=>tipFloor&&now()-tipFloor.at<60_000?tipFloor.slot:null;
  async function learnArchiveTip(){
    if(network!=='mainnet')return null;
    const known=archiveTip()??floorTip();if(known!==null)return known;
    if(!coverageRead){if(tipAskedAt!==null&&now()-tipAskedAt<60_000)return null;tipAskedAt=now();}
    let value=null;try{value=await readCoverage();}catch{}
    const fresh=archiveTip();if(fresh!==null)return fresh;
    const slot=value?.coverage?.tip?.slot;
    if(Number.isSafeInteger(slot))tipFloor={slot,at:now()};
    return floorTip();
  }
  async function tokenRoutesAvailable(){
    if(network!=='mainnet'||notDeployed)return false;
    if(tokenGate&&(tokenGate.settled||tokenGate.until>now()))return tokenGate.available;
    await readCoverage().catch(()=>{tokenGate={available:false,settled:false,until:now()+60_000};});
    return !notDeployed&&tokenGate.available;
  }
  // The same answer without a read: true or false while the client knows it, null when only a
  // new /coverage read could tell (none made yet, one still on its way, or the kept answer has run out).
  function tokenRoutesKnown(){
    try{
      if(network!=='mainnet'||notDeployed)return false;
      return tokenGate&&(tokenGate.settled||tokenGate.until>now())?tokenGate.available===true:null;
    }catch{return null;}
  }
  /**
   * Whether the archive serves the routes and fields its token tables gained for launch day: token routes
   * served (tokenRoutesAvailable) and coverage saying `tokens.wire.routes` is 2. Every part of a page that
   * needs them asks this first; while it is false the page is drawn as before and nothing new is asked.
   */
  async function servesLaunchDayRoutes(){
    return await tokenRoutesAvailable()===true&&!notDeployed&&tokenGate?.routes===LAUNCH_DAY_ROUTES_LEVEL;
  }
  // The same answer without a read, as tokenRoutesKnown() gives it.
  function launchDayRoutesKnown(){
    const known=tokenRoutesKnown();
    return known===true?tokenGate.routes===LAUNCH_DAY_ROUTES_LEVEL:known;
  }
  const cursorArgument=value=>value===null||value===undefined?'':typeof value==='string'&&value.length<=1024&&/^[A-Za-z0-9_-]+$/.test(value)?'?cursor='+value:null;
  const tokenAddress=value=>typeof value==='string'&&holdable.address(value);
  const tokenIdArgument=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
  // One read of a token route: {data,next,coverage,…}, {notReady:{through,tip}}, or null
  // whenever the archive cannot answer it (never an error a page has to catch).
  async function tokenRead(kind,path,request={},{persist=false}={}){
    if(path===null||!await tokenRoutesAvailable())return null;
    try{
      const value=validateTokenAnswer(kind,await read(path,{persist,check:body=>validateTokenAnswer(kind,body,request)}),request);
      const answer={data:value.data,next:value.cursor??null,coverage:value.coverage};
      for(const key of ['counted_through_slot','swept_through_slot','cycle_started_slot','snapshot_tip','more','search_mode','total','replay',
        'recent','complete_through_slot','same_symbol_count','equal_order'])
        if(value[key]!==undefined)answer[key]=value[key];
      return answer;
    }catch(error){
      if(error?.code==='NOT_READY')return{notReady:{through:error.progress.complete_through_slot??null,tip:error.progress.tip_slot??null}};
      if(error?.code==='NOT_DEPLOYED')notDeployed=true;
      return null;
    }
  }
  const listed=(kind,base,cursor,request={})=>{const query=cursorArgument(cursor);
    return tokenRead(kind,query===null?null:base+query,{...request,cursor:Boolean(query)},{persist:query===''});};
  // A route only an archive at launch-day level serves: null at once, without a read of its own, otherwise.
  const launchDayRead=(kind,path,request,options)=>servesLaunchDayRoutes().then(ready=>ready?tokenRead(kind,path,request,options):null);
  return Object.freeze({network,
    readiness:async()=>{if(network!=='mainnet')return{ready:false,reason:'disabled'};try{const value=await readCoverage();return{ready:true,...value};}catch(error){return{ready:false,reason:error.code,error};}},
    tokenRoutesAvailable,tokenRoutesKnown,servesLaunchDayRoutes,launchDayRoutesKnown,archiveTip,learnArchiveTip,
    tokensByReceivers:(cursor=null)=>listed('tokens/receivers','/tokens/receivers',cursor),
    tokensNewest:(cursor=null)=>listed('tokens/newest','/tokens/newest',cursor),
    tokensByMaker:(address,cursor=null)=>tokenAddress(address)?listed('tokens/maker','/tokens/maker/'+address,cursor):Promise.resolve(null),
    // Spelled once, the way the Function shares it: searchText's form (NFKC, outer white space and one leading "$" dropped).
    tokenSearch:query=>{const text=tokenSearchText(query,{loose:true});
      return text===null?Promise.resolve(null):tokenRead('tokens/search','/tokens/search?'+new URLSearchParams({q:text}));},
    // Names, symbols and decimals of up to 25 tokens a read; answers are kept for the visit.
    tokenMeta:async ids=>{
      if(!Array.isArray(ids))return null;
      const wanted=[...new Set(ids.filter(tokenIdArgument))],missing=wanted.filter(key=>!metaKept.has(key)).sort();
      // At most 25 IDs and 1,024 characters a read.
      const parts=[];for(const key of missing){const last=parts.at(-1);
        if(last&&last.length<25&&last.join(',').length+1+key.length<=1024)last.push(key);else parts.push([key]);}
      let coverage=metaCoverage;
      for(const part of parts){
        const answer=await tokenRead('tokens/meta','/tokens/meta?ids='+part.join(','),{ids:part});
        if(!answer||answer.notReady)return answer;
        coverage=metaCoverage=answer.coverage;
        for(const row of answer.data){if(metaKept.size>=5000)metaKept.delete(metaKept.keys().next().value);metaKept.set(row.token_id,row);}
      }
      if(!parts.length&&!await tokenRoutesAvailable())return null;
      return{data:wanted.filter(key=>metaKept.has(key)).map(key=>metaKept.get(key)),next:null,coverage};
    },
    tokenRecord:tokenId=>tokenIdArgument(tokenId)?tokenRead('token','/token/'+tokenId,{id:tokenId},{persist:true}):Promise.resolve(null),
    tokenMoves:(tokenId,cursor=null)=>tokenIdArgument(tokenId)?listed('token/moves','/token/'+tokenId+'/moves',cursor,{id:tokenId}):Promise.resolve(null),
    poolPrices:(poolId,cursor=null)=>tokenIdArgument(poolId)?listed('pool/prices','/pool/'+poolId+'/prices',cursor,{id:poolId}):Promise.resolve(null),
    // A pool's trades, 25 a page, newest first: {data, next, coverage, replay, complete_through_slot, …} | {notReady} | null.
    poolTrades:(poolId,cursor=null)=>{const query=tokenIdArgument(poolId)?cursorArgument(cursor):null;
      return query===null?Promise.resolve(null):launchDayRead('pool/trades','/pool/'+poolId+'/trades'+query,{id:poolId,cursor:Boolean(query)},{persist:query===''});},
    // Every token whose symbol is the text, oldest first, 25 a page: {data, next, coverage, total} | {notReady} | null.
    tokensBySymbol:(text,cursor=null)=>{const q=tokenSearchText(text,{loose:true}),query=cursorArgument(cursor);
      if(q===null||query===null)return Promise.resolve(null);
      return launchDayRead('tokens/symbol','/tokens/symbol?'+new URLSearchParams({q})+(query?'&'+query.slice(1):''),{cursor:Boolean(query)},{persist:query===''});},
    addressTokens:(address,cursor=null)=>tokenAddress(address)?listed('address/tokens','/address/'+address+'/tokens',cursor,{id:address}):Promise.resolve(null),
    page:async(kind,cursor=null,address=null)=>{
      if(!['blocks','transactions','address'].includes(kind)||cursor!==null&&(typeof cursor!=='string'||cursor.length>1024||!/^[A-Za-z0-9_-]+$/.test(cursor)))throw new HistoryError('INVALID_REQUEST','Invalid history page.');
      // A cursor embeds the archive tip, so a page under one is never asked for again: not stored.
      const value=await read('/'+(kind==='address'?'address/'+id(address):kind)+(cursor?'?cursor='+cursor:''),{persist:!cursor});
      if(!Array.isArray(value.data)||value.data.length>100||value.cursor!==null&&(typeof value.cursor!=='string'||value.cursor.length>1024||!/^[A-Za-z0-9_-]+$/.test(value.cursor)))throw new HistoryError('INVALID_ARCHIVE','Historical archive page is invalid.');
      if(!integer(value.snapshot_tip?.slot)||value.snapshot_tip.slot<value.coverage.indexed_from||value.snapshot_tip.slot>value.coverage.tip.slot||!HASH.test(value.snapshot_tip.hash)||value.data.some(row=>row?.slot>value.snapshot_tip.slot))throw new HistoryError('INVALID_ARCHIVE','Historical page snapshot is invalid.');
      value.data.forEach(row=>validateRecord(kind==='blocks'?'block':'transaction',row,value.coverage));
      return value;
    },
    search:async(identifier)=>{
      const query=id(String(identifier)),value=await read('/search?q='+query);
      if(value.type==='address'){
        const row=value.data;
        if(!row||row.address!==query||!Array.isArray(row.transactions)||row.transactions.length>100||row.cursor!==null&&(typeof row.cursor!=='string'||row.cursor.length>1024||!/^[A-Za-z0-9_-]+$/.test(row.cursor)))throw new HistoryError('INVALID_ARCHIVE','Historical address search is invalid.');
        if(!integer(row.snapshot_tip?.slot)||row.snapshot_tip.slot<value.coverage.indexed_from||row.snapshot_tip.slot>value.coverage.tip.slot||!HASH.test(row.snapshot_tip.hash)||row.transactions.some(tx=>tx?.slot>row.snapshot_tip.slot))throw new HistoryError('INVALID_ARCHIVE','Historical address snapshot is invalid.');
        row.transactions.forEach(tx=>validateRecord('transaction',tx,value.coverage));
      }else{
        if(!['block','transaction'].includes(value.type))throw new HistoryError('INVALID_ARCHIVE','Historical search type is invalid.');
        const row=validateRecord(value.type,value.data,value.coverage);
        if(value.type==='transaction'?row.signature!==query:HASH.test(query)?row.hash!==query:row.slot!==Number(query))throw new HistoryError('INVALID_ARCHIVE','Historical search does not match this query.');
      }
      return value;
    },
    // One small answer for every chart that counts by day. Resolves to null while the
    // archive does not serve it (route not deployed, summary not built yet, or down
    // with no retained copy), so callers keep to what they did before.
    daily:async()=>{
      let value;
      try{value=await read('/daily',{check:validateDaily});}
      catch(error){if(error instanceof HistoryError&&['UNAVAILABLE','NOT_INDEXED'].includes(error.code))return null;throw error;}
      return validateDaily(value);
    },
    record:async(kind,identifier)=>{
      if(!['block','transaction'].includes(kind))throw new HistoryError('INVALID_REQUEST','Invalid record type.');
      // Block-time readers ask by numeric slot and keep only the timestamp themselves,
      // so those answers are not stored; record pages ask with the identifier text of their link.
      const value=await read('/'+kind+'/'+id(String(identifier)),{persist:typeof identifier!=='number'});const row=validateRecord(kind,value.data,value.coverage);
      if(!row||typeof row!=='object'||(kind==='transaction'?row.signature!==identifier:/^[a-f0-9]{64}$/.test(String(identifier))?row.hash!==identifier:row.slot!==Number(identifier)))throw new HistoryError('INVALID_ARCHIVE','Historical archive record does not match this link.');
      return value;
    }
  });
}

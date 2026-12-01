import {fold} from './token-fold.mjs';
import {isShownId, searchText} from './token-ids.mjs';
// The legacy Testnet ignores pagination. Project its public registry server-side
// so Netlify and browsers receive a bounded, explicitly partial listing.
export const LEGACY_REGISTRY_MAX_BYTES = 24 * 1024 * 1024;
const MAX_ROWS = 100_000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const UNSIGNED = /^(0|[1-9]\d*)$/;
const U64 = 18446744073709551615n;
// A registry past the proxy's limits is refused with this code, so the page can say there are too
// many to list rather than that the network could not be reached.
export const tooLarge = message => Object.assign(new Error(message), {code: 'TOO_LARGE'});

function losslessRegistry(text) {
  if (typeof text !== 'string' || text.length > LEGACY_REGISTRY_MAX_BYTES ||
      new TextEncoder().encode(text).length > LEGACY_REGISTRY_MAX_BYTES) throw tooLarge('Legacy registry exceeds size limit');
  // Grammar is checked first: on an unclosed string the scan below would restart at
  // every later quote and take quadratic time. On valid JSON every string is closed,
  // so the scan skips complete quoted strings, including escaped quotes, in one pass.
  JSON.parse(text);
  const protectedNumbers = text.replace(/"(?:\\[\s\S]|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
    if (token[0] === '"') return token;
    if (!Number.isFinite(Number(token))) throw new Error('Nonfinite registry number');
    return /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token)) ? JSON.stringify(token) : token;
  });
  return JSON.parse(protectedNumbers);
}

function raw(value, field) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error(`Invalid ${field}`);
  if (!['number', 'string'].includes(typeof value) || !UNSIGNED.test(String(value)) || BigInt(value) > U64) throw new Error(`Invalid ${field}`);
  return String(value);
}

function projectedToken(token) {
  const result = {token_id: token.token_id};
  for (const field of ['name', 'symbol', 'mint_authority']) {
    if (token[field] != null) {
      if (typeof token[field] !== 'string' || token[field].length > 256) throw new Error(`Invalid token ${field}`);
      result[field] = token[field];
    }
  }
  if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 18) throw new Error('Invalid token decimals');
  result.decimals = token.decimals;
  for (const field of ['max_supply', 'current_supply', 'created_slot']) {
    if (token[field] != null) result[field] = raw(token[field], field);
  }
  // The issuing rule decides whether the page may say who can issue more. A value that is not
  // short text is left out rather than cut, so a cut word is never shown as the rule.
  if (typeof token.mint_policy === 'string' && token.mint_policy.length >= 1 && token.mint_policy.length <= 32)
    result.mint_policy = token.mint_policy;
  // Preserve small public RWA descriptors without passing arbitrary large blobs.
  if (token.rwa_metadata != null && typeof token.rwa_metadata === 'object' &&
      !Array.isArray(token.rwa_metadata) && JSON.stringify(token.rwa_metadata).length <= 4096) result.rwa_metadata = token.rwa_metadata;
  return result;
}

// A name search answers at most this many tokens; a read of many IDs takes at most this many.
export const SEARCH_LIMIT = 25;
export const IDS_LIMIT = 25;
const CORE = new Set(['xrs_native', 'xeris_usdc']);
// Newest first: created_slot is a digit string without leading zeros (or absent, as 0), so the
// longer one is the larger; then in ID order.
const slotOf = row => row.created_slot ?? '0';
const newestFirst = (a, b) => {
  const left = slotOf(a), right = slotOf(b);
  if (left.length !== right.length) return right.length - left.length;
  if (left !== right) return left > right ? -1 : 1;
  return a.token_id < b.token_id ? -1 : a.token_id > b.token_id ? 1 : 0;
};
const byId = (a, b) => a < b ? -1 : a > b ? 1 : 0;
// Oldest first, as the archive orders exact matches: a known block before an unknown one, the earlier block
// first, and within one block the higher ID first.
const oldestFirst = (a, b) => {
  const left = a.created_slot, right = b.created_slot;
  if ((left === undefined) !== (right === undefined)) return left === undefined ? 1 : -1;
  if (left !== undefined && left !== right) return left.length !== right.length ? left.length - right.length : left < right ? -1 : 1;
  return byId(b.token_id, a.token_id);
};

/**
 * The registry read once and checked once, for every selection made from it: the rows the routes
 * can carry (`rows`, newest first), the rows whose IDs they cannot (`odd`: empty or with spaces,
 * shown with the ID written out and never looked up), the network's own tokens in registry order,
 * and what was left out. One malformed row (not a record, an ID that is not text, a field of the
 * wrong kind) or one ID written twice is left out and counted, never fatal: the rest of the
 * registry still answers. An ID whose row could not be read is remembered, so asking for it
 * exactly is an unreadable answer rather than "no such token".
 */
export function prepareLegacyRegistry(text) {
  const response = losslessRegistry(text);
  if (response?.success !== true || !Array.isArray(response.data)) throw new Error('Invalid legacy registry');
  if (response.data.length > MAX_ROWS) throw tooLarge('Legacy registry exceeds row limit');
  const byKey = new Map(), unreadable = new Set();
  let invalid = 0;
  for (const row of response.data) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.token_id !== 'string') { invalid++; continue; }
    const id = row.token_id;
    if (unreadable.has(id)) { invalid++; continue; }
    // An ID written twice: neither row can be trusted to be the token, so both are left out.
    if (byKey.has(id)) { byKey.delete(id); unreadable.add(id); invalid += 2; continue; }
    try { byKey.set(id, projectedToken(row)); }
    catch { unreadable.add(id); invalid++; }
  }
  const rows = [], odd = [], core = [];
  for (const row of byKey.values()) {
    if (!ID.test(row.token_id)) {
      // An ID no page could show as it is (too long, or broken text) is left out and counted:
      // a search that found it would otherwise be an answer no page can read.
      if (isShownId(row.token_id)) odd.push(row);
      else { byKey.delete(row.token_id); unreadable.add(row.token_id); invalid++; }
    } else { rows.push(row); if (CORE.has(row.token_id)) core.push(row); }
  }
  rows.sort(newestFirst); odd.sort(newestFirst);
  return {rows, odd, core, byId: byKey, unreadable, total: response.data.length, invalid,
    omitted: odd.length + invalid, folded: null};
}

// Each row's symbol and name once folded, made on the first search of a registry and kept with it.
function foldedRows(registry) {
  if (!registry.folded) {
    const all = [...registry.rows, ...registry.odd].sort(newestFirst);
    registry.folded = all.map(row => ({row, symbol: fold(row.symbol), name: fold(row.name)}));
  }
  return registry.folded;
}
// A row whose ID the routes cannot carry says so, so a page shows its ID written out and no link.
const shown = row => ID.test(row.token_id) ? row : {...row, unlinked: true};

// The tokens a name search finds, best first: the exact ID, then tokens whose symbol or name is
// spelled the same way once folded, oldest first (as the archive orders them on Mainnet), then
// symbols or names that start with the text, then those that contain it, newest first. One more
// than the limit is kept, so the answer can say more matched. Tokens whose IDs the routes cannot
// carry are found too.
function searchRows(registry, q) {
  const wanted = fold(q);
  const tiers = [[], [], [], []];
  for (const {row, symbol, name} of foldedRows(registry)) {
    if (row.token_id === q) { tiers[0].push(row); continue; }
    if (!wanted) continue;
    if (symbol === wanted || name === wanted) tiers[1].push(row);
    else if (symbol.startsWith(wanted) || name.startsWith(wanted)) tiers[2].push(row);
    else if (symbol.includes(wanted) || name.includes(wanted)) tiers[3].push(row);
  }
  tiers[1].sort(oldestFirst);
  const found = [];
  // The other tiers keep the registry's order, newest first.
  for (const tier of tiers) {
    if (found.length > SEARCH_LIMIT) break;
    found.push(...tier.slice(0, SEARCH_LIMIT + 1 - found.length));
  }
  return found;
}

// The IDs of a many-token read in their one spelling: 1 to 25, each an ID, distinct and in byte order.
const idsSpelled = ids => Array.isArray(ids) && ids.length >= 1 && ids.length <= IDS_LIMIT &&
  ids.every((id, i) => typeof id === 'string' && ID.test(id) && (i === 0 || byId(ids[i - 1], id) < 0));

function checkSelection({tokenId = null, ids = null, limit = 100, q = null} = {}) {
  const given = [tokenId, ids, q].filter(value => value !== null).length;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || given > 1 ||
      tokenId !== null && (typeof tokenId !== 'string' || !ID.test(tokenId)) ||
      ids !== null && !idsSpelled(ids) || q !== null && searchText(q) !== q) throw new Error('Invalid registry selection');
}

/**
 * One answer from a prepared registry: an exact token (`tokenId`), up to 25 tokens (`ids`), a name
 * search (`q`), or the network's own tokens and the newest (`limit`). Every answer says how many rows
 * of the registry were left out (`omitted_count`) and how many of those could not be read
 * (`invalid_count`).
 */
export function selectLegacyTokens(registry, selection = {}) {
  checkSelection(selection);
  const {tokenId = null, ids = null, limit = 100, q = null} = selection;
  const counts = {total: registry.total, omitted_count: registry.omitted, invalid_count: registry.invalid};
  if (q !== null) {
    const found = searchRows(registry, q);
    const more = found.length > SEARCH_LIMIT;
    return {success: true, data: found.slice(0, SEARCH_LIMIT).map(shown), ...counts, truncated: more, more,
      coverage: 'name_search', next_after: null};
  }
  if (tokenId !== null) {
    // A row for this ID was there but could not be read: that is not "no such token".
    if (registry.unreadable.has(tokenId)) throw new Error('Invalid token record');
    const row = registry.byId.get(tokenId);
    return {success: true, data: row ? [row] : [], ...counts, truncated: false, coverage: 'exact_token', next_after: null};
  }
  if (ids !== null) {
    // An ID whose row could not be read is left out like a missing one; its amounts stay in raw units.
    const data = ids.map(id => registry.byId.get(id)).filter(Boolean);
    return {success: true, data, ...counts, truncated: false, coverage: 'exact_tokens', next_after: null};
  }
  const core = registry.core.slice(0, limit);
  const chosen = [...core];
  for (const row of registry.rows) {
    if (chosen.length >= limit) break;
    if (!CORE.has(row.token_id)) chosen.push(row);
  }
  return {success: true, data: chosen, ...counts, truncated: chosen.length < registry.total,
    coverage: 'core_and_latest', next_after: null};
}

/** One answer straight from the registry's text (prepareLegacyRegistry, then selectLegacyTokens). */
export function projectLegacyTokens(text, selection = {}) {
  checkSelection(selection);
  return selectLegacyTokens(prepareLegacyRegistry(text), selection);
}
/** True for the IDs of a many-token read in their one spelling: 1 to 25 IDs, distinct and in byte order. */
export const isIdsSelection = idsSpelled;

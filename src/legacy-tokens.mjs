import {fold} from './token-fold.mjs';
import {searchText} from './token-ids.mjs';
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

// A name search answers at most this many tokens.
export const SEARCH_LIMIT = 25;
const newestFirst = (a, b) => {
  const left = BigInt(a.created_slot ?? 0), right = BigInt(b.created_slot ?? 0);
  return left > right ? -1 : left < right ? 1 : a.token_id < b.token_id ? -1 : a.token_id > b.token_id ? 1 : 0;
};
// The tokens a name search finds, best first: the exact ID, then the symbol spelled the same way
// once folded, then symbols or names that start with the text, then those that contain it; newest
// first within each. One more than the limit is kept, so the answer can say more matched.
function searchRows(rows, q) {
  const wanted = fold(q);
  const tiers = [[], [], [], []];
  for (const row of rows) {
    if (row.token_id === q) { tiers[0].push(row); continue; }
    if (!wanted) continue;
    const symbol = fold(row.symbol), name = fold(row.name);
    if (symbol === wanted) tiers[1].push(row);
    else if (symbol.startsWith(wanted) || name.startsWith(wanted)) tiers[2].push(row);
    else if (symbol.includes(wanted) || name.includes(wanted)) tiers[3].push(row);
  }
  const found = [];
  for (const tier of tiers) {
    if (found.length > SEARCH_LIMIT) break;
    found.push(...tier.sort(newestFirst).slice(0, SEARCH_LIMIT + 1 - found.length));
  }
  return found;
}

export function projectLegacyTokens(text, {tokenId = null, limit = 100, q = null} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (tokenId !== null && (typeof tokenId !== 'string' || !ID.test(tokenId))) ||
      (q !== null && (tokenId !== null || searchText(q) !== q))) throw new Error('Invalid registry selection');
  const response = losslessRegistry(text);
  if (response?.success !== true || !Array.isArray(response.data)) throw new Error('Invalid legacy registry');
  if (response.data.length > MAX_ROWS) throw tooLarge('Legacy registry exceeds row limit');
  const rows = [];
  let omittedCount = 0;
  const ids = new Set();
  for (const row of response.data) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.token_id !== 'string') throw new Error('Invalid token record');
    // Legacy history contains empty IDs and IDs with spaces that cannot use the
    // supported detail routes. Report omissions instead of breaking all tokens.
    if (!ID.test(row.token_id)) { omittedCount++; continue; }
    if (ids.has(row.token_id)) throw new Error('Duplicate token identifier');
    ids.add(row.token_id);
    raw(row.created_slot ?? 0, 'created slot');
    rows.push(row);
  }
  let selection;
  if (q !== null) {
    const found = searchRows(rows, q);
    const more = found.length > SEARCH_LIMIT;
    return {success: true, data: found.slice(0, SEARCH_LIMIT).map(projectedToken), total: response.data.length,
      omitted_count: omittedCount, truncated: more, more, coverage: 'name_search', next_after: null};
  }
  if (tokenId !== null) selection = rows.filter(row => row.token_id === tokenId);
  else {
    const core = rows.filter(row => row.token_id === 'xrs_native' || row.token_id === 'xeris_usdc').slice(0, limit);
    const candidates = rows.filter(row => row.token_id !== 'xrs_native' && row.token_id !== 'xeris_usdc');
    candidates.sort(newestFirst);
    selection = [...core, ...candidates.slice(0, limit - core.length)];
  }
  return {success: true, data: selection.map(projectedToken), total: response.data.length,
    omitted_count: omittedCount,
    truncated: tokenId === null && selection.length < response.data.length,
    coverage: tokenId === null ? 'core_and_latest' : 'exact_token', next_after: null};
}

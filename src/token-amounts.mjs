// Token amounts in lists and sentences: "12.5 MVMNT" instead of "12500000000 raw units".
//
// A token amount is whole tokens, at most 4 decimals and rounded down (the full figure goes in
// its title), followed by the token's symbol, which links to the token. The symbol is chain
// text: anyone can choose it. So whenever it could be mistaken for another token's, the token's
// shortened ID follows it: the one rule is idAfterSymbol() of src/verified-tokens.mjs (a copy of a
// network token, the words of a Xeris mark, a symbol that is not plain letters and digits, a money
// code or sign), plus the two cases only the page knows: a symbol shared with another token in view
// (or on the Xeris list), and a token whose name the owner hides, whose ID stands in its place. A
// symbol with nothing visible in it is shown as the ID too. In the text form the symbol is wrapped
// in U+2068 ... U+2069, so a right-to-left symbol cannot move the figure or the ID beside it. When the
// symbol and decimals cannot be read, the amount stays in raw units with the token ID beside it.
//
// Nothing here draws or reads by itself: the views draw what these functions return, and
// createTokenMetaReader() reads symbols and decimals through the explorer API's own tokenMeta(),
// at most once per token for the whole visit.
import {fold} from './token-fold.mjs';
import * as siteList from './verified-tokens.mjs';
import {shownText} from './verified-tokens.mjs';
import {tokenRoutesWithin, TOKEN_GATE_WAIT_MS} from './history-client.mjs';

/** Decimals shown for a token amount in a list or sentence; the full figure goes in its title. */
export const AMOUNT_PLACES = 4;
/** The most characters of a symbol that are shown; a longer one is cut with "…". */
export const SYMBOL_MAX = 20;
/** IDs longer than this are shortened in the middle: their head, "…", their last 8 characters. */
export const ID_SHOWN_MAX = 28;

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const RAW = /^(?:0|[1-9]\d{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const NETWORKS = new Set(['mainnet', 'testnet']);
// The network's own tokens whose amounts have a value in money, and the decimals that value needs.
const VALUED = Object.freeze({xrs_native: {decimals: 9, worth: 'xrs'}, xeris_usdc: {decimals: 6, worth: 'usd'}});

const isId = value => typeof value === 'string' && ID.test(value);

/** Raw units as digit text, when they are a whole u64 (digit text or a safe integer); else null. */
export function unitsOf(value) {
  const text = typeof value === 'string' ? value : Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  if (text === null || !RAW.test(text)) return null;
  return BigInt(text) <= U64_MAX ? text : null;
}

/**
 * Chain text, safe to show: shownText() of src/verified-tokens.mjs (no control characters and nothing that draws
 * as nothing, such as U+3164 or U+2800; one line), cut to `max` characters with "…". '' when nothing visible is left.
 */
export function chainText(value, max = SYMBOL_MAX) {
  const chars = Array.from(shownText(value));
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
}

/** First-strong isolate and pop directional isolate: chain text between them cannot reorder the text around it. */
export const ISOLATE_START = '\u2068', ISOLATE_END = '\u2069';
/** Chain text wrapped so its direction stays its own ("12.5 ⁨אבג⁩ t_rtl" never reads "t_rtl אבג 12.5"). */
export const isolated = text => ISOLATE_START + text + ISOLATE_END;

/** "lp_mvmnt_764612" as it is; an ID past 28 characters as its head, "…" and its last 8 characters. */
export function shortTokenId(id) {
  if (typeof id !== 'string') return '';
  return id.length > ID_SHOWN_MAX ? id.slice(0, ID_SHOWN_MAX - 9) + '…' + id.slice(-8) : id;
}

const group = digits => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const goodDecimals = value => Number.isInteger(value) && value >= 0 && value <= 18;

/**
 * Whole tokens from raw units: {shown, full, cut}. `shown` has at most `places` decimals, rounded down,
 * and is "<0.0001" for an amount above 0 that rounds down to nothing; `full` is the exact figure; both use
 * English grouping, which the views put into the reader's own. Null when the units or decimals are not usable.
 */
export function wholeTokens(unitsRaw, decimals, {places = AMOUNT_PLACES} = {}) {
  const units = unitsOf(unitsRaw);
  if (units === null || !goodDecimals(decimals) || !Number.isInteger(places) || places < 0 || places > 18) return null;
  const padded = units.padStart(decimals + 1, '0');
  const whole = group(decimals ? padded.slice(0, -decimals) : padded);
  const fraction = decimals ? padded.slice(-decimals).replace(/0+$/, '') : '';
  const full = whole + (fraction ? '.' + fraction : '');
  const kept = fraction.slice(0, places).replace(/0+$/, '');
  let shown = whole + (kept ? '.' + kept : '');
  if (shown === '0' && units !== '0') shown = places ? '<0.' + '0'.repeat(places - 1) + '1' : '<1';
  return {shown, full, cut: shown !== full};
}

/** The exact whole-token figure with no grouping ("19581.2"), for a spreadsheet; null when not usable. */
export function plainTokens(unitsRaw, decimals) {
  const figure = wholeTokens(unitsRaw, decimals, {places: 18});
  return figure ? figure.full.replaceAll(',', '') : null;
}

/** "1,000,000 raw units", or "1 raw unit": the fallback when a token's symbol and decimals cannot be read. */
export function rawUnitsText(unitsRaw) {
  const units = unitsOf(unitsRaw);
  if (units === null) return null;
  return units === '1' ? '1 raw unit' : `${group(units)} raw units`;
}

/** Symbol, name and decimals from a meta answer for this token, or null when it cannot be used. */
export function usableMeta(meta, tokenId) {
  if (!meta || typeof meta !== 'object' || !isId(tokenId) || meta.token_id !== tokenId || !goodDecimals(meta.decimals)) return null;
  return meta;
}

/**
 * The folded symbols that two or more different tokens among `metas` share. A symbol in this set is
 * followed by its token's ID wherever it is named on the page.
 */
export function sharedSymbols(metas) {
  const seen = new Map();
  for (const meta of metas || []) {
    if (!meta || !isId(meta.token_id)) continue;
    const folded = fold(chainText(meta.symbol));
    if (!folded) continue;
    if (!seen.has(folded)) seen.set(folded, new Set());
    seen.get(folded).add(meta.token_id);
  }
  return new Set([...seen].filter(([, ids]) => ids.size > 1).map(([folded]) => folded));
}

/**
 * How a token is named beside an amount: {symbol, showId, hidden}. `symbol` is null when it is not shown
 * (a hidden token, or a token with no visible symbol): the ID stands in its place. `showId` is true when the
 * shortened ID must follow the symbol: idAfterSymbol() of the Xeris list says so (a copy of a network token,
 * the words of a Xeris mark, a symbol that is not plain, a money code or sign), or the symbol is shared with
 * another token on the page (`shared`) or with a token on the Xeris list. The network's own tokens and the
 * owner's checked ones are named by their symbol alone.
 * `list` is the Xeris list to judge by (src/verified-tokens.mjs, or createVerifiedTokens() of another list).
 */
export function tokenLabel(meta, network, {shared = null, list = siteList} = {}) {
  const id = meta?.token_id;
  const symbol = chainText(meta?.symbol);
  // On a network the list does not know, the ID is always shown: a symbol is never trusted on its own.
  if (!NETWORKS.has(network)) return {symbol: symbol || null, showId: true, hidden: false};
  try {
    if (list.hidden(network, id)) return {symbol: null, showId: true, hidden: true};
    if (!symbol) return {symbol: null, showId: true, hidden: false};
    if (list.entryOf(network, id)) return {symbol, showId: false, hidden: false};
    const row = {token_id: id, symbol: meta.symbol, name: meta.name, description: meta.description};
    const folded = fold(symbol);
    const copied = list.idAfterSymbol(row, network) !== false ||
      list.listed(network).some(entry => entry.token_id !== id && fold(entry.symbol) === folded) ||
      Boolean(shared && typeof shared.has === 'function' && shared.has(folded));
    return {symbol, showId: copied, hidden: false};
  } catch {
    // When the list cannot be asked, the ID is always shown: a symbol is never trusted on its own.
    return {symbol: symbol || null, showId: true, hidden: false};
  }
}

/**
 * One amount of one token, ready to draw. With a usable meta:
 * {kind: 'tokens', units, token, decimals, number, full, cut, symbol, showId, hidden, idText, worth, text}
 * where `number` is the whole-token figure shown ("12.5"), `full` the exact one for its title, `idText` the
 * shortened ID, `worth` 'xrs' or 'usd' when the amount has a value in money (wXRS and xUSDC on Mainnet;
 * every other token's value needs its pool, which a list does not read) and `text` the whole amount in words
 * ("12.5 ⁨MVMNT⁩", "100 ⁨XRS⁩ fake_xrs": the symbol between U+2068 and U+2069, isolated()). Without one: {kind: 'raw', units, token, number, idText, text}
 * ("1,000,000 raw units"). Null when the units are not a whole u64.
 */
export function tokenAmount(unitsRaw, tokenId, meta, {network = 'mainnet', places = AMOUNT_PLACES, shared = null, list = siteList} = {}) {
  const units = unitsOf(unitsRaw);
  if (units === null) return null;
  const token = isId(tokenId) ? tokenId : null, idText = token ? shortTokenId(token) : '';
  const known = token ? usableMeta(meta, token) : null, figure = known ? wholeTokens(units, known.decimals, {places}) : null;
  if (!figure) return Object.freeze({kind: 'raw', units, token, number: group(units), idText, text: rawUnitsText(units)});
  const label = tokenLabel(known, network, {shared, list});
  const valued = network === 'mainnet' && Object.hasOwn(VALUED, token) && VALUED[token].decimals === known.decimals ? VALUED[token].worth : null;
  const name = label.symbol ?? idText;
  const text = `${figure.shown} ${label.symbol !== null ? isolated(name) : name}${label.symbol !== null && label.showId ? ' ' + idText : ''}`;
  return Object.freeze({kind: 'tokens', units, token, decimals: known.decimals, number: figure.shown, full: figure.full, cut: figure.cut,
    symbol: label.symbol, showId: label.showId, hidden: label.hidden, idText, worth: valued, text});
}

/** "12.5 ⁨MVMNT⁩" (with the ID after a symbol that needs it), or null when the meta cannot be used. */
export function tokenAmountText(unitsRaw, meta, {places = AMOUNT_PLACES, network = 'mainnet', shared = null, list = siteList} = {}) {
  const amount = tokenAmount(unitsRaw, meta?.token_id, meta, {places, network, shared, list});
  return amount?.kind === 'tokens' ? amount.text : null;
}

/**
 * The amount part of a sentence before the token's symbol and decimals are known: it says the raw units
 * and carries `units` and `token`, so a view can write it as whole tokens once they are read.
 */
export function amountPart(units, tokenId) {
  const exact = unitsOf(units);
  if (exact === null) return null;
  return {type: 'amount', value: rawUnitsText(exact), raw: null, native: false, units: exact, token: isId(tokenId) ? tokenId : null};
}

/**
 * The token columns of one row of a transaction file (token_symbol, token_decimals, amount_tokens in
 * history-views.mjs CSV_TOKEN_COLUMNS): [symbol, decimals, exact whole tokens]. Empty cells when
 * the row has no token amount or its meta could not be read; the symbol is left empty for a hidden token.
 */
export function csvTokenCells(unitsRaw, tokenId, meta, {network = 'mainnet', list = siteList} = {}) {
  const units = unitsOf(unitsRaw), known = units !== null && isId(tokenId) ? usableMeta(meta, tokenId) : null;
  if (!known) return ['', '', ''];
  const label = tokenLabel(known, network, {list});
  return [label.hidden ? '' : label.symbol ?? '', String(known.decimals), plainTokens(units, known.decimals) ?? ''];
}

/** The most IDs the archive's meta route takes in one read. */
export const ARCHIVE_META_IDS = 25;
/** How long a list waits for the archive's names before the node is asked instead. */
export const ARCHIVE_META_WAIT_MS = 2500;
/** How long the meta route is left alone after the archive said its token tables are still being counted. */
export const ARCHIVE_META_QUIET_MS = 60_000;
// What each history client has said about its meta route, shared by every seam made over it.
const quietUntil = new WeakMap();
const META_ROW = row => row !== null && typeof row === 'object' && isId(row.token_id) && goodDecimals(row.decimals);

/**
 * The seam for the archive's one-read meta route (/history/tokens/meta): `ids -> Promise<{data}|null>`, which
 * explorer-api's tokenMeta() asks before the node (createExplorerAPI's `archiveMeta`, and the `archive` option of
 * createTokenMetaReader). It asks only once the history client has said the archive serves token routes, so before the
 * archive is redeployed, on Testnet, and while the archive cannot be reached nothing is asked and the node answers
 * exactly as before. A gate the client does not know yet is waited for at most `gateMs` (tokenRoutesWithin); when it is
 * later, this call is null and a later one uses the archive. One call is one read of at most 25 IDs. An answer that is
 * not ready, missing, or later than `waitMs` is null, so the node answers instead; after a not-ready answer the route is
 * left alone for `quietMs`.
 * Rows keep the archive's `read_at_slot`, so the Xeris-list mark (markOf) is never given from them without a
 * tip slot. Null when `history` has no meta route.
 */
export function archiveMetaRoute(history, {waitMs = ARCHIVE_META_WAIT_MS, gateMs = TOKEN_GATE_WAIT_MS, quietMs = ARCHIVE_META_QUIET_MS, now = Date.now,
  setTimer = globalThis.setTimeout, clearTimer = globalThis.clearTimeout} = {}) {
  if (!history || typeof history !== 'object' || typeof history.tokenMeta !== 'function' || typeof history.tokenRoutesAvailable !== 'function') return null;
  const within = work => {
    let timer;
    const late = new Promise(resolve => { timer = setTimer(() => resolve(null), waitMs); });
    return Promise.race([Promise.resolve().then(work), late]).finally(() => clearTimer(timer));
  };
  return async ids => {
    const wanted = [...new Set(Array.isArray(ids) ? ids.filter(isId) : [])].slice(0, ARCHIVE_META_IDS);
    if (!wanted.length || (quietUntil.get(history) ?? 0) > now()) return null;
    try {
      const answer = await within(async () => await tokenRoutesWithin(history, gateMs, {setTimer, clearTimer}) ? history.tokenMeta(wanted) : null);
      if (answer?.notReady) { quietUntil.set(history, now() + quietMs); return null; }
      if (!Array.isArray(answer?.data)) return null;
      return {data: answer.data.filter(row => META_ROW(row) && wanted.includes(row.token_id))};
    } catch {
      return null;
    }
  };
}

/**
 * Reads symbols and decimals for the tokens on a page, through `api.tokenMeta()` (its own cache is shared, so
 * a token read by another page of this visit is not read again). Each token is asked for at most once at a
 * time, and a token that could not be read is not asked again for `retryMs`.
 * Returns {read(ids) -> Promise<Map<id, meta>>, known(id) -> meta|null}. read() never rejects.
 */
export function createTokenMetaReader(api, {archive = null, now = Date.now, retryMs = 30_000} = {}) {
  const found = new Map(), pending = new Map(), missed = new Map();
  const options = typeof archive === 'function' ? {archive} : {};
  const waiting = id => missed.has(id) && now() - missed.get(id) < retryMs;
  async function read(ids) {
    const wanted = [...new Set(Array.isArray(ids) ? ids.filter(isId) : [])];
    const fresh = wanted.filter(id => !found.has(id) && !pending.has(id) && !waiting(id));
    if (fresh.length && typeof api?.tokenMeta === 'function') {
      const task = Promise.resolve().then(() => api.tokenMeta(fresh, options)).then(answer => {
        for (const id of fresh) {
          const meta = answer instanceof Map ? usableMeta(answer.get(id), id) : null;
          if (meta) { found.set(id, Object.freeze({...meta})); missed.delete(id); } else missed.set(id, now());
        }
      }, () => { for (const id of fresh) missed.set(id, now()); }).finally(() => { for (const id of fresh) pending.delete(id); });
      for (const id of fresh) pending.set(id, task);
    }
    await Promise.all(wanted.map(id => pending.get(id)).filter(Boolean));
    return new Map(wanted.filter(id => found.has(id)).map(id => [id, found.get(id)]));
  }
  return Object.freeze({read, known: id => found.get(id) ?? null});
}

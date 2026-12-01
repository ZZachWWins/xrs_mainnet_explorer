// The Xeris list: the network's own tokens and the project tokens the explorer's owner
// has checked (data/verified-tokens.json), the token IDs whose names the owner hides,
// and the fixed words a copy of a network token is recognised by.
//
// The network's own tokens and the reserved words are written out here, so the marks
// and the copy warnings work even in a build without the data file. The owner's list
// reaches the browser inside this module (OWNER_LIST below); there is no separate read.
import {fold, FOLD_MAP} from './token-fold.mjs';

const NETWORKS = Object.freeze(['mainnet', 'testnet']);
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * What counts as a web address in a list entry's symbol, name or note. The build's check refuses exactly what this
 * matches (so "Dr.Pepe" is refused there too, with a message), and an entry that matches it never takes effect here.
 */
export const WEB_ADDRESS = /:\/\/|\bwww\.|\b[\p{L}\p{N}-]+\.(?:[a-z]{2,24})(?:[/:?#]|\b)/iu;
const CONTROL = /[\p{Cc}\p{Cf}]/u;
const MAX_LISTED = 500, MAX_HIDDEN = 1000, MAX_NOTE = 140;
/** Slots after which an archive copy of a row is too old to carry a mark in a list. */
export const MARK_FRESH_SLOTS = 3600;

// The owner's list, as data/verified-tokens.json holds it. The build step replaces this
// one line with the checked file; until it does, only the network's own tokens are listed.
const OWNER_LIST = {"version":1,"networks":{"mainnet":[{"token_id":"xeris_usdc","kind":"network","symbol":"xUSDC","name":"Xeris USD Coin","decimals":6,"mint_authority":"4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL","added":"2026-11-30"},{"token_id":"xrs_native","kind":"network","symbol":"wXRS","name":"Wrapped XRS","decimals":9,"mint_authority":"4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL","added":"2026-11-30"}],"testnet":[{"token_id":"xeris_usdc","kind":"network","symbol":"xUSDC","name":"Xeris USD Coin","decimals":6,"mint_authority":"8evPjjozSHNcoGRcv7zzxwan9sf3ubJ8q9CFzms6AK97","added":"2026-11-30"},{"token_id":"xrs_native","kind":"network","symbol":"wXRS","name":"Wrapped XRS","decimals":9,"mint_authority":"8evPjjozSHNcoGRcv7zzxwan9sf3ubJ8q9CFzms6AK97","added":"2026-11-30"}]},"hidden":{"mainnet":[],"testnet":[]}}; // owner-list

const AUTHORITY = Object.freeze({mainnet: '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL',
  testnet: '8evPjjozSHNcoGRcv7zzxwan9sf3ubJ8q9CFzms6AK97'});
const networkTokens = network => [
  {token_id: 'xeris_usdc', kind: 'network', symbol: 'xUSDC', name: 'Xeris USD Coin', decimals: 6, mint_authority: AUTHORITY[network], added: '2026-11-30'},
  {token_id: 'xrs_native', kind: 'network', symbol: 'wXRS', name: 'Wrapped XRS', decimals: 9, mint_authority: AUTHORITY[network], added: '2026-11-30'},
].map(entry => Object.freeze(entry));
/** The network's own tokens on each network, independent of the data file. */
export const NETWORK_TOKENS = Object.freeze(Object.fromEntries(NETWORKS.map(network => [network, Object.freeze(networkTokens(network))])));
const NETWORK_IDS = new Set(['xeris_usdc', 'xrs_native']);

/** Words a token not on the list may not use as its symbol, or start or end its symbol with (2.3). */
export const RESERVED = Object.freeze(['xrs', 'xeris', 'usdc', 'xusdc', 'wxrs', 'xerisusdcoin', 'wrappedxrs']);
/**
 * A name is held to less than a symbol: many honest tokens on this network will carry its name ("Xeris Rocket 9",
 * "USDC Killer"). A folded name is a copy when it equals any reserved word, starts or ends with one of these words,
 * or starts with one of NAME_PREFIXES. The words xrs, xeris and usdc count in a name only as the whole name.
 */
export const NAME_EDGE_WORDS = Object.freeze(['xusdc', 'wxrs', 'xerisusdcoin', 'wrappedxrs']);
/** Name beginnings that make a copy of xUSDC ("Xeris USD", "Xeris USD Token"). */
export const NAME_PREFIXES = Object.freeze(['xerisusd']);
// The network thing each reserved word names. Longer words are tried first, so "xusdc2"
// is a copy of xUSDC and not of the XRS coin; `coin` marks the XRS coin itself.
const RESERVED_FOR = Object.freeze({xerisusdcoin: 'xeris_usdc', wrappedxrs: 'xrs_native', xusdc: 'xeris_usdc', wxrs: 'xrs_native',
  usdc: 'xeris_usdc', xeris: 'coin', xrs: 'coin', xerisusd: 'xeris_usdc'});
const longestFirst = words => words.map(word => [fold(word), RESERVED_FOR[word]]).sort((a, b) => b[0].length - a[0].length);
const RESERVED_FOLDED = longestFirst(RESERVED), NAME_EDGES_FOLDED = longestFirst(NAME_EDGE_WORDS), NAME_PREFIXES_FOLDED = longestFirst(NAME_PREFIXES);

/** The words of the Xeris marks; a name, symbol or description containing one is called out. */
export const MARK_WORDS = Object.freeze(['verifiedbyxeris', 'checkedbyxeris', 'madebythexerisnetwork', 'namedbyxeris', 'xerislist']);
// Folding drops spaces before it joins letter pairs, so the last letter of the word in front can join a mark
// word's first letter ("Dev verified" gives "dewerified"); each such joined form is looked for too.
const MARK_FOLDED = MARK_WORDS.map(fold).flatMap(word => [word,
  ...FOLD_MAP.sequences.filter(([from]) => from[1] === word[0]).map(([, to]) => to + word.slice(1))]);

const textOf = value => typeof value === 'string' ? value : '';

/** For a folded symbol: the network thing of the reserved word it equals, starts with or ends with, longest first; null when none. */
function reservedHit(folded) {
  if (!folded) return null;
  for (const [word, target] of RESERVED_FOLDED) {
    if (folded === word || folded.startsWith(word) || folded.endsWith(word)) return target;
  }
  return null;
}

/**
 * For a folded name: the network thing of the reserved word it equals, or of the specific word it starts or ends
 * with (NAME_EDGE_WORDS, NAME_PREFIXES); null when none. "Xeris Rocket 9" and "USDC Killer" are not copies.
 */
function reservedNameHit(folded) {
  if (!folded) return null;
  for (const [word, target] of RESERVED_FOLDED) if (folded === word) return target;
  for (const [word, target] of NAME_EDGES_FOLDED) if (folded.startsWith(word) || folded.endsWith(word)) return target;
  for (const [word, target] of NAME_PREFIXES_FOLDED) if (folded.startsWith(word)) return target;
  return null;
}

/** The network thing a symbol and name copy (symbol first), or null. */
const copyHit = (symbol, name) => reservedHit(fold(textOf(symbol))) ?? reservedNameHit(fold(textOf(name)));

const fits = (value, min, max) => typeof value === 'string' && !CONTROL.test(value) && !WEB_ADDRESS.test(value) &&
  Array.from(value.trim()).length >= min && Array.from(value.trim()).length <= max;

/** A checked project entry the site can use, or null. The build refuses these cases outright; this only keeps a bad line from taking effect. */
function checkedEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.kind !== 'checked') return null;
  if (typeof entry.token_id !== 'string' || !ID.test(entry.token_id) || NETWORK_IDS.has(entry.token_id)) return null;
  if (!fits(entry.symbol, 1, 20) || !fits(entry.name, 1, 64)) return null;
  if (!Number.isInteger(entry.decimals) || entry.decimals < 0 || entry.decimals > 18) return null;
  if (typeof entry.mint_authority !== 'string' || !ID.test(entry.mint_authority)) return null;
  if (typeof entry.added !== 'string' || !DATE.test(entry.added)) return null;
  // An entry that would itself be called a copy of a network token is not listed (the build refuses it).
  if (copyHit(entry.symbol, entry.name)) return null;
  const result = {token_id: entry.token_id, kind: 'checked', symbol: entry.symbol, name: entry.name, decimals: entry.decimals,
    mint_authority: entry.mint_authority, added: entry.added};
  if (entry.note !== undefined) {
    if (!fits(entry.note, 1, MAX_NOTE)) return null;
    result.note = entry.note;
  }
  return Object.freeze(result);
}

/**
 * The Xeris list for one owner's list (data/verified-tokens.json's shape, or null for none).
 * Every function takes the network ('mainnet' or 'testnet') the row was read from.
 */
export function createVerifiedTokens(ownerList = null) {
  const lists = new Map(), hiddenIds = new Map();
  for (const network of NETWORKS) {
    const entries = [...NETWORK_TOKENS[network]];
    const ids = new Set(entries.map(entry => entry.token_id));
    const symbols = new Set(entries.map(entry => fold(entry.symbol))), names = new Set(entries.map(entry => fold(entry.name)));
    const given = ownerList?.networks?.[network];
    for (const raw of Array.isArray(given) ? given : []) {
      if (entries.length >= MAX_LISTED) break;
      const entry = checkedEntry(raw);
      if (!entry || ids.has(entry.token_id) || symbols.has(fold(entry.symbol)) || names.has(fold(entry.name))) continue;
      entries.push(entry); ids.add(entry.token_id); symbols.add(fold(entry.symbol)); names.add(fold(entry.name));
    }
    lists.set(network, Object.freeze(entries));
    const hidden = new Set(), hiddenGiven = ownerList?.hidden?.[network];
    for (const raw of Array.isArray(hiddenGiven) ? hiddenGiven : []) {
      if (hidden.size >= MAX_HIDDEN) break;
      if (raw && typeof raw.token_id === 'string' && ID.test(raw.token_id) && !ids.has(raw.token_id)) hidden.add(raw.token_id);
    }
    hiddenIds.set(network, hidden);
  }
  const known = network => {
    if (!lists.has(network)) throw new Error('Unknown network');
    return network;
  };
  const entryOf = (network, id) => lists.get(known(network)).find(entry => entry.token_id === id) ?? null;

  /** Every entry of the Xeris list for this network, the network's own tokens first. */
  const listed = network => lists.get(known(network));
  /** True when the owner hides this token's name, symbol and description. */
  const hidden = (network, id) => typeof id === 'string' && hiddenIds.get(known(network)).has(id);

  /**
   * 'network' or 'checked' when the row is on the list and still matches its entry's symbol, decimals and
   * mint authority; otherwise null. A row that carries `read_at_slot` (an archive copy) also needs `tipSlot`
   * and to have been read within MARK_FRESH_SLOTS of it.
   */
  function markOf(row, network, {tipSlot} = {}) {
    const entry = entryOf(network, row?.token_id);
    if (!entry || hidden(network, entry.token_id)) return null;
    if (row.symbol !== entry.symbol || row.mint_authority !== entry.mint_authority) return null;
    if (!['number', 'string'].includes(typeof row.decimals) || !/^\d{1,2}$/.test(String(row.decimals)) ||
        Number(row.decimals) !== entry.decimals) return null;
    if (row.read_at_slot != null) {
      const read = Number(row.read_at_slot), tip = Number(tipSlot);
      if (!Number.isSafeInteger(read) || !Number.isSafeInteger(tip) || read > tip || tip - read > MARK_FRESH_SLOTS) return null;
    }
    return entry.kind;
  }

  /**
   * For a token not on the list whose folded symbol equals, starts with or ends with a reserved word, or whose
   * folded name is a copy by the narrower name rule (NAME_EDGE_WORDS): the network token it is not. `coin: true`
   * when the word names the XRS coin itself ("xrs", "xeris"). Null for every other token.
   */
  function networkLookalikeOf(row, network) {
    if (!row || typeof row !== 'object' || entryOf(network, row.token_id)) return null;
    const target = copyHit(row.symbol, row.name);
    if (!target) return null;
    const native = entryOf(network, 'xrs_native');
    return target === 'coin' ? Object.freeze({...native, coin: true}) : entryOf(network, target);
  }

  /** True when a token not on the list uses the words of a Xeris mark in its name, symbol or description. */
  function markWords(row, network) {
    if (!row || typeof row !== 'object' || entryOf(network, row.token_id)) return false;
    return [row.name, row.symbol, row.description].some(value => {
      const folded = fold(textOf(value));
      return MARK_FOLDED.some(word => folded.includes(word));
    });
  }

  /** The entries whose folded symbol or name equals the folded search text, in list order. */
  function listedMatching(network, query) {
    const folded = fold(textOf(query));
    if (!folded) return [];
    return listed(network).filter(entry => fold(entry.symbol) === folded || fold(entry.name) === folded);
  }

  return Object.freeze({listed, hidden, markOf, networkLookalikeOf, markWords, listedMatching, entryOf});
}

const site = createVerifiedTokens(OWNER_LIST);
export const {listed, hidden, markOf, networkLookalikeOf, markWords, listedMatching, entryOf} = site;

// The Xeris list: the network's own tokens and the project tokens the explorer's owner
// has checked (data/verified-tokens.json), the token IDs whose names the owner hides,
// and the fixed words a copy of a network token is recognised by.
//
// The network's own tokens and the reserved words are written out here, so the marks
// and the copy warnings work even in a build without the data file. The owner's list
// reaches the browser inside this module (OWNER_LIST below); there is no separate read.
import {fold, FOLD_MAP} from './token-fold.mjs';
import {CURRENCY_CODES} from './currencies.mjs';

const NETWORKS = Object.freeze(['mainnet', 'testnet']);
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Characters that draw as nothing: Unicode's default-ignorable code points (joiners, direction marks, variation
// selectors, the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, ...) and the blanks that are not among them:
// the braille blank, the musical null notehead and the Khitan filler.
const BLANKS = '\u2800\u{1d159}\u{16fe4}';
const DRAWS_NOTHING = new RegExp(`[\\p{C}\\p{Default_Ignorable_Code_Point}${BLANKS}]`, 'u');
// Of those, the ones that change how the character before them draws: the text and emoji variation selectors and the
// zero-width non-joiner and joiner ("❤️", "1️⃣", "👨‍👩‍👧"). They are kept after a character that is kept, and only there.
const JOINERS = '\ufe0e\ufe0f\u200c\u200d';
const SPACES = /[\t-\r\u0085\p{Z}]/gu, SPACE = /[\t-\r\u0085\p{Z}]/u;

/** The text without the characters that draw as nothing, keeping JOINERS right after a kept character other than a space. */
function withoutHidden(text) {
  let out = '', last = '';
  for (const char of text) {
    if (!DRAWS_NOTHING.test(char) || (JOINERS.includes(char) && last !== '' && !SPACE.test(last))) out += last = char;
  }
  return out;
}

/**
 * Chain text as it may be shown: line breaks, tabs and other spaces made one space, control characters and
 * characters that draw as nothing removed (JOINERS only where nothing comes before them), the ends trimmed. ''
 * when nothing visible is left, or for anything that is not text. A token whose symbol gives '' is shown by its ID.
 */
export function shownText(text) {
  if (typeof text !== 'string') return '';
  return withoutHidden(text.replace(SPACES, ' ')).replace(/ {2,}/g, ' ').replace(/^ | $/g, '');
}

/**
 * What counts as a web address in chain text and in a list entry's symbol, name or note, tested on webForm(text).
 * The build's check refuses exactly what this matches (so "Dr.Pepe" is refused there too, with a message), and an
 * entry that matches it never takes effect here.
 */
// The second form is an address under a top-level domain in another script; only these, so that "г.Москва" is not one.
export const WEB_ADDRESS_RULE = /:\/\/|\bwww\.|[\p{L}\p{N}-]\.(?:[a-z]{2,24})(?:[/:?#]|\b)|[\p{L}\p{N}-]\.(?:рф|рус|онлайн|сайт|орг|ком|укр|бел|срб|қаз|中国|中國|公司|网络|网址|在线|みんな|コム|닷컴|भारत)(?![\p{L}\p{N}])/iu;
// Other ways of writing the dot of an address, once NFKC has made full-width dots, colons and letters plain.
const WEB_DOTS = /\u3002| ?[[({] *(?:\.|dot) *[\])}] ?/giu;
// And of writing its colon ("hxxps[:]//").
const WEB_COLONS = / ?[[({] *: *[\])}] ?/gu;
/** The text the web-address rule is tested on: shownText, then NFKC, then "。", "[.]", "(.)", "{.}" and "[dot]" read as a dot and "[:]" as a colon. */
export const webForm = text => shownText(text).normalize('NFKC').replace(WEB_DOTS, '.').replace(WEB_COLONS, ':');
/** True when the text holds a web address, however its dots, colons and letters are written. */
export const hasWebAddress = text => typeof text === 'string' && WEB_ADDRESS_RULE.test(webForm(text));
/** The web-address test the pages use: WEB_ADDRESS.test(text) is hasWebAddress(text). */
export const WEB_ADDRESS = Object.freeze({test: hasWebAddress});
// A list entry's symbol, name or note may not hold what shownText would remove (the build says "a line break, tab or
// hidden character"); a variation selector or joiner after a character ("Made with ❤️") is allowed.
const holdsHidden = value => withoutHidden(value) !== value;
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

/** A symbol that can stand alone in a sentence: only the letters A-Z and the digits 0-9. */
const PLAIN_SYMBOL = /^[A-Za-z0-9]+$/;
/**
 * The money words a plain symbol could pass for: the codes of src/currencies.mjs, and the letter signs the site's
 * number formats write for those currencies in its languages and regions (Rs, kr, Ft, lei, L, R, Rp, RM, Tk, Ksh),
 * upper case. Signs such as $, € and ₹ are not plain, so they need no entry.
 */
const MONEY_WORDS = new Set([...CURRENCY_CODES, 'RS', 'KR', 'NKR', 'FT', 'LEI', 'L', 'R', 'RP', 'RM', 'TK', 'KSH']);
/**
 * True when a symbol reads as money once shownText and NFKC have cleaned it: its letters and digits alone are one of
 * MONEY_WORDS ("USD", "eur", "U.S.D", "$USD"), or it holds a money sign ($, €, ₹ ...) and nothing but digits besides
 * ("$", "€", "$5") or ends with one ("US$", "R$", "HK$"). "$MVMNT", the usual way to write a symbol, does not. The Xeris
 * list never holds such a symbol, because a token on the list is named without its ID.
 */
const readsAsMoney = value => {
  const text = shownText(value).normalize('NFKC'), letters = text.replace(/[^\p{L}\p{N}]/gu, '').toUpperCase();
  return MONEY_WORDS.has(letters) || (/\p{Sc}/u.test(text) && (/^\p{N}*$/u.test(letters) || /\p{Sc}$/u.test(text)));
};
const textOf = value => typeof value === 'string' ? value : '';
/**
 * The folded forms a copy is looked for in: fold(text), and fold(text) with '$' read as 's'. fold() keeps '$' out
 * of its map, because "$MVMNT" is the usual way to write a symbol, but "xU$DC" is a copy of xUSDC.
 */
function copyFolds(value) {
  const text = textOf(value), plain = fold(text);
  const dollar = fold(text.normalize('NFKC').replace(/\$/g, 's'));
  return dollar === plain ? [plain] : [plain, dollar];
}
const usesMarkWords = value => copyFolds(value).some(folded => MARK_FOLDED.some(word => folded.includes(word)));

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
function copyHit(symbol, name) {
  for (const folded of copyFolds(symbol)) { const hit = reservedHit(folded); if (hit) return hit; }
  for (const folded of copyFolds(name)) { const hit = reservedNameHit(folded); if (hit) return hit; }
  return null;
}

const fits = (value, min, max) => typeof value === 'string' && !holdsHidden(value) && !hasWebAddress(value) &&
  Array.from(value.trim()).length >= min && Array.from(value.trim()).length <= max;

/** A checked project entry the site can use, or null. The build refuses these cases outright; this only keeps a bad line from taking effect. */
function checkedEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.kind !== 'checked') return null;
  if (typeof entry.token_id !== 'string' || !ID.test(entry.token_id) || NETWORK_IDS.has(entry.token_id)) return null;
  if (!fits(entry.symbol, 1, 20) || !fits(entry.name, 1, 64) || readsAsMoney(entry.symbol)) return null;
  if (!Number.isInteger(entry.decimals) || entry.decimals < 0 || entry.decimals > 18) return null;
  if (typeof entry.mint_authority !== 'string' || !ID.test(entry.mint_authority)) return null;
  if (typeof entry.added !== 'string' || !DATE.test(entry.added)) return null;
  // An entry that would itself be called a copy of a network token is not listed (the build refuses it).
  if (copyHit(entry.symbol, entry.name)) return null;
  // Nor one whose symbol or name repeats the words of a mark: it would show "Checked by Xeris" beside a name that
  // says it again, and markWordsIn says nothing for a token on the list (the build refuses it).
  if (usesMarkWords(entry.symbol) || usesMarkWords(entry.name)) return null;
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

  /**
   * Where a token not on the list uses the words of a Xeris mark: 'name', 'symbol' or 'description', the first of
   * these that does; null when none does, and for a token on the list.
   */
  function markWordsIn(row, network) {
    if (!row || typeof row !== 'object' || entryOf(network, row.token_id)) return null;
    return ['name', 'symbol', 'description'].find(field => usesMarkWords(row[field])) ?? null;
  }

  /** True when a token not on the list uses the words of a Xeris mark in its name, symbol or description. */
  const markWords = (row, network) => markWordsIn(row, network) !== null;

  /**
   * True when the token's symbol must be followed by its ID wherever the token is named: it is a copy of a network
   * token (networkLookalikeOf), it uses the words of a Xeris mark, its symbol is not plain (anything but the letters
   * A-Z and the digits 0-9 once shownText has cleaned it, so an empty symbol, a symbol in any other script and a
   * symbol with a sign or a space in it), or its symbol is a code or sign the site writes money with ("USD", "EUR",
   * "$", "€" ...), or its symbol reads like the symbol of a token on the Xeris list (a copy of a checked project's
   * token: it gets no notice, but its ID tells the two apart). False for a token on the Xeris list. Callers add their
   * own two cases: a symbol shared with another token in view, and a hidden token.
   */
  function idAfterSymbol(row, network) {
    known(network);
    if (!row || typeof row !== 'object') return true;
    if (entryOf(network, row.token_id)) return false;
    const symbol = shownText(row.symbol);
    if (!PLAIN_SYMBOL.test(symbol) || MONEY_WORDS.has(symbol.toUpperCase())) return true;
    const folded = fold(symbol);
    if (folded && listed(network).some(entry => fold(entry.symbol) === folded)) return true;
    return Boolean(networkLookalikeOf(row, network)) || markWords(row, network);
  }

  /** The entries whose folded symbol or name equals the folded search text, in list order. */
  function listedMatching(network, query) {
    const folded = fold(textOf(query));
    if (!folded) return [];
    return listed(network).filter(entry => fold(entry.symbol) === folded || fold(entry.name) === folded);
  }

  return Object.freeze({listed, hidden, markOf, networkLookalikeOf, markWords, markWordsIn, idAfterSymbol, listedMatching, entryOf});
}

const site = createVerifiedTokens(OWNER_LIST);
export const {listed, hidden, markOf, networkLookalikeOf, markWords, markWordsIn, idAfterSymbol, listedMatching, entryOf} = site;

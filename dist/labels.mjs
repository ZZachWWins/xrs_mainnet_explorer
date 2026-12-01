// Name tags beside addresses. The explorer itself never guesses a name: a tag comes
// only from a list the node publishes (its validators, its pools; a token list if one is given),
// from the one fixed system address, or from the names directory (data/names.json,
// published as /names.json), a file the explorer's owner edits by hand to name the
// addresses they vouch for. A wallet in none of these has no name.
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const WALLET_SHAPED = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_ROWS = 10_000;
export const SYSTEM_ADDRESS = '11111111111111111111111111111111';
const SYSTEM = Object.freeze({name: 'System program', kind: 'system'});
const VALIDATOR = Object.freeze({name: 'Validator', kind: 'validator'});
const POOL = Object.freeze({name: 'Liquidity pool', kind: 'pool'});
// Priority under the cap: validators are kept before pools, pools before tokens.
const SOURCES = ['validators', 'pools', 'tokens'];

const id = value => typeof value === 'string' && ID.test(value) ? value : '';
// Reported names are shown as text only; invisible and direction-changing characters are removed first.
function cleanName(value, max) {
  if (typeof value !== 'string' || value.length > 256) return '';
  // Tabs and line breaks become a space before the hidden characters go, so words never run together.
  const points = Array.from(value.replace(/[\p{Z}\s]+/gu, ' ').replace(/\p{C}+/gu, '').replace(/ {2,}/g, ' ').trim());
  return points.length > max ? points.slice(0, max - 1).join('').trimEnd() + '…' : points.join('');
}
// Only a name the node reports is shown; an address or key repeated as a "name" is not one.
function realName(value, max) {
  const whole = cleanName(value, 256);
  return whole && !WALLET_SHAPED.test(whole) && !/^(?:0x)?[0-9a-f]{32,}$/i.test(whole) ? cleanName(value, max) : '';
}
const READERS = {
  validators(row) {
    const address = id(row.address);
    if (!address) return [];
    const name = [row.name, row.moniker].map(value => value === address ? '' : realName(value, 24)).find(Boolean);
    return [[address, name ? {name: `Validator · ${name}`, kind: 'validator'} : VALIDATOR]];
  },
  pools: row => [row.pool_id, row.contract_id, row.id].map(id).filter(Boolean).map(pool => [pool, POOL]),
  tokens(row) {
    const token = id(row.token_id) || id(row.id), name = realName(row.symbol, 20) || realName(row.name, 40);
    return token && name ? [[token, {name, kind: 'token'}]] : [];
  },
};
function read(source, rows, previous, cap) {
  const next = new Map();
  for (const row of rows.slice(0, MAX_ROWS)) {
    if (next.size >= cap) break;
    let found = [];
    try { if (row && typeof row === 'object' && !Array.isArray(row)) found = READERS[source](row); } catch { /* one bad record never hides the rest */ }
    for (const [key, label] of found) {
      if (next.has(key) || next.size >= cap) continue;
      // An unchanged tag keeps its object, so a view can compare tags by identity.
      const old = previous.get(key);
      next.set(key, old && old.name === label.name && old.kind === label.kind ? old : Object.freeze(label));
    }
  }
  return next;
}

// ---- the names directory ----
// The same rules as check_names() in build.py, which refuses to publish a file that breaks
// them; they are applied again here because the file reaches the page over the network.
export const NAMES_URL = '/names.json';
export const NAME_KINDS = Object.freeze(['team', 'treasury', 'exchange', 'bridge', 'partner', 'other']);
export const NAME_LIMITS = Object.freeze({entries: 2000, name: 32, note: 160, bytes: 1_048_576});
// Letters (the Latin alphabet, accented letters too), digits, spaces and . & ' -
const LETTER = 'A-Za-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u024F';
export const NAME_PATTERN = `^[${LETTER}0-9][${LETTER}0-9 .&'-]*$`;
const NAME_TEXT = new RegExp(NAME_PATTERN), HAS_LETTER = new RegExp(`[${LETTER}]`), WORD = new RegExp(`[${LETTER}0-9]+`, 'g');
// Kept as one line of lower-case words split on "|": they are compared, never shown.
/** Whole names that read as the explorer's own words or as another kind of record. */
export const RESERVED_NAMES = Object.freeze(('account|accounts|address|block|blocks|burn|contract|contracts|explorer|fee|fees|from|home|liquidity pool|mainnet|'
  + 'mainnet beta|me|mint|named by xeris|names|native|network|none|overview|pool|pools|produced by|program|reward|rewards|search|stake|staking|system|'
  + 'system program|testnet|this wallet|to|token|tokens|transaction|transactions|unknown|validator|validators|wallet|wallets|watchlist|wxrs|xeris|'
  + 'xeris explorer|xrs|xusdc|you|your wallet').split('|'));
/** Words that make any name read as a record the chain itself lists ("Validator 7", "Xeris pool"). */
export const RESERVED_WORDS = Object.freeze('block|blocks|contract|contracts|pool|pools|program|programs|system|token|tokens|transaction|transactions|validator|validators'.split('|'));
const WHOLE = new Set(RESERVED_NAMES), WORDS = new Set(RESERVED_WORDS);
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** True for an address that is exactly 32 bytes written in base58 (a wallet or program key). */
export function isAddress(value) {
  if (typeof value !== 'string' || !WALLET_SHAPED.test(value)) return false;
  let number = 0n, zeros = 0, bytes = 0;
  for (const character of value) number = number * 58n + BigInt(BASE58.indexOf(character));
  while (zeros < value.length && value[zeros] === '1') zeros++;
  for (; number > 0n; number >>= 8n) bytes++;
  return zeros + bytes === 32;
}
const spaced = value => value.normalize('NFC').replace(/ +/g, ' ').trim();
/** The name as it is shown, or '' when the rules refuse it. */
export function directoryName(value) {
  if (typeof value !== 'string' || value.length > 256) return '';
  const name = spaced(value), words = name.toLowerCase().match(WORD) || [];
  if (!name || Array.from(name).length > NAME_LIMITS.name || !NAME_TEXT.test(name) || !HAS_LETTER.test(name)) return '';
  return WHOLE.has(words.join(' ')) || words.some(word => WORDS.has(word)) ? '' : name;
}
/** The note as it is shown; '' for no note; null when the note breaks the rules. */
export function directoryNote(value) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 1024) return null;
  const note = spaced(value);
  return /\p{C}/u.test(note) || Array.from(note).length > NAME_LIMITS.note ? null : note;
}
const ENTRY_KEYS = new Set(['address', 'name', 'kind', 'note']);
/**
 * readDirectory(document) -> Map(address -> frozen {name, kind, source: 'directory', note?}).
 * A file that is not version 1 gives no names; an entry that breaks a rule, repeats an address
 * or repeats a name is left out on its own and the others are kept.
 */
export function readDirectory(document) {
  const found = new Map(), names = new Set();
  try {
    if (!document || typeof document !== 'object' || Array.isArray(document) || document.version !== 1 || !Array.isArray(document.names)
      || Object.keys(document).some(key => key !== 'version' && key !== 'names')) return found;
  } catch { return found; }
  for (const entry of document.names.slice(0, NAME_LIMITS.entries)) {
    try {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !ENTRY_KEYS.has(key))) continue;
      const {address, kind} = entry, name = directoryName(entry.name), note = directoryNote(entry.note);
      if (!isAddress(address) || address === SYSTEM_ADDRESS || !name || note === null || !NAME_KINDS.includes(kind)) continue;
      if (found.has(address) || names.has(name.toLowerCase())) continue;
      names.add(name.toLowerCase());
      found.set(address, Object.freeze(note ? {name, kind, source: 'directory', note} : {name, kind, source: 'directory'}));
    } catch { /* one bad entry never hides the rest */ }
  }
  return found;
}
const JSON_TYPE = /^application\/json\b/i;
/** Reads the directory once. Resolves to a Map (empty on any failure) and never rejects. */
async function fetchDirectory(fetchImpl, url, waitMs, wait, cancel) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = wait(() => { try { controller?.abort(); } catch { /* already finished */ } reject(new Error('slow')); }, waitMs);
    try { timer?.unref?.(); } catch { /* a browser timer */ }
  });
  deadline.catch(() => {});
  try {
    const response = await Promise.race([fetchImpl(url, {method: 'GET', credentials: 'omit', cache: 'no-cache', redirect: 'error',
      ...(controller ? {signal: controller.signal} : {})}), deadline]);
    // A file that is not there can come back as the page's own HTML with status 200: only JSON is read.
    if (!response || response.status !== 200 || !JSON_TYPE.test(String(response.headers?.get?.('content-type') || '').trim())) return new Map();
    if (Number(response.headers.get('content-length') || 0) > NAME_LIMITS.bytes) return new Map();
    const body = await Promise.race([response.text(), deadline]);
    return typeof body === 'string' && body.length <= NAME_LIMITS.bytes ? readDirectory(JSON.parse(body)) : new Map();
  } catch { return new Map(); } finally { try { cancel(timer); } catch { /* nothing to stop */ } }
}
// "Validator · Acme" and "Acme" say the same thing.
const sameWords = (tag, name) => { const a = tag.toLowerCase(), b = name.toLowerCase(); return a === b || a.endsWith(' · ' + b); };

const same = (a, b) => a.size === b.size && [...a].every(([key, label]) => b.get(key) === label);
const span = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback;

/**
 * createLabels({api, fetch}) -> {load, label, subscribe}.
 * load() reads each of api.validators(), api.pools() and api.tokens() that the api it is given has;
 * it never rejects, concurrent calls share one read, and a list is read again only after ttlMs (a
 * failed one after retryMs). The site (src/experience.mjs) gives it the validators and the first page
 * of pools only, and no token source, so no page reads the token registry for a tag.
 * The first load() also reads the names directory once through `fetch` (no fetch, no directory);
 * a slow answer is given up quietly after namesWaitMs.
 * label(id, type) -> null | {name, kind, source?, note?, directory?}. A tag from the chain has kind
 * 'validator', 'system', 'pool' or 'token'. A name from the directory has one of NAME_KINDS and
 * source 'directory'. A chain tag on an address the directory also names, in other words, reads
 * "<chain tag> · <name>" and carries the directory's record as `directory`.
 * A token's self-reported name is returned only for type 'token'.
 */
export function createLabels(options) {
  let {api, now, ttlMs = 600_000, retryMs = 30_000, maxLabels = 5000, fetch: fetchImpl = null, namesUrl = NAMES_URL, namesWaitMs = 6000,
    setTimeout: wait = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout} = options ?? {};
  // A clock that cannot be called would leave every list unread; the real one is used instead.
  if (typeof now !== 'function') now = Date.now;
  ttlMs = span(ttlMs, 600_000); retryMs = span(retryMs, 30_000);
  if (!Number.isInteger(maxLabels) || maxLabels < 1 || maxLabels > 50_000) maxLabels = 5000;
  const state = Object.fromEntries(SOURCES.map(source => [source, {labels: new Map(), loadedAt: null, failedAt: null}]));
  const listeners = new Set();
  let loading = null, directory = new Map(), directoryRead = null, directoryDone = false;
  const joined = new Map();
  if (typeof namesUrl !== 'string' || !namesUrl.startsWith('/')) namesUrl = NAMES_URL;
  if (!(Number.isFinite(namesWaitMs) && namesWaitMs > 0)) namesWaitMs = 6000;

  function notify() {
    for (const entry of [...listeners]) {
      // A listener removed by an earlier one in this round is not called after it has left.
      if (!listeners.has(entry)) continue;
      try { entry.listener(); } catch { /* one view's error never stops the others */ }
    }
  }
  function apply(source, next) {
    // The new list is cut to the room it has before it is compared, so a list the cap
    // leaves as it was is not a change; cutting a later list to make room is one.
    let changed = false, room = maxLabels;
    for (const name of SOURCES) {
      const labels = name === source ? next : state[name].labels;
      if (labels.size > room) { for (const key of [...labels.keys()].slice(room)) labels.delete(key); if (name !== source) changed = true; }
      room -= labels.size;
    }
    if (!same(state[source].labels, next)) changed = true;
    state[source].labels = next;
    if (changed) notify();
  }
  // Each list is applied as it arrives, so a slow token registry never holds back the validators.
  const refresh = source => Promise.resolve().then(() => api[source]()).then(rows => {
    if (!Array.isArray(rows)) throw new Error('Invalid list');
    const next = read(source, rows, state[source].labels, maxLabels);
    Object.assign(state[source], {loadedAt: now(), failedAt: null});
    apply(source, next);
  }).catch(() => { try { state[source].failedAt = now(); } catch { /* a failed list keeps the tags it had */ } });
  // A clock that moved backwards counts as expired rather than as fresh for longer.
  const within = (since, length, at) => since !== null && at >= since && at - since < length;

  // The directory is read once per page; until it answers, and if it never does, it names nothing.
  function readNames() {
    if (directoryRead || typeof fetchImpl !== 'function' || typeof wait !== 'function') return directoryRead;
    const stop = typeof cancel === 'function' ? cancel : () => {};
    directoryRead = Promise.resolve().then(() => fetchDirectory(fetchImpl, namesUrl, namesWaitMs, wait, stop)).catch(() => new Map()).then(found => {
      directoryDone = true;
      if (found.size) { directory = found; notify(); }
    });
    return directoryRead;
  }
  function load() {
    if (loading) return loading;
    const names = readNames();
    let due = [];
    try {
      const at = now();
      due = SOURCES.filter(source => typeof api?.[source] === 'function' && !within(state[source].loadedAt, ttlMs, at) && !within(state[source].failedAt, retryMs, at));
    } catch { /* nothing can be read; the tags already held stay */ }
    const reads = due.map(refresh);
    if (names && !directoryDone) reads.push(names);
    if (!reads.length) return Promise.resolve();
    loading = Promise.allSettled(reads).then(() => { loading = null; });
    return loading;
  }

  // A directory name stands alone on an address the chain does not tag, and sits beside a chain
  // tag that says something else. A joined tag is kept, so it stays the same object.
  function withName(value, tag) {
    const named = directory.get(value);
    if (!named) return tag;
    if (!tag) return named;
    if (sameWords(tag.name, named.name)) return tag;
    const held = joined.get(value);
    if (held && held.base === tag && held.named === named) return held.label;
    const label = Object.freeze({name: `${tag.name} · ${named.name}`, kind: tag.kind, directory: named});
    joined.set(value, {base: tag, named, label});
    return label;
  }

  /**
   * Pass the kind of thing being named ('address', 'contract' or 'token', as in describeActivity
   * parts) to look only where that kind is listed. With no kind, only what the node itself lists is
   * matched: the system address, validators, and pools for an id that is not shaped like a wallet.
   * A token's name is whatever its creator typed, and a token can be registered under any id, so
   * it is given only when a token is asked about: it can never land on a wallet or a contract.
   * A directory name is given for an address, a contract or no kind at all; never for a token.
   */
  function label(value, type = null) {
    if (typeof value !== 'string' || !ID.test(value) || type === 'text' || type === 'amount') return null;
    const address = () => value === SYSTEM_ADDRESS ? SYSTEM : state.validators.labels.get(value) || null;
    if (type === 'token') return state.tokens.labels.get(value) || null;
    if (type === 'address') return withName(value, address());
    if (type === 'contract') return withName(value, state.pools.labels.get(value) || null);
    return withName(value, address() || (WALLET_SHAPED.test(value) ? null : state.pools.labels.get(value) || null));
  }

  /** The listener is called (with nothing) whenever the set of tags changes. Returns unsubscribe. */
  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    const entry = {listener};
    listeners.add(entry);
    return () => { listeners.delete(entry); };
  }

  return Object.freeze({load, label, subscribe});
}

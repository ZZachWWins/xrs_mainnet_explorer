// Name tags for the addresses the network itself identifies. A tag comes only from
// a list the node publishes (its validators, its pools, its token registry) or from
// the one fixed system address. An ordinary wallet is never given a name or an owner.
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
const same = (a, b) => a.size === b.size && [...a].every(([key, label]) => b.get(key) === label);
const span = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback;

/**
 * createLabels({api}) -> {load, label, subscribe}.
 * load() reads api.validators(), api.pools() and api.tokens(); it never rejects, concurrent
 * calls share one read, and a list is read again only after ttlMs (a failed one after retryMs).
 * label(id, type) -> null | {name, kind: 'validator'|'system'|'pool'|'token'}; a token's
 * self-reported name is returned only for type 'token'.
 */
export function createLabels(options) {
  let {api, now, ttlMs = 600_000, retryMs = 30_000, maxLabels = 5000} = options ?? {};
  // A clock that cannot be called would leave every list unread; the real one is used instead.
  if (typeof now !== 'function') now = Date.now;
  ttlMs = span(ttlMs, 600_000); retryMs = span(retryMs, 30_000);
  if (!Number.isInteger(maxLabels) || maxLabels < 1 || maxLabels > 50_000) maxLabels = 5000;
  const state = Object.fromEntries(SOURCES.map(source => [source, {labels: new Map(), loadedAt: null, failedAt: null}]));
  const listeners = new Set();
  let loading = null;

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

  function load() {
    if (loading) return loading;
    let due = [];
    try {
      const at = now();
      due = SOURCES.filter(source => typeof api?.[source] === 'function' && !within(state[source].loadedAt, ttlMs, at) && !within(state[source].failedAt, retryMs, at));
    } catch { /* nothing can be read; the tags already held stay */ }
    if (!due.length) return Promise.resolve();
    loading = Promise.allSettled(due.map(refresh)).then(() => { loading = null; });
    return loading;
  }

  /**
   * Pass the kind of thing being named ('address', 'contract' or 'token', as in describeActivity
   * parts) to look only where that kind is listed. With no kind, only what the node itself lists is
   * matched: the system address, validators, and pools for an id that is not shaped like a wallet.
   * A token's name is whatever its creator typed, and a token can be registered under any id, so
   * it is given only when a token is asked about: it can never land on a wallet or a contract.
   */
  function label(value, type = null) {
    if (typeof value !== 'string' || !ID.test(value) || type === 'text' || type === 'amount') return null;
    const address = () => value === SYSTEM_ADDRESS ? SYSTEM : state.validators.labels.get(value) || null;
    if (type === 'address') return address();
    if (type === 'contract') return state.pools.labels.get(value) || null;
    if (type === 'token') return state.tokens.labels.get(value) || null;
    return address() || (WALLET_SHAPED.test(value) ? null : state.pools.labels.get(value) || null);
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

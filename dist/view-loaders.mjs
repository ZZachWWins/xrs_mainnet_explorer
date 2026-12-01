import {createBlockTimes, timestampMs, formatDateTime, formatUTC, relativeAge} from './chain-time.mjs';
import {NETWORK_META} from './explorer-api.mjs';
export {sortAccounts, accountUSD, accountFirstSeen} from './accounts.mjs';
export {formatDateTime, formatUTC, relativeAge};
// View lifetimes are independent of RPC lifetimes. A response for a previous
// route must never overwrite the next account, page or record.
export function loadAccountView(api, address, page, emit) {
  let active = true;
  Promise.resolve().then(() => api.account(address)).then(value => {
    if (!value || value.address !== address) throw new Error('Account response identity mismatch');
    if (active) emit.account(value);
  }).catch(error => { if (active) emit.accountError(error); });
  Promise.resolve().then(() => api.accountTransactions(address, page, 20)).then(async response => {
    if (!Array.isArray(response.data)) throw new Error('Account history is unavailable');
    const seen = new Set();
    const rows = response.data.filter(row => {
      if (!row || typeof row.signature !== 'string' || seen.has(row.signature)) return false;
      seen.add(row.signature); return true;
    });
    if (!active) return;
    emit.history(rows, response.pagination || {});
    if (emit.enrich === false) return;
    const enriched = await enrichTransactionTimes(api, rows, () => active);
    if (active) emit.history(enriched, response.pagination || {});
  }).catch(error => { if (active) emit.historyError(error); });
  return () => { active = false; };
}

const fallbackTimes = new WeakMap();
function timesFor(api) {
  if (globalThis.XerisExplorerBlockTimes) return globalThis.XerisExplorerBlockTimes;
  if (!fallbackTimes.has(api)) fallbackTimes.set(api, createBlockTimes({readers: [async slot => {
    const block = await api.block(slot, {optional: true});
    return block?.slot === slot ? block.poh_timestamp : null;
  }]}));
  return fallbackTimes.get(api);
}

// Every row gets its block time, not only the first few. Reads are optional,
// cached per slot and bounded in parallel; a missing time never erases a row.
export async function enrichTransactionTimes(api, rows, active = () => true, times = timesFor(api)) {
  const slots = rows.filter(row => !timestampMs(row.timestamp) && Number.isSafeInteger(row.block_slot)).map(row => row.block_slot);
  if (slots.length) await times.resolve(slots, {active});
  return rows.map(row => timestampMs(row.timestamp) || times.get(row.block_slot) === null ? row : {...row, timestamp: times.get(row.block_slot)});
}

export function loadTransactionsView(api, page, emit) {
  let active = true;
  Promise.resolve().then(() => api.transactions(page, 20)).then(async response => {
    if (!Array.isArray(response.data)) throw new Error('Transaction history is unavailable');
    if (!active) return;
    emit.rows(response.data, response.pagination || {});
    const rows = await enrichTransactionTimes(api, response.data, () => active);
    if (active) emit.rows(rows, response.pagination || {});
  }).catch(error => { if (active) emit.error(error); });
  return () => { active = false; };
}

export function dashboardLoader(api, emit) {
  let active = true, pending = false, timing = 0;
  return {
    async refresh() {
      if (!active || pending) return;
      pending = true;
      try {
        const reads = [
          api.blocks().then(rows => { if (active) emit.blocks(rows); }).catch(error => { if (active) emit.blocksError(error); }),
          api.stats().then(value => { if (active) emit.stats(value); }).catch(error => { if (active) emit.statsError(error); }),
        ];
        // Recent transactions are read only for a caller that shows them. The overview lists its own
        // (history-views.mjs RecentActivity), so it asks for none and the node is spared the read.
        if (typeof emit.transactions === 'function') reads.push(api.transactions(1, 5).then(value => {
          if (!Array.isArray(value.data)) throw new Error('Recent transactions are unavailable');
          if (!active) return;
          const rows = value.data.slice(0, 5), call = ++timing, current = () => active && call === timing;
          emit.transactions(rows);
          // Block times are paced and can back off for a minute; they finish on their own
          // and never hold the next refresh. Only the newest rows are completed.
          void enrichTransactionTimes(api, rows, current).then(enriched => { if (current()) emit.transactions(enriched); })
            .catch(error => { if (current()) emit.transactionsError?.(error); });
        }).catch(error => { if (active) emit.transactionsError?.(error); }));
        await Promise.allSettled(reads);
      } finally { pending = false; }
    },
    dispose() { active = false; },
  };
}

// The compiled Pools view, drawn only when the page module cannot load: one page of pools, and
// the decimals of the tokens in it from one bounded lookup, never the whole token or pool list.
// Pool records remain useful if the optional token metadata cannot be retrieved. The network's own
// two tokens have fixed decimals (NETWORK_META) and are never read. With `history` (the archive's
// client), the lookup is the archive's one read of names while it serves token routes; it asks
// nothing of the archive while it does not, and the node's exact reads answer what it leaves out.
export function loadPoolsView(api, emit, {history = null} = {}) {
  if (typeof api?.page !== 'function' || typeof api?.tokenMeta !== 'function') return loadPoolsLegacy(api, emit);
  let active = true;
  const rows = Promise.resolve().then(() => api.page('pools', {limit: 25})).then(result => {
    if (!Array.isArray(result?.rows)) throw new Error('Pool records unavailable');
    if (active) emit.pools(result.rows);
    return result.rows;
  });
  rows.catch(error => { if (active) emit.error(error); });
  rows.then(pools => {
    const ids = [...new Set(pools.flatMap(pool => [pool?.token_a, pool?.token_b]).filter(id => typeof id === 'string' && !OWN_DECIMALS.has(id)))];
    if (!ids.length) return new Map();
    const archive = archiveNames(history);
    return archive ? api.tokenMeta(ids, {archive}) : api.tokenMeta(ids);
  }).then(meta => {
    if (!(meta instanceof Map)) throw new Error('Token metadata unavailable');
    const decimals = Object.assign(Object.create(null), Object.fromEntries(OWN_DECIMALS));
    for (const [id, token] of meta) {
      if (typeof id === 'string' && Number.isInteger(token?.decimals) && token.decimals >= 0 && token.decimals <= 18) decimals[id] = token.decimals;
    }
    if (active) emit.decimals(decimals);
  }).catch(() => { if (active) emit.decimals(Object.assign(Object.create(null), Object.fromEntries(OWN_DECIMALS))); });
  return () => { active = false; };
}
const OWN_DECIMALS = new Map(NETWORK_META.map(meta => [meta.token_id, meta.decimals]));
/**
 * The archive's names route for api.tokenMeta(ids, {archive}): `ids => answer|null`, asking the archive only once
 * it has said it serves token routes (tokenRoutesAvailable()); null without a client that has both.
 */
export function archiveNames(history) {
  if (typeof history?.tokenRoutesAvailable !== 'function' || typeof history?.tokenMeta !== 'function') return null;
  return ids => Promise.resolve().then(() => history.tokenRoutesAvailable())
    .then(open => open === true ? history.tokenMeta(ids) : null).catch(() => null);
}
// An API from before one-page reads (page(), tokenMeta()) existed; the explorer's own API always has them.
function loadPoolsLegacy(api, emit) {
  let active = true;
  Promise.resolve().then(() => api.pools()).then(rows => {
    if (!Array.isArray(rows)) throw new Error('Pool records unavailable');
    if (active) emit.pools(rows);
  }).catch(error => { if (active) emit.error(error); });
  Promise.resolve().then(() => api.tokens()).then(tokens => {
    if (!Array.isArray(tokens)) throw new Error('Token metadata unavailable');
    const decimals = Object.create(null);
    for (const token of tokens) {
      if (typeof token?.token_id === 'string' && Number.isInteger(token.decimals) && token.decimals >= 0 && token.decimals <= 18)
        decimals[token.token_id] = token.decimals;
    }
    if (active) emit.decimals(decimals);
  }).catch(() => { if (active) emit.decimals(Object.create(null)); });
  return () => { active = false; };
}

/** A transaction's outcome: its word, the colour of the compiled views, and the glossary id that explains it. */
export function transactionStatus(status) {
  const states = {
    confirmed: {label: 'Confirmed', color: 'text-green-400', term: 'outcome-confirmed'},
    included: {label: 'Included', color: 'text-text-dim', term: 'outcome-included'},
    success: {label: 'Success', color: 'text-green-400', term: 'outcome-success'},
    failed: {label: 'Failed', color: 'text-red-400', term: 'outcome-failed'},
    partial: {label: 'Partial', color: 'text-yellow-400', term: 'outcome-partial'},
    pending: {label: 'Pending', color: 'text-yellow-400', term: 'outcome-pending'},
    queued: {label: 'Queued', color: 'text-yellow-400', term: 'outcome-pending'},
  };
  return Object.hasOwn(states, status) ? states[status] : {label: 'Recorded', color: 'text-text-dim', term: 'outcome-recorded'};
}

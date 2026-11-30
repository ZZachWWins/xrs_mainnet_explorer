// One transaction row model for every list (wallet, global, archive, live node).
// The archive holds complete history; the live node only adds what is newer than
// the archive tip. Rows are merged, never substituted, and never invented.
import {timestampMs} from './chain-time.mjs';

const XRS_DECIMALS = 9;
const U64_MAX = 18_446_744_073_709_551_615n;
const NATIVE = ['native_transfer', 'legacy_transfer', 'wrap_xrs', 'unwrap_xrs', 'stake', 'unstake'];
const LABELS = {native_transfer: 'Native transfer', legacy_transfer: 'Native transfer', token_transfer: 'Token transfer', token_mint: 'Token mint',
  token_burn: 'Token burn', wrap_xrs: 'Wrap XRS', unwrap_xrs: 'Unwrap XRS', contract_call: 'Contract call', contract_deploy: 'Contract deployment',
  stake: 'Stake', unstake: 'Unstake', attestation: 'Attestation', pq_transfer: 'Post-quantum transfer', zk_private_transfer: 'Private transfer'};

export function shortIdentifier(value, leading = 12, trailing = 10) {
  const text = String(value ?? '—');
  return text.length > leading + trailing + 3 ? text.slice(0, leading) + '…' + text.slice(-trailing) : text;
}

export function formatRawXrs(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(value)) return null;
  const raw = BigInt(value);
  if (raw > U64_MAX) return null;
  const base = 10n ** BigInt(XRS_DECIMALS), whole = raw / base, fraction = String(raw % base).padStart(XRS_DECIMALS, '0').replace(/0+$/, '');
  return `${whole.toLocaleString('en-US')}${fraction ? '.' + fraction : ''} XRS`;
}

export function instructionLabel(decoded) {
  return LABELS[decoded?.type] || 'Unparsed instruction';
}

export function instructionAmount(decoded) {
  if (!decoded || typeof decoded.amount_raw !== 'string') return '—';
  return ['native_transfer', 'wrap_xrs', 'unwrap_xrs', 'stake', 'unstake'].includes(decoded.type) ? formatRawXrs(decoded.amount_raw) || '—' : `${decoded.amount_raw} raw units`;
}

const address = value => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) ? value : '';
const rawInteger = value => typeof value === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(value) ? value
  : Number.isSafeInteger(value) && value >= 0 ? String(value) : null;

/** in / out / self relative to the wallet being viewed; null when it only took part. */
export function direction(row, wallet) {
  if (!wallet) return null;
  if (row.from === wallet && row.to === wallet) return 'self';
  if (row.from === wallet) return 'out';
  if (row.to === wallet) return 'in';
  return row.signer === wallet ? 'out' : null;
}

/** Archive record: complete signed transaction with decoded instructions. */
export function activityFromArchive(tx, wallet = null) {
  const instructions = Array.isArray(tx?.instructions) ? tx.instructions : [];
  const effects = Array.isArray(tx?.effects) ? tx.effects : Array.isArray(tx?.receipt_effects?.effects) ? tx.receipt_effects.effects : [];
  // Prefer the instruction that involves this wallet, so its row shows its own transfer.
  const decodedAll = instructions.map(ix => ix?.decoded).filter(Boolean);
  const decoded = (wallet && decodedAll.find(d => d.from === wallet || d.to === wallet)) || decodedAll[0] || null;
  const labels = instructions.map(ix => instructionLabel(ix?.decoded));
  const lead = decoded ? instructionLabel(decoded) : labels[0];
  let amount = instructionAmount(decoded), native = Boolean(decoded && NATIVE.includes(decoded.type) && amount.endsWith(' XRS'));
  let amountRaw = native ? decoded.amount_raw : null;
  if (!decoded && effects.length === 1 && typeof effects[0].amount_raw === 'string') {
    native = ['native_transfer', 'stake', 'unstake'].includes(effects[0].tx_type);
    amount = native ? formatRawXrs(effects[0].amount_raw) || '—' : `${effects[0].amount_raw} raw units`;
    amountRaw = native && amount !== '—' ? effects[0].amount_raw : null;
  }
  const row = {
    signature: tx.signature, slot: tx.slot, source: 'archive', signer: address(tx.signer),
    timestamp: timestampMs(tx.block_time_ms ?? tx.poh_timestamp ?? tx.timestamp),
    type: instructions.length > 1 ? `${lead} +${instructions.length - 1}` : lead || 'Recorded transaction',
    kind: decoded?.type || null,
    from: address(decoded?.from) || address(tx.signer),
    to: address(decoded?.to) || (typeof decoded?.contract_id === 'string' ? decoded.contract_id : ''),
    toKind: address(decoded?.to) ? 'address' : decoded?.contract_id ? 'contract' : null,
    token: typeof decoded?.token_id === 'string' ? decoded.token_id : null,
    amount, native, amountRaw, status: tx.status,
  };
  return {...row, direction: direction(row, wallet)};
}

/** Live node row: a summary of one indexed receipt. */
export function activityFromLive(row, wallet = null) {
  const tagged = typeof row?.tx_type === 'string' ? row.tx_type : '';
  const hint = /^(sent|received):?/.exec(tagged)?.[1] || null, kind = tagged.replace(/^(sent|received):?/, '') || null;
  const raw = rawInteger(row.amount), native = (kind === null || NATIVE.includes(kind)) && raw !== null;
  const value = {
    signature: row.signature, slot: Number.isSafeInteger(row.block_slot) ? row.block_slot : Number.isSafeInteger(row.slot) ? row.slot : null,
    source: 'live', signer: address(row.from), timestamp: timestampMs(row.timestamp ?? row.block_time_ms ?? row.poh_timestamp),
    type: LABELS[kind] || (kind ? kind.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()) : 'Transfer'), kind,
    from: address(row.from), to: address(row.to), toKind: address(row.to) ? 'address' : null, token: null,
    amount: native ? formatRawXrs(raw) || '—' : '—', native, amountRaw: native && formatRawXrs(raw) ? raw : null,
    status: row.status ?? (row.error ? 'failed' : undefined),
  };
  const computed = direction(value, wallet);
  return {...value, direction: computed || (wallet && hint ? (hint === 'sent' ? 'out' : 'in') : null)};
}

/** Newest first; an archive record always wins over the live summary of the same signature. */
export function mergeActivity(archiveRows, liveRows) {
  const seen = new Set(), merged = [];
  for (const row of [...archiveRows, ...liveRows]) {
    if (!row || typeof row.signature !== 'string' || seen.has(row.signature)) continue;
    seen.add(row.signature); merged.push(row);
  }
  // Stable: rows from one source keep their order inside a block.
  return merged.map((row, index) => ({row, index})).sort((a, b) => (b.row.slot ?? Infinity) - (a.row.slot ?? Infinity) || a.index - b.index).map(item => item.row);
}

/**
 * Paged transaction feed for one wallet (or, with no address, the whole chain).
 * Archive mode walks the complete archive and prepends live rows newer than its tip.
 * Live mode is the explicit fallback when the archive is unavailable or disabled.
 */
export function createActivityFeed({api, history, address: wallet = null, pageSize = 25} = {}) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error('Invalid activity page size');
  const kind = wallet ? 'address' : 'transactions';
  const liveRead = (page, size) => wallet ? api.accountTransactions(wallet, page, size) : api.transactions(page, size);
  const HEAD_PAGES = 10, HEAD_PAGE_SIZE = 20;
  let setup = null, state = null, extending = null;

  const liveRows = response => response.data.filter(row => row && typeof row.signature === 'string').map(row => activityFromLive(row, wallet));
  // Live rows newer than the archive tip. Pages are walked until the tip is reached,
  // so a lagging archive never leaves a silent hole; hitting the bound is reported.
  async function liveNewer(tip, known, firstPage = null) {
    const rows = [], seen = new Set(known);
    let total = null, gap = false;
    for (let page = 1; page <= HEAD_PAGES; page++) {
      let response;
      try { response = await (page === 1 && firstPage ? firstPage : liveRead(page, HEAD_PAGE_SIZE)); }
      catch { gap = page > 1; break; }
      if (!Array.isArray(response?.data)) break;
      if (page === 1 && Number.isSafeInteger(response.pagination?.total)) total = response.pagination.total;
      const mapped = liveRows(response);
      for (const row of mapped) if (Number.isSafeInteger(row.slot) && row.slot > tip && !seen.has(row.signature)) { seen.add(row.signature); rows.push(row); }
      if (response.data.length < HEAD_PAGE_SIZE || mapped.some(row => !Number.isSafeInteger(row.slot) || row.slot <= tip)) break;
      if (page === HEAD_PAGES) gap = true;
    }
    return {rows, total, gap};
  }
  async function initialize() {
    const early = liveRead(1, HEAD_PAGE_SIZE); early.catch(() => {});
    let gate = {ready: false, reason: 'disabled'};
    if (history?.network === 'mainnet') { try { gate = await history.readiness(); } catch { gate = {ready: false, reason: 'UNAVAILABLE'}; } }
    if (!gate.ready) return {mode: 'live', reason: gate.reason, coverage: null, pages: new Map(), liveTotal: null};
    let first;
    try { first = await history.page(kind, null, wallet); }
    catch (error) {
      // A wallet with no archived activity is a real, empty answer; any other failure is not.
      if (error?.code !== 'NOT_INDEXED') return {mode: 'live', reason: error?.code || 'UNAVAILABLE', coverage: gate.coverage, pages: new Map(), liveTotal: null};
      first = {data: [], cursor: null, coverage: error.coverage || gate.coverage, snapshot_tip: (error.coverage || gate.coverage)?.tip};
    }
    const tip = first.snapshot_tip?.slot ?? first.coverage?.tip?.slot ?? 0;
    const archive = first.data.map(tx => activityFromArchive(tx, wallet));
    const live = await liveNewer(tip, archive.map(row => row.signature), early);
    return {mode: 'archive', coverage: first.coverage, tip, cursor: first.cursor, archive, head: live.rows, liveTotal: live.total, gap: live.gap};
  }
  const ensure = () => setup ||= initialize().then(value => { state = value; return value; }).catch(error => { setup = null; throw error; });
  async function extend() {
    const response = await history.page(kind, state.cursor, wallet);
    const known = new Set([...state.archive, ...state.head].map(row => row.signature));
    state.archive.push(...response.data.map(tx => activityFromArchive(tx, wallet)).filter(row => !known.has(row.signature)));
    state.cursor = response.cursor;
  }

  return Object.freeze({
    pageSize, address: wallet,
    /** Looks for transactions newer than what is loaded. True when a reload would show something new. */
    async refresh() {
      if (!state) return false;
      if (state.mode === 'live') { state.pages.delete(0); return true; }
      const found = await liveNewer(state.tip, [...state.archive, ...state.head].map(row => row.signature));
      if (found.gap) state.gap = true;
      if (Number.isSafeInteger(found.total)) state.liveTotal = found.total;
      if (!found.rows.length) return false;
      state.head = mergeActivity(found.rows, state.head);
      return true;
    },
    /** Zero-based page. Throws only when no source could answer. */
    async page(index) {
      if (!Number.isInteger(index) || index < 0 || index > 100_000) throw new Error('Invalid activity page');
      await ensure();
      if (state.mode === 'live') {
        let response = state.pages.get(index);
        if (!response) {
          response = await liveRead(index + 1, pageSize);
          if (!Array.isArray(response?.data)) throw new Error('Transaction history is unavailable');
          state.pages.set(index, response);
          while (state.pages.size > 20) state.pages.delete(state.pages.keys().next().value);
        }
        const seen = new Set(), rows = response.data.filter(row => row && typeof row.signature === 'string' && !seen.has(row.signature) && seen.add(row.signature))
          .map(row => activityFromLive(row, wallet));
        const pagination = response.pagination || {}, total = Number.isSafeInteger(pagination.total) ? pagination.total : null;
        const pages = Number.isSafeInteger(pagination.total_pages) && pagination.total_pages > 0 ? pagination.total_pages : null;
        return {mode: 'live', reason: state.reason, rows, page: index, pageCount: pages, total, complete: pages === 1,
          hasNext: pages !== null ? index + 1 < pages : rows.length === pageSize, coverage: state.coverage, pendingArchive: 0,
          first: pages === 1 ? rows.at(-1) || null : null, latest: index === 0 ? rows[0] || null : null};
      }
      const wanted = (index + 1) * pageSize;
      while (state.cursor && state.head.length + state.archive.length <= wanted) {
        // Concurrent callers share one continuation so a page is never fetched or appended twice.
        await (extending ||= extend().finally(() => { extending = null; }));
      }
      const all = mergeActivity(state.archive, state.head), complete = !state.cursor;
      const total = complete ? all.length : !wallet && Number.isSafeInteger(state.coverage?.counts?.transactions)
        ? state.coverage.counts.transactions + state.head.length
        : Number.isSafeInteger(state.liveTotal) && state.liveTotal >= all.length ? state.liveTotal : null;
      const rows = all.slice(index * pageSize, wanted);
      return {mode: 'archive', rows, page: index, total, complete, coverage: state.coverage, tip: state.tip,
        pageCount: total !== null ? Math.max(1, Math.ceil(total / pageSize)) : null,
        hasNext: all.length > wanted || Boolean(state.cursor), pendingArchive: state.head.length,
        gap: Boolean(state.gap), stale: state.coverage?.stale === true,
        first: complete ? all.at(-1) || null : null, latest: all[0] || null,
        counts: complete && wallet ? {in: all.filter(row => row.direction === 'in').length, out: all.filter(row => row.direction === 'out').length,
          self: all.filter(row => row.direction === 'self').length} : null};
    },
  });
}

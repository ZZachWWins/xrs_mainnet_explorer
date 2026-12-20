// One transaction row model for every list (wallet, global, archive, live node).
// The archive holds complete history; the live node only adds what is newer than
// the archive tip. Rows are merged, never substituted, and never invented.
import {liveContract, tradeAmount, tradeCall} from './trade-details.mjs';
import {timestampMs} from './chain-time.mjs';

const XRS_DECIMALS = 9;
const U64_MAX = 18_446_744_073_709_551_615n;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const NATIVE = ['native_transfer', 'legacy_transfer', 'wrap_xrs', 'unwrap_xrs', 'stake', 'unstake'];
const LABELS = {native_transfer: 'Native transfer', legacy_transfer: 'Native transfer', token_transfer: 'Token transfer', token_mint: 'Token mint',
  token_burn: 'Token burn', wrap_xrs: 'Wrap XRS', unwrap_xrs: 'Unwrap XRS', contract_call: 'Contract call', contract_deploy: 'Contract deployment',
  stake: 'Stake', unstake: 'Unstake', attestation: 'Attestation', pq_key_register: 'Post-quantum key registration',
  pq_transfer: 'Post-quantum transfer', zk_private_transfer: 'Private transfer'};

// One way of shortening every address, signature and hash on the site: the first six and the last six
// characters. People check an identifier by its ends, so the ends must read the same wherever it appears.
export const SHORT_LEAD = 6, SHORT_TAIL = 6;
export function shortIdentifier(value, leading = SHORT_LEAD, trailing = SHORT_TAIL) {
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

// The explanation bubble for each kind of transaction (src/glossary.mjs ids).
const TYPE_TERMS = {native_transfer: 'native-transfer', legacy_transfer: 'native-transfer', token_transfer: 'token-transfer', token_mint: 'token-mint',
  token_burn: 'token-burn', wrap_xrs: 'wrap-xrs', unwrap_xrs: 'unwrap-xrs', contract_call: 'contract-call', contract_deploy: 'contract-deploy',
  stake: 'stake', unstake: 'unstake', attestation: 'attestation', pq_transfer: 'post-quantum-transfer', zk_private_transfer: 'private-transfer'};
/** The glossary id that explains a kind of transaction ('native_transfer' → 'native-transfer'), or null. */
export function typeTerm(kind) {
  return typeof kind === 'string' && Object.hasOwn(TYPE_TERMS, kind) ? TYPE_TERMS[kind] : null;
}

export function instructionLabel(decoded) {
  const trade = tradeCall(decoded);
  if (!trade) return LABELS[decoded?.type] || 'Unparsed instruction';
  if (trade.src === 'curve') return trade.side === 'buy' ? 'Launchpad buy' : 'Launchpad sell';
  return trade.side === 'buy' ? 'DEX buy' : 'DEX sell';
}

/** Kinds of instruction whose amount is in units of the token they name. */
export const TOKEN_KINDS = Object.freeze(['token_transfer', 'token_mint', 'token_burn']);
const TOKEN_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * {units, token} for an instruction that moves a token: its exact raw units and the token's ID. Null for
 * anything else, so a token amount is never read as XRS and an XRS amount never as a token's.
 */
export function tokenUnits(decoded) {
  if (!decoded || !TOKEN_KINDS.includes(decoded.type) || typeof decoded.token_id !== 'string' || !TOKEN_ID.test(decoded.token_id)) return null;
  const units = rawInteger(decoded.amount_raw);
  return units !== null && BigInt(units) <= U64_MAX ? {units, token: decoded.token_id} : null;
}

export function instructionAmount(decoded) {
  if (!decoded || decoded.type === 'pq_key_register' || typeof decoded.amount_raw !== 'string') return '—';
  return ['native_transfer', 'wrap_xrs', 'unwrap_xrs', 'stake', 'unstake'].includes(decoded.type) ? formatRawXrs(decoded.amount_raw) || '—' : `${decoded.amount_raw} raw units`;
}

const address = value => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) ? value : '';
// A contract is named by an id, not an address; only plain ids are kept.
const contractId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value) ? value : '';
const rawInteger = value => typeof value === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(value) ? value
  : Number.isSafeInteger(value) && value >= 0 ? String(value) : null;

// Unwrapping and unstaking return native XRS to the wallet that acts.
const RETURNS = ['unwrap_xrs', 'unstake'];

/**
 * Older archive records keep staking and PQ-key registration as raw bytes. Read
 * only their bounded SDK layouts, with the built-in program and signer as owner.
 * This describes the instruction; its recorded execution status is never changed.
 */
export function archiveInstructions(tx) {
  return (Array.isArray(tx?.instructions) ? tx.instructions : []).map(instruction => {
    const decoded = instruction?.decoded;
    if (decoded && decoded.type !== 'unparsed_instruction') return instruction;
    const encoded = instruction?.data_base64;
    if (instruction?.program_id !== '11111111111111111111111111111111' || typeof encoded !== 'string' || encoded.length < 72 || encoded.length > 2716) return instruction;
    try {
      const binary = atob(encoded);
      if (btoa(binary) !== encoded || binary.length < 52 || binary.length > 2035) return instruction;
      const bytes = Uint8Array.from(binary, character => character.charCodeAt(0)), view = new DataView(bytes.buffer);
      const variant = view.getUint32(0, true), size = view.getBigUint64(4, true);
      if (![9, 10, 50].includes(variant) || decoded?.variant !== undefined && decoded.variant !== variant
        || size < 32n || size > 44n) return instruction;
      const owner = binary.slice(12, 12 + Number(size));
      if (!address(owner) || owner !== tx.signer) return instruction;
      let ownerNumber = 0n;
      for (const character of owner) ownerNumber = ownerNumber * 58n + BigInt(BASE58_ALPHABET.indexOf(character));
      const ownerBytes = owner.match(/^1*/)[0].length + (ownerNumber === 0n ? 0 : Math.ceil(ownerNumber.toString(16).length / 2));
      if (ownerBytes !== 32) return instruction;
      if (variant === 50) {
        const keyLengthAt = 12 + Number(size), algorithmLengthAt = keyLengthAt + 8 + 1952;
        const algorithmAt = algorithmLengthAt + 8, levelAt = algorithmAt + 10;
        if (bytes.length !== levelAt + 1 || view.getBigUint64(keyLengthAt, true) !== 1952n
          || view.getBigUint64(algorithmLengthAt, true) !== 10n || binary.slice(algorithmAt, levelAt) !== 'dilithium3'
          || bytes[levelAt] !== 3) return instruction;
        return {...instruction, decoded: {variant, type: 'pq_key_register', from: owner,
          pq_algorithm: 'dilithium3', security_level: 3, public_key_bytes: 1952}};
      }
      if (bytes.length !== 20 + Number(size)) return instruction;
      return {...instruction, decoded: {variant, type: variant === 9 ? 'stake' : 'unstake', from: owner,
        amount_raw: view.getBigUint64(12 + Number(size), true).toString()}};
    } catch { return instruction; }
  });
}

/** in / out / self relative to the wallet being viewed; null when it only took part. */
export function direction(row, wallet) {
  if (!wallet) return null;
  if (row.from === wallet && row.to === wallet) return 'self';
  if (RETURNS.includes(row.kind) && (row.from === wallet || row.signer === wallet) && (!row.to || row.to === wallet)) return 'in';
  if (row.from === wallet) return 'out';
  if (row.to === wallet) return 'in';
  return row.signer === wallet ? 'out' : null;
}

// The list can show signed inputs right away. It never treats a slippage
// floor as received coins, or values a token quantity like native XRS.
function withTrade(row, decoded) {
  const trade = tradeCall(decoded);
  if (!trade) return row;
  const sell = trade.side === 'sell';
  return {...row, trade, type:instructionLabel(decoded), kind:'contract_call',
    to:trade.contract, toKind:'contract', token:trade.token, units:sell ? trade.input : null,
    amount:tradeAmount(trade.input, sell ? trade.token : 'wXRS'), native:false, amountRaw:null};
}

/** Archive record: complete signed transaction with decoded instructions. */
export function activityFromArchive(tx, wallet = null) {
  const instructions = archiveInstructions(tx);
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
    // A token's raw units travel with the row, so a view can write them as whole tokens once the token's
    // decimals are read. Never the node's amount_xrs: that figure is not in the token's units.
    units: tokenUnits(decoded)?.units ?? null,
    amount, native, amountRaw, status: tx.status,
  };
  const summary = instructions.length === 1 ? withTrade(row,decoded) : row;
  return {...summary, direction: direction(summary, wallet)};
}

/** Live node row: a summary of one indexed receipt. */
export function activityFromLive(row, wallet = null) {
  const tagged = typeof row?.tx_type === 'string' ? row.tx_type : '';
  const hint = /^(sent|received):?/.exec(tagged)?.[1] || null, kind = tagged.replace(/^(sent|received):?/, '') || null;
  // An amount is XRS only when the row says what kind of transaction it is.
  const raw = rawInteger(row.amount), native = kind !== null && NATIVE.includes(kind) && raw !== null;
  const contract = ['contract_call', 'contract_deploy'].includes(kind) && !address(row.to) ? contractId(row.to) : '';
  const value = {
    signature: row.signature, slot: Number.isSafeInteger(row.block_slot) ? row.block_slot : Number.isSafeInteger(row.slot) ? row.slot : null,
    source: 'live', signer: address(row.from), timestamp: timestampMs(row.timestamp ?? row.block_time_ms ?? row.poh_timestamp),
    type: LABELS[kind] || (kind ? kind.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()) : 'Transfer'), kind,
    // The node's summary names no token, so its amount is never a token amount (and its amount_xrs is never read).
    from: address(row.from), to: address(row.to) || contract, toKind: address(row.to) ? 'address' : contract ? 'contract' : null, token: null, units: null,
    amount: native ? formatRawXrs(raw) || '—' : '—', native, amountRaw: native && formatRawXrs(raw) ? raw : null,
    status: row.status ?? (row.error ? 'failed' : undefined),
  };
  // The node tags each row for the wallet it was asked about; that wins unless the row is to itself.
  const summary = withTrade(value, liveContract(row));
  const computed = direction(summary, wallet);
  return {...summary, direction: wallet && hint && computed !== 'self' ? (hint === 'sent' ? 'out' : 'in') : computed};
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
export function createActivityFeed({api, history, address: wallet = null, pageSize = 25, now = Date.now} = {}) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error('Invalid activity page size');
  const kind = wallet ? 'address' : 'transactions';
  const liveRead = (page, size) => wallet ? api.accountTransactions(wallet, page, size) : api.transactions(page, size);
  const HEAD_PAGES = 10, HEAD_PAGE_SIZE = 20, ARCHIVE_CURRENT_MS = 15 * 60_000;
  let setup = null, state = null, extending = null;

  // The first page is also a bounded freshness check. A new generation or source
  // must start with its own cursor; a stored-snapshot cursor cannot resume live history.
  const archiveMark = first => JSON.stringify([first.generation, first.snapshot_tip, first.coverage?.source,
    first.coverage?.revision, first.coverage?.counts, first.coverage?.gaps, first.cursor, first.data]);
  const archiveWhole = cover => Boolean(wallet) || cover?.stale !== true
    || Number.isSafeInteger(cover?.verified_at_ms) && Math.abs(now() - cover.verified_at_ms) <= ARCHIVE_CURRENT_MS;
  async function firstArchive(fallback) {
    try { return await history.page(kind, null, wallet); }
    catch (error) {
      if (error?.code !== 'NOT_INDEXED') throw error;
      const coverage = error.coverage || fallback;
      return {data: [], cursor: null, generation: error.generation, coverage, snapshot_tip: coverage?.tip};
    }
  }

  const liveRows = response => response.data.filter(row => row && typeof row.signature === 'string').map(row => activityFromLive(row, wallet));
  // Live rows newer than the archive tip. Pages are walked until a block at or below the
  // tip is seen. Running off the end of the node's list proves the same only when that list
  // reaches the tip (`whole`): the node keeps a wallet's list whole, but its whole-network
  // list holds only its most recent blocks. With `stopAtKnown` (a refresh of a head that
  // already reaches the tip) the walk ends at the first row already listed.
  // `failed` means a page could not be read, so what lies below it is unknown.
  async function liveNewer(tip, known, {firstPage = null, whole = true, stopAtKnown = false} = {}) {
    const rows = [], listed = new Set(known), seen = new Set(known);
    let total = null, gap = false, failed = false;
    for (let page = 1; page <= HEAD_PAGES; page++) {
      let response;
      try { response = await (page === 1 && firstPage ? firstPage : liveRead(page, HEAD_PAGE_SIZE)); }
      catch { failed = true; break; }
      if (!Array.isArray(response?.data)) { failed = true; break; }
      if (page === 1 && Number.isSafeInteger(response.pagination?.total)) total = response.pagination.total;
      const mapped = liveRows(response);
      for (const row of mapped) if (Number.isSafeInteger(row.slot) && row.slot > tip && !seen.has(row.signature)) { seen.add(row.signature); rows.push(row); }
      // A row without a block number says nothing about where the walk stands, so it is skipped.
      if (mapped.some(row => Number.isSafeInteger(row.slot) && row.slot <= tip)) break;
      if (stopAtKnown && mapped.some(row => listed.has(row.signature))) break;
      if (response.data.length < HEAD_PAGE_SIZE) { gap = !whole; break; }
      if (page === HEAD_PAGES) gap = true;
    }
    return {rows, total, gap, failed};
  }
  async function initialize() {
    const early = liveRead(1, HEAD_PAGE_SIZE); early.catch(() => {});
    let gate = {ready: false, reason: 'disabled'};
    if (history?.network === 'mainnet') { try { gate = await history.readiness(); } catch { gate = {ready: false, reason: 'UNAVAILABLE'}; } }
    if (!gate.ready) return {mode: 'live', reason: gate.reason, archiveReady: false, coverage: null, pages: new Map(), latest: null};
    let first;
    try { first = await firstArchive(gate.coverage); }
    catch (error) {
      return {mode: 'live', reason: error?.code || 'UNAVAILABLE', archiveReady: true, coverage: gate.coverage, pages: new Map(), latest: null};
    }
    const tip = first.snapshot_tip?.slot ?? first.coverage?.tip?.slot ?? 0;
    const archive = first.data.map(tx => activityFromArchive(tx, wallet));
    // A stored or retained copy of the archive can be far behind the node's recent blocks.
    const whole = archiveWhole(first.coverage);
    const live = await liveNewer(tip, archive.map(row => row.signature), {firstPage: early, whole});
    return {mode: 'archive', coverage: first.coverage, tip, snapshotTip: first.snapshot_tip || first.coverage?.tip,
      mark: archiveMark(first), cursor: first.cursor, archive, head: live.rows, whole, gap: live.gap || live.failed};
  }
  const ensure = () => setup ||= initialize().then(value => { state = value; return value; }).catch(error => { setup = null; throw error; });
  async function extend() {
    const response = await history.page(kind, state.cursor, wallet);
    const known = new Set([...state.archive, ...state.head].map(row => row.signature));
    state.archive.push(...response.data.map(tx => activityFromArchive(tx, wallet)).filter(row => !known.has(row.signature)));
    state.cursor = response.cursor;
  }

  /** Zero-based page. Throws only when no source could answer. */
  async function page(index, restarted = false) {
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
      if (index === 0) state.latest = rows[0] || null;
      const pagination = response.pagination || {}, total = Number.isSafeInteger(pagination.total) ? pagination.total : null;
      const pages = Number.isSafeInteger(pagination.total_pages) && pagination.total_pages > 0 ? pagination.total_pages : null;
      // The node keeps recent rows only, so its oldest row is not the wallet's first activity.
      return {mode: 'live', reason: state.reason, archiveReady: state.archiveReady, rows, page: index, pageCount: pages, total, complete: pages === 1,
        hasNext: pages !== null ? index + 1 < pages : rows.length === pageSize, coverage: state.coverage, pendingArchive: 0,
        first: null, latest: state.latest};
    }
    const wanted = (index + 1) * pageSize, walking = state;
    try {
      // A page whose rows are all loaded never waits for the next archive page.
      while (state.cursor && state.head.length + state.archive.length < wanted) {
        // Concurrent callers share one continuation so a page is never fetched or appended twice.
        await (extending ||= extend().finally(() => { extending = null; }));
      }
    } catch (error) {
      // A retired cursor cannot be resumed: start again from the newest snapshot, once.
      if (error?.code !== 'EXPIRED' || restarted) throw error;
      if (state === walking) { setup = null; state = null; }
      return page(index, true);
    }
    const all = mergeActivity(state.archive, state.head), complete = !state.cursor;
    // Only a fully read archive gives a wallet's count; the live node's count is recent rows only.
    const total = complete ? all.length : !wallet && Number.isSafeInteger(state.coverage?.counts?.transactions)
      ? state.coverage.counts.transactions + state.head.length : null;
    const rows = all.slice(index * pageSize, wanted);
    return {mode: 'archive', rows, page: index, total, complete, coverage: state.coverage, tip: state.tip,
      pageCount: total !== null ? Math.max(1, Math.ceil(total / pageSize)) : null,
      hasNext: all.length > wanted || Boolean(state.cursor), pendingArchive: state.head.length,
      gap: Boolean(state.gap), stale: state.coverage?.stale === true,
      first: complete ? all.at(-1) || null : null, latest: all[0] || null,
      counts: complete && wallet ? {in: all.filter(row => row.direction === 'in').length, out: all.filter(row => row.direction === 'out').length,
        self: all.filter(row => row.direction === 'self').length} : null};
  }

  return Object.freeze({
    pageSize, address: wallet,
    /** Looks for new transactions or changed archive coverage. Keeps visible rows until a checked replacement is ready. */
    async refresh() {
      if (!state) return false;
      if (state.mode === 'live') {
        // Page 1 is read again; only a change in what it lists counts as something new.
        const mark = response => response ? JSON.stringify([response.pagination?.total ?? null, response.data]) : null;
        const live = state, before = mark(live.pages.get(0)), fresh = await liveRead(1, pageSize);
        if (!Array.isArray(fresh?.data) || mark(fresh) === before || state !== live) return false;
        // The node pages by offset, so every later page may have shifted too.
        live.pages.clear(); live.pages.set(0, fresh);
        return true;
      }
      if (extending) return false;
      const previous = state, before = JSON.stringify([previous.gap, previous.coverage?.stale]);
      let first = null;
      try { first = await firstArchive(previous.coverage); } catch { /* Keep the last checked rows. */ }
      if (state !== previous || extending) return false;
      const tip = first?.snapshot_tip?.slot ?? first?.coverage?.tip?.slot;
      let walk = previous;
      if (first && Number.isSafeInteger(tip) && tip >= previous.tip) {
        const mark = archiveMark(first);
        if (mark !== previous.mark) {
          const archive = first.data.map(tx => activityFromArchive(tx, wallet));
          const sameBranch = first.coverage?.revision === previous.coverage?.revision
            && (tip > previous.tip || (first.snapshot_tip || first.coverage?.tip)?.hash === previous.snapshotTip?.hash);
          walk = {mode: 'archive', coverage: first.coverage, tip, snapshotTip: first.snapshot_tip || first.coverage?.tip,
            mark, cursor: first.cursor, archive, head: sameBranch ? previous.head.filter(row => row.slot > tip) : [],
            whole: archiveWhole(first.coverage), gap: sameBranch ? previous.gap : true};
        } else {
          walk.coverage = first.coverage;
          walk.whole = archiveWhole(first.coverage);
        }
      } else {
        // A failing live archive can fall back to a much older stored snapshot.
        // Do not replace newer rows with it or hide that we are waiting for recovery.
        walk.coverage = {...walk.coverage, stale: true};
        walk.whole = archiveWhole(walk.coverage);
      }
      const known = [...walk.archive, ...walk.head].map(row => row.signature);
      // While the head is known to reach the tip, only rows above it are read; otherwise the walk tries to bridge again.
      const found = await liveNewer(walk.tip, known, {whole: walk.whole, stopAtKnown: !walk.gap});
      if (state !== previous || extending) return false;
      // A walk that read every page it needed decides the gap afresh. One that failed part way
      // leaves it, unless rows were added above a part that could not be read.
      if (!found.failed) walk.gap = found.gap; else if (found.rows.length) walk.gap = true;
      if (found.rows.length) walk.head = mergeActivity(found.rows, walk.head);
      state = walk;
      if (walk !== previous) setup = Promise.resolve(walk);
      return walk !== previous || found.rows.length > 0 || before !== JSON.stringify([walk.gap, walk.coverage?.stale]);
    },
    page: index => page(index),
  });
}

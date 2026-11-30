// Says what a transaction did in one plain sentence, using only what its row
// states. A missing amount is left out, an unknown kind gets a neutral sentence,
// and the outcome is never implied here: outcomeSentence reports it separately.
import {formatRawXrs} from './activity.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const XRS_TEXT = /^\d{1,3}(?:,\d{3})*(?:\.\d{1,9})? XRS$/;
const RAW_TEXT = /^(0|[1-9]\d{0,19}) raw units$/;
const RAW_DIGITS = /^(?:0|[1-9]\d{0,19})$/;
const id = value => typeof value === 'string' && ID.test(value) ? value : '';
const count = (value, fallback) => Number.isInteger(value) && value >= 1 && value <= 32 ? value : fallback;

/** 'A1b2…9xYz'. A short value is returned as it is; nothing usable is '—'. Never throws. */
export function shortAddress(value, lead = 4, tail = 4) {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  if (!text) return '—';
  lead = count(lead, 4); tail = count(tail, 4);
  const keep = lead + tail + 1;
  if (text.length <= keep) return text;
  // Whole characters only, so a value holding emoji is never cut through the middle of one.
  const all = text.length <= keep * 2 ? Array.from(text) : null;
  if (all && all.length <= keep) return text;
  return (all || Array.from(text.slice(0, lead * 2))).slice(0, lead).join('') + '…' + (all || Array.from(text.slice(-tail * 2))).slice(-tail).join('');
}

/** The text one part contributes to the headline. Views can use it as the label of a link. */
export const partText = part => part?.type === 'address' ? shortAddress(part.value) : typeof part?.value === 'string' ? part.value : '';

const address = value => ({type: 'address', value});
function sentence(verb, ...pieces) {
  const parts = [];
  for (const piece of pieces.flat(Infinity)) {
    if (!piece) continue;
    const part = typeof piece === 'string' ? {type: 'text', value: piece} : {...piece}, last = parts[parts.length - 1];
    if (part.type === 'text' && last?.type === 'text') last.value += part.value; else parts.push(part);
  }
  return {verb, headline: parts.map(partText).join(''), parts};
}

// An amount is repeated only in a form this explorer itself produces: exact XRS for
// XRS actions, raw token units for token actions. Anything else is left unsaid.
function amountOf(row, xrs) {
  const text = row.amount;
  if (typeof text !== 'string' || text.length > 40) return null;
  if (xrs) {
    if (row.native !== true || !XRS_TEXT.test(text)) return null;
    // The exact figure is passed on (for a fiat value) only when it is the amount shown.
    const exact = typeof row.amountRaw === 'string' && RAW_DIGITS.test(row.amountRaw) && formatRawXrs(row.amountRaw) === text;
    return {type: 'amount', value: text, raw: exact ? row.amountRaw : null, native: true};
  }
  const units = row.native === true ? null : RAW_TEXT.exec(text);
  return units && {type: 'amount', value: `${units[1].replace(/\B(?=(\d{3})+$)/g, ',')} ${units[1] === '1' ? 'unit' : 'units'}`, raw: null, native: false};
}
function tokens(row) {
  const amount = amountOf(row, false), token = id(row.token);
  if (token) return [amount || 'units', ' of token ', {type: 'token', value: token}];
  return amount ? [amount, ' of a token'] : 'tokens';
}

function compose(row, wallet) {
  const kind = typeof row.kind === 'string' ? row.kind : '', hint = wallet ? row.direction : null;
  const contract = row.toKind === 'contract' ? id(row.to) : '';
  let from = id(row.from) || id(row.signer), to = row.toKind === 'contract' ? '' : id(row.to);
  // A live row can say "sent" or "received" and leave an address out; the wallet being viewed is that side.
  const noSender = !row.from && !row.signer, noRecipient = !row.to;
  if (hint === 'in' && noRecipient && from !== wallet) to = wallet;
  if (hint === 'out' && noSender && to !== wallet) from = wallet;
  if (hint === 'self' && noSender && noRecipient) from = to = wallet;
  const who = value => value === wallet ? 'This wallet' : address(value);
  const xrs = () => amountOf(row, true) || 'XRS';
  const named = contract ? ['the contract ', {type: 'contract', value: contract}] : 'a contract';
  const act = (verb, what) => from ? sentence(verb, who(from), ` ${verb} `, what) : null;
  const transfer = (what, sent, moved = sent, how = '') =>
    from && from === to ? sentence(moved, who(from), ` ${moved} `, what, ' to itself', how)
    : to && to === wallet ? sentence('received', 'This wallet received ', what, from && [' from ', address(from)], how)
    : from ? sentence(sent, who(from), ` ${sent} `, what, to && [' to ', address(to)], how)
    : to ? sentence('received', address(to), ' received ', what, how) : null;

  let said = null;
  switch (kind) {
    case 'native_transfer': case 'legacy_transfer': said = transfer(xrs(), 'sent', 'moved'); break;
    case 'token_transfer': said = transfer(tokens(row), 'transferred', 'moved'); break;
    case 'pq_transfer': {
      const amount = amountOf(row, true);
      said = amount ? transfer(amount, 'sent', 'moved', ' in a post-quantum transfer') : transfer('a post-quantum transfer', 'made');
      break;
    }
    // A private transfer hides its amount, so none is ever stated.
    case 'zk_private_transfer': said = transfer('a private transfer', 'made'); break;
    case 'token_mint':
      said = to && to === wallet && from !== wallet ? sentence('received', 'This wallet received ', tokens(row), from && [' created by ', address(from)])
        : from ? sentence('created', who(from), ' created ', tokens(row), to && to !== from && [' for ', address(to)])
        : to ? sentence('received', address(to), ' received ', tokens(row)) : null;
      break;
    case 'token_burn': said = act('destroyed', tokens(row)); break;
    case 'wrap_xrs': said = act('wrapped', xrs()); break;
    case 'unwrap_xrs': said = act('unwrapped', xrs()); break;
    case 'stake': said = act('staked', xrs()); break;
    case 'unstake': said = act('unstaked', xrs()); break;
    case 'contract_call': said = act('used', named); break;
    case 'contract_deploy': said = act('created', named); break;
    case 'attestation': said = act('submitted', 'an attestation'); break;
  }
  if (said) {
    // "Native transfer +2": the row shows one action of a transaction that had more.
    const extra = typeof row.type === 'string' && row.type.length <= 80 ? /\+([1-9]\d{0,2})$/.exec(row.type) : null;
    // The closing note is its own part, so a view can render it on its own and every language can translate it whole.
    return extra ? sentence(said.verb, said.parts, {type: 'note', value: `, one of ${Number(extra[1]) + 1} actions in this transaction`}) : said;
  }
  // Unknown kind or too little to go on: say only who made it.
  const maker = id(row.signer) || from, involved = Boolean(wallet) && (to === wallet || from === wallet);
  if (maker && maker === wallet) return sentence('made', 'This wallet made a transaction');
  if (maker) return sentence('made', address(maker), involved ? ' made a transaction involving this wallet' : ' made a transaction');
  return sentence('made', involved ? 'This wallet was part of a transaction' : 'A transaction was made');
}

/**
 * {verb, headline, parts} for one activity row. `wallet` is the wallet being viewed,
 * written as "This wallet". parts are {type: 'text'|'address'|'amount'|'contract'|'token', value}
 * (an amount also carries {raw, native}); joined with partText they are the headline. Never throws.
 */
export function describeActivity(row, options) {
  try { return compose(row && typeof row === 'object' ? row : {}, id(options?.wallet) || null); }
  catch { return sentence('made', 'A transaction was made'); }
}

// The status word itself is shown beside these, so the sentence never repeats it.
const OUTCOMES = {
  confirmed: 'This transaction went through.',
  success: 'This transaction went through.',
  included: 'It is in a block. The network has not reported whether it went through.',
  failed: 'This transaction did not go through.',
  partial: 'Some of its actions went through and others failed.',
  pending: 'The network has not confirmed this transaction yet.',
  queued: 'This transaction is waiting to be added to a block.',
};
/** A short plain explanation of a transaction status; anything unrecognised stays neutral. */
export const outcomeSentence = status => typeof status === 'string' && Object.hasOwn(OUTCOMES, status) ? OUTCOMES[status]
  : 'Its outcome is not available yet.';

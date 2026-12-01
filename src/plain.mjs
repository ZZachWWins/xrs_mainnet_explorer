// Says what a transaction did in one plain sentence, using only what its row
// states. A missing amount is left out, an unknown kind gets a neutral sentence,
// and the outcome is never implied here: outcomeSentence reports it separately.
import {formatRawXrs} from './activity.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const XRS_TEXT = /^\d{1,3}(?:,\d{3})*(?:\.\d{1,9})? XRS$/;
const RAW_TEXT = /^(0|[1-9]\d{0,19}) raw units$/;
const RAW_DIGITS = /^(?:0|[1-9]\d{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const id = value => typeof value === 'string' && ID.test(value) ? value : '';
const count = (value, fallback) => Number.isInteger(value) && value >= 1 && value <= 32 ? value : fallback;

/**
 * 'A1b2cc…dd9xYz': the first six and last six characters, the one way every address and signature
 * is shortened on the site. A short value is returned as it is; nothing usable is '—'. Never throws.
 */
export function shortAddress(value, lead = 6, tail = 6) {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  if (!text) return '—';
  lead = count(lead, 6); tail = count(tail, 6);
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
// A sentence is one English template with named places ("{from} sent {what} to {to}")
// and what goes in each place. A translation of the template may put the places in any
// order, so every language reads naturally. A place holds an address, amount, contract
// or token part, fixed text such as 'XRS', or a smaller phrase with places of its own.
const PLACE = /\{([a-z]{1,12})\}/g;
const placesOf = text => [...text.matchAll(PLACE)].map(found => found[1]).sort().join(' ');
const phrase = (template, slots = {}) => ({template, slots});
const isPhrase = value => Boolean(value) && typeof value.template === 'string';

// The reader's wording of a template, used only when it keeps every place exactly once.
function wording(template, translate) {
  if (typeof translate !== 'function') return null;
  let text = null;
  try { text = translate(template); } catch { text = null; }
  return typeof text === 'string' && text.trim() && text !== template && text.length <= 400 && placesOf(text) === placesOf(template) ? text : null;
}
function lay(value, translate, out) {
  const own = wording(value.template, translate), text = own ?? value.template, mark = own === null ? null : {translated: true};
  const say = words => { if (words) out.push({type: 'text', value: words, ...mark}); };
  let at = 0;
  for (const found of text.matchAll(PLACE)) {
    say(text.slice(at, found.index));
    at = found.index + found[0].length;
    const held = value.slots?.[found[1]];
    if (isPhrase(held)) lay(held, translate, out);
    else if (typeof held === 'string') { const told = wording(held, translate); out.push({type: 'text', value: told ?? held, ...(told === null ? null : {translated: true})}); }
    else if (held && typeof held === 'object') out.push({...held});
  }
  say(text.slice(at));
}
function sentence(verb, said, note = null, translate = null) {
  const laid = [], parts = [];
  lay(said, translate, laid);
  if (note) laid.push(note);
  for (const part of laid) {
    const last = parts[parts.length - 1];
    // Words that came from a translation are final; words that did not stay reachable for the page's own
    // translator. The two are never joined into one run.
    if (part.type === 'text' && last?.type === 'text' && (last.translated === true) === (part.translated === true)) last.value += part.value; else parts.push(part);
  }
  return {verb, headline: parts.map(partText).join(''), parts};
}

// An amount is repeated only in a form this explorer itself produces: exact XRS for
// XRS actions, raw token units for token actions. Anything else is left unsaid.
function amountOf(row, xrs) {
  const text = row.amount;
  if (xrs) {
    if (typeof text !== 'string' || text.length > 40) return null;
    if (row.native !== true || !XRS_TEXT.test(text)) return null;
    // The exact figure is passed on (for a fiat value) only when it is the amount shown.
    const exact = typeof row.amountRaw === 'string' && RAW_DIGITS.test(row.amountRaw) && formatRawXrs(row.amountRaw) === text;
    return {type: 'amount', value: text, raw: exact ? row.amountRaw : null, native: true};
  }
  if (row.native === true) return null;
  // The row's own raw units when it carries them; otherwise the units its text states.
  const units = typeof row.units === 'string' && RAW_DIGITS.test(row.units) ? row.units
    : typeof text === 'string' && text.length <= 40 ? RAW_TEXT.exec(text)?.[1] ?? null : null;
  if (units === null || BigInt(units) > U64_MAX) return null;
  // The part carries the units and the token, so a view can write the amount as whole tokens.
  return {type: 'amount', value: `${units.replace(/\B(?=(\d{3})+$)/g, ',')} ${units === '1' ? 'raw unit' : 'raw units'}`, raw: null, native: false,
    units, token: id(row.token) || null};
}
// `amountFor(units, token)` is the view's way of writing a token amount once the token's symbol and decimals
// are known: an object with kind 'tokens' and its `text` ("12.5 MVMNT"). The amount then stands alone in the
// sentence, the symbol naming the token; until then the raw units are said with the token's ID.
function tokens(row, amountFor) {
  const amount = amountOf(row, false), token = id(row.token) ? {type: 'token', value: id(row.token)} : null;
  if (amount && token && typeof amountFor === 'function') {
    let shown = null;
    try { shown = amountFor(amount.units, token.value); } catch { shown = null; }
    if (shown?.kind === 'tokens' && typeof shown.text === 'string' && shown.text && shown.units === amount.units && shown.token === token.value) {
      return {...amount, value: shown.text, tokens: shown};
    }
  }
  if (token) return amount ? phrase('{amount} of token {token}', {amount, token}) : phrase('units of token {token}', {token});
  return amount ? phrase('{amount} of a token', {amount}) : phrase('tokens');
}

function compose(row, wallet, amountFor = null) {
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
  const said = (verb, template, slots) => ({verb, said: phrase(template, slots)});
  // `what` is the thing moved, held in the {what} place. `fixed` is wording that is part
  // of the sentence itself ("a private transfer"), so each language translates it whole.
  const act = (verb, what) => from ? said(verb, `{from} ${verb} {what}`, {from: who(from), what}) : null;
  const transfer = ({what = null, fixed = ''}, sent, moved = sent, how = '') => {
    const thing = fixed || '{what}', held = fixed ? {} : {what};
    if (from && from === to) return said(moved, `{from} ${moved} ${thing} to itself${how}`, {from: who(from), ...held});
    if (to && to === wallet) return said('received', `{to} received ${thing}${from ? ' from {from}' : ''}${how}`, {to: who(to), ...(from ? {from: address(from)} : null), ...held});
    if (from) return said(sent, `{from} ${sent} ${thing}${to ? ' to {to}' : ''}${how}`, {from: who(from), ...(to ? {to: address(to)} : null), ...held});
    return to ? said('received', `{to} received ${thing}${how}`, {to: address(to), ...held}) : null;
  };

  let told = null;
  switch (kind) {
    case 'native_transfer': case 'legacy_transfer': told = transfer({what: xrs()}, 'sent', 'moved'); break;
    case 'token_transfer': told = transfer({what: tokens(row, amountFor)}, 'transferred', 'moved'); break;
    case 'pq_transfer': {
      const amount = amountOf(row, true);
      told = amount ? transfer({what: amount}, 'sent', 'moved', ' in a post-quantum transfer') : transfer({fixed: 'a post-quantum transfer'}, 'made');
      break;
    }
    // A private transfer hides its amount, so none is ever stated.
    case 'zk_private_transfer': told = transfer({fixed: 'a private transfer'}, 'made'); break;
    case 'token_mint':
      told = to && to === wallet && from !== wallet
          ? said('received', `{to} received {what}${from ? ' created by {from}' : ''}`, {to: who(to), what: tokens(row, amountFor), ...(from ? {from: address(from)} : null)})
        : from ? said('created', `{from} created {what}${to && to !== from ? ' for {to}' : ''}`, {from: who(from), what: tokens(row, amountFor), ...(to && to !== from ? {to: address(to)} : null)})
        : to ? said('received', '{to} received {what}', {to: address(to), what: tokens(row, amountFor)}) : null;
      break;
    case 'token_burn': told = act('destroyed', tokens(row, amountFor)); break;
    case 'wrap_xrs': told = act('wrapped', xrs()); break;
    case 'unwrap_xrs': told = act('unwrapped', xrs()); break;
    case 'stake': told = act('staked', xrs()); break;
    case 'unstake': told = act('unstaked', xrs()); break;
    case 'contract_call': case 'contract_deploy': {
      const verb = kind === 'contract_call' ? 'used' : 'created';
      told = !from ? null : contract ? said(verb, `{from} ${verb} the contract {contract}`, {from: who(from), contract: {type: 'contract', value: contract}})
        : said(verb, `{from} ${verb} a contract`, {from: who(from)});
      break;
    }
    case 'attestation': told = from ? said('submitted', '{from} submitted an attestation', {from: who(from)}) : null; break;
  }
  if (told) {
    // "Native transfer +2": the row shows one action of a transaction that had more.
    const extra = typeof row.type === 'string' && row.type.length <= 80 ? /\+([1-9]\d{0,2})$/.exec(row.type) : null;
    // The closing note is its own part, so a view can render it on its own and every language can translate it whole.
    return extra ? {...told, note: {type: 'note', value: `, one of ${Number(extra[1]) + 1} actions in this transaction`}} : told;
  }
  // Unknown kind or too little to go on: say only who made it.
  const maker = id(row.signer) || from, involved = Boolean(wallet) && (to === wallet || from === wallet);
  if (maker) return said('made', maker !== wallet && involved ? '{from} made a transaction involving this wallet' : '{from} made a transaction', {from: who(maker)});
  return said('made', involved ? 'This wallet was part of a transaction' : 'A transaction was made');
}

/**
 * {verb, headline, parts} for one activity row. `wallet` is the wallet
 * being viewed, written as "This wallet". parts are {type: 'text'|'note'|'address'|'amount'|
 * 'contract'|'token', value} (an amount also carries {raw, native}, and a token amount its exact
 * `units` and `token`); joined with partText
 * they are the headline. Pass `t` (English in, the reader's language out) to have the parts
 * laid out in that language's own word order; text that came from a translation is marked
 * {translated: true}. Pass `amountFor(units, token)` (src/token-amounts.mjs tokenAmount with the token's
 * meta) to have a token amount written as whole tokens: the amount part then also carries `tokens`, the
 * object it returned, and stands alone ("transferred 12.5 MVMNT to …"). Never throws.
 */
export function describeActivity(row, options) {
  const translate = typeof options?.t === 'function' ? options.t : null;
  try {
    const told = compose(row && typeof row === 'object' ? row : {}, id(options?.wallet) || null,
      typeof options?.amountFor === 'function' ? options.amountFor : null);
    return sentence(told.verb, told.said, told.note || null, translate);
  } catch { return sentence('made', phrase('A transaction was made'), null, translate); }
}

/**
 * Every English text of a row's sentence that a language catalog can translate: its
 * template, the templates of the phrases inside it, fixed words such as "This wallet",
 * and the closing note. Language tooling reads the wording from here. Never throws.
 */
export function sentenceSources(row, options) {
  const found = new Set();
  const walk = value => {
    if (typeof value === 'string') { if (value.trim()) found.add(value); return; }
    if (!isPhrase(value)) return;
    found.add(value.template);
    for (const held of Object.values(value.slots || {})) walk(held);
  };
  try {
    const told = compose(row && typeof row === 'object' ? row : {}, id(options?.wallet) || null);
    walk(told.said);
    if (told.note) found.add(told.note.value);
  } catch { found.add('A transaction was made'); }
  return [...found];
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

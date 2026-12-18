// Read-only display for signed Launchpad buys, sells and their graduated pools.
// No amount in a call is an execution output. Resolve that separately by signature.
export const COIN_ID = /^[A-Za-z0-9_-]{1,116}$/;
export const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const U64 = (1n << 64n) - 1n;
const WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CHAIN = 'xeris-mainnet-v4';
function amount(value) {
  const digits = Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
  return typeof digits === 'string' && /^(0|[1-9]\d{0,19})$/.test(digits) && BigInt(digits) <= U64 ? digits : null;
}

// All protocol Launchpad assets and wrapped XRS have nine decimals.
export function tradeAmount(raw, symbol) {
  const digits = amount(raw);
  if (digits === null) return '—';
  const padded = digits.padStart(10,'0');
  const fraction = padded.slice(-9).replace(/0+$/,'');
  return padded.slice(0,-9).replace(/\B(?=(\d{3})+(?!\d))/g,',') + (fraction ? '.'+fraction : '') + ' ' + symbol;
}

function poolArgs(decoded) {
  if (decoded.args_json != null) return decoded.args_json;
  const encoded = decoded.args_base64;
  if (typeof encoded !== 'string' || encoded.length !== 24) return null;
  try {
    const raw = atob(encoded);
    if (raw.length !== 16 || btoa(raw) !== encoded) return null;
    const view = new DataView(Uint8Array.from(raw, c => c.charCodeAt(0)).buffer);
    return {amount:String(view.getBigUint64(0,true)), min_output:String(view.getBigUint64(8,true))};
  } catch { return null; }
}

export function tradeCall(decoded) {
  if (decoded?.type !== 'contract_call' || typeof decoded.contract_id !== 'string') return null;
  const {method,contract_id:contract} = decoded;
  const pool = method === 'swap_b_to_a' || method === 'swap_a_to_b';
  if (!pool && method !== 'buy_tokens' && method !== 'sell_tokens') return null;
  const id = pool ? /^lp_([A-Za-z0-9_-]{1,116})_xrs_pool$/.exec(contract)?.[1] : contract;
  if (!id || !COIN_ID.test(id)) return null;
  const buy = method === 'buy_tokens' || method === 'swap_b_to_a';
  const args = pool ? poolArgs(decoded) : decoded.args_json;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const input = amount(pool ? args.amount : buy ? args.xrs_amount : args.token_amount);
  const limit = pool ? 'min_output' : buy ? 'min_tokens_out' : 'min_xrs_out';
  const minimum = Object.hasOwn(args,limit) ? amount(args[limit]) : null;
  if (!input || input === '0' || (Object.hasOwn(args,limit) && minimum === null)) return null;
  return {id, token:'lp_'+id, contract, side:buy?'buy':'sell', src:pool?'pool':'curve', input, minimum};
}

export function liveContract(value) {
  const type = value?.tx_type?.replace?.(/^(sent|received):/,'');
  const details = value?.details;
  if (typeof type !== 'string' || !details || typeof details.method !== 'string' ||
      (type !== 'contract_call' && type !== 'contract_call:'+details.method) ||
      (value.to && value.to !== details.contract_id)) return null;
  const decoded = {type:'contract_call',contract_id:details.contract_id,method:details.method,args_json:details.args};
  return tradeCall(decoded) ? decoded : null;
}

export function tradeIdentity(tx, call) {
  const signer = tx?.signer || tx?.instructions?.[0]?.decoded?.from;
  if (!call || tx?.instructions?.length !== 1 || !Number.isSafeInteger(tx.slot) || tx.slot < 1 ||
      typeof signer !== 'string' || !WALLET.test(signer) || typeof tx.signature !== 'string' ||
      !SIGNATURE.test(tx.signature) || !['recorded','confirmed','included','finalized','unknown','success',null,undefined].includes(tx.status)) return null;
  return {...call, signer, slot:tx.slot, signature:tx.signature};
}

const label = (value,max) => typeof value === 'string' && value.trim() && value.length <= max &&
  !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value);

export function matchTrade(request, response) {
  const coin = response?.coin;
  if (!request || response?.chain_id !== CHAIN || coin?.id !== request.id || coin?.token_id !== request.token ||
      !label(coin.ticker,32) || !Array.isArray(response.data) || response.data.length !== 1) return null;
  const row = response.data[0];
  if (row?.sig !== request.signature || row.slot !== request.slot || row.trader !== request.signer ||
      row.src !== request.src || row.side !== request.side || typeof row.final !== 'boolean') return null;
  const xrs = amount(row.xrs_raw), tokens = amount(row.tokens_raw), fee = amount(row.fee_raw);
  if (!xrs || !tokens || xrs === '0' || tokens === '0' || fee === null || BigInt(fee) >= BigInt(xrs)) return null;
  const buy = request.side === 'buy';
  if ((buy ? xrs : tokens) !== request.input) return null;
  // Curve sales record gross wXRS. Pool sales record the pre-fee equivalent.
  // Both subtract the fee once. Buy fees are already inside the signed input.
  const output = buy ? tokens : String(BigInt(xrs)-BigInt(fee));
  if (request.minimum !== null && BigInt(output) < BigInt(request.minimum)) return null;
  return {ticker:coin.ticker, name:label(coin.name,256) ? coin.name : null, output, fee, final:row.final};
}

// Public configuration. No wallet, signer, secret, arbitrary endpoint, or fallback.
// The network a visitor lands on when the address names none.
export const DEFAULT_NETWORK = 'mainnet';
export const NETWORKS = Object.freeze({
  mainnet: Object.freeze({name: 'Mainnet Beta', origin: 'https://explorer-api.xerisweb.com', chainId: 'xeris-mainnet-v4', checkpointSlot: 27201,
    // The market feed runs on NYC and is published only through NYC's RPC host; Sydney has none.
    marketOrigin: 'https://mainnetrpc.xerisweb.com',
    checkpointHash: '0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3'}),
  testnet: Object.freeze({name: 'Testnet', origin: 'http://138.197.116.81:50008', checkpointSlot: 27201,
    checkpointHash: '04a25302888ed7988efe33b427d9409ab6ba8c144cb0993ed515e57bbbef7fc7'}),
});
export function selectedNetwork(url) {
  const values = new URL(url).searchParams.getAll('network');
  if (!values.length) return DEFAULT_NETWORK;
  if (values.length !== 1 || !Object.hasOwn(NETWORKS, values[0])) throw new Error('Unknown or ambiguous network');
  return values[0];
}
export function networkLink(input, network, base) {
  if (!Object.hasOwn(NETWORKS, network)) throw new Error('Unknown network');
  const url = new URL(input, base);
  if (url.origin !== new URL(base).origin) return url.href;
  url.searchParams.set('network', network);
  // A path such as "//other.example/x" would read as another host once returned
  // as a relative reference, so leading slashes collapse to one.
  return safePath(url.pathname) + url.search + url.hash;
}
/** The path with any run of leading slashes or backslashes reduced to a single "/". */
export function safePath(pathname) {
  return '/' + String(pathname ?? '').replace(/^[\\/]+/, '');
}
export function verifyCheckpoint(network, response) {
  const pinned = NETWORKS[network];
  if (!pinned || response?.success !== true || response?.data?.slot !== pinned.checkpointSlot ||
      response.data.hash !== pinned.checkpointHash) throw new Error('Network checkpoint mismatch; data display stopped');
  return true;
}
// Preserve unsafe raw integers instead of silently rounding financial/history data.
// Only JSON numeric tokens outside strings are transformed; JSON.parse still
// validates the full grammar. Display code may explicitly format rounded units.
export function parsePublicJSON(text) {
  if (typeof text !== 'string' || text.length > 4_194_304) throw new Error('Invalid public response size');
  let result = '', quoted = false, escaped = false;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (quoted) {
      result += c; i++;
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') { quoted = true; result += c; i++; }
    else if (c === '-' || /[0-9]/.test(c)) {
      const token = text.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)?.[0];
      if (!token) throw new Error('Invalid JSON number');
      const unsafe = /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token));
      if (!Number.isFinite(Number(token))) throw new Error('Nonfinite public number');
      result += unsafe ? JSON.stringify(token) : token; i += token.length;
    } else { result += c; i++; }
  }
  return JSON.parse(result);
}
export function rawUnits(value, decimals = 9, maximumFractionDigits = 9) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return '—';
  const raw = String(value);
  if (!/^(0|[1-9]\d*)$/.test(raw) || raw.length > 20 || BigInt(raw) > 18446744073709551615n ||
      !Number.isInteger(decimals) || decimals < 0 || decimals > 18 ||
      !Number.isInteger(maximumFractionDigits) || maximumFractionDigits < 0 || maximumFractionDigits > 18) return '—';
  const padded = raw.padStart(decimals + 1, '0');
  const whole = decimals ? padded.slice(0, -decimals) : padded;
  const fraction = decimals ? padded.slice(-decimals).slice(0, maximumFractionDigits).replace(/0+$/, '') : '';
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? '.' + fraction : '');
}

export function compactUSD(value, decimals = 6) {
  const raw = String(value);
  if (!/^(0|[1-9]\d*)$/.test(raw) || raw.length > 30 ||
      !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return '—';
  const amount = BigInt(raw), base = 10n ** BigInt(decimals);
  const units = [['T', 1_000_000_000_000n], ['B', 1_000_000_000n], ['M', 1_000_000n], ['K', 1_000n]];
  for (const [suffix, multiplier] of units) {
    const scale = base * multiplier;
    if (amount < scale) continue;
    const hundredths = (amount * 100n + scale / 2n) / scale;
    const whole = (hundredths / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const fraction = (hundredths % 100n).toString().padStart(2, '0').replace(/0+$/, '');
    return '$' + whole + (fraction ? '.' + fraction : '') + suffix;
  }
  const rounded = (amount + base / 2n) / base;
  return '$' + rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

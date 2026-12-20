// Decoration only. Names, amounts, links and trust labels remain independent
// of the artwork. A ticker is never an identifier, even for XRS.
export function launchId(id) {
  if (typeof id !== 'string' || !id.startsWith('lp_') || id.length > 67) return null;
  const key = id.slice(3);
  return /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]{10}$/.test(key) ? key : null;
}

function mark(h, kind, src) {
  // Keep the fallback beneath the image. A late response, a takedown and
  // an image decode error all leave the surrounding numbers exactly in place.
  return h('span', {key:'mark', 'aria-hidden':true, className:'asset-mark asset-'+kind+(kind === 'launch' ? '' : ' asset-circle')},
    src ? h('img', {key:src, alt:'', src, width:24, height:24, decoding:'async',
      loading:kind === 'launch' ? 'lazy' : 'eager', referrerPolicy:'no-referrer',
      onLoad:event=>{ event.currentTarget.dataset.ready = 'true'; },
      onError:event=>{ delete event.currentTarget.dataset.ready; }}) : null);
}

export function nativeMark(h) {
  return mark(h, 'xrs', '/logos/logodark.png');
}

export function tokenMark(h, network, id, hidden = false) {
  if (hidden || !id) return null;
  if (network === 'mainnet' || network === 'testnet') {
    if (id === 'xrs_native') return mark(h, 'wrapped', '/logos/logodark.png');
    if (id === 'xeris_usdc') return mark(h, 'usdc', '/logos/usdc.png');
  }
  const coin = network === 'mainnet' && launchId(id);
  return coin ? mark(h, 'launch', '/.netlify/functions/coin-icon?coin='+coin) : null;
}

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
      ...(kind === 'launch' ? {'data-thumbnail':src} : {}),
      onLoad:event=>{ event.currentTarget.dataset.ready = 'true'; watch(event.currentTarget); },
      onError:event=>{ delete event.currentTarget.dataset.ready; watch(event.currentTarget); }}) : null);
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

// One scheduler, regardless of how many transfers mention the same coin. A picture
// may be published after its token or be taken down while the page stays open.
// Refresh only visible artwork. Never reload the page, balances or market data.
const ICON = '/.netlify/functions/coin-icon?coin=';
const interval = 60000;
let timer, running = false;
const checked = new WeakMap();
function watch(img) {
  if (!img.dataset.thumbnail || !img.isConnected || running || timer) return;
  timer = setTimeout(refresh, interval);
}

export function visibleThumbnails(images, viewport, now) {
  const bySource = new Map();
  for (const img of images) {
    const src = img.dataset.thumbnail;
    if (!src?.startsWith(ICON) || !launchId('lp_'+src.slice(ICON.length))) continue;
    const box = img.getBoundingClientRect();
    if (box.bottom <= 0 || box.top >= viewport.innerHeight || box.right <= 0 ||
        box.left >= viewport.innerWidth || !box.width || !box.height) continue;
    const row = bySource.get(src) ?? {src, images:[], header:false, at:0};
    row.images.push(img);
    row.header ||= Boolean(img.closest('.record-tile'));
    row.at = Math.max(row.at,checked.get(img) ?? 0);
    bySource.set(src,row);
  }
  return [...bySource.values()].filter(row=>now-row.at >= interval)
    .sort((a,b)=>Number(b.header)-Number(a.header) || a.at-b.at).slice(0,3);
}

export async function refreshThumbnail({src,images}, get = fetch) {
  // A normal img assignment can indefinitely reuse the document's first
  // decoded resource. Re-read the fixed same-origin path with its short HTTP
  // cache lifetime, without generating a new CDN key for every viewer.
  if (!src?.startsWith(ICON) || !launchId('lp_'+src.slice(ICON.length))) return;
  const response = await get(src, {credentials:'omit',mode:'same-origin',redirect:'error',
    referrerPolicy:'no-referrer',signal:AbortSignal.timeout(7000)});
  let next = null;
  if (response.status === 200 && response.headers.get('content-type') === 'image/webp') {
    const raw = new Uint8Array(await response.arrayBuffer());
    if (!raw.length || raw.length > 65536) return;
    let binary = '';
    for (let at=0; at < raw.length; at+=4096) binary += String.fromCharCode(...raw.subarray(at,at+4096));
    next = 'data:image/webp;base64,' + btoa(binary);
  } else if (response.status !== 204) return;
  for (const img of images) {
    if (!img.isConnected || img.dataset.thumbnail !== src) continue;
    if (next === null) {
      delete img.dataset.ready;
      img.removeAttribute('src');
    } else if (img.getAttribute('src') !== next) img.setAttribute('src',next);
  }
}

async function refresh() {
  timer = null;
  const images = document.querySelectorAll('.asset-launch img[data-thumbnail]');
  if (!images.length) return;
  running = true;
  try {
    if (!document.hidden) {
      const now = Date.now(), batch = visibleThumbnails(images, window, now);
      for (const {images:group} of batch) for (const img of group) checked.set(img,now);
      await Promise.allSettled(batch.map(row=>refreshThumbnail(row)));
    }
  } finally {
    running = false;
    const current = document.querySelector('.asset-launch img[data-thumbnail]');
    if (current) watch(current);
  }
}

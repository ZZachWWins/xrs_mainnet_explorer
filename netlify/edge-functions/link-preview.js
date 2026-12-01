// Writes the title and description of each page into the head of the page the site
// serves, so a shared link shows what it points to. Declared in netlify.toml for the
// page addresses only. The logic lives in src/link-preview.mjs; this wrapper only decides
// when it is safe to use it. Whatever goes wrong, the visitor gets the page the site
// would have served anyway: an address that does not validate is left alone before the
// page is even fetched, and any error, any answer that is not a 200 HTML page and any page
// over the size limit is passed on exactly as it came. No cookie is set and no caching or
// security header is changed.
//
// Only a chat app's or social network's preview fetcher (isPreviewAgent) on a Mainnet token
// or pool page causes a read: the node's answer through the site's own proxy, the same
// address the token page reads, so the CDN copy is shared. It starts beside the page fetch
// and has one deadline from the request; past it, or on any doubt, the plain card stands.
// Every other request, a visitor's above all, takes exactly the path it always took.
// The Xeris list is the built one, with the owner's checked and hidden tokens.
import {previewFor, rewriteHead, MAX_PAGE_BYTES, SITE_ORIGIN, isPreviewAgent, listedPreview, namedPreviewResult, observedAtOf, parseAnswer,
  previewTarget, PREVIEW_DEADLINE_MS, PREVIEW_IN_FLIGHT, PREVIEW_MAX_BYTES, PREVIEW_MEMO} from '../../src/link-preview.mjs';
import * as builtList from '../../dist/verified-tokens.mjs';

/** The text, or null when it is larger than limit bytes or not UTF-8. Reads a copy, so the original stays readable. */
async function smallText(response, limit) {
  const declared = response.headers.get('content-length');
  if (declared !== null && !(/^\d{1,12}$/.test(declared) && Number(declared) <= limit)) return null;
  const reader = response.clone().body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return null;
      chunks.push(value);
    }
  } finally { reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder('utf-8', {fatal: true}).decode(bytes); } catch { return null; }
}

/**
 * The request as it should reach the site. Some crawlers (Facebook's among them) ask for
 * only the first part of a page with a Range header, and the answer would be a 206 that is
 * passed on without the preview; the page is small, so the whole of it is asked for instead.
 */
function wholePage(request) {
  if (!request.headers.has('range') && !request.headers.has('if-range')) return request;
  const headers = new Headers(request.headers);
  headers.delete('range');
  headers.delete('if-range');
  return new Request(request, {headers});
}

export function createLinkPreview({maxBytes = MAX_PAGE_BYTES, list = builtList, fetchImpl = fetch, now = Date.now, deadlineMs = PREVIEW_DEADLINE_MS} = {}) {
  // Finished cards by page, oldest first, and the reads in flight in this isolate.
  const memo = new Map();
  let inFlight = 0;

  /**
   * The only read: one public Mainnet answer through the site's proxy, never through an origin
   * taken from the request. {value, observedAt}, or a throw for anything but a 200 JSON answer
   * from Mainnet within the size limit, in UTF-8, that is a plain object not saying it failed.
   */
  async function readThroughSite(path, {signal}) {
    if (inFlight >= PREVIEW_IN_FLIGHT) throw new Error('Too many preview reads at once');
    inFlight++;
    try {
      const response = await fetchImpl(SITE_ORIGIN + '/networks/mainnet' + path,
        {method: 'GET', signal, redirect: 'error', credentials: 'omit', headers: {Accept: 'application/json'}});
      if (response.status !== 200 || !/^application\/json(\s*;|$)/i.test(response.headers.get('content-type') || '') ||
          response.headers.get('x-xeris-network') !== 'mainnet') throw new Error('Not a Mainnet answer');
      const text = await smallText(response, PREVIEW_MAX_BYTES);
      if (text === null) throw new Error('Answer too large or not UTF-8');
      return {value: parseAnswer(text), observedAt: observedAtOf(response.headers.get('x-xeris-observed-at'))};
    } finally { inFlight--; }
  }

  const remember = (key, preview) => {
    memo.delete(key);
    memo.set(key, {preview, at: now()});
    while (memo.size > PREVIEW_MEMO.entries) memo.delete(memo.keys().next().value);
  };

  /** The card a preview fetcher gets, as {card: Promise<preview|null>, stop}; started before the page is fetched. */
  function startNamed(url) {
    const listed = listedPreview(url, {list}), target = previewTarget(url, {list}), idle = {card: Promise.resolve(listed), stop() {}};
    if (!target) return idle;
    const kept = memo.get(target.key);
    if (kept && now() - kept.at < PREVIEW_MEMO.ms) return {card: Promise.resolve(kept.preview ?? listed), stop() {}};
    if (kept) memo.delete(target.key);
    if (inFlight >= PREVIEW_IN_FLIGHT) return idle;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), deadlineMs);
    const card = namedPreviewResult(url, {list, read: readThroughSite, signal: controller.signal, now})
      .then(({preview, keep}) => { if (keep) remember(target.key, preview); return preview ?? listed; }, () => listed)
      .finally(() => clearTimeout(timer));
    return {card, stop() { clearTimeout(timer); controller.abort(); }};
  }

  return async function linkPreview(request, context) {
    let preview = null;
    try { preview = request.method === 'GET' ? previewFor(request.url) : null; } catch { preview = null; }
    // Returning nothing hands the request on to the site untouched.
    if (!preview) return;
    let named = null;
    try { named = isPreviewAgent(request.headers.get('user-agent')) ? startNamed(request.url) : null; } catch { named = null; }
    let response;
    // If the site's own answer cannot be fetched here, the request is handed back to the site.
    try { response = await context.next(wholePage(request)); } catch { named?.stop(); return; }
    try {
      const type = response.headers.get('content-type') || '';
      const encoding = (response.headers.get('content-encoding') || 'identity').toLowerCase();
      if (response.status !== 200 || !/^text\/html(\s*;|$)/i.test(type) || encoding !== 'identity' || response.bodyUsed) { named?.stop(); return response; }
      const html = await smallText(response, maxBytes);
      if (html === null) { named?.stop(); return response; }
      // The card settles by the deadline at the latest.
      const card = named ? await named.card.catch(() => null) : null;
      const written = rewriteHead(html, card ?? preview, request.url);
      if (written === html) return response;
      const headers = new Headers(response.headers);
      // The body changed length; the platform sets the new one.
      headers.delete('content-length');
      return new Response(written, {status: response.status, statusText: response.statusText, headers});
    } catch {
      named?.stop();
      return response;
    }
  };
}

export default createLinkPreview();

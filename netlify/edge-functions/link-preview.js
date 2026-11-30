// Writes the title and description of each page into the head of the page the site
// serves, so a shared link shows what it points to. Declared in netlify.toml for the
// page addresses only. The logic lives in src/link-preview.mjs; this wrapper only decides
// when it is safe to use it. Whatever goes wrong, the visitor gets the page the site
// would have served anyway: an address that does not validate is left alone before the
// page is even fetched, and any error, any answer that is not a 200 HTML page and any page
// over the size limit is passed on exactly as it came. Nothing is read from the node or the
// archive, no cookie is set and no caching or security header is changed.
import {previewFor, rewriteHead, MAX_PAGE_BYTES} from '../../src/link-preview.mjs';

/** The page's text, or null when it is larger than limit bytes or not UTF-8. Reads a copy, so the original stays readable. */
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

export function createLinkPreview({maxBytes = MAX_PAGE_BYTES} = {}) {
  return async function linkPreview(request, context) {
    let preview = null;
    try { preview = request.method === 'GET' ? previewFor(request.url) : null; } catch { preview = null; }
    // Returning nothing hands the request on to the site untouched.
    if (!preview) return;
    let response;
    // If the site's own answer cannot be fetched here, the request is handed back to the site.
    try { response = await context.next(wholePage(request)); } catch { return; }
    try {
      const type = response.headers.get('content-type') || '';
      const encoding = (response.headers.get('content-encoding') || 'identity').toLowerCase();
      if (response.status !== 200 || !/^text\/html(\s*;|$)/i.test(type) || encoding !== 'identity' || response.bodyUsed) return response;
      const html = await smallText(response, maxBytes);
      if (html === null) return response;
      const written = rewriteHead(html, preview, request.url);
      if (written === html) return response;
      const headers = new Headers(response.headers);
      // The body changed length; the platform sets the new one.
      headers.delete('content-length');
      return new Response(written, {status: response.status, statusText: response.statusText, headers});
    } catch {
      return response;
    }
  };
}

export default createLinkPreview();

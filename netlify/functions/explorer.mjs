import {proxyResponse, edgeCacheOn} from '../../src/proxy.mjs';
// Setting XERIS_EDGE_CACHE=off in the site's environment variables stops the CDN from
// sharing any answer; the next deploy picks the change up.
export default request => proxyResponse(request, {edgeCache: edgeCacheOn(globalThis.process?.env?.XERIS_EDGE_CACHE)});

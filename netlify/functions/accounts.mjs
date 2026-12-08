// The shared list of every Mainnet wallet for the Wallets page and the watchlist, at
// /.netlify/functions/accounts (the Function's own address, like rates and history; no redirect).
// Everything it does is in src/accounts-snapshot.mjs: fixed public sources, read-only, one refresh
// at a time, every Blobs call and upstream read inside the invocation's time budget, and one log
// line per refresh. Setting XERIS_EDGE_CACHE=off in the site's environment stops the CDN from
// sharing its answers, as for the explorer proxy.
import {createAccountsSnapshotHandler, ACCOUNTS_STORE} from '../../src/accounts-snapshot.mjs';
import {edgeCacheOn} from '../../src/proxy.mjs';

export default createAccountsSnapshotHandler({
  // The platform supplies this site's credentials; no token or site option is passed. The fetch is
  // the handler's own, bounded per call and ended with the invocation (archive-publisher does the same).
  getStore: async ({fetch}) => (await import('@netlify/blobs')).getStore({name: ACCOUNTS_STORE, consistency: 'strong', fetch}),
  edgeCache: edgeCacheOn(globalThis.process?.env?.XERIS_EDGE_CACHE),
});

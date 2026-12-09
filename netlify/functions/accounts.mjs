// The shared list of every Mainnet wallet for the Wallets page and the watchlist, at
// /.netlify/functions/accounts (the Function's own address, like rates and history; no redirect).
// Everything it does is in src/accounts-snapshot.mjs: fixed public sources, read-only, one refresh
// at a time, every Blobs call and upstream read inside the invocation's time budget, and one log
// line per refresh. Setting XERIS_EDGE_CACHE=off in the site's environment stops the CDN from
// sharing its answers, as for the explorer proxy.
import {createAccountsSnapshotHandler, accountsStoreScope, openAccountsStore} from '../../src/accounts-snapshot.mjs';
import {edgeCacheOn} from '../../src/proxy.mjs';

export default createAccountsSnapshotHandler({
  // The platform supplies this site's credentials; no token or site option is passed. The fetch is
  // the handler's own, bounded per call and ended with the invocation (archive-publisher does the same).
  // Production opens the site's own store, any other deploy a store of its own (openAccountsStore).
  getStore: input => openAccountsStore(input),
  // Each refresh's log line names the store ("store":"site" or "deploy"), so a deploy's logs show which one it used,
  // and a deploy's own store has the smaller hourly cap (deployHourlyRequestCap).
  storeScope: context => accountsStoreScope(context, globalThis.process?.env?.CONTEXT),
  edgeCache: edgeCacheOn(globalThis.process?.env?.XERIS_EDGE_CACHE),
});

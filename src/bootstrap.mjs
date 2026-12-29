// Page startup. This file has no static imports: it starts as soon as it arrives,
// binds the network buttons, and then loads the rest of the explorer with a
// deadline, so a failed or stalled request always ends in the page or in a short
// message with a working Refresh button. index.html preloads the same modules.
const CORE_DEADLINE_MS = 20_000;
const BUNDLE_DEADLINE_MS = 30_000;
// The bundle waits at most this long for the optional layer; a later module still
// upgrades the views (see experience.mjs).
const EXPERIENCE_WAIT_MS = 300, LANGUAGE_WAIT_MS = 1500;
// A page waits at most this long, from asking, for the archive to name its tokens (gate, module and read together), then asks the node.
const ARCHIVE_META_WAIT_MS = 2500;
// The network buttons work before any other module has loaded, so the two names
// are known here too (network.mjs holds their details).
const NETWORK_NAMES = Object.freeze(['mainnet', 'testnet']);
// The startup heading names the view from this fixed list; the address bar is never echoed.
const VIEW_NAMES = Object.freeze({'': 'blocks', block: 'block', tx: 'transaction', transactions: 'transactions', account: 'account',
  balances: 'balances', tokens: 'tokens', token: 'token', contracts: 'contracts', contract: 'contract', pools: 'pools',
  validators: 'validators', validator: 'validator', watchlist: 'the watchlist', stats: 'statistics', history: 'the archive'});
const CORE = Object.freeze(['./network.mjs', './explorer-api.mjs', './view-loaders.mjs', './navigation.mjs', './history-client.mjs',
  './history-views.mjs', './chain-time.mjs', './experience.mjs', './connection-recovery.mjs']);

/** A path that cannot be read as another host: "//x" and "/\x" collapse to "/x". */
export const safePath = pathname => '/' + String(pathname ?? '').replace(/^[\\/]+/, '');

/** The same page on another network, as a same-origin path. */
export function switchLink(href, network) {
  if (!NETWORK_NAMES.includes(network)) throw new Error('Unknown network');
  const url = new URL(href);
  url.searchParams.set('network', network);
  return safePath(url.pathname) + url.search + url.hash;
}

export function startupViewName(pathname) {
  const segment = String(pathname ?? '/').split('/')[1] ?? '';
  return Object.hasOwn(VIEW_NAMES, segment) ? VIEW_NAMES[segment] : null;
}

export function withDeadline(promise, ms, {setTimeout: wait = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout} = {}) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = wait(() => reject(Object.assign(new Error('Timed out'), {code: 'TIMEOUT'})), ms); });
  return Promise.race([promise, deadline]).finally(() => cancel(timer));
}

/** The message shown when the explorer itself cannot be loaded. Refresh reloads the page. */
export function showStartupFailure({document, location}) {
  const root = document.getElementById('root'), startup = document.getElementById('startup-loader');
  const panel = document.createElement('main'); panel.className = 'connection-panel'; panel.id = 'explorer-content'; panel.tabIndex = -1;
  const heading = document.createElement('h1'); heading.textContent = 'The explorer could not be loaded';
  const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Refresh';
  button.addEventListener('click', () => location.reload());
  panel.append(heading, button);
  // The loader that held the polite status is about to go: the failure is announced, and the keyboard lands on it.
  panel.setAttribute('role', 'alert');
  const lost = !document.activeElement || document.activeElement === document.body || document.activeElement === startup;
  root.replaceChildren(panel); root.setAttribute('aria-busy', 'false');
  if (startup) startup.hidden = true;
  const skip = document.getElementById('skip-to-content');
  if (skip) skip.href = '#explorer-content';
  if (lost) try { panel.focus({preventScroll: true}); } catch { /* focus is a nicety */ }
  return panel;
}

/**
 * Whether the page will be read in English: the language the reader chose here, else the
 * browser's. Anything unreadable counts as English, which needs no catalog.
 */
export function readsEnglish({storage = null, navigator = null} = {}) {
  try {
    const chosen = storage?.getItem?.('xeris:explorer:language');
    const wanted = typeof chosen === 'string' && chosen ? chosen : navigator?.languages?.[0] || navigator?.language || 'en';
    return /^en(?:-|$)/i.test(String(wanted));
  } catch { return true; }
}

// The Network page's own modules (its charts and live figures) are fetched only when the
// page is opened, so no other page waits for them.
const NETWORK_PAGE_WAIT_MS = 10_000;
/**
 * Pages kept as modules of their own, each fetched the first time one of its addresses is opened.
 * `create(React, tools)` returns the page component, which is told which of its views to draw
 * (`view`) and the compiled view to fall back to (`Fallback`).
 */
export const PAGE_MODULES = Object.freeze({
  // Tokens, one token, pools, contracts and one contract.
  XerisExplorerMarket: Object.freeze({module: './market-views.mjs', create: 'createMarketViews'}),
  // The validators list and one validator.
  XerisExplorerValidators: Object.freeze({module: './validator-views.mjs', create: 'createValidatorViews'}),
  // The wallets list and the reader's own watchlist.
  XerisExplorerWallets: Object.freeze({module: './wallets-views.mjs', create: 'createWalletsViews'}),
});

/**
 * A route whose page arrives later. `load()` resolves to the page component. Until then a
 * short loading line is shown; if loading fails, or the page throws while it renders, the
 * route shows `Fallback` (the compiled view) instead, so the explorer keeps working. A failed
 * load is not final: that visit to the page keeps the compiled view, and the next one tries again.
 */
export function lazyRoute(React, load, {loading = 'Loading the network page…', className = 'network'} = {}) {
  const h = React.createElement;
  let page = null, pending = null;
  // Resolves to whether the page is there. After a failure nothing is remembered, so the next call loads afresh.
  const begin = () => pending ??= Promise.resolve().then(load).then(
    Page => { if (typeof Page === 'function') { page = Page; return true; } pending = null; return false; },
    () => { pending = null; return false; });
  const Base = typeof React.Component === 'function' ? React.Component : null;
  // Catches a throw anywhere in the page and shows the compiled view in its place.
  const Guard = Base ? class NetworkGuard extends Base {
    constructor(props) { super(props); this.state = {failed: false}; }
    static getDerivedStateFromError() { return {failed: true}; }
    componentDidCatch() { /* the compiled view takes over */ }
    render() { return this.state.failed ? (this.props.Fallback ? h(this.props.Fallback) : null) : this.props.children; }
  } : null;
  function Route(props) {
    // What this visit ended up with: the compiled view once its own load failed, whatever a later load does.
    const [failed, setFailed] = React.useState(false);
    const [, repaint] = React.useState(0);
    React.useEffect(() => {
      if (page) return undefined;
      let alive = true;
      begin().then(arrived => { if (!alive) return; if (!arrived) setFailed(true); repaint(value => value + 1); });
      return () => { alive = false; };
    }, []);
    const Fallback = props?.Fallback ?? null;
    if (failed) return Fallback ? h(Fallback) : null;
    if (!page) return h('main', {className, 'aria-busy': 'true'},
      h('div', {className: 'view-loading', role: 'status'}, h('span', {className: 'loading-circle', 'aria-hidden': 'true'}), h('span', null, loading)));
    return Guard ? h(Guard, {Fallback}, h(page, props)) : h(page, props);
  }
  Route.preload = begin;
  Route.Guard = Guard;
  return Route;
}

export async function startExplorer(env = {}) {
  const window = env.window ?? globalThis.window;
  const {document = window.document, location = window.location, history = window.history,
    importModule = specifier => import(specifier), experienceImport, fetchImpl, storage,
    setTimeout = window.setTimeout.bind(window), clearTimeout = window.clearTimeout.bind(window),
    setInterval = window.setInterval.bind(window), clearInterval = window.clearInterval.bind(window),
    MutationObserver = window.MutationObserver, navigator = window.navigator ?? globalThis.navigator} = env;
  // Tells the classic startup guard in index.html that this module is running.
  window.XerisExplorerStarted = true;
  // Before anything reads the address: "//host/x" must never be handed back as a link.
  if (/^[\\/]{2}/.test(location.pathname)) {
    try { history.replaceState(history.state, '', safePath(location.pathname) + location.search + location.hash); }
    catch { /* The page still starts; every link below is built with safePath. */ }
  }
  const selector = document.getElementById('network-selector');
  const choices = selector ? [...selector.querySelectorAll('button[data-network]')] : [];
  for (const button of choices) button.addEventListener('click', () => {
    const next = button.dataset.network;
    if (next === document.documentElement.dataset.network) return;
    if (NETWORK_NAMES.includes(next)) location.assign(switchLink(location.href, next));
  });
  const timers = {setTimeout, clearTimeout};
  let modules;
  try { modules = await withDeadline(Promise.all(CORE.map(specifier => importModule(specifier))), CORE_DEADLINE_MS, timers); }
  catch { showStartupFailure({document, location}); return; }
  try { run(modules); }
  catch { showStartupFailure({document, location}); }

  function run([{NETWORKS, selectedNetwork, networkLink, rawUnits, compactUSD}, {createExplorerAPI}, views, {createNavigation},
    {createHistoryClient, tokenRoutesWithin}, {createHistoryViews}, {createBlockTimes}, {startExperience, fallbackKit}, {createConnectionRecovery, createFreshnessState}]) {
const status = document.getElementById('network-status');
const freshness = document.getElementById('network-freshness');
const notice = document.getElementById('data-notice');
const startup = document.getElementById('startup-loader');
const root = document.getElementById('root');
const skipLink = document.getElementById('skip-to-content');
const finishStartup = () => {
  // Focus that was on the loader, or was lost when a panel it sat in was replaced, goes to the new content.
  // A reader who has not focused anything is left alone: the page must not take focus on an ordinary load.
  const active = document.activeElement;
  const nowhere = !active || active === document.body || active.isConnected === false;
  const restoreFocus = active === startup || (nowhere && focusHeld);
  startup.hidden = true; root.setAttribute('aria-busy', 'false');
  const content = document.getElementById('explorer-content');
  if (content) {
    skipLink.href = '#explorer-content';
    if (restoreFocus) content.focus({preventScroll:true});
  }
};
// Whether the reader's focus last sat on the loader or inside the page area, which start-up may replace.
let focusHeld = false;
document.addEventListener('focusin', event => { focusHeld = event.target === startup || root.contains(event.target); }, true);
let retryTimer, freshnessRetryTimer;
let healthTimer, healthStartedAt, lastVerifiedAt, healthState = 'verifying', network, statusOverride = null, paintedStatus = null;
const duration = milliseconds => {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
};
const age = milliseconds => milliseconds < 60_000 ? `${Math.max(0, Math.floor(milliseconds / 1000))}s ago`
  : milliseconds < 3_600_000 ? `${Math.floor(milliseconds / 60_000)}m ago` : `${Math.floor(milliseconds / 3_600_000)}h ago`;
const STATUS_WORDS = {live: 'Live', delayed: 'Updating', unavailable: 'Verification required'};
const paintHealth = () => {
  // One place writes the status beside the network name, so it always matches the health shown next to it.
  const word = statusOverride ?? STATUS_WORDS[healthState];
  // Written only on a change, so a translated label is not reset every second.
  if (network && word && `${network}:${word}` !== paintedStatus) { paintedStatus = `${network}:${word}`; status.textContent = `${NETWORKS[network].name} · ${word}`; }
  if (!freshness) return;
  // The status label already says "Updating". Its companion gives the age.
  freshness.textContent = healthState === 'delayed' && lastVerifiedAt
    ? `Last verified ${age(Date.now() - lastVerifiedAt)}`
    : lastVerifiedAt ? `Updated ${age(Date.now() - lastVerifiedAt)}` : '';
};
const setHealth = (state, observedAtMs = lastVerifiedAt) => {
  healthState = state;
  if (!healthStartedAt) healthStartedAt = Date.now();
  // While live, the line only moves forward: an answer the CDN shared a little longer can
  // arrive after a fresher one and must not make the page look older than it is.
  if (Number.isSafeInteger(observedAtMs) && observedAtMs > 0 && observedAtMs <= Date.now())
    lastVerifiedAt = state === 'live' ? Math.max(lastVerifiedAt || 0, observedAtMs) : observedAtMs;
  document.documentElement.dataset.freshness = state;
  if (!healthTimer) healthTimer = setInterval(paintHealth, 1000);
  paintHealth();
};
try { network = selectedNetwork(location.href); }
catch {
  // No network is in use, so neither button is shown as chosen.
  for (const button of choices) button.setAttribute('aria-pressed', 'false');
  status.textContent = 'Choose a valid network to continue.';
  const panel = document.createElement('main'); panel.id = 'explorer-content'; panel.tabIndex = -1; panel.className = 'connection-panel';
  panel.textContent = 'This link specifies an unknown network.'; root.replaceChildren(panel); finishStartup();
}

if (network) {
  for (const button of choices) button.setAttribute('aria-pressed', String(button.dataset.network === network));
  document.documentElement.dataset.network = network;
  document.title = `Xeris ${NETWORKS[network].name} Explorer`;
  document.getElementById('loading-title').textContent = `Connecting to ${NETWORKS[network].name}…`;
  document.getElementById('loading-detail').textContent = 'Preparing the latest verified data.';
  let explorerMounted = false, archiveMounted = false, connectionEpoch = 0, mountPromise, recovery, fallbackPanel = null, claimedBoot = null;
  const freshnessState = createFreshnessState();
  const checkpointPath = network === 'mainnet' ? '/identity/checkpoint'
    : `/v2/block/slot/${NETWORKS[network].checkpointSlot}`;
  const context = () => location.pathname + location.search;
  // Health from what the views last read: live unless a displayed path is stale.
  const settleHealth = (liveAt = lastVerifiedAt || Date.now()) => {
    const summary = freshnessState.snapshot();
    setHealth(summary.state === 'stale' ? 'delayed' : 'live', summary.state === 'stale' ? summary.observedAtMs : liveAt);
  };
  const showError = (message, startedAt = context(), error) => {
    if (startedAt !== context()) return;
    clearTimeout(retryTimer);
    if (error?.retryable) setHealth('delayed');
    if (error?.retryable && (explorerMounted || mountPromise)) {
      notice.hidden = true; notice.replaceChildren(); delete notice.dataset.transient;
      void recovery?.retry();
      return;
    }
    notice.hidden = false; notice.replaceChildren();
    notice.dataset.transient = 'true';
    const text = document.createElement('span');
    text.textContent = error?.code === 'UNSUPPORTED_ENDPOINT' ? `This view is not provided on ${NETWORKS[network].name}.` :
      error?.code === 'RATE_LIMITED' ? 'Updates are taking longer than usual.' : message;
    notice.append(text);
    if (error?.code !== 'UNSUPPORTED_ENDPOINT' && !(error?.retryable && (explorerMounted || mountPromise))) {
      const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Refresh';
      retry.onclick = () => location.reload();
      if (error?.retryAfterMs > 0) { retry.disabled = true; retry.textContent = 'Refreshing soon';
        retryTimer = setTimeout(() => { retry.disabled = false; retry.textContent = 'Refresh'; }, error.retryAfterMs); }
      notice.append(retry);
    }
    if (error?.retryable && (explorerMounted || mountPromise)) void recovery?.retry();
  };
  const showNotice = (message, startedAt) => { if (startedAt === context()) { notice.hidden = false; delete notice.dataset.transient; notice.textContent = message; } };
  // Name-tag reads are a nicety: while one is in flight, a cached answer for its
  // path does not mark the page as updating or start the 5-second retry.
  const quietReads = new Map();
  const isQuiet = path => [...quietReads.keys()].some(prefix => typeof path === 'string' && path.startsWith(prefix) && quietReads.get(prefix) > 0);
  const quietly = (prefix, read) => {
    quietReads.set(prefix, (quietReads.get(prefix) || 0) + 1);
    return Promise.resolve().then(read).finally(() => quietReads.set(prefix, quietReads.get(prefix) - 1));
  };
  const onFreshness = ({state, observedAtMs, path, retryAfterMs = 0}) => {
    if (state === 'stale' && isQuiet(path)) return;
    const summary = freshnessState.update({state, observedAtMs, path});
    setHealth(summary.state === 'stale' ? 'delayed' : 'live', summary.observedAtMs);
    clearTimeout(freshnessRetryTimer);
    if (summary.state === 'stale') freshnessRetryTimer = setTimeout(() => { void recovery?.retry(); }, Math.max(5000, retryAfterMs));
    else if (notice.dataset.transient === 'true') { notice.hidden = true; notice.replaceChildren(); delete notice.dataset.transient; }
  };
  const io = {...(fetchImpl ? {fetchImpl} : {}), ...(storage !== undefined ? {cacheStorage: storage} : {})};
  const historyClient = createHistoryClient(network, io);
  // Every page's api.tokenMeta() asks the archive first: one read names every token on a page (src/token-amounts.mjs
  // archiveMetaRoute). It is asked only once it has said it serves token routes; until then, on Testnet, and whenever it
  // cannot answer in time, the node answers exactly as before. The module holding the seam loads only after that answer,
  // so nothing at start-up waits for it and a page before the archive's redeploy loads nothing new.
  // The gate: known at once (tokenRoutesKnown), or waited for at most TOKEN_GATE_WAIT_MS; when it is later, this page's
  // names come from the node and a later page uses the archive. explorer-api applies it to every caller's own archive seam too.
  const archiveGate = () => network === 'mainnet' && typeof tokenRoutesWithin === 'function'
    ? tokenRoutesWithin(historyClient, undefined, {setTimer: setTimeout, clearTimer: clearTimeout}) : false;
  let metaRoute = null;
  // One deadline covers the whole ask (the gate, the seam's module and the names read), so a page hands its tokens to
  // the node at most ARCHIVE_META_WAIT_MS after asking. The module keeps its own deadline too, so a stalled load is retried.
  const archiveMeta = async ids => {
    if (network !== 'mainnet') return null;
    const ask = async () => {
      if (await archiveGate() !== true) return null;
      const route = await (metaRoute ??= withDeadline(Promise.resolve().then(() => importModule('./token-amounts.mjs')), ARCHIVE_META_WAIT_MS, timers)
        .then(module => module.archiveMetaRoute(historyClient, {setTimer: setTimeout, clearTimer: clearTimeout}))
        .catch(error => { metaRoute = null; throw error; }));
      return typeof route === 'function' ? await route(ids) : null;
    };
    try { return await withDeadline(Promise.resolve().then(ask), ARCHIVE_META_WAIT_MS, timers); } catch { return null; }
  };
  const api = createExplorerAPI(network, {...io, onError: showError, onNotice: showNotice, onFreshness, getContext: context, archiveMeta, archiveGate});
  window.XerisExplorerAPI = api;
  window.XerisExplorerFormat = rawUnits;
  // A whole number in the reader's writing once the number writer is there; English grouping until then.
  const count = value => { try { const numbers = window.XerisExplorerNumbers; return numbers?.localCount ? numbers.localCount(value) : value.toLocaleString('en-US'); } catch { return String(value); } };
  window.XerisExplorerUSD = compactUSD;
  window.XerisExplorerViews = views;
  window.XerisExplorerNavigation = (...args) => createNavigation(...args, {network});
  const mountArchiveFallback = async (error, epoch) => {
    // The archive stands in for a delayed live node, not for an interface that failed to load.
    if (network !== 'mainnet' || error?.retryable !== true || error?.code === 'UI_LOAD_ERROR') return false;
    const ready = await historyClient.readiness();
    if (!ready.ready || epoch !== connectionEpoch || explorerMounted) return false;
    const [blocksResult, transactionsResult] = await Promise.allSettled([
      historyClient.page('blocks'), historyClient.page('transactions'),
    ]);
    if (epoch !== connectionEpoch || explorerMounted) return false;
    const coverage = ready.coverage, observedAtMs = Number.isSafeInteger(coverage?.snapshot_tip_timestamp_ms)
      ? coverage.snapshot_tip_timestamp_ms : Number.isSafeInteger(coverage?.snapshot_age_ms) ? Date.now() - coverage.snapshot_age_ms : null;
    const panel = document.createElement('main'); panel.id = 'explorer-content'; panel.tabIndex = -1; panel.className = 'archive-fallback';
    const eyebrow = document.createElement('p'); eyebrow.className = 'archive-eyebrow'; eyebrow.textContent = 'VERIFIED MAINNET SNAPSHOT';
    const heading = document.createElement('h1'); heading.textContent = 'Explorer data is catching up';
    const explanation = document.createElement('p'); explanation.textContent = 'Live node updates are temporarily delayed. The most recent integrity-checked archive remains available while reconnection continues.';
    const summary = document.createElement('dl'); summary.className = 'archive-summary';
    for (const [label, value] of [['Verified through', coverage?.tip?.slot ? `Block ${count(coverage.tip.slot)}` : '—'],
      ['Indexed blocks', Number.isSafeInteger(coverage?.counts?.blocks) ? count(coverage.counts.blocks) : '—'],
      ['Indexed transactions', Number.isSafeInteger(coverage?.counts?.transactions) ? count(coverage.counts.transactions) : '—']]) {
      const item = document.createElement('div'), term = document.createElement('dt'), detail = document.createElement('dd');
      term.textContent = label; detail.textContent = value; item.append(term, detail); summary.append(item);
    }
    const links = document.createElement('nav'); links.className = 'archive-links'; links.setAttribute('aria-label', 'Verified archive');
    for (const [label, href] of [['Browse verified blocks', '/history/blocks'], ['Browse verified transactions', '/history/transactions']]) {
      const link = document.createElement('a'); link.textContent = label; link.href = networkLink(href, network, location.href); links.append(link);
    }
    panel.append(eyebrow, heading, explanation, summary, links);
    const recent = blocksResult.status === 'fulfilled' ? blocksResult.value.data.slice(0, 5) : [];
    if (recent.length) {
      const section = document.createElement('section'), title = document.createElement('h2'), list = document.createElement('ol');
      title.textContent = 'Last verified blocks'; list.className = 'archive-blocks';
      for (const block of recent) { const item = document.createElement('li'), link = document.createElement('a'), held = document.createElement('span');
        link.href = networkLink(`/history/block/${block.slot}`, network, location.href); link.textContent = `Block ${count(block.slot)}`;
        held.textContent = `${count(block.transaction_count)} transactions`; item.append(link, held); list.append(item); }
      section.append(title, list); panel.append(section);
    }
    archiveMounted = true; connectionPanel = connectionButton = connectionMessage = null; fallbackPanel = panel;
    statusOverride = 'Data delayed'; setHealth('delayed', observedAtMs);
    notice.hidden = false; notice.dataset.transient = 'true'; notice.textContent = 'Showing the last verified Mainnet snapshot. Live updates will resume automatically.';
    root.replaceChildren(panel); finishStartup();
    return true;
  };
  // One slot -> time cache for every view. The archive holds every block; the live
  // node answers for blocks newer than the archive tip. The archive is asked for a block only
  // when its tip is known to have reached it (learnt from the coverage read the page shares when
  // not known); otherwise the node answers, so a new block costs no "not found" answer.
  let timeStorage = storage ?? null;
  if (storage === undefined) { try { timeStorage = globalThis.localStorage ?? null; } catch { /* private mode: session cache only */ } }
  const blockTimes = createBlockTimes({storage: timeStorage, storageKey: 'xeris:explorer:block-times:v1:' + network, readers: [
    async slot => {
      if (network !== 'mainnet') return null;
      const tip = typeof historyClient.learnArchiveTip === 'function' ? await historyClient.learnArchiveTip() : historyClient.archiveTip?.();
      return Number.isSafeInteger(tip) && slot <= tip ? (await historyClient.record('block', slot)).data.poh_timestamp : null;
    },
    async slot => { const block = await api.block(slot, {optional: true}); return block?.slot === slot ? block.poh_timestamp : null; },
  ]});
  window.XerisExplorerBlockTimes = blockTimes;
  // Optional experience layer (currency values, theme, language, help, footer). Its
  // modules load one by one; the kit views receive follows them as they arrive and
  // renders exactly as before while one is missing.
  const tagApi = Object.freeze({...api,
    validators: options => quietly('/v2/validators', () => api.validators(options)),
    pools: options => quietly('/v2/pools', () => api.pools(options)),
    // The price in the top bar is an extra: when its read fails, the page's own data is no older for it.
    accountPrice: () => quietly('/market/supply', () => api.accountPrice())});
  let experience = null;
  try {
    experience = startExperience({api: tagApi, network, document, location, networkLink: href => networkLink(href, network, location.href),
      ...(experienceImport ? {importModule: experienceImport} : {}), setTimeout, clearTimeout});
  } catch { /* the explorer runs on the plain kit */ }
  const plainKit = fallbackKit();
  const kitFor = React => experience ? experience.kit(React) : plainKit;
  window.XerisExplorerKit = kitFor;
  // The compiled views draw their figures through this (see ui_numbers.py); without it they draw them as before.
  window.XerisExplorerNumbers = experience?.numbers || null;
  // An English page needs no catalog, so it waits only a moment for the optional modules. A reader of another
  // language waits a little longer for their catalog, so the page is not drawn in English and then drawn again.
  const experienceReady = new Promise(resolve => {
    setTimeout(resolve, readsEnglish({storage: timeStorage, navigator}) ? EXPERIENCE_WAIT_MS : LANGUAGE_WAIT_MS);
    Promise.resolve(experience?.ready).then(() => Promise.resolve(experience?.i18n?.ready)).then(resolve, resolve);
  });
  window.XerisExplorerHistory = (React, Link, useLocation) => createHistoryViews(React, Link, useLocation, historyClient, {api, blockTimes, kit: kitFor(React)});
  // The Network page, loaded on first use (and at once when the visit starts on it).
  let networkModule = null;
  const loadNetworkModule = () => networkModule ??= withDeadline(importModule('./network-views.mjs'), NETWORK_PAGE_WAIT_MS, timers)
    .catch(error => { networkModule = null; throw error; });
  window.XerisExplorerNetwork = (React, Link, useNavigate) => lazyRoute(React, () => loadNetworkModule()
    .then(({createNetworkViews}) => createNetworkViews(React, Link, useNavigate, {api, history: historyClient, blockTimes, kit: kitFor(React), network, storage: timeStorage})));
  if (startupViewName(location.pathname) === 'statistics') void loadNetworkModule().catch(() => { /* the route shows the compiled view */ });
  // The other pages kept as modules. Each gets the same tools; the bundle hands over its router's own hooks.
  for (const [name, page] of Object.entries(PAGE_MODULES)) {
    let loaded = null;
    const load = () => loaded ??= withDeadline(importModule(page.module), NETWORK_PAGE_WAIT_MS, timers).catch(error => { loaded = null; throw error; });
    window[name] = (React, Link, useNavigate, useParams, useLocation) => lazyRoute(React, () => load().then(module =>
      module[page.create](React, {Link, useNavigate, useParams, useLocation, api, history: historyClient, blockTimes, kit: kitFor(React), network,
        storage: timeStorage, importModule})), {loading: 'Loading…', className: 'history-view'});
  }
  window.XerisExplorerWatch = React => withDeadline(importModule('./wallets-views.mjs'), NETWORK_PAGE_WAIT_MS, timers).then(module => module.createWatchButton(React, {storage: timeStorage, network, events: window}));
  // Keep the browser's native scroll restoration. On Back, a long list can
  // temporarily shrink to a loader, clipping the position before its rows arrive.
  // Remember the last few offsets in this tab so we can finish that restoration.
  const positions = new Map();
  const entry = () => ({key: history.state?.key ?? history.state?.idx ?? 0, path: location.pathname, hash: location.hash});
  let current = entry(), pendingPosition = null;
  function changePage(traversing) {
    const previous = current;
    current = entry();
    pendingPosition = null;
    if (current.path === previous.path) return;
    if (!previous.hash) {
      positions.delete(previous.key);
      if (window.scrollY > 0) positions.set(previous.key, {path: previous.path, y: window.scrollY});
      if (positions.size > 20) positions.delete(positions.keys().next().value);
    }
    if (current.hash) return;
    if (traversing) {
      const saved = positions.get(current.key);
      if (saved?.path === current.path) pendingPosition = {y: saved.y, until: Date.now() + 15_000};
    } else {
      // Save the old position before moving to the new page. A query-only
      // filter change or a fragment link should never move to the page top.
      try { window.scrollTo(0, 0); } catch { /* Optional in embedded browsers. */ }
    }
  }
  // A new gesture always wins over a pending restoration.
  const cancelPosition = () => { pendingPosition = null; };
  for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
    document.addEventListener(type, cancelPosition, {capture: true, passive: true});
  }
  function restorePosition() {
    if (!pendingPosition) return;
    const {y, until} = pendingPosition;
    if (Date.now() > until) return cancelPosition();
    // A placeholder can already be tall enough, but the following content
    // moves when the list replaces it. Wait for the actual rows.
    if (root.querySelector('.view-loading')) return;
    if (root.getBoundingClientRect().bottom + window.scrollY < y || document.documentElement.scrollHeight < y + window.innerHeight) return;
    cancelPosition();
    if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y);
  }
  const originalPush = history.pushState.bind(history);
  const originalReplace = history.replaceState.bind(history);
  for (const [method, original] of [['pushState', originalPush], ['replaceState', originalReplace]]) {
    history[method] = (state, unused, url) => {
      const target = url == null ? location.href : new URL(url, location.href).href;
      const linked = networkLink(target, network, location.href);
      notice.hidden = true;
      clearTimeout(retryTimer);
      const summary = freshnessState.retain([checkpointPath]);
      setHealth(summary.state === 'stale' ? 'delayed' : 'live', summary.observedAtMs);
      const result = original(state, unused, linked);
      changePage(false);
      return result;
    };
  }
  try { originalReplace(history.state, '', networkLink(location.href, network, location.href)); }
  catch { /* An unusual address never stops startup. */ }
  window.addEventListener('popstate', () => {
    changePage(true);
    const summary = freshnessState.retain([checkpointPath]);
    setHealth(summary.state === 'stale' ? 'delayed' : 'live', summary.observedAtMs);
    try { if (selectedNetwork(location.href) !== network) location.reload(); }
    catch { location.reload(); }
  });
  // Network buttons reload the document, destroying React state and caches.
  const rewriteLinks = () => {
    restorePosition();
    for (const link of document.querySelectorAll('#root a[href]')) {
      const href = link.getAttribute('href');
      if (href?.startsWith('/') && !href.startsWith('//')) {
        const corrected = networkLink(href, network, location.href);
        if (href !== corrected) link.setAttribute('href', corrected);
      }
    }
    for (const region of document.querySelectorAll('#root .overflow-x-auto')) {
      if (!region.hasAttribute('tabindex')) region.tabIndex = 0;
      if (!region.hasAttribute('role')) region.setAttribute('role', 'region');
      if (!region.hasAttribute('aria-label')) region.setAttribute('aria-label', 'Scrollable explorer data table');
    }
  };
  new MutationObserver(rewriteLinks).observe(root, {childList: true, subtree: true, attributes: true, attributeFilter: ['href']});
  let connectionButton, connectionMessage, connectionPanel;
  // Only the first copy of the bundle to run starts the app (build.py adds the check).
  window.XerisExplorerClaim = boot => {
    if (claimedBoot !== null || explorerMounted) return false;
    claimedBoot = String(boot ?? ''); return true;
  };
  const markMounted = () => {
    if (explorerMounted) return;
    explorerMounted = true; archiveMounted = false; statusOverride = null;
    const shown = fallbackPanel;
    fallbackPanel = connectionPanel = connectionButton = connectionMessage = null;
    // A bundle that arrives after a fallback panel draws into an empty root.
    if (shown && shown.parentNode === root) root.replaceChildren();
    if (root.childElementCount) finishStartup();
    else { const mounted = new MutationObserver(() => { if (root.childElementCount) { finishStartup(); mounted.disconnect(); } }); mounted.observe(root, {childList: true}); }
    rewriteLinks();
    if (notice.dataset.transient === 'true') { notice.hidden = true; notice.replaceChildren(); delete notice.dataset.transient; }
    if (healthState !== 'unavailable') settleHealth();
  };
  const mountExplorer = () => {
    if (explorerMounted) return Promise.resolve();
    if (mountPromise) return mountPromise;
    const boot = ++connectionEpoch;
    // A retry leaves the panel already on screen (and the reader's focus) in place.
    if (!fallbackPanel) {
      startup.hidden = false;
      root.setAttribute('aria-busy', 'true');
      const viewName = startupViewName(location.pathname);
      document.getElementById('loading-title').textContent = viewName ? `Loading ${viewName}…` : 'Loading the explorer…';
      document.getElementById('loading-detail').textContent = 'Preparing the latest verified data.';
      root.replaceChildren();
    }
    const loading = experienceReady.then(() => importModule(`/assets/explorer-ui.js?boot=${boot}`));
    // A request that outlives its deadline may still finish and start the app.
    loading.then(markMounted, () => { if (claimedBoot === String(boot)) claimedBoot = null; }).catch(() => {});
    const attempt = withDeadline(loading, BUNDLE_DEADLINE_MS, {setTimeout, clearTimeout}).then(() => {}, () => {
      if (explorerMounted) return;
      throw Object.assign(new Error('Explorer interface could not be loaded'), {code: 'UI_LOAD_ERROR', retryable: true});
    });
    const wrapped = attempt.finally(() => { if (mountPromise === wrapped) mountPromise = null; });
    mountPromise = wrapped;
    return mountPromise;
  };
  recovery = createConnectionRecovery({
    // Once the UI has mounted, probe the live checkpoint again instead of
    // trusting the identity promise cached during initial startup.
    connect: () => explorerMounted ? api.probe() : api.ready(),
    schedule: setTimeout, cancel: clearTimeout,
    onConnecting() {
      setHealth('delayed');
      if (connectionPanel) {
        connectionButton.disabled = true;
        connectionButton.textContent = 'Updating…';
        connectionMessage.textContent = 'Latest verified data will appear here automatically.';
      }
    },
    async onConnected() {
    const probed = explorerMounted;
    await mountExplorer();
    // The checkpoint answered; the page is live unless a displayed path is still stale.
    settleHealth(probed ? Date.now() : undefined);
    if (notice.dataset.transient === 'true') { notice.hidden = true; notice.replaceChildren(); delete notice.dataset.transient; }
    // A background probe recovered. Keep the mounted explorer and its last
    // verified rows in place; its normal polling will refresh them.
    return;
    },
    onFailure(error, {retryable, serverDelay}) {
    const uiLoad = error?.code === 'UI_LOAD_ERROR';
    // The node answered; only the interface is still loading, so the top bar keeps reporting the node.
    if (uiLoad) settleHealth(); else setHealth(retryable ? 'delayed' : 'unavailable');
    if (explorerMounted || mountPromise) {
      if (retryable) { notice.hidden = true; notice.replaceChildren(); delete notice.dataset.transient; }
      else {
        notice.hidden = false; notice.dataset.transient = 'true'; notice.replaceChildren();
        const message = document.createElement('span');
        message.textContent = 'Network verification is paused. Unverified updates will not be displayed.';
        notice.append(message);
      }
      return;
    }
    if (archiveMounted && retryable) {
      notice.hidden = false; notice.dataset.transient = 'true';
      notice.textContent = 'Showing the latest verified Mainnet snapshot while updates continue.';
      return;
    }
    const epoch = ++connectionEpoch;
    notice.hidden = true;
    const panel = document.createElement('main'); panel.className = 'connection-panel'; panel.id = 'explorer-content'; panel.tabIndex = -1;
    const heading = document.createElement('h1'); heading.textContent = uiLoad ? 'The explorer could not be loaded'
      : retryable ? 'Connecting to Xeris' : 'Network verification required';
    const text = document.createElement('p'); text.textContent = error?.code === 'NETWORK_MISMATCH'
      ? 'The selected network could not be verified. Display remains paused to protect data integrity.'
      : `Preparing the latest verified ${NETWORKS[network].name} data.`;
    const hint = document.createElement('p');
    hint.textContent = 'Your most recent verified data will remain visible whenever it has been loaded before.';
    const message = document.createElement('p'); message.setAttribute('role', 'status'); message.setAttribute('aria-live', 'polite');
    const waiting = 'Updating automatically. This may take a moment…';
    message.textContent = retryable ? waiting : 'Refresh when you are ready.';
    const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Refresh';
    button.disabled = retryable && serverDelay > 0;
    if (button.disabled) {
      // The network asked for a short pause: say how long, and let the reader try again the moment it ends.
      const seconds = Math.ceil(serverDelay / 1000);
      message.textContent = `Updating automatically. You can refresh again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
      setTimeout(() => { if (connectionButton !== button || button.textContent !== 'Refresh') return; button.disabled = false; message.textContent = waiting; }, serverDelay);
    }
    button.onclick = () => { if (retryable) void recovery.retry(); else location.reload(); };
    panel.append(heading, text);
    if (retryable && !uiLoad) panel.append(hint);
    panel.append(message, button); connectionPanel = panel; connectionButton = button; connectionMessage = message; fallbackPanel = panel;
    root.replaceChildren(panel); finishStartup();
    void mountArchiveFallback(error, epoch);
    }
  });
  window.addEventListener('online', () => { void recovery.retry(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void recovery.retry(); });
  window.addEventListener('pagehide', () => { recovery.stop(); clearTimeout(freshnessRetryTimer); if (typeof healthTimer !== 'undefined') clearInterval(healthTimer); }, {once: true});
  // A restored document retains its stopped timers. Re-enter through the full
  // network identity check rather than reviving stale connection state.
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  void mountExplorer().catch(() => { /* Recovery presents the bounded UI-load failure state. */ });
  void recovery.start();
}
  }
}

// In the browser the module starts itself; tests import it and call startExplorer.
if (typeof window !== 'undefined' && window.document?.getElementById?.('startup-loader')) void startExplorer({window});

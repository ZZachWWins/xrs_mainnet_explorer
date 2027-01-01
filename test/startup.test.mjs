// Runs the real page startup (src/bootstrap.mjs, src/experience.mjs and the built
// index.html and startup guard) against a small fake DOM, a fake clock and synthetic
// responses. No network and no real waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync, utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {startExplorer, startupViewName, switchLink} from '../src/bootstrap.mjs';
import {startExperience, fallbackKit} from '../src/experience.mjs';
import {NETWORKS} from '../src/network.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// ---- one build into a temporary directory, shared by every test below ----
let built;
function build() {
  if (built) return built;
  const out = mkdtempSync(join(tmpdir(), 'xeris-startup-'));
  const run = spawnSync('python3', ['-B', join(ROOT, 'build.py'), '--out', out], {encoding: 'utf8'});
  if (run.error) return (built = {skip: 'python3 is not available here'});
  assert.equal(run.status, 0, run.stderr);
  process.on('exit', () => rmSync(out, {recursive: true, force: true}));
  return (built = {out, html: readFileSync(join(out, 'index.html'), 'utf8')});
}

// ---- a fake DOM: just what the startup code touches ----
class Node {
  constructor(document, tag) {
    Object.assign(this, {ownerDocument: document, tagName: tag.toUpperCase(), children: [], parentNode: null, attributes: new Map(),
      listeners: new Map(), dataset: {}, style: {}, ownText: ''});
  }
  get id() { return this.getAttribute('id') ?? ''; } set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') ?? ''; } set className(value) { this.setAttribute('class', value); }
  get hidden() { return this.attributes.has('hidden'); } set hidden(value) { if (value) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
  get href() { return this.getAttribute('href') ?? ''; } set href(value) { this.setAttribute('href', value); }
  get type() { return this.getAttribute('type') ?? ''; } set type(value) { this.setAttribute('type', value); }
  get tabIndex() { return Number(this.getAttribute('tabindex') ?? -1); } set tabIndex(value) { this.setAttribute('tabindex', String(value)); }
  get disabled() { return this.attributes.has('disabled'); } set disabled(value) { if (value) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] ?? null; }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.detachAll(); this.ownText = String(value); this.changed(); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    this.changed();
  }
  removeAttribute(name) { this.attributes.delete(name); }
  detachAll() { for (const child of this.children) child.parentNode = null; this.children = []; }
  append(...nodes) { for (const node of nodes) { if (typeof node === 'string') this.ownText += node; else { node.parentNode?.removeChild(node); node.parentNode = this; this.children.push(node); } } this.changed(); }
  appendChild(node) { this.append(node); return node; }
  removeChild(node) { this.children = this.children.filter(child => child !== node); node.parentNode = null; this.changed(); }
  remove() { this.parentNode?.removeChild(this); }
  replaceChildren(...nodes) { this.detachAll(); this.ownText = ''; this.append(...nodes); }
  contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  addEventListener(type, listener) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(listener); }
  dispatch(type, event = {}) { for (const listener of this.listeners.get(type) ?? []) listener({type, target: this, currentTarget: this, ...event}); }
  click() { this.dispatch('click'); this.onclick?.(); }
  focus() { this.ownerDocument.activeElement = this; }
  matches(selector) {
    return selector.split(',').some(part => {
      const match = part.trim().match(/^([a-z0-9]+)?(?:#([\w-]+))?(?:\.([\w-]+))?(?:\[([\w-]+)\])?$/);
      if (!match) throw new Error('Unsupported selector ' + selector);
      const [, tag, id, cls, attribute] = match;
      return (!tag || this.tagName === tag.toUpperCase()) && (!id || this.id === id) &&
        (!cls || this.className.split(/\s+/).includes(cls)) && (!attribute || this.hasAttribute(attribute));
    });
  }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/);
    let scope = [this];
    for (const part of parts) scope = scope.flatMap(node => node.descendants().filter(child => child.matches(part)));
    return [...new Set(scope)];
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  changed() { this.ownerDocument.mutated(this); }
}

const VOID = new Set(['meta', 'link', 'br', 'img', 'input']);
/** Builds the fake document from the built index.html, so ids and structure come from the real shell. */
function parseShell(document, html) {
  const stack = [document.documentElement];
  const body = /<body[^>]*>([\s\S]*)<\/body>/.exec(html)[1].replace(/<noscript>[\s\S]*?<\/noscript>/g, '');
  for (const token of body.match(/<\/?[a-z][^>]*>|[^<]+/g)) {
    if (token.startsWith('</')) { stack.pop(); continue; }
    if (!token.startsWith('<')) { stack.at(-1).ownText += token; continue; }
    const [, tag, rest] = /^<([a-z0-9]+)([^>]*)>$/.exec(token);
    const element = new Node(document, tag);
    for (const [, name, , value = ''] of rest.matchAll(/([\w-]+)(="([^"]*)")?/g)) element.setAttribute(name, value);
    stack.at(-1).append(element);
    if (!VOID.has(tag)) stack.push(element);
  }
  return document;
}

function fakeDocument(html) {
  const observers = [];
  const document = {
    activeElement: null, title: '', listeners: new Map(), visibilityState: 'visible', hidden: false,
    mutated(node) { for (const observer of observers) if (observer.watches(node)) observer.queue(); },
    createElement: tag => new Node(document, tag),
    getElementById: id => document.documentElement.descendants().find(node => node.id === id) ?? null,
    querySelectorAll: selector => document.documentElement.querySelectorAll(selector),
    querySelector: selector => document.documentElement.querySelector(selector),
    addEventListener(type, listener) { if (!document.listeners.has(type)) document.listeners.set(type, []); document.listeners.get(type).push(listener); },
  };
  document.documentElement = new Node(document, 'html');
  document.body = document.documentElement;
  class MutationObserver {
    constructor(callback) { this.callback = callback; this.targets = []; this.pending = false; }
    observe(target, options) { this.targets.push({target, subtree: options?.subtree}); observers.push(this); }
    disconnect() { this.targets = []; observers.splice(observers.indexOf(this) >>> 0, 1); }
    watches(node) { return this.targets.some(({target, subtree}) => node === target || node.parentNode === target || (subtree && target.contains(node))); }
    queue() { if (this.pending) return; this.pending = true; queueMicrotask(() => { this.pending = false; if (this.targets.length) this.callback([]); }); }
  }
  parseShell(document, html);
  return {document, MutationObserver};
}

// ---- a fake clock that only moves when the test says so ----
function fakeClock() {
  let now = 0, id = 0;
  const timers = new Map();
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  return {
    setTimeout: (run, ms = 0) => { timers.set(++id, {run, at: now + Math.max(0, ms)}); return id; },
    clearTimeout: key => { timers.delete(key); },
    setInterval: () => ++id, clearInterval: () => {},
    pending: () => [...timers.values()].map(timer => timer.at - now),
    settle,
    async advance(ms) {
      const until = now + ms;
      await settle();
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].run(); await settle();
      }
      now = until; await settle();
    },
  };
}

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return {promise, resolve, reject}; };

function checkpointResponse(network) {
  const {checkpointSlot: slot, checkpointHash: hash, chainId} = NETWORKS[network];
  return new Response(JSON.stringify({success: true, data: {slot, hash}}),
    {status: 200, headers: {'content-type': 'application/json', 'x-xeris-network': network, ...(chainId ? {'x-xeris-chain-id': chainId} : {})}});
}

/** A page with the built shell; returns handles for driving and inspecting it. */
function page(t, {path = '/?network=testnet', core = specifier => import(new URL('../src/' + specifier.slice(2), import.meta.url)),
  bundle, experienceImport = async () => { throw new Error('not published'); }, fetchImpl, storage = null,
  // The reader's language is part of the page, never the test machine's own setting.
  navigator = {language: 'en-US', languages: ['en-US']}} = {}) {
  const shell = build();
  if (shell.skip) { t.skip(shell.skip); return null; }
  const {document, MutationObserver} = fakeDocument(shell.html);
  const clock = fakeClock();
  const assigned = [], replaced = [], reloads = [];
  const location = {
    url: new URL('https://explorer.example' + path),
    get href() { return this.url.href; }, get pathname() { return this.url.pathname; }, get search() { return this.url.search; }, get hash() { return this.url.hash; },
    assign: href => assigned.push(href), reload: () => reloads.push(true),
  };
  const history = {state: null,
    pushState(state, unused, url) { location.url = new URL(url, location.url); history.state = state; },
    replaceState(state, unused, url) {
      // Like a browser: a URL on another origin is refused.
      const next = new URL(url, location.url);
      if (next.origin !== location.url.origin) throw new Error('SecurityError');
      replaced.push(url); location.url = next; history.state = state;
    }};
  const listeners = new Map();
  const window = {document, location, history, addEventListener: (type, listener) => listeners.set(type, listener)};
  const bundles = [];
  const importModule = specifier => {
    if (!specifier.startsWith('/assets/explorer-ui.js?boot=')) return core(specifier);
    const boot = specifier.split('=')[1];
    bundles.push(boot);
    return (bundle ?? (() => Promise.resolve()))(boot, {window, document});
  };
  const fetches = [];
  const fetcher = fetchImpl ?? (async path => { fetches.push(path); if (path.endsWith('/v2/block/slot/27201') || path.endsWith('/identity/checkpoint')) return checkpointResponse(path.split('/')[2]); throw new Error('no route ' + path); });
  const started = startExplorer({window, importModule, experienceImport, fetchImpl: (...args) => { fetches.push(args[0]); return fetcher(...args); }, storage,
    MutationObserver, navigator, ...clock});
  const id = name => document.getElementById(name);
  return {document, window, location, clock, started, assigned, replaced, reloads, bundles, fetches, id,
    popTo: (url, state = null) => { location.url = new URL(url, location.href); history.state = state; listeners.get('popstate')?.({state}); },
    text: name => id(name)?.textContent ?? null,
    panelHeading: () => id('root').querySelector('h1')?.textContent ?? null};
}

/** What the real bundle does at the start and end of its evaluation, in miniature. */
const renderingBundle = ({fail = new Set(), hold = new Map()} = {}) => async (boot, {window, document}) => {
  if (fail.has(boot)) throw new Error('bundle request failed');
  if (hold.has(boot)) await hold.get(boot).promise;
  if (!window.XerisExplorerClaim(boot)) throw new Error('Superseded explorer load');
  const kit = window.XerisExplorerKit({createElement: () => null, useState: () => [0, () => {}], useEffect: () => {}});
  assert.equal(typeof kit.Fiat, 'function');
  const app = document.createElement('section'); app.id = 'explorer-content'; app.className = 'explorer-app';
  queueMicrotask(() => document.getElementById('root').replaceChildren(app));
};

const mounted = ui => !!ui.id('root').querySelector('section.explorer-app') && ui.id('startup-loader').hidden;

test('the built shell loads the startup guard before the module and preloads only files it publishes', t => {
  const shell = build(); if (shell.skip) return t.skip(shell.skip);
  const {html, out} = shell;
  assert.ok(html.indexOf('<script src="/startup-guard.js"></script>') < html.indexOf('<script type="module" src="/bootstrap.mjs"></script>'));
  const preloads = [...html.matchAll(/<link rel="modulepreload" href="\/([^"]+)">/g)].map(match => match[1]);
  assert.equal(preloads[0], 'assets/explorer-ui.js?boot=1');
  for (const name of ['network.mjs', 'explorer-api.mjs', 'experience.mjs', 'connection-recovery.mjs', 'history-views.mjs']) assert.ok(preloads.includes(name), name);
  for (const name of preloads) assert.ok(existsSync(join(out, name.split('?')[0])), name + ' is published');
  // bootstrap.mjs imports nothing statically, so one failed module cannot stop it from running.
  assert.doesNotMatch(readFileSync(join(out, 'bootstrap.mjs'), 'utf8'), /^\s*import\s/m);
  for (const id of ['network-price', 'network-status', 'network-freshness', 'quick-controls', 'root', 'site-footer-content', 'network-selector', 'startup-loader', 'loading-title'])
    assert.match(html, new RegExp(`id="${id}"`));
  assert.match(readFileSync(join(out, 'assets/explorer-ui.js'), 'utf8'), /^if\(window\.XerisExplorerClaim&&!window\.XerisExplorerClaim\(/);
});

/** The modules a module in src/ imports statically ("import … from './x.mjs'"), by file name. */
const staticImports = name => [...readFileSync(join(ROOT, 'src', name), 'utf8')
  .matchAll(/^\s*(?:import|export)\s[^'"`;]*?from\s*['"]\.\/([^'"/]+\.mjs)['"]/gm)].map(match => match[1]);
/** Every module reachable from these by static imports alone. */
function staticGraph(roots) {
  const seen = new Set(), queue = [...roots];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    queue.push(...staticImports(name));
  }
  return seen;
}

test('the core preloads exactly what its static imports need; token modules a page loads are published but not preloaded', () => {
  const python = readFileSync(join(ROOT, 'build.py'), 'utf8');
  const list = name => [...python.match(new RegExp(`^${name} = \\(([^)]*)\\)`, 'm'))[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
  const core = list('CORE_MODULES'), optional = list('OPTIONAL_MODULES'), pages = list('PAGE_MODULES');
  const bootCore = [...readFileSync(join(ROOT, 'src/bootstrap.mjs'), 'utf8').match(/^const CORE = Object\.freeze\(\[([^\]]*)\]\)/m)[1]
    .matchAll(/'\.\/([^']+)'/g)].map(match => match[1]);
  // The startup's own core, and everything it imports statically, is preloaded as the core.
  const graph = staticGraph(bootCore);
  assert.deepEqual([...graph].sort(), [...core].sort(), 'CORE_MODULES in build.py must be the static import graph of bootstrap.mjs CORE');
  // The token modules: token-ids.mjs is in that graph (explorer-api.mjs and navigation.mjs import it); the others are
  // reached only from a page module (token-views.mjs, market-views.mjs imports pool-trades.mjs, wallets-views.mjs imports
  // token-watch-check.mjs) or a dynamic import (history-views.mjs loads token-amounts.mjs).
  assert.ok(graph.has('token-ids.mjs'));
  for (const name of ['token-fold.mjs', 'verified-tokens.mjs', 'token-value.mjs', 'token-views.mjs', 'token-amounts.mjs', 'pool-trades.mjs',
    'token-watch-check.mjs']) {
    assert.ok(!graph.has(name), `${name} is not imported statically by the core`);
    assert.ok(pages.includes(name), `${name} is published as a page module`);
    assert.ok(!core.includes(name) && !optional.includes(name), `${name} is not preloaded`);
  }
  // Whatever a page or optional module imports statically is published as well.
  const published = new Set([...core, ...optional, ...pages]);
  for (const name of staticGraph([...optional, ...pages].filter(file => existsSync(join(ROOT, 'src', file))))) assert.ok(published.has(name), `${name} is published`);
});

test('the manifest lists exactly this build, and files only an earlier build wrote are removed', t => {
  const shell = build(); if (shell.skip) return t.skip(shell.skip);
  const out = mkdtempSync(join(tmpdir(), 'xeris-clean-'));
  try {
    const run = () => { const result = spawnSync('python3', ['-B', join(ROOT, 'build.py'), '--out', out], {encoding: 'utf8'}); assert.equal(result.status, 0, result.stderr); };
    run();
    const manifestPath = join(out, 'build-manifest.json'), manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.deepEqual(manifest.patch_modules, ['ui_reliability', 'ui_money', 'ui_home', 'ui_text', 'ui_numbers']);
    const listed = (dir, prefix = '') => readdirSync(dir).flatMap(name => statSync(join(dir, name)).isDirectory() ? listed(join(dir, name), prefix + name + '/') : [prefix + name]);
    assert.deepEqual(Object.keys(manifest.files).sort(), listed(out).filter(name => name !== 'build-manifest.json').sort());
    // A module an earlier build published but this source tree no longer has.
    writeFileSync(join(out, 'retired.mjs'), 'export {};'); writeFileSync(join(out, 'locales-old.json'), '{}');
    writeFileSync(manifestPath, JSON.stringify({...manifest, files: {...manifest.files, 'retired.mjs': 'x', 'locales-old.json': 'x'}}));
    writeFileSync(join(out, 'not-ours.txt'), 'kept');
    run();
    assert.equal(existsSync(join(out, 'retired.mjs')), false);
    assert.equal(existsSync(join(out, 'locales-old.json')), false);
    assert.equal(existsSync(join(out, 'not-ours.txt')), true, 'a file the build never wrote is left alone');
    assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).files['not-ours.txt'], undefined);
  } finally { rmSync(out, {recursive: true, force: true}); }
});

test('patch modules are read from their current source, even when a cached copy would still validate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'xeris-patch-'));
  try {
    const file = join(dir, 'ui_probe.py'), stamp = new Date('2026-01-01T00:00:00Z');
    const script = ['import sys, importlib', `sys.path.insert(0, ${JSON.stringify(ROOT)}); sys.path.insert(0, ${JSON.stringify(dir)})`,
      'mode = sys.argv[2]', 'if mode == "import": print(importlib.import_module("ui_probe").ROWS)',
      'else:', '    import build', '    build.ROOT = __import__("pathlib").Path(sys.argv[1])', '    print(build.load_source_module("ui_probe").ROWS)'].join('\n');
    // The cache this test needs is written even where the shell or the build machine turns caches off or moves them.
    const {PYTHONDONTWRITEBYTECODE, PYTHONPYCACHEPREFIX, ...env} = process.env;
    const read = mode => { const run = spawnSync('python3', ['-c', script, dir, mode], {encoding: 'utf8', env}); assert.equal(run.status, 0, run.stderr); return run.stdout.trim(); };
    writeFileSync(file, 'ROWS = 6\n'); utimesSync(file, stamp, stamp);
    assert.equal(read('import'), '6');   // writes a bytecode cache
    writeFileSync(file, 'ROWS = 8\n'); utimesSync(file, stamp, stamp);  // same size, same second
    assert.equal(read('import'), '6', 'an ordinary import still trusts the cache');
    assert.equal(read('source'), '8');
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('a normal start shows the explorer and reports the node as live', async t => {
  const ui = page(t, {bundle: renderingBundle()}); if (!ui) return;
  await ui.started; await ui.clock.advance(400);
  assert.ok(mounted(ui));
  assert.equal(ui.text('network-status'), 'Testnet · Live');
  assert.equal(ui.document.documentElement.dataset.freshness, 'live');
  assert.equal(ui.id('root').getAttribute('aria-busy'), 'false');
  assert.deepEqual(ui.bundles, ['1'], 'the preloaded ?boot=1 request is the one used');
  assert.equal(ui.window.XerisExplorerStarted, true);
});

test('new Explorer pages start at the top without moving a filter, fragment or Back position', async t => {
  const ui = page(t, {path: '/', bundle: renderingBundle()}); if (!ui) return;
  const moves = [], {history} = ui.window;
  ui.window.scrollTo = (x, y) => moves.push([ui.location.pathname, x, y]);
  await ui.started; await ui.clock.advance(400);
  assert.deepEqual(moves, [], 'startup keeps the initial position');
  history.pushState({idx: 1}, '', '/tx/example');
  assert.deepEqual(moves, [['/tx/example', 0, 0]], 'save the old position before scrolling the new page');
  history.replaceState({idx: 1}, '', '/account/example');
  assert.deepEqual(moves.at(-1), ['/account/example', 0, 0]);
  history.replaceState({idx: 1}, '', '?view=tokens');
  history.pushState({idx: 2}, '', '?view=charts');
  history.pushState({idx: 3}, '', '/#site-footer-preferences');
  assert.equal(ui.location.hash, '#site-footer-preferences');
  assert.equal(ui.location.search, '?network=mainnet');
  ui.popTo('/account/example?network=mainnet&view=charts');
  ui.popTo('/?network=mainnet');
  assert.equal(moves.length, 2);
});

test('Back can recover a deep list position once the rows arrive, unless the reader moved on', async t => {
  const ui = page(t, {path: '/transactions', bundle: renderingBundle()}); if (!ui) return;
  await ui.started; await ui.clock.advance(400);
  const {window, document} = ui, root = ui.id('root');
  window.innerHeight = 446;
  window.scrollTo = (x, y) => { window.scrollY = y; };
  const draw = async height => {
    root.getBoundingClientRect = () => ({bottom: height - window.scrollY});
    document.documentElement.scrollHeight = height + 800;
    document.mutated(root);
    await ui.clock.settle();
  };
  for (const cancel of [null, 'touchstart', 'pointerdown', 'wheel', 'keydown']) {
    window.scrollY = 3248;
    window.history.pushState({idx: 1, key: 'receipt'}, '', '/tx/example');
    assert.equal(window.scrollY, 0);
    window.scrollY = 350;
    ui.popTo('/transactions?network=mainnet');
    window.scrollY = 1200; // Native scroll restoration stopped at the temporary loader.
    await draw(846);
    assert.equal(window.scrollY, 1200);
    if (cancel) for (const listener of document.listeners.get(cancel) || []) listener({});
    await draw(4000);
    assert.equal(window.scrollY, cancel ? 1200 : 3248);
    window.scrollY = 750;
    await draw(4300);
    assert.equal(window.scrollY, 750, 'refreshes never pull the reader back');
  }
});

test('an address that names no network starts on Mainnet', async t => {
  const ui = page(t, {path: '/', bundle: renderingBundle()}); if (!ui) return;
  await ui.started; await ui.clock.advance(400);
  assert.ok(mounted(ui));
  assert.equal(ui.text('network-status'), 'Mainnet Beta · Live');
  assert.equal(ui.document.title, 'Xeris Mainnet Beta Explorer');
  const pressed = Object.fromEntries(ui.id('network-selector').querySelectorAll('button').map(button => [button.dataset.network, button.getAttribute('aria-pressed')]));
  assert.deepEqual(pressed, {mainnet: 'true', testnet: 'false'});
});

test('every page\'s token names come from the archive first once it serves token routes, and the startup loads nothing for it before', async t => {
  for (const [path, gate] of [['/', false], ['/', true], ['/?network=testnet', true]]) {
    const seen = {options: null, gate: 0, meta: [], imports: []};
    const real = specifier => import(new URL('../src/' + specifier.slice(2), import.meta.url));
    const core = async specifier => {
      seen.imports.push(specifier);
      const module = await real(specifier);
      if (specifier === './explorer-api.mjs') return {...module, createExplorerAPI: (network, options) => { seen.options = options; return module.createExplorerAPI(network, options); }};
      if (specifier === './history-client.mjs') return {...module, createHistoryClient: (network, io) => ({...module.createHistoryClient(network, io),
        tokenRoutesAvailable: async () => { seen.gate++; return gate && network === 'mainnet'; },
        tokenMeta: async ids => { seen.meta.push(ids); return {data: ids.map(id => ({token_id: id, symbol: 'S', name: 'N', decimals: 6, read_at_slot: 7})), next: null, coverage: {}}; }})};
      return module;
    };
    const ui = page(t, {path, core, bundle: renderingBundle()}); if (!ui) return;
    await ui.started; await ui.clock.advance(400);
    assert.ok(mounted(ui));
    const {archiveMeta} = seen.options;
    assert.equal(typeof archiveMeta, 'function', 'the API is given the archive at creation');
    assert.ok(!seen.imports.includes('./token-amounts.mjs'), 'nothing is loaded for it at start-up');
    const answer = await archiveMeta(['tok_a', 'tok_b']);
    if (path === '/?network=testnet') {
      assert.equal(answer, null); assert.equal(seen.gate, 0, 'Testnet has no archive and asks nothing');
    } else if (!gate) {
      // Before the archive's redeploy: the node answers, no names read is made and the seam's module is not even loaded.
      assert.equal(answer, null); assert.equal(seen.gate, 1); assert.deepEqual(seen.meta, []);
      assert.ok(!seen.imports.includes('./token-amounts.mjs'));
    } else {
      assert.deepEqual(answer.data.map(row => row.token_id), ['tok_a', 'tok_b']);
      assert.deepEqual(seen.meta, [['tok_a', 'tok_b']], 'one read names both');
      await archiveMeta(['tok_c']);
      assert.equal(seen.imports.filter(name => name === './token-amounts.mjs').length, 1, 'the seam is loaded once');
    }
  }
});

test('a slow archive hands a page\'s token names to the node 2.5 s after it asked, however the wait is shared out', async t => {
  // The gate is known; the names read takes 2.6 s, or never answers. Or the gate is not known yet and its read
  // answers yes after 2.3 s and the names read then takes 0.1 s: the gate is waited for 0.4 s only.
  for (const [known, meta, cutAt] of [[true, 'slow', 2_500], [true, 'hangs', 2_500], [null, 'quick', 400]]) {
    let clock = null;
    const later = (ms, value) => new Promise(resolve => clock.setTimeout(() => resolve(value), ms));
    const real = specifier => import(new URL('../src/' + specifier.slice(2), import.meta.url));
    const seen = {options: null, meta: 0};
    const named = ids => ({data: ids.map(id => ({token_id: id, symbol: 'S', name: 'N', decimals: 6, read_at_slot: 7}))});
    const core = async specifier => {
      const module = await real(specifier);
      if (specifier === './explorer-api.mjs') return {...module, createExplorerAPI: (network, options) => { seen.options = options; return module.createExplorerAPI(network, options); }};
      if (specifier === './history-client.mjs') return {...module, createHistoryClient: (network, io) => ({...module.createHistoryClient(network, io),
        tokenRoutesKnown: () => known, tokenRoutesAvailable: () => later(2_300, true),
        tokenMeta: ids => { seen.meta++; return meta === 'hangs' ? new Promise(() => {}) : later(meta === 'slow' ? 2_600 : 100, named(ids)); }})};
      return module;
    };
    const ui = page(t, {path: '/', core, bundle: renderingBundle()}); if (!ui) return;
    clock = ui.clock;
    await ui.started; await ui.clock.advance(400);
    let settled = false, answer;
    seen.options.archiveMeta(['tok_a']).then(value => { settled = true; answer = value; });
    await ui.clock.advance(cutAt - 1);
    assert.equal(settled, false, meta);
    await ui.clock.advance(1);
    assert.equal(settled, true, `${meta}: the node is asked ${cutAt} ms after the page asked, not later`);
    assert.equal(answer, null, meta);
    if (known === null) assert.equal(seen.meta, 0, 'a gate not known in time asks no names read for this page');
  }
});

test('a block\'s time is asked of the archive only when its tip is known to have reached the block', async t => {
  for (const [tip, slot, archiveAsked] of [[null, 900, false], [5000, 6000, false], [5000, 5000, true], [5000, 12, true]]) {
    const real = specifier => import(new URL('../src/' + specifier.slice(2), import.meta.url));
    const seen = {records: [], learnt: 0};
    const core = async specifier => {
      const module = await real(specifier);
      if (specifier === './history-client.mjs') return {...module, createHistoryClient: (network, io) => ({...module.createHistoryClient(network, io),
        archiveTip: () => assert.fail('the tip is learnt, not only looked up'),
        learnArchiveTip: async () => { seen.learnt++; return tip; },
        record: async (kind, value) => { seen.records.push([kind, value]); return {data: {poh_timestamp: 1_790_000_000_000}}; }})};
      return module;
    };
    const ui = page(t, {path: '/', core, bundle: renderingBundle()}); if (!ui) return;
    await ui.started; await ui.clock.advance(400);
    const loading = ui.window.XerisExplorerBlockTimes.load(slot);
    await ui.clock.advance(20_000);
    await loading;
    assert.ok(seen.learnt >= 1, `${tip}/${slot}`);
    assert.deepEqual(seen.records, archiveAsked ? [['block', slot]] : [], `${tip}/${slot}`);
  }
});

test('names never wait long on a gate that is not known, and not at all on one known closed', async t => {
  for (const known of [false, null]) {
    let clock = null;
    const real = specifier => import(new URL('../src/' + specifier.slice(2), import.meta.url));
    const seen = {options: null, gate: 0};
    const core = async specifier => {
      const module = await real(specifier);
      if (specifier === './explorer-api.mjs') return {...module, createExplorerAPI: (network, options) => { seen.options = options; return module.createExplorerAPI(network, options); }};
      if (specifier === './history-client.mjs') return {...module, createHistoryClient: (network, io) => ({...module.createHistoryClient(network, io),
        tokenRoutesKnown: () => known, tokenRoutesAvailable: () => { seen.gate++; return new Promise(resolve => clock.setTimeout(() => resolve(true), 5_000)); },
        tokenMeta: () => assert.fail('no names read')})};
      return module;
    };
    const ui = page(t, {path: '/', core, bundle: renderingBundle()}); if (!ui) return;
    clock = ui.clock;
    await ui.started; await ui.clock.advance(400);
    const gate = seen.options.archiveGate;
    assert.equal(typeof gate, 'function', 'the API is given the gate, so a page\'s own archive seam is held to it too');
    const before = seen.gate;
    let settled = false, open;
    Promise.resolve(gate()).then(value => { settled = true; open = value; });
    await ui.clock.advance(0);
    if (known === false) { assert.equal(settled, true); assert.equal(open, false); assert.equal(seen.gate, before, 'nothing is read'); continue; }
    await ui.clock.advance(399); assert.equal(settled, false);
    await ui.clock.advance(1); assert.equal(settled, true); assert.equal(open, false);
  }
});

test('one core module that fails or never answers ends in a message with a working Refresh', async t => {
  for (const mode of ['fails', 'stalls']) {
    const ui = page(t, {core: specifier => specifier === './history-views.mjs'
      ? (mode === 'fails' ? Promise.reject(new Error('reset')) : new Promise(() => {})) : import(new URL('../src/' + specifier.slice(2), import.meta.url))});
    if (!ui) return;
    if (mode === 'stalls') { await ui.clock.advance(19_000); assert.equal(ui.panelHeading(), null); await ui.clock.advance(1_000); }
    await ui.started;
    assert.equal(ui.panelHeading(), 'The explorer could not be loaded', mode);
    assert.equal(ui.id('startup-loader').hidden, true);
    ui.id('root').querySelector('button').click();
    assert.equal(ui.reloads.length, 1);
    // The network buttons work with nothing but bootstrap loaded.
    ui.id('network-selector').querySelector('button').click();
    assert.deepEqual(ui.assigned, ['/?network=mainnet']);
  }
});

test('a bundle request that stalls times out, keeps the node status, and a late answer still starts the app once', async t => {
  const hold = new Map([['1', deferred()]]);
  const ui = page(t, {bundle: renderingBundle({hold})}); if (!ui) return;
  await ui.started; await ui.clock.advance(29_000);
  assert.equal(ui.panelHeading(), null);
  await ui.clock.advance(1_400);
  assert.equal(ui.panelHeading(), 'The explorer could not be loaded');
  assert.equal(ui.text('network-status'), 'Testnet · Live', 'the node is fine; only the interface is late');
  assert.doesNotMatch(ui.text('root'), /Live node updates are temporarily delayed/);
  hold.get('1').resolve(); await ui.clock.advance(0);
  assert.ok(mounted(ui));
  assert.equal(ui.panelHeading(), null);
  // The automatic retry still runs, and its copy of the bundle stands down.
  await ui.clock.advance(6_000);
  assert.equal(ui.bundles.length, 1, 'no new request once the app is running');
  assert.equal(ui.id('root').querySelectorAll('section').length, 1);
});

test('a failed bundle load retries in place and ends live, not stuck on Updating', async t => {
  const ui = page(t, {bundle: renderingBundle({fail: new Set(['1', '3'])})}); if (!ui) return;
  await ui.started; await ui.clock.advance(400);
  const first = ui.id('root').firstElementChild;
  assert.equal(ui.panelHeading(), 'The explorer could not be loaded');
  let loaderShown = false;
  const startup = ui.id('startup-loader'), watch = setInterval(() => { loaderShown ||= !startup.hidden; }, 0);
  await ui.clock.advance(5_000);   // first retry fails as well
  assert.equal(loaderShown, false, 'the panel stays on screen while the retry runs');
  assert.notEqual(ui.id('root').firstElementChild, null);
  await ui.clock.advance(10_000);  // second retry succeeds
  clearInterval(watch);
  assert.ok(mounted(ui));
  assert.notEqual(ui.id('root').firstElementChild, first);
  assert.equal(ui.text('network-status'), 'Testnet · Live');
  assert.match(ui.text('network-freshness'), /^Updated /);
});

test('a path starting with // or /\\ is cleaned before startup and the network buttons stay on this site', async t => {
  for (const path of ['//attacker.example/explorer?network=testnet', '/\\attacker.example/wallet?network=main']) {
    const ui = page(t, {path, bundle: renderingBundle()}); if (!ui) return;
    await ui.started; await ui.clock.advance(400);
    assert.equal(ui.location.url.origin, 'https://explorer.example');
    assert.match(ui.location.pathname, /^\/attacker\.example\//);
    for (const button of ui.id('network-selector').querySelectorAll('button')) button.click();
    for (const href of ui.assigned) assert.equal(new URL(href, 'https://explorer.example/').origin, 'https://explorer.example', href);
    assert.ok(ui.assigned.length >= 1);
  }
  assert.equal(switchLink('https://explorer.example//evil.example/x', 'mainnet'), '/evil.example/x?network=mainnet');
});

test('the startup heading names known views only, never text from the address', async t => {
  assert.equal(startupViewName('/'), 'blocks');
  assert.equal(startupViewName('/tokens'), 'tokens');
  assert.equal(startupViewName('/tx/abc'), 'transaction');
  assert.equal(startupViewName('/security-alert:-call-+1-555-0100'), null);
  assert.equal(startupViewName('/constructor'), null);
  const ui = page(t, {path: '/security-alert:-your-wallet-is-at-risk?network=testnet', bundle: () => new Promise(() => {})}); if (!ui) return;
  await ui.started; await ui.clock.advance(400);
  assert.equal(ui.text('loading-title'), 'Loading the explorer…');
});

test('a slow optional module holds the bundle for a brief moment only', async t => {
  // The brief wait is the one an English page gets. The reader's choice is stored here, because without one
  // the page asks the browser, and under Node that is the machine's own language (LANG=de_DE gives German).
  const store = new Map([['xeris:explorer:language', 'en']]);
  const storage = {getItem: name => store.get(name) ?? null, setItem: (name, value) => store.set(name, value), removeItem: name => store.delete(name)};
  const ui = page(t, {storage, bundle: renderingBundle(), experienceImport: path => path === './money.mjs' ? new Promise(() => {}) : Promise.resolve({})}); if (!ui) return;
  await ui.started; await ui.clock.advance(250);
  assert.deepEqual(ui.bundles, []);
  await ui.clock.advance(60);
  assert.deepEqual(ui.bundles, ['1']);
  assert.ok(mounted(ui));
});

test('a reader of another language is given longer for the optional modules, so the page arrives in their language', async t => {
  const ui = page(t, {bundle: renderingBundle(), navigator: {language: 'de-DE', languages: ['de-DE', 'en']},
    experienceImport: path => path === './money.mjs' ? new Promise(() => {}) : Promise.resolve({})}); if (!ui) return;
  await ui.started; await ui.clock.advance(310);
  assert.deepEqual(ui.bundles, [], 'the English wait has passed and the bundle is still held');
  await ui.clock.advance(1200);
  assert.deepEqual(ui.bundles, ['1']);
  assert.ok(mounted(ui));
});

test('a cached answer to an optional name-tag read does not mark the explorer as updating', async t => {
  const network = 'testnet', key = path => `xeris:explorer:verified:v1:${network}:${encodeURIComponent(path)}`;
  const store = new Map([[key('/v2/validators'), JSON.stringify({version: 1, network, path: '/v2/validators', observedAtMs: Date.now() - 3 * 86_400_000, value: {data: []}})]]);
  const storage = {getItem: name => store.get(name) ?? null, setItem: (name, value) => store.set(name, value), removeItem: name => store.delete(name)};
  let tagApi;
  const labels = {createLabels: ({api}) => { tagApi = api; return {load: () => api.validators(), label: () => null, subscribe: () => () => {}}; }};
  const ui = page(t, {storage, bundle: renderingBundle(), experienceImport: async path => path === './labels.mjs' ? labels : null,
    fetchImpl: async path => path.endsWith('/v2/block/slot/27201') ? checkpointResponse(network) : new Response('busy', {status: 503})});
  if (!ui) return;
  await ui.started; await ui.clock.advance(400);
  assert.ok(tagApi, 'the name-tag module received its read access');
  assert.ok(ui.fetches.some(path => path.endsWith('/v2/validators')));
  assert.equal(ui.document.documentElement.dataset.freshness, 'live');
  assert.equal(ui.text('network-status'), 'Testnet · Live');
  assert.equal(ui.clock.pending().filter(delay => delay === 5000).length, 0, 'no 5-second recovery probe');
  // The same cached answer for a view's own read does mark the page.
  await ui.window.XerisExplorerAPI.validators();
  assert.equal(ui.document.documentElement.dataset.freshness, 'delayed');
  assert.equal(ui.text('network-status'), 'Testnet · Updating');
  assert.match(ui.text('network-freshness'), /^Last verified \d+[smh] ago$/, 'the age does not repeat the network status');
});

test('an answer the CDN shared longer does not move the Updated line back while live', async t => {
  const network = 'testnet';
  // Stats straight from the function; the validators list from the CDN, 9 seconds old.
  const answer = (value, extra = {}) => new Response(JSON.stringify(value), {status: 200,
    headers: {'content-type': 'application/json', 'x-xeris-network': network, ...extra}});
  const ui = page(t, {bundle: renderingBundle(), fetchImpl: async path => {
    if (path.endsWith('/v2/block/slot/27201')) return checkpointResponse(network);
    if (path.endsWith('/v2/validators')) return answer({success: true, data: []}, {'x-xeris-observed-at': String(Date.now() - 9500), age: '9'});
    return answer({success: true, data: {current_slot: 9, validator_count: 3}}, {'x-xeris-observed-at': String(Date.now())});
  }});
  if (!ui) return;
  await ui.started; await ui.clock.advance(400);
  await ui.window.XerisExplorerAPI.stats();
  assert.equal(ui.text('network-freshness'), 'Updated 0s ago');
  await ui.window.XerisExplorerAPI.validators();
  assert.equal(ui.document.documentElement.dataset.freshness, 'live');
  assert.equal(ui.text('network-freshness'), 'Updated 0s ago', 'the newest read time stays');
});

test('the startup guard shows a Refresh message when bootstrap.mjs fails or never starts', t => {
  const shell = build(); if (shell.skip) return t.skip(shell.skip);
  const source = readFileSync(join(shell.out, 'startup-guard.js'), 'utf8');
  for (const mode of ['error', 'timeout', 'started']) {
    const {document} = fakeDocument(shell.html);
    const timers = [], reloads = [], assigned = [];
    const window = {listeners: [], addEventListener(type, listener, capture) { this.listeners.push({type, listener, capture}); }};
    const location = {href: 'https://explorer.example/tokens?network=testnet', reload: () => reloads.push(1), assign: href => assigned.push(href)};
    window.window = window;
    vm.runInNewContext(source, {window, document, location, URL, setTimeout: run => timers.push(run), clearTimeout: () => {}});
    if (mode === 'started') window.XerisExplorerStarted = true;
    if (mode === 'error') {
      const listener = window.listeners.find(entry => entry.type === 'error' && entry.capture).listener;
      listener({target: {tagName: 'SCRIPT', src: 'https://explorer.example/theme-core.js'}});
      assert.equal(document.getElementById('root').childElementCount, 0, 'another file failing is not this guard\'s business');
      listener({target: {tagName: 'SCRIPT', src: 'https://explorer.example/bootstrap.mjs'}});
    } else timers.forEach(run => run());
    const heading = document.getElementById('root').querySelector('h1');
    if (mode === 'started') { assert.equal(heading, null); continue; }
    assert.equal(heading.textContent, 'The explorer could not be loaded', mode);
    assert.equal(document.getElementById('startup-loader').hidden, true);
    document.getElementById('root').querySelector('button').dispatch('click');
    assert.equal(reloads.length, 1);
    const mainnet = document.getElementById('network-selector').querySelectorAll('button')[0];
    mainnet.dispatch('click', {currentTarget: mainnet});
    assert.deepEqual(assigned, ['/tokens?network=mainnet']);
  }
});

// ---- the experience layer on its own ----
function fakeReact() {
  const renders = [];
  return {renders, createElement: (type, props) => ({type, props}),
    useState: initial => [initial, update => renders.push(update)], useEffect: effect => { effect(); }};
}

test('each optional module starts on its own; a stalled one only removes its own feature', async () => {
  const clock = fakeClock(), mountedFooter = [], held = deferred();
  const modules = {
    footer: {mountFooter: options => mountedFooter.push(options)},
    'site-links': new Promise(() => {}),        // never answers
    glossary: held.promise,
  };
  const experience = startExperience({api: {}, network: 'testnet', document: null, importModule: path => {
    const name = path.slice(2, -4);
    return name in modules ? modules[name] : Promise.reject(new Error('missing'));
  }, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, deadlineMs: 3000});
  let ready = false; void experience.ready.then(() => { ready = true; });
  await clock.advance(2_900);
  assert.equal(ready, false); assert.equal(mountedFooter.length, 0);
  await clock.advance(200);
  assert.equal(ready, true, 'the layer is ready once each module arrived or passed its own deadline');
  assert.equal(mountedFooter.length, 1, 'the footer does not wait for its links forever');
  assert.deepEqual(mountedFooter[0].links, []);
  // A module that arrives late still upgrades views already on screen.
  const React = fakeReact(), kit = experience.kit(React);
  const before = kit.Term({children: 'Stake'});
  const Plain = before.type;
  const Term = props => ({glossaryTerm: props.children});
  held.resolve({createGlossary: () => ({Term, Hint: () => null})});
  await clock.advance(0);
  assert.ok(React.renders.length > 0, 'mounted terms were asked to render again');
  const after = kit.Term({children: 'Stake'});
  assert.notEqual(after.type, Plain);
  assert.equal(after.type, Term);
  assert.equal(experience.kit(React), kit, 'views keep one kit object for the life of the page');
});

test('values in the reader\'s currency appear when the money modules arrive after the views', async () => {
  const clock = fakeClock(), money = {start() {}, refresh: async () => {}, subscribe() {}, unitPrice: () => ({text: '$0.01'})};
  const views = deferred();
  const experience = startExperience({api: {accountPrice: async () => null}, network: 'mainnet', document: null,
    importModule: async path => path === './money.mjs' ? {createMoney: () => money} : path === './money-views.mjs' ? views.promise : null,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout});
  const React = fakeReact(), kit = experience.kit(React);
  await clock.advance(0);
  assert.equal(kit.money, money);
  assert.equal(kit.useMoney(), money);
  const Fiat = () => 'value';
  views.resolve({createMoneyViews: () => ({useMoney: () => money, Fiat, XrsWithFiat: () => null})});
  await clock.advance(0);
  assert.equal(kit.Fiat({raw: '1'}).type, Fiat);
});

test('the kit draws "No price" from the money views once they arrive, and nothing before', async () => {
  const clock = fakeClock(), money = {start() {}, refresh: async () => {}, subscribe() {}, unitPrice: () => null};
  const views = deferred();
  const experience = startExperience({api: {accountPrice: async () => null}, network: 'mainnet', document: null,
    importModule: async path => path === './money.mjs' ? {createMoney: () => money} : path === './money-views.mjs' ? views.promise : null,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout});
  const React = fakeReact(), kit = experience.kit(React);
  await clock.advance(0);
  assert.equal(typeof kit.NoPrice, 'function');
  const before = kit.NoPrice({reason: 'not-found'});
  assert.equal(before.type({reason: 'not-found'}), null, 'until the money views arrive it draws nothing');
  const NoPrice = ({reason}) => `no price: ${reason}`;
  views.resolve({createMoneyViews: () => ({useMoney: () => money, Fiat: () => null, XrsWithFiat: () => null, NoPrice})});
  await clock.advance(0);
  assert.equal(kit.NoPrice({reason: 'too-small'}).type, NoPrice);
  assert.equal(fallbackKit().NoPrice({reason: 'closed'}), null);
});

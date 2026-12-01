#!/usr/bin/env node
// Quality gate for the whole explorer. Loads every page in every theme at every
// width in a real browser, one load at a time, and records what a careful reviewer
// would look for: script errors, sideways overflow, cut-off text, text that is hard
// to read against its background, controls nobody can name, reach or see focus on,
// and leftovers of broken money and time rendering (NaN, undefined, a bare "$").
//
//   NODE_PATH=$(npm root -g) node scripts/qa-matrix.mjs [--out <dir>] [--pages a,b]
//     [--themes light,dark] [--widths 1360,820,390] [--network mainnet|testnet]
//     [--currency EUR] [--lang es] [--shots]
//
// Writes <out>/report.json, prints a summary and exits 1 when anything failed.
// scripts/qa-matrix.md explains every check.
import {createRequire} from 'node:module';
import {mkdir, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAINNET_PAGES = ['/', '/transactions', '/account/8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj',
  '/tx/2DbuhMZLxsRxQkSUiYrnhkHbuPR4hTmRszVjiRTFKqsyAXAgqKNVd5DpT2ch23c9bp5dFU36DGCw8FmX7wX2Moqz', '/block/186363',
  '/balances', '/watchlist', '/tokens', '/token/xeris_usdc', '/pools', '/contracts', '/contract/xrs-xusdc-mainnet-v1',
  '/validators', '/validator/6Y4eJNvkhNoRgxYNEw93TtNvWYHKp3jvomzfVwsby6XH', '/stats', '/history/blocks',
  // The token pages. Each exists on the real Mainnet at any size: the Xeris list, a token search (on Mainnet a name
  // gets "Name search is not available right now" until the archive has its token routes), and a later page of the
  // Tokens list, opened from a shared link ("25 tokens, starting after xeris_usdc").
  '/tokens?show=list', '/tokens?q=MVMNT', '/tokens?after=xeris_usdc'];
// The account, transaction, block and history pages above exist on Mainnet only.
const TESTNET_PAGES = ['/', '/transactions', '/balances', '/watchlist', '/tokens', '/pools', '/contracts', '/validators', '/stats',
  // A launch token with its page, a token search and a pool that is not the XRS / xUSDC price pool: these exist on
  // Testnet (the MVMNT launch) and not on Mainnet, so they are loaded only in a Testnet run. Testnet has no pager.
  '/tokens?show=list', '/tokens?q=MVMNT', '/token/lp_mvmnt_764612', '/contract/lp_mvmnt_764612_xrs_pool'];
// --stand-in: the Mainnet pages again, plus records that exist only in a stand-in node with a large token registry
// (its MVMNT launch, a copy of xUSDC, a pool that is not the price pool, and Pools with more than 25 pools, so /pools has
// a pager). The stand-in is scripts/scale-preview.mjs, a separate preview server; qa-matrix.md lists the records
// these pages rely on. On the real Mainnet, or behind the plain preview.mjs, these
// pages answer "not found", so they are never loaded by default.
// The last five show what the archive's token tables add (the stand-in answers them in the state SCALE_ARCHIVE names): another
// order of the Tokens list, one maker's tokens, a token with movements and a price chart, its pool, and a wallet with a long
// list of tokens.
const STAND_IN_PAGES = [...MAINNET_PAGES, '/token/lp_zmvmnt_764612', '/contract/lp_zmvmnt_764612_xrs_pool', '/token/copy_xusdc',
  '/tokens?q=xUSDC', '/tokens?after=aaa_first',
  '/tokens?order=newest', '/tokens?maker=GeTRV7R78XAptvQzN1a54Lz5ZEhbjubJVJtePjHhxpB5', '/token/lp_zbig_aaaaaa',
  '/contract/lp_zbig_aaaaaa_xrs_pool', '/account/13XeyKzfPpQjxPnhcP3JKbTLjFE8JCuoNYdX1La5aF4z'];
const THEMES = ['light', 'dark'], NETWORKS = ['mainnet', 'testnet'];
const STORAGE = {theme: 'xeris:explorer:theme', currency: 'xeris:explorer:currency', lang: 'xeris:explorer:language'};
// Checks in report order. "focus" and "targets" need a keyboard and a phone width; the rest run on every load.
const CHECKS = ['load', 'errors', 'overflow', 'clipped', 'contrast', 'contrast-unknown', 'names', 'alt', 'labels', 'targets', 'focus', 'keyboard', 'leftovers', 'notices'];
const LEVELS = ['fail', 'warn', 'info'];
// The experience layer loads these on their own and works without any of them, so a
// 404 for one is a missing feature, not a broken page. Everything else must load.
const REQUIRED_MODULES = new Set(['bootstrap', 'experience', 'network', 'explorer-api', 'view-loaders', 'navigation',
  'history-client', 'history-views', 'chain-time', 'connection-recovery', 'accounts', 'activity']);
const PHONE_WIDTH = 480, VIEWPORT_HEIGHTS = [[480, 844], [1024, 1180], [Infinity, 900]];

const HELP = `Usage: NODE_PATH=$(npm root -g) node scripts/qa-matrix.mjs [options]

  --out <dir>          where report.json and shots/ go (default $QA_MATRIX_OUT or <tmp>/xeris-qa-matrix)
  --pages a,b          paths to load (default: ${MAINNET_PAGES.length} Mainnet pages; ${TESTNET_PAGES.length} on Testnet)
  --stand-in           Mainnet against a stand-in node (not in this repository; see qa-matrix.md):
                       also loads ${STAND_IN_PAGES.length - MAINNET_PAGES.length} pages whose records exist only there
  --themes light,dark  themes to force (default both)
  --widths 1360,820,390  viewport widths in CSS px (default all three)
  --network mainnet|testnet  (default mainnet)
  --currency EUR       show values in this currency (saved choice, as the footer control sets it)
  --lang es            read the site in this language
  --shots              save a full-page screenshot of every load into <out>/shots
  --base <url>         site to test (default $QA_MATRIX_BASE or http://127.0.0.1:8770)
  --pause <ms>         rest between loads (default 400; three times that when the page changes)
  --settle <ms>        extra wait after the network goes quiet (default 1200)
  --tabs <n>           Tab presses for the focus check (default 8, 0 to skip)
  --top <n>            offenders listed per check in the console summary (default 8)
  --tolerate-upstream  report 429/5xx answers from the data proxy as warnings, not failures

Exit code: 0 clean, 1 failures found, 2 the run itself could not be carried out.`;

function parseArguments(argv) {
  const options = {out: process.env.QA_MATRIX_OUT || path.join(os.tmpdir(), 'xeris-qa-matrix'), pages: null, themes: THEMES, widths: [1360, 820, 390],
    network: 'mainnet', currency: null, lang: null, shots: false, base: process.env.QA_MATRIX_BASE || 'http://127.0.0.1:8770',
    pause: 400, settle: 1200, tabs: 8, top: 8, tolerateUpstream: false, standIn: false, help: false};
  const list = value => value.split(',').map(item => item.trim()).filter(Boolean);
  const whole = (name, value, min) => { const number = Number(value); if (!Number.isInteger(number) || number < min) throw new Error(`--${name} needs a whole number of at least ${min}`); return number; };
  for (let index = 0; index < argv.length; index++) {
    let [flag, value] = argv[index].split(/=(.*)/s, 2);
    if (!flag.startsWith('--')) throw new Error(`Unexpected argument: ${argv[index]}`);
    const name = flag.slice(2);
    if (name === 'help') { options.help = true; continue; }
    if (name === 'shots') { options.shots = value === undefined || value !== 'false'; continue; }
    if (name === 'stand-in') { options.standIn = value === undefined || value !== 'false'; continue; }
    if (name === 'tolerate-upstream') { options.tolerateUpstream = value === undefined || value !== 'false'; continue; }
    if (value === undefined) value = argv[++index];
    if (value === undefined || value === '') throw new Error(`--${name} needs a value`);
    if (name === 'out') options.out = path.resolve(value);
    else if (name === 'pages') options.pages = list(value).map(page => page.startsWith('/') ? page : '/' + page);
    else if (name === 'themes') options.themes = list(value);
    else if (name === 'widths') options.widths = list(value).map(width => whole('widths', width, 240));
    else if (name === 'network') options.network = value;
    else if (name === 'currency') options.currency = value.toUpperCase();
    else if (name === 'lang') options.lang = value.toLowerCase();
    else if (name === 'base') options.base = value.replace(/\/+$/, '');
    else if (name === 'pause') options.pause = whole(name, value, 0);
    else if (name === 'settle') options.settle = whole(name, value, 0);
    else if (name === 'tabs') options.tabs = whole(name, value, 0);
    else if (name === 'top') options.top = whole(name, value, 0);
    else throw new Error(`Unknown option: ${flag}`);
  }
  if (!NETWORKS.includes(options.network)) throw new Error('--network must be mainnet or testnet');
  for (const theme of options.themes) if (!THEMES.includes(theme)) throw new Error('--themes takes light and/or dark');
  if (options.currency && !/^[A-Z]{3,5}$/.test(options.currency)) throw new Error('--currency takes a code such as EUR');
  if (options.lang && !/^[a-z]{2,3}$/.test(options.lang)) throw new Error('--lang takes a code such as es');
  if (options.standIn && options.network !== 'mainnet') throw new Error('--stand-in stands in for the Mainnet node; leave out --network testnet');
  options.pages ||= options.network === 'testnet' ? TESTNET_PAGES : options.standIn ? STAND_IN_PAGES : MAINNET_PAGES;
  if (!options.pages.length || !options.themes.length || !options.widths.length) throw new Error('Nothing to test: pages, themes and widths must each name at least one');
  new URL(options.base);
  return options;
}

// ---------------------------------------------------------------------------
// In the page. This function is sent to the browser as text, so it uses nothing
// from this file. It only reads the page; it never changes it.
// ---------------------------------------------------------------------------
function installAudit() {
  if (window.__qaMatrix) return;
  const doc = document, root = doc.documentElement, FAR = 1e7;
  const SKIPPED_TAGS = new Set(['script', 'style', 'noscript', 'template', 'option', 'optgroup', 'title', 'desc', 'textarea']);
  const INTERACTIVE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], ' +
    '[role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"], [tabindex]:not([tabindex^="-"])';
  const tidy = (value, max = 90) => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); return text.length > max ? text.slice(0, max - 1) + '…' : text; };
  const round = (value, places = 2) => Math.floor(value * 10 ** places) / 10 ** places;

  // ---- where an element is: a short path shared by repeated rows, and an exact selector for one of them ----
  const plain = name => /^[A-Za-z_][\w-]*$/.test(name);
  const stableId = el => { const id = el.getAttribute('id'); return id && plain(id) && id.length <= 40 && !/\d{3}/.test(id) ? id : null; };
  function segment(el) {
    if (el === doc.body) return 'body';
    const id = stableId(el), classes = [...el.classList].filter(plain).slice(0, 2);
    return el.localName + (id ? '#' + id : classes.length ? '.' + classes.join('.') : '');
  }
  function pathOf(el, depth = 5) {
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== root && parts.length < depth; node = node.parentElement) {
      parts.unshift(segment(node));
      if (node === doc.body || stableId(node)) break;
    }
    return parts.join(' > ');
  }
  function locatorOf(el) {
    const parts = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node === root) { parts.unshift('html'); break; }
      if (node === doc.body) { parts.unshift('body'); break; }
      const id = stableId(node);
      if (id && doc.querySelectorAll('#' + id).length === 1) { parts.unshift('#' + id); break; }
      const same = node.parentElement ? [...node.parentElement.children].filter(child => child.localName === node.localName) : [node];
      parts.unshift(node.localName + (same.length > 1 ? `:nth-of-type(${same.indexOf(node) + 1})` : ''));
    }
    return parts.join(' > ');
  }

  // ---- colours ----
  const colours = new Map();
  let probe = null;
  /** Any CSS colour the browser reports -> [r, g, b, alpha] in sRGB, or null. */
  function parseColour(text) {
    if (!text) return null;
    if (colours.has(text)) return colours.get(text);
    let result = null;
    const rgb = /^rgba?\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)[\s,]+(-?[\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(text);
    const srgb = rgb ? null : /^color\(srgb\s+(-?[\d.e-]+)\s+(-?[\d.e-]+)\s+(-?[\d.e-]+)(?:\s*\/\s*([\d.e-]+)(%?))?\s*\)$/.exec(text);
    const alpha = match => match[4] === undefined ? 1 : match[5] ? Number(match[4]) / 100 : Number(match[4]);
    const channel = value => Math.min(255, Math.max(0, value));
    if (rgb) result = [channel(Number(rgb[1])), channel(Number(rgb[2])), channel(Number(rgb[3])), alpha(rgb)];
    else if (srgb) result = [channel(srgb[1] * 255), channel(srgb[2] * 255), channel(srgb[3] * 255), alpha(srgb)];
    else {
      // Anything else (oklch, lab, color-mix results ...): let the browser paint one pixel and read it back.
      try {
        probe ||= Object.assign(doc.createElement('canvas'), {width: 1, height: 1}).getContext('2d', {willReadFrequently: true});
        probe.fillStyle = '#000'; probe.fillStyle = text; const onBlack = probe.fillStyle;
        probe.fillStyle = '#fff'; probe.fillStyle = text;
        if (onBlack === probe.fillStyle) {
          probe.clearRect(0, 0, 1, 1); probe.fillRect(0, 0, 1, 1);
          const pixel = probe.getImageData(0, 0, 1, 1).data;
          result = [pixel[0], pixel[1], pixel[2], pixel[3] / 255];
        }
      } catch { result = null; }
    }
    colours.set(text, result);
    return result;
  }
  const linear = value => { value /= 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
  const luminance = colour => 0.2126 * linear(colour[0]) + 0.7152 * linear(colour[1]) + 0.0722 * linear(colour[2]);
  const hex = colour => '#' + [0, 1, 2].map(index => Math.round(colour[index]).toString(16).padStart(2, '0')).join('');
  const same = (a, b) => Math.abs(a[0] - b[0]) < 0.6 && Math.abs(a[1] - b[1]) < 0.6 && Math.abs(a[2] - b[2]) < 0.6;
  const swatch = box => same(box.lo, box.hi) ? hex(box.lo) : `${hex(box.lo)}..${hex(box.hi)}`;

  // A background is kept as a box of colours: the darkest and lightest value each
  // channel can take behind the text. A flat colour is a box of one point. A gradient
  // widens the box to cover all its stops, which is exact enough to say "always
  // readable" or "never readable" without guessing what is under each letter.
  const mix = (top, alpha, under) => alpha * top + (1 - alpha) * under;
  const paintColour = (box, colour) => ({lo: box.lo.map((under, index) => mix(colour[index], colour[3], under)),
    hi: box.hi.map((under, index) => mix(colour[index], colour[3], under))});
  function paintGradient(box, stops, covers) {
    // Unless it certainly covers the element, what was underneath may still show.
    const lo = covers ? [255, 255, 255] : box.lo.slice(), hi = covers ? [0, 0, 0] : box.hi.slice();
    for (const stop of stops) for (let index = 0; index < 3; index++) {
      lo[index] = Math.min(lo[index], mix(stop[index], stop[3], box.lo[index]));
      hi[index] = Math.max(hi[index], mix(stop[index], stop[3], box.hi[index]));
    }
    return {lo, hi};
  }
  function splitLayers(value) {
    const layers = []; let depth = 0, start = 0;
    for (let index = 0; index < value.length; index++) {
      const character = value[index];
      if (character === '(') depth++; else if (character === ')') depth--;
      else if (character === ',' && depth === 0) { layers.push(value.slice(start, index).trim()); start = index + 1; }
    }
    layers.push(value.slice(start).trim());
    return layers;
  }
  const COLOUR_FUNCTION = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)/g;
  /** The colour stops of a plain sRGB gradient, or null for anything that cannot be bounded (an image, another colour space). */
  function gradientStops(layer) {
    if (!/^(?:repeating-)?(?:linear|radial|conic)-gradient\(/.test(layer)) return null;
    if (/\bin\s+(?!srgb[\s,])[a-z-]+/.test(layer.replace(COLOUR_FUNCTION, ''))) return null;
    const stops = (layer.match(COLOUR_FUNCTION) || []).map(parseColour);
    return stops.length && stops.every(Boolean) ? stops : null;
  }
  const nth = (list, index) => { const items = splitLayers(list || ''); return items[index % items.length] || ''; };

  /** Everything worked out about one rendering of the page. Styles change (focus, theme), so nothing outlives a call. */
  function session() {
    const styles = new WeakMap(), rects = new WeakMap(), clips = new WeakMap(), backs = new WeakMap(), shown = new WeakMap();
    const style = el => { let value = styles.get(el); if (!value) { value = getComputedStyle(el); styles.set(el, value); } return value; };
    const rect = el => { let value = rects.get(el); if (!value) { value = el.getBoundingClientRect(); rects.set(el, value); } return value; };
    const darkCanvas = matchMedia('(prefers-color-scheme: dark)').matches && /\bdark\b/.test(style(root).colorScheme || '');
    const canvas = darkCanvas ? [18, 18, 18] : [255, 255, 255];
    const BASE = {lo: canvas, hi: canvas, unknown: null, sticky: null, groups: []};

    /** Paints one element's own background layers over what is behind it. */
    function paintBackground(state, cs, box) {
      const colour = parseColour(cs.backgroundColor);
      if (colour && colour[3] > 0) {
        Object.assign(state, paintColour(state, colour));
        if (colour[3] >= 0.999) state.unknown = null;
      }
      const image = cs.backgroundImage;
      if (!image || image === 'none') return;
      const layers = splitLayers(image);
      for (let index = layers.length - 1; index >= 0; index--) {
        const layer = layers[index];
        if (layer === 'none') continue;
        const stops = gradientStops(layer), repeat = nth(cs.backgroundRepeat, index), size = nth(cs.backgroundSize, index);
        if (stops) {
          const covers = size === 'auto' && /^repeat/.test(repeat) && stops.every(stop => stop[3] >= 0.999);
          Object.assign(state, paintGradient(state, stops, covers));
          if (covers) state.unknown = null;
          continue;
        }
        // A small fixed-size picture that does not repeat is an icon (a select's arrow), not a backdrop for text.
        const pixels = /^([\d.]+)px(?: ([\d.]+)px)?$/.exec(size);
        const icon = repeat === 'no-repeat' && pixels && Number(pixels[1]) <= 48 && Number(pixels[2] ?? pixels[1]) <= 48 &&
          (!box || box.width > Number(pixels[1]) * 2);
        if (!icon) state.unknown = /url\(/.test(layer) ? 'background image' : 'background the tool cannot read';
      }
    }
    /** What is painted behind an element's own text: {lo, hi, unknown, sticky, groups}. */
    function backdrop(el) {
      if (!el || el.nodeType !== 1) return BASE;
      let state = backs.get(el);
      if (state) return state;
      const parent = backdrop(el.parentElement), cs = style(el);
      state = {lo: parent.lo, hi: parent.hi, unknown: parent.unknown, sticky: parent.sticky, groups: parent.groups};
      const opacity = Number(cs.opacity);
      // An element with opacity is painted as a whole, then blended with what was there before.
      if (opacity < 1) state.groups = parent.groups.concat({opacity, lo: parent.lo, hi: parent.hi, unknown: parent.unknown});
      if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') state.sticky = 'blend mode';
      if (cs.filter && /brightness|contrast|grayscale|hue-rotate|invert|saturate|sepia|opacity/.test(cs.filter)) state.sticky = 'colour filter';
      const clipsToText = cs.webkitBackgroundClip === 'text' || cs.backgroundClip === 'text';
      if (!clipsToText) paintBackground(state, cs, rect(el));
      // A pseudo-element stretched over most of the element is a backdrop too.
      for (const which of ['::before', '::after']) {
        const pseudo = getComputedStyle(el, which);
        if (!pseudo.content || pseudo.content === 'none' || pseudo.content === 'normal') continue;
        if (pseudo.position !== 'absolute' && pseudo.position !== 'fixed') continue;
        if (pseudo.backgroundImage === 'none' && !(parseColour(pseudo.backgroundColor)?.[3] > 0)) continue;
        const box = rect(el), width = parseFloat(pseudo.width), height = parseFloat(pseudo.height);
        if (!(width >= box.width / 2 && height >= box.height / 2)) continue;
        const layer = {lo: state.lo, hi: state.hi, unknown: state.unknown};
        paintBackground(layer, pseudo, null);
        const strength = Number(pseudo.opacity);
        state.lo = state.lo.map((under, index) => Math.min(under, mix(layer.lo[index], strength, under)));
        state.hi = state.hi.map((under, index) => Math.max(under, mix(layer.hi[index], strength, under)));
        if (layer.unknown && strength > 0) state.unknown = layer.unknown;
      }
      backs.set(el, state);
      return state;
    }
    /** Carries colours out through every enclosing opacity group, innermost first. */
    function through(box, groups) {
      let lo = box.lo, hi = box.hi, unknown = null;
      for (let index = groups.length - 1; index >= 0; index--) {
        const group = groups[index];
        lo = lo.map((value, channel) => mix(value, group.opacity, group.lo[channel]));
        hi = hi.map((value, channel) => mix(value, group.opacity, group.hi[channel]));
        if (group.unknown) unknown = group.unknown;
      }
      return {lo, hi, unknown};
    }
    /** Contrast of text colours `ink` (a box, before opacity groups) on backdrop `state`. */
    function contrast(ink, state) {
      const text = through(ink, state.groups), behind = through(state, state.groups);
      const textLight = [luminance(text.lo), luminance(text.hi)], behindLight = [luminance(behind.lo), luminance(behind.hi)];
      const most = Math.max((textLight[1] + 0.05) / (behindLight[0] + 0.05), (behindLight[1] + 0.05) / (textLight[0] + 0.05));
      const least = textLight[0] > behindLight[1] ? (textLight[0] + 0.05) / (behindLight[1] + 0.05)
        : behindLight[0] > textLight[1] ? (behindLight[0] + 0.05) / (textLight[1] + 0.05) : 1;
      return {reason: state.sticky || state.unknown || text.unknown || behind.unknown, exact: same(text.lo, text.hi) && same(behind.lo, behind.hi),
        least, most, colour: swatch(text), background: swatch(behind)};
    }

    /**
     * The region in which an element's content can be seen. Ancestors that hide
     * overflow narrow it; ancestors that scroll open it again, because their content
     * can be brought into view. `hidden` means nothing inside can be seen at all.
     */
    const OPEN = {left: -FAR, right: FAR, top: -FAR, bottom: FAR, hidden: false, clipper: null};
    function clipFor(el) {
      if (!el || el === doc.body || el === root) return OPEN;
      let clip = clips.get(el);
      if (clip) return clip;
      const cs = style(el);
      clip = cs.position === 'fixed' ? OPEN : clipFor(el.parentElement);
      const x = cs.overflowX, y = cs.overflowY;
      if (!clip.hidden && (x !== 'visible' || y !== 'visible') && el instanceof HTMLElement && cs.display !== 'inline' && cs.display !== 'contents') {
        const box = rect(el), left = box.left + el.clientLeft, top = box.top + el.clientTop, right = left + el.clientWidth, bottom = top + el.clientHeight;
        const cuts = value => value === 'hidden' || value === 'clip';
        if (Math.min(right, clip.right) - Math.max(left, clip.left) < 2 || Math.min(bottom, clip.bottom) - Math.max(top, clip.top) < 2) {
          clip = {...clip, hidden: true};   // collapsed, or the one-pixel box of text meant for screen readers only
        } else {
          clip = {left: x === 'visible' ? clip.left : cuts(x) ? Math.max(clip.left, left) : -FAR,
            right: x === 'visible' ? clip.right : cuts(x) ? Math.min(clip.right, right) : FAR,
            top: y === 'visible' ? clip.top : cuts(y) ? Math.max(clip.top, top) : -FAR,
            bottom: y === 'visible' ? clip.bottom : cuts(y) ? Math.min(clip.bottom, bottom) : FAR,
            hidden: false, clipper: x === 'visible' ? clip.clipper : cuts(x) ? el : null};
        }
      }
      clips.set(el, clip);
      return clip;
    }
    function isShown(el) {
      let value = shown.get(el);
      if (value === undefined) {
        value = el.checkVisibility ? el.checkVisibility({checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true})
          : Boolean(el.offsetWidth || el.getClientRects().length);
        if (value && /^rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)$/.test(style(el).clip)) value = false;
        if (value && clipFor(el).hidden) value = false;
        shown.set(el, value);
      }
      return value;
    }
    const blockOf = el => { let node = el; while (node && node !== doc.body && (!(node instanceof HTMLElement) || /^(inline|contents)$/.test(style(node).display))) node = node.parentElement; return node || doc.body; };
    return {style, rect, backdrop, contrast, clipFor, isShown, blockOf};
  }

  // ---- accessible names (the common cases of the accessible-name computation) ----
  function spokenText(node, depth = 0) {
    if (depth > 12) return '';
    let text = '';
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { text += child.nodeValue; continue; }
      if (child.nodeType !== 1 || child.getAttribute('aria-hidden') === 'true') continue;
      const cs = getComputedStyle(child);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const label = child.getAttribute('aria-label');
      if (label && label.trim()) text += ' ' + label + ' ';
      else if (child.localName === 'img' || child.localName === 'area') text += ' ' + (child.getAttribute('alt') || '') + ' ';
      else if (child.localName === 'svg') text += ' ' + (child.querySelector(':scope > title')?.textContent || '') + ' ';
      else if (child.localName === 'input' && !/^(hidden|password|checkbox|radio)$/.test(child.type)) text += ' ' + child.value + ' ';
      else text += ' ' + spokenText(child, depth + 1) + ' ';
    }
    return text.replace(/\s+/g, ' ').trim();
  }
  const referenced = el => (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => doc.getElementById(id)).filter(Boolean)
    .map(node => node.getAttribute('aria-label') || spokenText(node)).join(' ').trim();
  const attribute = (el, name) => (el.getAttribute(name) || '').trim();
  /** A label a screen reader announces for a form control. A placeholder is a hint, not a label. */
  const controlLabel = el => referenced(el) || attribute(el, 'aria-label') || [...(el.labels || [])].map(label => spokenText(label)).join(' ').trim() || attribute(el, 'title');
  function accessibleName(el) {
    const given = referenced(el) || attribute(el, 'aria-label');
    if (given) return given;
    const tag = el.localName;
    if (tag === 'img' || tag === 'area') return attribute(el, 'alt') || attribute(el, 'title');
    if (tag === 'input') {
      if (/^(button|submit|reset)$/.test(el.type)) return el.value || (el.type === 'button' ? '' : el.type);
      if (el.type === 'image') return attribute(el, 'alt') || attribute(el, 'title');
      return controlLabel(el) || attribute(el, 'placeholder');
    }
    if (tag === 'select' || tag === 'textarea') return controlLabel(el) || attribute(el, 'placeholder');
    if (tag === 'svg') return (el.querySelector(':scope > title')?.textContent || '').trim() || attribute(el, 'title');
    return spokenText(el) || attribute(el, 'title');
  }

  // ---- leftovers of broken rendering ----
  const TOKENS = [['NaN', /(?<![A-Za-z])NaN(?![A-Za-z])/], ['undefined', /\bundefined\b/], ['null', /\bnull\b/], ['Infinity', /\bInfinity\b/],
    ['[object', /\[object\b/], ['N/A', /(?<![A-Za-z])N\/A(?![A-Za-z])/i], ['Invalid Date', /\bInvalid Date\b/]];
  // A currency sign with no amount on either side ("$", "$—", "€ "). "R$ 5", "5 €" and "2,62 M €" are
  // amounts; "$XRS", "$ USD" and a unit in brackets such as "Price ($)" are labels, not amounts.
  const SIGN = '[$€£¥₹₩₺₽₦₫₱₪₴฿₿Ξ]', GAP = '[\\s\\u00a0\\u202f\\u2009]?';
  const BARE_SIGN = new RegExp(`(?<!\\d${GAP}(?:[\\p{L}.]{1,6}${GAP})?)(?<![(\\[/])${SIGN}(?!${GAP}[-−+<~≈]?${GAP}\\.?\\d)(?!${GAP}[A-Za-z])(?![)\\]/])`, 'u');
  const HAS_SIGN = new RegExp(SIGN, 'u');
  const leftoversIn = text => TOKENS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);

  function audit(options) {
    const S = session(), body = doc.body, viewport = root.clientWidth;
    const pageWidth = Math.max(root.scrollWidth, body.scrollWidth);
    const found = new Map();
    /** Records a finding once per (check, key); repeats only raise its count. */
    function add(check, level, key, el, data) {
      const id = `${check}|${level}|${key}`, existing = found.get(id);
      if (existing) { existing.count++; return existing; }
      const entry = {check, level, ...(el ? {path: pathOf(el)} : {}), ...data, ...(el ? {locator: locatorOf(el)} : {}), count: 1};
      found.set(id, entry);
      return entry;
    }
    const stats = {viewport, pageWidth, pageHeight: Math.max(root.scrollHeight, body.scrollHeight), elements: 0, textNodes: 0, textChecked: 0, interactive: 0};
    const pageClips = /^(hidden|clip)$/.test(S.style(root).overflowX) || /^(hidden|clip)$/.test(S.style(body).overflowX);
    const explained = new Set();    // elements a clipped-text finding already points at

    // ---- sideways overflow of the whole page ----
    if (pageWidth - viewport > 1) {
      const escapes = el => {
        const box = S.rect(el);
        if (box.width < 1 || box.height < 1 || box.right <= viewport + 1 || S.style(el).position === 'fixed' || !S.isShown(el)) return false;
        for (let node = el.parentElement; node && node !== body; node = node.parentElement) if (S.style(node).overflowX !== 'visible') return false;
        return true;
      };
      const culprits = [...body.querySelectorAll('*')].filter(el => el instanceof HTMLElement && escapes(el)).filter(el => !el.parentElement || el.parentElement === body || !escapes(el.parentElement));
      add('overflow', 'fail', 'page', null, {kind: 'page', text: `The page is ${Math.round(pageWidth - viewport)}px wider than the ${viewport}px viewport`, by: Math.round(pageWidth - viewport)});
      for (const el of culprits.slice(0, 12)) add('overflow', 'fail', pathOf(el), el, {kind: 'element', text: tidy(el.innerText || el.localName), by: Math.round(S.rect(el).right - viewport)});
    }

    // ---- every visible text node: contrast, cut-off text, leftovers ----
    const verdicts = new WeakMap(), blockText = new WeakMap();
    function inkOf(el) {
      const cs = S.style(el), svg = !(el instanceof HTMLElement);
      if (svg && !el.closest('text')) return null;
      const colour = parseColour(svg ? cs.fill : cs.webkitTextFillColor || cs.color);
      if (!colour) return null;
      if (colour[3] >= 0.05) return {colour};
      // Transparent letters showing a background through them: the gradient is the text colour.
      for (let node = el, depth = 0; node && depth < 6; node = node.parentElement, depth++) {
        const host = S.style(node);
        if (host.webkitBackgroundClip !== 'text' && host.backgroundClip !== 'text') continue;
        const stops = host.backgroundImage === 'none' ? [] : splitLayers(host.backgroundImage).map(gradientStops);
        return stops.length && stops.every(Boolean) ? {stops: stops.flat()} : {reason: 'text filled with an image'};
      }
      return null;   // invisible on purpose
    }
    function verdictFor(el) {
      let verdict = verdicts.get(el);
      if (verdict) return verdict;
      const cs = S.style(el), size = parseFloat(cs.fontSize), weight = Number(cs.fontWeight) || (cs.fontWeight === 'bold' ? 700 : 400);
      const large = size >= 24 || (size >= 18.66 && weight >= 700), required = large ? 3 : 4.5, ink = inkOf(el);
      const font = `${round(size, 1)}px/${weight}`;
      if (!ink || el.closest(':disabled, [aria-disabled="true"]')) verdict = {status: 'skip'};
      else if (ink.reason) verdict = {status: 'unknown', reason: ink.reason, required, font};
      else {
        const state = S.backdrop(el);
        const box = ink.stops ? paintGradient(state, ink.stops, true) : paintColour(state, ink.colour);
        const result = S.contrast(box, state);
        verdict = {required, font, colour: result.colour, background: result.background};
        if (result.reason) Object.assign(verdict, {status: 'unknown', reason: result.reason});
        else if (result.least >= required) Object.assign(verdict, {status: 'pass', ratio: round(result.least)});
        else if (result.most < required) Object.assign(verdict, {status: 'fail', ratio: round(result.exact ? result.least : result.most)}, result.exact ? {} : {range: [round(result.least), round(result.most)]});
        else Object.assign(verdict, {status: 'unknown', reason: 'gradient', range: [round(result.least), round(result.most)]});
      }
      verdicts.set(el, verdict);
      return verdict;
    }
    const passes = new Map();
    function reportContrast(el, verdict, text, suffix = '') {
      if (verdict.status === 'pass') {
        const key = `${pathOf(el)}${suffix}|${verdict.colour}|${verdict.background}`;
        if (!passes.has(key)) passes.set(key, {el, ratio: verdict.ratio, required: verdict.required, colour: verdict.colour, background: verdict.background, font: verdict.font, text, path: pathOf(el) + suffix});
      } else if (verdict.status === 'fail') {
        const entry = add('contrast', 'fail', `${pathOf(el)}${suffix}|${verdict.colour}|${verdict.background}`, el,
          {text, ratio: verdict.ratio, required: verdict.required, colour: verdict.colour, background: verdict.background, ...(verdict.range ? {range: verdict.range} : {}), font: verdict.font});
        if (suffix && entry.count === 1) entry.path += suffix;
      } else if (verdict.status === 'unknown') {
        const entry = add('contrast-unknown', 'warn', `${pathOf(el)}${suffix}|${verdict.colour}|${verdict.reason}`, el,
          {text, reason: verdict.reason, required: verdict.required, ...(verdict.colour ? {colour: verdict.colour} : {}), ...(verdict.range ? {background: verdict.background, range: verdict.range} : {}), font: verdict.font});
        if (suffix && entry.count === 1) entry.path += suffix;
      }
    }
    const truncationLevel = (text, el) => {
      // A long unbroken identifier shortened with "…" is a convention; a shortened label or amount is lost meaning.
      if (/^\S{16,}$/.test(text.trim())) return 'info';
      for (let node = el, depth = 0; node && depth < 3; node = node.parentElement, depth++) if (node.title || node.getAttribute('aria-label')) return 'warn';
      return 'fail';
    };
    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT), range = doc.createRange(), wordRange = doc.createRange();
    const lineCount = boxes => new Set([...boxes].filter(box => box.width > 0.5 && box.height > 0.5).map(box => Math.round(box.top))).size;
    // Scripts written without spaces between words may break lines anywhere.
    const UNSPACED = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.nodeValue;
      if (!/\S/.test(value)) continue;
      const el = node.parentElement;
      if (!el || SKIPPED_TAGS.has(el.localName) || !S.isShown(el)) continue;
      range.selectNodeContents(node);
      const clip = S.clipFor(el), isHTML = el instanceof HTMLElement;
      const block = isHTML ? S.blockOf(el) : null, blockBox = block && block !== body ? S.rect(block) : null;
      let visible = false, cut = 0, lost = false, spill = 0, edge = 0;
      const lineBoxes = range.getClientRects();
      for (const box of lineBoxes) {
        if (box.width < 0.5 || box.height < 0.5 || box.right <= 0 || box.bottom + scrollY <= 0) continue;
        if (Math.min(box.bottom, clip.bottom) - Math.max(box.top, clip.top) < 1) continue;
        if (Math.min(box.right, clip.right) - Math.max(box.left, clip.left) < 1) { if (clip.clipper) lost = true; continue; }
        visible = true;
        cut = Math.max(cut, box.right - clip.right, clip.left - box.left);
        if (blockBox) spill = Math.max(spill, box.right - blockBox.right, blockBox.left - box.left);
        if (clip.right === FAR && !clip.clipper && pageClips) edge = Math.max(edge, box.right - viewport);
      }
      const text = tidy(value);
      if (isHTML && (cut > 1.5 || (lost && !visible))) {
        const clipper = clip.clipper, ellipsis = S.style(clipper).textOverflow === 'ellipsis' || (block && S.style(block).textOverflow === 'ellipsis');
        const kind = !visible ? 'hidden' : ellipsis ? 'ellipsis' : 'cut';
        explained.add(clipper);
        add('clipped', kind === 'ellipsis' ? truncationLevel(value, el) : 'fail', `${kind}|${pathOf(clipper)}`, clipper, {kind, text, ...(visible ? {hiddenPx: Math.round(cut)} : {})});
      } else if (isHTML && visible && spill > 1.5 && block && S.style(block).overflowX === 'visible' && S.style(el).position !== 'absolute') {
        explained.add(block);
        add('clipped', 'fail', `spill|${pathOf(block)}`, block, {kind: 'spill', text, hiddenPx: Math.round(spill)});
      }
      if (isHTML && visible && edge > 1.5) add('clipped', 'fail', `edge|${pathOf(el)}`, el, {kind: 'page edge', text, hiddenPx: Math.round(edge)});
      if (!visible) continue;
      // An ordinary word broken across lines: the column is too narrow for its text. Identifiers and numbers may wrap anywhere.
      if (isHTML && blockBox && lineBoxes.length > 1 && S.style(el).hyphens !== 'auto' && !UNSPACED.test(value) && lineCount(lineBoxes) > 1) {
        let worst = 1, checked = 0;
        for (const word of value.matchAll(/\S+/g)) {
          if (!/^\(?[\p{L}'’]{2,24}[.,:;!?)]*$/u.test(word[0])) continue;
          wordRange.setStart(node, word.index); wordRange.setEnd(node, word.index + word[0].length);
          worst = Math.max(worst, lineCount(wordRange.getClientRects()));
          if (worst >= 3 || ++checked >= 60) break;
        }
        if (worst > 1) {
          explained.add(block);
          add('clipped', worst >= 3 ? 'fail' : 'warn', `squeezed|${pathOf(block)}`, block, {kind: 'squeezed', text, lines: worst, width: Math.round(blockBox.width)});
        }
      }
      stats.textNodes++;

      const verdict = verdictFor(el);
      if (verdict.status !== 'skip') { stats.textChecked++; reportContrast(el, verdict, text); }

      const raw = Boolean(el.closest('pre, code, kbd, samp'));   // raw data views print null and friends on purpose
      for (const token of leftoversIn(value)) add('leftovers', raw ? 'info' : 'fail', `${token}|${pathOf(el)}|${text}`, el, {kind: token, text});
      if (HAS_SIGN.test(value) && BARE_SIGN.test(value)) {
        // The amount may sit in a neighbouring element, so look at the text around it before calling the sign bare.
        let bare = true;
        for (let around = el, depth = 0; around && around !== body && depth < 3 && bare; around = around.parentElement, depth++) {
          let joined = blockText.get(around);
          if (joined === undefined) { joined = around.textContent.length <= 400 ? around.textContent : null; blockText.set(around, joined); }
          if (joined === null) break;
          if (!BARE_SIGN.test(joined)) bare = false;
        }
        const around = tidy(S.blockOf(el).textContent);
        if (bare) add('leftovers', raw ? 'info' : 'fail', `sign|${pathOf(el)}|${around}`, el, {kind: 'currency sign without an amount', text: around});
      }
    }
    for (const el of doc.querySelectorAll('[title], [aria-label], [alt], [placeholder]')) {
      if (!S.isShown(el)) continue;
      for (const name of ['title', 'aria-label', 'alt', 'placeholder']) {
        const value = el.getAttribute(name);
        if (value) for (const token of leftoversIn(value)) add('leftovers', 'fail', `${token}|${name}|${pathOf(el)}`, el, {kind: token, text: `${name}="${tidy(value, 70)}"`});
      }
    }
    for (const token of leftoversIn(doc.title)) add('leftovers', 'fail', `${token}|title`, null, {kind: token, text: `page title "${tidy(doc.title, 70)}"`});

    // ---- form controls: their text, their placeholder, and whether either fits ----
    let ruler = null;
    const widthOf = (text, cs) => {
      ruler ||= doc.createElement('canvas').getContext('2d');
      ruler.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      return ruler.measureText(text).width + (parseFloat(cs.letterSpacing) || 0) * text.length;
    };
    for (const el of doc.querySelectorAll('input, textarea, select')) {
      if (el.type === 'hidden' || /^(checkbox|radio|range|color|file|image)$/.test(el.type) || !S.isShown(el) || el.matches(':disabled, [aria-disabled="true"]')) continue;
      const cs = S.style(el), size = parseFloat(cs.fontSize), weight = Number(cs.fontWeight) || 400;
      const required = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5;
      const typed = el.localName === 'select' ? (el.selectedOptions[0]?.textContent || '').trim() : el.value;
      const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const judge = (colour, style, text, suffix) => {
        if (!colour || colour[3] < 0.05) return;
        const state = S.backdrop(el), result = S.contrast(paintColour(state, colour), state);
        const verdict = {required, font: `${round(parseFloat(style.fontSize), 1)}px/${style.fontWeight}`, colour: result.colour, background: result.background};
        if (result.reason) Object.assign(verdict, {status: 'unknown', reason: result.reason});
        else if (result.least >= required) Object.assign(verdict, {status: 'pass', ratio: round(result.least)});
        else if (result.most < required) Object.assign(verdict, {status: 'fail', ratio: round(result.exact ? result.least : result.most)});
        else Object.assign(verdict, {status: 'unknown', reason: 'gradient', range: [round(result.least), round(result.most)]});
        stats.textChecked++;
        reportContrast(el, verdict, tidy(text), suffix);
      };
      if (typed) {
        judge(parseColour(cs.webkitTextFillColor || cs.color), cs, typed, '');
        // A menu whose own text is fully transparent draws its words elsewhere (the header's short type label
        // sits over it on phones), so there is nothing of its own to cut off.
        const unseen = /^(?:rgba?\([^)]*[,/]\s*0(?:\.0+)?%?\s*\)|transparent)$/.test(cs.webkitTextFillColor || cs.color);
        if (el.localName === 'select' && !unseen && widthOf(typed, cs) > room + 1) add('clipped', 'fail', `select|${pathOf(el)}`, el, {kind: 'cut', text: tidy(typed), hiddenPx: Math.round(widthOf(typed, cs) - room)});
      } else if (el.placeholder) {
        const hint = getComputedStyle(el, '::placeholder'), colour = parseColour(hint.webkitTextFillColor || hint.color);
        judge(colour && [colour[0], colour[1], colour[2], colour[3] * Number(hint.opacity || 1)], hint, el.placeholder, '::placeholder');
        const needed = widthOf(el.placeholder, hint);
        if (needed > room + 1) add('clipped', cs.textOverflow === 'ellipsis' ? 'warn' : 'fail', `placeholder|${pathOf(el)}`, el, {kind: 'placeholder', text: tidy(el.placeholder), hiddenPx: Math.round(needed - room)});
      }
    }

    // ---- things people operate: a name, a label, a size worth tapping ----
    const phone = viewport <= options.phoneWidth, minimum = options.minTarget;
    for (const el of doc.querySelectorAll(INTERACTIVE)) {
      if (!S.isShown(el) || el.closest('[aria-hidden="true"], [inert]') || el.matches(':disabled, [aria-disabled="true"]')) continue;
      stats.interactive++;
      const tag = el.localName, control = tag === 'select' || tag === 'textarea' || (tag === 'input' && !/^(button|submit|reset|image)$/.test(el.type));
      const name = accessibleName(el);
      if (control) { if (!controlLabel(el)) add('labels', 'fail', pathOf(el), el, {text: tidy(el.placeholder ? `placeholder "${el.placeholder}"` : el.outerHTML, 100)}); }
      else if (!name) add('names', 'fail', pathOf(el), el, {text: tidy(el.outerHTML, 120)});
      const box = S.rect(el);
      if (!phone || box.width < 1 || box.height < 1 || box.right <= 0 || box.bottom + scrollY <= 0) continue;
      let width = box.width, height = box.height;
      // A checkbox inside its label is tapped through the label; a positioned pseudo-element (a larger
      // invisible hit area, or a link stretched over its card) is part of the target too.
      const label = /^(checkbox|radio)$/.test(el.type) ? el.closest('label') || el.labels?.[0] : null;
      if (label) { const outer = S.rect(label); width = Math.max(width, outer.width); height = Math.max(height, outer.height); }
      for (const which of ['::before', '::after']) {
        const pseudo = getComputedStyle(el, which);
        if (pseudo.content === 'none' || pseudo.content === 'normal' || pseudo.position !== 'absolute' || pseudo.pointerEvents === 'none') continue;
        width = Math.max(width, parseFloat(pseudo.width) || 0); height = Math.max(height, parseFloat(pseudo.height) || 0);
      }
      if (width >= minimum - 0.5 && height >= minimum - 0.5) continue;
      // A link inside a sentence is allowed to be as small as the text around it (WCAG 2.5.8).
      const sentence = tag === 'a' && S.style(el).display === 'inline' && el.parentElement &&
        [...el.parentElement.childNodes].reduce((length, node) => length + (node.nodeType === 3 ? node.nodeValue.trim().length : 0), 0) >= 20;
      const size = `${Math.round(width)}x${Math.round(height)}`;
      add('targets', sentence ? 'info' : 'fail', `${pathOf(el)}|${size}`, el, {...(sentence ? {kind: 'link in a sentence'} : {}), text: tidy(name || el.outerHTML, 70), size, minimum: `${minimum}x${minimum}`});
    }

    // ---- pictures ----
    for (const el of doc.querySelectorAll('img, area, input[type="image"], svg[role="img"], [role="img"]')) {
      if (!S.isShown(el)) continue;
      const native = el.localName === 'img' || el.localName === 'area' || el.localName === 'input';
      if (native ? !el.hasAttribute('alt') && !attribute(el, 'aria-label') && !referenced(el) : !accessibleName(el)) {
        add('alt', 'fail', pathOf(el), el, {text: tidy(el.getAttribute('src') || el.outerHTML, 100)});
      }
    }

    // ---- one pass over every element: mouse-only controls and boxes wider than they show ----
    const boxes = [];
    for (const el of body.querySelectorAll('*')) {
      stats.elements++;
      if (!(el instanceof HTMLElement)) continue;
      const cs = S.style(el);
      if (cs.cursor === 'pointer' && el.parentElement && S.style(el.parentElement).cursor !== 'pointer' && S.isShown(el) &&
          !el.closest(INTERACTIVE + ', label') && !el.querySelector(INTERACTIVE)) {
        add('keyboard', 'warn', pathOf(el), el, {kind: 'mouse only', text: tidy(el.innerText || el.outerHTML, 70)});
      }
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && !/^(auto|scroll)$/.test(cs.overflowX) && !/^(input|textarea|select)$/.test(el.localName) && S.isShown(el)) boxes.push(el);
    }
    // The text checks above already name most of these. What is left overflows without cutting any visible text.
    for (const el of boxes) {
      if (explained.has(el) || [...explained].some(known => known && el.contains(known)) || boxes.some(other => other !== el && el.contains(other))) continue;
      add('clipped', 'info', `box|${pathOf(el)}`, el, {kind: 'box', text: tidy(el.innerText || el.localName, 70), hiddenPx: el.scrollWidth - el.clientWidth});
    }

    // ---- what the page itself says is wrong (context for everything above) ----
    for (const el of doc.querySelectorAll('[role="alert"], #data-notice')) {
      if (S.isShown(el) && el.textContent.trim()) add('notices', 'info', pathOf(el), el, {text: tidy(el.textContent, 140)});
    }
    // The passes with the least to spare: where the next small colour change would fail.
    stats.closestPasses = [...passes.values()].sort((a, b) => a.ratio / a.required - b.ratio / b.required || (a.path < b.path ? -1 : 1)).slice(0, 5)
      .map(({el, ...rest}) => ({...rest, locator: locatorOf(el)}));
    return {findings: [...found.values()], stats};
  }

  // ---- focus ring: what an element looks like with and without keyboard focus ----
  let focused = [];
  const ringOf = el => {
    const cs = getComputedStyle(el), colour = parseColour(cs.outlineColor);
    return {outline: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor} ${cs.outlineOffset}`,
      outlineShows: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 && Boolean(colour) && colour[3] > 0.05,
      shadow: cs.boxShadow, border: `${cs.borderTopColor} ${cs.borderBottomColor} ${cs.borderTopWidth}`, background: `${cs.backgroundColor} ${cs.backgroundImage}`,
      text: `${cs.color} ${cs.textDecorationLine}`};
  };
  const looks = el => [el, el.parentElement, el.parentElement?.parentElement].filter(node => node && node !== doc.body && node !== root).map(ringOf);
  function focusProbe() {
    const el = doc.activeElement;
    if (!el || el === doc.body || el === root) return null;
    if (focused.some(entry => entry.el === el)) return {repeat: true};
    const S = session(), cs = getComputedStyle(el), ring = parseColour(cs.outlineColor);
    // The ring is drawn outside the element (over its parent) unless its offset pulls it inside.
    const state = S.backdrop(parseFloat(cs.outlineOffset) < 0 ? el : el.parentElement || el);
    const ringContrast = ring && ring[3] > 0.05 && !state.unknown && !state.sticky ? S.contrast(paintColour(state, ring), state) : null;
    focused.push({el});
    return {path: pathOf(el), locator: locatorOf(el), text: tidy(accessibleName(el) || el.outerHTML, 70), looks: looks(el),
      ringContrast: ringContrast ? round(ringContrast.most) : null, ringColour: ringContrast ? ringContrast.colour : null, ringBackground: ringContrast ? ringContrast.background : null};
  }
  const focusBaseline = () => focused.map(entry => entry.el.isConnected ? looks(entry.el) : null);
  const focusReset = () => { focused = []; if (doc.activeElement && doc.activeElement !== doc.body) doc.activeElement.blur(); };

  window.__qaMatrix = {audit, focusProbe, focusBaseline, focusReset};
}

// ---------------------------------------------------------------------------
// Driving the browser
// ---------------------------------------------------------------------------
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const heightFor = width => VIEWPORT_HEIGHTS.find(([limit]) => width <= limit)[1];
const LEVEL_ORDER = Object.fromEntries(LEVELS.map((level, index) => [level, index]));
const CHECK_ORDER = Object.fromEntries(CHECKS.map((check, index) => [check, index]));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const findingOrder = (a, b) => CHECK_ORDER[a.check] - CHECK_ORDER[b.check] || LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] ||
  (a.ratio ?? 99) - (b.ratio ?? 99) || compare(a.path || '', b.path || '') || compare(a.kind || '', b.kind || '') || compare(a.text || '', b.text || '');

function slugFor(page) {
  const parts = page.split(/[/?#&=]+/).filter(Boolean).map(part => part.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 12));
  return parts.join('-') || 'home';
}

/** Collects what the page logs and what fails to load while it is open. */
function watch(page, origin, tolerateUpstream) {
  const seen = new Map();
  const note = (kind, level, text, extra = {}) => {
    const key = `${kind}|${text}`, entry = seen.get(key);
    if (entry) entry.count++; else seen.set(key, {check: 'errors', level, kind, text, ...extra, count: 1});
  };
  const local = url => url.startsWith(origin) ? url.slice(origin.length) || '/' : url;
  const optional = url => {
    if (!url.startsWith(origin)) return false;
    const match = /^\/([\w-]+)\.mjs$/.exec(new URL(url).pathname);
    return Boolean(match) && !REQUIRED_MODULES.has(match[1]);
  };
  const failed = new Set(), waiting = new Set();
  let upstream = 0, lastActivity = Date.now();
  const settle = request => { waiting.delete(request); lastActivity = Date.now(); };
  page.on('request', request => { waiting.add(request); lastActivity = Date.now(); });
  page.on('requestfinished', settle);
  /**
   * True once nothing has been requested or awaited for half a second. A request counts as
   * answered when its response starts, so a body the page never finishes reading does not
   * hold the run up.
   */
  async function quiet(timeout) {
    for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
      if (!waiting.size && Date.now() - lastActivity >= 500) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  }
  const busy = (url, status) => url.startsWith(origin) && /^\/(networks|api|\.netlify)\//.test(new URL(url).pathname) && (status === 429 || status >= 500);
  page.on('pageerror', error => note('page error', 'fail', String(error?.message || error).slice(0, 300)));
  page.on('response', response => {
    const status = response.status(), url = response.url();
    settle(response.request());
    if (status < 400) return;
    failed.add(url);
    // The data proxy passing on "slow down" or "unavailable" from the public node: the page may be showing less than usual.
    if (busy(url, status)) { upstream++; note('upstream', tolerateUpstream ? 'warn' : 'fail', `${status} ${local(url)}`, {note: 'the node behind the data proxy was busy; values on this load may be missing'}); return; }
    const missingOptional = status === 404 && optional(url);
    note('http', missingOptional ? 'info' : 'fail', `${status} ${local(url)}`, missingOptional ? {note: 'optional experience module is not built'} : {});
  });
  page.on('requestfailed', request => {
    const url = request.url(), reason = request.failure()?.errorText || 'failed';
    settle(request);
    if (failed.has(url)) return;                     // already recorded with its status
    // A request the page itself gave up on (navigation, a superseded poll) is not a fault.
    note('request', reason === 'net::ERR_ABORTED' ? 'info' : 'fail', `${reason} ${local(url)}`);
  });
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (/^Failed to load resource/.test(text)) return;   // the response listener has it, with the address
    note('console', 'fail', text.slice(0, 300));
  });
  return {findings: () => [...seen.values()], upstreamErrors: () => upstream, quiet};
}

async function checkFocus(page, tabs) {
  const findings = [];
  if (!tabs) return findings;
  await page.evaluate(() => { window.scrollTo(0, 0); window.__qaMatrix.focusReset(); });
  const probes = [];
  for (let press = 0; press < tabs; press++) {
    await page.keyboard.press('Tab');
    await page.waitForTimeout(120);
    const probe = await page.evaluate(() => window.__qaMatrix.focusProbe());
    if (probe?.repeat) break;
    if (probe) probes.push(probe);
  }
  await page.evaluate(() => { document.activeElement?.blur?.(); });
  await page.waitForTimeout(350);
  const rest = await page.evaluate(() => window.__qaMatrix.focusBaseline());
  probes.forEach((probe, index) => {
    const before = rest[index];
    if (!before) return;
    const differs = key => probe.looks.some((look, level) => before[level] && look[key] !== before[level][key]);
    const ring = probe.looks.some((look, level) => look.outlineShows && before[level] && (!before[level].outlineShows || look.outline !== before[level].outline));
    const base = {path: probe.path, text: probe.text, locator: probe.locator, order: index + 1};
    if (ring || differs('shadow')) {
      if (ring && probe.looks[0].outlineShows && probe.ringContrast !== null && probe.ringContrast < 3) {
        findings.push({check: 'focus', level: 'warn', kind: 'faint ring', ...base, ratio: probe.ringContrast, required: 3, colour: probe.ringColour, background: probe.ringBackground, count: 1});
      }
      return;
    }
    const weak = ['border', 'background', 'text'].filter(differs);
    findings.push(weak.length ? {check: 'focus', level: 'warn', kind: `only ${weak.join(' and ')} changes`, ...base, count: 1}
      : {check: 'focus', level: 'fail', kind: 'no visible change', ...base, count: 1});
  });
  if (!probes.length) findings.push({check: 'focus', level: 'warn', kind: 'nothing took focus', text: `Tab was pressed ${tabs} times and focus never left the page body`, count: 1});
  return findings;
}

async function loadOnce(browser, options, origin, job) {
  const {page: target, theme, width} = job, phone = width <= PHONE_WIDTH;
  const url = new URL(target, options.base);
  url.searchParams.set('network', options.network);
  const context = await browser.newContext({viewport: {width, height: heightFor(width)}, deviceScaleFactor: 1, colorScheme: theme, hasTouch: phone, isMobile: phone});
  await context.addInitScript(({keys, theme, currency, lang}) => {
    try {
      localStorage.setItem(keys.theme, theme);
      if (currency) localStorage.setItem(keys.currency, currency);
      if (lang) localStorage.setItem(keys.lang, lang);
    } catch { /* the page still loads; the theme is forced again after load */ }
  }, {keys: STORAGE, theme, currency: options.currency, lang: options.lang});
  const page = await context.newPage(), watcher = watch(page, origin, options.tolerateUpstream), started = Date.now();
  const result = {page: target, theme, width, url: url.href, ok: true, ms: 0, counts: {}, stats: {}, findings: []};
  let findings = [], upstreamBeforeAudit = 0;
  try {
    const response = await page.goto(url.href, {waitUntil: 'load', timeout: 30_000});
    if (response && response.status() >= 400) findings.push({check: 'load', level: 'fail', kind: 'status', text: `The page answered ${response.status()}`, count: 1});
    const quiet = await watcher.quiet(15_000);
    // The explorer marks itself busy while it starts and shows "Loading …" while a view waits for data.
    const ready = await page.waitForFunction(() => {
      const app = document.getElementById('root'), loader = document.getElementById('startup-loader');
      if (app && (app.getAttribute('aria-busy') === 'true' || !app.childElementCount)) return false;
      if (loader && !loader.hidden && getComputedStyle(loader).display !== 'none') return false;
      return !document.querySelector('#root [aria-busy="true"]') && !/Loading[^\n]{0,40}(…|\.\.\.)/.test(document.body.innerText);
    }, null, {timeout: 15_000, polling: 250}).then(() => true, () => false);
    await page.waitForTimeout(options.settle);
    await watcher.quiet(5_000);
    const came = await page.evaluate(name => {
      const before = document.documentElement.dataset.theme || null;
      document.documentElement.dataset.theme = name;
      return document.fonts.ready.then(() => before);
    }, theme);
    if (came && came !== theme) findings.push({check: 'load', level: 'warn', kind: 'theme', text: `The saved ${theme} theme was not applied: the page came up ${came} and was switched for the checks`, count: 1});
    await page.waitForTimeout(came === theme ? 150 : 600);
    if (!ready) {
      const state = await page.evaluate(() => (document.getElementById('loading-title')?.offsetParent ? document.getElementById('loading-title').textContent : '') ||
        (/Loading[^\n]{0,40}(…|\.\.\.)/.exec(document.body.innerText) || [''])[0]);
      findings.push({check: 'load', level: 'fail', kind: 'still loading', text: `The page had not finished loading after 15s${state ? `: "${state}"` : ''}`, count: 1});
    }
    upstreamBeforeAudit = watcher.upstreamErrors();
    await page.evaluate(installAudit);
    const audit = await page.evaluate(settings => window.__qaMatrix.audit(settings), {phoneWidth: PHONE_WIDTH, minTarget: 40});
    findings.push(...audit.findings);
    result.stats = {...audit.stats, networkQuiet: quiet};
    if (options.shots) {
      const file = path.join('shots', `${job.slug}__${theme}__${width}.png`), height = Math.min(audit.stats.pageHeight, 12_000);
      await page.screenshot({path: path.join(options.out, file), fullPage: true, animations: 'disabled',
        clip: {x: 0, y: 0, width: Math.max(width, Math.min(audit.stats.pageWidth, 4000)), height}});
      result.screenshot = file;
    }
    findings.push(...await checkFocus(page, options.tabs));
  } catch (error) {
    findings.push({check: 'load', level: 'fail', kind: 'crashed', text: String(error?.message || error).split('\n')[0].slice(0, 300), count: 1});
  } finally {
    findings.push(...watcher.findings());
    await context.close().catch(() => {});
  }
  result.findings = findings.sort(findingOrder);
  for (const level of LEVELS) result.counts[level] = {};
  for (const finding of result.findings) result.counts[finding.level][finding.check] = (result.counts[finding.level][finding.check] || 0) + 1;
  result.ok = !Object.keys(result.counts.fail).length;
  result.ms = Date.now() - started;
  return {result, upstreamErrors: upstreamBeforeAudit};
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
/** The same finding seen on many loads, listed once with where it was seen. */
function aggregate(results, options) {
  const groups = new Map();
  for (const result of results) for (const finding of result.findings) {
    const key = [finding.check, finding.level, finding.kind || '', finding.path || '', finding.colour || '', finding.background || '', finding.path ? '' : finding.text].join('|');
    let group = groups.get(key);
    if (!group) {
      const {locator, count, order, ...rest} = finding;
      group = {...rest, example: {page: result.page, theme: result.theme, width: result.width, ...(locator ? {locator} : {})}, pages: new Set(), themes: new Set(), widths: new Set(), loads: 0, occurrences: 0};
      groups.set(key, group);
    }
    group.pages.add(result.page); group.themes.add(result.theme); group.widths.add(result.width);
    group.loads++; group.occurrences += finding.count || 1;
  }
  return [...groups.values()].map(group => ({...group, pages: options.pages.filter(page => group.pages.has(page)),
    themes: options.themes.filter(theme => group.themes.has(theme)), widths: options.widths.filter(width => group.widths.has(width))}))
    .sort((a, b) => findingOrder(a, b) || b.loads - a.loads);
}

function buildReport(options, results, startedAt, complete) {
  const totals = {loads: results.length, failedLoads: results.filter(result => !result.ok).length};
  for (const level of LEVELS) {
    totals[level] = {};
    for (const check of CHECKS) {
      const count = results.reduce((sum, result) => sum + (result.counts[level][check] || 0), 0);
      if (count) totals[level][check] = count;
    }
  }
  const summary = aggregate(results, options);
  totals.distinct = Object.fromEntries(LEVELS.map(level => [level, summary.filter(item => item.level === level).length]));
  return {tool: 'qa-matrix', version: 1, complete, startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt,
    base: options.base, network: options.network, currency: options.currency, lang: options.lang,
    pages: options.pages, themes: options.themes, widths: options.widths, totals, summary, results};
}

const colourOn = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => colourOn ? `\x1b[${code}m${text}\x1b[0m` : text;
const countsLine = counts => CHECKS.filter(check => counts[check]).map(check => `${check} ${counts[check]}`).join(' · ');

function describe(item) {
  const where = `[${item.themes.join(',')} · ${item.widths.join(',')} · ${item.pages.length === 1 ? item.pages[0].slice(0, 28) : item.pages.length + ' pages'}]`;
  const what = item.check === 'contrast' ? `${item.ratio}:1 (needs ${item.required})  ${item.colour} on ${item.background}  ${item.font}`
    : item.check === 'contrast-unknown' ? `${item.reason}${item.range ? ` ${item.range[0]}–${item.range[1]}:1` : ''}`
    : item.check === 'targets' ? item.size
    : item.check === 'focus' && item.ratio ? `${item.kind} ${item.ratio}:1`
    : item.hiddenPx ? `${item.kind} ${item.hiddenPx}px` : item.kind === 'squeezed' ? `squeezed into ${item.width}px` : item.kind || '';
  return `    ${what ? what + '  ' : ''}${item.text ? JSON.stringify(item.text.slice(0, 60)) + '  ' : ''}${item.path || ''}  ${paint(2, where)}`;
}

function printSummary(report, options) {
  const {totals, summary} = report;
  console.log(`\nTotals: ${totals.loads} loads, ${totals.failedLoads} with failures, ${(report.durationMs / 1000).toFixed(0)}s`);
  console.log(`  ${'check'.padEnd(18)}${'fail'.padStart(6)}${'warn'.padStart(6)}${'info'.padStart(6)}   distinct failures`);
  for (const check of CHECKS) {
    const row = LEVELS.map(level => totals[level][check] || 0);
    if (!row.some(Boolean)) continue;
    const distinct = summary.filter(item => item.check === check && item.level === 'fail').length;
    console.log(`  ${check.padEnd(18)}${row.map(value => String(value || '·').padStart(6)).join('')}   ${distinct || '·'}`);
  }
  // How much room the page has: the text that passes contrast by the smallest margin anywhere in the run.
  const tightest = report.results.flatMap(result => (result.stats.closestPasses || []).slice(0, 1).map(pass => ({...pass, where: `${result.page} ${result.theme} ${result.width}`})))
    .sort((a, b) => a.ratio / a.required - b.ratio / b.required)[0];
  if (tightest) console.log(`  tightest contrast pass: ${tightest.ratio}:1 (needs ${tightest.required})  ${tightest.colour} on ${tightest.background}  ${JSON.stringify(tightest.text.slice(0, 40))}  ${tightest.path}  ${paint(2, `[${tightest.where}]`)}`);
  if (options.top) for (const level of ['fail', 'warn']) for (const check of CHECKS) {
    const items = summary.filter(item => item.check === check && item.level === level);
    if (!items.length) continue;
    console.log(`\n${paint(level === 'fail' ? 31 : 33, level.toUpperCase())} ${check} — ${items.length} distinct${items.length > options.top ? `, first ${options.top}` : ''}`);
    for (const item of items.slice(0, options.top)) console.log(describe(item));
  }
}

async function main() {
  let options;
  try { options = parseArguments(process.argv.slice(2)); } catch (error) { console.error(`${error.message}\n\n${HELP}`); return 2; }
  if (options.help) { console.log(HELP); return 0; }
  const origin = new URL(options.base).origin;
  try { await fetch(options.base, {signal: AbortSignal.timeout(8000)}); }
  catch { console.error(`Nothing answers at ${options.base}. Start the preview (npm run dev) or pass --base.`); return 2; }
  let chromium;
  try { ({chromium} = createRequire(import.meta.url)('playwright')); }
  catch { console.error('Playwright was not found. Run with NODE_PATH=$(npm root -g) so the global install is visible.'); return 2; }

  await mkdir(options.shots ? path.join(options.out, 'shots') : options.out, {recursive: true});
  const jobs = [], slugs = new Map();
  for (const page of options.pages) {
    let slug = slugFor(page);
    if ([...slugs.values()].includes(slug)) slug += `-${slugs.size + 1}`;
    slugs.set(page, slug);
    for (const theme of options.themes) for (const width of options.widths) jobs.push({page, theme, width, slug});
  }
  console.log(`qa-matrix  ${options.base}  network=${options.network}${options.currency ? `  currency=${options.currency}` : ''}${options.lang ? `  lang=${options.lang}` : ''}`);
  console.log(`${options.pages.length} pages × ${options.themes.length} themes × ${options.widths.length} widths = ${jobs.length} loads, one at a time`);

  const startedAt = Date.now(), results = [], reportFile = path.join(options.out, 'report.json');
  const save = complete => writeFile(reportFile, JSON.stringify(buildReport(options, results, startedAt, complete), null, 1) + '\n');
  const browser = await chromium.launch();
  let stopped = false;
  const stop = () => { stopped = true; };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    let previous = null;
    const stubborn = new Set();
    for (const job of jobs) {
      if (stopped) break;
      if (previous) await sleep(previous.page === job.page ? options.pause : options.pause * 3);
      if (job.page !== previous?.page) console.log(`\n${job.page}`);
      let attempt = await loadOnce(browser, options, origin, job);
      const busy = attempt.result.findings.filter(finding => finding.kind === 'upstream').map(finding => finding.text);
      if (attempt.upstreamErrors && !stopped && !busy.every(text => stubborn.has(text))) {
        // The public node asked us to slow down, or stumbled. Wait, then give the page one more chance.
        // An address that fails again is left alone for the rest of the run.
        await sleep(5000);
        attempt = await loadOnce(browser, options, origin, job);
        attempt.result.retried = {because: busy};
        for (const finding of attempt.result.findings) if (finding.kind === 'upstream') stubborn.add(finding.text);
      }
      const {result} = attempt;
      results.push(result);
      const fail = countsLine(result.counts.fail), warn = countsLine(result.counts.warn);
      console.log(`  ${job.theme.padEnd(5)} ${String(job.width).padStart(4)}  ${result.ok ? paint(32, 'ok  ') : paint(31, 'FAIL')}  ${fail || '—'}${warn ? paint(2, `   (warn: ${warn})`) : ''}  ${paint(2, (result.ms / 1000).toFixed(1) + 's' + (result.retried ? ' retried' : ''))}`);
      if (job.page !== jobs[results.length]?.page) await save(false);
      previous = job;
    }
  } finally {
    await browser.close().catch(() => {});
  }
  const complete = results.length === jobs.length;
  await save(complete);
  const report = buildReport(options, results, startedAt, complete);
  printSummary(report, options);
  console.log(`\nReport: ${reportFile}${options.shots ? `\nShots:  ${path.join(options.out, 'shots')} (${results.filter(result => result.screenshot).length})` : ''}`);
  if (!complete) { console.log(`Stopped early: ${results.length} of ${jobs.length} loads were run.`); return 2; }
  return report.totals.failedLoads ? 1 : 0;
}

process.exitCode = await main().catch(error => { console.error(error); return 2; });

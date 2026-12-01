// The main views are a compiled bundle that cannot be re-authored, so language is
// applied to what is rendered: the English text on the page is the key. A catalog
// maps English to one language with exact strings plus a few anchored patterns for
// text that carries numbers. Addresses, hashes and numbers are never translated.
import {DEFAULT_LANGUAGE, languageByCode, matchLanguage, localeFor} from './languages.mjs';

const MAX_STRINGS = 6000, MAX_TEXT = 600, MAX_PATTERNS = 300, MAX_PATTERN_SOURCE = 300, MAX_BYTES = 1_048_576;
// Patterns are for short text with numbers in it; long paragraphs are exact strings.
const MAX_PATTERN_INPUT = 300, REMEMBERED_PATTERN_RESULTS = 2000, MAX_DEPTH = 2000;
/** Attributes whose text a reader sees or hears. data-label is the column name in the phone table layout. */
export const TRANSLATED_ATTRIBUTES = Object.freeze(['title', 'placeholder', 'aria-label', 'alt', 'data-label']);
const ATTRIBUTE_SET = new Set(TRANSLATED_ATTRIBUTES);
const OBSERVE = Object.freeze({subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...TRANSLATED_ATTRIBUTES]});

const LETTER = /\p{L}/u;
// A base58 or hex run this long is an address, hash or signature, never a word.
const IDENTIFIER = /[0-9A-HJ-NP-Za-km-z]{20,}/;
// A shortened identifier such as "7xKXtg2C…9rQmPz4T", unless both halves are plain words.
const SHORTENED = /^([0-9A-HJ-NP-Za-km-z]{4,})(?:…|\.{3})([0-9A-HJ-NP-Za-km-z]{4,})$/, WORD = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/;
// "2026-11-29 23:57:43 UTC" reads the same in every language.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?: ?(?:UTC|GMT|Z))?$/;

/** One spelling for lookups: outer space removed, inner runs of space made a single space. */
export const normalizeSource = text => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
function translatableKey(key) {
  if (!key || key.length > MAX_TEXT || !LETTER.test(key) || IDENTIFIER.test(key) || TIMESTAMP.test(key)) return false;
  const shortened = SHORTENED.exec(key);
  return !shortened || (WORD.test(shortened[1]) && WORD.test(shortened[2]));
}
/** True for text a catalog may translate: it has letters and is not chain data, a number or a timestamp. */
export const isTranslatable = text => typeof text === 'string' && text.length <= MAX_TEXT * 4 && translatableKey(normalizeSource(text));

// Text on the page includes whatever a stranger wrote on chain, so a pattern must fail
// fast on any line. Two shapes do not. A repeated group whose inside can match the same
// text in more than one way, such as (a+)+, ((a+)b?)* or (a|ab){9}, can take minutes on
// one short line: a group that is repeated may hold no repeat, optional part or choice
// of its own, at any depth; only an exact count like \d{3} is allowed inside it. And each
// ".+" multiplies the ways a line can be split: on the longest line a pattern is tried
// on, four cost tens of milliseconds and five cost seconds. This catches the usual slow
// shapes; it is not a proof that a pattern is fast.
const EXACT_COUNT = /^\{\d+\}/, MAX_WILDCARDS = 4;
/** Why this pattern could be very slow, or '' when it is not one of the known slow shapes. */
function slowShape(source) {
  const open = [];
  let inClass = false, wildcards = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index], next = source[index + 1];
    if (char === '\\') index++;
    else if (inClass) inClass = char !== ']';
    else if (char === '[') inClass = true;
    else if (char === '(') { open.push(false); if (next === '?') index++; }
    else if (char === ')') {
      const loose = open.pop() === true;
      if (loose && (next === '*' || next === '+' || next === '{')) return 'repeats a group that holds a repeat, an optional part or a choice, which can be very slow';
      if (loose && open.length) open[open.length - 1] = true;
    } else {
      const counted = char === '{' && !EXACT_COUNT.test(source.slice(index, index + 8));
      if (open.length && (char === '*' || char === '+' || char === '?' || char === '|' || counted)) open[open.length - 1] = true;
      if (char === '.' && (next === '*' || next === '+' || (next === '{' && !EXACT_COUNT.test(source.slice(index + 1, index + 9)))) && ++wildcards > MAX_WILDCARDS)
        return 'has more than four ".+" or ".*", which can be very slow';
    }
  }
  return '';
}
const ESCAPED_END = /(?:^|[^\\])(?:\\\\)*\\\$$/, GROUP = /\$([1-9])/g, SAFE_REPLACE = /^(?:[^$]|\$[1-9])*$/;

/** A compiled {regex, replace}, or the reason this pattern cannot be used. */
function compilePattern(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.match !== 'string' || typeof entry.replace !== 'string') return 'needs a "match" and a "replace"';
  const {match, replace} = entry;
  if (match.length > MAX_PATTERN_SOURCE || replace.length > MAX_TEXT) return 'is too long';
  if (match.length < 3 || !match.startsWith('^') || !match.endsWith('$') || ESCAPED_END.test(match)) return 'must start with ^ and end with $';
  if (!replace.trim() || !SAFE_REPLACE.test(replace)) return 'replace may only hold text and $1 to $9';
  const slow = slowShape(match);
  if (slow) return slow;
  // Wrapped so every alternative has to match the whole text, not just one end of it.
  const body = `^(?:${match.slice(1, -1)})$`;
  let regex = null, groups = 0;
  for (const flags of ['u', '']) {
    try { regex = new RegExp(body, flags); groups = new RegExp(body + '|', flags).exec('').length - 1; break; }
    catch { regex = null; }
  }
  if (!regex) return 'is not a valid expression';
  for (const [, digit] of replace.matchAll(GROUP)) if (Number(digit) > groups) return 'uses a group the match does not have';
  return {regex, replace};
}

/**
 * Checks a catalog file and returns {code, strings: Map, patterns: [{regex, replace}], skipped}.
 * A file of the wrong shape, language or size throws. A pattern that cannot be used
 * is left out and listed in `skipped`, so one bad pattern never costs a whole language.
 */
export function validateCatalog(value, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Language file is not a catalog');
  if (typeof code !== 'string' || !code || value.code !== code) throw new Error('Language file is for a different language');
  const source = value.strings === undefined ? {} : value.strings, list = value.patterns === undefined ? [] : value.patterns;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('Language file strings are not a list of text');
  if (!Array.isArray(list)) throw new Error('Language file patterns are not a list');
  const entries = Object.entries(source);
  if (entries.length > MAX_STRINGS) throw new Error('Language file has too many strings');
  if (list.length > MAX_PATTERNS) throw new Error('Language file has too many patterns');
  const strings = new Map(), patterns = [], skipped = [];
  for (const [key, text] of entries) {
    if (typeof text !== 'string' || key.length > MAX_TEXT || text.length > MAX_TEXT) throw new Error('Language file has a string that is not text or is too long');
    // An empty translation means "not translated yet": the English stays.
    const from = normalizeSource(key), to = text.trim();
    if (from && to) strings.set(from, to);
  }
  list.forEach((entry, index) => {
    const compiled = compilePattern(entry);
    if (typeof compiled === 'string') skipped.push(Object.freeze({index, reason: compiled}));
    else patterns.push(Object.freeze(compiled));
  });
  return Object.freeze({code, strings, patterns: Object.freeze(patterns), skipped: Object.freeze(skipped)});
}

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]{0,39})\}/g;
/** Replaces {name} from params; a name with no usable value stays as written. */
function fill(text, params) {
  if (!params || typeof params !== 'object') return text;
  return text.replace(PLACEHOLDER, (whole, name) => {
    try {
      const value = Object.hasOwn(params, name) ? params[name] : undefined;
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' ? String(value) : whole;
    } catch { return whole; }
  });
}

const JOINED = ' · ', MAX_JOINED_PARTS = 4;
// In a browser tab's name, a part a page wraps in U+2068 ... U+2069 (first-strong isolate, pop directional
// isolate) is chain text, such as a token's symbol: it is never looked up, so a symbol called "Verified" or
// "Price" stays as its creator wrote it. A " · " inside such a part does not split it.
const OPENS_ISOLATE = /[⁦-⁨]/, CLOSES_ISOLATE = '⁩', ISOLATES = /[⁦-⁩]/;
/** The parts of a tab's name, split at " · " outside isolates; null when an isolate is left open or closed unopened. */
function titleParts(key) {
  const parts = [];
  let depth = 0, start = 0;
  for (let index = 0; index < key.length; index++) {
    const character = key[index];
    if (OPENS_ISOLATE.test(character)) depth++;
    else if (character === CLOSES_ISOLATE) { if (--depth < 0) return null; }
    else if (depth === 0 && key.startsWith(JOINED, index)) { parts.push(key.slice(start, index)); start = index + JOINED.length; index = start - 1; }
  }
  if (depth !== 0) return null;
  parts.push(key.slice(start));
  return parts;
}
/** True for a part of a tab's name that holds chain text: it is shown exactly as written. */
const chainPart = piece => ISOLATES.test(piece);
/** The parts of a tab's name holding chain text that the page wrote itself and that may be translated. */
const ownTitleParts = key => (titleParts(key) || []).filter(piece => !chainPart(piece) && translatableKey(piece));
/** (normalized key, patternsOnly) -> translation or null. Null when there is nothing to look up in. */
function createLookup(catalog) {
  const strings = catalog?.strings instanceof Map ? catalog.strings : null;
  const patterns = Array.isArray(catalog?.patterns) ? catalog.patterns.filter(entry => entry?.regex instanceof RegExp && typeof entry.replace === 'string') : [];
  if (!strings?.size && !patterns.length) return null;
  const remembered = new Map();
  const whole = (key, patternsOnly = false) => {
    const exact = patternsOnly ? undefined : strings?.get(key);
    if (typeof exact === 'string' && exact) return exact;
    if (!patterns.length || key.length > MAX_PATTERN_INPUT) return null;
    if (remembered.has(key)) return remembered.get(key);
    let result = null;
    for (const {regex, replace} of patterns) {
      let match = null;
      try { regex.lastIndex = 0; match = regex.exec(key); } catch { match = null; }
      if (!match) continue;
      const text = replace.replace(GROUP, (whole, digit) => match[digit] ?? '');
      if (text.trim()) { result = text; break; }
    }
    if (remembered.size >= REMEMBERED_PATTERN_RESULTS) remembered.delete(remembered.keys().next().value);
    remembered.set(key, result);
    return result;
  };
  // A browser tab's name is made of parts joined by " · " ("Transactions · Xeris Mainnet Beta Explorer").
  // With `joined`, such a text that has no translation of its own is translated part by part; a part
  // with no translation stays as written. Only the tab's name is read this way: anywhere else a part
  // could be somebody's own name (a validator called "Pool"), which must never be translated.
  return (key, patternsOnly = false, joined = false) => {
    // A tab's name that holds chain text is only read part by part, so no exact string or pattern ever sees that text.
    const data = joined && chainPart(key);
    const found = data ? null : whole(key, patternsOnly);
    if (found !== null || !joined || !key.includes(JOINED)) return found;
    const pieces = data ? titleParts(key) : key.split(JOINED);
    if (!pieces || pieces.length > MAX_JOINED_PARTS || pieces.some(piece => !piece.trim())) return null;
    let changed = false;
    const text = pieces.map(piece => {
      if (chainPart(piece)) return piece;
      const part = whole(piece, patternsOnly); if (part !== null) changed = true; return part ?? piece;
    }).join(JOINED);
    return changed ? text : null;
  };
}

/**
 * translate(source) gives the translation, or null when the caller should keep its
 * own text. t(source, params) always gives text: the translation or the source, with
 * {name} filled in afterwards. Neither ever throws.
 */
export const createTranslator = (catalog = null) => translatorFrom(createLookup(catalog));
function translatorFrom(lookup) {
  const translate = (source, options) => {
    if (!lookup || typeof source !== 'string' || source.length > MAX_TEXT * 4) return null;
    const key = normalizeSource(source);
    const joined = options?.joined === true;
    try { return (joined && chainPart(key) ? ownTitleParts(key).length : translatableKey(key)) ? lookup(key, options?.patternsOnly === true, joined) : null; } catch { return null; }
  };
  const t = (source, params) => {
    let text = '';
    try { text = typeof source === 'string' ? source : source == null ? '' : String(source); } catch { /* a value with no text form */ }
    return fill(translate(text) ?? text, params);
  };
  return Object.freeze({translate, t});
}

const ORDINARY = 0, SKIP = 1, LEAF = 2, TIME = 3;
const NEVER_TEXT = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']), CODE_TAGS = new Set(['CODE', 'PRE']);
const attribute = (element, name) => { const value = element.getAttribute?.(name); return typeof value === 'string' ? value : null; };
/** SKIP: leave the element and everything in it alone. LEAF: its own attributes only. TIME: patterns only. */
function classify(element) {
  const tag = String(element.tagName || '').toUpperCase(), choice = attribute(element, 'translate')?.toLowerCase();
  if (NEVER_TEXT.has(tag) || choice === 'no' || attribute(element, 'data-no-translate') !== null) return SKIP;
  const editable = attribute(element, 'contenteditable');
  if (editable !== null && editable.toLowerCase() !== 'false') return SKIP;
  // Code and monospace text is data unless its author marks that one element translate="yes".
  if (choice !== 'yes') {
    const names = attribute(element, 'class');
    if (CODE_TAGS.has(tag) || (names && /(?:^|\s)font-mono(?:\s|$)/.test(names))) return SKIP;
  }
  // What is inside a text box is the reader's own writing; its placeholder is ours.
  if (tag === 'TEXTAREA') return LEAF;
  return tag === 'TIME' && attribute(element, 'datetime') !== null ? TIME : ORDINARY;
}

/** Keeps the space around the English text, which often separates it from a neighbour. */
const withEdges = (source, text) => source.slice(0, source.length - source.trimStart().length) + text + source.slice(source.trimEnd().length);
const SAME_SITE_PATH = /^\/(?![/\\])[A-Za-z0-9._~/-]*$/, JSON_TYPE = /^application\/json\b/i;
// Text that differs only in its numbers or in a shortened identifier is one shape;
// a few examples of each are enough to write a pattern from.
const NUMBER = /\d+(?:[.,:]\d+)*/g, SHORT_IDENTIFIER = /[0-9A-HJ-NP-Za-km-z]{4,}(?:…|\.{3})[0-9A-HJ-NP-Za-km-z]{4,}/g, EXAMPLES_PER_SHAPE = 5;

// A wait that is still pending never keeps a Node process (a test run) open.
const wait = (run, ms) => { const id = setTimeout(run, ms); id?.unref?.(); return id; };

/**
 * The reader's language: remembers the choice, loads its catalog and keeps the page
 * translated as it renders. English needs no catalog. If a catalog cannot be loaded
 * the page simply stays in English.
 */
export function createI18n({storage = null, languages = globalThis.navigator?.languages || [], fetchImpl = globalThis.fetch, document = null,
  base = '/locales/', storageKey = 'xeris:explorer:language', MutationObserver = globalThis.MutationObserver, timeoutMs = 6000,
  setTimer = wait, clearTimer = id => clearTimeout(id), harvestLimit = 20_000} = {}) {
  if (typeof base !== 'string' || !SAME_SITE_PATH.test(base)) throw new TypeError('Language files must come from a path on this site');
  if (typeof storageKey !== 'string' || !storageKey) throw new TypeError('Invalid language storage key');
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 60_000) : 6000;
  const harvestMax = Number.isSafeInteger(harvestLimit) && harvestLimit >= 0 ? harvestLimit : 20_000;
  const preferences = typeof languages === 'string' ? [languages] : Array.isArray(languages) ? [...languages] : [];
  const texts = new WeakMap(), attributes = new WeakMap(), roots = new Set(), seen = new Set(), shapes = new Map();
  const queuedRuns = new Set(), queuedTrees = new Set(), queuedAttributes = new Map();
  let lookup = null, translator = translatorFrom(null), observer = null, generation = 0, ready = null, format = null;

  function stored() {
    try { const value = storage?.getItem?.(storageKey); return typeof value === 'string' && languageByCode(value) ? value : null; }
    catch { return null; }
  }
  let code = stored() ?? matchLanguage(preferences);

  // ---- catalog ----
  async function fetchCatalog(wanted) {
    if (typeof fetchImpl !== 'function') throw new Error('Language files cannot be loaded here');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer, reader;
    const deadline = new Promise((resolve, reject) => { timer = setTimer(() => { try { controller?.abort(); } catch { /* already finished */ } reject(new Error('Language file took too long')); }, waitMs); });
    deadline.catch(() => {});
    try {
      const response = await Promise.race([fetchImpl(base + wanted + '.json',
        {method: 'GET', credentials: 'omit', cache: 'default', redirect: 'error', ...(controller ? {signal: controller.signal} : {})}), deadline]);
      // A missing file can come back as the app's own HTML page with status 200, so the type is checked too.
      if (!response || response.ok !== true || !JSON_TYPE.test(String(response.headers?.get?.('content-type') || '').trim())) throw new Error('Language file is unavailable');
      if (Number(response.headers.get('content-length') || 0) > MAX_BYTES) throw new Error('Language file is too large');
      let body;
      if (response.body?.getReader) {
        reader = response.body.getReader();
        const chunks = []; let size = 0;
        for (;;) {
          const {done, value} = await Promise.race([reader.read(), deadline]);
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BYTES) throw new Error('Language file is too large');
          chunks.push(value);
        }
        const bytes = new Uint8Array(size); let at = 0;
        for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
        body = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
      } else {
        body = await Promise.race([response.text(), deadline]);
        if (typeof body !== 'string' || body.length > MAX_BYTES) throw new Error('Language file is too large');
      }
      return validateCatalog(JSON.parse(body), wanted);
    } catch (error) {
      if (reader) void Promise.resolve().then(() => reader.cancel()).catch(() => {});
      throw error;
    } finally { try { clearTimer(timer); } catch { /* nothing to clear */ } }
  }
  /** What the page is written in right now, for screen readers and fonts. */
  const mark = shown => { try { if (document?.documentElement) document.documentElement.lang = shown; } catch { /* the page works without it */ } };
  function use(catalog) {
    lookup = createLookup(catalog); translator = translatorFrom(lookup);
    flush([], true);
  }
  function begin() {
    const wanted = code, turn = ++generation, current = () => turn === generation;
    mark(wanted);
    if (wanted === DEFAULT_LANGUAGE) { use(null); return Promise.resolve(true); }
    // A language chosen meanwhile makes this answer stale: it is not applied, and ready speaks for the newer choice.
    return fetchCatalog(wanted).then(catalog => { if (current()) use(catalog); return true; },
      () => { if (current()) { use(null); mark(DEFAULT_LANGUAGE); } return false; }).then(value => current() ? value : ready);
  }

  // ---- page ----
  // Looks upward from a node. Null when it is outside every watched root or inside
  // something that must stay as written; otherwise whether only patterns apply.
  function scope(node, own = false, watched = false) {
    let patternsOnly = false;
    for (let at = node, depth = 0; at; at = at.parentNode) {
      if (++depth > MAX_DEPTH) return null;
      if (at.nodeType === 1) {
        const kind = classify(at);
        if (kind === SKIP || (kind === LEAF && !(own && at === node))) return null;
        if (kind === TIME) patternsOnly = true;
      }
      if (roots.has(at)) watched = true;
    }
    return watched ? patternsOnly : null;
  }
  function remember(key) {
    if (seen.has(key) || seen.size >= harvestMax) return;
    const shape = key.replace(SHORT_IDENTIFIER, '@').replace(NUMBER, '#'), count = shapes.get(shape) || 0;
    if (count >= EXAMPLES_PER_SHAPE) return;
    shapes.set(shape, count + 1); seen.add(key);
  }
  /** English source -> the text to show, or null to show the source itself. */
  function render(source, patternsOnly, joined = false) {
    if (source.length > MAX_TEXT * 4) return null;
    const key = normalizeSource(source);
    // Chain text in a tab's name is judged and collected by the page's own parts alone: a symbol that looks
    // like an address does not keep "Token" in English, and no symbol is collected as English to translate.
    if (joined && chainPart(key)) {
      const own = ownTitleParts(key);
      if (!own.length) return null;
      own.forEach(remember);
    } else if (!translatableKey(key)) return null;
    else remember(key);
    const found = lookup ? lookup(key, patternsOnly, joined) : null;
    return found === null ? null : withEdges(source, found);
  }
  // The browser tab's name (the text of <title>) is the one text read part by part.
  const inTitle = node => { try { const parent = node?.parentNode; return String(parent?.tagName || parent?.nodeName || '').toUpperCase() === 'TITLE'; } catch { return false; } };
  // Only text we changed is remembered: {source: the English, written: what we put there}.
  function sourceOfText(node) {
    const value = typeof node.nodeValue === 'string' ? node.nodeValue : '', record = texts.get(node);
    if (!record) return value;
    if (value === record.written) return record.source;
    texts.delete(node);
    return value;
  }
  function putText(node, text) {
    const record = texts.get(node), current = typeof node.nodeValue === 'string' ? node.nodeValue : '';
    const source = record ? record.source : current;
    if (text === null || text === source) {
      if (record) { texts.delete(node); if (current !== source) node.nodeValue = source; }
      return;
    }
    if (record) record.written = text; else texts.set(node, {source, written: text});
    if (current !== text) node.nodeValue = text;
  }
  // The compiled views often build one sentence from several neighbouring text nodes
  // ("Page ", 1, " of ", 5). They are read as one sentence; its translation goes in the
  // first node and the others are emptied, so nothing is added or removed under React.
  function translateRun(nodes, patternsOnly) {
    let source = '';
    for (const node of nodes) source += sourceOfText(node);
    const text = render(source, patternsOnly, inTitle(nodes[0]));
    if (text === null) { for (const node of nodes) putText(node, null); return; }
    putText(nodes[0], text);
    for (let index = 1; index < nodes.length; index++) putText(nodes[index], '');
  }
  function translateAttribute(element, name, patternsOnly) {
    const current = attribute(element, name), records = attributes.get(element);
    let record = records?.get(name);
    if (record && current !== record.written) { records.delete(name); record = undefined; }
    if (current === null) return;
    const source = record ? record.source : current, text = render(source, patternsOnly);
    if (text === null || text === source) {
      if (record) { records.delete(name); if (current !== source) element.setAttribute(name, source); }
      return;
    }
    if (record) record.written = text;
    else if (records) records.set(name, {source, written: text});
    else attributes.set(element, new Map([[name, {source, written: text}]]));
    if (current !== text) element.setAttribute(name, text);
  }
  function translateChildren(parent, patternsOnly, stack) {
    const nodes = parent.childNodes;
    if (!nodes) return;
    let run = null;
    for (let index = 0; index < nodes.length; index++) {
      const child = nodes[index], type = child?.nodeType;
      if (type === 3) (run ||= []).push(child);
      // A comment between two pieces of text does not split the sentence.
      else if (type !== 8) {
        if (run) { translateRun(run, patternsOnly); run = null; }
        if (type === 1 && stack) stack.push(child, patternsOnly);
      }
    }
    if (run) translateRun(run, patternsOnly);
  }
  function walk(top, inherited, visited) {
    const stack = [top, inherited];
    while (stack.length) {
      let patternsOnly = stack.pop();
      const node = stack.pop();
      if (node.nodeType === 1) {
        if (visited.has(node)) continue;
        visited.add(node);
        const kind = classify(node);
        if (kind === SKIP) continue;
        if (kind === TIME) patternsOnly = true;
        if (node.hasAttributes?.() !== false) for (const name of TRANSLATED_ATTRIBUTES) translateAttribute(node, name, patternsOnly);
        if (kind === LEAF) continue;
      } else if (node.nodeType !== 9 && node.nodeType !== 11) continue;
      translateChildren(node, patternsOnly, stack);
    }
  }
  // A change we are told about was made by the page, so what is there now is new English.
  function ingest(records) {
    for (const record of records || []) {
      const target = record?.target;
      if (!target) continue;
      if (record.type === 'characterData') { texts.delete(target); if (target.parentNode) queuedRuns.add(target.parentNode); }
      else if (record.type === 'childList') {
        queuedRuns.add(target);
        for (const node of record.addedNodes || []) if (node?.nodeType === 1) queuedTrees.add(node);
      } else if (record.type === 'attributes' && ATTRIBUTE_SET.has(record.attributeName)) {
        attributes.get(target)?.delete(record.attributeName);
        if (!queuedAttributes.has(target)) queuedAttributes.set(target, new Set());
        queuedAttributes.get(target).add(record.attributeName);
      }
    }
  }
  // Our own writes must never come back to us as page changes, or English would be lost.
  function forgetOwnWrites() {
    if (!observer) return;
    try {
      if (typeof observer.takeRecords === 'function') observer.takeRecords();
      else { observer.disconnect(); for (const root of roots) observer.observe(root, OBSERVE); }
    } catch { /* the next change is still handled */ }
  }
  // The browser reports everything one task changed together, so a render is one pass.
  function flush(records, everything = false) {
    try {
      if (typeof observer?.takeRecords === 'function') ingest(observer.takeRecords());
      ingest(records);
      const visited = new Set();
      if (everything) for (const root of everything === true ? roots : [everything]) {
        const mode = root.parentNode ? scope(root.parentNode, false, true) : false;
        if (mode !== null) walk(root, mode, visited);
      }
      for (const element of queuedTrees) {
        if (visited.has(element)) continue;
        const mode = element.parentNode ? scope(element.parentNode) : null;
        if (mode !== null) walk(element, mode, visited);
      }
      for (const parent of queuedRuns) {
        if (visited.has(parent)) continue;
        const mode = scope(parent);
        if (mode !== null) translateChildren(parent, mode, null);
      }
      for (const [element, names] of queuedAttributes) {
        if (visited.has(element)) continue;
        const mode = scope(element, true);
        if (mode !== null) for (const name of names) translateAttribute(element, name, mode);
      }
    } catch { /* translation is an extra: the page must keep working without it */ }
    finally {
      queuedRuns.clear(); queuedTrees.clear(); queuedAttributes.clear();
      forgetOwnWrites();
    }
  }

  ready = begin();
  return Object.freeze({
    /** The reader's language code. It stays their choice even while its catalog is loading or unavailable. */
    language: () => code,
    /** BCP-47 tag for Intl number and date formatting in that language. */
    locale: () => (format?.code === code ? format : (format = {code, tag: localeFor(code, preferences)})).tag,
    /** Remembers a supported language and starts loading it. True when the language changed; the caller reloads. */
    setLanguage(next) {
      if (typeof next !== 'string' || !languageByCode(next)) return false;
      try { storage?.setItem?.(storageKey, next); } catch { /* the choice still holds for this visit */ }
      if (next === code) return false;
      code = next; ready = begin();
      return true;
    },
    /** Resolves true once the page can be shown in the chosen language, false if it is in English instead. Never rejects. */
    get ready() { return ready; },
    translate: (source, options) => translator.translate(source, options),
    t(source, params) {
      if (typeof source === 'string' && source.length <= MAX_TEXT) { const key = normalizeSource(source); if (translatableKey(key)) remember(key); }
      return translator.t(source, params);
    },
    /** Translates root now and everything rendered inside it later. False when root is not part of a page. */
    observe(root) {
      if (!root || ![1, 9, 11].includes(root.nodeType)) return false;
      if (!roots.has(root)) {
        roots.add(root);
        if (!observer && typeof MutationObserver === 'function') { try { observer = new MutationObserver(records => flush(records)); } catch { observer = null; } }
        try { observer?.observe(root, OBSERVE); } catch { /* still translated once, below */ }
      }
      flush([], root);
      return true;
    },
    /**
     * Stops watching and hands the page back as the page wrote it. A sentence joined from
     * several nodes cannot be left behind: with nobody watching, the first page change to
     * one part of it would show next to a stale translation ("Página 1 de 5" + "2").
     */
    stop() {
      const loaded = lookup;
      lookup = null; flush([], true); lookup = loaded;
      try { observer?.disconnect(); } catch { /* nothing left to stop */ }
      observer = null; roots.clear(); queuedRuns.clear(); queuedTrees.clear(); queuedAttributes.clear();
    },
    /** Sorted English source text seen so far, for building catalogs. Works in every language, English included. */
    harvest: () => [...seen].sort(),
  });
}

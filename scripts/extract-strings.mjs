#!/usr/bin/env node
// Builds locales/source.json: the English source text of every string the explorer
// can show, which is also the lookup key of every translation (see src/i18n.mjs).
//
//   node scripts/extract-strings.mjs                 regenerate locales/source.json
//   node scripts/extract-strings.mjs --report        also list where every string comes from
//   node scripts/extract-strings.mjs --dry-run       show the result without writing it
//   node scripts/extract-strings.mjs --strict        exit 1 when anything needs attention
//   NODE_PATH=$(npm root -g) node scripts/extract-strings.mjs --crawl [--base http://127.0.0.1:8770]
//                                                    also open the running preview and check that
//                                                    everything it shows is covered by the catalog
//   node scripts/extract-strings.mjs --check locales/es.json
//                                                    what a translation is missing or no longer needs
//   node scripts/extract-strings.mjs --stub es       print an empty catalog for a language
//
// HAND-MAINTAINED INPUTS live in scripts/strings.config.json and nowhere else:
//   skipFiles       modules in src/ that hold no text for the reader (every other module is read)
//   uiCalls         functions whose string arguments are shown to the reader
//   sentenceParts   the module whose sentences are collected by running it (src/plain.mjs)
//   bundle          where the application views sit inside the compiled bundle
//   patterns        phrases with numbers or names in them (match / example / replace)
//   include         strings the code only assembles at run time (written out in full)
//   expansions      one string per entry of a table in a source module ("What is Block?")
//   exclude         extracted text that never reaches the screen
//   untranslatable  brand names and tickers that stay as they are in every language
//   ignoreDynamic   assembled text that needs no pattern, each with the reason
//   derivedPatterns one pattern per label, for a label shown with a value attached
//                   ("Copy block hash 0a40…71fa", "Native transfer +2")
//   leftAlone       shapes the crawl must not flag: on-chain values, and the dates and ages
//                   that Intl writes in the reader's locale
//   crawl           the preview address and the pages --crawl opens
// Everything else is read from the tree, so the script can be run again after any UI change.
// A run prints what changed since the last catalog, any assembled text that has no pattern
// yet, and config entries that match nothing any more.
//
// How text is found
//   * src/*.mjs and the application part of dist/assets/explorer-ui.js are tokenized and
//     every string literal is judged by where it sits: children of an element, a title /
//     placeholder / aria-label / alt / data-label attribute, textContent, a label table...
//     Class names, routes, keys, comparisons, identifiers and error text are left out.
//   * Text built from parts (template literals, "a" + b, neighbouring children of one
//     element, which the page shows as one run) is not a fixed string. Each such shape
//     must be answered by a pattern, by written-out strings, or by an ignoreDynamic entry;
//     the script lists the ones that are not.
//   * The static shell comes from the index.html template in build.py.
//   * The rules for what can be translated at all are the runtime's own (src/i18n.mjs).
//
// What it cannot see, and what covers it
//   * A sentence put together over several statements (text += …): written out by hand
//     in "include" / "patterns" and marked "keep".
//   * A label held in a variable and shown next to a value ("Wallet ↑"): only the page
//     shows that the two are one text. --crawl finds these.
//   * States a visit does not reach (errors, Testnet, empty lists) are covered by the
//     reading of the code, not by the crawl. Use --report to see what was left out and why.
//   * The compiled views are read from dist/, so build first (python3 build.py).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_PATH = path.join(ROOT, 'locales/source.json');
const relative = file => path.relative(ROOT, file).split(path.sep).join('/');

// ---------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const has = name => argv.includes(name);
const valueOf = name => { const at = argv.indexOf(name); return at >= 0 && at + 1 < argv.length ? argv[at + 1] : null; };
// --config <file> tries another set of hand-maintained inputs (use it with --dry-run).
const CONFIG_PATH = valueOf('--config') ? path.resolve(process.cwd(), valueOf('--config')) : path.join(ROOT, 'scripts/strings.config.json');
if (has('--help') || has('-h')) {
  const lines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n');
  console.log(lines.slice(1, lines.findIndex(line => line.startsWith('import '))).map(line => line.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}

// ---------------------------------------------------------------------------------------
// The runtime's own rules. src/i18n.mjs is used when present so the two can never drift;
// the copies below are only for a tree where that module is missing.
// ---------------------------------------------------------------------------------------
const FALLBACK_RULES = (() => {
  const LETTER = /\p{L}/u, IDENTIFIER = /[0-9A-HJ-NP-Za-km-z]{20,}/, WORD = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/;
  const SHORTENED = /^([0-9A-HJ-NP-Za-km-z]{4,})(?:…|\.{3})([0-9A-HJ-NP-Za-km-z]{4,})$/;
  const TIMESTAMP = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?: ?(?:UTC|GMT|Z))?$/;
  const normalizeSource = text => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  const isTranslatable = text => {
    const key = normalizeSource(text);
    if (!key || key.length > 600 || !LETTER.test(key) || IDENTIFIER.test(key) || TIMESTAMP.test(key)) return false;
    const shortened = SHORTENED.exec(key);
    return !shortened || (WORD.test(shortened[1]) && WORD.test(shortened[2]));
  };
  return {normalizeSource, isTranslatable, validateCatalog: null, attributes: ['title', 'placeholder', 'aria-label', 'alt', 'data-label'], origin: 'built-in copy'};
})();
async function loadRuntimeRules() {
  try {
    const module = await import(pathToFileURL(path.join(ROOT, 'src/i18n.mjs')).href);
    if (typeof module.normalizeSource === 'function' && typeof module.isTranslatable === 'function') {
      return {normalizeSource: module.normalizeSource, isTranslatable: module.isTranslatable,
        validateCatalog: typeof module.validateCatalog === 'function' ? module.validateCatalog : null,
        attributes: Array.isArray(module.TRANSLATED_ATTRIBUTES) ? [...module.TRANSLATED_ATTRIBUTES] : FALLBACK_RULES.attributes, origin: 'src/i18n.mjs'};
    }
  } catch { /* fall through */ }
  return FALLBACK_RULES;
}
// Limits the runtime applies to a catalog (src/i18n.mjs).
const MAX_TEXT = 600, MAX_PATTERN_SOURCE = 300, MAX_PATTERN_INPUT = 300, MAX_PATTERNS = 300, MAX_STRINGS = 6000;

/** The same checks and the same wrapping the runtime gives a pattern. Returns {regex, groups} or a reason. */
function compilePattern(entry) {
  if (!entry || typeof entry.match !== 'string' || typeof entry.replace !== 'string') return 'needs a "match" and a "replace"';
  const {match, replace} = entry;
  if (match.length > MAX_PATTERN_SOURCE || replace.length > MAX_TEXT) return 'is too long';
  if (match.length < 3 || !match.startsWith('^') || !match.endsWith('$') || /(?:^|[^\\])(?:\\\\)*\\\$$/.test(match)) return 'must start with ^ and end with $';
  if (!replace.trim() || !/^(?:[^$]|\$[1-9])*$/.test(replace)) return 'replace may only hold text and $1 to $9';
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\})/.test(match)) return 'repeats a group that already repeats';
  const body = `^(?:${match.slice(1, -1)})$`;
  let regex = null, groups = 0;
  for (const flags of ['u', '']) {
    try { regex = new RegExp(body, flags); groups = new RegExp(body + '|', flags).exec('').length - 1; break; } catch { regex = null; }
  }
  if (!regex) return 'is not a valid expression';
  for (const [, digit] of replace.matchAll(/\$([1-9])/g)) if (Number(digit) > groups) return 'uses a group the match does not have';
  return {regex, groups, replace};
}
const applyPattern = (compiled, key) => { const match = compiled.regex.exec(key); return match ? compiled.replace.replace(/\$([1-9])/g, (whole, digit) => match[digit] ?? '') : null; };

// ---------------------------------------------------------------------------------------
// A small JavaScript reader: tokens, with every (), [] and {} kept as one nested group.
// It reads the maintained modules and the compiled bundle alike and needs no dependency.
// ---------------------------------------------------------------------------------------
const CLOSER = {'(': ')', '[': ']', '{': '}'};
const PUNCTUATORS = ['>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.',
  '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>'];
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const ESCAPES = {n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0'};
const cook = raw => raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (whole, escape) => {
  if (escape[0] === 'u') return String.fromCodePoint(parseInt(escape.replace(/[u{}]/g, ''), 16));
  if (escape[0] === 'x') return String.fromCharCode(parseInt(escape.slice(1), 16));
  if (escape === '\n' || escape === '\r\n' || escape === '\r') return '';
  return Object.hasOwn(ESCAPES, escape) ? ESCAPES[escape] : escape;
});

function parseJS(source) {
  let at = 0;
  const end = source.length;
  const fail = message => { throw new Error(`${message} at offset ${at}`); };
  const NUMBER = /(?:0[xXoObB][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)n?/y;
  const WORD = /[A-Za-z_$#\u00aa-\uffff][\w$\u00aa-\uffff]*/y;
  function template(pos) {
    const quasis = [], holes = [];
    let raw = '';
    at++;
    for (;;) {
      if (at >= end) fail('Unclosed template');
      const c = source[at];
      if (c === '\\') { raw += source.slice(at, at + 2); at += 2; }
      else if (c === '`') { at++; quasis.push(cook(raw)); return {k: 'tpl', quasis, holes, pos, end: at}; }
      else if (c === '$' && source[at + 1] === '{') {
        at += 2; quasis.push(cook(raw)); raw = '';
        holes.push(list('}'));
        if (source[at] !== '}') fail('Unclosed template expression');
        at++;
      } else { raw += c; at++; }
    }
  }
  function regexAllowed(previous) {
    if (!previous) return true;
    if (previous.k === 'p') return previous.v !== '++' && previous.v !== '--';
    return previous.k === 'id' && REGEX_AFTER_WORD.has(previous.v);
  }
  function list(closer) {
    const nodes = [];
    while (at < end) {
      const c = source[at];
      if (c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\u00a0' || c === '\ufeff' || c === '\u2028' || c === '\u2029') { at++; continue; }
      if (c === '/' && source[at + 1] === '/') { const stop = source.indexOf('\n', at); at = stop < 0 ? end : stop; continue; }
      if (c === '/' && source[at + 1] === '*') { const stop = source.indexOf('*/', at + 2); at = stop < 0 ? end : stop + 2; continue; }
      if (c === closer) return nodes;
      if (c === ')' || c === ']' || c === '}') fail(`Unbalanced "${c}"`);
      if (c === '(' || c === '[' || c === '{') {
        const pos = at++, kids = list(CLOSER[c]);
        if (source[at] !== CLOSER[c]) fail(`Unclosed "${c}" opened at ${pos}`);
        at++;
        nodes.push({k: 'grp', open: c, kids, pos, end: at});
        continue;
      }
      if (c === '"' || c === "'") {
        const pos = at++;
        let raw = '';
        while (at < end && source[at] !== c) { if (source[at] === '\\') { raw += source.slice(at, at + 2); at += 2; } else raw += source[at++]; }
        at++;
        nodes.push({k: 'str', v: cook(raw), pos, end: at});
        continue;
      }
      if (c === '`') { nodes.push(template(at)); continue; }
      if (c >= '0' && c <= '9' || c === '.' && source[at + 1] >= '0' && source[at + 1] <= '9') {
        NUMBER.lastIndex = at;
        const found = NUMBER.exec(source);
        nodes.push({k: 'num', v: found[0], pos: at, end: at + found[0].length});
        at += found[0].length;
        continue;
      }
      WORD.lastIndex = at;
      const word = WORD.exec(source);
      if (word) { nodes.push({k: 'id', v: word[0], pos: at, end: at + word[0].length}); at += word[0].length; continue; }
      if (c === '/' && regexAllowed(nodes[nodes.length - 1])) {
        const pos = at++;
        let inClass = false;
        while (at < end) {
          const d = source[at];
          if (d === '\\') { at += 2; continue; }
          if (d === '\n') fail('Unclosed regular expression');
          if (d === '[') inClass = true; else if (d === ']') inClass = false; else if (d === '/' && !inClass) break;
          at++;
        }
        at++;
        while (at < end && /[a-z]/i.test(source[at])) at++;
        nodes.push({k: 're', v: source.slice(pos, at), pos, end: at});
        continue;
      }
      let punctuator = PUNCTUATORS.find(candidate => source.startsWith(candidate, at)) || c;
      // "a?.5:b" is a conditional followed by a number, not optional chaining.
      if (punctuator === '?.' && source[at + 2] >= '0' && source[at + 2] <= '9') punctuator = '?';
      nodes.push({k: 'p', v: punctuator, pos: at, end: at + punctuator.length});
      at += punctuator.length;
    }
    if (closer) fail(`Missing "${closer}"`);
    return nodes;
  }
  return list(null);
}

const isP = (node, value) => Boolean(node) && node.k === 'p' && node.v === value;
const isWord = (node, value) => Boolean(node) && node.k === 'id' && (value === undefined || node.v === value);
const isGroup = (node, open) => Boolean(node) && node.k === 'grp' && (open === undefined || node.open === open);
// Words that cannot end an operand, so what follows them starts one.
const NON_OPERAND_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
  'const', 'let', 'var', 'if', 'for', 'while', 'function', 'class', 'extends', 'default', 'export', 'import', 'switch', 'try', 'catch', 'finally', 'async', 'static', 'from']);
const endsOperand = node => Boolean(node) && (node.k === 'str' || node.k === 'tpl' || node.k === 'num' || node.k === 're' || node.k === 'grp' ||
  (node.k === 'id' && !NON_OPERAND_WORDS.has(node.v)));
function splitTop(nodes, separators) {
  const parts = [];
  let current = [];
  for (const node of nodes) {
    if (node.k === 'p' && separators.includes(node.v)) { if (current.length) parts.push(current); current = []; }
    else current.push(node);
  }
  if (current.length) parts.push(current);
  return parts;
}

// ---------------------------------------------------------------------------------------
// Where a string sits decides whether it is text for the reader.
// ---------------------------------------------------------------------------------------
// (tag, props, ...children): React.createElement and the DOM builder in src/footer.mjs.
const FACTORIES_WITH_CHILDREN = new Set(['h', 'createElement']);
// (tag, props, key): the compiled JSX runtime; children arrive in props.
const FACTORIES_WITH_PROPS = new Set(['jsx', 'jsxs', 'jsxDEV']);
const UI_KEYS = new Set(['children', 'label', 'title', 'placeholder', 'aria-label', 'alt', 'data-label']);
// Keys whose values are never text for the reader, whatever they look like.
const NON_UI_KEYS = new Set(['className', 'class', 'style', 'd', 'viewBox', 'points', 'transform', 'translate', 'timeZone', 'timeZoneName']);
const NON_UI_KEY_PATTERN = /^(?:aria-(?!label$)|data-(?!label$)|stroke-|on[A-Z])/;
// Keys that normally hold an identifier (type: 'button') but are also used as plain names
// in tables of labels (type: 'Search type'). Their value counts only when it reads as a
// capitalized phrase.
const IDENTIFIER_KEYS = new Set(['key', 'id', 'type', 'role', 'to', 'href', 'src', 'path', 'rel', 'target', 'method', 'mode', 'credentials', 'cache', 'redirect',
  'code', 'kind', 'htmlFor', 'for', 'dateTime', 'popover', 'scope', 'focusable', 'fill', 'stroke', 'color', 'lang', 'autoComplete', 'autoCapitalize', 'autoCorrect',
  'enterKeyHint', 'inputMode', 'reason']);
const INLINE_TAGS = new Set(['span', 'strong', 'b', 'em', 'i', 'mark', 'small', 'a']);
const SKIPPED_TAGS = new Set(['code', 'pre', 'script', 'style', 'noscript', 'template', 'time', 'svg', 'path']);
// Calls whose arguments are never text for the reader (alert() is a browser dialog the page cannot translate).
const NON_UI_CALLS = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'split', 'join', 'replace', 'replaceAll', 'test', 'exec', 'match', 'matchAll',
  'padStart', 'padEnd', 'getElementById', 'querySelector', 'querySelectorAll', 'closest', 'matches', 'getAttribute', 'removeAttribute', 'hasAttribute',
  'createElementNS', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'getItem', 'setItem', 'removeItem', 'hasOwn', 'toLocaleString', 'toLocaleDateString',
  'toLocaleTimeString', 'getAll', 'alert', 'confirm', 'prompt', 'import', 'require', 'fetch', 'Request', 'Response', 'URL', 'URLSearchParams', 'RegExp',
  'DateTimeFormat', 'NumberFormat', 'DisplayNames', 'Locale', 'PluralRules', 'RelativeTimeFormat', 'Symbol', 'BigInt', 'Number', 'parseInt', 'parseFloat',
  'encodeURIComponent', 'decodeURIComponent', 'TextDecoder', 'TextEncoder', 'localeCompare', 'normalize', 'pushState', 'replaceState', 'postMessage']);
const ASSIGN_UI = new Set(['textContent', 'innerText', 'placeholder', 'title', 'alt', 'ariaLabel']);
const ASSIGN_NON_UI = new Set(['className', 'id', 'type', 'href', 'src', 'name', 'lang', 'dir', 'role', 'cssText', 'value', 'rel', 'target', 'code', 'key', 'kind', 'mode', 'method']);
const BLOCK_WORDS = new Set(['else', 'try', 'finally', 'do', 'catch']);
const OBJECT_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'yield', 'await', 'default', 'void', 'delete', 'throw', 'new', 'const', 'let', 'var', 'export']);
const NOT_A_CALL = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'typeof', 'void', 'delete', 'await', 'yield', 'case', 'in', 'of', 'else', 'do',
  'throw', 'function', 'async', 'instanceof', 'new', 'export', 'default', 'const', 'let', 'var']);
const INTRODUCER_WORDS = new Set(['return', 'throw', 'case', 'yield', 'else', 'do']);
const ASSIGNMENTS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&&=', '||=', '??=', '|=', '&=', '^=', '**=', '<<=', '>>=', '>>>=']);
const COMPARISONS = new Set(['===', '!==', '==', '!=', '<', '>', '<=', '>=']);
const ARITHMETIC = new Set(['-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>']);
const UNARY = new Set(['!', '-', '+', '~', '...', '++', '--']);
const UNARY_WORDS = new Set(['typeof', 'void', 'delete', 'await', 'new', 'yield']);

// Text shape, used only where the position does not settle it.
const NOT_WORDS = new Set(['UTC', 'GMT', 'GET', 'POST', 'PUT', 'HEAD', 'DELETE', 'OPTIONS', 'PATCH', 'NFC', 'NFKC', 'NFD', 'JSON', 'HTML', 'CSS', 'SVG', 'URL', 'DOM']);
const SMALL_WORDS = new Set(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'is', 'are', 'and', 'or', 'by', 'at', 'from', 'with', 'this', 'that', 'it', 'its', 'be', 'was', 'not', 'no']);
function looksLikeText(text) {
  const s = text.replace(/\s+/g, ' ').trim();
  if (!s || !/\p{L}/u.test(s)) return false;
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(s) || /^\.{0,2}\//.test(s)) return false;                 // a URL or a path
  const words = s.split(' ');
  if (words.length === 1) {
    if (/^[A-Z][a-z]+(?:[-'’][A-Za-z]+)*[.…:!?]*$/.test(s)) return true;                               // Copied, Updating…, Status:
    return /^[A-Z][A-Z0-9]*(?:[/&-][A-Z0-9]+)*[.…:!?]*$/.test(s) && /[A-Z]{2}|^[A-Z]\/[A-Z]/.test(s) && !NOT_WORDS.has(s.replace(/[.…:!?]+$/, '')); // IN, TXS, N/A
  }
  if (/[{}<>=|\\^]|\$\{|^\[|\]$|[a-z-]+:\s*[^;:]+;/.test(s)) return false;                               // code, selectors, style rules
  if (words.every(word => /^[a-z0-9:[\]/.%#()_!-]+$/.test(word)) && words.some(word => /[-:[\]/_\d#]|\.\w/.test(word)) &&
    !words.some(word => SMALL_WORDS.has(word))) return false;                                             // a class list
  const plain = words.filter(word => /^\p{L}[\p{L}'’-]*[.,;:!?…)]*$/u.test(word.replace(/^[(“"'‘]+/, '')));
  return plain.length >= 2 || (plain.length === 1 && plain.some(word => /^[(“"'‘]*\p{Lu}/u.test(word)));
}

/**
 * Reads one file (or one region of the bundle) and returns its candidate texts:
 *   {kind: 'static'|'dynamic', text, verdict: 'ui'|'maybe', pos}
 * dynamic text has ${} where a value goes. `settings`: uiCalls, proseFile, deadCode, splitHeadings (an array that collects headings split into words and a styled element).
 */
function analyzeJS(source, settings = {}) {
  const tree = parseJS(source);
  const found = [];
  const uiCalls = new Set(settings.uiCalls || []);

  // --- functions that return elements, so a call to one is an element among children ---
  const helpers = new Set();
  const callsFactory = nodes => {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.k === 'grp') { if (callsFactory(node.kids)) return true; }
      else if (node.k === 'tpl') { if (node.holes.some(callsFactory)) return true; }
      else if (node.k === 'id' && isGroup(nodes[i + 1], '(') && !isWord(nodes[i - 1], 'function') &&
        (FACTORIES_WITH_CHILDREN.has(node.v) || FACTORIES_WITH_PROPS.has(node.v) || helpers.has(node.v))) return true;
    }
    return false;
  };
  const findHelpers = nodes => {
    let added = false;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.k === 'grp') { if (findHelpers(node.kids)) added = true; continue; }
      if (node.k === 'tpl') { for (const hole of node.holes) if (findHelpers(hole)) added = true; continue; }
      if (isWord(node, 'function') && isWord(nodes[i + 1]) && isGroup(nodes[i + 2], '(') && isGroup(nodes[i + 3], '{')) {
        const name = nodes[i + 1].v;
        if (!helpers.has(name) && callsFactory(nodes[i + 3].kids)) { helpers.add(name); added = true; }
      }
    }
    for (const segment of splitTop(nodes, [',', ';'])) {
      const arrow = segment.findIndex(node => isP(node, '=>'));
      const assign = segment.findIndex(node => isP(node, '='));
      if (arrow < 0 || assign < 1 || assign > arrow || !isWord(segment[assign - 1])) continue;
      const name = segment[assign - 1].v;
      if (!helpers.has(name) && !FACTORIES_WITH_CHILDREN.has(name) && callsFactory(segment.slice(arrow + 1))) { helpers.add(name); added = true; }
    }
    return added;
  };
  for (let round = 0; round < 6 && findHelpers(tree); round++) { /* until no new helper is found */ }

  // --- functions nothing refers to (old views left in the compiled bundle) ---
  if (settings.deadCode) {
    const countWord = (nodes, name) => {
      let count = 0;
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (node.k === 'grp') count += countWord(node.kids, name);
        else if (node.k === 'tpl') for (const hole of node.holes) count += countWord(hole, name);
        else if (node.k === 'id' && node.v === name && !isP(nodes[i - 1], '.') && !isP(nodes[i - 1], '?.')) count++;
      }
      return count;
    };
    const markDead = nodes => {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (isWord(node, 'function') && isWord(nodes[i + 1]) && isGroup(nodes[i + 2], '(') && isGroup(nodes[i + 3], '{') && countWord(nodes, nodes[i + 1].v) === 1) {
          nodes[i + 2].dead = nodes[i + 3].dead = true;
          (settings.dead ||= []).push(nodes[i + 1].v);
        }
        if (node.k === 'grp' && !node.dead) markDead(node.kids);
      }
    };
    markDead(tree);
  }

  // --- contexts ---
  const MAYBE = Object.freeze({verdict: 'maybe', skip: false});
  const derive = (parent, verdict) => ({verdict, skip: parent.skip});
  // Inside a value that is not text, nothing is; inside an identifier-like value, only a capitalized phrase is.
  const inherit = parent => derive(parent, parent.verdict === 'no' || parent.verdict === 'named' ? parent.verdict : 'maybe');
  const keyVerdict = (key, parent) => UI_KEYS.has(key) ? 'ui' : NON_UI_KEYS.has(key) || NON_UI_KEY_PATTERN.test(key) ? 'no'
    : IDENTIFIER_KEYS.has(key) && parent.verdict !== 'no' ? 'named' : inherit(parent).verdict;

  function calleeOf(nodes, index) {
    let i = index - 1;
    const previous = nodes[i];
    if (!previous) return null;
    if (isP(previous, '?.')) i--;
    const head = nodes[i];
    if (!head) return null;
    if (head.k === 'grp') return head.open === '{' ? null : {name: '', chain: ''};
    if (head.k !== 'id' || NOT_A_CALL.has(head.v)) return null;
    if (isWord(nodes[i - 1], 'function')) return null;
    const chain = [head.v];
    while ((isP(nodes[i - 1], '.') || isP(nodes[i - 1], '?.')) && isWord(nodes[i - 2])) { chain.unshift(nodes[i - 2].v); i -= 2; }
    return {name: head.v, chain: chain.join('.')};
  }
  // Is the {} at nodes[index] a block of statements (true) or an object literal (false)?
  function isBlock(nodes, index, start) {
    const previous = nodes[index - 1];
    if (!previous) return nodes === start.nodes ? start.lead === '=>' || start.lead === 'else' || start.lead === 'do' || (start.lead === null && start.statement) : false;
    if (previous.k === 'grp') return previous.open === '(' || (previous.open === '{' && nodes === start.nodes && start.statement);
    if (previous.k === 'p') return previous.v === '=>';
    if (previous.k === 'id') return BLOCK_WORDS.has(previous.v) || !OBJECT_WORDS.has(previous.v);
    return false;
  }

  // --- recording ---
  const product = sets => {
    let all = [[]];
    for (const set of sets) {
      const next = [];
      for (const left of all) for (const right of set) { next.push(left.concat(right)); if (next.length > 64) return null; }
      all = next;
    }
    return all;
  };
  const combine = sets => product(sets) || product(sets.map(set => set.length > 1 ? [[null]] : set)) || [[null]];
  function record(alternatives, context, pos) {
    const seen = new Set();
    for (const parts of alternatives) {
      let text = '', fixed = '', dynamic = false;
      for (const part of parts) { if (part === null) { text += '${}'; dynamic = true; } else { text += part; fixed += part; } }
      if (!/\p{L}/u.test(fixed)) continue;
      text = text.replace(/\s+/g, ' ').trim().replace(/(?:\$\{\}){2,}/g, '${}');
      const key = (dynamic ? 'd:' : 's:') + text;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({kind: dynamic ? 'dynamic' : 'static', text, fixed: fixed.replace(/\s+/g, ' ').trim(), verdict: context.verdict, skip: context.skip, pos});
    }
  }

  // --- expressions: every way the value of an expression can read, as parts (null = a run-time value) ---
  function evaluate(nodes, pend) {
    if (!nodes.length) return [[]];
    const pendAll = list => {
      for (let i = 0; i < list.length; i++) {
        if (list[i].k === 'grp') pend({list, index: i});
        else if (list[i].k === 'tpl') for (const hole of list[i].holes) pend({generic: hole});
      }
    };
    const opaque = () => { pendAll(nodes); return [[null]]; };
    if (nodes.some(node => isP(node, ',') || isP(node, ';'))) { for (const part of splitTop(nodes, [',', ';'])) pend({generic: part}); return [[null]]; }
    if (nodes.some((node, i) => node.k === 'p' && (ASSIGNMENTS.has(node.v) || node.v === '=>') || node.k === 'id' && INTRODUCER_WORDS.has(node.v) && !isP(nodes[i - 1], '.'))) {
      pend({generic: nodes});
      return [[null]];
    }
    const question = nodes.findIndex(node => isP(node, '?'));
    if (question >= 0) {
      let depth = 0, colon = -1;
      for (let i = question + 1; i < nodes.length; i++) {
        if (isP(nodes[i], '?')) depth++;
        else if (isP(nodes[i], ':')) { if (depth === 0) { colon = i; break; } depth--; }
      }
      pendAll(nodes.slice(0, question));
      if (colon < 0) return evaluate(nodes.slice(question + 1), pend);
      return [...evaluate(nodes.slice(question + 1, colon), pend), ...evaluate(nodes.slice(colon + 1), pend)];
    }
    if (nodes.some(node => isP(node, '||') || isP(node, '??'))) return splitTop(nodes, ['||', '??']).flatMap(part => evaluate(part, pend));
    if (nodes.some(node => isP(node, '&&'))) {
      const parts = splitTop(nodes, ['&&']);
      for (const part of parts.slice(0, -1)) pendAll(part);
      return [...evaluate(parts[parts.length - 1], pend), []];
    }
    if (nodes.some(node => node.k === 'p' && COMPARISONS.has(node.v) || isWord(node, 'instanceof') || isWord(node, 'in'))) return opaque();
    const binary = i => i > 0 && endsOperand(nodes[i - 1]);
    if (nodes.some((node, i) => isP(node, '+') && binary(i))) {
      const operands = [];
      let current = [];
      nodes.forEach((node, i) => { if (isP(node, '+') && binary(i)) { operands.push(current); current = []; } else current.push(node); });
      operands.push(current);
      return combine(operands.map(operand => evaluate(operand, pend)));
    }
    if (nodes.some((node, i) => node.k === 'p' && ARITHMETIC.has(node.v) && binary(i))) return opaque();
    if (nodes[0].k === 'p' && UNARY.has(nodes[0].v) || nodes[0].k === 'id' && UNARY_WORDS.has(nodes[0].v)) return opaque();
    if (nodes.length === 1) {
      const node = nodes[0];
      if (node.k === 'str') return [[node.v]];
      if (node.k === 'tpl') {
        const sets = [];
        node.quasis.forEach((quasi, i) => { sets.push([[quasi]]); if (i < node.holes.length) sets.push(evaluate(node.holes[i], pend)); });
        return combine(sets);
      }
      if (isGroup(node, '(')) return evaluate(node.kids, pend);
      if (isGroup(node, '[')) { pend({list: nodes, index: 0, whole: true}); return [[null]]; }       // the value itself is an array
      if (node.k === 'id' && (node.v === 'null' || node.v === 'undefined' || node.v === 'false' || node.v === 'true')) return [[]];
    }
    return opaque();
  }

  // --- walking ---
  // `start` says how a stretch of code began: {nodes, statement, lead}. Only a {} that opens it needs to know.
  function part(nodes, context, statement = false, lead = null) {
    if (!nodes.length) return;
    const pending = [], start = {nodes, statement, lead};
    record(evaluate(nodes, item => pending.push(item)), context, nodes[0].pos);
    for (const item of pending) resolve(item, context, start);
  }
  function resolve(item, context, start) {
    if (item.generic) { generic(item.generic, inherit(context)); return; }
    const {list, index} = item, group = list[index];
    if (group.dead) return;
    if (group.open === '(') {
      const callee = calleeOf(list, index);
      if (callee) call(group, callee, context);
      else for (const segment of splitTop(group.kids, [',', ';'])) generic(segment, inherit(context));
    } else if (group.open === '[') {
      if (endsOperand(list[index - 1])) for (const segment of splitTop(group.kids, [','])) generic(segment, derive(context, 'no'));   // x['key']
      else if (context.children && item.whole) run(splitTop(group.kids, [',']), context);   // children: cond ? ['Text ', value] : '—'
      else for (const segment of splitTop(group.kids, [','])) generic(segment, inherit(context));
    } else if (isBlock(list, index, start)) statements(group.kids, context);
    else object(group, context);
  }
  function statements(nodes, context) {
    const fresh = {verdict: 'maybe', skip: context.skip};
    for (const segment of splitTop(nodes, [';'])) for (const piece of splitTop(segment, [','])) generic(piece, fresh, true);
  }
  /** One comma-free stretch of code: split where a new expression starts (=, =>, return, case x:). */
  function generic(segment, base, statementList = false) {
    if (!segment.length) return;
    if (isWord(segment[0], 'import') && !isGroup(segment[1], '(')) return;
    if (isWord(segment[0], 'export') && segment.some(node => isWord(node, 'from'))) return;
    let start = 0, context = base, questions = 0, first = true, lead = null;
    const close = (to, next, by) => { part(segment.slice(start, to), context, statementList && first, lead); first = false; start = to + 1; context = next; lead = by; };
    for (let i = 0; i < segment.length; i++) {
      const node = segment[i];
      if (isP(node, '?')) questions++;
      else if (isP(node, ':')) { if (questions > 0) questions--; else close(i, inherit(base), ':'); }
      else if (node.k === 'p' && ASSIGNMENTS.has(node.v)) {
        const target = segment[i - 1], member = isP(segment[i - 2], '.') || isP(segment[i - 2], '?.');
        const name = isWord(target) ? target.v : '';
        // x.textContent = …, x.className = …, or a variable / default value named like a prop (label = 'Copy').
        // A plain variable may share its name with an attribute (scope, type, kind) and still hold a sentence.
        const verdict = member ? (ASSIGN_UI.has(name) ? 'ui' : ASSIGN_NON_UI.has(name) ? 'no' : inherit(base).verdict)
          : UI_KEYS.has(name) ? 'ui' : /class(?:Name|es)?$/i.test(name) ? 'no' : inherit(base).verdict;
        close(i, derive(base, verdict), '=');
      } else if (isP(node, '=>')) close(i, inherit(base), '=>');
      else if (node.k === 'id' && INTRODUCER_WORDS.has(node.v) && !isP(segment[i - 1], '.')) close(i, derive(base, node.v === 'case' ? 'no' : 'maybe'), node.v);
    }
    part(segment.slice(start), context, statementList && first, lead);
  }
  function elementSkips(properties) {
    for (const property of properties) {
      const key = property[0].k === 'id' || property[0].k === 'str' ? property[0].v : '';
      if (!isP(property[1], ':')) continue;
      const value = property.slice(2);
      if (key === 'translate' && value.length === 1 && value[0].k === 'str' && value[0].v.toLowerCase() === 'no') return true;
      if (key === 'data-no-translate') return true;
      if ((key === 'className' || key === 'class') && value.some(node => node.k === 'str' && /(?:^|\s)font-mono(?:\s|$)/.test(node.v) ||
        node.k === 'tpl' && node.quasis.some(quasi => /(?:^|\s)font-mono(?:\s|$)/.test(quasi)))) return true;
    }
    return false;
  }
  function object(group, parent, element = false) {
    const properties = splitTop(group.kids, [',']);
    const context = element && elementSkips(properties) ? {...parent, skip: true} : parent;
    for (const property of properties) {
      const head = property[0];
      if ((head.k === 'id' || head.k === 'str' || head.k === 'num' || isGroup(head, '[')) && isP(property[1], ':')) {
        const key = head.k === 'grp' ? '' : String(head.v), value = property.slice(2);
        if (key === 'children') run(value.length === 1 && isGroup(value[0], '[') ? splitTop(value[0].kids, [',']) : [value], context);
        else generic(value, derive(context, keyVerdict(key, context)));
      } else if (head.k === 'id' && isP(property[1], '=')) generic(property.slice(2), derive(context, keyVerdict(head.v, context)));
      else generic(property, inherit(context));
    }
    return context;
  }
  function call(group, callee, context) {
    const args = splitTop(group.kids, [',']);
    const {name} = callee;
    if (FACTORIES_WITH_CHILDREN.has(name) || FACTORIES_WITH_PROPS.has(name)) {
      if (!args.length) return;
      const tag = args[0].length === 1 && args[0][0].k === 'str' ? args[0][0].v.toLowerCase() : '';
      let inner = SKIPPED_TAGS.has(tag) ? {...context, skip: true} : context;
      if (!tag) generic(args[0], derive(inner, 'maybe'));
      if (args[1]) {
        if (args[1].length === 1 && isGroup(args[1][0], '{')) inner = object(args[1][0], derive(inner, 'maybe'), true);
        else generic(args[1], derive(inner, 'maybe'));
      }
      if (/^h[1-6]$/.test(tag) && settings.splitHeadings) splitHeading(FACTORIES_WITH_CHILDREN.has(name) ? args.slice(2) : propChildren(args[1]));
      if (FACTORIES_WITH_CHILDREN.has(name)) run(args.slice(2), inner);
      else for (const extra of args.slice(2)) generic(extra, derive(inner, 'no'));
      return;
    }
    let verdicts;
    if (name === 'setAttribute') {
      const named = args.findIndex(arg => arg.length === 1 && arg[0].k === 'str');
      verdicts = args.map((arg, i) => named >= 0 && i === named + 1 && UI_KEYS.has(args[named][0].v) ? 'ui' : 'no');
    } else if (/^console\./.test(callee.chain)) verdicts = args.map(() => 'no');
    else if (uiCalls.has(name) || uiCalls.has(callee.chain)) verdicts = args.map(() => 'ui');
    else if (NON_UI_CALLS.has(name) || /^(?:[A-Z]\w*)?Error$/.test(name)) verdicts = args.map(() => 'no');   // new Error(…), not setError(…)
    else verdicts = args.map(() => inherit(context).verdict);
    args.forEach((arg, i) => generic(arg, derive(context, verdicts[i])));
  }
  // A heading written as words plus a styled inline element ("Latest " + <span>Transactions</span>) is translated
  // piece by piece, so no language can reorder it. Icons are components, not inline tags, and are not counted.
  function propChildren(props) {
    if (!props || props.length !== 1 || !isGroup(props[0], '{')) return [];
    for (const property of splitTop(props[0].kids, [','])) {
      if (!isWord(property[0], 'children') || !isP(property[1], ':')) continue;
      const value = property.slice(2);
      return value.length === 1 && isGroup(value[0], '[') ? splitTop(value[0].kids, [',']) : [value];
    }
    return [];
  }
  function inlineElement(item) {
    for (let i = 0; i < item.length; i++) {
      const node = item[i];
      if (node.k !== 'id' || !(FACTORIES_WITH_CHILDREN.has(node.v) || FACTORIES_WITH_PROPS.has(node.v)) || !isGroup(item[i + 1], '(')) continue;
      const first = splitTop(item[i + 1].kids, [','])[0] || [];
      return first.length === 1 && first[0].k === 'str' && INLINE_TAGS.has(first[0].v.toLowerCase());
    }
    return false;
  }
  function splitHeading(items) {
    // "Status: " + <span>value</span> is a label and its value, which every language keeps in that order.
    const words = items.find(item => item.length === 1 && item[0].k === 'str' && /\p{L}/u.test(item[0].v) && !/:\s*$/.test(item[0].v));
    if (words && items.some(item => item !== words && inlineElement(item))) settings.splitHeadings.push({pos: words[0].pos, text: words[0].v});
  }
  /** Children of one element. Neighbouring text children are shown, and translated, as one run. */
  function run(items, context) {
    let current = [], pos = 0;
    const ui = {...derive(context, 'ui'), children: true};
    const flush = () => { if (current.length) record(combine(current), ui, pos); current = []; };
    for (const item of items) {
      if (!item.length) continue;
      if (callsFactory(item)) { flush(); generic(item, ui); continue; }
      if (!current.length) pos = item[0].pos;
      const pending = [];
      current.push(evaluate(item, entry => pending.push(entry)));
      for (const entry of pending) resolve(entry, ui, {nodes: item, statement: false, lead: null});
    }
    flush();
  }

  statements(tree, MAYBE);
  // Position decides first; where it cannot, the shape of the text does.
  for (const candidate of found) {
    const words = candidate.kind === 'static' ? candidate.text : candidate.fixed;
    candidate.taken = !candidate.skip && candidate.verdict !== 'no' && (candidate.verdict === 'ui' || Boolean(settings.proseFile) ||
      (looksLikeText(words) && (candidate.verdict !== 'named' || /^\P{L}*\p{Lu}/u.test(words) && /\p{Ll}/u.test(words))));
    candidate.why = candidate.taken ? '' : candidate.skip ? 'inside an element the page never translates'
      : candidate.verdict === 'no' || candidate.verdict === 'named' ? 'not a text position' : 'does not read as text';
    candidate.near = !candidate.taken && !candidate.skip && (candidate.verdict === 'maybe' ? /\p{Lu}/u.test(words) && /\s/.test(words) : looksLikeText(words) && /\s/.test(words));
  }
  return found;
}

// ---------------------------------------------------------------------------------------
// The static shell: text and translated attributes of the index.html template in build.py.
// ---------------------------------------------------------------------------------------
const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', hellip: '…', mdash: '—', ndash: '–', middot: '·', copy: '©'};
const decodeEntities = text => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) =>
  name[0] === '#' ? String.fromCodePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))) : ENTITIES[name.toLowerCase()] ?? whole);
function analyzeHTML(html, attributeNames) {
  const found = [], skipped = [];
  const token = /<!--[\s\S]*?-->|<![^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/g;
  for (let match; (match = token.exec(html));) {
    const [, closing, tag, attributes, text] = match;
    if (text !== undefined) {
      const inside = skipped[skipped.length - 1];
      if (inside !== 'script' && inside !== 'style' && text.trim()) found.push({kind: 'static', text: decodeEntities(text), verdict: 'ui', pos: match.index, noscript: skipped.includes('noscript')});
      continue;
    }
    if (!tag) continue;
    const name = tag.toLowerCase();
    if (closing) { if (skipped[skipped.length - 1] === name) skipped.pop(); continue; }
    if (name === 'script' || name === 'style' || name === 'noscript') { if (!/\/\s*$/.test(attributes)) skipped.push(name); }
    for (const [, attribute, quoted, single] of attributes.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (attributeNames.includes(attribute.toLowerCase())) found.push({kind: 'static', text: decodeEntities(quoted ?? single), verdict: 'ui', pos: match.index});
    }
  }
  return found;
}
function readShell() {
  const build = path.join(ROOT, 'build.py');
  if (fs.existsSync(build)) {
    const template = /write_text\('''(<!doctype html>[\s\S]*?)'''/i.exec(fs.readFileSync(build, 'utf8'));
    if (template) return {html: template[1].replace(/@[A-Z]+@/g, ''), file: 'build.py'};
  }
  const built = path.join(ROOT, 'dist/index.html');
  return fs.existsSync(built) ? {html: fs.readFileSync(built, 'utf8'), file: 'dist/index.html'} : null;
}

// ---------------------------------------------------------------------------------------
// Configuration and catalog assembly
// ---------------------------------------------------------------------------------------
function readConfig() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  for (const name of ['patterns', 'derivedPatterns', 'include', 'expansions', 'exclude', 'untranslatable', 'ignoreDynamic', 'leftAlone', 'skipFiles', 'proseFiles']) config[name] ||= [];
  config.uiCalls ||= {};
  config.bundle ||= {};
  config.crawl ||= {};
  return config;
}
const textOf = entry => typeof entry === 'string' ? entry : entry.text;
const lineOf = (source, pos) => { let line = 1; for (let i = 0; i < pos && i < source.length; i++) if (source.charCodeAt(i) === 10) line++; return line; };

async function readTable({module: file, export: name, field}) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) return null;
  const loaded = await import(pathToFileURL(full).href);
  const table = loaded[name];
  const rows = Array.isArray(table) ? table : table && typeof table === 'object' ? Object.values(table) : [];
  return rows.map(row => field ? row?.[field] : row).filter(value => typeof value === 'string' && value);
}

/**
 * src/plain.mjs writes each transaction sentence as one template with named places
 * ("{from} sent {what} to {to}"), which a language translates whole and in its own word
 * order. The wording is collected by running the module over every kind of row, so a
 * change of wording there is picked up without touching this script. Returns null when
 * the module does not exist.
 */
async function sentenceParts(settings) {
  const file = path.join(ROOT, settings.module);
  if (!fs.existsSync(file)) return null;
  const source = fs.readFileSync(file, 'utf8'), module = await import(pathToFileURL(file).href);
  const describe = module[settings.describe || 'describeActivity'], outcome = module[settings.outcome || 'outcomeSentence'];
  // The module names its own translatable wording: whole-sentence templates such as "{from} sent {what} to {to}".
  const sources = module[settings.sources || 'sentenceSources'];
  const fixed = new Set(), shapes = new Set();
  const collect = value => {
    const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (!text || !/\p{L}/u.test(text)) return;
    if (!/\d/.test(text) || /^1 /.test(text)) fixed.add(text); else shapes.add(text.replace(/\d[\d,]*/g, '${}'));
  };
  if (typeof outcome === 'function') {
    // Every status the module names, and one it does not know.
    for (const status of [...new Set([...source.matchAll(/^\s*([a-z_]+):\s*['"`]/gm)].map(found => found[1])), 'some_other_status']) collect(outcome(status));
  }
  if (typeof describe === 'function') {
    const kinds = [...new Set([...source.matchAll(/case '([a-z_]+)'/g)].map(found => found[1])), 'some_other_kind', ''];
    const A = 'Wa11et' + 'A'.repeat(30), B = 'Wa11et' + 'B'.repeat(30), contract = 'pool-contract-1', token = 'token_abc123';
    const targets = [{to: B, toKind: 'address'}, {to: A, toKind: 'address'}, {to: contract, toKind: 'contract'}, {to: '', toKind: null}];
    const amounts = [{amount: '5 XRS', native: true, amountRaw: '5000000000'}, {amount: '—', native: false, amountRaw: null},
      {amount: '5 raw units', native: false, amountRaw: null}, {amount: '1 raw units', native: false, amountRaw: null}];
    // The transaction page describes a row on its own; a wallet page would say "This wallet".
    const wallets = settings.wallet ? [null, A, B] : [null];
    for (const kind of kinds) for (const from of [A, '']) for (const signer of [from, A]) for (const target of targets) for (const tokenId of [token, null])
      for (const amount of amounts) for (const more of ['', ' +2']) for (const wallet of wallets) for (const direction of wallet ? [undefined, 'in', 'out', 'self'] : [null]) {
        const row = {kind, from, signer, ...target, token: tokenId, ...amount, type: 'Type' + more};
        row.direction = direction === undefined ? (from === wallet && target.to === wallet ? 'self' : from === wallet ? 'out' : target.to === wallet ? 'in' : null) : direction;
        const said = describe(row, wallet ? {wallet} : undefined), whole = typeof sources === 'function';
        if (whole) for (const text of sources(row, wallet ? {wallet} : undefined)) collect(text);
        for (const part of Array.isArray(said?.parts) ? said.parts : []) {
          // A token amount ("5 units") is shown as its own run. Without templates, so is every text part and note.
          if ((part?.type === 'amount' && part.native !== true) || (!whole && (part?.type === 'text' || part?.type === 'note'))) collect(part.value);
        }
      }
  }
  return {fixed: [...fixed], shapes: [...shapes]};
}

async function buildCatalog(rules, config) {
  const notes = [], origins = new Map(), dynamic = new Map(), missingFiles = [];
  const add = (text, origin) => {
    const key = rules.normalizeSource(text);
    if (!key) return;
    if (!origins.has(key)) origins.set(key, new Set());
    origins.get(key).add(origin);
  };
  const addDynamic = (text, fixed, origin) => {
    if (!dynamic.has(text)) dynamic.set(text, {fixed, origins: new Set()});
    dynamic.get(text).origins.add(origin);
  };
  const leftOut = new Map(), splitHeadings = [];
  const take = (candidates, file, source, offset = 0) => {
    for (const candidate of candidates) {
      const origin = source === null ? file : `${file}:${offset ? '@' + (candidate.pos + offset) : lineOf(source, candidate.pos)}`;
      if (!candidate.taken) {
        // Kept for --report: anything that reads like a sentence but was judged not to be text.
        if (candidate.near && !leftOut.has(candidate.text)) leftOut.set(candidate.text, `${candidate.why}; ${origin}`);
      } else if (candidate.kind === 'static') add(candidate.text, origin); else addDynamic(candidate.text, candidate.fixed, origin);
    }
  };

  // 1. maintained modules
  const sourceDirectory = path.join(ROOT, 'src');
  const skip = new Set(config.skipFiles.map(textOf));
  const modules = fs.readdirSync(sourceDirectory).filter(name => /\.(?:mjs|js)$/.test(name)).sort();
  const scanned = [];
  for (const name of modules) {
    const file = 'src/' + name;
    if (skip.has(file)) continue;
    const source = fs.readFileSync(path.join(sourceDirectory, name), 'utf8');
    const uiCalls = [...(config.uiCalls['*'] || []), ...(config.uiCalls[file] || [])];
    take(analyzeJS(source, {uiCalls, proseFile: config.proseFiles.map(textOf).includes(file)}), file, source);
    scanned.push(file);
  }
  for (const expected of config.expectedFiles || []) if (!fs.existsSync(path.join(ROOT, expected))) missingFiles.push(expected);

  // 2. the compiled views
  const bundleFile = config.bundle.file || 'dist/assets/explorer-ui.js';
  const bundlePath = path.join(ROOT, bundleFile);
  let deadFunctions = [];
  if (fs.existsSync(bundlePath)) {
    const bundle = fs.readFileSync(bundlePath, 'utf8');
    const starts = (config.bundle.start || [';const{stats:', 'function hs(']).map(marker => bundle.indexOf(marker)).filter(index => index >= 0);
    if (!starts.length) notes.push(`${bundleFile}: none of the start markers was found, so the compiled views were not read`);
    else {
      let from = starts[0] + (bundle[starts[0]] === ';' ? 1 : 0), region = bundle.slice(from);
      // Library code that sits between the first view helper and the views themselves.
      const blank = [];
      for (const [open, close] of config.bundle.skip || []) {
        const left = region.indexOf(open), right = left < 0 ? -1 : region.indexOf(close, left);
        if (left >= 0 && right > left) blank.push([left, right]);
        else notes.push(`${bundleFile}: skip range "${open}" … "${close}" was not found`);
      }
      for (const [left, right] of blank) region = region.slice(0, left) + ' '.repeat(right - left) + region.slice(right);
      const settings = {uiCalls: config.uiCalls[bundleFile] || [], deadCode: true, dead: deadFunctions, splitHeadings: []};
      take(analyzeJS(region, settings), bundleFile, region, from);
      deadFunctions = settings.dead;
      for (const {pos, text} of settings.splitHeadings) splitHeadings.push(`${JSON.stringify(text)}   ${bundleFile}:@${pos + from}`);
    }
    const inputs = ['build.py', 'ui_reliability.py', 'ui_money.py', 'ui_home.py', 'ui_text.py', 'vendor/assets/index-xu2oldtt.js'].map(name => path.join(ROOT, name)).filter(file => fs.existsSync(file));
    const built = fs.statSync(bundlePath).mtimeMs, newer = inputs.filter(file => fs.statSync(file).mtimeMs > built).map(relative);
    if (newer.length) notes.push(`${bundleFile} is older than ${newer.join(', ')}: run "python3 build.py" and extract again to pick up their text`);
  } else notes.push(`${bundleFile} does not exist: run "python3 build.py" first; the compiled views were not read`);

  // Text written by a stylesheet is on screen but not in the document, so no catalog can reach it.
  const sheets = [path.join(sourceDirectory, 'explorer.css'), ...(fs.existsSync(path.join(sourceDirectory, 'styles'))
    ? fs.readdirSync(path.join(sourceDirectory, 'styles')).filter(name => name.endsWith('.css')).sort().map(name => path.join(sourceDirectory, 'styles', name)) : [])];
  for (const sheet of sheets.filter(file => fs.existsSync(file))) {
    for (const [, , text] of fs.readFileSync(sheet, 'utf8').matchAll(/content\s*:\s*(['"])((?:(?!\1).)*\p{L}(?:(?!\1).)*)\1/gu))
      notes.push(`${relative(sheet)} writes "${text}" with CSS content, which the page cannot translate; it is not in the catalog`);
  }

  // 3. the static shell
  const shell = readShell();
  if (shell) for (const candidate of analyzeHTML(shell.html, rules.attributes)) add(candidate.text, shell.file + (candidate.noscript ? ' (noscript)' : ''));
  else notes.push('No index.html template was found in build.py or dist/');

  // 4. removals (before the additions, so a string written out in the config always stays)
  const removed = new Map();
  const remove = (key, reason) => { if (origins.has(key)) { removed.set(key, {reason, origins: origins.get(key)}); origins.delete(key); } };
  const unused = [];
  for (const entry of config.exclude) {
    if (typeof entry === 'object' && entry.pattern) {
      const regex = new RegExp(entry.pattern, 'u');
      let hit = false;
      for (const [key, sources] of [...origins]) {
        if (regex.test(key) && (!entry.file || [...sources].every(origin => origin.startsWith(entry.file)))) { remove(key, 'exclude'); hit = true; }
      }
      if (!hit) unused.push(`exclude pattern ${entry.pattern}`);
    } else if (typeof entry === 'object' && entry.valuesFrom) {
      for (const value of await readTable(entry.valuesFrom) || []) remove(rules.normalizeSource(value), 'exclude');
    } else {
      const key = rules.normalizeSource(textOf(entry));
      if (origins.has(key)) remove(key, 'exclude'); else unused.push(`exclude "${key}"`);
    }
  }
  // 5. hand-maintained additions
  for (const entry of config.include) add(textOf(entry), 'config include');
  for (const expansion of config.expansions) {
    const values = await readTable(expansion);
    if (values === null) { notes.push(`expansion skipped: ${expansion.module} does not exist yet`); continue; }
    if (!values.length) notes.push(`expansion "${(expansion.templates || [expansion.template]).join('" / "')}" found no values in ${expansion.module}`);
    for (const template of expansion.templates || [expansion.template]) for (const value of values) add(template.replace('{}', value), `config expansion (${expansion.module})`);
  }
  if (config.sentenceParts) {
    const parts = await sentenceParts(config.sentenceParts);
    const origin = `${config.sentenceParts.module} (sentence parts, by running it)`;
    if (parts === null) notes.push(`sentence parts skipped: ${config.sentenceParts.module} does not exist yet`);
    else {
      if (!parts.fixed.length) notes.push(`${config.sentenceParts.module} gave no sentence parts: has its interface changed?`);
      for (const text of parts.fixed) add(text, origin);
      for (const shape of parts.shapes) addDynamic(shape, shape.replaceAll('${}', ''), origin);
    }
  }

  for (const entry of config.untranslatable) remove(rules.normalizeSource(textOf(entry)), 'untranslatable');
  // Text the runtime would never look up cannot be in a catalog; it is left out and said so.
  const problems = [], dropped = [];
  for (const key of [...origins.keys()]) {
    if (rules.isTranslatable(key)) continue;
    const reason = key.length > MAX_TEXT ? `is longer than ${MAX_TEXT} characters` : /[0-9A-HJ-NP-Za-km-z]{20,}/.test(key) ? 'holds a run of 20 or more letters and digits, which the page treats as an address' : 'is not text the page translates';
    if (/\p{L}/u.test(key)) dropped.push(`"${key.slice(0, 90)}" ${reason} (from ${[...origins.get(key)].join(', ')})`);
    remove(key, 'not translatable at run time');
  }

  // 6. patterns: the hand-written ones, then one per label for texts that are a label with a value attached
  const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const allPatterns = [...config.patterns];
  for (const rule of config.derivedPatterns) {
    const wanted = new RegExp(rule.from, 'u');
    const labels = [...origins.keys()].filter(key => wanted.test(key) && (!rule.files || [...origins.get(key)].some(origin => rule.files.some(file => origin.startsWith(file)))))
      .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));          // longest first, so "Copy" never catches "Copy block hash"
    if (!labels.length) unused.push(`derivedPatterns ${rule.from}`);
    // {} stands for the label: escaped in the match, as written in the example and the replacement.
    for (const label of labels) allPatterns.push({match: rule.match.replace('{}', () => escapeRegex(label)), example: rule.example.replace('{}', () => label), replace: rule.replace.replace('{}', () => label)});
  }
  const patterns = [], compiled = [];
  allPatterns.forEach((entry, index) => {
    const label = `pattern ${index + 1} (${entry.match})`;
    const ready = compilePattern(entry);
    if (typeof ready === 'string') { problems.push(`${label} ${ready}`); return; }
    if (typeof entry.example !== 'string' || !entry.example) { problems.push(`${label} has no example`); return; }
    const example = rules.normalizeSource(entry.example);
    if (!rules.isTranslatable(example)) problems.push(`${label}: its example is not text the page translates`);
    if (example.length > MAX_PATTERN_INPUT) problems.push(`${label}: its example is longer than the ${MAX_PATTERN_INPUT} characters patterns are tried on`);
    const written = applyPattern(ready, example);
    if (written === null) problems.push(`${label} does not match its example "${entry.example}"`);
    else if (written !== example) problems.push(`${label}: replace gives "${written}" for the example "${entry.example}"`);
    if (ready.groups > 9) problems.push(`${label} has more than 9 groups`);
    patterns.push({match: entry.match, example: entry.example, replace: entry.replace});
    compiled.push({...ready, match: entry.match, example});
  });
  // Numbers on the page are grouped the way the reader's locale groups them (186.363, 186 363,
  // 1,86,363), so a group that takes a grouped number must take every one of those spellings.
  compiled.forEach((entry, index) => {
    const found = new RegExp(entry.regex.source, entry.regex.flags + 'd').exec(entry.example);
    if (!found) return;
    for (let group = 1; group < found.length; group++) {
      const value = found[group], span = found.indices[group];
      if (typeof value !== 'string' || !/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(value)) continue;
      const [whole, fraction] = value.split('.'), digits = whole.replace(/,/g, '');
      const spellings = [whole.replace(/,/g, '.') + (fraction ? ',' + fraction : ''), whole.replace(/,/g, ' ') + (fraction ? ',' + fraction : ''),
        whole.replace(/,/g, '’') + (fraction ? '.' + fraction : ''), digits + (fraction ? '.' + fraction : ''),
        digits.replace(/(\d)(?=(\d\d)+\d$)/g, '$1,') + (fraction ? '.' + fraction : '')];
      for (const spelling of spellings) {
        const text = entry.example.slice(0, span[0]) + spelling + entry.example.slice(span[1]);
        if (!entry.regex.test(text)) { problems.push(`pattern ${index + 1} (${entry.match}) does not take the number written as "${spelling}", as another locale writes it`); break; }
      }
    }
  });
  // The page uses the first pattern that matches, so an earlier one must not catch a later one's example.
  compiled.forEach((entry, index) => {
    const first = compiled.findIndex(other => other.regex.test(entry.example));
    if (first >= 0 && first < index) problems.push(`pattern ${index + 1} (${entry.match}) is shadowed: pattern ${first + 1} (${compiled[first].match}) already matches its example`);
  });
  if (new Set(patterns.map(entry => entry.match)).size !== patterns.length) problems.push('two patterns share the same match');
  if (patterns.length > MAX_PATTERNS) problems.push(`more than ${MAX_PATTERNS} patterns`);
  if (rules.validateCatalog && patterns.length) {
    try {
      const checked = rules.validateCatalog({code: 'xx', strings: {}, patterns: patterns.map(({match, replace}) => ({match, replace}))}, 'xx');
      for (const skippedPattern of checked.skipped) problems.push(`src/i18n.mjs refuses pattern ${skippedPattern.index + 1}: it ${skippedPattern.reason}`);
    } catch (error) { problems.push(`src/i18n.mjs refuses the pattern list: ${error.message}`); }
  }

  const strings = [...origins.keys()].sort();
  if (strings.length > MAX_STRINGS) problems.push(`more than ${MAX_STRINGS} strings`);

  // 7. assembled text: each shape needs a pattern, written-out strings, or a reason to ignore it
  const ignore = new Map(config.ignoreDynamic.map(entry => [textOf(entry), entry]));
  const usedIgnores = new Set(), open = [];
  const shapeRegex = text => new RegExp('^' + text.split('${}').map(piece => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, ' ?')).join('.*') + '$', 'su');
  // Only deliberate answers count: a pattern's example, or a string written out in the config.
  const samples = [...compiled.map(entry => entry.example), ...[...origins].filter(([, sources]) => [...sources].some(origin => origin.startsWith('config '))).map(([key]) => key)];
  for (const [text, info] of dynamic) {
    if (ignore.has(text)) { usedIgnores.add(text); continue; }
    // Covered when a pattern takes the shape with a number in every gap, or when a deliberate sample has the shape.
    const filled = rules.normalizeSource(text.replaceAll('${}', '7'));
    if (compiled.some(entry => entry.regex.test(filled))) continue;
    const shape = shapeRegex(text);
    if (samples.some(sample => shape.test(sample))) continue;
    open.push({text, origins: [...info.origins]});
  }
  for (const key of ignore.keys()) if (!usedIgnores.has(key)) unused.push(`ignoreDynamic "${key}"`);
  // A hint only: a hand-written pattern whose example fits none of the shapes found in the code may be left over.
  const shapes = [...dynamic.keys()].map(shapeRegex);
  // "keep": true on an entry says the code builds that text in a way this script cannot follow.
  const kept = new Set(config.patterns.filter(entry => entry.keep).map(entry => entry.match));
  const unanchored = [
    ...compiled.slice(0, config.patterns.length).filter(entry => !kept.has(entry.match) && !shapes.some(shape => shape.test(entry.example))).map(entry => `pattern ${entry.match}`),
    ...config.include.filter(entry => !entry.keep).map(entry => rules.normalizeSource(textOf(entry))).filter(key => !shapes.some(shape => shape.test(key))).map(key => `include "${key}"`)];
  for (const pattern of compiled) if (origins.has(pattern.example)) notes.push(`pattern example "${pattern.example}" is also an exact string; the exact string wins`);

  for (const key of [...leftOut.keys()]) if (origins.has(rules.normalizeSource(key)) || dynamic.has(key)) leftOut.delete(key);
  return {strings, patterns, compiled, origins, removed, dynamic, open, notes, problems, unused, scanned, missingFiles, deadFunctions, leftOut, unanchored, dropped, splitHeadings};
}

// ---------------------------------------------------------------------------------------
// --crawl: what the running explorer actually shows
// ---------------------------------------------------------------------------------------
async function loadPlaywright() {
  const require = createRequire(import.meta.url);
  try { return require('playwright'); } catch { /* try the global install next */ }
  try {
    const globalRoot = execFileSync('npm', ['root', '-g'], {encoding: 'utf8'}).trim();
    return createRequire(path.join(globalRoot, 'noop.js'))('playwright');
  } catch { /* reported below */ }
  throw new Error('Playwright was not found. Install it, or run with NODE_PATH=$(npm root -g).');
}

// Runs in the page. Mirrors the walk in src/i18n.mjs: skipped elements, runs of
// neighbouring text nodes read as one text, and the translated attributes.
function collectFromPage(attributeNames) {
  const SKIPPED = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'NOSCRIPT', 'TEMPLATE']);
  const results = [];
  const describe = element => {
    const names = [];
    for (let at = element; at && at.nodeType === 1 && names.length < 4; at = at.parentElement) {
      const cls = typeof at.className === 'string' && at.className.trim() ? '.' + at.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
      names.unshift(at.tagName.toLowerCase() + (at.id ? '#' + at.id : cls));
    }
    return names.join(' > ');
  };
  const classify = element => {
    const tag = element.tagName.toUpperCase();
    if (SKIPPED.has(tag)) return 'skip';
    if ((element.getAttribute('translate') || '').toLowerCase() === 'no' || element.hasAttribute('data-no-translate')) return 'skip';
    const editable = element.getAttribute('contenteditable');
    if (editable !== null && editable.toLowerCase() !== 'false') return 'skip';
    if (/(?:^|\s)font-mono(?:\s|$)/.test(element.getAttribute('class') || '')) return 'skip';
    if (tag === 'TEXTAREA') return 'leaf';
    return tag === 'TIME' && element.hasAttribute('datetime') ? 'time' : 'ordinary';
  };
  const walk = (element, inTime) => {
    const kind = classify(element);
    if (kind === 'skip') return;
    const time = inTime || kind === 'time';
    for (const name of attributeNames) {
      const value = element.getAttribute(name);
      if (typeof value === 'string' && value.trim()) results.push({text: value, attribute: name, time, where: describe(element)});
    }
    if (kind === 'leaf') return;
    let runText = null;
    const flush = () => { if (runText !== null && runText.trim()) results.push({text: runText, attribute: null, time, where: describe(element)}); runText = null; };
    for (const child of element.childNodes) {
      if (child.nodeType === 3) runText = (runText ?? '') + child.nodeValue;
      else if (child.nodeType !== 8) { flush(); if (child.nodeType === 1) walk(child, time); }
    }
    flush();
  };
  if (document.body) walk(document.body, false);
  return results;
}

async function crawl(rules, config, catalog) {
  const {chromium} = await loadPlaywright();
  const base = (valueOf('--base') || config.crawl.base || 'http://127.0.0.1:8770').replace(/\/+$/, '');
  const network = config.crawl.network || 'mainnet';
  const pages = config.crawl.pages || ['/'];
  const settle = Number(valueOf('--settle') || config.crawl.settleMs || 2500);
  const exact = new Set(catalog.strings);
  const untranslatable = new Set(config.untranslatable.map(entry => rules.normalizeSource(textOf(entry))));
  const chainShapes = config.leftAlone.map(entry => ({regex: new RegExp(entry.pattern, 'u'), note: entry.note || entry.pattern}));
  // Names the chain itself reports (token symbols, contract types, pool ids) are shown as they are.
  const apiValues = new Set();
  const rememberValue = value => {
    if (typeof value === 'string') {
      const text = rules.normalizeSource(value);
      if (text && text.length <= 200) { apiValues.add(text.toLowerCase()); apiValues.add(text.replace(/_[0-9a-f]{6}$/i, '').toLowerCase()); }
    } else if (Array.isArray(value)) value.forEach(rememberValue);
    else if (value && typeof value === 'object') Object.values(value).forEach(rememberValue);   // values only: field names are not chain data
  };
  const browser = await chromium.launch();
  const seen = new Map(), uncovered = new Map(), byRule = new Map(), runtimeOnly = [];
  let matchedExact = 0, matchedPattern = 0, runtimeWalks = 0;
  const usedStrings = new Set(), usedPatterns = new Map(), failures = [];
  try {
    const context = await browser.newContext({locale: 'en-US', viewport: {width: 1280, height: 900}});
    const page = await context.newPage();
    page.on('response', response => {
      const url = response.url();
      if (!/\/(?:networks|api\/history|\.netlify\/functions\/history)\//.test(url) || !/json/i.test(response.headers()['content-type'] || '')) return;
      response.json().then(rememberValue, () => {});
    });
    const collect = async route => {
      let items = [];
      try { items = await page.evaluate(collectFromPage, rules.attributes); } catch { return; }
      for (const item of items) {
        if (item.time) continue;                                  // dates and ages are written by Intl, not by a catalog
        const key = rules.normalizeSource(item.text);
        if (!rules.isTranslatable(key)) continue;                 // the runtime's own rule: numbers, addresses, hashes, timestamps
        if (!seen.has(key)) seen.set(key, {route, where: item.where, attribute: item.attribute});
      }
    };
    for (const route of pages) {
      const url = base + route + (route.includes('?') ? '&' : '?') + 'network=' + network;
      process.stdout.write(`  ${route} `);
      try {
        await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 30_000});
        await collect(route);
        await page.waitForFunction(() => document.getElementById('root')?.childElementCount > 0, null, {timeout: 25_000}).catch(() => {});
        await page.waitForTimeout(400);
        await collect(route);
        await page.waitForTimeout(settle);
        await collect(route);
        // One more look, for rows that needed a second request.
        await page.waitForTimeout(Math.min(settle, 2000));
        await collect(route);
        // A second opinion from the runtime itself: the page's own src/i18n.mjs walks the same
        // document and reports every text it would look up. Anything it sees that the walk
        // above did not is checked like the rest. (It cannot say which texts sit inside
        // <time>, so dates and ages reach the "left alone" rules instead of being dropped.)
        const harvested = await page.evaluate(async () => {
          try {
            const module = await import('/i18n.mjs');
            const reader = module.createI18n({document, languages: ['en'], storage: null});
            reader.observe(document.body);
            const texts = reader.harvest();
            reader.stop();
            return texts;
          } catch { return null; }
        }).catch(() => null);
        if (Array.isArray(harvested)) {
          runtimeWalks++;
          for (const key of harvested) if (!seen.has(key)) { seen.set(key, {route, where: 'seen only by the walk in src/i18n.mjs', attribute: null, runtimeOnly: true}); }
        }
        process.stdout.write('ok\n');
      } catch (error) { failures.push(`${route}: ${error.message.split('\n')[0]}`); process.stdout.write('FAILED\n'); }
      await page.waitForTimeout(600);                             // a pause between pages: the preview reads a public node
    }
    await context.close();
  } finally { await browser.close(); }

  for (const [key, info] of seen) {
    if (exact.has(key)) { matchedExact++; usedStrings.add(key); continue; }
    const pattern = key.length <= MAX_PATTERN_INPUT ? catalog.compiled.find(entry => entry.regex.test(key)) : null;
    if (pattern) { matchedPattern++; if (!usedPatterns.has(pattern.match)) usedPatterns.set(pattern.match, []); usedPatterns.get(pattern.match).push(key); continue; }
    const rule = untranslatable.has(key) ? 'untranslatable (config)' : chainShapes.find(shape => shape.regex.test(key))?.note ||
      (apiValues.has(key.toLowerCase()) ? 'a value returned by the chain API' : null);
    if (rule) { if (!byRule.has(rule)) byRule.set(rule, []); byRule.get(rule).push(key); continue; }
    uncovered.set(key, info);
    if (info.runtimeOnly) runtimeOnly.push(key);
  }
  return {seen, uncovered, byRule, matchedExact, matchedPattern, usedStrings, usedPatterns, failures, pages, runtimeWalks, runtimeOnly};
}

// ---------------------------------------------------------------------------------------
// --check: a translation against the source catalog
// ---------------------------------------------------------------------------------------
function checkTranslation(file, rules) {
  const source = JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'));
  const full = path.resolve(process.cwd(), file);
  let target;
  try { target = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (error) { console.error(`Cannot read ${file}: ${error.message}`); return 1; }
  const errors = [], warnings = [], sameAsEnglish = [];
  if (!target || typeof target !== 'object' || Array.isArray(target)) { console.error(`${file} is not a catalog object`); return 1; }
  const expectedCode = path.basename(full, '.json');
  if (target.code !== expectedCode) errors.push(`"code" is ${JSON.stringify(target.code)} but the file name says "${expectedCode}"; the page will refuse the file`);
  const strings = target.strings && typeof target.strings === 'object' && !Array.isArray(target.strings) ? target.strings : null;
  if (target.strings !== undefined && !strings) errors.push('"strings" must be an object of English text to translated text');
  const patterns = Array.isArray(target.patterns) ? target.patterns : [];
  if (target.patterns !== undefined && !Array.isArray(target.patterns)) errors.push('"patterns" must be a list');

  const translated = new Map();
  for (const [key, text] of Object.entries(strings || {})) {
    if (typeof text !== 'string') { errors.push(`the translation of "${key}" is not text`); continue; }
    if (key.length > MAX_TEXT || text.length > MAX_TEXT) errors.push(`"${key.slice(0, 60)}…" or its translation is longer than ${MAX_TEXT} characters; the page will refuse the file`);
    translated.set(rules.normalizeSource(key), text.trim());
  }
  const wanted = new Set(source.strings);
  const missing = source.strings.filter(key => !translated.has(key));
  const empty = source.strings.filter(key => translated.has(key) && !translated.get(key));
  const stale = [...translated.keys()].filter(key => !wanted.has(key));

  const sourcePatterns = new Map(source.patterns.map(entry => [entry.match, entry]));
  const have = new Map();
  patterns.forEach((entry, index) => {
    const label = `pattern ${index + 1} (${entry?.match})`;
    const ready = compilePattern(entry);
    if (typeof ready === 'string') { errors.push(`${label} ${ready}; the page will leave it out`); return; }
    have.set(entry.match, entry);
    const original = sourcePatterns.get(entry.match);
    if (!original) return;
    const written = applyPattern(ready, rules.normalizeSource(original.example));
    if (written === null || !written.trim()) errors.push(`${label} gives nothing for the source example "${original.example}"`);
    const groups = digits => [...digits.matchAll(/\$([1-9])/g)].map(found => found[1]).sort().join('');
    if (groups(entry.replace) !== groups(original.replace)) warnings.push(`${label}: replace uses ${groups(entry.replace) ? '$' + groups(entry.replace).split('').join(' $') : 'no groups'}, the source uses ${groups(original.replace) ? '$' + groups(original.replace).split('').join(' $') : 'none'}`);
    if (entry.replace === original.replace && /\p{L}/u.test(original.replace.replace(/\$[1-9]/g, ''))) sameAsEnglish.push(entry.match);
  });
  const missingPatterns = source.patterns.filter(entry => !have.has(entry.match));
  const stalePatterns = [...have.keys()].filter(match => !sourcePatterns.has(match));
  // The page uses the first pattern that matches: the order must keep every source example on its own pattern.
  const ordered = patterns.map(compilePattern).map((ready, index) => typeof ready === 'string' ? null : {ready, match: patterns[index].match});
  for (const original of source.patterns) {
    const example = rules.normalizeSource(original.example);
    const first = ordered.find(entry => entry && entry.ready.regex.test(example));
    if (first && first.match !== original.match && have.has(original.match)) errors.push(`pattern order: "${original.example}" is caught by ${first.match} before ${original.match}`);
  }
  if (rules.validateCatalog) {
    try { rules.validateCatalog(target, expectedCode); } catch (error) { errors.push(`src/i18n.mjs refuses this file: ${error.message}`); }
  }

  const total = source.strings.length, done = total - missing.length - empty.length;
  console.log(`${file}: ${done} of ${total} strings translated, ${source.patterns.length - missingPatterns.length} of ${source.patterns.length} patterns present`);
  const show = (title, items, format = item => JSON.stringify(item)) => { if (items.length) { console.log(`\n${title} (${items.length}):`); for (const item of items) console.log('  ' + format(item)); } };
  show('Missing strings', missing);
  show('Present but not translated yet (empty)', empty);
  show('No longer in the source (safe to delete)', stale);
  show('Missing patterns', missingPatterns, entry => `${entry.match}   e.g. ${JSON.stringify(entry.example)}`);
  show('Patterns no longer in the source (safe to delete)', stalePatterns);
  show('Patterns whose replacement is still the English text', sameAsEnglish, item => item);
  show('Look again', warnings, item => item);
  show('Errors', errors, item => item);
  return missing.length || empty.length || missingPatterns.length || errors.length ? 1 : 0;
}

// ---------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------
const rules = await loadRuntimeRules();

if (has('--check')) {
  const file = valueOf('--check');
  if (!file) { console.error('Usage: --check locales/<code>.json'); process.exit(2); }
  if (!fs.existsSync(OUTPUT_PATH)) { console.error('locales/source.json does not exist yet: run the script without --check first'); process.exit(2); }
  process.exit(checkTranslation(file, rules));
}
if (has('--stub')) {
  const code = valueOf('--stub');
  if (!code || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(code)) { console.error('Usage: --stub <language code>'); process.exit(2); }
  const source = JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'));
  process.stdout.write(JSON.stringify({code, strings: Object.fromEntries(source.strings.map(key => [key, ''])),
    patterns: source.patterns.map(({match, replace}) => ({match, replace}))}, null, 2) + '\n');
  process.exit(0);
}

const config = readConfig();
const catalog = await buildCatalog(rules, config);
const output = JSON.stringify({strings: catalog.strings, patterns: catalog.patterns}, null, 2) + '\n';
let previous = null;
try { previous = JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8')); } catch { /* first run */ }

if (has('--report')) {
  console.log('STRINGS');
  for (const key of catalog.strings) console.log(`  ${JSON.stringify(key)}\n      ${[...catalog.origins.get(key)].slice(0, 4).join(', ')}`);
  console.log('\nREMOVED');
  for (const [key, info] of [...catalog.removed].sort()) console.log(`  ${JSON.stringify(key.slice(0, 120))}  [${info.reason}]  ${[...info.origins].slice(0, 2).join(', ')}`);
  console.log('\nASSEMBLED TEXT (${} is a run-time value)');
  const ignored = new Set(config.ignoreDynamic.map(textOf)), openShapes = new Set(catalog.open.map(entry => entry.text));
  for (const [text, info] of [...catalog.dynamic].sort()) console.log(`  [${openShapes.has(text) ? 'OPEN' : ignored.has(text) ? 'ignored' : 'covered'}] ${JSON.stringify(text)}\n      ${[...info.origins].slice(0, 3).join(', ')}`);
  console.log('\nLEFT OUT (reads like words, judged not to be text for the reader; add to "include" if that is wrong)');
  for (const [text, why] of [...catalog.leftOut].sort()) console.log(`  ${JSON.stringify(text.slice(0, 150))}\n      ${why}`);
  if (catalog.deadFunctions.length) console.log(`\nUNREFERENCED FUNCTIONS IN THE BUNDLE (not read): ${catalog.deadFunctions.join(', ')}`);

  console.log('');
}

console.log(`Rules for what can be translated: ${rules.origin}`);
console.log(`Read ${catalog.scanned.length} modules, the compiled views and the static shell`);
console.log(`${catalog.strings.length} strings, ${catalog.patterns.length} patterns (${config.patterns.length} written by hand, ${catalog.patterns.length - config.patterns.length} derived from labels)`);
if (previous) {
  const before = new Set(previous.strings || []), after = new Set(catalog.strings);
  const added = catalog.strings.filter(key => !before.has(key)), gone = [...before].filter(key => !after.has(key));
  const beforePatterns = new Set((previous.patterns || []).map(entry => entry.match)), afterPatterns = new Set(catalog.patterns.map(entry => entry.match));
  const addedPatterns = [...afterPatterns].filter(match => !beforePatterns.has(match)), gonePatterns = [...beforePatterns].filter(match => !afterPatterns.has(match));
  if (added.length || gone.length || addedPatterns.length || gonePatterns.length) {
    console.log(`Since the last catalog: +${added.length} / -${gone.length} strings, +${addedPatterns.length} / -${gonePatterns.length} patterns`);
    const limit = has('--report') ? Infinity : 40;
    for (const key of added.slice(0, limit)) console.log(`  + ${JSON.stringify(key)}`);
    if (added.length > limit) console.log(`  … ${added.length - limit} more (use --report)`);
    for (const key of gone.slice(0, limit)) console.log(`  - ${JSON.stringify(key)}`);
    if (gone.length > limit) console.log(`  … ${gone.length - limit} more (use --report)`);
    for (const match of addedPatterns) console.log(`  + pattern ${match}`);
    for (const match of gonePatterns) console.log(`  - pattern ${match}`);
  } else console.log('No change since the last catalog');
}
let attention = 0;
const list = (title, items, format = item => item) => { if (!items.length) return; attention += items.length; console.log(`\n${title} (${items.length}):`); for (const item of items) console.log('  ' + format(item)); };
list('PROBLEMS', catalog.problems);
list('TEXT THE PAGE CANNOT TRANSLATE AS WRITTEN (left out of the catalog)', catalog.dropped);
list('ASSEMBLED TEXT WITH NO PATTERN (add a pattern, write the strings out in "include", or add an "ignoreDynamic" entry with the reason)',
  catalog.open, entry => `${JSON.stringify(entry.text)}   ${entry.origins.slice(0, 2).join(', ')}`);
list('HEADINGS SPLIT INTO WORDS AND A STYLED ELEMENT (translated word by word; render each as one text, see ui_text.py)', catalog.splitHeadings);
list('CONFIG ENTRIES THAT MATCH NOTHING ANY MORE (safe to delete)', catalog.unused);
list('PATTERNS AND INCLUDED STRINGS THAT FIT NO ASSEMBLED TEXT FOUND IN THE CODE (probably left over from an earlier wording: delete them, or mark them "keep": true)', catalog.unanchored);
if (catalog.notes.length) { console.log('\nNotes:'); for (const note of catalog.notes) console.log('  ' + note); }
if (catalog.missingFiles.length) console.log(`\nNot in the tree yet (run again when they exist): ${catalog.missingFiles.join(', ')}`);

if (has('--dry-run')) console.log('\n--dry-run: locales/source.json was not written');
else if (catalog.problems.length) console.log('\nlocales/source.json was NOT written: fix the problems above first');
else {
  fs.mkdirSync(path.dirname(OUTPUT_PATH), {recursive: true});
  if (!fs.existsSync(OUTPUT_PATH) || fs.readFileSync(OUTPUT_PATH, 'utf8') !== output) fs.writeFileSync(OUTPUT_PATH, output);
  console.log(`\nWrote ${relative(OUTPUT_PATH)}`);
}

let crawlFailed = false;
if (has('--crawl')) {
  // The catalog is read from src/, the preview shows dist/. When the two differ the crawl
  // can report text that src no longer has, or miss text that is not built yet.
  const unbuilt = catalog.scanned.filter(file => { const built = path.join(ROOT, 'dist', path.basename(file));
    return !fs.existsSync(built) || fs.readFileSync(built, 'utf8') !== fs.readFileSync(path.join(ROOT, file), 'utf8'); });
  if (unbuilt.length) console.log(`\nNOTE: dist/ is not the current build of ${unbuilt.join(', ')}. Run "python3 build.py" first, or read the result below with that in mind.`);
  console.log('\nCrawling the preview (one page at a time):');
  const result = await crawl(rules, config, catalog);
  console.log(`\n${result.seen.size} distinct translatable texts seen on ${result.pages.length} pages: ${result.matchedExact} exact strings, ${result.matchedPattern} by pattern, ` +
    `${[...result.byRule.values()].reduce((sum, items) => sum + items.length, 0)} left alone by rule, ${result.uncovered.size} NOT COVERED`);
  for (const [rule, items] of result.byRule) console.log(`  by rule "${rule}": ${items.length}${has('--report') ? '\n    ' + items.map(item => JSON.stringify(item)).join('\n    ') : ' (e.g. ' + items.slice(0, 4).map(item => JSON.stringify(item)).join(', ') + ')'}`);
  console.log(result.runtimeWalks ? `The page's own src/i18n.mjs walked ${result.runtimeWalks} of ${result.pages.length} pages as a second opinion` +
    (result.runtimeOnly.length ? `; ${result.runtimeOnly.length} uncovered texts were seen only by it` : '; everything it saw is covered as well')
    : 'The preview does not serve /i18n.mjs yet, so the runtime could not give a second opinion');
  if (result.failures.length) { console.log('\nPages that could not be opened:'); for (const failure of result.failures) console.log('  ' + failure); }
  if (result.uncovered.size) {
    console.log('\nNOT COVERED (add a string or a pattern; chain data belongs under "leftAlone" or "untranslatable"):');
    for (const [key, info] of [...result.uncovered].sort()) console.log(`  ${JSON.stringify(key)}\n      ${info.route}  ${info.attribute ? '[' + info.attribute + '] ' : ''}${info.where}`);
  } else console.log('Everything the pages showed is in the catalog or matches a pattern.');
  if (has('--report')) {
    console.log('\nWhat each pattern matched (first three):');
    for (const [match, keys] of result.usedPatterns) console.log(`  ${match}\n    ${keys.slice(0, 3).map(key => JSON.stringify(key)).join('\n    ')}${keys.length > 3 ? `\n    … ${keys.length - 3} more` : ''}`);
    const unseenPatterns = catalog.patterns.filter(entry => !result.usedPatterns.has(entry.match));
    console.log(`\nPatterns not seen in this crawl (${unseenPatterns.length} of ${catalog.patterns.length}; other states and pages use them):`);
    for (const entry of unseenPatterns) console.log(`  ${entry.match}`);
  }
  crawlFailed = result.uncovered.size > 0 || result.failures.length > 0;
}
process.exit(crawlFailed || (has('--strict') && attention > 0) || catalog.problems.length ? 1 : 0);

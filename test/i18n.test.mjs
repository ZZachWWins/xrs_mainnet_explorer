// Synthetic data only: a hand-written DOM and MutationObserver, invented catalogs and
// addresses. Covers the language list, catalog validation, lookups, loading and the
// page translator that keeps a compiled UI in the reader's language.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {LANGUAGES, LANGUAGE_CODES, DEFAULT_LANGUAGE, languageByCode, matchLanguage, localeFor} from '../src/languages.mjs';
import {validateCatalog, createTranslator, createI18n, normalizeSource, isTranslatable, TRANSLATED_ATTRIBUTES} from '../src/i18n.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (turns = 6) => { for (let i = 0; i < turns; i++) await tick(); };
const ADDRESS = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', HASH = '0a401c139eef73f049010450d4aa13ef38636799784d01bbc0ecdb9c71facaf3';

// ---- a tiny DOM: just what the translator touches, with real mutation records ----
function createDom() {
  const observers = new Set();
  let writes = 0;
  const report = (target, entry) => { for (const observer of observers) observer.offer(target, entry); };
  class Text {
    nodeType = 3; parentNode = null; #value;
    constructor(value) { this.#value = String(value); }
    get nodeValue() { return this.#value; }
    set nodeValue(value) { writes++; this.#value = String(value); report(this, {type: 'characterData', target: this}); }
  }
  class Comment { nodeType = 8; parentNode = null; nodeValue = 'note'; }
  class Element {
    nodeType = 1; parentNode = null; childNodes = []; #attributes = new Map();
    constructor(tag, attributes = {}, children = []) {
      this.tagName = tag.toUpperCase();
      for (const [name, value] of Object.entries(attributes)) this.#attributes.set(name, String(value));
      for (const child of children) this.#adopt(child);
    }
    #adopt(child) {
      const node = typeof child === 'string' ? new Text(child) : child;
      if (node.parentNode) node.parentNode.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
      node.parentNode = this; this.childNodes.push(node);
      return node;
    }
    hasAttributes() { return this.#attributes.size > 0; }
    getAttribute(name) { return this.#attributes.has(name) ? this.#attributes.get(name) : null; }
    setAttribute(name, value) { writes++; this.#attributes.set(name, String(value)); report(this, {type: 'attributes', target: this, attributeName: name}); }
    removeAttribute(name) { this.#attributes.delete(name); report(this, {type: 'attributes', target: this, attributeName: name}); }
    append(...children) {
      const addedNodes = children.map(child => this.#adopt(child));
      report(this, {type: 'childList', target: this, addedNodes, removedNodes: []});
      return addedNodes[0];
    }
    remove(child) {
      this.childNodes.splice(this.childNodes.indexOf(child), 1);
      report(this, {type: 'childList', target: this, addedNodes: [], removedNodes: [child]});
      child.parentNode = null;
    }
    get textContent() { return this.childNodes.map(node => node.nodeType === 3 ? node.nodeValue : node.nodeType === 1 ? node.textContent : '').join(''); }
    set textContent(value) {
      const removedNodes = this.childNodes.splice(0);
      for (const node of removedNodes) node.parentNode = null;
      const added = this.#adopt(String(value));
      report(this, {type: 'childList', target: this, addedNodes: [added], removedNodes});
    }
  }
  class MutationObserver {
    #targets = new Map(); #queue = [];
    constructor(callback) { this.callback = callback; observers.add(this); }
    observe(target, options) { this.#targets.set(target, options); }
    disconnect() { this.#targets.clear(); this.#queue.length = 0; }
    takeRecords() { return this.#queue.splice(0); }
    get pending() { return this.#queue.length; }
    offer(target, entry) {
      for (let at = target; at; at = at.parentNode) {
        const options = this.#targets.get(at);
        if (!options || (at !== target && !options.subtree)) continue;
        if (entry.type === 'attributes' && (!options.attributes || (options.attributeFilter && !options.attributeFilter.includes(entry.attributeName)))) return;
        if ((entry.type === 'characterData' && !options.characterData) || (entry.type === 'childList' && !options.childList)) return;
        this.#queue.push(entry);
        return;
      }
    }
  }
  // An observer from a very old engine: it cannot hand back what is waiting.
  class PlainObserver extends MutationObserver { takeRecords = undefined; }
  /** Runs observer callbacks until the page is quiet, like the browser's microtask checkpoint. */
  const deliver = () => {
    for (let rounds = 0; ; rounds++) {
      const busy = [...observers].filter(observer => observer.pending);
      if (!busy.length) return rounds;
      assert.ok(rounds < 10, 'the translator must not keep reacting to its own writes');
      for (const observer of busy) { const records = []; while (observer.pending) records.push(...MutationObserver.prototype.takeRecords.call(observer)); observer.callback(records, observer); }
    }
  };
  const el = (tag, attributes, ...children) => new Element(tag, attributes || {}, children);
  return {el, text: value => new Text(value), comment: () => new Comment(), MutationObserver, PlainObserver, deliver,
    writes: () => writes, pending: () => [...observers].reduce((sum, observer) => sum + observer.pending, 0)};
}

// ---- catalogs and loading ----
const SPANISH = {code: 'es', strings: {
  'Latest Transactions': 'Últimas transacciones', 'Loading': 'Cargando', 'Loaded': 'Cargado', 'Search': 'Buscar', 'Copy': 'Copiar', 'Copied': 'Copiado',
  'Search by address, block or transaction': 'Buscar por dirección, bloque o transacción', 'Network status': 'Estado de la red',
  'Xeris logo': 'Logotipo de Xeris', 'Direction': 'Dirección', 'just now': 'ahora mismo', 'Success': 'Correcto', 'Current': 'Actual', 'Actual': 'Real',
  'Showing {count} results': 'Mostrando {count} resultados', 'Hello, {name}!': '¡Hola, {name}!', 'Not translated yet': '',
}, patterns: [
  {match: '^Showing ([\\d,]+)–([\\d,]+) of ([\\d,]+) transactions$', replace: 'Mostrando $1–$2 de $3 transacciones'},
  {match: '^(\\d+) mins? ago$', replace: 'hace $1 min'},
  {match: '^Page (\\d+) of (\\d+)$', replace: 'Página $1 de $2'},
  {match: '^(\\d+) blocks$', replace: '$1 bloques'}, {match: '^1 block$', replace: '1 bloque'},
  {match: '^Updated (\\d+)s ago$', replace: 'Actualizado hace $1 s'},
]};
const jsonResponse = (value, {status = 200, type = 'application/json; charset=utf-8'} = {}) =>
  new Response(typeof value === 'string' ? value : JSON.stringify(value), {status, headers: {'content-type': type}});
const memoryStorage = (initial = {}) => {
  const values = new Map(Object.entries(initial));
  return {values, getItem: key => values.has(key) ? values.get(key) : null, setItem: (key, value) => { values.set(key, String(value)); }, removeItem: key => { values.delete(key); }};
};
/** A fetch that answers every language request from memory and records what was asked. */
const catalogFetch = (catalogs = {es: SPANISH}, calls = []) => async (url, options) => {
  calls.push({url, options});
  const code = /^\/locales\/([a-z]+)\.json$/.exec(url)?.[1];
  return catalogs[code] ? jsonResponse(catalogs[code]) : jsonResponse('<!doctype html><title>Explorer</title>', {type: 'text/html'});
};
const KEY = 'xeris:explorer:language';
async function spanishPage(dom, extra = {}) {
  const i18n = createI18n({storage: memoryStorage({[KEY]: 'es'}), languages: ['en-US'], fetchImpl: catalogFetch(), MutationObserver: dom.MutationObserver, ...extra});
  assert.equal(await i18n.ready, true);
  return i18n;
}

// ---- languages ----
test('the language list is exactly the fourteen supported languages, each with its own name and number format', () => {
  assert.deepEqual(LANGUAGE_CODES, ['en', 'es', 'pt', 'fr', 'de', 'it', 'tr', 'ru', 'zh', 'ja', 'ko', 'hi', 'id', 'vi']);
  assert.equal(DEFAULT_LANGUAGE, 'en');
  assert.ok(Object.isFrozen(LANGUAGES) && LANGUAGES.every(Object.isFrozen));
  for (const entry of LANGUAGES) {
    assert.deepEqual(Object.keys(entry), ['code', 'name', 'native', 'locale']);
    assert.ok(entry.name && entry.native && entry.locale.startsWith(entry.code + '-'));
    assert.deepEqual(Intl.getCanonicalLocales(entry.locale), [entry.locale]);
    assert.equal(languageByCode(entry.code), entry);
  }
  assert.equal(languageByCode('pt').locale, 'pt-BR'); assert.equal(languageByCode('zh').locale, 'zh-CN');
  assert.equal(languageByCode('zh').name, 'Chinese (Simplified)'); assert.equal(languageByCode('es').native, 'Español');
  for (const unknown of ['xx', 'EN', '', null, undefined, 7, '__proto__', 'constructor']) assert.equal(languageByCode(unknown), null);
});

test('the browser language is matched whatever its region, in the reader\'s order, with English as the default', () => {
  assert.equal(matchLanguage(['pt-PT', 'en']), 'pt'); assert.equal(matchLanguage(['zh-TW']), 'zh'); assert.equal(matchLanguage(['ZH_hans_CN']), 'zh');
  assert.equal(matchLanguage(['nl-NL', 'de-AT', 'fr']), 'de'); assert.equal(matchLanguage(['en-GB', 'es']), 'en');
  assert.equal(matchLanguage(['in-ID']), 'id'); assert.equal(matchLanguage('ja-JP'), 'ja');
  for (const nothing of [[], ['nl', 'sv-SE'], null, undefined, {}, 42, [null, 7, {}, '', '*', 'e', 'english', 'es'.repeat(30)]]) assert.equal(matchLanguage(nothing), 'en');
});

test('numbers and dates follow the reader\'s own region for the language when the browser names one', () => {
  assert.equal(localeFor('pt', ['en-US', 'pt-PT']), 'pt-PT'); assert.equal(localeFor('pt', ['en-US']), 'pt-BR');
  assert.equal(localeFor('en', ['en-GB']), 'en-GB'); assert.equal(localeFor('en', ['en']), 'en-US'); assert.equal(localeFor('es', ['es_MX']), 'es-MX');
  // The catalog is Simplified Chinese, so a Traditional region does not change the format.
  assert.equal(localeFor('zh', ['zh-TW', 'zh-Hant-HK']), 'zh-CN'); assert.equal(localeFor('zh', ['zh-Hans-SG']), 'zh-SG');
  assert.equal(localeFor('xx', ['fr-CA']), 'en-US'); assert.equal(localeFor('fr', null), 'fr-FR'); assert.equal(localeFor('fr', ['fr-not a tag', 7]), 'fr-FR');
});

// ---- catalog validation ----
test('a good catalog becomes a lookup table and compiled patterns', () => {
  const catalog = validateCatalog(SPANISH, 'es');
  assert.ok(catalog.strings instanceof Map); assert.equal(catalog.strings.get('Loading'), 'Cargando');
  assert.equal(catalog.strings.has('Not translated yet'), false, 'an empty translation means the English stays');
  assert.equal(catalog.patterns.length, SPANISH.patterns.length); assert.deepEqual(catalog.skipped, []);
  assert.ok(catalog.patterns.every(pattern => pattern.regex instanceof RegExp && typeof pattern.replace === 'string'));
  assert.equal(validateCatalog({code: 'fr'}, 'fr').strings.size, 0);
  // Keys are stored the way text is looked up: trimmed, inner space collapsed.
  assert.equal(validateCatalog({code: 'fr', strings: {'  Block \n  height ': ' Hauteur de bloc '}}, 'fr').strings.get('Block height'), 'Hauteur de bloc');
});

test('a catalog of the wrong shape, language or size is rejected', () => {
  const many = count => Object.fromEntries(Array.from({length: count}, (_, i) => ['Key ' + i, 'Valeur ' + i]));
  const pattern = {match: '^(\\d+) blocks$', replace: '$1 blocs'};
  for (const bad of [null, undefined, 'es', 7, [], {}, {code: 'es', strings: []}, {code: 'es', strings: null}, {code: 'es', strings: 'x'},
    {code: 'es', strings: {}, patterns: {}}, {code: 'pt', strings: {}}, {strings: {}},
    {code: 'es', strings: {Loading: 7}}, {code: 'es', strings: {Loading: null}}, {code: 'es', strings: {Loading: ['Cargando']}},
    {code: 'es', strings: {['A'.repeat(601)]: 'x'}}, {code: 'es', strings: {Loading: 'x'.repeat(601)}},
    {code: 'es', strings: many(6001)}, {code: 'es', strings: {}, patterns: Array.from({length: 301}, () => pattern)}])
    assert.throws(() => validateCatalog(bad, 'es'), /Language file/);
  assert.throws(() => validateCatalog({code: 'es', strings: {}}, undefined), /Language file/);
  assert.equal(validateCatalog({code: 'es', strings: many(6000), patterns: Array.from({length: 300}, () => pattern)}, 'es').strings.size, 6000);
  assert.equal(validateCatalog({code: 'es', strings: {['A'.repeat(600)]: 'x'.repeat(600)}}, 'es').strings.size, 1);
});

test('a pattern that cannot be used safely is left out and reported, and the rest of the catalog still works', () => {
  const patterns = [
    {match: '^(\\d+) blocks$', replace: '$1 bloques'},                 // 0 kept
    {match: '^(\\d+ blocks$', replace: 'x'},                           // 1 not a valid expression
    {match: '(\\d+) blocks$', replace: 'x'},                           // 2 no ^
    {match: '^(\\d+) blocks', replace: 'x'},                           // 3 no $
    {match: '^costs \\$', replace: 'x'},                               // 4 the $ is an escaped dollar sign, not the end
    {match: '^' + 'a'.repeat(300) + '$', replace: 'x'},                // 5 too long
    {match: '^(\\d+) blocks$', replace: '$0 bloques'},                 // 6 $0 is not allowed
    {match: '^(\\d+) blocks$', replace: 'cuesta $ 5'},                 // 7 a bare $
    {match: '^(\\d+) blocks$', replace: '$1 de $2'},                   // 8 no second group
    {match: '^(a+)+$', replace: 'x'},                                  // 9 could take very long on one string
    {match: '^(\\d+) blocks$', replace: '$&'},                         // 10 only $1 to $9
    {match: '^(\\d+) blocks$', replace: '   '},                        // 11 would blank the text
    {match: 7, replace: 'x'}, null, 'text', {match: '^a$'},             // 12-15 not patterns
    {match: '^Fee: ([\\d.]+)%$', replace: 'Comisión: $1 %'},           // 16 kept
  ];
  const catalog = validateCatalog({code: 'es', strings: {Loading: 'Cargando'}, patterns}, 'es');
  assert.equal(catalog.patterns.length, 2);
  assert.deepEqual(catalog.skipped.map(entry => entry.index), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.ok(catalog.skipped.every(entry => typeof entry.reason === 'string' && entry.reason.length > 5));
  const {translate} = createTranslator(catalog);
  assert.equal(translate('12 blocks'), '12 bloques'); assert.equal(translate('Fee: 0.3%'), 'Comisión: 0.3 %'); assert.equal(translate('Loading'), 'Cargando');
});

test('a pattern that could keep the browser busy for minutes on one ordinary line is left out, however it is written', () => {
  // Each of these has a repeated group whose inside can match the same text in more than one way.
  // They are only ever validated here, never run: one 150-character line is enough to hang a tab.
  const slow = ['^(a+)+$', '^((\\w+\\s?)x?)+$', '^(\\w|\\w\\w| )+$', '^(.*a){12}$', '^(?:\\w?\\w?)*!$', '^(?:(?:ab)+c)*$', '^(?:\\w{1,3} ?){2,}$', '^(?:x(?=(a+)))+$',
    // Every ".+" multiplies the ways a line can be split: five of them take seconds on one 300-character line.
    '^(.+) (.+) (.+) (.+) (.+) done$', '^Sent .*, .*, .{0,}, .{2,9}, .* in total$'];
  const fine = [
    {match: '^(\\d{1,3}(?:,\\d{3})*) blocks$', replace: '$1 bloques'}, {match: '^(\\d+) mins? ago$', replace: 'hace $1 min'},
    {match: '^(?:Sent|Received) ([\\d.,]+) (\\w+)$', replace: 'Movimiento de $1 $2'}, {match: '^([+*-]\\d)+ change$', replace: 'cambio $1'},
    {match: '^Fee \\((\\d+)\\)+$', replace: 'Comisión ($1)'}, {match: '^(\\w+)( \\(pending\\))?$', replace: '$1 pendiente'},
    {match: '^Swapped (.+) for (.+) in (.+) at (.+)$', replace: 'Cambió $1 por $2 en $3 a las $4'}, {match: '^Code .{4} [.+*]{5} (.+)\\.+$', replace: 'Código $1'}];
  const catalog = validateCatalog({code: 'es', patterns: [...slow.map(match => ({match, replace: 'x'})), ...fine]}, 'es');
  assert.deepEqual(catalog.skipped.map(entry => entry.index), slow.map((_, index) => index));
  assert.ok(catalog.skipped.every(entry => /slow/.test(entry.reason)));
  const {translate} = createTranslator(catalog);
  assert.equal(translate('1,234,567 blocks'), '1,234,567 bloques'); assert.equal(translate('Received 2.5 XRS'), 'Movimiento de 2.5 XRS');
  assert.equal(translate('+1-2 change'), 'cambio -2'); assert.equal(translate('Fee (3))'), 'Comisión (3)');
  assert.equal(translate('Swapped 5 XRS for 3 USDX in Pool A at 12:30'), 'Cambió 5 XRS por 3 USDX en Pool A a las 12:30');
  // Ordinary text that none of the kept patterns match is answered at once.
  assert.equal(translate('ab '.repeat(60) + '!'), null);
});

test('a browser tab name joined by middle dots is translated part by part, and nothing else is', () => {
  const catalog = validateCatalog({code: 'de', strings: {Transactions: 'Transaktionen', 'Xeris Mainnet Beta Explorer': 'Xeris Mainnet Beta Explorer (DE)', 'Mainnet Beta · Live': 'Mainnet Beta · Aktuell', Validator: 'Validator (DE)', Pool: 'Pool (DE)'},
    patterns: [{match: '^Block (\\d[\\d.,]*)$', replace: 'Block Nr. $1'}, {match: '^Validator · (.+)$', replace: 'Prüfer · $1'}]}, 'de');
  const {translate} = createTranslator(catalog), tab = text => translate(text, {joined: true});
  // A browser tab's name: the page, then the site.
  assert.equal(tab('Transactions · Xeris Mainnet Beta Explorer'), 'Transaktionen · Xeris Mainnet Beta Explorer (DE)');
  assert.equal(tab('Block 186,363 · Xeris Mainnet Beta Explorer'), 'Block Nr. 186,363 · Xeris Mainnet Beta Explorer (DE)');
  // A part with no translation (a record's own name) stays exactly as written.
  assert.equal(tab('Wallet 8TfDYQ…gAr8Tj · Xeris Mainnet Beta Explorer'), 'Wallet 8TfDYQ…gAr8Tj · Xeris Mainnet Beta Explorer (DE)');
  // A translation of the whole text, exact or by pattern, always comes first.
  assert.equal(tab('Mainnet Beta · Live'), 'Mainnet Beta · Aktuell'); assert.equal(translate('Mainnet Beta · Live'), 'Mainnet Beta · Aktuell');
  assert.equal(tab('Validator · Alpha'), 'Prüfer · Alpha');
  // Nothing to translate in any part, or too many parts: the caller keeps its own text.
  assert.equal(tab('Alpha · Beta'), null);
  assert.equal(tab('Transactions · Transactions · Transactions · Transactions · Transactions'), null);
  assert.equal(tab('Transactions · Transactions · Transactions · Transactions'), 'Transaktionen · Transaktionen · Transaktionen · Transaktionen');
  // Anywhere else on the page a joined text is never split: a part may be somebody's own name. A validator
  // that calls itself "Pool" keeps that name in a chart's tooltip.
  assert.equal(translate('7xKX…9rQm · Validator · Pool'), null);
  assert.equal(translate('Transactions · Xeris Mainnet Beta Explorer'), null);
  assert.equal(translate('Transactions · Xeris Mainnet Beta Explorer', {patternsOnly: true}), null);
});

test('on the page, only the browser tab is translated part by part; the same words in a tooltip or a line stay whole', async () => {
  const dom = createDom();
  const title = dom.el('title', null, 'Search · Loading'), line = dom.el('p', null, 'Search · Loading'), tip = dom.el('span', {title: 'Search · Loading'}, 'x');
  const i18n = await spanishPage(dom);
  i18n.observe(title); i18n.observe(dom.el('main', null, line, tip));
  assert.equal(title.textContent, 'Buscar · Cargando');
  assert.equal(line.textContent, 'Search · Loading'); assert.equal(tip.getAttribute('title'), 'Search · Loading');
  // The header names a new page: the tab follows, part by part again.
  title.textContent = 'Loading · Search'; dom.deliver();
  assert.equal(title.textContent, 'Cargando · Buscar');
});

test('a pattern always has to match the whole text, even when it lists alternatives', () => {
  const {translate} = createTranslator(validateCatalog({code: 'es', patterns: [{match: '^Sent|Received$', replace: 'Movimiento'}, {match: '^\\p{Lu}{3} price$', replace: 'Precio'}]}, 'es'));
  assert.equal(translate('Sent'), 'Movimiento'); assert.equal(translate('Received'), 'Movimiento');
  assert.equal(translate('Sent to a pool'), null); assert.equal(translate('Not Received'), null);
  assert.equal(translate('XRS price'), 'Precio');
});

// ---- lookups ----
test('text is found exactly or after its spacing is tidied; unknown text gives null so the caller keeps its own', () => {
  const {translate} = createTranslator(validateCatalog(SPANISH, 'es'));
  assert.equal(translate('Latest Transactions'), 'Últimas transacciones');
  assert.equal(translate('  Latest \n\t Transactions\u00a0 '), 'Últimas transacciones');
  assert.equal(translate('latest transactions'), null, 'lookups are case-sensitive: a different spelling is a different string');
  assert.equal(translate('Something new'), null); assert.equal(translate('Not translated yet'), null);
  for (const odd of [null, undefined, 7, {}, [], '', '   ', 'x'.repeat(5000)]) assert.equal(translate(odd), null);
  assert.equal(normalizeSource('  a \n b  '), 'a b'); assert.equal(normalizeSource(null), '');
});

test('patterns carry numbers across unchanged', () => {
  const {translate} = createTranslator(validateCatalog(SPANISH, 'es'));
  assert.equal(translate('Showing 1–25 of 1,234 transactions'), 'Mostrando 1–25 de 1,234 transacciones');
  assert.equal(translate('5 mins ago'), 'hace 5 min'); assert.equal(translate('1 min ago'), 'hace 1 min');
  assert.equal(translate('Page 3 of 12'), 'Página 3 de 12');
  assert.equal(translate('Showing 1–25 of many transactions'), null);
  // Patterns are for short text; a long paragraph is only ever an exact string.
  const loose = createTranslator(validateCatalog({code: 'es', strings: {['Long '.repeat(80)]: 'Largo'}, patterns: [{match: '^(.+)$', replace: 'P: $1'}]}, 'es'));
  assert.equal(loose.translate('word '.repeat(60)), 'P: ' + 'word '.repeat(60).trim()); assert.equal(loose.translate('word '.repeat(61)), null);
  assert.equal(loose.translate('Long '.repeat(80)), 'Largo');
  // Inside a <time>, only patterns apply.
  assert.equal(translate('just now'), 'ahora mismo'); assert.equal(translate('just now', {patternsOnly: true}), null);
  assert.equal(translate('5 mins ago', {patternsOnly: true}), 'hace 5 min');
  assert.equal(translate('5 mins ago', null), 'hace 5 min');
});

test('addresses, hashes, numbers and timestamps are never translated, whatever the catalog says', () => {
  const chain = [ADDRESS, HASH, '0x' + HASH, `Sent to ${ADDRESS}`, `${ADDRESS} (this address)`, '7xKXtg2CW87d…RuJosgAsU', '0a401c13...71facaf3',
    '1,234.56', '42', '100%', '—', '…', '$12.50', '+5 / −3', '2026-11-29 23:57:43 UTC', '2026-11-29T23:57:43.000Z', '2026-11-29'];
  const strings = Object.fromEntries(chain.map(value => [value, 'TRANSLATED']));
  const {translate, t} = createTranslator(validateCatalog({code: 'es', strings, patterns: [{match: '^(.+)$', replace: 'TRANSLATED $1'}]}, 'es'));
  for (const value of chain) { assert.equal(translate(value), null, value); assert.equal(t(value), value); assert.equal(isTranslatable(value), false, value); }
  // Ordinary words stay translatable, including ones joined by an ellipsis.
  for (const words of ['Loading', 'Wait…done', 'XRS', '5 mins ago', 'Block 27201', 'Loading...']) { assert.equal(isTranslatable(words), true, words); assert.equal(translate(words), 'TRANSLATED ' + words); }
});

test('t() always gives text, and fills {name} after translating', () => {
  const {t} = createTranslator(validateCatalog(SPANISH, 'es'));
  assert.equal(t('Search'), 'Buscar'); assert.equal(t('Something new'), 'Something new');
  assert.equal(t('Showing {count} results', {count: 5}), 'Mostrando 5 resultados');
  assert.equal(t('Hello, {name}!', {name: 'Ana'}), '¡Hola, Ana!');
  assert.equal(t('Hello, {name}!', {}), '¡Hola, {name}!'); assert.equal(t('Hello, {name}!'), '¡Hola, {name}!');
  assert.equal(t('Hello, {name}!', {name: null}), '¡Hola, {name}!'); assert.equal(t('Hello, {name}!', {name: {}}), '¡Hola, {name}!');
  // A value is text, never a template of its own, and inherited names are not values.
  assert.equal(t('Hello, {name}!', {name: '{count}', count: 9}), '¡Hola, {count}!'); assert.equal(t('Hello, {toString}!', {}), 'Hello, {toString}!');
  assert.equal(t('Untranslated {a} and {b}', {a: 1, b: 2n}), 'Untranslated 1 and 2');
  assert.equal(t(null), ''); assert.equal(t(undefined), ''); assert.equal(t(42), '42');
  // t() is called while a view renders, so nothing it is handed may make it throw.
  const unreadable = {get name() { throw new Error('unreadable'); }, count: 3};
  assert.equal(t('Hello, {name}!', unreadable), '¡Hola, {name}!'); assert.equal(t('Showing {count} results', unreadable), 'Mostrando 3 resultados');
  assert.equal(t(Object.create(null)), ''); assert.equal(t({toString() { throw new Error('unprintable'); }}), '');
  assert.equal(t('Hello, {name}!', new Proxy({}, {getOwnPropertyDescriptor() { throw new Error('closed'); }})), '¡Hola, {name}!');
  assert.equal(createTranslator(validateCatalog(SPANISH, 'es')).translate('Search', {get patternsOnly() { throw new Error('closed'); }}), null);
  const english = createTranslator(null);
  assert.equal(english.translate('Search'), null); assert.equal(english.t('Showing {count} results', {count: 2}), 'Showing 2 results');
  assert.equal(createTranslator({strings: 'not a map', patterns: 'nor a list'}).translate('Search'), null);
  // A hand-built catalog gets the same care: an empty translation or a broken pattern never blanks or breaks text.
  const handmade = createTranslator({strings: new Map([['Loading', ''], ['Search', 'Buscar']]), patterns: [{regex: 'not a regex', replace: 'x'}, {regex: /^(\d*) ?blocks$/g, replace: '$1'}, null]});
  assert.equal(handmade.translate('Loading'), null); assert.equal(handmade.t('Loading'), 'Loading'); assert.equal(handmade.translate('Search'), 'Buscar');
  assert.equal(handmade.translate('blocks'), null); assert.equal(handmade.translate('7 blocks'), '7'); assert.equal(handmade.translate('9 blocks'), '9');
});

// ---- choosing and remembering a language ----
test('the language is the saved choice, else the browser\'s, else English', async () => {
  const none = async () => { throw new Error('offline'); };
  assert.equal(createI18n({languages: ['fr-CA', 'en'], fetchImpl: none}).language(), 'fr');
  assert.equal(createI18n({languages: ['fr-CA'], storage: memoryStorage({[KEY]: 'ja'}), fetchImpl: none}).language(), 'ja');
  assert.equal(createI18n({languages: ['nl'], fetchImpl: none}).language(), 'en');
  assert.equal(createI18n({languages: 'ko-KR', fetchImpl: none}).language(), 'ko');
  // A saved value that is not a supported language is ignored and left alone.
  for (const junk of ['xx', 'EN', 'es-ES', '', '{"code":"es"}', 'constructor']) {
    const storage = memoryStorage({[KEY]: junk});
    assert.equal(createI18n({languages: ['de-DE'], storage, fetchImpl: none}).language(), 'de');
    assert.equal(storage.values.get(KEY), junk);
  }
  assert.equal(createI18n({languages: ['it'], storage: {getItem: () => 7}, fetchImpl: none}).language(), 'it');
  const broken = {getItem() { throw new Error('storage is blocked'); }, setItem() { throw new Error('storage is blocked'); }};
  const blocked = createI18n({languages: ['tr-TR'], storage: broken, fetchImpl: none});
  assert.equal(blocked.language(), 'tr'); assert.equal(blocked.setLanguage('vi'), true); assert.equal(blocked.language(), 'vi');
  assert.equal(createI18n({languages: null, fetchImpl: none}).language(), 'en');
});

test('choosing a language saves it and reports whether anything changed; it never reloads by itself', async () => {
  const storage = memoryStorage(), calls = [];
  const i18n = createI18n({storage, languages: ['en-GB'], fetchImpl: catalogFetch({es: SPANISH}, calls)});
  assert.equal(i18n.language(), 'en'); assert.equal(i18n.locale(), 'en-GB'); assert.equal(i18n.locale(), 'en-GB'); assert.equal(await i18n.ready, true); assert.equal(calls.length, 0);
  // Confirming the current language records the choice but changes nothing.
  assert.equal(i18n.setLanguage('en'), false); assert.equal(storage.values.get(KEY), 'en');
  for (const bad of ['xx', 'ES', '', null, undefined, 7, {}]) assert.equal(i18n.setLanguage(bad), false);
  assert.equal(storage.values.get(KEY), 'en'); assert.equal(i18n.language(), 'en');
  assert.equal(i18n.setLanguage('es'), true); assert.equal(storage.values.get(KEY), 'es');
  assert.equal(i18n.language(), 'es'); assert.equal(i18n.locale(), 'es-ES');
  assert.equal(await i18n.ready, true); assert.equal(i18n.t('Search'), 'Buscar');
  assert.equal(i18n.setLanguage('es'), false);
  assert.equal(i18n.setLanguage('en'), true); assert.equal(await i18n.ready, true); assert.equal(i18n.t('Search'), 'Search');
  assert.equal(createI18n({storage, languages: []}).language(), 'en');
  assert.equal(createI18n({storage: memoryStorage({'my:key': 'ru'}), storageKey: 'my:key', languages: [], fetchImpl: async () => { throw new Error('offline'); }}).language(), 'ru');
});

// ---- loading a catalog ----
test('a catalog is one plain same-site GET without credentials, and English needs none', async () => {
  const calls = [], documentStub = {documentElement: {lang: ''}};
  const i18n = createI18n({storage: memoryStorage({[KEY]: 'es'}), fetchImpl: catalogFetch({es: SPANISH}, calls), document: documentStub});
  assert.equal(documentStub.documentElement.lang, 'es');
  assert.equal(await i18n.ready, true);
  assert.equal(calls.length, 1); assert.equal(calls[0].url, '/locales/es.json');
  const {method, credentials, cache, redirect, signal, headers, body} = calls[0].options;
  assert.deepEqual({method, credentials, cache, redirect, headers, body}, {method: 'GET', credentials: 'omit', cache: 'default', redirect: 'error', headers: undefined, body: undefined});
  assert.ok(signal instanceof AbortSignal && !signal.aborted);
  assert.equal(i18n.translate('Loading'), 'Cargando'); assert.equal(i18n.t('Showing {count} results', {count: 3}), 'Mostrando 3 resultados');
  assert.equal(documentStub.documentElement.lang, 'es');

  const english = [], page = {documentElement: {lang: 'xx'}};
  const plain = createI18n({languages: ['en-US'], fetchImpl: catalogFetch({}, english), document: page});
  assert.equal(await plain.ready, true); assert.equal(english.length, 0); assert.equal(page.documentElement.lang, 'en');
  assert.equal(plain.translate('Loading'), null); assert.equal(plain.t('Loading'), 'Loading');

  const elsewhere = [];
  await createI18n({storage: memoryStorage({[KEY]: 'de'}), base: '/assets/i18n/', fetchImpl: catalogFetch({}, elsewhere)}).ready;
  assert.equal(elsewhere[0].url, '/assets/i18n/de.json');
  for (const base of ['https://example.test/locales/', '//example.test/', '/\\example.test/', 'locales/', '', null, '/locales/?x=', 7])
    assert.throws(() => createI18n({base, fetchImpl: catalogFetch()}), TypeError);
});

test('a catalog that cannot be loaded or trusted leaves the page in English, and ready still resolves', async () => {
  const oversized = {code: 'es', strings: Object.fromEntries(Array.from({length: 2200}, (_, i) => ['Key ' + i, 'v'.repeat(500)]))};
  assert.ok(JSON.stringify(oversized).length > 1_048_576);
  const failures = {
    'network failure': async () => { throw new TypeError('Failed to fetch'); },
    'fetch throws at once': () => { throw new Error('blocked'); },
    'not found': async () => jsonResponse({error: 'missing'}, {status: 404}),
    'server error': async () => jsonResponse(SPANISH, {status: 500}),
    'the app page instead of a file': async () => jsonResponse('<!doctype html><html></html>', {type: 'text/html; charset=utf-8'}),
    'JSON sent as text': async () => jsonResponse(SPANISH, {type: 'text/plain'}),
    'not JSON': async () => jsonResponse('{"code":"es",'),
    'another language': async () => jsonResponse({...SPANISH, code: 'pt'}),
    'wrong shape': async () => jsonResponse({code: 'es', strings: ['Loading']}),
    'too large': async () => jsonResponse(oversized),
    'declared too large': async () => new Response('{}', {headers: {'content-type': 'application/json', 'content-length': '2000000'}}),
    'not UTF-8': async () => new Response(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), {headers: {'content-type': 'application/json'}}),
    'no response': async () => null,
    'no fetch at all': null,
  };
  for (const [name, fetchImpl] of Object.entries(failures)) {
    const page = {documentElement: {lang: ''}}, storage = memoryStorage({[KEY]: 'es'});
    const i18n = createI18n({storage, fetchImpl, document: page});
    assert.equal(await i18n.ready, false, name);
    assert.equal(i18n.translate('Loading'), null, name); assert.equal(i18n.t('Loading'), 'Loading', name);
    // The choice is kept for the next visit; the page says what it is really written in.
    assert.equal(i18n.language(), 'es', name); assert.equal(storage.values.get(KEY), 'es', name); assert.equal(page.documentElement.lang, 'en', name);
  }
  // A response without a readable stream is still read, and still bounded.
  const textOnly = body => async () => ({ok: true, headers: {get: name => name === 'content-type' ? 'application/json' : null}, text: async () => body});
  assert.equal(await createI18n({storage: memoryStorage({[KEY]: 'es'}), fetchImpl: textOnly(JSON.stringify(SPANISH))}).ready, true);
  assert.equal(await createI18n({storage: memoryStorage({[KEY]: 'es'}), fetchImpl: textOnly(JSON.stringify(oversized))}).ready, false);
});

test('a catalog that takes too long is abandoned: the page stays in English and nothing is left running', async () => {
  const clock = () => { const timers = new Map(); let next = 1;
    return {timers, setTimer: (run, ms) => { timers.set(next, {run, ms}); return next++; }, clearTimer: id => { timers.delete(id); },
      fire: ms => { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.run(); } }}; };

  // The server never answers.
  const never = clock(), dom = createDom(), heading = dom.el('h2', null, 'Latest Transactions'), page = {documentElement: {lang: ''}};
  let signal;
  const stuck = createI18n({storage: memoryStorage({[KEY]: 'es'}), document: page, MutationObserver: dom.MutationObserver, timeoutMs: 4000, ...never,
    fetchImpl: (url, options) => { signal = options.signal; return new Promise(() => {}); }});
  stuck.observe(dom.el('main', null, heading));
  assert.deepEqual([...never.timers.values()].map(timer => timer.ms), [4000]); assert.equal(signal.aborted, false); assert.equal(page.documentElement.lang, 'es');
  never.fire(4000);
  assert.equal(await stuck.ready, false); assert.equal(signal.aborted, true); assert.equal(never.timers.size, 0);
  assert.equal(heading.textContent, 'Latest Transactions'); assert.equal(stuck.t('Search'), 'Search'); assert.equal(page.documentElement.lang, 'en');

  // The answer starts and then stalls part-way through its body.
  const stall = clock();
  const body = new ReadableStream({start(controller) { controller.enqueue(new TextEncoder().encode('{"code":"es",')); }});
  const stalled = createI18n({storage: memoryStorage({[KEY]: 'es'}), ...stall, fetchImpl: async () => new Response(body, {headers: {'content-type': 'application/json'}})});
  await settle(); stall.fire(6000);
  assert.equal(await stalled.ready, false); assert.equal(stall.timers.size, 0);

  // An answer in time clears the wait, and a nonsense timeout falls back to the default.
  const quick = clock(), fine = createI18n({storage: memoryStorage({[KEY]: 'es'}), ...quick, timeoutMs: -1, fetchImpl: catalogFetch()});
  assert.deepEqual([...quick.timers.values()].map(timer => timer.ms), [6000]);
  assert.equal(await fine.ready, true); assert.equal(quick.timers.size, 0); assert.equal(fine.t('Search'), 'Buscar');
  // A timer that cannot be set or cleared never turns into a rejection.
  const broken = createI18n({storage: memoryStorage({[KEY]: 'es'}), fetchImpl: catalogFetch(), setTimer: () => { throw new Error('no timers'); }, clearTimer: () => { throw new Error('no timers'); }});
  assert.equal(typeof await broken.ready, 'boolean');
});

test('ready always describes the language chosen last', async () => {
  const answers = {};
  const i18n = createI18n({storage: memoryStorage({[KEY]: 'es'}), fetchImpl: url => new Promise(resolve => { answers[url] = resolve; }),
    setTimer: () => 0, clearTimer: () => {}});
  const first = i18n.ready;
  assert.equal(i18n.setLanguage('fr'), true);
  assert.notEqual(i18n.ready, first);
  // The earlier language finishing must neither apply nor answer for the new one.
  answers['/locales/es.json'](jsonResponse(SPANISH)); await settle();
  assert.equal(i18n.t('Search'), 'Search');
  answers['/locales/fr.json'](jsonResponse({code: 'fr', strings: {Search: 'Rechercher'}}));
  assert.equal(await first, true); assert.equal(await i18n.ready, true); assert.equal(i18n.t('Search'), 'Rechercher');
});

// ---- the page ----
test('text on the page is translated in place, keeping the space around it', async () => {
  const dom = createDom();
  const heading = dom.el('h2', null, '  Latest Transactions\n'), status = dom.el('span', null, 'Success'), unknown = dom.el('p', null, 'Something new');
  const root = dom.el('main', null, heading, dom.el('div', null, status, ' ', unknown), dom.comment());
  const page = {documentElement: {lang: ''}};
  const i18n = await spanishPage(dom, {document: page});
  assert.equal(i18n.observe(root), true);
  assert.equal(heading.childNodes[0].nodeValue, '  Últimas transacciones\n'); assert.equal(status.textContent, 'Correcto'); assert.equal(unknown.textContent, 'Something new');
  assert.equal(page.documentElement.lang, 'es'); assert.equal(dom.writes(), 2, 'only text that changes is written');
  for (const nothing of [null, undefined, {}, dom.text('loose text'), 'main']) assert.equal(i18n.observe(nothing), false);
});

test('chain data, numbers and code on the page are left exactly as rendered', async () => {
  const dom = createDom(), cells = {};
  const keep = (name, tag, attributes, ...children) => (cells[name] = dom.el(tag, attributes, ...children));
  const root = dom.el('main', null,
    keep('address', 'a', {title: ADDRESS}, ADDRESS), keep('hash', 'span', null, HASH), keep('amount', 'td', null, '1,234.5'),
    keep('script', 'script', null, 'Loading'), keep('style', 'style', null, 'Loading'), keep('code', 'code', {title: 'Copy'}, 'Loading'),
    keep('pre', 'pre', null, dom.el('b', null, 'Loading')), keep('area', 'textarea', {placeholder: 'Search'}, 'Loading'),
    keep('input', 'input', {value: 'Search', placeholder: 'Search'}),
    keep('no', 'div', {translate: 'no'}, dom.el('span', {title: 'Copy'}, 'Loading')), keep('marked', 'div', {'data-no-translate': ''}, 'Loading'),
    keep('mono', 'span', {class: 'text-xs font-mono truncate'}, 'Loading'), keep('monospace', 'span', {class: 'font-monospace not-font-mono'}, 'Loading'),
    keep('editable', 'div', {contenteditable: 'true'}, 'Loading'), keep('normal', 'span', null, 'Loading'));
  const i18n = await spanishPage(dom);
  const strings = Object.fromEntries([ADDRESS, HASH, '1,234.5'].map(value => [value, 'TRANSLATED']));
  assert.equal(validateCatalog({code: 'es', strings}, 'es').strings.size, 3);
  i18n.observe(root);
  for (const name of ['address', 'hash', 'amount']) assert.notEqual(cells[name].textContent, 'TRANSLATED');
  assert.equal(cells.address.textContent, ADDRESS); assert.equal(cells.address.getAttribute('title'), ADDRESS);
  for (const name of ['script', 'style', 'code', 'pre', 'area', 'no', 'marked', 'mono', 'editable']) assert.equal(cells[name].textContent, 'Loading', name);
  assert.equal(cells.code.getAttribute('title'), 'Copy'); assert.equal(cells.no.childNodes[0].getAttribute('title'), 'Copy');
  // What a reader typed is theirs; the hint shown in an empty box is ours.
  assert.equal(cells.area.getAttribute('placeholder'), 'Buscar');
  assert.equal(cells.input.getAttribute('value'), 'Search'); assert.equal(cells.input.getAttribute('placeholder'), 'Buscar');
  assert.equal(cells.monospace.textContent, 'Cargando'); assert.equal(cells.normal.textContent, 'Cargando');
  // translate="yes" on a monospace or code element says its text is prose after all; nothing overrides a script or an explicit "no".
  const prose = dom.el('span', {class: 'font-mono text-sm', translate: 'yes'}, 'Page ', '2', ' of ', '9'), sample = dom.el('code', {translate: 'YES'}, 'Loading');
  const inner = dom.el('span', {translate: 'yes'}, 'Loading'), never = dom.el('script', {translate: 'yes'}, 'Loading'), id = dom.el('span', {class: 'font-mono', translate: 'yes'}, ADDRESS);
  root.append(prose, sample, dom.el('div', {translate: 'no'}, inner), never, id); dom.deliver();
  assert.equal(prose.textContent, 'Página 2 de 9'); assert.equal(sample.textContent, 'Cargando');
  assert.equal(inner.textContent, 'Loading'); assert.equal(never.textContent, 'Loading'); assert.equal(id.textContent, ADDRESS);
  // Later changes inside a skipped part stay untouched too.
  cells.mono.childNodes[0].nodeValue = 'Loaded'; cells.no.append(dom.el('em', {title: 'Copy'}, 'Loading')); cells.code.setAttribute('title', 'Copied');
  cells.area.childNodes[0].nodeValue = 'Search'; dom.deliver();
  assert.equal(cells.mono.textContent, 'Loaded'); assert.equal(cells.no.textContent, 'LoadingLoading'); assert.equal(cells.code.getAttribute('title'), 'Copied');
  assert.equal(cells.area.textContent, 'Search');
  assert.deepEqual(i18n.harvest(), ['Loading', 'Page 2 of 9', 'Search']);
  // The same holds under a catalog that tries to translate everything it is shown.
  const data = [ADDRESS, HASH, '0x' + HASH, '1,234.5', '7xKXtg2C…RuJosgAsU', '2026-11-29 23:57:43 UTC', `Sent to ${ADDRESS}`];
  const greedy = {code: 'es', strings: Object.fromEntries(data.map(value => [value, 'TRANSLATED'])), patterns: [{match: '^(.+)$', replace: 'TRANSLATED $1'}]};
  const page = createDom(), shown = data.map(value => page.el('td', {title: value, 'aria-label': value}, value));
  const label = page.el('th', {title: 'Amount'}, 'Amount'), joined = page.el('p', null, 'From ', ADDRESS);
  (await spanishPage(page, {fetchImpl: catalogFetch({es: greedy})})).observe(page.el('main', null, label, joined, ...shown));
  assert.equal(label.textContent, 'TRANSLATED Amount'); assert.equal(label.getAttribute('title'), 'TRANSLATED Amount');
  shown.forEach((cell, index) => { for (const seen of [cell.textContent, cell.getAttribute('title'), cell.getAttribute('aria-label')]) assert.equal(seen, data[index]); });
  assert.ok(joined.textContent.endsWith(ADDRESS)); assert.equal(page.writes(), 2);
});

test('the attributes a reader sees or hears are translated; others never are', async () => {
  const dom = createDom();
  const search = dom.el('input', {placeholder: 'Search by address, block or transaction', 'aria-label': ' Search ', name: 'Search', value: 'Search'});
  const logo = dom.el('img', {alt: 'Xeris logo', src: '/logos/Search.png'}), button = dom.el('button', {title: 'Copy', 'aria-label': 'Copy', 'data-state': 'Copy'});
  const cell = dom.el('td', {'data-label': 'Direction', class: 'Direction'}, '—'), status = dom.el('section', {'aria-label': 'Network status', title: ADDRESS, id: 'Loading'});
  const root = dom.el('main', null, search, logo, button, cell, status);
  const i18n = await spanishPage(dom);
  i18n.observe(root);
  assert.deepEqual(TRANSLATED_ATTRIBUTES, ['title', 'placeholder', 'aria-label', 'alt', 'data-label']);
  assert.equal(search.getAttribute('placeholder'), 'Buscar por dirección, bloque o transacción'); assert.equal(search.getAttribute('aria-label'), ' Buscar ');
  assert.equal(search.getAttribute('name'), 'Search'); assert.equal(search.getAttribute('value'), 'Search');
  assert.equal(logo.getAttribute('alt'), 'Logotipo de Xeris'); assert.equal(logo.getAttribute('src'), '/logos/Search.png');
  assert.equal(button.getAttribute('title'), 'Copiar'); assert.equal(button.getAttribute('aria-label'), 'Copiar'); assert.equal(button.getAttribute('data-state'), 'Copy');
  assert.equal(cell.getAttribute('data-label'), 'Dirección'); assert.equal(cell.getAttribute('class'), 'Direction');
  assert.equal(status.getAttribute('aria-label'), 'Estado de la red'); assert.equal(status.getAttribute('title'), ADDRESS); assert.equal(status.getAttribute('id'), 'Loading');
  // The page changes an attribute: the new English is translated, once.
  const before = dom.writes();
  button.setAttribute('title', 'Copied'); button.setAttribute('data-state', 'Copied'); dom.deliver();
  assert.equal(button.getAttribute('title'), 'Copiado'); assert.equal(button.getAttribute('data-state'), 'Copied'); assert.equal(dom.writes(), before + 3);
  button.setAttribute('title', 'Something new'); dom.deliver(); assert.equal(button.getAttribute('title'), 'Something new');
  button.removeAttribute('title'); dom.deliver(); assert.equal(button.getAttribute('title'), null);
  button.setAttribute('title', 'Copy'); dom.deliver(); assert.equal(button.getAttribute('title'), 'Copiar');
  // The page sets English that happens to equal our last translation: it is still new English.
  button.setAttribute('title', 'Current'); dom.deliver(); assert.equal(button.getAttribute('title'), 'Actual');
  button.setAttribute('title', 'Actual'); dom.deliver(); assert.equal(button.getAttribute('title'), 'Real');
});

test('a time element is translated by patterns only, so "5 mins ago" changes and an exact date does not', async () => {
  const dom = createDom();
  const age = dom.el('span', {class: 'activity-age'}, '5 mins ago'), exact = dom.el('span', {class: 'activity-date'}, 'just now');
  const time = dom.el('time', {datetime: '2026-11-29T23:57:43.000Z', title: '2026-11-29 23:57:43 UTC'}, age, exact);
  const plain = dom.el('time', null, 'just now'), outside = dom.el('span', null, 'just now');
  const root = dom.el('main', null, time, plain, outside);
  const i18n = await spanishPage(dom);
  i18n.observe(root);
  assert.equal(age.textContent, 'hace 5 min'); assert.equal(exact.textContent, 'just now'); assert.equal(time.getAttribute('title'), '2026-11-29 23:57:43 UTC');
  assert.equal(plain.textContent, 'ahora mismo'); assert.equal(outside.textContent, 'ahora mismo');
  age.childNodes[0].nodeValue = '6 mins ago'; exact.textContent = 'Loading'; dom.deliver();
  assert.equal(age.textContent, 'hace 6 min'); assert.equal(exact.textContent, 'Loading');
});

test('when the page rewrites a text node, the new English is translated from scratch', async () => {
  const dom = createDom(), label = dom.el('span', null, 'Loading'), root = dom.el('main', null, label);
  const i18n = await spanishPage(dom), node = label.childNodes[0];
  i18n.observe(root);
  assert.equal(node.nodeValue, 'Cargando');
  node.nodeValue = 'Loaded'; dom.deliver(); assert.equal(node.nodeValue, 'Cargado');
  node.nodeValue = 'Something new'; dom.deliver(); assert.equal(node.nodeValue, 'Something new');
  node.nodeValue = ' Loading '; dom.deliver(); assert.equal(node.nodeValue, ' Cargando ');
  node.nodeValue = '1,234'; dom.deliver(); assert.equal(node.nodeValue, '1,234');
  // The page writes English that happens to equal our last translation: it is still new English.
  node.nodeValue = 'Current'; dom.deliver(); assert.equal(node.nodeValue, 'Actual');
  node.nodeValue = 'Actual'; dom.deliver(); assert.equal(node.nodeValue, 'Real');
  assert.deepEqual(i18n.harvest(), ['Actual', 'Current', 'Loaded', 'Loading', 'Something new']);
});

test('a sentence the compiled UI builds from several text nodes is translated as one sentence', async () => {
  const dom = createDom();
  const pager = dom.el('span', null, 'Page ', '1', ' of ', '5'), blocks = dom.el('td', null, '5', ' block', 's'), fresh = dom.el('span', null, 'Updated ', dom.comment(), '7s ago');
  const mixed = dom.el('p', null, 'Latest Transactions', dom.el('b', null, '12'), 'Loading');
  const root = dom.el('main', null, pager, blocks, fresh, mixed);
  const i18n = await spanishPage(dom), count = pager.childNodes.length;
  i18n.observe(root);
  assert.deepEqual(pager.childNodes.map(node => node.nodeValue), ['Página 1 de 5', '', '', '']);
  assert.equal(blocks.textContent, '5 bloques'); assert.equal(fresh.textContent, 'Actualizado hace 7 s');
  // An element between two pieces of text separates them.
  assert.equal(mixed.textContent, 'Últimas transacciones12Cargando');
  // React rewrites only the parts that changed.
  pager.childNodes[1].nodeValue = '2'; dom.deliver();
  assert.equal(pager.textContent, 'Página 2 de 5'); assert.equal(pager.childNodes.length, count, 'no node is ever added or removed');
  pager.childNodes[1].nodeValue = '3'; pager.childNodes[3].nodeValue = '9'; dom.deliver(); assert.equal(pager.textContent, 'Página 3 de 9');
  // "5 blocks" becomes "1 block": the count changes and the plural ending is set to nothing, which is what we had written there.
  blocks.childNodes[0].nodeValue = '1'; blocks.childNodes[2].nodeValue = ''; dom.deliver();
  assert.equal(blocks.textContent, '1 bloque');
  blocks.childNodes[0].nodeValue = '8'; blocks.childNodes[2].nodeValue = 's'; dom.deliver(); assert.equal(blocks.textContent, '8 bloques');
  // A sentence with no translation is put back exactly as the page wrote it.
  pager.childNodes[0].nodeValue = 'Sheet '; dom.deliver();
  assert.deepEqual(pager.childNodes.map(node => node.nodeValue), ['Sheet ', '3', ' of ', '9']);
  pager.childNodes[0].nodeValue = 'Page '; dom.deliver(); assert.equal(pager.textContent, 'Página 3 de 9');
  // A part is removed, or a new one added: the sentence is read again from what is left.
  pager.remove(pager.childNodes[0]); dom.deliver(); assert.deepEqual(pager.childNodes.map(node => node.nodeValue), ['3', ' of ', '9']);
  assert.ok(i18n.harvest().includes('Page 1 of 5') && i18n.harvest().includes('1 block') && !i18n.harvest().includes('of'));
});

test('everything rendered later is translated: new elements, replaced text and moved nodes', async () => {
  const dom = createDom(), root = dom.el('main', null), list = dom.el('ul', null);
  const i18n = await spanishPage(dom);
  i18n.observe(root);
  root.append(list); dom.deliver();
  const row = dom.el('li', {title: 'Copy'}, dom.el('span', null, 'Success'), dom.el('span', {class: 'font-mono'}, 'Loading'), dom.el('time', {datetime: 'x'}, '3 mins ago'));
  list.append(row, dom.el('li', null, 'Loading')); list.append('Search'); dom.deliver();
  assert.equal(list.textContent, 'CorrectoLoadinghace 3 minCargandoBuscar'); assert.equal(row.getAttribute('title'), 'Copiar');
  // textContent replaces the text node, as plain DOM code does every second for a status line.
  const status = dom.el('p', null, 'Loading'); root.append(status); dom.deliver(); assert.equal(status.textContent, 'Cargando');
  status.textContent = 'Loaded'; dom.deliver(); assert.equal(status.textContent, 'Cargado');
  status.textContent = 'Something new'; dom.deliver(); assert.equal(status.textContent, 'Something new');
  // A translated node moved elsewhere keeps its English source and is not translated twice.
  const before = dom.writes(), other = dom.el('div', null); root.append(other); other.append(row); dom.deliver();
  assert.equal(row.textContent, 'CorrectoLoadinghace 3 min'); assert.equal(dom.writes(), before);
  // Something built outside the page and attached later, including text changed while it was detached.
  root.remove(status); status.childNodes[0].nodeValue = 'Search'; dom.deliver(); assert.equal(status.textContent, 'Search');
  root.append(status); dom.deliver(); assert.equal(status.textContent, 'Buscar');
  // Added under a part that must stay as written: still untouched.
  const quiet = dom.el('div', {'data-no-translate': ''}); root.append(quiet); dom.deliver();
  quiet.append(dom.el('span', {title: 'Copy'}, 'Loading')); dom.deliver(); assert.equal(quiet.textContent, 'Loading');
});

test('the translator never reacts to its own writes', async () => {
  for (const Observer of ['MutationObserver', 'PlainObserver']) {
    const dom = createDom(), label = dom.el('span', {title: 'Copy'}, 'Loading'), pager = dom.el('span', null, 'Page ', '1', ' of ', '5');
    const root = dom.el('main', null, label, pager);
    const i18n = await spanishPage(dom, {MutationObserver: dom[Observer]});
    i18n.observe(root);
    assert.equal(label.textContent, 'Cargando'); assert.equal(label.getAttribute('title'), 'Copiar'); assert.equal(pager.textContent, 'Página 1 de 5');
    const written = dom.writes();
    assert.equal(written, 6); assert.equal(dom.pending(), 0, 'nothing of ours is left waiting to be reported back');
    assert.equal(dom.deliver(), 0); assert.equal(dom.writes(), written);
    // One page change is answered with one pass and then silence.
    label.childNodes[0].nodeValue = 'Loaded';
    assert.equal(dom.deliver(), 1); assert.equal(label.textContent, 'Cargado'); assert.equal(dom.writes(), written + 2);
    assert.equal(dom.pending(), 0); assert.equal(dom.deliver(), 0);
    // English survives: observing again, or the same catalog again, changes nothing.
    i18n.observe(root); assert.equal(dom.writes(), written + 2); assert.deepEqual(i18n.harvest(), ['Copy', 'Loaded', 'Loading', 'Page 1 of 5']);
  }
});

test('page changes that have not been reported yet are read before a new pass, never lost', async () => {
  const dom = createDom(), blocks = dom.el('td', null, '5', ' block', 's'), label = dom.el('span', {title: 'Current'}, 'Current'), root = dom.el('main', null, blocks, label);
  const i18n = await spanishPage(dom);
  i18n.observe(root);
  assert.equal(blocks.textContent, '5 bloques'); assert.equal(label.textContent, 'Actual');
  // The page writes exactly what we had written (an empty ending, "Actual"), and a full pass runs before the browser reports it.
  blocks.childNodes[0].nodeValue = '1'; blocks.childNodes[2].nodeValue = ''; label.childNodes[0].nodeValue = 'Actual'; label.setAttribute('title', 'Actual');
  assert.equal(dom.pending(), 4);
  i18n.observe(root);
  assert.equal(blocks.textContent, '1 bloque'); assert.equal(label.textContent, 'Real'); assert.equal(label.getAttribute('title'), 'Real');
  assert.equal(dom.pending(), 0); assert.equal(dom.deliver(), 0);
  // The same holds when the pass is a language change.
  blocks.childNodes[0].nodeValue = '4'; blocks.childNodes[2].nodeValue = 's';
  i18n.setLanguage('en'); await i18n.ready;
  assert.deepEqual(blocks.childNodes.map(node => node.nodeValue), ['4', ' block', 's']); assert.equal(label.textContent, 'Actual');
});

test('a catalog that arrives after the page rendered translates it from the English that was kept', async () => {
  const dom = createDom(), heading = dom.el('h2', {title: 'Copy'}, 'Latest Transactions'), pager = dom.el('span', null, 'Page ', '1', ' of ', '5');
  const root = dom.el('main', null, heading, pager), page = {documentElement: {lang: ''}};
  let answer;
  const i18n = createI18n({storage: memoryStorage({[KEY]: 'es'}), document: page, MutationObserver: dom.MutationObserver, setTimer: () => 0, clearTimer: () => {},
    fetchImpl: () => new Promise(resolve => { answer = resolve; })});
  i18n.observe(root);
  assert.equal(heading.textContent, 'Latest Transactions'); assert.equal(dom.writes(), 0); assert.equal(i18n.t('Search'), 'Search');
  // The page keeps rendering in English while the catalog is on its way.
  pager.childNodes[1].nodeValue = '2'; dom.deliver(); assert.equal(pager.textContent, 'Page 2 of 5');
  answer(jsonResponse(SPANISH)); assert.equal(await i18n.ready, true);
  assert.equal(heading.textContent, 'Últimas transacciones'); assert.equal(heading.getAttribute('title'), 'Copiar'); assert.equal(pager.textContent, 'Página 2 de 5');
  assert.equal(dom.pending(), 0); assert.equal(dom.deliver(), 0);
  // Changing language in place: back to the exact English, then on to another language.
  assert.equal(i18n.setLanguage('en'), true); assert.equal(await i18n.ready, true);
  assert.equal(heading.textContent, 'Latest Transactions'); assert.equal(heading.getAttribute('title'), 'Copy');
  assert.deepEqual(pager.childNodes.map(node => node.nodeValue), ['Page ', '2', ' of ', '5']); assert.equal(page.documentElement.lang, 'en');
  const french = {code: 'fr', strings: {'Latest Transactions': 'Dernières transactions'}};
  const next = createI18n({storage: memoryStorage({[KEY]: 'es'}), MutationObserver: dom.MutationObserver, fetchImpl: catalogFetch({es: SPANISH, fr: french})});
  i18n.stop(); next.observe(root); await next.ready;
  assert.equal(heading.textContent, 'Últimas transacciones');
  next.setLanguage('fr'); await next.ready;
  assert.equal(heading.textContent, 'Dernières transactions'); assert.equal(heading.getAttribute('title'), 'Copy'); assert.equal(pager.textContent, 'Page 2 of 5');
});

test('harvest lists the English seen on the page, sorted, in any language and without chain data', async () => {
  const build = dom => dom.el('main', {'aria-label': 'Network status'},
    dom.el('h2', {title: 'Copy'}, ' Latest \n Transactions '), dom.el('span', null, 'Success'), dom.el('span', null, 'Success'),
    dom.el('input', {placeholder: 'Search', value: 'typed by the reader'}), dom.el('img', {alt: 'Xeris logo'}), dom.el('td', {'data-label': 'Direction'}, '1,234.5'),
    dom.el('a', {title: ADDRESS, href: '/account/' + ADDRESS}, '7xKXtg2CW87d…RuJosgAsU'), dom.el('code', null, 'Hidden'), dom.el('span', {class: 'font-mono'}, HASH),
    dom.el('time', {datetime: '2026-11-29T23:57:43.000Z', title: '2026-11-29 23:57:43 UTC'}, '5 mins ago'),
    dom.el('span', null, 'Page ', '1', ' of ', '5'), dom.el('p', null, 'Something new'), dom.el('p', null, '   '), dom.el('p', null, '—'));
  const expected = ['5 mins ago', 'Copy', 'Direction', 'Latest Transactions', 'Network status', 'Page 1 of 5', 'Search', 'Something new', 'Success', 'Xeris logo'];
  // English: nothing is translated, everything is still collected.
  const englishDom = createDom(), english = createI18n({languages: ['en-US'], MutationObserver: englishDom.MutationObserver});
  assert.deepEqual(english.harvest(), []);
  const root = build(englishDom); english.observe(root);
  assert.deepEqual(english.harvest(), expected); assert.equal(englishDom.writes(), 0);
  root.append(englishDom.el('button', {title: 'Copied'}, 'Loading')); englishDom.deliver();
  assert.deepEqual(english.harvest(), [...expected, 'Copied', 'Loading'].sort());
  // Text asked for through t() is source text too, as its template.
  assert.equal(english.t('Showing {count} results', {count: 4}), 'Showing 4 results'); english.t(ADDRESS); english.t(null);
  assert.ok(english.harvest().includes('Showing {count} results') && !english.harvest().includes(ADDRESS));
  // The same page in Spanish gives the same English list.
  const spanishDom = createDom(), spanish = await spanishPage(spanishDom);
  spanish.observe(build(spanishDom));
  assert.deepEqual(spanish.harvest(), expected);
  const list = spanish.harvest(); list.push('changed by the caller'); assert.deepEqual(spanish.harvest(), expected);
});

test('text that differs only in its numbers is collected as a few examples, so a ticking clock cannot fill the list', () => {
  const dom = createDom(), status = dom.el('p', null, 'Session 00:00:00 · Updated 0s ago'), root = dom.el('main', null, status);
  const i18n = createI18n({languages: ['en'], MutationObserver: dom.MutationObserver});
  i18n.observe(root);
  for (let second = 1; second <= 500; second++) { status.textContent = `Session 00:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} · Updated ${second % 7}s ago`; dom.deliver(); }
  assert.equal(i18n.harvest().length, 5); assert.ok(i18n.harvest().every(entry => /^Session \d\d:\d\d:\d\d · Updated \ds ago$/.test(entry)));
  for (const amount of ['1 XRS', '2.5 XRS', '1,234.567 XRS', '9 XRS', '10 XRS', '11 XRS', '12 XRS']) { root.append(dom.el('span', null, amount)); }
  root.append(dom.el('span', null, 'Block height')); dom.deliver();
  assert.equal(i18n.harvest().filter(entry => entry.endsWith(' XRS')).length, 5); assert.ok(i18n.harvest().includes('Block height'));
  const capped = createI18n({languages: ['en'], harvestLimit: 3, MutationObserver: dom.MutationObserver});
  capped.observe(dom.el('main', null, ...['One', 'Two', 'Three', 'Four', 'Five'].map(word => dom.el('p', null, word))));
  assert.equal(capped.harvest().length, 3);
  // Shortened identifiers are one shape as well, and the list can be switched off.
  const labels = createI18n({languages: ['en'], MutationObserver: dom.MutationObserver}), off = createI18n({languages: ['en'], harvestLimit: 0, MutationObserver: dom.MutationObserver});
  const buttons = dom.el('main', null, ...Array.from({length: 30}, (_, i) => dom.el('button', {'aria-label': `Copy ${'abcdefghjkmnpqrstuvwxyz'[i % 23].repeat(6)}7xKX…RuJo${i}sgAsU`})));
  labels.observe(buttons); off.observe(buttons);
  assert.equal(labels.harvest().length, 5); assert.deepEqual(off.harvest(), []);
});

test('stopping hands the page back as the page wrote it and reacts to nothing more; without a MutationObserver the page is translated once', async () => {
  const dom = createDom(), label = dom.el('span', {title: 'Copy'}, 'Loading'), pager = dom.el('p', null, 'Page ', '1', ' of ', '5'), root = dom.el('main', null, label, pager);
  const i18n = await spanishPage(dom);
  i18n.observe(root); assert.equal(label.textContent, 'Cargando'); assert.equal(pager.textContent, 'Página 1 de 5');
  // The page changes one part of a sentence just before the stop: that change is kept, not lost.
  pager.childNodes[3].nodeValue = '6';
  i18n.stop(); i18n.stop();
  assert.equal(label.textContent, 'Loading'); assert.equal(label.getAttribute('title'), 'Copy');
  assert.deepEqual(pager.childNodes.map(node => node.nodeValue), ['Page ', '1', ' of ', '6']);
  assert.equal(dom.pending(), 0); assert.equal(dom.deliver(), 0);
  // With nobody watching, a later page change must read correctly: a translated sentence left behind would now say "Página 1 de 62".
  pager.childNodes[1].nodeValue = '2'; assert.equal(pager.textContent, 'Page 2 of 6');
  label.childNodes[0].nodeValue = 'Loaded'; root.append(dom.el('p', null, 'Search')); dom.deliver();
  assert.equal(root.textContent, 'LoadedPage 2 of 6Search');
  assert.equal(i18n.t('Search'), 'Buscar', 'the language itself is still loaded');
  i18n.observe(root); assert.equal(root.textContent, 'CargadoPágina 2 de 6Buscar'); assert.equal(label.getAttribute('title'), 'Copiar');

  const still = createDom(), heading = still.el('h2', null, 'Latest Transactions'), page = still.el('main', null, heading);
  const once = await spanishPage(still, {MutationObserver: undefined});
  assert.equal(once.observe(page), true); assert.equal(heading.textContent, 'Últimas transacciones');
  const failing = class { constructor() { throw new Error('not allowed here'); } };
  assert.equal((await spanishPage(still, {MutationObserver: failing})).observe(still.el('main', null, 'Loading')), true);
});

test('a page full of rows is handled in one pass, and odd nodes never throw', async () => {
  const dom = createDom(), rows = [];
  for (let index = 0; index < 400; index++) rows.push(dom.el('tr', null, dom.el('td', {'data-label': 'Direction'}, 'Success'), dom.el('td', {class: 'font-mono'}, ADDRESS),
    dom.el('td', null, dom.el('time', {datetime: 'x'}, `${index % 50 + 2} mins ago`)), dom.el('td', null, `${index}.5 XRS`)));
  const table = dom.el('table', null, ...rows), root = dom.el('main', null);
  const i18n = await spanishPage(dom);
  i18n.observe(root);
  root.append(table);
  assert.equal(dom.deliver(), 1);
  assert.equal(rows[399].textContent, `Correcto${ADDRESS}hace 51 min399.5 XRS`); assert.equal(rows[0].childNodes[0].getAttribute('data-label'), 'Dirección');
  assert.equal(dom.writes(), 1200); assert.equal(dom.deliver(), 0);
  // Nodes that are not what they seem are skipped, not fatal.
  const odd = dom.el('div', null, 'Loading');
  odd.childNodes.push({nodeType: 3, nodeValue: null, parentNode: odd}, {nodeType: 1, tagName: undefined, childNodes: null, getAttribute: () => 7, parentNode: odd}, null, {nodeType: 7});
  assert.doesNotThrow(() => { root.append(odd); dom.deliver(); });
  assert.doesNotThrow(() => i18n.observe({nodeType: 1, get childNodes() { throw new Error('broken node'); }, getAttribute: () => null}));
  const long = dom.el('p', null, 'word '.repeat(700)); root.append(long); dom.deliver();
  assert.equal(long.textContent, 'word '.repeat(700)); assert.ok(!i18n.harvest().some(entry => entry.startsWith('word word')));
});

// ---- the hand-written patterns of scripts/strings.config.json for the token pages ----
const STRINGS_CONFIG = JSON.parse(readFileSync(new URL('../scripts/strings.config.json', import.meta.url), 'utf8'));
const configPattern = start => STRINGS_CONFIG.patterns.find(pattern => pattern.match.startsWith(start));

test('the token pages\' label-and-number patterns hold only numbers, amounts of XRS, wXRS or xUSDC, or money: never chain text', () => {
  const cases = [
    ['^Pools: ', 'Pools: 66', ['Pools: wXRS / xUSDC']],
    ['^Lifetime tokens created: ', 'Lifetime tokens created: 1.000.000', ['Lifetime tokens created: many']],
    ['^Tokens with this symbol: (', 'Tokens with this symbol: 3', ['Tokens with this symbol: PEPE', 'Tokens with this symbol: 3 PEPE']],
    ['^Tokens with this symbol: more than ', 'Tokens with this symbol: more than 1 000', ['Tokens with this symbol: more than PEPE']],
    ['^Still open at block ', 'Still open at block 207.100', ['Still open at block lp_pepe']],
    ['^Trades in the last 24 hours: (', 'Trades in the last 24 hours: 412', ['Trades in the last 24 hours: PEPE']],
    ['^Trades in the last 24 hours: more than ', "Trades in the last 24 hours: more than 10'000", ['Trades in the last 24 hours: more than PEPE']],
    ['^Tokens on this page with no value shown: ', 'Tokens on this page with no value shown: 3', ['Tokens on this page with no value shown: PEPE']],
    ['^Figures read at block ', 'Figures read at block 207,128', ['Figures read at block xeris_usdc']],
    ['^Wallets holding it: ', 'Wallets holding it: 1 204', ['Wallets holding it: MVMNT holders']],
    ['^Trades during the launch: ', 'Trades during the launch: 12', ['Trades during the launch: lp_mvmnt']],
    ['^Raised so far: ', 'Raised so far: 321,212.5 XRS', ['Raised so far: 5 MVMNT', 'Raised so far: lots XRS']],
    ['^Goal before it moves to a pool: ', 'Goal before it moves to a pool: — XRS', ['Goal before it moves to a pool: 10 PEPE']],
    // Only the pool's wXRS or xUSDC side is ever written here, never the token's own symbol.
    ['^In the pool: ', 'In the pool: 1,204 xUSDC', ['In the pool: 1,204 MVMNT', 'In the pool: 1,204 XRS', 'In the pool: PEPE wXRS']],
  ];
  for (const [start, fits, refused] of cases) {
    const pattern = configPattern(start);
    assert.ok(pattern, `a pattern for ${start}`);
    const regex = new RegExp(pattern.match, 'u');
    assert.match(pattern.example, regex, `${start} example`);
    assert.match(fits, regex, `${start} reads a number in any of the readers' styles`);
    for (const text of refused) assert.doesNotMatch(text, regex, `${start} never takes ${text}`);
    // Every capture is a figure, a dash, or one of the network's own tickers.
    for (const capture of pattern.match.matchAll(/\((?!\?)([^()]*)\)/g)) {
      assert.ok([String.raw`\d[\d.,’' ]*`, String.raw`\d[\d.,’' ]*|—`, 'wXRS|xUSDC'].includes(capture[1]), `${start} captures ${capture[1]}`);
    }
  }
  // "About $3.20" is a money figure written by money.mjs after a fixed prefix.
  assert.match('About $3.20', new RegExp(configPattern('^About ').match, 'u'));
  assert.match('Value of the tokens listed on this page: about $1,234.56', new RegExp(configPattern('^Value of the tokens listed on this page: ').match, 'u'));
});

test('no pattern captures a pair of token symbols, and the token page\'s tab and pool titles are not patterns', () => {
  for (const pattern of STRINGS_CONFIG.patterns) {
    assert.doesNotMatch(pattern.match, /\\S\+ \/ \\S\+/, `${pattern.match} would capture a pair of symbols`);
    assert.doesNotMatch(pattern.match, /pool \(/, `${pattern.match} would capture a pool's ID`);
  }
  const ignored = new Map(STRINGS_CONFIG.ignoreDynamic.map(entry => [entry.text, entry.note]));
  assert.match(ignored.get('Token · \u2068${}\u2069 · ${}'), /part by part in <title>/);
  assert.match(ignored.get('Estimated from the pool ${}.'), /chain text/);
  assert.match(ignored.get('Estimated from the pool ${} and the XRS / xUSDC pool'), /slot template/);
  // The tab title is joined parts: translated one part at a time, so the symbol stays as it is.
  const {translate} = createTranslator(validateCatalog({code: 'es', strings: {Token: 'Token (es)', 'Xeris Mainnet Beta Explorer': 'Explorador de Xeris Mainnet Beta'},
    patterns: STRINGS_CONFIG.patterns.filter(pattern => pattern.match.startsWith('^Token ')).map(({match, replace}) => ({match, replace: replace.replace('Token', 'Ficha')}))}, 'es'));
  assert.equal(translate('Token · MVMNT · Xeris Mainnet Beta Explorer', {joined: true}), 'Token (es) · MVMNT · Explorador de Xeris Mainnet Beta');
});

// ---- chain text in the browser tab: a part wrapped in U+2068 ... U+2069 is never looked up ----
const FSI = '⁨', PDI = '⁩', isolated = text => `${FSI}${text}${PDI}`;

test('in a tab\'s name, a part wrapped in U+2068 ... U+2069 is kept exactly while the parts beside it are translated', () => {
  const site = 'Xeris Mainnet Beta Explorer';
  const catalog = validateCatalog({code: 'de', strings: {Token: 'Token (DE)', [site]: 'Xeris Mainnet Beta Explorer (DE)', Verified: 'Geprüft', Price: 'Preis',
    // Even an exact string or a pattern for the whole name never sees the symbol.
    [`Token · ${isolated('Verified')} · ${site}`]: 'Token · Geprüft (whole)'},
  patterns: [{match: '^Token · (.+) · Xeris Mainnet Beta Explorer$', replace: 'Token · $1 (pattern)'}, {match: '^.*Price.*$', replace: 'Preis (pattern)'}]}, 'de');
  const {translate} = createTranslator(catalog), tab = text => translate(text, {joined: true});
  assert.equal(tab(`Token · ${isolated('Verified')} · ${site}`), `Token (DE) · ${isolated('Verified')} · Xeris Mainnet Beta Explorer (DE)`);
  assert.equal(tab(`Token · ${isolated('Price')} · ${site}`), `Token (DE) · ${isolated('Price')} · Xeris Mainnet Beta Explorer (DE)`);
  // A " · " inside the symbol does not split it, and a symbol shaped like an address does not keep "Token" in English.
  assert.equal(tab(`Token · ${isolated('Price · Verified')} · ${site}`), `Token (DE) · ${isolated('Price · Verified')} · Xeris Mainnet Beta Explorer (DE)`);
  assert.equal(tab(`Token · ${isolated(ADDRESS)} · ${site}`), `Token (DE) · ${isolated(ADDRESS)} · Xeris Mainnet Beta Explorer (DE)`);
  // A part holding the symbol beside other words is kept whole, as is a right-to-left symbol with an isolate of its own.
  assert.equal(tab(`Token ${isolated('Verified')} · ${site}`), `Token ${isolated('Verified')} · Xeris Mainnet Beta Explorer (DE)`);
  assert.equal(tab(`Token · ${isolated('אבג ⁧Price⁩')} · ${site}`), `Token (DE) · ${isolated('אבג ⁧Price⁩')} · Xeris Mainnet Beta Explorer (DE)`);
  // Nothing else to translate, or an isolate left open or closed unopened: the caller keeps its own text.
  assert.equal(tab(`${isolated('Verified')} · Alpha`), null);
  assert.equal(tab(isolated('Verified')), null);
  assert.equal(tab(`Token · ${FSI}Verified · ${site}`), null);
  assert.equal(tab(`Token · Verified${PDI} · ${site}`), null);
  // Nothing else about tab names changes: a part written without the marks is read as before, so pages must wrap chain text.
  assert.equal(tab(`Token · Verified · ${site}`), 'Token · Verified (pattern)');
  assert.equal(tab('Transactions · Price'), 'Preis (pattern)');
  assert.equal(tab('Alpha · Verified'), 'Alpha · Geprüft');
  // Outside the tab's name the marks change nothing: there, chain text sits in its own translate="no" element.
  assert.equal(translate(`Token · ${isolated('Verified')} · ${site}`), 'Token · Geprüft (whole)');
});

test('in every language, a symbol wrapped in U+2068 ... U+2069 stays as written in the tab while its neighbours are translated', () => {
  // A symbol may itself hold " · " between catalog words.
  const words = ['Verified', 'Price', 'Holders', 'Wallet', 'Tokens', 'Token', 'Transactions', 'X · Verified · Y'];
  for (const code of LANGUAGE_CODES.filter(code => code !== DEFAULT_LANGUAGE)) {
    const catalog = validateCatalog(JSON.parse(readFileSync(new URL(`../locales/${code}.json`, import.meta.url), 'utf8')), code);
    const {translate, t} = createTranslator(catalog), tab = text => translate(text, {joined: true});
    assert.notEqual(t('Price'), 'Price', `${code} translates Price`);
    for (const symbol of words) {
      assert.equal(tab(`Price · ${isolated(symbol)} · Holders`), `${t('Price')} · ${isolated(symbol)} · ${t('Holders')}`, `${code}: ${symbol}`);
      assert.equal(tab(`Token · ${isolated(symbol)} · Xeris Mainnet Beta Explorer`), `${t('Token')} · ${isolated(symbol)} · ${t('Xeris Mainnet Beta Explorer')}`, `${code}: ${symbol}`);
    }
  }
});

test('on the page, the tab keeps a wrapped symbol as written, and it is never collected as English to translate', async () => {
  const dom = createDom();
  const title = dom.el('title', null, `Search · ${isolated('Loading')} · Loading`);
  const i18n = await spanishPage(dom);
  i18n.observe(title);
  assert.equal(title.textContent, `Buscar · ${isolated('Loading')} · Cargando`);
  title.textContent = `Loading · ${isolated('Hello, {name}!')}`; dom.deliver();
  assert.equal(title.textContent, `Cargando · ${isolated('Hello, {name}!')}`);
  assert.ok(i18n.harvest().includes('Search') && i18n.harvest().includes('Loading'));
  assert.ok(!i18n.harvest().some(entry => /Hello|[⁦-⁩]/.test(entry)), 'no symbol in the collected text');
  // A plain tab name is still collected whole, as before.
  title.textContent = 'Search · Loading'; dom.deliver();
  assert.equal(title.textContent, 'Buscar · Cargando'); assert.ok(i18n.harvest().includes('Search · Loading'));
});

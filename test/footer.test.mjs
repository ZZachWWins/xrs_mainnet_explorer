// Synthetic data only: a hand-built page, hand-built stores and a recorded location.
// Covers the footer and the three top-bar fields: where they render, that the page's
// own network buttons are moved rather than rebuilt, that every control follows its
// store, what happens when a store is missing, and that nothing unsafe is rendered.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mountFooter, currencyGroups, languageChoices} from '../src/footer.mjs';
import {SITE_LINKS, safeSiteLink} from '../src/site-links.mjs';

// ---- a small page: just the parts of the DOM the footer uses ---------------------
let listening = 0;
class TextNode {
  constructor(text) { this.nodeType = 3; this.nodeValue = String(text); this.parentNode = null; }
  get textContent() { return this.nodeValue; }
}
class Element {
  constructor(tag, namespace = null) {
    this.nodeType = 1; this.tagName = namespace ? tag : tag.toUpperCase(); this.namespace = namespace;
    this.attributes = new Map(); this.childNodes = []; this.parentNode = null; this.listeners = new Map(); this.hidden = false; this.focused = 0;
    this.chosen = undefined;
  }
  get id() { return this.getAttribute('id') ?? ''; }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value) { this.setAttribute('class', value); }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get nextSibling() { const list = this.parentNode?.childNodes ?? [], at = list.indexOf(this); return at >= 0 ? list[at + 1] ?? null : null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  remove() { if (this.parentNode) { this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this); this.parentNode = null; } }
  append(...nodes) {
    for (const item of nodes) {
      const node = typeof item === 'string' ? new TextNode(item) : item;
      if (node.nodeType === 1) node.remove();
      else if (node.parentNode) node.parentNode.childNodes = node.parentNode.childNodes.filter(other => other !== node);
      node.parentNode = this; this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes) { for (const node of this.childNodes) node.parentNode = null; this.childNodes = []; this.append(...nodes); }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...(value === '' ? [] : [String(value)])); }
  addEventListener(type, handler) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); if (!this.listeners.get(type).has(handler)) { this.listeners.get(type).add(handler); listening++; } }
  removeEventListener(type, handler) { if (this.listeners.get(type)?.delete(handler)) listening--; }
  dispatch(type, extra = {}) {
    const event = {type, target: this, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra};
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(event);
    return event;
  }
  focus() { this.focused++; }
  contains(other) { for (let node = other; node; node = node.parentNode) if (node === this) return true; return false; }
  // A menu's value is its chosen option's; a value it does not offer chooses nothing.
  get options() { return all(this, node => node.tagName === 'OPTION'); }
  get value() {
    if (this.tagName !== 'SELECT') return this.getAttribute('value') ?? '';
    const options = this.options, chosen = options.includes(this.chosen) ? this.chosen : this.chosen === null ? null : options[0] ?? null;
    return chosen ? chosen.getAttribute('value') : '';
  }
  set value(next) { this.chosen = this.options.find(option => option.getAttribute('value') === next) ?? null; }
}
function all(root, test, found = []) {
  for (const node of root.childNodes ?? []) { if (node.nodeType !== 1) continue; if (test(node)) found.push(node); all(node, test, found); }
  return found;
}
const one = (root, test) => all(root, test)[0] ?? null;
const byId = (root, id) => one(root, node => node.id === id);
const byClass = (root, name) => all(root, node => node.className.split(/\s+/).includes(name));
const byTag = (root, tag) => all(root, node => node.tagName === tag.toUpperCase());
const texts = (root, found = []) => { for (const node of root.childNodes ?? []) { if (node.nodeType === 3) found.push(node.nodeValue); else texts(node, found); } return found; };
const el = (tag, attributes = {}, ...children) => { const node = new Element(tag); for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value); node.append(...children); return node; };

/** The static shell every page ships, as build.py writes it. */
function createPage({network = 'mainnet', withQuick = true, withContent = true, appMounted = true} = {}) {
  const pressed = name => String(name === network), clicks = [];
  const selector = el('div', {class: 'network-choice', id: 'network-selector', role: 'group', 'aria-label': 'Explorer network'},
    el('button', {type: 'button', 'data-network': 'mainnet', 'aria-pressed': pressed('mainnet')}, 'Mainnet Beta'),
    el('button', {type: 'button', 'data-network': 'testnet', 'aria-pressed': pressed('testnet')}, 'Testnet'));
  // The page's startup code binds these buttons before the footer exists.
  for (const button of selector.children) button.addEventListener('click', () => clicks.push(button.getAttribute('data-network')));
  const plain = el('div', {class: 'footer-network', id: 'footer-network'}, el('span', {class: 'footer-network-label'}, 'Network'), selector);
  const footer = el('footer', {class: 'site-footer', id: 'site-footer'}, ...(withContent ? [el('div', {id: 'site-footer-content'})] : []), plain);
  const bar = el('header', {class: 'network-bar'}, el('div', {class: 'network-identification'}, el('span', {id: 'network-status'}, 'Mainnet Beta · Live')),
    ...(withQuick ? [el('div', {class: 'quick-controls', id: 'quick-controls'})] : []));
  const main = el('main', {id: 'explorer-content', class: appMounted ? 'min-h-screen' : 'connection-panel'});
  const body = el('body', {}, bar, main, footer);
  const pushed = [], events = [], scrolls = [];
  const view = {history: {state: {idx: 4}, pushState: (state, unused, url) => pushed.push({state, url})}, PopStateEvent: class { constructor(type) { this.type = type; } },
    dispatchEvent: event => { events.push(event.type); return true; }, scrollTo: (x, y) => scrolls.push([x, y])};
  const document = {body, defaultView: view, createElement: tag => new Element(tag), createElementNS: (namespace, tag) => new Element(tag, namespace),
    getElementById: id => byId(body, id)};
  return {document, body, bar, footer, plain, selector, main, clicks, pushed, events, scrolls,
    content: () => byId(body, 'site-footer-content'), quick: () => byId(body, 'quick-controls')};
}

// ---- hand-built stores, shaped like src/money.mjs, src/theme.mjs and src/i18n.mjs ----
const CURRENCIES = [
  {code: 'USD', name: 'US Dollar', kind: 'fiat'}, {code: 'EUR', name: 'Euro', kind: 'fiat'}, {code: 'GBP', name: 'British Pound', kind: 'fiat'},
  {code: 'ZAR', name: 'South African Rand', kind: 'fiat'}, {code: 'AED', name: 'UAE Dirham', kind: 'fiat'}, {code: 'BTC', name: 'Bitcoin', kind: 'crypto'}];
function createMoney({currency = 'USD'} = {}) {
  const listeners = new Set();
  return {currencies: CURRENCIES, listeners, currency: () => currency,
    setCurrency(code) { if (!CURRENCIES.some(entry => entry.code === code)) return false; if (code !== currency) { currency = code; for (const listener of [...listeners]) listener(); } return true; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    unitPrice: () => ({text: '$0.01423'}), describe: () => 'Estimated from the XRS/xUSDC pool price.', snapshot: () => ({available: true})};
}
function createTheme({mode = 'auto'} = {}) {
  const listeners = new Set();
  return {listeners, mode: () => mode, theme: () => mode === 'light' ? 'light' : 'dark',
    setMode(next) { if (!['auto', 'light', 'dark'].includes(next)) return false; if (next !== mode) { mode = next; for (const listener of [...listeners]) listener(); } return true; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    describe: () => mode === 'auto' ? 'Auto · dark until sunrise, about 7:00 AM' : mode === 'light' ? 'Always light' : 'Always dark'};
}
const LANGUAGES = [{code: 'en', name: 'English', native: 'English'}, {code: 'es', name: 'Spanish', native: 'Español'}, {code: 'ja', name: 'Japanese', native: '日本語'}];
function createI18n({language = 'en'} = {}) {
  const asked = [];
  return {asked, language: () => language, locale: () => 'en-US', t: text => text, translate: () => null, ready: Promise.resolve(true),
    setLanguage(next) { asked.push(next); if (!LANGUAGES.some(entry => entry.code === next) || next === language) return false; language = next; return true; }};
}
function mount(overrides = {}) {
  const page = overrides.page ?? createPage({network: overrides.network ?? 'mainnet'});
  const money = 'money' in overrides ? overrides.money : createMoney(), theme = 'theme' in overrides ? overrides.theme : createTheme(),
    i18n = 'i18n' in overrides ? overrides.i18n : createI18n();
  const location = {reloads: 0, reload() { this.reloads++; }};
  const dispose = mountFooter({document: page.document, network: overrides.network ?? 'mainnet', money, theme, i18n, storage: null,
    networkLink: path => `${path}${path.includes('?') ? '&' : '?'}network=${overrides.network ?? 'mainnet'}`, location,
    links: 'links' in overrides ? overrides.links : SITE_LINKS, safeSiteLink: 'safeSiteLink' in overrides ? overrides.safeSiteLink : safeSiteLink,
    languages: overrides.languages ?? LANGUAGES,
    now: overrides.now ?? (() => Date.UTC(2026, 10, 30, 12))});
  return {...page, money, theme, i18n, location, dispose};
}
const choose = (select, value) => { select.value = value; select.dispatch('change'); };
const field = (page, kind) => byClass(page.quick(), `is-${kind}`)[0] ?? null;
const pressedMode = page => byClass(page.content(), 'site-choice')[0].children.filter(button => button.getAttribute('aria-pressed') === 'true').map(button => button.getAttribute('data-mode'));

// ---- where it renders --------------------------------------------------------------
test('the footer renders into #site-footer-content only and leaves the rest of the footer alone', () => {
  const page = mount();
  assert.deepEqual(page.footer.children.map(node => node.id), ['site-footer-content', 'footer-network']);
  assert.equal(page.content().children.length, 1);
  assert.equal(page.content().children[0].className, 'site-footer-inner');
  assert.equal(page.footer.hidden, false);
  const headings = byTag(page.content(), 'h2').map(node => node.textContent);
  assert.deepEqual(headings, ['Xeris Explorer', 'Explore', 'Xeris', 'Preferences', 'Network']);
  for (const id of ['site-footer-explore', 'site-footer-xeris', 'site-footer-preferences', 'site-footer-network'])
    assert.equal(one(page.content(), node => node.getAttribute('aria-labelledby') === id) !== null, true, id);
});

test('the page\'s own network buttons are moved into the Network section, not rebuilt', () => {
  const page = createPage(), before = page.selector, buttons = [...before.children];
  const mounted = mount({page});
  const moved = byId(mounted.content(), 'network-selector');
  assert.equal(moved, before);
  assert.deepEqual(moved.children, buttons);
  assert.equal(byTag(mounted.body, 'button').filter(button => button.hasAttribute('data-network')).length, 2);
  assert.equal(moved.parentNode.className, 'site-footer-network-choice');
  assert.equal(one(mounted.content(), node => node.className.includes('site-footer-network') && node.tagName === 'SECTION').contains(moved), true);
  // The plain row is empty now, so it is put away; the buttons keep the page's own listeners and state.
  assert.equal(mounted.plain.hidden, true);
  assert.equal(mounted.plain.contains(moved), false);
  buttons[1].dispatch('click');
  assert.deepEqual(mounted.clicks, ['testnet']);
  assert.deepEqual(buttons.map(button => button.getAttribute('aria-pressed')), ['true', 'false']);
  assert.equal(moved.getAttribute('role'), 'group');
  assert.equal(moved.getAttribute('aria-label'), 'Explorer network');
  // One plain sentence explains the two networks, and the buttons point at it.
  const note = byId(mounted.content(), moved.getAttribute('aria-describedby'));
  assert.equal(note.textContent, 'Mainnet is the real network. Testnet is for trying things out, and its coins have no value.');
});

test('without #site-footer-content the footer is left exactly as the page shipped it', () => {
  const page = mount({page: createPage({withContent: false})});
  assert.deepEqual(page.footer.children.map(node => node.id), ['footer-network']);
  assert.equal(page.plain.contains(page.selector), true);
  assert.equal(page.plain.hidden, false);
  assert.equal(byTag(page.quick(), 'select').length, 2);   // the top bar still gets its fields
  page.dispose();
});

test('without the top-bar slot the footer still renders, and without either nothing happens', () => {
  const page = mount({page: createPage({withQuick: false})});
  assert.equal(byTag(page.content(), 'select').length, 2);
  const empty = createPage({withQuick: false, withContent: false});
  assert.equal(typeof mount({page: empty}).dispose, 'function');
  assert.equal(empty.plain.contains(empty.selector), true);
  assert.doesNotThrow(() => mountFooter({document: {getElementById() { throw new Error('no page'); }}}));
  assert.doesNotThrow(() => mountFooter());
});

// ---- the top bar ---------------------------------------------------------------------
test('the top bar has two labelled fields, in order: Currency, Language', () => {
  const page = mount(), fields = page.quick().children;
  assert.equal(page.quick().getAttribute('role'), 'group');
  assert.equal(page.quick().getAttribute('aria-label'), 'Preferences');
  assert.deepEqual(fields.map(node => node.tagName), ['LABEL', 'LABEL']);
  assert.deepEqual(fields.map(node => byClass(node, 'site-field-label')[0].textContent), ['Currency', 'Language']);
  assert.deepEqual(fields.map(node => byClass(node, 'site-field-value')[0].textContent), ['USD', 'English']);
  for (const node of fields) {
    // Each field is one label around one real menu: the visible word names the menu.
    const selects = byTag(node, 'select');
    assert.equal(selects.length, 1);
    assert.equal(node.getAttribute('for'), selects[0].id);
    assert.equal(node.hidden, false);
    // The value shown is for the eye; a screen reader hears the menu's own value instead.
    assert.equal(byClass(node, 'site-field-value')[0].getAttribute('aria-hidden'), 'true');
    assert.equal(selects[0].hasAttribute('aria-hidden'), false);
  }
  // Appearance is chosen in the footer, so the top bar has no field for it.
  assert.equal(byId(page.body, 'quick-appearance'), null);
  assert.deepEqual(byTag(field(page, 'language'), 'option').map(option => [option.getAttribute('value'), option.textContent, option.getAttribute('lang')]),
    [['en', 'English', 'en'], ['es', 'Español', 'es'], ['ja', '日本語', 'ja']]);
  // Codes and names in their own language are never sent for translation.
  assert.equal(byClass(field(page, 'currency'), 'site-field-value')[0].getAttribute('translate'), 'no');
  assert.equal(byClass(field(page, 'language'), 'site-field-value')[0].getAttribute('translate'), 'no');
  assert.equal(byId(page.body, 'quick-currency').getAttribute('translate'), 'no');
  assert.equal(byId(page.body, 'quick-language').getAttribute('translate'), 'no');
});

test('currency menus list full names in groups: popular first, then the rest by code, then crypto', () => {
  const page = mount();
  for (const id of ['quick-currency', 'site-footer-currency']) {
    const select = byId(page.body, id);
    assert.deepEqual(byTag(select, 'optgroup').map(group => [group.getAttribute('label'), byTag(group, 'option').map(option => option.textContent)]), [
      ['Popular', ['USD — US Dollar', 'EUR — Euro', 'GBP — British Pound']],
      ['More currencies', ['AED — UAE Dirham', 'ZAR — South African Rand']],
      ['Crypto', ['BTC — Bitcoin']]]);
    assert.equal(select.value, 'USD');
  }
  assert.deepEqual(currencyGroups([{code: 'usd', name: 'lower'}, {code: 'EUR', name: ''}, {code: 'EUR', name: 'Euro', kind: 'fiat'}, {code: 'EUR', name: 'Again'}, null, 7]),
    [{label: 'Popular', items: [{code: 'EUR', name: 'Euro', kind: 'fiat'}]}]);
  assert.deepEqual(currencyGroups(null), []);
  assert.deepEqual(languageChoices([{code: 'en', native: 'English'}, {code: 'en', native: 'Again'}, {code: 'x', native: 'Bad'}, {code: 'pt-BR', name: 'Portuguese'}, null]),
    [{code: 'en', native: 'English'}, {code: 'pt-BR', native: 'Portuguese'}]);
});

// ---- in step with the stores ----------------------------------------------------------
test('currency: the top bar, the footer and the store stay in step, whichever one changes', () => {
  const page = mount(), top = byId(page.body, 'quick-currency'), foot = byId(page.body, 'site-footer-currency');
  const shown = () => byClass(field(page, 'currency'), 'site-field-value')[0].textContent;
  choose(top, 'EUR');
  assert.deepEqual([page.money.currency(), top.value, foot.value, shown()], ['EUR', 'EUR', 'EUR', 'EUR']);
  choose(foot, 'GBP');
  assert.deepEqual([page.money.currency(), top.value, foot.value, shown()], ['GBP', 'GBP', 'GBP', 'GBP']);
  page.money.setCurrency('BTC');   // changed somewhere else on the page
  assert.deepEqual([top.value, foot.value, shown()], ['BTC', 'BTC', 'BTC']);
  // A code the store turns down leaves every control on the currency still in use.
  top.chosen = null; top.dispatch('change');
  assert.deepEqual([page.money.currency(), top.value, foot.value, shown()], ['BTC', 'BTC', 'BTC', 'BTC']);
});

test('appearance: chosen in the footer only, and its status line follows the theme', () => {
  const page = mount(), status = byId(page.body, 'site-footer-appearance-status');
  // The top bar keeps to currency and language; there is no appearance control in it.
  assert.equal(byId(page.body, 'quick-appearance'), null);
  assert.deepEqual(byClass(page.bar, 'site-field').map(node => (node.className.match(/is-([a-z]+)/) || [])[1]), ['currency', 'language']);
  const buttons = byClass(page.content(), 'site-choice')[0].children;
  assert.deepEqual(buttons.map(button => [button.getAttribute('data-mode'), button.textContent, button.getAttribute('type')]),
    [['auto', 'Auto', 'button'], ['light', 'Light', 'button'], ['dark', 'Dark', 'button']]);
  assert.deepEqual([pressedMode(page), status.textContent], [['auto'], 'Auto · dark until sunrise, about 7:00 AM']);
  buttons[1].dispatch('click');
  assert.deepEqual([page.theme.mode(), pressedMode(page), status.textContent], ['light', ['light'], 'Always light']);
  buttons[2].dispatch('click');
  assert.deepEqual([page.theme.mode(), pressedMode(page), status.textContent], ['dark', ['dark'], 'Always dark']);
  page.theme.setMode('auto');   // another tab, or sunrise
  assert.deepEqual(pressedMode(page), ['auto']);
  // The choice is a labelled group with one plain sentence about Auto.
  const group = one(page.content(), node => node.getAttribute('aria-labelledby') === 'site-footer-appearance');
  assert.equal(group.getAttribute('role'), 'group');
  assert.equal(byId(page.body, 'site-footer-appearance').textContent, 'Appearance');
  assert.deepEqual(group.getAttribute('aria-describedby').split(' ').map(id => byId(page.body, id).textContent),
    ['Auto · dark until sunrise, about 7:00 AM', 'Auto switches to light at sunrise and dark at sunset.']);
});

test('language: choosing one saves it through the store and reloads the page', () => {
  const page = mount(), top = byId(page.body, 'quick-language'), foot = byId(page.body, 'site-footer-language');
  assert.deepEqual([top.value, foot.value], ['en', 'en']);
  choose(top, 'es');
  assert.deepEqual(page.i18n.asked, ['es']);
  assert.equal(page.location.reloads, 1);
  choose(foot, 'ja');
  assert.deepEqual(page.i18n.asked, ['es', 'ja']);
  assert.equal(page.location.reloads, 2);
});

test('language: a choice that changes nothing does not reload, and the menus go back to the language in use', async () => {
  const page = mount({i18n: createI18n({language: 'es'})}), top = byId(page.body, 'quick-language'), foot = byId(page.body, 'site-footer-language');
  assert.equal(byClass(field(page, 'language'), 'site-field-value')[0].textContent, 'Español');
  choose(foot, 'es');
  assert.equal(page.location.reloads, 0);
  foot.chosen = null; foot.dispatch('change');   // not a language on offer
  assert.equal(page.location.reloads, 0);
  assert.deepEqual([top.value, foot.value], ['es', 'es']);
  // A store that answers later is waited for; one that fails is treated as no change.
  const slow = mount({i18n: {...createI18n(), setLanguage: () => Promise.resolve(true)}});
  choose(byId(slow.body, 'quick-language'), 'ja');
  assert.equal(slow.location.reloads, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slow.location.reloads, 1);
  const broken = mount({i18n: {...createI18n(), setLanguage() { throw new Error('storage is full'); }}});
  assert.doesNotThrow(() => choose(byId(broken.body, 'site-footer-language'), 'ja'));
  assert.equal(broken.location.reloads, 0);
  assert.equal(byId(broken.body, 'site-footer-language').value, 'en');
});

test('language: walking a closed menu with the keyboard waits for Enter, or for leaving the menu, before it reloads', () => {
  let time = Date.UTC(2026, 10, 30, 12);
  const page = mount({now: () => time}), top = byId(page.body, 'quick-language'), foot = byId(page.body, 'site-footer-language');
  const shown = () => byClass(field(page, 'language'), 'site-field-value')[0].textContent;
  // A closed menu changes at every arrow press, straight after the key.
  const step = (select, value, key = 'ArrowDown') => { select.dispatch('keydown', {key}); select.value = value; select.dispatch('change'); };
  step(top, 'es'); step(top, 'ja');
  assert.deepEqual([page.i18n.asked, page.location.reloads], [[], 0]);
  assert.equal(shown(), '日本語');   // the field shows the choice that is waiting
  top.dispatch('keydown', {key: 'Enter'});
  assert.deepEqual([page.i18n.asked, page.location.reloads], [['ja'], 1]);
  // Escape gives the choice up: the menus go back to the language in use and leaving changes nothing.
  step(foot, 'es');
  foot.dispatch('keydown', {key: 'Escape'});
  assert.deepEqual([foot.value, top.value, shown()], ['ja', 'ja', '日本語']);
  foot.dispatch('blur');
  assert.deepEqual([page.i18n.asked, page.location.reloads], [['ja'], 1]);
  // A typed letter steps too, and leaving the menu applies what it shows.
  step(foot, 'es', 'e');
  assert.equal(page.location.reloads, 1);
  foot.dispatch('blur');
  assert.deepEqual([page.i18n.asked, page.location.reloads], [['ja', 'es'], 2]);
  foot.dispatch('blur');
  assert.equal(page.location.reloads, 2);
  // A key pressed a while ago (it opened the menu), or one held with Alt, is not a step: the pick applies at once.
  top.dispatch('keydown', {key: 'ArrowDown'});
  time += 5000;
  choose(top, 'en');
  assert.deepEqual([page.i18n.asked.at(-1), page.location.reloads], ['en', 3]);
  top.dispatch('keydown', {key: 'ArrowDown', altKey: true});
  choose(top, 'ja');
  assert.deepEqual([page.i18n.asked.at(-1), page.location.reloads], ['ja', 4]);
  top.dispatch('keydown', {key: 'Enter'});   // nothing is waiting
  assert.equal(page.location.reloads, 4);
  // Currency and appearance reload nothing, so they follow the arrow keys at once.
  const currency = byId(page.body, 'quick-currency');
  currency.dispatch('keydown', {key: 'ArrowDown'}); choose(currency, 'EUR');
  assert.equal(page.money.currency(), 'EUR');
});

test('the language fields wait for the list of languages and stay hidden without one', async () => {
  const none = mount({languages: []});
  assert.equal(field(none, 'language').hidden, true);
  assert.equal(byId(none.body, 'site-footer-language').parentNode.parentNode.hidden, true);
  assert.deepEqual(none.quick().children.filter(node => !node.hidden).map(node => byClass(node, 'site-field-label')[0].textContent), ['Currency']);
  // With no list handed in, the site's own list is loaded.
  const page = createPage();
  mountFooter({document: page.document, network: 'mainnet', i18n: createI18n(), location: {reload() {}}});
  for (let turn = 0; turn < 20 && byClass(page.quick(), 'is-language')[0].hidden; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(byClass(page.quick(), 'is-language')[0].hidden, false);
  assert.equal(byTag(byId(page.body, 'quick-language'), 'option').some(option => option.textContent === 'Español'), true);
});

// ---- a missing store removes only its own control -------------------------------------------
test('each missing store removes only its own control, in the top bar and in the footer', () => {
  const labels = page => page.quick().children.map(node => byClass(node, 'site-field-label')[0].textContent);
  const footerIds = page => [...byTag(page.content(), 'select').map(select => select.id), ...byClass(page.content(), 'site-choice').map(() => 'appearance')];
  const noMoney = mount({money: null});
  assert.deepEqual(labels(noMoney), ['Language']);
  assert.deepEqual(footerIds(noMoney), ['site-footer-language', 'appearance']);
  const noTheme = mount({theme: null});
  assert.deepEqual(labels(noTheme), ['Currency', 'Language']);
  assert.deepEqual(footerIds(noTheme), ['site-footer-currency', 'site-footer-language']);
  const noLanguage = mount({i18n: null});
  assert.deepEqual(labels(noLanguage), ['Currency']);
  assert.deepEqual(footerIds(noLanguage), ['site-footer-currency', 'appearance']);
  // With no store at all there is nothing to prefer, but the links and the network choice remain.
  const bare = mount({money: null, theme: null, i18n: null});
  assert.equal(bare.quick().children.length, 0);
  assert.equal(bare.quick().hasAttribute('role'), false);
  assert.deepEqual(byTag(bare.content(), 'h2').map(node => node.textContent), ['Xeris Explorer', 'Explore', 'Xeris', 'Network']);
  assert.equal(byId(bare.content(), 'network-selector'), bare.selector);
  // A store that throws is treated like one that is not there, and never breaks the others.
  const angry = {get currencies() { throw new Error('no list'); }, currency() { throw new Error('no'); }, subscribe() { throw new Error('no'); }};
  const survived = mount({money: angry});
  assert.deepEqual(labels(survived), ['Language']);
});

// ---- what the footer says -----------------------------------------------------------------
test('the price note is said once, plainly, and nothing reads like a disclaimer', () => {
  const page = mount(), said = texts(page.content());
  // "1 xUSDC" and "1 US dollar" are kept on one line each by a space that cannot break; to a reader and a translator
  // it is an ordinary space. The sentence names no currency sign, so it is true whichever currency is chosen.
  const note = 'Values use the XRS price on the chain, where 1\u00A0xUSDC counts as 1\u00A0US dollar.';
  assert.equal(note.replace(/\s+/g, ' '), 'Values use the XRS price on the chain, where 1 xUSDC counts as 1 US dollar.');
  assert.doesNotMatch(note, /\$/);
  assert.equal(said.filter(text => text === note).length, 1);
  assert.equal(byId(page.body, byId(page.body, 'site-footer-currency').getAttribute('aria-describedby')).textContent, note);
  const whole = [...said, ...texts(page.quick())].join(' | ');
  assert.equal(whole.split('xUSDC').length - 1, 1);
  assert.doesNotMatch(whole, /about these values|financial advice|not exact|estimate|disclaimer|at your own risk|no warranty|never asks|your keys/i);
  assert.equal(byTag(page.content(), 'h2').some(node => /values/i.test(node.textContent)), false);
  // On Testnet the footer says the same single line and adds nothing about values.
  const testnet = mount({network: 'testnet'});
  assert.equal(texts(testnet.content()).filter(text => /xUSDC|value/i.test(text)).join(' | '),
    `${note} | Mainnet is the real network. Testnet is for trying things out, and its coins have no value.`);
});

test('the bottom bar carries the year, the full audit sentence and a way back up, and no read-only note', () => {
  const page = mount(), bottom = byClass(page.content(), 'site-footer-bottom')[0];
  assert.deepEqual(byClass(bottom, 'site-footer-legal')[0].children.map(node => node.textContent),
    ['© 2026 Xeris Technologies LLC', 'Security audited. Built on the CertiK-audited Xeris L1 core.']);
  assert.doesNotMatch(texts(page.content()).join(' | '), /read-only/i);
  assert.equal(byClass(bottom, 'site-footer-legal')[0].children[0].getAttribute('translate'), 'no');
  const top = byTag(bottom, 'button')[0];
  assert.equal(top.textContent, 'Back to top');
  assert.equal(top.getAttribute('type'), 'button');
  top.dispatch('click');
  assert.deepEqual(page.scrolls, [[0, 0]]);
  assert.equal(page.main.focused, 1);
  // A clock that cannot be read leaves the year out rather than guessing one.
  const undated = createPage();
  mountFooter({document: undated.document, network: 'mainnet', now: () => NaN});
  assert.equal(byClass(undated.content(), 'site-footer-legal')[0].children[0].textContent, '© Xeris Technologies LLC');
});

test('every piece of text is a whole phrase in its own node, and every heading is written as a sentence', () => {
  const page = mount();
  for (const text of [...texts(page.content()), ...texts(page.quick())]) {
    assert.equal(text, text.trim(), `stray space around "${text}"`);
    assert.notEqual(text, '');
  }
  for (const heading of byTag(page.content(), 'h2')) assert.match(heading.textContent, /^[A-Z][a-z]+(?: [A-Z]?[a-z]+)*$/);
  assert.equal(one(page.content(), node => node.textContent === 'Xeris Explorer' && node.tagName === 'SPAN').getAttribute('translate'), 'no');
  // Both logos are there; the stylesheet shows the one that suits the theme.
  assert.deepEqual(byTag(page.content(), 'img').map(image => [image.getAttribute('src'), image.getAttribute('alt'), image.className]),
    [['/logos/logodark.png', '', 'site-footer-mark is-on-dark'], ['/logos/logolight.png', '', 'site-footer-mark is-on-light']]);
});

// ---- links ------------------------------------------------------------------------------------
test('Explore lists the header\'s sections on the chosen network, with Blocks on Mainnet only', () => {
  const links = page => byTag(one(page.content(), node => node.getAttribute('aria-labelledby') === 'site-footer-explore'), 'a').map(link => [link.textContent, link.getAttribute('href')]);
  assert.deepEqual(links(mount()), [['Overview', '/?network=mainnet'], ['Transactions', '/transactions?network=mainnet'], ['Blocks', '/history/blocks?network=mainnet'],
    ['Wallets', '/balances?network=mainnet'], ['Tokens', '/tokens?network=mainnet'], ['Pools', '/pools?network=mainnet'], ['Validators', '/validators?network=mainnet'],
    ['Contracts', '/contracts?network=mainnet'], ['Network', '/stats?network=mainnet']]);
  const testnet = links(mount({network: 'testnet'}));
  assert.equal(testnet.length, 8);
  assert.equal(testnet.some(([label]) => label === 'Blocks'), false);
  assert.deepEqual(testnet[1], ['Transactions', '/transactions?network=testnet']);
  // A link helper that fails, or answers with another site, falls back to the plain path.
  const page = createPage();
  mountFooter({document: page.document, network: 'mainnet', networkLink: path => path === '/pools' ? 'https://elsewhere.example/pools' : (() => { throw new Error('no'); })()});
  assert.deepEqual(links(page).slice(4, 6), [['Tokens', '/tokens'], ['Pools', '/pools']]);
});

test('a footer link moves within the running app, and loads the page when the app is not running', () => {
  const page = mount(), link = one(page.content(), node => node.tagName === 'A' && node.textContent === 'Tokens');
  const event = link.dispatch('click');
  assert.equal(event.defaultPrevented, true);
  assert.equal(page.pushed.length, 1);
  assert.equal(page.pushed[0].url, '/tokens?network=mainnet');
  assert.equal(page.pushed[0].state.idx, 5);
  assert.deepEqual(page.events, ['popstate']);
  assert.deepEqual(page.scrolls, [[0, 0]]);
  // A modified click is the reader asking for a new tab: the browser handles it.
  assert.equal(link.dispatch('click', {ctrlKey: true}).defaultPrevented, false);
  assert.equal(link.dispatch('click', {button: 1}).defaultPrevented, false);
  assert.equal(page.pushed.length, 1);
  const waiting = mount({page: createPage({appMounted: false})});
  const plainClick = one(waiting.content(), node => node.tagName === 'A' && node.textContent === 'Tokens').dispatch('click');
  assert.equal(plainClick.defaultPrevented, false);
  assert.equal(waiting.pushed.length, 0);
});

test('Xeris links are the ones safeSiteLink allows, opened in a new tab without handing over the page', () => {
  const page = mount(), list = one(page.content(), node => node.getAttribute('aria-labelledby') === 'site-footer-xeris');
  const links = byTag(list, 'a');
  assert.deepEqual(links.map(link => [byTag(link, 'span')[1].textContent, link.getAttribute('href')]),
    [['DEX', 'https://dex.xerisweb.com/'], ['Launchpad', 'https://launchpad.xerisweb.com/'], ['Xeris', 'https://xerisweb.com/']]);
  for (const link of links) {
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(byClass(link, 'site-visually-hidden')[0].textContent, '(opens in a new tab)');
    assert.equal(byClass(link, 'site-footer-about').length, 1);
  }
  // The filter decides: a link it turns down is not rendered, whatever it says about itself.
  const asked = [];
  const picky = mount({safeSiteLink: href => { asked.push(href); return href.includes('launchpad') ? null : safeSiteLink(href); }});
  assert.deepEqual(asked, SITE_LINKS.map(link => link.href));
  assert.deepEqual(byTag(one(picky.content(), node => node.getAttribute('aria-labelledby') === 'site-footer-xeris'), 'a').map(link => link.getAttribute('href')),
    ['https://dex.xerisweb.com/', 'https://xerisweb.com/']);
});

test('hostile or malformed links are harmless: nothing unsafe is rendered and nothing throws', () => {
  const hostile = [
    {label: '<img src=x onerror=alert(1)>', description: '<script>alert(2)</script>', href: 'https://xerisweb.com/?q=<b>'},
    {label: 'Script', href: 'javascript:alert(1)'}, {label: 'Data', href: 'data:text/html,<script>alert(1)</script>'},
    {label: 'Lookalike', href: 'https://dex.xerisweb.com.evil.example/'}, {label: 'Plain http', href: 'http://dex.xerisweb.com/'},
    {label: 'Login', href: 'https://user:secret@xerisweb.com/'}, {label: '', href: 'https://xerisweb.com/'}, {label: {toString: () => 'Object'}, href: 'https://xerisweb.com/'},
    {label: 'No address'}, {label: 'Number', href: 42}, null, undefined, 'https://xerisweb.com/', 7,
    {get label() { throw new Error('trap'); }, href: 'https://xerisweb.com/'},
  ];
  let page;
  assert.doesNotThrow(() => { page = mount({links: hostile}); });
  const list = one(page.content(), node => node.getAttribute('aria-labelledby') === 'site-footer-xeris'), links = byTag(list, 'a');
  // Only the first entry names an allowed address; its markup-looking words stay words.
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute('href'), 'https://xerisweb.com/?q=%3Cb%3E');
  assert.deepEqual(texts(links[0]), ['<img src=x onerror=alert(1)>', '(opens in a new tab)', '<script>alert(2)</script>']);
  assert.equal(byTag(page.content(), 'script').length + byTag(page.content(), 'img').filter(image => !image.className.includes('site-footer-mark')).length, 0);
  for (const link of byTag(page.body, 'a')) assert.match(link.getAttribute('href'), /^(?:\/(?!\/)|https:\/\/(?:dex\.|launchpad\.)?xerisweb\.com\/)/);
  // A filter that misbehaves cannot let a link through either.
  for (const safe of [() => 'javascript:alert(1)', () => 'http://xerisweb.com/', () => ({href: 'https://xerisweb.com/'}), () => { throw new Error('broken'); }, null]) {
    const guarded = mount({safeSiteLink: safe});
    assert.equal(one(guarded.content(), node => node.getAttribute('aria-labelledby') === 'site-footer-xeris'), null);
    assert.equal(byTag(guarded.content(), 'h2').length, 4);
  }
  for (const links of [null, 'https://xerisweb.com/', {length: 3}, 12]) assert.doesNotThrow(() => mount({links}));
  // A very long list is cut short rather than rendered whole.
  const many = mount({links: Array.from({length: 500}, (unused, index) => ({label: `Link ${index}`, href: 'https://xerisweb.com/'}))});
  assert.equal(byTag(one(many.content(), node => node.getAttribute('aria-labelledby') === 'site-footer-xeris'), 'a').length, 12);
});

// ---- letting go -----------------------------------------------------------------------------------
test('dispose removes every listener and subscription and puts the network buttons back', () => {
  const shell = createPage(), before = listening;   // the page's own two button listeners are already counted
  const page = mount({page: shell});
  assert.equal(listening > before, true);
  assert.equal(page.money.listeners.size, 1);
  assert.equal(page.theme.listeners.size, 1);
  page.dispose();
  assert.equal(listening, before);
  assert.equal(page.money.listeners.size, 0);
  assert.equal(page.theme.listeners.size, 0);
  assert.equal(page.content().children.length, 0);
  assert.equal(page.quick().children.length, 0);
  assert.equal(page.quick().hasAttribute('role'), false);
  assert.equal(page.quick().hasAttribute('aria-label'), false);
  // The page is as it shipped: the same buttons, in the plain row, showing, with the page's own listeners.
  assert.deepEqual(page.footer.children.map(node => node.id), ['site-footer-content', 'footer-network']);
  assert.equal(page.selector.parentNode, page.plain);
  assert.equal(page.plain.hidden, false);
  assert.equal(page.selector.hasAttribute('aria-describedby'), false);
  page.selector.children[1].dispatch('click');
  assert.deepEqual(page.clicks, ['testnet']);
  // Later store changes reach nothing, and a second dispose is a no-op.
  assert.doesNotThrow(() => { page.money.setCurrency('EUR'); page.theme.setMode('dark'); page.dispose(); });
  assert.equal(listening, before);
});

// ---- the stylesheets -----------------------------------------------------------------------------------
test('the footer and control styles take every colour from the palette and keep the parts they promise', () => {
  const kit = readFileSync(new URL('../src/styles/25-kit.css', import.meta.url), 'utf8'), footer = readFileSync(new URL('../src/styles/40-footer.css', import.meta.url), 'utf8');
  for (const [name, css] of [['25-kit.css', kit], ['40-footer.css', footer]]) {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(rules, /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i, `${name} has a colour that is not a token`);
    assert.doesNotMatch(rules, /gradient\(|!important/, name);
    // Nothing is set in capitals; the one use of uppercase is the first letter of a sentence.
    for (const [, selector] of rules.matchAll(/([^{}]+)\{[^{}]*text-transform:uppercase[^{}]*\}/g)) assert.match(selector.trim(), /::first-letter$/, `${name}: ${selector}`);
    for (const token of rules.match(/var\(--x-[a-z-]+/g) ?? []) assert.match(token, /^var\(--x-(?:bg|border|text|accent|brand|on-brand|positive|negative|warning|focus|radius|gutter)/, `${name}: ${token}`);
  }
  assert.match(kit, /\.name-tag\{/);
  // One height, one corner and one outline for every control, and a tick on the chosen option.
  assert.match(kit, /--ctl-height:48px/);
  for (const part of ['.site-field{', '.site-select select{', '.site-button{']) assert.equal(kit.includes(part), true, part);
  assert.match(kit, /button\[aria-pressed="true"\]::before\{content:""/);
  assert.match(kit, /\.site-field:has\(select:focus-visible\)\{outline:3px solid var\(--x-focus\)/);
  assert.match(kit, /@media\(prefers-reduced-motion:reduce\)/);
  assert.match(footer, /@media\(prefers-reduced-motion:reduce\)/);
  // The audit sentence is not in the top bar at all; the footer has it.
  assert.doesNotMatch(kit, /network-audit/);
  // The top bar, the plain network row and the footer keep their edges on the one page gutter.
  assert.match(kit, /\.network-bar\{[^}]*padding:8px max\(var\(--x-gutter,40px\),calc\(\(100% - 1280px\)\/2 \+ var\(--x-gutter,40px\)\)\)/);
  assert.match(kit, /\.footer-network\{[^}]*padding:24px var\(--x-gutter,40px\)\}/);
  assert.match(footer, /\.site-footer-inner\{[^}]*padding:56px var\(--x-gutter,40px\) 24px\}/);
  assert.doesNotMatch((kit + footer).replace(/\/\*[\s\S]*?\*\//g, ''), /padding:[^;}]*\b12px\b[^;}]*\}/, 'no narrower gutter of its own under 480px');
  // The plain network row still has a style for the day the footer cannot load.
  assert.match(kit, /\.footer-network\{/);
  // On a phone the top bar is one quiet line: Currency and Language are in the footer's Preferences only.
  assert.match(kit, /@media\(max-width:767px\)\{[\s\S]*?\.quick-controls\{display:none\}/);
  // A section link answers a tap anywhere on its row.
  assert.match(footer, /\.site-footer-explore \.site-footer-links a::after\{content:"";position:absolute;inset:0\}/);
  assert.match(footer, /\.site-footer-links li\{position:relative/);
  const module = readFileSync(new URL('../src/footer.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(module, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

// The site footer and the three labelled fields in the top bar. Plain DOM, built once
// at startup from text only. The top bar carries Currency, Language and Appearance as
// compact fields; the footer is the full home of the same three, plus the network
// choice. Every control reads its store and listens to it, so a change made in one
// place shows in the other. Any store may be missing: only its control is left out.
//
// The page ships a plain footer with working Mainnet and Testnet buttons. This module
// renders into #site-footer-content only and moves that same button group into its
// Network section, so the buttons keep their listeners and still work without it.
const SVG = 'http://www.w3.org/2000/svg';
const MODES = Object.freeze(['auto', 'light', 'dark']);
const MODE_LABEL = Object.freeze({auto: 'Auto', light: 'Light', dark: 'Dark'});
const MODE_OPTION = Object.freeze({auto: 'Auto (follows sunrise and sunset)', light: 'Light', dark: 'Dark'});
const POPULAR = Object.freeze(['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'CNY', 'INR', 'BRL']);
// The same sections, in the same order, as the links under the page header.
const BLOCKS = '/history/blocks';
const EXPLORE = Object.freeze([['/', 'Overview'], ['/transactions', 'Transactions'], [BLOCKS, 'Blocks'], ['/balances', 'Wallets'], ['/tokens', 'Tokens'],
  ['/pools', 'Pools'], ['/validators', 'Validators'], ['/contracts', 'Contracts'], ['/stats', 'Network']]);
const CURRENCY_CODE = /^[A-Z0-9]{2,8}$/, LANGUAGE_CODE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/, SAME_SITE = /^\/(?![/\\])/;
const MAX_LINKS = 12, MAX_CURRENCIES = 300, MAX_LANGUAGES = 100;
// Keys that move a closed menu to another option, and how soon after one the menu's
// change counts as that key's doing (in a closed menu it follows at once).
const STEP_KEY = /^(?:Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/, STEP_MS = 120;
// Said once, under the currency menu. The space that cannot break keeps "1 xUSDC" on one line.
const PRICE_NOTE = 'Values use the on-chain XRS price, with 1\u00A0xUSDC shown as $1.';
// Drawn on a 24-unit grid with the current text colour.
const ICONS = Object.freeze({
  external: [['path', {d: 'M8 16 16 8M9.5 8H16v6.5'}]],
  up: [['path', {d: 'M12 19V5M6 11l6-6 6 6'}]],
});

const attempt = (read, fallback = null) => { try { return read() ?? fallback; } catch { return fallback; } };
const plain = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** The store's currencies in the order the menus show them: popular first, then the rest by code, then crypto. */
export function currencyGroups(list) {
  const seen = new Set(), valid = [];
  for (const entry of Array.isArray(list) ? list.slice(0, MAX_CURRENCIES) : []) {
    const code = attempt(() => entry.code), name = plain(attempt(() => entry.name), 60), kind = attempt(() => entry.kind);
    if (typeof code !== 'string' || !CURRENCY_CODE.test(code) || !name || seen.has(code)) continue;
    seen.add(code);
    valid.push({code, name, kind: kind === 'crypto' ? 'crypto' : 'fiat'});
  }
  const fiat = valid.filter(entry => entry.kind === 'fiat');
  const popular = POPULAR.map(code => fiat.find(entry => entry.code === code)).filter(Boolean);
  const more = fiat.filter(entry => !POPULAR.includes(entry.code)).sort((a, b) => a.code < b.code ? -1 : 1);
  return [['Popular', popular], ['More currencies', more], ['Crypto', valid.filter(entry => entry.kind === 'crypto')]]
    .filter(([, items]) => items.length).map(([label, items]) => ({label, items}));
}

/** The languages a menu can offer, as {code, native}: one entry per valid code, named in its own language. */
export function languageChoices(list) {
  const seen = new Set(), valid = [];
  for (const entry of Array.isArray(list) ? list.slice(0, MAX_LANGUAGES) : []) {
    const code = attempt(() => entry.code), native = plain(attempt(() => entry.native), 40) || plain(attempt(() => entry.name), 40);
    if (typeof code !== 'string' || !LANGUAGE_CODE.test(code) || !native || seen.has(code)) continue;
    seen.add(code);
    valid.push({code, native});
  }
  return valid;
}

/**
 * Renders the footer into #site-footer-content and the three fields into #quick-controls,
 * and moves the page's own #network-selector into the footer's Network section.
 * Returns a function that undoes all of it: elements, listeners and subscriptions go,
 * and the network buttons return to where the page had them. Never throws.
 */
export function mountFooter({document = globalThis.document, network, money = null, theme = null, i18n = null, networkLink = null,
  location = globalThis.location, links = [], safeSiteLink = null, languages = null, now = Date.now} = {}) {
  const cleanups = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const undo of cleanups.splice(0).reverse()) attempt(undo);
  };
  try {
    const find = id => attempt(() => document.getElementById(id));
    const content = find('site-footer-content'), quick = find('quick-controls');
    if (!content && !quick) return dispose;
    const view = attempt(() => document.defaultView) ?? globalThis;

    // ---- building blocks: text and attributes only, never markup from data ----
    function h(tag, attributes, ...children) {
      const node = document.createElement(tag);
      for (const [name, value] of Object.entries(attributes ?? {})) {
        if (value == null || value === false) continue;
        if (name === 'className') node.className = value; else node.setAttribute(name, value === true ? '' : String(value));
      }
      for (const child of children.flat()) if (child != null && child !== false && child !== '') node.append(child);
      return node;
    }
    function icon(name) {
      const svg = document.createElementNS(SVG, 'svg');
      for (const [key, value] of Object.entries({class: 'site-icon', viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false'})) svg.setAttribute(key, String(value));
      for (const [tag, shape] of ICONS[name]) {
        const part = document.createElementNS(SVG, tag);
        for (const [key, value] of Object.entries(shape)) part.setAttribute(key, String(value));
        svg.append(part);
      }
      return svg;
    }
    // A control that fails must never take the page, or the other controls, with it.
    function listen(target, type, handler) {
      const guarded = event => { try { handler(event); } catch { /* the control does nothing this time */ } };
      target.addEventListener(type, guarded);
      cleanups.push(() => target.removeEventListener(type, guarded));
    }
    const piece = build => attempt(build);
    // What is on the page may since have been translated, so a write is compared with
    // the last English written here, not with the page: unchanged text is never rewritten.
    const written = new WeakMap();
    function changed(node, key, value) {
      let record = written.get(node);
      if (!record) written.set(node, record = new Map());
      if (record.get(key) === value) return false;
      record.set(key, value);
      return true;
    }
    const setText = (node, text) => { if (changed(node, '', text)) node.textContent = text; };
    const title = (id, text) => h('h2', {className: 'site-footer-title', id}, text);
    const hint = (id, text) => h('p', {className: 'site-footer-hint', id}, text);
    // A compact field for the top bar: the word that names it, the current value, and
    // the browser's own menu laid invisibly over both so the whole field opens it.
    const quickField = (kind, id, label, value, select) => h('label', {className: `site-field is-${kind}`, for: id},
      h('span', {className: 'site-field-label'}, label), value, select);
    const face = attributes => h('span', {className: 'site-field-value', 'aria-hidden': 'true', ...attributes});
    // The same menu in the footer, where there is room for a label above and the full value.
    const footerField = (id, label, select, ...notes) => h('div', {className: 'site-footer-field'},
      h('label', {className: 'site-footer-label', for: id}, label), h('span', {className: 'site-select'}, select), notes);

    // Text on the page is translated where it is rendered. Currency menus sit outside that
    // (their names are data), so they are worded here, and again once the language has loaded.
    const say = text => { const told = attempt(() => i18n.t(text)); return typeof told === 'string' && told ? told : text; };
    const translated = text => { const told = attempt(() => i18n.translate(text)); return typeof told === 'string' && told ? told : null; };
    const relabels = [];
    const language = () => { const code = attempt(() => i18n.language()); return typeof code === 'string' ? code : 'en'; };

    // ---- moving around the explorer without reloading it ----
    const linkTo = path => { const href = attempt(() => networkLink(path)); return typeof href === 'string' && SAME_SITE.test(href) ? href : path; };
    const page = () => find('explorer-content');
    function navigate(event, href) {
      if (event.defaultPrevented || (event.button ?? 0) !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      // The app's router is only listening while the app itself is on the page. With a
      // connection or snapshot panel showing instead, the link loads the page as usual.
      const region = page();
      if (!region || /(?:^|\s)(?:connection-panel|archive-fallback)(?:\s|$)/.test(String(region.className ?? ''))) return;
      try {
        const state = view.history.state, index = Number.isSafeInteger(state?.idx) ? state.idx + 1 : null;
        view.history.pushState(index === null ? null : {usr: null, key: Math.random().toString(36).slice(2, 10), idx: index}, '', href);
        const Pop = view.PopStateEvent ?? view.Event ?? globalThis.Event;
        view.dispatchEvent(new Pop('popstate'));
      } catch { return; }
      event.preventDefault();
      attempt(() => view.scrollTo(0, 0));
      attempt(() => region.focus({preventScroll: true}));
    }
    function internal(path, attributes, ...children) {
      const href = linkTo(path), link = h('a', {...attributes, href}, ...children);
      listen(link, 'click', event => navigate(event, href));
      return link;
    }

    // ---- currency ----
    const groups = money ? attempt(() => currencyGroups(money.currencies), []) : [];
    const hasCurrency = groups.length > 0, moneyViews = [];
    const currentCurrency = () => { const code = attempt(() => money.currency()); return typeof code === 'string' ? code : ''; };
    const syncMoney = () => { for (const update of moneyViews) attempt(update); };
    // Currency names in the reader's language come from the catalog, else from the browser's own list.
    let localNames = null;
    function currencyName(entry) {
      const told = translated(entry.name);
      if (told) return told;
      const local = entry.kind === 'fiat' && localNames ? attempt(() => localNames.of(entry.code)) : null;
      return typeof local === 'string' && local && local !== entry.code ? local : entry.name;
    }
    function currencySelect(id, attributes) {
      const select = h('select', {id, translate: 'no', ...attributes});
      const fill = () => {
        localNames = i18n && language() !== 'en' ? attempt(() => new Intl.DisplayNames([i18n.locale()], {type: 'currency', fallback: 'none'})) : null;
        select.replaceChildren(...groups.map(group => h('optgroup', {label: say(group.label)},
          group.items.map(entry => h('option', {value: entry.code}, `${entry.code} — ${currencyName(entry)}`)))));
        select.value = currentCurrency();
      };
      fill();
      relabels.push(fill);
      moneyViews.push(() => { const code = currentCurrency(); if (select.value !== code) select.value = code; });
      // A code the store turns down leaves the choice where it was, and the menu says so.
      listen(select, 'change', () => { attempt(() => money.setCurrency(select.value)); syncMoney(); });
      return select;
    }

    // ---- language ----
    const languageViews = [], languageFields = [];
    let offered = [];
    const syncLanguage = () => { for (const update of languageViews) attempt(update); };
    const nativeName = code => offered.find(entry => entry.code === code)?.native ?? '';
    function languageSelect(id) {
      const select = h('select', {id, translate: 'no'});
      // A new language reloads the page. Walking a closed menu with the arrow keys (or
      // typing a letter) changes it at every step, so such a change is held: Enter, or
      // leaving the menu, applies it, and Escape puts the menu back. A choice made in
      // the open menu, with the mouse or by touch, applies at once.
      let stepped = -Infinity, held = false;
      const clock = () => { const at = attempt(() => now()); return typeof at === 'number' && at === at ? at : 0; };
      languageViews.push(() => {
        held = false;
        if (changed(select, 'offered', offered)) select.replaceChildren(...offered.map(({code, native}) => h('option', {value: code, lang: code}, native)));
        const code = language();
        if (select.value !== code) select.value = code;
      });
      // A choice that changes nothing (or is not offered) puts the menu back on the language in use.
      function apply() {
        held = false;
        const settle = result => { if (result === true) attempt(() => location.reload()); else syncLanguage(); };
        const result = attempt(() => i18n.setLanguage(select.value), false);
        if (typeof result?.then === 'function') result.then(settle, () => settle(false)); else settle(result);
      }
      listen(select, 'keydown', event => {
        const key = typeof event.key === 'string' ? event.key : '';
        if (held && key === 'Enter') { apply(); return; }
        if (held && key === 'Escape') { held = false; syncLanguage(); return; }
        const steps = !event.altKey && !event.ctrlKey && !event.metaKey && (STEP_KEY.test(key) || (key.length === 1 && key !== ' '));
        stepped = steps ? clock() : -Infinity;
      });
      listen(select, 'change', () => { const since = clock() - stepped; if (since >= 0 && since < STEP_MS) held = true; else apply(); });
      listen(select, 'blur', () => { if (held) apply(); });
      return select;
    }
    function offerLanguages(list) {
      const valid = languageChoices(list);
      if (disposed || !valid.length) return;
      offered = valid;
      syncLanguage();
      for (const field of languageFields) field.hidden = false;
    }

    // ---- appearance ----
    const themeViews = [];
    const currentMode = () => { const mode = attempt(() => theme.mode()); return MODES.includes(mode) ? mode : 'auto'; };
    const themeStatus = () => plain(attempt(() => theme.describe()), 160);
    const syncTheme = () => { for (const update of themeViews) attempt(update); };
    const chooseMode = mode => { attempt(() => theme.setMode(mode)); syncTheme(); };

    // ---- top bar: Currency, Language, Appearance ----
    if (quick) {
      const fields = [];
      if (hasCurrency) fields.push(piece(() => {
        const value = face({translate: 'no'});
        moneyViews.push(() => setText(value, currentCurrency()));
        return quickField('currency', 'quick-currency', 'Currency', value, currencySelect('quick-currency'));
      }));
      if (i18n) fields.push(piece(() => {
        const value = face({translate: 'no'}), select = languageSelect('quick-language');
        // The field shows what its menu shows, so a choice waiting for Enter can be seen.
        const show = () => setText(value, nativeName(select.value) || nativeName(language()));
        languageViews.push(show);
        listen(select, 'change', show);
        const field = quickField('language', 'quick-language', 'Language', value, select);
        field.hidden = true;
        languageFields.push(field);
        return field;
      }));
      if (theme) fields.push(piece(() => {
        const value = face();
        const select = h('select', {id: 'quick-appearance'}, MODES.map(mode => h('option', {value: mode}, MODE_OPTION[mode])));
        themeViews.push(() => {
          const mode = currentMode();
          if (select.value !== mode) select.value = mode;
          setText(value, MODE_LABEL[mode]);
        });
        listen(select, 'change', () => chooseMode(select.value));
        return quickField('appearance', 'quick-appearance', 'Appearance', value, select);
      }));
      const shown = fields.filter(Boolean);
      if (shown.length) {
        quick.setAttribute('role', 'group');
        quick.setAttribute('aria-label', 'Preferences');
        quick.replaceChildren(...shown);
        cleanups.push(() => { quick.replaceChildren(); quick.removeAttribute('role'); quick.removeAttribute('aria-label'); });
      }
    }

    // ---- footer ----
    if (content) {
      const brand = piece(() => h('div', {className: 'site-footer-brand'},
        h('h2', {className: 'site-footer-name'}, internal('/', {className: 'site-footer-home'},
          h('img', {className: 'site-footer-mark is-on-dark', src: '/logos/logodark.png', alt: '', width: 32, height: 32, decoding: 'async'}),
          h('img', {className: 'site-footer-mark is-on-light', src: '/logos/logolight.png', alt: '', width: 32, height: 32, decoding: 'async'}),
          h('span', {translate: 'no'}, 'Xeris Explorer'))),
        h('p', {className: 'site-footer-lead'}, 'Look up any block, transaction, wallet or token on the Xeris network.')));

      const explore = piece(() => h('nav', {className: 'site-footer-explore', 'aria-labelledby': 'site-footer-explore'},
        title('site-footer-explore', 'Explore'),
        h('ul', {className: 'site-footer-links'},
          EXPLORE.filter(([path]) => network === 'mainnet' || path !== BLOCKS).map(([path, label]) => h('li', null, internal(path, null, label))))));

      const xeris = piece(() => {
        const items = [];
        for (const entry of Array.isArray(links) ? links.slice(0, MAX_LINKS) : []) {
          try {
            const label = plain(entry?.label, 40), href = typeof entry?.href === 'string' ? safeSiteLink(entry.href) : null;
            if (!label || typeof href !== 'string' || !href.startsWith('https://')) continue;
            const description = plain(entry.description, 140);
            items.push(h('li', null, h('a', {href, target: '_blank', rel: 'noopener noreferrer'},
              h('span', {className: 'site-footer-site'}, h('span', null, label), icon('external'), h('span', {className: 'site-visually-hidden'}, '(opens in a new tab)')),
              description && h('span', {className: 'site-footer-about'}, description))));
          } catch { /* a link that cannot be read is left out */ }
        }
        return items.length ? h('nav', {className: 'site-footer-xeris', 'aria-labelledby': 'site-footer-xeris'},
          title('site-footer-xeris', 'Xeris'), h('ul', {className: 'site-footer-links is-sites'}, items)) : null;
      });

      const fields = [];
      if (hasCurrency) fields.push(piece(() => footerField('site-footer-currency', 'Currency',
        currencySelect('site-footer-currency', {'aria-describedby': 'site-footer-currency-note'}),
        hint('site-footer-currency-note', PRICE_NOTE))));
      if (i18n) fields.push(piece(() => {
        const field = footerField('site-footer-language', 'Language', languageSelect('site-footer-language'));
        field.hidden = true;
        languageFields.push(field);
        return field;
      }));
      if (theme) fields.push(piece(() => {
        const status = h('p', {className: 'site-footer-hint is-status', id: 'site-footer-appearance-status'});
        const buttons = MODES.map(mode => {
          const button = h('button', {type: 'button', 'data-mode': mode, 'aria-pressed': 'false'}, MODE_LABEL[mode]);
          listen(button, 'click', () => chooseMode(mode));
          return button;
        });
        themeViews.push(() => {
          const mode = currentMode();
          for (const button of buttons) {
            const pressed = String(button.getAttribute('data-mode') === mode);
            if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
          }
          setText(status, themeStatus());
        });
        return h('div', {className: 'site-footer-field is-appearance', role: 'group', 'aria-labelledby': 'site-footer-appearance',
          'aria-describedby': 'site-footer-appearance-status site-footer-appearance-note'},
        h('span', {className: 'site-footer-label', id: 'site-footer-appearance'}, 'Appearance'), h('div', {className: 'site-choice'}, buttons),
        h('div', {className: 'site-footer-notes'}, status, hint('site-footer-appearance-note', 'Auto switches to light at sunrise and dark at sunset.')));
      }));
      const shownFields = fields.filter(Boolean);
      const preferences = shownFields.length ? h('section', {className: 'site-footer-row site-footer-preferences', 'aria-labelledby': 'site-footer-preferences'},
        title('site-footer-preferences', 'Preferences'), h('div', {className: 'site-footer-fields'}, shownFields)) : null;

      // The page's own Mainnet and Testnet buttons, moved here once everything else is in place.
      const selector = find('network-selector'), slot = selector ? h('div', {className: 'site-footer-network-choice'}) : null;
      const networks = slot ? piece(() => h('section', {className: 'site-footer-row site-footer-network', 'aria-labelledby': 'site-footer-network'},
        title('site-footer-network', 'Network'), slot,
        hint('site-footer-network-note', 'Mainnet is the real network. Testnet is for trying things out, and its coins have no value.'))) : null;

      const bottom = piece(() => {
        const stamp = attempt(() => new Date(now()).getFullYear()), year = Number.isInteger(stamp) && stamp >= 2024 && stamp <= 9999 ? stamp : null;
        const top = h('button', {type: 'button', className: 'site-button site-footer-top'}, h('span', null, 'Back to top'), icon('up'));
        listen(top, 'click', () => { attempt(() => view.scrollTo(0, 0)); attempt(() => page().focus({preventScroll: true})); });
        return h('div', {className: 'site-footer-bottom'},
          h('p', {className: 'site-footer-legal'},
            h('span', {translate: 'no'}, year ? `© ${year} Xeris Technologies LLC` : '© Xeris Technologies LLC'),
            h('span', null, 'Read-only explorer'),
            h('span', null, 'Security audited. Built on the CertiK-audited Xeris L1 core.')),
          top);
      });

      content.replaceChildren(h('div', {className: 'site-footer-inner'},
        h('div', {className: 'site-footer-grid'}, brand, explore, xeris), preferences, networks, bottom));
      cleanups.push(() => content.replaceChildren());

      if (networks) attempt(() => {
        const home = selector.parentNode, plainFooter = find('footer-network');
        slot.append(selector);
        selector.setAttribute('aria-describedby', 'site-footer-network-note');
        // The plain row that held the buttons has nothing left to show.
        const emptied = plainFooter && plainFooter === home && plainFooter.hidden !== true;
        if (emptied) plainFooter.hidden = true;
        cleanups.push(() => {
          selector.removeAttribute('aria-describedby');
          if (home) home.append(selector);
          if (emptied) plainFooter.hidden = false;
        });
      });
    }

    // ---- keeping everything in step ----
    syncMoney();
    syncTheme();
    if (money && moneyViews.length) {
      const stop = attempt(() => money.subscribe(syncMoney));
      if (typeof stop === 'function') cleanups.push(stop);
    }
    if (theme && themeViews.length) {
      const stop = attempt(() => theme.subscribe(syncTheme));
      if (typeof stop === 'function') cleanups.push(stop);
    }
    if (i18n && languageFields.length) {
      if (Array.isArray(languages)) offerLanguages(languages);
      else import('./languages.mjs').then(module => { try { offerLanguages(module.LANGUAGES); } catch { /* no language menu */ } }, () => {});
    }
    // English needs no catalog; any other language words its currency menus once the catalog is in.
    if (i18n && relabels.length && language() !== 'en') {
      const ready = attempt(() => i18n.ready);
      if (typeof ready?.then === 'function') ready.then(() => { if (!disposed) for (const relabel of relabels) attempt(relabel); }, () => {});
    }
  } catch { dispose(); }
  return dispose;
}

// The experience layer: values in the reader's currency, the day/night theme,
// language, plain-language help, name tags and the footer. Each piece is loaded on
// its own and the explorer keeps working without any of them: a missing or failed
// module only removes its own feature.
import {setTimeLocale} from './chain-time.mjs';
import {setNumberLocale, localNumber, localText, localCount} from './numbers.mjs';

const attempt = create => { try { return create() ?? null; } catch { return null; } };
const storageOrNull = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };

/** The kit views receive when nothing optional is available: everything renders as before. */
export function fallbackKit() {
  return Object.freeze({
    money: null, labels: null, i18n: null, theme: null, t: source => source,
    useMoney: () => null, Fiat: () => null, XrsWithFiat: ({text}) => text ?? null, NoPrice: () => null,
    Term: ({children}) => children ?? null, Hint: () => null, NameTag: () => null,
    describeActivity: null, outcomeSentence: () => '', shortAddress: value => value,
  });
}

function createKit(React, parts) {
  const {money, labels, i18n, theme, moneyViews, glossary, plain} = parts, h = React.createElement, base = fallbackKit();
  const views = money && moneyViews?.createMoneyViews ? attempt(() => moneyViews.createMoneyViews(React, money)) : null;
  const terms = glossary?.createGlossary ? attempt(() => glossary.createGlossary(React)) : null;
  // A short, truthful name beside a known address (validator, pool, system program), or the
  // name the explorer's owner gave it in the names directory, which the title says.
  // `type` 'token' marks a token id: it gets the token's own tag and never a directory name.
  function NameTag({address, type = null}) {
    const [, refresh] = React.useState(0);
    React.useEffect(() => labels?.subscribe ? labels.subscribe(() => refresh(value => value + 1)) : undefined, []);
    const tag = typeof address === 'string' && labels ? attempt(() => labels.label(address, type === 'token' ? 'token' : null)) : null;
    if (!tag?.name) return null;
    const named = tag.source === 'directory' ? tag : tag.directory?.source === 'directory' ? tag.directory : null;
    if (!named) return h('span', {className: 'name-tag is-' + (tag.kind || 'other'), title: `${tag.name} · ${address}`}, tag.name);
    const by = i18n?.t ? attempt(() => i18n.t('Named by Xeris')) || 'Named by Xeris' : 'Named by Xeris';
    const title = [tag.name, by, named.note, address].filter(Boolean).join(' · ');
    // A title is never shown on a touch screen or read by most screen readers: the words are also inside the tag, out of sight.
    const provenance = h('span', {className: 'site-visually-hidden'}, ' · ' + by);
    // The name is the owner's own words: shown as text, never translated.
    const name = h('span', {translate: 'no'}, named.name);
    const props = {className: 'name-tag is-' + (tag.kind || 'other') + ' is-named', title};
    // The tag lays its parts out as a row, which drops plain spaces at their edges: the separator keeps its own.
    return named === tag ? h('span', props, name, provenance) : h('span', props, tag.name.slice(0, tag.name.length - named.name.length - 3), ' · ', name, provenance);
  }
  return Object.freeze({...base, money, labels, i18n, theme,
    t: (source, params) => i18n?.t ? i18n.t(source, params) : source,
    useMoney: views?.useMoney || base.useMoney, Fiat: views?.Fiat || base.Fiat, XrsWithFiat: views?.XrsWithFiat || base.XrsWithFiat,
    NoPrice: views?.NoPrice || base.NoPrice,
    Term: terms?.Term || base.Term, Hint: terms?.Hint || base.Hint, NameTag,
    describeActivity: plain?.describeActivity || null, outcomeSentence: plain?.outcomeSentence || base.outcomeSentence,
    shortAddress: plain?.shortAddress || base.shortAddress});
}

// A kit whose members follow the layer as its modules arrive. Each component renders
// the current implementation as a child, so the hooks a component calls never
// change between renders, and a value drawn before a module arrived repaints itself.
function createLiveKit(React, layer) {
  const h = React.createElement;
  let builtAt = -1, current = fallbackKit();
  const now = () => {
    if (builtAt !== layer.version()) { builtAt = layer.version(); current = attempt(() => createKit(React, layer.parts())) || fallbackKit(); }
    return current;
  };
  // Re-renders the caller when a module arrives or the money store changes.
  const useLayer = () => {
    const [, seen] = React.useState(0);
    React.useEffect(() => layer.subscribe(() => seen(value => value + 1)), []);
  };
  const part = name => {
    const Part = props => { useLayer(); return h(now()[name], props); };
    Object.defineProperty(Part, 'name', {value: 'Xeris' + name});
    return Part;
  };
  return Object.freeze({
    get money() { return now().money; }, get labels() { return now().labels; },
    get i18n() { return now().i18n; }, get theme() { return now().theme; },
    t: (source, params) => now().t(source, params),
    useMoney() { useLayer(); return now().money; },
    Fiat: part('Fiat'), XrsWithFiat: part('XrsWithFiat'), NoPrice: part('NoPrice'), Term: part('Term'), Hint: part('Hint'), NameTag: part('NameTag'),
    get describeActivity() { return now().describeActivity; },
    outcomeSentence: (...args) => now().outcomeSentence(...args),
    shortAddress: (...args) => now().shortAddress(...args),
  });
}

/** Writes the explorer's own figures the reader's way (see numbers.mjs). The compiled views reach it through the page. */
const NUMBERS = Object.freeze({localNumber, localText, localCount,
  // For a view that may hold something other than a figure: anything else is handed back untouched.
  text: value => typeof value === 'string' ? localText(value) : value,
  count: value => typeof value === 'bigint' || Number.isSafeInteger(value) ? localCount(value)
    : typeof value === 'number' && Number.isFinite(value) ? localNumber(String(value)) : value});
const MODULES = ['money', 'money-views', 'rates', 'theme', 'i18n', 'glossary', 'plain', 'labels', 'footer', 'site-links'];

/**
 * Loads each experience module on its own and starts its feature when it arrives.
 * Returns at once and never throws: {kit, ready, money, theme, i18n, labels, rates}.
 * `kit(React)` is safe to call at any time; `ready` settles once the modules views
 * read have arrived or passed their own deadline (a later one still takes effect).
 */
export function startExperience({api, network, document = globalThis.document, location = globalThis.location, networkLink = href => href,
  importModule = path => import(path), deadlineMs = 3000, fetch: fetchImpl = typeof globalThis.fetch === 'function' ? (...args) => globalThis.fetch(...args) : null,
  setTimeout: wait = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout} = {}) {
  const storage = storageOrNull();
  const parts = {money: null, labels: null, i18n: null, theme: null, moneyViews: null, glossary: null, plain: null};
  let version = 0, rates = null;
  const listeners = new Set();
  const notify = () => { for (const listener of [...listeners]) attempt(listener); };
  const arrived = (key, value) => { if (value == null) return value; parts[key] = value; version++; notify(); return value; };
  const layer = {version: () => version, parts: () => ({...parts}),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; }};
  const modules = Object.fromEntries(MODULES.map(name => [name,
    Promise.resolve().then(() => importModule(`./${name}.mjs`)).catch(() => null)]));
  // The value if it is there in time, otherwise null; the promise itself carries on.
  const timely = (promise, ms = deadlineMs) => new Promise(resolve => {
    const timer = wait(() => resolve(null), ms);
    Promise.resolve(promise).then(value => { cancel(timer); resolve(value ?? null); }, () => { cancel(timer); resolve(null); });
  });
  const step = run => value => attempt(() => run(value));

  const locale = () => attempt(() => parts.i18n?.locale?.()) || globalThis.navigator?.language || 'en-US';
  // Dates, ages and numbers follow the chosen language; an English reader keeps their own regional format.
  const readerLocale = () => { const chosen = attempt(() => parts.i18n?.language?.()); return chosen && chosen !== 'en' ? locale() : (globalThis.navigator?.language?.startsWith('en') ? globalThis.navigator.language : 'en-US'); };
  setTimeLocale(readerLocale); setNumberLocale(readerLocale);

  const i18nReady = modules.i18n.then(step(module => {
    const i18n = module?.createI18n ? attempt(() => module.createI18n({storage, document})) : null;
    if (!i18n) return null;
    attempt(() => { if (document?.body) i18n.observe(document.body); });
    // The tab title sits outside the page body, so it is watched on its own.
    attempt(() => { const title = document?.querySelector?.('title'); if (title) i18n.observe(title); });
    return arrived('i18n', i18n);
  }));
  const ratesReady = modules.rates.then(step(module => (rates = module?.createRatesClient ? attempt(() => module.createRatesClient({storage})) : null)));
  // Money waits a moment for the rates table so the first values come in the chosen currency.
  const moneyReady = Promise.all([modules.money, timely(ratesReady, Math.min(1000, deadlineMs))]).then(step(([module]) => {
    const money = module?.createMoney ? attempt(() => module.createMoney({
      loadPrice: () => api.accountPrice(), loadRates: () => rates ? rates.load() : null, storage, locale, document})) : null;
    if (!money) return null;
    attempt(() => { money.start(); void money.refresh(); });
    attempt(() => money.subscribe(notify));
    // Rates that arrive after the first refresh are used straight away.
    if (rates === null) void ratesReady.then(late => { if (late) attempt(() => { void money.refresh(); }); });
    // The XRS price sits at the very top of every page and follows the chosen currency.
    attempt(() => {
      const slot = document?.getElementById?.('network-price');
      if (!slot) return;
      const label = document.createElement('span'), value = document.createElement('strong');
      label.textContent = 'XRS'; label.setAttribute('translate', 'no'); value.setAttribute('translate', 'no');
      slot.replaceChildren(label, value);
      const paint = () => {
        const price = attempt(() => money.unitPrice());
        slot.hidden = !price?.text;
        if (price?.text) { value.textContent = price.text; slot.title = price.title || ''; slot.setAttribute('aria-label', `XRS price ${price.text}`); }
      };
      money.subscribe(paint); paint();
    });
    return arrived('money', money);
  }));
  const themeReady = modules.theme.then(step(module => {
    const theme = module?.createTheme && globalThis.XerisThemeCore
      ? attempt(() => module.createTheme({storage, document, location, locale})) : null;
    attempt(() => theme?.start());
    return arrived('theme', theme);
  }));
  // Name tags are a nicety: their reads are quiet and small. Pools are tagged from the first page of
  // pools only, and the token registry is never a source: no page reads a whole list for a tag.
  const labelsReady = modules.labels.then(step(module => {
    const tagSources = {validators: () => api.validators({optional: true}),
      pools: () => typeof api.page === 'function' ? api.page('pools', {optional: true}).then(answer => answer?.rows) : api.pools({optional: true})};
    const labels = module?.createLabels ? attempt(() => module.createLabels({api: tagSources, fetch: fetchImpl, setTimeout: wait, clearTimeout: cancel})) : null;
    if (!labels) return null;
    attempt(() => { void labels.load(); });
    // Tags refresh themselves when the reader comes back to the tab (the module honours its own time-to-live).
    attempt(() => document?.addEventListener?.('visibilitychange', () => { if (!document.hidden) void labels.load(); }));
    return arrived('labels', labels);
  }));
  const moneyViewsReady = modules['money-views'].then(step(module => arrived('moneyViews', module)));
  const glossaryReady = modules.glossary.then(step(module => arrived('glossary', module)));
  const plainReady = modules.plain.then(step(module => arrived('plain', module)));
  // The footer mounts once; it uses whichever of money, theme and language made their deadline.
  void Promise.all([modules.footer, timely(modules['site-links']), timely(moneyReady), timely(themeReady), timely(i18nReady)])
    .then(step(([footer, links, money, theme, i18n]) => footer?.mountFooter?.({document, network, money, theme, i18n, storage, networkLink, location,
      links: links?.SITE_LINKS || [], safeSiteLink: links?.safeSiteLink || (() => null)})));
  const ready = Promise.all([i18nReady, moneyReady, labelsReady, moneyViewsReady, glossaryReady, plainReady].map(promise => timely(promise))).then(() => undefined);
  const kits = new WeakMap();
  const kit = React => {
    if (!kits.has(React)) kits.set(React, attempt(() => createLiveKit(React, layer)) || fallbackKit());
    return kits.get(React);
  };
  return Object.freeze({kit, ready, numbers: NUMBERS, get money() { return parts.money; }, get theme() { return parts.theme; },
    get i18n() { return parts.i18n; }, get labels() { return parts.labels; }, get rates() { return rates; }});
}

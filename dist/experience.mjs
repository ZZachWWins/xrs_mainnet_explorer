// The experience layer: values in the reader's currency, the day/night theme,
// language, plain-language help, name tags and the footer. Each piece is loaded on
// its own and the explorer keeps working without any of them: a missing or failed
// module only removes its own feature.
import {setTimeLocale} from './chain-time.mjs';

const load = async path => { try { return await import(path); } catch { return null; } };
const attempt = create => { try { return create() ?? null; } catch { return null; } };
const storageOrNull = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };

/** The kit views receive when nothing optional is available: everything renders as before. */
export function fallbackKit() {
  return Object.freeze({
    money: null, labels: null, i18n: null, theme: null, t: source => source,
    useMoney: () => null, Fiat: () => null, XrsWithFiat: ({text}) => text ?? null,
    Term: ({children}) => children ?? null, Hint: () => null, NameTag: () => null,
    describeActivity: null, outcomeSentence: () => '', shortAddress: value => value,
  });
}

function createKit(React, parts) {
  const {money, labels, i18n, theme, moneyViews, glossary, plain} = parts, h = React.createElement, base = fallbackKit();
  const views = money && moneyViews?.createMoneyViews ? attempt(() => moneyViews.createMoneyViews(React, money)) : null;
  const terms = glossary?.createGlossary ? attempt(() => glossary.createGlossary(React)) : null;
  // A short, truthful name beside a known address (validator, pool, system program).
  function NameTag({address}) {
    const [, refresh] = React.useState(0);
    React.useEffect(() => labels?.subscribe ? labels.subscribe(() => refresh(value => value + 1)) : undefined, []);
    const tag = typeof address === 'string' && labels ? attempt(() => labels.label(address)) : null;
    return tag?.name ? h('span', {className: 'name-tag is-' + (tag.kind || 'other'), title: `${tag.name} · ${address}`}, tag.name) : null;
  }
  return Object.freeze({...base, money, labels, i18n, theme,
    t: (source, params) => i18n?.t ? i18n.t(source, params) : source,
    useMoney: views?.useMoney || base.useMoney, Fiat: views?.Fiat || base.Fiat, XrsWithFiat: views?.XrsWithFiat || base.XrsWithFiat,
    Term: terms?.Term || base.Term, Hint: terms?.Hint || base.Hint, NameTag,
    describeActivity: plain?.describeActivity || null, outcomeSentence: plain?.outcomeSentence || base.outcomeSentence,
    shortAddress: plain?.shortAddress || base.shortAddress});
}

/**
 * Loads whatever experience modules are present and returns a kit factory for views.
 * Never rejects. `kit(React)` is safe to call before or after this resolves.
 */
export async function startExperience({api, network, document = globalThis.document, location = globalThis.location, networkLink = href => href} = {}) {
  const storage = storageOrNull();
  const names = ['money', 'money-views', 'rates', 'theme', 'i18n', 'glossary', 'plain', 'labels', 'footer', 'site-links'];
  const [moneyModule, moneyViews, ratesModule, themeModule, i18nModule, glossary, plain, labelsModule, footer, links] =
    await Promise.all(names.map(name => load(`./${name}.mjs`)));
  const i18n = i18nModule?.createI18n ? attempt(() => i18nModule.createI18n({storage, document})) : null;
  const locale = () => attempt(() => i18n?.locale?.()) || globalThis.navigator?.language || 'en-US';
  // Dates and ages follow the chosen language; an English reader keeps their own regional format.
  setTimeLocale(() => { const chosen = attempt(() => i18n?.language?.()); return chosen && chosen !== 'en' ? locale() : (globalThis.navigator?.language?.startsWith('en') ? globalThis.navigator.language : 'en-US'); });
  const rates = ratesModule?.createRatesClient ? attempt(() => ratesModule.createRatesClient({storage})) : null;
  const money = moneyModule?.createMoney ? attempt(() => moneyModule.createMoney({
    loadPrice: () => api.accountPrice(), loadRates: () => rates ? rates.load() : null, storage, locale, document})) : null;
  const theme = themeModule?.createTheme && globalThis.XerisThemeCore
    ? attempt(() => themeModule.createTheme({storage, document, location, locale})) : null;
  // Name tags are a nicety: their reads are quiet, and skip the large token registry.
  const tagSources = {validators: () => api.validators({optional: true}), pools: () => api.pools({optional: true})};
  const labels = labelsModule?.createLabels ? attempt(() => labelsModule.createLabels({api: tagSources})) : null;
  attempt(() => { money?.start(); void money?.refresh(); });
  attempt(() => theme?.start());
  attempt(() => { void labels?.load(); });
  // Tags refresh themselves when the reader comes back to the tab (the module honours its own time-to-live).
  attempt(() => document?.addEventListener?.('visibilitychange', () => { if (!document.hidden) void labels?.load(); }));
  attempt(() => { if (i18n && document?.body) i18n.observe(document.body); });
  // The tab title sits outside the page body, so it is watched on its own.
  attempt(() => { const title = document?.querySelector?.('title'); if (i18n && title) i18n.observe(title); });
  // The XRS price sits at the very top of every page and follows the chosen currency.
  attempt(() => {
    const slot = document?.getElementById?.('network-price');
    if (!slot || !money) return;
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
  const parts = {money, labels, i18n, theme, moneyViews, glossary, plain}, kits = new WeakMap();
  const kit = React => {
    if (!kits.has(React)) kits.set(React, attempt(() => createKit(React, parts)) || fallbackKit());
    return kits.get(React);
  };
  attempt(() => footer?.mountFooter?.({document, network, money, theme, i18n, storage, networkLink, location,
    links: links?.SITE_LINKS || [], safeSiteLink: links?.safeSiteLink || (() => null)}));
  return Object.freeze({money, theme, i18n, labels, rates, kit});
}

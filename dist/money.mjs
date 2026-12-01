// What an XRS amount is worth, in the reader's chosen currency. The only price is
// the node's validated XRS/xUSDC pool quote (xUSDC is shown as US dollars); every
// other currency converts that dollar value with a public reference rate. The
// arithmetic is exact: BigInt ratios, rounded once, at the end. A value is always
// an estimate and is labelled as one. No price (Testnet, or nothing verified yet)
// means "unavailable" and is never shown as $0. A token priced in a pool against
// wXRS or xUSDC (token-value.mjs) reaches money through fromRatio with `via`, which
// names that pool in the provenance sentence.
import {CURRENCIES, CURRENCY_CODES, RATE_CODES, BASE_CURRENCY, currencyByCode} from './currencies.mjs';
import {relativeAge} from './chain-time.mjs';

const RAW = /^(?:0|[1-9]\d{0,19})$/;
const U64_MAX = 18_446_744_073_709_551_615n;
const XRS_RAW = 1_000_000_000n;       // raw units in 1 XRS
const MICRO = 1_000_000n;             // xUSDC raw units in $1
const MAX_MICROS = 10n ** 40n;        // above any u64 amount at any u64 price
const MAX_WHOLE = 10n ** 27n;         // anything larger is bad input, not money
const MAX_DIGITS = 18;                // most fraction digits ever shown
const DASH = '—', NBSP = '\u00A0';
const pow10 = exponent => 10n ** BigInt(exponent);
const VIA_QUOTES = new Set(['xrs_native', 'xeris_usdc']);
const POOL_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** {pool, quote} naming the pool a token value comes through; null unless both are well formed. */
function readVia(via) {
  if (!via || typeof via !== 'object') return null;
  return typeof via.pool === 'string' && POOL_ID.test(via.pool) && VIA_QUOTES.has(via.quote) ? {pool: via.pool, quote: via.quote} : null;
}
/** A non-negative ratio part from a bigint or digit text (up to 80 digits); else null. */
function ratioPart(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  return typeof value === 'string' && /^\d{1,80}$/.test(value) ? BigInt(value) : null;
}
const roundHalfUp = (n, d) => (2n * n + d) / (2n * d);
/** One part of a sum of holdings: a bigint or digit text of at most 40 digits, at least 0; else null. */
function sumPart(value) {
  if (typeof value === 'bigint') return value >= 0n && value < 10n ** 40n ? value : null;
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,39})$/.test(value) ? BigInt(value) : null;
}
/** Where a sum of several tokens' values comes from. */
export const MANY_PROVENANCE = "Estimated from each token's pool and the XRS / xUSDC pool. wXRS is counted at the XRS price.";

/** Raw XRS units from a digit string, bigint or safe integer (0..u64); else null. */
function rawUnits(value) {
  if (typeof value === 'string') { if (!RAW.test(value)) return null; value = BigInt(value); }
  else if (typeof value === 'number') { if (!Number.isSafeInteger(value) || value < 0) return null; value = BigInt(value); }
  else if (typeof value !== 'bigint') return null;
  return value >= 0n && value <= U64_MAX ? value : null;
}

const positiveU64 = text => typeof text === 'string' && RAW.test(text) && text !== '0' && BigInt(text) <= U64_MAX ? BigInt(text) : null;
/** micro-USD per raw XRS unit, as an exact fraction. */
function quoteRatio(quote) {
  const numerator = positiveU64(quote?.numerator), denominator = positiveU64(quote?.denominator);
  return numerator && denominator ? {numerator, denominator} : null;
}

/** "0.91183", "1.6625e-05" or a finite number -> exact {int, scale}, rate = int / 10^scale. */
function parseRate(rate) {
  if (typeof rate === 'number') rate = Number.isFinite(rate) && rate > 0 ? String(rate) : null;
  if (typeof rate !== 'string' || rate.length > 40) return null;
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?$/.exec(rate.trim());
  if (!match || !(match[1] || match[2])) return null;
  let int = BigInt((match[1] || '') + (match[2] || '')), scale = (match[2] || '').length - Number(match[3] || 0);
  if (int === 0n) return null;        // a zero rate would price everything at nothing
  if (scale < 0) { if (scale < -30) return null; int *= pow10(-scale); scale = 0; }
  return scale <= 60 ? {int, scale} : null;
}

/** Millionths of a dollar for a raw XRS amount at a pool quote. Exact; half rounds up. */
export function usdMicrosFromRaw(raw, quote) {
  try {
    const amount = rawUnits(raw), price = quoteRatio(quote);
    return amount === null || !price ? null : roundHalfUp(amount * price.numerator, price.denominator);
  } catch { return null; }
}

/** Dollar micro-units -> micro-units of another currency. The rate is read as exact decimal text. */
export function convertMicros(usdMicros, rate) {
  try {
    const parsed = parseRate(rate);
    if (typeof usdMicros !== 'bigint' || usdMicros < 0n || usdMicros > MAX_MICROS || !parsed) return null;
    return roundHalfUp(usdMicros * parsed.int, pow10(parsed.scale));
  } catch { return null; }
}

// Building an Intl formatter is slow and a list repaints hundreds of values at once.
const formatters = new Map();
function numberFormat(locale, currency, digits, compact) {
  const key = `${locale}|${currency.code}|${digits}|${compact ? 'compact' : ''}`;
  let format = formatters.get(key);
  if (!format) {
    const options = {minimumFractionDigits: digits, maximumFractionDigits: digits,
      // US dollars always carry the plain "$" sign, in every language (not "US$").
      ...(currency.kind === 'fiat' ? {style: 'currency', currency: currency.code, ...(currency.code === 'USD' ? {currencyDisplay: 'narrowSymbol'} : {})} : {}),
      ...(compact ? {notation: 'compact', compactDisplay: 'short'} : {})};
    try { format = new Intl.NumberFormat(locale, options); } catch { format = new Intl.NumberFormat('en-US', options); }
    if (formatters.size >= 300) formatters.clear();
    formatters.set(key, format);
  }
  return format;
}

function render(currency, decimal, digits, locale, compact) {
  const number = numberFormat(locale, currency, digits, compact).format(decimal);
  if (currency.kind === 'fiat') return number;
  // ₿ and Ξ sit against the number like $ does; a letter symbol (SOL) gets a space that cannot wrap.
  return currency.symbol + (/^[A-Za-z]/.test(currency.symbol) ? NBSP : '') + number;
}

function decimalText(units, digits) {
  const text = units.toString().padStart(digits + 1, '0');
  return digits ? `${text.slice(0, -digits)}.${text.slice(-digits)}` : text;
}

/**
 * Formats the exact amount n/d (whole currency units). Intl is only ever given
 * exact decimal text, already rounded, so no float can leak into what is shown.
 */
function formatRatio(n, d, code, {locale, compact, minSignificant} = {}) {
  try {
    const currency = currencyByCode(code);
    if (!currency || typeof n !== 'bigint' || typeof d !== 'bigint' || n < 0n || d <= 0n || n / d >= MAX_WHOLE) return DASH;
    const tag = typeof locale === 'string' && locale && locale.length <= 35 ? locale : 'en-US';
    let text;
    if (compact === true && n >= d * MICRO) {
      // Cut (not rounded) to six places first: Intl then rounds the short form exactly once.
      text = render(currency, decimalText(n * MICRO / d, 6), 2, tag, true);
    } else {
      let digits = currency.digits;
      if (n > 0n && Number.isInteger(minSignificant) && minSignificant > 0 && minSignificant <= 12) {
        // A small price such as $0.01423 needs more places than a balance does.
        const enough = pow10(minSignificant - 1);
        while (digits < MAX_DIGITS && n * pow10(digits) / d < enough) digits++;
        if (n * pow10(digits) < d) digits = currency.digits;
      }
      const scale = pow10(digits), below = n > 0n && n * scale < d;
      // Less than the smallest unit shown is said so ("<$0.01"), never rounded to 0 or up to a cent.
      text = (below ? '<' : '') + render(currency, decimalText(below ? 1n : roundHalfUp(n * scale, d), digits), digits, tag, false);
    }
    return typeof text === 'string' && text && !/NaN|Infinity|∞|\d[eE][+-]?\d/.test(text) ? text : DASH;
  } catch { return DASH; }
}

/**
 * Micro-units (millionths) of a currency as text: "$1,234.57", "¥1,235", "₿0.00004735",
 * "<$0.01", or "$2.87M" with compact. Bad input gives "—", never NaN or exponent text.
 */
export function formatMoney(micros, code, options) {
  try {
    const {locale = 'en-US', compact = false, minSignificant} = options || {};
    return typeof micros === 'bigint' ? formatRatio(micros, MICRO, code, {locale, compact, minSignificant}) : DASH;
  } catch { return DASH; }
}

/** The UTC calendar day "2026-11-30" names, or null unless it is a real day. */
function calendarDay(value) {
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

// The rate's day is written in the reader's locale ("Nov 30, 2026", "30. Nov. 2026"), because the
// sentence around it is translated on the page; a locale Intl rejects falls back to en-US.
const dayFormats = new Map();
function dayFormat(locale) {
  const tag = typeof locale === 'string' && locale && locale.length <= 35 ? locale : 'en-US';
  let format = dayFormats.get(tag);
  if (!format) {
    const options = {year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'};
    try { format = new Intl.DateTimeFormat(tag, options); } catch { format = new Intl.DateTimeFormat('en-US', options); }
    if (dayFormats.size >= 50) dayFormats.clear();
    dayFormats.set(tag, format);
  }
  return format;
}
/** "2026-11-30" -> "Nov 30, 2026" in en-US; null unless it is a real calendar day. */
function dayText(value, locale) {
  const date = calendarDay(value);
  if (!date) return null;
  try { return dayFormat(locale).format(date); } catch { return null; }
}

const timeMs = value => typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : Number.isSafeInteger(value) && value > 0 ? value : null;
/** The validated node quote, with its ratio parsed once. Anything malformed is null. */
function readQuote(quote) {
  const ratio = quoteRatio(quote), observedAtMs = timeMs(quote?.observedAtMs), expiresAtMs = timeMs(quote?.expiresAtMs);
  if (!ratio || !observedAtMs || !expiresAtMs || expiresAtMs <= observedAtMs) return null;
  return {...ratio, observedAtMs, expiresAtMs, stale: quote.stale === true};
}

/** Reference rates per 1 USD. Only known currencies with a usable rate are kept. */
function readRates(data) {
  if (!data || typeof data !== 'object' || data.base !== BASE_CURRENCY || !data.rates || typeof data.rates !== 'object' || Array.isArray(data.rates)) return null;
  const table = new Map();
  let signature = '';
  for (const code of RATE_CODES) {
    const parsed = Object.hasOwn(data.rates, code) ? parseRate(data.rates[code]) : null;
    if (parsed) { table.set(code, parsed); signature += `${code}:${parsed.int}/${parsed.scale},`; }
  }
  if (!table.size) return null;
  return {table, signature, asOf: calendarDay(data.asOf) ? data.asOf : null, stale: data.stale === true};
}

const interval = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;
const MAX_TIMER_MS = 2_147_483_647;   // a longer delay makes a real timer fire at once, over and over

/**
 * Live estimates for one page. loadPrice resolves to the validated quote (or null
 * where the network has no price); loadRates resolves to the reference-rate table
 * (or null). Either may fail at any time: the last good answer is kept and marked
 * out of date, and nothing here ever throws or rejects.
 */
export function createMoney({loadPrice, loadRates, storage = null, now = Date.now, locale = () => 'en-US', document: page = null,
  setInterval: every = globalThis.setInterval, clearInterval: cancel = globalThis.clearInterval, priceIntervalMs = 15_000,
  ratesIntervalMs = 1_800_000, storageKey = 'xeris:explorer:currency', ratesRetryMs = 60_000, loadTimeoutMs = 30_000,
  setTimeout: later = globalThis.setTimeout, clearTimeout: forget = globalThis.clearTimeout, firstPriceRetryMs = [2_000, 5_000]} = {}) {
  priceIntervalMs = Math.min(interval(priceIntervalMs, 15_000), MAX_TIMER_MS); ratesIntervalMs = Math.min(interval(ratesIntervalMs, 1_800_000), MAX_TIMER_MS);
  ratesRetryMs = Math.min(interval(ratesRetryMs, 60_000), ratesIntervalMs); loadTimeoutMs = interval(loadTimeoutMs, 30_000);
  const listeners = new Set();
  let currency = BASE_CURRENCY, price = null, priceFailed = false, rates = null, ratesFailed = false, timers = null, shown = '';
  // A first price that could not be read is asked for again shortly, so the page is not left without one until the next poll.
  const earlyWaits = (Array.isArray(firstPriceRetryMs) ? firstPriceRetryMs : []).filter(ms => Number.isFinite(ms) && ms > 0 && ms < priceIntervalMs).slice(0, 4);
  let priceRejected = false, earlyTries = 0, earlyTimer = null;

  // The stored choice is honoured only when it is exactly a currency we offer.
  try {
    const saved = storage?.getItem?.(storageKey);
    if (typeof saved === 'string' && CURRENCY_CODES.includes(saved)) currency = saved;
    else if (saved != null) storage.removeItem?.(storageKey);
  } catch { /* storage is optional */ }

  const clock = () => { try { const value = now(); return Number.isFinite(value) ? value : Date.now(); } catch { return Date.now(); } };
  const tag = () => { try { const value = typeof locale === 'function' ? locale() : locale; return typeof value === 'string' && value ? value : 'en-US'; } catch { return 'en-US'; } };
  // A quote is live for a few seconds. One held past its expiry by more than a poll
  // means a refresh was missed, so it is out of date even if no refresh has failed.
  const priceStale = () => Boolean(price) && (priceFailed || price.stale || clock() >= price.expiresAtMs + priceIntervalMs + 5000);
  const ratesStale = () => Boolean(rates) && (ratesFailed || rates.stale);
  const rateFor = code => code === BASE_CURRENCY ? null : rates?.table.get(code) || null;

  const signature = () => [currency, price && `${price.numerator}/${price.denominator}@${price.observedAtMs}`, priceStale(), rates?.signature, rates?.asOf, ratesStale()].join('|');
  shown = signature();
  /** Calls listeners only when something they could show has changed (or always, with force). */
  function publish(force = false) {
    const next = signature();
    if (!force && next === shown) return;
    shown = next;
    // A listener removed by an earlier one in the same round is not called.
    for (const entry of [...listeners]) { if (listeners.has(entry)) try { entry.listener(); } catch { /* one listener never breaks another */ } }
  }

  function applyPrice(result) {
    let quote = null;
    try { quote = readQuote(result); } catch { /* malformed: handled as a failed refresh */ }
    // A retained copy older than the price on screen is a failed refresh, not a newer price.
    if (quote?.stale && price && quote.observedAtMs < price.observedAtMs) quote = null;
    if (quote) { price = quote; priceFailed = false; } else if (price) priceFailed = true;
    else if (priceRejected && timers && earlyTimer === null && earlyTries < earlyWaits.length && typeof later === 'function') {
      try {
        earlyTimer = later(() => { earlyTimer = null; if (timers && !price && !hidden()) void refreshPrice(); }, earlyWaits[earlyTries++]);
        earlyTimer?.unref?.();
      } catch { earlyTimer = null; }
    }
    // While a price is out of date its "last updated … ago" wording keeps moving, so repaint.
    publish(priceStale());
  }
  function applyRates(result) {
    let table = null;
    try { table = readRates(result); } catch { /* malformed: handled as a failed refresh */ }
    if (table) { rates = table; ratesFailed = false; } else if (rates) ratesFailed = true;
    publish();
  }
  // One load at a time per source. A loader that never settles is abandoned after
  // loadTimeoutMs so a later poll can try again; its late answer is then ignored.
  function single(loader, apply) {
    let pending = null, startedAt = -Infinity, run = 0;
    const load = () => {
      if (pending && clock() - startedAt < loadTimeoutMs) return pending;
      const id = ++run;
      startedAt = clock();
      let answer;
      try { answer = Promise.resolve(loader()); } catch { answer = Promise.resolve(null); }
      // A failed load is a null answer; applying it never rejects either.
      return pending = answer.then(result => result, () => null).then(result => {
        if (id !== run) return;
        pending = null;
        try { apply(result); } catch { /* refresh never rejects */ }
      });
    };
    /** True when the last load began at least ms ago (or none has). */
    load.due = ms => clock() - startedAt >= ms;
    return load;
  }
  // A network with no price answers null; only a read that failed is worth asking again early.
  const refreshPrice = single(() => { priceRejected = false; return Promise.resolve(loadPrice()).catch(error => { priceRejected = true; throw error; }); }, applyPrice);
  const refreshRates = single(() => loadRates(), applyRates);
  const refresh = () => Promise.all([refreshPrice(), refreshRates()]).then(() => {}, () => {});

  const hidden = () => { try { return page?.hidden === true; } catch { return false; } };
  // Rates move slowly, so they keep their own long schedule. Rates that are missing,
  // failed to refresh, or came back marked out of date (the rates client answers a
  // failed request with its last good copy) are retried soon instead: a reader who
  // chose euros should not sit on old rates, or in the dollar fallback, for half an
  // hour because one request failed.
  const ratesWanted = () => !rates || ratesFailed || rates.stale;
  const ratesDue = () => refreshRates.due(ratesWanted() ? ratesRetryMs : ratesIntervalMs);
  // Nothing is fetched for a tab nobody is looking at.
  function pollPrice() {
    if (hidden()) return;
    void refreshPrice();
    if (ratesWanted() && ratesDue()) void refreshRates();
  }
  function pollRates() { if (!hidden()) void refreshRates(); }
  function onVisibility() {
    if (hidden()) return;
    void refreshPrice();
    if (ratesDue()) void refreshRates();
  }
  const cancelTimers = () => { for (const timer of timers.splice(0)) { try { cancel(timer); } catch { /* nothing to cancel */ } } };
  function start() {
    if (timers) return;
    timers = [];
    // Where a timer cannot be set there is still the first load and the refresh on return to the tab.
    try {
      if (typeof every === 'function') for (const [poll, ms] of [[pollPrice, priceIntervalMs], [pollRates, ratesIntervalMs]]) {
        const timer = every(poll, ms);
        timers.push(timer);
        timer?.unref?.();
      }
    } catch { cancelTimers(); }
    try { page?.addEventListener?.('visibilitychange', onVisibility); } catch { /* visibility is optional */ }
    // Load now, unless that has just been done (a caller may already have awaited refresh()).
    if (refreshPrice.due(priceIntervalMs)) void refreshPrice();
    if (ratesDue()) void refreshRates();
  }
  function stop() {
    if (!timers) return;
    cancelTimers();
    timers = null;
    if (earlyTimer !== null) { try { forget?.(earlyTimer); } catch { /* nothing to cancel */ } earlyTimer = null; }
    try { page?.removeEventListener?.('visibilitychange', onVisibility); } catch { /* visibility is optional */ }
  }

  /**
   * Where a value comes from, in plain words. withAge also says when a fresh price was updated.
   * With `via` the value came through a token's pool: through wXRS it also rests on the XRS price,
   * through xUSDC (1 xUSDC is $1) on that pool alone. With `many` the value adds up several tokens, each through
   * its own pool (fromParts); it is never worked out from an out-of-date price, so it has no age.
   */
  function provenance(withAge, via = null, many = false) {
    const age = relativeAge(price.observedAtMs, clock()), known = age !== DASH;
    let text;
    if (many) text = MANY_PROVENANCE;
    else if (via?.quote === 'xeris_usdc') text = `Estimated from the pool ${via.pool}.`;
    else {
      text = via ? `Estimated from the pool ${via.pool} and the XRS / xUSDC pool` : 'Estimated from the XRS / xUSDC pool';
      if (priceStale()) text += `${known ? `, last updated ${age}` : ''}. It may be out of date.`;
      else text += `${withAge && known ? `, updated ${age}` : ''}.`;
    }
    if (currency === BASE_CURRENCY) return text;
    if (!rateFor(currency)) return `${text} Shown in US dollars because no ${currency} rate is available right now.`;
    const day = dayText(rates.asOf, tag());
    return `${text} ${currency} uses ${day ? `the reference rate of ${day}` : 'a reference exchange rate'}${ratesStale() ? ', which may be out of date' : ''}.`;
  }
  /** n/d is an exact whole-dollar amount. Null when there is no price to stand behind it. */
  function estimate(n, d, {compact = false, minSignificant, via = null, many = false} = {}) {
    if (!price) return null;
    const rate = rateFor(currency), code = rate ? currency : BASE_CURRENCY;
    const text = formatRatio(rate ? n * rate.int : n, rate ? d * pow10(rate.scale) : d, code, {locale: tag(), compact: compact === true, minSignificant});
    if (text === DASH) return null;
    return {text, code, title: provenance(false, via, many), approximate: true, stale: priceStale() || Boolean(rate) && ratesStale()};
  }

  return Object.freeze({
    currencies: CURRENCIES,
    currency: () => currency,
    /** Unknown codes are ignored. Returns whether the code is now the selected one. */
    setCurrency(code) {
      if (typeof code !== 'string' || !CURRENCY_CODES.includes(code)) return false;
      if (code === currency) return true;
      currency = code;
      try { storage?.setItem?.(storageKey, code); } catch { /* storage is optional */ }
      publish();
      return true;
    },
    /** listener() runs after any change that could alter what is shown. Each call is its own subscription. */
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      const entry = {listener};
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },
    refresh, start, stop,
    snapshot: () => ({currency, available: Boolean(price), priceStale: priceStale(), priceObservedAtMs: price ? price.observedAtMs : null,
      ratesAsOf: rates ? rates.asOf : null, ratesStale: ratesStale(), usingFallbackUsd: currency !== BASE_CURRENCY && !rateFor(currency)}),
    /** Estimated value of a raw XRS amount in the selected currency. */
    value(raw, options) {
      try {
        const amount = rawUnits(raw);
        return price && amount !== null ? estimate(amount * price.numerator, price.denominator * MICRO, {compact: options?.compact}) : null;
      } catch { return null; }
    },
    /** Estimated price of exactly 1 XRS, with enough digits to mean something when it is small. */
    unitPrice() {
      try { return price ? estimate(XRS_RAW * price.numerator, price.denominator * MICRO, {minSignificant: 4}) : null; } catch { return null; }
    },
    /**
     * For amounts the node already states in xUSDC raw units (6 decimals unless told otherwise), such as market cap.
     * `minSignificant` keeps enough places for a small price, as unitPrice() does.
     */
    fromUsdMicros(micros, options) {
      try {
        const amount = typeof micros === 'bigint' ? micros : typeof micros === 'string' && /^\d{1,40}$/.test(micros) ? BigInt(micros) : null;
        const decimals = options?.decimals ?? 6;
        if (amount === null || amount < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
        return estimate(amount, pow10(decimals), {compact: options?.compact, minSignificant: options?.minSignificant});
      } catch { return null; }
    },
    /**
     * Estimated money for n / d whole units of a pool's quote token (wXRS or xUSDC), the token's
     * value worked out in pool terms by token-value.mjs and rounded here, once. `via` is {pool, quote}.
     * Null without a well-formed via, without a price, or while the XRS price is out of date: a
     * token's value is shown in its pool's terms only then (5.2), never as an old figure.
     */
    fromRatio(n, d, {via, compact = false, minSignificant} = {}) {
      try {
        const source = readVia(via), num = ratioPart(n), den = ratioPart(d);
        if (!source || !price || priceStale() || num === null || den === null || den === 0n) return null;
        const options = {compact: compact === true, minSignificant, via: source};
        return source.quote === 'xeris_usdc' ? estimate(num, den, options) : estimate(num * XRS_RAW * price.numerator, den * price.denominator * MICRO, options);
      } catch { return null; }
    },
    /**
     * Estimated money for several holdings added up: `xrsRaw` raw wXRS / XRS units (each token's sale value in its wXRS
     * pool, plus wXRS held, counted at the XRS price) and `usdMicros` raw xUSDC units (sale values in xUSDC pools, plus
     * xUSDC held). Exact, rounded once: (X × price + U) dollars. Null without a price, while the XRS price is out of date,
     * or for parts that are not digit strings or BigInts of at most 40 digits (a part left out counts as 0).
     */
    fromParts({xrsRaw = 0n, usdMicros = 0n} = {}, {compact = false} = {}) {
      try {
        const x = sumPart(xrsRaw), u = sumPart(usdMicros);
        if (!price || priceStale() || x === null || u === null) return null;
        return estimate(x * price.numerator + u * price.denominator, price.denominator * MICRO, {compact: compact === true, many: true});
      } catch { return null; }
    },
    /**
     * The provenance sentence for a value, with `via` for one that came through a token's pool, or `many` for one that
     * adds up several tokens' values (fromParts); null without a price.
     */
    provenance({via, withAge = false, many = false} = {}) {
      try {
        if (!price) return null;
        if (many === true) return provenance(false, null, true);
        const source = via == null ? null : readVia(via);
        return via != null && !source ? null : provenance(withAge === true, source);
      } catch { return null; }
    },
    /**
     * The last XRS price as {numerator, denominator} (raw xUSDC per raw XRS), for measuring a pool's
     * xUSDC side against the floor; null without one. A price out of date still measures a pool's size.
     */
    xrsQuote() {
      return price ? {numerator: String(price.numerator), denominator: String(price.denominator)} : null;
    },
    describe() {
      try { return price ? provenance(true) : 'No XRS price is available right now, so estimated values are not shown.'; }
      catch { return 'Estimated values are not available right now.'; }
    },
  });
}

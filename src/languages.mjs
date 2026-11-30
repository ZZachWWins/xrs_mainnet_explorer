// The languages the explorer can be read in. English is the source text; every other
// language is a catalog at /locales/<code>.json. All of them read left to right.
// `locale` is the number and date format used when the reader's browser names no
// region of its own for that language.
const language = (code, name, native, locale) => Object.freeze({code, name, native, locale});
export const DEFAULT_LANGUAGE = 'en';
export const LANGUAGES = Object.freeze([
  language('en', 'English', 'English', 'en-US'),
  language('es', 'Spanish', 'Español', 'es-ES'),
  language('pt', 'Portuguese', 'Português', 'pt-BR'),
  language('fr', 'French', 'Français', 'fr-FR'),
  language('de', 'German', 'Deutsch', 'de-DE'),
  language('it', 'Italian', 'Italiano', 'it-IT'),
  language('tr', 'Turkish', 'Türkçe', 'tr-TR'),
  language('ru', 'Russian', 'Русский', 'ru-RU'),
  language('zh', 'Chinese (Simplified)', '简体中文', 'zh-CN'),
  language('ja', 'Japanese', '日本語', 'ja-JP'),
  language('ko', 'Korean', '한국어', 'ko-KR'),
  language('hi', 'Hindi', 'हिन्दी', 'hi-IN'),
  language('id', 'Indonesian', 'Bahasa Indonesia', 'id-ID'),
  language('vi', 'Vietnamese', 'Tiếng Việt', 'vi-VN'),
]);
export const LANGUAGE_CODES = Object.freeze(LANGUAGES.map(entry => entry.code));
export const languageByCode = code => LANGUAGES.find(entry => entry.code === code) || null;

// Some browsers still send the retired code for Indonesian.
const RETIRED = {in: 'id'};
const TAG = /^([A-Za-z]{2,3})(?:[-_][A-Za-z0-9]{1,8})*$/;
/** The supported language a browser tag such as "pt-PT" or "zh_TW" belongs to, or null. */
function supported(tag) {
  const match = typeof tag === 'string' && tag.length <= 35 ? TAG.exec(tag.trim()) : null;
  if (!match) return null;
  const primary = match[1].toLowerCase(), code = Object.hasOwn(RETIRED, primary) ? RETIRED[primary] : primary;
  return languageByCode(code) ? code : null;
}

/** First supported language in a navigator.languages-style list, whatever its region; English otherwise. */
export function matchLanguage(preferences) {
  const list = typeof preferences === 'string' ? [preferences] : Array.isArray(preferences) ? preferences.slice(0, 50) : [];
  for (const tag of list) { const code = supported(tag); if (code) return code; }
  return DEFAULT_LANGUAGE;
}

/**
 * The number and date format for a language. A reader whose browser names a region
 * for it (en-GB, pt-PT, es-MX) keeps that region's format; otherwise the language's
 * default. Chinese stays Simplified: a Traditional region falls back to zh-CN.
 */
export function localeFor(code, preferences = []) {
  const entry = languageByCode(code) || languageByCode(DEFAULT_LANGUAGE);
  for (const tag of Array.isArray(preferences) ? preferences.slice(0, 50) : []) {
    if (supported(tag) !== entry.code) continue;
    try {
      const locale = new Intl.Locale(tag.trim().replace(/_/g, '-'));
      if (!locale.region || (entry.code === 'zh' && locale.maximize().script !== 'Hans')) continue;
      return new Intl.Locale(entry.code, {region: locale.region}).toString();
    } catch { /* not a tag Intl understands; keep looking */ }
  }
  return entry.locale;
}

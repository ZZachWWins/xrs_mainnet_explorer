// Numbers are written the way the reader's language and region write them: where the
// digits are grouped, which mark separates the fraction, and the short words for
// thousands and millions all come from Intl for the reader's locale. The explorer's own
// code keeps one exact English text for every figure ("28,853,866.0369052"); this module
// only changes how that text is drawn. It works digit for digit, with no floating point,
// so no figure is ever rounded or changed by being shown. Text it does not recognise is
// returned exactly as it came, and data that leaves the page (CSV, copied values, links)
// never passes through here.

// English, as the explorer writes numbers itself, until the reader's locale is known.
let activeLocale = () => 'en-US';
/** Sets where the reader's locale comes from: a BCP-47 tag or a function returning one. */
export function setNumberLocale(locale) { activeLocale = typeof locale === 'function' ? locale : () => locale; }
/** The locale numbers are written in right now. Anything unusable reads as 'en-US'. */
export function numberLocale() {
  try { const value = activeLocale(); return typeof value === 'string' && value && value.length <= 35 ? value : 'en-US'; } catch { return 'en-US'; }
}

const writers = new Map(), compacts = new Map();
// How one locale writes numbers, worked out once. Null when the locale is not usable here.
function writer(locale) {
  // Anything but a locale name would make Intl fall back to the device's own locale without saying so.
  if (typeof locale !== 'string' || !locale) return null;
  if (writers.has(locale)) return writers.get(locale);
  let made = null;
  try {
    // Grouping is left to the locale: Spanish, for one, does not group a four-digit number.
    const whole = new Intl.NumberFormat(locale, {maximumFractionDigits: 0});
    const parts = new Intl.NumberFormat(locale, {useGrouping: false, minimumFractionDigits: 1, maximumFractionDigits: 1}).formatToParts(-1.5);
    const decimal = parts.find(part => part.type === 'decimal')?.value, minus = parts.find(part => part.type === 'minusSign')?.value || '-';
    // The locale's own digits, by value: most write 0-9, some do not.
    const glyphs = Array.from(new Intl.NumberFormat(locale, {useGrouping: false}).format(9876543210)).reverse();
    if (typeof decimal === 'string' && decimal && glyphs.length === 10) {
      const latin = glyphs.join('') === '0123456789';
      made = Object.freeze({whole, decimal, minus, latin,
        digits: text => latin ? text : text.replace(/\d/g, digit => glyphs[Number(digit)]),
        // Already how the explorer writes numbers itself: nothing to change.
        same: latin && decimal === '.' && minus === '-' && whole.format(1234567n) === '1,234,567' && whole.format(1234n) === '1,234'});
    }
  } catch { made = null; }
  if (writers.size > 60) writers.clear();
  writers.set(locale, made);
  return made;
}

const CANONICAL = /^([+\-−]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/;
/**
 * One number as the explorer writes it ("1,234,567.89", "0.014234", "-5", "187554") in the
 * reader's writing ("1.234.567,89", "0,014234"). Every digit is kept, including trailing
 * zeros. A number written without grouping stays without grouping. Anything that is not
 * such a number is returned unchanged. Never throws.
 */
export function localNumber(text, locale = numberLocale()) {
  if (typeof text !== 'string' || text.length > 80) return text;
  const found = CANONICAL.exec(text), made = found ? writer(locale) : null;
  if (!made || made.same) return text;
  try {
    const [, sign, integer, fraction] = found;
    const whole = integer.includes(',') ? made.whole.format(BigInt(integer.replaceAll(',', ''))) : made.digits(integer);
    // A plain hyphen becomes the locale's own minus; a typeset minus or a plus stays as written.
    return (sign === '-' ? made.minus : sign) + whole + (fraction === undefined ? '' : made.decimal + made.digits(fraction));
  } catch { return text; }
}

const SCALE = {K: 1e3, M: 1e6, B: 1e9, T: 1e12};
function compact(locale, digits) {
  const key = locale + '|' + digits;
  if (!compacts.has(key)) {
    if (compacts.size > 120) compacts.clear();
    compacts.set(key, new Intl.NumberFormat(locale, {notation: 'compact', compactDisplay: 'short', maximumFractionDigits: digits}));
  }
  return compacts.get(key);
}
// A number inside a longer text of ours: grouped ("5,157"), with a fraction ("0.30"), or
// short ("201.89M"). It must stand alone: not part of a word, an identifier, a version or
// an address such as 138.197.116.81. Whole numbers without grouping need no change.
const TOKEN = /(?<![\p{L}\p{N}_.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|\d+(?=[KMBT](?![\p{L}\p{N}])))(?:([KMBT])(?![\p{L}\p{N}])|(?![\p{L}\p{N}]|[.,]\p{N}))/gu;
/**
 * A text this explorer wrote itself ("20 XRS", "Block 189,941", "1,201–1,225 of 5,157",
 * "0.30%", "201.89M XRS") with every number in it in the reader's writing. Words, units and
 * signs are left alone. Not for text that came from the chain or from a reader.
 */
export function localText(text, locale = numberLocale()) {
  if (typeof text !== 'string' || !text || text.length > 2000 || !/\d[.,]\d|\d[KMBT]/.test(text)) return text;
  // Even where digits are written as in English (Japanese, Chinese, Korean), the short words differ.
  if (!writer(locale)) return text;
  try {
    return text.replace(TOKEN, (whole, number, short) => {
      if (!short) return localNumber(number, locale);
      // "201.89M": the locale's own short form of the same figure, to the same number of places.
      const value = Number(number.replaceAll(',', '')) * SCALE[short];
      return Number.isFinite(value) ? compact(locale, Math.min(3, (number.split('.')[1] || '').length)).format(value) : whole;
    });
  } catch { return text; }
}

/** A count or other whole number (a Number that is a safe integer, or a BigInt) in the reader's writing. */
export function localCount(value, locale = numberLocale()) {
  const whole = typeof value === 'bigint' || Number.isSafeInteger(value);
  if (!whole) return typeof value === 'number' && Number.isFinite(value) ? localNumber(String(value), locale) : '—';
  const made = writer(locale);
  try { return made ? made.whole.format(value) : value.toLocaleString('en-US'); } catch { return String(value); }
}

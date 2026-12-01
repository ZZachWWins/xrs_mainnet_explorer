// How two token names or symbols are compared to see whether one imitates the other.
// The steps, the map and the worked cases live in one shared file,
// services/history-index/token_fold.json, which the archive follows too; the browser
// cannot read that file, so the map is written out here and a test holds the two equal.

/** The confusable characters and letter pairs of token_fold.json, in its spelling. */
export const FOLD_MAP = Object.freeze({
  single: Object.freeze({
    '0': 'o', '1': 'i', 'l': 'i', '|': 'i', '5': 's',
    // Cyrillic letters that look like Latin ones.
    'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y',
    'х': 'x', 'ѕ': 's', 'і': 'i', 'ј': 'j', 'ԁ': 'd', 'һ': 'h', 'ԛ': 'q', 'ԝ': 'w',
    // Greek letters that look like Latin ones.
    'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x',
    'ω': 'w',
    // The look-alikes below follow Unicode's confusables data (UTS #39, confusables.txt) for the letters of the reserved
    // words and mark words (a c d e i n o p r s u w x) and the digits 0, 1 and 5, in every script that has them, written
    // as steps 1 and 2 leave them (lower case where the script has case); characters NFKC already turns into the Latin
    // letter (full-width, mathematical, Ⓧ, Roman numerals) need no entry. token_fold.json's single_source says the same.
    // A look-alike missing here is still told apart: a symbol with anything but A-Z and 0-9 in it always has its ID
    // beside it (idAfterSymbol in src/verified-tokens.mjs). '$' is not mapped, because "$MVMNT" is the usual way to
    // write a symbol; the copy check in src/verified-tokens.mjs tries '$' as 's' on its own.
    // Hangul fillers draw as nothing, but are letters, so step 4 would keep them (U+3164 and U+FFA0 become U+1160 in step 1).
    '\u115f': '', '\u1160': '',
    // Latin letters of other shapes: small capitals, IPA letters, the dental click, reversed and open c/o.
    'ɑ': 'a', 'ᴀ': 'a', 'ᴄ': 'c', 'ↄ': 'c', 'ɔ': 'c', 'ᴐ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ɛ': 'e', 'ɪ': 'i', 'ı': 'i',
    'ɩ': 'i', 'ǀ': 'i', 'ᴏ': 'o', 'ᴘ': 'p', 'ʀ': 'r', 'ꭇ': 'r', 'ꜱ': 's', 'ᴜ': 'u', 'ʋ': 'u', 'ᴡ': 'w', 'ɯ': 'w',
    'ꭓ': 'x', 'ꭗ': 'x', 'ɴ': 'n',
    // More Cyrillic letters that look like Latin ones.
    'ӏ': 'i', 'ꙇ': 'i', 'ѡ': 'w', 'ҽ': 'e', 'г': 'r',
    // Armenian (Ս and Տ become ս and տ in step 1).
    'ա': 'w', 'ո': 'n', 'ս': 'u', 'տ': 's', 'օ': 'o',
    // Cherokee, in the small letters step 1 turns its capitals into (Ꭰ Ꭱ Ꮢ Ꭵ Ꭺ Ꭼ Ꮃ Ꮤ Ꮪ Ꮥ Ꮯ Ꮲ Ꮮ).
    'ꭰ': 'd', 'ꭱ': 'r', 'ꮢ': 'r', 'ꭵ': 'i', 'ꭺ': 'a', 'ꭼ': 'e', 'ꮃ': 'w', 'ꮤ': 'w', 'ꮪ': 's', 'ꮥ': 's', 'ꮯ': 'c',
    'ꮲ': 'p', 'ꮮ': 'i',
    // Lisu, which has no case.
    'ꓮ': 'a', 'ꓚ': 'c', 'ꓛ': 'c', 'ꓓ': 'd', 'ꓰ': 'e', 'ꓲ': 'i', 'ꓠ': 'n', 'ꓳ': 'o', 'ꓑ': 'p', 'ꓣ': 'r', 'ꓢ': 's',
    'ꓴ': 'u', 'ꓪ': 'w', 'ꓫ': 'x',
    // Coptic, in its small letters.
    'ⲁ': 'a', 'ⲉ': 'e', 'ⲓ': 'i', 'ⲟ': 'o', 'ⲣ': 'p', 'ⲥ': 'c', 'ⲅ': 'r', 'ⲱ': 'w', 'ⲭ': 'x',
    // Canadian syllabics.
    'ᗩ': 'a', 'ᗅ': 'a', 'ᑕ': 'c', 'ᗪ': 'd', 'ᗞ': 'd', 'ᑯ': 'd', 'ᗴ': 'e', 'ᑎ': 'n', 'ᑭ': 'p', 'ᖇ': 'r', 'ᔕ': 's',
    'ᑌ': 'u', 'ᗯ': 'w', '᙭': 'x', 'ᕁ': 'x', '᙮': 'x',
    // Tifinagh, Runic, Old Italic and Tai Le.
    'ⵏ': 'i', 'ⵔ': 'o', 'ⵝ': 'x', 'ᛁ': 'i', 'ᚱ': 'r', 'ᚹ': 'p', 'ᚷ': 'x', '𐌉': 'i', '𐌏': 'o', '𐌗': 'x', 'ᥱ': 'e',
    'ᥙ': 'u',
    // Hebrew, Arabic, NKo and Ethiopic letters and digits shaped like l, i or o.
    '\u05d5': 'i', '\u05df': 'i', '\u05e1': 'o', '\u05c0': 'i', '\u0627': 'i', '\u0647': 'o', '\u06c1': 'o',
    '\u06be': 'o', '\u06d5': 'o', '\u0661': 'i', '۱': 'i', '\u0665': 'o', '۵': 'o', '\u07ca': 'i', '\u07c0': 'o',
    'ዐ': 'o',
    // Digits shaped like 0, and letters shaped like o, in the scripts of India and South-East Asia.
    '०': 'o', '০': 'o', '੦': 'o', '૦': 'o', '୦': 'o', 'ଠ': 'o', '௦': 'o', '౦': 'o', '೦': 'o', '൦': 'o', 'ഠ': 'o',
    '๐': 'o', '໐': 'o', '၀': 'o', 'ဝ': 'o',
    // CJK and Hangul.
    '丨': 'i', 'ᅵ': 'i', '〇': 'o',
    // Signs, mapped before step 4 removes them.
    '×': 'x', '⨯': 'x', '╳': 'x', '∣': 'i', '│': 'i', '❘': 'i', '⍺': 'a', '⍴': 'p', '℮': 'e', '∊': 'e',
    // Letters in circles and squares, and regional indicators, that NFKC leaves alone.
    '🅐': 'a', '🅒': 'c', '🅓': 'd', '🅔': 'e', '🅘': 'i', '🅝': 'n', '🅞': 'o', '🅟': 'p', '🅡': 'r', '🅢': 's', '🅤': 'u',
    '🅦': 'w', '🅧': 'x', '🅰': 'a', '🅲': 'c', '🅳': 'd', '🅴': 'e', '🅸': 'i', '🅽': 'n', '🅾': 'o', '🅿': 'p', '🆁': 'r',
    '🆂': 's', '🆄': 'u', '🆆': 'w', '🆇': 'x', '🇦': 'a', '🇨': 'c', '🇩': 'd', '🇪': 'e', '🇮': 'i', '🇳': 'n', '🇴': 'o',
    '🇵': 'p', '🇷': 'r', '🇸': 's', '🇺': 'u', '🇼': 'w', '🇽': 'x',
    // More of the same data: math signs (mapped before step 4 removes them), Latin letters of other shapes, Armenian,
    // Ethiopic, Georgian, Tifinagh, Lisu, syllabics, and Osage, Deseret, Warang Citi and Miao in their small letters.
    '∪': 'u', '⋃': 'u', 'ሀ': 'u', 'ꭎ': 'u', 'ꭒ': 'u', 'ꞟ': 'u', '𐓶': 'u', '𖽂': 'u', '𑣘': 'u', 'ᴦ': 'r', 'ꭈ': 'r',
    '𐓜': 'r', '𖼵': 'r', 'ᕽ': 'x', '⤫': 'x', '⤬': 'x', '𐌢': 'x', '𐊴': 'x', '𐊖': 's', '𖼺': 's', '𐑈': 's', 'ᴑ': 'o',
    'ჿ': 'o', '𐐬': 'o', '𐓪': 'o', 'ꬲ': 'e', 'ⴹ': 'e', '𐐽': 'c', '𐔜': 'c', '🝌': 'c', 'ꓒ': 'd', 'ռ': 'n', '⍳': 'i',
    '⍵': 'w'
  }),
  sequences: Object.freeze([Object.freeze(['rn', 'm']), Object.freeze(['vv', 'w'])]),
});

const SINGLE = new Map(Object.entries(FOLD_MAP.single));

/**
 * The folded form of a name or symbol: "хUSDC" (Cyrillic х), "xU5DC" and " x usdc " all give "xusdc".
 * Anything that is not text gives "". Fixed words are compared only after folding them too.
 */
export function fold(text) {
  if (typeof text !== 'string') return '';
  // 1. NFKC, then lower case.
  let out = text.normalize('NFKC').toLowerCase();
  // 2. NFD, then every combining mark removed.
  out = out.normalize('NFD').replace(/\p{M}/gu, '');
  // 3. Each confusable character replaced by its one letter.
  out = Array.from(out, char => SINGLE.get(char) ?? char).join('');
  // 4. Only letters and digits kept.
  out = out.replace(/[^\p{L}\p{N}]/gu, '');
  // 5. Each letter pair replaced, in order, everywhere it occurs.
  for (const [from, to] of FOLD_MAP.sequences) out = out.split(from).join(to);
  return out;
}

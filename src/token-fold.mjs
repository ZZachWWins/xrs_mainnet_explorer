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

// React pieces for money.mjs: an estimated value that repaints itself when the
// reader picks another currency or a newer price arrives. The app passes its own
// React. Everything is rendered as text; nothing here builds markup from data.
import {localText} from './numbers.mjs';

const made = new WeakMap();
// Raw-unit decimals of the two tokens a pool price can be quoted in (as in token-value.mjs).
const VIA_DECIMALS = {xrs_native: 9n, xeris_usdc: 6n};

/**
 * Why a token has no price, in the words the page shows (1.3), keyed by the reason
 * token-value.mjs pickPricePool() gives. "No price found." is the answer whenever the
 * list of pools was not complete, or a pool in a complete one could not be judged, so it
 * never claims that none exists.
 */
export const NO_PRICE_TEXT = Object.freeze({
  'no-pool': 'No price. It is not traded in a pool with XRS or xUSDC.',
  'not-found': 'No price found.',
  'too-small': 'No price. Its pool is too small to give one.',
  'closed': 'No price. Its pool is closed.',
});
/** The title of "No price found.": the reason it does not say "No price." */
export const SOME_POOLS_CHECKED = 'Only some pools were checked.';

/**
 * Returns {useMoney, Fiat, XrsWithFiat, NoPrice}. Asking again with the same React and
 * money returns the same components, so calling this from a render path cannot
 * remount every value or pile up subscriptions.
 */
export function createMoneyViews(React, money) {
  let perReact = made.get(money);
  if (!perReact) made.set(money, perReact = new WeakMap());
  if (perReact.has(React)) return perReact.get(React);
  const h = React.createElement, mounted = new Set();
  let version = 0;
  // One subscription feeds every value on the page. The version lets a component
  // that rendered just before a change catch up as soon as it starts listening.
  money.subscribe(() => {
    version++;
    // A value unmounted by an earlier update in the same round is left alone.
    for (const update of [...mounted]) { if (mounted.has(update)) try { update(); } catch { /* one value never blocks the rest */ } }
  });

  /** Re-renders the calling component whenever the currency, price or rates change. */
  function useMoney() {
    const [, setSeen] = React.useState(version), rendered = version;
    React.useEffect(() => {
      const update = () => setSeen(version);
      mounted.add(update);
      if (rendered !== version) update();
      return () => { mounted.delete(update); };
    }, []);
    return money;
  }

  /**
   * The estimated value of a raw XRS amount (`raw`), or of an amount already in
   * xUSDC raw units (`usdMicros`). Renders `fallback` while no estimate exists.
   * With `via` ({pool, quote} from token-value.mjs) the value came through a token's
   * pool: `ratio` ({n, d}) is an exact figure in whole units of the pool's quote token,
   * or `raw` an amount in its raw units; the title then names that pool. With `parts` ({xrsRaw, usdMicros}) the
   * value adds up several holdings (money.fromParts), and the title says each token's pool was used.
   */
  function Fiat({raw, usdMicros, compact = false, className = '', prefix = '', fallback = null, decimals, via, ratio, minSignificant, parts} = {}) {
    const source = useMoney();
    let value = null;
    try {
      if (parts != null) value = typeof source.fromParts === 'function' ? source.fromParts(parts, {compact}) : null;
      else if (via != null) {
        const scale = VIA_DECIMALS[via?.quote];
        value = !scale ? null : ratio != null ? source.fromRatio(ratio.n, ratio.d, {via, compact, minSignificant})
          : source.fromRatio(typeof raw === 'number' ? String(raw) : raw, 10n ** scale, {via, compact, minSignificant});
      } else value = usdMicros != null ? source.fromUsdMicros(usdMicros, {compact, decimals}) : source.value(raw, {compact});
    } catch { /* shown as unavailable */ }
    if (!value || typeof value.text !== 'string') return fallback;
    const lead = typeof prefix === 'string' ? prefix : '';
    // "<$0.01" already says the figure is not exact; "≈ <$0.01" would only be noise.
    const text = (value.text.startsWith('<') && lead.trim() === '≈' ? '' : lead) + value.text;
    return h('span', {className: typeof className === 'string' && className ? 'fiat ' + className : 'fiat', title: value.title,
      'data-currency': value.code, ...(value.stale ? {'data-stale': 'true'} : {})}, text);
  }

  /** An XRS amount with its estimated value after it (or under it, where space is short). */
  function XrsWithFiat({raw, text, className = ''} = {}) {
    return h('span', {className: typeof className === 'string' && className ? 'xrs-with-fiat ' + className : 'xrs-with-fiat'},
      h('span', {className: 'xrs-amount'}, typeof text === 'string' ? localText(text) : text), ' ', h(Fiat, {raw, className: 'fiat-secondary'}));
  }

  /**
   * "No price found." and its kin, for the answer pickPricePool() gave: pass its `reason` and its
   * `complete`. "No price found." carries "Only some pools were checked." in its title only when the
   * list was not complete; from a complete list (a pool that could not be measured or read) that
   * would be untrue. Renders nothing for an unknown reason.
   */
  function NoPrice({reason, complete, className = ''} = {}) {
    const words = Object.hasOwn(NO_PRICE_TEXT, reason) ? NO_PRICE_TEXT[reason] : null;
    if (!words) return null;
    return h('span', {className: typeof className === 'string' && className ? 'no-price ' + className : 'no-price',
      ...(reason === 'not-found' && complete !== true ? {title: SOME_POOLS_CHECKED} : {})}, words);
  }

  const views = Object.freeze({useMoney, Fiat, XrsWithFiat, NoPrice});
  perReact.set(React, views);
  return views;
}

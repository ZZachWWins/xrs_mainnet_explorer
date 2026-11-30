// React pieces for money.mjs: an estimated value that repaints itself when the
// reader picks another currency or a newer price arrives. The app passes its own
// React. Everything is rendered as text; nothing here builds markup from data.
import {localText} from './numbers.mjs';

const made = new WeakMap();

/**
 * Returns {useMoney, Fiat, XrsWithFiat}. Asking again with the same React and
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
   */
  function Fiat({raw, usdMicros, compact = false, className = '', prefix = '', fallback = null, decimals} = {}) {
    const source = useMoney();
    let value = null;
    try { value = usdMicros != null ? source.fromUsdMicros(usdMicros, {compact, decimals}) : source.value(raw, {compact}); }
    catch { /* shown as unavailable */ }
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

  const views = Object.freeze({useMoney, Fiat, XrsWithFiat});
  perReact.set(React, views);
  return views;
}

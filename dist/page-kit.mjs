// The parts every page shares, so a visitor finds the same things in the same place on each one:
// the heading of a list page, the heading of one record's page, and the button that copies an
// identifier. A page module builds its own body under these.
import {shortIdentifier} from './activity.mjs';

// One stroke icon for each kind of record, drawn on a 24 × 24 grid.
const ICONS = Object.freeze({
  wallet: 'M3 7.5A2.5 2.5 0 0 1 5.5 5H18v3M3 7.5V17a2 2 0 0 0 2 2h14a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H5.5A2.5 2.5 0 0 1 3 7.5ZM16 13.5h1.5',
  block: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3ZM4 7.5l8 4.5 8-4.5M12 12v9',
  transaction: 'M6 7h12M15 4l3 3-3 3M18 17H6M9 14l-3 3 3 3',
  token: 'M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9L12 3ZM9 12h6M12 9v6',
  pool: 'M3 9c2 0 2-1.5 4.5-1.5S10 9 12 9s2-1.5 4.5-1.5S19 9 21 9M3 15c2 0 2-1.5 4.5-1.5S10 15 12 15s2-1.5 4.5-1.5S19 15 21 15',
  contract: 'M7 3h7l4 4v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM14 3v4h4M10 12l-2 2 2 2M14 12l2 2-2 2',
  validator: 'M12 3L5 6v5.5c0 4.2 2.9 7.6 7 9.5 4.1-1.9 7-5.3 7-9.5V6l-7-3ZM9 12l2.2 2.2L15.3 10',
});
const BACK = 'M19 12H5M11 6l-6 6 6 6', COPY = 'M15 9V6a1 1 0 0 0-1-1H6a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h3';
/** The kinds of record a RecordHeader can draw an icon for. */
export const RECORD_ICONS = Object.freeze(Object.keys(ICONS));
/** Every fixed English string this module can show, for the page translator's catalog. */
export const PAGE_KIT_TEXT = Object.freeze(['Copy', 'Copied', 'Copy failed. Try again.']);

/**
 * `tools`: {Link, kit, setTimeout, clipboard}. `Link` is the router's own; `kit` is the experience
 * kit (its Term draws the explanation bubble beside a heading); the last two are for tests.
 */
export function createPageKit(React, {Link = 'a', kit = null, setTimeout: later = globalThis.setTimeout, clipboard = () => globalThis.navigator?.clipboard} = {}) {
  const h = React.createElement;
  const stroke = (d, size = 20) => h('svg', {viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.75,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false'}, h('path', {d}));

  /**
   * Copies one identifier. `label` names what is copied ("Copy address"); the button says
   * "Copied" or that it failed for a moment, to a screen reader too.
   */
  function CopyButton({value, label = 'Copy'}) {
    const [state, setState] = React.useState('idle');
    const copy = async () => {
      try {
        const board = clipboard();
        if (!board?.writeText) throw new Error('Clipboard unavailable');
        await board.writeText(String(value));
        setState('copied'); later(() => setState('idle'), 1800);
      } catch { setState('error'); later(() => setState('idle'), 2200); }
    };
    const feedback = state === 'copied' ? 'Copied' : state === 'error' ? 'Copy failed. Try again.' : label;
    return h('button', {type: 'button', className: 'history-copy page-copy' + (state === 'copied' ? ' is-copied' : ''), onClick: copy,
      'aria-label': `${feedback} ${shortIdentifier(value)}`, title: feedback},
      h('svg', {viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false'}, h('rect', {x: '9', y: '9', width: '10', height: '10', rx: '1'}), h('path', {d: COPY})),
      h('span', {className: 'history-copy-label', 'aria-live': 'polite'}, state === 'idle' ? '' : feedback));
  }

  /**
   * The top of a list page: the heading (the same word as its tab in the menu), an optional
   * explanation bubble beside it (`hint`, a glossary id), one plain sentence, and anything
   * the page puts on the heading's right (`aside`, such as "Updated 5 secs ago").
   */
  function PageHeader({title, hint = null, lede = null, aside = null}) {
    const Term = kit?.Term;
    return h('header', {className: 'page-head'},
      h('div', {className: 'page-head-text'},
        h('h1', {className: 'page-title'}, hint && typeof Term === 'function' ? h(Term, {id: hint}, title) : title),
        lede ? h('p', {className: 'page-lede'}, lede) : null),
      aside ? h('div', {className: 'page-head-aside'}, aside) : null);
  }

  /**
   * The top of one record's page. `back`: {to, label} — the list it belongs to ("Back to
   * Blocks"). `icon`: one of RECORD_ICONS. `title` names the record in words ("Block 186,363").
   * `id` is its full identifier, shown in full with a copy button (`copyLabel`). `tag` is
   * anything shown beside the identifier, such as a name tag.
   */
  function RecordHeader({back = null, icon = null, art = null, title, id = null, copyLabel = 'Copy', tag = null, aside = null}) {
    return h('header', {className: 'record-head'},
      back?.to ? h(Link, {to: back.to, className: 'record-back'}, stroke(BACK, 16), h('span', null, back.label)) : null,
      h('div', {className: 'record-head-main'},
        art ? h('div', {className: 'record-tile has-art', 'aria-hidden': 'true'}, art) :
        Object.hasOwn(ICONS, icon) ? h('div', {className: 'record-tile', 'aria-hidden': 'true'}, stroke(ICONS[icon], 28)) : null,
        h('div', {className: 'record-head-text'},
          h('h1', {className: 'record-title'}, title),
          id ? h('div', {className: 'record-identity'},
            h('span', {className: 'record-id', translate: 'no'}, String(id)), h(CopyButton, {value: id, label: copyLabel}), tag) : tag),
        aside ? h('div', {className: 'record-head-aside'}, aside) : null));
  }

  return Object.freeze({PageHeader, RecordHeader, CopyButton});
}

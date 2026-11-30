// The validators list and one validator: the figures worked out from a telemetry snapshot shaped
// like the chain today, both pages in their loading, failed and ready states, an address that is
// not a validator, the daily chart with and without the archive's summary, the store's lifecycle,
// and the page's wording and styles. A small React stand-in renders the whole tree; the telemetry
// module is a fake handed to the page through importModule.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createValidatorViews, validatorRows, blocksBy, dailyBlocks, sharePercent, wholeXrs, isAddress, shortAddress, dayLabel,
  VALIDATOR_TEXT, WINDOW, LATEST_ROWS} from '../src/validator-views.mjs';
import {createCharts} from '../src/charts.mjs';
import {fallbackKit} from '../src/experience.mjs';

const T0 = Date.UTC(2026, 10, 30, 17, 0, 0);
const A = '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL', B = '86TZWQYSiRkccYEAWfU2zbTvwcDouRFFWJ4TLkuYmkB1', C = '6Y4eJNvkhNoRgxYNEw93TtNvWYHKp3jvomzfVwsby6XH';
const WALLET = '8TfDYQe6ceubMs8yFK4gKCJcLM8uYYsrUrBUzxgAr8Tj';

// ---- A small React: function and class components, hooks per instance, error boundaries.
function createReact() {
  const stores = new Map(), effects = [], cleanups = [];
  let current = null;
  const React = {
    Fragment: 'fragment',
    Component: class { constructor(props) { this.props = props; this.state = {}; } },
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(child => child !== false && child != null && child !== true);
      return {type, props: {...(props || {}), children: flat.length === 1 ? flat[0] : flat}};
    },
    useState(initial) {
      const store = current, index = store.at++;
      if (!(index in store.slots)) store.slots[index] = typeof initial === 'function' ? initial() : initial;
      return [store.slots[index], value => { store.slots[index] = typeof value === 'function' ? value(store.slots[index]) : value; }];
    },
    useRef(initial) { const store = current, index = store.at++; return store.slots[index] ??= {current: initial}; },
    useEffect(fn, deps) {
      const store = current, index = store.at++, old = store.slots[index];
      if (!old || !deps || deps.some((value, at) => value !== old.deps[at])) {
        if (old?.cleanup) old.cleanup();
        const slot = {deps: deps || []};
        store.slots[index] = slot;
        effects.push(() => { const cleanup = fn(); if (typeof cleanup === 'function') { slot.cleanup = cleanup; cleanups.push(cleanup); } });
      }
    },
  };
  const kids = value => value === undefined ? [] : Array.isArray(value) ? value : [value];
  function render(node, path = 'r') {
    if (node == null || node === false || node === true) return null;
    if (Array.isArray(node)) return node.map((child, index) => render(child, path + '.' + index));
    if (typeof node !== 'object') return String(node);
    const {type, props} = node;
    if (typeof type === 'function') {
      const key = path + ':' + (type.name || 'anonymous');
      if (!stores.has(key)) stores.set(key, {slots: [], at: 0});
      const store = stores.get(key), previous = current;
      store.at = 0; current = store;
      let out;
      try { out = type(props); } finally { current = previous; }
      return render(out, key);
    }
    return {type, props, children: kids(props.children).map((child, index) => render(child, path + '/' + index)).flat().filter(child => child !== null)};
  }
  return {React, render(element) {
    const tree = render(element);
    while (effects.length) effects.shift()();
    return tree;
  }, unmount() { while (cleanups.length) { const cleanup = cleanups.pop(); try { cleanup(); } catch { /* gone */ } } }};
}
const all = (tree, test) => !tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(child => all(child, test))
  : [...(test(tree) ? [tree] : []), ...(tree.children || []).flatMap(child => all(child, test))];
const cls = name => node => typeof node.props?.className === 'string' && node.props.className.split(' ').includes(name);
const text = tree => tree == null ? '' : typeof tree === 'string' ? tree : Array.isArray(tree) ? tree.map(text).join('') : (tree.children || []).map(text).join('');
const words = tree => text(tree).replace(/\s+/g, ' ').trim();
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

// ---- A snapshot shaped like the chain today: three validators, 1,000 newest blocks, none of them by A.
function snapshot({status = 'ready', window = 1000, list = null} = {}) {
  const blocks = [];
  for (let index = 0; index < window; index++)
    blocks.push({slot: 191_000 + index, hash: 'h' + index, proposer: index % 3 ? C : B, txCount: index === window - 1 ? 2 : 0, time: T0 - (window - index) * 3000, seconds: 3, skipped: 0});
  const feed = {status, updatedAt: status === 'ready' ? T0 - 12_000 : null, staleSince: null, retryAt: null};
  const rows = list ?? (status === 'ready' ? [
    {address: A, stake: '1000000000000', stakeShare: 1 / 3, blocksProposed: 63514, windowBlocks: 0, windowShare: 0, producing: false},
    {address: B, stake: '1000000000000', stakeShare: 1 / 3, blocksProposed: 64284, windowBlocks: blocks.filter(b => b.proposer === B).length, windowShare: 0.33, producing: true},
    {address: C, stake: '1000000000000', stakeShare: 1 / 3, blocksProposed: 64671, windowBlocks: blocks.filter(b => b.proposer === C).length, windowShare: 0.67, producing: true},
  ] : []);
  return {running: true, range: 1000, blocks: {...feed, window: blocks.length, held: blocks.length, loadingOlder: false, latest: blocks.at(-1) || null, list: blocks},
    validators: {...feed, registered: rows.length, producing: 2, list: rows, otherProducers: []}};
}
function fakeTelemetry(view) {
  const made = [];
  const module = {createTelemetry(options) {
    const listeners = new Set();
    const store = {options, started: 0, stopped: 0, current: view,
      start() { store.started++; }, stop() { store.stopped++; },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, snapshot: () => store.current,
      push(next) { store.current = next; for (const fn of listeners) fn(next); }};
    made.push(store);
    return store;
  }};
  return {module, made};
}
function page({view = snapshot(), route = 'validators', address = B, network = 'mainnet', history = null, importModule = null, kit = {}} = {}) {
  const {React, render, unmount} = createReact();
  const telemetry = fakeTelemetry(view), imports = [];
  const Link = function Link({to, children, ...rest}) { return React.createElement('a', {href: to, ...rest}, children); };
  const K = {...fallbackKit(), Term: function Term({id, children}) { return React.createElement('span', {'data-term': id}, children); },
    Fiat: function Fiat({raw}) { return React.createElement('span', {className: 'fiat'}, '$' + raw); },
    labels: {label: value => [A, B, C].includes(value) ? {name: value === C ? 'Validator · Alpha' : 'Validator', kind: 'validator'} : null},
    NameTag: function NameTag({address: value}) { return React.createElement('span', {className: 'name-tag'}, value === C ? 'Validator · Alpha' : 'Validator'); }, ...kit};
  const charts = createCharts(React, {offsetMs: () => 0, timeZone: 'UTC', now: () => T0, ResizeObserver: null});
  const Route = createValidatorViews(React, {Link, useParams: () => ({address}), useNavigate: () => null, api: {}, history, kit: K, network, charts,
    now: () => T0, setInterval: () => 1, clearInterval: () => {}, matchMedia: () => ({matches: false}),
    importModule: importModule || (specifier => { imports.push(specifier); return Promise.resolve(telemetry.module); })});
  const draw = () => render(React.createElement(Route, {view: route === 'validator' ? 'validator' : 'validators', Fallback: null}));
  return {draw, telemetry, imports, unmount};
}
async function ready(options) {
  const view = page(options);
  view.draw();
  await flush(); await flush();
  return {...view, tree: view.draw()};
}
const terms = tree => all(tree, node => node.props?.['data-term']).map(node => node.props['data-term']);

// ---- Figures -----------------------------------------------------------------------

test('rows are ordered by stake, then lifetime blocks, with exact totals and each lifetime share', () => {
  const made = validatorRows(snapshot());
  assert.deepEqual(made.rows.map(row => row.address), [C, B, A]);
  assert.equal(made.totals.validators, 3);
  assert.equal(made.totals.stake, '3000000000000');
  assert.equal(made.totals.lifetime, 63514 + 64284 + 64671);
  assert.ok(Math.abs(made.rows[2].lifetimeShare - 63514 / 192469) < 1e-12);
  assert.equal(made.rows[2].latest, null, 'A made none of the newest blocks');
  assert.equal(made.rows[0].latest.slot, 191_998);
  assert.equal(made.window, 1000);
  // A stake larger than a float can hold is still added exactly.
  const big = validatorRows({validators: {list: [{address: A, stake: '123456789012345678901', blocksProposed: 1}, {address: B, stake: '1', blocksProposed: null}]}});
  assert.equal(big.totals.stake, '123456789012345678902');
  assert.equal(big.totals.lifetime, null, 'a share of all blocks needs every count');
  assert.equal(big.rows[0].lifetimeShare, null);
  assert.deepEqual(validatorRows(null).rows, []);
});

test('helpers: blocks by one validator, shares, whole XRS, addresses, UTC days', () => {
  const mine = blocksBy(snapshot(), B);
  assert.ok(mine.length > 300 && mine.every(block => block.proposer === B));
  assert.ok(mine[0].slot > mine[1].slot, 'newest first');
  assert.equal(sharePercent(1 / 3, 'en-US'), '33.3%');
  assert.equal(sharePercent(0.33, 'en-US'), '33.0%', 'one decimal place always, so shares line up');
  assert.equal(sharePercent(0.336, 'de-DE'), '33,6 %');
  assert.equal(wholeXrs('1000000000000', 'en-US'), '1,000');
  assert.equal(wholeXrs('12.5'), null);
  assert.ok(isAddress(A) && !isAddress('notreal') && !isAddress('0OIl' + A.slice(4)));
  assert.equal(shortAddress(A), '4p897n…4vnLoL');
  assert.equal(dayLabel('2026-11-29', 'en-US'), 'Nov 29');
});

test('the daily summary gives one validator’s blocks per UTC day, or null when it cannot', () => {
  const answer = {data: {days: [
    {day: '2026-11-28', blocks: 28800, proposers: {[A]: 9600, [B]: 9600, [C]: 9600}, finished: true},
    {day: '2026-11-29', blocks: 28800, proposers: {[B]: 14400, [C]: 14400}, finished: true},
    {day: '2026-11-30', blocks: 5000, proposers: {[B]: 2500, [C]: 2500}, finished: false}]}};
  assert.deepEqual(dailyBlocks(answer, A), [{date: '2026-11-28', blocks: 9600, finished: true}, {date: '2026-11-29', blocks: 0, finished: true},
    {date: '2026-11-30', blocks: 0, finished: false}]);
  assert.equal(dailyBlocks(answer, B, {shown: 2}).length, 2);
  assert.equal(dailyBlocks(null, A), null);
  assert.equal(dailyBlocks({data: {days: []}}, A), null);
  assert.equal(dailyBlocks({data: {days: [{day: 'x', proposers: {}}]}}, A), null);
  assert.equal(dailyBlocks({data: {days: [{day: '2026-11-28', proposers: {[A]: -1}}]}}, A), null);
});

// ---- The list ------------------------------------------------------------------------

test('the list: the shared heading, three figure boxes, and a table with no status column', async () => {
  const {tree, telemetry, imports, unmount} = await ready();
  assert.deepEqual(imports, ['./telemetry.mjs']);
  const store = telemetry.made[0];
  assert.equal(store.options.range, WINDOW);
  assert.equal(store.options.history, null, 'the daily archive walk is the Network page’s, not this one’s');
  assert.equal(store.started, 1);
  const main = all(tree, node => node.type === 'main')[0];
  assert.equal(main.props.className, 'history-view validators-view');
  assert.equal(words(all(tree, node => node.type === 'h1')[0]), 'Validators');
  assert.equal(words(all(tree, cls('page-lede'))[0]), 'Every validator on Xeris, the XRS it has staked and the blocks it has produced.');
  assert.equal(all(tree, cls('record-back')).length, 0, 'a list page has no back link');
  assert.equal(words(all(tree, cls('validators-fresh'))[0]), 'Updated 12 secs ago');
  assert.deepEqual(all(tree, cls('validators-stat')).map(words), ['Validators3', 'Total staked3,000 XRS$3000000000000',
    'Lifetime blocks proposed192,469On Xeris Mainnet Beta']);
  const heads = all(all(tree, node => node.type === 'thead')[0], node => node.type === 'th').map(words);
  assert.deepEqual(heads, ['Validator', 'Staked', 'Share of stake', 'Lifetime blocks proposed', 'Latest block']);
  const body = all(tree, node => node.type === 'tbody')[0];
  const rows = all(body, node => node.type === 'tr');
  assert.equal(rows.length, 3);
  assert.deepEqual(all(rows[0], node => node.type === 'a').map(node => node.props.href), ['/validator/' + C, '/block/191998']);
  assert.match(words(rows[0]), /Validator · Alpha/, 'a real name is shown beside the address');
  assert.equal(all(rows[1], cls('name-tag')).length, 0, 'the plain Validator tag would only repeat the page');
  assert.match(words(rows[2]), /^4p897n.*4p897n…4vnLoL/);
  assert.match(words(rows[2]), /1,000 XRS\$1000000000000/);
  assert.match(words(rows[2]), /63,51433\.0% of all blocks/);
  assert.match(words(rows[2]), /None in the last 1,000 blocks$/);
  assert.match(words(rows[0]), /just now|secs ago/);
  for (const cell of all(body, node => node.type === 'td')) assert.ok(cell.props['data-label'], 'every cell names itself for the phone cards');
  assert.doesNotMatch(words(tree), /Stake recorded|Status|uptime|missed|reward/i);
  // The page title's bubble, two on the table's headings, two on the first phone card, and two in the figure boxes.
  assert.deepEqual(terms(tree), ['validator', 'total-staked', 'blocks-proposed', 'stake-share', 'blocks-proposed', 'stake-share', 'blocks-proposed']);
  unmount();
  assert.equal(store.stopped, 1, 'the store stops when the page is left');
});

test('the list waits calmly, and a failure offers to try again with a fresh store', async () => {
  const loading = page({view: snapshot({status: 'loading'})});
  loading.draw(); await flush();
  const tree = loading.draw();
  assert.equal(words(all(tree, cls('view-loading'))[0]), 'Loading…');
  assert.equal(all(tree, node => node.type === 'table').length, 0);

  const failed = await ready({view: snapshot({status: 'unavailable'})});
  const alert = all(failed.tree, cls('history-state'))[0];
  assert.equal(alert.props.role, 'alert');
  assert.deepEqual(alert.children.map(words), ['Validators could not be loaded', 'The network could not be reached.', 'Try again']);
  all(alert, node => node.type === 'button')[0].props.onClick();
  failed.draw(); await flush(); await flush(); failed.draw();
  assert.equal(failed.telemetry.made.length, 2);
  assert.equal(failed.telemetry.made[0].stopped, 1);

  const broken = page({importModule: () => Promise.reject(new Error('offline'))});
  broken.draw(); await flush(); await flush();
  assert.match(words(broken.draw()), /Validators could not be loaded/);
});

// ---- One validator ---------------------------------------------------------------------

test('one validator: the record heading, six figures, its blocks as marks and its latest blocks', async () => {
  const {tree, unmount, telemetry} = await ready({route: 'validator', address: B});
  assert.equal(telemetry.made.length, 1);
  const back = all(tree, cls('record-back'))[0];
  assert.equal(back.props.href, '/validators');
  assert.equal(words(back), 'Back to Validators');
  assert.equal(words(all(tree, cls('record-title'))[0]), 'Validator');
  assert.equal(words(all(tree, cls('record-id'))[0]), B);
  assert.equal(all(tree, cls('record-tile')).length, 1);
  assert.equal(all(tree, cls('validators-wallet'))[0].props.href, '/account/' + B);
  const figures = all(tree, cls('validators-stat')).map(words);
  assert.equal(figures.length, 6);
  assert.equal(figures[0], 'Staked1,000 XRS$1000000000000');
  assert.equal(figures[1], 'Share of stake33.3%');
  assert.match(figures[2], /^Latest block.*Block 191,999$/);
  assert.equal(figures[3], 'Lifetime blocks proposed64,284On Xeris Mainnet Beta');
  assert.equal(figures[4], 'Share of all blocks33.4%Of 192,469 blocks produced by all validators');
  assert.equal(figures[5], 'Recent blocks334Of the newest 1,000 blocks');
  const chart = all(tree, cls('validators-chart'))[0];
  assert.match(words(chart), /^Blocks it producedIt produced 334 of the newest 1,000 blocks\. Each mark is a block it produced\. Select a mark to open its block\./);
  assert.equal(all(chart, cls('chart-tick-mark')).length > 0, true);
  assert.equal(all(chart, node => node.type === 'circle').length, 0, 'no chart draws a round dot');
  const latest = all(tree, cls('validators-blocks'))[0];
  assert.equal(all(all(latest, node => node.type === 'tbody')[0], node => node.type === 'tr').length, LATEST_ROWS);
  assert.deepEqual(all(latest, node => node.type === 'th').map(words), ['Block', 'Time', 'Transactions']);
  assert.equal(all(tree, node => words(node) === 'Blocks per day' && node.type === 'h2').length, 0, 'no daily summary, no chart');
  assert.doesNotMatch(words(tree), /uptime|missed|reward|Status/i);
  unmount();
});

test('a validator with no recent blocks says so plainly', async () => {
  const {tree} = await ready({route: 'validator', address: A});
  const figures = all(tree, cls('validators-stat')).map(words);
  assert.equal(figures[2], 'Latest blockNoneNone in the last 1,000 blocks');
  assert.match(words(all(tree, cls('validators-chart'))[0]), /It produced none of the newest 1,000 blocks\./);
  assert.equal(all(tree, cls('validators-blocks')).length, 0);
});

test('an address that is not a validator gets a calm state with the way to its wallet page', async () => {
  const {tree} = await ready({route: 'validator', address: WALLET});
  const state = all(tree, cls('validators-absent'))[0];
  assert.equal(state.props.role, 'status');
  assert.match(words(state), /^Not a validator/);
  assert.match(words(state), /This address is not one of the validators on this network\./);
  assert.deepEqual(all(state, node => node.type === 'a').map(node => node.props.href), ['/account/' + WALLET, '/validators']);
  assert.equal(all(tree, cls('validators-stat')).length, 0);
  assert.equal(words(all(tree, cls('record-title'))[0]), 'Address', 'it is not called a validator');
  // Not an address at all: no wallet link, and nothing is read.
  const odd = page({route: 'validator', address: 'hello'});
  odd.draw(); await flush();
  const shown = odd.draw();
  assert.equal(odd.telemetry.made.length, 0);
  assert.match(words(shown), /This is not a Xeris address\./);
  assert.equal(words(all(shown, cls('record-title'))[0]), 'Not a validator', 'a text that is not an address is not called an address');
  assert.equal(all(shown, node => node.type === 'h2').length, 0, 'the title is not repeated below it');
  assert.equal(all(shown, cls('record-id')).length, 0);
  assert.deepEqual(all(all(shown, cls('validators-absent'))[0], node => node.type === 'a').map(node => node.props.href), ['/validators']);
});

test('Blocks per day appears only when the archive serves its daily summary', async () => {
  const answer = {generation: 1, coverage: {}, data: {complete_through_slot: 1, undated: {blocks: 0, transactions: 0}, days: [
    {day: '2026-11-29', first_slot: 1, last_slot: 100, blocks: 100, proposers: {[B]: 40, [C]: 60}, transactions: {}, finished: true},
    {day: '2026-11-30', first_slot: 101, last_slot: 150, blocks: 50, proposers: {[B]: 20, [C]: 30}, transactions: {}, finished: false}]}};
  let asked = 0;
  const served = await ready({route: 'validator', address: B, history: {daily: async () => { asked++; return answer; }}});
  assert.equal(asked, 1);
  const frame = all(served.tree, cls('validators-chart'))[1];
  assert.match(words(frame), /^Blocks per day60 blocks over the last 2 days, counted by UTC day\. The last day is still being counted\./);
  assert.equal(all(frame, cls('chart-bars')).length, 1);
  // Not served yet (null), failing, missing, or on Testnet: the chart is left out entirely.
  for (const history of [{daily: async () => null}, {daily: async () => { throw new Error('down'); }}, {}]) {
    const {tree} = await ready({route: 'validator', address: B, history});
    assert.equal(all(tree, cls('validators-chart')).length, 1);
  }
  const testnet = await ready({route: 'validator', address: B, network: 'testnet', history: {daily: async () => answer}});
  assert.equal(all(testnet.tree, cls('validators-chart')).length, 1);
  assert.equal(all(testnet.tree, cls('fiat')).length, 0, 'no worth is shown on Testnet');
  assert.match(words(testnet.tree), /On Xeris Testnet/);
});

test('when only the newest blocks could not be read, those parts offer to try again instead of loading forever', async () => {
  const refused = () => { const view = snapshot(); view.blocks = {...view.blocks, status: 'unavailable', updatedAt: null, window: 0, held: 0, latest: null, list: []}; return view; };
  const record = await ready({route: 'validator', address: B, view: refused()});
  assert.doesNotMatch(words(record.tree), /Loading…/);
  assert.equal(all(record.tree, cls('validators-chart')).length, 0);
  const alert = all(record.tree, cls('validators-blocks-failed'))[0];
  assert.equal(alert.props.role, 'alert');
  assert.deepEqual(alert.children.map(words), ['Blocks could not be loaded', 'The network could not be reached.', 'Try again']);
  const figures = all(record.tree, cls('validators-stat')).map(words);
  assert.equal(figures.length, 6, 'the validator’s own figures still show');
  assert.equal(figures[0], 'Staked1,000 XRS$1000000000000');
  all(alert, node => node.type === 'button')[0].props.onClick();
  record.draw(); await flush(); await flush(); record.draw();
  assert.equal(record.telemetry.made.length, 2, 'Try again starts a fresh store');

  const list = await ready({view: refused()});
  assert.doesNotMatch(words(list.tree), /Loading…/);
  assert.equal(all(list.tree, node => node.type === 'tbody').length, 1, 'the table still shows');
  assert.equal(all(list.tree, cls('validators-blocks-failed')).length, 1, 'one notice, not one per row');
  // Still being read: the cells wait calmly.
  const pending = snapshot(); pending.blocks = {...pending.blocks, status: 'loading', list: []};
  const waiting = await ready({view: pending});
  assert.equal(all(waiting.tree, cls('validators-blocks-failed')).length, 0);
  assert.match(words(waiting.tree), /Loading…/);
});

// ---- Wording and styles --------------------------------------------------------------

test('wording is plain, sentence case and names things the way the rest of the site does', () => {
  for (const phrase of VALIDATOR_TEXT) {
    assert.doesNotMatch(phrase, /^[A-Z ]{4,}$/, 'no shouting capitals');
    assert.doesNotMatch(phrase, /read-only|disclaimer|financial advice|uptime|missed|Proposer|Stake recorded/i);
  }
  const source = readFileSync(new URL('../src/validator-views.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bdocument\.|globalThis\.(?:window|document|localStorage)|\blocalStorage\b/, 'no globals');
  assert.doesNotMatch(source, /innerHTML/);
});

test('the validators styles use the design tokens, the three corners and no stripe or round shape', () => {
  const css = readFileSync(new URL('../src/styles/85-validators.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|text-transform:uppercase/i);
  for (const [, corner] of css.matchAll(/border(?:-[a-z]+){0,2}-radius:([^;}]+)/g))
    assert.match(corner.trim(), /^var\(--x-radius(?:-small|-card)?(?:,\d+px)?\)$/);
  assert.doesNotMatch(css, /border-(?:left|right|inline-start|inline-end):\s*[2-9]/);
  assert.doesNotMatch(css, /50%|999px/);
  // On a phone a figure box is half the screen wide: its value wraps rather than being cut with an ellipsis.
  const phone = css.slice(css.indexOf('@media(max-width:767px)'));
  assert.match(phone, /\.validators-stats \.home-stat-value\{[^}]*overflow:visible[^}]*white-space:normal/);
  // The row heading (a th) has the same line under it as the cells beside it.
  assert.match(css, /#root \.validators-table tbody th\{border-bottom-color:var\(--explorer-hairline\)!important\}/);
  const build = readFileSync(new URL('../build.py', import.meta.url), 'utf8');
  assert.match(/PAGE_MODULES = \(([^)]*)\)/.exec(build)[1], /'validator-views\.mjs'/);
});

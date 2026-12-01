// The Xeris list at build time: build.py checks data/verified-tokens.json, stops the build on
// any problem with a message naming the entry, publishes the checked file as
// /verified-tokens.json and writes it into the published verified-tokens.mjs. Every broken file
// here is a scratch copy in a temporary directory; the file in the tree is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {NETWORK_TOKENS, WEB_ADDRESS, createVerifiedTokens, shownText} from '../src/verified-tokens.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHIPPED = readFileSync(join(ROOT, 'data/verified-tokens.json'), 'utf8');
const MODULE = readFileSync(join(ROOT, 'src/verified-tokens.mjs'), 'utf8');
const TODAY = '2026-11-30';

/** Runs build.check_verified_tokens over each text in one Python process, with a fixed today: [{ok, value} | {ok: false, error}]. */
function check(texts, {module = null, today = TODAY} = {}) {
  const program = 'import datetime, json, sys\nsys.path.insert(0, sys.argv[1])\nimport build\nout = []\nask = json.load(sys.stdin)\n'
    + 'today = datetime.date.fromisoformat(ask["today"])\n'
    + 'for text in ask["texts"]:\n    try: out.append({"ok": True, "value": build.check_verified_tokens(text, ask["module"], today)})\n'
    + '    except ValueError as error: out.append({"ok": False, "error": str(error)})\nprint(json.dumps(out))\n';
  const input = JSON.stringify({today, module, texts: texts.map(text => typeof text === 'string' ? text : JSON.stringify(text))});
  const run = spawnSync('python3', ['-B', '-c', program, ROOT], {input, encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
const network = name => NETWORK_TOKENS[name].map(entry => ({...entry}));
const file = ({mainnet = [], testnet = [], hidden = {}} = {}) => ({version: 1,
  networks: {mainnet: [...network('mainnet'), ...mainnet], testnet: [...network('testnet'), ...testnet]},
  hidden: {mainnet: [], testnet: [], ...hidden}});
const checked = (fields = {}) => ({token_id: 'vg_123', kind: 'checked', symbol: 'VG', name: 'Village Green', decimals: 9,
  mint_authority: 'vg_launch_7e6d59', added: '2026-11-01', ...fields});
/** Asserts each file is refused with a message that matches. */
function refuses(cases) {
  const results = check(cases.map(([text]) => text));
  results.forEach((result, index) => {
    assert.equal(result.ok, false, `case ${index + 1} was accepted: ${JSON.stringify(cases[index][0]).slice(0, 300)}`);
    assert.match(result.error, cases[index][1], `case ${index + 1}`);
  });
}

test('the shipped file passes, and a checked project token with an ordinary name passes too', () => {
  const [shipped, project, xerisName] = check([SHIPPED, file({mainnet: [checked({note: 'Checked on the project\'s own chat.'})]}),
    file({mainnet: [checked({token_id: 'xg_1', symbol: 'XGLD', name: 'Xeris Gold'})], hidden: {testnet: [{token_id: 'lp_rude_1', added: TODAY}]}})]);
  assert.equal(shipped.ok, true, shipped.error);
  assert.deepEqual(shipped.value, JSON.parse(SHIPPED));
  assert.equal(project.ok, true, project.error);
  // A name may carry the network's name ("Xeris Gold"): only a copy of a network token is refused.
  assert.equal(xerisName.ok, true, xerisName.error);
});

test('the file\'s shape: version, networks, hidden and nothing else', () => {
  refuses([
    ['{', /not valid JSON/],
    [{...file(), extra: 1}, /nothing else at the top/],
    [{networks: file().networks, hidden: file().hidden}, /nothing else at the top/],
    [{...file(), version: 2}, /"version" must be 1/], [{...file(), version: true}, /"version" must be 1/],
    ['{"version": 1, "version": 1, "networks": {}, "hidden": {}}', /a key appears twice/],
    [{...file(), networks: []}, /"networks" must be an object/],
    [{...file(), hidden: {mainnet: []}}, /"hidden" must have a list for testnet/],
  ]);
});

test('an unknown network is refused, in the list and in the hidden part', () => {
  refuses([
    [{...file(), networks: {...file().networks, devnet: []}}, /"networks" names the network 'devnet'; the networks are mainnet and testnet/],
    [{...file(), hidden: {mainnet: [], testnet: [], Mainnet: []}}, /"hidden" names the network 'Mainnet'/],
  ]);
});

test('a repeated ID, and a listed token that is also hidden, are refused with the entry named', () => {
  refuses([
    [file({mainnet: [checked(), checked({symbol: 'VG2', name: 'Other'})]}), /mainnet entry 4 \(vg_123\): the same token ID is already mainnet entry 3/],
    [file({mainnet: [checked()], hidden: {mainnet: [{token_id: 'vg_123', added: TODAY}]}}),
      /mainnet hidden entry 1 \(vg_123\): this token is on the Xeris list \(mainnet entry 3\), so it cannot be hidden/],
    [file({hidden: {testnet: [{token_id: 'xeris_usdc', added: TODAY}]}}), /testnet hidden entry 1 \(xeris_usdc\): this token is on the Xeris list/],
    [file({hidden: {mainnet: [{token_id: 'h_1', added: TODAY}, {token_id: 'h_1', added: TODAY}]}}), /mainnet hidden entry 2 \(h_1\): the same token ID is already mainnet hidden entry 1/],
    [file({hidden: {mainnet: [{token_id: 'bad id', added: TODAY}]}}), /mainnet hidden entry 1: "token_id" must be 1 to 128/],
    [file({mainnet: [checked({token_id: 'x'.repeat(129)})]}), /mainnet entry 3: "token_id" must be 1 to 128/],
  ]);
});

test('a symbol or name that reads the same as another entry\'s is refused', () => {
  refuses([
    // Spaces, punctuation and look-alike letters do not make two symbols different.
    [file({mainnet: [checked(), checked({token_id: 'vg_2', symbol: 'V-G', name: 'Other'})]}), /mainnet entry 4 \(vg_2\): the symbol 'V-G' reads the same as the symbol of mainnet entry 3/],
    [file({mainnet: [checked(), checked({token_id: 'vg_3', symbol: 'VG3', name: 'Vi11age Green'})]}), /entry 4 \(vg_3\): the name 'Vi11age Green' reads the same as the name of mainnet entry 3/],
    // The network's own tokens count: a project may not take their names either.
    [file({testnet: [checked({symbol: 'MOON', name: 'Wrapped-XRS'})]}), /testnet entry 3 \(vg_123\): the name 'Wrapped-XRS' reads the same as the name of testnet entry 2/],
  ]);
});

test('a checked entry that would be a copy of a network token is refused', () => {
  refuses([
    // The symbol rule: equal to, starting with or ending with any reserved word.
    ...['USDC2', 'хUSDC2', 'MYXRS', 'XERIS', 'wXRS9'].map(symbol => [file({mainnet: [checked({symbol})]}), /the symbol .* would make it a copy of a network token/]),
    // The name rule: equal to a reserved word, or starting or ending with a network token's own words, or starting with "Xeris USD".
    ...['XRS', 'Xeris', 'USDC', 'xUSDC Classic', 'Super Wrapped XRS', 'Xeris USD Gold'].map(name => [file({mainnet: [checked({name})]}), /the name .* would make it a copy of a network token/]),
  ]);
});

test('a checked entry whose symbol or name uses the words of a Xeris mark is refused; "Xeris Gold" still passes', () => {
  refuses([
    [file({mainnet: [checked({name: 'Checked by Xeris Coin'})]}),
      /mainnet entry 3 \(vg_123\): the name 'Checked by Xeris Coin' uses the words of a Xeris mark \("Checked by Xeris", "Made by the Xeris network", \.\.\.\); a token on the list may not/],
    [file({mainnet: [checked({symbol: 'THEXERISLIST1'})]}), /the symbol 'THEXERISLIST1' uses the words of a Xeris mark/],
    // Folding joins "v" + "v" into "w", so the mark word is looked for in its joined form too.
    [file({mainnet: [checked({name: 'Dev verified by Xeris'})]}), /the name 'Dev verified by Xeris' uses the words of a Xeris mark/],
    [file({testnet: [checked({name: 'Made by the Xeris Network Token'})]}), /testnet entry 3 \(vg_123\): the name .* uses the words of a Xeris mark/],
    // '$' read as 's', as in the copy check.
    [file({mainnet: [checked({name: 'Named by Xeri$ Cat'})]}), /the name 'Named by Xeri\$ Cat' uses the words of a Xeris mark/],
  ]);
  const [gold] = check([file({mainnet: [checked({token_id: 'xg_1', symbol: 'XGLD', name: 'Xeris Gold'})]})]);
  assert.equal(gold.ok, true, gold.error);
});

test('the build reads the mark words from the module, and stops if how the module looks for them changes', () => {
  // A word added to MARK_WORDS is refused by the build at once.
  const [added] = check([file({mainnet: [checked({name: 'Moon Approved'})]})],
    {module: MODULE.replace("'xerislist']);", "'xerislist', 'moonapproved']);")});
  assert.equal(added.ok, false);
  assert.match(added.error, /the name 'Moon Approved' uses the words of a Xeris mark/);
  // MARK_WORDS no longer in the form the build reads.
  const [unreadable] = check([SHIPPED], {module: MODULE.replace("export const MARK_WORDS = Object.freeze([", "export const MARK_WORDS = Object.freeze(Array.of(")});
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.error, /no longer has MARK_WORDS in the form the build reads/);
  // The joined forms, or the test that uses them, changed.
  for (const changed of [MODULE.replace('from[1] === word[0]', 'from[0] === word[0]'),
    MODULE.replace('MARK_FOLDED.some(word => folded.includes(word))', 'MARK_FOLDED.some(word => folded.startsWith(word))')]) {
    assert.notEqual(changed, MODULE);
    const [result] = check([SHIPPED], {module: changed});
    assert.equal(result.ok, false);
    assert.match(result.error, /the mark words of src\/verified-tokens\.mjs changed; change the mark-word rule in build\.py to match/);
  }
});

test('the example line in the README\'s "On launch day" passes the build', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const section = readme.slice(readme.indexOf('### On launch day'));
  assert.ok(readme.includes('### On launch day'));
  const line = section.match(/^ *(\{"token_id": .*\})$/m);
  assert.ok(line, 'the section shows the line the helper prints');
  const entry = JSON.parse(line[1]);
  assert.equal(entry.kind, 'checked');
  const [result] = check([file({mainnet: [entry]})], {today: entry.added});
  assert.equal(result.ok, true, result.error);
});

test('the README\'s one-time check runs the script\'s own exact read, and the answer it promises is the one a current site gives', async () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const once = readme.slice(readme.indexOf('*Once, before the first launch:*'), readme.indexOf('1. **Get the ID.**'));
  const command = once.match(/`node scripts\/list-entry\.mjs (mainnet) (\w+) --maker (\w+)`/);
  assert.ok(command, 'the one-time check runs the script itself, not only a read of /verified-tokens.json');
  const [, network, id, maker] = command;
  const row = NETWORK_TOKENS[network].find(entry => entry.token_id === id);
  assert.ok(row, 'the token it checks is one the shipped list already holds');
  const promised = once.match(/It must end with `([^`]*)`/)[1].split('...').map(part => part.trim());
  const {main, buildCheck} = await import(pathToFileURL(join(ROOT, 'scripts/list-entry.mjs')).href);
  // A current site answers the exact read with the token's row; the build's own check then names the duplicate.
  const printed = [];
  const fetch = async () => ({ok: true, status: 200, json: async () => ({data: [{...row}]})});
  assert.equal(await main([network, id, '--maker', maker], {print: line => printed.push(line), env: {}, fetch, check: buildCheck}), 1);
  assert.equal(printed.length, 1);
  assert.ok(printed[0].startsWith(promised[0]) && printed[0].endsWith(promised.at(-1)), printed[0]);
  // A site older than the script refuses the read: the README names that answer too.
  const old = [];
  const refusing = async () => ({ok: false, status: 400, json: async () => ({error: 'Unsupported read-only explorer request'})});
  assert.equal(await main([network, id, '--maker', maker], {print: line => old.push(line), env: {}, fetch: refusing}), 1);
  assert.ok(once.includes(old[0].slice(0, old[0].indexOf(' (answer'))), old[0]);
  assert.ok(once.includes('it may be older than this script'));
});

test('a web address, a control character or a wrong length in a symbol, name or note is refused', () => {
  refuses([
    [file({mainnet: [checked({name: 'Dr.Pepe'})]}), /mainnet entry 3 \(vg_123\): the name 'Dr.Pepe' looks like a web address/],
    [file({mainnet: [checked({symbol: 'www.VG'})]}), /the symbol 'www.VG' looks like a web address/],
    [file({mainnet: [checked({note: 'See https://example.org'})]}), /the note .* looks like a web address/],
    [file({mainnet: [checked({note: 'pepe.io/claim'})]}), /looks like a web address/],
    [file({mainnet: [checked({symbol: 'V\u0000G'})]}), /the symbol .* holds a line break, tab or hidden character/],
    [file({mainnet: [checked({name: 'Village‮Green'})]}), /hidden character/],
    [file({mainnet: [checked({note: 'two\nlines'})]}), /hidden character/],
    [file({mainnet: [checked({name: ' Village Green'})]}), /a space at one end/],
    [file({mainnet: [checked({symbol: ''})]}), /is 0 characters; it must be 1 to 20/],
    [file({mainnet: [checked({symbol: 'S'.repeat(21)})]}), /is 21 characters; it must be 1 to 20/],
    [file({mainnet: [checked({name: 'N'.repeat(65)})]}), /is 65 characters; it must be 1 to 64/],
    [file({mainnet: [checked({note: 'n'.repeat(141)})]}), /is 141 characters; it must be 1 to 140/],
    [file({mainnet: [checked({symbol: 7})]}), /"symbol" must be text/],
  ]);
});

test('a date in the future, or anything that is not a date, is refused', () => {
  refuses([
    [file({mainnet: [checked({added: '2026-12-02'})]}), /mainnet entry 3 \(vg_123\): "added" is 2026-12-02, which is after today/],
    [file({mainnet: [checked({added: 'yesterday'})]}), /"added" must be a date written like 2026-12-01, got 'yesterday'/],
    [file({mainnet: [checked({added: '2026-02-30'})]}), /"added" must be a date/],
    [file({mainnet: [checked({added: '2026-1-5'})]}), /"added" must be a date/],
    [file({hidden: {mainnet: [{token_id: 'h_1', added: '2027-01-01'}]}}), /mainnet hidden entry 1 \(h_1\): "added" is 2027-01-01, which is after today/],
  ]);
});

test('a date one day after the build\'s UTC day is accepted, for an owner whose own day is already the next one', () => {
  // Built at 23:00 UTC on 2026-11-30, by an owner in UTC+8 for whom it is already 07:00 on 2026-12-01.
  const [entry, hidden] = check([file({mainnet: [checked({added: '2026-12-01'})]}), file({hidden: {mainnet: [{token_id: 'h_1', added: '2026-12-01'}]}})]);
  assert.equal(entry.ok, true, entry.error);
  assert.equal(hidden.ok, true, hidden.error);
});

test('other fields: kind, decimals and mint authority', () => {
  refuses([
    [file({mainnet: [checked({kind: 'trusted'})]}), /"kind" must be "network" or "checked"/],
    [file({mainnet: [checked({kind: 'network'})]}), /only xeris_usdc and xrs_native are the network's own tokens/],
    [file({mainnet: [checked({decimals: 19})]}), /"decimals" must be a whole number from 0 to 18/],
    [file({mainnet: [checked({decimals: '9'})]}), /"decimals" must be a whole number/],
    [file({mainnet: [checked({decimals: true})]}), /"decimals" must be a whole number/],
    [file({mainnet: [checked({mint_authority: 'a b'})]}), /"mint_authority" must be a wallet address \(32 bytes in base58\) or a contract ID/],
    // Wallet-shaped, but not 32 bytes: a typing mistake in an address, not a contract ID.
    [file({mainnet: [checked({mint_authority: '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLo'})]}), /"mint_authority" must be a wallet address/],
  ]);
  const [wallet] = check([file({mainnet: [checked({mint_authority: '4p897nUzAxU9xbaQH69fa3S3hvtn9o1STiobHX4vnLoL'})]})]);
  assert.equal(wallet.ok, true, wallet.error);
});

test('unknown keys are refused, in an entry and in a hidden entry', () => {
  refuses([
    [file({mainnet: [checked({logo: 'x.png'})]}), /mainnet entry 3: unknown key 'logo'; the keys are added, decimals, kind, mint_authority, name, symbol, token_id and note/],
    [file({mainnet: [{token_id: 'vg_1', kind: 'checked', symbol: 'VG'}]}), /mainnet entry 3: 'added', 'decimals', 'mint_authority', 'name' is missing/],
    [file({hidden: {mainnet: [{token_id: 'h_1', added: TODAY, why: 'rude'}]}}), /mainnet hidden entry 1: must be \{"token_id": \.\.\., "added": \.\.\.\} with nothing else/],
  ]);
});

test('the network\'s own entries must be exactly the module\'s NETWORK_TOKENS', () => {
  const changed = file();
  changed.networks.mainnet[0] = {...changed.networks.mainnet[0], mint_authority: NETWORK_TOKENS.testnet[0].mint_authority};
  const missing = file();
  missing.networks.testnet.pop();
  refuses([
    [changed, /the "network" entries of mainnet must be exactly the network's own tokens as src\/verified-tokens\.mjs writes them \(NETWORK_TOKENS\)/],
    [missing, /the "network" entries of testnet must be exactly/],
    [file({mainnet: [checked({token_id: 'xrs_native', symbol: 'ZZ', name: 'Zed'})]}), /the same token ID is already mainnet entry 2/],
  ]);
  const swapped = file();
  swapped.networks.mainnet = [{...swapped.networks.mainnet[1], kind: 'checked'}, swapped.networks.mainnet[0]];
  refuses([[swapped, /mainnet entry 1 \(xrs_native\): this is a network token, so its "kind" must be "network"/]]);
});

test('more than 500 listed or 1,000 hidden entries per network, or a file over 64 KB, is refused', () => {
  // Short entries, so 500 of them still fit in 64 KB.
  const many = count => Array.from({length: count}, (_, i) => checked({token_id: `p_${i}`, symbol: `P${i}`, name: `N${i}`, mint_authority: 'c'}));
  const hidden = count => Array.from({length: count}, (_, i) => ({token_id: `h_${i}`, added: TODAY}));
  const [fits, over, hiddenFits, hiddenOver] = check([file({mainnet: many(498)}), file({mainnet: many(499)}),
    file({testnet: [], hidden: {testnet: hidden(1000)}}), file({hidden: {testnet: hidden(1001)}})]);
  assert.equal(fits.ok, true, fits.error);
  assert.equal(over.ok, false); assert.match(over.error, /mainnet lists 501 tokens; at most 500 are allowed/);
  assert.equal(hiddenFits.ok, true, hiddenFits.error);
  assert.equal(hiddenOver.ok, false); assert.match(hiddenOver.error, /testnet hides 1001 tokens; at most 1,000 are allowed/);
  refuses([[JSON.stringify(file()) + ' '.repeat(65 * 1024), /bytes; at most 65,536 are allowed/]]);
});

test('the build reads its rules from the module, and stops if the web-address rule there changes', () => {
  const [changedRule] = check([SHIPPED], {module: MODULE.replace('(?:[/:?#]|\\b)|', '(?:[/:?#])|')});
  assert.equal(changedRule.ok, false);
  assert.match(changedRule.error, /the web-address rule in src\/verified-tokens\.mjs changed/);
  // A reserved word added to the module is refused by the build at once.
  const [moreWords] = check([file({mainnet: [checked({symbol: 'MOONX', name: 'Moon'})]})],
    {module: MODULE.replace("'wrappedxrs']);", "'wrappedxrs', 'moon']);")});
  assert.equal(moreWords.ok, false);
  assert.match(moreWords.error, /the symbol 'MOONX' would make it a copy/);
});

test('the build\'s web-address rule refuses exactly what the module\'s WEB_ADDRESS matches', () => {
  const cases = ['see example.com', 'https://x', 'HTTP://X', 'www.pepe', 'WWW.PEPE', 'Dr.Pepe', 'pepe.io/x', 'pepe.io', 'a.bc', 'a.b', 'pepe.c0m',
    'Village Green', 'Dr. Pepe', 'V.2', 'X.R.S', '3.14', 'ペペ.com', 'ペペ.コム', 'Ünï.de', 'x_y.com', '_.com', 'a-b.org', 'pepe.comet', 'pepe.com2',
    'pepe.ſt', 'pepe.Ko', 'pepe.İo', 'mail me at a@b.cz', 'v1.0', 'Token 2.0', 'a.' + 'b'.repeat(25), 'a.' + 'b'.repeat(24), 'end.', '.com', 'x.co#y'];
  const program = 'import json, sys\nsys.path.insert(0, sys.argv[1])\nimport build\nprint(json.dumps([bool(build.WEB_ADDRESS.search(t)) for t in json.load(sys.stdin)]))\n';
  const run = spawnSync('python3', ['-B', '-c', program, ROOT], {input: JSON.stringify(cases), encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  const python = JSON.parse(run.stdout);
  cases.forEach((text, index) => assert.equal(python[index], WEB_ADDRESS.test(text), JSON.stringify(text)));
  assert.ok(python.some(Boolean) && !python.every(Boolean));
});

test('the build publishes the checked list inside the module and as /verified-tokens.json; a broken file stops it', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'xeris-verified-'));
  t.after(() => rmSync(scratch, {recursive: true, force: true}));
  const build = (verified, out) => spawnSync('python3', ['-B', '-c', 'import sys\nsys.path.insert(0, sys.argv[1])\nimport build\nbuild.build(sys.argv[2], verified=sys.argv[3])',
    ROOT, out, verified], {encoding: 'utf8'});
  const good = join(scratch, 'good.json');
  writeFileSync(good, JSON.stringify(file({mainnet: [checked()], hidden: {mainnet: [{token_id: 'lp_rude_1', added: '2026-11-02'}]}}), null, 2));
  const built = build(good, join(scratch, 'good'));
  assert.equal(built.status, 0, built.stderr);
  const published = readFileSync(join(scratch, 'good/verified-tokens.mjs'), 'utf8');
  assert.equal(published.includes('const OWNER_LIST = null; // owner-list'), false);
  assert.equal(published.split('\nconst OWNER_LIST = {"version":1,').length, 2, 'one line, compact JSON');
  assert.equal(published.replace(/\nconst OWNER_LIST = .*; \/\/ owner-list\n/, '\nconst OWNER_LIST = null; // owner-list\n'), MODULE, 'nothing else changes');
  assert.deepEqual(JSON.parse(readFileSync(join(scratch, 'good/verified-tokens.json'), 'utf8')), JSON.parse(readFileSync(good, 'utf8')));
  assert.ok(JSON.parse(readFileSync(join(scratch, 'good/build-manifest.json'), 'utf8')).files['verified-tokens.json']);
  // The published module, loaded as the browser loads it, knows the checked token and the hidden one.
  copyFileSync(join(scratch, 'good/verified-tokens.mjs'), join(scratch, 'good/verified-tokens-probe.mjs'));
  const bundled = await import(pathToFileURL(join(scratch, 'good/verified-tokens-probe.mjs')).href);
  assert.deepEqual(bundled.listed('mainnet').map(entry => entry.token_id), ['xeris_usdc', 'xrs_native', 'vg_123']);
  assert.equal(bundled.hidden('mainnet', 'lp_rude_1'), true);
  assert.deepEqual(createVerifiedTokens(null).listed('mainnet').map(entry => entry.token_id), ['xeris_usdc', 'xrs_native']);
  // A broken scratch copy: the build stops, names the file and the entry, and publishes nothing after the check.
  const broken = join(scratch, 'verified-tokens.json');
  writeFileSync(broken, JSON.stringify(file({mainnet: [checked({symbol: 'USDC2'})]})));
  const stopped = build(broken, join(scratch, 'broken'));
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /Build stopped: verified-tokens\.json has a problem: mainnet entry 3 \(vg_123\): the symbol 'USDC2' would make it a copy/);
  assert.equal(existsSync(join(scratch, 'broken/verified-tokens.json')), false);
  assert.equal(existsSync(join(scratch, 'broken/index.html')), false, 'nothing after the check is written');
  // No file at all: the module keeps only the network's own tokens, and no list is published.
  const none = build(join(scratch, 'missing.json'), join(scratch, 'none'));
  assert.equal(none.status, 0, none.stderr);
  assert.equal(existsSync(join(scratch, 'none/verified-tokens.json')), false);
  assert.equal(readFileSync(join(scratch, 'none/verified-tokens.mjs'), 'utf8'), MODULE);
  // The tree's own file is unchanged.
  assert.equal(readFileSync(join(ROOT, 'data/verified-tokens.json'), 'utf8'), SHIPPED);
});

// ---- Review findings F1, F4 and F19 at build time ----
test('the build refuses a blank-drawing character, a web address written with other dots, and a dollar-sign copy', () => {
  refuses([
    [file({mainnet: [checked({name: 'Village\u3164Green'})]}), /the name .* holds a line break, tab or hidden character/],
    [file({mainnet: [checked({symbol: 'VG\u2800'})]}), /the symbol .* holds a line break, tab or hidden character/],
    [file({mainnet: [checked({note: 'Checked \ufe0f.'})]}), /the note .* holds a line break, tab or hidden character/],
    [file({mainnet: [checked({note: '\u200dChecked.'})]}), /the note .* holds a line break, tab or hidden character/],
    [file({mainnet: [checked({note: 'Checked\u3000\ufe0f.'})]}), /the note .* holds a line break, tab or hidden character/],
    [file({mainnet: [checked({name: 'xeris．com'})]}), /the name 'xeris．com' looks like a web address/],
    [file({mainnet: [checked({note: 'See xerisdrop。com'})]}), /the note .* looks like a web address/],
    [file({mainnet: [checked({note: 'See xeris[.]com'})]}), /the note .* looks like a web address/],
    [file({mainnet: [checked({symbol: 'xU$DC'})]}), /the symbol 'xU\$DC' would make it a copy of a network token/],
    [file({mainnet: [checked({symbol: 'ꓫꓣꓢ'})]}), /the symbol 'ꓫꓣꓢ' would make it a copy of a network token/],
    [file({mainnet: [checked({name: 'ᴡʀᴀᴘᴘᴇᴅ xʀꜱ Gold'})]}), /the name .* would make it a copy of a network token/],
  ]);
  // "$" in front of an ordinary symbol is not a copy.
  const [cashtag] = check([file({mainnet: [checked({symbol: '$VG'})]})]);
  assert.equal(cashtag.ok, true, cashtag.error);
});

test('the build accepts an owner\'s note with an emoji in it, and stops if the module\'s joiners change', () => {
  const [emoji] = check([file({mainnet: [checked({note: 'Made with ❤️ by 👨‍👩‍👧', name: '1️⃣ Club'})]})]);
  assert.equal(emoji.ok, true, emoji.error);
  const [joiners] = check([SHIPPED], {module: MODULE.replace("const JOINERS = '\\ufe0e", "const JOINERS = '")});
  assert.equal(joiners.ok, false);
  assert.match(joiners.error, /the blank characters in src\/verified-tokens\.mjs changed/);
});

test('the build stops if the module\'s dot spellings or blank characters change', () => {
  const [dots] = check([SHIPPED], {module: MODULE.replace('*(?:\\.|dot) *', '*(?:\\.|dots) *')});
  assert.equal(dots.ok, false);
  assert.match(dots.error, /the web-address rule in src\/verified-tokens\.mjs changed/);
  const [colons] = check([SHIPPED], {module: MODULE.replace('const WEB_COLONS = / ?[[({] *:', 'const WEB_COLONS = / ?[[(] *:')});
  assert.equal(colons.ok, false);
  assert.match(colons.error, /the web-address rule in src\/verified-tokens\.mjs changed/);
  const [form] = check([SHIPPED], {module: MODULE.replace(".normalize('NFKC').replace(WEB_DOTS, '.')", ".replace(WEB_DOTS, '.')")});
  assert.equal(form.ok, false);
  assert.match(form.error, /the web-address rule in src\/verified-tokens\.mjs changed/);
  const [blanks] = check([SHIPPED], {module: MODULE.replace("const BLANKS = '\\u2800", "const BLANKS = '\\u2801")});
  assert.equal(blanks.ok, false);
  assert.match(blanks.error, /the blank characters in src\/verified-tokens\.mjs changed/);
});

test('the build\'s web-address test and shownText give the module\'s answers on other spellings and blanks', () => {
  const web = ['xeris-airdrop．com', 'xerisdrop。com', 'xerisdrop｡com', 'xeris-airdrop[.]com', 'xeris-airdrop(.)com', 'xeris {.} com', 'xeris [dot] com',
    'xeris (DOT) io', 'http：//x', 'ｈｔｔｐｓ：／／x', 'ｘｅｒｉｓ．ｃｏｍ', 'claim at xeris\u200b.com', 'хеѕ.com', 'ペペ.com', 'xeris﹒com', 'xeris․com', 'x\u3164.com',
    'Polka dot coin', '(.)', 'e.g. this', 'U.S.A', 'Dr. Pepe', 'mail me at a@b.cz', 'x_y.com', '_.com', 'Ünï.de', 'v1.0', '', 7,
    'xeris-airdrop.рф', 'XERIS.РФ', 'xeris.中国', 'claim。中国', 'claim at xeris.онлайн/drop', 'пепе.рус', 'ペペ.コム', 'xeris.भारत', '1.닷컴', 'x.қаз',
    'hxxps[:]//x', 'hxxp(:)//x', 'hxxps [:] //x', 'г.Москва', 'xeris.компания', 'xeris.рфx', 'Happy (:)', 'A.中国人', '.рф', 'x_.рф'];
  const shown = ['  Moon\u3000\n\tCoin\u00a0 ', 'Moon \u200b Coin', '\u2800\u3164', 'MO\u{1d159}ON', 'ペペ', 'x̶', '\u0085a\u001cb', 'a\u2028b', '\u{e0041}x', 'a\ufeffb', null,
    '❤️', '1️⃣ Club', '👨‍👩‍👧', '❤️‍🔥', '\ufe0f', '\u3164\ufe0f', '\u2800\u200d', ' \ufe0f ', 'A\u3000\ufe0fB', 'A\t\u200dB', '\u200dMOON', 'MO\u200dON'];
  const program = 'import json, sys\nsys.path.insert(0, sys.argv[1])\nimport build\nask = json.load(sys.stdin)\n'
    + 'print(json.dumps({"web": [build.has_web_address(t) for t in ask["web"]], "shown": [build.shown_text(t) for t in ask["shown"]]}))\n';
  const run = spawnSync('python3', ['-B', '-c', program, ROOT], {input: JSON.stringify({web, shown}), encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  const python = JSON.parse(run.stdout);
  web.forEach((text, index) => assert.equal(python.web[index], WEB_ADDRESS.test(text), JSON.stringify(text)));
  shown.forEach((text, index) => assert.equal(python.shown[index], shownText(text), JSON.stringify(text)));
  assert.ok(python.web.filter(Boolean).length >= 25);
  // An owner's note with an address under a top-level domain in another script, or a defanged scheme, stops the build.
  refuses([[file({mainnet: [checked({note: 'Visit xeris.рф'})]}), /the note 'Visit xeris\.рф' looks like a web address/],
    [file({mainnet: [checked({note: 'Go to hxxps[:]//drop'})]}), /the note .* looks like a web address/]]);
});

test('the build\'s list of characters that draw as nothing is JavaScript\'s Default_Ignorable_Code_Point, code point for code point', () => {
  const ranges = [];
  for (let code = 0; code <= 0x110000; code += 1) {
    const inside = code < 0x110000 && /\p{Default_Ignorable_Code_Point}/u.test(String.fromCodePoint(code));
    if (inside && (!ranges.length || ranges.at(-1)[1] !== code - 1)) ranges.push([code, code]);
    else if (inside) ranges.at(-1)[1] = code;
  }
  const program = 'import json, sys\nsys.path.insert(0, sys.argv[1])\nimport build\nout = []\n'
    + 'for code in range(0x110000):\n    if build.DEFAULT_IGNORABLE.match(chr(code)):\n'
    + '        if out and out[-1][1] == code - 1: out[-1][1] = code\n        else: out.append([code, code])\nprint(json.dumps(out))\n';
  const run = spawnSync('python3', ['-B', '-c', program, ROOT], {encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), ranges);
});

// ---- Second review: a checked symbol that reads as money ----
test('the build refuses a checked symbol that reads as money, and gives the module\'s answer on each', () => {
  const money = ['USD', 'eur', 'U.S.D', 'ＵＳＤ', 'BTC', 'R', 'kr', '$', '€', '₹', '$5', 'US$', 'R$', 'HK$', '$USD'];
  refuses(money.map((symbol, index) => [file({mainnet: [checked({token_id: `money_${index}`, symbol, name: `Money ${index}`})]}),
    /the symbol .* reads as money \(a currency code or a sign such as \$\); a token on the Xeris list is named without its ID/]));
  const fine = ['USDX', 'EURO', '$VG', '$MVMNT', 'ペペ'];
  check(fine.map((symbol, index) => file({mainnet: [checked({token_id: `fine_${index}`, symbol, name: `Fine ${index}`})]})))
    .forEach((result, index) => assert.equal(result.ok, true, `${fine[index]}: ${result.error}`));
  // The module drops the same lines.
  for (const symbol of [...money, ...fine]) {
    const list = createVerifiedTokens({version: 1, networks: {mainnet: [...network('mainnet'), checked({symbol})], testnet: network('testnet')},
      hidden: {mainnet: [], testnet: []}});
    assert.equal(list.entryOf('mainnet', 'vg_123') === null, money.includes(symbol), symbol);
  }
});

test('the build stops if the module\'s money words or its money test change', () => {
  const [words] = check([SHIPPED], {module: MODULE.replace("'KSH']);", "'KSH', 'XYZ']);").replace("'RS', 'KR'", "'RS'")});
  assert.equal(words.ok, true, 'new words are read, not refused');
  const [rule] = check([SHIPPED], {module: MODULE.replace("|| /\\p{Sc}$/u.test(text)", '')});
  assert.equal(rule.ok, false);
  assert.match(rule.error, /the money words of src\/verified-tokens\.mjs changed/);
  const [added] = check([file({mainnet: [checked({symbol: 'XYZ'})]})], {module: MODULE.replace("'KSH']);", "'KSH', 'XYZ']);")});
  assert.match(added.error ?? '', /reads as money/);
});

// ---- The documents around the token pages say what this version of the site does ----
test('the README promises Mainnet name search, orders and dates from the archive only once the pages ask the archive for them', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const pages = ['token-views.mjs', 'market-views.mjs'].map(file => readFileSync(join(ROOT, 'src', file), 'utf8')).join('\n');
  const asksArchive = /\b(?:tokenSearch|tokensNewest|tokenRecord|tokenMoves|poolPrices|tokenRoutesAvailable)\b/.test(pages);
  if (asksArchive) return; // once the pages use the archive's token routes, the README may say so.
  // Until then, redeploying the archive changes nothing on the token pages, so the README must not say it does.
  assert.doesNotMatch(readme, /it asks for token routes only when/);
  assert.doesNotMatch(readme, /Until the archive serves its token routes/);
  assert.match(readme, /This version of the site does not ask for the token routes yet, so the redeploy alone changes nothing on the token pages/);
  assert.match(readme, /need both the redeployed archive \(see Operations\) and a later site update/);
});

test('the QA matrix says where its --stand-in node comes from and which records it must hold', () => {
  const source = readFileSync(join(ROOT, 'scripts/qa-matrix.mjs'), 'utf8');
  const guide = readFileSync(join(ROOT, 'scripts/qa-matrix.md'), 'utf8');
  const extra = source.match(/const STAND_IN_PAGES = \[\.\.\.MAINNET_PAGES, ([^\]]+)\]/)[1].match(/'[^']+'/g).map(text => text.slice(1, -1));
  assert.ok(extra.length >= 5, 'the scan finds the stand-in-only pages');
  assert.ok(existsSync(join(ROOT, 'scripts/scale-preview.mjs')), 'the stand-in node is kept with the scripts');
  assert.match(guide, /scripts\/scale-preview\.mjs/); assert.match(source, /scripts\/scale-preview\.mjs/);
  const records = guide.slice(guide.indexOf('The pages rely on these records of the stand-in'));
  // Every record a stand-in-only page opens is on the list, and so is the launch contract the launch token's page reads.
  for (const page of extra) {
    if (/^\/tokens\?order=[a-z]+$/.test(page)) continue; // an order of the whole list names no record
    const record = page.match(/^\/(?:token|contract|account)\/(.+)$|[?&](?:after|q|maker)=(.+)$/);
    assert.ok(record, page);
    const id = record[1] ?? record[2];
    assert.ok(records.includes('`' + id + '`'), `qa-matrix.md does not list the stand-in record ${id}`);
  }
  assert.ok(records.includes('`zmvmnt_764612`'));
  assert.match(records, /more than 25 pools/);
});

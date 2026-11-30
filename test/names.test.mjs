// The names directory at build time: build.py checks data/names.json, stops the build on any
// problem and publishes a normalised copy as /names.json. Every broken file here is a scratch
// copy in a temporary directory; the file in the tree is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {RESERVED_NAMES, RESERVED_WORDS, NAME_KINDS, NAME_PATTERN, NAME_LIMITS, readDirectory} from '../src/labels.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let number = 0n;
  for (const byte of bytes) number = number * 256n + BigInt(byte);
  let text = '';
  for (; number > 0n; number /= 58n) text = BASE58[Number(number % 58n)] + text;
  for (const byte of bytes) { if (byte !== 0) break; text = '1' + text; }
  return text;
}
const address = (seed, length = 32) => base58(Array.from({length}, (_, i) => (seed * 37 + i * 11 + 3) % 256));
const A = address(1), B = address(2), C = address(3);

/** Runs build.check_names over each text in one Python process: [{ok, value} | {ok: false, error}]. */
function check(...texts) {
  const program = 'import json, sys\nsys.path.insert(0, sys.argv[1])\nimport build\nout = []\n'
    + 'for text in json.load(sys.stdin):\n    try: out.append({"ok": True, "value": build.check_names(text)})\n'
    + '    except ValueError as error: out.append({"ok": False, "error": str(error)})\nprint(json.dumps(out))\n';
  const run = spawnSync('python3', ['-B', '-c', program, ROOT], {input: JSON.stringify(texts.map(text => typeof text === 'string' ? text : JSON.stringify(text))), encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
const file = (...names) => ({version: 1, names});
const entry = (more = {}) => ({address: A, name: 'Treasury', kind: 'treasury', ...more});
/** Asserts the text is refused with a message that matches. */
function refuses(cases) {
  const results = check(...cases.map(([text]) => text));
  results.forEach((result, index) => {
    const [text, message] = cases[index];
    assert.equal(result.ok, false, `should be refused: ${JSON.stringify(text)}`);
    assert.match(result.error, message, JSON.stringify(text));
  });
}

test('the file in the tree is valid, ships with no names, and its rules match the page\'s', () => {
  const shipped = readFileSync(join(ROOT, 'data/names.json'), 'utf8');
  assert.deepEqual(JSON.parse(shipped), {version: 1, names: []}, 'no name is ever invented for a real address');
  assert.deepEqual(check(shipped), [{ok: true, value: {version: 1, names: []}}]);
  const program = 'import json, sys\nsys.path.insert(0, sys.argv[1])\nimport build\n'
    + 'print(json.dumps({"names": sorted(build.RESERVED_NAMES), "words": sorted(build.RESERVED_WORDS), "kinds": list(build.NAME_KINDS), "pattern": build.NAME_PATTERN.pattern}))\n';
  const run = spawnSync('python3', ['-B', '-c', program, ROOT], {encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  const python = JSON.parse(run.stdout);
  assert.deepEqual(python.names, [...RESERVED_NAMES].sort()); assert.deepEqual(python.words, [...RESERVED_WORDS].sort());
  assert.deepEqual(python.kinds, NAME_KINDS);
  // The page writes its letters as \u escapes, Python as the characters themselves.
  assert.equal(python.pattern, NAME_PATTERN.replace(/\\u([0-9A-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))));
  assert.equal(NAME_LIMITS.entries, 2000); assert.equal(NAME_LIMITS.name, 32);
});

test('a good file is normalised: spaces tidied, an empty note left out, nothing else changed', () => {
  const [result] = check(file(entry({name: '  Xeris   Treasury ', note: '  Holds   the reserve. '}), {address: B, name: "Founder's Fund & Co.", kind: 'team', note: ''},
    {address: C, name: 'Zoë Labs-2', kind: 'partner'}));
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value, {version: 1, names: [
    {address: A, name: 'Xeris Treasury', kind: 'treasury', note: 'Holds the reserve.'},
    {address: B, name: "Founder's Fund & Co.", kind: 'team'},
    {address: C, name: 'Zoë Labs-2', kind: 'partner'}]});
  // What the build publishes, the page reads back whole.
  const read = readDirectory(result.value);
  assert.deepEqual([...read.values()].map(record => record.name), ['Xeris Treasury', "Founder's Fund & Co.", 'Zoë Labs-2']);
  for (const kind of NAME_KINDS) assert.equal(check(file(entry({kind})))[0].ok, true, kind);
  assert.equal(check(file(entry({name: 'A'.repeat(32)})))[0].ok, true);
  assert.equal(check(file(entry({note: 'n'.repeat(160)})))[0].ok, true);
});

test('the shape of the file: JSON, version 1, a list of entries, and no key it does not know', () => {
  refuses([
    ['{"version": 1, "names": [', /not valid JSON/],
    ['', /not valid JSON/],
    ['[]', /nothing else at the top/],
    [{names: []}, /nothing else at the top/],
    [{version: 1, names: [], comment: 'hi'}, /nothing else at the top/],
    [{version: 2, names: []}, /"version" must be 1/],
    [{version: '1', names: []}, /"version" must be 1/],
    [{version: true, names: []}, /"version" must be 1/],
    [{version: 1, names: {}}, /"names" must be a list/],
    ['{"version": 1, "version": 1, "names": []}', /a key appears twice/],
    [file('Treasury'), /entry 1: must be an object/],
    [file(entry(), [B, 'Name', 'team']), /entry 2: must be an object/],
    [file(entry({url: 'https://example.com'})), /entry 1: unknown key 'url'/],
    [file(entry({Name: 'x'})), /unknown key 'Name'/],
    [`{"version": 1, "names": [{"address": "${A}", "name": "One", "name": "Two", "kind": "team"}]}`, /a key appears twice/],
  ]);
});

test('an address must be 32 bytes of base58, appear once, and not be the system program', () => {
  refuses([
    [file(entry({address: address(1, 31)})), /32 bytes written in base58/],
    [file(entry({address: address(1, 33)})), /32 bytes written in base58/],
    [file(entry({address: A.slice(0, -1) + '0'})), /32 bytes written in base58/],
    [file(entry({address: A.slice(0, -1) + 'l'})), /32 bytes written in base58/],
    [file(entry({address: 'z'.repeat(44)})), /32 bytes written in base58/],
    [file(entry({address: ' ' + A})), /32 bytes written in base58/],
    [file(entry({address: 'pool-1'})), /32 bytes written in base58/],
    [file(entry({address: 7})), /32 bytes written in base58/],
    [file({name: 'Treasury', kind: 'treasury'}), /32 bytes written in base58/],
    [file(entry({address: '1'.repeat(32)})), /system program/],
    [file(entry(), entry({name: 'Other', kind: 'team'})), new RegExp(`entry 2 \\(${A}\\): the same address is already entry 1`)],
  ]);
});

test('a name is short, plain, unique and cannot pose as the explorer\'s own words or another record', () => {
  const name = value => [file(entry({name: value})), null];
  const plain = /only letters, digits, spaces and \. & ' -/, posing = /could be mistaken for the explorer's own words or for another kind of record/;
  refuses([
    [file(entry({name: 'x'.repeat(33)})), /33 characters; at most 32/],
    [file(entry({name: ''})), /"name" is missing/], [file(entry({name: '   '})), /"name" is missing/], [file(entry({name: 5})), /"name" is missing/],
    [file({address: A, kind: 'team'}), /"name" is missing/],
    ...['<script>', 'Tre‮asury', 'Zero​Width', 'Line\nBreak', 'Tab\tName', 'Rocket 🚀', 'Validаtor', 'Name/Slash', 'Name_Under', 'Name,Comma', 'Name!',
      '-Leading', '.Dot', "'Quote", '1234', '2 - 3'].map(value => [name(value)[0], plain]),
    ...['Validator', 'validators', 'VALIDATOR', 'Validator 7', 'Xeris Validator', 'Validator-1', 'Pool', 'Xeris pool', 'Liquidity pool', 'System program', 'System',
      'Program', 'Token', 'Tokens', 'wXRS', 'xUSDC', 'XRS', 'Contract', 'Block', 'Transactions', 'Wallet', 'Wallets', 'Your wallet', 'This wallet', 'Address',
      'Account', 'Xeris', 'Xeris Explorer', 'Named by Xeris', 'Produced by', 'Unknown', 'Mainnet Beta', 'Testnet', 'Watchlist', 'You', 'To', 'From']
      .map(value => [name(value)[0], posing]),
    [file(entry(), {address: B, name: 'TREASURY', kind: 'team'}), /entry 2 .*the name 'TREASURY' is already used by entry 1/],
    [file(entry(), {address: B, name: ' treasury ', kind: 'team'}), /already used by entry 1/],
  ]);
});

test('a kind comes from the list and a note is one short line of plain text', () => {
  refuses([
    [file(entry({kind: 'validator'})), /"kind" must be one of team, treasury, exchange, bridge, partner, other/],
    [file(entry({kind: 'Team'})), /"kind" must be one of/], [file({address: A, name: 'Treasury'}), /"kind" must be one of/],
    [file(entry({note: 5})), /"note" must be text/], [file(entry({note: null})), /"note" must be text/],
    [file(entry({note: 'two\nlines'})), /line break, tab or hidden character/], [file(entry({note: 'Right‮to left'})), /hidden character/],
    [file(entry({note: 'Tab\there'})), /hidden character/], [file(entry({note: 'n'.repeat(161)})), /161 characters; at most 160/],
  ]);
});

test('more than 2,000 entries are refused', () => {
  const many = count => file(...Array.from({length: count}, (_, i) => ({address: base58([9, i >> 8, i & 255, ...new Array(29).fill(7)]), name: 'Name ' + i, kind: 'other'})));
  const [fits, over] = check(many(2000), many(2001));
  assert.equal(fits.ok, true, fits.error); assert.equal(fits.value.names.length, 2000);
  assert.equal(over.ok, false); assert.match(over.error, /2001 entries; at most 2,000/);
});

test('the build publishes the file as /names.json, and a broken file stops the build with a clear message', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'xeris-names-'));
  t.after(() => rmSync(scratch, {recursive: true, force: true}));
  const build = (names, out) => spawnSync('python3', ['-B', '-c', 'import sys\nsys.path.insert(0, sys.argv[1])\nimport build\nbuild.build(sys.argv[2], names=sys.argv[3])', ROOT, out, names], {encoding: 'utf8'});
  // The file in the tree.
  const shipped = build(join(ROOT, 'data/names.json'), join(scratch, 'shipped'));
  assert.equal(shipped.status, 0, shipped.stderr);
  assert.equal(readFileSync(join(scratch, 'shipped/names.json'), 'utf8'), '{"version":1,"names":[]}\n');
  assert.ok(JSON.parse(readFileSync(join(scratch, 'shipped/build-manifest.json'), 'utf8')).files['names.json']);
  // A scratch copy with names: published compact and normalised.
  const good = join(scratch, 'good.json');
  writeFileSync(good, JSON.stringify(file(entry({name: ' Xeris  Treasury'}), {address: B, name: 'Zoë Labs', kind: 'partner', note: 'A partner.'}), null, 2));
  const named = build(good, join(scratch, 'named'));
  assert.equal(named.status, 0, named.stderr);
  assert.equal(readFileSync(join(scratch, 'named/names.json'), 'utf8'),
    `{"version":1,"names":[{"address":"${A}","name":"Xeris Treasury","kind":"treasury"},{"address":"${B}","name":"Zoë Labs","kind":"partner","note":"A partner."}]}\n`);
  // A broken scratch copy: the build stops, says which file and what is wrong, and publishes nothing.
  const broken = join(scratch, 'names.json');
  writeFileSync(broken, JSON.stringify(file(entry(), {address: B, name: 'Validator', kind: 'team'})));
  const stopped = build(broken, join(scratch, 'broken'));
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, new RegExp(`Build stopped: names\\.json has a problem: entry 2 \\(${B}\\): the name 'Validator' could be mistaken`));
  assert.equal(existsSync(join(scratch, 'broken/names.json')), false);
  assert.equal(existsSync(join(scratch, 'broken/index.html')), false, 'nothing after the check is written');
  writeFileSync(broken, Buffer.from([0xff, 0xfe, 0x00]));
  assert.match(build(broken, join(scratch, 'bytes')).stderr, /Build stopped: names\.json has a problem/);
  // No file at all: no names are published, and the page reads that as no names.
  const none = build(join(scratch, 'missing.json'), join(scratch, 'none'));
  assert.equal(none.status, 0, none.stderr); assert.equal(existsSync(join(scratch, 'none/names.json')), false);
  // The tree's own file is unchanged.
  assert.deepEqual(JSON.parse(readFileSync(join(ROOT, 'data/names.json'), 'utf8')), {version: 1, names: []});
});

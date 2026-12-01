// The owner's helper for the Xeris list: it reads a token (and its launch contract) through a
// stand-in fetch, refuses what may not be listed, and prints a line the build accepts. Every read
// here is a hand-made answer; nothing reaches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {listEntry, main, buildCheck, isWalletAddress, READ_LIMIT_MS, EXACT_SCAN} from '../scripts/list-entry.mjs';
import {justBelow} from '../src/token-ids.mjs';

const ORIGIN = 'https://explorer.xerisweb.com';
const MAKER = 'CHxEFDgpZ6m3sWv4JrQnTb8yLkXu2aHf9eR1cN7dP6RZ';
const OTHER = '8evPjjozSHNcoGRcv7zzxwan9sf3ubJ8q9CFzms6AK97';
const tokenRow = (fields = {}) => ({token_id: 'lp_vg_7e6d59', symbol: 'VG', name: 'Village Green', decimals: 9,
  mint_authority: 'vg_7e6d59', current_supply: '1000000000000000000', ...fields});
const launchRecord = (fields = {}, type = 'Launchpad') => ({contract: {contract_id: 'vg_7e6d59', contract_type: type,
  owner: MAKER, state: {[type]: {token_id: 'lp_vg_7e6d59', creator: MAKER, finalized: false, ...fields}}}});
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Bytes written in base58. */
const base58 = bytes => {
  let number = bytes.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n), out = '';
  while (number > 0n) { out = BASE58[Number(number % 58n)] + out; number /= 58n; }
  return '1'.repeat(bytes.findIndex(byte => byte !== 0) === -1 ? bytes.length : bytes.findIndex(byte => byte !== 0)) + out;
};
const SHORT = base58(new Array(31).fill(255));
const json = (body, status = 200) => ({ok: status >= 200 && status < 300, status, json: async () => body});

/** A stand-in fetch answering from a map of path -> answer (or a function of the path); it records every read and how many were in flight. */
function standIn(answers) {
  const reads = [];
  let inFlight = 0, most = 0;
  const fetch = async (url, options) => {
    reads.push({url, options});
    inFlight++; most = Math.max(most, inFlight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight--;
    const path = url.slice(url.indexOf('/v2/'));
    const answer = typeof answers === 'function' ? answers(path) : answers[path];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) return json({error: 'not found'}, 404);
    return answer.status ? answer : json(answer);
  };
  return {fetch, reads, most: () => most};
}
const tokenPath = id => `/v2/tokens?limit=1&after=${encodeURIComponent(justBelow(id))}`;
const accept = () => ({ok: true});
const ask = (fields = {}) => ({network: 'mainnet', id: 'lp_vg_7e6d59', maker: MAKER, date: '2026-12-01', origin: ORIGIN, check: accept, ...fields});

test('a wallet address is 32 bytes in base58', () => {
  assert.equal(isWalletAddress(MAKER), true);
  assert.equal(isWalletAddress(OTHER), true);
  assert.equal(isWalletAddress(SHORT), false, '31 bytes');
  assert.equal(isWalletAddress(base58(new Array(32).fill(255))), true);
  assert.equal(isWalletAddress(base58([0, ...new Array(31).fill(7)])), true, 'a leading zero byte is a 1');
  assert.equal(isWalletAddress(MAKER.replace('C', '0')), false, 'not base58');
  assert.equal(isWalletAddress('vg_7e6d59'), false);
});

test('arguments are refused before anything is read', async () => {
  const cases = [
    [{network: 'devnet'}, /network must be mainnet or testnet/],
    [{id: 'lp vg'}, /token ID must be 1 to 128 letters/],
    [{id: 'x'.repeat(129)}, /token ID must be 1 to 128/],
    [{maker: SHORT}, /maker \(--maker\) must be a wallet address/],
    [{maker: undefined}, /must be a wallet address/],
    [{date: '1 Dec 2026'}, /date \(--date\) must be written like 2026-12-01/],
    [{origin: 'https://evil.example'}, /must be https:\/\/explorer\.xerisweb\.com or http:\/\/localhost:<port>/],
    [{origin: 'http://localhost:8770/'}, /--origin/],
    [{origin: 'http://localhost:99999'}, /--origin/],
  ];
  for (const [fields, message] of cases) {
    const {fetch, reads} = standIn({});
    const result = await listEntry(ask({...fields, fetch}));
    assert.equal(result.status, 'refused', JSON.stringify(fields));
    assert.match(result.lines.join('\n'), message);
    assert.equal(reads.length, 0, JSON.stringify(fields));
  }
  // The preview is allowed.
  const {fetch, reads} = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow({mint_authority: MAKER})]}});
  assert.equal((await listEntry(ask({origin: 'http://localhost:8770', fetch}))).status, 'ok');
  assert.equal(reads[0].url, `http://localhost:8770/networks/mainnet${tokenPath('lp_vg_7e6d59')}`);
});

test('a token the network does not have, or another token in the answer, is not found', async () => {
  for (const data of [[], [tokenRow({token_id: 'lp_vg_7e6d5a'})]]) {
    const {fetch} = standIn({[tokenPath('lp_vg_7e6d59')]: {data}});
    const result = await listEntry(ask({fetch}));
    assert.equal(result.status, 'refused');
    assert.deepEqual(result.lines, ['No token with the ID "lp_vg_7e6d59" on mainnet.', 'If it was made in the last minute, try again in 30 seconds.']);
  }
});

test('a wallet holding the right to issue more must be the maker: one read, and the line', async () => {
  const {fetch, reads} = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow({mint_authority: MAKER})]}});
  const result = await listEntry(ask({fetch}));
  assert.equal(result.status, 'ok');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].options.cache, 'no-store');
  assert.ok(reads[0].options.signal instanceof AbortSignal);
  assert.equal(READ_LIMIT_MS, 20000);
  assert.equal(result.lines[2], '  Right to issue more: the wallet you gave.');
  const other = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow({mint_authority: OTHER})]}});
  const refused = await listEntry(ask({fetch: other.fetch}));
  assert.equal(refused.status, 'refused');
  assert.deepEqual(refused.lines, [`The right to issue more is held by wallet ${OTHER}, not by the wallet you gave.`]);
});

test('a launch token: two reads, one after the other, and the printed line', async () => {
  const {fetch, reads, most} = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow()]}, '/v2/contract/vg_7e6d59': launchRecord()});
  const result = await listEntry(ask({fetch}));
  assert.equal(result.status, 'ok');
  assert.equal(reads.length, 2);
  assert.equal(most(), 1, 'never two reads at once');
  assert.equal(reads[1].url, `${ORIGIN}/networks/mainnet/v2/contract/vg_7e6d59`);
  assert.deepEqual(result.lines, [
    'Token lp_vg_7e6d59 on mainnet, read just now from https://explorer.xerisweb.com',
    '  Symbol "VG", name "Village Green", decimals 9',
    '  Right to issue more: launch contract vg_7e6d59, which names this token and was started by the wallet you gave.',
    'Add this line at the end of the "mainnet" list in data/verified-tokens.json (put a comma after the line before it):',
    '  {"token_id": "lp_vg_7e6d59", "kind": "checked", "symbol": "VG", "name": "Village Green", "decimals": 9, "mint_authority": "vg_7e6d59", "added": "2026-12-01"}',
  ]);
  assert.deepEqual(JSON.parse(result.lines[4]), result.entry);
});

test('a launch contract that names another token, was started by another wallet, or is not a launch is refused', async () => {
  const cases = [
    [launchRecord({token_id: 'lp_copy_123456'}), 'Launch contract vg_7e6d59 belongs to token "lp_copy_123456", not to lp_vg_7e6d59.'],
    [launchRecord({creator: OTHER}), `Launch contract vg_7e6d59 was started by wallet "${OTHER}", not by the wallet you gave.`],
    [launchRecord({}, 'Swap'), 'The right to issue more is held by a "Swap" contract. Check this token by hand.'],
    [undefined, 'The right to issue more is held by vg_7e6d59, which the network does not know as a contract. Check this token by hand.'],
  ];
  for (const [record, line] of cases) {
    const {fetch} = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow()]}, '/v2/contract/vg_7e6d59': record});
    const result = await listEntry(ask({fetch}));
    assert.equal(result.status, 'refused');
    assert.deepEqual(result.lines, [line]);
  }
});

test('chain text with terminal controls or direction marks is printed only escaped', async () => {
  const name = 'Village \u001b[31mGreen‮';
  const {fetch} = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow({name, mint_authority: MAKER})]}});
  const result = await listEntry(ask({fetch}));
  assert.equal(result.status, 'ok');
  for (const line of result.lines) assert.match(line, /^[\x20-\x7e]*$/, line);
  assert.equal(result.lines[1], '  Symbol "VG", name "Village \\u001b[31mGreen\\u202e", decimals 9');
  assert.equal(JSON.parse(result.lines[4]).name, name, 'the printed line still holds the exact name');
  // A refusal that repeats chain text escapes it too.
  const other = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow()]}, '/v2/contract/vg_7e6d59': launchRecord({token_id: 'lp_\u001b[2J'})});
  const refused = await listEntry(ask({fetch: other.fetch}));
  assert.deepEqual(refused.lines, ['Launch contract vg_7e6d59 belongs to token "lp_\\u001b[2J", not to lp_vg_7e6d59.']);
});

test('the printed line is checked by the build, with the line added to the real file', async () => {
  const {fetch} = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow()]}, '/v2/contract/vg_7e6d59': launchRecord()});
  let seen;
  const result = await listEntry(ask({fetch, check: document => { seen = document; return buildCheck(document); }}));
  assert.equal(result.status, 'ok', result.lines.join('\n'));
  const shipped = JSON.parse(readFileSync(new URL('../data/verified-tokens.json', import.meta.url), 'utf8'));
  assert.deepEqual(seen.networks.mainnet, [...shipped.networks.mainnet, JSON.parse(result.lines[4].trim())]);
  assert.deepEqual(seen.networks.testnet, shipped.networks.testnet);
  // A name the build refuses: its message is printed and no line is.
  const marked = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow({name: 'Checked by Xeris Coin'})]}, '/v2/contract/vg_7e6d59': launchRecord()});
  const refused = await listEntry(ask({fetch: marked.fetch, check: buildCheck}));
  assert.equal(refused.status, 'refused');
  assert.equal(refused.lines.length, 1);
  assert.match(refused.lines[0], /^The build would refuse this line: mainnet entry 3 \(lp_vg_7e6d59\): the name 'Checked by Xeris Coin' uses the words of a Xeris mark/);
});

test('Testnet reads the token with token_id=', async () => {
  const path = '/v2/tokens?token_id=lp_vg_7e6d59';
  const {fetch, reads} = standIn({[path]: {data: [tokenRow({token_id: 'lp_other'}), tokenRow()]}, '/v2/contract/vg_7e6d59': launchRecord()});
  const result = await listEntry(ask({network: 'testnet', fetch}));
  assert.equal(result.status, 'ok');
  assert.equal(reads[0].url, `${ORIGIN}/networks/testnet${path}`);
  assert.equal(result.lines[3], 'Add this line at the end of the "testnet" list in data/verified-tokens.json (put a comma after the line before it):');
});

test('a read that fails is "unreachable", with no line printed', async () => {
  const failures = [
    {[tokenPath('lp_vg_7e6d59')]: new TypeError('fetch failed')},
    {[tokenPath('lp_vg_7e6d59')]: json({error: 'busy'}, 503)},
    {[tokenPath('lp_vg_7e6d59')]: {status: 200, ok: true, json: async () => { throw new SyntaxError('bad'); }}},
    {[tokenPath('lp_vg_7e6d59')]: {error: 'odd'}},
    {[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow()]}, '/v2/contract/vg_7e6d59': new DOMException('timed out', 'TimeoutError')},
  ];
  for (const answers of failures) {
    const {fetch} = standIn(answers);
    const result = await listEntry(ask({fetch, check: () => assert.fail('nothing is checked')}));
    assert.equal(result.status, 'unreachable');
    assert.deepEqual(result.lines, ['The network could not be reached. Nothing was checked.']);
  }
});

test('the command line prints the lines and exits 0, 1 or 2', async () => {
  const printed = [];
  const print = line => printed.push(line);
  const ok = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow({mint_authority: MAKER})]}});
  assert.equal(await main(['mainnet', 'lp_vg_7e6d59', '--maker', MAKER, '--date', '2026-12-01'], {print, env: {}, fetch: ok.fetch, check: accept}), 0);
  assert.equal(printed.length, 5);
  assert.equal(await main(['mainnet', 'lp_vg_7e6d59', '--maker'], {print, env: {}}), 1);
  assert.equal(await main(['mainnet', 'lp_vg_7e6d59', '--maker', MAKER, '--maker', MAKER], {print, env: {}}), 1);
  const down = standIn(() => new TypeError('fetch failed'));
  assert.equal(await main(['testnet', 'lp_vg_7e6d59', '--maker', MAKER], {print, env: {}, fetch: down.fetch}), 2);
  // SITE_ORIGIN from the environment is held to the same rule.
  const none = standIn({});
  assert.equal(await main(['mainnet', 'lp_vg_7e6d59', '--maker', MAKER], {print, env: {SITE_ORIGIN: 'https://evil.example'}, fetch: none.fetch}), 1);
  assert.equal(none.reads.length, 0);
});

test('a first row in the room just below the ID: one page of rows is read before the token is called missing', async () => {
  const id = 'lp_vg_7e6d59';
  const gap = 'lp_vg_7e6d58' + '\u{10FFFF}'.repeat(40);
  const widePath = `/v2/tokens?limit=${EXACT_SCAN}&after=${encodeURIComponent(justBelow(id))}`;
  // The token follows the row in the gap: it is found, in two reads.
  const found = standIn({[tokenPath(id)]: {data: [tokenRow({token_id: gap})]}, [widePath]: {data: [tokenRow({token_id: gap}), tokenRow({mint_authority: MAKER})]}});
  const ok = await listEntry(ask({fetch: found.fetch}));
  assert.equal(ok.status, 'ok');
  assert.equal(ok.entry.token_id, id);
  assert.equal(found.reads.length, 2);
  // A row past the ID, or a short page with nothing after it, proves it absent.
  for (const wide of [{data: [tokenRow({token_id: gap}), tokenRow({token_id: 'lp_vg_7e6d5a'})], next_after: 'x'}, {data: [tokenRow({token_id: gap})], next_after: null}]) {
    const {fetch} = standIn({[tokenPath(id)]: {data: [tokenRow({token_id: gap})]}, [widePath]: wide});
    assert.deepEqual((await listEntry(ask({fetch}))).lines, ['No token with the ID "lp_vg_7e6d59" on mainnet.', 'If it was made in the last minute, try again in 30 seconds.']);
  }
  // A full page of rows in the gap that goes on: never "no such token", which trying again would not change.
  const wall = Array.from({length: EXACT_SCAN}, (_, i) => tokenRow({token_id: gap + String(i).padStart(3, '0')}));
  const {fetch} = standIn({[tokenPath(id)]: {data: [tokenRow({token_id: gap})]}, [widePath]: {data: wall, next_after: wall.at(-1).token_id}});
  const result = await listEntry(ask({fetch, check: () => assert.fail('nothing is checked')}));
  assert.equal(result.status, 'refused');
  assert.match(result.lines.at(-1), /Check this token by hand\.$/);
  assert.doesNotMatch(result.lines.join(' '), /No token with the ID|try again/);
  // A first row that sorts after the ID is the only read.
  const after = standIn({[tokenPath(id)]: {data: [tokenRow({token_id: 'lp_vg_7e6d5a'})]}});
  assert.equal((await listEntry(ask({fetch: after.fetch}))).status, 'refused');
  assert.equal(after.reads.length, 1);
});

test('a site that refuses the read itself (an older build) is told apart from a network that cannot be reached', async () => {
  for (const status of [400, 403, 405, 414]) {
    const {fetch} = standIn({[tokenPath('lp_vg_7e6d59')]: json({error: 'Unsupported read-only explorer request'}, status)});
    const result = await listEntry(ask({fetch, check: () => assert.fail('nothing is checked')}));
    assert.equal(result.status, 'refused');
    assert.deepEqual(result.lines, [`The site at ${ORIGIN} refused the read (answer ${status}); it may be older than this script. Deploy main first.`, 'Nothing was checked.']);
  }
  // The launch contract's read is held to the same rule.
  const {fetch} = standIn({[tokenPath('lp_vg_7e6d59')]: {data: [tokenRow()]}, '/v2/contract/vg_7e6d59': json({error: 'no'}, 400)});
  assert.match((await listEntry(ask({fetch}))).lines[0], /refused the read \(answer 400\)/);
  // A busy site (429) or a missing route (404) is still "could not be reached", exit 2.
  for (const status of [404, 429]) {
    const busy = standIn({[tokenPath('lp_vg_7e6d59')]: json({error: 'busy'}, status)});
    assert.equal((await listEntry(ask({fetch: busy.fetch}))).status, 'unreachable');
  }
  const printed = [];
  const old = standIn(() => json({error: 'Unsupported read-only explorer request'}, 400));
  assert.equal(await main(['mainnet', 'xrs_native', '--maker', MAKER], {print: line => printed.push(line), env: {}, fetch: old.fetch}), 1);
  assert.match(printed[0], /Deploy main first\.$/);
});

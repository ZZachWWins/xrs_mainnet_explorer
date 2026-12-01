#!/usr/bin/env node
// For the site's owner, on their own machine: checks a token on the network and prints the line
// that puts it on the Xeris list (data/verified-tokens.json), or why it may not go there.
//
//   node scripts/list-entry.mjs <mainnet|testnet> <token_id> --maker <wallet> [--date 2026-12-01] [--origin <url>]
//
// It reads the token through the site's own proxy, then, when the right to issue more is held by a
// contract, that contract: a launch contract must name this token and have been started by the wallet
// given. The line it prints is then checked by build.py's own checker, with the line added to the real
// file, so a line it prints is one the build accepts. Every line it prints holds only printable ASCII:
// chain text is written as JSON, with every other character as \uXXXX, so a name cannot drive or
// reorder the terminal. Exit codes: 0 the line is printed, 1 refused (also when the site refuses the
// read itself, as a site older than this script does), 2 the network could not be read.
// English only, and never part of the published site.
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {justBelow, sortsBefore} from '../src/token-ids.mjs';
import {SITE_ORIGIN} from '../src/link-preview.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const LOCAL_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{0,4}$/;
/** How long one read may take, in ms. */
export const READ_LIMIT_MS = 20000;
const UNREACHABLE = 'The network could not be reached. Nothing was checked.';
/** How many rows the exact read takes past IDs that sit between its cursor and the token (explorer-api.mjs's EXACT_SCAN). */
export const EXACT_SCAN = 100;

/** True for 32 bytes written in base58 (build.py's is_wallet_address). */
export function isWalletAddress(text) {
  if (typeof text !== 'string' || text.length < 32 || text.length > 44 || [...text].some(c => !BASE58.includes(c))) return false;
  let number = 0n;
  for (const c of text) number = number * 58n + BigInt(BASE58.indexOf(c));
  const zeros = text.length - text.replace(/^1+/, '').length;
  return zeros + Math.ceil(number.toString(2).replace(/^0$/, '').length / 8) === 32;
}

/** The text as printable ASCII: JSON escaping, then every character outside space to '~' as \uXXXX. */
export const ascii = text => text.replace(/[^\x20-\x7e]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
/** Chain text in double quotes, as JSON writes it, in printable ASCII. */
export const quoted = value => ascii(JSON.stringify(String(value)));

/** Today's date where the owner is, written like 2026-12-01. */
const localDate = (now = new Date()) =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

/** The reason the arguments cannot be used, or null. Nothing is read before they pass. */
function argumentProblem({network, id, maker, date, origin}) {
  if (network !== 'mainnet' && network !== 'testnet') return 'The network must be mainnet or testnet.';
  if (typeof id !== 'string' || !ID.test(id)) return 'The token ID must be 1 to 128 letters, digits, _ or -.';
  if (!isWalletAddress(maker)) return 'The maker (--maker) must be a wallet address: 32 bytes written in base58.';
  if (date !== undefined && (typeof date !== 'string' || !DATE.test(date))) return 'The date (--date) must be written like 2026-12-01.';
  if (origin !== SITE_ORIGIN && !(typeof origin === 'string' && LOCAL_ORIGIN.test(origin) && Number(origin.split(':')[2]) <= 65535)) {
    return `The site (--origin) must be ${SITE_ORIGIN} or http://localhost:<port> for the preview.`;
  }
  return null;
}

class Unreachable extends Error {}
/** The site answered a read with a refusal of its own (a 4xx other than 404 or 429): no network read was made. */
class SiteRefused extends Error {
  constructor(status) { super(`HTTP ${status}`); this.status = status; }
}
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Checks one token and builds its line for the Xeris list.
 * `fetch` reads (one at a time, `cache: 'no-store'`, READ_LIMIT_MS each); `check(document)` is build.py's checker
 * over the whole file with the line added, answering {ok: true} or {ok: false, error}; `readList()` gives the file's
 * text. Answers {status: 'ok' | 'refused' | 'unreachable', lines, entry?}; every line is printable ASCII.
 */
export async function listEntry({network, id, maker, date, origin = SITE_ORIGIN, fetch = globalThis.fetch, check = buildCheck,
  readList = () => readFileSync(join(ROOT, 'data/verified-tokens.json'), 'utf8'), now = () => new Date()}) {
  const refused = (...lines) => ({status: 'refused', lines: lines.map(ascii)});
  const problem = argumentProblem({network, id, maker, date, origin});
  if (problem) return refused(problem);

  const read = async (path, {missingIsNull = false} = {}) => {
    let response, body;
    try {
      response = await fetch(`${origin}/networks/${network}${path}`, {cache: 'no-store', signal: AbortSignal.timeout(READ_LIMIT_MS)});
      if (missingIsNull && response.status === 404) return null;
      const status = Number(response.status);
      if (status >= 400 && status < 500 && status !== 404 && status !== 429) throw new SiteRefused(status);
      if (!response.ok) throw new Unreachable();
      body = await response.json();
    } catch (cause) {
      if (cause instanceof SiteRefused) throw cause;
      throw new Unreachable();
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Unreachable();
    return body;
  };

  try {
    // The token, read as the site reads one token.
    const answer = await read(network === 'testnet' ? `/v2/tokens?token_id=${encodeURIComponent(id)}`
      : `/v2/tokens?limit=1&after=${encodeURIComponent(justBelow(id))}`);
    if (!Array.isArray(answer.data)) throw new Unreachable();
    const missing = () => refused(`No token with the ID "${id}" on ${network}.`, 'If it was made in the last minute, try again in 30 seconds.');
    let row;
    if (network === 'testnet') {
      row = answer.data.find(entry => entry?.token_id === id);
      if (!row) return missing();
    } else {
      // As the site's exact read: the first row after the cursor just below the ID is the token, or it does not exist.
      if (!answer.data.length) return missing();
      row = answer.data[0];
      if (!plainObject(row) || typeof row.token_id !== 'string') throw new Unreachable();
      if (row.token_id !== id) {
        // A first row that sorts before the ID sits in the room the cursor leaves: the token may still follow it, so
        // one page of rows is read before the token is called missing.
        if (!sortsBefore(row.token_id, id)) return missing();
        const wide = await read(`/v2/tokens?limit=${EXACT_SCAN}&after=${encodeURIComponent(justBelow(id))}`);
        if (!Array.isArray(wide.data) || !wide.data.every(entry => plainObject(entry) && typeof entry.token_id === 'string')) throw new Unreachable();
        row = wide.data.find(entry => entry.token_id === id);
        if (!row) {
          // A row past the ID proves it absent, and so does a short page when the node says nothing follows.
          if (wide.data.some(entry => !sortsBefore(entry.token_id, id)) || wide.data.length < EXACT_SCAN && wide.next_after == null) return missing();
          return refused(`The network lists more than ${EXACT_SCAN} IDs just below ${id}, so it could not be read exactly. Check this token by hand.`);
        }
      }
    }
    if (!plainObject(row)) throw new Unreachable();
    const {symbol, name, decimals, mint_authority: authority} = row;
    if (typeof symbol !== 'string' || typeof name !== 'string' || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      return refused(`The network's answer for ${id} has no readable symbol, name or decimals. Check this token by hand.`);
    }
    let held;
    if (authority == null || authority === '') {
      return refused('No one holds the right to issue more of this token, and every entry on the list names who does.');
    } else if (isWalletAddress(authority)) {
      if (authority !== maker) return refused(`The right to issue more is held by wallet ${authority}, not by the wallet you gave.`);
      held = 'Right to issue more: the wallet you gave.';
    } else if (typeof authority === 'string' && ID.test(authority)) {
      // The launch contract's own record must name this token and the maker's wallet.
      const record = await read(`/v2/contract/${encodeURIComponent(authority)}`, {missingIsNull: true});
      const contract = record && (record.contract || record.data);
      if (!contract || typeof contract !== 'object') {
        return refused(`The right to issue more is held by ${authority}, which the network does not know as a contract. Check this token by hand.`);
      }
      const type = contract.contract_type;
      if (type !== 'Launchpad') {
        return refused(`The right to issue more is held by a ${typeof type === 'string' ? quoted(type) : 'unnamed'} contract. Check this token by hand.`);
      }
      const launch = contract.state?.Launchpad ?? {};
      if (launch.token_id !== id) {
        return refused(`Launch contract ${authority} belongs to token ${typeof launch.token_id === 'string' ? quoted(launch.token_id) : '(none given)'}, not to ${id}.`);
      }
      if (launch.creator !== maker) {
        return refused(`Launch contract ${authority} was started by wallet ${typeof launch.creator === 'string' ? quoted(launch.creator) : '(none given)'}, not by the wallet you gave.`);
      }
      held = `Right to issue more: launch contract ${authority}, which names this token and was started by the wallet you gave.`;
    } else {
      return refused(`The right to issue more is held by ${quoted(authority)}, which is neither a wallet nor a contract ID. Check this token by hand.`);
    }

    // The line, in the file's key order, checked by the build's own rules with the line added to the real file.
    const entry = {token_id: id, kind: 'checked', symbol, name, decimals, mint_authority: authority, added: date ?? localDate(now())};
    let document;
    try {
      document = JSON.parse(readList());
      document.networks[network].push(entry);
    } catch {
      return refused('data/verified-tokens.json could not be read as the Xeris list. Run python3 build.py to see why.');
    }
    const verdict = check(document);
    if (!verdict?.ok) return refused(`The build would refuse this line: ${verdict?.error ?? 'no reason given'}`);
    // Written as the file writes its lines: a space after each colon and comma.
    const line = '{' + Object.entries(entry).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(', ') + '}';
    return {status: 'ok', entry, lines: [
      `Token ${id} on ${network}, read just now from ${origin}`,
      `  Symbol ${quoted(symbol)}, name ${quoted(name)}, decimals ${decimals}`,
      `  ${held}`,
      `Add this line at the end of the "${network}" list in data/verified-tokens.json (put a comma after the line before it):`,
      `  ${line}`,
    ].map(ascii)};
  } catch (cause) {
    if (cause instanceof Unreachable) return {status: 'unreachable', lines: [UNREACHABLE]};
    if (cause instanceof SiteRefused) {
      return refused(`The site at ${origin} refused the read (answer ${cause.status}); it may be older than this script. Deploy main first.`,
        'Nothing was checked.');
    }
    throw cause;
  }
}

/** build.py's check_verified_tokens over the whole document, in a separate Python run: {ok: true} or {ok: false, error}. */
export function buildCheck(document, {root = ROOT} = {}) {
  const program = 'import json, sys\nsys.path.insert(0, sys.argv[1])\nimport build\n'
    + 'try:\n    build.check_verified_tokens(sys.stdin.read())\n    print(json.dumps({"ok": True}))\n'
    + 'except ValueError as error:\n    print(json.dumps({"ok": False, "error": str(error)}))\n';
  const run = spawnSync('python3', ['-I', '-B', '-c', program, root], {input: JSON.stringify(document, null, 2), encoding: 'utf8'});
  if (run.status !== 0) return {ok: false, error: `build.py could not run (${(run.stderr || '').trim().split('\n').pop()})`};
  return JSON.parse(run.stdout);
}

/** The command line: arguments in, lines printed, exit code 0, 1 or 2. */
export async function main(argv, {print = line => process.stdout.write(line + '\n'), env = process.env, ...rest} = {}) {
  const [network, id, ...flags] = argv;
  const options = {};
  for (let i = 0; i < flags.length; i += 2) {
    const key = {'--maker': 'maker', '--date': 'date', '--origin': 'origin'}[flags[i]];
    if (!key || flags[i + 1] === undefined || key in options) {
      print('Use: node scripts/list-entry.mjs <mainnet|testnet> <token_id> --maker <wallet> [--date 2026-12-01] [--origin <url>]');
      return 1;
    }
    options[key] = flags[i + 1];
  }
  const origin = options.origin ?? env.SITE_ORIGIN ?? SITE_ORIGIN;
  const result = await listEntry({network, id, ...options, origin, ...rest});
  for (const line of result.lines) print(line);
  return {ok: 0, refused: 1, unreachable: 2}[result.status];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}

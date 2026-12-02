// Locally, most tests read the committed dist/, so it must be exactly what build.py writes:
// run python3 build.py and commit dist/ whenever this fails. On Netlify the command builds
// first and then runs this suite against that build, so there this check only confirms that
// the build gives the same files every time; it does not guard the committed dist/.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Every file under directory, as paths relative to it with "/" between parts. Names that start with a dot (a build's half-written files) are left out. */
export function filesUnder(directory, prefix = '') {
  const found = [];
  for (const entry of readdirSync(join(directory, prefix), {withFileTypes: true})) {
    if (entry.name.startsWith('.')) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...filesUnder(directory, relative));
    else if (entry.isFile()) found.push(relative);
  }
  return found.sort();
}

/** The differences between a fresh build and the committed one, each as one line naming the file. */
export function differences(fresh, committed) {
  const built = filesUnder(fresh), kept = filesUnder(committed), lines = [];
  for (const name of built) if (!kept.includes(name)) lines.push(`dist/${name} is missing`);
  for (const name of kept) if (!built.includes(name)) lines.push(`dist/${name} is not written by build.py (delete it)`);
  for (const name of built) if (kept.includes(name) && !readFileSync(join(fresh, name)).equals(readFileSync(join(committed, name)))) lines.push(`dist/${name} differs`);
  return lines;
}

test('the comparison names every file that is missing, extra or different', () => {
  const a = mkdtempSync(join(tmpdir(), 'xeris-dist-a-')), b = mkdtempSync(join(tmpdir(), 'xeris-dist-b-'));
  const write = (dir, name, text) => { mkdirSync(dirname(join(dir, name)), {recursive: true}); writeFileSync(join(dir, name), text); };
  try {
    write(a, 'same.txt', 'x'); write(b, 'same.txt', 'x'); write(a, 'sub/changed.js', '1'); write(b, 'sub/changed.js', '2');
    write(a, 'new.css', ''); write(b, 'old.css', ''); write(b, '.half.tmp', '');
    assert.deepEqual(differences(a, b), ['dist/new.css is missing', 'dist/old.css is not written by build.py (delete it)', 'dist/sub/changed.js differs']);
    assert.deepEqual(differences(a, a), []);
  } finally { rmSync(a, {recursive: true, force: true}); rmSync(b, {recursive: true, force: true}); }
});

test('the committed dist/ is exactly what build.py writes', () => {
  const out = mkdtempSync(join(tmpdir(), 'xeris-dist-'));
  try {
    const run = spawnSync('python3', ['-B', join(ROOT, 'build.py'), '--out', out], {encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    const lines = differences(out, join(ROOT, 'dist'));
    assert.deepEqual(lines, [], `dist/ is stale: run python3 build.py and commit dist/.\n${lines.join('\n')}`);
  } finally { rmSync(out, {recursive: true, force: true}); }
});

test('a reused hosting output removes the obsolete deployment config without hiding other extra files', () => {
  const out = mkdtempSync(join(tmpdir(), 'xeris-host-output-'));
  const config = readFileSync(join(ROOT, 'netlify.toml'));
  try {
    writeFileSync(join(out, 'netlify.toml'), config);
    writeFileSync(join(out, 'unexpected.txt'), 'still reported by the comparison');
    const run = spawnSync('python3', ['-B', join(ROOT, 'build.py'), '--out', out], {encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(join(out, 'netlify.toml')), false);
    assert.ok(existsSync(join(out, 'unexpected.txt')));
    assert.deepEqual(readFileSync(join(ROOT, 'netlify.toml')), config);
    assert.deepEqual(differences(join(ROOT, 'dist'), out), ['dist/unexpected.txt is not written by build.py (delete it)']);
  } finally { rmSync(out, {recursive: true, force: true}); }
});

test('the Netlify build tests what it has just built, so a failing test keeps the previous deploy', () => {
  const build = readFileSync(join(ROOT, 'netlify.toml'), 'utf8').replace(/^\s*#.*$/gm, '').split(/^\[build\]\s*$/m)[1].split(/^\[/m)[0];
  assert.match(build, /^\s*command = "python3 build\.py && npm test"\s*$/m);
  assert.match(build, /^\s*publish = "dist"\s*$/m);
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
  assert.match(scripts.test, /^node --test /, 'npm test needs nothing but Node');
  assert.ok(existsSync(join(ROOT, 'package-lock.json')), 'Netlify installs the pinned dependency from the lock file');
});

test('every module the published site imports is published too', () => {
  // A module copied to dist/ whose import names a file that was not copied stops the whole
  // page from starting, and no other check notices: the source tree has the file.
  const dist = join(ROOT, 'dist'), missing = [];
  for (const name of filesUnder(dist).filter(file => /\.m?js$/.test(file) && !file.startsWith('assets/'))) {
    const text = readFileSync(join(dist, name), 'utf8');
    for (const match of text.matchAll(/(?:^|[;\n])\s*(?:import|export)\s[^'"`;]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const target = (match[1] || match[2]).split('?')[0];
      const file = join(dirname(name), target).replace(/\\/g, '/');
      if (!existsSync(join(dist, file))) missing.push(`dist/${name} imports ${target}, which is not published`);
    }
  }
  assert.deepEqual(missing, []);
});

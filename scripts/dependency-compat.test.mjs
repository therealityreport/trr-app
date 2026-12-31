import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Resolve from each consumer so a different hoisted copy cannot satisfy the check.
const root = fileURLToPath(new URL('../', import.meta.url));
const store = join(root, 'node_modules/.pnpm');
const entries = readdirSync(store);
const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');

function consumers(name, version) {
  const key = name.replace('/', '+') + '@' + version;
  const paths = entries.filter(entry => entry === key || entry.startsWith(key + '_'))
    .map(entry => realpathSync(join(store, entry, 'node_modules', name)));
  assert.ok(paths.length, `Missing installed ${name}@${version}`);
  return [...new Set(paths)];
}

function dependency(parent, name, version) {
  const manifest = join(parent, 'package.json');
  const file = findPackageJSON(name, pathToFileURL(manifest));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, version, `${parent} → ${name}`);
  return createRequire(manifest)(name);
}

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'trr-glob-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '[slug]', 'folder.js'), { recursive: true });
  for (const file of ['[slug]/index.js', '.hidden.js', 'ignored.js']) {
    writeFileSync(join(cwd, file), 'module.exports = 42;');
  }
  return cwd;
}

const globParents = [
  ['rimraf', '5.0.10'],
  ['archiver-utils', '5.0.2'],
  ['exegesis', '4.3.0'],
  ['firebase-tools', '16.0.1'],
  // A deduplicated lock may contain just one of the Sentry plugin versions.
  ...['10.78.0', '10.78.3'].filter(version => lock.includes(`'@sentry/bundler-plugins@${version}'`))
    .map(version => ['@sentry/bundler-plugins', version]),
];
assert.ok(globParents.some(([name]) => name === '@sentry/bundler-plugins'), 'Missing Sentry glob consumer');

for (const [name, version] of globParents) {
  test(`${name}@${version} resolves patched glob and handles dynamic routes`, async t => {
    const cwd = fixture(t);
    const options = { cwd, dot: true, ignore: ['ignored.js'], nodir: true, posix: true };
    const expected = ['.hidden.js', '[slug]/index.js'];
    for (const parent of consumers(name, version)) {
      const glob = dependency(parent, 'glob', '15.0.20');
      assert.deepEqual(glob.sync('**/*', options).sort(), expected);
      assert.deepEqual(glob.globSync('**/*.js', { cwd, nodir: true, posix: true }).sort(), ['[slug]/index.js', 'ignored.js']);
      assert.deepEqual((await glob.glob(['**/*.{js,ts}'], options)).sort(), expected);
      const load = createRequire(join(parent, 'package.json'));
      if (name === 'archiver-utils') {
        assert.deepEqual(load('./file.js').expand(options, '**/*.js').sort(), expected);
      } else if (name === 'exegesis') {
        const { loadControllersSync } = load('./lib/controllers/loadControllers.js');
        assert.equal(loadControllersSync(cwd)['[slug]/index'], 42);
      } else if (name === 'firebase-tools') {
        assert.deepEqual(load('./lib/listFiles.js').listFiles(cwd, ['ignored.js']).sort(), expected);
      } else if (name === '@sentry/bundler-plugins') {
        const { globFiles } = load('./build/cjs/core/glob.js');
        const paths = await globFiles(['**/*.js'], { ...options, posix: false });
        assert.deepEqual(paths.map(file => resolve(file)).sort(), expected.map(file => join(cwd, file)).sort());
      }
    }
  });
}

test('TypeScript ESLint can match default-project files through minimatch', () => {
  for (const parent of consumers('@typescript-eslint/typescript-estree', '8.70.0')) {
    const { minimatch } = dependency(parent, 'minimatch', '11.0.31');
    assert.equal(minimatch('[slug]/.config.ts', '*/**/*.ts', { dot: true }), true);
    assert.equal(minimatch('[slug]/.config.ts', '*/**/*.ts', { dot: false }), false);
    assert.equal(minimatch('[slug]/index.js', '**/*.ts', { dot: true }), false);
  }
});

test('Superstatic loads the native RE2 binding', () => {
  for (const parent of consumers('superstatic', '12.0.0')) {
    const RE2 = dependency(parent, 're2', '1.28.0');
    const route = new RE2('^/shows/[^/]+$');
    assert.ok(route.test('/shows/season'));
    assert.ok(!route.test('/shows/season/details'));
  }
});

test('Firebase CLI starts on the active Node runtime', t => {
  const cwd = fixture(t);
  const cli = realpathSync(join(root, 'node_modules/firebase-tools'));
  const { bin, version } = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'));
  assert.equal(version, '16.0.1');
  const output = execFileSync(process.execPath, [join(cli, bin.firebase), '--version'], {
    cwd, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, CI: 'true', NO_UPDATE_NOTIFIER: '1', XDG_CONFIG_HOME: cwd },
  });
  assert.equal(output.trim(), version);
});

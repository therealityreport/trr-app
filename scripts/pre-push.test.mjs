import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discover, plan, related } from './pre-push.mjs';

test('only known docs and CI files avoid app checks', () => {
  assert.equal(plan([['M', 'docs/ci.md']]).kind, 'docs');
  assert.equal(plan([['M', 'scripts/pre-push.mjs']]).kind, 'ci');
  for (const change of [['D', 'apps/web/src/a.ts'], ['T', 'apps/web/src/a.ts'], ['M', 'pnpm-lock.yaml'],
    ['M', 'apps/web/tests/setup.ts'], ['A', 'apps/web/src/a.d.ts'], ['M', 'unknown']]) {
    assert.equal(plan([['M', 'docs/ci.md'], change]).kind, 'full');
  }
  assert.deepEqual(plan([['M', 'apps/web/src/a.ts'], ['A', 'apps/web/tests/a.test.tsx']]),
    { kind: 'related', source: ['src/a.ts'], tests: ['tests/a.test.tsx'], ci: false });
  assert.equal(plan(Array.from({ length: 13 }, (_, i) => ['A', 'apps/web/src/' + i + '.ts'])).kind, 'full');
});

test('one unmatched file forces fallback despite other hits', async () => {
  const ctx = { config: {}, getRelevantTestSpecifications() {
    return this.config.related[0].endsWith('/a.ts') ? [{ moduleId: '/test.ts' }] : [];
  } };
  assert.equal(await discover(['a.ts', 'b.ts'], ctx), null);
});

test('the installed Vitest graph resolves the web alias', {
  skip: !existsSync('apps/web/node_modules/vitest') && process.env.GITHUB_ACTIONS !== 'true',
}, async () => {
  assert.ok((await related(['src/proxy.ts'])).includes('tests/proxy-routing.test.ts'));
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'trr-push-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, PATH: root + ':' + process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'NODE_TEST_CONTEXT']) delete env[key];
  const run = (cmd, args, input = '') => spawnSync(cmd, args, { cwd: root, env, input, encoding: 'utf8' });
  const git = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (name, data) => writeFileSync(join(root, name), data, { mode: 0o755 });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Fixture');
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'apps/web/src'), { recursive: true });
  copyFileSync(new URL('./pre-push.mjs', import.meta.url), join(root, 'scripts/pre-push.mjs'));
  write('scripts/pre-push.test.mjs', "console.log('ran CI tests')");
  write('gitleaks', '#!/bin/sh\necho "$@" >> .git/scans\nexit "${SCAN_EXIT:-0}"\n');
  write('pnpm', '#!/bin/sh\necho "$@" >> .git/checks\nexit "${CHECK_EXIT:-0}"\n');
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  const base = commit();
  const install = () => run(process.execPath, ['scripts/pre-push.mjs', '--install']);
  const hook = '.git/hooks/pre-push';
  const push = (tip, old = base) => run('./' + hook, ['origin'], 'refs/heads/main ' + tip + ' refs/heads/main ' + old + '\n');
  return { root, env, git, write, commit, base, install, hook, push };
}

test('install is idempotent and leaves other hooks, symlinks and overrides alone', t => {
  const { root, git, write, install, hook } = fixture(t);
  write('.git/hooks/pre-commit', 'keep');
  assert.equal(install().status, 0);
  assert.equal(install().status, 0);
  write(hook, 'custom');
  assert.equal(install().status, 1);
  assert.equal(readFileSync(join(root, hook), 'utf8'), 'custom');
  rmSync(join(root, hook));
  symlinkSync('pre-commit', join(root, hook));
  assert.equal(install().status, 1);
  assert.equal(readFileSync(join(root, '.git/hooks/pre-commit'), 'utf8'), 'keep');
  git('config', 'core.hooksPath', 'custom');
  assert.equal(install().status, 1);
  assert.equal(git('config', '--get', 'core.hooksPath'), 'custom');
});

test('real hook reuses only a clean exact success and always scans the range', t => {
  const { root, env, write, commit, base, install, push, git } = fixture(t);
  assert.equal(install().status, 0);
  write('scripts/pre-push.test.mjs', "console.log('verified fixture')");
  const tip = commit();
  const first = push(tip);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /verified fixture/);
  env.CODEX_TOOL_CALL_ID = 'second-invocation';
  assert.match(push(tip).stdout, /Reused matching success/);
  const scans = readFileSync(join(root, '.git/scans'), 'utf8').trim().split('\n');
  assert.equal(scans.length, 2);
  assert.ok(scans.every(line => line.includes('--redact') && line.includes(base + '..' + tip)));
  env.NODE_ENV = 'test';
  assert.match(push(tip).stdout, /verified fixture/);
  env.SCAN_EXIT = '1';
  assert.equal(push(tip).status, 1);
  delete env.SCAN_EXIT;
  write('.git/trr-pre-push-success', 'invalid');
  assert.match(push(tip).stdout, /verified fixture/);
  assert.equal(push(base).status, 1);
  git('remote', 'add', 'origin', root);
  assert.equal(push(tip, '0'.repeat(40)).status, 0);
  write('untracked', 'unrelated');
  assert.equal(push(tip).status, 1);
  assert.equal(push('0'.repeat(40)).status, 0);
});

test('diff errors block, unresolved source runs full checks, failures never cache', t => {
  const { root, env, write, commit, install, push } = fixture(t);
  assert.equal(install().status, 0);
  write('apps/web/src/a.ts', 'bad  \n');
  assert.equal(push(commit()).status, 1);
  write('apps/web/src/a.ts', 'good\n');
  const tip = commit();
  env.CHECK_EXIT = '1';
  assert.equal(push(tip).status, 1);
  assert.ok(!existsSync(join(root, '.git/trr-pre-push-success')));
  delete env.CHECK_EXIT;
  const result = push(tip);
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(join(root, '.git/checks'), 'utf8'), /run test --maxWorkers=1/);
});

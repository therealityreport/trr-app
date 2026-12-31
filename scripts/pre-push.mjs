#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const hook = '#!/bin/sh\nexec node scripts/pre-push.mjs --hook "$@"\n';
const web = resolve('apps/web');
const config = 'vitest.config.mts';
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const zero = /^0+$/;
const started = performance.now();

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${command} ${args[0]} failed (${result.signal ?? result.status})`);
  return result.stdout;
}
const git = (...args) => run('git', args, true).trimEnd();

function install() {
  // A custom path may be shared with unrelated repositories.
  const custom = spawnSync('git', ['config', '--get', 'core.hooksPath']);
  if (custom.status !== 1) throw Error('Check core.hooksPath. Existing hook configuration left intact.');
  const file = git('rev-parse', '--git-path', 'hooks/pre-push');
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, hook, { flag: 'wx', mode: 0o755 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stat = lstatSync(file);
    if (!stat.isFile() || !(stat.mode & 0o100) || readFileSync(file, 'utf8') !== hook)
      throw Error('Existing pre-push hook left intact. See docs/ci.md for integration.');
  }
  console.log('TRR pre-push installed:', file);
}

export function plan(changes) {
  const source = [], tests = [];
  let ci = false;
  for (const [status, file] of changes) {
    if (/^(?:docs\/.*\.md|README\.md)$/.test(file)) continue;
    if (!['A', 'M'].includes(status)) return { kind: 'full' };
    if (/^(?:scripts\/pre-push(?:\.test)?\.mjs|\.github\/workflows\/web-tests\.yml|\.pre-commit-config\.yaml)$/.test(file)) {
      ci = true;
    } else if (/^apps\/web\/tests\/.+\.test\.tsx?$/.test(file)) {
      tests.push(file.slice(9));
    } else if (/^apps\/web\/src\/.+\.tsx?$/.test(file) && !file.endsWith('.d.ts')) {
      source.push(file.slice(9));
    } else return { kind: 'full' };
  }
  if (source.length + tests.length > 12) return { kind: 'full' };
  if (source.length + tests.length) return { kind: 'related', source, tests, ci };
  return { kind: ci ? 'ci' : 'docs' };
}

// Vitest unions related matches. Check each input so a hit cannot hide a miss.
export async function discover(source, context) {
  const files = new Set();
  for (const file of source) {
    context.config.related = [resolve(web, file)];
    const specs = await context.getRelevantTestSpecifications();
    if (!specs.length) return null;
    for (const spec of specs) files.add(relative(web, spec.moduleId));
  }
  return [...files];
}

export async function related(source) {
  if (!source.length) return [];
  const require = createRequire(join(web, 'package.json'));
  const { createVitest } = await import(pathToFileURL(require.resolve('vitest/node')));
  const context = await createVitest({ root: web, config: join(web, config), watch: false, run: true, maxWorkers: 1 });
  try { return await discover(source, context); }
  finally { await context.close(); }
}

function assertClean(head) {
  if (git('rev-parse', 'HEAD') !== head || git('status', '--porcelain', '--untracked-files=normal'))
    throw Error('Check the outgoing commit in a clean checkout at its tip. Local edits are preserved.');
}

function fingerprint(range, selection) {
  const hash = createHash('sha256');
  const files = [];
  if (selection.kind !== 'ci') {
    files.push('node_modules/.modules.yaml', 'node_modules/.pnpm/lock.yaml');
    for (const name of ['vitest', 'typescript', 'eslint']) files.push(join(web, 'node_modules', name, 'package.json'));
  }
  for (const dir of ['.', web]) {
    for (const name of readdirSync(dir).sort()) {
      if (!/^\.env(?:\.|$)/.test(name)) continue;
      if (!lstatSync(join(dir, name)).isFile()) return null;
      files.push(join(dir, name));
    }
  }
  for (const file of files) {
    try { hash.update(file).update(readFileSync(file)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (selection.kind !== 'ci') return null;
    }
  }
  const pnpm = selection.kind === 'ci' ? null : run('pnpm', ['--version'], true).trim();
  // Per-invocation tracing IDs change on identical checks, even in the same shell.
  const environment = Object.entries(process.env).filter(([key]) => key !== 'CODEX_TOOL_CALL_ID').sort();
  return hash.update(JSON.stringify([range, selection, process.cwd(), process.version, process.arch, process.platform,
    pnpm, environment, readFileSync(import.meta.filename, 'utf8')])).digest('hex');
}

async function verify(base, head) {
  if (!sha.test(base) || !sha.test(head)) throw Error('Expected two full commit IDs');
  assertClean(head);
  git('rev-parse', '--verify', base + '^{commit}');
  if (git('rev-parse', '--is-shallow-repository') !== 'false') throw Error('Fetch complete history first');
  const range = base + '..' + head;
  // Always scan outgoing commits, including secrets removed in a later commit.
  run('gitleaks', ['git', '--redact', '--no-banner', '--log-opts=' + range + ' --diff-merges=first-parent', '.']);
  git('diff', '--check', base, head);
  const fields = git('diff', '--name-status', '-z', '--no-renames', base, head).split('\0');
  const changes = [];
  for (let i = 0; i < fields.length - 1; i += 2) changes.push([fields[i], fields[i + 1]]);
  const selection = git('merge-base', base, head) === base ? plan(changes) : { kind: 'full' };
  console.log('[pre-push]', range, selection.kind);
  if (selection.kind === 'docs') return;
  const file = git('rev-parse', '--git-path', 'trr-pre-push-success');
  const key = fingerprint(range, selection);
  try {
    const [previous, time] = readFileSync(file, 'utf8').split(' ');
    const age = Date.now() - Number(time);
    if (key && previous === key && age >= 0 && age < 30 * 60_000) {
      console.log('[pre-push] Reused matching success');
      return;
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }

  if (selection.kind !== 'related' || selection.ci) run(process.execPath, ['--test', join(import.meta.dirname, 'pre-push.test.mjs')]);
  const pnpm = (...args) => run('pnpm', ['-C', 'apps/web', ...args]);
  let matches = null;
  if (selection.kind === 'related') {
    // Keep Vitest's environment mutations out of lint, test and receipt inputs.
    try {
      matches = JSON.parse(run(process.execPath, [import.meta.filename, '--discover', ...selection.source], true));
    } catch { console.warn('[pre-push] Could not resolve dependencies'); }
  }
  if (matches) {
    pnpm('run', 'lint', ...selection.source, ...selection.tests);
    // These also read files through fs, outside Vitest's module graph.
    pnpm('exec', 'vitest', 'run', '-c', config, '--maxWorkers=1', ...new Set([
      ...matches, ...selection.tests, 'tests/public-route-boundary.test.ts', 'tests/reddit-community-view-page.test.tsx',
    ]));
  } else if (selection.kind !== 'ci') {
    console.log('[pre-push] Running full web checks');
    pnpm('run', 'generated:check');
    pnpm('run', 'lint');
    pnpm('run', 'typecheck:fandom');
    pnpm('run', 'typecheck');
    pnpm('run', 'test', '--maxWorkers=1');
  }
  assertClean(head);
  if (key !== fingerprint(range, selection)) throw Error('Check inputs changed during verification');
  if (key) writeFileSync(file, key + ' ' + Date.now(), { mode: 0o600 });
}

async function main([mode, remote, tip]) {
  if (process.versions.node.split('.')[0] !== '24') throw Error('Use the supported Node 24 runtime');
  if (git('rev-parse', '--show-prefix')) throw Error('Run from the repository root');
  if (mode === '--install') return install();
  if (mode === '--range') return verify(remote, tip);
  if (mode !== '--hook') throw Error('Use --install or --range BASE_SHA HEAD_SHA');
  for (const line of readFileSync(0, 'utf8').split('\n').filter(Boolean)) {
    const fields = line.split(' ');
    const [, head, , old] = fields;
    if (fields.length !== 4 || !sha.test(head) || !sha.test(old)) throw Error('Invalid pre-push input');
    if (zero.test(head)) continue;
    let base = old;
    if (zero.test(old)) {
      if (remote !== 'origin') throw Error('New refs require a verified origin/main base');
      base = git('ls-remote', '--exit-code', 'origin', 'refs/heads/main').split('\t')[0];
    }
    await verify(base, head);
  }
}

const invoked = process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename;
if (invoked && process.argv[2] === '--discover') {
  console.log(JSON.stringify(await related(process.argv.slice(3))));
} else if (invoked) {
  main(process.argv.slice(2)).catch(error => {
    console.error('[pre-push]', error.message);
    process.exitCode = 1;
  }).finally(() => console.log('[pre-push]', Math.round(performance.now() - started), 'ms'));
}

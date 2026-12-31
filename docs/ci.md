# Web verification

## Before pushing

Use Node 24, the repository's pinned pnpm, a frozen workspace install and
Gitleaks 8.30.1 or compatible v8 with the `git` subcommand. From the root run
`node scripts/pre-push.mjs --install`. Installation is opt-in and repeatable.
Git shares hooks between linked worktrees. Install only when every checkout
used for pushes has the script. The installer refuses an existing custom
hook, symlink or configured `core.hooksPath`. It leaves the commit hook alone.

Keep existing hook managers in charge. If combining checks, have the owner
call `node scripts/pre-push.mjs --hook "$@"` from the repository root and
forward the complete original standard input to **each** hook. Propagate
each failure. Running two commands in sequence against one pipe loses input.
For a single check without installing, use full commit IDs.

```sh
git fetch origin main
node scripts/pre-push.mjs --range "$(git rev-parse origin/main)" "$(git rev-parse HEAD)"
```

- Every non-deletion requires a clean checkout of the outgoing tip and
  complete history. Push distinct tips separately. Fetch a missing base.
  New origin refs use the live origin/main SHA. Other new destinations stop.
- Gitleaks scans the outgoing history with redaction, including intermediate
  commits. Git checks the final diff for whitespace and conflict markers.
  To locate a diff problem locally use `git diff --check BASE HEAD`.
- Markdown under docs and the root README need only these checks. Changes
  to the hook, its tests, Web Tests or the hook setup run the Node fixtures.
- For up to 12 changed web TypeScript source or unit test files, lint those
  files and run changed tests, Vitest-related tests and two tests that read
  source files directly. A missing match for any source, discovery error,
  deletion, unknown input or diverged history selects the full web lint,
  generated checks, both type checks and single-worker unit suite.
  A failing test stops the push. Browser and production builds stay on CI.
- The last successful check can be reused for 30 minutes in the same clean
  checkout. The Git-local receipt records a digest and timestamp only.
  Inputs include both SHAs, check selection, hook code, Node, platform,
  environment, local env files and, for web checks, pnpm and installed
  dependency metadata. Missing dependency evidence disables reuse.
  Gitleaks and the diff check always run. GitHub never reads this receipt.

## GitHub Actions

[Web Tests](../.github/workflows/web-tests.yml) verifies PRs targeting main,
every push to main and manual dispatches. Only an outdated PR run can be
cancelled automatically. The required Node 24 aggregate checks the static,
browser and production build jobs. The Node 26 preview stays observational.

The required static job checks Fandom types. Lint and application types run independently. Only the two Next builds filter the frozen install to the web app and its dependencies. ESLint validates
file contents and TypeScript reuses its incremental project data. Changes to
the lockfile, web configuration, manifest or page routes invalidate the cache.
Unit tests use a separate runner with three isolated workers and up to 64 files per batch
after the generated-file check. Both runtimes
exercise the pinned dependency APIs, native RE2 binding and Firebase CLI.
Keep the scoped overrides in `pnpm-workspace.yaml` and the installed-version
checks in `scripts/dependency-compat.test.mjs` aligned on upgrades.

Two Playwright shards each use two workers and Chromium headless shell. All projects and specs run,
with file order preserved inside each spec. CI uses Turbopack dev servers
and probes the favicon for readiness. Local Playwright keeps webpack.

Each runtime runs `next typegen` and checks the production `tsconfig.json`
in parallel with webpack. This project includes the application sources and
generated route validators. The Node 24 aggregate requires both jobs to pass.
Node 26 checks types in its observational preview. Only the two disposable
Web Tests builds move type checking out of webpack. Local and release builds
keep the built-in Next check. Each build job
restores only its own incremental compiler data, keyed by runtime job,
platform, lockfile, configuration and build inputs. Next includes the server
action encryption key in its webpack cache version. These disposable builds
derive a public fixture from the repository and job name and never serve or
publish their output. Keep this fixture out of releases and deployed apps.
The Node 26 build and its separate type and contract checks can run concurrently. Both remain observational.

## Comparing runs

The three preceding successful PR runs were [49136918040](https://github.com/therealityreport/trr-app/actions/runs/49136918040),
[49071967791](https://github.com/therealityreport/trr-app/actions/runs/49071967791)
and [48649841741](https://github.com/therealityreport/trr-app/actions/runs/48649841741).
Their medians were 272 seconds elapsed, 896 total runner seconds and 18
runner minutes rounded up per job. Median static time was 264 seconds,
including 95 seconds of lint and 71 seconds of unit tests. The browser
step took 185 seconds. These runs covered 41 unit files and one browser
worker. Compare file counts and skips because the app has since changed.

For the 48-file suite, [the single-browser-job baseline](https://github.com/therealityreport/trr-app/actions/runs/52887229108)
took 258 seconds elapsed and 770 runner seconds. [The first green split run](https://github.com/therealityreport/trr-app/actions/runs/52905748159)
took 159 seconds and 712 runner seconds. [The next run](https://github.com/therealityreport/trr-app/actions/runs/52906259149)
reused webpack data and populated the lint and type caches. Compilation fell
from 78 to 42 seconds on Node 24 and from 68 to 30 seconds on Node 26.
Lint and types determined the overall 160 seconds elapsed. Runner time fell
to 664 seconds. All three runs recorded 650 unit passes and 20 browser passes
with five and ten existing skips respectively. The split runs added nine
dependency checks per runtime. Compare cold and warm runs separately because
GitHub isolates pull request caches from the base branch.

For each attempt, use the Actions run's creation and completion timestamps
and the jobs API. Include the preview, setup and aggregate. Keep retries
separate. This reports runner usage and does not estimate an invoice.
Record the new run, commit and comparison on the PR so the measured
revision stays unchanged.

```sh
gh api "repos/therealityreport/trr-app/actions/runs/$RUN_ID/attempts/$ATTEMPT/jobs" --jq '
  [.jobs[] | select(.started_at and .completed_at) |
    ((.completed_at | fromdateiso8601) - (.started_at | fromdateiso8601))] |
  {seconds: add, rounded_minutes: (map(. / 60 | ceil) | add)}'
```

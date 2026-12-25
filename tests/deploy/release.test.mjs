import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
const workflow = readFileSync('.github/workflows/deploy.yml', 'utf8').replaceAll('\r\n', '\n');

test('manual releases dispatch main rather than publishing a local build', async () => {
  assert.equal(scripts.deploy, 'node scripts/deploy/dispatch.mjs');
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.match(workflow, /^  deploy:\n    if: github.ref == 'refs\/heads\/main'/m);
  const { dispatch } = await import('../../scripts/deploy/dispatch.mjs');
  const calls = [];
  const status = dispatch([], {}, (...args) => {
    calls.push(args);
    return { status: 0 };
  });
  assert.equal(status, 0);
  assert.deepEqual(calls, [[
    'gh', ['workflow', 'run', 'deploy.yml', '--ref', 'main'], { stdio: 'inherit' }
  ]]);
});

test('manual deploy rejects dry runs, previews, checks, target overrides and forwarded arguments before spawning', () => {
  assert.equal(scripts.deploy, 'node scripts/deploy/dispatch.mjs');
  for (const [args, env, reason] of [
    [[], { npm_config_dry_run: 'true' }, /dry-run/],
    [[], { npm_config_dry_run: '1' }, /dry-run/],
    [[], { npm_config_dryrun: 'true' }, /dry-run/],
    [[], { Npm_Config_Dry_Run: 'true' }, /dry-run/],
    [[], { npm_config_preview: 'true' }, /does not support --preview/],
    [[], { Npm_Config_Preview: 'true' }, /does not support --preview/],
    [[], { npm_config_check: 'true' }, /does not support --check/],
    [[], { NPM_CONFIG_Check: 'true' }, /does not support --check/],
    [[], { npm_config_ref: 'qa-branch' }, /target/],
    [[], { npm_config_repo: 'other' }, /target/],
    [[], { npm_config_branch: 'qa-branch' }, /target/],
    [[], { npm_config_repository: 'other/repo' }, /target/],
    [[], { npm_config_workflow: 'other.yml' }, /target/],
    [[], { NPM_CONFIG_Ref: 'qa-branch' }, /target/],
    [[], { GH_REPO: 'other/repo' }, /GH_REPO/],
    [[], { Gh_Repo: 'other/repo' }, /GH_REPO/],
    [['--dry-run'], {}, /arguments/],
    [['--preview'], {}, /arguments/],
    [['--check'], {}, /arguments/],
    [['--ref', 'other'], {}, /arguments/],
    [['--repo', 'other/repo'], {}, /arguments/],
    [['extra'], {}, /arguments/]
  ]) {
    // Deny child processes even if the guard regresses. Never invoke a real gh.
    const result = spawnSync(process.execPath, [
      '--permission', '--allow-fs-read=*', 'scripts/deploy/dispatch.mjs', ...args
    ], { env, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stderr, /ERR_ACCESS_DENIED/);
  }
});

test('manual deploy propagates gh failure and fails if the CLI cannot start', async () => {
  assert.equal(scripts.deploy, 'node scripts/deploy/dispatch.mjs');
  const { dispatch } = await import('../../scripts/deploy/dispatch.mjs');
  assert.equal(dispatch([], {}, () => ({ status: 7 })), 7);
  assert.equal(dispatch([], {}, () => ({ status: null, signal: 'SIGTERM' })), 1);
  const missing = new Error('spawnSync gh ENOENT');
  assert.throws(() => dispatch([], {}, () => ({ status: null, error: missing })), /gh ENOENT/);
});

test('a release waits for every gate, and no gate can pass without running its tests', () => {
  const jobs = Object.fromEntries(workflow.slice(workflow.indexOf('\njobs:\n')).split(/^  (?=[\w-]+:\n)/m)
    .slice(1).map(job => [job.slice(0, job.indexOf(':')), job]));
  assert.deepEqual(Object.keys(jobs), ['e2e', 'verify', 'deploy']);
  assert.match(jobs.deploy, /^    needs: \[e2e, verify\]$/m);
  for (const command of ['check', 'test', 'test:deploy']) {
    assert.ok(jobs.verify.includes(`      - run: npm ${command === 'test' ? '' : 'run '}${command}\n`), command);
  }
  // The total comes from the matrix, so adding a shard can't leave tests unrun.
  assert.match(jobs.e2e, /^        shard: \[1, 2, 3, 4\]$/m);
  assert.match(jobs.e2e, /run: npm run test:e2e -- --shard=\$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}$/m);
  assert.doesNotMatch(jobs.e2e + jobs.verify, /continue-on-error|always\(\)|\|\||secrets\./);
  for (const job of Object.values(jobs)) {
    assert.deepEqual(job.match(/^    if: .*$/gm), ["    if: github.ref == 'refs/heads/main'"]);
  }
});

test('push and manual releases share one non-cancelling, fail-closed migration gate', () => {
  assert.match(workflow, /push:\n    branches: \[main\]/);
  assert.match(workflow, /group: deploy-\$\{\{ github.ref \}\}\n  cancel-in-progress: false/);
  const steps = workflow.split(/^      - /m);
  const migrate = steps.findIndex(step => step.includes('run: node scripts/deploy/migrate.mjs'));
  const build = steps.findIndex(step => step.includes('run: npm run build'));
  const publish = steps.findIndex(step => step.includes('uses: cloudflare/wrangler-action'));
  assert.ok(build > 0 && build < migrate && migrate < publish);
  assert.match(steps[migrate - 1], /git\/ref\/heads\/main.*GITHUB_SHA/);
  assert.doesNotMatch(steps[migrate] + steps[publish], /continue-on-error|always\(\)|if:|\|\|/);
  for (const key of ['DATABASE_URL_PROD', 'NEON_API_KEY']) {
    assert.deepEqual(steps.filter(step => step.includes(`secrets.${key}`)), [steps[migrate]]);
  }
  assert.match(steps[migrate], /^          NEON_PRODUCTION_TARGET: \$\{\{ vars\.NEON_PRODUCTION_TARGET \}\}$/m);
  assert.deepEqual(steps.filter(step => step.includes('NEON_PRODUCTION_TARGET')), [steps[migrate]]);
  assert.match(workflow, /BETWIXT_E2E_PGLITE: ''/);
});

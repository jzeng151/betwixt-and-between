import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { yaml } from 'playwright-core/lib/utilsBundle';
import { partition, shardCount } from '../../scripts/e2e-shards.mjs';

const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
const workflow = yaml.parse(readFileSync('.github/workflows/deploy.yml', 'utf8'));
const ci = yaml.parse(readFileSync('.github/workflows/test.yml', 'utf8'));

test('manual releases dispatch main rather than publishing a local build', async () => {
  assert.equal(scripts.deploy, 'node scripts/deploy/dispatch.mjs');
  assert.ok('workflow_dispatch' in workflow.on);
  assert.equal(workflow.jobs.deploy.if, "github.ref == 'refs/heads/main'");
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

function requireSteps(job, commands) {
  assert.ok(!('shell' in (job.defaults?.run ?? {})), 'job overrides the default shell');
  assert.ok(!('continue-on-error' in job));
  for (const step of job.steps) {
    assert.ok(!('if' in step), `conditional step: ${step.run ?? step.uses}`);
    assert.ok(!('continue-on-error' in step));
    assert.ok(!('shell' in step), `shell override: ${step.run ?? step.uses}`);
    assert.doesNotMatch(JSON.stringify(step), /\|\|/);
  }
  for (const command of commands) assert.ok(job.steps.some(step => step.run === command), command);
}

test('a release waits for every gate, and no gate can pass without running its tests', () => {
  for (const file of [workflow, ci]) {
    assert.ok(!('shell' in (file.defaults?.run ?? {})), 'workflow overrides the default shell');
  }
  const { verify, deploy } = workflow.jobs;
  assert.deepEqual(new Set(deploy.needs), new Set(['e2e', 'verify']));
  assert.deepEqual(Object.keys(workflow.jobs).sort(), ['deploy', 'e2e', 'plan', 'verify']);
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job.if, "github.ref == 'refs/heads/main'");
    if (job !== deploy) assert.doesNotMatch(JSON.stringify(job), /secrets\.|always\(\)/);
  }
  requireSteps(verify, ['npm run check', 'npm test', 'npm run test:deploy']);
  requireSteps(ci.jobs.test, ['npm run check', 'npm test', 'npm run test:deploy', 'npm run build', 'npm run size']);
});

test('CI and release run the full generated browser matrix', () => {
  assert.equal(scripts['test:e2e'], 'playwright test');
  for (const { plan, e2e } of [ci.jobs, workflow.jobs]) {
    const generate = 'node scripts/e2e-shards.mjs >> "$GITHUB_OUTPUT"';
    requireSteps(plan, [generate]);
    assert.equal(plan.steps.find(step => step.run === generate).id, 'matrix');
    assert.equal(plan.outputs.shards, '${{ steps.matrix.outputs.shards }}');
    assert.equal(e2e.needs, 'plan');
    assert.deepEqual(e2e.strategy.matrix, { shard: '${{ fromJSON(needs.plan.outputs.shards) }}' });
    assert.equal(e2e.strategy['fail-fast'], false);
    requireSteps(e2e, ['npm run test:e2e']);
    assert.equal(e2e.steps.find(step => step.run === 'npm run test:e2e').env.E2E_SHARD, '${{ matrix.shard }}');
  }
  for (const job of Object.values(ci.jobs)) assert.ok(!('if' in job));
});

test('push and manual releases share one non-cancelling, fail-closed migration gate', () => {
  assert.deepEqual(workflow.on.push.branches, ['main']);
  assert.deepEqual(workflow.concurrency, { group: 'deploy-${{ github.ref }}', 'cancel-in-progress': false });
  const { deploy } = workflow.jobs;
  requireSteps(deploy, ['npm run build']);
  const { steps } = deploy;
  const migrate = steps.findIndex(step => step.run === 'node scripts/deploy/migrate.mjs');
  const build = steps.findIndex(step => step.run === 'npm run build');
  const publish = steps.findIndex(step => step.uses?.startsWith('cloudflare/wrangler-action@'));
  const guard = steps.findIndex(step => step.run === 'node scripts/e2e-build.ts --check-production');
  const size = steps.findIndex(step => step.run === 'npm run size');
  assert.ok(build >= 0 && build < guard && guard < migrate && migrate < publish);
  assert.ok(build < size && size < migrate, 'check the production bundle size after build and before migration');
  assert.equal(steps[migrate - 1].run,
    'test "$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha)" = "$GITHUB_SHA"');
  for (const key of ['DATABASE_URL_PROD', 'NEON_API_KEY']) {
    assert.equal(steps[migrate].env[key], '${{ secrets.' + key + ' }}');
  }
  assert.equal(steps[migrate].env.NEON_PRODUCTION_TARGET, '${{ vars.NEON_PRODUCTION_TARGET }}');
  const target = /DATABASE_URL_PROD|NEON_API_KEY|NEON_PRODUCTION_TARGET/;
  assert.deepEqual(steps.filter(step => target.test(JSON.stringify(step))), [steps[migrate]]);
  assert.equal(deploy.env.BETWIXT_E2E_PGLITE, '');
});

test('the longest spec gets fewer neighbours, including when weights are stale', () => {
  const files = ['c', 'new', 'a', 'heavy', 'b'];
  const weights = { heavy: 40_000, a: 20_000, b: 20_000, c: 10_000, deleted: 60_000 };
  const shards = partition(files, 2, weights);
  assert.deepEqual(shards.map(shard => shard.ms), [50_000, 50_000]);
  assert.deepEqual(shards.flatMap(shard => shard.files).sort(), files.sort());
  assert.deepEqual(partition(files.reverse(), 2, weights), shards);
});

function listTests(shard = '') {
  const result = spawnSync(process.execPath, [
    'node_modules/@playwright/test/cli.js', 'test', '--list', '--reporter=json'
  ], { encoding: 'utf8', env: { ...process.env, CI: 'true', E2E_SHARD: shard }, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  const { config, suites } = JSON.parse(result.stdout);
  assert.equal(config.forbidOnly, true, 'CI must reject focused tests');
  function ids(suite) {
    return [...suite.specs.flatMap(spec => spec.tests.map(test => `${test.projectId}:${spec.id}`)),
      ...(suite.suites ?? []).flatMap(ids)];
  }
  return suites.flatMap(ids);
}

test('CI lists every Playwright test on exactly one shard', () => {
  const all = listTests();
  const plan = spawnSync(process.execPath, ['scripts/e2e-shards.mjs'], { encoding: 'utf8' });
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /^shards=/);
  const shards = JSON.parse(plan.stdout.slice('shards='.length));
  assert.deepEqual(shards, Array.from({ length: shardCount }, (_, i) => i + 1));
  const selected = shards.flatMap(shard => listTests(String(shard)));
  assert.ok(all.length > 0);
  assert.equal(new Set(selected).size, selected.length, 'duplicate tests');
  assert.deepEqual(selected.sort(), all.sort());
});

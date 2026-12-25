import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const source = { branch: 'br-prod', project: 'project', database: 'bet', role: 'writer' };
const host = 'ep-child.c-5.us-east-1.aws.neon.tech';
const uri = `postgresql://writer:synthetic@${host}/bet?sslmode=require&channel_binding=require`;

// Only the control plane is simulated; the separate migration suite uses real PostgreSQL.
function api(fault) {
  const calls = [];
  const parent = { id: source.branch, project_id: source.project, default: true, name: 'production' };
  let child, snapshot, deleted = false;
  async function request(url, init) {
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(origin, 'https://console.neon.tech');
    assert.ok(pathname.startsWith('/api/v2/projects/project/'));
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    const path = pathname.slice('/api/v2/projects/project/'.length);
    const command = `${init.method} ${path}`;
    calls.push(command);
    switch (command) {
      case 'GET branches/br-prod': return Response.json({branch: parent});
      case 'POST branches': {
        const { branch, endpoints } = JSON.parse(init.body);
        assert.equal(branch.parent_id, parent.id);
        assert.equal(branch.init_source, 'parent-data');
        assert.ok(Date.parse(branch.expires_at) > Date.now());
        assert.deepEqual(endpoints, [{ type: 'read_write' }]);
        child = { ...branch, project_id: source.project, id: 'br-child', default: false, current_state: 'ready' };
        return Response.json({ branch: fault === 'parent' ? parent : child,
          endpoints: [{ id: 'ep-child', branch_id: child.id, type: 'read_write', host }],
          operations: [{ id: 'op-1', status: !fault || fault === 'operation' ? 'running' : 'finished' }] });
      }
      case 'GET operations/op-1': return Response.json({ operation: { id: 'op-1', status: fault === 'operation' ? 'failed' : 'finished' } });
      case 'GET branches/br-child': return deleted ? new Response(null, {status: 404}) : Response.json({branch: child});
      case 'GET connection_uri':
        assert.equal(searchParams.get('branch_id'), child.id);
        assert.equal(searchParams.get('database_name'), source.database);
        assert.equal(searchParams.get('role_name'), source.role);
        assert.equal(searchParams.get('pooled'), 'false');
        return Response.json({ uri: fault === 'misroute' ? uri.replace('ep-child', 'ep-other') : uri });
      case 'POST branches/br-prod/snapshot':
        assert.ok(Date.parse(searchParams.get('expires_at')) > Date.now());
        snapshot = { id: 'snap-test', source_branch_id: parent.id, name: searchParams.get('name'), lsn: '0/111',
          expires_at: fault === 'expired' ? '2000-01-01T00:00:00Z' : searchParams.get('expires_at') };
        return Response.json({ snapshot, operations: [] });
      case 'GET snapshots': return Response.json({ snapshots: fault === 'snapshot' ? [] : [snapshot] });
      case 'DELETE branches/br-child':
        if (fault === 'cleanup') return new Response('private error', {status: 500});
        deleted = true;
        return Response.json({ branch: child, operations: [] });
      default: assert.fail(`unexpected request: ${command}`);
    }
  }
  return { calls, request, connect(value) {
    assert.equal(value, uri);
    calls.push('connected');
    return { end() { calls.push('closed'); } };
  } };
}

test('CI command fails closed without a direct Neon connection and redacts invalid input', () => {
  for (const input of ['', 'not-a-url-private', uri.replace('ep-child', 'ep-child-pooler')]) {
    const run = spawnSync(process.execPath, ['scripts/deploy/migrate.mjs'], {
      encoding: 'utf8', env: { DATABASE_URL_PROD: input, NEON_API_KEY: 'not-logged' }
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /DATABASE_URL_PROD/);
    assert.doesNotMatch(run.stderr + run.stdout, /private|synthetic|not-logged/);
  }
});

test('waits for Neon, verifies the snapshot, closes the connection and confirms branch deletion', async () => {
  const { neon } = await import('../../scripts/deploy/neon.mjs');
  const fixture = api();
  const service = neon('fixture', fixture);
  await service.withBranch(source, async (_, id) => {
    assert.equal(id, 'br-child');
    await service.snapshot(source);
    fixture.calls.push('apply');
  });
  const order = ['GET branches/br-prod','POST branches','GET operations/op-1','GET connection_uri',
    'connected','POST branches/br-prod/snapshot','GET snapshots','apply','closed','DELETE branches/br-child','GET branches/br-child'];
  let last = -1;
  for (const item of order) {
    const index = fixture.calls.indexOf(item, last + 1);
    assert.ok(index > last, item);
    last = index;
  }
});

for (const fault of ['parent','operation','misroute','snapshot','expired','cleanup','migration']) {
  test(`Neon ${fault} failure stops release, never deletes production`, async () => {
    const { neon } = await import('../../scripts/deploy/neon.mjs');
    const fixture = api(fault);
    const service = neon('fixture', fixture);
    await assert.rejects(service.withBranch(source, async () => {
      if (fault === 'migration') throw new Error('rehearsal failed');
      await service.snapshot(source);
      fixture.calls.push('apply');
    }), error => !error.message.includes('private error'));
    assert.ok(!fixture.calls.includes('DELETE branches/br-prod'));
    assert.equal(fixture.calls.includes('DELETE branches/br-child'), fault !== 'parent');
    assert.equal(fixture.calls.includes('apply'), fault === 'cleanup');
    if (['parent','operation','misroute'].includes(fault)) assert.ok(!fixture.calls.includes('connected'));
  });
}

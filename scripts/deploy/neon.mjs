import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import postgres from 'postgres';
import { GateError } from './history.mjs';

const expires = hours => new Date(Date.now() + hours * 3600_000).toISOString().split('.')[0] + 'Z';
const validId = id => typeof id === 'string' && /^[a-z0-9-]{1,60}$/.test(id);

function directUrl(value, label) {
  const url = URL.canParse(value) && new URL(value);
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !/^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/.test(url.hostname) || url.hostname.includes('-pooler.') ||
      !url.username || !url.password || url.pathname.length < 2) {
    throw new GateError(`${label} must be a direct Neon database URL`);
  }
  // Do not pass libpq-only parameters (e.g. channel_binding) as server settings.
  url.search = '';
  return url;
}

export function connectNeon(value) {
  const url = directUrl(value, 'DATABASE_URL_PROD');
  return postgres(url.href, { ssl: 'verify-full', max: 1, prepare: false,
    connect_timeout: 15, onnotice() {} });
}

// Neon API v2. Never retry a POST with unknown outcome. Expiry covers runner loss
// and branch creation succeeding without the response making it back to us.
export function neon(key, { request = fetch, connect = connectNeon } = {}) {
  async function api(project, path, method = 'GET', body, allowMissing = false) {
    if (!key) throw new GateError('Set the NEON_API_KEY Actions secret before shipping migrations');
    if (!validId(project)) throw new GateError('Invalid Neon project');
    const response = await request(`https://console.neon.tech/api/v2/projects/${project}/${path}`, {
      method, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
    });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new GateError(`Neon ${method} ${path.split(/[/?]/)[0]} failed: HTTP ${response.status}`);
    return response.status === 204 ? { operations: [] } : response.json();
  }

  async function wait(project, operations) {
    const deadline = Date.now() + 120_000;
    for (let op of operations) {
      while (op.status !== 'finished') {
        if (!validId(op.id) || !['scheduling', 'running'].includes(op.status) || Date.now() > deadline) {
          throw new GateError('Neon operation failed or timed out');
        }
        await sleep(1000);
        op = (await api(project, `operations/${op.id}`)).operation;
      }
    }
  }

  async function withBranch({project, branch, database, role}, run) {
    if (!validId(branch)) throw new GateError('Invalid Neon branch');
    const { branch: parent } = await api(project, `branches/${branch}`);
    if (parent.id !== branch || parent.project_id !== project || !parent.default || parent.name !== 'production') {
      throw new GateError('DATABASE_URL_PROD must point to the default production branch');
    }
    const name = `deploy-check-${randomUUID()}`;
    const created = await api(project, 'branches', 'POST', {
      branch: { parent_id: branch, name, init_source: 'parent-data', expires_at: expires(1) },
      endpoints: [{ type: 'read_write' }]
    });
    const child = created.branch;
    if (!validId(child.id) || child.id === branch || child.default !== false || child.name !== name ||
        child.project_id !== project || child.parent_id !== branch) {
      throw new GateError('Neon did not return the requested temporary branch');
    }
    const path = `branches/${child.id}`;
    try {
      await wait(project, created.operations);
      const { branch: ready } = await api(project, path);
      const endpoint = created.endpoints.find(e => e.branch_id === child.id && e.type === 'read_write');
      if (!endpoint || ready.id !== child.id || ready.current_state !== 'ready' || ready.init_source !== 'parent-data' ||
          ready.parent_id !== branch || ready.default !== false || !(Date.parse(ready.expires_at) > Date.now())) {
        throw new GateError('Temporary Neon branch not ready or not a data copy');
      }
      const params = new URLSearchParams({ branch_id: child.id, endpoint_id: endpoint.id,
        database_name: database, role_name: role, pooled: 'false' });
      const { uri } = await api(project, `connection_uri?${params}`);
      const url = directUrl(uri, 'Rehearsal connection');
      if (url.hostname !== endpoint.host || decodeURIComponent(url.pathname.slice(1)) !== database ||
          decodeURIComponent(url.username) !== role) throw new GateError('Unexpected rehearsal connection');
      const copy = connect(uri);
      try { await run(copy, child.id); } finally { await copy.end(); }
    } finally {
      const removed = await api(project, path, 'DELETE');
      await wait(project, removed.operations);
      if (await api(project, path, 'GET', undefined, true)) throw new GateError('Temporary Neon branch still exists');
    }
  }

  async function snapshot({project, branch}) {
    const name = `pre-deploy-${randomUUID()}`;
    const params = new URLSearchParams({ name, expires_at: expires(48) });
    const created = await api(project, `branches/${branch}/snapshot?${params}`, 'POST');
    await wait(project, created.operations);
    const { snapshots } = await api(project, 'snapshots');
    const found = snapshots.find(s => s.id === created.snapshot.id && s.name === name && s.source_branch_id === branch);
    if (!found?.lsn || !(Date.parse(found.expires_at) > Date.now())) {
      throw new GateError('Pre-migration snapshot not verified');
    }
    console.log(`Verified rollback snapshot: ${name}`);
  }

  return { withBranch, snapshot };
}

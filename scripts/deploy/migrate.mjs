import { pathToFileURL } from 'node:url';
import { appliedCount, GateError, readPlan } from './history.mjs';
import { connectNeon, neon } from './neon.mjs';
import { reference, verifySchema } from './schema.mjs';

async function history(sql, plan) {
  return appliedCount(plan, await sql`select created_at, hash from drizzle.__drizzle_migrations`);
}

function productionTarget(value) {
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,60}\/br-[a-z0-9-]{1,57}\/[^\s/]+$/.test(value)) {
    throw new GateError('Set the NEON_PRODUCTION_TARGET Actions variable to project-id/branch-id/database');
  }
  const [project, branch, database] = value.split('/');
  return { project, branch, database };
}

async function verifyIdentity(sql, target) {
  const [source] = await sql`select current_setting('neon.branch_id') as branch,
    current_setting('neon.project_id') as project, current_database() as database, current_user as role`;
  if (source.project !== target.project || source.branch !== target.branch || source.database !== target.database ||
      (target.role !== undefined && source.role !== target.role)) {
    throw new GateError('Database identity does not match the expected Neon target');
  }
  return source;
}

// Compare the multiset of pre-existing row values, projecting away newly added
// columns. Only one checksum per table leaves Postgres. Repeatable read excludes
// concurrent app writes; this is for the small story database, not a large warehouse.
async function fingerprints(sql, columns) {
  const result = new Map();
  for (const [table, fields] of Object.entries(columns)) {
    const [row] = await sql`select md5(string_agg(digest, ',' order by digest collate "C")) as fingerprint
      from (select md5(row_to_json(original)::text) as digest
        from (select ${sql(fields.map(f => f.name))} from public.${sql(table)}) original) hashes`;
    result.set(table, row.fingerprint);
  }
  return result;
}

async function apply(sql, target, plan, applied, schema) {
  await sql.begin('isolation level repeatable read', async tx => {
    await tx`set local lock_timeout = '5s'`;
    await tx`set local statement_timeout = '60s'`;
    await tx`lock table drizzle.__drizzle_migrations in share row exclusive mode`;
    await verifyIdentity(tx, target);
    if (await history(tx, plan) !== applied) throw new GateError('Migration history changed during rehearsal');
    await verifySchema(tx, schema.before);
    const before = await fingerprints(tx, schema.columns);
    for (const step of plan.slice(applied)) {
      for (const statement of step.statements) await tx.unsafe(statement, [], { simple: false });
      await tx`insert into drizzle.__drizzle_migrations (hash, created_at) values (${step.hash}, ${step.when})`;
    }
    await tx`set constraints all immediate`;
    await verifySchema(tx, schema.after);
    for (const [table, digest] of await fingerprints(tx, schema.columns)) {
      if (before.get(table) !== digest) throw new GateError(`Existing data changed in ${table}`);
    }
    if (await history(tx, plan) !== plan.length) throw new GateError('Incomplete migration history');
  });
  // Re-read the committed state, including after an apparently successful DDL run.
  await verifySchema(sql, schema.after);
  if (await history(sql, plan) !== plan.length) throw new GateError('Migration commit not visible');
}

export async function release(prod, plan, service, expectedTarget) {
  const source = await verifyIdentity(prod, productionTarget(expectedTarget));
  const applied = await history(prod, plan);
  const schema = await reference(plan, applied);
  await verifySchema(prod, schema.before);
  if (applied === plan.length) return 0;
  // Neon branches inherit the database name; isolated local copies have their own names.
  await service.withBranch(source, async (copy, branch, database = source.database) => {
    if (!branch || branch === source.branch) throw new GateError('Unsafe rehearsal target');
    await apply(copy, { ...source, branch, database }, plan, applied, schema);
    await service.snapshot(source);
    await apply(prod, source, plan, applied, schema);
  });
  return plan.length - applied;
}

async function main() {
  const plan = readPlan();
  const prod = connectNeon(process.env.DATABASE_URL_PROD);
  try {
    const count = await release(prod, plan, neon(process.env.NEON_API_KEY), process.env.NEON_PRODUCTION_TARGET);
    console.log(`Production schema verified. Applied ${count} migration(s).`);
  } finally { await prod.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const code = /^[A-Z0-9]{5}$/.test(error.code) ? ` (${error.code})` : '';
    console.error(error instanceof GateError ? error.message : `Migration gate failed${code}; inspect Neon before retrying`);
    process.exitCode = 1;
  });
}

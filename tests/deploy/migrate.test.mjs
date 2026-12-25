import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { migrations, readPlan } from '../../scripts/deploy/history.mjs';
import { release } from '../../scripts/deploy/migrate.mjs';

// Never read application connection strings. Each test owns random databases on loopback.
async function fixture(t) {
  const options = { host: '127.0.0.1', port: Number(process.env.MIGRATION_TEST_PORT ?? 5432),
    username: 'postgres', password: 'disposable-deploy-test', database: 'postgres',
    max: 1, connect_timeout: 4, onnotice() {} };
  const server = postgres(options);
  const databases = [];
  t.after(async () => {
    try {
      for (const { name, sql } of databases) {
        await sql.end();
        await server`drop database ${server(name)}`;
      }
    } finally { await server.end(); }
  });
  async function create() {
    const name = `migration_${randomUUID().replaceAll('-', '')}`;
    await server`create database ${server(name)}`;
    const sql = postgres({ ...options, database: name });
    databases.push({ name, sql });
    await migrate(drizzle(sql), { migrationsFolder: 'drizzle' });
    // Model Neon's identity settings without granting the gate a URL override.
    await sql`select set_config('neon.branch_id', ${databases.length === 1 ? 'br-prod' : 'br-copy'}, false),
      set_config('neon.project_id', 'project', false)`;
    await sql`insert into "user" (name, email) values ('Test', 'fixture@example.invalid')`;
    await sql`insert into stories (user_id, name) select id, 'Second' from "user"`;
    await sql`insert into entities(user_id,type,name) select id,'Character','Keep me' from stories where id<>user_id`;
    return { sql, name };
  }
  const { sql: prod, name } = await create();
  // A single local PG server needs a distinct database for each simulated branch.
  async function withBranch(_, run) {
    const copy = await create();
    await run(copy.sql, 'br-copy', copy.name);
  }
  return { prod, create, withBranch, target: `project/br-prod/${name}` };
}

for (const field of ['branch', 'project', 'database']) {
  test(`a current ledger cannot authorize a different production ${field}`, async t => {
    const { prod, target } = await fixture(t);
    const plan = readPlan();
    if (field === 'branch') await prod`select set_config('neon.branch_id', 'br-dev', false)`;
    if (field === 'project') await prod`select set_config('neon.project_id', 'other', false)`;
    const expected = field === 'database' ? `${target}_other` : target;
    await assert.rejects(release(prod, plan, undefined, expected), /identity/i);
    await prod`select set_config('neon.branch_id', 'br-prod', false), set_config('neon.project_id', 'project', false)`;
    assert.equal(await release(prod, plan, undefined, target), 0);
  });
}

test('a missing or malformed production target blocks a no-op until corrected', async t => {
  const { prod, target } = await fixture(t);
  const plan = readPlan();
  for (const invalid of [undefined, '', 'project//db', '/br-prod/db', 'project/br-prod/',
    'project/br-prod/  ', `${target}/extra`, ` ${target}`, `${target}\n`]) {
    await assert.rejects(release(prod, plan, undefined, invalid), /NEON_PRODUCTION_TARGET/);
  }
  assert.equal(await release(prod, plan, undefined, target), 0);
});

test('a current ledger cannot hide the old account FK, and a repaired retry needs no branch', async t => {
  const { prod, target } = await fixture(t);
  const plan = readPlan();
  await prod.unsafe(`CREATE OR REPLACE FUNCTION public.create_default_story() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN INSERT INTO public.stories(id,user_id,name) VALUES(NEW.id,NEW.id,'My story'); RETURN NEW; END; $$`);
  await prod`alter table intervals drop constraint intervals_story_id_fkey,
    add constraint intervals_user_id_fkey foreign key (user_id) references "user"(id) on delete cascade`;
  await assert.rejects(release(prod, plan, undefined, target), /drift.*intervals/i);
  await prod`alter table intervals drop constraint intervals_user_id_fkey,
    add constraint intervals_story_id_fkey foreign key (user_id) references stories(id) on delete cascade`;
  assert.equal(await release(prod, plan, undefined, target), 0);
});

function pending(sql) {
  const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
  const files = new Map(journal.entries.map(({tag}) => [`${tag}.sql`, readFileSync(`drizzle/${tag}.sql`, 'utf8')]));
  const idx = journal.entries.length;
  const tag = `${String(idx).padStart(4, '0')}_test`;
  journal.entries.push({ idx, tag, when: journal.entries.at(-1).when + 1 });
  return migrations(journal, files.set(`${tag}.sql`, sql));
}

const add = 'alter table entities add column probe text;';
const present = async sql => (await sql`select exists(select from information_schema.columns
  where table_schema='public' and table_name='entities' and column_name='probe') as ok`)[0].ok;

test('release rehearses before snapshot, commits once and checks the next no-op', async t => {
  const { prod, create, target } = await fixture(t);
  const { sql: copy, name } = await create();
  const calls = [];
  const service = {
    async withBranch(source, run) {
      assert.equal(source.branch, 'br-prod');
      calls.push('copy');
      try { await run(copy, 'br-copy', name); } finally { calls.push('cleanup'); }
    },
    async snapshot() {
      assert.ok(await present(copy));
      assert.ok(!await present(prod));
      calls.push('snapshot');
    }
  };
  const plan = pending(add);
  assert.equal(await release(prod, plan, service, target), 1);
  assert.deepEqual(calls, ['copy', 'snapshot', 'cleanup']);
  assert.ok(await present(prod));
  assert.equal((await prod`select name from entities`)[0].name, 'Keep me');
  assert.equal(await release(prod, plan, undefined, target), 0);
  await prod`alter table entities drop column probe`;
  await assert.rejects(release(prod, plan, undefined, target), /drift.*probe/i);
});

test('data-dependent failure in rehearsal aborts before production and cleans the copy', async t => {
  const { prod, create, target } = await fixture(t);
  const { sql: copy, name } = await create();
  const calls = [];
  const service = {
    async withBranch(source, run) {
      try { await run(copy, 'br-copy', name); } finally { calls.push('cleanup'); }
    },
    async snapshot() { calls.push('snapshot'); }
  };
  await assert.rejects(release(prod, pending(`${add}--> statement-breakpoint\nupdate entities set name='lost';`), service, target), /data.*entities/i);
  assert.deepEqual(calls, ['cleanup']);
  assert.ok(!await present(copy));
  assert.ok(!await present(prod));
  assert.equal((await copy`select name from entities`)[0].name, 'Keep me');
  await assert.rejects(release(prod, pending('alter table entities drop column name;'), service, target), /non-additive/i);
  assert.deepEqual(calls, ['cleanup']);
});

test('SQL on a clean install covers the columns, types and nullability the Worker uses', async t => {
  const { prod } = await fixture(t);
  const model = await import('../../src/lib/server/db/schema.ts');
  const expected = Object.values(model).filter(value => is(value, PgTable)).flatMap(table => {
    const { name, columns } = getTableConfig(table);
    return columns.map(c => `${name}.${c.name}:${c.getSQLType()}:${c.notNull}`);
  });
  const actual = await prod`select t.relname as tbl, a.attname as name,
    format_type(a.atttypid,a.atttypmod) as type, a.attnotnull as required
    from pg_attribute a join pg_class t on a.attrelid=t.oid
    where t.relnamespace='public'::regnamespace and t.relkind='r' and a.attnum>0 and not a.attisdropped`;
  const available = new Set(actual.map(c => `${c.tbl}.${c.name}:${c.type}:${c.required}`));
  assert.ok(expected.length > 0);
  assert.deepEqual(expected.filter(column => !available.has(column)), []);
});

test('new SQL cannot break inserts from the previous Worker or control the transaction', async () => {
  const { reference } = await import('../../scripts/deploy/schema.mjs');
  for (const sql of ['alter table entities add column forced text not null;',
    'alter table entities add constraint no_acts check (type <> \'Act\');',
    'create unique index only_one_name on entities(name);', `${add} COMMIT;`]) {
    const plan = pending(sql);
    await assert.rejects(reference(plan, plan.length - 1), /requires review|needs a default|multiple commands/i);
  }
});

test('a production-only failure rolls back SQL and ledger; a new rehearsal can recover', async t => {
  const { prod, withBranch, target } = await fixture(t);
  const plan = pending(`${add}--> statement-breakpoint\nupdate entities set name='changed' where name='Later';`);
  const service = {
    withBranch,
    async snapshot() { await prod`insert into entities(user_id,type,name) select id,'Act','Later' from stories limit 1`; }
  };
  await assert.rejects(release(prod, plan, service, target), /data.*entities/i);
  assert.ok(!await present(prod));
  assert.equal((await prod`select count(*) as n from drizzle.__drizzle_migrations`)[0].n, String(plan.length - 1));
  assert.equal((await prod`select name from entities where type='Act'`)[0].name, 'Later');
  assert.equal(await release(prod, pending(add), { ...service, async snapshot() {} }, target), 1);
  assert.ok(await present(prod));
});

test('the rehearsal transaction rejects a different database on the correct branch', async t => {
  const { prod, create, target } = await fixture(t);
  const { sql: copy } = await create();
  const service = {
    async withBranch(source, run) { await run(copy, 'br-copy'); },
    async snapshot() { assert.fail('unexpected snapshot'); }
  };
  await assert.rejects(release(prod, pending(add), service, target), /identity/i);
  assert.ok(!await present(copy));
  assert.ok(!await present(prod));
});

test('a wrong branch connection or a missing snapshot blocks every production statement', async t => {
  const { prod, withBranch, target } = await fixture(t);
  const plan = pending(add);
  const service = {
    async withBranch(source, run) { await run(prod, 'br-copy'); },
    async snapshot() { throw new Error('missing snapshot'); }
  };
  await assert.rejects(release(prod, plan, service, target), /identity/);
  assert.ok(!await present(prod));
  service.withBranch = withBranch;
  await assert.rejects(release(prod, plan, service, target), /missing snapshot/);
  assert.ok(!await present(prod));
});

test('release refuses a stale rehearsal when the production ledger changes under it', async t => {
  const { prod, withBranch, target } = await fixture(t);
  const plan = pending(add);
  const last = plan.at(-1);
  await assert.rejects(release(prod, plan, {
    withBranch,
    async snapshot() {
      await prod`insert into drizzle.__drizzle_migrations (hash,created_at) values (${last.hash},${last.when})`;
    }
  }, target), /history changed/);
  assert.ok(!await present(prod));
});

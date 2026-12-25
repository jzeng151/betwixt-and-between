import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { reference, verifySchema } from '../../scripts/deploy/schema.mjs';

const baseline = { statements: [
  'create table entities (id uuid primary key, label text unique)',
  'insert into entities values (gen_random_uuid(), \'Example\')'
] };
const pending = (...statements) => reference([baseline, { statements }], 1);

async function whiteboards(t, suffix = '') {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = { unsafe: async query => (await db.query(query)).rows };
  const create = 'create table whiteboards(id uuid)';
  const { before } = await reference([{ statements: [create] }], 1);
  await db.exec(create + suffix);
  return { db, verify: () => verifySchema(sql, before) };
}

test('current-ledger verification detects unlogged tables and recovers after SET LOGGED', async t => {
  const { db, verify } = await whiteboards(t);
  await db.exec('alter table whiteboards set unlogged');
  await assert.rejects(verify(), /drift.*table whiteboards/i);
  await db.exec('alter table whiteboards set logged');
  await verify();
});

test('partitioning an otherwise identical table is schema drift', async t => {
  const { verify } = await whiteboards(t, ' partition by hash (id)');
  await assert.rejects(verify(), /drift.*table whiteboards/i);
});

const users = { statements: ['create table "user" (id uuid, email text)'] };
const changeCollation = 'alter table "user" alter column email type text collate "C"';

test('current-ledger verification detects column collation drift and recovers after restoring default', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = { unsafe: async query => (await db.query(query)).rows };
  const { before } = await reference([users], 1);
  await db.exec(users.statements[0]);
  await verifySchema(sql, before);
  await db.exec(changeCollation);
  await assert.rejects(verifySchema(sql, before), /drift.*column user email/i);
  await db.exec('alter table "user" alter column email type text collate "default"');
  await verifySchema(sql, before);
  assert.deepEqual(JSON.parse(before.get('column user email')).slice(5), ['pg_catalog', 'default']);
  assert.deepEqual(JSON.parse(before.get('column user id')).slice(5), [null, null]);
});

test('changing an existing column collation is non-additive', async () => {
  await assert.rejects(reference([users, { statements: [changeCollation] }], 1),
    /Non-additive migration: column user email/);
});

test('new unlogged public tables require review', async () => {
  await assert.rejects(pending('create unlogged table public.annotations(id uuid)'), /requires review.*annotations/i);
});

test('a backfilled child must not block deletes by the previous Worker', async () => {
  await assert.rejects(pending(
    'create table annotations(entity_id uuid primary key references entities(id))',
    'insert into annotations select id from entities'
  ), /requires review.*annotations/i);
});

test('ALTER uses the actual delete action, not the constraint name or update action', async () => {
  await assert.rejects(pending(
    'create table annotations(entity_id uuid primary key)',
    'alter table annotations add constraint "on delete cascade" foreign key (entity_id) references public.entities on update cascade'
  ), /requires review.*annotations/i);
});

test('a delete cascade referencing a mutable key can still block Worker updates', async () => {
  await assert.rejects(pending(
    'create table annotations(label text)',
    'alter table annotations add foreign key (label) references public.entities(label) on delete cascade',
    'insert into annotations select label from entities'
  ), /requires review.*annotations/i);
});

const annotations = 'create table annotations(entity_id uuid primary key references entities(id) on delete cascade)';
const suppress = 'create function suppress() returns trigger language plpgsql as $$ begin return null; end; $$';

for (const child of ['annotations', 'replies']) {
  const setup = [annotations, 'insert into annotations select id from entities'];
  if (child === 'replies') setup.push(
    'create table replies(annotation_id uuid references annotations on delete cascade)',
    'insert into replies select entity_id from annotations'
  );
  const review = new RegExp(`requires review.*${child}`, 'i');
  test(`a DELETE rule on ${child} can suppress a cascade`, async () => {
    await assert.rejects(pending(...setup,
      `create rule soft_delete as on delete to ${child} do instead nothing`
    ), review);
  });
  test(`a DELETE trigger on ${child} can suppress a cascade`, async () => {
    await assert.rejects(pending(...setup, suppress,
      `create trigger keep_row before delete on ${child} for each row execute function suppress()`
    ), review);
  });
}

for (const action of ['restrict', 'set null', 'set default']) {
  test(`a later ALTER with ON DELETE ${action} can block a cascade through new tables`, async () => {
    await assert.rejects(pending(
      annotations,
      'create table replies(id uuid primary key, annotation_id uuid references annotations on delete cascade)',
      'create table votes(reply_id uuid not null)',
      `alter table votes add foreign key (reply_id) references replies on delete ${action}`
    ), /requires review.*votes/i);
  });
}

test('ID cascades and unrelated new-to-new restrictive keys remain compatible', async () => {
  await pending(
    annotations,
    'insert into annotations select id from entities',
    'create table replies(annotation_id uuid references annotations on delete cascade)',
    'create table tags(id uuid primary key)',
    'alter table annotations add column tag_id uuid references tags(id)'
  );
});

test('non-delete triggers on children and delete interceptors outside the cascade remain compatible', async () => {
  await pending(
    annotations, suppress,
    'create trigger skip_update before update on annotations for each row execute function suppress()',
    'create table tags(id uuid primary key)',
    'create trigger keep_tag before delete on tags for each row execute function suppress()',
    'create rule soft_delete as on delete to tags do instead nothing'
  );
});

const softDelete = 'create rule soft_delete as on delete to entities do instead nothing';

test('pending rewrite rules cannot silently suppress deletes on existing tables', async () => {
  await assert.rejects(pending(softDelete), /requires review.*entities\.soft_delete/i);
});

test('current-ledger verification detects unexpected rewrite rules and enablement drift', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = { unsafe: async query => (await db.query(query)).rows };
  const clean = await reference([baseline], 1);
  for (const statement of baseline.statements) await db.exec(statement);
  await verifySchema(sql, clean.before);
  await db.exec(softDelete);
  await db.exec('delete from entities');
  assert.equal((await db.query('select id from entities')).rows.length, 1);
  await assert.rejects(verifySchema(sql, clean.before), /drift.*rule entities soft_delete/i);

  const installed = await reference([baseline, { statements: [softDelete] }], 2);
  await verifySchema(sql, installed.before);
  await db.exec('alter table entities disable rule soft_delete');
  await assert.rejects(verifySchema(sql, installed.before), /drift.*rule entities soft_delete/i);
  await db.exec('alter table entities enable rule soft_delete');
  await verifySchema(sql, installed.before);
});

import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { GateError } from './history.mjs';

// Compare the same PostgreSQL catalog on Neon and a clean replay. No OIDs,
// physical column order, extension-owned routines or application rows in the output.
export const catalog = `
with tables as (
  select oid, relname::text as tbl, relpersistence, relkind, relrowsecurity, relforcerowsecurity
  from pg_class where relnamespace='public'::regnamespace and relkind in ('r','p')
)
select 'table' as kind, tbl, '' as name,
  json_build_array(relpersistence,relkind,relrowsecurity,relforcerowsecurity)::text as def from tables
union all select 'column',tbl,a.attname,json_build_array(format_type(a.atttypid,a.atttypmod),
  a.attnotnull,pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated,n.nspname,c.collname)::text
  from tables t join pg_attribute a on a.attrelid=t.oid
  left join pg_attrdef d on d.adrelid=t.oid and d.adnum=a.attnum
  left join pg_collation c on c.oid=a.attcollation
  left join pg_namespace n on n.oid=c.collnamespace
  where a.attnum>0 and not a.attisdropped
union all select 'constraint',tbl,c.conname,pg_get_constraintdef(c.oid)||':'||c.convalidated
  from tables t join pg_constraint c on c.conrelid=t.oid where c.contype<>'n'
union all select 'index',tbl,i.relname,pg_get_indexdef(i.oid)||':'||x.indisvalid
  from tables t join pg_index x on x.indrelid=t.oid join pg_class i on x.indexrelid=i.oid
union all select 'trigger',tbl,g.tgname,pg_get_triggerdef(g.oid)||':'||g.tgenabled::text
  from tables t join pg_trigger g on g.tgrelid=t.oid where not g.tgisinternal
union all select 'rule',t.relname,r.rulename,pg_get_ruledef(r.oid)||':'||r.ev_enabled::text
  from pg_class t join pg_rewrite r on r.ev_class=t.oid
  where t.relnamespace='public'::regnamespace and r.ev_type<>'1' -- exclude view _RETURN (SELECT)
union all select 'routine','public',p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',pg_get_functiondef(p.oid)
  from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind in ('f','p')
  and not exists(select from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e')
union all select 'view','public',viewname,definition from pg_views where schemaname='public'`;

function inventory(rows) {
  const items = new Map();
  for (const {kind, tbl, name, def} of rows) {
    // The recovered production trigger qualifies stories and has different spacing.
    const normalized = def.replaceAll('\r\n', '\n');
    const value = kind === 'routine' && name === 'create_default_story()'
      ? normalized.replace(" BEGIN INSERT INTO public.stories(id,user_id,name) VALUES(NEW.id,NEW.id,'My story'); RETURN NEW; END; ",
        "\nBEGIN\n INSERT INTO stories (id, user_id, name) VALUES (NEW.id, NEW.id, 'My story');\n RETURN NEW;\nEND;\n")
      : normalized;
    items.set(`${kind} ${tbl} ${name}`, value);
  }
  return items;
}

function requireSubset(expected, actual, label) {
  for (const [key, value] of expected) {
    if (actual.get(key) !== value) throw new GateError(`${label}: ${key}`);
  }
}

export async function verifySchema(sql, expected) {
  const actual = inventory(await sql.unsafe(catalog));
  requireSubset(expected, actual, 'Schema drift');
  requireSubset(actual, expected, 'Unexpected schema drift');
}

async function checkIncomingKeys(db, oldRows) {
  const tables = oldRows.filter(row => row.kind === 'table').map(row => row.tbl);
  // Follow deletes out to new children (UNION terminates cycles). Only CASCADE
  // propagates safely: SET NULL/DEFAULT can violate constraints on the child.
  const { rows } = await db.query(`
    with recursive existing as (
      select oid from pg_class where relnamespace='public'::regnamespace and relname=any($1::text[])
    ), incoming as (
      select conrelid, confrelid, conname, confdeltype, confkey from pg_constraint
      where contype='f' and conrelid not in (select oid from existing)
    ), deleted(oid) as (
      select oid from existing
      union select c.conrelid from incoming c join deleted d on c.confrelid=d.oid where c.confdeltype='c'
    )
    select c.conrelid::regclass::text as child, c.conname as name
    from incoming c join deleted d on c.confrelid=d.oid
    where c.confdeltype<>'c'
      -- A child can intercept even a cascading DELETE (trigger event bit 8, rule event 4).
      or exists (select from pg_trigger g where g.tgrelid=c.conrelid and not g.tgisinternal and (g.tgtype & 8)<>0)
      or exists (select from pg_rewrite r where r.ev_class=c.conrelid and r.ev_type='4')
      -- The Worker never updates id. Other target keys may change even if DELETE cascades.
      or (c.confrelid in (select oid from existing) and not exists (
        select from pg_attribute a where a.attrelid=c.confrelid and a.attname='id' and c.confkey=array[a.attnum]
      ))`, [tables]);
  if (rows.length) throw new GateError(`New foreign key requires review: ${rows[0].child}.${rows[0].name}`);
}

export async function reference(plan, applied) {
  const db = new PGlite({ extensions: { btree_gist } });
  try {
    for (const step of plan.slice(0, applied)) {
      for (const statement of step.statements) await db.exec(statement);
    }
    const oldRows = (await db.query(catalog)).rows;
    const before = inventory(oldRows);
    if (applied === plan.length) return { before, after: before };
    for (const step of plan.slice(applied)) {
      for (const statement of step.statements) await db.query(statement);
    }
    const rows = (await db.query(catalog)).rows;
    const after = inventory(rows);
    // The previous Worker continues to run until Cloudflare publishes the new one.
    requireSubset(before, after, 'Non-additive migration');
    await checkIncomingKeys(db, oldRows);
    for (const {kind, tbl, name, def} of rows) {
      if (kind === 'table' && !before.has(`table ${tbl} `) && JSON.parse(def)[0] === 'u') {
        throw new GateError(`New unlogged table requires review: ${tbl}`);
      }
      if (!before.has(`table ${tbl} `) || before.has(`${kind} ${tbl} ${name}`)) continue;
      if (kind === 'constraint' || kind === 'trigger' || kind === 'rule' || (kind === 'index' && def.startsWith('CREATE UNIQUE'))) {
        throw new GateError(`New write restriction requires review: ${tbl}.${name}`);
      }
      if (kind !== 'column') continue;
      const [, required, fallback, identity, generated] = JSON.parse(def);
      if (required && !fallback && !identity && !generated) {
        throw new GateError(`New required column needs a default: ${tbl}.${name}`);
      }
    }
    const columns = Object.groupBy(oldRows.filter(row => row.kind === 'column'), row => row.tbl);
    return { before, after, columns };
  } finally { await db.close(); }
}

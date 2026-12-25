import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
const files = new Map(readdirSync('drizzle').filter(f => f.endsWith('.sql'))
  .map(f => [f, readFileSync(`drizzle/${f}`, 'utf8')]));
const next = { idx: journal.entries.length, tag: `${String(journal.entries.length).padStart(4, '0')}_next`,
  when: journal.entries.at(-1).when + 1 };
const append = (entry = next) => ({ ...journal, entries: [...journal.entries, entry] });
const extra = (sql = 'CREATE TABLE example (id integer PRIMARY KEY);') =>
  new Map(files).set(`${next.tag}.sql`, sql);

// The old migration path checks only the latest timestamp, not the rest of the ledger.
test('an apparent current database with missing history cannot deploy', async () => {
  const { migrations, appliedCount } = await import('../../scripts/deploy/history.mjs');
  const plan = migrations(journal, files);
  const rows = plan.map(({ hash, when }) => ({ hash, created_at: String(when) }));
  rows[0].hash = createHash('sha256').update(files.get(`${plan[0].tag}.sql`).replaceAll('\r\n', '\n').trimEnd()).digest('hex');
  assert.equal(appliedCount(plan, rows.toReversed()), rows.length);
  assert.throws(() => appliedCount(plan, rows.filter((_, i) => i !== 12)), /history/);
  assert.throws(() => appliedCount(plan, [...rows, rows[0]]), /history/);
  assert.throws(() => appliedCount(plan, rows.with(5, { ...rows[5], hash: 'changed' })), /history/);
  assert.throws(() => appliedCount(plan, rows.slice(0, 6)), /history/);
});

test('migration files and journal must agree, be append-only and advance the high-water mark', async () => {
  const { migrations } = await import('../../scripts/deploy/history.mjs');
  assert.equal(migrations(append(), extra()).at(-1).tag, next.tag);
  assert.throws(() => migrations(journal, extra()), /journal/);
  assert.throws(() => migrations(append(), files), /journal/);
  assert.throws(() => migrations(append({ ...next, when: next.when - 2 }), extra()), /timestamp/);
  assert.throws(() => migrations(append({ ...next, when: next.when - 1 }), extra()), /timestamp/);
  assert.throws(() => migrations(append({ ...next, idx: 1 }), extra()), /journal/);
  assert.throws(() => migrations(journal, new Map(files).set('0000_strong_martin_li.sql', 'SELECT 1;')), /baseline/);
  assert.throws(() => migrations(append(), extra('-- no migration')), /statement/);
  assert.throws(() => migrations(append(), extra('COMMIT;')), /statement/);
});

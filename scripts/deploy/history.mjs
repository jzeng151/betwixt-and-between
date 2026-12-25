import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// The reconciled 0000–0030 journal is not chronological (0002, 0003, 0007–0009).
// Freeze those exact tags/timestamps/LF hashes, not an exemption for future edits.
const BASELINE = 31;
const BASELINE_DIGEST = '74aa9befaca2f486f92584aba1842d0f86cc8f6fcb890eebb2711bf0521e01c9';
// 190f301 added a final newline to 0000 after it was applied on Neon.
const ORIGINAL_0000 = '04849c30fe87aeec02f70b9f8d71060b3f887a0222ac141253bdaf5f8b38cd9d';
const sha = text => createHash('sha256').update(text).digest('hex');

// Only these diagnostics may reach the Actions log. Never print SQL, rows, URIs or API bodies.
export class GateError extends Error {}

export function readPlan(folder = 'drizzle') {
  const journal = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8'));
  const files = new Map(readdirSync(folder).filter(name => name.endsWith('.sql'))
    .map(name => [name, readFileSync(join(folder, name), 'utf8')]));
  return migrations(journal, files);
}

export function migrations(journal, files) {
  if (journal.dialect !== 'postgresql' || journal.version !== '7' || journal.entries.length !== files.size) {
    throw new GateError('SQL files and Drizzle journal do not agree');
  }
  const plan = journal.entries.map(({ idx, tag, when }, i) => {
    const sql = files.get(`${tag}.sql`)?.replaceAll('\r\n', '\n');
    if (idx !== i || !tag.startsWith(`${String(i).padStart(4, '0')}_`) || !sql) {
      throw new GateError(`Invalid journal or missing SQL at index ${i}`);
    }
    if (!Number.isSafeInteger(when) || (i >= BASELINE && when <= journal.entries[i - 1].when)) {
      throw new GateError(`Invalid migration timestamp at index ${i}`);
    }
    const statements = sql.split('--> statement-breakpoint').filter(s => s.trim());
    // New migrations use one command per breakpoint (enforced by PostgreSQL's
    // extended protocol). Never let a migration commit its enclosing transaction.
    if (i >= BASELINE && (!statements.length || statements.some(s =>
      !/^(create|alter|insert|update|with)\b/i.test(s.replace(/^\s*--[^\n]*/gm, '').trimStart())))) {
      throw new GateError(`Unsupported migration statement at index ${i}`);
    }
    return { tag, when, hash: sha(sql), crlfHash: sha(sql.replaceAll('\n', '\r\n')), statements };
  });
  const baseline = plan.slice(0, BASELINE).map(({tag, when, hash}) => [tag, when, hash]);
  if (sha(JSON.stringify(baseline)) !== BASELINE_DIGEST) throw new GateError('Migration baseline was modified');
  return plan;
}

export function appliedCount(plan, rows) {
  // Recovery inserted missing historical entries out of order. Match by timestamp,
  // but require a complete prefix in journal order, including on a no-op release.
  const applied = new Map(rows.map(row => [Number(row.created_at), row.hash]));
  if (rows.length < BASELINE || applied.size !== rows.length || rows.length > plan.length) {
    throw new GateError('Unexpected production migration history; reconcile before deploying');
  }
  for (let i = 0; i < rows.length; i++) {
    const { when, hash, crlfHash } = plan[i];
    const stored = applied.get(when);
    if (stored !== hash && stored !== crlfHash && !(i === 0 && stored === ORIGINAL_0000)) {
      throw new GateError(`Migration history mismatch at index ${i}`);
    }
  }
  return rows.length;
}

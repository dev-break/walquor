import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { log } from '../lib/log.ts';
import { byCodeUnit } from '../lib/util.ts';
import type { Db } from './pool.ts';

/**
 * Forward-only migrations. A session-level advisory lock lets any number of
 * instances start at once: one applies, the others wait and find nothing to do.
 */
export async function migrate(db: Db) {
  const dir = fileURLToPath(new URL('./migrations/', import.meta.url));
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort(byCodeUnit);
  const c = await db.pool.connect();
  try {
    await c.query("select pg_advisory_lock(hashtextextended('walquor:migrate', 0))");
    await c.query(
      'create table if not exists schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())',
    );
    const done = new Map(
      (await c.query('select name, checksum from schema_migrations')).rows.map((r) => [r.name, r.checksum]),
    );
    const unknown = [...done.keys()].filter((n) => !files.includes(n));
    if (unknown.length)
      throw new Error(
        `The metadata database was migrated by a newer Walquor (${unknown.join(', ')}). Refusing to start.`,
      );
    for (const f of files) {
      const sql = readFileSync(`${dir}${f}`, 'utf8');
      const sum = createHash('sha256').update(sql).digest('hex');
      if (done.has(f)) {
        if (done.get(f) !== sum) throw new Error(`Migration ${f} changed after it was applied`);
        continue;
      }
      await c.query('BEGIN');
      try {
        await c.query(sql);
        await c.query('insert into schema_migrations(name, checksum) values ($1,$2)', [f, sum]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      }
      log.info({ migration: f }, 'Applied migration');
    }
  } finally {
    await c.query("select pg_advisory_unlock(hashtextextended('walquor:migrate', 0))").catch(() => {});
    c.release();
  }
}

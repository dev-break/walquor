import pg from 'pg';
import { log } from '../lib/log.ts';

// bigint → number: every bigint column in the schema is a byte count or counter below 2^53.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export type Tx = pg.PoolClient;
export interface Queryable {
  query<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]): Promise<pg.QueryResult<R>>;
}

export class Db implements Queryable {
  readonly pool: pg.Pool;
  constructor(url: string, max = 20) {
    this.pool = new pg.Pool({
      connectionString: url,
      max,
      application_name: 'walquor',
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    this.pool.on('error', (e) => log.warn({ err: e.message }, 'Metadata database connection dropped'));
  }
  query<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]) {
    return this.pool.query<R>(text, params);
  }
  async one<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]): Promise<R | undefined> {
    return (await this.pool.query<R>(text, params)).rows[0];
  }
  async all<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]): Promise<R[]> {
    return (await this.pool.query<R>(text, params)).rows;
  }
  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch((r) => {
        broken = r;
      });
      throw e;
    } finally {
      c.release(broken);
    }
  }
  close() {
    return this.pool.end();
  }
}
/** Serializes operations that decide about one resource (e.g. retention vs. restore on an instance). */
export const advisoryLock = (tx: Tx, scope: string, id: string) =>
  tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${scope}:${id}`]);
export const tryAdvisoryLock = async (tx: Tx, scope: string) =>
  (await tx.query('select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as ok', [scope])).rows[0]
    .ok as boolean;

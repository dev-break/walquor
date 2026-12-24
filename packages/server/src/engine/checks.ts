import { randomBytes } from 'node:crypto';
import { quoteIdent } from '../pg/connect.ts';
import type { Sandbox } from './sandbox.ts';

export interface SqlCheck {
  name: string;
  database: string;
  sql: string;
  expect: { op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists'; value?: string | number };
}
export interface CheckResult {
  name: string;
  database: string;
  passed: boolean;
  actual: string | null;
  expected: string;
  error?: string;
  ms: number;
}
const OPS = { eq: '=', ne: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', exists: 'returns a row' } as const;

export function evaluate(actual: unknown, rows: number, e: SqlCheck['expect']): boolean {
  if (e.op === 'exists') return rows > 0;
  if (rows === 0 || actual === null || actual === undefined) return false;
  const a = actual instanceof Date ? actual.toISOString() : String(actual);
  const b = String(e.value ?? '');
  const na = Number(a);
  const nb = Number(b);
  const numeric = a.trim() !== '' && b.trim() !== '' && Number.isFinite(na) && Number.isFinite(nb);
  const cmp = numeric ? na - nb : a < b ? -1 : a > b ? 1 : 0;
  return { eq: cmp === 0, ne: cmp !== 0, gt: cmp > 0, gte: cmp >= 0, lt: cmp < 0, lte: cmp <= 0 }[e.op];
}

/**
 * User-defined SQL runs as a login role without superuser rights, in a read-only
 * transaction with a timeout. Running it as the bootstrap superuser would allow
 * COPY … TO PROGRAM, i.e. shell access to the worker.
 */
export async function runChecks(sb: Sandbox, major: number, checks: SqlCheck[]): Promise<CheckResult[]> {
  if (!checks.length) return [];
  const role = `walquor_check_${randomBytes(4).toString('hex')}`;
  await sb.query(
    'postgres',
    `create role ${quoteIdent(role)} login nosuperuser nocreatedb nocreaterole noreplication${major >= 14 ? ' in role pg_read_all_data' : ''}`,
  );
  const out: CheckResult[] = [];
  try {
    for (const c of checks) {
      const t0 = performance.now();
      const expected = c.expect.op === 'exists' ? OPS.exists : `${OPS[c.expect.op]} ${c.expect.value}`;
      const base = { name: c.name, database: c.database, expected };
      try {
        const conn = await sb.connect(c.database, role);
        try {
          await conn.query(
            "set default_transaction_read_only = on; set statement_timeout = '120s'; set lock_timeout = '10s'",
          );
          await conn.query('begin read only');
          // The extended protocol accepts exactly one statement, so "select 1; drop …" is rejected.
          const r = await conn.query({
            text: c.sql,
            values: [],
            rowMode: 'array',
            queryMode: 'extended',
          } as any);
          const actual = (r.rows[0] as unknown as unknown[] | undefined)?.[0];
          out.push({
            ...base,
            passed: evaluate(actual, r.rows.length, c.expect),
            actual:
              actual === undefined || actual === null
                ? null
                : String(actual instanceof Date ? actual.toISOString() : actual).slice(0, 200),
            ms: Math.round(performance.now() - t0),
          });
        } finally {
          await conn.end();
        }
      } catch (e: any) {
        // Error texts of PostgreSQL may quote table contents; the SQLSTATE says enough.
        out.push({
          ...base,
          passed: false,
          actual: null,
          error: /^[0-9A-Z]{5}$/.test(e?.code ?? '')
            ? `The query failed (SQLSTATE ${e.code})`
            : 'The query could not be run',
          ms: Math.round(performance.now() - t0),
        });
      }
    }
  } finally {
    await sb.query('postgres', `drop role if exists ${quoteIdent(role)}`).catch(() => {});
  }
  return out;
}

export interface DatabaseSummary {
  name: string;
  bytes: number;
  schemas: number;
  tables: number;
  indexes: number;
  functions: number;
  invalidIndexes: number;
}
/** Reads the catalogs of every database; a damaged catalog fails here even when the server itself starts. */
export async function summarize(sb: Sandbox): Promise<DatabaseSummary[]> {
  const dbs = await sb.query(
    'postgres',
    'select datname as name from pg_database where datallowconn and not datistemplate order by 1',
  );
  const out: DatabaseSummary[] = [];
  for (const { name } of dbs) {
    const r = (
      await sb.query(
        name,
        `select pg_database_size(current_database())::bigint as bytes,
          (select count(*) from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema')::int as schemas,
          (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where relkind in ('r','p') and nspname !~ '^pg_' and nspname <> 'information_schema')::int as tables,
          (select count(*) from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace where nspname !~ '^pg_')::int as indexes,
          (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where nspname !~ '^pg_' and nspname <> 'information_schema')::int as functions,
          (select count(*) from pg_index where not indisvalid)::int as invalid`,
      )
    )[0];
    // Touch every attribute, constraint and type once; this forces the system catalogs to be read.
    await sb.query(name, 'select count(*), max(attname::text) from pg_attribute; ');
    out.push({
      name,
      bytes: Number(r.bytes),
      schemas: r.schemas,
      tables: r.tables,
      indexes: r.indexes,
      functions: r.functions,
      invalidIndexes: r.invalid,
    });
  }
  return out;
}

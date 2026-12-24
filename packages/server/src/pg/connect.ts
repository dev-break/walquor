import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { JobError } from '../lib/errors.ts';
import { resolveAllowed } from '../lib/net.ts';
import { registerSecret } from '../lib/redact.ts';
import { uuid } from '../lib/util.ts';

export type SslMode = 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full';
export interface PgTarget {
  host: string;
  port: number;
  user: string;
  password: string;
  dbname: string;
  sslmode: SslMode;
  sslRootCert?: string | null;
}

/** Environment for libpq tools. Credentials go through a private passfile, never through argv. */
export async function libpqEnv(
  t: PgTarget,
  dir: string,
  app: string,
  dbname = t.dbname,
): Promise<Record<string, string>> {
  registerSecret(t.password);
  const id = uuid();
  const passfile = join(dir, `.pgpass-${id}`);
  await writeFile(passfile, `*:*:*:*:${t.password.replace(/([\\:])/g, '\\$1')}\n`, { mode: 0o600 });
  const env: Record<string, string> = {
    PGHOST: t.host,
    PGHOSTADDR: await resolveAllowed(t.host),
    PGPORT: String(t.port),
    PGUSER: t.user,
    PGDATABASE: dbname,
    PGPASSFILE: passfile,
    PGSSLMODE: t.sslmode,
    PGAPPNAME: app,
    PGCONNECT_TIMEOUT: '15',
    PGOPTIONS: '-c statement_timeout=0 -c idle_in_transaction_session_timeout=0',
  };
  if (t.sslRootCert) {
    env.PGSSLROOTCERT = join(dir, `.ca-${id}.pem`);
    await writeFile(env.PGSSLROOTCERT, t.sslRootCert, { mode: 0o600 });
  }
  return env;
}

export interface ConnectOptions {
  dbname?: string;
  app?: string;
  replication?: boolean;
  statementTimeoutMs?: number;
}
export async function connectPg(t: PgTarget, o: ConnectOptions = {}): Promise<pg.Client> {
  registerSecret(t.password);
  const address = await resolveAllowed(t.host);
  const verify = t.sslmode.startsWith('verify');
  const ssl = {
    rejectUnauthorized: verify,
    ca: t.sslRootCert || undefined,
    servername: t.host,
    ...(t.sslmode === 'verify-ca' ? { checkServerIdentity: () => undefined } : {}),
  };
  const attempt = async (useSsl: boolean) => {
    const c = new pg.Client({
      host: address,
      port: t.port,
      user: t.user,
      password: t.password,
      database: o.dbname ?? t.dbname,
      ssl: useSsl ? ssl : false,
      application_name: o.app ?? 'walquor',
      connectionTimeoutMillis: 15_000,
      statement_timeout: o.statementTimeoutMs ?? 60_000,
      keepAlive: true,
      ...(o.replication ? { replication: 'true', statement_timeout: undefined } : {}),
    } as pg.ClientConfig);
    c.on('error', () => {}); // surfaced by the next query
    await c.connect();
    return c;
  };
  try {
    if (t.sslmode === 'disable') return await attempt(false);
    try {
      return await attempt(true);
    } catch (e: any) {
      if (t.sslmode === 'prefer' && /does not support SSL/i.test(e.message)) return await attempt(false);
      throw e;
    }
  } catch (e: any) {
    if (e.code === '28P01' || e.code === '28000')
      throw new JobError('pg_auth_failed', `PostgreSQL refused the login: ${e.message}`, { cause: e });
    throw new JobError(
      'pg_unreachable',
      `Cannot connect to PostgreSQL at ${t.host}:${t.port}: ${e.message || e.code}`,
      { cause: e },
    );
  }
}
export async function withPg<T>(
  t: PgTarget,
  o: ConnectOptions,
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const c = await connectPg(t, o);
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => {});
  }
}
export const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;
export const quoteLiteral = (s: string) => `'${s.replace(/'/g, "''")}'`;

import { mkdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { z } from 'zod';
import { trimEndOf } from './lib/util.ts';

/**
 * All runtime configuration comes from the environment. Every secret can also be
 * provided through a `<NAME>_FILE` variable so Docker/Kubernetes secrets work
 * without exposing values in the process environment.
 */
const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .default('false')
  .transform((v) => v === 'true' || v === '1');
const list = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

const schema = z.object({
  WALQUOR_ROLE: z.enum(['all', 'server', 'worker']).default('all'),
  WALQUOR_DATABASE_URL: z.string().optional(),
  WALQUOR_MASTER_KEY: z.string().optional(),
  WALQUOR_MASTER_KEYS_PREVIOUS: list,
  WALQUOR_DATA_DIR: z.string().default('/var/lib/walquor'),
  WALQUOR_WORK_DIR: z.string().optional(),
  WALQUOR_RESTORE_DIR: z.string().optional(),
  WALQUOR_PUBLIC_URL: z.string().default('http://localhost:8080'),
  WALQUOR_HOST: z.string().default('0.0.0.0'),
  WALQUOR_PORT: z.coerce.number().int().default(8080),
  WALQUOR_TRUST_PROXY: z.string().default(''),
  WALQUOR_LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  WALQUOR_SETUP_TOKEN: z.string().optional(),
  WALQUOR_FS_ROOTS: z.string().default('/backups'),
  WALQUOR_EGRESS_ALLOW: list,
  WALQUOR_EGRESS_DENY: list,
  WALQUOR_METRICS_TOKEN: z.string().optional(),
  WALQUOR_METRICS_PUBLIC: bool,
  WALQUOR_TELEGRAM_API_URL: z.string().default('https://api.telegram.org'),
  WALQUOR_WORKER_NAME: z.string().default(hostname()),
  WALQUOR_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
  WALQUOR_WORKER_WAL_STREAMS: z.coerce.number().int().min(0).max(256).default(16),
  WALQUOR_WORKER_TOKEN: z.string().optional(),
  WALQUOR_SERVER_URL: z.string().optional(),
  WALQUOR_LEASE_SECONDS: z.coerce.number().int().min(5).max(600).default(45),
  WALQUOR_PG_BIN_ROOT: z.string().default('/usr/lib/postgresql'),
  WALQUOR_OIDC_ISSUER: z.string().optional(),
  WALQUOR_OIDC_CLIENT_ID: z.string().optional(),
  WALQUOR_OIDC_CLIENT_SECRET: z.string().optional(),
  WALQUOR_OIDC_DEFAULT_ROLE: z.enum(['none', 'viewer', 'operator', 'admin']).default('none'),
  WALQUOR_WEB_DIR: z.string().optional(),
  WALQUOR_SCHEDULER_TICK_MS: z.coerce.number().int().min(200).default(5000),
  WALQUOR_MONITOR_TICK_MS: z.coerce.number().int().min(500).default(15000),
});

export type Config = ReturnType<typeof loadConfig>;

const SECRET_KEYS = [
  'WALQUOR_DATABASE_URL',
  'WALQUOR_MASTER_KEY',
  'WALQUOR_METRICS_TOKEN',
  'WALQUOR_WORKER_TOKEN',
  'WALQUOR_SETUP_TOKEN',
  'WALQUOR_OIDC_CLIENT_SECRET',
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const input: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (k.startsWith('WALQUOR_') && v !== '') input[k] = v;
  // Kubernetes describes a Service named "walquor" with WALQUOR_PORT=tcp://… in every pod. That is not a setting.
  if (input.WALQUOR_PORT?.startsWith('tcp://')) delete input.WALQUOR_PORT;
  for (const key of SECRET_KEYS) {
    const file = env[`${key}_FILE`];
    if (file) input[key] = readFileSync(file, 'utf8').trim();
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const c = parsed.data;
  if (c.WALQUOR_ROLE !== 'worker' && !c.WALQUOR_DATABASE_URL)
    throw new Error('WALQUOR_DATABASE_URL is required for the "all" and "server" roles');
  if (c.WALQUOR_ROLE === 'worker' && !c.WALQUOR_SERVER_URL)
    throw new Error('WALQUOR_SERVER_URL is required for the "worker" role');
  const dataDir = c.WALQUOR_DATA_DIR;
  return {
    role: c.WALQUOR_ROLE,
    databaseUrl: c.WALQUOR_DATABASE_URL ?? '',
    masterKey: c.WALQUOR_MASTER_KEY,
    previousMasterKeys: c.WALQUOR_MASTER_KEYS_PREVIOUS,
    dataDir,
    workDir: c.WALQUOR_WORK_DIR ?? `${dataDir}/work`,
    restoreDir: c.WALQUOR_RESTORE_DIR ?? `${dataDir}/restores`,
    publicUrl: trimEndOf(c.WALQUOR_PUBLIC_URL, '/'),
    host: c.WALQUOR_HOST,
    port: c.WALQUOR_PORT,
    trustProxy: c.WALQUOR_TRUST_PROXY,
    logLevel: c.WALQUOR_LOG_LEVEL,
    setupToken: c.WALQUOR_SETUP_TOKEN,
    fsRoots: c.WALQUOR_FS_ROOTS.split(',').filter(Boolean),
    egressAllow: c.WALQUOR_EGRESS_ALLOW,
    egressDeny: c.WALQUOR_EGRESS_DENY,
    metricsToken: c.WALQUOR_METRICS_TOKEN,
    metricsPublic: c.WALQUOR_METRICS_PUBLIC,
    telegramApiUrl: trimEndOf(c.WALQUOR_TELEGRAM_API_URL, '/'),
    worker: {
      name: c.WALQUOR_WORKER_NAME,
      concurrency: c.WALQUOR_WORKER_CONCURRENCY,
      walStreams: c.WALQUOR_WORKER_WAL_STREAMS,
      token: c.WALQUOR_WORKER_TOKEN,
      serverUrl: c.WALQUOR_SERVER_URL && trimEndOf(c.WALQUOR_SERVER_URL, '/'),
    },
    leaseSeconds: c.WALQUOR_LEASE_SECONDS,
    pgBinRoot: c.WALQUOR_PG_BIN_ROOT,
    oidc:
      c.WALQUOR_OIDC_ISSUER && c.WALQUOR_OIDC_CLIENT_ID
        ? {
            issuer: c.WALQUOR_OIDC_ISSUER,
            clientId: c.WALQUOR_OIDC_CLIENT_ID,
            clientSecret: c.WALQUOR_OIDC_CLIENT_SECRET,
            defaultRole: c.WALQUOR_OIDC_DEFAULT_ROLE,
          }
        : null,
    webDir: c.WALQUOR_WEB_DIR,
    schedulerTickMs: c.WALQUOR_SCHEDULER_TICK_MS,
    monitorTickMs: c.WALQUOR_MONITOR_TICK_MS,
  };
}

export function ensureDirs(c: Config) {
  for (const d of [c.dataDir, c.workDir, c.restoreDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
}

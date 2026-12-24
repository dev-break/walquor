import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobError } from '../lib/errors.ts';
import { resolveAllowed } from '../lib/net.ts';
import { run } from '../lib/proc.ts';
import { registerSecret } from '../lib/redact.ts';
import type { FilesystemConfig, S3Config, StorageDescriptor } from '../storage/types.ts';

/**
 * pgBackRest integration. This mode is not agentless: pgBackRest runs on the database
 * host (archive_command plus its TLS server). Walquor orchestrates backup, info,
 * verify and restore from a worker and never re-implements what the engine does.
 */
export interface PgBackRestConfig {
  stanza: string;
  pgPath: string;
  /** local: the worker shares the database host's file system. tls: pgbackrest server on the host. */
  hostType: 'local' | 'tls';
  host?: string;
  hostPort?: number;
  pgPort?: number;
  pgUser?: string;
  socketPath?: string;
  retentionFull?: number;
  retentionDiff?: number;
}
export interface PgBackRestSecret {
  cipherPass: string;
  tlsCert?: string;
  tlsKey?: string;
  tlsCa?: string;
}
export const repoPath = (instanceId: string) => `walquor/pgbackrest/${instanceId}`;

export async function writeConfig(
  dir: string,
  o: {
    instanceId: string;
    cfg: PgBackRestConfig;
    secret: PgBackRestSecret;
    storages: StorageDescriptor[];
    processMax: number;
    restoreTo?: string;
  },
): Promise<string> {
  registerSecret(o.secret.cipherPass);
  for (const d of ['log', 'lock', 'spool']) await mkdir(join(dir, d), { recursive: true, mode: 0o700 });
  const g: string[] = [
    '[global]',
    `log-path=${join(dir, 'log')}`,
    `lock-path=${join(dir, 'lock')}`,
    `spool-path=${join(dir, 'spool')}`,
    'log-level-console=info',
    'log-level-stderr=warn',
    'log-level-file=off',
    `process-max=${o.processMax}`,
    'start-fast=y',
    'compress-type=zst',
    'delta=n',
  ];
  for (const [i, s] of o.storages.entries()) {
    const r = `repo${i + 1}`;
    g.push(
      `${r}-cipher-type=aes-256-cbc`,
      `${r}-cipher-pass=${o.secret.cipherPass}`,
      `${r}-bundle=y`,
      `${r}-block=y`,
      `${r}-retention-full=${o.cfg.retentionFull ?? 4}`,
    );
    if (o.cfg.retentionDiff) g.push(`${r}-retention-diff=${o.cfg.retentionDiff}`);
    if (s.kind === 'filesystem')
      g.push(
        `${r}-type=posix`,
        `${r}-path=${join((s.config as FilesystemConfig).path, repoPath(o.instanceId))}`,
      );
    else {
      const c = s.config as S3Config;
      registerSecret(s.secret!.secretAccessKey);
      const u = c.endpoint ? new URL(c.endpoint) : null;
      if (u?.protocol === 'http:')
        throw new JobError(
          'tls_required',
          `pgBackRest talks to S3 only over HTTPS; storage ${s.name} uses http`,
          { retryable: false },
        );
      g.push(
        `${r}-type=s3`,
        `${r}-path=/${[c.prefix, repoPath(o.instanceId)].filter(Boolean).join('/')}`,
        `${r}-s3-bucket=${c.bucket}`,
        `${r}-s3-region=${c.region}`,
        `${r}-s3-endpoint=${u?.hostname ?? `s3.${c.region}.amazonaws.com`}`,
        `${r}-s3-key=${s.secret!.accessKeyId}`,
        `${r}-s3-key-secret=${s.secret!.secretAccessKey}`,
        `${r}-s3-uri-style=${c.forcePathStyle ? 'path' : 'host'}`,
      );
      if (u?.port) g.push(`${r}-storage-port=${u.port}`);
      if (c.caCert) {
        const ca = join(dir, `${r}-ca.pem`);
        await writeFile(ca, c.caCert);
        g.push(`${r}-storage-ca-file=${ca}`);
      }
    }
  }
  const st: string[] = [`[${o.cfg.stanza}]`];
  if (o.restoreTo) st.push(`pg1-path=${o.restoreTo}`);
  else {
    st.push(`pg1-path=${o.cfg.pgPath}`, `pg1-port=${o.cfg.pgPort ?? 5432}`);
    if (o.cfg.pgUser) st.push(`pg1-user=${o.cfg.pgUser}`);
    if (o.cfg.socketPath) st.push(`pg1-socket-path=${o.cfg.socketPath}`);
    if (o.cfg.hostType === 'tls') {
      if (!o.cfg.host || !o.secret.tlsCert || !o.secret.tlsKey || !o.secret.tlsCa)
        throw new JobError(
          'pgbackrest_not_configured',
          'TLS mode needs the host, a client certificate, its key and the CA',
          { retryable: false },
        );
      for (const [n, v] of [
        ['client.crt', o.secret.tlsCert],
        ['client.key', o.secret.tlsKey],
        ['ca.crt', o.secret.tlsCa],
      ] as const)
        await writeFile(join(dir, n), v, { mode: 0o600 });
      st.push(
        `pg1-host=${o.cfg.host}`,
        'pg1-host-type=tls',
        `pg1-host-port=${o.cfg.hostPort ?? 8432}`,
        `pg1-host-cert-file=${join(dir, 'client.crt')}`,
        `pg1-host-key-file=${join(dir, 'client.key')}`,
        `pg1-host-ca-file=${join(dir, 'ca.crt')}`,
      );
    }
  }
  const file = join(dir, o.restoreTo ? 'restore.conf' : 'pgbackrest.conf');
  // One check for every line, whatever it was built from: a line break would start a new option.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is looked for
  if ([...g, ...st].some((l) => /[\x00-\x1f\x7f]/.test(l)))
    throw new JobError(
      'invalid_config',
      'pgBackRest settings must not contain line breaks or control characters',
      {
        retryable: false,
      },
    );
  // pgBackRest resolves names itself, so the addresses are checked right before it starts.
  if (!o.restoreTo && o.cfg.hostType === 'tls') await resolveAllowed(o.cfg.host!);
  for (const x of o.storages)
    if (x.kind === 's3' && (x.config as S3Config).endpoint)
      await resolveAllowed(new URL((x.config as S3Config).endpoint!).hostname);
  await writeFile(file, `${[...g, '', ...st].join('\n')}\n`, { mode: 0o600 });
  return file;
}
const base = (file: string, stanza: string) => [`--config=${file}`, `--stanza=${stanza}`];

export interface BackrestBackup {
  label: string;
  type: 'full' | 'diff' | 'incr';
  timestamp: { start: number; stop: number };
  lsn?: { start: string; stop: string };
  archive: { start: string; stop: string };
  info: { size: number; repository: { size?: number; delta: number; 'delta-map'?: number } };
  error?: boolean;
  database: { id: number; 'repo-key': number };
  reference?: string[] | null;
}
export async function info(
  file: string,
  stanza: string,
  repo: number,
  signal: AbortSignal,
): Promise<{
  backups: BackrestBackup[];
  systemId: string | null;
  version: string | null;
  archiveMax: string | null;
}> {
  const j = JSON.parse(
    await run(
      'pgbackrest',
      [...base(file, stanza), `--repo=${repo}`, '--output=json', '--log-level-console=off', 'info'],
      { signal },
    ),
  );
  const s = j[0];
  const db = s?.db?.at(-1);
  return {
    backups: s?.backup ?? [],
    systemId: db ? String(db['system-id']) : null,
    version: db?.version ?? null,
    archiveMax: s?.archive?.at(-1)?.max ?? null,
  };
}
export async function backup(
  file: string,
  stanza: string,
  repo: number,
  type: string,
  signal: AbortSignal,
  onLine: (l: string) => void,
) {
  // stanza-create is idempotent and validates that the repository belongs to this cluster.
  await run('pgbackrest', [...base(file, stanza), 'stanza-create'], { signal, onStderr: onLine });
  const before = new Set((await info(file, stanza, repo, signal)).backups.map((b) => b.label));
  await run('pgbackrest', [...base(file, stanza), `--repo=${repo}`, `--type=${type}`, 'backup'], {
    signal,
    onStderr: onLine,
  });
  const after = await info(file, stanza, repo, signal);
  const made = after.backups.filter((b) => !before.has(b.label)).at(-1);
  if (!made)
    throw new JobError('pgbackrest_failed', 'pgBackRest reported success but no new backup is listed');
  return { made, all: after };
}
export async function restore(
  file: string,
  stanza: string,
  o: {
    repo: number;
    label: string;
    tablespaceDir: string;
    type: string;
    target?: string;
    signal: AbortSignal;
    onLine: (l: string) => void;
  },
) {
  await run(
    'pgbackrest',
    [
      ...base(file, stanza),
      `--repo=${o.repo}`,
      `--set=${o.label}`,
      `--type=${o.type}`,
      ...(o.target ? [`--target=${o.target}`] : []),
      ...(o.type === 'default' ? [] : ['--target-action=promote']),
      `--tablespace-map-all=${o.tablespaceDir}`,
      'restore',
    ],
    { signal: o.signal, onStderr: o.onLine },
  );
}
export const archiveGet = (file: string, stanza: string, repo: number) =>
  `pgbackrest --config=${file} --stanza=${stanza} --repo=${repo} archive-get %f "%p"`;

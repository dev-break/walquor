import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { JobError } from '../lib/errors.ts';
import { type Proc, run, start } from '../lib/proc.ts';
import { sleep } from '../lib/util.ts';
import { pgBin } from '../pg/binaries.ts';

export type RecoveryTarget =
  | { type: 'latest' }
  | { type: 'immediate' }
  | { type: 'time'; value: string }
  | { type: 'lsn'; value: string };

export interface SandboxOptions {
  major: number;
  dataDir: string;
  /** Name of the bootstrap superuser of the restored cluster. */
  superuser: string;
  signal: AbortSignal;
  /** Trade crash safety for speed; only for clusters that are thrown away afterwards. */
  disposable: boolean;
  listen?: { address: string; port: number };
  onLog?: (line: string) => void;
}
/** `2026-01-31 10:20:30.123456+00`: the parameter's parser is stricter than timestamptz input. */
export const pgTimestamp = (iso: string) => {
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d(?:\.\d{1,6})?)Z$/.exec(iso);
  return m ? `${m[1]} ${m[2]}+00` : new Date(iso).toISOString().replace('T', ' ').replace('Z', '+00');
};
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Runs a restored cluster as a child process of the worker: private Unix socket, no TCP, no archiving, no preload libraries. */
export class Sandbox {
  readonly socketDir = `/tmp/wqs-${randomBytes(6).toString('hex')}`;
  readonly #o: SandboxOptions;
  #proc?: Proc;
  #log = '';
  #exited = false;
  constructor(o: SandboxOptions) {
    this.#o = o;
  }
  get log() {
    return this.#log;
  }
  get pid() {
    return this.#proc?.child.pid;
  }
  env(database = 'postgres'): Record<string, string> {
    return {
      PGHOST: this.socketDir,
      PGPORT: '5432',
      PGUSER: this.#o.superuser,
      PGDATABASE: database,
      PGAPPNAME: 'walquor',
    };
  }

  async configure(recovery?: {
    target: RecoveryTarget;
    restoreCommand?: string;
    timeline?: number | 'latest';
  }) {
    const d = this.#o.dataDir;
    await chmod(d, 0o700);
    await mkdir(this.socketDir, { recursive: true, mode: 0o700 });
    const ctl = await controlData(this.#o.major, d);
    for (const f of ['postgresql.conf', 'pg_hba.conf', 'pg_ident.conf', 'postgresql.auto.conf'])
      if (existsSync(join(d, f)) && !existsSync(join(d, `${f}.source`)))
        await rename(join(d, f), join(d, `${f}.source`));
    await rm(join(d, 'postmaster.pid'), { force: true });
    await rm(join(d, 'standby.signal'), { force: true });
    const num = (k: string, min: number) => Math.max(min, Number(ctl[k] ?? min));
    const conf: Record<string, string> = {
      listen_addresses: this.#o.listen ? this.#o.listen.address : '',
      port: '5432',
      unix_socket_directories: this.socketDir,
      unix_socket_permissions: '0700',
      shared_buffers: '256MB',
      maintenance_work_mem: '256MB',
      max_wal_size: '4GB',
      // A restored directory may replace its source. Keeping recent WAL lets the archive continue at the branch point.
      ...(this.#o.disposable ? {} : { wal_keep_size: '1GB' }),
      max_connections: String(num('max_connections setting', 20)),
      max_worker_processes: String(num('max_worker_processes setting', 8)),
      max_prepared_transactions: String(num('max_prepared_xacts setting', 0)),
      max_locks_per_transaction: String(num('max_locks_per_xact setting', 64)),
      track_commit_timestamp: ctl['track_commit_timestamp setting'] ?? 'off',
      // A restored copy must never act on the outside world: no archiving, no logical apply workers, no preloaded code.
      archive_mode: 'off',
      hot_standby: 'off',
      max_logical_replication_workers: '0',
      max_wal_senders: '0',
      shared_preload_libraries: '',
      session_preload_libraries: '',
      local_preload_libraries: '',
      autovacuum: this.#o.disposable ? 'off' : 'on',
      fsync: this.#o.disposable ? 'off' : 'on',
      full_page_writes: this.#o.disposable ? 'off' : 'on',
      synchronous_commit: 'off',
      wal_level: 'replica',
      logging_collector: 'off',
      log_destination: 'stderr',
      log_line_prefix: '%m ',
      log_min_messages: 'warning',
      log_checkpoints: 'off',
      lc_messages: 'C',
      timezone: 'UTC',
      log_timezone: 'UTC',
      jit: 'off',
      ssl: 'off',
    };
    if (this.#o.listen) conf.port = '5432';
    if (recovery) {
      if (recovery.restoreCommand) conf.restore_command = recovery.restoreCommand;
      conf.recovery_target_action = 'promote';
      conf.recovery_target_timeline = String(recovery.timeline ?? 'latest');
      const t = recovery.target;
      if (t.type === 'time') conf.recovery_target_time = pgTimestamp(t.value);
      if (t.type === 'lsn') conf.recovery_target_lsn = t.value;
      if (t.type === 'immediate') conf.recovery_target = 'immediate';
      await writeFile(join(d, 'recovery.signal'), '');
    } else await rm(join(d, 'recovery.signal'), { force: true });
    await writeFile(
      join(d, 'postgresql.conf'),
      `# Generated by Walquor for an isolated recovery sandbox.\n${Object.entries(conf)
        .map(([k, v]) => `${k} = ${q(v)}`)
        .join('\n')}\n`,
    );
    await writeFile(join(d, 'postgresql.auto.conf'), '');
    await writeFile(join(d, 'pg_ident.conf'), '');
    await writeFile(
      join(d, 'pg_hba.conf'),
      `local all all trust\n${this.#o.listen ? 'host all walquor_recovery all scram-sha-256\n' : ''}`,
    );
  }

  /** Starts PostgreSQL and waits until recovery finished and connections are accepted. */
  async start(timeoutMs: number, onWait?: () => void) {
    this.#exited = false;
    this.#log = '';
    const args = ['-D', this.#o.dataDir];
    if (this.#o.listen) args.push('-c', `listen_addresses=${this.#o.listen.address}`);
    const p = start(pgBin(this.#o.major, 'postgres'), args, {
      env: {},
      onStderr: (l) => {
        this.#log = `${this.#log}${l}\n`.slice(-64_000);
        this.#o.onLog?.(l);
      },
    });
    this.#proc = p;
    p.stdout.resume();
    p.done
      .catch(() => {})
      .finally(() => {
        this.#exited = true;
      });
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.#o.signal.aborted) {
        await this.stop();
        throw new JobError('aborted', 'Recovery was cancelled');
      }
      if (this.#exited)
        throw new JobError('recovery_failed', `PostgreSQL stopped during recovery: ${this.#fatal()}`, {
          retryable: false,
        });
      if (Date.now() > deadline) {
        await this.stop();
        throw new JobError('recovery_timeout', 'PostgreSQL did not finish recovery in time');
      }
      try {
        const c = await this.connect('postgres');
        try {
          const r = await c.query('select pg_is_in_recovery() as rec');
          if (!r.rows[0].rec) return;
        } finally {
          await c.end();
        }
      } catch (e: any) {
        // Anything but "still starting" is a real problem, e.g. a missing superuser role.
        if (e.code && !['57P03', 'ENOENT', 'ECONNREFUSED', '57P01'].includes(e.code)) {
          await this.stop();
          throw new JobError('recovery_failed', `Restored cluster refused the connection: ${e.message}`, {
            retryable: false,
          });
        }
      }
      onWait?.();
      await sleep(150, this.#o.signal);
    }
  }
  #fatal() {
    const lines = this.#log.trim().split('\n');
    const at = lines.findIndex((l) => /(FATAL|PANIC)/.test(l));
    // The LOG lines right before a FATAL usually name the actual problem.
    return (
      (at >= 0 ? lines.slice(Math.max(0, at - 3), at + 2) : lines.slice(-6)).join(' | ') || 'no log output'
    );
  }
  get stoppedBeforeTarget() {
    return /recovery ended before configured recovery target was reached/.test(this.#log);
  }
  async connect(database: string, user = this.#o.superuser): Promise<pg.Client> {
    const c = new pg.Client({
      host: this.socketDir,
      port: 5432,
      user,
      database,
      connectionTimeoutMillis: 10_000,
      application_name: 'walquor',
    });
    c.on('error', () => {});
    await c.connect();
    return c;
  }
  async query(database: string, sql: string, params: unknown[] = []) {
    const c = await this.connect(database);
    try {
      return (await c.query(sql, params)).rows;
    } finally {
      await c.end();
    }
  }
  /** Fast shutdown; leaves a cleanly stopped data directory. */
  async stop() {
    const p = this.#proc;
    if (p && !this.#exited) {
      p.child.kill('SIGINT');
      const until = Date.now() + 60_000;
      while (!this.#exited && Date.now() < until) await sleep(50);
      if (!this.#exited) p.child.kill('SIGKILL');
      await p.done.catch(() => {});
    }
    await rm(this.socketDir, { recursive: true, force: true });
  }
  /** Puts the source's own configuration back so the directory can be started by a regular PostgreSQL. */
  async releaseDirectory() {
    const d = this.#o.dataDir;
    const own = existsSync(join(d, 'postgresql.conf.source'));
    for (const f of ['postgresql.conf', 'pg_hba.conf', 'pg_ident.conf', 'postgresql.auto.conf'])
      if (existsSync(join(d, `${f}.source`))) await rename(join(d, `${f}.source`), join(d, f));
    if (!own) {
      const minimal =
        "# The source kept its configuration outside the data directory; review before production use.\nlisten_addresses = 'localhost'\n";
      await writeFile(join(d, 'postgresql.conf'), minimal);
      await writeFile(
        join(d, 'pg_hba.conf'),
        'local all all peer\nhost all all 127.0.0.1/32 scram-sha-256\nhost all all ::1/128 scram-sha-256\n',
      );
    }
    await appendFile(join(d, 'postgresql.auto.conf'), '');
  }
}

export async function controlData(major: number, dataDir: string): Promise<Record<string, string>> {
  const out = await run(pgBin(major, 'pg_controldata'), ['-D', dataDir]);
  const fields: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const i = line.search(/:\s/);
    if (i > 0) fields[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return fields;
}
export const readPgVersion = async (dataDir: string) =>
  Number((await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).trim());

export async function initCluster(major: number, dataDir: string, superuser = 'postgres') {
  await run(pgBin(major, 'initdb'), [
    '-D',
    dataDir,
    '-U',
    superuser,
    '-E',
    'UTF8',
    '--locale=C.UTF-8',
    '--auth=trust',
    '--no-sync',
  ]);
}

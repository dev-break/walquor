import { randomBytes } from 'node:crypto';
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { JobContext } from '../../control/context.ts';
import { withIdentityFile } from '../../crypto/age.ts';
import type { RestoreTarget } from '../../domain/spec.ts';
import {
  type CheckResult,
  type DatabaseSummary,
  runChecks,
  type SqlCheck,
  summarize,
} from '../../engine/checks.ts';
import { dumpDatabase, restoreDump } from '../../engine/logical.ts';
import * as pgbackrest from '../../engine/pgbackrest.ts';
import {
  emptyTimings,
  materializeLogical,
  materializePhysical,
  type RestoreContext,
  recoverPhysical,
  requireSpace,
  type Timings,
} from '../../engine/restore.ts';
import { pgTimestamp, type RecoveryTarget, Sandbox } from '../../engine/sandbox.ts';
import { JobError } from '../../lib/errors.ts';
import { parseLsn } from '../../lib/lsn.ts';
import { run } from '../../lib/proc.ts';
import { formatBytes, trimEndOf } from '../../lib/util.ts';
import { pgBin } from '../../pg/binaries.ts';
import { connectPg, libpqEnv, quoteIdent, quoteLiteral, withPg } from '../../pg/connect.ts';
import { openStore } from '../../storage/index.ts';
import { instancePrefix } from '../../storage/layout.ts';
import type { JobRun } from '../runner.ts';

type Ctx = Extract<JobContext, { kind: 'restore' | 'verify' }>;
interface Item {
  name: string;
  passed: boolean;
  detail: string;
}

/** Shared by restores and verifications: both perform the same real recovery and differ only in what happens afterwards. */
export async function restore(r: JobRun) {
  const c = r.context as Ctx;
  const target = c.restore.target as RestoreTarget;
  const recovery = c.restore.recovery as RecoveryTarget;
  const t0 = performance.now();
  const t = emptyTimings();
  const items: Item[] = [];
  const major = c.plan.major;
  const disposable = target.kind !== 'directory';
  if (target.kind === 'directory' && (await stat(join(r.config.restoreDir, target.name)).catch(() => null)))
    throw new JobError('target_exists', `The directory ${target.name} already exists on this worker`, {
      retryable: false,
    });
  const stores = new Map(c.storages.map((s) => [s.id, openStore(s, r.config.fsRoots)]));
  const ctx = (identityFile: string): RestoreContext => ({
    major,
    workDir: r.dir,
    stores,
    identityFile,
    signal: r.signal,
    stage: (n, m) => r.stage(n, m),
    progress: (d, n) => r.progress(d, n),
    log: (l, m) => r.log(l, m),
    onCorrupt: (x) => {
      r.log(
        'error',
        `Damaged copy in storage ${c.storages.find((s) => s.id === x.storageId)?.name}: ${x.message}`,
      );
      void r.api
        .reportCorrupt({
          ...r.lease,
          storageId: x.storageId,
          message: x.message,
          backupId: x.backupId,
          walKey: x.wal?.sources.find((s) => s.storageId === x.storageId)?.key,
        })
        .catch(() => {});
    },
  });
  let sb: Sandbox;
  let dataDir: string;
  let recoveredTo: any = null;
  let used: string[] = [];
  let contents: Record<string, any> = {};

  if (c.plan.mode === 'pgbackrest')
    ({ sb, dataDir, recoveredTo, used } = await fromBackRest(r, c, recovery, disposable, t));
  else
    ({ sb, dataDir, recoveredTo, used, contents } = await withIdentityFile(
      r.dir,
      c.identities as string[],
      async (idFile) => {
        const x = ctx(idFile);
        if (c.plan.mode === 'logical') {
          const only =
            target.kind === 'database'
              ? [target.sourceDatabase]
              : target.kind === 'artifact'
                ? [target.database]
                : null;
          const l = await materializeLogical(x, c.plan.logical!, only, c.jobs, disposable, t);
          return {
            sb: l.sandbox,
            dataDir: l.dataDir,
            recoveredTo: null,
            used: l.usedStorages,
            contents: l.contents,
          };
        }
        const p = c.plan.physical!;
        const m = await materializePhysical(x, p.chain, t);
        const rec = await recoverPhysical(
          x,
          m.dataDir,
          {
            superuser: c.plan.superuser,
            target: recovery,
            wal: p.wal,
            timeline: p.timeline,
            targetCovered: p.targetCovered,
            disposable,
            timeoutMs: 6 * 3600_000,
          },
          t,
        );
        return {
          sb: rec.sandbox,
          dataDir: m.dataDir,
          recoveredTo: rec.recoveredTo,
          used: m.usedStorages,
          contents: {},
        };
      },
    ));

  let keep = false;
  try {
    r.stage('checks', 'Checking the recovered databases');
    const t1 = performance.now();
    items.push({
      name: 'Checksums and decryption',
      passed: true,
      detail: `${formatBytes(t.transferredBytes)} read and authenticated`,
    });
    if (c.plan.mode === 'physical')
      items.push({
        name: 'PostgreSQL backup manifest',
        passed: true,
        detail: `${c.plan.physical!.chain.length} backup(s) match their manifests`,
      });
    items.push({
      name: 'Server start',
      passed: true,
      detail: recoveredTo
        ? `Recovery finished at ${recoveredTo.lsn} on timeline ${recoveredTo.timeline}`
        : `PostgreSQL ${major} accepts connections`,
    });
    // PostgreSQL ends recovery quietly at the first record it cannot read. Without this check, damaged WAL would
    // look like a normal end of the log.
    const end = c.plan.physical?.plannedEnd;
    if (end) {
      // The last record may be incomplete, and the rest of a switched segment is empty.
      const slack = end.partial ? 1024n * 1024n : BigInt(c.plan.physical!.segmentSize);
      const reached = recoveredTo?.replayedLsn ? parseLsn(recoveredTo.replayedLsn) : 0n;
      items.push({
        name: 'WAL replayed to the end',
        passed: reached + slack >= parseLsn(end.lsn),
        detail: `Replayed to ${recoveredTo?.replayedLsn ?? 'an unknown position'}, stored WAL ends at ${end.lsn}`,
      });
    }
    if (c.plan.mode !== 'logical' && c.backup.systemIdentifier) {
      const id = (
        await sb.query('postgres', 'select system_identifier::text as id from pg_control_system()')
      )[0].id;
      items.push({
        name: 'Cluster identity',
        passed: id === c.backup.systemIdentifier,
        detail: `System identifier ${id}`,
      });
    }
    const databases = await summarize(sb);
    items.push({
      name: 'System catalogs',
      passed: true,
      detail: `${databases.length} database(s), ${databases.reduce((s, d) => s + d.tables, 0)} tables read`,
    });
    t.readinessSeconds = (performance.now() - t1) / 1000;
    if (c.plan.mode === 'physical' && recovery.type === 'immediate') {
      const missing = c.backup.databases
        .filter((d: any) => !databases.some((x) => x.name === d.name))
        .map((d: any) => d.name);
      items.push({
        name: 'Databases present',
        passed: !missing.length,
        detail: missing.length ? `Missing: ${missing.join(', ')}` : 'All databases of the backup exist',
      });
    }
    for (const [name, toc] of Object.entries(contents)) {
      const d = databases.find((x) => x.name === name);
      items.push({
        name: `Dump contents of ${name}`,
        passed: d !== undefined && d.tables >= toc.tables,
        detail: `${d?.tables ?? 0} of ${toc.tables} tables, ${d?.indexes ?? 0} indexes restored`,
      });
    }
    const report: any = {
      mode: c.plan.mode,
      serverVersion: major,
      recovery,
      recoveredTo,
      chain: c.plan.physical?.chain.map((x) => x.backupId) ?? [c.backup.id],
      storages: used,
      storageNames: used.map((u) => c.storages.find((s) => s.id === u)?.name),
      coverageUntil: c.plan.physical?.coverageUntil ?? null,
      databases,
      restoredBytes: databases.reduce((s: number, d: DatabaseSummary) => s + d.bytes, 0),
      worker: r.config.worker.name,
    };
    // User checks are not part of the measured recovery time.
    t.totalSeconds = (performance.now() - t0) / 1000;
    const sql: CheckResult[] = await runChecks(sb, major, c.checks as SqlCheck[]);

    if (target.kind === 'artifact') report.artifact = await exportArtifact(r, c, sb, target.database, stores);
    if (target.kind === 'database') {
      report.destination = await loadIntoInstance(r, c, sb, target, t);
      t.totalSeconds = (performance.now() - t0) / 1000;
    }
    if (target.kind === 'directory') {
      r.stage('publish', 'Stopping PostgreSQL cleanly and handing over the data directory');
      await sb.stop();
      await sb.releaseDirectory();
      await mkdir(r.config.restoreDir, { recursive: true });
      const dest = join(r.config.restoreDir, target.name);
      await r.api.assertLease(r.lease);
      await rename(dataDir, dest).catch(async (e) => {
        if (e.code !== 'EXDEV') throw e;
        await cp(dataDir, `${dest}.partial`, { recursive: true, preserveTimestamps: true });
        await rename(`${dest}.partial`, dest);
      });
      report.directory = { worker: r.config.worker.name, path: dest };
      t.totalSeconds = (performance.now() - t0) / 1000;
    }
    if (target.kind === 'sandbox' && target.keepMinutes > 0) {
      const box = sb;
      await r.api.registerSandbox({
        ...r.lease,
        sandboxId: r.job.id,
        restoreId: c.restore.id,
        databases: databases.map((d) => d.name),
        endpoint: {
          worker: r.config.worker.name,
          socketDir: sb.socketDir,
          port: 5432,
          user: c.plan.superuser,
        },
        password: null,
        minutes: target.keepMinutes,
      });
      r.sandboxes.add(r.job.id, async () => {
        await box.stop();
        await rm(r.dir, { recursive: true, force: true });
      });
      keep = true;
      report.sandbox = {
        id: r.job.id,
        worker: r.config.worker.name,
        socketDir: sb.socketDir,
        minutes: target.keepMinutes,
      };
    }
    report.checks = [
      ...items.map((i) => ({ ...i, kind: 'builtin' })),
      ...sql.map((s) => ({
        name: s.name,
        passed: s.passed,
        kind: 'sql',
        detail: s.error ?? `${s.database}: got ${s.actual ?? 'nothing'}, expected ${s.expected}`,
      })),
    ];
    report.ok = report.checks.every((x: Item) => x.passed);
    report.timings = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round(v * 100) / 100]));
    for (const x of report.checks as Item[])
      r.log(x.passed ? 'info' : 'error', `${x.passed ? 'Passed' : 'Failed'}: ${x.name} – ${x.detail}`);
    return { report };
  } finally {
    if (!keep) await sb.stop();
  }
}

async function fromBackRest(r: JobRun, c: Ctx, recovery: RecoveryTarget, disposable: boolean, t: Timings) {
  const { config, secret } = c.pgbackrest!;
  const dataDir = join(r.dir, 'data');
  await mkdir(dataDir, { mode: 0o700 });
  await mkdir(join(r.dir, 'tblspc'), { mode: 0o700 });
  const file = await pgbackrest.writeConfig(r.dir, {
    instanceId: c.backup.instanceId,
    cfg: config,
    secret,
    storages: c.storages,
    processMax: c.jobs,
    restoreTo: dataDir,
  });
  let last: unknown;
  for (const [i, s] of c.storages.entries()) {
    try {
      const listed = await pgbackrest.info(file, config.stanza, i + 1, r.signal);
      const label = c.plan.pgbackrest!.labels[s.id] ?? c.plan.pgbackrest!.label;
      const b = listed.backups.find((x) => x.label === label);
      if (!b)
        throw new JobError(
          'object_missing',
          `pgBackRest repository ${s.name} no longer contains backup ${label}`,
          { retryable: false },
        );
      await requireSpace(r.dir, Math.round(b.info.size * 1.1));
      r.stage('transfer', `pgBackRest restore of ${label} from ${s.name}`);
      const t0 = performance.now();
      const type = { latest: 'default', immediate: 'immediate', time: 'time', lsn: 'lsn' }[recovery.type];
      const value =
        recovery.type === 'time'
          ? pgTimestamp(recovery.value)
          : recovery.type === 'lsn'
            ? recovery.value
            : undefined;
      await pgbackrest.restore(file, config.stanza, {
        repo: i + 1,
        label,
        tablespaceDir: join(r.dir, 'tblspc'),
        type,
        target: value,
        signal: r.signal,
        onLine: (l) => r.log('info', l),
      });
      t.transferSeconds += (performance.now() - t0) / 1000;
      t.transferredBytes += b.info.repository.delta;
      r.stage('recovery', 'Replaying WAL from the pgBackRest archive');
      const t1 = performance.now();
      const sb = new Sandbox({
        major: c.plan.major,
        dataDir,
        superuser: c.plan.superuser,
        signal: r.signal,
        disposable,
      });
      await sb.configure({
        target: recovery,
        restoreCommand: pgbackrest.archiveGet(file, config.stanza, i + 1),
        timeline: 'latest',
      });
      await sb.start(6 * 3600_000);
      const row = (
        await sb.query(
          'postgres',
          'select pg_current_wal_lsn()::text as lsn, (select timeline_id from pg_control_checkpoint()) as tli',
        )
      )[0];
      t.recoverySeconds += (performance.now() - t1) / 1000;
      return {
        sb,
        dataDir,
        recoveredTo: { lsn: row.lsn, timeline: Number(row.tli), stoppedAt: null, lastCommitAt: null },
        used: [s.id],
      };
    } catch (e) {
      last = e;
      if (r.signal.aborted) throw e;
      r.log('warn', `Repository ${s.name} failed: ${(e as Error).message}`);
      await rm(dataDir, { recursive: true, force: true });
      await mkdir(dataDir, { mode: 0o700 });
    }
  }
  throw last;
}

async function exportArtifact(
  r: JobRun,
  c: Ctx,
  sb: Sandbox,
  database: string,
  stores: Map<string, ReturnType<typeof openStore>>,
) {
  if (!(await sb.query('postgres', 'select 1 from pg_database where datname = $1', [database])).length)
    throw new JobError('database_missing', `Database ${database} does not exist at the selected point`, {
      retryable: false,
    });
  r.stage('export', `Exporting ${database} as a portable pg_dump archive`);
  const [storageId, store] = [...stores][0]!;
  const key = `${instancePrefix(c.backup.instanceId)}exports/${c.restore.id}-${r.job.fence}/export.dump.age`;
  const a = await dumpDatabase({
    major: c.plan.major,
    env: sb.env(),
    database,
    store,
    key,
    recipients: c.recipients as string[],
    compressionLevel: 3,
    signal: r.signal,
  });
  return {
    storageId,
    key,
    database,
    bytes: a.bytes,
    sha256: a.sha256,
    plainBytes: a.plainBytes,
    plainSha256: a.plainSha256,
    format: `pg_dump custom format, PostgreSQL ${c.plan.major}`,
  };
}

/**
 * Loads one database into a registered server. Data always goes into a temporary
 * database first. Replacing an existing one is a rename at the very end, and the
 * previous database is kept under a new name instead of being dropped.
 */
async function loadIntoInstance(
  r: JobRun,
  c: Ctx,
  sb: Sandbox,
  target: Extract<RestoreTarget, { kind: 'database' }>,
  t: Timings,
) {
  const dest = c.destination!;
  if (dest.major < c.plan.major)
    throw new JobError(
      'version_downgrade',
      `PostgreSQL ${c.plan.major} data cannot be loaded into PostgreSQL ${dest.major}`,
      { retryable: false },
    );
  const src = (
    await sb.query(
      'postgres',
      'select pg_encoding_to_char(encoding) as enc, datcollate as coll, datctype as ctype from pg_database where datname = $1',
      [target.sourceDatabase],
    )
  )[0];
  if (!src)
    throw new JobError(
      'database_missing',
      `Database ${target.sourceDatabase} does not exist at the selected point`,
      { retryable: false },
    );
  const t0 = performance.now();
  r.stage('load', `Loading ${target.sourceDatabase} into ${dest.name}/${target.database}`);
  const admin = await connectPg(dest.target, { app: 'walquor-restore', statementTimeoutMs: 120_000 });
  const suffix = randomBytes(4).toString('hex');
  const fit = (base: string, tail: string) =>
    trimEndOf(
      Buffer.from(base)
        .subarray(0, 63 - tail.length)
        .toString('utf8'),
      '\uFFFD',
    ) + tail;
  const temp = fit(target.database, `__wq_${suffix}`);
  let created = false;
  try {
    const exists =
      (await admin.query('select 1 from pg_database where datname = $1', [target.database])).rowCount! > 0;
    if (exists && !target.overwrite)
      throw new JobError('target_exists', `Database ${target.database} already exists on ${dest.name}`, {
        retryable: false,
        hint: 'Choose another name, or request replacement explicitly.',
      });
    const plain = `create database ${quoteIdent(temp)} template template0`;
    await admin
      .query(
        `${plain} encoding ${quoteLiteral(src.enc)} lc_collate ${quoteLiteral(src.coll)} lc_ctype ${quoteLiteral(src.ctype)}`,
      )
      .catch(async (e) => {
        r.log(
          'warn',
          `The source locale is not available on ${dest.name} (${e.message}); using the server default`,
        );
        await admin.query(plain);
      });
    created = true;
    const file = join(r.dir, 'transfer.dump');
    // The newer pg_dump can read the older cluster, and its archive format fits the destination's pg_restore.
    await run(
      pgBin(dest.major, 'pg_dump'),
      ['-F', 'c', '--compress=1', '--no-password', '-f', file, '-d', target.sourceDatabase],
      { env: sb.env(target.sourceDatabase), signal: r.signal },
    );
    await restoreDump({
      major: dest.major,
      env: await libpqEnv(dest.target, r.dir, 'walquor-restore', temp),
      database: temp,
      file,
      jobs: c.jobs,
      noOwner: true,
      signal: r.signal,
    });
    await rm(file, { force: true });
    const count =
      "select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where relkind in ('r','p') and nspname !~ '^pg_' and nspname <> 'information_schema'";
    const [want, got] = [
      (await sb.query(target.sourceDatabase, count))[0].n,
      (await withPg(dest.target, { dbname: temp }, (x) => x.query(count))).rows[0].n,
    ];
    if (want !== got)
      throw new JobError('load_incomplete', `Only ${got} of ${want} tables arrived in ${dest.name}`);
    r.stage(
      'switch',
      exists ? 'Replacing the existing database by renaming' : 'Renaming the loaded database into place',
    );
    await r.api.assertLease(r.lease);
    if (r.signal.aborted) throw new JobError('aborted', 'Interrupted before the switch');
    let previous: string | null = null;
    if (exists) {
      previous = fit(target.database, `__before_${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`);
      const kick =
        'select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()';
      await admin.query(`alter database ${quoteIdent(target.database)} with allow_connections false`);
      try {
        await admin.query(kick, [target.database]);
        await admin.query(`alter database ${quoteIdent(target.database)} rename to ${quoteIdent(previous)}`);
      } catch (e) {
        await admin.query(`alter database ${quoteIdent(target.database)} with allow_connections true`);
        throw e;
      }
      await admin.query(`alter database ${quoteIdent(previous)} with allow_connections true`);
      try {
        await admin.query(`alter database ${quoteIdent(temp)} rename to ${quoteIdent(target.database)}`);
      } catch (e) {
        // Put the original back; the applications must not be left without a database.
        await admin.query(`alter database ${quoteIdent(previous)} rename to ${quoteIdent(target.database)}`);
        throw e;
      }
      r.log(
        'warn',
        `The previous database was kept as ${previous}. Drop it yourself after checking the result`,
      );
    } else await admin.query(`alter database ${quoteIdent(temp)} rename to ${quoteIdent(target.database)}`);
    created = false;
    t.loadSeconds += (performance.now() - t0) / 1000;
    return {
      instanceId: dest.id,
      instance: dest.name,
      database: target.database,
      tables: got,
      previousDatabase: previous,
    };
  } finally {
    // Only the temporary database created by this very attempt is dropped.
    if (created)
      await admin
        .query(`drop database if exists ${quoteIdent(temp)}`)
        .catch((e) => r.log('warn', `Temporary database ${temp} could not be removed: ${e.message}`));
    await admin.end().catch(() => {});
  }
}

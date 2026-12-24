import { Readable } from 'node:stream';
import type { JobContext } from '../../control/context.ts';
import { blocking, checkCompatibility } from '../../domain/compat.ts';
import { CoverClock } from '../../domain/cover-clock.ts';
import { takeBaseBackup } from '../../engine/basebackup.ts';
import { dumpDatabase, dumpGlobals } from '../../engine/logical.ts';
import * as pgbackrest from '../../engine/pgbackrest.ts';
import { storeStream } from '../../engine/pipeline.ts';
import { errorInfo, JobError } from '../../lib/errors.ts';
import { parseLsn } from '../../lib/lsn.ts';
import { formatBytes, sleep } from '../../lib/util.ts';
import { connectPg, libpqEnv, type PgTarget } from '../../pg/connect.ts';
import { type Inspection, inspect } from '../../pg/inspect.ts';
import { openStore } from '../../storage/index.ts';
import { backupPrefix } from '../../storage/layout.ts';
import type { ObjectStore, StorageDescriptor } from '../../storage/types.ts';
import { VERSION } from '../../version.ts';
import type { JobRun } from '../runner.ts';

type Ctx = Extract<JobContext, { kind: 'backup' }>;

/** First destination that answers. The others receive the backup through replication jobs. */
async function pickStorage(
  r: JobRun,
  list: StorageDescriptor[],
): Promise<{ d: StorageDescriptor; store: ObjectStore }> {
  let last: unknown;
  for (const d of list) {
    try {
      const store = openStore(d, r.config.fsRoots);
      await Promise.race([
        store.head('.walquor-health'),
        new Promise((_, no) =>
          setTimeout(
            () =>
              no(new JobError('storage_unavailable', `Storage ${d.name} did not answer within 20 seconds`)),
            20_000,
          ).unref(),
        ),
      ]);
      return { d, store };
    } catch (e) {
      last = e;
      r.log('warn', `Storage ${d.name} is not usable: ${errorInfo(e).message}`);
    }
  }
  throw last ?? new JobError('no_storage', 'The policy has no storage destination', { retryable: false });
}
const instanceDoc = (c: Ctx, i: Inspection) => ({
  id: c.instance.id,
  name: c.instance.name,
  host: c.instance.target.host,
  port: c.instance.target.port,
  user: c.instance.target.user,
  versionNum: i.versionNum,
  version: i.version,
  systemIdentifier: i.systemIdentifier,
  bootstrapUser: i.bootstrapUser,
  walSegmentSize: i.walSegmentSize,
});
const artifact = (
  key: string,
  a: { bytes: number; sha256: string; plainBytes: number; plainSha256: string },
) => ({ key, bytes: a.bytes, sha256: a.sha256, plainBytes: a.plainBytes, plainSha256: a.plainSha256 });

export async function backup(r: JobRun) {
  const c = r.context as Ctx;
  r.stage('preflight', 'Checking the source server');
  const info = await inspect(c.instance.target);
  const major = Math.floor(info.versionNum / 10000);
  if (
    c.instance.systemIdentifier &&
    info.systemIdentifier &&
    c.instance.systemIdentifier !== info.systemIdentifier
  )
    throw new JobError(
      'system_changed',
      'The server is a different PostgreSQL cluster than the one registered',
      { retryable: false, hint: 'Register the new cluster as a new instance.' },
    );
  const incremental = c.mode === 'physical' && c.type === 'incr' && c.parent !== null;
  const problems = blocking(checkCompatibility(info, c.mode, { wal: false, incremental }));
  if (problems.length)
    throw new JobError('incompatible', problems.map((p) => p.detail).join(' '), {
      retryable: false,
      hint:
        problems
          .map((p) => p.fix)
          .filter(Boolean)
          .join(' ') || undefined,
    });
  if (c.mode === 'pgbackrest') return backrest(r, c, info);

  const { d, store } = await pickStorage(r, c.storages);
  if (c.mode === 'physical' && c.type !== 'full' && !c.parent)
    r.log('warn', 'No usable parent backup exists; taking a full backup instead');
  const type = c.mode === 'logical' ? 'full' : incremental ? 'incr' : 'full';
  const { backupId } = await r.api.startBackup({
    ...r.lease,
    type,
    parentId: incremental ? c.parent!.id : null,
    storageId: d.id,
  });
  const prefix = backupPrefix(c.instance.id, backupId);
  const startedAt = new Date().toISOString();
  const compression = c.spec.compression;
  r.log('info', `Writing backup ${backupId} to storage ${d.name}`);
  const doc: any = {
    format: 'walquor-backup',
    formatVersion: 1,
    id: backupId,
    mode: c.mode,
    type,
    parentId: incremental ? c.parent!.id : null,
    createdBy: `walquor/${VERSION}`,
    startedAt,
    instance: instanceDoc(c, info),
    encryption: { format: 'age-encryption.org/v1', recipients: c.recipients },
    compression: 'zstd',
  };
  let stored = 0;
  let pgManifest: string | undefined;

  if (c.mode === 'physical') {
    r.stage(
      'copy',
      incremental
        ? `Copying changes since backup ${c.parent!.id}`
        : `Copying the cluster (${formatBytes(info.totalBytes)})`,
    );
    const clock = sampleSource(c.instance.target);
    const { zstdDecompressSync } = await import('node:zlib');
    const res = await takeBaseBackup({
      target: c.instance.target,
      major,
      workDir: r.dir,
      store,
      keyPrefix: prefix,
      recipients: c.recipients,
      parentManifest: incremental ? zstdDecompressSync(Buffer.from(c.parent!.manifest, 'base64')) : undefined,
      expectedBytes: info.totalBytes * 1.2,
      compression,
      maxRateKbps: c.spec.maxRateMBps ? c.spec.maxRateMBps * 1024 : null,
      checkpoint: c.spec.checkpoint,
      label: `walquor ${backupId}`,
      signal: r.signal,
      onProgress: (b) => r.progress(b, incremental ? 0 : info.totalBytes),
      onMessage: (l) =>
        !/^pg_basebackup: (initiating|checkpoint|write-ahead|base backup|syncing|renaming)/.test(l) &&
        r.log('info', l),
    }).catch(async (e) => {
      await clock.stop();
      throw e;
    });
    // The upload may take much longer than the backup itself. Both times come from the moment the backup ended.
    Object.assign(doc, await clock.finish(res.stopLsn));
    doc.wal = { timeline: res.timeline, startLsn: res.startLsn, stopLsn: res.stopLsn, included: true };
    doc.artifacts = {
      base: artifact(`${prefix}base.tar.zst.age`, res.base),
      manifest: artifact(`${prefix}backup_manifest.zst.age`, res.manifest),
    };
    doc.databases = info.databases.map((x) => ({ name: x.name, bytes: x.bytes }));
    doc.sourceBytes = info.totalBytes;
    stored = res.base.bytes + res.manifest.bytes;
    pgManifest = res.pgManifest.toString('base64');
  } else {
    // Every pg_dump has its own snapshot; the earliest one defines what the whole backup guarantees.
    const dbs = info.databases.filter((x) => (c.databases ? c.databases.includes(x.name) : x.canConnect));
    const absent = c.databases?.filter((n) => !info.databases.some((x) => x.name === n)) ?? [];
    if (absent.length)
      throw new JobError('database_missing', `Database does not exist: ${absent.join(', ')}`, {
        retryable: false,
        hint: 'Update the database list of the policy assignment.',
      });
    if (!dbs.length)
      throw new JobError('no_databases', 'No database can be backed up with this role', { retryable: false });
    const env = await libpqEnv(c.instance.target, r.dir, 'walquor-dump');
    const db = await connectPg(c.instance.target);
    doc.consistentAt = (await db.query('select clock_timestamp() as t')).rows[0].t.toISOString();
    await db.end();
    const total = dbs.reduce((s, x) => s + x.bytes, 0);
    r.stage('copy', `Dumping ${dbs.length} database${dbs.length > 1 ? 's' : ''} (${formatBytes(total)})`);
    doc.databases = [];
    for (const [n, x] of dbs.entries()) {
      const key = `${prefix}db-${n}.dump.age`;
      const a = await dumpDatabase({
        major,
        env,
        database: x.name,
        store,
        key,
        recipients: c.recipients,
        compressionLevel: compression.level,
        expectedBytes: x.bytes,
        signal: r.signal,
        onProgress: (b) => r.progress(stored + b, 0),
      });
      doc.databases.push({ name: x.name, bytes: x.bytes, artifact: artifact(key, a) });
      stored += a.bytes;
      r.log('info', `Database ${x.name}: ${formatBytes(a.bytes)} stored`);
    }
    const g = await dumpGlobals(major, env, r.signal);
    const key = `${prefix}globals.sql.zst.age`;
    const a = await storeStream(Readable.from([Buffer.from(g.sql)]), {
      store,
      key,
      recipients: c.recipients,
      compress: { level: 3, threads: 1 },
      signal: r.signal,
    });
    if (!g.passwords)
      r.log('warn', 'Role passwords are not included because the backup role may not read them');
    doc.artifacts = { globals: { ...artifact(key, a), includesPasswords: g.passwords } };
    doc.sourceBytes = total;
    stored += a.bytes;
  }
  doc.finishedAt = new Date().toISOString();
  r.stage('commit', `Publishing the backup (${formatBytes(stored)})`);
  // backup.json is the commit marker: without it nothing in the prefix counts as a backup.
  await store.put(`${prefix}backup.json`, Readable.from([Buffer.from(JSON.stringify(doc, null, 2))]), {
    signal: r.signal,
  });
  await r.api.commitBackup({
    ...r.lease,
    backupId,
    storageId: d.id,
    manifest: doc,
    sourceBytes: doc.sourceBytes,
    storedBytes: stored,
    pgManifest,
  });
  return { backupId, type, storageId: d.id, sourceBytes: doc.sourceBytes, storedBytes: stored };
}

/** Samples time and WAL position of the source while a backup runs. */
function sampleSource(target: PgTarget) {
  const covered = new CoverClock();
  const seen: { at: string; lsn: bigint }[] = [];
  const end = new AbortController();
  const loop = (async () => {
    const db = await connectPg(target, { app: 'walquor-clock' });
    try {
      while (true) {
        const last = end.signal.aborted; // one more sample after the backup has ended
        const r = (
          await db.query(
            `select clock_timestamp() as now, clock_timestamp() - 3 * current_setting('wal_writer_delay')::interval as safe, pg_current_wal_flush_lsn()::text as lsn`,
          )
        ).rows[0];
        covered.add(r.safe.toISOString(), parseLsn(r.lsn));
        seen.push({ at: r.now.toISOString(), lsn: parseLsn(r.lsn) });
        if (last) return;
        await sleep(1000, end.signal);
      }
    } finally {
      await db.end().catch(() => {});
    }
  })();
  loop.catch(() => {});
  const stop = async () => {
    end.abort();
    await loop.catch(() => {});
  };
  return {
    stop,
    async finish(stopLsn: string) {
      await stop();
      const lsn = parseLsn(stopLsn);
      let consistentAt = seen.find((x) => x.lsn >= lsn)?.at;
      if (!consistentAt) {
        const db = await connectPg(target);
        try {
          consistentAt = (await db.query('select clock_timestamp() as t')).rows[0].t.toISOString() as string;
        } finally {
          await db.end();
        }
      }
      return { consistentAt, coversUntil: covered.at(lsn) ?? undefined };
    },
  };
}

async function backrest(r: JobRun, c: Ctx, info: Inspection) {
  const { config, secret } = c.pgbackrest!;
  const file = await pgbackrest.writeConfig(r.dir, {
    instanceId: c.instance.id,
    cfg: config,
    secret,
    storages: c.storages,
    processMax: c.spec.parallelJobs,
  });
  const { backupId } = await r.api.startBackup({
    ...r.lease,
    type: c.type,
    parentId: null,
    storageId: c.storages[0]!.id,
  });
  const startedAt = new Date().toISOString();
  const labels: Record<string, string> = {};
  let first: pgbackrest.BackrestBackup | null = null;
  // Repositories are independent: each one gets its own complete backup, not a copy of the first.
  for (const [i, s] of c.storages.entries()) {
    r.stage('copy', `pgBackRest ${c.type} backup to ${s.name}`);
    const { made } = await pgbackrest.backup(file, config.stanza, i + 1, c.type, r.signal, (l) =>
      r.log('info', l),
    );
    if (made.error) r.log('warn', 'pgBackRest found page checksum errors in the source cluster');
    labels[s.id] = made.label;
    first ??= made;
  }
  const b = first!;
  const doc = {
    format: 'walquor-backup',
    formatVersion: 1,
    id: backupId,
    mode: 'pgbackrest',
    type: b.type,
    parentId: null,
    createdBy: `walquor/${VERSION}`,
    startedAt,
    finishedAt: new Date().toISOString(),
    consistentAt: new Date(b.timestamp.stop * 1000).toISOString(),
    instance: instanceDoc(c, info),
    wal: b.lsn
      ? {
          timeline: Number.parseInt(b.archive.start.slice(0, 8), 16),
          startLsn: b.lsn.start,
          stopLsn: b.lsn.stop,
        }
      : undefined,
    databases: info.databases.map((x) => ({ name: x.name, bytes: x.bytes })),
    pgbackrest: { stanza: config.stanza, label: b.label, labels, storageIds: c.storages.map((s) => s.id) },
    sourceBytes: b.info.size,
  };
  const stored = b.info.repository.delta;
  await r.api.commitBackup({
    ...r.lease,
    backupId,
    storageId: c.storages[0]!.id,
    manifest: doc,
    sourceBytes: b.info.size,
    storedBytes: stored,
  });
  return { backupId, type: b.type, labels, sourceBytes: b.info.size, storedBytes: stored };
}

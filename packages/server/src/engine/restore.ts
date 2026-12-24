import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { errorInfo, JobError } from '../lib/errors.ts';
import { run, start } from '../lib/proc.ts';
import { formatBytes } from '../lib/util.ts';
import { pgBin } from '../pg/binaries.ts';
import { quoteIdent } from '../pg/connect.ts';
import type { ObjectStore } from '../storage/types.ts';
import { dumpContents, restoreDump } from './logical.ts';
import { isIntegrityError, readStream, WaitTimer } from './pipeline.ts';
import { initCluster, type RecoveryTarget, Sandbox } from './sandbox.ts';
import { WalFeed, type WalPlanItem, type WalSource } from './walfeed.ts';

export interface ArtifactRef {
  key: string;
  bytes: number;
  sha256: string;
}
export interface PhysicalStep {
  backupId: string;
  sourceBytes: number;
  base: ArtifactRef;
  manifest: ArtifactRef;
  /** Storages holding this backup, in order of preference. */
  storages: string[];
}
export interface LogicalPlan {
  backupId: string;
  databases: { name: string; artifact: ArtifactRef; sourceBytes: number }[];
  globals: ArtifactRef | null;
  storages: string[];
}
export interface RestoreContext {
  major: number;
  workDir: string;
  stores: Map<string, ObjectStore>;
  identityFile: string;
  signal: AbortSignal;
  stage: (name: string, message: string) => void;
  progress: (done: number, total: number) => void;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  onCorrupt: (what: { backupId?: string; wal?: WalPlanItem; storageId: string; message: string }) => void;
}

/** Wall-clock seconds per phase. Transfer is one streaming pipeline, split by what it was waiting for. */
export interface Timings {
  transferSeconds: number;
  storageWaitSeconds: number;
  decryptAndWriteSeconds: number;
  integritySeconds: number;
  combineSeconds: number;
  recoverySeconds: number;
  loadSeconds: number;
  readinessSeconds: number;
  totalSeconds: number;
  transferredBytes: number;
  walSegments: number;
  walBytes: number;
}
export const emptyTimings = (): Timings => ({
  transferSeconds: 0,
  storageWaitSeconds: 0,
  decryptAndWriteSeconds: 0,
  integritySeconds: 0,
  combineSeconds: 0,
  recoverySeconds: 0,
  loadSeconds: 0,
  readinessSeconds: 0,
  totalSeconds: 0,
  transferredBytes: 0,
  walSegments: 0,
  walBytes: 0,
});
const since = (t0: number) => (performance.now() - t0) / 1000;

export async function requireSpace(dir: string, bytes: number) {
  const s = await statfs(dir);
  const free = s.bavail * s.bsize;
  if (free < bytes)
    throw new JobError(
      'insufficient_space',
      `The worker needs about ${formatBytes(bytes)} of temporary space, ${formatBytes(free)} are free`,
      {
        hint: 'Free space in WALQUOR_WORK_DIR or run this operation in a worker pool with larger disks.',
      },
    );
}

/** Tries each storage that holds the object; damaged copies are reported and skipped. */
async function withFallback<T>(
  ctx: RestoreContext,
  backupId: string,
  storages: string[],
  fn: (store: ObjectStore, storageId: string) => Promise<T>,
): Promise<{ value: T; storageId: string }> {
  let last: unknown;
  for (const id of storages) {
    const store = ctx.stores.get(id);
    if (!store) continue;
    try {
      return { value: await fn(store, id), storageId: id };
    } catch (e: any) {
      if (ctx.signal.aborted) throw e;
      last = e;
      if (isIntegrityError(e)) ctx.onCorrupt({ backupId, storageId: id, message: errorInfo(e).message });
      ctx.log('warn', `Storage ${id} could not provide backup ${backupId}: ${errorInfo(e).message}`);
      if (['wrong_key', 'insufficient_space'].includes(e?.code)) throw e;
    }
  }
  throw (
    last ??
    new JobError('no_copy', `No storage holds a usable copy of backup ${backupId}`, { retryable: false })
  );
}

/** Downloads, verifies and unpacks a chain of physical backups and merges increments into one data directory. */
export async function materializePhysical(
  ctx: RestoreContext,
  chain: PhysicalStep[],
  t: Timings,
): Promise<{ dataDir: string; usedStorages: string[] }> {
  const total = chain.reduce((s, c) => s + c.base.bytes, 0);
  const largest = Math.max(...chain.map((c) => c.sourceBytes));
  // pg_combinebackup writes a second full copy next to the unpacked chain.
  await requireSpace(ctx.workDir, Math.round(largest * (chain.length > 1 ? 2.1 : 1.1)) + 256 * 1024 * 1024);
  const dirs: string[] = [];
  const used = new Set<string>();
  let done = 0;
  ctx.stage(
    'transfer',
    `Fetching ${chain.length} backup${chain.length > 1 ? 's' : ''} (${formatBytes(total)})`,
  );
  const t0 = performance.now();
  for (const [i, step] of chain.entries()) {
    const dir = join(ctx.workDir, `chain-${i}`);
    const { storageId } = await withFallback(ctx, step.backupId, step.storages, async (store) => {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { mode: 0o700 });
      const timer = new WaitTimer();
      await readStream(
        {
          store,
          key: step.base.key,
          identityFile: ctx.identityFile,
          decompress: true,
          expect: step.base,
          signal: ctx.signal,
          timer,
          onBytes: (b) => ctx.progress(done + b, total),
        },
        async (plain, signal) => {
          const tar = start('tar', ['-x', '-p', '--no-same-owner', '-f', '-', '-C', dir], {
            stdin: true,
            signal,
          });
          await Promise.all([pipeline(plain, tar.stdin, { signal }), tar.done]);
        },
      );
      t.storageWaitSeconds += timer.upstreamMs / 1000;
      t.decryptAndWriteSeconds += timer.downstreamMs / 1000;
    });
    used.add(storageId);
    done += step.base.bytes;
    dirs.push(dir);
    ctx.log('info', `Unpacked backup ${step.backupId} from storage ${storageId}`);
  }
  t.transferSeconds += since(t0);
  t.transferredBytes += total;

  ctx.stage('integrity', 'Checking every file against the PostgreSQL backup manifest');
  const t1 = performance.now();
  for (const [i, dir] of dirs.entries()) {
    try {
      // WAL parsing is skipped here: recovery reads that WAL for real a moment later.
      await run(pgBin(ctx.major, 'pg_verifybackup'), ['-n', '-q', dir], { signal: ctx.signal });
    } catch (e: any) {
      if (ctx.signal.aborted) throw e;
      throw new JobError(
        'manifest_mismatch',
        `Backup ${chain[i]!.backupId} does not match its manifest: ${e.message}`,
        { retryable: false, cause: e },
      );
    }
  }
  t.integritySeconds += since(t1);

  let dataDir = dirs[0]!;
  if (dirs.length > 1) {
    ctx.stage('combine', `Reconstructing a full backup from ${dirs.length} parts`);
    const t2 = performance.now();
    const out = join(ctx.workDir, 'data');
    // The inputs are private temporary copies, so hard links are safe and avoid copying unchanged files.
    await run(
      pgBin(ctx.major, 'pg_combinebackup'),
      [...(ctx.major >= 18 ? ['--link'] : []), '--no-sync', '-o', out, ...dirs],
      { signal: ctx.signal },
    );
    for (const d of dirs) await rm(d, { recursive: true, force: true });
    dataDir = out;
    t.combineSeconds += since(t2);
  } else {
    const out = join(ctx.workDir, 'data');
    await rename(dataDir, out);
    dataDir = out;
  }
  return { dataDir, usedStorages: [...used] };
}

export interface RecoverOptions {
  superuser: string;
  target: RecoveryTarget;
  wal: WalPlanItem[] | null;
  timeline: number | null;
  /** The planner proved that the pinned WAL covers the requested time, so reaching its end is a success. */
  targetCovered: boolean;
  disposable: boolean;
  listen?: { address: string; port: number };
  timeoutMs: number;
}
export interface RecoverResult {
  sandbox: Sandbox;
  recoveredTo: {
    lastCommitAt: string | null;
    lsn: string;
    replayedLsn: string | null;
    stoppedAt: string | null;
    timeline: number;
  };
}

/** Starts PostgreSQL on a restored data directory and replays WAL to the requested point. */
export async function recoverPhysical(
  ctx: RestoreContext,
  dataDir: string,
  o: RecoverOptions,
  t: Timings,
): Promise<RecoverResult> {
  const usePitr = o.wal !== null;
  const feed = usePitr
    ? new WalFeed(join(ctx.workDir, 'walfeed'), o.wal!, {
        stores: ctx.stores,
        identityFile: ctx.identityFile,
        signal: ctx.signal,
        onCorrupt: (s: WalSource, item, message) =>
          ctx.onCorrupt({ wal: item, storageId: s.storageId, message }),
      })
    : null;
  if (feed) await mkdir(feed.dir, { recursive: true, mode: 0o700 });
  ctx.stage(
    'recovery',
    usePitr
      ? `Replaying WAL (${o.target.type}${'value' in o.target ? ` ${o.target.value}` : ''})`
      : 'Starting PostgreSQL and replaying the WAL included in the backup',
  );
  const t0 = performance.now();
  let stop: string | null = null;
  let last: string | null = null;
  const watch = (l: string) => {
    const m = /recovery stopping (.*)$/.exec(l);
    if (m) stop = m[1]!;
    const c = /last completed transaction was at log time (.*)$/.exec(l);
    if (c) last = c[1]!;
  };
  const make = () =>
    new Sandbox({
      major: ctx.major,
      dataDir,
      superuser: o.superuser,
      signal: ctx.signal,
      disposable: o.disposable,
      listen: o.listen,
      onLog: watch,
    });
  let sb = make();
  const recovery = (target: RecoveryTarget) => ({
    target,
    restoreCommand: feed?.restoreCommand,
    timeline: o.timeline ?? ('latest' as const),
  });
  try {
    await feed?.start();
    await sb.configure(usePitr ? recovery(o.target) : undefined);
    try {
      await sb.start(o.timeoutMs);
    } catch (e) {
      if (feed?.error) throw feed.error;
      if (!(o.target.type === 'time' && o.targetCovered && sb.stoppedBeforeTarget)) throw e;
      // No transaction committed between the last WAL record and the requested time. PostgreSQL treats that as an
      // error, but the end of the pinned WAL is exactly the requested state.
      ctx.log(
        'info',
        'No later commit exists before the requested time; recovering to the end of the pinned WAL',
      );
      await sb.stop();
      sb = make();
      await sb.configure(recovery({ type: 'latest' }));
      await sb.start(o.timeoutMs);
      if (feed && !feed.readToEnd)
        throw (
          feed.error ??
          new JobError(
            'recovery_incomplete',
            'PostgreSQL stopped before the end of the stored WAL; later transactions would be missing',
            { retryable: false },
          )
        );
      stop = `at the end of WAL, no commits between the last record and ${(o.target as any).value}`;
    }
    const row = (
      await sb.query(
        'postgres',
        `select pg_current_wal_lsn()::text as lsn, pg_last_wal_replay_lsn()::text as replayed, (select timeline_id from pg_control_checkpoint()) as tli`,
      )
    )[0];
    t.recoverySeconds += since(t0);
    if (feed) {
      t.walSegments += feed.served;
      t.walBytes += feed.bytes;
    }
    return {
      sandbox: sb,
      recoveredTo: {
        lastCommitAt: last,
        lsn: row.lsn,
        replayedLsn: row.replayed ?? null,
        stoppedAt: stop,
        timeline: Number(row.tli),
      },
    };
  } catch (e) {
    await sb.stop();
    throw e;
  } finally {
    await feed?.stop();
  }
}

/** Loads logical dumps into a fresh cluster of the same major version. */
export async function materializeLogical(
  ctx: RestoreContext,
  plan: LogicalPlan,
  only: string[] | null,
  jobs: number,
  disposable: boolean,
  t: Timings,
  listen?: { address: string; port: number },
) {
  const dbs = plan.databases.filter((d) => !only || only.includes(d.name));
  if (!dbs.length)
    throw new JobError('database_missing', `The backup does not contain ${only?.join(', ')}`, {
      retryable: false,
    });
  const total = dbs.reduce((s, d) => s + d.artifact.bytes, 0);
  await requireSpace(
    ctx.workDir,
    Math.round(dbs.reduce((s, d) => s + d.sourceBytes, 0) * 1.3 + total) + 256 * 1024 * 1024,
  );
  ctx.stage('transfer', `Fetching ${dbs.length} dump${dbs.length > 1 ? 's' : ''} (${formatBytes(total)})`);
  const t0 = performance.now();
  let done = 0;
  const files: { name: string; file: string }[] = [];
  let used = '';
  const fetch = async (a: ArtifactRef, file: string, decompress: boolean) => {
    const timer = new WaitTimer();
    const r = await withFallback(ctx, plan.backupId, plan.storages, (store) =>
      readStream(
        {
          store,
          key: a.key,
          identityFile: ctx.identityFile,
          decompress,
          expect: a,
          signal: ctx.signal,
          timer,
          onBytes: (b) => ctx.progress(done + b, total),
        },
        (plain, signal) => pipeline(plain, createWriteStream(file, { mode: 0o600 }), { signal }),
      ),
    );
    used = r.storageId;
    t.storageWaitSeconds += timer.upstreamMs / 1000;
    t.decryptAndWriteSeconds += timer.downstreamMs / 1000;
  };
  for (const [i, d] of dbs.entries()) {
    const file = join(ctx.workDir, `dump-${i}`);
    await fetch(d.artifact, file, false);
    done += d.artifact.bytes;
    files.push({ name: d.name, file });
  }
  const globals = join(ctx.workDir, 'globals.sql');
  if (plan.globals) await fetch(plan.globals, globals, true);
  t.transferSeconds += since(t0);
  t.transferredBytes += total;

  ctx.stage('load', 'Creating an empty cluster and loading the dumps');
  const t1 = performance.now();
  const dataDir = join(ctx.workDir, 'data');
  await initCluster(ctx.major, dataDir);
  const sb = new Sandbox({
    major: ctx.major,
    dataDir,
    superuser: 'postgres',
    signal: ctx.signal,
    disposable,
    listen,
  });
  await sb.configure();
  const contents: Record<string, Awaited<ReturnType<typeof dumpContents>>> = {};
  try {
    await sb.start(120_000);
    if (plan.globals)
      // Errors are expected here (role "postgres" already exists), so the script runs without ON_ERROR_STOP.
      await run(pgBin(ctx.major, 'psql'), ['-X', '-q', '-f', globals], { env: sb.env(), signal: ctx.signal });
    for (const f of files) {
      contents[f.name] = await dumpContents(ctx.major, f.file, ctx.signal);
      if (f.name !== 'postgres')
        await sb.query('postgres', `create database ${quoteIdent(f.name)} template template0`);
      await restoreDump({
        major: ctx.major,
        env: sb.env(),
        database: f.name,
        file: f.file,
        jobs,
        signal: ctx.signal,
      });
      ctx.log('info', `Loaded database ${f.name}`);
      await rm(f.file, { force: true });
    }
  } catch (e) {
    await sb.stop();
    throw e;
  }
  t.loadSeconds += since(t1);
  return { sandbox: sb, dataDir, contents, usedStorages: [used] };
}
export const listDir = (d: string) => readdir(d);

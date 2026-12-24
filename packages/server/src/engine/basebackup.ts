import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { JobError } from '../lib/errors.ts';
import { start } from '../lib/proc.ts';
import { pgBin } from '../pg/binaries.ts';
import { libpqEnv, type PgTarget } from '../pg/connect.ts';
import type { ObjectStore } from '../storage/types.ts';
import { failWith, guarded, type StoredArtifact, storeStream } from './pipeline.ts';
import { TarTap } from './tar-tap.ts';

export interface BaseBackupOptions {
  target: PgTarget;
  major: number;
  workDir: string;
  store: ObjectStore;
  keyPrefix: string;
  recipients: string[];
  /** Manifest of the parent backup; makes this backup incremental (PostgreSQL 17+). */
  parentManifest?: Buffer;
  expectedBytes: number;
  compression: { level: number; threads: number };
  maxRateKbps?: number | null;
  checkpoint: 'fast' | 'spread';
  label: string;
  signal: AbortSignal;
  onProgress: (bytes: number) => void;
  onMessage: (line: string) => void;
}
export interface BaseBackupResult {
  base: StoredArtifact;
  manifest: StoredArtifact;
  timeline: number;
  startLsn: string;
  stopLsn: string;
  /** Plain backup_manifest, the parent reference for the next incremental backup. */
  pgManifest: Buffer;
}

export function parseBackupManifest(buf: Buffer) {
  const m = JSON.parse(buf.toString('utf8'));
  const ranges = m['WAL-Ranges'] as { Timeline: number; 'Start-LSN': string; 'End-LSN': string }[];
  if (!ranges?.length) throw new JobError('manifest_mismatch', 'backup_manifest has no WAL ranges');
  const newest = ranges.reduce((a, b) => (b.Timeline > a.Timeline ? b : a), ranges[0]!);
  const oldest = ranges.reduce((a, b) => (b.Timeline < a.Timeline ? b : a), ranges[0]!);
  return {
    systemIdentifier: m['System-Identifier'] ? String(m['System-Identifier']) : null,
    timeline: newest.Timeline,
    startLsn: oldest['Start-LSN'],
    stopLsn: newest['End-LSN'],
  };
}

/**
 * Agentless physical backup over the replication protocol. The WAL needed to reach
 * consistency is fetched into the same tar, so every backup can be restored on its own
 * even if the continuous WAL archive is unavailable.
 */
export async function takeBaseBackup(o: BaseBackupOptions): Promise<BaseBackupResult> {
  const env = await libpqEnv(o.target, o.workDir, 'walquor-basebackup');
  const args = [
    '-D',
    '-',
    '-F',
    'tar',
    '-X',
    'fetch',
    '-c',
    o.checkpoint,
    '-l',
    o.label,
    '--no-password',
    '-v',
  ];
  if (o.maxRateKbps) args.push(`--max-rate=${Math.max(32, Math.min(1048576, Math.round(o.maxRateKbps)))}k`);
  if (o.parentManifest) {
    const file = join(o.workDir, 'parent_manifest');
    await writeFile(file, o.parentManifest, { mode: 0o600 });
    args.push(`--incremental=${file}`);
  }
  const p = start(pgBin(o.major, 'pg_basebackup'), args, { env, signal: o.signal, onStderr: o.onMessage });
  const tap = new TarTap('backup_manifest');
  const src = guarded(p);
  src.on('error', (e) => tap.destroy(e));
  tap.on('close', () => src.destroy());
  let base: StoredArtifact;
  try {
    base = await storeStream(src.pipe(tap), {
      store: o.store,
      key: `${o.keyPrefix}base.tar.zst.age`,
      recipients: o.recipients,
      compress: o.compression,
      expectedBytes: o.expectedBytes,
      signal: o.signal,
      onBytes: o.onProgress,
    });
  } catch (e: any) {
    const text = `${e?.message ?? ''}\n${p.stderr()}`;
    if (/requested WAL segment .* has already been removed|could not find WAL file/.test(text))
      throw new JobError('wal_recycled', 'The source removed WAL that the backup still needed', {
        cause: e,
        hint: 'Enable WAL archiving for this policy (its replication slot retains WAL) or raise wal_keep_size on the source.',
      });
    if (/WAL summar/i.test(text))
      throw new JobError(
        'wal_summary_missing',
        'The source has no complete WAL summaries for this incremental backup',
        { cause: e, hint: 'Take a new full backup. Check summarize_wal and wal_summary_keep_time.' },
      );
    return failWith(p, e);
  }
  if (!tap.captured)
    throw new JobError('manifest_missing', 'pg_basebackup did not produce a backup manifest');
  const info = parseBackupManifest(tap.captured);
  const manifest = await storeStream(Readable.from([tap.captured]), {
    store: o.store,
    key: `${o.keyPrefix}backup_manifest.zst.age`,
    recipients: o.recipients,
    compress: { level: 3, threads: 1 },
    signal: o.signal,
  });
  return { base, manifest, ...info, pgManifest: tap.captured };
}

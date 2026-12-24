import type { Queryable } from '../db/pool.ts';
import { latestRecoverable } from './recovery.ts';

export interface Objectives {
  rpo: {
    targetSeconds: number;
    estimatedSeconds: number | null;
    recoverableAt: string | null;
    source: 'wal' | 'backup' | null;
    breached: boolean;
  };
  rto: {
    targetSeconds: number;
    measuredSeconds: number | null;
    measuredAt: string | null;
    /** Median of recent measurements scaled by data size; null until something was measured. */
    estimatedSeconds: number | null;
    samples: number;
    breached: boolean;
  };
}
/** Targets are configured, measurements come from real recoveries, estimates are derived and labelled as such. */
export async function objectives(
  q: Queryable,
  i: { id: string; rpo_target_seconds: number; rto_target_seconds: number; size_bytes: number | null },
): Promise<Objectives> {
  const { at, source } = await latestRecoverable(q, i.id);
  const rpo = at ? Math.max(0, (Date.now() - Date.parse(at)) / 1000) : null;
  const runs = (
    await q.query(
      `select r.duration_seconds as s, r.finished_at as at, coalesce((r.report->>'restoredBytes')::bigint, b.source_bytes) as bytes from restores r join backups b on b.id = r.backup_id
       where r.instance_id = $1 and r.status = 'succeeded' and r.duration_seconds is not null order by r.finished_at desc limit 7`,
      [i.id],
    )
  ).rows;
  let estimate: number | null = null;
  if (runs.length) {
    const scaled = runs
      .map((r) => r.s * Math.max(1, (i.size_bytes ?? r.bytes ?? 1) / Math.max(1, r.bytes ?? 1)))
      .sort((a: number, b: number) => a - b);
    estimate = scaled[Math.floor(scaled.length / 2)]!;
  }
  const measured = runs[0]?.s ?? null;
  return {
    rpo: {
      targetSeconds: i.rpo_target_seconds,
      estimatedSeconds: rpo,
      recoverableAt: at,
      source,
      breached: rpo === null || rpo > i.rpo_target_seconds,
    },
    rto: {
      targetSeconds: i.rto_target_seconds,
      measuredSeconds: measured,
      measuredAt: runs[0]?.at?.toISOString() ?? null,
      estimatedSeconds: estimate,
      samples: runs.length,
      breached: measured !== null && measured > i.rto_target_seconds,
    },
  };
}

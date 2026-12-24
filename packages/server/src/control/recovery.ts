import type { Db, Queryable, Tx } from '../db/pool.ts';
import { advisoryLock } from '../db/pool.ts';
import {
  type BaseRef,
  type Coverage,
  chooseBase,
  coverage,
  type Leg,
  recoveryWindows,
  type WalState,
} from '../domain/coverage.ts';
import type { RestoreTarget } from '../domain/spec.ts';
import type { ArtifactRef, LogicalPlan, PhysicalStep } from '../engine/restore.ts';
import type { RecoveryTarget } from '../engine/sandbox.ts';
import type { WalPlanItem } from '../engine/walfeed.ts';
import { conflict, invalid, JobError, notFound } from '../lib/errors.ts';
import { historyName, parseHistory, parseLsn, segmentName } from '../lib/lsn.ts';
import { enqueue } from './jobs.ts';

/** Reads the WAL archive state, optionally limited to what one storage holds. */
export async function loadWalState(
  q: Queryable,
  instanceId: string,
  storageId?: string | null,
): Promise<WalState> {
  const cond = `exists (select 1 from wal_copies c where c.wal_id = w.id and c.status = 'available' ${storageId ? 'and c.storage_id = $2' : ''})`;
  const args = storageId ? [instanceId, storageId] : [instanceId];
  const islands = (
    await q.query(
      `select timeline, min(segno)::text as from, max(segno)::text as to, max(covers_until) as covers from (
         select timeline, segno, covers_until, segno - row_number() over (partition by timeline order by segno) as grp
         from wal_objects w where instance_id = $1 and kind = 'segment' and ${cond}) x group by timeline, grp order by timeline, min(segno)`,
      args,
    )
  ).rows;
  const rest = (
    await q.query(
      `select kind, timeline, segno::text as segno, end_lsn::text as end, covers_until as covers, content from wal_objects w where instance_id = $1 and kind <> 'segment' and ${cond}`,
      args,
    )
  ).rows;
  const seg = (
    await q.query(
      "select coalesce((select segment_size from wal_streams where instance_id = $1), (select (inspection->>'walSegmentSize')::int from instances where id = $1), 16777216) as s",
      [instanceId],
    )
  ).rows[0].s;
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    segmentSize: Number(seg),
    islands: islands.map((r) => ({
      timeline: r.timeline,
      from: BigInt(r.from),
      to: BigInt(r.to),
      coversUntil: iso(r.covers),
    })),
    partials: rest
      .filter((r) => r.kind === 'partial')
      .map((r) => ({
        timeline: r.timeline,
        segno: BigInt(r.segno),
        endLsn: r.end,
        coversUntil: iso(r.covers),
      })),
    histories: new Map(
      rest.filter((r) => r.kind === 'history').map((r) => [r.timeline, parseHistory(r.content ?? '')]),
    ),
  };
}

const USABLE_COPY =
  "exists (select 1 from backup_copies c where c.backup_id = b.id and c.status = 'available'";
export async function physicalBases(
  q: Queryable,
  instanceId: string,
  storageId?: string | null,
): Promise<BaseRef[]> {
  // A backup counts only when its whole chain of parents is available too.
  const rows = (
    await q.query(
      `with recursive ok as (
         select b.id, b.timeline, b.stop_lsn, b.consistent_at, b.covers_until from backups b
           where b.instance_id = $1 and b.mode = 'physical' and b.status = 'available' and b.parent_id is null and ${USABLE_COPY} and ($2::uuid is null or c.storage_id = $2))
         union all
         select b.id, b.timeline, b.stop_lsn, b.consistent_at, b.covers_until from backups b join ok on ok.id = b.parent_id
           where b.status = 'available' and ${USABLE_COPY} and ($2::uuid is null or c.storage_id = $2)))
       select id, timeline, stop_lsn::text as stop, consistent_at, covers_until from ok`,
      [instanceId, storageId ?? null],
    )
  ).rows;
  return rows.map((r) => ({
    id: r.id,
    timeline: r.timeline,
    stopLsn: r.stop,
    consistentAt: r.consistent_at.toISOString(),
    coversUntil: r.covers_until?.toISOString(),
  }));
}

export async function recoveryState(q: Queryable, instanceId: string, storageId?: string | null) {
  const [bases, wal] = [
    await physicalBases(q, instanceId, storageId),
    await loadWalState(q, instanceId, storageId),
  ];
  const { windows, perBackup } = recoveryWindows(bases, wal);
  return { bases, wal, windows, perBackup };
}

/** The newest moment this instance can provably be restored to, whatever the backup mode. */
export async function latestRecoverable(
  q: Queryable,
  instanceId: string,
): Promise<{ at: string | null; source: 'wal' | 'backup' | null }> {
  const { perBackup } = await recoveryState(q, instanceId);
  let at: string | null = null;
  let source: 'wal' | 'backup' | null = null;
  for (const c of perBackup.values())
    if (!at || c.until > at) [at, source] = [c.until, c.legs.length ? 'wal' : 'backup'];
  const other = (
    await q.query(
      `select max(coalesce((manifest->'recovery'->>'until')::timestamptz, consistent_at)) as at from backups b where instance_id = $1 and mode <> 'physical' and status = 'available' and ${USABLE_COPY})`,
      [instanceId],
    )
  ).rows[0]?.at as Date | null;
  if (other && (!at || other.toISOString() > at)) return { at: other.toISOString(), source: 'backup' };
  return { at, source };
}

export interface RestoreRequest {
  orgId: string;
  instanceId: string;
  kind: 'restore' | 'verify' | 'drill';
  backupId?: string | null;
  storageId?: string | null;
  recovery: RecoveryTarget;
  target: RestoreTarget;
  checks?: unknown[];
  requestedBy: string;
  trigger: 'manual' | 'schedule' | 'system';
  dedupeKey?: string;
  poolId?: string | null;
  correlationId?: string;
}

/**
 * Validates a restore against the actual archive, pins every backup it needs and queues it.
 * The instance lock is shared with retention: a backup is either pinned here first or
 * already marked for deletion, never both.
 */
export async function createRestore(
  db: Db,
  r: RestoreRequest,
): Promise<{ restoreId: string; jobId: string | null }> {
  return db.tx(async (tx) => {
    await advisoryLock(tx, 'instance', r.instanceId);
    const inst = (
      await tx.query('select * from instances where id = $1 and org_id = $2', [r.instanceId, r.orgId])
    ).rows[0];
    if (!inst) throw notFound('Instance');
    const at = r.recovery.type === 'time' ? new Date(r.recovery.value).toISOString() : null;
    let backup: any;
    if (r.backupId) {
      backup = (
        await tx.query("select * from backups where id = $1 and instance_id = $2 and status = 'available'", [
          r.backupId,
          r.instanceId,
        ])
      ).rows[0];
      if (!backup) throw invalid('backup_unavailable', 'The selected backup is not available');
    } else {
      const { bases, wal } = await recoveryState(tx, r.instanceId, r.storageId);
      const pick = chooseBase(bases, wal, at);
      // An instance may have moved to another mode: "latest" means the newest state of any backup.
      const newer =
        pick && !at
          ? (
              await tx.query(
                "select b.* from backups b where instance_id = $1 and mode <> 'physical' and status = 'available' and consistent_at > $2 and exists (select 1 from backup_copies c where c.backup_id = b.id and c.status = 'available' and ($3::uuid is null or c.storage_id = $3)) order by consistent_at desc limit 1",
                [r.instanceId, pick.coverage.until, r.storageId ?? null],
              )
            ).rows[0]
          : null;
      if (newer) backup = newer;
      else if (pick) backup = (await tx.query('select * from backups where id = $1', [pick.base.id])).rows[0];
      else if (at && bases.length)
        throw invalid(
          'time_not_covered',
          `No backup and WAL chain covers ${at}`,
          'Pick a time inside one of the recovery windows shown on the timeline.',
        );
      else
        backup = (
          await tx.query(
            `select b.* from backups b where instance_id = $1 and status = 'available' and ($2::timestamptz is null or (mode = 'pgbackrest' and consistent_at <= $2)) order by consistent_at desc limit 1`,
            [r.instanceId, at],
          )
        ).rows[0];
      if (!backup) throw invalid('no_backup', 'There is no backup that can satisfy this request');
    }
    if (backup.mode === 'logical' && !['latest', 'immediate'].includes(r.recovery.type))
      throw invalid(
        'pitr_unsupported',
        'Logical backups cannot be recovered to a point in time',
        'Choose a physical backup with WAL archiving.',
      );
    if (backup.mode === 'physical' && ['time', 'lsn'].includes(r.recovery.type)) {
      const { cov } = await coverageOf(tx, backup, r.storageId);
      if (at && (at < backup.consistent_at.toISOString() || at > cov.until))
        throw invalid(
          'time_not_covered',
          `This backup can be recovered from ${backup.consistent_at.toISOString()} to ${cov.until}`,
          'Pick a time inside one of the recovery windows shown on the timeline.',
        );
      if (r.recovery.type === 'lsn') {
        const l = parseLsn(r.recovery.value);
        if (l < parseLsn(backup.stop_lsn) || l > parseLsn(cov.endLsn))
          throw invalid(
            'lsn_not_covered',
            `This backup can be recovered from ${backup.stop_lsn} to ${cov.endLsn}`,
          );
      }
    }
    if (
      r.storageId &&
      !(
        await tx.query(
          "select 1 from backup_copies where backup_id = $1 and storage_id = $2 and status = 'available'",
          [backup.id, r.storageId],
        )
      ).rowCount
    )
      throw invalid('no_copy', 'The selected storage has no usable copy of this backup');
    let poolId = r.poolId ?? inst.pool_id;
    let conflictKey: string | null = null;
    if (r.target.kind === 'database') {
      const t = (
        await tx.query(
          'select * from instances where id = $1 and org_id = $2 and decommissioned_at is null',
          [r.target.instanceId, r.orgId],
        )
      ).rows[0];
      if (!t) throw notFound('Target instance');
      if (t.protected)
        throw conflict(
          'target_protected',
          `Instance ${t.name} is protected and cannot be a restore target`,
          'Remove the protection on the instance first if this is really intended.',
        );
      if (r.target.overwrite && r.target.confirm !== `${t.name}/${r.target.database}`)
        throw invalid(
          'confirmation_required',
          `Replacing a database needs the confirmation text "${t.name}/${r.target.database}"`,
        );
      if (['postgres', 'template0', 'template1'].includes(r.target.database))
        throw invalid('invalid_target', 'System databases cannot be a restore target');
      poolId = t.pool_id;
      conflictKey = `dbwrite:${t.id}:${r.target.database}`;
    }
    const restoreId = (
      await tx.query(
        `insert into restores(org_id, instance_id, backup_id, kind, target, recovery, storage_id, requested_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [
          r.orgId,
          r.instanceId,
          backup.id,
          r.kind,
          JSON.stringify(r.target),
          JSON.stringify(r.recovery),
          r.storageId ?? null,
          r.requestedBy,
        ],
      )
    ).rows[0].id as string;
    const jobId = await enqueue(tx, {
      orgId: r.orgId,
      poolId,
      type: r.kind === 'restore' ? 'restore' : 'verify',
      instanceId: r.instanceId,
      policyId: backup.policy_id,
      payload: { restoreId, backupId: backup.id, checks: r.checks ?? null },
      conflictKey,
      dedupeKey: r.dedupeKey,
      trigger: r.trigger,
      requestedBy: r.requestedBy,
      priority: r.kind === 'restore' ? 50 : 0,
      maxAttempts: 2,
      retrySeconds: 30,
      correlationId: r.correlationId,
    });
    if (!jobId) {
      await tx.query('delete from restores where id = $1', [restoreId]);
      return { restoreId, jobId: null };
    }
    await tx.query('update restores set job_id = $1 where id = $2', [jobId, restoreId]);
    await pinChain(tx, backup.id, jobId);
    return { restoreId, jobId };
  });
}
export const pinChain = (tx: Tx, backupId: string, jobId: string) =>
  tx.query(
    `with recursive chain as (select id, parent_id from backups where id = $1 union all select b.id, b.parent_id from backups b join chain c on b.id = c.parent_id)
     insert into backup_pins(backup_id, job_id) select id, $2 from chain on conflict do nothing`,
    [backupId, jobId],
  );

async function coverageOf(
  q: Queryable,
  backup: any,
  storageId?: string | null,
): Promise<{ cov: Coverage; wal: WalState }> {
  const wal = await loadWalState(q, backup.instance_id, storageId);
  return {
    cov: coverage(
      {
        id: backup.id,
        timeline: backup.timeline,
        stopLsn: backup.stop_lsn,
        consistentAt: backup.consistent_at.toISOString(),
        coversUntil: backup.covers_until?.toISOString(),
      },
      wal,
    ),
    wal,
  };
}
const ref = (a: any): ArtifactRef => ({ key: a.key, bytes: a.bytes, sha256: a.sha256 });

export interface RestorePlan {
  mode: 'physical' | 'logical' | 'pgbackrest';
  major: number;
  superuser: string;
  physical?: {
    chain: PhysicalStep[];
    wal: WalPlanItem[] | null;
    timeline: number | null;
    targetCovered: boolean;
    /** Where replay must end when everything is recovered. */
    plannedEnd: { lsn: string; partial: boolean } | null;
    segmentSize: number;
    coverageUntil: string;
  };
  logical?: LogicalPlan;
  pgbackrest?: { label: string; labels: Record<string, string> };
}

/** Freezes the exact list of objects a restore will read. */
export async function planRestore(
  q: Queryable,
  backupId: string,
  recovery: RecoveryTarget,
  storageId: string | null,
): Promise<RestorePlan> {
  const chain = (
    await q.query(
      `with recursive chain as (select b.*, 0 as depth from backups b where id = $1 union all select b.*, c.depth + 1 from backups b join chain c on b.id = c.parent_id) select * from chain order by depth desc`,
      [backupId],
    )
  ).rows;
  const b = chain.at(-1);
  if (!b) throw notFound('Backup');
  const copies = (
    await q.query(
      `select c.backup_id, c.storage_id from backup_copies c join storages s on s.id = c.storage_id left join policy_destinations d on d.storage_id = c.storage_id and d.policy_id = $3
       where c.backup_id = any($1) and c.status = 'available' and ($2::uuid is null or c.storage_id = $2)
       order by (s.status = 'unavailable'), d.position nulls last, c.storage_id`,
      [chain.map((c) => c.id), storageId, b.policy_id],
    )
  ).rows;
  const where = (id: string) => copies.filter((c) => c.backup_id === id).map((c) => c.storage_id as string);
  const major = Math.floor(b.server_version_num / 10000);
  const base = { mode: b.mode, major, superuser: b.manifest.instance?.bootstrapUser ?? 'postgres' };
  if (b.mode === 'pgbackrest')
    return {
      ...base,
      pgbackrest: { label: b.manifest.pgbackrest.label, labels: b.manifest.pgbackrest.labels ?? {} },
    };
  if (b.mode === 'logical') {
    const m = b.manifest;
    return {
      ...base,
      logical: {
        backupId: b.id,
        storages: where(b.id),
        globals: m.artifacts.globals ? ref(m.artifacts.globals) : null,
        databases: m.databases.map((d: any) => ({
          name: d.name,
          artifact: ref(d.artifact),
          sourceBytes: d.bytes,
        })),
      },
    };
  }
  const { cov, wal } = await coverageOf(q, b, storageId);
  const usePitr = recovery.type !== 'immediate' && cov.legs.length > 0;
  // Checked again for every attempt: WAL may have turned out to be missing or damaged since the request.
  const until0 = recovery.type === 'time' ? new Date(recovery.value).toISOString() : null;
  if (until0 && cov.until < until0)
    throw new JobError(
      'time_not_covered',
      `The stored WAL now proves recovery only up to ${cov.until}, not to ${until0}`,
      { retryable: false, hint: 'Choose an earlier moment, or another storage.' },
    );
  if (recovery.type === 'lsn' && parseLsn(cov.endLsn) < parseLsn(recovery.value))
    throw new JobError('lsn_not_covered', `The stored WAL now ends at ${cov.endLsn}`, { retryable: false });
  let items: WalPlanItem[] | null = null;
  if (usePitr) {
    const until = recovery.type === 'time' ? new Date(recovery.value).toISOString() : null;
    items = await walItems(
      q,
      b.instance_id,
      cov.legs,
      wal.segmentSize!,
      storageId,
      until,
      recovery.type === 'lsn' ? recovery.value : null,
    );
    for (const [tli] of wal.histories)
      if (tli <= cov.timeline) items.push(...(await historyItem(q, b.instance_id, tli, storageId)));
  }
  return {
    ...base,
    physical: {
      chain: chain.map((c) => ({
        backupId: c.id,
        sourceBytes: c.source_bytes,
        base: ref(c.manifest.artifacts.base),
        manifest: ref(c.manifest.artifacts.manifest),
        storages: where(c.id),
      })),
      wal: items,
      timeline: cov.timeline === b.timeline ? null : cov.timeline,
      targetCovered: until0 !== null && cov.until >= until0,
      plannedEnd:
        usePitr && recovery.type === 'latest' ? { lsn: cov.endLsn, partial: cov.usesPartial } : null,
      segmentSize: wal.segmentSize!,
      coverageUntil: cov.until,
    },
  };
}
const SOURCES = `(select json_agg(json_build_object('storageId', c.storage_id, 'key', c.object_key) order by (s.status = 'unavailable'), c.storage_id)
  from wal_copies c join storages s on s.id = c.storage_id where c.wal_id = w.id and c.status = 'available' and ($4::uuid is null or c.storage_id = $4))`;

async function walItems(
  q: Queryable,
  instanceId: string,
  legs: Leg[],
  segSize: number,
  storageId: string | null,
  until: string | null,
  lsn: string | null,
) {
  const out: (WalPlanItem & { covers: string | null; end: string | null })[] = [];
  for (const leg of legs) {
    const rows = (
      await q.query(
        `select distinct on (w.segno) w.segno::text as segno, sha256, covers_until as covers, end_lsn::text as end, ${SOURCES} as sources from wal_objects w
         where instance_id = $1 and timeline = $2 and kind in ('segment','partial') and segno between $3::bigint and coalesce($5::bigint, 9223372036854775807)
           and exists (select 1 from wal_copies c where c.wal_id = w.id and c.status = 'available' and ($4::uuid is null or c.storage_id = $4))
         order by w.segno, (kind = 'segment') desc`, // a plain "segno" would mean the text above: 10 before 9
        [instanceId, leg.timeline, String(leg.from), storageId, leg.to === null ? null : String(leg.to)],
      )
    ).rows;
    let next = leg.from;
    for (const r of rows) {
      // PostgreSQL takes a missing file for the end of the archive, so a hole would silently cost data.
      if (BigInt(r.segno) !== next) break;
      next++;
      out.push({
        name: segmentName(leg.timeline, BigInt(r.segno), segSize),
        sha256: r.sha256,
        sources: r.sources,
        covers: r.covers?.toISOString() ?? null,
        end: r.end,
      });
    }
    if (next === leg.from || (leg.to !== null && next <= leg.to))
      throw new JobError(
        'wal_missing',
        `WAL file ${segmentName(leg.timeline, next, segSize)} is no longer available in any storage`,
      );
  }
  // WAL after the first segment that proves the target is covered is irrelevant.
  let last = out.length - 1;
  if (until) {
    const i = out.findIndex((x) => x.covers !== null && x.covers >= until);
    if (i >= 0) last = i;
  } else if (lsn) {
    const i = out.findIndex((x) => x.end !== null && parseLsn(x.end) >= parseLsn(lsn));
    if (i >= 0) last = i;
  }
  return out.slice(0, last + 1).map(({ name, sha256, sources }) => ({ name, sha256, sources }));
}
async function historyItem(
  q: Queryable,
  instanceId: string,
  tli: number,
  storageId: string | null,
): Promise<WalPlanItem[]> {
  const r = (
    await q.query(
      `select sha256, ${SOURCES} as sources from wal_objects w where instance_id = $1 and kind = 'history' and timeline = $2 and $3::text is null`,
      [instanceId, tli, null, storageId],
    )
  ).rows[0];
  return r?.sources ? [{ name: historyName(tli), sha256: r.sha256, sources: r.sources }] : [];
}

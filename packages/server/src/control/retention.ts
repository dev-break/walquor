import type { Db, Queryable, Tx } from '../db/pool.ts';
import { advisoryLock } from '../db/pool.ts';
import { planRetention, type RetentionBackup, type RetentionPlan } from '../domain/retention.ts';
import { PolicySpec } from '../domain/spec.ts';
import { conflict, notFound } from '../lib/errors.ts';
import { formatLsn, parseLsn, segnoOf } from '../lib/lsn.ts';
import { type Actor, audit, SYSTEM } from './audit.ts';
import { enqueue } from './jobs.ts';

/**
 * A running recovery works from a list of objects that was fixed when it started. Unfinished segments that were
 * replaced since then stay until it is done.
 */
export const DELETABLE = `not (d.requested_by = 'superseded partial' and exists (
  select 1 from jobs j where j.instance_id = d.instance_id and j.type in ('restore','verify') and j.status = 'running' and j.started_at < d.created_at))`;

export interface StoragePlan extends RetentionPlan {
  storageId: string;
  storageName: string;
  policyId: string;
  policyName: string;
  removeBytes: number;
  walSegments: number;
  walBytes: number;
  /** Lowest position that any storage of the instance still needs. */
  walGlobalFloorLsn?: string;
}

/** Evaluates cleanup for one instance without changing anything. Also used for the dry-run preview. */
export async function previewRetention(
  q: Queryable,
  instanceId: string,
  now = new Date(),
): Promise<StoragePlan[]> {
  const dests = (
    await q.query(
      `select d.*, p.name as policy_name, p.spec, p.mode, s.name as storage_name from policy_destinations d join policies p on p.id = d.policy_id join storages s on s.id = d.storage_id
       where p.id in (select policy_id from backups where instance_id = $1 union select policy_id from wal_streams where instance_id = $1) order by p.name, d.position`,
      [instanceId],
    )
  ).rows;
  const out: StoragePlan[] = [];
  for (const d of dests) {
    if (d.mode === 'pgbackrest') continue; // pgBackRest expires its own repository
    const rows = (
      await q.query(
        `select b.id, b.parent_id, b.mode, b.consistent_at, b.start_lsn::text as start_lsn, c.verification = 'verified' as verified, b.hold, c.bytes,
           (exists (select 1 from backup_pins p join jobs j on j.id = p.job_id where p.backup_id = b.id and j.status in ('queued','running'))
             -- Another destination of the policy has not received this backup yet: this may be the only copy.
             or exists (select 1 from policy_destinations o where o.policy_id = b.policy_id and not exists (
                  select 1 from backup_copies x where x.backup_id = b.id and x.storage_id = o.storage_id and x.status in ('available','deleting','deleted','retained')))) as pinned
         from backups b join backup_copies c on c.backup_id = b.id where b.instance_id = $1 and c.storage_id = $2 and b.policy_id = $3 and b.status = 'available' and c.status = 'available'`,
        [instanceId, d.storage_id, d.policy_id],
      )
    ).rows;
    const list: RetentionBackup[] = rows.map((r) => ({
      id: r.id,
      parentId: r.parent_id,
      mode: r.mode,
      at: r.consistent_at.toISOString(),
      startLsn: r.start_lsn,
      verified: r.verified,
      hold: r.hold,
      pinned: r.pinned,
    }));
    const plan = planRetention(list, d.retention, PolicySpec.parse(d.spec).timezone, now);
    out.push({
      ...plan,
      storageId: d.storage_id,
      storageName: d.storage_name,
      policyId: d.policy_id,
      policyName: d.policy_name,
      removeBytes: rows.filter((r) => plan.remove.includes(r.id)).reduce((s, r) => s + r.bytes, 0),
      walSegments: 0,
      walBytes: 0,
    });
  }
  await planWal(q, instanceId, dests, out);
  return out;
}

/**
 * WAL belongs to the instance, not to a policy. A segment may be needed by backups of every policy that
 * stores in the same place, so the lowest requirement wins. The last remaining copy of a segment is kept
 * as long as any storage still needs it.
 */
async function planWal(q: Queryable, instanceId: string, dests: any[], plans: StoragePlan[]) {
  const physical = plans.filter((p) => dests.find((d) => d.policy_id === p.policyId)?.mode === 'physical');
  // Backups that no policy manages any more, e.g. imported ones, are kept and so is their WAL.
  const orphans = (
    await q.query(
      `select c.storage_id, min(b.start_lsn)::text as lsn from backups b join backup_copies c on c.backup_id = b.id
       where b.instance_id = $1 and b.mode = 'physical' and b.status in ('available','running') and b.start_lsn is not null and c.status = 'available'
         and not exists (select 1 from policy_destinations d where d.policy_id = b.policy_id and d.storage_id = c.storage_id) group by 1`,
      [instanceId],
    )
  ).rows;
  const floors = new Map<string, bigint>();
  const lower = (storage: string, lsn: string) => {
    const v = parseLsn(lsn);
    const cur = floors.get(storage);
    if (cur === undefined || v < cur) floors.set(storage, v);
  };
  for (const p of physical) if (p.walFloorLsn) lower(p.storageId, p.walFloorLsn);
  for (const o of orphans) if (floors.has(o.storage_id)) lower(o.storage_id, o.lsn);
  const all = [...floors.values()];
  // biome-ignore lint/complexity/useMathMinMax: these are bigints
  const global = all.length ? all.reduce((a, b) => (a < b ? a : b), all[0]!) : null;
  const seen = new Set<string>();
  for (const p of physical) {
    const floor = floors.get(p.storageId);
    p.walFloorLsn = null;
    // Reported once per storage, with the first policy that uses it.
    if (floor === undefined || seen.has(p.storageId)) continue;
    seen.add(p.storageId);
    p.walFloorLsn = formatLsn(floor);
    p.walGlobalFloorLsn = formatLsn(global!);
    const r = (
      await q.query(
        walToRemove('count(*)::int as n, coalesce(sum(c.bytes),0)::bigint as bytes'),
        await walArgs(q, instanceId, p),
      )
    ).rows[0];
    p.walSegments = r.n;
    p.walBytes = Number(r.bytes);
  }
}
const walArgs = async (q: Queryable, instanceId: string, p: StoragePlan) => [
  instanceId,
  p.storageId,
  await floorSegment(q, instanceId, p.walFloorLsn!),
  await floorSegment(q, instanceId, p.walGlobalFloorLsn!),
];
const walToRemove = (cols: string) =>
  `select ${cols} from wal_objects w join wal_copies c on c.wal_id = w.id where w.instance_id = $1 and c.storage_id = $2 and w.kind <> 'history' and w.segno < $3
   and (w.segno < $4 or exists (select 1 from wal_copies o where o.wal_id = w.id and o.storage_id <> $2 and o.status = 'available'))`;
async function floorSegment(q: Queryable, instanceId: string, lsn: string) {
  const size = (
    await q.query(
      "select coalesce((inspection->>'walSegmentSize')::int, 16777216) as s from instances where id = $1",
      [instanceId],
    )
  ).rows[0].s;
  return String(segnoOf(parseLsn(lsn), Number(size)));
}

/**
 * Marks expired data and queues its deletion. The plan is recomputed under the instance
 * lock, so a restore that was requested in the meantime keeps what it pinned.
 */
export async function applyRetention(
  db: Db,
  instanceId: string,
  actor: Actor = SYSTEM,
): Promise<{ backups: number; walSegments: number; jobId: string | null }> {
  return db.tx(async (tx) => {
    await advisoryLock(tx, 'instance', instanceId);
    const inst = (await tx.query('select * from instances where id = $1', [instanceId])).rows[0];
    if (!inst) throw notFound('Instance');
    const plans = await previewRetention(tx, instanceId);
    let backups = 0;
    let wal = 0;
    for (const p of plans) {
      for (const id of p.remove) await markCopy(tx, id, p.storageId, 'retention');
      backups += p.remove.length;
      if (p.walFloorLsn) {
        const r = await tx.query(
          `with x as (${walToRemove('c.wal_id, c.storage_id, c.object_key')}), del as (delete from wal_copies c using x where c.wal_id = x.wal_id and c.storage_id = x.storage_id)
          insert into deletions(org_id, instance_id, storage_id, object_key) select $5, $1, storage_id, object_key from x`,
          [...(await walArgs(tx, instanceId, p)), inst.org_id],
        );
        wal += r.rowCount ?? 0;
        await tx.query(
          'insert into wal_floors(instance_id, storage_id, segno) values ($1,$2,$3) on conflict (instance_id, storage_id) do update set segno = excluded.segno',
          (await walArgs(tx, instanceId, p)).slice(0, 3),
        );
      }
      if (p.remove.length || wal)
        await audit(tx, actor, {
          orgId: inst.org_id,
          action: 'retention.apply',
          resourceType: 'instance',
          resourceId: instanceId,
          resourceName: inst.name,
          detail: {
            policy: p.policyName,
            storage: p.storageName,
            backups: p.remove,
            walSegments: wal,
            walFloor: p.walFloorLsn,
          },
        });
    }
    await tx.query(
      `delete from wal_objects w where instance_id = $1 and kind <> 'history' and not exists (select 1 from wal_copies c where c.wal_id = w.id) and created_at < now() - interval '1 hour'`,
      [instanceId],
    );
    return { backups, walSegments: wal, jobId: await queueCleanup(tx, inst) };
  });
}
async function queueCleanup(tx: Tx, inst: any) {
  if (
    !(
      await tx.query(
        `select 1 from deletions d where instance_id = $1 and finished_at is null and ${DELETABLE} limit 1`,
        [inst.id],
      )
    ).rowCount
  )
    return null;
  const open = await tx.query(
    "select id from jobs where instance_id = $1 and type = 'cleanup' and status = 'queued' limit 1",
    [inst.id],
  );
  if (open.rowCount) return open.rows[0].id as string;
  return enqueue(tx, {
    orgId: inst.org_id,
    poolId: inst.pool_id,
    type: 'cleanup',
    instanceId: inst.id,
    conflictKey: `cleanup:${inst.id}`,
    trigger: 'system',
    priority: -10,
  });
}
/** Hides a copy from every new restore first, then lists its objects for deletion. backup.json goes first so a crash never leaves a "valid" manifest without data. */
async function markCopy(tx: Tx, backupId: string, storageId: string, by: string) {
  const b = (await tx.query('select * from backups where id = $1 for update', [backupId])).rows[0];
  await tx.query(
    "update backup_copies set status = 'deleting', updated_at = now() where backup_id = $1 and storage_id = $2",
    [backupId, storageId],
  );
  await tx.query(
    `insert into deletions(org_id, instance_id, storage_id, backup_id, object_key, requested_by) values ($1,$2,$3,$4,$5,$6)`,
    [b.org_id, b.instance_id, storageId, backupId, `prefix:${backupId}`, by],
  );
  if (
    !(
      await tx.query(
        "select 1 from backup_copies where backup_id = $1 and status in ('available','writing')",
        [backupId],
      )
    ).rowCount
  )
    await tx.query("update backups set status = 'deleting' where id = $1", [backupId]);
}

/** Explicit deletion by a user, with the same dependency checks as retention. */
export async function deleteBackup(
  db: Db,
  orgId: string,
  backupId: string,
  actor: Actor,
  storageId?: string | null,
) {
  return db.tx(async (tx) => {
    const b0 = (
      await tx.query('select instance_id from backups where id = $1 and org_id = $2', [backupId, orgId])
    ).rows[0];
    if (!b0) throw notFound('Backup');
    await advisoryLock(tx, 'instance', b0.instance_id);
    const b = (await tx.query('select * from backups where id = $1', [backupId])).rows[0];
    if (b.mode === 'pgbackrest')
      throw conflict(
        'managed_by_engine',
        'pgBackRest manages the lifetime of its own backups',
        'Change the retention settings of the stanza instead.',
      );
    if (!['available', 'failed'].includes(b.status))
      throw conflict('invalid_state', `The backup is ${b.status}`);
    if (b.hold) throw conflict('backup_held', 'The backup is on hold', 'Release the hold first.');
    if (
      (
        await tx.query(
          "select 1 from backups c where parent_id = $1 and status in ('running','available') and ($2::uuid is null or exists (select 1 from backup_copies x where x.backup_id = c.id and x.storage_id = $2 and x.status = 'available'))",
          [backupId, storageId ?? null],
        )
      ).rowCount
    )
      throw conflict(
        'has_dependents',
        'Newer incremental backups depend on this backup',
        'Delete the dependent backups first.',
      );
    if (
      (
        await tx.query(
          "select 1 from backup_pins p join jobs j on j.id = p.job_id where p.backup_id = $1 and j.status in ('queued','running')",
          [backupId],
        )
      ).rowCount
    )
      throw conflict('backup_in_use', 'A running operation uses this backup');
    const copies = (
      await tx.query(
        "select storage_id from backup_copies where backup_id = $1 and status not in ('deleted','deleting','retained') and ($2::uuid is null or storage_id = $2)",
        [backupId, storageId ?? null],
      )
    ).rows;
    for (const c of copies) await markCopy(tx, backupId, c.storage_id, actor.name);
    if (!copies.length) await tx.query("update backups set status = 'deleting' where id = $1", [backupId]);
    await audit(tx, actor, {
      orgId,
      action: 'backup.delete',
      resourceType: 'backup',
      resourceId: backupId,
      detail: { instanceId: b.instance_id, storages: copies.map((c) => c.storage_id) },
    });
    const inst = (await tx.query('select * from instances where id = $1', [b.instance_id])).rows[0];
    return { jobId: await queueCleanup(tx, inst) };
  });
}
/** Picks up leftovers such as objects of failed uploads. */
export async function queueOpenDeletions(db: Db) {
  for (const i of await db.all(
    `select distinct i.* from deletions d join instances i on i.id = d.instance_id where d.finished_at is null and d.created_at < now() - interval '30 seconds' and ${DELETABLE}`,
  ))
    await db.tx((tx) => queueCleanup(tx, i));
}

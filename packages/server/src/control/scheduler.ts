import type { Db } from '../db/pool.ts';
import { tryAdvisoryLock } from '../db/pool.ts';
import { alignToWindow, nextRun } from '../domain/schedule.ts';
import { PolicySpec } from '../domain/spec.ts';
import { errorInfo } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { raise, resolve } from './alerts.ts';
import { enqueueBackup } from './backups.ts';
import { finishFailed } from './gateway.ts';
import { enqueue } from './jobs.ts';
import { metadataBackupDue } from './metadata-backup.ts';
import { createRestore } from './recovery.ts';
import { applyRetention, queueOpenDeletions } from './retention.ts';
import type { Services } from './services.ts';

/**
 * Every server instance runs this loop. No leader is elected: a due schedule row is
 * locked with SKIP LOCKED, and the job it creates carries a deduplication key made of
 * the schedule and its due time. Two schedulers can therefore never start the same run.
 */
export class Scheduler {
  readonly #s: Services;
  #stop = false;
  #wake?: () => void;
  #done?: Promise<void>;
  constructor(s: Services) {
    this.#s = s;
  }
  start() {
    this.#done = (async () => {
      while (!this.#stop) {
        await this.tick().catch((e) => log.error({ err: errorInfo(e).message }, 'Scheduler tick failed'));
        await new Promise<void>((r) => {
          this.#wake = r;
          setTimeout(r, this.#s.config.schedulerTickMs).unref();
        });
      }
    })();
  }
  async stop() {
    this.#stop = true;
    this.#wake?.();
    await this.#done;
  }
  async tick(now = new Date()) {
    await reconcileSchedules(this.#s.db);
    await reconcileWalStreams(this.#s.db);
    await runDue(this.#s.db, now);
    await reapExpired(this.#s);
    await planReplication(this.#s.db);
    await housekeeping(this.#s.db);
    await metadataBackupDue(this.#s);
  }
}

const PROTECTED = `select distinct p.id as policy_id, i.id as instance_id, p.spec, p.mode, p.org_id from policies p join policy_assignments a on a.policy_id = p.id
  left join group_members g on g.group_id = a.group_id join instances i on i.id = coalesce(a.instance_id, g.instance_id)
  where p.enabled and i.decommissioned_at is null`;

/** Materializes one schedule row per policy, instance and kind; keeps next_run_at when nothing changed. */
export async function reconcileSchedules(db: Db) {
  await db.tx(async (tx) => {
    if (!(await tryAdvisoryLock(tx, 'walquor:reconcile'))) return;
    const wanted = new Map<
      string,
      { policy: string; instance: string; kind: string; cron: string; tz: string; window: any }
    >();
    for (const r of (await tx.query(PROTECTED)).rows) {
      const spec = PolicySpec.parse(r.spec);
      for (const kind of ['full', 'incr', 'diff', 'verify'] as const) {
        const cron = spec.schedule[kind];
        if (cron)
          wanted.set(`${r.policy_id}:${r.instance_id}:${kind}`, {
            policy: r.policy_id,
            instance: r.instance_id,
            kind,
            cron,
            tz: spec.timezone,
            window: spec.window,
          });
      }
    }
    for (const s of (await tx.query('select * from schedules')).rows) {
      const k = `${s.policy_id}:${s.instance_id}:${s.kind}`;
      const w = wanted.get(k);
      if (!w) await tx.query('delete from schedules where id = $1', [s.id]);
      else if (w.cron !== s.cron || w.tz !== s.timezone)
        await tx.query('update schedules set cron = $2, timezone = $3, next_run_at = $4 where id = $1', [
          s.id,
          w.cron,
          w.tz,
          nextRun(w.cron, w.tz),
        ]);
      wanted.delete(k);
    }
    for (const w of wanted.values())
      await tx.query(
        'insert into schedules(policy_id, instance_id, kind, cron, timezone, next_run_at) values ($1,$2,$3,$4,$5,$6) on conflict do nothing',
        [w.policy, w.instance, w.kind, w.cron, w.tz, nextRun(w.cron, w.tz)],
      );
  });
}

export async function reconcileWalStreams(db: Db) {
  await db.query(
    `with want as (select distinct on (instance_id) * from (${PROTECTED}) x where mode = 'physical' and (spec->'wal'->>'enabled')::boolean order by instance_id, policy_id),
       ins as (insert into wal_streams(instance_id, policy_id, slot_name) select instance_id, policy_id, 'walquor_' || replace(left(instance_id::text, 13), '-', '_') from want
         on conflict (instance_id) do update set desired = true, policy_id = excluded.policy_id where not wal_streams.desired or wal_streams.policy_id <> excluded.policy_id)
     update wal_streams set desired = false where desired and instance_id not in (select instance_id from want)`,
  );
}

export async function runDue(db: Db, now: Date) {
  for (let i = 0; i < 200; i++) {
    const more = await db.tx(async (tx) => {
      const s = (
        await tx.query(
          `select s.*, p.spec, p.mode, p.org_id, i.paused, i.pool_id from schedules s join policies p on p.id = s.policy_id join instances i on i.id = s.instance_id
           where s.next_run_at <= $1 order by s.next_run_at limit 1 for update of s skip locked`,
          [now],
        )
      ).rows[0];
      if (!s) return null;
      const spec = PolicySpec.parse(s.spec);
      const due = s.next_run_at as Date;
      // After downtime only the most recent missed run is caught up, not every one of them.
      await tx.query('update schedules set next_run_at = $2, last_run_at = $3 where id = $1', [
        s.id,
        nextRun(s.cron, s.timezone, now),
        now,
      ]);
      if (s.paused) return { verify: null };
      const dedupeKey = `schedule:${s.id}:${due.toISOString()}`;
      const runAt = alignToWindow(now, spec.window, s.timezone);
      if (s.kind === 'verify') return { verify: { s, dedupeKey } };
      const job = await enqueueBackup(tx, {
        orgId: s.org_id,
        instanceId: s.instance_id,
        policyId: s.policy_id,
        type: s.kind,
        trigger: 'schedule',
        requestedBy: 'scheduler',
        dedupeKey,
        runAt: runAt > now ? runAt : undefined,
      });
      if (job) await tx.query('update schedules set last_job_id = $2 where id = $1', [s.id, job]);
      return { verify: null };
    });
    if (!more) return;
    if (more.verify)
      await scheduleVerification(db, more.verify.s, more.verify.dedupeKey).then(
        () => resolve(db, more.verify.s.org_id, `schedule:${more.verify.s.id}`),
        async (e) => {
          // The next run may be a week away; a verification that silently did not happen would defeat its purpose.
          log.error({ err: errorInfo(e).message }, 'Scheduled verification was not created');
          await raise(db, {
            orgId: more.verify.s.org_id,
            key: `schedule:${more.verify.s.id}`,
            type: 'schedule_failed',
            severity: 'critical',
            title: 'A scheduled verification could not start',
            message: errorInfo(e).message,
            resource: { instanceId: more.verify.s.instance_id },
          });
        },
      );
  }
}

/** Verifies the newest backup, alternating between storages so every copy is proven over time. */
export async function scheduleVerification(
  db: Db,
  s: { org_id: string; instance_id: string; policy_id: string; mode: string },
  dedupeKey?: string,
) {
  const c = await db.one(
    `select b.id, c.storage_id from backups b join backup_copies c on c.backup_id = b.id join storages st on st.id = c.storage_id
     where b.instance_id = $1 and b.policy_id = $2 and b.status = 'available' and c.status = 'available' and b.id = (
       select b2.id from backups b2 where b2.instance_id = $1 and b2.policy_id = $2 and b2.status = 'available' order by b2.consistent_at desc limit 1)
     order by (st.status = 'unavailable'), (select max(x.verified_at) from backup_copies x join backups bx on bx.id = x.backup_id where bx.instance_id = $1 and x.storage_id = c.storage_id) nulls first limit 1`,
    [s.instance_id, s.policy_id],
  );
  if (!c) return null;
  return createRestore(db, {
    orgId: s.org_id,
    instanceId: s.instance_id,
    kind: 'verify',
    backupId: c.id,
    storageId: c.storage_id,
    recovery: { type: s.mode === 'logical' ? 'immediate' : 'latest' },
    target: { kind: 'sandbox', keepMinutes: 0 },
    requestedBy: 'scheduler',
    trigger: 'schedule',
    dedupeKey,
  });
}

/**
 * Takes back jobs whose lease expired. The former worker may still be running: it is
 * fenced off by the next claim's higher token and by its own lease deadline.
 */
export async function reapExpired(s: Services) {
  for (let i = 0; i < 100; i++) {
    const again = await s.db.tx(async (tx) => {
      const j = (
        await tx.query(
          "select j.*, w.name as worker_name from jobs j left join workers w on w.id = j.worker_id where j.status = 'running' and j.lease_expires_at < now() order by j.lease_expires_at limit 1 for update of j skip locked",
        )
      ).rows[0];
      if (!j) return false;
      await tx.query('update jobs set fence = fence + 1 where id = $1', [j.id]);
      await finishFailed(s, tx, j, {
        code: 'worker_lost',
        message: `Worker ${j.worker_name ?? ''} stopped responding`,
        retryable: true,
        cancelled: j.cancel_requested,
      });
      return true;
    });
    if (!again) return;
  }
}

/** Creates copy jobs for destinations that miss a backup or hold a damaged copy, and for WAL that reached only some storages. */
export async function planReplication(db: Db) {
  const missing = await db.all(
    `select b.id, b.org_id, b.instance_id, b.policy_id, i.pool_id, d.storage_id from backups b join policy_destinations d on d.policy_id = b.policy_id join instances i on i.id = b.instance_id
       join storages s on s.id = d.storage_id left join backup_copies c on c.backup_id = b.id and c.storage_id = d.storage_id
     where b.status = 'available' and b.mode <> 'pgbackrest' and s.status <> 'unavailable' and (c.backup_id is null or c.status in ('corrupt','missing'))
       and exists (select 1 from backup_copies x join storages sx on sx.id = x.storage_id where x.backup_id = b.id and x.status = 'available' and x.storage_id <> d.storage_id and sx.status <> 'unavailable')
       and not exists (select 1 from jobs j where j.type = 'replicate' and j.payload->>'backupId' = b.id::text and j.payload->>'storageId' = d.storage_id::text and (j.status in ('queued','running') or (j.status = 'failed' and j.finished_at > greatest(now() - interval '15 minutes', s.recovered_at))))
     order by b.started_at limit 50`,
  );
  for (const m of missing)
    await db.tx(async (tx) => {
      // Two schedulers may see the same missing copy; the lock and the re-check make the job unique.
      await tx.query("select pg_advisory_xact_lock(hashtextextended('walquor:replicate', 0))");
      const dup = await tx.query(
        "select 1 from jobs where type = 'replicate' and status in ('queued','running') and payload->>'backupId' = $1 and payload->>'storageId' = $2",
        [m.id, m.storage_id],
      );
      if (dup.rowCount) return;
      const id = await enqueue(tx, {
        orgId: m.org_id,
        poolId: m.pool_id,
        type: 'replicate',
        instanceId: m.instance_id,
        policyId: m.policy_id,
        payload: { backupId: m.id, storageId: m.storage_id },
        conflictKey: `replicate:${m.id}:${m.storage_id}`,
        trigger: 'system',
        priority: 5,
      });
      if (id)
        await tx.query('insert into backup_pins(backup_id, job_id) values ($1,$2) on conflict do nothing', [
          m.id,
          id,
        ]);
    });
  const wal = await db.all(
    `select i.id, i.org_id, i.pool_id, d.storage_id from wal_streams ws join instances i on i.id = ws.instance_id join policy_destinations d on d.policy_id = ws.policy_id join storages s on s.id = d.storage_id
     where s.status <> 'unavailable' and exists (select 1 from wal_objects w where w.instance_id = i.id and w.kind <> 'partial' and w.created_at < now() - interval '20 seconds'
         and (w.kind = 'history' or w.segno >= coalesce((select f.segno from wal_floors f where f.instance_id = w.instance_id and f.storage_id = d.storage_id), 0)) and not exists (select 1 from deletions x join wal_copies y on y.object_key = x.object_key where y.wal_id = w.id and x.storage_id = d.storage_id and x.finished_at is null)
         and not exists (select 1 from wal_copies c where c.wal_id = w.id and c.storage_id = d.storage_id and c.status = 'available') and exists (select 1 from wal_copies c where c.wal_id = w.id and c.status = 'available'))
       and not exists (select 1 from jobs j where j.dedupe_key = 'wal-copy:' || i.id || ':' || d.storage_id || ':' || floor(extract(epoch from now()) / 60)::text)
       and not exists (select 1 from jobs j where j.type = 'replicate-wal' and j.instance_id = i.id and j.payload->>'storageId' = d.storage_id::text and j.status in ('queued','running'))`,
  );
  for (const m of wal)
    await enqueue(db, {
      orgId: m.org_id,
      poolId: m.pool_id,
      type: 'replicate-wal',
      instanceId: m.id,
      payload: { storageId: m.storage_id },
      conflictKey: `replicate-wal:${m.id}:${m.storage_id}`,
      dedupeKey: `wal-copy:${m.id}:${m.storage_id}:${Math.floor(Date.now() / 60_000)}`,
      trigger: 'system',
      maxAttempts: 2,
    });
}

async function housekeeping(db: Db) {
  const due = await db.tx(async (tx) => {
    if (!(await tryAdvisoryLock(tx, 'walquor:housekeeping'))) return false;
    const r = await tx.query(
      "insert into settings(key, value) values ('housekeeping', to_jsonb(now())) on conflict (key) do update set value = excluded.value, updated_at = now() where settings.updated_at < now() - interval '10 minutes' returning key",
    );
    return Boolean(r.rowCount);
  });
  await queueOpenDeletions(db);
  if (!due) return;
  await db.query('delete from sessions where expires_at < now()');
  await db.query("delete from login_attempts where at < now() - interval '1 day'");
  await db.query("delete from objectives_history where at < now() - interval '90 days'");
  await db.query(
    "delete from jobs where finished_at < now() - interval '7 days' and type in ('inspect','probe-storage','replicate-wal') ",
  );
  await db.query(
    "delete from jobs where finished_at < now() - interval '180 days' and not exists (select 1 from restores r where r.job_id = jobs.id)",
  );
  await db.query("delete from deletions where finished_at < now() - interval '180 days'");
  // Retention runs daily per instance; the marker row makes concurrent schedulers agree.
  for (const i of await db.all('select id from instances where decommissioned_at is null')) {
    const r = await db.query(
      "insert into settings(key, value) values ($1, to_jsonb(now())) on conflict (key) do update set value = excluded.value, updated_at = now() where settings.updated_at < now() - interval '6 hours' returning key",
      [`retention:${i.id}`],
    );
    if (r.rowCount)
      await applyRetention(db, i.id).catch((e) =>
        log.error({ instance: i.id, err: errorInfo(e).message }, 'Retention failed'),
      );
  }
}

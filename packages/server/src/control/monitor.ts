import { tryAdvisoryLock } from '../db/pool.ts';
import { PolicySpec } from '../domain/spec.ts';
import { errorInfo } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { formatBytes, formatDuration } from '../lib/util.ts';
import { setAlert } from './alerts.ts';
import { enqueue } from './jobs.ts';
import { deliverDue } from './notify.ts';
import { objectives } from './objectives.ts';
import { poolFor } from './pools.ts';
import type { Services } from './services.ts';

/** Turns state into alerts. Conditions are re-evaluated from scratch, so alerts resolve by themselves. */
export class Monitor {
  readonly #s: Services;
  #timers: NodeJS.Timeout[] = [];
  #busy = new Set<Promise<unknown>>();
  constructor(s: Services) {
    this.#s = s;
  }
  start() {
    const every = (ms: number, name: string, fn: () => Promise<unknown>) => {
      let running = false;
      const run = () => {
        if (running) return;
        running = true;
        const p = fn()
          .catch((e) => log.error({ err: errorInfo(e).message }, `${name} failed`))
          .finally(() => {
            running = false;
            this.#busy.delete(p);
          });
        this.#busy.add(p);
      };
      run();
      this.#timers.push(setInterval(run, ms));
    };
    every(this.#s.config.monitorTickMs, 'Monitor', () => this.tick());
    every(2000, 'Notification delivery', () => deliverDue(this.#s));
  }
  async stop() {
    for (const t of this.#timers) clearInterval(t);
    await Promise.allSettled([...this.#busy]);
  }

  async tick() {
    const { db } = this.#s;
    await db.tx(async (tx) => {
      if (!(await tryAdvisoryLock(tx, 'walquor:monitor'))) return;
      const minute = Math.floor(Date.now() / 60_000);
      // Checks are repeated anyway. One that nobody took must not wait forever or pile up behind a pool without workers.
      await tx.query(
        "update jobs set status = 'cancelled', finished_at = now(), error_code = 'no_worker', error_message = 'No worker of the pool took this check in time' where status = 'queued' and type in ('inspect','probe-storage') and run_at < now() - interval '2 minutes'",
      );
      for (const i of (
        await tx.query(
          "select id, org_id, pool_id from instances where decommissioned_at is null and not paused and (last_checked_at is null or last_checked_at < now() - interval '3 minutes')",
        )
      ).rows)
        await enqueue(tx, {
          orgId: i.org_id,
          poolId: i.pool_id,
          type: 'inspect',
          instanceId: i.id,
          conflictKey: `inspect:${i.id}`,
          dedupeKey: `inspect:${i.id}:${Math.floor(minute / 3)}`,
          trigger: 'system',
          maxAttempts: 2,
          retrySeconds: 20,
          timeoutSeconds: 120,
        });
      for (const s of (
        await tx.query(`select s.id, s.org_id, (select i.pool_id from policy_destinations d join policy_assignments a on a.policy_id = d.policy_id left join group_members g on g.group_id = a.group_id
            join instances i on i.id = coalesce(a.instance_id, g.instance_id) where d.storage_id = s.id limit 1) as pool_id
          from storages s where not exists (select 1 from jobs j where j.type = 'probe-storage' and j.status in ('queued','running') and j.payload->>'storageId' = s.id::text) and ( last_checked_at is null or last_checked_at < now() - interval '2 minutes')`)
      ).rows)
        await enqueue(tx, {
          orgId: s.org_id,
          poolId: s.pool_id ?? (await poolFor(tx, s.org_id)),
          type: 'probe-storage',
          payload: { storageId: s.id },
          conflictKey: `probe:${s.id}`,
          dedupeKey: `probe:${s.id}:${Math.floor(minute / 2)}`,
          trigger: 'system',
          maxAttempts: 2,
          retrySeconds: 10,
          timeoutSeconds: 120,
        });

      const instances = (
        await tx.query(`select i.*, ws.status as wal_status, ws.desired as wal_desired, ws.error as wal_error, ws.error_since, ws.slot_retained_bytes, ws.slot_wal_status, ws.updated_at as wal_updated, ws.lease_expires_at as wal_lease, p.spec as wal_spec,
            exists (select 1 from policy_assignments a left join group_members g on g.group_id = a.group_id join policies ap on ap.id = a.policy_id where ap.enabled and coalesce(a.instance_id, g.instance_id) = i.id) as covered
          from instances i left join wal_streams ws on ws.instance_id = i.id left join policies p on p.id = ws.policy_id where i.decommissioned_at is null`)
      ).rows;
      for (const i of instances) {
        const res = { instanceId: i.id };
        const a = { orgId: i.org_id as string, resource: res };
        const active = i.covered && !i.paused;
        const o = await objectives(tx, i);
        // A new instance gets one RPO interval to produce its first backup before it counts as a breach.
        const settled =
          o.rpo.estimatedSeconds !== null ||
          Date.now() - i.created_at.getTime() > i.rpo_target_seconds * 1000;
        await setAlert(tx, active && settled && o.rpo.breached, {
          ...a,
          key: `rpo:${i.id}`,
          type: 'rpo_breach',
          severity: 'critical',
          title: `RPO exceeded for ${i.name}`,
          message:
            o.rpo.estimatedSeconds === null
              ? 'No recoverable backup exists yet.'
              : `The latest recoverable point is ${formatDuration(o.rpo.estimatedSeconds)} old; the target is ${formatDuration(i.rpo_target_seconds)}.`,
        });
        if (active)
          await tx.query(
            `insert into objectives_history(instance_id, rpo_seconds) select $1, $2 where not exists (select 1 from objectives_history where instance_id = $1 and at > now() - interval '55 seconds')`,
            [i.id, o.rpo.estimatedSeconds],
          );
        const wal = active && i.wal_desired;
        const spec = i.wal_spec ? PolicySpec.parse(i.wal_spec) : null;
        const age = (d: Date | null) => (d ? (Date.now() - d.getTime()) / 1000 : 0);
        const stuck =
          wal &&
          ((i.wal_error && age(i.error_since) > 60) ||
            (!i.wal_lease && age(i.wal_updated) > 120) ||
            (i.wal_lease && age(i.wal_lease) > 60));
        await setAlert(tx, Boolean(stuck), {
          ...a,
          key: `wal-stalled:${i.id}`,
          type: 'wal_stalled',
          severity: 'critical',
          title: `WAL archiving is interrupted for ${i.name}`,
          message: i.wal_error ?? 'No worker is receiving WAL for this instance.',
        });
        await setAlert(
          tx,
          wal && (i.slot_retained_bytes ?? 0) > (spec?.wal.maxRetainedBytes ?? Number.POSITIVE_INFINITY),
          {
            ...a,
            key: `wal-retained:${i.id}`,
            type: 'wal_retained',
            severity: 'critical',
            title: `${i.name} is accumulating WAL`,
            message: `The replication slot holds back ${formatBytes(i.slot_retained_bytes ?? 0)} of WAL on the source; its disk may fill up.`,
          },
        );
        await setAlert(tx, wal && ['lost', 'missing'].includes(i.slot_wal_status), {
          ...a,
          key: `slot-lost:${i.id}`,
          type: 'slot_lost',
          severity: 'critical',
          title: `The replication slot of ${i.name} was lost`,
          message:
            'The source no longer keeps WAL for Walquor. The worker replaces the slot; if this alert stays open, check permissions and max_replication_slots.',
        });
        // A gap stops mattering for new recoveries once a base backup exists after it.
        const gap = (
          await tx.query(
            "select g.from_lsn::text as f, g.to_lsn::text as t, g.reason from wal_gaps g where instance_id = $1 and not exists (select 1 from backups b where b.instance_id = $1 and b.mode = 'physical' and b.status = 'available' and b.start_lsn >= g.to_lsn) order by id desc limit 1",
            [i.id],
          )
        ).rows[0];
        await setAlert(tx, Boolean(gap) && active, {
          ...a,
          key: `wal-gap:${i.id}`,
          type: 'wal_gap',
          severity: 'critical',
          title: `WAL gap on ${i.name}`,
          message: gap
            ? `WAL from ${gap.f} to ${gap.t} is missing (${gap.reason}). A new base backup is needed.`
            : '',
        });
      }
      for (const s of (await tx.query('select * from storages')).rows)
        await setAlert(tx, s.free_bytes !== null && s.min_free_bytes > 0 && s.free_bytes < s.min_free_bytes, {
          orgId: s.org_id,
          key: `space:${s.id}`,
          type: 'low_space',
          severity: 'critical',
          title: `Storage ${s.name} is running out of space`,
          message: `${formatBytes(s.free_bytes ?? 0)} are free; the configured minimum is ${formatBytes(s.min_free_bytes)}.`,
          resource: { storageId: s.id },
        });

      // Shared workers concern every organization that has instances in their pool.
      for (const w of (
        await tx.query(`select w.id, w.name, p.name as pool, w.last_seen_at < now() - interval '90 seconds' as offline, (w.stats->>'workFreeBytes')::bigint as free, w.revoked_at is not null as revoked,
            array(select distinct i.org_id from instances i where i.pool_id = w.pool_id and i.decommissioned_at is null) as orgs,
            exists (select 1 from workers o where o.pool_id = w.pool_id and o.id <> w.id and o.last_seen_at > now() - interval '90 seconds' and o.revoked_at is null) as peers
          from workers w join worker_pools p on p.id = w.pool_id where w.last_seen_at > now() - interval '7 days'`)
      ).rows)
        for (const orgId of w.orgs as string[]) {
          await setAlert(tx, w.offline && !w.revoked, {
            orgId,
            key: `worker:${w.id}`,
            type: 'worker_offline',
            severity: w.peers ? 'warning' : 'critical',
            title: `Worker ${w.name} is offline`,
            message: w.peers
              ? `Other workers of pool ${w.pool} continue its work.`
              : `Pool ${w.pool} has no active worker; its backups do not run.`,
            resource: { workerId: w.id },
          });
          await setAlert(tx, !w.offline && !w.revoked && w.free !== null && Number(w.free) < 2 * 1024 ** 3, {
            orgId,
            key: `worker-space:${w.id}`,
            type: 'low_space',
            severity: 'warning',
            title: `Worker ${w.name} is low on temporary space`,
            message: `${formatBytes(Number(w.free ?? 0))} are free in the work directory.`,
            resource: { workerId: w.id },
          });
        }
      for (const o of (await tx.query('select id from organizations')).rows) {
        const n = (
          await tx.query(
            "select count(*)::int as n, min(run_at) as since from jobs where org_id = $1 and status = 'queued' and run_at < now() - interval '10 minutes' and type in ('backup','verify','restore') and not exists (select 1 from jobs r where r.status = 'running' and r.pool_id = jobs.pool_id)",
            [o.id],
          )
        ).rows[0];
        await setAlert(tx, n.n > 0, {
          orgId: o.id,
          key: 'queue-stuck',
          type: 'queue_stuck',
          severity: 'critical',
          title: 'Jobs are waiting for a worker',
          message: `${n.n} job(s) have been waiting for more than 10 minutes and no worker is processing them.`,
        });
      }
    });
  }
}

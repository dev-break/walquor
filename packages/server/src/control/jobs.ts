import type { Db, Queryable, Tx } from '../db/pool.ts';
import type { JobType } from '../domain/spec.ts';
import { FenceError, notFound } from '../lib/errors.ts';
import { redact } from '../lib/redact.ts';

/**
 * Durable queue on the metadata database.
 *
 * Delivery is at-least-once. Three mechanisms keep repeated or late work harmless:
 *  1. Every claim increments `fence`. All writes check it, so a worker that lost its
 *     lease (network partition, long pause) cannot change metadata any more.
 *  2. A partial unique index allows one running job per conflict_key.
 *  3. Attempts write to fresh object names; nothing published is overwritten.
 */
export interface EnqueueInput {
  orgId: string;
  poolId: string;
  type: JobType;
  instanceId?: string | null;
  policyId?: string | null;
  payload?: Record<string, unknown>;
  conflictKey?: string | null;
  dedupeKey?: string | null;
  runAt?: Date;
  priority?: number;
  maxAttempts?: number;
  retrySeconds?: number;
  timeoutSeconds?: number;
  trigger?: 'manual' | 'schedule' | 'system';
  requestedBy?: string;
  correlationId?: string;
}
export async function enqueue(q: Queryable, j: EnqueueInput): Promise<string | null> {
  const r = await q.query(
    `insert into jobs(org_id, pool_id, type, instance_id, policy_id, payload, conflict_key, dedupe_key, run_at, priority, max_attempts, retry_seconds, timeout_seconds, trigger, requested_by, correlation_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9, now()),$10,$11,$12,$13,$14,$15,$16) on conflict (dedupe_key) do nothing returning id`,
    [
      j.orgId,
      j.poolId,
      j.type,
      j.instanceId ?? null,
      j.policyId ?? null,
      JSON.stringify(j.payload ?? {}),
      j.conflictKey ?? null,
      j.dedupeKey ?? null,
      j.runAt ?? null,
      j.priority ?? 0,
      j.maxAttempts ?? 3,
      j.retrySeconds ?? 60,
      j.timeoutSeconds ?? 86400,
      j.trigger ?? 'manual',
      j.requestedBy ?? '',
      j.correlationId ?? '',
    ],
  );
  return r.rows[0]?.id ?? null;
}

export interface ClaimedJob {
  id: string;
  org_id: string;
  pool_id: string;
  type: JobType;
  instance_id: string | null;
  policy_id: string | null;
  payload: any;
  attempt: number;
  max_attempts: number;
  fence: number;
  timeout_seconds: number;
  correlation_id: string;
  requested_by: string;
  trigger: string;
  created_at: Date;
}
/** Light work must not wait behind multi-hour backups. */
export const LIGHT_TYPES = ['inspect', 'probe-storage', 'release-slot'];

export async function claim(
  db: Db,
  worker: { id: string; poolId: string },
  leaseSeconds: number,
  lane: 'heavy' | 'light',
): Promise<ClaimedJob | null> {
  return db.tx(async (tx) => {
    // Claims are rare and short; serializing them makes the per-policy limit exact.
    await tx.query("select pg_advisory_xact_lock(hashtextextended('walquor:claim', 0))");
    const r = await tx.query(
      `update jobs set status = 'running', worker_id = $1, attempt = attempt + 1, fence = fence + 1, stage = 'starting', progress = '{}',
         lease_expires_at = now() + make_interval(secs => $3), started_at = now(), error_code = null, error_message = null, error_hint = null
       where id = (
         select j.id from jobs j left join policies p on p.id = j.policy_id
         where j.status = 'queued' and j.pool_id = $2 and j.run_at <= now() and (j.type = any($4)) = $5
           and (j.conflict_key is null or not exists (select 1 from jobs r where r.status = 'running' and r.conflict_key = j.conflict_key))
           and (j.type <> 'backup' or p.id is null or
                (select count(*) from jobs r where r.status = 'running' and r.type = 'backup' and r.policy_id = p.id) < coalesce((p.spec->>'maxConcurrent')::int, 2))
         order by j.priority desc, j.run_at, j.created_at limit 1 for update of j skip locked)
       returning *`,
      [worker.id, worker.poolId, leaseSeconds, LIGHT_TYPES, lane === 'light'],
    );
    return (r.rows[0] as ClaimedJob) ?? null;
  });
}

/** Locks a running job and proves the caller still owns it. Every state change by a worker goes through here. */
export async function fenced(tx: Tx, jobId: string, fence: number, workerId: string): Promise<ClaimedJob> {
  const j = (
    await tx.query(
      "select * from jobs where id = $1 and fence = $2 and worker_id = $3 and status = 'running' for update",
      [jobId, fence, workerId],
    )
  ).rows[0];
  if (!j) throw new FenceError(`job ${jobId}`);
  return j;
}
export async function renew(
  q: Queryable,
  jobId: string,
  fence: number,
  workerId: string,
  leaseSeconds: number,
  p: { stage?: string; progress?: object },
) {
  const r = await q.query(
    `update jobs set lease_expires_at = now() + make_interval(secs => $4), stage = coalesce($5, stage), progress = coalesce($6, progress)
     where id = $1 and fence = $2 and worker_id = $3 and status = 'running' returning cancel_requested`,
    [jobId, fence, workerId, leaseSeconds, p.stage ?? null, p.progress ? JSON.stringify(p.progress) : null],
  );
  if (!r.rowCount) throw new FenceError(`job ${jobId}`);
  return { cancel: r.rows[0].cancel_requested as boolean };
}
export const addEvent = (
  q: Queryable,
  jobId: string,
  attempt: number,
  level: string,
  stage: string,
  message: string,
) =>
  q.query('insert into job_events(job_id, attempt, level, stage, message) values ($1,$2,$3,$4,$5)', [
    jobId,
    attempt,
    level,
    stage,
    redact(message).slice(0, 4000),
  ]);

export async function requestCancel(db: Db, orgId: string, jobId: string) {
  const r = await db.one(
    `update jobs set cancel_requested = true, status = case when status = 'queued' then 'cancelled' else status end,
       finished_at = case when status = 'queued' then now() else finished_at end
     where id = $1 and org_id = $2 and status in ('queued','running') returning status, type, payload`,
    [jobId, orgId],
  );
  if (!r) throw notFound('Active job');
  if (r.status === 'cancelled') {
    await db.query(
      "update restores set status = 'cancelled', finished_at = now() where job_id = $1 and status = 'queued'",
      [jobId],
    );
    await db.query('delete from backup_pins where job_id = $1', [jobId]);
  }
  return r.status as string;
}

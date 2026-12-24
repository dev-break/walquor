import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { audit } from '../../control/audit.ts';
import { enqueue } from '../../control/jobs.ts';
import { objectives } from '../../control/objectives.ts';
import { poolFor } from '../../control/pools.ts';
import { recoveryState } from '../../control/recovery.ts';
import { previewRetention } from '../../control/retention.ts';
import type { Services } from '../../control/services.ts';
import type { Queryable, Tx } from '../../db/pool.ts';
import { checkCompatibility, type Mode } from '../../domain/compat.ts';
import { SqlCheckSchema } from '../../domain/spec.ts';
import { conflict, invalid, notFound } from '../../lib/errors.ts';
import { formatLsn, segmentStart } from '../../lib/lsn.ts';
import { resolveAllowed } from '../../lib/net.ts';
import type { Define } from '../app.ts';
import { actorOf } from '../principal.ts';

const org = z.object({ org: z.string() });
const orgId = z.object({ org: z.string(), id: z.uuid() });
const line = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\0\r\n]*$/, 'Line breaks are not allowed');
const InstanceBody = z.object({
  name: z.string().trim().min(1).max(100),
  host: z.string().regex(/^[A-Za-z0-9_.:-]{1,253}$|^\[[0-9a-fA-F:]+\]$/, 'Enter a host name or IP address'),
  port: z.number().int().min(1).max(65535).default(5432),
  dbname: line(63).min(1).default('postgres'),
  username: line(63).min(1),
  password: z.string().max(1000).optional(),
  sslmode: z.enum(['disable', 'prefer', 'require', 'verify-ca', 'verify-full']).default('prefer'),
  sslRootCert: z.string().max(20_000).nullable().default(null),
  poolId: z.uuid().nullable().default(null),
  groupIds: z.array(z.uuid()).max(50).default([]),
  protected: z.boolean().default(false),
  rpoTargetSeconds: z.number().int().min(10).max(31_536_000).default(900),
  rtoTargetSeconds: z.number().int().min(10).max(31_536_000).default(7200),
  checks: z.array(SqlCheckSchema).max(50).default([]),
  pgbackrest: z
    .object({
      stanza: z.string().regex(/^[\w-]{1,60}$/),
      pgPath: line(300).startsWith('/'),
      hostType: z.enum(['local', 'tls']).default('tls'),
      host: line(253).optional(),
      hostPort: z.number().int().min(1).max(65535).optional(),
      pgPort: z.number().int().optional(),
      pgUser: line(63).optional(),
      socketPath: line(200).optional(),
      retentionFull: z.number().int().min(1).max(1000).optional(),
      retentionDiff: z.number().int().min(1).max(1000).optional(),
      cipherPass: z
        .string()
        .min(16)
        .max(200)
        .regex(/^[\w+/=-]+$/)
        .optional(),
      tlsCert: z.string().max(20_000).optional(),
      tlsKey: z.string().max(20_000).optional(),
      tlsCa: z.string().max(20_000).optional(),
    })
    .nullable()
    .optional(),
});
const PUBLIC = `i.id, i.name, i.host, i.port, i.dbname, i.username, i.sslmode, i.ssl_root_cert, i.protected, i.paused, i.decommissioned_at, i.status, i.last_error, i.last_seen_at, i.last_checked_at, i.server_version_num, i.system_identifier, i.size_bytes, i.rpo_target_seconds, i.rto_target_seconds, i.checks, i.engine_config, i.created_at, i.pool_id, i.org_id,
  (select name from worker_pools p where p.id = i.pool_id) as pool, coalesce((select json_agg(json_build_object('id', g.id, 'name', g.name, 'kind', g.kind) order by g.kind, g.name) from group_members m join groups g on g.id = m.group_id where m.instance_id = i.id), '[]') as groups,
  coalesce((select json_agg(distinct jsonb_build_object('id', p.id, 'name', p.name, 'mode', p.mode, 'enabled', p.enabled, 'wal', coalesce((p.spec->'wal'->>'enabled')::boolean, false))) from policy_assignments a join policies p on p.id = a.policy_id left join group_members gm on gm.group_id = a.group_id where coalesce(a.instance_id, gm.instance_id) = i.id), '[]') as policies`;

/** One honest word about an instance. "protected" requires a recoverable point within RPO, and healthy WAL where WAL is configured. */
export async function protection(q: Queryable, i: any) {
  const obj = await objectives(q, i);
  const wal = (
    await q.query(
      'select *, source_lsn::text as source, received_lsn::text as received, durable_lsn::text as durable, pg_wal_lsn_diff(source_lsn, durable_lsn)::float8 as lag, lease_expires_at > now() as leased, (select name from workers w where w.id = wal_streams.worker_id) as worker from wal_streams where instance_id = $1',
      [i.id],
    )
  ).rows[0];
  const last =
    (
      await q.query(
        "select id, mode, type, status, verification, verified_at, consistent_at, finished_at, stored_bytes, source_bytes from backups where instance_id = $1 and status = 'available' order by consistent_at desc limit 1",
        [i.id],
      )
    ).rows[0] ?? null;
  const verified =
    (
      await q.query(
        "select id, verified_at, consistent_at from backups where instance_id = $1 and verification = 'verified' and status = 'available' order by consistent_at desc limit 1",
        [i.id],
      )
    ).rows[0] ?? null;
  const gap =
    (
      await q.query(
        "select from_lsn::text as from, to_lsn::text as to, reason, detected_at from wal_gaps g where instance_id = $1 and not exists (select 1 from backups b where b.instance_id = $1 and b.mode = 'physical' and b.status = 'available' and b.start_lsn >= g.to_lsn) order by id desc limit 1",
        [i.id],
      )
    ).rows[0] ?? null;
  const active = (i.policies as any[]).filter((p) => p.enabled);
  const reasons: string[] = [];
  let state: 'protected' | 'at_risk' | 'unprotected' | 'paused' | 'decommissioned' = 'protected';
  if (i.decommissioned_at) state = 'decommissioned';
  else if (i.paused) state = 'paused';
  else {
    if (!active.length) reasons.push('No active policy');
    if (!last) reasons.push('No backup yet');
    if (reasons.length) state = 'unprotected';
    if (i.status === 'unreachable') reasons.push('Server unreachable');
    if (last && obj.rpo.breached) reasons.push('RPO exceeded');
    if (obj.rto.breached) reasons.push('RTO exceeded');
    if (active.some((p) => p.wal) && wal?.status !== 'streaming')
      reasons.push(wal?.status === 'starting' ? 'WAL stream is starting' : 'WAL archiving interrupted');
    if (gap) reasons.push('WAL gap without a newer base backup');
    if (last?.verification === 'failed') reasons.push('Last verification failed');
    if (reasons.length && state === 'protected') state = 'at_risk';
  }
  return {
    state,
    reasons,
    objectives: obj,
    lastBackup: last,
    lastVerified: verified,
    openGap: gap,
    wal:
      wal && (wal.desired || wal.slot_wal_status)
        ? {
            desired: wal.desired,
            status: wal.leased || !wal.desired ? wal.status : wal.error ? 'error' : 'starting',
            worker: wal.leased ? wal.worker : null,
            slot: wal.slot_name,
            slotStatus: wal.slot_wal_status,
            retainedBytes: wal.slot_retained_bytes,
            timeline: wal.timeline,
            sourceLsn: wal.source,
            receivedLsn: wal.received,
            durableLsn: wal.durable,
            lagBytes: wal.lag === null ? null : Math.max(0, wal.lag),
            pendingSegments: wal.pending_segments,
            bytesPerSecond: wal.bytes_per_second,
            recoverableAt: wal.recoverable_at,
            sampledAt: wal.sampled_at,
            error: wal.error,
          }
        : null,
  };
}

export function instanceRoutes(define: Define, s: Services) {
  const { db, box } = s;
  const get = async (q: Queryable, o: string, id: string) => {
    const r = (await q.query(`select ${PUBLIC} from instances i where i.id = $1 and i.org_id = $2`, [id, o]))
      .rows[0];
    if (!r) throw notFound('Instance');
    return r;
  };
  const inspectNow = (q: Queryable, i: any, priority = 100) =>
    enqueue(q, {
      orgId: i.org_id,
      poolId: i.pool_id,
      type: 'inspect',
      instanceId: i.id,
      conflictKey: `inspect:${i.id}`,
      maxAttempts: 1,
      timeoutSeconds: 120,
      priority,
    });

  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/instances',
    tag: 'Instances',
    summary: 'List instances with their protection state',
    access: 'read',
    params: org,
    query: z.object({
      group: z.uuid().optional(),
      includeDecommissioned: z.enum(['true', 'false']).default('false'),
    }),
    handler: async (req) => {
      const rows = await db.all(
        `select ${PUBLIC} from instances i where i.org_id = $1 and ($2::uuid is null or exists (select 1 from group_members m where m.instance_id = i.id and m.group_id = $2)) and ($3 or i.decommissioned_at is null) order by i.name`,
        [req.org.id, req.query.group ?? null, req.query.includeDecommissioned === 'true'],
      );
      return Promise.all(rows.map(async (i) => ({ ...i, protection: await protection(db, i) })));
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/instances/:id',
    tag: 'Instances',
    summary: 'Instance details',
    access: 'read',
    params: orgId,
    handler: async (req) => {
      const i = await get(db, req.org.id, req.params.id);
      const ins = (await db.one('select inspection from instances where id = $1', [i.id]))!.inspection;
      return {
        ...i,
        inspection: ins,
        protection: await protection(db, i),
        nextRuns: await db.all(
          'select x.kind, x.next_run_at, x.last_run_at, p.name as policy, p.id as policy_id from schedules x join policies p on p.id = x.policy_id where x.instance_id = $1 order by x.next_run_at',
          [i.id],
        ),
        sandboxes: await db.all(
          "select x.id, x.expires_at, x.endpoint, x.databases, w.name as worker from sandboxes x join restores r on r.id = x.restore_id left join workers w on w.id = x.worker_id where r.instance_id = $1 and x.status = 'running'",
          [i.id],
        ),
      };
    },
  });

  async function save(tx: Tx, o: string, id: string | null, b: z.infer<typeof InstanceBody>) {
    const poolId =
      b.poolId ??
      (id
        ? (await tx.query('select pool_id from instances where id = $1', [id])).rows[0].pool_id
        : await poolFor(tx, o));
    if (
      !(
        await tx.query('select 1 from worker_pools where id = $1 and (org_id = $2 or org_id is null)', [
          poolId,
          o,
        ])
      ).rowCount
    )
      throw notFound('Worker pool');
    const cols = [
      b.name,
      b.host,
      b.port,
      b.dbname,
      b.username,
      b.sslmode,
      b.sslRootCert,
      poolId,
      b.protected,
      b.rpoTargetSeconds,
      b.rtoTargetSeconds,
      JSON.stringify(b.checks),
    ];
    let iid = id;
    if (!iid) {
      iid = (
        await tx.query(
          "insert into instances(name, host, port, dbname, username, sslmode, ssl_root_cert, pool_id, protected, rpo_target_seconds, rto_target_seconds, checks, org_id, secret_enc) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'') returning id",
          [...cols, o],
        )
      ).rows[0].id as string;
    } else
      await tx.query(
        'update instances set name=$1, host=$2, port=$3, dbname=$4, username=$5, sslmode=$6, ssl_root_cert=$7, pool_id=$8, protected=$9, rpo_target_seconds=$10, rto_target_seconds=$11, checks=$12 where id = $13',
        [...cols, iid],
      );
    if (b.password !== undefined)
      await tx.query('update instances set secret_enc = $2 where id = $1', [
        iid,
        box.sealJson({ password: b.password }, `instance:${iid}`),
      ]);
    if (b.pgbackrest) {
      const { cipherPass, tlsCert, tlsKey, tlsCa, ...cfg } = b.pgbackrest;
      const cur = (await tx.query('select engine_secret_enc as e from instances where id = $1', [iid]))
        .rows[0].e;
      const prev = cur
        ? box.openJson<any>(cur, `engine:${iid}`)
        : { cipherPass: randomBytes(32).toString('base64url') };
      const next = {
        ...prev,
        ...Object.fromEntries(Object.entries({ cipherPass, tlsCert, tlsKey, tlsCa }).filter(([, v]) => v)),
      };
      await tx.query('update instances set engine_config = $2, engine_secret_enc = $3 where id = $1', [
        iid,
        JSON.stringify(cfg),
        box.sealJson(next, `engine:${iid}`),
      ]);
    }
    await tx.query('delete from group_members where instance_id = $1', [iid]);
    for (const g of b.groupIds)
      if (
        !(
          await tx.query(
            'insert into group_members(group_id, instance_id) select id, $2 from groups where id = $1 and org_id = $3',
            [g, iid, o],
          )
        ).rowCount
      )
        throw notFound('Group');
    return iid;
  }
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/instances',
    tag: 'Instances',
    summary: 'Register a PostgreSQL server. Nothing is changed on the server',
    access: 'instance:manage',
    params: org,
    body: InstanceBody,
    handler: async (req) => {
      if (req.body.password === undefined) throw invalid('password_required', 'A password is required');
      // Literal addresses are refused early; names are resolved by the worker, whose DNS may differ.
      if (/^[\d.]+$|:/.test(req.body.host)) await resolveAllowed(req.body.host);
      return db.tx(async (tx) => {
        const id = await save(tx, req.org.id, null, req.body);
        const i = await get(tx, req.org.id, id);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'instance.create',
          resourceType: 'instance',
          resourceId: id,
          resourceName: i.name,
          detail: { host: i.host, port: i.port },
        });
        return { id, jobId: await inspectNow(tx, i) };
      });
    },
  });
  define({
    method: 'PUT',
    url: '/api/v1/orgs/:org/instances/:id',
    tag: 'Instances',
    summary: 'Update an instance',
    access: 'instance:manage',
    params: orgId,
    body: InstanceBody,
    handler: async (req) =>
      db.tx(async (tx) => {
        const old = await get(tx, req.org.id, req.params.id);
        const b = req.body;
        if (
          b.password === undefined &&
          (old.host !== b.host ||
            (b.poolId !== null && old.pool_id !== b.poolId) ||
            old.port !== b.port ||
            old.username !== b.username ||
            (old.sslmode.startsWith('verify') && !b.sslmode.startsWith('verify')))
        )
          throw invalid(
            'password_required',
            'Enter the password again when the address, user, worker pool or certificate verification changes',
            'This prevents a stored password from being sent to another server.',
          );
        await save(tx, req.org.id, old.id, b);
        const i = await get(tx, req.org.id, old.id);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'instance.update',
          resourceType: 'instance',
          resourceId: i.id,
          resourceName: i.name,
          detail: {
            host: i.host,
            port: i.port,
            credentialsChanged: b.password !== undefined,
            protected: b.protected,
          },
        });
        return { id: i.id, jobId: await inspectNow(tx, i) };
      }),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/instances/:id/check',
    tag: 'Instances',
    summary: 'Test the connection and refresh discovered facts',
    access: 'backup:run',
    params: orgId,
    handler: async (req) => ({ jobId: await inspectNow(db, await get(db, req.org.id, req.params.id)) }),
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/instances/:id/compatibility',
    tag: 'Instances',
    summary: 'Requirements of each backup mode and how to meet them',
    access: 'read',
    params: orgId,
    handler: async (req) => {
      const r = await db.one('select inspection from instances where id = $1 and org_id = $2', [
        req.params.id,
        req.org.id,
      ]);
      if (!r) throw notFound('Instance');
      if (!r.inspection.versionNum) throw conflict('not_inspected', 'The server has not been inspected yet');
      const modes: Mode[] = ['logical', 'physical', 'pgbackrest'];
      return {
        inspectedAt: r.inspection.inspectedAt,
        modes: {
          ...Object.fromEntries(modes.map((m) => [m, checkCompatibility(r.inspection, m, { wal: false })])),
          physical_wal: checkCompatibility(r.inspection, 'physical', { wal: true }),
          physical_incremental: checkCompatibility(r.inspection, 'physical', { incremental: true }),
        },
      };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/instances/:id/pause',
    tag: 'Instances',
    summary: 'Pause or resume scheduled backups and WAL archiving',
    access: 'instance:manage',
    params: orgId,
    body: z.object({ paused: z.boolean() }),
    handler: async (req) => {
      const i = await get(db, req.org.id, req.params.id);
      await db.query('update instances set paused = $2 where id = $1', [i.id, req.body.paused]);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: req.body.paused ? 'instance.pause' : 'instance.resume',
        resourceType: 'instance',
        resourceId: i.id,
        resourceName: i.name,
      });
      const w = await db.one(
        "select slot_name from wal_streams where instance_id = $1 and slot_wal_status is not null and slot_wal_status <> 'released'",
        [i.id],
      );
      return {
        ok: true,
        warning:
          req.body.paused && w
            ? `Replication slot ${w.slot_name} stays on the source and keeps WAL there. Release it if the pause is long.`
            : null,
      };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/instances/:id/release-slot',
    tag: 'Instances',
    summary: 'Drop the replication slot created by Walquor. WAL continuity ends here',
    access: 'instance:manage',
    params: orgId,
    body: z.object({ confirm: z.string() }),
    handler: async (req) => {
      const i = await get(db, req.org.id, req.params.id);
      if (req.body.confirm !== i.name)
        throw invalid('confirmation_required', 'Type the instance name to confirm');
      const w = await db.one('select * from wal_streams where instance_id = $1', [i.id]);
      if (!w) throw notFound('WAL stream');
      if (w.desired && !i.paused && !i.decommissioned_at)
        throw conflict(
          'wal_active',
          'WAL archiving is still active',
          'Pause the instance or disable WAL archiving in its policy first.',
        );
      const jobId = await enqueue(db, {
        orgId: req.org.id,
        poolId: i.pool_id,
        type: 'release-slot',
        instanceId: i.id,
        payload: { slot: w.slot_name },
        conflictKey: `slot:${i.id}`,
        requestedBy: req.principal!.name,
      });
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'instance.release_slot',
        resourceType: 'instance',
        resourceId: i.id,
        resourceName: i.name,
        detail: { slot: w.slot_name },
      });
      return { jobId };
    },
  });

  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/instances/:id/decommission',
    tag: 'Instances',
    summary:
      'End protection of a server: stop backups, optionally release the slot, keep or delete its backups',
    access: 'instance:manage',
    params: orgId,
    body: z.object({
      confirm: z.string(),
      releaseSlot: z.boolean().default(true),
      backups: z.enum(['keep', 'delete']).default('keep'),
    }),
    handler: async (req) => {
      const i = await get(db, req.org.id, req.params.id);
      if (req.body.confirm !== i.name)
        throw invalid('confirmation_required', 'Type the instance name to confirm');
      const running = await db.one(
        "select count(*)::int as n from jobs where instance_id = $1 and status = 'running' and type in ('backup','verify','restore')",
        [i.id],
      );
      if (running!.n)
        throw conflict('operations_running', 'Backups or restores of this instance are still running');
      if (req.body.backups === 'delete') {
        const { permissionsOf } = await import('../principal.ts');
        if (!permissionsOf(req.org.role).includes('backup:delete'))
          throw invalid('forbidden', 'Deleting backups needs the permission "backup:delete"');
      }
      let slotJob: string | null = null;
      await db.tx(async (tx) => {
        await tx.query(
          'update instances set decommissioned_at = coalesce(decommissioned_at, now()), paused = true where id = $1',
          [i.id],
        );
        await tx.query('delete from policy_assignments where instance_id = $1', [i.id]);
        await tx.query('delete from group_members where instance_id = $1', [i.id]);
        await tx.query(
          "update jobs set status = 'cancelled', finished_at = now() where instance_id = $1 and status = 'queued' and type in ('backup','verify')",
          [i.id],
        );
        await tx.query(
          "update alerts set status = 'resolved', resolved_at = now() where org_id = $1 and status = 'open' and resource->>'instanceId' = $2",
          [req.org.id, i.id],
        );
        const w = (
          await tx.query(
            'update wal_streams set desired = false where instance_id = $1 returning slot_name, slot_wal_status',
            [i.id],
          )
        ).rows[0];
        if (w && req.body.releaseSlot)
          slotJob = await enqueue(tx, {
            orgId: req.org.id,
            poolId: i.pool_id,
            type: 'release-slot',
            instanceId: i.id,
            payload: { slot: w.slot_name },
            conflictKey: `slot:${i.id}`,
            runAt: new Date(Date.now() + 15_000),
            requestedBy: req.principal!.name,
            maxAttempts: 5,
          });
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'instance.decommission',
          resourceType: 'instance',
          resourceId: i.id,
          resourceName: i.name,
          detail: req.body,
        });
      });
      const problems: string[] = [];
      if (req.body.backups === 'delete') {
        const { deleteBackup } = await import('../../control/retention.ts');
        for (const b of await db.all(
          "with recursive t as (select id, 0 as d from backups where instance_id = $1 and parent_id is null union all select b.id, t.d + 1 from backups b join t on b.parent_id = t.id) select t.id from t join backups b on b.id = t.id where b.status in ('available','failed') and b.mode <> 'pgbackrest' order by t.d desc",
          [i.id],
        ))
          await deleteBackup(db, req.org.id, b.id, actorOf(req)).catch((e) =>
            problems.push(`${b.id}: ${e.message}`),
          );
        await db.tx(async (tx) => {
          await tx.query(
            'insert into deletions(org_id, instance_id, storage_id, object_key, requested_by) select $2, $1, c.storage_id, c.object_key, $3 from wal_copies c join wal_objects w on w.id = c.wal_id where w.instance_id = $1',
            [i.id, req.org.id, req.principal!.name],
          );
          await tx.query('delete from wal_objects where instance_id = $1', [i.id]);
          await enqueue(tx, {
            orgId: req.org.id,
            poolId: i.pool_id,
            type: 'cleanup',
            instanceId: i.id,
            conflictKey: `cleanup:${i.id}`,
            trigger: 'system',
          });
        });
      }
      return { slotJobId: slotJob, notDeleted: problems };
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/instances/:id/retirement-report',
    tag: 'Instances',
    summary: 'What was deleted, what still exists and why',
    access: 'read',
    params: orgId,
    handler: async (req) => {
      const i = await get(db, req.org.id, req.params.id);
      const copies = await db.all(
        'select b.id as backup, b.mode, b.type, b.consistent_at, s.name as storage, c.status, c.bytes, c.detail, s.capabilities from backups b join backup_copies c on c.backup_id = b.id join storages s on s.id = c.storage_id where b.instance_id = $1 order by b.consistent_at',
        [i.id],
      );
      const objects = await db.all(
        "select s.name as storage, coalesce(d.outcome, 'pending') as outcome, count(*)::int as objects from deletions d join storages s on s.id = d.storage_id where d.instance_id = $1 group by 1,2 order by 1,2",
        [i.id],
      );
      const wal = await db.all(
        'select s.name as storage, count(*)::int as files, sum(c.bytes)::bigint as bytes from wal_copies c join wal_objects w on w.id = c.wal_id join storages s on s.id = c.storage_id where w.instance_id = $1 group by 1',
        [i.id],
      );
      const limits: string[] = [];
      for (const c of copies) if (c.status === 'retained') limits.push(`${c.storage}: ${c.detail}`);
      if (objects.some((o) => o.outcome === 'marker'))
        limits.push(
          'Versioned buckets keep earlier object versions. They exist until a lifecycle rule or an administrator removes them.',
        );
      if (objects.some((o) => o.outcome === 'pending'))
        limits.push('Some deletions have not been carried out yet.');
      limits.push(
        'Copies made outside Walquor (storage snapshots, provider backups, downloads) are unknown to this report.',
      );
      return {
        instance: { id: i.id, name: i.name, decommissionedAt: i.decommissioned_at },
        generatedAt: new Date().toISOString(),
        remainingBackups: copies.filter((c) =>
          ['available', 'retained', 'deleting', 'writing'].includes(c.status),
        ).length,
        copies,
        deletedObjects: objects,
        remainingWal: wal,
        limitations: limits,
      };
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/instances/:id',
    tag: 'Instances',
    summary: 'Forget an instance that has no backups left',
    access: 'instance:manage',
    params: orgId,
    handler: async (req) => {
      const i = await get(db, req.org.id, req.params.id);
      if (
        (
          await db.query(
            "select 1 from backups where instance_id = $1 and status in ('running','available','deleting') limit 1",
            [i.id],
          )
        ).rowCount
      )
        throw conflict(
          'has_backups',
          'Backups of this instance still exist',
          'Decommission the instance instead: protection ends and the backups stay available.',
        );
      const slot = await db.one(
        "select slot_name from wal_streams where instance_id = $1 and slot_wal_status is not null and slot_wal_status <> 'released'",
        [i.id],
      );
      if (slot)
        throw conflict(
          'slot_exists',
          `Replication slot ${slot.slot_name} still exists on the source`,
          'Release it first, otherwise the source keeps WAL forever.',
        );
      await db.tx(async (tx) => {
        await tx.query('delete from restores where instance_id = $1', [i.id]);
        await tx.query('update deletions set backup_id = null where instance_id = $1', [i.id]);
        await tx.query('update backups set parent_id = null where instance_id = $1', [i.id]);
        await tx.query('delete from backups where instance_id = $1', [i.id]);
        await tx.query('delete from instances where id = $1', [i.id]);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'instance.delete',
          resourceType: 'instance',
          resourceId: i.id,
          resourceName: i.name,
        });
      });
      return { ok: true };
    },
  });

  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/instances/:id/timeline',
    tag: 'Recovery',
    summary: 'Recoverable windows, backups, gaps and PostgreSQL timelines',
    access: 'read',
    params: orgId,
    query: z.object({ storage: z.uuid().optional() }),
    handler: async (req) => {
      const i = await get(db, req.org.id, req.params.id);
      const st = await recoveryState(db, i.id, req.query.storage);
      const size = st.wal.segmentSize!;
      const backups = await db.all(
        `select b.id, b.mode, b.type, b.parent_id, b.timeline, b.verification, b.verified_at, b.started_at, b.consistent_at, b.start_lsn::text, b.stop_lsn::text, b.stored_bytes, b.hold from backups b where b.instance_id = $1 and b.status = 'available' and exists (select 1 from backup_copies c where c.backup_id = b.id and c.status = 'available' and ($2::uuid is null or c.storage_id = $2)) order by b.consistent_at`,
        [i.id, req.query.storage ?? null],
      );
      return {
        now: new Date().toISOString(),
        windows: st.windows,
        latestRecoverable: st.windows.reduce<string | null>((m, w) => (!m || w.to > m ? w.to : m), null),
        backups: backups.map((b) => ({
          ...b,
          recoverableUntil: st.perBackup.get(b.id)?.until ?? b.consistent_at,
          gapAt: ((g) => (g ? { timeline: g.timeline, lsn: formatLsn(segmentStart(g.segno, size)) } : null))(
            st.perBackup.get(b.id)?.gapAt,
          ),
        })),
        wal: st.wal.islands.map((x) => ({
          timeline: x.timeline,
          from: formatLsn(segmentStart(x.from, size)),
          to: formatLsn(segmentStart(x.to + 1n, size)),
          segments: Number(x.to - x.from + 1n),
          coversUntil: x.coversUntil,
        })),
        timelines: [...st.wal.histories].map(([timeline, history]) => ({ timeline, history })),
        gaps: await db.all(
          'select from_lsn::text as from, to_lsn::text as to, reason, detected_at from wal_gaps where instance_id = $1 order by id',
          [i.id],
        ),
      };
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/instances/:id/objectives',
    tag: 'Recovery',
    summary: 'RPO and RTO: targets, measurements, estimates and history',
    access: 'read',
    params: orgId,
    handler: async (req) => {
      const i = await get(db, req.org.id, req.params.id);
      return {
        ...(await objectives(db, i)),
        rpoHistory: await db.all(
          "select date_bin('15 minutes', at, 'epoch') as at, max(rpo_seconds) as max_seconds, avg(rpo_seconds) as avg_seconds from objectives_history where instance_id = $1 and at > now() - interval '7 days' group by 1 order by 1",
          [i.id],
        ),
        rtoHistory: await db.all(
          "select id, kind, finished_at as at, duration_seconds as seconds, report->'timings' as timings, (report->>'restoredBytes')::bigint as bytes from restores where instance_id = $1 and status = 'succeeded' and duration_seconds is not null order by finished_at desc limit 50",
          [i.id],
        ),
      };
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/instances/:id/retention-preview',
    tag: 'Policies',
    summary: 'Dry run of cleanup: what would be kept or removed and why',
    access: 'read',
    params: orgId,
    handler: async (req) => previewRetention(db, (await get(db, req.org.id, req.params.id)).id),
  });
}

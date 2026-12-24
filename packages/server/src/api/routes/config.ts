import { z } from 'zod';
import { audit } from '../../control/audit.ts';
import { enqueue } from '../../control/jobs.ts';
import { createManagedKey, identities } from '../../control/keys.ts';
import { poolFor } from '../../control/pools.ts';
import type { Services } from '../../control/services.ts';
import { encryptWithPassphrase, isRecipient } from '../../crypto/age.ts';
import { hashToken } from '../../crypto/secrets.ts';
import type { Queryable, Tx } from '../../db/pool.ts';
import { nextRun, validTimezone } from '../../domain/schedule.ts';
import { PolicySpec, Retention } from '../../domain/spec.ts';
import { conflict, invalid, notFound } from '../../lib/errors.ts';
import { assertUrlAllowed } from '../../lib/net.ts';
import { randomToken, trimEndOf, trimSlashes } from '../../lib/util.ts';
import type { Define } from '../app.ts';
import { actorOf } from '../principal.ts';

const org = z.object({ org: z.string() });
const orgId = z.object({ org: z.string(), id: z.uuid() });
const Name = z.string().trim().min(1).max(100);
const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => ![...v].some((ch) => ch < ' ' || ch === '\x7f'), 'Control characters are not allowed');

const StorageConfig = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('filesystem'),
    config: z.object({ path: line(500).refine((v) => v.startsWith('/'), 'The path must be absolute') }),
  }),
  z.object({
    kind: z.literal('s3'),
    config: z.object({
      endpoint: z.url().max(500).optional(),
      region: line(60).default('us-east-1'),
      bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
      prefix: z
        .string()
        .max(200)
        .regex(/^[\w./-]*$/)
        .default(''),
      forcePathStyle: z.boolean().default(true),
      caCert: z.string().max(20_000).optional(),
      purgeVersions: z.boolean().default(false),
      lockMode: z.enum(['GOVERNANCE', 'COMPLIANCE']).nullable().default(null),
      lockDays: z.number().int().min(1).max(3650).optional(),
      storageClass: z.string().max(40).optional(),
    }),
    secret: z.object({ accessKeyId: line(200), secretAccessKey: line(500) }).optional(),
  }),
]);
const StorageBody = z.intersection(
  z.object({
    name: Name,
    site: z.string().max(60).default(''),
    minFreeBytes: z.number().int().min(0).default(0),
  }),
  StorageConfig,
);

const PolicyBody = z.object({
  name: Name,
  mode: z.enum(['logical', 'physical', 'pgbackrest']),
  enabled: z.boolean().default(true),
  spec: PolicySpec,
  destinations: z
    .array(z.object({ storageId: z.uuid(), retention: Retention.default({}) }))
    .min(1)
    .max(8),
  assignments: z
    .array(
      z
        .object({
          instanceId: z.uuid().optional(),
          groupId: z.uuid().optional(),
          databases: z.array(z.string().min(1).max(63)).min(1).nullable().default(null),
        })
        .refine((a) => Boolean(a.instanceId) !== Boolean(a.groupId), 'Set either instanceId or groupId'),
    )
    .max(1000)
    .default([]),
});

const ChannelBody = z.intersection(
  z.object({
    name: Name,
    enabled: z.boolean().default(true),
    minSeverity: z.enum(['info', 'warning', 'critical']).default('warning'),
  }),
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('telegram'),
      config: z.object({
        chatId: z.string().regex(/^(-?\d{1,20}|@\w{3,40})$/),
        threadId: z.number().int().optional(),
      }),
      secret: z.object({ botToken: z.string().regex(/^\d{3,20}:[\w-]{20,80}$/) }).optional(),
    }),
    z.object({
      kind: z.literal('email'),
      config: z.object({
        host: z.string().min(1).max(200),
        port: z.number().int().min(1).max(65535).default(587),
        security: z.enum(['tls', 'starttls', 'none']).default('starttls'),
        username: z.string().max(200).optional(),
        from: z
          .string()
          .min(3)
          .max(200)
          .regex(/^[^\r\n]+$/),
        to: z.array(z.email()).min(1).max(20),
      }),
      secret: z.object({ password: z.string().max(500) }).optional(),
    }),
    z.object({
      kind: z.literal('webhook'),
      // The address of a chat webhook contains its credential. It is stored encrypted and only the host is shown.
      config: z.object({}).default({}),
      secret: z
        .object({ url: z.url().max(1000), signingKey: z.string().min(16).max(200).optional() })
        .optional(),
    }),
  ]),
);

export function configRoutes(define: Define, s: Services) {
  const { db, box } = s;
  const probe = async (q: Queryable, o: string, id: string) =>
    enqueue(q, {
      orgId: o,
      poolId: await poolFor(q, o),
      type: 'probe-storage',
      payload: { storageId: id },
      conflictKey: `probe:${id}`,
      maxAttempts: 1,
      timeoutSeconds: 120,
      priority: 90,
    });

  // ── Storage destinations ─────────────────────────────────────────────────────
  const storageSql = `select s.id, s.name, s.kind, s.config, s.site, s.status, s.last_error, s.last_checked_at, s.capabilities, s.free_bytes, s.min_free_bytes, s.created_at, s.secret_enc is not null as "hasSecret",
      coalesce((select sum(bytes) from backup_copies c where c.storage_id = s.id and c.status in ('available','deleting','retained')), 0)::bigint as backup_bytes, (select count(*)::int from backup_copies c where c.storage_id = s.id and c.status = 'available') as backups,
      coalesce((select sum(bytes) from wal_copies w where w.storage_id = s.id), 0)::bigint as wal_bytes, (select count(*)::int from backup_copies c where c.storage_id = s.id and c.status in ('corrupt','missing')) as damaged,
      (select count(*)::int from deletions d where d.storage_id = s.id and d.finished_at is null) as pending_deletions, array(select p.name from policy_destinations d join policies p on p.id = d.policy_id where d.storage_id = s.id order by 1) as policies from storages s`;
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/storages',
    tag: 'Storage',
    summary: 'List storage destinations with usage and health',
    access: 'read',
    params: org,
    handler: async (req) => db.all(`${storageSql} where org_id = $1 order by name`, [req.org.id]),
  });
  const checkFs = (b: z.infer<typeof StorageBody>) => {
    if (
      b.kind === 'filesystem' &&
      !s.config.fsRoots.some((r) => b.config.path === r || b.config.path.startsWith(`${r}/`))
    )
      throw invalid(
        'path_not_allowed',
        `The path must be below ${s.config.fsRoots.join(' or ')}`,
        'An operator can allow other roots with WALQUOR_FS_ROOTS.',
      );
    if (b.kind === 'filesystem' && b.config.path.includes('..'))
      throw invalid('path_not_allowed', 'The path must not contain ".."');
    if (b.kind === 's3' && b.config.endpoint) assertUrlAllowed(b.config.endpoint);
    if (b.kind === 's3' && b.config.lockMode && !b.config.lockDays)
      throw invalid('lock_days', 'Object Lock needs a retention period in days');
  };
  /** The same or a nested location twice would be one copy that looks like two. */
  const checkUnique = async (
    q: Queryable,
    orgIdValue: string,
    b: z.infer<typeof StorageBody>,
    self?: string,
  ) => {
    const place = (kind: string, c: any) =>
      kind === 's3'
        ? `s3:${c.endpoint ? new URL(c.endpoint).host : 'aws'}/${c.bucket}/${trimSlashes(c.prefix ?? '')}/`
        : `fs:${trimEndOf(c.path, '/')}/`;
    const mine = place(b.kind, b.config);
    const rows = (
      await q.query('select id, name, kind, config from storages where org_id = $1', [orgIdValue])
    ).rows;
    const same = rows.find((r) => {
      if (r.id === self) return false;
      const other = place(r.kind, r.config).replace(/\/\/$/, '/');
      const own = mine.replace(/\/\/$/, '/');
      return other.startsWith(own) || own.startsWith(other);
    });
    if (same)
      throw conflict(
        'same_location',
        `This location overlaps with storage "${same.name}"`,
        'Every storage needs a place of its own.',
      );
  };
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/storages',
    tag: 'Storage',
    summary: 'Add a storage destination',
    access: 'storage:manage',
    params: org,
    body: StorageBody,
    handler: async (req) => {
      const b = req.body;
      checkFs(b);
      if (b.kind === 's3' && !b.secret)
        throw invalid('credentials_required', 'S3 storage needs an access key');
      return db.tx(async (tx) => {
        await checkUnique(tx, req.org.id, b);
        const r = (
          await tx.query(
            'insert into storages(org_id, name, kind, config, site, min_free_bytes) values ($1,$2,$3,$4,$5,$6) returning id',
            [req.org.id, b.name, b.kind, JSON.stringify(b.config), b.site, b.minFreeBytes],
          )
        ).rows[0];
        if (b.kind === 's3')
          await tx.query('update storages set secret_enc = $2 where id = $1', [
            r.id,
            box.sealJson(b.secret, `storage:${r.id}`),
          ]);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'storage.create',
          resourceType: 'storage',
          resourceId: r.id,
          resourceName: b.name,
          detail: { kind: b.kind, credentials: b.kind === 's3' },
        });
        return { id: r.id, jobId: await probe(tx, req.org.id, r.id) };
      });
    },
  });
  define({
    method: 'PUT',
    url: '/api/v1/orgs/:org/storages/:id',
    tag: 'Storage',
    summary: 'Update a storage destination',
    access: 'storage:manage',
    params: orgId,
    body: StorageBody,
    handler: async (req) => {
      const b = req.body;
      checkFs(b);
      return db.tx(async (tx) => {
        const old = (
          await tx.query('select * from storages where id = $1 and org_id = $2 for update', [
            req.params.id,
            req.org.id,
          ])
        ).rows[0];
        if (!old) throw notFound('Storage');
        if (old.kind !== b.kind) throw invalid('kind_fixed', 'The storage type cannot be changed');
        await checkUnique(tx, req.org.id, b, old.id);
        const moved =
          b.kind === 's3'
            ? old.config.bucket !== b.config.bucket || (old.config.prefix ?? '') !== b.config.prefix
            : old.config.path !== b.config.path;
        if (
          moved &&
          (
            await tx.query(
              "select 1 from backup_copies where storage_id = $1 and status in ('available','writing','deleting') limit 1",
              [old.id],
            )
          ).rowCount
        )
          throw conflict(
            'storage_in_use',
            'Bucket, prefix or path cannot change while backups are stored there',
            'Add the new location as another storage; Walquor copies the backups over.',
          );
        // Stored keys are never sent to a different endpoint than the one they were entered for.
        if (b.kind === 's3' && !b.secret && old.config.endpoint !== b.config.endpoint)
          throw invalid('credentials_required', 'Enter the access key again when the endpoint changes');
        await tx.query(
          'update storages set name = $2, config = $3, site = $4, min_free_bytes = $5, secret_enc = coalesce($6, secret_enc) where id = $1',
          [
            old.id,
            b.name,
            JSON.stringify(b.config),
            b.site,
            b.minFreeBytes,
            b.kind === 's3' && b.secret ? box.sealJson(b.secret, `storage:${old.id}`) : null,
          ],
        );
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'storage.update',
          resourceType: 'storage',
          resourceId: old.id,
          resourceName: b.name,
          detail: { credentialsChanged: b.kind === 's3' && Boolean(b.secret) },
        });
        return { id: old.id, jobId: await probe(tx, req.org.id, old.id) };
      });
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/storages/:id',
    tag: 'Storage',
    summary: 'Remove a storage that is not used any more. Stored objects are not touched',
    access: 'storage:manage',
    params: orgId,
    handler: async (req) =>
      db.tx(async (tx) => {
        const st = (
          await tx.query('select * from storages where id = $1 and org_id = $2 for update', [
            req.params.id,
            req.org.id,
          ])
        ).rows[0];
        if (!st) throw notFound('Storage');
        if ((await tx.query('select 1 from policy_destinations where storage_id = $1', [st.id])).rowCount)
          throw conflict('storage_in_use', 'Policies still use this storage');
        if (
          (
            await tx.query(
              "select 1 from backup_copies where storage_id = $1 and status in ('available','writing','deleting') limit 1",
              [st.id],
            )
          ).rowCount
        )
          throw conflict(
            'storage_in_use',
            'Backups are still stored here',
            'Delete them first, or keep the storage as an archive.',
          );
        for (const t of ['backup_copies', 'wal_copies', 'deletions'])
          await tx.query(`delete from ${t} where storage_id = $1`, [st.id]);
        await tx.query('update restores set storage_id = null where storage_id = $1', [st.id]);
        await tx.query('delete from storages where id = $1', [st.id]);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'storage.delete',
          resourceType: 'storage',
          resourceId: st.id,
          resourceName: st.name,
        });
        return { ok: true };
      }),
  });
  const own = async (table: string, id: string, o: string) => {
    const r = await db.one(`select * from ${table} where id = $1 and org_id = $2`, [id, o]);
    if (!r) throw notFound(table.slice(0, -1).replace(/^./, (x) => x.toUpperCase()));
    return r;
  };
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/storages/:id/check',
    tag: 'Storage',
    summary: 'Test access: write, read back and delete a probe object',
    access: 'backup:run',
    params: orgId,
    handler: async (req) => (
      await own('storages', req.params.id, req.org.id), { jobId: await probe(db, req.org.id, req.params.id) }
    ),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/storages/:id/import',
    tag: 'Storage',
    summary: 'Rebuild the catalog from an existing repository',
    access: 'storage:manage',
    params: orgId,
    handler: async (req) => {
      const st = await own('storages', req.params.id, req.org.id);
      const jobId = await enqueue(db, {
        orgId: req.org.id,
        poolId: await poolFor(db, req.org.id),
        type: 'import',
        payload: { storageId: st.id },
        conflictKey: `import:${st.id}`,
        requestedBy: req.principal!.name,
        maxAttempts: 1,
        correlationId: req.id,
      });
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'storage.import',
        resourceType: 'storage',
        resourceId: st.id,
        resourceName: st.name,
      });
      return { jobId };
    },
  });

  // ── Groups ───────────────────────────────────────────────────────────────────
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/groups',
    tag: 'Instances',
    summary: 'List groups',
    access: 'read',
    params: org,
    handler: async (req) =>
      db.all(
        'select g.*, array(select instance_id from group_members m where m.group_id = g.id) as members from groups g where org_id = $1 order by kind, name',
        [req.org.id],
      ),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/groups',
    tag: 'Instances',
    summary: 'Create a group',
    access: 'instance:manage',
    params: org,
    body: z.object({
      name: Name,
      kind: z.enum(['project', 'environment', 'region', 'branch', 'other']).default('project'),
    }),
    handler: async (req) => {
      const g = await db.one('insert into groups(org_id, name, kind) values ($1,$2,$3) returning *', [
        req.org.id,
        req.body.name,
        req.body.kind,
      ]);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'group.create',
        resourceType: 'group',
        resourceId: g!.id,
        resourceName: g!.name,
      });
      return g;
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/groups/:id',
    tag: 'Instances',
    summary: 'Delete a group; its instances stay',
    access: 'instance:manage',
    params: orgId,
    handler: async (req) => {
      const g = await own('groups', req.params.id, req.org.id);
      if ((await db.query('select 1 from policy_assignments where group_id = $1', [g.id])).rowCount)
        throw conflict('group_in_use', 'A policy is assigned to this group');
      await db.query('delete from groups where id = $1', [g.id]);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'group.delete',
        resourceType: 'group',
        resourceId: g.id,
        resourceName: g.name,
      });
      return { ok: true };
    },
  });

  // ── Policies ─────────────────────────────────────────────────────────────────
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/policies',
    tag: 'Policies',
    summary: 'List policies with destinations, assignments and next runs',
    access: 'read',
    params: org,
    handler: async (req) =>
      db.all(
        `select p.*, coalesce((select json_agg(json_build_object('storageId', d.storage_id, 'name', s.name, 'retention', d.retention) order by d.position) from policy_destinations d join storages s on s.id = d.storage_id where d.policy_id = p.id), '[]') as destinations,
         coalesce((select json_agg(json_build_object('instanceId', a.instance_id, 'groupId', a.group_id, 'name', coalesce(i.name, g.name), 'databases', a.databases)) from policy_assignments a left join instances i on i.id = a.instance_id left join groups g on g.id = a.group_id where a.policy_id = p.id), '[]') as assignments,
         coalesce((select json_agg(json_build_object('kind', x.kind, 'instanceId', x.instance_id, 'nextRunAt', x.next_run_at, 'lastRunAt', x.last_run_at) order by x.next_run_at) from schedules x where x.policy_id = p.id), '[]') as schedules
       from policies p where org_id = $1 order by name`,
        [req.org.id],
      ),
  });
  async function savePolicy(tx: Tx, orgIdValue: string, id: string, b: z.infer<typeof PolicyBody>) {
    if (!validTimezone(b.spec.timezone))
      throw invalid('invalid_timezone', `Unknown time zone ${b.spec.timezone}`);
    for (const c of Object.values(b.spec.schedule)) if (c) nextRun(c, b.spec.timezone);
    if (b.mode === 'logical' && (b.spec.schedule.incr || b.spec.schedule.diff))
      throw invalid('unsupported_type', 'Logical backups are always full');
    if (b.mode === 'physical' && b.spec.schedule.diff)
      throw invalid(
        'unsupported_type',
        'Differential backups are available with pgBackRest; the streaming mode supports full and incremental',
      );
    if (b.mode !== 'physical' && b.spec.wal.enabled)
      throw invalid(
        'wal_unsupported',
        b.mode === 'logical'
          ? 'WAL archiving needs physical backups'
          : 'pgBackRest archives WAL itself through archive_command',
      );
    await tx.query('delete from policy_destinations where policy_id = $1', [id]);
    for (const [n, d] of b.destinations.entries()) {
      const st = await tx.query(
        'insert into policy_destinations(policy_id, storage_id, position, retention) select $1, id, $3, $4 from storages where id = $2 and org_id = $5',
        [id, d.storageId, n, JSON.stringify(d.retention), orgIdValue],
      );
      if (!st.rowCount) throw notFound('Storage');
    }
    await tx.query('delete from policy_assignments where policy_id = $1', [id]);
    for (const a of b.assignments) {
      const r = await tx.query(
        `insert into policy_assignments(policy_id, instance_id, group_id, databases) select $1, $2, $3, $4 where exists (select 1 from ${a.instanceId ? 'instances' : 'groups'} where id = $5 and org_id = $6)`,
        [id, a.instanceId ?? null, a.groupId ?? null, a.databases, a.instanceId ?? a.groupId, orgIdValue],
      );
      if (!r.rowCount) throw notFound(a.instanceId ? 'Instance' : 'Group');
    }
    // One WAL stream per instance: a second one would need a second slot and double the load on the source.
    const dup = (
      await tx.query(
        `select i.name, count(distinct p.id)::int as n from policies p join policy_assignments a on a.policy_id = p.id left join group_members g on g.group_id = a.group_id join instances i on i.id = coalesce(a.instance_id, g.instance_id)
      where p.org_id = $1 and p.enabled and p.mode = 'physical' and (p.spec->'wal'->>'enabled')::boolean group by i.name having count(distinct p.id) > 1 limit 1`,
        [orgIdValue],
      )
    ).rows[0];
    if (dup)
      throw conflict(
        'wal_policy_conflict',
        `Instance ${dup.name} would have two policies with WAL archiving`,
        'Enable WAL archiving in only one policy per instance.',
      );
  }
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/policies',
    tag: 'Policies',
    summary: 'Create a policy',
    access: 'policy:manage',
    params: org,
    body: PolicyBody,
    handler: async (req) =>
      db.tx(async (tx) => {
        const b = req.body;
        const p = (
          await tx.query(
            'insert into policies(org_id, name, mode, enabled, spec) values ($1,$2,$3,$4,$5) returning id',
            [req.org.id, b.name, b.mode, b.enabled, JSON.stringify(b.spec)],
          )
        ).rows[0];
        await savePolicy(tx, req.org.id, p.id, b);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'policy.create',
          resourceType: 'policy',
          resourceId: p.id,
          resourceName: b.name,
          detail: b as any,
        });
        return { id: p.id };
      }),
  });
  define({
    method: 'PUT',
    url: '/api/v1/orgs/:org/policies/:id',
    tag: 'Policies',
    summary: 'Replace a policy',
    access: 'policy:manage',
    params: orgId,
    body: PolicyBody,
    handler: async (req) =>
      db.tx(async (tx) => {
        const b = req.body;
        const old = (
          await tx.query('select * from policies where id = $1 and org_id = $2 for update', [
            req.params.id,
            req.org.id,
          ])
        ).rows[0];
        if (!old) throw notFound('Policy');
        if (old.mode !== b.mode)
          throw invalid('mode_fixed', 'The backup mode of a policy cannot change; create a new policy');
        await tx.query(
          'update policies set name = $2, enabled = $3, spec = $4, updated_at = now() where id = $1',
          [old.id, b.name, b.enabled, JSON.stringify(b.spec)],
        );
        await savePolicy(tx, req.org.id, old.id, b);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'policy.update',
          resourceType: 'policy',
          resourceId: old.id,
          resourceName: b.name,
          detail: { before: { enabled: old.enabled, spec: old.spec }, after: b },
        });
        return { id: old.id };
      }),
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/policies/:id',
    tag: 'Policies',
    summary: 'Delete a policy. Existing backups stay and are no longer cleaned up automatically',
    access: 'policy:manage',
    params: orgId,
    handler: async (req) => {
      const p = await own('policies', req.params.id, req.org.id);
      const w = await db.query(
        "select 1 from wal_streams ws join policies p on p.id = ws.policy_id where ws.policy_id = $1 and ws.desired and ws.slot_wal_status is not null and ws.slot_wal_status <> 'released'",
        [p.id],
      );
      if (w.rowCount)
        throw conflict(
          'wal_active',
          'This policy archives WAL and holds a replication slot on the source',
          'Disable WAL archiving in the policy and release the slot on the instance page first; otherwise the slot would keep WAL on the source forever.',
        );
      await db.query('delete from policies where id = $1', [p.id]);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'policy.delete',
        resourceType: 'policy',
        resourceId: p.id,
        resourceName: p.name,
      });
      return { ok: true };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/schedule-preview',
    tag: 'Policies',
    summary: 'Next runs of a cron expression',
    access: 'user',
    body: z.object({ cron: z.string().max(100), timezone: z.string().max(60) }),
    handler: async (req) => {
      if (!validTimezone(req.body.timezone)) throw invalid('invalid_timezone', 'Unknown time zone');
      const out: string[] = [];
      let at = new Date();
      for (let i = 0; i < 5; i++)
        out.push((at = nextRun(req.body.cron, req.body.timezone, at)).toISOString());
      return { runs: out };
    },
  });

  // ── Worker pools ─────────────────────────────────────────────────────────────
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/pools',
    tag: 'Workers',
    summary: 'List worker pools and workers',
    access: 'read',
    params: org,
    handler: async (req) =>
      db.all(
        `select p.id, p.name, p.description, p.org_id is null as shared, (select count(*)::int from instances i where i.pool_id = p.id and i.org_id = $1 and i.decommissioned_at is null) as instances,
         coalesce((select json_agg(json_build_object('id', w.id, 'name', w.name, 'version', w.version, 'embedded', w.embedded, 'draining', w.draining, 'online', coalesce(w.last_seen_at > now() - interval '30 seconds', false), 'lastSeenAt', w.last_seen_at, 'registeredAt', w.registered_at, 'capabilities', w.capabilities, 'stats', w.stats,
           'jobs', (select coalesce(json_agg(json_build_object('id', j.id, 'type', j.type, 'stage', j.stage)), '[]') from jobs j where j.worker_id = w.id and j.status = 'running' and j.org_id = $1), 'streams', (select count(*) from wal_streams ws where ws.worker_id = w.id and ws.lease_expires_at > now())) order by w.name) from workers w where w.pool_id = p.id and w.revoked_at is null), '[]') as workers
       from worker_pools p where org_id = $1 or org_id is null order by shared desc, p.name`,
        [req.org.id],
      ),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/pools',
    tag: 'Workers',
    summary: 'Create a worker pool for this organization',
    access: 'worker:manage',
    params: org,
    body: z.object({ name: Name, description: z.string().max(300).default('') }),
    handler: async (req) => {
      const p = await db.one(
        'insert into worker_pools(org_id, name, description) values ($1,$2,$3) returning id, name',
        [req.org.id, req.body.name, req.body.description],
      );
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'pool.create',
        resourceType: 'pool',
        resourceId: p!.id,
        resourceName: p!.name,
      });
      return p;
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/pools/:id',
    tag: 'Workers',
    summary: 'Delete an unused pool and revoke its workers',
    access: 'worker:manage',
    params: orgId,
    handler: async (req) => {
      const p = await own('worker_pools', req.params.id, req.org.id);
      if (
        (
          await db.query(
            'select 1 from instances where pool_id = $1 union select 1 from jobs where pool_id = $1 limit 1',
            [p.id],
          )
        ).rowCount
      )
        throw conflict('pool_in_use', 'Instances or jobs still reference this pool');
      await db.query('delete from worker_pools where id = $1', [p.id]);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'pool.delete',
        resourceType: 'pool',
        resourceId: p.id,
        resourceName: p.name,
      });
      return { ok: true };
    },
  });
  const poolAccess = async (req: any, id: string) => {
    const p = await db.one(
      'select * from worker_pools where id = $1 and (org_id = $2 or (org_id is null and $3))',
      [id, req.org.id, req.principal.superadmin],
    );
    if (!p) throw notFound('Pool'); // shared pools belong to the installation, not to one tenant
    return p;
  };
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/pools/:id/enrollments',
    tag: 'Workers',
    summary: 'Create an enrollment token for new workers. The token is returned once',
    access: 'key:manage',
    params: orgId,
    body: z.object({
      maxUses: z.number().int().min(1).max(100).default(1),
      expiresInHours: z.number().int().min(1).max(720).default(24),
    }),
    handler: async (req) => {
      const p = await poolAccess(req, req.params.id);
      const token = randomToken('wqe');
      await db.query(
        'insert into worker_enrollments(pool_id, token_hash, created_by, expires_at, max_uses) values ($1,$2,$3, now() + make_interval(hours => $4), $5)',
        [
          p.id,
          hashToken(token),
          req.principal!.type === 'user' ? req.principal!.id : null,
          req.body.expiresInHours,
          req.body.maxUses,
        ],
      );
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'worker.enrollment',
        resourceType: 'pool',
        resourceId: p.id,
        resourceName: p.name,
        detail: req.body,
      });
      return { token, serverUrl: s.config.publicUrl };
    },
  });
  const workerAction = (url: string, summary: string, sql: string, action: string) =>
    define({
      method: 'POST',
      url: `/api/v1/orgs/:org/workers/:id/${url}`,
      tag: 'Workers',
      summary,
      access: 'worker:manage',
      params: orgId,
      handler: async (req) => {
        const w = await db.one('select w.* from workers w where id = $1', [req.params.id]);
        if (!w) throw notFound('Worker');
        await poolAccess(req, w.pool_id);
        await db.query(sql, [w.id]);
        await audit(db, actorOf(req), {
          orgId: req.org.id,
          action,
          resourceType: 'worker',
          resourceId: w.id,
          resourceName: w.name,
        });
        return { ok: true };
      },
    });
  workerAction(
    'drain',
    'Let a worker finish and take no new work',
    'update workers set draining = true where id = $1',
    'worker.drain',
  );
  workerAction(
    'resume',
    'Let a drained worker take work again',
    'update workers set draining = false where id = $1',
    'worker.resume',
  );
  workerAction(
    'revoke',
    'Revoke a worker credential immediately',
    // Open enrollment tokens of the pool may be known to the machine that is being locked out.
    `with w as (update workers set revoked_at = now(), token_hash = null where id = $1 and not embedded returning pool_id)
     delete from worker_enrollments e using w where e.pool_id = w.pool_id`,
    'worker.revoke',
  );

  // ── Notification channels ────────────────────────────────────────────────────
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/channels',
    tag: 'Notifications',
    summary: 'List notification channels',
    access: 'read',
    params: org,
    handler: async (req) =>
      db.all(
        `select id, name, kind, config, enabled, min_severity, secret_enc is not null as "hasSecret", (select row_to_json(x) from (select status, event, created_at, sent_at, last_error from deliveries d where d.channel_id = channels.id order by created_at desc limit 1) x) as last from channels where org_id = $1 order by name`,
        [req.org.id],
      ),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/channels',
    tag: 'Notifications',
    summary: 'Add a notification channel',
    access: 'channel:manage',
    params: org,
    body: ChannelBody,
    handler: async (req) => {
      const b = req.body;
      if (b.kind === 'webhook') {
        if (!b.secret) throw invalid('credentials_required', 'A webhook needs its address');
        (b.config as any).host = assertUrlAllowed(b.secret.url).host;
      }
      if (b.kind === 'telegram' && !b.secret)
        throw invalid('credentials_required', 'Telegram needs a bot token');
      return db.tx(async (tx) => {
        const c = (
          await tx.query(
            'insert into channels(org_id, name, kind, config, enabled, min_severity) values ($1,$2,$3,$4,$5,$6) returning id',
            [req.org.id, b.name, b.kind, JSON.stringify(b.config), b.enabled, b.minSeverity],
          )
        ).rows[0];
        if (b.secret)
          await tx.query('update channels set secret_enc = $2 where id = $1', [
            c.id,
            box.sealJson(b.secret, `channel:${c.id}`),
          ]);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'channel.create',
          resourceType: 'channel',
          resourceId: c.id,
          resourceName: b.name,
          detail: { kind: b.kind },
        });
        return c;
      });
    },
  });
  define({
    method: 'PUT',
    url: '/api/v1/orgs/:org/channels/:id',
    tag: 'Notifications',
    summary: 'Update a notification channel',
    access: 'channel:manage',
    params: orgId,
    body: ChannelBody,
    handler: async (req) => {
      const old = await own('channels', req.params.id, req.org.id);
      const b = req.body;
      if (old.kind !== b.kind) throw invalid('kind_fixed', 'The channel type cannot be changed');
      if (b.kind === 'webhook')
        (b.config as any).host = b.secret ? assertUrlAllowed(b.secret.url).host : old.config.host;
      const target = (k: string, c: any) => (k === 'email' ? `${c.host}:${c.port}` : '');
      if (old.secret_enc && !b.secret && target(b.kind, b.config) !== target(b.kind, old.config))
        throw invalid('credentials_required', 'Enter the secret again when the address changes');
      await db.query(
        'update channels set name = $2, config = $3, enabled = $4, min_severity = $5, secret_enc = coalesce($6, secret_enc) where id = $1',
        [
          old.id,
          b.name,
          JSON.stringify(b.config),
          b.enabled,
          b.minSeverity,
          b.secret ? box.sealJson(b.secret, `channel:${old.id}`) : null,
        ],
      );
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'channel.update',
        resourceType: 'channel',
        resourceId: old.id,
        resourceName: b.name,
      });
      return { id: old.id };
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/channels/:id',
    tag: 'Notifications',
    summary: 'Delete a notification channel',
    access: 'channel:manage',
    params: orgId,
    handler: async (req) => {
      const c = await own('channels', req.params.id, req.org.id);
      await db.query('delete from channels where id = $1', [c.id]);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'channel.delete',
        resourceType: 'channel',
        resourceId: c.id,
        resourceName: c.name,
      });
      return { ok: true };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/channels/:id/test',
    tag: 'Notifications',
    summary: 'Send a test message',
    access: 'channel:manage',
    params: orgId,
    rate: 10,
    handler: async (req) => {
      const c = await own('channels', req.params.id, req.org.id);
      const d = await db.one("insert into deliveries(channel_id, event) values ($1, 'test') returning id", [
        c.id,
      ]);
      for (let i = 0; i < 60; i++) {
        const x = await db.one('select status, last_error from deliveries where id = $1', [d!.id]);
        if (x!.status !== 'pending') return { status: x!.status, error: x!.last_error };
        await new Promise((r) => setTimeout(r, 400));
      }
      return { status: 'pending', error: null };
    },
  });

  // ── Encryption keys ──────────────────────────────────────────────────────────
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/keys',
    tag: 'Encryption',
    summary: 'List encryption keys. Private keys are never returned',
    access: 'read',
    params: org,
    handler: async (req) => ({
      keys: await db.all(
        'select id, name, kind, recipient, status, created_at, retired_at from encryption_keys where org_id = $1 order by status, created_at',
        [req.org.id],
      ),
      kitExportedAt: (await db.one(
        "select max(at) as at from audit_log where org_id = $1 and action = 'key.export' and result = 'success'",
        [req.org.id],
      ))!.at,
    }),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/keys',
    tag: 'Encryption',
    summary: 'Add an offline recovery recipient (public key only)',
    access: 'key:manage',
    params: org,
    body: z.object({
      name: Name,
      recipient: z.string().refine(isRecipient, 'Enter an age public key (age1…)'),
    }),
    handler: async (req) => {
      const k = await db.one(
        "insert into encryption_keys(org_id, name, kind, recipient) values ($1,$2,'recovery',$3) returning id, name, recipient",
        [req.org.id, req.body.name, req.body.recipient],
      );
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'key.add_recipient',
        resourceType: 'key',
        resourceId: k!.id,
        resourceName: k!.name,
      });
      return k;
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/keys/rotate',
    tag: 'Encryption',
    summary: 'Create a new primary key. Older backups stay readable with the retired key',
    access: 'key:manage',
    params: org,
    handler: async (req) =>
      db.tx(async (tx) => {
        await tx.query(
          "update encryption_keys set status = 'retired', retired_at = now() where org_id = $1 and kind = 'managed' and status = 'active'",
          [req.org.id],
        );
        const k = await createManagedKey(
          tx,
          box,
          req.org.id,
          `Primary key ${new Date().toISOString().slice(0, 10)}`,
        );
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'key.rotate',
          resourceType: 'key',
          resourceId: k.id,
          resourceName: k.name,
        });
        return k;
      }),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/keys/:id/retire',
    tag: 'Encryption',
    summary: 'Stop encrypting new backups to a recovery recipient',
    access: 'key:manage',
    params: orgId,
    handler: async (req) => {
      const r = await db.one(
        "update encryption_keys set status = 'retired', retired_at = now() where id = $1 and org_id = $2 and kind = 'recovery' and status = 'active' returning name",
        [req.params.id, req.org.id],
      );
      if (!r) throw notFound('Active recovery recipient');
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'key.retire',
        resourceType: 'key',
        resourceId: req.params.id,
        resourceName: r.name,
      });
      return { ok: true };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/keys/recovery-kit',
    tag: 'Encryption',
    summary: 'Download everything needed to restore without Walquor, encrypted with a passphrase',
    access: 'key:manage',
    params: org,
    rate: 6,
    body: z.object({
      passphrase: z.string().min(16, 'Use at least 16 characters').max(200),
      includeStorageCredentials: z.boolean().default(false),
    }),
    handler: async (req, reply) => {
      const ids = await identities(db, box, req.org.id);
      const storages = (
        await db.all('select id, name, kind, config, secret_enc from storages where org_id = $1', [
          req.org.id,
        ])
      ).map((x) => ({
        id: x.id,
        name: x.name,
        kind: x.kind,
        config: x.config,
        ...(req.body.includeStorageCredentials && x.secret_enc
          ? { credentials: box.openJson(x.secret_enc, `storage:${x.id}`) }
          : {}),
      }));
      const instances = (
        await db.all(
          'select id, name, host, port, username, system_identifier, server_version_num, engine_config, engine_secret_enc from instances where org_id = $1',
          [req.org.id],
        )
      ).map(({ engine_secret_enc, ...i }) => ({
        ...i,
        ...(engine_secret_enc
          ? { pgbackrestCipherPass: box.openJson<any>(engine_secret_enc, `engine:${i.id}`).cipherPass }
          : {}),
      }));
      const kit = {
        format: 'walquor-recovery-kit',
        version: 1,
        createdAt: new Date().toISOString(),
        organization: { id: req.org.id, name: req.org.name },
        note: 'Private keys decrypt every backup of this organization. See docs/disaster-recovery.md for restoring without Walquor.',
        ageIdentities: ids,
        storages,
        instances,
      };
      const data = await encryptWithPassphrase(JSON.stringify(kit, null, 2), req.body.passphrase);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'key.export',
        resourceType: 'key',
        detail: { keys: ids.length, storageCredentials: req.body.includeStorageCredentials },
      });
      return reply
        .header('content-disposition', `attachment; filename="walquor-recovery-kit-${req.org.slug}.age"`)
        .type('application/octet-stream')
        .send(data);
    },
  });
}

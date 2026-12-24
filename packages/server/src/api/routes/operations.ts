import { z } from 'zod';
import { audit, verifyAuditChain } from '../../control/audit.ts';
import { requestCancel } from '../../control/jobs.ts';
import type { Services } from '../../control/services.ts';
import { notFound } from '../../lib/errors.ts';
import { VERSION } from '../../version.ts';
import type { Define } from '../app.ts';
import { actorOf } from '../principal.ts';
import { protection } from './instances.ts';

const org = z.object({ org: z.string() });
const orgId = z.object({ org: z.string(), id: z.uuid() });
const JOB = `j.id, j.type, j.status, j.stage, j.progress, j.attempt, j.max_attempts, j.trigger, j.requested_by, j.instance_id, i.name as instance, j.policy_id, j.payload, j.result, j.error_code, j.error_message, j.error_hint, j.run_at, j.created_at, j.started_at, j.finished_at, j.cancel_requested, j.correlation_id, w.name as worker, wp.name as pool`;
const JFROM =
  'from jobs j left join instances i on i.id = j.instance_id left join workers w on w.id = j.worker_id left join worker_pools wp on wp.id = j.pool_id';
/** Values starting with these characters are executed as formulas by spreadsheet programs. */
const csvCell = (v: unknown) => {
  const t =
    v === null || v === undefined
      ? ''
      : v instanceof Date
        ? v.toISOString()
        : typeof v === 'object'
          ? JSON.stringify(v)
          : String(v);
  return `"${(/^[=+\-@\t\r]/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"`;
};

export function operationRoutes(define: Define, s: Services) {
  const { db } = s;
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/jobs',
    tag: 'Jobs',
    summary: 'List jobs',
    access: 'read',
    params: org,
    query: z.object({
      status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'active']).optional(),
      type: z.string().max(30).optional(),
      instance: z.uuid().optional(),
      system: z.enum(['true', 'false']).default('false'),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }),
    handler: async (req) =>
      db.all(
        `select ${JOB} ${JFROM} where j.org_id = $1 and ($2::text is null or (case when $2 = 'active' then j.status in ('queued','running') else j.status = $2 end)) and ($3::text is null or j.type = $3) and ($4::uuid is null or j.instance_id = $4) and ($5 or j.type not in ('inspect','probe-storage') or j.status = 'failed') order by (j.status = 'running') desc, coalesce(j.finished_at, j.created_at) desc limit $6`,
        [
          req.org.id,
          req.query.status ?? null,
          req.query.type ?? null,
          req.query.instance ?? null,
          req.query.system === 'true',
          req.query.limit,
        ],
      ),
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/jobs/:id',
    tag: 'Jobs',
    summary: 'Job state and log',
    access: 'read',
    params: orgId,
    query: z.object({ after: z.coerce.number().int().min(0).default(0) }),
    handler: async (req) => {
      const j = await db.one(`select ${JOB} ${JFROM} where j.org_id = $1 and j.id = $2`, [
        req.org.id,
        req.params.id,
      ]);
      if (!j) throw notFound('Job');
      return {
        ...j,
        events: await db.all(
          'select id, at, attempt, level, stage, message from job_events where job_id = $1 and id > $2 order by id limit 1000',
          [j.id, req.query.after],
        ),
      };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/jobs/:id/cancel',
    tag: 'Jobs',
    summary: 'Cancel a queued or running job',
    access: 'job:cancel',
    params: orgId,
    handler: async (req) => {
      const status = await requestCancel(db, req.org.id, req.params.id);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'job.cancel',
        resourceType: 'job',
        resourceId: req.params.id,
      });
      return { status };
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/schedules',
    tag: 'Jobs',
    summary: 'Upcoming scheduled runs',
    access: 'read',
    params: org,
    handler: async (req) =>
      db.all(
        'select x.id, x.kind, x.cron, x.timezone, x.next_run_at, x.last_run_at, x.last_job_id, p.name as policy, p.id as policy_id, i.name as instance, i.id as instance_id, i.paused, (select status from jobs j where j.id = x.last_job_id) as last_status from schedules x join policies p on p.id = x.policy_id join instances i on i.id = x.instance_id where p.org_id = $1 order by x.next_run_at limit 500',
        [req.org.id],
      ),
  });

  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/overview',
    tag: 'System',
    summary: 'State of the whole organization',
    access: 'read',
    params: org,
    handler: async (req) => {
      const o = req.org.id;
      const inst = await db.all(
        `select i.*, coalesce((select json_agg(distinct jsonb_build_object('id', p.id, 'name', p.name, 'mode', p.mode, 'enabled', p.enabled, 'wal', coalesce((p.spec->'wal'->>'enabled')::boolean, false))) from policy_assignments a join policies p on p.id = a.policy_id left join group_members gm on gm.group_id = a.group_id where coalesce(a.instance_id, gm.instance_id) = i.id), '[]') as policies from instances i where org_id = $1 and decommissioned_at is null order by name`,
        [o],
      );
      const instances = await Promise.all(
        inst.map(async (i) => ({
          id: i.id,
          name: i.name,
          status: i.status,
          server_version_num: i.server_version_num,
          size_bytes: i.size_bytes,
          protection: await protection(db, i),
        })),
      );
      return {
        generatedAt: new Date().toISOString(),
        instances,
        storages: await db.all(
          "select s.id, s.name, s.kind, s.site, s.status, s.last_error, s.last_checked_at, s.free_bytes, (coalesce((select sum(bytes) from backup_copies c where c.storage_id = s.id and c.status in ('available','deleting','retained')),0) + coalesce((select sum(bytes) from wal_copies w where w.storage_id = s.id),0))::bigint as used_bytes from storages s where org_id = $1 order by name",
          [o],
        ),
        workers: await db.one(
          "select count(*) filter (where w.last_seen_at > now() - interval '30 seconds')::int as online, count(*)::int as total, coalesce(sum((w.stats->>'jobs')::int) filter (where w.last_seen_at > now() - interval '30 seconds'), 0)::int as busy from workers w join worker_pools p on p.id = w.pool_id where w.revoked_at is null and (p.org_id = $1 or p.org_id is null)",
          [o],
        ),
        jobs: await db.all(
          `select ${JOB} ${JFROM} where j.org_id = $1 and j.status in ('running','queued') and j.type not in ('inspect','probe-storage') order by (j.status = 'running') desc, j.run_at limit 12`,
          [o],
        ),
        recent: await db.all(
          `select ${JOB} ${JFROM} where j.org_id = $1 and j.status in ('succeeded','failed') and j.type in ('backup','verify','restore') order by j.finished_at desc limit 10`,
          [o],
        ),
        upcoming: await db.all(
          'select x.kind, x.next_run_at, p.name as policy, i.name as instance, i.id as instance_id from schedules x join policies p on p.id = x.policy_id join instances i on i.id = x.instance_id where p.org_id = $1 and not i.paused order by x.next_run_at limit 6',
          [o],
        ),
        alerts: await db.all(
          "select id, severity, title, message, opened_at, resource from alerts where org_id = $1 and status = 'open' order by case severity when 'critical' then 0 when 'warning' then 1 else 2 end, opened_at desc limit 20",
          [o],
        ),
        setup: await db.one(
          `select exists (select 1 from storages where org_id = $1) as storage, exists (select 1 from storages where org_id = $1 and status = 'healthy') as "storageHealthy", exists (select 1 from instances where org_id = $1) as instance, exists (select 1 from policies p join policy_assignments a on a.policy_id = p.id where p.org_id = $1) as policy, exists (select 1 from backups where org_id = $1 and status = 'available') as backup, exists (select 1 from backups where org_id = $1 and verification = 'verified') as verified, exists (select 1 from channels where org_id = $1) as channel, exists (select 1 from audit_log where org_id = $1 and action = 'key.export') or exists (select 1 from encryption_keys where org_id = $1 and kind = 'recovery') as "recoveryKit"`,
          [o],
        ),
      };
    },
  });

  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/alerts',
    tag: 'Notifications',
    summary: 'Alerts with delivery history',
    access: 'read',
    params: org,
    query: z.object({
      status: z.enum(['open', 'resolved', 'all']).default('all'),
      limit: z.coerce.number().int().min(1).max(200).default(100),
    }),
    handler: async (req) =>
      db.all(
        `select a.*, coalesce((select json_agg(json_build_object('channel', c.name, 'event', d.event, 'status', d.status, 'attempts', d.attempts, 'createdAt', d.created_at, 'sentAt', d.sent_at, 'error', d.last_error) order by d.created_at) from deliveries d join channels c on c.id = d.channel_id where d.alert_id = a.id), '[]') as deliveries from alerts a where org_id = $1 and ($2 = 'all' or status = $2) order by (status = 'open') desc, opened_at desc limit $3`,
        [req.org.id, req.query.status, req.query.limit],
      ),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/alerts/:id/resolve',
    tag: 'Notifications',
    summary: 'Close an alert by hand. It opens again if the condition persists',
    access: 'alert:manage',
    params: orgId,
    handler: async (req) => {
      const r = await db.query(
        "update alerts set status = 'resolved', resolved_at = now() where id = $1 and org_id = $2 and status = 'open'",
        [req.params.id, req.org.id],
      );
      if (!r.rowCount) throw notFound('Open alert');
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'alert.resolve',
        resourceType: 'alert',
        resourceId: req.params.id,
      });
      return { ok: true };
    },
  });

  const auditQuery = z.object({
    action: z.string().max(60).optional(),
    actor: z.string().max(100).optional(),
    result: z.enum(['success', 'failure', 'denied']).optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    before: z.coerce.number().int().optional(),
    limit: z.coerce.number().int().min(1).max(10000).default(100),
    format: z.enum(['json', 'csv']).default('json'),
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/audit',
    tag: 'Audit',
    summary: 'Search and export the audit log',
    access: 'audit:read',
    params: org,
    query: auditQuery,
    handler: async (req, reply) => {
      const q = req.query;
      // Sign-ins are not tied to one organization; they are shown to admins of the organizations the user belongs to.
      const rows = await db.all(
        `select id, at, actor_type, actor_id, actor_name, action, resource_type, resource_id, resource_name, result, request_id, ip, detail, hash from audit_log where (org_id = $1 or (org_id is null and ($9 or (action like 'auth.%' and actor_id in (select user_id::text from memberships where org_id = $1)))))
      and ($2::text is null or action like $2 || '%') and ($3::text is null or actor_name ilike '%' || $3 || '%') and ($4::text is null or result = $4) and ($5::timestamptz is null or at >= $5) and ($6::timestamptz is null or at <= $6) and ($7::bigint is null or id < $7) order by id desc limit $8`,
        [
          req.org.id,
          q.action ?? null,
          q.actor ?? null,
          q.result ?? null,
          q.from ?? null,
          q.to ?? null,
          q.before ?? null,
          q.limit,
          req.principal!.superadmin,
        ],
      );
      if (q.format === 'json') return rows;
      const cols = [
        'id',
        'at',
        'actor_type',
        'actor_name',
        'action',
        'resource_type',
        'resource_id',
        'resource_name',
        'result',
        'request_id',
        'ip',
        'detail',
        'hash',
      ];
      return reply
        .type('text/csv')
        .header('content-disposition', 'attachment; filename="walquor-audit.csv"')
        .send([cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n'));
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/audit/verify',
    tag: 'Audit',
    summary: 'Recompute the hash chain of the whole audit log',
    access: 'superadmin',
    rate: 6,
    handler: async () => verifyAuditChain(db),
  });

  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/export/:kind',
    tag: 'Export',
    summary: 'Export backup metadata, operations, recovery reports or configuration (never secrets)',
    access: 'export',
    params: z.object({
      org: z.string(),
      kind: z.enum(['backups', 'operations', 'reports', 'configuration']),
    }),
    handler: async (req, reply) => {
      const o = req.org.id;
      const k = req.params.kind;
      const data =
        k === 'backups'
          ? await db.all(
              "select id, instance_id, mode, type, parent_id, status, verification, verified_at, consistent_at, manifest, source_bytes, stored_bytes from backups where org_id = $1 and status <> 'deleted' order by started_at",
              [o],
            )
          : k === 'operations'
            ? await db.all(
                `select ${JOB} ${JFROM} where j.org_id = $1 and j.type not in ('inspect','probe-storage') order by j.created_at desc limit 20000`,
                [o],
              )
            : k === 'reports'
              ? await db.all(
                  'select id, instance_id, backup_id, kind, recovery, target, status, duration_seconds, report, created_at, finished_at from restores where org_id = $1 order by created_at desc limit 5000',
                  [o],
                )
              : {
                  storages: await db.all(
                    'select id, name, kind, config, site, min_free_bytes from storages where org_id = $1',
                    [o],
                  ),
                  groups: await db.all('select id, name, kind from groups where org_id = $1', [o]),
                  instances: await db.all(
                    'select id, name, host, port, dbname, username, sslmode, ssl_root_cert, protected, rpo_target_seconds, rto_target_seconds, checks, engine_config, system_identifier from instances where org_id = $1',
                    [o],
                  ),
                  policies: await db.all(
                    "select p.id, p.name, p.mode, p.enabled, p.spec, (select json_agg(json_build_object('storageId', storage_id, 'position', position, 'retention', retention)) from policy_destinations d where d.policy_id = p.id) as destinations, (select json_agg(json_build_object('instanceId', instance_id, 'groupId', group_id, 'databases', databases)) from policy_assignments a where a.policy_id = p.id) as assignments from policies p where org_id = $1",
                    [o],
                  ),
                  channels: await db.all(
                    'select id, name, kind, config, min_severity from channels where org_id = $1',
                    [o],
                  ),
                  recipients: await db.all(
                    'select name, kind, recipient, status from encryption_keys where org_id = $1',
                    [o],
                  ),
                };
      await audit(db, actorOf(req), { orgId: o, action: 'export', resourceType: 'export', resourceName: k });
      return reply
        .header(
          'content-disposition',
          `attachment; filename="walquor-${k}-${new Date().toISOString().slice(0, 10)}.json"`,
        )
        .type('application/json')
        .send(
          JSON.stringify(
            {
              format: `walquor-export-${k}`,
              exportedAt: new Date().toISOString(),
              organization: req.org.name,
              data,
            },
            null,
            2,
          ),
        );
    },
  });

  define({
    method: 'GET',
    url: '/api/v1/system',
    tag: 'System',
    summary: 'Installation-wide state',
    access: 'superadmin',
    handler: async () => ({
      version: VERSION,
      organizations: await db.all('select id, name, slug, created_at from organizations order by name'),
      metadataBackups: await db.all(
        'select b.id, b.object_key, b.bytes, b.status, b.error, b.created_at, s.name as storage from system_backups b join storages s on s.id = b.storage_id order by b.created_at desc limit 20',
      ),
      metadataBackup:
        (await db.one("select value from settings where key = 'metadata_backup'"))?.value ?? null,
      databaseBytes: (await db.one('select pg_database_size(current_database())::bigint as n'))!.n,
    }),
  });
  define({
    method: 'PUT',
    url: '/api/v1/system/metadata-backup',
    tag: 'System',
    summary: 'Configure daily encrypted backups of the metadata database',
    access: 'superadmin',
    body: z.object({ storageId: z.uuid().nullable(), keep: z.number().int().min(1).max(365).default(14) }),
    handler: async (req) => {
      if (req.body.storageId && !(await db.one('select 1 from storages where id = $1', [req.body.storageId])))
        throw notFound('Storage');
      await db.query(
        "insert into settings(key, value) values ('metadata_backup', $1) on conflict (key) do update set value = excluded.value, updated_at = now()",
        [JSON.stringify(req.body)],
      );
      await audit(db, actorOf(req), { orgId: null, action: 'system.metadata_backup', detail: req.body });
      return { ok: true };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/system/metadata-backup/run',
    tag: 'System',
    summary: 'Back up the metadata database now',
    access: 'superadmin',
    rate: 6,
    handler: async (req) => {
      const { backupMetadata } = await import('../../control/metadata-backup.ts');
      const r = await backupMetadata(s);
      await audit(db, actorOf(req), { orgId: null, action: 'system.metadata_backup.run', detail: r });
      return r;
    },
  });
}

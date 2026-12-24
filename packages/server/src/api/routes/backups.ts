import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { audit } from '../../control/audit.ts';
import { enqueueBackup } from '../../control/backups.ts';
import { storageDescriptors } from '../../control/context.ts';
import { identities } from '../../control/keys.ts';
import { createRestore } from '../../control/recovery.ts';
import { applyRetention, deleteBackup } from '../../control/retention.ts';
import type { Services } from '../../control/services.ts';
import { withIdentityFile } from '../../crypto/age.ts';
import { RecoverySpec, RestoreTarget, SqlCheckSchema } from '../../domain/spec.ts';
import { readStream } from '../../engine/pipeline.ts';
import { errorInfo, forbidden, invalid, notFound } from '../../lib/errors.ts';
import { log } from '../../lib/log.ts';
import { openStore } from '../../storage/index.ts';
import type { Define } from '../app.ts';
import { actorOf, permissionsOf } from '../principal.ts';

const org = z.object({ org: z.string() });
const orgId = z.object({ org: z.string(), id: z.uuid() });
const BACKUP = `b.id, b.instance_id, i.name as instance, b.policy_id, p.name as policy, b.job_id, b.mode, b.type, b.parent_id, b.status, b.verification, b.verified_at, b.server_version_num, b.timeline, b.start_lsn::text, b.stop_lsn::text, b.consistent_at, b.source_bytes, b.stored_bytes, b.hold, b.hold_reason, b.imported, b.error, b.started_at, b.finished_at,
  coalesce((select json_agg(json_build_object('storageId', c.storage_id, 'storage', s.name, 'site', s.site, 'status', c.status, 'verification', c.verification, 'verifiedAt', c.verified_at, 'bytes', c.bytes, 'detail', c.detail) order by s.name) from backup_copies c join storages s on s.id = c.storage_id where c.backup_id = b.id), '[]') as copies`;

export function backupRoutes(define: Define, s: Services) {
  const { db } = s;
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/backups',
    tag: 'Backups',
    summary: 'List backups',
    access: 'read',
    params: org,
    query: z.object({
      instance: z.uuid().optional(),
      status: z.enum(['running', 'available', 'failed', 'deleting', 'deleted', 'live']).default('live'),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      before: z.iso.datetime().optional(),
    }),
    handler: async (req) =>
      db.all(
        `select ${BACKUP} from backups b join instances i on i.id = b.instance_id left join policies p on p.id = b.policy_id where b.org_id = $1 and ($2::uuid is null or b.instance_id = $2) and (case when $3 = 'live' then b.status in ('running','available','failed') else b.status = $3 end) and ($5::timestamptz is null or b.started_at < $5) order by b.started_at desc limit $4`,
        [req.org.id, req.query.instance ?? null, req.query.status, req.query.limit, req.query.before ?? null],
      ),
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/backups/:id',
    tag: 'Backups',
    summary: 'Backup details, chain and manifest',
    access: 'read',
    params: orgId,
    handler: async (req) => {
      const b = await db.one(
        `select ${BACKUP}, b.manifest from backups b join instances i on i.id = b.instance_id left join policies p on p.id = b.policy_id where b.org_id = $1 and b.id = $2`,
        [req.org.id, req.params.id],
      );
      if (!b) throw notFound('Backup');
      return {
        ...b,
        chain: await db.all(
          'with recursive c as (select id, parent_id, type, consistent_at, status, verification, 0 as d from backups where id = $1 union all select b.id, b.parent_id, b.type, b.consistent_at, b.status, b.verification, c.d + 1 from backups b join c on b.id = c.parent_id) select * from c order by d desc',
          [b.id],
        ),
        dependents: await db.all(
          "select id, type, consistent_at from backups where parent_id = $1 and status = 'available'",
          [b.id],
        ),
        restores: await db.all(
          'select id, kind, status, duration_seconds, created_at, finished_at from restores where backup_id = $1 order by created_at desc limit 20',
          [b.id],
        ),
      };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/instances/:id/backups',
    tag: 'Backups',
    summary: 'Start a backup now',
    access: 'backup:run',
    params: orgId,
    body: z.object({
      policyId: z.uuid(),
      type: z.enum(['full', 'incr', 'diff']).default('full'),
      databases: z.array(z.string().min(1).max(63)).min(1).optional(),
    }),
    handler: async (req) => {
      const p = await db.one('select mode from policies where id = $1 and org_id = $2', [
        req.body.policyId,
        req.org.id,
      ]);
      if (!p) throw notFound('Policy');
      if (
        (p.mode === 'logical' && req.body.type !== 'full') ||
        (p.mode === 'physical' && req.body.type === 'diff')
      )
        throw invalid('unsupported_type', `${p.mode} policies do not support ${req.body.type} backups`);
      const i = await db.one('select name, decommissioned_at from instances where id = $1 and org_id = $2', [
        req.params.id,
        req.org.id,
      ]);
      if (!i) throw notFound('Instance');
      if (i.decommissioned_at) throw invalid('decommissioned', 'The instance is decommissioned');
      const jobId = await enqueueBackup(db, {
        orgId: req.org.id,
        instanceId: req.params.id,
        policyId: req.body.policyId,
        type: req.body.type,
        databases: req.body.databases,
        trigger: 'manual',
        requestedBy: req.principal!.name,
        correlationId: req.id,
      });
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'backup.request',
        resourceType: 'instance',
        resourceId: req.params.id,
        resourceName: i.name,
        detail: { type: req.body.type, jobId },
      });
      return { jobId };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/backups/:id/hold',
    tag: 'Backups',
    summary: 'Keep a backup regardless of retention, or release it',
    access: 'backup:delete',
    params: orgId,
    body: z.object({ hold: z.boolean(), reason: z.string().max(300).default('') }),
    handler: async (req) => {
      // One transaction: the change never happens without its audit entry.
      await db.tx(async (tx) => {
        const r = await tx.query(
          "update backups set hold = $3, hold_reason = nullif($4, '') where id = $1 and org_id = $2 and status = 'available'",
          [req.params.id, req.org.id, req.body.hold, req.body.hold ? req.body.reason : ''],
        );
        if (!r.rowCount) throw notFound('Available backup');
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: req.body.hold ? 'backup.hold' : 'backup.release',
          resourceType: 'backup',
          resourceId: req.params.id,
          detail: { reason: req.body.reason },
        });
      });
      return { ok: true };
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/backups/:id',
    tag: 'Backups',
    summary: 'Delete a backup from one storage or everywhere',
    access: 'backup:delete',
    params: orgId,
    query: z.object({ storage: z.uuid().optional() }),
    handler: async (req) => deleteBackup(db, req.org.id, req.params.id, actorOf(req), req.query.storage),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/instances/:id/retention',
    tag: 'Policies',
    summary: 'Apply the retention rules now',
    access: 'backup:delete',
    params: orgId,
    handler: async (req) => {
      if (
        !(await db.one('select 1 from instances where id = $1 and org_id = $2', [req.params.id, req.org.id]))
      )
        throw notFound('Instance');
      return applyRetention(db, req.params.id, actorOf(req));
    },
  });

  // ── Restore and verification ─────────────────────────────────────────────────
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/instances/:id/restores',
    tag: 'Recovery',
    summary:
      'Recover to a sandbox, a data directory, another database or a portable dump. The source is never modified',
    access: 'restore:run',
    params: orgId,
    rate: 60,
    body: z.object({
      backupId: z.uuid().nullable().default(null),
      storageId: z.uuid().nullable().default(null),
      recovery: RecoverySpec.default({ type: 'latest' }),
      target: RestoreTarget,
      checks: z.array(SqlCheckSchema).max(50).optional(),
    }),
    handler: async (req) => {
      const b = req.body;
      // Writing into a registered server or taking data out needs more than the right to run a test restore.
      const need =
        b.target.kind === 'database' || b.target.kind === 'directory'
          ? 'restore:write'
          : b.target.kind === 'artifact'
            ? 'backup:download'
            : null;
      if (need && !permissionsOf(req.org.role).includes(need))
        throw forbidden(`This restore target needs the permission "${need}"`);
      // A query can carry data into the report, so free SQL is as sensitive as a download.
      if (b.checks?.length && !permissionsOf(req.org.role).includes('backup:download'))
        throw forbidden(
          'Your own SQL checks need the permission "backup:download". The checks of the instance run anyway',
        );
      const r = await createRestore(db, {
        orgId: req.org.id,
        instanceId: req.params.id,
        kind: 'restore',
        backupId: b.backupId,
        storageId: b.storageId,
        recovery: b.recovery,
        target: b.target,
        checks: b.checks,
        requestedBy: req.principal!.name,
        trigger: 'manual',
        correlationId: req.id,
      });
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'restore.request',
        resourceType: 'instance',
        resourceId: req.params.id,
        detail: { restoreId: r.restoreId, recovery: b.recovery, target: b.target, backupId: b.backupId },
      });
      return r;
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/backups/:id/verify',
    tag: 'Recovery',
    summary: 'Prove a backup by restoring it in isolation',
    access: 'verify:run',
    params: orgId,
    body: z.object({ storageId: z.uuid().nullable().default(null) }).default({ storageId: null }),
    handler: async (req) => {
      const b = await db.one(
        "select b.instance_id, b.mode, (select c.storage_id from backup_copies c join storages s on s.id = c.storage_id where c.backup_id = b.id and c.status = 'available' order by (s.status = 'unavailable'), c.verified_at nulls first limit 1) as st from backups b where id = $1 and org_id = $2",
        [req.params.id, req.org.id],
      );
      if (!b) throw notFound('Backup');
      const r = await createRestore(db, {
        orgId: req.org.id,
        instanceId: b.instance_id,
        kind: 'verify',
        backupId: req.params.id,
        storageId: req.body.storageId ?? b.st,
        recovery: { type: b.mode === 'logical' ? 'immediate' : 'latest' },
        target: { kind: 'sandbox', keepMinutes: 0 },
        requestedBy: req.principal!.name,
        trigger: 'manual',
        correlationId: req.id,
      });
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'verify.request',
        resourceType: 'backup',
        resourceId: req.params.id,
        detail: { restoreId: r.restoreId },
      });
      return r;
    },
  });
  const RESTORE = `r.*, i.name as instance, b.type as backup_type, b.mode as backup_mode, b.consistent_at as backup_at, j.status as job_status, j.stage, j.progress, s.name as storage`;
  const RFROM =
    'from restores r join instances i on i.id = r.instance_id join backups b on b.id = r.backup_id left join jobs j on j.id = r.job_id left join storages s on s.id = r.storage_id';
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/restores',
    tag: 'Recovery',
    summary: 'List restores and verifications',
    access: 'read',
    params: org,
    query: z.object({
      instance: z.uuid().optional(),
      kind: z.enum(['restore', 'verify', 'drill']).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }),
    handler: async (req) =>
      db.all(
        `select ${RESTORE} ${RFROM} where r.org_id = $1 and ($2::uuid is null or r.instance_id = $2) and ($3::text is null or r.kind = $3) order by r.created_at desc limit $4`,
        [req.org.id, req.query.instance ?? null, req.query.kind ?? null, req.query.limit],
      ),
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/restores/:id',
    tag: 'Recovery',
    summary: 'Recovery report',
    access: 'read',
    params: orgId,
    handler: async (req) => {
      const r = await db.one(`select ${RESTORE} ${RFROM} where r.org_id = $1 and r.id = $2`, [
        req.org.id,
        req.params.id,
      ]);
      if (!r) throw notFound('Restore');
      return {
        ...r,
        sandbox:
          (await db.one(
            'select id, status, expires_at, endpoint, databases from sandboxes where restore_id = $1 order by created_at desc limit 1',
            [r.id],
          )) ?? null,
      };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/sandboxes/:id/stop',
    tag: 'Recovery',
    summary: 'Stop a recovery sandbox and delete its data',
    access: 'restore:run',
    params: orgId,
    handler: async (req) => {
      const r = await db.query(
        "update sandboxes set status = 'stopping' where id = $1 and org_id = $2 and status = 'running'",
        [req.params.id, req.org.id],
      );
      if (!r.rowCount) throw notFound('Running sandbox');
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'sandbox.stop',
        resourceType: 'sandbox',
        resourceId: req.params.id,
      });
      return { ok: true };
    },
  });

  // ── Downloads ────────────────────────────────────────────────────────────────
  async function download(
    req: any,
    reply: any,
    o: {
      storageIds: string[];
      artifact: any;
      file: string;
      decompress: boolean;
      raw: boolean;
      resource: string;
    },
  ) {
    const list = await storageDescriptors(s, db, o.storageIds, req.org.id);
    if (!list.length) throw notFound('Stored copy');
    const store = openStore(list[0]!, s.config.fsRoots);
    if (!(await store.head(o.artifact.key))) throw notFound('Stored object');
    await audit(db, actorOf(req), {
      orgId: req.org.id,
      action: 'backup.download',
      resourceType: 'backup',
      resourceId: o.resource,
      detail: { file: o.file, storage: list[0]!.name, encrypted: o.raw },
    });
    const headers = {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${o.file.replace(/[^\w.-]/g, '_')}"`,
      'x-walquor-sha256': o.raw ? o.artifact.sha256 : o.artifact.plainSha256,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    reply.hijack();
    const abort = new AbortController();
    reply.raw.on('close', () => abort.abort());
    try {
      if (o.raw) {
        const src = await store.get(o.artifact.key, { signal: abort.signal });
        reply.raw.writeHead(200, { ...headers, 'content-length': o.artifact.bytes });
        await pipeline(src, reply.raw);
        return;
      }
      await withIdentityFile(s.config.dataDir, await identities(db, s.box, req.org.id), (identityFile) =>
        readStream(
          {
            store,
            key: o.artifact.key,
            identityFile,
            decompress: o.decompress,
            expect: o.artifact,
            signal: abort.signal,
          },
          (plain, signal) => {
            reply.raw.writeHead(200, headers);
            return pipeline(plain, reply.raw, { signal });
          },
        ),
      );
    } catch (e) {
      // An aborted transfer must look broken to the client, never like a complete file.
      log.warn({ requestId: req.id, err: errorInfo(e).message }, 'Download was interrupted');
      reply.raw.destroy();
    }
  }
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/backups/:id/download',
    tag: 'Backups',
    summary:
      'Download an artifact, decrypted (default) or as stored (raw=true). The SHA-256 is sent in x-walquor-sha256',
    access: 'backup:download',
    params: orgId,
    rate: 30,
    query: z.object({
      artifact: z.string().max(80).default('base'),
      storage: z.uuid().optional(),
      raw: z.enum(['true', 'false']).default('false'),
    }),
    handler: async (req, reply) => {
      const b = await db.one(
        "select b.*, array(select c.storage_id from backup_copies c join storages s on s.id = c.storage_id where c.backup_id = b.id and c.status = 'available' and ($3::uuid is null or c.storage_id = $3) order by (s.status = 'unavailable')) as st from backups b where id = $1 and org_id = $2 and status = 'available'",
        [req.params.id, req.org.id, req.query.storage ?? null],
      );
      if (!b) throw notFound('Backup');
      if (b.mode === 'pgbackrest')
        throw invalid('managed_by_engine', 'pgBackRest repositories are read with pgBackRest');
      const name = req.query.artifact;
      const a = name.startsWith('db:')
        ? b.manifest.databases.find((d: any) => d.name === name.slice(3))?.artifact
        : b.manifest.artifacts?.[name];
      if (!a?.key) throw notFound('Artifact');
      const isDump = name.startsWith('db:');
      const raw = req.query.raw === 'true';
      const plainName = isDump
        ? `${name.slice(3)}.dump`
        : ({ base: 'base.tar', manifest: 'backup_manifest', globals: 'globals.sql' }[name] ?? name);
      return download(req, reply, {
        storageIds: b.st,
        artifact: a,
        file: raw ? a.key.split('/').pop() : plainName,
        decompress: !isDump,
        raw,
        resource: b.id,
      });
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/restores/:id/artifact',
    tag: 'Recovery',
    summary: 'Download the portable dump created by a restore',
    access: 'backup:download',
    params: orgId,
    rate: 30,
    handler: async (req, reply) => {
      const r = await db.one(
        "select id, report from restores where id = $1 and org_id = $2 and status = 'succeeded'",
        [req.params.id, req.org.id],
      );
      const a = r?.report?.artifact;
      if (!a) throw notFound('Artifact');
      return download(req, reply, {
        storageIds: [a.storageId],
        artifact: a,
        file: `${a.database}.dump`,
        decompress: false,
        raw: false,
        resource: r!.id,
      });
    },
  });
}

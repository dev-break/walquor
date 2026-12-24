import type { Queryable } from '../db/pool.ts';
import { PolicySpec } from '../domain/spec.ts';
import { JobError } from '../lib/errors.ts';
import type { PgTarget } from '../pg/connect.ts';
import type { StorageDescriptor } from '../storage/types.ts';
import type { ClaimedJob } from './jobs.ts';
import { activeRecipients, identities } from './keys.ts';
import { planRestore, type RestorePlan } from './recovery.ts';
import type { Services } from './services.ts';

/**
 * Builds what one job needs and nothing else. A backup job never receives a private
 * key, a restore job never receives credentials of the protected source (unless the
 * source is itself the explicitly chosen target).
 */
export interface InstanceContext {
  id: string;
  name: string;
  target: PgTarget;
  major: number;
  systemIdentifier: string | null;
  sizeBytes: number;
  inspection: any;
}
export async function storageDescriptors(
  s: Services,
  q: Queryable,
  ids: string[],
  orgId: string,
): Promise<StorageDescriptor[]> {
  // The organization is part of the query: an ID that reached the catalog by mistake or malice yields nothing.
  const rows = (await q.query('select * from storages where id = any($1) and org_id = $2', [ids, orgId]))
    .rows;
  return ids
    .map((id) => rows.find((r) => r.id === id))
    .filter(Boolean)
    .map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      config: r.config,
      secret: r.secret_enc ? s.box.openJson(r.secret_enc, `storage:${r.id}`) : null,
    }));
}
export async function instanceContext(s: Services, q: Queryable, id: string): Promise<InstanceContext> {
  const i = (await q.query('select * from instances where id = $1', [id])).rows[0];
  if (!i) throw new JobError('instance_missing', 'The instance no longer exists', { retryable: false });
  const { password } = s.box.openJson<{ password: string }>(i.secret_enc, `instance:${i.id}`);
  return {
    id: i.id,
    name: i.name,
    major: Math.floor((i.server_version_num ?? 0) / 10000),
    systemIdentifier: i.system_identifier,
    sizeBytes: i.size_bytes ?? 0,
    inspection: i.inspection,
    target: {
      host: i.host,
      port: i.port,
      user: i.username,
      password,
      dbname: i.dbname,
      sslmode: i.sslmode,
      sslRootCert: i.ssl_root_cert,
    },
  };
}
export async function pgbackrestContext(s: Services, q: Queryable, instanceId: string) {
  const i = (
    await q.query(
      'select id, engine_config, engine_secret_enc, dbname, username, port from instances where id = $1',
      [instanceId],
    )
  ).rows[0];
  if (!i?.engine_config?.stanza || !i.engine_secret_enc)
    throw new JobError('pgbackrest_not_configured', 'pgBackRest is not configured for this instance', {
      retryable: false,
    });
  return { config: i.engine_config, secret: s.box.openJson<any>(i.engine_secret_enc, `engine:${i.id}`) };
}
const destinations = async (q: Queryable, policyId: string): Promise<string[]> =>
  (
    await q.query('select storage_id from policy_destinations where policy_id = $1 order by position', [
      policyId,
    ])
  ).rows.map((r) => r.storage_id);

export type JobContext = Awaited<ReturnType<typeof buildContext>>;

export async function buildContext(s: Services, q: Queryable, job: ClaimedJob) {
  switch (job.type) {
    case 'inspect':
    case 'release-slot':
      return {
        kind: job.type,
        instance: await instanceContext(s, q, job.instance_id!),
        slot: job.payload.slot as string | undefined,
      } as const;
    case 'probe-storage':
    case 'import':
      return {
        kind: job.type,
        storage: (await storageDescriptors(s, q, [job.payload.storageId], job.org_id))[0]!,
        identities: job.type === 'import' ? await identities(q, s.box, job.org_id) : [],
      } as const;
    case 'backup': {
      const policy = (await q.query('select * from policies where id = $1', [job.policy_id])).rows[0];
      if (!policy)
        throw new JobError('policy_missing', 'The backup policy no longer exists', { retryable: false });
      const spec = PolicySpec.parse(policy.spec);
      const type = job.payload.type as 'full' | 'incr' | 'diff';
      let parent: { id: string; manifest: string } | null = null;
      if (policy.mode === 'physical' && type === 'incr') {
        const p = (
          await q.query(
            `select b.id, m.data from backups b join backup_manifests m on m.backup_id = b.id where b.instance_id = $1 and b.mode = 'physical' and b.status = 'available' and b.policy_id = $2
               and exists (select 1 from backup_copies c where c.backup_id = b.id and c.status = 'available')
             order by b.consistent_at desc limit 1`,
            [job.instance_id, policy.id],
          )
        ).rows[0];
        if (p) parent = { id: p.id, manifest: (p.data as Buffer).toString('base64') };
      }
      const databases = (
        await q.query(
          `select a.databases from policy_assignments a left join group_members g on g.group_id = a.group_id
           where a.policy_id = $1 and (a.instance_id = $2 or g.instance_id = $2) order by a.instance_id nulls last limit 1`,
          [policy.id, job.instance_id],
        )
      ).rows[0]?.databases as string[] | null | undefined;
      return {
        kind: 'backup',
        mode: policy.mode as 'logical' | 'physical' | 'pgbackrest',
        type,
        spec,
        parent,
        databases: (job.payload.databases as string[] | undefined) ?? databases ?? null,
        instance: await instanceContext(s, q, job.instance_id!),
        storages: await storageDescriptors(s, q, await destinations(q, policy.id), job.org_id),
        recipients: await activeRecipients(q, job.org_id),
        pgbackrest: policy.mode === 'pgbackrest' ? await pgbackrestContext(s, q, job.instance_id!) : null,
      } as const;
    }
    case 'verify':
    case 'restore': {
      const r = (await q.query('select * from restores where id = $1', [job.payload.restoreId])).rows[0];
      const plan: RestorePlan = await planRestore(q, r.backup_id, r.recovery, r.storage_id);
      const ids = new Set<string>();
      for (const c of plan.physical?.chain ?? []) for (const x of c.storages) ids.add(x);
      for (const w of plan.physical?.wal ?? []) for (const x of w.sources) ids.add(x.storageId);
      for (const x of plan.logical?.storages ?? []) ids.add(x);
      const b = (
        await q.query(
          'select b.*, i.checks as instance_checks, i.name as instance_name from backups b join instances i on i.id = b.instance_id where b.id = $1',
          [r.backup_id],
        )
      ).rows[0];
      if (plan.mode === 'pgbackrest')
        for (const x of (
          await q.query(
            "select storage_id from backup_copies where backup_id = $1 and status = 'available' and ($2::uuid is null or storage_id = $2)",
            [b.id, r.storage_id],
          )
        ).rows)
          ids.add(x.storage_id);
      if (!ids.size)
        throw new JobError('no_copy', 'No storage holds a usable copy of this backup', { retryable: false });
      const spec = b.policy_id
        ? PolicySpec.safeParse(
            (await q.query('select spec from policies where id = $1', [b.policy_id])).rows[0]?.spec,
          ).data
        : null;
      return {
        kind: job.type,
        plan,
        restore: { id: r.id, target: r.target, recovery: r.recovery, storageId: r.storage_id, kind: r.kind },
        backup: {
          id: b.id,
          instanceId: b.instance_id,
          instanceName: b.instance_name,
          databases: b.manifest.databases ?? [],
          systemIdentifier: b.system_identifier,
          consistentAt: b.consistent_at,
        },
        checks: (job.payload.checks ?? b.instance_checks ?? []) as any[],
        jobs: spec?.parallelJobs ?? 2,
        storages: await storageDescriptors(s, q, [...ids], job.org_id),
        identities: await identities(q, s.box, job.org_id),
        recipients: r.target.kind === 'artifact' ? await activeRecipients(q, job.org_id) : [],
        destination: r.target.kind === 'database' ? await instanceContext(s, q, r.target.instanceId) : null,
        pgbackrest: plan.mode === 'pgbackrest' ? await pgbackrestContext(s, q, b.instance_id) : null,
      } as const;
    }
    case 'replicate': {
      const b = (await q.query('select * from backups where id = $1', [job.payload.backupId])).rows[0];
      const sources = (
        await q.query(
          "select c.storage_id from backup_copies c join storages s on s.id = c.storage_id where c.backup_id = $1 and c.status = 'available' and c.storage_id <> $2 order by (s.status = 'unavailable')",
          [b.id, job.payload.storageId],
        )
      ).rows.map((r) => r.storage_id);
      if (!sources.length)
        throw new JobError('no_copy', 'No intact copy of this backup is left to replicate from', {
          retryable: false,
        });
      return {
        kind: 'replicate',
        backupId: b.id as string,
        manifest: b.manifest,
        sources: await storageDescriptors(s, q, sources, job.org_id),
        destination: (await storageDescriptors(s, q, [job.payload.storageId], job.org_id))[0]!,
      } as const;
    }
    case 'replicate-wal': {
      const items = (
        await q.query(
          `select w.id, c.object_key as key, c.storage_id as source, c.bytes from wal_objects w join lateral (
             select * from wal_copies c where c.wal_id = w.id and c.status = 'available' and c.storage_id <> $2 limit 1) c on true
           where w.instance_id = $1 and w.kind <> 'partial' and (w.kind = 'history' or w.segno >= coalesce((select f.segno from wal_floors f where f.instance_id = w.instance_id and f.storage_id = $2), 0)) and not exists (select 1 from deletions x join wal_copies y on y.object_key = x.object_key where y.wal_id = w.id and x.storage_id = $2 and x.finished_at is null) and not exists (select 1 from wal_copies x where x.wal_id = w.id and x.storage_id = $2 and x.status = 'available')
           order by w.id limit 400`,
          [job.instance_id, job.payload.storageId],
        )
      ).rows as { id: number; key: string; source: string; bytes: number }[];
      return {
        kind: 'replicate-wal',
        items,
        sources: await storageDescriptors(s, q, [...new Set(items.map((i) => i.source))], job.org_id),
        destination: (await storageDescriptors(s, q, [job.payload.storageId], job.org_id))[0]!,
      } as const;
    }
    case 'cleanup':
      return {
        kind: 'cleanup',
        // Only storages that really have something to delete for this instance.
        storages: await storageDescriptors(
          s,
          q,
          (
            await q.query(
              'select distinct storage_id from deletions where instance_id = $1 and finished_at is null',
              [job.instance_id],
            )
          ).rows.map((r) => r.storage_id),
          job.org_id,
        ),
      } as const;
  }
}

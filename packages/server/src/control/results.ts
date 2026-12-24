import type { Tx } from '../db/pool.ts';
import { forbidden } from '../lib/errors.ts';
import { formatDuration } from '../lib/util.ts';
import { instancePrefix } from '../storage/layout.ts';
import { raise, resolve } from './alerts.ts';
import type { ClaimedJob } from './jobs.ts';
import type { Services } from './services.ts';

const instanceName = async (tx: Tx, id: string | null) =>
  (id ? (await tx.query('select name from instances where id = $1', [id])).rows[0]?.name : null) ??
  'unknown instance';

/** Applies the outcome of a job. Runs in the same fenced transaction that marks the job finished. */
export async function onSuccess(s: Services, tx: Tx, j: ClaimedJob, r: any) {
  switch (j.type) {
    case 'inspect': {
      const i = r.inspection;
      const prev = (
        await tx.query('select system_identifier, name from instances where id = $1', [j.instance_id])
      ).rows[0];
      const changed =
        prev.system_identifier && i.systemIdentifier && prev.system_identifier !== i.systemIdentifier;
      await tx.query(
        `update instances set status = 'online', last_error = null, last_seen_at = now(), last_checked_at = now(), server_version_num = $2, system_identifier = coalesce(system_identifier, $3), size_bytes = $4, inspection = $5 where id = $1`,
        [j.instance_id, i.versionNum, i.systemIdentifier, i.totalBytes, JSON.stringify(i)],
      );
      await resolve(tx, j.org_id, `unreachable:${j.instance_id}`);
      if (changed)
        await raise(tx, {
          orgId: j.org_id,
          key: `sysid:${j.instance_id}`,
          type: 'system_changed',
          severity: 'critical',
          title: `${prev.name} is a different cluster`,
          message: `The PostgreSQL system identifier changed from ${prev.system_identifier} to ${i.systemIdentifier}. Backups of the two clusters must not be mixed; register the new cluster as a new instance.`,
          resource: { instanceId: j.instance_id },
        });
      else await resolve(tx, j.org_id, `sysid:${j.instance_id}`);
      return;
    }
    case 'probe-storage': {
      await tx.query(
        `update storages set recovered_at = case when status = 'unavailable' then now() else recovered_at end, status = 'healthy', last_error = null, last_checked_at = now(), capabilities = $2, free_bytes = $3 where id = $1`,
        [j.payload.storageId, JSON.stringify(r.capabilities), r.capabilities.freeBytes],
      );
      await resolve(tx, j.org_id, `storage:${j.payload.storageId}`);
      // The storage works again: copies that were backing off need not wait any longer.
      await tx.query(
        "update jobs set run_at = now() where status = 'queued' and run_at > now() and type in ('replicate','replicate-wal') and payload->>'storageId' = $1",
        [j.payload.storageId],
      );
      return;
    }
    case 'backup': {
      await resolve(tx, j.org_id, `backup-failed:${j.instance_id}`);
      return;
    }
    case 'replicate': {
      await tx.query(
        `insert into backup_copies(backup_id, storage_id, status, bytes) values ($1,$2,'available',$3)
        on conflict (backup_id, storage_id) do update set status = 'available', bytes = excluded.bytes, verification = 'unverified', verified_at = null, detail = null, updated_at = now()`,
        [j.payload.backupId, j.payload.storageId, r.bytes],
      );
      await resolve(tx, j.org_id, `corrupt:${j.payload.backupId}:${j.payload.storageId}`);
      // The damaged copy was the reason for the failed verification. It is replaced now, so the backup is unproven, not broken.
      const healed = await tx.query(
        "update backups b set verification = 'unverified' where id = $1 and verification = 'failed' and not exists (select 1 from backup_copies c where c.backup_id = b.id and c.status = 'available' and c.verification = 'failed') returning id",
        [j.payload.backupId],
      );
      if (healed.rowCount) await resolve(tx, j.org_id, `verify-failed:${j.instance_id}`);
      await resolve(tx, j.org_id, `replicate-failed:${j.instance_id}:${j.payload.storageId}`);
      return;
    }
    case 'replicate-wal': {
      for (const c of r.copied as { id: number; key: string; bytes: number }[])
        await tx.query(
          `insert into wal_copies(wal_id, storage_id, object_key, bytes) select id, $2, $3, $4 from wal_objects where id = $1 and instance_id = $5
          on conflict (wal_id, storage_id) do update set status = 'available', object_key = excluded.object_key, bytes = excluded.bytes, stored_at = now()`,
          [c.id, j.payload.storageId, c.key, c.bytes, j.instance_id],
        );
      await resolve(tx, j.org_id, `corrupt-wal:${j.instance_id}:${j.payload.storageId}`);
      await resolve(tx, j.org_id, `replicate-failed:${j.instance_id}:${j.payload.storageId}`);
      return;
    }
    case 'restore':
    case 'verify': {
      const report = r.report;
      if (report.artifact) {
        const a = report.artifact;
        const inOrg = await tx.query('select 1 from storages where id = $1 and org_id = $2', [
          a.storageId,
          j.org_id,
        ]);
        const prefix = `${instancePrefix(j.instance_id!)}exports/${j.payload.restoreId}-`;
        if (!inOrg.rowCount || typeof a.key !== 'string' || !a.key.startsWith(prefix) || a.key.includes('..'))
          throw forbidden('The exported file is not at its expected location');
      }
      const ok = report.ok as boolean;
      await tx.query(
        `update restores set status = $2, report = $3, duration_seconds = $4, finished_at = now() where id = $1`,
        [
          j.payload.restoreId,
          ok ? 'succeeded' : 'failed',
          JSON.stringify(report),
          report.timings.totalSeconds,
        ],
      );
      if (j.type === 'verify') await applyVerification(tx, j, ok, report);
      const inst = (
        await tx.query('select name, rto_target_seconds as rto from instances where id = $1', [j.instance_id])
      ).rows[0];
      const key = `rto:${j.instance_id}`;
      if (ok && report.timings.totalSeconds > inst.rto)
        await raise(tx, {
          orgId: j.org_id,
          key,
          type: 'rto_breach',
          severity: 'warning',
          title: `RTO exceeded for ${inst.name}`,
          message: `The last measured recovery took ${formatDuration(report.timings.totalSeconds)}; the target is ${formatDuration(inst.rto)}.`,
          resource: { instanceId: j.instance_id },
        });
      else if (ok) await resolve(tx, j.org_id, key);
      return;
    }
    case 'cleanup':
      await finalizeDeletions(tx, j.instance_id!);
      return;
    case 'release-slot':
      await tx.query(
        "update wal_streams set slot_wal_status = 'released', slot_retained_bytes = 0 where instance_id = $1",
        [j.instance_id],
      );
      return;
    case 'import':
      return;
  }
  void s;
}

async function applyVerification(tx: Tx, j: ClaimedJob, ok: boolean, report: any) {
  const id = j.payload.backupId;
  const storages: string[] = report.storages ?? [];
  const v = ok ? 'verified' : 'failed';
  // The result belongs to the exact copies that were read, including the parents of an incremental backup.
  for (const b of (report.chain ?? [id]) as string[])
    await tx.query(
      "update backup_copies set verification = $3, verified_at = case when $3 = 'verified' then now() else verified_at end, updated_at = now() where backup_id = $1 and storage_id = any($2) and ($3 = 'verified' or $1 = $4)",
      [b, storages, v, id],
    );
  await tx.query(
    "update backups set verification = case when $2 then 'verified' when exists (select 1 from backup_copies where backup_id = $1 and verification = 'verified' and status = 'available') then 'verified' else 'failed' end, verified_at = case when $2 then now() else verified_at end where id = $1",
    [id, ok],
  );
  const key = `verify-failed:${j.instance_id}`;
  if (ok) await resolve(tx, j.org_id, key);
  else {
    const failed = (report.checks ?? []).filter((c: any) => !c.passed).map((c: any) => c.name);
    await raise(tx, {
      orgId: j.org_id,
      key,
      type: 'verification_failed',
      severity: 'critical',
      title: `Recovery check failed for ${await instanceName(tx, j.instance_id)}`,
      message: `The test restore finished but these checks failed: ${failed.join(', ') || report.failure || 'see report'}.`,
      resource: { instanceId: j.instance_id, backupId: id },
    });
  }
}

export async function onFailure(
  _s: Services,
  tx: Tx,
  j: ClaimedJob,
  p: { code: string; message: string; cancelled?: boolean; hint?: string },
  willRetry: boolean,
) {
  const name = await instanceName(tx, j.instance_id);
  const more = willRetry ? ` Attempt ${j.attempt} of ${j.max_attempts}; it will be retried.` : '';
  switch (j.type) {
    case 'inspect':
      await tx.query(
        "update instances set status = 'unreachable', last_error = $2, last_checked_at = now() where id = $1",
        [j.instance_id, p.message],
      );
      if (!willRetry)
        await raise(tx, {
          orgId: j.org_id,
          key: `unreachable:${j.instance_id}`,
          type: 'instance_unreachable',
          severity: 'critical',
          title: `${name} is unreachable`,
          message: p.message,
          resource: { instanceId: j.instance_id },
        });
      return;
    case 'probe-storage': {
      const st = (
        await tx.query(
          "update storages set status = 'unavailable', last_error = $2, last_checked_at = now() where id = $1 returning name",
          [j.payload.storageId, p.message],
        )
      ).rows[0];
      if (!willRetry)
        await raise(tx, {
          orgId: j.org_id,
          key: `storage:${j.payload.storageId}`,
          type: 'storage_unavailable',
          severity: 'critical',
          title: `Storage ${st?.name} is unavailable`,
          message: p.message,
          resource: { storageId: j.payload.storageId },
        });
      return;
    }
    case 'backup': {
      const rows = (
        await tx.query(
          "update backups set status = 'failed', error = $2, finished_at = now() where job_id = $1 and status = 'running' returning id, org_id, instance_id",
          [j.id, p.message],
        )
      ).rows;
      // Whatever the attempt already uploaded is garbage; its names are derived from the backup id.
      for (const b of rows)
        await tx.query(
          `insert into deletions(org_id, instance_id, storage_id, backup_id, object_key, requested_by) select $2, $3, storage_id, backup_id, 'prefix:' || backup_id, 'failed backup' from backup_copies where backup_id = $1`,
          [b.id, b.org_id, b.instance_id],
        );
      if (p.cancelled || p.code === 'worker_shutdown') return;
      // Alert on the first failure: waiting for all retries could take longer than the RPO.
      await raise(tx, {
        orgId: j.org_id,
        key: `backup-failed:${j.instance_id}`,
        type: 'backup_failed',
        severity: 'critical',
        title: `Backup failed for ${name}`,
        message: `${p.message}${p.hint ? ` ${p.hint}` : ''}${more}`,
        resource: { instanceId: j.instance_id, jobId: j.id },
      });
      return;
    }
    case 'restore':
    case 'verify':
      if (willRetry) {
        await tx.query("update restores set status = 'queued' where id = $1", [j.payload.restoreId]);
        return;
      }
      await tx.query(
        'update restores set status = $2, report = coalesce(report, $3), finished_at = now() where id = $1',
        [
          j.payload.restoreId,
          p.cancelled ? 'cancelled' : 'failed',
          JSON.stringify({ ok: false, failure: p.message, code: p.code }),
        ],
      );
      if (j.type === 'verify' && !p.cancelled) {
        if (
          [
            'integrity_error',
            'manifest_mismatch',
            'recovery_failed',
            'object_missing',
            'pg_restore_failed',
            'pg_combinebackup_failed',
            'no_copy',
            'wrong_key',
            'wal_missing',
          ].includes(p.code)
        ) {
          await tx.query(
            "update backups set verification = case when exists (select 1 from backup_copies where backup_id = $1 and verification = 'verified' and status = 'available') then 'verified' else 'failed' end where id = $1",
            [j.payload.backupId],
          );
          await tx.query(
            "update backup_copies set verification = 'failed', detail = $2, updated_at = now() where backup_id = $1 and storage_id = (select storage_id from restores where id = $3)",
            [j.payload.backupId, p.message, j.payload.restoreId],
          );
        }
        await raise(tx, {
          orgId: j.org_id,
          key: `verify-failed:${j.instance_id}`,
          type: 'verification_failed',
          severity: 'critical',
          title: `Recovery check failed for ${name}`,
          message: p.message,
          resource: { instanceId: j.instance_id, backupId: j.payload.backupId },
        });
      }
      return;
    case 'replicate':
    case 'replicate-wal':
      if (!willRetry && !p.cancelled)
        await raise(tx, {
          orgId: j.org_id,
          key: `replicate-failed:${j.instance_id}:${j.payload.storageId}`,
          type: 'replication_failed',
          severity: 'warning',
          title: `Copying backups of ${name} failed`,
          message: p.message,
          resource: { instanceId: j.instance_id, storageId: j.payload.storageId },
        });
      return;
    case 'cleanup':
      await finalizeDeletions(tx, j.instance_id!);
      return;
  }
}

/** Marks copies and backups deleted once all their objects were handled, and records what storage kept. */
export async function finalizeDeletions(tx: Tx, instanceId: string) {
  await tx.query(
    `update backup_copies c set updated_at = now(), status = case when d.locked > 0 then 'retained' else 'deleted' end,
       detail = case when d.locked > 0 then d.locked || ' object(s) are protected by Object Lock and still exist' when d.markers > 0 then d.markers || ' object(s) have older versions that still exist in the versioned bucket' else null end
     from (select backup_id, storage_id, count(*) filter (where finished_at is null or outcome = 'error') as open, count(*) filter (where outcome = 'locked') as locked, count(*) filter (where outcome = 'marker') as markers
           from deletions where instance_id = $1 and backup_id is not null group by 1,2) d
     where c.backup_id = d.backup_id and c.storage_id = d.storage_id and d.open = 0 and c.status in ('deleting','writing')`,
    [instanceId],
  );
  await tx.query(
    `update backups b set status = 'deleted', deleted_at = now() where instance_id = $1 and status = 'deleting' and not exists (select 1 from backup_copies c where c.backup_id = b.id and c.status not in ('deleted','retained','missing'))`,
    [instanceId],
  );
  await tx.query(
    "delete from backup_manifests m using backups b where b.id = m.backup_id and b.status = 'deleted' and b.instance_id = $1",
    [instanceId],
  );
}

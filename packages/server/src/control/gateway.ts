import { zstdCompressSync } from 'node:zlib';
import { hashToken } from '../crypto/secrets.ts';
import type { Queryable, Tx } from '../db/pool.ts';
import { advisoryLock } from '../db/pool.ts';
import { PolicySpec } from '../domain/spec.ts';
import type { WalRecord, WalSample } from '../engine/walreceiver.ts';
import { AppError, errorInfo, FenceError, forbidden } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { formatLsn, parseLsn, segmentStart } from '../lib/lsn.ts';
import { randomToken, uuid } from '../lib/util.ts';
import { backupPrefix, walPrefix } from '../storage/layout.ts';
import { raise } from './alerts.ts';
import { audit, SYSTEM } from './audit.ts';
import { buildContext, instanceContext, type JobContext, storageDescriptors } from './context.ts';
import { addEvent, type ClaimedJob, claim, fenced, renew } from './jobs.ts';
import { activeRecipients } from './keys.ts';
import { onFailure, onSuccess } from './results.ts';
import { DELETABLE } from './retention.ts';
import type { Services } from './services.ts';

export interface WorkerIdentity {
  id: string;
  poolId: string;
  name: string;
}
export interface JobLease {
  id: string;
  fence: number;
}
export interface BackupCommit extends JobLease {
  backupId: string;
  storageId: string;
  manifest: any;
  sourceBytes: number;
  storedBytes: number;
  pgManifest?: string; // base64, plain JSON
}

/**
 * Everything a worker can do. Embedded workers call this class directly; remote
 * workers reach the same methods over HTTPS after token authentication. Each method
 * checks that the job or stream is leased to the calling worker.
 */
export class Gateway {
  readonly #s: Services;
  readonly #lease: number;
  constructor(s: Services) {
    this.#s = s;
    this.#lease = s.config.leaseSeconds;
  }

  /** Exchanges a one-time enrollment token for a worker credential. */
  async enroll(p: { token: string; name: string; version: string; capabilities: object }) {
    const token = randomToken('wqw');
    const w = await this.#s.db.tx(async (tx) => {
      const e = (
        await tx.query(
          'update worker_enrollments set uses = uses + 1 where token_hash = $1 and expires_at > now() and uses < max_uses returning pool_id, created_at',
          [hashToken(p.token)],
        )
      ).rows[0];
      if (!e)
        throw new AppError(
          'invalid_enrollment',
          'The enrollment token is invalid, expired or already used',
          401,
        );
      const pool = (await tx.query('select org_id, name from worker_pools where id = $1', [e.pool_id]))
        .rows[0];
      const r = await tx.query(
        `insert into workers(pool_id, name, token_hash, version, capabilities, last_seen_at) values ($1,$2,$3,$4,$5,now())
         on conflict (pool_id, name) do update set token_hash = excluded.token_hash, version = excluded.version, capabilities = excluded.capabilities, last_seen_at = now(), revoked_at = null
           -- A revoked name comes back only with a token that was created after the revocation.
           where workers.revoked_at < $6 or (workers.revoked_at is null and workers.last_seen_at < now() - interval '2 minutes') returning id`,
        [e.pool_id, p.name, hashToken(token), p.version, p.capabilities, e.created_at],
      );
      if (!r.rowCount)
        throw new AppError(
          'worker_name_taken',
          `A worker named ${p.name} is already active in this pool`,
          409,
        );
      await audit(
        tx,
        { type: 'worker', id: r.rows[0].id, name: p.name },
        {
          orgId: pool.org_id,
          action: 'worker.enroll',
          resourceType: 'worker',
          resourceId: r.rows[0].id,
          resourceName: p.name,
          detail: { pool: pool.name },
        },
      );
      return { id: r.rows[0].id as string, poolId: e.pool_id as string };
    });
    return { ...w, token };
  }
  async registerEmbedded(p: {
    name: string;
    version: string;
    capabilities: object;
  }): Promise<WorkerIdentity> {
    const r = await this.#s.db.one(
      `insert into workers(pool_id, name, embedded, version, capabilities, last_seen_at) select id, $1, true, $2, $3, now() from worker_pools where org_id is null and name = 'default'
       on conflict (pool_id, name) do update set version = excluded.version, capabilities = excluded.capabilities, last_seen_at = now(), revoked_at = null, embedded = true returning id, pool_id`,
      [p.name, p.version, p.capabilities],
    );
    return { id: r!.id, poolId: r!.pool_id, name: p.name };
  }

  async heartbeat(w: WorkerIdentity, p: { stats: object; capabilities?: object }) {
    const r = await this.#s.db.one(
      'update workers set last_seen_at = now(), stats = $2, capabilities = coalesce($3, capabilities) where id = $1 and revoked_at is null returning draining',
      [w.id, p.stats, p.capabilities ?? null],
    );
    if (!r) throw forbidden('This worker was revoked');
    const stop = await this.#s.db.all(
      "select id from sandboxes where worker_id = $1 and (status = 'stopping' or (status = 'running' and expires_at < now()))",
      [w.id],
    );
    return {
      draining: r.draining as boolean,
      leaseSeconds: this.#lease,
      stopSandboxes: stop.map((x) => x.id as string),
    };
  }
  async sandboxStopped(w: WorkerIdentity, p: { id: string }) {
    await this.#s.db.query("update sandboxes set status = 'stopped' where id = $1 and worker_id = $2", [
      p.id,
      w.id,
    ]);
    return {};
  }
  /** After a restart no sandbox process of this worker survived. */
  async sandboxesLost(w: WorkerIdentity) {
    await this.#s.db.query(
      "update sandboxes set status = 'stopped' where worker_id = $1 and status <> 'stopped'",
      [w.id],
    );
    return {};
  }

  async claimJob(
    w: WorkerIdentity,
    p: { lane: 'heavy' | 'light' },
  ): Promise<{ job: ClaimedJob; context: JobContext } | null> {
    const live = await this.#s.db.one('select draining from workers where id = $1 and revoked_at is null', [
      w.id,
    ]);
    if (!live) throw forbidden('This worker was revoked');
    if (live.draining) return null;
    const job = await claim(this.#s.db, w, this.#lease, p.lane);
    if (!job) return null;
    try {
      const context = await buildContext(this.#s, this.#s.db, job);
      if (job.payload.restoreId)
        await this.#s.db.query("update restores set status = 'running' where id = $1", [
          job.payload.restoreId,
        ]);
      await addEvent(
        this.#s.db,
        job.id,
        job.attempt,
        'info',
        'starting',
        `Attempt ${job.attempt} of ${job.max_attempts} started on worker ${w.name}`,
      );
      return { job, context };
    } catch (e) {
      const i = errorInfo(e);
      await this.failJob(w, { id: job.id, fence: job.fence, ...i });
      return null;
    }
  }
  async renewJob(w: WorkerIdentity, p: JobLease & { stage?: string; progress?: object }) {
    return { ...(await renew(this.#s.db, p.id, p.fence, w.id, this.#lease, p)), leaseSeconds: this.#lease };
  }
  async jobEvents(
    w: WorkerIdentity,
    p: JobLease & { events: { level: string; stage: string; message: string }[] },
  ) {
    await this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      for (const e of p.events.slice(0, 200))
        await addEvent(
          tx,
          j.id,
          j.attempt,
          ['info', 'warn', 'error'].includes(e.level) ? e.level : 'info',
          e.stage,
          e.message,
        );
    });
    return {};
  }

  /** Allocates an id for one attempt. A retry gets a new id, so attempts never share object names. */
  async startBackup(
    w: WorkerIdentity,
    p: JobLease & { type: 'full' | 'incr' | 'diff'; parentId: string | null; storageId: string },
  ) {
    return this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      requireType(j, 'backup');
      await requireDestinations(tx, j.policy_id, [p.storageId]);
      await advisoryLock(tx, 'instance', j.instance_id!);
      if (p.parentId) {
        const ok = await tx.query(
          "select 1 from backups where id = $1 and instance_id = $2 and status = 'available'",
          [p.parentId, j.instance_id],
        );
        if (!ok.rowCount)
          throw new AppError('parent_gone', 'The parent backup was removed; take a full backup', 409);
        await tx.query('insert into backup_pins(backup_id, job_id) values ($1,$2) on conflict do nothing', [
          p.parentId,
          j.id,
        ]);
      }
      const id = uuid();
      const mode = (await tx.query('select mode from policies where id = $1', [j.policy_id])).rows[0].mode;
      await tx.query(
        'insert into backups(id, org_id, instance_id, policy_id, job_id, mode, type, parent_id) values ($1,$2,$3,$4,$5,$6,$7,$8)',
        [id, j.org_id, j.instance_id, j.policy_id, j.id, mode, p.type, p.parentId],
      );
      if (mode !== 'pgbackrest')
        await tx.query("insert into backup_copies(backup_id, storage_id, status) values ($1,$2,'writing')", [
          id,
          p.storageId,
        ]);
      return { backupId: id };
    });
  }
  async commitBackup(w: WorkerIdentity, p: BackupCommit) {
    await this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      requireType(j, 'backup');
      const own = await tx.query('select 1 from backups where id = $1 and job_id = $2 and instance_id = $3', [
        p.backupId,
        j.id,
        j.instance_id,
      ]);
      if (!own.rowCount) throw forbidden('This backup does not belong to the job');
      await requireDestinations(tx, j.policy_id, [
        p.storageId,
        ...(p.manifest.mode === 'pgbackrest' ? p.manifest.pgbackrest.storageIds : []),
      ]);
      requireOwnObjects(p.manifest, j.instance_id!, p.backupId);
      await registerBackup(tx, p, j.org_id, false);
      if (p.pgManifest)
        await tx.query('insert into backup_manifests(backup_id, data) values ($1,$2)', [
          p.backupId,
          zstdCompressSync(Buffer.from(p.pgManifest, 'base64')),
        ]);
      await tx.query(
        'update backup_copies set status = $3, bytes = $4, updated_at = now() where backup_id = $1 and storage_id = $2',
        [p.backupId, p.storageId, 'available', p.storedBytes],
      );
      if (p.manifest.mode === 'pgbackrest')
        await tx.query(
          "insert into backup_copies(backup_id, storage_id, status, bytes) select $1, unnest($2::uuid[]), 'available', $3 on conflict (backup_id, storage_id) do update set status = 'available'",
          [p.backupId, p.manifest.pgbackrest.storageIds, p.storedBytes],
        );
    });
    return {};
  }
  async reportCorrupt(
    w: WorkerIdentity,
    p: JobLease & { backupId?: string; walSha?: string; walKey?: string; storageId: string; message: string },
  ) {
    await this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      const st = (
        await tx.query('select name from storages where id = $1 and org_id = $2', [p.storageId, j.org_id])
      ).rows[0];
      if (!st) throw forbidden();
      const missing = /missing/.test(p.message) ? 'missing' : 'corrupt';
      if (p.backupId) {
        await tx.query(
          "update backup_copies set status = $3, verification = 'failed', detail = $4, updated_at = now() where backup_id = $1 and storage_id = $2 and status = 'available' and exists (select 1 from backups b where b.id = $1 and b.instance_id = $5)",
          [p.backupId, p.storageId, missing, p.message, j.instance_id],
        );
        await raise(tx, {
          orgId: j.org_id,
          key: `corrupt:${p.backupId}:${p.storageId}`,
          type: 'backup_corrupt',
          severity: 'critical',
          title: `Damaged backup copy in ${st.name}`,
          message: `Backup ${p.backupId} in storage ${st.name} cannot be used: ${p.message}`,
          resource: { instanceId: j.instance_id, backupId: p.backupId, storageId: p.storageId },
        });
      } else if (p.walKey) {
        await tx.query(
          'update wal_copies c set status = $3 from wal_objects w where w.id = c.wal_id and w.instance_id = $4 and c.object_key = $1 and c.storage_id = $2',
          [p.walKey, p.storageId, missing, j.instance_id],
        );
        await raise(tx, {
          orgId: j.org_id,
          key: `corrupt-wal:${j.instance_id}:${p.storageId}`,
          type: 'wal_corrupt',
          severity: 'critical',
          title: `Damaged WAL copy in ${st.name}`,
          message: p.message,
          resource: { instanceId: j.instance_id, storageId: p.storageId },
        });
      }
    });
    return {};
  }
  /** Last check before an irreversible step, e.g. renaming a restored database into place. */
  async assertLease(w: WorkerIdentity, p: JobLease) {
    await this.#s.db.tx((tx) => fenced(tx, p.id, p.fence, w.id));
    return {};
  }
  async nextDeletions(
    w: WorkerIdentity,
    p: JobLease & { done: { id: number; outcome: string; detail?: string }[] },
  ) {
    return this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      requireType(j, 'cleanup');
      for (const d of p.done)
        await tx.query(
          'update deletions set outcome = $2, detail = $3, finished_at = now() where id = $1 and instance_id = $4',
          [d.id, d.outcome, d.detail ?? null, j.instance_id],
        );
      const r = await tx.query(
        `select id, storage_id as "storageId", object_key as key from deletions d where instance_id = $1 and finished_at is null and ${DELETABLE} order by id limit 200`,
        [j.instance_id],
      );
      return { items: r.rows as { id: number; storageId: string; key: string }[] };
    });
  }
  async registerSandbox(
    w: WorkerIdentity,
    p: JobLease & {
      sandboxId: string;
      restoreId: string;
      databases: unknown[];
      endpoint: object | null;
      password: string | null;
      minutes: number;
    },
  ) {
    await this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      requireType(j, 'restore', 'verify');
      if (p.restoreId !== j.payload.restoreId) throw forbidden('This restore does not belong to the job');
      await tx.query(
        'insert into sandboxes(id, org_id, restore_id, worker_id, databases, endpoint, secret_enc, expires_at) values ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(mins => $8))',
        [
          p.sandboxId,
          j.org_id,
          p.restoreId,
          w.id,
          JSON.stringify(p.databases),
          p.endpoint,
          p.password ? this.#s.box.sealJson({ password: p.password }, `sandbox:${p.sandboxId}`) : null,
          p.minutes,
        ],
      );
    });
    return {};
  }
  async importManifests(
    w: WorkerIdentity,
    p: JobLease & { storageId: string; manifests: any[]; wal: any[] },
  ) {
    const { importCatalog } = await import('./catalog.ts');
    return this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      requireType(j, 'import');
      return importCatalog(this.#s, tx, j.org_id, j.payload.storageId, p.manifests, p.wal);
    });
  }

  async finishJob(w: WorkerIdentity, p: JobLease & { result: any }) {
    await this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      await onSuccess(this.#s, tx, j, p.result ?? {});
      await tx.query(
        "update jobs set status = 'succeeded', result = $2, stage = 'done', finished_at = now(), lease_expires_at = null where id = $1",
        [j.id, JSON.stringify(p.result ?? {})],
      );
      await tx.query('delete from backup_pins where job_id = $1', [j.id]);
      await addEvent(tx, j.id, j.attempt, 'info', 'done', 'Finished successfully');
      if (['backup', 'restore', 'verify'].includes(j.type))
        await audit(
          tx,
          { type: 'worker', id: w.id, name: w.name, requestId: j.correlation_id },
          {
            orgId: j.org_id,
            action: `${j.type}.complete`,
            resourceType: 'job',
            resourceId: j.id,
            detail: { trigger: j.trigger, requestedBy: j.requested_by, instanceId: j.instance_id },
          },
        );
    });
    return {};
  }
  async failJob(
    w: WorkerIdentity,
    p: JobLease & { code: string; message: string; hint?: string; retryable: boolean; cancelled?: boolean },
  ) {
    await this.#s.db.tx(async (tx) => {
      const j = await fenced(tx, p.id, p.fence, w.id);
      await finishFailed(this.#s, tx, j, p, { type: 'worker', id: w.id, name: w.name });
    });
    return {};
  }

  // ── WAL streams ───────────────────────────────────────────────────────────────

  /**
   * Hands out streams whose lease is free. The epoch is the fencing token: `record`
   * from an older epoch fails, so two consumers can overlap in time without being
   * able to corrupt the archive state.
   */
  async claimWal(w: WorkerIdentity, p: { have: number; max: number }) {
    if (p.have >= p.max) return null;
    const row = await this.#s.db.tx(async (tx) => {
      const r = await tx.query(
        `update wal_streams set worker_id = $1, epoch = epoch + 1, lease_expires_at = now() + make_interval(secs => $3), status = 'starting', updated_at = now()
         where instance_id = (
           select s.instance_id from wal_streams s join instances i on i.id = s.instance_id join workers w on w.id = $1
           where s.desired and i.pool_id = $2 and not i.paused and i.decommissioned_at is null and w.revoked_at is null and not w.draining and i.server_version_num is not null
             and (s.lease_expires_at is null or s.lease_expires_at < now()) and (s.error is null or s.updated_at < now() - interval '10 seconds')
           order by s.updated_at limit 1 for update of s skip locked)
         returning *, resume_lsn::text as resume, (epoch = 1 and resume_lsn is null) as first_time`,
        [w.id, w.poolId, this.#lease],
      );
      return r.rows[0];
    });
    if (!row) return null;
    try {
      // Taken before the configuration is read: a change in between leads to one more restart, never to a missed one.
      const signature = await walSignature(this.#s.db, row.instance_id);
      const inst = await instanceContext(this.#s, this.#s.db, row.instance_id);
      const pol = await this.#s.db.one('select org_id, spec from policies where id = $1', [row.policy_id]);
      const dest = (
        await this.#s.db.all(
          'select storage_id from policy_destinations where policy_id = $1 order by position',
          [row.policy_id],
        )
      ).map((r) => r.storage_id);
      const spec = PolicySpec.parse(pol!.spec);
      await this.#s.db.query(
        'update wal_streams set config_signature = $2 where instance_id = $1 and epoch = $3',
        [row.instance_id, signature, row.epoch],
      );
      return {
        instance: inst,
        epoch: row.epoch as number,
        slot: row.slot_name as string,
        firstTime: row.first_time as boolean,
        segmentSize: Number(inst.inspection.walSegmentSize ?? row.segment_size),
        resume: row.resume ? { timeline: row.resume_timeline as number, lsn: row.resume as string } : null,
        systemIdentifier: (row.system_identifier ?? inst.systemIdentifier) as string | null,
        storages: await storageDescriptors(this.#s, this.#s.db, dest, pol!.org_id),
        recipients: await activeRecipients(this.#s.db, pol!.org_id),
        partialSeconds: spec.wal.partialSeconds,
        compressionLevel: spec.compression.level,
      };
    } catch (e) {
      await this.releaseWal(w, {
        instanceId: row.instance_id,
        epoch: row.epoch,
        error: errorInfo(e).message,
      });
      return null;
    }
  }
  async #wal(tx: Tx, w: WorkerIdentity, p: { instanceId: string; epoch: number }) {
    const s = (
      await tx.query(
        'select *, resume_lsn::text as resume, durable_lsn::text as durable from wal_streams where instance_id = $1 and epoch = $2 and worker_id = $3 for update',
        [p.instanceId, p.epoch, w.id],
      )
    ).rows[0];
    if (!s) throw new FenceError(`WAL stream of instance ${p.instanceId}`);
    return s;
  }
  async renewWal(w: WorkerIdentity, p: { instanceId: string; epoch: number; sample?: WalSample }) {
    return this.#s.db.tx(async (tx) => {
      const s = await this.#wal(tx, w, p);
      const x = p.sample;
      await tx.query(
        `update wal_streams set lease_expires_at = now() + make_interval(secs => $2), updated_at = now(), status = coalesce($3, status), source_lsn = coalesce($4, source_lsn), received_lsn = coalesce($5, received_lsn),
           sampled_at = coalesce($6, sampled_at), slot_wal_status = coalesce($7, slot_wal_status), slot_retained_bytes = coalesce($8, slot_retained_bytes), pending_segments = coalesce($9, pending_segments),
           bytes_per_second = coalesce($10, bytes_per_second), error = $11, error_since = case when $11::text is null then null else coalesce(error_since, now()) end where instance_id = $1`,
        [
          p.instanceId,
          this.#lease,
          x?.status ?? null,
          x?.sourceLsn ?? null,
          x?.receivedLsn ?? null,
          x?.sampledAt ?? null,
          x?.slotWalStatus ?? null,
          x?.slotRetainedBytes ?? null,
          x?.pendingSegments ?? null,
          x?.bytesPerSecond ?? null,
          x ? (x.error ?? null) : s.error,
        ],
      );
      const i = (
        await tx.query('select paused, decommissioned_at from instances where id = $1', [p.instanceId])
      ).rows[0];
      const drain = (
        await tx.query('select draining or revoked_at is not null as d from workers where id = $1', [w.id])
      ).rows[0].d;
      return {
        // New keys, storages, credentials or settings take effect through a clean restart of the stream.
        stop:
          !s.desired ||
          i.paused ||
          i.decommissioned_at !== null ||
          drain ||
          (s.config_signature !== null && s.config_signature !== (await walSignature(tx, p.instanceId))),
        leaseSeconds: this.#lease,
      };
    });
  }
  async recordWal(
    w: WorkerIdentity,
    p: { instanceId: string; epoch: number; systemIdentifier: string | null; records: WalRecord[] },
  ) {
    try {
      return await this.#record(w, p);
    } catch (e: any) {
      // Raised here because the failed transaction, and everything in it, has been rolled back.
      if (e?.code === 'wal_conflict') {
        const i = await this.#s.db.one('select org_id, name from instances where id = $1', [p.instanceId]);
        await raise(this.#s.db, {
          orgId: i!.org_id,
          key: `wal-conflict:${p.instanceId}`,
          type: 'wal_conflict',
          severity: 'critical',
          title: `Conflicting WAL on ${i!.name}`,
          message: `${e.message}. Two primaries may have been active on the same timeline. Archiving is stopped to protect the existing archive.`,
          resource: { instanceId: p.instanceId },
        });
      }
      throw e;
    }
  }
  #record(
    w: WorkerIdentity,
    p: { instanceId: string; epoch: number; systemIdentifier: string | null; records: WalRecord[] },
  ) {
    return this.#s.db.tx(async (tx) => {
      const s = await this.#wal(tx, w, p);
      await requireDestinations(tx, s.policy_id, [
        ...new Set(p.records.flatMap((r) => r.copies.map((c) => c.storageId))),
      ]);
      for (const r of p.records)
        for (const c of r.copies)
          if (!c.key.startsWith(walPrefix(p.instanceId)) || c.key.includes('..'))
            throw forbidden('WAL objects must be stored below the instance');
      const seg = s.segment_size as number;
      let resume: { tl: number; lsn: string } | null = null;
      let accepted: WalRecord | null = null;
      for (const r of p.records) {
        const existing = (
          await tx.query(
            'select id, sha256, covers_until from wal_objects where instance_id = $1 and kind = $2 and timeline = $3 and segno = $4',
            [p.instanceId, r.kind, r.timeline, r.segno],
          )
        ).rows[0];
        if (existing && existing.sha256 !== r.sha256 && r.kind !== 'partial') {
          // Two different contents for one position: split brain on the source. Never overwrite silently.
          throw new AppError(
            'wal_conflict',
            `WAL segment ${r.segno} on timeline ${r.timeline} was already archived with different content`,
            409,
          );
        }
        if (r.kind === 'partial') {
          // After a restart a segment is received again from its beginning. A shorter snapshot, or one of a segment
          // that is already complete, must not replace what the archive has.
          const better = await tx.query(
            `select 1 from wal_objects where instance_id = $1 and timeline = $2 and
               ((kind = 'partial' and segno = $3 and end_lsn > $4::pg_lsn) or (kind = 'segment' and segno = $3))`,
            [p.instanceId, r.timeline, r.segno, r.endLsn],
          );
          if (better.rowCount) {
            for (const c of r.copies)
              await tx.query(
                `insert into deletions(org_id, instance_id, storage_id, object_key, requested_by) select org_id, id, $2, $3, 'superseded partial' from instances
                 where id = $1 and not exists (select 1 from wal_copies x where x.storage_id = $2 and x.object_key = $3)`,
                [p.instanceId, c.storageId, c.key],
              );
            continue;
          }
          accepted = r;
        } else if (r.kind === 'segment') accepted = r;
        const id = (
          await tx.query(
            `insert into wal_objects(instance_id, kind, timeline, segno, end_lsn, sha256, covers_until, content) values ($1,$2,$3,$4,$5,$6,$7,$8)
             on conflict (instance_id, kind, timeline, segno) do update set sha256 = excluded.sha256, end_lsn = excluded.end_lsn, covers_until = greatest(wal_objects.covers_until, excluded.covers_until) returning id`,
            [p.instanceId, r.kind, r.timeline, r.segno, r.endLsn, r.sha256, r.coversUntil, r.content ?? null],
          )
        ).rows[0].id;
        if (r.kind === 'partial' && existing && existing.sha256 !== r.sha256) {
          await tx.query(
            `insert into deletions(org_id, instance_id, storage_id, object_key, requested_by) select i.org_id, i.id, c.storage_id, c.object_key, 'superseded partial' from wal_copies c join instances i on i.id = $2 where c.wal_id = $1`,
            [id, p.instanceId],
          );
          await tx.query('delete from wal_copies where wal_id = $1', [id]);
        }
        for (const c of r.copies)
          await tx.query(
            `insert into wal_copies(wal_id, storage_id, object_key, bytes) values ($1,$2,$3,$4) on conflict (wal_id, storage_id) do update set object_key = excluded.object_key, bytes = excluded.bytes, status = 'available', stored_at = now()`,
            [id, c.storageId, c.key, c.bytes],
          );
        if (r.kind === 'segment') {
          resume = { tl: r.timeline, lsn: r.endLsn! };
          // The full segment replaces the partial snapshot of the same position.
          const old = (
            await tx.query(
              "select id from wal_objects where instance_id = $1 and kind = 'partial' and timeline = $2 and segno <= $3",
              [p.instanceId, r.timeline, r.segno],
            )
          ).rows;
          for (const o of old) {
            await tx.query(
              `insert into deletions(org_id, instance_id, storage_id, object_key, requested_by) select i.org_id, i.id, c.storage_id, c.object_key, 'superseded partial' from wal_copies c join instances i on i.id = $2 where c.wal_id = $1`,
              [o.id, p.instanceId],
            );
            await tx.query('delete from wal_objects where id = $1', [o.id]);
          }
        }
      }
      const last = accepted as WalRecord | null;
      if (last)
        await tx.query(
          `update wal_streams set durable_lsn = $2, timeline = $3, recoverable_at = greatest(recoverable_at, $4), resume_timeline = coalesce($5, resume_timeline), resume_lsn = coalesce($6, resume_lsn),
             system_identifier = coalesce(system_identifier, $7), status = 'streaming', error = null, error_since = null, updated_at = now() where instance_id = $1`,
          [
            p.instanceId,
            last.endLsn,
            last.timeline,
            last.coversUntil,
            resume?.tl ?? null,
            resume?.lsn ?? null,
            p.systemIdentifier,
          ],
        );
      return {
        slotLsn: resume
          ? resume.lsn
          : s.resume
            ? formatLsn(segmentStart(parseLsn(s.resume) / BigInt(seg), seg))
            : null,
      };
    });
  }
  /** Extends the time covered by the last stored WAL object. Continuity towards it is still checked by the coverage calculation. */
  async coverWal(w: WorkerIdentity, p: { instanceId: string; epoch: number; lsn: string; at: string }) {
    await this.#s.db.tx(async (tx) => {
      await this.#wal(tx, w, p);
      const r = await tx.query(
        `update wal_objects set covers_until = greatest(covers_until, $3) where id = (
           select id from wal_objects where instance_id = $1 and kind <> 'history' order by timeline desc, end_lsn desc limit 1) and end_lsn >= $2::pg_lsn`,
        [p.instanceId, p.lsn, p.at],
      );
      if (r.rowCount)
        await tx.query(
          'update wal_streams set recoverable_at = greatest(recoverable_at, $2) where instance_id = $1',
          [p.instanceId, p.at],
        );
    });
    return {};
  }
  async walGap(
    w: WorkerIdentity,
    p: { instanceId: string; epoch: number; from: string; to: string; reason: string; timeline: number },
  ) {
    await this.#s.db.tx(async (tx) => {
      const s = await this.#wal(tx, w, p);
      await tx.query('insert into wal_gaps(instance_id, from_lsn, to_lsn, reason) values ($1,$2,$3,$4)', [
        p.instanceId,
        p.from,
        p.to,
        p.reason,
      ]);
      await tx.query(
        "update wal_streams set status = 'gap', resume_lsn = $2, resume_timeline = $3 where instance_id = $1",
        [p.instanceId, p.to, p.timeline],
      );
      const orgId = await this.#org(tx, p.instanceId);
      const name = (await tx.query('select name from instances where id = $1', [p.instanceId])).rows[0].name;
      await raise(tx, {
        orgId,
        key: `wal-gap:${p.instanceId}`,
        type: 'wal_gap',
        severity: 'critical',
        title: `WAL gap on ${name}`,
        message: `WAL from ${p.from} to ${p.to} is missing (${p.reason}). Point-in-time recovery cannot cross this gap until a new base backup exists.`,
        resource: { instanceId: p.instanceId },
      });
      const pol = (await tx.query('select id, org_id, spec from policies where id = $1', [s.policy_id]))
        .rows[0];
      if (PolicySpec.parse(pol.spec).wal.fullAfterGap) {
        const { enqueueBackup } = await import('./backups.ts');
        await enqueueBackup(tx, {
          orgId,
          instanceId: p.instanceId,
          policyId: pol.id,
          type: 'full',
          trigger: 'system',
          requestedBy: 'gap repair',
          dedupeKey: `gap:${p.instanceId}:${p.to}`,
        });
      }
    });
    return {};
  }
  async releaseWal(w: WorkerIdentity, p: { instanceId: string; epoch: number; error?: string | null }) {
    await this.#s.db.query(
      `update wal_streams set lease_expires_at = null, worker_id = null, updated_at = now(), pending_segments = 0, status = case when $4::text is null then 'stopped' when status = 'gap' then 'gap' else 'error' end,
         error = $4, error_since = case when $4::text is null then null else coalesce(error_since, now()) end where instance_id = $1 and epoch = $2 and worker_id = $3`,
      [p.instanceId, p.epoch, w.id, p.error ?? null],
    );
    return {};
  }
  async walEvent(w: WorkerIdentity, p: { instanceId: string; level: string; message: string }) {
    log[p.level === 'error' ? 'error' : p.level === 'warn' ? 'warn' : 'info'](
      { instance: p.instanceId, worker: w.name },
      p.message,
    );
    return {};
  }
  async #org(tx: Tx, instanceId: string): Promise<string> {
    return (await tx.query('select org_id from instances where id = $1', [instanceId])).rows[0].org_id;
  }
}

function requireType(j: ClaimedJob, ...types: string[]) {
  if (!types.includes(j.type)) throw forbidden(`A ${j.type} job may not do this`);
}
/** Workers name storages by ID. Only those of the policy they are working for are accepted. */
async function requireDestinations(tx: Tx, policyId: string | null, ids: string[]) {
  const n = new Set(ids).size;
  const r = await tx.query(
    'select count(*)::int as n from policy_destinations where policy_id = $1 and storage_id = any($2::uuid[])',
    [policyId, ids],
  );
  if (r.rows[0].n !== n) throw forbidden('The storage does not belong to this policy');
}
/** Object names in a backup document are later read and deleted, so they must stay below the backup itself. */
export function requireOwnObjects(manifest: any, instanceId: string, backupId: string) {
  const prefix = backupPrefix(instanceId, backupId);
  const all = [
    ...Object.values(manifest.artifacts ?? {}),
    ...(manifest.mode === 'logical' ? manifest.databases.map((d: any) => d.artifact) : []),
  ] as { key?: unknown }[];
  for (const a of all)
    if (typeof a?.key !== 'string' || !a.key.startsWith(prefix) || a.key.includes('..'))
      throw forbidden('The backup refers to objects outside its own location');
  if (manifest.id !== backupId || manifest.instance?.id !== instanceId)
    throw forbidden('The backup document describes a different backup');
}

/** Turns the self-describing backup document into catalog columns. Shared by commits and repository import. */
export async function registerBackup(
  tx: Tx,
  p: { backupId: string; manifest: any; sourceBytes: number; storedBytes: number },
  orgId: string,
  imported: boolean,
) {
  const m = p.manifest;
  const r = await tx.query(
    `update backups set status = 'available', manifest = $2, source_bytes = $3, stored_bytes = $4, server_version_num = $5, system_identifier = $6, timeline = $7, start_lsn = $8, stop_lsn = $9,
       consistent_at = $10, covers_until = $15, finished_at = coalesce($11, now()), imported = $12, type = $13 where id = $1 and org_id = $14 and status = 'running'`,
    [
      p.backupId,
      JSON.stringify(m),
      p.sourceBytes,
      p.storedBytes,
      m.instance.versionNum,
      m.instance.systemIdentifier,
      m.wal?.timeline ?? null,
      m.wal?.startLsn ?? null,
      m.wal?.stopLsn ?? null,
      m.consistentAt,
      m.finishedAt ?? null,
      imported,
      m.type,
      orgId,
      m.coversUntil ?? m.consistentAt,
    ],
  );
  if (!r.rowCount)
    throw new AppError('backup_state', 'The backup is not in a state that can be completed', 409);
}

export async function finishFailed(
  s: Services,
  tx: Tx,
  j: ClaimedJob,
  p: { code: string; message: string; hint?: string; retryable: boolean; cancelled?: boolean },
  actor = SYSTEM,
) {
  // A worker that is being replaced hands its job back; that is not a failed attempt.
  const handover = p.code === 'worker_shutdown';
  const retry = p.retryable && !p.cancelled && (handover || j.attempt < j.max_attempts);
  await addEvent(tx, j.id, j.attempt, 'error', 'failed', p.message + (p.hint ? ` – ${p.hint}` : ''));
  if (retry) {
    const delay = handover ? 0 : (j as any).retry_seconds * 2 ** (j.attempt - 1);
    await tx.query(
      `update jobs set status = 'queued', run_at = now() + make_interval(secs => $2), lease_expires_at = null, worker_id = null, stage = 'waiting to retry', error_code = $3, error_message = $4, error_hint = $5, attempt = attempt - $6 where id = $1`,
      [j.id, Math.min(delay, 3600), p.code, p.message, p.hint ?? null, handover ? 1 : 0],
    );
    await addEvent(tx, j.id, j.attempt, 'warn', 'failed', `Next attempt in ${Math.min(delay, 3600)} seconds`);
  } else
    await tx.query(
      `update jobs set status = $2, finished_at = now(), lease_expires_at = null, error_code = $3, error_message = $4, error_hint = $5 where id = $1`,
      [j.id, p.cancelled ? 'cancelled' : 'failed', p.code, p.message, p.hint ?? null],
    );
  await onFailure(s, tx, j, p, retry);
  if (!retry) {
    await tx.query('delete from backup_pins where job_id = $1', [j.id]);
    if (['backup', 'restore', 'verify'].includes(j.type))
      await audit(tx, actor, {
        orgId: j.org_id,
        action: `${j.type}.${p.cancelled ? 'cancel' : 'fail'}`,
        resourceType: 'job',
        resourceId: j.id,
        result: 'failure',
        detail: { code: p.code, instanceId: j.instance_id, attempt: j.attempt },
      });
  }
}

/** Changes whenever something changes that a running WAL stream was started with. */
async function walSignature(q: Queryable, instanceId: string): Promise<string> {
  const r = await q.query(
    `select md5(concat_ws('|', i.host, i.port, i.username, i.secret_enc, i.sslmode, i.ssl_root_cert, i.pool_id, p.id, p.spec->'wal'->>'partialSeconds', p.spec->'compression'->>'level',
       (select string_agg(s.id || s.config::text || coalesce(s.secret_enc, ''), ',' order by d.position) from policy_destinations d join storages s on s.id = d.storage_id where d.policy_id = p.id),
       (select string_agg(k.recipient, ',' order by k.recipient) from encryption_keys k where k.org_id = i.org_id and k.status = 'active'))) as sig
     from wal_streams w join instances i on i.id = w.instance_id join policies p on p.id = w.policy_id where w.instance_id = $1`,
    [instanceId],
  );
  return r.rows[0]?.sig ?? '';
}

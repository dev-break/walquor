import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from '@prometheus-io/client';
import { latestRecoverable } from '../control/recovery.ts';
import type { Services } from '../control/services.ts';

/**
 * Process metrics come from this instance; everything else is read from the metadata
 * database at scrape time, so each server instance reports the same global values.
 * Labels are limited to ids an operator created; no addresses, database names or users.
 */
const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'walquor_process_' });
const http = new Histogram({
  name: 'walquor_http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 30],
  registers: [registry],
});
const errors = new Counter({
  name: 'walquor_http_errors_total',
  help: 'HTTP responses with status 5xx',
  registers: [registry],
});
export const observeRequest = (method: string, route: string, status: number, ms: number) => {
  http.observe({ method, route, status: `${Math.floor(status / 100)}xx` }, ms / 1000);
  if (status >= 500) errors.inc();
};
const g = (name: string, help: string, labelNames: string[] = []) =>
  new Gauge({ name: `walquor_${name}`, help, labelNames, registers: [registry] });
const M = {
  jobs: g('jobs', 'Jobs by type and state', ['type', 'status']),
  oldest: g('job_queue_oldest_seconds', 'Age of the oldest job that is ready to run'),
  finished: g('jobs_finished_24h', 'Jobs finished in the last 24 hours', ['type', 'status']),
  duration: g('job_duration_seconds', 'Duration of the last successful job', ['type', 'instance_id']),
  worker: g('worker_up', '1 if the worker sent a heartbeat in the last 90 seconds', ['worker', 'pool']),
  workerJobs: g('worker_jobs', 'Jobs running on the worker', ['worker', 'pool']),
  workerFree: g('worker_work_free_bytes', 'Free bytes in the work directory', ['worker', 'pool']),
  workerRss: g('worker_resident_memory_bytes', 'Resident memory of the worker process', ['worker', 'pool']),
  up: g('instance_up', '1 if the last connection check succeeded', ['instance_id']),
  rpo: g('rpo_estimated_seconds', 'Age of the latest provably recoverable point', ['instance_id']),
  rpoTarget: g('rpo_target_seconds', 'Configured RPO', ['instance_id']),
  rto: g('rto_measured_seconds', 'Duration of the last real recovery', ['instance_id']),
  rtoTarget: g('rto_target_seconds', 'Configured RTO', ['instance_id']),
  lastBackup: g('last_backup_timestamp_seconds', 'Completion time of the last available backup', [
    'instance_id',
    'mode',
  ]),
  lastVerified: g('last_verified_timestamp_seconds', 'Time of the last successful test restore', [
    'instance_id',
  ]),
  backupBytes: g('backup_stored_bytes', 'Stored bytes of the last backup', ['instance_id', 'mode']),
  walUp: g('wal_streaming', '1 while WAL is streaming', ['instance_id']),
  walLag: g('wal_archive_lag_bytes', 'WAL written on the source but not yet acknowledged by storage', [
    'instance_id',
  ]),
  walRecv: g('wal_receive_lag_bytes', 'WAL written on the source but not yet received', ['instance_id']),
  walSlot: g('wal_slot_retained_bytes', 'WAL held back on the source by the replication slot', [
    'instance_id',
  ]),
  walPending: g('wal_pending_segments', 'Received segments waiting for storage', ['instance_id']),
  walRate: g('wal_archive_bytes_per_second', 'WAL archiving throughput', ['instance_id']),
  gaps: g('wal_gaps', 'Recorded WAL gaps', ['instance_id']),
  storageUp: g('storage_up', '1 if the last storage probe succeeded', ['storage']),
  storageUsed: g('storage_used_bytes', 'Bytes Walquor stores in this destination', ['storage']),
  storageFree: g('storage_free_bytes', 'Free bytes, where the storage can report them', ['storage']),
  alerts: g('alerts_open', 'Open alerts', ['severity']),
  deliveries: g('notifications_pending', 'Notifications waiting for delivery'),
};
let cached: { at: number; body: Promise<string> } | null = null;

export async function metrics(s: Services) {
  // Several scrapers within a few seconds share one evaluation.
  if (!cached || Date.now() - cached.at > 5000) cached = { at: Date.now(), body: collect(s) };
  try {
    return { type: registry.contentType, body: await cached.body };
  } catch (e) {
    cached = null;
    throw e;
  }
}
async function collect({ db }: Services) {
  for (const m of Object.values(M)) m.reset();
  for (const r of await db.all(
    "select type, status, count(*)::int as n from jobs where status in ('queued','running') group by 1,2",
  ))
    M.jobs.set({ type: r.type, status: r.status }, r.n);
  M.oldest.set(
    (await db.one(
      "select coalesce(extract(epoch from now() - min(run_at)), 0)::float8 as s from jobs where status = 'queued' and run_at <= now()",
    ))!.s,
  );
  for (const r of await db.all(
    "select type, status, count(*)::int as n from jobs where finished_at > now() - interval '24 hours' group by 1,2",
  ))
    M.finished.set({ type: r.type, status: r.status }, r.n);
  for (const r of await db.all(
    "select distinct on (type, instance_id) type, instance_id, extract(epoch from finished_at - started_at)::float8 as s from jobs where status = 'succeeded' and type in ('backup','verify','restore') and finished_at > now() - interval '30 days' order by type, instance_id, finished_at desc",
  ))
    M.duration.set({ type: r.type, instance_id: r.instance_id }, r.s);
  for (const w of await db.all(
    "select w.name, p.name as pool, coalesce(last_seen_at > now() - interval '90 seconds', false) as up, stats from workers w join worker_pools p on p.id = w.pool_id where revoked_at is null",
  )) {
    const l = { worker: w.name, pool: w.pool };
    M.worker.set(l, w.up ? 1 : 0);
    M.workerJobs.set(l, w.stats.jobs ?? 0);
    M.workerFree.set(l, w.stats.workFreeBytes ?? 0);
    M.workerRss.set(l, w.stats.rssBytes ?? 0);
  }
  for (const i of await db.all(`select i.id, i.status, i.rpo_target_seconds, i.rto_target_seconds, ws.status as wal, ws.desired, pg_wal_lsn_diff(ws.source_lsn, ws.durable_lsn)::float8 as lag, pg_wal_lsn_diff(ws.source_lsn, ws.received_lsn)::float8 as recv, ws.slot_retained_bytes, ws.pending_segments, ws.bytes_per_second,
      (select count(*)::int from wal_gaps g where g.instance_id = i.id) as gaps, (select max(verified_at) from backups b where b.instance_id = i.id) as verified,
      (select duration_seconds from restores r where r.instance_id = i.id and r.status = 'succeeded' order by finished_at desc limit 1) as rto from instances i left join wal_streams ws on ws.instance_id = i.id where decommissioned_at is null`)) {
    const l = { instance_id: i.id };
    M.up.set(l, i.status === 'online' ? 1 : 0);
    M.rpoTarget.set(l, i.rpo_target_seconds);
    M.rtoTarget.set(l, i.rto_target_seconds);
    M.gaps.set(l, i.gaps);
    if (i.rto !== null) M.rto.set(l, i.rto);
    if (i.verified) M.lastVerified.set(l, i.verified.getTime() / 1000);
    const { at } = await latestRecoverable(db, i.id);
    if (at) M.rpo.set(l, Math.max(0, (Date.now() - Date.parse(at)) / 1000));
    if (i.desired) {
      M.walUp.set(l, i.wal === 'streaming' ? 1 : 0);
      if (i.lag !== null) M.walLag.set(l, Math.max(0, i.lag));
      if (i.recv !== null) M.walRecv.set(l, Math.max(0, i.recv));
      if (i.slot_retained_bytes !== null) M.walSlot.set(l, i.slot_retained_bytes);
      M.walPending.set(l, i.pending_segments);
      M.walRate.set(l, i.bytes_per_second);
    }
  }
  for (const b of await db.all(
    "select distinct on (instance_id, mode) instance_id, mode, extract(epoch from finished_at)::float8 as at, stored_bytes from backups where status = 'available' order by instance_id, mode, finished_at desc",
  )) {
    M.lastBackup.set({ instance_id: b.instance_id, mode: b.mode }, b.at);
    M.backupBytes.set({ instance_id: b.instance_id, mode: b.mode }, b.stored_bytes);
  }
  for (const x of await db.all(
    "select s.id, s.status, s.free_bytes, coalesce((select sum(bytes) from backup_copies c where c.storage_id = s.id and c.status in ('available','deleting','retained')), 0)::float8 + coalesce((select sum(bytes) from wal_copies w where w.storage_id = s.id), 0)::float8 as used from storages s",
  )) {
    M.storageUp.set({ storage: x.id }, x.status === 'healthy' ? 1 : 0);
    M.storageUsed.set({ storage: x.id }, x.used);
    if (x.free_bytes !== null) M.storageFree.set({ storage: x.id }, x.free_bytes);
  }
  for (const a of await db.all(
    "select severity, count(*)::int as n from alerts where status = 'open' group by 1",
  ))
    M.alerts.set({ severity: a.severity }, a.n);
  M.deliveries.set((await db.one("select count(*)::int as n from deliveries where status = 'pending'"))!.n);
  return registry.metrics();
}

import { zstdCompressSync } from 'node:zlib';
import type { Tx } from '../db/pool.ts';
import { formatLsn, parseHistory, parseSegmentName, segmentStart } from '../lib/lsn.ts';
import { registerBackup, requireOwnObjects } from './gateway.ts';
import { poolFor } from './pools.ts';
import type { Services } from './services.ts';

/**
 * Rebuilds the catalog from a repository: the path back after losing the metadata
 * database, and the way to attach a repository written by another installation.
 */
export async function importCatalog(
  s: Services,
  tx: Tx,
  orgId: string,
  storageId: string,
  manifests: { doc: any; pgManifest?: string; bytes: number }[],
  wal: any[],
) {
  let backups = 0;
  let instances = 0;
  let segments = 0;
  const known = new Map<string, { size: number }>();
  const ensureInstance = async (i: any) => {
    if (known.has(i.id)) return true;
    const row = (await tx.query('select org_id from instances where id = $1', [i.id])).rows[0];
    if (row && row.org_id !== orgId) return false; // belongs to another organization; do not leak or attach
    if (!row) {
      const pool = await poolFor(tx, orgId);
      const taken = (
        await tx.query('select 1 from instances where org_id = $1 and name = $2', [orgId, i.name])
      ).rowCount;
      await tx.query(
        `insert into instances(id, org_id, pool_id, name, host, port, username, secret_enc, paused, server_version_num, system_identifier, inspection, status, last_error)
         values ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10,$11,'unknown','Imported from a repository. Enter the connection password and resume protection.')`,
        [
          i.id,
          orgId,
          pool,
          taken ? `${i.name} (${i.id.slice(0, 8)})` : i.name,
          i.host ?? 'unknown',
          i.port ?? 5432,
          i.user ?? 'postgres',
          s.box.sealJson({ password: '' }, `instance:${i.id}`),
          i.versionNum,
          i.systemIdentifier,
          JSON.stringify({ walSegmentSize: i.walSegmentSize, bootstrapUser: i.bootstrapUser, databases: [] }),
        ],
      );
      instances++;
    }
    known.set(i.id, { size: i.walSegmentSize ?? 16777216 });
    return true;
  };
  // Parents first, so foreign keys hold.
  const byId = new Map(manifests.map((m) => [m.doc.id, m]));
  const depth = (m: any): number =>
    m.doc.parentId && byId.has(m.doc.parentId) ? 1 + depth(byId.get(m.doc.parentId)) : 0;
  for (const m of [...manifests].sort((a, b) => depth(a) - depth(b))) {
    const d = m.doc;
    if (!(await ensureInstance(d.instance))) continue;
    requireOwnObjects(d, d.instance.id, d.id);
    // Both lookups are tied to organization and instance: IDs in a repository prove nothing.
    const mine = async (id: string) =>
      (
        await tx.query('select status, org_id = $2 and instance_id = $3 as own from backups where id = $1', [
          id,
          orgId,
          d.instance.id,
        ])
      ).rows[0];
    if (d.parentId && !(await mine(d.parentId))?.own) continue; // incomplete or foreign chain
    const exists = await mine(d.id);
    if (exists && !exists.own) continue;
    if (exists?.status === 'deleting') continue;
    if (!exists) {
      await tx.query(
        'insert into backups(id, org_id, instance_id, mode, type, parent_id, started_at) values ($1,$2,$3,$4,$5,$6,$7)',
        [d.id, orgId, d.instance.id, d.mode, d.type, d.parentId, d.startedAt],
      );
      await registerBackup(
        tx,
        { backupId: d.id, manifest: d, sourceBytes: d.sourceBytes, storedBytes: m.bytes },
        orgId,
        true,
      );
      if (m.pgManifest)
        await tx.query(
          'insert into backup_manifests(backup_id, data) values ($1,$2) on conflict do nothing',
          [d.id, zstdCompressSync(Buffer.from(m.pgManifest, 'base64'))],
        );
      backups++;
    } else if (exists.status === 'deleted') continue;
    await tx.query(
      "insert into backup_copies(backup_id, storage_id, status, bytes) values ($1,$2,'available',$3) on conflict (backup_id, storage_id) do update set status = 'available', bytes = excluded.bytes where backup_copies.status in ('missing')",
      [d.id, storageId, m.bytes],
    );
  }
  for (const w of wal) {
    const k = known.get(w.instanceId);
    if (
      !k &&
      !(await tx.query('select 1 from instances where id = $1 and org_id = $2', [w.instanceId, orgId]))
        .rowCount
    )
      continue;
    const size = k?.size ?? 16777216;
    const p =
      w.kind === 'history'
        ? { timeline: Number.parseInt(w.name, 16), segno: 0n }
        : parseSegmentName(w.name, size)!;
    const end =
      w.kind === 'history'
        ? null
        : w.kind === 'partial'
          ? formatLsn(BigInt(w.endLsn))
          : formatLsn(segmentStart(p.segno + 1n, size));
    const covers = w.coversUntilMs ? new Date(w.coversUntilMs).toISOString() : null;
    if (w.kind === 'history' && !parseHistory(w.content ?? '').length) continue;
    const r = (
      await tx.query(
        `insert into wal_objects(instance_id, kind, timeline, segno, end_lsn, sha256, covers_until, content) values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (instance_id, kind, timeline, segno) do update set covers_until = greatest(wal_objects.covers_until, excluded.covers_until) returning id, sha256, (xmax = 0) as created`,
        [w.instanceId, w.kind, p.timeline, String(p.segno), end, w.sha256, covers, w.content ?? null],
      )
    ).rows[0];
    if (r.sha256 !== w.sha256) continue; // an older partial or conflicting content: the first one stays
    await tx.query(
      'insert into wal_copies(wal_id, storage_id, object_key, bytes) values ($1,$2,$3,$4) on conflict (wal_id, storage_id) do nothing',
      [r.id, storageId, w.key, w.bytes],
    );
    if (r.created) segments++;
  }
  return { backups, instances, segments };
}

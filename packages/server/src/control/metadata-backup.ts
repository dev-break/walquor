import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { guarded, storeStream } from '../engine/pipeline.ts';
import { invalid } from '../lib/errors.ts';
import { start } from '../lib/proc.ts';
import { pgBin } from '../pg/binaries.ts';
import { openStore } from '../storage/index.ts';
import { storageDescriptors } from './context.ts';
import type { Services } from './services.ts';

export const METADATA_PREFIX = 'walquor/v1/_metadata/';

/** Backs up Walquor's own database. Encrypted to the keys of the organization that owns the storage, so its recovery kit opens it. */
export async function backupMetadata(s: Services) {
  const { db } = s;
  const cfg = (await db.one("select value from settings where key = 'metadata_backup'"))?.value as
    | { storageId: string | null; keep: number }
    | undefined;
  if (!cfg?.storageId) throw invalid('not_configured', 'Choose a storage for metadata backups first');
  const st = await db.one('select org_id from storages where id = $1', [cfg.storageId]);
  const [d] = await storageDescriptors(s, db, [cfg.storageId], st!.org_id);
  const store = openStore(d!, s.config.fsRoots);
  const recipients = (
    await db.all("select recipient from encryption_keys where org_id = $1 and status = 'active'", [
      st!.org_id,
    ])
  ).map((r) => r.recipient);
  const at = new Date().toISOString();
  const key = `${METADATA_PREFIX}${at.replace(/[:.]/g, '-')}.dump.age`;
  const row = await db.one(
    "insert into system_backups(storage_id, object_key, status) values ($1,$2,'running') returning id",
    [cfg.storageId, key],
  );
  const dir = await mkdtemp(join(s.config.workDir, 'meta-'));
  try {
    const u = new URL(s.config.databaseUrl);
    const major = Math.floor(
      Number((await db.one("select current_setting('server_version_num') as v"))!.v) / 10000,
    );
    const env: Record<string, string> = {
      PGHOST: u.searchParams.get('host') ?? decodeURIComponent(u.hostname),
      PGPORT: u.port || '5432',
      PGUSER: decodeURIComponent(u.username),
      PGPASSWORD: decodeURIComponent(u.password),
      PGDATABASE: u.pathname.slice(1),
    };
    if (u.searchParams.get('sslmode')) env.PGSSLMODE = u.searchParams.get('sslmode')!;
    const p = start(pgBin(major, 'pg_dump'), ['-F', 'c', '--no-password', '--no-owner'], { env });
    const a = await storeStream(guarded(p), { store, key, recipients, compress: null });
    await db.query("update system_backups set status = 'available', bytes = $2, sha256 = $3 where id = $1", [
      row!.id,
      a.bytes,
      a.sha256,
    ]);
    for (const old of await db.all(
      "select id, object_key from system_backups where storage_id = $1 and status = 'available' order by created_at desc offset $2",
      [cfg.storageId, cfg.keep],
    )) {
      await store.delete(old.object_key);
      await db.query('delete from system_backups where id = $1', [old.id]);
    }
    return { key, bytes: a.bytes };
  } catch (e: any) {
    await db.query("update system_backups set status = 'failed', error = $2 where id = $1", [
      row!.id,
      String(e.message).slice(0, 1000),
    ]);
    throw e;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
/** Daily run; the settings row decides which server instance performs it. */
export async function metadataBackupDue(s: Services) {
  const cfg = (await s.db.one("select value from settings where key = 'metadata_backup'"))?.value;
  if (!cfg?.storageId) return;
  const r = await s.db.query(
    "insert into settings(key, value) values ('metadata_backup_last', to_jsonb(now())) on conflict (key) do update set value = excluded.value, updated_at = now() where settings.updated_at < now() - interval '24 hours' returning key",
  );
  if (r.rowCount) await backupMetadata(s);
}

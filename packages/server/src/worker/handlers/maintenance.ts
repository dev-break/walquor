import { Readable } from 'node:stream';
import type { JobContext } from '../../control/context.ts';
import { withIdentityFile } from '../../crypto/age.ts';
import { readStream } from '../../engine/pipeline.ts';
import { errorInfo, JobError } from '../../lib/errors.ts';
import { mapLimit, uuid } from '../../lib/util.ts';
import { withPg } from '../../pg/connect.ts';
import { inspect } from '../../pg/inspect.ts';
import { Meter } from '../../storage/hash.ts';
import { openStore } from '../../storage/index.ts';
import { backupPrefix, parseWalKey, ROOT } from '../../storage/layout.ts';
import type { ObjectStore } from '../../storage/types.ts';
import type { JobRun } from '../runner.ts';

type Ctx<K, U = JobContext> = U extends { kind: infer X } ? (K extends X ? U : never) : never;

export async function inspectInstance(r: JobRun) {
  return { inspection: await inspect((r.context as Ctx<'inspect'>).instance.target) };
}
export async function probeStorage(r: JobRun) {
  const { storage } = r.context as Ctx<'probe-storage'>;
  const store = openStore(storage, r.config.fsRoots);
  const capabilities = await Promise.race([
    store.probe(),
    new Promise<never>((_, no) =>
      setTimeout(
        () =>
          no(new JobError('storage_unavailable', `Storage ${storage.name} did not answer within 40 seconds`)),
        40_000,
      ).unref(),
    ),
  ]);
  await store
    .abortStale(ROOT, 48 * 3600_000)
    .catch((e) => r.log('warn', `Could not remove interrupted uploads: ${errorInfo(e).message}`));
  return { capabilities };
}
export async function releaseSlot(r: JobRun) {
  const c = r.context as Ctx<'release-slot'>;
  if (!c.slot?.startsWith('walquor_'))
    throw new JobError('invalid_slot', 'Only slots created by Walquor can be released', { retryable: false });
  const n = await withPg(c.instance.target, {}, (db) =>
    db.query(
      "select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name = $1 and slot_type = 'physical' and not active",
      [c.slot],
    ),
  );
  r.log(
    'info',
    n.rowCount ? `Replication slot ${c.slot} was dropped` : `Replication slot ${c.slot} did not exist`,
  );
  return { dropped: Boolean(n.rowCount) };
}

/** Copies encrypted objects byte for byte; no key is needed and the recorded SHA-256 is checked on the way. */
async function copyObject(
  from: ObjectStore,
  to: ObjectStore,
  key: string,
  expect: { bytes?: number; sha256?: string },
  signal: AbortSignal,
  onBytes?: (n: number) => void,
) {
  // Copies are requested only when the destination has none or a damaged one. Damage does not change the size,
  // so whatever is there is replaced.
  if (await to.head(key)) await to.delete(key);
  const src = await from.get(key, { signal });
  const m = new Meter(onBytes);
  src.on('error', (e) => m.destroy(e));
  const res = await to.put(key, src.pipe(m), { expectedBytes: expect.bytes, signal });
  if (
    (expect.sha256 && res.sha256 !== expect.sha256) ||
    (expect.bytes !== undefined && res.bytes !== expect.bytes)
  ) {
    await to.delete(key);
    throw new JobError('integrity_error', `The source copy of ${key} is damaged`, { retryable: false });
  }
  return res.bytes;
}
/**
 * Two storage entries can point to the same place through different addresses. "Repairing" one from the other would
 * delete the only copy, so this is ruled out with a marker before anything is touched.
 */
async function assertDifferent(from: ObjectStore, to: ObjectStore, names: string) {
  const key = `${ROOT}.same-place-${uuid()}`;
  await to.put(key, Readable.from([Buffer.from('walquor')]));
  try {
    if (await from.head(key))
      throw new JobError('same_storage', `${names} are the same place under two names`, {
        retryable: false,
        hint: 'Remove one of the two storages from the policy. Copies in the same place protect against nothing.',
      });
  } finally {
    await to.delete(key);
  }
}
export async function replicate(r: JobRun) {
  const c = r.context as Ctx<'replicate'>;
  const to = openStore(c.destination, r.config.fsRoots);
  const m = c.manifest;
  const list = [
    ...Object.values(m.artifacts ?? {}),
    ...(m.mode === 'logical' ? m.databases.map((d: any) => d.artifact) : []),
  ] as { key: string; bytes: number; sha256: string }[];
  const total = list.reduce((s, a) => s + a.bytes, 0);
  let last: unknown;
  for (const s of c.sources) {
    const from = openStore(s, r.config.fsRoots);
    r.stage('copy', `Copying backup ${c.backupId} from ${s.name} to ${c.destination.name}`);
    const prefix = backupPrefix(m.instance.id, c.backupId);
    try {
      await assertDifferent(from, to, `${s.name} and ${c.destination.name}`);
      let done = 0;
      // Remove the commit marker of a damaged copy before touching its data.
      if (await to.head(`${prefix}backup.json`)) await to.delete(`${prefix}backup.json`);
      for (const a of list) {
        await copyObject(from, to, a.key, a, r.signal, (n) => r.progress(done + n, total));
        done += a.bytes;
      }
      await to.put(`${prefix}backup.json`, Readable.from([Buffer.from(JSON.stringify(m, null, 2))]), {
        signal: r.signal,
      });
      return { bytes: done };
    } catch (e: any) {
      last = e;
      if (r.signal.aborted) throw e;
      r.log('warn', `Copy from ${s.name} failed: ${errorInfo(e).message}`);
      if (e?.code === 'integrity_error' || e?.code === 'object_missing')
        await r.api.reportCorrupt({
          ...r.lease,
          backupId: c.backupId,
          storageId: s.id,
          message: errorInfo(e).message,
        });
    }
  }
  throw last;
}
export async function replicateWal(r: JobRun) {
  const c = r.context as Ctx<'replicate-wal'>;
  const to = openStore(c.destination, r.config.fsRoots);
  const from = new Map(c.sources.map((s) => [s.id, openStore(s, r.config.fsRoots)]));
  r.stage('copy', `Copying ${c.items.length} WAL files to ${c.destination.name}`);
  for (const s of c.sources)
    await assertDifferent(from.get(s.id)!, to, `${s.name} and ${c.destination.name}`);
  const copied: { id: number; key: string; bytes: number }[] = [];
  let error: unknown;
  await mapLimit(c.items, 6, async (i) => {
    if (r.signal.aborted) return;
    try {
      const bytes = await copyObject(from.get(i.source)!, to, i.key, { bytes: i.bytes }, r.signal);
      copied.push({ id: i.id, key: i.key, bytes });
      r.progress(copied.length, c.items.length);
    } catch (e: any) {
      error ??= e;
      if (e?.code === 'object_missing')
        await r.api.reportCorrupt({
          ...r.lease,
          walKey: i.key,
          storageId: i.source,
          message: errorInfo(e).message,
        });
    }
  });
  if (!copied.length && error) throw error;
  return { copied };
}

export async function cleanup(r: JobRun) {
  const c = r.context as Ctx<'cleanup'>;
  const stores = new Map(c.storages.map((s) => [s.id, openStore(s, r.config.fsRoots)]));
  const instance = r.job.instance_id!;
  let done: { id: number; outcome: string; detail?: string }[] = [];
  const totals: Record<string, number> = {};
  const failed = new Set<number>();
  r.stage('delete', 'Removing expired objects');
  while (!r.signal.aborted) {
    // The lease is re-checked with every batch; a worker that lost it gets no further deletions.
    const { items } = await r.api.nextDeletions({ ...r.lease, done });
    done = [];
    const todo = items.filter((i) => !failed.has(i.id));
    if (!todo.length) break;
    await mapLimit(todo, 8, async (i) => {
      const store = stores.get(i.storageId);
      try {
        if (!store) throw new JobError('storage_missing', 'The storage is not configured any more');
        const keys: string[] = [];
        if (i.key.startsWith('prefix:')) {
          const prefix = backupPrefix(instance, i.key.slice(7));
          for await (const o of store.list(prefix)) keys.push(o.key);
          keys.sort((a, b) => Number(b.endsWith('/backup.json')) - Number(a.endsWith('/backup.json')));
        } else keys.push(i.key);
        if (keys.some((k) => !k.startsWith(`${ROOT}${instance}/`)))
          throw new JobError('invalid_key', 'Refusing to delete outside the instance prefix');
        const seen = new Set<string>();
        for (const k of keys) {
          const { outcome } = await store.delete(k);
          seen.add(outcome);
          totals[outcome] = (totals[outcome] ?? 0) + 1;
        }
        const outcome = ['locked', 'marker', 'deleted', 'missing'].find((o) => seen.has(o)) ?? 'missing';
        done.push({ id: i.id, outcome });
      } catch (e) {
        failed.add(i.id);
        r.log('warn', `Could not delete ${i.key}: ${errorInfo(e).message}`);
      }
    });
    r.progress(
      Object.values(totals).reduce((a, b) => a + b, 0),
      0,
    );
  }
  if (failed.size)
    throw new JobError(
      'cleanup_incomplete',
      `${failed.size} object(s) could not be deleted; they stay queued`,
    );
  return { objects: totals };
}

/** Reads a repository and reports what it contains. */
export async function importRepository(r: JobRun) {
  const c = r.context as Ctx<'import'>;
  const store = openStore(c.storage, r.config.fsRoots);
  r.stage('scan', `Scanning ${c.storage.name}`);
  const text = async (key: string) => {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const x of await store.get(key, { signal: r.signal })) {
      n += (x as Buffer).length;
      if (n > 32 * 1024 * 1024) throw new JobError('manifest_too_large', `${key} is too large`);
      parts.push(x as Buffer);
    }
    return Buffer.concat(parts).toString('utf8');
  };
  const manifestKeys: string[] = [];
  const wal: any[] = [];
  const sizes = new Map<string, number>();
  for await (const o of store.list(ROOT)) {
    if (o.key.endsWith('/backup.json')) manifestKeys.push(o.key);
    else if (o.key.includes('/wal/')) {
      const w = parseWalKey(o.key);
      if (w)
        wal.push({
          ...w,
          endLsn: w.endLsn?.toString(),
          instanceId: o.key.slice(ROOT.length).split('/')[0],
          key: o.key,
          bytes: o.size,
        });
    } else sizes.set(o.key, o.size);
  }
  r.log('info', `Found ${manifestKeys.length} backups and ${wal.length} WAL files`);
  return withIdentityFile(r.dir, c.identities.length ? c.identities : ['# none'], async (identityFile) => {
    const decrypt = async (key: string) => {
      const parts: Buffer[] = [];
      await readStream({ store, key, identityFile, decompress: true, signal: r.signal }, async (s) => {
        for await (const x of s) parts.push(x as Buffer);
      });
      return Buffer.concat(parts);
    };
    const manifests: any[] = [];
    for (const key of manifestKeys) {
      try {
        const doc = JSON.parse(await text(key));
        if (doc.format !== 'walquor-backup' || doc.formatVersion !== 1) throw new Error('unknown format');
        if (!key.startsWith(backupPrefix(doc.instance.id, doc.id)))
          throw new Error('the document does not belong to this location');
        const arts = [
          ...Object.values(doc.artifacts ?? {}),
          ...(doc.mode === 'logical' ? doc.databases.map((d: any) => d.artifact) : []),
        ] as any[];
        const bad = arts.find((a) => sizes.get(a.key) !== a.bytes);
        if (bad) throw new Error(`object ${bad.key} is missing or incomplete`);
        const pg =
          doc.mode === 'physical' && c.identities.length
            ? await decrypt(doc.artifacts.manifest.key)
                .then((b) => b.toString('base64'))
                .catch(() => undefined)
            : undefined;
        manifests.push({ doc, bytes: arts.reduce((s, a) => s + a.bytes, 0), pgManifest: pg });
      } catch (e) {
        r.log('warn', `Skipped ${key}: ${errorInfo(e).message}`);
      }
    }
    for (const w of wal.filter((x) => x.kind === 'history'))
      w.content = await decrypt(w.key)
        .then((b) => b.toString('utf8'))
        .catch(
          () => (r.log('warn', `Timeline history ${w.name} cannot be decrypted with the available keys`), ''),
        );
    r.stage('import', 'Adding the contents to the catalog');
    // Newest partial first, so the most advanced snapshot wins.
    wal.sort((a, b) => b.coversUntilMs - a.coversUntilMs);
    const total = await r.api.importManifests({
      ...r.lease,
      storageId: c.storage.id,
      manifests,
      wal: wal.slice(0, 5000),
    });
    for (let i = 5000; i < wal.length; i += 5000)
      total.segments += (
        await r.api.importManifests({
          ...r.lease,
          storageId: c.storage.id,
          manifests: [],
          wal: wal.slice(i, i + 5000),
        })
      ).segments;
    r.log(
      'info',
      `Imported ${total.backups} backups, ${total.segments} WAL files and ${total.instances} instances`,
    );
    return total;
  });
}

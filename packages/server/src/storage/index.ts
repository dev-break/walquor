import { JobError } from '../lib/errors.ts';
import { FilesystemStore } from './fs.ts';
import { S3Store } from './s3.ts';
import type { FilesystemConfig, ObjectStore, S3Config, StorageDescriptor } from './types.ts';

const cache = new Map<string, { sig: string; store: ObjectStore }>();
/** Opens a storage. S3 clients are cached because they own connection pools. */
export function openStore(d: StorageDescriptor, fsRoots: string[]): ObjectStore {
  if (d.kind === 'filesystem') return new FilesystemStore((d.config as FilesystemConfig).path, fsRoots);
  if (!d.secret)
    throw new JobError('no_credentials', `Storage ${d.name} has no credentials`, { retryable: false });
  const sig = JSON.stringify([d.config, d.secret]);
  const hit = cache.get(d.id);
  if (hit?.sig === sig) return hit.store;
  const store = new S3Store(d.config as S3Config, d.secret);
  if (cache.size > 200) cache.clear();
  cache.set(d.id, { sig, store });
  return store;
}

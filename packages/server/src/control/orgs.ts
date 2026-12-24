import type { Tx } from '../db/pool.ts';
import { conflict } from '../lib/errors.ts';
import { createManagedKey } from './keys.ts';
import type { Services } from './services.ts';

export const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'organization';

export async function createOrganization(s: Services, tx: Tx, name: string) {
  const slug = slugify(name);
  if ((await tx.query('select 1 from organizations where slug = $1', [slug])).rowCount)
    throw conflict('name_taken', 'An organization with this name already exists');
  const org = (
    await tx.query('insert into organizations(name, slug) values ($1,$2) returning *', [name, slug])
  ).rows[0];
  // Encryption is on from the first backup; there is no unencrypted mode to forget about.
  await createManagedKey(tx, s.box, org.id, 'Primary key');
  return org as { id: string; name: string; slug: string };
}
export const ensureDefaults = (s: Services) =>
  s.db.query(
    "insert into worker_pools(org_id, name, description) values (null, 'default', 'Workers bundled with this installation') on conflict do nothing",
  );

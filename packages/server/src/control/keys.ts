import { generateKeyPair } from '../crypto/age.ts';
import type { SecretBox } from '../crypto/secrets.ts';
import type { Queryable } from '../db/pool.ts';

export const keyContext = (orgId: string) => `encryption-key:${orgId}`;

export async function createManagedKey(q: Queryable, box: SecretBox, orgId: string, name: string) {
  const { identity, recipient } = await generateKeyPair();
  return (
    await q.query(
      `insert into encryption_keys(org_id, name, kind, recipient, identity_enc) values ($1,$2,'managed',$3,$4) returning id, name, kind, recipient, status, created_at`,
      [orgId, name, recipient, box.seal(identity, keyContext(orgId))],
    )
  ).rows[0];
}
/** Public keys for new backups: active managed keys and all active offline recovery recipients. */
export const activeRecipients = async (q: Queryable, orgId: string): Promise<string[]> =>
  (
    await q.query(
      "select recipient from encryption_keys where org_id = $1 and status = 'active' order by kind, created_at",
      [orgId],
    )
  ).rows.map((r) => r.recipient);
/** Private keys, including retired ones: old backups stay readable after rotation. */
export const identities = async (q: Queryable, box: SecretBox, orgId: string): Promise<string[]> =>
  (
    await q.query(
      'select identity_enc from encryption_keys where org_id = $1 and identity_enc is not null order by status, created_at desc',
      [orgId],
    )
  ).rows.map((r) => box.open(r.identity_enc, keyContext(orgId)));

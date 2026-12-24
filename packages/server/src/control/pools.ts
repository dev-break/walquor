import type { Queryable } from '../db/pool.ts';

/**
 * The pool for work that belongs to an organization but to no particular server: storage checks, catalog imports.
 * Once the organization has servers, only the pools of those servers are considered. Its storage credentials
 * must not wander to other workers just because its own are offline for a moment.
 */
export async function poolFor(q: Queryable, orgId: string): Promise<string> {
  const r = await q.query(
    `with c as (
       select p.id, p.name, p.org_id is null as shared,
         exists (select 1 from workers w where w.pool_id = p.id and w.revoked_at is null and w.last_seen_at > now() - interval '30 seconds') as online,
         exists (select 1 from instances i where i.pool_id = p.id and i.org_id = $1 and i.decommissioned_at is null) as used
       from worker_pools p where p.org_id = $1 or p.org_id is null)
     select id from c where used or not exists (select 1 from c where used)
     order by online desc, shared, name = 'default' desc, name limit 1`,
    [orgId],
  );
  return r.rows[0].id;
}

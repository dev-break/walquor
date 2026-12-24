import { createHash } from 'node:crypto';
import type { Queryable, Tx } from '../db/pool.ts';
import { Db } from '../db/pool.ts';
import { redact } from '../lib/redact.ts';
import { byCodeUnit } from '../lib/util.ts';

export interface Actor {
  type: 'user' | 'token' | 'worker' | 'system';
  id: string;
  name: string;
  ip?: string;
  requestId?: string;
}
export const SYSTEM: Actor = { type: 'system', id: 'system', name: 'Walquor' };

export interface AuditEntry {
  orgId: string | null;
  action: string;
  resourceType?: string;
  resourceId?: string;
  resourceName?: string;
  result?: 'success' | 'failure' | 'denied';
  detail?: Record<string, unknown>;
}
const canonical = (r: any) =>
  JSON.stringify([
    r.org_id,
    new Date(r.at).toISOString(),
    r.actor_type,
    r.actor_id,
    r.actor_name,
    r.action,
    r.resource_type,
    r.resource_id,
    r.resource_name,
    r.result,
    r.request_id,
    r.ip,
    sortKeys(r.detail),
  ]);
const sortKeys = (v: any): any =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort(byCodeUnit)
            .map((k) => [k, sortKeys(v[k])]),
        )
      : v;
const digest = (prev: string, row: any) =>
  createHash('sha256')
    .update(`${prev}\n${canonical(row)}`)
    .digest('hex');

/** Redacts every string on its own. Redacting serialized JSON could break it, and the entry would be lost. */
const scrub = (v: any): any =>
  typeof v === 'string'
    ? redact(v)
    : Array.isArray(v)
      ? v.map(scrub)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(JSON.parse(JSON.stringify(v))).map(([k, x]) => [
              k,
              /password|secret|token|passphrase|confirm/i.test(k) && typeof x === 'string'
                ? '[redacted]'
                : scrub(x),
            ]),
          )
        : v;

async function append(tx: Tx, actor: Actor, e: AuditEntry) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended('walquor:audit', 0))");
  const prev =
    (await tx.query('select hash from audit_log order by id desc limit 1')).rows[0]?.hash ?? 'genesis';
  const row = {
    org_id: e.orgId,
    at: new Date().toISOString(),
    actor_type: actor.type,
    actor_id: actor.id,
    actor_name: actor.name,
    action: e.action,
    resource_type: e.resourceType ?? '',
    resource_id: e.resourceId ?? '',
    resource_name: e.resourceName ?? '',
    result: e.result ?? 'success',
    request_id: actor.requestId ?? '',
    ip: actor.ip ?? '',
    detail: scrub(e.detail ?? {}),
  };
  await tx.query(
    `insert into audit_log(org_id, at, actor_type, actor_id, actor_name, action, resource_type, resource_id, resource_name, result, request_id, ip, detail, prev_hash, hash)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [...Object.values(row), prev, digest(prev, row)],
  );
}
/** Appends to the audit chain; inside a transaction the entry commits or rolls back with the change it describes. */
export const audit = (q: Db | Tx, actor: Actor, e: AuditEntry) =>
  q instanceof Db ? q.tx((tx) => append(tx, actor, e)) : append(q, actor, e);

/** Recomputes the hash chain. Returns the first entry whose content or position was altered. */
export async function verifyAuditChain(q: Queryable): Promise<{ entries: number; brokenAt: number | null }> {
  let prev = 'genesis';
  let last = 0;
  let n = 0;
  while (true) {
    const rows = (await q.query('select * from audit_log where id > $1 order by id limit 2000', [last])).rows;
    if (!rows.length) return { entries: n, brokenAt: null };
    for (const r of rows) {
      if (r.prev_hash !== prev || digest(prev, r) !== r.hash) return { entries: n, brokenAt: r.id };
      prev = r.hash;
      last = r.id;
      n++;
    }
  }
}

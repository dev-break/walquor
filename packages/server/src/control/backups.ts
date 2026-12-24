import type { Queryable } from '../db/pool.ts';
import { PolicySpec } from '../domain/spec.ts';
import { notFound } from '../lib/errors.ts';
import { enqueue } from './jobs.ts';

export async function enqueueBackup(
  q: Queryable,
  p: {
    orgId: string;
    instanceId: string;
    policyId: string;
    type: 'full' | 'incr' | 'diff';
    trigger: 'manual' | 'schedule' | 'system';
    requestedBy: string;
    dedupeKey?: string;
    runAt?: Date;
    databases?: string[];
    correlationId?: string;
  },
) {
  const r = (
    await q.query(
      'select i.pool_id, p.spec from instances i, policies p where i.id = $1 and p.id = $2 and i.org_id = $3 and p.org_id = $3',
      [p.instanceId, p.policyId, p.orgId],
    )
  ).rows[0];
  if (!r) throw notFound('Instance or policy');
  const spec = PolicySpec.parse(r.spec);
  return enqueue(q, {
    orgId: p.orgId,
    poolId: r.pool_id,
    type: 'backup',
    instanceId: p.instanceId,
    policyId: p.policyId,
    payload: { type: p.type, ...(p.databases ? { databases: p.databases } : {}) },
    conflictKey: `backup:${p.instanceId}`,
    dedupeKey: p.dedupeKey,
    runAt: p.runAt,
    trigger: p.trigger,
    requestedBy: p.requestedBy,
    priority: p.trigger === 'manual' ? 20 : 10,
    maxAttempts: spec.retries.attempts,
    retrySeconds: spec.retries.delaySeconds,
    timeoutSeconds: spec.timeoutSeconds,
    correlationId: p.correlationId,
  });
}

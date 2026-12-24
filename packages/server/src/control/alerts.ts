import type { Queryable } from '../db/pool.ts';

export interface AlertInput {
  orgId: string;
  /** One open alert exists per key; repeated occurrences only update it. */
  key: string;
  type: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  resource?: Record<string, unknown>;
}
const RANK = `case $1 when 'critical' then 3 when 'warning' then 2 else 1 end >= case c.min_severity when 'critical' then 3 when 'warning' then 2 else 1 end`;
const REMINDER_HOURS = 12;

async function fanOut(q: Queryable, orgId: string, alertId: string, severity: string, event: string) {
  await q.query(
    `insert into deliveries(channel_id, alert_id, event) select c.id, $2, $3 from channels c where c.org_id = $4 and c.enabled and ${RANK}`,
    [severity, alertId, event, orgId],
  );
}
export async function raise(q: Queryable, a: AlertInput) {
  const r = (
    await q.query(
      `insert into alerts(org_id, key, type, severity, title, message, resource, last_notified_at) values ($1,$2,$3,$4,$5,$6,$7,now())
       on conflict (org_id, key) where status = 'open' do update
         set occurrences = alerts.occurrences + 1, last_seen_at = now(), message = excluded.message, title = excluded.title, severity = excluded.severity, resource = excluded.resource
       returning id, (xmax = 0) as created, last_notified_at < now() - make_interval(hours => $8) as remind`,
      [
        a.orgId,
        a.key,
        a.type,
        a.severity,
        a.title,
        a.message.slice(0, 2000),
        JSON.stringify(a.resource ?? {}),
        REMINDER_HOURS,
      ],
    )
  ).rows[0];
  if (r.created) await fanOut(q, a.orgId, r.id, a.severity, 'opened');
  else if (r.remind) {
    await q.query('update alerts set last_notified_at = now() where id = $1', [r.id]);
    await fanOut(q, a.orgId, r.id, a.severity, 'reminder');
  }
}
export async function resolve(q: Queryable, orgId: string, key: string) {
  const r = (
    await q.query(
      "update alerts set status = 'resolved', resolved_at = now() where org_id = $1 and key = $2 and status = 'open' returning id, severity",
      [orgId, key],
    )
  ).rows[0];
  if (r) await fanOut(q, orgId, r.id, r.severity, 'resolved');
}
export const setAlert = (q: Queryable, active: boolean, a: AlertInput) =>
  active ? raise(q, a) : resolve(q, a.orgId, a.key);

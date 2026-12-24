export interface RetentionRules {
  keepLast?: number | null;
  keepDays?: number | null;
  daily?: number | null;
  weekly?: number | null;
  monthly?: number | null;
  /** Days of continuous point-in-time recovery. Without it WAL is kept from the oldest retained backup. */
  pitrDays?: number | null;
}
export interface RetentionBackup {
  id: string;
  parentId: string | null;
  mode: 'logical' | 'physical' | 'pgbackrest';
  at: string;
  startLsn: string | null;
  verified: boolean;
  hold: boolean;
  /** In use by a running restore, verification, copy or incremental backup. */
  pinned: boolean;
}
export interface RetentionPlan {
  keep: { id: string; reasons: string[] }[];
  remove: string[]; // children before parents
  /** WAL that ends at or before this LSN is no longer needed. Null: keep all WAL. */
  walFloorLsn: string | null;
}

const dayKey = (iso: string, tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
function weekKey(day: string) {
  const d = new Date(`${day}T00:00:00Z`);
  const wd = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - wd + 3);
  const first = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week =
    1 + Math.round(((d.getTime() - first.getTime()) / 86_400_000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
const cmpLsn = (a: string, b: string) => {
  const [ah, al] = a.split('/').map((x) => Number.parseInt(x, 16)) as [number, number];
  const [bh, bl] = b.split('/').map((x) => Number.parseInt(x, 16)) as [number, number];
  return ah - bh || al - bl;
};

/**
 * Plans cleanup of one storage for one instance and policy. Rules pick restore points;
 * everything a kept restore point depends on is kept with it. The newest backup and the
 * newest verified backup are never removed, whatever the rules say.
 */
export function planRetention(
  backups: RetentionBackup[],
  rules: RetentionRules,
  timezone: string,
  now = new Date(),
): RetentionPlan {
  const byId = new Map(backups.map((b) => [b.id, b]));
  const sorted = [...backups].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const reasons = new Map<string, Set<string>>();
  const keep = (b: RetentionBackup | undefined, why: string) => {
    if (!b) return;
    if (!reasons.has(b.id)) reasons.set(b.id, new Set());
    reasons.get(b.id)!.add(why);
  };
  const active = [rules.keepLast, rules.keepDays, rules.daily, rules.weekly, rules.monthly].some(
    (v) => (v ?? 0) > 0,
  );
  if (!active) for (const b of sorted) keep(b, 'no cleanup rule');
  keep(sorted[0], 'newest backup');
  keep(
    sorted.find((b) => b.verified),
    'newest verified backup',
  );
  for (const b of sorted) {
    if (b.hold) keep(b, 'held');
    if (b.pinned) keep(b, 'in use');
  }
  for (const b of sorted.slice(0, rules.keepLast ?? 0)) keep(b, 'last');
  if (rules.keepDays) {
    const cutoff = new Date(now.getTime() - rules.keepDays * 86_400_000).toISOString();
    for (const b of sorted) if (b.at >= cutoff) keep(b, `within ${rules.keepDays} days`);
  }
  const bucket = (n: number | null | undefined, key: (iso: string) => string, why: string) => {
    if (!n) return;
    const seen = new Set<string>();
    for (const b of sorted) {
      const k = key(b.at);
      if (seen.has(k)) continue;
      if (seen.size >= n) break;
      seen.add(k);
      keep(b, why);
    }
  };
  bucket(rules.daily, (t) => dayKey(t, timezone), 'daily');
  bucket(rules.weekly, (t) => weekKey(dayKey(t, timezone)), 'weekly');
  bucket(rules.monthly, (t) => dayKey(t, timezone).slice(0, 7), 'monthly');

  // The PITR window needs a base backup from before it starts.
  let anchor: RetentionBackup | undefined;
  if (rules.pitrDays) {
    const start = new Date(now.getTime() - rules.pitrDays * 86_400_000).toISOString();
    const physical = sorted.filter((b) => b.mode === 'physical');
    anchor = physical.find((b) => b.at <= start) ?? physical.at(-1);
    keep(anchor, 'start of the recovery window');
    for (const b of physical) if (anchor && b.at >= anchor.at) keep(b, 'recovery window');
  }

  for (const id of [...reasons.keys()])
    for (let p = byId.get(id)?.parentId; p; p = byId.get(p)?.parentId)
      keep(byId.get(p), 'required by an incremental backup');

  const kept = sorted.filter((b) => reasons.has(b.id));
  const needWal = kept.filter(
    (b) => b.mode === 'physical' && b.startLsn && (!anchor || b.pinned || b.at >= anchor.at),
  );
  const floor = needWal.reduce<string | null>(
    (m, b) => (m === null || cmpLsn(b.startLsn!, m) < 0 ? b.startLsn! : m),
    null,
  );
  const depth = (b: RetentionBackup): number =>
    b.parentId && byId.has(b.parentId) ? 1 + depth(byId.get(b.parentId)!) : 0;
  return {
    keep: kept.map((b) => ({ id: b.id, reasons: [...reasons.get(b.id)!] })),
    remove: sorted
      .filter((b) => !reasons.has(b.id))
      .sort((a, b) => depth(b) - depth(a))
      .map((b) => b.id),
    walFloorLsn: floor,
  };
}

import { type PgTarget, withPg } from './connect.ts';

export interface Inspection {
  versionNum: number;
  version: string;
  systemIdentifier: string | null;
  timeline: number | null;
  inRecovery: boolean;
  tls: boolean;
  bootstrapUser: string;
  databases: { name: string; bytes: number; canConnect: boolean }[];
  totalBytes: number;
  tablespaces: number;
  role: {
    name: string;
    superuser: boolean;
    replication: boolean;
    createdb: boolean;
    readAll: boolean;
    monitor: boolean;
  };
  settings: Record<string, string | null>;
  walSegmentSize: number;
  replicationConnection: { ok: boolean; error?: string };
  slots: {
    name: string;
    type: string;
    active: boolean;
    walStatus: string | null;
    retainedBytes: number | null;
  }[];
  inspectedAt: string;
}

const SETTINGS = [
  'wal_level',
  'max_wal_senders',
  'max_replication_slots',
  'summarize_wal',
  'archive_mode',
  'archive_command',
  'max_slot_wal_keep_size',
  'wal_keep_size',
  'data_checksums',
  'idle_replication_slot_timeout',
  'archive_timeout',
  'full_page_writes',
  'synchronous_standby_names',
];

/** Read-only discovery. Nothing on the server is changed. */
export async function inspect(t: PgTarget): Promise<Inspection> {
  const out = await withPg(t, { app: 'walquor-inspect' }, async (c) => {
    const base = (
      await c.query(`select current_setting('server_version_num')::int as num, current_setting('server_version') as ver,
        pg_is_in_recovery() as rec, coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false) as tls,
        (select rolname from pg_roles where oid = 10) as boot,
        (select count(*)::int from pg_tablespace where spcname not in ('pg_default','pg_global')) as spc,
        (select setting::bigint from pg_settings where name = 'wal_segment_size') as seg`)
    ).rows[0];
    const role = (
      await c.query(`select rolname as name, rolsuper as superuser, rolreplication as replication, rolcreatedb as createdb,
        (rolsuper or exists (select 1 from pg_roles r where r.rolname = 'pg_read_all_data' and pg_has_role(current_user, r.oid, 'member'))) as "readAll",
        (rolsuper or exists (select 1 from pg_roles r where r.rolname = 'pg_monitor' and pg_has_role(current_user, r.oid, 'member'))) as monitor
        from pg_roles where rolname = current_user`)
    ).rows[0];
    const databases = (
      await c.query(
        `select datname as name, has_database_privilege(datname, 'CONNECT') as "canConnect",
        case when has_database_privilege(datname, 'CONNECT') or $1 then pg_database_size(oid) else 0 end::bigint as bytes
        from pg_database where not datistemplate and datallowconn order by datname`,
        [role.monitor],
      )
    ).rows;
    const settings: Record<string, string | null> = Object.fromEntries(SETTINGS.map((s) => [s, null]));
    for (const r of (await c.query('select name, setting from pg_settings where name = any($1)', [SETTINGS]))
      .rows)
      settings[r.name] = r.setting;
    if (settings.archive_command) settings.archive_command = '(set)';
    const slots = (
      await c.query(`select slot_name as name, slot_type as type, active, wal_status as "walStatus",
        case when restart_lsn is null then null else
          pg_wal_lsn_diff(case when pg_is_in_recovery() then pg_last_wal_receive_lsn() else pg_current_wal_lsn() end, restart_lsn)::bigint end as "retainedBytes"
        from pg_replication_slots order by slot_name`)
    ).rows;
    const sysid = await c
      .query('select system_identifier::text as id from pg_control_system()')
      .then((r) => r.rows[0].id as string)
      .catch(() => null);
    return { base, role, databases, settings, slots, sysid };
  });
  let replicationConnection: Inspection['replicationConnection'];
  let systemIdentifier = out.sysid;
  let timeline: number | null = null;
  try {
    const id = await identifySystem(t);
    systemIdentifier = id.systemIdentifier;
    timeline = id.timeline;
    replicationConnection = { ok: true };
  } catch (e: any) {
    replicationConnection = { ok: false, error: e.message };
  }
  const num = (v: any) => Number(v ?? 0);
  return {
    versionNum: out.base.num,
    version: out.base.ver,
    systemIdentifier,
    timeline,
    inRecovery: out.base.rec,
    tls: out.base.tls,
    bootstrapUser: out.base.boot,
    databases: out.databases.map((d) => ({ ...d, bytes: num(d.bytes) })),
    totalBytes: out.databases.reduce((s, d) => s + num(d.bytes), 0),
    tablespaces: out.base.spc,
    role: out.role,
    settings: out.settings,
    walSegmentSize: num(out.base.seg) || 16 * 1024 * 1024,
    replicationConnection,
    slots: out.slots.map((s) => ({
      ...s,
      retainedBytes: s.retainedBytes === null ? null : num(s.retainedBytes),
    })),
    inspectedAt: new Date().toISOString(),
  };
}

export const identifySystem = (t: PgTarget) =>
  withPg(t, { replication: true, app: 'walquor-inspect' }, async (c) => {
    const r = (await c.query('IDENTIFY_SYSTEM')).rows[0];
    return { systemIdentifier: String(r.systemid), timeline: Number(r.timeline), xlogpos: String(r.xlogpos) };
  });
/** Content of `<timeline>.history` as the server knows it. */
export const timelineHistory = (t: PgTarget, timeline: number) =>
  withPg(t, { replication: true, app: 'walquor-inspect' }, async (c) => {
    const r = (await c.query(`TIMELINE_HISTORY ${Math.trunc(timeline)}`)).rows[0];
    return Buffer.isBuffer(r.content) ? r.content.toString('utf8') : String(r.content);
  });

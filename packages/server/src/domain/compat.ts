import type { Inspection } from '../pg/inspect.ts';

export type Mode = 'logical' | 'physical' | 'pgbackrest';
export interface Check {
  id: string;
  level: 'ok' | 'warning' | 'error';
  title: string;
  detail: string;
  /** Statements or configuration lines the administrator can apply. Walquor never runs them on its own. */
  fix?: string;
  needsRestart?: boolean;
}
export const SUPPORTED_MAJORS = [14, 15, 16, 17, 18, 19];
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Compares a server's configuration with what a backup mode requires. */
export function checkCompatibility(
  i: Inspection,
  mode: Mode,
  o: { wal?: boolean; incremental?: boolean } = {},
): Check[] {
  const out: Check[] = [];
  const major = Math.floor(i.versionNum / 10000);
  const add = (
    id: string,
    ok: boolean,
    title: string,
    okText: string,
    bad: Partial<Check> & { detail: string },
  ) => out.push(ok ? { id, level: 'ok', title, detail: okText } : { id, level: 'error', title, ...bad });
  const s = i.settings;
  const role = ident(i.role.name);

  add('version', SUPPORTED_MAJORS.includes(major), 'PostgreSQL version', `PostgreSQL ${i.version}`, {
    detail: `PostgreSQL ${major} is outside the tested range (${SUPPORTED_MAJORS[0]}–${SUPPORTED_MAJORS.at(-1)}).`,
  });
  if (major === 14)
    out.push({
      id: 'version-eol',
      level: 'warning',
      title: 'End of life',
      detail: 'PostgreSQL 14 stopped receiving fixes in November 2026. Plan an upgrade.',
    });
  if (!i.tls)
    out.push({
      id: 'tls',
      level: 'warning',
      title: 'Connection is not encrypted',
      detail:
        'Data and credentials cross the network in clear text. Enable TLS on the server and use sslmode verify-full.',
    });

  if (mode === 'logical') {
    const denied = i.databases.filter((d) => !d.canConnect).map((d) => d.name);
    add('read', i.role.readAll || i.role.superuser, 'Read access', 'The role can read all data', {
      level: 'warning',
      detail: 'The role is not a member of pg_read_all_data; pg_dump fails on objects it cannot read.',
      fix: `GRANT pg_read_all_data TO ${role};`,
    });
    if (denied.length)
      out.push({
        id: 'connect',
        level: 'warning',
        title: 'Database access',
        detail: `No CONNECT privilege on: ${denied.join(', ')}`,
        fix: denied.map((d) => `GRANT CONNECT ON DATABASE ${ident(d)} TO ${role};`).join('\n'),
      });
    out.push({
      id: 'pitr',
      level: 'warning',
      title: 'No point-in-time recovery',
      detail:
        'Logical backups restore only to the moment the dump started. Use a physical policy with WAL archiving for PITR.',
    });
    return out;
  }

  add(
    'wal-level',
    ['replica', 'logical'].includes(s.wal_level ?? ''),
    'wal_level',
    `wal_level = ${s.wal_level}`,
    {
      detail: `wal_level is ${s.wal_level}; physical backups need replica or logical.`,
      fix: 'ALTER SYSTEM SET wal_level = replica;',
      needsRestart: true,
    },
  );
  if (mode === 'pgbackrest') {
    add(
      'archive-mode',
      s.archive_mode === 'on' || s.archive_mode === 'always',
      'archive_mode',
      'WAL archiving is enabled on the server',
      {
        detail:
          'pgBackRest needs archive_mode = on and an archive_command that calls pgbackrest archive-push.',
        fix: "ALTER SYSTEM SET archive_mode = on;\nALTER SYSTEM SET archive_command = 'pgbackrest --stanza=<stanza> archive-push %p';",
        needsRestart: true,
      },
    );
    return out;
  }

  add(
    'replication-role',
    i.role.replication || i.role.superuser,
    'REPLICATION attribute',
    'The role may use the replication protocol',
    {
      detail: 'pg_basebackup and pg_receivewal need a role with REPLICATION.',
      fix: `ALTER ROLE ${role} REPLICATION;`,
    },
  );
  add(
    'replication-hba',
    i.replicationConnection.ok,
    'Replication connection',
    'A replication connection was opened successfully',
    {
      detail: `A replication connection failed: ${i.replicationConnection.error ?? 'unknown error'}`,
      fix: `# pg_hba.conf – replace the address with the worker's network, then: SELECT pg_reload_conf();\nhostssl  replication  ${i.role.name}  10.0.0.0/8  scram-sha-256`,
    },
  );
  const senders = Number(s.max_wal_senders ?? 0);
  add('wal-senders', senders >= 3, 'max_wal_senders', `max_wal_senders = ${senders}`, {
    detail: `max_wal_senders is ${senders}; a base backup and a WAL stream need two connections plus one spare.`,
    fix: 'ALTER SYSTEM SET max_wal_senders = 10;',
    needsRestart: true,
  });
  add('tablespaces', i.tablespaces === 0, 'Tablespaces', 'Only default tablespaces are used', {
    detail: `The cluster has ${i.tablespaces} additional tablespace(s). Streaming physical backup supports only the default ones; use the pgBackRest mode.`,
  });
  if (o.incremental) {
    add('incremental-version', major >= 17, 'Incremental backup', 'Native incremental backup is available', {
      detail: `Native incremental backups need PostgreSQL 17 or newer; this server runs ${major}.`,
    });
    if (major >= 17)
      add('summarize-wal', s.summarize_wal === 'on', 'summarize_wal', 'WAL summaries are enabled', {
        detail: 'Incremental backups need WAL summaries. No restart is required.',
        fix: 'ALTER SYSTEM SET summarize_wal = on;\nSELECT pg_reload_conf();',
      });
  }
  if (o.wal) {
    add('primary', !i.inRecovery, 'Primary server', 'The server is a primary', {
      detail: 'The server is a standby. Continuous WAL archiving must be attached to the primary.',
    });
    const free =
      Number(s.max_replication_slots ?? 0) - i.slots.filter((x) => !x.name.startsWith('walquor_')).length;
    add('slots', free >= 1, 'max_replication_slots', `max_replication_slots = ${s.max_replication_slots}`, {
      detail: 'No free replication slot is available.',
      fix: 'ALTER SYSTEM SET max_replication_slots = 10;',
      needsRestart: true,
    });
    add('monitor', i.role.monitor, 'Monitoring access', 'The role can read replication statistics', {
      level: 'warning',
      detail: 'Without pg_monitor some WAL statistics are hidden.',
      fix: `GRANT pg_monitor TO ${role};`,
    });
    if (major >= 13 && Number(s.max_slot_wal_keep_size ?? -1) < 0)
      out.push({
        id: 'slot-limit',
        level: 'warning',
        title: 'max_slot_wal_keep_size is unlimited',
        detail:
          'If Walquor cannot store WAL for a long time, the slot keeps WAL on the source until its disk is full. A limit protects the database; exceeding it creates a gap that needs a new base backup.',
        fix: "ALTER SYSTEM SET max_slot_wal_keep_size = '50GB';\nSELECT pg_reload_conf();",
      });
    if (Number(s.idle_replication_slot_timeout ?? 0) > 0)
      out.push({
        id: 'slot-timeout',
        level: 'warning',
        title: 'idle_replication_slot_timeout is set',
        detail:
          'Walquor holds its slot without attaching to it. The server may invalidate the slot when this timeout passes without activity.',
      });
    if (s.synchronous_standby_names?.includes('*'))
      out.push({
        id: 'sync-names',
        level: 'warning',
        title: 'synchronous_standby_names contains *',
        detail:
          'The WAL receiver could be chosen as a synchronous standby. List real standby names instead of *.',
      });
  }
  return out;
}
export const blocking = (checks: Check[]) => checks.filter((c) => c.level === 'error');

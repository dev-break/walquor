-- Walquor metadata schema. Timestamps are timestamptz (UTC); WAL positions use the native pg_lsn type.

create table organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  created_at timestamptz not null default now()
);

create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  name text not null default '',
  password_hash text,
  oidc_subject text unique,
  is_superadmin boolean not null default false,
  disabled boolean not null default false,
  shared boolean not null default false, -- a public demo account: no password change, no session details
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);
create unique index users_email on users (lower(email));

create table memberships (
  user_id uuid not null references users on delete cascade,
  org_id uuid not null references organizations on delete cascade,
  role text not null check (role in ('viewer','operator','admin','owner')),
  primary key (user_id, org_id)
);

-- Membership needs the consent of the invited person: whoever accepts must own the account.
create table invitations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  email text not null,
  role text not null check (role in ('viewer','operator','admin','owner')),
  shared boolean not null default false,
  token_hash text not null unique,
  invited_by text not null default '',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  user_id uuid not null references users on delete cascade,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ip text, user_agent text
);

create table api_tokens (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  name text not null,
  prefix text not null,
  token_hash text not null unique,
  role text not null check (role in ('viewer','operator','admin')),
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table login_attempts (key text not null, at timestamptz not null default now());
create index login_attempts_key on login_attempts (key, at);

create table settings (key text primary key, value jsonb not null, updated_at timestamptz not null default now());

create table encryption_keys (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  name text not null,
  -- managed: Walquor stores the private key. recovery: only the public recipient is known here.
  kind text not null check (kind in ('managed','recovery')),
  recipient text not null,
  identity_enc text,
  status text not null default 'active' check (status in ('active','retired')),
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  unique (org_id, recipient)
);

create table worker_pools (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organizations on delete cascade, -- null: shared by all organizations
  name text not null,
  description text not null default '',
  created_at timestamptz not null default now()
);
create unique index worker_pools_name on worker_pools (coalesce(org_id, '00000000-0000-0000-0000-000000000000'::uuid), name);

create table worker_enrollments (
  id uuid primary key default gen_random_uuid(),
  pool_id uuid not null references worker_pools on delete cascade,
  token_hash text not null unique,
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  max_uses int not null default 1,
  uses int not null default 0
);

create table workers (
  id uuid primary key default gen_random_uuid(),
  pool_id uuid not null references worker_pools on delete cascade,
  name text not null,
  token_hash text unique,
  embedded boolean not null default false,
  version text not null default '',
  capabilities jsonb not null default '{}',
  stats jsonb not null default '{}',
  draining boolean not null default false,
  registered_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  unique (pool_id, name)
);

create table storages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  name text not null,
  kind text not null check (kind in ('filesystem','s3')),
  config jsonb not null,
  secret_enc text,
  site text not null default '', -- free-form failure domain / region label
  status text not null default 'unknown' check (status in ('unknown','healthy','unavailable')),
  last_error text,
  last_checked_at timestamptz,
  recovered_at timestamptz, -- end of the last known outage
  capabilities jsonb not null default '{}',
  free_bytes bigint,
  min_free_bytes bigint not null default 0,
  created_at timestamptz not null default now(),
  unique (org_id, name)
);

create table groups (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  name text not null,
  kind text not null default 'project' check (kind in ('project','environment','region','branch','other')),
  unique (org_id, kind, name)
);

create table instances (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  pool_id uuid not null references worker_pools,
  name text not null,
  host text not null,
  port int not null check (port between 1 and 65535),
  dbname text not null default 'postgres',
  username text not null,
  secret_enc text not null,
  sslmode text not null default 'prefer' check (sslmode in ('disable','prefer','require','verify-ca','verify-full')),
  ssl_root_cert text,
  protected boolean not null default false, -- refuses to be a restore target
  paused boolean not null default false,
  decommissioned_at timestamptz,
  status text not null default 'unknown' check (status in ('unknown','online','unreachable')),
  last_error text,
  last_seen_at timestamptz,
  last_checked_at timestamptz,
  server_version_num int,
  system_identifier text,
  size_bytes bigint,
  inspection jsonb not null default '{}',
  rpo_target_seconds int not null default 900 check (rpo_target_seconds > 0),
  rto_target_seconds int not null default 7200 check (rto_target_seconds > 0),
  checks jsonb not null default '[]',        -- SQL assertions run after a test restore
  engine_config jsonb not null default '{}', -- pgBackRest stanza settings (no secrets)
  engine_secret_enc text,
  created_at timestamptz not null default now(),
  unique (org_id, name)
);

create table group_members (
  group_id uuid not null references groups on delete cascade,
  instance_id uuid not null references instances on delete cascade,
  primary key (group_id, instance_id)
);

create table policies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  name text not null,
  mode text not null check (mode in ('logical','physical','pgbackrest')),
  enabled boolean not null default true,
  spec jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, name)
);

create table policy_destinations (
  policy_id uuid not null references policies on delete cascade,
  storage_id uuid not null references storages,
  position int not null,
  retention jsonb not null default '{}',
  primary key (policy_id, storage_id)
);

create table policy_assignments (
  id uuid primary key default gen_random_uuid(),
  policy_id uuid not null references policies on delete cascade,
  instance_id uuid references instances on delete cascade,
  group_id uuid references groups on delete cascade,
  databases text[], -- logical mode: null means every database
  check ((instance_id is null) <> (group_id is null))
);
create unique index policy_assignments_unique on policy_assignments (policy_id, coalesce(instance_id, group_id));

-- One row per (policy, instance, kind); reconciled from assignments by the scheduler.
create table schedules (
  id uuid primary key default gen_random_uuid(),
  policy_id uuid not null references policies on delete cascade,
  instance_id uuid not null references instances on delete cascade,
  kind text not null check (kind in ('full','incr','diff','verify')),
  cron text not null,
  timezone text not null default 'UTC',
  next_run_at timestamptz not null,
  last_run_at timestamptz,
  last_job_id uuid,
  unique (policy_id, instance_id, kind)
);
create index schedules_due on schedules (next_run_at);

create table jobs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  pool_id uuid not null references worker_pools,
  type text not null,
  instance_id uuid references instances on delete cascade,
  policy_id uuid references policies on delete set null,
  payload jsonb not null default '{}',
  status text not null default 'queued' check (status in ('queued','running','succeeded','failed','cancelled')),
  priority int not null default 0,
  run_at timestamptz not null default now(),
  attempt int not null default 0,
  max_attempts int not null default 3,
  retry_seconds int not null default 60,
  timeout_seconds int not null default 86400,
  conflict_key text,
  dedupe_key text unique,
  worker_id uuid references workers on delete set null,
  -- Fencing token: grows on every claim. Writes from an older holder are rejected.
  fence bigint not null default 0,
  lease_expires_at timestamptz,
  cancel_requested boolean not null default false,
  stage text not null default '',
  progress jsonb not null default '{}',
  result jsonb,
  error_code text, error_message text, error_hint text,
  trigger text not null default 'manual' check (trigger in ('manual','schedule','system')),
  requested_by text not null default '',
  correlation_id text not null default '',
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index jobs_claim on jobs (pool_id, priority desc, run_at) where status = 'queued';
create index jobs_running on jobs (lease_expires_at) where status = 'running';
create index jobs_org on jobs (org_id, created_at desc);
create index jobs_instance on jobs (instance_id, created_at desc);
-- Hard guarantee against two conflicting operations running at once, independent of application logic.
create unique index jobs_conflict on jobs (conflict_key) where status = 'running' and conflict_key is not null;

create table job_events (
  id bigint generated always as identity primary key,
  job_id uuid not null references jobs on delete cascade,
  at timestamptz not null default now(),
  attempt int not null default 0,
  level text not null default 'info' check (level in ('info','warn','error')),
  stage text not null default '',
  message text not null
);
create index job_events_job on job_events (job_id, id);

create table backups (
  id uuid primary key,
  org_id uuid not null references organizations on delete cascade,
  instance_id uuid not null references instances,
  policy_id uuid references policies on delete set null,
  job_id uuid references jobs on delete set null,
  mode text not null check (mode in ('logical','physical','pgbackrest')),
  type text not null check (type in ('full','incr','diff')),
  parent_id uuid references backups,
  status text not null default 'running' check (status in ('running','available','failed','deleting','deleted')),
  verification text not null default 'unverified' check (verification in ('unverified','verified','failed')),
  verified_at timestamptz,
  server_version_num int,
  system_identifier text,
  timeline int,
  start_lsn pg_lsn,
  stop_lsn pg_lsn,
  consistent_at timestamptz,       -- source time at which the backup is certainly consistent; earliest PITR target
  covers_until timestamptz,        -- every commit up to this source time is in the backup itself
  manifest jsonb not null default '{}', -- same document as backup.json in storage
  source_bytes bigint not null default 0,
  stored_bytes bigint not null default 0,
  hold boolean not null default false,
  hold_reason text,
  imported boolean not null default false,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  deleted_at timestamptz
);
create index backups_instance on backups (instance_id, started_at desc);
create index backups_parent on backups (parent_id);

create table backup_copies (
  backup_id uuid not null references backups on delete cascade,
  storage_id uuid not null references storages,
  status text not null check (status in ('writing','available','missing','corrupt','deleting','deleted','retained')),
  bytes bigint not null default 0,
  verification text not null default 'unverified' check (verification in ('unverified','verified','failed')),
  verified_at timestamptz,
  detail text,
  updated_at timestamptz not null default now(),
  primary key (backup_id, storage_id)
);

-- Backups in use by a running restore, verification, copy or child backup cannot be cleaned up.
create table backup_pins (
  backup_id uuid not null references backups on delete cascade,
  job_id uuid not null references jobs on delete cascade,
  primary key (backup_id, job_id)
);

create table wal_streams (
  instance_id uuid primary key references instances on delete cascade,
  policy_id uuid not null references policies on delete cascade,
  desired boolean not null default true,
  slot_name text not null,
  status text not null default 'starting' check (status in ('starting','streaming','stalled','error','gap','stopped')),
  worker_id uuid references workers on delete set null,
  epoch bigint not null default 0,
  lease_expires_at timestamptz,
  config_signature text, -- configuration the current owner started with
  segment_size int not null default 16777216,
  system_identifier text,
  timeline int,
  resume_timeline int,
  resume_lsn pg_lsn,          -- first position not yet stored as a complete segment
  source_lsn pg_lsn,          -- flushed on the source
  received_lsn pg_lsn,        -- fsynced on the worker
  durable_lsn pg_lsn,         -- acknowledged by backup storage
  recoverable_at timestamptz, -- source time covered by durable_lsn
  sampled_at timestamptz,
  slot_wal_status text,
  slot_retained_bytes bigint,
  pending_segments int not null default 0,
  bytes_per_second double precision not null default 0,
  error text,
  error_since timestamptz,
  updated_at timestamptz not null default now()
);

create table wal_objects (
  id bigint generated always as identity primary key,
  instance_id uuid not null references instances on delete cascade,
  kind text not null check (kind in ('segment','partial','history')),
  timeline int not null,
  segno bigint not null default 0,
  end_lsn pg_lsn,
  sha256 text not null,           -- of the plaintext WAL bytes
  covers_until timestamptz,       -- every commit up to this source time is at or before end_lsn
  content text,                   -- history files only
  created_at timestamptz not null default now()
);
create unique index wal_objects_unique on wal_objects (instance_id, kind, timeline, segno);

create table wal_copies (
  wal_id bigint not null references wal_objects on delete cascade,
  storage_id uuid not null references storages,
  object_key text not null,
  bytes bigint not null,
  status text not null default 'available' check (status in ('available','corrupt','missing')),
  stored_at timestamptz not null default now(),
  primary key (wal_id, storage_id)
);
create index wal_copies_storage on wal_copies (storage_id);

create table wal_gaps (
  id bigint generated always as identity primary key,
  instance_id uuid not null references instances on delete cascade,
  from_lsn pg_lsn not null,
  to_lsn pg_lsn not null,
  detected_at timestamptz not null default now(),
  reason text not null
);

create table restores (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  instance_id uuid not null references instances,
  backup_id uuid not null references backups,
  job_id uuid references jobs on delete set null,
  kind text not null check (kind in ('restore','verify','drill')),
  target jsonb not null,           -- sandbox | directory | database | artifact
  recovery jsonb not null default '{}', -- { type: latest|time|lsn|immediate, value }
  storage_id uuid references storages,
  status text not null default 'queued' check (status in ('queued','running','succeeded','failed','cancelled')),
  report jsonb,
  duration_seconds double precision,
  requested_by text not null default '',
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index restores_instance on restores (instance_id, created_at desc);
create index restores_backup on restores (backup_id);

create table sandboxes (
  id uuid primary key,
  org_id uuid not null references organizations on delete cascade,
  restore_id uuid not null references restores on delete cascade,
  worker_id uuid references workers on delete set null,
  status text not null default 'running' check (status in ('running','stopping','stopped')),
  databases jsonb not null default '[]',
  secret_enc text,
  endpoint jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table objectives_history (
  instance_id uuid not null references instances on delete cascade,
  at timestamptz not null default now(),
  rpo_seconds double precision,
  primary key (instance_id, at)
);

create table channels (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  name text not null,
  kind text not null check (kind in ('telegram','email','webhook')),
  config jsonb not null default '{}',
  secret_enc text,
  enabled boolean not null default true,
  min_severity text not null default 'warning' check (min_severity in ('info','warning','critical')),
  created_at timestamptz not null default now(),
  unique (org_id, name)
);

create table alerts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations on delete cascade,
  key text not null, -- deduplication key, e.g. rpo:<instance>
  type text not null,
  severity text not null check (severity in ('info','warning','critical')),
  title text not null,
  message text not null,
  resource jsonb not null default '{}',
  status text not null default 'open' check (status in ('open','resolved')),
  occurrences int not null default 1,
  opened_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_notified_at timestamptz,
  resolved_at timestamptz
);
create unique index alerts_open on alerts (org_id, key) where status = 'open';
create index alerts_org on alerts (org_id, opened_at desc);

create table deliveries (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid not null references channels on delete cascade,
  alert_id uuid references alerts on delete cascade,
  event text not null check (event in ('opened','reminder','resolved','test')),
  status text not null default 'pending' check (status in ('pending','sent','failed')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index deliveries_due on deliveries (next_attempt_at) where status = 'pending';

create table audit_log (
  id bigint generated always as identity primary key,
  org_id uuid,
  at timestamptz not null default clock_timestamp(),
  actor_type text not null check (actor_type in ('user','token','worker','system')),
  actor_id text not null default '',
  actor_name text not null default '',
  action text not null,
  resource_type text not null default '',
  resource_id text not null default '',
  resource_name text not null default '',
  result text not null check (result in ('success','failure','denied')),
  request_id text not null default '',
  ip text not null default '',
  detail jsonb not null default '{}',
  prev_hash text not null,
  hash text not null
);
create index audit_org on audit_log (org_id, id desc);

-- Rows are append-only for the application role; the hash chain makes edits by anyone else detectable.
create function audit_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'audit_log is append-only';
end $$;
create trigger audit_no_change before update or delete on audit_log for each row execute function audit_immutable();
create trigger audit_no_truncate before truncate on audit_log for each statement execute function audit_immutable();

create table system_backups (
  id uuid primary key default gen_random_uuid(),
  storage_id uuid not null references storages on delete cascade,
  object_key text not null,
  bytes bigint not null default 0,
  sha256 text not null default '',
  status text not null check (status in ('running','available','failed')),
  error text,
  created_at timestamptz not null default now()
);

-- Compressed PostgreSQL backup manifests of physical backups. Keeping them here lets incremental
-- backups run without giving the worker a private decryption key.
create table backup_manifests (
  backup_id uuid primary key references backups on delete cascade,
  data bytea not null
);

-- Objects scheduled for deletion. Rows survive crashes, so cleanup resumes where it stopped.
create table deletions (
  id bigint generated always as identity primary key,
  org_id uuid not null references organizations on delete cascade,
  instance_id uuid not null references instances on delete cascade,
  storage_id uuid not null references storages,
  backup_id uuid references backups,
  object_key text not null,
  outcome text check (outcome in ('deleted','marker','locked','missing','error')),
  detail text,
  requested_by text not null default 'retention',
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index deletions_open on deletions (instance_id) where finished_at is null;

-- Oldest segment that retention keeps in a storage. Older WAL is not copied there again.
create table wal_floors (
  instance_id uuid not null references instances on delete cascade,
  storage_id uuid not null references storages on delete cascade,
  segno bigint not null,
  primary key (instance_id, storage_id)
);

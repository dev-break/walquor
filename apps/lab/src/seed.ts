import { type BranchKey, sql } from './infra.ts';

/** Entirely synthetic: names and notes are generated, no real person or institution is involved. */
const FIRST = [
  'Aigerim',
  'Daniyar',
  'Madina',
  'Timur',
  'Saule',
  'Arman',
  'Dana',
  'Yerlan',
  'Kamila',
  'Nurlan',
  'Zarina',
  'Alikhan',
];
const LAST = [
  'Test-Akhmetov',
  'Test-Bekova',
  'Test-Dosov',
  'Test-Ermekov',
  'Test-Iskakova',
  'Test-Kim',
  'Test-Omarov',
  'Test-Petrova',
  'Test-Sadykova',
  'Test-Tulegenov',
];
const REASON = [
  'Annual check-up',
  'Follow-up visit',
  'Vaccination',
  'Blood test',
  'Dental consultation',
  'Eye examination',
  'Physiotherapy',
];

export async function seedBranch(branch: BranchKey) {
  if ((await sql(branch, "select 1 from pg_database where datname = 'clinic_seed'", [], 'postgres')).length)
    return;
  await sql(branch, 'create database clinic', [], 'postgres').catch((e) => {
    if (e.code !== '42P04') throw e;
  });
  await sql(
    branch,
    `
    create table if not exists patients(id bigserial primary key, full_name text not null, born date not null, created_at timestamptz not null default now());
    create table if not exists appointments(id bigserial primary key, patient_id bigint not null references patients, starts_at timestamptz not null, reason text not null, note text not null, marker text, created_at timestamptz not null default clock_timestamp());
    create index if not exists appointments_patient on appointments(patient_id);
    create index if not exists appointments_marker on appointments(marker) where marker is not null;`,
  );
  await sql(branch, 'truncate appointments, patients restart identity');
  await sql(
    branch,
    `insert into patients(full_name, born) select ($1::text[])[1 + (random() * 11)::int] || ' ' || ($2::text[])[1 + (random() * 9)::int], date '1940-01-01' + (random() * 28000)::int from generate_series(1, 8000)`,
    [FIRST, LAST],
  );
  await sql(
    branch,
    `insert into appointments(patient_id, starts_at, reason, note, created_at) select 1 + (random() * 7999)::int, now() - random() * interval '700 days', ($1::text[])[1 + (random() * 6)::int], encode(sha256(random()::text::bytea), 'base64') || ' ' || md5(random()::text), now() - random() * interval '700 days' from generate_series(1, 90000)`,
    [REASON],
  );
  await sql(branch, 'vacuum analyze');
  await sql(branch, 'create database clinic_seed template clinic', [], 'postgres');
}
/** Restores the initial state after a session. */
export async function resetBranch(branch: BranchKey) {
  await sql(
    branch,
    "select pg_terminate_backend(pid) from pg_stat_activity where datname in ('clinic','clinic_seed') and pid <> pg_backend_pid()",
    [],
    'postgres',
  );
  await sql(branch, 'drop database if exists clinic with (force)', [], 'postgres');
  await sql(branch, 'create database clinic template clinic_seed', [], 'postgres');
}
export const counts = async (branch: BranchKey, marker: string) =>
  (
    await sql(
      branch,
      'select count(*)::int as total, count(*) filter (where marker = $1)::int as control, count(*) filter (where marker = $2)::int as late, clock_timestamp() as at from appointments',
      [`${marker}-control`, `${marker}-late`],
    )
  )[0] as { total: number; control: number; late: number; at: Date };

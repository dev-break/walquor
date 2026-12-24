// Reproducible acceptance test. Usage: node scripts/acceptance.mjs [GiB=20] [output=docs/results/acceptance]
//
// Starts deploy/acceptance, generates data and checks every criterion with real operations.
// The result is written as JSON; nothing is estimated or filled in by hand.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { generate } from './generate-data.mjs';

const gib = Number(process.argv[2] ?? 20);
const out = process.argv[3] ?? 'docs/results/acceptance';
const base = 'http://localhost:28080/api/v1';
const org = '/orgs/branches';
const t0 = Date.now();
const say = (t) => console.log(`${String(Math.round((Date.now() - t0) / 1000)).padStart(5)} s  ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dc = (...a) =>
  execFileSync('docker', ['compose', '--progress', 'quiet', '-f', 'deploy/acceptance/compose.yaml', ...a], {
    stdio: ['ignore', 'pipe', 'inherit'],
  }).toString();
let cookie = '';
const call = async (method, path, body) => {
  const r = await fetch(base + path, {
    method,
    headers: { cookie, 'x-walquor-request': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  const c = r.headers.getSetCookie()[0];
  if (c) cookie = c.split(';')[0];
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(j.error)}`);
  return j;
};
const api = (m, p, b) => call(m, org + p, b);
const until = async (what, fn, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
    const v = await fn().catch(() => null);
    if (v) return v;
  }
  throw new Error(`Timed out: ${what}`);
};
const job = async (id, ms = 3600_000) => {
  let stage = '';
  return until(
    `job ${id}`,
    async () => {
      const j = await api('GET', `/jobs/${id}?after=999999999`);
      if (j.stage !== stage) say(`  ${j.type}: ${(stage = j.stage)}`);
      return ['succeeded', 'failed', 'cancelled'].includes(j.status) && j;
    },
    ms,
  );
};
const good = async (id) => {
  const j = await job(id);
  if (j.status !== 'succeeded') throw new Error(`${j.type}: ${j.error_message}`);
  return j;
};
const port = (n) => 25430 + n;
const sql = async (n, text, db = 'clinic', params = []) => {
  const c = new pg.Client({ connectionString: `postgres://postgres:accept@127.0.0.1:${port(n)}/${db}` });
  await c.connect();
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
};
const seconds = (j) => (Date.parse(j.finished_at) - Date.parse(j.started_at)) / 1000;
const criteria = [];
const check = (name, passed, measured) => {
  criteria.push({ name, passed, measured });
  say(`${passed ? 'PASS' : 'FAIL'}  ${name}: ${measured}`);
};

dc('down', '-v'); // only this project's own containers and volumes
dc('up', '-d', '--build');
await until('Walquor', () => fetch('http://localhost:28080/health/ready').then((r) => r.ok), 120_000);
for (const n of [1, 2, 3]) await until(`branch ${n}`, () => sql(n, 'select 1', 'postgres'), 60_000);
await call('POST', '/setup', {
  token: 'accept-setup-token',
  email: 'accept@example.test',
  password: 'acceptance-password',
  organization: 'Branches',
});
for (const n of [1, 2, 3])
  await sql(n, 'create database clinic', 'postgres').catch((e) => {
    if (e.code !== '42P04') throw e;
  });
say(`Generating ${gib} GiB for branch 1`);
const data = await generate(`postgres://postgres:accept@127.0.0.1:${port(1)}/clinic`, gib, 8, (t) =>
  say(`  ${t}`),
);
await Promise.all(
  [2, 3].map((n) => generate(`postgres://postgres:accept@127.0.0.1:${port(n)}/clinic`, 0.1, 2, () => {})),
);

await fetch('http://localhost:28790/sim/message', {
  method: 'POST',
  body: JSON.stringify({ text: '/start', chat_id: 777 }),
});
await api('POST', '/channels', {
  name: 'tg',
  kind: 'telegram',
  config: { chatId: '777' },
  secret: { botToken: '777777:acceptance-token-acceptance' },
});
const storages = [];
for (const [name, endpoint] of [
  ['s3-a', 'http://s3-a:8333'],
  ['s3-b', 'http://s3-b:7070'],
]) {
  if (name === 's3-a') {
    dc(
      'exec',
      '-T',
      's3-a',
      'sh',
      '-c',
      'echo "s3.bucket.create -name walquor" | weed shell -master=localhost:9333',
    );
  }
  const r = await api('POST', '/storages', {
    name,
    kind: 's3',
    config: { endpoint, bucket: 'walquor', region: 'us-east-1' },
    secret: { accessKeyId: 'accept', secretAccessKey: 'accept-secret' },
  });
  await good(r.jobId);
  storages.push(r.id);
}
const inst = {};
for (const n of [1, 2, 3]) {
  const r = await api('POST', '/instances', {
    name: `Branch ${n}`,
    host: `branch-${n}`,
    port: 5432,
    username: 'postgres',
    password: 'accept',
    rpoTargetSeconds: 900,
    rtoTargetSeconds: 7200,
  });
  await good(r.jobId);
  inst[n] = r.id;
}
const spec = {
  timezone: 'Asia/Almaty',
  schedule: { full: '0 2 * * *', verify: '0 4 * * 0' },
  wal: { enabled: true, partialSeconds: 30 },
  compression: { level: 3, threads: 4 },
  retries: { attempts: 1 },
  parallelJobs: 4,
};
const policy = (
  await api('POST', '/policies', {
    name: 'Branches',
    mode: 'physical',
    spec,
    destinations: storages.map((storageId) => ({ storageId, retention: { keepLast: 7, pitrDays: 7 } })),
    assignments: Object.values(inst).map((instanceId) => ({ instanceId })),
  })
).id;
await until(
  'WAL streams',
  async () => (await api('GET', '/instances')).every((i) => i.protection.wal?.status === 'streaming'),
  60_000,
);
check('Three independent PostgreSQL servers are connected and stream WAL', true, '3 of 3 streaming');

say('Full backups of all branches');
const start = async (n, type) =>
  (await api('POST', `/instances/${inst[n]}/backups`, { policyId: policy, type })).jobId;
const [b1] = await Promise.all([1, 2, 3].map(async (n) => good(await start(n, 'full'))));
const full = { seconds: seconds(b1), sourceBytes: b1.result.sourceBytes, storedBytes: b1.result.storedBytes };
check(
  'Full backup',
  true,
  `${(full.sourceBytes / 2 ** 30).toFixed(2)} GiB in ${full.seconds.toFixed(0)} s, ${(full.sourceBytes / full.storedBytes).toFixed(2)}:1`,
);
await sql(1, "update results set note = 'changed' where id between 1000 and 60000");
const i1 = await good(await start(1, 'incr'));
check(
  'Incremental backup',
  i1.result.type === 'incr' && i1.result.storedBytes < full.storedBytes / 5,
  `${(i1.result.storedBytes / 2 ** 20).toFixed(0)} MiB in ${seconds(i1).toFixed(0)} s`,
);

// Point-in-time recovery of the large branch while the others keep serving.
await sql(1, 'create table if not exists control(id int primary key, note text)');
await sql(1, "insert into control select i, 'keep' from generate_series(1, 100) i");
await sleep(500);
const rows = Number((await sql(1, 'select count(*) as n from results'))[0].n);
const target = (await sql(1, 'select clock_timestamp() as t'))[0].t.toISOString();
await sleep(500);
await sql(1, 'delete from control');
await sql(1, 'delete from results where id % 50 = 0');
const after = (await sql(1, 'select clock_timestamp() as t'))[0].t.toISOString();
const tCommit = Date.now();
await until(
  'WAL coverage',
  async () => (await api('GET', `/instances/${inst[1]}/timeline`)).latestRecoverable >= after,
  600_000,
);
const lag = (Date.now() - tCommit) / 1000;
let probes = 0;
let errors = 0;
let stop = false;
const others = Promise.all(
  [2, 3].map(async (n) => {
    while (!stop) {
      probes++;
      await sql(n, 'select count(*) from patients').catch(() => errors++);
      await sleep(250);
    }
  }),
);
say('Recovering branch 1 to the moment before the deletion');
const r = await api('POST', `/instances/${inst[1]}/restores`, {
  recovery: { type: 'time', value: target },
  target: { kind: 'sandbox', keepMinutes: 0 },
  checks: [
    {
      name: 'All rows',
      database: 'clinic',
      sql: 'select count(*) from results',
      expect: { op: 'eq', value: rows },
    },
    {
      name: 'Control rows',
      database: 'clinic',
      sql: 'select count(*) from control',
      expect: { op: 'eq', value: 100 },
    },
    {
      name: 'Changed rows',
      database: 'clinic',
      sql: "select count(*) from results where note = 'changed'",
      expect: { op: 'eq', value: 59001 },
    },
  ],
});
const rj = await good(r.jobId);
stop = true;
await others;
const rep = rj.result.report;
check(
  'Point-in-time recovery restores exactly the chosen moment',
  rep.ok,
  rep.checks
    .filter((c) => c.kind === 'sql')
    .map((c) => c.detail)
    .join('; '),
);
check(
  `Recovery of the ${gib} GiB test database within 30 minutes`,
  gib >= 20 && rep.ok && rep.timings.totalSeconds <= 1800,
  `${rep.timings.totalSeconds} s for ${(rep.restoredBytes / 2 ** 30).toFixed(2)} GiB${gib < 20 ? ' (database smaller than required, criterion not confirmed)' : ''}`,
);
check(
  'Measured RTO within 2 hours',
  rep.ok && rep.timings.totalSeconds <= 7200,
  `${rep.timings.totalSeconds} s`,
);
check(
  'Other branches kept working during the recovery',
  errors === 0 && probes > 0,
  `${probes} queries, ${errors} errors`,
);

// Schedules: move the due time into the past instead of waiting for the night.
const meta = (q) => dc('exec', '-T', 'metadata', 'psql', '-U', 'walquor', '-tA', '-c', q).trim();
meta(
  `update schedules set next_run_at = now() - interval '1 second' where instance_id in ('${inst[2]}','${inst[3]}')`,
);
const sched = await until(
  'scheduled jobs',
  async () => {
    const l = (await api('GET', '/jobs?limit=200')).filter(
      (j) => j.trigger === 'schedule' && ['backup', 'verify'].includes(j.type),
    );
    return l.length >= 4 && l.every((j) => j.status === 'succeeded') && l;
  },
  300_000,
);
const next = meta(`select string_agg(distinct cron || ' ' || timezone, ', ') from schedules`);
check(
  'Daily backup and weekly test restore run by schedule',
  sched.filter((j) => j.type === 'verify').every((j) => j.result.report.ok),
  `${sched.filter((j) => j.type === 'backup').length} backups, ${sched.filter((j) => j.type === 'verify').length} verifications started by the scheduler (${next})`,
);

// RPO: sampled every 2 seconds under a steady write load.
say('Measuring RPO under load for 60 seconds');
const samples = [];
for (const end = Date.now() + 60_000; Date.now() < end; await sleep(2000)) {
  await sql(
    1,
    "insert into results(patient_id, taken_at, code, value, unit, device, note) select 1, now(), 'HGB', random() * 100, 'g/L', gen_random_uuid(), md5(random()::text) from generate_series(1, 2000)",
  );
  samples.push((await api('GET', `/instances/${inst[1]}`)).protection.objectives.rpo.estimatedSeconds);
}
check(
  'RPO within 15 minutes',
  samples.every((s) => s !== null && s <= 900),
  `at most ${Math.max(...samples).toFixed(0)} s in ${samples.length} samples; large deletion confirmed by storage after ${lag.toFixed(0)} s`,
);

say('Provoking a failed backup');
dc('stop', 'branch-3');
const tf = Date.now();
await start(3, 'full');
await until(
  'Telegram message',
  async () =>
    (await (await fetch('http://localhost:28790/sim/chat/777?format=text')).text()).includes(
      'Backup failed for Branch 3',
    ),
  300_000,
);
check(
  'Telegram message about a failed backup within 5 minutes',
  Date.now() - tf <= 300_000,
  `${((Date.now() - tf) / 1000).toFixed(0)} s`,
);
dc('start', 'branch-3');

const info = JSON.parse(execFileSync('docker', ['info', '--format', '{{json .}}']).toString());
const result = {
  generatedAt: new Date().toISOString(),
  requestedGiB: gib,
  criteria,
  environment: {
    host: `${process.platform} ${process.arch}`,
    docker: info.ServerVersion,
    cpus: info.NCPU,
    memoryGiB: +(info.MemTotal / 2 ** 30).toFixed(1),
    os: info.OperatingSystem,
    postgres: (await sql(1, 'show server_version', 'postgres'))[0].server_version,
    engine: 'pg_basebackup + pg_receivewal, zstd level 3 (4 threads), age',
    storage: 'SeaweedFS 4.59 and VersityGW 1.12.0 on the same disk',
    network: 'Docker bridge on one host; no real network distance',
  },
  database: { bytes: data.bytes, rows: data.rows },
  fullBackup: full,
  incrementalBackup: { seconds: seconds(i1), storedBytes: i1.result.storedBytes },
  recovery: { timings: rep.timings, restoredBytes: rep.restoredBytes, chain: rep.chain.length },
  rpoSamplesSeconds: samples.map((s) => +s.toFixed(1)),
  walConfirmationAfterDeletionSeconds: +lag.toFixed(1),
};
mkdirSync(out.replace(/\/[^/]+$/, ''), { recursive: true });
writeFileSync(`${out}.json`, `${JSON.stringify(result, null, 2)}\n`);
const failed = criteria.filter((c) => !c.passed).length;
say(failed ? `${failed} criteria not met` : 'All criteria met');
console.log(`Remove the environment with: docker compose -f deploy/acceptance/compose.yaml down -v`);
process.exit(failed ? 1 : 0);

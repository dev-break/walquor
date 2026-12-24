// Compares database sizes, modes and parallelism in the environment that scripts/acceptance.mjs left running.
// Usage: node scripts/benchmark.mjs [sizes in GiB, default 0.5,2] [output=docs/results/benchmark]
import { mkdirSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { branchUrl, password } from './acceptance-env.mjs';
import { generate } from './generate-data.mjs';

const sizes = (process.argv[2] ?? '0.5,2').split(',').map(Number);
const out = process.argv[3] ?? 'docs/results/benchmark';
let cookie = '';
const call = async (method, path, body) => {
  const r = await fetch(`http://localhost:28080/api/v1${path}`, {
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
const api = (m, p, b) => call(m, `/orgs/branches${p}`, b);
const job = async (id) => {
  for (;;) {
    const j = await api('GET', `/jobs/${id}?after=999999999`);
    if (j.status === 'succeeded') return j;
    if (['failed', 'cancelled'].includes(j.status)) throw new Error(j.error_message);
    await new Promise((r) => setTimeout(r, 300));
  }
};
await call('POST', '/login', { email: 'accept@example.test', password });
const inst = (await api('GET', '/instances')).find((i) => i.name === 'Branch 2');
const storage = (await api('GET', '/storages'))[0].id;
const url = branchUrl(2, 'clinic');
const runs = [];
for (const size of sizes) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('drop table if exists results');
  await c.end();
  await generate(url, size, 6, () => {});
  for (const [mode, threads] of [
    ['physical', 1],
    ['physical', 4],
    ['logical', 1],
    ['logical', 4],
  ]) {
    const p = await api('POST', '/policies', {
      name: `bench ${size} ${mode} ${threads} ${Date.now()}`,
      mode,
      spec: { compression: { level: 3, threads }, parallelJobs: threads, retries: { attempts: 1 } },
      destinations: [{ storageId: storage }],
      assignments: [{ instanceId: inst.id }],
    });
    const b = await job((await api('POST', `/instances/${inst.id}/backups`, { policyId: p.id })).jobId);
    const v = await job(
      (await api('POST', `/backups/${b.result.backupId}/verify`, { storageId: storage })).jobId,
    );
    const run = {
      mode,
      threads,
      sourceBytes: b.result.sourceBytes,
      storedBytes: b.result.storedBytes,
      backupSeconds: (Date.parse(b.finished_at) - Date.parse(b.started_at)) / 1000,
      restoreSeconds: v.result.report.timings.totalSeconds,
      ok: v.result.report.ok,
    };
    if (!run.ok) throw new Error('A test restore failed');
    runs.push(run);
    console.log(JSON.stringify(run));
    await api('DELETE', `/policies/${p.id}`);
  }
}
mkdirSync(out.replace(/\/[^/]+$/, ''), { recursive: true });
writeFileSync(`${out}.json`, `${JSON.stringify({ generatedAt: new Date().toISOString(), runs }, null, 2)}\n`);

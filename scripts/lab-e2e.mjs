// End-to-end check of a running lab: three visitors at once run the guided recovery and every failure exercise.
// Usage: node scripts/lab-e2e.mjs [http://localhost:8090] [--one-by-one]
// A public lab allows one visitor per address. Check it with --one-by-one.
const base = process.argv[2] ?? 'http://localhost:8090';
const oneByOne = process.argv.includes('--one-by-one');
const call = async (method, path, body) => {
  const r = await fetch(`${base}/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body && JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status });
  return j;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (who, text) =>
  console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s  ${who.padEnd(9)} ${text}`);
let failed = 0;
const ok = (who, cond, text) => {
  if (!cond) failed++;
  say(who, `${cond ? 'ok  ' : 'FAIL'} ${text}`);
};
async function run(s, who, path, body) {
  for (;;) {
    try {
      await call('POST', `/sessions/${s.id}/${path}`, body ?? {});
      break;
    } catch (e) {
      if (e.status !== 409) throw e;
      await sleep(1000); // a shared exercise of another visitor is running
    }
  }
  const name = path.split('/')[1];
  for (;;) {
    const v = await call('GET', `/sessions/${s.id}`);
    if (!v.busy) {
      if (v.error) {
        ok(
          who,
          false,
          `${name}: ${v.error.message}\n${v.log
            .slice(-8)
            .map((l) => `             ${l.text}`)
            .join('\n')}`,
        );
        return null;
      }
      return v.done[name];
    }
    await sleep(1000);
  }
}
async function guided(s, who, kind) {
  const b = await run(s, who, 'steps/backup');
  ok(who, b?.backupId, `backup in ${b?.seconds} s, ${b?.storedBytes} bytes stored`);
  const c = await run(s, who, 'steps/control');
  ok(who, c?.control === 10, 'ten control records');
  ok(who, (await run(s, who, 'steps/wal'))?.recoverableUntil >= c.at, 'WAL confirmed by storage');
  const m = await run(s, who, 'steps/mistake', { kind });
  ok(who, kind === 'delete' ? m?.total < c.total : m?.emptyNotes > 0, `mistake made (${kind})`);
  const r = await run(s, who, 'steps/recover', { at: m.before });
  ok(who, r?.report.ok, `recovered to ${m.before} in ${r?.report.timings.totalSeconds} s`);
  const bad = await run(s, who, 'steps/recover', { at: m.at });
  ok(
    who,
    bad && !bad.report.ok,
    'recovering to a moment after the mistake brings the damage back, and the report says so',
  );
}
const fault = async (s, who, name) => {
  const r = await run(s, who, `faults/${name}`);
  ok(who, r?.ok, `${name}: ${r?.summary ?? 'no result'}`);
};
const lab = await call('GET', '/lab');
if (!lab.ready) throw new Error('The lab is not ready');
const plan = {
  almaty: async (s, w) => {
    await guided(s, w, 'delete');
    await fault(s, w, 'corruption');
  },
  astana: async (s, w) => {
    await guided(s, w, 'update');
    await fault(s, w, 'database');
    await fault(s, w, 'verify');
  },
  shymkent: async (s, w) => {
    await run(s, w, 'steps/backup');
    await fault(s, w, 'storage');
    await fault(s, w, 'crash');
  },
};
const visit = async ([branch, fn]) => {
  const s = await call('POST', '/sessions', { branch });
  try {
    await fn(s, branch);
  } finally {
    await call('DELETE', `/sessions/${s.id}`).catch(() => {});
  }
};
if (oneByOne) for (const v of Object.entries(plan)) await visit(v);
else await Promise.all(Object.entries(plan).map(visit));
await call('POST', '/sessions', { branch: 'nowhere' }).then(
  () => ok('security', false, 'unknown branch accepted'),
  (e) => ok('security', e.status === 422, 'unknown branch refused'),
);
say('', failed ? `${failed} check(s) FAILED` : 'All checks passed');
process.exit(failed ? 1 : 0);

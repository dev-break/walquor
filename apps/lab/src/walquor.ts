import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { BRANCHES, CHAT, cfg, ORG, STORES, sleep } from './config.ts';
import { createBuckets, setupProxies } from './infra.ts';
import { seedBranch } from './seed.ts';

interface State {
  token: string;
  instances: Record<string, string>;
  storages: Record<string, string>;
  policy: string;
  slowPolicy: string;
}
/** Filled by bootstrap(). */
export const state = {} as State;

let cookie = '';
async function call(method: string, path: string, body?: unknown, token?: string): Promise<any> {
  const r = await fetch(`${cfg.walquor}/api/v1${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : { cookie, 'x-walquor-request': '1' }),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const set = r.headers.getSetCookie()[0];
  if (set) cookie = set.split(';')[0]!;
  const j: any = await r.json().catch(() => null);
  if (!r.ok)
    throw Object.assign(new Error(j?.error?.message ?? `HTTP ${r.status}`), {
      code: j?.error?.code,
      hint: j?.error?.hint,
    });
  return j;
}
/** The lab talks to Walquor only through its public API, like any other client. */
export const api = (method: string, path: string, body?: unknown) =>
  call(method, `/orgs/${ORG}${path}`, body, state.token);

async function retry<T>(what: string, fn: () => Promise<T>, times = 90): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e: any) {
      if (i >= times) throw new Error(`${what}: ${e.message}`);
      if (i % 10 === 0) console.log(`waiting for ${what}: ${e.message}`);
      await sleep(2000);
    }
  }
}

export async function bootstrap() {
  await retry('fault proxy', setupProxies);
  await retry('object storage', createBuckets);
  // Telegram delivers only to people who have written to the bot; the simulator enforces the same rule.
  await retry('Telegram simulator', () =>
    fetch(`${cfg.telegram}/sim/message`, {
      method: 'POST',
      body: JSON.stringify({ text: '/start', chat_id: Number(CHAT) }),
    }),
  );
  await Promise.all(BRANCHES.map((b) => retry(b.name, () => seedBranch(b.key))));
  await retry('Walquor', () => call('GET', '/status'));
  const saved = await readFile(cfg.stateFile, 'utf8')
    .then(JSON.parse)
    .catch(() => null);
  if (saved) {
    Object.assign(state, saved);
    await api('GET', '/instances');
    return;
  }
  const admin = { email: 'admin@lab.example', password: cfg.adminPassword };
  if ((await call('GET', '/status')).setupRequired)
    await call('POST', '/setup', {
      ...admin,
      token: cfg.setupToken,
      name: 'Lab',
      organization: 'Steppe Clinics',
    });
  else await call('POST', '/login', admin);
  const o = (p: string) => `/orgs/${ORG}${p}`;
  // Setup may have been interrupted before; look up what exists instead of failing on duplicates.
  const ensure = async (kind: string, name: string, body: object) =>
    (await call('GET', o(`/${kind}`))).find((x: any) => x.name === name)?.id ??
    (await call('POST', o(`/${kind}`), { name, ...body })).id;
  const token = (
    await call('POST', o('/tokens'), { name: `lab ${Date.now()}`, role: 'admin', expiresInDays: null })
  ).token;
  if (cfg.viewerPassword) {
    // One read-only account for all visitors. "shared" hides them from each other and forbids changing the password.
    const members = await call('GET', o('/members'));
    if (!members.some((m: any) => m.email === 'viewer@lab.example')) {
      const invitation = await call('POST', o('/invitations'), {
        email: 'viewer@lab.example',
        role: 'viewer',
        shared: true,
      });
      const admin = cookie;
      await call('POST', '/invitations/accept', {
        token: invitation.token,
        name: 'Lab visitor',
        password: cfg.viewerPassword,
      });
      cookie = admin;
    }
  }
  const pool = await ensure('pools', 'lab-workers', { description: 'Two workers that this lab can crash' });
  const enrollment = await call('POST', o(`/pools/${pool}/enrollments`), {
    maxUses: 20,
    expiresInHours: 720,
  });
  await mkdir(dirname(cfg.enrollFile), { recursive: true });
  await writeFile(cfg.enrollFile, enrollment.token);
  const storages: Record<string, string> = {};
  for (const [i, s] of STORES.entries())
    storages[s.key] = await ensure('storages', s.key, {
      kind: 's3',
      site: `Logical site ${'AB'[i]}`,
      config: {
        endpoint: `http://toxiproxy:${s.port}`,
        region: 'us-east-1',
        bucket: s.bucket,
        forcePathStyle: true,
      },
      secret: cfg.s3,
    });
  const instances: Record<string, string> = {};
  for (const b of BRANCHES)
    instances[b.key] = await ensure('instances', b.name, {
      host: 'toxiproxy',
      port: b.port,
      username: 'postgres',
      password: cfg.branchPassword,
      poolId: pool,
      rpoTargetSeconds: 900,
      rtoTargetSeconds: 7200,
      checks: [
        {
          name: 'Patients exist',
          database: 'clinic',
          sql: 'select count(*) from patients',
          expect: { op: 'gte', value: 8000 },
        },
        {
          name: 'Every appointment has a patient',
          database: 'clinic',
          sql: 'select count(*) from appointments a left join patients p on p.id = a.patient_id where p.id is null',
          expect: { op: 'eq', value: 0 },
        },
      ],
    });
  const assignments = Object.values(instances).map((instanceId) => ({ instanceId }));
  const keep = { keepLast: 4, pitrDays: 1 };
  const policy = await ensure('policies', 'Branches', {
    mode: 'physical',
    spec: {
      timezone: 'Asia/Almaty',
      schedule: { full: '0 2 * * *', incr: '0 */6 * * *', verify: '0 4 * * 0' },
      wal: { enabled: true, partialSeconds: 5, maxRetainedBytes: 512 * 1024 * 1024 },
      retries: { attempts: 2, delaySeconds: 5 },
      timeoutSeconds: 900,
    },
    destinations: Object.values(storages).map((storageId) => ({ storageId, retention: keep })),
    assignments,
  });
  const slowPolicy = await ensure('policies', 'Throttled for the crash exercise', {
    mode: 'physical',
    spec: { maxRateMBps: 8, retries: { attempts: 3, delaySeconds: 5 }, timeoutSeconds: 600 },
    destinations: [{ storageId: storages['storage-a'], retention: { keepLast: 1 } }],
    assignments,
  });
  await ensure('channels', 'Telegram (simulated)', {
    kind: 'telegram',
    config: { chatId: CHAT },
    secret: { botToken: '100000:lab-token-for-the-telegram-simulator' },
  });
  await ensure('channels', 'Email (Mailpit)', {
    kind: 'email',
    config: {
      host: 'mailpit',
      port: 1025,
      security: 'none',
      from: 'walquor@lab.example',
      to: ['oncall@lab.example'],
    },
  });
  Object.assign(state, { token, instances, storages, policy, slowPolicy });
  await mkdir(dirname(cfg.stateFile), { recursive: true });
  await writeFile(`${cfg.stateFile}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${cfg.stateFile}.tmp`, cfg.stateFile);
  for (const id of Object.values(instances)) await api('POST', `/instances/${id}/check`);
}

export async function waitJob(
  id: string,
  onEvent: (e: { at: string; level: string; message: string }) => void,
  limitMs = 300_000,
): Promise<any> {
  let after = 0;
  const end = Date.now() + limitMs;
  while (Date.now() < end) {
    const j = await api('GET', `/jobs/${id}?after=${after}`);
    for (const e of j.events) {
      after = e.id;
      onEvent(e);
    }
    if (['succeeded', 'failed', 'cancelled'].includes(j.status)) return j;
    await sleep(700);
  }
  throw new Error('The operation took longer than this lab allows');
}

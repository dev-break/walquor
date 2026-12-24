import { CreateBucketCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { BRANCHES, CHAT, cfg, STORES } from './config.ts';

export type BranchKey = (typeof BRANCHES)[number]['key'];
/** Direct connection used only to seed and change synthetic data; faults are injected on the proxied path. */
export async function sql(branch: BranchKey, text: string, params: unknown[] = [], database = 'clinic') {
  const b = BRANCHES.find((x) => x.key === branch)!;
  const c = new pg.Client({
    host: b.host,
    port: 5432,
    user: 'postgres',
    password: cfg.branchPassword,
    database,
    statement_timeout: 60_000,
    connectionTimeoutMillis: 5000,
  });
  c.on('error', () => {});
  await c.connect();
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
}

// ── Fault injection: a TCP proxy sits between Walquor and every branch and storage ─────────────
const tox = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${cfg.toxiproxy}${path}`, {
    method,
    headers: { 'user-agent': 'walquor-lab' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok && r.status !== 409) throw new Error(`toxiproxy ${path}: ${r.status}`);
};
export const setLink = (name: string, enabled: boolean) => tox('POST', `/proxies/${name}`, { enabled });
export async function setupProxies() {
  for (const b of BRANCHES)
    await tox('POST', '/proxies', {
      name: b.key,
      listen: `0.0.0.0:${b.port}`,
      upstream: `${b.host}:5432`,
      enabled: true,
    });
  for (const s of STORES)
    await tox('POST', '/proxies', {
      name: s.key,
      listen: `0.0.0.0:${s.port}`,
      upstream: s.upstream,
      enabled: true,
    });
  for (const n of [...BRANCHES, ...STORES]) await setLink(n.key, true);
}

export const s3 = (key: string) =>
  new S3Client({
    endpoint: `http://${STORES.find((s) => s.key === key)!.upstream}`,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: cfg.s3,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
export async function createBuckets() {
  for (const s of STORES)
    await s3(s.key)
      .send(new CreateBucketCommand({ Bucket: s.bucket }))
      .catch((e: any) => {
        if (!/BucketAlready/.test(e.name)) throw e;
      });
}
/** Overwrites 64 bytes in the middle of a stored object: silent corruption with unchanged size. */
export async function corrupt(store: string, key: string) {
  const c = s3(store);
  const Bucket = STORES.find((s) => s.key === store)!.bucket;
  const body = Buffer.from(
    await (await c.send(new GetObjectCommand({ Bucket, Key: key }))).Body!.transformToByteArray(),
  );
  const at = Math.floor(body.length / 2);
  for (let i = 0; i < 64; i++) body[at + i] = body[at + i]! ^ 0xff;
  await c.send(new PutObjectCommand({ Bucket, Key: key, Body: body }));
  return { offset: at, size: body.length };
}
/** The worker container's supervisor kills the worker process with SIGKILL and starts it again. */
export const killWorker = async (name: string) => {
  const r = await fetch(`http://${name}:9900/kill`, { method: 'POST' });
  if (!r.ok) throw new Error(`Supervisor of ${name} answered ${r.status}`);
};

export async function messages(): Promise<{ telegram: string[]; mail: { subject: string; at: string }[] }> {
  const [t, m] = await Promise.all([
    fetch(`${cfg.telegram}/sim/chat/${CHAT}`)
      .then((r) => r.json())
      .catch(() => null) as Promise<any>,
    fetch(`${cfg.mailpit}/api/v1/messages?limit=12`)
      .then((r) => r.json())
      .catch(() => null) as Promise<any>,
  ]);
  const list: any[] = Array.isArray(t) ? t : (t?.messages ?? t?.transcript ?? []);
  return {
    telegram: list
      .map((x) => String(x.text ?? ''))
      .filter((x) => x.startsWith('['))
      .slice(0, 12),
    mail: (m?.messages ?? []).map((x: any) => ({ subject: x.Subject, at: x.Created })),
  };
}

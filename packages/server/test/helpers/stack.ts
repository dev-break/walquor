import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.ts';
import { type Runtime, startRuntime } from '../../src/runtime.ts';
import { freePort, SourcePg, until } from './source.ts';

export const PASSWORD = 'integration-test-password';
export const SETUP_TOKEN = 'setup-token-for-tests';

/** One Walquor installation: a real metadata PostgreSQL and any number of server/worker runtimes in this process. */
export class Stack {
  meta!: SourcePg;
  dir!: string;
  url = '';
  cookie = '';
  org = 'test-org';
  runtimes: Runtime[] = [];
  readonly masterKey = randomBytes(32).toString('base64');

  static async create(env: Record<string, string> = {}, dir?: string) {
    const s = new Stack();
    s.dir = dir ?? (await mkdtemp('/tmp/stack-'));
    for (const d of ['a', 'b']) await mkdir(join(s.dir, 'backups', d), { recursive: true });
    s.meta = await SourcePg.create(18);
    await s.meta.sql('create database walquor');
    await s.launch({ WALQUOR_ROLE: 'all', ...env });
    const r = await fetch(`${s.url}/api/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: SETUP_TOKEN,
        email: 'owner@example.test',
        password: PASSWORD,
        organization: 'Test Org',
      }),
    });
    if (!r.ok) throw new Error(`setup failed: ${await r.text()}`);
    s.cookie = r.headers.getSetCookie()[0]!.split(';')[0]!;
    return s;
  }
  env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      WALQUOR_DATABASE_URL: `postgres://postgres:source-password-1@127.0.0.1:${this.meta.port}/walquor`,
      WALQUOR_MASTER_KEY: this.masterKey,
      WALQUOR_SETUP_TOKEN: SETUP_TOKEN,
      WALQUOR_EGRESS_ALLOW: '127.0.0.0/8',
      WALQUOR_FS_ROOTS: `${this.dir}/backups`,
      WALQUOR_HOST: '127.0.0.1',
      WALQUOR_SCHEDULER_TICK_MS: '500',
      WALQUOR_MONITOR_TICK_MS: '1000',
      WALQUOR_LEASE_SECONDS: '8',
      WALQUOR_METRICS_TOKEN: 'metrics-token',
      ...extra,
    };
  }
  async launch(extra: Record<string, string> = {}): Promise<Runtime> {
    const n = this.runtimes.length;
    const port = await freePort();
    const rt = await startRuntime(
      loadConfig(
        this.env({
          WALQUOR_DATA_DIR: join(this.dir, `data-${n}-${port}`),
          WALQUOR_WORKER_NAME: `worker-${n}`,
          WALQUOR_PORT: String(port),
          ...extra,
        }),
      ),
    );
    this.runtimes.push(rt);
    if (rt.url && !this.url) this.url = rt.url;
    return rt;
  }
  raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    return fetch(`${this.url}${path}`, {
      method,
      headers: {
        cookie: this.cookie,
        'x-walquor-request': '1',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.raw(method, `/api/v1/orgs/${this.org}${path}`, body);
    const j: any = await r.json();
    if (!r.ok)
      throw Object.assign(new Error(`${method} ${path}: ${r.status} ${JSON.stringify(j)}`), {
        status: r.status,
        code: j.error?.code,
      });
    return j as T;
  }
  async job(id: string, ms = 25_000): Promise<any> {
    let j: any;
    await until(
      `job ${id}`,
      async () =>
        ['succeeded', 'failed', 'cancelled'].includes((j = await this.api('GET', `/jobs/${id}`)).status),
      ms,
    ).catch((e) => {
      throw new Error(
        `${e.message}: ${JSON.stringify({ type: j?.type, status: j?.status, stage: j?.stage, error: j?.error_message, events: j?.events.slice(-6).map((x: any) => x.message) })}`,
      );
    });
    return j;
  }
  async ok(id: string, ms?: number) {
    const j = await this.job(id, ms);
    if (j.status !== 'succeeded')
      throw new Error(
        `Job ${j.type} ${j.status}: ${j.error_message}\n${j.events.map((e: any) => `${e.level} ${e.message}`).join('\n')}`,
      );
    return j;
  }
  async addStorage(name: string) {
    const r = await this.api('POST', '/storages', {
      name,
      kind: 'filesystem',
      config: { path: join(this.dir, 'backups', name) },
    });
    await this.ok(r.jobId);
    return r.id as string;
  }
  async addInstance(name: string, src: SourcePg, extra: object = {}) {
    const r = await this.api('POST', '/instances', {
      name,
      host: '127.0.0.1',
      port: src.port,
      username: 'postgres',
      password: 'source-password-1',
      ...extra,
    });
    await this.ok(r.jobId);
    return r.id as string;
  }
  async addPolicy(
    name: string,
    mode: string,
    storages: string[],
    instances: string[],
    spec: object = {},
    retention: object = {},
  ) {
    const r = await this.api('POST', '/policies', {
      name,
      mode,
      spec,
      destinations: storages.map((storageId) => ({ storageId, retention })),
      assignments: instances.map((instanceId) => ({ instanceId })),
    });
    return r.id as string;
  }
  async backup(instance: string, policyId: string, type = 'full') {
    return (
      await this.ok((await this.api('POST', `/instances/${instance}/backups`, { policyId, type })).jobId)
    ).result;
  }
  async restore(instance: string, body: object) {
    const r = await this.api('POST', `/instances/${instance}/restores`, body);
    return { ...r, report: (await this.ok(r.jobId)).result.report };
  }
  async streaming(instance: string) {
    await until(
      'WAL streaming',
      async () => (await this.api('GET', `/instances/${instance}`)).protection.wal?.status === 'streaming',
      20_000,
    );
  }
  async covered(instance: string, at: string) {
    await until(
      `coverage of ${at}`,
      async () => ((await this.api('GET', `/instances/${instance}/timeline`)).latestRecoverable ?? '') >= at,
      20_000,
    );
  }
  async replicated(backupId: string, n = 2) {
    await until(
      'replica',
      async () =>
        (await this.api('GET', `/backups/${backupId}`)).copies.filter((c: any) => c.status === 'available')
          .length === n,
      20_000,
    );
  }
  db(sql: string, params: unknown[] = []) {
    return this.meta.sql(sql, params, 'walquor');
  }
  async destroy() {
    // A shutdown that hangs would otherwise end as a bare timeout, without a hint at the cause.
    const slow = setTimeout(async () => {
      const jobs = await this.db("select type, stage, attempt from jobs where status = 'running'").catch(
        String,
      );
      console.log(`# still stopping after 20 s, running jobs: ${JSON.stringify(jobs)}`);
      console.log(`# open resources: ${process.getActiveResourcesInfo().join(' ')}`);
    }, 20_000);
    await Promise.allSettled(this.runtimes.map((r) => r.stop()));
    clearTimeout(slow);
    await this.meta?.destroy();
    await rm(this.dir, { recursive: true, force: true });
  }
}
export const now = async (src: SourcePg) =>
  (await src.sql('select clock_timestamp() as t'))[0].t.toISOString() as string;
/** A small clinic database with a known number of rows. */
export async function seed(src: SourcePg, rows = 20_000) {
  await src.sql('create database clinic');
  await src.sql('create table visits(id serial primary key, note text)', [], 'clinic');
  await src.sql(
    `insert into visits(note) select md5(i::text) from generate_series(1, ${rows}) i`,
    [],
    'clinic',
  );
}
export const count = async (src: SourcePg, where = 'true', db = 'clinic') =>
  (await src.sql(`select count(*)::int as n from visits where ${where}`, [], db))[0].n as number;

/** The common starting point: one PostgreSQL 18 source with WAL archiving to two storages. */
export async function physicalStack(env: Record<string, string> = {}, major = 18) {
  const [s, src] = await Promise.all([Stack.create(env), SourcePg.create(major)]);
  await seed(src);
  const [a, b] = [await s.addStorage('a'), await s.addStorage('b')];
  const inst = await s.addInstance('branch-1', src);
  const policy = await s.addPolicy('Physical', 'physical', [a, b], [inst], {
    wal: { enabled: true, partialSeconds: 5 },
  });
  await s.streaming(inst);
  return {
    s,
    src,
    a,
    b,
    inst,
    policy,
    close: async () => void (await Promise.allSettled([s.destroy(), src.destroy()])),
  };
}
export type Physical = Awaited<ReturnType<typeof physicalStack>>;

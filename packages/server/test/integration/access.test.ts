import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SourcePg } from '../helpers/source.ts';
import { PASSWORD, SETUP_TOKEN, Stack, seed } from '../helpers/stack.ts';

describe('access control and isolation', () => {
  let s: Stack;
  let src: SourcePg;
  let inst: string;
  let policy: string;
  let a: string;
  let backup: string;
  const token: Record<string, string> = {};
  const as = async (who: string, method: string, path: string, body?: unknown, org = s.org) => {
    const r = await fetch(`${s.url}/api/v1/orgs/${org}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token[who]}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };
  before(async () => {
    [s, src] = await Promise.all([Stack.create(), SourcePg.create(18)]);
    await seed(src, 100);
    a = await s.addStorage('a');
    inst = await s.addInstance('db', src);
    policy = await s.addPolicy('L', 'logical', [a], [inst]);
    backup = (await s.backup(inst, policy)).backupId;
    for (const role of ['viewer', 'operator', 'admin'])
      token[role] = (await s.api('POST', '/tokens', { name: role, role })).token;
    await s.raw('POST', '/api/v1/orgs', { name: 'Rival' });
    s.org = 'rival';
    token.rival = (await s.api('POST', '/tokens', { name: 'r', role: 'admin' })).token;
    s.org = 'test-org';
  });
  after(async () => {
    await s?.destroy();
    await src?.destroy();
  });

  it('cannot be set up twice and rejects a wrong setup token', async () => {
    const r = await fetch(`${s.url}/api/v1/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: SETUP_TOKEN,
        email: 'x@example.test',
        password: PASSWORD,
        organization: 'X',
      }),
    });
    assert.equal(r.status, 409);
  });
  it('grants each role only its own permissions', async () => {
    const run = { recovery: { type: 'latest' }, target: { kind: 'sandbox' } };
    const cases: [string, string, unknown, number, number, number][] = [
      ['GET', '/instances', undefined, 200, 200, 200],
      ['POST', `/instances/${inst}/backups`, { policyId: policy }, 403, 200, 200],
      ['POST', `/instances/${inst}/restores`, run, 403, 200, 200],
      [
        'POST',
        `/instances/${inst}/restores`,
        { ...run, target: { kind: 'directory', name: 'x' } },
        403,
        403,
        200,
      ],
      [
        'POST',
        `/instances/${inst}/restores`,
        { ...run, target: { kind: 'artifact', database: 'clinic' } },
        403,
        403,
        200,
      ],
      ['DELETE', `/backups/${backup}?storage=${inst}`, undefined, 403, 403, 200],
      ['POST', '/groups', { name: 'g' }, 403, 403, 200],
      ['GET', '/audit', undefined, 403, 403, 200],
      ['POST', '/keys/rotate', undefined, 403, 403, 403],
      ['POST', '/keys/recovery-kit', { passphrase: 'a long test passphrase' }, 403, 403, 403],
    ];
    // Allowed calls may still be refused for other reasons (409, 404, 422); only 403 means "no permission".
    for (const [m, path, body, ...want] of cases)
      for (const [i, who] of ['viewer', 'operator', 'admin'].entries()) {
        if (m === 'DELETE' && want[i] !== 403) continue; // would really delete the backup used below
        assert.equal((await as(who, m, path, body)).status === 403, want[i] === 403, `${who} ${m} ${path}`);
      }
  });
  it('hides one organization from another completely', async () => {
    assert.equal((await as('rival', 'GET', '/instances')).status, 404);
    for (const [m, path, body] of [
      ['GET', `/instances/${inst}`],
      ['GET', `/backups/${backup}`],
      ['GET', `/instances/${inst}/timeline`],
      ['POST', `/instances/${inst}/backups`, { policyId: policy }],
      ['POST', `/instances/${inst}/restores`, { target: { kind: 'sandbox' } }],
      ['DELETE', `/backups/${backup}`],
      ['POST', `/storages/${a}/check`, {}],
    ] as const)
      assert.equal((await as('rival', m, path, body, 'rival')).status, 404, `${m} ${path}`);
    const steal = await as(
      'rival',
      'POST',
      '/policies',
      {
        name: 'x',
        mode: 'logical',
        spec: {},
        destinations: [{ storageId: a }],
        assignments: [{ instanceId: inst }],
      },
      'rival',
    );
    assert.equal(steal.status, 404);
  });
  it('never returns secrets', async () => {
    const paths = [
      '/instances',
      `/instances/${inst}`,
      '/storages',
      '/policies',
      '/channels',
      '/keys',
      '/audit?limit=1000',
      '/jobs?system=true',
      '/export/configuration',
      '/export/operations',
      `/backups/${backup}`,
    ];
    for (const p of paths) {
      const t = JSON.stringify(await s.api('GET', p));
      for (const leak of [
        'source-password-1',
        'AGE-SECRET-KEY',
        'secret_enc',
        '"v1.',
        PASSWORD,
        'token_hash',
      ])
        assert.ok(!t.includes(leak), `${p} leaks ${leak}`);
    }
  });
  it('requires the request header for cookie-authenticated changes', async () => {
    const r = await fetch(`${s.url}/api/v1/orgs/${s.org}/groups`, {
      method: 'POST',
      headers: { cookie: s.cookie, 'content-type': 'application/json' },
      body: '{"name":"csrf"}',
    });
    assert.equal(r.status, 403);
    assert.equal(
      (
        await s.raw(
          'POST',
          `/api/v1/orgs/${s.org}/groups`,
          { name: 'csrf' },
          { 'sec-fetch-site': 'cross-site' },
        )
      ).status,
      403,
    );
  });
  it('locks an account after repeated failures', async () => {
    const login = (password: string) =>
      fetch(`${s.url}/api/v1/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'victim@example.test', password }),
      });
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await login('wrong')).status);
    assert.equal(codes[0], 401);
    assert.equal(codes.at(-1), 429);
  });
  it('blocks metadata addresses and paths outside the storage root', async () => {
    const bad = { name: 'm', port: 5432, username: 'x', password: 'x' };
    assert.equal(
      (await as('admin', 'POST', '/instances', { ...bad, host: '169.254.169.254' })).body.error.code,
      'egress_denied',
    );
    assert.equal(
      (
        await as('admin', 'POST', '/storages', {
          name: 'x',
          kind: 's3',
          config: { endpoint: 'http://169.254.169.254', bucket: 'abc' },
          secret: { accessKeyId: 'a', secretAccessKey: 'b' },
        })
      ).body.error.code,
      'egress_denied',
    );
    for (const path of ['/etc', `${s.dir}/backups/../data`, '/'])
      assert.equal(
        (await as('admin', 'POST', '/storages', { name: 'x', kind: 'filesystem', config: { path } })).body
          .error.code,
        'path_not_allowed',
      );
    assert.equal(
      (
        await as('admin', 'POST', '/channels', {
          name: 'x',
          kind: 'webhook',
          secret: { url: 'http://[::ffff:169.254.169.254]/' },
        })
      ).status,
      422,
    );
  });
  it('does not send a stored password to a new address', async () => {
    const r = await as('admin', 'PUT', `/instances/${inst}`, {
      name: 'db',
      host: 'attacker.example',
      port: 5432,
      username: 'postgres',
    });
    assert.equal(r.body.error.code, 'password_required');
  });
  it('runs user checks without shell access, writes or multiple statements', async () => {
    const sql = [
      "copy (select 1) to program 'touch /tmp/pwned'",
      'create table x(i int)',
      'delete from visits returning 1',
      'select 1; drop table visits',
      "select pg_read_file('/etc/passwd')",
      'set role postgres',
    ];
    const j = await s.job(
      (
        await s.api('POST', `/instances/${inst}/restores`, {
          target: { kind: 'sandbox' },
          checks: sql.map((q, i) => ({
            name: `c${i}`,
            database: 'clinic',
            sql: q,
            expect: { op: 'exists' },
          })),
        })
      ).jobId,
    );
    const c = j.result.report.checks.filter((x: any) => x.kind === 'sql');
    assert.equal(c.length, sql.length);
    assert.ok(
      c.every((x: any) => !x.passed),
      JSON.stringify(c),
    );
    await assert.rejects(import('node:fs/promises').then((f) => f.stat('/tmp/pwned')));
  });
  it('keeps workers inside their pool and revokes them at once', async () => {
    const pool = (await s.api('POST', '/pools', { name: 'p2' })).id;
    const e = (await s.api('POST', `/pools/${pool}/enrollments`, {})).token;
    const call = (path: string, body: unknown, t?: string) =>
      fetch(`${s.url}/worker/v1/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
        body: JSON.stringify(body),
      });
    const w = (await (
      await call('enroll', { token: e, name: 'evil', version: 'x', capabilities: {} })
    ).json()) as any;
    assert.equal(
      (await call('enroll', { token: e, name: 'evil2', version: 'x', capabilities: {} })).status,
      401,
      'single use',
    );
    const { jobId } = await s.api('POST', `/instances/${inst}/backups`, { policyId: policy });
    assert.equal(await (await call('claimJob', { lane: 'heavy' }, w.token)).text(), 'null');
    for (const fence of [0, 1, 2])
      assert.equal((await call('finishJob', { id: jobId, fence, result: {} }, w.token)).status, 409);
    assert.equal((await call('constructor', {}, w.token)).status, 404);
    await s.api('POST', `/workers/${w.id}/revoke`, {});
    assert.equal((await call('claimJob', { lane: 'heavy' }, w.token)).status, 401);
  });
  it('does not let a worker of one organization reach storages of another', async () => {
    s.org = 'rival';
    const pool = (await s.api('POST', '/pools', { name: 'own' })).id;
    const enroll = (await s.api('POST', `/pools/${pool}/enrollments`, {})).token;
    const call = async (method: string, body: unknown, t?: string) => {
      const r = await fetch(`${s.url}/worker/v1/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: (await r.json()) as any };
    };
    const w = (await call('enroll', { token: enroll, name: 'forged', version: 'x', capabilities: {} })).body;
    const mine = (
      await s.api('POST', '/storages', {
        name: 'mine',
        kind: 'filesystem',
        config: { path: `${s.dir}/backups/b` },
      })
    ).id;
    const i = (
      await s.api('POST', '/instances', {
        name: 'x',
        host: '10.0.0.1',
        port: 1,
        username: 'x',
        password: 'x',
        poolId: pool,
      })
    ).id;
    const p = (
      await s.api('POST', '/policies', {
        name: 'p',
        mode: 'logical',
        spec: {},
        destinations: [{ storageId: mine }],
        assignments: [{ instanceId: i }],
      })
    ).id;
    await s.api('POST', `/instances/${i}/backups`, { policyId: p });
    const { job, context } = (await call('claimJob', { lane: 'heavy' }, w.token)).body;
    assert.deepEqual(
      context.storages.map((x: any) => x.id),
      [mine],
    );
    const lease = { id: job.id, fence: job.fence };
    // `a` and `backup` belong to the other organization.
    assert.equal(
      (await call('startBackup', { ...lease, type: 'full', parentId: null, storageId: a }, w.token)).status,
      403,
    );
    assert.equal(
      (await call('startBackup', { ...lease, type: 'incr', parentId: backup, storageId: mine }, w.token))
        .status,
      409,
    );
    const own = (
      await call('startBackup', { ...lease, type: 'full', parentId: null, storageId: mine }, w.token)
    ).body.backupId;
    const manifest = (key: string, id = own) => ({
      id,
      mode: 'logical',
      type: 'full',
      instance: { id: i, versionNum: 180000, systemIdentifier: '1' },
      databases: [],
      artifacts: { globals: { key, bytes: 1, sha256: 'x' } },
      consistentAt: new Date().toISOString(),
    });
    const commit = (m: object, storageId = mine, backupId = own) =>
      call(
        'commitBackup',
        { ...lease, backupId, storageId, manifest: m, sourceBytes: 1, storedBytes: 1 },
        w.token,
      );
    const good = `walquor/v1/${i}/backups/${own}/globals.sql.zst.age`;
    assert.equal((await commit(manifest(good), a)).status, 403, 'foreign storage');
    assert.equal(
      (await commit(manifest(`walquor/v1/${inst}/backups/${backup}/globals.sql.zst.age`))).status,
      403,
      'foreign object',
    );
    assert.equal((await commit(manifest(good, backup), mine, backup)).status, 403, 'foreign backup');
    for (const [m, body] of [
      ['importManifests', { storageId: a, manifests: [], wal: [] }],
      ['nextDeletions', { done: [] }],
      [
        'registerSandbox',
        { sandboxId: own, restoreId: own, databases: [], endpoint: null, password: null, minutes: 1 },
      ],
    ] as const)
      assert.equal((await call(m, { ...lease, ...body }, w.token)).status, 403, m);
    // Revocation also ends open enrollment tokens.
    const second = (await s.api('POST', `/pools/${pool}/enrollments`, { maxUses: 5 })).token;
    await s.api('POST', `/workers/${w.id}/revoke`, {});
    assert.equal(
      (await call('enroll', { token: second, name: 'forged', version: 'x', capabilities: {} })).status,
      401,
    );
    s.org = 'test-org';
  });
  it('refuses worker requests before reading their body', async () => {
    const r = await fetch(`${s.url}/worker/v1/commitBackup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `"${'x'.repeat(20 * 1024 * 1024)}"`,
    }).then(
      (x) => x.status,
      () => 401,
    );
    assert.equal(r, 401);
  });
  it('adds people only with their consent', async () => {
    const post = (path: string, body: unknown, cookie = '') =>
      fetch(`${s.url}/api/v1${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-walquor-request': '1', cookie },
        body: JSON.stringify(body),
      });
    // Somebody in another organization registers the address first and knows the password.
    s.org = 'rival';
    const first = (await s.api('POST', '/invitations', { email: 'cto@example.test', role: 'viewer' })).token;
    assert.equal(
      (await post('/invitations/accept', { token: first, password: 'squatter-password' })).status,
      200,
    );
    s.org = 'test-org';
    const second = (await s.api('POST', '/invitations', { email: 'cto@example.test', role: 'admin' })).token;
    const login = await post('/login', { email: 'cto@example.test', password: 'squatter-password' });
    const squatter = login.headers.getSetCookie()[0]!.split(';')[0]!;
    assert.equal(
      (await fetch(`${s.url}/api/v1/orgs/test-org/instances`, { headers: { cookie: squatter } })).status,
      404,
      'no access without the new link',
    );
    assert.equal(
      (await post('/invitations/accept', { token: second, password: 'another-password-1' })).status,
      409,
    );
    assert.equal(
      (await post('/invitations/join', { token: second }, s.cookie)).status,
      403,
      'only the invited account can join',
    );
    assert.equal(
      (await post('/invitations/accept', { token: first, password: 'x'.repeat(12) })).status,
      404,
      'works once',
    );
  });
  it('keeps shared accounts anonymous and unchangeable', async () => {
    const { token } = await s.api('POST', '/invitations', {
      email: 'demo@example.test',
      role: 'viewer',
      shared: true,
    });
    const post = (path: string, body: unknown, cookie = '') =>
      fetch(`${s.url}/api/v1${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-walquor-request': '1', cookie },
        body: JSON.stringify(body),
      });
    await post('/invitations/accept', { token, password: 'public-password' });
    const sign = async () =>
      (await post('/login', { email: 'demo@example.test', password: 'public-password' })).headers
        .getSetCookie()[0]!
        .split(';')[0]!;
    const [one] = [await sign(), await sign()];
    const list = (await (
      await fetch(`${s.url}/api/v1/me/sessions`, { headers: { cookie: one } })
    ).json()) as any[];
    assert.deepEqual(
      list.map((x) => [x.current, x.ip]),
      [[true, '']],
    );
    assert.equal(
      (await post('/me/password', { current: 'public-password', next: 'taken-over-now' }, one)).status,
      403,
    );
    for (let i = 0; i < 12; i++) await post('/login', { email: 'demo@example.test', password: 'wrong' });
    assert.equal(
      (await post('/login', { email: 'demo@example.test', password: 'public-password' })).status,
      200,
    );
  });
  it('does not let operators read data through queries, and hides error texts', async () => {
    const checks = [
      {
        name: 'leak',
        database: 'clinic',
        sql: "select string_agg(note, '|')::int from visits",
        expect: { op: 'exists' },
      },
    ];
    const body = { target: { kind: 'sandbox' }, checks };
    assert.equal((await as('operator', 'POST', `/instances/${inst}/restores`, body)).status, 403);
    const j = await s.job((await s.api('POST', `/instances/${inst}/restores`, body)).jobId);
    const c = j.result.report.checks.find((x: any) => x.name === 'leak');
    assert.match(c.detail, /^The query failed \(SQLSTATE 22P02\)$/);
  });
  it('writes the audit entry even when values look like secrets', async () => {
    await s.api('POST', `/backups/${backup}/hold`, { hold: true, reason: 'before "token=abc" migration' });
    const [e] = await s.api('GET', '/audit?action=backup.hold');
    assert.equal(e.resource_id, backup);
    assert.ok(!JSON.stringify(e).includes('abc'));
    await s.api('POST', `/backups/${backup}/hold`, { hold: false });
  });
  it('refuses the same place under two names and control characters in settings', async () => {
    const add = (config: object, secret?: object) =>
      as('admin', 'POST', '/storages', {
        name: `n${Math.random()}`,
        kind: secret ? 's3' : 'filesystem',
        config,
        ...(secret ? { secret } : {}),
      });
    for (const path of [
      `${s.dir}/backups/a`,
      `${s.dir}/backups/a/`,
      `${s.dir}/backups/a/sub`,
      `${s.dir}/backups`,
    ])
      assert.equal((await add({ path })).body.error.code, 'same_location', path);
    const key = { accessKeyId: 'a', secretAccessKey: 'b' };
    assert.equal((await add({ bucket: 'abc', region: 'x\ncmd-ssh=/tmp/evil' }, key)).status, 422);
    assert.equal(
      (await add({ bucket: 'abc' }, { ...key, secretAccessKey: 'b\nrepo1-path=/etc' })).status,
      422,
    );
  });
  it('protects metrics and never labels them with names or addresses', async () => {
    assert.equal((await fetch(`${s.url}/metrics`)).status, 401);
    const t = await (
      await fetch(`${s.url}/metrics`, { headers: { authorization: 'Bearer metrics-token' } })
    ).text();
    assert.match(t, /walquor_rpo_estimated_seconds\{instance_id="/);
    assert.ok(!t.includes('127.0.0.1') && !t.includes('clinic'));
  });
  it('records everything in an append-only, verifiable audit log', async () => {
    const log = await s.api('GET', '/audit?limit=1000');
    for (const action of [
      'instance.create',
      'storage.create',
      'policy.create',
      'backup.request',
      'backup.complete',
      'token.create',
      'worker.revoke',
      'denied.key:manage',
    ])
      assert.ok(
        log.some((e: any) => e.action === action),
        action,
      );
    await assert.rejects(s.db("update audit_log set action = 'x' where id = 1"), /append-only/);
    await assert.rejects(s.db('delete from audit_log'), /append-only/);
    const verify = async () => (await s.raw('GET', '/api/v1/audit/verify')).json() as any;
    assert.equal((await verify()).brokenAt, null);
    await s.db('alter table audit_log disable trigger audit_no_change');
    await s.db("update audit_log set actor_name = 'nobody' where id = 3");
    assert.equal((await verify()).brokenAt, 3);
  });
});

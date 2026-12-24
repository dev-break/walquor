// Installs the Helm chart on a real single-node Kubernetes (k3s in Docker) and checks backup, recovery,
// loss of a worker pod and a rolling restart. Usage: node scripts/helm-e2e.mjs [--keep]
// Needs the image walquor:dev and a Docker that allows privileged containers.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const NAME = 'walquor-helm-e2e';
const K3S = 'rancher/k3s:v1.34.2-k3s1';
const HELM = 'alpine/helm:3.19.0';
const IMAGES = ['walquor:dev', 'postgres:18', 'versity/versitygw:v1.12.0'];
const base = 'http://127.0.0.1:28180';
const t0 = Date.now();
const say = (t) => console.log(`${String(Math.round((Date.now() - t0) / 1000)).padStart(5)} s  ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (args, input) =>
  execFileSync('docker', args, { input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 26 }).toString();
const kubectl = (args, input) => docker(['exec', '-i', NAME, 'kubectl', ...args], input);
const sql = (db, q) =>
  kubectl(['exec', 'deploy/source', '--', 'psql', '-U', 'postgres', '-d', db, '-qAtc', q]).trim();
const until = async (what, fn, ms = 120_000) => {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`Timed out: ${what}${last ? ` (${last.message.slice(0, 300)})` : ''}`);
};
let cookie = '';
const call = async (method, path, body) => {
  const r = await fetch(`${base}/api/v1${path}`, {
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
const api = (m, p, b) => call(m, `/orgs/cluster${p}`, b);
const good = async (id) => {
  const j = await until(`job ${id}`, async () => {
    const x = await api('GET', `/jobs/${id}`);
    return ['succeeded', 'failed', 'cancelled'].includes(x.status) && x;
  });
  if (j.status !== 'succeeded') throw new Error(`${j.type}: ${j.error_message}`);
  return j;
};

const secret = randomBytes(12).toString('hex');
const app = (name, image, port, env, extra = '') => `
apiVersion: apps/v1
kind: Deployment
metadata: { name: ${name} }
spec:
  selector: { matchLabels: { app: ${name} } }
  template:
    metadata: { labels: { app: ${name} } }
    spec:
      containers:
        - name: main
          image: ${image}
          imagePullPolicy: Never
          env: [${Object.entries(env)
            .map(([k, v]) => `{ name: ${k}, value: ${JSON.stringify(v)} }`)
            .join(', ')}]
          readinessProbe: { tcpSocket: { port: ${port} }, periodSeconds: 2 }
${extra}
---
apiVersion: v1
kind: Service
metadata: { name: ${name} }
spec: { selector: { app: ${name} }, ports: [{ port: ${port} }] }
---`;
const infra = [
  app('metadata', 'postgres:18', 5432, { POSTGRES_USER: 'walquor', POSTGRES_PASSWORD: secret }),
  app(
    'source',
    'postgres:18',
    5432,
    { POSTGRES_PASSWORD: secret },
    '          volumeMounts: [{ name: init, mountPath: /docker-entrypoint-initdb.d }]\n      volumes: [{ name: init, configMap: { name: source-init } }]',
  ),
  app(
    's3',
    'versity/versitygw:v1.12.0',
    7070,
    { ROOT_ACCESS_KEY: 'test', ROOT_SECRET_KEY: secret, VGW_PORT: ':7070' },
    '          command: [sh, -c, "mkdir -p /tmp/s3/walquor /tmp/meta && exec versitygw posix --sidecar /tmp/meta /tmp/s3"]',
  ),
  `
apiVersion: v1
kind: ConfigMap
metadata: { name: source-init }
data:
  hba.sh: echo "host replication all all scram-sha-256" >> "$PGDATA/pg_hba.conf"
---
apiVersion: v1
kind: Service
metadata: { name: e2e-entry }
spec:
  type: NodePort
  selector: { app.kubernetes.io/instance: walquor, app.kubernetes.io/component: server }
  ports: [{ port: 80, targetPort: http, nodePort: 30080 }]`,
].join('\n');
const helm = (extra = []) =>
  docker([
    ...['run', '--rm', '--network', `container:${NAME}`, '--volumes-from', NAME],
    ...['-e', 'KUBECONFIG=/etc/rancher/k3s/k3s.yaml', '-v', `${process.cwd()}/deploy/helm:/charts:ro`, HELM],
    ...['upgrade', '--install', 'walquor', '/charts/walquor', '--wait', '--timeout', '3m'],
    ...['--set', 'image.repository=docker.io/library/walquor,image.tag=dev,image.pullPolicy=Never'],
    ...['--set', `publicUrl=${base},server.trustProxy=0`],
    ...['--set', `database.url=postgres://walquor:${secret}@metadata:5432/walquor`],
    ...['--set', `secrets.masterKey=${masterKey},secrets.setupToken=${secret}`],
    ...extra,
  ]);
const masterKey = randomBytes(32).toString('base64');

const cleanup = () => {
  if (!process.argv.includes('--keep')) docker(['rm', '-f', '-v', NAME]);
};
try {
  say('Starting Kubernetes');
  docker([
    ...['run', '-d', '--privileged', '--name', NAME, '-p', '127.0.0.1:28180:30080', '-v', '/etc/rancher'],
    ...[K3S, 'server', '--disable', 'traefik', '--disable', 'metrics-server'],
  ]);
  await until('node', () => / Ready /.test(kubectl(['get', 'nodes', '--no-headers'])));
  say('Loading images');
  await new Promise((resolve, reject) => {
    const save = spawn('docker', ['save', ...IMAGES], { stdio: ['ignore', 'pipe', 'inherit'] });
    const load = spawn('docker', ['exec', '-i', NAME, 'ctr', '-n', 'k8s.io', 'images', 'import', '-'], {
      stdio: ['pipe', 'ignore', 'inherit'],
    });
    save.stdout.pipe(load.stdin);
    load.on('exit', (c) => (c ? reject(new Error(`import failed with ${c}`)) : resolve()));
  });
  kubectl(['apply', '-f', '-'], infra);
  kubectl(['wait', '--for=condition=Available', 'deploy', '--all', '--timeout=120s']);
  say('Installing the chart with two servers');
  helm();
  // Pods are ready slightly before the cluster forwards the port to them.
  await until('the address of the servers', () => fetch(`${base}/health/ready`).then((r) => r.ok), 60_000);
  await call('POST', '/setup', {
    token: secret,
    email: 'e2e@example.test',
    password: secret,
    organization: 'Cluster',
  });
  const pool = (await api('POST', '/pools', { name: 'cluster', description: '' })).id;
  const { token } = await api('POST', `/pools/${pool}/enrollments`, { maxUses: 2 });
  kubectl(['create', 'secret', 'generic', 'worker-token', `--from-literal=token=${token}`]);
  say('Adding two workers with helm upgrade');
  helm([
    '--set',
    'workerPools[0].name=main,workerPools[0].replicas=2,workerPools[0].enrollmentSecret.name=worker-token,workerPools[0].workDisk.size=2Gi',
  ]);
  const storage = await api('POST', '/storages', {
    name: 's3',
    kind: 's3',
    poolId: pool,
    config: { endpoint: 'http://s3:7070', bucket: 'walquor', region: 'us-east-1' },
    secret: { accessKeyId: 'test', secretAccessKey: secret },
  });
  await good(storage.jobId);
  await until('source', () => sql('postgres', 'select 1') === '1');
  sql('postgres', 'create database shop');
  sql(
    'shop',
    'create table orders as select i as id, md5(i::text) as note from generate_series(1, 200000) i; alter table orders add primary key (id)',
  );
  const inst = await api('POST', '/instances', {
    name: 'Source',
    host: 'source',
    port: 5432,
    username: 'postgres',
    password: secret,
    poolId: pool,
  });
  await good(inst.jobId);
  const policy = await api('POST', '/policies', {
    name: 'All',
    mode: 'physical',
    spec: { timezone: 'UTC', schedule: {}, wal: { enabled: true, partialSeconds: 10 } },
    destinations: [{ storageId: storage.id, retention: { keepLast: 3, pitrDays: 3 } }],
    assignments: [{ instanceId: inst.id }],
  });
  const stream = async () => (await api('GET', '/instances'))[0].protection.wal;
  await until('WAL stream', async () => (await stream())?.status === 'streaming');
  await good(
    (await api('POST', `/instances/${inst.id}/backups`, { policyId: policy.id, type: 'full' })).jobId,
  );
  say('ok  backup from a worker pod');

  const covered = (t) =>
    until(
      'WAL coverage',
      async () => (await api('GET', `/instances/${inst.id}/timeline`)).latestRecoverable >= t,
    );
  const now = () =>
    sql('postgres', `select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
  const pods = kubectl(['get', 'pods', '-l', 'app.kubernetes.io/component=worker', '-o', 'name'])
    .trim()
    .split('\n');
  for (const p of pods) {
    kubectl(['delete', p, '--force', '--grace-period=0']);
    sql('shop', "insert into orders select max(id) + 1, 'after losing a worker' from orders");
    await covered(now());
    say(`ok  WAL continued after ${p} was killed`);
  }
  kubectl(['rollout', 'status', 'statefulset/walquor-worker-main', '--timeout=120s']);

  let requests = 0;
  let errors = 0;
  const done = new AbortController();
  const probe = (async () => {
    for (; !done.signal.aborted; await sleep(100)) {
      requests++;
      await fetch(`${base}/health/ready`, {
        signal: AbortSignal.timeout(3000),
        headers: { connection: 'close' },
      })
        .then((r) => r.ok || errors++)
        .catch(() => errors++);
    }
  })();
  kubectl(['rollout', 'restart', 'deploy/walquor-server']);
  await new Promise((resolve, reject) =>
    spawn(
      'docker',
      ['exec', NAME, 'kubectl', 'rollout', 'status', 'deploy/walquor-server', '--timeout=180s'],
      {
        stdio: 'ignore',
      },
    ).on('exit', (c) => (c ? reject(new Error('rollout did not finish')) : resolve())),
  );
  await sleep(6000); // the last old pod is still draining
  done.abort();
  await probe;
  if (errors) throw new Error(`${errors} of ${requests} requests failed during the rolling restart`);
  say(`ok  rolling restart of the servers: ${requests} requests, none failed`);

  const target = now();
  await sleep(1500);
  sql('shop', 'delete from orders');
  await covered(now());
  const r = await api('POST', `/instances/${inst.id}/restores`, {
    recovery: { type: 'time', value: target },
    target: { kind: 'sandbox' },
    checks: [
      {
        name: 'orders',
        database: 'shop',
        sql: 'select count(*) from orders',
        expect: { op: 'eq', value: 200000 + pods.length },
      },
    ],
  });
  await good(r.jobId);
  say('ok  point-in-time recovery inside the cluster, all rows present');
  say('All checks passed');
} catch (e) {
  console.error(e.stderr?.toString() || e);
  try {
    console.error(
      kubectl(['get', 'pods', '-o', 'wide']),
      kubectl(['get', 'events', '--sort-by=.lastTimestamp']).slice(-3000),
    );
  } catch {}
  process.exitCode = 1;
} finally {
  cleanup();
}

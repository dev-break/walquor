import { fileURLToPath } from 'node:url';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { BRANCHES, cfg, sleep } from './config.ts';
import { type BranchKey, messages } from './infra.ts';
import { close, closeAll, faults, freeBranches, get, open, run, type Session, steps } from './scenario.ts';
import { api, bootstrap, state } from './walquor.ts';

/**
 * Public surface: a fixed set of steps on three fixed databases. Visitors cannot enter
 * host names, SQL, file names or commands, and never receive credentials.
 */
const app = Fastify({ logger: { level: 'warn' }, trustProxy: cfg.trustProxy as any, bodyLimit: 4096 });
let ready = false;
let failure = '';
await app.register(rateLimit, { global: true, max: 400, timeWindow: '1 minute' });
await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)) });
app.addHook('onRequest', async (_req, reply) => {
  reply.headers({
    'content-security-policy':
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
});
app.setErrorHandler((e: any, _req, reply) =>
  reply
    .status(e.statusCode ?? 500)
    .send({ error: e.statusCode && e.statusCode < 500 ? e.message : 'Something went wrong in the lab' }),
);

const view = (s: Session) => ({
  id: s.id,
  branch: s.branch,
  branchName: BRANCHES.find((b) => b.key === s.branch)!.name,
  expiresAt: s.expiresAt,
  busy: s.busy,
  done: s.done,
  error: s.error,
  log: s.log.slice(-400),
  logOffset: Math.max(0, s.log.length - 400),
});
const guard = () => {
  if (!ready) throw Object.assign(new Error('The lab is still starting'), { statusCode: 503 });
};
app.get('/health', async (_r, reply) =>
  failure ? reply.status(500).send({ status: failure }) : { status: ready ? 'ready' : 'starting' },
);
app.get('/api/lab', async () => ({
  ready,
  failure: failure ? 'The lab could not be prepared' : '',
  branches: freeBranches(),
  sessionMinutes: cfg.sessionMinutes,
  walquorUrl: cfg.walquorPublicUrl,
  viewer:
    cfg.viewerPassword && cfg.walquorPublicUrl
      ? { email: 'viewer@lab.example', password: cfg.viewerPassword }
      : null,
}));
app.post('/api/sessions', { config: { rateLimit: { max: 6, timeWindow: '10 minutes' } } }, async (req) => {
  guard();
  const branch = (req.body as any)?.branch;
  if (!BRANCHES.some((b) => b.key === branch))
    throw Object.assign(new Error('Unknown branch'), { statusCode: 422 });
  return view(open(branch as BranchKey, req.ip));
});
app.get('/api/sessions/:id', async (req) => view(get((req.params as any).id)));
app.delete('/api/sessions/:id', async (req) => {
  const s = get((req.params as any).id);
  if (s.busy) throw Object.assign(new Error('Wait until the current step has finished'), { statusCode: 409 });
  void close(s);
  return { ok: true };
});
app.post(
  '/api/sessions/:id/:kind/:name',
  { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } },
  async (req) => {
    guard();
    const { id, kind, name } = req.params as { id: string; kind: string; name: string };
    const s = get(id);
    if (kind === 'steps' && Object.hasOwn(steps, name)) run(s, name, steps[name]!, req.body, false);
    else if (kind === 'faults' && Object.hasOwn(faults, name))
      run(s, name, faults[name]!.run, req.body, faults[name]!.shared);
    else throw Object.assign(new Error('Unknown step'), { statusCode: 404 });
    return view(s);
  },
);
app.get('/api/sessions/:id/report', async (req, reply) => {
  const s = get((req.params as any).id);
  const r = s.done.recover;
  if (!r) throw Object.assign(new Error('There is no report yet'), { statusCode: 404 });
  return reply
    .header('content-disposition', `attachment; filename="recovery-report-${s.branch}.json"`)
    .type('application/json')
    .send(
      JSON.stringify(
        {
          branch: s.branch,
          note: 'Synthetic data. Measured in a demonstration environment on one host.',
          steps: { backup: s.done.backup, control: s.done.control, wal: s.done.wal, mistake: s.done.mistake },
          recovery: r,
        },
        null,
        2,
      ),
    );
});
const cache: { at: number; data: any } = { at: 0, data: null };
app.get('/api/live', async () => {
  guard();
  if (Date.now() - cache.at > 2000) {
    cache.at = Date.now();
    const [instances, pools, storages, msg] = await Promise.all([
      api('GET', '/instances'),
      api('GET', '/pools'),
      api('GET', '/storages'),
      messages(),
    ]);
    cache.data = {
      branches: BRANCHES.map((b) => {
        const i = instances.find((x: any) => x.id === state.instances[b.key]);
        return {
          key: b.key,
          name: b.name,
          state: i?.protection.state,
          reasons: i?.protection.reasons,
          rpo: i?.protection.objectives.rpo.estimatedSeconds,
          wal: i?.protection.wal?.status,
          worker: i?.protection.wal?.worker,
        };
      }),
      workers: pools
        .flatMap((p: any) => p.workers)
        .filter((w: any) => !w.embedded)
        .map((w: any) => ({
          name: w.name,
          online: w.online,
          jobs: w.jobs.map((j: any) => j.type),
          streams: w.streams,
        })),
      storages: storages.map((x: any) => ({
        name: x.name,
        status: x.status,
        backups: x.backups,
        damaged: x.damaged,
        bytes: x.backup_bytes + x.wal_bytes,
      })),
      messages: msg,
    };
  }
  return cache.data;
});

await app.listen({ host: '0.0.0.0', port: cfg.port });
console.log(`Lab interface on port ${cfg.port}, preparing the environment`);
for (let i = 1; !ready; i++) {
  try {
    await bootstrap();
    ready = true;
    failure = '';
    console.log('Lab is ready');
  } catch (e: any) {
    failure = e.message;
    console.error(`Preparation attempt ${i} failed: ${e.message}`);
    await sleep(5000);
  }
}
for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(
    sig,
    () =>
      void closeAll()
        .finally(() => app.close())
        .finally(() => process.exit(0)),
  );

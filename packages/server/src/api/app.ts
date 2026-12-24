import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Gateway } from '../control/gateway.ts';
import type { Services } from '../control/services.ts';
import { hashToken, safeEqual } from '../crypto/secrets.ts';
import { AppError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { redact } from '../lib/redact.ts';
import { uuid } from '../lib/util.ts';
import { VERSION } from '../version.ts';
import { metrics, observeRequest } from './metrics.ts';
import { authenticate, type Permission, requireOrg } from './principal.ts';
import { authRoutes } from './routes/auth.ts';
import { backupRoutes } from './routes/backups.ts';
import { configRoutes } from './routes/config.ts';
import { instanceRoutes } from './routes/instances.ts';
import { operationRoutes } from './routes/operations.ts';

export interface RouteDef<
  B extends z.ZodType = z.ZodType,
  Q extends z.ZodType = z.ZodType,
  P extends z.ZodType = z.ZodType,
> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  summary: string;
  tag: string;
  /** Organization permission; the path must contain :org. `user`: any signed-in principal. `superadmin`: installation owner. `public`: none. */
  access: Permission | 'user' | 'superadmin' | 'public';
  body?: B;
  query?: Q;
  params?: P;
  rate?: number;
  handler: (
    req: FastifyRequest & { body: z.output<B>; query: z.output<Q>; params: z.output<P> },
    reply: any,
  ) => Promise<unknown>;
}
export type Define = <B extends z.ZodType, Q extends z.ZodType, P extends z.ZodType>(
  d: RouteDef<B, Q, P>,
) => void;

const WORKER_METHODS = new Set([
  'heartbeat',
  'sandboxStopped',
  'sandboxesLost',
  'claimJob',
  'renewJob',
  'jobEvents',
  'startBackup',
  'commitBackup',
  'reportCorrupt',
  'assertLease',
  'nextDeletions',
  'registerSandbox',
  'importManifests',
  'finishJob',
  'failJob',
  'claimWal',
  'renewWal',
  'recordWal',
  'coverWal',
  'walGap',
  'releaseWal',
  'walEvent',
]);

export async function buildApp(s: Services, gateway: Gateway): Promise<FastifyInstance> {
  const c = s.config;
  const trust =
    c.trustProxy === 'true'
      ? true
      : c.trustProxy === ''
        ? false
        : /^\d+$/.test(c.trustProxy)
          ? Number(c.trustProxy)
          : c.trustProxy.split(',').map((x) => x.trim());
  const app = Fastify({
    loggerInstance: log as any,
    disableRequestLogging: true,
    trustProxy: trust as any,
    bodyLimit: 1024 * 1024,
    forceCloseConnections: 'idle',
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && /^[\w-]{8,64}$/.test(h) ? h : uuid();
    },
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('principal', null);
  app.decorateRequest('org', null as any);
  const https = c.publicUrl.startsWith('https://');

  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Walquor API',
        version: VERSION,
        description:
          'Manage PostgreSQL backup, verification and recovery. Authenticate with an API token: `Authorization: Bearer wqt_…`.',
      },
      components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
      security: [{ token: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs', staticCSP: true });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'same-origin');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    if (https) reply.header('strict-transport-security', 'max-age=31536000');
    if (!req.url.startsWith('/api/docs'))
      reply.header(
        'content-security-policy',
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      );
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });
  app.addHook('onResponse', async (req, reply) => {
    observeRequest(req.method, req.routeOptions.url ?? 'unmatched', reply.statusCode, reply.elapsedTime);
    if (req.url.startsWith('/health') || req.url.startsWith('/worker/')) return;
    log[reply.statusCode >= 500 ? 'error' : 'info'](
      {
        requestId: req.id,
        method: req.method,
        path: req.url.split('?')[0],
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
        actor: req.principal?.id,
      },
      'request',
    );
  });
  app.setErrorHandler((err: any, req, reply) => {
    if (err.validation)
      return reply.status(422).send({
        error: {
          code: 'validation',
          message: err.message.replace(/^(body|querystring|params)\//, ''),
          requestId: req.id,
        },
      });
    const known = err instanceof AppError || err.name === 'FenceError';
    const status = err.name === 'FenceError' ? 409 : (err.status ?? err.statusCode ?? 500);
    if (err.code === '23505' || err.code === '23503')
      return reply.status(409).send({
        error: {
          code: 'conflict',
          message:
            err.code === '23505' ? 'An entry with these values already exists' : 'The entry is still in use',
          requestId: req.id,
        },
      });
    if (status >= 500)
      log.error({ requestId: req.id, err: redact(err.stack ?? String(err)) }, 'Unhandled error');
    return reply.status(status).send({
      error: {
        code: known ? err.code : (err.code ?? 'internal'),
        message:
          status >= 500 && !known
            ? 'Internal error. The request id identifies the log entry.'
            : redact(err.message),
        hint: err.hint,
        requestId: req.id,
      },
    });
  });

  const define: Define = (d) => {
    app.route({
      method: d.method,
      url: d.url,
      schema: {
        summary: d.summary,
        tags: [d.tag],
        ...(d.access === 'public' ? { security: [] } : { description: `Access: \`${d.access}\`` }),
        ...(d.body ? { body: d.body } : {}),
        ...(d.query ? { querystring: d.query } : {}),
        ...(d.params ? { params: d.params } : {}),
      } as any,
      config: d.rate ? { rateLimit: { max: d.rate, timeWindow: '1 minute' } } : {},
      preHandler: async (req) => {
        if (d.access === 'public') return;
        req.principal = await authenticate(s, req);
        if (!req.principal)
          throw new AppError('unauthenticated', 'Sign in or provide a valid API token', 401);
        if (d.access === 'user') return;
        if (d.access === 'superadmin') {
          if (!req.principal.superadmin)
            throw new AppError('forbidden', 'Only an installation administrator can do this', 403);
          return;
        }
        req.org = await requireOrg(s, req, (req.params as any).org, d.access);
      },
      handler: d.handler as any,
    });
  };
  for (const register of [authRoutes, configRoutes, instanceRoutes, backupRoutes, operationRoutes])
    register(define, s);

  app.get('/health/live', { schema: { hide: true } }, async () => ({ status: 'ok', version: VERSION }));
  app.get('/health/ready', { schema: { hide: true } }, async (_req, reply) => {
    try {
      await Promise.race([s.db.query('select 1'), new Promise((_, no) => setTimeout(no, 3000).unref())]);
      return { status: 'ready' };
    } catch {
      return reply.status(503).send({ status: 'metadata database unavailable' });
    }
  });
  app.get('/metrics', { schema: { hide: true } }, async (req, reply) => {
    const given = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    if (!c.metricsPublic && !(c.metricsToken && safeEqual(given, c.metricsToken)))
      throw new AppError(
        'unauthenticated',
        c.metricsToken
          ? 'A valid metrics token is required'
          : 'Metrics are disabled. Set WALQUOR_METRICS_TOKEN',
        401,
      );
    const m = await metrics(s);
    return reply.type(m.type).send(m.body);
  });

  app.post(
    '/worker/v1/enroll',
    { schema: { hide: true }, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req) => {
      const b = z
        .object({
          token: z.string().max(200),
          name: z.string().regex(/^[\w.-]{1,63}$/),
          version: z.string().max(40),
          capabilities: z.record(z.string(), z.unknown()),
        })
        .parse(req.body);
      return gateway.enroll(b);
    },
  );
  // Authentication runs before the body is read: nobody without a credential can make the server buffer data.
  const workerAuth = async (req: FastifyRequest) => {
    const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const w = await s.db.one(
      'select id, pool_id, name from workers where token_hash = $1 and revoked_at is null',
      [hashToken(token)],
    );
    if (!w) throw new AppError('unauthenticated', 'This worker credential is not valid', 401);
    req.worker = { id: w.id, poolId: w.pool_id, name: w.name };
  };
  app.decorateRequest('worker', null as any);
  // Backup manifests of clusters with very many files are the only large payloads.
  const large = new Set(['commitBackup', 'importManifests']);
  for (const method of WORKER_METHODS)
    app.post(
      `/worker/v1/${method}`,
      {
        schema: { hide: true },
        bodyLimit: (large.has(method) ? 128 : 4) * 1024 * 1024,
        onRequest: workerAuth,
      },
      async (req) => (await (gateway as any)[method](req.worker, req.body ?? {})) ?? null,
    );

  const web = c.webDir ?? fileURLToPath(new URL('../../public', import.meta.url));
  if (existsSync(`${web}/index.html`)) {
    await app.register(fastifyStatic, {
      root: web,
      wildcard: false,
      setHeaders: (res, path) =>
        void res.header(
          'cache-control',
          path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        ),
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method !== 'GET' || /^\/(api|worker|metrics|health)(\/|$)/.test(req.url))
        return reply
          .status(404)
          .send({ error: { code: 'not_found', message: 'Route not found', requestId: req.id } });
      return reply.sendFile('index.html');
    });
  } else
    app.setNotFoundHandler((req, reply) =>
      reply.status(404).send({ error: { code: 'not_found', message: 'Route not found', requestId: req.id } }),
    );
  await app.ready();
  return app as unknown as FastifyInstance;
}

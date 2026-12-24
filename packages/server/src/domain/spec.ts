import { z } from 'zod';

/** User-facing configuration documents, shared by the API, the scheduler and the workers. */
const cron = z.string().min(9).max(100).nullable().default(null);
export const PolicySpec = z.object({
  timezone: z.string().default('UTC'),
  schedule: z.object({ full: cron, incr: cron, diff: cron, verify: cron }).prefault({}),
  window: z
    .object({
      days: z.array(z.number().int().min(0).max(6)).min(1),
      start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    })
    .nullable()
    .default(null),
  retries: z
    .object({
      attempts: z.number().int().min(1).max(10).default(3),
      delaySeconds: z.number().int().min(5).max(86400).default(60),
    })
    .prefault({}),
  timeoutSeconds: z
    .number()
    .int()
    .min(60)
    .max(7 * 86400)
    .default(86400),
  maxConcurrent: z.number().int().min(1).max(64).default(2),
  compression: z
    .object({
      level: z.number().int().min(1).max(19).default(3),
      threads: z.number().int().min(0).max(64).default(2),
    })
    .prefault({}),
  maxRateMBps: z.number().min(0.1).max(1024).nullable().default(null),
  checkpoint: z.enum(['fast', 'spread']).default('fast'),
  parallelJobs: z.number().int().min(1).max(32).default(2),
  wal: z
    .object({
      enabled: z.boolean().default(false),
      partialSeconds: z.number().int().min(5).max(900).default(60),
      maxRetainedBytes: z
        .number()
        .int()
        .min(64 * 1024 * 1024)
        .default(10 * 1024 ** 3),
      fullAfterGap: z.boolean().default(true),
    })
    .prefault({}),
});
export type PolicySpec = z.infer<typeof PolicySpec>;

export const Retention = z.object({
  keepLast: z.number().int().min(1).max(10000).nullable().optional(),
  keepDays: z.number().int().min(1).max(36500).nullable().optional(),
  daily: z.number().int().min(1).max(3660).nullable().optional(),
  weekly: z.number().int().min(1).max(520).nullable().optional(),
  monthly: z.number().int().min(1).max(600).nullable().optional(),
  pitrDays: z.number().int().min(1).max(3660).nullable().optional(),
});

export const SqlCheckSchema = z.object({
  name: z.string().min(1).max(120),
  database: z.string().min(1).max(63),
  sql: z.string().min(1).max(10_000),
  expect: z.object({
    op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists']),
    value: z.union([z.string().max(1000), z.number()]).optional(),
  }),
});

export const RecoverySpec = z.discriminatedUnion('type', [
  z.object({ type: z.literal('latest') }),
  z.object({ type: z.literal('immediate') }),
  z.object({ type: z.literal('time'), value: z.iso.datetime({ offset: true }) }),
  z.object({ type: z.literal('lsn'), value: z.string().regex(/^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/) }),
]);
const dbName = z
  .string()
  .min(1)
  .max(63)
  .refine((s) => !/[\0\n\r]/.test(s), 'Invalid database name');
export const RestoreTarget = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('sandbox'),
    keepMinutes: z
      .number()
      .int()
      .min(0)
      .max(7 * 1440)
      .default(0),
  }),
  z.object({ kind: z.literal('directory'), name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/) }),
  z.object({ kind: z.literal('artifact'), database: dbName }),
  z.object({
    kind: z.literal('database'),
    instanceId: z.uuid(),
    sourceDatabase: dbName,
    database: dbName,
    overwrite: z.boolean().default(false),
    confirm: z.string().max(200).optional(),
  }),
]);
export type RestoreTarget = z.infer<typeof RestoreTarget>;
export const JOB_TYPES = [
  'backup',
  'verify',
  'restore',
  'replicate',
  'replicate-wal',
  'cleanup',
  'inspect',
  'probe-storage',
  'import',
  'release-slot',
] as const;
export type JobType = (typeof JOB_TYPES)[number];

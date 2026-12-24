import { redact } from './redact.ts';

export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly hint?: string;
  constructor(code: string, message: string, status = 400, hint?: string) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.hint = hint;
  }
}
export const notFound = (what: string) => new AppError('not_found', `${what} was not found`, 404);
export const forbidden = (msg = 'You do not have permission to perform this action') =>
  new AppError('forbidden', msg, 403);
export const conflict = (code: string, msg: string, hint?: string) => new AppError(code, msg, 409, hint);
export const invalid = (code: string, msg: string, hint?: string) => new AppError(code, msg, 422, hint);

/** Raised inside workers. `retryable` controls whether the queue schedules another attempt. */
export class JobError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly hint?: string;
  constructor(
    code: string,
    message: string,
    opts: { retryable?: boolean; hint?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: opts.cause });
    this.name = 'JobError';
    this.code = code;
    this.retryable = opts.retryable ?? true;
    this.hint = opts.hint;
  }
}
/** The lease on a job or WAL stream is gone; whoever holds this must stop without publishing anything. */
export class FenceError extends Error {
  readonly code = 'lease_lost';
  constructor(what: string) {
    super(`Lease lost for ${what}: another worker may own it now`);
    this.name = 'FenceError';
  }
}
export function errorInfo(err: unknown): {
  code: string;
  message: string;
  hint?: string;
  retryable: boolean;
} {
  const e = err as any;
  const message = redact(String(e?.message || e?.name || e)).slice(0, 4000);
  return {
    code: typeof e?.code === 'string' ? e.code : 'internal_error',
    message,
    hint: e?.hint,
    retryable: typeof e?.retryable === 'boolean' ? e.retryable : true,
  };
}

import type { Gateway, WorkerIdentity } from '../control/gateway.ts';
import type { WorkerApi } from './runner.ts';

/** Binds the in-process gateway to one worker identity. */
export const localApi = (g: Gateway, w: WorkerIdentity): WorkerApi =>
  new Proxy({} as WorkerApi, {
    get: (_t, method: string) =>
      method === 'then' ? undefined : (p: unknown) => (g as any)[method](w, p ?? {}),
  });

import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Config } from '../config.ts';
import { AppError, FenceError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { registerSecret } from '../lib/redact.ts';
import { sleep } from '../lib/util.ts';
import { VERSION } from '../version.ts';
import { Worker, type WorkerApi } from './runner.ts';

/**
 * Connects a remote worker. The worker opens outbound HTTPS connections only; it has
 * no metadata database access and holds one credential that can be revoked centrally.
 */
export async function connectRemote(c: Config, signal: AbortSignal): Promise<WorkerApi> {
  const url = c.worker.serverUrl!;
  if (url.startsWith('http://') && !/^http:\/\/(localhost|127\.|\[::1\])/.test(url))
    log.warn(
      'WALQUOR_SERVER_URL uses plain HTTP: credentials for jobs cross the network unencrypted. Use HTTPS outside a trusted network',
    );
  const call = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(`${url}/worker/v1/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (res.ok) return json;
    const err = json?.error ?? { code: 'http_error', message: `Server answered ${res.status}` };
    if (err.code === 'lease_lost') throw new FenceError('this operation');
    throw new AppError(err.code, err.message, res.status);
  };
  const file = `${c.dataDir}/worker.json`;
  let cred: { token: string } | null = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const enroll = async () => {
    if (!c.worker.token) throw new Error('WALQUOR_WORKER_TOKEN is required to register this worker');
    while (!signal.aborted) {
      try {
        cred = await call('enroll', {
          token: c.worker.token,
          name: c.worker.name,
          version: VERSION,
          capabilities: Worker.capabilities(),
        });
        writeFileSync(file, JSON.stringify(cred), { mode: 0o600 });
        chmodSync(file, 0o600);
        log.info({ name: c.worker.name }, 'Worker registered');
        return;
      } catch (e: any) {
        if (e instanceof AppError && e.status !== 409 && e.status < 500) throw e;
        log.warn({ err: e.message }, 'Registration failed; retrying');
        await sleep(5000, signal);
      }
    }
  };
  if (!cred) await enroll();
  registerSecret(cred!.token);
  return new Proxy({} as WorkerApi, {
    get: (_t, method: string) =>
      method === 'then' ? undefined : (p: unknown) => call(method, p, cred!.token),
  });
}

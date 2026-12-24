import { randomBytes, randomUUID } from 'node:crypto';

export const uuid = () => randomUUID();
export const randomToken = (prefix: string, bytes = 32) =>
  `${prefix}_${randomBytes(bytes).toString('base64url')}`;

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

// Loops instead of expressions such as /\/+$/, which take quadratic time on long input.
export const trimEndOf = (s: string, char: string) => {
  let n = s.length;
  while (n > 0 && s[n - 1] === char) n--;
  return s.slice(0, n);
};
export const trimSlashes = (s: string) => {
  let i = 0;
  while (s[i] === '/') i++;
  return trimEndOf(s.slice(i), '/');
};
/** The order of file and key names must not depend on a locale. */
export const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const formatBytes = (n: number) => {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};
export const formatDuration = (s: number) => {
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

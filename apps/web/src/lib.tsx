import { type UseQueryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { useParams } from 'react-router';

export class ApiError extends Error {
  code: string;
  status: number;
  hint?: string;
  constructor(status: number, e: any) {
    super(e?.message ?? `Request failed (${status})`);
    this.code = e?.code ?? 'error';
    this.status = status;
    this.hint = e?.hint;
  }
}
export async function request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api/v1${path}`, {
      method,
      headers: {
        'x-walquor-request': '1',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, { message: 'The server cannot be reached', code: 'offline' });
  }
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, j?.error);
  return j as T;
}
export interface Org {
  id: string;
  name: string;
  slug: string;
  role: string;
  permissions: string[];
}
export interface Me {
  type: string;
  user: { id: string; email: string; name: string; superadmin: boolean; hasPassword: boolean };
  organizations: Org[];
}
export const MeContext = createContext<Me>(null as any);
export const useMe = () => useContext(MeContext);
export function useOrg() {
  const { org } = useParams();
  const me = useMe();
  useZone(); // every page shows times, so every page follows the time zone setting
  const o = me.organizations.find((x) => x.slug === org) ?? me.organizations[0]!;
  return { ...o, can: (p: string) => o.permissions.includes(p), base: `/${o.slug}`, api: `/orgs/${o.slug}` };
}
export function useApi<T = any>(path: string | null, opts: Partial<UseQueryOptions<T, ApiError>> = {}) {
  const o = useOrg();
  return useQuery<T, ApiError>({
    queryKey: [o.slug, path],
    queryFn: () => request<T>('GET', `${o.api}${path}`),
    enabled: path !== null,
    ...opts,
  });
}
/** Mutation helper: refreshes everything on success, because backup state changes ripple through most views. */
export function useAction<V = void, R = any>(
  fn: (v: V, api: string) => Promise<R>,
  opts: { done?: (r: R, v: V) => void; message?: string } = {},
) {
  const qc = useQueryClient();
  const o = useOrg();
  const toast = useToast();
  return useMutation<R, ApiError, V>({
    mutationFn: (v) => fn(v, o.api),
    onSuccess: (r, v) => {
      void qc.invalidateQueries();
      if (opts.message) toast('good', opts.message);
      opts.done?.(r, v);
    },
    onError: (e) => toast('bad', e.message, e.hint),
  });
}

type Toast = { id: number; kind: 'good' | 'bad'; text: string; hint?: string };
const ToastContext = createContext<(kind: 'good' | 'bad', text: string, hint?: string) => void>(() => {});
export const useToast = () => useContext(ToastContext);
export function Toasts({ children }: { children: ReactNode }) {
  const [list, set] = useState<Toast[]>([]);
  const push = (kind: 'good' | 'bad', text: string, hint?: string) => {
    const id = Date.now() + Math.random();
    set((l) => [...l.slice(-3), { id, kind, text, hint }]);
    setTimeout(() => set((l) => l.filter((x) => x.id !== id)), kind === 'bad' ? 9000 : 4000);
  };
  return (
    <ToastContext value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {list.map((t) => (
          <div key={t.id} className={`note ${t.kind}`}>
            <div>
              <b>{t.text}</b>
              {t.hint && <div className="small">{t.hint}</div>}
            </div>
          </div>
        ))}
      </div>
    </ToastContext>
  );
}

// ── Formatting ────────────────────────────────────────────────────────────────
export const bytes = (n: number | null | undefined) => {
  if (n === null || n === undefined) return '–';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let i = 0;
  while (n >= 1024 && i < 5) {
    n /= 1024;
    i++;
  }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
};
export const duration = (s: number | null | undefined) => {
  if (s === null || s === undefined) return '–';
  if (s < 1) return '< 1 s';
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 >= 1 && s < 600 ? ` ${Math.round(s % 60)} s` : ''}`;
  if (s < 86400)
    return `${Math.floor(s / 3600)} h${Math.round((s % 3600) / 60) ? ` ${Math.round((s % 3600) / 60)} min` : ''}`;
  return `${Math.floor(s / 86400)} d ${Math.round((s % 86400) / 3600)} h`;
};
const zone = () => localStorage.getItem('walquor.tz') ?? 'local';
const zoneListeners = new Set<() => void>();
const watchZone = (f: () => void) => {
  zoneListeners.add(f);
  return () => void zoneListeners.delete(f);
};
/** One setting for the whole console: two zones on one screen would invite picking the wrong moment. */
export const useZone = () =>
  [
    useSyncExternalStore(watchZone, zone),
    (v: string) => {
      localStorage.setItem('walquor.tz', v);
      for (const f of zoneListeners) f();
    },
  ] as const;
/** For Intl: undefined means the zone of the browser. */
export const timeZone = () => (zone() === 'utc' ? 'UTC' : undefined);
export const at = (t: string | null | undefined, o: { seconds?: boolean; utc?: boolean } = {}) => {
  if (!t) return '–';
  return (
    new Intl.DateTimeFormat('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      ...(o.seconds ? { second: '2-digit' } : {}),
      hourCycle: 'h23',
      timeZone: o.utc || zone() === 'utc' ? 'UTC' : undefined,
    }).format(new Date(t)) + (o.utc || zone() === 'utc' ? ' UTC' : '')
  );
};
export const ago = (t: string | null | undefined) => {
  if (!t) return 'never';
  const s = (Date.now() - Date.parse(t)) / 1000;
  const f = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const a = Math.abs(s);
  const x =
    a < 45
      ? s < 0
        ? 'in a moment'
        : 'just now'
      : a < 3600
        ? f(Math.max(1, Math.round(a / 60)), 'minute')
        : a < 86400 * 2
          ? f(Math.round(a / 3600), 'hour')
          : f(Math.round(a / 86400), 'day');
  return a < 45 ? x : s < 0 ? `in ${x}` : `${x} ago`;
};
export const Ago = ({ t }: { t?: string | null }) => {
  const [, tick] = useState(0);
  useEffect(() => {
    const i = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(i);
  }, []);
  return t ? (
    <time dateTime={t} title={at(t, { seconds: true })}>
      {ago(t)}
    </time>
  ) : (
    <span className="faint">never</span>
  );
};
export const pgv = (n: number | null) => (n ? `${Math.floor(n / 10000)}.${n % 10000}` : '–');
export const saveBlob = async (r: Response, fallback: string) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await r.blob());
  a.download = /filename="(.+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? fallback;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

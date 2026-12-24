import '@fontsource-variable/inter';
import './styles.css';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  Activity,
  Bell,
  Settings as Cog,
  Database,
  FileClock,
  HardDrive,
  History,
  KeyRound,
  LayoutGrid,
  ListChecks,
  Menu,
  Monitor,
  Moon,
  RotateCcw,
  ScrollText,
  Server,
  Sun,
  Users,
} from 'lucide-react';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  BrowserRouter,
  Navigate,
  NavLink,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from 'react-router';
import {
  type ApiError,
  type Me,
  MeContext,
  request,
  Toasts,
  useApi,
  useMe,
  useOrg,
  useZone,
} from './lib.tsx';
import { Alerts } from './pages/alerts.tsx';
import { Audit } from './pages/audit.tsx';
import { Invite, Login, Setup } from './pages/auth.tsx';
import { BackupPage, Backups } from './pages/backups.tsx';
import { InstancePage, Instances } from './pages/instances.tsx';
import { JobPage, Jobs } from './pages/jobs.tsx';
import { Overview } from './pages/overview.tsx';
import { Policies } from './pages/policies.tsx';
import { Recover, Recoveries, RecoveryReport } from './pages/recovery.tsx';
import { Keys, Members, SettingsPage } from './pages/settings.tsx';
import { Storages } from './pages/storages.tsx';
import { Workers } from './pages/workers.tsx';
import { Button, Empty } from './ui.tsx';

const qc = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: 5000,
      staleTime: 1000,
      retry: (n, e: any) => n < 2 && (e.status === 0 || e.status >= 500),
    },
  },
});

function useTheme() {
  const [t, set] = useState(localStorage.getItem('walquor.theme') ?? 'system');
  return [
    t,
    (v: string) => {
      set(v);
      localStorage.setItem('walquor.theme', v);
      if (v === 'system') delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = v;
    },
  ] as const;
}
/** Two files instead of a filter: the wordmark must stay legible in both themes. */
export const Logo = ({ height = 26 }: { height?: number }) => (
  <svg
    viewBox="0 0 1108 298"
    height={height}
    role="img"
    aria-label="Walquor"
    style={{ display: 'block', color: 'var(--text)' }}
  >
    <use href="/logo.svg#logo" />
  </svg>
);

function Shell() {
  const o = useOrg();
  const me = useMe();
  const nav = useNavigate();
  const loc = useLocation();
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useTheme();
  const [zone, setZone] = useZone();
  const alerts = useApi<any[]>('/alerts?status=open&limit=100');
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes the menu after navigation
  useEffect(() => setOpen(false), [loc.pathname]);
  const link = (to: string, Icon: any, text: string, count?: number) => (
    <NavLink to={`${o.base}/${to}`} end={to === ''}>
      <Icon aria-hidden />
      {text}
      {count ? (
        <span className="count" title={`${count} open`}>
          {count}
        </span>
      ) : null}
    </NavLink>
  );
  return (
    <div className="shell">
      <aside className={`side ${open ? 'open' : ''}`}>
        <NavLink to={o.base} className="brand">
          <Logo />
        </NavLink>
        {me.organizations.length > 1 && (
          <select
            className="orgpick"
            aria-label="Organization"
            value={o.slug}
            onChange={(e) => nav(`/${e.target.value}`)}
          >
            {me.organizations.map((x) => (
              <option key={x.id} value={x.slug}>
                {x.name}
              </option>
            ))}
          </select>
        )}
        <nav className="nav" aria-label="Main">
          {link('', LayoutGrid, 'Overview')}
          {link('instances', Database, 'Instances')}
          {link('backups', History, 'Backups')}
          {link('recovery', RotateCcw, 'Recovery')}
          {link('alerts', Bell, 'Alerts', alerts.data?.length)}
          <div className="cap">Configuration</div>
          {link('policies', ListChecks, 'Policies')}
          {link('storage', HardDrive, 'Storage')}
          {link('workers', Server, 'Workers')}
          {link('keys', KeyRound, 'Encryption')}
          <div className="cap">Operations</div>
          {link('jobs', Activity, 'Jobs')}
          {link('schedules', FileClock, 'Schedules')}
          {o.can('audit:read') && link('audit', ScrollText, 'Audit log')}
          {o.can('member:manage') && link('members', Users, 'Members')}
          {link('settings', Cog, 'Settings')}
        </nav>
        <div className="foot">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <select
              aria-label="Time zone"
              value={zone}
              onChange={(e) => {
                setZone(e.target.value);
                void qc.invalidateQueries();
              }}
              style={{ width: 'auto', minHeight: 26, padding: '1px 6px' }}
            >
              <option value="local">Local time</option>
              <option value="utc">UTC</option>
            </select>
            <Button
              kind="ghost"
              className="sm"
              aria-label={`Theme: ${theme}`}
              title={`Theme: ${theme}`}
              onClick={() => setTheme(theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system')}
            >
              {theme === 'dark' ? <Moon /> : theme === 'light' ? <Sun /> : <Monitor />}
            </Button>
          </div>
          <div
            className="faint"
            style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}
            title={me.user.email}
          >
            {me.user.email}
          </div>
          <Button
            className="sm"
            onClick={() =>
              request('POST', '/logout', {}).finally(() => {
                location.href = '/login';
              })
            }
          >
            Sign out
          </Button>
        </div>
      </aside>
      <main>
        <Button className="menubtn" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Menu />
          Menu
        </Button>
        <Outlet context={{ zone }} />
      </main>
    </div>
  );
}
function Private() {
  const { org } = useParams();
  const me = useQuery<Me, ApiError>({
    queryKey: ['me'],
    queryFn: () => request('GET', '/me'),
    refetchInterval: 60_000,
  });
  const loc = useLocation();
  if (me.error?.status === 401)
    return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (me.error)
    return (
      <div className="auth">
        <Empty title={me.error.message}>
          <Button onClick={() => me.refetch()}>Try again</Button>
        </Empty>
      </div>
    );
  if (!me.data) return null;
  if (!me.data.organizations.length)
    return (
      <div className="auth">
        <Empty title="No organization yet">
          Your account is not a member of an organization. Ask an administrator to add you.
        </Empty>
      </div>
    );
  // Links in notifications do not know the reader's organization; "/-/…" keeps the rest of the path.
  if (!me.data.organizations.some((o) => o.slug === org))
    return (
      <Navigate
        to={`/${me.data.organizations[0]!.slug}${org === '-' ? loc.pathname.slice(2) : ''}`}
        replace
      />
    );
  return (
    <MeContext value={me.data}>
      <Shell />
    </MeContext>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <Toasts>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/setup" element={<Setup />} />
            <Route path="/invite" element={<Invite />} />
            <Route path="/alerts" element={<Navigate to="/-/alerts" replace />} />
            <Route path="/" element={<Private />} />
            <Route path="/:org" element={<Private />}>
              <Route index element={<Overview />} />
              <Route path="instances" element={<Instances />} />
              <Route path="instances/:id/recover" element={<Recover />} />
              <Route path="instances/:id/:tab?" element={<InstancePage />} />
              <Route path="backups" element={<Backups />} />
              <Route path="backups/:id" element={<BackupPage />} />
              <Route path="recovery" element={<Recoveries />} />
              <Route path="recovery/:id" element={<RecoveryReport />} />
              <Route path="policies" element={<Policies />} />
              <Route path="storage" element={<Storages />} />
              <Route path="workers" element={<Workers />} />
              <Route path="jobs" element={<Jobs />} />
              <Route path="jobs/:id" element={<JobPage />} />
              <Route path="schedules" element={<Jobs schedules />} />
              <Route path="alerts" element={<Alerts />} />
              <Route path="audit" element={<Audit />} />
              <Route path="keys" element={<Keys />} />
              <Route path="members" element={<Members />} />
              <Route path="settings" element={<SettingsPage />} />
              <Route
                path="*"
                element={<Empty title="Page not found">The address does not match any page.</Empty>}
              />
            </Route>
          </Routes>
        </BrowserRouter>
      </Toasts>
    </QueryClientProvider>
  </StrictMode>,
);

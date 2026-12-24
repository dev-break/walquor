import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { at, bytes, duration, request, saveBlob, useAction, useApi, useOrg, useZone } from '../lib.tsx';
import { covers, Timeline } from '../timeline.tsx';
import {
  Button,
  Check1,
  Choice,
  Copy,
  Empty,
  Field,
  Head,
  Load,
  Note,
  Panel,
  Progress,
  State,
  Table,
} from '../ui.tsx';

const TARGET: Record<string, string> = {
  sandbox: 'Isolated sandbox',
  directory: 'Data directory',
  artifact: 'Portable dump',
  database: 'Database on a server',
};
export const pointName = (r: any) =>
  r.type === 'time'
    ? at(r.value, { seconds: true })
    : r.type === 'lsn'
      ? `LSN ${r.value}`
      : r.type === 'immediate'
        ? 'End of the backup'
        : 'Latest possible';
export function RestoreTable({ rows, instance }: { rows: any[]; instance?: boolean }) {
  const o = useOrg();
  return (
    <Table
      label="Recoveries"
      rows={rows}
      to={(r) => `${o.base}/recovery/${r.id}`}
      cols={[
        {
          h: 'Started',
          c: (r) => (
            <>
              <Link to={`${o.base}/recovery/${r.id}`}>{at(r.created_at)}</Link>
              <div className="sub">{r.requested_by}</div>
            </>
          ),
        },
        ...(instance ? [{ h: 'Instance', c: (r: any) => r.instance }] : []),
        {
          h: 'Kind',
          c: (r) => (
            <>
              {r.kind === 'verify' ? 'Verification' : 'Restore'}
              <div className="sub">{TARGET[r.target.kind]}</div>
            </>
          ),
        },
        { h: 'Recovered to', c: (r) => pointName(r.recovery) },
        {
          h: 'Result',
          c: (r) =>
            r.status === 'running' ? (
              <Progress job={r} />
            ) : (
              <>
                <State
                  s={r.status}
                  label={
                    r.status === 'succeeded' ? (r.kind === 'verify' ? 'Proven' : 'Succeeded') : undefined
                  }
                />
                {r.status === 'failed' && (
                  <div className="sub" style={{ maxWidth: 360 }}>
                    {r.report?.failure ??
                      r.report?.checks
                        ?.filter((c: any) => !c.passed)
                        .map((c: any) => c.name)
                        .join(', ')}
                  </div>
                )}
              </>
            ),
        },
        { h: 'Read from', c: (r) => r.report?.storageNames?.join(', ') ?? r.storage ?? '–' },
        { h: 'Duration', r: true, c: (r) => duration(r.duration_seconds) },
      ]}
    />
  );
}
export function Recoveries() {
  const [kind, setKind] = useState('');
  const q = useApi<any[]>(`/restores${kind ? `?kind=${kind}` : ''}`);
  const inst = useApi<any[]>('/instances');
  const o = useOrg();
  const nav = useNavigate();
  return (
    <>
      <Head title="Recovery" sub="Restores and test restores with their reports">
        <select
          aria-label="Kind"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          style={{ width: 'auto' }}
        >
          <option value="">All</option>
          <option value="restore">Restores</option>
          <option value="verify">Verifications</option>
        </select>
        {o.can('restore:run') && (inst.data?.length ?? 0) > 0 && (
          <select
            aria-label="Recover an instance"
            value=""
            onChange={(e) => nav(`${o.base}/instances/${e.target.value}/recover`)}
            style={{ width: 'auto' }}
          >
            <option value="" disabled>
              Recover an instance…
            </option>
            {inst.data!.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
              </option>
            ))}
          </select>
        )}
      </Head>
      <Panel>
        <Load
          q={q}
          empty={
            <Empty title="Nothing was restored yet">
              Verify a backup to prove that it works, or recover an instance to a chosen moment.
            </Empty>
          }
        >
          {(d) => <RestoreTable rows={d} instance />}
        </Load>
      </Panel>
    </>
  );
}

/** datetime-local works in the browser's zone; seconds matter for recovery, so they are always shown. */
const toLocal = (iso: string, utc: boolean) => {
  const d = new Date(iso);
  const x = new Date(d.getTime() - (utc ? 0 : d.getTimezoneOffset() * 60_000));
  return x.toISOString().slice(0, 23);
};
export function Recover() {
  const { id } = useParams();
  const [p] = useSearchParams();
  const o = useOrg();
  const nav = useNavigate();
  const inst = useApi<any>(`/instances/${id}`);
  const all = useApi<any[]>('/instances');
  const storages = useApi<any[]>('/storages');
  const [st, setSt] = useState('');
  const tl = useApi<any>(`/instances/${id}/timeline${st ? `?storage=${st}` : ''}`);
  const backupId = p.get('backup');
  const [when, setWhen] = useState<'time' | 'latest' | 'backup'>(backupId ? 'backup' : 'time');
  const [t, setT] = useState<string | null>(p.get('at'));
  const [zone, setZone] = useZone();
  const utc = zone === 'utc';
  const [kind, setKind] = useState('sandbox');
  const [f, setF] = useState<any>({
    keepMinutes: '0',
    name: '',
    db: '',
    dest: '',
    destDb: '',
    overwrite: false,
    confirm: '',
  });
  const set = (k: string) => (e: any) =>
    setF((x: any) => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const run = useAction((b: any, api) => request('POST', `${api}/instances/${id}/restores`, b), {
    done: (r) => nav(`${o.base}/recovery/${r.restoreId}`),
  });
  if (!inst.data || !tl.data) return <Load q={inst.data ? tl : inst}>{() => null}</Load>;
  const d = tl.data;
  const chosen = backupId ? d.backups.find((b: any) => b.id === backupId) : null;
  const value = t ?? d.latestRecoverable;
  const ok = when !== 'time' || (value && covers(d, Date.parse(value)));
  const dbs = (inst.data.inspection.databases ?? [])
    .map((x: any) => x.name)
    .filter((n: string) => n !== 'postgres');
  const db = f.db || dbs[0] || 'postgres';
  const dest = all.data?.find((i) => i.id === f.dest);
  const destDb = f.destDb || `${db}_restored`;
  const phrase = dest ? `${dest.name}/${destDb}` : '';
  const target =
    kind === 'sandbox'
      ? { kind, keepMinutes: Number(f.keepMinutes) }
      : kind === 'directory'
        ? { kind, name: f.name }
        : kind === 'artifact'
          ? { kind, database: db }
          : {
              kind,
              instanceId: f.dest,
              sourceDatabase: db,
              database: destDb,
              overwrite: f.overwrite,
              ...(f.overwrite ? { confirm: f.confirm } : {}),
            };
  const ready =
    ok &&
    (kind !== 'directory' || /^[a-z0-9][a-z0-9_-]*$/.test(f.name)) &&
    (kind !== 'database' || (f.dest && (!f.overwrite || f.confirm === phrase)));
  return (
    <>
      <Head
        crumb={<Link to={`${o.base}/instances/${id}`}>{inst.data.name}</Link>}
        title={`Recover ${inst.data.name}`}
        sub="The source server keeps running and is not modified"
      />
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          run.mutate({
            backupId: when === 'backup' ? backupId : null,
            storageId: st || null,
            recovery:
              when === 'time'
                ? { type: 'time', value }
                : { type: when === 'backup' ? 'immediate' : 'latest' },
            target,
          });
        }}
      >
        <Panel title="1. Choose the moment" body>
          <div className="stack">
            {d.backups.length ? (
              <Timeline
                data={d}
                value={when === 'time' ? value : null}
                onPick={(x) => {
                  setT(x);
                  setWhen('time');
                }}
              />
            ) : (
              <Note kind="warn">There is no backup of this instance yet.</Note>
            )}
            <div className="choices">
              <Choice
                name="when"
                title="A point in time"
                hint={d.windows.length ? 'Needs stored WAL' : 'No recovery window exists yet'}
                checked={when === 'time'}
                disabled={!d.windows.length}
                onChange={() => setWhen('time')}
              />
              <Choice
                name="when"
                title="Latest possible"
                hint={
                  d.latestRecoverable
                    ? `Up to ${at(d.latestRecoverable, { seconds: true })}`
                    : 'The newest backup'
                }
                checked={when === 'latest'}
                onChange={() => setWhen('latest')}
              />
              {chosen && (
                <Choice
                  name="when"
                  title="End of the chosen backup"
                  hint={at(chosen.consistent_at, { seconds: true })}
                  checked={when === 'backup'}
                  onChange={() => setWhen('backup')}
                />
              )}
            </div>
            {when === 'time' && value && (
              <div className="row" style={{ alignItems: 'flex-end' }}>
                <div style={{ minWidth: 250 }}>
                  <Field label="Recover to">
                    <input
                      type="datetime-local"
                      step="0.001"
                      value={toLocal(value, utc)}
                      onChange={(e) =>
                        e.target.value &&
                        setT(new Date(utc ? `${e.target.value}Z` : e.target.value).toISOString())
                      }
                    />
                  </Field>
                </div>
                <select
                  aria-label="Time zone"
                  value={zone}
                  onChange={(e) => setZone(e.target.value)}
                  style={{ width: 'auto' }}
                >
                  <option value="local">{Intl.DateTimeFormat().resolvedOptions().timeZone}</option>
                  <option value="utc">UTC</option>
                </select>
                <span className="muted small num" style={{ paddingBottom: 6 }}>
                  {utc ? '' : `= ${at(value, { seconds: true, utc: true })}`}
                </span>
              </div>
            )}
            {!ok && (
              <Note kind="bad">
                This moment is not covered by backups and WAL{st ? ' in the selected storage' : ''}. Pick a
                time inside a recoverable range.
              </Note>
            )}
            <div style={{ maxWidth: 340 }}>
              <Field
                label="Read backups from"
                hint="Automatic uses a healthy storage and switches if a copy is damaged"
              >
                <select value={st} onChange={(e) => setSt(e.target.value)}>
                  <option value="">Automatic</option>
                  {storages.data?.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          </div>
        </Panel>
        <Panel title="2. Choose where to put it" body>
          <div className="stack">
            <div className="choices">
              <Choice
                name="k"
                title="Isolated sandbox"
                hint="Temporary PostgreSQL on a worker. Best for checking"
                checked={kind === 'sandbox'}
                onChange={() => setKind('sandbox')}
              />
              <Choice
                name="k"
                title="Portable dump"
                hint="One database as a standard pg_dump file"
                disabled={!o.can('backup:download')}
                checked={kind === 'artifact'}
                onChange={() => setKind('artifact')}
              />
              <Choice
                name="k"
                title="Database on a server"
                hint="Load one database into a connected server"
                disabled={!o.can('restore:write')}
                checked={kind === 'database'}
                onChange={() => setKind('database')}
              />
              <Choice
                name="k"
                title="Data directory"
                hint="Whole cluster as files for a new server"
                disabled={!o.can('restore:write')}
                checked={kind === 'directory'}
                onChange={() => setKind('directory')}
              />
            </div>
            {kind === 'sandbox' && (
              <div style={{ maxWidth: 340 }}>
                <Field label="Afterwards" hint="A kept sandbox is reachable only from inside the worker">
                  <select value={f.keepMinutes} onChange={set('keepMinutes')}>
                    <option value="0">Check it and delete it</option>
                    <option value="60">Keep it for 1 hour</option>
                    <option value="480">Keep it for 8 hours</option>
                    <option value="1440">Keep it for 1 day</option>
                  </select>
                </Field>
              </div>
            )}
            {kind === 'directory' && (
              <div style={{ maxWidth: 340 }}>
                <Field label="Directory name" hint="Created below WALQUOR_RESTORE_DIR on the worker">
                  <input
                    value={f.name}
                    onChange={set('name')}
                    placeholder="orders-2027-01-04"
                    pattern="[a-z0-9][a-z0-9_\-]*"
                    required
                  />
                </Field>
              </div>
            )}
            {(kind === 'artifact' || kind === 'database') && (
              <div className="grid">
                <Field label="Database to recover">
                  <select value={db} onChange={set('db')}>
                    {(dbs.length ? dbs : ['postgres']).map((n: string) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </Field>
                {kind === 'database' && (
                  <>
                    <Field label="Destination server">
                      <select value={f.dest} onChange={set('dest')} required>
                        <option value="">Choose a server…</option>
                        {all.data
                          ?.filter((i) => !i.decommissioned_at)
                          .map((i) => (
                            <option key={i.id} value={i.id} disabled={i.protected}>
                              {i.name}
                              {i.protected ? ' (protected)' : ''}
                            </option>
                          ))}
                      </select>
                    </Field>
                    <Field label="New database name">
                      <input value={destDb} onChange={set('destDb')} required />
                    </Field>
                  </>
                )}
              </div>
            )}
            {kind === 'database' && dest && (
              <>
                <Check1
                  label="Replace the database if it already exists"
                  checked={f.overwrite}
                  onChange={set('overwrite')}
                  hint="The data is loaded next to it first. Then the names are switched and the old database is kept under a new name."
                />
                {f.overwrite && (
                  <>
                    <Note kind="bad">
                      Applications connected to <b>{phrase}</b> will be disconnected and will see the
                      recovered data.
                    </Note>
                    <div style={{ maxWidth: 340 }}>
                      <Field
                        label={
                          <>
                            Type <code>{phrase}</code> to confirm
                          </>
                        }
                      >
                        <input value={f.confirm} onChange={set('confirm')} autoComplete="off" />
                      </Field>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </Panel>
        <Panel title="3. Review" body>
          <dl className="kv">
            <dt>Source</dt>
            <dd>{inst.data.name}</dd>
            <dt>State recovered</dt>
            <dd>
              {when === 'time'
                ? value
                  ? `${at(value, { seconds: true })} (${at(value, { seconds: true, utc: true })})`
                  : '–'
                : when === 'latest'
                  ? 'The newest state that backups and WAL allow'
                  : `Backup of ${at(chosen?.consistent_at, { seconds: true })}`}
            </dd>
            <dt>Destination</dt>
            <dd>
              {kind === 'database'
                ? dest
                  ? `${dest.name}, database ${destDb}${f.overwrite ? ', replacing the current one' : ', newly created'}`
                  : 'Choose a server'
                : kind === 'directory'
                  ? `New directory ${f.name || '…'}`
                  : kind === 'artifact'
                    ? `Download of ${db}`
                    : 'Temporary, isolated PostgreSQL'}
            </dd>
          </dl>
          <div className="row" style={{ marginTop: 16 }}>
            <Button
              type="submit"
              kind={kind === 'database' && f.overwrite ? 'primary danger' : 'primary'}
              disabled={!ready || !d.backups.length}
              busy={run.isPending}
            >
              {kind === 'database' && f.overwrite ? 'Recover and replace' : 'Start recovery'}
            </Button>
          </div>
        </Panel>
      </form>
    </>
  );
}

const STAGES: [string, string, string][] = [
  ['transferSeconds', 'Download, decrypt and unpack', 'One streaming step'],
  ['integritySeconds', 'Check against the PostgreSQL manifest', ''],
  ['combineSeconds', 'Reconstruct from increments', ''],
  ['recoverySeconds', 'Start PostgreSQL and replay WAL', ''],
  ['loadSeconds', 'Load data', ''],
  ['readinessSeconds', 'Confirm readiness', ''],
];
export function RecoveryReport() {
  const { id } = useParams();
  const o = useOrg();
  const q = useApi<any>(`/restores/${id}`, {
    refetchInterval: (x) =>
      ['queued', 'running'].includes((x.state.data as any)?.status ?? 'running') ? 1500 : 10_000,
  });
  const stop = useAction((s: string, api) => request('POST', `${api}/sandboxes/${s}/stop`), {
    message: 'Stopping the sandbox',
  });
  const dl = async () => saveBlob(await fetch(`/api/v1${o.api}/restores/${id}/artifact`), 'export.dump');
  return (
    <Load q={q}>
      {(r) => {
        const p = r.report;
        const t = p?.timings;
        const active = ['queued', 'running'].includes(r.status);
        return (
          <>
            <Head
              crumb={
                <>
                  <Link to={`${o.base}/recovery`}>Recovery</Link> /{' '}
                  <Link to={`${o.base}/instances/${r.instance_id}`}>{r.instance}</Link>
                </>
              }
              title={
                <span className="row">
                  {r.kind === 'verify' ? 'Verification' : 'Restore'} of {r.instance}
                  <State
                    s={r.status}
                    label={r.status === 'succeeded' && r.kind === 'verify' ? 'Recovery proven' : undefined}
                  />
                </span>
              }
              sub={`Requested by ${r.requested_by} · ${at(r.created_at, { seconds: true })}`}
            >
              {!active && <Button onClick={() => window.print()}>Print report</Button>}
              {r.job_id && (
                <Link className="btn" to={`${o.base}/jobs/${r.job_id}`}>
                  Job log
                </Link>
              )}
            </Head>
            <div className="stack">
              {active && (
                <Panel body>
                  <Progress job={r} />
                </Panel>
              )}
              {p?.failure && (
                <Note kind="bad">
                  <b>The recovery did not complete</b>
                  <div>{p.failure}</div>
                </Note>
              )}
              {p?.artifact && (
                <Note kind="good">
                  <b>The dump of {p.artifact.database} is ready</b>
                  <div>
                    {p.artifact.format}, {bytes(p.artifact.plainBytes)}.{' '}
                    <code style={{ overflowWrap: 'anywhere' }}>sha256 {p.artifact.plainSha256}</code>
                  </div>
                  {o.can('backup:download') && (
                    <div style={{ marginTop: 6 }}>
                      <Button className="sm" onClick={dl}>
                        Download
                      </Button>
                    </div>
                  )}
                </Note>
              )}
              {p?.destination && (
                <Note kind="good">
                  <b>
                    {p.destination.database} is available on {p.destination.instance}
                  </b>
                  <div>
                    {p.destination.tables} tables loaded.
                    {p.destination.previousDatabase && (
                      <>
                        {' '}
                        The previous database was kept as <code>{p.destination.previousDatabase}</code>; drop
                        it yourself when you no longer need it.
                      </>
                    )}
                  </div>
                </Note>
              )}
              {p?.directory && (
                <Note kind="good">
                  <b>The data directory is ready on worker {p.directory.worker}</b>
                  <div>
                    <code>{p.directory.path}</code>
                  </div>
                </Note>
              )}
              {r.sandbox && r.sandbox.status !== 'stopped' && (
                <Note kind="info">
                  <b>The sandbox is running until {at(r.sandbox.expires_at)}</b>
                  <div>Connect from inside worker {r.sandbox.endpoint.worker}:</div>
                  <div className="row" style={{ margin: '6px 0' }}>
                    <code>
                      psql -h {r.sandbox.endpoint.socketDir} -U {r.sandbox.endpoint.user}
                    </code>
                    <Copy text={`psql -h ${r.sandbox.endpoint.socketDir} -U ${r.sandbox.endpoint.user}`} />
                  </div>
                  {o.can('restore:run') && (
                    <Button className="sm" onClick={() => stop.mutate(r.sandbox.id)}>
                      Stop and delete
                    </Button>
                  )}
                </Note>
              )}
              {t && (
                <div className="cols">
                  <div className="stack">
                    <Panel title="Checks">
                      <Table
                        label="Checks"
                        rows={p.checks}
                        cols={[
                          {
                            h: 'Result',
                            c: (c: any) => (
                              <State
                                s={c.passed ? 'success' : 'failed'}
                                label={c.passed ? 'Passed' : 'Failed'}
                              />
                            ),
                          },
                          {
                            h: 'Check',
                            c: (c: any) => (
                              <>
                                <b>{c.name}</b>
                                {c.kind === 'sql' && <div className="sub">SQL check</div>}
                              </>
                            ),
                          },
                          { h: 'Finding', c: (c: any) => c.detail },
                        ]}
                      />
                    </Panel>
                    <Panel title="Recovered databases">
                      <Table
                        label="Databases"
                        rows={p.databases}
                        cols={[
                          { h: 'Name', c: (d: any) => <code>{d.name}</code> },
                          { h: 'Tables', r: true, c: (d: any) => d.tables },
                          { h: 'Indexes', r: true, c: (d: any) => d.indexes },
                          { h: 'Functions', r: true, c: (d: any) => d.functions },
                          { h: 'Size', r: true, c: (d: any) => bytes(d.bytes) },
                        ]}
                      />
                    </Panel>
                  </div>
                  <div className="stack">
                    <Panel
                      title="Measured time"
                      actions={<b className="num">{duration(t.totalSeconds)}</b>}
                      body
                    >
                      <div className="stack" style={{ gap: 9 }}>
                        {STAGES.filter(([k]) => t[k] > 0).map(([k, l]) => (
                          <div key={k}>
                            <div className="row" style={{ justifyContent: 'space-between' }}>
                              <span>{l}</span>
                              <span className="num">{duration(t[k])}</span>
                            </div>
                            <div className="bar">
                              <i
                                style={{
                                  width: `${Math.max(1, (t[k] / t.totalSeconds) * 100)}%`,
                                  background: 'var(--c1)',
                                }}
                              />
                            </div>
                            {k === 'transferSeconds' && (
                              <div className="small faint">
                                {duration(t.storageWaitSeconds)} waiting for storage,{' '}
                                {duration(t.decryptAndWriteSeconds)} decrypting and writing
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </Panel>
                    <Panel title="Recovery" body>
                      <dl className="kv">
                        <dt>Requested point</dt>
                        <dd>{pointName(r.recovery)}</dd>
                        {p.recoveredTo && (
                          <>
                            <dt>Reached position</dt>
                            <dd>
                              <code>{p.recoveredTo.lsn}</code>
                            </dd>
                            {p.recoveredTo.stoppedAt && (
                              <>
                                <dt>Stopped</dt>
                                <dd className="small">{p.recoveredTo.stoppedAt}</dd>
                              </>
                            )}
                          </>
                        )}
                        <dt>Backup</dt>
                        <dd>
                          <Link to={`${o.base}/backups/${r.backup_id}`}>{at(r.backup_at)}</Link>
                        </dd>
                        <dt>Backups in chain</dt>
                        <dd>{p.chain.length}</dd>
                        <dt>Read from</dt>
                        <dd>{p.storageNames.join(', ')}</dd>
                        <dt>Data transferred</dt>
                        <dd>{bytes(t.transferredBytes + t.walBytes)}</dd>
                        <dt>WAL files replayed</dt>
                        <dd>{t.walSegments}</dd>
                        <dt>Restored size</dt>
                        <dd>{bytes(p.restoredBytes)}</dd>
                        <dt>Worker</dt>
                        <dd>{p.worker}</dd>
                        <dt>Finished</dt>
                        <dd>{at(r.finished_at, { seconds: true })}</dd>
                      </dl>
                    </Panel>
                  </div>
                </div>
              )}
            </div>
          </>
        );
      }}
    </Load>
  );
}

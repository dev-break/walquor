import { useQuery } from '@tanstack/react-query';
import { Play, Plus, RefreshCw, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { Link, NavLink, useNavigate, useParams, useSearchParams } from 'react-router';
import { Ago, at, bytes, duration, pgv, request, useAction, useApi, useOrg } from '../lib.tsx';
import { LineChart, Timeline } from '../timeline.tsx';
import {
  Badge,
  Button,
  Check1,
  Choice,
  Confirm,
  Copy,
  Dialog,
  Empty,
  Field,
  Head,
  Load,
  Note,
  Panel,
  State,
  Table,
} from '../ui.tsx';
import { BackupTable } from './backups.tsx';
import { Rpo } from './overview.tsx';
import { RestoreTable } from './recovery.tsx';

export function Instances() {
  const o = useOrg();
  const [p, setP] = useSearchParams();
  const [edit, setEdit] = useState<any>(p.get('new') ? {} : null);
  const [group, setGroup] = useState('');
  const [old, setOld] = useState(false);
  const q = useApi<any[]>(`/instances?includeDecommissioned=${old}${group ? `&group=${group}` : ''}`);
  const groups = useApi<any[]>('/groups');
  const nav = useNavigate();
  const [grouping, setGrouping] = useState(false);
  return (
    <>
      <Head title="Instances" sub="PostgreSQL servers and how well each one is protected">
        {(groups.data?.length ?? 0) > 0 && (
          <select
            aria-label="Group"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
            style={{ width: 'auto' }}
          >
            <option value="">All groups</option>
            {groups.data!.map((g) => (
              <option key={g.id} value={g.id}>
                {g.kind}: {g.name}
              </option>
            ))}
          </select>
        )}
        {o.can('instance:manage') && (
          <>
            <Button onClick={() => setGrouping(true)}>Groups</Button>
            <Button kind="primary" onClick={() => setEdit({})}>
              <Plus />
              Connect server
            </Button>
          </>
        )}
      </Head>
      <Panel>
        <Load
          q={q}
          empty={
            <Empty
              title="No instances"
              action={
                o.can('instance:manage') && (
                  <Button kind="primary" onClick={() => setEdit({})}>
                    Connect server
                  </Button>
                )
              }
            >
              Connect a PostgreSQL server. Walquor reads its version, databases and settings and tells you
              which backup modes it supports.
            </Empty>
          }
        >
          {(rows) => (
            <Table
              label="Instances"
              rows={rows}
              to={(i) => `${o.base}/instances/${i.id}`}
              cols={[
                {
                  h: 'Name',
                  c: (i) => (
                    <>
                      <Link to={`${o.base}/instances/${i.id}`}>
                        <b>{i.name}</b>
                      </Link>
                      <div className="sub mono">
                        {i.host}:{i.port}
                      </div>
                    </>
                  ),
                },
                {
                  h: 'Protection',
                  c: (i) => (
                    <>
                      <State s={i.protection.state} />
                      {i.protection.reasons.length > 0 && (
                        <div className="sub">{i.protection.reasons.join(' · ')}</div>
                      )}
                    </>
                  ),
                },
                {
                  h: 'Server',
                  c: (i) => (
                    <>
                      <State s={i.status} />
                      <div className="sub">
                        PostgreSQL {pgv(i.server_version_num)} · {bytes(i.size_bytes)}
                      </div>
                    </>
                  ),
                },
                {
                  h: 'Policies',
                  c: (i) =>
                    i.policies.map((x: any) => x.name).join(', ') || <span className="faint">None</span>,
                },
                {
                  h: 'Data loss now / target',
                  c: (i) => (
                    <span className="num nowrap">
                      <Rpo o={i.protection.objectives} />
                    </span>
                  ),
                },
                { h: 'Last verified', c: (i) => <Ago t={i.protection.lastVerified?.verified_at} /> },
                {
                  h: 'Groups',
                  c: (i) => (
                    <span className="row">
                      {i.groups.map((g: any) => (
                        <Badge key={g.id}>{g.name}</Badge>
                      ))}
                    </span>
                  ),
                },
              ]}
            />
          )}
        </Load>
      </Panel>
      <div style={{ marginTop: 10 }}>
        <Check1
          label="Show decommissioned instances"
          checked={old}
          onChange={(e) => setOld(e.target.checked)}
        />
      </div>
      {edit && (
        <InstanceForm
          value={edit}
          onClose={() => {
            setEdit(null);
            setP({});
          }}
          onSaved={(id) => nav(`${o.base}/instances/${id}`)}
        />
      )}
      {grouping && <Groups onClose={() => setGrouping(false)} />}
    </>
  );
}
function Groups({ onClose }: { onClose: () => void }) {
  const q = useApi<any[]>('/groups');
  const add = useAction((b: any, api) => request('POST', `${api}/groups`, b), { message: 'Group created' });
  const del = useAction((id: string, api) => request('DELETE', `${api}/groups/${id}`));
  return (
    <Dialog
      title="Groups"
      onClose={onClose}
      submit="Add group"
      busy={add.isPending}
      onSubmit={(f) => add.mutate(Object.fromEntries(f))}
    >
      <p className="muted">
        Group servers by project, environment, region or branch. Policies can be assigned to a whole group.
      </p>
      <Load q={q}>
        {(l) =>
          l.length ? (
            <Table
              label="Groups"
              rows={l}
              cols={[
                { h: 'Name', c: (g) => g.name },
                { h: 'Kind', c: (g) => g.kind },
                { h: 'Instances', r: true, c: (g) => g.members.length },
                {
                  h: '',
                  r: true,
                  c: (g) => (
                    <Button className="sm" kind="danger" onClick={() => del.mutate(g.id)}>
                      Delete
                    </Button>
                  ),
                },
              ]}
            />
          ) : (
            <span className="faint">No groups yet.</span>
          )
        }
      </Load>
      <div className="grid">
        <Field label="Name">
          <input name="name" required />
        </Field>
        <Field label="Kind">
          <select name="kind">
            {['branch', 'environment', 'region', 'project', 'other'].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </Field>
      </div>
    </Dialog>
  );
}

export function InstanceForm({
  value: v,
  onClose,
  onSaved,
}: {
  value: any;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const isNew = !v.id;
  const pools = useApi<any[]>('/pools');
  const groups = useApi<any[]>('/groups');
  const [ssl, setSsl] = useState(v.sslmode ?? 'prefer');
  const [backrest, setBackrest] = useState(Boolean(v.engine_config?.stanza));
  const e = v.engine_config ?? {};
  const [host, setHost] = useState(e.hostType ?? 'tls');
  const save = useAction(
    (b: any, api) => request(isNew ? 'POST' : 'PUT', `${api}/instances${isNew ? '' : `/${v.id}`}`, b),
    {
      message: isNew ? 'Server added. Checking the connection' : 'Saved',
      done: (r) => {
        onClose();
        onSaved(r.id);
      },
    },
  );
  const submit = (f: FormData) => {
    const s = (k: string) => String(f.get(k) ?? '').trim();
    const n = (k: string) => (s(k) ? Number(s(k)) : undefined);
    save.mutate({
      name: s('name'),
      host: s('host'),
      port: n('port'),
      dbname: s('dbname') || 'postgres',
      username: s('username'),
      ...(f.get('password') ? { password: String(f.get('password')) } : {}),
      sslmode: ssl,
      sslRootCert: s('ca') || null,
      poolId: s('pool') || null,
      groupIds: f.getAll('groups'),
      protected: f.get('protected') === 'on',
      rpoTargetSeconds: Math.round(Number(s('rpo')) * 60),
      rtoTargetSeconds: Math.round(Number(s('rto')) * 60),
      checks: v.checks ?? [],
      ...(backrest
        ? {
            pgbackrest: {
              stanza: s('stanza'),
              pgPath: s('pgPath'),
              hostType: host,
              host: s('bhost') || undefined,
              hostPort: n('bport'),
              pgPort: n('pgPort'),
              pgUser: s('pgUser') || undefined,
              socketPath: s('socketPath') || undefined,
              retentionFull: n('retentionFull'),
              tlsCert: s('tlsCert') || undefined,
              tlsKey: s('tlsKey') || undefined,
              tlsCa: s('tlsCa') || undefined,
              cipherPass: s('cipherPass') || undefined,
            },
          }
        : {}),
    });
  };
  return (
    <Dialog
      title={isNew ? 'Connect a PostgreSQL server' : `Edit ${v.name}`}
      onClose={onClose}
      onSubmit={submit}
      submit={isNew ? 'Connect' : 'Save'}
      busy={save.isPending}
    >
      <Field label="Name">
        <input name="name" defaultValue={v.name} required autoFocus placeholder="orders-production" />
      </Field>
      <div className="grid">
        <Field label="Host" hint="As seen from the worker, not from your browser">
          <input name="host" defaultValue={v.host} required placeholder="db.internal" />
        </Field>
        <Field label="Port">
          <input name="port" type="number" defaultValue={v.port ?? 5432} required />
        </Field>
      </div>
      <div className="grid">
        <Field label="User">
          <input
            name="username"
            defaultValue={v.username}
            required
            autoComplete="off"
            placeholder="walquor"
          />
        </Field>
        <Field label="Password" hint={isNew ? undefined : 'Leave empty to keep the current one'}>
          <input name="password" type="password" required={isNew} autoComplete="new-password" />
        </Field>
      </div>
      <div className="grid">
        <Field label="Encryption in transit">
          <select value={ssl} onChange={(x) => setSsl(x.target.value)}>
            <option value="verify-full">Verify certificate and host name</option>
            <option value="verify-ca">Verify certificate</option>
            <option value="require">Encrypt without verification</option>
            <option value="prefer">Encrypt if the server supports it</option>
            <option value="disable">No encryption</option>
          </select>
        </Field>
        <Field label="Maintenance database">
          <input name="dbname" defaultValue={v.dbname ?? 'postgres'} />
        </Field>
      </div>
      {ssl.startsWith('verify') && (
        <Field label="CA certificate (PEM)" hint="Leave empty to use the system's trusted authorities">
          <textarea name="ca" rows={3} defaultValue={v.ssl_root_cert ?? ''} />
        </Field>
      )}
      {isNew && (
        <details>
          <summary>Create a suitable database role</summary>
          <div className="stack" style={{ marginTop: 8, gap: 8 }}>
            <pre>
              {
                "CREATE ROLE walquor LOGIN REPLICATION PASSWORD '…';\nGRANT pg_read_all_data, pg_monitor TO walquor;"
              }
            </pre>
            <span className="small muted">
              REPLICATION is needed for physical backups and WAL archiving, pg_read_all_data for logical
              backups. Superuser rights are not required.
            </span>
          </div>
        </details>
      )}
      <fieldset>
        <legend>Objectives</legend>
        <div className="grid">
          <Field label="Maximum data loss, RPO (minutes)">
            <input
              name="rpo"
              type="number"
              min={1}
              defaultValue={(v.rpo_target_seconds ?? 900) / 60}
              required
            />
          </Field>
          <Field label="Maximum recovery time, RTO (minutes)">
            <input
              name="rto"
              type="number"
              min={1}
              defaultValue={(v.rto_target_seconds ?? 7200) / 60}
              required
            />
          </Field>
        </div>
      </fieldset>
      <fieldset>
        <legend>Placement</legend>
        <div className="grid">
          <Field label="Worker pool" hint="Only workers of this pool connect to the server">
            <select
              name="pool"
              defaultValue={
                v.pool_id ?? pools.data?.find((p) => p.workers.some((w: any) => w.online))?.id ?? ''
              }
              key={pools.data?.length}
            >
              {pools.data?.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.workers.some((w: any) => w.online) ? '' : ' (no worker online)'}
                </option>
              ))}
            </select>
          </Field>
          {(groups.data?.length ?? 0) > 0 && (
            <Field label="Groups">
              <select
                name="groups"
                multiple
                size={Math.min(4, groups.data!.length)}
                defaultValue={v.groups?.map((g: any) => g.id) ?? []}
              >
                {groups.data!.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.kind}: {g.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        <Check1
          name="protected"
          defaultChecked={v.protected ?? isNew}
          label="Protect this server from being a restore target"
          hint="Restores into it are refused until you clear this box. Recommended for production."
        />
      </fieldset>
      <fieldset>
        <legend>pgBackRest</legend>
        <Check1
          label="This server is managed with pgBackRest"
          checked={backrest}
          onChange={(x) => setBackrest(x.target.checked)}
          hint="Needs pgBackRest on the database host. Not required for agentless backups."
        />
        {backrest && (
          <>
            <div className="choices">
              <Choice
                name="hostType"
                title="TLS server on the database host"
                hint="pgbackrest server, certificate login"
                checked={host === 'tls'}
                onChange={() => setHost('tls')}
              />
              <Choice
                name="hostType"
                title="Same machine"
                hint="The worker sees the data directory"
                checked={host === 'local'}
                onChange={() => setHost('local')}
              />
            </div>
            <div className="grid">
              <Field label="Stanza">
                <input name="stanza" defaultValue={e.stanza ?? 'main'} required />
              </Field>
              <Field label="Data directory on the host">
                <input
                  name="pgPath"
                  defaultValue={e.pgPath}
                  required
                  placeholder="/var/lib/postgresql/17/main"
                />
              </Field>
              <Field label="Full backups to keep">
                <input name="retentionFull" type="number" min={1} defaultValue={e.retentionFull ?? 4} />
              </Field>
              <Field label="PostgreSQL port on the host">
                <input name="pgPort" type="number" defaultValue={e.pgPort ?? 5432} />
              </Field>
            </div>
            {host === 'tls' ? (
              <>
                <div className="grid">
                  <Field label="pgBackRest host">
                    <input name="bhost" defaultValue={e.host} required />
                  </Field>
                  <Field label="TLS port">
                    <input name="bport" type="number" defaultValue={e.hostPort ?? 8432} />
                  </Field>
                </div>
                {(['tlsCert', 'tlsKey', 'tlsCa'] as const).map((k) => (
                  <Field
                    key={k}
                    label={
                      {
                        tlsCert: 'Client certificate (PEM)',
                        tlsKey: 'Client key (PEM)',
                        tlsCa: 'CA certificate (PEM)',
                      }[k]
                    }
                    hint={isNew ? undefined : 'Leave empty to keep'}
                  >
                    <textarea name={k} rows={2} required={isNew} />
                  </Field>
                ))}
              </>
            ) : (
              <div className="grid">
                <Field label="Socket directory">
                  <input name="socketPath" defaultValue={e.socketPath} placeholder="/var/run/postgresql" />
                </Field>
                <Field label="Local user">
                  <input name="pgUser" defaultValue={e.pgUser} placeholder="postgres" />
                </Field>
              </div>
            )}
            <Field
              label="Repository cipher passphrase"
              hint="Must match repo1-cipher-pass on the host. Leave empty to generate one or keep the current one."
            >
              <input name="cipherPass" type="password" autoComplete="off" />
            </Field>
          </>
        )}
      </fieldset>
    </Dialog>
  );
}

const TABS = [
  ['', 'Status'],
  ['timeline', 'Recovery timeline'],
  ['backups', 'Backups'],
  ['objectives', 'Objectives'],
  ['checks', 'Recovery checks'],
  ['requirements', 'Requirements'],
  ['cleanup', 'Cleanup'],
] as const;
export function InstancePage() {
  const { id, tab = '' } = useParams();
  const o = useOrg();
  const q = useApi<any>(`/instances/${id}`);
  const [dlg, setDlg] = useState<string | null>(null);
  const check = useAction((_: void, api) => request('POST', `${api}/instances/${id}/check`), {
    message: 'Checking the connection',
  });
  const pause = useAction(
    (paused: boolean, api) => request('POST', `${api}/instances/${id}/pause`, { paused }),
    { message: 'Saved' },
  );
  return (
    <Load q={q}>
      {(i) => (
        <>
          <Head
            crumb={<Link to={`${o.base}/instances`}>Instances</Link>}
            title={
              <span className="row">
                {i.name}
                <State s={i.protection.state} />
              </span>
            }
            sub={
              i.protection.reasons.join(' · ') || (
                <span className="mono">
                  {i.username}@{i.host}:{i.port}
                </span>
              )
            }
          >
            {!i.decommissioned_at && o.can('backup:run') && (
              <Button
                onClick={() => setDlg('backup')}
                disabled={!i.policies.length}
                title={i.policies.length ? undefined : 'Assign a policy first'}
              >
                <Play />
                Back up now
              </Button>
            )}
            {o.can('restore:run') && i.protection.lastBackup && (
              <Link className="btn primary" to={`${o.base}/instances/${id}/recover`}>
                <RotateCcw />
                Recover
              </Link>
            )}
          </Head>
          <nav className="tabs" aria-label="Instance">
            {TABS.map(([k, l]) => (
              <NavLink key={k} end to={`${o.base}/instances/${id}${k ? `/${k}` : ''}`}>
                {l}
              </NavLink>
            ))}
          </nav>
          {tab === '' && (
            <Status
              i={i}
              onEdit={() => setDlg('edit')}
              onCheck={() => check.mutate()}
              onPause={(p) => pause.mutate(p)}
              onDialog={setDlg}
            />
          )}
          {tab === 'timeline' && <TimelineTab id={id!} />}
          {tab === 'backups' && <InstanceBackups id={id!} />}
          {tab === 'objectives' && <ObjectivesTab id={id!} />}
          {tab === 'checks' && <ChecksTab i={i} />}
          {tab === 'requirements' && <Requirements id={id!} />}
          {tab === 'cleanup' && <Cleanup id={id!} />}
          {dlg === 'edit' && (
            <InstanceForm value={i} onClose={() => setDlg(null)} onSaved={() => q.refetch()} />
          )}
          {dlg === 'backup' && <BackupNow i={i} onClose={() => setDlg(null)} />}
          {dlg === 'slot' && <ReleaseSlot i={i} onClose={() => setDlg(null)} />}
          {dlg === 'retire' && <Retire i={i} onClose={() => setDlg(null)} />}
          {dlg === 'delete' && <Forget i={i} onClose={() => setDlg(null)} />}
        </>
      )}
    </Load>
  );
}
function BackupNow({ i, onClose }: { i: any; onClose: () => void }) {
  const o = useOrg();
  const nav = useNavigate();
  const [pid, setPid] = useState(i.policies[0].id);
  const p = i.policies.find((x: any) => x.id === pid);
  const run = useAction(
    (type: string, api) => request('POST', `${api}/instances/${i.id}/backups`, { policyId: pid, type }),
    { done: (r) => nav(`${o.base}/jobs/${r.jobId}`) },
  );
  return (
    <Dialog
      title={`Back up ${i.name}`}
      onClose={onClose}
      submit="Start backup"
      busy={run.isPending}
      onSubmit={(f) => run.mutate(String(f.get('type') ?? 'full'))}
    >
      <Field label="Policy">
        <select value={pid} onChange={(e) => setPid(e.target.value)}>
          {i.policies.map((x: any) => (
            <option key={x.id} value={x.id}>
              {x.name} ({x.mode})
            </option>
          ))}
        </select>
      </Field>
      {p.mode !== 'logical' && (
        <div className="choices">
          <Choice
            name="type"
            value="full"
            defaultChecked
            title="Full"
            hint="Complete copy, independent of others"
          />
          <Choice
            name="type"
            value="incr"
            title="Incremental"
            hint={
              p.mode === 'physical'
                ? 'Changed blocks since the last backup; PostgreSQL 17+'
                : 'Changes since the last backup'
            }
          />
          {p.mode === 'pgbackrest' && (
            <Choice name="type" value="diff" title="Differential" hint="Changes since the last full backup" />
          )}
        </div>
      )}
    </Dialog>
  );
}

function Status({
  i,
  onEdit,
  onCheck,
  onPause,
  onDialog,
}: {
  i: any;
  onEdit: () => void;
  onCheck: () => void;
  onPause: (p: boolean) => void;
  onDialog: (d: string) => void;
}) {
  const o = useOrg();
  const p = i.protection;
  const w = p.wal;
  const slotAlive = w?.slotStatus && w.slotStatus !== 'released';
  return (
    <div className="stack">
      {i.last_error && i.status !== 'online' && (
        <Note kind="bad">
          <b>Connection problem</b>
          <div>{i.last_error}</div>
        </Note>
      )}
      {p.openGap && (
        <Note kind="bad">
          <b>
            WAL is missing from {p.openGap.from} to {p.openGap.to}
          </b>
          <div>
            {p.openGap.reason}. Recovery cannot cross this gap; a new full backup starts a new window.
          </div>
        </Note>
      )}
      <dl className="facts">
        <div>
          <dt>Data loss if it failed now</dt>
          <dd>{duration(p.objectives.rpo.estimatedSeconds)}</dd>
          <div className="n">Estimate · target {duration(p.objectives.rpo.targetSeconds)}</div>
        </div>
        <div>
          <dt>Latest recoverable point</dt>
          <dd style={{ fontSize: 14, paddingTop: 3 }}>
            {at(p.objectives.rpo.recoverableAt, { seconds: true })}
          </dd>
          <div className="n">
            {p.objectives.rpo.source === 'wal'
              ? 'Confirmed by stored WAL'
              : p.objectives.rpo.source === 'backup'
                ? 'From the last backup, no WAL'
                : 'None'}
          </div>
        </div>
        <div>
          <dt>Last measured recovery</dt>
          <dd>{duration(p.objectives.rto.measuredSeconds)}</dd>
          <div className="n">
            {p.objectives.rto.measuredAt ? (
              <>
                Measured <Ago t={p.objectives.rto.measuredAt} />
              </>
            ) : (
              'Run a verification to measure'
            )}{' '}
            · target {duration(p.objectives.rto.targetSeconds)}
          </div>
        </div>
        <div>
          <dt>Expected recovery time</dt>
          <dd>{duration(p.objectives.rto.estimatedSeconds)}</dd>
          <div className="n">
            {p.objectives.rto.samples
              ? `Estimate from ${p.objectives.rto.samples} measurement${p.objectives.rto.samples > 1 ? 's' : ''}`
              : 'No data yet'}
          </div>
        </div>
      </dl>
      <div className="cols">
        <div className="stack">
          <Panel title="WAL archiving" actions={w && <State s={w.desired ? w.status : 'stopped'} />} body>
            {w ? (
              <>
                {w.error && (
                  <div style={{ marginBottom: 12 }}>
                    <Note kind="warn">{w.error}</Note>
                  </div>
                )}
                <Table
                  label="WAL positions"
                  rows={[
                    { id: '1', n: 'Written on the source', l: w.sourceLsn, d: '' },
                    {
                      id: '2',
                      n: 'Received by the worker',
                      l: w.receivedLsn,
                      d: w.worker ? `Worker ${w.worker}` : 'No worker',
                    },
                    {
                      id: '3',
                      n: 'Stored in backup storage',
                      l: w.durableLsn,
                      d: w.lagBytes === null ? '' : `${bytes(w.lagBytes)} behind the source`,
                    },
                  ]}
                  cols={[
                    { h: 'Stage', c: (r) => r.n },
                    { h: 'Position', c: (r) => <code>{r.l ?? '–'}</code> },
                    { h: '', c: (r) => <span className="muted">{r.d}</span> },
                  ]}
                />
                <dl className="kv" style={{ marginTop: 14 }}>
                  <dt>Recoverable until</dt>
                  <dd>{at(w.recoverableAt, { seconds: true })}</dd>
                  <dt>Replication slot</dt>
                  <dd>
                    <code>{w.slot}</code> {w.slotStatus && <span className="muted">({w.slotStatus})</span>}
                  </dd>
                  <dt>Held back on the source</dt>
                  <dd>{bytes(w.retainedBytes)}</dd>
                  <dt>Waiting for storage</dt>
                  <dd>
                    {w.pendingSegments} segments · {bytes(w.bytesPerSecond)}/s archived
                  </dd>
                  <dt>PostgreSQL timeline</dt>
                  <dd>{w.timeline ?? '–'}</dd>
                </dl>
                {!w.desired && slotAlive && (
                  <div style={{ marginTop: 12 }}>
                    <Note kind="warn">
                      Archiving is off but the slot still exists. The source keeps all WAL for it until you
                      release it.
                    </Note>
                  </div>
                )}
              </>
            ) : (
              <Empty title="Not configured">
                Without WAL archiving you can only recover to the moments when backups were taken. Enable it
                in a physical policy.
              </Empty>
            )}
          </Panel>
          <Panel title="Databases">
            {i.inspection.databases?.length ? (
              <Table
                label="Databases"
                rows={i.inspection.databases}
                cols={[
                  { h: 'Name', c: (d: any) => <code>{d.name}</code> },
                  {
                    h: 'Access',
                    c: (d: any) =>
                      d.canConnect ? 'Readable' : <span className="muted">No CONNECT privilege</span>,
                  },
                  { h: 'Size', r: true, c: (d: any) => bytes(d.bytes) },
                ]}
              />
            ) : (
              <Empty title="Not inspected yet">The list appears after the first successful connection.</Empty>
            )}
          </Panel>
          {i.sandboxes.length > 0 && (
            <Panel title="Running recovery sandboxes">
              <Table
                label="Sandboxes"
                rows={i.sandboxes}
                cols={[
                  { h: 'Worker', c: (s: any) => s.worker },
                  {
                    h: 'Connect on the worker',
                    c: (s: any) => (
                      <code>
                        psql -h {s.endpoint.socketDir} -U {s.endpoint.user}
                      </code>
                    ),
                  },
                  { h: 'Expires', c: (s: any) => <Ago t={s.expires_at} /> },
                ]}
              />
            </Panel>
          )}
        </div>
        <div className="stack">
          <Panel
            title="Server"
            actions={
              <>
                {o.can('backup:run') && (
                  <Button className="sm" onClick={onCheck}>
                    <RefreshCw />
                    Check
                  </Button>
                )}
                {o.can('instance:manage') && !i.decommissioned_at && (
                  <Button className="sm" onClick={onEdit}>
                    Edit
                  </Button>
                )}
              </>
            }
            body
          >
            <dl className="kv">
              <dt>Connection</dt>
              <dd>
                <State s={i.status} />
              </dd>
              <dt>Checked</dt>
              <dd>
                <Ago t={i.last_checked_at} />
              </dd>
              <dt>Version</dt>
              <dd>PostgreSQL {pgv(i.server_version_num)}</dd>
              <dt>Size</dt>
              <dd>{bytes(i.size_bytes)}</dd>
              <dt>TLS</dt>
              <dd>
                {i.inspection.tls === undefined ? '–' : i.inspection.tls ? 'Encrypted' : 'Not encrypted'}
              </dd>
              <dt>System identifier</dt>
              <dd>
                <code>{i.system_identifier ?? '–'}</code>
              </dd>
              <dt>Worker pool</dt>
              <dd>{i.pool}</dd>
              <dt>Restore target</dt>
              <dd>{i.protected ? 'Refused (protected)' : 'Allowed'}</dd>
            </dl>
          </Panel>
          <Panel title="Policies" body>
            {i.policies.length ? (
              <div className="stack" style={{ gap: 6 }}>
                {i.policies.map((x: any) => (
                  <div key={x.id} className="row">
                    <Link to={`${o.base}/policies`}>{x.name}</Link>
                    <Badge>{x.mode}</Badge>
                    {x.wal && <Badge tone="info">WAL</Badge>}
                  </div>
                ))}
                {i.nextRuns.map((r: any, n: number) => (
                  <div key={n} className="small muted">
                    Next {r.kind === 'verify' ? 'verification' : `${r.kind} backup`}:{' '}
                    <Ago t={r.next_run_at} />
                  </div>
                ))}
              </div>
            ) : (
              <span className="muted">
                No policy is assigned. <Link to={`${o.base}/policies`}>Open policies</Link>
              </span>
            )}
          </Panel>
          {o.can('instance:manage') && (
            <Panel title="Lifecycle" body>
              <div className="stack" style={{ gap: 8, alignItems: 'flex-start' }}>
                {!i.decommissioned_at && (
                  <Button onClick={() => onPause(!i.paused)}>
                    {i.paused ? 'Resume protection' : 'Pause protection'}
                  </Button>
                )}
                {slotAlive && (i.paused || !w.desired) && (
                  <Button onClick={() => onDialog('slot')}>Release replication slot</Button>
                )}
                {!i.decommissioned_at ? (
                  <Button kind="danger" onClick={() => onDialog('retire')}>
                    Decommission
                  </Button>
                ) : (
                  <>
                    <RetirementReport id={i.id} />
                    <Button kind="danger" onClick={() => onDialog('delete')}>
                      Forget instance
                    </Button>
                  </>
                )}
              </div>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
function ReleaseSlot({ i, onClose }: { i: any; onClose: () => void }) {
  const act = useAction(
    (_: void, api) => request('POST', `${api}/instances/${i.id}/release-slot`, { confirm: i.name }),
    { message: 'Releasing the slot', done: onClose },
  );
  return (
    <Confirm
      title="Release the replication slot"
      word={i.name}
      submit="Drop slot"
      onClose={onClose}
      busy={act.isPending}
      onConfirm={() => act.mutate()}
    >
      <Note kind="warn">
        Walquor drops <code>{i.protection.wal.slot}</code> on the source. The source may then recycle WAL that
        is not archived yet, so continuous recovery ends here. Existing backups stay usable.
      </Note>
    </Confirm>
  );
}
function Forget({ i, onClose }: { i: any; onClose: () => void }) {
  const o = useOrg();
  const nav = useNavigate();
  const act = useAction((_: void, api) => request('DELETE', `${api}/instances/${i.id}`), {
    message: 'Instance removed',
    done: () => nav(`${o.base}/instances`),
  });
  return (
    <Confirm
      title="Forget this instance"
      word={i.name}
      submit="Forget"
      onClose={onClose}
      busy={act.isPending}
      onConfirm={() => act.mutate()}
    >
      <p>
        Removes the connection and its history from Walquor. This works only when no backups of it are left.
      </p>
    </Confirm>
  );
}
function Retire({ i, onClose }: { i: any; onClose: () => void }) {
  const [mode, setMode] = useState('keep');
  const [slot, setSlot] = useState(true);
  const act = useAction(
    (_: void, api) =>
      request('POST', `${api}/instances/${i.id}/decommission`, {
        confirm: i.name,
        releaseSlot: slot,
        backups: mode,
      }),
    { message: 'Decommissioned', done: onClose },
  );
  return (
    <Confirm
      title={`Decommission ${i.name}`}
      word={i.name}
      submit="Decommission"
      onClose={onClose}
      busy={act.isPending}
      onConfirm={() => act.mutate()}
    >
      <p>
        Ends scheduled backups and WAL archiving for this server. The PostgreSQL server itself is not touched,
        except for the replication slot.
      </p>
      <div className="choices">
        <Choice
          name="b"
          title="Keep existing backups"
          hint="They stay available for recovery and export"
          checked={mode === 'keep'}
          onChange={() => setMode('keep')}
        />
        <Choice
          name="b"
          title="Delete existing backups"
          hint="Held and locked copies remain; the report lists them"
          checked={mode === 'delete'}
          onChange={() => setMode('delete')}
        />
      </div>
      {i.protection.wal && (
        <Check1
          label="Drop Walquor's replication slot on the source"
          hint="Recommended. A leftover slot fills the source's disk with WAL."
          checked={slot}
          onChange={(e) => setSlot(e.target.checked)}
        />
      )}
      {mode === 'delete' && (
        <Note kind="bad">Deleted backups cannot be brought back. Export what you still need first.</Note>
      )}
    </Confirm>
  );
}
function RetirementReport({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const q = useApi<any>(open ? `/instances/${id}/retirement-report` : null);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Retirement report</Button>
      {open && (
        <Dialog title="Retirement report" onClose={() => setOpen(false)}>
          <Load q={q}>
            {(r) => (
              <>
                <dl className="kv">
                  <dt>Decommissioned</dt>
                  <dd>{at(r.instance.decommissionedAt)}</dd>
                  <dt>Backups that still exist</dt>
                  <dd>{r.remainingBackups}</dd>
                  <dt>WAL files that still exist</dt>
                  <dd>{r.remainingWal.reduce((s: number, x: any) => s + x.files, 0)}</dd>
                </dl>
                {r.deletedObjects.length > 0 && (
                  <Table
                    label="Deletions"
                    rows={r.deletedObjects}
                    cols={[
                      { h: 'Storage', c: (x: any) => x.storage },
                      {
                        h: 'Outcome',
                        c: (x: any) =>
                          (
                            ({
                              deleted: 'Deleted',
                              marker: 'Hidden, older versions remain',
                              locked: 'Kept by Object Lock',
                              missing: 'Already gone',
                              pending: 'Not carried out yet',
                              error: 'Failed',
                            }) as any
                          )[x.outcome],
                      },
                      { h: 'Objects', r: true, c: (x: any) => x.objects },
                    ]}
                  />
                )}
                <div>
                  <h3>What this report cannot confirm</h3>
                  <ul style={{ paddingLeft: 18 }}>
                    {r.limitations.map((l: string) => (
                      <li key={l}>{l}</li>
                    ))}
                  </ul>
                </div>
              </>
            )}
          </Load>
        </Dialog>
      )}
    </>
  );
}

function TimelineTab({ id }: { id: string }) {
  const o = useOrg();
  const nav = useNavigate();
  const [st, setSt] = useState('');
  const storages = useApi<any[]>('/storages');
  const q = useApi<any>(`/instances/${id}/timeline${st ? `?storage=${st}` : ''}`);
  return (
    <div className="stack">
      <Panel
        title="Recoverable moments"
        body
        actions={
          <select
            aria-label="Storage"
            value={st}
            onChange={(e) => setSt(e.target.value)}
            style={{ width: 'auto' }}
          >
            <option value="">All storages combined</option>
            {storages.data?.map((s) => (
              <option key={s.id} value={s.id}>
                Only {s.name}
              </option>
            ))}
          </select>
        }
      >
        <Load q={q}>
          {(d) =>
            d.backups.length ? (
              <Timeline
                data={d}
                value={null}
                onPick={
                  o.can('restore:run')
                    ? (t) => nav(`${o.base}/instances/${id}/recover?at=${encodeURIComponent(t)}`)
                    : undefined
                }
              />
            ) : (
              <Empty title="Nothing to recover yet">
                The timeline starts with the first completed backup.
              </Empty>
            )
          }
        </Load>
      </Panel>
      {q.data && q.data.windows.length > 0 && (
        <Panel title="Recovery windows">
          <Table
            label="Recovery windows"
            rows={[...q.data.windows].reverse()}
            cols={[
              { h: 'From', c: (w: any) => at(w.from, { seconds: true }) },
              { h: 'To', c: (w: any) => at(w.to, { seconds: true }) },
              { h: 'Length', c: (w: any) => duration((Date.parse(w.to) - Date.parse(w.from)) / 1000) },
              { h: 'PostgreSQL timeline', c: (w: any) => w.timeline },
              { h: 'Base backups', r: true, c: (w: any) => w.backupIds.length },
            ]}
          />
        </Panel>
      )}
      {q.data?.wal.length > 0 && (
        <Panel title="Archived WAL">
          <Table
            label="Archived WAL"
            rows={q.data.wal}
            cols={[
              { h: 'PostgreSQL timeline', c: (w: any) => w.timeline },
              { h: 'From', c: (w: any) => <code>{w.from}</code> },
              { h: 'To', c: (w: any) => <code>{w.to}</code> },
              { h: 'Segments', r: true, c: (w: any) => w.segments },
            ]}
          />
        </Panel>
      )}
      {q.data?.gaps.length > 0 && (
        <Panel title="Recorded gaps">
          <Table
            label="WAL gaps"
            rows={q.data.gaps}
            cols={[
              {
                h: 'Missing',
                c: (g: any) => (
                  <code>
                    {g.from} – {g.to}
                  </code>
                ),
              },
              { h: 'Reason', c: (g: any) => g.reason },
              { h: 'Detected', c: (g: any) => at(g.detected_at) },
            ]}
          />
        </Panel>
      )}
    </div>
  );
}
function InstanceBackups({ id }: { id: string }) {
  const b = useApi<any[]>(`/backups?instance=${id}`);
  const r = useApi<any[]>(`/restores?instance=${id}`);
  return (
    <div className="stack">
      <Panel title="Backups">
        <Load q={b} empty={<Empty title="No backups yet" />}>
          {(d) => <BackupTable rows={d} />}
        </Load>
      </Panel>
      <Panel title="Recoveries and verifications">
        <Load q={r} empty={<Empty title="Nothing was restored yet" />}>
          {(d) => <RestoreTable rows={d} />}
        </Load>
      </Panel>
    </div>
  );
}
function ObjectivesTab({ id }: { id: string }) {
  const o = useOrg();
  const q = useApi<any>(`/instances/${id}/objectives`);
  return (
    <Load q={q}>
      {(d) => (
        <div className="stack">
          <Panel title="Estimated data loss over the last 7 days (RPO)" body>
            {d.rpoHistory.length ? (
              <LineChart
                title="Highest estimated data loss per 15 minutes"
                target={d.rpo.targetSeconds}
                format={duration}
                points={d.rpoHistory.map((p: any) => ({ at: p.at, v: p.max_seconds }))}
              />
            ) : (
              <Empty title="No samples yet">
                Walquor records one sample per minute while the instance is protected.
              </Empty>
            )}
            <p className="small faint" style={{ marginTop: 8 }}>
              Highest value in each 15-minute interval, calculated from the last point that stored WAL and
              backups can prove.
            </p>
          </Panel>
          <Panel title="Measured recoveries (RTO)">
            {d.rtoHistory.length ? (
              <>
                <div className="body">
                  <LineChart
                    title="Duration of real recoveries"
                    target={d.rto.targetSeconds}
                    format={duration}
                    points={[...d.rtoHistory].reverse().map((p: any) => ({ at: p.at, v: p.seconds }))}
                  />
                </div>
                <Table
                  label="Measured recoveries"
                  rows={d.rtoHistory.slice(0, 15)}
                  to={(r: any) => `${o.base}/recovery/${r.id}`}
                  cols={[
                    { h: 'Finished', c: (r: any) => at(r.at) },
                    { h: 'Kind', c: (r: any) => (r.kind === 'verify' ? 'Verification' : 'Restore') },
                    { h: 'Data', r: true, c: (r: any) => bytes(r.bytes) },
                    { h: 'Transfer', r: true, c: (r: any) => duration(r.timings?.transferSeconds) },
                    { h: 'WAL replay', r: true, c: (r: any) => duration(r.timings?.recoverySeconds) },
                    { h: 'Total', r: true, c: (r: any) => <b>{duration(r.seconds)}</b> },
                  ]}
                />
              </>
            ) : (
              <Empty title="No recovery was measured yet">
                RTO is measured only by real recoveries. Run a verification to get the first value.
              </Empty>
            )}
          </Panel>
        </div>
      )}
    </Load>
  );
}
const OPS = { eq: '=', ne: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', exists: 'returns a row' } as Record<
  string,
  string
>;
function ChecksTab({ i }: { i: any }) {
  const o = useOrg();
  const [add, setAdd] = useState(false);
  const [op, setOp] = useState('gte');
  const save = useAction(
    (checks: any[], api) =>
      request('PUT', `${api}/instances/${i.id}`, {
        name: i.name,
        host: i.host,
        port: i.port,
        dbname: i.dbname,
        username: i.username,
        sslmode: i.sslmode,
        sslRootCert: i.ssl_root_cert,
        poolId: i.pool_id,
        groupIds: i.groups.map((g: any) => g.id),
        protected: i.protected,
        rpoTargetSeconds: i.rpo_target_seconds,
        rtoTargetSeconds: i.rto_target_seconds,
        checks,
      }),
    { message: 'Checks saved', done: () => setAdd(false) },
  );
  return (
    <Panel
      title="SQL checks after every test restore"
      actions={
        o.can('instance:manage') && (
          <Button className="sm" onClick={() => setAdd(true)}>
            <Plus />
            Add check
          </Button>
        )
      }
    >
      {i.checks.length ? (
        <Table
          label="Recovery checks"
          rows={i.checks}
          cols={[
            { h: 'Name', c: (c: any) => <b>{c.name}</b> },
            { h: 'Database', c: (c: any) => <code>{c.database}</code> },
            { h: 'Query', c: (c: any) => <code>{c.sql}</code> },
            {
              h: 'Expected',
              c: (c: any) => (
                <span className="nowrap">
                  {OPS[c.expect.op]} {c.expect.value}
                </span>
              ),
            },
            {
              h: '',
              r: true,
              c: (c: any) =>
                o.can('instance:manage') && (
                  <Button
                    className="sm"
                    kind="danger"
                    onClick={() => save.mutate(i.checks.filter((x: any) => x !== c))}
                  >
                    Remove
                  </Button>
                ),
            },
          ]}
        />
      ) : (
        <Empty title="No checks defined">
          Walquor always checks that PostgreSQL starts and every catalog is readable. Add queries that prove
          your own data is there, for example that yesterday's orders exist.
        </Empty>
      )}
      {add && (
        <Dialog
          title="Add a recovery check"
          onClose={() => setAdd(false)}
          busy={save.isPending}
          submit="Add check"
          onSubmit={(f) =>
            save.mutate([
              ...i.checks,
              {
                name: f.get('name'),
                database: f.get('database'),
                sql: f.get('sql'),
                expect: { op, ...(op === 'exists' ? {} : { value: String(f.get('value')) }) },
              },
            ])
          }
        >
          <Field label="Name">
            <input name="name" required autoFocus placeholder="Orders from the last day exist" />
          </Field>
          <Field label="Database">
            <select name="database">
              {(i.inspection.databases ?? []).map((d: any) => (
                <option key={d.name}>{d.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Query" hint="One read-only statement. The first column of the first row is compared.">
            <textarea
              name="sql"
              rows={4}
              required
              placeholder="select count(*) from orders where created_at > now() - interval '2 days'"
            />
          </Field>
          <div className="grid">
            <Field label="Comparison">
              <select value={op} onChange={(e) => setOp(e.target.value)}>
                {Object.entries(OPS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </Field>
            {op !== 'exists' && (
              <Field label="Value">
                <input name="value" required />
              </Field>
            )}
          </div>
        </Dialog>
      )}
    </Panel>
  );
}
function Requirements({ id }: { id: string }) {
  const o = useOrg();
  const q = useQuery<any, any>({
    queryKey: ['compat', id],
    queryFn: () => request('GET', `${o.api}/instances/${id}/compatibility`),
  });
  const names: [string, string, string][] = [
    ['logical', 'Logical backup', 'pg_dump of single databases'],
    ['physical', 'Physical backup', 'Agentless copy of the whole cluster'],
    ['physical_wal', 'Physical with WAL archiving', 'Recovery to any moment'],
    ['physical_incremental', 'Incremental physical backup', 'PostgreSQL 17 and newer'],
    ['pgbackrest', 'pgBackRest', 'Needs software on the database host'],
  ];
  return (
    <Load q={q}>
      {(d) => (
        <div className="stack">
          <p className="muted">
            Inspected <Ago t={d.inspectedAt} />. Walquor never changes the server; apply the statements
            yourself and check the connection again.
          </p>
          {names.map(([k, title, sub]) => {
            const list = d.modes[k] as any[];
            const err = list.filter((c) => c.level === 'error').length;
            return (
              <Panel
                key={k}
                title={
                  <>
                    {title}{' '}
                    <span className="faint" style={{ fontWeight: 400 }}>
                      {sub}
                    </span>
                  </>
                }
                actions={err ? <Badge tone="bad">{err} to fix</Badge> : <Badge tone="good">Ready</Badge>}
              >
                <Table
                  label={title}
                  rows={list.filter((c) => c.level !== 'ok' || err === 0).slice(0, 12)}
                  cols={[
                    {
                      h: 'Check',
                      c: (c) => (
                        <State
                          s={{ ok: 'success', warning: 'warning', error: 'failed' }[c.level as string]!}
                          label={c.title}
                        />
                      ),
                    },
                    {
                      h: 'Finding',
                      c: (c) => (
                        <>
                          <div>{c.detail}</div>
                          {c.fix && (
                            <div style={{ marginTop: 6 }}>
                              <pre>{c.fix}</pre>
                              <div className="row" style={{ marginTop: 5 }}>
                                <Copy text={c.fix} />
                                {c.needsRestart && (
                                  <span className="small faint">Requires a server restart</span>
                                )}
                              </div>
                            </div>
                          )}
                        </>
                      ),
                    },
                  ]}
                />
              </Panel>
            );
          })}
        </div>
      )}
    </Load>
  );
}
function Cleanup({ id }: { id: string }) {
  const o = useOrg();
  const q = useApi<any[]>(`/instances/${id}/retention-preview`);
  const run = useAction((_: void, api) => request('POST', `${api}/instances/${id}/retention`), {
    message: 'Cleanup started',
  });
  const total = q.data?.reduce((s, p) => s + p.remove.length + p.walSegments, 0) ?? 0;
  return (
    <div className="stack">
      <Head
        title="Cleanup preview"
        sub="What the retention rules would do now. Nothing is deleted by looking at this page."
      >
        {o.can('backup:delete') && (
          <Button onClick={() => run.mutate()} busy={run.isPending} disabled={!total}>
            Apply now
          </Button>
        )}
      </Head>
      <Load
        q={q}
        empty={
          <Empty title="No rules apply">The instance has no backups from a policy with destinations.</Empty>
        }
      >
        {(plans) => (
          <>
            {plans.map((p) => (
              <Panel
                key={p.storageId + p.policyId}
                title={`${p.storageName}, policy ${p.policyName}`}
                actions={
                  <span className="muted">
                    {p.remove.length
                      ? `Removes ${p.remove.length} backups (${bytes(p.removeBytes)})`
                      : 'Removes no backups'}
                    {p.walSegments ? ` and ${p.walSegments} WAL files (${bytes(p.walBytes)})` : ''}
                  </span>
                }
              >
                <Table
                  label="Kept backups"
                  rows={[
                    ...p.keep.map((k: any) => ({ ...k, keep: true })),
                    ...p.remove.map((r: string) => ({ id: r, keep: false })),
                  ]}
                  to={(r: any) => `${o.base}/backups/${r.id}`}
                  cols={[
                    { h: 'Backup', c: (r: any) => <code>{r.id.slice(0, 8)}</code> },
                    {
                      h: 'Decision',
                      c: (r: any) =>
                        r.keep ? <Badge tone="good">Keep</Badge> : <Badge tone="warn">Remove</Badge>,
                    },
                    { h: 'Reason', c: (r: any) => (r.keep ? r.reasons.join(', ') : 'No rule keeps it') },
                  ]}
                />
              </Panel>
            ))}
          </>
        )}
      </Load>
    </div>
  );
}

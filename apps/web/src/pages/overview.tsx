import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Ago, at, bytes, duration, pgv, useApi, useOrg } from '../lib.tsx';
import { Badge, Empty, Head, Load, Note, Panel, Progress, State, Table } from '../ui.tsx';
import { JOB_NAMES } from './jobs.tsx';

export function Rpo({ o }: { o: any }) {
  if (o.rpo.estimatedSeconds === null) return <span className="faint">No recoverable point</span>;
  return (
    <>
      <span style={o.rpo.breached ? { color: 'var(--bad)', fontWeight: 600 } : undefined}>
        {duration(o.rpo.estimatedSeconds)}
      </span>{' '}
      <span className="faint">/ {duration(o.rpo.targetSeconds)}</span>
    </>
  );
}
export function Rto({ o }: { o: any }) {
  if (o.rto.measuredSeconds === null) return <span className="faint">Not measured</span>;
  return (
    <>
      <span style={o.rto.breached ? { color: 'var(--bad)', fontWeight: 600 } : undefined}>
        {duration(o.rto.measuredSeconds)}
      </span>{' '}
      <span className="faint">/ {duration(o.rto.targetSeconds)}</span>
    </>
  );
}

function Onboarding({ s, base, first }: { s: any; base: string; first?: string }) {
  const steps: [boolean, string, ReactNode, ReactNode][] = [
    [
      s.storage && s.storageHealthy,
      'Add a storage destination',
      'Where backups are kept: an S3 bucket or a mounted directory.',
      <Link key="go" className="btn primary sm" to={`${base}/storage?new=1`}>
        Add storage
      </Link>,
    ],
    [
      s.instance,
      'Connect PostgreSQL',
      'Host, user and password. Walquor inspects the server and changes nothing.',
      <Link key="go" className="btn primary sm" to={`${base}/instances?new=1`}>
        Connect server
      </Link>,
    ],
    [
      s.policy,
      'Create a backup policy',
      'Backup mode, schedule and retention for one or more servers.',
      <Link key="go" className="btn primary sm" to={`${base}/policies?new=1`}>
        Create policy
      </Link>,
    ],
    [
      s.backup,
      'Take the first backup',
      'Start it now or wait for the schedule.',
      first ? (
        <Link key="go" className="btn primary sm" to={`${base}/instances/${first}`}>
          Open instance
        </Link>
      ) : null,
    ],
    [
      s.verified,
      'Prove it can be restored',
      'A backup counts as verified only after Walquor restored it into an isolated PostgreSQL and checked it.',
      <Link key="go" className="btn primary sm" to={`${base}/backups`}>
        Verify a backup
      </Link>,
    ],
    [
      s.recoveryKit,
      'Save the recovery kit',
      'The keys you need to restore if this server is lost.',
      <Link key="go" className="btn primary sm" to={`${base}/keys`}>
        Save kit
      </Link>,
    ],
  ];
  const now = steps.findIndex(([d]) => !d);
  if (now < 0) return null;
  // Once a recovery was proven, the checklist has done its job; only the open safety step stays visible.
  if (s.backup && s.verified)
    return (
      <Note kind="warn">
        <div className="row">
          <span style={{ flex: 1 }}>
            <b>{steps[now]![1]}.</b> {steps[now]![2]}
          </span>
          {steps[now]![3]}
        </div>
      </Note>
    );
  return (
    <Panel
      title="Get to your first verified backup"
      actions={
        <span className="faint small">
          {steps.filter(([d]) => d).length} of {steps.length} done
        </span>
      }
    >
      <ol className="steps">
        {steps.map(([done, title, text, action], i) => (
          <li key={title} className={done ? 'done' : i === now ? 'now' : ''}>
            <span className="dot">{done ? <Check aria-label="Done" /> : i + 1}</span>
            <div className="grow">
              <b>{title}</b>
              {!done && <div className="muted small">{text}</div>}
            </div>
            {i === now && action}
          </li>
        ))}
      </ol>
    </Panel>
  );
}

export function Overview() {
  const o = useOrg();
  const q = useApi<any>('/overview');
  return (
    <Load q={q}>
      {(d) => {
        const n = (s: string) => d.instances.filter((i: any) => i.protection.state === s).length;
        const problems = n('at_risk') + n('unprotected');
        const wal = d.instances.filter((i: any) => i.protection.wal?.desired);
        const rpoBad = d.instances.filter(
          (i: any) =>
            i.protection.state !== 'paused' &&
            i.protection.objectives.rpo.breached &&
            i.protection.lastBackup,
        ).length;
        const rtoBad = d.instances.filter((i: any) => i.protection.objectives.rto.breached).length;
        return (
          <div className="stack">
            <Head
              title={o.name}
              sub={
                d.instances.length === 0
                  ? 'Nothing is protected yet'
                  : problems
                    ? `${problems} of ${d.instances.length} instances need attention`
                    : `All ${d.instances.length - n('paused')} active instances are protected`
              }
            />
            <Onboarding s={d.setup} base={o.base} first={d.instances[0]?.id} />
            {d.instances.length > 0 && (
              <dl className="facts">
                <div>
                  <dt>Protected instances</dt>
                  <dd>
                    {n('protected')} of {d.instances.length}
                  </dd>
                  <div className="n">{n('paused') ? `${n('paused')} paused` : 'Within RPO, WAL healthy'}</div>
                </div>
                <div>
                  <dt>Objective violations</dt>
                  <dd>{rpoBad + rtoBad}</dd>
                  <div className="n">
                    {rpoBad} RPO · {rtoBad} RTO
                  </div>
                </div>
                <div>
                  <dt>WAL streams</dt>
                  <dd>
                    {wal.length
                      ? `${wal.filter((i: any) => i.protection.wal.status === 'streaming').length} of ${wal.length}`
                      : '–'}
                  </dd>
                  <div className="n">{wal.length ? 'streaming' : 'Not configured'}</div>
                </div>
                <div>
                  <dt>Storage</dt>
                  <dd>
                    {d.storages.filter((s: any) => s.status === 'healthy').length} of {d.storages.length}
                  </dd>
                  <div className="n">
                    healthy · {bytes(d.storages.reduce((a: number, s: any) => a + s.used_bytes, 0))} stored
                  </div>
                </div>
                <div>
                  <dt>Workers</dt>
                  <dd>
                    {d.workers.online} of {d.workers.total}
                  </dd>
                  <div className="n">online · {d.workers.busy} jobs running</div>
                </div>
              </dl>
            )}
            {d.alerts.length > 0 && (
              <Panel title="Needs attention" actions={<Link to={`${o.base}/alerts`}>All alerts</Link>}>
                <Table
                  label="Open alerts"
                  rows={d.alerts.slice(0, 6)}
                  to={(a: any) =>
                    a.resource?.instanceId
                      ? `${o.base}/instances/${a.resource.instanceId}`
                      : `${o.base}/alerts`
                  }
                  cols={[
                    { h: 'Severity', c: (a: any) => <State s={a.severity} /> },
                    {
                      h: 'Problem',
                      c: (a: any) => (
                        <>
                          <b>{a.title}</b>
                          <div className="sub">{a.message}</div>
                        </>
                      ),
                    },
                    {
                      h: 'Since',
                      c: (a: any) => (
                        <span className="nowrap">
                          <Ago t={a.opened_at} />
                        </span>
                      ),
                    },
                  ]}
                />
              </Panel>
            )}
            <Panel title="Instances" actions={<Link to={`${o.base}/instances`}>Manage</Link>}>
              {d.instances.length ? (
                <Table
                  label="Instances"
                  rows={d.instances}
                  to={(i: any) => `${o.base}/instances/${i.id}`}
                  cols={[
                    {
                      h: 'Name',
                      c: (i: any) => (
                        <>
                          <Link to={`${o.base}/instances/${i.id}`}>
                            <b>{i.name}</b>
                          </Link>
                          <div className="sub">
                            PostgreSQL {pgv(i.server_version_num)} · {bytes(i.size_bytes)}
                          </div>
                        </>
                      ),
                    },
                    {
                      h: 'State',
                      c: (i: any) => (
                        <>
                          <State s={i.protection.state} />
                          {i.protection.reasons.length > 0 && (
                            <div className="sub">{i.protection.reasons.join(' · ')}</div>
                          )}
                        </>
                      ),
                    },
                    {
                      h: 'Data loss now / target',
                      c: (i: any) => (
                        <span className="num nowrap">
                          <Rpo o={i.protection.objectives} />
                        </span>
                      ),
                    },
                    {
                      h: 'Measured recovery / target',
                      c: (i: any) => (
                        <span className="num nowrap">
                          <Rto o={i.protection.objectives} />
                        </span>
                      ),
                    },
                    { h: 'Last backup', c: (i: any) => <Ago t={i.protection.lastBackup?.consistent_at} /> },
                    { h: 'Last verified', c: (i: any) => <Ago t={i.protection.lastVerified?.verified_at} /> },
                  ]}
                />
              ) : (
                <Empty title="No instances">
                  Connect the first PostgreSQL server to see its protection state here.
                </Empty>
              )}
            </Panel>
            <div className="half">
              <Panel title="Running and queued" actions={<Link to={`${o.base}/jobs`}>All jobs</Link>}>
                {d.jobs.length ? (
                  <Table
                    label="Active jobs"
                    rows={d.jobs}
                    to={(j: any) => `${o.base}/jobs/${j.id}`}
                    cols={[
                      {
                        h: 'Job',
                        c: (j: any) => (
                          <>
                            {JOB_NAMES[j.type] ?? j.type}
                            <div className="sub">{j.instance}</div>
                          </>
                        ),
                      },
                      {
                        h: 'Progress',
                        c: (j: any) =>
                          j.status === 'running' ? (
                            <Progress job={j} />
                          ) : (
                            <>
                              <State s="queued" />
                              <div className="sub">
                                {Date.parse(j.run_at) > Date.now() ? (
                                  <>
                                    starts <Ago t={j.run_at} />
                                  </>
                                ) : (
                                  'waiting for a worker'
                                )}
                              </div>
                            </>
                          ),
                      },
                    ]}
                  />
                ) : (
                  <Empty title="No active jobs" />
                )}
                {d.upcoming.length > 0 && (
                  <footer className="small muted">
                    Next:{' '}
                    {d.upcoming.slice(0, 3).map((u: any, i: number) => (
                      <span key={i}>
                        {i > 0 && ', '}
                        {u.kind === 'verify' ? 'verification' : `${u.kind} backup`} of {u.instance}{' '}
                        <Ago t={u.next_run_at} />
                      </span>
                    ))}
                  </footer>
                )}
              </Panel>
              <Panel title="Recently finished">
                {d.recent.length ? (
                  <Table
                    label="Recent operations"
                    rows={d.recent.slice(0, 7)}
                    to={(j: any) => `${o.base}/jobs/${j.id}`}
                    cols={[
                      {
                        h: 'Operation',
                        c: (j: any) => (
                          <>
                            {JOB_NAMES[j.type]}
                            <div className="sub">{j.instance}</div>
                          </>
                        ),
                      },
                      {
                        h: 'Result',
                        c: (j: any) => (
                          <State s={j.result?.report && !j.result.report.ok ? 'failed' : j.status} />
                        ),
                      },
                      {
                        h: 'Finished',
                        c: (j: any) => (
                          <span title={at(j.finished_at)}>
                            <Ago t={j.finished_at} />
                          </span>
                        ),
                      },
                    ]}
                  />
                ) : (
                  <Empty title="No operations yet" />
                )}
              </Panel>
            </div>
            {d.storages.some((s: any) => s.status === 'unavailable') && (
              <Panel title="Unavailable storage">
                <Table
                  label="Unavailable storage"
                  rows={d.storages.filter((s: any) => s.status === 'unavailable')}
                  to={() => `${o.base}/storage`}
                  cols={[
                    { h: 'Name', c: (s: any) => <b>{s.name}</b> },
                    { h: 'Error', c: (s: any) => s.last_error },
                    { h: 'Site', c: (s: any) => (s.site ? <Badge>{s.site}</Badge> : '–') },
                  ]}
                />
              </Panel>
            )}
          </div>
        );
      }}
    </Load>
  );
}

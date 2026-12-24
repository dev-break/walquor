import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Ago, at, duration, request, timeZone, useAction, useApi, useOrg } from '../lib.tsx';
import { Button, Check1, Empty, Head, Load, Note, Panel, Progress, State, Table } from '../ui.tsx';

export const JOB_NAMES: Record<string, string> = {
  backup: 'Backup',
  verify: 'Verification',
  restore: 'Restore',
  replicate: 'Copy backup',
  'replicate-wal': 'Copy WAL',
  cleanup: 'Cleanup',
  inspect: 'Connection check',
  'probe-storage': 'Storage check',
  import: 'Repository import',
  'release-slot': 'Release slot',
};
const took = (j: any) =>
  j.started_at
    ? duration(((j.finished_at ? Date.parse(j.finished_at) : Date.now()) - Date.parse(j.started_at)) / 1000)
    : '–';

export function Jobs({ schedules }: { schedules?: boolean }) {
  const o = useOrg();
  const [sys, setSys] = useState(false);
  const [status, setStatus] = useState('');
  const q = useApi<any[]>(schedules ? null : `/jobs?system=${sys}${status ? `&status=${status}` : ''}`);
  const s = useApi<any[]>(schedules ? '/schedules' : null);
  if (schedules)
    return (
      <>
        <Head
          title="Schedules"
          sub="Every planned run. Several schedulers may be active; each run still happens once"
        />
        <Panel>
          <Load q={s} empty={<Empty title="Nothing is scheduled">Add a schedule to a policy.</Empty>}>
            {(l) => (
              <Table
                label="Schedules"
                rows={l}
                cols={[
                  {
                    h: 'Next run',
                    c: (x) => (
                      <>
                        <Ago t={x.next_run_at} />
                        <div className="sub">{at(x.next_run_at)}</div>
                      </>
                    ),
                  },
                  {
                    h: 'What',
                    c: (x) =>
                      x.kind === 'verify'
                        ? 'Verification'
                        : `${{ full: 'Full', incr: 'Incremental', diff: 'Differential' }[x.kind as string]} backup`,
                  },
                  {
                    h: 'Instance',
                    c: (x) => <Link to={`${o.base}/instances/${x.instance_id}`}>{x.instance}</Link>,
                  },
                  { h: 'Policy', c: (x) => x.policy },
                  {
                    h: 'Schedule',
                    c: (x) => (
                      <>
                        <code>{x.cron}</code>
                        <div className="sub">{x.timezone}</div>
                      </>
                    ),
                  },
                  {
                    h: 'Last run',
                    c: (x) => (
                      <>
                        <Ago t={x.last_run_at} />
                        {x.last_status && (
                          <div>
                            <State s={x.last_status} />
                          </div>
                        )}
                      </>
                    ),
                  },
                  { h: '', c: (x) => x.paused && <State s="paused" /> },
                ]}
              />
            )}
          </Load>
        </Panel>
      </>
    );
  return (
    <>
      <Head title="Jobs" sub="Everything workers did and are doing">
        <select
          aria-label="Status"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          style={{ width: 'auto' }}
        >
          <option value="">All</option>
          <option value="active">Active</option>
          <option value="failed">Failed</option>
          <option value="succeeded">Succeeded</option>
        </select>
      </Head>
      <Panel>
        <Load q={q} empty={<Empty title="No jobs" />}>
          {(l) => (
            <Table
              label="Jobs"
              rows={l}
              to={(j) => `${o.base}/jobs/${j.id}`}
              cols={[
                {
                  h: 'Job',
                  c: (j) => (
                    <>
                      <Link to={`${o.base}/jobs/${j.id}`}>{JOB_NAMES[j.type] ?? j.type}</Link>
                      <div className="sub">{j.trigger === 'manual' ? j.requested_by : j.trigger}</div>
                    </>
                  ),
                },
                { h: 'Instance', c: (j) => j.instance ?? '–' },
                {
                  h: 'State',
                  c: (j) =>
                    j.status === 'running' ? (
                      <Progress job={j} />
                    ) : (
                      <>
                        <State
                          s={j.result?.report && !j.result.report.ok ? 'failed' : j.status}
                          label={j.status === 'queued' && j.attempt > 0 ? 'Retry waiting' : undefined}
                        />
                        {j.error_message && j.status !== 'succeeded' && (
                          <div className="sub" style={{ maxWidth: 420 }}>
                            {j.error_message}
                          </div>
                        )}
                      </>
                    ),
                },
                { h: 'Attempt', r: true, c: (j) => `${j.attempt} of ${j.max_attempts}` },
                { h: 'Worker', c: (j) => j.worker ?? '–' },
                { h: 'Started', c: (j) => <Ago t={j.started_at ?? j.created_at} /> },
                { h: 'Duration', r: true, c: took },
              ]}
            />
          )}
        </Load>
      </Panel>
      <div style={{ marginTop: 10 }}>
        <Check1
          label="Include routine connection and storage checks"
          checked={sys}
          onChange={(e) => setSys(e.target.checked)}
        />
      </div>
    </>
  );
}
export function JobPage() {
  const { id } = useParams();
  const o = useOrg();
  const q = useApi<any>(`/jobs/${id}`, {
    refetchInterval: (x) =>
      ['queued', 'running'].includes((x.state.data as any)?.status ?? 'running') ? 1500 : 15_000,
  });
  const cancel = useAction((_: void, api) => request('POST', `${api}/jobs/${id}/cancel`, {}), {
    message: 'Cancelling',
  });
  const log = useRef<HTMLDivElement>(null);
  const n = q.data?.events.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls when the number of entries changes
  useEffect(() => {
    const l = log.current;
    if (l && l.scrollHeight - l.scrollTop - l.clientHeight < 80) l.scrollTop = l.scrollHeight;
  }, [n]);
  return (
    <Load q={q}>
      {(j) => (
        <>
          <Head
            crumb={<Link to={`${o.base}/jobs`}>Jobs</Link>}
            title={
              <span className="row">
                {JOB_NAMES[j.type] ?? j.type}
                {j.instance && ` of ${j.instance}`}
                <State s={j.status} />
              </span>
            }
            sub={`Requested by ${j.requested_by || j.trigger} · ${at(j.created_at, { seconds: true })}`}
          >
            {j.payload.restoreId && (
              <Link className="btn" to={`${o.base}/recovery/${j.payload.restoreId}`}>
                Report
              </Link>
            )}
            {j.result?.backupId && (
              <Link className="btn" to={`${o.base}/backups/${j.result.backupId}`}>
                Backup
              </Link>
            )}
            {['queued', 'running'].includes(j.status) && o.can('job:cancel') && (
              <Button kind="danger" disabled={j.cancel_requested} onClick={() => cancel.mutate()}>
                {j.cancel_requested ? 'Cancelling' : 'Cancel'}
              </Button>
            )}
          </Head>
          <div className="cols">
            <div className="stack">
              {j.status === 'running' && (
                <Panel body>
                  <Progress job={j} />
                </Panel>
              )}
              {j.error_message && j.status !== 'succeeded' && (
                <Note kind={j.status === 'queued' ? 'warn' : 'bad'}>
                  <b>{j.error_message}</b>
                  {j.error_hint && <div>{j.error_hint}</div>}
                  {j.status === 'queued' && (
                    <div>
                      Next attempt <Ago t={j.run_at} />.
                    </div>
                  )}
                </Note>
              )}
              <Panel title="Log">
                {j.events.length ? (
                  <div className="log" role="log" ref={log} tabIndex={0} aria-label="Job log">
                    {j.events.map((e: any) => (
                      <div key={e.id} className={e.level}>
                        <span className="faint">
                          {new Date(e.at).toLocaleTimeString('en-GB', { timeZone: timeZone() })}
                        </span>
                        <span>{e.message}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <Empty title="No log entries yet">
                    {j.status === 'queued' ? 'The job is waiting for a free worker.' : ''}
                  </Empty>
                )}
              </Panel>
            </div>
            <Panel title="Details" body>
              <dl className="kv">
                <dt>Attempt</dt>
                <dd>
                  {j.attempt} of {j.max_attempts}
                </dd>
                <dt>Worker</dt>
                <dd>{j.worker ?? '–'}</dd>
                <dt>Pool</dt>
                <dd>{j.pool}</dd>
                <dt>Started</dt>
                <dd>{at(j.started_at, { seconds: true })}</dd>
                <dt>Finished</dt>
                <dd>{at(j.finished_at, { seconds: true })}</dd>
                <dt>Duration</dt>
                <dd>{took(j)}</dd>
                {j.error_code && j.status !== 'succeeded' && (
                  <>
                    <dt>Error code</dt>
                    <dd>
                      <code>{j.error_code}</code>
                    </dd>
                  </>
                )}
                <dt>Job ID</dt>
                <dd>
                  <code>{j.id}</code>
                </dd>
                {j.correlation_id && (
                  <>
                    <dt>Request ID</dt>
                    <dd>
                      <code>{j.correlation_id}</code>
                    </dd>
                  </>
                )}
              </dl>
            </Panel>
          </div>
        </>
      )}
    </Load>
  );
}

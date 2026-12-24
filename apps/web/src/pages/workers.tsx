import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Ago, bytes, duration, request, useAction, useApi, useMe, useOrg } from '../lib.tsx';
import { Badge, Button, Copy, Dialog, Empty, Field, Head, Load, Note, Panel, State, Table } from '../ui.tsx';
import { JOB_NAMES } from './jobs.tsx';

export function Workers() {
  const o = useOrg();
  const me = useMe();
  const q = useApi<any[]>('/pools');
  const [add, setAdd] = useState(false);
  const [enroll, setEnroll] = useState<any>(null);
  const create = useAction((b: any, api) => request('POST', `${api}/pools`, b), {
    message: 'Pool created',
    done: () => setAdd(false),
  });
  const act = useAction(
    ({ id, a }: { id: string; a: string }, api) => request('POST', `${api}/workers/${id}/${a}`),
    { message: 'Done' },
  );
  const token = useAction(
    (p: any, api) => request('POST', `${api}/pools/${p.id}/enrollments`, { maxUses: 1, expiresInHours: 24 }),
    { done: (r, p) => setEnroll({ ...r, pool: p.name }) },
  );
  const manage = o.can('worker:manage');
  return (
    <>
      <Head
        title="Workers"
        sub="Processes that move and check data. Each server is served only by the pool it is assigned to"
      >
        {manage && (
          <Button onClick={() => setAdd(true)}>
            <Plus />
            Create pool
          </Button>
        )}
      </Head>
      <Load q={q}>
        {(pools) => (
          <div className="stack">
            {pools.map((p) => {
              const mine = manage && (!p.shared || me.user.superadmin);
              return (
                <Panel
                  key={p.id}
                  title={
                    <span className="row">
                      {p.name}
                      {p.shared && <Badge>Shared</Badge>}
                      <span className="faint" style={{ fontWeight: 400 }}>
                        {p.description} · {p.instances} servers
                      </span>
                    </span>
                  }
                  actions={
                    mine &&
                    o.can('key:manage') && (
                      <Button className="sm" busy={token.isPending} onClick={() => token.mutate(p)}>
                        Add worker
                      </Button>
                    )
                  }
                >
                  {p.workers.length ? (
                    <Table
                      label={`Workers of ${p.name}`}
                      rows={p.workers}
                      cols={[
                        {
                          h: 'Worker',
                          c: (w: any) => (
                            <>
                              <b>{w.name}</b>
                              <div className="sub">
                                {w.embedded ? 'Runs inside the server' : 'Remote'} · {w.version} ·{' '}
                                {w.capabilities.arch}
                              </div>
                            </>
                          ),
                        },
                        {
                          h: 'State',
                          c: (w: any) => (
                            <>
                              <State s={w.online ? 'online' : 'offline'} />
                              {w.draining && <Badge tone="warn">Draining</Badge>}
                              {!w.online && (
                                <div className="sub">
                                  last seen <Ago t={w.lastSeenAt} />
                                </div>
                              )}
                            </>
                          ),
                        },
                        {
                          h: 'Working on',
                          c: (w: any) => (
                            <>
                              {w.jobs.map((j: any) => (
                                <div key={j.id}>
                                  {JOB_NAMES[j.type]} <span className="faint">{j.stage}</span>
                                </div>
                              ))}
                              {w.streams > 0 && (
                                <div>
                                  {w.streams} WAL stream{w.streams > 1 ? 's' : ''}
                                </div>
                              )}
                              {!w.jobs.length && !w.streams && <span className="faint">Idle</span>}
                            </>
                          ),
                        },
                        { h: 'PostgreSQL', c: (w: any) => w.capabilities.postgres?.join(', ') },
                        {
                          h: 'Work disk',
                          r: true,
                          c: (w: any) => (
                            <>
                              {bytes(w.stats.workFreeBytes)} free
                              <div className="sub">{bytes(w.stats.rssBytes)} memory</div>
                            </>
                          ),
                        },
                        {
                          h: 'Up',
                          r: true,
                          c: (w: any) => (w.online ? duration(w.stats.uptimeSeconds) : '–'),
                        },
                        {
                          h: '',
                          r: true,
                          c: (w: any) =>
                            mine && (
                              <span className="row" style={{ justifyContent: 'flex-end' }}>
                                <Button
                                  className="sm"
                                  onClick={() => act.mutate({ id: w.id, a: w.draining ? 'resume' : 'drain' })}
                                >
                                  {w.draining ? 'Resume' : 'Drain'}
                                </Button>
                                {!w.embedded && (
                                  <Button
                                    className="sm"
                                    kind="danger"
                                    onClick={() => act.mutate({ id: w.id, a: 'revoke' })}
                                  >
                                    Revoke
                                  </Button>
                                )}
                              </span>
                            ),
                        },
                      ]}
                    />
                  ) : (
                    <Empty title="No workers in this pool">
                      Servers assigned to it are not backed up until a worker joins.
                    </Empty>
                  )}
                </Panel>
              );
            })}
          </div>
        )}
      </Load>
      {add && (
        <Dialog
          title="Create a worker pool"
          onClose={() => setAdd(false)}
          submit="Create"
          busy={create.isPending}
          onSubmit={(f) => create.mutate(Object.fromEntries(f))}
        >
          <p>
            Use a pool for each network, data centre or purpose. Workers connect to Walquor from inside; no
            inbound access is needed.
          </p>
          <Field label="Name">
            <input name="name" required autoFocus placeholder="almaty-dc1" />
          </Field>
          <Field label="Description">
            <input name="description" />
          </Field>
        </Dialog>
      )}
      {enroll && (
        <Dialog title={`Add a worker to ${enroll.pool}`} onClose={() => setEnroll(null)}>
          <Note kind="warn">The token is shown once, works for one worker and expires in 24 hours.</Note>
          <pre>{cmd(enroll)}</pre>
          <div>
            <Copy text={cmd(enroll)} label="Copy command" />
          </div>
        </Dialog>
      )}
    </>
  );
}
const cmd = (e: any) =>
  `docker run -d --name walquor-worker --restart unless-stopped \\\n  -e WALQUOR_ROLE=worker \\\n  -e WALQUOR_SERVER_URL=${e.serverUrl} \\\n  -e WALQUOR_WORKER_NAME=$(hostname) \\\n  -e WALQUOR_WORKER_TOKEN=${e.token} \\\n  -v walquor-worker:/var/lib/walquor \\\n  ghcr.io/dev-break/walquor:0.1.0`;

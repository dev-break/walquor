import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { Ago, at, request, useAction, useApi, useOrg } from '../lib.tsx';
import {
  Badge,
  Button,
  Check1,
  Choice,
  Confirm,
  Dialog,
  Empty,
  Field,
  Head,
  Load,
  Note,
  Panel,
  State,
} from '../ui.tsx';
import { modeName } from './backups.tsx';

const RULES: [string, string][] = [
  ['keepLast', 'Last backups'],
  ['daily', 'Daily'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
  ['keepDays', 'All within days'],
  ['pitrDays', 'Continuous recovery, days'],
];
export const ruleText = (r: any) =>
  RULES.filter(([k]) => r?.[k])
    .map(([k, l]) =>
      k === 'pitrDays'
        ? `any moment in ${r[k]} days`
        : k === 'keepDays'
          ? `everything for ${r[k]} days`
          : `${r[k]} ${l.toLowerCase()}`,
    )
    .join(', ') || 'keep everything';

export function Policies() {
  const o = useOrg();
  const [p, setP] = useSearchParams();
  const [edit, setEdit] = useState<any>(p.get('new') ? {} : null);
  const [del, setDel] = useState<any>(null);
  const q = useApi<any[]>('/policies');
  const rm = useAction((id: string, api) => request('DELETE', `${api}/policies/${id}`), {
    message: 'Policy deleted',
    done: () => setDel(null),
  });
  return (
    <>
      <Head title="Policies" sub="What is backed up, when, where to, and for how long">
        {o.can('policy:manage') && (
          <Button kind="primary" onClick={() => setEdit({})}>
            <Plus />
            Create policy
          </Button>
        )}
      </Head>
      <Load
        q={q}
        empty={
          <Panel>
            <Empty
              title="No policies"
              action={
                o.can('policy:manage') && (
                  <Button kind="primary" onClick={() => setEdit({})}>
                    Create policy
                  </Button>
                )
              }
            >
              A policy connects servers with storage and sets schedule and retention.
            </Empty>
          </Panel>
        }
      >
        {(l) => (
          <div className="stack">
            {l.map((x) => (
              <Panel
                key={x.id}
                title={
                  <span className="row">
                    {x.name}
                    <Badge>{modeName(x.mode)}</Badge>
                    {x.spec.wal.enabled && <Badge tone="info">Continuous WAL</Badge>}
                    {!x.enabled && <Badge tone="warn">Disabled</Badge>}
                  </span>
                }
                actions={
                  o.can('policy:manage') && (
                    <>
                      <Button className="sm" onClick={() => setEdit(x)}>
                        Edit
                      </Button>
                      <Button className="sm" kind="danger" onClick={() => setDel(x)}>
                        Delete
                      </Button>
                    </>
                  )
                }
                body
              >
                <dl className="kv">
                  <dt>Protects</dt>
                  <dd>
                    {x.assignments
                      .map(
                        (a: any) =>
                          `${a.name}${a.groupId ? ' (group)' : ''}${a.databases ? `: ${a.databases.join(', ')}` : ''}`,
                      )
                      .join('; ') || <span className="muted">Nothing assigned</span>}
                  </dd>
                  <dt>Schedule</dt>
                  <dd>
                    {Object.entries(x.spec.schedule)
                      .filter(([, c]) => c)
                      .map(([k, c]) => (
                        <div key={k}>
                          {
                            {
                              full: 'Full backup',
                              incr: 'Incremental',
                              diff: 'Differential',
                              verify: 'Verification',
                            }[k]
                          }{' '}
                          <code>{c as string}</code>
                        </div>
                      ))}
                    {!Object.values(x.spec.schedule).some(Boolean) && (
                      <span className="muted">Manual only</span>
                    )}
                    <div className="small faint">
                      {x.spec.timezone}
                      {x.spec.window && `, only between ${x.spec.window.start} and ${x.spec.window.end}`}
                    </div>
                  </dd>
                  {x.schedules.length > 0 && (
                    <>
                      <dt>Next run</dt>
                      <dd>
                        {x.schedules[0].kind === 'verify' ? 'Verification' : 'Backup'}{' '}
                        <Ago t={x.schedules[0].nextRunAt} />{' '}
                        <span className="faint">({at(x.schedules[0].nextRunAt)})</span>
                      </dd>
                    </>
                  )}
                  <dt>Storage</dt>
                  <dd>
                    {x.destinations.map((d: any, i: number) => (
                      <div key={d.storageId}>
                        {i + 1}. {d.name}:{' '}
                        <span className="muted">
                          {x.mode === 'pgbackrest' ? 'retention is set per stanza' : ruleText(d.retention)}
                        </span>
                      </div>
                    ))}
                  </dd>
                </dl>
              </Panel>
            ))}
          </div>
        )}
      </Load>
      {edit && (
        <PolicyForm
          value={edit}
          onClose={() => {
            setEdit(null);
            setP({});
          }}
        />
      )}
      {del && (
        <Confirm
          title={`Delete ${del.name}`}
          word={del.name}
          submit="Delete policy"
          busy={rm.isPending}
          onClose={() => setDel(null)}
          onConfirm={() => rm.mutate(del.id)}
        >
          <p>
            Scheduled backups of this policy end. Existing backups stay, but no rule removes them
            automatically any more.
          </p>
        </Confirm>
      )}
    </>
  );
}

const PRESETS: [string, string][] = [
  ['', 'Never'],
  ['0 2 * * *', 'Every day at 02:00'],
  ['0 2 * * 0', 'Every Sunday at 02:00'],
  ['0 */6 * * *', 'Every 6 hours'],
  ['0 * * * *', 'Every hour'],
  ['0 5 * * 0', 'Every Sunday at 05:00'],
];
function CronField({ label, name, value, tz }: { label: string; name: string; value: string; tz: string }) {
  const [v, set] = useState(value ?? '');
  const [custom, setCustom] = useState(Boolean(value) && !PRESETS.some(([c]) => c === value));
  const q = useQuery<any, any>({
    queryKey: ['cron', v, tz],
    enabled: Boolean(v),
    queryFn: () => request('POST', '/schedule-preview', { cron: v, timezone: tz }),
    refetchInterval: false,
  });
  return (
    <Field
      label={label}
      hint={
        v ? (
          q.error ? (
            <span style={{ color: 'var(--bad)' }}>{q.error.message}</span>
          ) : q.data ? (
            `Next: ${at(q.data.runs[0])}`
          ) : (
            ' '
          )
        ) : (
          ' '
        )
      }
    >
      <select
        value={custom ? 'custom' : v}
        onChange={(e) => {
          if (e.target.value === 'custom') setCustom(true);
          else {
            setCustom(false);
            set(e.target.value);
          }
        }}
      >
        {PRESETS.map(([c, l]) => (
          <option key={c} value={c}>
            {l}
          </option>
        ))}
        <option value="custom">Cron expression…</option>
      </select>
      {custom ? (
        <input
          name={name}
          value={v}
          onChange={(e) => set(e.target.value)}
          placeholder="30 1 * * 1-5"
          aria-label={`${label} cron expression`}
        />
      ) : (
        <input type="hidden" name={name} value={v} />
      )}
    </Field>
  );
}
function PolicyForm({ value: v, onClose }: { value: any; onClose: () => void }) {
  const isNew = !v.id;
  const s = v.spec ?? {};
  const storages = useApi<any[]>('/storages');
  const instances = useApi<any[]>('/instances');
  const groups = useApi<any[]>('/groups');
  const [mode, setMode] = useState(v.mode ?? 'physical');
  const [wal, setWal] = useState(s.wal?.enabled ?? true);
  const [tz, setTz] = useState(s.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [win, setWin] = useState(Boolean(s.window));
  const [dest, setDest] = useState<any[]>(v.destinations ?? []);
  const [asg, setAsg] = useState<any[]>(v.assignments ?? []);
  const save = useAction(
    (b: any, api) => request(isNew ? 'POST' : 'PUT', `${api}/policies${isNew ? '' : `/${v.id}`}`, b),
    { message: 'Policy saved', done: onClose },
  );
  const toggle = (id: string, key: 'instanceId' | 'groupId') =>
    setAsg((l) =>
      l.some((a) => a[key] === id) ? l.filter((a) => a[key] !== id) : [...l, { [key]: id, databases: null }],
    );
  const submit = (f: FormData) => {
    const g = (k: string) => String(f.get(k) ?? '').trim();
    const n = (k: string, d: number) => (g(k) ? Number(g(k)) : d);
    save.mutate({
      name: g('name'),
      mode,
      enabled: f.get('enabled') === 'on',
      spec: {
        timezone: tz,
        schedule: {
          full: g('full') || null,
          incr: mode !== 'logical' ? g('incr') || null : null,
          diff: mode === 'pgbackrest' ? g('diff') || null : null,
          verify: g('verify') || null,
        },
        window: win
          ? {
              days: [0, 1, 2, 3, 4, 5, 6].filter((d) => f.get(`day${d}`) === 'on'),
              start: g('wstart'),
              end: g('wend'),
            }
          : null,
        retries: { attempts: n('attempts', 3), delaySeconds: n('delay', 60) },
        maxConcurrent: n('conc', 2),
        compression: { level: n('level', 3), threads: n('threads', 2) },
        maxRateMBps: g('rate') ? Number(g('rate')) : null,
        checkpoint: g('checkpoint') || 'fast',
        parallelJobs: n('jobs', 2),
        timeoutSeconds: s.timeoutSeconds ?? 86400,
        wal: {
          enabled: mode === 'physical' && wal,
          partialSeconds: n('partial', 60),
          maxRetainedBytes: Math.round(n('retained', 10) * 1024 ** 3),
          fullAfterGap: f.get('gap') === 'on' || !wal,
        },
      },
      destinations: dest.map((d) => ({
        storageId: d.storageId,
        retention: Object.fromEntries(RULES.map(([k]) => [k, d.retention?.[k] || null])),
      })),
      assignments: asg.map((a) => ({
        ...(a.groupId ? { groupId: a.groupId } : { instanceId: a.instanceId }),
        databases: a.databases,
      })),
    });
  };
  return (
    <Dialog
      title={isNew ? 'Create a policy' : `Edit ${v.name}`}
      onClose={onClose}
      onSubmit={submit}
      submit={isNew ? 'Create' : 'Save'}
      busy={save.isPending}
      disabled={!dest.length}
    >
      <Field label="Name">
        <input name="name" defaultValue={v.name} required autoFocus placeholder="Production daily" />
      </Field>
      <div className="choices">
        <Choice
          name="mode"
          title="Physical"
          hint="Whole cluster, any moment in time, no software on the server"
          checked={mode === 'physical'}
          disabled={!isNew}
          onChange={() => setMode('physical')}
        />
        <Choice
          name="mode"
          title="Logical"
          hint="pg_dump of single databases. Simple and portable, no PITR"
          checked={mode === 'logical'}
          disabled={!isNew}
          onChange={() => setMode('logical')}
        />
        <Choice
          name="mode"
          title="pgBackRest"
          hint="For large systems. Needs pgBackRest on the database host"
          checked={mode === 'pgbackrest'}
          disabled={!isNew}
          onChange={() => setMode('pgbackrest')}
        />
      </div>
      {mode === 'physical' && (
        <Check1
          label="Archive WAL continuously"
          checked={wal}
          onChange={(e) => setWal(e.target.checked)}
          hint="Makes every moment recoverable. Creates one replication slot on each server."
        />
      )}
      <fieldset>
        <legend>Schedule</legend>
        <div className="grid">
          <CronField
            key={`f${mode}`}
            label="Full backup"
            name="full"
            value={s.schedule?.full ?? (isNew ? '0 2 * * *' : '')}
            tz={tz}
          />
          {mode !== 'logical' && (
            <CronField label="Incremental backup" name="incr" value={s.schedule?.incr ?? ''} tz={tz} />
          )}
          {mode === 'pgbackrest' && (
            <CronField label="Differential backup" name="diff" value={s.schedule?.diff ?? ''} tz={tz} />
          )}
          <CronField
            label="Verification by test restore"
            name="verify"
            value={s.schedule?.verify ?? (isNew ? '0 5 * * 0' : '')}
            tz={tz}
          />
        </div>
        <div className="grid">
          <Field label="Time zone">
            <input value={tz} onChange={(e) => setTz(e.target.value)} list="zones" />
          </Field>
          <datalist id="zones">
            {(Intl as any).supportedValuesOf('timeZone').map((z: string) => (
              <option key={z} value={z} />
            ))}
          </datalist>
        </div>
        <Check1
          label="Start backups only inside a maintenance window"
          checked={win}
          onChange={(e) => setWin(e.target.checked)}
        />
        {win && (
          <>
            <div className="grid">
              <Field label="From">
                <input name="wstart" type="time" defaultValue={s.window?.start ?? '22:00'} required />
              </Field>
              <Field label="To">
                <input name="wend" type="time" defaultValue={s.window?.end ?? '06:00'} required />
              </Field>
            </div>
            <div className="row">
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => (
                <Check1
                  key={d}
                  name={`day${i}`}
                  label={d}
                  defaultChecked={s.window ? s.window.days.includes(i) : true}
                />
              ))}
            </div>
          </>
        )}
      </fieldset>
      <fieldset>
        <legend>Storage and retention</legend>
        {storages.data?.length === 0 && <Note kind="warn">Add a storage destination first.</Note>}
        {dest.map((d, i) => (
          <div key={d.storageId} className="panel" style={{ padding: 12 }}>
            <div className="row" style={{ marginBottom: 8 }}>
              <b style={{ flex: 1 }}>
                {i + 1}. {storages.data?.find((x) => x.id === d.storageId)?.name ?? d.name}
              </b>
              {i > 0 && (
                <Button
                  className="sm"
                  onClick={() =>
                    setDest((l) => {
                      const c = [...l];
                      [c[i - 1], c[i]] = [c[i], c[i - 1]];
                      return c;
                    })
                  }
                >
                  Move up
                </Button>
              )}
              <Button
                className="sm"
                kind="danger"
                onClick={() => setDest((l) => l.filter((_, n) => n !== i))}
              >
                Remove
              </Button>
            </div>
            {mode !== 'pgbackrest' && (
              <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))' }}>
                {RULES.filter(([k]) => k !== 'pitrDays' || (mode === 'physical' && wal)).map(([k, l]) => (
                  <Field key={k} label={l}>
                    <input
                      type="number"
                      min={1}
                      value={d.retention?.[k] ?? ''}
                      placeholder="–"
                      onChange={(e) =>
                        setDest((x) =>
                          x.map((y, n) =>
                            n === i
                              ? {
                                  ...y,
                                  retention: {
                                    ...y.retention,
                                    [k]: e.target.value ? Number(e.target.value) : null,
                                  },
                                }
                              : y,
                          ),
                        )
                      }
                    />
                  </Field>
                ))}
              </div>
            )}
          </div>
        ))}
        {(storages.data?.filter((x) => !dest.some((d) => d.storageId === x.id)).length ?? 0) > 0 && (
          <select
            aria-label="Add storage"
            value=""
            onChange={(e) =>
              setDest((l) => [
                ...l,
                {
                  storageId: e.target.value,
                  retention: {
                    keepLast: 7,
                    weekly: 4,
                    ...(mode === 'physical' && wal ? { pitrDays: 7 } : {}),
                  },
                },
              ])
            }
          >
            <option value="" disabled>
              Add a storage…
            </option>
            {storages
              .data!.filter((x) => !dest.some((d) => d.storageId === x.id))
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
          </select>
        )}
        <span className="small faint">
          Backups go to the first storage that works and are copied to the others. Empty rules keep
          everything. The newest backup and the newest verified one are never removed.
        </span>
      </fieldset>
      <fieldset>
        <legend>Servers</legend>
        {groups.data?.map((g) => (
          <Check1
            key={g.id}
            label={
              <>
                {g.name}{' '}
                <span className="faint">
                  ({g.kind} group, {g.members.length} servers)
                </span>
              </>
            }
            checked={asg.some((a) => a.groupId === g.id)}
            onChange={() => toggle(g.id, 'groupId')}
          />
        ))}
        {instances.data?.map((i) => {
          const a = asg.find((x) => x.instanceId === i.id);
          return (
            <div key={i.id}>
              <Check1
                label={
                  <>
                    {i.name} <State s={i.status} />
                  </>
                }
                checked={Boolean(a)}
                onChange={() => toggle(i.id, 'instanceId')}
              />
              {a && mode === 'logical' && (
                <div style={{ margin: '6px 0 0 23px', maxWidth: 380 }}>
                  <input
                    aria-label={`Databases of ${i.name}`}
                    defaultValue={a.databases?.join(', ') ?? ''}
                    placeholder="All databases, or a comma-separated list"
                    onBlur={(e) => {
                      const l = e.target.value
                        .split(',')
                        .map((x) => x.trim())
                        .filter(Boolean);
                      setAsg((y) =>
                        y.map((z) => (z.instanceId === i.id ? { ...z, databases: l.length ? l : null } : z)),
                      );
                    }}
                  />
                </div>
              )}
            </div>
          );
        })}
        {instances.data?.length === 0 && (
          <span className="muted">No servers yet. You can assign them later.</span>
        )}
      </fieldset>
      <details>
        <summary>Resource limits and retries</summary>
        <div className="stack" style={{ marginTop: 12, gap: 12 }}>
          <div className="grid">
            <Field label="Bandwidth limit (MB/s)" hint="Read rate from the source">
              <input
                name="rate"
                type="number"
                min={0.1}
                step="any"
                defaultValue={s.maxRateMBps ?? ''}
                placeholder="Unlimited"
              />
            </Field>
            <Field label="Backups at the same time">
              <input name="conc" type="number" min={1} defaultValue={s.maxConcurrent ?? 2} />
            </Field>
            <Field label="Compression level (1–19)">
              <input name="level" type="number" min={1} max={19} defaultValue={s.compression?.level ?? 3} />
            </Field>
            <Field label="Compression threads" hint="0 uses all cores">
              <input name="threads" type="number" min={0} defaultValue={s.compression?.threads ?? 2} />
            </Field>
            <Field label="Attempts">
              <input name="attempts" type="number" min={1} max={10} defaultValue={s.retries?.attempts ?? 3} />
            </Field>
            <Field label="First retry after (seconds)">
              <input name="delay" type="number" min={5} defaultValue={s.retries?.delaySeconds ?? 60} />
            </Field>
            <Field label="Parallel restore jobs">
              <input name="jobs" type="number" min={1} defaultValue={s.parallelJobs ?? 2} />
            </Field>
            {mode === 'physical' && (
              <Field label="Checkpoint">
                <select name="checkpoint" defaultValue={s.checkpoint ?? 'fast'}>
                  <option value="fast">Fast: start at once</option>
                  <option value="spread">Spread: less load on the source</option>
                </select>
              </Field>
            )}
          </div>
          {mode === 'physical' && wal && (
            <>
              <div className="grid">
                <Field label="Store unfinished WAL every (seconds)" hint="Bounds data loss on quiet servers">
                  <input
                    name="partial"
                    type="number"
                    min={5}
                    max={900}
                    defaultValue={s.wal?.partialSeconds ?? 60}
                  />
                </Field>
                <Field label="Warn when the slot holds back (GiB)">
                  <input
                    name="retained"
                    type="number"
                    min={0.1}
                    step="any"
                    defaultValue={s.wal ? s.wal.maxRetainedBytes / 1024 ** 3 : 10}
                  />
                </Field>
              </div>
              <Check1
                name="gap"
                defaultChecked={s.wal?.fullAfterGap ?? true}
                label="Take a full backup automatically after a WAL gap"
              />
            </>
          )}
        </div>
      </details>
      <Check1 name="enabled" defaultChecked={v.enabled ?? true} label="Policy is active" />
    </Dialog>
  );
}

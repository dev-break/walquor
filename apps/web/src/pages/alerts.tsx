import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { Ago, at, request, useAction, useApi, useOrg, useToast } from '../lib.tsx';
import {
  Button,
  Check1,
  Choice,
  Confirm,
  Dialog,
  Empty,
  Field,
  Head,
  Load,
  Panel,
  State,
  Table,
} from '../ui.tsx';

/** One line per channel: what was delivered, and what was not. */
function byChannel(all: { channel: string; event: string; status: string; error: string | null }[]) {
  type Line = { channel: string; events: Map<string, number>; error?: string };
  const out = new Map<string, Line>();
  for (const d of all) {
    const c: Line = out.get(d.channel) ?? { channel: d.channel, events: new Map() };
    const name = d.status === 'sent' ? d.event : `${d.event} (${d.status})`;
    c.events.set(name, (c.events.get(name) ?? 0) + 1);
    if (d.status !== 'sent' && d.error) c.error = d.error;
    out.set(d.channel, c);
  }
  return [...out.values()].map((c) => ({
    channel: c.channel,
    error: c.error,
    text: [...c.events].map(([e, n]) => (n > 1 ? `${e} × ${n}` : e)).join(', '),
  }));
}

export function Alerts() {
  const o = useOrg();
  const q = useApi<any[]>('/alerts');
  const ch = useApi<any[]>('/channels');
  const [edit, setEdit] = useState<any>(null);
  const [del, setDel] = useState<any>(null);
  const toast = useToast();
  const close = useAction((id: string, api) => request('POST', `${api}/alerts/${id}/resolve`), {
    message: 'Alert closed',
  });
  const test = useAction((id: string, api) => request('POST', `${api}/channels/${id}/test`), {
    done: (r) =>
      r.status === 'sent'
        ? toast('good', 'Test message delivered')
        : toast('bad', 'Test message failed', r.error),
  });
  const rm = useAction((id: string, api) => request('DELETE', `${api}/channels/${id}`), {
    message: 'Channel deleted',
    done: () => setDel(null),
  });
  const manage = o.can('channel:manage');
  return (
    <div className="stack">
      <Head
        title="Alerts"
        sub="Problems open once, repeat as reminders every 12 hours and close by themselves when the cause is gone"
      />
      <Panel
        title="Notification channels"
        actions={
          manage && (
            <Button className="sm" onClick={() => setEdit({})}>
              <Plus />
              Add channel
            </Button>
          )
        }
      >
        <Load
          q={ch}
          empty={
            <Empty
              title="Nobody is notified"
              action={
                manage && (
                  <Button kind="primary" onClick={() => setEdit({})}>
                    Add channel
                  </Button>
                )
              }
            >
              Add Telegram, email or a webhook so failures reach you.
            </Empty>
          }
        >
          {(l) => (
            <Table
              label="Channels"
              rows={l}
              cols={[
                {
                  h: 'Channel',
                  c: (c) => (
                    <>
                      <b>{c.name}</b>
                      <div className="sub">
                        {{ telegram: 'Telegram', email: 'Email', webhook: 'Webhook' }[c.kind as string]} ·{' '}
                        {c.kind === 'telegram'
                          ? c.config.chatId
                          : c.kind === 'email'
                            ? c.config.to.join(', ')
                            : c.config.host}
                      </div>
                    </>
                  ),
                },
                { h: 'Notifies from', c: (c) => <State s={c.min_severity} /> },
                { h: 'Active', c: (c) => (c.enabled ? 'Yes' : 'No') },
                {
                  h: 'Last message',
                  c: (c) =>
                    c.last ? (
                      <>
                        <State s={c.last.status} /> <Ago t={c.last.sent_at ?? c.last.created_at} />
                        {c.last.last_error && <div className="sub">{c.last.last_error}</div>}
                      </>
                    ) : (
                      <span className="faint">None</span>
                    ),
                },
                {
                  h: '',
                  r: true,
                  c: (c) =>
                    manage && (
                      <span className="row" style={{ justifyContent: 'flex-end' }}>
                        <Button
                          className="sm"
                          busy={test.isPending && test.variables === c.id}
                          onClick={() => test.mutate(c.id)}
                        >
                          Send test
                        </Button>
                        <Button className="sm" onClick={() => setEdit(c)}>
                          Edit
                        </Button>
                        <Button className="sm" kind="danger" onClick={() => setDel(c)}>
                          Delete
                        </Button>
                      </span>
                    ),
                },
              ]}
            />
          )}
        </Load>
      </Panel>
      <Panel title="History">
        <Load q={q} empty={<Empty title="No alerts so far" />}>
          {(l) => (
            <Table
              label="Alerts"
              rows={l}
              cols={[
                { h: 'State', c: (a) => <State s={a.status} /> },
                { h: 'Severity', c: (a) => <State s={a.severity} /> },
                {
                  h: 'Problem',
                  c: (a) => (
                    <>
                      {a.resource?.instanceId ? (
                        <Link to={`${o.base}/instances/${a.resource.instanceId}`}>
                          <b>{a.title}</b>
                        </Link>
                      ) : (
                        <b>{a.title}</b>
                      )}
                      <div className="sub" style={{ maxWidth: 520 }}>
                        {a.message}
                      </div>
                    </>
                  ),
                },
                {
                  h: 'Opened',
                  c: (a) => (
                    <>
                      {at(a.opened_at)}
                      {a.occurrences > 1 && <div className="sub">seen {a.occurrences} times</div>}
                    </>
                  ),
                },
                { h: 'Closed', c: (a) => (a.resolved_at ? at(a.resolved_at) : '–') },
                {
                  h: 'Notifications',
                  c: (a) =>
                    a.deliveries.length ? (
                      byChannel(a.deliveries).map((d) => (
                        <div key={d.channel} className="small nowrap" title={d.error}>
                          {d.channel}: {d.text}
                        </div>
                      ))
                    ) : (
                      <span className="faint">None</span>
                    ),
                },
                {
                  h: '',
                  r: true,
                  c: (a) =>
                    a.status === 'open' &&
                    o.can('alert:manage') && (
                      <Button className="sm" onClick={() => close.mutate(a.id)}>
                        Close
                      </Button>
                    ),
                },
              ]}
            />
          )}
        </Load>
      </Panel>
      {edit && <ChannelForm value={edit} onClose={() => setEdit(null)} />}
      {del && (
        <Confirm
          title={`Delete ${del.name}`}
          word={del.name}
          submit="Delete"
          busy={rm.isPending}
          onClose={() => setDel(null)}
          onConfirm={() => rm.mutate(del.id)}
        >
          <p>No further alerts are sent to this channel.</p>
        </Confirm>
      )}
    </div>
  );
}
function ChannelForm({ value: v, onClose }: { value: any; onClose: () => void }) {
  const isNew = !v.id;
  const c = v.config ?? {};
  const [kind, setKind] = useState(v.kind ?? 'telegram');
  const save = useAction(
    (b: any, api) => request(isNew ? 'POST' : 'PUT', `${api}/channels${isNew ? '' : `/${v.id}`}`, b),
    { message: 'Channel saved', done: onClose },
  );
  const submit = (f: FormData) => {
    const s = (k: string) => String(f.get(k) ?? '').trim();
    const base = { name: s('name'), minSeverity: s('sev'), enabled: f.get('enabled') === 'on', kind };
    const secret = (k: string, n: string) => (s(k) ? { secret: { [n]: s(k) } } : {});
    save.mutate(
      kind === 'telegram'
        ? {
            ...base,
            config: { chatId: s('chat'), ...(s('thread') ? { threadId: Number(s('thread')) } : {}) },
            ...secret('token', 'botToken'),
          }
        : kind === 'email'
          ? {
              ...base,
              config: {
                host: s('host'),
                port: Number(s('port')),
                security: s('security'),
                username: s('user') || undefined,
                from: s('from'),
                to: s('to')
                  .split(/[,\s]+/)
                  .filter(Boolean),
              },
              ...secret('pw', 'password'),
            }
          : {
              ...base,
              config: {},
              ...(s('url')
                ? { secret: { url: s('url'), ...(s('key') ? { signingKey: s('key') } : {}) } }
                : {}),
            },
    );
  };
  const keep = isNew ? undefined : 'Leave empty to keep the current one';
  return (
    <Dialog
      title={isNew ? 'Add a notification channel' : `Edit ${v.name}`}
      onClose={onClose}
      onSubmit={submit}
      busy={save.isPending}
    >
      <div className="choices">
        <Choice
          name="kind"
          title="Telegram"
          hint="Bot message"
          checked={kind === 'telegram'}
          disabled={!isNew}
          onChange={() => setKind('telegram')}
        />
        <Choice
          name="kind"
          title="Email"
          hint="SMTP"
          checked={kind === 'email'}
          disabled={!isNew}
          onChange={() => setKind('email')}
        />
        <Choice
          name="kind"
          title="Webhook"
          hint="Signed JSON"
          checked={kind === 'webhook'}
          disabled={!isNew}
          onChange={() => setKind('webhook')}
        />
      </div>
      <Field label="Name">
        <input name="name" defaultValue={v.name} required autoFocus />
      </Field>
      {kind === 'telegram' && (
        <>
          <Field label="Bot token" hint={keep ?? 'From @BotFather'}>
            <input name="token" type="password" required={isNew} autoComplete="off" />
          </Field>
          <div className="grid">
            <Field label="Chat ID">
              <input name="chat" defaultValue={c.chatId} required placeholder="-1001234567890" />
            </Field>
            <Field label="Topic ID (optional)">
              <input name="thread" type="number" defaultValue={c.threadId} />
            </Field>
          </div>
        </>
      )}
      {kind === 'email' && (
        <>
          <div className="grid">
            <Field label="SMTP host">
              <input name="host" defaultValue={c.host} required />
            </Field>
            <Field label="Port">
              <input name="port" type="number" defaultValue={c.port ?? 587} required />
            </Field>
            <Field label="Security">
              <select name="security" defaultValue={c.security ?? 'starttls'}>
                <option value="starttls">STARTTLS</option>
                <option value="tls">TLS</option>
                <option value="none">None</option>
              </select>
            </Field>
          </div>
          <div className="grid">
            <Field label="User">
              <input name="user" defaultValue={c.username} autoComplete="off" />
            </Field>
            <Field label="Password" hint={keep}>
              <input name="pw" type="password" autoComplete="new-password" />
            </Field>
          </div>
          <Field label="From">
            <input name="from" defaultValue={c.from} required />
          </Field>
          <Field label="To" hint="Separate addresses with commas">
            <input name="to" defaultValue={c.to?.join(', ')} required />
          </Field>
        </>
      )}
      {kind === 'webhook' && (
        <>
          <Field label="URL" hint={keep ?? 'Stored encrypted. Only the host name is shown later'}>
            <input name="url" type="url" required={isNew} autoComplete="off" />
          </Field>
          <Field
            label="Signing key (optional)"
            hint="At least 16 characters. Sent as an HMAC-SHA256 in x-walquor-signature. To change it, enter the URL again."
          >
            <input name="key" type="password" minLength={16} autoComplete="off" />
          </Field>
        </>
      )}
      <Field label="Notify from severity">
        <select name="sev" defaultValue={v.min_severity ?? 'warning'}>
          <option value="info">Info</option>
          <option value="warning">Warning</option>
          <option value="critical">Critical</option>
        </select>
      </Field>
      <Check1 name="enabled" defaultChecked={v.enabled ?? true} label="Active" />
    </Dialog>
  );
}

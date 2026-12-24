import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Ago, at, bytes, request, saveBlob, useAction, useApi, useMe, useOrg, useToast } from '../lib.tsx';
import {
  Button,
  Check1,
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

const ROLE_TEXT: Record<string, string> = {
  viewer: 'Sees everything, changes nothing',
  operator: 'Runs backups, verifications and sandbox restores',
  admin: 'Manages configuration, deletes and downloads backups, restores into servers',
  owner: 'Also manages encryption keys',
};
export function Members() {
  const o = useOrg();
  const q = useApi<any[]>('/members');
  const t = useApi<any[]>('/tokens');
  const [dlg, setDlg] = useState<any>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [role, setRole] = useState('operator');
  const open = useApi<any[]>('/invitations');
  const [invite, setInvite] = useState<any>(null);
  const withdraw = useAction((id: string, api) => request('DELETE', `${api}/invitations/${id}`), {
    message: 'Invitation withdrawn',
  });
  const add = useAction((b: any, api) => request('POST', `${api}/invitations`, b), {
    done: (r, v) => {
      setDlg(null);
      setInvite({ ...r, email: v.email });
    },
  });
  const change = useAction(
    ({ id, role: r }: any, api) => request('PATCH', `${api}/members/${id}`, { role: r }),
    { message: 'Role changed' },
  );
  const rm = useAction((id: string, api) => request('DELETE', `${api}/members/${id}`), {
    message: 'Member removed',
    done: () => setDlg(null),
  });
  const out = useAction((id: string, api) => request('POST', `${api}/members/${id}/sign-out`), {
    message: 'Sessions ended',
  });
  const mk = useAction((b: any, api) => request('POST', `${api}/tokens`, b), {
    done: (r) => {
      setDlg(null);
      setSecret(r.token);
    },
  });
  const revoke = useAction((id: string, api) => request('DELETE', `${api}/tokens/${id}`), {
    message: 'Token revoked',
  });
  const roles = ['viewer', 'operator', 'admin', 'owner'];
  return (
    <div className="stack">
      <Head title="Members" sub="People and API tokens with access to this organization">
        <Button kind="primary" onClick={() => setDlg('add')}>
          Invite
        </Button>
      </Head>
      <Panel>
        <Load q={q}>
          {(l) => (
            <Table
              label="Members"
              rows={l}
              cols={[
                {
                  h: 'Person',
                  c: (m) => (
                    <>
                      <b>{m.name || m.email}</b>
                      <div className="sub">{m.email}</div>
                    </>
                  ),
                },
                {
                  h: 'Role',
                  c: (m) => (
                    <select
                      aria-label={`Role of ${m.email}`}
                      value={m.role}
                      onChange={(e) => change.mutate({ id: m.id, role: e.target.value })}
                      style={{ width: 'auto' }}
                    >
                      {roles.map((r) => (
                        <option key={r}>{r}</option>
                      ))}
                    </select>
                  ),
                },
                { h: 'Last sign-in', c: (m) => <Ago t={m.last_login_at} /> },
                { h: 'Sessions', r: true, c: (m) => m.sessions },
                {
                  h: '',
                  r: true,
                  c: (m) => (
                    <span className="row" style={{ justifyContent: 'flex-end' }}>
                      {m.sessions > 0 && (
                        <Button className="sm" onClick={() => out.mutate(m.id)}>
                          End sessions
                        </Button>
                      )}
                      <Button className="sm" kind="danger" onClick={() => setDlg(m)}>
                        Remove
                      </Button>
                    </span>
                  ),
                },
              ]}
            />
          )}
        </Load>
      </Panel>
      {(open.data?.length ?? 0) > 0 && (
        <Panel title="Open invitations">
          <Table
            label="Open invitations"
            rows={open.data!}
            cols={[
              { h: 'Email', c: (x: any) => x.email },
              { h: 'Role', c: (x: any) => x.role },
              { h: 'Invited by', c: (x: any) => x.invited_by },
              { h: 'Expires', c: (x: any) => at(x.expires_at) },
              {
                h: '',
                r: true,
                c: (x: any) => (
                  <Button className="sm" kind="danger" onClick={() => withdraw.mutate(x.id)}>
                    Withdraw
                  </Button>
                ),
              },
            ]}
          />
        </Panel>
      )}
      <Panel
        title="API tokens"
        actions={
          <Button className="sm" onClick={() => setDlg('token')}>
            Create token
          </Button>
        }
      >
        <Load
          q={t}
          empty={
            <Empty title="No tokens">
              Tokens let scripts and the walquor CLI use the API with a role you choose.
            </Empty>
          }
        >
          {(l) => (
            <Table
              label="API tokens"
              rows={l}
              cols={[
                {
                  h: 'Name',
                  c: (x) => (
                    <>
                      <b>{x.name}</b>
                      <div className="sub mono">{x.prefix}…</div>
                    </>
                  ),
                },
                { h: 'Role', c: (x) => x.role },
                { h: 'Expires', c: (x) => (x.expires_at ? at(x.expires_at) : 'Never') },
                { h: 'Last used', c: (x) => <Ago t={x.last_used_at} /> },
                {
                  h: '',
                  r: true,
                  c: (x) =>
                    x.revoked_at ? (
                      <State s="retired" label="Revoked" />
                    ) : (
                      <Button className="sm" kind="danger" onClick={() => revoke.mutate(x.id)}>
                        Revoke
                      </Button>
                    ),
                },
              ]}
            />
          )}
        </Load>
      </Panel>
      {dlg === 'add' && (
        <Dialog
          title="Invite a person"
          onClose={() => setDlg(null)}
          submit="Create invitation"
          busy={add.isPending}
          onSubmit={(f) => add.mutate({ email: f.get('email'), role })}
        >
          <Field label="Email">
            <input name="email" type="email" required autoFocus />
          </Field>
          <Field label="Role" hint={ROLE_TEXT[role]}>
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              {roles.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </Field>
        </Dialog>
      )}
      {invite && (
        <Dialog title="Send this link" onClose={() => setInvite(null)}>
          <p>
            Give the link to {invite.email} yourself, through a channel you trust. It is shown once, works
            once and expires in 7 days. The person chooses their own password.
          </p>
          <pre>{invite.url}</pre>
          <div>
            <Copy text={invite.url} label="Copy link" />
          </div>
        </Dialog>
      )}
      {dlg === 'token' && (
        <Dialog
          title="Create an API token"
          onClose={() => setDlg(null)}
          submit="Create"
          busy={mk.isPending}
          onSubmit={(f) =>
            mk.mutate({
              name: f.get('name'),
              role: f.get('role'),
              expiresInDays: f.get('days') ? Number(f.get('days')) : null,
            })
          }
        >
          <Field label="Name">
            <input name="name" required autoFocus placeholder="CI pipeline" />
          </Field>
          <div className="grid">
            <Field label="Role">
              <select name="role" defaultValue="operator">
                {roles.slice(0, 3).map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </Field>
            <Field label="Expires after days" hint="Empty: never">
              <input name="days" type="number" min={1} defaultValue={90} />
            </Field>
          </div>
        </Dialog>
      )}
      {dlg?.id && (
        <Confirm
          title={`Remove ${dlg.email}`}
          word={dlg.email}
          submit="Remove"
          busy={rm.isPending}
          onClose={() => setDlg(null)}
          onConfirm={() => rm.mutate(dlg.id)}
        >
          <p>They lose access to {o.name}. The account itself stays.</p>
        </Confirm>
      )}
      {secret && (
        <Dialog title="Your new token" onClose={() => setSecret(null)}>
          <Note kind="warn">Copy it now. It is not shown again.</Note>
          <pre>{secret}</pre>
          <div>
            <Copy text={secret} />
          </div>
        </Dialog>
      )}
    </div>
  );
}

export function Keys() {
  const o = useOrg();
  const toast = useToast();
  const q = useApi<any>('/keys');
  const [dlg, setDlg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rotate = useAction((_: void, api) => request('POST', `${api}/keys/rotate`), {
    message: 'New key is active. Save a new recovery kit',
    done: () => setDlg(null),
  });
  const add = useAction((b: any, api) => request('POST', `${api}/keys`, b), {
    message: 'Recipient added',
    done: () => setDlg(null),
  });
  const retire = useAction((id: string, api) => request('POST', `${api}/keys/${id}/retire`), {
    message: 'Retired',
  });
  const kit = async (f: FormData) => {
    if (f.get('p') !== f.get('p2')) return toast('bad', 'The passphrases are different');
    setBusy(true);
    const r = await fetch(`/api/v1${o.api}/keys/recovery-kit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-walquor-request': '1' },
      body: JSON.stringify({ passphrase: f.get('p'), includeStorageCredentials: f.get('c') === 'on' }),
    });
    if (r.ok) {
      await saveBlob(r, 'walquor-recovery-kit.age');
      setDlg(null);
      void q.refetch();
      toast(
        'good',
        'Recovery kit saved',
        'Store the file and its passphrase in different places, away from this server.',
      );
    } else toast('bad', (await r.json()).error.message);
    setBusy(false);
  };
  const manage = o.can('key:manage');
  return (
    <div className="stack">
      <Head title="Encryption" sub="Backups are encrypted with age before they leave the worker">
        {manage && (
          <>
            <Button onClick={() => setDlg('add')}>Add recovery recipient</Button>
            <Button onClick={() => setDlg('rotate')}>Rotate key</Button>
            <Button kind="primary" onClick={() => setDlg('kit')}>
              Save recovery kit
            </Button>
          </>
        )}
      </Head>
      <Load q={q}>
        {(d) => (
          <>
            {!d.kitExportedAt && !d.keys.some((k: any) => k.kind === 'recovery') ? (
              <Note kind="warn">
                <b>No recovery kit has been saved</b>
                <div>
                  If this server and its database are lost, the backups in storage cannot be decrypted. Save
                  the kit and keep it somewhere else.
                </div>
              </Note>
            ) : d.kitExportedAt &&
              d.keys.some((k: any) => k.kind === 'managed' && k.created_at > d.kitExportedAt) ? (
              <Note kind="warn">
                A key was created after the last recovery kit was saved. Save a new kit.
              </Note>
            ) : (
              <Note kind="good">
                Recovery kit last saved <Ago t={d.kitExportedAt} />.
              </Note>
            )}
            <Panel>
              <Table
                label="Encryption keys"
                rows={d.keys}
                cols={[
                  {
                    h: 'Key',
                    c: (k: any) => (
                      <>
                        <b>{k.name}</b>
                        <div className="sub mono" style={{ overflowWrap: 'anywhere' }}>
                          {k.recipient}
                        </div>
                      </>
                    ),
                  },
                  {
                    h: 'Private key',
                    c: (k: any) =>
                      k.kind === 'managed'
                        ? 'Stored here, encrypted with the master key'
                        : 'Held offline by you',
                  },
                  {
                    h: 'State',
                    c: (k: any) => (
                      <State
                        s={k.status}
                        label={k.status === 'active' ? 'Encrypts new backups' : 'Only decrypts old backups'}
                      />
                    ),
                  },
                  { h: 'Created', c: (k: any) => at(k.created_at) },
                  {
                    h: '',
                    r: true,
                    c: (k: any) =>
                      manage &&
                      k.kind === 'recovery' &&
                      k.status === 'active' && (
                        <Button className="sm" onClick={() => retire.mutate(k.id)}>
                          Retire
                        </Button>
                      ),
                  },
                ]}
              />
            </Panel>
          </>
        )}
      </Load>
      {dlg === 'kit' && (
        <Dialog
          title="Save the recovery kit"
          onClose={() => setDlg(null)}
          submit="Download"
          busy={busy}
          onSubmit={kit}
        >
          <p>
            One encrypted file with all private keys and the location of every storage. With it and the
            standard tools <code>age</code>, <code>zstd</code> and PostgreSQL you can restore without Walquor.
          </p>
          <Field label="Passphrase" hint="At least 16 characters">
            <input name="p" type="password" minLength={16} required autoFocus autoComplete="new-password" />
          </Field>
          <Field label="Repeat passphrase">
            <input name="p2" type="password" minLength={16} required autoComplete="new-password" />
          </Field>
          <Check1
            name="c"
            label="Include storage access keys"
            hint="Convenient in an emergency, but the file then also opens your buckets"
          />
        </Dialog>
      )}
      {dlg === 'rotate' && (
        <Dialog
          title="Rotate the encryption key"
          onClose={() => setDlg(null)}
          submit="Rotate"
          busy={rotate.isPending}
          onSubmit={() => rotate.mutate()}
        >
          <p>
            New backups use a new key. Existing backups are not rewritten and stay readable with the old key,
            which is kept. Save a new recovery kit afterwards.
          </p>
        </Dialog>
      )}
      {dlg === 'add' && (
        <Dialog
          title="Add a recovery recipient"
          onClose={() => setDlg(null)}
          submit="Add"
          busy={add.isPending}
          onSubmit={(f) => add.mutate(Object.fromEntries(f))}
        >
          <p>
            New backups will also be readable with this key. Create it on an offline machine and enter only
            the public part.
          </p>
          <pre>age-keygen -o recovery.key</pre>
          <Field label="Name">
            <input name="name" required placeholder="Safe, head office" />
          </Field>
          <Field label="Public key">
            <input name="recipient" required placeholder="age1…" />
          </Field>
        </Dialog>
      )}
    </div>
  );
}

export function SettingsPage() {
  const me = useMe();
  const o = useOrg();
  const toast = useToast();
  const sessions = useQuery<any[], any>({
    queryKey: ['sessions'],
    queryFn: () => request('GET', '/me/sessions'),
  });
  const sys = useQuery<any, any>({
    queryKey: ['system'],
    queryFn: () => request('GET', '/system'),
    enabled: me.user.superadmin,
  });
  const storages = useApi<any[]>('/storages');
  const end = useAction((id: string) => request('DELETE', `/me/sessions/${id}`), {
    message: 'Session ended',
  });
  const meta = useAction((b: any) => request('PUT', '/system/metadata-backup', b), { message: 'Saved' });
  const runMeta = useAction(() => request('POST', '/system/metadata-backup/run'), {
    message: 'Metadata backed up',
  });
  const org = useAction((b: any) => request('POST', '/orgs', b), {
    message: 'Organization created',
    done: (r) => {
      location.href = `/${r.slug}`;
    },
  });
  const pw = useAction((b: any) => request('POST', '/me/password', b), {
    message: 'Password changed. Other sessions were ended',
  });
  return (
    <div className="stack">
      <Head
        title="Settings"
        sub={
          <>
            API reference:{' '}
            <a href="/api/docs" target="_blank" rel="noreferrer">
              /api/docs
            </a>
          </>
        }
      />
      <div className="half">
        <Panel title="Your password" body>
          {me.user.hasPassword ? (
            <form
              className="stack"
              style={{ gap: 10 }}
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                pw.mutate({ current: f.get('c'), next: f.get('n') });
                e.currentTarget.reset();
              }}
            >
              <input type="text" name="u" value={me.user.email} readOnly hidden autoComplete="username" />
              <Field label="Current password">
                <input name="c" type="password" required autoComplete="current-password" />
              </Field>
              <Field label="New password" hint="At least 12 characters">
                <input name="n" type="password" required minLength={12} autoComplete="new-password" />
              </Field>
              <div>
                <Button type="submit" busy={pw.isPending}>
                  Change password
                </Button>
              </div>
            </form>
          ) : (
            <span className="muted">You sign in through single sign-on.</span>
          )}
        </Panel>
        <Panel title="Your sessions">
          <Load q={sessions}>
            {(l) => (
              <Table
                label="Sessions"
                rows={l}
                cols={[
                  {
                    h: 'Device',
                    c: (s) => (
                      <>
                        {(/(Firefox|Edg|Chrome|Safari)/.exec(s.user_agent)?.[1] ?? 'Unknown').replace(
                          'Edg',
                          'Edge',
                        )}{' '}
                        <span className="faint">{s.ip}</span>
                        {s.current && <div className="sub">This session</div>}
                      </>
                    ),
                  },
                  { h: 'Last active', c: (s) => <Ago t={s.last_seen_at} /> },
                  {
                    h: '',
                    r: true,
                    c: (s) =>
                      !s.current && (
                        <Button className="sm" onClick={() => end.mutate(s.id)}>
                          End
                        </Button>
                      ),
                  },
                ]}
              />
            )}
          </Load>
        </Panel>
      </div>
      {o.can('export') && (
        <Panel title="Export" body>
          <div className="row">
            {[
              ['configuration', 'Configuration'],
              ['backups', 'Backup metadata'],
              ['operations', 'Operation history'],
              ['reports', 'Recovery reports'],
            ].map(([k, l]) => (
              <a
                key={k}
                className="btn"
                href={`/api/v1${o.api}/export/${k}`}
                download
                onClick={() => toast('good', 'Export started')}
              >
                {l}
              </a>
            ))}
          </div>
          <p className="small muted" style={{ marginTop: 8 }}>
            JSON files without passwords or keys.
          </p>
        </Panel>
      )}
      {me.user.superadmin && (
        <Load q={sys}>
          {(d) => (
            <Panel title="Installation" body>
              <div className="stack">
                <div>
                  <h3>Backup of Walquor's own database</h3>
                  <p className="muted small" style={{ marginBottom: 8 }}>
                    Daily, encrypted with this organization's keys. Backups of your servers stay usable
                    without it, but policies, users and history would be lost.
                  </p>
                  <div className="row">
                    <select
                      aria-label="Storage for metadata backups"
                      value={d.metadataBackup?.storageId ?? ''}
                      onChange={(e) => meta.mutate({ storageId: e.target.value || null, keep: 14 })}
                      style={{ width: 'auto' }}
                    >
                      <option value="">Off</option>
                      {storages.data?.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                    {d.metadataBackup?.storageId && (
                      <Button busy={runMeta.isPending} onClick={() => runMeta.mutate()}>
                        Back up now
                      </Button>
                    )}
                    <span className="faint small">Database size {bytes(d.databaseBytes)}</span>
                  </div>
                  {d.metadataBackups.length > 0 && (
                    <div style={{ marginTop: 10 }}>
                      <Table
                        label="Metadata backups"
                        rows={d.metadataBackups.slice(0, 5)}
                        cols={[
                          { h: 'Created', c: (b: any) => at(b.created_at) },
                          {
                            h: 'State',
                            c: (b: any) => (
                              <>
                                <State s={b.status} />
                                {b.error && <div className="sub">{b.error}</div>}
                              </>
                            ),
                          },
                          { h: 'Object', c: (b: any) => <code>{b.object_key}</code> },
                          { h: 'Size', r: true, c: (b: any) => bytes(b.bytes) },
                        ]}
                      />
                    </div>
                  )}
                </div>
                <form
                  className="row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    org.mutate({ name: new FormData(e.currentTarget).get('name') });
                  }}
                >
                  <input
                    name="name"
                    aria-label="New organization"
                    placeholder="New organization"
                    required
                    style={{ width: 220 }}
                  />
                  <Button type="submit" busy={org.isPending}>
                    Create organization
                  </Button>
                  <span className="small faint">Organizations are fully separated from each other.</span>
                </form>
                <span className="small faint">Walquor {d.version}</span>
              </div>
            </Panel>
          )}
        </Load>
      )}
    </div>
  );
}

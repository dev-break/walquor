import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { Ago, bytes, request, useAction, useApi, useOrg } from '../lib.tsx';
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
  Table,
} from '../ui.tsx';

export function Storages() {
  const o = useOrg();
  const nav = useNavigate();
  const [p, setP] = useSearchParams();
  const [edit, setEdit] = useState<any>(p.get('new') ? {} : null);
  const [del, setDel] = useState<any>(null);
  const q = useApi<any[]>('/storages');
  const check = useAction((id: string, api) => request('POST', `${api}/storages/${id}/check`), {
    message: 'Checking the storage',
  });
  const imp = useAction((id: string, api) => request('POST', `${api}/storages/${id}/import`), {
    done: (r) => nav(`${o.base}/jobs/${r.jobId}`),
  });
  const rm = useAction((id: string, api) => request('DELETE', `${api}/storages/${id}`), {
    message: 'Storage removed',
    done: () => setDel(null),
  });
  const manage = o.can('storage:manage');
  return (
    <>
      <Head title="Storage" sub="Independent places where backups and WAL are kept">
        {manage && (
          <Button kind="primary" onClick={() => setEdit({})}>
            <Plus />
            Add storage
          </Button>
        )}
      </Head>
      <Panel>
        <Load
          q={q}
          empty={
            <Empty
              title="No storage"
              action={
                manage && (
                  <Button kind="primary" onClick={() => setEdit({})}>
                    Add storage
                  </Button>
                )
              }
            >
              Add an S3 bucket or a mounted directory. Use two in different places so one failure cannot take
              all backups.
            </Empty>
          }
        >
          {(l) => (
            <Table
              label="Storage destinations"
              rows={l}
              cols={[
                {
                  h: 'Name',
                  c: (s) => (
                    <>
                      <b>{s.name}</b>
                      <div className="sub mono">
                        {s.kind === 's3'
                          ? `${s.config.endpoint ? new URL(s.config.endpoint).host : 'amazonaws.com'}/${s.config.bucket}${s.config.prefix ? `/${s.config.prefix}` : ''}`
                          : s.config.path}
                      </div>
                    </>
                  ),
                },
                {
                  h: 'State',
                  c: (s) => (
                    <>
                      <State s={s.status} />
                      <div className="sub">
                        {s.last_error && s.status !== 'healthy' ? (
                          s.last_error
                        ) : (
                          <>
                            checked <Ago t={s.last_checked_at} />
                          </>
                        )}
                      </div>
                    </>
                  ),
                },
                { h: 'Site', c: (s) => s.site || <span className="faint">–</span> },
                {
                  h: 'Protection',
                  c: (s) => (
                    <span className="row">
                      {s.capabilities.versioning === 'enabled' && <Badge>Versioned</Badge>}
                      {s.capabilities.objectLock && <Badge tone="good">Object Lock</Badge>}
                      {s.damaged > 0 && <Badge tone="bad">{s.damaged} damaged</Badge>}
                    </span>
                  ),
                },
                {
                  h: 'Backups',
                  r: true,
                  c: (s) => (
                    <>
                      {s.backups}
                      <div className="sub">{bytes(s.backup_bytes)}</div>
                    </>
                  ),
                },
                { h: 'WAL', r: true, c: (s) => bytes(s.wal_bytes) },
                {
                  h: 'Free',
                  r: true,
                  c: (s) =>
                    s.free_bytes === null ? <span className="faint">Not reported</span> : bytes(s.free_bytes),
                },
                {
                  h: '',
                  r: true,
                  c: (s) => (
                    <span className="row" style={{ justifyContent: 'flex-end' }}>
                      {o.can('backup:run') && (
                        <Button className="sm" onClick={() => check.mutate(s.id)}>
                          Check
                        </Button>
                      )}
                      {manage && (
                        <>
                          <Button
                            className="sm"
                            onClick={() => imp.mutate(s.id)}
                            title="Find backups that are stored here but unknown to this installation"
                          >
                            Import
                          </Button>
                          <Button className="sm" onClick={() => setEdit(s)}>
                            Edit
                          </Button>
                          <Button className="sm" kind="danger" onClick={() => setDel(s)}>
                            Remove
                          </Button>
                        </>
                      )}
                    </span>
                  ),
                },
              ]}
            />
          )}
        </Load>
      </Panel>
      {edit && (
        <StorageForm
          value={edit}
          onClose={() => {
            setEdit(null);
            setP({});
          }}
        />
      )}
      {del && (
        <Confirm
          title={`Remove ${del.name}`}
          word={del.name}
          submit="Remove"
          busy={rm.isPending}
          onClose={() => setDel(null)}
          onConfirm={() => rm.mutate(del.id)}
        >
          <p>
            Walquor forgets this storage. Objects in it are not deleted. Removal is refused while policies or
            backups still use it.
          </p>
        </Confirm>
      )}
    </>
  );
}
function StorageForm({ value: v, onClose }: { value: any; onClose: () => void }) {
  const isNew = !v.id;
  const c = v.config ?? {};
  const [kind, setKind] = useState(v.kind ?? 's3');
  const [lock, setLock] = useState(c.lockMode ?? '');
  const save = useAction(
    (b: any, api) => request(isNew ? 'POST' : 'PUT', `${api}/storages${isNew ? '' : `/${v.id}`}`, b),
    { message: 'Saved. Checking access', done: onClose },
  );
  const submit = (f: FormData) => {
    const s = (k: string) => String(f.get(k) ?? '').trim();
    const base = {
      name: s('name'),
      site: s('site'),
      minFreeBytes: Math.round(Number(s('min') || 0) * 1024 ** 3),
      kind,
    };
    save.mutate(
      kind === 'filesystem'
        ? { ...base, config: { path: s('path') } }
        : {
            ...base,
            config: {
              endpoint: s('endpoint') || undefined,
              region: s('region') || 'us-east-1',
              bucket: s('bucket'),
              prefix: s('prefix'),
              forcePathStyle: f.get('pathStyle') === 'on',
              caCert: s('ca') || undefined,
              purgeVersions: f.get('purge') === 'on',
              lockMode: lock || null,
              lockDays: lock ? Number(s('lockDays')) : undefined,
            },
            ...(s('ak') ? { secret: { accessKeyId: s('ak'), secretAccessKey: String(f.get('sk')) } } : {}),
          },
    );
  };
  return (
    <Dialog
      title={isNew ? 'Add storage' : `Edit ${v.name}`}
      onClose={onClose}
      onSubmit={submit}
      submit={isNew ? 'Add' : 'Save'}
      busy={save.isPending}
    >
      <div className="choices">
        <Choice
          name="kind"
          title="S3-compatible"
          hint="Amazon S3, Hetzner, SeaweedFS, Ceph and others"
          checked={kind === 's3'}
          disabled={!isNew}
          onChange={() => setKind('s3')}
        />
        <Choice
          name="kind"
          title="Directory"
          hint="A volume mounted into every worker"
          checked={kind === 'filesystem'}
          disabled={!isNew}
          onChange={() => setKind('filesystem')}
        />
      </div>
      <div className="grid">
        <Field label="Name">
          <input name="name" defaultValue={v.name} required autoFocus />
        </Field>
        <Field label="Site" hint="Where it physically is, for example a data centre">
          <input name="site" defaultValue={v.site} />
        </Field>
      </div>
      {kind === 'filesystem' ? (
        <>
          <Field
            label="Path"
            hint="Below /backups unless the operator allowed other paths. The directory must exist."
          >
            <input name="path" defaultValue={c.path ?? '/backups'} required />
          </Field>
          <Field label="Warn below free space (GiB)">
            <input
              name="min"
              type="number"
              min={0}
              step="any"
              defaultValue={v.min_free_bytes ? v.min_free_bytes / 1024 ** 3 : 5}
            />
          </Field>
        </>
      ) : (
        <>
          <Field label="Endpoint" hint="Leave empty for Amazon S3">
            <input
              name="endpoint"
              type="url"
              defaultValue={c.endpoint}
              placeholder="https://fsn1.your-objectstorage.com"
            />
          </Field>
          <div className="grid">
            <Field label="Bucket">
              <input name="bucket" defaultValue={c.bucket} required />
            </Field>
            <Field label="Region">
              <input name="region" defaultValue={c.region ?? 'us-east-1'} />
            </Field>
            <Field label="Prefix">
              <input name="prefix" defaultValue={c.prefix} />
            </Field>
          </div>
          <div className="grid">
            <Field label="Access key ID" hint={isNew ? undefined : 'Leave empty to keep the current key'}>
              <input name="ak" required={isNew} autoComplete="off" />
            </Field>
            <Field label="Secret access key">
              <input name="sk" type="password" required={isNew} autoComplete="new-password" />
            </Field>
          </div>
          <details>
            <summary>Compatibility, versions and immutability</summary>
            <div className="stack" style={{ marginTop: 12, gap: 12 }}>
              <Check1
                name="pathStyle"
                defaultChecked={c.forcePathStyle ?? true}
                label="Path-style addressing"
                hint="Needed by most self-hosted servers"
              />
              <Check1
                name="purge"
                defaultChecked={c.purgeVersions}
                label="Remove all object versions during cleanup"
                hint="Otherwise older versions remain in versioned buckets"
              />
              <div className="grid">
                <Field label="Object Lock">
                  <select value={lock} onChange={(e) => setLock(e.target.value)}>
                    <option value="">Off</option>
                    <option value="GOVERNANCE">Governance</option>
                    <option value="COMPLIANCE">Compliance</option>
                  </select>
                </Field>
                {lock && (
                  <Field label="Days">
                    <input name="lockDays" type="number" min={1} defaultValue={c.lockDays ?? 30} required />
                  </Field>
                )}
              </div>
              {lock && (
                <Note kind="warn">
                  Locked objects cannot be deleted before the period ends, not even by Walquor. The bucket
                  must have been created with Object Lock.
                </Note>
              )}
              <Field label="CA certificate (PEM)">
                <textarea name="ca" rows={3} defaultValue={c.caCert} />
              </Field>
            </div>
          </details>
        </>
      )}
    </Dialog>
  );
}

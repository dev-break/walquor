import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import {
  Ago,
  at,
  bytes,
  duration,
  pgv,
  request,
  saveBlob,
  useAction,
  useApi,
  useOrg,
  useToast,
} from '../lib.tsx';
import {
  Badge,
  Button,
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

export const typeName = (b: any) =>
  (({ full: 'Full', incr: 'Incremental', diff: 'Differential' }) as any)[b.type];
export const modeName = (m: string) =>
  (({ logical: 'Logical', physical: 'Physical', pgbackrest: 'pgBackRest' }) as any)[m];

export function BackupTable({ rows, instance }: { rows: any[]; instance?: boolean }) {
  const o = useOrg();
  return (
    <Table
      label="Backups"
      rows={rows}
      to={(b) => `${o.base}/backups/${b.id}`}
      cols={[
        {
          h: 'Taken',
          c: (b) => (
            <>
              <Link to={`${o.base}/backups/${b.id}`}>{at(b.consistent_at ?? b.started_at)}</Link>
              <div className="sub mono">{b.id.slice(0, 8)}</div>
            </>
          ),
        },
        ...(instance
          ? [
              {
                h: 'Instance',
                c: (b: any) => <Link to={`${o.base}/instances/${b.instance_id}`}>{b.instance}</Link>,
              },
            ]
          : []),
        {
          h: 'Type',
          c: (b) => (
            <>
              {typeName(b)}
              <div className="sub">{modeName(b.mode)}</div>
            </>
          ),
        },
        {
          h: 'Creation',
          c: (b) => (
            <>
              <State s={b.status} />
              {b.error && (
                <div className="sub" style={{ maxWidth: 320 }}>
                  {b.error}
                </div>
              )}
            </>
          ),
        },
        {
          h: 'Recovery proof',
          c: (b) =>
            b.status === 'available' ? (
              <>
                <State s={b.verification} />
                {b.verified_at && (
                  <div className="sub">
                    <Ago t={b.verified_at} />
                  </div>
                )}
              </>
            ) : (
              '–'
            ),
        },
        {
          h: 'Copies',
          c: (b) => (
            <span className="row">
              {b.copies
                .filter((c: any) => c.status !== 'deleted')
                .map((c: any) => (
                  <Badge
                    key={c.storageId}
                    tone={c.status === 'available' ? '' : c.status === 'writing' ? 'info' : 'bad'}
                  >
                    {c.storage}
                    {c.status !== 'available' && `: ${c.status}`}
                  </Badge>
                ))}
              {b.hold && <Badge tone="info">On hold</Badge>}
            </span>
          ),
        },
        {
          h: 'Stored',
          r: true,
          c: (b) =>
            b.status === 'available' ? (
              <>
                {bytes(b.stored_bytes)}
                <div className="sub">of {bytes(b.source_bytes)}</div>
              </>
            ) : (
              '–'
            ),
        },
      ]}
    />
  );
}
export function Backups() {
  const [status, setStatus] = useState('live');
  const q = useApi<any[]>(`/backups?status=${status}`);
  return (
    <>
      <Head
        title="Backups"
        sub="Created is not the same as proven: only a test restore turns a backup into a verified one"
      >
        <select
          aria-label="State"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          style={{ width: 'auto' }}
        >
          <option value="live">Current</option>
          <option value="available">Available</option>
          <option value="failed">Failed</option>
          <option value="deleted">Deleted</option>
        </select>
      </Head>
      <Panel>
        <Load
          q={q}
          empty={
            <Empty title="No backups here">
              Backups appear when a policy runs or when you start one on an instance page.
            </Empty>
          }
        >
          {(d) => <BackupTable rows={d} instance />}
        </Load>
      </Panel>
    </>
  );
}
export function BackupPage() {
  const { id } = useParams();
  const o = useOrg();
  const nav = useNavigate();
  const toast = useToast();
  const q = useApi<any>(`/backups/${id}`);
  const [dlg, setDlg] = useState<'verify' | 'delete' | 'hold' | null>(null);
  const [st, setSt] = useState('');
  const [busy, setBusy] = useState('');
  const verify = useAction(
    (storageId: string | null, api) => request('POST', `${api}/backups/${id}/verify`, { storageId }),
    { done: (r) => nav(`${o.base}/recovery/${r.restoreId}`) },
  );
  const del = useAction(
    (_: void, api) => request('DELETE', `${api}/backups/${id}${st ? `?storage=${st}` : ''}`),
    { message: 'Deletion started', done: () => setDlg(null) },
  );
  const hold = useAction((b: any, api) => request('POST', `${api}/backups/${id}/hold`, b), {
    message: 'Saved',
    done: () => setDlg(null),
  });
  const download = async (artifact: string) => {
    setBusy(artifact);
    try {
      const r = await fetch(
        `/api/v1${o.api}/backups/${id}/download?artifact=${encodeURIComponent(artifact)}`,
      );
      if (!r.ok) throw new Error((await r.json()).error.message);
      await saveBlob(r, artifact);
      toast('good', 'Downloaded', `SHA-256 ${r.headers.get('x-walquor-sha256')}`);
    } catch (e: any) {
      toast('bad', `Download failed: ${e.message}`);
    }
    setBusy('');
  };
  return (
    <Load q={q}>
      {(b) => {
        const files: [string, string, any][] =
          b.mode === 'logical'
            ? [
                ...(b.manifest.databases ?? []).map((d: any) => [
                  `db:${d.name}`,
                  `${d.name}.dump`,
                  d.artifact,
                ]),
                ['globals', 'globals.sql', b.manifest.artifacts?.globals],
              ]
            : b.mode === 'physical'
              ? [
                  ['base', 'base.tar', b.manifest.artifacts?.base],
                  ['manifest', 'backup_manifest', b.manifest.artifacts?.manifest],
                ]
              : [];
        return (
          <>
            <Head
              crumb={
                <>
                  <Link to={`${o.base}/backups`}>Backups</Link> /{' '}
                  <Link to={`${o.base}/instances/${b.instance_id}`}>{b.instance}</Link>
                </>
              }
              title={
                <span className="row">
                  {typeName(b)} backup of {at(b.consistent_at ?? b.started_at)}
                  <State s={b.status} />
                  {b.status === 'available' && <State s={b.verification} />}
                </span>
              }
            >
              {b.status === 'available' && (
                <>
                  {o.can('backup:delete') && (
                    <>
                      <Button onClick={() => (b.hold ? hold.mutate({ hold: false }) : setDlg('hold'))}>
                        {b.hold ? 'Release hold' : 'Hold'}
                      </Button>
                      <Button kind="danger" onClick={() => setDlg('delete')}>
                        Delete
                      </Button>
                    </>
                  )}
                  {o.can('verify:run') && <Button onClick={() => setDlg('verify')}>Verify</Button>}
                  {o.can('restore:run') && (
                    <Link
                      className="btn primary"
                      to={`${o.base}/instances/${b.instance_id}/recover?backup=${b.id}`}
                    >
                      Recover
                    </Link>
                  )}
                </>
              )}
            </Head>
            <div className="cols">
              <div className="stack">
                {b.error && (
                  <Note kind="bad">
                    <b>The backup failed</b>
                    <div>{b.error}</div>
                  </Note>
                )}
                <Panel title="Copies">
                  <Table
                    label="Copies"
                    rows={b.copies}
                    cols={[
                      {
                        h: 'Storage',
                        c: (c: any) => (
                          <>
                            <b>{c.storage}</b>
                            {c.site && <div className="sub">{c.site}</div>}
                          </>
                        ),
                      },
                      {
                        h: 'State',
                        c: (c: any) => (
                          <>
                            <State s={c.status} />
                            {c.detail && <div className="sub">{c.detail}</div>}
                          </>
                        ),
                      },
                      { h: 'Recovery proof', c: (c: any) => <State s={c.verification} /> },
                      { h: 'Proven', c: (c: any) => <Ago t={c.verifiedAt} /> },
                      { h: 'Size', r: true, c: (c: any) => bytes(c.bytes) },
                    ]}
                  />
                </Panel>
                {b.chain.length > 1 && (
                  <Panel title="Chain">
                    <Table
                      label="Chain"
                      rows={b.chain}
                      to={(c: any) => `${o.base}/backups/${c.id}`}
                      cols={[
                        {
                          h: 'Backup',
                          c: (c: any) => (
                            <>
                              <code>{c.id.slice(0, 8)}</code>
                              {c.id === b.id && ' (this one)'}
                            </>
                          ),
                        },
                        { h: 'Type', c: typeName },
                        { h: 'Taken', c: (c: any) => at(c.consistent_at) },
                        { h: 'State', c: (c: any) => <State s={c.status} /> },
                      ]}
                    />
                    <footer className="small muted">
                      All parts are needed to restore. Cleanup never removes a parent while a dependent backup
                      exists.
                    </footer>
                  </Panel>
                )}
                {files.some(([, , a]) => a) && (
                  <Panel title="Files">
                    <Table
                      label="Files"
                      rows={files.filter(([, , a]) => a).map(([k, n, a]) => ({ id: k, n, a }))}
                      cols={[
                        {
                          h: 'File',
                          c: (f: any) => (
                            <>
                              <code>{f.n}</code>
                              <div className="sub mono" style={{ overflowWrap: 'anywhere' }}>
                                sha256 {f.a.plainSha256}
                              </div>
                            </>
                          ),
                        },
                        { h: 'Stored', r: true, c: (f: any) => bytes(f.a.bytes) },
                        {
                          h: '',
                          r: true,
                          c: (f: any) =>
                            o.can('backup:download') &&
                            b.status === 'available' && (
                              <Button className="sm" busy={busy === f.id} onClick={() => download(f.id)}>
                                Download
                              </Button>
                            ),
                        },
                      ]}
                    />
                    <footer className="small muted">
                      Downloads are decrypted on the server and recorded in the audit log. For large files use{' '}
                      <code>walquor download</code>.
                    </footer>
                  </Panel>
                )}
                {b.restores.length > 0 && (
                  <Panel title="Recoveries from this backup">
                    <Table
                      label="Recoveries"
                      rows={b.restores}
                      to={(r: any) => `${o.base}/recovery/${r.id}`}
                      cols={[
                        { h: 'Kind', c: (r: any) => (r.kind === 'verify' ? 'Verification' : 'Restore') },
                        { h: 'Result', c: (r: any) => <State s={r.status} /> },
                        { h: 'Started', c: (r: any) => at(r.created_at) },
                        { h: 'Duration', r: true, c: (r: any) => duration(r.duration_seconds) },
                      ]}
                    />
                  </Panel>
                )}
              </div>
              <Panel title="Details" body>
                <dl className="kv">
                  <dt>Mode</dt>
                  <dd>{modeName(b.mode)}</dd>
                  <dt>Policy</dt>
                  <dd>{b.policy ?? '–'}</dd>
                  <dt>PostgreSQL</dt>
                  <dd>{pgv(b.server_version_num)}</dd>
                  <dt>Started</dt>
                  <dd>{at(b.started_at, { seconds: true })}</dd>
                  <dt>Finished</dt>
                  <dd>{at(b.finished_at, { seconds: true })}</dd>
                  <dt>Consistent at</dt>
                  <dd>{at(b.consistent_at, { seconds: true })}</dd>
                  {b.start_lsn && (
                    <>
                      <dt>WAL range</dt>
                      <dd>
                        <code>
                          {b.start_lsn} – {b.stop_lsn}
                        </code>
                      </dd>
                      <dt>Timeline</dt>
                      <dd>{b.timeline}</dd>
                    </>
                  )}
                  <dt>Database size</dt>
                  <dd>{bytes(b.source_bytes)}</dd>
                  <dt>Stored size</dt>
                  <dd>
                    {bytes(b.stored_bytes)}
                    {b.stored_bytes > 0 &&
                      b.type === 'full' &&
                      ` (${(b.source_bytes / b.stored_bytes).toFixed(1)} : 1)`}
                  </dd>
                  <dt>Encryption</dt>
                  <dd>
                    {b.mode === 'pgbackrest'
                      ? 'pgBackRest, AES-256-CBC'
                      : `age, ${b.manifest.encryption?.recipients?.length ?? 0} recipient(s)`}
                  </dd>
                  {b.hold && (
                    <>
                      <dt>On hold</dt>
                      <dd>{b.hold_reason ?? 'Yes'}</dd>
                    </>
                  )}
                  {b.imported && (
                    <>
                      <dt>Origin</dt>
                      <dd>Imported from a repository</dd>
                    </>
                  )}
                  <dt>Identifier</dt>
                  <dd>
                    <code>{b.id}</code>
                  </dd>
                </dl>
              </Panel>
            </div>
            {dlg === 'verify' && (
              <Dialog
                title="Verify this backup"
                onClose={() => setDlg(null)}
                submit="Start verification"
                busy={verify.isPending}
                onSubmit={(f) => verify.mutate(String(f.get('s')) || null)}
              >
                <p>
                  A worker downloads the backup, checks and decrypts every byte, starts PostgreSQL on it in
                  isolation, replays WAL and runs your SQL checks. The result counts for the storage it was
                  read from.
                </p>
                <Field label="Read from">
                  <select name="s">
                    {b.copies
                      .filter((c: any) => c.status === 'available')
                      .map((c: any) => (
                        <option key={c.storageId} value={c.storageId}>
                          {c.storage}
                        </option>
                      ))}
                  </select>
                </Field>
              </Dialog>
            )}
            {dlg === 'hold' && (
              <Dialog
                title="Hold this backup"
                onClose={() => setDlg(null)}
                submit="Hold"
                busy={hold.isPending}
                onSubmit={(f) => hold.mutate({ hold: true, reason: String(f.get('r')) })}
              >
                <p>Cleanup and manual deletion skip held backups until the hold is released.</p>
                <Field label="Reason">
                  <input name="r" placeholder="Before the 2027 migration" autoFocus />
                </Field>
              </Dialog>
            )}
            {dlg === 'delete' && (
              <Confirm
                title="Delete this backup"
                word={b.id.slice(0, 8)}
                submit="Delete"
                busy={del.isPending}
                onClose={() => setDlg(null)}
                onConfirm={() => del.mutate()}
              >
                <Field label="From">
                  <select value={st} onChange={(e) => setSt(e.target.value)}>
                    <option value="">All storages</option>
                    {b.copies
                      .filter((c: any) => c.status === 'available')
                      .map((c: any) => (
                        <option key={c.storageId} value={c.storageId}>
                          Only {c.storage}
                        </option>
                      ))}
                  </select>
                </Field>
                <Note kind="warn">
                  Moments that only this backup covers will no longer be recoverable. In versioned or locked
                  buckets the data may continue to exist; the backup page will show it.
                </Note>
              </Confirm>
            )}
          </>
        );
      }}
    </Load>
  );
}

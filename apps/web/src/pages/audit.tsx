import { useState } from 'react';
import { at, request, useApi, useMe, useOrg, useToast } from '../lib.tsx';
import { Button, Empty, Head, Load, Panel, State, Table } from '../ui.tsx';

export function Audit() {
  const o = useOrg();
  const me = useMe();
  const toast = useToast();
  const [f, setF] = useState({ action: '', actor: '', result: '' });
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  const q = useApi<any[]>(`/audit?limit=200${qs ? `&${qs}` : ''}`);
  const set = (k: string) => (e: any) => setF((x) => ({ ...x, [k]: e.target.value }));
  const verify = () =>
    request('GET', '/audit/verify').then(
      (r) =>
        r.brokenAt === null
          ? toast('good', `Hash chain intact, ${r.entries} entries`)
          : toast('bad', `Entry ${r.brokenAt} was altered`),
      (e) => toast('bad', e.message),
    );
  return (
    <>
      <Head title="Audit log" sub="Append-only. Each entry contains the hash of the one before it">
        {me.user.superadmin && <Button onClick={verify}>Verify chain</Button>}
        <a
          className="btn"
          href={`/api/v1${o.api}/audit?format=csv&limit=10000${qs ? `&${qs}` : ''}`}
          download
        >
          Export CSV
        </a>
      </Head>
      <div className="row" style={{ marginBottom: 12 }}>
        <input
          aria-label="Action"
          placeholder="Action, e.g. backup"
          value={f.action}
          onChange={set('action')}
          style={{ width: 200 }}
        />
        <input
          aria-label="Actor"
          placeholder="Person or worker"
          value={f.actor}
          onChange={set('actor')}
          style={{ width: 200 }}
        />
        <select aria-label="Result" value={f.result} onChange={set('result')} style={{ width: 'auto' }}>
          <option value="">Any result</option>
          <option value="success">Success</option>
          <option value="failure">Failure</option>
          <option value="denied">Denied</option>
        </select>
      </div>
      <Panel>
        <Load q={q} empty={<Empty title="No matching entries" />}>
          {(l) => (
            <Table
              label="Audit log"
              rows={l}
              cols={[
                { h: 'Time', c: (e) => <span className="nowrap num">{at(e.at, { seconds: true })}</span> },
                {
                  h: 'Who',
                  c: (e) => (
                    <>
                      {e.actor_name || '–'}
                      <div className="sub">
                        {e.actor_type}
                        {e.ip && ` · ${e.ip}`}
                      </div>
                    </>
                  ),
                },
                { h: 'Action', c: (e) => <code>{e.action}</code> },
                {
                  h: 'Resource',
                  c: (e) => (
                    <>
                      {e.resource_name || e.resource_id.slice(0, 8) || '–'}
                      <div className="sub">{e.resource_type}</div>
                    </>
                  ),
                },
                { h: 'Result', c: (e) => <State s={e.result} /> },
                {
                  h: 'Details',
                  c: (e) =>
                    Object.keys(e.detail).length ? (
                      <details>
                        <summary className="small">Show</summary>
                        <pre style={{ maxWidth: 420 }}>{JSON.stringify(e.detail, null, 1)}</pre>
                      </details>
                    ) : (
                      ''
                    ),
                },
              ]}
            />
          )}
        </Load>
      </Panel>
    </>
  );
}

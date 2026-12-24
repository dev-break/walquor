const app = document.getElementById('app');
const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
  }
  // Text always goes through text nodes; nothing from the server is parsed as HTML.
  e.append(...kids.flat(9).filter((x) => x !== null && x !== undefined && x !== false));
  return e;
};
const call = async (method, path, body) => {
  const r = await fetch(`api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error ?? `HTTP ${r.status}`), { status: r.status });
  return j;
};
const n = (x) => x.toLocaleString('en-US');
const mib = (b) => (b < 1048576 ? `${Math.round(b / 1024)} KiB` : `${(b / 1048576).toFixed(1)} MiB`);
const time = (t) =>
  new Date(t).toLocaleTimeString('en-GB', { hour12: false }) +
  '.' +
  String(new Date(t).getMilliseconds()).padStart(3, '0');
const secs = (s) =>
  s === null || s === undefined ? '–' : s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;

let lab = null;
let s = null;
let live = null;
let notice = '';
let picked = null;
let kind = 'delete';
let shown = '';

const act = (path, body) => async () => {
  notice = '';
  try {
    s = await call('POST', `/sessions/${s.id}/${path}`, body?.() ?? {});
  } catch (e) {
    notice = e.message;
  }
  render(true);
};
const FAULTS = [
  [
    'storage',
    'Storage A goes offline',
    'Cuts the network to one S3 server, takes a backup and lets the missing copy be repaired afterwards.',
  ],
  [
    'database',
    'The database is unreachable',
    'Makes a backup fail and waits for the Telegram message and the email.',
  ],
  [
    'crash',
    'A worker is killed',
    'Kills the worker process in the middle of a backup. The other worker takes over.',
  ],
  [
    'corruption',
    'A backup is silently damaged',
    'Inverts 64 bytes in storage A. The size stays the same. Then restores anyway.',
  ],
  [
    'verify',
    'Automatic recovery check',
    'Restores the backup into an isolated PostgreSQL and runs every check.',
  ],
];

function stepList() {
  const d = s.done;
  const busy = Boolean(s.busy);
  const order = ['backup', 'control', 'wal', 'mistake', 'recover'];
  const next = order.find((k) => !d[k]);
  const cls = (k) => (d[k] ? 'done' : k === next ? 'now' : 'wait');
  const go = (k, text, body) =>
    (k === next || (k === 'recover' && d.mistake)) &&
    h(
      'div',
      { class: 'row' },
      h(
        'button',
        { class: d[k] ? '' : 'primary', disabled: busy, onclick: act(`steps/${k}`, body) },
        s.busy === k ? 'Working…' : text,
      ),
    );
  const li = (k, i, title, text, ...rest) =>
    h(
      'li',
      { class: cls(k) },
      h('span', { class: 'n' }, d[k] ? '✓' : i),
      h('div', {}, h('h2', {}, title), h('p', { class: 'small muted' }, text), rest),
    );
  const from = d.backup ? Date.parse(d.backup.at) + 50 : 0;
  const to = d.mistake ? Date.parse(d.mistake.at) : 0;
  picked ??= d.mistake ? Date.parse(d.mistake.before) : null;
  const pos = (t) => `${((Date.parse(t) - from) / (to - from)) * 100}%`;
  const label = h('b', {}, picked ? time(picked) : '');
  const hint = h('span', { class: 'small muted' });
  const say = () => {
    label.textContent = time(picked);
    hint.textContent =
      picked <= Date.parse(d.mistake.before)
        ? picked >= Date.parse(d.control.at)
          ? 'After the control records, before the mistake'
          : 'Before the control records were complete'
        : 'After the mistake: the damage will be in the recovered copy';
  };
  if (d.mistake) say();
  const r = d.recover;
  return h(
    'ol',
    { class: 'steps' },
    li(
      'backup',
      1,
      'Take a backup',
      'A full physical copy over the replication protocol, compressed, encrypted and stored in S3.',
      d.backup &&
        h(
          'div',
          { class: 'fact' },
          `${mib(d.backup.sourceBytes)} of data stored as ${mib(d.backup.storedBytes)} in ${d.backup.seconds.toFixed(1)} seconds.`,
        ),
      go('backup', 'Take backup'),
    ),
    li(
      'control',
      2,
      'Write control records',
      'Ten new appointments that exist only after the backup. Recovering them needs the write-ahead log (WAL).',
      d.control &&
        h(
          'div',
          { class: 'fact' },
          `${n(d.control.total)} appointments, 10 of them control records, written at ${time(d.control.at)}.`,
        ),
      go('control', 'Insert 10 records'),
    ),
    li(
      'wal',
      3,
      'Check that the WAL is stored',
      'The records are safe only when backup storage has confirmed the WAL that contains them.',
      d.wal &&
        h(
          'div',
          { class: 'fact' },
          `Every change up to ${time(d.wal.recoverableUntil)} is in storage (position ${d.wal.durableLsn}).`,
        ),
      go('wal', 'Check'),
    ),
    li(
      'mistake',
      4,
      'Make a mistake',
      'Choose what goes wrong. The statement really runs on the branch database.',
      next === 'mistake' &&
        h(
          'div',
          { class: 'row' },
          ['delete', 'update'].map((k) =>
            h(
              'label',
              {},
              h('input', {
                type: 'radio',
                name: 'kind',
                checked: kind === k,
                onchange: () => {
                  kind = k;
                },
              }),
              k === 'delete' ? ' Delete appointments with a wrong condition' : ' Overwrite every note',
            ),
          ),
        ),
      d.mistake &&
        h(
          'div',
          { class: 'fact bad' },
          d.mistake.kind === 'delete'
            ? `Only ${n(d.mistake.total)} of ${n(d.control.total)} appointments are left; ${d.mistake.control} of 10 control records survived.`
            : `${n(d.mistake.emptyNotes)} notes are empty.`,
          ` Then ${d.mistake.late} more records were written, as in real life.`,
        ),
      go('mistake', 'Run the statement', () => ({ kind })),
    ),
    li(
      'recover',
      5,
      'Recover to the moment before',
      'Walquor restores the backup next to the live database, replays WAL up to your moment and compares the result.',
      d.mistake &&
        h(
          'div',
          {},
          h(
            'div',
            { class: 'slider' },
            h('input', {
              type: 'range',
              min: from,
              max: to,
              step: 10,
              value: picked,
              'aria-label': 'Moment to recover to',
              disabled: busy,
              oninput: (e) => {
                picked = Number(e.target.value);
                say();
              },
            }),
            h(
              'div',
              { class: 'marks' },
              h('span', { style: `left:${pos(d.control.at)}` }, 'Control records'),
              h('span', { class: 'bad', style: `left:${pos(d.mistake.committed)}` }, 'Mistake'),
            ),
          ),
          h('div', {}, 'Recover to ', label, ' ', hint),
        ),
      go('recover', r ? 'Recover again' : 'Recover', () => ({ at: new Date(picked).toISOString() })),
      r && report(r),
    ),
  );
}
function report(r) {
  const checks = r.report.checks;
  const get = (name) => checks.find((c) => c.name === name);
  const got = (name) => /got (\S+),/.exec(get(name)?.detail ?? '')?.[1] ?? '–';
  const t = r.report.timings;
  return h(
    'div',
    {},
    h(
      'div',
      { class: `fact ${r.report.ok ? 'good' : 'bad'}` },
      r.report.ok
        ? `Recovered. The state of ${time(r.requested)} is complete, and nothing written later is in it.`
        : `The recovery worked, but the state of ${time(r.requested)} does not match the good state. Choose an earlier or later moment.`,
    ),
    h(
      'table',
      {},
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          ['', 'Before the mistake', 'Live database now', 'Recovered copy'].map((x) => h('th', {}, x)),
        ),
      ),
      h(
        'tbody',
        {},
        [
          [
            'Appointments',
            n(s.done.control.total),
            n(r.live.total),
            n(Number(got('The full number of appointments'))),
          ],
          ['Control records', '10', String(r.live.control), got('All 10 control records are back')],
          [
            'Written after the chosen moment',
            '0',
            String(r.live.late),
            got('Nothing written after the chosen moment'),
          ],
        ].map((row) =>
          h(
            'tr',
            {},
            row.map((c, i) => h('td', { class: i ? 'num' : '' }, c)),
          ),
        ),
      ),
    ),
    h(
      'table',
      {},
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          ['Check', 'Result', 'Finding'].map((x) => h('th', {}, x)),
        ),
      ),
      h(
        'tbody',
        {},
        checks.map((c) =>
          h(
            'tr',
            {},
            h('td', {}, c.name),
            h('td', { class: `st ${c.passed ? 'g' : 'b'}` }, c.passed ? 'Passed' : 'Failed'),
            h('td', {}, c.detail),
          ),
        ),
      ),
    ),
    h(
      'p',
      { class: 'small muted', style: 'margin-top:10px' },
      `Measured: ${t.transferSeconds.toFixed(1)} s to fetch, decrypt and unpack, ${t.integritySeconds.toFixed(1)} s to check files, ${t.recoverySeconds.toFixed(1)} s to replay ${t.walSegments} WAL files, ${t.totalSeconds.toFixed(1)} s in total. The live database kept running and was not changed.`,
    ),
    h(
      'div',
      { class: 'row' },
      h(
        'a',
        { href: `api/sessions/${s.id}/report`, download: '' },
        h('button', { type: 'button' }, 'Download report'),
      ),
    ),
  );
}
function side() {
  if (!live) return h('aside', {}, h('section', {}, 'Loading live state…'));
  const st = (x, good, word) => h('span', { class: `st ${good ? 'g' : 'b'}` }, word ?? x);
  return h(
    'aside',
    {},
    h(
      'section',
      {},
      h('h2', {}, 'Branches'),
      h(
        'ul',
        {},
        live.branches.map((b) =>
          h(
            'li',
            {},
            b.name,
            ' ',
            h(
              'span',
              { class: `st ${b.state === 'protected' ? 'g' : b.state === 'at_risk' ? 'w' : 'b'}` },
              { protected: 'Protected', at_risk: 'At risk', unprotected: 'Unprotected' }[b.state] ?? b.state,
            ),
            h(
              'div',
              { class: 'small muted' },
              b.reasons?.length
                ? b.reasons.join(', ')
                : `Possible data loss ${secs(b.rpo)}, WAL on ${b.worker ?? '–'}`,
            ),
          ),
        ),
      ),
    ),
    h(
      'section',
      {},
      h('h2', {}, 'Workers'),
      h(
        'ul',
        {},
        live.workers.map((w) =>
          h(
            'li',
            {},
            w.name,
            ' ',
            st('', w.online, w.online ? 'Online' : 'Offline'),
            h(
              'div',
              { class: 'small muted' },
              w.jobs.length
                ? w.jobs.join(', ')
                : w.online
                  ? `${w.streams} WAL stream${w.streams === 1 ? '' : 's'}`
                  : 'Restarting',
            ),
          ),
        ),
      ),
    ),
    h(
      'section',
      {},
      h('h2', {}, 'Storage'),
      h(
        'ul',
        {},
        live.storages.map((x) =>
          h(
            'li',
            {},
            x.name,
            ' ',
            st('', x.status === 'healthy', x.status === 'healthy' ? 'Healthy' : 'Unavailable'),
            h(
              'div',
              { class: 'small muted' },
              `${x.backups} backups, ${mib(x.bytes)}`,
              x.damaged ? `, ${x.damaged} damaged` : '',
            ),
          ),
        ),
      ),
    ),
    h(
      'section',
      {},
      h('h2', {}, 'Telegram messages'),
      live.messages.telegram.length
        ? h(
            'ul',
            {},
            live.messages.telegram
              .slice(0, 4)
              .map((m) => h('li', { class: 'small' }, m.split('\n').slice(0, 2).join(' ').slice(0, 190))),
          )
        : h('p', { class: 'small muted' }, 'None yet. Try the exercise "The database is unreachable".'),
      h(
        'p',
        { class: 'small muted', style: 'margin:8px 0 0' },
        `${live.messages.mail.length} emails in the test mailbox`,
      ),
    ),
  );
}
const start = (b) => async () => {
  notice = '';
  picked = null;
  try {
    s = await call('POST', '/sessions', { branch: b });
    sessionStorage.setItem('lab', s.id);
  } catch (e) {
    notice = e.message;
  }
  render(true);
};
const leave = async () => {
  try {
    await call('DELETE', `/sessions/${s.id}`);
  } catch (e) {
    if (e.status === 409) {
      notice = e.message;
      return render(true);
    }
  }
  s = null;
  sessionStorage.removeItem('lab');
  render(true);
};
function render(force) {
  // The live panel refreshes on its own. Everything else is rebuilt only when it changed, so focus and clicks survive.
  const key = JSON.stringify([s, notice, lab]);
  const sideOnly = !force && key === shown;
  document
    .getElementById('session')
    .replaceChildren(
      ...(s
        ? [
            h(
              'span',
              {},
              `${s.branchName}, ${Math.max(0, Math.ceil((s.expiresAt - Date.now()) / 60000))} min left`,
            ),
            h('button', { onclick: leave, disabled: Boolean(s.busy) }, 'End session'),
          ]
        : []),
    );
  if (sideOnly) {
    app.querySelector('aside')?.replaceWith(side());
    return;
  }
  if (document.activeElement?.type === 'range' && !force) return;
  shown = key;
  const old = app.querySelector('pre.log');
  const stick = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 40;
  const top = old?.scrollTop ?? 0;
  if (!lab?.ready)
    return app.replaceChildren(
      h('h1', {}, 'The lab is starting'),
      h(
        'p',
        { class: 'muted' },
        lab?.failure ||
          'Three databases, two S3 servers and Walquor are being prepared. This takes about a minute.',
      ),
    );
  if (!s)
    return app.replaceChildren(
      h('h1', {}, 'Break a database. Get it back.'),
      h(
        'p',
        {},
        'A fictional clinic group keeps one PostgreSQL server per branch. Take a branch, back it up, cause a mistake and recover the exact moment before it. Every step below runs for real: nothing is pre-recorded.',
      ),
      notice && h('div', { class: 'fact bad' }, notice),
      h(
        'div',
        { class: 'layout' },
        h(
          'div',
          {},
          h(
            'div',
            { class: 'branches' },
            lab.branches.map((b) =>
              h(
                'button',
                { disabled: !b.free, onclick: start(b.key) },
                h('b', {}, b.name),
                h('span', { class: 'small muted' }, b.free ? 'Available' : 'In use'),
              ),
            ),
          ),
          h(
            'p',
            { class: 'small muted' },
            `A branch is yours for ${lab.sessionMinutes} minutes, then it returns to its original state. The data is synthetic. All parts run on one server: the two storages are independent of each other, but they are not two geographic sites, and times measured here say nothing about your hardware.`,
          ),
          lab.viewer &&
            h(
              'p',
              { class: 'small' },
              'You can also look around in the ',
              h('a', { href: lab.walquorUrl, target: '_blank', rel: 'noopener' }, 'Walquor console'),
              ' with ',
              h('code', {}, lab.viewer.email),
              ' and ',
              h('code', {}, lab.viewer.password),
              ' (read-only).',
            ),
        ),
        side(),
      ),
    );
  const log = h(
    'pre',
    { class: 'log', tabindex: 0, 'aria-label': 'Live log' },
    s.log.length
      ? s.log.map((l) =>
          h(
            'div',
            { class: l.level },
            h('time', {}, new Date(l.at).toLocaleTimeString('en-GB')),
            ' ',
            l.level === 'step' ? `── ${l.text} ──` : l.text,
          ),
        )
      : 'The log of every real operation appears here.',
  );
  app.replaceChildren(
    h(
      'div',
      { class: 'layout' },
      h(
        'div',
        {},
        (notice || s.error) &&
          h(
            'div',
            { class: 'fact bad', role: 'alert', style: 'margin:0 0 12px' },
            notice || `${s.error.message}`,
          ),
        stepList(),
        log,
        h('h2', { style: 'margin-top:30px' }, 'Failure exercises'),
        h('p', { class: 'small muted' }, 'Run them in any order. The last two use the backup from step 1.'),
        h(
          'div',
          { class: 'faults' },
          FAULTS.map(([k, title, text]) =>
            h(
              'div',
              {},
              h('h3', {}, title),
              h('p', { class: 'small muted' }, text),
              s.done[k] && h('div', { class: `fact ${s.done[k].ok ? 'good' : 'bad'}` }, s.done[k].summary),
              h(
                'div',
                { class: 'row' },
                h(
                  'button',
                  {
                    disabled: Boolean(s.busy) || (['corruption', 'verify'].includes(k) && !s.done.backup),
                    onclick: act(`faults/${k}`),
                  },
                  s.busy === k ? 'Working…' : s.done[k] ? 'Run again' : 'Start',
                ),
              ),
            ),
          ),
        ),
      ),
      side(),
    ),
  );
  const l = app.querySelector('pre.log');
  l.scrollTop = stick ? l.scrollHeight : top;
}
async function poll() {
  try {
    if (!lab?.ready || !s) lab = await call('GET', '/lab');
    const saved = s?.id ?? sessionStorage.getItem('lab');
    if (saved && lab.ready)
      s = await call('GET', `/sessions/${saved}`).catch((e) => {
        if (e.status !== 404) throw e;
        sessionStorage.removeItem('lab');
        if (s) notice = 'Your session has ended and the branch was reset.';
        return null;
      });
    if (lab.ready) live = await call('GET', '/live').catch(() => live);
  } catch {}
  render();
  setTimeout(poll, s?.busy ? 900 : 2500);
}
void poll();

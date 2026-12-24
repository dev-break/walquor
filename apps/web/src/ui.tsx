import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CircleDashed,
  Clock,
  Info,
  Loader2,
  PauseCircle,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  X,
  XCircle,
} from 'lucide-react';
import { type ComponentProps, type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { type ApiError, bytes } from './lib.tsx';

type Tone = 'good' | 'warn' | 'bad' | 'info' | '';
const TONE: Record<string, [Tone, any, string]> = {
  protected: ['good', ShieldCheck, 'Protected'],
  at_risk: ['warn', ShieldAlert, 'At risk'],
  unprotected: ['bad', ShieldOff, 'Unprotected'],
  paused: ['', PauseCircle, 'Paused'],
  decommissioned: ['', CircleDashed, 'Decommissioned'],
  verified: ['good', ShieldCheck, 'Verified'],
  unverified: ['', CircleDashed, 'Not verified'],
  failed: ['bad', XCircle, 'Failed'],
  available: ['good', Check, 'Available'],
  running: ['info', Loader2, 'Running'],
  writing: ['info', Loader2, 'Writing'],
  queued: ['', Clock, 'Queued'],
  succeeded: ['good', Check, 'Succeeded'],
  cancelled: ['', X, 'Cancelled'],
  deleting: ['warn', Clock, 'Deleting'],
  deleted: ['', X, 'Deleted'],
  retained: ['warn', ShieldAlert, 'Kept by lock'],
  corrupt: ['bad', XCircle, 'Damaged'],
  missing: ['bad', XCircle, 'Missing'],
  online: ['good', Check, 'Online'],
  unreachable: ['bad', XCircle, 'Unreachable'],
  unknown: ['', CircleDashed, 'Not checked'],
  healthy: ['good', Check, 'Healthy'],
  unavailable: ['bad', XCircle, 'Unavailable'],
  streaming: ['good', Check, 'Streaming'],
  starting: ['info', Clock, 'Starting'],
  stalled: ['warn', AlertTriangle, 'Stalled'],
  error: ['bad', XCircle, 'Error'],
  gap: ['bad', AlertTriangle, 'Gap'],
  stopped: ['', PauseCircle, 'Stopped'],
  open: ['bad', AlertTriangle, 'Open'],
  resolved: ['good', Check, 'Resolved'],
  critical: ['bad', AlertTriangle, 'Critical'],
  warning: ['warn', AlertTriangle, 'Warning'],
  info: ['info', Info, 'Info'],
  sent: ['good', Check, 'Sent'],
  pending: ['', Clock, 'Pending'],
  success: ['good', Check, 'Success'],
  failure: ['bad', XCircle, 'Failure'],
  denied: ['warn', ShieldAlert, 'Denied'],
  active: ['good', Check, 'Active'],
  retired: ['', CircleDashed, 'Retired'],
  offline: ['bad', XCircle, 'Offline'],
};
/** State is always icon plus word; colour only supports it. */
export function State({ s, label }: { s: string; label?: string }) {
  const [tone, Icon, text] = TONE[s] ?? ['', Info, s];
  return (
    <span className={`badge ${tone}`}>
      <Icon aria-hidden />
      {label ?? text}
    </span>
  );
}
export const Badge = ({ tone = '', children }: { tone?: Tone; children: ReactNode }) => (
  <span className={`badge ${tone}`}>{children}</span>
);
export const Button = ({
  kind = '',
  busy,
  children,
  className = '',
  ...p
}: ComponentProps<'button'> & { kind?: string; busy?: boolean }) => (
  <button type="button" {...p} className={`btn ${kind} ${className}`} disabled={p.disabled || busy}>
    {busy && <Loader2 aria-hidden />}
    {children}
  </button>
);
export const Note = ({
  kind = 'info',
  children,
}: {
  kind?: 'info' | 'warn' | 'bad' | 'good';
  children: ReactNode;
}) => {
  const Icon = { info: Info, warn: AlertTriangle, bad: XCircle, good: CheckCircle2 }[kind];
  return (
    <div className={`note ${kind}`} role={kind === 'bad' ? 'alert' : undefined}>
      <Icon aria-hidden />
      <div>{children}</div>
    </div>
  );
};
export const Head = ({
  title,
  sub,
  crumb,
  children,
}: {
  title: ReactNode;
  sub?: ReactNode;
  crumb?: ReactNode;
  children?: ReactNode;
}) => (
  <div className="head">
    <div className="grow">
      {crumb && <div className="crumb">{crumb}</div>}
      <h1>{title}</h1>
      {sub && <div className="sub">{sub}</div>}
    </div>
    <div className="row">{children}</div>
  </div>
);
export const Panel = ({
  title,
  actions,
  children,
  body,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  body?: boolean;
}) => (
  <section className="panel">
    {title && (
      <header>
        <h2>{title}</h2>
        {actions}
      </header>
    )}
    {body ? <div className="body">{children}</div> : children}
  </section>
);
export const Empty = ({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) => (
  <div className="empty">
    <h3>{title}</h3>
    {children && <p>{children}</p>}
    {action}
  </div>
);

/** Loading, error and empty handling in one place, so no view shows a blank area. */
export function Load<T>({
  q,
  children,
  empty,
}: {
  q: { data?: T; error: ApiError | null; isLoading: boolean; refetch: () => unknown };
  children: (d: T) => ReactNode;
  empty?: ReactNode;
}) {
  if (q.data === undefined) {
    if (q.error)
      return (
        <div style={{ padding: 14 }}>
          <Note kind="bad">
            <b>{q.error.message}</b>
            {q.error.hint && <div>{q.error.hint}</div>}
            <div style={{ marginTop: 6 }}>
              <Button className="sm" onClick={() => q.refetch()}>
                Try again
              </Button>
            </div>
          </Note>
        </div>
      );
    return (
      <div className="empty" aria-busy="true">
        <div className="bar indeterminate" style={{ maxWidth: 160, margin: '0 auto' }}>
          <i />
        </div>
        <span className="sr">Loading</span>
      </div>
    );
  }
  if (empty && Array.isArray(q.data) && !q.data.length) return <>{empty}</>;
  return <>{children(q.data)}</>;
}
export interface Col<T> {
  h: ReactNode;
  c: (r: T) => ReactNode;
  r?: boolean;
}
export function Table<T extends { id?: string }>({
  rows,
  cols,
  to,
  label,
}: {
  rows: T[];
  cols: Col<T>[];
  to?: (r: T) => string;
  label: string;
}) {
  const nav = useNavigate();
  return (
    <div className="scroll">
      <table aria-label={label}>
        <thead>
          <tr>
            {cols.map((c, i) => (
              <th key={i} className={c.r ? 'r' : ''} scope="col">
                {c.h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr
              key={r.id ?? i}
              className={to ? 'link' : ''}
              onClick={
                to ? (e) => !(e.target as HTMLElement).closest('a,button,input') && nav(to(r)) : undefined
              }
            >
              {cols.map((c, n) => (
                <td key={n} className={c.r ? 'r num' : ''}>
                  {c.c(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function Progress({ job }: { job: any }) {
  const p = job.progress ?? {};
  const known = p.total > 0;
  const pct = known ? Math.min(99, Math.round((p.done / p.total) * 100)) : 0;
  return (
    <div style={{ minWidth: 130 }}>
      <div
        className={`bar ${known ? '' : 'indeterminate'}`}
        role="progressbar"
        aria-valuenow={known ? pct : undefined}
        aria-label={job.stage || 'Running'}
      >
        <i style={known ? { width: `${pct}%` } : undefined} />
      </div>
      <div className="small faint num">
        {job.stage || 'starting'}
        {known ? ` · ${bytes(p.done)} of ${bytes(p.total)}` : p.done ? ` · ${bytes(p.done)}` : ''}
      </div>
    </div>
  );
}
export function Dialog({
  title,
  onClose,
  onSubmit,
  children,
  submit = 'Save',
  busy,
  danger,
  disabled,
}: {
  title: string;
  onClose: () => void;
  onSubmit?: (f: FormData) => void;
  children: ReactNode;
  submit?: string;
  busy?: boolean;
  danger?: boolean;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    // Otherwise the browser would choose the close button.
    d.querySelector<HTMLElement>('.content :is(input, select, textarea):enabled')?.focus();
  }, []);
  const send = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    onSubmit?.(new FormData(e.currentTarget));
  };
  return (
    <dialog ref={ref} onClose={onClose} aria-label={title}>
      <form onSubmit={send}>
        <header>
          <h2>{title}</h2>
          <Button kind="ghost" className="sm" onClick={onClose} aria-label="Close">
            <X />
          </Button>
        </header>
        <div className="content">{children}</div>
        <footer>
          <Button onClick={onClose}>{onSubmit ? 'Cancel' : 'Close'}</Button>
          {onSubmit && (
            <Button
              type="submit"
              kind={danger ? 'primary danger' : 'primary'}
              busy={busy}
              disabled={disabled}
            >
              {submit}
            </Button>
          )}
        </footer>
      </form>
    </dialog>
  );
}
export const Field = ({
  label,
  hint,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
}) => (
  // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed as children
  <label className="field">
    <span>{label}</span>
    {children}
    {hint && <span className="hint">{hint}</span>}
  </label>
);
export const Check1 = ({
  label,
  hint,
  ...p
}: ComponentProps<'input'> & { label: ReactNode; hint?: ReactNode }) => (
  <label className="check">
    <input type="checkbox" {...p} />
    <span>
      {label}
      {hint && (
        <span className="small faint" style={{ display: 'block' }}>
          {hint}
        </span>
      )}
    </span>
  </label>
);
export const Choice = ({
  title,
  hint,
  ...p
}: ComponentProps<'input'> & { title: string; hint: ReactNode }) => (
  <label className="choice">
    <input type="radio" {...p} />
    <span>
      <b>{title}</b>
      <span className="small muted">{hint}</span>
    </span>
  </label>
);
export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [ok, set] = useState(false);
  return (
    <Button
      className="sm"
      onClick={() =>
        navigator.clipboard.writeText(text).then(() => {
          set(true);
          setTimeout(() => set(false), 1500);
        })
      }
    >
      {ok ? 'Copied' : label}
    </Button>
  );
}
export const Confirm = ({
  title,
  word,
  children,
  onClose,
  onConfirm,
  busy,
  submit,
}: {
  title: string;
  word: string;
  children: ReactNode;
  onClose: () => void;
  onConfirm: () => void;
  busy?: boolean;
  submit: string;
}) => {
  const [v, set] = useState('');
  return (
    <Dialog
      title={title}
      onClose={onClose}
      onSubmit={onConfirm}
      submit={submit}
      danger
      busy={busy}
      disabled={v !== word}
    >
      {children}
      <Field
        label={
          <>
            Type <code>{word}</code> to confirm
          </>
        }
      >
        <input value={v} onChange={(e) => set(e.target.value)} autoComplete="off" />
      </Field>
    </Dialog>
  );
};

import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router';
import { type ApiError, request } from '../lib.tsx';
import { Button, Field, Note } from '../ui.tsx';

const LogoBox = () => (
  <svg
    viewBox="0 0 1108 298"
    height="40"
    role="img"
    aria-label="Walquor"
    style={{ color: 'var(--text)', alignSelf: 'flex-start', marginBottom: 6 }}
  >
    <use href="/logo.svg#logo" />
  </svg>
);
const useStatus = () =>
  useQuery<any, ApiError>({ queryKey: ['status'], queryFn: () => request('GET', '/status') });

export function Login() {
  const s = useStatus();
  const [p] = useSearchParams();
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  if (s.data?.setupRequired) return <Navigate to="/setup" replace />;
  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setErr(null);
    try {
      await request('POST', '/login', { email: f.get('email'), password: f.get('password') });
      const next = p.get('next') ?? '/';
      location.href = /^\/(?![/\\])/.test(next) ? next : '/';
    } catch (x) {
      setErr(x as ApiError);
      setBusy(false);
    }
  };
  return (
    <div className="auth">
      <form onSubmit={send}>
        <LogoBox />
        <h1>Sign in</h1>
        {(err ?? s.error) && <Note kind="bad">{(err ?? s.error)!.message}</Note>}
        <Field label="Email">
          <input name="email" type="email" autoComplete="username" required autoFocus />
        </Field>
        <Field label="Password">
          <input name="password" type="password" autoComplete="current-password" required />
        </Field>
        <Button type="submit" kind="primary" busy={busy}>
          Sign in
        </Button>
        {s.data?.sso && (
          <a className="btn" href="/api/v1/sso/start">
            Continue with single sign-on
          </a>
        )}
      </form>
    </div>
  );
}
export function Setup() {
  const s = useStatus();
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  if (s.data && !s.data.setupRequired && !busy) return <Navigate to="/login" replace />;
  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await request('POST', '/setup', Object.fromEntries(new FormData(e.currentTarget)));
      location.href = `/${r.organization.slug}`;
    } catch (x) {
      setErr(x as ApiError);
      setBusy(false);
    }
  };
  return (
    <div className="auth">
      <form onSubmit={send}>
        <LogoBox />
        <div>
          <h1>Set up Walquor</h1>
          <p className="muted">Create the first administrator of this installation.</p>
        </div>
        {err && (
          <Note kind="bad">
            {err.message}
            {err.hint && <div className="small">{err.hint}</div>}
          </Note>
        )}
        <Field label="Setup token" hint="Printed in the server log on the first start">
          <input name="token" required autoFocus autoComplete="off" />
        </Field>
        <Field label="Organization">
          <input name="organization" required placeholder="Acme" />
        </Field>
        <Field label="Email">
          <input name="email" type="email" required autoComplete="username" />
        </Field>
        <Field label="Password" hint="At least 12 characters">
          <input name="password" type="password" minLength={12} required autoComplete="new-password" />
        </Field>
        <Button type="submit" kind="primary" busy={busy}>
          Create administrator
        </Button>
      </form>
    </div>
  );
}

/** The token is in the fragment, so it never reaches a server log or a referrer. */
export function Invite() {
  const [token] = useState(() => location.hash.slice(1));
  const info = useQuery<any, ApiError>({
    queryKey: ['invitation'],
    queryFn: () => request('POST', '/invitations/open', { token }),
    refetchInterval: false,
    retry: false,
  });
  const me = useQuery<any, ApiError>({
    queryKey: ['me'],
    queryFn: () => request('GET', '/me'),
    retry: false,
  });
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async (path: string, body: object) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await request('POST', `/invitations/${path}`, { token, ...body });
      location.href = `/${r.organization}`;
    } catch (x) {
      setErr(x as ApiError);
      setBusy(false);
    }
  };
  const i = info.data;
  const signedIn = me.data?.user?.email === i?.email;
  return (
    <div className="auth">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void (i.accountExists
            ? go('join', {})
            : go('accept', { name: f.get('name'), password: f.get('password') }));
        }}
      >
        <LogoBox />
        {info.error && <Note kind="bad">{info.error.message}. Ask for a new one.</Note>}
        {err && <Note kind="bad">{err.message}</Note>}
        {i && (
          <>
            <div>
              <h1>Join {i.organization}</h1>
              <p className="muted">
                You are invited as {i.role} with the address {i.email}.
              </p>
            </div>
            {!i.accountExists ? (
              <>
                <input type="text" name="u" value={i.email} readOnly hidden autoComplete="username" />
                <Field label="Your name">
                  <input name="name" autoComplete="name" autoFocus />
                </Field>
                <Field label="Choose a password" hint="At least 12 characters">
                  <input
                    name="password"
                    type="password"
                    minLength={12}
                    required
                    autoComplete="new-password"
                  />
                </Field>
                <Button type="submit" kind="primary" busy={busy}>
                  Create account and join
                </Button>
              </>
            ) : signedIn ? (
              <Button type="submit" kind="primary" busy={busy}>
                Join
              </Button>
            ) : (
              <Note kind="info">
                You already have an account. <a href="/login">Sign in</a> as {i.email}, then open this link
                again.
              </Note>
            )}
          </>
        )}
      </form>
    </div>
  );
}

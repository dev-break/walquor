import * as oidc from 'openid-client';
import { z } from 'zod';
import { audit, SYSTEM } from '../../control/audit.ts';
import { createOrganization } from '../../control/orgs.ts';
import type { Services } from '../../control/services.ts';
import { hashPassword, hashToken, safeEqual, verifyPassword } from '../../crypto/secrets.ts';
import type { Tx } from '../../db/pool.ts';
import { AppError, conflict, forbidden, notFound } from '../../lib/errors.ts';
import { log } from '../../lib/log.ts';
import { randomToken } from '../../lib/util.ts';
import { VERSION } from '../../version.ts';
import type { Define } from '../app.ts';
import { actorOf, permissionsOf, ROLES, type Role, roleIn, SESSION_COOKIE } from '../principal.ts';

export const Password = z.string().min(12, 'Use at least 12 characters').max(200);
const Email = z
  .email()
  .max(200)
  .transform((s) => s.toLowerCase());
const SESSION_HOURS = 24 * 7;
const org = z.object({ org: z.string() });
const orgId = z.object({ org: z.string(), id: z.uuid() });

/** On an empty installation only someone who can read the server's log (or environment) may create the first administrator. */
export async function prepareSetup(s: Services) {
  if ((await s.db.one('select count(*)::int as n from users'))!.n > 0) return;
  if (s.config.setupToken) return;
  const token = randomToken('setup', 18);
  await s.db.query(
    "insert into settings(key, value) values ('setup_token', to_jsonb($1::text)) on conflict (key) do update set value = excluded.value",
    [hashToken(token)],
  );
  process.stdout.write(
    `\n  Walquor is not set up yet.\n  Open ${s.config.publicUrl}/setup and enter this one-time setup token:\n\n      ${token}\n\n`,
  );
}

export function authRoutes(define: Define, s: Services) {
  const { db } = s;
  void prepareSetup(s).catch((e) => log.error({ err: e.message }, 'Cannot prepare the setup token'));
  const secure = s.config.publicUrl.startsWith('https://');
  const cookie = { path: '/', httpOnly: true, sameSite: 'strict' as const, secure };
  async function openSession(
    tx: Tx,
    req: any,
    reply: any,
    user: { id: string; email: string; shared?: boolean },
    how: string,
  ) {
    const token = randomToken('wqs');
    await tx.query(
      'insert into sessions(token_hash, user_id, expires_at, ip, user_agent) values ($1,$2, now() + make_interval(hours => $3), $4, $5)',
      [
        hashToken(token),
        user.id,
        SESSION_HOURS,
        // Visitors of a shared demo account must not learn each other's addresses.
        user.shared ? '' : req.ip,
        user.shared ? '' : String(req.headers['user-agent'] ?? '').slice(0, 300),
      ],
    );
    await tx.query('update users set last_login_at = now() where id = $1', [user.id]);
    await audit(
      tx,
      { type: 'user', id: user.id, name: user.email, ip: user.shared ? '' : req.ip, requestId: req.id },
      {
        orgId: null,
        action: 'auth.login',
        resourceType: 'user',
        resourceId: user.id,
        detail: { method: how },
      },
    );
    reply.setCookie(SESSION_COOKIE, token, { ...cookie, maxAge: SESSION_HOURS * 3600 });
  }

  define({
    method: 'GET',
    url: '/api/v1/status',
    tag: 'System',
    summary: 'Installation status',
    access: 'public',
    handler: async () => ({
      version: VERSION,
      setupRequired: (await db.one('select count(*)::int as n from users'))!.n === 0,
      sso: Boolean(s.config.oidc),
    }),
  });
  define({
    method: 'POST',
    url: '/api/v1/setup',
    tag: 'System',
    summary: 'Create the first administrator',
    access: 'public',
    rate: 10,
    body: z.object({
      token: z.string().max(200),
      email: Email,
      name: z.string().max(100).default(''),
      password: Password,
      organization: z.string().min(1).max(100),
    }),
    handler: async (req, reply) => {
      const b = req.body;
      const hash = await hashPassword(b.password);
      return db.tx(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended('walquor:setup', 0))");
        if ((await tx.query('select 1 from users limit 1')).rowCount)
          throw conflict('already_set_up', 'This installation already has an administrator');
        const stored = (await tx.query("select value #>> '{}' as v from settings where key = 'setup_token'"))
          .rows[0]?.v;
        const ok = s.config.setupToken
          ? safeEqual(b.token, s.config.setupToken)
          : stored && safeEqual(hashToken(b.token), stored);
        if (!ok)
          throw new AppError(
            'invalid_setup_token',
            'The setup token is not correct',
            403,
            'It is printed in the server log at startup.',
          );
        const u = (
          await tx.query(
            'insert into users(email, name, password_hash, is_superadmin) values ($1,$2,$3,true) returning id, email',
            [b.email, b.name, hash],
          )
        ).rows[0];
        const o = await createOrganization(s, tx, b.organization);
        await tx.query("insert into memberships(user_id, org_id, role) values ($1,$2,'owner')", [u.id, o.id]);
        await tx.query("delete from settings where key = 'setup_token'");
        await audit(
          tx,
          { ...SYSTEM, ip: req.ip, requestId: req.id },
          {
            orgId: o.id,
            action: 'system.setup',
            resourceType: 'user',
            resourceId: u.id,
            resourceName: u.email,
          },
        );
        await openSession(tx, req, reply, u, 'setup');
        return { organization: o };
      });
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/login',
    tag: 'Session',
    summary: 'Sign in with email and password',
    access: 'public',
    rate: 30,
    body: z.object({ email: Email, password: z.string().max(200) }),
    handler: async (req, reply) => {
      const keys = [`ip:${req.ip}`, `email:${req.body.email}`];
      // Counted in the database: the limit holds across all server instances.
      const n = (await db.one(
        "select count(*) filter (where key = $1)::int as ip, count(*) filter (where key = $2)::int as email from login_attempts where key = any($3) and at > now() - interval '15 minutes'",
        [keys[0], keys[1], keys],
      ))!;
      const u = await db.one('select * from users where lower(email) = $1', [req.body.email]);
      // A shared account cannot be locked for everyone by one visitor.
      if (n.ip >= 30 || (n.email >= 10 && !u?.shared))
        throw new AppError('too_many_attempts', 'Too many failed attempts. Try again in 15 minutes', 429);
      if (!(await verifyPassword(req.body.password, u && !u.disabled ? u.password_hash : null))) {
        await db.query('insert into login_attempts(key) values ($1),($2)', keys);
        await audit(
          db,
          { type: 'user', id: u?.id ?? '', name: req.body.email, ip: req.ip, requestId: req.id },
          { orgId: null, action: 'auth.login', result: 'failure' },
        );
        throw new AppError('invalid_credentials', 'Email or password is not correct', 401);
      }
      await db.query('delete from login_attempts where key = $1', [keys[1]]);
      await db.tx((tx) => openSession(tx, req, reply, u as any, 'password'));
      return { ok: true };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/logout',
    tag: 'Session',
    summary: 'End the current session',
    access: 'user',
    handler: async (req, reply) => {
      if (req.principal!.sessionId)
        await db.query('delete from sessions where id = $1', [req.principal!.sessionId]);
      reply.clearCookie(SESSION_COOKIE, cookie);
      return { ok: true };
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/me',
    tag: 'Session',
    summary: 'Current user, organizations and permissions',
    access: 'user',
    handler: async (req) => {
      const p = req.principal!;
      const orgs = await db.all(
        p.superadmin
          ? 'select id, name, slug from organizations order by name'
          : 'select id, name, slug from organizations where id = any($1) order by name',
        p.superadmin ? [] : [[...p.roles.keys()]],
      );
      const u =
        p.type === 'user'
          ? await db.one(
              'select id, email, name, is_superadmin as superadmin, password_hash is not null as "hasPassword" from users where id = $1',
              [p.id],
            )
          : { id: p.id, name: p.name };
      return {
        type: p.type,
        user: u,
        organizations: orgs.map((o) => ({
          ...o,
          role: roleIn(p, o.id),
          permissions: permissionsOf(roleIn(p, o.id)!),
        })),
      };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/me/password',
    tag: 'Session',
    summary: 'Change your password and end your other sessions',
    access: 'user',
    rate: 10,
    body: z.object({ current: z.string().max(200), next: Password }),
    handler: async (req) => {
      if (req.principal!.shared) throw forbidden('The password of a shared account cannot be changed');
      const p = req.principal!;
      const u =
        p.type === 'user' ? await db.one('select password_hash from users where id = $1', [p.id]) : null;
      if (!u || !(await verifyPassword(req.body.current, u.password_hash)))
        throw new AppError('invalid_credentials', 'The current password is not correct', 401);
      await db.query('update users set password_hash = $2 where id = $1', [
        p.id,
        await hashPassword(req.body.next),
      ]);
      await db.query('delete from sessions where user_id = $1 and id <> $2', [p.id, p.sessionId]);
      await audit(db, actorOf(req), {
        orgId: null,
        action: 'user.password',
        resourceType: 'user',
        resourceId: p.id,
      });
      return { ok: true };
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/me/sessions',
    tag: 'Session',
    summary: 'Your active sessions',
    access: 'user',
    handler: async (req) =>
      db.all(
        `select id, created_at, last_seen_at, expires_at, ip, user_agent, id = $2 as current from sessions where user_id = $1 and expires_at > now() ${req.principal!.shared ? 'and id = $2' : ''} order by last_seen_at desc`,
        [req.principal!.id, req.principal!.sessionId ?? null],
      ),
  });
  define({
    method: 'DELETE',
    url: '/api/v1/me/sessions/:id',
    tag: 'Session',
    summary: 'End one of your sessions',
    access: 'user',
    params: z.object({ id: z.uuid() }),
    handler: async (req) => {
      if (req.principal!.shared && req.params.id !== req.principal!.sessionId) throw notFound('Session');
      await db.query('delete from sessions where id = $1 and user_id = $2', [
        req.params.id,
        req.principal!.id,
      ]);
      await audit(db, actorOf(req), {
        orgId: null,
        action: 'session.revoke',
        resourceType: 'session',
        resourceId: req.params.id,
      });
      return { ok: true };
    },
  });

  // ── Single sign-on ────────────────────────────────────────────────────────────
  if (s.config.oidc) {
    const cfg = s.config.oidc;
    let client: Promise<oidc.Configuration> | null = null;
    const discover = () =>
      (client ??= oidc
        .discovery(
          new URL(cfg.issuer),
          cfg.clientId,
          cfg.clientSecret,
          undefined,
          cfg.issuer.startsWith('http://') ? { execute: [oidc.allowInsecureRequests] } : undefined,
        )
        .catch((e) => ((client = null), Promise.reject(e))));
    const redirect = `${s.config.publicUrl}/api/v1/sso/callback`;
    define({
      method: 'GET',
      url: '/api/v1/sso/start',
      tag: 'Session',
      summary: 'Start single sign-on',
      access: 'public',
      rate: 30,
      handler: async (_req, reply) => {
        const verifier = oidc.randomPKCECodeVerifier();
        const state = oidc.randomState();
        const nonce = oidc.randomNonce();
        reply.setCookie('walquor_sso', s.box.sealJson({ verifier, state, nonce }, 'sso'), {
          ...cookie,
          sameSite: 'lax',
          path: '/api/v1/sso',
          maxAge: 600,
        });
        return reply.redirect(
          oidc.buildAuthorizationUrl(await discover(), {
            redirect_uri: redirect,
            scope: 'openid email profile',
            code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
            code_challenge_method: 'S256',
            state,
            nonce,
          }).href,
        );
      },
    });
    define({
      method: 'GET',
      url: '/api/v1/sso/callback',
      tag: 'Session',
      summary: 'Finish single sign-on',
      access: 'public',
      rate: 30,
      handler: async (req, reply) => {
        const raw = (req as any).cookies?.walquor_sso;
        if (!raw) throw new AppError('sso_expired', 'The sign-in attempt expired. Start again', 400);
        const st = s.box.openJson<{ verifier: string; state: string; nonce: string }>(raw, 'sso');
        const tokens = await oidc
          .authorizationCodeGrant(await discover(), new URL(`${s.config.publicUrl}${req.url}`), {
            pkceCodeVerifier: st.verifier,
            expectedState: st.state,
            expectedNonce: st.nonce,
          })
          .catch((e) => {
            throw new AppError('sso_failed', `Sign-in was not accepted: ${e.message}`, 401);
          });
        const claims = tokens.claims()!;
        const email = String(claims.email ?? '').toLowerCase();
        const subject = `${claims.iss}#${claims.sub}`;
        await db.tx(async (tx) => {
          let u = (await tx.query('select * from users where oidc_subject = $1', [subject])).rows[0];
          if (!u) {
            // Linking by address is safe only when the identity provider vouches for it.
            if (!email || claims.email_verified !== true)
              throw forbidden('The identity provider did not confirm your email address');
            u = (
              await tx.query(
                'update users set oidc_subject = $2, password_hash = null where lower(email) = $1 and oidc_subject is null returning *',
                [email, subject],
              )
            ).rows[0];
            // Whoever created the account before its address was confirmed loses access with this moment.
            if (u) await tx.query('delete from sessions where user_id = $1', [u.id]);
            if (!u) {
              if (cfg.defaultRole === 'none')
                throw forbidden('No account exists for this address. Ask an administrator to invite you');
              u = (
                await tx.query('insert into users(email, name, oidc_subject) values ($1,$2,$3) returning *', [
                  email,
                  String(claims.name ?? ''),
                  subject,
                ])
              ).rows[0];
              const first = (await tx.query('select id from organizations order by created_at limit 1'))
                .rows[0];
              await tx.query('insert into memberships(user_id, org_id, role) values ($1,$2,$3)', [
                u.id,
                first.id,
                cfg.defaultRole,
              ]);
            }
          }
          if (u.disabled) throw forbidden('This account is disabled');
          await openSession(tx, req, reply, u, 'sso');
        });
        reply.clearCookie('walquor_sso', { path: '/api/v1/sso' });
        return reply.redirect(`${s.config.publicUrl}/`);
      },
    });
  }

  // ── Organizations, members, tokens ───────────────────────────────────────────
  define({
    method: 'POST',
    url: '/api/v1/orgs',
    tag: 'Organizations',
    summary: 'Create an organization',
    access: 'superadmin',
    body: z.object({ name: z.string().min(1).max(100) }),
    handler: async (req) =>
      db.tx(async (tx) => {
        const o = await createOrganization(s, tx, req.body.name);
        await tx.query("insert into memberships(user_id, org_id, role) values ($1,$2,'owner')", [
          req.principal!.id,
          o.id,
        ]);
        await audit(tx, actorOf(req), {
          orgId: o.id,
          action: 'org.create',
          resourceType: 'organization',
          resourceId: o.id,
          resourceName: o.name,
        });
        return o;
      }),
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/members',
    tag: 'Organizations',
    summary: 'List members',
    access: 'member:manage',
    params: org,
    handler: async (req) =>
      db.all(
        'select u.id, u.email, u.name, u.disabled, u.last_login_at, m.role, (select count(*)::int from sessions x where x.user_id = u.id and x.expires_at > now()) as sessions from memberships m join users u on u.id = m.user_id where m.org_id = $1 order by u.email',
        [req.org.id],
      ),
  });
  const assertRole = (req: any, role: Role) => {
    if (ROLES.indexOf(role) > ROLES.indexOf(req.org.role))
      throw forbidden('You cannot grant a role above your own');
  };
  const lastOwner = async (tx: Tx, orgIdValue: string, userId: string) => {
    if (
      !(
        await tx.query(
          "select 1 from memberships where org_id = $1 and role = 'owner' and user_id <> $2 limit 1",
          [orgIdValue, userId],
        )
      ).rowCount
    )
      throw conflict('last_owner', 'An organization needs at least one owner');
  };
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/invitations',
    tag: 'Organizations',
    summary: 'List open invitations',
    access: 'member:manage',
    params: org,
    handler: async (req) =>
      db.all(
        'select id, email, role, invited_by, created_at, expires_at from invitations where org_id = $1 and expires_at > now() order by created_at desc',
        [req.org.id],
      ),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/invitations',
    tag: 'Organizations',
    summary: 'Invite a person. The link is returned once; give it only to that person',
    access: 'member:manage',
    params: org,
    body: z.object({ email: Email, role: z.enum(ROLES), shared: z.boolean().default(false) }),
    handler: async (req) => {
      assertRole(req, req.body.role);
      if (req.body.shared && (!req.principal!.superadmin || req.body.role !== 'viewer'))
        throw forbidden('Only an installation administrator can create a shared account, and only as viewer');
      const token = randomToken('wqi');
      return db.tx(async (tx) => {
        const member = await tx.query(
          'select 1 from memberships m join users u on u.id = m.user_id where m.org_id = $1 and lower(u.email) = $2',
          [req.org.id, req.body.email],
        );
        if (member.rowCount) throw conflict('already_member', 'This person is already a member');
        await tx.query('delete from invitations where org_id = $1 and email = $2', [
          req.org.id,
          req.body.email,
        ]);
        const r = await tx.query(
          "insert into invitations(org_id, email, role, shared, token_hash, invited_by, expires_at) values ($1,$2,$3,$4,$5,$6, now() + interval '7 days') returning id, expires_at",
          [req.org.id, req.body.email, req.body.role, req.body.shared, hashToken(token), req.principal!.name],
        );
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'member.invite',
          resourceType: 'invitation',
          resourceId: r.rows[0].id,
          resourceName: req.body.email,
          detail: { role: req.body.role },
        });
        return { ...r.rows[0], token, url: `${s.config.publicUrl}/invite#${token}` };
      });
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/invitations/:id',
    tag: 'Organizations',
    summary: 'Withdraw an invitation',
    access: 'member:manage',
    params: orgId,
    handler: async (req) => {
      const r = await db.one('delete from invitations where id = $1 and org_id = $2 returning email', [
        req.params.id,
        req.org.id,
      ]);
      if (!r) throw notFound('Invitation');
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'member.uninvite',
        resourceType: 'invitation',
        resourceId: req.params.id,
        resourceName: r.email,
      });
      return { ok: true };
    },
  });
  const findInvitation = async (q: { query: Tx['query'] }, token: string) => {
    const i = (
      await q.query(
        `select i.*, o.name as org, o.slug, u.id as user_id from invitations i join organizations o on o.id = i.org_id left join users u on lower(u.email) = i.email
         where i.token_hash = $1 and i.expires_at > now()`,
        [hashToken(token)],
      )
    ).rows[0];
    if (!i) throw new AppError('invalid_invitation', 'This invitation is not valid any more', 404);
    return i;
  };
  const Token = z.string().max(200);
  define({
    method: 'POST',
    url: '/api/v1/invitations/open',
    tag: 'Session',
    summary: 'Show what an invitation is for',
    access: 'public',
    rate: 20,
    body: z.object({ token: Token }),
    handler: async (req) => {
      const i = await findInvitation(db.pool, req.body.token);
      return { email: i.email, organization: i.org, role: i.role, accountExists: i.user_id !== null };
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/invitations/accept',
    tag: 'Session',
    summary: 'Accept as a new person by choosing a password',
    access: 'public',
    rate: 10,
    body: z.object({ token: Token, name: z.string().max(100).default(''), password: Password }),
    handler: async (req, reply) => {
      const hash = await hashPassword(req.body.password);
      return db.tx(async (tx) => {
        const i = await findInvitation(tx as any, req.body.token);
        if (i.user_id)
          throw conflict('account_exists', 'An account with this address exists. Sign in with it to accept');
        const u = (
          await tx.query(
            'insert into users(email, name, password_hash, shared) values ($1,$2,$3,$4) returning id, email',
            [i.email, req.body.name, hash, i.shared],
          )
        ).rows[0];
        await join(tx, req, i, u);
        await openSession(tx, req, reply, { ...u, shared: i.shared }, 'invitation');
        return { organization: i.slug };
      });
    },
  });
  define({
    method: 'POST',
    url: '/api/v1/invitations/join',
    tag: 'Session',
    summary: 'Accept with the account you are signed in with',
    access: 'user',
    rate: 10,
    body: z.object({ token: Token }),
    handler: async (req) =>
      db.tx(async (tx) => {
        const i = await findInvitation(tx as any, req.body.token);
        if (req.principal!.type !== 'user' || i.user_id !== req.principal!.id)
          throw forbidden(`This invitation is for ${i.email}. Sign in with that account`);
        await join(tx, req, i, { id: req.principal!.id, email: i.email });
        return { organization: i.slug };
      }),
  });
  async function join(tx: Tx, req: any, i: any, u: { id: string; email: string }) {
    await tx.query(
      'insert into memberships(user_id, org_id, role) values ($1,$2,$3) on conflict do nothing',
      [u.id, i.org_id, i.role],
    );
    await tx.query('delete from invitations where id = $1', [i.id]);
    await audit(
      tx,
      { type: 'user', id: u.id, name: u.email, ip: i.shared ? '' : req.ip, requestId: req.id },
      {
        orgId: i.org_id,
        action: 'member.join',
        resourceType: 'user',
        resourceId: u.id,
        resourceName: u.email,
        detail: { role: i.role },
      },
    );
  }
  define({
    method: 'PATCH',
    url: '/api/v1/orgs/:org/members/:id',
    tag: 'Organizations',
    summary: 'Change a role',
    access: 'member:manage',
    params: orgId,
    body: z.object({ role: z.enum(ROLES) }),
    handler: async (req) => {
      assertRole(req, req.body.role);
      return db.tx(async (tx) => {
        const m = (
          await tx.query('select role from memberships where org_id = $1 and user_id = $2 for update', [
            req.org.id,
            req.params.id,
          ])
        ).rows[0];
        if (!m) throw notFound('Member');
        assertRole(req, m.role);
        if (m.role === 'owner' && req.body.role !== 'owner') await lastOwner(tx, req.org.id, req.params.id);
        await tx.query('update memberships set role = $3 where org_id = $1 and user_id = $2', [
          req.org.id,
          req.params.id,
          req.body.role,
        ]);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'member.role',
          resourceType: 'user',
          resourceId: req.params.id,
          detail: { from: m.role, to: req.body.role },
        });
        return { ok: true };
      });
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/members/:id',
    tag: 'Organizations',
    summary: 'Remove a member',
    access: 'member:manage',
    params: orgId,
    handler: async (req) =>
      db.tx(async (tx) => {
        const m = (
          await tx.query('select role from memberships where org_id = $1 and user_id = $2 for update', [
            req.org.id,
            req.params.id,
          ])
        ).rows[0];
        if (!m) throw notFound('Member');
        assertRole(req, m.role);
        if (m.role === 'owner') await lastOwner(tx, req.org.id, req.params.id);
        await tx.query('delete from memberships where org_id = $1 and user_id = $2', [
          req.org.id,
          req.params.id,
        ]);
        await audit(tx, actorOf(req), {
          orgId: req.org.id,
          action: 'member.remove',
          resourceType: 'user',
          resourceId: req.params.id,
        });
        return { ok: true };
      }),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/members/:id/sign-out',
    tag: 'Organizations',
    summary: 'End all sessions of a member',
    access: 'member:manage',
    params: orgId,
    handler: async (req) => {
      const m = await db.one('select role from memberships where org_id = $1 and user_id = $2', [
        req.org.id,
        req.params.id,
      ]);
      if (!m) throw notFound('Member');
      assertRole(req, m.role);
      const r = await db.query('delete from sessions where user_id = $1', [req.params.id]);
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'member.sign_out',
        resourceType: 'user',
        resourceId: req.params.id,
        detail: { sessions: r.rowCount },
      });
      return { ended: r.rowCount };
    },
  });
  define({
    method: 'GET',
    url: '/api/v1/orgs/:org/tokens',
    tag: 'Organizations',
    summary: 'List API tokens',
    access: 'token:manage',
    params: org,
    handler: async (req) =>
      db.all(
        'select t.id, t.name, t.prefix, t.role, t.created_at, t.expires_at, t.last_used_at, t.revoked_at, u.email as created_by from api_tokens t left join users u on u.id = t.created_by where org_id = $1 order by t.created_at desc',
        [req.org.id],
      ),
  });
  define({
    method: 'POST',
    url: '/api/v1/orgs/:org/tokens',
    tag: 'Organizations',
    summary: 'Create an API token. The secret is returned once',
    access: 'token:manage',
    params: org,
    body: z.object({
      name: z.string().min(1).max(100),
      role: z.enum(['viewer', 'operator', 'admin']),
      expiresInDays: z.number().int().min(1).max(3650).nullable().default(90),
    }),
    handler: async (req) => {
      assertRole(req, req.body.role);
      const token = randomToken('wqt');
      const t = await db.one(
        `insert into api_tokens(org_id, name, prefix, token_hash, role, created_by, expires_at) values ($1,$2,$3,$4,$5,$6, now() + make_interval(days => $7)) returning id, name, prefix, role, expires_at`,
        [
          req.org.id,
          req.body.name,
          token.slice(0, 10),
          hashToken(token),
          req.body.role,
          req.principal!.type === 'user' ? req.principal!.id : null,
          req.body.expiresInDays,
        ],
      );
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'token.create',
        resourceType: 'token',
        resourceId: t!.id,
        resourceName: req.body.name,
        detail: { role: req.body.role },
      });
      return { ...t, token };
    },
  });
  define({
    method: 'DELETE',
    url: '/api/v1/orgs/:org/tokens/:id',
    tag: 'Organizations',
    summary: 'Revoke an API token',
    access: 'token:manage',
    params: orgId,
    handler: async (req) => {
      const r = await db.one(
        'update api_tokens set revoked_at = now() where id = $1 and org_id = $2 and revoked_at is null returning name',
        [req.params.id, req.org.id],
      );
      if (!r) throw notFound('Token');
      await audit(db, actorOf(req), {
        orgId: req.org.id,
        action: 'token.revoke',
        resourceType: 'token',
        resourceId: req.params.id,
        resourceName: r.name,
      });
      return { ok: true };
    },
  });
}

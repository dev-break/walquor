import type { FastifyRequest } from 'fastify';
import type { Actor } from '../control/audit.ts';
import { audit } from '../control/audit.ts';
import type { Services } from '../control/services.ts';
import { hashToken } from '../crypto/secrets.ts';
import { AppError, forbidden, notFound } from '../lib/errors.ts';

export const ROLES = ['viewer', 'operator', 'admin', 'owner'] as const;
export type Role = (typeof ROLES)[number];

/** Permissions are cumulative: every role includes those of the roles before it. */
const BY_ROLE: Record<Role, string[]> = {
  viewer: ['read'],
  operator: ['backup:run', 'verify:run', 'restore:run', 'job:cancel', 'alert:manage'],
  admin: [
    'instance:manage',
    'policy:manage',
    'storage:manage',
    'worker:manage',
    'channel:manage',
    'member:manage',
    'token:manage',
    'audit:read',
    'backup:download',
    'backup:delete',
    'restore:write',
    'export',
  ],
  owner: ['key:manage', 'org:manage'],
};
export type Permission =
  | 'read'
  | 'backup:run'
  | 'verify:run'
  | 'restore:run'
  | 'job:cancel'
  | 'alert:manage'
  | 'instance:manage'
  | 'policy:manage'
  | 'storage:manage'
  | 'worker:manage'
  | 'channel:manage'
  | 'member:manage'
  | 'token:manage'
  | 'audit:read'
  | 'backup:download'
  | 'backup:delete'
  | 'restore:write'
  | 'export'
  | 'key:manage'
  | 'org:manage';
export const permissionsOf = (role: Role): string[] =>
  ROLES.slice(0, ROLES.indexOf(role) + 1).flatMap((r) => BY_ROLE[r]);

export interface Principal {
  type: 'user' | 'token';
  id: string;
  name: string;
  superadmin: boolean;
  shared?: boolean;
  sessionId?: string;
  roles: Map<string, Role>;
}
export const SESSION_COOKIE = 'walquor_session';

export async function authenticate(s: Services, req: FastifyRequest): Promise<Principal | null> {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    const t = await s.db.one(
      `update api_tokens set last_used_at = now() where token_hash = $1 and revoked_at is null and (expires_at is null or expires_at > now()) returning id, name, org_id, role`,
      [hashToken(header.slice(7))],
    );
    return t
      ? {
          type: 'token',
          id: t.id,
          name: `token ${t.name}`,
          superadmin: false,
          roles: new Map([[t.org_id, t.role]]),
        }
      : null;
  }
  const cookie = (req as any).cookies?.[SESSION_COOKIE];
  if (!cookie) return null;
  const u = await s.db.one(
    `update sessions x set last_seen_at = now() from users u where x.token_hash = $1 and x.expires_at > now() and x.last_seen_at > now() - interval '24 hours' and u.id = x.user_id and not u.disabled
     returning x.id as sid, u.id, u.email, u.is_superadmin, u.shared`,
    [hashToken(cookie)],
  );
  if (!u) return null;
  // A cookie is sent by the browser automatically, so state changes also need a header another site cannot set.
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (req.headers['x-walquor-request'] !== '1')
      throw new AppError('csrf', 'Missing request header x-walquor-request', 403);
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin') throw new AppError('csrf', 'Cross-site request refused', 403);
  }
  const m = await s.db.all('select org_id, role from memberships where user_id = $1', [u.id]);
  return {
    type: 'user',
    id: u.id,
    name: u.email,
    superadmin: u.is_superadmin,
    shared: u.shared,
    sessionId: u.sid,
    roles: new Map(m.map((r) => [r.org_id, r.role as Role])),
  };
}
export const actorOf = (req: FastifyRequest): Actor => {
  const p = req.principal!;
  return { type: p.type, id: p.id, name: p.name, ip: req.ip, requestId: req.id };
};
export const roleIn = (p: Principal, orgId: string): Role | null =>
  p.superadmin ? 'owner' : (p.roles.get(orgId) ?? null);

export async function requireOrg(s: Services, req: FastifyRequest, org: string, permission: Permission) {
  const p = req.principal!;
  const uuid = /^[0-9a-f-]{36}$/i.test(org);
  const o = await s.db.one(`select * from organizations where ${uuid ? 'id = $1' : 'slug = $1'}`, [org]);
  const role = o ? roleIn(p, o.id) : null;
  // The same answer for "does not exist" and "not yours" keeps organization names private.
  if (!o || !role) throw notFound('Organization');
  if (!permissionsOf(role).includes(permission)) {
    if (permission !== 'read')
      await audit(s.db, actorOf(req), {
        orgId: o.id,
        action: `denied.${permission}`,
        resourceType: 'route',
        resourceName: `${req.method} ${req.routeOptions.url}`,
        result: 'denied',
      });
    throw forbidden(`This action needs the permission "${permission}"`);
  }
  return { id: o.id as string, name: o.name as string, slug: o.slug as string, role };
}
declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
    worker: { id: string; poolId: string; name: string };
    org: { id: string; name: string; slug: string; role: Role };
  }
}

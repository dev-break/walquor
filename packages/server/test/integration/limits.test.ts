import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { SourcePg } from '../helpers/source.ts';
import { Stack, seed } from '../helpers/stack.ts';

/** /small is a 3 MB tmpfs mounted by scripts/in-container.sh. */
describe('full disks', () => {
  let s: Stack;
  let src: SourcePg;
  before(async () => {
    await mkdir('/small/store', { recursive: true });
    [s, src] = await Promise.all([Stack.create({ WALQUOR_FS_ROOTS: '/small,/tmp' }), SourcePg.create(18)]);
    await seed(src);
  });
  after(async () => {
    await s?.destroy();
    await src?.destroy();
  });
  it('reports a full storage and leaves nothing that looks like a backup', async () => {
    const r = await s.api('POST', '/storages', {
      name: 'small',
      kind: 'filesystem',
      config: { path: '/small/store' },
    });
    await s.ok(r.jobId);
    const inst = await s.addInstance('db', src);
    const policy = await s.addPolicy('P', 'physical', [r.id], [inst], { retries: { attempts: 1 } });
    const j = await s.job((await s.api('POST', `/instances/${inst}/backups`, { policyId: policy })).jobId);
    assert.deepEqual([j.status, j.error_code], ['failed', 'storage_full'], j.error_message);
    assert.equal((await s.api('GET', `/backups?instance=${inst}&status=available`)).length, 0);
    const files = (await readdir('/small/store', { recursive: true, withFileTypes: true })).filter((f) =>
      f.isFile(),
    );
    assert.deepEqual(
      files.map((f) => f.name),
      [],
    );
    const ok = await s.addStorage('a');
    const p2 = await s.addPolicy('P2', 'physical', [ok], [inst], { retries: { attempts: 1 } });
    assert.ok((await s.backup(inst, p2)).backupId, 'the instance is not blocked by the failure');
  });
});

/** A minimal identity provider with real signatures. */
describe('single sign-on', () => {
  let s: Stack;
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let user = { sub: '1', email: 'owner@example.test', email_verified: true };
  const codes = new Map<string, { nonce: string; challenge: string }>();
  let issuer = '';
  const idp = createServer(async (req, res) => {
    const u = new URL(req.url!, issuer);
    const json = (x: unknown) => res.setHeader('content-type', 'application/json').end(JSON.stringify(x));
    if (u.pathname === '/.well-known/openid-configuration')
      return json({
        issuer,
        authorization_endpoint: `${issuer}/auth`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    if (u.pathname === '/jwks')
      return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k', use: 'sig', alg: 'RS256' }] });
    if (u.pathname === '/auth') {
      const code = randomBytes(8).toString('hex');
      codes.set(code, {
        nonce: u.searchParams.get('nonce')!,
        challenge: u.searchParams.get('code_challenge')!,
      });
      return res
        .writeHead(302, {
          location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${u.searchParams.get('state')}`,
        })
        .end();
    }
    let body = '';
    for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const c = codes.get(f.get('code')!);
    if (!c || createHash('sha256').update(f.get('code_verifier')!).digest('base64url') !== c.challenge)
      return res.writeHead(400).end('{}');
    const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
    const t = Math.floor(Date.now() / 1000);
    const head = `${b64({ alg: 'RS256', kid: 'k' })}.${b64({ iss: issuer, aud: 'walquor', iat: t, exp: t + 300, nonce: c.nonce, ...user })}`;
    return json({
      access_token: 'x',
      token_type: 'Bearer',
      expires_in: 300,
      id_token: `${head}.${sign('sha256', Buffer.from(head), privateKey).toString('base64url')}`,
    });
  });
  before(async () => {
    await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r));
    issuer = `http://127.0.0.1:${(idp.address() as any).port}`;
    const port = 18000 + Math.floor(Math.random() * 1000);
    s = await Stack.create({
      WALQUOR_OIDC_ISSUER: issuer,
      WALQUOR_OIDC_CLIENT_ID: 'walquor',
      WALQUOR_OIDC_CLIENT_SECRET: 'client-secret',
      WALQUOR_PORT: String(port),
      WALQUOR_PUBLIC_URL: `http://127.0.0.1:${port}`,
    });
  });
  after(async () => {
    idp.close();
    await s?.destroy();
  });
  const signIn = async (tamper = (u: string) => u) => {
    const a = await fetch(`${s.url}/api/v1/sso/start`, { redirect: 'manual' });
    const cookie = a.headers.getSetCookie()[0]!.split(';')[0]!;
    const b = await fetch(a.headers.get('location')!, { redirect: 'manual' });
    return fetch(tamper(b.headers.get('location')!), { redirect: 'manual', headers: { cookie } });
  };
  it('links a confirmed address to the existing account', async () => {
    const r = await signIn();
    assert.equal(r.status, 302, await r.text());
    const cookie = r.headers
      .getSetCookie()
      .find((c) => c.startsWith('walquor_session='))!
      .split(';')[0]!;
    const me = (await (await fetch(`${s.url}/api/v1/me`, { headers: { cookie } })).json()) as any;
    assert.equal(me.user.email, 'owner@example.test');
  });
  it('refuses unconfirmed addresses, unknown people and altered responses', async () => {
    assert.notEqual((await signIn((u) => u.replace(/state=[^&]+/, 'state=forged'))).status, 302);
    user = { sub: '2', email: 'owner@example.test', email_verified: false };
    assert.equal((await signIn()).status, 403);
    user = { sub: '3', email: 'stranger@example.test', email_verified: true };
    assert.equal((await signIn()).status, 403);
  });
});

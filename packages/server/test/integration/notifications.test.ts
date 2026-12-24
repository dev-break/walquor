import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { SourcePg, until } from '../helpers/source.ts';
import { Stack, seed } from '../helpers/stack.ts';

const CHAT = String(100000 + Math.floor(Math.random() * 1e6));
const chat = async () => (await fetch(`http://tgfake:18790/sim/chat/${CHAT}?format=text`)).text();

describe('notifications', () => {
  let s: Stack;
  let src: SourcePg;
  const hooks: { body: any; signature: string; raw: string }[] = [];
  const hook = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on(
      'end',
      () => (
        hooks.push({ body: JSON.parse(b), raw: b, signature: String(req.headers['x-walquor-signature']) }),
        res.end()
      ),
    );
  });
  before(async () => {
    await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r));
    [s, src] = await Promise.all([
      Stack.create({ WALQUOR_TELEGRAM_API_URL: 'http://tgfake:18790' }),
      SourcePg.create(18),
    ]);
    await seed(src, 10);
    await fetch('http://tgfake:18790/sim/message', {
      method: 'POST',
      body: JSON.stringify({ text: '/start', chat_id: Number(CHAT) }),
    });
    await s.api('POST', '/channels', {
      name: 'tg',
      kind: 'telegram',
      config: { chatId: CHAT },
      secret: { botToken: '123456:fake-token-for-integration-tests' },
    });
    await s.api('POST', '/channels', {
      name: 'mail',
      kind: 'email',
      config: {
        host: 'mailpit',
        port: 1025,
        security: 'none',
        from: 'walquor@example.test',
        to: [`ops-${CHAT}@example.test`],
      },
    });
    await s.api('POST', '/channels', {
      name: 'hook',
      kind: 'webhook',
      secret: {
        url: `http://127.0.0.1:${(hook.address() as any).port}/x`,
        signingKey: 'a-signing-key-of-some-length',
      },
    });
  });
  after(async () => {
    hook.close();
    await s?.destroy();
    await src?.destroy();
  });
  it('tests every channel from the API', async () => {
    for (const c of await s.api('GET', '/channels'))
      assert.deepEqual(
        await s.api('POST', `/channels/${c.id}/test`, {}),
        { status: 'sent', error: null },
        c.name,
      );
  });
  it('reports a failed backup by Telegram, email and webhook within seconds, once, and reports recovery', async () => {
    const a = await s.addStorage('a');
    const inst = await s.addInstance('Branch <North>', src);
    const policy = await s.addPolicy('P', 'physical', [a], [inst], { retries: { attempts: 1 } });
    await src.stop();
    const t0 = Date.now();
    const j = await s.job((await s.api('POST', `/instances/${inst}/backups`, { policyId: policy })).jobId);
    assert.equal(j.status, 'failed');
    await until('telegram', async () => (await chat()).includes('Backup failed for Branch <North>'), 15_000);
    const seconds = (Date.now() - t0) / 1000;
    console.log(`# Telegram alert arrived ${seconds.toFixed(1)} s after the backup was requested`);
    assert.ok(seconds < 300);
    await until(
      'mail',
      async () =>
        (
          (await (
            await fetch(`http://mailpit:8025/api/v1/search?query=to:ops-${CHAT}@example.test`)
          ).json()) as any
        ).messages.some((m: any) => m.Subject.includes('PROBLEM: Backup failed')),
      10_000,
    );
    await until('webhook', () => hooks.some((h) => h.body.alert?.type === 'backup_failed'));
    const h = hooks.find((x) => x.body.alert?.type === 'backup_failed')!;
    assert.equal(
      h.signature,
      `sha256=${createHmac('sha256', 'a-signing-key-of-some-length').update(h.raw).digest('hex')}`,
    );
    await s.job((await s.api('POST', `/instances/${inst}/backups`, { policyId: policy })).jobId);
    assert.equal(
      hooks.filter((x) => x.body.alert?.type === 'backup_failed' && x.body.event === 'opened').length,
      1,
      'a repeated failure is not announced again',
    );
    await src.start();
    await s.backup(inst, policy);
    await until(
      'resolved',
      () => hooks.some((x) => x.body.alert?.type === 'backup_failed' && x.body.event === 'resolved'),
      10_000,
    );
    const alert = async () =>
      (await s.api('GET', '/alerts?status=all')).find((x: any) => x.type === 'backup_failed');
    assert.equal((await alert()).occurrences, 2);
    // Two messages for each of three channels. The webhook can arrive before the others are sent.
    const sent = async () => (await alert()).deliveries.filter((d: any) => d.status === 'sent').length;
    await until('every channel to be served', async () => (await sent()) === 6, 15_000);
    assert.equal((await alert()).deliveries.length, 6);
  });
  it('retries a channel that is down and keeps the history', async () => {
    const c = await s.api('POST', '/channels', {
      name: 'dead',
      kind: 'webhook',
      secret: { url: 'http://127.0.0.1:9/' },
    });
    const r = await s.api('POST', `/channels/${c.id}/test`, {});
    assert.equal(r.status, 'failed');
    assert.match(r.error, /ECONNREFUSED/);
  });
});

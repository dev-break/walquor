import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import nodemailer from 'nodemailer';
import { errorInfo } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { assertUrlAllowed, guardedLookup, resolveAllowed } from '../lib/net.ts';
import type { Services } from './services.ts';

const MAX_ATTEMPTS = 8;
const PER_MINUTE = 20;

interface Message {
  event: 'opened' | 'reminder' | 'resolved' | 'test';
  severity: string;
  title: string;
  message: string;
  organization: string;
  url: string;
  at: string;
  alert?: { id: string; type: string; resource: unknown };
}
function post(
  url: string,
  body: string,
  headers: Record<string, string>,
  trusted = false,
): Promise<{ status: number; body: string }> {
  const u = trusted ? new URL(url) : assertUrlAllowed(url);
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      u,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'user-agent': 'Walquor',
          ...headers,
        },
        timeout: 15_000,
        ...(trusted ? {} : { lookup: guardedLookup }),
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (data = (data + d).slice(0, 4000)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
const LABEL = { opened: 'PROBLEM', reminder: 'STILL OPEN', resolved: 'RESOLVED', test: 'TEST' } as const;

async function send(s: Services, channel: any, m: Message) {
  const secret = channel.secret_enc ? s.box.openJson<any>(channel.secret_enc, `channel:${channel.id}`) : {};
  const c = channel.config;
  const text = `[${LABEL[m.event]}] ${m.title}\n${m.message}\n\nOrganization: ${m.organization}\nSeverity: ${m.severity}\nTime: ${m.at}\n${m.url}`;
  if (channel.kind === 'telegram') {
    // The API host comes from the operator's environment, not from user input.
    const r = await post(
      `${s.config.telegramApiUrl}/bot${secret.botToken}/sendMessage`,
      JSON.stringify({
        chat_id: c.chatId,
        text,
        disable_web_page_preview: true,
        ...(c.threadId ? { message_thread_id: c.threadId } : {}),
      }),
      {},
      true,
    );
    if (r.status !== 200) throw new Error(`Telegram answered ${r.status}: ${r.body.slice(0, 300)}`);
  } else if (channel.kind === 'email') {
    const host = await resolveAllowed(c.host);
    const t = nodemailer.createTransport({
      host,
      port: c.port,
      secure: c.security === 'tls',
      requireTLS: c.security === 'starttls',
      ignoreTLS: c.security === 'none',
      connectionTimeout: 15_000,
      socketTimeout: 20_000,
      tls: { servername: c.host },
      auth: c.username ? { user: c.username, pass: secret.password } : undefined,
    });
    await t.sendMail({
      from: c.from,
      to: c.to,
      subject: `[Walquor] ${LABEL[m.event]}: ${m.title}`.replace(/[\r\n]+/g, ' '),
      text,
    });
  } else {
    const body = JSON.stringify(m);
    const headers = secret.signingKey
      ? {
          'x-walquor-signature': `sha256=${createHmac('sha256', secret.signingKey).update(body).digest('hex')}`,
        }
      : undefined;
    const r = await post(secret.url, body, headers ?? {});
    if (r.status < 200 || r.status >= 300) throw new Error(`Webhook answered ${r.status}`);
  }
}

/** Sends pending notifications. Rows are leased, so several server instances share the queue without duplicates in normal operation. */
export async function deliverDue(s: Services): Promise<number> {
  const due = await s.db.tx(async (tx) => {
    // Per-channel rate limit: excess messages stay pending until the minute is over.
    const r = await tx.query(
      `update deliveries set lease_expires_at = now() + interval '60 seconds', attempts = attempts + 1 where id in (
         select d.id from deliveries d where d.status = 'pending' and d.next_attempt_at <= now() and (d.lease_expires_at is null or d.lease_expires_at < now())
           and (select count(*) from deliveries x where x.channel_id = d.channel_id and x.sent_at > now() - interval '1 minute') < $1
         order by d.next_attempt_at limit 10 for update skip locked) returning id`,
      [PER_MINUTE],
    );
    return r.rows.map((x) => x.id);
  });
  await Promise.all(
    due.map(async (id) => {
      const d = await s.db.one(
        `select d.*, a.id as alert, a.type, a.severity, a.title, a.message, a.resource, a.opened_at, a.resolved_at, o.name as org from deliveries d join channels c on c.id = d.channel_id join organizations o on o.id = c.org_id left join alerts a on a.id = d.alert_id where d.id = $1`,
        [id],
      );
      const channel = await s.db.one('select * from channels where id = $1', [d!.channel_id]);
      const m: Message = {
        event: d!.event,
        severity: d!.severity ?? 'info',
        title: d!.title ?? 'Test notification',
        message:
          d!.event === 'resolved'
            ? 'The problem is resolved.'
            : (d!.message ?? `Channel "${channel!.name}" works.`),
        organization: d!.org,
        url: `${s.config.publicUrl}/alerts`,
        at: (d!.event === 'resolved' ? d!.resolved_at : d!.created_at).toISOString(),
        ...(d!.alert ? { alert: { id: d!.alert, type: d!.type, resource: d!.resource } } : {}),
      };
      try {
        await send(s, channel, m);
        await s.db.query(
          "update deliveries set status = 'sent', sent_at = now(), last_error = null, lease_expires_at = null where id = $1",
          [id],
        );
      } catch (e) {
        const msg = errorInfo(e).message;
        const final = d!.attempts >= MAX_ATTEMPTS || d!.event === 'test';
        await s.db.query(
          'update deliveries set status = $2, last_error = $3, lease_expires_at = null, next_attempt_at = now() + make_interval(secs => $4) where id = $1',
          [id, final ? 'failed' : 'pending', msg, Math.min(900, 10 * 2 ** d!.attempts)],
        );
        log.warn({ channel: channel!.name, err: msg }, 'Notification was not delivered');
      }
    }),
  );
  return due.length;
}

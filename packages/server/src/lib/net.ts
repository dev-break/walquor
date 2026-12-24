import { lookup as dnsLookup } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { AppError } from './errors.ts';

/**
 * Egress guard. Private networks are allowed because self-hosted databases live
 * there; loopback, link-local (cloud metadata) and unspecified ranges are refused
 * unless an administrator allows them explicitly. Checks run on the resolved
 * address and callers connect to that same address, which defeats DNS rebinding.
 */
const DEFAULT_DENY = [
  '0.0.0.0/8',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '100.100.100.200/32',
  '192.0.0.192/32',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/128',
  '::1/128',
  'fe80::/10',
  'ff00::/8',
  'fd00:ec2::254/128',
];
let allow: string[] = [];
let deny: string[] = [];
export function configureEgress(a: string[], d: string[]) {
  const norm = (s: string) => (s.includes('/') || !isIP(s) ? s : `${s}/${isIP(s) === 6 ? 128 : 32}`);
  allow = a.map(norm);
  deny = d.map(norm);
}
const inCidr = (ip: string, cidr: string) => {
  try {
    const addr = ipaddr.process(ip);
    const [net, bits] = ipaddr.parseCIDR(cidr);
    return addr.kind() === net.kind() && (addr as any).match(net, bits);
  } catch {
    return false;
  }
};
export function addressAllowed(ip: string, host = ip) {
  if (allow.some((r) => r === host || inCidr(ip, r))) return true;
  if (deny.some((r) => r === host || r === '*' || inCidr(ip, r))) return false;
  return !DEFAULT_DENY.some((r) => inCidr(ip, r));
}
const refused = (host: string) =>
  new AppError(
    'egress_denied',
    `Connections to ${host} are not allowed by the egress policy`,
    422,
    'Loopback, link-local and cloud metadata addresses are blocked. An operator can permit one with WALQUOR_EGRESS_ALLOW.',
  );

/** Resolves a host and returns an address that passed the policy. */
export async function resolveAllowed(host: string): Promise<string> {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) {
    if (!addressAllowed(bare)) throw refused(host);
    return bare;
  }
  let addrs: { address: string }[];
  try {
    addrs = await lookup(bare, { all: true });
  } catch {
    throw new AppError('dns_failed', `Host name ${host} cannot be resolved`, 422);
  }
  const ok = addrs.find((a) => addressAllowed(a.address, bare));
  if (!ok) throw refused(host);
  return ok.address;
}

/** `lookup` replacement for http(s) agents: the check happens at connect time, on the address being used. */
export const guardedLookup: any = (host: string, options: any, cb: any) => {
  const callback = typeof options === 'function' ? options : cb;
  const opts = typeof options === 'function' ? {} : options;
  dnsLookup(host, { ...opts, all: true }, (err, addrs: any) => {
    if (err) return callback(err);
    const ok = addrs.filter((a: any) => addressAllowed(a.address, host));
    if (!ok.length) return callback(refused(host));
    if (opts.all) return callback(null, ok);
    callback(null, ok[0].address, ok[0].family);
  });
};
/** http agents skip `lookup` for literal IPs, so URL hosts are also checked up front. */
export function assertUrlAllowed(raw: string) {
  const u = new URL(raw);
  if (!['http:', 'https:'].includes(u.protocol))
    throw new AppError('invalid_url', 'Only http and https URLs are supported', 422);
  const h = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(h) && !addressAllowed(h)) throw refused(h);
  return u;
}

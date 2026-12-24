const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
export const BRANCHES = [
  { key: 'almaty', name: 'Almaty branch', host: 'branch-almaty', port: 15432 },
  { key: 'astana', name: 'Astana branch', host: 'branch-astana', port: 15433 },
  { key: 'shymkent', name: 'Shymkent branch', host: 'branch-shymkent', port: 15434 },
] as const;
export const STORES = [
  { key: 'storage-a', upstream: 's3-a:8333', port: 19000, bucket: 'walquor-lab' },
  { key: 'storage-b', upstream: 's3-b:7070', port: 19001, bucket: 'walquor-lab' },
] as const;
export const cfg = {
  port: Number(process.env.LAB_PORT ?? 8090),
  walquor: need('LAB_WALQUOR_URL'),
  setupToken: need('WALQUOR_SETUP_TOKEN'),
  adminPassword: need('LAB_ADMIN_PASSWORD'),
  viewerPassword: process.env.LAB_VIEWER_PASSWORD || '',
  walquorPublicUrl: process.env.LAB_WALQUOR_PUBLIC_URL || '',
  branchPassword: need('LAB_BRANCH_PASSWORD'),
  s3: { accessKeyId: need('LAB_S3_ACCESS_KEY'), secretAccessKey: need('LAB_S3_SECRET_KEY') },
  toxiproxy: process.env.LAB_TOXIPROXY_URL ?? 'http://toxiproxy:8474',
  telegram: process.env.LAB_TELEGRAM_URL ?? 'http://tgfake:18790',
  mailpit: process.env.LAB_MAILPIT_URL ?? 'http://mailpit:8025',
  workers: (process.env.LAB_WORKERS ?? 'worker-1,worker-2').split(','),
  enrollFile: process.env.LAB_ENROLL_FILE ?? '/enroll/token',
  stateFile: process.env.LAB_STATE_FILE ?? '/data/state.json',
  sessionMinutes: Number(process.env.LAB_SESSION_MINUTES ?? 20),
  sessionsPerAddress: Number(process.env.LAB_SESSIONS_PER_ADDRESS || 1),
  idleMinutes: Number(process.env.LAB_IDLE_MINUTES ?? 6),
  trustProxy: process.env.LAB_TRUST_PROXY ? Number(process.env.LAB_TRUST_PROXY) : false,
};
export const CHAT = '4242';
export const ORG = 'steppe-clinics';
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

import { Cron } from 'croner';
import { invalid } from '../lib/errors.ts';

export interface MaintenanceWindow {
  days: number[]; // 0 = Sunday
  start: string; // HH:MM
  end: string; // HH:MM, may be earlier than start (crosses midnight)
}
export function nextRun(expr: string, timezone: string, after = new Date()): Date {
  let c: Cron;
  try {
    c = new Cron(expr, { timezone, mode: '5-part' as any, paused: true });
  } catch (e: any) {
    throw invalid('invalid_cron', `Invalid schedule "${expr}": ${e.message}`);
  }
  const next = c.nextRun(after);
  if (!next) throw invalid('invalid_cron', `Schedule "${expr}" never runs`);
  return next;
}
export function validTimezone(tz: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
const parts = (d: Date, tz: string) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return {
    day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday!),
    min: Number(p.hour) * 60 + Number(p.minute),
  };
};
const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

export function inWindow(at: Date, w: MaintenanceWindow, tz: string): boolean {
  const { day, min } = parts(at, tz);
  const s = minutes(w.start);
  const e = minutes(w.end);
  if (s < e) return w.days.includes(day) && min >= s && min < e;
  return (w.days.includes(day) && min >= s) || (w.days.includes((day + 6) % 7) && min < e);
}
/** Earliest moment at or after `at` that falls inside the window. */
export function alignToWindow(at: Date, w: MaintenanceWindow | null | undefined, tz: string): Date {
  if (!w?.days.length || inWindow(at, w, tz)) return at;
  let t = new Date(Math.ceil(at.getTime() / 60_000) * 60_000);
  for (let i = 0; i < 8 * 1440; i++, t = new Date(t.getTime() + 60_000)) if (inWindow(t, w, tz)) return t;
  return at;
}

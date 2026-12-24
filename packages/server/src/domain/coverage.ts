import {
  DEFAULT_SEGMENT_SIZE,
  formatLsn,
  type HistoryEntry,
  parseLsn,
  segmentStart,
  segnoOf,
} from '../lib/lsn.ts';

/**
 * Decides which moments are recoverable. Everything shown on the recovery timeline
 * and everything a restore relies on comes from here, from stored WAL and backups
 * only. When continuity cannot be shown, the answer is "not covered".
 */
export interface Island {
  timeline: number;
  from: bigint; // first archived segment
  to: bigint; // last archived segment, no holes in between
  coversUntil: string | null;
}
export interface Partial {
  timeline: number;
  segno: bigint;
  endLsn: string;
  coversUntil: string | null;
}
export interface WalState {
  islands: Island[];
  partials: Partial[];
  histories: Map<number, HistoryEntry[]>;
  segmentSize?: number;
}
export interface BaseRef {
  id: string;
  timeline: number;
  stopLsn: string;
  /** Earliest moment that can be recovered from this backup. */
  consistentAt: string;
  /** Commits up to here are in the backup itself. Slightly before consistentAt, because time is sampled. */
  coversUntil?: string;
}
export interface Leg {
  timeline: number;
  from: bigint;
  /** Last segment to read from this timeline; null while the timeline is still growing. */
  to: bigint | null;
}
export interface Coverage {
  timeline: number;
  legs: Leg[];
  endLsn: string;
  /** Source time up to which recovery is proven possible; at least the backup's own consistency point. */
  until: string;
  /** First missing segment, when later WAL exists but cannot be reached. */
  gapAt: { timeline: number; segno: bigint } | null;
  usesPartial: boolean;
}

/** Segment ranges to read when following history from the backup's timeline to `target`. Null if unreachable. */
export function timelinePath(base: BaseRef, target: number, w: WalState): Leg[] | null {
  const size = w.segmentSize ?? DEFAULT_SEGMENT_SIZE;
  const start = segnoOf(parseLsn(base.stopLsn), size);
  if (target === base.timeline) return [{ timeline: target, from: start, to: null }];
  const history = w.histories.get(target);
  if (!history) return null;
  const i = history.findIndex((h) => h.timeline === base.timeline);
  // A backup that finished after the switch belongs to an abandoned branch of history.
  if (i < 0 || parseLsn(history[i]!.switchLsn) < parseLsn(base.stopLsn)) return null;
  const legs: Leg[] = [];
  let from = start;
  for (const h of history.slice(i)) {
    // The segment containing the switch point exists in full on the new timeline.
    const sw = segnoOf(parseLsn(h.switchLsn), size);
    if (sw > from) {
      legs.push({ timeline: h.timeline, from, to: sw - 1n });
      from = sw;
    }
  }
  legs.push({ timeline: target, from, to: null });
  return legs;
}

export function coverage(base: BaseRef, w: WalState, target?: number): Coverage {
  const size = w.segmentSize ?? DEFAULT_SEGMENT_SIZE;
  const timelines = target
    ? [target]
    : [
        ...new Set([
          base.timeline,
          ...w.histories.keys(),
          ...w.islands.map((i) => i.timeline),
          ...w.partials.map((p) => p.timeline),
        ]),
      ].sort((a, b) => b - a);
  let best: Coverage | null = null;
  for (const tl of timelines) {
    const legs = timelinePath(base, tl, w);
    if (!legs) continue;
    const c = walk(base, tl, legs, w, size);
    // Prefer the newest timeline that WAL really reaches.
    if (!best || c.until > best.until) best = c;
    if (target) break;
  }
  return (
    best ?? {
      timeline: base.timeline,
      legs: [],
      endLsn: base.stopLsn,
      until: base.coversUntil ?? base.consistentAt,
      gapAt: null,
      usesPartial: false,
    }
  );
}

function walk(base: BaseRef, timeline: number, legs: Leg[], w: WalState, size: number): Coverage {
  let end = parseLsn(base.stopLsn);
  let until = base.coversUntil ?? base.consistentAt;
  const done: Leg[] = [];
  let usesPartial = false;
  let gapAt: Coverage['gapAt'] = null;
  const note = (t: string | null) => {
    if (t && t > until) until = t;
  };
  for (const leg of legs) {
    const isl = w.islands.find((i) => i.timeline === leg.timeline && i.from <= leg.from && i.to >= leg.from);
    let next = leg.from;
    if (isl) {
      const last = leg.to !== null && leg.to < isl.to ? leg.to : isl.to;
      done.push({ timeline: leg.timeline, from: leg.from, to: last });
      const e = segmentStart(last + 1n, size);
      if (e > end) end = e;
      if (last === isl.to) note(isl.coversUntil);
      next = last + 1n;
    }
    if (leg.to !== null && next <= leg.to) {
      gapAt = { timeline: leg.timeline, segno: next };
      break;
    }
    if (leg.to === null) {
      const p = w.partials.find((x) => x.timeline === leg.timeline && x.segno === next);
      if (p) {
        usesPartial = true;
        const e = parseLsn(p.endLsn);
        if (e > end) end = e;
        note(p.coversUntil);
        done.push({ timeline: leg.timeline, from: next, to: next });
      }
      if (
        w.islands.some((i) => i.timeline === leg.timeline && i.from > next) ||
        (!p && w.partials.some((x) => x.timeline === leg.timeline && x.segno > next))
      )
        gapAt = { timeline: leg.timeline, segno: next };
    }
  }
  return { timeline, legs: done, endLsn: formatLsn(end), until, gapAt, usesPartial };
}

export interface Window {
  from: string;
  to: string;
  timeline: number;
  backupIds: string[];
}
/** Merges per-backup coverage into continuous recovery windows. */
export function recoveryWindows(
  bases: BaseRef[],
  w: WalState,
): { windows: Window[]; perBackup: Map<string, Coverage> } {
  const perBackup = new Map<string, Coverage>();
  const windows: Window[] = [];
  for (const b of [...bases].sort((x, y) => (x.consistentAt < y.consistentAt ? -1 : 1))) {
    const c = coverage(b, w);
    perBackup.set(b.id, c);
    // Without WAL behind it a backup is a single state, not a range of moments.
    if (b.coversUntil && c.until < b.consistentAt) continue;
    const prev = windows.at(-1);
    if (prev && prev.timeline === c.timeline && b.consistentAt <= prev.to) {
      prev.backupIds.push(b.id);
      if (c.until > prev.to) prev.to = c.until;
    } else windows.push({ from: b.consistentAt, to: c.until, timeline: c.timeline, backupIds: [b.id] });
  }
  return { windows, perBackup };
}

/** Newest backup from which the requested time can be reached, or null. */
export function chooseBase(
  bases: BaseRef[],
  w: WalState,
  at: string | null,
): { base: BaseRef; coverage: Coverage } | null {
  for (const base of [...bases].sort((a, b) => (a.consistentAt < b.consistentAt ? 1 : -1))) {
    if (at && base.consistentAt > at) continue;
    const c = coverage(base, w);
    if (!at || c.until >= at) return { base, coverage: c };
  }
  return null;
}

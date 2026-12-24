import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatLsn, parseHistory, parseLsn, parseSegmentName, segmentName } from '../lib/lsn.ts';
import { CoverClock } from './cover-clock.ts';
import { chooseBase, coverage, recoveryWindows, type WalState } from './coverage.ts';
import { planRetention, type RetentionBackup } from './retention.ts';
import { alignToWindow, inWindow, nextRun } from './schedule.ts';

const T = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const base = (id: string, seg: number, min: number, timeline = 1) => ({
  id,
  timeline,
  stopLsn: formatLsn(BigInt(seg) * 16777216n + 256n),
  consistentAt: T(min),
});
const wal = (o: Partial<WalState> = {}): WalState => ({
  islands: [],
  partials: [],
  histories: new Map(),
  ...o,
});

describe('LSN arithmetic', () => {
  it('round-trips segment names across the 4 GiB boundary', () => {
    assert.equal(segmentName(1, 255n), '0000000100000000000000FF');
    assert.equal(segmentName(1, 256n), '000000010000000100000000');
    assert.deepEqual(parseSegmentName('0000000A0000000100000003'), { timeline: 10, segno: 259n });
    assert.equal(segmentName(1, 5n, 1 << 30), '000000010000000100000001');
    assert.equal(formatLsn(parseLsn('16/B374D848')), '16/B374D848');
  });
  it('parses history files', () =>
    assert.deepEqual(parseHistory('1\t0/5000000\tno recovery target\n\n2\t0/9000148\tx\n'), [
      { timeline: 1, switchLsn: '0/5000000' },
      { timeline: 2, switchLsn: '0/9000148' },
    ]));
});

describe('WAL coverage', () => {
  it('without WAL a backup covers only its own consistency point', () => {
    const c = coverage(base('a', 5, 10), wal());
    assert.equal(c.until, T(10));
    assert.equal(c.gapAt, null);
  });
  it('extends through segments and the trailing partial', () => {
    const c = coverage(
      base('a', 5, 10),
      wal({
        islands: [{ timeline: 1, from: 3n, to: 8n, coversUntil: T(50) }],
        partials: [{ timeline: 1, segno: 9n, endLsn: '0/9000500', coversUntil: T(55) }],
      }),
    );
    assert.deepEqual([c.until, c.endLsn, c.usesPartial, c.gapAt], [T(55), '0/9000500', true, null]);
  });
  it('stops at a missing segment and reports it', () => {
    const c = coverage(
      base('a', 5, 10),
      wal({
        islands: [
          { timeline: 1, from: 3n, to: 6n, coversUntil: T(20) },
          { timeline: 1, from: 8n, to: 12n, coversUntil: T(90) },
        ],
        partials: [{ timeline: 1, segno: 13n, endLsn: '0/D000100', coversUntil: T(95) }],
      }),
    );
    assert.equal(c.until, T(20));
    assert.deepEqual(c.gapAt, { timeline: 1, segno: 7n });
  });
  it('does not use WAL that starts after the backup', () => {
    const c = coverage(
      base('a', 5, 10),
      wal({ islands: [{ timeline: 1, from: 6n, to: 9n, coversUntil: T(90) }] }),
    );
    assert.equal(c.until, T(10));
    assert.deepEqual(c.gapAt, { timeline: 1, segno: 5n });
  });
  it('follows a timeline switch', () => {
    const w = wal({
      islands: [
        { timeline: 1, from: 3n, to: 6n, coversUntil: T(20) },
        { timeline: 2, from: 7n, to: 9n, coversUntil: T(60) },
      ],
      histories: new Map([[2, [{ timeline: 1, switchLsn: '0/7000200' }]]]),
    });
    const c = coverage(base('a', 5, 10), w);
    assert.deepEqual([c.timeline, c.until, c.legs.length], [2, T(60), 2]);
  });
  it('refuses a switch that happened before the backup finished', () => {
    const w = wal({
      islands: [{ timeline: 2, from: 4n, to: 9n, coversUntil: T(60) }],
      histories: new Map([[2, [{ timeline: 1, switchLsn: '0/4000000' }]]]),
    });
    assert.equal(coverage(base('a', 5, 10), w).until, T(10));
  });
  it('needs the segments of the old timeline before the switch', () => {
    const w = wal({
      islands: [
        { timeline: 1, from: 3n, to: 5n, coversUntil: T(20) },
        { timeline: 2, from: 7n, to: 9n, coversUntil: T(60) },
      ],
      histories: new Map([[2, [{ timeline: 1, switchLsn: '0/7000200' }]]]),
    });
    const c = coverage(base('a', 5, 10), w);
    assert.equal(c.until, T(20));
  });
  it('splits windows at gaps and picks a base that reaches the requested time', () => {
    const w = wal({
      islands: [
        { timeline: 1, from: 3n, to: 6n, coversUntil: T(20) },
        { timeline: 1, from: 8n, to: 12n, coversUntil: T(90) },
      ],
    });
    const bases = [base('a', 5, 10), base('b', 9, 40)];
    const { windows } = recoveryWindows(bases, w);
    assert.deepEqual(
      windows.map((x) => [x.from, x.to]),
      [
        [T(10), T(20)],
        [T(40), T(90)],
      ],
    );
    assert.equal(chooseBase(bases, w, T(30)), null);
    assert.equal(chooseBase(bases, w, T(15))?.base.id, 'a');
    assert.equal(chooseBase(bases, w, T(50))?.base.id, 'b');
    assert.equal(chooseBase(bases, w, T(5)), null);
  });
});

describe('Coverage clock', () => {
  it('gives a retried upload the same answer as the first one', () => {
    const c = new CoverClock();
    for (let i = 1; i <= 8; i++) c.add(T(i), BigInt(i * 100));
    const first = [100n, 200n, 800n].map((l) => c.at(l));
    const again = [100n, 200n, 800n].map((l) => c.at(l));
    assert.deepEqual(first, [T(1), T(2), T(8)]);
    assert.deepEqual(again, first);
  });
  it('knows nothing before the first sample and keeps the last recorded answer', () => {
    const c = new CoverClock();
    assert.equal(c.at(5n), null);
    c.add(T(1), 100n);
    c.add(T(2), 200n);
    c.recorded(150n);
    assert.equal(c.at(150n), T(1));
    assert.equal(c.at(99n), null);
    assert.equal(c.at(250n), T(2));
  });
});

describe('Backups without WAL', () => {
  it('do not claim the time between their last commit and their end', () => {
    const b = { ...base('a', 5, 10), coversUntil: T(9) };
    assert.equal(coverage(b, wal()).until, T(9));
    assert.equal(recoveryWindows([b], wal()).windows.length, 0);
    assert.equal(chooseBase([b], wal(), T(10)), null);
    const w = wal({ islands: [{ timeline: 1, from: 3n, to: 8n, coversUntil: T(50) }] });
    assert.equal(chooseBase([b], w, T(10))?.base.id, 'a');
  });
});

describe('Retention', () => {
  const now = new Date('2026-06-30T12:00:00Z');
  const b = (id: string, daysAgo: number, o: Partial<RetentionBackup> = {}): RetentionBackup => ({
    id,
    parentId: null,
    mode: 'physical',
    at: new Date(now.getTime() - daysAgo * 86_400_000).toISOString(),
    startLsn: formatLsn(BigInt(100 - daysAgo) * 16777216n),
    verified: false,
    hold: false,
    pinned: false,
    ...o,
  });
  const ids = (p: { keep: { id: string }[] }) => p.keep.map((k) => k.id).sort();
  it('keeps everything without rules', () =>
    assert.deepEqual(planRetention([b('a', 1), b('b', 99)], {}, 'UTC', now).remove, []));
  it('never breaks an incremental chain', () => {
    const p = planRetention(
      [b('f', 10), b('i1', 9, { parentId: 'f' }), b('i2', 8, { parentId: 'i1' }), b('f2', 1)],
      { keepLast: 2 },
      'UTC',
      now,
    );
    assert.deepEqual(ids(p), ['f', 'f2', 'i1', 'i2']);
  });
  it('removes children before parents', () => {
    const p = planRetention(
      [b('f', 10), b('i1', 9, { parentId: 'f' }), b('i2', 8, { parentId: 'i1' }), b('f2', 1)],
      { keepLast: 1 },
      'UTC',
      now,
    );
    assert.deepEqual(p.remove, ['i2', 'i1', 'f']);
  });
  it('keeps the newest verified backup even when rules expire it', () => {
    const p = planRetention(
      [b('good', 40, { verified: true }), b('x', 20), b('new', 1)],
      { keepLast: 1 },
      'UTC',
      now,
    );
    assert.deepEqual(ids(p), ['good', 'new']);
  });
  it('keeps held and pinned backups with their parents, and their WAL when pinned', () => {
    const p = planRetention(
      [
        b('f', 30),
        b('i', 29, { parentId: 'f', pinned: true }),
        b('h', 50, { hold: true, mode: 'logical', startLsn: null }),
        b('n', 1),
      ],
      { keepLast: 1, pitrDays: 1 },
      'UTC',
      now,
    );
    assert.deepEqual(ids(p), ['f', 'h', 'i', 'n']);
    assert.equal(p.walFloorLsn, formatLsn(71n * 16777216n));
  });
  it('anchors the PITR window at a backup older than its start', () => {
    const p = planRetention(
      [b('d9', 9), b('d8', 8), b('d6', 6), b('d2', 2)],
      { keepLast: 1, pitrDays: 7 },
      'UTC',
      now,
    );
    assert.deepEqual(ids(p), ['d2', 'd6', 'd8']);
    assert.equal(p.walFloorLsn, formatLsn(92n * 16777216n));
  });
  it('applies daily, weekly and monthly buckets in the policy time zone', () => {
    const list = Array.from({ length: 90 }, (_, i) => b(`d${i}`, i));
    const p = planRetention(list, { daily: 7, weekly: 4, monthly: 3 }, 'Asia/Almaty', now);
    assert.ok(p.keep.length >= 10 && p.keep.length <= 14, String(p.keep.length));
    assert.ok(ids(p).includes('d0') && ids(p).includes('d6'));
  });
});

describe('Schedules', () => {
  it('honours time zones and DST', () => {
    assert.equal(
      nextRun('0 2 * * *', 'Asia/Almaty', new Date('2026-01-01T00:00:00Z')).toISOString(),
      '2026-01-01T21:00:00.000Z',
    );
    assert.equal(
      nextRun('30 3 * * *', 'Europe/Berlin', new Date('2026-03-29T00:00:00Z')).toISOString(),
      '2026-03-29T01:30:00.000Z',
    );
    assert.throws(() => nextRun('nope', 'UTC'));
  });
  it('moves runs into the maintenance window, across midnight', () => {
    const w = { days: [1], start: '23:00', end: '02:00' }; // Monday night
    assert.ok(inWindow(new Date('2026-01-06T01:00:00Z'), w, 'UTC'));
    assert.ok(!inWindow(new Date('2026-01-07T01:00:00Z'), w, 'UTC'));
    assert.equal(
      alignToWindow(new Date('2026-01-05T12:00:10Z'), w, 'UTC').toISOString(),
      '2026-01-05T23:00:00.000Z',
    );
  });
});

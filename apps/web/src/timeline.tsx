import { type KeyboardEvent, type PointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import { at, duration, timeZone, useZone } from './lib.tsx';

export interface TimelineData {
  now: string;
  windows: { from: string; to: string; timeline: number; backupIds: string[] }[];
  latestRecoverable: string | null;
  backups: {
    id: string;
    mode: string;
    type: string;
    consistent_at: string;
    recoverableUntil: string;
    verification: string;
    stored_bytes: number;
    timeline: number | null;
    gapAt: any;
  }[];
  gaps: { from: string; to: string; reason: string; detected_at: string }[];
  timelines: { timeline: number }[];
}
const ms = (t: string) => Date.parse(t);
const RANGES = [
  ['6 h', 6],
  ['24 h', 24],
  ['7 d', 168],
  ['30 d', 720],
] as const;
export const covers = (d: TimelineData, t: number) => d.windows.some((w) => t >= ms(w.from) && t <= ms(w.to));

/**
 * Drawn only from stored backups and WAL. Time without proof of continuity stays hatched,
 * including the stretch between the last confirmed point and now.
 */
export function Timeline({
  data,
  value,
  onPick,
}: {
  data: TimelineData;
  value: string | null;
  onPick?: (iso: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(900);
  const [zone] = useZone();
  const first = data.backups.length ? ms(data.backups[0]!.consistent_at) : ms(data.now) - 6 * 3600_000;
  const now = ms(data.now);
  const [range, setRange] = useState<number>(
    () => (RANGES.find(([, h]) => now - first < h * 3600_000 * 0.95) ?? RANGES[3])[1],
  );
  const all = now - first < 1.5 * 3600_000 && range === 6;
  const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
  useEffect(() => {
    const o = new ResizeObserver(([e]) => setW(Math.max(280, e!.contentRect.width)));
    if (box.current) o.observe(box.current);
    return () => o.disconnect();
  }, []);
  const span = all ? Math.max(120_000, (now - first) * 1.15) : range * 3600_000;
  const end = now + span * 0.02;
  const start = end - span;
  const x = (t: number) => ((t - start) / (end - start)) * w;
  const inv = (px: number) => start + (px / w) * (end - start);
  const ticks = useMemo(() => {
    const steps = [
      10e3,
      30e3,
      60e3,
      300e3,
      600e3,
      1800e3,
      3600e3,
      3 * 3600e3,
      6 * 3600e3,
      12 * 3600e3,
      86400e3,
      2 * 86400e3,
      5 * 86400e3,
    ];
    const step = steps.find((s) => (end - start) / s <= w / 95) ?? 10 * 86400e3;
    const off = step >= 3600e3 && zone !== 'utc' ? new Date(start).getTimezoneOffset() * 60e3 : 0;
    const out: number[] = [];
    for (let t = Math.ceil((start - off) / step) * step + off; t < end; t += step) if (t > start) out.push(t);
    return { out, step };
  }, [start, end, w, zone]);
  const label = (t: number) =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone(),
      ...(ticks.step >= 86400e3
        ? { day: '2-digit', month: 'short' }
        : ticks.step < 60e3
          ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
          : { hour: '2-digit', minute: '2-digit' }),
    }).format(t);
  const pos = (e: PointerEvent) => {
    const r = box.current!.getBoundingClientRect();
    return Math.min(w, Math.max(0, e.clientX - r.left));
  };
  const near = hover
    ? data.backups.reduce<any>(
        (m, b) =>
          Math.abs(x(ms(b.consistent_at)) - hover.x) < (m ? Math.abs(x(ms(m.consistent_at)) - hover.x) : 9)
            ? b
            : m,
        null,
      )
    : null;
  const sel = value ? ms(value) : null;
  const pick = (t: number) => {
    if (!onPick) return;
    // Snap to a backup under the pointer, otherwise take the exact moment.
    const c = near ? ms(near.consistent_at) : t;
    if (covers(data, c)) onPick(new Date(c).toISOString());
  };
  const key = (e: KeyboardEvent) => {
    if (!onPick || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const t =
      (sel ?? (data.latestRecoverable ? ms(data.latestRecoverable) : now)) +
      (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 60 : 1) * Math.max(1000, span / 1000);
    if (covers(data, t)) onPick(new Date(t).toISOString());
  };
  const H = 104;
  return (
    <div className="tl">
      <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 6 }}>
        {RANGES.map(([l, h]) => (
          <button
            key={h}
            type="button"
            className={`btn sm ${range === h ? '' : 'ghost'}`}
            aria-pressed={range === h}
            onClick={() => setRange(h)}
          >
            {l}
          </button>
        ))}
      </div>
      <div ref={box} style={{ position: 'relative' }}>
        <svg
          viewBox={`0 0 ${w} ${H}`}
          height={H}
          tabIndex={onPick ? 0 : undefined}
          role={onPick ? 'slider' : 'img'}
          {...(onPick && {
            'aria-valuemin': start,
            'aria-valuemax': now,
            'aria-valuenow': sel ?? now,
            'aria-valuetext': value ? at(value, { seconds: true }) : 'No moment selected',
          })}
          aria-label={`Recovery timeline. ${data.windows.length} recoverable windows. ${data.latestRecoverable ? `Latest recoverable point ${at(data.latestRecoverable)}` : 'Nothing is recoverable yet'}`}
          onPointerMove={(e) => {
            const px = pos(e);
            setHover({ x: px, t: inv(px) });
          }}
          onPointerLeave={() => setHover(null)}
          onClick={(e) => pick(inv(pos(e as any)))}
          onKeyDown={key}
        >
          <defs>
            <pattern
              id="hatch"
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="6" height="6" fill="var(--sunken)" />
              <path d="M0 0v6" stroke="var(--line-strong)" strokeWidth="1.4" />
            </pattern>
          </defs>
          {ticks.out.map((t) => (
            <g key={t}>
              <line x1={x(t)} x2={x(t)} y1={8} y2={82} stroke="var(--line)" />
              {x(t) > 24 && x(t) < w - 24 && (
                <text x={x(t)} y={98} textAnchor="middle">
                  {label(t)}
                </text>
              )}
            </g>
          ))}
          <rect x={0} y={44} width={w} height={26} rx={4} fill="url(#hatch)" />
          {data.windows.map((v) => {
            const a = Math.max(0, x(ms(v.from)));
            const b = Math.min(w, x(ms(v.to)));
            return b > 0 && a < w ? (
              <g key={v.from}>
                <rect x={a} y={44} width={Math.max(3, b - a)} height={26} rx={3} fill="var(--c1)" />
                {data.windows.length > 1 && b - a > 70 && (
                  <text x={a + 7} y={61} style={{ fill: 'var(--on-accent)', fontWeight: 600 }}>
                    Timeline {v.timeline}
                  </text>
                )}
              </g>
            ) : null;
          })}
          {data.backups.map((b) => {
            const px = x(ms(b.consistent_at));
            if (px < 0 || px > w) return null;
            return (
              <g key={b.id} transform={`translate(${px} 26)`}>
                <line y1={7} y2={18} stroke="var(--text-3)" />
                {b.mode === 'logical' ? (
                  <path d="M0-6L6 0 0 6-6 0z" fill="var(--c3)" stroke="var(--surface)" strokeWidth="1.5" />
                ) : b.type === 'full' ? (
                  <rect
                    x={-5.5}
                    y={-5.5}
                    width={11}
                    height={11}
                    rx={2}
                    fill="var(--c2)"
                    stroke="var(--surface)"
                    strokeWidth="1.5"
                  />
                ) : (
                  <circle r={4.5} fill="var(--surface)" stroke="var(--c2)" strokeWidth="2.5" />
                )}
                {b.verification === 'verified' && (
                  <path d="M-3.5-12l2.5 2.500 4.500-5" fill="none" stroke="var(--good)" strokeWidth="1.8" />
                )}
              </g>
            );
          })}
          <line x1={x(now)} x2={x(now)} y1={36} y2={78} stroke="var(--text-3)" strokeWidth="1.5" />
          {sel !== null && x(sel) >= 0 && x(sel) <= w && (
            <g transform={`translate(${x(sel)} 0)`}>
              <line y1={6} y2={84} stroke="var(--text)" strokeWidth="2" />
              <path d="M-6 0h12l-6 8z" fill="var(--text)" />
            </g>
          )}
          {hover && <line x1={hover.x} x2={hover.x} y1={8} y2={82} stroke="var(--text-2)" strokeWidth="1" />}
        </svg>
        {hover && (
          <div className="tip" style={{ top: 108, left: Math.min(Math.max(0, hover.x - 100), w - 220) }}>
            {near ? (
              <>
                <b>
                  {near.mode} {near.type} backup
                </b>
                <div>{at(near.consistent_at, { seconds: true })}</div>
                <div className="faint">
                  {near.verification === 'verified'
                    ? 'Verified by a test restore'
                    : near.verification === 'failed'
                      ? 'Verification failed'
                      : 'Not verified yet'}
                </div>
              </>
            ) : (
              <>
                <b>{at(new Date(hover.t).toISOString(), { seconds: true })}</b>
                <div className="faint">
                  {hover.t > now
                    ? 'In the future'
                    : covers(data, hover.t)
                      ? onPick
                        ? 'Recoverable – click to select'
                        : 'Recoverable'
                      : data.latestRecoverable && hover.t > ms(data.latestRecoverable)
                        ? 'Not confirmed by storage yet'
                        : hover.t < first
                          ? 'Before the first backup'
                          : 'Not recoverable'}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      <div className="legend">
        <span>
          <svg aria-hidden>
            <rect y="1" width="14" height="10" rx="2" fill="var(--c1)" />
          </svg>
          Recoverable
        </span>
        <span>
          <svg aria-hidden>
            <rect y="1" width="14" height="10" rx="2" fill="url(#hatch)" />
          </svg>
          Not recoverable
        </span>
        <span>
          <svg aria-hidden>
            <rect x="2" y="1" width="10" height="10" rx="2" fill="var(--c2)" />
          </svg>
          Full
        </span>
        <span>
          <svg aria-hidden>
            <circle cx="7" cy="6" r="4" fill="none" stroke="var(--c2)" strokeWidth="2.5" />
          </svg>
          Incremental
        </span>
        {data.backups.some((b) => b.mode === 'logical') && (
          <span>
            <svg aria-hidden>
              <path d="M7 0l6 6-6 6-6-6z" fill="var(--c3)" />
            </svg>
            Logical
          </span>
        )}
        <span>
          <svg aria-hidden>
            <path d="M2 6l3 3 6-7" fill="none" stroke="var(--good)" strokeWidth="2" />
          </svg>
          Verified
        </span>
        {data.latestRecoverable && (
          <span className="num" style={{ marginLeft: 'auto' }}>
            Latest recoverable point: {at(data.latestRecoverable, { seconds: true })} (
            {duration((now - ms(data.latestRecoverable)) / 1000)} behind)
          </span>
        )}
      </div>
    </div>
  );
}

/** One line over time with a target. Missing measurements stay gaps in the line. */
export function LineChart({
  points,
  target,
  format,
  title,
}: {
  points: { at: string; v: number | null }[];
  target: number;
  format: (n: number) => string;
  title: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [i, setI] = useState<number | null>(null);
  useEffect(() => {
    const o = new ResizeObserver(([e]) => setW(Math.max(260, e!.contentRect.width)));
    if (box.current) o.observe(box.current);
    return () => o.disconnect();
  }, []);
  const H = 150;
  const [L, R, T, B] = [58, 14, 12, 22];
  const xs = points.map((p) => ms(p.at));
  const [a, b] = [Math.min(...xs), Math.max(...xs)];
  const max = Math.max(target, ...points.map((p) => p.v ?? 0)) * 1.12;
  const x = (t: number) => L + ((t - a) / Math.max(1, b - a)) * (w - L - R);
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const d = points
    .map((p, n) =>
      p.v === null ? '' : `${n === 0 || points[n - 1]!.v === null ? 'M' : 'L'}${x(xs[n]!)} ${y(p.v)}`,
    )
    .join('');
  const hit = i === null ? null : points[i]!;
  return (
    <figure style={{ margin: 0 }}>
      <div
        ref={box}
        style={{ position: 'relative' }}
        onPointerLeave={() => setI(null)}
        onPointerMove={(e) => {
          const px = e.clientX - box.current!.getBoundingClientRect().left;
          setI(xs.reduce((m, t, n) => (Math.abs(x(t) - px) < Math.abs(x(xs[m]!) - px) ? n : m), 0));
        }}
      >
        <svg
          viewBox={`0 0 ${w} ${H}`}
          height={H}
          width="100%"
          role="img"
          aria-label={title}
          style={{ display: 'block' }}
          className="tlc"
        >
          {[0, max / 2.24, max / 1.12].map((v) => (
            <g key={v}>
              <line x1={L} x2={w - R} y1={y(v)} y2={y(v)} stroke="var(--line)" />
              <text x={L - 8} y={y(v) + 4} textAnchor="end" fontSize="11" fill="var(--text-3)">
                {format(v)}
              </text>
            </g>
          ))}
          <line
            x1={L}
            x2={w - R}
            y1={y(target)}
            y2={y(target)}
            stroke="var(--text-2)"
            strokeWidth="1.5"
            strokeDasharray="6 4"
          />
          <text x={w - R} y={y(target) - 5} textAnchor="end" fontSize="11" fill="var(--text-2)">
            Target {format(target)}
          </text>
          <path
            d={d}
            fill="none"
            stroke="var(--c1)"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {points.length < 3 &&
            points.map(
              (p) =>
                p.v !== null && <circle key={p.at} cx={x(ms(p.at))} cy={y(p.v)} r="4" fill="var(--c1)" />,
            )}
          {[xs[0], xs.at(-1)].map(
            (t, n) =>
              t !== undefined &&
              (n === 0 || b > a) && (
                <text
                  key={n}
                  x={x(t)}
                  y={H - 5}
                  textAnchor={n ? 'end' : 'start'}
                  fontSize="11"
                  fill="var(--text-3)"
                >
                  {at(new Date(t).toISOString())}
                </text>
              ),
          )}
          {hit && hit.v !== null && (
            <g>
              <line x1={x(ms(hit.at))} x2={x(ms(hit.at))} y1={T} y2={H - B} stroke="var(--line-strong)" />
              <circle
                cx={x(ms(hit.at))}
                cy={y(hit.v)}
                r="5"
                fill="var(--c1)"
                stroke="var(--surface)"
                strokeWidth="2"
              />
            </g>
          )}
        </svg>
        {hit && (
          <div className="tip" style={{ top: 4, left: Math.min(Math.max(0, x(ms(hit.at)) + 10), w - 190) }}>
            <b>{hit.v === null ? 'No recoverable point' : format(hit.v)}</b>
            <div className="faint">{at(hit.at)}</div>
          </div>
        )}
      </div>
    </figure>
  );
}

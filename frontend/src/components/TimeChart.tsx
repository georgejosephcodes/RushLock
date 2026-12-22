import { useState, type PointerEvent } from 'react';
import { clockTime, count } from '../lib/format';
import styles from './TimeChart.module.css';

type Point = { t: number; v: number };
type Props = { title: string; points: Point[]; tone?: 'neutral' | 'pending' };

const W = 600;
const H = 100;

/** Step line, because each value holds until the next poll. */
export function TimeChart({ title, points, tone = 'neutral' }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const last = points.at(-1);
  if (!last || points.length < 2) {
    return (
      <figure className={styles.figure}>
        <figcaption>{title}</figcaption>
        <p className={styles.empty}>Collecting the first readings…</p>
      </figure>
    );
  }

  const values = points.map((point) => point.v);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const start = points[0].t;
  const x = (t: number) => ((t - start) / (last.t - start)) * W;
  // A flat series sits in the middle.
  const y = (v: number) => (high === low ? H / 2 : H - ((v - low) / (high - low)) * H);
  const path = points.map(({ t, v }, i) => (i ? `H${x(t).toFixed(1)}V${y(v).toFixed(1)}` : `M0,${y(v).toFixed(1)}`));
  const shown = hover === null ? null : points[Math.min(hover, points.length - 1)];

  const track = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const t = start + ((event.clientX - box.left) / box.width) * (last.t - start);
    const after = points.findIndex((point) => point.t > t);
    setHover(after < 0 ? points.length - 1 : Math.max(0, after - 1));
  };

  return (
    <figure className={styles.figure} data-tone={tone}>
      <figcaption>
        {title}
        <strong>{count((shown ?? last).v)}</strong>
        <span>{shown ? clockTime(shown.t) : 'now'}</span>
      </figcaption>
      <div className={styles.row}>
        <div className={styles.scale} aria-hidden="true">
          <span>{high === low ? '' : count(high)}</span>
          <span>{high === low ? count(high) : ''}</span>
          <span>{high === low ? '' : count(low)}</span>
        </div>
        <div className={styles.plot} onPointerMove={track} onPointerLeave={() => setHover(null)}>
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${title}: ${count(last.v)} now, between ${count(low)} and ${count(high)} since this page opened`}
          >
            <path d={path.join('')} />
          </svg>
          {shown && (
            <i
              className={styles.cursor}
              style={{ left: `${(x(shown.t) / W) * 100}%`, '--y': `${y(shown.v)}%` } as React.CSSProperties}
            />
          )}
        </div>
      </div>
      <div className={styles.times} aria-hidden="true">
        <span>{clockTime(start)}</span>
        <span>{clockTime(last.t)}</span>
      </div>
    </figure>
  );
}

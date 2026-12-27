import { memo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { clockTime, count } from '../lib/format';
import styles from './TimeChart.module.css';

type Point = { t: number; v: number };
type Props = { title: string; points: Point[]; tone?: 'neutral' | 'pending' };

const W = 600;
const H = 100;

/** Step line, because each value holds until the next poll. */
export const TimeChart = memo(function TimeChart({ title, points, tone = 'neutral' }: Props) {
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
  const span = Math.max(1, last.t - start);
  const x = (t: number) => ((t - start) / span) * W;
  // A flat series sits in the middle.
  const y = (v: number) => (high === low ? H / 2 : H - ((v - low) / (high - low)) * H);
  const path = points.map(({ t, v }, i) => (i ? `H${x(t).toFixed(1)}V${y(v).toFixed(1)}` : `M0,${y(v).toFixed(1)}`));
  const linePath = path.join('');
  const areaPath = `${linePath}V${H}H0Z`;
  const shown = hover === null ? null : points[Math.min(hover, points.length - 1)];

  const track = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const t = start + ((event.clientX - box.left) / box.width) * span;
    const after = points.findIndex((point) => point.t > t);
    setHover(after < 0 ? points.length - 1 : Math.max(0, after - 1));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setHover((idx) => (idx === null ? points.length - 1 : Math.max(0, idx - 1)));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setHover((idx) => (idx === null ? 0 : Math.min(points.length - 1, idx + 1)));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHover(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setHover(points.length - 1);
    } else if (event.key === 'Escape') {
      setHover(null);
    }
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
        <div
          className={styles.plot}
          tabIndex={0}
          role="slider"
          aria-label={`${title} history`}
          aria-valuemin={0}
          aria-valuemax={points.length - 1}
          aria-valuenow={hover ?? points.length - 1}
          aria-valuetext={`${count((shown ?? last).v)} at ${clockTime((shown ?? last).t)}`}
          onPointerMove={track}
          onPointerLeave={() => setHover(null)}
          onBlur={() => setHover(null)}
          onKeyDown={onKeyDown}
        >
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path d={areaPath} className={styles.area} />
            <path d={linePath} />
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
});

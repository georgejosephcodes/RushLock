import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { GAP_MS, HOP_MS, links, moveMs, nodes, steps, type NodeId, type Step } from '../lib/story';
import { Icon } from './Icon';
import { Legend } from './Legend';
import styles from './Story.module.css';

const WIDE = { w: 180, h: 100, gapAlong: 110, gapLane: 40 };
const TALL = { w: 165, h: 84, gapAlong: 72, gapLane: 20 };
const READING_MS = 6500;
const UNIT = { free: 'For sale', held: 'On hold', sold: 'Sold' };

const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

const narrow = matchMedia('(max-width: 68rem)');
const onNarrow = (change: () => void) => {
  narrow.addEventListener('change', change);
  return () => narrow.removeEventListener('change', change);
};

/** Boxes and lines in drawing units. A tall drawing runs from top to bottom. */
function layout(tall: boolean) {
  const { w, h, gapAlong, gapLane } = tall ? TALL : WIDE;
  const box = (id: NodeId) => {
    const { along, lane, lanes = 1 } = nodes[id];
    const across = tall ? w : h;
    const main = along * ((tall ? h : w) + gapAlong);
    const cross = lane * (across + gapLane);
    const thick = lanes * across + (lanes - 1) * gapLane;
    return tall ? { x: cross, y: main, w: thick, h } : { x: main, y: cross, w, h: thick };
  };
  /** From the edge of one box to the edge of the next, in the lane of the box that is not Redis. */
  const line = (from: NodeId, to: NodeId) => {
    const [a, b] = [box(from), box(to)];
    const lane = from === 'redis' ? b : a;
    const forward = nodes[to].along > nodes[from].along;
    if (tall) {
      const x = lane.x + lane.w / 2;
      return { x1: x, y1: forward ? a.y + a.h : a.y, x2: x, y2: forward ? b.y : b.y + b.h };
    }
    const y = lane.y + lane.h / 2;
    return { x1: forward ? a.x + a.w : a.x, y1: y, x2: forward ? b.x : b.x + b.w, y2: y };
  };
  const width = tall ? 2 * w + gapLane : 4 * w + 3 * gapAlong;
  const height = tall ? 4 * h + 3 * gapAlong : 2 * h + gapLane;
  return { box, line, width, height };
}

/** Every dot of a step, with the moment it leaves. */
function dotsOf(step: Step) {
  let start = 0;
  return step.moves.flatMap((move) => {
    const began = start;
    start += moveMs(move);
    return move.dots.flatMap((tone, n) =>
      move.path.slice(1).map((to, hop) => ({ tone, from: move.path[hop], to, delay: began + n * GAP_MS + hop * HOP_MS })),
    );
  });
}

export function Story() {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(() => !calm());
  /** Units change when the first move reaches Redis. */
  const [arrived, setArrived] = useState(true);
  const tall = useSyncExternalStore(onNarrow, () => narrow.matches);

  const step = steps[index];
  const last = index === steps.length - 1;
  const units = arrived ? step.units : steps[index - 1].units;
  const { box, line, width, height } = layout(tall);

  const go = (next: number) => {
    setIndex(next);
    setArrived(next === 0 || calm());
  };

  useEffect(() => {
    if (arrived) return;
    const timer = setTimeout(() => setArrived(true), step.moves[0] ? moveMs(step.moves[0]) : 0);
    return () => clearTimeout(timer);
  }, [step, arrived]);

  useEffect(() => {
    if (!playing) return;
    const moving = step.moves.reduce((sum, move) => sum + moveMs(move), 0);
    const timer = setTimeout(() => (last ? setPlaying(false) : go(index + 1)), Math.max(READING_MS, moving + 2000));
    return () => clearTimeout(timer);
  }, [index, playing]);

  const manual = (next: number) => {
    setPlaying(false);
    go(next);
  };

  const used = new Set(step.moves.flatMap(({ path }) => path.slice(1).flatMap((to, i) => [`${path[i]}>${to}`, `${to}>${path[i]}`])));

  return (
    <section aria-labelledby="story-title">
      <h2 id="story-title">How it works: six buyers, two units</h2>
      <div className={styles.top}>
        {/* Announced only when the reader moves, not while it plays. */}
        <div className={styles.caption} aria-live={playing ? 'off' : 'polite'}>
          <p className="muted small">
            Step {index + 1} of {steps.length}
          </p>
          <h3>{step.title}</h3>
          <p>{step.text}</p>
        </div>
        <div className={styles.controls}>
          <button type="button" className="button" disabled={index === 0} onClick={() => manual(index - 1)}>
            Back
          </button>
          <button type="button" className="button" disabled={last} onClick={() => manual(index + 1)}>
            Next
          </button>
          <button
            type="button"
            className="button primary"
            onClick={() => {
              if (!playing && last) go(0);
              setPlaying(!playing);
            }}
          >
            {!playing && <Icon name="play" />}
            {playing ? 'Pause' : last ? 'Play again' : 'Play'}
          </button>
        </div>
      </div>

      <div className={styles.diagram} data-tall={tall} style={{ aspectRatio: `${width} / ${height}` }}>
        <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          {links.map(([from, to]) => (
            <line key={from + to} {...line(from, to)} className={styles.link} data-active={used.has(`${from}>${to}`)} />
          ))}
          <g key={index}>
            {dotsOf(step).map(({ tone, from, to, delay }, i) => {
              const { x1, y1, x2, y2 } = line(from, to);
              return (
                <circle
                  key={i}
                  r={7}
                  className={styles.dot}
                  data-tone={tone}
                  style={
                    {
                      '--from': `${x1}px, ${y1}px`,
                      '--to': `${x2}px, ${y2}px`,
                      animationDuration: `${HOP_MS}ms`,
                      animationDelay: `${delay}ms`,
                    } as CSSProperties
                  }
                />
              );
            })}
          </g>
        </svg>
        {(Object.keys(nodes) as NodeId[]).map((id) => {
          const { x, y, w, h } = box(id);
          return (
            <div
              key={id}
              className={styles.node}
              data-node={id}
              data-active={step.active.includes(id)}
              style={{
                left: `${(x * 100) / width}%`,
                top: `${(y * 100) / height}%`,
                width: `${(w * 100) / width}%`,
                height: `${(h * 100) / height}%`,
              }}
            >
              <div>
                <strong>{nodes[id].name}</strong>
                <span>{nodes[id].role}</span>
              </div>
              {id === 'redis' && (
                <ul className={styles.units} aria-label="The two units">
                  {units.map((unit, i) => (
                    <li key={i} data-unit={unit}>
                      {UNIT[unit]}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      <Legend
        title="Dots"
        items={[
          { swatch: 'available', label: 'Request or check' },
          { swatch: 'pending', label: 'Unit on hold' },
          { swatch: 'ok', label: 'Paid' },
          { swatch: 'bad', label: 'Sold out or time ran out' },
          { swatch: 'sync', label: 'Record to save' },
        ]}
      />
    </section>
  );
}

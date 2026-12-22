import { memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import { clockTime, count, duration, millis } from '../lib/format';
import { tally, type Lane, type Outcome, type Run } from '../lib/run';
import { payAll, payFor } from '../lib/simulator';
import { useServerNow } from '../lib/telemetry';
import { Icon } from './Icon';
import { Legend } from './Legend';
import styles from './Lanes.module.css';

type Filter = 'all' | 'reserved' | 'refused';
type Phase = 'queued' | 'sent' | 'answered';

const REPLAY_MS = 6000;

const OUTCOME: Record<Outcome, string> = {
  reserved: 'Reserved',
  soldOut: 'Sold out',
  alreadyReserved: 'Already reserved',
  rateLimited: 'Rate limited',
  notStarted: 'Not started',
  failed: 'Failed',
};

/** Rounds up to four readable steps. */
function axis(elapsed: number) {
  const raw = Math.max(elapsed, 4) / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find((factor) => factor * power >= raw)! * power;
  return { span: step * 4, ticks: [0, 1, 2, 3, 4].map((i) => i * step) };
}

export function Lanes({ run }: { run: Run }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<number | null>(null);
  /** Position on the time axis while replaying. Null shows the present. */
  const [head, setHead] = useState<number | null>(null);
  const frame = useRef(0);

  const totals = tally(run.lanes);
  const { span, ticks } = axis(totals.elapsed);
  const now = useServerNow(totals.held > 0);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const replay = () => {
    cancelAnimationFrame(frame.current);
    const started = performance.now();
    const step = (time: number) => {
      const position = ((time - started) / REPLAY_MS) * totals.elapsed;
      setHead(position < totals.elapsed ? Math.max(0, position) : null);
      if (position < totals.elapsed) frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  };

  const scrub = (value: number) => {
    cancelAnimationFrame(frame.current);
    setHead(value >= totals.elapsed ? null : value);
  };

  const phaseOf = ({ sentAt, ms }: Lane): Phase => {
    if (sentAt === undefined || (head !== null && head < sentAt)) return 'queued';
    if (ms === undefined || (head !== null && head < sentAt + ms)) return 'sent';
    return 'answered';
  };

  const shown = run.lanes.filter((lane) =>
    filter === 'all' ? true : filter === 'reserved' ? lane.outcome === 'reserved' : lane.outcome && lane.outcome !== 'reserved',
  );
  const refused = totals.answered - totals.reserved;
  const payable = run.lanes.filter((lane) => lane.order === 'held').length;
  const filters: [Filter, string][] = [
    ['all', `All ${count(run.lanes.length)}`],
    ['reserved', `Reserved ${count(totals.reserved)}`],
    ['refused', `Refused ${count(refused)}`],
  ];

  return (
    <section aria-labelledby="lanes-title">
      <div className={styles.head}>
        <h2 id="lanes-title">Buyers</h2>
        <div className="choices" role="group" aria-label="Filter buyers">
          {filters.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {label}
            </button>
          ))}
        </div>
        {run.finished && totals.answered > 0 && (
          <div className={styles.replay}>
            <button type="button" className="button compact" onClick={replay}>
              <Icon name="play" size={14} />
              Replay slowly
            </button>
            <input
              type="range"
              min={0}
              max={totals.elapsed}
              step="any"
              value={head ?? totals.elapsed}
              aria-label="Replay position"
              aria-valuetext={millis(head ?? totals.elapsed)}
              onChange={(event) => scrub(Number(event.target.value))}
            />
            <output>{millis(head ?? totals.elapsed)}</output>
          </div>
        )}
        {payable > 0 && (
          <button type="button" className={`button compact ${styles.payAll}`} onClick={() => void payAll()}>
            Pay for all {count(payable)} held
          </button>
        )}
      </div>
      <p className="muted small">
        Bars use one shared time axis, so bars that overlap were in flight together. Times are measured where the requests
        were sent. {head !== null && 'You are viewing a replay of the recorded times.'}
      </p>
      <div className={styles.legends}>
        <Legend
          title="Bars"
          items={[
            { swatch: 'pending', label: 'Waiting for an answer' },
            { swatch: 'ok', label: 'Reserved a unit (202)' },
            { swatch: 'refused', label: 'Refused: sold out or limited (409, 429)' },
            { swatch: 'bad', label: 'Failed: error or no answer' },
          ]}
        />
        <Legend
          title="Orders"
          items={[
            { swatch: 'pending', label: 'Held, with time left to pay' },
            { swatch: 'ok', label: 'Confirmed, paid in time' },
          ]}
        />
      </div>

      <div
        className={`panel ${styles.table}`}
        style={{ '--span': span, '--head': head ?? span } as CSSProperties}
        data-replaying={head !== null}
      >
        <div className={styles.axis} aria-hidden="true">
          <div>
            {ticks.map((tick) => (
              <span key={tick}>{tick === 0 ? '0' : `${count(tick)} ms`}</span>
            ))}
          </div>
        </div>
        <ol>
          {shown.map((lane) => (
            <LaneRow
              key={lane.n}
              lane={lane}
              phase={phaseOf(lane)}
              left={lane.order === 'held' ? Math.max(0, Math.ceil((lane.holdExpiresAt! - now) / 1000)) : 0}
              open={open === lane.n}
              onToggle={setOpen}
            />
          ))}
        </ol>
        {shown.length === 0 && <p className={styles.none}>No buyers in this group.</p>}
      </div>
    </section>
  );
}

type RowProps = {
  lane: Lane;
  phase: Phase;
  /** Whole seconds of hold time left. */
  left: number;
  open: boolean;
  onToggle: (n: number | null) => void;
};

const LaneRow = memo(function LaneRow({ lane, phase, left, open, onToggle }: RowProps) {
  const { outcome, sentAt, ms } = lane;
  const tone = phase !== 'answered' ? 'wait' : outcome === 'reserved' ? 'ok' : outcome === 'failed' ? 'bad' : 'refused';
  const result = phase === 'queued' ? 'Waiting' : phase === 'sent' ? 'Requesting' : OUTCOME[outcome!];
  return (
    <li className={styles.lane} data-tone={tone}>
      <button
        type="button"
        className={styles.buyer}
        aria-expanded={open}
        onClick={() => onToggle(open ? null : lane.n)}
      >
        Buyer {String(lane.n + 1).padStart(3, '0')}
      </button>
      <span className={styles.track} aria-hidden="true">
        {sentAt !== undefined && <i style={{ '--at': sentAt, '--ms': ms ?? 1e9 } as CSSProperties} />}
      </span>
      <span className={styles.result}>
        {phase === 'answered' && <Icon name={outcome === 'reserved' ? 'check' : 'cross'} size={14} />}
        {result}
      </span>
      <span className={styles.status}>{phase === 'answered' && (lane.status || 'none')}</span>
      <span className={styles.time}>{phase === 'answered' && millis(ms!)}</span>
      <span className={styles.order}>
        {phase === 'answered' && lane.orderId && (
          <>
            <code>{lane.orderId.slice(0, 8)}</code>
            <OrderState lane={lane} left={left} />
          </>
        )}
      </span>
      {open && <LaneDetail lane={lane} />}
    </li>
  );
});

function OrderState({ lane, left }: { lane: Lane; left: number }) {
  if (lane.order === 'confirmed') return <span data-state="confirmed">Confirmed</span>;
  if (lane.order === 'expired') return <span>Expired, returned</span>;
  if (lane.order === 'paying') return <span data-state="held">Paying…</span>;
  if (lane.order === 'closed') return <span>Hold closed</span>;
  if (left === 0) return <span data-state="held">Time is up</span>;
  return (
    <>
      <span data-state="held">Held {duration(left * 1000)}</span>
      <button type="button" className={styles.pay} onClick={() => void payFor(lane)}>
        Pay<span className="visually-hidden"> for buyer {lane.n + 1}</span>
      </button>
    </>
  );
}

function LaneDetail({ lane }: { lane: Lane }) {
  const ended =
    lane.order === 'confirmed' ? 'Payment confirmed' : lane.order === 'expired' ? 'Expired, unit returned' : null;
  const rows: [string, string | undefined][] = [
    ['Buyer ID', lane.userId],
    ['Idempotency key', lane.key],
    ['Order ID', lane.orderId],
    ['Request sent', lane.sentAt === undefined ? undefined : `${millis(lane.sentAt)} after the run began`],
    ['API answered', lane.answeredAt && lane.status ? `${clockTime(lane.answeredAt)} with HTTP ${lane.status}` : undefined],
    ['Answer', lane.message],
    ['Live event order:reserved', lane.pushedAt && clockTime(lane.pushedAt)],
    ['Hold ends', lane.holdExpiresAt && clockTime(lane.holdExpiresAt)],
    [ended ?? '', ended && lane.endedAt ? clockTime(lane.endedAt) : undefined],
  ].filter((row): row is [string, string] => Boolean(row[1]));
  return (
    <dl className={styles.detail}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { EventFeed } from '../components/EventFeed';
import { Icon } from '../components/Icon';
import { Lanes } from '../components/Lanes';
import { NumberField } from '../components/NumberField';
import { UnitGrid } from '../components/UnitGrid';
import { clockTime, count, millis } from '../lib/format';
import { tally, verify, type Run } from '../lib/run';
import {
  config,
  DEMO,
  launch,
  launchState,
  LIMITS,
  parseToken,
  run as runStore,
  stop,
  tokenBuyer,
  type Config,
} from '../lib/simulator';
import { connect, socketState } from '../lib/socket';
import { useStore } from '../lib/store';
import { poll, serverNow, telemetry } from '../lib/telemetry';
import styles from './SimulatorPage.module.css';

const PRESETS: { label: string; set: Partial<Config> }[] = [
  { label: 'Last unit', set: { units: 1, buyers: 50, concurrency: 50 } },
  { label: 'Busy drop', set: { units: 20, buyers: 200, concurrency: 100 } },
  { label: 'Full burst', set: { units: 100, buyers: LIMITS.buyers.max, concurrency: LIMITS.concurrency.max } },
];

export function SimulatorPage() {
  const run = useStore(runStore);
  return (
    <div className="page">
      <title>Simulator | RushLock</title>
      <header className="page-head">
        <div>
          <h1>Concurrency simulator</h1>
          <p>
            Send real checkout requests to the API at the same moment and see who gets a unit. Every buyer has their own
            ID and idempotency key.
          </p>
        </div>
      </header>
      <Controls />
      {run ? (
        <>
          <Result key={`result-${run.id}`} run={run} />
          <Lanes key={run.id} run={run} />
        </>
      ) : (
        <p className={styles.empty}>
          Each buyer will appear here as a bar, from the moment the request leaves to the moment the API answers.
        </p>
      )}
      <EventFeed />
    </div>
  );
}

function Controls() {
  const settings = useStore(config);
  const { busy, error } = useStore(launchState);
  const run = useStore(runStore);
  const { items } = useStore(telemetry);
  const socket = useStore(socketState);
  const buyer = useStore(tokenBuyer);
  const update = (change: Partial<Config>) => config.set({ ...settings, ...change });

  // A demo run always gets its own item.
  const demo = DEMO && !buyer;
  const itemId = demo ? null : settings.itemId;
  const chosen = items?.find((item) => item.id === itemId);
  const running = busy && run !== null && !run.finished;

  return (
    <form
      className={`panel ${styles.controls}`}
      aria-label="Simulation settings"
      onSubmit={(event) => {
        event.preventDefault();
        void launch();
      }}
    >
      <div className={styles.top}>
        <div className={styles.item}>
          <label htmlFor="sim-item">Item</label>
          <select
            id="sim-item"
            value={itemId ?? ''}
            disabled={busy || demo}
            onChange={(event) => update({ itemId: event.target.value || null })}
          >
            <option value="">Create a new item for this run</option>
            {items?.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title} ({count(item.available_stock)} of {count(item.total_stock)} left)
              </option>
            ))}
          </select>
        </div>
        <div className={styles.presets} role="group" aria-label="Presets">
          {PRESETS.map(({ label, set }) => (
            <button
              key={label}
              type="button"
              className="button"
              disabled={busy || buyer !== null}
              onClick={() => update({ ...set, itemId: null })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className={styles.fields}>
        <NumberField
          label="Units in stock"
          {...LIMITS.units}
          value={chosen?.available_stock ?? settings.units}
          disabled={busy || itemId !== null}
          onChange={(units) => update({ units })}
        />
        <NumberField
          label="Buyers"
          {...LIMITS.buyers}
          value={buyer ? 1 : settings.buyers}
          disabled={busy || buyer !== null}
          onChange={(buyers) => update({ buyers })}
        />
        <NumberField
          label="Requests at once"
          {...LIMITS.concurrency}
          value={buyer ? 1 : settings.concurrency}
          disabled={busy || buyer !== null}
          onChange={(concurrency) => update({ concurrency })}
        />
        {!itemId && (
          <NumberField
            label="Hold time"
            unit="seconds"
            {...LIMITS.hold}
            value={settings.hold}
            disabled={busy}
            onChange={(hold) => update({ hold })}
          />
        )}
        <NumberField
          label="Payments that fail"
          unit="%"
          {...LIMITS.payFail}
          value={settings.payFail}
          disabled={busy}
          onChange={(payFail) => update({ payFail })}
        />
        <div className={styles.launch}>
          {running ? (
            <button type="button" className="button" onClick={stop}>
              Stop
            </button>
          ) : (
            <button type="submit" className="button primary" disabled={busy}>
              <Icon name="play" />
              {busy ? 'Preparing…' : 'Launch simulation'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <p className="muted small">
        {itemId
          ? 'An existing item keeps its current stock and its own hold time.'
          : demo
            ? 'Each run gets its own item. The API server sends the requests, because a browser cannot open enough connections at once.'
            : 'Each run adds an item to the database. You can delete old ones on the Admin page.'}
        {' '}“Payments that fail” is simulated locally on this page — nothing is sent to the API for declined payments.
        {socket !== 'connected' && !(demo && socket === 'unauthorized') && ' Live events are not connected, so expiries will not appear on their own.'}
      </p>
      <TokenEntry />
    </form>
  );
}

function TokenEntry() {
  const buyer = useStore(tokenBuyer);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');

  if (buyer) {
    return (
      <p className="small">
        Buying as <strong>{buyer.userId}</strong> with a token. One token is one buyer.{' '}
        <button
          type="button"
          className="button compact"
          onClick={() => {
            tokenBuyer.set(null);
            void connect();
          }}
        >
          Remove token
        </button>
      </p>
    );
  }

  const apply = () => {
    const parsed = parseToken(value);
    if (!parsed) return setError('This is not a complete token. Copy all three parts, including the dots.');
    tokenBuyer.set(parsed);
    void connect(parsed.token);
  };

  return (
    <details className={styles.token}>
      <summary>Use a buyer token instead</summary>
      <p className="muted small">
        {DEMO
          ? 'Buy an existing item as one real buyer.'
          : 'Needed when the API has a JWT_SECRET. The run then has one buyer.'}
      </p>
      <div>
        <input
          type="password"
          aria-label="Buyer token"
          aria-invalid={Boolean(error)}
          aria-describedby="token-error"
          autoComplete="off"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setError('');
          }}
        />
        <button type="button" className="button" onClick={apply}>
          Use token
        </button>
      </div>
      <p id="token-error" className={styles.error} aria-live="polite">
        {error}
      </p>
    </details>
  );
}

const VERDICT = {
  waiting: 'Checking against Redis…',
  settling: 'Stock is still moving. Checking again…',
  conserved: 'Every unit is accounted for. Nothing was oversold.',
  mismatch: 'The numbers do not add up.',
};

/** Explains refusals that come from how the API is configured, not from stock. */
function hintFor({ lanes }: Run) {
  if (lanes.some((lane) => lane.status === 401)) {
    return 'The API refused the simulated buyers because it requires signed tokens. Use a buyer token, or run the API without JWT_SECRET.';
  }
  if (lanes.some((lane) => lane.status === 429)) {
    return 'The API limited requests from this computer. To send a larger burst, raise RATE_LIMIT_PER_SECOND in the backend’s .env and restart it.';
  }
  return null;
}

function Result({ run }: { run: Run }) {
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    // Only for a run that is starting, not when returning to this page.
    if (run.finished) return;
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    section.current?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth' });
  }, []);
  const hint = hintFor(run);
  const { metrics, at, polling } = useStore(telemetry);
  const totals = useMemo(() => tally(run.lanes), [run.lanes]);
  const stock = metrics?.items[run.itemId];
  const verdict = verify(run, stock, at, Date.now(), serverNow());
  const settled = verdict === 'conserved' || verdict === 'mismatch';
  const tone = verdict === 'conserved' ? 'ok' : verdict === 'mismatch' ? 'bad' : 'wait';
  const stateLabel = !run.finished ? 'Running' : run.problem ? 'Interrupted' : 'Complete';
  const stateTone = !run.finished ? 'local' : run.problem ? 'stale' : 'live';
  const totalBuyers = run.lanes.length;
  const rejected = totals.soldOut + totals.otherRefused;
  const oversold = Math.max(0, totals.held + totals.confirmed - run.units);
  const throughput = totals.answered > 0 && totals.elapsed > 0 ? Math.round((totals.answered / totals.elapsed) * 1000) : null;
  const pct = (value: number) => `${Math.min(100, (value / Math.max(1, totalBuyers)) * 100)}%`;

  const narrative = !run.finished
    ? `Dispatching ${count(totalBuyers)} concurrent checkout requests to reserve ${count(run.units)} unit${run.units === 1 ? '' : 's'}. Redis executes reserve_stock.lua atomically one request at a time — ${count(totals.answered)} answered so far (${count(totals.reserved)} reserved, ${count(rejected)} rejected).`
    : run.problem
      ? `Run stopped early. ${count(totals.reserved)} request${totals.reserved === 1 ? '' : 's'} already succeeded and hold real inventory; check the equation below against Redis.`
      : `Burst finished in ${millis(totals.elapsed)} (peak ${count(totals.peak)} in flight). Redis granted ${count(totals.reserved)} hold${totals.reserved === 1 ? '' : 's'} and refused ${count(rejected)} request${rejected === 1 ? '' : 's'} without touching PostgreSQL on the hot path.${totals.confirmed > 0 ? ` ${count(totals.confirmed)} confirmed.` : ''}${totals.expired > 0 ? ` ${count(totals.expired)} expired and returned to stock.` : ''}`;

  const facts = [
    { label: 'Reserved (202)', value: count(totals.reserved), tone: 'ok' as const },
    { label: 'Rejected (409/429)', value: count(rejected), tone: undefined },
    { label: 'Oversold units', value: count(oversold), tone: oversold > 0 ? ('bad' as const) : ('ok' as const) },
    { label: 'Server errors / failed', value: count(totals.failed), tone: totals.failed > 0 ? ('bad' as const) : undefined },
    { label: 'Throughput', value: throughput === null ? '–' : `${count(throughput)} req/s`, tone: undefined },
    { label: 'Median (p50)', value: totals.p50 === null ? '–' : millis(totals.p50), tone: undefined },
    { label: 'Tail (p99)', value: totals.p99 === null ? '–' : millis(totals.p99), tone: undefined },
    { label: 'Most in flight', value: count(totals.peak), tone: undefined },
  ];

  return (
    <section ref={section} className={`panel ${styles.result}`} aria-labelledby="result-title">
      <div className={styles.resultHead}>
        <h2 id="result-title">{run.itemTitle}</h2>
        <span className="badge" data-tone={stateTone}>
          {stateLabel}
        </span>
        {at > 0 && <span className="muted small">Redis checked at {clockTime(at)}</span>}
        <button
          type="button"
          className={`button compact ${styles.recheck}`}
          disabled={polling}
          onClick={() => void poll({ force: true })}
        >
          Re-check Redis
        </button>
      </div>

      <p className={styles.narrative} aria-live="polite">
        {narrative}
      </p>

      <div
        className={styles.progress}
        role="progressbar"
        aria-label="Simulation request progress"
        aria-valuemin={0}
        aria-valuemax={totalBuyers}
        aria-valuenow={totals.answered}
        aria-valuetext={`${count(totals.answered)} of ${count(totalBuyers)} answered`}
      >
        {totals.reserved > 0 && <span data-tone="ok" style={{ width: pct(totals.reserved) }} />}
        {rejected > 0 && <span data-tone="refused" style={{ width: pct(rejected) }} />}
        {totals.failed > 0 && <span data-tone="bad" style={{ width: pct(totals.failed) }} />}
        {totals.inFlight > 0 && <span data-tone="wait" style={{ width: pct(totals.inFlight) }} />}
      </div>
      {run.problem && <p className={styles.error}>{run.problem}</p>}
      {hint && <p className={styles.error}>{hint}</p>}
      <div className={styles.outcome}>
        <div>
          <dl className={styles.equation}>
            <div data-tone="available">
              <dd>{settled ? count(stock!) : '…'}</dd>
              <dt>available</dt>
            </div>
            <span aria-hidden="true">+</span>
            <div data-tone="held">
              <dd>{count(totals.held)}</dd>
              <dt>held</dt>
            </div>
            <span aria-hidden="true">+</span>
            <div data-tone="confirmed">
              <dd>{count(totals.confirmed)}</dd>
              <dt>confirmed</dt>
            </div>
            <span aria-hidden="true">{verdict === 'mismatch' ? '≠' : '='}</span>
            <div>
              <dd>{count(run.units)}</dd>
              <dt>initial stock</dt>
            </div>
          </dl>
          <p className={styles.verdict} data-tone={tone} role="status">
            <Icon name={tone === 'ok' ? 'check' : tone === 'bad' ? 'cross' : 'clock'} />
            {VERDICT[verdict]}
            {verdict === 'mismatch' && !run.ownsItem && ' Someone else may be buying this item too.'}
          </p>
          <p className="muted small">
            {count(totals.answered)} of {count(totalBuyers)} answered in {totals.answered ? millis(totals.elapsed) : '–'}
            {totals.expired > 0 ? ` · ${count(totals.expired)} reclaimed after hold expiry` : ''}
            {totals.declined > 0 ? ` · ${count(totals.declined)} locally declined (still held)` : ''}
          </p>
        </div>
        <UnitGrid run={run} />
      </div>
      <dl className={styles.facts}>
        {facts.map(({ label, value, tone: factTone }) => (
          <div key={label} data-tone={factTone}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

import { useState, type CSSProperties } from 'react';
import { Link } from 'react-router';
import { Legend } from '../components/Legend';
import { clockTime, count } from '../lib/format';
import { useStore } from '../lib/store';
import { flows, links, parts, scripts, type Part } from '../lib/system';
import { redisStock, telemetry } from '../lib/telemetry';
import styles from './SystemPage.module.css';

const COLUMN = 260;
const ROW = 96;
const NODE = { w: 196, h: 56 };

const x = (column: number) => column * COLUMN + NODE.w / 2;
const y = (row: number) => row * ROW + NODE.h / 2;
const WIDTH = 2 * COLUMN + NODE.w;
const HEIGHT = 6 * ROW + NODE.h;

const byId = Object.fromEntries(parts.map((part) => [part.id, part]));

/** Starts and ends each line on the edge of its boxes. */
function draw({ from, to, via = [] }: (typeof links)[number]) {
  const start = byId[from].at;
  const end = byId[to].at;
  const edge = ([column, row]: [number, number], [nextColumn, nextRow]: [number, number]) => {
    // A turn beside the box leaves from its side; a box above or below leaves from top or bottom.
    if (Math.abs(nextColumn - column) > 0.01) {
      return [x(column) + (Math.sign(nextColumn - column) * NODE.w) / 2, y(nextRow)];
    }
    return [x(column), y(row) + (Math.sign(nextRow - row) * NODE.h) / 2];
  };
  const points = [
    edge(start, via[0] ?? end),
    ...via.map(([column, row]) => [x(column), y(row)]),
    edge(end, via.at(-1) ?? start),
  ];
  return points.map(([px, py], i) => `${i ? 'L' : 'M'}${px},${py}`).join('');
}

export function SystemPage() {
  const [selected, setSelected] = useState<Part>(byId.lua);
  const [flow, setFlow] = useState<(typeof flows)[number] | null>(null);

  return (
    <div className="page">
      <title>System | RushLock</title>
      <header className="page-head">
        <div>
          <h1>System</h1>
          <p>Redis decides, the stream remembers and PostgreSQL records. Choose a part to see what it does and how it fails.</p>
        </div>
      </header>

      <section aria-labelledby="map-title">
        <div className={styles.bar}>
          <h2 id="map-title">Architecture</h2>
          <div className="choices" role="group" aria-label="Follow a path">
            {flows.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                aria-pressed={candidate === flow}
                onClick={() => setFlow(candidate === flow ? null : candidate)}
              >
                {candidate.label}
              </button>
            ))}
          </div>
        </div>
        <p className={`muted ${styles.flowText}`} aria-live="polite">
          {flow?.text ?? 'Choose a path to follow it through the system.'}
        </p>
        <div className={styles.legend}>
          <Legend
            title="Lines"
            items={[
              { swatch: 'line', label: 'Data moves this way' },
              { swatch: 'path', label: 'The path you chose' },
            ]}
          />
        </div>
        <div className={styles.layout}>
          <Diagram selected={selected} onSelect={setSelected} active={flow?.links ?? null} />
          <Detail part={selected} />
        </div>
      </section>

      <Lifecycle />
      <Scripts />
    </div>
  );
}

function Scripts() {
  return (
    <section aria-labelledby="scripts-title">
      <h2 id="scripts-title">Atomic Redis Lua scripts</h2>
      <p className={`muted ${styles.flowText}`}>
        All six scripts are loaded into Redis on startup via <code>SCRIPT LOAD</code> and executed with{' '}
        <code>EVALSHA</code> (reloading automatically on <code>NOSCRIPT</code>).
      </p>
      <div className={styles.scroll} tabIndex={0} role="region" aria-label="Redis Lua scripts">
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Script</th>
              <th scope="col">Used for</th>
              <th scope="col">Clock</th>
              <th scope="col">What it guarantees atomically</th>
            </tr>
          </thead>
          <tbody>
            {scripts.map((script) => (
              <tr key={script.file}>
                <th scope="row">
                  <code>{script.file}</code>
                </th>
                <td>{script.purpose}</td>
                <td>{script.clock}</td>
                <td>{script.guarantees}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

type DiagramProps = { selected: Part; onSelect: (part: Part) => void; active: string[] | null };

function Diagram({ selected, onSelect, active }: DiagramProps) {
  const touched = new Set(active?.flatMap((link) => link.split('>')));
  return (
    <div className={styles.diagram} style={{ '--ratio': `${WIDTH} / ${HEIGHT}` } as CSSProperties}>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true">
        <defs>
          {['idle', 'active'].map((name) => (
            <marker key={name} id={`arrow-${name}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto">
              <path d="M0 0.5L7.5 4L0 7.5z" className={styles.arrow} data-active={name === 'active'} />
            </marker>
          ))}
        </defs>
        {/* Active lines are drawn last so that they stay on top. */}
        {[...links]
          .map((link) => ({ link, on: active?.includes(`${link.from}>${link.to}`) ?? false }))
          .sort((a, b) => Number(a.on) - Number(b.on))
          .map(({ link, on }) => (
            <path
              key={`${link.from}>${link.to}`}
              d={draw(link)}
              className={styles.link}
              data-active={on}
              data-dim={active !== null && !on}
              markerEnd={`url(#arrow-${on ? 'active' : 'idle'})`}
            />
          ))}
      </svg>
      {parts.map((part) => (
        <button
          key={part.id}
          type="button"
          className={styles.node}
          aria-pressed={part === selected}
          data-dim={active !== null && !touched.has(part.id)}
          style={
            {
              '--x': `${(part.at[0] * COLUMN * 100) / WIDTH}%`,
              '--y': `${(part.at[1] * ROW * 100) / HEIGHT}%`,
              '--w': `${(NODE.w * 100) / WIDTH}%`,
              '--h': `${(NODE.h * 100) / HEIGHT}%`,
            } as CSSProperties
          }
          onClick={() => onSelect(part)}
        >
          {part.name}
        </button>
      ))}
    </div>
  );
}

function Detail({ part }: { part: Part }) {
  return (
    <div key={part.id} className={`panel ${styles.detail}`} aria-live="polite">
      <h3>{part.name}</h3>
      <p>{part.what}</p>
      <dl>
        <div>
          <dt>Why it exists</dt>
          <dd>{part.why}</dd>
        </div>
        <div>
          <dt>Receives</dt>
          <dd>{part.input}</dd>
        </div>
        <div>
          <dt>Produces</dt>
          <dd>{part.output}</dd>
        </div>
        <div>
          <dt>When something fails</dt>
          <dd>
            <ul>
              {part.failures.map((failure) => (
                <li key={failure}>{failure}</li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt>Source</dt>
          <dd>
            {part.files.map((file) => (
              <code key={file}>{file}</code>
            ))}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function Lifecycle() {
  const { metrics, at, metricsFailed } = useStore(telemetry);
  const show = (value: number | undefined) => (metrics ? count(value ?? 0) : '–');
  return (
    <section aria-labelledby="life-title">
      <div className={styles.bar}>
        <h2 id="life-title">Life of a unit</h2>
        {metrics && (
          <span className="badge" data-tone={metricsFailed ? 'stale' : 'live'}>
            {metricsFailed ? 'Stale' : 'Live'}
          </span>
        )}
      </div>
      <p className={`muted ${styles.flowText}`}>
        A unit is always in exactly one of three places. Numbers are live across all items
        {at > 0 ? ` (read at ${clockTime(at)})` : ''}.
        To follow single orders, open a buyer in the <Link to="/simulator">simulator</Link>.
      </p>
      <div className={styles.life}>
        <State tone="available" name="Available" value={show(metrics ? redisStock(metrics) : 0)} />
        <Move name="Reserve" script="reserve_stock.lua" effect="Stock −1, hold created" />
        <State tone="held" name="Held" value={show(metrics?.pendingHolds)} />
        <Move name="Pay in time" script="claim_hold.lua" effect="Hold removed, stock unchanged" />
        <State tone="confirmed" name="Confirmed" value={show(metrics?.dbOrders.CONFIRMED)} />
        <div className={styles.back}>
          <svg viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true">
            <path d="M99.5 0V22H0.5V0" />
          </svg>
          <i className={styles.head} aria-hidden="true" />
          <Move name="Hold expires" script="reclaim_hold.lua" effect="The held unit goes back: stock +1, and the buyer may try again" />
          <p className="muted small">{show(metrics?.dbOrders.EXPIRED)} holds have ended this way</p>
        </div>
      </div>
    </section>
  );
}

const State = ({ tone, name, value }: { tone: string; name: string; value: string }) => (
  <div className={styles.state} data-tone={tone}>
    <strong>{value}</strong>
    <span>{name}</span>
  </div>
);

const Move = ({ name, script, effect }: { name: string; script: string; effect: string }) => (
  <div className={styles.move}>
    <strong>{name}</strong>
    <i className={styles.line} aria-hidden="true" />
    <code>{script}</code>
    <span>{effect}</span>
  </div>
);

import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EventFeed } from '../components/EventFeed';
import { TimeChart } from '../components/TimeChart';
import { UnitBar } from '../components/UnitBar';
import type { Item } from '../lib/api';
import { clockTime, count, duration, plural } from '../lib/format';
import { config, DEMO, refusedHere } from '../lib/simulator';
import { useStore } from '../lib/store';
import { pendingSync, redisStock, telemetry } from '../lib/telemetry';
import styles from './OperationsPage.module.css';

const FIRST_ITEMS = 8;

export function OperationsPage() {
  const { items, metrics, health, at, samples, metricsFailed } = useStore(telemetry);
  const refused = useStore(refusedHere);
  const { CONFIRMED: confirmed = 0, EXPIRED: expired = 0 } = metrics?.dbOrders ?? {};
  const stock = metrics ? redisStock(metrics) : 0;
  const total = items?.reduce((sum, item) => sum + item.total_stock, 0) ?? 0;
  const lag = metrics && pendingSync(metrics);
  const added = samples.length > 1 ? samples.at(-1)!.stream - samples[0].stream : 0;
  const show = (value: number) => (metrics ? count(value) : '–');

  const readings = [
    { label: 'Reservations', value: show(metrics?.dbOrderCount ?? 0), source: 'All orders saved in PostgreSQL' },
    { label: 'Confirmed orders', value: show(confirmed), source: 'PostgreSQL, status CONFIRMED' },
    { label: 'Expired holds', value: show(expired), source: 'PostgreSQL, status EXPIRED' },
    { label: 'Refused checkouts', value: count(refused), source: 'HTTP answers to this page. The backend keeps no count.' },
    { label: 'Units in Redis', value: show(stock), source: 'Sum of all item stock counters' },
    {
      label: 'Waiting for PostgreSQL',
      value: !metrics ? '–' : lag === null ? 'Unknown' : count(lag),
      source:
        lag === null && metrics
          ? 'Redis and PostgreSQL do not share the same history'
          : 'Derived: stream entries not yet reflected in order rows',
    },
    {
      label: 'Stream entries',
      value: show(metrics?.streamLength ?? 0),
      source: `${count(Math.abs(added))} ${added < 0 ? 'fewer' : 'added'} since this page opened`,
    },
    {
      label: 'API health',
      value: !health ? '–' : health.ok ? `${health.rtt} ms` : 'No answer',
      source: metrics ? `Instance ${health?.instance || 'unknown'}, up ${duration(metrics.uptime * 1000)}` : 'GET /health',
    },
  ];

  return (
    <div className="page">
      <title>Operations | RushLock</title>
      <header className="page-head">
        <div>
          <h1>Operations</h1>
          <p>
            {at === 0
              ? metricsFailed
                ? 'The API has not answered yet. A sleeping server can take up to 20 seconds to wake.'
                : 'Loading live state…'
              : `Live state of Redis, the order stream and PostgreSQL. ${metricsFailed ? 'Out of date, last read' : 'Read'} at ${clockTime(at)}.`}
          </p>
        </div>
        <Link className="button primary" to="/simulator">
          Launch a simulation
        </Link>
      </header>

      <section aria-labelledby="units-title">
        <h2 id="units-title" className="visually-hidden">
          Current inventory
        </h2>
        <p className={styles.hero}>
          <strong>{show(stock)}</strong> of {metrics ? plural(total, 'unit') : '– units'} available
        </p>
        <UnitBar
          parts={[
            { tone: 'available', label: 'Available', value: stock },
            { tone: 'held', label: 'Held, waiting for payment', value: metrics?.pendingHolds ?? 0 },
            { tone: 'confirmed', label: 'Confirmed', value: confirmed },
          ]}
        />
      </section>

      <dl className={styles.readings}>
        {readings.map(({ label, value, source }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className={styles.value}>{value}</dd>
            <dd className={styles.source}>{source}</dd>
          </div>
        ))}
      </dl>

      <div className={styles.live}>
        <section className={`panel ${styles.charts}`} aria-labelledby="charts-title">
          <h2 id="charts-title">Since this page opened</h2>
          <p className="muted small">
            Numbers on the left are the highest and lowest values. Point at a line to read any moment.
          </p>
          <TimeChart title="Units in Redis" points={samples.map(({ t, stock }) => ({ t, v: stock }))} />
          <TimeChart title="Active holds" tone="pending" points={samples.map(({ t, holds }) => ({ t, v: holds }))} />
          <TimeChart title="Stream entries" points={samples.map(({ t, stream }) => ({ t, v: stream }))} />
        </section>
        <EventFeed />
      </div>

      <ItemTable items={items} />
    </div>
  );
}

function ItemTable({ items }: { items: Item[] | null }) {
  const [all, setAll] = useState(false);
  const navigate = useNavigate();
  if (!items) return null;
  const shown = all ? items : items.slice(0, FIRST_ITEMS);

  return (
    <section aria-labelledby="items-title">
      <h2 id="items-title">Items</h2>
      {items.length === 0 ? (
        <p className="muted">No items yet. The simulator creates one for you.</p>
      ) : (
        <>
          <table className={styles.items}>
            <thead>
              <tr>
                <th scope="col">Item</th>
                <th scope="col">Available</th>
                <th scope="col">Total</th>
                <th scope="col">
                  <span className="visually-hidden">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((item) => (
                <tr key={item.id}>
                  <th scope="row">{item.title}</th>
                  <td>{item.available_stock === 0 ? 'Sold out' : count(item.available_stock)}</td>
                  <td>{count(item.total_stock)}</td>
                  <td>
                    {!DEMO && (
                      <button
                        type="button"
                        className="button compact"
                        onClick={() => {
                          config.set({ ...config.get(), itemId: item.id });
                          void navigate('/simulator');
                        }}
                      >
                        Simulate<span className="visually-hidden"> buyers for {item.title}</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length > FIRST_ITEMS && (
            <button type="button" className="button compact" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${count(items.length)}`}
            </button>
          )}
        </>
      )}
    </section>
  );
}

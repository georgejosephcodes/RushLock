import { memo, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EventFeed } from '../components/EventFeed';
import { TimeChart } from '../components/TimeChart';
import { UnitBar } from '../components/UnitBar';
import type { Item } from '../lib/api';
import { clockTime, count, duration, plural } from '../lib/format';
import { config, DEMO, refusedHere } from '../lib/simulator';
import { useStore } from '../lib/store';
import { isMetricsStale, pendingSync, poll, redisStock, telemetry } from '../lib/telemetry';
import styles from './OperationsPage.module.css';

const FIRST_ITEMS = 8;

type ReadingBadge = { label: string; tone: 'live' | 'derived' | 'local' };

export function OperationsPage() {
  const state = useStore(telemetry);
  const { items, metrics, health, at, samples, metricsFailed, polling } = state;
  const refused = useStore(refusedHere);
  const { CONFIRMED: confirmed = 0, EXPIRED: expired = 0 } = metrics?.dbOrders ?? {};
  const stock = metrics ? redisStock(metrics) : 0;
  const total = items?.reduce((sum, item) => sum + item.total_stock, 0) ?? 0;
  const lag = metrics && pendingSync(metrics);
  const added = samples.length > 1 ? samples.at(-1)!.stream - samples[0].stream : 0;
  const stale = isMetricsStale(state);
  const show = (value: number) => (metrics ? count(value) : '–');

  const stockPoints = useMemo(() => samples.map(({ t, stock: v }) => ({ t, v })), [samples]);
  const holdPoints = useMemo(() => samples.map(({ t, holds: v }) => ({ t, v })), [samples]);
  const streamPoints = useMemo(() => samples.map(({ t, stream: v }) => ({ t, v })), [samples]);

  const readings: { label: string; value: string; source: string; badge: ReadingBadge }[] = [
    { label: 'Reservations', value: show(metrics?.dbOrderCount ?? 0), source: 'All orders saved in PostgreSQL', badge: { label: 'Live', tone: 'live' } },
    { label: 'Confirmed orders', value: show(confirmed), source: 'PostgreSQL, status CONFIRMED', badge: { label: 'Live', tone: 'live' } },
    { label: 'Expired holds', value: show(expired), source: 'PostgreSQL, status EXPIRED', badge: { label: 'Live', tone: 'live' } },
    { label: 'Refused checkouts', value: count(refused), source: 'HTTP answers to this page. The backend keeps no count.', badge: { label: 'Local', tone: 'local' } },
    { label: 'Units in Redis', value: show(stock), source: 'Sum of all item stock counters', badge: { label: 'Live', tone: 'live' } },
    {
      label: 'Waiting for PostgreSQL',
      value: !metrics ? '–' : lag === null ? 'Unknown' : count(lag),
      source:
        lag === null && metrics
          ? 'Redis and PostgreSQL do not share the same history'
          : 'Stream entries minus RESERVED + 2 × (CONFIRMED + EXPIRED)',
      badge: { label: 'Derived', tone: 'derived' },
    },
    {
      label: 'Stream entries',
      value: show(metrics?.streamLength ?? 0),
      source: `${count(Math.abs(added))} ${added < 0 ? 'fewer' : 'added'} since this page opened`,
      badge: { label: 'Live', tone: 'live' },
    },
    {
      label: 'API health',
      value: !health ? '–' : health.ok ? `${health.rtt} ms` : 'No answer',
      source: metrics ? `Instance ${health?.instance || 'unknown'}, up ${duration(metrics.uptime * 1000)}` : 'GET /health',
      badge: { label: 'Live', tone: 'live' },
    },
  ];

  const initialLoading = !metrics && !metricsFailed && at === 0;

  return (
    <div className="page">
      <title>Operations | RushLock</title>
      <header className="page-head">
        <div>
          <div className={styles.titleRow}>
            <h1>Operations</h1>
            {metrics && (
              <span className="badge" data-tone={stale ? 'stale' : 'live'}>
                {stale ? 'Stale' : 'Live · 1.5s poll'}
              </span>
            )}
          </div>
          <p>
            {at === 0
              ? metricsFailed
                ? 'The API has not answered yet. A sleeping server can take up to 20 seconds to wake.'
                : 'Loading live state…'
              : `Live state of Redis, the order stream and PostgreSQL. ${metricsFailed ? 'Out of date, last read' : 'Read'} at ${clockTime(at)}.`}
          </p>
        </div>
        <div className={styles.headActions}>
          <button
            type="button"
            className="button"
            disabled={polling}
            onClick={() => void poll({ force: true })}
          >
            {metricsFailed ? 'Retry' : 'Refresh'}
          </button>
          <Link className="button primary" to="/simulator">
            Launch a simulation
          </Link>
        </div>
      </header>

      <section aria-labelledby="units-title">
        <h2 id="units-title" className="visually-hidden">
          Current inventory
        </h2>
        {initialLoading ? (
          <div className={styles.heroSkeleton} role="status" aria-label="Loading inventory">
            <div className="skeleton-line" style={{ width: '18rem', height: '3.25rem' }} />
            <div className="skeleton-line" style={{ height: '1.75rem' }} />
          </div>
        ) : (
          <>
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
          </>
        )}
      </section>

      <dl className={styles.readings}>
        {readings.map(({ label, value, source, badge }) => (
          <div key={label}>
            <dt className={styles.readingLabel}>
              <span>{label}</span>
              <span className="badge" data-tone={badge.tone}>
                {badge.label}
              </span>
            </dt>
            <dd className={styles.value}>{initialLoading ? '…' : value}</dd>
            <dd className={styles.source}>{source}</dd>
          </div>
        ))}
      </dl>

      {metrics && (metrics.checkout || metrics.pgPool || metrics.consumerPending != null || metrics.consumerLag != null) && (
        <section aria-labelledby="diag-title">
          <div className={styles.titleRow}>
            <h2 id="diag-title">API &amp; worker diagnostics</h2>
            <span className="badge" data-tone="live">Measured</span>
          </div>
          <p className="muted small">
            Reported directly by the running API instance. Checkout latency covers the latest {metrics.checkout?.sampleCount ?? 0} requests since boot.
          </p>
          <dl className={styles.diag}>
            {metrics.checkout && (
              <>
                <div>
                  <dt>Checkout p50 / p95 / p99</dt>
                  <dd>
                    {metrics.checkout.latencyMs.p50 == null
                      ? '–'
                      : `${metrics.checkout.latencyMs.p50} / ${metrics.checkout.latencyMs.p95} / ${metrics.checkout.latencyMs.p99} ms`}
                  </dd>
                </div>
                <div>
                  <dt>Checkout requests (instance)</dt>
                  <dd>{count(metrics.checkout.total)}</dd>
                </div>
                <div>
                  <dt>Rate limited (429)</dt>
                  <dd>{count(metrics.checkout.rateLimited)}</dd>
                </div>
              </>
            )}
            {metrics.pgPool && (
              <div>
                <dt>PostgreSQL pool</dt>
                <dd>{metrics.pgPool.total} total · {metrics.pgPool.idle} idle · {metrics.pgPool.waiting} waiting</dd>
              </div>
            )}
            {metrics.consumerPending != null && (
              <div>
                <dt>Stream pending (PEL)</dt>
                <dd>{count(metrics.consumerPending)}</dd>
              </div>
            )}
            {metrics.consumerLag != null && (
              <div>
                <dt>Consumer group lag</dt>
                <dd>{count(metrics.consumerLag)}</dd>
              </div>
            )}
          </dl>
        </section>
      )}

      <div className={styles.live}>
        <section className={`panel ${styles.charts}`} aria-labelledby="charts-title">
          <h2 id="charts-title">Since this page opened</h2>
          <p className="muted small">
            Numbers on the left are the highest and lowest values. Hover or focus a chart and use arrow keys to inspect.
          </p>
          <TimeChart title="Units in Redis" points={stockPoints} />
          <TimeChart title="Active holds" tone="pending" points={holdPoints} />
          <TimeChart title="Stream entries" points={streamPoints} />
        </section>
        <EventFeed />
      </div>

      <ItemTable items={items} />
    </div>
  );
}

const ItemTable = memo(function ItemTable({ items }: { items: Item[] | null }) {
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
});

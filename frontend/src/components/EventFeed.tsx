import { useMemo, useState } from 'react';
import { clearFeed, feed, type FeedKind } from '../lib/feed';
import { clockTime, count } from '../lib/format';
import { useStore } from '../lib/store';
import styles from './EventFeed.module.css';

const FILTERS: { kind: FeedKind | null; label: string }[] = [
  { kind: null, label: 'All' },
  { kind: 'reserved', label: 'Reserved' },
  { kind: 'confirmed', label: 'Confirmed' },
  { kind: 'expired', label: 'Expired' },
  { kind: 'rejected', label: 'Refused' },
  { kind: 'sync', label: 'Database' },
];

export function EventFeed() {
  const events = useStore(feed);
  const [kind, setKind] = useState<FeedKind | null>(null);
  const shown = useMemo(() => (kind ? events.filter((event) => event.kind === kind) : events), [events, kind]);

  return (
    <section className={`panel ${styles.feed}`} aria-labelledby="feed-title">
      <div className={styles.head}>
        <div className={styles.titleBar}>
          <h2 id="feed-title">Event timeline</h2>
          <span className="badge">{count(shown.length)}</span>
          {events.length > 0 && (
            <button type="button" className={`button compact ${styles.clear}`} onClick={clearFeed}>
              Clear
            </button>
          )}
        </div>
        <p className="muted small">Buyers simulated on this page, plus database changes. Newest first. Colors match the filters.</p>
        <div className="choices" role="group" aria-label="Filter events">
          {FILTERS.map((filter) => (
            <button
              key={filter.label}
              type="button"
              aria-pressed={kind === filter.kind}
              onClick={() => setKind(filter.kind)}
            >
              {filter.kind && <i className={styles.swatch} data-kind={filter.kind} aria-hidden="true" />}
              {filter.label}
            </button>
          ))}
        </div>
      </div>
      {shown.length === 0 ? (
        <p className={styles.empty}>
          {kind ? 'No events of this kind yet.' : 'No events yet. Launch a simulation to see orders arrive.'}
        </p>
      ) : (
        <ol className={styles.list} tabIndex={0} aria-label="Events">
          {shown.map((event) => (
            <li key={event.id} className={styles.event} data-kind={event.kind}>
              <time dateTime={new Date(event.at).toISOString()}>{clockTime(event.at)}</time>
              <div>
                <p>
                  <span className={styles.name}>{event.name}</span> {event.detail}
                </p>
                {event.orderId && (
                  <p className={styles.ids}>
                    order {event.orderId.slice(0, 8)}
                    {event.userId && `, ${event.userId}`}
                  </p>
                )}
              </div>
              <span className={styles.source}>{event.source}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

import { useEffect, useState } from 'react';
import { call, type Health, type Item, type Metrics } from './api';
import { report } from './feed';
import { plural } from './format';
import { createStore } from './store';

export type Sample = { t: number; stock: number; holds: number; stream: number };

export type Telemetry = {
  items: Item[] | null;
  metrics: Metrics | null;
  health: { ok: boolean; rtt: number; instance: string } | null;
  /** When the request for the current metrics was sent. */
  at: number;
  metricsFailed: boolean;
  samples: Sample[];
};

const MAX_SAMPLES = 900;

export const telemetry = createStore<Telemetry>({
  items: null,
  metrics: null,
  health: null,
  at: 0,
  metricsFailed: false,
  samples: [],
});

let offset = 0;
export const serverNow = () => Date.now() + offset;

/**
 * Each reservation writes one stream entry. A payment or an expiry writes one more. The stream is
 * never trimmed, and deleting an item removes its rows and entries together, so the difference is what PostgreSQL does not reflect yet.
 * Null when the two stores do not share a history, for example after one was reset.
 */
export function pendingSync({ dbOrders, streamLength }: Metrics): number | null {
  const synced = (dbOrders.RESERVED ?? 0) + 2 * ((dbOrders.CONFIRMED ?? 0) + (dbOrders.EXPIRED ?? 0));
  return streamLength >= synced ? streamLength - synced : null;
}

export const redisStock = (metrics: Metrics) => Object.values(metrics.items).reduce((sum, n) => sum + n, 0);

function reportSync(before: Metrics, after: Metrics) {
  const added = after.dbOrderCount - before.dbOrderCount;
  const confirmed = (after.dbOrders.CONFIRMED ?? 0) - (before.dbOrders.CONFIRMED ?? 0);
  const expired = (after.dbOrders.EXPIRED ?? 0) - (before.dbOrders.EXPIRED ?? 0);
  const parts = [
    added > 0 && plural(added, 'new order'),
    confirmed > 0 && `${confirmed} confirmed`,
    expired > 0 && `${expired} expired`,
  ].filter(Boolean);
  if (parts.length === 0) return;
  report({ kind: 'sync', name: 'PostgreSQL updated', detail: parts.join(', '), source: 'Metrics poll' });
}

export async function poll() {
  const at = Date.now();
  const [health, metrics, items] = await Promise.all([
    call<Health>('/health').then((answer) => ({ ...answer, rtt: Date.now() - at })),
    call<Metrics>('/api/metrics'),
    call<Item[]>('/api/items'),
  ]);

  const serverTime = Date.parse(health.body?.ts ?? '');
  if (Number.isFinite(serverTime)) offset = serverTime - (at + health.rtt / 2);

  const last = telemetry.get();
  // Two polls can overlap; an older answer must not replace a newer one.
  if (at < last.at) return;
  const fresh = metrics.status === 200 ? metrics.body : null;
  if (fresh && last.metrics) reportSync(last.metrics, fresh);

  telemetry.set({
    items: items.status === 200 && Array.isArray(items.body) ? items.body : last.items,
    metrics: fresh ?? last.metrics,
    health: { ok: health.status === 200, rtt: health.rtt, instance: health.body?.instance ?? '' },
    at: fresh ? at : last.at,
    metricsFailed: !fresh,
    samples: fresh
      ? [
          ...last.samples,
          { t: at, stock: redisStock(fresh), holds: fresh.pendingHolds, stream: fresh.streamLength },
        ].slice(-MAX_SAMPLES)
      : last.samples,
  });
}

/** Stock and metrics have no push event, so they are polled while the tab is visible. */
export function useTelemetryPolling() {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const loop = async () => {
      if (!document.hidden) await poll();
      if (!stopped) timer = setTimeout(loop, 1500);
    };
    void loop();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
}

/** Server time that re-renders four times per second, for countdowns. */
export function useServerNow(active: boolean) {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    if (!active) return;
    setNow(serverNow());
    const id = setInterval(() => setNow(serverNow()), 250);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

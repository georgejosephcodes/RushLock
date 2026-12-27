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
  /** When the most recent poll settled (succeeded or failed). */
  lastAttemptAt: number;
  metricsFailed: boolean;
  /** Human-readable reason for the latest metrics failure, if any. */
  metricsError: string | null;
  consecutiveFailures: number;
  polling: boolean;
  samples: Sample[];
};

const MAX_SAMPLES = 900;
export const POLL_INTERVAL_MS = 1500;
export const STALE_AFTER_MS = 6000;

export const telemetry = createStore<Telemetry>({
  items: null,
  metrics: null,
  health: null,
  at: 0,
  lastAttemptAt: 0,
  metricsFailed: false,
  metricsError: null,
  consecutiveFailures: 0,
  polling: false,
  samples: [],
});

let offset = 0;
export const serverNow = () => Date.now() + offset;

let activeController: AbortController | null = null;
let inFlightPoll: Promise<void> | null = null;
let pollSeq = 0;
let skipHealth = false;

export function isMetricsStale(state: Pick<Telemetry, 'at' | 'metricsFailed'>, now = Date.now()): boolean {
  if (state.metricsFailed) return true;
  return state.at > 0 && now - state.at > STALE_AFTER_MS;
}

/**
 * Each reservation writes one stream entry. A payment or an expiry writes one more. The stream is
 * never trimmed, and deleting an item removes its rows and entries together, so the difference is what PostgreSQL does not reflect yet.
 * Null when the two stores do not share a history, for example after one was reset.
 */
export function pendingSync({ dbOrders, streamLength }: Metrics): number | null {
  const synced = (dbOrders.RESERVED ?? 0) + 2 * ((dbOrders.CONFIRMED ?? 0) + (dbOrders.EXPIRED ?? 0));
  return streamLength >= synced ? streamLength - synced : null;
}

export const redisStock = (metrics: Metrics) =>
  Object.values(metrics.items ?? {}).reduce((sum, n) => sum + n, 0);

function isValidMetrics(value: unknown): value is Metrics {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    Boolean(candidate.items) &&
    typeof candidate.items === 'object' &&
    typeof candidate.pendingHolds === 'number' &&
    typeof candidate.dbOrderCount === 'number' &&
    Boolean(candidate.dbOrders) &&
    typeof candidate.dbOrders === 'object' &&
    typeof candidate.streamLength === 'number' &&
    typeof candidate.uptime === 'number'
  );
}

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

function describeMetricsError(status: number, timedOut?: boolean): string {
  if (timedOut) return 'Metrics request timed out.';
  if (status === 0) return 'Could not reach the API.';
  return `Metrics returned HTTP ${status}.`;
}

export function abortPolling() {
  pollSeq++;
  activeController?.abort();
  activeController = null;
  inFlightPoll = null;
  if (telemetry.get().polling) telemetry.set({ ...telemetry.get(), polling: false });
}

export function poll(options: { force?: boolean } = {}): Promise<void> {
  // Prevent overlapping polls during regular intervals.
  if (inFlightPoll && !options.force) return inFlightPoll;
  // A forced poll (manual retry / post-action refresh) cancels the obsolete request.
  if (activeController) activeController.abort();

  const controller = new AbortController();
  const seq = ++pollSeq;
  activeController = controller;
  if (options.force) {
    skipHealth = false;
    telemetry.set({ ...telemetry.get(), polling: true });
  }

  const run = (async () => {
    const at = Date.now();
    try {
      const [health, metrics, items] = await Promise.all([
        skipHealth
          ? Promise.resolve({ status: 0, body: null as Health | null, rtt: 0, aborted: false, timedOut: false })
          : call<Health>('/health', { signal: controller.signal }).then((answer) => ({
              ...answer,
              rtt: Date.now() - at,
            })),
        call<Metrics>('/api/metrics', { signal: controller.signal }).then((answer) => ({
          ...answer,
          rtt: Date.now() - at,
        })),
        call<Item[]>('/api/items', { signal: controller.signal }),
      ]);

      // Ignore aborted or superseded polls so stale answers never overwrite newer ones.
      if (controller.signal.aborted || seq !== pollSeq) return;

      const serverTime = Date.parse(health.body?.ts ?? '');
      if (Number.isFinite(serverTime)) offset = serverTime - (at + health.rtt / 2);

      const last = telemetry.get();
      const fresh = metrics.status === 200 && isValidMetrics(metrics.body) ? metrics.body : null;
      if (fresh && last.metrics) reportSync(last.metrics, fresh);

      // Avoid spamming console with ERR_BLOCKED_BY_CLIENT when an extension blocks /health while /api/metrics works.
      if (!skipHealth && health.status === 0 && !health.aborted && !health.timedOut && fresh) {
        skipHealth = true;
      } else if (health.status === 200) {
        skipHealth = false;
      }

      telemetry.set({
        items: items.status === 200 && Array.isArray(items.body) ? items.body : last.items,
        metrics: fresh ?? last.metrics,
        // Some browsers/extensions block /health (ERR_BLOCKED_BY_CLIENT); a 200 from /api/metrics proves the API is live.
        health:
          health.status === 200
            ? { ok: true, rtt: health.rtt, instance: health.body?.instance ?? '' }
            : fresh
              ? { ok: true, rtt: last.health?.ok ? last.health.rtt : metrics.rtt, instance: last.health?.instance ?? '' }
              : { ok: false, rtt: health.rtt, instance: health.body?.instance ?? '' },
        at: fresh ? at : last.at,
        lastAttemptAt: Date.now(),
        metricsFailed: !fresh,
        metricsError: fresh ? null : describeMetricsError(metrics.status, metrics.timedOut),
        consecutiveFailures: fresh ? 0 : last.consecutiveFailures + 1,
        polling: false,
        samples: fresh
          ? [
              ...last.samples,
              { t: at, stock: redisStock(fresh), holds: fresh.pendingHolds, stream: fresh.streamLength },
            ].slice(-MAX_SAMPLES)
          : last.samples,
      });
    } finally {
      if (seq === pollSeq) {
        activeController = null;
        inFlightPoll = null;
        if (telemetry.get().polling) telemetry.set({ ...telemetry.get(), polling: false });
      }
    }
  })();

  inFlightPoll = run;
  return run;
}

/** Stock and metrics have no push event, so they are polled while the tab is visible. */
export function useTelemetryPolling() {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const schedule = (delay = POLL_INTERVAL_MS) => {
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(() => void loop(), delay);
    };

    const loop = async () => {
      if (!document.hidden) await poll();
      schedule(POLL_INTERVAL_MS);
    };

    const onVisibility = () => {
      if (document.hidden) {
        clearTimeout(timer);
        abortPolling();
      } else if (!stopped) {
        void loop();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    void loop();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      abortPolling();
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

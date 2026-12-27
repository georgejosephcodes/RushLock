import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { abortPolling, isMetricsStale, poll, telemetry } from './telemetry';

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const baseMetrics = (stock = 10, holds = 1, stream = 1) => ({
  items: { item1: stock },
  pendingHolds: holds,
  dbOrderCount: 1,
  dbOrders: { RESERVED: 1 },
  streamLength: stream,
  uptime: 42,
});

describe('telemetry polling', () => {
  beforeEach(() => {
    abortPolling();
    telemetry.set({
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
  });

  afterEach(() => {
    abortPolling();
    vi.restoreAllMocks();
  });

  test('loads health, metrics and items and records samples', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.endsWith('/health')) return okJson({ status: 'ok', instance: 'api-1', ts: new Date().toISOString() });
        if (input.endsWith('/api/metrics')) return okJson(baseMetrics(8, 2, 2));
        return okJson([{ id: 'item1', title: 'Drop', total_stock: 10, available_stock: 8, sale_start_at: '' }]);
      }),
    );

    await poll();
    const state = telemetry.get();
    expect(state.metrics?.pendingHolds).toBe(2);
    expect(state.health?.ok).toBe(true);
    expect(state.metricsFailed).toBe(false);
    expect(state.samples).toHaveLength(1);
    expect(state.samples[0].stock).toBe(8);
  });

  test('prevents overlapping polls when not forced', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.endsWith('/api/metrics')) calls++;
        await gate;
        if (input.endsWith('/health')) return okJson({ status: 'ok', instance: 'api-1', ts: new Date().toISOString() });
        if (input.endsWith('/api/metrics')) return okJson(baseMetrics());
        return okJson([]);
      }),
    );

    const first = poll();
    const second = poll();
    expect(second).toBe(first);
    release();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
  });

  test('forced poll aborts an obsolete request', async () => {
    const signals: AbortSignal[] = [];
    let attempt = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input.endsWith('/api/metrics')) {
          attempt++;
          if (init?.signal) signals.push(init.signal);
          if (attempt === 1) {
            return new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            });
          }
          return okJson(baseMetrics(5, 0, 1));
        }
        if (input.endsWith('/health')) return okJson({ status: 'ok', instance: 'api-1', ts: new Date().toISOString() });
        return okJson([]);
      }),
    );

    const obsolete = poll();
    const fresh = poll({ force: true });
    await Promise.all([obsolete, fresh]);

    expect(signals[0]?.aborted).toBe(true);
    expect(telemetry.get().metrics?.items.item1).toBe(5);
    expect(telemetry.get().polling).toBe(false);
  });

  test('preserves last known metrics and marks stale on failure', async () => {
    let failMetrics = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.endsWith('/api/metrics')) {
          return failMetrics ? okJson({ error: 'boom' }, 500) : okJson(baseMetrics(7, 1, 1));
        }
        if (input.endsWith('/health')) return okJson({ status: 'ok', instance: 'api-1', ts: new Date().toISOString() });
        return okJson([]);
      }),
    );

    await poll();
    expect(isMetricsStale(telemetry.get(), Date.now())).toBe(false);

    failMetrics = true;
    await poll({ force: true });

    const state = telemetry.get();
    expect(state.metrics?.items.item1).toBe(7);
    expect(state.metricsFailed).toBe(true);
    expect(state.metricsError).toContain('HTTP 500');
    expect(state.consecutiveFailures).toBe(1);
    expect(isMetricsStale(state, Date.now())).toBe(true);
  });

  test('marks metrics stale when age exceeds threshold', () => {
    expect(isMetricsStale({ at: 1000, metricsFailed: false }, 1000)).toBe(false);
    expect(isMetricsStale({ at: 1000, metricsFailed: false }, 1000 + 7000)).toBe(true);
  });

  test('keeps API healthy when /health is blocked but /api/metrics returns 200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.endsWith('/health')) throw new TypeError('Failed to fetch');
        if (input.endsWith('/api/metrics')) return okJson(baseMetrics(3, 0, 1));
        return okJson([]);
      }),
    );

    await poll();
    expect(telemetry.get().health?.ok).toBe(true);
    expect(telemetry.get().metricsFailed).toBe(false);

    // Subsequent background polls stop calling blocked /health to keep the console clean.
    const fetchSpy = vi.mocked(fetch);
    const healthCallsBefore = fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/health')).length;
    await poll();
    const healthCallsAfter = fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/health')).length;
    expect(healthCallsAfter).toBe(healthCallsBefore);
  });
});


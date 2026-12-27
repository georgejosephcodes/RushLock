import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { feed, clearFeed } from './feed';
import { type Run } from './run';
import { declineFor, flushNdjson, parseNdjsonChunk, parseToken, payAll, payFor, payingAll, run } from './simulator';

const makeHeldRun = (count = 2): Run => ({
  id: 'run-1',
  itemId: 'item-1',
  itemTitle: 'Drop',
  units: count,
  ownsItem: true,
  finished: true,
  changedAt: 0,
  slots: Array.from({ length: count }, (_, i) => i),
  lanes: Array.from({ length: count }, (_, n) => ({
    n,
    userId: `sim-run-1-${n + 1}`,
    key: `key-${n + 1}`,
    sentAt: 0,
    ms: 10,
    status: 202,
    outcome: 'reserved',
    orderId: `order-${n + 1}`,
    holdExpiresAt: Date.now() + 30_000,
    order: 'held',
  })),
});

describe('simulator', () => {
  beforeEach(() => {
    clearFeed();
    run.set(null);
  });

  afterEach(() => {
    run.set(null);
    vi.restoreAllMocks();
  });

  test('parses chunked NDJSON, skips malformed lines and flushes trailing line', () => {
    const first = parseNdjsonChunk('', '{"n":0,"sentAt":1}\nnot-json\n{"n":1,"st');
    expect(first.lines).toEqual([{ n: 0, sentAt: 1 }]);
    expect(first.rest).toBe('{"n":1,"st');

    const second = parseNdjsonChunk(first.rest, 'atus":202,"body":{}}\n\n{"n":2,"sentAt":3}');
    expect(second.lines).toEqual([{ n: 1, status: 202, body: {} }]);
    expect(flushNdjson(second.rest)).toEqual([{ n: 2, sentAt: 3 }]);
    expect(flushNdjson('bad')).toEqual([]);
  });

  test('parses JWT buyer claims and rejects invalid tokens', () => {
    const payload = btoa(JSON.stringify({ sub: 'buyer-42' })).replace(/=+$/, '');
    expect(parseToken(`Bearer hdr.${payload}.sig`)).toEqual({
      token: `hdr.${payload}.sig`,
      userId: 'buyer-42',
    });
    expect(parseToken('not-a-jwt')).toBeNull();
    expect(parseToken('')).toBeNull();
  });

  test('declineFor simulates local decline without calling the API', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    run.set(makeHeldRun(1));

    const result = declineFor(run.get()!.lanes[0]);
    expect(result).toBe('declined');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(run.get()!.lanes[0].declined).toBe(true);
    expect(run.get()!.lanes[0].order).toBe('held');
    expect(feed.get()[0].source).toBe('Simulator');
  });

  test('payFor confirms on 200, closes on 410 and stays safe if run is cleared', async () => {
    let status = 200;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({}), { status })),
    );

    run.set(makeHeldRun(2));
    expect(await payFor(run.get()!.lanes[0])).toBe('confirmed');
    expect(run.get()!.lanes[0].order).toBe('confirmed');

    status = 410;
    expect(await payFor(run.get()!.lanes[1])).toBe('closed');
    expect(run.get()!.lanes[1].order).toBe('closed');

    // Run deleted mid-payment should not crash.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        run.set(null);
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    run.set(makeHeldRun(1));
    expect(await payFor(run.get()!.lanes[0])).toBe('confirmed');
    expect(run.get()).toBeNull();
  });

  test('payAll prevents duplicate concurrent submissions', async () => {
    let payCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        payCalls++;
        await gate;
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    run.set(makeHeldRun(2));
    const first = payAll();
    const second = payAll();
    expect(payingAll.get()).toBe(true);
    release();
    await Promise.all([first, second]);
    expect(payingAll.get()).toBe(false);
    expect(payCalls).toBe(2);
  });
});


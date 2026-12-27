import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { deleteItems, isDead, isOld, isSimulation, lock, session, setTotalStock, taken, type AdminItem } from './admin';
import { config, run, SIMULATED } from './simulator';

const item = (overrides: Partial<AdminItem> = {}): AdminItem => ({
  id: '00000000-0000-0000-0000-000000000001',
  title: 'Drop 1',
  description: SIMULATED,
  total_stock: 10,
  created_at: new Date().toISOString(),
  stock: 4,
  held: 0,
  confirmed: 6,
  expired: 0,
  ...overrides,
});

describe('admin helpers', () => {
  beforeEach(() => {
    session.set({ token: 'sess-123', expiresAt: Date.now() + 3_600_000, notice: '' });
    run.set(null);
    config.set({ ...config.get(), itemId: null });
  });

  afterEach(() => {
    lock();
    vi.restoreAllMocks();
  });

  test('classifies simulations, dead items, old items and taken stock', () => {
    expect(isSimulation(item())).toBe(true);
    expect(isSimulation(item({ description: 'Manual' }))).toBe(false);
    expect(isDead(item({ stock: 0, held: 0 }))).toBe(true);
    expect(isDead(item({ stock: null, held: 0 }))).toBe(true);
    expect(isDead(item({ stock: 0, held: 1 }))).toBe(false);
    expect(isOld(item({ created_at: new Date(Date.now() - 90_000_000).toISOString() }), Date.now())).toBe(true);
    expect(taken(item({ total_stock: 10, stock: 3 }))).toBe(7);
  });

  test('setTotalStock returns structured server errors and locks on 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/stock')) {
          return new Response(JSON.stringify({ status: 'BELOW_TAKEN', error: 'too low' }), { status: 409 });
        }
        return new Response(JSON.stringify({}), { status: 503 });
      }),
    );

    const low = await setTotalStock('item-1', 2);
    expect(low.ok).toBe(false);
    if (!low.ok) {
      expect(low.code).toBe('BELOW_TAKEN');
      expect(low.error).toContain('held or sold');
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        new Response(JSON.stringify({}), { status: input.includes('/stock') ? 401 : 200 }),
      ),
    );
    const expired = await setTotalStock('item-1', 20);
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.expired).toBe(true);
    expect(session.get().token).toBeNull();
    expect(session.get().notice).toContain('session has ended');
  });

  test('deleteItems chunks requests by 500 and clears active simulator item', async () => {
    const ids = Array.from({ length: 502 }, (_, i) => `id-${i}`);
    run.set({
      id: 'r',
      itemId: 'id-0',
      itemTitle: 't',
      units: 1,
      ownsItem: true,
      finished: true,
      changedAt: 0,
      lanes: [],
      slots: [],
    });
    config.set({ ...config.get(), itemId: 'id-501' });

    const batchSizes: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input.includes('/items/delete')) {
          const body = JSON.parse(String(init?.body)) as { ids: string[] };
          batchSizes.push(body.ids.length);
          return new Response(JSON.stringify({ deleted: { items: body.ids.length } }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    const result = await deleteItems(ids);
    expect(batchSizes).toEqual([500, 2]);
    expect(result).toEqual({ items: 502, complete: true });
    expect(run.get()).toBeNull();
    expect(config.get().itemId).toBeNull();
  });
});

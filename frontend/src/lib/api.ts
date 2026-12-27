/** Empty when the frontend and the API share one origin, as in development. */
export const API_ORIGIN = (import.meta.env.VITE_API_ORIGIN ?? '').replace(/\/+$/, '');

export type Item = {
  id: string;
  title: string;
  total_stock: number;
  available_stock: number;
  sale_start_at: string;
};

export type Metrics = {
  items: Record<string, number>;
  pendingHolds: number;
  dbOrderCount: number;
  dbOrders: Partial<Record<'RESERVED' | 'CONFIRMED' | 'EXPIRED' | 'CANCELLED', number>>;
  streamLength: number;
  uptime: number;
  /** Optional additive fields exposed by newer API builds (never fabricated). */
  consumerPending?: number | null;
  consumerLag?: number | null;
  pgPool?: { total: number; idle: number; waiting: number };
  checkout?: {
    scope: string;
    total: number;
    reserved: number;
    soldOut: number;
    alreadyReserved: number;
    rateLimited: number;
    errors: number;
    sampleCount: number;
    latencyMs: { p50: number | null; p95: number | null; p99: number | null };
  };
};

export type Health = { status: string; instance: string; ts: string };

/** status 0 means that no usable answer arrived. */
export type Answer<T> = { status: number; body: T | null; aborted?: boolean; timedOut?: boolean };

const DEFAULT_TIMEOUT_MS = 20_000;

export async function call<T>(path: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Answer<T>> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    // 20 s covers a cold start on a sleeping host.
    const response = await fetch(API_ORIGIN + path, { cache: 'no-store', ...init, signal });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) as T };
    } catch {
      return { status: response.ok ? 0 : response.status, body: null };
    }
  } catch {
    if (init.signal?.aborted) return { status: 0, body: null, aborted: true };
    if (timeout.aborted) return { status: 0, body: null, timedOut: true };
    return { status: 0, body: null };
  }
}

export type Buyer = { userId: string; token?: string };

/** The API reads x-dev-user-id only in development or next to a demo token, which covers many buyers. */
const authHeaders = ({ userId, token }: Buyer): Record<string, string> => ({
  'x-dev-user-id': userId,
  ...(token && { Authorization: `Bearer ${token}` }),
});

export const checkout = (buyer: Buyer, itemId: string, key: string) =>
  call<Record<string, unknown>>('/api/orders/checkout', {
    method: 'POST',
    headers: { ...authHeaders(buyer), 'Content-Type': 'application/json', 'X-Idempotency-Key': key },
    body: JSON.stringify({ itemId }),
  });

export const pay = (buyer: Buyer, orderId: string) =>
  call<{ confirmedAt?: string }>(`/api/orders/${orderId}/pay`, { method: 'POST', headers: authHeaders(buyer) });

/** A public demo's run: its own item, and a token for buyers named `sim-<id>-…`. */
export const createDemoRun = (units: number, hold: number) =>
  call<{ id: string; token: string; item: Item }>('/api/demo/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ units, hold }),
  });

export const createItem = (title: string, description: string, totalStock: number, holdTtlSeconds: number) =>
  call<Item>('/api/items', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      description,
      priceCents: 100,
      totalStock,
      saleStartAt: new Date(Date.now() - 3_600_000).toISOString(),
      holdTtlSeconds,
    }),
  });

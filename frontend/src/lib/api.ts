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
};

export type Health = { status: string; instance: string; ts: string };

/** status 0 means that no usable answer arrived. */
export type Answer<T> = { status: number; body: T | null };

export async function call<T>(path: string, init: RequestInit = {}): Promise<Answer<T>> {
  try {
    // 20 s covers a cold start on a sleeping host.
    const response = await fetch(path, { cache: 'no-store', ...init, signal: AbortSignal.timeout(20_000) });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) as T };
    } catch {
      return { status: response.ok ? 0 : response.status, body: null };
    }
  } catch {
    return { status: 0, body: null };
  }
}

export type Buyer = { userId: string; token?: string };

const authHeaders = ({ userId, token }: Buyer): Record<string, string> =>
  token ? { Authorization: `Bearer ${token}` } : { 'x-dev-user-id': userId };

export const checkout = (buyer: Buyer, itemId: string, key: string) =>
  call<Record<string, unknown>>('/api/orders/checkout', {
    method: 'POST',
    headers: { ...authHeaders(buyer), 'Content-Type': 'application/json', 'X-Idempotency-Key': key },
    body: JSON.stringify({ itemId }),
  });

export const pay = (buyer: Buyer, orderId: string) =>
  call<{ confirmedAt?: string }>(`/api/orders/${orderId}/pay`, { method: 'POST', headers: authHeaders(buyer) });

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

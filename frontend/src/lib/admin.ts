import { call } from './api';
import { config, run, SIMULATED } from './simulator';
import { createStore } from './store';
import { poll } from './telemetry';

export type AdminItem = {
  id: string;
  title: string;
  description: string | null;
  total_stock: number;
  created_at: string;
  /** Null when Redis has no counter for the item. */
  stock: number | null;
  held: number;
  confirmed: number;
  expired: number;
};

export type SecurityReport = {
  environment: string;
  checks: {
    id: string;
    title: string;
    state: 'ok' | 'warn';
    now: string;
    how: string;
    action: string | null;
    file: string;
  }[];
};

/** The session token is kept in memory only, so a reload locks the page again. */
export const session = createStore<{ token: string | null; notice: string }>({ token: null, notice: '' });

export const lock = (notice = '') => session.set({ token: null, notice });

export const openSession = (code: string) =>
  call<{ token?: string; status?: string; retryAfter?: number }>('/api/admin/session', {
    method: 'POST',
    // Headers cannot carry other characters. Encoding them makes the API answer "wrong code".
    headers: { 'x-access-code': /^[\x20-\x7e]+$/.test(code) ? code : encodeURIComponent(code) },
  });

/** Null means that the request failed. An ended session also locks the page. */
async function request<T>(path: string, body?: object): Promise<T | null> {
  const answer = await call<T>(`/api/admin${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${session.get().token}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (answer.status === 401) lock('Your session has ended. Enter the code again.');
  return answer.status === 200 ? answer.body : null;
}

export const getItems = () => request<AdminItem[]>('/items');
export const getSecurityReport = () => request<SecurityReport>('/security');

const PER_REQUEST = 500;

/** Returns how many items were deleted, and whether every request succeeded. */
export async function deleteItems(ids: string[]): Promise<{ items: number; complete: boolean }> {
  let items = 0;
  let complete = true;
  for (let i = 0; i < ids.length && complete; i += PER_REQUEST) {
    const part = ids.slice(i, i + PER_REQUEST);
    const answer = await request<{ deleted: { items: number } }>('/items/delete', { ids: part });
    if (!answer) {
      complete = false;
      break;
    }
    items += answer.deleted.items;
    if (part.includes(run.get()?.itemId ?? '')) run.set(null);
    if (part.includes(config.get().itemId ?? '')) config.set({ ...config.get(), itemId: null });
  }
  void poll();
  return { items, complete };
}

/** Units on hold or sold, which an edit cannot remove. */
export const taken = (item: AdminItem) => Math.max(0, item.total_stock - (item.stock ?? 0));

export async function setTotalStock(id: string, totalStock: number): Promise<boolean> {
  const answer = await request(`/items/${id}/stock`, { totalStock });
  // The run compares stock with its starting units, so an edit would look like a lost or extra unit.
  if (answer && run.get()?.itemId === id) run.set(null);
  void poll();
  return answer !== null;
}

const DAY = 86_400_000;

export const isSimulation = (item: AdminItem) => item.description === SIMULATED;
/** Nothing left to sell and nobody still paying, or no stock counter in Redis. */
export const isDead = (item: AdminItem) => item.held === 0 && !item.stock;
export const isOld = (item: AdminItem, now: number) => now - Date.parse(item.created_at) > DAY;

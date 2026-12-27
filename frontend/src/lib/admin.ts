import { call, type Answer } from './api';
import { config, run, SIMULATED } from './simulator';
import { createStore } from './store';
import { poll } from './telemetry';
import { notify } from './toast';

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

export type StockUpdateResult =
  | { ok: true; stock?: number }
  | { ok: false; status: number; code?: string; error: string; expired?: boolean };

/** The session token is kept in memory only, so a reload locks the page again. */
export const session = createStore<{ token: string | null; expiresAt: number | null; notice: string }>({
  token: null,
  expiresAt: null,
  notice: '',
});

export const lock = (notice = '') => session.set({ token: null, expiresAt: null, notice });

export const openSession = (code: string) =>
  call<{ token?: string; expiresInSeconds?: number; status?: string; retryAfter?: number }>('/api/admin/session', {
    method: 'POST',
    // Headers cannot carry other characters. Encoding them makes the API answer "wrong code".
    headers: { 'x-access-code': /^[\x20-\x7e]+$/.test(code) ? code : encodeURIComponent(code) },
  });

async function rawRequest<T>(path: string, body?: object, signal?: AbortSignal): Promise<Answer<T>> {
  const answer = await call<T>(`/api/admin${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${session.get().token}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    signal,
  });
  if (answer.status === 401 && !answer.aborted) {
    lock('Your session has ended. Enter the code again.');
    notify('Admin session expired. Sign in again to continue.', 'warn');
  }
  return answer;
}

/** Null means that the request failed or was aborted. An ended session also locks the page. */
async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T | null> {
  const answer = await rawRequest<T>(path, body, signal);
  return answer.status === 200 ? answer.body : null;
}

export const getItems = (signal?: AbortSignal) => request<AdminItem[]>('/items', undefined, signal);
export const getSecurityReport = (signal?: AbortSignal) => request<SecurityReport>('/security', undefined, signal);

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
  void poll({ force: true });
  return { items, complete };
}

/** Units on hold or sold, which an edit cannot remove. */
export const taken = (item: AdminItem) => Math.max(0, item.total_stock - (item.stock ?? 0));

const STOCK_ERROR_TEXT: Record<string, string> = {
  BELOW_TAKEN: 'Total stock cannot be lower than the units already held or sold.',
  NOT_IN_REDIS: 'This item has no active stock counter in Redis.',
  NOT_FOUND: 'This item no longer exists.',
};

export async function setTotalStock(id: string, totalStock: number): Promise<StockUpdateResult> {
  const answer = await rawRequest<{ totalStock?: number; stock?: number; status?: string; error?: string }>(
    `/items/${id}/stock`,
    { totalStock },
  );
  if (answer.status === 200) {
    // The run compares stock with its starting units, so an edit would look like a lost or extra unit.
    if (run.get()?.itemId === id) run.set(null);
    void poll({ force: true });
    return { ok: true, stock: answer.body?.stock };
  }
  if (answer.status === 401) {
    return { ok: false, status: 401, expired: true, error: 'Your session has ended. Enter the code again.' };
  }
  const code = typeof answer.body?.status === 'string' ? answer.body.status : undefined;
  const serverMessage = typeof answer.body?.error === 'string' ? answer.body.error : undefined;
  const error =
    (code && STOCK_ERROR_TEXT[code]) ||
    serverMessage ||
    (answer.timedOut ? 'The request timed out. Check the list before retrying.' : answer.status ? `Failed with HTTP ${answer.status}.` : 'Could not reach the API.');
  void poll({ force: true });
  return { ok: false, status: answer.status, code, error };
}

const DAY = 86_400_000;

export const isSimulation = (item: AdminItem) => item.description === SIMULATED;
/** Nothing left to sell and nobody still paying, or no stock counter in Redis. */
export const isDead = (item: AdminItem) => item.held === 0 && !item.stock;
export const isOld = (item: AdminItem, now: number) => now - Date.parse(item.created_at) > DAY;

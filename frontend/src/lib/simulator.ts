import * as api from './api';
import type { Buyer, Item } from './api';
import { report } from './feed';
import { plural } from './format';
import { applyLines, patchOrder, payable, pickShare, type Lane, type RelayLine, type Run } from './run';
import { connect, onOrderEvent, watch } from './socket';
import { createStore } from './store';
import { poll } from './telemetry';

/** Marks items made by the simulator, so the admin page can find them. */
export const SIMULATED = 'Created by the RushLock simulator.';

/** Builds have no relay and no x-dev-user-id fallback, so they use the API's demo endpoints (DEMO_MODE). */
export const DEMO = !import.meta.env.DEV;

/** Enforced by backend/src/controllers/demo.controller.js, so keep them equal. */
const DEMO_LIMITS = { units: 100, buyers: 200, concurrency: 100 };

export const LIMITS = {
  units: { min: 1, max: DEMO ? DEMO_LIMITS.units : 500 },
  buyers: { min: 1, max: DEMO ? DEMO_LIMITS.buyers : 500 },
  concurrency: { min: 1, max: DEMO ? DEMO_LIMITS.concurrency : 200 },
  hold: { min: 5, max: 600 },
  payFail: { min: 0, max: 100 },
};

/** itemId null means that the run creates its own item. */
export type Config = {
  itemId: string | null;
  units: number;
  buyers: number;
  concurrency: number;
  hold: number;
  /** Percentage of payments declined when all held orders are paid at once. */
  payFail: number;
};

export const config = createStore<Config>({ itemId: null, units: 20, buyers: 200, concurrency: 100, hold: 30, payFail: 0 });
export const run = createStore<Run | null>(null);
export const launchState = createStore<{ busy: boolean; error: string }>({ busy: false, error: '' });
/** Checkouts refused for this page since it opened. The backend keeps no such count. */
export const refusedHere = createStore(0);

export type TokenBuyer = Buyer & { token: string };
/** One real buyer, for APIs that require a JWT. Kept in memory only. */
export const tokenBuyer = createStore<TokenBuyer | null>(null);

let cancel: AbortController | null = null;
/** Covers every buyer of the current demo run. */
let demoToken: string | undefined;
/** The push often arrives before the HTTP answer that names the order. */
const earlyPushes = new Map<string, number>();

const EVENT_DETAIL = {
  reserved: 'Hold created',
  confirmed: 'Payment accepted',
  expired: 'Unit returned to stock',
};

onOrderEvent(({ type, orderId }) => {
  const now = Date.now();
  const current = run.get();
  if (type === 'reserved') earlyPushes.set(orderId, now);
  if (current) {
    const change: Partial<Lane> = type === 'reserved' ? { pushedAt: now } : { order: type, endedAt: now };
    run.set(patchOrder(current, orderId, change, now));
  }
  const userId = current?.lanes.find((lane) => lane.orderId === orderId)?.userId;
  report({ kind: type, name: `order:${type}`, detail: EVENT_DETAIL[type], source: 'Socket.IO', orderId, userId });
});

const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, '0')).join('');

function receive(id: string, lines: RelayLine[]) {
  const current = run.get();
  if (current?.id !== id || lines.length === 0) return;
  const next = applyLines(current, lines, Date.now());
  const refused: Record<string, number> = {};
  for (const line of lines) {
    if (!('status' in line)) continue;
    const lane = next.lanes[line.n];
    if (lane.orderId) {
      lane.pushedAt = earlyPushes.get(lane.orderId);
      continue;
    }
    const code = line.body?.status;
    const name = typeof code === 'string' ? code : line.status ? `HTTP ${line.status}` : 'No answer';
    refused[name] = (refused[name] ?? 0) + 1;
  }
  run.set(next);
  const groups = Object.entries(refused);
  if (groups.length === 0) return;
  refusedHere.set(refusedHere.get() + groups.reduce((sum, [, n]) => sum + n, 0));
  report(
    ...groups.map(([name, n]) => ({
      kind: 'rejected' as const,
      name,
      detail: `${plural(n, 'checkout')} refused`,
      source: 'HTTP response' as const,
    })),
  );
}

async function sendBurst(run: Run, concurrency: number, signal: AbortSignal) {
  const buyers = run.lanes.map(({ userId, key }) => ({ userId, key }));
  const response = await fetch(demoToken ? `${api.API_ORIGIN}/api/demo/checkout` : '/__sim/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(demoToken && { Authorization: `Bearer ${demoToken}` }) },
    body: JSON.stringify({ itemId: run.itemId, concurrency, buyers }),
    signal,
  });
  if (!response.ok || !response.body) throw new Error('The run was not accepted.');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const parts = (rest + value).split('\n');
    rest = parts.pop()!;
    receive(
      run.id,
      parts.map((part) => JSON.parse(part) as RelayLine),
    );
  }
}

async function sendOne(run: Run, buyer: Buyer) {
  const sent = performance.now();
  receive(run.id, [{ n: 0, sentAt: 0 }]);
  const { status, body } = await api.checkout(buyer, run.itemId, run.lanes[0].key);
  receive(run.id, [{ n: 0, ms: performance.now() - sent, status, body }]);
}

async function startDemo({ units, hold }: Config): Promise<{ id: string; token: string; item: Item } | string> {
  const { status, body } = await api.createDemoRun(units, hold);
  if (status === 201 && body) return body;
  if (status === 429) return 'Too many runs in a short time. Wait ten seconds, then try again.';
  if (status === 404) return 'Demo mode is off on this API. Set DEMO_MODE=true and restart it.';
  if (status === 0 || status >= 500) return 'The API did not answer. A sleeping server needs up to a minute to start. Try again.';
  return `The API refused the run (HTTP ${status}).`;
}

async function pickItem(settings: Config): Promise<Item | string> {
  if (settings.itemId) {
    // Stock may have moved since the last poll, and the final check starts from this number.
    const { body } = await api.call<Item[]>('/api/items');
    if (!Array.isArray(body)) return 'The API did not answer. Check that the backend is running, then try again.';
    return body.find((item) => item.id === settings.itemId) ?? 'That item no longer exists.';
  }
  const { status, body } = await api.createItem(`Simulated drop ${randomId()}`, SIMULATED, settings.units, settings.hold);
  if (status === 201 && body) return body;
  if (status === 401 || status === 403) return 'This API needs an admin token to create items. Choose an existing item.';
  if (status === 0 || status >= 500) return 'The API did not answer. Check that the backend is running, then try again.';
  return `The API refused to create the item (HTTP ${status}).`;
}

export async function launch() {
  if (launchState.get().busy) return;
  launchState.set({ busy: true, error: '' });
  let error = '';
  try {
    error = await start(config.get(), tokenBuyer.get());
  } finally {
    launchState.set({ busy: false, error });
  }
}

async function start(settings: Config, buyer: TokenBuyer | null): Promise<string> {
  const demo = DEMO && !buyer ? await startDemo(settings) : null;
  if (typeof demo === 'string') return demo;
  const item = demo ? demo.item : await pickItem(settings);
  if (typeof item === 'string') return item;

  demoToken = demo?.token;
  if (demo) await connect(demo.token);
  const id = demo?.id ?? randomId();
  const total = buyer ? 1 : settings.buyers;
  const created: Run = {
    id,
    itemId: item.id,
    itemTitle: item.title,
    units: item.available_stock,
    ownsItem: demo !== null || !settings.itemId,
    changedAt: Date.now(),
    finished: false,
    lanes: Array.from({ length: total }, (_, n) => ({
      n,
      userId: buyer?.userId ?? `sim-${id}-${String(n + 1).padStart(3, '0')}`,
      key: `${id}-${n + 1}-${randomId()}`,
    })),
    slots: Array.from({ length: Math.max(0, item.available_stock) }, () => null),
  };
  earlyPushes.clear();
  await watch(created.lanes.map((lane) => lane.userId));
  run.set(created);

  cancel = new AbortController();
  let problem: string | undefined;
  try {
    if (buyer) await sendOne(created, buyer);
    else await sendBurst(created, Math.min(settings.concurrency, total), cancel.signal);
  } catch {
    problem = cancel.signal.aborted
      ? 'You stopped this run. Requests already sent may still have reserved units.'
      : 'The connection to the simulator broke. Requests already sent may still have reserved units.';
  }
  cancel = null;
  run.set({ ...run.get()!, finished: true, problem });
  void poll();
  return '';
}

export const stop = () => cancel?.abort();

export async function payFor(lane: Lane) {
  const { orderId, userId } = lane;
  if (!orderId || lane.order !== 'held') return;
  const update = (change: Partial<Lane>) => run.set(patchOrder(run.get()!, orderId, change, Date.now()));
  update({ order: 'paying', declined: false, message: undefined });
  const buyer = tokenBuyer.get();
  const { status } = await api.pay(buyer?.userId === userId ? buyer : { userId, token: demoToken }, orderId);
  if (status === 200) update({ order: 'confirmed', endedAt: Date.now() });
  else if (status === 410) update({ order: 'closed', message: 'Payment refused: the hold expired or was already used.' });
  else update({ order: 'held', message: `Payment did not go through (${status ? `HTTP ${status}` : 'no answer'}). Try again.` });
}

/**
 * Simulates a payment provider that declines the card. The API hears nothing about it, as with a
 * real provider, so the hold stays until the buyer pays or it expires.
 */
export function declineFor({ orderId, userId, order }: Lane) {
  if (!orderId || order !== 'held') return;
  const change = { declined: true, message: 'Payment declined. The unit stays held until the hold ends.' };
  run.set(patchOrder(run.get()!, orderId, change, Date.now()));
  report({ kind: 'rejected', name: 'payment declined', detail: 'Unit still held', source: 'Simulator', orderId, userId });
}

export function payAll() {
  const lanes = payable(run.get()?.lanes ?? []);
  const declined = pickShare(lanes, config.get().payFail);
  return Promise.all(lanes.map((lane) => (declined.has(lane) ? declineFor(lane) : payFor(lane))));
}

/** Reads the buyer from a JWT for display. The server alone verifies it. */
export function parseToken(input: string): TokenBuyer | null {
  const token = input.trim().replace(/^Bearer\s+/i, '');
  try {
    const binary = atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const { sub, userId } = JSON.parse(new TextDecoder().decode(bytes));
    const id = sub || userId;
    return typeof id === 'string' ? { token, userId: id.slice(0, 64) } : null;
  } catch {
    return null;
  }
}

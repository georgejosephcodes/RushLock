import * as api from './api';
import type { Buyer, Item } from './api';
import { report } from './feed';
import { plural } from './format';
import { applyLines, patchOrder, payable, pickShare, type Lane, type RelayLine, type Run } from './run';
import { clearSeenEvents, connect, onOrderEvent, watch } from './socket';
import { createStore } from './store';
import { poll } from './telemetry';
import { notify } from './toast';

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
  /** Percentage of payments declined locally when all held orders are paid at once. */
  payFail: number;
};

export const config = createStore<Config>({ itemId: null, units: 20, buyers: 200, concurrency: 100, hold: 30, payFail: 0 });
export const run = createStore<Run | null>(null);
export const launchState = createStore<{ busy: boolean; error: string }>({ busy: false, error: '' });
export const payingAll = createStore(false);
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
    const next = patchOrder(current, orderId, change, now);
    if (next !== current) run.set(next);
  }
  const userId = current?.lanes.find((lane) => lane.orderId === orderId)?.userId;
  report({ kind: type, name: `order:${type}`, detail: EVENT_DETAIL[type], source: 'Socket.IO', orderId, userId });
});

const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, '0')).join('');

function isRelayLine(value: unknown): value is RelayLine {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.n === 'number' && ('sentAt' in candidate || 'status' in candidate);
}

/** Splits an NDJSON chunk into validated lines plus any incomplete trailing buffer. */
export function parseNdjsonChunk(buffer: string, chunk: string): { lines: RelayLine[]; rest: string } {
  const parts = (buffer + chunk).split('\n');
  const rest = parts.pop() ?? '';
  const lines: RelayLine[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRelayLine(parsed)) lines.push(parsed);
    } catch {
      // Skip malformed fragments rather than aborting the entire burst.
    }
  }
  return { lines, rest };
}

export function flushNdjson(buffer: string): RelayLine[] {
  const trimmed = buffer.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRelayLine(parsed) ? [parsed] : [];
  } catch {
    return [];
  }
}

function receive(id: string, lines: RelayLine[]) {
  const current = run.get();
  if (current?.id !== id || lines.length === 0) return;
  const next = applyLines(current, lines, Date.now());
  const refused: Record<string, number> = {};
  for (const line of lines) {
    if (!('status' in line)) continue;
    const lane = next.lanes[line.n];
    if (!lane) continue;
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

async function sendBurst(targetRun: Run, concurrency: number, signal: AbortSignal) {
  const buyers = targetRun.lanes.map(({ userId, key }) => ({ userId, key }));
  const response = await fetch(demoToken ? `${api.API_ORIGIN}/api/demo/checkout` : '/__sim/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(demoToken && { Authorization: `Bearer ${demoToken}` }) },
    body: JSON.stringify({ itemId: targetRun.itemId, concurrency, buyers }),
    signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(response.status === 429 ? 'Rate limited by relay.' : `The run was not accepted (HTTP ${response.status}).`);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const parsed = parseNdjsonChunk(rest, value);
    rest = parsed.rest;
    receive(targetRun.id, parsed.lines);
  }
  const trailing = flushNdjson(rest);
  if (trailing.length > 0) receive(targetRun.id, trailing);
}

async function sendOne(targetRun: Run, buyer: Buyer) {
  const sent = performance.now();
  receive(targetRun.id, [{ n: 0, sentAt: 0 }]);
  const { status, body } = await api.checkout(buyer, targetRun.itemId, targetRun.lanes[0].key);
  receive(targetRun.id, [{ n: 0, ms: performance.now() - sent, status, body }]);
}

async function startDemo({ units, hold }: Config): Promise<{ id: string; token: string; item: Item } | string> {
  const { status, body, timedOut } = await api.createDemoRun(units, hold);
  if (status === 201 && body) return body;
  if (status === 429) return 'Too many runs in a short time. Wait ten seconds, then try again.';
  if (status === 404) return 'Demo mode is off on this API. Set DEMO_MODE=true and restart it.';
  if (timedOut) return 'The API timed out starting the demo run. Try again.';
  if (status === 0 || status >= 500) return 'The API did not answer. A sleeping server needs up to a minute to start. Try again.';
  return `The API refused the run (HTTP ${status}).`;
}

async function pickItem(settings: Config): Promise<Item | string> {
  if (settings.itemId) {
    // Stock may have moved since the last poll, and the final check starts from this number.
    const { body, timedOut } = await api.call<Item[]>('/api/items');
    if (timedOut) return 'Timed out loading items from the API. Try again.';
    if (!Array.isArray(body)) return 'The API did not answer. Check that the backend is running, then try again.';
    return body.find((item) => item.id === settings.itemId) ?? 'That item no longer exists.';
  }
  const { status, body, timedOut } = await api.createItem(`Simulated drop ${randomId()}`, SIMULATED, settings.units, settings.hold);
  if (status === 201 && body) return body;
  if (status === 401 || status === 403) return 'This API needs an admin token to create items. Choose an existing item.';
  if (timedOut) return 'Timed out creating the item on the API. Try again.';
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
  clearSeenEvents();
  await watch(created.lanes.map((lane) => lane.userId));
  run.set(created);

  const controller = new AbortController();
  cancel = controller;
  let problem: string | undefined;
  try {
    if (buyer) await sendOne(created, buyer);
    else await sendBurst(created, Math.min(settings.concurrency, total), controller.signal);
  } catch {
    problem = controller.signal.aborted
      ? 'You stopped this run. Requests already sent may still have reserved units.'
      : 'The connection to the simulator broke. Requests already sent may still have reserved units.';
  }
  if (cancel === controller) cancel = null;

  // Guard against the active run being deleted from Admin while the burst was in flight.
  const latest = run.get();
  if (latest?.id === created.id) {
    run.set({ ...latest, finished: true, problem });
    if (controller.signal.aborted) {
      notify('Simulation stopped. In-flight requests may still have reserved units.', 'warn');
    } else if (problem) {
      notify('Simulation interrupted by a connection error.', 'bad');
    } else {
      const reservedCount = latest.lanes.filter((lane) => lane.outcome === 'reserved').length;
      notify(`Simulation finished: ${plural(reservedCount, 'reservation')} across ${plural(latest.lanes.length, 'buyer')}.`, 'ok');
    }
  }
  void poll({ force: true });
  return '';
}

export const stop = () => cancel?.abort();

export type PayResult = 'confirmed' | 'closed' | 'failed' | 'ignored';

export async function payFor(lane: Lane): Promise<PayResult> {
  const { orderId, userId } = lane;
  const activeRun = run.get();
  if (!activeRun || !orderId || lane.order !== 'held') return 'ignored';
  const runId = activeRun.id;

  const update = (change: Partial<Lane>) => {
    const current = run.get();
    if (!current || current.id !== runId) return;
    run.set(patchOrder(current, orderId, change, Date.now()));
  };

  update({ order: 'paying', declined: false, message: undefined });
  const buyer = tokenBuyer.get();
  const { status, timedOut } = await api.pay(buyer?.userId === userId ? buyer : { userId, token: demoToken }, orderId);
  if (status === 200) {
    update({ order: 'confirmed', endedAt: Date.now() });
    return 'confirmed';
  }
  if (status === 410) {
    update({ order: 'closed', message: 'Payment refused: the hold expired or was already used.' });
    report({ kind: 'rejected', name: 'HTTP 410', detail: 'Hold expired or already used', source: 'HTTP response', orderId, userId });
    return 'closed';
  }
  const detail = timedOut ? 'Payment timed out' : status ? `Payment failed (HTTP ${status})` : 'No answer from API';
  update({ order: 'held', message: `${detail}. Try again.` });
  report({ kind: 'rejected', name: status ? `HTTP ${status}` : 'No answer', detail, source: 'HTTP response', orderId, userId });
  return 'failed';
}

/**
 * Simulates a payment provider that declines the card locally. The API hears nothing about it,
 * as with a real provider, so the hold stays until the buyer pays or it expires.
 */
export function declineFor({ orderId, userId, order }: Lane): 'declined' | 'ignored' {
  const current = run.get();
  if (!current || !orderId || order !== 'held') return 'ignored';
  const change = {
    declined: true,
    message: 'Simulated local decline — nothing sent to the API. Unit stays held until paid or expired.',
  };
  run.set(patchOrder(current, orderId, change, Date.now()));
  report({
    kind: 'rejected',
    name: 'payment declined (local)',
    detail: 'Simulated decline; no API request sent',
    source: 'Simulator',
    orderId,
    userId,
  });
  return 'declined';
}

export async function payAll() {
  if (payingAll.get()) return;
  const lanes = payable(run.get()?.lanes ?? []);
  if (lanes.length === 0) return;

  payingAll.set(true);
  try {
    const declined = pickShare(lanes, config.get().payFail);
    let declinedCount = 0;
    const settled = await Promise.all(
      lanes.map(async (lane) => {
        if (declined.has(lane)) {
          if (declineFor(lane) === 'declined') declinedCount++;
          return 'declined' as const;
        }
        return payFor(lane);
      }),
    );
    const confirmedCount = settled.filter((result) => result === 'confirmed').length;
    const closedCount = settled.filter((result) => result === 'closed').length;
    const failedCount = settled.filter((result) => result === 'failed').length;
    const parts = [
      confirmedCount > 0 && `${confirmedCount} confirmed`,
      declinedCount > 0 && `${declinedCount} declined locally`,
      closedCount > 0 && `${closedCount} closed (410)`,
      failedCount > 0 && `${failedCount} failed`,
    ].filter(Boolean);
    if (parts.length > 0) {
      notify(`Payments processed: ${parts.join(', ')}.`, failedCount > 0 || closedCount > 0 ? 'warn' : 'ok');
    }
  } finally {
    payingAll.set(false);
  }
}

/** Reads the buyer from a JWT for display. The server alone verifies it. */
export function parseToken(input: string): TokenBuyer | null {
  const token = input.trim().replace(/^Bearer\s+/i, '');
  try {
    const segment = token.split('.')[1];
    if (!segment) return null;
    const binary = atob(segment.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const { sub, userId } = JSON.parse(new TextDecoder().decode(bytes));
    const id = sub || userId;
    return typeof id === 'string' && id.trim() ? { token, userId: id.slice(0, 64) } : null;
  } catch {
    return null;
  }
}

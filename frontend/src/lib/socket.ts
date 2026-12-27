import { io, type Socket } from 'socket.io-client';
import { API_ORIGIN } from './api';
import { createStore } from './store';

export type SocketState = 'connecting' | 'connected' | 'offline' | 'unauthorized';
export const socketState = createStore<SocketState>('connecting');

export type OrderEvent = { type: 'reserved' | 'confirmed' | 'expired'; orderId: string };

const MAX_SEEN_EVENTS = 2000;
const CONNECT_TIMEOUT_MS = 3000;

let socket: Socket | null = null;
let lastToken: string | undefined;
let watched: string[] = [];
let listener: (event: OrderEvent) => void = () => {};
const seenEvents = new Set<string>();

export function clearSeenEvents() {
  seenEvents.clear();
}

function markSeen(type: OrderEvent['type'], orderId: string): boolean {
  const key = `${type}:${orderId}`;
  if (seenEvents.has(key)) return false;
  if (seenEvents.size >= MAX_SEEN_EVENTS) {
    const oldest = seenEvents.values().next().value;
    if (oldest !== undefined) seenEvents.delete(oldest);
  }
  seenEvents.add(key);
  return true;
}

export function onOrderEvent(next: typeof listener): () => void {
  listener = next;
  return () => {
    if (listener === next) listener = () => {};
  };
}

export function disconnect() {
  if (!socket) return;
  socket.removeAllListeners();
  socket.disconnect();
  socket = null;
  watched = [];
}

/**
 * The server sends events only to a buyer's own room. A development socket without an identity may
 * join any buyer's room, so one connection can follow every simulated buyer. A demo token does the same
 * for the buyers of its run. Any other token joins only its own.
 * Resolves when the connection succeeds or fails, or after three seconds.
 */
export function connect(token?: string): Promise<void> {
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
  }
  lastToken = token;
  watched = [];
  socketState.set('connecting');
  const origin = API_ORIGIN || (typeof window !== 'undefined' ? window.location.origin : '');
  const next = io(origin, {
    auth: token ? { token } : {},
    forceNew: true,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10_000,
  });
  socket = next;

  next.on('connect', () => {
    if (socket !== next) return;
    socketState.set('connected');
    watched.forEach((userId) => next.emit('subscribe', { userId }));
  });
  next.on('disconnect', () => {
    if (socket === next) socketState.set('offline');
  });
  next.on('connect_error', (error) => {
    if (socket === next) socketState.set(error.message === 'Unauthorized' ? 'unauthorized' : 'offline');
  });
  for (const type of ['reserved', 'confirmed', 'expired'] as const) {
    next.on(`order:${type}`, (payload: { orderId?: unknown }) => {
      if (socket !== next) return;
      if (!payload || typeof payload.orderId !== 'string' || !payload.orderId) return;
      if (!markSeen(type, payload.orderId)) return;
      listener({ type, orderId: payload.orderId });
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      next.off('connect', finish);
      next.off('connect_error', finish);
      resolve();
    };
    const timer = setTimeout(finish, CONNECT_TIMEOUT_MS);
    next.once('connect', finish);
    next.once('connect_error', finish);
  });
}

export function reconnect(): Promise<void> {
  return connect(lastToken);
}

/** Resolves when the server has joined every room, or after two seconds without live events. */
export function watch(userIds: string[]): Promise<void> {
  watched = userIds;
  const current = socket;
  if (!current?.connected || userIds.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let joined = 0;
    const finish = () => {
      clearTimeout(timer);
      current.off('subscribed', onJoined);
      resolve();
    };
    const onJoined = () => {
      if (++joined >= userIds.length) finish();
    };
    const timer = setTimeout(finish, 2000);
    current.on('subscribed', onJoined);
    userIds.forEach((userId) => current.emit('subscribe', { userId }));
  });
}

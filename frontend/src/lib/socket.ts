import { io, type Socket } from 'socket.io-client';
import { API_ORIGIN } from './api';
import { createStore } from './store';

export type SocketState = 'connecting' | 'connected' | 'offline' | 'unauthorized';
export const socketState = createStore<SocketState>('connecting');

export type OrderEvent = { type: 'reserved' | 'confirmed' | 'expired'; orderId: string };

let socket: Socket | null = null;
let watched: string[] = [];
let listener: (event: OrderEvent) => void = () => {};

export function onOrderEvent(next: typeof listener) {
  listener = next;
}

/**
 * The server sends events only to a buyer's own room. A development socket without an identity may
 * join any buyer's room, so one connection can follow every simulated buyer. A demo token does the same
 * for the buyers of its run. Any other token joins only its own.
 * Resolves when the connection succeeds or fails, or after three seconds.
 */
export function connect(token?: string): Promise<void> {
  socket?.disconnect();
  watched = [];
  socketState.set('connecting');
  const next = io(API_ORIGIN || window.location.origin, { auth: token ? { token } : {}, forceNew: true });
  socket = next;

  next.on('connect', () => {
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
    next.on(`order:${type}`, ({ orderId }: { orderId: string }) => listener({ type, orderId }));
  }
  return new Promise((resolve) => {
    next.once('connect', resolve);
    next.once('connect_error', () => resolve());
    setTimeout(resolve, 3000);
  });
}

/** Resolves when the server has joined every room, or after two seconds without live events. */
export function watch(userIds: string[]): Promise<void> {
  watched = userIds;
  const current = socket;
  if (!current?.connected) return Promise.resolve();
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

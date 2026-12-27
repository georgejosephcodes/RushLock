import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

type Handler = (...args: unknown[]) => void;

class FakeSocket {
  connected = false;
  handlers = new Map<string, Handler[]>();
  emitted: { event: string; payload: unknown }[] = [];
  disconnected = false;
  removedAll = false;

  on(event: string, fn: Handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }

  once(event: string, fn: Handler) {
    const wrapped: Handler = (...args) => {
      this.off(event, wrapped);
      fn(...args);
    };
    return this.on(event, wrapped);
  }

  off(event: string, fn: Handler) {
    this.handlers.set(
      event,
      (this.handlers.get(event) ?? []).filter((candidate) => candidate !== fn),
    );
    return this;
  }

  emit(event: string, payload?: unknown) {
    this.emitted.push({ event, payload });
    return this;
  }

  trigger(event: string, ...args: unknown[]) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args);
  }

  removeAllListeners() {
    this.removedAll = true;
    this.handlers.clear();
  }

  disconnect() {
    this.disconnected = true;
    this.connected = false;
  }
}

const sockets: FakeSocket[] = [];
vi.mock('socket.io-client', () => ({
  io: () => {
    const next = new FakeSocket();
    sockets.push(next);
    return next;
  },
}));

import { clearSeenEvents, connect, disconnect, onOrderEvent, socketState, watch, type OrderEvent } from './socket';

describe('socket lifecycle', () => {
  let received: OrderEvent[] = [];
  let unsubscribe = () => {};

  beforeEach(() => {
    sockets.length = 0;
    received = [];
    clearSeenEvents();
    unsubscribe = onOrderEvent((event) => received.push(event));
  });

  afterEach(() => {
    unsubscribe();
    disconnect();
  });

  test('tracks connected, offline, unauthorized and resubscribes on reconnect', async () => {
    const connecting = connect('token-1');
    const current = sockets.at(-1)!;
    current.connected = true;
    current.trigger('connect');
    await connecting;
    expect(socketState.get()).toBe('connected');

    const watching = watch(['buyer-1', 'buyer-2']);
    current.trigger('subscribed');
    current.trigger('subscribed');
    await watching;

    current.trigger('disconnect');
    expect(socketState.get()).toBe('offline');

    current.emitted = [];
    current.connected = true;
    current.trigger('connect');
    expect(socketState.get()).toBe('connected');
    expect(current.emitted).toEqual([
      { event: 'subscribe', payload: { userId: 'buyer-1' } },
      { event: 'subscribe', payload: { userId: 'buyer-2' } },
    ]);

    current.trigger('connect_error', { message: 'Unauthorized' });
    expect(socketState.get()).toBe('unauthorized');
  });

  test('deduplicates repeated order events while allowing lifecycle transitions', async () => {
    const p = connect();
    const current = sockets.at(-1)!;
    current.connected = true;
    current.trigger('connect');
    await p;

    current.trigger('order:reserved', { orderId: 'ord-1' });
    current.trigger('order:reserved', { orderId: 'ord-1' });
    current.trigger('order:confirmed', { orderId: 'ord-1' });
    current.trigger('order:confirmed', { orderId: 'ord-1' });
    current.trigger('order:expired', { orderId: 'ord-2' });

    expect(received).toEqual([
      { type: 'reserved', orderId: 'ord-1' },
      { type: 'confirmed', orderId: 'ord-1' },
      { type: 'expired', orderId: 'ord-2' },
    ]);
  });

  test('ignores events from a replaced socket and cleans up listeners', async () => {
    const firstPromise = connect('a');
    const first = sockets[0];
    first.connected = true;
    first.trigger('connect');
    await firstPromise;

    const secondPromise = connect('b');
    const second = sockets[1];
    second.connected = true;
    second.trigger('connect');
    await secondPromise;

    expect(first.removedAll).toBe(true);
    expect(first.disconnected).toBe(true);

    first.trigger('order:reserved', { orderId: 'stale-order' });
    second.trigger('order:reserved', { orderId: 'fresh-order' });

    expect(received).toEqual([{ type: 'reserved', orderId: 'fresh-order' }]);
  });
});


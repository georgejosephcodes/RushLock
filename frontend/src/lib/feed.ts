import { createStore } from './store';

export type FeedKind = 'reserved' | 'confirmed' | 'expired' | 'rejected' | 'sync';

export type FeedEvent = {
  id: number;
  at: number;
  kind: FeedKind;
  name: string;
  detail: string;
  source: 'Socket.IO' | 'HTTP response' | 'Metrics poll' | 'Simulator';
  orderId?: string;
  userId?: string;
};

const MAX = 300;
let nextId = 1;

/** Newest first. */
export const feed = createStore<FeedEvent[]>([]);

export function report(...events: Omit<FeedEvent, 'id' | 'at'>[]) {
  if (events.length === 0) return;
  const at = Date.now();
  const stamped = events.map((event) => ({ ...event, id: nextId++, at })).reverse();
  feed.set([...stamped, ...feed.get()].slice(0, MAX));
}

export function clearFeed() {
  if (feed.get().length > 0) feed.set([]);
}

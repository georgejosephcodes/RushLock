import source from '../../../backend/src/scripts/reserve_stock.lua?raw';

export const luaLines = source.trimEnd().split('\n');

export type StepId = 'replay' | 'cap' | 'stock' | 'take' | 'time' | 'hold' | 'expiry' | 'event' | 'mapping';

export type Step = { id: StepId; title: string; text: string; from: string; to: string };

/** from and to are the first and last source lines of a step, matched by how they begin. */
export const steps: Step[] = [
  {
    id: 'replay',
    title: 'Has this request already succeeded?',
    text: 'Looks up the buyer’s idempotency key. If an order exists for it, the script returns that order and takes nothing. This works even when stock is now zero.',
    from: 'local existingOrderId',
    to: 'end',
  },
  {
    id: 'cap',
    title: 'Does this buyer already have a unit?',
    text: 'Each item keeps a set of its current buyers. A buyer in the set is refused, even with a new idempotency key.',
    from: "if redis.call('SISMEMBER'",
    to: 'end',
  },
  {
    id: 'stock',
    title: 'Is a unit left?',
    text: 'Reads the stock counter. At zero the script stops here, so the counter can never go negative.',
    from: 'local stock = ',
    to: 'end',
  },
  {
    id: 'take',
    title: 'Take one unit',
    text: 'Decrements the counter and records the buyer. No other command can run between the check above and this line.',
    from: "redis.call('DECR'",
    to: "redis.call('SADD'",
  },
  {
    id: 'time',
    title: 'Set the deadline',
    text: 'Uses the clock inside Redis, so API servers with different clocks still agree on when a hold ends.',
    from: 'local t = redis',
    to: 'local expireStr',
  },
  {
    id: 'hold',
    title: 'Create the temporary hold',
    text: 'Stores buyer, item and deadline. The key outlives the deadline by one hour, so a late reclaim can still read which item to restock.',
    from: '-- Failsafe Redis TTL',
    to: "redis.call('SET', KEYS[4]",
  },
  {
    id: 'expiry',
    title: 'Schedule the expiry',
    text: 'Adds the order to a sorted set, scored by its deadline. The reclaim worker polls this set every 2 seconds.',
    from: "redis.call('ZADD'",
    to: "redis.call('ZADD'",
  },
  {
    id: 'event',
    title: 'Publish OrderReserved',
    text: 'Appends the event to the Redis Stream inside the same script, so no other client can see the reservation without its event.',
    from: 'local streamId',
    to: ')',
  },
  {
    id: 'mapping',
    title: 'Remember the request',
    text: 'Saves the idempotency key with its order, for 24 hours by default. A retry then stops at the first step.',
    from: "redis.call('SET', KEYS[3]",
    to: 'return { 1, streamId',
  },
];

const compact = (text: string) => text.replace(/\s+/g, ' ').trim();

/** One-based, inclusive line range of a step. */
export function rangeOf({ from, to }: Step): [number, number] {
  const start = luaLines.findIndex((line) => compact(line).startsWith(compact(from)));
  const end = luaLines.findIndex((line, i) => i >= start && compact(line).startsWith(compact(to)));
  return [start + 1, end + 1];
}

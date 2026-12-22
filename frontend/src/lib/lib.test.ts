import { describe, expect, test } from 'vitest';
import { luaLines, rangeOf, steps } from './lua';
import { applyLines, outcomeOf, patchOrder, payable, pickShare, tally, verify, type Run } from './run';
import * as story from './story';
import { pendingSync } from './telemetry';

const newRun = (units: number, buyers: number): Run => ({
  id: 'r',
  itemId: 'i',
  itemTitle: 't',
  units,
  ownsItem: true,
  changedAt: 0,
  finished: true,
  lanes: Array.from({ length: buyers }, (_, n) => ({ n, userId: `u${n}`, key: `k${n}` })),
  slots: Array.from({ length: units }, () => null),
});
const accepted = (n: number) => ({
  n,
  ms: 10,
  status: 202,
  body: { orderId: `o${n}`, holdExpiresAt: '2026-01-01T00:00:00Z' },
});
const soldOut = (n: number) => ({ n, ms: 20, status: 409, body: { status: 'SOLD_OUT' } });

describe('run', () => {
  const run = applyLines(
    newRun(1, 3),
    [{ n: 0, sentAt: 0 }, { n: 1, sentAt: 5 }, { n: 2, sentAt: 30 }, accepted(0), soldOut(1), soldOut(2)],
    100,
  );

  test('counts outcomes and overlapping requests', () => {
    expect(tally(run.lanes)).toMatchObject({ reserved: 1, soldOut: 2, held: 1, peak: 2, elapsed: 50, p50: 20 });
    expect(run.slots).toEqual([0]);
  });

  test('requests without an answer still count towards the peak', () => {
    const open = applyLines(newRun(1, 2), [{ n: 0, sentAt: 0 }, { n: 1, sentAt: 1 }], 0);
    expect(tally(open.lanes)).toMatchObject({ peak: 2, inFlight: 2, answered: 0, p50: null });
  });

  test('an expired order frees its unit and a late answer cannot revive it', () => {
    const expired = patchOrder(run, 'o0', { order: 'expired' }, 200);
    expect(expired.slots).toEqual([null]);
    expect(patchOrder(expired, 'o0', { order: 'confirmed' }, 300)).toBe(expired);
    expect(verify(expired, 1, 250, 9999, 0)).toBe('conserved');
  });

  test('conservation needs a later poll and reports only a lasting gap', () => {
    expect(verify(run, 0, 50, 200, 0)).toBe('waiting');
    expect(verify(run, 0, 150, 200, 0)).toBe('conserved');
    expect(verify(run, 1, 150, 200, 0)).toBe('settling');
    expect(verify(run, 1, 150, 9999, 0)).toBe('mismatch');
    expect(verify(run, -1, 150, 9999, 0)).toBe('mismatch');
  });

  test('a declined payment keeps its hold and leaves bulk payment', () => {
    const held = applyLines(newRun(10, 10), Array.from({ length: 10 }, (_, n) => accepted(n)), 0);
    expect([0, 30, 100].map((percent) => pickShare(held.lanes, percent).size)).toEqual([0, 3, 10]);
    const declined = patchOrder(held, 'o0', { declined: true }, 1);
    expect(tally(declined.lanes)).toMatchObject({ held: 10, declined: 1 });
    expect(payable(declined.lanes)).toHaveLength(9);
    expect(tally(patchOrder(declined, 'o0', { order: 'expired' }, 2).lanes)).toMatchObject({ held: 9, declined: 0 });
  });

  test('a duplicate in flight or an outage is not called sold out', () => {
    expect(outcomeOf(409, { error: 'already being processed' })).toBe('failed');
    expect(outcomeOf(0, null)).toBe('failed');
    expect(outcomeOf(429, null)).toBe('rateLimited');
  });
});

test('pending sync counts missing stream entries', () => {
  const metrics = { items: {}, pendingHolds: 0, dbOrderCount: 3, uptime: 1 };
  expect(pendingSync({ ...metrics, dbOrders: { RESERVED: 1, CONFIRMED: 1, EXPIRED: 1 }, streamLength: 7 })).toBe(2);
  expect(pendingSync({ ...metrics, dbOrders: { RESERVED: 3 }, streamLength: 1 })).toBeNull();
});

test('every step still matches the backend script, in order', () => {
  let previous = 0;
  for (const step of steps) {
    const [from, to] = rangeOf(step);
    expect(from, step.id).toBeGreaterThan(previous);
    expect(to, step.id).toBeGreaterThanOrEqual(from);
    previous = to;
  }
  expect(previous).toBe(luaLines.length);
});

test('every dot in the story follows a line of the diagram', () => {
  const lines = new Set(story.links.flatMap(([a, b]) => [`${a}>${b}`, `${b}>${a}`]));
  for (const { moves, title } of story.steps) {
    for (const { path } of moves) path.slice(1).forEach((to, i) => expect(lines, title).toContain(`${path[i]}>${to}`));
  }
});

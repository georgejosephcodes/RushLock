/** Pure state of one simulation. Every change comes from an HTTP answer or a Socket.IO event. */

export type Outcome = 'reserved' | 'soldOut' | 'alreadyReserved' | 'rateLimited' | 'notStarted' | 'failed';

/** closed: the API answered 410, which means expired or already processed. */
export type OrderState = 'held' | 'paying' | 'confirmed' | 'expired' | 'closed';

export type Lane = {
  n: number;
  userId: string;
  key: string;
  sentAt?: number;
  ms?: number;
  status?: number;
  outcome?: Outcome;
  message?: string;
  orderId?: string;
  holdExpiresAt?: number;
  order?: OrderState;
  /** The last payment attempt was declined. The hold stays until it is paid or expires. */
  declined?: boolean;
  /** Local wall-clock times for the lane's history. */
  answeredAt?: number;
  pushedAt?: number;
  endedAt?: number;
};

export type Run = {
  id: string;
  itemId: string;
  itemTitle: string;
  /** Stock when the run began. */
  units: number;
  ownsItem: boolean;
  finished: boolean;
  problem?: string;
  /** Last time an order changed, used to compare against a later metrics poll. */
  changedAt: number;
  lanes: Lane[];
  /** Display position of each claimed unit: unit index to lane number. */
  slots: (number | null)[];
};

export type RelayLine =
  | { n: number; sentAt: number }
  | { n: number; ms: number; status: number; body: Record<string, unknown> | null };

export function outcomeOf(status: number, body: Record<string, unknown> | null): Outcome {
  if (status === 202) return 'reserved';
  if (status === 429) return 'rateLimited';
  if (status === 409 && body?.status === 'SOLD_OUT') return 'soldOut';
  if (status === 409 && body?.status === 'ALREADY_RESERVED') return 'alreadyReserved';
  if (status === 403 && body?.status === 'NOT_STARTED') return 'notStarted';
  return 'failed';
}

export function applyLines(run: Run, lines: RelayLine[], now: number): Run {
  const lanes = [...run.lanes];
  const slots = [...run.slots];
  let changedAt = run.changedAt;

  for (const line of lines) {
    const lane = lanes[line.n];
    if (!lane) continue;
    if ('sentAt' in line) {
      lanes[line.n] = { ...lane, sentAt: line.sentAt };
      continue;
    }
    const { status, body, ms } = line;
    const outcome = outcomeOf(status, body);
    const message = body?.message ?? body?.error;
    const answered: Lane = {
      ...lane,
      ms,
      status,
      outcome,
      message: typeof message === 'string' ? message : status === 0 ? 'No answer from the server.' : undefined,
      answeredAt: now,
    };
    if (outcome === 'reserved' && typeof body?.orderId === 'string') {
      answered.orderId = body.orderId;
      answered.holdExpiresAt = Date.parse(String(body.holdExpiresAt));
      answered.order = 'held';
      const free = slots.indexOf(null);
      if (free >= 0) slots[free] = line.n;
    }
    lanes[line.n] = answered;
    changedAt = now;
  }
  return { ...run, lanes, slots, changedAt };
}

export function patchOrder(run: Run, orderId: string, change: Partial<Lane>, now: number): Run {
  const n = run.lanes.findIndex((lane) => lane.orderId === orderId);
  if (n < 0) return run;
  const lane = run.lanes[n];
  // Final states win over late answers and events.
  if (change.order && (lane.order === 'confirmed' || lane.order === 'expired')) return run;
  const lanes = [...run.lanes];
  lanes[n] = { ...lane, ...change };
  const slots = change.order === 'expired' ? run.slots.map((slot) => (slot === n ? null : slot)) : run.slots;
  return { ...run, lanes, slots, changedAt: change.order ? now : run.changedAt };
}

/** Held orders that a bulk payment covers. Declined ones wait for their own retry. */
export const payable = (lanes: Lane[]) => lanes.filter((lane) => lane.order === 'held' && !lane.declined);

/** Picks the given share of lanes at random, rounded to whole payments. */
export function pickShare(lanes: Lane[], percent: number): Set<Lane> {
  const shuffled = lanes
    .map((lane) => ({ lane, rank: Math.random() }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ lane }) => lane);
  return new Set(shuffled.slice(0, Math.round((lanes.length * percent) / 100)));
}

export type Tally = {
  answered: number;
  inFlight: number;
  reserved: number;
  soldOut: number;
  otherRefused: number;
  failed: number;
  /** Reservations not yet known to be confirmed or expired. */
  held: number;
  /** Held orders whose last payment was declined. */
  declined: number;
  confirmed: number;
  expired: number;
  /** Requests in flight at the busiest moment. */
  peak: number;
  elapsed: number;
  p50: number | null;
  p99: number | null;
};

export function tally(lanes: Lane[]): Tally {
  const has = (test: (lane: Lane) => boolean) => lanes.filter(test).length;
  const times = lanes.flatMap((lane) => (lane.ms === undefined ? [] : [lane.ms])).sort((a, b) => a - b);
  const rank = (p: number) => (times.length ? times[Math.ceil((p / 100) * times.length) - 1] : null);

  const edges = lanes
    .flatMap((lane) =>
      lane.sentAt === undefined
        ? []
        : [[lane.sentAt, 1] as const, [lane.ms === undefined ? Infinity : lane.sentAt + lane.ms, -1] as const],
    )
    .sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));
  let flying = 0;
  let peak = 0;
  for (const [, step] of edges) peak = Math.max(peak, (flying += step));

  const confirmed = has((lane) => lane.order === 'confirmed');
  const expired = has((lane) => lane.order === 'expired');
  const reserved = has((lane) => lane.outcome === 'reserved');
  return {
    answered: times.length,
    inFlight: has((lane) => lane.sentAt !== undefined && lane.ms === undefined),
    reserved,
    soldOut: has((lane) => lane.outcome === 'soldOut'),
    otherRefused: has(
      ({ outcome }) => outcome === 'alreadyReserved' || outcome === 'rateLimited' || outcome === 'notStarted',
    ),
    failed: has((lane) => lane.outcome === 'failed'),
    held: reserved - confirmed - expired,
    declined: has((lane) => lane.order === 'held' && lane.declined === true),
    confirmed,
    expired,
    peak,
    elapsed: lanes.reduce((max, lane) => Math.max(max, (lane.sentAt ?? 0) + (lane.ms ?? 0)), 0),
    p50: rank(50),
    p99: rank(99),
  };
}

export type Verdict = 'waiting' | 'conserved' | 'settling' | 'mismatch';

/** Compares Redis stock from a poll that began after the last order change with the run's orders. */
export function verify(run: Run, stock: number | undefined, polledAt: number, now: number, serverTime: number): Verdict {
  if (!run.finished || stock === undefined || polledAt <= run.changedAt) return 'waiting';
  const { held, confirmed } = tally(run.lanes);
  if (stock >= 0 && stock + held + confirmed === run.units) return 'conserved';
  // Redis returns a unit slightly before this page hears about it.
  const reclaiming = run.lanes.some(
    ({ order, holdExpiresAt = 0 }) => order === 'held' && serverTime > holdExpiresAt && serverTime < holdExpiresAt + 6000,
  );
  return reclaiming || now - run.changedAt < 4000 ? 'settling' : 'mismatch';
}

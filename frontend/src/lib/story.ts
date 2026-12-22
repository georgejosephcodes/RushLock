/** A plain-language walk through the system: six buyers, two units. An example, not live data. */

export type NodeId = 'buyers' | 'api' | 'redis' | 'sync' | 'postgres' | 'expiry';
export type Unit = 'free' | 'held' | 'sold';
export type Tone = 'request' | 'held' | 'sold' | 'refused' | 'record';

/**
 * along: position from the buyers towards the workers. lane: 0 carries requests, 1 carries records.
 * Redis covers both lanes. On narrow screens the two axes swap.
 */
export const nodes: Record<NodeId, { name: string; role: string; along: number; lane: number; lanes?: 2 }> = {
  buyers: { name: 'Buyers', role: 'Six people want two units', along: 0, lane: 0 },
  api: { name: 'API', role: 'Checks every request', along: 1, lane: 0 },
  redis: { name: 'Redis', role: 'Decides who gets a unit', along: 2, lane: 0, lanes: 2 },
  sync: { name: 'Sync worker', role: 'Saves orders in batches', along: 1, lane: 1 },
  postgres: { name: 'PostgreSQL', role: 'Keeps the permanent record', along: 0, lane: 1 },
  expiry: { name: 'Expiry worker', role: 'Frees unpaid units', along: 3, lane: 0.5 },
};

export const links: [NodeId, NodeId][] = [
  ['buyers', 'api'],
  ['api', 'redis'],
  ['redis', 'sync'],
  ['sync', 'postgres'],
  ['expiry', 'redis'],
];

/** One dot per tone travels the whole path. Moves in a step run one after another. */
export type Move = { path: NodeId[]; dots: Tone[] };
export type Step = { title: string; text: string; units: [Unit, Unit]; active: NodeId[]; moves: Move[] };

export const steps: Step[] = [
  {
    title: 'Everyone clicks Buy',
    text: 'Six buyers want the last two units in the same instant.',
    units: ['free', 'free'],
    active: ['buyers', 'api'],
    moves: [{ path: ['buyers', 'api'], dots: Array(6).fill('request') }],
  },
  {
    title: 'The API checks each request',
    text: 'It asks: who is this, are they sending too much, and is this a repeat? Good requests go on to Redis.',
    units: ['free', 'free'],
    active: ['api', 'redis'],
    moves: [{ path: ['api', 'redis'], dots: Array(6).fill('request') }],
  },
  {
    title: 'Redis serves them one at a time',
    text: 'Redis works in memory, so this is very fast. The first two buyers each get a unit on hold. The other four find none left, so nothing is sold twice.',
    units: ['held', 'held'],
    active: ['redis'],
    moves: [],
  },
  {
    title: 'Everyone gets an answer',
    text: 'Two buyers hear “reserved” and four hear “sold out”. Nobody waited for the slower database.',
    units: ['held', 'held'],
    active: ['redis', 'api', 'buyers'],
    moves: [{ path: ['redis', 'api', 'buyers'], dots: ['held', 'held', 'refused', 'refused', 'refused', 'refused'] }],
  },
  {
    title: 'One buyer pays in time',
    text: 'The held unit becomes sold, and the buyer’s page updates by itself.',
    units: ['sold', 'held'],
    active: ['buyers', 'api', 'redis'],
    moves: [
      { path: ['buyers', 'api', 'redis'], dots: ['request'] },
      { path: ['redis', 'api', 'buyers'], dots: ['sold'] },
    ],
  },
  {
    title: 'The other buyer never pays',
    text: 'Their time runs out. The expiry worker puts the unit back on sale, and the buyer is told.',
    units: ['sold', 'free'],
    active: ['expiry', 'redis', 'api', 'buyers'],
    moves: [
      { path: ['expiry', 'redis'], dots: ['request'] },
      { path: ['redis', 'api', 'buyers'], dots: ['refused'] },
    ],
  },
  {
    title: 'The database catches up',
    text: 'Redis logged all four changes: two holds, one payment and one expiry. The sync worker saves them in batches. This runs all the time and is shown last to keep the story simple.',
    units: ['sold', 'free'],
    active: ['redis', 'sync', 'postgres'],
    moves: [{ path: ['redis', 'sync', 'postgres'], dots: Array(4).fill('record') }],
  },
];

export const HOP_MS = 800;
export const GAP_MS = 160;

export const moveMs = ({ path, dots }: Move) => (path.length - 1) * HOP_MS + (dots.length - 1) * GAP_MS;

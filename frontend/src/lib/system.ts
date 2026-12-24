/** Every statement here describes code in the backend repository. */

export type Part = {
  id: string;
  name: string;
  /** Column 0 to 2 and row 0 to 6 in the diagram. */
  at: [number, number];
  what: string;
  why: string;
  input: string;
  output: string;
  files: string[];
  failures: string[];
};

export type LuaScript = {
  file: string;
  purpose: string;
  clock: string;
  guarantees: string;
};

export const scripts: LuaScript[] = [
  {
    file: 'reserve_stock.lua',
    purpose: 'Checkout reservation',
    clock: 'Redis TIME',
    guarantees: 'Idempotency replay check, 1/user cap, stock > 0, DECR, SADD buyer, hold + 1h failsafe TTL, ZADD expiry, XADD OrderReserved, save mapping.',
  },
  {
    file: 'claim_hold.lua',
    purpose: 'Payment confirmation',
    clock: 'Redis TIME',
    guarantees: 'Owner check (403), deadline check (410), single-use DEL hold, ZREM expiry, XADD OrderConfirmed.',
  },
  {
    file: 'reclaim_hold.lua',
    purpose: 'Expired hold cleanup',
    clock: 'Redis TIME',
    guarantees: 'Deadline check, DEL hold, ZREM expiry, INCR stock, SREM buyer so they may retry, XADD OrderExpired.',
  },
  {
    file: 'token_bucket.lua',
    purpose: 'Rate limiting (checkout, pay, admin, demo)',
    clock: 'Redis TIME',
    guarantees: 'Continuous refill, atomic deduct, returns retryAfter seconds on 429, auto-expires idle buckets.',
  },
  {
    file: 'adjust_stock.lua',
    purpose: 'Admin stock editing',
    clock: '—',
    guarantees: 'Applies delta under a Postgres FOR UPDATE lock and refuses to let unsold stock drop below zero.',
  },
  {
    file: 'delete_items.lua',
    purpose: 'Admin item deletion',
    clock: '—',
    guarantees: 'Removes item stock, metadata, buyer set, active tracking entry and all unpaid holds in one step.',
  },
];

export const parts: Part[] = [
  {
    id: 'clients',
    name: 'Clients',
    at: [1, 0],
    what: 'Browsers and load generators that check out, pay and listen for live updates.',
    why: 'In a flash sale they all arrive in the same second.',
    input: 'HTTP answers and Socket.IO events',
    output: 'Checkout and payment requests',
    files: ['frontend/', 'backend/benchmark/load-test.js'],
    failures: ['A lost answer is safe to retry with the same idempotency key.'],
  },
  {
    id: 'demo',
    name: 'Demo relay (NDJSON)',
    at: [2, 0],
    what: 'Public-deployment endpoint that creates isolated simulated drops and sends their burst over loopback.',
    why: 'Browsers cap parallel connections per host (~6), so the server fires the real concurrent requests and streams NDJSON results.',
    input: 'POST /api/demo/runs and POST /api/demo/checkout (DEMO_MODE=true)',
    output: 'One item + scoped demo JWT, then streamed checkout results',
    files: ['backend/src/routes/demo.routes.js', 'backend/src/controllers/demo.controller.js'],
    failures: [
      'A demo token works only for its own item and buyer prefix.',
      'Each run allows one burst and caps units, buyers, concurrency and new runs per IP.',
    ],
  },
  {
    id: 'api',
    name: 'Express API',
    at: [1, 1],
    what: 'Checks the request, reads cached item metadata (item:{id}:meta), runs one Lua script and answers.',
    why: 'It keeps PostgreSQL out of the hot path. On Render (EMBED_WORKERS=true), it also forks both workers and handles CORS.',
    input: 'POST /api/orders/checkout and POST /api/orders/:id/pay',
    output: '202, 200 or a clear refusal, plus a Pub/Sub message',
    files: [
      'backend/src/server.js',
      'backend/src/controllers/checkout.controller.js',
      'backend/src/controllers/payment.controller.js',
      'backend/src/middleware/cors.js',
    ],
    failures: [
      'If the live message fails to send, the order stands: its stream event is already written.',
      'If Redis forgets a script (NOSCRIPT), the API reloads it via SCRIPT LOAD and retries.',
      'On SIGTERM, it stops accepting requests and waits for embedded workers to drain.',
    ],
  },
  {
    id: 'gate',
    name: 'Auth, token buckets, idempotency',
    at: [1, 2],
    what: 'Verifies the HS256 JWT (constant-time check), deducts from two Redis token buckets (IP and buyer), then claims the idempotency key.',
    why: 'Bad, excessive and duplicate requests stop before they reach stock.',
    input: 'Bearer JWT, client IP and X-Idempotency-Key',
    output: 'The request continues, or 401, 429 (with Retry-After), 409 or a saved earlier answer',
    files: [
      'backend/src/middleware/auth.js',
      'backend/src/middleware/rateLimiter.js',
      'backend/src/scripts/token_bucket.lua',
      'backend/src/middleware/idempotency.js',
    ],
    failures: [
      'Token buckets refill continuously using Redis TIME and also protect admin login and demo runs.',
      'A crashed request frees its key after 30 seconds. A slow one renews it roughly every 10 seconds.',
      'Answers with status 500 or above are not saved, so a retry can succeed.',
      'If Redis fails here, the API answers 503.',
    ],
  },
  {
    id: 'lua',
    name: 'Reservation script',
    at: [1, 3],
    what: 'Checks idempotency replay, the per-user buyer set and stock, then takes a unit, sets the hold using Redis TIME and writes the event.',
    why: 'Redis runs the whole script without interruption, so two buyers cannot take the same last unit or bypass the 1-item cap.',
    input: 'Order, buyer, item, price, idempotency key and hold time',
    output: 'Reserved, already reserved, sold out or the earlier order',
    files: ['backend/src/scripts/reserve_stock.lua', 'backend/src/services/redisService.js'],
    failures: [
      'If the API crashes after the script, a retry returns the original order and takes no second unit.',
      'Stock is checked before it is reduced, so it does not go below zero.',
      'Uses Redis TIME instead of Node’s clock so servers never disagree on expiry.',
    ],
  },
  {
    id: 'claim',
    name: 'Payment script',
    at: [2, 2],
    what: 'Checks owner and deadline with Redis TIME, removes the hold and writes OrderConfirmed.',
    why: 'Payment and expiry compete for the same hold. Only one of them can remove it, so no idempotency key is needed.',
    input: 'Order ID and buyer from POST /api/orders/:id/pay',
    output: '200 confirmed, 403 wrong buyer or 410 expired or already used',
    files: ['backend/src/scripts/claim_hold.lua', 'backend/src/controllers/payment.controller.js'],
    failures: [
      'Of two payments sent together, one gets 200 and the other gets 410.',
      'A payment after the deadline is refused, even if the unit is not back in stock yet.',
    ],
  },
  {
    id: 'holds',
    name: 'Holds and expiry set',
    at: [2, 3],
    what: 'One key per hold, plus a sorted set of order IDs scored by deadline.',
    why: 'Redis key-expiry notifications can be missed during a disconnect. An entry in a sorted set stays until it is handled.',
    input: 'Added by the reservation script',
    output: 'Removed by payment, reclaim or admin item deletion',
    files: ['backend/src/scripts/reserve_stock.lua', 'backend/src/scripts/reclaim_hold.lua'],
    failures: ['A hold key lives one hour past its deadline (holdTtl + 3600), so a late reclaim still knows which item to restock.'],
  },
  {
    id: 'stream',
    name: 'Redis Stream',
    at: [1, 4],
    what: 'orders:stream is an append-only log of OrderReserved, OrderConfirmed and OrderExpired.',
    why: 'Pub/Sub forgets a message as soon as it is sent. The stream keeps it until the worker confirms the database write.',
    input: 'Entries written inside the three order Lua scripts',
    output: 'Batches for the dbSyncers consumer group',
    files: ['backend/src/services/streamService.js'],
    failures: [
      'Entries wait while the worker is down.',
      'Entries leave only when an admin deletes their item, so the stream keeps growing.',
    ],
  },
  {
    id: 'reclaim',
    name: 'Reclaim worker',
    at: [2, 4],
    what: 'Every 2 seconds it finds overdue holds and runs a script that restores stock and removes the buyer from item:{id}:buyers.',
    why: 'Without it, a buyer who leaves would keep a unit forever and stay blocked from retrying.',
    input: 'Overdue order IDs from holds:expiry',
    output: 'One unit back in stock, buyer freed, OrderExpired entry and a live event',
    files: ['backend/src/workers/autoReclaimWorker.js', 'backend/src/scripts/reclaim_hold.lua'],
    failures: [
      'After downtime it picks up every overdue hold.',
      'The script checks Redis TIME again, so an early or repeated call changes nothing.',
    ],
  },
  {
    id: 'sync',
    name: 'Database sync worker',
    at: [1, 5],
    what: 'Reads the stream on a blocking connection, ACKs on a separate connection, and writes orders to PostgreSQL in batches (50 rows or 500 ms).',
    why: 'Many orders become one INSERT, so the database sees a steady load during a burst.',
    input: 'Stream entries through XREADGROUP',
    output: 'One bulk upsert, then XACK',
    files: ['backend/src/workers/dbSyncWorker.js', 'backend/src/services/syncService.js'],
    failures: [
      'It acknowledges entries only after PostgreSQL accepts them.',
      'XAUTOCLAIM recovers entries that a crashed worker left behind.',
      'If the database is down, the batch returns to the buffer for the next try.',
      'Orders of an item that an admin deleted are skipped (WHERE EXISTS).',
      'On SIGTERM, it flushes buffered records before exiting.',
    ],
  },
  {
    id: 'pg',
    name: 'PostgreSQL',
    at: [1, 6],
    what: 'The durable record of items and orders (pool hard-capped at 10 connections).',
    why: 'Redis decides who gets a unit. PostgreSQL keeps the history.',
    input: 'Batched upserts from the sync worker and item changes from Admin',
    output: 'Order counts for /api/metrics and item details for /api/items',
    files: ['backend/sql/init.sql', 'backend/src/config/db.js'],
    failures: [
      'A repeated batch updates the same rows, because order ID is the primary key.',
      'It lags Redis by up to one batch, so it is not the source for live stock.',
    ],
  },
  {
    id: 'admin',
    name: 'Admin & stock scripts',
    at: [2, 6],
    what: 'Code-protected session (SECURITY_CODE, rate-limited per IP) that edits stock by delta, deletes items cleanly and inspects security.',
    why: 'Live stock and holds span PostgreSQL, Redis and the stream, so edits and deletions must stay consistent across all three.',
    input: 'x-access-code session, stock totals and item IDs',
    output: 'Delta-adjusted Redis stock, cascade-deleted orders/holds/stream entries, security report',
    files: [
      'backend/src/routes/admin.routes.js',
      'backend/src/middleware/adminSession.js',
      'backend/src/services/stockService.js',
      'backend/src/scripts/adjust_stock.lua',
      'backend/src/services/cleanupService.js',
      'backend/src/scripts/delete_items.lua',
    ],
    failures: [
      'Stock edits lock the item row (FOR UPDATE) and refuse to drop unsold units below zero.',
      'Deletions remove holds, metadata, buyer sets and stream entries; dbSyncWorker skips deleted items.',
      'The login endpoint allows 5 attempts, then 1 every 5 seconds via token_bucket.lua.',
    ],
  },
  {
    id: 'pubsub',
    name: 'Redis Pub/Sub',
    at: [0, 1],
    what: 'The order:events channel carries reserved, confirmed and expired notices to the API servers.',
    why: 'The reclaim worker is a separate process and has no browser connections of its own.',
    input: 'Messages from the API and the reclaim worker',
    output: 'Messages to the Socket.IO service',
    files: ['backend/src/services/socketService.js'],
    failures: ['Delivery is best effort. A lost message never loses an order.'],
  },
  {
    id: 'socket',
    name: 'Socket.IO',
    at: [0, 0],
    what: 'Pushes each event to the room of the buyer it belongs to, scaled across instances with @socket.io/redis-adapter.',
    why: 'A buyer sees a confirmation or expiry without polling.',
    input: 'Messages from order:events, authenticated by JWT or demo token',
    output: 'order:reserved, order:confirmed and order:expired',
    files: ['backend/src/services/socketService.js'],
    failures: ['A buyer who was offline does not get missed events again.'],
  },
];

/** Lines use the diagram's own units: columns are 1 apart, rows are 1 apart. */
export const links: { from: string; to: string; via?: [number, number][] }[] = [
  { from: 'clients', to: 'api' },
  { from: 'clients', to: 'demo' },
  { from: 'demo', to: 'api', via: [[2, 1]] },
  { from: 'api', to: 'gate' },
  { from: 'gate', to: 'lua' },
  { from: 'gate', to: 'claim' },
  { from: 'lua', to: 'stream' },
  { from: 'lua', to: 'holds' },
  { from: 'claim', to: 'holds' },
  { from: 'claim', to: 'stream', via: [[1.5, 2.25], [1.5, 3.75]] },
  { from: 'holds', to: 'reclaim' },
  { from: 'reclaim', to: 'stream' },
  { from: 'reclaim', to: 'pubsub', via: [[2, 4.55], [0, 4.55]] },
  { from: 'stream', to: 'sync' },
  { from: 'sync', to: 'pg' },
  { from: 'admin', to: 'pg' },
  { from: 'api', to: 'pubsub' },
  { from: 'pubsub', to: 'socket' },
  { from: 'socket', to: 'clients' },
];

const path = (...ids: string[]) => ids.slice(1).map((id, i) => `${ids[i]}>${id}`);

export const flows: { id: string; label: string; text: string; links: string[] }[] = [
  {
    id: 'checkout',
    label: 'Checkout',
    text: 'The answer returns as soon as the script ends. Nothing waits for PostgreSQL.',
    links: [...path('clients', 'api', 'gate', 'lua', 'holds'), ...path('lua', 'stream')],
  },
  {
    id: 'payment',
    label: 'Payment',
    text: 'Payment passes auth and the rate limit but needs no idempotency key: the hold can be used only once.',
    links: [...path('clients', 'api', 'gate', 'claim', 'holds'), ...path('claim', 'stream')],
  },
  {
    id: 'expiry',
    label: 'Expiry',
    text: 'No client request is involved. The worker finds the overdue hold and restores the unit.',
    links: [...path('holds', 'reclaim', 'stream'), ...path('reclaim', 'pubsub', 'socket', 'clients')],
  },
  {
    id: 'storage',
    label: 'Database sync',
    text: 'Orders reach PostgreSQL in the background, in batches.',
    links: path('stream', 'sync', 'pg'),
  },
  {
    id: 'live',
    label: 'Live updates',
    text: 'Notices travel beside the order data and may be lost without harm.',
    links: path('api', 'pubsub', 'socket', 'clients'),
  },
  {
    id: 'demo',
    label: 'Demo mode',
    text: 'The server sends the run’s concurrent checkouts over loopback and streams results back as NDJSON.',
    links: path('clients', 'demo', 'api', 'gate', 'lua'),
  },
  {
    id: 'admin',
    label: 'Admin',
    text: 'Stock edits lock the PostgreSQL row and adjust Redis by delta; deletions clean PostgreSQL, holds and stream entries.',
    links: path('admin', 'pg'),
  },
];

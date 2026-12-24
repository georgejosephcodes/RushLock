/**
 * tests/rushlock.test.js
 *
 * Integration tests covering RushLock's concurrency, atomic Lua transitions,
 * idempotency edge cases (>30s slow request, crash expiry, user scoping),
 * authorization, payment-vs-expiry atomicity, and XAUTOCLAIM DB recovery.
 *
 * Requires Docker Compose stack running with RATE_LIMIT_PER_SECOND=10000
 * (see .env / .env.local).
 */

'use strict';

require('dotenv').config({ path: '.env.local', override: false });
require('dotenv').config();

const http           = require('http');
const crypto         = require('crypto');
const express        = require('express');
const { v4: uuidv4 } = require('uuid');
const Redis          = require('ioredis');
const { Pool }       = require('pg');

const BASE_URL = process.env.BASE_URL || 'http://localhost:8080';

function devAuthHeaders(userId) {
  if (process.env.JWT_SECRET) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const nowSec = Math.floor(Date.now() / 1000);
    const body   = Buffer.from(JSON.stringify({ sub: userId, iat: nowSec, exp: nowSec + 3600 })).toString('base64url');
    const sig    = crypto.createHmac('sha256', process.env.JWT_SECRET).update(`${header}.${body}`).digest('base64url');
    return { authorization: `Bearer ${header}.${body}.${sig}` };
  }
  return { 'x-dev-user-id': userId };
}

jest.setTimeout(25000);

let redis;
let pool;

async function createTestItem({ totalStock = 10, priceCents = 500, saleStartAt = '2026-01-01T00:00:00Z' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (process.env.ADMIN_TOKEN) {
    headers['x-admin-token'] = process.env.ADMIN_TOKEN;
  }
  const res = await fetch(`${BASE_URL}/api/items`, {
    method:  'POST',
    headers,
    body:    JSON.stringify({
      title: `Test Drop ${uuidv4().slice(0, 8)}`,
      priceCents,
      totalStock,
      saleStartAt,
    }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function checkoutRequest({ itemId, userId, idempotencyKey }) {
  const res = await fetch(`${BASE_URL}/api/orders/checkout`, {
    method:  'POST',
    headers: {
      'content-type':      'application/json',
      'x-idempotency-key': idempotencyKey,
      ...devAuthHeaders(userId),
    },
    body: JSON.stringify({ itemId }),
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function payRequest({ orderId, userId }) {
  const res = await fetch(`${BASE_URL}/api/orders/${orderId}/pay`, {
    method:  'POST',
    headers: devAuthHeaders(userId),
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function waitForCondition(fn, timeoutMs = 8000, intervalMs = 150) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

beforeAll(async () => {
  redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6380');
  pool  = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://rushlock:rushlock@localhost:5433/rushlock',
    max: 2,
  });
  const res = await fetch(`${BASE_URL}/health`);
  expect(res.status).toBe(200);
});

afterAll(async () => {
  if (pool) await pool.end();
  if (redis) redis.disconnect();
  const { getRedisClient } = require('../src/config/redis');
  const { pool: appPool }  = require('../src/config/db');
  await appPool.end().catch(() => {});
  getRedisClient().disconnect();
});

describe('RushLock Integration Tests', () => {
  test('1. Last-item race: 20 concurrent requests for stock=1 → exactly 1 RESERVED, 19 SOLD_OUT', async () => {
    const item = await createTestItem({ totalStock: 1 });

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        checkoutRequest({
          itemId:         item.id,
          userId:         `race_user_${i}`,
          idempotencyKey: uuidv4(),
        })
      )
    );

    const reserved = results.filter(r => r.status === 202);
    const soldOut  = results.filter(r => r.status === 409 && r.body.status === 'SOLD_OUT');

    expect(reserved).toHaveLength(1);
    expect(soldOut).toHaveLength(19);

    const stock = await redis.get(`item:${item.id}:stock`);
    expect(stock).toBe('0');
  });

  test('2. Idempotency: concurrent duplicate returns 202 + 409/202, replay works, and different users are isolated', async () => {
    const item   = await createTestItem({ totalStock: 5 });
    const shared = `shared-key-${uuidv4()}`;

    // Two simultaneous requests with the same user and key
    const [c1, c2] = await Promise.all([
      checkoutRequest({ itemId: item.id, userId: 'user_alpha', idempotencyKey: shared }),
      checkoutRequest({ itemId: item.id, userId: 'user_alpha', idempotencyKey: shared }),
    ]);

    const successes = [c1, c2].filter(r => r.status === 202);
    const conflicts = [c1, c2].filter(r => r.status === 409);
    expect(successes.length).toBeGreaterThanOrEqual(1);
    expect(successes.length + conflicts.length).toBe(2);
    if (successes.length === 2) {
      expect(c1.body.orderId).toBe(c2.body.orderId);
    }
    expect(await redis.get(`item:${item.id}:stock`)).toBe('4');

    // Replay after completion returns the original orderId without decrementing stock
    await new Promise(r => setTimeout(r, 100));
    const retry = await checkoutRequest({ itemId: item.id, userId: 'user_alpha', idempotencyKey: shared });
    expect(retry.status).toBe(202);
    expect(retry.body.orderId).toBe(successes[0].body.orderId);
    expect(await redis.get(`item:${item.id}:stock`)).toBe('4');

    // Different user reusing the same key gets their own order and decrements stock
    const otherUser = await checkoutRequest({ itemId: item.id, userId: 'user_beta', idempotencyKey: shared });
    expect(otherUser.status).toBe(202);
    expect(otherUser.body.orderId).not.toBe(successes[0].body.orderId);
    expect(await redis.get(`item:${item.id}:stock`)).toBe('3');
  });

  test('3. Payment rejects non-owner (403), prevents double-pay (200 + 410), and atomically writes OrderConfirmed to PG', async () => {
    const item = await createTestItem({ totalStock: 2, priceCents: 1200 });
    const res  = await checkoutRequest({
      itemId:         item.id,
      userId:         'owner_user',
      idempotencyKey: uuidv4(),
    });
    expect(res.status).toBe(202);
    const { orderId } = res.body;

    // Hold is created synchronously inside reserve_stock.lua (no async worker race)
    expect(await redis.get(`hold:${orderId}`)).not.toBeNull();

    // Another user tries to pay -> 403 Forbidden, hold preserved
    const stealAttempt = await payRequest({ orderId, userId: 'attacker_user' });
    expect(stealAttempt.status).toBe(403);
    expect(await redis.get(`hold:${orderId}`)).not.toBeNull();

    // Owner fires two concurrent pay requests -> 1 succeeds (200), 1 rejected (410)
    const [p1, p2] = await Promise.all([
      payRequest({ orderId, userId: 'owner_user' }),
      payRequest({ orderId, userId: 'owner_user' }),
    ]);
    const statuses = [p1.status, p2.status].sort();
    expect(statuses).toEqual([200, 410]);

    const row = await waitForCondition(async () => {
      const { rows } = await pool.query('SELECT status, amount_cents FROM orders WHERE id = $1', [orderId]);
      return rows[0]?.status === 'CONFIRMED' ? rows[0] : null;
    });
    expect(row.amount_cents).toBe(1200);
  });

  test('4. Sale window enforcement blocks checkout before saleStartAt', async () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    const item   = await createTestItem({ totalStock: 3, saleStartAt: future });

    const res = await checkoutRequest({
      itemId:         item.id,
      userId:         'early_user',
      idempotencyKey: uuidv4(),
    });

    expect(res.status).toBe(403);
    expect(res.body.status).toBe('NOT_STARTED');
    expect(await redis.get(`item:${item.id}:stock`)).toBe('3');
  });

  test('5. Expired hold rejects late payment (410) and autoReclaimWorker atomically restores stock + marks EXPIRED', async () => {
    const item = await createTestItem({ totalStock: 1 });
    const res  = await checkoutRequest({
      itemId:         item.id,
      userId:         'slow_user',
      idempotencyKey: uuidv4(),
    });
    expect(res.status).toBe(202);
    const { orderId } = res.body;

    // Hold is created synchronously inside reserve_stock.lua (no async worker race)
    expect(await redis.get(`hold:${orderId}`)).not.toBeNull();
    expect(await redis.get(`item:${item.id}:stock`)).toBe('0');

    // Backdate hold expiry to simulate timeout elapsed before reclaim worker polls
    const pastTs = Date.now() - 1000;
    await redis.set(`hold:${orderId}`, `slow_user:${item.id}:${pastTs}`, 'EX', 3600);
    await redis.zadd('holds:expiry', pastTs, orderId);

    const latePay = await payRequest({ orderId, userId: 'slow_user' });
    expect(latePay.status).toBe(410);

    await waitForCondition(async () => (await redis.get(`item:${item.id}:stock`)) === '1');
    const row = await waitForCondition(async () => {
      const { rows } = await pool.query('SELECT status FROM orders WHERE id = $1', [orderId]);
      return rows[0]?.status === 'EXPIRED' ? rows[0] : null;
    });
    expect(row.status).toBe('EXPIRED');

    // After hold expires & is reclaimed, the same user can retry buying
    const retryAfterExpiry = await checkoutRequest({
      itemId:         item.id,
      userId:         'slow_user',
      idempotencyKey: uuidv4(),
    });
    expect(retryAfterExpiry.status).toBe(202);
  });

  test('6. DB sync XAUTOCLAIM recovers pending entries belonging to a different dead consumer', async () => {
    const item      = await createTestItem({ totalStock: 1 });
    const orderId   = uuidv4();
    const streamKey = `test:orders:stream:${uuidv4()}`;
    const groupName = 'testDbSyncers';

    await redis.xgroup('CREATE', streamKey, groupName, '0', 'MKSTREAM');
    await redis.xadd(
      streamKey, '*',
      'event', 'OrderReserved',
      'orderId', orderId,
      'userId', 'crashed_worker_user',
      'itemId', item.id,
      'amountCents', '500',
      'idempotencyKey', `crashed_worker_user:${uuidv4()}`,
      'timestamp', String(Date.now())
    );

    // Simulate an old consumer PID reading the entry and crashing before XACK
    const readByDead = await redis.xreadgroup(
      'GROUP', groupName, 'dbsync-dead-111',
      'COUNT', 1,
      'STREAMS', streamKey, '>'
    );
    expect(readByDead?.[0]?.[1]).toHaveLength(1);

    // Wait past idle threshold (150ms for test) and run recovery as a new consumer PID
    await new Promise(r => setTimeout(r, 200));

    const { setOnFlushed }        = require('../src/services/syncService');
    const { reclaimStalePending } = require('../src/workers/dbSyncWorker');

    try {
      setOnFlushed(async (streamIds) => {
        await redis.xack(streamKey, groupName, ...streamIds);
      });

      await reclaimStalePending(redis, 150, {
        streamKey,
        groupName,
        consumer: 'dbsync-new-222',
      });

      const { rows } = await pool.query('SELECT status FROM orders WHERE id = $1', [orderId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('RESERVED');

      const pendingAfter = await redis.xpending(streamKey, groupName);
      expect(pendingAfter[0]).toBe(0);
    } finally {
      await redis.del(streamKey);
    }
  });

  test('7. Idempotency pending lease renews while in-flight (>TTL) and expires after API crash', async () => {
    process.env.IDEMPOTENCY_PENDING_TTL_SECONDS = '2';

    let idempotency;
    let getRedisClient;
    jest.isolateModules(() => {
      ({ idempotency }    = require('../src/middleware/idempotency'));
      ({ getRedisClient } = require('../src/config/redis'));
    });

    let releaseSlowHandler;
    let handlerCalls = 0;

    const app = express();
    app.use(express.json());
    app.post('/slow', idempotency, async (_req, res) => {
      handlerCalls++;
      await new Promise(resolve => { releaseSlowHandler = resolve; });
      return res.status(202).json({ ok: true, call: handlerCalls });
    });

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port   = server.address().port;
    const url    = `http://127.0.0.1:${port}/slow`;

    try {
      const slowKey = `slow-${uuidv4()}`;

      // Start slow request (> 2s pending TTL)
      const slowReqPromise = fetch(url, {
        method:  'POST',
        headers: { 'x-idempotency-key': slowKey, 'x-dev-user-id': 'slow_lease_user' },
      });

      // Wait 2.6s (exceeds initial 2s TTL — heartbeat at ~0.66s/1.3s/2s keeps lock alive)
      await new Promise(r => setTimeout(r, 2600));

      const dupWhileInFlight = await fetch(url, {
        method:  'POST',
        headers: { 'x-idempotency-key': slowKey, 'x-dev-user-id': 'slow_lease_user' },
      });
      expect(dupWhileInFlight.status).toBe(409);
      expect(handlerCalls).toBe(1);

      // Finish original slow request and confirm replay
      releaseSlowHandler();
      const slowResp = await slowReqPromise;
      expect(slowResp.status).toBe(202);
      expect(await slowResp.json()).toEqual({ ok: true, call: 1 });

      await new Promise(r => setTimeout(r, 100));
      const replay = await fetch(url, {
        method:  'POST',
        headers: { 'x-idempotency-key': slowKey, 'x-dev-user-id': 'slow_lease_user' },
      });
      expect(replay.status).toBe(202);
      expect(await replay.json()).toEqual({ ok: true, call: 1 });
      expect(handlerCalls).toBe(1);

      // Simulate API crash while key is pending (no renewal, no completion)
      const crashKey = `crash-${uuidv4()}`;
      await redis.set(`idempotency:crash_user:${crashKey}`, `pending:${uuidv4()}`, 'NX', 'EX', 2);

      const immediateRetry = await fetch(url, {
        method:  'POST',
        headers: { 'x-idempotency-key': crashKey, 'x-dev-user-id': 'crash_user' },
      });
      expect(immediateRetry.status).toBe(409);

      // Wait past 2s crash expiry -> next retry succeeds
      await new Promise(r => setTimeout(r, 2200));
      const retryAfterCrash = fetch(url, {
        method:  'POST',
        headers: { 'x-idempotency-key': crashKey, 'x-dev-user-id': 'crash_user' },
      });
      await waitForCondition(() => typeof releaseSlowHandler === 'function' && handlerCalls === 2);
      releaseSlowHandler();
      const recoveredResp = await retryAfterCrash;
      expect(recoveredResp.status).toBe(202);
    } finally {
      await new Promise(resolve => server.close(resolve));
      getRedisClient().disconnect();
    }
  });

  test('8. Crash after reserve_stock.lua before HTTP response cache: retry returns original orderId, single decrement, single OrderReserved, user isolated', async () => {
    const item = await createTestItem({ totalStock: 2, priceCents: 500 });
    const sharedKey = `post-lua-crash-${uuidv4()}`;
    const originalOrderId = uuidv4();

    const { reserveStock }      = require('../src/services/redisService');
    const { COMPLETED_TTL_SEC } = require('../src/middleware/idempotency');

    const mappingKeyA   = `reservation:idempotency:crash_user_A:${sharedKey}`;
    const httpCacheKeyA = `idempotency:crash_user_A:${sharedKey}`;

    // 1. Simulate pending lease acquired, reserve_stock.lua succeeds, then API crashes
    //    before idempotency.js caches the 202 HTTP response, and the short lease expires.
    await redis.set(httpCacheKeyA, `pending:${uuidv4()}`, 'NX', 'EX', 1);
    const luaRes = await reserveStock({
      orderId:           originalOrderId,
      userId:            'crash_user_A',
      itemId:            item.id,
      amountCents:       500,
      idempotencyKey:    `crash_user_A:${sharedKey}`,
      reservationKey:    mappingKeyA,
      mappingTtlSeconds: COMPLETED_TTL_SEC,
    });
    expect(luaRes.status).toBe('SUCCESS');
    expect(await redis.get(`item:${item.id}:stock`)).toBe('1');

    // Wait for pending HTTP lease to expire (no cached HTTP response exists)
    await new Promise(r => setTimeout(r, 1200));
    expect(await redis.get(httpCacheKeyA)).toBeNull();

    // Verify durable reservation mapping TTL matches completed idempotency retention (86400s)
    const mappingTtl = await redis.ttl(mappingKeyA);
    expect(mappingTtl).toBeGreaterThan(86300);
    expect(mappingTtl).toBeLessThanOrEqual(COMPLETED_TTL_SEC);

    // 2. Retry the exact same request via HTTP against the live Docker stack
    const retry = await checkoutRequest({
      itemId:         item.id,
      userId:         'crash_user_A',
      idempotencyKey: sharedKey,
    });
    expect(retry.status).toBe(202);
    expect(retry.body.orderId).toBe(originalOrderId);
    expect(await redis.get(`item:${item.id}:stock`)).toBe('1');

    // Verify only ONE OrderReserved event exists in orders:stream for crash_user_A
    const streamEntries = await redis.xrange('orders:stream', '-', '+');
    const parseStreamObj = (arr) => {
      const o = {};
      for (let i = 0; i < arr.length; i += 2) o[arr[i]] = arr[i + 1];
      return o;
    };
    const userAEvents = streamEntries
      .map(([, fields]) => parseStreamObj(fields))
      .filter(e => e.event === 'OrderReserved' && e.itemId === item.id && e.userId === 'crash_user_A');
    expect(userAEvents).toHaveLength(1);
    expect(userAEvents[0].orderId).toBe(originalOrderId);

    // 3. Different user with the exact same X-Idempotency-Key is isolated and reserves the remaining unit
    const userBResp = await checkoutRequest({
      itemId:         item.id,
      userId:         'crash_user_B',
      idempotencyKey: sharedKey,
    });
    expect(userBResp.status).toBe(202);
    expect(userBResp.body.orderId).not.toBe(originalOrderId);
    expect(await redis.get(`item:${item.id}:stock`)).toBe('0');

    const entriesAfterB = await redis.xrange('orders:stream', '-', '+');
    const userAEventsAfterB = entriesAfterB
      .map(([, fields]) => parseStreamObj(fields))
      .filter(e => e.event === 'OrderReserved' && e.itemId === item.id && e.userId === 'crash_user_A');
    const userBEventsAfterB = entriesAfterB
      .map(([, fields]) => parseStreamObj(fields))
      .filter(e => e.event === 'OrderReserved' && e.itemId === item.id && e.userId === 'crash_user_B');
    expect(userAEventsAfterB).toHaveLength(1);
    expect(userBEventsAfterB).toHaveLength(1);

    // 4. Even when stock is now 0, deleting HTTP cache & retrying crash_user_A still replays originalOrderId (not 409)
    await redis.del(httpCacheKeyA);
    const zeroStockRetry = await checkoutRequest({
      itemId:         item.id,
      userId:         'crash_user_A',
      idempotencyKey: sharedKey,
    });
    expect(zeroStockRetry.status).toBe(202);
    expect(zeroStockRetry.body.orderId).toBe(originalOrderId);
  });

  test('9. Metrics reads active items via items:active set and requireAdmin enforces x-admin-token', async () => {
    const item = await createTestItem({ totalStock: 7 });
    const metricsRes = await fetch(`${BASE_URL}/api/metrics`);
    expect(metricsRes.status).toBe(200);
    const metrics = await metricsRes.json();
    expect(metrics.items[item.id]).toBe(7);

    const prevToken = process.env.ADMIN_TOKEN;
    const prevEnv   = process.env.NODE_ENV;
    process.env.ADMIN_TOKEN = 'super-secret-admin-token';

    let requireAdmin;
    jest.isolateModules(() => {
      ({ requireAdmin } = require('../src/middleware/admin'));
    });

    const app = express();
    app.post('/admin-test', requireAdmin, (_req, res) => res.status(200).json({ ok: true }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/admin-test`;

    try {
      expect((await fetch(url, { method: 'POST' })).status).toBe(401);
      expect((await fetch(url, { method: 'POST', headers: { 'x-admin-token': 'wrong' } })).status).toBe(403);
      expect((await fetch(url, { method: 'POST', headers: { 'x-admin-token': 'super-secret-admin-token' } })).status).toBe(200);
    } finally {
      if (prevToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevToken;
      process.env.NODE_ENV = prevEnv;
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('10. Buyer JWT auth verifies Bearer tokens and per-user 1-item cap blocks repeat buyer with new idempotency key', async () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-jwt-secret-key';

    let requireAuth;
    let signJwt;
    jest.isolateModules(() => {
      ({ requireAuth, signJwt } = require('../src/middleware/auth'));
    });

    const app = express();
    app.get('/auth-test', requireAuth, (req, res) => res.status(200).json({ userId: req.userId }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/auth-test`;

    try {
      expect((await fetch(url)).status).toBe(401);
      expect((await fetch(url, { headers: { authorization: 'Bearer bad.token.here' } })).status).toBe(401);

      const expired = signJwt({ sub: 'buyer_1' }, 'test-jwt-secret-key', -10);
      expect((await fetch(url, { headers: { authorization: `Bearer ${expired}` } })).status).toBe(401);

      const valid    = signJwt({ sub: 'buyer_1' }, 'test-jwt-secret-key', 60);
      const validRes = await fetch(url, { headers: { authorization: `Bearer ${valid}` } });
      expect(validRes.status).toBe(200);
      expect(await validRes.json()).toEqual({ userId: 'buyer_1' });
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevSecret;
      await new Promise(resolve => server.close(resolve));
    }

    // Per-user 1-item cap enforcement
    const item = await createTestItem({ totalStock: 2 });
    const first = await checkoutRequest({
      itemId:         item.id,
      userId:         'capped_buyer',
      idempotencyKey: uuidv4(),
    });
    expect(first.status).toBe(202);

    const repeatWithNewKey = await checkoutRequest({
      itemId:         item.id,
      userId:         'capped_buyer',
      idempotencyKey: uuidv4(),
    });
    expect(repeatWithNewKey.status).toBe(409);
    expect(repeatWithNewKey.body.status).toBe('ALREADY_RESERVED');
    expect(await redis.get(`item:${item.id}:stock`)).toBe('1');

    const otherBuyer = await checkoutRequest({
      itemId:         item.id,
      userId:         'second_buyer',
      idempotencyKey: uuidv4(),
    });
    expect(otherBuyer.status).toBe(202);
    expect(await redis.get(`item:${item.id}:stock`)).toBe('0');
  });

  test('11. Token-bucket rate limiter sets Retry-After on 429', async () => {
    const prevIpRate   = process.env.RATE_LIMIT_PER_SECOND;
    const prevUserRate = process.env.USER_RATE_LIMIT_PER_SECOND;
    process.env.RATE_LIMIT_PER_SECOND      = '100';
    process.env.USER_RATE_LIMIT_PER_SECOND = '2';

    let rateLimiter;
    let getRedisClient;
    jest.isolateModules(() => {
      ({ rateLimiter }    = require('../src/middleware/rateLimiter'));
      ({ getRedisClient } = require('../src/config/redis'));
    });

    const app = express();
    app.set('trust proxy', 1);
    app.post('/limited', rateLimiter, (_req, res) => res.status(200).json({ ok: true }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url  = `http://127.0.0.1:${server.address().port}/limited`;
    const user = `bucket_user_${uuidv4().slice(0, 8)}`;

    try {
      const r1 = await fetch(url, { method: 'POST', headers: { 'x-dev-user-id': user } });
      const r2 = await fetch(url, { method: 'POST', headers: { 'x-dev-user-id': user } });
      const r3 = await fetch(url, { method: 'POST', headers: { 'x-dev-user-id': user } });

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(Number(r3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    } finally {
      if (prevIpRate === undefined) delete process.env.RATE_LIMIT_PER_SECOND;
      else process.env.RATE_LIMIT_PER_SECOND = prevIpRate;
      if (prevUserRate === undefined) delete process.env.USER_RATE_LIMIT_PER_SECOND;
      else process.env.USER_RATE_LIMIT_PER_SECOND = prevUserRate;
      await new Promise(resolve => server.close(resolve));
      getRedisClient().disconnect();
    }
  });

  test('12. Clean embedded-worker SIGTERM shutdown', async () => {
    const { spawn } = require('child_process');

    const child = spawn(process.execPath, ['src/server.js'], {
      env: {
        ...process.env,
        PORT:          '0',
        EMBED_WORKERS: 'true',
        INSTANCE_ID:   'embed-shutdown-test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stdout += chunk.toString(); });

    await waitForCondition(() => stdout.includes('Embedded 2 background worker(s)') && stdout.includes('listening on port'));
    child.kill('SIGTERM');

    const exitCode = await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Embedded shutdown timed out. Output:\n${stdout}`));
      }, 8000);
      child.once('exit', (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });

    expect(exitCode).toBe(0);
    expect(stdout).toContain('Shutdown complete');
  });

  test('16. Demo run sends its burst once, never oversells, and its token opens nothing else', async () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'demo-secret';
    let appRedis;
    let appPool;
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    jest.isolateModules(() => {
      app.use('/api/demo', require('../src/routes/demo.routes'));
      app.use('/api/orders/checkout', require('../src/routes/checkout.routes'));
      app.use('/api/orders', require('../src/routes/payment.routes'));
      appRedis = require('../src/config/redis').getRedisClient();
      appPool  = require('../src/config/db').pool;
    });
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const ip   = `test-${uuidv4()}`;
    const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method:  'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers },
      body:    JSON.stringify(body),
    });

    try {
      expect((await post('/demo/runs', { units: 101, hold: 30 })).status).toBe(400);
      const { id, token, item } = await (await post('/demo/runs', { units: 5, hold: 30 })).json();
      const auth   = { authorization: `Bearer ${token}` };
      const buyers = Array.from({ length: 60 }, (_, n) => ({ userId: `sim-${id}-${n}`, key: `k-${n}` }));

      expect((await post('/demo/checkout', { concurrency: 50, buyers })).status).toBe(401);
      const burst = await post('/demo/checkout', { concurrency: 50, buyers }, auth);
      const lines = (await burst.text()).trim().split('\n').map(line => JSON.parse(line));
      const answers = lines.filter(line => 'status' in line);
      expect(answers.filter(a => a.status === 202)).toHaveLength(5);
      expect(answers.filter(a => a.body?.status === 'SOLD_OUT')).toHaveLength(55);
      expect(await redis.get(`item:${item.id}:stock`)).toBe('0');
      expect((await post('/demo/checkout', { concurrency: 1, buyers }, auth)).status).toBe(409);

      const winner = answers.find(a => a.status === 202);
      const pay    = (userId) => post(`/orders/${winner.body.orderId}/pay`, {}, { ...auth, 'x-dev-user-id': userId });
      expect((await pay('someone-else')).status).toBe(401);
      expect((await pay(buyers[winner.n].userId)).status).toBe(200);

      const other = await createTestItem({ totalStock: 1 });
      const stray = await post('/orders/checkout', { itemId: other.id },
        { ...auth, 'x-dev-user-id': `sim-${id}-x`, 'x-idempotency-key': uuidv4() });
      expect(stray.status).toBe(403);
      expect(await redis.get(`item:${other.id}:stock`)).toBe('1');
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevSecret;
      await new Promise(resolve => server.close(resolve));
      appRedis.disconnect();
      await appPool.end();
    }
  });

  describe('Admin', () => {
    const code = 'right-code';
    let server;
    let ip;
    let getRedisClient;
    let appPool;
    let prevCode;

    beforeAll(async () => {
      prevCode = process.env.SECURITY_CODE;
      process.env.SECURITY_CODE = code;
      let adminRoutes;
      jest.isolateModules(() => {
        adminRoutes         = require('../src/routes/admin.routes');
        ({ getRedisClient } = require('../src/config/redis'));
        ({ pool: appPool }  = require('../src/config/db'));
      });
      const app = express();
      app.set('trust proxy', 1);
      app.use(express.json());
      app.use('/admin', adminRoutes);
      server = http.createServer(app);
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    });

    beforeEach(() => { ip = `test-${uuidv4()}`; });

    afterAll(async () => {
      if (prevCode === undefined) delete process.env.SECURITY_CODE;
      else process.env.SECURITY_CODE = prevCode;
      await new Promise(resolve => server.close(resolve));
      getRedisClient().disconnect();
      await appPool.end();
    });

    const call = (path, { method = 'GET', headers = {}, body } = {}) =>
      fetch(`http://127.0.0.1:${server.address().port}/admin${path}`, {
        method,
        headers: { 'x-forwarded-for': ip, 'content-type': 'application/json', ...headers },
        body: body && JSON.stringify(body),
      });
    const open = (value) => call('/session', { method: 'POST', headers: value ? { 'x-access-code': value } : {} });
    const login = async () => ({ authorization: `Bearer ${(await (await open(code)).json()).token}` });

    test('13. Admin needs SECURITY_CODE, limits attempts and reports no secrets', async () => {
      expect((await open()).status).toBe(401);
      expect((await open('wrong-code')).status).toBe(403);
      const headers = await login();

      expect((await call('/security')).status).toBe(401);
      expect((await call('/items', { headers: { authorization: `Bearer ${code}` } })).status).toBe(401);
      expect((await call('/items/delete', { method: 'POST', body: { ids: [uuidv4()] } })).status).toBe(401);

      const text = await (await call('/security', { headers })).text();
      expect(JSON.parse(text).checks.length).toBeGreaterThan(0);
      for (const secret of [code, process.env.DATABASE_URL, process.env.REDIS_URL]) {
        if (secret) expect(text).not.toContain(secret);
      }

      await open('wrong-code');
      await open('wrong-code');
      const limited = await open(code);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    });

    test('14. Deleting an item removes its data, keeps other items and never stalls the DB sync', async () => {
      const headers = await login();
      const doomed  = await createTestItem({ totalStock: 3 });
      const kept    = await createTestItem({ totalStock: 3 });
      const buy = (item, userId) => checkoutRequest({ itemId: item.id, userId, idempotencyKey: uuidv4() });
      const rowOf = (orderId) => pool.query('SELECT status FROM orders WHERE id = $1', [orderId]).then(r => r.rows[0]);

      const paid = (await buy(doomed, 'admin_a')).body.orderId;
      const held = (await buy(doomed, 'admin_b')).body.orderId;
      const other = (await buy(kept, 'admin_a')).body.orderId;
      await payRequest({ orderId: paid, userId: 'admin_a' });
      await waitForCondition(async () => (await rowOf(paid))?.status === 'CONFIRMED' && (await rowOf(held)));

      const listed = (await (await call('/items', { headers })).json()).find(i => i.id === doomed.id);
      expect(listed).toMatchObject({ stock: 1, held: 1, confirmed: 1, expired: 0 });

      // Not waiting for the sync here: this order may still be on its way to PostgreSQL.
      const late = (await buy(doomed, 'admin_c')).body.orderId;
      const res  = await call('/items/delete', { method: 'POST', headers, body: { ids: [doomed.id] } });
      expect(res.status).toBe(200);
      expect((await res.json()).deleted).toMatchObject({ items: 1, holds: 2 });

      expect(await redis.exists(`item:${doomed.id}:stock`, `item:${doomed.id}:meta`, `item:${doomed.id}:buyers`, `hold:${held}`, `hold:${late}`)).toBe(0);
      expect(await redis.zscore('holds:expiry', held)).toBeNull();
      expect(await redis.sismember('items:active', doomed.id)).toBe(0);
      const stream = JSON.stringify(await redis.xrange('orders:stream', '-', '+'));
      expect(stream).not.toContain(doomed.id);
      expect(stream).toContain(other);
      expect((await payRequest({ orderId: held, userId: 'admin_b' })).status).toBe(410);
      expect((await buy(doomed, 'admin_d')).status).toBe(404);

      // An event for the deleted item reaches the worker in the same batch as a valid order.
      const ghost = uuidv4();
      await redis.xadd('orders:stream', '*', 'event', 'OrderReserved', 'orderId', ghost, 'userId', 'ghost',
        'itemId', doomed.id, 'amountCents', '500', 'idempotencyKey', `ghost:${ghost}`, 'timestamp', String(Date.now()));
      const after = (await buy(kept, 'admin_e')).body.orderId;
      await waitForCondition(() => rowOf(after));
      for (const id of [ghost, paid, held, late]) expect(await rowOf(id)).toBeUndefined();
      expect((await rowOf(other)).status).toBe('RESERVED');
      expect(await redis.get(`item:${kept.id}:stock`)).toBe('1');
      await call('/items/delete', { method: 'POST', headers, body: { ids: [doomed.id, kept.id] } });
    });

    test('15. Editing stock keeps held units, survives concurrent checkouts and never goes negative', async () => {
      const headers = await login();
      const item    = await createTestItem({ totalStock: 1 });
      const buy = (userId) => checkoutRequest({ itemId: item.id, userId, idempotencyKey: uuidv4() });
      const set = (totalStock, id = item.id) => call(`/items/${id}/stock`, { method: 'POST', headers, body: { totalStock } });

      expect((await call(`/items/${item.id}/stock`, { method: 'POST', body: { totalStock: 5 } })).status).toBe(401);
      expect((await set(-1)).status).toBe(400);
      expect((await set(1.5)).status).toBe(400);
      expect((await set(5, uuidv4())).status).toBe(404);

      expect((await buy('stock_a')).status).toBe(202);
      expect((await buy('stock_b')).status).toBe(409);
      expect((await set(0)).status).toBe(409);

      const [raised, ...bought] = await Promise.all([set(20), ...Array.from({ length: 10 }, (_, i) => buy(`stock_race_${i}`))]);
      expect(raised.status).toBe(200);
      const sold = 1 + bought.filter(r => r.status === 202).length;
      expect(await redis.get(`item:${item.id}:stock`)).toBe(String(20 - sold));

      expect(await (await set(sold)).json()).toEqual({ totalStock: sold, stock: 0 });
      expect((await buy('stock_c')).status).toBe(409);
      const { rows } = await pool.query('SELECT total_stock FROM items WHERE id = $1', [item.id]);
      expect(rows[0].total_stock).toBe(sold);

      await redis.del(`item:${item.id}:stock`);
      expect((await set(50)).status).toBe(409);
      await call('/items/delete', { method: 'POST', headers, body: { ids: [item.id] } });
    });
  });
});

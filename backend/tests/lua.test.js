'use strict';

require('dotenv').config({ path: '.env.local', override: false });
require('dotenv').config();

const fs            = require('fs');
const path          = require('path');
const net           = require('net');
const { spawn, execFileSync } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const Redis         = require('ioredis');

const loadLua = (name) => fs.readFileSync(path.join(__dirname, '../src/scripts', name), 'utf8');

function hasRedisServerBinary() {
  try {
    execFileSync('redis-server', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function waitForPing(redis, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await redis.ping()) === 'PONG') return;
    } catch {
      // retry until ready
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for Redis');
}

describe('Redis Lua scripts (real Valkey/Redis execution)', () => {
  let proc;
  let redis;
  const scripts = {};
  const createdKeys = [];
  const track = (...keys) => { createdKeys.push(...keys); return keys; };

  beforeAll(async () => {
    if (hasRedisServerBinary()) {
      const port = await findFreePort();
      proc = spawn('redis-server', [
        '--port', String(port),
        '--bind', '127.0.0.1',
        '--save', '',
        '--appendonly', 'no',
        '--loglevel', 'warning',
      ], { stdio: 'ignore' });
      redis = new Redis(`redis://127.0.0.1:${port}`, { lazyConnect: false });
    } else {
      // CI runners without host redis-server use the Docker Compose Redis via REDIS_URL.
      redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6380', { lazyConnect: false });
    }
    await waitForPing(redis);

    for (const name of [
      'reserve_stock.lua',
      'claim_hold.lua',
      'reclaim_hold.lua',
      'token_bucket.lua',
      'adjust_stock.lua',
      'delete_items.lua',
    ]) {
      scripts[name] = await redis.script('LOAD', loadLua(name));
    }
  });

  afterAll(async () => {
    if (redis) {
      if (createdKeys.length > 0) await redis.del(...createdKeys).catch(() => {});
      redis.disconnect();
    }
    if (proc) proc.kill('SIGTERM');
  });

  afterEach(async () => {
    if (createdKeys.length > 0) {
      await redis.del(...createdKeys).catch(() => {});
      createdKeys.length = 0;
    }
  });

  test('reserve_stock.lua prevents overselling, enforces 1/user cap and idempotent replay at zero stock', async () => {
    const itemId    = uuidv4();
    const ns        = uuidv4().slice(0, 8);
    const streamKey = `test:stream:${ns}`;
    const expiryKey = `test:expiry:${ns}`;
    const stockKey  = `item:${itemId}:stock`;
    const buyersKey = `item:${itemId}:buyers`;
    track(streamKey, expiryKey, stockKey, buyersKey);
    await redis.set(stockKey, '1');

    const orderIds = Array.from({ length: 100 }, (_, i) => `lua-o-${ns}-${i}`);
    const mapKeys  = orderIds.map((_, i) => `reservation:idempotency:u-${ns}-${i}:k-${ns}-${i}`);
    const holdKeys = orderIds.map((id) => `hold:${id}`);
    track(...mapKeys, ...holdKeys);

    const results = await Promise.all(
      orderIds.map((orderId, i) =>
        redis.evalsha(
          scripts['reserve_stock.lua'], 6,
          stockKey, streamKey,
          mapKeys[i], holdKeys[i], expiryKey, buyersKey,
          orderId, `u-${ns}-${i}`, itemId, '500', `u-${ns}-${i}:k-${ns}-${i}`, '86400', '30'
        )
      )
    );

    const winners = results.filter(r => r[0] === 1);
    const soldOut = results.filter(r => r[0] === 0);
    expect(winners).toHaveLength(1);
    expect(soldOut).toHaveLength(99);
    expect(await redis.get(stockKey)).toBe('0');

    const winnerOrder = winners[0][2];
    const winnerIdx = orderIds.indexOf(winnerOrder);

    // Idempotent replay with stock=0 returns original orderId
    const replay = await redis.evalsha(
      scripts['reserve_stock.lua'], 6,
      stockKey, streamKey,
      mapKeys[winnerIdx], `hold:new-${ns}`, expiryKey, buyersKey,
      `new-${ns}`, `u-${ns}-${winnerIdx}`, itemId, '500', `u-${ns}-${winnerIdx}:k-${ns}-${winnerIdx}`, '86400', '30'
    );
    expect(replay).toEqual([2, winnerOrder]);

    // Same buyer with new key hits per-user cap (3) even if stock is added back
    await redis.set(stockKey, '5');
    const secondTry = await redis.evalsha(
      scripts['reserve_stock.lua'], 6,
      stockKey, streamKey,
      `reservation:idempotency:u-${ns}-${winnerIdx}:fresh-${ns}`, `hold:fresh-${ns}`, expiryKey, buyersKey,
      `fresh-${ns}`, `u-${ns}-${winnerIdx}`, itemId, '500', `u-${ns}-${winnerIdx}:fresh-${ns}`, '86400', '30'
    );
    expect(secondTry).toEqual([3]);
    expect(await redis.get(stockKey)).toBe('5');
  });

  test('claim_hold.lua vs reclaim_hold.lua are mutually exclusive and enforce ownership/expiry', async () => {
    const itemId    = uuidv4();
    const orderId   = uuidv4();
    const expOrder  = uuidv4();
    const ns        = uuidv4().slice(0, 8);
    const streamKey = `test:stream:${ns}`;
    const expiryKey = `test:expiry:${ns}`;
    const stockKey  = `item:${itemId}:stock`;
    const buyersKey = `item:${itemId}:buyers`;
    track(streamKey, expiryKey, stockKey, buyersKey, `hold:${orderId}`, `hold:${expOrder}`);

    await redis.set(stockKey, '0');
    await redis.sadd(buyersKey, 'owner');
    const [sec, usec] = await redis.time();
    const nowMs = Number(sec) * 1000 + Math.floor(Number(usec) / 1000);

    // Unexpired hold cannot be reclaimed or claimed by another user
    await redis.set(`hold:${orderId}`, `owner:${itemId}:${nowMs + 10_000}`, 'EX', 3600);
    await redis.zadd(expiryKey, nowMs + 10_000, orderId);

    const earlyReclaim = await redis.evalsha(scripts['reclaim_hold.lua'], 3, `hold:${orderId}`, expiryKey, streamKey, orderId);
    expect(earlyReclaim[0]).toBe('NOT_EXPIRED');

    const stolenClaim = await redis.evalsha(scripts['claim_hold.lua'], 3, `hold:${orderId}`, expiryKey, streamKey, 'thief', orderId);
    expect(stolenClaim[0]).toBe('FORBIDDEN');

    // Double claim lets only one succeed
    const [c1, c2] = await Promise.all([
      redis.evalsha(scripts['claim_hold.lua'], 3, `hold:${orderId}`, expiryKey, streamKey, 'owner', orderId),
      redis.evalsha(scripts['claim_hold.lua'], 3, `hold:${orderId}`, expiryKey, streamKey, 'owner', orderId),
    ]);
    expect([c1[0], c2[0]].sort()).toEqual(['NOT_FOUND', 'OK']);

    // Expired hold rejects payment, reclaims once, and frees buyer
    await redis.set(`hold:${expOrder}`, `owner:${itemId}:${nowMs - 5000}`, 'EX', 3600);
    await redis.zadd(expiryKey, nowMs - 5000, expOrder);

    const latePay = await redis.evalsha(scripts['claim_hold.lua'], 3, `hold:${expOrder}`, expiryKey, streamKey, 'owner', expOrder);
    expect(latePay[0]).toBe('EXPIRED');

    const [r1, r2] = await Promise.all([
      redis.evalsha(scripts['reclaim_hold.lua'], 3, `hold:${expOrder}`, expiryKey, streamKey, expOrder),
      redis.evalsha(scripts['reclaim_hold.lua'], 3, `hold:${expOrder}`, expiryKey, streamKey, expOrder),
    ]);
    expect([r1[0], r2[0]].sort()).toEqual(['ALREADY_HANDLED', 'RECLAIMED']);
    expect(await redis.get(stockKey)).toBe('1');
    expect(await redis.sismember(buyersKey, 'owner')).toBe(0);
  });

  test('reclaim_hold.lua does not resurrect deleted item stock counter', async () => {
    const itemId    = uuidv4();
    const orderId   = uuidv4();
    const ns        = uuidv4().slice(0, 8);
    const streamKey = `test:stream:${ns}`;
    const expiryKey = `test:expiry:${ns}`;
    track(streamKey, expiryKey, `hold:${orderId}`);
    await redis.set(`hold:${orderId}`, `u1:${itemId}:1000`, 'EX', 3600);
    await redis.zadd(expiryKey, 1000, orderId);

    const res = await redis.evalsha(scripts['reclaim_hold.lua'], 3, `hold:${orderId}`, expiryKey, streamKey, orderId);
    expect(res[0]).toBe('RECLAIMED');
    expect(await redis.exists(`item:${itemId}:stock`)).toBe(0);
  });

  test('token_bucket.lua guards rate <= 0 and enforces burst', async () => {
    const ns = uuidv4().slice(0, 8);
    track(`tb:zero:${ns}`, `tb:ok:${ns}`);
    const zeroRate = await redis.evalsha(scripts['token_bucket.lua'], 1, `tb:zero:${ns}`, '5', '0', '1', '60');
    expect(zeroRate).toEqual([0, 60]);

    const a1 = await redis.evalsha(scripts['token_bucket.lua'], 1, `tb:ok:${ns}`, '2', '1', '1', '60');
    const a2 = await redis.evalsha(scripts['token_bucket.lua'], 1, `tb:ok:${ns}`, '2', '1', '1', '60');
    const a3 = await redis.evalsha(scripts['token_bucket.lua'], 1, `tb:ok:${ns}`, '2', '1', '1', '60');
    expect(a1[0]).toBe(1);
    expect(a2[0]).toBe(1);
    expect(a3[0]).toBe(0);
    expect(a3[1]).toBeGreaterThanOrEqual(1);
  });

  test('adjust_stock.lua and delete_items.lua enforce atomic invariants', async () => {
    const doomed    = uuidv4();
    const kept      = uuidv4();
    const ns        = uuidv4().slice(0, 8);
    const expiryKey = `test:expiry:${ns}`;
    const activeKey = `test:active:${ns}`;
    const h1        = `h1-${ns}`;
    const h2        = `h2-${ns}`;
    track(expiryKey, activeKey, `item:${doomed}:stock`, `item:${kept}:stock`, `hold:${h1}`, `hold:${h2}`);

    await redis.set(`item:${doomed}:stock`, '3');
    await redis.set(`item:${kept}:stock`, '5');
    await redis.sadd(activeKey, doomed, kept);

    expect(await redis.evalsha(scripts['adjust_stock.lua'], 1, `item:${doomed}:stock`, '-4')).toBe(-1);
    expect(await redis.evalsha(scripts['adjust_stock.lua'], 1, `item:missing-${ns}:stock`, '1')).toBe(-2);
    expect(await redis.evalsha(scripts['adjust_stock.lua'], 1, `item:${doomed}:stock`, '-2')).toBe(1);

    await redis.set(`hold:${h1}`, `u1:${doomed}:9999999999999`);
    await redis.set(`hold:${h2}`, `u1:${kept}:9999999999999`);
    await redis.zadd(expiryKey, 9999999999999, h1, 9999999999999, h2);

    expect(await redis.evalsha(scripts['delete_items.lua'], 2, expiryKey, activeKey, doomed)).toBe(1);
    expect(await redis.exists(`item:${doomed}:stock`, `hold:${h1}`)).toBe(0);
    expect(await redis.exists(`item:${kept}:stock`, `hold:${h2}`)).toBe(2);
    expect(await redis.sismember(activeKey, doomed)).toBe(0);
    expect(await redis.sismember(activeKey, kept)).toBe(1);
  });
});


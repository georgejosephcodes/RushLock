/**
 * autoReclaimWorker.js
 *
 * Polls the `holds:expiry` sorted set every 2 seconds.
 * Uses reclaim_hold.lua so hold deletion, sorted-set cleanup, stock restoration,
 * and OrderExpired stream append execute atomically in one Redis transaction.
 */

require('dotenv').config();
const { getRedisClient } = require('../config/redis');
const { reclaimHold }    = require('../services/redisService');

const POLL_INTERVAL_MS = 2000;

async function getRedisNowMs(redis) {
  const [sec, usec] = await redis.time();
  return Number(sec) * 1000 + Math.floor(Number(usec) / 1000);
}

async function reclaimExpired(redis) {
  // Use Redis TIME so worker polling stays aligned with Lua's authoritative clock.
  const now = await getRedisNowMs(redis);

  const expired = await redis.zrangebyscore('holds:expiry', 0, now);

  if (expired.length === 0) return;

  console.log(`[AutoReclaim] Found ${expired.length} expired hold(s)`);

  for (const orderId of expired) {
    try {
      const result = await reclaimHold(orderId);

      if (result.status !== 'RECLAIMED') {
        continue;
      }

      const { userId, itemId } = result;

      // Best-effort WebSocket push (durable OrderExpired is already in stream)
      redis.publish('order:events', JSON.stringify({
        type:   'order:expired',
        orderId,
        userId,
        reason: 'Payment timeout — hold released, stock restored.',
      })).catch((err) => {
        console.error(`[AutoReclaim] Pub/Sub notify failed for ${orderId}:`, err.message);
      });

      console.log(`[AutoReclaim] Reclaimed orderId=${orderId} itemId=${itemId} stock restored`);

    } catch (err) {
      console.error(`[AutoReclaim] Error processing orderId=${orderId}:`, err.message);
    }
  }
}

async function run() {
  const redis  = getRedisClient();
  let stopping = false;
  let sleepResolve = null;
  let sleepTimer   = null;

  const stop = (signal) => {
    if (stopping) return;
    console.log(`[AutoReclaim] ${signal} received — stopping...`);
    stopping = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
      if (sleepResolve) sleepResolve();
    }
  };

  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT',  () => stop('SIGINT'));

  console.log(`[AutoReclaim] Starting — polling every ${POLL_INTERVAL_MS / 1000}s`);

  while (!stopping) {
    try {
      await reclaimExpired(redis);
    } catch (err) {
      console.error('[AutoReclaim] Poll error:', err.message);
    }
    if (stopping) break;
    await new Promise((resolve) => {
      sleepResolve = resolve;
      sleepTimer   = setTimeout(() => {
        sleepTimer = null;
        resolve();
      }, POLL_INTERVAL_MS);
    });
  }

  redis.disconnect();
  process.exit(0);
}

if (require.main === module) {
  run().catch((err) => {
    console.error('[AutoReclaim] Fatal error:', err);
    process.exit(1);
  });
}

module.exports = { reclaimExpired, getRedisNowMs };

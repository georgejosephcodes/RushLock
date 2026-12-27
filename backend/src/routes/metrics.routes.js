/**
 * metrics.routes.js
 *
 * GET /api/metrics — real-time snapshot of Redis stock, holds, DB order counts, and stream backlog.
 */

const express                 = require('express');
const router                  = express.Router();
const { getRedisClient }      = require('../config/redis');
const { query, pool }         = require('../config/db');
const { STREAM_KEY, GROUP_NAME } = require('../services/streamService');
const { getCheckoutSnapshot } = require('../services/metricsService');

function parseGroupLag(groups) {
  if (!Array.isArray(groups)) return null;
  for (const raw of groups) {
    if (!Array.isArray(raw)) continue;
    let name = null;
    let lag  = null;
    for (let i = 0; i < raw.length; i += 2) {
      if (raw[i] === 'name') name = raw[i + 1];
      if (raw[i] === 'lag')  lag  = raw[i + 1];
    }
    if (name === GROUP_NAME && typeof lag === 'number') return lag;
  }
  return null;
}

router.get('/', async (_req, res) => {
  try {
    const redis = getRedisClient();

    // Active item stock keys via tracked set (avoids blocking O(N) KEYS)
    const itemIds     = await redis.smembers('items:active');
    const stockKeys   = itemIds.map(id => `item:${id}:stock`);
    const stockValues = stockKeys.length ? await redis.mget(...stockKeys) : [];

    const items = {};
    itemIds.forEach((itemId, i) => {
      if (stockValues[i] !== null) {
        items[itemId] = parseInt(stockValues[i], 10);
      }
    });

    const [pendingHolds, { rows: statusRows }, streamLength, pendingInfo, groupInfo] = await Promise.all([
      redis.zcard('holds:expiry'),
      query(`SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status`),
      redis.xlen(STREAM_KEY),
      redis.xpending(STREAM_KEY, GROUP_NAME).catch(() => null),
      redis.xinfo('GROUPS', STREAM_KEY).catch(() => null),
    ]);

    const dbOrders = {};
    let   dbOrderCount = 0;
    for (const row of statusRows) {
      dbOrders[row.status] = row.count;
      dbOrderCount        += row.count;
    }

    const consumerPending = Array.isArray(pendingInfo) && typeof pendingInfo[0] === 'number'
      ? pendingInfo[0]
      : null;
    const consumerLag = parseGroupLag(groupInfo);

    return res.json({
      items,
      pendingHolds,
      dbOrderCount,
      dbOrders,
      streamLength,
      uptime: Math.floor(process.uptime()),
      // Additional directly measured metrics (backwards-compatible additive fields):
      consumerPending,
      consumerLag,
      pgPool: {
        total:   pool.totalCount,
        idle:    pool.idleCount,
        waiting: pool.waitingCount,
      },
      checkout: getCheckoutSnapshot(),
    });
  } catch (err) {
    console.error('[Metrics] Error:', err);
    return res.status(500).json({ error: 'Failed to fetch metrics' });
  }
});

module.exports = router;

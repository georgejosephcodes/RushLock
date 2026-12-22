/**
 * metrics.routes.js
 *
 * GET /api/metrics — real-time snapshot of Redis stock, holds, DB order counts, and stream backlog.
 */

const express            = require('express');
const router             = express.Router();
const { getRedisClient } = require('../config/redis');
const { query }          = require('../config/db');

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

    const [pendingHolds, { rows: statusRows }, streamLength] = await Promise.all([
      redis.zcard('holds:expiry'),
      query(`SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status`),
      redis.xlen('orders:stream'),
    ]);

    const dbOrders = {};
    let   dbOrderCount = 0;
    for (const row of statusRows) {
      dbOrders[row.status] = row.count;
      dbOrderCount        += row.count;
    }

    return res.json({
      items,
      pendingHolds,
      dbOrderCount,
      dbOrders,
      streamLength,
      uptime: Math.floor(process.uptime()),
    });
  } catch (err) {
    console.error('[Metrics] Error:', err);
    return res.status(500).json({ error: 'Failed to fetch metrics' });
  }
});

module.exports = router;

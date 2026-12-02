/**
 * metrics.routes.js
 *
 * GET /api/metrics — real-time snapshot of Redis stock, holds, DB counts, stream backlog, and 3s traffic.
 */

const express = require('express');
const router  = express.Router();
const { query } = require('../config/db');
const { getMetricsWindow, getLiveInventorySnapshot } = require('../services/metricsService');

router.get('/', async (_req, res) => {
  try {
    const [snapshot, { rows: statusRows }, traffic] = await Promise.all([
      getLiveInventorySnapshot(),
      query(`SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status`),
      getMetricsWindow(3),
    ]);

    const dbOrders = {};
    let   dbOrderCount = 0;
    for (const row of statusRows) {
      dbOrders[row.status] = row.count;
      dbOrderCount        += row.count;
    }

    return res.json({
      ...snapshot,
      dbOrderCount,
      dbOrders,
      traffic,
      uptime: Math.floor(process.uptime()),
    });
  } catch (err) {
    console.error('[Metrics] Error:', err);
    return res.status(500).json({ error: 'Failed to fetch metrics' });
  }
});

module.exports = router;

const { pool }           = require('../config/db');
const { getRedisClient } = require('../config/redis');
const { removeItems }    = require('./redisService');
const { STREAM_KEY }     = require('./streamService');

const SCAN_COUNT = 1000;

/** Remove the items' entries, so stream length and order rows keep describing the same history. */
async function removeStreamEntries(itemIds) {
  const redis = getRedisClient();
  const gone  = new Set(itemIds);
  let start   = '-';

  while (true) {
    const entries = await redis.xrange(STREAM_KEY, start, '+', 'COUNT', SCAN_COUNT);
    const ids = entries
      .filter(([, fields]) => gone.has(fields[fields.indexOf('itemId') + 1]))
      .map(([id]) => id);
    if (ids.length > 0) await redis.xdel(STREAM_KEY, ...ids);
    if (entries.length < SCAN_COUNT) return;
    start = `(${entries[entries.length - 1][0]}`;
  }
}

/**
 * Delete items with their orders, holds and stream entries.
 *
 * The item rows stay locked until the end, so dbSyncWorker cannot insert an order for
 * them meanwhile. It skips orders of deleted items afterwards. Safe to repeat after a failure.
 */
async function deleteItems(itemIds) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM items WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [itemIds]);
    await client.query(
      'DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE item_id = ANY($1::uuid[]))',
      [itemIds]
    );
    const orders = await client.query('DELETE FROM orders WHERE item_id = ANY($1::uuid[])', [itemIds]);
    const items  = await client.query('DELETE FROM items WHERE id = ANY($1::uuid[])', [itemIds]);
    const holds  = await removeItems(itemIds);
    await client.query('COMMIT');
    // Scan and trim stream entries after releasing DB row locks so large streams
    // do not hold PostgreSQL connections or block unrelated transactions.
    await removeStreamEntries(itemIds);
    return { items: items.rowCount, orders: orders.rowCount, holds };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { deleteItems };

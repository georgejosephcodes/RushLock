const { pool }        = require('../config/db');
const { adjustStock } = require('./redisService');

/**
 * Set how many units an item has in total, counting held and sold ones.
 *
 * Redis changes by the difference and not to an absolute number, so checkouts that happen
 * meanwhile stay counted. The row lock serializes edits and deletion of the same item.
 *
 * @returns {Promise<{ status: 'OK'|'NOT_FOUND'|'NOT_IN_REDIS'|'BELOW_TAKEN', stock?: number }>}
 */
async function setTotalStock(itemId, totalStock) {
  const client = await pool.connect();
  let applied  = 0;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT total_stock FROM items WHERE id = $1 FOR UPDATE', [itemId]);
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { status: 'NOT_FOUND' };
    }
    await client.query('UPDATE items SET total_stock = $2, available_stock = $2 WHERE id = $1', [itemId, totalStock]);

    const delta = totalStock - rows[0].total_stock;
    const stock = await adjustStock(itemId, delta);
    if (stock < 0) {
      await client.query('ROLLBACK');
      return { status: stock === -2 ? 'NOT_IN_REDIS' : 'BELOW_TAKEN' };
    }
    applied = delta;
    await client.query('COMMIT');
    return { status: 'OK', stock };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (applied) {
      await adjustStock(itemId, -applied).catch((undoErr) => {
        console.error(
          `[StockService] CRITICAL: failed to undo Redis stock delta (${-applied}) for itemId=${itemId}: ${undoErr.message}`
        );
      });
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { setTotalStock };

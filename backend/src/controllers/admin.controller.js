const { z }              = require('zod');
const { query }          = require('../config/db');
const { getRedisClient } = require('../config/redis');
const { deleteItems }    = require('../services/cleanupService');
const { setTotalStock }  = require('../services/stockService');

const deleteSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
});

const stockSchema = z.object({
  id:         z.string().uuid(),
  totalStock: z.number().int().min(0).max(1_000_000),
});

const STOCK_ERRORS = {
  NOT_FOUND:    [404, 'Item not found'],
  NOT_IN_REDIS: [409, 'Item has no stock counter in Redis'],
  BELOW_TAKEN:  [409, 'totalStock is lower than the units already held or sold'],
};

/**
 * GET /api/admin/items
 * Every item with its live stock and order counts. stock is null when Redis has no counter.
 */
async function listAdminItems(_req, res) {
  try {
    const { rows } = await query(`
      SELECT i.id, i.title, i.description, i.total_stock, i.created_at,
             COUNT(o.id) FILTER (WHERE o.status = 'RESERVED')::int  AS held,
             COUNT(o.id) FILTER (WHERE o.status = 'CONFIRMED')::int AS confirmed,
             COUNT(o.id) FILTER (WHERE o.status = 'EXPIRED')::int   AS expired
      FROM items i
      LEFT JOIN orders o ON o.item_id = i.id
      GROUP BY i.id
      ORDER BY i.created_at DESC
    `);
    const stocks = rows.length ? await getRedisClient().mget(...rows.map(r => `item:${r.id}:stock`)) : [];
    return res.json(rows.map((row, i) => ({ ...row, stock: stocks[i] === null ? null : Number(stocks[i]) })));
  } catch (err) {
    console.error('[Admin] listAdminItems error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * POST /api/admin/items/delete  { ids: [uuid, ...] }
 * Permanently removes items with their orders, holds and stream entries.
 */
async function deleteAdminItems(req, res) {
  const parsed = deleteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten().fieldErrors });
  }
  try {
    const deleted = await deleteItems(parsed.data.ids);
    console.log(`[Admin] Deleted ${deleted.items} item(s), ${deleted.orders} order(s), ${deleted.holds} hold(s)`);
    return res.json({ deleted });
  } catch (err) {
    console.error('[Admin] deleteAdminItems error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * POST /api/admin/items/:id/stock  { totalStock }
 * Sets the item's total units. Units already held or sold cannot be removed.
 */
async function updateAdminItemStock(req, res) {
  const parsed = stockSchema.safeParse({ ...req.body, id: req.params.id });
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten().fieldErrors });
  }
  const { id, totalStock } = parsed.data;
  try {
    const { status, stock } = await setTotalStock(id, totalStock);
    if (status !== 'OK') {
      const [code, error] = STOCK_ERRORS[status];
      return res.status(code).json({ status, error });
    }
    console.log(`[Admin] Set total stock of ${id} to ${totalStock} (${stock} left)`);
    return res.json({ totalStock, stock });
  } catch (err) {
    console.error('[Admin] updateAdminItemStock error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = { listAdminItems, deleteAdminItems, updateAdminItemStock };

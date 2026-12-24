const { z }              = require('zod');
const { query }          = require('../config/db');
const { getRedisClient } = require('../config/redis');
const { seedItemStock }  = require('../services/redisService');

const createItemSchema = z.object({
  title:          z.string().min(1).max(120),
  description:    z.string().optional(),
  priceCents:     z.number().int().positive(),
  totalStock:     z.number().int().positive(),
  saleStartAt:    z.string().datetime(),
  holdTtlSeconds: z.number().int().min(1).max(86400).optional(),
});

/**
 * GET /api/items
 * Returns all items enriched with live Redis stock when available.
 */
async function listItems(_req, res) {
  try {
    const { rows } = await query('SELECT * FROM items ORDER BY created_at DESC');
    if (rows.length === 0) return res.json(rows);

    const redis  = getRedisClient();
    const keys   = rows.map(r => `item:${r.id}:stock`);
    const stocks = await redis.mget(...keys);

    const enriched = rows.map((row, idx) => ({
      ...row,
      available_stock: stocks[idx] !== null ? parseInt(stocks[idx], 10) : row.available_stock,
    }));

    return res.json(enriched);
  } catch (err) {
    console.error('[Items] listItems error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * Inserts the item into Postgres AND seeds item:{id}:stock + item:{id}:meta in Redis.
 * Rolls back the PG row if Redis seeding fails.
 */
async function insertItem({ title, description, priceCents, totalStock, saleStartAt, holdTtlSeconds }) {
  const { rows } = await query(
    `INSERT INTO items (title, description, price_cents, total_stock, available_stock, sale_start_at)
     VALUES ($1, $2, $3, $4, $4, $5)
     RETURNING *`,
    [title, description ?? null, priceCents, totalStock, saleStartAt]
  );
  const item = rows[0];

  try {
    await seedItemStock(item.id, totalStock, {
      priceCents,
      saleStartAt,
      ...(holdTtlSeconds ? { holdTtlSeconds } : {}),
    });
  } catch (err) {
    await query('DELETE FROM items WHERE id = $1', [item.id]).catch(() => {});
    throw err;
  }
  return item;
}

/**
 * POST /api/items  (admin seed endpoint — guarded by requireAdmin / x-admin-token)
 */
async function createItem(req, res) {
  try {
    const parsed = createItemSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten().fieldErrors });
    }
    return res.status(201).json(await insertItem(parsed.data));
  } catch (err) {
    console.error('[Items] createItem error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = { listItems, createItem, insertItem };

const crypto        = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { z }          = require('zod');
const { query }                 = require('../config/db');
const { getRedisClient }        = require('../config/redis');
const { getUserId }           = require('../middleware/auth');
const { COMPLETED_TTL_SEC }   = require('../middleware/idempotency');
const {
  reserveStock,
  getItemMeta,
  setItemMeta,
}                             = require('../services/redisService');
const { recordCheckout }      = require('../services/metricsService');
const env            = require('../config/env');

const checkoutSchema = z.object({
  itemId: z.string().uuid('itemId must be a valid UUID'),
});

/**
 * POST /api/orders/checkout
 *
 * Flow:
 *  1. Validate body (Zod) & read caller userId
 *  2. Check cached item metadata (saleStartAt, authoritative priceCents)
 *  3. Run reserve_stock.lua (atomic DECR + XADD OrderReserved in one Redis call)
 *  4. SOLD_OUT → 409 | SUCCESS → 202
 */
async function checkout(req, res) {
  const startedNs = process.hrtime.bigint();
  const elapsedMs = () => Number(process.hrtime.bigint() - startedNs) / 1e6;
  try {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten().fieldErrors });
    }

    const itemId = parsed.data.itemId;
    const userId = getUserId(req);

    if (req.demoItemId && req.demoItemId !== itemId) {
      return res.status(403).json({ error: 'A demo token can buy only the item of its own run.' });
    }

    const rawIdempotencyKey = req.headers['x-idempotency-key'];
    const scopedKey         = `${userId}:${rawIdempotencyKey}`;
    const idempotencyKey    = scopedKey.length <= 128
      ? scopedKey
      : crypto.createHash('sha256').update(scopedKey).digest('hex');
    const reservationKey    = `reservation:idempotency:${scopedKey}`;
    const orderId           = uuidv4();

    // Read authoritative price & sale window from Redis cache (fallback to Postgres on cache miss)
    let meta = await getItemMeta(itemId);
    if (!meta) {
      const { rows } = await query(
        'SELECT price_cents, sale_start_at FROM items WHERE id = $1',
        [itemId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ error: 'Item not found' });
      }
      meta = { priceCents: rows[0].price_cents, saleStartAt: rows[0].sale_start_at };
      await setItemMeta(itemId, meta);
    }

    if (meta.saleStartAt && Date.now() < Date.parse(meta.saleStartAt)) {
      return res.status(403).json({
        status:  'NOT_STARTED',
        message: 'Sale has not started yet.',
      });
    }

    const effectiveHoldTtl = meta.holdTtlSeconds || env.HOLD_TTL_SECONDS;

    // Atomic lookup/DECR/XADD/SET mapping in a single Lua transaction
    const result = await reserveStock({
      orderId,
      userId,
      itemId,
      amountCents: meta.priceCents,
      idempotencyKey,
      reservationKey,
      mappingTtlSeconds: COMPLETED_TTL_SEC,
      holdTtlSeconds:    effectiveHoldTtl,
    });

    if (result.status === 'ALREADY_RESERVED') {
      recordCheckout('alreadyReserved', elapsedMs());
      return res.status(409).json({
        status:  'ALREADY_RESERVED',
        message: 'You have already reserved this item.',
      });
    }

    if (result.status === 'SOLD_OUT') {
      recordCheckout('soldOut', elapsedMs());
      return res.status(409).json({
        status:  'SOLD_OUT',
        message: 'Item inventory has been completely claimed.',
      });
    }

    const finalOrderId  = result.orderId || orderId;
    const holdExpiresAt = result.expireAt
      ? new Date(result.expireAt)
      : new Date(Date.now() + effectiveHoldTtl * 1000);

    if (result.status === 'SUCCESS') {
      getRedisClient().publish('order:events', JSON.stringify({
        type:      'order:reserved',
        orderId:   finalOrderId,
        userId,
        itemId,
        expiresAt: holdExpiresAt.toISOString(),
      })).catch((err) => {
        console.error('[Checkout] Pub/Sub notify failed:', err.message);
      });
    }

    recordCheckout('reserved', elapsedMs());
    return res.status(202).json({
      status:       'RESERVED',
      orderId:      finalOrderId,
      holdExpiresAt,
      message:      `Stock reserved. Complete payment within ${effectiveHoldTtl} seconds.`,
    });

  } catch (err) {
    recordCheckout('error', elapsedMs());
    console.error('[Checkout] Error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = { checkout };

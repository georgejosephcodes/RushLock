const fs                = require('fs');
const path              = require('path');
const { getRedisClient } = require('../config/redis');
const env                = require('../config/env');

const STREAM_KEY = 'orders:stream';
const _shas      = {};  // cached EVALSHA handles by script filename

async function loadScript(filename) {
  if (_shas[filename]) return _shas[filename];

  const redis  = getRedisClient();
  const script = fs.readFileSync(
    path.join(__dirname, '../scripts', filename),
    'utf8'
  );

  _shas[filename] = await redis.script('LOAD', script);
  console.log(`[Redis] Lua script ${filename} loaded (SHA: ${_shas[filename]})`);
  return _shas[filename];
}

/**
 * Execute a cached Lua script via EVALSHA, reloading automatically if Redis
 * flushed its script cache (NOSCRIPT error).
 */
async function evalScript(filename, numKeys, ...args) {
  const redis = getRedisClient();
  let sha     = await loadScript(filename);
  try {
    return await redis.evalsha(sha, numKeys, ...args);
  } catch (err) {
    if (err.message && err.message.includes('NOSCRIPT')) {
      delete _shas[filename];
      sha = await loadScript(filename);
      return await redis.evalsha(sha, numKeys, ...args);
    }
    throw err;
  }
}

/**
 * Load all Lua scripts into Redis on startup using SCRIPT LOAD.
 */
async function loadLuaScript() {
  await loadScript('reserve_stock.lua');
  await loadScript('claim_hold.lua');
  await loadScript('reclaim_hold.lua');
  await loadScript('token_bucket.lua');
  await loadScript('delete_items.lua');
  await loadScript('adjust_stock.lua');
  return _shas['reserve_stock.lua'];
}

/**
 * Atomically check durable reservation mapping, decrement stock, append
 * OrderReserved to orders:stream, and persist user-scoped reservation mapping.
 *
 * @param {{ orderId: string, userId: string, itemId: string, amountCents: number, idempotencyKey: string, reservationKey: string, mappingTtlSeconds?: number, holdTtlSeconds?: number }} params
 * @returns {Promise<{ status: 'SUCCESS'|'EXISTING'|'ALREADY_RESERVED'|'SOLD_OUT', orderId?: string, streamId?: string, expireAt?: number }>}
 */
async function reserveStock({
  orderId,
  userId,
  itemId,
  amountCents,
  idempotencyKey,
  reservationKey,
  mappingTtlSeconds = 86400,
  holdTtlSeconds = env.HOLD_TTL_SECONDS,
}) {
  const res = await evalScript(
    'reserve_stock.lua',
    6,
    `item:${itemId}:stock`,
    STREAM_KEY,
    reservationKey,
    `hold:${orderId}`,
    'holds:expiry',
    `item:${itemId}:buyers`,
    orderId,
    userId,
    itemId,
    String(amountCents),
    idempotencyKey,
    String(mappingTtlSeconds),
    String(holdTtlSeconds)
  );

  if (res[0] === 2) {
    return { status: 'EXISTING', orderId: res[1] };
  }
  if (res[0] === 3) {
    return { status: 'ALREADY_RESERVED' };
  }
  if (res[0] === 1) {
    return { status: 'SUCCESS', streamId: res[1], orderId: res[2], expireAt: Number(res[3]) };
  }
  return { status: 'SOLD_OUT' };
}

/**
 * Atomically claim an active hold for payment, verify ownership & deadline,
 * consume the hold, and append OrderConfirmed to orders:stream.
 */
async function claimHold(orderId, callerUserId) {
  const [status, userId, itemId, streamId] = await evalScript(
    'claim_hold.lua',
    3,
    `hold:${orderId}`,
    'holds:expiry',
    STREAM_KEY,
    callerUserId,
    orderId
  );
  return { status, userId, itemId, streamId };
}

/**
 * Atomically reclaim an expired hold, restore stock, and append OrderExpired
 * to orders:stream.
 */
async function reclaimHold(orderId) {
  const [status, userId, itemId, streamId] = await evalScript(
    'reclaim_hold.lua',
    3,
    `hold:${orderId}`,
    'holds:expiry',
    STREAM_KEY,
    orderId
  );
  return { status, userId, itemId, streamId };
}

/**
 * Atomically remove items and their unpaid holds from Redis.
 * Returns the number of holds removed.
 */
async function removeItems(itemIds) {
  return evalScript('delete_items.lua', 2, 'holds:expiry', 'items:active', ...itemIds);
}

/** Add delta unsold units. Returns the new stock, -1 when too few remain, -2 without a counter. */
async function adjustStock(itemId, delta) {
  return evalScript('adjust_stock.lua', 1, `item:${itemId}:stock`, String(delta));
}

async function consumeTokenBucket(key, capacity, perSecond) {
  const ttlSeconds = Math.max(60, Math.ceil(capacity / perSecond) + 60);
  const [allowed, retryAfter] = await evalScript(
    'token_bucket.lua',
    1,
    key,
    String(capacity),
    String(perSecond),
    '1',
    String(ttlSeconds)
  );
  return { allowed: allowed === 1, retryAfter: Number(retryAfter) || 0 };
}

async function setItemMeta(itemId, meta) {
  const redis = getRedisClient();
  await redis.set(`item:${itemId}:meta`, JSON.stringify(meta));
}

/**
 * Seed stock (and optional cached metadata) for a new item into Redis.
 */
async function seedItemStock(itemId, stock, meta = null) {
  const redis = getRedisClient();
  await redis.set(`item:${itemId}:stock`, stock);
  await redis.sadd('items:active', itemId);
  if (meta) {
    await setItemMeta(itemId, meta);
  }
  console.log(`[Redis] Seeded item:${itemId}:stock = ${stock}`);
}

/**
 * Get cached item metadata (priceCents, saleStartAt) from Redis.
 */
async function getItemMeta(itemId) {
  const redis = getRedisClient();
  const raw   = await redis.get(`item:${itemId}:meta`);
  return raw ? JSON.parse(raw) : null;
}

module.exports = {
  loadLuaScript,
  reserveStock,
  claimHold,
  reclaimHold,
  removeItems,
  adjustStock,
  consumeTokenBucket,
  seedItemStock,
  setItemMeta,
  getItemMeta,
};

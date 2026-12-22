-- reserve_stock.lua
-- Atomic idempotency reservation lookup, stock check/decrement, synchronous hold
-- creation, OrderReserved stream publish, and durable reservation mapping.
-- KEYS[1] = item:{itemId}:stock
-- KEYS[2] = orders:stream
-- KEYS[3] = reservation:idempotency:{userId}:{rawKey}
-- KEYS[4] = hold:{orderId}
-- KEYS[5] = holds:expiry
-- KEYS[6] = item:{itemId}:buyers
-- ARGV[1] = orderId
-- ARGV[2] = userId
-- ARGV[3] = itemId
-- ARGV[4] = amountCents
-- ARGV[5] = idempotencyKey
-- ARGV[6] = mappingTtlSeconds (matches completed idempotency retention)
-- ARGV[7] = holdTtlSeconds
-- Returns:
--   { 2, existingOrderId }                 = EXISTING (idempotent replay)
--   { 3 }                                  = ALREADY_RESERVED (per-user 1-item cap)
--   { 0 }                                  = SOLD_OUT
--   { 1, streamId, orderId, expireAtMs }   = SUCCESS

local existingOrderId = redis.call('GET', KEYS[3])
if existingOrderId then
  return { 2, existingOrderId }
end

if redis.call('SISMEMBER', KEYS[6], ARGV[2]) == 1 then
  return { 3 }
end

local stock = tonumber(redis.call('GET', KEYS[1]))

if not stock or stock <= 0 then
  return { 0 }
end

redis.call('DECR', KEYS[1])
redis.call('SADD', KEYS[6], ARGV[2])

local t         = redis.call('TIME')
local nowMs     = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local nowMsStr  = string.format('%.0f', nowMs)
local holdTtl   = tonumber(ARGV[7])
local expireAt  = nowMs + holdTtl * 1000
local expireStr = string.format('%.0f', expireAt)

-- Failsafe Redis TTL exceeds hold deadline by 1h so autoReclaimWorker always
-- finds userId/itemId to restore stock even if it polls late.
redis.call('SET', KEYS[4], ARGV[2] .. ':' .. ARGV[3] .. ':' .. expireStr, 'EX', holdTtl + 3600)
redis.call('ZADD', KEYS[5], expireAt, ARGV[1])

local streamId = redis.call(
  'XADD', KEYS[2], '*',
  'event',          'OrderReserved',
  'orderId',        ARGV[1],
  'userId',         ARGV[2],
  'itemId',         ARGV[3],
  'amountCents',    ARGV[4],
  'idempotencyKey', ARGV[5],
  'timestamp',      nowMsStr,
  'expireAt',       expireStr
)

redis.call('SET', KEYS[3], ARGV[1], 'EX', tonumber(ARGV[6]))

return { 1, streamId, ARGV[1], expireStr }

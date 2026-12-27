-- reclaim_hold.lua
-- Atomically verify hold expiry, delete hold, remove from sorted set,
-- restore stock, and append OrderExpired to orders:stream.
-- KEYS[1] = hold:{orderId}
-- KEYS[2] = holds:expiry
-- KEYS[3] = orders:stream
-- ARGV[1] = orderId
-- Returns: { status, userId?, itemId?, streamId? }

local val = redis.call('GET', KEYS[1])
if not val then
  redis.call('ZREM', KEYS[2], ARGV[1])
  return { 'ALREADY_HANDLED' }
end

local userId, itemId, expireAtStr = string.match(val, '^(.+):([^:]+):(%d+)$')
if not userId then
  userId, itemId = string.match(val, '^(.+):([^:]+)$')
end

local t        = redis.call('TIME')
local now      = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local expireAt = expireAtStr and tonumber(expireAtStr) or nil
if expireAt and now <= expireAt then
  return { 'NOT_EXPIRED' }
end

local deleted = redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[1])

if deleted == 1 and itemId then
  local stockKey = 'item:' .. itemId .. ':stock'
  if redis.call('EXISTS', stockKey) == 1 then
    redis.call('INCR', stockKey)
  end
  if userId then
    redis.call('SREM', 'item:' .. itemId .. ':buyers', userId)
  end
  local streamId = redis.call(
    'XADD', KEYS[3], '*',
    'event',     'OrderExpired',
    'orderId',   ARGV[1],
    'userId',    userId,
    'itemId',    itemId,
    'timestamp', string.format('%.0f', now)
  )
  return { 'RECLAIMED', userId, itemId, streamId }
end

return { 'ALREADY_HANDLED' }

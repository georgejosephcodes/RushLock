-- claim_hold.lua
-- Atomically verify hold ownership + expiry, consume hold, clean expiry set,
-- and append OrderConfirmed to orders:stream.
-- KEYS[1] = hold:{orderId}
-- KEYS[2] = holds:expiry
-- KEYS[3] = orders:stream
-- ARGV[1] = callerUserId
-- ARGV[2] = orderId
-- Returns: { status, userId?, itemId?, streamId? }

local val = redis.call('GET', KEYS[1])
if not val then
  return { 'NOT_FOUND' }
end

local userId, itemId, expireAtStr = string.match(val, '^(.+):([^:]+):(%d+)$')
if not userId then
  userId, itemId = string.match(val, '^(.+):([^:]+)$')
end

if userId ~= ARGV[1] then
  return { 'FORBIDDEN' }
end

local t        = redis.call('TIME')
local now      = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local expireAt = expireAtStr and tonumber(expireAtStr) or nil
if expireAt and now > expireAt then
  return { 'EXPIRED' }
end

redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[2])

local streamId = redis.call(
  'XADD', KEYS[3], '*',
  'event',     'OrderConfirmed',
  'orderId',   ARGV[2],
  'userId',    userId,
  'itemId',    itemId,
  'timestamp', string.format('%.0f', now)
)

return { 'OK', userId, itemId, streamId }

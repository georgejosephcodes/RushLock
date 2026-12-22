-- delete_items.lua
-- Atomically remove items from Redis together with their unpaid holds, so no
-- later reservation, payment or reclaim can write an event for them.
-- KEYS[1] = holds:expiry
-- KEYS[2] = items:active
-- ARGV    = item ids
-- Returns: number of holds removed

local gone = {}
for _, itemId in ipairs(ARGV) do
  gone[itemId] = true
  redis.call('DEL', 'item:' .. itemId .. ':stock', 'item:' .. itemId .. ':meta', 'item:' .. itemId .. ':buyers')
  redis.call('SREM', KEYS[2], itemId)
end

local removed = 0
for _, orderId in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  local val = redis.call('GET', 'hold:' .. orderId)
  if val then
    local itemId = string.match(val, '^.+:([^:]+):%d+$') or string.match(val, '^.+:([^:]+)$')
    if itemId and gone[itemId] then
      redis.call('DEL', 'hold:' .. orderId)
      redis.call('ZREM', KEYS[1], orderId)
      removed = removed + 1
    end
  end
end

return removed

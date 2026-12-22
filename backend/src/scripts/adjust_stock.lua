-- adjust_stock.lua
-- Atomically add or remove unsold units, never going below zero.
-- KEYS[1] = item:{itemId}:stock
-- ARGV[1] = delta (may be negative)
-- Returns: new stock, -1 when too few unsold units remain, -2 when there is no counter

local stock = tonumber(redis.call('GET', KEYS[1]))
if not stock then
  return -2
end
if stock + tonumber(ARGV[1]) < 0 then
  return -1
end
return redis.call('INCRBY', KEYS[1], ARGV[1])

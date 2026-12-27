-- token_bucket.lua
-- Atomic token-bucket rate limiter backed by Redis TIME.
-- KEYS[1] = bucket key (e.g. ratelimit:ip:{ip} or ratelimit:user:{userId})
-- ARGV[1] = capacity (max burst tokens)
-- ARGV[2] = perSecond (refill rate in tokens/sec)
-- ARGV[3] = requested (tokens to consume, default 1)
-- ARGV[4] = ttlSeconds (idle expiry)
-- Returns: { allowed (1|0), retryAfterSeconds }

local t     = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local cap  = tonumber(ARGV[1]) or 0
local rate = tonumber(ARGV[2]) or 0
local cost = tonumber(ARGV[3]) or 1
local ttl  = tonumber(ARGV[4]) or 60

if rate <= 0 then
  return { 0, ttl }
end

local data   = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local lastTs = tonumber(data[2])

if not tokens or not lastTs then
  tokens = cap
  lastTs = nowMs
else
  local elapsedSec = math.max(0, (nowMs - lastTs) / 1000)
  tokens = math.min(cap, tokens + elapsedSec * rate)
  lastTs = nowMs
end

if tokens < cost then
  local waitSec = math.max(1, math.ceil((cost - tokens) / rate))
  redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', string.format('%.0f', lastTs))
  redis.call('EXPIRE', KEYS[1], ttl)
  return { 0, waitSec }
end

tokens = tokens - cost
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', string.format('%.0f', lastTs))
redis.call('EXPIRE', KEYS[1], ttl)
return { 1, 0 }


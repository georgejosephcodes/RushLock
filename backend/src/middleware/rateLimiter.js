const { consumeTokenBucket } = require('../services/redisService');
const { recordRateLimited }  = require('../services/metricsService');
const { getUserId }          = require('./auth');

/**
 * Dual token-bucket rate limiter (per-IP + per-user) backed by Redis TIME.
 * Sets Retry-After header when returning 429.
 */
const IP_PER_SECOND   = parseInt(process.env.RATE_LIMIT_PER_SECOND || '20', 10);
const IP_CAPACITY     = parseInt(process.env.RATE_LIMIT_BURST || String(IP_PER_SECOND), 10);
const USER_PER_SECOND = parseInt(process.env.USER_RATE_LIMIT_PER_SECOND || '10', 10);
const USER_CAPACITY   = parseInt(process.env.USER_RATE_LIMIT_BURST || String(USER_PER_SECOND), 10);

async function rateLimiter(req, res, next) {
  try {
    const ip     = req.ip || req.socket.remoteAddress || 'unknown';
    const userId = getUserId(req);

    // A demo burst reaches the API from this process (demo.controller.js), which caps it per run.
    const ownBurst = req.demoItemId && !req.headers['x-forwarded-for'] && /^(::ffff:)?127\.0\.0\.1$/.test(ip);
    const ipCheck  = ownBurst
      ? { allowed: true }
      : await consumeTokenBucket(`ratelimit:ip:${ip}`, IP_CAPACITY, IP_PER_SECOND);
    if (!ipCheck.allowed) {
      recordRateLimited();
      res.set('Retry-After', String(ipCheck.retryAfter));
      return res.status(429).json({
        error:      `Too many requests from this IP. Limit: ${IP_PER_SECOND}/s.`,
        retryAfter: ipCheck.retryAfter,
      });
    }

    const userCheck = await consumeTokenBucket(`ratelimit:user:${userId}`, USER_CAPACITY, USER_PER_SECOND);
    if (!userCheck.allowed) {
      recordRateLimited();
      res.set('Retry-After', String(userCheck.retryAfter));
      return res.status(429).json({
        error:      `Too many requests for this user. Limit: ${USER_PER_SECOND}/s.`,
        retryAfter: userCheck.retryAfter,
      });
    }

    return next();
  } catch (err) {
    console.error('[RateLimiter] Redis error:', err.message);
    return res.status(503).json({ error: 'Service temporarily unavailable' });
  }
}

const limits = { ipPerSecond: IP_PER_SECOND, userPerSecond: USER_PER_SECOND };

module.exports = { rateLimiter, limits };

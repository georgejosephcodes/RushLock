const crypto = require('crypto');
const env    = require('../config/env');
const { getRedisClient }     = require('../config/redis');
const { consumeTokenBucket } = require('../services/redisService');
const { extractBearer }      = require('./auth');

const BURST           = 5;
const PER_SECOND      = 0.2;
const SESSION_TTL_SEC = 3600;
const MAX_CODE_LENGTH = 512;

const digest     = (value) => crypto.createHash('sha256').update(value).digest();
const sessionKey = (token) => `admin:session:${digest(token).toString('hex')}`;

/**
 * Exchange SECURITY_CODE (`x-access-code`) for a random session token.
 * Limited per IP so the code cannot be guessed by brute force:
 * 5 attempts at once, then one every 5 seconds.
 */
async function openSession(req, res) {
  if (!env.SECURITY_CODE) {
    return res.status(403).json({ status: 'DISABLED', error: 'Admin page disabled: SECURITY_CODE not configured' });
  }

  try {
    const { allowed, retryAfter } = await consumeTokenBucket(`ratelimit:admin:${req.ip}`, BURST, PER_SECOND);
    if (!allowed) {
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'Too many attempts', retryAfter });
    }

    const provided = req.headers['x-access-code'];
    if (typeof provided !== 'string' || provided.length === 0 || provided.length > MAX_CODE_LENGTH) {
      return res.status(401).json({ error: 'Missing or invalid x-access-code header' });
    }
    if (!crypto.timingSafeEqual(digest(provided), digest(env.SECURITY_CODE))) {
      return res.status(403).json({ status: 'WRONG_CODE', error: 'Invalid access code' });
    }

    const token = crypto.randomBytes(32).toString('base64url');
    await getRedisClient().set(sessionKey(token), '1', 'EX', SESSION_TTL_SEC);
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({ token, expiresInSeconds: SESSION_TTL_SEC });
  } catch (err) {
    console.error('[AdminSession] Redis error:', err.message);
    return res.status(503).json({ error: 'Service temporarily unavailable' });
  }
}

/** Require `Authorization: Bearer <session token>`. */
async function requireSession(req, res, next) {
  const token = extractBearer(req.headers.authorization);
  try {
    if (!token || !(await getRedisClient().exists(sessionKey(token)))) {
      return res.status(401).json({ error: 'Missing or expired admin session' });
    }
  } catch (err) {
    console.error('[AdminSession] Redis error:', err.message);
    return res.status(503).json({ error: 'Service temporarily unavailable' });
  }
  return next();
}

/** Explicitly revoke the caller's session token in Redis. */
async function revokeSession(req, res) {
  const token = extractBearer(req.headers.authorization);
  try {
    if (token) await getRedisClient().del(sessionKey(token));
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[AdminSession] Redis error:', err.message);
    return res.status(503).json({ error: 'Service temporarily unavailable' });
  }
}

module.exports = { openSession, requireSession, revokeSession };

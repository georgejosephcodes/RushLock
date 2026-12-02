const crypto = require('crypto');
const env    = require('../config/env');

/**
 * Protect admin endpoints with `x-admin-token` using constant-time comparison.
 * Optional in development/test when ADMIN_TOKEN is unset; locked in production.
 */
function requireAdmin(req, res, next) {
  if (!env.ADMIN_TOKEN) {
    if (env.NODE_ENV === 'production') {
      return res.status(403).json({ error: 'Admin endpoint disabled: ADMIN_TOKEN not configured' });
    }
    return next();
  }

  const provided = req.headers['x-admin-token'];
  if (typeof provided !== 'string') {
    return res.status(401).json({ error: 'Missing x-admin-token header' });
  }

  const expectedBuf = Buffer.from(env.ADMIN_TOKEN);
  const providedBuf = Buffer.from(provided);
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return res.status(403).json({ error: 'Invalid admin token' });
  }

  return next();
}

module.exports = { requireAdmin };


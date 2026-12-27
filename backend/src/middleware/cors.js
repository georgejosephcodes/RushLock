const env = require('../config/env');

/** Lets the frontend at CORS_ORIGIN read HTTP answers from this API. */
function cors(req, res, next) {
  if (!env.CORS_ORIGIN) return next();
  res.vary('Origin');
  if (req.headers.origin !== env.CORS_ORIGIN) return next();

  res.set('Access-Control-Allow-Origin', env.CORS_ORIGIN);
  res.set('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After');
  if (req.method !== 'OPTIONS') return next();
  res.set({
    'Access-Control-Allow-Methods': 'GET, POST',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Idempotency-Key, x-dev-user-id, x-access-code',
    'Access-Control-Max-Age':       '7200',
  });
  return res.sendStatus(204);
}

module.exports = { cors };

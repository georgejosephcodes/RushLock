const crypto = require('crypto');
const env    = require('../config/env');

const SAFE_REQUEST_ID = /^[\w.-]{1,64}$/;

/** Lightweight HTTP security headers without adding external middleware dependencies. */
function securityHeaders(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

/** Propagates or assigns a request correlation ID and logs structured failure/slow summaries. */
function requestContext(req, res, next) {
  const incoming = req.headers['x-request-id'];
  const requestId = typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming)
    ? incoming
    : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    if (res.statusCode >= 500 || ms >= 2000) {
      console.log(JSON.stringify({
        level:     res.statusCode >= 500 ? 'error' : 'warn',
        requestId,
        method:    req.method,
        path:      req.originalUrl,
        status:    res.statusCode,
        durationMs: Math.round(ms * 10) / 10,
        instance:  env.INSTANCE_ID,
      }));
    }
  });
  next();
}

/** Safe JSON error handler for body-parser failures and unexpected errors. */
function errorHandler(err, req, res, _next) {
  if (res.headersSent) return;
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large', requestId: req.requestId });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON payload', requestId: req.requestId });
  }
  console.error(JSON.stringify({
    level:     'error',
    requestId: req.requestId,
    method:    req.method,
    path:      req.originalUrl,
    message:   err?.message || 'Unhandled error',
  }));
  return res.status(500).json({ error: 'Internal server error', requestId: req.requestId });
}

module.exports = { securityHeaders, requestContext, errorHandler };


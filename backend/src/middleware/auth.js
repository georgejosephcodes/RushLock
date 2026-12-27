const crypto = require('crypto');
const env    = require('../config/env');

const JWT_HEADER_B64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

/**
 * Sign a minimal HS256 JWT using Node's built-in crypto.
 */
function signJwt(payload, secret, expiresInSec = 3600) {
  const nowSec = Math.floor(Date.now() / 1000);
  const body   = Buffer.from(JSON.stringify({
    ...payload,
    iat: nowSec,
    exp: nowSec + expiresInSec,
  })).toString('base64url');
  const data = `${JWT_HEADER_B64}.${body}`;
  const sig  = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

/**
 * Verify an HS256 JWT and return its decoded payload, or null if invalid/expired.
 */
function verifyJwt(token, secret) {
  if (typeof token !== 'string' || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let payload;
  try {
    header  = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (header?.alg !== 'HS256') return null;

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();

  let providedSig;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }

  if (expectedSig.length !== providedSig.length || !crypto.timingSafeEqual(expectedSig, providedSig)) {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload?.exp === 'number' && nowSec >= payload.exp) {
    return null;
  }
  if (typeof payload?.nbf === 'number' && nowSec < payload.nbf) {
    return null;
  }
  if (env.JWT_ISSUER && payload?.iss !== env.JWT_ISSUER) {
    return null;
  }
  if (env.JWT_AUDIENCE) {
    const aud = payload?.aud;
    const matches = Array.isArray(aud) ? aud.includes(env.JWT_AUDIENCE) : aud === env.JWT_AUDIENCE;
    if (!matches) return null;
  }

  return payload;
}

/**
 * Extract bearer token from an Authorization header value.
 */
function extractBearer(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

const SAFE_USER_ID = /^[\w-]{1,64}$/;

/**
 * Buyer that a verified token may act as, or null.
 * A demo token covers every simulated buyer of one run: its `sub` is their shared ID prefix,
 * and the request names the buyer.
 */
function buyerOf(payload, requestedId) {
  const sub = payload?.sub || payload?.userId;
  if (!sub || typeof sub !== 'string') return null;
  if (!payload.demoItemId) return sub.slice(0, 64);
  const allowed = typeof requestedId === 'string' && SAFE_USER_ID.test(requestedId) && requestedId.startsWith(sub);
  return allowed ? requestedId : null;
}

/**
 * Express middleware enforcing Bearer JWT auth.
 * Falls back to `x-dev-user-id` only in development/test when JWT_SECRET is unset.
 */
function requireAuth(req, res, next) {
  const token = extractBearer(req.headers.authorization);

  if (token) {
    const payload = verifyJwt(token, env.JWT_SECRET);
    const userId  = buyerOf(payload, req.headers['x-dev-user-id']);
    if (!userId) {
      return res.status(401).json({ error: 'Invalid or expired Bearer token' });
    }
    req.userId     = userId;
    req.demoItemId = payload.demoItemId;
    return next();
  }

  if (!env.JWT_SECRET && env.NODE_ENV !== 'production') {
    req.userId = String(req.headers['x-dev-user-id'] || 'dev_user_001').slice(0, 64);
    return next();
  }

  return res.status(401).json({ error: 'Missing Authorization Bearer token' });
}

/**
 * Read the caller userId set by requireAuth (or x-dev-user-id fallback).
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
function getUserId(req) {
  if (req.userId) return req.userId;
  return String(req.headers['x-dev-user-id'] || 'dev_user_001').slice(0, 64);
}

module.exports = { signJwt, verifyJwt, extractBearer, buyerOf, requireAuth, getUserId };

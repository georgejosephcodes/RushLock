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

  if (typeof payload?.exp === 'number' && Math.floor(Date.now() / 1000) >= payload.exp) {
    return null;
  }

  return payload;
}

/**
 * Extract bearer token from an Authorization header value.
 */
function extractBearer(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Express middleware enforcing Bearer JWT auth.
 * Falls back to `x-dev-user-id` only in development/test when JWT_SECRET is unset.
 */
function requireAuth(req, res, next) {
  const token = extractBearer(req.headers.authorization);

  if (token) {
    const payload = verifyJwt(token, env.JWT_SECRET);
    const sub     = payload?.sub || payload?.userId;
    if (!sub || typeof sub !== 'string') {
      return res.status(401).json({ error: 'Invalid or expired Bearer token' });
    }
    req.userId = sub.slice(0, 64);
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

module.exports = { signJwt, verifyJwt, extractBearer, requireAuth, getUserId };

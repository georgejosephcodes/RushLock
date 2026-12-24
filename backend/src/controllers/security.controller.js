const env        = require('../config/env');
const { limits } = require('../middleware/rateLimiter');
const { PENDING_TTL_SEC, COMPLETED_TTL_SEC } = require('../middleware/idempotency');

const DEFAULT_CODE = 'test-admin';

/**
 * GET /api/admin/security
 *
 * Describes the protections in the code and how this instance is configured.
 * Reports only whether a secret is set, never its value.
 *
 * state: 'ok' = protected, 'warn' = open or worth changing before going public.
 */
function securityReport(_req, res) {
  const production    = env.NODE_ENV === 'production';
  const devIdentity   = !env.JWT_SECRET && !production;
  const databaseTls   = production || env.DATABASE_URL.includes('sslmode=require');
  const redisTls      = env.REDIS_URL.startsWith('rediss://');
  const defaultCode   = env.SECURITY_CODE === DEFAULT_CODE;

  const checks = [
    {
      id:     'identity',
      title:  'Who is buying',
      state:  devIdentity ? 'warn' : 'ok',
      now:    devIdentity
        ? 'Development mode. Anyone can act as any buyer with the x-dev-user-id header.'
        : 'Every buyer needs a signed token.',
      how:    'Tokens are HS256 JWTs. The API checks signature, algorithm and expiry, and compares signatures in constant time.',
      action: devIdentity ? 'Set JWT_SECRET before you expose this API.' : null,
      file:   'backend/src/middleware/auth.js',
    },
    {
      id:     'admin',
      title:  'Who can create items',
      state:  env.ADMIN_TOKEN ? 'ok' : 'warn',
      now:    env.ADMIN_TOKEN
        ? `Creating items needs the admin token.${env.DEMO_MODE === 'true' ? ' Demo mode also lets visitors create simulated items, a few per minute.' : ''}`
        : 'Anyone who can reach the API can create items.',
      how:    'The token is compared in constant time. In production the server does not start without one.',
      action: env.ADMIN_TOKEN ? null : 'Set ADMIN_TOKEN before you expose this API.',
      file:   'backend/src/middleware/admin.js',
    },
    {
      id:     'ownership',
      title:  'Paying for someone else’s order',
      state:  'ok',
      now:    'Refused with 403. The real owner keeps the hold.',
      how:    'The payment script compares the buyer with the owner stored in the hold, in the same step that uses the hold.',
      action: null,
      file:   'backend/src/scripts/claim_hold.lua',
    },
    {
      id:     'limits',
      title:  'Too many requests',
      state:  limits.ipPerSecond > 1000 ? 'warn' : 'ok',
      now:    `Each IP may send ${limits.ipPerSecond} per second and each buyer ${limits.userPerSecond}. More gets 429.`,
      how:    'Two token buckets in Redis, so the limit is shared by all API servers.',
      action: limits.ipPerSecond > 1000 ? 'This IP limit suits load tests. Lower RATE_LIMIT_PER_SECOND for public use.' : null,
      file:   'backend/src/middleware/rateLimiter.js',
    },
    {
      id:     'replay',
      title:  'Repeated and duplicate requests',
      state:  'ok',
      now:    `A key is locked for ${PENDING_TTL_SEC} seconds while it runs, and its answer is kept for ${Math.round(COMPLETED_TTL_SEC / 3600)} hours.`,
      how:    'Keys belong to one buyer, so nobody can read or block another buyer’s request by reusing a key.',
      action: null,
      file:   'backend/src/middleware/idempotency.js',
    },
    {
      id:     'input',
      title:  'Bad or hostile input',
      state:  'ok',
      now:    'Invalid bodies and IDs get 400 before they reach stock.',
      how:    'Zod checks the input. Every SQL query uses parameters, so input is never run as SQL.',
      action: null,
      file:   'backend/src/controllers/checkout.controller.js',
    },
    {
      id:     'socket',
      title:  'Live events',
      state:  devIdentity ? 'warn' : 'ok',
      now:    devIdentity
        ? 'Development mode. A connection may follow any buyer. The simulator relies on this.'
        : 'A connection receives only the events of the buyer in its token.',
      how:    'Each buyer has a private room. Connections are accepted from any website, so the token is the only protection.',
      action: devIdentity ? 'JWT_SECRET closes this too.' : null,
      file:   'backend/src/services/socketService.js',
    },
    {
      id:     'transport',
      title:  'Connections to the data stores',
      state:  'warn',
      now:    `PostgreSQL: ${databaseTls ? 'encrypted' : 'not encrypted'}. Redis: ${redisTls ? 'encrypted' : 'not encrypted'}.`,
      how:    'Encrypted connections do not verify the server certificate (rejectUnauthorized is false).',
      action: databaseTls || redisTls
        ? 'Verify certificates if the data stores are reached over a public network.'
        : 'Fine on one machine or a private network. Use TLS anywhere else.',
      file:   'backend/src/config/db.js',
    },
    {
      id:     'code',
      title:  'This page',
      state:  defaultCode ? 'warn' : 'ok',
      now:    defaultCode ? 'It still uses the default access code.' : 'It uses a custom access code.',
      how:    'The API checks the code and allows 5 attempts, then one every 5 seconds. A session lasts one hour.',
      action: defaultCode ? 'Change SECURITY_CODE in backend/.env and restart the API.' : null,
      file:   'backend/src/middleware/adminSession.js',
    },
  ];

  res.set('Cache-Control', 'no-store');
  return res.json({ environment: env.NODE_ENV, checks });
}

module.exports = { securityReport };

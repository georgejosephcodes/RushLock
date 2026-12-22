const express  = require('express');
const router   = express.Router();

const { requireAuth }    = require('../middleware/auth');
const { rateLimiter }    = require('../middleware/rateLimiter');
const { idempotency }    = require('../middleware/idempotency');
const { checkout }       = require('../controllers/checkout.controller');

/**
 * POST /api/orders/checkout
 *
 * Middleware chain (in order):
 *   requireAuth     → Bearer JWT (or x-dev-user-id in dev/test when JWT_SECRET unset)
 *   rateLimiter     → token bucket per IP + per user (token_bucket.lua, Redis TIME)
 *   idempotency     → Redis SET NX dedup on X-Idempotency-Key header
 *   checkout        → Lua atomic reserve + stream publish
 */
router.post('/', requireAuth, rateLimiter, idempotency, checkout);

module.exports = router;


const express = require('express');
const router  = express.Router({ mergeParams: true });

const { requireAuth }    = require('../middleware/auth');
const { rateLimiter }    = require('../middleware/rateLimiter');
const { pay }            = require('../controllers/payment.controller');

/**
 * POST /api/orders/:id/pay
 * UserId must match the order holder.
 */
router.post('/:id/pay', requireAuth, rateLimiter, pay);

module.exports = router;


const express = require('express');
const router  = express.Router({ mergeParams: true });

const { requireAuth }    = require('../middleware/auth');
const { pay }            = require('../controllers/payment.controller');

/**
 * POST /api/orders/:id/pay
 * UserId must match the order holder.
 */
router.post('/:id/pay', requireAuth, pay);

module.exports = router;


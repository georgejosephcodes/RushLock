const express = require('express');
const router  = express.Router({ mergeParams: true });

const { pay }            = require('../controllers/payment.controller');

/**
 * POST /api/orders/:id/pay
 * UserId must match the order holder.
 */
router.post('/:id/pay', pay);

module.exports = router;


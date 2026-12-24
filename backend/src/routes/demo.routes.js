const express = require('express');
const router  = express.Router();

const { createRun, sendBurst } = require('../controllers/demo.controller');

/**
 * Mounted only when DEMO_MODE=true.
 *
 * POST /api/demo/runs      — create a simulated item and a token for its buyers
 * POST /api/demo/checkout  — send the run's checkouts at once, streamed as NDJSON
 */
router.post('/runs', createRun);
router.post('/checkout', sendBurst);

module.exports = router;

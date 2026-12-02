const express  = require('express');
const router   = express.Router();

const { listItems, createItem } = require('../controllers/items.controller');
const { requireAdmin }          = require('../middleware/admin');

/**
 * GET  /api/items      — list all items
 * POST /api/items      — create + seed item (admin)
 */
router.get('/',  listItems);
router.post('/', requireAdmin, createItem);

module.exports = router;


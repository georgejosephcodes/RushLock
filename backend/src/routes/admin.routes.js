const express = require('express');
const router  = express.Router();

const { openSession, requireSession, revokeSession } = require('../middleware/adminSession');
const {
  listAdminItems,
  deleteAdminItems,
  updateAdminItemStock,
}                                     = require('../controllers/admin.controller');
const { securityReport }              = require('../controllers/security.controller');

/**
 * POST /api/admin/session       — exchange SECURITY_CODE (x-access-code) for a one-hour session
 * GET  /api/admin/items         — items with stock and order counts
 * POST /api/admin/items/delete  — permanently delete items
 * POST /api/admin/items/:id/stock — set an item's total units
 * GET  /api/admin/security      — protections and configuration of this instance
 */
router.post('/session', openSession);
router.use(requireSession);
router.post('/logout', revokeSession);
router.get('/items', listAdminItems);
router.post('/items/delete', deleteAdminItems);
router.post('/items/:id/stock', updateAdminItemStock);
router.get('/security', securityReport);

module.exports = router;

const router = require('express').Router();
const ctrl = require('../controllers/history.controller');
const authenticate = require('../middleware/authenticate');
const { exportLimiter } = require('../middleware/rateLimiters');

router.use(authenticate);
router.get('/', ctrl.list);
router.get('/export', exportLimiter, ctrl.exportCsv);   // before "/:reference", or "export" would be taken for a reference
router.get('/:reference', ctrl.detail);

module.exports = router;

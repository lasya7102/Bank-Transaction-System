const router = require('express').Router();
const authenticate = require('../middleware/authenticate');
const requireRole = require('../middleware/requireRole');
const { ROLES } = require('../constants');
const adminCtrl = require('../controllers/admin.controller');
const validate = require('../middleware/validate');
const ledgerCtrl = require('../controllers/ledger.controller');
const { runReconciliation } = require('../validators/ledger.validator');
const { reverse } = require('../validators/transfer.validator');
const { sensitiveLimiter } = require('../middleware/rateLimiters');

// Every admin route sits behind BOTH checks. Real admin features arrive in Phase 10;
// /ping exists now so role-based access control can be tested end to end.
router.use(authenticate, requireRole(ROLES.ADMIN));
router.post('/reconciliation/run', sensitiveLimiter, validate(runReconciliation), ledgerCtrl.runReconciliation);
router.get('/reconciliation/runs', ledgerCtrl.listRuns);
router.get('/reconciliation/runs/:id', ledgerCtrl.getRun);
router.post('/transactions/:id/reverse', adminCtrl.auditFailedReversal, sensitiveLimiter, validate(reverse), ledgerCtrl.reverseTransaction);
router.get('/overview', adminCtrl.overview);
router.get('/accounts', adminCtrl.accounts);
router.get('/transactions', adminCtrl.transactions);
router.get('/suspicious', adminCtrl.suspicious);
router.get('/users', adminCtrl.users);
router.get('/users/:id', adminCtrl.userDetail);
router.get('/accounts/:id', adminCtrl.accountDetail);
router.get('/transactions/:id', adminCtrl.transactionDetail);
router.post('/users/:id/suspend', sensitiveLimiter, adminCtrl.setUserStatus('SUSPENDED'));
router.post('/users/:id/reactivate', sensitiveLimiter, adminCtrl.setUserStatus('ACTIVE'));
router.get('/audit-logs', adminCtrl.auditLogs);
router.post('/accounts/:id/freeze', sensitiveLimiter, adminCtrl.setStatus('freeze'));
router.post('/accounts/:id/unfreeze', sensitiveLimiter, adminCtrl.setStatus('unfreeze'));
router.get('/ping', (req, res) => res.json({ success: true, data: { admin: true } }));

module.exports = router;

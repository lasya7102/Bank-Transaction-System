const router = require('express').Router();

router.use('/health', require('./health.routes'));
router.use('/auth', require('./auth.routes'));
router.use('/users', require('./user.routes'));
router.use('/accounts', require('./account.routes'));
router.use('/transfers', require('./transfer.routes'));
router.use('/transactions', require('./transaction.routes'));
router.use('/beneficiaries', require('./beneficiary.routes'));
router.use('/notifications', require('./notification.routes'));
router.get('/analytics', require('../middleware/authenticate'), require('../controllers/admin.controller').analytics);
router.use('/admin', require('./admin.routes'));
// Later phases mount: /auth, /accounts, /transfers, /transactions, /beneficiaries, /notifications, /admin

module.exports = router;

const router = require('express').Router();
const ctrl = require('../controllers/account.controller');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const v = require('../validators/account.validator');
const { sensitiveLimiter, transferLimiter, exportLimiter } = require('../middleware/rateLimiters');
const historyCtrl = require('../controllers/history.controller');
const transferCtrl = require('../controllers/transfer.controller');
const ledgerCtrl = require('../controllers/ledger.controller');
const transferValidator = require('../validators/transfer.validator');

router.use(authenticate);

router.post('/', sensitiveLimiter, validate(v.create), ctrl.create);
router.get('/', ctrl.list);
router.get('/:id', ctrl.get);
router.patch('/:id', validate(v.update), ctrl.update);
router.get('/:id/ledger', ledgerCtrl.accountLedger);
router.get('/:id/statement', exportLimiter, historyCtrl.statement);
router.post('/:id/freeze', validate(v.statusAction), ctrl.freeze);
router.post('/:id/unfreeze', validate(v.statusAction), ctrl.unfreeze);
router.post('/:id/close', validate(v.statusAction), ctrl.close);
// Closing an account that still holds money is a money MOVEMENT, so it lives in the transfer engine.
router.post('/:id/close-and-sweep', transferLimiter, validate(transferValidator.closeAndSweep), transferCtrl.closeAndSweep);

module.exports = router;

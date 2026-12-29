const router = require('express').Router();
const ctrl = require('../controllers/transfer.controller');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const v = require('../validators/transfer.validator');
const { transferLimiter, lookupLimiter } = require('../middleware/rateLimiters');

router.use(authenticate);
router.post('/', transferLimiter, validate(v.transfer), ctrl.create);
router.get('/recipients/:accountNumber', lookupLimiter, ctrl.lookupRecipient);

module.exports = router;

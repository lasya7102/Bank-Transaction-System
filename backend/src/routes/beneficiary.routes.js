const router = require('express').Router();
const ctrl = require('../controllers/beneficiary.controller');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const v = require('../validators/beneficiary.validator');
const { lookupLimiter } = require('../middleware/rateLimiters');

router.use(authenticate);
router.get('/', ctrl.list);
router.post('/', lookupLimiter, validate(v.add), ctrl.add);       // adding checks that the account exists, so it is limited like recipient lookups
router.patch('/:id', validate(v.update), ctrl.rename);
router.delete('/:id', ctrl.remove);

module.exports = router;

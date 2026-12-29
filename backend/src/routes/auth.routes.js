const router = require('express').Router();
const ctrl = require('../controllers/auth.controller');
const validate = require('../middleware/validate');
const v = require('../validators/auth.validator');
const { loginLimiter, registerLimiter, refreshLimiter } = require('../middleware/rateLimiters');

router.post('/register', registerLimiter, validate(v.register), ctrl.register);
router.post('/login', loginLimiter, validate(v.login), ctrl.login);
router.post('/refresh', refreshLimiter, ctrl.refresh);
router.post('/logout', ctrl.logout);

module.exports = router;

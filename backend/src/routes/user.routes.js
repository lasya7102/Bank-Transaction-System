const router = require('express').Router();
const ctrl = require('../controllers/user.controller');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const v = require('../validators/auth.validator');
const { sensitiveLimiter } = require('../middleware/rateLimiters');

router.use(authenticate); // everything below requires a valid session

router.get('/me', ctrl.me);
router.patch('/me', validate(v.updateProfile), ctrl.updateMe);
router.post('/me/change-password', sensitiveLimiter, validate(v.changePassword), ctrl.changePassword);
router.get('/me/sessions', ctrl.sessions);
router.delete('/me/sessions/:id', ctrl.revokeSession);
router.get('/me/login-history', ctrl.loginHistory);

module.exports = router;

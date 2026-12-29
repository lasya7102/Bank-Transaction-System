const router = require('express').Router();
const ctrl = require('../controllers/health.controller');

router.get('/', ctrl.live);
router.get('/ready', ctrl.ready);

module.exports = router;

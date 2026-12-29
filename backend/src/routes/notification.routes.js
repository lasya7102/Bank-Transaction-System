const router = require('express').Router();
const ctrl = require('../controllers/notification.controller');
const authenticate = require('../middleware/authenticate');

router.use(authenticate);
router.get('/', ctrl.list);
router.get('/unread-count', ctrl.unreadCount);   // before "/:id/read" is irrelevant (different path shapes) but kept first for clarity
router.post('/read-all', ctrl.markAllRead);
router.post('/:id/read', ctrl.markRead);

module.exports = router;

const router = require('express').Router();
const {
  postMessage, getConversation, confirmAction, cancelAction, undoReceipt,
} = require('../controllers/paymentAssistantController');
const { authenticate, requireLandlord } = require('../middleware/auth');
const { assistantLimiter } = require('../middleware/rateLimiter');

router.use(authenticate, requireLandlord);

router.post('/messages', assistantLimiter, postMessage);
router.get('/conversations/:id', getConversation);
router.post('/actions/:id/confirm', assistantLimiter, confirmAction);
router.post('/actions/:id/cancel', cancelAction);
router.post('/receipts/:id/undo', assistantLimiter, undoReceipt);

module.exports = router;

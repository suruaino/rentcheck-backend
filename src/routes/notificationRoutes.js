import { Router } from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { listNotifications, updateNotifications } from '../controllers/notificationController.js';

const router = Router();

router.use(protect);

// GET: my inbox (limit/offset/unread) with an unread count in meta.
// PATCH: { ids: [...] } or { all: true } marks rows read.
router.get('/', listNotifications);
router.patch('/', updateNotifications);

export default router;

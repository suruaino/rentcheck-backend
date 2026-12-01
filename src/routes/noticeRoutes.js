import { Router } from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { checkRole } from '../middleware/roleMiddleware.js';
import { checkPropertyAccess } from '../middleware/propertyMiddleware.js';
import { checkNoticeAccess, requireNoticeLandlord } from '../middleware/noticeMiddleware.js';
import {
  publishNotice,
  listNotices,
  getNotice,
  acknowledgeNotice,
  listNoticeAcknowledgements,
  resendNotice,
} from '../controllers/noticeController.js';

const router = Router();

router.use(protect);

// Landlord: publish a notice (fans out to targeted tenants)
router.post('/', checkRole('landlord'), checkPropertyAccess, publishNotice);

// Listing (role-scoped inside the controller) + detail (any member)
router.get('/', listNotices);
router.get('/:id', checkNoticeAccess, getNotice);

// Tenant: acknowledge (extra requirement)
router.post('/:id/acknowledge', checkRole('tenant'), checkNoticeAccess, acknowledgeNotice);

// Landlord: acknowledgement tracking + email resend (extras)
router.get(
  '/:id/acknowledgements',
  checkNoticeAccess,
  requireNoticeLandlord,
  listNoticeAcknowledgements,
);
router.post('/:id/resend', checkNoticeAccess, requireNoticeLandlord, resendNotice);

export default router;

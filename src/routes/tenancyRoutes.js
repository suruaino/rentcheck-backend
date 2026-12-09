import { Router } from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { checkRole } from '../middleware/roleMiddleware.js';
import {
  onboardTenant,
  getTenantInvitations,
  getInvitationByCode,
  acceptInvitationByCode,
  getTenancies,
  getTenancyById,
  getLeaseDocument,
  getRenewalQuote,
  terminateTenancy,
} from '../controllers/tenancyController.js';

const router = Router();

router.use(protect);

router.post('/onboard', checkRole('landlord'), onboardTenant);
router.get('/invitations', checkRole('landlord'), getTenantInvitations);
router.get('/invitations/:code', getInvitationByCode);
router.post('/invitations/:code/accept', acceptInvitationByCode);

router.get('/', getTenancies);
router.get('/:id', getTenancyById);
router.get('/:id/lease-document', getLeaseDocument);
router.get('/:id/renewal-quote', getRenewalQuote);
router.patch('/:id/terminate', checkRole('landlord'), terminateTenancy);

export default router;

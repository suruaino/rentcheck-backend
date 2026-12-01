import { Router } from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { checkRole } from '../middleware/roleMiddleware.js';
import { checkPropertyAccess } from '../middleware/propertyMiddleware.js';
import {
  checkTicketAccess,
  requireMaintenancePermission,
  requireTicketReporter,
} from '../middleware/ticketMiddleware.js';
import {
  createTicket,
  listTickets,
  getTicket,
  updateTicketStatus,
  quoteDispatch,
  assignTicket,
  confirmResolution,
  reopenTicket,
} from '../controllers/maintenanceController.js';

const router = Router();

router.use(protect);

// Tenant: create a ticket on their property/unit (body carries propertyId
// so checkPropertyAccess can validate it).
router.post('/', checkRole('tenant'), checkPropertyAccess, createTicket);

// Listing (role-scoped inside the controller) + detail
router.get('/', listTickets);
router.get('/:id', checkTicketAccess, getTicket);

// Staff actions (property staff with maintenance permission)
router.post('/:id/quote-dispatch', checkTicketAccess, requireMaintenancePermission, quoteDispatch);
router.post('/:id/assign', checkTicketAccess, requireMaintenancePermission, assignTicket);
router.patch('/:id/status', checkTicketAccess, requireMaintenancePermission, updateTicketStatus);

// Tenant actions on their own resolved ticket (extras)
router.post('/:id/confirm', checkTicketAccess, requireTicketReporter, confirmResolution);
router.post('/:id/reopen', checkTicketAccess, requireTicketReporter, reopenTicket);

export default router;

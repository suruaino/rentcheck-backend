import { Router } from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { checkRole } from '../middleware/roleMiddleware.js';
import { getSettings, updateSettings } from '../controllers/reminderSettingsController.js';

const router = Router();

router.use(protect);

// Caller-scoped: each landlord owns exactly one row.
router.get('/settings', checkRole('landlord', 'admin'), getSettings);
router.patch('/settings', checkRole('landlord', 'admin'), updateSettings);

export default router;

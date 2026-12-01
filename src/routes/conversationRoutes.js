import { Router } from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { checkConversationAccess } from '../middleware/conversationMiddleware.js';
import {
  listConversations,
  createConversation,
  listMessages,
  sendMessage,
  markMessagesRead,
} from '../controllers/conversationController.js';

const router = Router();

router.use(protect);

// Thread list + creation (idempotent)
router.get('/', listConversations);
router.post('/', createConversation);

// Messages inside one thread (participant-only, via checkConversationAccess)
router.get('/:id/messages', checkConversationAccess, listMessages);
router.post('/:id/messages', checkConversationAccess, sendMessage);
router.post('/:id/messages/read', checkConversationAccess, markMessagesRead);

export default router;

import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';

function getUserId(req) {
  return req.user?.id ?? req.user?.userId;
}

// Loads the conversation from the flat :id param and verifies the
// caller is one of its two participants (tenant or staff). Puts
// req.conversation = { id, propertyId, tenantId, staffId, otherPartyId }.
export async function checkConversationAccess(req, res, next) {
  try {
    const conversationId = Number(req.params.id);
    if (!Number.isInteger(conversationId) || conversationId <= 0) {
      throw new AppError('Invalid conversation id', 400);
    }

    const [rows] = await pool.execute(
      'SELECT id, property_id, tenant_id, staff_id FROM conversations WHERE id = ? LIMIT 1',
      [conversationId],
    );

    if (rows.length === 0) {
      throw new AppError('Conversation not found', 404);
    }

    const conversation = rows[0];
    const userId = Number(getUserId(req));
    const tenantId = Number(conversation.tenant_id);
    const staffId = Number(conversation.staff_id);

    if (userId !== tenantId && userId !== staffId) {
      return next(new AppError('You do not have access to this conversation', 403));
    }

    req.conversation = {
      id: Number(conversation.id),
      propertyId: Number(conversation.property_id),
      tenantId,
      staffId,
      otherPartyId: userId === tenantId ? staffId : tenantId,
    };

    return next();
  } catch (err) {
    next(err);
  }
}

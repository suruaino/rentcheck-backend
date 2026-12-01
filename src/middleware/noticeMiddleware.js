import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { checkPropertyAccess } from './propertyMiddleware.js';

// Loads the notice from the flat :id param, then delegates to
// checkPropertyAccess for the notice's property. Every property member
// (landlord, caretaker, tenant of that property) can read/acknowledge;
// publishing and resending are gated separately (landlord only).
export async function checkNoticeAccess(req, res, next) {
  try {
    const noticeId = Number(req.params.id);
    if (!Number.isInteger(noticeId) || noticeId <= 0) {
      throw new AppError('Invalid notice id', 400);
    }

    const [rows] = await pool.execute(
      'SELECT id, property_id, requires_acknowledgement FROM notices_announcements WHERE id = ? LIMIT 1',
      [noticeId],
    );

    if (rows.length === 0) {
      throw new AppError('Notice not found', 404);
    }

    req.notice = {
      id: Number(rows[0].id),
      propertyId: Number(rows[0].property_id),
      requiresAcknowledgement: Boolean(rows[0].requires_acknowledgement),
    };

    req.params = { ...req.params, propertyId: String(rows[0].property_id) };
    return checkPropertyAccess(req, res, next);
  } catch (err) {
    next(err);
  }
}

// Publishing/resending is a landlord action (admins are mapped to the
// 'landlord' access type by checkPropertyAccess).
export function requireNoticeLandlord(req, res, next) {
  if (req.propertyAccess?.accessType !== 'landlord') {
    return next(new AppError('Only the landlord can do this', 403));
  }
  next();
}

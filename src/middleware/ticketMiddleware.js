import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { checkPropertyAccess } from './propertyMiddleware.js';

function getUserId(req) {
  return req.user?.id ?? req.user?.userId;
}

// Loads the ticket from the flat :id param, then decides access:
//  - the reporter always has access to their own ticket (their tenancy
//    may have ended, so we do not run them through property access);
//  - everyone else must pass checkPropertyAccess for the ticket's property
//    (landlord, admin, or caretaker). Tenants who are not the reporter
//    are rejected - tickets are private to the reporter and staff.
export async function checkTicketAccess(req, res, next) {
  try {
    const ticketId = Number(req.params.id);
    if (!Number.isInteger(ticketId) || ticketId <= 0) {
      throw new AppError('Invalid ticket id', 400);
    }

    const [rows] = await pool.execute(
      'SELECT id, property_id, reported_by FROM maintenance_tickets WHERE id = ? LIMIT 1',
      [ticketId],
    );

    if (rows.length === 0) {
      throw new AppError('Maintenance ticket not found', 404);
    }

    const ticket = rows[0];
    req.ticket = {
      id: Number(ticket.id),
      propertyId: Number(ticket.property_id),
      reportedBy: Number(ticket.reported_by),
    };

    if (Number(ticket.reported_by) === Number(getUserId(req))) {
      req.ticketAccess = { accessType: 'reporter' };
      return next();
    }

    // Delegate the property-level check (landlord / caretaker / admin).
    req.params = { ...req.params, propertyId: String(ticket.property_id) };
    checkPropertyAccess(req, res, (err) => {
      if (err) return next(err);
      if (req.propertyAccess?.accessType === 'tenant') {
        return next(new AppError('You do not have access to this ticket', 403));
      }
      return next();
    });
  } catch (err) {
    next(err);
  }
}

// Staff-only gate for status changes, assignment and quote-dispatch.
export function requireMaintenancePermission(req, res, next) {
  if (!req.propertyAccess?.canManageMaintenance) {
    return next(new AppError('You do not have permission to manage maintenance tickets', 403));
  }
  next();
}

// Only the tenant who reported the ticket may confirm or reopen it.
export function requireTicketReporter(req, res, next) {
  const userId = Number(getUserId(req));
  if (!req.ticket || Number(req.ticket.reportedBy) !== userId) {
    return next(new AppError('Only the tenant who reported this ticket can do this', 403));
  }
  next();
}

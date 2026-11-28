import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';

function getUserId(req) {
  return req.user?.id ?? req.user?.userId;
}

export async function checkPropertyAccess(req, res, next) {
  try {
    const userId = getUserId(req);
    const role = req.user?.role;
    const rawPropertyId = req.params.propertyId ?? req.body?.property_id ?? req.body?.propertyId;
    const propertyId = Number(rawPropertyId);

    if (!userId) {
      throw new AppError('Unauthorized', 401);
    }

    if (!Number.isInteger(propertyId) || propertyId <= 0) {
      throw new AppError('Invalid propertyId', 400);
    }

    const [props] = await pool.execute(
      'SELECT id, landlord_id, name FROM properties WHERE id = ? LIMIT 1',
      [propertyId]
    );

    if (props.length === 0) {
      throw new AppError('Property not found', 404);
    }

    const property = props[0];

    if (role === 'admin' || Number(property.landlord_id) === Number(userId)) {
      req.property = property;
      req.propertyAccess = {
        accessType: 'landlord',
        canManageMaintenance: true,
        canRecordCashPayments: true,
      };
      return next();
    }

    if (role === 'caretaker') {
      const [assignments] = await pool.execute(
        `SELECT id, status, can_manage_maintenance, can_record_cash_payments
         FROM property_caretakers
         WHERE property_id = ? AND caretaker_id = ? AND status = 'active'
         LIMIT 1`,
        [propertyId, userId]
      );

      if (assignments.length > 0) {
        req.property = property;
        req.propertyAccess = {
          accessType: 'caretaker',
          canManageMaintenance: Boolean(assignments[0].can_manage_maintenance),
          canRecordCashPayments: Boolean(assignments[0].can_record_cash_payments),
        };
        return next();
      }
    }

    if (role === 'tenant') {
      const [tenancies] = await pool.execute(
        `SELECT id, unit_id, status
         FROM tenancies
         WHERE property_id = ? AND tenant_id = ? AND status = 'active'
         LIMIT 1`,
        [propertyId, userId]
      );

      if (tenancies.length > 0) {
        req.property = property;
        req.propertyAccess = {
          accessType: 'tenant',
          unitId: Number(tenancies[0].unit_id),
          canManageMaintenance: false,
          canRecordCashPayments: false,
        };
        return next();
      }
    }

    throw new AppError('You do not have access to this property', 403);
  } catch (err) {
    return next(err);
  }
}
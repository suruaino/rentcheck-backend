import crypto from 'crypto';
import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { successResponse } from '../utils/response.js';

const getUserId = (req) => req.user?.id ?? req.user?.userId;

const isValidDate = (value) =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());

const toMoney = (value, fallback = 0) => {
  const num = Number(value ?? fallback);
  if (Number.isNaN(num) || num < 0) {
    return null;
  }
  return Number(num.toFixed(2));
};

const addMonthsIso = (dateStr, months) => {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  return dt.toISOString().slice(0, 10);
};

const addYearsIso = (dateStr, years) => {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y + years, m - 1, d));
  return dt.toISOString().slice(0, 10);
};

const generateInviteCode = () => {
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `RC-INV-${suffix}`;
};

const generateAgreementRef = (propertyName = 'PROP', unitNumber = 'UNIT') => {
  const propCode = String(propertyName)
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 3)
    .padEnd(3, 'X');
  const unitCode = String(unitNumber)
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 4);
  const rand = crypto.randomInt(1000, 9999);
  return `RC-${propCode}-${unitCode}-${rand}`;
};

async function createInitialSchedules(
  db,
  {
    tenancyId,
    rentAmount,
    serviceCharge,
    cautionDeposit,
    paymentFrequency,
    startDate,
  }
) {
  const schedules = [];

  const rentSchedule = {
    tenancy_id: tenancyId,
    item_type: 'rent',
    billing_cycle: `${paymentFrequency} (${startDate})`,
    due_date: startDate,
    total_due: rentAmount,
    amount_paid: 0.0,
    status: 'pending',
  };

  const [rentRes] = await db.execute(
    `INSERT INTO rent_schedules
      (tenancy_id, item_type, billing_cycle, due_date, total_due, amount_paid, status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      rentSchedule.tenancy_id,
      rentSchedule.item_type,
      rentSchedule.billing_cycle,
      rentSchedule.due_date,
      rentSchedule.total_due,
      rentSchedule.amount_paid,
      rentSchedule.status,
    ]
  );
  schedules.push({ id: rentRes.insertId, ...rentSchedule });

  if (serviceCharge > 0) {
    const scSchedule = {
      tenancy_id: tenancyId,
      item_type: 'service_charge',
      billing_cycle: `annual_service_charge (${startDate.slice(0, 4)})`,
      due_date: startDate,
      total_due: serviceCharge,
      amount_paid: 0.0,
      status: 'pending',
    };

    const [scRes] = await db.execute(
      `INSERT INTO rent_schedules
        (tenancy_id, item_type, billing_cycle, due_date, total_due, amount_paid, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        scSchedule.tenancy_id,
        scSchedule.item_type,
        scSchedule.billing_cycle,
        scSchedule.due_date,
        scSchedule.total_due,
        scSchedule.amount_paid,
        scSchedule.status,
      ]
    );
    schedules.push({ id: scRes.insertId, ...scSchedule });
  }

  if (cautionDeposit > 0) {
    const depSchedule = {
      tenancy_id: tenancyId,
      item_type: 'caution_deposit',
      billing_cycle: `refundable_deposit (${startDate})`,
      due_date: startDate,
      total_due: cautionDeposit,
      amount_paid: 0.0,
      status: 'pending',
    };

    const [depRes] = await db.execute(
      `INSERT INTO rent_schedules
        (tenancy_id, item_type, billing_cycle, due_date, total_due, amount_paid, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        depSchedule.tenancy_id,
        depSchedule.item_type,
        depSchedule.billing_cycle,
        depSchedule.due_date,
        depSchedule.total_due,
        depSchedule.amount_paid,
        depSchedule.status,
      ]
    );
    schedules.push({ id: depRes.insertId, ...depSchedule });
  }

  return schedules;
}

export async function onboardTenant(req, res, next) {
  const connection = await pool.getConnection();

  try {
    const userId = getUserId(req);
    const {
      property_id,
      propertyId,
      unit_id,
      unitId,
      tenant_id,
      tenantId,
      full_name,
      fullName,
      email,
      phone,
      whatsapp,
      agreed_rent,
      agreedRent,
      rent_amount,
      rentAmount,
      service_charge,
      serviceCharge,
      caution_deposit,
      cautionDeposit,
      payment_frequency,
      paymentFrequency,
      start_date,
      startDate,
      end_date,
      endDate,
      mode,
    } = req.body;

    const resolvedPropertyId = Number(property_id ?? propertyId);
    const resolvedUnitId = Number(unit_id ?? unitId);
    const resolvedTenantId =
      tenant_id !== undefined || tenantId !== undefined
        ? Number(tenant_id ?? tenantId)
        : null;

    if (!Number.isInteger(resolvedPropertyId) || resolvedPropertyId <= 0) {
      throw new AppError('property_id is required and must be a valid ID', 400);
    }

    if (!Number.isInteger(resolvedUnitId) || resolvedUnitId <= 0) {
      throw new AppError('unit_id is required and must be a valid ID', 400);
    }

    const resolvedStartDate =
      (start_date ?? startDate)?.trim() || new Date().toISOString().slice(0, 10);
    if (!isValidDate(resolvedStartDate)) {
      throw new AppError('start_date must be in YYYY-MM-DD format', 400);
    }

    const resolvedEndDate =
      (end_date ?? endDate)?.trim() || addYearsIso(resolvedStartDate, 1);
    if (!isValidDate(resolvedEndDate)) {
      throw new AppError('end_date must be in YYYY-MM-DD format', 400);
    }

    const resolvedFrequency = String(
      payment_frequency ?? paymentFrequency ?? 'annually'
    ).trim();
    if (!['monthly', 'quarterly', 'semi_annually', 'annually'].includes(resolvedFrequency)) {
      throw new AppError(
        'payment_frequency must be monthly, quarterly, semi_annually, or annually',
        400
      );
    }

    await connection.beginTransaction();

    const [props] = await connection.execute(
      'SELECT id, landlord_id, name, rent_per_unit FROM properties WHERE id = ? LIMIT 1',
      [resolvedPropertyId]
    );
    if (props.length === 0) {
      throw new AppError('Property not found', 404);
    }
    if (Number(props[0].landlord_id) !== Number(userId)) {
      throw new AppError('Only the property landlord can onboard tenants', 403);
    }

    const [units] = await connection.execute(
      `SELECT id, property_id, unit_number, unit_type, rent_amount, occupancy_status
       FROM units
       WHERE id = ?
       FOR UPDATE`,
      [resolvedUnitId]
    );
    if (units.length === 0 || Number(units[0].property_id) !== resolvedPropertyId) {
      throw new AppError('Unit does not belong to the specified property', 400);
    }
    if (units[0].occupancy_status === 'occupied') {
      throw new AppError('Cannot assign a new tenancy to an already-occupied unit', 409);
    }

    const [activeTenancies] = await connection.execute(
      `SELECT id FROM tenancies
       WHERE unit_id = ? AND status = 'active'
       FOR UPDATE`,
      [resolvedUnitId]
    );
    if (activeTenancies.length > 0) {
      throw new AppError('Unit already has an active tenancy', 409);
    }

    const baseRentInput =
      agreed_rent ??
      agreedRent ??
      rent_amount ??
      rentAmount ??
      units[0].rent_amount ??
      props[0].rent_per_unit ??
      0;
    const resolvedRent = toMoney(baseRentInput);
    if (resolvedRent === null) {
      throw new AppError('agreed_rent must be a non-negative number', 400);
    }

    const serviceChargeInput = service_charge ?? serviceCharge ?? 0;
    const resolvedServiceCharge = toMoney(serviceChargeInput);
    if (resolvedServiceCharge === null) {
      throw new AppError('service_charge must be a non-negative number', 400);
    }

    const cautionInput =
      caution_deposit !== undefined || cautionDeposit !== undefined
        ? (caution_deposit ?? cautionDeposit)
        : Number((resolvedRent * 0.1).toFixed(2));
    const resolvedCaution = toMoney(cautionInput);
    if (resolvedCaution === null) {
      throw new AppError('caution_deposit must be a non-negative number', 400);
    }

    const normalizedEmail = email ? String(email).trim().toLowerCase() : null;
    const normalizedPhone = (phone ?? whatsapp) ? String(phone ?? whatsapp).trim() : null;
    const resolvedFullName = (full_name ?? fullName)?.trim() || '';

    let targetTenantUser = null;
    if (resolvedTenantId) {
      const [users] = await connection.execute(
        'SELECT id, first_name, last_name, email, phone, role FROM users WHERE id = ? LIMIT 1',
        [resolvedTenantId]
      );
      if (users.length === 0) {
        throw new AppError('Specified tenant account not found', 404);
      }
      targetTenantUser = users[0];
    } else if (normalizedEmail || normalizedPhone) {
      const clauses = [];
      const params = [];
      if (normalizedEmail) {
        clauses.push('LOWER(email) = ?');
        params.push(normalizedEmail);
      }
      if (normalizedPhone) {
        clauses.push('phone = ?');
        params.push(normalizedPhone);
      }
      const [users] = await connection.execute(
        `SELECT id, first_name, last_name, email, phone, role
         FROM users
         WHERE ${clauses.join(' OR ')}
         LIMIT 1`,
        params
      );
      if (users.length > 0) {
        targetTenantUser = users[0];
      }
    }

    if (!targetTenantUser || mode === 'invite') {
      if (!resolvedFullName && !normalizedEmail && !normalizedPhone) {
        throw new AppError(
          'Provide full_name or email/phone to issue a tenant invitation',
          400
        );
      }

      const inviteCode = generateInviteCode();
      const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);

      const [invRes] = await connection.execute(
        `INSERT INTO tenant_invitations
          (invite_code, property_id, unit_id, invited_by, tenant_id, full_name, email, phone,
           agreed_rent, service_charge, caution_deposit, payment_frequency, start_date, end_date,
           status, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        [
          inviteCode,
          resolvedPropertyId,
          resolvedUnitId,
          userId,
          targetTenantUser?.id ?? null,
          resolvedFullName || 'Invited Tenant',
          normalizedEmail,
          normalizedPhone,
          resolvedRent,
          resolvedServiceCharge,
          resolvedCaution,
          resolvedFrequency,
          resolvedStartDate,
          resolvedEndDate,
          expiresAt,
        ]
      );

      await connection.commit();

      const [[createdInvite]] = await connection.execute(
        'SELECT * FROM tenant_invitations WHERE id = ? LIMIT 1',
        [invRes.insertId]
      );

      return successResponse(
        res,
        'Tenant invitation code generated successfully',
        {
          invitation: createdInvite,
          inviteCode: createdInvite.invite_code,
        },
        201
      );
    }

    const agreementRef = generateAgreementRef(props[0].name, units[0].unit_number);
    const leaseDocumentUrl = `/api/tenancies/placeholder/lease-document?ref=${encodeURIComponent(agreementRef)}`;

    const [tenancyRes] = await connection.execute(
      `INSERT INTO tenancies
        (agreement_ref, tenant_id, property_id, unit_id, rent_amount, service_charge,
         caution_deposit, payment_frequency, lease_document_url, start_date, end_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      [
        agreementRef,
        targetTenantUser.id,
        resolvedPropertyId,
        resolvedUnitId,
        resolvedRent,
        resolvedServiceCharge,
        resolvedCaution,
        resolvedFrequency,
        leaseDocumentUrl,
        resolvedStartDate,
        resolvedEndDate,
      ]
    );

    const tenancyId = tenancyRes.insertId;

    await connection.execute(
      'UPDATE tenancies SET lease_document_url = ? WHERE id = ?',
      [`/api/tenancies/${tenancyId}/lease-document`, tenancyId]
    );

    await connection.execute(
      "UPDATE units SET occupancy_status = 'occupied' WHERE id = ?",
      [resolvedUnitId]
    );

    if (targetTenantUser.role !== 'landlord' && targetTenantUser.role !== 'caretaker') {
      await connection.execute(
        "UPDATE users SET role = 'tenant' WHERE id = ?",
        [targetTenantUser.id]
      );
    }

    await connection.execute(
      `INSERT INTO tenant_profiles (user_id) VALUES (?)
       ON DUPLICATE KEY UPDATE user_id = user_id`,
      [targetTenantUser.id]
    );

    const schedules = await createInitialSchedules(connection, {
      tenancyId,
      rentAmount: resolvedRent,
      serviceCharge: resolvedServiceCharge,
      cautionDeposit: resolvedCaution,
      paymentFrequency: resolvedFrequency,
      startDate: resolvedStartDate,
    });

    await connection.commit();

    const [[tenancy]] = await connection.execute(
      'SELECT * FROM tenancies WHERE id = ? LIMIT 1',
      [tenancyId]
    );

    return successResponse(
      res,
      'Tenant onboarded and tenancy activated successfully',
      {
        tenancy,
        schedules,
      },
      201
    );
  } catch (error) {
    await connection.rollback();
    return next(error);
  } finally {
    connection.release();
  }
}

export async function getInvitationByCode(req, res, next) {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!code) {
      throw new AppError('Invitation code is required', 400);
    }

    const [rows] = await pool.execute(
      `SELECT ti.*,
              p.name AS property_name,
              p.property_type,
              p.address AS property_address,
              p.city AS property_city,
              p.state AS property_state,
              u.unit_number,
              u.unit_type,
              u.bedrooms,
              u.bathrooms,
              u.occupancy_status
       FROM tenant_invitations ti
       INNER JOIN properties p ON p.id = ti.property_id
       INNER JOIN units u ON u.id = ti.unit_id
       WHERE UPPER(ti.invite_code) = ?
       LIMIT 1`,
      [code]
    );

    if (rows.length === 0) {
      throw new AppError('Invitation code not found', 404);
    }

    const invite = rows[0];
    const isExpired = new Date(invite.expires_at) <= new Date();

    return successResponse(res, 'Invitation details retrieved successfully', {
      invitation: {
        ...invite,
        is_expired: isExpired,
      },
    });
  } catch (error) {
    return next(error);
  }
}

export async function getTenantInvitations(req, res, next) {
  try {
    const userId = getUserId(req);
    const status = String(req.query.status || '').trim().toLowerCase();
    const allowedStatuses = new Set(['pending', 'accepted', 'expired', 'revoked']);

    if (status && !allowedStatuses.has(status)) {
      throw new AppError(
        'status must be pending, accepted, expired, or revoked',
        400
      );
    }

    const statusFilter = status ? 'AND ti.status = ?' : '';
    const params = status ? [userId, status] : [userId];
    const [invitations] = await pool.execute(
      `SELECT ti.*, p.name AS property_name, p.address AS property_address,
              u.unit_number
       FROM tenant_invitations ti
       INNER JOIN properties p ON p.id = ti.property_id
       INNER JOIN units u ON u.id = ti.unit_id
       WHERE ti.invited_by = ? ${statusFilter}
       ORDER BY ti.created_at DESC`,
      params
    );

    return successResponse(
      res,
      'Tenant invitations retrieved successfully',
      { invitations },
      200,
      { count: invitations.length }
    );
  } catch (error) {
    return next(error);
  }
}

export async function acceptInvitationByCode(req, res, next) {
  const connection = await pool.getConnection();

  try {
    const userId = getUserId(req);
    const code = String(req.params.code || req.body?.code || '')
      .trim()
      .toUpperCase();

    if (!code) {
      throw new AppError('Invitation code is required', 400);
    }

    await connection.beginTransaction();

    const [invites] = await connection.execute(
      'SELECT * FROM tenant_invitations WHERE UPPER(invite_code) = ? FOR UPDATE',
      [code]
    );

    if (invites.length === 0) {
      throw new AppError('Invitation code not found', 404);
    }

    const invite = invites[0];

    if (invite.status !== 'pending') {
      throw new AppError(`Invitation has already been ${invite.status}`, 400);
    }

    if (new Date(invite.expires_at) <= new Date()) {
      await connection.execute(
        "UPDATE tenant_invitations SET status = 'expired' WHERE id = ?",
        [invite.id]
      );
      await connection.commit();
      throw new AppError('Invitation code has expired', 400);
    }

    const [users] = await connection.execute(
      'SELECT id, email, phone, role FROM users WHERE id = ? LIMIT 1',
      [userId]
    );
    if (users.length === 0) {
      throw new AppError('User account not found', 404);
    }

    const emailMatches =
      invite.email &&
      users[0].email &&
      invite.email.toLowerCase() === users[0].email.toLowerCase();
    const phoneMatches =
      invite.phone &&
      users[0].phone &&
      invite.phone.trim() === users[0].phone.trim();
    const explicitUserMatches =
      invite.tenant_id && Number(invite.tenant_id) === Number(userId);

    if (
      (invite.email || invite.phone || invite.tenant_id) &&
      !emailMatches &&
      !phoneMatches &&
      !explicitUserMatches
    ) {
      throw new AppError(
        'This invitation does not match your account email or phone number',
        403
      );
    }

    const [units] = await connection.execute(
      `SELECT u.id, u.unit_number, u.occupancy_status, p.name AS property_name
       FROM units u
       INNER JOIN properties p ON p.id = u.property_id
       WHERE u.id = ?
       FOR UPDATE`,
      [invite.unit_id]
    );

    if (units.length === 0) {
      throw new AppError('Assigned unit not found', 404);
    }

    if (units[0].occupancy_status === 'occupied') {
      throw new AppError('Assigned unit is already occupied', 409);
    }

    const startDate =
      (req.body?.start_date ?? req.body?.startDate)?.trim() || invite.start_date;
    const endDate =
      (req.body?.end_date ?? req.body?.endDate)?.trim() ||
      invite.end_date ||
      addYearsIso(startDate, 1);

    const agreementRef = generateAgreementRef(units[0].property_name, units[0].unit_number);

    const [tenancyRes] = await connection.execute(
      `INSERT INTO tenancies
        (agreement_ref, tenant_id, property_id, unit_id, rent_amount, service_charge,
         caution_deposit, payment_frequency, start_date, end_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      [
        agreementRef,
        userId,
        invite.property_id,
        invite.unit_id,
        invite.agreed_rent,
        invite.service_charge,
        invite.caution_deposit,
        invite.payment_frequency,
        startDate,
        endDate,
      ]
    );

    const tenancyId = tenancyRes.insertId;

    await connection.execute(
      'UPDATE tenancies SET lease_document_url = ? WHERE id = ?',
      [`/api/tenancies/${tenancyId}/lease-document`, tenancyId]
    );

    await connection.execute(
      "UPDATE units SET occupancy_status = 'occupied' WHERE id = ?",
      [invite.unit_id]
    );

    if (users[0].role !== 'landlord' && users[0].role !== 'caretaker') {
      await connection.execute(
        "UPDATE users SET role = 'tenant' WHERE id = ?",
        [userId]
      );
    }

    await connection.execute(
      `INSERT INTO tenant_profiles (user_id) VALUES (?)
       ON DUPLICATE KEY UPDATE user_id = user_id`,
      [userId]
    );

    const schedules = await createInitialSchedules(connection, {
      tenancyId,
      rentAmount: Number(invite.agreed_rent),
      serviceCharge: Number(invite.service_charge),
      cautionDeposit: Number(invite.caution_deposit),
      paymentFrequency: invite.payment_frequency,
      startDate,
    });

    await connection.execute(
      `UPDATE tenant_invitations
       SET status = 'accepted', tenant_id = ?, accepted_at = NOW()
       WHERE id = ?`,
      [userId, invite.id]
    );

    await connection.commit();

    const [[tenancy]] = await connection.execute(
      'SELECT * FROM tenancies WHERE id = ? LIMIT 1',
      [tenancyId]
    );

    return successResponse(
      res,
      'Invitation accepted and tenancy activated successfully',
      {
        tenancy,
        schedules,
      },
      201
    );
  } catch (error) {
    await connection.rollback();
    return next(error);
  } finally {
    connection.release();
  }
}

export async function getTenancies(req, res, next) {
  try {
    const userId = getUserId(req);
    const role = req.user?.role;
    const { propertyId, status } = req.query;

    const conditions = [];
    const params = [];

    if (role === 'landlord') {
      conditions.push('p.landlord_id = ?');
      params.push(userId);
    } else if (role === 'tenant') {
      conditions.push('t.tenant_id = ?');
      params.push(userId);
    } else if (role === 'caretaker') {
      conditions.push(
        "EXISTS (SELECT 1 FROM property_caretakers pc WHERE pc.property_id = t.property_id AND pc.caretaker_id = ? AND pc.status = 'active')"
      );
      params.push(userId);
    } else if (role !== 'admin') {
      throw new AppError('Unsupported role', 403);
    }

    if (propertyId) {
      conditions.push('t.property_id = ?');
      params.push(Number(propertyId));
    }

    if (status) {
      conditions.push('t.status = ?');
      params.push(String(status).trim());
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows] = await pool.execute(
      `SELECT t.*,
              p.name AS property_name,
              p.address AS property_address,
              p.city AS property_city,
              p.state AS property_state,
              u.unit_number,
              u.unit_type,
              usr.first_name AS tenant_first_name,
              usr.last_name AS tenant_last_name,
              usr.email AS tenant_email,
              usr.phone AS tenant_phone,
              tp.kyc_status AS tenant_kyc_status
       FROM tenancies t
       INNER JOIN properties p ON p.id = t.property_id
       INNER JOIN units u ON u.id = t.unit_id
       INNER JOIN users usr ON usr.id = t.tenant_id
       LEFT JOIN tenant_profiles tp ON tp.user_id = t.tenant_id
       ${whereClause}
       ORDER BY t.id DESC`,
      params
    );

    return successResponse(
      res,
      'Tenancies retrieved successfully',
      { tenancies: rows },
      200,
      { count: rows.length }
    );
  } catch (error) {
    return next(error);
  }
}

async function loadTenancyWithAccess(tenancyId, userId, role) {
  const [rows] = await pool.execute(
    `SELECT t.*,
            p.landlord_id,
            p.name AS property_name,
            p.address AS property_address,
            p.city AS property_city,
            p.state AS property_state,
            u.unit_number,
            u.unit_type,
            usr.first_name AS tenant_first_name,
            usr.last_name AS tenant_last_name,
            usr.email AS tenant_email,
            usr.phone AS tenant_phone
     FROM tenancies t
     INNER JOIN properties p ON p.id = t.property_id
     INNER JOIN units u ON u.id = t.unit_id
     INNER JOIN users usr ON usr.id = t.tenant_id
     WHERE t.id = ?
     LIMIT 1`,
    [tenancyId]
  );

  if (rows.length === 0) {
    throw new AppError('Tenancy not found', 404);
  }

  const tenancy = rows[0];
  const isLandlord = Number(tenancy.landlord_id) === Number(userId);
  const isTenant = Number(tenancy.tenant_id) === Number(userId);

  let isCaretaker = false;
  if (role === 'caretaker') {
    const [assignments] = await pool.execute(
      `SELECT id FROM property_caretakers
       WHERE property_id = ? AND caretaker_id = ? AND status = 'active'
       LIMIT 1`,
      [tenancy.property_id, userId]
    );
    isCaretaker = assignments.length > 0;
  }

  if (role !== 'admin' && !isLandlord && !isTenant && !isCaretaker) {
    throw new AppError('You do not have access to this tenancy', 403);
  }

  return tenancy;
}

export async function getTenancyById(req, res, next) {
  try {
    const userId = getUserId(req);
    const role = req.user?.role;
    const tenancyId = Number(req.params.id);

    if (!Number.isInteger(tenancyId) || tenancyId <= 0) {
      throw new AppError('Invalid tenancy id', 400);
    }

    const tenancy = await loadTenancyWithAccess(tenancyId, userId, role);

    const [schedules] = await pool.execute(
      `SELECT * FROM rent_schedules
       WHERE tenancy_id = ?
       ORDER BY due_date ASC, id ASC`,
      [tenancyId]
    );

    return successResponse(res, 'Tenancy retrieved successfully', {
      tenancy,
      schedules,
    });
  } catch (error) {
    return next(error);
  }
}

export async function getLeaseDocument(req, res, next) {
  try {
    const userId = getUserId(req);
    const role = req.user?.role;
    const tenancyId = Number(req.params.id);

    if (!Number.isInteger(tenancyId) || tenancyId <= 0) {
      throw new AppError('Invalid tenancy id', 400);
    }

    const tenancy = await loadTenancyWithAccess(tenancyId, userId, role);

    const documentPayload = {
      agreementRef: tenancy.agreement_ref,
      tenancyId: tenancy.id,
      status: tenancy.status,
      property: {
        name: tenancy.property_name,
        address: tenancy.property_address,
        city: tenancy.property_city,
        state: tenancy.property_state,
        unitNumber: tenancy.unit_number,
        unitType: tenancy.unit_type,
      },
      tenant: {
        name: `${tenancy.tenant_first_name} ${tenancy.tenant_last_name}`.trim(),
        email: tenancy.tenant_email,
        phone: tenancy.tenant_phone,
      },
      financials: {
        rentAmount: Number(tenancy.rent_amount),
        serviceCharge: Number(tenancy.service_charge),
        cautionDeposit: Number(tenancy.caution_deposit),
        paymentFrequency: tenancy.payment_frequency,
      },
      term: {
        startDate: tenancy.start_date,
        endDate: tenancy.end_date,
      },
      keyClauses: [
        'Rent and applicable service charges are payable according to the agreed billing cycle and schedule.',
        'Caution deposit is held for property/unit protection and reconciled at tenancy exit less verified damages or arrears.',
        'Tenant shall maintain the unit in good habitable condition and notify landlord/caretaker of structural or utility issues.',
        'Renewal terms and notice periods apply prior to lease expiration.',
      ],
      downloadUrl:
        tenancy.lease_document_url || `/api/tenancies/${tenancy.id}/lease-document`,
    };

    return successResponse(res, 'Lease document retrieved successfully', {
      leaseDocument: documentPayload,
    });
  } catch (error) {
    return next(error);
  }
}

export async function getRenewalQuote(req, res, next) {
  try {
    const userId = getUserId(req);
    const role = req.user?.role;
    const tenancyId = Number(req.params.id);

    if (!Number.isInteger(tenancyId) || tenancyId <= 0) {
      throw new AppError('Invalid tenancy id', 400);
    }

    const tenancy = await loadTenancyWithAccess(tenancyId, userId, role);

    const effectiveEnd = tenancy.end_date || addYearsIso(tenancy.start_date, 1);
    const renewalStartDate = addMonthsIso(effectiveEnd, 0);
    const renewalEndDate = addYearsIso(renewalStartDate, 1);
    const renewalRent = Number(tenancy.rent_amount);
    const renewalServiceCharge = Number(tenancy.service_charge);
    const totalRenewalDue = Number((renewalRent + renewalServiceCharge).toFixed(2));

    return successResponse(res, 'Renewal quote retrieved successfully', {
      renewalQuote: {
        tenancyId: tenancy.id,
        agreementRef: tenancy.agreement_ref,
        currentEndDate: effectiveEnd,
        renewalStartDate,
        renewalEndDate,
        paymentFrequency: tenancy.payment_frequency,
        proposedRentAmount: renewalRent,
        proposedServiceCharge: renewalServiceCharge,
        totalRenewalDue,
        reminderIntervalsDays: [30, 20, 15, 7, 3],
      },
    });
  } catch (error) {
    return next(error);
  }
}

export async function terminateTenancy(req, res, next) {
  const connection = await pool.getConnection();

  try {
    const userId = getUserId(req);
    const tenancyId = Number(req.params.id);

    if (!Number.isInteger(tenancyId) || tenancyId <= 0) {
      throw new AppError('Invalid tenancy id', 400);
    }

    await connection.beginTransaction();

    const [tenancyRows] = await connection.execute(
      'SELECT * FROM tenancies WHERE id = ? FOR UPDATE',
      [tenancyId]
    );

    if (tenancyRows.length === 0) {
      throw new AppError('Tenancy not found', 404);
    }

    const tenancy = tenancyRows[0];

    const [propRows] = await connection.execute(
      'SELECT id, landlord_id FROM properties WHERE id = ? LIMIT 1',
      [tenancy.property_id]
    );

    if (propRows.length === 0 || Number(propRows[0].landlord_id) !== Number(userId)) {
      throw new AppError('Only the property landlord can terminate this tenancy', 403);
    }

    if (tenancy.status !== 'active') {
      throw new AppError(`Tenancy is already ${tenancy.status}`, 400);
    }

    const rawEndDate = req.body?.end_date ?? req.body?.endDate;
    const endDate = rawEndDate
      ? String(rawEndDate).trim()
      : new Date().toISOString().slice(0, 10);

    if (!isValidDate(endDate)) {
      throw new AppError('end_date must be in YYYY-MM-DD format', 400);
    }

    const nextStatus = req.body?.status === 'ended' ? 'ended' : 'terminated';

    await connection.execute(
      'UPDATE tenancies SET status = ?, end_date = ? WHERE id = ?',
      [nextStatus, endDate, tenancyId]
    );

    const [otherActive] = await connection.execute(
      "SELECT id FROM tenancies WHERE unit_id = ? AND status = 'active' LIMIT 1",
      [tenancy.unit_id]
    );

    if (otherActive.length === 0) {
      await connection.execute(
        "UPDATE units SET occupancy_status = 'vacant' WHERE id = ?",
        [tenancy.unit_id]
      );
    }

    await connection.commit();

    const [[updated]] = await connection.execute(
      'SELECT * FROM tenancies WHERE id = ? LIMIT 1',
      [tenancyId]
    );

    return successResponse(res, 'Tenancy terminated successfully', {
      tenancy: updated,
    });
  } catch (error) {
    await connection.rollback();
    return next(error);
  } finally {
    connection.release();
  }
}

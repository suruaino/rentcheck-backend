import crypto from 'crypto';
import pool from '../config/db.js';

const sendEnvelope = (res, statusCode, success, message, data = null, meta = null) => {
  return res.status(statusCode).json({
    success,
    message,
    data,
    meta,
  });
};

const toMoney = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Number(num.toFixed(2));
};

const generateRef = (prefix) => {
  const randomPart = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${Date.now()}-${randomPart}`;
};

const signReceiptPayload = (payloadObj) => {
  const secret = process.env.RECEIPT_SIGNING_SECRET || process.env.JWT_SECRET || 'rentcheck_dev_secret';
  return crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify(payloadObj))
    .digest('hex');
};

async function resolveTenancy(conn, { tenancyId, tenantId, propertyId, unitId }) {
  if (tenancyId) {
    const [rows] = await conn.query(
      `SELECT id, agreement_ref, tenant_id, property_id, unit_id, rent_amount, service_charge, caution_deposit, status
       FROM tenancies
       WHERE id = ?
       LIMIT 1`,
      [tenancyId]
    );
    return rows[0] || null;
  }

  const conditions = [`status = 'active'`];
  const params = [];

  if (tenantId) {
    conditions.push('tenant_id = ?');
    params.push(tenantId);
  }
  if (propertyId) {
    conditions.push('property_id = ?');
    params.push(propertyId);
  }
  if (unitId) {
    conditions.push('unit_id = ?');
    params.push(unitId);
  }

  const [rows] = await conn.query(
    `SELECT id, agreement_ref, tenant_id, property_id, unit_id, rent_amount, service_charge, caution_deposit, status
     FROM tenancies
     WHERE ${conditions.join(' AND ')}
     ORDER BY id DESC
     LIMIT 1`,
    params
  );
  return rows[0] || null;
}

async function applyPaymentToSchedules(conn, tenancyId, category, paymentAmount) {
  let remaining = Number(paymentAmount);
  if (remaining <= 0) return null;

  const scheduleCategoryMap = {
    rent: 'rent',
    service_charge: 'service_charge',
    caution_deposit: 'caution_deposit',
    q4_levy: 'rent',
  };
  const targetType = scheduleCategoryMap[category] || 'rent';

  const [schedules] = await conn.query(
    `SELECT id, total_due, amount_paid, status
     FROM rent_schedules
     WHERE tenancy_id = ? AND item_type = ? AND status IN ('pending', 'partial', 'overdue')
     ORDER BY due_date ASC, id ASC`,
    [tenancyId, targetType]
  );

  let firstScheduleId = null;

  for (const sched of schedules) {
    if (remaining <= 0) break;
    const due = Number(sched.total_due);
    const paid = Number(sched.amount_paid);
    const outstanding = Math.max(0, Number((due - paid).toFixed(2)));
    if (outstanding <= 0) continue;

    if (!firstScheduleId) firstScheduleId = sched.id;

    const applied = Math.min(remaining, outstanding);
    const nextPaid = Number((paid + applied).toFixed(2));
    remaining = Number((remaining - applied).toFixed(2));
    const nextStatus = nextPaid >= due ? 'paid' : 'partial';

    await conn.query(
      `UPDATE rent_schedules
       SET amount_paid = ?, status = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [nextPaid, nextStatus, sched.id]
    );
  }

  return firstScheduleId;
}

async function issueReceiptForPayment(conn, paymentRow) {
  const [existing] = await conn.query(
    `SELECT id, payment_id, receipt_number, signature_hash, qr_payload, issued_at
     FROM receipts
     WHERE payment_id = ?
     LIMIT 1`,
    [paymentRow.id]
  );

  if (existing.length > 0) {
    return existing[0];
  }

  const receiptNumber = paymentRow.receipt_ref || generateRef('RC');
  const qrPayloadObj = {
    receiptNumber,
    transactionRef: paymentRow.transaction_ref,
    paymentId: paymentRow.id,
    tenancyId: paymentRow.tenancy_id,
    tenantId: paymentRow.tenant_id,
    amount: Number(paymentRow.amount).toFixed(2),
    currency: 'NGN',
    status: 'VERIFIED',
    issuedAt: new Date().toISOString(),
  };

  const qrPayload = JSON.stringify(qrPayloadObj);
  const signatureHash = signReceiptPayload(qrPayloadObj);

  await conn.query(
    `UPDATE payments
     SET receipt_ref = ?
     WHERE id = ?`,
    [receiptNumber, paymentRow.id]
  );

  const [result] = await conn.query(
    `INSERT INTO receipts (payment_id, receipt_number, signature_hash, qr_payload, issued_at)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP())`,
    [paymentRow.id, receiptNumber, signatureHash, qrPayload]
  );

  const [created] = await conn.query(
    `SELECT id, payment_id, receipt_number, signature_hash, qr_payload, issued_at
     FROM receipts
     WHERE id = ?`,
    [result.insertId]
  );

  return created[0];
}

// 1. Settlement Accounts (NUBAN)
export const listSettlementAccounts = async (req, res) => {
  try {
    const userId = req.user.id;
    const role = (req.user.role || '').toLowerCase();

    let rows;
    if (role === 'landlord' || role === 'admin') {
      const targetLandlordId = role === 'admin' && req.query.landlord_id ? req.query.landlord_id : userId;
      [rows] = await pool.query(
        `SELECT id, landlord_id, bank_name, account_number, account_name, is_primary, status, created_at, updated_at
         FROM settlement_accounts
         WHERE landlord_id = ?
         ORDER BY is_primary DESC, id DESC`,
        [targetLandlordId]
      );
    } else if (role === 'caretaker') {
      [rows] = await pool.query(
        `SELECT DISTINCT sa.id, sa.landlord_id, sa.bank_name, sa.account_number, sa.account_name, sa.is_primary, sa.status, sa.created_at, sa.updated_at
         FROM settlement_accounts sa
         INNER JOIN properties p ON p.landlord_id = sa.landlord_id
         INNER JOIN property_caretakers pc ON pc.property_id = p.id
         WHERE pc.caretaker_id = ? AND pc.status = 'active' AND sa.status = 'active'
         ORDER BY sa.is_primary DESC, sa.id DESC`,
        [userId]
      );
    } else {
      [rows] = await pool.query(
        `SELECT DISTINCT sa.id, sa.landlord_id, sa.bank_name, sa.account_number, sa.account_name, sa.is_primary, sa.status, sa.created_at, sa.updated_at
         FROM settlement_accounts sa
         INNER JOIN properties p ON p.landlord_id = sa.landlord_id
         INNER JOIN tenancies t ON t.property_id = p.id
         WHERE t.tenant_id = ? AND t.status = 'active' AND sa.status = 'active'
         ORDER BY sa.is_primary DESC, sa.id DESC`,
        [userId]
      );
    }

    return sendEnvelope(res, 200, true, 'Settlement accounts retrieved successfully', {
      settlementAccounts: rows,
    });
  } catch (error) {
    console.error('listSettlementAccounts error:', error);
    return sendEnvelope(res, 500, false, 'Failed to retrieve settlement accounts');
  }
};

export const createSettlementAccount = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const landlordId = req.user.id;
    const bankName = (req.body.bank_name || req.body.bankName || '').trim();
    const accountNumber = String(req.body.account_number || req.body.accountNumber || '').trim();
    const accountName = (req.body.account_name || req.body.accountName || '').trim();
    const isPrimary = Boolean(req.body.is_primary ?? req.body.isPrimary ?? false);
    const status = (req.body.status || 'active').toLowerCase();

    if (!bankName || !accountNumber || !accountName) {
      return sendEnvelope(res, 400, false, 'bank_name, account_number, and account_name are required');
    }

    if (!/^\d{10}$/.test(accountNumber)) {
      return sendEnvelope(res, 400, false, 'account_number (NUBAN) must be a valid 10-digit number');
    }

    if (!['active', 'inactive'].includes(status)) {
      return sendEnvelope(res, 400, false, 'status must be active or inactive');
    }

    await conn.beginTransaction();

    if (isPrimary) {
      await conn.query(
        `UPDATE settlement_accounts SET is_primary = 0 WHERE landlord_id = ?`,
        [landlordId]
      );
    }

    const [result] = await conn.query(
      `INSERT INTO settlement_accounts (landlord_id, bank_name, account_number, account_name, is_primary, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [landlordId, bankName, accountNumber, accountName, isPrimary ? 1 : 0, status]
    );

    await conn.commit();

    const [created] = await conn.query(
      `SELECT id, landlord_id, bank_name, account_number, account_name, is_primary, status, created_at, updated_at
       FROM settlement_accounts WHERE id = ?`,
      [result.insertId]
    );

    return sendEnvelope(res, 201, true, 'Settlement account created successfully', {
      settlementAccount: created[0],
    });
  } catch (error) {
    await conn.rollback();
    console.error('createSettlementAccount error:', error);
    return sendEnvelope(res, 500, false, 'Failed to create settlement account');
  } finally {
    conn.release();
  }
};

export const updateSettlementAccount = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const accountId = req.params.id || req.body.id;
    if (!accountId) {
      return sendEnvelope(res, 400, false, 'Settlement account id is required');
    }

    const [existingRows] = await conn.query(
      `SELECT id, landlord_id, bank_name, account_number, account_name, is_primary, status
       FROM settlement_accounts WHERE id = ? LIMIT 1`,
      [accountId]
    );

    if (existingRows.length === 0) {
      return sendEnvelope(res, 404, false, 'Settlement account not found');
    }

    const existing = existingRows[0];
    if (String(existing.landlord_id) !== String(req.user.id) && (req.user.role || '').toLowerCase() !== 'admin') {
      return sendEnvelope(res, 403, false, 'You do not own this settlement account');
    }

    const bankName = req.body.bank_name ?? req.body.bankName ?? existing.bank_name;
    const accountNumber = req.body.account_number ?? req.body.accountNumber ?? existing.account_number;
    const accountName = req.body.account_name ?? req.body.accountName ?? existing.account_name;
    const status = (req.body.status ?? existing.status).toLowerCase();
    const isPrimary =
      req.body.is_primary !== undefined || req.body.isPrimary !== undefined
        ? Boolean(req.body.is_primary ?? req.body.isPrimary)
        : Boolean(existing.is_primary);

    if (!/^\d{10}$/.test(String(accountNumber).trim())) {
      return sendEnvelope(res, 400, false, 'account_number (NUBAN) must be a valid 10-digit number');
    }

    if (!['active', 'inactive'].includes(status)) {
      return sendEnvelope(res, 400, false, 'status must be active or inactive');
    }

    await conn.beginTransaction();

    if (isPrimary) {
      await conn.query(
        `UPDATE settlement_accounts SET is_primary = 0 WHERE landlord_id = ?`,
        [existing.landlord_id]
      );
    }

    await conn.query(
      `UPDATE settlement_accounts
       SET bank_name = ?, account_number = ?, account_name = ?, is_primary = ?, status = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [String(bankName).trim(), String(accountNumber).trim(), String(accountName).trim(), isPrimary ? 1 : 0, status, accountId]
    );

    await conn.commit();

    const [updated] = await conn.query(
      `SELECT id, landlord_id, bank_name, account_number, account_name, is_primary, status, created_at, updated_at
       FROM settlement_accounts WHERE id = ?`,
      [accountId]
    );

    return sendEnvelope(res, 200, true, 'Settlement account updated successfully', {
      settlementAccount: updated[0],
    });
  } catch (error) {
    await conn.rollback();
    console.error('updateSettlementAccount error:', error);
    return sendEnvelope(res, 500, false, 'Failed to update settlement account');
  } finally {
    conn.release();
  }
};

// 2. Record Manual / Cash / Transfer Payment (Landlord or Permitted Caretaker)
export const recordPayment = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const actorId = req.user.id;
    const role = (req.user.role || '').toLowerCase();

    if (!['landlord', 'caretaker', 'admin'].includes(role)) {
      return sendEnvelope(res, 403, false, 'Only landlords or authorized caretakers can record payments');
    }

    const amount = toMoney(req.body.amount);
    if (!amount || amount <= 0) {
      return sendEnvelope(res, 400, false, 'A valid positive amount is required');
    }

    const channel = (req.body.channel || 'cash').toLowerCase();
    const allowedChannels = ['cash', 'bank_transfer', 'pos'];
    if (!allowedChannels.includes(channel)) {
      return sendEnvelope(res, 400, false, `channel must be one of: ${allowedChannels.join(', ')}`);
    }

    const category = (req.body.category || 'rent').toLowerCase();
    const allowedCategories = ['rent', 'service_charge', 'q4_levy', 'caution_deposit'];
    if (!allowedCategories.includes(category)) {
      return sendEnvelope(res, 400, false, `category must be one of: ${allowedCategories.join(', ')}`);
    }

    const tenancy = await resolveTenancy(conn, {
      tenancyId: req.body.tenancy_id || req.body.tenancyId,
      tenantId: req.body.tenant_id || req.body.tenantId,
      propertyId: req.body.property_id || req.body.propertyId,
      unitId: req.body.unit_id || req.body.unitId,
    });

    if (!tenancy) {
      return sendEnvelope(res, 404, false, 'Active tenancy not found for the specified tenant/property/unit');
    }

    if (role === 'caretaker') {
      const [pcRows] = await conn.query(
        `SELECT id, status, can_record_cash_payments
         FROM property_caretakers
         WHERE property_id = ? AND caretaker_id = ? AND status = 'active'
         LIMIT 1`,
        [tenancy.property_id, actorId]
      );

      if (pcRows.length === 0) {
        return sendEnvelope(res, 403, false, 'Caretaker is not assigned to this property');
      }

      if (channel === 'cash' && !pcRows[0].can_record_cash_payments) {
        return sendEnvelope(res, 403, false, 'Caretaker does not have permission to record cash payments');
      }
    }

    if (role === 'landlord') {
      const [propRows] = await conn.query(
        `SELECT id FROM properties WHERE id = ? AND landlord_id = ? LIMIT 1`,
        [tenancy.property_id, actorId]
      );
      if (propRows.length === 0) {
        return sendEnvelope(res, 403, false, 'Landlord does not own this property');
      }
    }

    const paymentDate = req.body.payment_date || req.body.paymentDate || new Date().toISOString().slice(0, 10);
    const transactionRef = (req.body.transaction_ref || req.body.transactionRef || generateRef('TXN')).trim();
    const initialStatus = role === 'caretaker' ? 'PENDING_VERIFICATION' : (req.body.status || 'VERIFIED');

    await conn.beginTransaction();

    let scheduleId = req.body.rent_schedule_id || req.body.rentScheduleId || null;
    if (initialStatus === 'VERIFIED') {
      const appliedScheduleId = await applyPaymentToSchedules(conn, tenancy.id, category, amount);
      if (appliedScheduleId) scheduleId = appliedScheduleId;
    }

    const [ins] = await conn.query(
      `INSERT INTO payments (
        tenancy_id, rent_schedule_id, property_id, unit_id, tenant_id,
        recorded_by, verified_by, receipt_ref, transaction_ref,
        channel, category, amount, payment_date, status, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tenancy.id,
        scheduleId,
        tenancy.property_id,
        tenancy.unit_id,
        tenancy.tenant_id,
        actorId,
        initialStatus === 'VERIFIED' ? actorId : null,
        transactionRef,
        channel,
        category,
        amount.toFixed(2),
        paymentDate,
        initialStatus,
        initialStatus === 'VERIFIED' ? new Date() : null,
      ]
    );

    const [paymentRows] = await conn.query(`SELECT * FROM payments WHERE id = ?`, [ins.insertId]);
    let receipt = null;

    if (initialStatus === 'VERIFIED') {
      receipt = await issueReceiptForPayment(conn, paymentRows[0]);
    }

    await conn.commit();

    const [finalPayment] = await conn.query(`SELECT * FROM payments WHERE id = ?`, [ins.insertId]);

    return sendEnvelope(res, 201, true, 'Payment recorded successfully', {
      payment: finalPayment[0],
      receipt,
    });
  } catch (error) {
    await conn.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      return sendEnvelope(res, 400, false, 'Duplicate transaction_ref');
    }
    console.error('recordPayment error:', error);
    return sendEnvelope(res, 500, false, 'Failed to record payment');
  } finally {
    conn.release();
  }
};

// 3. Initiate Mobile Checkout (Tenant)
export const initiateCheckout = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const tenantId = req.user.id;
    const amount = toMoney(req.body.amount);
    if (!amount || amount <= 0) {
      return sendEnvelope(res, 400, false, 'A valid positive amount is required');
    }

    const tenancy = await resolveTenancy(conn, {
      tenancyId: req.body.tenancy_id || req.body.tenancyId,
      tenantId,
    });

    if (!tenancy) {
      return sendEnvelope(res, 404, false, 'Active tenancy not found for current tenant');
    }

    const category = (req.body.category || 'rent').toLowerCase();
    const channelInput = (req.body.channel || 'paystack_transfer').toLowerCase();
    const channel = channelInput === 'card' || channelInput === 'paystack_card' ? 'paystack_card' : 'paystack_transfer';
    const transactionRef = generateRef('PSK');
    const paymentDate = new Date().toISOString().slice(0, 10);

    const [settlementRows] = await conn.query(
      `SELECT sa.id, sa.bank_name, sa.account_number, sa.account_name
       FROM settlement_accounts sa
       INNER JOIN properties p ON p.landlord_id = sa.landlord_id
       WHERE p.id = ? AND sa.status = 'active'
       ORDER BY sa.is_primary DESC, sa.id ASC
       LIMIT 1`,
      [tenancy.property_id]
    );

    const [ins] = await conn.query(
      `INSERT INTO payments (
        tenancy_id, rent_schedule_id, property_id, unit_id, tenant_id,
        recorded_by, verified_by, receipt_ref, transaction_ref,
        channel, category, amount, payment_date, status
      ) VALUES (?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, 'PENDING_VERIFICATION')`,
      [
        tenancy.id,
        tenancy.property_id,
        tenancy.unit_id,
        tenantId,
        tenantId,
        transactionRef,
        channel,
        category,
        amount.toFixed(2),
        paymentDate,
      ]
    );

    const [paymentRows] = await conn.query(`SELECT * FROM payments WHERE id = ?`, [ins.insertId]);

    return sendEnvelope(res, 201, true, 'Checkout initiated successfully', {
      payment: paymentRows[0],
      checkout: {
        provider: 'paystack',
        reference: transactionRef,
        amount: amount.toFixed(2),
        currency: 'NGN',
        channel,
        settlementAccount: settlementRows[0] || null,
      },
    });
  } catch (error) {
    console.error('initiateCheckout error:', error);
    return sendEnvelope(res, 500, false, 'Failed to initiate checkout');
  } finally {
    conn.release();
  }
};

// 4. Verify Checkout (Tenant / System / Landlord)
export const verifyCheckout = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const reference = (req.body.reference || req.body.transaction_ref || req.body.transactionRef || '').trim();
    if (!reference) {
      return sendEnvelope(res, 400, false, 'reference is required');
    }

    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT * FROM payments WHERE transaction_ref = ? LIMIT 1 FOR UPDATE`,
      [reference]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return sendEnvelope(res, 404, false, 'Payment transaction not found');
    }

    const payment = rows[0];
    if (String(payment.tenant_id) !== String(req.user.id) && !['landlord', 'admin'].includes((req.user.role || '').toLowerCase())) {
      await conn.rollback();
      return sendEnvelope(res, 403, false, 'Not authorized to verify this checkout');
    }

    let scheduleId = payment.rent_schedule_id;
    if (payment.status !== 'VERIFIED') {
      const appliedScheduleId = await applyPaymentToSchedules(conn, payment.tenancy_id, payment.category, payment.amount);
      if (appliedScheduleId) scheduleId = appliedScheduleId;

      await conn.query(
        `UPDATE payments
         SET status = 'VERIFIED',
             rent_schedule_id = ?,
             verified_by = ?,
             verified_at = UTC_TIMESTAMP(),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [scheduleId, req.user.id, payment.id]
      );
    }

    const [refreshedRows] = await conn.query(`SELECT * FROM payments WHERE id = ?`, [payment.id]);
    const receipt = await issueReceiptForPayment(conn, refreshedRows[0]);

    await conn.commit();

    const [finalPayment] = await conn.query(`SELECT * FROM payments WHERE id = ?`, [payment.id]);

    return sendEnvelope(res, 200, true, 'Checkout verified and receipt issued', {
      payment: finalPayment[0],
      receipt,
    });
  } catch (error) {
    await conn.rollback();
    console.error('verifyCheckout error:', error);
    return sendEnvelope(res, 500, false, 'Failed to verify checkout');
  } finally {
    conn.release();
  }
};

// 5. Landlord Verify / Reject Payment (PATCH /api/payments/:id/verify)
export const verifyPaymentById = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const paymentId = req.params.id;
    const action = (req.body.action || req.body.status || 'approve').toLowerCase();
    const isReject = ['reject', 'rejected'].includes(action);
    const rejectionReason = (req.body.rejection_reason || req.body.rejectionReason || req.body.reason || '').trim();

    if (isReject && !rejectionReason) {
      return sendEnvelope(res, 400, false, 'rejection_reason is required when rejecting a payment');
    }

    await conn.beginTransaction();

    const [rows] = await conn.query(`SELECT * FROM payments WHERE id = ? LIMIT 1 FOR UPDATE`, [paymentId]);
    if (rows.length === 0) {
      await conn.rollback();
      return sendEnvelope(res, 404, false, 'Payment not found');
    }

    const payment = rows[0];
    const [propRows] = await conn.query(
      `SELECT id FROM properties WHERE id = ? AND landlord_id = ? LIMIT 1`,
      [payment.property_id, req.user.id]
    );

    if (propRows.length === 0 && (req.user.role || '').toLowerCase() !== 'admin') {
      await conn.rollback();
      return sendEnvelope(res, 403, false, 'Not authorized to verify payments for this property');
    }

    if (isReject) {
      await conn.query(
        `UPDATE payments
         SET status = 'REJECTED',
             rejection_reason = ?,
             verified_by = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [rejectionReason, req.user.id, payment.id]
      );

      await conn.commit();

      const [rejectedPayment] = await conn.query(`SELECT * FROM payments WHERE id = ?`, [payment.id]);
      return sendEnvelope(res, 200, true, 'Payment rejected', {
        payment: rejectedPayment[0],
        receipt: null,
      });
    }

    const appliedScheduleId = await applyPaymentToSchedules(conn, payment.tenancy_id, payment.category, payment.amount);
    const scheduleId = appliedScheduleId || payment.rent_schedule_id;

    await conn.query(
      `UPDATE payments
       SET status = 'VERIFIED',
           rent_schedule_id = ?,
           rejection_reason = NULL,
           verified_by = ?,
           verified_at = UTC_TIMESTAMP(),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [scheduleId, req.user.id, payment.id]
    );

    const [verifiedRows] = await conn.query(`SELECT * FROM payments WHERE id = ?`, [payment.id]);
    const receipt = await issueReceiptForPayment(conn, verifiedRows[0]);

    await conn.commit();

    const [finalPayment] = await conn.query(`SELECT * FROM payments WHERE id = ?`, [payment.id]);

    return sendEnvelope(res, 200, true, 'Payment verified and receipt issued', {
      payment: finalPayment[0],
      receipt,
    });
  } catch (error) {
    await conn.rollback();
    console.error('verifyPaymentById error:', error);
    return sendEnvelope(res, 500, false, 'Failed to verify payment');
  } finally {
    conn.release();
  }
};

// 6. List Payments Ledger (GET /api/payments)
export const listPayments = async (req, res) => {
  try {
    const userId = req.user.id;
    const role = (req.user.role || '').toLowerCase();
    const { status, category, property_id, tenancy_id } = req.query;

    const conditions = [];
    const params = [];

    if (role === 'tenant') {
      conditions.push('p.tenant_id = ?');
      params.push(userId);
    } else if (role === 'caretaker') {
      conditions.push(
        `p.property_id IN (SELECT property_id FROM property_caretakers WHERE caretaker_id = ? AND status = 'active')`
      );
      params.push(userId);
    } else if (role === 'landlord') {
      conditions.push(`pr.landlord_id = ?`);
      params.push(userId);
    }

    if (status) {
      conditions.push('p.status = ?');
      params.push(String(status).toUpperCase());
    }
    if (category) {
      conditions.push('p.category = ?');
      params.push(String(category).toLowerCase());
    }
    if (property_id) {
      conditions.push('p.property_id = ?');
      params.push(property_id);
    }
    if (tenancy_id) {
      conditions.push('p.tenancy_id = ?');
      params.push(tenancy_id);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows] = await pool.query(
      `SELECT
         p.*,
         pr.name AS property_name,
         u.unit_number,
         CONCAT(tu.first_name, ' ', tu.last_name) AS tenant_name,
         r.id AS receipt_id,
         r.receipt_number,
         r.signature_hash,
         r.qr_payload,
         r.issued_at AS receipt_issued_at
       FROM payments p
       INNER JOIN properties pr ON pr.id = p.property_id
       INNER JOIN units u ON u.id = p.unit_id
       INNER JOIN users tu ON tu.id = p.tenant_id
       LEFT JOIN receipts r ON r.payment_id = p.id
       ${whereClause}
       ORDER BY p.created_at DESC, p.id DESC`,
      params
    );

    return sendEnvelope(res, 200, true, 'Payments retrieved successfully', {
      payments: rows,
    }, {
      count: rows.length,
    });
  } catch (error) {
    console.error('listPayments error:', error);
    return sendEnvelope(res, 500, false, 'Failed to retrieve payments');
  }
};

// 7. Get Receipt by ID or Receipt Number (GET /api/receipts/:id)
export const getReceiptById = async (req, res) => {
  try {
    const idOrRef = req.params.id;
    const isNumeric = /^\d+$/.test(String(idOrRef));

    const [rows] = await pool.query(
      `SELECT
         r.id,
         r.payment_id,
         r.receipt_number,
         r.signature_hash,
         r.qr_payload,
         r.issued_at,
         p.transaction_ref,
         p.channel,
         p.category,
         p.amount,
         p.payment_date,
         p.status AS payment_status,
         p.tenant_id,
         p.property_id,
         p.unit_id,
         pr.landlord_id,
         pr.name AS property_name,
         u.unit_number,
         CONCAT(tu.first_name, ' ', tu.last_name) AS tenant_name,
         tu.email AS tenant_email
       FROM receipts r
       INNER JOIN payments p ON p.id = r.payment_id
       INNER JOIN properties pr ON pr.id = p.property_id
       INNER JOIN units u ON u.id = p.unit_id
       INNER JOIN users tu ON tu.id = p.tenant_id
       WHERE ${isNumeric ? 'r.id = ?' : 'r.receipt_number = ?'}
       LIMIT 1`,
      [idOrRef]
    );

    if (rows.length === 0) {
      return sendEnvelope(res, 404, false, 'Receipt not found');
    }

    const receipt = rows[0];
    const role = (req.user.role || '').toLowerCase();
    const isOwnerTenant = String(receipt.tenant_id) === String(req.user.id);
    const isOwnerLandlord = String(receipt.landlord_id) === String(req.user.id);

    if (!isOwnerTenant && !isOwnerLandlord && role !== 'admin') {
      return sendEnvelope(res, 403, false, 'Not authorized to view this receipt');
    }

    return sendEnvelope(res, 200, true, 'Receipt retrieved successfully', {
      receipt,
    });
  } catch (error) {
    console.error('getReceiptById error:', error);
    return sendEnvelope(res, 500, false, 'Failed to retrieve receipt');
  }
};

// 8. Dashboard Summary (GET /api/dashboard/summary)
export const getDashboardSummary = async (req, res) => {
  try {
    const userId = req.user.id;
    const role = (req.user.role || '').toLowerCase();

    if (role === 'tenant') {
      const [tenancyRows] = await pool.query(
        `SELECT t.id, t.agreement_ref, t.rent_amount, t.service_charge, t.caution_deposit, t.start_date, t.end_date, t.status,
                p.name AS property_name, u.unit_number
         FROM tenancies t
         INNER JOIN properties p ON p.id = t.property_id
         INNER JOIN units u ON u.id = t.unit_id
         WHERE t.tenant_id = ? AND t.status = 'active'
         ORDER BY t.id DESC LIMIT 1`,
        [userId]
      );

      const [paidRows] = await pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS total_paid
         FROM payments
         WHERE tenant_id = ? AND status = 'VERIFIED'`,
        [userId]
      );

      const [pendingRows] = await pool.query(
        `SELECT COUNT(*) AS pending_count, COALESCE(SUM(amount), 0) AS pending_amount
         FROM payments
         WHERE tenant_id = ? AND status = 'PENDING_VERIFICATION'`,
        [userId]
      );

      return sendEnvelope(res, 200, true, 'Tenant dashboard summary retrieved', {
        role: 'tenant',
        activeTenancy: tenancyRows[0] || null,
        totalPaid: Number(paidRows[0].total_paid).toFixed(2),
        pendingVerificationCount: Number(pendingRows[0].pending_count),
        pendingVerificationAmount: Number(pendingRows[0].pending_amount).toFixed(2),
      });
    }

    if (role === 'caretaker') {
      const [propRows] = await pool.query(
        `SELECT COUNT(*) AS assigned_properties
         FROM property_caretakers
         WHERE caretaker_id = ? AND status = 'active'`,
        [userId]
      );

      const [pendingRows] = await pool.query(
        `SELECT COUNT(*) AS pending_verifications, COALESCE(SUM(p.amount), 0) AS pending_amount
         FROM payments p
         INNER JOIN property_caretakers pc ON pc.property_id = p.property_id
         WHERE pc.caretaker_id = ? AND pc.status = 'active' AND p.status = 'PENDING_VERIFICATION'`,
        [userId]
      );

      return sendEnvelope(res, 200, true, 'Caretaker dashboard summary retrieved', {
        role: 'caretaker',
        assignedProperties: Number(propRows[0].assigned_properties),
        pendingVerifications: Number(pendingRows[0].pending_verifications),
        pendingAmount: Number(pendingRows[0].pending_amount).toFixed(2),
      });
    }

    const landlordFilter = role === 'admin' && req.query.landlord_id ? req.query.landlord_id : userId;

    const [unitStats] = await pool.query(
      `SELECT
         COUNT(DISTINCT p.id) AS total_properties,
         COUNT(u.id) AS total_units,
         SUM(CASE WHEN u.occupancy_status = 'occupied' THEN 1 ELSE 0 END) AS occupied_units,
         SUM(CASE WHEN u.occupancy_status = 'vacant' THEN 1 ELSE 0 END) AS vacant_units,
         COALESCE(SUM(CASE WHEN u.occupancy_status = 'occupied' THEN u.rent_amount ELSE 0 END), 0) AS annual_rent_roll
       FROM properties p
       LEFT JOIN units u ON u.property_id = p.id
       WHERE p.landlord_id = ?`,
      [landlordFilter]
    );

    const [paymentStats] = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN pay.status = 'VERIFIED' THEN pay.amount ELSE 0 END), 0) AS total_collected,
         SUM(CASE WHEN pay.status = 'PENDING_VERIFICATION' THEN 1 ELSE 0 END) AS pending_verifications,
         COALESCE(SUM(CASE WHEN pay.status = 'PENDING_VERIFICATION' THEN pay.amount ELSE 0 END), 0) AS pending_amount
       FROM payments pay
       INNER JOIN properties p ON p.id = pay.property_id
       WHERE p.landlord_id = ?`,
      [landlordFilter]
    );

    const stats = unitStats[0];
    const totalUnits = Number(stats.total_units || 0);
    const occupiedUnits = Number(stats.occupied_units || 0);
    const occupancyRate = totalUnits > 0 ? Number(((occupiedUnits / totalUnits) * 100).toFixed(2)) : 0;

    return sendEnvelope(res, 200, true, 'Dashboard summary retrieved successfully', {
      role: 'landlord',
      totalProperties: Number(stats.total_properties || 0),
      totalUnits,
      occupiedUnits,
      vacantUnits: Number(stats.vacant_units || 0),
      occupancyRate,
      annualRentRoll: Number(stats.annual_rent_roll || 0).toFixed(2),
      totalCollected: Number(paymentStats[0].total_collected || 0).toFixed(2),
      pendingVerifications: Number(paymentStats[0].pending_verifications || 0),
      pendingAmount: Number(paymentStats[0].pending_amount || 0).toFixed(2),
    });
  } catch (error) {
    console.error('getDashboardSummary error:', error);
    return sendEnvelope(res, 500, false, 'Failed to load dashboard summary');
  }
};

// 9. Dashboard Analytics (GET /api/dashboard/analytics)
export const getDashboardAnalytics = async (req, res) => {
  try {
    const userId = req.user.id;
    const role = (req.user.role || '').toLowerCase();
    const landlordFilter = role === 'admin' && req.query.landlord_id ? req.query.landlord_id : userId;

    const [monthlyRows] = await pool.query(
      `SELECT
         DATE_FORMAT(pay.payment_date, '%Y-%m') AS month,
         COALESCE(SUM(CASE WHEN pay.status = 'VERIFIED' THEN pay.amount ELSE 0 END), 0) AS collected,
         COALESCE(SUM(CASE WHEN pay.status = 'PENDING_VERIFICATION' THEN pay.amount ELSE 0 END), 0) AS pending,
         COUNT(*) AS transaction_count
       FROM payments pay
       INNER JOIN properties p ON p.id = pay.property_id
       WHERE p.landlord_id = ?
       GROUP BY DATE_FORMAT(pay.payment_date, '%Y-%m')
       ORDER BY month ASC`,
      [landlordFilter]
    );

    const [categoryRows] = await pool.query(
      `SELECT
         pay.category,
         COALESCE(SUM(CASE WHEN pay.status = 'VERIFIED' THEN pay.amount ELSE 0 END), 0) AS verified_amount,
         COUNT(*) AS count
       FROM payments pay
       INNER JOIN properties p ON p.id = pay.property_id
       WHERE p.landlord_id = ?
       GROUP BY pay.category`,
      [landlordFilter]
    );

    return sendEnvelope(res, 200, true, 'Dashboard analytics retrieved successfully', {
      monthlyCollections: monthlyRows.map((r) => ({
        month: r.month,
        collected: Number(r.collected).toFixed(2),
        pending: Number(r.pending).toFixed(2),
        transactionCount: Number(r.transaction_count),
      })),
      byCategory: categoryRows.map((r) => ({
        category: r.category,
        verifiedAmount: Number(r.verified_amount).toFixed(2),
        count: Number(r.count),
      })),
    });
  } catch (error) {
    console.error('getDashboardAnalytics error:', error);
    return sendEnvelope(res, 500, false, 'Failed to load dashboard analytics');
  }
};
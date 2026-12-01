// Stage 5: property notices (flat /api/notices routes).
//
// A notice is published once and fanned out into notifications rows -
// one per targeted tenant - inside the SAME transaction as the notice
// insert, so a notice can never exist without its fan-out (or vice
// versa). Emails go out AFTER commit, best effort.
//
// Delivery (notifications.delivered_at), reading (notifications.read_at)
// and the active acknowledgement (notice_acknowledgements) are tracked
// SEPARATELY - all three timestamps are independent.

import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { successResponse } from '../utils/response.js';
import { parseJsonColumn } from '../utils/parseJson.js';
import { notifyUser, sendEmailToUser } from '../services/notificationService.js';
import { noticePublishedEmail } from '../services/emailTemplates.js';

const CATEGORIES = ['general', 'maintenance', 'rent', 'safety', 'event', 'other'];
const TARGET_TYPES = ['all_tenants', 'specific_tenants', 'specific_units'];

function getUserId(req) {
  return req.user?.id ?? req.user?.userId;
}

function isValidDateString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function parseIdList(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AppError(`${field} must be a non-empty array of ids`, 400);
  }
  const ids = value.map((raw) => Number(raw));
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new AppError(`${field} must contain valid positive ids`, 400);
  }
  return [...new Set(ids)];
}

function mapNoticeRow(row, extra = {}) {
  return {
    id: Number(row.id),
    propertyId: Number(row.property_id),
    createdBy: Number(row.created_by),
    title: row.title,
    message: row.message,
    category: row.category,
    effectiveDate: row.effective_date,
    attachmentUrl: row.attachment_url,
    paymentLinkUrl: row.payment_link_url,
    targetType: row.target_type,
    targetTenants: parseJsonColumn(row.target_tenants, null),
    targetUnits: parseJsonColumn(row.target_units, null),
    requiresAcknowledgement: Boolean(row.requires_acknowledgement),
    createdAt: row.created_at,
    ...extra,
  };
}

// Resolves the notice's target audience to a distinct list of user ids
// (tenants with an ACTIVE tenancy at the property, filtered by targeting).
async function resolveTargetUserIds(notice) {
  if (notice.target_type === 'specific_tenants') {
    const ids = parseJsonColumn(notice.target_tenants, []);
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const [rows] = await pool.execute(
      `SELECT DISTINCT tenant_id
       FROM tenancies
       WHERE property_id = ? AND status = 'active' AND tenant_id IN (${placeholders})`,
      [notice.property_id, ...ids],
    );
    return rows.map((row) => Number(row.tenant_id));
  }

  if (notice.target_type === 'specific_units') {
    const ids = parseJsonColumn(notice.target_units, []);
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const [rows] = await pool.execute(
      `SELECT DISTINCT tenant_id
       FROM tenancies
       WHERE property_id = ? AND status = 'active' AND unit_id IN (${placeholders})`,
      [notice.property_id, ...ids],
    );
    return rows.map((row) => Number(row.tenant_id));
  }

  const [rows] = await pool.execute(
    `SELECT DISTINCT tenant_id
     FROM tenancies
     WHERE property_id = ? AND status = 'active'`,
    [notice.property_id],
  );
  return rows.map((row) => Number(row.tenant_id));
}

// ── Landlord: publish a notice (fans out to targeted tenants) ──────────

export async function publishNotice(req, res, next) {
  try {
    const userId = getUserId(req);
    const propertyId = Number(req.params.propertyId ?? req.body.propertyId);
    const { title, message, category = 'general', targetType = 'all_tenants' } = req.body;
    const {
      effectiveDate,
      attachmentUrl,
      paymentLinkUrl,
      targetTenants,
      targetUnits,
      requiresAcknowledgement = false,
    } = req.body;

    if (typeof title !== 'string' || !title.trim()) {
      throw new AppError('title is required', 400);
    }
    if (title.trim().length > 255) {
      throw new AppError('title must be 255 characters or fewer', 400);
    }
    if (typeof message !== 'string' || !message.trim()) {
      throw new AppError('message is required', 400);
    }
    if (!CATEGORIES.includes(category)) {
      throw new AppError(`category must be one of: ${CATEGORIES.join(', ')}`, 400);
    }
    if (!TARGET_TYPES.includes(targetType)) {
      throw new AppError(`targetType must be one of: ${TARGET_TYPES.join(', ')}`, 400);
    }
    if (
      effectiveDate !== undefined &&
      effectiveDate !== null &&
      !isValidDateString(effectiveDate)
    ) {
      throw new AppError('effectiveDate must be YYYY-MM-DD', 400);
    }
    for (const [field, value] of [
      ['attachmentUrl', attachmentUrl],
      ['paymentLinkUrl', paymentLinkUrl],
    ]) {
      if (
        value !== undefined &&
        value !== null &&
        (typeof value !== 'string' || value.length > 500)
      ) {
        throw new AppError(`${field} must be a URL string of 500 characters or fewer`, 400);
      }
    }

    const tenantIdList =
      targetType === 'specific_tenants' ? parseIdList(targetTenants, 'targetTenants') : null;
    const unitIdList =
      targetType === 'specific_units' ? parseIdList(targetUnits, 'targetUnits') : null;
    if (targetType === 'specific_tenants' && targetTenants === undefined) {
      throw new AppError('targetTenants is required when targetType is specific_tenants', 400);
    }
    if (targetType === 'specific_units' && targetUnits === undefined) {
      throw new AppError('targetUnits is required when targetType is specific_units', 400);
    }

    const conn = await pool.getConnection();
    let noticeId;
    try {
      await conn.beginTransaction();

      const [result] = await conn.execute(
        `INSERT INTO notices_announcements
           (property_id, created_by, title, message, category,
            effective_date, attachment_url, payment_link_url,
            target_type, target_tenants, target_units, requires_acknowledgement)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          propertyId,
          userId,
          title.trim(),
          message.trim(),
          category,
          effectiveDate ? effectiveDate.trim() : null,
          attachmentUrl ?? null,
          paymentLinkUrl ?? null,
          targetType,
          tenantIdList ? JSON.stringify(tenantIdList) : null,
          unitIdList ? JSON.stringify(unitIdList) : null,
          requiresAcknowledgement ? 1 : 0,
        ],
      );
      noticeId = result.insertId;

      // Fan-out: one notifications row per targeted tenant, same tx.
      // Target resolution only reads tenancies (already-committed rows),
      // so going through the pool here cannot see or affect this tx.
      const targetUserIds = await resolveTargetUserIds({
        property_id: propertyId,
        target_type: targetType,
        target_tenants: tenantIdList ? JSON.stringify(tenantIdList) : null,
        target_units: unitIdList ? JSON.stringify(unitIdList) : null,
      });
      for (const targetUserId of targetUserIds) {
        await conn.execute(
          `INSERT IGNORE INTO notifications
             (user_id, type, title, body, reference_type, reference_id, dedupe_key)
           VALUES (?, 'notice_published', ?, ?, 'notice', ?, ?)`,
          [
            targetUserId,
            `New notice: ${title.trim()}`,
            message.trim().slice(0, 500),
            noticeId,
            `notice_published:${noticeId}`,
          ],
        );
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    // Emails after commit, best effort (preference checked per user).
    let emailed = 0;
    try {
      const [rows] = await pool.execute('SELECT * FROM notices_announcements WHERE id = ?', [
        noticeId,
      ]);
      const notice = rows[0];
      const targetUserIds = await resolveTargetUserIds(notice);
      const email = noticePublishedEmail({
        noticeId,
        title: notice.title,
        message: notice.message,
        requiresAcknowledgement: Boolean(notice.requires_acknowledgement),
      });
      for (const targetUserId of targetUserIds) {
        const result = await sendEmailToUser(targetUserId, email);
        if (result.sent) emailed += 1;
      }
    } catch (err) {
      console.error('[notice email fan-out failed]:', err.message);
    }

    const [rows] = await pool.execute('SELECT * FROM notices_announcements WHERE id = ?', [
      noticeId,
    ]);

    return successResponse(res, 'Notice published', mapNoticeRow(rows[0]), 201, { emailed });
  } catch (err) {
    next(err);
  }
}

// ── Listing (role-scoped, flat) ────────────────────────────────────────

export async function listNotices(req, res, next) {
  try {
    const userId = getUserId(req);
    const role = req.user.role;

    const conditions = [];
    const params = [];

    if (role === 'tenant') {
      conditions.push(
        "n.property_id IN (SELECT property_id FROM tenancies WHERE tenant_id = ? AND status = 'active')",
      );
      params.push(userId);
    } else if (role === 'caretaker') {
      conditions.push(
        "n.property_id IN (SELECT property_id FROM property_caretakers WHERE caretaker_id = ? AND status = 'active')",
      );
      params.push(userId);
    } else if (role === 'landlord') {
      conditions.push('n.property_id IN (SELECT id FROM properties WHERE landlord_id = ?)');
      params.push(userId);
    }
    // admin: no scope condition

    const { propertyId, category } = req.query;
    if (propertyId !== undefined && propertyId !== '') {
      const propertyIdNum = Number(propertyId);
      if (!Number.isInteger(propertyIdNum) || propertyIdNum <= 0) {
        throw new AppError('propertyId must be a valid property id', 400);
      }
      conditions.push('n.property_id = ?');
      params.push(propertyIdNum);
    }
    if (category !== undefined && category !== '') {
      if (!CATEGORIES.includes(category)) {
        throw new AppError(`category must be one of: ${CATEGORIES.join(', ')}`, 400);
      }
      conditions.push('n.category = ?');
      params.push(category);
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    params.push(limit, offset);

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows] = await pool.execute(
      `SELECT n.*,
              p.name AS property_name,
              (SELECT COUNT(*) FROM notice_acknowledgements a WHERE a.notice_id = n.id) AS ack_count,
              (SELECT COUNT(*) FROM notice_acknowledgements a
                WHERE a.notice_id = n.id AND a.user_id = ?) AS i_acknowledged
       FROM notices_announcements n
       INNER JOIN properties p ON p.id = n.property_id
       ${where}
       ORDER BY n.created_at DESC
       LIMIT ? OFFSET ?`,
      [userId, ...params],
    );

    return successResponse(
      res,
      'Notices retrieved',
      rows.map((row) =>
        mapNoticeRow(row, {
          propertyName: row.property_name,
          acknowledgementCount: Number(row.ack_count),
          acknowledgedByMe: Number(row.i_acknowledged) > 0,
        }),
      ),
    );
  } catch (err) {
    next(err);
  }
}

// ── Detail (any member of the notice's property) ───────────────────────

export async function getNotice(req, res, next) {
  try {
    const userId = getUserId(req);
    const noticeId = Number(req.notice.id);

    const [rows] = await pool.execute(
      `SELECT n.*, p.name AS property_name,
              (SELECT COUNT(*) FROM notice_acknowledgements a WHERE a.notice_id = n.id) AS ack_count,
              (SELECT COUNT(*) FROM notice_acknowledgements a
                WHERE a.notice_id = n.id AND a.user_id = ?) AS i_acknowledged
       FROM notices_announcements n
       INNER JOIN properties p ON p.id = n.property_id
       WHERE n.id = ? LIMIT 1`,
      [userId, noticeId],
    );
    if (rows.length === 0) {
      throw new AppError('Notice not found', 404);
    }
    const row = rows[0];

    return successResponse(
      res,
      'Notice retrieved',
      mapNoticeRow(row, {
        propertyName: row.property_name,
        acknowledgementCount: Number(row.ack_count),
        acknowledgedByMe: Number(row.i_acknowledged) > 0,
      }),
    );
  } catch (err) {
    next(err);
  }
}

// ── Tenant: acknowledge a notice (extra requirement) ───────────────────

export async function acknowledgeNotice(req, res, next) {
  try {
    const userId = getUserId(req);
    const noticeId = Number(req.notice.id);

    if (!req.notice.requiresAcknowledgement) {
      throw new AppError('This notice does not require acknowledgement', 409);
    }

    // UNIQUE(notice_id, user_id): re-acknowledgement is a harmless no-op.
    const [result] = await pool.execute(
      'INSERT IGNORE INTO notice_acknowledgements (notice_id, user_id) VALUES (?, ?)',
      [noticeId, userId],
    );

    // Tell the landlord someone acknowledged (only on the first ack).
    if (result.affectedRows > 0) {
      try {
        const [noticeRows] = await pool.execute(
          'SELECT title, created_by FROM notices_announcements WHERE id = ? LIMIT 1',
          [noticeId],
        );
        if (noticeRows.length > 0 && Number(noticeRows[0].created_by) !== Number(userId)) {
          await notifyUser(Number(noticeRows[0].created_by), {
            type: 'notice_acknowledged',
            title: `Notice acknowledged: ${noticeRows[0].title}`,
            body: 'A tenant has acknowledged this notice.',
            referenceType: 'notice',
            referenceId: noticeId,
            dedupeKey: `notice_ack:${noticeId}:${userId}`,
          });
        }
      } catch (err) {
        console.error('[notice ack notification failed]:', err.message);
      }
    }

    return successResponse(res, 'Notice acknowledged', {
      noticeId,
      acknowledged: true,
      alreadyAcknowledged: result.affectedRows === 0,
    });
  } catch (err) {
    next(err);
  }
}

// ── Landlord: who has acknowledged (extra requirement) ─────────────────

export async function listNoticeAcknowledgements(req, res, next) {
  try {
    const noticeId = Number(req.notice.id);

    const [rows] = await pool.execute(
      `SELECT a.user_id, a.acknowledged_at,
              u.first_name, u.last_name, u.email,
              t.unit_id, un.unit_number
       FROM notice_acknowledgements a
       INNER JOIN users u ON u.id = a.user_id
       LEFT JOIN tenancies t
         ON t.tenant_id = a.user_id
        AND t.property_id = (SELECT property_id FROM notices_announcements WHERE id = ?)
        AND t.status = 'active'
       LEFT JOIN units un ON un.id = t.unit_id
       WHERE a.notice_id = ?
       ORDER BY a.acknowledged_at ASC`,
      [noticeId, noticeId],
    );

    // Also list targeted tenants who have NOT acknowledged yet.
    const [noticeRows] = await pool.execute(
      'SELECT * FROM notices_announcements WHERE id = ? LIMIT 1',
      [noticeId],
    );
    const targetUserIds = await resolveTargetUserIds(noticeRows[0]);
    const acked = new Set(rows.map((row) => Number(row.user_id)));
    const pendingUserIds = targetUserIds.filter((id) => !acked.has(id));

    let pending = [];
    if (pendingUserIds.length > 0) {
      const placeholders = pendingUserIds.map(() => '?').join(', ');
      const [pendingRows] = await pool.execute(
        `SELECT u.id, u.first_name, u.last_name, u.email
         FROM users u WHERE u.id IN (${placeholders})`,
        pendingUserIds,
      );
      pending = pendingRows;
    }

    return successResponse(res, 'Acknowledgements retrieved', {
      acknowledged: rows.map((row) => ({
        userId: Number(row.user_id),
        name: `${row.first_name} ${row.last_name}`.trim(),
        email: row.email,
        unitNumber: row.unit_number ?? null,
        acknowledgedAt: row.acknowledged_at,
      })),
      pending: pending.map((row) => ({
        userId: Number(row.id),
        name: `${row.first_name} ${row.last_name}`.trim(),
        email: row.email,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ── Landlord: resend the notice email (extra requirement) ──────────────
// Re-sends the email to targeted tenants who have NOT acknowledged yet
// (or to every target when acknowledgement is not required). No new
// notifications rows are created - the inbox record already exists.

export async function resendNotice(req, res, next) {
  try {
    const noticeId = Number(req.notice.id);

    const [rows] = await pool.execute('SELECT * FROM notices_announcements WHERE id = ? LIMIT 1', [
      noticeId,
    ]);
    if (rows.length === 0) {
      throw new AppError('Notice not found', 404);
    }
    const notice = rows[0];

    const targetUserIds = await resolveTargetUserIds(notice);

    let skipAcked = new Set();
    if (notice.requires_acknowledgement) {
      const [ackRows] = await pool.execute(
        'SELECT user_id FROM notice_acknowledgements WHERE notice_id = ?',
        [noticeId],
      );
      skipAcked = new Set(ackRows.map((row) => Number(row.user_id)));
    }

    const email = noticePublishedEmail({
      noticeId,
      title: notice.title,
      message: notice.message,
      requiresAcknowledgement: Boolean(notice.requires_acknowledgement),
    });

    let resent = 0;
    let skipped = 0;
    let failed = 0;
    for (const targetUserId of targetUserIds) {
      if (skipAcked.has(targetUserId)) {
        skipped += 1;
        continue;
      }
      const result = await sendEmailToUser(targetUserId, email);
      if (result.sent) {
        resent += 1;
      } else if (result.reason === 'disabled_or_no_email') {
        skipped += 1;
      } else {
        failed += 1;
      }
    }

    return successResponse(res, 'Notice resent', { resent, skipped, failed });
  } catch (err) {
    next(err);
  }
}

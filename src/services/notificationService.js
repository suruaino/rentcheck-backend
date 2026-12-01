import pool from '../config/db.js';
import { sendEmail } from './emailService.js';

export async function notifyUser(userId, opts) {
  if (!userId) {
    throw new Error('notifyUser: userId is required');
  }
  const values = buildValues(userId, opts);

  const [result] = await pool.query(
    `INSERT IGNORE INTO notifications
       (user_id, type, title, body, reference_type, reference_id, dedupe_key, channel)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    values,
  );

  if (result.affectedRows === 0) {
    return { inserted: false };
  }
  return { inserted: true, id: result.insertId };
}

export async function notifyUsers(userIds, opts) {
  if (!Array.isArray(userIds) || userIds.length === 0) {
    throw new Error('notifyUsers: userIds must be a non-empty array');
  }
  const uniqueIds = [...new Set(userIds)];
  if (uniqueIds.some((id) => !id)) {
    throw new Error('notifyUsers: every userId must be truthy');
  }

  const rows = uniqueIds.map((id) => buildValues(id, opts));
  const [result] = await pool.query(
    `INSERT IGNORE INTO notifications
       (user_id, type, title, body, reference_type, reference_id, dedupe_key, channel)
     VALUES ${rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
    rows.flat(),
  );

  return { inserted: result.affectedRows };
}

function buildValues(userId, opts) {
  const { type, title, body, referenceType, referenceId, dedupeKey, channel } = opts ?? {};
  if (!type) {
    throw new Error('notificationService: opts.type is required');
  }
  if (!title) {
    throw new Error('notificationService: opts.title is required');
  }
  return [
    userId,
    type,
    title,
    body ?? null,
    referenceType ?? null,
    referenceId ?? null,
    dedupeKey ?? null,
    channel ?? 'in_app',
  ];
}

// ── Email side effects (best effort, preference-aware) ───────────────────

// Sends `email` ({subject, html, text?}) to the user when their account is
// active AND email_notifications is enabled (a user with no preferences
// row defaults to enabled). Never throws - email is a bonus channel, not a
// source of truth: the notifications row already exists by this point.
export async function sendEmailToUser(userId, email) {
  if (!email || !email.subject || !email.html) {
    return { sent: false, reason: 'no_payload' };
  }

  try {
    const [rows] = await pool.execute(
      `SELECT email,
              COALESCE(
                (SELECT email_notifications FROM user_preferences WHERE user_id = ?),
                1
              ) AS email_enabled
       FROM users
       WHERE id = ? AND account_status = 'active'
       LIMIT 1`,
      [userId, userId],
    );

    if (rows.length === 0 || !rows[0].email || Number(rows[0].email_enabled) !== 1) {
      return { sent: false, reason: 'disabled_or_no_email' };
    }

    return await sendEmail({
      to: rows[0].email,
      subject: email.subject,
      html: email.html,
      text: email.text || email.subject,
    });
  } catch (err) {
    console.error(`[notification email failed] user=${userId}:`, err.message);
    return { sent: false, reason: 'send_failed' };
  }
}

// Insert the in-app row, then email ONLY when the row was new and an email
// payload was supplied. A deduped (duplicate) row never re-sends email.
// Returns { inserted, id?, emailed, emailReason? }. Email problems never
// reject; notifyUser's own contract (bad args / DB failure reject) still
// applies to the insert itself.
export async function notifyUserAndEmail(userId, opts) {
  const { email, ...rowOpts } = opts;
  const result = await notifyUser(userId, rowOpts);

  if (!result.inserted || !email) {
    return { ...result, emailed: false };
  }

  const emailResult = await sendEmailToUser(userId, email);
  if (emailResult.sent) {
    return { ...result, emailed: true };
  }
  return { ...result, emailed: false, emailReason: emailResult.reason };
}

// Landlord + active caretakers holding maintenance permission for a
// property - the audience for ticket lifecycle notifications.
export async function getMaintenanceRecipients(propertyId) {
  const [rows] = await pool.execute(
    `SELECT DISTINCT u.id
     FROM properties p
     INNER JOIN users u ON u.id = p.landlord_id AND u.account_status = 'active'
     WHERE p.id = ?
     UNION
     SELECT DISTINCT u.id
     FROM property_caretakers pc
     INNER JOIN users u ON u.id = pc.caretaker_id AND u.account_status = 'active'
     WHERE pc.property_id = ? AND pc.status = 'active' AND pc.can_manage_maintenance = 1`,
    [propertyId, propertyId],
  );

  return rows.map((row) => Number(row.id));
}

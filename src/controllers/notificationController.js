// Stage 5: the tenant/staff notification inbox (flat /api/notifications).

import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { successResponse } from '../utils/response.js';

function getUserId(req) {
  return req.user?.id ?? req.user?.userId;
}

async function unreadCount(userId) {
  const [rows] = await pool.execute(
    'SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL',
    [userId],
  );
  return Number(rows[0].n);
}

// GET /api/notifications?unread=true&limit&offset
export async function listNotifications(req, res, next) {
  try {
    const userId = getUserId(req);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const unreadOnly = req.query.unread === 'true' || req.query.unread === '1';

    const conditions = ['user_id = ?'];
    const params = [userId];
    if (unreadOnly) {
      conditions.push('read_at IS NULL');
    }
    params.push(limit, offset);

    const [rows] = await pool.execute(
      `SELECT id, type, title, body, reference_type, reference_id,
              channel, delivered_at, read_at, created_at
       FROM notifications
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
      params,
    );

    const [totalRows] = await pool.execute(
      `SELECT COUNT(*) AS n FROM notifications WHERE ${conditions
        .slice(0, unreadOnly ? 2 : 1)
        .join(' AND ')}`,
      [userId],
    );

    return successResponse(
      res,
      'Notifications retrieved',
      rows.map((row) => ({
        id: Number(row.id),
        type: row.type,
        title: row.title,
        body: row.body,
        referenceType: row.reference_type,
        referenceId: row.reference_id !== null ? Number(row.reference_id) : null,
        channel: row.channel,
        deliveredAt: row.delivered_at,
        readAt: row.read_at,
        createdAt: row.created_at,
      })),
      200,
      {
        total: Number(totalRows[0].n),
        unread: await unreadCount(userId),
        limit,
        offset,
      },
    );
  } catch (err) {
    next(err);
  }
}

// PATCH /api/notifications
// Body: { ids: number[] }  -> mark those read
//       { all: true }      -> mark every unread row read
export async function updateNotifications(req, res, next) {
  try {
    const userId = getUserId(req);
    const { ids, all } = req.body ?? {};

    if (all !== true && ids === undefined) {
      throw new AppError('Provide ids (array) or all: true', 400);
    }

    let markedRead = 0;

    if (all === true) {
      const [result] = await pool.execute(
        'UPDATE notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL',
        [userId],
      );
      markedRead = result.affectedRows;
    } else {
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new AppError('ids must be a non-empty array of notification ids', 400);
      }
      const idList = ids.map((raw) => Number(raw));
      if (idList.some((id) => !Number.isInteger(id) || id <= 0)) {
        throw new AppError('ids must contain valid positive notification ids', 400);
      }
      const unique = [...new Set(idList)];
      const placeholders = unique.map(() => '?').join(', ');
      const [result] = await pool.execute(
        `UPDATE notifications
         SET read_at = NOW()
         WHERE user_id = ? AND read_at IS NULL AND id IN (${placeholders})`,
        [userId, ...unique],
      );
      markedRead = result.affectedRows;
    }

    return successResponse(res, 'Notifications marked as read', {
      markedRead,
      unread: await unreadCount(userId),
    });
  } catch (err) {
    next(err);
  }
}

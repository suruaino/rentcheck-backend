// Stage 5: two-party messaging (flat /api/conversations routes).
//
// Threads are Tenant<->Caretaker and Tenant<->Landlord, scoped to a
// property. The caller must be one of the two participants; how a
// thread is created decides which side is validated:
//   - tenant caller  -> staffId must be a caretaker of the property
//                       (or its landlord);
//   - staff caller   -> tenantId must hold an ACTIVE tenancy there.
// UNIQUE(property_id, tenant_id, staff_id) makes create idempotent.

import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { successResponse } from '../utils/response.js';
import { notifyUser } from '../services/notificationService.js';
import { pagination } from '../utils/pagination.js';

const MAX_MESSAGE_LENGTH = 2000;

function getUserId(req) {
  return req.user?.id ?? req.user?.userId;
}

function mapMessageRow(row) {
  return {
    id: Number(row.id),
    conversationId: Number(row.conversation_id),
    senderId: Number(row.sender_id),
    body: row.body,
    readAt: row.read_at,
    createdAt: row.created_at,
  };
}

async function loadConversationSummary(conversationId, viewerId) {
  const [rows] = await pool.execute(
    `SELECT c.id, c.property_id, c.tenant_id, c.staff_id, c.last_message_at, c.created_at,
            p.name AS property_name,
            t.first_name AS tenant_first, t.last_name AS tenant_last, t.role AS tenant_role,
            s.first_name AS staff_first, s.last_name AS staff_last, s.role AS staff_role,
            (SELECT body FROM messages m
              WHERE m.conversation_id = c.id
              ORDER BY m.id DESC LIMIT 1) AS last_message_body,
            (SELECT COUNT(*) FROM messages m
              WHERE m.conversation_id = c.id
                AND m.sender_id <> ? AND m.read_at IS NULL) AS unread_count
     FROM conversations c
     INNER JOIN properties p ON p.id = c.property_id
     INNER JOIN users t ON t.id = c.tenant_id
     INNER JOIN users s ON s.id = c.staff_id
     WHERE c.id = ? LIMIT 1`,
    [viewerId, conversationId],
  );

  if (rows.length === 0) {
    throw new AppError('Conversation not found', 404);
  }
  const row = rows[0];
  const tenantName = `${row.tenant_first} ${row.tenant_last}`.trim();
  const staffName = `${row.staff_first} ${row.staff_last}`.trim();

  return {
    id: Number(row.id),
    propertyId: Number(row.property_id),
    propertyName: row.property_name,
    tenantId: Number(row.tenant_id),
    tenantName,
    staffId: Number(row.staff_id),
    staffName,
    staffRole: row.staff_role,
    lastMessageAt: row.last_message_at,
    lastMessageBody: row.last_message_body,
    unreadCount: Number(row.unread_count),
    createdAt: row.created_at,
  };
}

// ── Listing: my threads, newest activity first ─────────────────────────

export async function listConversations(req, res, next) {
  try {
    const userId = Number(getUserId(req));

    const [rows] = await pool.execute(
      `SELECT c.id, c.property_id, c.tenant_id, c.staff_id, c.last_message_at, c.created_at,
              p.name AS property_name,
              t.first_name AS tenant_first, t.last_name AS tenant_last,
              s.first_name AS staff_first, s.last_name AS staff_last, s.role AS staff_role,
              (SELECT body FROM messages m
                WHERE m.conversation_id = c.id
                ORDER BY m.id DESC LIMIT 1) AS last_message_body,
              (SELECT COUNT(*) FROM messages m
                WHERE m.conversation_id = c.id
                  AND m.sender_id <> ? AND m.read_at IS NULL) AS unread_count
       FROM conversations c
       INNER JOIN properties p ON p.id = c.property_id
       INNER JOIN users t ON t.id = c.tenant_id
       INNER JOIN users s ON s.id = c.staff_id
       WHERE c.tenant_id = ? OR c.staff_id = ?
       ORDER BY COALESCE(c.last_message_at, c.created_at) DESC`,
      [userId, userId, userId],
    );

    return successResponse(
      res,
      'Conversations retrieved',
      rows.map((row) => {
        const tenantName = `${row.tenant_first} ${row.tenant_last}`.trim();
        const staffName = `${row.staff_first} ${row.staff_last}`.trim();
        const isTenantSide = Number(row.tenant_id) === userId;
        return {
          id: Number(row.id),
          propertyId: Number(row.property_id),
          propertyName: row.property_name,
          tenantId: Number(row.tenant_id),
          tenantName,
          staffId: Number(row.staff_id),
          staffName,
          // Who I am talking to, resolved for either participant.
          otherPartyName: isTenantSide ? staffName : tenantName,
          otherPartyRole: isTenantSide ? row.staff_role : 'tenant',
          lastMessageAt: row.last_message_at,
          lastMessageBody: row.last_message_body,
          unreadCount: Number(row.unread_count),
          createdAt: row.created_at,
        };
      }),
    );
  } catch (err) {
    next(err);
  }
}

// ── Create (idempotent): tenant starts one, or staff starts one ────────

export async function createConversation(req, res, next) {
  try {
    const userId = Number(getUserId(req));
    const role = req.user.role;
    const propertyId = Number(req.body.propertyId);

    if (!Number.isInteger(propertyId) || propertyId <= 0) {
      throw new AppError('propertyId is required and must be a valid property id', 400);
    }

    let tenantId;
    let staffId;

    if (role === 'tenant') {
      // The caller IS the tenant; they pick the staff member.
      const staffIdRaw = Number(req.body.staffId);
      if (!Number.isInteger(staffIdRaw) || staffIdRaw <= 0) {
        throw new AppError('staffId is required', 400);
      }

      const [landlord] = await pool.execute(
        'SELECT id FROM properties WHERE id = ? AND landlord_id = ? LIMIT 1',
        [propertyId, staffIdRaw],
      );
      const [caretaker] = await pool.execute(
        `SELECT id FROM property_caretakers
         WHERE property_id = ? AND caretaker_id = ? AND status = 'active'
         LIMIT 1`,
        [propertyId, staffIdRaw],
      );
      if (landlord.length === 0 && caretaker.length === 0) {
        throw new AppError('staffId must be a caretaker (or the landlord) of this property', 400);
      }

      // The caller must actually tenancy this property.
      const [tenancy] = await pool.execute(
        `SELECT id FROM tenancies
         WHERE property_id = ? AND tenant_id = ? AND status = 'active'
         LIMIT 1`,
        [propertyId, userId],
      );
      if (tenancy.length === 0) {
        throw new AppError('You do not have an active tenancy at this property', 403);
      }

      tenantId = userId;
      staffId = staffIdRaw;
    } else if (role === 'caretaker' || role === 'landlord') {
      // The caller IS the staff member; they pick the tenant.
      const tenantIdRaw = Number(req.body.tenantId);
      if (!Number.isInteger(tenantIdRaw) || tenantIdRaw <= 0) {
        throw new AppError('tenantId is required', 400);
      }

      const [tenancy] = await pool.execute(
        `SELECT id FROM tenancies
         WHERE property_id = ? AND tenant_id = ? AND status = 'active'
         LIMIT 1`,
        [propertyId, tenantIdRaw],
      );
      if (tenancy.length === 0) {
        throw new AppError('tenantId must hold an active tenancy at this property', 400);
      }

      tenantId = tenantIdRaw;
      staffId = userId;
    } else {
      throw new AppError('Your role cannot start conversations', 403);
    }

    // Idempotent: the UNIQUE key turns a repeat call into a no-op.
    await pool.execute(
      `INSERT IGNORE INTO conversations (property_id, tenant_id, staff_id)
       VALUES (?, ?, ?)`,
      [propertyId, tenantId, staffId],
    );

    const [existing] = await pool.execute(
      'SELECT id FROM conversations WHERE property_id = ? AND tenant_id = ? AND staff_id = ? LIMIT 1',
      [propertyId, tenantId, staffId],
    );
    const conversationId = Number(existing[0].id);

    const summary = await loadConversationSummary(conversationId, userId);
    return successResponse(res, 'Conversation ready', summary, 201);
  } catch (err) {
    next(err);
  }
}

// ── Messages: read (cursor paginated, newest first) ────────────────────

export async function listMessages(req, res, next) {
  try {
    const conversationId = Number(req.conversation.id);
    const page = pagination(req.query, { includeOffset: false });
    const beforeRaw = req.query.before;
    const before = beforeRaw !== undefined && beforeRaw !== '' ? Number(beforeRaw) : null;
    if (before !== null && (!Number.isInteger(before) || before <= 0)) {
      throw new AppError('before must be a valid message id', 400);
    }

    const conditions = ['conversation_id = ?'];
    const params = [conversationId];
    if (before !== null) {
      conditions.push('id < ?');
      params.push(before);
    }

    const [rows] = await pool.execute(
      `SELECT id, conversation_id, sender_id, body, read_at, created_at
       FROM messages
       WHERE ${conditions.join(' AND ')}
       ORDER BY id DESC
       ${page.sql}`,
      params,
    );

    // Returned newest-first; flip so the client gets chronological order.
    return successResponse(res, 'Messages retrieved', rows.reverse().map(mapMessageRow), 200, {
      limit: page.limit,
      before,
    });
  } catch (err) {
    next(err);
  }
}

// ── Messages: send ─────────────────────────────────────────────────────

export async function sendMessage(req, res, next) {
  try {
    const userId = Number(getUserId(req));
    const conversationId = Number(req.conversation.id);
    const { body } = req.body;

    if (typeof body !== 'string' || !body.trim()) {
      throw new AppError('body is required', 400);
    }
    if (body.trim().length > MAX_MESSAGE_LENGTH) {
      throw new AppError(`body must be ${MAX_MESSAGE_LENGTH} characters or fewer`, 400);
    }

    const conn = await pool.getConnection();
    let messageId;
    try {
      await conn.beginTransaction();

      const [result] = await conn.execute(
        'INSERT INTO messages (conversation_id, sender_id, body) VALUES (?, ?, ?)',
        [conversationId, userId, body.trim()],
      );
      messageId = result.insertId;

      await conn.execute('UPDATE conversations SET last_message_at = NOW() WHERE id = ?', [
        conversationId,
      ]);

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    // Tell the other party (in-app only - chat mail would be noise).
    try {
      await notifyUser(Number(req.conversation.otherPartyId), {
        type: 'new_message',
        title: 'New message',
        body: body.trim().slice(0, 200),
        referenceType: 'conversation',
        referenceId: conversationId,
        dedupeKey: `message:${messageId}`,
      });
    } catch (err) {
      console.error('[message notification failed]:', err.message);
    }

    const [rows] = await pool.execute('SELECT * FROM messages WHERE id = ? LIMIT 1', [messageId]);
    return successResponse(res, 'Message sent', mapMessageRow(rows[0]), 201);
  } catch (err) {
    next(err);
  }
}

// ── Messages: mark the other party's messages as read ──────────────────

export async function markMessagesRead(req, res, next) {
  try {
    const userId = Number(getUserId(req));
    const conversationId = Number(req.conversation.id);

    const [result] = await pool.execute(
      `UPDATE messages
       SET read_at = NOW()
       WHERE conversation_id = ? AND sender_id <> ? AND read_at IS NULL`,
      [conversationId, userId],
    );

    return successResponse(res, 'Messages marked as read', {
      markedRead: result.affectedRows,
    });
  } catch (err) {
    next(err);
  }
}

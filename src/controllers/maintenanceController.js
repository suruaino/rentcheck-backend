// Stage 5: maintenance ticket lifecycle (flat /api/maintenance routes).
//
// Flow: tenant creates (open) -> staff moves it to acknowledged (PATCH
//       status) -> technician assigned (quote-dispatch or direct assign
//       both enter in_progress) -> staff resolve (PATCH status) ->
//       tenant confirms (stays resolved) or reopens (reopened) ->
//       work restarts (in_progress).
//
// "Scheduled" is not a status: it is in_progress WITH an
// expected_resolution_date (a list filter).
//
// Every status change writes an append-only maintenance_timeline_logs row
// inside the same transaction as the ticket update, so history is never
// lost. Notifications are sent AFTER commit and are best effort - a
// failed notification never fails the request.

import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { successResponse } from '../utils/response.js';
import { canTransition, TICKET_STATUSES } from '../utils/ticketStatus.js';
import { parseJsonColumn } from '../utils/parseJson.js';
import {
  notifyUser,
  notifyUsers,
  getMaintenanceRecipients,
} from '../services/notificationService.js';

const CATEGORIES = ['plumbing', 'electrical', 'structural', 'appliance', 'other'];
const URGENCIES = ['low', 'medium', 'high'];

// Targets reachable through PATCH /:id/status. 'reopened' is tenant-only
// (POST /:id/reopen) and 'open' is the creation state - neither is a
// legal status-change target here.
const STAFF_STATUS_TARGETS = ['acknowledged', 'in_progress', 'resolved'];

function getUserId(req) {
  return req.user?.id ?? req.user?.userId;
}

function isValidDateString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function parsePhotos(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new AppError('photos must be an array of image URLs', 400);
  }
  if (raw.length > 10) {
    throw new AppError('A ticket can have at most 10 photos', 400);
  }
  return raw.map((url) => {
    if (typeof url !== 'string' || !url.trim()) {
      throw new AppError('Each photo must be a non-empty URL string', 400);
    }
    return url.trim();
  });
}

function serializePhotos(photos) {
  return photos.length > 0 ? JSON.stringify(photos) : null;
}

function deserializePhotos(value) {
  if (!value) return [];
  const parsed = parseJsonColumn(value, []);
  return Array.isArray(parsed) ? parsed : [];
}

function mapTicketRow(row) {
  return {
    id: Number(row.id),
    propertyId: Number(row.property_id),
    unitId: Number(row.unit_id),
    tenancyId: Number(row.tenancy_id),
    reportedBy: Number(row.reported_by),
    title: row.title,
    description: row.description,
    category: row.category,
    urgency: row.urgency,
    photos: deserializePhotos(row.photos),
    status: row.status,
    quoteAmount: row.quote_amount !== null ? Number(row.quote_amount) : null,
    quotedAt: row.quoted_at,
    dispatchedAt: row.dispatched_at,
    assignedTo: row.assigned_to !== null ? Number(row.assigned_to) : null,
    externalArtisanName: row.external_artisan_name,
    externalArtisanPhone: row.external_artisan_phone,
    assignedBy: row.assigned_by !== null ? Number(row.assigned_by) : null,
    assignedAt: row.assigned_at,
    expectedResolutionDate: row.expected_resolution_date,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by !== null ? Number(row.resolved_by) : null,
    confirmedAt: row.confirmed_at,
    confirmedBy: row.confirmed_by !== null ? Number(row.confirmed_by) : null,
    reopenedAt: row.reopened_at,
    reopenReason: row.reopen_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Validates the staff action's assignment payload. Returns the normalized
// assignment fields (either an internal assignee OR an external artisan).
function parseAssignment(body) {
  const { assignedTo, externalArtisanName, externalArtisanPhone } = body;
  const hasInternal = assignedTo !== undefined && assignedTo !== null;
  const hasExternal = externalArtisanName !== undefined && externalArtisanName !== null;

  if (hasInternal === hasExternal) {
    throw new AppError(
      'Provide either assignedTo (caretaker user id) or externalArtisanName (+ phone), not both',
      400,
    );
  }

  if (hasInternal) {
    const assigneeUserId = Number(assignedTo);
    if (!Number.isInteger(assigneeUserId) || assigneeUserId <= 0) {
      throw new AppError('assignedTo must be a valid user id', 400);
    }
    return { assigneeUserId, artisanName: null, artisanPhone: null };
  }

  if (typeof externalArtisanName !== 'string' || !externalArtisanName.trim()) {
    throw new AppError('externalArtisanName is required', 400);
  }
  if (externalArtisanName.trim().length > 150) {
    throw new AppError('externalArtisanName must be 150 characters or fewer', 400);
  }
  if (typeof externalArtisanPhone !== 'string' || !externalArtisanPhone.trim()) {
    throw new AppError('externalArtisanPhone is required when assigning an external artisan', 400);
  }
  if (externalArtisanPhone.trim().length > 20) {
    throw new AppError('externalArtisanPhone must be 20 characters or fewer', 400);
  }
  return {
    assigneeUserId: null,
    artisanName: externalArtisanName.trim(),
    artisanPhone: externalArtisanPhone.trim(),
  };
}

// An internal assignee must be an active caretaker of the property (with
// maintenance permission) or its landlord.
async function assertInternalAssignee(propertyId, assigneeUserId) {
  const [caretakers] = await pool.execute(
    `SELECT caretaker_id
     FROM property_caretakers
     WHERE property_id = ? AND caretaker_id = ? AND status = 'active'
       AND can_manage_maintenance = 1
     LIMIT 1`,
    [propertyId, assigneeUserId],
  );
  const [landlord] = await pool.execute(
    'SELECT id FROM properties WHERE id = ? AND landlord_id = ? LIMIT 1',
    [propertyId, assigneeUserId],
  );
  if (caretakers.length === 0 && landlord.length === 0) {
    throw new AppError(
      'assignedTo must be an active maintenance caretaker (or the landlord) of this property',
      400,
    );
  }
}

// Runs a validated status transition plus its history row in one
// transaction. `extraSets` covers column updates tied to the transition
// (resolved_at, reopened_at, ...). Returns the updated ticket row.
async function applyTransition({
  ticketId,
  actorId,
  toStatus,
  updateType,
  message,
  extraSets = {},
}) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.execute('SELECT * FROM maintenance_tickets WHERE id = ? FOR UPDATE', [
      ticketId,
    ]);
    if (rows.length === 0) {
      throw new AppError('Maintenance ticket not found', 404);
    }

    const ticket = rows[0];
    if (!canTransition(ticket.status, toStatus)) {
      throw new AppError(`Cannot move ticket from '${ticket.status}' to '${toStatus}'`, 409);
    }

    const setClauses = ['status = ?', 'updated_at = CURRENT_TIMESTAMP'];
    const params = [toStatus];
    for (const [column, value] of Object.entries(extraSets)) {
      setClauses.push(`${column} = ?`);
      params.push(value);
    }
    params.push(ticketId);

    await conn.execute(
      `UPDATE maintenance_tickets SET ${setClauses.join(', ')} WHERE id = ?`,
      params,
    );

    await conn.execute(
      `INSERT INTO maintenance_timeline_logs
         (ticket_id, author_id, update_type, old_status, new_status, message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [ticketId, actorId, updateType, ticket.status, toStatus, message || null],
    );

    const [updated] = await conn.execute('SELECT * FROM maintenance_tickets WHERE id = ? LIMIT 1', [
      ticketId,
    ]);

    await conn.commit();
    return updated[0];
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// Best-effort notifications: never let a notification problem fail the
// request that already committed.
async function safeNotify(label, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`[${label} notification failed]:`, err.message);
  }
}

// ── Tenant: create a ticket ────────────────────────────────────────────

export async function createTicket(req, res, next) {
  try {
    const userId = getUserId(req);
    const propertyId = Number(req.body.propertyId);
    const { title, description, category = 'other', urgency = 'medium', photos, unitId } = req.body;

    if (typeof title !== 'string' || !title.trim()) {
      throw new AppError('title is required', 400);
    }
    if (title.trim().length > 255) {
      throw new AppError('title must be 255 characters or fewer', 400);
    }
    if (typeof description !== 'string' || !description.trim()) {
      throw new AppError('description is required', 400);
    }
    if (!CATEGORIES.includes(category)) {
      throw new AppError(`category must be one of: ${CATEGORIES.join(', ')}`, 400);
    }
    if (!URGENCIES.includes(urgency)) {
      throw new AppError(`urgency must be one of: ${URGENCIES.join(', ')}`, 400);
    }

    const photoList = parsePhotos(photos);

    // The tenant's active tenancy at this property (checkPropertyAccess
    // has already proven one exists for tenants).
    const tenancyConditions = ['property_id = ?', 'tenant_id = ?', "status = 'active'"];
    const tenancyParams = [propertyId, userId];
    if (unitId !== undefined && unitId !== null) {
      const unitIdNum = Number(unitId);
      if (!Number.isInteger(unitIdNum) || unitIdNum <= 0) {
        throw new AppError('unitId must be a valid unit id', 400);
      }
      tenancyConditions.push('unit_id = ?');
      tenancyParams.push(unitIdNum);
    }

    const [tenancies] = await pool.execute(
      `SELECT id, unit_id FROM tenancies
       WHERE ${tenancyConditions.join(' AND ')}
       LIMIT 1`,
      tenancyParams,
    );
    if (tenancies.length === 0) {
      throw new AppError('You do not have an active tenancy matching this property/unit', 403);
    }

    const tenancy = tenancies[0];

    const [result] = await pool.execute(
      `INSERT INTO maintenance_tickets
         (property_id, unit_id, tenancy_id, reported_by, title, description,
          category, urgency, photos, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      [
        propertyId,
        tenancy.unit_id,
        tenancy.id,
        userId,
        title.trim(),
        description.trim(),
        category,
        urgency,
        serializePhotos(photoList),
      ],
    );

    const ticketId = result.insertId;

    await pool.execute(
      `INSERT INTO maintenance_timeline_logs
         (ticket_id, author_id, update_type, old_status, new_status, message)
       VALUES (?, ?, 'status_change', NULL, 'open', 'Ticket opened')`,
      [ticketId, userId],
    );

    const [rows] = await pool.execute('SELECT * FROM maintenance_tickets WHERE id = ?', [ticketId]);
    const ticket = rows[0];

    // Notify landlord + maintenance caretakers (after the inserts above).
    await safeNotify('ticket_created', async () => {
      const recipients = await getMaintenanceRecipients(propertyId);
      if (recipients.length === 0) return;
      await notifyUsers(recipients, {
        type: 'ticket_created',
        title: `New ticket: ${ticket.title}`,
        body: `${ticket.urgency} urgency · ${ticket.category}`,
        referenceType: 'ticket',
        referenceId: ticketId,
        dedupeKey: `ticket_created:${ticketId}`,
      });
    });

    return successResponse(res, 'Maintenance ticket created', mapTicketRow(ticket), 201);
  } catch (err) {
    next(err);
  }
}

// ── Listing (role-scoped, flat) ────────────────────────────────────────

export async function listTickets(req, res, next) {
  try {
    const userId = getUserId(req);
    const role = req.user.role;

    const conditions = [];
    const params = [];

    // Visibility: tenants see their own tickets; caretakers see tickets on
    // properties they are assigned to; landlords on their own properties;
    // admins see everything.
    if (role === 'tenant') {
      conditions.push('t.reported_by = ?');
      params.push(userId);
    } else if (role === 'caretaker') {
      conditions.push(
        "t.property_id IN (SELECT property_id FROM property_caretakers WHERE caretaker_id = ? AND status = 'active')",
      );
      params.push(userId);
    } else if (role === 'landlord') {
      conditions.push('t.property_id IN (SELECT id FROM properties WHERE landlord_id = ?)');
      params.push(userId);
    }
    // admin: no scope condition

    const { propertyId, status, scheduled } = req.query;

    if (propertyId !== undefined && propertyId !== '') {
      const propertyIdNum = Number(propertyId);
      if (!Number.isInteger(propertyIdNum) || propertyIdNum <= 0) {
        throw new AppError('propertyId must be a valid property id', 400);
      }
      conditions.push('t.property_id = ?');
      params.push(propertyIdNum);
    }

    if (status !== undefined && status !== '') {
      if (!TICKET_STATUSES.includes(status)) {
        throw new AppError(`status must be one of: ${TICKET_STATUSES.join(', ')}`, 400);
      }
      conditions.push('t.status = ?');
      params.push(status);
    }

    // "Scheduled" view: work started AND a date promised.
    if (scheduled === 'true' || scheduled === '1') {
      conditions.push("t.status = 'in_progress' AND t.expected_resolution_date IS NOT NULL");
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    params.push(limit, offset);

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows] = await pool.execute(
      `SELECT t.*, p.name AS property_name, u.unit_number
       FROM maintenance_tickets t
       INNER JOIN properties p ON p.id = t.property_id
       INNER JOIN units u ON u.id = t.unit_id
       ${where}
       ORDER BY FIELD(t.status, 'open', 'acknowledged', 'in_progress', 'reopened', 'resolved'),
                t.created_at DESC
       LIMIT ? OFFSET ?`,
      params,
    );

    return successResponse(
      res,
      'Tickets retrieved',
      rows.map((row) => ({
        ...mapTicketRow(row),
        propertyName: row.property_name,
        unitNumber: row.unit_number,
      })),
    );
  } catch (err) {
    next(err);
  }
}

// ── Detail (reporter or property staff) ────────────────────────────────

export async function getTicket(req, res, next) {
  try {
    const ticketId = Number(req.ticket.id);

    const [rows] = await pool.execute(
      `SELECT t.*, p.name AS property_name, u.unit_number,
              ru.first_name AS reporter_first_name, ru.last_name AS reporter_last_name,
              au.first_name AS assignee_first_name, au.last_name AS assignee_last_name
       FROM maintenance_tickets t
       INNER JOIN properties p ON p.id = t.property_id
       INNER JOIN units u ON u.id = t.unit_id
       INNER JOIN users ru ON ru.id = t.reported_by
       LEFT JOIN users au ON au.id = t.assigned_to
       WHERE t.id = ? LIMIT 1`,
      [ticketId],
    );
    if (rows.length === 0) {
      throw new AppError('Maintenance ticket not found', 404);
    }

    const [timeline] = await pool.execute(
      `SELECT tl.id, tl.author_id, tl.update_type, tl.old_status, tl.new_status,
              tl.message, tl.created_at,
              u.first_name, u.last_name, u.role
       FROM maintenance_timeline_logs tl
       INNER JOIN users u ON u.id = tl.author_id
       WHERE tl.ticket_id = ?
       ORDER BY tl.created_at ASC, tl.id ASC`,
      [ticketId],
    );

    const row = rows[0];
    return successResponse(res, 'Ticket retrieved', {
      ...mapTicketRow(row),
      propertyName: row.property_name,
      unitNumber: row.unit_number,
      reporterName: `${row.reporter_first_name} ${row.reporter_last_name}`.trim(),
      assigneeName: row.assignee_first_name
        ? `${row.assignee_first_name} ${row.assignee_last_name}`.trim()
        : null,
      timeline: timeline.map((entry) => ({
        id: Number(entry.id),
        authorId: Number(entry.author_id),
        authorName: `${entry.first_name} ${entry.last_name}`.trim(),
        authorRole: entry.role,
        updateType: entry.update_type,
        oldStatus: entry.old_status,
        newStatus: entry.new_status,
        message: entry.message,
        createdAt: entry.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ── Staff: PATCH status (acknowledge / start work / resolve) ───────────

export async function updateTicketStatus(req, res, next) {
  try {
    const ticketId = Number(req.ticket.id);
    const actorId = getUserId(req);
    const { status, message } = req.body;

    if (!STAFF_STATUS_TARGETS.includes(status)) {
      throw new AppError(
        `status must be one of: ${STAFF_STATUS_TARGETS.join(', ')} (reopen via POST /api/maintenance/:id/reopen)`,
        400,
      );
    }
    if (status === 'resolved' && typeof message !== 'string') {
      throw new AppError("A resolution message is required when setting status to 'resolved'", 400);
    }

    const extraSets = {};
    if (status === 'resolved') {
      extraSets.resolved_at = new Date();
      extraSets.resolved_by = actorId;
    }

    const ticket = await applyTransition({
      ticketId,
      actorId,
      toStatus: status,
      updateType: status === 'resolved' ? 'resolution' : 'status_change',
      message: message || (status === 'in_progress' ? 'Work started' : null),
      extraSets,
    });

    const typeByStatus = {
      acknowledged: 'ticket_acknowledged',
      in_progress: 'ticket_progress',
      resolved: 'ticket_resolved',
    };
    await safeNotify('ticket_status', () =>
      notifyUser(Number(ticket.reported_by), {
        type: typeByStatus[status],
        title:
          status === 'resolved'
            ? `Ticket resolved: ${ticket.title}`
            : status === 'acknowledged'
              ? `Ticket acknowledged: ${ticket.title}`
              : `Work started: ${ticket.title}`,
        body:
          status === 'resolved'
            ? 'Please review the resolution and confirm or reopen the ticket.'
            : 'Your maintenance ticket has been updated.',
        referenceType: 'ticket',
        referenceId: ticketId,
        // updated_at in the key: the same transition may legitimately
        // happen again later (e.g. reopen -> in_progress cycles).
        dedupeKey: `ticket_status:${ticketId}:${status}:${ticket.updated_at}`,
      }),
    );

    return successResponse(
      res,
      status === 'resolved'
        ? 'Ticket resolved'
        : status === 'acknowledged'
          ? 'Ticket acknowledged'
          : 'Ticket moved to in progress',
      mapTicketRow(ticket),
    );
  } catch (err) {
    next(err);
  }
}

// ── Staff: quote-dispatch (quote + assign + enter in_progress) ─────────

export async function quoteDispatch(req, res, next) {
  try {
    const ticketId = Number(req.ticket.id);
    const propertyId = Number(req.ticket.propertyId);
    const actorId = getUserId(req);
    const { quoteAmount, expectedResolutionDate } = req.body;

    if (typeof quoteAmount !== 'number' || !Number.isFinite(quoteAmount) || quoteAmount <= 0) {
      throw new AppError('quoteAmount must be a positive number (NGN)', 400);
    }
    if (quoteAmount > 9999999999.99) {
      throw new AppError('quoteAmount exceeds the maximum storable value', 400);
    }

    const assignment = parseAssignment(req.body);
    if (assignment.assigneeUserId !== null) {
      await assertInternalAssignee(propertyId, assignment.assigneeUserId);
    }

    let expectedDate = null;
    if (expectedResolutionDate !== undefined && expectedResolutionDate !== null) {
      if (!isValidDateString(expectedResolutionDate)) {
        throw new AppError('expectedResolutionDate must be YYYY-MM-DD', 400);
      }
      expectedDate = expectedResolutionDate.trim();
    }

    const conn = await pool.getConnection();
    let ticket;
    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute(
        'SELECT * FROM maintenance_tickets WHERE id = ? FOR UPDATE',
        [ticketId],
      );
      if (rows.length === 0) {
        throw new AppError('Maintenance ticket not found', 404);
      }
      const current = rows[0];

      if (current.status === 'in_progress') {
        throw new AppError('This ticket has already been dispatched', 409);
      }
      if (current.status === 'resolved') {
        throw new AppError('A resolved ticket must be reopened before dispatch', 409);
      }
      // current.status is now 'open' | 'acknowledged' | 'reopened'.
      // Dispatch owns its status path into in_progress: an 'open' ticket
      // is acknowledged first (its own timeline row), mirroring the
      // canTransition chain open -> acknowledged -> in_progress.
      const startStatus = current.status;
      const preStatus = startStatus === 'open' ? 'acknowledged' : startStatus;
      const assigneeLabel = assignment.assigneeUserId
        ? 'caretaker'
        : `external artisan ${assignment.artisanName}`;

      await conn.execute(
        `UPDATE maintenance_tickets
         SET status = 'in_progress',
             quote_amount = ?, quoted_at = CURRENT_TIMESTAMP, dispatched_at = CURRENT_TIMESTAMP,
             assigned_to = ?, external_artisan_name = ?, external_artisan_phone = ?,
             assigned_by = ?, assigned_at = CURRENT_TIMESTAMP,
             expected_resolution_date = COALESCE(?, expected_resolution_date),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [
          quoteAmount,
          assignment.assigneeUserId,
          assignment.artisanName,
          assignment.artisanPhone,
          actorId,
          expectedDate,
          ticketId,
        ],
      );

      if (startStatus === 'open') {
        await conn.execute(
          `INSERT INTO maintenance_timeline_logs
             (ticket_id, author_id, update_type, old_status, new_status, message)
           VALUES (?, ?, 'status_change', 'open', 'acknowledged', 'Acknowledged on dispatch')`,
          [ticketId, actorId],
        );
      }

      await conn.execute(
        `INSERT INTO maintenance_timeline_logs
           (ticket_id, author_id, update_type, old_status, new_status, message)
         VALUES (?, ?, 'quote_dispatch', ?, 'in_progress', ?)`,
        [
          ticketId,
          actorId,
          preStatus,
          `Quoted NGN ${quoteAmount.toFixed(2)}; dispatched to ${assigneeLabel}` +
            (expectedDate ? `; expected resolution ${expectedDate}` : ''),
        ],
      );

      const [updated] = await conn.execute(
        'SELECT * FROM maintenance_tickets WHERE id = ? LIMIT 1',
        [ticketId],
      );
      ticket = updated[0];

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    await safeNotify('ticket_dispatch', async () => {
      if (assignment.assigneeUserId) {
        await notifyUser(assignment.assigneeUserId, {
          type: 'ticket_assigned',
          title: `Assigned: ${ticket.title}`,
          body: expectedDate
            ? `Quoted NGN ${quoteAmount.toFixed(2)}; expected resolution ${expectedDate}.`
            : `Quoted NGN ${quoteAmount.toFixed(2)}.`,
          referenceType: 'ticket',
          referenceId: ticketId,
          // Repeatable: a ticket can be dispatched again after a reopen.
          dedupeKey: null,
        });
      }
      if (Number(ticket.reported_by) !== Number(assignment.assigneeUserId)) {
        await notifyUser(Number(ticket.reported_by), {
          type: 'ticket_dispatched',
          title: `Technician dispatched: ${ticket.title}`,
          body: assignment.assigneeUserId
            ? 'A caretaker has been assigned to your ticket.'
            : `An external artisan (${assignment.artisanName}) has been dispatched.`,
          referenceType: 'ticket',
          referenceId: ticketId,
          dedupeKey: `ticket_dispatched:${ticketId}:${ticket.dispatched_at}`,
        });
      }
    });

    return successResponse(res, 'Quote recorded and technician dispatched', mapTicketRow(ticket));
  } catch (err) {
    next(err);
  }
}

// ── Staff: direct assignment (extra requirement) ───────────────────────
// Same as quote-dispatch minus the quote: assigns someone and enters
// in_progress ("Technician Assigned").

export async function assignTicket(req, res, next) {
  try {
    const ticketId = Number(req.ticket.id);
    const propertyId = Number(req.ticket.propertyId);
    const actorId = getUserId(req);
    const { expectedResolutionDate } = req.body;

    const assignment = parseAssignment(req.body);
    if (assignment.assigneeUserId !== null) {
      await assertInternalAssignee(propertyId, assignment.assigneeUserId);
    }

    let expectedDate = null;
    if (expectedResolutionDate !== undefined && expectedResolutionDate !== null) {
      if (!isValidDateString(expectedResolutionDate)) {
        throw new AppError('expectedResolutionDate must be YYYY-MM-DD', 400);
      }
      expectedDate = expectedResolutionDate.trim();
    }

    const conn = await pool.getConnection();
    let ticket;
    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute(
        'SELECT * FROM maintenance_tickets WHERE id = ? FOR UPDATE',
        [ticketId],
      );
      if (rows.length === 0) {
        throw new AppError('Maintenance ticket not found', 404);
      }
      const current = rows[0];

      if (current.status === 'resolved') {
        throw new AppError('A resolved ticket must be reopened before reassignment', 409);
      }
      // 'open' | 'acknowledged' | 'reopened' move to in_progress;
      // 'in_progress' just gets a new assignee.
      const startStatus = current.status;

      await conn.execute(
        `UPDATE maintenance_tickets
         SET status = 'in_progress',
             assigned_to = ?, external_artisan_name = ?, external_artisan_phone = ?,
             assigned_by = ?, assigned_at = CURRENT_TIMESTAMP,
             expected_resolution_date = COALESCE(?, expected_resolution_date),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [
          assignment.assigneeUserId,
          assignment.artisanName,
          assignment.artisanPhone,
          actorId,
          expectedDate,
          ticketId,
        ],
      );

      if (startStatus !== 'in_progress') {
        if (startStatus === 'open') {
          await conn.execute(
            `INSERT INTO maintenance_timeline_logs
               (ticket_id, author_id, update_type, old_status, new_status, message)
             VALUES (?, ?, 'status_change', 'open', 'acknowledged', 'Acknowledged on assignment')`,
            [ticketId, actorId],
          );
        }
        await conn.execute(
          `INSERT INTO maintenance_timeline_logs
             (ticket_id, author_id, update_type, old_status, new_status, message)
           VALUES (?, ?, 'status_change', ?, 'in_progress', 'Technician assigned - work starting')`,
          [ticketId, actorId, startStatus === 'open' ? 'acknowledged' : startStatus],
        );
      }

      const message = assignment.assigneeUserId
        ? 'Assigned to caretaker'
        : `Assigned to external artisan: ${assignment.artisanName}`;
      await conn.execute(
        `INSERT INTO maintenance_timeline_logs
           (ticket_id, author_id, update_type, message)
         VALUES (?, ?, 'assignment', ?)`,
        [ticketId, actorId, message],
      );

      const [updated] = await conn.execute(
        'SELECT * FROM maintenance_tickets WHERE id = ? LIMIT 1',
        [ticketId],
      );
      ticket = updated[0];

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    await safeNotify('ticket_assign', async () => {
      if (assignment.assigneeUserId) {
        await notifyUser(assignment.assigneeUserId, {
          type: 'ticket_assigned',
          title: `Assigned: ${ticket.title}`,
          body: expectedDate
            ? `Expected resolution: ${expectedDate}`
            : 'You have been assigned a maintenance ticket.',
          referenceType: 'ticket',
          referenceId: ticketId,
          dedupeKey: null,
        });
      }
      if (Number(ticket.reported_by) !== Number(assignment.assigneeUserId)) {
        await notifyUser(Number(ticket.reported_by), {
          type: 'ticket_progress',
          title: `Your ticket is being handled: ${ticket.title}`,
          body: assignment.assigneeUserId
            ? 'A caretaker has been assigned to your ticket.'
            : `An external artisan (${assignment.artisanName}) has been assigned.`,
          referenceType: 'ticket',
          referenceId: ticketId,
          dedupeKey: `ticket_assigned_reporter:${ticketId}:${ticket.assigned_at}`,
        });
      }
    });

    return successResponse(res, 'Ticket assigned', mapTicketRow(ticket));
  } catch (err) {
    next(err);
  }
}

// ── Tenant: confirm or reopen a resolution (extras) ────────────────────

export async function confirmResolution(req, res, next) {
  try {
    const ticketId = Number(req.ticket.id);
    const actorId = getUserId(req);

    const conn = await pool.getConnection();
    let ticket;
    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute(
        'SELECT * FROM maintenance_tickets WHERE id = ? FOR UPDATE',
        [ticketId],
      );
      if (rows.length === 0) {
        throw new AppError('Maintenance ticket not found', 404);
      }
      if (rows[0].status !== 'resolved') {
        throw new AppError('Only a resolved ticket can be confirmed', 409);
      }

      await conn.execute(
        `UPDATE maintenance_tickets
         SET confirmed_at = CURRENT_TIMESTAMP, confirmed_by = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [actorId, ticketId],
      );

      await conn.execute(
        `INSERT INTO maintenance_timeline_logs
           (ticket_id, author_id, update_type, message)
         VALUES (?, ?, 'confirmation', 'Tenant confirmed the resolution')`,
        [ticketId, actorId],
      );

      const [updated] = await conn.execute(
        'SELECT * FROM maintenance_tickets WHERE id = ? LIMIT 1',
        [ticketId],
      );
      ticket = updated[0];

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    await safeNotify('ticket_confirm', async () => {
      const recipients = await getMaintenanceRecipients(Number(ticket.property_id));
      if (recipients.length === 0) return;
      await notifyUsers(recipients, {
        type: 'ticket_confirmed',
        title: `Ticket confirmed: ${ticket.title}`,
        body: 'The tenant confirmed the resolution. Ticket is closed.',
        referenceType: 'ticket',
        referenceId: ticketId,
        // confirmed_at in the key: confirm can follow a later re-resolve.
        dedupeKey: `ticket_confirmed:${ticketId}:${ticket.confirmed_at}`,
      });
    });

    return successResponse(res, 'Resolution confirmed', mapTicketRow(ticket));
  } catch (err) {
    next(err);
  }
}

export async function reopenTicket(req, res, next) {
  try {
    const ticketId = Number(req.ticket.id);
    const actorId = getUserId(req);
    const { reason } = req.body;

    if (typeof reason !== 'string' || !reason.trim()) {
      throw new AppError('A reason is required to reopen a ticket', 400);
    }

    const ticket = await applyTransition({
      ticketId,
      actorId,
      toStatus: 'reopened',
      updateType: 'reopening',
      message: `Reopened: ${reason.trim()}`,
      extraSets: {
        reopened_at: new Date(),
        reopen_reason: reason.trim(),
      },
    });

    await safeNotify('ticket_reopen', async () => {
      const recipients = await getMaintenanceRecipients(Number(ticket.property_id));
      if (recipients.length > 0) {
        await notifyUsers(recipients, {
          type: 'ticket_reopened',
          title: `Ticket reopened: ${ticket.title}`,
          body: `Reason: ${reason.trim()}`,
          referenceType: 'ticket',
          referenceId: ticketId,
          // reopened_at in the key: a ticket can be reopened many times.
          dedupeKey: `ticket_reopened:${ticketId}:${ticket.reopened_at}`,
        });
      }
      if (ticket.assigned_to) {
        await notifyUser(Number(ticket.assigned_to), {
          type: 'ticket_reopened',
          title: `Ticket reopened: ${ticket.title}`,
          body: `Reason: ${reason.trim()}`,
          referenceType: 'ticket',
          referenceId: ticketId,
          dedupeKey: `ticket_reopened_assignee:${ticketId}:${ticket.reopened_at}`,
        });
      }
    });

    return successResponse(res, 'Ticket reopened', mapTicketRow(ticket));
  } catch (err) {
    next(err);
  }
}

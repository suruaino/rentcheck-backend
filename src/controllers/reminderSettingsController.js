// Stage 5: the landlord's Automated Reminders Engine settings
// (flat GET/PATCH /api/reminders/settings, caller-scoped).
//
// Each landlord owns exactly one row (UNIQUE user_id). The first GET
// returns application-supplied defaults WITHOUT writing a row; PATCH
// upserts. MySQL cannot default JSON columns portably, so the defaults
// live here:
//   reminder_days: [30, 20, 15, 7, 3]  (days before each rent due date)
//   channels:      { in_app: true, email: true, whatsapp: false }

import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { successResponse } from '../utils/response.js';
import { parseJsonColumn } from '../utils/parseJson.js';

const DEFAULT_REMINDER_DAYS = [30, 20, 15, 7, 3];
const DEFAULT_CHANNELS = { in_app: true, email: true, whatsapp: false };

function getUserId(req) {
  return req.user?.id ?? req.user?.userId;
}

function serializeSettings(row) {
  return {
    reminderDays: parseJsonColumn(row.reminder_days, DEFAULT_REMINDER_DAYS),
    overdueEnabled: Boolean(row.overdue_enabled),
    renewalEnabled: Boolean(row.renewal_enabled),
    channels: parseJsonColumn(row.channels, DEFAULT_CHANNELS),
    updatedAt: row.updated_at ?? null,
    createdAt: row.created_at ?? null,
  };
}

function defaultSettings() {
  return {
    reminderDays: [...DEFAULT_REMINDER_DAYS],
    overdueEnabled: true,
    renewalEnabled: true,
    channels: { ...DEFAULT_CHANNELS },
    updatedAt: null,
    createdAt: null,
    isDefault: true,
  };
}

async function loadRow(userId) {
  const [rows] = await pool.execute('SELECT * FROM reminder_settings WHERE user_id = ? LIMIT 1', [
    userId,
  ]);
  return rows.length > 0 ? rows[0] : null;
}

export async function getSettings(req, res, next) {
  try {
    const userId = getUserId(req);
    const row = await loadRow(userId);

    return successResponse(
      res,
      'Reminder settings retrieved',
      row ? { ...serializeSettings(row), isDefault: false } : defaultSettings(),
    );
  } catch (err) {
    next(err);
  }
}

function validateReminderDays(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AppError('reminderDays must be a non-empty array of day numbers', 400);
  }
  const days = value.map((raw) => Number(raw));
  if (days.some((day) => !Number.isInteger(day) || day < 0 || day > 365)) {
    throw new AppError('reminderDays entries must be integers between 0 and 365', 400);
  }
  const unique = [...new Set(days)].sort((a, b) => b - a);
  if (unique.length > 20) {
    throw new AppError('reminderDays supports at most 20 milestones', 400);
  }
  return unique;
}

function validateChannels(value) {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('channels must be an object', 400);
  }
  const channels = { ...DEFAULT_CHANNELS };
  for (const key of Object.keys(DEFAULT_CHANNELS)) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'boolean') {
        throw new AppError(`channels.${key} must be a boolean`, 400);
      }
      channels[key] = value[key];
    }
  }
  const unknown = Object.keys(value).filter((key) => !(key in DEFAULT_CHANNELS));
  if (unknown.length > 0) {
    throw new AppError(`Unknown channel(s): ${unknown.join(', ')}`, 400);
  }
  // The engine needs at least one deliverable channel; whatsapp is not
  // wired to a provider yet, so in_app or email must stay on.
  if (!channels.in_app && !channels.email) {
    throw new AppError('At least one of channels.in_app / channels.email must be true', 400);
  }
  return channels;
}

// PATCH /api/reminders/settings - partial update, upserted.
export async function updateSettings(req, res, next) {
  try {
    const userId = getUserId(req);
    const body = req.body ?? {};

    const known = ['reminderDays', 'overdueEnabled', 'renewalEnabled', 'channels'];
    const unknown = Object.keys(body).filter((key) => !known.includes(key));
    if (unknown.length > 0) {
      throw new AppError(`Unknown field(s): ${unknown.join(', ')}`, 400);
    }
    if (Object.keys(body).length === 0) {
      throw new AppError('Provide at least one setting to update', 400);
    }

    const existing = await loadRow(userId);
    const current = existing
      ? serializeSettings(existing)
      : {
          ...defaultSettings(),
        };

    const reminderDays =
      body.reminderDays !== undefined
        ? validateReminderDays(body.reminderDays)
        : current.reminderDays;

    let overdueEnabled = current.overdueEnabled;
    if (body.overdueEnabled !== undefined) {
      if (typeof body.overdueEnabled !== 'boolean') {
        throw new AppError('overdueEnabled must be a boolean', 400);
      }
      overdueEnabled = body.overdueEnabled;
    }

    let renewalEnabled = current.renewalEnabled;
    if (body.renewalEnabled !== undefined) {
      if (typeof body.renewalEnabled !== 'boolean') {
        throw new AppError('renewalEnabled must be a boolean', 400);
      }
      renewalEnabled = body.renewalEnabled;
    }

    const channels =
      body.channels !== undefined ? validateChannels(body.channels) : current.channels;

    await pool.execute(
      `INSERT INTO reminder_settings (user_id, reminder_days, overdue_enabled, renewal_enabled, channels)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         reminder_days = VALUES(reminder_days),
         overdue_enabled = VALUES(overdue_enabled),
         renewal_enabled = VALUES(renewal_enabled),
         channels = VALUES(channels)`,
      [
        userId,
        JSON.stringify(reminderDays),
        overdueEnabled ? 1 : 0,
        renewalEnabled ? 1 : 0,
        JSON.stringify(channels),
      ],
    );

    const row = await loadRow(userId);
    return successResponse(res, 'Reminder settings saved', {
      ...serializeSettings(row),
      isDefault: false,
    });
  } catch (err) {
    next(err);
  }
}

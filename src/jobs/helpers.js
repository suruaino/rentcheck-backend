// Stage 5: shared helpers for the scheduled reminder jobs.
//
// Every job resolves the LANDLORD's reminder_settings for the property
// (one row per landlord, defaults when absent) and dispatches through
// the same channel rules:
//   channels.in_app (default true) -> notifications row (the record,
//                                     deduped by (user_id, dedupe_key))
//   channels.email   (default true) -> email, only when the row was new
//                                      (or when in_app is off) and the
//                                      user's own preference allows it.

import pool from '../config/db.js';
import { notifyUser, sendEmailToUser } from '../services/notificationService.js';
import { parseJsonColumn } from '../utils/parseJson.js';

export const DEFAULT_REMINDER_DAYS = [30, 20, 15, 7, 3];
export const DEFAULT_CHANNELS = { in_app: true, email: true, whatsapp: false };

// mysql2 returns DATE columns as Date objects at local midnight.
// Format with local getters so a UTC conversion can't shift the day.
export function toIsoDate(value) {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

// Whole days from `fromDate` to `toDate` (both YYYY-MM-DD).
export function daysBetween(fromDate, toDate) {
  const ms = new Date(`${toDate}T00:00:00Z`) - new Date(`${fromDate}T00:00:00Z`);
  return Math.round(ms / 86400000);
}

// The reminder settings that govern a property, resolved through its
// landlord. Missing row / malformed JSON falls back to defaults, so the
// engine works before anyone ever opens the settings screen.
export async function getLandlordSettings(landlordId) {
  const fallback = {
    reminderDays: [...DEFAULT_REMINDER_DAYS],
    overdueEnabled: true,
    renewalEnabled: true,
    channels: { ...DEFAULT_CHANNELS },
  };

  if (!landlordId) return fallback;

  try {
    const [rows] = await pool.execute(
      'SELECT reminder_days, overdue_enabled, renewal_enabled, channels FROM reminder_settings WHERE user_id = ? LIMIT 1',
      [landlordId],
    );
    if (rows.length === 0) return fallback;

    const row = rows[0];
    let reminderDays = fallback.reminderDays;
    let channels = fallback.channels;
    const parsedDays = parseJsonColumn(row.reminder_days, null);
    if (Array.isArray(parsedDays) && parsedDays.length > 0) {
      reminderDays = parsedDays.map((day) => Number(day)).filter(Number.isInteger);
    }
    const parsedChannels = parseJsonColumn(row.channels, null);
    if (parsedChannels && typeof parsedChannels === 'object') {
      channels = { ...DEFAULT_CHANNELS, ...parsedChannels };
    }

    return {
      reminderDays,
      overdueEnabled: Boolean(row.overdue_enabled),
      renewalEnabled: Boolean(row.renewal_enabled),
      channels,
    };
  } catch (err) {
    console.error(`[cron] settings load failed for landlord=${landlordId}:`, err.message);
    return fallback;
  }
}

// One dispatch path for every job. Never throws: a notification problem
// must not abort the rest of the run.
export async function dispatchNotification(userId, rowOpts, email, channels) {
  try {
    const inApp = channels.in_app !== false;
    const emailOn = channels.email !== false;

    if (inApp) {
      const result = await notifyUser(userId, rowOpts);
      if (result.inserted && emailOn && email) {
        const emailResult = await sendEmailToUser(userId, email);
        return { inserted: true, emailed: emailResult.sent };
      }
      return { inserted: result.inserted, emailed: false };
    }

    if (emailOn && email) {
      const emailResult = await sendEmailToUser(userId, email);
      return { inserted: false, emailed: emailResult.sent };
    }
    return { inserted: false, emailed: false };
  } catch (err) {
    console.error(`[cron] dispatch failed user=${userId} type=${rowOpts?.type}:`, err.message);
    return { inserted: false, emailed: false, error: err.message };
  }
}

// The verified-payment guard, shared by reminders + overdue alerts:
// a schedule is only "unpaid" while VERIFIED payments against it stay
// below total_due. Pending/rejected payments do NOT count.
export const NO_VERIFIED_COVER = `
  AND rs.amount_paid < rs.total_due
  AND COALESCE(
        (SELECT SUM(pay.amount) FROM payments pay
          WHERE pay.rent_schedule_id = rs.id AND pay.status = 'VERIFIED'),
        0
      ) < rs.total_due`;

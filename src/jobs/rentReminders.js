// Stage 5: daily rent reminder job.
//
// Reminds the TENANT of each upcoming rent schedule whose days-left
// exactly matches one of the landlord's reminder_days milestones
// (default [30, 20, 15, 7, 3] - each one-shot via dedupe_key).
//
// Guards against FALSE UNPAID REMINDERS - a schedule is only reminded
// when, at send time:
//   * it is rent, still pending/partial, and amount_paid < total_due, AND
//   * no VERIFIED payment covers it (checked against payments directly,
//     not just the cached schedule status).
// The unique (user_id, dedupe_key) on notifications is the second line
// of defence: even if the job ran twice, each tenant gets one email.

import pool from '../config/db.js';
import {
  toIsoDate,
  daysBetween,
  getLandlordSettings,
  dispatchNotification,
  NO_VERIFIED_COVER,
} from './helpers.js';
import { rentReminderEmail } from '../services/emailTemplates.js';

export async function runRentReminders() {
  const today = toIsoDate(new Date());

  const [schedules] = await pool.execute(
    `SELECT rs.id, rs.tenancy_id, rs.due_date, rs.total_due,
            t.tenant_id, t.property_id,
            p.name AS property_name, p.landlord_id,
            u.unit_number
     FROM rent_schedules rs
     INNER JOIN tenancies t ON t.id = rs.tenancy_id
     INNER JOIN properties p ON p.id = t.property_id
     LEFT JOIN units u ON u.id = t.unit_id
     WHERE rs.item_type = 'rent'
       AND rs.status IN ('pending', 'partial')
       AND rs.due_date >= CURDATE()
       ${NO_VERIFIED_COVER}
     ORDER BY rs.due_date ASC`,
  );

  const settingsCache = new Map();
  let reminded = 0;
  let skipped = 0;

  for (const row of schedules) {
    try {
      const daysLeft = daysBetween(today, toIsoDate(row.due_date));

      let settings = settingsCache.get(row.landlord_id);
      if (!settings) {
        settings = await getLandlordSettings(row.landlord_id);
        settingsCache.set(row.landlord_id, settings);
      }

      if (!settings.reminderDays.includes(daysLeft)) {
        skipped += 1;
        continue;
      }

      const amount = Number(row.total_due).toLocaleString('en-NG', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

      const result = await dispatchNotification(
        Number(row.tenant_id),
        {
          type: 'rent_reminder',
          title:
            daysLeft === 0
              ? `Rent due today: ${row.property_name}`
              : `Rent due in ${daysLeft} day${daysLeft === 1 ? '' : 's'}: ${row.property_name}`,
          body: `NGN ${amount} is due on ${toIsoDate(row.due_date)}.`,
          referenceType: 'rent_schedule',
          referenceId: Number(row.id),
          // Milestone in the key: 30/20/15/7/3 are each one-shot.
          dedupeKey: `rent_reminder:${row.id}:${daysLeft}`,
        },
        rentReminderEmail({
          tenancyId: Number(row.tenancy_id),
          propertyName: row.property_name,
          unitNumber: row.unit_number,
          amount,
          dueDate: toIsoDate(row.due_date),
          daysLeft,
        }),
        settings.channels,
      );

      if (result.inserted) reminded += 1;
    } catch (err) {
      console.error(`[cron] rentReminders schedule=${row.id} failed:`, err.message);
    }
  }

  console.log(
    `[cron] rentReminders: ${reminded} reminded, ${skipped} not at a milestone, ${schedules.length} checked`,
  );
  return { checked: schedules.length, reminded, skipped };
}

// Stage 5: daily overdue rent alert job.
//
// Runs after rent reminders. Same false-reminder guards: a schedule only
// alerts when it is past due, still not fully paid, and no VERIFIED
// payment covers it. dedupe_key makes each alert one-shot per schedule.
//
// Audience: the TENANT plus the property's LANDLORD (their own
// overdue_enabled switch gates the whole property's alerting).

import pool from '../config/db.js';
import {
  toIsoDate,
  daysBetween,
  getLandlordSettings,
  dispatchNotification,
  NO_VERIFIED_COVER,
} from './helpers.js';
import { overdueRentEmail } from '../services/emailTemplates.js';

export async function runOverdueAlerts() {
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
       AND rs.status IN ('pending', 'partial', 'overdue')
       AND rs.due_date < CURDATE()
       ${NO_VERIFIED_COVER}
     ORDER BY rs.due_date ASC`,
  );

  const settingsCache = new Map();
  let alerted = 0;
  let skipped = 0;

  for (const row of schedules) {
    try {
      let settings = settingsCache.get(row.landlord_id);
      if (!settings) {
        settings = await getLandlordSettings(row.landlord_id);
        settingsCache.set(row.landlord_id, settings);
      }

      if (!settings.overdueEnabled) {
        skipped += 1;
        continue;
      }

      const daysOverdue = daysBetween(toIsoDate(row.due_date), today);
      const amount = Number(row.total_due).toLocaleString('en-NG', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const emailPayload = overdueRentEmail({
        tenancyId: Number(row.tenancy_id),
        propertyName: row.property_name,
        unitNumber: row.unit_number,
        amount,
        dueDate: toIsoDate(row.due_date),
        daysOverdue,
      });

      const rowOpts = {
        type: 'overdue_rent',
        title: `Rent overdue: ${row.property_name}`,
        body: `NGN ${amount} was due on ${toIsoDate(row.due_date)} (${daysOverdue} day${
          daysOverdue === 1 ? '' : 's'
        } overdue).`,
        referenceType: 'rent_schedule',
        referenceId: Number(row.id),
        // One-shot per schedule: the alert fires once, not daily.
        dedupeKey: `overdue_rent:${row.id}`,
      };

      const tenantResult = await dispatchNotification(
        Number(row.tenant_id),
        rowOpts,
        emailPayload,
        settings.channels,
      );

      // The landlord gets their own copy (own dedupe row).
      if (row.landlord_id && Number(row.landlord_id) !== Number(row.tenant_id)) {
        await dispatchNotification(
          Number(row.landlord_id),
          { ...rowOpts, dedupeKey: `overdue_rent_landlord:${row.id}` },
          emailPayload,
          settings.channels,
        );
      }

      if (tenantResult.inserted) alerted += 1;
    } catch (err) {
      console.error(`[cron] overdueAlerts schedule=${row.id} failed:`, err.message);
    }
  }

  console.log(`[cron] overdueAlerts: ${alerted} alerted, ${schedules.length} checked`);
  return { checked: schedules.length, alerted, skipped };
}

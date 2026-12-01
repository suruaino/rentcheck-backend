// Stage 5: lease renewal alert job.
//
// Alerts both the TENANT and the LANDLORD when an active tenancy's
// end_date falls within the renewal window (RENEWAL_WINDOW_DAYS,
// default 30). dedupe_key is per tenancy per window end-date so the
// alert fires once, not daily. The landlord's renewal_enabled switch
// gates the property.

import pool from '../config/db.js';
import { toIsoDate, daysBetween, getLandlordSettings, dispatchNotification } from './helpers.js';
import { renewalAlertEmail } from '../services/emailTemplates.js';

export async function runRenewalAlerts() {
  const windowDays = Math.max(Number(process.env.RENEWAL_WINDOW_DAYS) || 30, 1);
  const today = toIsoDate(new Date());

  const [tenancies] = await pool.execute(
    `SELECT t.id, t.tenant_id, t.property_id, t.end_date,
            p.name AS property_name, p.landlord_id,
            u.unit_number
     FROM tenancies t
     INNER JOIN properties p ON p.id = t.property_id
     LEFT JOIN units u ON u.id = t.unit_id
     WHERE t.status = 'active'
       AND t.end_date IS NOT NULL
       AND t.end_date >= CURDATE()
       AND t.end_date <= DATE_ADD(CURDATE(), INTERVAL ? DAY)
     ORDER BY t.end_date ASC`,
    [windowDays],
  );

  const settingsCache = new Map();
  let alerted = 0;
  let skipped = 0;

  for (const row of tenancies) {
    try {
      let settings = settingsCache.get(row.landlord_id);
      if (!settings) {
        settings = await getLandlordSettings(row.landlord_id);
        settingsCache.set(row.landlord_id, settings);
      }

      if (!settings.renewalEnabled) {
        skipped += 1;
        continue;
      }

      const endDate = toIsoDate(row.end_date);
      const daysLeft = daysBetween(today, endDate);

      const base = {
        tenancyId: Number(row.id),
        propertyName: row.property_name,
        unitNumber: row.unit_number,
        endDate,
        daysLeft,
      };
      const rowOpts = {
        type: 'lease_renewal',
        title: `Lease ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'}: ${row.property_name}`,
        body: `The tenancy ends on ${endDate}. Start the renewal conversation.`,
        referenceType: 'tenancy',
        referenceId: Number(row.id),
        // Per tenancy per window: one alert for this end date.
        dedupeKey: `renewal:${row.id}:${endDate}`,
      };

      const tenantResult = await dispatchNotification(
        Number(row.tenant_id),
        rowOpts,
        renewalAlertEmail({ ...base, recipientRole: 'tenant' }),
        settings.channels,
      );

      if (row.landlord_id && Number(row.landlord_id) !== Number(row.tenant_id)) {
        await dispatchNotification(
          Number(row.landlord_id),
          // Separate key so both sides get their own inbox row.
          { ...rowOpts, dedupeKey: `renewal_landlord:${row.id}:${endDate}` },
          renewalAlertEmail({ ...base, recipientRole: 'landlord' }),
          settings.channels,
        );
      }

      if (tenantResult.inserted) alerted += 1;
    } catch (err) {
      console.error(`[cron] renewalAlerts tenancy=${row.id} failed:`, err.message);
    }
  }

  console.log(`[cron] renewalAlerts: ${alerted} alerted, ${tenancies.length} checked`);
  return { checked: tenancies.length, alerted, skipped };
}

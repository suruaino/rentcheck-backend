// Stage 5 integration SEED (manual - NOT run by node --test).
//
// Creates an idempotent fixture set for the E2E pass:
//   landlord@e2e.test / tenant@e2e.test  (password: Password123!)
//   one property, one unit, one active tenancy ending in 20 days
//   two rent schedules: due in 7 days (pending) and 2 days ago (overdue)
//
// Run:  node tests/integration-seed.js
import bcrypt from 'bcryptjs';
import pool from '../src/config/db.js';

const PASSWORD = 'Password123!';
const LANDLORD_EMAIL = 'landlord@e2e.test';
const TENANT_EMAIL = 'tenant@e2e.test';
const PROPERTY_NAME = 'E2E Test Property';

function isoPlusDays(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function q(sql, params = []) {
  const [result] = await pool.query(sql, params);
  return result;
}

async function cleanup() {
  // FK-safe order, scoped to the fixture only.
  await q("DELETE FROM payments WHERE transaction_ref LIKE 'E2E-%'");
  await q(
    `DELETE FROM conversations
     WHERE tenant_id IN (SELECT id FROM users WHERE email LIKE '%@e2e.test')`,
  );
  await q(
    `DELETE FROM notice_acknowledgements
     WHERE notice_id IN (
       SELECT id FROM notices_announcements
       WHERE property_id IN (SELECT id FROM properties WHERE name = ?))`,
    [PROPERTY_NAME],
  );
  await q(
    `DELETE FROM notices_announcements
     WHERE property_id IN (SELECT id FROM properties WHERE name = ?)`,
    [PROPERTY_NAME],
  );
  await q(
    `DELETE FROM maintenance_timeline_logs
     WHERE ticket_id IN (
       SELECT id FROM maintenance_tickets
       WHERE property_id IN (SELECT id FROM properties WHERE name = ?))`,
    [PROPERTY_NAME],
  );
  await q(
    `DELETE FROM maintenance_tickets
     WHERE property_id IN (SELECT id FROM properties WHERE name = ?)`,
    [PROPERTY_NAME],
  );
  await q(`DELETE FROM notifications WHERE user_id IN
            (SELECT id FROM users WHERE email LIKE '%@e2e.test')`);
  await q(`DELETE FROM rent_schedules WHERE tenancy_id IN
            (SELECT id FROM tenancies WHERE tenant_id IN
              (SELECT id FROM users WHERE email LIKE '%@e2e.test'))`);
  await q(`DELETE FROM tenancies WHERE tenant_id IN
            (SELECT id FROM users WHERE email LIKE '%@e2e.test')`);
  await q(
    `DELETE FROM units WHERE property_id IN
            (SELECT id FROM properties WHERE name = ?)`,
    [PROPERTY_NAME],
  );
  await q(`DELETE FROM properties WHERE name = ?`, [PROPERTY_NAME]);
  await q(`DELETE FROM reminder_settings WHERE user_id IN
            (SELECT id FROM users WHERE email LIKE '%@e2e.test')`);
  await q(`DELETE FROM audit_logs WHERE user_id IN
            (SELECT id FROM users WHERE email LIKE '%@e2e.test')`);
  await q(`DELETE FROM user_preferences WHERE user_id IN
            (SELECT id FROM users WHERE email LIKE '%@e2e.test')`);
  await q(`DELETE FROM users WHERE email LIKE '%@e2e.test'`);
}

async function main() {
  await cleanup();

  const hash = bcrypt.hashSync(PASSWORD, 10);

  const landlordId = (
    await q(
      `INSERT INTO users (first_name, last_name, email, password_hash, role,
                          account_status, email_verified_at)
       VALUES ('E2E', 'Landlord', ?, ?, 'landlord', 'active', NOW())`,
      [LANDLORD_EMAIL, hash],
    )
  ).insertId;

  const tenantId = (
    await q(
      `INSERT INTO users (first_name, last_name, email, password_hash, role,
                          account_status, email_verified_at)
       VALUES ('E2E', 'Tenant', ?, ?, 'tenant', 'active', NOW())`,
      [TENANT_EMAIL, hash],
    )
  ).insertId;

  const propertyId = (
    await q(
      `INSERT INTO properties (owner_id, landlord_id, name, address, city, state, rent_per_unit)
       VALUES (?, ?, ?, '1 E2E Avenue', 'Lagos', 'Lagos', 250000)`,
      [landlordId, landlordId, PROPERTY_NAME],
    )
  ).insertId;

  const unitId = (
    await q(
      `INSERT INTO units (property_id, unit_number, rent_amount, occupancy_status)
       VALUES (?, 'U1', 250000, 'occupied')`,
      [propertyId],
    )
  ).insertId;

  const tenancyId = (
    await q(
      `INSERT INTO tenancies (agreement_ref, tenant_id, property_id, unit_id,
                              rent_amount, payment_frequency, start_date, end_date, status)
       VALUES ('E2E-TEN-1', ?, ?, ?, 250000, 'monthly', ?, ?, 'active')`,
      [tenantId, propertyId, unitId, isoPlusDays(-60), isoPlusDays(20)],
    )
  ).insertId;

  const dueSoonId = (
    await q(
      `INSERT INTO rent_schedules (tenancy_id, item_type, billing_cycle, due_date, total_due, status)
       VALUES (?, 'rent', 'monthly', ?, 250000, 'pending')`,
      [tenancyId, isoPlusDays(7)],
    )
  ).insertId;

  const overdueId = (
    await q(
      `INSERT INTO rent_schedules (tenancy_id, item_type, billing_cycle, due_date, total_due, status)
       VALUES (?, 'rent', 'monthly', ?, 100000, 'overdue')`,
      [tenancyId, isoPlusDays(-2)],
    )
  ).insertId;

  console.log(
    JSON.stringify(
      {
        landlordId,
        tenantId,
        propertyId,
        unitId,
        tenancyId,
        dueSoonId,
        overdueId,
        dueSoonDate: isoPlusDays(7),
        overdueDate: isoPlusDays(-2),
        endDate: isoPlusDays(20),
      },
      null,
      2,
    ),
  );

  await pool.end();
}

main().catch(async (err) => {
  console.error('SEED FAILED:', err.message);
  // Always release the pool: a failed seed must exit, not hang.
  try {
    await pool.end();
  } catch {
    // ignore
  }
  process.exit(1);
});

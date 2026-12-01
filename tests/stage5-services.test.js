// Stage 5: service-layer tests - contracts, templates, helpers and full
// offline runs of the three cron jobs, all against a MOCKED pool.
// No database and no network: sendEmail's network path is only ever
// reached with the API key removed, which returns before any request.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import pool from '../src/config/db.js';
import {
  notifyUser,
  notifyUsers,
  sendEmailToUser,
  notifyUserAndEmail,
  getMaintenanceRecipients,
} from '../src/services/notificationService.js';
import { sendEmail } from '../src/services/emailService.js';
import { daysBetween, toIsoDate, getLandlordSettings } from '../src/jobs/helpers.js';
import { parseJsonColumn } from '../src/utils/parseJson.js';
import {
  rentReminderEmail,
  overdueRentEmail,
  renewalAlertEmail,
  noticePublishedEmail,
} from '../src/services/emailTemplates.js';
import { runRentReminders } from '../src/jobs/rentReminders.js';
import { runOverdueAlerts } from '../src/jobs/overdueAlerts.js';
import { runRenewalAlerts } from '../src/jobs/renewalAlerts.js';

// ── Mock pool plumbing ─────────────────────────────────────────────────

const originalQuery = pool.query;
const originalExecute = pool.execute;
let calls = [];
let router = () => undefined;

function installMock(routerFn) {
  router = routerFn;
  const mockFn = async (sql, params) => {
    calls.push({ sql, params });
    const out = router(sql, params);
    if (out instanceof Error) throw out;
    // mysql2 returns [rows|OkPacket, fields]; callers destructure the
    // first element either way.
    return [out === undefined ? [] : out, []];
  };
  pool.query = mockFn;
  pool.execute = mockFn;
}

before(() => {
  installMock(() => undefined);
});

after(() => {
  pool.query = originalQuery;
  pool.execute = originalExecute;
});

// Temporarily change env vars, always restoring afterwards.
async function withEnv(changes, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(changes)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// Calendar-safe "n days from today" (no DST surprises).
function plusDays(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return toIsoDate(d);
}

const NOTIF_INSERT = 'INSERT IGNORE INTO notifications';

// ── notifyUser / notifyUsers contracts ─────────────────────────────────

test('validation rejects before touching the database', async () => {
  await assert.rejects(notifyUser(null, { type: 't', title: 'x' }), /userId is required/);
  await assert.rejects(notifyUser(1, { title: 'x' }), /opts.type is required/);
  await assert.rejects(notifyUser(1, { type: 't' }), /opts.title is required/);
  await assert.rejects(notifyUsers([], { type: 't', title: 'x' }), /non-empty array/);
  assert.equal(calls.length, 0, 'no DB call for invalid input');
});

test('duplicate dedupe_key resolves as {inserted:false} via INSERT IGNORE', async () => {
  calls = [];
  installMock((sql) => (sql.includes(NOTIF_INSERT) ? { affectedRows: 0 } : undefined));

  const result = await notifyUser(1, { type: 't', title: 'x', dedupeKey: 'k' });
  assert.deepEqual(result, { inserted: false });
  assert.match(calls[0].sql, /INSERT IGNORE/);
  assert.equal(calls.length, 1);
});

test('DB failures reject (never swallowed)', async () => {
  calls = [];
  installMock(() => new Error('ER_ACCESS_DENIED_ERROR'));
  await assert.rejects(notifyUser(1, { type: 't', title: 'x' }), /ER_ACCESS_DENIED_ERROR/);
});

test('notifyUsers: ONE multi-row insert, deduped users, aligned params', async () => {
  calls = [];
  installMock((sql) => (sql.includes(NOTIF_INSERT) ? { affectedRows: 2 } : undefined));

  const result = await notifyUsers([7, 7, 9], { type: 't', title: 'x', dedupeKey: 'd' });
  assert.deepEqual(result, { inserted: 2 });
  assert.equal(calls.length, 1, 'exactly one execute call');
  assert.match(calls[0].sql, /VALUES \(\?, \?, \?, \?, \?, \?, \?, \?\), \(\?/);
  const placeholders = (calls[0].sql.match(/\?/g) || []).length;
  assert.equal(placeholders, calls[0].params.length, 'placeholders match params');
  assert.deepEqual(
    calls[0].params.filter((p) => p === 7 || p === 9),
    [7, 9],
    'user 7 deduped',
  );
});

// ── sendEmailToUser preference guards ──────────────────────────────────

test('sendEmailToUser guards: no payload / no user / preference off', async () => {
  const noPayload = await sendEmailToUser(1, null);
  assert.deepEqual(noPayload, { sent: false, reason: 'no_payload' });

  calls = [];
  installMock((sql) => (sql.includes('FROM users') ? [] : undefined));
  assert.deepEqual(await sendEmailToUser(1, { subject: 's', html: '<p>x</p>' }), {
    sent: false,
    reason: 'disabled_or_no_email',
  });

  installMock((sql) =>
    sql.includes('FROM users') ? [{ email: 'a@b.co', email_enabled: 0 }] : undefined,
  );
  assert.deepEqual(await sendEmailToUser(1, { subject: 's', html: '<p>x</p>' }), {
    sent: false,
    reason: 'disabled_or_no_email',
  });
  assert.equal(calls.length, 2, 'one preference lookup per attempt (missing user, pref off)');
});

test('sendEmailToUser: enabled user with no API key -> missing_api_key (offline)', async () => {
  calls = [];
  installMock((sql) =>
    sql.includes('FROM users') ? [{ email: 'a@b.co', email_enabled: 1 }] : undefined,
  );

  await withEnv({ RESEND_API_KEY: undefined }, async () => {
    const result = await sendEmailToUser(1, { subject: 's', html: '<p>x</p>' });
    assert.deepEqual(result, { sent: false, reason: 'missing_api_key' });
  });
});

// ── notifyUserAndEmail ─────────────────────────────────────────────────

test('notifyUserAndEmail: deduped row never triggers an email attempt', async () => {
  calls = [];
  installMock((sql) => (sql.includes(NOTIF_INSERT) ? { affectedRows: 0 } : undefined));

  const result = await notifyUserAndEmail(1, {
    type: 't',
    title: 'x',
    dedupeKey: 'k',
    email: { subject: 's', html: '<p>x</p>' },
  });
  assert.equal(result.inserted, false);
  assert.equal(result.emailed, false);
  assert.ok(
    !calls.some((c) => c.sql.includes('FROM users')),
    'no preference lookup when the row was a duplicate',
  );
});

// ── getMaintenanceRecipients ───────────────────────────────────────────

test('getMaintenanceRecipients: landlord + permission-gated caretakers UNION', async () => {
  calls = [];
  installMock((sql) =>
    sql.includes('property_caretakers') ? [{ id: 3 }, { id: 3 }, { id: 5 }] : undefined,
  );

  const recipients = await getMaintenanceRecipients(42);
  const sql = calls[0].sql;
  assert.match(sql, /landlord_id/, 'landlord leg');
  assert.match(sql, /can_manage_maintenance = 1/, 'caretaker permission gate');
  assert.match(sql, /status = 'active'/, 'active caretakers only');
  assert.deepEqual(recipients, [3, 3, 5]);
});

// ── emailService guards (no network reached) ───────────────────────────

test('emailService: payload guard fires before anything else', async () => {
  const result = await sendEmail({ to: 'a@b.co', subject: 's' });
  assert.deepEqual(result, { sent: false, reason: 'invalid_payload' });
});

test('emailService: key and from guards', async () => {
  const payload = { to: 'a@b.co', subject: 's', html: '<p>x</p>' };

  await withEnv({ RESEND_API_KEY: undefined }, async () => {
    assert.deepEqual(await sendEmail(payload), { sent: false, reason: 'missing_api_key' });
  });
  await withEnv({ RESEND_FROM_EMAIL: undefined }, async () => {
    assert.deepEqual(await sendEmail(payload), { sent: false, reason: 'missing_from_email' });
  });
});

// ── emailTemplates ─────────────────────────────────────────────────────

test('templates render branded HTML + text', () => {
  const reminder = rentReminderEmail({
    tenancyId: 1,
    propertyName: 'Sunrise Court',
    unitNumber: 'A1',
    amount: '250,000.00',
    dueDate: '2026-12-15',
    daysLeft: 0,
  });
  assert.ok(reminder.subject.includes('due today'));
  assert.ok(reminder.html.includes('RENTCHECK'));
  assert.ok(reminder.html.includes('Sunrise Court'));
  assert.ok(reminder.text.length > 0);

  const later = rentReminderEmail({
    tenancyId: 1,
    propertyName: 'P',
    unitNumber: null,
    amount: '1',
    dueDate: '2026-12-20',
    daysLeft: 5,
  });
  assert.ok(later.subject.includes('in 5 days'));
  assert.ok(!later.subject.includes('due today'));
});

test('renewal template speaks to each side differently', () => {
  const base = {
    tenancyId: 2,
    propertyName: 'Palm Villa',
    unitNumber: 'B2',
    endDate: '2026-12-31',
    daysLeft: 10,
  };
  assert.ok(renewalAlertEmail({ ...base, recipientRole: 'landlord' }).html.includes('the tenant'));
  assert.ok(renewalAlertEmail({ ...base, recipientRole: 'tenant' }).html.includes('your landlord'));
});

test('notice template mentions acknowledgement only when required', () => {
  const withAck = noticePublishedEmail({
    noticeId: 9,
    title: 'Water outage',
    message: 'Supply stops Friday.',
    requiresAcknowledgement: true,
  });
  assert.ok(withAck.html.includes('acknowledgement'));

  const without = noticePublishedEmail({
    noticeId: 9,
    title: 'Water outage',
    message: 'Supply stops Friday.',
    requiresAcknowledgement: false,
  });
  assert.ok(!without.html.includes('requires your acknowledgement'));
});

test('overdue template counts days correctly', () => {
  const email = overdueRentEmail({
    tenancyId: 3,
    propertyName: 'P',
    unitNumber: null,
    amount: '100',
    dueDate: '2026-11-01',
    daysOverdue: 1,
  });
  assert.ok(email.html.includes('1 day</strong> overdue') || email.html.includes('1 day overdue'));
});

// ── helpers ────────────────────────────────────────────────────────────

test('daysBetween and toIsoDate', () => {
  assert.equal(daysBetween('2026-01-01', '2026-01-31'), 30);
  assert.equal(daysBetween('2026-01-31', '2026-01-01'), -30);
  assert.equal(toIsoDate(new Date(2026, 0, 5)), '2026-01-05');
  assert.equal(toIsoDate('2026-03-09T12:00:00.000Z'), '2026-03-09');
});

test('getLandlordSettings: defaults, malformed JSON recovery, valid parse', async () => {
  calls = [];
  installMock((sql) => (sql.includes('reminder_settings') ? [] : undefined));
  const defaults = await getLandlordSettings(9);
  assert.deepEqual(defaults.reminderDays, [30, 20, 15, 7, 3]);
  assert.equal(defaults.overdueEnabled, true);
  assert.deepEqual(defaults.channels, { in_app: true, email: true, whatsapp: false });

  installMock((sql) =>
    sql.includes('reminder_settings')
      ? [{ reminder_days: 'not-json', overdue_enabled: 0, renewal_enabled: 1, channels: '{{{' }]
      : undefined,
  );
  const recovered = await getLandlordSettings(9);
  assert.deepEqual(recovered.reminderDays, [30, 20, 15, 7, 3], 'falls back on bad JSON');
  assert.equal(recovered.overdueEnabled, false, 'scalar columns still honoured');
  assert.deepEqual(recovered.channels, { in_app: true, email: true, whatsapp: false });

  installMock((sql) =>
    sql.includes('reminder_settings')
      ? [
          {
            reminder_days: '[5,3]',
            overdue_enabled: 1,
            renewal_enabled: 0,
            channels: '{"email":false}',
          },
        ]
      : undefined,
  );
  const parsed = await getLandlordSettings(9);
  assert.deepEqual(parsed.reminderDays, [5, 3]);
  assert.equal(parsed.renewalEnabled, false);
  assert.deepEqual(parsed.channels, { in_app: true, email: false, whatsapp: false });
});

test('parseJsonColumn: strings, driver-parsed values, fallbacks', () => {
  assert.deepEqual(parseJsonColumn('[30,7,1]', null), [30, 7, 1]);
  // mysql2 returns JSON columns already parsed - never JSON.parse these.
  assert.deepEqual(parseJsonColumn([14, 7, 1], null), [14, 7, 1]);
  assert.deepEqual(parseJsonColumn({ email: false }, { email: true }), { email: false });
  assert.deepEqual(parseJsonColumn('not-json', [1]), [1]);
  assert.equal(parseJsonColumn(null, 'fb'), 'fb');
  assert.equal(parseJsonColumn(undefined, null), null);
});

test('getLandlordSettings: accepts driver-parsed JSON (real mysql2 shape)', async () => {
  installMock((sql) =>
    sql.includes('reminder_settings')
      ? [
          {
            reminder_days: [10, 4],
            overdue_enabled: 1,
            renewal_enabled: 1,
            channels: { in_app: true, email: false, whatsapp: false },
          },
        ]
      : undefined,
  );
  const settings = await getLandlordSettings(9);
  assert.deepEqual(settings.reminderDays, [10, 4]);
  assert.equal(settings.channels.email, false, 'saved channel honoured, not swallowed');
  assert.equal(settings.channels.in_app, true);
});

// ── Offline runs of the three cron jobs ────────────────────────────────

test('runRentReminders: reminds exactly at milestones, skips off-milestone', async () => {
  calls = [];
  installMock((sql) => {
    if (sql.includes('reminder_settings')) return []; // -> defaults
    if (sql.includes('FROM rent_schedules')) {
      return [
        {
          id: 101,
          tenancy_id: 11,
          due_date: plusDays(7), // milestone in default [30,20,15,7,3]
          total_due: '250000.00',
          tenant_id: 5,
          property_id: 3,
          property_name: 'Sunrise Court',
          landlord_id: 9,
          unit_number: 'A1',
        },
        {
          id: 102,
          tenancy_id: 12,
          due_date: plusDays(6), // NOT a milestone
          total_due: '250000.00',
          tenant_id: 6,
          property_id: 3,
          property_name: 'Sunrise Court',
          landlord_id: 9,
          unit_number: 'A2',
        },
      ];
    }
    if (sql.includes(NOTIF_INSERT)) return { affectedRows: 1, insertId: 501 };
    if (sql.includes('FROM users')) return [{ email: 't@x.co', email_enabled: 0 }]; // email pref off
    return undefined;
  });

  const result = await runRentReminders();
  assert.deepEqual(result, { checked: 2, reminded: 1, skipped: 1 });

  const inserts = calls.filter((c) => c.sql.includes(NOTIF_INSERT));
  assert.equal(inserts.length, 1, 'only the milestone schedule notified');
  assert.equal(inserts[0].params[0], 5, 'sent to the tenant');
  assert.equal(inserts[0].params[1], 'rent_reminder');
  assert.ok(
    inserts[0].params.includes(`rent_reminder:101:7`),
    'one-shot dedupe key embeds the milestone',
  );
});

test('runOverdueAlerts: tenant + landlord alerted once per schedule', async () => {
  calls = [];
  installMock((sql) => {
    if (sql.includes('reminder_settings')) return []; // -> defaults (overdue enabled)
    if (sql.includes('FROM rent_schedules')) {
      return [
        {
          id: 201,
          tenancy_id: 21,
          due_date: plusDays(-2),
          total_due: '150000.00',
          tenant_id: 5,
          property_id: 3,
          property_name: 'Sunrise Court',
          landlord_id: 9,
          unit_number: 'A1',
        },
      ];
    }
    if (sql.includes(NOTIF_INSERT)) return { affectedRows: 1, insertId: 601 };
    if (sql.includes('FROM users')) return [{ email: 't@x.co', email_enabled: 0 }];
    return undefined;
  });

  const result = await runOverdueAlerts();
  assert.deepEqual(result, { checked: 1, alerted: 1, skipped: 0 });

  const inserts = calls.filter((c) => c.sql.includes(NOTIF_INSERT));
  assert.equal(inserts.length, 2, 'tenant and landlord each get a row');
  const keys = inserts.map((c) => c.params[6]);
  assert.ok(keys.includes('overdue_rent:201'));
  assert.ok(keys.includes('overdue_rent_landlord:201'));
  assert.equal(inserts[0].params[1], 'overdue_rent');
});

test('runRenewalAlerts: both sides alerted inside the window', async () => {
  calls = [];
  const endDate = plusDays(10);
  installMock((sql) => {
    if (sql.includes('reminder_settings')) return []; // -> defaults (renewal enabled)
    if (sql.includes('FROM tenancies')) {
      return [
        {
          id: 31,
          tenant_id: 5,
          property_id: 3,
          end_date: endDate,
          property_name: 'Sunrise Court',
          landlord_id: 9,
          unit_number: 'A1',
        },
      ];
    }
    if (sql.includes(NOTIF_INSERT)) return { affectedRows: 1, insertId: 701 };
    if (sql.includes('FROM users')) return [{ email: 't@x.co', email_enabled: 0 }];
    return undefined;
  });

  const result = await runRenewalAlerts();
  assert.deepEqual(result, { checked: 1, alerted: 1, skipped: 0 });

  const inserts = calls.filter((c) => c.sql.includes(NOTIF_INSERT));
  assert.equal(inserts.length, 2, 'tenant and landlord each get a row');
  const keys = inserts.map((c) => c.params[6]);
  assert.ok(keys.includes(`renewal:31:${endDate}`));
  assert.ok(keys.includes(`renewal_landlord:31:${endDate}`));
});

// ── Scheduler switches ─────────────────────────────────────────────────

test('scheduler: disabled registers nothing; enabled registers 3 jobs; idempotent', async () => {
  process.env.CRON_ENABLED = 'false';
  const cron = await import('node-cron');
  const { initScheduler, stopScheduler } = await import('../src/jobs/scheduler.js');

  initScheduler();
  initScheduler(); // second call must be a no-op
  assert.equal(cron.getTasks().size, 0, 'CRON_ENABLED=false -> no tasks');

  stopScheduler();
  process.env.CRON_ENABLED = 'true';
  initScheduler();
  assert.equal(cron.getTasks().size, 3, 'rent + overdue + renewal registered');

  stopScheduler();
  process.env.CRON_ENABLED = 'false';
});

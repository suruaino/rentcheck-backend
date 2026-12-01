// Stage 5 integration E2E (manual - NOT run by node --test).
//
// Boots the REAL app on an ephemeral port against the REAL database,
// logs in both fixture users, walks every Stage 5 endpoint, runs all
// three cron jobs twice (idempotency) and finishes with the
// verified-payment guard. Requires: tests/integration-seed.js first.
//
// Run:  node tests/integration-e2e.js
process.env.CRON_ENABLED = 'false'; // before app import; jobs are run manually below

import pool from '../src/config/db.js';
import { runRentReminders } from '../src/jobs/rentReminders.js';
import { runOverdueAlerts } from '../src/jobs/overdueAlerts.js';
import { runRenewalAlerts } from '../src/jobs/renewalAlerts.js';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
}

const { default: app } = await import('../src/app.js');
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

async function api(method, path, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // non-JSON response
  }
  return { status: res.status, json };
}

function isoPlusDays(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function main() {
  // ── Fixture ids from the seed ────────────────────────────────────────
  const [userRows] = await pool.query(
    `SELECT id, email, role FROM users WHERE email LIKE '%@e2e.test'`,
  );
  const landlord = userRows.find((u) => u.role === 'landlord');
  const tenant = userRows.find((u) => u.role === 'tenant');
  check('seed present (landlord + tenant)', Boolean(landlord && tenant));
  if (!landlord || !tenant) {
    console.log('Run `node tests/integration-seed.js` first.');
    return finish(1);
  }

  const [[propRow]] = await pool.query('SELECT id FROM properties WHERE name = ?', [
    'E2E Test Property',
  ]);
  const propertyId = Number(propRow?.id);
  check('seed present (property)', Boolean(propertyId));

  const [[tenancyRow]] = await pool.query('SELECT id FROM tenancies WHERE tenant_id = ?', [
    tenant.id,
  ]);
  const tenancyId = Number(tenancyRow?.id);

  const [schedRows] = await pool.query(
    'SELECT id, due_date FROM rent_schedules WHERE tenancy_id = ? ORDER BY due_date',
    [tenancyId],
  );
  const dueSoon = schedRows.find((r) => r.due_date > new Date());
  const overdue = schedRows.find((r) => r.due_date <= new Date());
  check('seed present (due-soon + overdue schedules)', Boolean(dueSoon && overdue));

  // ── Login ────────────────────────────────────────────────────────────
  const landlordLogin = await api('POST', '/api/auth/login', {
    body: { email: 'landlord@e2e.test', password: 'Password123!' },
  });
  const tenantLogin = await api('POST', '/api/auth/login', {
    body: { email: 'tenant@e2e.test', password: 'Password123!' },
  });
  check('landlord login', landlordLogin.status === 200 && Boolean(landlordLogin.json?.data?.token));
  check('tenant login', tenantLogin.status === 200 && Boolean(tenantLogin.json?.data?.token));
  const lt = landlordLogin.json?.data?.token;
  const tt = tenantLogin.json?.data?.token;
  if (!lt || !tt) return finish(1);

  // ── Maintenance lifecycle ────────────────────────────────────────────
  const created = await api('POST', '/api/maintenance', {
    token: tt,
    body: {
      propertyId,
      title: 'E2E: leaking kitchen tap',
      description: 'Water will not stop dripping.',
      category: 'plumbing',
      urgency: 'high',
    },
  });
  const ticketId = created.json?.data?.id;
  check(
    'tenant creates ticket (201, open)',
    created.status === 201 && created.json?.data?.status === 'open',
    `id=${ticketId}`,
  );

  const skipStep = await api('PATCH', `/api/maintenance/${ticketId}/status`, {
    token: lt,
    body: { status: 'in_progress' },
  });
  check('open -> in_progress rejected (409)', skipStep.status === 409);

  const ack = await api('PATCH', `/api/maintenance/${ticketId}/status`, {
    token: lt,
    body: { status: 'acknowledged' },
  });
  check(
    'landlord acknowledges (acknowledged)',
    ack.status === 200 && ack.json?.data?.status === 'acknowledged',
  );

  const dispatch = await api('POST', `/api/maintenance/${ticketId}/quote-dispatch`, {
    token: lt,
    body: {
      quoteAmount: 50000,
      assignedTo: landlord.id,
      expectedResolutionDate: isoPlusDays(3),
    },
  });
  check(
    'quote-dispatch (in_progress + quote)',
    dispatch.status === 200 &&
      dispatch.json?.data?.status === 'in_progress' &&
      Number(dispatch.json?.data?.quoteAmount) === 50000,
    `status=${dispatch.json?.data?.status}`,
  );

  const scheduledList = await api('GET', '/api/maintenance?scheduled=true', { token: lt });
  check(
    'scheduled filter finds it',
    scheduledList.status === 200 && (scheduledList.json?.data ?? []).some((t) => t.id === ticketId),
  );

  const tenantStaffPatch = await api('PATCH', `/api/maintenance/${ticketId}/status`, {
    token: tt,
    body: { status: 'resolved' },
  });
  check('tenant cannot staff-patch status (403)', tenantStaffPatch.status === 403);

  const resolve = await api('PATCH', `/api/maintenance/${ticketId}/status`, {
    token: lt,
    body: { status: 'resolved', message: 'Washer replaced.' },
  });
  check(
    'landlord resolves (resolved + resolvedAt)',
    resolve.status === 200 && Boolean(resolve.json?.data?.resolvedAt),
  );

  const confirm = await api('POST', `/api/maintenance/${ticketId}/confirm`, { token: tt });
  check(
    'tenant confirms resolution',
    confirm.status === 200 && Boolean(confirm.json?.data?.confirmedAt),
  );

  const reopen = await api('POST', `/api/maintenance/${ticketId}/reopen`, {
    token: tt,
    body: { reason: 'Still dripping.' },
  });
  check(
    'tenant reopens (reopened + reason)',
    reopen.status === 200 && reopen.json?.data?.status === 'reopened',
  );

  const restart = await api('PATCH', `/api/maintenance/${ticketId}/status`, {
    token: lt,
    body: { status: 'in_progress' },
  });
  check(
    'reopened -> in_progress',
    restart.status === 200 && restart.json?.data?.status === 'in_progress',
  );

  const detail = await api('GET', `/api/maintenance/${ticketId}`, { token: tt });
  const timeline = detail.json?.data?.timeline ?? [];
  check('timeline history complete (>=6 entries)', timeline.length >= 6, `n=${timeline.length}`);

  // ── Notices ──────────────────────────────────────────────────────────
  const notice = await api('POST', '/api/notices', {
    token: lt,
    body: {
      propertyId,
      title: 'E2E: water outage Friday',
      message: 'Supply stops 8am Friday.',
      category: 'general',
      requiresAcknowledgement: true,
      targetType: 'all_tenants',
    },
  });
  const noticeId = notice.json?.data?.id;
  check('landlord publishes notice (201)', notice.status === 201 && Boolean(noticeId));

  const tenantNotices = await api('GET', '/api/notices', { token: tt });
  const myNotice = (tenantNotices.json?.data ?? []).find((n) => n.id === noticeId);
  check(
    'tenant sees notice (not yet acknowledged)',
    tenantNotices.status === 200 && Boolean(myNotice) && myNotice.acknowledgedByMe === false,
  );

  const ackFirst = await api('POST', `/api/notices/${noticeId}/acknowledge`, { token: tt });
  const ackAgain = await api('POST', `/api/notices/${noticeId}/acknowledge`, { token: tt });
  check(
    'acknowledge once, then idempotent',
    ackFirst.status === 200 &&
      ackFirst.json?.data?.alreadyAcknowledged === false &&
      ackAgain.status === 200 &&
      ackAgain.json?.data?.alreadyAcknowledged === true,
  );

  const acks = await api('GET', `/api/notices/${noticeId}/acknowledgements`, { token: lt });
  const ackedEmails = (acks.json?.data?.acknowledged ?? []).map((a) => a.email);
  const pendingEmails = (acks.json?.data?.pending ?? []).map((p) => p.email);
  check(
    'landlord sees ack tracking',
    acks.status === 200 &&
      ackedEmails.includes('tenant@e2e.test') &&
      !pendingEmails.includes('tenant@e2e.test'),
    `acked=${ackedEmails.length} pending=${pendingEmails.length}`,
  );

  const resend = await api('POST', `/api/notices/${noticeId}/resend`, { token: lt });
  const rs = resend.json?.data ?? {};
  check(
    'resend reports counts',
    resend.status === 200 &&
      Number.isInteger(rs.resent) &&
      Number.isInteger(rs.skipped) &&
      Number.isInteger(rs.failed) &&
      rs.skipped === 1, // the only tenant already acknowledged
    `resent=${rs.resent} skipped=${rs.skipped} failed=${rs.failed}`,
  );

  // ── Notifications inbox ──────────────────────────────────────────────
  const inbox = await api('GET', '/api/notifications?limit=100', { token: tt });
  const unreadBefore = inbox.json?.meta?.unread ?? 0;
  check(
    'tenant inbox has fan-out rows',
    inbox.status === 200 && unreadBefore >= 2,
    `unread=${unreadBefore}`,
  );
  const hasNoticeRow = (inbox.json?.data ?? []).some((n) => n.type === 'notice_published');
  check('notice fan-out row present', hasNoticeRow);

  const readAll = await api('PATCH', '/api/notifications', { token: tt, body: { all: true } });
  const inboxAfter = await api('GET', '/api/notifications?unread=true', { token: tt });
  check(
    'mark all read -> unread 0',
    readAll.status === 200 &&
      readAll.json?.data?.unread === 0 &&
      (inboxAfter.json?.data ?? []).length === 0,
  );

  // ── Conversations ────────────────────────────────────────────────────
  const conv1 = await api('POST', '/api/conversations', {
    token: tt,
    body: { propertyId, staffId: landlord.id },
  });
  const conv2 = await api('POST', '/api/conversations', {
    token: tt,
    body: { propertyId, staffId: landlord.id },
  });
  const conversationId = conv1.json?.data?.id;
  check(
    'conversation create is idempotent',
    conv1.status === 201 && conv2.status === 201 && conversationId === conv2.json?.data?.id,
    `id=${conversationId}`,
  );

  const msg1 = await api('POST', `/api/conversations/${conversationId}/messages`, {
    token: tt,
    body: { body: 'Hello, the tap is still leaking.' },
  });
  check('tenant sends message (201)', msg1.status === 201 && Boolean(msg1.json?.data?.id));

  const landlordThreads = await api('GET', '/api/conversations', { token: lt });
  const thread = (landlordThreads.json?.data ?? []).find((c) => c.id === conversationId);
  check(
    'landlord sees thread with unread >= 1',
    landlordThreads.status === 200 && Boolean(thread) && thread.unreadCount >= 1,
    `unread=${thread?.unreadCount}`,
  );

  const landlordRead = await api('POST', `/api/conversations/${conversationId}/messages/read`, {
    token: lt,
  });
  check(
    'landlord marks messages read',
    landlordRead.status === 200 && landlordRead.json?.data?.markedRead >= 1,
  );

  const msg2 = await api('POST', `/api/conversations/${conversationId}/messages`, {
    token: lt,
    body: { body: 'Sending a plumber tomorrow.' },
  });
  const tenantMsgs = await api('GET', `/api/conversations/${conversationId}/messages`, {
    token: tt,
  });
  const lastMsg = (tenantMsgs.json?.data ?? []).at(-1);
  check(
    'landlord replies, tenant sees it',
    msg2.status === 201 &&
      lastMsg?.senderId === landlord.id &&
      lastMsg?.body.startsWith('Sending a plumber'),
  );

  const outsiderMsg = await api('POST', `/api/conversations/${conversationId}/messages`, {
    body: { body: 'hi' },
  });
  check('participant-only access (401 for outsider)', outsiderMsg.status === 401);

  // ── Reminder settings ────────────────────────────────────────────────
  const settings0 = await api('GET', '/api/reminders/settings', { token: lt });
  check(
    'GET settings returns defaults',
    settings0.status === 200 &&
      settings0.json?.data?.isDefault === true &&
      JSON.stringify(settings0.json?.data?.reminderDays) === JSON.stringify([30, 20, 15, 7, 3]),
  );

  const save = await api('PATCH', '/api/reminders/settings', {
    token: lt,
    body: { reminderDays: [14, 7, 1] },
  });
  const settings1 = await api('GET', '/api/reminders/settings', { token: lt });
  check(
    'PATCH saves reminderDays',
    save.status === 200 &&
      settings1.json?.data?.isDefault === false &&
      JSON.stringify(settings1.json?.data?.reminderDays) === JSON.stringify([14, 7, 1]),
    `days=${JSON.stringify(settings1.json?.data?.reminderDays)}`,
  );

  const badChannels = await api('PATCH', '/api/reminders/settings', {
    token: lt,
    body: { channels: { in_app: false, email: false } },
  });
  check('both channels off rejected (400)', badChannels.status === 400);

  const tenantSettings = await api('GET', '/api/reminders/settings', { token: tt });
  check('tenant cannot read landlord settings (403)', tenantSettings.status === 403);

  // ── Cron jobs (manual trigger, run twice for idempotency) ────────────
  const r1 = await runRentReminders();
  const r2 = await runRentReminders();
  check(
    'rentReminders: first run reminds, second run dedupes',
    r1.reminded >= 1 && r2.reminded === 0,
    `first=${r1.reminded} second=${r2.reminded}`,
  );

  const o1 = await runOverdueAlerts();
  const o2 = await runOverdueAlerts();
  check(
    'overdueAlerts: first run alerts, second run dedupes',
    o1.alerted >= 1 && o2.alerted === 0,
    `first=${o1.alerted} second=${o2.alerted}`,
  );

  const n1 = await runRenewalAlerts();
  const n2 = await runRenewalAlerts();
  check(
    'renewalAlerts: first run alerts, second run dedupes',
    n1.alerted >= 1 && n2.alerted === 0,
    `first=${n1.alerted} second=${n2.alerted}`,
  );

  // ── Verified-payment guard (schedule leaves the overdue query) ───────
  await pool.query(
    `INSERT INTO payments
       (tenancy_id, rent_schedule_id, property_id, unit_id, tenant_id,
        transaction_ref, channel, category, amount, payment_date, status, verified_at)
     VALUES (?, ?, ?, ?, ?, 'E2E-GUARD-1', 'bank_transfer', 'rent', 100000, CURDATE(), 'VERIFIED', NOW())`,
    [
      tenancyId,
      overdue.id,
      propertyId,
      Number(
        (await pool.query('SELECT unit_id FROM tenancies WHERE id = ?', [tenancyId]))[0][0].unit_id,
      ),
      tenant.id,
    ],
  );
  const guarded = await runOverdueAlerts();
  check(
    'VERIFIED payment removes schedule from overdue run',
    guarded.checked === 0 && guarded.alerted === 0,
    `checked=${guarded.checked}`,
  );

  // ── Dedupe keys landed in the real inbox ─────────────────────────────
  const [notifRows] = await pool.query(
    `SELECT dedupe_key FROM notifications
     WHERE dedupe_key IN (?, ?, ?)`,
    [
      `rent_reminder:${dueSoon.id}:7`,
      `overdue_rent:${overdue.id}`,
      `renewal:${tenancyId}:${isoPlusDays(20)}`,
    ],
  );
  const keys = new Set(notifRows.map((r) => r.dedupe_key));
  check('expected dedupe keys persisted', keys.size === 3, [...keys].join(', ') || 'none');

  const [timelineCount] = await pool.query(
    'SELECT COUNT(*) AS n FROM maintenance_timeline_logs WHERE ticket_id = ?',
    [ticketId],
  );
  check(
    'timeline rows persisted in DB',
    Number(timelineCount[0].n) >= 6,
    `n=${timelineCount[0].n}`,
  );
}

function finish(code) {
  const failed = results.filter((r) => !r.ok);
  console.log('\n────────────────────────────────────');
  console.log(`E2E: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    console.log('Failed:');
    for (const f of failed) console.log(`  - ${f.name} ${f.detail}`);
  }
  server.close();
  pool.end().then(() => process.exit(code || (failed.length > 0 ? 1 : 0)));
}

main()
  .then(() => finish(0))
  .catch((err) => {
    console.error('E2E CRASHED:', err);
    finish(1);
  });

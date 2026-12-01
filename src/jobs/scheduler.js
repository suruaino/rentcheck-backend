// Stage 5: cron scheduler.
//
// Started from app.js (server.js is off-limits). All jobs run daily in
// the configured timezone at REMINDER_HOUR (default 07:00), staggered so
// they never overlap each other, each wrapped in a guard so a failing
// job can never crash the server or block the others.
//
// Timezone matters: without it node-cron uses the server clock, and
// "7am" would mean 7am UTC - 8am Lagos.

import cron from 'node-cron';
import { runRentReminders } from './rentReminders.js';
import { runOverdueAlerts } from './overdueAlerts.js';
import { runRenewalAlerts } from './renewalAlerts.js';

let started = false;

function safeRun(name, job) {
  return async () => {
    try {
      await job();
    } catch (err) {
      console.error(`[cron] ${name} failed:`, err);
    }
  };
}

export function initScheduler() {
  // Idempotent: app.js may be imported more than once in tests.
  if (started) return;
  started = true;

  if (process.env.CRON_ENABLED === 'false') {
    console.log('[cron] scheduler disabled (CRON_ENABLED=false)');
    return;
  }

  const timezone = process.env.TZ || 'Africa/Lagos';
  const hour = Math.min(Math.max(Number(process.env.REMINDER_HOUR) || 7, 0), 23);

  // Staggered within the same hour: reminders first, then overdue
  // alerts (which may reference what reminders just sent), then
  // renewals.
  const jobs = [
    ['rentReminders', `${hour} * * * *`, runRentReminders],
    ['overdueAlerts', `30 ${hour} * * *`, runOverdueAlerts],
    ['renewalAlerts', `45 ${hour} * * *`, runRenewalAlerts],
  ];

  for (const [name, expression, job] of jobs) {
    cron.schedule(expression, safeRun(name, job), {
      timezone,
      // node-cron v4: never start a run while the previous one is
      // still going (a slow day simply skips, it never piles up).
      noOverlap: true,
      // Don't hold the event loop open: importing app.js in a script
      // or test can still exit cleanly while the scheduler is armed.
      unref: true,
    });
  }

  console.log(`[cron] scheduler started (tz=${timezone}, hour=${hour})`);
}

// For tests / graceful shutdown: stop every task this module created.
export function stopScheduler() {
  for (const task of cron.getTasks().values()) {
    task.stop();
  }
  started = false;
}

// Stage 5: small HTML email templates. Plain strings, no template engine.
// Used by the notice resend endpoint and the scheduled reminder jobs.
// Ticket lifecycle events are in-app only (no email), by design.

import { corsOrigins } from '../utils/corsOrigins.js';

function shell(title, heading, lines, footer) {
  const body = lines
    .map(
      (line) =>
        `<p style="margin:0 0 12px;color:#334155;font-size:15px;line-height:1.5;">${line}</p>`,
    )
    .join('');

  return `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px;">
    <div style="background:#0f172a;color:#fff;border-radius:8px 8px 0 0;padding:16px 24px;">
      <strong style="font-size:18px;">RENTCHECK</strong>
    </div>
    <div style="border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;padding:24px;">
      <h2 style="margin:0 0 16px;color:#0f172a;font-size:20px;">${heading}</h2>
      ${body}
      <hr style="border:none;border-top:1px solid #e2e8f0;margin:20px 0;" />
      <p style="margin:0;color:#94a3b8;font-size:12px;">${footer || 'You are receiving this email because you use RENTCHECK.'}</p>
    </div>
  </div>`.trim();
}

const appUrl = () => process.env.CLIENT_URL || corsOrigins()[0];

export function noticePublishedEmail({ noticeId, title, message, requiresAcknowledgement }) {
  const subject = `[RENTCHECK] New notice: ${title}`;
  return {
    subject,
    html: shell(subject, title, [
      message.length > 500 ? `${message.slice(0, 500)}…` : message,
      requiresAcknowledgement
        ? 'This notice requires your acknowledgement. Please open the app and confirm.'
        : `Read it in the app: <a href="${appUrl()}/notices/${noticeId}">${appUrl()}/notices/${noticeId}</a>`,
    ]),
    text: subject,
  };
}

export function invitationEmail({ role, propertyName, inviteUrl }) {
  const roleLabel = role === 'caretaker' ? 'caretaker' : 'tenant';
  const subject = `[RENTCHECK] Invitation to join ${propertyName}`;
  const safePropertyName = String(propertyName).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
  const safeInviteUrl = String(inviteUrl).replace(/&/g, '&amp;').replace(/"/g, '&quot;');

  return {
    subject,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#334155"><h2>RENTCHECK invitation</h2><p>You have been invited to join <strong>${safePropertyName}</strong> as a ${roleLabel}.</p><p><a href="${safeInviteUrl}">Accept invitation</a></p><p>If the button does not work, copy this link into your browser:</p><p>${safeInviteUrl}</p><p>This invitation link expires, and can only be used once.</p></div>`,
    text: `You have been invited to join ${propertyName} as a ${roleLabel}. Accept the invitation: ${inviteUrl}\n\nThis invitation link expires and can only be used once.`,
  };
}

export function rentReminderEmail({
  tenancyId,
  propertyName,
  unitNumber,
  amount,
  dueDate,
  daysLeft,
}) {
  const subject =
    daysLeft === 0
      ? `[RENTCHECK] Rent is due today for ${propertyName}`
      : `[RENTCHECK] Rent due in ${daysLeft} day${daysLeft === 1 ? '' : 's'} for ${propertyName}`;
  return {
    subject,
    html: shell(subject, 'Rent reminder', [
      `Rent of <strong>NGN ${amount}</strong> for <strong>${propertyName}${unitNumber ? ` (Unit ${unitNumber})` : ''}</strong> is due on <strong>${dueDate}</strong>.`,
      daysLeft === 0
        ? 'Payment is due today.'
        : `That is ${daysLeft} day${daysLeft === 1 ? '' : 's'} from now.`,
      `View your tenancy: <a href="${appUrl()}/tenancies/${tenancyId}">${appUrl()}/tenancies/${tenancyId}</a>`,
    ]),
    text: subject,
  };
}

export function overdueRentEmail({
  tenancyId,
  propertyName,
  unitNumber,
  amount,
  dueDate,
  daysOverdue,
}) {
  const subject = `[RENTCHECK] Rent overdue for ${propertyName}`;
  return {
    subject,
    html: shell(subject, 'Rent overdue', [
      `Rent of <strong>NGN ${amount}</strong> for <strong>${propertyName}${unitNumber ? ` (Unit ${unitNumber})` : ''}</strong> was due on <strong>${dueDate}</strong>.`,
      `It is now <strong>${daysOverdue} day${daysOverdue === 1 ? '' : 's'}</strong> overdue.`,
      `View your tenancy: <a href="${appUrl()}/tenancies/${tenancyId}">${appUrl()}/tenancies/${tenancyId}</a>`,
    ]),
    text: subject,
  };
}

export function renewalAlertEmail({
  tenancyId,
  propertyName,
  unitNumber,
  endDate,
  daysLeft,
  recipientRole,
}) {
  const subject = `[RENTCHECK] Lease ends in ${daysLeft} days for ${propertyName}`;
  return {
    subject,
    html: shell(subject, 'Lease renewal alert', [
      `The tenancy for <strong>${propertyName}${unitNumber ? ` (Unit ${unitNumber})` : ''}</strong> ends on <strong>${endDate}</strong>.`,
      recipientRole === 'landlord'
        ? 'Reach out to the tenant to discuss renewal terms.'
        : 'Reach out to your landlord to discuss renewal terms.',
      `View the tenancy: <a href="${appUrl()}/tenancies/${tenancyId}">${appUrl()}/tenancies/${tenancyId}</a>`,
    ]),
    text: subject,
  };
}

import { Resend } from 'resend';
export async function sendEmail(rawOptions) {
  const { to, subject, html, text } = rawOptions ?? {};

  if (!to || !subject || (!html && !text)) {
    return { sent: false, reason: 'invalid_payload' };
  }
  if (!process.env.RESEND_API_KEY) {
    return { sent: false, reason: 'missing_api_key' };
  }
  if (!process.env.RESEND_FROM_EMAIL) {
    return { sent: false, reason: 'missing_from_email' };
  }

  const resend = new Resend(process.env.RESEND_API_KEY);
  try {
    const { data, error } = await resend.emails.send({
      from: process.env.RESEND_FROM_EMAIL,
      to,
      subject,
      html,
      text,
    });
    if (error) {
      return { sent: false, reason: error.name || 'api_error' };
    }
    return { sent: true, id: data.id };
  } catch (error) {
    console.error('Error sending email:', error);
    return { sent: false, reason: 'send_failed' };
  }
}

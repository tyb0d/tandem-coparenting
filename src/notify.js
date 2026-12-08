// Email alerts. They say *that* something happened, never what: message text,
// amounts and names of children stay inside the app.

import { APP_NAME } from './util.js';

const MESSAGE_EMAIL_GAP_MS = 15 * 60 * 1000;

export function emailEnabled(app) {
  // Links in email must come from the configured address, never from the
  // request, or a forged Host header could turn alerts into phishing links.
  return app.mailer.enabled && Boolean(app.appUrl);
}

export function sendEmail(app, to, subject, lines) {
  if (!emailEnabled(app)) return Promise.resolve(false);
  const text = lines.join('\n');
  return app.mailer.send({ to, subject, text })
    .then(() => true)
    .catch((err) => {
      console.error(`Email to ${to.replace(/(.).*@/, '$1…@')} failed: ${err.message}`);
      return false;
    });
}

// Fire-and-forget alert to one parent. `path` is where the link should go.
export function notify(ctx, userId, { subject, line, path, kind }) {
  const { app } = ctx;
  if (!emailEnabled(app) || !userId) return;
  const u = ctx.db.prepare('SELECT email, notify_email, last_message_email_at FROM users WHERE id = ?').get(userId);
  if (!u || !u.notify_email) return;
  if (kind === 'message') {
    // One email per burst of messages, not one per message.
    if (u.last_message_email_at && Date.now() - Date.parse(u.last_message_email_at) < MESSAGE_EMAIL_GAP_MS) return;
    ctx.db.prepare('UPDATE users SET last_message_email_at = ? WHERE id = ?').run(new Date().toISOString(), userId);
  }
  sendEmail(app, u.email, `${subject} · ${APP_NAME}`, [
    line,
    '',
    `Open ${APP_NAME}: ${app.appUrl}${path}`,
    '',
    `For privacy, ${APP_NAME} never puts message text or details in email.`,
    `Turn these emails off in Settings: ${app.appUrl}/settings`,
  ]);
}

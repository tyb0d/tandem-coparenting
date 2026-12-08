// Sending email through SMTP or a provider's HTTPS API (no dependencies).
//   EMAIL_PROVIDER=smtp | resend | postmark | console   (console prints emails to the log, for development)
import { sendSmtp } from './smtp.js';

export function createMailer({ provider = '', apiKey = '', from = '', smtp = {}, log = console } = {}) {
  if (!provider) return { enabled: false, async send() {} };
  if (provider === 'console') {
    return {
      enabled: true,
      async send(m) { log.log(`\n[email to ${m.to}] ${m.subject}\n${m.text}\n`); },
    };
  }
  if (provider === 'smtp') {
    if (!smtp.host || !from) throw new Error('SMTP_HOST and EMAIL_FROM are required to send email over SMTP.');
    if (smtp.tls && !['auto', 'off'].includes(smtp.tls)) throw new Error('SMTP_TLS must be "off" or left unset.');
    return { enabled: true, send: (m) => sendSmtp(smtp, { from, ...m }) };
  }
  if (!apiKey || !from) throw new Error('EMAIL_API_KEY and EMAIL_FROM are required to send email.');
  const senders = {
    resend: (m) => fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text }),
    }),
    postmark: (m) => fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: { 'X-Postmark-Server-Token': apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ From: from, To: m.to, Subject: m.subject, TextBody: m.text, MessageStream: 'outbound' }),
    }),
  };
  const sender = senders[provider];
  if (!sender) throw new Error(`Unknown EMAIL_PROVIDER "${provider}". Use smtp, resend, postmark or console.`);
  return {
    enabled: true,
    async send(m) {
      const res = await sender(m);
      if (!res.ok) throw new Error(`${provider} rejected the email (${res.status}): ${(await res.text()).slice(0, 300)}`);
    },
  };
}

// For tests: keeps sent emails in memory.
export function memoryMailer() {
  const sent = [];
  return { enabled: true, sent, async send(m) { sent.push(m); } };
}

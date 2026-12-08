#!/usr/bin/env node
// Configuration comes from environment variables. See README.md for the full list.
import path from 'node:path';
import { createApp } from './src/app.js';
import { createMailer } from './src/mail.js';

const env = process.env;
const port = Number(env.PORT) || 3000;
const host = env.HOST || '127.0.0.1';
const dataDir = path.resolve(env.DATA_DIR || './data');
const emailProvider = env.EMAIL_PROVIDER || '';
// The public address. Required for email, since links in email must not come from request headers.
const appUrl = env.APP_URL || (emailProvider === 'console' ? `http://localhost:${port}` : '');

const app = createApp({
  dataDir,
  appUrl,
  trustProxy: env.TRUST_PROXY === '1',
  secureCookies: env.SECURE_COOKIES ? env.SECURE_COOKIES === '1' : undefined,
  sourceUrl: env.SOURCE_URL || '',
  mailer: createMailer({
    provider: emailProvider,
    apiKey: env.EMAIL_API_KEY,
    from: env.EMAIL_FROM,
    smtp: { host: env.SMTP_HOST, port: env.SMTP_PORT, user: env.SMTP_USER, password: env.SMTP_PASSWORD, tls: env.SMTP_TLS || 'auto' },
  }),
  operator: { name: env.OPERATOR_NAME || '', email: env.CONTACT_EMAIL || '' },
});

if (emailProvider && !appUrl) console.warn('EMAIL_PROVIDER is set but APP_URL is not, so no email will be sent. Set APP_URL to your public address.');
if (!emailProvider) console.warn('No EMAIL_PROVIDER set: email alerts and password-reset emails are off.');

app.server.listen(port, host, () => {
  console.log(`Tandem is running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}${appUrl ? ` (public address ${appUrl})` : ''}`);
  console.log(`Data is stored in ${dataDir}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await app.close();
    process.exit(0);
  });
}

// What a public, hosted server needs: email, password reset, legal pages,
// forged-header safety, rate limits behind a proxy, and schema upgrades.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startApp, setupFamily, PNG_1PX } from './helpers.js';
import { createMailer } from '../src/mail.js';
import { openDb } from '../src/db.js';

let t;
before(async () => { t = await startApp(); });
after(async () => { await t.stop(); });

const loc = (res) => res.headers.get('location');
const mailTo = (mailer, to) => mailer.sent.filter((m) => m.to === to);
const linkIn = (m) => /https?:\/\/\S+\/reset\/[A-Za-z0-9_-]+/.exec(m.text)?.[0];

// A raw request, so we can send headers fetch() won't let us forge (like Host).
function rawPost(base, urlPath, headers, body) {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', headers: {
      'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body), ...headers,
    } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('password reset by email: one-time link, logs out other devices', async () => {
  const email = `reset-${Math.random()}@example.com`;
  const phone = t.client();
  await phone.signup('Riley', email, 'old password here');
  assert.equal((await phone.get('/family/new')).status, 200);

  const anon = t.client();
  assert.match((await anon.get('/login')).text_, /href="\/forgot"/);
  const asked = await anon.req('/forgot', { method: 'POST', form: { email: email.toUpperCase() } });
  assert.equal(asked.status, 200);
  assert.match(asked.text_, /Check your email/);
  const [mail] = mailTo(t.mailer, email);
  assert.ok(mail, 'a reset email was sent');
  const link = linkIn(mail);
  assert.ok(link.startsWith(`${t.base}/reset/`), 'the link uses the configured address');

  // No account: same answer, no email.
  const before = t.mailer.sent.length;
  const nobody = await anon.req('/forgot', { method: 'POST', form: { email: 'nobody@example.com' } });
  assert.equal(nobody.status, 200);
  assert.match(nobody.text_, /Check your email/);
  assert.equal(t.mailer.sent.length, before);

  const resetPath = new URL(link).pathname;
  assert.equal((await anon.get(resetPath)).status, 200);
  const tooShort = await anon.req(resetPath, { method: 'POST', form: { password: 'short' } });
  assert.equal(tooShort.status, 400);
  const done = await anon.req(resetPath, { method: 'POST', form: { password: 'new password here' } });
  assert.equal(done.status, 303);
  assert.equal((await anon.get('/family/new')).status, 200, 'logged in after resetting');
  assert.equal((await phone.get('/family/new')).status, 303, 'other devices are logged out');

  assert.equal((await anon.get(resetPath)).status, 400, 'the link only works once');
  assert.equal((await anon.req(resetPath, { method: 'POST', form: { password: 'another password' } })).status, 400);
  const login = (password) => t.client().req('/login', { method: 'POST', form: { email, password } });
  assert.equal((await login('old password here')).status, 401);
  assert.equal((await login('new password here')).status, 303);

  // A made-up or expired token is refused.
  assert.equal((await anon.get('/reset/not-a-real-token')).status, 400);
  t.app.db.prepare('DELETE FROM password_resets').run();
  await anon.req('/forgot', { method: 'POST', form: { email } });
  const second = linkIn(mailTo(t.mailer, email).at(-1));
  t.app.db.prepare("UPDATE password_resets SET expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await anon.get(new URL(second).pathname)).status, 400);
});

test('email links ignore forged Host and X-Forwarded-Host headers', async () => {
  const email = `forged-${Math.random()}@example.com`;
  await t.client().signup('Jordan', email);
  const body = new URLSearchParams({ email }).toString();
  assert.equal(await rawPost(t.base, '/forgot', { host: 'evil.example', origin: 'http://evil.example' }, body), 200);
  assert.equal(await rawPost(t.base, '/forgot', { 'x-forwarded-host': 'evil.example', origin: t.base }, body), 200);
  const mails = mailTo(t.mailer, email);
  assert.equal(mails.length, 2);
  for (const m of mails) {
    assert.ok(linkIn(m).startsWith(`${t.base}/reset/`), `link stayed on our address: ${linkIn(m)}`);
    assert.doesNotMatch(m.text, /evil\.example/);
  }
});

test('alerts tell the other parent something happened, never what', async () => {
  const { a, b, emailA, emailB } = await setupFamily(t);
  assert.match(mailTo(t.mailer, emailA).at(-1).subject, /Blair joined your family space/);

  await b.post('/messages', { body: 'The secret plan for Friday' });
  let toA = mailTo(t.mailer, emailA);
  const msgMail = toA.at(-1);
  assert.match(msgMail.subject, /New message from Blair/);
  assert.doesNotMatch(msgMail.text, /secret plan/);
  assert.ok(msgMail.text.includes(`${t.base}/messages`));

  // A burst of messages sends one email, not one each.
  await b.post('/messages', { body: 'And another thing' });
  assert.equal(mailTo(t.mailer, emailA).length, toA.length);

  await b.postMultipart('/expenses', {
    amount: '42.50', spent_on: '2026-12-05', description: 'Dentist co-pay', category: 'Medical', payer_share_pct: '50',
  }, [{ field: 'receipt', data: PNG_1PX, type: 'image/png', filename: 'r.png' }]);
  toA = mailTo(t.mailer, emailA);
  assert.match(toA.at(-1).subject, /Blair added an expense/);
  assert.doesNotMatch(toA.at(-1).text, /42\.50|Dentist/);

  // Alex turns alerts off; Blair's stay on.
  const settings = await a.get('/settings');
  assert.match(settings.text_, /name="notify_email" value="1" checked/);
  assert.equal((await a.post('/settings/notifications', {})).status, 303);
  assert.doesNotMatch((await a.get('/settings')).text_, /name="notify_email" value="1" checked/);
  const countA = mailTo(t.mailer, emailA).length;
  const swap = await b.post('/swaps', { from: '2026-12-21', to: '2026-12-21', role: 'B', note: 'Trip' });
  assert.equal(swap.status, 303);
  assert.equal(mailTo(t.mailer, emailA).length, countA, 'no email after turning alerts off');

  const countB = mailTo(t.mailer, emailB).length;
  await a.post('/messages', { body: 'Got it' });
  assert.equal(mailTo(t.mailer, emailB).length, countB + 1);
});

test('without email set up, reset says so and nothing is sent', async () => {
  const off = await startApp({ mailer: createMailer({}) });
  const noUrl = await startApp({ appUrl: '' });
  try {
    assert.match((await off.client().get('/forgot')).text_, /isn’t set up to send email/);
    const email = `nourl-${Math.random()}@example.com`;
    await noUrl.client().signup('Casey', email);
    await noUrl.client().req('/forgot', { method: 'POST', form: { email } });
    assert.equal(noUrl.mailer.sent.length, 0, 'no APP_URL means no links in email');
  } finally {
    await off.stop();
    await noUrl.stop();
  }
});

test('privacy and terms pages are public and name the operator', async () => {
  const site = await startApp({ operator: { name: 'Example Family Tools', email: 'help@example.org' } });
  try {
    const c = site.client();
    const home = await c.get('/');
    assert.match(home.text_, /href="\/privacy"/);
    assert.match(home.text_, /href="\/terms"/);
    const privacy = await c.get('/privacy');
    assert.equal(privacy.status, 200);
    assert.match(privacy.text_, /Privacy policy/);
    assert.match(privacy.text_, /Example Family Tools/);
    assert.match(privacy.text_, /mailto:help@example\.org/);
    const terms = await c.get('/terms');
    assert.equal(terms.status, 200);
    assert.match(terms.text_, /doesn’t give legal advice/);
    assert.match((await c.get('/signup')).text_, /href="\/terms"/);
  } finally {
    await site.stop();
  }
  assert.match((await t.client().get('/privacy')).text_, /the people who run this Tandem server/);
});

test('behind a proxy, rate limits count each visitor, not the proxy', async () => {
  const proxied = await startApp({ trustProxy: true, rateLimits: { signup: 2 } });
  try {
    const signup = (ip, n) => proxied.client().req('/signup', {
      method: 'POST', headers: { 'x-forwarded-for': ip },
      form: { name: 'P', email: `p${n}-${Math.random()}@example.com`, password: 'correct horse battery' },
    });
    assert.equal((await signup('203.0.113.1', 1)).status, 303);
    assert.equal((await signup('203.0.113.1', 2)).status, 303);
    assert.equal((await signup('203.0.113.1', 3)).status, 429);
    assert.equal((await signup('203.0.113.2', 4)).status, 303, 'a different visitor is not blocked');
    // A client can't dodge the limit by adding its own X-Forwarded-For entry in front.
    assert.equal((await signup('1.2.3.4, 203.0.113.1', 5)).status, 429);
  } finally {
    await proxied.stop();
  }
});

test('HEAD requests and bad URLs have no side effects', async () => {
  const { a, b } = await setupFamily(t);
  await a.post('/messages', { body: 'Are you there?' });
  assert.equal((await b.req('/messages', { method: 'HEAD' })).status, 200);
  assert.match((await a.get('/messages')).text_, /Not seen yet/, 'HEAD doesn’t mark messages read');
  assert.equal((await t.client().get('/reset/%E0%A4%A')).status, 400);
  assert.equal((await t.client().get('/static/%E0%A4%A')).status, 404);
});

test('the database schema upgrades in place and refuses newer versions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-db-'));
  try {
    const file = path.join(dir, 'tandem.db');
    const db = openDb(file);
    const version = db.prepare('PRAGMA user_version').get().user_version;
    assert.ok(version >= 1);
    db.prepare("INSERT INTO users (name, email, pw_hash, created_at) VALUES ('X', 'x@example.com', 'h', '2026-12-07')").run();
    db.close();
    const again = openDb(file);
    assert.equal(again.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1, 'reopening keeps data');
    again.close();
    const raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${version + 1}`);
    raw.close();
    assert.throws(() => openDb(file), /newer version/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CSS and JS URLs change when the files do, so deploys never serve stale code', async () => {
  const c = t.client();
  const home = await c.get('/');
  const css = /href="(\/static\/style\.css\?v=[0-9a-f]{10})"/.exec(home.text_)?.[1];
  const js = /src="(\/static\/app\.js\?v=[0-9a-f]{10})"/.exec(home.text_)?.[1];
  assert.ok(css && js, 'pages link versioned assets');
  assert.match((await c.get(css)).headers.get('cache-control'), /immutable/);
  assert.equal((await c.get('/static/style.css?v=0000000000')).headers.get('cache-control'), 'no-cache', 'a stale version isn’t cached for good');
  assert.equal((await c.get('/static/style.css')).headers.get('cache-control'), 'no-cache');
});

test('form posts from a sandboxed frame on another site (Origin: null) are refused', async () => {
  const email = `null-${Math.random()}@example.com`;
  await t.client().signup('Morgan', email);
  const res = await t.client().req('/login', { method: 'POST', headers: { origin: 'null' }, form: { email, password: 'correct horse battery' } });
  assert.equal(res.status, 403);
  assert.equal(res.headers.getSetCookie().length, 0, 'no session was started');
});

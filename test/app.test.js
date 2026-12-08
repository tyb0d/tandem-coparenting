import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startApp, setupFamily, PNG_1PX } from './helpers.js';
import { checkExport } from '../src/routes/records.js';

let t;
before(async () => { t = await startApp(); });
after(async () => { await t.stop(); });

const loc = (res) => res.headers.get('location');

test('landing page, sign-up and family setup', async () => {
  const anon = t.client();
  const home = await anon.get('/');
  assert.equal(home.status, 200);
  assert.match(home.text_, /Co-parenting, without the monthly bill/);
  assert.equal(home.headers.get('content-security-policy').includes("script-src 'self'"), true);

  const protectedPage = await anon.get('/messages');
  assert.equal(protectedPage.status, 303);
  assert.equal(loc(protectedPage), '/login?next=%2Fmessages');

  const c = t.client();
  const short = await c.signup('Sam', 'sam@example.com', 'short');
  assert.equal(short.status, 400);
  const ok = await c.signup('Sam', 'Sam@Example.com');
  assert.equal(ok.status, 303);
  assert.equal(loc(ok), '/family/new');
  const dup = await t.client().signup('Sam again', 'sam@example.com');
  assert.equal(dup.status, 400);
  assert.match(dup.text_, /already exists/);

  const badTz = await c.post('/family/new', { name: 'Fam', timezone: 'Mars/Olympus', currency: 'USD' });
  assert.equal(badTz.status, 400);
  const fam = await c.post('/family/new', { name: 'Fam', timezone: 'Europe/London', currency: 'GBP', preset: '' });
  assert.equal(fam.status, 303);
  const dash = await c.get('/');
  assert.match(dash.text_, /No schedule yet/);
  assert.match(dash.text_, /Invite the other parent/);
});

test('login, wrong password, logout', async () => {
  const c = t.client();
  await c.signup('Lou', 'lou@example.com', 'a good long password');
  await c.post('/logout');
  assert.equal(c.jar.has('sid'), false);
  const bad = await c.req('/login', { method: 'POST', form: { email: 'lou@example.com', password: 'nope nope nope' } });
  assert.equal(bad.status, 401);
  const unknown = await c.req('/login', { method: 'POST', form: { email: 'nobody@example.com', password: 'nope nope nope' } });
  assert.equal(unknown.status, 401);
  assert.match(unknown.text_, /don’t match/);
  const good = await c.req('/login?next=/calendar', { method: 'POST', form: { email: 'LOU@example.com', password: 'a good long password' } });
  assert.equal(good.status, 303);
  assert.equal(loc(good), '/calendar');
  const evil = await c.req('/login?next=//evil.example', { method: 'POST', form: { email: 'lou@example.com', password: 'a good long password' } });
  assert.equal(loc(evil), '/', 'open redirects are refused');
});

test('repeated failed logins are slowed down', async () => {
  const strict = await startApp({ rateLimits: {} });
  try {
    const c = strict.client();
    await c.signup('Pat', 'pat@example.com', 'a good long password');
    await c.post('/logout');
    const statuses = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await c.req('/login', { method: 'POST', form: { email: 'pat@example.com', password: `wrong guess ${i}` } })).status);
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.equal(statuses[10], 429);
  } finally {
    await strict.stop();
  }
});

test('invite link joins the second parent once', async () => {
  const { a, b, code } = await setupFamily(t);
  const home = await b.get('/');
  assert.match(home.text_, /Maya and Leo are with/);
  const again = await t.client().get(`/join/${code}`);
  assert.equal(again.status, 404, 'invite links work once');
  const settings = await a.get('/settings');
  assert.doesNotMatch(settings.text_, /Invite the other parent/);
  await a.post('/settings/children', { name: 'Ava' });
  assert.match((await b.get('/')).text_, /Maya, Leo, and Ava are with/);
});

test('requests without the CSRF token or from another site are refused', async () => {
  const { a } = await setupFamily(t);
  const noToken = await a.req('/messages', { method: 'POST', form: { body: 'hi' } });
  assert.equal(noToken.status, 403);
  const crossSite = await a.req('/messages', {
    method: 'POST', form: { _csrf: await a.csrf(), body: 'hi' }, headers: { origin: 'https://evil.example' },
  });
  assert.equal(crossSite.status, 403);
});

test('messages: send, escape, read receipts, live API, no editing', async () => {
  const { a, b } = await setupFamily(t);
  const sent = await a.post('/messages', { body: 'Pickup at 5 on Friday? <script>alert(1)</script>' });
  assert.equal(sent.status, 303);

  const bHome = await b.get('/');
  assert.match(bHome.text_, /1 unread message/);

  const aBefore = await a.get('/messages');
  assert.match(aBefore.text_, /Not seen yet/);
  assert.doesNotMatch(aBefore.text_, /<script>alert/);
  assert.match(aBefore.text_, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const bView = await b.get('/messages');
  assert.match(bView.text_, /Pickup at 5 on Friday/);
  const aAfter = await a.get('/messages');
  assert.match(aAfter.text_, /Seen /);

  await b.post('/messages', { body: 'Works for me.' });
  const api = await a.get('/api/messages?after=0');
  const data = JSON.parse(api.text_);
  assert.equal(data.messages.length, 2);
  assert.equal(data.messages[1].body, 'Works for me.');
  assert.equal(data.unread, 1);
  const read = await a.req('/api/messages/read', { method: 'POST', headers: { 'x-csrf-token': await a.csrf() } });
  assert.deepEqual(JSON.parse(read.text_), { marked: 1 });

  for (const p of ['/messages/1/edit', '/messages/1/delete']) {
    assert.equal((await a.post(p)).status, 404);
  }
});

test('calendar: swap requests need the other parent', async () => {
  const { a, b } = await setupFamily(t);
  // 2026-12-14 is a B day in the 2-2-3 pattern that starts 2026-12-07 with A.
  const cal = await a.get('/calendar?month=2026-12');
  assert.match(cal.text_, /aria-label="Mon, Dec 14, 2026, with Blair"/);

  const req = await a.post('/swaps', { from: '2026-12-14', to: '2026-12-14', role: 'A', note: 'Grandma visiting' });
  assert.equal(req.status, 303);
  const own = await a.post('/proposals/1/accept');
  // Proposal ids are global; find this family's from B's calendar instead.
  const bCal = await b.get('/calendar?month=2026-12');
  const id = /\/proposals\/(\d+)\/accept/.exec(bCal.text_)[1];
  assert.match(bCal.text_, /Grandma visiting/);
  const selfAccept = await a.post(`/proposals/${id}/accept`);
  assert.equal(selfAccept.status, 403);
  assert.ok([403, 404].includes(own.status));

  const accepted = await b.post(`/proposals/${id}/accept`, { note: 'Sure' });
  assert.equal(accepted.status, 303);
  const after = await a.get('/calendar?month=2026-12');
  assert.match(after.text_, /aria-label="Mon, Dec 14, 2026, with you"/);
  const twice = await b.post(`/proposals/${id}/accept`);
  assert.equal(twice.status, 404);

  const ev = await b.post('/events', { title: 'Dentist', date: '2026-12-16', time: '15:30' });
  assert.equal(ev.status, 303);
  const withEvent = await a.get('/calendar?month=2026-12');
  assert.match(withEvent.text_, /3:30\sPM Dentist/, 'event times read like the rest of the app');
  const evId = /\/events\/(\d+)\/cancel/.exec((await b.get('/calendar?month=2026-12')).text_)[1];
  assert.equal((await a.post(`/events/${evId}/cancel`)).status, 403, 'only the creator can cancel');
  assert.equal((await b.post(`/events/${evId}/cancel`)).status, 303);
});

test('schedule changes are proposals once both parents are in', async () => {
  const { a, b } = await setupFamily(t);
  await b.post('/settings/schedule', { preset: 'alternating-weeks', start: '2026-12-07', first: 'me', note: 'Simpler for school' });
  const aCal = await a.get('/calendar?month=2026-12');
  assert.match(aCal.text_, /Schedule change/);
  assert.match(aCal.text_, /Simpler for school/);
  assert.match(aCal.text_, /aria-label="Tue, Dec 8, 2026, with you"/, 'unchanged until accepted');
  const id = /\/proposals\/(\d+)\/accept/.exec(aCal.text_)[1];
  await a.post(`/proposals/${id}/accept`);
  const after = await a.get('/calendar?month=2026-12');
  assert.match(after.text_, /aria-label="Tue, Dec 8, 2026, with Blair"/);
});

test('a declined request and its reason stay visible to the parent who asked', async () => {
  const { a, b } = await setupFamily(t);
  await b.post('/swaps', { from: '2026-12-19', to: '2026-12-20', role: 'B', note: 'Tournament weekend' });
  const bWaiting = await b.get('/calendar?month=2026-12');
  assert.match(bWaiting.text_, /<h2>Waiting for Alex<\/h2>/);
  assert.doesNotMatch(bWaiting.text_, /Needs your reply/);

  const aCal = await a.get('/calendar?month=2026-12');
  assert.match(aCal.text_, /<h2>Needs your reply<\/h2>/);
  const id = /\/proposals\/(\d+)\/decline/.exec(aCal.text_)[1];
  await a.post(`/proposals/${id}/decline`, { note: 'That’s my family reunion' });

  const bCal = await b.get('/calendar?month=2026-12');
  assert.match(bCal.text_, /Recent answers to your requests/);
  assert.match(bCal.text_, /Declined<\/span>/);
  assert.match(bCal.text_, /That’s my family reunion/);
  assert.doesNotMatch(bCal.text_, /Waiting for Alex/);
  assert.doesNotMatch((await a.get('/calendar?month=2026-12')).text_, /Recent answers/, 'only the asker sees answers');
});

test('expenses: receipts, review, balance and payments', async () => {
  const { a, b } = await setupFamily(t);
  const added = await a.postMultipart('/expenses', {
    amount: '100.00', spent_on: '2026-12-05', description: 'Soccer registration', category: 'Activities', payer_share_pct: '50',
  }, [{ field: 'receipt', data: PNG_1PX, type: 'image/png', filename: 'receipt.png' }]);
  assert.equal(added.status, 303);

  const fake = await a.postMultipart('/expenses', {
    amount: '5', spent_on: '2026-12-05', description: 'Sneaky', category: 'Other', payer_share_pct: '50',
  }, [{ field: 'receipt', data: Buffer.from('<html><script>alert(1)</script></html>'), type: 'image/png', filename: 'x.png' }]);
  assert.equal(fake.status, 400);

  let aView = await a.get('/expenses');
  assert.match(aView.text_, /You’re all square/, 'pending expenses don’t count yet');
  const bView = await b.get('/expenses');
  const expId = /\/expenses\/(\d+)\/approve/.exec(bView.text_)[1];
  const receiptId = /\/receipts\/(\d+)/.exec(bView.text_)[1];
  const receipt = await b.get(`/receipts/${receiptId}`);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.headers.get('content-type'), 'image/png');
  assert.deepEqual(receipt.body_, PNG_1PX);

  const outsider = (await setupFamily(t)).a;
  assert.equal((await outsider.get(`/receipts/${receiptId}`)).status, 404, 'other families can’t see receipts');
  assert.equal((await a.post(`/expenses/${expId}/approve`)).status, 403, 'can’t approve your own expense');

  await b.post(`/expenses/${expId}/approve`);
  aView = await a.get('/expenses');
  assert.match(aView.text_, /Blair owes you <strong>\$50\.00<\/strong>/);

  await b.post('/payments', { amount: '50', paid_on: '2026-12-06', note: 'Venmo' });
  aView = await a.get('/expenses');
  const payId = /\/payments\/(\d+)\/confirm/.exec(aView.text_)[1];
  assert.match(aView.text_, /Waiting for confirmation/);
  assert.equal((await b.post(`/payments/${payId}/confirm`)).status, 403);
  await a.post(`/payments/${payId}/confirm`);
  aView = await a.get('/expenses');
  assert.match(aView.text_, /You’re all square/);
});

test('records: export verifies, report shows reads, tampering is caught', async () => {
  const { a, b } = await setupFamily(t);
  await a.post('/messages', { body: 'Can we talk about winter break?' });
  await b.get('/messages');
  await b.post('/messages', { body: 'Yes, Tuesday works.' });

  const records = await a.get('/records');
  assert.match(records.text_, /Record check passed/);

  const exp = await a.get('/records/export.json');
  assert.match(exp.headers.get('content-disposition'), /attachment; filename="tandem-record-/);
  const data = JSON.parse(exp.text_);
  const result = checkExport(data);
  assert.equal(result.ok, true);
  assert.equal(result.head.seq, data.entries.length);

  const file = path.join(t.dataDir, 'export.json');
  fs.writeFileSync(file, exp.text_);
  const cli = execFileSync(process.execPath, ['scripts/verify-export.js', file], { encoding: 'utf8' });
  assert.match(cli, /^INTACT/);

  const report = await a.get('/records/report?from=2020-01-01&to=2099-01-01&messages=1&calendar=1&money=1&appendix=1');
  assert.equal(report.status, 200);
  assert.match(report.text_, /Can we talk about winter break\?/);
  assert.match(report.text_, /Record check<\/th><td>Passed/);
  assert.match(report.text_, /Blair joined the family space/);
  assert.doesNotMatch(report.text_.split('Can we talk about winter break?')[1].split('</tr>')[0], /Not opened/, 'first message shows when it was opened');

  // Someone edits a message straight in the database.
  const tampered = structuredClone(data);
  tampered.entries.find((e) => e.kind === 'message.sent').payload.body = 'I never asked about winter break.';
  const bad = checkExport(tampered);
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /was changed after it was written/);

  const fid = data.family.id;
  t.app.db.prepare("UPDATE ledger SET payload = replace(payload, 'winter break', 'nothing') WHERE family_id = ? AND kind = 'message.sent'").run(fid);
  const after = await a.get('/records');
  assert.match(after.text_, /Record check failed/);

  // The public checker flags the mismatch between the old export and the server.
  const fd = new FormData();
  fd.set('file', new Blob([exp.text_], { type: 'application/json' }), 'record.json');
  const checked = await a.req('/verify', { method: 'POST', body: fd });
  assert.match(checked.text_, /This record is intact/);
  assert.match(checked.text_, /does not match the record stored on this server/);
});

test('record check: every kind of action keeps the app and record in step; edits outside the record are caught', async () => {
  const { a, b } = await setupFamily(t);
  // One of everything.
  await a.post('/messages', { body: 'Hello' });
  await b.get('/messages');
  await a.post('/settings/children', { name: 'Ava' });
  await a.post('/settings/profile', { name: 'Alexandra' });
  await a.post('/settings/family', { name: 'Riveras', timezone: 'America/New_York', currency: 'CAD' });
  await a.post('/events', { title: 'Recital', date: '2026-12-20', notes: 'Bring flowers' });
  await a.post('/events', { title: 'Cancelled thing', date: '2026-12-21' });
  const evId = /\/events\/(\d+)\/cancel/.exec((await a.get('/calendar?month=2026-12')).text_.split('Cancelled thing')[1])?.[1];
  await a.post(`/events/${evId}/cancel`);
  await a.post('/swaps', { from: '2026-12-24', to: '2026-12-26', role: 'A', note: 'Holidays' });
  await b.post('/settings/schedule', { preset: 'alternating-weeks', start: '2026-12-07', first: 'me' });
  let page = await b.get('/calendar?month=2026-12');
  const swapId = /\/proposals\/(\d+)\/accept/.exec(page.text_)[1];
  await b.post(`/proposals/${swapId}/decline`, { note: 'Not this year' });
  page = await a.get('/calendar?month=2026-12');
  await a.post(`/proposals/${/\/proposals\/(\d+)\/accept/.exec(page.text_)[1]}/accept`);
  await a.postMultipart('/expenses', { amount: '30', spent_on: '2026-12-01', description: 'Books', category: 'School', payer_share_pct: '60' },
    [{ field: 'receipt', data: PNG_1PX, type: 'image/png', filename: 'r.png' }]);
  await a.postMultipart('/expenses', { amount: '12', spent_on: '2026-12-02', description: 'Snacks', category: 'Food', payer_share_pct: '50' });
  page = await b.get('/expenses');
  const [first, second] = [...page.text_.matchAll(/\/expenses\/(\d+)\/approve/g)].map((m) => m[1]);
  await b.post(`/expenses/${first}/approve`);
  await b.post(`/expenses/${second}/dispute`, { note: 'Not agreed' });
  await b.post('/payments', { amount: '12', paid_on: '2026-12-03' });
  page = await a.get('/expenses');
  await a.post(`/payments/${/\/payments\/(\d+)\/confirm/.exec(page.text_)[1]}/confirm`);

  const ok = await a.get('/records');
  assert.match(ok.text_, /Record check passed: \d+ entries, all intact, and everything shown in the app matches them/);

  // Someone edits a message in the table the app displays, leaving the record alone.
  const fid = t.app.db.prepare('SELECT family_id FROM users WHERE name = ?').get('Alexandra').family_id;
  t.app.db.prepare("UPDATE messages SET body = 'Goodbye' WHERE family_id = ?").run(fid);
  let bad = await a.get('/records');
  assert.match(bad.text_, /Record check failed: .*message #\d+ differs from the record/);
  t.app.db.prepare("UPDATE messages SET body = 'Hello' WHERE family_id = ?").run(fid);

  // Or swaps out a receipt photo.
  const rec = t.app.db.prepare('SELECT r.id, r.data FROM receipts r WHERE r.family_id = ?').get(fid);
  t.app.db.prepare('UPDATE receipts SET data = ? WHERE id = ?').run(Buffer.concat([Buffer.from(rec.data), Buffer.from('x')]), rec.id);
  bad = await a.get('/records');
  assert.match(bad.text_, /the receipt for expense #\d+ was changed/);
  t.app.db.prepare('UPDATE receipts SET data = ? WHERE id = ?').run(rec.data, rec.id);

  // Or quietly marks an expense approved.
  t.app.db.prepare("UPDATE expenses SET status = 'approved' WHERE family_id = ? AND status = 'disputed'").run(fid);
  bad = await a.get('/records');
  assert.match(bad.text_, /expense #\d+ differs from the record/);
});

test('fingerprint API returns the entry a browser saw before', async () => {
  const { a } = await setupFamily(t);
  const first = JSON.parse((await a.get('/api/fingerprint')).text_);
  await a.post('/messages', { body: 'hello' });
  const later = JSON.parse((await a.get(`/api/fingerprint?seq=${first.head.seq}`)).text_);
  assert.equal(later.at.hash, first.head.hash);
  assert.equal(later.head.seq, first.head.seq + 1);
});

test('static files are served and path traversal is blocked', async () => {
  const c = t.client();
  assert.equal((await c.get('/static/style.css')).status, 200);
  assert.equal((await c.get('/static/..%2f..%2fpackage.json')).status, 404);
  assert.equal((await c.get('/static/../src/app.js')).status, 404);
});

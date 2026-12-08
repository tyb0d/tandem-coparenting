import crypto from 'node:crypto';
import { html, raw, csrfField } from '../html.js';
import { tx } from '../db.js';
import { baseUrl } from '../urls.js';
import { append } from '../ledger.js';
import { hashPassword, verifyPassword, destroyOtherSessions, MIN_PASSWORD } from '../auth.js';
import { PRESETS, presetById, presetForCycle, normalizeCycle, flipCycle, split } from '../schedule.js';
import { HttpError, CURRENCIES, isValidTimeZone, isYmd, mondayOf, todayIn, fmtDate } from '../util.js';
import { notify, emailEnabled } from '../notify.js';

const newInviteCode = () => crypto.randomBytes(12).toString('base64url');

const origin = (ctx) => baseUrl(ctx.req, ctx.app);

// ---- Shared schedule form ------------------------------------------------------

export function scheduleFields(values = {}) {
  const preset = values.preset ?? '';
  return html`<fieldset class="stack">
    <legend>Custody schedule</legend>
    <label>Pattern
      <select name="preset" data-toggle-custom>
        <option value="" ${preset === '' ? raw('selected') : ''}>No regular schedule yet</option>
        ${PRESETS.map((p) => html`<option value="${p.id}" ${preset === p.id ? raw('selected') : ''}>${p.label}</option>`)}
        <option value="custom" ${preset === 'custom' ? raw('selected') : ''}>Custom pattern…</option>
      </select>
    </label>
    <label class="custom-cycle" ${preset === 'custom' ? '' : raw('data-hidden')}>Custom pattern
      <input name="custom_cycle" maxlength="56" placeholder="e.g. AABBAAABBAABBB" value="${values.custom_cycle ?? ''}" pattern="[ABab ]{1,56}">
      <small class="muted">One letter per day, starting on the first day below. A = whoever has the first day, B = the other parent.</small>
    </label>
    <label>First day of the pattern
      <input type="date" name="start" value="${values.start ?? ''}">
      <small class="muted">Most patterns start on a Monday.</small>
    </label>
    <label>Who has the kids on the first day?
      <select name="first">
        <option value="me" ${values.first !== 'other' ? raw('selected') : ''}>Me</option>
        <option value="other" ${values.first === 'other' ? raw('selected') : ''}>The other parent</option>
      </select>
    </label>
  </fieldset>`;
}

// Returns { cycle, start } | { none: true } | { error }
export function parseSchedule(f, myRole) {
  const preset = f.str('preset', 40);
  if (!preset) return { none: true };
  let cycle;
  if (preset === 'custom') {
    cycle = normalizeCycle(f.get('custom_cycle'));
    if (!cycle) return { error: 'Enter a custom pattern using only the letters A and B (up to 56 days).' };
  } else {
    cycle = presetById(preset)?.cycle;
    if (!cycle) return { error: 'Pick a schedule pattern.' };
  }
  const start = f.str('start', 10);
  if (!isYmd(start)) return { error: 'Pick the first day of the pattern.' };
  // In the form, "A" means whoever has the first day. Store it by role.
  const firstRole = f.get('first') === 'other' ? (myRole === 'A' ? 'B' : 'A') : myRole;
  return { cycle: firstRole === 'A' ? cycle : flipCycle(cycle), start };
}

export function describeSchedule(ctx, family = ctx.family) {
  if (!family.schedule_cycle) return 'No regular schedule set.';
  const preset = presetForCycle(family.schedule_cycle) ?? presetForCycle(flipCycle(family.schedule_cycle));
  const s = split(family.schedule_cycle);
  const label = preset ? preset.label : `Custom ${family.schedule_cycle.length}-day pattern`;
  return `${label}, starting ${fmtDate(family.schedule_start)}. ${ctx.roleName('A')}: ${s.A}% of days, ${ctx.roleName('B')}: ${s.B}%.`;
}

function scheduleValuesFor(ctx) {
  const f = ctx.family;
  if (!f?.schedule_cycle) return { start: mondayOf(ctx.today ?? todayIn('UTC')) };
  const mineFirst = f.schedule_cycle[0] === ctx.user.role;
  const asA = f.schedule_cycle[0] === 'A' ? f.schedule_cycle : flipCycle(f.schedule_cycle);
  const preset = presetForCycle(asA);
  return { preset: preset ? preset.id : 'custom', custom_cycle: preset ? '' : asA, start: f.schedule_start, first: mineFirst ? 'me' : 'other' };
}

// ---- Pages ----------------------------------------------------------------------

function newFamilyPage(ctx, { error, values = {} } = {}, status = 200) {
  ctx.render({
    title: 'Set up your family',
    body: html`<section class="card narrow">
      <h1>Set up your family</h1>
      <p class="muted">You can change any of this later. Next, you'll get a link to invite the other parent.</p>
      ${error ? html`<p class="notice danger" role="alert">${error}</p>` : ''}
      <form method="post" action="/family/new" class="stack">
        ${csrfField(ctx)}
        <label>Name for this space <input name="name" required maxlength="60" value="${values.name ?? 'Our family'}"></label>
        <label>Children's first names <input name="children" maxlength="300" placeholder="e.g. Maya, Leo" value="${values.children ?? ''}">
          <small class="muted">Separate names with commas.</small></label>
        <div class="row">
          <label>Time zone <input name="timezone" list="timezones" data-default-timezone required value="${values.timezone ?? ''}"></label>
          <label>Currency <select name="currency">${CURRENCIES.map((c) => html`<option ${c === (values.currency ?? 'USD') ? raw('selected') : ''}>${c}</option>`)}</select></label>
        </div>
        <datalist id="timezones">${Intl.supportedValuesOf('timeZone').map((tz) => html`<option value="${tz}">`)}</datalist>
        ${scheduleFields({ start: mondayOf(todayIn('UTC')), ...values })}
        <button class="primary">Continue</button>
      </form>
    </section>`,
  }, status);
}

export function register(r, app) {
  r.get('/family/new', (ctx) => (ctx.family ? ctx.redirect('/') : newFamilyPage(ctx)), { auth: 'user' });

  r.post('/family/new', async (ctx) => {
    if (ctx.family) return ctx.redirect('/');
    const f = await ctx.form();
    const values = {
      name: f.str('name', 60), children: f.str('children', 300), timezone: f.str('timezone', 60),
      currency: f.str('currency', 3), preset: f.str('preset', 40), custom_cycle: f.str('custom_cycle', 80),
      start: f.str('start', 10), first: f.str('first', 10),
    };
    if (!values.name) return newFamilyPage(ctx, { error: 'Give this space a name.', values }, 400);
    if (!isValidTimeZone(values.timezone)) return newFamilyPage(ctx, { error: 'Pick a time zone from the list, like America/Chicago.', values }, 400);
    if (!CURRENCIES.includes(values.currency)) return newFamilyPage(ctx, { error: 'Pick a currency.', values }, 400);
    const schedule = parseSchedule(f, 'A');
    if (schedule.error) return newFamilyPage(ctx, { error: schedule.error, values }, 400);
    const children = values.children.split(',').map((s) => s.trim().slice(0, 40)).filter(Boolean).slice(0, 12);

    tx(ctx.db, () => {
      const now = new Date().toISOString();
      const { lastInsertRowid } = ctx.db.prepare(`INSERT INTO families (name, timezone, currency, invite_code, schedule_cycle, schedule_start, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(values.name, values.timezone, values.currency, newInviteCode(), schedule.cycle ?? null, schedule.start ?? null, now);
      const familyId = Number(lastInsertRowid);
      ctx.db.prepare("UPDATE users SET family_id = ?, role = 'A' WHERE id = ?").run(familyId, ctx.user.id);
      for (const name of children) ctx.db.prepare('INSERT INTO children (family_id, name) VALUES (?, ?)').run(familyId, name);
      append(ctx.db, familyId, 'family.created', ctx.user.id, {
        name: values.name, timezone: values.timezone, currency: values.currency, children, parent: ctx.user.name,
      }, now);
      if (schedule.cycle) append(ctx.db, familyId, 'schedule.set', ctx.user.id, { cycle: schedule.cycle, start: schedule.start }, now);
    });
    ctx.flash('Your family space is ready. Now invite the other parent.');
    ctx.redirect('/settings#invite');
  }, { auth: 'user' });

  // ---- Joining with an invite link ----

  r.get('/join/:code', (ctx) => {
    const fam = ctx.db.prepare('SELECT id, name FROM families WHERE invite_code = ?').get(ctx.params.code);
    if (!fam) throw new HttpError(404, 'This invite link is no longer valid. Ask the other parent to send a new one.');
    const inviter = ctx.db.prepare("SELECT name FROM users WHERE family_id = ? AND role = 'A'").get(fam.id);
    const next = encodeURIComponent(`/join/${ctx.params.code}`);
    let action;
    if (!ctx.user) {
      action = html`<p><a class="button primary" href="/signup?next=${next}">Create an account</a> <a class="button" href="/login?next=${next}">I already have an account</a></p>`;
    } else if (ctx.user.family_id === fam.id) {
      return ctx.redirect('/');
    } else if (ctx.user.family_id) {
      action = html`<p class="notice">You're already part of a family space. Each account can belong to one family for now.</p>`;
    } else {
      action = html`<form method="post" action="/join/${ctx.params.code}">${csrfField(ctx)}<button class="primary">Join ${fam.name}</button></form>`;
    }
    ctx.render({
      title: 'You’re invited',
      body: html`<section class="card narrow">
        <h1>${inviter?.name ?? 'A parent'} invited you to ${fam.name}</h1>
        <p>Tandem is a free place for co-parents to share a custody calendar, split expenses and keep a clear message history.</p>
        <p class="muted">Messages and records can't be edited or deleted by either parent.</p>
        ${action}
      </section>`,
    });
  }, { auth: 'none' });

  r.post('/join/:code', (ctx) => {
    if (ctx.user.family_id) throw new HttpError(400, "You're already part of a family space.");
    const joined = tx(ctx.db, () => {
      const fam = ctx.db.prepare('SELECT id FROM families WHERE invite_code = ?').get(ctx.params.code);
      if (!fam) return false;
      const count = ctx.db.prepare('SELECT COUNT(*) AS n FROM users WHERE family_id = ?').get(fam.id).n;
      if (count >= 2) return false;
      ctx.db.prepare("UPDATE users SET family_id = ?, role = 'B' WHERE id = ?").run(fam.id, ctx.user.id);
      ctx.db.prepare('UPDATE families SET invite_code = NULL WHERE id = ?').run(fam.id);
      append(ctx.db, fam.id, 'parent.joined', ctx.user.id, { name: ctx.user.name });
      return fam.id;
    });
    if (!joined) throw new HttpError(404, 'This invite link is no longer valid. Ask the other parent to send a new one.');
    const inviter = ctx.db.prepare("SELECT id FROM users WHERE family_id = ? AND role = 'A'").get(joined);
    notify(ctx, inviter?.id, { subject: `${ctx.user.name} joined your family space`, line: `${ctx.user.name} accepted your invite. You can now message each other and share the calendar and expenses.`, path: '/' });
    ctx.flash('You’re in. Everything you both do here is saved to your shared record.');
    ctx.redirect('/');
  }, { auth: 'user' });

  // ---- Settings ----

  r.get('/settings', (ctx) => settingsPage(ctx));

  r.post('/settings/invite/reset', (ctx) => {
    if (ctx.other) throw new HttpError(400, 'Both parents have already joined.');
    ctx.db.prepare('UPDATE families SET invite_code = ? WHERE id = ?').run(newInviteCode(), ctx.family.id);
    ctx.flash('Made a new invite link. The old one no longer works.');
    ctx.redirect('/settings#invite');
  });

  r.post('/settings/schedule', async (ctx) => {
    const f = await ctx.form();
    const s = parseSchedule(f, ctx.user.role);
    if (s.error) return settingsPage(ctx, { scheduleError: s.error }, 400);
    const cycle = s.cycle ?? null;
    const start = s.start ?? null;
    if (!ctx.other) {
      tx(ctx.db, () => {
        ctx.db.prepare('UPDATE families SET schedule_cycle = ?, schedule_start = ? WHERE id = ?').run(cycle, start, ctx.family.id);
        append(ctx.db, ctx.family.id, 'schedule.set', ctx.user.id, { cycle, start });
      });
      ctx.flash('Schedule saved.');
      return ctx.redirect('/calendar');
    }
    const note = f.str('note', 500);
    tx(ctx.db, () => {
      const { lastInsertRowid } = ctx.db.prepare(`INSERT INTO proposals (family_id, type, data, note, requested_by, created_at)
        VALUES (?, 'schedule', ?, ?, ?, ?)`).run(ctx.family.id, JSON.stringify({ cycle, start }), note || null, ctx.user.id, new Date().toISOString());
      append(ctx.db, ctx.family.id, 'schedule.proposed', ctx.user.id, { proposal: Number(lastInsertRowid), cycle, start, note: note || null });
    });
    notify(ctx, ctx.other.id, { subject: `${ctx.user.name} proposed a new schedule`, line: `${ctx.user.name} proposed a new custody schedule. Open the calendar to accept or decline.`, path: '/calendar' });
    ctx.flash(`Sent to ${ctx.other.name}. The schedule changes once they accept.`);
    ctx.redirect('/calendar');
  });

  r.post('/settings/children', async (ctx) => {
    const name = (await ctx.form()).str('name', 40);
    if (!name) return ctx.redirect('/settings');
    tx(ctx.db, () => {
      ctx.db.prepare('INSERT INTO children (family_id, name) VALUES (?, ?)').run(ctx.family.id, name);
      append(ctx.db, ctx.family.id, 'child.added', ctx.user.id, { name });
    });
    ctx.flash(`Added ${name}.`);
    ctx.redirect('/settings');
  });

  r.post('/settings/family', async (ctx) => {
    const f = await ctx.form();
    const name = f.str('name', 60);
    const timezone = f.str('timezone', 60);
    const currency = f.str('currency', 3);
    if (!name || !isValidTimeZone(timezone) || !CURRENCIES.includes(currency)) {
      return settingsPage(ctx, { familyError: 'Check the name, time zone and currency.' }, 400);
    }
    tx(ctx.db, () => {
      ctx.db.prepare('UPDATE families SET name = ?, timezone = ?, currency = ? WHERE id = ?').run(name, timezone, currency, ctx.family.id);
      append(ctx.db, ctx.family.id, 'family.updated', ctx.user.id, { name, timezone, currency });
    });
    ctx.flash('Family settings saved.');
    ctx.redirect('/settings');
  });

  r.post('/settings/notifications', async (ctx) => {
    const on = (await ctx.form()).get('notify_email') === '1';
    ctx.db.prepare('UPDATE users SET notify_email = ? WHERE id = ?').run(on ? 1 : 0, ctx.user.id);
    ctx.flash(on ? 'Email alerts are on.' : 'Email alerts are off.');
    ctx.redirect('/settings');
  });

  r.post('/settings/profile', async (ctx) => {
    const name = (await ctx.form()).str('name', 60);
    if (!name) return settingsPage(ctx, { profileError: 'Your name can’t be empty.' }, 400);
    tx(ctx.db, () => {
      ctx.db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, ctx.user.id);
      if (name !== ctx.user.name) append(ctx.db, ctx.family.id, 'parent.renamed', ctx.user.id, { from: ctx.user.name, to: name });
    });
    ctx.flash('Name updated.');
    ctx.redirect('/settings');
  });

  r.post('/settings/password', async (ctx) => {
    const f = await ctx.form();
    const current = f.get('current') ?? '';
    const next = f.get('password') ?? '';
    const row = ctx.db.prepare('SELECT pw_hash FROM users WHERE id = ?').get(ctx.user.id);
    if (!(await verifyPassword(current, row.pw_hash))) return settingsPage(ctx, { passwordError: 'Your current password is wrong.' }, 400);
    if (next.length < MIN_PASSWORD || next.length > 200) return settingsPage(ctx, { passwordError: `Use at least ${MIN_PASSWORD} characters.` }, 400);
    ctx.db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(await hashPassword(next), ctx.user.id);
    destroyOtherSessions(ctx.db, ctx.user.id, ctx.cookies.sid);
    ctx.flash('Password changed. Other devices were logged out.');
    ctx.redirect('/settings');
  });
}

function settingsPage(ctx, errors = {}, status = 200) {
  const fam = ctx.family;
  const notifyOn = ctx.db.prepare('SELECT notify_email FROM users WHERE id = ?').get(ctx.user.id).notify_email === 1;
  const inviteUrl = fam.invite_code ? `${origin(ctx)}/join/${fam.invite_code}` : null;
  ctx.render({
    title: 'Settings',
    active: 'settings',
    body: html`
    ${!ctx.other ? html`<section class="card highlight" id="invite">
      <h2>Invite the other parent</h2>
      <p>Send them this link. It works once, for one person.</p>
      <div class="copy-row"><input readonly value="${inviteUrl}" aria-label="Invite link" data-select-on-focus><button type="button" class="button" data-copy="${inviteUrl}">Copy</button></div>
      <form method="post" action="/settings/invite/reset" class="inline">${csrfField(ctx)}<button class="linklike">Make a new link</button></form>
    </section>` : ''}

    <section class="card" id="schedule">
      <h2>Custody schedule</h2>
      <p>${describeSchedule(ctx)}</p>
      ${errors.scheduleError ? html`<p class="notice danger" role="alert">${errors.scheduleError}</p>` : ''}
      <details ${errors.scheduleError ? raw('open') : ''}>
        <summary>${ctx.other ? 'Propose a new schedule' : 'Change the schedule'}</summary>
        <form method="post" action="/settings/schedule" class="stack">
          ${csrfField(ctx)}
          ${scheduleFields(scheduleValuesFor(ctx))}
          ${ctx.other ? html`<label>Note to ${ctx.other.name} (optional) <textarea name="note" maxlength="500" rows="2"></textarea></label>
            <p class="muted">${ctx.other.name} has to accept before the schedule changes.</p>` : ''}
          <button class="primary">${ctx.other ? 'Send proposal' : 'Save schedule'}</button>
        </form>
      </details>
    </section>

    <section class="card">
      <h2>Children</h2>
      ${ctx.children.length ? html`<ul class="plain">${ctx.children.map((c) => html`<li>${c.name}</li>`)}</ul>` : html`<p class="muted">No children added yet.</p>`}
      <form method="post" action="/settings/children" class="row">${csrfField(ctx)}
        <label class="grow">Add a child <input name="name" maxlength="40" required></label><button class="button">Add</button>
      </form>
    </section>

    <section class="card">
      <h2>Family</h2>
      ${errors.familyError ? html`<p class="notice danger" role="alert">${errors.familyError}</p>` : ''}
      <form method="post" action="/settings/family" class="stack">${csrfField(ctx)}
        <label>Name <input name="name" maxlength="60" required value="${fam.name}"></label>
        <div class="row">
          <label>Time zone <input name="timezone" list="timezones" required value="${fam.timezone}"></label>
          <label>Currency <select name="currency">${CURRENCIES.map((c) => html`<option ${c === fam.currency ? raw('selected') : ''}>${c}</option>`)}</select></label>
        </div>
        <datalist id="timezones">${Intl.supportedValuesOf('timeZone').map((tz) => html`<option value="${tz}">`)}</datalist>
        <button class="button">Save</button>
      </form>
    </section>

    <section class="card">
      <h2>Your account</h2>
      ${errors.profileError ? html`<p class="notice danger" role="alert">${errors.profileError}</p>` : ''}
      <form method="post" action="/settings/profile" class="row">${csrfField(ctx)}
        <label class="grow">Your name <input name="name" maxlength="60" required value="${ctx.user.name}"></label><button class="button">Save</button>
      </form>
      <p class="muted">Signed in as ${ctx.user.email}.</p>
      <form method="post" action="/settings/notifications" class="stack">${csrfField(ctx)}
        <label class="check"><input type="checkbox" name="notify_email" value="1" ${notifyOn ? raw('checked') : ''}>
          Email me when there’s a new message or something to review</label>
        <small class="muted">${emailEnabled(ctx.app) ? 'Emails never include message text or details.' : 'This server isn’t set up to send email yet.'}</small>
        <div><button class="button">Save</button></div>
      </form>
      ${errors.passwordError ? html`<p class="notice danger" role="alert">${errors.passwordError}</p>` : ''}
      <details ${errors.passwordError ? raw('open') : ''}><summary>Change password</summary>
        <form method="post" action="/settings/password" class="stack">${csrfField(ctx)}
          <label>Current password <input type="password" name="current" required autocomplete="current-password"></label>
          <label>New password <input type="password" name="password" required minlength="${MIN_PASSWORD}" autocomplete="new-password"></label>
          <button class="button">Change password</button>
        </form>
      </details>
    </section>`,
  }, status);
}

import { html, raw, csrfField } from '../html.js';
import { tx } from '../db.js';
import { append } from '../ledger.js';
import { roleOn } from '../schedule.js';
import { describeSchedule } from './family.js';
import { HttpError, isYmd, addDays, dayNumber, mondayOf, fmtDate, fmtDateTime, fmtClock } from '../util.js';
import { notify } from '../notify.js';

export function acceptedSwaps(db, familyId) {
  return db.prepare(`SELECT data FROM proposals WHERE family_id = ? AND type = 'swap' AND status = 'accepted' ORDER BY responded_at, id`)
    .all(familyId).map((p) => JSON.parse(p.data));
}

export function pendingProposals(db, familyId) {
  return db.prepare(`SELECT * FROM proposals WHERE family_id = ? AND status = 'pending' ORDER BY id`).all(familyId)
    .map((p) => ({ ...p, data: JSON.parse(p.data) }));
}

export function describeProposal(ctx, p) {
  if (p.type === 'swap') {
    const { from, to, role } = p.data;
    const range = from === to ? fmtDate(from) : `${fmtDate(from)} – ${fmtDate(to)}`;
    const who = ctx.roleName(role);
    return `${range}: kids with ${who === 'You' ? 'you' : who}`;
  }
  return `New schedule: ${describeSchedule(ctx, { schedule_cycle: p.data.cycle, schedule_start: p.data.start })}`;
}

export function proposalCard(ctx, p) {
  const mine = p.requested_by === ctx.user.id;
  return html`<li class="proposal">
    <div><strong>${p.type === 'swap' ? 'Day swap' : 'Schedule change'}</strong> requested by ${ctx.nameOf(p.requested_by)}
      <span class="muted small">· ${fmtDateTime(p.created_at, ctx.family.timezone)}</span></div>
    <div>${describeProposal(ctx, p)}</div>
    ${p.note ? html`<blockquote>${p.note}</blockquote>` : ''}
    ${mine
      ? html`<form method="post" action="/proposals/${p.id}/withdraw" class="inline">${csrfField(ctx)}<span class="muted">Waiting for ${ctx.other?.name ?? 'the other parent'}.</span> <button class="linklike">Withdraw</button></form>`
      : html`<form method="post" class="respond stack">${csrfField(ctx)}
          <label>Reply (optional) <input name="note" maxlength="300"></label>
          <div class="row"><button class="primary" formaction="/proposals/${p.id}/accept">Accept</button><button class="button" formaction="/proposals/${p.id}/decline">Decline</button></div>
        </form>`}
  </li>`;
}

// Your own requests the other parent answered in the last two weeks, so a
// decline (and the reason) doesn't just silently disappear from the page.
function recentAnswers(ctx) {
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  return ctx.db.prepare(`SELECT * FROM proposals WHERE family_id = ? AND requested_by = ? AND status IN ('accepted', 'declined')
    AND responded_at >= ? ORDER BY responded_at DESC LIMIT 5`).all(ctx.family.id, ctx.user.id, since)
    .map((p) => ({ ...p, data: JSON.parse(p.data) }));
}

function answerCard(ctx, p) {
  return html`<li class="proposal">
    <div><span class="status status-${p.status === 'accepted' ? 'approved' : 'disputed'}">${p.status === 'accepted' ? 'Accepted' : 'Declined'}</span>
      <strong>${p.type === 'swap' ? 'Day swap' : 'Schedule change'}</strong> by ${ctx.nameOf(p.responded_by)}
      <span class="muted small">· ${fmtDateTime(p.responded_at, ctx.family.timezone)}</span></div>
    <div>${describeProposal(ctx, p)}</div>
    ${p.response_note ? html`<blockquote>${p.response_note}</blockquote>` : ''}
  </li>`;
}

function monthParam(ctx) {
  const m = ctx.query.get('month');
  if (m && /^\d{4}-\d{2}$/.test(m) && isYmd(`${m}-01`)) return m;
  return ctx.today.slice(0, 7);
}

function shiftMonth(month, delta) {
  const [y, mo] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

export function register(r) {
  r.get('/calendar', (ctx) => {
    const month = monthParam(ctx);
    const first = `${month}-01`;
    const last = addDays(`${shiftMonth(month, 1)}-01`, -1);
    const gridStart = mondayOf(first);
    const gridEnd = addDays(mondayOf(last), 6);
    const swaps = acceptedSwaps(ctx.db, ctx.family.id);
    const events = ctx.db.prepare(`SELECT * FROM events WHERE family_id = ? AND cancelled_at IS NULL AND date BETWEEN ? AND ? ORDER BY date, time`)
      .all(ctx.family.id, gridStart, gridEnd);
    const eventsByDay = Map.groupBy(events, (e) => e.date);
    const days = [];
    for (let d = gridStart; d <= gridEnd; d = addDays(d, 1)) days.push(d);
    const pending = pendingProposals(ctx.db, ctx.family.id);
    const toAnswer = pending.filter((p) => p.requested_by !== ctx.user.id);
    const mineWaiting = pending.filter((p) => p.requested_by === ctx.user.id);
    const answers = recentAnswers(ctx);
    const monthLabel = fmtDate(first, { month: 'long', year: 'numeric' });
    const hasSchedule = Boolean(ctx.family.schedule_cycle) || swaps.length > 0;
    const monthEvents = events.filter((e) => e.date >= first && e.date <= last);

    ctx.render({
      title: 'Calendar',
      active: 'calendar',
      body: html`
      ${toAnswer.length ? html`<section class="card highlight"><h2>Needs your reply</h2><ul class="plain proposals">${toAnswer.map((p) => proposalCard(ctx, p))}</ul></section>` : ''}
      ${mineWaiting.length ? html`<section class="card"><h2>Waiting for ${ctx.other?.name ?? 'the other parent'}</h2><ul class="plain proposals">${mineWaiting.map((p) => proposalCard(ctx, p))}</ul></section>` : ''}
      ${answers.length ? html`<section class="card"><h2>Recent answers to your requests</h2><ul class="plain proposals">${answers.map((p) => answerCard(ctx, p))}</ul></section>` : ''}
      <section class="card">
        <div class="cal-head">
          <a class="button" href="/calendar?month=${shiftMonth(month, -1)}" aria-label="Previous month">‹</a>
          <h1>${monthLabel}</h1>
          <a class="button" href="/calendar?month=${shiftMonth(month, 1)}" aria-label="Next month">›</a>
        </div>
        ${hasSchedule
          ? html`<p class="legend"><span class="chip role-${ctx.user.role}"></span> You <span class="chip role-${ctx.user.role === 'A' ? 'B' : 'A'}"></span> ${ctx.other?.name ?? 'Other parent'} <span class="swap-mark">↔</span> changed by agreement</p>`
          : html`<p class="notice">No custody schedule yet. <a href="/settings#schedule">Set one up</a> to see whose days are whose.</p>`}
        <div class="calendar" role="table" aria-label="${monthLabel}">
          <div class="cal-row cal-weekdays" role="row">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => html`<div role="columnheader">${d}</div>`)}</div>
          ${Array.from({ length: days.length / 7 }, (_, w) => html`<div class="cal-row" role="row">${days.slice(w * 7, w * 7 + 7).map((d) => {
            const role = roleOn(ctx.family, d, swaps);
            const base = roleOn(ctx.family, d, []);
            const swapped = role && role !== base;
            const dayEvents = eventsByDay.get(d) ?? [];
            const label = `${fmtDate(d)}${role ? `, with ${ctx.roleName(role) === 'You' ? 'you' : ctx.roleName(role)}` : ''}${dayEvents.length ? `, ${dayEvents.length} event${dayEvents.length > 1 ? 's' : ''}` : ''}`;
            return html`<div role="cell" aria-label="${label}" class="day ${role ? `role-${role}` : ''} ${d < first || d > last ? 'outside' : ''} ${d === ctx.today ? 'today' : ''}">
              <span class="num">${Number(d.slice(8))}</span>${swapped ? html`<span class="swap-mark" title="Changed by agreement">↔</span>` : ''}
              ${dayEvents.map((e) => html`<span class="ev" title="${e.title}">${e.time ? `${fmtClock(e.time)} ` : ''}${e.title}</span>`)}
            </div>`;
          })}</div>`)}
        </div>
        ${hasSchedule ? html`<p class="muted small">${describeSchedule(ctx)}</p>` : ''}
      </section>

      <section class="card">
        <h2>Events this month</h2>
        ${monthEvents.length ? html`<ul class="plain events">${monthEvents.map((e) => html`<li>
          <strong>${fmtDate(e.date)}${e.time ? `, ${fmtClock(e.time)}` : ''}</strong> · ${e.title}
          ${e.notes ? html`<div class="muted">${e.notes}</div>` : ''}
          <div class="muted small">Added by ${ctx.nameOf(e.created_by)}
          ${e.created_by === ctx.user.id ? html` · <form method="post" action="/events/${e.id}/cancel" class="inline">${csrfField(ctx)}<button class="linklike">Cancel event</button></form>` : ''}</div>
        </li>`)}</ul>` : html`<p class="muted">Nothing scheduled.</p>`}
      </section>

      <div class="two-col">
        <section class="card">
          <h2>Add an event</h2>
          <form method="post" action="/events" class="stack">${csrfField(ctx)}
            <label>What <input name="title" required maxlength="100" placeholder="Dentist, school play, practice…"></label>
            <div class="row"><label>Date <input type="date" name="date" required value="${ctx.today.slice(0, 7) === month ? ctx.today : first}"></label>
            <label>Time (optional) <input type="time" name="time"></label></div>
            <label>Notes (optional) <textarea name="notes" rows="2" maxlength="500"></textarea></label>
            <button class="button">Add event</button>
          </form>
        </section>
        <section class="card">
          <h2>Request a change</h2>
          <p class="muted">${ctx.other ? `Swap days or ask for extra time. ${ctx.other.name} has to accept.` : 'Record a one-off change to the schedule.'}</p>
          <form method="post" action="/swaps" class="stack">${csrfField(ctx)}
            <div class="row"><label>From <input type="date" name="from" required value="${ctx.today}"></label>
            <label>To <input type="date" name="to" required value="${ctx.today}"></label></div>
            <label>The kids will be with
              <select name="role">
                <option value="${ctx.user.role}">Me</option>
                <option value="${ctx.user.role === 'A' ? 'B' : 'A'}">${ctx.other?.name ?? 'The other parent'}</option>
              </select></label>
            <label>Note (optional) <input name="note" maxlength="300"></label>
            <button class="button">${ctx.other ? 'Send request' : 'Save change'}</button>
          </form>
        </section>
      </div>`,
    });
  });

  r.post('/events', async (ctx) => {
    const f = await ctx.form();
    const title = f.str('title', 100);
    const date = f.str('date', 10);
    const time = f.str('time', 5);
    const notes = f.str('notes', 500);
    if (!title || !isYmd(date)) throw new HttpError(400, 'An event needs a name and a date.');
    if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new HttpError(400, 'That time doesn’t look right.');
    tx(ctx.db, () => {
      const now = new Date().toISOString();
      const { lastInsertRowid } = ctx.db.prepare('INSERT INTO events (family_id, title, date, time, notes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.family.id, title, date, time || null, notes || null, ctx.user.id, now);
      append(ctx.db, ctx.family.id, 'event.created', ctx.user.id, { event: Number(lastInsertRowid), title, date, time: time || null, notes: notes || null }, now);
    });
    ctx.flash(`Added “${title}”.`);
    ctx.redirect(`/calendar?month=${date.slice(0, 7)}`);
  });

  r.post('/events/:id/cancel', (ctx) => {
    const e = ctx.db.prepare('SELECT * FROM events WHERE id = ? AND family_id = ? AND cancelled_at IS NULL').get(Number(ctx.params.id), ctx.family.id);
    if (!e) throw new HttpError(404, 'That event doesn’t exist.');
    if (e.created_by !== ctx.user.id) throw new HttpError(403, 'Only the parent who added an event can cancel it.');
    tx(ctx.db, () => {
      const now = new Date().toISOString();
      ctx.db.prepare('UPDATE events SET cancelled_at = ? WHERE id = ?').run(now, e.id);
      append(ctx.db, ctx.family.id, 'event.cancelled', ctx.user.id, { event: e.id, title: e.title, date: e.date }, now);
    });
    ctx.flash(`Cancelled “${e.title}”.`);
    ctx.redirect(`/calendar?month=${e.date.slice(0, 7)}`);
  });

  r.post('/swaps', async (ctx) => {
    const f = await ctx.form();
    const from = f.str('from', 10);
    const to = f.str('to', 10);
    const role = f.str('role', 1);
    const note = f.str('note', 300);
    if (!isYmd(from) || !isYmd(to) || to < from) throw new HttpError(400, 'Pick a start date and an end date on or after it.');
    if (dayNumber(to) - dayNumber(from) > 90) throw new HttpError(400, 'A single change can cover at most 90 days. For longer changes, propose a new schedule.');
    if (role !== 'A' && role !== 'B') throw new HttpError(400, 'Pick who the kids will be with.');
    const data = { from, to, role };
    tx(ctx.db, () => {
      const now = new Date().toISOString();
      const solo = !ctx.other;
      const { lastInsertRowid } = ctx.db.prepare(`INSERT INTO proposals (family_id, type, data, note, requested_by, status, responded_by, responded_at, created_at)
        VALUES (?, 'swap', ?, ?, ?, ?, ?, ?, ?)`)
        .run(ctx.family.id, JSON.stringify(data), note || null, ctx.user.id, solo ? 'accepted' : 'pending', solo ? ctx.user.id : null, solo ? now : null, now);
      append(ctx.db, ctx.family.id, solo ? 'swap.recorded' : 'swap.proposed', ctx.user.id, { proposal: Number(lastInsertRowid), ...data, note: note || null }, now);
    });
    notify(ctx, ctx.other?.id, { subject: `${ctx.user.name} asked to change the calendar`, line: `${ctx.user.name} asked to change who has the kids on some days. Open the calendar to accept or decline.`, path: '/calendar' });
    ctx.flash(ctx.other ? `Sent to ${ctx.other.name}.` : 'Change saved.');
    ctx.redirect(`/calendar?month=${from.slice(0, 7)}`);
  });

  for (const action of ['accept', 'decline', 'withdraw']) {
    r.post(`/proposals/:id/${action}`, async (ctx) => {
      const note = (await ctx.form()).str('note', 300);
      const p = ctx.db.prepare("SELECT * FROM proposals WHERE id = ? AND family_id = ? AND status = 'pending'").get(Number(ctx.params.id), ctx.family.id);
      if (!p) throw new HttpError(404, 'That request was already answered or withdrawn.');
      const mine = p.requested_by === ctx.user.id;
      if (action === 'withdraw' && !mine) throw new HttpError(403, 'Only the parent who asked can withdraw a request.');
      if (action !== 'withdraw' && mine) throw new HttpError(403, 'The other parent has to answer your request.');
      const status = { accept: 'accepted', decline: 'declined', withdraw: 'withdrawn' }[action];
      const data = JSON.parse(p.data);
      tx(ctx.db, () => {
        const now = new Date().toISOString();
        ctx.db.prepare('UPDATE proposals SET status = ?, responded_by = ?, response_note = ?, responded_at = ? WHERE id = ?')
          .run(status, ctx.user.id, note || null, now, p.id);
        if (status === 'accepted' && p.type === 'schedule') {
          ctx.db.prepare('UPDATE families SET schedule_cycle = ?, schedule_start = ? WHERE id = ?').run(data.cycle, data.start, ctx.family.id);
        }
        append(ctx.db, ctx.family.id, `${p.type}.${status}`, ctx.user.id, { proposal: p.id, ...data, note: note || null }, now);
      });
      if (status !== 'withdrawn') {
        notify(ctx, p.requested_by, { subject: `${ctx.user.name} ${status} your request`, line: `${ctx.user.name} ${status} your ${p.type === 'swap' ? 'day swap' : 'schedule change'} request.`, path: '/calendar' });
      }
      ctx.flash({ accepted: 'Accepted. The calendar is updated.', declined: 'Declined.', withdrawn: 'Request withdrawn.' }[status]);
      ctx.redirect(ctx.query.get('back') === 'home' ? '/' : '/calendar');
    });
  }
}

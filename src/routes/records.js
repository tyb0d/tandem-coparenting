import { html, raw, csrfField, page } from '../html.js';
import { entries, verify, head, shortHash, FORMAT, FORMAT_VERSION } from '../ledger.js';
import { HttpError, isYmd, addDays, todayIn, fmtDate, fmtDateTime, fmtClock, fmtMoney, listNames, APP_NAME } from '../util.js';
import { describeSchedule } from './family.js';
import { checkConsistency } from '../consistency.js';
import { RateLimiter } from '../auth.js';
import { clientIp } from '../urls.js';

// Chain intact, and every page agrees with the record.
function fullCheck(ctx, list) {
  const chain = verify(list, ctx.family.id);
  if (!chain.ok) return chain;
  const problems = checkConsistency(ctx.db, ctx.family.id, list);
  return problems.length ? { ok: false, reason: `what the app shows doesn’t match the record: ${problems.join('; ')}` } : chain;
}

// ---- Turning record entries into plain English ------------------------------------

function money(p) {
  return fmtMoney(p.amount_cents, p.currency ?? 'USD');
}

function range(p) {
  return p.from === p.to ? fmtDate(p.from) : `${fmtDate(p.from)} – ${fmtDate(p.to)}`;
}

export function describeEntry(e, names, roleNames) {
  const who = names[e.actor_id] ?? 'Someone';
  const p = e.payload;
  const note = p.note ? ` Note: “${p.note}”` : '';
  const rn = (r) => roleNames[r] ?? 'the other parent';
  const sched = (c, s) => (c ? describeSchedule({ roleName: rn }, { schedule_cycle: c, schedule_start: s }) : 'no regular schedule');
  switch (e.kind) {
    case 'family.created': return `${who} created the family space “${p.name}” (time zone ${p.timezone}, currency ${p.currency}${p.children?.length ? `, children: ${p.children.join(', ')}` : ''}).`;
    case 'family.updated': return `${who} updated family settings: name “${p.name}”, time zone ${p.timezone}, currency ${p.currency}.`;
    case 'parent.joined': return `${p.name} joined the family space.`;
    case 'parent.renamed': return `${p.from} changed their name to ${p.to}.`;
    case 'child.added': return `${who} added ${p.name} as a child.`;
    case 'message.sent': return `${who} sent message #${p.message}.`;
    case 'messages.read': return `${who} opened ${p.messages.length} message${p.messages.length === 1 ? '' : 's'} (#${p.messages.join(', #')}).`;
    case 'event.created': return `${who} added the event “${p.title}” on ${fmtDate(p.date)}${p.time ? ` at ${fmtClock(p.time)}` : ''}.`;
    case 'event.cancelled': return `${who} cancelled the event “${p.title}” on ${fmtDate(p.date)}.`;
    case 'schedule.set': return `${who} set the custody schedule: ${sched(p.cycle, p.start)}`;
    case 'schedule.proposed': return `${who} proposed a new custody schedule (request #${p.proposal}): ${sched(p.cycle, p.start)}${note}`;
    case 'schedule.accepted': return `${who} accepted schedule request #${p.proposal}.${note}`;
    case 'schedule.declined': return `${who} declined schedule request #${p.proposal}.${note}`;
    case 'schedule.withdrawn': return `${who} withdrew schedule request #${p.proposal}.`;
    case 'swap.proposed': return `${who} asked for the children to be with ${rn(p.role)} on ${range(p)} (request #${p.proposal}).${note}`;
    case 'swap.recorded': return `${who} recorded that the children are with ${rn(p.role)} on ${range(p)}.${note}`;
    case 'swap.accepted': return `${who} accepted request #${p.proposal}: children with ${rn(p.role)} on ${range(p)}.${note}`;
    case 'swap.declined': return `${who} declined request #${p.proposal}.${note}`;
    case 'swap.withdrawn': return `${who} withdrew request #${p.proposal}.`;
    case 'expense.added': return `${who} added expense #${p.expense}: ${p.description} (${p.category}), ${money(p)} on ${fmtDate(p.spent_on)}, their share ${p.payer_share_pct}%${p.receipt_sha256 ? `, receipt fingerprint ${shortHash(p.receipt_sha256)}` : ''}.`;
    case 'expense.approved': return `${who} approved expense #${p.expense}.${note}`;
    case 'expense.disputed': return `${who} disputed expense #${p.expense}.${note}`;
    case 'payment.recorded': return `${who} recorded a payment of ${money(p)} to ${names[p.to] ?? 'the other parent'} on ${fmtDate(p.paid_on)} (payment #${p.payment}).${note}`;
    case 'payment.confirmed': return `${who} confirmed receiving payment #${p.payment}.`;
    case 'payment.disputed': return `${who} said they did not receive payment #${p.payment}.`;
    default: return `${who}: ${e.kind}`;
  }
}

function peopleOf(ctx) {
  const names = {};
  const roleNames = {};
  for (const p of ctx.parents) {
    names[p.id] = p.name;
    roleNames[p.role] = p.name;
  }
  return { names, roleNames };
}

function buildExport(ctx) {
  const list = entries(ctx.db, ctx.family.id);
  const { names } = peopleOf(ctx);
  return {
    format: FORMAT,
    version: FORMAT_VERSION,
    exported_at: new Date().toISOString(),
    exported_by: ctx.user.name,
    family: { id: ctx.family.id, name: ctx.family.name, timezone: ctx.family.timezone, currency: ctx.family.currency },
    people: Object.fromEntries(ctx.parents.map((p) => [p.id, { name: names[p.id], role: p.role }])),
    head: list.length ? { seq: list.at(-1).seq, hash: list.at(-1).hash } : null,
    how_to_verify: 'Each entry\'s hash is SHA-256 of (prev_hash + "\\n" + canonical JSON of {v, family, seq, kind, actor, at, payload}). '
      + 'Run `node scripts/verify-export.js <file>` from the Tandem source code, or upload this file at /verify on any Tandem server.',
    entries: list.map(({ seq, kind, actor_id, created_at, payload, prev_hash, hash }) => ({ seq, kind, actor_id, created_at, payload, prev_hash, hash })),
  };
}

// Check an uploaded export: structure, then the hash chain.
export function checkExport(data) {
  if (!data || data.format !== FORMAT || !Array.isArray(data.entries) || !data.family) {
    return { ok: false, reason: `This isn’t a ${APP_NAME} record file.` };
  }
  if (data.version !== FORMAT_VERSION) return { ok: false, reason: `This file uses record format version ${data.version}, which this server can’t check.` };
  const result = verify(data.entries, data.family.id);
  if (!result.ok) return result;
  if (data.head && (data.head.seq !== result.head.seq || data.head.hash !== result.head.hash)) {
    return { ok: false, reason: 'The fingerprint in the file header doesn’t match its records.' };
  }
  return result;
}

// ---- Routes ----------------------------------------------------------------------

export function register(r, app) {
  const verifyLimiter = new RateLimiter({ max: app.rateLimits.verify ?? 30, windowMs: 60 * 60 * 1000 });

  r.get('/records', (ctx) => {
    const h = head(ctx.db, ctx.family.id);
    const check = fullCheck(ctx, entries(ctx.db, ctx.family.id));
    const from = addDays(ctx.today, -90);
    ctx.render({
      title: 'Records',
      active: 'records',
      body: html`
      <section class="card">
        <h1>Your shared record</h1>
        <p>Everything either parent does here is saved to a record that neither of you can edit or delete:
          messages and when they were read, calendar changes, expenses and payments.</p>
        ${check.ok
          ? html`<p class="notice ok">Record check passed: ${h.seq} entries, all intact, and everything shown in the app matches them.</p>`
          : html`<p class="notice danger" role="alert">Record check failed: ${check.reason}. Download a copy and contact whoever runs this server.</p>`}
        <h2 class="small-heading">Current fingerprint</h2>
        <p><code class="fingerprint" data-fingerprint>${h.hash}</code><br><span class="muted small">Entry #${h.seq}${h.created_at ? ` · ${fmtDateTime(h.created_at, ctx.family.timezone)}` : ''}</span></p>
        <p class="muted small">Every new entry changes this fingerprint, and it depends on everything before it. If anyone (including whoever runs this server) changed past entries, older fingerprints would no longer match.
          Your browser remembers the last fingerprint it saw and warns you if history changes. For extra safety, save an export from time to time.</p>
      </section>

      <div class="two-col">
        <section class="card">
          <h2>Printable report</h2>
          <p class="muted">For a lawyer, mediator or court. Opens a page you can print or save as PDF.</p>
          <form method="get" action="/records/report" class="stack">
            <div class="row">
              <label>From <input type="date" name="from" value="${from}" required></label>
              <label>To <input type="date" name="to" value="${ctx.today}" required></label>
            </div>
            <fieldset class="checks"><legend>Include</legend>
              <label><input type="checkbox" name="messages" value="1" checked> Messages</label>
              <label><input type="checkbox" name="calendar" value="1" checked> Schedule and calendar changes</label>
              <label><input type="checkbox" name="money" value="1" checked> Expenses and payments</label>
              <label><input type="checkbox" name="appendix" value="1" checked> Full record log with fingerprints</label>
            </fieldset>
            <button class="primary">Create report</button>
          </form>
        </section>
        <section class="card">
          <h2>Download everything</h2>
          <p class="muted">A complete copy of your shared record in a format anyone can check, now or years from now.</p>
          <p><a class="button" href="/records/export.json">Download record file</a></p>
          <h2>Check a record file</h2>
          <p class="muted">Confirm that a downloaded file hasn’t been altered. <a href="/verify">Open the checker</a>, which also works without an account.</p>
        </section>
      </div>`,
    });
  });

  r.get('/records/export.json', (ctx) => {
    const data = buildExport(ctx);
    ctx.send(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="tandem-record-${ctx.today}.json"`,
      'Cache-Control': 'no-store',
    }, JSON.stringify(data, null, 2));
  });

  r.get('/records/report', (ctx) => {
    const q = ctx.query;
    const from = q.get('from');
    const to = q.get('to');
    if (!isYmd(from) || !isYmd(to) || to < from) throw new HttpError(400, 'Pick a start date and an end date on or after it.');
    const show = (k) => q.get(k) === '1';
    const tz = ctx.family.timezone;
    const all = entries(ctx.db, ctx.family.id);
    const check = fullCheck(ctx, all);
    const { names, roleNames } = peopleOf(ctx);
    const localDay = (iso) => todayIn(tz, new Date(iso));
    const inRange = all.filter((e) => {
      const d = localDay(e.created_at);
      return d >= from && d <= to;
    });

    // When each message was first opened, by whom (from read entries at any time).
    const readAt = new Map();
    for (const e of all) {
      if (e.kind !== 'messages.read') continue;
      for (const id of e.payload.messages) if (!readAt.has(id)) readAt.set(id, { by: e.actor_id, at: e.created_at });
    }

    const messages = inRange.filter((e) => e.kind === 'message.sent');
    const calendarKinds = /^(schedule|swap|event)\./;
    const moneyKinds = /^(expense|payment)\./;
    const h = all.at(-1);

    const body = html`
    <div class="report">
      <p class="no-print"><button type="button" class="primary" data-action="print">Print or save as PDF</button> <a href="/records">Back</a></p>
      <header>
        <h1>Co-parenting record: ${ctx.family.name}</h1>
        <table class="facts">
          <tr><th>Parents</th><td>${listNames(ctx.parents.map((p) => p.name))}</td></tr>
          ${ctx.children.length ? html`<tr><th>Children</th><td>${ctx.children.map((c) => c.name).join(', ')}</td></tr>` : ''}
          <tr><th>Period</th><td>${fmtDate(from)} to ${fmtDate(to)} (times shown in ${tz})</td></tr>
          <tr><th>Generated</th><td>${fmtDateTime(new Date().toISOString(), tz)} by ${ctx.user.name}, using ${APP_NAME}</td></tr>
          <tr><th>Record check</th><td>${check.ok ? `Passed. ${all.length} entries in the full record, none altered.` : `FAILED: ${check.reason}`}</td></tr>
          <tr><th>Fingerprint</th><td><code>${h?.hash ?? '—'}</code> (entry #${h?.seq ?? 0})</td></tr>
        </table>
        <p class="small">Messages and records in ${APP_NAME} cannot be edited or deleted by either parent. Each entry is linked to the one before it by a SHA-256 fingerprint,
          so changing any past entry would break every later fingerprint. The full record file can be checked independently.</p>
      </header>

      ${show('messages') ? html`<section><h2>Messages (${messages.length})</h2>
        ${messages.length ? html`<table class="log"><thead><tr><th>#</th><th>Sent</th><th>From</th><th>Message</th><th>Opened by recipient</th></tr></thead><tbody>
          ${messages.map((e) => {
            const read = readAt.get(e.payload.message);
            return html`<tr><td>${e.payload.message}</td><td>${fmtDateTime(e.created_at, tz)}</td><td>${names[e.actor_id]}</td>
              <td class="msgtext">${e.payload.body}</td><td>${read ? fmtDateTime(read.at, tz) : 'Not opened'}</td></tr>`;
          })}</tbody></table>` : html`<p>No messages in this period.</p>`}
      </section>` : ''}

      ${show('calendar') ? section('Schedule and calendar changes', inRange.filter((e) => calendarKinds.test(e.kind)), tz, names, roleNames) : ''}
      ${show('money') ? section('Expenses and payments', inRange.filter((e) => moneyKinds.test(e.kind)), tz, names, roleNames) : ''}

      ${show('appendix') ? html`<section class="appendix"><h2>Record log (${inRange.length} entries)</h2>
        <table class="log small"><thead><tr><th>Entry</th><th>Time</th><th>What happened</th><th>Fingerprint</th></tr></thead><tbody>
        ${inRange.map((e) => html`<tr><td>#${e.seq}</td><td>${fmtDateTime(e.created_at, tz)}</td><td>${describeEntry(e, names, roleNames)}</td><td><code>${shortHash(e.hash)}</code></td></tr>`)}
        </tbody></table></section>` : ''}
    </div>`;
    ctx.html(page(ctx, { title: `Record ${from} to ${to}`, bare: true, body }));
  });

  r.get('/api/fingerprint', (ctx) => {
    const h = head(ctx.db, ctx.family.id);
    const seq = Number(ctx.query.get('seq'));
    const at = Number.isInteger(seq) && seq > 0
      ? ctx.db.prepare('SELECT seq, hash FROM ledger WHERE family_id = ? AND seq = ?').get(ctx.family.id, seq) ?? null
      : null;
    ctx.json({ head: { seq: h.seq, hash: h.hash }, at });
  });

  // Anyone can check a record file, with or without an account.
  r.get('/verify', (ctx) => verifyPage(ctx), { auth: 'none' });

  r.post('/verify', async (ctx) => {
    if (!verifyLimiter.hit(clientIp(ctx.req, ctx.app))) throw new HttpError(429, 'Too many checks from this network. Try again later.');
    const f = await ctx.form();
    const file = f.file('file');
    const text = file ? file.data.toString('utf8') : f.get('json') ?? '';
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return verifyPage(ctx, { ok: false, reason: 'That file isn’t valid JSON.' }, 400);
    }
    const result = checkExport(data);
    if (result.ok && ctx.family && data.family.id === ctx.family.id && result.head.seq > 0) {
      // Re-check the server's own copy of those entries, not just its stored
      // fingerprint: an edit that skipped recomputing hashes must show up too.
      const ours = verify(entries(ctx.db, ctx.family.id).slice(0, result.head.seq), ctx.family.id);
      result.matchesServer = ours.ok && ours.head.seq === result.head.seq && ours.head.hash === result.head.hash;
    }
    verifyPage(ctx, { ...result, family: data.family?.name, last: data.entries?.at(-1)?.created_at, exported: data.exported_at });
  }, { auth: 'none' });
}

function section(title, list, tz, names, roleNames) {
  return html`<section><h2>${title} (${list.length})</h2>
    ${list.length ? html`<table class="log"><thead><tr><th>Time</th><th>What happened</th></tr></thead><tbody>
      ${list.map((e) => html`<tr><td>${fmtDateTime(e.created_at, tz)}</td><td>${describeEntry(e, names, roleNames)}</td></tr>`)}
    </tbody></table>` : html`<p>Nothing in this period.</p>`}</section>`;
}

function verifyPage(ctx, result, status = 200) {
  ctx.render({
    title: 'Check a record file',
    body: html`<section class="card narrow">
      <h1>Check a record file</h1>
      <p>Upload a ${APP_NAME} record file (<code>tandem-record-….json</code>) to confirm none of its entries were changed, removed or reordered after they were written.</p>
      ${result ? (result.ok
        ? html`<div class="notice ok" role="status"><strong>This record is intact.</strong>
            <p>${result.family ? `“${result.family}”: ` : ''}${result.count} entries, last one #${result.head.seq}${result.last ? ` on ${fmtDateTime(result.last, 'UTC')} UTC` : ''}.</p>
            <p>Fingerprint: <code class="fingerprint">${result.head.hash}</code></p>
            ${result.matchesServer === true ? html`<p>It also matches the record stored on this server.</p>` : ''}
            ${result.matchesServer === false ? html`<p><strong>Warning:</strong> it does not match the record stored on this server for the same entry. One of them has been changed.</p>` : ''}
            <p class="small">This proves the file is internally consistent. To prove it wasn’t rebuilt from scratch, compare its fingerprint with one either parent saved earlier.</p></div>`
        : html`<p class="notice danger" role="alert"><strong>This record did not pass.</strong> ${result.reason}</p>`) : ''}
      <form method="post" action="/verify" enctype="multipart/form-data" class="stack">
        ${ctx.csrf ? csrfField(ctx) : ''}
        <label>Record file <input type="file" name="file" accept="application/json,.json" required></label>
        <button class="primary">Check file</button>
      </form>
      <p class="muted small">The file is checked on this server and not stored. You can also check it on your own computer with the free ${APP_NAME} source code: <code>node scripts/verify-export.js file.json</code>.</p>
    </section>`,
  }, status);
}

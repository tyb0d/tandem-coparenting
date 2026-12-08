import { html, raw, csrfField } from '../html.js';
import { tx } from '../db.js';
import { append, sha256 } from '../ledger.js';
import { HttpError, isYmd, parseMoney, fmtMoney, fmtDate } from '../util.js';
import { notify } from '../notify.js';

export const CATEGORIES = ['Medical', 'Dental', 'School', 'Childcare', 'Activities', 'Clothing', 'Food', 'Travel', 'Other'];

// Receipt uploads: images and PDFs only, recognized by their first bytes
// rather than by what the browser claims.
const RECEIPT_TYPES = [
  { type: 'image/jpeg', ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/png', ext: 'png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: 'image/webp', ext: 'webp', test: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  { type: 'image/heic', ext: 'heic', test: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|mif1|msf1)$/.test(b.subarray(8, 12).toString('latin1')) },
  { type: 'application/pdf', ext: 'pdf', test: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
];
const MAX_RECEIPT = 10 * 1024 * 1024;

export function sniffReceipt(buf) {
  return RECEIPT_TYPES.find((t) => buf.length > 12 && t.test(buf)) ?? null;
}

// Positive: the other parent owes the current user. Negative: the user owes.
export function balance(db, familyId, meId) {
  const owed = (e) => Math.round((e.amount_cents * (100 - e.payer_share_pct)) / 100);
  let net = 0;
  for (const e of db.prepare("SELECT paid_by, amount_cents, payer_share_pct FROM expenses WHERE family_id = ? AND status = 'approved'").all(familyId)) {
    net += e.paid_by === meId ? owed(e) : -owed(e);
  }
  for (const p of db.prepare("SELECT from_id, to_id, amount_cents FROM payments WHERE family_id = ? AND status = 'confirmed'").all(familyId)) {
    net += p.from_id === meId ? p.amount_cents : -p.amount_cents;
  }
  return net;
}

export function otherShare(e) {
  return Math.round((e.amount_cents * (100 - e.payer_share_pct)) / 100);
}

const EXPENSE_STATUS = { pending: 'Waiting for review', approved: 'Approved', disputed: 'Disputed' };
const PAYMENT_STATUS = { pending: 'Waiting for confirmation', confirmed: 'Confirmed', disputed: 'Not received' };

function statusBadge(status, labels = EXPENSE_STATUS) {
  return html`<span class="status status-${status}">${labels[status]}</span>`;
}

function expensesPage(ctx, { error } = {}, status = 200) {
  const cur = ctx.family.currency;
  const net = balance(ctx.db, ctx.family.id, ctx.user.id);
  const otherName = ctx.other?.name ?? 'The other parent';
  const expenses = ctx.db.prepare('SELECT * FROM expenses WHERE family_id = ? ORDER BY spent_on DESC, id DESC LIMIT 300').all(ctx.family.id);
  const payments = ctx.db.prepare('SELECT * FROM payments WHERE family_id = ? ORDER BY paid_on DESC, id DESC LIMIT 100').all(ctx.family.id);
  const summary = net === 0
    ? html`<p class="big">You’re all square.</p>`
    : net > 0
      ? html`<p class="big">${otherName} owes you <strong>${fmtMoney(net, cur)}</strong></p>`
      : html`<p class="big">You owe ${otherName} <strong>${fmtMoney(-net, cur)}</strong></p>`;

  ctx.render({
    title: 'Expenses',
    active: 'expenses',
    body: html`
    <section class="card highlight">
      <h1>Expenses</h1>
      ${summary}
      <p class="muted small">Counts approved expenses and confirmed payments only.</p>
      <p><a class="button primary" href="#add">Add an expense</a></p>
    </section>
    ${error ? html`<p class="notice danger" role="alert">${error}</p>` : ''}
    <section class="card">
      <h2>All expenses</h2>
      ${expenses.length ? html`<ul class="plain ledger-list">${expenses.map((e) => {
        const mine = e.paid_by === ctx.user.id;
        return html`<li>
          <div class="line"><strong>${e.description}</strong> <span class="amount">${fmtMoney(e.amount_cents, cur)}</span></div>
          <div class="muted small">${fmtDate(e.spent_on)} · ${e.category} · paid by ${ctx.nameOf(e.paid_by)} ·
            ${mine ? `${otherName} owes ${fmtMoney(otherShare(e), cur)}` : `your share ${fmtMoney(otherShare(e), cur)}`}
            ${e.receipt_id ? html` · <a href="/receipts/${e.id}" target="_blank" rel="noopener">Receipt</a>` : ''}</div>
          <div>${statusBadge(e.status)}${e.response_note ? html` <span class="muted">“${e.response_note}”</span>` : ''}</div>
          ${!mine && e.status === 'pending' ? html`<form method="post" class="respond row">${csrfField(ctx)}
            <input name="note" maxlength="300" placeholder="Note (optional)" aria-label="Note">
            <button class="primary" formaction="/expenses/${e.id}/approve">Approve</button>
            <button class="button" formaction="/expenses/${e.id}/dispute">Dispute</button></form>` : ''}
        </li>`;
      })}</ul>` : html`<p class="muted">No expenses yet.</p>`}
    </section>

    <section class="card">
      <h2>Payments</h2>
      ${payments.length ? html`<ul class="plain ledger-list">${payments.map((p) => html`<li>
        <div class="line"><strong>${ctx.nameOf(p.from_id)} paid ${p.to_id === ctx.user.id ? 'you' : ctx.fullNameOf(p.to_id)}</strong> <span class="amount">${fmtMoney(p.amount_cents, cur)}</span></div>
        <div class="muted small">${fmtDate(p.paid_on)}${p.note ? ` · ${p.note}` : ''}</div>
        <div>${statusBadge(p.status, PAYMENT_STATUS)}</div>
        ${p.to_id === ctx.user.id && p.status === 'pending' ? html`<form method="post" class="respond row">${csrfField(ctx)}
          <button class="primary" formaction="/payments/${p.id}/confirm">I received it</button>
          <button class="button" formaction="/payments/${p.id}/dispute">I didn’t get this</button></form>` : ''}
      </li>`)}</ul>` : html`<p class="muted">No payments recorded.</p>`}
    </section>

    <div class="two-col" id="add">
      <section class="card">
        <h2>Add an expense</h2>
        <form method="post" action="/expenses" enctype="multipart/form-data" class="stack">${csrfField(ctx)}
          <div class="row">
            <label>Amount <input name="amount" inputmode="decimal" required placeholder="0.00" maxlength="12"></label>
            <label>Date <input type="date" name="spent_on" required value="${ctx.today}"></label>
          </div>
          <label>What was it for? <input name="description" required maxlength="200" placeholder="Soccer registration, school shoes…"></label>
          <div class="row">
            <label>Category <select name="category">${CATEGORIES.map((c) => html`<option>${c}</option>`)}</select></label>
            <label>Your share <select name="payer_share_pct">${[50, 0, 25, 33, 40, 60, 67, 75, 100].map((p) => html`<option value="${p}" ${p === 50 ? raw('selected') : ''}>${p}%</option>`)}</select></label>
          </div>
          <label>Receipt (optional) <input type="file" name="receipt" accept="image/*,application/pdf"></label>
          <button class="primary">Add expense</button>
        </form>
      </section>
      <section class="card">
        <h2>Record a payment</h2>
        <p class="muted">Paid ${otherName} back? Record it here. They confirm when they receive it.</p>
        <form method="post" action="/payments" class="stack">${csrfField(ctx)}
          <div class="row">
            <label>Amount <input name="amount" inputmode="decimal" required placeholder="0.00" maxlength="12"></label>
            <label>Date <input type="date" name="paid_on" required value="${ctx.today}"></label>
          </div>
          <label>Note (optional) <input name="note" maxlength="200" placeholder="Venmo, check #123…"></label>
          <button class="button" ${ctx.other ? '' : raw('disabled')}>Record payment</button>
        </form>
      </section>
    </div>`,
  }, status);
}

export function register(r, app) {

  r.get('/expenses', (ctx) => expensesPage(ctx));

  r.post('/expenses', async (ctx) => {
    const f = await ctx.form();
    const amount = parseMoney(f.get('amount'));
    const spentOn = f.str('spent_on', 10);
    const description = f.str('description', 200);
    const category = CATEGORIES.includes(f.get('category')) ? f.get('category') : 'Other';
    const share = Number(f.get('payer_share_pct'));
    if (!amount) return expensesPage(ctx, { error: 'Enter the amount, like 42.50.' }, 400);
    if (!isYmd(spentOn)) return expensesPage(ctx, { error: 'Pick the date of the expense.' }, 400);
    if (!description) return expensesPage(ctx, { error: 'Say what the expense was for.' }, 400);
    if (!Number.isInteger(share) || share < 0 || share > 100) return expensesPage(ctx, { error: 'Pick your share.' }, 400);

    let receipt = null;
    const file = f.file('receipt');
    if (file) {
      if (file.data.length > MAX_RECEIPT) return expensesPage(ctx, { error: 'Receipts can be up to 10 MB.' }, 400);
      const kind = sniffReceipt(file.data);
      if (!kind) return expensesPage(ctx, { error: 'Receipts must be a photo (JPEG, PNG, WebP, HEIC) or a PDF.' }, 400);
      receipt = { data: file.data, type: kind.type, sha256: sha256(file.data) };
    }

    // With no other parent yet, there's nobody to review, so it counts right away.
    const status = ctx.other ? 'pending' : 'approved';
    tx(ctx.db, () => {
      const now = new Date().toISOString();
      const receiptId = receipt
        ? Number(ctx.db.prepare('INSERT INTO receipts (family_id, type, sha256, data, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(ctx.family.id, receipt.type, receipt.sha256, receipt.data, now).lastInsertRowid)
        : null;
      const { lastInsertRowid } = ctx.db.prepare(`INSERT INTO expenses
        (family_id, paid_by, amount_cents, payer_share_pct, category, description, spent_on, receipt_id, receipt_sha256, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ctx.family.id, ctx.user.id, amount, share, category, description, spentOn, receiptId, receipt?.sha256 ?? null, status, now);
      append(ctx.db, ctx.family.id, 'expense.added', ctx.user.id, {
        expense: Number(lastInsertRowid), amount_cents: amount, currency: ctx.family.currency, payer_share_pct: share,
        category, description, spent_on: spentOn, receipt_sha256: receipt?.sha256 ?? null, status,
      }, now);
    });
    notify(ctx, ctx.other?.id, { subject: `${ctx.user.name} added an expense`, line: `${ctx.user.name} added an expense for you to review.`, path: '/expenses' });
    ctx.flash(ctx.other ? `Added. ${ctx.other.name} will be asked to review it.` : 'Expense added.');
    ctx.redirect('/expenses');
  });

  for (const action of ['approve', 'dispute']) {
    r.post(`/expenses/:id/${action}`, async (ctx) => {
      const note = (await ctx.form()).str('note', 300);
      const e = ctx.db.prepare("SELECT * FROM expenses WHERE id = ? AND family_id = ? AND status = 'pending'").get(Number(ctx.params.id), ctx.family.id);
      if (!e) throw new HttpError(404, 'That expense was already reviewed.');
      if (e.paid_by === ctx.user.id) throw new HttpError(403, 'The other parent reviews expenses you add.');
      const status = action === 'approve' ? 'approved' : 'disputed';
      tx(ctx.db, () => {
        const now = new Date().toISOString();
        ctx.db.prepare('UPDATE expenses SET status = ?, response_note = ?, responded_at = ? WHERE id = ?').run(status, note || null, now, e.id);
        append(ctx.db, ctx.family.id, `expense.${status}`, ctx.user.id, { expense: e.id, note: note || null }, now);
      });
      notify(ctx, e.paid_by, { subject: `${ctx.user.name} ${status} an expense`, line: `${ctx.user.name} ${status} an expense you added.`, path: '/expenses' });
      ctx.flash(status === 'approved' ? 'Approved.' : 'Marked as disputed.');
      ctx.redirect('/expenses');
    });
  }

  r.get('/receipts/:id', (ctx) => {
    const e = ctx.db.prepare(`SELECT r.type, r.data FROM expenses e JOIN receipts r ON r.id = e.receipt_id
      WHERE e.id = ? AND e.family_id = ? AND r.family_id = e.family_id`).get(Number(ctx.params.id), ctx.family.id);
    if (!e) throw new HttpError(404, 'No receipt here.');
    const ext = RECEIPT_TYPES.find((t) => t.type === e.type)?.ext ?? 'bin';
    ctx.send(200, {
      'Content-Type': e.type,
      'Content-Disposition': `inline; filename="receipt-${ctx.params.id}.${ext}"`,
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    }, Buffer.from(e.data));
  });

  r.post('/payments', async (ctx) => {
    if (!ctx.other) throw new HttpError(400, 'Invite the other parent first.');
    const f = await ctx.form();
    const amount = parseMoney(f.get('amount'));
    const paidOn = f.str('paid_on', 10);
    const note = f.str('note', 200);
    if (!amount) return expensesPage(ctx, { error: 'Enter the payment amount, like 42.50.' }, 400);
    if (!isYmd(paidOn)) return expensesPage(ctx, { error: 'Pick the date of the payment.' }, 400);
    tx(ctx.db, () => {
      const now = new Date().toISOString();
      const { lastInsertRowid } = ctx.db.prepare(`INSERT INTO payments (family_id, from_id, to_id, amount_cents, paid_on, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(ctx.family.id, ctx.user.id, ctx.other.id, amount, paidOn, note || null, now);
      append(ctx.db, ctx.family.id, 'payment.recorded', ctx.user.id, {
        payment: Number(lastInsertRowid), to: ctx.other.id, amount_cents: amount, currency: ctx.family.currency, paid_on: paidOn, note: note || null,
      }, now);
    });
    notify(ctx, ctx.other.id, { subject: `${ctx.user.name} recorded a payment to you`, line: `${ctx.user.name} says they paid you back. Please confirm whether you received it.`, path: '/expenses' });
    ctx.flash(`Recorded. ${ctx.other.name} will be asked to confirm it.`);
    ctx.redirect('/expenses');
  });

  for (const action of ['confirm', 'dispute']) {
    r.post(`/payments/:id/${action}`, (ctx) => {
      const p = ctx.db.prepare("SELECT * FROM payments WHERE id = ? AND family_id = ? AND status = 'pending'").get(Number(ctx.params.id), ctx.family.id);
      if (!p) throw new HttpError(404, 'That payment was already answered.');
      if (p.to_id !== ctx.user.id) throw new HttpError(403, 'Only the parent who received a payment can confirm it.');
      const status = action === 'confirm' ? 'confirmed' : 'disputed';
      tx(ctx.db, () => {
        const now = new Date().toISOString();
        ctx.db.prepare('UPDATE payments SET status = ?, responded_at = ? WHERE id = ?').run(status, now, p.id);
        append(ctx.db, ctx.family.id, `payment.${status}`, ctx.user.id, { payment: p.id }, now);
      });
      notify(ctx, p.from_id, { subject: status === 'confirmed' ? `${ctx.user.name} confirmed your payment` : `${ctx.user.name} says a payment didn’t arrive`, line: status === 'confirmed' ? `${ctx.user.name} confirmed they received your payment.` : `${ctx.user.name} says they didn’t receive a payment you recorded.`, path: '/expenses' });
      ctx.flash(status === 'confirmed' ? 'Payment confirmed.' : 'Marked as not received.');
      ctx.redirect('/expenses');
    });
  }
}

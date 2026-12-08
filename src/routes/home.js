import { html, csrfField } from '../html.js';
import { roleOn, nextHandoff } from '../schedule.js';
import { acceptedSwaps, pendingProposals, describeProposal } from './calendar.js';
import { balance } from './expenses.js';
import { addDays, fmtDate, fmtClock, fmtMoney, listNames, APP_NAME } from '../util.js';

function landing(ctx) {
  ctx.render({
    title: 'Free co-parenting app',
    body: html`<section class="hero">
      <h1>Co-parenting, without the monthly bill.</h1>
      <p class="lede">${APP_NAME} gives both parents one shared place for the custody calendar, kids’ expenses and messages,
        with a record neither of you can quietly change. Free and open source.</p>
      <p><a class="button primary" href="/signup">Get started free</a> <a class="button" href="/login">Log in</a></p>
    </section>
    <section class="features">
      <div class="card"><h2>Custody calendar</h2><p>Pick your schedule (2-2-3, alternating weeks, every other weekend or your own). Swap days by request and accept.</p></div>
      <div class="card"><h2>Expense splitting</h2><p>Add costs with a receipt photo and your split. The other parent approves, and the running balance stays clear.</p></div>
      <div class="card"><h2>Messages on the record</h2><p>Messages can’t be edited or deleted, and you can see when they were opened. It keeps things calm and factual.</p></div>
      <div class="card"><h2>Reports you can check</h2><p>Print a clean report for a lawyer or mediator. Every entry is fingerprinted, so changes to past records are detectable.</p></div>
    </section>
    <p class="muted small center">${APP_NAME} isn’t a law firm and doesn’t give legal advice. Ask your attorney whether your court accepts these records.</p>`,
  });
}

function dashboard(ctx) {
  const fam = ctx.family;
  const swaps = acceptedSwaps(ctx.db, fam.id);
  const role = roleOn(fam, ctx.today, swaps);
  const handoff = nextHandoff(fam, ctx.today, swaps);
  const who = (r) => (r === ctx.user.role ? 'you' : ctx.roleName(r));
  const unread = ctx.unreadCount();
  const toAnswer = pendingProposals(ctx.db, fam.id).filter((p) => p.requested_by !== ctx.user.id);
  const expensesToReview = ctx.db.prepare("SELECT COUNT(*) AS n FROM expenses WHERE family_id = ? AND status = 'pending' AND paid_by != ?").get(fam.id, ctx.user.id).n;
  const paymentsToConfirm = ctx.db.prepare("SELECT COUNT(*) AS n FROM payments WHERE family_id = ? AND status = 'pending' AND to_id = ?").get(fam.id, ctx.user.id).n;
  const upcoming = ctx.db.prepare('SELECT * FROM events WHERE family_id = ? AND cancelled_at IS NULL AND date BETWEEN ? AND ? ORDER BY date, time LIMIT 8')
    .all(fam.id, ctx.today, addDays(ctx.today, 14));
  const net = balance(ctx.db, fam.id, ctx.user.id);
  const kids = ctx.children.length ? listNames(ctx.children.map((c) => c.name)) : 'The kids';
  const todos = [];
  if (unread) todos.push(html`<li><a href="/messages">${unread} unread message${unread > 1 ? 's' : ''}</a></li>`);
  for (const p of toAnswer) {
    todos.push(html`<li>${ctx.nameOf(p.requested_by)} asked: ${describeProposal(ctx, p)}
      <form method="post" class="inline respond">${csrfField(ctx)}
        <button class="primary small" formaction="/proposals/${p.id}/accept?back=home">Accept</button>
        <button class="button small" formaction="/proposals/${p.id}/decline?back=home">Decline</button></form></li>`);
  }
  if (expensesToReview) todos.push(html`<li><a href="/expenses">${expensesToReview} expense${expensesToReview > 1 ? 's' : ''} to review</a></li>`);
  if (paymentsToConfirm) todos.push(html`<li><a href="/expenses">${paymentsToConfirm} payment${paymentsToConfirm > 1 ? 's' : ''} to confirm</a></li>`);

  ctx.render({
    title: 'Home',
    active: 'home',
    body: html`
    ${!ctx.other ? html`<section class="card highlight"><h2>Invite the other parent</h2>
      <p>${APP_NAME} works best when you’re both here. You can start on your own in the meantime.</p>
      <p><a class="button primary" href="/settings#invite">Get the invite link</a></p></section>` : ''}
    <section class="card today role-${role ?? 'none'}">
      <p class="eyebrow">Today · ${fmtDate(ctx.today)}</p>
      ${role
        ? html`<h1>${kids} ${ctx.children.length === 1 ? 'is' : 'are'} with ${who(role)}.</h1>
          ${handoff ? html`<p>Next handoff: <strong>${fmtDate(handoff.date)}</strong>, to ${who(handoff.role)}.</p>` : ''}`
        : html`<h1>No schedule yet</h1><p><a href="/settings#schedule">Set up your custody schedule</a> to see whose day it is.</p>`}
    </section>
    <section class="card">
      <h2>Needs your attention</h2>
      ${todos.length ? html`<ul class="plain todo">${todos}</ul>` : html`<p class="muted">You’re all caught up.</p>`}
    </section>
    <div class="two-col">
      <section class="card"><h2>Coming up</h2>
        ${upcoming.length ? html`<ul class="plain">${upcoming.map((e) => html`<li><strong>${fmtDate(e.date, { weekday: 'short', month: 'short', day: 'numeric' })}${e.time ? `, ${fmtClock(e.time)}` : ''}</strong> · ${e.title}</li>`)}</ul>`
          : html`<p class="muted">Nothing in the next two weeks.</p>`}
        <p><a href="/calendar">Open calendar</a></p>
      </section>
      <section class="card"><h2>Balance</h2>
        <p>${net === 0 ? 'You’re all square.' : net > 0 ? `${ctx.other?.name ?? 'The other parent'} owes you ${fmtMoney(net, fam.currency)}.` : `You owe ${ctx.other?.name ?? 'the other parent'} ${fmtMoney(-net, fam.currency)}.`}</p>
        <p><a href="/expenses">Open expenses</a></p>
      </section>
    </div>`,
  });
}

export function register(r) {
  r.get('/', (ctx) => {
    if (!ctx.user) return landing(ctx);
    if (!ctx.family) return ctx.redirect('/family/new');
    return dashboard(ctx);
  }, { auth: 'none' });
}

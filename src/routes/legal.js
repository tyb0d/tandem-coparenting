// Privacy policy and terms. These are plain-language DRAFTS written for a
// small free service. Have a lawyer review them before real families use it.

import { html } from '../html.js';
import { APP_NAME } from '../util.js';

const UPDATED = 'December 7, 2026';

function who(app) {
  const name = app.operator.name || `the people who run this ${APP_NAME} server`;
  const contact = app.operator.email ? html`<a href="mailto:${app.operator.email}">${app.operator.email}</a>` : 'the contact address listed on this site';
  return { name, contact };
}

function privacy(ctx) {
  const { name, contact } = who(ctx.app);
  ctx.render({
    title: 'Privacy policy',
    body: html`<article class="card prose">
      <h1>Privacy policy</h1>
      <p class="muted">Last updated ${UPDATED}</p>
      <p>${APP_NAME} is run by ${name}. This page explains what we keep about you and why. The short version: we keep only what the app needs to work, we never sell it or show ads, and we never read your family’s content unless the law forces us to or you ask us to help.</p>

      <h2>What we store</h2>
      <ul>
        <li><strong>Your account:</strong> your name, email address, and a scrambled (hashed) version of your password. We can’t see your password.</li>
        <li><strong>What you and the other parent put in:</strong> messages, when messages were opened, calendar events, the custody schedule and changes to it, expenses, receipt photos, payments, and your children’s first names.</li>
        <li><strong>Technical data:</strong> a login cookie, and your IP address, which the app keeps in memory for up to an hour to block abuse such as repeated password guesses. Our hosting provider may also keep standard network logs.</li>
      </ul>

      <h2>Who can see it</h2>
      <ul>
        <li>Everything in your family space is shared with the other parent in it. That’s the point of the app.</li>
        <li>We (the operators) technically have access to the database to run the service. We don’t look at families’ content except to fix a problem you ask us about, or when the law requires it.</li>
        <li>Our email provider sees your email address and our alert emails. The alerts never include message text, amounts or children’s names.</li>
        <li>Our hosting provider runs the server and stores the backups.</li>
      </ul>

      <h2>Court orders and legal requests</h2>
      <p>Because ${APP_NAME} is used by separated parents, a court or lawyer may ask us for a family’s records. We only hand over data when legally required, such as by a subpoena or court order. Where the law allows, we’ll tell the affected parents first. Usually it’s simpler for a parent to print or download their own record from the Records page.</p>

      <h2>The record can’t be edited</h2>
      <p>Messages and records are designed so neither parent can change or delete them. That protects both of you, but it also means we can’t delete one parent’s messages at the other’s request.</p>

      <h2>Keeping or deleting your data</h2>
      <p>We keep your family’s data while either parent’s account is open. To close your account, email ${contact}. Because records are shared, the family’s record is kept until both parents have closed their accounts, and then deleted within 90 days, including from backups. You can download your full record at any time from the Records page.</p>

      <h2>Security</h2>
      <p>Connections are encrypted (HTTPS), passwords are hashed, and the database is backed up continuously. No system is perfectly secure; if we ever learn of a breach affecting your data, we’ll tell you promptly.</p>

      <h2>Children</h2>
      <p>${APP_NAME} is for parents and other adults 18 or older. We store children’s first names only because parents enter them.</p>

      <h2>Changes and questions</h2>
      <p>If we change this policy in a way that matters, we’ll tell you in the app or by email. Questions: ${contact}.</p>
    </article>`,
  });
}

function terms(ctx) {
  const { name, contact } = who(ctx.app);
  ctx.render({
    title: 'Terms of use',
    body: html`<article class="card prose">
      <h1>Terms of use</h1>
      <p class="muted">Last updated ${UPDATED}</p>
      <p>${APP_NAME} is a free service run by ${name}. By using it you agree to these terms.</p>

      <h2>What ${APP_NAME} is, and isn’t</h2>
      <ul>
        <li>It’s a tool for two parents to share a calendar, track expenses and communicate.</li>
        <li>It isn’t a law firm and doesn’t give legal advice. Courts decide for themselves what evidence they accept, and we can’t promise any court will accept ${APP_NAME} records.</li>
        <li>It’s provided “as is”, without warranties. We work to keep it running and your data safe, but we can’t guarantee it will always be available or error-free.</li>
      </ul>

      <h2>Your responsibilities</h2>
      <ul>
        <li>Keep your password private. You’re responsible for what happens under your account.</li>
        <li>Don’t use ${APP_NAME} to threaten, harass or abuse anyone, or to break the law or a court order. We may suspend accounts that do.</li>
        <li>Only invite the other parent or guardian of the children in your family space.</li>
      </ul>

      <h2>Your content</h2>
      <p>What you write and upload stays yours. You let us store it and show it to the other parent in your family space so the app can work. Messages and records can’t be edited or deleted once saved; see the <a href="/privacy">privacy policy</a>.</p>

      <h2>If the service changes or ends</h2>
      <p>${APP_NAME} is free and open source. If we ever stop running this server, we’ll give at least 60 days’ notice so you can download your records.</p>

      <h2>Limits on liability</h2>
      <p>To the extent the law allows, we aren’t liable for indirect or consequential losses from using ${APP_NAME}, and our total liability is limited to the amount you paid us, which is nothing.</p>

      <h2>Contact</h2>
      <p>Questions about these terms: ${contact}.</p>
    </article>`,
  });
}

export function register(r) {
  r.get('/privacy', privacy, { auth: 'none' });
  r.get('/terms', terms, { auth: 'none' });
}

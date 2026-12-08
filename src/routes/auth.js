import crypto from 'node:crypto';
import { html } from '../html.js';
import { hashPassword, verifyPassword, burnPasswordCheck, createSession, destroySession, destroyOtherSessions, RateLimiter, MIN_PASSWORD } from '../auth.js';
import { sha256 } from '../ledger.js';
import { tx } from '../db.js';
import { emailEnabled, sendEmail } from '../notify.js';
import { HttpError, APP_NAME } from '../util.js';
import { clientIp } from '../urls.js';

const RESET_MINUTES = 60;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function safeNext(next) {
  return typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : null;
}

export function startSession(ctx, userId) {
  const { token, maxAge } = createSession(ctx.db, userId);
  ctx.setCookie('sid', token, { maxAge });
}

function signupPage(ctx, { error, values = {} } = {}, status = 200) {
  const next = safeNext(ctx.query.get('next') ?? values.next);
  ctx.render({
    title: 'Create your account',
    body: html`<section class="card narrow">
      <h1>Create your account</h1>
      <p class="muted">Free, private, and no ads. Each parent makes their own account.</p>
      ${error ? html`<p class="notice danger" role="alert">${error}</p>` : ''}
      <form method="post" action="/signup" class="stack">
        <input type="hidden" name="next" value="${next ?? ''}">
        <label>Your name <input name="name" required maxlength="60" autocomplete="name" value="${values.name ?? ''}"></label>
        <label>Email <input name="email" type="email" required maxlength="200" autocomplete="email" value="${values.email ?? ''}"></label>
        <label>Password <input name="password" type="password" required minlength="${MIN_PASSWORD}" maxlength="200" autocomplete="new-password">
          <small class="muted">At least ${MIN_PASSWORD} characters.</small></label>
        <button class="primary">Create account</button>
        <p class="muted small">By creating an account you agree to the <a href="/terms">terms</a> and <a href="/privacy">privacy policy</a>.</p>
      </form>
      <p>Already have an account? <a href="/login${next ? `?next=${encodeURIComponent(next)}` : ''}">Log in</a></p>
    </section>`,
  }, status);
}

function loginPage(ctx, { error, email = '' } = {}, status = 200) {
  const next = safeNext(ctx.query.get('next'));
  ctx.render({
    title: 'Log in',
    body: html`<section class="card narrow">
      <h1>Log in</h1>
      ${error ? html`<p class="notice danger" role="alert">${error}</p>` : ''}
      <form method="post" action="/login${next ? `?next=${encodeURIComponent(next)}` : ''}" class="stack">
        <label>Email <input name="email" type="email" required autocomplete="email" value="${email}"></label>
        <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
        <button class="primary">Log in</button>
      </form>
      <p><a href="/forgot">Forgot your password?</a></p>
      <p>New here? <a href="/signup${next ? `?next=${encodeURIComponent(next)}` : ''}">Create an account</a></p>
    </section>`,
  }, status);
}

function forgotPage(ctx) {
  ctx.render({
    title: 'Reset your password',
    body: html`<section class="card narrow">
      <h1>Reset your password</h1>
      ${emailEnabled(ctx.app)
        ? html`<p>Enter the email you signed up with and we’ll send you a link to choose a new password.</p>
          <form method="post" action="/forgot" class="stack">
            <label>Email <input name="email" type="email" required autocomplete="email"></label>
            <button class="primary">Send reset link</button>
          </form>`
        : html`<p class="notice">This server isn’t set up to send email. Ask whoever runs it to reset your password.</p>`}
      <p><a href="/login">Back to log in</a></p>
    </section>`,
  });
}

function resetPage(ctx, error, status = 200) {
  ctx.render({
    title: 'Choose a new password',
    body: html`<section class="card narrow">
      <h1>Choose a new password</h1>
      ${error ? html`<p class="notice danger" role="alert">${error}</p>` : ''}
      <form method="post" action="/reset/${ctx.params.token}" class="stack">
        <label>New password <input name="password" type="password" required minlength="${MIN_PASSWORD}" maxlength="200" autocomplete="new-password">
          <small class="muted">At least ${MIN_PASSWORD} characters.</small></label>
        <button class="primary">Save new password</button>
      </form>
    </section>`,
  }, status);
}

export function register(r, app) {
  const limits = { login: 10, signup: 20, ...app.rateLimits };
  const loginLimiter = new RateLimiter({ max: limits.login, windowMs: 15 * 60 * 1000 });
  const signupLimiter = new RateLimiter({ max: limits.signup, windowMs: 60 * 60 * 1000 });

  r.get('/signup', (ctx) => (ctx.user ? ctx.redirect('/') : signupPage(ctx)), { auth: 'none' });

  r.post('/signup', async (ctx) => {
    if (ctx.user) return ctx.redirect('/');
    const f = await ctx.form();
    const values = { name: f.str('name', 60), email: f.str('email', 200).toLowerCase(), next: f.str('next', 500) };
    const password = f.get('password') ?? '';
    if (!signupLimiter.hit(clientIp(ctx.req, ctx.app))) throw new HttpError(429, 'Too many sign-ups from this network. Try again later.');
    if (!values.name) return signupPage(ctx, { error: 'Please enter your name.', values }, 400);
    if (!EMAIL_RE.test(values.email)) return signupPage(ctx, { error: 'Please enter a valid email address.', values }, 400);
    if (password.length < MIN_PASSWORD || password.length > 200) {
      return signupPage(ctx, { error: `Your password needs at least ${MIN_PASSWORD} characters.`, values }, 400);
    }
    if (ctx.db.prepare('SELECT 1 FROM users WHERE email = ?').get(values.email)) {
      return signupPage(ctx, { error: 'An account with that email already exists. Try logging in.', values }, 400);
    }
    const pwHash = await hashPassword(password);
    const { lastInsertRowid } = ctx.db.prepare('INSERT INTO users (email, name, pw_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(values.email, values.name, pwHash, new Date().toISOString());
    startSession(ctx, Number(lastInsertRowid));
    ctx.redirect(safeNext(values.next) ?? '/family/new');
  }, { auth: 'none' });

  r.get('/login', (ctx) => (ctx.user ? ctx.redirect('/') : loginPage(ctx)), { auth: 'none' });

  r.post('/login', async (ctx) => {
    const f = await ctx.form();
    const email = f.str('email', 200).toLowerCase();
    const password = f.get('password') ?? '';
    if (!loginLimiter.hit(`${clientIp(ctx.req, ctx.app)}|${email}`)) {
      return loginPage(ctx, { error: 'Too many attempts. Wait 15 minutes and try again.', email }, 429);
    }
    const user = ctx.db.prepare('SELECT id, pw_hash FROM users WHERE email = ?').get(email);
    if (!user) {
      await burnPasswordCheck(password);
      return loginPage(ctx, { error: 'That email and password don’t match.', email }, 401);
    }
    if (!(await verifyPassword(password, user.pw_hash))) {
      return loginPage(ctx, { error: 'That email and password don’t match.', email }, 401);
    }
    if (ctx.cookies.sid) destroySession(ctx.db, ctx.cookies.sid);
    startSession(ctx, user.id);
    ctx.redirect(safeNext(ctx.query.get('next')) ?? '/');
  }, { auth: 'none' });

  // ---- Password reset by email ----

  const forgotLimiter = new RateLimiter({ max: limits.forgot ?? 5, windowMs: 60 * 60 * 1000 });

  r.get('/forgot', (ctx) => forgotPage(ctx), { auth: 'none' });

  r.post('/forgot', async (ctx) => {
    if (!emailEnabled(ctx.app)) return forgotPage(ctx);
    const email = (await ctx.form()).str('email', 200).toLowerCase();
    if (!forgotLimiter.hit(clientIp(ctx.req, ctx.app)) || !forgotLimiter.hit(`email|${email}`)) {
      throw new HttpError(429, 'Too many reset requests. Try again in an hour.');
    }
    const user = email && ctx.db.prepare('SELECT id, email FROM users WHERE email = ?').get(email);
    if (user) {
      const token = crypto.randomBytes(32).toString('base64url');
      tx(ctx.db, () => {
        ctx.db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
        ctx.db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
          .run(sha256(token), user.id, new Date(Date.now() + RESET_MINUTES * 60000).toISOString());
      });
      // Not awaited, so the response takes the same time whether or not the account exists.
      sendEmail(ctx.app, user.email, `Reset your ${APP_NAME} password`, [
        `Someone (hopefully you) asked to reset the password for your ${APP_NAME} account.`,
        '',
        `Choose a new password here: ${ctx.app.appUrl}/reset/${token}`,
        '',
        `The link works once and expires in ${RESET_MINUTES} minutes.`,
        'If you didn’t ask for this, you can ignore this email. Your password won’t change.',
      ]);
    }
    ctx.render({
      title: 'Check your email',
      body: html`<section class="card narrow"><h1>Check your email</h1>
        <p>If there’s an account for <strong>${email}</strong>, we’ve sent a link to reset the password. It expires in ${RESET_MINUTES} minutes.</p>
        <p class="muted">Nothing arrived? Check your spam folder, or <a href="/forgot">try again</a>.</p></section>`,
    });
  }, { auth: 'none' });

  const findReset = (db, token) => db.prepare(`SELECT r.token_hash, r.user_id FROM password_resets r
    WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > ?`).get(sha256(token), new Date().toISOString());

  r.get('/reset/:token', (ctx) => {
    if (!findReset(ctx.db, ctx.params.token)) throw new HttpError(400, 'This reset link has expired or was already used. You can ask for a new one.');
    resetPage(ctx);
  }, { auth: 'none' });

  r.post('/reset/:token', async (ctx) => {
    const reset = findReset(ctx.db, ctx.params.token);
    if (!reset) throw new HttpError(400, 'This reset link has expired or was already used. You can ask for a new one.');
    const password = (await ctx.form()).get('password') ?? '';
    if (password.length < MIN_PASSWORD || password.length > 200) {
      return resetPage(ctx, `Your password needs at least ${MIN_PASSWORD} characters.`, 400);
    }
    const pwHash = await hashPassword(password);
    tx(ctx.db, () => {
      ctx.db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(pwHash, reset.user_id);
      ctx.db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(new Date().toISOString(), reset.token_hash);
      destroyOtherSessions(ctx.db, reset.user_id, null);
    });
    if (ctx.cookies.sid) destroySession(ctx.db, ctx.cookies.sid);
    startSession(ctx, reset.user_id);
    ctx.flash('Password changed. Any other devices were logged out.');
    ctx.redirect('/');
  }, { auth: 'none' });

  r.post('/logout', (ctx) => {
    destroySession(ctx.db, ctx.cookies.sid);
    ctx.setCookie('sid', '', { maxAge: 0 });
    ctx.redirect('/');
  }, { auth: 'user' });
}

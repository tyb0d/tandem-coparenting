import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { openDb } from './db.js';
import { Router, parseCookies, serializeCookie, readBody, parseUrlEncoded, parseMultipart, Form } from './http.js';
import { loadSession } from './auth.js';
import { page, errorPage } from './html.js';
import { HttpError, todayIn } from './util.js';
import { createMailer } from './mail.js';
import { requestHost } from './urls.js';

import * as homeRoutes from './routes/home.js';
import * as authRoutes from './routes/auth.js';
import * as familyRoutes from './routes/family.js';
import * as messageRoutes from './routes/messages.js';
import * as calendarRoutes from './routes/calendar.js';
import * as expenseRoutes from './routes/expenses.js';
import * as recordRoutes from './routes/records.js';
import * as legalRoutes from './routes/legal.js';
import { PUBLIC_DIR, asset } from './assets.js';


const STATIC_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const LIMIT_FORM = 64 * 1024;
const LIMIT_UPLOAD = 12 * 1024 * 1024;

// Options:
//   dataDir       where the database lives (required)
//   appUrl        the public address, e.g. https://tandem.example. Links in emails always use it.
//   trustProxy    true when behind a reverse proxy that sets X-Forwarded-* headers
//   secureCookies send cookies only over HTTPS (defaults to true when appUrl is https)
//   mailer        { enabled, send({ to, subject, text }) }; see mail.js
//   operator      { name, email } shown on the privacy and terms pages
export function createApp({
  dataDir, appUrl = '', trustProxy = false, secureCookies, sourceUrl = '', rateLimits = {}, mailer, operator = {},
} = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openDb(path.join(dataDir, 'tandem.db'));
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString());
  const router = new Router();
  const app = {
    db,
    dataDir,
    appUrl: appUrl.replace(/\/+$/, ''),
    trustProxy,
    secureCookies: secureCookies ?? appUrl.startsWith('https://'),
    sourceUrl,
    rateLimits,
    mailer: mailer ?? createMailer({}),
    operator,
  };
  const { secureCookies: secure } = app;

  for (const m of [homeRoutes, authRoutes, familyRoutes, messageRoutes, calendarRoutes, expenseRoutes, recordRoutes, legalRoutes]) {
    m.register(router, app);
  }

  async function handle(req, res, holder) {
    const url = new URL(req.url, 'http://localhost');
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');

    if (url.pathname.startsWith('/static/')) return serveStatic(req, res, url.pathname, url.searchParams.get('v'));
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');
    }

    const ctx = makeContext(app, req, res, url);
    holder.ctx = ctx;

    const m = router.match(req.method, url.pathname);
    if (!m) throw new HttpError(404, "We couldn't find that page.");
    if (m.methodNotAllowed) throw new HttpError(405, 'That action is not allowed here.');
    ctx.params = m.params;

    const need = m.route.opts.auth ?? 'family';
    if (need !== 'none' && !ctx.user) {
      if (req.method === 'GET') return ctx.redirect('/login?next=' + encodeURIComponent(url.pathname + url.search));
      throw new HttpError(401, 'Please log in again.');
    }
    if (need === 'family' && !ctx.family) {
      if (req.method === 'GET') return ctx.redirect('/family/new');
      throw new HttpError(400, 'Set up your family first.');
    }

    if (req.method === 'POST') {
      checkOrigin(req, app);
      if (need !== 'none') {
        const token = req.headers['x-csrf-token'] ?? (await ctx.form()).get('_csrf');
        if (!token || token !== ctx.csrf) throw new HttpError(403, 'This form expired. Go back, reload the page and try again.');
      }
    }

    await m.route.handler(ctx);
  }

  const server = http.createServer((req, res) => {
    const holder = {};
    handle(req, res, holder).catch((err) => {
      const status = err instanceof HttpError ? err.status : (err?.code === 'ERR_INVALID_URL' ? 400 : 500);
      if (status === 500) console.error(err);
      if (res.headersSent) return res.destroy();
      const message = status === 500 ? 'Please try again in a moment.' : err.message;
      const ctx = holder.ctx ?? {};
      if (req.url?.startsWith('/api/')) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: message }));
      }
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(String(errorPage(ctx, status, message)));
    });
  });

  return {
    server,
    db,
    config: app,
    close() {
      return new Promise((resolve) => {
        server.close(() => {
          db.close();
          resolve();
        });
        server.closeAllConnections?.();
      });
    },
  };
}

function checkOrigin(req, app) {
  const source = req.headers.origin || req.headers.referer;
  // No Origin or Referer: not a browser form, and family routes still need the CSRF token.
  // "null" is what sandboxed frames on other sites send, never our own pages
  // (Referrer-Policy is same-origin), so it is refused.
  if (!source) return;
  let host;
  try {
    host = new URL(source).host;
  } catch {
    throw new HttpError(403, 'This request came from somewhere unexpected.');
  }
  const allowed = new Set([requestHost(req, app)]);
  if (app.appUrl) allowed.add(new URL(app.appUrl).host);
  if (!allowed.has(host)) throw new HttpError(403, 'This request came from somewhere unexpected.');
}

function serveStatic(req, res, pathname, v) {
  let rel;
  try {
    rel = path.normalize(decodeURIComponent(pathname.slice('/static/'.length)));
  } catch {
    rel = '';
  }
  const file = path.join(PUBLIC_DIR, rel);
  const type = STATIC_TYPES[path.extname(file)];
  if (!rel || !file.startsWith(PUBLIC_DIR + path.sep) || !type || !fs.existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  // A URL with the current version (see assets.js) never changes content; others are rechecked.
  const versioned = v && asset(rel) === `/static/${rel}?v=${v}`;
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

function makeContext(app, req, res, url) {
  const cookies = parseCookies(req.headers.cookie);
  const session = loadSession(app.db, cookies.sid);
  const setCookies = [];
  let formPromise;

  const ctx = {
    app,
    db: app.db,
    req,
    res,
    url,
    query: url.searchParams,
    cookies,
    params: {},
    user: session?.user ?? null,
    csrf: session?.csrf ?? null,
    sourceUrl: app.sourceUrl,
    family: null,
    parents: [],
    other: null,

    setCookie(name, value, opts = {}) {
      setCookies.push(serializeCookie(name, value, { secure: app.secureCookies, ...opts }));
    },

    send(status, headers, body) {
      if (setCookies.length) headers['Set-Cookie'] = setCookies;
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    },

    html(markup, status = 200) {
      ctx.send(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, String(markup));
    },

    render(opts, status = 200) {
      ctx.html(page(ctx, opts), status);
    },

    json(obj, status = 200) {
      ctx.send(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, JSON.stringify(obj));
    },

    redirect(location, status = 303) {
      ctx.send(status, { Location: location }, '');
    },

    flash(message) {
      ctx.setCookie('flash', message.slice(0, 300), { maxAge: 60 });
    },

    takeFlash() {
      if (!cookies.flash) return null;
      ctx.setCookie('flash', '', { maxAge: 0 });
      return cookies.flash;
    },

    form() {
      formPromise ??= (async () => {
        if (req.method !== 'POST') return new Form();
        const type = req.headers['content-type'] || '';
        if (type.startsWith('multipart/form-data')) return parseMultipart(await readBody(req, LIMIT_UPLOAD), type);
        if (type.startsWith('application/json')) {
          const form = new Form();
          try {
            const obj = JSON.parse((await readBody(req, LIMIT_FORM)).toString('utf8') || '{}');
            for (const [k, v] of Object.entries(obj)) form.add(k, String(v));
          } catch {
            throw new HttpError(400, 'Invalid JSON.');
          }
          return form;
        }
        return parseUrlEncoded(await readBody(req, LIMIT_FORM));
      })();
      return formPromise;
    },
  };

  if (ctx.user?.family_id) loadFamily(ctx);
  return ctx;
}

export function loadFamily(ctx) {
  const db = ctx.db;
  ctx.family = db.prepare('SELECT * FROM families WHERE id = ?').get(ctx.user.family_id) ?? null;
  if (!ctx.family) return;
  ctx.parents = db.prepare('SELECT id, name, email, role FROM users WHERE family_id = ? ORDER BY role').all(ctx.family.id);
  ctx.other = ctx.parents.find((p) => p.id !== ctx.user.id) ?? null;
  ctx.children = db.prepare('SELECT id, name FROM children WHERE family_id = ? ORDER BY id').all(ctx.family.id);
  ctx.today = todayIn(ctx.family.timezone);
  ctx.nameOf = (id) => (id === ctx.user.id ? 'You' : ctx.parents.find((p) => p.id === id)?.name ?? 'Unknown');
  ctx.fullNameOf = (id) => ctx.parents.find((p) => p.id === id)?.name ?? 'Unknown';
  ctx.userForRole = (role) => ctx.parents.find((p) => p.role === role) ?? null;
  ctx.roleName = (role) => {
    if (role === ctx.user.role) return 'You';
    return ctx.userForRole(role)?.name ?? 'Other parent';
  };
  ctx.unreadCount = () => db.prepare(`
    SELECT COUNT(*) AS n FROM messages m
    WHERE m.family_id = ? AND m.sender_id != ?
      AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.user_id = ?)`)
    .get(ctx.family.id, ctx.user.id, ctx.user.id).n;
}

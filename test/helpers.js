import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { memoryMailer } from '../src/mail.js';

export async function startApp(opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-test-'));
  const mailer = memoryMailer();
  const app = createApp({ dataDir, mailer, rateLimits: { signup: 1000, login: 1000, forgot: 1000, verify: 1000 }, ...opts });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  if (!('appUrl' in opts)) app.config.appUrl = base;
  return {
    app,
    base,
    dataDir,
    mailer,
    client: () => new Client(base),
    async stop() {
      await app.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// A tiny browser: keeps cookies, sends same-origin headers, remembers the CSRF token.
export class Client {
  constructor(base) {
    this.base = base;
    this.jar = new Map();
    this.token = null;
  }

  async req(urlPath, { method = 'GET', form, body, headers = {} } = {}) {
    const h = { origin: this.base, ...headers };
    if (this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    let payload = body;
    if (form) {
      payload = new URLSearchParams(form).toString();
      h['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(this.base + urlPath, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i);
      if (/Max-Age=0\b/.test(c)) this.jar.delete(k);
      else this.jar.set(k, kv.slice(i + 1));
      if (k === 'sid') this.token = null;
    }
    res.body_ = Buffer.from(await res.arrayBuffer());
    res.text_ = res.body_.toString('utf8');
    return res;
  }

  get(p) { return this.req(p); }

  async csrf() {
    if (this.token) return this.token;
    for (const p of ['/settings', '/family/new']) {
      const r = await this.get(p);
      const m = /name="csrf" content="([^"]+)"/.exec(r.text_);
      if (m) return (this.token = m[1]);
    }
    throw new Error('no csrf token found (not logged in?)');
  }

  async post(p, form = {}) {
    return this.req(p, { method: 'POST', form: { _csrf: await this.csrf(), ...form } });
  }

  async postMultipart(p, fields, files = []) {
    const fd = new FormData();
    fd.set('_csrf', await this.csrf());
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    for (const f of files) fd.set(f.field, new Blob([f.data], { type: f.type }), f.filename);
    return this.req(p, { method: 'POST', body: fd });
  }

  async signup(name, email, password = 'correct horse battery', next) {
    return this.req('/signup', { method: 'POST', form: { name, email, password, ...(next ? { next } : {}) } });
  }
}

// Two parents in one family on a 2-2-3 schedule starting Monday 2026-12-07, parent A first.
export async function setupFamily(t, { schedule = true } = {}) {
  const emailA = `alex-${Math.random()}@example.com`;
  const emailB = `blair-${Math.random()}@example.com`;
  const a = t.client();
  await a.signup('Alex', emailA);
  const created = await a.post('/family/new', {
    name: 'The Rivera kids', children: 'Maya, Leo', timezone: 'America/Chicago', currency: 'USD',
    preset: schedule ? '2-2-3' : '', start: '2026-12-07', first: 'me',
  });
  if (created.status !== 303) throw new Error(`family create failed: ${created.status} ${created.text_.slice(0, 500)}`);
  const settings = await a.get('/settings');
  const code = /\/join\/([A-Za-z0-9_-]+)/.exec(settings.text_)[1];
  const b = t.client();
  await b.signup('Blair', emailB, 'correct horse battery', `/join/${code}`);
  const joined = await b.post(`/join/${code}`);
  if (joined.status !== 303) throw new Error(`join failed: ${joined.status}`);
  return { a, b, code, emailA, emailB };
}

export const PNG_1PX = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082',
  'hex',
);

// Minimal HTTP plumbing: routing, cookies and body parsing. No dependencies.

import { HttpError } from './util.js';

export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler, opts = {}) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => {
      keys.push(k);
      return '([^/]+)';
    }) + '/?$');
    this.routes.push({ method, re, keys, handler, opts });
  }

  get(p, h, o) { this.add('GET', p, h, o); }
  post(p, h, o) { this.add('POST', p, h, o); }

  match(method, path) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) continue;
      const params = {};
      try {
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      } catch {
        throw new HttpError(400, 'That address isn’t valid.');
      }
      return { route: r, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = part.slice(i + 1).trim();
    }
  }
  return out;
}

export function serializeCookie(name, value, { maxAge, httpOnly = true, secure = false, sameSite = 'Lax', path = '/' } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; SameSite=${sameSite}`;
  if (maxAge !== undefined) c += `; Max-Age=${maxAge}`;
  if (httpOnly) c += '; HttpOnly';
  if (secure) c += '; Secure';
  return c;
}

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, 'That upload is too large.'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on('error', (err) => { if (!failed) reject(err); });
  });
}

export class Form {
  constructor(fields = new Map(), files = []) {
    this.fields = fields; // name -> array of strings
    this.files = files;
  }

  get(name) {
    const v = this.fields.get(name);
    return v ? v[v.length - 1] : undefined;
  }

  all(name) {
    return this.fields.get(name) ?? [];
  }

  str(name, max = 1000) {
    const v = this.get(name);
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  }

  file(name) {
    return this.files.find((f) => f.field === name);
  }

  add(name, value) {
    if (!this.fields.has(name)) this.fields.set(name, []);
    this.fields.get(name).push(value);
  }
}

export function parseUrlEncoded(buf) {
  const form = new Form();
  for (const [k, v] of new URLSearchParams(buf.toString('utf8'))) form.add(k, v);
  return form;
}

export function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!m) throw new HttpError(400, 'Malformed upload.');
  const boundary = Buffer.from('--' + (m[1] || m[2]));
  const form = new Form();
  let pos = buf.indexOf(boundary);
  if (pos === -1) throw new HttpError(400, 'Malformed upload.');
  for (;;) {
    pos += boundary.length;
    if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) break; // closing "--"
    pos += 2; // CRLF after boundary
    const headerEnd = buf.indexOf('\r\n\r\n', pos);
    if (headerEnd === -1) break;
    const headers = buf.subarray(pos, headerEnd).toString('utf8');
    const next = buf.indexOf(boundary, headerEnd + 4);
    if (next === -1) break;
    const data = buf.subarray(headerEnd + 4, next - 2); // drop CRLF before boundary
    const disp = /content-disposition:[^\r\n]*?\bname="([^"]*)"(?:;\s*filename="([^"]*)")?/i.exec(headers);
    const type = /content-type:\s*([^\r\n]+)/i.exec(headers);
    if (disp) {
      if (disp[2] !== undefined) {
        if (data.length > 0) {
          form.files.push({ field: disp[1], filename: disp[2], type: type ? type[1].trim() : 'application/octet-stream', data: Buffer.from(data) });
        }
      } else {
        form.add(disp[1], data.toString('utf8'));
      }
    }
    pos = next;
  }
  return form;
}

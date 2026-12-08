import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { sha256 } from './ledger.js';

const scrypt = promisify(crypto.scrypt);
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_DAYS = 30;

export const MIN_PASSWORD = 10;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, SCRYPT_OPTS);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [alg, salt, expected] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !expected) return false;
  const key = await scrypt(password, Buffer.from(salt, 'base64'), 64, SCRYPT_OPTS);
  const exp = Buffer.from(expected, 'base64');
  return key.length === exp.length && crypto.timingSafeEqual(key, exp);
}

// A hash every failed login is checked against when the email is unknown,
// so response time doesn't reveal which emails have accounts.
let dummyHash;
export async function burnPasswordCheck(password) {
  dummyHash ??= await hashPassword('not-a-real-password');
  await verifyPassword(password, dummyHash);
}

export function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, csrf, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), userId, csrf, expires);
  return { token, maxAge: SESSION_DAYS * 86400 };
}

export function loadSession(db, token) {
  if (!token) return null;
  const s = db.prepare('SELECT user_id, csrf, expires_at FROM sessions WHERE token_hash = ?').get(sha256(token));
  if (!s) return null;
  if (s.expires_at < new Date().toISOString()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    return null;
  }
  const user = db.prepare('SELECT id, email, name, family_id, role FROM users WHERE id = ?').get(s.user_id);
  return user ? { user, csrf: s.csrf } : null;
}

export function destroySession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function destroyOtherSessions(db, userId, keepToken) {
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, sha256(keepToken ?? ''));
}

// In-memory limiter for login and signup attempts.
export class RateLimiter {
  constructor({ max, windowMs }) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  hit(key) {
    const now = Date.now();
    let h = this.hits.get(key);
    if (!h || h.reset < now) {
      h = { count: 0, reset: now + this.windowMs };
      this.hits.set(key, h);
    }
    h.count += 1;
    if (this.hits.size > 10000) {
      for (const [k, v] of this.hits) if (v.reset < now) this.hits.delete(k);
      // Still too many live keys (a flood of made-up emails): drop the oldest
      // so memory stays bounded.
      for (const k of this.hits.keys()) {
        if (this.hits.size <= 8000) break;
        if (k !== key) this.hits.delete(k);
      }
    }
    return h.count <= this.max;
  }
}

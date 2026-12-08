#!/usr/bin/env node
// For whoever runs the server: set a new password for a parent who is locked out.
//   DATA_DIR=./data node scripts/reset-password.js parent@example.com
// Prints a temporary password. The parent should change it in Settings.

import path from 'node:path';
import crypto from 'node:crypto';
import { openDb } from '../src/db.js';
import { hashPassword } from '../src/auth.js';

const email = process.argv[2];
if (!email) {
  console.error('Usage: node scripts/reset-password.js <email>');
  process.exit(2);
}

const db = openDb(path.join(path.resolve(process.env.DATA_DIR || './data'), 'tandem.db'));
const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
if (!user) {
  console.error(`No account with the email ${email}.`);
  process.exit(1);
}
const temp = crypto.randomBytes(9).toString('base64url');
db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(await hashPassword(temp), user.id);
db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
console.log(`Temporary password for ${email}: ${temp}`);

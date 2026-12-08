// Static file URLs carry a short hash of the file's contents, so browsers can
// cache them for a long time and still get new CSS and JS right after a deploy.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const versions = new Map();

export function asset(name) {
  let v = versions.get(name);
  if (!v) {
    v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, name))).digest('hex').slice(0, 10);
    versions.set(name, v);
  }
  return `/static/${name}?v=${v}`;
}

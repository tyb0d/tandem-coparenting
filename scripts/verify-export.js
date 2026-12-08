#!/usr/bin/env node
// Check a Tandem record file offline:  node scripts/verify-export.js tandem-record.json
// Exit code 0 = intact, 1 = altered or unreadable.

import fs from 'node:fs';
import { checkExport } from '../src/routes/records.js';

const file = process.argv[2];
if (!file) {
  console.error('Usage: node scripts/verify-export.js <tandem-record.json>');
  process.exit(2);
}

let data;
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (err) {
  console.error(`Could not read ${file}: ${err.message}`);
  process.exit(1);
}

const result = checkExport(data);
if (result.ok) {
  console.log(`INTACT: ${result.count} entries for "${data.family.name}".`);
  console.log(`Fingerprint (entry #${result.head.seq}): ${result.head.hash}`);
  console.log('Compare this fingerprint with one saved earlier to confirm the record was not rebuilt.');
  process.exit(0);
}
console.log(`NOT INTACT: ${result.reason}`);
process.exit(1);

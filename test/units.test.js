import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { append, entries, verify, canonical, GENESIS } from '../src/ledger.js';
import { roleOn, nextHandoff, flipCycle, PRESETS, split } from '../src/schedule.js';
import { parseSchedule } from '../src/routes/family.js';
import { Form } from '../src/http.js';
import { parseMoney, isYmd, mondayOf } from '../src/util.js';
import { sniffReceipt } from '../src/routes/expenses.js';
import { PNG_1PX } from './helpers.js';

function ledgerDb() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO families (id, name, created_at) VALUES (1, 'f', 'now')").run();
  return db;
}

test('canonical JSON sorts keys and is stable', () => {
  assert.equal(canonical({ b: 1, a: [2, { d: null, c: 'x' }] }), '{"a":[2,{"c":"x","d":null}],"b":1}');
  assert.equal(canonical({ a: undefined, b: 2 }), '{"b":2}');
});

test('ledger chains entries and verifies them', () => {
  const db = ledgerDb();
  append(db, 1, 'message.sent', 7, { message: 1, body: 'hi' });
  append(db, 1, 'message.sent', 8, { message: 2, body: 'hello' });
  const list = entries(db, 1);
  assert.equal(list[0].prev_hash, GENESIS);
  assert.equal(list[1].prev_hash, list[0].hash);
  const v = verify(list, 1);
  assert.equal(v.ok, true);
  assert.equal(v.head.seq, 2);
});

test('ledger detects edited, deleted and reordered entries', () => {
  const db = ledgerDb();
  for (let i = 1; i <= 4; i++) append(db, 1, 'message.sent', 7, { message: i, body: `m${i}` });
  const list = entries(db, 1);

  const edited = structuredClone(list);
  edited[1].payload.body = 'I never said that';
  assert.deepEqual(verify(edited, 1), { ok: false, seq: 2, reason: 'record #2 was changed after it was written' });

  const deleted = list.filter((e) => e.seq !== 3);
  assert.equal(verify(deleted, 1).ok, false);
  assert.equal(verify(deleted, 1).seq, 4);

  const reordered = [list[0], list[2], list[1], list[3]];
  assert.equal(verify(reordered, 1).ok, false);

  const otherFamily = verify(list, 2);
  assert.equal(otherFamily.ok, false, 'hashes are bound to the family id');

  // Rewriting a past entry *and* recomputing the chain still changes the head,
  // so a fingerprint saved earlier exposes it.
  const rewritten = ledgerDb();
  append(rewritten, 1, 'message.sent', 7, { message: 1, body: 'm1' });
  append(rewritten, 1, 'message.sent', 7, { message: 2, body: 'rewritten' });
  assert.notEqual(entries(rewritten, 1)[1].hash, list[1].hash);
});

test('presets each cover 14 days and split nights evenly where expected', () => {
  for (const p of PRESETS) assert.equal(p.cycle.length, 14, p.id);
  assert.deepEqual(split(PRESETS.find((p) => p.id === '2-2-3').cycle), { A: 50, B: 50 });
  assert.deepEqual(split(PRESETS.find((p) => p.id === 'every-other-weekend').cycle), { A: 79, B: 21 });
});

test('roleOn follows the 2-2-3 pattern from its start date on', () => {
  const fam = { schedule_cycle: 'AABBAAABBAABBB', schedule_start: '2026-12-07' };
  const week = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'].map((d) => roleOn(fam, d));
  assert.deepEqual(week.join(''), 'AABBAAA');
  assert.equal(roleOn(fam, '2026-12-14'), 'B');
  assert.equal(roleOn(fam, '2026-12-21'), 'A', 'cycle repeats after 14 days');
  assert.equal(roleOn(fam, '2026-12-06'), null, 'no scheduled parent before the schedule starts');
  assert.equal(roleOn(fam, '2026-12-06', [{ from: '2026-12-05', to: '2026-12-06', role: 'B' }]), 'B', 'recorded changes still apply');
  assert.equal(roleOn({ schedule_cycle: null }, '2026-12-07'), null);
});

test('accepted swaps override the schedule, later ones win', () => {
  const fam = { schedule_cycle: 'AAAAAAABBBBBBB', schedule_start: '2026-12-07' };
  const swaps = [{ from: '2026-12-08', to: '2026-12-09', role: 'B' }, { from: '2026-12-09', to: '2026-12-09', role: 'A' }];
  assert.equal(roleOn(fam, '2026-12-08', swaps), 'B');
  assert.equal(roleOn(fam, '2026-12-09', swaps), 'A');
  assert.equal(roleOn(fam, '2026-12-10', swaps), 'A');
  assert.deepEqual(nextHandoff(fam, '2026-12-07', swaps), { date: '2026-12-08', role: 'B' });
  assert.deepEqual(nextHandoff(fam, '2026-12-10', []), { date: '2026-12-14', role: 'B' });
});

test('schedule form maps "me first" to the right role for either parent', () => {
  const form = (fields) => {
    const f = new Form();
    for (const [k, v] of Object.entries(fields)) f.add(k, v);
    return f;
  };
  const base = { preset: 'alternating-weeks', start: '2026-12-07' };
  assert.equal(parseSchedule(form({ ...base, first: 'me' }), 'A').cycle, 'AAAAAAABBBBBBB');
  assert.equal(parseSchedule(form({ ...base, first: 'me' }), 'B').cycle, 'BBBBBBBAAAAAAA');
  assert.equal(parseSchedule(form({ ...base, first: 'other' }), 'B').cycle, 'AAAAAAABBBBBBB');
  assert.equal(parseSchedule(form({ preset: 'custom', custom_cycle: 'ab ab', start: '2026-12-07' }), 'A').cycle, 'ABAB');
  assert.ok(parseSchedule(form({ preset: 'custom', custom_cycle: 'xyz', start: '2026-12-07' }), 'A').error);
  assert.ok(parseSchedule(form({ preset: '2-2-3', start: 'tomorrow' }), 'A').error);
  assert.deepEqual(parseSchedule(form({ preset: '' }), 'A'), { none: true });
  assert.equal(flipCycle('AAB'), 'BBA');
});

test('money and date parsing', () => {
  assert.equal(parseMoney('42.5'), 4250);
  assert.equal(parseMoney('$1,234.56'), 123456);
  assert.equal(parseMoney('0'), null);
  assert.equal(parseMoney('-5'), null);
  assert.equal(parseMoney('1.234'), null);
  assert.equal(isYmd('2026-02-29'), false);
  assert.equal(isYmd('2028-02-29'), true);
  assert.equal(mondayOf('2026-12-13'), '2026-12-07');
});

test('receipts are recognized by content, not by name', () => {
  assert.equal(sniffReceipt(PNG_1PX).type, 'image/png');
  assert.equal(sniffReceipt(Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj')).type, 'application/pdf');
  assert.equal(sniffReceipt(Buffer.from('<html><script>alert(1)</script></html>')), null);
});

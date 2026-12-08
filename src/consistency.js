// The hash chain proves the record wasn't altered. But the pages read from
// ordinary tables (messages, expenses...), which someone with database access
// could edit without touching the record. This module replays the record into
// the state it implies and compares that with the tables, so an edit to either
// one shows up in the record check.

import { canonical, sha256 } from './ledger.js';

const same = (a, b) => canonical(a ?? null) === canonical(b ?? null);

export function replay(list) {
  const s = {
    family: {},
    schedule: { cycle: null, start: null },
    children: [],
    names: new Map(),
    messages: new Map(),
    reads: new Map(),
    expenses: new Map(),
    payments: new Map(),
    events: new Map(),
    proposals: new Map(),
  };
  for (const e of list) {
    const p = e.payload;
    const [area, action] = e.kind.split('.');
    switch (e.kind) {
      case 'family.created':
        s.family = { name: p.name, timezone: p.timezone, currency: p.currency };
        s.children.push(...(p.children ?? []));
        s.names.set(e.actor_id, p.parent);
        break;
      case 'family.updated':
        s.family = { name: p.name, timezone: p.timezone, currency: p.currency };
        break;
      case 'parent.joined':
        s.names.set(e.actor_id, p.name);
        break;
      case 'parent.renamed':
        s.names.set(e.actor_id, p.to);
        break;
      case 'child.added':
        s.children.push(p.name);
        break;
      case 'schedule.set':
        s.schedule = { cycle: p.cycle, start: p.start };
        break;
      case 'message.sent':
        s.messages.set(p.message, { sender_id: e.actor_id, body: p.body, created_at: e.created_at });
        break;
      case 'messages.read':
        for (const id of p.messages) s.reads.set(`${id}:${e.actor_id}`, e.created_at);
        break;
      case 'event.created':
        s.events.set(p.event, { title: p.title, date: p.date, time: p.time, notes: p.notes, created_by: e.actor_id, cancelled: false });
        break;
      case 'event.cancelled':
        if (s.events.has(p.event)) s.events.get(p.event).cancelled = true;
        break;
      case 'expense.added':
        s.expenses.set(p.expense, {
          paid_by: e.actor_id, amount_cents: p.amount_cents, payer_share_pct: p.payer_share_pct, category: p.category,
          description: p.description, spent_on: p.spent_on, receipt_sha256: p.receipt_sha256, status: p.status, response_note: null,
        });
        break;
      case 'expense.approved':
      case 'expense.disputed':
        if (s.expenses.has(p.expense)) Object.assign(s.expenses.get(p.expense), { status: action, response_note: p.note });
        break;
      case 'payment.recorded':
        s.payments.set(p.payment, { from_id: e.actor_id, to_id: p.to, amount_cents: p.amount_cents, paid_on: p.paid_on, note: p.note, status: 'pending' });
        break;
      case 'payment.confirmed':
      case 'payment.disputed':
        if (s.payments.has(p.payment)) s.payments.get(p.payment).status = action;
        break;
      case 'swap.proposed':
      case 'swap.recorded':
      case 'schedule.proposed': {
        const data = area === 'swap' ? { from: p.from, to: p.to, role: p.role } : { cycle: p.cycle, start: p.start };
        const recorded = action === 'recorded';
        s.proposals.set(p.proposal, {
          type: area, data, note: p.note, requested_by: e.actor_id,
          status: recorded ? 'accepted' : 'pending', responded_by: recorded ? e.actor_id : null, response_note: null,
        });
        break;
      }
      default:
        if ((area === 'swap' || area === 'schedule') && ['accepted', 'declined', 'withdrawn'].includes(action)) {
          const prop = s.proposals.get(p.proposal);
          if (prop) Object.assign(prop, { status: action, responded_by: e.actor_id, response_note: p.note });
          if (area === 'schedule' && action === 'accepted') s.schedule = { cycle: p.cycle, start: p.start };
        }
    }
  }
  return s;
}

// Returns a list of plain-English problems; empty means everything matches.
export function checkConsistency(db, familyId, list) {
  const s = replay(list);
  const problems = [];
  const fail = (msg) => { if (problems.length < 20) problems.push(msg); };

  const fam = db.prepare('SELECT name, timezone, currency, schedule_cycle, schedule_start FROM families WHERE id = ?').get(familyId);
  if (!same({ name: fam.name, timezone: fam.timezone, currency: fam.currency }, s.family)) fail('family settings differ from the record');
  if (!same({ cycle: fam.schedule_cycle, start: fam.schedule_start }, s.schedule)) fail('the custody schedule differs from the record');

  const kids = db.prepare('SELECT name FROM children WHERE family_id = ?').all(familyId).map((c) => c.name).sort();
  if (!same(kids, [...s.children].sort())) fail('the list of children differs from the record');

  for (const u of db.prepare('SELECT id, name FROM users WHERE family_id = ?').all(familyId)) {
    if (s.names.get(u.id) !== u.name) fail(`a parent’s name differs from the record`);
  }

  const messages = db.prepare('SELECT id, sender_id, body, created_at FROM messages WHERE family_id = ?').all(familyId);
  if (messages.length !== s.messages.size) fail(`${Math.abs(messages.length - s.messages.size)} message(s) missing or added outside the record`);
  for (const m of messages) {
    const r = s.messages.get(m.id);
    if (!r || r.sender_id !== m.sender_id || r.body !== m.body || r.created_at !== m.created_at) fail(`message #${m.id} differs from the record`);
  }

  const reads = db.prepare(`SELECT r.message_id, r.user_id, r.read_at FROM message_reads r
    JOIN messages m ON m.id = r.message_id WHERE m.family_id = ?`).all(familyId);
  if (reads.length !== s.reads.size) fail('read receipts differ from the record');
  for (const r of reads) {
    if (s.reads.get(`${r.message_id}:${r.user_id}`) !== r.read_at) fail(`the read time of message #${r.message_id} differs from the record`);
  }

  const expenses = db.prepare('SELECT * FROM expenses WHERE family_id = ?').all(familyId);
  if (expenses.length !== s.expenses.size) fail('expenses missing or added outside the record');
  for (const e of expenses) {
    const r = s.expenses.get(e.id);
    const actual = {
      paid_by: e.paid_by, amount_cents: e.amount_cents, payer_share_pct: e.payer_share_pct, category: e.category,
      description: e.description, spent_on: e.spent_on, receipt_sha256: e.receipt_sha256, status: e.status, response_note: e.response_note,
    };
    if (!r || !same(actual, r)) fail(`expense #${e.id} differs from the record`);
    if (e.receipt_id) {
      const rec = db.prepare('SELECT data FROM receipts WHERE id = ? AND family_id = ?').get(e.receipt_id, familyId);
      if (!rec) fail(`the receipt for expense #${e.id} is missing`);
      else if (sha256(Buffer.from(rec.data)) !== e.receipt_sha256) fail(`the receipt for expense #${e.id} was changed`);
    }
  }

  const payments = db.prepare('SELECT * FROM payments WHERE family_id = ?').all(familyId);
  if (payments.length !== s.payments.size) fail('payments missing or added outside the record');
  for (const p of payments) {
    const r = s.payments.get(p.id);
    const actual = { from_id: p.from_id, to_id: p.to_id, amount_cents: p.amount_cents, paid_on: p.paid_on, note: p.note, status: p.status };
    if (!r || !same(actual, r)) fail(`payment #${p.id} differs from the record`);
  }

  const events = db.prepare('SELECT * FROM events WHERE family_id = ?').all(familyId);
  if (events.length !== s.events.size) fail('calendar events missing or added outside the record');
  for (const ev of events) {
    const r = s.events.get(ev.id);
    const actual = { title: ev.title, date: ev.date, time: ev.time, notes: ev.notes, created_by: ev.created_by, cancelled: ev.cancelled_at !== null };
    if (!r || !same(actual, r)) fail(`calendar event #${ev.id} differs from the record`);
  }

  const proposals = db.prepare('SELECT * FROM proposals WHERE family_id = ?').all(familyId);
  if (proposals.length !== s.proposals.size) fail('change requests missing or added outside the record');
  for (const p of proposals) {
    const r = s.proposals.get(p.id);
    const actual = {
      type: p.type, data: JSON.parse(p.data), note: p.note, requested_by: p.requested_by,
      status: p.status, responded_by: p.responded_by, response_note: p.response_note,
    };
    if (!r || !same(actual, r)) fail(`change request #${p.id} differs from the record`);
  }

  return problems;
}

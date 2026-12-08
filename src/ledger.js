// The family record: an append-only, hash-chained log of everything that
// happens (messages, reads, expenses, schedule changes...).
//
// Each entry's hash covers the previous entry's hash, so changing, removing
// or reordering any past entry changes every hash after it. Anyone holding an
// earlier fingerprint (or an earlier export) can detect a rewrite.

import crypto from 'node:crypto';

export const GENESIS = '0'.repeat(64);
export const FORMAT = 'tandem-record';
export const FORMAT_VERSION = 1;

// Deterministic JSON: object keys sorted, undefined dropped.
export function canonical(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
    .map((k) => JSON.stringify(k) + ':' + canonical(value[k]))
    .join(',') + '}';
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function entryHash({ family_id, seq, kind, actor_id, created_at, payload, prev_hash }) {
  const body = canonical({
    v: FORMAT_VERSION,
    family: family_id,
    seq,
    kind,
    actor: actor_id ?? null,
    at: created_at,
    payload,
  });
  return sha256(prev_hash + '\n' + body);
}

export function head(db, familyId) {
  return db.prepare('SELECT seq, hash, created_at FROM ledger WHERE family_id = ? ORDER BY seq DESC LIMIT 1').get(familyId)
    ?? { seq: 0, hash: GENESIS, created_at: null };
}

// Call inside the same transaction as the change it records.
export function append(db, familyId, kind, actorId, payload, now = new Date().toISOString()) {
  const last = head(db, familyId);
  const entry = {
    family_id: familyId,
    seq: last.seq + 1,
    kind,
    actor_id: actorId ?? null,
    created_at: now,
    payload,
    prev_hash: last.hash,
  };
  entry.hash = entryHash(entry);
  db.prepare(`INSERT INTO ledger (family_id, seq, kind, actor_id, payload, created_at, prev_hash, hash)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(familyId, entry.seq, kind, entry.actor_id, canonical(payload), now, entry.prev_hash, entry.hash);
  return entry;
}

export function entries(db, familyId) {
  return db.prepare('SELECT seq, kind, actor_id, payload, created_at, prev_hash, hash FROM ledger WHERE family_id = ? ORDER BY seq')
    .all(familyId)
    .map((r) => ({ ...r, family_id: familyId, payload: JSON.parse(r.payload) }));
}

// Check a list of entries (from the database or an export file).
// Returns { ok: true, count, head } or { ok: false, seq, reason }.
export function verify(list, familyId) {
  let prev = GENESIS;
  let expectedSeq = 1;
  for (const e of list) {
    const fam = familyId ?? e.family_id;
    if (e.seq !== expectedSeq) return { ok: false, seq: e.seq, reason: `expected record #${expectedSeq} but found #${e.seq} (a record is missing or out of order)` };
    if (e.prev_hash !== prev) return { ok: false, seq: e.seq, reason: `record #${e.seq} does not link to the record before it` };
    const actual = entryHash({ ...e, family_id: fam });
    if (actual !== e.hash) return { ok: false, seq: e.seq, reason: `record #${e.seq} was changed after it was written` };
    prev = e.hash;
    expectedSeq += 1;
  }
  return { ok: true, count: list.length, head: { seq: expectedSeq - 1, hash: prev } };
}

export function shortHash(hash) {
  return hash ? `${hash.slice(0, 8)}…${hash.slice(-8)}` : '';
}

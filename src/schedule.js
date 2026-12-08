// Custody schedules are repeating cycles of days. 'A' days are with the
// first parent, 'B' days with the second. Every common arrangement is just a
// different cycle string, starting on a Monday.

import { dayNumber, addDays, isYmd } from './util.js';

export const PRESETS = [
  { id: 'alternating-weeks', label: 'Alternating weeks (7-7)', cycle: 'AAAAAAABBBBBBB' },
  { id: '2-2-3', label: '2-2-3 rotation', cycle: 'AABBAAABBAABBB' },
  { id: '2-2-5-5', label: '2-2-5-5 rotation', cycle: 'AABBAAAAABBBBB' },
  { id: '3-4-4-3', label: '3-4-4-3 rotation', cycle: 'AAABBBBAAAABBB' },
  { id: 'every-other-weekend', label: 'Every other weekend (Fri–Sun)', cycle: 'AAAABBBAAAAAAA' },
];

export function presetById(id) {
  return PRESETS.find((p) => p.id === id);
}

export function presetForCycle(cycle) {
  return PRESETS.find((p) => p.cycle === cycle);
}

export function normalizeCycle(s) {
  const c = String(s ?? '').toUpperCase().replace(/[^AB]/g, '');
  return c.length >= 1 && c.length <= 56 ? c : null;
}

export function flipCycle(cycle) {
  return cycle.replace(/[AB]/g, (ch) => (ch === 'A' ? 'B' : 'A'));
}

export function validSchedule(cycle, start) {
  return Boolean(normalizeCycle(cycle)) && isYmd(start);
}

// Swaps are accepted proposals: { from, to, role } applied in the order they
// were accepted, so a later swap wins over an earlier one.
// Days before the schedule's first day have no scheduled parent: the app
// shouldn't claim to know arrangements from before the agreement.
export function roleOn(family, ymd, swaps = []) {
  let role = null;
  if (family.schedule_cycle && family.schedule_start && ymd >= family.schedule_start) {
    const cycle = family.schedule_cycle;
    const offset = dayNumber(ymd) - dayNumber(family.schedule_start);
    role = cycle[offset % cycle.length];
  }
  for (const s of swaps) {
    if (ymd >= s.from && ymd <= s.to) role = s.role;
  }
  return role;
}

// Next day after `fromYmd` (within `horizon` days) when the kids change homes.
export function nextHandoff(family, fromYmd, swaps, horizon = 60) {
  const today = roleOn(family, fromYmd, swaps);
  if (!today) return null;
  for (let i = 1; i <= horizon; i++) {
    const d = addDays(fromYmd, i);
    const r = roleOn(family, d, swaps);
    if (r && r !== today) return { date: d, role: r };
  }
  return null;
}

// Share of nights each role has over one full cycle, e.g. { A: 50, B: 50 }.
export function split(cycle) {
  const a = [...cycle].filter((c) => c === 'A').length;
  const pa = Math.round((a / cycle.length) * 100);
  return { A: pa, B: 100 - pa };
}

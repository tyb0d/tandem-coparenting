import { html, csrfField } from '../html.js';
import { tx } from '../db.js';
import { append } from '../ledger.js';
import { fmtDateTime, HttpError } from '../util.js';
import { notify } from '../notify.js';

const MAX_MESSAGE = 5000;
const PAGE_SIZE = 200;

// Mark every message from the other parent as read by the current user.
// Logged as one record entry per batch, so the record shows when messages were seen.
export function markRead(ctx) {
  return tx(ctx.db, () => {
    const unread = ctx.db.prepare(`
      SELECT m.id FROM messages m
      WHERE m.family_id = ? AND m.sender_id != ?
        AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.user_id = ?)
      ORDER BY m.id`).all(ctx.family.id, ctx.user.id, ctx.user.id);
    if (!unread.length) return 0;
    const now = new Date().toISOString();
    const ins = ctx.db.prepare('INSERT INTO message_reads (message_id, user_id, read_at) VALUES (?, ?, ?)');
    for (const m of unread) ins.run(m.id, ctx.user.id, now);
    append(ctx.db, ctx.family.id, 'messages.read', ctx.user.id, { messages: unread.map((m) => m.id) }, now);
    return unread.length;
  });
}

function loadMessages(ctx, { before, after } = {}) {
  const otherId = ctx.other?.id ?? -1;
  const rows = ctx.db.prepare(`
    SELECT m.id, m.sender_id, m.body, m.created_at, r.read_at AS other_read_at
    FROM messages m
    LEFT JOIN message_reads r ON r.message_id = m.id AND r.user_id = ?
    WHERE m.family_id = ? AND m.id > ? AND m.id < ?
    ORDER BY m.id DESC LIMIT ?`).all(otherId, ctx.family.id, after ?? 0, before ?? Number.MAX_SAFE_INTEGER, PAGE_SIZE);
  return rows.reverse();
}

function toJson(ctx, m) {
  const tz = ctx.family.timezone;
  return {
    id: m.id,
    mine: m.sender_id === ctx.user.id,
    sender: ctx.fullNameOf(m.sender_id),
    body: m.body,
    time: fmtDateTime(m.created_at, tz),
    seen: m.sender_id === ctx.user.id && m.other_read_at ? fmtDateTime(m.other_read_at, tz) : null,
  };
}

function bubble(ctx, m) {
  const j = toJson(ctx, m);
  return html`<li id="m${j.id}" class="msg ${j.mine ? 'mine' : 'theirs'}" data-id="${j.id}">
    <div class="meta"><strong>${j.mine ? 'You' : j.sender}</strong> · <time datetime="${m.created_at}">${j.time}</time></div>
    <div class="body">${j.body}</div>
    ${j.mine ? html`<div class="seen" data-seen-for="${j.id}">${j.seen ? `Seen ${j.seen}` : (ctx.other ? 'Not seen yet' : '')}</div>` : ''}
  </li>`;
}

export function register(r) {
  r.get('/messages', (ctx) => {
    // Only a real page view counts as reading, not a HEAD request from a link checker.
    if (ctx.req.method === 'GET') markRead(ctx);
    const before = Number(ctx.query.get('before')) || undefined;
    const list = loadMessages(ctx, { before });
    const hasOlder = list.length === PAGE_SIZE;
    ctx.render({
      title: 'Messages',
      active: 'messages',
      body: html`<section class="card thread-card">
        <h1>Messages${ctx.other ? html` <span class="muted small">with ${ctx.other.name}</span>` : ''}</h1>
        ${!ctx.other ? html`<p class="notice">${'The other parent hasn’t joined yet. '}<a href="/settings#invite">Send them the invite link.</a></p>` : ''}
        ${hasOlder ? html`<p><a href="/messages?before=${list[0].id}">Show older messages</a></p>` : ''}
        ${list.length ? '' : html`<p class="muted empty">No messages yet. Keep it brief, factual and about the kids.</p>`}
        <ol class="thread" id="thread" data-last-id="${list.length ? list[list.length - 1].id : 0}" ${before ? '' : 'data-live'}>
          ${list.map((m) => bubble(ctx, m))}
        </ol>
        <form method="post" action="/messages" class="compose" id="compose">
          ${csrfField(ctx)}
          <label for="body" class="sr-only">Message</label>
          <textarea id="body" name="body" rows="3" maxlength="${MAX_MESSAGE}" required placeholder="Write a message…"></textarea>
          <div class="compose-foot">
            <small class="muted">Messages can’t be edited or deleted once sent. They become part of your shared record.</small>
            <button class="primary">Send</button>
          </div>
        </form>
      </section>`,
    });
  });

  r.post('/messages', async (ctx) => {
    const body = (await ctx.form()).str('body', MAX_MESSAGE + 1);
    if (!body) return ctx.redirect('/messages');
    if (body.length > MAX_MESSAGE) throw new HttpError(400, `Messages can be up to ${MAX_MESSAGE} characters.`);
    const id = tx(ctx.db, () => {
      const now = new Date().toISOString();
      const { lastInsertRowid } = ctx.db.prepare('INSERT INTO messages (family_id, sender_id, body, created_at) VALUES (?, ?, ?, ?)')
        .run(ctx.family.id, ctx.user.id, body, now);
      append(ctx.db, ctx.family.id, 'message.sent', ctx.user.id, { message: Number(lastInsertRowid), body }, now);
      return Number(lastInsertRowid);
    });
    notify(ctx, ctx.other?.id, { subject: `New message from ${ctx.user.name}`, line: `${ctx.user.name} sent you a message.`, path: '/messages', kind: 'message' });
    ctx.redirect(`/messages#m${id}`);
  });

  // Live updates for an open messages page.
  r.get('/api/messages', (ctx) => {
    const after = Math.max(0, Number(ctx.query.get('after')) || 0);
    const list = loadMessages(ctx, { after });
    const seen = ctx.other ? ctx.db.prepare(`
      SELECT m.id, r.read_at FROM messages m JOIN message_reads r ON r.message_id = m.id AND r.user_id = ?
      WHERE m.family_id = ? AND m.sender_id = ? ORDER BY m.id DESC LIMIT 50`).all(ctx.other.id, ctx.family.id, ctx.user.id) : [];
    ctx.json({
      messages: list.map((m) => toJson(ctx, m)),
      seen: seen.map((s) => ({ id: s.id, text: `Seen ${fmtDateTime(s.read_at, ctx.family.timezone)}` })),
      unread: ctx.unreadCount(),
    });
  });

  r.post('/api/messages/read', (ctx) => {
    ctx.json({ marked: markRead(ctx) });
  });
}

// Small progressive enhancements. Every page works without this script.
(() => {
  const csrf = document.querySelector('meta[name="csrf"]')?.content;
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  // Default time zone from the browser.
  for (const input of $$('[data-default-timezone]')) {
    if (!input.value) input.value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }

  // Show the custom-pattern field only when "Custom" is picked.
  for (const select of $$('select[data-toggle-custom]')) {
    const field = select.closest('fieldset')?.querySelector('.custom-cycle');
    const sync = () => { if (field) field.toggleAttribute('data-hidden', select.value !== 'custom'); };
    select.addEventListener('change', sync);
    sync();
  }

  for (const btn of $$('[data-copy]')) {
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
      } catch { /* clipboard blocked; the field is still selectable */ }
    });
  }
  for (const input of $$('[data-select-on-focus]')) input.addEventListener('focus', () => input.select());
  for (const btn of $$('[data-action="print"]')) btn.addEventListener('click', () => window.print());

  // ---- Messages: live updates ----
  const thread = document.querySelector('#thread[data-live]');
  if (thread) {
    const scrollDown = () => thread.lastElementChild?.scrollIntoView({ block: 'end' });
    if (!location.hash) scrollDown();

    const compose = document.querySelector('#compose textarea');
    compose?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) compose.form.requestSubmit();
    });

    const render = (m) => {
      const li = document.createElement('li');
      li.id = `m${m.id}`;
      li.className = `msg ${m.mine ? 'mine' : 'theirs'}`;
      li.dataset.id = m.id;
      const meta = document.createElement('div');
      meta.className = 'meta';
      const who = document.createElement('strong');
      who.textContent = m.mine ? 'You' : m.sender;
      meta.append(who, ` · ${m.time}`);
      const body = document.createElement('div');
      body.className = 'body';
      body.textContent = m.body;
      li.append(meta, body);
      if (m.mine) {
        const seen = document.createElement('div');
        seen.className = 'seen';
        seen.dataset.seenFor = m.id;
        seen.textContent = m.seen ? `Seen ${m.seen}` : 'Not seen yet';
        li.append(seen);
      }
      return li;
    };

    // Messages from the other parent that arrived while this tab was hidden.
    // They count as read only once the parent actually comes back to the tab.
    let unreadShown = false;
    const markRead = async () => {
      if (!unreadShown || document.visibilityState !== 'visible') return;
      const res = await fetch('/api/messages/read', { method: 'POST', headers: { 'X-CSRF-Token': csrf } });
      if (res.ok) unreadShown = false;
    };

    const poll = async () => {
      try {
        const res = await fetch(`/api/messages?after=${thread.dataset.lastId}`, { headers: { Accept: 'application/json' } });
        if (!res.ok) return;
        const data = await res.json();
        for (const m of data.messages) {
          if (document.getElementById(`m${m.id}`)) continue;
          thread.append(render(m));
          thread.dataset.lastId = m.id;
          if (!m.mine) unreadShown = true;
        }
        for (const s of data.seen) {
          const el = thread.querySelector(`[data-seen-for="${s.id}"]`);
          if (el) el.textContent = s.text;
        }
        if (data.messages.length) {
          document.querySelector('.thread-card .empty')?.remove();
          scrollDown();
        }
        await markRead();
      } catch { /* offline; try again next tick */ }
    };
    setInterval(poll, 8000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') poll(); });
  }

  // ---- Record watch ----
  // Remember the last record fingerprint this browser saw. If the server's
  // history at that point ever changes, warn the parent.
  const key = document.querySelector('meta[name="record-key"]')?.content;
  const warning = document.getElementById('record-warning');
  if (key && warning && window.localStorage) {
    const storeKey = `tandem:record:${key}`;
    let seen = null;
    try { seen = JSON.parse(localStorage.getItem(storeKey) || 'null'); } catch { seen = null; }
    fetch(`/api/fingerprint${seen ? `?seq=${seen.seq}` : ''}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data) return;
        const changed = seen && (data.head.seq < seen.seq || !data.at || data.at.hash !== seen.hash);
        if (changed) {
          warning.textContent = `Warning: the shared record no longer matches what this browser saw before (entry #${seen.seq}). `
            + 'Past entries may have been changed. Download your record from the Records page and keep it safe.';
          warning.hidden = false;
          return; // keep the old fingerprint so the warning persists
        }
        localStorage.setItem(storeKey, JSON.stringify(data.head));
      })
      .catch(() => {});
  }
})();

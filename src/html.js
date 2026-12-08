// HTML templating with escaping by default. Wrap trusted markup in raw().

import { APP_NAME } from './util.js';
import { asset } from './assets.js';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export class Raw {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}

export const raw = (s) => new Raw(String(s));

function render(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(render).join('');
  return String(v).replace(/[&<>"']/g, (c) => ESC[c]);
}

export function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new Raw(out);
}

export function csrfField(ctx) {
  return html`<input type="hidden" name="_csrf" value="${ctx.csrf}">`;
}

const NAV = [
  ['home', '/', 'Home'],
  ['messages', '/messages', 'Messages'],
  ['calendar', '/calendar', 'Calendar'],
  ['expenses', '/expenses', 'Expenses'],
  ['records', '/records', 'Records'],
  ['settings', '/settings', 'Settings'],
];

function nav(ctx, active) {
  const unread = ctx.unreadCount?.() ?? 0;
  return html`<nav class="tabs" aria-label="Main">
    ${NAV.map(([id, href, label]) => html`<a href="${href}" class="${id === active ? 'active' : ''}" ${id === active ? raw('aria-current="page"') : ''}>${label}${
      id === 'messages' && unread > 0 ? html` <span class="badge" aria-label="${unread} unread">${unread}</span>` : ''
    }</a>`)}
  </nav>`;
}

export function page(ctx, { title, active, body, bare = false }) {
  const flash = ctx.takeFlash?.();
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${APP_NAME}</title>
<link rel="stylesheet" href="${asset('style.css')}">
<link rel="manifest" href="${asset('manifest.webmanifest')}">
<link rel="icon" href="${asset('icon.svg')}" type="image/svg+xml">
<meta name="theme-color" content="#2f6f6a">
${ctx.csrf ? html`<meta name="csrf" content="${ctx.csrf}">` : ''}
${ctx.family ? html`<meta name="record-key" content="${ctx.family.id}:${ctx.user.id}">` : ''}
<script src="${asset('app.js')}" defer></script>
</head>
<body class="${bare ? 'bare' : ''}">
${bare ? '' : html`<header class="top">
  <a class="brand" href="/"><img src="${asset('icon.svg')}" alt="" width="28" height="28"> ${APP_NAME}</a>
  ${ctx.user ? html`<form method="post" action="/logout" class="inline">${csrfField(ctx)}<button class="linklike">Log out</button></form>` : ''}
</header>
${ctx.family ? nav(ctx, active) : ''}`}
<main id="main">
<div id="record-warning" class="notice danger" hidden></div>
${flash ? html`<p class="notice ok" role="status">${flash}</p>` : ''}
${body}
</main>
${bare ? '' : html`<footer class="foot">${APP_NAME} is free and open source${ctx.sourceUrl ? html` · <a href="${ctx.sourceUrl}">Source code</a>` : ''} · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></footer>`}
</body>
</html>`;
}

export function errorPage(ctx, status, message) {
  return page(ctx, {
    title: status === 404 ? 'Not found' : 'Something went wrong',
    body: html`<section class="card"><h1>${status === 404 ? 'Page not found' : 'Something went wrong'}</h1><p>${message}</p><p><a href="/">Go home</a></p></section>`,
  });
}

// A small SMTP client for sending one plain-text email at a time (no dependencies).
// Port 465 uses TLS from the start. Other ports must upgrade with STARTTLS before
// any password is sent, unless tls is 'off' (only for a trusted relay on your own network).
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

const TIMEOUT_MS = 20000;

// "Tandem <alerts@example.com>" -> "alerts@example.com"
export function addressOf(s) {
  const m = /<([^<>]+)>\s*$/.exec(String(s));
  return (m ? m[1] : String(s)).trim();
}

// Header values come partly from parents (their names appear in subjects), so
// line breaks are removed and non-ASCII text is encoded as RFC 2047 words.
export function headerValue(s) {
  const flat = String(s).replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(flat)) return flat;
  return `=?UTF-8?B?${Buffer.from(flat, 'utf8').toString('base64')}?=`;
}

// "Name <addr>" with only the name encoded, so the address stays readable to servers.
function addressHeader(s) {
  const m = /^(.*?)\s*<([^<>]+)>\s*$/.exec(String(s).replace(/[\r\n]+/g, ' '));
  if (!m) return headerValue(s);
  return m[1] ? `${headerValue(m[1])} <${m[2]}>` : `<${m[2]}>`;
}

export function buildMessage({ from, to, subject, text, date = new Date() }) {
  const domain = addressOf(from).split('@')[1] || 'localhost';
  const body = Buffer.from(String(text).replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${addressHeader(from)}`,
    `To: ${addressHeader(to)}`,
    `Subject: ${headerValue(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}

// Reads SMTP replies ("250-first", "250 last") off a socket, one reply at a time.
function replyReader(socket) {
  let buf = '';
  let lines = [];
  const queue = [];
  const waiting = [];
  let failure = null;
  const deliver = (r) => (waiting.length ? waiting.shift().resolve(r) : queue.push(r));
  const onData = (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        deliver({ code: Number(line.slice(0, 3)), lines: lines.map((l) => l.slice(4)) });
        lines = [];
      }
    }
  };
  const onClose = () => onEnd();
  const onEnd = (err) => {
    failure = err ?? new Error('the SMTP server closed the connection');
    while (waiting.length) waiting.shift().reject(failure);
  };
  return {
    attach(s) {
      s.on('data', onData);
      s.on('error', onEnd);
      s.on('close', onClose);
    },
    detach(s) {
      s.off('data', onData);
      s.off('error', onEnd);
      s.off('close', onClose);
    },
    next() {
      if (queue.length) return Promise.resolve(queue.shift());
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
  };
}

function connect(opts) {
  return new Promise((resolve, reject) => {
    const s = opts.secure
      ? tls.connect({ host: opts.host, port: opts.port, servername: opts.host, ...opts.tlsOptions })
      : net.connect({ host: opts.host, port: opts.port });
    s.once(opts.secure ? 'secureConnect' : 'connect', () => resolve(s));
    s.once('error', reject);
  });
}

function upgrade(socket, opts) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ socket, servername: opts.host, ...opts.tlsOptions });
    s.once('secureConnect', () => resolve(s));
    s.once('error', reject);
  });
}

/**
 * Send one email. Options:
 *   host, port (default 587), user, password,
 *   tls: 'auto' (465 = TLS from the start, otherwise STARTTLS is required) or 'off' (plain, for a local relay)
 *   tlsOptions: extra options for node:tls (tests pass a CA here)
 */
export async function sendSmtp(options, { from, to, subject, text }) {
  const port = Number(options.port) || 587;
  const opts = { ...options, port, secure: options.tls !== 'off' && port === 465 };
  const rcpt = addressOf(to);
  const sender = addressOf(from);
  if (/[\r\n<>]/.test(rcpt + sender)) throw new Error('invalid email address');

  let socket = await connect(opts);
  const reader = replyReader(socket);
  reader.attach(socket);
  const timer = setTimeout(() => socket.destroy(new Error('the SMTP server took too long to answer')), opts.timeoutMs ?? TIMEOUT_MS);
  const expect = async (step, ok) => {
    const r = await reader.next();
    if (!ok.includes(r.code)) throw new Error(`SMTP ${step} failed: ${r.code} ${r.lines.join(' ').slice(0, 200)}`);
    return r;
  };
  const cmd = (line) => socket.write(`${line}\r\n`);
  const ehlo = async () => { cmd('EHLO tandem'); return (await expect('EHLO', [250])).lines.map((l) => l.toUpperCase()); };

  try {
    await expect('greeting', [220]);
    let ext = await ehlo();
    if (!opts.secure && opts.tls !== 'off') {
      if (!ext.some((l) => l.startsWith('STARTTLS'))) {
        throw new Error('the SMTP server doesn’t offer STARTTLS, so nothing was sent. Use port 465, or set SMTP_TLS=off only for a relay on your own network');
      }
      cmd('STARTTLS');
      await expect('STARTTLS', [220]);
      reader.detach(socket);
      socket = await upgrade(socket, opts);
      reader.attach(socket);
      ext = await ehlo();
    }
    if (opts.user) {
      const auth = ext.find((l) => l.startsWith('AUTH')) ?? '';
      if (/\bPLAIN\b/.test(auth) || !/\bLOGIN\b/.test(auth)) {
        cmd(`AUTH PLAIN ${Buffer.from(`\0${opts.user}\0${opts.password ?? ''}`).toString('base64')}`);
        await expect('login', [235]);
      } else {
        cmd('AUTH LOGIN');
        await expect('login', [334]);
        cmd(Buffer.from(opts.user).toString('base64'));
        await expect('login', [334]);
        cmd(Buffer.from(opts.password ?? '').toString('base64'));
        await expect('login', [235]);
      }
    }
    cmd(`MAIL FROM:<${sender}>`);
    await expect('MAIL FROM', [250]);
    cmd(`RCPT TO:<${rcpt}>`);
    await expect('RCPT TO', [250, 251]);
    cmd('DATA');
    await expect('DATA', [354]);
    // Dot-stuffing: a line starting with "." gets a second one.
    const data = buildMessage({ from, to, subject, text }).replace(/(^|\r\n)\./g, '$1..');
    socket.write(`${data}${data.endsWith('\r\n') ? '' : '\r\n'}.\r\n`);
    await expect('sending', [250]);
    cmd('QUIT');
    await reader.next().catch(() => {}); // the message is already accepted; a rude goodbye doesn't matter
  } finally {
    clearTimeout(timer);
    socket.end();
  }
}

// The built-in SMTP sender, against a small fake mail server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sendSmtp } from '../src/smtp.js';
import { createMailer } from '../src/mail.js';

// A throwaway self-signed certificate for the STARTTLS test, if openssl is installed.
function makeCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-smtp-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'),
      '-out', path.join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
    return { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) };
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const CERT = makeCert();

// Records what a client sends. `starttls` makes it offer and perform STARTTLS.
function fakeServer({ starttls = null } = {}) {
  const seen = { commands: [], auth: null, data: null, tls: false };
  const server = net.createServer((raw) => {
    let socket = raw;
    let buf = '';
    let inData = false;
    const send = (s) => socket.write(`${s}\r\n`);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      if (inData) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        seen.data = buf.slice(0, end + 2);
        buf = buf.slice(end + 5);
        inData = false;
        send('250 queued');
      }
      let i;
      while (!inData && (i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        seen.commands.push(line.split(' ')[0].toUpperCase());
        if (/^EHLO/i.test(line)) send(`250-fake\r\n250-AUTH PLAIN LOGIN\r\n${starttls && !seen.tls ? '250-STARTTLS\r\n' : ''}250 8BITMIME`);
        else if (/^STARTTLS/i.test(line)) {
          send('220 go ahead');
          socket.off('data', onData);
          socket = new tls.TLSSocket(raw, { isServer: true, key: starttls.key, cert: starttls.cert });
          socket.on('secure', () => { seen.tls = true; });
          socket.on('data', onData);
          socket.on('error', () => {});
        } else if (/^AUTH PLAIN /i.test(line)) { seen.auth = Buffer.from(line.slice(11), 'base64').toString(); send('235 ok'); }
        else if (/^(MAIL|RCPT)/i.test(line)) send('250 ok');
        else if (/^DATA/i.test(line)) { inData = true; send('354 go'); }
        else if (/^QUIT/i.test(line)) { send('221 bye'); socket.end(); }
        else send('500 what?');
      }
    };
    socket.on('data', onData);
    socket.on('error', () => {});
    send('220 fake ESMTP');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ seen, port: server.address().port, close: () => server.close() })));
}

const headers = (data) => Object.fromEntries(data.split('\r\n\r\n')[0].split('\r\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
const bodyOf = (data) => Buffer.from(data.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');

test('SMTP: logs in, sends one message, and names can’t inject headers', async () => {
  const srv = await fakeServer();
  try {
    await sendSmtp({ host: '127.0.0.1', port: srv.port, user: 'tandem@example.org', password: 'app password', tls: 'off' }, {
      from: 'Tandem <alerts@example.org>', to: 'parent@example.com',
      subject: 'New message from José\r\nBcc: attacker@evil.example', text: 'Line one\n.\nLine three',
    });
    assert.equal(srv.seen.auth, '\0tandem@example.org\0app password');
    assert.deepEqual(srv.seen.commands.filter((c) => c !== 'EHLO'), ['AUTH', 'MAIL', 'RCPT', 'DATA', 'QUIT']);
    const h = headers(srv.seen.data);
    assert.equal(h.From, 'Tandem <alerts@example.org>');
    assert.equal(h.To, 'parent@example.com');
    assert.ok(!('Bcc' in h), 'a line break in a name doesn’t start a new header');
    assert.match(h.Subject, /^=\?UTF-8\?B\?/);
    assert.equal(Buffer.from(h.Subject.slice(10, -2), 'base64').toString(), 'New message from José Bcc: attacker@evil.example');
    assert.equal(bodyOf(srv.seen.data), 'Line one\r\n.\r\nLine three');
  } finally {
    srv.close();
  }
});

test('SMTP: refuses to send a password when the server offers no encryption', async () => {
  const srv = await fakeServer();
  try {
    await assert.rejects(
      sendSmtp({ host: '127.0.0.1', port: srv.port, user: 'u', password: 'secret' }, { from: 'a@example.org', to: 'b@example.com', subject: 's', text: 't' }),
      /doesn’t offer STARTTLS/,
    );
    assert.equal(srv.seen.auth, null, 'no password was sent');
    assert.ok(!srv.seen.commands.includes('MAIL'), 'nothing was sent');
  } finally {
    srv.close();
  }
});

test('SMTP: upgrades with STARTTLS before logging in', { skip: CERT ? false : 'openssl not installed' }, async () => {
  const srv = await fakeServer({ starttls: CERT });
  try {
    await sendSmtp({ host: '127.0.0.1', port: srv.port, user: 'u', password: 'secret', tlsOptions: { ca: CERT.cert, servername: 'localhost' } },
      { from: 'a@example.org', to: 'b@example.com', subject: 'Hello', text: 'Over TLS' });
    assert.ok(srv.seen.tls, 'the connection was encrypted');
    assert.equal(srv.seen.commands.indexOf('STARTTLS') < srv.seen.commands.indexOf('AUTH'), true, 'TLS came before the password');
    assert.equal(bodyOf(srv.seen.data), 'Over TLS');
  } finally {
    srv.close();
  }
});

test('SMTP settings are checked at startup', () => {
  assert.throws(() => createMailer({ provider: 'smtp', from: 'a@example.org' }), /SMTP_HOST/);
  assert.throws(() => createMailer({ provider: 'smtp', from: 'a@example.org', smtp: { host: 'x', tls: 'maybe' } }), /SMTP_TLS/);
  assert.equal(createMailer({ provider: 'smtp', from: 'a@example.org', smtp: { host: 'x' } }).enabled, true);
});

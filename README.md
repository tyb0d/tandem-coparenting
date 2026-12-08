# Tandem

**A free, open-source co-parenting app.** One shared place for two parents: the custody calendar, the kids' expenses, and messages, with a record that neither parent can quietly change.

In 2026 the biggest free option, AppClose, started charging both parents for a subscription, and TalkingParents dropped its free tier. Co-parenting is already expensive. Tandem is a free website with no ads: sign up, invite the other parent, done. The code is open, so anyone can check how it handles your family’s data, or run their own copy.

<!-- Add the public address here once it’s live: **Use Tandem free at https://… ** -->

<p>
  <img src="docs/home.jpg" alt="Home screen showing who has the kids today and what needs attention" width="270">
  <img src="docs/calendar.jpg" alt="Custody calendar with a 2-2-3 rotation" width="270">
  <img src="docs/messages.jpg" alt="Message thread with read receipts" width="270">
</p>

## What it does

- **Custody calendar.** Pick a schedule (alternating weeks, 2-2-3, 2-2-5-5, 3-4-4-3, every other weekend, or your own pattern) and see whose day it is. Either parent can request a swap; the calendar changes only when the other parent accepts. Schedule changes work the same way.
- **Expenses.** Add a cost with a receipt photo and your share. The other parent approves or disputes it. A running balance shows who owes whom, and reimbursements are confirmed by the parent who received them.
- **Messages.** Messages can't be edited or deleted, and you can see when the other parent opened them. It keeps communication calm and factual.
- **Records you can check.** Every action goes into a tamper-evident record. Print a clean report for a lawyer or mediator, or download the whole record as a file anyone can check.
- **Email alerts.** Get an email when the other parent sends a message, adds an expense or asks to swap days. The email never includes the message itself, amounts or the kids’ names.
- **Works on phones.** Add it to your home screen. No app store needed.

## How the record works

Every action (each message, read receipt, expense, approval, swap request and schedule change) is written to an append-only log. Each entry carries a SHA-256 fingerprint that covers the entry *and the fingerprint before it*, so changing, removing or reordering any past entry changes every fingerprint after it.

That protects against more than the other parent:

| If someone… | What catches it |
|---|---|
| edits a past message in the database | The Records page check fails, and so does any report or export check |
| edits it *and* recomputes every fingerprint | Each parent's browser remembers the last fingerprint it saw and shows a warning ([screenshot](docs/tamper-warning.jpg)) |
| hands you an altered export file | `node scripts/verify-export.js file.json`, or upload it at `/verify` on any Tandem server |

What it can't do: prove what happened before a parent ever looked, or stop the server's operator from deleting everything. Save an export from time to time; it's your independent copy.

> Tandem isn't a law firm and doesn't give legal advice. Courts differ in what records they accept. Ask your attorney before relying on Tandem records in a legal matter.

## Run it on your computer

You need [Node.js](https://nodejs.org) 22.13 or newer. There are no dependencies to install.

```bash
git clone https://github.com/tyb0d/tandem-coparenting.git
cd tandem-coparenting
EMAIL_PROVIDER=console node server.js
```

Open http://localhost:3000, create an account, and open the invite link in a private window to be the other parent. `EMAIL_PROVIDER=console` prints emails (alerts, password resets) in the terminal instead of sending them.

## Host it for real families

[DEPLOY.md](DEPLOY.md) walks through putting Tandem online on Fly.io for about $5 a month, with a domain, email and continuous backups. The short version:

- **One server, one SQLite file.** Everything, receipts included, is in `DATA_DIR/tandem.db`.
- **Backups stream continuously.** The Docker image includes [Litestream](https://litestream.io), which copies every change to object storage (Fly Tigris, Cloudflare R2, S3) and restores automatically onto a fresh server. Daily snapshots are kept for 30 days.
- **HTTPS is required.** Your host or a reverse proxy provides it. Set `APP_URL` to the https address.
- **Read the privacy policy and terms** at `/privacy` and `/terms` (in [src/routes/legal.js](src/routes/legal.js)). They are plain-language drafts; have a lawyer review them before families rely on your server.

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `APP_URL` | none | Public address, like `https://tandem.example`. Required for email, because links in email only ever use this address. Also turns on secure cookies when it starts with https |
| `EMAIL_PROVIDER` | none | `resend`, `postmark`, or `console` (prints to the log). Without it, alerts and password reset are off |
| `EMAIL_API_KEY` | none | API key for the email provider. Keep it in your host’s secrets, not in a file |
| `EMAIL_FROM` | none | Sender, like `Tandem <alerts@tandem.example>`. Must be on a domain verified with the provider |
| `TRUST_PROXY` | off | Set to `1` behind a proxy (Fly.io, Caddy, nginx) so rate limits see each visitor’s address. Never set it when the app is reachable directly, or visitors could fake their address |
| `OPERATOR_NAME` | none | Who runs this server, shown in the privacy policy and terms |
| `CONTACT_EMAIL` | none | Where parents send privacy and account requests |
| `SOURCE_URL` | none | Link to your copy of the source code, shown in the footer |
| `PORT` | `3000` | Port to listen on (`8080` in the Docker image) |
| `HOST` | `127.0.0.1` | Address to bind. The Docker image uses `0.0.0.0` |
| `DATA_DIR` | `./data` | Where the database lives |
| `SECURE_COOKIES` | from `APP_URL` | Force secure cookies on (`1`) or off (`0`) |
| `BACKUP_URL` | none | Docker image only: where Litestream sends backups, like `s3://bucket/tandem.db?endpoint=…`. Credentials come from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` |

**Parent locked out and no email set up?** Run `DATA_DIR=./data node scripts/reset-password.js parent@example.com` on the server to print a temporary password.

## Development

```bash
npm test        # 33 tests: record integrity, schedules, email, password reset and full two-parent flows over HTTP
npm run dev     # restart on file changes
```

The code is small on purpose: plain Node, the built-in `node:sqlite`, server-rendered HTML, and a little JavaScript for live messages. Every page works without JavaScript.

```
src/ledger.js     the tamper-evident record
src/schedule.js   custody patterns and swaps
src/routes/       one file per area: messages, calendar, expenses, records…
public/           CSS and the small browser script
scripts/          offline record checker, password reset
deploy/           Litestream backup config and the container start script
```

## Roadmap

Ideas, roughly in order. Help is welcome.

- Push notifications on phones
- Spanish translation (and others)
- A way for parents to close their account from Settings (today it’s by email to the operator)
- Shared info: doctors, schools, sizes, allergies
- Holiday and vacation schedules that override the regular rotation
- Publishing daily record fingerprints to a public timestamp service, so even a parent who hasn't logged in recently is protected
- One account in more than one family (blended families)

## License

[AGPL-3.0-or-later](LICENSE). You can use, change and host Tandem for free. If you run a modified version for other people, you have to share your changes. That keeps it free for every family.

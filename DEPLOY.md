# Putting Tandem online

This guide hosts Tandem on [Fly.io](https://fly.io) with your own domain, email alerts and continuous backups. Budget about $3–5 a month plus a domain (about $12 a year).

> **Status:** the Docker image and these steps follow Fly's and Litestream's documentation, but haven't been run against a live account yet. If a step fails, the error message and `fly logs` usually say why.

## What you need

| Account | What it's for | Cost |
|---|---|---|
| [Fly.io](https://fly.io) | Runs the app and stores the database and backups | About $2–4 a month for one small machine, a 1 GB disk and backup storage |
| A domain registrar (Cloudflare, Namecheap, Porkbun…) | Your address, like `tandem-app.org` | About $12 a year |
| [Resend](https://resend.com) (or Postmark) | Sends alert and password-reset emails | Free up to 3,000 emails a month |

## 1. Install the Fly command-line tool and log in

```bash
brew install flyctl
```

```bash
fly auth login
```

## 2. Fill in `fly.toml`

Open `fly.toml` and change:

- `app`: a unique name, like `tandem-yourname`
- `APP_URL`: your https address, like `https://tandem-app.org`
- `EMAIL_FROM`: like `Tandem <alerts@tandem-app.org>`
- `OPERATOR_NAME` and `CONTACT_EMAIL`: who runs the site and where parents can reach you. These appear in the privacy policy and terms
- `SOURCE_URL`: the link to your public GitHub repository
- `primary_region`: the [region](https://fly.io/docs/reference/regions/) closest to your users (`ord` is Chicago)

## 3. Create the app, its disk and its backup bucket

```bash
fly apps create tandem-yourname
```

```bash
fly volumes create tandem_data --size 1 --region ord
```

```bash
fly storage create
```

`fly storage create` makes a private storage bucket and gives the app its keys. The start script spots them and turns on backups by itself.

## 4. Set up email

1. In Resend, add your domain and create the DNS records it shows you at your registrar. Wait until Resend says the domain is verified.
2. Create an API key in Resend, then store it as a secret. Type this yourself so the key never ends up in a file:

```bash
fly secrets set EMAIL_API_KEY=your-key-here
```

## 5. Deploy

```bash
fly deploy --ha=false
```

`--ha=false` keeps it to a single machine. That matters: the database is a file on one disk, and a second machine would get an empty disk of its own.

## 6. Point your domain at it

```bash
fly ips allocate-v4 --shared
```

```bash
fly certs add tandem-app.org
```

Add the DNS records `fly certs add` prints at your registrar. The certificate is issued a few minutes after the records appear.

## 7. Check it works

- Open `https://your-domain/healthz`. It should say `ok`.
- Sign up, and invite yourself as the other parent from a private window with a second email address.
- Use "Forgot your password?" and make sure the email arrives (check spam).
- Run `fly logs` and look for `WARNING: no BACKUP_URL`. If you see it, backups are off; rerun step 3.

## Backups and restoring

Litestream streams every change to the bucket within a second or so, and keeps a daily snapshot for 30 days.

- **The server or disk dies:** create a new volume and deploy again. On startup, the empty disk is restored from the backup automatically.
- **You need an older state** (say, after a bad bug): restore to a point in time with `litestream restore -timestamp`. See the [Litestream docs](https://litestream.io/reference/restore/).
- **Test a restore now and then.** A backup you've never restored isn't a backup yet.
- **Rolling back shows a warning, on purpose.** Each parent's browser remembers the last record fingerprint it saw. If you restore to an earlier point, entries they already saw disappear, and Tandem warns them the record changed. That's the tamper check doing its job. Tell affected families what happened and why, before they notice.

## Updating

Pull the latest code and run `fly deploy --ha=false` again. Database changes apply automatically when the app starts. Expect a few seconds of downtime while the machine restarts.

## Before you invite real families

- **Have a lawyer read the privacy policy and terms** (`/privacy`, `/terms`, in `src/routes/legal.js`). They're plain-language drafts.
- **Decide how you'll answer subpoenas.** Co-parenting records get requested in custody cases. The privacy policy says you only release data when legally required and tell parents first where allowed. Know who you'd call.
- **Keep the database private.** Only open it to fix a problem a parent asks about. Families are trusting you with their hardest conversations.

# Lookout

One AI agent for all my apps. It answers each app's users, watches the apps, sorts my inbox, and messages my phone when something needs me.

I'm a student who runs several small products alone: a portfolio, SecureGate (access control) and a WiFi billing system. Checking each one, plus an inbox, doesn't scale. Lookout does it for me and only interrupts me when it matters.

## What it does

| Part | How it works |
|---|---|
| **Chat on every app** | One `<script>` tag adds a chat widget. Claude answers from that app's notes, edited in the dashboard. It has two tools: `get_app_status` (read-only) and `escalate_to_owner`, which hands the chat to me with a priority (critical, high, normal, low) and topic. A visitor who may be at risk is always marked critical, by a word check that does not depend on the model, and that alert rings through mutes and quiet hours. I reply from Support chats (or `/reply` on Telegram): the reply appears in the visitor's chat window, and is emailed when they left an email. It can't change anything. |
| **Monitoring** | HTTP checks, response time, TLS expiry, error events the apps POST to the hub, heartbeats from cron jobs, and the server's own disk, memory and load. Plain rules decide when something is wrong: two failures in a row, three slow responses, N errors in 5 minutes. Claude then writes the alert: likely cause, user impact and what to check first. If the model is down, a rule-based alert is still sent. |
| **Inbox triage** | Reads a cPanel mailbox over IMAP in read-only mode. Claude decides which app an email is about, how urgent it is, and whether it's phishing, then drafts a reply (never sent). Urgent mail is alerted right away; the rest goes into the daily digest. |
| **Telegram bot** | Alerts with buttons, plus `/status`, `/incidents`, `/emails`, `/digest`, `/reply <chat id> <message>`, `/done <chat id>`, `/mute <app> <min>`. Only my chat id is obeyed. |
| **Dashboard** | Overview, incidents, triaged mail, chats, and a drawer that mirrors the bot. **Apps & keys** registers new apps and holds their keys, install snippets and settings. **Users** invites people by email as admins or viewers; **Settings** edits the hub's short description, shown on the sign-in page. In demo mode the overview is public and has buttons to break the demo shop and send fictional emails. |
| **App registry** | Register any future project in a minute, like an analytics service: it gets a public key for the widget and a secret key for events. Per app: chat on/off, monitoring on/off, error alerts, thresholds, quiet hours, email domains and keywords for routing, allowed widget sites, a daily chat budget. |

## Design decisions

- **Rules detect, the model explains.** Detection must be predictable and must work without the model, so "is it down?" is code. The model writes the explanation and next steps, which is where language helps.
- **One alert per problem.** A second symptom of the same app (checkout failing plus an error spike) is added to the open incident instead of creating a new one. Reminders come every 2 hours. Recovery is announced only if I was alerted.
- **Everything other people write is data.** Emails, chat messages and log lines are wrapped as untrusted, screened for injection phrasing, and given to a model whose only actions are read-only or "tell the owner". Suspicious emails get no draft reply.
- **Nothing is sent on my behalf.** Replies are drafts. The mailbox is opened read-only.

## Run it

```bash
npm install
cp .env.example .env     # add ANTHROPIC_API_KEY (Telegram and IMAP are optional)
npm start                # http://localhost:8788  · demo shop at /demo-shop/
```

Telegram can be connected from Settings in the dashboard (paste the token from @BotFather, then press Start on the link it shows), or with `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_CHAT_ID` in `.env`, which win. Without Telegram, alerts appear in the dashboard's phone panel and in the console. Without a model key, alerts are rule-based and the chat says it's offline.

### Accounts

People sign in with an email and a password. There is no public sign-up: an admin invites someone from **Users**, they get an email with a link to choose their password (valid 7 days), and **Forgot password?** on the sign-in page emails a reset link (valid 1 hour, used once). Admins can resend invites, send reset links, change roles, turn accounts off or remove them.

| Role | Can |
| --- | --- |
| Owner | Everything. Only the owner changes the owner account, on **Account**. |
| Admin | Everything else: apps, keys, users, settings. |
| Viewer | See the dashboard, incidents, inbox and chats. No keys, no changes. |

The first account: set `OWNER_EMAIL` and `DASHBOARD_PASSWORD` and start the hub, or leave `OWNER_EMAIL` out and sign in once with your email and `DASHBOARD_PASSWORD`. After that `DASHBOARD_PASSWORD` is not used; change your password on **Account**. Mail goes out over SMTP through the same cPanel mailbox (`SMTP_*`, defaulting to `IMAP_*`); without it, invite and reset links are shown to the admin and written to the log. Accounts, one-time links and sessions live in `data/accounts.json`, stored as hashes only.

Existing apps from `config/apps.json` are imported on first run; after that the registry lives in `data/apps.json`.

### Add a new app

1. **Apps & keys → Register an app.** Give a name, the website URL and an optional health path.
2. Copy the **secret key** that is shown once. Lookout stores only its SHA-256 fingerprint; if it is lost, rotate it.
3. Add the chat widget with the **public key**. It works only on the app's own domain and any sites you allow:

```html
<script src="https://YOUR-HUB/widget.js" data-key="lk_pub_…" data-title="SecureGate help" async></script>
```

4. Report errors from the app's server with the secret key. The app page has ready snippets for PHP, Laravel, Node, Python and Flutter; underneath it is one HTTP call:

```bash
curl -X POST https://YOUR-HUB/api/events \
  -H "x-lookout-key: $LOOKOUT_SECRET_KEY" -H "content-type: application/json" \
  -d '{"level":"error","message":"M-Pesa callback failed: 500","context":"POST /callback"}'
```

5. Optional: write the assistant's notes (FAQ, prices, contacts, a runbook for incidents) and add **heartbeats** for cron jobs. Each job pings `https://YOUR-HUB/api/hb/<id>` when it finishes; a late ping raises an alert.

**Why only the hub has a model key.** Apps never call Claude. They send events and chat messages to the hub with their Lookout keys, and the hub calls Claude with the single `ANTHROPIC_API_KEY`. A leaked app key can be rotated without touching the others, and it can never spend on the model beyond that app's daily chat budget.

## Deploying (cPanel)

Every push to `main` runs the tests, bundles the hub (`npm run bundle`: `app.cjs` with all its
packages, plus `public/`, `knowledge/`, `config/`) and publishes it to the `deploy` branch. The
server pulls that branch every few minutes with
[pull-deploy](https://github.com/Raphtildai/deploy-workflows#pull-deploy-the-host-cannot-be-reached-from-github)
into the Node.js app's root and restarts it. The server needs no `npm install`.

Keys and passwords live only in the app root's `.env` on the server, and registered apps and
state in its `data/`; an update never touches either.

## Tests and evals

- `npm test`: registry keys and settings, heartbeats, quiet hours, monitor rules, de-duplication, recovery, muting, owner commands, injection screening, email alert rules. No network or model.
- `npm run eval`: the real model on 8 chat cases, 5 emails and 1 incident. Covers answering from notes, not inventing policies, handoffs, never asking for a PIN, refusing to approve gate passes, prompt injection via chat, email and log lines, and phishing detection. Writes `eval/results.md`.

## Limits

- Detection is threshold-based. It won't catch a slow drift or a broken page that still returns 200 (add a content check for that).
- The chat knows only what's in the notes. Unknown facts are marked `TODO(owner)`, and it says it doesn't know.
- The injection screen is a heuristic. The real protection is that the model has no tool that can do harm.
- State is a JSON file, which is fine for one person's apps but not built for scale.

## Stack

TypeScript · Node 20 · Express · `@anthropic-ai/sdk` (`claude-opus-5-5`, structured outputs with Zod, tool use, prompt caching, server-side refusal fallback) · imapflow + mailparser · Telegram Bot API · Vitest. The dashboard and widget are plain HTML, CSS and JavaScript modules with no build step.

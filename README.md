# Lookout

One AI agent for all my apps. It answers each app's users, watches the apps, sorts my inbox, and messages my phone when something needs me.

I'm a student who runs several small products alone: a portfolio, SecureGate (access control) and a WiFi billing system. Checking each one, plus an inbox, doesn't scale. Lookout does it for me and only interrupts me when it matters.

## What it does

| Part | How it works |
|---|---|
| **Chat on every app** | One `<script>` tag adds a chat widget. Claude answers from that app's notes (`knowledge/*.md`). It has two tools: `get_app_status` (read-only) and `escalate_to_owner`, which sends me a summary on Telegram. It can't change anything. |
| **Monitoring** | HTTP checks, response time, TLS expiry, and error events the apps POST to the hub. Plain rules decide when something is wrong: two failures in a row, three slow responses, N errors in 5 minutes. Claude then writes the alert: likely cause, user impact and what to check first. If the model is down, a rule-based alert is still sent. |
| **Inbox triage** | Reads a cPanel mailbox over IMAP in read-only mode. Claude decides which app an email is about, how urgent it is, and whether it's phishing, then drafts a reply (never sent). Urgent mail is alerted right away; the rest goes into the daily digest. |
| **Telegram bot** | Alerts with buttons, plus `/status`, `/incidents`, `/emails`, `/digest`, `/mute <app> <min>`. Only my chat id is obeyed. |
| **Dashboard** | Status, incidents, triaged mail, chats, and a phone panel that mirrors the bot. In demo mode it also has buttons to break the demo shop and to send fictional emails. |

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

Without Telegram, alerts appear in the dashboard's phone panel and in the console. Without a model key, alerts are rule-based and the chat says it's offline.

**Add the chat to an app:**

```html
<script src="https://YOUR-HUB/widget.js" data-app="securegate" data-title="SecureGate help" async></script>
```

**Send errors from an app** (any language, one HTTP call):

```bash
curl -X POST https://YOUR-HUB/api/events/wifi \
  -H "x-lookout-token: $LOOKOUT_TOKEN_WIFI" -H "content-type: application/json" \
  -d '{"level":"error","message":"M-Pesa callback failed: 500","context":"POST /callback"}'
```

Apps, checks and thresholds live in `config/apps.json`.

## Tests and evals

- `npm test`: monitor rules, de-duplication, recovery, muting, owner commands, injection screening, email alert rules. No network or model.
- `npm run eval`: the real model on 8 chat cases, 5 emails and 1 incident. Covers answering from notes, not inventing policies, handoffs, never asking for a PIN, refusing to approve gate passes, prompt injection via chat, email and log lines, and phishing detection. Writes `eval/results.md`.

## Limits

- Detection is threshold-based. It won't catch a slow drift or a broken page that still returns 200 (add a content check for that).
- The chat knows only what's in the notes. Unknown facts are marked `TODO(owner)`, and it says it doesn't know.
- The injection screen is a heuristic. The real protection is that the model has no tool that can do harm.
- State is a JSON file, which is fine for one person's apps but not built for scale.

## Stack

TypeScript · Node 20 · Express · `@anthropic-ai/sdk` (`claude-opus-5-5`, structured outputs with Zod, tool use, prompt caching, server-side refusal fallback) · imapflow + mailparser · Telegram Bot API · Vitest. The dashboard and widget are plain HTML and JavaScript with no build step.

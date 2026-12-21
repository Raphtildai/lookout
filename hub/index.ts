import "./early.js";
import express, { type NextFunction, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import * as acc from "./accounts.js";
import { adminOnly, bootstrapOwner, currentUser, forgot, inviteMail, isAdmin, login, logout, peekLink, redeemLink, resetMail, session, signedIn, viewer } from "./auth.js";
import { mailReady, sendMail } from "./mailer.js";
import { chat, closeHandoff, upgradeHandoffs, findConversation, ownerRepliesSince, ownerReply } from "./chat.js";
import { digestText, handleCommand, statusText } from "./commands.js";
import { env } from "./config.js";
import { chaos, demoShop, setChaos, type Chaos } from "./demo-shop.js";
import { DEMO_EMAILS, processEmail, startEmail } from "./email.js";
import { resolve } from "./incidents.js";
import { aiStatus, claudeReady, freeReady, hasKey } from "./llm.js";
import { refreshSite, sitePages, siteStatus } from "./site.js";
import { checkApp, startMonitor } from "./monitor.js";
import * as reg from "./registry.js";
import { save, state, type AppEvent } from "./store.js";
import { connectTelegram, disconnectTelegram, newPairing, notify, startBot, telegramReady, telegramStatus, testTelegram } from "./telegram.js";
import { claimSingleInstance } from "./singleton.js";
import { checkIdentity, type Identity } from "./identity.js";

reg.loadRegistry();
acc.loadAccounts();
upgradeHandoffs();

const app = express();
// Only the local reverse proxy (cPanel/Passenger) may set X-Forwarded-For; otherwise anyone could fake their IP and dodge the rate limits.
app.set("trust proxy", "loopback");
app.use(express.json({ limit: "128kb" }));

const wrap = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
  }
};

// --- Demo shop (a breakable app on the same server) -----------------------------
app.get(["/demo-shop", "/demo-shop/"], (_req, res) => {
  const shop = reg.appById("demo-shop");
  const html = fs.readFileSync(path.resolve("public/demo-shop/index.html"), "utf8").replace("{{PUBLIC_KEY}}", shop?.publicKey ?? "");
  res.type("html").send(html);
});
app.use("/demo-shop", demoShop);

// --- From apps: error events and heartbeats -----------------------------------
function recordEvent(appId: string, b: any) {
  const ev: AppEvent = {
    at: Date.now(),
    level: ["error", "warning", "info"].includes(b?.level) ? b.level : "error",
    message: String(b?.message ?? "").slice(0, 500),
    context: b?.context ? String(b.context).slice(0, 500) : undefined,
  };
  (state.events[appId] ??= []).push(ev);
  save();
}

app.post("/api/events", (req, res) => {
  const a = reg.appBySecret(String(req.get("x-lookout-key") ?? ""));
  if (!a) return res.status(401).json({ error: "Unknown or rotated secret key" });
  recordEvent(a.id, req.body);
  res.json({ ok: true });
});

// --- The app's own back office (secret key, server to server) ---------------------
// Lets an app's admin, through its own server, see what visitors asked the chat and
// who was handed over, and make the assistant re-read the website after publishing.
const appFromSecret = (req: Request) => reg.appBySecret(String(req.get("x-lookout-key") ?? ""));

app.get("/api/app/conversations", (req, res) => {
  const a = appFromSecret(req);
  if (!a) return res.status(401).json({ error: "Unknown or rotated secret key" });
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const since = Date.now() - days * 86_400_000;
  const conversations = state.conversations
    .filter((c) => c.appId === a.id && (c.turns.at(-1)?.at ?? c.startedAt) >= since)
    .sort((x, y) => (y.turns.at(-1)?.at ?? y.startedAt) - (x.turns.at(-1)?.at ?? x.startedAt))
    .slice(0, 500)
    .map((c) => ({ id: c.id, startedAt: c.startedAt, escalated: c.escalated, handoff: c.handoff ?? null, turns: c.turns }));
  res.json({ app: { id: a.id, name: a.name }, site: siteStatus(a), conversations });
});

app.post("/api/app/site/refresh", async (req, res) => {
  const a = appFromSecret(req);
  if (!a) return res.status(401).json({ error: "Unknown or rotated secret key" });
  res.json({ site: await refreshSite(a) });
});

const heartbeat = (req: Request, res: Response) => {
  const hit = reg.beat(String(req.params.id));
  if (!hit) return res.status(404).json({ error: "Unknown heartbeat" });
  resolve(hit.app.id, "heartbeat").catch(() => {});
  res.json({ ok: true });
};
app.get("/api/hb/:id", heartbeat);
app.post("/api/hb/:id", heartbeat);

// --- Chat widget -----------------------------------------------------------------
const chatHits = new Map<string, number[]>();
function chatAllowed(ip: string) {
  const now = Date.now();
  const recent = (chatHits.get(ip) ?? []).filter((t) => now - t < 3600_000);
  if (recent.length >= env.chatLimitPerHour) return false;
  recent.push(now);
  chatHits.set(ip, recent);
  return true;
}

const originOf = (u: string) => {
  try {
    return new URL(u.replace("{{BASE_URL}}", env.baseUrl)).origin;
  } catch {
    return null;
  }
};
const isLocal = (o: string) => /^http:\/\/localhost(:\d+)?$/.test(o);

function chatCors(req: Request, res: Response, next: NextFunction) {
  const origin = req.get("origin");
  if (origin) {
    // The key is in the body, so CORS can't know the app yet: allow any registered app's origin.
    const allowed = new Set([env.baseUrl, ...reg.listApps().flatMap((a) => [originOf(a.url), ...a.settings.allowedOrigins])].filter(Boolean));
    if (allowed.has(origin) || isLocal(origin))
      res.set({ "access-control-allow-origin": origin, "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST", vary: "origin" });
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
}

/** The widget's app, if the key is known and the page is on one of its sites; otherwise sends the error. */
function widgetApp(req: Request, res: Response) {
  const key = req.body?.key;
  const a = typeof key === "string" ? reg.appByPublicKey(key) : undefined;
  if (!a) return void res.status(404).json({ error: "Unknown widget key" });
  const origin = req.get("origin");
  const mine = [env.baseUrl, originOf(a.url), ...a.settings.allowedOrigins];
  if (origin && !mine.includes(origin) && !isLocal(origin)) return void res.status(403).json({ error: "This widget key is not allowed on this site" });
  return a;
}

/** Checks the visitor's sign-in token and notes the outcome for the app's page in the dashboard. */
function visitor(a: reg.AppConfig, token: unknown): Identity | null {
  const r = checkIdentity(a, token);
  const log = (state.identity[a.id] ??= {});
  const now = Date.now();
  if (r.user) log.okAt = now;
  else if (r.reason === "missing") log.noneAt = now;
  else {
    log.failAt = now;
    log.failReason = r.reason;
    console.warn(`chat: ${a.name} sent a sign-in token the hub refused: ${r.reason}`);
  }
  return r.user;
}

const validId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{8,64}$/.test(id);

app.options("/api/chat", chatCors);
app.post("/api/chat", chatCors, async (req, res) => {
  const { conversationId, message, user } = req.body ?? {};
  const a = widgetApp(req, res);
  if (!a) return;
  if (!validId(conversationId) || typeof message !== "string" || !message.trim())
    return res.status(400).json({ error: "conversationId and message are required" });
  if (!chatAllowed(req.ip ?? "?")) return res.status(429).json({ error: "Too many messages. Please try again later." });
  try {
    // A missing, forged or expired token just means a signed-out visitor: the chat still works.
    res.json(await chat(a.id, conversationId, message, visitor(a, user)));
  } catch (e) {
    console.error("chat:", e instanceof Error ? e.message : e);
    res.status(500).json({ error: "The assistant is unavailable. Please try again." });
  }
});

// The widget asks for replies from the team. It sends the chats it handed over from this browser;
// for a signed-in visitor the hub also finds their handed-over chats from any device, so a reply
// reaches them after a new chat, another day or on their phone.
const pollHits = new Map<string, number[]>();
app.options("/api/chat/replies", chatCors);
app.post("/api/chat/replies", chatCors, (req, res) => {
  const { conversationId, conversationIds, user } = req.body ?? {};
  const a = widgetApp(req, res);
  if (!a) return;
  const ids = [conversationId, ...(Array.isArray(conversationIds) ? conversationIds.slice(0, 20) : [])].filter(validId);
  const now = Date.now();
  const ip = req.ip ?? "?";
  const recent = (pollHits.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= 30) return res.status(429).json({ error: "Too many requests" });
  recent.push(now);
  pollHits.set(ip, recent);
  const who = checkIdentity(a, user).user;
  const since = now - 30 * 86400_000;
  const convs = state.conversations.filter(
    (c) =>
      c.appId === a.id &&
      c.escalated &&
      (c.turns.at(-1)?.at ?? c.startedAt) > since &&
      // A signed-in visitor's chat is readable only with their token; a signed-out one with its id.
      (c.user ? who?.id === c.user.id : ids.includes(c.id)),
  );
  const replies = convs.flatMap((c) => ownerRepliesSince(c, since).map((r) => ({ ...r, conversationId: c.id, startedAt: c.startedAt })));
  res.json({ replies: replies.sort((x, y) => x.at - y.at).slice(-20) });
});

// --- Sign-in, accounts and hub settings ------------------------------------------
app.post("/api/login", login);
app.post("/api/logout", logout);
app.get("/api/session", session);
app.post("/api/password/forgot", forgot);
app.get("/api/password/link", peekLink);
app.post("/api/password/set", redeemLink);

const me = (res: Response) => res.locals.user as acc.User;
const sessionToken = (req: Request) => (req.get("cookie") ?? "").match(/(?:^|;\s*)lookout_session=([\w-]+)/)?.[1] ?? null;

app.patch("/api/account", signedIn, wrap((req, res) => res.json({ user: acc.publicUser(acc.updateOwnAccount(me(res), req.body ?? {})) })));
app.post("/api/account/password", signedIn, wrap(async (req, res) => {
  await acc.changeOwnPassword(me(res), req.body?.current, req.body?.password, sessionToken(req));
  res.json({ ok: true });
}));

/** Emails a one-time link; when mail is not set up (or fails) the admin gets the link to pass on. */
async function sendLink(u: acc.User, kind: "invite" | "reset", by: acc.User) {
  const link = acc.linkFor(kind, acc.issueToken(u.id, kind));
  const sent = kind === "invite" ? await inviteMail(u, link, by) : await resetMail(u, link);
  return { sent, link: sent ? null : link };
}

app.get("/api/users", adminOnly, (_req, res) => res.json({ users: acc.listUsers().map(acc.publicUser), mail: mailReady() }));
app.post("/api/users", adminOnly, wrap(async (req, res) => {
  const u = acc.createUser({ email: req.body?.email, name: req.body?.name, role: req.body?.role ?? "viewer" }, me(res).id);
  const link = await sendLink(u, "invite", me(res));
  res.json({ user: acc.publicUser(u), ...link });
}));
app.patch("/api/users/:id", adminOnly, wrap((req, res) => res.json({ user: acc.publicUser(acc.updateUser(me(res), String(req.params.id), req.body ?? {})) })));
app.delete("/api/users/:id", adminOnly, wrap((req, res) => {
  acc.deleteUser(me(res), String(req.params.id));
  res.json({ ok: true });
}));
app.post("/api/users/:id/link", adminOnly, wrap(async (req, res) => {
  const u = acc.assertCanManage(me(res), String(req.params.id));
  if (u.disabled) throw new Error("Turn the account back on first.");
  res.json(await sendLink(u, u.hash ? "reset" : "invite", me(res)));
}));

app.patch("/api/settings", adminOnly, wrap((req, res) => res.json({ hub: acc.updateHubSettings(req.body ?? {}) })));
app.post("/api/settings/test-mail", adminOnly, wrap(async (_req, res) => {
  const u = me(res);
  const sent = await sendMail({ to: u.email, subject: "Lookout test email", lines: [`Hi ${u.name},`, "Lookout can send email: invites and password resets will reach people."] });
  if (!sent) throw new Error(mailReady() ? "The mail server refused the message. Check SMTP_* in .env and the hub's log." : "Outgoing mail is not set up. Add SMTP_* (or IMAP_*) to .env.");
  res.json({ ok: true, to: u.email });
}));

// Telegram from the dashboard: paste the bot token, then press Start on the one-time link.
app.get("/api/settings/telegram", adminOnly, (_req, res) => res.json(telegramStatus()));
app.post("/api/settings/telegram", adminOnly, wrap(async (req, res) => res.json(await connectTelegram(req.body?.token))));
app.post("/api/settings/telegram/pair", adminOnly, wrap((_req, res) => res.json(newPairing())));
app.post("/api/settings/telegram/test", adminOnly, wrap(async (_req, res) => {
  await testTelegram();
  res.json({ ok: true });
}));
app.delete("/api/settings/telegram", adminOnly, wrap((_req, res) => {
  disconnectTelegram();
  res.json(telegramStatus());
}));

// --- Dashboard data -------------------------------------------------------------
app.get("/api/overview", viewer, (req, res) => {
  const now = Date.now();
  const user = currentUser(req);
  res.json({
    admin: acc.isManager(user),
    role: user?.role ?? null,
    hub: acc.hubSettings(),
    demoMode: env.demoMode,
    baseUrl: env.baseUrl,
    model: env.model,
    modelReady: hasKey(),
    ai: aiStatus(),
    telegram: telegramReady(),
    email: env.demoMode ? "demo" : env.imap.host ? "imap" : "off",
    chaos,
    apps: reg.listApps().map((a) => ({
      id: a.id,
      type: a.type,
      name: a.name,
      description: a.description,
      url: a.url.replace("{{BASE_URL}}", env.baseUrl),
      intervalSec: a.intervalSec,
      monitored: a.settings.monitor && (a.type === "server" || ((a.url.startsWith("{{BASE_URL}}") || env.monitorExternal) && a.checks.length > 0)),
      checks: (state.checks[a.id] ?? []).slice(-120),
      heartbeats: a.heartbeats.map(({ name, everyMin, lastAt }) => ({ name, everyMin, lastAt })),
      errors5m: (state.events[a.id] ?? []).filter((e) => e.level === "error" && now - e.at < 300_000).length,
      muted: (state.mutes[a.id] ?? 0) > now,
      quiet: reg.inQuietHours(a),
      chat: a.settings.chat,
      identity: a.settings.chat ? (state.identity[a.id] ?? {}) : null,
    })),
    incidents: state.incidents.slice(-40).reverse(),
    alerts: state.alerts.slice(-40).reverse(),
    emails: state.emails.slice(-30).reverse(),
    // Every chat handed over in the last 30 days, then the latest others.
    conversations: (() => {
      const recent = state.conversations.slice(-30);
      const handed = state.conversations.filter((c) => c.escalated && !recent.includes(c) && (c.turns.at(-1)?.at ?? c.startedAt) > now - 30 * 86400_000);
      return [...handed, ...recent].reverse();
    })(),
    mail: mailReady(),
    demoEmails: env.demoMode ? DEMO_EMAILS.map((e) => e.label) : [],
    status: statusText(now),
  });
});

app.post("/api/command", viewer, async (req, res) => {
  const command = String(req.body?.command ?? "");
  if (/^\/((un)?mute|reply|done)\b/.test(command) && !isAdmin(req)) return res.json({ reply: "Only admins can do that." });
  res.json({ reply: await handleCommand(command, Date.now(), currentUser(req)?.name) });
});

// --- Replying to a visitor (admins) -------------------------------------------------
app.post("/api/conversations/:id/reply", adminOnly, wrap(async (req, res) => {
  const conv = findConversation(String(req.params.id));
  if (!conv) return res.status(404).json({ error: "Conversation not found" });
  const u = me(res);
  res.json({ ...(await ownerReply(conv, String(req.body?.text ?? ""), u.name || u.email, { email: Boolean(req.body?.email) })), mail: mailReady() });
}));
app.post("/api/conversations/:id/done", adminOnly, wrap((req, res) => {
  const conv = findConversation(String(req.params.id));
  if (!conv) return res.status(404).json({ error: "Conversation not found" });
  closeHandoff(conv);
  res.json({ ok: true });
}));

// --- App registry (owner only) ----------------------------------------------------
app.get("/api/apps", adminOnly, (_req, res) => res.json({ baseUrl: env.baseUrl, apps: reg.listApps().map(reg.publicView) }));
app.post("/api/apps", adminOnly, wrap((req, res) => {
  const { app: a, secret } = reg.createApp(req.body ?? {});
  res.json({ app: reg.publicView(a), secret });
}));
app.patch("/api/apps/:id", adminOnly, wrap((req, res) => res.json({ app: reg.publicView(reg.updateApp(String(req.params.id), req.body ?? {})) })));
app.post("/api/apps/:id/rotate-secret", adminOnly, wrap((req, res) => res.json({ secret: reg.rotateSecret(String(req.params.id)) })));
app.post("/api/apps/:id/rotate-public", adminOnly, wrap((req, res) => res.json({ publicKey: reg.rotatePublicKey(String(req.params.id)) })));
app.delete("/api/apps/:id", adminOnly, wrap((req, res) => {
  const id = String(req.params.id);
  if (id === "server") throw new Error("This server cannot be removed; turn its monitoring off instead.");
  reg.deleteApp(id);
  for (const i of state.incidents) if (i.appId === id && !i.resolvedAt) i.resolvedAt = Date.now();
  save();
  res.json({ ok: true });
}));
app.post("/api/apps/:id/heartbeats", adminOnly, wrap((req, res) => res.json({ heartbeat: reg.addHeartbeat(String(req.params.id), String(req.body?.name ?? ""), Number(req.body?.everyMin)) })));
app.delete("/api/apps/:id/heartbeats/:hb", adminOnly, wrap((req, res) => {
  reg.removeHeartbeat(String(req.params.id), String(req.params.hb));
  res.json({ ok: true });
}));
app.post("/api/apps/:id/reread-site", adminOnly, wrap(async (req, res) => {
  const a = reg.appById(String(req.params.id));
  if (!a) return res.status(404).json({ error: "No such app" });
  res.json({ site: await refreshSite(a) });
}));
app.post("/api/apps/:id/check-now", adminOnly, wrap(async (req, res) => {
  const a = reg.appById(String(req.params.id));
  if (!a) throw new Error("App not found");
  await checkApp(a);
  res.json({ results: (state.checks[a.id] ?? []).slice(-Math.max(3, a.checks.length)) });
}));

// --- Demo controls (public demo only) --------------------------------------------
const demoOnly = (_req: Request, res: Response, next: NextFunction) => (env.demoMode ? next() : res.status(404).end());

// Each demo action can call the model, so a public visitor gets a small hourly budget.
const demoHits = new Map<string, number[]>();
function demoBudget(req: Request, res: Response, next: NextFunction) {
  const ip = req.ip ?? "?";
  const now = Date.now();
  const recent = (demoHits.get(ip) ?? []).filter((t) => now - t < 3600_000);
  if (recent.length >= 30 && !isAdmin(req)) return res.status(429).json({ error: "Demo limit reached for this hour. Please try again later." });
  recent.push(now);
  demoHits.set(ip, recent);
  next();
}

app.post("/api/demo/chaos", demoOnly, demoBudget, async (req, res) => {
  const mode = req.body?.mode as Chaos;
  if (!["ok", "down", "slow", "errors"].includes(mode)) return res.status(400).end();
  setChaos(mode);
  res.json({ chaos: mode });
  // Check right away instead of waiting for the next tick, so the demo feels live.
  const shop = reg.appById("demo-shop");
  if (shop) for (let i = 0; i < 3; i++) await checkApp(shop).catch(() => {});
});

let demoEmailBusy = false;
app.post("/api/demo/email", demoOnly, demoBudget, async (req, res) => {
  const e = DEMO_EMAILS[Number(req.body?.index)];
  if (!e) return res.status(400).end();
  if (demoEmailBusy) return res.status(429).json({ error: "One at a time" });
  demoEmailBusy = true;
  try {
    res.json(await processEmail({ uid: null, from: e.from, subject: e.subject, text: e.text, receivedAt: Date.now() }));
  } finally {
    demoEmailBusy = false;
  }
});

app.use(express.static(path.resolve("public")));
// The dashboard routes on the hash; send the usual sign-in paths to its login view.
app.get(["/signin", "/login", "/admin"], (_req, res) => res.redirect("/#/login"));
app.get(["/forgot-password", "/reset-password"], (_req, res) => res.redirect("/#/forgot"));

// --- Background work ---------------------------------------------------------------
function startDigest() {
  setInterval(async () => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    if (now.getHours() >= 8 && state.lastDigestDay !== day) {
      state.lastDigestDay = day;
      save();
      await notify(digestText());
    }
  }, 60_000);
}

app.listen(env.port, () => {
  claimSingleInstance(save);
  console.log(`Lookout on ${env.baseUrl} · demo mode ${env.demoMode ? "on" : "off"} · ${reg.listApps().length} apps registered`);
  if (!hasKey()) console.warn("No model set up (FREE_LLM_API_KEY or ANTHROPIC_API_KEY): triage falls back to rules and chat is offline.");
  else console.log(`AI: free model ${freeReady() ? env.free.map((f) => f.model).join(" → ") : "off"} · Claude fallback ${claudeReady() ? `${env.model}, max ${env.claudeDailyLimit} calls/day` : "off"}`);
  // Read each chat-enabled site once at startup, so the first visitor does not wait.
  for (const a of reg.listApps()) if (a.settings.chat) void sitePages(a);
  if (!telegramReady()) console.warn("Telegram not set up: alerts go to the console and the dashboard.");
  bootstrapOwner().catch((e) => console.error("accounts:", e instanceof Error ? e.message : e));
  if (!acc.hasUsers() && !env.ownerEmail && !env.dashboardPassword) console.warn("No accounts yet: set OWNER_EMAIL (and DASHBOARD_PASSWORD) in .env to create the owner account.");
  if (!mailReady()) console.warn("Outgoing mail not set up (SMTP_* or IMAP_*): invite and reset links are logged here and shown to the admin instead.");
  startMonitor();
  if (env.demoMode && env.imap.host) console.warn("Demo mode is on, so the real mailbox is NOT read (the dashboard is public). Set DEMO_MODE=false to use IMAP.");
  else startEmail();
  startDigest();
  startBot(handleCommand);
});

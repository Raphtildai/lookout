import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { apps, appById, env, ingestToken } from "./config.js";
import { chat } from "./chat.js";
import { digestText, handleCommand, statusText } from "./commands.js";
import { chaos, demoShop, setChaos, type Chaos } from "./demo-shop.js";
import { DEMO_EMAILS, processEmail, startEmail } from "./email.js";
import { hasKey } from "./llm.js";
import { checkApp, startMonitor } from "./monitor.js";
import { save, state, type AppEvent } from "./store.js";
import { notify, startBot, telegramReady } from "./telegram.js";

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "64kb" }));

// --- Demo shop (a breakable app on the same server) -----------------------------
app.use("/demo-shop", demoShop);

// --- Error events from apps ------------------------------------------------------
app.post("/api/events/:appId", (req, res) => {
  const a = appById(req.params.appId);
  const token = a && ingestToken(a.id);
  if (!a || !token || req.get("x-lookout-token") !== token) return res.status(401).json({ error: "bad app or token" });
  const b = req.body ?? {};
  const ev: AppEvent = {
    at: Date.now(),
    level: ["error", "warning", "info"].includes(b.level) ? b.level : "error",
    message: String(b.message ?? "").slice(0, 500),
    context: b.context ? String(b.context).slice(0, 500) : undefined,
  };
  (state.events[a.id] ??= []).push(ev);
  save();
  res.json({ ok: true });
});

// --- Chat for each app's visitors ------------------------------------------------
const chatHits = new Map<string, number[]>();
function chatAllowed(ip: string) {
  const now = Date.now();
  const recent = (chatHits.get(ip) ?? []).filter((t) => now - t < 3600_000);
  if (recent.length >= env.chatLimitPerHour) return false;
  recent.push(now);
  chatHits.set(ip, recent);
  return true;
}

function chatCors(req: Request, res: Response, next: NextFunction) {
  const a = appById(req.params.appId as string);
  const origin = req.get("origin");
  if (origin && a && (a.allowedOrigins.includes(origin) || origin === env.baseUrl || /^http:\/\/localhost(:\d+)?$/.test(origin))) {
    res.set({ "access-control-allow-origin": origin, "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST", vary: "origin" });
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
}

app.options("/api/chat/:appId", chatCors);
app.post("/api/chat/:appId", chatCors, async (req, res) => {
  const { conversationId, message } = req.body ?? {};
  if (typeof conversationId !== "string" || !/^[\w-]{8,64}$/.test(conversationId) || typeof message !== "string" || !message.trim())
    return res.status(400).json({ error: "conversationId and message are required" });
  if (!chatAllowed(req.ip ?? "?")) return res.status(429).json({ error: "Too many messages. Please try again later." });
  try {
    res.json(await chat(String(req.params.appId), conversationId, message));
  } catch (e) {
    console.error("chat:", e);
    res.status(500).json({ error: "The assistant is unavailable. Please try again." });
  }
});

// --- Dashboard ------------------------------------------------------------------
function dashboardAuth(req: Request, res: Response, next: NextFunction) {
  if (env.demoMode) return next();
  const [, b64] = (req.get("authorization") ?? "").split(" ");
  const pass = b64 ? Buffer.from(b64, "base64").toString().split(":").slice(1).join(":") : "";
  if (env.dashboardPassword && pass === env.dashboardPassword) return next();
  res.set("www-authenticate", 'Basic realm="Lookout"').status(401).send("Login required");
}

app.get("/api/overview", dashboardAuth, (_req, res) => {
  const now = Date.now();
  res.json({
    demoMode: env.demoMode,
    model: env.model,
    modelReady: hasKey(),
    telegram: telegramReady(),
    email: env.demoMode ? "demo" : env.imap.host ? "imap" : "off",
    chaos,
    apps: apps.map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description,
      intervalSec: a.intervalSec,
      monitored: a.id === "demo-shop" || env.monitorExternal,
      checks: (state.checks[a.id] ?? []).slice(-120),
      errors5m: (state.events[a.id] ?? []).filter((e) => e.level === "error" && now - e.at < 300_000).length,
      muted: (state.mutes[a.id] ?? 0) > now,
    })),
    incidents: state.incidents.slice(-30).reverse(),
    alerts: state.alerts.slice(-30).reverse(),
    emails: state.emails.slice(-20).reverse(),
    conversations: state.conversations.slice(-15).reverse(),
    demoEmails: env.demoMode ? DEMO_EMAILS.map((e) => e.label) : [],
    status: statusText(now),
  });
});

app.post("/api/command", dashboardAuth, async (req, res) => {
  res.json({ reply: await handleCommand(String(req.body?.command ?? "")) });
});

// --- Demo controls (public demo only) --------------------------------------------
const demoOnly = (_req: Request, res: Response, next: NextFunction) => (env.demoMode ? next() : res.status(404).end());

app.post("/api/demo/chaos", demoOnly, async (req, res) => {
  const mode = req.body?.mode as Chaos;
  if (!["ok", "down", "slow", "errors"].includes(mode)) return res.status(400).end();
  setChaos(mode);
  res.json({ chaos: mode });
  // Check right away instead of waiting for the next tick, so the demo feels live.
  const shop = appById("demo-shop")!;
  for (let i = 0; i < 3; i++) await checkApp(shop).catch(() => {});
});

let demoEmailBusy = false;
app.post("/api/demo/email", demoOnly, async (req, res) => {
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
  console.log(`Lookout on ${env.baseUrl} · demo mode ${env.demoMode ? "on" : "off"}`);
  if (!hasKey()) console.warn("ANTHROPIC_API_KEY not set: triage falls back to rules and chat is offline.");
  if (!telegramReady()) console.warn("Telegram not set up: alerts go to the console and the dashboard.");
  if (!env.demoMode && !env.dashboardPassword) console.warn("DASHBOARD_PASSWORD not set: the dashboard is locked.");
  startMonitor();
  if (env.demoMode && env.imap.host) console.warn("Demo mode is on, so the real mailbox is NOT read (the dashboard is public). Set DEMO_MODE=false to use IMAP.");
  else startEmail();
  startDigest();
  startBot(handleCommand);
});

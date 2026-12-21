import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "./config.js";
import { state, save } from "./store.js";

type Button = { text: string; data: string };

/**
 * Telegram is set up either in .env (TELEGRAM_BOT_TOKEN + TELEGRAM_OWNER_CHAT_ID), which wins,
 * or from the dashboard's Settings: the admin pastes the bot token, then opens a one-time
 * link and presses Start, which tells the hub their chat id. The dashboard's copy lives in
 * its own file next to the state, readable only by the hub; the token never goes back to a browser.
 */
interface Saved {
  token: string;
  botName: string;
  ownerChatId: string;
  ownerName?: string;
  linkedAt?: number;
  /** One-time code in the Start link, while waiting for the admin to press Start. */
  pairCode?: string;
  pairUntil?: number;
}

export const PAIR_MS = 15 * 60_000;
const FILE = () => path.join(path.dirname(env.dataFile), "telegram.json");

function load(): Saved | null {
  try {
    return JSON.parse(fs.readFileSync(FILE(), "utf8")) as Saved;
  } catch {
    return null;
  }
}
let saved: Saved | null = load();

function persist() {
  if (!saved) {
    fs.rmSync(FILE(), { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE() + ".tmp", JSON.stringify(saved, null, 2), { mode: 0o600 });
  fs.renameSync(FILE() + ".tmp", FILE());
}

const fromEnv = () => Boolean(env.telegramToken);
const token = () => (fromEnv() ? env.telegramToken : saved?.token ?? "");
const owner = () => (fromEnv() ? env.telegramOwner : saved?.ownerChatId ?? "");

const api = (method: string, body: unknown, tok = token()) =>
  fetch(`https://api.telegram.org/bot${tok}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(40_000),
  }).then((r) => r.json() as Promise<{ ok: boolean; result?: any; description?: string }>);

export const telegramReady = () => Boolean(token() && owner());

/** What the Settings page shows. Never the token. */
export function telegramStatus(now = Date.now()) {
  if (fromEnv()) return { source: "env" as const, connected: telegramReady(), botName: saved?.botName ?? null, ownerName: null, linkedAt: null, pairing: null };
  if (!saved) return { source: null, connected: false, botName: null, ownerName: null, linkedAt: null, pairing: null };
  const pairing = saved.pairCode && (saved.pairUntil ?? 0) > now ? { link: `https://t.me/${saved.botName}?start=${saved.pairCode}`, until: saved.pairUntil! } : null;
  return { source: "dashboard" as const, connected: telegramReady(), botName: saved.botName, ownerName: saved.ownerName ?? null, linkedAt: saved.linkedAt ?? null, pairing };
}

const envOnly = () => new Error("Telegram is set in the hub's .env. Remove TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID there (and restart) to manage it here.");

/** Step 1: check the token with Telegram, keep it, and start waiting for the admin to press Start. */
export async function connectTelegram(input: unknown, now = Date.now()) {
  if (fromEnv()) throw envOnly();
  const tok = String(input ?? "").trim();
  if (!/^\d{5,}:[\w-]{30,}$/.test(tok)) throw new Error("That does not look like a bot token. It is the line BotFather sends, like 123456789:AAE…");
  let me;
  try {
    me = await api("getMe", {}, tok);
  } catch {
    throw new Error("Could not reach Telegram from the server. Try again in a minute.");
  }
  if (!me.ok || !me.result?.username) throw new Error("Telegram refused this token. Copy it again from BotFather (or send /token there for a new one).");
  // Polling (getUpdates) does not work while a webhook is set, e.g. by an earlier use of the bot.
  await api("deleteWebhook", { drop_pending_updates: true }, tok).catch(() => {});
  saved = { token: tok, botName: me.result.username, ownerChatId: "", pairCode: newCode(), pairUntil: now + PAIR_MS };
  persist();
  restartBot();
  return telegramStatus(now);
}

/** A fresh Start link: to link another chat, or after the first one expired. */
export function newPairing(now = Date.now()) {
  if (fromEnv()) throw envOnly();
  if (!saved) throw new Error("Connect a bot first.");
  saved.pairCode = newCode();
  saved.pairUntil = now + PAIR_MS;
  persist();
  return telegramStatus(now);
}

export function disconnectTelegram() {
  if (fromEnv()) throw envOnly();
  saved = null;
  persist();
  restartBot();
}

export async function testTelegram() {
  if (!telegramReady()) throw new Error("Telegram is not connected yet.");
  const r = await api("sendMessage", { chat_id: owner(), text: "✅ Test from Lookout: alerts will arrive in this chat." });
  if (!r.ok) throw new Error(`Telegram refused the message: ${r.description ?? "unknown error"}`);
}

const newCode = () => crypto.randomBytes(12).toString("base64url");

/**
 * The admin pressed Start on the one-time link: Telegram sends "/start <code>" from their chat.
 * Exported for tests. Returns true when the message linked the chat.
 */
export function claimPairing(text: string, chatId: string, name: string | undefined, now = Date.now()): boolean {
  if (fromEnv() || !saved?.pairCode || (saved.pairUntil ?? 0) <= now) return false;
  const m = text.trim().match(/^\/start(?:@\w+)?\s+([\w-]+)$/);
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(saved.pairCode);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  saved.ownerChatId = chatId;
  saved.ownerName = name?.slice(0, 80);
  saved.linkedAt = now;
  delete saved.pairCode;
  delete saved.pairUntil;
  persist();
  return true;
}

/** Send an alert to the owner. Without Telegram set up, it goes to the console and the dashboard. */
export async function notify(html: string, buttons: Button[] = []): Promise<void> {
  let delivered: "telegram" | "console" = "console";
  if (telegramReady()) {
    try {
      const r = await api("sendMessage", {
        chat_id: owner(),
        text: html.slice(0, 4000),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: buttons.length ? { inline_keyboard: [buttons.map((b) => ({ text: b.text, callback_data: b.data }))] } : undefined,
      });
      if (r.ok) delivered = "telegram";
      else console.error("telegram:", r.description);
    } catch (e) {
      console.error("telegram send failed:", e);
    }
  }
  if (delivered === "console") console.log("\n[ALERT]\n" + html.replace(/<[^>]+>/g, "") + "\n");
  state.alerts.push({ at: Date.now(), text: html, delivered, buttons });
  save();
}

let handler: ((input: string) => Promise<string>) | null = null;
let generation = 0;

/** Starts (or restarts, after connecting from the dashboard) the bot with the current token. */
export async function startBot(handle: (input: string) => Promise<string>): Promise<void> {
  handler = handle;
  restartBot();
}

function restartBot() {
  const gen = ++generation; // an older loop sees the change and stops after its current poll
  if (handler && token()) void run(gen, handler);
}

/**
 * Long-polls Telegram for the owner's commands and button presses. Messages from
 * any other chat are ignored: only the owner can query or mute Lookout.
 */
async function run(gen: number, handle: (input: string) => Promise<string>): Promise<void> {
  let offset = 0;
  await api("setMyCommands", {
    commands: [
      { command: "status", description: "Health of every app" },
      { command: "incidents", description: "Open incidents" },
      { command: "emails", description: "Recent important emails" },
      { command: "digest", description: "Summary of the last 24 hours" },
      { command: "reply", description: "/reply <chat id> <message> to a visitor" },
      { command: "mute", description: "/mute <app|all> <minutes>" },
      { command: "help", description: "What I can do" },
    ],
  }).catch(() => {});
  while (gen === generation) {
    try {
      const r = await api("getUpdates", { offset, timeout: 30, allowed_updates: ["message", "callback_query"] });
      if (gen !== generation) return;
      if (!r.ok && r.description) throw new Error(r.description);
      for (const u of r.result ?? []) {
        offset = u.update_id + 1;
        const chatId = String(u.message?.chat?.id ?? u.callback_query?.message?.chat?.id ?? "");
        const input: string = u.message?.text ?? u.callback_query?.data ?? "";
        if (u.message && claimPairing(input, chatId, u.message.from?.first_name)) {
          await api("sendMessage", { chat_id: chatId, text: "✅ Linked to Lookout. Alerts and handoffs will arrive here. Send /help to see what I can do." });
          continue;
        }
        if (!owner() || chatId !== owner()) {
          console.warn("telegram: ignored message from chat", chatId);
          continue;
        }
        if (u.callback_query) api("answerCallbackQuery", { callback_query_id: u.callback_query.id }).catch(() => {});
        const reply = await handle(input).catch((e) => `Error: ${e instanceof Error ? e.message : e}`);
        await api("sendMessage", { chat_id: owner(), text: reply.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true });
      }
    } catch (e) {
      if (gen !== generation) return;
      console.error("telegram poll:", e instanceof Error ? e.message : e);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";

export interface HttpCheck {
  type: "http";
  name: string;
  url: string;
  expectStatus: number;
  maxMs: number;
}
export interface TlsCheck {
  type: "tls";
  name: string;
  host: string;
  warnDays: number;
}
export type Check = HttpCheck | TlsCheck;

export interface AppConfig {
  id: string;
  name: string;
  description: string;
  knowledge: string;
  chat: boolean;
  allowedOrigins: string[];
  intervalSec: number;
  checks: Check[];
  errorThreshold: number;
}

export const env = {
  port: Number(process.env.PORT ?? 8788),
  baseUrl: (process.env.BASE_URL ?? `http://localhost:${process.env.PORT ?? 8788}`).replace(/\/$/, ""),
  model: process.env.CLAUDE_MODEL ?? "claude-opus-5-5",
  /** Public demo: fake mailbox, dashboard without password, demo controls on. */
  demoMode: process.env.DEMO_MODE !== "false",
  dashboardPassword: process.env.DASHBOARD_PASSWORD ?? "",
  telegramToken: process.env.TELEGRAM_BOT_TOKEN ?? "",
  telegramOwner: process.env.TELEGRAM_OWNER_CHAT_ID ?? "",
  imap: {
    host: process.env.IMAP_HOST ?? "",
    port: Number(process.env.IMAP_PORT ?? 993),
    user: process.env.IMAP_USER ?? "",
    pass: process.env.IMAP_PASS ?? "",
    intervalSec: Number(process.env.IMAP_INTERVAL_SEC ?? 120),
  },
  /** Skip live monitoring of real sites (tests, offline demos). */
  monitorExternal: process.env.MONITOR_EXTERNAL !== "false",
  dataFile: process.env.DATA_FILE ?? "data/state.json",
  chatLimitPerHour: Number(process.env.CHAT_LIMIT_PER_HOUR ?? 40),
};

const raw = JSON.parse(fs.readFileSync(path.resolve("config/apps.json"), "utf8")) as { apps: AppConfig[] };

export const apps: AppConfig[] = raw.apps.map((a) => ({
  ...a,
  checks: a.checks.map((c) => (c.type === "http" ? { ...c, url: c.url.replace("{{BASE_URL}}", env.baseUrl) } : c)),
}));

export const appById = (id: string) => apps.find((a) => a.id === id);

export function knowledgeOf(app: AppConfig): string {
  try {
    return fs.readFileSync(path.resolve(app.knowledge), "utf8");
  } catch {
    return `# ${app.name}\n\n${app.description}`;
  }
}

/** Token an app uses to send error events: LOOKOUT_TOKEN_<APP_ID>. The demo shop gets a fixed one. */
export function ingestToken(appId: string): string | undefined {
  const key = `LOOKOUT_TOKEN_${appId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  return process.env[key] ?? (appId === "demo-shop" ? "demo-shop-token" : undefined);
}

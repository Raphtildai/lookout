import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "./config.js";
import { forgetSite } from "./site.js";

/**
 * Registered apps, like projects in an analytics tool. Each app gets:
 * - a public key (lk_pub_…) for the chat widget: safe in HTML, only opens chat
 * - a secret key (lk_sec_…) for sending error events and heartbeats: stays on the
 *   app's server, stored here only as a hash, shown once, rotatable
 */

export interface HttpCheck {
  type: "http";
  name: string;
  url: string;
  expectStatus: number;
  maxMs: number;
  custom?: boolean;
}
export interface TlsCheck {
  type: "tls";
  name: string;
  host: string;
  warnDays: number;
}
export type Check = HttpCheck | TlsCheck;

export interface Heartbeat {
  id: string;
  name: string;
  everyMin: number;
  lastAt: number | null;
  createdAt: number;
}

export interface AppSettings {
  chat: boolean;
  monitor: boolean;
  errorAlerts: boolean;
  /** Local times "HH:MM"; outside critical problems, alerts wait until the end. */
  quietHours: { from: string; to: string } | null;
  emailDomains: string[];
  emailKeywords: string[];
  allowedOrigins: string[];
  chatDailyLimit: number;
}

export interface AppConfig {
  id: string;
  type: "web" | "server";
  name: string;
  description: string;
  url: string;
  healthPath: string;
  maxMs: number;
  intervalSec: number;
  errorThreshold: number;
  checks: Check[];
  heartbeats: Heartbeat[];
  knowledge: string;
  publicKey: string;
  secretHash: string;
  secretHint: string;
  settings: AppSettings;
  createdAt: number;
}

const FILE = () => env.registryFile;
const ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const randomToken = (n: number) => Array.from(crypto.randomBytes(n), (b) => ALPHABET[b % ALPHABET.length]).join("");
const hash = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

export const defaultSettings = (): AppSettings => ({
  chat: true,
  monitor: true,
  errorAlerts: true,
  quietHours: null,
  emailDomains: [],
  emailKeywords: [],
  allowedOrigins: [],
  chatDailyLimit: 300,
});

let apps: AppConfig[] = [];

function persist() {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE() + ".tmp", JSON.stringify({ apps }, null, 2));
  fs.renameSync(FILE() + ".tmp", FILE());
}

export function slugify(name: string): string {
  const base = name.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "app";
  let id = base;
  for (let i = 2; apps.some((a) => a.id === id); i++) id = `${base}-${i}`;
  return id;
}

/** Standard checks from the URL: the page, an optional health endpoint, and the certificate. */
export function buildChecks(url: string, healthPath: string, maxMs: number, keep: Check[] = []): Check[] {
  const checks: Check[] = [];
  if (url) {
    checks.push({ type: "http", name: "site", url, expectStatus: 200, maxMs });
    if (healthPath) checks.push({ type: "http", name: "health", url: url.replace(/\/$/, "") + "/" + healthPath.replace(/^\//, ""), expectStatus: 200, maxMs });
    if (/^https:/.test(url)) checks.push({ type: "tls", name: "certificate", host: new URL(url).hostname, warnDays: 14 });
  }
  return [...checks, ...keep.filter((c) => c.type === "http" && c.custom)];
}

function newKeys() {
  const secret = `lk_sec_${randomToken(32)}`;
  return { publicKey: `lk_pub_${randomToken(20)}`, secret, secretHash: hash(secret), secretHint: secret.slice(-4) };
}

export interface NewAppInput {
  name: string;
  url?: string;
  description?: string;
  healthPath?: string;
  knowledge?: string;
  type?: "web" | "server";
}

export function createApp(input: NewAppInput, opts: { id?: string; secret?: string } = {}): { app: AppConfig; secret: string } {
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new Error("A name is required");
  const url = (input.url ?? "").trim();
  if (url && !/^https?:\/\/[^\s/]+/.test(url) && !url.startsWith("{{BASE_URL}}")) throw new Error("The URL must start with http:// or https://");
  const keys = newKeys();
  const secret = opts.secret ?? keys.secret;
  const app: AppConfig = {
    id: opts.id ?? slugify(name),
    type: input.type ?? "web",
    name,
    description: (input.description ?? "").trim().slice(0, 300),
    url,
    healthPath: (input.healthPath ?? "").trim(),
    maxMs: 4000,
    intervalSec: 120,
    errorThreshold: 5,
    checks: [],
    heartbeats: [],
    knowledge: input.knowledge?.trim() || `# ${name}\n\n${input.description ?? ""}\n\n## FAQ\n- TODO(owner): add the questions users ask most.\n\n## Contact\n- TODO(owner)\n\n## Runbook (for the owner)\n- TODO(owner)\n`,
    publicKey: keys.publicKey,
    secretHash: hash(secret),
    secretHint: secret.slice(-4),
    settings: { ...defaultSettings(), chat: (input.type ?? "web") === "web" },
    createdAt: Date.now(),
  };
  app.checks = buildChecks(app.url, app.healthPath, app.maxMs);
  apps.push(app);
  persist();
  return { app, secret };
}

export type AppPatch = Partial<Pick<AppConfig, "name" | "description" | "url" | "healthPath" | "maxMs" | "intervalSec" | "errorThreshold" | "knowledge">> & {
  settings?: Partial<AppSettings>;
};

export function updateApp(id: string, patch: AppPatch): AppConfig {
  const app = appById(id);
  if (!app) throw new Error("App not found");
  if (patch.name !== undefined) app.name = String(patch.name).trim().slice(0, 80) || app.name;
  if (patch.description !== undefined) app.description = String(patch.description).slice(0, 300);
  if (patch.knowledge !== undefined) app.knowledge = String(patch.knowledge).slice(0, 40_000);
  if (patch.url !== undefined) {
    const u = String(patch.url).trim();
    if (u && !/^https?:\/\/[^\s/]+/.test(u) && !u.startsWith("{{BASE_URL}}")) throw new Error("The URL must start with http:// or https://");
    if (u !== app.url) forgetSite(app.id);
    app.url = u;
  }
  if (patch.healthPath !== undefined) app.healthPath = String(patch.healthPath).trim();
  const num = (v: unknown, min: number, max: number, cur: number) => (v === undefined ? cur : Math.min(max, Math.max(min, Math.round(Number(v)) || cur)));
  app.maxMs = num(patch.maxMs, 200, 30_000, app.maxMs);
  app.intervalSec = num(patch.intervalSec, 15, 3600, app.intervalSec);
  app.errorThreshold = num(patch.errorThreshold, 1, 1000, app.errorThreshold);
  if (patch.settings) {
    const s = patch.settings;
    const list = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(/[,\n]/)).map((x) => String(x).trim()).filter(Boolean).slice(0, 50);
    const hhmm = (v: unknown) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null);
    if (s.chat !== undefined) app.settings.chat = Boolean(s.chat);
    if (s.monitor !== undefined) app.settings.monitor = Boolean(s.monitor);
    if (s.errorAlerts !== undefined) app.settings.errorAlerts = Boolean(s.errorAlerts);
    if (s.quietHours !== undefined) {
      const q = s.quietHours;
      app.settings.quietHours = q && hhmm(q.from) && hhmm(q.to) ? { from: q.from, to: q.to } : null;
    }
    if (s.emailDomains !== undefined) app.settings.emailDomains = list(s.emailDomains).map((d) => d.toLowerCase().replace(/^@/, ""));
    if (s.emailKeywords !== undefined) app.settings.emailKeywords = list(s.emailKeywords).map((k) => k.toLowerCase());
    if (s.allowedOrigins !== undefined) app.settings.allowedOrigins = list(s.allowedOrigins).filter((o) => /^https?:\/\/[^/]+$/.test(o));
    if (s.chatDailyLimit !== undefined) app.settings.chatDailyLimit = num(s.chatDailyLimit, 0, 100_000, app.settings.chatDailyLimit);
  }
  if (app.type === "web") app.checks = buildChecks(app.url, app.healthPath, app.maxMs, app.checks);
  persist();
  return app;
}

export function rotateSecret(id: string): string {
  const app = appById(id);
  if (!app) throw new Error("App not found");
  const k = newKeys();
  app.secretHash = k.secretHash;
  app.secretHint = k.secretHint;
  persist();
  return k.secret;
}

export function rotatePublicKey(id: string): string {
  const app = appById(id);
  if (!app) throw new Error("App not found");
  app.publicKey = newKeys().publicKey;
  persist();
  return app.publicKey;
}

export function deleteApp(id: string) {
  apps = apps.filter((a) => a.id !== id);
  persist();
}

export function addHeartbeat(id: string, name: string, everyMin: number): Heartbeat {
  const app = appById(id);
  if (!app) throw new Error("App not found");
  const hb: Heartbeat = { id: `hb_${randomToken(16)}`, name: name.trim().slice(0, 60) || "job", everyMin: Math.min(10_080, Math.max(1, Math.round(everyMin) || 60)), lastAt: null, createdAt: Date.now() };
  app.heartbeats.push(hb);
  persist();
  return hb;
}

export function removeHeartbeat(id: string, hbId: string) {
  const app = appById(id);
  if (!app) return;
  app.heartbeats = app.heartbeats.filter((h) => h.id !== hbId);
  persist();
}

/** A cron job or worker pings its heartbeat URL; the id itself is the credential. */
export function beat(hbId: string, now = Date.now()): { app: AppConfig; hb: Heartbeat } | null {
  for (const app of apps)
    for (const hb of app.heartbeats)
      if (hb.id === hbId) {
        hb.lastAt = now;
        persist();
        return { app, hb };
      }
  return null;
}

export const listApps = () => apps;
export const appById = (id: string) => apps.find((a) => a.id === id);
export const appByPublicKey = (key: string) => apps.find((a) => a.publicKey === key);

export function appBySecret(secret: string): AppConfig | undefined {
  if (!secret.startsWith("lk_sec_")) return undefined;
  const h = Buffer.from(hash(secret), "hex");
  return apps.find((a) => crypto.timingSafeEqual(Buffer.from(a.secretHash, "hex"), h));
}

export const knowledgeOf = (app: AppConfig) => app.knowledge || `# ${app.name}\n\n${app.description}`;

/** Public view: never includes the secret hash. */
export function publicView(a: AppConfig) {
  const { secretHash: _s, ...rest } = a;
  return rest;
}

export function inQuietHours(app: AppConfig | undefined, now = new Date()): boolean {
  const q = app?.settings.quietHours;
  if (!q) return false;
  const mins = now.getHours() * 60 + now.getMinutes();
  const [fh, fm] = q.from.split(":").map(Number);
  const [th, tm] = q.to.split(":").map(Number);
  const f = fh * 60 + fm;
  const t = th * 60 + tm;
  return f <= t ? mins >= f && mins < t : mins >= f || mins < t;
}

/** The demo shop's secret is fixed so it can report to the hub it runs inside. */
export const DEMO_SHOP_SECRET = "lk_sec_demo_shop_only_for_the_public_demo";

/**
 * Loads the registry. On first run it imports config/apps.json and knowledge/*.md,
 * and adds "This server" (the machine Lookout runs on, shared with the apps).
 */
export function loadRegistry() {
  try {
    apps = (JSON.parse(fs.readFileSync(FILE(), "utf8")) as { apps: AppConfig[] }).apps;
    return;
  } catch {
    apps = [];
  }
  const seedFile = path.resolve("config/apps.json");
  const seed = fs.existsSync(seedFile) ? (JSON.parse(fs.readFileSync(seedFile, "utf8")).apps as any[]) : [];
  for (const s of seed) {
    const knowledge = s.knowledge && fs.existsSync(s.knowledge) ? fs.readFileSync(s.knowledge, "utf8") : undefined;
    const site = s.checks.find((c: any) => c.type === "http");
    const url = s.id === "demo-shop" ? "{{BASE_URL}}/demo-shop" : site ? site.url.replace(/\/login$/, "") : "";
    const { app } = createApp(
      { name: s.name, description: s.description, url, knowledge },
      { id: s.id, secret: s.id === "demo-shop" ? DEMO_SHOP_SECRET : undefined },
    );
    app.intervalSec = s.intervalSec ?? 120;
    app.errorThreshold = s.errorThreshold ?? 5;
    app.maxMs = site?.maxMs ?? 4000;
    app.healthPath = s.id === "demo-shop" ? "api/health" : "";
    app.settings.allowedOrigins = s.allowedOrigins ?? [];
    const standard = buildChecks(app.url, app.healthPath, app.maxMs);
    const standardUrls = new Set(standard.flatMap((c) => (c.type === "http" ? [c.url] : [])));
    const extra = s.checks.filter((c: any) => c.type === "http" && !standardUrls.has(c.url)).map((c: any) => ({ ...c, custom: true }));
    app.checks = [...standard, ...extra];
  }
  const server = createApp({ name: "This server", type: "server", description: "Disk, memory and load of the machine Lookout and the apps run on." }, { id: "server" });
  server.app.intervalSec = 60;
  server.app.settings.chat = false;
  persist();
}

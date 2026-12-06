import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { env } from "./config.js";

/** Owner sign-in: one password from .env, a random session cookie, kept in memory. */
const sessions = new Map<string, number>(); // token -> expires
const WEEK = 7 * 86400_000;
const COOKIE = "lookout_session";

function tokenFrom(req: Request): string | null {
  const m = (req.get("cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`));
  return m ? m[1] : null;
}

export function isAdmin(req: Request): boolean {
  const t = tokenFrom(req);
  const exp = t ? sessions.get(t) : undefined;
  return !!exp && exp > Date.now();
}

const attempts = new Map<string, number[]>();

export function login(req: Request, res: Response) {
  const ip = req.ip ?? "?";
  const now = Date.now();
  const recent = (attempts.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
  if (recent.length >= 10) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  recent.push(now);
  attempts.set(ip, recent);
  const given = Buffer.from(String(req.body?.password ?? ""));
  const want = Buffer.from(env.dashboardPassword);
  if (!env.dashboardPassword) return res.status(400).json({ error: "Set DASHBOARD_PASSWORD in .env to enable sign-in." });
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.status(401).json({ error: "Wrong password." });
  const token = crypto.randomBytes(32).toString("base64url");
  sessions.set(token, now + WEEK);
  const secure = env.baseUrl.startsWith("https://") ? "; Secure" : "";
  res.set("set-cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${WEEK / 1000}${secure}`);
  res.json({ ok: true });
}

export function logout(req: Request, res: Response) {
  const t = tokenFrom(req);
  if (t) sessions.delete(t);
  res.set("set-cookie", `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ ok: true });
}

export function adminOnly(req: Request, res: Response, next: NextFunction) {
  if (isAdmin(req)) return next();
  res.status(401).json({ error: "Sign in to do this." });
}

/** The overview is public in demo mode (fictional data plus public site checks), private otherwise. */
export function viewer(req: Request, res: Response, next: NextFunction) {
  if (env.demoMode || isAdmin(req)) return next();
  res.status(401).json({ error: "Sign in to view the dashboard." });
}

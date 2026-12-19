import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import * as acc from "./accounts.js";
import { env } from "./config.js";
import { mailReady, sendMail } from "./mailer.js";

/** Sign-in with email and password, a session cookie, and one-time links by email. */
const COOKIE = "lookout_session";

function tokenFrom(req: Request): string | null {
  const m = (req.get("cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`));
  return m ? m[1] : null;
}

export const currentUser = (req: Request) => acc.userForSession(tokenFrom(req));

/** Owner or admin: may manage apps, keys, accounts and settings. */
export const isAdmin = (req: Request) => acc.isManager(currentUser(req));

function setSession(res: Response, u: acc.User) {
  const token = acc.startSession(u);
  const secure = env.baseUrl.startsWith("https://") ? "; Secure" : "";
  res.set("set-cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${acc.SESSION_MS / 1000}${secure}`);
}

/** Small sliding-window limiter, per key (IP or email). */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string) => {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return false;
    recent.push(now);
    hits.set(key, recent);
    return true;
  };
}
const loginByIp = limiter(10, 15 * 60_000);
const loginByEmail = limiter(10, 15 * 60_000);
const forgotByIp = limiter(5, 60 * 60_000);
const forgotByEmail = limiter(3, 60 * 60_000);
const linkByIp = limiter(20, 15 * 60_000);

/** When nobody has an account yet, how the first (owner) account comes about. */
export function setupMode(): "ready" | "claim" | "none" {
  if (acc.hasUsers()) return "ready";
  return env.dashboardPassword ? "claim" : "none";
}

/** First start: create the owner account from OWNER_EMAIL, so the owner can sign in or set a password. */
export async function bootstrapOwner() {
  if (acc.hasUsers() || !env.ownerEmail) return;
  const hash = env.dashboardPassword ? await acc.hashPassword(env.dashboardPassword) : null;
  const owner = acc.createUser({ email: env.ownerEmail, name: "Owner", role: "owner" }, null, hash);
  if (hash) return console.log(`accounts: owner account created for ${owner.email}; sign in with DASHBOARD_PASSWORD, then change it on the Account page.`);
  const link = acc.linkFor("invite", acc.issueToken(owner.id, "invite"));
  const sent = await inviteMail(owner, link, null);
  console.log(`accounts: owner account created for ${owner.email}. ${sent ? "A link to set the password was emailed." : `Set the password here: ${link}`}`);
}

export async function login(req: Request, res: Response) {
  const email = acc.normEmail(req.body?.email);
  const password = String(req.body?.password ?? "");
  if (!loginByIp(req.ip ?? "?") || !loginByEmail(email)) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });

  // Before any account exists, DASHBOARD_PASSWORD lets the first person in claim the owner account.
  if (setupMode() === "claim") {
    const given = Buffer.from(password);
    const want = Buffer.from(env.dashboardPassword);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.status(401).json({ error: "Wrong email or password." });
    try {
      const owner = acc.createUser({ email, name: "Owner", role: "owner" }, null, await acc.hashPassword(password));
      setSession(res, owner);
      return res.json({ ok: true, claimed: true });
    } catch (e) {
      return res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  const u = acc.userByEmail(email);
  const ok = await acc.verifyPassword(password, u?.hash ?? null);
  if (!u || !ok) return res.status(401).json({ error: "Wrong email or password." });
  if (u.disabled) return res.status(403).json({ error: "This account is turned off. Ask an admin to turn it back on." });
  setSession(res, u);
  res.json({ ok: true });
}

export function logout(req: Request, res: Response) {
  const t = tokenFrom(req);
  if (t) acc.endSession(t);
  res.set("set-cookie", `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
}

export function session(req: Request, res: Response) {
  const u = currentUser(req);
  res.json({
    user: u ? acc.publicUser(u) : null,
    admin: acc.isManager(u),
    demoMode: env.demoMode,
    setup: setupMode(),
    mail: mailReady(),
    hub: acc.hubSettings(),
  });
}

// ---------- Forgotten password and one-time links ----------
const hello = (u: acc.User) => `Hi ${u.name},`;

export function inviteMail(u: acc.User, link: string, by: acc.User | null) {
  const desc = acc.hubSettings().description;
  return sendMail({
    to: u.email,
    subject: "You're invited to Lookout",
    lines: [
      hello(u),
      `${by ? `${by.name} (${by.email}) invited you` : "You have been invited"} to Lookout as ${u.role === "viewer" ? "a viewer" : `an ${u.role}`}.`,
      desc,
      `Choose a password to finish setting up your account. The link works for ${acc.INVITE_MS / 86400_000} days.`,
    ],
    button: { text: "Set up my account", url: link },
  });
}

export function resetMail(u: acc.User, link: string) {
  return sendMail({
    to: u.email,
    subject: "Reset your Lookout password",
    lines: [
      hello(u),
      "Someone asked to reset the password for your Lookout account. If it was you, choose a new password with the button below.",
      `The link works for ${acc.RESET_MS / 60_000} minutes and only once. If you did not ask for this, ignore this email: your password stays the same.`,
    ],
    button: { text: "Choose a new password", url: link },
  });
}

export async function forgot(req: Request, res: Response) {
  const email = acc.normEmail(req.body?.email);
  // The same answer whether or not the account exists, so this cannot be used to find accounts.
  const answer = { ok: true, message: "If an account uses that email, a link to reset the password is on its way. It works for one hour." };
  if (!forgotByIp(req.ip ?? "?")) return res.status(429).json({ error: "Too many requests. Try again in an hour." });
  const u = acc.userByEmail(email);
  if (!u || u.disabled || !forgotByEmail(email)) return res.json(answer);
  // Someone who never accepted their invite gets a fresh invite instead.
  const kind = u.hash ? "reset" : "invite";
  const link = acc.linkFor(kind, acc.issueToken(u.id, kind));
  void (kind === "reset" ? resetMail(u, link) : inviteMail(u, link, null));
  res.json(answer);
}

export function peekLink(req: Request, res: Response) {
  if (!linkByIp(req.ip ?? "?")) return res.status(429).json({ error: "Too many requests. Try again in a few minutes." });
  const found = acc.peekToken(String(req.query.token ?? ""));
  if (!found) return res.status(404).json({ error: "This link has expired or was already used." });
  res.json({ kind: found.kind, email: found.user.email, name: found.user.name, role: found.user.role });
}

export async function redeemLink(req: Request, res: Response) {
  if (!linkByIp(req.ip ?? "?")) return res.status(429).json({ error: "Too many requests. Try again in a few minutes." });
  try {
    const u = await acc.redeemToken(String(req.body?.token ?? ""), req.body?.password, req.body?.name);
    setSession(res, u);
    res.json({ ok: true, user: acc.publicUser(u) });
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
  }
}

// ---------- Guards ----------
export function signedIn(req: Request, res: Response, next: NextFunction) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: "Sign in to do this." });
  res.locals.user = u;
  next();
}

export function adminOnly(req: Request, res: Response, next: NextFunction) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: "Sign in to do this." });
  if (!acc.isManager(u)) return res.status(403).json({ error: "Only admins can do this." });
  res.locals.user = u;
  next();
}

/** The overview is public in demo mode (fictional data plus public site checks); otherwise any signed-in account sees it. */
export function viewer(req: Request, res: Response, next: NextFunction) {
  if (env.demoMode || currentUser(req)) return next();
  res.status(401).json({ error: "Sign in to view the dashboard." });
}

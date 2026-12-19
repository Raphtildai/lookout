import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { env } from "./config.js";

/**
 * People who can sign in to the dashboard, their one-time links (invites and password
 * resets) and their sessions. Kept in data/accounts.json, next to the app registry; only
 * hashes of passwords, links and session cookies are stored.
 */

export type Role = "owner" | "admin" | "viewer";
export const ROLES: Role[] = ["owner", "admin", "viewer"];

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  /** scrypt hash; null until the person accepts their invite. */
  hash: string | null;
  disabled: boolean;
  createdAt: number;
  invitedBy: string | null;
  lastLoginAt: number | null;
}

interface Token {
  hash: string;
  userId: string;
  kind: "invite" | "reset";
  expires: number;
}

interface Session {
  hash: string;
  userId: string;
  expires: number;
}

export interface HubSettings {
  /** Shown on the sign-in page and the overview. */
  description: string;
}

interface Accounts {
  users: User[];
  tokens: Token[];
  sessions: Session[];
  hub: HubSettings;
}

export const SESSION_MS = 7 * 86400_000;
export const INVITE_MS = 7 * 86400_000;
export const RESET_MS = 60 * 60_000;
export const DEFAULT_DESCRIPTION =
  "Lookout watches my apps and their server around the clock, answers their visitors in a support chat, sorts the inbox and sends me an alert when something needs a person.";

let db: Accounts = { users: [], tokens: [], sessions: [], hub: { description: DEFAULT_DESCRIPTION } };

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const randomToken = () => crypto.randomBytes(32).toString("base64url");
export const normEmail = (e: unknown) => String(e ?? "").trim().toLowerCase();
const EMAIL_RE = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]{2,}$/;

export function loadAccounts() {
  try {
    const j = JSON.parse(fs.readFileSync(env.accountsFile, "utf8"));
    db = { users: j.users ?? [], tokens: j.tokens ?? [], sessions: j.sessions ?? [], hub: { ...db.hub, ...j.hub } };
  } catch {
    // First run, or a missing file: start empty.
  }
}

function persist() {
  const now = Date.now();
  db.tokens = db.tokens.filter((t) => t.expires > now);
  db.sessions = db.sessions.filter((s) => s.expires > now);
  fs.mkdirSync(path.dirname(env.accountsFile), { recursive: true });
  fs.writeFileSync(env.accountsFile + ".tmp", JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(env.accountsFile + ".tmp", env.accountsFile);
}

/** For tests. */
export function resetAccounts() {
  db = { users: [], tokens: [], sessions: [], hub: { description: DEFAULT_DESCRIPTION } };
}

// ---------- Passwords ----------
const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(pw: string, stored: string | null): Promise<boolean> {
  // Hash even when there is no account, so a wrong email takes as long as a wrong password.
  const [, s, k] = (stored ?? "scrypt$AAAAAAAAAAAAAAAAAAAAAA$").split("$");
  const key = await scrypt(pw, Buffer.from(s ?? "", "base64url"), 64);
  const want = Buffer.from(k ?? "", "base64url");
  return !!stored && want.length === key.length && crypto.timingSafeEqual(key, want);
}

export function checkPassword(pw: unknown): string {
  const s = String(pw ?? "");
  if (s.length < 10) throw new Error("Use at least 10 characters for the password.");
  if (s.length > 200) throw new Error("That password is too long.");
  return s;
}

// ---------- Users ----------
export const listUsers = () => db.users;
export const userById = (id: string) => db.users.find((u) => u.id === id);
export const userByEmail = (email: string) => db.users.find((u) => u.email === normEmail(email));
export const hasUsers = () => db.users.length > 0;
export const isManager = (u: User | undefined | null) => !!u && (u.role === "owner" || u.role === "admin");

export type UserStatus = "active" | "invited" | "expired" | "disabled";
export function statusOf(u: User, now = Date.now()): UserStatus {
  if (u.disabled) return "disabled";
  if (u.hash) return "active";
  return db.tokens.some((t) => t.userId === u.id && t.kind === "invite" && t.expires > now) ? "invited" : "expired";
}

export const publicUser = (u: User) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  status: statusOf(u),
  createdAt: u.createdAt,
  lastLoginAt: u.lastLoginAt,
});

export function createUser(input: { email: unknown; name?: unknown; role?: unknown }, invitedBy: string | null, hash: string | null = null): User {
  const email = normEmail(input.email);
  if (!EMAIL_RE.test(email) || email.length > 200) throw new Error("Enter a valid email address.");
  if (userByEmail(email)) throw new Error("Someone with this email already has an account.");
  const role = (input.role ?? "viewer") as Role;
  if (!ROLES.includes(role)) throw new Error("Unknown role.");
  if (role === "owner" && db.users.some((u) => u.role === "owner")) throw new Error("There is already an owner. Invite them as an admin instead.");
  const u: User = {
    id: "u_" + crypto.randomBytes(6).toString("hex"),
    email,
    name: String(input.name ?? "").trim().slice(0, 80) || email.split("@")[0],
    role,
    hash,
    disabled: false,
    createdAt: Date.now(),
    invitedBy,
    lastLoginAt: null,
  };
  db.users.push(u);
  persist();
  return u;
}

/** What one account may do to another. The owner is never changed through here. */
function guard(actor: User, target: User) {
  if (actor.id === target.id) throw new Error("Change your own account on the Account page.");
  if (target.role === "owner") throw new Error("The owner's account can only be changed by the owner, on the Account page.");
  if (!isManager(actor)) throw new Error("Only admins can manage accounts.");
}

export function updateUser(actor: User, id: string, patch: { role?: unknown; disabled?: unknown; name?: unknown }): User {
  const u = userById(id);
  if (!u) throw new Error("No such account.");
  guard(actor, u);
  if (patch.role !== undefined) {
    if (patch.role === "owner" || !ROLES.includes(patch.role as Role)) throw new Error("Choose admin or viewer.");
    u.role = patch.role as Role;
  }
  if (patch.name !== undefined) u.name = String(patch.name).trim().slice(0, 80) || u.name;
  if (patch.disabled !== undefined) {
    u.disabled = Boolean(patch.disabled);
    if (u.disabled) endSessions(u.id);
  }
  persist();
  return u;
}

export function deleteUser(actor: User, id: string) {
  const u = userById(id);
  if (!u) throw new Error("No such account.");
  guard(actor, u);
  db.users = db.users.filter((x) => x.id !== id);
  db.tokens = db.tokens.filter((t) => t.userId !== id);
  db.sessions = db.sessions.filter((s) => s.userId !== id);
  persist();
}

export function assertCanManage(actor: User, id: string): User {
  const u = userById(id);
  if (!u) throw new Error("No such account.");
  guard(actor, u);
  return u;
}

export function updateOwnAccount(u: User, patch: { name?: unknown }) {
  if (patch.name !== undefined) u.name = String(patch.name).trim().slice(0, 80) || u.name;
  persist();
  return u;
}

export async function changeOwnPassword(u: User, current: unknown, next: unknown, keepSession: string | null) {
  if (!(await verifyPassword(String(current ?? ""), u.hash))) throw new Error("Your current password is not right.");
  u.hash = await hashPassword(checkPassword(next));
  // Sign out everywhere else: a changed password should lock out whoever knew the old one.
  db.sessions = db.sessions.filter((s) => s.userId !== u.id || (keepSession !== null && s.hash === sha(keepSession)));
  persist();
}

// ---------- One-time links ----------
/** A new link replaces any earlier one of the same kind for this person. */
export function issueToken(userId: string, kind: Token["kind"]): string {
  const raw = randomToken();
  db.tokens = db.tokens.filter((t) => !(t.userId === userId && t.kind === kind));
  db.tokens.push({ hash: sha(raw), userId, kind, expires: Date.now() + (kind === "invite" ? INVITE_MS : RESET_MS) });
  persist();
  return raw;
}

export function peekToken(raw: string): { kind: Token["kind"]; user: User } | null {
  const t = db.tokens.find((x) => x.hash === sha(raw) && x.expires > Date.now());
  const user = t ? userById(t.userId) : undefined;
  if (!t || !user || user.disabled) return null;
  return { kind: t.kind, user };
}

/** Sets the password from an invite or reset link and uses the link up. */
export async function redeemToken(raw: string, password: unknown, name?: unknown): Promise<User> {
  const found = peekToken(String(raw ?? ""));
  if (!found) throw new Error("This link has expired or was already used. Ask for a new one.");
  const pw = checkPassword(password);
  const { user, kind } = found;
  user.hash = await hashPassword(pw);
  if (kind === "invite" && name !== undefined && String(name).trim()) user.name = String(name).trim().slice(0, 80);
  db.tokens = db.tokens.filter((t) => t.userId !== user.id);
  endSessions(user.id);
  persist();
  return user;
}

export const linkFor = (kind: Token["kind"], raw: string) => `${env.baseUrl}/#/${kind === "invite" ? "welcome" : "reset"}?token=${raw}`;

// ---------- Sessions ----------
export function startSession(u: User): string {
  const raw = randomToken();
  db.sessions.push({ hash: sha(raw), userId: u.id, expires: Date.now() + SESSION_MS });
  u.lastLoginAt = Date.now();
  persist();
  return raw;
}

export function userForSession(raw: string | null): User | null {
  if (!raw) return null;
  const h = sha(raw);
  const s = db.sessions.find((x) => x.hash === h);
  if (!s || s.expires < Date.now()) return null;
  const u = userById(s.userId);
  return u && !u.disabled && u.hash ? u : null;
}

export function endSession(raw: string) {
  const h = sha(raw);
  const before = db.sessions.length;
  db.sessions = db.sessions.filter((s) => s.hash !== h);
  if (db.sessions.length !== before) persist();
}

function endSessions(userId: string) {
  db.sessions = db.sessions.filter((s) => s.userId !== userId);
}

// ---------- Hub settings ----------
export const hubSettings = () => db.hub;
export function updateHubSettings(patch: { description?: unknown }) {
  if (patch.description !== undefined) db.hub.description = String(patch.description).trim().slice(0, 600);
  persist();
  return db.hub;
}

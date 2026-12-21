import crypto from "node:crypto";
import type { AppConfig } from "./registry.js";

/**
 * Signed-in visitors. An app that knows who is logged in passes a token to the widget
 * (data-user), so the assistant can greet them by name and the owner knows who asked.
 *
 * The widget's public key is in every page, so the token must prove the app made it:
 *
 *   token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload part, key))
 *   key   = sha256 hex of the app's secret key (lk_sec_…), as text
 *
 * The hub stores only that hash of the secret, never the secret, which is why the hash is
 * the key: only the app (which has the secret) and the hub can make a valid token.
 * Rotating the secret invalidates every token.
 *
 * Payload: { id, name, email?, role?, exp } with exp in Unix seconds. Example in Python:
 *   key = hashlib.sha256(secret.encode()).hexdigest().encode()
 *   body = b64url(json.dumps(payload).encode())
 *   token = body + "." + b64url(hmac.new(key, body.encode(), "sha256").digest())
 */

export interface Identity {
  id: string;
  name: string;
  email: string | null;
  role: string | null;
}

/** Tokens are short-lived; one claiming to last longer than this is refused. */
export const MAX_TOKEN_AGE_S = 2 * 86400;

const b64url = (b: Buffer) => b.toString("base64url");

const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  // Control characters and line breaks out: the name ends up in a prompt and a Telegram message.
  const clean = v.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return clean || null;
};

export type IdentityResult = { user: Identity; reason?: undefined } | { user: null; reason: string };

/** The visitor the token vouches for, or null if it is missing, forged, expired or malformed. */
export function verifyIdentity(app: AppConfig, token: unknown, now = Date.now()): Identity | null {
  return checkIdentity(app, token, now).user;
}

/** Like verifyIdentity, with the reason a token was refused, so the owner can fix the app's side. */
export function checkIdentity(app: AppConfig, token: unknown, now = Date.now()): IdentityResult {
  const no = (reason: string) => ({ user: null, reason }) as const;
  if (token === undefined || token === null || token === "") return no("missing");
  if (typeof token !== "string" || token.length > 2000) return no("not a token (wrong type or too long)");
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return no("not a token (expected two parts joined by a dot)");
  const expected = crypto.createHmac("sha256", app.secretHash).update(body).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected))
    return no("signature does not match: the app signs with a different secret key than the hub has (rotated?), or not with the sha256 hex of it");

  let p: Record<string, unknown>;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return no("payload is not JSON");
  }
  if (!p || typeof p !== "object") return no("payload is not an object");
  const exp = typeof p.exp === "number" ? p.exp : NaN;
  const nowS = now / 1000;
  if (!(exp > nowS)) return no(Number.isNaN(exp) ? "exp is missing (Unix seconds)" : "expired (is the page cached, or the server clock wrong?)");
  if (exp - nowS > MAX_TOKEN_AGE_S) return no("exp is more than 2 days ahead (milliseconds instead of seconds?)");
  const id = text(p.id, 64);
  const name = text(p.name, 80);
  if (!id || !name) return no("id or name is missing");
  const email = text(p.email, 200);
  return { user: { id, name, email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null, role: text(p.role, 40) } };
}

/** Makes a token: for tests and for apps written in TypeScript. */
export function signIdentity(secret: string, payload: { id: string; name: string; email?: string; role?: string; exp: number }): string {
  const key = crypto.createHash("sha256").update(secret).digest("hex");
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${b64url(crypto.createHmac("sha256", key).update(body).digest())}`;
}

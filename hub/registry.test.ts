import { beforeEach, describe, expect, it } from "vitest";
import { evaluateHeartbeats } from "./monitor.js";
import * as reg from "./registry.js";
import { state } from "./store.js";

reg.loadRegistry();

beforeEach(() => {
  state.incidents = [];
  state.alerts = [];
  state.mutes = {};
});

describe("registering an app", () => {
  it("issues a public and a secret key, and stores only the secret's hash", () => {
    const { app, secret } = reg.createApp({ name: "My New Project", url: "https://example.org" });
    expect(app.id).toBe("my-new-project");
    expect(app.publicKey).toMatch(/^lk_pub_\w{20}$/);
    expect(secret).toMatch(/^lk_sec_\w{32}$/);
    expect(JSON.stringify(reg.publicView(app))).not.toContain(secret);
    expect(JSON.stringify(reg.publicView(app))).not.toContain(app.secretHash);
    expect(reg.appBySecret(secret)?.id).toBe(app.id);
    expect(reg.appByPublicKey(app.publicKey)?.id).toBe(app.id);
  });

  it("builds site, health and certificate checks from the URL", () => {
    const { app } = reg.createApp({ name: "Checks", url: "https://example.org", healthPath: "/api/health" });
    expect(app.checks.map((c) => c.name)).toEqual(["site", "health", "certificate"]);
  });

  it("rejects a bad URL", () => {
    expect(() => reg.createApp({ name: "Bad", url: "example.org" })).toThrow(/http/);
  });

  it("rotating the secret stops the old one working", () => {
    const { app, secret } = reg.createApp({ name: "Rotate me", url: "https://example.org" });
    const fresh = reg.rotateSecret(app.id);
    expect(reg.appBySecret(secret)).toBeUndefined();
    expect(reg.appBySecret(fresh)?.id).toBe(app.id);
  });

  it("never accepts a public key as a secret", () => {
    const { app } = reg.createApp({ name: "Keys", url: "https://example.org" });
    expect(reg.appBySecret(app.publicKey)).toBeUndefined();
  });

  it("imports the existing apps and adds this server", () => {
    expect(reg.appById("demo-shop")).toBeTruthy();
    expect(reg.appById("server")?.type).toBe("server");
    expect(reg.appBySecret(reg.DEMO_SHOP_SECRET)?.id).toBe("demo-shop");
  });
});

describe("heartbeats", () => {
  it("opens an incident when a job misses its ping, and closes it when it pings", async () => {
    const { app } = reg.createApp({ name: "Cron app" });
    const hb = reg.addHeartbeat(app.id, "nightly backup", 60);
    const t = hb.createdAt;
    await evaluateHeartbeats(app, t + 30 * 60_000);
    expect(state.incidents).toHaveLength(0);
    await evaluateHeartbeats(app, t + 91 * 60_000);
    expect(state.incidents[0]?.kind).toBe("heartbeat");
    expect(state.incidents[0]?.signal).toContain("nightly backup");
    reg.beat(hb.id, t + 92 * 60_000);
    await evaluateHeartbeats(app, t + 93 * 60_000);
    expect(state.incidents[0]?.resolvedAt).not.toBeNull();
  });
});

describe("quiet hours", () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 6, h, m);
  it("handles windows that cross midnight", () => {
    const { app } = reg.createApp({ name: "Quiet" });
    reg.updateApp(app.id, { settings: { quietHours: { from: "23:00", to: "07:00" } } });
    expect(reg.inQuietHours(app, at(23, 30))).toBe(true);
    expect(reg.inQuietHours(app, at(3))).toBe(true);
    expect(reg.inQuietHours(app, at(7))).toBe(false);
    expect(reg.inQuietHours(app, at(12))).toBe(false);
  });

  it("ignores malformed times", () => {
    const { app } = reg.createApp({ name: "Quiet bad" });
    reg.updateApp(app.id, { settings: { quietHours: { from: "25:00", to: "7" } } });
    expect(app.settings.quietHours).toBeNull();
  });
});

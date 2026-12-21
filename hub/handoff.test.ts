import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "./registry.js";

process.env.FREE_LLM_API_KEY = "test-free-key";

const { checkIdentity, signIdentity } = await import("./identity.js");
const { loadRegistry } = await import("./registry.js");
const { atRisk, chat, closeHandoff, findConversation, ownerRepliesSince, ownerReply, upgradeHandoffs } = await import("./chat.js");
const { handleCommand } = await import("./commands.js");
const { state } = await import("./store.js");

loadRegistry();

const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const escalateCall = (args: Record<string, unknown>) =>
  reply({ choices: [{ message: { content: null, tool_calls: [{ id: "e1", type: "function", function: { name: "escalate_to_owner", arguments: JSON.stringify(args) } }] } }] });
const text = (content: string) => reply({ choices: [{ message: { content } }] });

beforeEach(() => {
  state.conversations = [];
  state.incidents = [];
  state.alerts = [];
  state.mutes = {};
});
afterEach(() => vi.unstubAllGlobals());

describe("why a sign-in token was refused", () => {
  const SECRET = "lk_sec_reason_test";
  const app = { secretHash: crypto.createHash("sha256").update(SECRET).digest("hex") } as AppConfig;
  const NOW = 1_800_000_000_000;
  const exp = NOW / 1000 + 3600;

  it("tells a missing token from a bad one", () => {
    expect(checkIdentity(app, undefined, NOW).reason).toBe("missing");
    expect(checkIdentity(app, "", NOW).reason).toBe("missing");
    expect(checkIdentity(app, "abc", NOW).reason).toMatch(/two parts/);
  });
  it("names a wrong secret key", () => {
    const t = signIdentity("lk_sec_some_other_key", { id: "u1", name: "Ana", exp });
    expect(checkIdentity(app, t, NOW).reason).toMatch(/signature does not match/);
  });
  it("names an expired token and one in milliseconds", () => {
    expect(checkIdentity(app, signIdentity(SECRET, { id: "u1", name: "Ana", exp: NOW / 1000 - 1 }), NOW).reason).toMatch(/expired/);
    expect(checkIdentity(app, signIdentity(SECRET, { id: "u1", name: "Ana", exp: NOW + 3600_000 }), NOW).reason).toMatch(/milliseconds/);
  });
  it("accepts a good token with no reason", () => {
    const r = checkIdentity(app, signIdentity(SECRET, { id: "u1", name: "Ana", exp }), NOW);
    expect(r.user?.name).toBe("Ana");
    expect(r.reason).toBeUndefined();
  });
});

describe("handoff priority", () => {
  it("spots a person at risk in the visitor's own words only", () => {
    const conv = (role: "user" | "assistant", t: string) => ({ id: "x", appId: "demo-shop", startedAt: 0, escalated: false, turns: [{ role, text: t, at: 0 }] });
    expect(atRisk(conv("user", "I feel like just ending my life"))).toBe(true);
    expect(atRisk(conv("user", "Maybe just dying is a better option"))).toBe(true);
    expect(atRisk(conv("user", "Help me with an easier way to die peacefully"))).toBe(true);
    expect(atRisk(conv("user", "The app is killing me, the shifts page is so slow"))).toBe(false);
    expect(atRisk(conv("assistant", "If you have thoughts of suicide, call 116-123"))).toBe(false);
  });

  it("marks a handoff critical when the visitor may be at risk, even if the model says normal, and without contact", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(escalateCall({ reason: "Wants support", summary: "Feels low", contact: null, priority: "normal", topic: "other" })).mockResolvedValueOnce(text("A person will answer here.")));
    const out = await chat("demo-shop", "conv-risk-1", "I want to die, can you help me get support?");
    expect(out.escalated).toBe(true);
    const c = state.conversations.find((x) => x.id === "conv-risk-1")!;
    expect(c.handoff).toMatchObject({ priority: "critical", topic: "safety", status: "waiting" });
    const inc = state.incidents.find((i) => i.kind === "handoff")!;
    expect(inc).toMatchObject({ conversationId: "conv-risk-1", priority: "critical" });
    expect(state.alerts.at(-1)!.text).toContain("Critical");
  });

  it("keeps the model's priority otherwise, and still asks for a contact", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(escalateCall({ reason: "Refund", summary: "Wants a refund", contact: null, priority: "high", topic: "billing" })).mockResolvedValueOnce(text("Could you share an email?")));
    expect((await chat("demo-shop", "conv-refund-1", "I want a refund")).escalated).toBe(false);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(escalateCall({ reason: "Refund", summary: "Wants a refund", contact: "a@b.co", priority: "high", topic: "billing" })).mockResolvedValueOnce(text("Passed on.")));
    await chat("demo-shop", "conv-refund-1", "a@b.co");
    expect(state.conversations[0].handoff).toMatchObject({ priority: "high", topic: "billing", contact: "a@b.co" });
  });

  it("gives older handoffs a priority and links their incident", () => {
    state.conversations = [{ id: "old-conv-1", appId: "demo-shop", startedAt: 1, escalated: true, turns: [{ role: "user", text: "I feel like just ending my life", at: 1 }], handoff: { reason: "r", summary: "s", contact: null, urgency: "urgent", at: 1000 } }];
    state.incidents = [{ id: "inc_old", appId: "demo-shop", kind: "handoff", openedAt: 1000, updatedAt: 1000, resolvedAt: null, signal: "s", triage: null, alerts: 1, lastAlertAt: 1000 }];
    upgradeHandoffs();
    expect(state.conversations[0].handoff).toMatchObject({ priority: "critical", topic: "safety", status: "waiting", incidentId: "inc_old" });
    expect(state.incidents[0]).toMatchObject({ conversationId: "old-conv-1", priority: "critical" });
  });
});

describe("replying to a visitor", () => {
  const handed = () => {
    state.conversations = [{ id: "conv-reply-123", appId: "demo-shop", startedAt: 1, escalated: true, turns: [{ role: "user", text: "Help", at: 1 }], handoff: { reason: "r", summary: "s", contact: null, urgency: "normal", priority: "normal", status: "waiting", incidentId: "inc_r", at: 1 } }];
    state.incidents = [{ id: "inc_r", appId: "demo-shop", kind: "handoff", openedAt: 1, updatedAt: 1, resolvedAt: null, signal: "s", triage: null, alerts: 1, lastAlertAt: 1, conversationId: "conv-reply-123" }];
    return state.conversations[0];
  };

  it("adds the reply to the chat for the widget, and closes the waiting incident", async () => {
    const c = handed();
    await ownerReply(c, "Hi, I'm here. Are you safe right now?", "Raphael");
    expect(c.turns.at(-1)).toMatchObject({ role: "owner", by: "Raphael" });
    expect(c.handoff!.status).toBe("replied");
    expect(state.incidents[0].resolvedAt).not.toBeNull();
    expect(ownerRepliesSince(c, 0)).toEqual([{ text: "Hi, I'm here. Are you safe right now?", at: c.turns.at(-1)!.at, by: "Raphael" }]);
    expect(ownerRepliesSince(c, c.turns.at(-1)!.at)).toEqual([]);
  });

  it("turns back to waiting when the visitor writes again", async () => {
    const c = handed();
    await ownerReply(c, "Done, check now", "Raphael");
    vi.stubGlobal("fetch", vi.fn(async () => text("Thanks!")));
    await chat("demo-shop", c.id, "Still broken");
    expect(c.handoff!.status).toBe("waiting");
  });

  it("works from Telegram with a short id, and /done closes the chat", async () => {
    const c = handed();
    expect(findConversation("conv-r")).toBe(c);
    expect(findConversation("con")).toBeUndefined();
    expect(await handleCommand("/reply conv-reply Looking into it now")).toContain("Sent");
    expect(c.turns.at(-1)).toMatchObject({ role: "owner", text: "Looking into it now" });
    expect(await handleCommand("/done conv-reply")).toContain("closed");
    expect(c.handoff!.status).toBe("done");
  });

  it("refuses an empty reply and closing a chat that was not handed over", async () => {
    const c = handed();
    await expect(ownerReply(c, "   ", "R")).rejects.toThrow(/Write a reply/);
    expect(() => closeHandoff({ ...c, handoff: undefined })).toThrow(/not handed over/);
  });
});

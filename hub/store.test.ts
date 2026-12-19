import { describe, expect, it } from "vitest";

process.env.CHAT_RETENTION_DAYS = "90";
const { state, trim } = await import("./store.js");

describe("chat retention", () => {
  it("deletes chats 90 days after their last message, with the visitor details on them", () => {
    const day = 86400_000;
    const now = Date.UTC(2026, 11, 19);
    const turn = (ago: number) => ({ role: "user" as const, text: "hi", at: now - ago * day });
    state.conversations.push(
      { id: "old-chat", appId: "a", startedAt: now - 200 * day, turns: [turn(200), turn(91)], escalated: false, user: { id: "u", name: "Ann", email: "ann@example.com", role: null } },
      { id: "kept-chat", appId: "a", startedAt: now - 200 * day, turns: [turn(200), turn(89)], escalated: false },
      { id: "empty-old", appId: "a", startedAt: now - 120 * day, turns: [], escalated: false },
    );
    trim(now);
    const ids = state.conversations.map((c) => c.id);
    expect(ids).toContain("kept-chat");
    expect(ids).not.toContain("old-chat");
    expect(ids).not.toContain("empty-old");
  });
});

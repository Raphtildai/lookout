import { beforeEach, describe, expect, it, vi } from "vitest";
import * as acc from "./accounts.js";
import { render } from "./mailer.js";

beforeEach(() => acc.resetAccounts());

async function owner() {
  return acc.createUser({ email: "Owner@Example.com", name: "Raph", role: "owner" }, null, await acc.hashPassword("owner password 1"));
}

describe("passwords", () => {
  it("verifies the right password and rejects others", async () => {
    const h = await acc.hashPassword("correct horse battery");
    expect(await acc.verifyPassword("correct horse battery", h)).toBe(true);
    expect(await acc.verifyPassword("correct horse batterz", h)).toBe(false);
    expect(await acc.verifyPassword("anything", null)).toBe(false);
  });

  it("asks for at least 10 characters", () => {
    expect(() => acc.checkPassword("short")).toThrow(/10 characters/);
    expect(acc.checkPassword("long enough pw")).toBe("long enough pw");
  });
});

describe("invites", () => {
  it("invite → set password → sign in, and the link works only once", async () => {
    const o = await owner();
    const u = acc.createUser({ email: "anna@example.com", role: "viewer" }, o.id);
    expect(acc.statusOf(u)).toBe("expired"); // no link yet
    const link = acc.issueToken(u.id, "invite");
    expect(acc.statusOf(u)).toBe("invited");
    expect(acc.peekToken(link)?.kind).toBe("invite");

    await acc.redeemToken(link, "anna's new password", "Anna Szabo");
    expect(u.name).toBe("Anna Szabo");
    expect(acc.statusOf(u)).toBe("active");
    expect(await acc.verifyPassword("anna's new password", u.hash)).toBe(true);
    await expect(acc.redeemToken(link, "another password!")).rejects.toThrow(/expired or was already used/);

    const s = acc.startSession(u);
    expect(acc.userForSession(s)?.id).toBe(u.id);
  });

  it("finds accounts by email in any case, and refuses duplicates and bad emails", async () => {
    await owner();
    expect(acc.userByEmail(" OWNER@example.com ")?.name).toBe("Raph");
    expect(() => acc.createUser({ email: "owner@example.com" }, null)).toThrow(/already has an account/);
    expect(() => acc.createUser({ email: "not-an-email" }, null)).toThrow(/valid email/);
    expect(() => acc.createUser({ email: "x@example.com", role: "owner" }, null)).toThrow(/already an owner/);
  });
});

describe("password reset", () => {
  it("expires after an hour, and a new link replaces the old one", async () => {
    const o = await owner();
    const first = acc.issueToken(o.id, "reset");
    const second = acc.issueToken(o.id, "reset");
    expect(acc.peekToken(first)).toBeNull();
    expect(acc.peekToken(second)?.kind).toBe("reset");

    vi.useFakeTimers({ now: Date.now() + acc.RESET_MS + 1000 });
    try {
      expect(acc.peekToken(second)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("signs out every session of the account", async () => {
    const o = await owner();
    const s = acc.startSession(o);
    await acc.redeemToken(acc.issueToken(o.id, "reset"), "brand new password");
    expect(acc.userForSession(s)).toBeNull();
    expect(await acc.verifyPassword("brand new password", o.hash)).toBe(true);
  });

  it("changing your own password keeps this session and ends the others", async () => {
    const o = await owner();
    const here = acc.startSession(o);
    const elsewhere = acc.startSession(o);
    await expect(acc.changeOwnPassword(o, "wrong", "whatever password", here)).rejects.toThrow(/current password/);
    await acc.changeOwnPassword(o, "owner password 1", "owner password 2", here);
    expect(acc.userForSession(here)?.id).toBe(o.id);
    expect(acc.userForSession(elsewhere)).toBeNull();
  });
});

describe("who may change whom", () => {
  it("protects the owner and your own account, and keeps viewers out", async () => {
    const o = await owner();
    const admin = acc.createUser({ email: "admin@example.com", role: "admin" }, o.id, await acc.hashPassword("admin password"));
    const viewer = acc.createUser({ email: "v@example.com", role: "viewer" }, o.id, await acc.hashPassword("viewer password"));

    expect(() => acc.updateUser(admin, o.id, { role: "viewer" })).toThrow(/owner/);
    expect(() => acc.deleteUser(admin, o.id)).toThrow(/owner/);
    expect(() => acc.updateUser(admin, admin.id, { role: "viewer" })).toThrow(/your own account/);
    expect(() => acc.updateUser(viewer, admin.id, { disabled: true })).toThrow(/Only admins/);
    expect(() => acc.updateUser(o, viewer.id, { role: "owner" })).toThrow(/admin or viewer/);

    acc.updateUser(admin, viewer.id, { role: "admin" });
    expect(viewer.role).toBe("admin");
  });

  it("turning an account off signs it out and blocks its links", async () => {
    const o = await owner();
    const u = acc.createUser({ email: "v@example.com" }, o.id, await acc.hashPassword("viewer password"));
    const s = acc.startSession(u);
    const link = acc.issueToken(u.id, "reset");
    acc.updateUser(o, u.id, { disabled: true });
    expect(acc.userForSession(s)).toBeNull();
    expect(acc.peekToken(link)).toBeNull();
    expect(acc.statusOf(u)).toBe("disabled");
  });
});

describe("account emails", () => {
  it("escapes names and carries the link in text and HTML", () => {
    const { text, html } = render({ to: "a@example.com", subject: "s", lines: ["Hi <script>x</script>,"], button: { text: "Go", url: "https://h.example/#/reset?token=abc" } });
    expect(html).not.toContain("<script>");
    expect(html).toContain("https://h.example/#/reset?token=abc");
    expect(text).toContain("Go: https://h.example/#/reset?token=abc");
  });
});

describe("hub description", () => {
  it("has a default and can be edited", () => {
    expect(acc.hubSettings().description).toBe(acc.DEFAULT_DESCRIPTION);
    acc.updateHubSettings({ description: "  Watches my three apps.  " });
    expect(acc.hubSettings().description).toBe("Watches my three apps.");
  });
});

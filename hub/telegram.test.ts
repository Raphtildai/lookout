import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const { claimPairing, connectTelegram, disconnectTelegram, newPairing, PAIR_MS, telegramReady, telegramStatus } = await import("./telegram.js");

const TOKEN = "123456789:AAEabcdefghijklmnopqrstuvwxyz0123456";
const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
const T0 = 1_800_000_000_000;

afterEach(() => vi.unstubAllGlobals());
afterAll(() => disconnectTelegram());

describe("connecting Telegram from Settings", () => {
  it("refuses something that is not a bot token, without calling Telegram", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(connectTelegram("hello")).rejects.toThrow(/bot token/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a token Telegram rejects", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, description: "Unauthorized" }))));
    await expect(connectTelegram(TOKEN)).rejects.toThrow(/refused this token/);
    expect(telegramStatus().source).toBeNull();
  });

  it("keeps a good token, waits for Start, and links the chat that sends the code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ username: "my_lookout_bot" })));
    const st = await connectTelegram(TOKEN, T0);
    expect(st).toMatchObject({ source: "dashboard", connected: false, botName: "my_lookout_bot" });
    expect(JSON.stringify(st)).not.toContain(TOKEN);
    const code = st.pairing!.link.split("start=")[1];
    expect(st.pairing!.link).toBe(`https://t.me/my_lookout_bot?start=${code}`);
    expect(telegramReady()).toBe(false);

    expect(claimPairing("/start wrong-code", "111", "Eve", T0 + 1000)).toBe(false);
    expect(claimPairing(`/start ${code}`, "222", "Raphael", T0 + 1000)).toBe(true);
    expect(telegramReady()).toBe(true);
    expect(telegramStatus(T0 + 2000)).toMatchObject({ connected: true, ownerName: "Raphael", pairing: null });
    // The code works once.
    expect(claimPairing(`/start ${code}`, "333", "Mallory", T0 + 3000)).toBe(false);
  });

  it("lets a Start link expire, and makes a new one", () => {
    const st = newPairing(T0);
    const code = st.pairing!.link.split("start=")[1];
    expect(claimPairing(`/start ${code}`, "444", "Late", T0 + PAIR_MS + 1)).toBe(false);
    expect(telegramStatus(T0 + PAIR_MS + 1).pairing).toBeNull();
  });

  it("disconnects", () => {
    disconnectTelegram();
    expect(telegramReady()).toBe(false);
    expect(telegramStatus().source).toBeNull();
  });
});

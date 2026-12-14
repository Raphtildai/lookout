import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";

// Set before the modules read their config.
process.env.FREE_LLM_API_KEY = "test-free-key";
process.env.FREE_LLM_2_API_KEY = "test-backup-key";
process.env.FREE_LLM_2_BASE_URL = "https://backup.example/v1";
process.env.FREE_LLM_2_MODEL = "backup-model";
process.env.CLAUDE_DAILY_LIMIT = "2";

const { loadRegistry } = await import("./registry.js");
const { chat } = await import("./chat.js");
const llm = await import("./llm.js");
const { state } = await import("./store.js");
const { htmlToText } = await import("./site.js");

beforeAll(() => loadRegistry());
afterEach(() => {
  vi.unstubAllGlobals();
  llm.resetFreeRests();
  process.env.ANTHROPIC_API_KEY = "";
});

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("free model first, Claude capped", () => {
  it("answers chat with the free model", async () => {
    const fetch = vi.fn(async () => reply({ choices: [{ message: { content: "We open at 8am." } }] }));
    vi.stubGlobal("fetch", fetch);
    const before = state.aiUsage.free;
    const out = await chat("demo-shop", "conv-free-1", "When do you open?");
    expect(out.reply).toBe("We open at 8am.");
    expect(fetch).toHaveBeenCalledOnce();
    expect(state.aiUsage.free).toBe(before + 1);
  });

  it("runs the free model's tool calls", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(reply({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_app_status", arguments: "{}" } }] } }] }))
      .mockResolvedValueOnce(reply({ choices: [{ message: { content: "Everything is running normally." } }] }));
    vi.stubGlobal("fetch", fetch);
    const out = await chat("demo-shop", "conv-free-2", "Is the site down?");
    expect(out.reply).toBe("Everything is running normally.");
    const second = JSON.parse((fetch.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(second.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1" });
  });

  it("parses the free model's JSON for structured calls", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ choices: [{ message: { content: '{"severity":"major","title":"Checkout failing"}' } }] })));
    const out = await llm.structured({ schema: z.object({ severity: z.enum(["major", "minor"]), title: z.string() }), system: "s", user: "u" });
    expect(out).toEqual({ severity: "major", title: "Checkout failing" });
  });

  it("moves to the backup free model when the first is rate limited, and keeps skipping the first", async () => {
    const fetch = vi.fn(async (url: string) =>
      url.startsWith("https://backup.example") ? reply({ choices: [{ message: { content: "From the backup." } }] }) : reply({ error: "rate limit" }, 429, { "retry-after": "30" }),
    );
    vi.stubGlobal("fetch", fetch);
    expect((await chat("demo-shop", "conv-free-3", "Hello?")).reply).toBe("From the backup.");
    expect((await chat("demo-shop", "conv-free-3", "Still there?")).reply).toBe("From the backup.");
    expect(fetch.mock.calls.map((c) => String(c[0]).startsWith("https://backup.example"))).toEqual([false, true, true]);
  });

  it("skips a free model whose setup is wrong (retired model, bad key) and uses the next", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.startsWith("https://backup.example") ? reply({ choices: [{ message: { content: "Backup here." } }] }) : reply({ error: { message: "model not found" } }, 404),
    ));
    expect((await chat("demo-shop", "conv-free-5", "Hi")).reply).toBe("Backup here.");
  });

  it("when every free model is rate limited and Claude is off, says busy and rests them", async () => {
    const fetch = vi.fn(async () => reply({ error: "rate limit" }, 429, { "retry-after": "30" }));
    vi.stubGlobal("fetch", fetch);
    const out = await chat("demo-shop", "conv-free-4", "Hello?");
    expect(out.reply).toMatch(/busy/);
    expect(llm.freeAvailable()).toBe(false);
    await chat("demo-shop", "conv-free-4", "Hello again?");
    expect(fetch).toHaveBeenCalledTimes(2); // each tried once, then both rest instead of being retried
  });

  it("caps Claude calls per day", () => {
    process.env.ANTHROPIC_API_KEY = "test";
    state.aiUsage = { day: new Date().toISOString().slice(0, 10), free: 0, claude: 0 };
    expect([llm.takeClaude(), llm.takeClaude(), llm.takeClaude()]).toEqual([true, true, false]);
  });

  it("Claude is never used without a key", () => {
    state.aiUsage = { day: new Date().toISOString().slice(0, 10), free: 0, claude: 0 };
    expect(llm.takeClaude()).toBe(false);
  });
});

describe("website reading", () => {
  it("keeps readable text and links, drops scripts and navigation", () => {
    const page = htmlToText(`<html><head><title>Kahawa &amp; Co</title><script>var x=1</script></head>
      <body><nav><a href="/menu">Menu</a></nav><h1>Opening hours</h1><p>Mon&ndash;Fri: 8am&nbsp;to 6pm</p>
      <ul><li>Delivery in Nairobi</li></ul><a href="/about">About us</a><footer>© 2026</footer></body></html>`);
    expect(page.title).toBe("Kahawa & Co");
    expect(page.text).toContain("### Opening hours");
    expect(page.text).toContain("8am to 6pm");
    expect(page.text).toContain("- Delivery in Nairobi");
    expect(page.text).not.toContain("var x");
    expect(page.text).not.toContain("© 2026");
    expect(page.links).toEqual(["/menu", "/about"]);
  });
});

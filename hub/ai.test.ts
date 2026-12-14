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
const { htmlToText, pickPages } = await import("./site.js");
const { looksUnsure, contactFrom } = await import("./chat.js");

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

  const pages = [
    { url: "https://me.example", title: "Home", text: "Software developer. Projects and blog." },
    { url: "https://me.example/blog/drones", title: "Drones post", text: "Flying drones over Budapest." },
    { url: "https://me.example/about", title: "About", text: "Education: BSc Computer Science 2023. MSc at ELTE since 2024." },
  ];

  it("sends the home page plus the pages that match the question", () => {
    const text = pickPages(pages, "What is his education timeline?");
    expect(text.indexOf("Home")).toBeLessThan(text.indexOf("About"));
    expect(text.indexOf("About")).toBeLessThan(text.indexOf("Drones post"));
    expect(text).toContain("MSc at ELTE");
  });

  it("keeps the site's order when nothing matches", () => {
    const text = pickPages(pages, "hello");
    expect(text.indexOf("Home")).toBeLessThan(text.indexOf("Drones post"));
    expect(pickPages([], "anything")).toBe("");
  });
});

describe("visitor questions for the owner", () => {
  it("flags replies that did not answer", () => {
    expect(looksUnsure("I don't have that detail, but I can pass your question to Raphael.")).toBe(true);
    expect(looksUnsure("The assistant is busy right now. Please use the contact page and the owner will get back to you.")).toBe(true);
    expect(looksUnsure("He finished his BSc in 2023 and started an MSc at ELTE in 2024.")).toBe(false);
  });

  it("keeps the handoff details and flags unanswered replies on the conversation", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        reply({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "h1",
                    type: "function",
                    function: { name: "escalate_to_owner", arguments: JSON.stringify({ reason: "Business enquiry", summary: "Wants a quote for a website", contact: "ann@example.com", urgency: "normal" }) },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(reply({ choices: [{ message: { content: "I don't have pricing details, so I passed your message to the owner." } }] }));
    vi.stubGlobal("fetch", fetch);
    const out = await chat("demo-shop", "conv-lead-1", "How much for a website? ann@example.com");
    expect(out.escalated).toBe(true);
    const conv = state.conversations.find((c) => c.id === "conv-lead-1")!;
    expect(conv.handoff).toMatchObject({ reason: "Business enquiry", summary: "Wants a quote for a website", contact: "ann@example.com", urgency: "normal" });
    expect(conv.turns.at(-1)).toMatchObject({ role: "assistant", unsure: true });
  });

  const escalateCall = (contact: string | null) =>
    reply({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: "e1",
                type: "function",
                function: { name: "escalate_to_owner", arguments: JSON.stringify({ reason: "Wants to hire", summary: "Job offer", contact, urgency: "normal" }) },
              },
            ],
          },
        },
      ],
    });

  it("does not hand over without a contact the visitor typed, and ignores one the model made up", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(escalateCall("made.up@example.com"))
      .mockResolvedValueOnce(reply({ choices: [{ message: { content: "Could you share an email so he can reply?" } }] }));
    vi.stubGlobal("fetch", fetch);
    const out = await chat("demo-shop", "conv-nocontact", "I'd like to offer Raphael a job");
    expect(out.escalated).toBe(false);
    const toolResult = JSON.parse((fetch.mock.calls[1] as [string, RequestInit])[1].body as string).messages.at(-1);
    expect(JSON.parse(toolResult.content)).toMatchObject({ sent: false });
    expect(state.conversations.find((c) => c.id === "conv-nocontact")!.handoff).toBeUndefined();
  });

  it("hands over without a contact only when the visitor declines", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(escalateCall("none"))
      .mockResolvedValueOnce(reply({ choices: [{ message: { content: "Sent. He has no way to reply, so check back here." } }] }));
    vi.stubGlobal("fetch", fetch);
    const out = await chat("demo-shop", "conv-declined", "Just send it, I don't want to give my email");
    expect(out.escalated).toBe(true);
    expect(state.conversations.find((c) => c.id === "conv-declined")!.handoff?.contact).toBeNull();
  });

  it("finds the contact in the visitor's own messages", () => {
    const conv = (texts: string[]) => ({ id: "x", appId: "a", startedAt: 0, escalated: false, turns: texts.map((text) => ({ role: "user" as const, text, at: 0 })) });
    expect(contactFrom(conv(["hi", "mail me at ann.b+jobs@mail.co.ke please"]))).toBe("ann.b+jobs@mail.co.ke");
    expect(contactFrom(conv(["call +36 20 579 9066"]))).toBe("+36 20 579 9066");
    expect(contactFrom(conv(["timeline from 2018 to 2026?"]))).toBeNull();
  });
});

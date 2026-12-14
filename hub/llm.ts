import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod/v4";
import { env } from "./config.js";
import { save, state } from "./store.js";

/**
 * Two model sources:
 * 1. A free OpenAI-compatible model (Groq by default), tried first.
 * 2. Claude, the paid fallback: used only when the free model is rate limited or down,
 *    and at most CLAUDE_DAILY_LIMIT calls a day.
 */
export const client = new Anthropic();
const claudeKeyed = () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
export const freeReady = () => env.free.length > 0;
export const claudeReady = () => claudeKeyed() && env.claudeDailyLimit > 0;
/** True when any model can answer; otherwise callers use rules or an offline reply. */
export const hasKey = () => freeReady() || claudeReady();

/** Claude request settings. Haiku has no server-side refusal fallback; the larger models do. */
export const base = env.model.startsWith("claude-haiku")
  ? { model: env.model }
  : { model: env.model, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const };

// --- Daily usage ---------------------------------------------------------------------
function usage() {
  const day = new Date().toISOString().slice(0, 10);
  if (state.aiUsage?.day !== day) state.aiUsage = { day, free: 0, claude: 0 };
  return state.aiUsage;
}

/** Reserves one Claude call from today's budget. False when there is no key or the cap is reached. */
export function takeClaude(): boolean {
  if (!claudeReady()) return false;
  const u = usage();
  if (u.claude >= env.claudeDailyLimit) return false;
  u.claude++;
  save();
  return true;
}

export function aiStatus() {
  const u = usage();
  return {
    free: freeReady()
      ? { model: env.free.map((f) => f.model).join(" → "), usedToday: u.free, coolingDown: !freeAvailable(), providers: env.free.map((f) => ({ model: f.model, resting: Date.now() < (blockedUntil.get(f.name) ?? 0) })) }
      : null,
    claude: claudeKeyed() ? { model: env.model, usedToday: u.claude, dailyLimit: env.claudeDailyLimit } : null,
  };
}

// --- Free model (OpenAI-compatible chat completions) ---------------------------------
export type FreeMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: FreeToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
export interface FreeToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface FreeTool {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}

/** Per provider: skip it until this time after a rate limit or outage. */
const blockedUntil = new Map<string, number>();
const ready = () => env.free.filter((f) => Date.now() >= (blockedUntil.get(f.name) ?? 0));
/** At least one free model is configured and not resting. */
export const freeAvailable = () => ready().length > 0;
/** Tests only: wake every free model. */
export const resetFreeRests = () => blockedUntil.clear();

export class FreeUnavailable extends Error {}

type FreeBody = {
  messages: FreeMessage[];
  tools?: FreeTool[];
  max_tokens?: number;
  response_format?: { type: "json_object" };
};

/**
 * One chat completion from the first free model that can take it. A rate-limited or
 * failing provider rests and the next one is tried; throws FreeUnavailable when none can.
 * Every round of a tool loop starts again from the first provider, so all rounds share
 * one model unless that one runs out mid-conversation.
 */
export async function freeChat(body: FreeBody): Promise<{ content: string | null; tool_calls?: FreeToolCall[] }> {
  const errors: string[] = [];
  for (const f of ready()) {
    try {
      return await callFree(f, body);
    } catch (e) {
      if (!(e instanceof FreeUnavailable)) throw e;
      errors.push(e.message);
    }
  }
  throw new FreeUnavailable(errors.join("; ") || "no free model available");
}

async function callFree(f: (typeof env.free)[number], body: FreeBody) {
  const rest = (sec: number) => blockedUntil.set(f.name, Date.now() + sec * 1000);
  let res: Response;
  try {
    res = await fetch(`${f.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${f.apiKey}` },
      body: JSON.stringify({ model: f.model, max_tokens: 1200, ...body }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    rest(60);
    throw new FreeUnavailable(`${f.model} unreachable: ${e instanceof Error ? e.message : e}`);
  }
  if (res.status === 429 || res.status >= 500) {
    // Rate limited or down: rest until it says to retry (default one minute).
    const wait = Number(res.headers.get("retry-after"));
    rest(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 3600) : 60);
    throw new FreeUnavailable(`${f.model} ${res.status === 429 ? "rate limited" : `error ${res.status}`}`);
  }
  if (!res.ok) {
    // Bad key, retired model or a malformed request: a setup problem. Rest it longer and let the next one answer.
    const detail = (await res.text()).slice(0, 300);
    console.error(`${f.name} (${f.model}) error ${res.status}, check its settings in .env: ${detail}`);
    rest(600);
    throw new FreeUnavailable(`${f.model} error ${res.status}`);
  }
  const json = (await res.json()) as { choices?: { message?: { content: string | null; tool_calls?: FreeToolCall[] } }[] };
  const msg = json.choices?.[0]?.message;
  if (!msg) throw new Error(`${f.model} returned no message`);
  usage().free++;
  save();
  return msg;
}

async function freeStructured<T extends z.ZodType>(opts: { schema: T; system: string; user: string }): Promise<z.infer<T>> {
  const shape = JSON.stringify(z.toJSONSchema(opts.schema));
  const msg = await freeChat({
    response_format: { type: "json_object" },
    max_tokens: 2000,
    messages: [
      { role: "system", content: `${opts.system}\n\nReply with one JSON object only, matching this JSON Schema:\n${shape}` },
      { role: "user", content: opts.user },
    ],
  });
  return opts.schema.parse(JSON.parse(msg.content ?? ""));
}

// --- Structured calls (triage, email) ------------------------------------------------
/** One structured call: the free model first, then Claude within its daily cap. Throws when neither can answer. */
export async function structured<T extends z.ZodType>(opts: {
  schema: T;
  system: string;
  user: string;
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
}): Promise<z.infer<T>> {
  if (freeAvailable()) {
    try {
      return await freeStructured(opts);
    } catch (e) {
      console.warn("free model failed, trying Claude:", e instanceof Error ? e.message : e);
    }
  }
  if (!takeClaude()) throw new Error("no model available (free model unavailable and Claude off or over its daily limit)");
  const res = await client.beta.messages.parse({
    ...base,
    max_tokens: opts.maxTokens ?? 8000,
    output_config: { effort: opts.effort ?? "low", format: betaZodOutputFormat(opts.schema) },
    system: opts.system,
    messages: [{ role: "user", content: opts.user }],
  });
  if (res.stop_reason === "refusal") throw new Error("model declined");
  if (!res.parsed_output) throw new Error(`unparsed output (stop: ${res.stop_reason})`);
  return res.parsed_output as z.infer<T>;
}

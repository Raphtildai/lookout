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
export const freeReady = () => Boolean(env.free.apiKey);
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
    free: freeReady() ? { model: env.free.model, usedToday: u.free, coolingDown: Date.now() < freeBlockedUntil } : null,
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

let freeBlockedUntil = 0;
/** The free model is configured and not cooling down after a rate limit or outage. */
export const freeAvailable = () => freeReady() && Date.now() >= freeBlockedUntil;

export class FreeUnavailable extends Error {}

export async function freeChat(body: {
  messages: FreeMessage[];
  tools?: FreeTool[];
  max_tokens?: number;
  response_format?: { type: "json_object" };
}): Promise<{ content: string | null; tool_calls?: FreeToolCall[] }> {
  let res: Response;
  try {
    res = await fetch(`${env.free.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.free.apiKey}` },
      body: JSON.stringify({ model: env.free.model, max_tokens: 1200, ...body }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    freeBlockedUntil = Date.now() + 60_000;
    throw new FreeUnavailable(`free model unreachable: ${e instanceof Error ? e.message : e}`);
  }
  if (res.status === 429 || res.status >= 500) {
    // Rate limited or down: skip the free model until it says to retry (default one minute).
    const wait = Number(res.headers.get("retry-after"));
    freeBlockedUntil = Date.now() + (Number.isFinite(wait) && wait > 0 ? Math.min(wait, 3600) : 60) * 1000;
    throw new FreeUnavailable(`free model ${res.status === 429 ? "rate limited" : `error ${res.status}`}`);
  }
  if (!res.ok) throw new Error(`free model error ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = (await res.json()) as { choices?: { message?: { content: string | null; tool_calls?: FreeToolCall[] } }[] };
  const msg = json.choices?.[0]?.message;
  if (!msg) throw new Error("free model returned no message");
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

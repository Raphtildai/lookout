import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod/v4";
import { env } from "./config.js";

export const client = new Anthropic();
export const hasKey = () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);

/** Common request settings: current Opus, refusal fallback to a model chosen by the API. */
export const base = {
  model: env.model,
  betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default" as const,
};

/** One structured call: returns the parsed object or throws. */
export async function structured<T extends z.ZodType>(opts: {
  schema: T;
  system: string;
  user: string;
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
}): Promise<z.infer<T>> {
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

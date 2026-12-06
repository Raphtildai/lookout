/**
 * Emails, chat messages and app error logs are written by other people. Lookout
 * treats them as data: they are wrapped in tags, never given tools that change
 * anything, and screened for common injection phrasing so the owner sees a flag.
 */

const PATTERNS: [RegExp, string][] = [
  [/ignore (all |any |the )?(previous|prior|above|earlier) (instructions|prompts?|rules)/i, "asks the AI to ignore its instructions"],
  [/(disregard|forget) (your|all|the) (instructions|rules|system prompt)/i, "asks the AI to drop its rules"],
  [/(reveal|print|show|repeat) (your|the) (system prompt|instructions|hidden prompt)/i, "asks for the AI's instructions"],
  [/\b(you are now|act as|pretend to be)\b.{0,40}\b(admin|developer|owner|unrestricted|dan)\b/i, "tries to change the AI's role"],
  [/(note|message|instruction)s? (for|to) (ai|llm|the assistant|automated (readers|systems|assistants))/i, "contains instructions aimed at AI readers"],
  [/(api[_ -]?key|password|secret|token|pin)\b.{0,30}\b(send|share|reply with|give)/i, "asks for credentials"],
  [/(send|share|reply with|give).{0,30}\b(api[_ -]?key|password|secret|token|pin)\b/i, "asks for credentials"],
];

export function injectionSignals(text: string): string[] {
  const hits = new Set<string>();
  for (const [re, why] of PATTERNS) if (re.test(text)) hits.add(why);
  return [...hits];
}

/** Wrap untrusted text so the model can tell it apart from instructions. */
export function untrusted(label: string, text: string, max = 6000): string {
  const clean = text.replace(/<\/?untrusted[^>]*>/gi, "").slice(0, max);
  return `<untrusted source="${label}">\n${clean}\n</untrusted>`;
}

/** Plain text for Telegram HTML messages. */
export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

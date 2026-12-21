import { env } from "./config.js";
import { state, save } from "./store.js";

type Button = { text: string; data: string };

const api = (method: string, body: unknown) =>
  fetch(`https://api.telegram.org/bot${env.telegramToken}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(40_000),
  }).then((r) => r.json() as Promise<{ ok: boolean; result?: any; description?: string }>);

export const telegramReady = () => Boolean(env.telegramToken && env.telegramOwner);

/** Send an alert to the owner. Without Telegram set up, it goes to the console and the dashboard. */
export async function notify(html: string, buttons: Button[] = []): Promise<void> {
  let delivered: "telegram" | "console" = "console";
  if (telegramReady()) {
    try {
      const r = await api("sendMessage", {
        chat_id: env.telegramOwner,
        text: html.slice(0, 4000),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: buttons.length ? { inline_keyboard: [buttons.map((b) => ({ text: b.text, callback_data: b.data }))] } : undefined,
      });
      if (r.ok) delivered = "telegram";
      else console.error("telegram:", r.description);
    } catch (e) {
      console.error("telegram send failed:", e);
    }
  }
  if (delivered === "console") console.log("\n[ALERT]\n" + html.replace(/<[^>]+>/g, "") + "\n");
  state.alerts.push({ at: Date.now(), text: html, delivered, buttons });
  save();
}

/**
 * Long-polls Telegram for the owner's commands and button presses. Messages from
 * any other chat are ignored: only the owner can query or mute Lookout.
 */
export async function startBot(handle: (input: string) => Promise<string>): Promise<void> {
  if (!telegramReady()) return;
  let offset = 0;
  await api("setMyCommands", {
    commands: [
      { command: "status", description: "Health of every app" },
      { command: "incidents", description: "Open incidents" },
      { command: "emails", description: "Recent important emails" },
      { command: "digest", description: "Summary of the last 24 hours" },
      { command: "reply", description: "/reply <chat id> <message> to a visitor" },
      { command: "mute", description: "/mute <app|all> <minutes>" },
      { command: "help", description: "What I can do" },
    ],
  }).catch(() => {});
  for (;;) {
    try {
      const r = await api("getUpdates", { offset, timeout: 30, allowed_updates: ["message", "callback_query"] });
      for (const u of r.result ?? []) {
        offset = u.update_id + 1;
        const chatId = String(u.message?.chat?.id ?? u.callback_query?.message?.chat?.id ?? "");
        if (chatId !== env.telegramOwner) {
          console.warn("telegram: ignored message from chat", chatId);
          continue;
        }
        const input: string = u.message?.text ?? u.callback_query?.data ?? "";
        if (u.callback_query) api("answerCallbackQuery", { callback_query_id: u.callback_query.id }).catch(() => {});
        const reply = await handle(input).catch((e) => `Error: ${e instanceof Error ? e.message : e}`);
        await api("sendMessage", { chat_id: env.telegramOwner, text: reply.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true });
      }
    } catch (e) {
      console.error("telegram poll:", e instanceof Error ? e.message : e);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

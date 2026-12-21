import { appById, listApps } from "./registry.js";
import { esc } from "./guard.js";
import { formatIncident, openIncidents } from "./incidents.js";
import { closeHandoff, findConversation, ownerReply, PRIORITY_LABEL } from "./chat.js";
import { priorityOf, save, state } from "./store.js";

const help = () => `<b>Lookout</b> watches your apps and inbox.
/status: health of every app
/incidents: open incidents
/emails: important emails from the last 24 h
/digest: summary of the last 24 h
/reply &lt;chat id&gt; &lt;message&gt;: answer a visitor in their chat (the first 8 characters of the id are enough)
/done &lt;chat id&gt;: close a handed-over chat
/mute &lt;app|all&gt; &lt;minutes&gt; · /unmute &lt;app|all&gt;
Apps: ` + listApps().map((a) => a.id).join(", ");

export function statusText(now = Date.now()): string {
  return listApps()
    .map((a) => {
      const last = (state.checks[a.id] ?? []).slice(-a.checks.length);
      const open = openIncidents().filter((i) => i.appId === a.id && i.kind !== "handoff");
      const icon = open.some((i) => i.kind === "down") ? "🔴" : open.length ? "🟠" : last.length ? "🟢" : "⚪";
      const ms = last.filter((r) => r.ms !== null && r.status !== null).map((r) => r.ms!);
      const muted = (state.mutes[a.id] ?? 0) > now ? " (muted)" : "";
      return `${icon} <b>${esc(a.name)}</b>${muted}${ms.length ? ` · ${Math.max(...ms)} ms` : ""}${open.length ? `\n   ${open.map((i) => esc(i.triage?.title ?? i.kind)).join("; ")}` : ""}`;
    })
    .join("\n");
}

export function digestText(now = Date.now()): string {
  const since = now - 24 * 3600_000;
  const inc = state.incidents.filter((i) => i.openedAt > since);
  const mails = state.emails.filter((m) => m.receivedAt > since);
  const chats = state.conversations.filter((c) => c.startedAt > since);
  const low = mails.filter((m) => !m.alerted);
  return [
    `🗞 <b>Last 24 hours</b>`,
    `Incidents: ${inc.filter((i) => i.kind !== "handoff").length} (${inc.filter((i) => i.resolvedAt).length} resolved)`,
    `Chats: ${chats.length} (${chats.filter((c) => c.escalated).length} handed to you)`,
    `Emails: ${mails.length} (${mails.filter((m) => m.alerted).length} alerted, ${mails.filter((m) => m.suspicious).length} suspicious)`,
    low.length ? `\n<b>Emails that could wait:</b>\n${low.slice(-10).map((m) => `• ${esc(m.subject)} <i>(${esc(m.category.replace(/_/g, " "))})</i>`).join("\n")}` : "",
    "",
    statusText(now),
  ].join("\n");
}

/** Owner commands from Telegram (typed or from buttons). */
export async function handleCommand(input: string, now = Date.now(), by = "The team"): Promise<string> {
  const [cmd, ...args] = input.trim().split(/\s+/);
  const rest = input.trim().replace(/^\S+\s+\S+\s*/, "");
  switch (cmd.replace(/@.*/, "")) {
    case "/start":
    case "/help":
      return help();
    case "/status":
      return statusText(now);
    case "/incidents": {
      const open = openIncidents();
      return open.length ? open.map(formatIncident).join("\n\n—\n\n") : "No open incidents. ✅";
    }
    case "/details": {
      const inc = state.incidents.find((i) => i.id === args[0]);
      if (!inc) return "Incident not found.";
      const events = (state.events[inc.appId] ?? []).slice(-5).map((e) => `• ${esc(e.message.slice(0, 150))}`);
      return formatIncident(inc) + (events.length ? `\n\n<b>Latest events:</b>\n${events.join("\n")}` : "");
    }
    case "/emails": {
      const recent = state.emails.filter((m) => m.alerted && m.receivedAt > now - 24 * 3600_000);
      return recent.length ? recent.map((m) => `• <b>${esc(m.subject)}</b> from ${esc(m.from)}\n  ${esc(m.summary)}  <code>${m.id}</code>`).join("\n") : "No important emails in the last 24 hours.";
    }
    case "/draft": {
      const m = state.emails.find((e) => e.id === args[0]);
      if (!m) return "Email not found.";
      if (!m.replyDraft) return "No draft for this email" + (m.suspicious ? " (it was flagged as suspicious)." : ".");
      return `<b>Draft reply to ${esc(m.from)}</b> (not sent; copy it into your mail app):\n\n${esc(m.replyDraft)}`;
    }
    case "/chat": {
      const c = findConversation(args[0] ?? "");
      if (!c) return "Conversation not found.";
      const who = (t: (typeof c.turns)[number]) => (t.role === "user" ? "Visitor" : t.role === "owner" ? `${esc(t.by ?? "Team")} (team)` : "Assistant");
      return [
        `<b>Chat on ${esc(appById(c.appId)?.name ?? c.appId)}</b>${c.handoff ? ` · ${PRIORITY_LABEL[priorityOf(c.handoff)]}${c.handoff.topic ? ` · ${esc(c.handoff.topic)}` : ""}` : ""}`,
        "",
        c.turns.map((t) => `<b>${who(t)}:</b> ${esc(t.text)}`).join("\n\n"),
        "",
        `Reply: <code>/reply ${c.id.slice(0, 8)} your message</code>`,
      ].join("\n");
    }
    case "/reply": {
      const c = findConversation(args[0] ?? "");
      if (!c) return "Conversation not found. Usage: /reply &lt;chat id&gt; &lt;message&gt;";
      if (!rest) return "Write the message after the chat id.";
      const { emailed } = await ownerReply(c, rest, by, { email: true });
      return `✉️ Sent to the visitor's chat${emailed ? ` and emailed to ${esc(emailed)}` : ""}. They see it next time the chat window is open.`;
    }
    case "/done": {
      const c = findConversation(args[0] ?? "");
      if (!c) return "Conversation not found.";
      closeHandoff(c);
      return "✅ Chat closed.";
    }
    case "/digest":
      return digestText(now);
    case "/mute": {
      const target = args[0] === "all" ? "*" : args[0];
      const mins = Number(args[1] ?? 60);
      if (!target || (target !== "*" && target !== "email" && !appById(target)) || !(mins > 0)) return "Usage: /mute &lt;app|all|email&gt; &lt;minutes&gt;";
      state.mutes[target] = now + mins * 60_000;
      save();
      return `🔕 Muted ${target === "*" ? "everything" : esc(target)} for ${mins} min. Incidents are still recorded.`;
    }
    case "/unmute": {
      const target = args[0] === "all" || !args[0] ? "*" : args[0];
      if (target === "*") state.mutes = {};
      else delete state.mutes[target];
      save();
      return `🔔 Unmuted ${target === "*" ? "everything" : esc(target)}.`;
    }
    default:
      return "I only understand commands. Try /help.";
  }
}

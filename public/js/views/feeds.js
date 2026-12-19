import { ago, clock, colorFor, copy, dur, esc, icon } from "../util.js";

const filters = { incidents: "open", inbox: "all", chats: "all" };
const appName = (d, id) => d.apps.find((a) => a.id === id)?.name ?? id;

function seg(view, options) {
  return `<div class="seg" role="tablist">${options.map(([k, label, n]) => `<button class="${filters[view] === k ? "on" : ""}" data-filter="${view}:${k}">${label}${n !== undefined ? ` <span class="n">${n}</span>` : ""}</button>`).join("")}</div>`;
}

function empty(ico, title, text) {
  return `<div class="card empty"><div class="empty-ico">${icon(ico)}</div><b>${title}</b>${text}</div>`;
}

function confidence(c) {
  const n = { low: 1, medium: 2, high: 3 }[c] ?? 0;
  return `<span class="conf">${esc(c)} confidence <i class="${n >= 1 ? "on" : ""}"></i><i class="${n >= 2 ? "on" : ""}"></i><i class="${n >= 3 ? "on" : ""}"></i></span>`;
}

const KIND = { down: "Availability", slow: "Performance", errors: "Error spike", cert: "Certificate", handoff: "User handoff", heartbeat: "Scheduled job", server: "Server resources" };

// ---------- Incidents ----------
export const incidents = {
  title: "Incidents",
  live: true,
  render(ctx) {
    const d = ctx.data;
    const all = d.incidents;
    const open = all.filter((i) => !i.resolvedAt);
    const shown = filters.incidents === "open" ? open : filters.incidents === "resolved" ? all.filter((i) => i.resolvedAt) : all;
    return `<div class="page-head"><div><h1>Incidents</h1><p>Rules detect problems; Claude explains them and suggests what to check first.</p></div></div>
      <div class="toolbar">${seg("incidents", [["open", "Open", open.length], ["resolved", "Resolved", all.length - open.length], ["all", "All", all.length]])}</div>
      <div class="list">${shown.length ? shown.map((i) => incidentCard(i, d)).join("") : empty("shield", filters.incidents === "open" ? "No open incidents" : "Nothing here yet", "Lookout checks every app on a schedule and alerts you when something breaks.")}</div>`;
  },
};

function incidentCard(i, d) {
  const t = i.triage;
  const handoff = i.kind === "handoff";
  const cls = i.resolvedAt ? "resolved" : handoff ? "handoff" : t?.severity ?? "";
  const state = i.resolvedAt
    ? `<span class="badge ok">${icon("check")} Resolved after ${dur(i.resolvedAt - i.openedAt)}</span>`
    : handoff
      ? `<span class="badge accent"><span class="led"></span>User waiting</span>`
      : `<span class="badge bad"><span class="led"></span>Open · ${dur(Date.now() - i.openedAt)}</span>`;
  const ai = !t
    ? ""
    : t.by === "model"
      ? `<div class="ai"><div class="ai-head">${icon("sparkles")} Claude's diagnosis ${confidence(t.confidence)}</div><p>${esc(t.likely_cause)}</p>
          ${t.first_steps.length ? `<ol>${t.first_steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}</div>`
      : `<div class="ai rules"><div class="ai-head">${icon("zap")} Rule-based alert</div><p>The model was unavailable, so this alert came from the monitoring rules alone.</p></div>`;
  return `<article class="card item ${cls}">
    <div class="item-head"><div style="flex:1;min-width:0">
      <div class="item-title">${esc(t?.title ?? (handoff ? "A user asked for you" : KIND[i.kind] ?? i.kind))}</div>
      <div class="item-meta"><span>${esc(appName(d, i.appId))}</span><span class="sep">·</span><span>${KIND[i.kind] ?? i.kind}</span>${t ? `<span class="sep">·</span><span>${esc(t.severity)}</span>` : ""}<span class="sep">·</span><span title="${esc(new Date(i.openedAt).toLocaleString())}">${clock(i.openedAt)}, ${ago(i.openedAt)}</span>${i.held ? `<span class="badge outline">${icon("clock")} held by quiet hours</span>` : ""}</div>
    </div>${state}</div>
    ${t?.user_impact ? `<dl class="kv"><dt>Impact</dt><dd>${esc(t.user_impact)}</dd></dl>` : ""}
    <div class="signal">${esc(i.signal)}</div>
    ${ai}
  </article>`;
}

// ---------- Inbox ----------
export const inbox = {
  title: "Inbox",
  live: true,
  render(ctx) {
    const d = ctx.data;
    const all = d.emails;
    const f = filters.inbox;
    const shown = all.filter((m) => f === "all" || (f === "alerted" && m.alerted) || (f === "suspicious" && m.suspicious) || (f === "digest" && !m.alerted));
    return `<div class="page-head"><div><h1>Inbox</h1><p>${d.email === "imap" ? "Your mailbox, read-only." : d.email === "demo" ? "Demo mailbox with fictional emails." : "No mailbox connected."} Claude sorts each email; only what matters reaches your phone.</p></div></div>
      <div class="toolbar">${seg("inbox", [["all", "All", all.length], ["alerted", "Alerted", all.filter((m) => m.alerted).length], ["suspicious", "Suspicious", all.filter((m) => m.suspicious).length], ["digest", "In digest", all.filter((m) => !m.alerted).length]])}</div>
      <div class="list">${shown.length ? shown.map((m) => mailCard(m, d)).join("") : empty("inbox", "Inbox is empty", d.demoMode ? "Send a fictional email from the demo on the Overview page." : "New mail is checked every few minutes.")}</div>`;
  },
  mount(el, ctx) {
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-copy]");
      if (!b) return;
      const m = ctx.data.emails.find((x) => x.id === b.dataset.copy);
      copy(m?.replyDraft ?? "", b);
    });
  },
};

function mailCard(m, d) {
  const name = m.from.replace(/<.*>/, "").trim() || m.from;
  const urg = { urgent: "bad", normal: "warn", low: "" }[m.urgency];
  return `<article class="card item mail">
    <div class="avatar" style="background:${m.suspicious ? "var(--bad)" : colorFor(name)}">${m.suspicious ? "!" : esc(name[0]?.toUpperCase() ?? "?")}</div>
    <div style="min-width:0">
      <div class="item-head"><div style="flex:1;min-width:0"><div class="item-title">${esc(m.subject)}</div>
        <div class="item-meta"><span>${esc(m.from)}</span><span class="sep">·</span><span>${ago(m.receivedAt)}</span></div></div>
        <div class="row" style="justify-content:flex-end"><span class="badge ${urg}">${esc(m.urgency)}</span>${m.alerted ? `<span class="badge outline">${icon("bell")} alerted</span>` : `<span class="badge outline">digest</span>`}</div></div>
      <p style="margin:10px 0 0;color:var(--text-2)">${esc(m.summary)}</p>
      <div class="row" style="margin-top:10px"><span class="badge">${esc(m.category.replace(/_/g, " "))}</span>${m.appId ? `<span class="badge accent">${esc(appName(d, m.appId))}</span>` : ""}${m.by === "rules" ? `<span class="badge outline">rule-based</span>` : ""}</div>
      ${m.suspicious ? `<div class="flag">${icon("alert")}<div><b>Flagged as suspicious.</b> ${esc(m.suspiciousReason ?? "")}. No reply was drafted.</div></div>` : ""}
      ${m.replyDraft ? `<details data-key="draft-${m.id}"><summary>${icon("chevron", "chev")} Draft reply (not sent)</summary><div class="draft">${esc(m.replyDraft)}</div><button class="btn sm" data-copy="${m.id}">${icon("copy")} Copy draft</button></details>` : ""}
    </div></article>`;
}

// ---------- Chats ----------
export const chats = {
  title: "Chats",
  live: true,
  render(ctx) {
    const d = ctx.data;
    const all = d.conversations;
    const shown = filters.chats === "handed" ? all.filter((c) => c.escalated) : all;
    return `<div class="page-head"><div><h1>Chats</h1><p>Conversations between your apps' users and their assistant.</p></div></div>
      <div class="toolbar">${seg("chats", [["all", "All", all.length], ["handed", "Handed to you", all.filter((c) => c.escalated).length]])}</div>
      <div class="list">${shown.length ? shown.map((c) => chatCard(c, d)).join("") : empty("chat", "No chats yet", d.demoMode ? 'Open the <a href="/demo-shop/" target="_blank" rel="noopener">demo shop</a> and ask its assistant something.' : "Add the widget to an app from Apps &amp; keys.")}</div>`;
  },
};

function chatCard(c, d) {
  const last = c.turns.at(-1);
  return `<article class="card item ${c.escalated ? "handoff" : ""}">
    <div class="item-head"><div style="flex:1;min-width:0"><div class="item-title">${esc(c.turns[0]?.text.slice(0, 110) ?? "")}</div>
      <div class="item-meta"><span>${esc(appName(d, c.appId))}</span>${c.user ? `<span class="sep">·</span><span title="Signed in${c.user.role ? ` as ${esc(c.user.role)}` : ""}">${icon("user")} ${esc(c.user.name)}${c.user.email ? ` (${esc(c.user.email)})` : ""}</span>` : ""}<span class="sep">·</span><span>${c.turns.length} messages</span><span class="sep">·</span><span>${last ? ago(last.at) : ""}</span></div></div>
      ${c.escalated ? `<span class="badge accent">${icon("user")} Handed to you</span>` : `<span class="badge ok">${icon("check")} Answered</span>`}</div>
    <details data-key="chat-${c.id}"><summary>${icon("chevron", "chev")} Show conversation</summary>
      <div class="transcript">${c.turns.map((t) => `<div class="msg ${t.role}">${esc(t.text)}</div>`).join("")}</div></details>
  </article>`;
}

/** Shared click handling for the segmented filters. */
export function onFilterClick(e, rerender) {
  const b = e.target.closest("[data-filter]");
  if (!b) return false;
  const [view, key] = b.dataset.filter.split(":");
  filters[view] = key;
  rerender();
  return true;
}

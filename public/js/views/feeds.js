import { ago, api, clock, colorFor, copy, dur, esc, icon } from "../util.js";

// Filters are shared by the three lists: pick an app once and every list shows only it.
const filters = { incidents: "open", inbox: "all", chats: "all", app: "", q: "" };
const appName = (d, id) => d.apps.find((a) => a.id === id)?.name ?? id;
const drafts = new Map(); // reply being typed, per chat, so a refresh never loses it

function seg(view, options) {
  return `<div class="seg" role="tablist">${options.map(([k, label, n]) => `<button class="${filters[view] === k ? "on" : ""}" data-filter="${view}:${k}">${label}${n !== undefined ? ` <span class="n">${n}</span>` : ""}</button>`).join("")}</div>`;
}

/** App picker and search box, the same on every list. */
function finder(d, placeholder) {
  const apps = d.apps.filter((a) => a.type === "web" || a.id === "server");
  return `<div class="finder">
    <select class="input sm" data-app-filter aria-label="Filter by app"><option value="">All apps</option>${apps.map((a) => `<option value="${esc(a.id)}" ${filters.app === a.id ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select>
    <label class="search">${icon("search")}<input class="input sm" type="search" data-search placeholder="${esc(placeholder)}" value="${esc(filters.q)}" aria-label="Search"></label>
  </div>`;
}

const matches = (appId, ...texts) => {
  if (filters.app && appId !== filters.app) return false;
  const q = filters.q.trim().toLowerCase();
  return !q || texts.some((t) => String(t ?? "").toLowerCase().includes(q));
};

function empty(ico, title, text) {
  return `<div class="card empty"><div class="empty-ico">${icon(ico)}</div><b>${title}</b>${text}</div>`;
}
const noMatch = () => empty("search", "Nothing matches", "Try another app or search word.");

function confidence(c) {
  const n = { low: 1, medium: 2, high: 3 }[c] ?? 0;
  return `<span class="conf">${esc(c)} confidence <i class="${n >= 1 ? "on" : ""}"></i><i class="${n >= 2 ? "on" : ""}"></i><i class="${n >= 3 ? "on" : ""}"></i></span>`;
}

const KIND = { down: "Availability", slow: "Performance", errors: "Error spike", cert: "Certificate", handoff: "User handoff", heartbeat: "Scheduled job", server: "Server resources" };

// ---------- Priority: one scale for problems and people ----------
const PRIO = {
  critical: { rank: 0, label: "Critical", cls: "bad" },
  high: { rank: 1, label: "High", cls: "warn" },
  normal: { rank: 2, label: "Normal", cls: "accent" },
  low: { rank: 3, label: "Low", cls: "" },
};
const TOPIC = { safety: "Safety", account: "Account", billing: "Billing", bug: "Bug", question: "Question", business: "Business", other: "Other" };
const handoffPrio = (h) => h?.priority ?? (h?.urgency === "urgent" ? "high" : "normal");

/** The chat behind a handoff incident. Older incidents have no link: match on the time it was handed over. */
const convOf = (i, d) => d.conversations.find((c) => c.id === i.conversationId) ?? d.conversations.find((c) => c.appId === i.appId && c.handoff && Math.abs(c.handoff.at - i.openedAt) < 5000);

function prioOf(i, d) {
  if (i.kind === "handoff") return i.priority ?? handoffPrio(convOf(i, d)?.handoff);
  return { critical: "critical", major: "high", minor: "normal" }[i.triage?.severity] ?? "high";
}
const prioBadge = (p) => `<span class="badge ${PRIO[p].cls} prio">${p === "critical" ? `<span class="led"></span>` : ""}${PRIO[p].label}</span>`;

// What to do first when Claude gave no steps (rule-based alerts), per kind of problem.
const STEPS = {
  down: ["Open the site to confirm it is down for you too.", "Read the app's error log, then restart it (cPanel → Setup Node.js / Python App → Restart).", "If it still fails, check that the domain and TLS certificate are fine."],
  slow: ["Open This server: if the server load is high while your apps' CPU is low, the shared server is busy with other accounts: ask your host.", "Look for slow database queries or a stuck background job.", "Restart the app if it does not recover within a few minutes."],
  errors: ["Read the latest errors: open Details in the bot.", "If they began after a deploy, roll it back."],
  cert: ["Renew the certificate: cPanel → SSL/TLS Status → Run AutoSSL."],
  heartbeat: ["Check the cron job still exists and ran (cPanel → Cron Jobs).", "Run the command by hand to see its error."],
  server: [
    "CPU or memory: in cPanel's Terminal, run ps aux --sort=-%cpu | head to find the process, then restart that app.",
    "Files: find the folders with the most files with cd ~ && for d in $(ls -A); do echo \"$(find \"$d\" -xdev | wc -l) $d\"; done | sort -rn | head, then clear caches (~/.cache/pip, ~/.npm/_cacache, __pycache__) and old virtualenvs.",
    "Disk: clear old logs and backups.",
  ],
};

/** The next steps for an open incident, most important first. */
function nextSteps(i, d) {
  if (i.kind === "handoff") {
    const c = convOf(i, d);
    const h = c?.handoff;
    const who = c?.user?.name ?? "the visitor";
    if (h?.topic === "safety")
      return [
        `Reply to ${esc(who)} in the chat now: say a person has read it and they are not alone.`,
        "Repeat the crisis line the assistant gave, and ask whether they are safe right now.",
        "If they say they are in immediate danger and you know where they are, call the emergency number there.",
      ];
    return [`Reply to ${esc(who)} in the chat${h?.contact ? ` or at ${esc(h.contact)}` : ""}.`, "Mark the chat done once it is handled."];
  }
  const t = i.triage;
  return t?.first_steps?.length ? t.first_steps.map(esc) : (STEPS[i.kind] ?? []).map(esc);
}

const byUrgency = (d) => (a, b) => PRIO[prioOf(a, d)].rank - PRIO[prioOf(b, d)].rank || b.openedAt - a.openedAt;

// ---------- Incidents ----------
export const incidents = {
  title: "Incidents",
  live: true,
  render(ctx) {
    const d = ctx.data;
    const all = d.incidents;
    const open = all.filter((i) => !i.resolvedAt);
    const base = filters.incidents === "open" ? open : filters.incidents === "resolved" ? all.filter((i) => i.resolvedAt) : all;
    const shown = base
      .filter((i) => matches(i.appId, i.signal, i.triage?.title, i.triage?.likely_cause, KIND[i.kind], appName(d, i.appId), convOf(i, d)?.user?.name))
      .sort((a, b) => (!a.resolvedAt && !b.resolvedAt ? byUrgency(d)(a, b) : !a.resolvedAt ? -1 : !b.resolvedAt ? 1 : b.openedAt - a.openedAt));
    return `<div class="page-head"><div><h1>Incidents</h1><p>Problems with your apps and people waiting for you, most urgent first, each with what to do.</p></div></div>
      ${actionPanel(d, open)}
      <div class="toolbar">${seg("incidents", [["open", "Open", open.length], ["resolved", "Resolved", all.length - open.length], ["all", "All", all.length]])}${finder(d, "Search incidents…")}</div>
      <div class="list">${shown.length ? shown.map((i) => incidentCard(i, d)).join("") : base.length ? noMatch() : empty("shield", filters.incidents === "open" ? "No open incidents" : "Nothing here yet", "Lookout checks every app on a schedule and alerts you when something breaks.")}</div>`;
  },
  mount: mountFinder,
};

/** One line per app with something open: how bad, and the first thing to do. */
function actionPanel(d, open) {
  if (!open.length) return "";
  const perApp = new Map();
  for (const i of [...open].sort(byUrgency(d))) {
    if (!perApp.has(i.appId)) perApp.set(i.appId, []);
    perApp.get(i.appId).push(i);
  }
  const rows = [...perApp.entries()].map(([appId, list]) => {
    const top = list[0];
    const p = prioOf(top, d);
    const step = nextSteps(top, d)[0] ?? "Open the incident below.";
    const c = top.kind === "handoff" ? convOf(top, d) : null;
    const go = c ? `<a class="btn sm ${p === "critical" ? "danger" : "primary"}" href="#/chats?c=${esc(c.id)}">${icon("chat")} Reply</a>` : `<button class="btn sm" data-app-pick="${esc(appId)}">Show</button>`;
    return `<div class="action-row ${p}">
      <div class="action-app">${prioBadge(p)}<b>${esc(appName(d, appId))}</b>${list.length > 1 ? `<span class="muted small">+${list.length - 1} more</span>` : ""}</div>
      <div class="action-what"><span class="muted small">${esc(top.kind === "handoff" ? (TOPIC[top.topic ?? c?.handoff?.topic] ?? "Someone") + " · needs a reply" : top.triage?.title ?? KIND[top.kind])}</span><div>${step}</div></div>
      ${go}
    </div>`;
  });
  return `<section class="card action-panel"><div class="card-head"><h3>${icon("zap")} Needs action</h3><span class="sub">${open.length} open · most urgent first</span></div>${rows.join("")}</section>`;
}

function incidentCard(i, d) {
  const t = i.triage;
  const handoff = i.kind === "handoff";
  const c = handoff ? convOf(i, d) : null;
  const p = prioOf(i, d);
  const cls = i.resolvedAt ? "resolved" : `p-${p}`;
  const state = i.resolvedAt
    ? `<span class="badge ok">${icon("check")} ${handoff ? "Handled" : `Resolved after ${dur(i.resolvedAt - i.openedAt)}`}</span>`
    : handoff
      ? `<span class="badge accent"><span class="led"></span>Waiting ${dur(Date.now() - i.openedAt)}</span>`
      : `<span class="badge bad"><span class="led"></span>Open · ${dur(Date.now() - i.openedAt)}</span>`;
  const title = handoff ? `${c?.user ? esc(c.user.name) : "A visitor"} needs a reply` : esc(t?.title ?? KIND[i.kind] ?? i.kind);
  const steps = i.resolvedAt ? [] : nextSteps(i, d);
  const ai = handoff || !t
    ? ""
    : t.by === "model"
      ? `<div class="ai"><div class="ai-head">${icon("sparkles")} Likely cause ${confidence(t.confidence)}</div><p>${esc(t.likely_cause)}</p></div>`
      : `<div class="ai rules"><div class="ai-head">${icon("zap")} Rule-based alert</div><p>The model was unavailable, so this alert came from the monitoring rules alone.</p></div>`;
  const topic = handoff ? i.topic ?? c?.handoff?.topic : null;
  return `<article class="card item ${cls}">
    <div class="item-head"><div class="grow">
      <div class="item-title">${title}</div>
      <div class="item-meta">${i.resolvedAt ? "" : prioBadge(p)}${topic ? `<span class="badge ${topic === "safety" ? "bad" : "outline"}">${esc(TOPIC[topic] ?? topic)}</span>` : ""}<span>${esc(appName(d, i.appId))}</span><span class="sep">·</span><span>${KIND[i.kind] ?? i.kind}</span><span class="sep">·</span><span title="${esc(new Date(i.openedAt).toLocaleString())}">${clock(i.openedAt)}, ${ago(i.openedAt)}</span>${i.held ? `<span class="badge outline">${icon("clock")} held by quiet hours</span>` : ""}</div>
    </div>${state}</div>
    ${t?.user_impact && !handoff ? `<dl class="kv"><dt>Impact</dt><dd>${esc(t.user_impact)}</dd></dl>` : ""}
    ${handoff && c?.handoff ? `<dl class="kv"><dt>Why</dt><dd>${esc(c.handoff.reason)}</dd><dt>Contact</dt><dd>${esc(c.handoff.contact ?? "none given: reply in the chat")}</dd>${c.user ? `<dt>Signed in</dt><dd>${esc([c.user.name, c.user.email, c.user.role].filter(Boolean).join(" · "))}</dd>` : ""}</dl>` : ""}
    <div class="signal">${esc(i.signal)}</div>
    ${steps.length ? `<div class="todo ${p}"><div class="todo-head">${icon("zap")} What to do</div><ol>${steps.map((s) => `<li>${s}</li>`).join("")}</ol>${c ? `<a class="btn sm ${p === "critical" ? "danger" : "primary"}" href="#/chats?c=${esc(c.id)}">${icon("chat")} Open chat and reply</a>` : ""}</div>` : ""}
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
    const base = all.filter((m) => f === "all" || (f === "alerted" && m.alerted) || (f === "suspicious" && m.suspicious) || (f === "digest" && !m.alerted));
    const shown = base.filter((m) => (filters.app ? m.appId === filters.app : true) && matches(m.appId ?? filters.app, m.subject, m.from, m.summary, m.category));
    return `<div class="page-head"><div><h1>Inbox</h1><p>${d.email === "imap" ? "Your mailbox, read-only." : d.email === "demo" ? "Demo mailbox with fictional emails." : "No mailbox connected."} Claude sorts each email; only what matters reaches your phone.</p></div></div>
      <div class="toolbar">${seg("inbox", [["all", "All", all.length], ["alerted", "Alerted", all.filter((m) => m.alerted).length], ["suspicious", "Suspicious", all.filter((m) => m.suspicious).length], ["digest", "In digest", all.filter((m) => !m.alerted).length]])}${finder(d, "Search email…")}</div>
      <div class="list">${shown.length ? shown.map((m) => mailCard(m, d)).join("") : base.length ? noMatch() : empty("inbox", "Inbox is empty", d.demoMode ? "Send a fictional email from the demo on the Overview page." : "New mail is checked every few minutes.")}</div>`;
  },
  mount(el, ctx) {
    mountFinder(el, ctx);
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
      <div class="item-head"><div class="grow"><div class="item-title">${esc(m.subject)}</div>
        <div class="item-meta"><span>${esc(m.from)}</span><span class="sep">·</span><span>${ago(m.receivedAt)}</span></div></div>
        <div class="row" style="justify-content:flex-end"><span class="badge ${urg}">${esc(m.urgency)}</span>${m.alerted ? `<span class="badge outline">${icon("bell")} alerted</span>` : `<span class="badge outline">digest</span>`}</div></div>
      <p style="margin:10px 0 0;color:var(--text-2)">${esc(m.summary)}</p>
      <div class="row" style="margin-top:10px"><span class="badge">${esc(m.category.replace(/_/g, " "))}</span>${m.appId ? `<span class="badge accent">${esc(appName(d, m.appId))}</span>` : ""}${m.by === "rules" ? `<span class="badge outline">rule-based</span>` : ""}</div>
      ${m.suspicious ? `<div class="flag">${icon("alert")}<div><b>Flagged as suspicious.</b> ${esc(m.suspiciousReason ?? "")}. No reply was drafted.</div></div>` : ""}
      ${m.replyDraft ? `<details data-key="draft-${m.id}"><summary>${icon("chevron", "chev")} Draft reply (not sent)</summary><div class="draft">${esc(m.replyDraft)}</div><button class="btn sm" data-copy="${m.id}">${icon("copy")} Copy draft</button></details>` : ""}
    </div></article>`;
}

// ---------- Chats ----------
const waiting = (c) => c.escalated && (c.handoff?.status ?? "waiting") === "waiting";
const chatRank = (c) => (waiting(c) ? PRIO[handoffPrio(c.handoff)].rank : 9);
const lastAt = (c) => c.turns.at(-1)?.at ?? c.startedAt;

export const chats = {
  title: "Chats",
  live: true,
  render(ctx) {
    const d = ctx.data;
    const all = d.conversations;
    const focus = ctx.params.query?.get("c");
    const base = filters.chats === "waiting" ? all.filter(waiting) : filters.chats === "handed" ? all.filter((c) => c.escalated) : all;
    const shown = base
      .filter((c) => c.id === focus || matches(c.appId, appName(d, c.appId), c.user?.name, c.user?.email, c.handoff?.summary, c.handoff?.contact, ...c.turns.map((t) => t.text)))
      .sort((a, b) => (a.id === focus ? -1 : b.id === focus ? 1 : chatRank(a) - chatRank(b) || lastAt(b) - lastAt(a)));
    const note = d.admin
      ? `Reply from here and it appears in the visitor's chat window${d.mail ? "; it is emailed too when they gave an email" : ""}.`
      : "Only admins can reply.";
    return `<div class="page-head"><div><h1>Chats</h1><p>Conversations between your apps' users and their assistant. ${note}</p></div></div>
      <div class="toolbar">${seg("chats", [["all", "All", all.length], ["waiting", "Needs reply", all.filter(waiting).length], ["handed", "Handed to you", all.filter((c) => c.escalated).length]])}${finder(d, "Search chats, names, emails…")}</div>
      <div class="list">${shown.length ? shown.map((c) => chatCard(c, d, c.id === focus)).join("") : base.length ? noMatch() : empty("chat", filters.chats === "waiting" ? "Nobody is waiting" : "No chats yet", d.demoMode ? 'Open the <a href="/demo-shop/" target="_blank" rel="noopener">demo shop</a> and ask its assistant something.' : "Add the widget to an app from Apps &amp; keys.")}</div>`;
  },
  mount(el, ctx) {
    mountFinder(el, ctx);
    const focus = ctx.params.query?.get("c");
    if (focus) setTimeout(() => el.querySelector(`[data-chat="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
    el.addEventListener("input", (e) => {
      const t = e.target.closest("[data-draft]");
      if (t) drafts.set(t.dataset.draft, t.value);
    });
    el.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-reply-send], [data-reply-done]");
      if (!b) return;
      const id = b.dataset.replySend ?? b.dataset.replyDone;
      b.disabled = true;
      try {
        if (b.dataset.replySend !== undefined) {
          const text = (drafts.get(id) ?? "").trim();
          if (!text) throw new Error("Write a reply first.");
          const email = el.querySelector(`[data-email="${CSS.escape(id)}"]`)?.checked ?? false;
          const r = await api(`/api/conversations/${encodeURIComponent(id)}/reply`, { body: { text, email } });
          drafts.delete(id);
          ctx.toast(r.emailed ? `Reply sent to the chat and emailed to ${r.emailed}` : "Reply sent: the visitor sees it in their chat window", "ok", "check");
        } else {
          await api(`/api/conversations/${encodeURIComponent(id)}/done`, { body: {} });
          ctx.toast("Chat marked done", "ok", "check");
        }
        await ctx.refresh();
        ctx.rerender(true);
      } catch (err) {
        ctx.toast(err.message, "bad", "alert");
      } finally {
        b.disabled = false;
      }
    });
  },
};

function chatCard(c, d, focus) {
  const last = c.turns.at(-1);
  const h = c.handoff;
  const p = c.escalated ? handoffPrio(h) : null;
  const status = !c.escalated
    ? `<span class="badge ok">${icon("check")} Answered by AI</span>`
    : h?.status === "done"
      ? `<span class="badge">${icon("check")} Done</span>`
      : h?.status === "replied"
        ? `<span class="badge ok">${icon("check")} You replied</span>`
        : `<span class="badge ${p === "critical" ? "bad" : "accent"}"><span class="led"></span>Needs reply</span>`;
  const cls = c.escalated && waiting(c) ? `handoff p-${p}` : c.escalated ? "handoff" : "";
  const title = h?.summary ?? c.turns[0]?.text ?? "";
  const canEmail = d.mail && ((h?.contact && /@/.test(h.contact)) || c.user?.email);
  const who = (t) => (t.role === "user" ? "" : t.role === "owner" ? `<b>${esc(t.by ?? "Team")} · team</b>` : "");
  const reply = d.admin && c.escalated && h?.status !== "done"
    ? `<div class="reply">
        <textarea class="textarea" data-draft="${esc(c.id)}" rows="3" maxlength="4000" placeholder="Write to ${esc(c.user?.name ?? "the visitor")}… they see it in the chat window on ${esc(appName(d, c.appId))}">${esc(drafts.get(c.id) ?? "")}</textarea>
        <div class="row">
          ${canEmail ? `<label class="small row" style="gap:6px"><input type="checkbox" data-email="${esc(c.id)}" checked> Also email ${esc((h?.contact && /@/.test(h.contact) ? h.contact : c.user?.email) ?? "")}</label>` : ""}
          <span class="spacer"></span>
          <button class="btn sm" data-reply-done="${esc(c.id)}">${icon("check")} Mark done</button>
          <button class="btn sm primary" data-reply-send="${esc(c.id)}">${icon("send")} Send reply</button>
        </div>
      </div>`
    : "";
  return `<article class="card item ${cls} ${focus ? "focus" : ""}" data-chat="${esc(c.id)}">
    <div class="item-head"><div class="grow"><div class="item-title">${esc(title.slice(0, 160))}</div>
      <div class="item-meta">${p ? prioBadge(p) : ""}${h?.topic ? `<span class="badge ${h.topic === "safety" ? "bad" : "outline"}">${esc(TOPIC[h.topic] ?? h.topic)}</span>` : ""}<span>${esc(appName(d, c.appId))}</span>${c.user ? `<span class="sep">·</span><span title="Signed in${c.user.role ? ` as ${esc(c.user.role)}` : ""}">${icon("user")} ${esc(c.user.name)}${c.user.email ? ` (${esc(c.user.email)})` : ""}</span>` : `<span class="sep">·</span><span class="faint">not signed in</span>`}<span class="sep">·</span><span>${c.turns.length} messages</span><span class="sep">·</span><span>${last ? ago(last.at) : ""}</span></div></div>
      ${status}</div>
    ${h ? `<dl class="kv"><dt>Why</dt><dd>${esc(h.reason)}</dd><dt>Contact</dt><dd>${esc(h.contact ?? "none given: reply in the chat")}</dd></dl>` : ""}
    <details data-key="chat-${c.id}" ${focus || (waiting(c) && p === "critical") ? "open" : ""}><summary>${icon("chevron", "chev")} Show conversation</summary>
      <div class="transcript">${c.turns.map((t) => `<div class="msg ${t.role}">${who(t)}${esc(t.text)}</div>`).join("")}</div></details>
    ${reply}
  </article>`;
}

/** App picker and search: filter in place, keeping the cursor in the search box. */
function mountFinder(el, ctx) {
  el.addEventListener("change", (e) => {
    const s = e.target.closest("[data-app-filter]");
    if (!s) return;
    filters.app = s.value;
    ctx.rerender(true);
  });
  el.addEventListener("click", (e) => {
    const b = e.target.closest("[data-app-pick]");
    if (!b) return;
    filters.app = b.dataset.appPick;
    ctx.rerender(true);
  });
  el.addEventListener("input", (e) => {
    const q = e.target.closest("[data-search]");
    if (!q) return;
    filters.q = q.value;
    const pos = q.selectionStart;
    ctx.rerender(true);
    const again = el.querySelector("[data-search]");
    again?.focus();
    again?.setSelectionRange(pos, pos);
  });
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

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
function dur(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Alerts are built by the server with untrusted parts escaped; keep only its few formatting tags. */
function safeHtml(html) {
  const t = document.createElement("template");
  t.innerHTML = String(html ?? "");
  const clean = (node) => {
    for (const c of [...node.childNodes]) {
      if (c.nodeType === 3) continue;
      if (c.nodeType === 1 && ["B", "I", "CODE"].includes(c.tagName)) {
        for (const a of [...c.attributes]) c.removeAttribute(a.name);
        clean(c);
      } else c.replaceWith(document.createTextNode(c.textContent ?? ""));
    }
  };
  clean(t.content);
  const div = document.createElement("div");
  div.append(t.content);
  return div.innerHTML;
}

let data = null;
let tab = "incidents";
let lastAlertAt = null; // newest alert seen, for toasts
const sent = []; // phone-panel messages typed here and their replies
const open = new Set(); // <details> the user opened, kept across refreshes

async function load() {
  try {
    const r = await fetch("/api/overview");
    if (!r.ok) return;
    data = await r.json();
    toastNew();
    render();
  } catch {
    $("#refreshed").textContent = "offline, retrying…";
  }
}

function appHealth(a, openInc) {
  const mine = openInc.filter((i) => i.appId === a.id && i.kind !== "handoff");
  if (!a.monitored) return { cls: "idle", text: "Not monitored" };
  if (!a.checks.length) return { cls: "idle", text: "Waiting for first check" };
  if (mine.some((i) => i.kind === "down")) {
    // "Down" only when every HTTP check is failing right now; otherwise part of the app still works.
    const latest = new Map();
    for (const c of a.checks) if (c.status !== null || !c.ok) latest.set(c.check, c);
    const allFailing = [...latest.values()].every((c) => !c.ok);
    return allFailing ? { cls: "down", text: "Down", mine } : { cls: "warn", text: "Degraded", mine };
  }
  if (mine.length) return { cls: "warn", text: "Degraded", mine };
  return { cls: "up", text: "Operational", mine };
}

function sparkline(checks) {
  // One point per check round of the first HTTP check, oldest first.
  const name = checks.find((c) => c.status !== null || !c.ok)?.check;
  const pts = checks.filter((c) => c.check === name).slice(-48);
  if (pts.length < 2) return "";
  const W = 240, H = 40;
  const max = Math.max(300, ...pts.map((p) => p.ms ?? 0));
  const x = (i) => (i / (pts.length - 1)) * W;
  const y = (ms) => H - 3 - ((ms ?? 0) / max) * (H - 8);
  const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.ok ? p.ms : 0).toFixed(1)}`).join(" ");
  const step = W / (pts.length - 1);
  const fails = pts
    .map((p, i) => (p.ok ? "" : `<rect class="fail" x="${(x(i) - step / 2).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="${H}"/><rect class="fail-top" x="${(x(i) - step / 2).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="3"/>`))
    .join("");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Response time of the last ${pts.length} checks">
    ${fails}<polygon class="area" points="0,${H} ${line} ${W},${H}"/><polyline class="line" points="${line}"/></svg>`;
}

function render() {
  const d = data;
  const openInc = d.incidents.filter((i) => !i.resolvedAt);
  const problems = openInc.filter((i) => i.kind !== "handoff");
  const handoffs = openInc.filter((i) => i.kind === "handoff");

  // Overall banner
  const ov = $("#overall");
  const critical = problems.some((i) => i.triage?.severity === "critical");
  ov.className = "overall " + (problems.length ? (critical ? "bad" : "warn") : "");
  ov.innerHTML = `<span class="pulse"></span>${
    problems.length ? `${problems.length} open incident${problems.length > 1 ? "s" : ""}` : "All systems operational"
  }${handoffs.length ? ` · ${handoffs.length} user${handoffs.length > 1 ? "s" : ""} waiting` : ""}`;

  $("#chips").innerHTML = [
    [`Claude · ${d.model}`, d.modelReady, d.modelReady ? "Diagnoses, chat and triage on" : "No key: rule-based alerts, chat offline"],
    [d.telegram ? "Telegram connected" : "Telegram not connected", d.telegram, "Alerts also go to the phone"],
    [d.email === "imap" ? "Mailbox connected" : d.email === "demo" ? "Demo mailbox" : "Mailbox off", d.email !== "off", "Inbox triage"],
  ].map(([t, on, title]) => `<span class="chip ${on ? "on" : ""}" title="${esc(title)}"><i></i>${esc(t)}</span>`).join("");

  // KPIs
  const monitored = d.apps.filter((a) => a.monitored && a.checks.length);
  const up = monitored.filter((a) => appHealth(a, openInc).cls === "up").length;
  const day = Date.now() - 86400_000;
  const mails = d.emails.filter((m) => m.receivedAt > day);
  const chats = d.conversations.filter((c) => c.startedAt > day);
  const httpAll = d.apps.flatMap((a) => a.checks.filter((c) => c.status !== null || !c.ok));
  const uptime = httpAll.length ? (httpAll.filter((c) => c.ok).length / httpAll.length) * 100 : null;
  $("#kpis").innerHTML = [
    { label: "Apps healthy", value: `${up}<small> / ${monitored.length || d.apps.length}</small>`, hint: `${d.apps.length} apps connected` },
    { label: "Open incidents", value: problems.length, hint: `${d.incidents.filter((i) => i.kind !== "handoff" && i.openedAt > day).length} in the last 24 h`, bad: problems.length > 0 },
    { label: "Uptime (recorded)", value: uptime === null ? "–" : `${uptime.toFixed(uptime === 100 ? 0 : 1)}<small>%</small>`, hint: `${httpAll.length} checks` },
    { label: "Emails triaged", value: mails.length, hint: `${mails.filter((m) => m.alerted).length} alerted · ${mails.filter((m) => m.suspicious).length} suspicious` },
    { label: "Chats answered", value: chats.length, hint: `${chats.filter((c) => c.escalated).length} handed to me` },
  ].map((k) => `<div class="kpi ${k.bad ? "bad" : ""}"><div class="label">${k.label}</div><div class="value">${k.value}</div><div class="hint">${k.hint}</div></div>`).join("");

  // Demo bar
  $("#demo").hidden = !d.demoMode;
  $("#chaos").textContent = d.chaos === "ok" ? "working normally" : d.chaos;
  if (d.demoMode && !$("#demoEmails").children.length)
    $("#demoEmails").innerHTML = d.demoEmails.map((l, i) => `<button class="btn ghost" data-email="${i}">${esc(l)}</button>`).join("");

  // Apps
  $("#refreshed").textContent = `updated ${clock(Date.now())}`;
  $("#apps").innerHTML = d.apps.map((a) => {
    const h = appHealth(a, openInc);
    const http = a.checks.filter((c) => c.status !== null || !c.ok);
    const last = a.checks.at(-1);
    const lastHttp = http.at(-1);
    const upPct = http.length ? Math.round((http.filter((c) => c.ok).length / http.length) * 1000) / 10 : null;
    const cert = [...a.checks].reverse().find((c) => /expires in/.test(c.detail));
    const certDays = cert ? Number(cert.detail.match(/-?\d+/)?.[0]) : null;
    return `<div class="card">
      <div class="app-top"><span class="status-dot ${h.cls}"></span><span class="app-name" title="${esc(a.name)}">${esc(a.name)}</span>
        ${a.muted ? '<span class="tag">🔕 muted</span>' : ""}<span class="app-state ${h.cls}">${h.text}</span></div>
      <div class="app-desc">${esc(a.description)}</div>
      ${(h.mine ?? []).map((i) => `<div class="app-problem">● ${esc(i.triage?.title ?? i.kind)}</div>`).join("")}
      ${a.checks.length ? `<div class="stats">
        <div class="stat"><b>${upPct ?? "–"}${upPct !== null ? "%" : ""}</b><span>uptime</span></div>
        <div class="stat"><b>${lastHttp?.ms ?? "–"}${lastHttp?.ms != null ? " ms" : ""}</b><span>response</span></div>
        <div class="stat"><b>${a.errors5m}</b><span>errors (5 min)</span></div>
        <div class="stat"><b>${certDays !== null ? `${certDays} d` : last ? ago(last.at).replace(" ago", "") : "–"}</b><span>${certDays !== null ? "cert left" : "last check"}</span></div>
      </div>${sparkline(a.checks)}` : ""}
    </div>`;
  }).join("");

  // Tabs
  const counts = { incidents: openInc.length, emails: d.emails.filter((m) => m.alerted).length, chats: d.conversations.length };
  $("#c-incidents").textContent = counts.incidents;
  $("#c-incidents").classList.toggle("hot", problems.length > 0);
  $("#c-emails").textContent = d.emails.length;
  $("#c-chats").textContent = counts.chats;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  $("#panel").innerHTML = tab === "incidents" ? incidentsHtml(d) : tab === "emails" ? emailsHtml(d) : chatsHtml(d);
  document.querySelectorAll("#panel details[data-key]").forEach((el) => {
    if (open.has(el.dataset.key)) el.open = true;
  });

  renderPhone(d);
}

function confidence(c) {
  const n = { low: 1, medium: 2, high: 3 }[c] ?? 0;
  return `<span class="conf">${c} confidence <i class="${n >= 1 ? "on" : ""}"></i><i class="${n >= 2 ? "on" : ""}"></i><i class="${n >= 3 ? "on" : ""}"></i></span>`;
}

function incidentsHtml(d) {
  if (!d.incidents.length) return `<div class="empty"><b>No incidents</b>Lookout checks every app on a schedule and will alert you here and on your phone.</div>`;
  const appName = Object.fromEntries(d.apps.map((a) => [a.id, a.name]));
  return d.incidents.slice(0, 12).map((i) => {
    const t = i.triage;
    const handoff = i.kind === "handoff";
    const cls = i.resolvedAt ? "resolved" : handoff ? "handoff" : t?.severity ?? "";
    const state = i.resolvedAt
      ? `<span class="tag ok">Resolved after ${dur(i.resolvedAt - i.openedAt)}</span>`
      : handoff ? '<span class="tag accent">User waiting</span>' : `<span class="tag bad">Open ${dur(Date.now() - i.openedAt)}</span>`;
    const ai = !t
      ? ""
      : t.by === "model"
        ? `<div class="ai"><div class="ai-head">✦ Claude's diagnosis ${confidence(t.confidence)}</div>
            <p>${esc(t.likely_cause)}</p>
            ${t.first_steps.length ? `<ol>${t.first_steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}</div>`
        : `<div class="ai rules"><div class="ai-head">Rule-based alert</div><p>The model was unavailable, so this alert was sent from the monitoring rules alone.</p></div>`;
    return `<div class="card inc ${cls}">
      <div class="inc-head"><div><div class="inc-title">${esc(t?.title ?? (handoff ? "A user asked for you" : i.kind))}</div>
        <div class="inc-meta">${esc(appName[i.appId] ?? i.appId)} · ${clock(i.openedAt)} (${ago(i.openedAt)})${t ? ` · ${t.severity}` : ""}</div></div>${state}</div>
      ${t?.user_impact ? `<div class="impact"><b>Impact:</b> ${esc(t.user_impact)}</div>` : ""}
      <div class="signal">${esc(i.signal)}</div>
      ${ai}
    </div>`;
  }).join("");
}

const AVATAR_COLORS = ["#4f46e5", "#0891b2", "#059669", "#d97706", "#db2777", "#7c3aed"];
function emailsHtml(d) {
  if (!d.emails.length) return `<div class="empty"><b>Inbox is empty</b>${d.demoMode ? "Use step 3 above to send a fictional email." : "New mail is checked every few minutes."}</div>`;
  return d.emails.slice(0, 15).map((m) => {
    const name = m.from.replace(/<.*>/, "").trim() || m.from;
    const color = AVATAR_COLORS[[...name].reduce((s, c) => s + c.charCodeAt(0), 0) % AVATAR_COLORS.length];
    const urg = { urgent: "bad", normal: "warn", low: "" }[m.urgency];
    return `<div class="card mail ${m.suspicious ? "sus" : ""}">
      <div class="avatar" style="background:${m.suspicious ? "#dc2626" : color}">${m.suspicious ? "!" : esc(name[0]?.toUpperCase() ?? "?")}</div>
      <div>
        <div class="mail-head"><div><div class="mail-subject">${esc(m.subject)}</div><div class="mail-from">${esc(m.from)} · ${ago(m.receivedAt)}</div></div>
          <div style="text-align:right"><span class="tag ${urg}">${esc(m.urgency)}</span><br><span class="muted small">${m.alerted ? "alerted" : "in digest"}</span></div></div>
        <div class="mail-summary">${esc(m.summary)}</div>
        <div style="margin-top:6px"><span class="tag">${esc(m.category.replace(/_/g, " "))}</span> ${m.appId ? `<span class="tag accent">${esc(m.appId)}</span>` : ""}</div>
        ${m.suspicious ? `<div class="flag">⚠️ <b>Flagged as suspicious.</b> ${esc(m.suspiciousReason ?? "")} No reply was drafted.</div>` : ""}
        ${m.replyDraft ? `<details data-key="draft-${m.id}"><summary>Draft reply (not sent)</summary><div class="draft">${esc(m.replyDraft)}</div>
          <button class="btn" data-copy="${m.id}">Copy draft</button></details>` : ""}
      </div></div>`;
  }).join("");
}

function chatsHtml(d) {
  if (!d.conversations.length) return `<div class="empty"><b>No chats yet</b>Open the <a href="/demo-shop/" target="_blank" rel="noopener">demo shop</a> and ask its assistant something.</div>`;
  const appName = Object.fromEntries(d.apps.map((a) => [a.id, a.name]));
  return d.conversations.slice(0, 10).map((c) => `<div class="card">
    <div class="inc-head"><div><div class="mail-subject">${esc(c.turns[0]?.text.slice(0, 90) ?? "")}</div>
      <div class="inc-meta">${esc(appName[c.appId] ?? c.appId)} · ${ago(c.startedAt)} · ${c.turns.length} messages</div></div>
      ${c.escalated ? '<span class="tag accent">Handed to me</span>' : '<span class="tag ok">Answered</span>'}</div>
    <details data-key="chat-${c.id}"><summary>Show conversation</summary>
      <div class="transcript">${c.turns.map((t) => `<div class="msg ${t.role}">${esc(t.text)}</div>`).join("")}</div></details>
  </div>`).join("");
}

function renderPhone(d) {
  const log = $("#alerts");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  $("#tg").textContent = d.telegram ? "online · also on Telegram" : "online · Telegram not connected";
  const items = [
    ...d.alerts.map((a) => ({ at: a.at, html: safeHtml(a.text), me: false, buttons: a.buttons ?? [] })),
    ...sent,
  ].sort((a, b) => a.at - b.at).slice(-40);
  log.innerHTML = items.length
    ? items.map((m) => `<div class="bubble ${m.me ? "me" : ""}">${m.html}<time>${clock(m.at)}</time></div>${
        m.buttons?.length ? `<div class="bubble-buttons">${m.buttons.map((b) => `<button data-cmd="${esc(b.data)}">${esc(b.text)}</button>`).join("")}</div>` : ""
      }`).join("")
    : `<div class="phone-empty">No alerts yet.<br>Quiet is good.</div>`;
  if (atBottom || !renderPhone.done) log.scrollTop = log.scrollHeight;
  renderPhone.done = true;
}

function toastNew() {
  const newest = data.alerts.at(-1)?.at ?? 0;
  if (lastAlertAt !== null && newest > lastAlertAt) {
    for (const a of data.alerts.filter((x) => x.at > lastAlertAt).slice(-3)) {
      const text = a.text.replace(/<[^>]+>/g, "").split("\n").find((l) => l.trim()) ?? "New alert";
      const el = document.createElement("div");
      el.className = "toast";
      el.innerHTML = `<span>📱</span><span>${esc(text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"))}</span>`;
      $("#toasts").append(el);
      setTimeout(() => el.classList.add("leave"), 4500);
      setTimeout(() => el.remove(), 5000);
    }
  }
  lastAlertAt = newest;
}

async function runCommand(command) {
  sent.push({ at: Date.now(), html: esc(command), me: true });
  renderPhone(data);
  $("#alerts").scrollTop = $("#alerts").scrollHeight;
  const r = await fetch("/api/command", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command }) });
  const j = await r.json();
  sent.push({ at: Date.now(), html: safeHtml(j.reply), me: false });
  renderPhone(data);
  $("#alerts").scrollTop = $("#alerts").scrollHeight;
  if (/^\/(un)?mute/.test(command)) load();
}

document.addEventListener("toggle", (e) => {
  const el = e.target;
  if (el.matches?.("details[data-key]")) el.open ? open.add(el.dataset.key) : open.delete(el.dataset.key);
}, true);

document.addEventListener("click", async (e) => {
  const tabBtn = e.target.closest(".tab");
  if (tabBtn) {
    tab = tabBtn.dataset.tab;
    render();
    return;
  }
  const cmd = e.target.closest("[data-cmd]");
  if (cmd) return runCommand(cmd.dataset.cmd);
  const copy = e.target.closest("[data-copy]");
  if (copy) {
    const m = data.emails.find((x) => x.id === copy.dataset.copy);
    await navigator.clipboard.writeText(m?.replyDraft ?? "");
    copy.textContent = "Copied ✓";
    return;
  }
  const b = e.target.closest("button[data-chaos], button[data-email]");
  if (!b) return;
  b.disabled = true;
  const label = b.textContent;
  b.textContent = b.dataset.email ? "Triaging…" : "Checking…";
  try {
    if (b.dataset.chaos) {
      await fetch("/api/demo/chaos", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: b.dataset.chaos }) });
      tab = "incidents";
    } else {
      await fetch("/api/demo/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ index: Number(b.dataset.email) }) });
      tab = "emails";
    }
  } finally {
    b.disabled = false;
    b.textContent = label;
    load();
  }
});

$("#cmd").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#cmd input");
  const command = input.value.trim();
  if (!command) return;
  input.value = "";
  runCommand(command);
});

load();
setInterval(load, 4000);

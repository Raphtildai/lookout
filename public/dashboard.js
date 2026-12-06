const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};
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

const sent = []; // commands typed in the phone panel and their replies
let data = null;

async function load() {
  const r = await fetch("/api/overview");
  if (!r.ok) return;
  data = await r.json();
  render();
}

function render() {
  const d = data;
  $("#chips").innerHTML = [
    [`Model: ${d.model}`, d.modelReady],
    ["Telegram", d.telegram],
    [`Email: ${d.email}`, d.email !== "off"],
    ["Demo mode", d.demoMode],
  ].map(([t, on]) => `<span class="chip ${on ? "on" : "off"}">${esc(t)}</span>`).join("");
  $("#tg").textContent = d.telegram ? "· also on Telegram" : "· Telegram not connected";

  const openByApp = {};
  for (const i of d.incidents) if (!i.resolvedAt && i.kind !== "handoff") (openByApp[i.appId] ??= []).push(i);
  $("#apps").innerHTML = d.apps.map((a) => {
    const open = openByApp[a.id] ?? [];
    const cls = open.some((i) => i.kind === "down") ? "down" : open.length ? "warn" : a.checks.length ? "up" : "";
    const http = a.checks.filter((c) => c.status !== null || !c.ok).slice(-30);
    const max = Math.max(500, ...http.map((c) => c.ms ?? 0));
    const lastMs = http.at(-1)?.ms;
    return `<div class="card">
      <div class="app-head"><div><span class="dot ${cls}"></span><b>${esc(a.name)}</b>${a.muted ? '<span class="tag">muted</span>' : ""}</div>
      <span class="muted small">${a.checks.length ? `${lastMs ?? "–"} ms · ${a.errors5m} errors/5 min` : "not checked yet"}</span></div>
      ${open.map((i) => `<div class="small" style="margin-top:6px;color:var(--bad)">${esc(i.triage?.title ?? i.kind)}</div>`).join("")}
      <div class="spark" title="Last checks: height = response time, red = failed">${http.map((c) => `<i class="${c.ok ? ((c.ms ?? 0) > 1500 ? "slow" : "") : "fail"}" style="height:${Math.max(8, ((c.ms ?? 0) / max) * 100)}%"></i>`).join("")}</div>
    </div>`;
  }).join("");

  $("#demo").hidden = !d.demoMode;
  $("#chaos").textContent = d.chaos;
  if (d.demoMode && !$("#demoEmails").children.length)
    $("#demoEmails").innerHTML = d.demoEmails.map((l, i) => `<button class="ghost" data-email="${i}">${esc(l)}</button>`).join("");

  $("#incidents").innerHTML = d.incidents.length ? d.incidents.slice(0, 8).map((i) => {
    const t = i.triage;
    return `<div class="card inc ${i.resolvedAt ? "resolved" : t?.severity ?? ""}">
      <div class="app-head"><b>${esc(t?.title ?? (i.kind === "handoff" ? "User handed off to you" : i.kind))}</b>
      <span>${i.resolvedAt ? '<span class="tag ok">resolved</span>' : '<span class="tag bad">open</span>'}<span class="tag">${esc(i.appId)}</span></span></div>
      <div class="small muted">${ago(i.openedAt)} · ${esc(i.signal)}</div>
      ${t ? `<div class="small" style="margin-top:6px">${t.by === "model" ? `<b>Likely cause</b> <span class="tag">${esc(t.confidence)} confidence</span>: ${esc(t.likely_cause)}` : "<i>Rule-based alert (model unavailable)</i>"}</div>
      ${t.first_steps.length ? `<ol class="small">${t.first_steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}` : ""}
    </div>`;
  }).join("") : '<div class="empty">No incidents yet.</div>';

  $("#emails").innerHTML = d.emails.length ? d.emails.slice(0, 8).map((m) => `
    <div class="card mail ${m.suspicious ? "sus" : ""}">
      <div class="app-head"><b>${esc(m.subject)}</b><span>
        <span class="tag ${m.urgency === "urgent" ? "bad" : m.urgency === "normal" ? "warn" : ""}">${esc(m.urgency)}</span>
        ${m.alerted ? '<span class="tag">alerted</span>' : '<span class="tag">digest</span>'}</span></div>
      <div class="small muted">${esc(m.from)} · ${esc(m.category.replace(/_/g, " "))}${m.appId ? ` · ${esc(m.appId)}` : ""}</div>
      <div class="small" style="margin-top:6px">${esc(m.summary)}</div>
      ${m.suspicious ? `<div class="small" style="color:var(--bad);margin-top:4px">⚠️ ${esc(m.suspiciousReason ?? "suspicious")}</div>` : ""}
      ${m.replyDraft ? `<details><summary>Draft reply (not sent)</summary><pre>${esc(m.replyDraft)}</pre></details>` : ""}
    </div>`).join("") : '<div class="empty">No emails processed yet.</div>';

  $("#chats").innerHTML = d.conversations.length ? d.conversations.slice(0, 6).map((c) => `
    <div class="card"><div class="app-head"><b>${esc(c.appId)}</b><span>${c.escalated ? '<span class="tag warn">handed to owner</span>' : ""}<span class="tag">${c.turns.length} messages</span></span></div>
    <details><summary>${esc(c.turns[0]?.text.slice(0, 80) ?? "")}</summary>${c.turns.map((t) => `<pre><b>${t.role === "user" ? "Visitor" : "Assistant"}:</b> ${esc(t.text)}</pre>`).join("")}</details></div>`).join("") : '<div class="empty">No chats yet. Open the demo shop and ask something.</div>';

  const items = [
    ...d.alerts.map((a) => ({ at: a.at, html: safeHtml(a.text), me: false })),
    ...sent.map((s) => ({ ...s })),
  ].sort((a, b) => b.at - a.at);
  $("#alerts").innerHTML = items.length
    ? items.map((m) => `<div class="bubble ${m.me ? "me" : ""}">${m.html}<time>${new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></div>`).join("")
    : '<div class="bubble">No alerts yet. Quiet is good.</div>';
}

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-chaos], button[data-email]");
  if (!b) return;
  b.disabled = true;
  try {
    if (b.dataset.chaos) {
      $("#chaos").textContent = b.dataset.chaos + " (checking…)";
      await fetch("/api/demo/chaos", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: b.dataset.chaos }) });
    } else {
      await fetch("/api/demo/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ index: Number(b.dataset.email) }) });
    }
  } finally {
    b.disabled = false;
    load();
  }
});

$("#cmd").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#cmd input");
  const command = input.value.trim();
  if (!command) return;
  input.value = "";
  sent.push({ at: Date.now(), html: esc(command), me: true });
  render();
  const r = await fetch("/api/command", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command }) });
  const j = await r.json();
  sent.push({ at: Date.now() + 1, html: safeHtml(j.reply), me: false });
  render();
});

load();
setInterval(load, 4000);

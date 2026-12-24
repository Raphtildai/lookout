import { bars, certDays, health, lastLatency, openIncidents, problems, serverReadings, sparkline, uptime } from "../health.js";
import { ago, api, esc, icon } from "../util.js";

export const title = "Overview";
export const live = true;

export function render(ctx) {
  const d = ctx.data;
  const probs = problems(d);
  const waiting = openIncidents(d).filter((i) => i.kind === "handoff");
  const critical = probs.some((i) => i.triage?.severity === "critical");
  const heroCls = probs.length ? (critical ? "bad" : "warn") : "";
  const heroTitle = probs.length ? `${probs.length} open incident${probs.length > 1 ? "s" : ""}` : "All systems operational";
  const heroText = probs.length
    ? probs.slice(0, 2).map((i) => esc(i.triage?.title ?? i.kind)).join(" · ")
    : `Watching ${d.apps.filter((a) => a.monitored).length} apps. Nothing needs you right now.`;

  const day = Date.now() - 86400_000;
  const mails = d.emails.filter((m) => m.receivedAt > day);
  const chats = d.conversations.filter((c) => c.startedAt > day);
  const web = d.apps.filter((a) => a.type === "web" && a.monitored && a.checks.length);
  const healthy = web.filter((a) => health(a, d).cls === "up").length;
  const allHttp = web.flatMap((a) => [uptime(a)].filter((x) => x !== null));
  const avgUp = allHttp.length ? allHttp.reduce((s, x) => s + x, 0) / allHttp.length : null;

  const kpis = [
    { ico: "apps", label: "Apps healthy", value: `${healthy}<small> / ${web.length}</small>`, hint: `${d.apps.length} registered` },
    { ico: "alert", label: "Open incidents", value: probs.length, hint: `${d.incidents.filter((i) => i.kind !== "handoff" && i.openedAt > day).length} in the last 24 h`, bad: probs.length > 0 },
    { ico: "activity", label: "Uptime", value: avgUp === null ? "–" : `${avgUp.toFixed(avgUp >= 99.95 ? 0 : 1)}<small>%</small>`, hint: "across recorded checks" },
    { ico: "inbox", label: "Emails triaged", value: mails.length, hint: `${mails.filter((m) => m.alerted).length} alerted · ${mails.filter((m) => m.suspicious).length} suspicious` },
    { ico: "chat", label: "Chats answered", value: chats.length, hint: `${chats.filter((c) => c.escalated).length} handed to you${waiting.length ? ` · ${waiting.length} waiting` : ""}` },
  ];

  return `
    <div class="page-head"><div><h1>Overview</h1><p class="hub-about">${esc(d.hub?.description || "Everything Lookout is watching, in one place.")}</p></div>
      <div class="row">${d.admin ? `<a class="btn" href="#/apps">${icon("plus")} Register an app</a>` : ""}<button class="btn primary" data-open-bot>${icon("bell")} Open bot</button></div></div>

    <div class="grid">
      <section class="card hero ${heroCls}">
        <div class="hero-ico">${icon(probs.length ? "alert" : "shield")}</div>
        <div><h2>${heroTitle}</h2><p>${heroText}</p></div>
        <div class="spacer"></div>
        ${probs.length ? `<a class="btn" href="#/incidents">View incidents ${icon("chevron")}</a>` : ""}
      </section>

      <section class="kpis">${kpis.map((k) => `<div class="card kpi ${k.bad ? "bad" : ""}"><div class="label">${icon(k.ico)}${k.label}</div><div class="value">${k.value}</div><div class="hint">${k.hint}</div></div>`).join("")}</section>

      ${d.demoMode ? demoCard(d) : ""}

      <div class="two-col">
        <section class="card">
          <div class="card-head"><h3>App health</h3><a class="small" href="#/apps">${d.admin ? "Manage apps" : "All apps"}</a></div>
          <div class="tiles">${d.apps.map((a) => tile(a, d)).join("")}</div>
        </section>
        <section class="card">
          <div class="card-head"><h3>Recent activity</h3><span class="sub">last 24 hours</span></div>
          ${activity(d)}
        </section>
      </div>
    </div>`;
}

function tile(a, d) {
  const h = health(a, d);
  if (a.type === "server") {
    const r = serverReadings(a);
    const val = (k) => (r[k] ? esc(r[k].detail) : "–");
    return `<a class="tile" href="#/apps/${a.id}"><div class="tile-top"><span class="sdot ${h.cls}"></span>${icon("server")}<span class="tile-name">${esc(a.name)}</span><span class="small muted">${h.label}</span></div>
      <div class="tile-meta"><span>Your apps: CPU <b>${val("cpu")}</b></span><span>Memory <b>${val("memory")}</b></span></div>
      <div class="tile-meta"><span>Files <b>${val("files")}</b></span></div>
      <div class="tile-meta"><span>Disk <b>${val("disk")}</b></span><span title="The whole shared machine, other accounts included. Never alerts.">Server load <b>${val("load")}</b></span></div>
      ${h.mine.map((i) => `<div class="tile-problem">${esc(i.triage?.title ?? i.kind)}</div>`).join("")}</a>`;
  }
  const up = uptime(a);
  const ms = lastLatency(a);
  const cert = certDays(a);
  return `<a class="tile" href="#/apps/${a.id}">
    <div class="tile-top"><span class="sdot ${h.cls}"></span><span class="tile-name">${esc(a.name)}</span><span class="small muted">${h.label}</span></div>
    <div class="tile-meta"><span>Uptime <b>${up ?? "–"}${up !== null ? "%" : ""}</b></span><span>Latency <b>${ms ?? "–"}${ms !== null ? " ms" : ""}</b></span>${cert !== null ? `<span>Cert <b>${cert} d</b></span>` : ""}${a.errors5m ? `<span>Errors <b>${a.errors5m}</b></span>` : ""}</div>
    ${h.mine.map((i) => `<div class="tile-problem">${esc(i.triage?.title ?? i.kind)}</div>`).join("")}
    ${a.monitored ? sparkline(a) : ""}
  </a>`;
}

function activity(d) {
  const day = Date.now() - 86400_000;
  const items = [
    ...d.incidents.filter((i) => i.openedAt > day).map((i) => ({
      at: i.resolvedAt ?? i.openedAt,
      ico: i.kind === "handoff" ? "chat" : i.resolvedAt ? "check" : "alert",
      cls: i.kind === "handoff" ? (i.priority === "critical" && !i.resolvedAt ? "bad" : "accent") : i.resolvedAt ? "ok" : i.triage?.severity === "critical" ? "bad" : "warn",
      title: i.kind === "handoff" ? `${i.priority === "critical" ? "Critical: a" : "A"} user needs a reply` : `${i.resolvedAt ? "Resolved: " : ""}${i.triage?.title ?? i.kind}`,
      sub: d.apps.find((a) => a.id === i.appId)?.name ?? i.appId,
      href: i.kind === "handoff" ? (i.conversationId ? `#/chats?c=${i.conversationId}` : "#/chats") : "#/incidents",
    })),
    ...d.emails.filter((m) => m.receivedAt > day).map((m) => ({
      at: m.receivedAt,
      ico: "mail",
      cls: m.suspicious ? "bad" : m.urgency === "urgent" ? "warn" : "",
      title: m.subject,
      sub: `${m.suspicious ? "Suspicious · " : ""}${m.urgency} · ${m.from.replace(/<.*>/, "").trim()}`,
      href: "#/inbox",
    })),
  ].sort((a, b) => b.at - a.at).slice(0, 9);
  if (!items.length) return `<div class="empty"><div class="empty-ico">${icon("activity")}</div><b>Quiet so far</b>Incidents, emails and handoffs will show up here.</div>`;
  return `<ul class="feed">${items.map((x) => `<li><span class="feed-ico ${x.cls}">${icon(x.ico)}</span><a class="feed-body" href="${x.href}" style="color:inherit;text-decoration:none"><div class="feed-title">${esc(x.title)}</div><div class="feed-sub">${esc(x.sub)}</div></a><span class="small faint">${ago(x.at)}</span></li>`).join("")}</ul>`;
}

function demoCard(d) {
  return `<section class="card demo">
    <div class="demo-head"><span class="badge accent">${icon("play")} Live demo</span><b>Break something and watch Lookout react</b><span class="spacer"></span><span class="small muted">Demo shop: <b>${d.chaos === "ok" ? "working normally" : esc(d.chaos)}</b></span></div>
    <div class="demo-steps">
      <div class="demo-step"><b>Break the demo shop</b><p>Lookout notices within seconds.</p>
        <div class="row"><button class="btn sm danger" data-chaos="errors">Break checkout</button><button class="btn sm" data-chaos="slow">Slow it down</button><button class="btn sm" data-chaos="down">Take it down</button><button class="btn sm" data-chaos="ok">${icon("check")} Fix</button></div></div>
      <div class="demo-step"><b>Watch the bot</b><p>One alert with Claude's diagnosis, then "Resolved" after the fix.</p><button class="btn sm" data-open-bot>${icon("bell")} Open bot</button></div>
      <div class="demo-step"><b>Send an email</b><p>Fictional emails, triaged by Claude.</p>
        <div class="row">${d.demoEmails.map((l, i) => `<button class="btn sm" data-email="${i}">${esc(l)}</button>`).join("")}</div></div>
      <div class="demo-step"><b>Chat with the shop</b><p>Ask about delivery, then say you were charged twice.</p><a class="btn sm" href="/demo-shop/" target="_blank" rel="noopener">Open Kahawa Beans ${icon("external")}</a></div>
    </div></section>`;
}

export function mount(el, ctx) {
  el.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-chaos], [data-email], [data-open-bot]");
    if (!b) return;
    if (b.dataset.openBot !== undefined) return ctx.openDrawer();
    const label = b.innerHTML;
    b.disabled = true;
    b.textContent = b.dataset.email ? "Triaging…" : "Checking…";
    try {
      if (b.dataset.chaos) {
        if (b.dataset.chaos !== "ok") ctx.openDrawer();
        await api("/api/demo/chaos", { body: { mode: b.dataset.chaos } });
      } else {
        await api("/api/demo/email", { body: { index: Number(b.dataset.email) } });
        ctx.openDrawer();
      }
    } catch (err) {
      ctx.toast(err.message, "bad");
    } finally {
      b.disabled = false;
      b.innerHTML = label;
      ctx.refresh();
    }
  });
}


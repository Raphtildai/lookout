import { $, api, clock, esc, icon, safeHtml, toast } from "./util.js";
import { problems } from "./health.js";
import * as overview from "./views/overview.js";
import { chats, inbox, incidents, onFilterClick } from "./views/feeds.js";
import { detail as appDetail, list as appList, resetRegistry } from "./views/apps.js";

const state = {
  data: null,
  session: { admin: false, demoMode: true, passwordSet: false },
  sent: [], // commands typed in the drawer this session, with replies
  openDetails: new Set(),
  lastAlertAt: null,
  error: null,
};

// ---------- Routing ----------
const loginView = {
  title: "Sign in",
  live: false,
  render() {
    const s = state.session;
    return `<div class="login card card-pad">
      <div class="stack" style="gap:6px;margin-bottom:18px"><span class="brand-mark" style="width:40px;height:40px">${icon("lock")}</span>
        <h1 style="margin:10px 0 0;font-size:22px">Owner sign-in</h1>
        <p class="muted" style="margin:0">${s.passwordSet ? "Sign in to register apps, see keys and change settings." : "Set <code>DASHBOARD_PASSWORD</code> in the hub's <code>.env</code> to enable sign-in."}</p></div>
      <form id="loginForm" class="stack" style="gap:12px">
        <div class="field"><label for="pw">Password</label><input class="input" id="pw" type="password" autocomplete="current-password" required ${s.passwordSet ? "" : "disabled"}></div>
        <p class="small" id="loginErr" style="color:var(--bad-text);margin:0" hidden></p>
        <button class="btn primary" ${s.passwordSet ? "" : "disabled"}>${icon("lock")} Sign in</button>
        ${s.demoMode ? `<a class="small muted" href="#/overview" style="text-align:center">Continue to the public demo</a>` : ""}
      </form></div>`;
  },
  mount(el) {
    el.querySelector("#loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.currentTarget.querySelector("button");
      btn.disabled = true;
      try {
        await api("/api/login", { body: { password: el.querySelector("#pw").value } });
        await loadSession();
        resetRegistry();
        await refresh();
        toast("Signed in", "ok", "check");
        location.hash = sessionStorage.getItem("lookout:after-login") || "#/apps";
        sessionStorage.removeItem("lookout:after-login");
      } catch (err) {
        const p = el.querySelector("#loginErr");
        p.hidden = false;
        p.textContent = err.status === 429 ? "Too many attempts. Wait a few minutes." : "Wrong password.";
        btn.disabled = false;
      }
    });
    el.querySelector("#pw")?.focus();
  },
};

const ROUTES = [
  [/^\/overview$/, () => overview],
  [/^\/incidents$/, () => incidents],
  [/^\/inbox$/, () => inbox],
  [/^\/chats$/, () => chats],
  [/^\/apps$/, () => appList],
  [/^\/apps\/([\w-]+)$/, () => appDetail, (m) => ({ id: m[1] })],
  [/^\/login$/, () => loginView],
];

let current = null; // { path, view, el, params }

function resolve() {
  const path = location.hash.replace(/^#/, "") || "/overview";
  for (const [re, get, params] of ROUTES) {
    const m = path.match(re);
    if (m) return { path, view: get(), params: params?.(m) ?? {} };
  }
  return { path: "/overview", view: overview, params: {} };
}

function ctx() {
  return {
    data: state.data,
    session: state.session,
    params: current?.params ?? {},
    openDrawer,
    refresh,
    toast,
    rerender,
  };
}

function needsLogin() {
  return !state.session.demoMode && !state.session.admin;
}

/** Full navigation: a fresh container, so listeners from the previous page are gone. */
function navigate() {
  let r = resolve();
  if (needsLogin() && r.view !== loginView) {
    sessionStorage.setItem("lookout:after-login", location.hash || "#/overview");
    r = { path: "/login", view: loginView, params: {} };
  }
  const host = $("#view");
  const el = document.createElement("div");
  el.className = "page";
  host.replaceChildren(el);
  current = { ...r, el };
  $("#sidebar").classList.remove("open");
  if (!state.data && r.view !== loginView) {
    el.innerHTML = skeleton();
  } else {
    el.innerHTML = r.view.render(ctx());
    restoreDetails(el);
    r.view.mount?.(el, ctx());
  }
  el.addEventListener("click", (e) => onFilterClick(e, rerender));
  chrome();
  host.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

/** Re-render the current page in place (same container, so mount listeners still apply). */
function rerender() {
  if (!current || !state.data) return;
  const { el, view } = current;
  if (el.querySelector("input:focus, textarea:focus, select:focus")) return; // never clobber typing
  const y = window.scrollY;
  el.innerHTML = view.render(ctx());
  restoreDetails(el);
  window.scrollTo(0, y);
}

function restoreDetails(el) {
  for (const d of el.querySelectorAll("details[data-key]")) if (state.openDetails.has(d.dataset.key)) d.open = true;
}

document.addEventListener("toggle", (e) => {
  const d = e.target;
  if (d.matches?.("details[data-key]")) d.open ? state.openDetails.add(d.dataset.key) : state.openDetails.delete(d.dataset.key);
}, true);

function skeleton() {
  return `<div class="page-head"><div><div class="skeleton" style="width:220px;height:26px"></div><div class="skeleton" style="width:360px;height:14px;margin-top:10px"></div></div></div>
    <div class="kpis">${'<div class="card kpi"><div class="skeleton" style="height:56px"></div></div>'.repeat(5)}</div>`;
}

// ---------- Data ----------
async function loadSession() {
  try {
    state.session = await api("/api/session");
  } catch {}
}

async function refresh() {
  try {
    const first = !state.data;
    state.data = await api("/api/overview");
    state.error = null;
    if (first) navigate();
    else if (current?.view.live) rerender();
    notifyNewAlerts();
  } catch (err) {
    state.error = err;
    if (err.status === 401) {
      state.session.admin = false;
      if (current?.view !== loginView) navigate();
    }
  }
  chrome();
  renderDrawer();
}

// ---------- Shell ----------
const NAV = [
  ["Monitor", [
    ["/overview", "Overview", "home"],
    ["/incidents", "Incidents", "alert", (d) => problems(d).length, "bad"],
    ["/inbox", "Inbox", "inbox", (d) => d.emails.filter((m) => m.urgency === "urgent" && !m.suspicious).length, "warn"],
    ["/chats", "Support chats", "chat", (d) => d.conversations.filter((c) => c.escalated).length, "accent"],
  ]],
  ["Manage", [["/apps", "Apps & keys", "apps", (d) => d.apps.filter((a) => a.type === "web").length, ""]]],
];

function chrome() {
  const d = state.data;
  const path = current?.path ?? "/overview";
  $("#nav").innerHTML = NAV.map(([label, items]) => `<div class="nav-label">${label}</div>` + items.map(([href, text, ico, count, tone]) => {
    const n = d && count ? count(d) : 0;
    const active = path === href || (href !== "/overview" && path.startsWith(href + "/"));
    return `<a href="#${href}" class="${active ? "active" : ""}">${icon(ico)}<span>${text}</span>${n ? `<span class="badge ${tone}">${n}</span>` : ""}</a>`;
  }).join("")).join("");

  $("#conn").innerHTML = d
    ? [
        [
          d.modelReady,
          !d.modelReady ? "AI · no key" : d.ai?.free ? `AI · free${d.ai.free.coolingDown ? " (resting)" : ""}` : "AI · Claude",
          !d.modelReady
            ? "Rule-based alerts only; chat offline"
            : [
                d.ai?.free && `Free model ${d.ai.free.model}: ${d.ai.free.usedToday} calls today`,
                d.ai?.claude && `Claude fallback ${d.ai.claude.model}: ${d.ai.claude.usedToday}/${d.ai.claude.dailyLimit} today`,
              ].filter(Boolean).join(" · "),
        ],
        [d.telegram, d.telegram ? "Telegram connected" : "Telegram not set up", "Alerts go to the owner's phone"],
        [d.email !== "off", d.email === "imap" ? "Mailbox connected" : d.email === "demo" ? "Demo mailbox" : "Mailbox off", "Inbox triage"],
      ].map(([on, t, title]) => `<div title="${esc(title)}"><span class="led ${on ? "on" : ""}"></span>${esc(t)}</div>`).join("")
    : "";

  const admin = state.session.admin;
  $("#who").innerHTML = admin
    ? `<span class="avatar-sm">${icon("user")}</span><div class="grow"><b>Owner</b><small>Signed in</small></div><button class="icon-btn" id="logoutBtn" title="Sign out" aria-label="Sign out">${icon("logout")}</button>`
    : `<span class="avatar-sm">${icon("globe")}</span><div class="grow"><b>Public demo</b><small>Read-only</small></div><a class="btn sm" href="#/login">Sign in</a>`;

  const title = current?.view === appDetail ? d?.apps.find((a) => a.id === current.params.id)?.name ?? "App" : current?.view.title ?? "";
  $("#crumbs").innerHTML = current?.view === appDetail
    ? `<a href="#/apps">Apps &amp; keys</a><span class="sep">/</span><span>${esc(title)}</span>`
    : `<span>${esc(title)}</span>`;
  document.title = `${title} · Lookout`;

  const pill = $("#statusPill");
  if (state.error && !d) {
    pill.className = "status-pill bad";
    pill.innerHTML = `<span class="pulse"></span><span class="txt">Hub unreachable</span>`;
  } else if (d) {
    const p = problems(d);
    const critical = p.some((i) => i.triage?.severity === "critical");
    pill.className = `status-pill ${p.length ? (critical ? "bad" : "warn") : ""}`;
    pill.innerHTML = `<span class="pulse"></span><span class="txt">${p.length ? `${p.length} open incident${p.length > 1 ? "s" : ""}` : "All systems operational"}</span>`;
    pill.title = state.error ? "Last refresh failed; retrying" : `Updated ${clock(Date.now())}`;
  }

  $("#themeBtn").innerHTML = icon(document.documentElement.dataset.theme === "dark" ? "sun" : "moon");
}

// ---------- Drawer (the Telegram bot, mirrored) ----------
const seenKey = "lookout:seen-alert";
const drawer = $("#drawer");
const QUICK = ["/status", "/incidents", "/emails", "/digest", "/help"];

function openDrawer() {
  drawer.classList.add("open");
  document.body.classList.add("drawer-open");
  drawer.setAttribute("aria-hidden", "false");
  markSeen();
  const log = $("#alerts");
  log.scrollTop = log.scrollHeight;
  setTimeout(() => $("#cmd input").focus({ preventScroll: true }), 220);
}
function closeDrawer() {
  drawer.classList.remove("open");
  document.body.classList.remove("drawer-open");
  drawer.setAttribute("aria-hidden", "true");
}
function markSeen() {
  const newest = Math.max(0, ...(state.data?.alerts ?? []).map((a) => a.at));
  localStorage.setItem(seenKey, String(newest));
  bell();
}
function bell() {
  const seen = Number(localStorage.getItem(seenKey) ?? 0);
  const n = (state.data?.alerts ?? []).filter((a) => a.at > seen).length;
  const b = $("#bellCount");
  b.hidden = !n || drawer.classList.contains("open");
  b.textContent = n > 9 ? "9+" : String(n);
}

function renderDrawer() {
  const d = state.data;
  if (!d) return;
  const log = $("#alerts");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  $("#botState").textContent = d.telegram ? "online · also on Telegram" : "online · Telegram not set up";
  const items = [
    ...d.alerts.map((a) => ({ at: a.at, html: safeHtml(a.text), me: false, buttons: a.buttons ?? [] })),
    ...state.sent,
  ].sort((a, b) => a.at - b.at).slice(-50);
  log.innerHTML = items.length
    ? items.map((m) => `<div class="bubble ${m.me ? "me" : ""}">${m.html}<time>${clock(m.at)}</time></div>${
        m.buttons?.length ? `<div class="bubble-buttons">${m.buttons.map((b) => `<button data-cmd="${esc(b.data)}">${esc(b.text)}</button>`).join("")}</div>` : ""
      }`).join("")
    : `<div class="chat-empty">${icon("bell")}<p>No alerts yet.<br>Quiet is good.</p></div>`;
  if (atBottom || !renderDrawer.done) log.scrollTop = log.scrollHeight;
  renderDrawer.done = true;
  if (drawer.classList.contains("open")) markSeen();
  else bell();
}

function notifyNewAlerts() {
  const alerts = state.data.alerts;
  const newest = Math.max(0, ...alerts.map((a) => a.at));
  if (state.lastAlertAt !== null && newest > state.lastAlertAt && !drawer.classList.contains("open")) {
    for (const a of alerts.filter((x) => x.at > state.lastAlertAt).sort((x, y) => x.at - y.at).slice(-3)) {
      const tmp = document.createElement("div");
      tmp.innerHTML = safeHtml(a.text);
      const line = tmp.textContent.split("\n").map((l) => l.trim()).find(Boolean) ?? "New alert";
      toast(line.length > 120 ? line.slice(0, 117) + "…" : line, /critical|down|🔴/i.test(a.text) ? "bad" : "info", "bell");
    }
  }
  state.lastAlertAt = newest;
}

async function runCommand(command) {
  state.sent.push({ at: Date.now(), html: esc(command), me: true });
  renderDrawer();
  $("#alerts").scrollTop = $("#alerts").scrollHeight;
  try {
    const j = await api("/api/command", { body: { command } });
    state.sent.push({ at: Date.now(), html: safeHtml(j.reply), me: false });
  } catch (err) {
    state.sent.push({ at: Date.now(), html: esc(err.message), me: false });
  }
  renderDrawer();
  $("#alerts").scrollTop = $("#alerts").scrollHeight;
  if (/^\/(un)?mute/.test(command)) refresh();
}

$("#quick").innerHTML = QUICK.map((c) => `<button data-cmd="${c}">${c}</button>`).join("");
$("#sendBtn").innerHTML = icon("send");
$("#drawerClose").innerHTML = icon("x");
$("#menuBtn").innerHTML = icon("menu");
$("#bellBtn").insertAdjacentHTML("afterbegin", icon("bell"));

$("#cmd").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#cmd input");
  const command = input.value.trim();
  if (!command) return;
  input.value = "";
  runCommand(command);
});
drawer.addEventListener("click", (e) => {
  const b = e.target.closest("[data-cmd]");
  if (b) runCommand(b.dataset.cmd);
});
$("#drawerClose").addEventListener("click", closeDrawer);
$("#bellBtn").addEventListener("click", () => (drawer.classList.contains("open") ? closeDrawer() : openDrawer()));
$("#menuBtn").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
$("#themeBtn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("lookout:theme", next);
  chrome();
});
$("#who").addEventListener("click", async (e) => {
  if (!e.target.closest("#logoutBtn")) return;
  await api("/api/logout", { body: {} }).catch(() => {});
  resetRegistry();
  await loadSession();
  toast("Signed out", "info", "logout");
  await refresh();
  navigate();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && drawer.classList.contains("open") && !$("#modal").childElementCount) closeDrawer();
});
document.addEventListener("click", (e) => {
  // Close the mobile sidebar when tapping outside it.
  const sb = $("#sidebar");
  if (sb.classList.contains("open") && !e.target.closest("#sidebar, #menuBtn")) sb.classList.remove("open");
});
window.addEventListener("hashchange", navigate);

// ---------- Start ----------
await loadSession();
navigate();
await refresh();
setInterval(refresh, 4000);

import { $, api, clock, esc, icon, safeHtml, toast } from "./util.js";
import { problems } from "./health.js";
import * as overview from "./views/overview.js";
import { chats, inbox, incidents, onFilterClick } from "./views/feeds.js";
import { detail as appDetail, list as appList, resetRegistry } from "./views/apps.js";
import * as auth from "./views/account.js";

const state = {
  data: null,
  session: { user: null, admin: false, demoMode: true, setup: "ready", mail: false, hub: { description: "" } },
  sent: [], // commands typed in the drawer this session, with replies
  openDetails: new Set(),
  lastAlertAt: null,
  error: null,
};

// ---------- Routing ----------
const ROUTES = [
  [/^\/overview$/, () => overview],
  [/^\/incidents$/, () => incidents],
  [/^\/inbox$/, () => inbox],
  [/^\/chats$/, () => chats],
  [/^\/apps$/, () => appList],
  [/^\/apps\/([\w-]+)$/, () => appDetail, (m) => ({ id: m[1] })],
  [/^\/login$/, () => auth.login],
  [/^\/forgot$/, () => auth.forgot],
  [/^\/welcome$/, () => auth.welcome],
  [/^\/reset$/, () => auth.reset],
  [/^\/account$/, () => auth.account],
  [/^\/users$/, () => auth.usersView],
  [/^\/settings$/, () => auth.settings],
];

let current = null; // { path, view, el, params }

function resolve() {
  const [path, qs] = (location.hash.replace(/^#/, "") || "/overview").split("?");
  const query = new URLSearchParams(qs ?? "");
  for (const [re, get, params] of ROUTES) {
    const m = path.match(re);
    if (m) return { path, view: get(), params: { ...(params?.(m) ?? {}), query } };
  }
  return { path: "/overview", view: overview, params: { query } };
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
    reloadSession: async () => {
      await loadSession();
      chrome();
    },
    signedIn,
  };
}

/** After signing in (password, invite or reset link): load everything and go where the person was headed. */
async function signedIn(message, dest) {
  await loadSession();
  resetRegistry();
  auth.resetUsers();
  await refresh();
  toast(message, "ok", "check");
  const next = dest ?? (sessionStorage.getItem("lookout:after-login") || "#/overview");
  sessionStorage.removeItem("lookout:after-login");
  if (location.hash === next) navigate();
  else location.hash = next;
}

const PRIVATE_PAGES = new Set([auth.account, auth.usersView, auth.settings]);

function needsLogin(view) {
  if (view.public || state.session.user) return false;
  return !state.session.demoMode || PRIVATE_PAGES.has(view);
}

/** Full navigation: a fresh container, so listeners from the previous page are gone. */
function navigate() {
  let r = resolve();
  if (needsLogin(r.view)) {
    sessionStorage.setItem("lookout:after-login", location.hash || "#/overview");
    r = { path: "/login", view: auth.login, params: { query: new URLSearchParams() } };
  } else if ((r.view === auth.login || r.view === auth.forgot) && state.session.user) {
    r = { path: "/overview", view: overview, params: { query: new URLSearchParams() } };
  }
  const host = $("#view");
  const el = document.createElement("div");
  el.className = "page";
  host.replaceChildren(el);
  current = { ...r, el };
  $("#sidebar").classList.remove("open");
  if (!state.data && !r.view.public) {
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
function rerender(force = false) {
  if (!current || (!state.data && !current.view.public)) return;
  const { el, view } = current;
  if (view.public) return; // sign-in pages build their own forms; a re-render would wipe them
  if (!force && el.querySelector("input:focus, textarea:focus, select:focus")) return; // never clobber typing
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
  if (!state.session.demoMode && !state.session.user) {
    // Nothing to load until someone signs in.
    state.data = null;
    chrome();
    return;
  }
  try {
    const first = !state.data;
    const next = await api("/api/overview");
    // Every 4 s: redraw only when something changed, so nothing flickers or jumps.
    const sig = JSON.stringify({ ...next, status: undefined });
    const changed = sig !== state.sig;
    state.sig = sig;
    state.data = next;
    state.error = null;
    if (first) navigate();
    else if (changed && current?.view.live) rerender();
    notifyNewAlerts();
  } catch (err) {
    state.error = err;
    if (err.status === 401) {
      const wasIn = state.session.user;
      state.session.user = null;
      state.session.admin = false;
      if (wasIn || !current?.view.public) navigate();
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
  ["Manage", [
    ["/apps", "Apps & keys", "apps", (d) => d.apps.filter((a) => a.type === "web").length, ""],
    ["/users", "Users", "users", null, "", "admin"],
    ["/settings", "Settings", "settings", null, "", "admin"],
  ]],
];

function chrome() {
  const d = state.data;
  const path = current?.path ?? "/overview";
  const signedOut = !state.session.user && !state.session.demoMode;
  $("#nav").innerHTML = signedOut ? "" : NAV.map(([label, items]) => `<div class="nav-label">${label}</div>` + items.filter((it) => it[5] !== "admin" || state.session.admin).map(([href, text, ico, count, tone]) => {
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
      ].map(([on, t, title]) =>
        // An admin can connect Telegram from Settings: the line links there.
        !on && /^Telegram/.test(t) && state.session.admin
          ? `<a href="#/settings" title="Connect Telegram in Settings"><span class="led"></span>${esc(t)} · connect</a>`
          : `<div title="${esc(title)}"><span class="led ${on ? "on" : ""}"></span>${esc(t)}</div>`).join("")
    : "";

  const u = state.session.user;
  const roleName = { owner: "Owner", admin: "Admin", viewer: "Viewer" };
  $("#who").innerHTML = u
    ? `<a class="who-link" href="#/account" title="Your account"><span class="avatar-sm">${esc((u.name || u.email)[0].toUpperCase())}</span><div class="grow"><b>${esc(u.name)}</b><small>${roleName[u.role]} · ${esc(u.email)}</small></div></a><button class="icon-btn" id="logoutBtn" title="Sign out" aria-label="Sign out">${icon("logout")}</button>`
    : state.session.demoMode
      ? `<span class="avatar-sm">${icon("globe")}</span><div class="grow"><b>Public demo</b><small>Read-only</small></div><a class="btn sm" href="#/login">Sign in</a>`
      : `<span class="avatar-sm">${icon("lock")}</span><div class="grow"><b>Signed out</b><small>Sign in to continue</small></div>`;

  const title = current?.view === appDetail ? d?.apps.find((a) => a.id === current.params.id)?.name ?? "App" : current?.view.title ?? "";
  $("#crumbs").innerHTML = current?.view === appDetail
    ? `<a href="#/apps">Apps &amp; keys</a><span class="sep">/</span><span>${esc(title)}</span>`
    : `<span>${esc(title)}</span>`;
  document.title = `${title} · Lookout`;

  const pill = $("#statusPill");
  if (!d && (state.error?.status === 401 || current?.view.public)) {
    pill.className = "status-pill";
    pill.innerHTML = "";
    pill.hidden = true;
  } else if (state.error && !d) {
    pill.hidden = false;
    pill.className = "status-pill bad";
    pill.innerHTML = `<span class="pulse"></span><span class="txt">Hub unreachable</span>`;
  } else if (d) {
    pill.hidden = false;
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
  // The bot refreshes every 4 s: rebuild only when a message came or went, and animate only
  // the new ones (rebuilding everything replayed the pop-in on every bubble: the blinking).
  const sig = items.map((m) => `${m.at}:${m.html.length}`).join("|");
  if (sig === renderDrawer.sig) {
    if (drawer.classList.contains("open")) markSeen();
    else bell();
    return;
  }
  renderDrawer.sig = sig;
  const newest = renderDrawer.newest ?? Infinity; // nothing animates on the first draw
  renderDrawer.newest = Math.max(0, ...items.map((m) => m.at));
  log.innerHTML = items.length
    ? items.map((m) => `<div class="bubble ${m.me ? "me" : ""} ${m.at > newest ? "new" : ""}">${m.html}<time>${clock(m.at)}</time></div>${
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
  auth.resetUsers();
  await loadSession();
  if (!state.session.demoMode) state.data = null;
  toast("Signed out", "info", "logout");
  await refresh();
  if (!state.session.demoMode && location.hash !== "#/login") location.hash = "#/login";
  else navigate();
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

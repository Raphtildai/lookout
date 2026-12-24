import { ago, api, confirmBox, copy, esc, icon, modal } from "../util.js";

/** Sign-in pages (public) and the account, users and settings pages (signed in). */

const ROLE_LABEL = { owner: "Owner", admin: "Admin", viewer: "Viewer" };
const ROLE_HELP = {
  admin: "Sees everything; registers apps, sees keys, invites people and changes settings.",
  viewer: "Sees the dashboard, incidents, inbox and chats. Cannot see keys or change anything.",
};

const authCard = (inner, s) => `<div class="auth">
  <div class="auth-about"><span class="brand-mark" style="width:40px;height:40px">${icon("activity")}</span>
    <h2>Lookout</h2><p>${esc(s.hub?.description ?? "")}</p></div>
  <div class="login card card-pad">${inner}</div></div>`;

const errLine = `<p class="small form-err" hidden></p>`;
function showErr(el, text) {
  const p = el.querySelector(".form-err");
  p.hidden = !text;
  p.textContent = text ?? "";
}

/** Disables the button while `fn` runs; shows the error under the form. */
function onSubmit(el, sel, fn) {
  el.querySelector(sel).addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector("button.primary");
    btn.disabled = true;
    showErr(el, null);
    try {
      await fn(Object.fromEntries(new FormData(form)), form);
    } catch (err) {
      showErr(el, err.message);
    } finally {
      btn.disabled = false;
    }
  });
}

const pwFields = (label = "Password") => `
  <div class="field"><label for="pw1">${label}</label><input class="input" id="pw1" name="password" type="password" autocomplete="new-password" minlength="10" required><span class="help">At least 10 characters. A short sentence is easy to remember and hard to guess.</span></div>
  <div class="field"><label for="pw2">Type it again</label><input class="input" id="pw2" name="confirm" type="password" autocomplete="new-password" minlength="10" required></div>`;

function samePasswords(f) {
  if (f.password !== f.confirm) throw new Error("The two passwords are not the same.");
}

// ---------- Sign in ----------
export const login = {
  title: "Sign in",
  public: true,
  render({ session: s }) {
    const off = s.setup === "none";
    const note = off
      ? `Nobody can sign in yet. Set <code>OWNER_EMAIL</code> and <code>DASHBOARD_PASSWORD</code> in the hub's <code>.env</code> and restart it.`
      : s.setup === "claim"
        ? `First sign-in: enter your email and the <code>DASHBOARD_PASSWORD</code> from <code>.env</code>. That creates the owner account.`
        : "Sign in to see your apps, incidents, inbox and chats.";
    return authCard(`
      <h1 class="auth-title">Sign in</h1><p class="muted auth-sub">${note}</p>
      <form id="loginForm" class="stack" style="gap:12px">
        <div class="field"><label for="em">Email</label><input class="input" id="em" name="email" type="email" autocomplete="username" required ${off ? "disabled" : ""}></div>
        <div class="field"><div class="row" style="justify-content:space-between"><label for="pw">Password</label>${s.setup === "ready" ? `<a class="small" href="#/forgot">Forgot password?</a>` : ""}</div>
          <input class="input" id="pw" name="password" type="password" autocomplete="current-password" required ${off ? "disabled" : ""}></div>
        ${errLine}
        <button class="btn primary" ${off ? "disabled" : ""}>${icon("lock")} Sign in</button>
        ${s.demoMode ? `<a class="small muted" href="#/overview" style="text-align:center">Continue to the public demo</a>` : ""}
      </form>`, s);
  },
  mount(el, ctx) {
    onSubmit(el, "#loginForm", async (f) => {
      try {
        const r = await api("/api/login", { body: f });
        await ctx.signedIn(r.claimed ? "Owner account created. Welcome!" : "Signed in");
      } catch (err) {
        throw new Error(err.status === 429 ? "Too many attempts. Wait 15 minutes and try again." : err.message);
      }
    });
    el.querySelector("#em")?.focus();
  },
};

// ---------- Forgot password ----------
export const forgot = {
  title: "Forgot password",
  public: true,
  render({ session: s }) {
    return authCard(`
      <h1 class="auth-title">Reset your password</h1>
      <p class="muted auth-sub">Enter the email of your account. We'll send a link to choose a new password.</p>
      <form id="forgotForm" class="stack" style="gap:12px">
        <div class="field"><label for="em">Email</label><input class="input" id="em" name="email" type="email" autocomplete="username" required></div>
        ${errLine}
        <button class="btn primary">${icon("mail")} Send reset link</button>
        <a class="small muted" href="#/login" style="text-align:center">Back to sign-in</a>
      </form>`, s);
  },
  mount(el) {
    onSubmit(el, "#forgotForm", async (f, form) => {
      const r = await api("/api/password/forgot", { body: f });
      form.outerHTML = `<div class="callout info">${icon("mail")}<div>${esc(r.message)}<br><span class="small">Nothing arrived? Check the spam folder, or ask an admin to send you a new link.</span></div></div>
        <a class="small muted" href="#/login" style="display:block;text-align:center;margin-top:14px">Back to sign-in</a>`;
    });
    el.querySelector("#em").focus();
  },
};

// ---------- Invite and reset links ----------
function linkView(kind) {
  return {
    title: kind === "invite" ? "Set up your account" : "Choose a new password",
    public: true,
    render({ session: s }) {
      return authCard(`<div data-link><div class="skeleton" style="height:24px;width:60%"></div><div class="skeleton" style="height:120px;margin-top:16px"></div></div>`, s);
    },
    async mount(el, ctx) {
      const box = el.querySelector("[data-link]");
      const token = ctx.params.query.get("token") ?? "";
      let info;
      try {
        info = await api(`/api/password/link?token=${encodeURIComponent(token)}`);
      } catch (err) {
        box.innerHTML = `<h1 class="auth-title">This link no longer works</h1>
          <p class="muted auth-sub">${esc(err.message)} Links are used up once you set a password; reset links work for an hour and invites for a week.</p>
          <div class="stack" style="gap:10px"><a class="btn primary" href="#/forgot">${icon("mail")} Send me a new link</a><a class="small muted" href="#/login" style="text-align:center">Back to sign-in</a></div>`;
        return;
      }
      const invite = info.kind === "invite";
      box.innerHTML = `<h1 class="auth-title">${invite ? "Welcome to Lookout" : "Choose a new password"}</h1>
        <p class="muted auth-sub">${invite ? `You were invited as ${info.role === "viewer" ? "a viewer" : `an ${esc(info.role)}`}. Choose a password to finish setting up` : "For the account"} <b>${esc(info.email)}</b>.</p>
        <form id="linkForm" class="stack" style="gap:12px">
          <input type="email" name="username" value="${esc(info.email)}" autocomplete="username" hidden>
          ${invite ? `<div class="field"><label for="nm">Your name</label><input class="input" id="nm" name="name" value="${esc(info.name)}" maxlength="80" required></div>` : ""}
          ${pwFields(invite ? "Password" : "New password")}
          ${errLine}
          <button class="btn primary">${icon("check")} ${invite ? "Create my account" : "Save and sign in"}</button>
        </form>`;
      onSubmit(el, "#linkForm", async (f) => {
        samePasswords(f);
        await api("/api/password/set", { body: { token, password: f.password, name: f.name } });
        await ctx.signedIn(invite ? "Your account is ready" : "Password changed. You're signed in.", "#/overview");
      });
      el.querySelector(invite ? "#nm" : "#pw1").focus();
    },
  };
}
export const welcome = linkView("invite");
export const reset = linkView("reset");

// ---------- Account ----------
export const account = {
  title: "Account",
  render({ session: s }) {
    const u = s.user;
    if (!u) return `<div class="card empty"><b>Signed out</b><a href="#/login">Sign in</a></div>`;
    return `<div class="page-head"><div><h1>Your account</h1><p>Signed in as ${esc(u.email)} · ${ROLE_LABEL[u.role]}</p></div></div>
      <div class="narrow">
      <section class="card section"><div class="card-head"><h3>Profile</h3></div>
        <form data-form="profile"><div class="section-body">
          <div class="form-grid">
            <div class="field"><label>Name</label><input class="input" name="name" value="${esc(u.name)}" maxlength="80" required></div>
            <div class="field"><label>Email</label><input class="input" value="${esc(u.email)}" disabled><span class="help">Sign-in links and alerts about your account go here. To change it, ask an admin to invite the new address.</span></div>
          </div>
          <div class="row" style="justify-content:flex-end"><button class="btn primary">Save</button></div>
        </div></form></section>
      <section class="card section"><div class="card-head"><h3>Password</h3><span class="sub">Changing it signs you out on every other device</span></div>
        <form data-form="password"><div class="section-body">
          <input type="email" name="username" value="${esc(u.email)}" autocomplete="username" hidden>
          <div class="field"><label for="cur">Current password</label><input class="input" id="cur" name="current" type="password" autocomplete="current-password" required>
            <span class="help">Forgot it? <a href="#/account" data-act="forgot">Email yourself a reset link</a>.</span></div>
          ${pwFields("New password")}
          ${errLine}
          <div class="row" style="justify-content:flex-end"><button class="btn primary">Change password</button></div>
        </div></form></section></div>`;
  },
  mount(el, ctx) {
    el.querySelector("[data-act=forgot]")?.addEventListener("click", async (e) => {
      e.preventDefault();
      try {
        await api("/api/password/forgot", { body: { email: ctx.session.user.email } });
        ctx.toast(`Reset link sent to ${ctx.session.user.email}`, "ok", "mail");
      } catch (err) {
        ctx.toast(err.message, "bad", "alert");
      }
    });
    el.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.target;
      const f = Object.fromEntries(new FormData(form));
      const btn = form.querySelector("button.primary");
      btn.disabled = true;
      showErr(el, null);
      try {
        if (form.dataset.form === "profile") {
          await api("/api/account", { method: "PATCH", body: { name: f.name } });
          await ctx.reloadSession();
          ctx.toast("Saved", "ok", "check");
        } else {
          samePasswords(f);
          await api("/api/account/password", { body: { current: f.current, password: f.password } });
          form.reset();
          ctx.toast("Password changed", "ok", "lock");
        }
      } catch (err) {
        if (form.dataset.form === "password") showErr(el, err.message);
        else ctx.toast(err.message, "bad", "alert");
      } finally {
        btn.disabled = false;
      }
    });
  },
};

// ---------- Users ----------
let users = null;

const STATUS = {
  active: ["ok", "Active"],
  invited: ["accent", "Invite sent"],
  expired: ["warn", "Invite expired"],
  disabled: ["", "Turned off"],
};

export const usersView = {
  title: "Users",
  render({ session: s }) {
    if (!s.admin) return `<div class="card empty"><b>Admins only</b>Ask an admin if you need access.</div>`;
    const head = `<div class="page-head"><div><h1>Users</h1><p>Who can sign in to this hub. People join by invitation: they get an email with a link to choose their password.</p></div>
      <button class="btn primary" data-act="invite">${icon("plus")} Invite someone</button></div>`;
    if (!users) return head + `<div class="card card-pad"><div class="skeleton" style="height:120px"></div></div>`;
    return head + (users.mail ? "" : `<div class="callout warn" style="margin-bottom:16px">${icon("mail")}<div><b>Outgoing mail is not set up.</b> Invite and reset links are shown to you to pass on yourself. Add <code>SMTP_*</code> (or <code>IMAP_*</code>) to <code>.env</code> to email them. <a href="#/settings">Settings</a></div></div>`)
      + `<div class="card table-wrap"><table class="table users">
        <thead><tr><th>Person</th><th>Role</th><th>Status</th><th>Last sign-in</th><th></th></tr></thead>
        <tbody>${users.users.map((u) => userRow(u, s.user)).join("")}</tbody></table></div>`;
  },
  async mount(el, ctx) {
    if (!ctx.session.admin) return;
    const reload = async () => {
      users = await api("/api/users");
      ctx.rerender(true);
    };
    if (!users) await reload().catch((err) => ctx.toast(err.message, "bad", "alert"));
    el.addEventListener("change", async (e) => {
      const sel = e.target.closest("select[data-role]");
      if (!sel) return;
      try {
        await api(`/api/users/${sel.dataset.role}`, { method: "PATCH", body: { role: sel.value } });
        ctx.toast("Role changed", "ok", "check");
      } catch (err) {
        ctx.toast(err.message, "bad", "alert");
      }
      await reload();
    });
    el.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-act]");
      if (!b) return;
      const id = b.closest("[data-uid]")?.dataset.uid;
      const u = users?.users.find((x) => x.id === id);
      try {
        if (b.dataset.act === "invite") {
          const r = await inviteFlow();
          if (r) await linkResult(r.user, r, "invite");
        } else if (b.dataset.act === "link" && u) {
          b.disabled = true;
          const r = await api(`/api/users/${u.id}/link`, { body: {} });
          await linkResult(u, r, u.status === "active" ? "reset" : "invite");
        } else if (b.dataset.act === "toggle" && u) {
          const off = u.status !== "disabled";
          if (off && !(await confirmBox(`Turn off ${u.name}'s account?`, "They are signed out right away and cannot sign in until you turn it back on.", "Turn off", true))) return;
          await api(`/api/users/${u.id}`, { method: "PATCH", body: { disabled: off } });
          ctx.toast(off ? "Account turned off" : "Account turned on", "ok", "check");
        } else if (b.dataset.act === "remove" && u) {
          if (!(await confirmBox(`Remove ${u.name}?`, `${u.email} loses access for good. You can invite them again later.`, "Remove", true))) return;
          await api(`/api/users/${u.id}`, { method: "DELETE" });
          ctx.toast("Removed", "ok", "trash");
        } else return;
        await reload();
      } catch (err) {
        ctx.toast(err.message, "bad", "alert");
        b.disabled = false;
      }
    });
  },
};

export const resetUsers = () => (users = null);

function userRow(u, me) {
  const [tone, label] = STATUS[u.status];
  const locked = u.role === "owner" || u.id === me?.id;
  const role = locked
    ? `<span class="badge ${u.role === "owner" ? "accent" : ""}">${ROLE_LABEL[u.role]}</span>`
    : `<select class="input sm" data-role="${u.id}" aria-label="Role for ${esc(u.email)}">${["admin", "viewer"].map((r) => `<option value="${r}" ${u.role === r ? "selected" : ""}>${ROLE_LABEL[r]}</option>`).join("")}</select>`;
  const actions = locked
    ? u.id === me?.id ? `<a class="btn sm ghost" href="#/account">Your account</a>` : ""
    : `${u.status !== "disabled" ? `<button class="btn sm" data-act="link" title="${u.status === "active" ? "Email a link to choose a new password" : "Email a new invite link"}">${icon("mail")} ${u.status === "active" ? "Reset password" : "Resend invite"}</button>` : ""}
       <button class="btn sm ghost" data-act="toggle">${u.status === "disabled" ? "Turn on" : "Turn off"}</button>
       <button class="btn sm danger-ghost" data-act="remove" aria-label="Remove ${esc(u.email)}">${icon("trash")}</button>`;
  return `<tr data-uid="${u.id}">
    <td><div class="app-cell"><span class="avatar-sm">${esc((u.name || u.email)[0].toUpperCase())}</span><div><b>${esc(u.name)}${u.id === me?.id ? ' <span class="faint">(you)</span>' : ""}</b><small>${esc(u.email)}</small></div></div></td>
    <td>${role}</td>
    <td><span class="badge ${tone}">${label}</span></td>
    <td class="muted">${u.lastLoginAt ? ago(u.lastLoginAt) : "Never"}</td>
    <td><div class="row" style="justify-content:flex-end;flex-wrap:nowrap">${actions}</div></td></tr>`;
}

function inviteFlow() {
  return modal({
    html: `<form>
      <div class="modal-head"><h2>Invite someone</h2><p>They get an email with a link to choose their password. The link works for 7 days.</p></div>
      <div class="modal-body">
        <div class="field"><label for="i-email">Email</label><input class="input" id="i-email" name="email" type="email" required maxlength="200" placeholder="name@example.com"></div>
        <div class="field"><label for="i-name">Name <span class="faint">(optional)</span></label><input class="input" id="i-name" name="name" maxlength="80"></div>
        <div class="field"><label>Role</label>
          ${["viewer", "admin"].map((r) => `<label class="choice"><input type="radio" name="role" value="${r}" ${r === "viewer" ? "checked" : ""}><span><b>${ROLE_LABEL[r]}</b><small>${ROLE_HELP[r]}</small></span></label>`).join("")}</div>
        ${errLine}
      </div>
      <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${icon("mail")} Send invite</button></div></form>`,
    onMount: (m, close) => onSubmit(m, "form", async (f) => close(await api("/api/users", { body: f }))),
  });
}

async function linkResult(u, r, kind) {
  if (r.sent) {
    await modal({
      html: `<div class="modal-head"><h2>${kind === "invite" ? "Invite sent" : "Reset link sent"}</h2>
        <p>We emailed ${esc(u.email)} a link to ${kind === "invite" ? "set up their account. It works for 7 days" : "choose a new password. It works for one hour"}.</p></div>
        <div class="modal-foot"><button class="btn primary" data-close>Done</button></div>`,
    });
    return;
  }
  await modal({
    html: `<div class="modal-head"><h2>Send this link yourself</h2><p>The email to ${esc(u.email)} could not be sent, so pass this link on in a private message. Anyone with it can ${kind === "invite" ? "set up this account" : "set this account's password"}.</p></div>
      <div class="modal-body"><div class="keybox wrap"><code>${esc(r.link)}</code><button class="btn sm" data-copy>${icon("copy")} Copy</button></div>
        <p class="small muted" style="margin:0">Works ${kind === "invite" ? "for 7 days" : "for one hour"}, once.</p></div>
      <div class="modal-foot"><button class="btn primary" data-close>Done</button></div>`,
    onMount: (m) => m.querySelector("[data-copy]").addEventListener("click", (e) => copy(r.link, e.currentTarget)),
  });
}

// ---------- Settings ----------
export const settings = {
  title: "Settings",
  render({ session: s }) {
    if (!s.admin) return `<div class="card empty"><b>Admins only</b>Ask an admin if you need access.</div>`;
    return `<div class="page-head"><div><h1>Settings</h1><p>How this hub describes itself, sends email and reaches your phone.</p></div></div>
      <div class="narrow">
      <section class="card section"><div class="card-head"><h3>About this hub</h3><span class="sub">Shown on the sign-in page, the overview and in invite emails</span></div>
        <form data-form="about"><div class="section-body">
          <div class="field"><label for="desc">Short description</label>
            <textarea class="textarea" id="desc" name="description" maxlength="600" style="min-height:100px">${esc(s.hub?.description ?? "")}</textarea>
            <span class="help">One to three sentences on what Lookout does here. <span data-count></span></span></div>
          <div class="row" style="justify-content:flex-end"><button class="btn primary">Save</button></div>
        </div></form></section>
      <section class="card section"><div class="card-head"><h3>Email</h3><span class="badge ${s.mail ? "ok" : "warn"}"><span class="led"></span>${s.mail ? "Set up" : "Not set up"}</span></div>
        <div class="section-body">
          <p class="muted" style="margin:0">${s.mail
            ? "Invites and password resets are sent from the hub's mailbox over SMTP. Send yourself a test to be sure they arrive."
            : "Set <code>SMTP_HOST</code>, <code>SMTP_USER</code> and <code>SMTP_PASS</code> in <code>.env</code> (or reuse <code>IMAP_*</code>), then restart. Until then, invite and reset links are shown to the admin who sends them."}</p>
          <div><button class="btn" data-act="test-mail" ${s.mail ? "" : "disabled"}>${icon("mail")} Send a test email to ${esc(s.user?.email ?? "me")}</button></div>
        </div></section>
      <section class="card section" id="telegram"><div class="card-head"><h3>Telegram</h3><span class="sub">Loading…</span></div></section></div>`;
  },
  mount(el, ctx) {
    if (!ctx.session.admin) return;
    const ta = el.querySelector("#desc");
    const count = () => (el.querySelector("[data-count]").textContent = `${ta.value.length}/600`);
    ta.addEventListener("input", count);
    count();
    el.querySelector("[data-form=about]").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.currentTarget.querySelector("button");
      btn.disabled = true;
      try {
        await api("/api/settings", { method: "PATCH", body: { description: ta.value } });
        await ctx.reloadSession();
        await ctx.refresh();
        ctx.toast("Saved", "ok", "check");
      } catch (err) {
        ctx.toast(err.message, "bad", "alert");
      } finally {
        btn.disabled = false;
      }
    });
    mountTelegram(el.querySelector("#telegram"), ctx);
    el.querySelector("[data-act=test-mail]").addEventListener("click", async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      try {
        const r = await api("/api/settings/test-mail", { body: {} });
        ctx.toast(`Test email sent to ${r.to}`, "ok", "mail");
      } catch (err) {
        ctx.toast(err.message, "bad", "alert");
      } finally {
        b.disabled = false;
      }
    });
  },
};

// ---------- Telegram (Settings) ----------
function telegramHtml(t) {
  const badge = t.connected ? `<span class="badge ok"><span class="led"></span>Connected</span>` : t.source ? `<span class="badge warn"><span class="led"></span>Waiting for Start</span>` : `<span class="badge"><span class="led"></span>Not set up</span>`;
  const head = `<div class="card-head"><h3>Telegram</h3>${badge}</div>`;
  if (t.source === "env")
    return `${head}<div class="section-body"><p class="muted" style="margin:0">Set in the hub's <code>.env</code> (<code>TELEGRAM_BOT_TOKEN</code>, <code>TELEGRAM_OWNER_CHAT_ID</code>). To manage it here instead, remove those two lines and restart the hub.</p>
      ${t.connected ? `<div><button class="btn" data-tg="test">${icon("send")} Send a test alert</button></div>` : ""}</div>`;
  if (!t.source)
    return `${head}<form data-tg-form><div class="section-body">
      <p class="muted" style="margin:0">Alerts, handoffs and the bot's commands on your phone. It takes a minute:</p>
      <ol class="steps">
        <li>In Telegram, open <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a>, send <code>/newbot</code> and choose a name.</li>
        <li>Paste the token it sends you here, and press Connect.</li>
        <li>Open the link that appears and press <b>Start</b>: that links your chat.</li>
      </ol>
      <div class="field"><label for="tg-token">Bot token</label><input class="input" id="tg-token" name="token" autocomplete="off" spellcheck="false" placeholder="123456789:AAE…" required>
        <span class="help">Kept on the server only, never shown again.</span></div>
      <div class="row" style="justify-content:flex-end"><button class="btn primary">${icon("send")} Connect</button></div>
    </div></form>`;
  const bot = `<a href="https://t.me/${esc(t.botName)}" target="_blank" rel="noopener">@${esc(t.botName)}</a>`;
  if (!t.connected)
    return `${head}<div class="section-body">
      <p style="margin:0">Bot ${bot} is ready. Now open this link on the phone where you want the alerts and press <b>Start</b>:</p>
      ${t.pairing
        ? `<div class="keybox wrap"><code>${esc(t.pairing.link)}</code><button class="btn sm" data-tg="copy">${icon("copy")}</button></div>
           <div class="row"><a class="btn primary" href="${esc(t.pairing.link)}" target="_blank" rel="noopener">${icon("external")} Open in Telegram</a><span class="muted small">This page updates by itself. The link works until ${new Date(t.pairing.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</span></div>`
        : `<div class="callout warn">${icon("clock")}<div>The link expired. Make a new one.</div></div><div><button class="btn primary" data-tg="pair">${icon("refresh")} New link</button></div>`}
      <div class="row" style="justify-content:flex-end"><button class="btn danger-ghost" data-tg="disconnect">Use another bot</button></div>
    </div>`;
  return `${head}<div class="section-body">
    <p style="margin:0">Alerts go to ${bot}${t.ownerName ? `, linked to ${esc(t.ownerName)}'s chat` : ""}${t.linkedAt ? ` ${ago(t.linkedAt)}` : ""}.</p>
    <div class="row"><button class="btn" data-tg="test">${icon("send")} Send a test alert</button><button class="btn" data-tg="pair">${icon("refresh")} Link another chat</button><span class="spacer"></span><button class="btn danger-ghost" data-tg="disconnect">Disconnect</button></div>
  </div>`;
}

function mountTelegram(box, ctx) {
  let t = null;
  let timer = null;
  const draw = () => {
    box.innerHTML = telegramHtml(t);
    clearTimeout(timer);
    // Waiting for Start: check every few seconds until linked, while this page is open.
    if (t.source === "dashboard" && !t.connected && t.pairing) timer = setTimeout(load, 3000);
  };
  const load = async () => {
    if (!box.isConnected) return;
    try {
      const was = t?.connected;
      t = await api("/api/settings/telegram");
      if (t.connected && was === false) {
        ctx.toast("Telegram linked: alerts will arrive there", "ok", "check");
        ctx.refresh();
      }
      draw();
    } catch (err) {
      box.innerHTML = `<div class="card-head"><h3>Telegram</h3></div><div class="section-body"><p class="form-err">${esc(err.message)}</p></div>`;
    }
  };
  const act = async (b, fn) => {
    b.disabled = true;
    try {
      await fn();
    } catch (err) {
      ctx.toast(err.message, "bad", "alert");
    } finally {
      b.disabled = false;
    }
  };
  box.addEventListener("submit", (e) => {
    e.preventDefault();
    const b = e.target.querySelector("button");
    act(b, async () => {
      t = await api("/api/settings/telegram", { body: { token: e.target.token.value } });
      draw();
    });
  });
  box.addEventListener("click", (e) => {
    const b = e.target.closest("[data-tg]");
    if (!b) return;
    const what = b.dataset.tg;
    if (what === "copy") return copy(t.pairing?.link ?? "", b);
    act(b, async () => {
      if (what === "test") {
        await api("/api/settings/telegram/test", { body: {} });
        ctx.toast("Test alert sent: check Telegram", "ok", "send");
      } else if (what === "pair") {
        t = await api("/api/settings/telegram/pair", { body: {} });
        draw();
      } else if (what === "disconnect") {
        if (!(await confirmBox("Disconnect Telegram?", "Alerts then go to the dashboard only, until you connect a bot again.", "Disconnect", true))) return;
        t = await api("/api/settings/telegram", { method: "DELETE" });
        draw();
        ctx.refresh();
      }
    });
  });
  load();
}

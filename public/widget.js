/**
 * Lookout chat widget. Add to any site:
 *   <script src="https://YOUR-HUB/widget.js" data-key="lk_pub_…" data-title="Support" async></script>
 * On pages for a signed-in user, the app can add data-user="<token>", signed with its secret
 * key (see hub/identity.ts): the assistant then knows who it is talking to.
 * data-privacy="https://…/privacy/" adds a Privacy link to the header.
 * A single-page app whose user signs in or out removes [data-lookout-widget] and this script tag,
 * then adds the tag again with the new data-user.
 */
(function () {
  const me = document.currentScript;
  if (!me) return;
  const key = me.dataset.key;
  if (!key) return console.warn("Lookout widget: data-key is missing");
  const title = (me.dataset.title || "Ask us anything").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const hub = new URL(me.src).origin;
  const privacy = /^https?:\/\//.test(me.dataset.privacy || "") ? me.dataset.privacy.replace(/"/g, "%22") : "";
  // The signed-in visitor, if the page vouches for one. Only the hub can check the token; here
  // its payload is read just for the greeting and to keep each account's chat apart.
  const userToken = me.dataset.user || "";
  let who = null;
  try {
    const b = atob(userToken.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"));
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0))));
    if (p && p.id) who = { id: String(p.id).replace(/[^\w-]/g, "").slice(0, 64), first: String(p.name || "").trim().split(/\s+/)[0].slice(0, 40) };
  } catch {}
  const hello = who && who.first ? `Hi ${who.first}! How can I help?` : "Hi! How can I help?";
  // The conversation (id and the messages shown) is kept in this browser, so what the visitor
  // sees always matches what the assistant remembers. After a day without messages it starts afresh.
  const store = `lookout:${key}:chat${who ? `:${who.id}` : ""}`;
  const DAY = 86400000;
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/[^\w-]/g, "");
  let chat = null;
  try {
    chat = JSON.parse(localStorage.getItem(store) || "null");
  } catch {}
  if (!chat || !chat.id || Date.now() - (chat.at || 0) > DAY) chat = { id: newId(), at: Date.now(), messages: [], escalated: false };
  localStorage.removeItem(`lookout:${key}:conversation`); // older widget versions
  const persist = () => {
    chat.at = Date.now();
    chat.messages = chat.messages.slice(-60);
    try {
      localStorage.setItem(store, JSON.stringify(chat));
    } catch {}
  };

  const escHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  // A small, safe subset of Markdown: **bold**, *italic*, links, and "- " / "1. " lists. Text is escaped first.
  const inline = (s) =>
    escHtml(s)
      .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
      .replace(/(^|[\s(])\*(\S(?:.*?\S)?)\*(?=[\s.,;:!?)]|$)/g, "$1<i>$2</i>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener nofollow">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g, '$1<a href="$2" target="_blank" rel="noopener nofollow">$2</a>');
  const render = (text) => {
    const out = [];
    let list = null;
    for (const line of text.split("\n")) {
      const item = line.match(/^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/);
      if (item) {
        const tag = item[1] ? "ol" : "ul";
        if (!list || list.tag !== tag) {
          if (list) out.push(`</${list.tag}>`);
          list = { tag };
          out.push(`<${tag}>`);
        }
        out.push(`<li>${inline(item[2])}</li>`);
        continue;
      }
      if (list) {
        out.push(`</${list.tag}>`);
        list = null;
      }
      const h = line.match(/^#{1,6}\s+(.*)$/);
      out.push(line.trim() ? `<p>${h ? `<b>${inline(h[1])}</b>` : inline(line)}</p>` : "");
    }
    if (list) out.push(`</${list.tag}>`);
    return out.join("");
  };

  const host = document.createElement("div");
  // Lets a single-page app find and remove the widget to load it again for a newly signed-in user.
  host.setAttribute("data-lookout-widget", "");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
      .btn { position: fixed; right: 20px; bottom: 20px; width: 56px; height: 56px; border-radius: 50%; border: 0; background: #1f3a5f; color: #fff; font-size: 24px; line-height: 1; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.25); z-index: 2147483000; }
      .panel { position: fixed; right: 20px; bottom: 88px; width: min(360px, calc(100vw - 40px)); height: min(520px, calc(100vh - 120px)); background: #fff; border-radius: 14px; box-shadow: 0 12px 40px rgba(0,0,0,.25); display: none; flex-direction: column; overflow: hidden; z-index: 2147483001; }
      .panel.open { display: flex; }
      header { background: #1f3a5f; color: #fff; padding: 12px 10px 12px 14px; font-weight: 600; font-size: 15px; display: flex; align-items: center; gap: 6px; }
      header div { flex: 1; min-width: 0; }
      header button { border: 0; background: rgba(255,255,255,.15); color: #fff; font-size: 12px; border-radius: 6px; padding: 6px 9px; cursor: pointer; flex: none; }
      header .close { font-size: 18px; line-height: 1; width: 34px; height: 34px; padding: 0; border-radius: 50%; }
      header button:focus-visible, .btn:focus-visible { outline: 2px solid #8fb4ff; outline-offset: 2px; }
      header small { display: block; font-weight: 400; opacity: .8; font-size: 12px; }
      header small a { color: #fff; }
      .log { flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 12px; display: flex; flex-direction: column; gap: 8px; background: #f6f7f9; }
      .m { max-width: 85%; padding: 8px 11px; border-radius: 12px; font-size: 14px; line-height: 1.45; overflow-wrap: anywhere; }
      .u { white-space: pre-wrap; }
      .m p { margin: 0 0 6px; } .m p:last-child { margin-bottom: 0; }
      .m ul, .m ol { margin: 2px 0 6px; padding-left: 18px; } .m li { margin: 2px 0; }
      .m a { color: #1f5fbf; }
      .u { align-self: flex-end; background: #1f3a5f; color: #fff; border-bottom-right-radius: 4px; }
      .a { align-self: flex-start; background: #fff; color: #1b1f24; border: 1px solid #e3e6ea; border-bottom-left-radius: 4px; }
      .note { align-self: center; font-size: 12px; color: #5b6573; }
      form { display: flex; border-top: 1px solid #e3e6ea; background: #fff; }
      /* 16px: iPhones zoom the whole page into any smaller text field. */
      input { flex: 1; min-width: 0; border: 0; padding: 12px; font-size: 16px; outline: none; }
      form button { border: 0; background: none; color: #1f3a5f; font-weight: 600; font-size: 15px; padding: 0 16px; cursor: pointer; }
      /* Phones: the chat takes the whole screen, and the round button steps aside. */
      @media (max-width: 600px) {
        .btn { right: 14px; bottom: 14px; width: 52px; height: 52px; font-size: 22px; }
        .panel { inset: 0; width: 100%; height: 100%; max-height: none; border-radius: 0; box-shadow: none; }
        .panel.open ~ .btn { display: none; }
        header { padding-top: max(12px, env(safe-area-inset-top)); }
        form { padding-bottom: env(safe-area-inset-bottom); }
        .m { max-width: 88%; font-size: 15px; }
      }
    </style>
    <div class="panel" role="dialog" aria-label="${title}">
      <header><div>${title}<small>AI assistant · can pass your message to a person${privacy ? ` · <a href="${privacy}" target="_blank" rel="noopener">Privacy</a>` : ""}</small></div><button class="new" type="button" title="Start a new conversation">New chat</button><button class="close" type="button" aria-label="Close chat" title="Close">✕</button></header>
      <div class="log"></div>
      <form><input placeholder="Type a message…" maxlength="2000" aria-label="Message" enterkeyhint="send"><button>Send</button></form>
    </div>
    <button class="btn" aria-label="Open chat" aria-expanded="false">💬</button>`;
  document.body.appendChild(host);

  const panel = root.querySelector(".panel");
  const log = root.querySelector(".log");
  const input = root.querySelector("input");
  const btn = root.querySelector(".btn");
  const phone = window.matchMedia("(max-width: 600px)");
  // On phones the keyboard covers the bottom of the screen: fit the panel to what is visible.
  const fit = () => {
    const vv = window.visualViewport;
    panel.style.height = phone.matches && vv ? `${vv.height}px` : "";
    panel.style.top = phone.matches && vv ? `${vv.offsetTop}px` : "";
  };
  const setOpen = (open) => {
    panel.classList.toggle("open", open);
    btn.textContent = open ? "✕" : "💬";
    btn.setAttribute("aria-label", open ? "Close chat" : "Open chat");
    btn.setAttribute("aria-expanded", String(open));
    if (open) {
      fit();
      log.scrollTop = log.scrollHeight;
      // On phones, wait for a tap on the box: opening the keyboard at once hides the chat.
      if (!phone.matches) input.focus();
    } else btn.focus();
  };
  btn.onclick = () => setOpen(!panel.classList.contains("open"));
  root.querySelector(".close").onclick = () => setOpen(false);
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panel.classList.contains("open")) setOpen(false);
  });
  window.visualViewport?.addEventListener("resize", () => panel.classList.contains("open") && fit());
  window.visualViewport?.addEventListener("scroll", () => panel.classList.contains("open") && fit());
  const show = (d, cls, text) => {
    if (cls === "a") d.innerHTML = render(text);
    else d.textContent = text;
  };
  const add = (cls, text) => {
    const d = document.createElement("div");
    d.className = cls === "note" ? "note" : "m " + cls;
    show(d, cls, text);
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
    return d;
  };
  const NOTE = "✓ Your message was passed to a person.";
  const restore = () => {
    log.innerHTML = "";
    add("a", hello);
    for (const m of chat.messages) add(m.role, m.text);
  };
  restore();
  root.querySelector(".new").onclick = () => {
    chat = { id: newId(), at: Date.now(), messages: [], escalated: false };
    persist();
    restore();
    input.focus();
  };
  root.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    add("u", text);
    chat.messages.push({ role: "u", text });
    persist();
    const typing = add("a", "…");
    try {
      const r = await fetch(`${hub}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, conversationId: chat.id, message: text, ...(userToken ? { user: userToken } : {}) }),
      });
      const j = await r.json();
      const reply = j.reply || j.error || "Sorry, something went wrong.";
      show(typing, "a", reply);
      if (j.reply) chat.messages.push({ role: "a", text: reply });
      if (j.escalated && !chat.escalated) {
        chat.escalated = true;
        add("note", NOTE);
        chat.messages.push({ role: "note", text: NOTE });
      }
      persist();
    } catch {
      show(typing, "a", "Connection problem. Please try again.");
    }
    log.scrollTop = log.scrollHeight;
  };
})();

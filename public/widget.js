/**
 * Lookout chat widget. Add to any site:
 *   <script src="https://YOUR-HUB/widget.js" data-key="lk_pub_…" data-title="Support" async></script>
 * On pages for a signed-in user, the app can add data-user="<token>", signed with its secret
 * key (see hub/identity.ts): the assistant then knows who it is talking to.
 */
(function () {
  const me = document.currentScript;
  if (!me) return;
  const key = me.dataset.key;
  if (!key) return console.warn("Lookout widget: data-key is missing");
  const title = (me.dataset.title || "Ask us anything").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const hub = new URL(me.src).origin;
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
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
      .btn { position: fixed; right: 20px; bottom: 20px; width: 56px; height: 56px; border-radius: 50%; border: 0; background: #1f3a5f; color: #fff; font-size: 24px; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.25); z-index: 2147483000; }
      .panel { position: fixed; right: 20px; bottom: 88px; width: min(360px, calc(100vw - 40px)); height: min(520px, calc(100vh - 120px)); background: #fff; border-radius: 14px; box-shadow: 0 12px 40px rgba(0,0,0,.25); display: none; flex-direction: column; overflow: hidden; z-index: 2147483000; }
      .panel.open { display: flex; }
      header { background: #1f3a5f; color: #fff; padding: 12px 14px; font-weight: 600; font-size: 15px; display: flex; align-items: flex-start; gap: 8px; }
      header div { flex: 1; }
      header button { border: 0; background: rgba(255,255,255,.15); color: #fff; font-size: 12px; border-radius: 6px; padding: 4px 8px; cursor: pointer; }
      header small { display: block; font-weight: 400; opacity: .8; font-size: 12px; }
      .log { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; background: #f6f7f9; }
      .m { max-width: 85%; padding: 8px 11px; border-radius: 12px; font-size: 14px; line-height: 1.45; overflow-wrap: anywhere; }
      .u { white-space: pre-wrap; }
      .m p { margin: 0 0 6px; } .m p:last-child { margin-bottom: 0; }
      .m ul, .m ol { margin: 2px 0 6px; padding-left: 18px; } .m li { margin: 2px 0; }
      .m a { color: #1f5fbf; }
      .u { align-self: flex-end; background: #1f3a5f; color: #fff; border-bottom-right-radius: 4px; }
      .a { align-self: flex-start; background: #fff; color: #1b1f24; border: 1px solid #e3e6ea; border-bottom-left-radius: 4px; }
      .note { align-self: center; font-size: 12px; color: #5b6573; }
      form { display: flex; border-top: 1px solid #e3e6ea; }
      input { flex: 1; border: 0; padding: 12px; font-size: 14px; outline: none; }
      form button { border: 0; background: none; color: #1f3a5f; font-weight: 600; padding: 0 14px; cursor: pointer; }
    </style>
    <button class="btn" aria-label="Open chat">💬</button>
    <div class="panel" role="dialog" aria-label="${title}">
      <header><div>${title}<small>AI assistant · can pass your message to a person</small></div><button class="new" type="button" title="Start a new conversation">New chat</button></header>
      <div class="log"></div>
      <form><input placeholder="Type a message…" maxlength="2000" aria-label="Message"><button>Send</button></form>
    </div>`;
  document.body.appendChild(host);

  const panel = root.querySelector(".panel");
  const log = root.querySelector(".log");
  const input = root.querySelector("input");
  root.querySelector(".btn").onclick = () => {
    panel.classList.toggle("open");
    if (panel.classList.contains("open")) input.focus();
  };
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

/**
 * Lookout chat widget. Add to any site:
 *   <script src="https://YOUR-HUB/widget.js" data-key="lk_pub_…" data-title="Support" async></script>
 */
(function () {
  const me = document.currentScript;
  if (!me) return;
  const key = me.dataset.key;
  if (!key) return console.warn("Lookout widget: data-key is missing");
  const title = (me.dataset.title || "Ask us anything").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const hub = new URL(me.src).origin;
  const store = `lookout:${key}:conversation`;
  let conversationId = localStorage.getItem(store);
  if (!conversationId) {
    conversationId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/[^\w-]/g, "");
    localStorage.setItem(store, conversationId);
  }

  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
      .btn { position: fixed; right: 20px; bottom: 20px; width: 56px; height: 56px; border-radius: 50%; border: 0; background: #1f3a5f; color: #fff; font-size: 24px; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.25); z-index: 2147483000; }
      .panel { position: fixed; right: 20px; bottom: 88px; width: min(360px, calc(100vw - 40px)); height: min(520px, calc(100vh - 120px)); background: #fff; border-radius: 14px; box-shadow: 0 12px 40px rgba(0,0,0,.25); display: none; flex-direction: column; overflow: hidden; z-index: 2147483000; }
      .panel.open { display: flex; }
      header { background: #1f3a5f; color: #fff; padding: 12px 14px; font-weight: 600; font-size: 15px; }
      header small { display: block; font-weight: 400; opacity: .8; font-size: 12px; }
      .log { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; background: #f6f7f9; }
      .m { max-width: 85%; padding: 8px 11px; border-radius: 12px; font-size: 14px; line-height: 1.4; white-space: pre-wrap; }
      .u { align-self: flex-end; background: #1f3a5f; color: #fff; border-bottom-right-radius: 4px; }
      .a { align-self: flex-start; background: #fff; color: #1b1f24; border: 1px solid #e3e6ea; border-bottom-left-radius: 4px; }
      .note { align-self: center; font-size: 12px; color: #5b6573; }
      form { display: flex; border-top: 1px solid #e3e6ea; }
      input { flex: 1; border: 0; padding: 12px; font-size: 14px; outline: none; }
      form button { border: 0; background: none; color: #1f3a5f; font-weight: 600; padding: 0 14px; cursor: pointer; }
    </style>
    <button class="btn" aria-label="Open chat">💬</button>
    <div class="panel" role="dialog" aria-label="${title}">
      <header>${title}<small>AI assistant · can pass your message to a person</small></header>
      <div class="log"><div class="m a">Hi! How can I help?</div></div>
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
  const add = (cls, text) => {
    const d = document.createElement("div");
    d.className = "m " + cls;
    d.textContent = text;
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
    return d;
  };
  let escalated = false;
  root.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    add("u", text);
    const typing = add("a", "…");
    try {
      const r = await fetch(`${hub}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, conversationId, message: text }),
      });
      const j = await r.json();
      typing.textContent = j.reply || j.error || "Sorry, something went wrong.";
      if (j.escalated && !escalated) {
        escalated = true;
        const n = document.createElement("div");
        n.className = "note";
        n.textContent = "✓ Your message was passed to a person.";
        log.appendChild(n);
      }
    } catch {
      typing.textContent = "Connection problem. Please try again.";
    }
    log.scrollTop = log.scrollHeight;
  };
})();

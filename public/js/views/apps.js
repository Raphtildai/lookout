import { bars, certDays, health, lastCheckAgo, lastLatency, serverReadings, sparkline, uptime } from "../health.js";
import { ago, api, colorFor, confirmBox, copy, esc, icon, modal } from "../util.js";

let registry = null; // full configs from /api/apps (owner only)

async function loadRegistry() {
  registry = await api("/api/apps");
  return registry;
}

const SNIPPET_TABS = [
  ["env", ".env"],
  ["widget", "Chat widget"],
  ["php", "PHP"],
  ["laravel", "Laravel"],
  ["node", "Node.js"],
  ["python", "Python"],
  ["flutter", "Flutter"],
  ["curl", "cURL test"],
];
let snippetTab = "env";

/** Install snippets. With `secret` (right after creating or rotating) the real key is filled in. */
function snippet(kind, app, base, secret) {
  const key = secret ?? "lk_sec_…  (from your .env: LOOKOUT_SECRET_KEY)";
  const envLine = secret ? `LOOKOUT_SECRET_KEY=${secret}` : "LOOKOUT_SECRET_KEY=lk_sec_…";
  switch (kind) {
    case "env": {
      const slug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "job";
      const beats = (app.heartbeats ?? []).map((h) => `${slug(h.name)}=${h.id}`).join(",");
      return {
        code: [
          `# Lookout: ${app.name}`,
          `LOOKOUT_HUB_URL=${base}`,
          `# Chat widget (safe in HTML)`,
          `LOOKOUT_PUBLIC_KEY=${app.publicKey}`,
          `# Error reports and signed-in visitors (server-side only)`,
          secret ? `LOOKOUT_SECRET_KEY=${secret}` : `# Shown only when the app is registered or the key is rotated: keep your saved one, or rotate to get a new one.\nLOOKOUT_SECRET_KEY=`,
          `LOOKOUT_WIDGET_TITLE=${app.name} help`,
          `# Empty = the app's own /privacy page`,
          `LOOKOUT_PRIVACY_URL=`,
          ...(beats ? [`# Cron jobs that ping a heartbeat when they finish (command=heartbeat-id): rename the commands to match yours`, `LOOKOUT_HEARTBEATS=${beats}`] : []),
        ].join("\n"),
        note: secret
          ? "Everything the app needs, with the secret key filled in. Paste it into the app's .env now: the secret is not shown again."
          : "Everything the app needs. The secret key is shown only once, so it is left empty here; rotate it in the Danger zone to get a new one with this block filled in.",
      };
    }
    case "widget":
      return {
        code: `<!-- Paste before </body>. The public key only opens the chat, and only on ${app.url ? new URL(app.url.replace("{{BASE_URL}}", base)).host : "your site"}. -->\n<script src="${base}/widget.js" data-key="${app.publicKey}" data-title="${app.name} help" async></script>`,
        note: "Works on any site: plain HTML, WordPress, React, Laravel Blade. Add other domains under Settings → Allowed sites.",
      };
    case "php":
      return {
        code: `<?php\n// lookout.php: require it once from your bootstrap or index.php.\n// .env: ${envLine}\n\nfunction lookout_report(string $message, string $level = 'error', string $context = ''): void {\n    $ch = curl_init('${base}/api/events');\n    curl_setopt_array($ch, [\n        CURLOPT_POST => true,\n        CURLOPT_RETURNTRANSFER => true,\n        CURLOPT_TIMEOUT => 3,\n        CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'x-lookout-key: ' . getenv('LOOKOUT_SECRET_KEY')],\n        CURLOPT_POSTFIELDS => json_encode(compact('level', 'message', 'context')),\n    ]);\n    curl_exec($ch);\n    curl_close($ch);\n}\n\nset_exception_handler(function (Throwable $e) {\n    lookout_report(get_class($e) . ': ' . $e->getMessage(), 'error', $e->getFile() . ':' . $e->getLine());\n    error_log((string) $e);\n    http_response_code(500);\n});\n\n// Anywhere else: lookout_report('M-Pesa callback failed', 'error', 'POST /callback');`,
        note: "Plain PHP. Only needs the curl extension, which cPanel has enabled by default.",
      };
    case "laravel":
      return {
        code: `// .env\n${envLine}\n\n// bootstrap/app.php (Laravel 11+)\nuse Illuminate\\Support\\Facades\\Http;\n\n->withExceptions(function (Exceptions $exceptions) {\n    $exceptions->report(function (Throwable $e) {\n        rescue(fn () => Http::timeout(3)\n            ->withHeaders(['x-lookout-key' => env('LOOKOUT_SECRET_KEY')])\n            ->post('${base}/api/events', [\n                'level' => 'error',\n                'message' => class_basename($e) . ': ' . $e->getMessage(),\n                'context' => request()->method() . ' ' . request()->path(),\n            ]), report: false);\n    });\n})`,
        note: "On Laravel 10 and older, put the same report() callback in app/Exceptions/Handler.php → register().",
      };
    case "node":
      return {
        code: `// lookout.js: import once at startup.  .env: ${envLine}\nexport async function lookoutReport(message, level = "error", context = "") {\n  try {\n    await fetch("${base}/api/events", {\n      method: "POST",\n      headers: { "content-type": "application/json", "x-lookout-key": process.env.LOOKOUT_SECRET_KEY },\n      body: JSON.stringify({ level, message, context }),\n      signal: AbortSignal.timeout(3000),\n    });\n  } catch {}\n}\n\nprocess.on("uncaughtException", (e) => lookoutReport(\`\${e.name}: \${e.message}\`, "error", e.stack?.split("\\n")[1]?.trim()));\nprocess.on("unhandledRejection", (e) => lookoutReport(String(e)));\n\n// Express: add after your routes\nexport const lookoutErrors = (err, req, res, next) => {\n  lookoutReport(\`\${err.name}: \${err.message}\`, "error", \`\${req.method} \${req.path}\`);\n  next(err);\n};`,
        note: "Node 18+ (built-in fetch).",
      };
    case "python":
      return {
        code: `# lookout.py   .env: ${envLine}\nimport os, sys, json, urllib.request\n\ndef lookout_report(message, level="error", context=""):\n    req = urllib.request.Request(\n        "${base}/api/events",\n        data=json.dumps({"level": level, "message": message, "context": context}).encode(),\n        headers={"content-type": "application/json", "x-lookout-key": os.environ["LOOKOUT_SECRET_KEY"]},\n    )\n    try:\n        urllib.request.urlopen(req, timeout=3)\n    except Exception:\n        pass\n\n_default_hook = sys.excepthook\ndef _hook(t, e, tb):\n    lookout_report(f"{t.__name__}: {e}")\n    _default_hook(t, e, tb)\nsys.excepthook = _hook`,
        note: "Standard library only. In Flask or Django, call lookout_report() from your error handler.",
      };
    case "flutter":
      return {
        code: `// Mobile apps cannot keep a secret: anyone can extract it from the app.\n// Prefer reporting from your backend. If you report from the app, rotate the key when abused.\nimport 'dart:convert';\nimport 'package:flutter/foundation.dart';\nimport 'package:http/http.dart' as http;\n\nconst _lookoutKey = String.fromEnvironment('LOOKOUT_SECRET_KEY'); // flutter run --dart-define=LOOKOUT_SECRET_KEY=...\n\nFuture<void> lookoutReport(String message, {String context = ''}) async {\n  try {\n    await http.post(Uri.parse('${base}/api/events'),\n        headers: {'content-type': 'application/json', 'x-lookout-key': _lookoutKey},\n        body: jsonEncode({'level': 'error', 'message': message, 'context': context}))\n      .timeout(const Duration(seconds: 3));\n  } catch (_) {}\n}\n\nvoid main() {\n  FlutterError.onError = (d) { lookoutReport(d.exceptionAsString()); FlutterError.presentError(d); };\n  PlatformDispatcher.instance.onError = (e, s) { lookoutReport(e.toString()); return false; };\n  runApp(const MyApp());\n}`,
        note: "Uses the http package. See the warning at the top about keys in mobile apps.",
      };
    case "curl":
      return {
        code: `curl -X POST ${base}/api/events \\\n  -H "content-type: application/json" \\\n  -H "x-lookout-key: ${key}" \\\n  -d '{"level":"error","message":"Test event from my terminal","context":"setup"}'`,
        note: `Send ${app.errorThreshold} errors within 5 minutes to trigger an alert (the threshold is under Settings).`,
      };
  }
}

function snippetsHtml(app, base, secret) {
  const s = snippet(snippetTab, app, base, secret);
  return `<div class="code-tabs" data-snippets>
    <div class="tabbar">${SNIPPET_TABS.map(([k, l]) => `<button data-snip="${k}" class="${k === snippetTab ? "on" : ""}">${l}</button>`).join("")}</div>
    <div class="code-wrap"><pre><code>${esc(s.code)}</code></pre><button class="btn sm copy" data-copy-code>${icon("copy")} Copy</button></div>
    <div class="code-note">${esc(s.note)}</div></div>`;
}

function wireSnippets(root, app, base, secret) {
  root.addEventListener("click", (e) => {
    const t = e.target.closest("[data-snip]");
    if (t) {
      snippetTab = t.dataset.snip;
      root.querySelector("[data-snippets]").outerHTML = snippetsHtml(app, base, secret);
      return;
    }
    const c = e.target.closest("[data-copy-code]");
    if (c) copy(snippet(snippetTab, app, base, secret).code, c);
  });
}

async function showSecret(app, base, secret, title) {
  await modal({
    wide: true,
    html: `<div class="modal-head"><h2>${esc(title)}</h2><p>Install Lookout in ${esc(app.name)} with the snippets below.</p></div>
      <div class="modal-body">
        <div class="callout warn">${icon("key")}<div><b>Copy the secret key now.</b> It is shown only once; Lookout keeps only a fingerprint of it. Put it in the app's server-side <code>.env</code> as <code>LOOKOUT_SECRET_KEY</code> (the <b>.env</b> tab below has every line ready to paste), never in HTML or a mobile app.</div></div>
        <div class="field"><label>Secret key (for error events)</label><div class="keybox"><code>${esc(secret)}</code><button class="btn sm" data-copy-secret>${icon("copy")} Copy</button></div></div>
        <div class="field"><label>Public key (for the chat widget)</label><div class="keybox"><code>${esc(app.publicKey)}</code></div></div>
        ${snippetsHtml(app, base, secret)}
      </div>
      <div class="modal-foot"><button class="btn primary" data-close>I've saved the key</button></div>`,
    onMount: (m) => {
      m.querySelector("[data-copy-secret]").addEventListener("click", (e) => copy(secret, e.currentTarget));
      wireSnippets(m, app, base, secret);
    },
  });
}

async function registerFlow(ctx) {
  const created = await modal({
    html: `<form>
      <div class="modal-head"><h2>Register an app</h2><p>Lookout will watch it, give it a support assistant and alert you about it.</p></div>
      <div class="modal-body">
        <div class="field"><label for="r-name">Name</label><input class="input" id="r-name" name="name" required maxlength="80" placeholder="e.g. Hostel booking" /></div>
        <div class="field"><label for="r-url">Website URL</label><input class="input" id="r-url" name="url" placeholder="https://booking.tildaitech.com" /><span class="help">Checked for uptime, speed and its SSL certificate. Leave empty for apps without a website (jobs, bots).</span></div>
        <div class="field"><label for="r-health">Health check path <span class="faint">(optional)</span></label><input class="input" id="r-health" name="healthPath" placeholder="/api/health" /></div>
        <div class="field"><label for="r-desc">What does it do?</label><textarea class="textarea" id="r-desc" name="description" maxlength="300" placeholder="One or two sentences. Used to route emails and to brief the assistant."></textarea></div>
        <p class="error-text small" style="color:var(--bad-text);margin:0" hidden></p>
      </div>
      <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${icon("plus")} Register app</button></div></form>`,
    onMount: (m, close) => {
      m.querySelector("form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const f = Object.fromEntries(new FormData(e.currentTarget));
        const btn = m.querySelector("button.primary");
        btn.disabled = true;
        try {
          close(await api("/api/apps", { body: f }));
        } catch (err) {
          const p = m.querySelector(".error-text");
          p.hidden = false;
          p.textContent = err.message;
          btn.disabled = false;
        }
      });
    },
  });
  if (!created) return;
  await Promise.all([loadRegistry(), ctx.refresh()]);
  await showSecret(created.app, registry.baseUrl, created.secret, `${created.app.name} is registered`);
  location.hash = `#/apps/${created.app.id}`;
}

// ---------- List ----------
export const list = {
  title: "Apps & keys",
  live: true,
  render(ctx) {
    const d = ctx.data;
    return `<div class="page-head"><div><h1>Apps &amp; keys</h1><p>Every app Lookout watches. Register a new project in a minute: paste one script tag and one key.</p></div>
      ${d.admin ? `<button class="btn primary" data-register>${icon("plus")} Register an app</button>` : ""}</div>
      ${d.admin ? "" : `<div class="callout info" style="margin-bottom:16px">${icon("lock")}<div>${ctx.session.user ? "You can see every app. Ask an admin if you need to register apps, see keys or change settings." : `You are viewing the public demo. <a href="#/login">Sign in</a> to register apps, see keys and change settings.`}</div></div>`}
      <div class="card table-wrap"><table class="table">
        <thead><tr><th>App</th><th>Status</th><th>Uptime</th><th>Latency</th><th>Features</th><th>Last check</th></tr></thead>
        <tbody>${d.apps.map((a) => row(a, d)).join("")}</tbody></table></div>`;
  },
  mount(el, ctx) {
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-register]")) return loadRegistry().then(() => registerFlow(ctx));
      const tr = e.target.closest("tr[data-id]");
      if (tr) location.hash = `#/apps/${tr.dataset.id}`;
    });
  },
};

function row(a, d) {
  const h = health(a, d);
  const up = uptime(a);
  const ms = lastLatency(a);
  const initials = a.type === "server" ? icon("server") : esc(a.name.replace(/[^\p{L}\p{N} ]/gu, "").split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase());
  const feats = a.type === "server" ? ["Your apps' CPU · memory · files · disk"] : [a.chat ? "Chat" : null, a.monitored ? "Monitoring" : null, a.heartbeats.length ? `${a.heartbeats.length} heartbeat${a.heartbeats.length > 1 ? "s" : ""}` : null].filter(Boolean);
  return `<tr data-id="${a.id}">
    <td><div class="app-cell"><span class="app-icon" style="background:${a.type === "server" ? "var(--text-2)" : colorFor(a.id)}">${initials}</span><div><b>${esc(a.name)}</b><small>${esc(a.url || a.description || "")}</small></div></div></td>
    <td><span class="row" style="gap:8px;flex-wrap:nowrap"><span class="sdot ${h.cls}"></span>${h.label}</span></td>
    <td>${up ?? "–"}${up !== null ? "%" : ""}</td>
    <td>${ms ?? "–"}${ms !== null ? " ms" : ""}</td>
    <td><div class="row">${feats.map((f) => `<span class="badge">${f}</span>`).join("") || '<span class="faint">–</span>'}</div></td>
    <td class="muted">${lastCheckAgo(a)}</td></tr>`;
}

// ---------- Detail ----------
export const detail = {
  title: "App",
  live: false,
  render(ctx) {
    const d = ctx.data;
    const a = d.apps.find((x) => x.id === ctx.params.id);
    if (!a) return `<div class="card empty"><b>App not found</b><a href="#/apps">Back to apps</a></div>`;
    const cfg = registry?.apps.find((x) => x.id === a.id);
    const base = registry?.baseUrl ?? d.baseUrl;
    const owner = d.admin && cfg;
    const sections = owner
      ? [["status", "Status"], ...(a.type === "web" ? [["install", "Install"]] : []), ["settings", "Settings"], ...(a.type === "web" ? [["knowledge", "Assistant notes"], ["heartbeats", "Heartbeats"]] : []), ["danger", "Danger zone"]]
      : [["status", "Status"]];
    return `<div class="page-head"><div class="row" style="gap:14px"><span class="app-icon" style="width:44px;height:44px;border-radius:12px;font-size:16px;background:${a.type === "server" ? "var(--text-2)" : colorFor(a.id)}">${a.type === "server" ? icon("server") : esc(a.name[0])}</span>
        <div><h1>${esc(a.name)}</h1><p>${a.url ? `<a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.url)} ${icon("external")}</a>` : esc(a.description)}</p></div></div>
        ${owner && a.type === "web" ? `<button class="btn" data-check-now>${icon("refresh")} Check now</button>` : ""}</div>
      ${d.admin || a.type !== "web" ? "" : `<div class="callout info" style="margin-bottom:16px">${icon("lock")}<div>${ctx.session.user ? "Only admins can see keys and settings." : `<a href="#/login">Sign in</a> as an admin to see keys and settings.`}</div></div>`}
      <div class="detail">
        <nav class="subnav">${sections.map(([k, l]) => `<a href="#/apps/${a.id}" data-jump="${k}">${l}</a>`).join("")}</nav>
        <div>${statusSection(a, d)}${owner ? ownerSections(a, cfg, base) : ""}</div>
      </div>`;
  },
  async mount(el, ctx) {
    if (ctx.data.admin && (!registry || !registry.apps.find((x) => x.id === ctx.params.id))) {
      try {
        await loadRegistry();
        ctx.rerender();
      } catch {}
    }
    const a = registry?.apps.find((x) => x.id === ctx.params.id);
    el.addEventListener("click", async (e) => {
      const jump = e.target.closest("[data-jump]");
      if (jump) {
        e.preventDefault();
        el.querySelector(`#sec-${jump.dataset.jump}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      if (!a) return;
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (e.target.closest("[data-check-now]")) {
        const b = e.target.closest("button");
        b.disabled = true;
        try {
          await api(`/api/apps/${a.id}/check-now`, { body: {} });
          ctx.toast("Checked just now", "ok", "check");
          await ctx.refresh();
          ctx.rerender();
        } finally {
          b.disabled = false;
        }
      } else if (act === "copy-pub") copy(a.publicKey, e.target.closest("button"));
      else if (act === "copy-hb") copy(e.target.closest("[data-url]").dataset.url, e.target.closest("button"));
      else if (act === "rotate-secret") {
        if (!(await confirmBox("Rotate the secret key?", "The current key stops working immediately. Update LOOKOUT_SECRET_KEY in the app's .env right after.", "Rotate key", true))) return;
        const { secret } = await api(`/api/apps/${a.id}/rotate-secret`, { body: {} });
        await loadRegistry();
        await showSecret(registry.apps.find((x) => x.id === a.id), registry.baseUrl, secret, "New secret key");
        ctx.rerender();
      } else if (act === "rotate-public") {
        if (!(await confirmBox("Rotate the public key?", "The chat widget stops working until you update data-key on the site.", "Rotate key", true))) return;
        await api(`/api/apps/${a.id}/rotate-public`, { body: {} });
        await loadRegistry();
        ctx.toast("Public key rotated", "ok", "key");
        ctx.rerender();
      } else if (act === "delete") {
        if (!(await confirmBox(`Remove ${a.name}?`, "Lookout stops watching it and both keys stop working. History stays in the incident list.", "Remove app", true))) return;
        await api(`/api/apps/${a.id}`, { method: "DELETE" });
        await loadRegistry();
        await ctx.refresh();
        location.hash = "#/apps";
      } else if (act === "hb-remove") {
        await api(`/api/apps/${a.id}/heartbeats/${e.target.closest("[data-hb]").dataset.hb}`, { method: "DELETE" });
        await loadRegistry();
        ctx.rerender();
      }
    });
    if (a) wireSnippets(el, a, registry.baseUrl, null);
    el.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!a) return;
      const form = e.target;
      const btn = form.querySelector("button[type=submit], button:not([type])");
      if (btn) btn.disabled = true;
      try {
        if (form.dataset.form === "heartbeat") {
          const f = Object.fromEntries(new FormData(form));
          await api(`/api/apps/${a.id}/heartbeats`, { body: { name: f.name, everyMin: Number(f.everyMin) } });
        } else {
          await api(`/api/apps/${a.id}`, { method: "PATCH", body: formToPatch(form) });
        }
        await loadRegistry();
        await ctx.refresh();
        ctx.toast("Saved", "ok", "check");
        ctx.rerender();
      } catch (err) {
        ctx.toast(err.message, "bad", "alert");
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  },
};

function formToPatch(form) {
  const f = new FormData(form);
  const out = { settings: {} };
  for (const [k, v] of f.entries()) {
    if (k.startsWith("s.")) out.settings[k.slice(2)] = v;
    else out[k] = v;
  }
  for (const el of form.querySelectorAll("input[type=checkbox][name^='s.']")) out.settings[el.name.slice(2)] = el.checked;
  if ("quietFrom" in out.settings || "quietTo" in out.settings) {
    const { quietFrom, quietTo } = out.settings;
    out.settings.quietHours = out.settings.quietEnabled && quietFrom && quietTo ? { from: quietFrom, to: quietTo } : null;
    delete out.settings.quietFrom;
    delete out.settings.quietTo;
    delete out.settings.quietEnabled;
  }
  if (!Object.keys(out.settings).length) delete out.settings;
  return out;
}

function statusSection(a, d) {
  const h = health(a, d);
  if (a.type === "server") {
    const r = serverReadings(a);
    const tileFor = (k, label, info) => `<div class="card kpi"><div class="label">${label}</div><div class="value" style="font-size:20px">${r[k] ? esc(r[k].detail) : "–"}</div><div class="hint">${!r[k] ? "no reading yet" : info ?? (r[k].ok ? "within limits" : "over the limit")}</div></div>`;
    return `<section class="card section" id="sec-status"><div class="card-head"><h3>Status</h3><span class="row"><span class="sdot ${h.cls}"></span>${h.label}</span></div>
      <div class="section-body"><div class="kpis server-kpis">${tileFor("cpu", "CPU · your apps")}${tileFor("memory", "Memory · your apps")}${tileFor("files", "Files · plan limit", r.files && !r.files.ok ? "over the alert level: delete caches, old files" : undefined)}${tileFor("disk", "Disk")}${tileFor("load", "Load · whole server", "other accounts included · never alerts")}</div>
      <p class="small muted" style="margin:0">CPU and memory add up your own processes (Lookout and your apps), which is what the host's limits count. Files counts everything in your home folder against the plan's file limit, every 30 minutes. Server load covers the whole shared machine, so it mostly shows other accounts' work: it is shown for context and never alerts. Alerts after three readings in a row over a limit.</p></div></section>`;
  }
  const up = uptime(a);
  const ms = lastLatency(a);
  const cert = certDays(a);
  const stat = (label, v) => `<div class="card kpi"><div class="label">${label}</div><div class="value" style="font-size:22px">${v}</div></div>`;
  return `<section class="card section" id="sec-status"><div class="card-head"><h3>Status</h3><span class="row"><span class="sdot ${h.cls}"></span>${h.label}</span></div>
    <div class="section-body">
      ${h.mine.map((i) => `<div class="callout bad">${icon("alert")}<div><b>${esc(i.triage?.title ?? i.kind)}</b><br>${esc(i.triage?.likely_cause ?? i.signal)}</div></div>`).join("")}
      <div class="kpis" style="grid-template-columns:repeat(4,minmax(0,1fr))">${stat("Uptime", up === null ? "–" : `${up}%`)}${stat("Latency", ms === null ? "–" : `${ms} ms`)}${stat("Errors (5 min)", a.errors5m)}${stat("Certificate", cert === null ? "–" : `${cert} days`)}</div>
      <div><div class="small muted" style="margin-bottom:4px">Recent checks</div>${bars(a, 60)}</div>
      ${a.monitored ? `<div><div class="small muted">Response time</div>${sparkline(a, 60)}</div>` : `<p class="muted small" style="margin:0">Monitoring is off for this app${a.url ? "" : " (no website URL)"}.</p>`}
      ${a.heartbeats.length ? `<div class="small muted">Heartbeats: ${a.heartbeats.map((h2) => `${esc(h2.name)} (${h2.lastAt ? `last ping ${new Date(h2.lastAt).toLocaleString()}` : "never pinged"})`).join(" · ")}</div>` : ""}
    </div></section>`;
}

/** A cron schedule matching the heartbeat interval, for the copyable example line. */
function cronFor(min) {
  if (min < 60) return `*/${min} * * * *`;
  if (min % 1440 === 0) return min === 1440 ? "0 3 * * *" : `0 3 */${min / 1440} * *`;
  if (min % 60 === 0 && 1440 % min === 0) return `0 */${min / 60} * * *`;
  return `*/${Math.min(min, 59)} * * * *`;
}

/** Whether the app tells the chat who is signed in, from what the hub saw on recent messages. */
function identityStatus(a) {
  const log = a?.identity ?? {};
  const when = (t) => (t ? ago(t) : "never");
  const failNewest = log.failAt && log.failAt > (log.okAt ?? 0);
  if (failNewest)
    return `<div class="callout bad">${icon("alert")}<div><b>Signed-in visitors: the hub refused the app's token</b> (${when(log.failAt)}).<br>${esc(log.failReason ?? "")}.<br><span class="small">Visitors are treated as signed out until this is fixed.</span></div></div>`;
  if (log.okAt)
    return `<div class="callout info">${icon("check")}<div><b>Signed-in visitors are recognised.</b> Last valid token ${when(log.okAt)}${log.noneAt ? `; last message without one (a signed-out visitor) ${when(log.noneAt)}` : ""}.</div></div>`;
  if (log.noneAt)
    return `<div class="callout warn">${icon("alert")}<div><b>No signed-in visitor seen yet.</b> Chat messages arrive without a sign-in token (last ${when(log.noneAt)}). If you tested while signed in, the app is not sending <code>data-user</code>: for Django apps set <code>LOOKOUT_IDENTIFY_USERS=True</code> with <code>LOOKOUT_SECRET_KEY</code> in the app's .env and restart it.</div></div>`;
  return `<div class="callout info">${icon("user")}<div><b>Signed-in visitors:</b> no chat messages yet. Once visitors chat, this says whether the app tells the assistant who they are.</div></div>`;
}

const sw = (name, checked, title, help) =>
  `<div class="toggle-row"><div class="grow"><b>${title}</b><small>${help}</small></div><label class="switch"><input type="checkbox" name="${name}" ${checked ? "checked" : ""}><span></span></label></div>`;

function ownerSections(a, cfg, base) {
  const s = cfg.settings;
  const web = cfg.type === "web";
  const install = web ? `<section class="card section" id="sec-install"><div class="card-head"><h3>Install</h3><span class="sub">Two keys, like an analytics project</span></div>
    <div class="section-body">
      <div class="form-grid">
        <div class="field"><label>Public key <span class="faint">(chat widget, safe in HTML)</span></label><div class="keybox"><code>${esc(cfg.publicKey)}</code><button class="btn sm" data-act="copy-pub">${icon("copy")}</button></div></div>
        <div class="field"><label>Secret key <span class="faint">(error events, server-side only)</span></label><div class="keybox"><code>lk_sec_••••••••••••${esc(cfg.secretHint)}</code><button class="btn sm" data-act="rotate-secret">${icon("refresh")} Rotate</button></div></div>
      </div>
      ${snippetsHtml(cfg, base, null)}
      ${s.chat ? identityStatus(a) : ""}
    </div></section>` : "";

  const q = s.quietHours;
  const settings = `<section class="card section" id="sec-settings"><div class="card-head"><h3>Settings</h3></div>
    <form data-form="settings">
    <div class="section-body">
      <div class="form-grid">
        <div class="field"><label>Name</label><input class="input" name="name" value="${esc(cfg.name)}" maxlength="80"></div>
        ${web ? `<div class="field"><label>Website URL</label><input class="input" name="url" value="${esc(cfg.url)}" placeholder="https://…"></div>
        <div class="field"><label>Health check path</label><input class="input" name="healthPath" value="${esc(cfg.healthPath)}" placeholder="/api/health"></div>` : ""}
        <div class="field ${web ? "" : "full"}"><label>Check every (seconds)</label><input class="input" type="number" min="15" max="3600" name="intervalSec" value="${cfg.intervalSec}"></div>
        ${web ? `<div class="field"><label>Slow when over (ms)</label><input class="input" type="number" min="200" max="30000" name="maxMs" value="${cfg.maxMs}"></div>
        <div class="field"><label>Alert after N errors in 5 min</label><input class="input" type="number" min="1" max="1000" name="errorThreshold" value="${cfg.errorThreshold}"></div>` : ""}
        <div class="field full"><label>Description</label><textarea class="textarea" name="description" maxlength="300" style="min-height:60px">${esc(cfg.description)}</textarea><span class="help">Helps Claude route emails to this app.</span></div>
      </div>
      <div>
        ${sw("s.monitor", s.monitor, "Monitoring", web ? "Uptime, speed and certificate checks" : "Your apps' CPU and memory, and the disk")}
        ${web ? sw("s.chat", s.chat, "Support assistant", "Answer this app's users with the chat widget") : ""}
        ${web ? sw("s.errorAlerts", s.errorAlerts, "Error alerts", "Alert when the app reports a burst of errors") : ""}
        ${sw("s.quietEnabled", !!q, "Quiet hours", "Hold back everything except critical problems")}
      </div>
      <div class="form-grid">
        <div class="field"><label>Quiet from</label><input class="input" type="time" name="s.quietFrom" value="${q?.from ?? "23:00"}"></div>
        <div class="field"><label>Quiet until</label><input class="input" type="time" name="s.quietTo" value="${q?.to ?? "07:00"}"></div>
        ${web ? `<div class="field"><label>Chat messages per day</label><input class="input" type="number" min="0" max="100000" name="s.chatDailyLimit" value="${s.chatDailyLimit}"><span class="help">A budget so a busy widget can't run up the AI bill.</span></div>
        <div class="field"><label>Allowed sites for the widget</label><input class="input" name="s.allowedOrigins" value="${esc(s.allowedOrigins.join(", "))}" placeholder="https://www.example.com"><span class="help">The app's own URL is always allowed.</span></div>
        <div class="field"><label>Email: sender domains</label><input class="input" name="s.emailDomains" value="${esc(s.emailDomains.join(", "))}" placeholder="safaricom.co.ke, customer-domain.com"><span class="help">Mail from these domains is linked to this app.</span></div>
        <div class="field"><label>Email: keywords</label><input class="input" name="s.emailKeywords" value="${esc(s.emailKeywords.join(", "))}" placeholder="wifi, hotspot, m-pesa"></div>` : ""}
      </div>
    </div>
    <div class="save-bar"><button class="btn primary" type="submit">Save settings</button></div></form></section>`;

  const knowledge = web ? `<section class="card section" id="sec-knowledge"><div class="card-head"><h3>Assistant notes</h3><span class="sub">What the support assistant knows about ${esc(cfg.name)}</span></div>
    <form data-form="knowledge"><div class="section-body">
      <div class="callout info">${icon("sparkles")}<div>Write FAQs, prices, policies and contacts in Markdown. The assistant answers only from these notes and says when it doesn't know. Lines with <code>TODO(owner)</code> are treated as unknown. A <b>Runbook (for the owner)</b> section is used for incident diagnosis and is never shown to visitors.</div></div>
      <textarea class="textarea code" name="knowledge" spellcheck="false">${esc(cfg.knowledge)}</textarea>
    </div><div class="save-bar"><button class="btn primary" type="submit">Save notes</button></div></form></section>` : "";

  const heartbeats = web ? `<section class="card section" id="sec-heartbeats"><div class="card-head"><h3>Heartbeats</h3><span class="sub">For cron jobs, queues and backups</span></div>
    <div class="section-body">
      <p class="muted" style="margin:0">Each job pings its URL when it finishes. If a ping is late by half its interval, Lookout alerts you, so a job that silently stopped gets noticed.</p>
      ${cfg.heartbeats.length ? `<div>${cfg.heartbeats.map((h) => {
        const url = `${base}/api/hb/${h.id}`;
        return `<div class="hb-row" data-hb="${h.id}" data-url="${esc(url)}"><div><b>${esc(h.name)}</b> <span class="muted small">every ${h.everyMin} min · ${h.lastAt ? `last ping ${new Date(h.lastAt).toLocaleString()}` : "never pinged yet"}</span>
          <div class="keybox" style="margin-top:6px"><code>${esc(`${cronFor(h.everyMin)} /path/to/job && curl -fsS ${url} > /dev/null`)}</code></div></div>
          <button class="btn sm" data-act="copy-hb">${icon("copy")} URL</button><button class="btn sm danger-ghost" data-act="hb-remove">${icon("trash")}</button></div>`;
      }).join("")}</div>` : ""}
      <form data-form="heartbeat" class="input-group"><input class="input" name="name" placeholder="Job name, e.g. nightly backup" required maxlength="60"><input class="input" type="number" name="everyMin" min="1" max="10080" value="60" style="width:110px" title="Expected every N minutes"><button class="btn" type="submit">${icon("plus")} Add</button></form>
    </div></section>` : "";

  const danger = `<section class="card section danger-zone" id="sec-danger"><div class="card-head"><h3>Danger zone</h3></div>
    ${web ? `<div class="danger-row"><div class="grow"><b>Rotate secret key</b><small>If it leaked. The old key stops working at once.</small></div><button class="btn danger-ghost" data-act="rotate-secret">${icon("key")} Rotate secret</button></div>
    <div class="danger-row"><div class="grow"><b>Rotate public key</b><small>If someone embeds your widget elsewhere. Update data-key afterwards.</small></div><button class="btn danger-ghost" data-act="rotate-public">${icon("refresh")} Rotate public</button></div>` : ""}
    ${cfg.id !== "server" ? `<div class="danger-row"><div class="grow"><b>Remove this app</b><small>Stop watching it and revoke both keys.</small></div><button class="btn danger" data-act="delete">${icon("trash")} Remove</button></div>` : `<div class="danger-row"><div class="grow"><b>This server</b><small>Can't be removed; turn its monitoring off in Settings instead.</small></div></div>`}
  </section>`;

  return install + settings + knowledge + heartbeats + danger;
}

export const resetRegistry = () => (registry = null);

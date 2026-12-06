import tls from "node:tls";
import { apps, env, type AppConfig, type Check } from "./config.js";
import { raise, resolve } from "./incidents.js";
import { save, state, type CheckResult } from "./store.js";

export async function runCheck(c: Check): Promise<CheckResult> {
  const at = Date.now();
  if (c.type === "http") {
    try {
      const r = await fetch(c.url, { redirect: "follow", signal: AbortSignal.timeout(Math.max(c.maxMs * 4, 8000)), headers: { "user-agent": "Lookout-monitor/1.0" } });
      await r.arrayBuffer();
      const ms = Date.now() - at;
      const ok = r.status === c.expectStatus;
      return { at, check: c.name, ok, status: r.status, ms, detail: ok ? "" : `expected ${c.expectStatus}` };
    } catch (e) {
      return { at, check: c.name, ok: false, status: null, ms: Date.now() - at, detail: e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e) };
    }
  }
  return new Promise((done) => {
    const sock = tls.connect({ host: c.host, port: 443, servername: c.host, timeout: 8000 }, () => {
      const cert = sock.getPeerCertificate();
      sock.end();
      const days = Math.floor((new Date(cert.valid_to).getTime() - at) / 86400_000);
      done({ at, check: c.name, ok: days >= c.warnDays, status: null, ms: Date.now() - at, detail: `expires in ${days} days` });
    });
    sock.on("error", (e) => done({ at, check: c.name, ok: false, status: null, ms: null, detail: `TLS error: ${e.message}` }));
    sock.on("timeout", () => {
      sock.destroy();
      done({ at, check: c.name, ok: false, status: null, ms: null, detail: "TLS timeout" });
    });
  });
}

/**
 * Turns raw results into incidents. Pure rules, so they are fast, testable and
 * keep working when the model is unavailable:
 * - down: an HTTP check failed twice in a row; resolved after two passes
 * - slow: three slow responses in a row
 * - cert: a certificate expires within warnDays
 * - errors: errorThreshold or more error events in the last 5 minutes
 */
export async function evaluate(app: AppConfig, now = Date.now()): Promise<void> {
  const history = state.checks[app.id] ?? [];
  const last = (name: string, n: number) => history.filter((h) => h.check === name).slice(-n);

  const failing: string[] = [];
  const slow: string[] = [];
  let anyHttp = false;
  let allRecovered = true;
  for (const c of app.checks) {
    if (c.type === "tls") {
      const [r] = last(c.name, 1);
      if (!r) continue;
      if (!r.ok) await raise(app.id, "cert", `${c.host}: ${r.detail}`, now);
      else await resolve(app.id, "cert", now);
      continue;
    }
    anyHttp = true;
    const two = last(c.name, 2);
    if (two.length === 2 && two.every((r) => !r.ok)) failing.push(`${c.name}: ${two[1].status ?? "no response"} ${two[1].detail}`.trim());
    if (!(two.length === 2 && two.every((r) => r.ok))) allRecovered = false;
    const three = last(c.name, 3);
    if (three.length === 3 && three.every((r) => r.ok && (r.ms ?? 0) > c.maxMs))
      slow.push(`${c.name}: ${three.map((r) => r.ms).join(", ")} ms (limit ${c.maxMs})`);
  }
  if (anyHttp) {
    if (failing.length) await raise(app.id, "down", failing.join("; "), now);
    else if (allRecovered) await resolve(app.id, "down", now);
    if (slow.length) await raise(app.id, "slow", slow.join("; "), now);
    else if (allRecovered) await resolve(app.id, "slow", now);
  }

  const recent = (state.events[app.id] ?? []).filter((e) => e.level === "error" && now - e.at < 5 * 60_000);
  if (recent.length >= app.errorThreshold) {
    const top = mostCommon(recent.map((e) => e.message.slice(0, 120)));
    await raise(app.id, "errors", `${recent.length} errors in 5 min; most common: "${top}"`, now);
  } else if (recent.length === 0) await resolve(app.id, "errors", now);
}

function mostCommon(xs: string[]): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

export async function checkApp(app: AppConfig) {
  const results = await Promise.all(app.checks.map(runCheck));
  (state.checks[app.id] ??= []).push(...results);
  save();
  await evaluate(app);
}

export function startMonitor() {
  for (const app of apps) {
    if (app.id !== "demo-shop" && !env.monitorExternal) continue;
    const tick = () => checkApp(app).catch((e) => console.error(`monitor ${app.id}:`, e));
    setTimeout(tick, 3000);
    setInterval(tick, app.intervalSec * 1000);
  }
}

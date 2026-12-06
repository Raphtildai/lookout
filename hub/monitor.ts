import fs from "node:fs";
import os from "node:os";
import tls from "node:tls";
import { env } from "./config.js";
import { raise, resolve } from "./incidents.js";
import { listApps, type AppConfig, type Check } from "./registry.js";
import { save, state, type CheckResult } from "./store.js";

const resolveUrl = (u: string) => u.replace("{{BASE_URL}}", env.baseUrl);

export async function runCheck(c: Check): Promise<CheckResult> {
  const at = Date.now();
  if (c.type === "http") {
    try {
      const r = await fetch(resolveUrl(c.url), { redirect: "follow", signal: AbortSignal.timeout(Math.max(c.maxMs * 4, 8000)), headers: { "user-agent": "Lookout-monitor/1.0" } });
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

/** Disk, memory and load of the machine Lookout runs on (the same one as the apps). */
export function serverSample(at = Date.now()): CheckResult[] {
  const out: CheckResult[] = [];
  try {
    const s = fs.statfsSync(env.server.diskPath);
    const used = Math.round((1 - s.bavail / s.blocks) * 100);
    out.push({ at, check: "disk", ok: used < env.server.diskPct, status: null, ms: null, detail: `${used}% used`, value: used });
  } catch (e) {
    out.push({ at, check: "disk", ok: true, status: null, ms: null, detail: "unavailable" });
  }
  const freePct = Math.round((os.freemem() / os.totalmem()) * 100);
  out.push({ at, check: "memory", ok: freePct > env.server.memFreePct, status: null, ms: null, detail: `${freePct}% free`, value: 100 - freePct });
  const load = os.loadavg()[0] / Math.max(1, os.cpus().length);
  out.push({ at, check: "load", ok: load < env.server.loadPerCpu, status: null, ms: null, detail: `${load.toFixed(2)} per CPU`, value: Math.round(load * 100) / 100 });
  return out;
}

/**
 * Turns raw results into incidents. Plain rules: fast, testable, and they keep
 * working when the model is unavailable.
 * - down: an HTTP check failed twice in a row; resolved after two passes
 * - slow: three slow responses in a row
 * - cert: a certificate expires within warnDays
 * - errors: errorThreshold or more error events in 5 minutes (if error alerts are on)
 * - heartbeat: a cron job or worker missed its ping by 50%
 * - server: disk, memory or load over the limit three samples in a row
 */
export async function evaluate(app: AppConfig, now = Date.now()): Promise<void> {
  const history = state.checks[app.id] ?? [];
  const last = (name: string, n: number) => history.filter((h) => h.check === name).slice(-n);

  if (app.type === "server") {
    const bad = ["disk", "memory", "load"].flatMap((n) => {
      const three = last(n, 3);
      return three.length === 3 && three.every((r) => !r.ok) ? [`${n}: ${three[2].detail}`] : [];
    });
    if (bad.length) await raise(app.id, "server", bad.join("; "), now);
    else if (["disk", "memory", "load"].every((n) => last(n, 1)[0]?.ok !== false)) await resolve(app.id, "server", now);
    return;
  }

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

  if (app.settings.errorAlerts) {
    const recent = (state.events[app.id] ?? []).filter((e) => e.level === "error" && now - e.at < 5 * 60_000);
    if (recent.length >= app.errorThreshold) {
      const top = mostCommon(recent.map((e) => e.message.slice(0, 120)));
      await raise(app.id, "errors", `${recent.length} errors in 5 min; most common: "${top}"`, now);
    } else if (recent.length === 0) await resolve(app.id, "errors", now);
  }

  await evaluateHeartbeats(app, now);
}

export async function evaluateHeartbeats(app: AppConfig, now = Date.now()) {
  if (!app.heartbeats.length) return;
  const missed = app.heartbeats.filter((h) => now - (h.lastAt ?? h.createdAt) > h.everyMin * 60_000 * 1.5);
  if (missed.length)
    await raise(app.id, "heartbeat", missed.map((h) => `${h.name}: ${h.lastAt ? `last ping ${Math.round((now - h.lastAt) / 60000)} min ago` : "never pinged"} (expected every ${h.everyMin} min)`).join("; "), now);
  else await resolve(app.id, "heartbeat", now);
}

function mostCommon(xs: string[]): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

export async function checkApp(app: AppConfig) {
  const results = app.type === "server" ? serverSample() : await Promise.all(app.checks.map(runCheck));
  (state.checks[app.id] ??= []).push(...results);
  save();
  await evaluate(app);
}

const lastRun = new Map<string, number>();
const running = new Set<string>();

/** One scheduler for every registered app: new apps are picked up without a restart. */
export function startMonitor() {
  const tick = () => {
    const now = Date.now();
    for (const app of listApps()) {
      if (!app.settings.monitor || running.has(app.id)) continue;
      const external = app.type === "web" && !app.url.startsWith("{{BASE_URL}}");
      if (external && !env.monitorExternal) continue;
      if (now - (lastRun.get(app.id) ?? 0) < app.intervalSec * 1000) {
        // Heartbeats are cheap; check them every tick so a missed cron is noticed quickly.
        if (now - (lastRun.get(`hb:${app.id}`) ?? 0) > 30_000) {
          lastRun.set(`hb:${app.id}`, now);
          evaluateHeartbeats(app, now).catch(() => {});
        }
        continue;
      }
      lastRun.set(app.id, now);
      running.add(app.id);
      checkApp(app)
        .catch((e) => console.error(`monitor ${app.id}:`, e))
        .finally(() => running.delete(app.id));
    }
  };
  setTimeout(tick, 2000);
  setInterval(tick, 5000);
}

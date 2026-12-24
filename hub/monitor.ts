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

/** CPU ticks per process at the last sample, to turn totals into a rate. */
let lastTicks: { at: number; byPid: Map<number, number> } | null = null;
const TICKS_PER_S = 100; // USER_HZ on Linux

/**
 * Your own processes (this account's: the hub, the apps' Python and Node workers), read from
 * /proc. On shared hosting the machine's load and free memory mostly reflect other accounts,
 * which you cannot act on; what can hit your plan's limits is what your processes use.
 * Null where /proc is not readable (macOS, some containers).
 */
export function ownUsage(at = Date.now(), procDir = "/proc"): { cpuPct: number | null; memMb: number; count: number } | null {
  let pids: number[];
  try {
    pids = fs.readdirSync(procDir).filter((d) => /^\d+$/.test(d)).map(Number);
  } catch {
    return null;
  }
  const uid = process.getuid?.();
  const byPid = new Map<number, number>();
  let rssPages = 0;
  for (const pid of pids) {
    try {
      if (uid !== undefined && fs.statSync(`${procDir}/${pid}`).uid !== uid) continue;
      // Fields after the command name, which is in brackets and may contain spaces.
      const stat = fs.readFileSync(`${procDir}/${pid}/stat`, "utf8");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      byPid.set(pid, Number(f[11]) + Number(f[12])); // utime + stime
      rssPages += Number(fs.readFileSync(`${procDir}/${pid}/statm`, "utf8").split(" ")[1]) || 0;
    } catch {
      // the process ended while we read it
    }
  }
  let cpuPct: number | null = null;
  if (lastTicks && at > lastTicks.at) {
    let ticks = 0;
    // A process new since the last sample counts all its time, since it started in between.
    for (const [pid, t] of byPid) ticks += Math.max(0, t - (lastTicks.byPid.get(pid) ?? 0));
    cpuPct = Math.round((ticks / TICKS_PER_S / ((at - lastTicks.at) / 1000)) * 100);
  }
  lastTicks = { at, byPid };
  return { cpuPct, memMb: Math.round((rssPages * 4096) / 1048576), count: byPid.size };
}

/** For tests: forget the previous CPU sample. */
export const resetUsage = () => (lastTicks = null);

/**
 * Files and folders under a folder, as a hosting plan's file limit (inodes) counts them.
 * Walks without blocking: a home folder can hold hundreds of thousands of files.
 * Symlinks are counted but not followed.
 */
export async function countFiles(root: string): Promise<number> {
  let n = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let d;
    try {
      d = await fs.promises.opendir(dir);
    } catch {
      continue; // unreadable: skip
    }
    for await (const e of d) {
      n++;
      if (e.isDirectory()) stack.push(`${dir}/${e.name}`);
    }
  }
  return n;
}

/** The last file count, refreshed in the background at most every 30 minutes. */
let files: { at: number; count: number } | null = null;
let counting = false;
const FILES_EVERY_MS = 30 * 60_000;

function refreshFileCount(now: number) {
  if (counting || !env.server.filesLimit || (files && now - files.at < FILES_EVERY_MS)) return;
  counting = true;
  countFiles(env.server.filesPath)
    .then((count) => (files = { at: Date.now(), count }))
    .catch((e) => console.warn("file count failed:", e instanceof Error ? e.message : e))
    .finally(() => (counting = false));
}

/** For tests. */
export const setFileCount = (v: { at: number; count: number } | null) => (files = v);

/**
 * The server Lookout shares with the apps: disk, and the CPU and memory your own processes
 * use, which alert. The machine's load is recorded for context only (it never alerts): on
 * shared hosting it is mostly other accounts' work.
 */
export function serverSample(at = Date.now()): CheckResult[] {
  const out: CheckResult[] = [];
  try {
    const s = fs.statfsSync(env.server.diskPath);
    const used = Math.round((1 - s.bavail / s.blocks) * 100);
    out.push({ at, check: "disk", ok: used < env.server.diskPct, status: null, ms: null, detail: `${used}% used`, value: used });
  } catch (e) {
    out.push({ at, check: "disk", ok: true, status: null, ms: null, detail: "unavailable" });
  }
  refreshFileCount(at);
  if (files && env.server.filesLimit) {
    const pct = Math.round((files.count / env.server.filesLimit) * 1000) / 10;
    out.push({ at, check: "files", ok: pct < env.server.filesAlertPct, status: null, ms: null, detail: `${files.count.toLocaleString("en")} of ${env.server.filesLimit.toLocaleString("en")} (${pct}%)`, value: pct });
  }
  const own = ownUsage(at);
  if (!own) {
    out.push({ at, check: "cpu", ok: true, status: null, ms: null, detail: "unavailable" });
    out.push({ at, check: "memory", ok: true, status: null, ms: null, detail: "unavailable" });
  } else {
    const n = `${own.count} process${own.count === 1 ? "" : "es"}`;
    if (own.cpuPct !== null) out.push({ at, check: "cpu", ok: own.cpuPct < env.server.appsCpuPct, status: null, ms: null, detail: `${own.cpuPct}% of a CPU (${n})`, value: own.cpuPct });
    out.push({ at, check: "memory", ok: own.memMb < env.server.appsMemMb, status: null, ms: null, detail: `${own.memMb} MB (${n})`, value: own.memMb });
  }
  const load = os.loadavg()[0] / Math.max(1, os.cpus().length);
  const busy = load >= env.server.busyLoadPerCpu;
  out.push({ at, check: "load", ok: true, status: null, ms: null, detail: `${load.toFixed(2)} per CPU${busy ? " · busy" : ""}`, value: Math.round(load * 100) / 100 });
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
 * - server: disk, file count, or your own processes' CPU or memory, over the limit three samples in a row
 *   (the machine's load never alerts: on shared hosting it is other accounts' work)
 */
export async function evaluate(app: AppConfig, now = Date.now()): Promise<void> {
  const history = state.checks[app.id] ?? [];
  const last = (name: string, n: number) => history.filter((h) => h.check === name).slice(-n);

  if (app.type === "server") {
    const bad = ["disk", "files", "memory", "cpu"].flatMap((n) => {
      const three = last(n, 3);
      return three.length === 3 && three.every((r) => !r.ok) ? [`${n}: ${three[2].detail}`] : [];
    });
    if (bad.length) await raise(app.id, "server", bad.join("; "), now);
    else if (["disk", "files", "memory", "cpu", "load"].every((n) => last(n, 1)[0]?.ok !== false)) await resolve(app.id, "server", now);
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

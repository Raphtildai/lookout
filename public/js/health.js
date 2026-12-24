import { ago, esc } from "./util.js";

export const openIncidents = (d) => d.incidents.filter((i) => !i.resolvedAt);
export const problems = (d) => openIncidents(d).filter((i) => i.kind !== "handoff");

/** Operational / Degraded / Down for one app, from its open incidents and latest checks. */
export function health(app, d) {
  const mine = problems(d).filter((i) => i.appId === app.id);
  if (!app.monitored) return { cls: "", label: "Not monitored", mine };
  if (!app.checks.length) return { cls: "", label: "Waiting for first check", mine };
  if (mine.some((i) => i.kind === "down")) {
    const latest = new Map();
    for (const c of app.checks) if (c.status !== null || !c.ok) latest.set(c.check, c);
    const all = [...latest.values()].every((c) => !c.ok);
    return { cls: all ? "down" : "warn", label: all ? "Down" : "Degraded", mine };
  }
  if (mine.length) return { cls: "warn", label: "Degraded", mine };
  return { cls: "up", label: "Operational", mine };
}

export const httpChecks = (app) => app.checks.filter((c) => c.status !== null || (!c.ok && c.value === undefined && !/expires|TLS/.test(c.detail)));

export function uptime(app) {
  const h = httpChecks(app);
  return h.length ? Math.round((h.filter((c) => c.ok).length / h.length) * 1000) / 10 : null;
}

export function lastLatency(app) {
  const h = httpChecks(app).filter((c) => c.ms != null);
  return h.at(-1)?.ms ?? null;
}

export function certDays(app) {
  const c = [...app.checks].reverse().find((x) => /expires in/.test(x.detail));
  return c ? Number(c.detail.match(/-?\d+/)?.[0]) : null;
}

export function serverReadings(app) {
  const latest = {};
  for (const c of app.checks) latest[c.check] = c;
  return latest;
}

/** Latency line with failed checks marked in red, for the first HTTP check. */
export function sparkline(app, n = 48) {
  const h = httpChecks(app);
  const name = h[0]?.check;
  const pts = h.filter((c) => c.check === name).slice(-n);
  if (pts.length < 2) return `<div class="bars">${Array.from({ length: 24 }, () => '<i class="none"></i>').join("")}</div>`;
  const W = 240, H = 34;
  const max = Math.max(300, ...pts.map((p) => p.ms ?? 0));
  const x = (i) => (i / (pts.length - 1)) * W;
  const y = (ms) => H - 3 - ((ms ?? 0) / max) * (H - 8);
  const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.ok ? p.ms : 0).toFixed(1)}`).join(" ");
  const step = W / (pts.length - 1);
  const fails = pts.map((p, i) => (p.ok ? "" : `<rect class="fail" x="${(x(i) - step / 2).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="${H}"/><rect class="fail-top" x="${(x(i) - step / 2).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="2"/>`)).join("");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Response time of the last ${pts.length} checks">${fails}<polygon class="area" points="0,${H} ${line} ${W},${H}"/><polyline class="line" points="${line}"/></svg>`;
}

/** Uptime bars: one bar per check round, green or red. */
export function bars(app, n = 40) {
  const h = httpChecks(app);
  const name = h[0]?.check;
  const pts = h.filter((c) => c.check === name).slice(-n);
  const pad = Array.from({ length: Math.max(0, n - pts.length) }, () => '<i class="none"></i>');
  return `<div class="bars" title="Last ${pts.length} checks">${pad.join("")}${pts.map((p) => `<i class="${p.ok ? "" : "fail"}" title="${esc(new Date(p.at).toLocaleString())}: ${p.ok ? `${p.ms} ms` : esc(p.detail || "failed")}"></i>`).join("")}</div>`;
}

export function lastCheckAgo(app) {
  const c = app.checks.at(-1);
  return c ? ago(c.at) : "never";
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { appById, loadRegistry } from "./registry.js";

loadRegistry();
const { evaluate, ownUsage, resetUsage } = await import("./monitor.js");
const { hostBusy, ruleTriage, serverContext } = await import("./incidents.js");
const { state } = await import("./store.js");

/** A fake /proc with processes of given CPU ticks (utime+stime) and memory pages. */
function fakeProc(procs: Record<number, { ticks: number; pages: number; name?: string }>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lookout-proc-"));
  for (const [pid, p] of Object.entries(procs)) {
    fs.mkdirSync(path.join(dir, pid));
    const rest = ["S", "1", "1", "1", "0", "-1", "0", "0", "0", "0", "0", String(p.ticks - 1), "1", "0", "0"];
    fs.writeFileSync(path.join(dir, pid, "stat"), `${pid} (${p.name ?? "lsnode:/home/x app"}) ${rest.join(" ")}`);
    fs.writeFileSync(path.join(dir, pid, "statm"), `1000 ${p.pages} 10 1 0 100 0`);
  }
  fs.mkdirSync(path.join(dir, "self")); // not a pid: skipped
  return dir;
}

const T0 = 1_800_000_000_000;
const server = appById("server")!;
const reading = (at: number, check: string, ok: boolean, value: number, detail = "") => ({ at, check, ok, status: null, ms: null, detail, value });

beforeEach(() => {
  resetUsage();
  state.checks = {};
  state.incidents = [];
  state.alerts = [];
});

describe("your own processes", () => {
  it("adds up memory and turns CPU ticks into % of a CPU", () => {
    const a = fakeProc({ 10: { ticks: 1000, pages: 25600 }, 11: { ticks: 500, pages: 12800, name: "lswsgi (wsgi)" } });
    const first = ownUsage(T0, a)!;
    expect(first).toEqual({ cpuPct: null, memMb: 150, count: 2 }); // no rate from one sample
    // 10 s later: pid 10 used 300 ticks (3 s of CPU), pid 11 ended, pid 12 started with 200.
    const b = fakeProc({ 10: { ticks: 1300, pages: 25600 }, 12: { ticks: 200, pages: 256 } });
    expect(ownUsage(T0 + 10_000, b)).toEqual({ cpuPct: 50, memMb: 101, count: 2 });
  });

  it("gives up quietly without /proc", () => {
    expect(ownUsage(T0, "/no/such/dir")).toBeNull();
  });
});

describe("server alerts", () => {
  it("never alerts on the machine's load, however high", async () => {
    state.checks.server = [0, 1, 2].flatMap((i) => [reading(T0 + i, "load", true, 40, "40.00 per CPU · busy"), reading(T0 + i, "cpu", true, 3), reading(T0 + i, "memory", true, 900), reading(T0 + i, "disk", true, 50)]);
    await evaluate(server, T0 + 10);
    expect(state.incidents).toEqual([]);
  });

  it("alerts when your own processes use too much CPU three times in a row", async () => {
    state.checks.server = [0, 1, 2].flatMap((i) => [reading(T0 + i, "cpu", false, 180, "180% of a CPU (40 processes)"), reading(T0 + i, "load", true, 1)]);
    await evaluate(server, T0 + 10);
    expect(state.incidents).toHaveLength(1);
    expect(state.incidents[0].signal).toContain("cpu: 180% of a CPU");
  });

  it("blames the host when an app is slow on a busy machine with quiet apps", () => {
    state.checks.server = [reading(T0, "load", true, 40, "40.00 per CPU · busy"), reading(T0, "cpu", true, 2, "2% of a CPU (14 processes)"), reading(T0, "memory", true, 900, "900 MB (14 processes)")];
    expect(hostBusy()).toBe(true);
    expect(serverContext()).toContain("likely the host");
    const t = ruleTriage({ kind: "slow", signal: "site: 9000 ms" }, appById("demo-shop")!);
    expect(t.likely_cause).toMatch(/other accounts/);
    expect(t.first_steps[0]).toMatch(/host/);
  });

  it("does not blame the host when your apps are the busy ones", () => {
    state.checks.server = [reading(T0, "load", true, 40), reading(T0, "cpu", true, 85)];
    expect(hostBusy()).toBe(false);
    expect(ruleTriage({ kind: "slow", signal: "site: 9000 ms" }, appById("demo-shop")!).likely_cause).toBe("site: 9000 ms");
  });
});

describe("file count", () => {
  it("counts files and folders, like the plan's file limit", async () => {
    const { countFiles } = await import("./monitor.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lookout-files-"));
    fs.mkdirSync(path.join(dir, "a/b"), { recursive: true });
    for (const f of ["x", "a/y", "a/b/z"]) fs.writeFileSync(path.join(dir, f), "");
    fs.symlinkSync(path.join(dir, "a"), path.join(dir, "link")); // counted, not followed
    expect(await countFiles(dir)).toBe(6); // a, a/b, x, a/y, a/b/z, link
  });

  it("alerts when the home folder nears the limit three times in a row", async () => {
    state.checks.server = [0, 1, 2].map((i) => reading(T0 + i, "files", false, 104.7, "261,694 of 250,000 (104.7%)"));
    await evaluate(server, T0 + 10);
    expect(state.incidents[0].signal).toContain("files: 261,694 of 250,000");
  });
});

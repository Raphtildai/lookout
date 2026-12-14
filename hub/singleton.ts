import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "./config.js";

/**
 * Only one copy of Lookout runs at a time.
 *
 * On cPanel (LiteSpeed/Passenger) a deploy restarts the app by starting a new copy, and the
 * old one is not always stopped: Lookout never goes idle (site checks, mailbox, Telegram), so
 * old copies kept running, each holding about ten threads of the account's process limit,
 * until nothing else could start. Two copies would also send every alert twice.
 *
 * The newest copy writes its pid to data/instance.json and stops the copy named there. Every
 * copy also checks that file and leaves as soon as a newer one has taken over.
 */
const FILE = () => path.join(path.dirname(env.dataFile), "instance.json");
const me = { pid: process.pid, token: crypto.randomBytes(8).toString("hex"), startedAt: Date.now() };

function read(): typeof me | null {
  try {
    return JSON.parse(fs.readFileSync(FILE(), "utf8"));
  } catch {
    return null;
  }
}

/** A Lookout process of this account (not a recycled pid now used by something else). */
function isLookout(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    return /node|lsnode/i.test(cmd) && (cmd.includes("app.cjs") || cmd.includes("hub/index") || cmd.includes("lsnode"));
  } catch {
    return false; // no /proc (macOS): do not guess
  }
}

/** Take over from any older copy, then keep watching. `onLeave` saves state before exiting. */
export function claimSingleInstance(onLeave: () => void) {
  const before = read();
  if (before && before.pid !== me.pid && isLookout(before.pid)) {
    console.log(`Stopping the previous Lookout copy (pid ${before.pid}).`);
    try {
      process.kill(before.pid, "SIGTERM");
    } catch {}
  }
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE(), JSON.stringify(me));

  const leave = (why: string) => {
    console.log(`Lookout (pid ${me.pid}) stopping: ${why}.`);
    try {
      onLeave();
    } finally {
      process.exit(0);
    }
  };
  setInterval(() => {
    const now = read();
    if (now && now.token !== me.token && now.startedAt >= me.startedAt) leave(`a newer copy (pid ${now.pid}) took over`);
  }, 15_000).unref();
  process.once("SIGTERM", () => leave("SIGTERM"));
  process.once("SIGINT", () => leave("SIGINT"));
}

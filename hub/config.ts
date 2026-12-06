import "dotenv/config";

export const env = {
  port: Number(process.env.PORT ?? 8788),
  baseUrl: (process.env.BASE_URL ?? `http://localhost:${process.env.PORT ?? 8788}`).replace(/\/$/, ""),
  model: process.env.CLAUDE_MODEL ?? "claude-opus-5-5",
  /** Public demo: fictional mailbox, read-only dashboard for visitors, demo controls on. */
  demoMode: process.env.DEMO_MODE !== "false",
  /** Signs you in to manage apps and keys (and to see anything when demo mode is off). */
  dashboardPassword: process.env.DASHBOARD_PASSWORD ?? "",
  telegramToken: process.env.TELEGRAM_BOT_TOKEN ?? "",
  telegramOwner: process.env.TELEGRAM_OWNER_CHAT_ID ?? "",
  imap: {
    host: process.env.IMAP_HOST ?? "",
    port: Number(process.env.IMAP_PORT ?? 993),
    user: process.env.IMAP_USER ?? "",
    pass: process.env.IMAP_PASS ?? "",
    intervalSec: Number(process.env.IMAP_INTERVAL_SEC ?? 120),
  },
  /** Skip monitoring of real sites (tests, offline demos). */
  monitorExternal: process.env.MONITOR_EXTERNAL !== "false",
  dataFile: process.env.DATA_FILE ?? "data/state.json",
  registryFile: process.env.REGISTRY_FILE ?? "data/apps.json",
  chatLimitPerHour: Number(process.env.CHAT_LIMIT_PER_HOUR ?? 40),
  /** Thresholds for "This server". */
  server: {
    diskPct: Number(process.env.SERVER_DISK_ALERT_PCT ?? 90),
    memFreePct: Number(process.env.SERVER_MEM_FREE_ALERT_PCT ?? 8),
    loadPerCpu: Number(process.env.SERVER_LOAD_ALERT_PER_CPU ?? 2),
    diskPath: process.env.SERVER_DISK_PATH ?? process.env.HOME ?? "/",
  },
};

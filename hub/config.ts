import "dotenv/config";

export const env = {
  port: Number(process.env.PORT ?? 8788),
  baseUrl: (process.env.BASE_URL ?? `http://localhost:${process.env.PORT ?? 8788}`).replace(/\/$/, ""),
  /** Claude is the paid fallback, used only when the free model is rate limited or down. */
  model: process.env.CLAUDE_MODEL ?? "claude-haiku-5-5",
  /** Most Claude calls per day (chat turns, triage, email). 0 turns Claude off. */
  claudeDailyLimit: Number(process.env.CLAUDE_DAILY_LIMIT ?? 50),
  /**
   * Free OpenAI-compatible models, tried in order before Claude: FREE_LLM_* first, then
   * FREE_LLM_2_*, FREE_LLM_3_* … Each needs a key; the first defaults to Groq.
   */
  free: [1, 2, 3, 4, 5]
    .map((n) => {
      const p = n === 1 ? "FREE_LLM_" : `FREE_LLM_${n}_`;
      return {
        name: `free${n === 1 ? "" : n}`,
        baseUrl: (process.env[`${p}BASE_URL`] ?? (n === 1 ? "https://api.groq.com/openai/v1" : "")).replace(/\/$/, ""),
        apiKey: process.env[`${p}API_KEY`] ?? "",
        model: process.env[`${p}MODEL`] ?? (n === 1 ? "llama-3.3-70b-versatile" : ""),
      };
    })
    .filter((f) => f.apiKey && f.baseUrl && f.model),
  /** Pages of each app's website read for the chat assistant. 0 turns website reading off. */
  sitePages: Number(process.env.SITE_PAGES ?? 80),
  siteRefreshMin: Math.max(5, Number(process.env.SITE_REFRESH_MIN ?? 60)),
  /** Public demo: fictional mailbox, read-only dashboard for visitors, demo controls on. */
  demoMode: process.env.DEMO_MODE !== "false",
  /**
   * Only used before the first account exists: the owner account is created for OWNER_EMAIL
   * (with this as its first password), or claimed by signing in with any email and this password.
   */
  dashboardPassword: process.env.DASHBOARD_PASSWORD ?? "",
  ownerEmail: (process.env.OWNER_EMAIL ?? "").trim().toLowerCase(),
  accountsFile: process.env.ACCOUNTS_FILE ?? "data/accounts.json",
  /** Outgoing mail for invites and password resets. Defaults to the IMAP mailbox's login. */
  smtp: {
    host: process.env.SMTP_HOST ?? process.env.IMAP_HOST ?? "",
    port: Number(process.env.SMTP_PORT ?? 465),
    user: process.env.SMTP_USER ?? process.env.IMAP_USER ?? "",
    pass: process.env.SMTP_PASS ?? process.env.IMAP_PASS ?? "",
    from: process.env.MAIL_FROM ?? "",
  },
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
  /** Chat conversations (and the visitor details on them) are deleted this many days after their last message. */
  chatRetentionDays: Math.max(1, Number(process.env.CHAT_RETENTION_DAYS ?? 90) || 90),
  /** Thresholds for "This server". */
  server: {
    diskPct: Number(process.env.SERVER_DISK_ALERT_PCT ?? 90),
    memFreePct: Number(process.env.SERVER_MEM_FREE_ALERT_PCT ?? 8),
    loadPerCpu: Number(process.env.SERVER_LOAD_ALERT_PER_CPU ?? 2),
    diskPath: process.env.SERVER_DISK_PATH ?? process.env.HOME ?? "/",
  },
};

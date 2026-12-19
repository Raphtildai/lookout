import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests run on the rule-based paths only: no model, no Telegram, no network.
    env: {
      ANTHROPIC_API_KEY: "",
      FREE_LLM_API_KEY: "",
      SITE_PAGES: "0",
      TELEGRAM_BOT_TOKEN: "",
      DATA_FILE: "/tmp/lookout-test-state.json",
      REGISTRY_FILE: `/tmp/lookout-test-apps-${Date.now()}.json`,
      ACCOUNTS_FILE: `/tmp/lookout-test-accounts-${Date.now()}.json`,
      SMTP_HOST: "",
      IMAP_HOST: "",
      DEMO_MODE: "true",
    },
    fileParallelism: false,
  },
});

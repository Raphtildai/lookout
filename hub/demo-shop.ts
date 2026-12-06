import express from "express";
import { env } from "./config.js";
import { DEMO_SHOP_SECRET } from "./registry.js";

/**
 * Kahawa Beans: a fictional shop that exists to be broken during the demo.
 * It reports its errors to Lookout the same way a real app would (HTTP POST).
 */
export type Chaos = "ok" | "down" | "slow" | "errors";
export let chaos: Chaos = "ok";
export const setChaos = (c: Chaos) => (chaos = c);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function reportError(message: string, context: string) {
  await fetch(`${env.baseUrl}/api/events`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-lookout-key": DEMO_SHOP_SECRET },
    body: JSON.stringify({ level: "error", message, context }),
  }).catch(() => {});
}

export const demoShop = express.Router();

demoShop.use(async (req, res, next) => {
  if (chaos === "down" && req.path.startsWith("/api")) return res.status(503).send("Service Unavailable");
  if (chaos === "slow") await sleep(2500 + Math.random() * 1500);
  next();
});

demoShop.get("/api/health", (_req, res) => res.json({ ok: true }));

demoShop.get("/api/checkout/ping", async (_req, res) => {
  if (chaos === "errors") {
    await reportError("PaymentProviderError: 401 Unauthorized (API key expired)", "POST /api/checkout · provider=sandbox-pay");
    return res.status(500).json({ error: "checkout failed" });
  }
  res.json({ ok: true });
});

demoShop.post("/api/checkout", express.json(), async (req, res) => {
  if (chaos === "errors") {
    await reportError("PaymentProviderError: 401 Unauthorized (API key expired)", `POST /api/checkout · items=${(req.body?.items ?? []).length}`);
    return res.status(500).json({ error: "Payment failed. You were not charged. Please try again later." });
  }
  res.json({ ok: true, order: `KB-${Math.floor(Math.random() * 90000 + 10000)}` });
});

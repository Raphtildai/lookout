import { env } from "./config.js";
import type { AppConfig } from "./registry.js";

/**
 * Reads an app's own website so the chat assistant can answer from it, alongside the
 * owner's notes. Same-site pages only, a small number of them, refreshed twice a day.
 */
const REFRESH_MS = 12 * 3600_000;
const MAX_CHARS = 30_000;
const cache = new Map<string, { at: number; text: string }>();
const inflight = new Map<string, Promise<string>>();

export function siteUrl(app: AppConfig): string | null {
  if (app.type !== "web" || !app.url || env.sitePages <= 0) return null;
  const url = app.url.replace("{{BASE_URL}}", env.baseUrl);
  return /^https?:\/\//.test(url) ? url : null;
}

/** The site's text, from cache when fresh. Never throws; returns "" when the site cannot be read. */
export async function siteText(app: AppConfig): Promise<string> {
  const url = siteUrl(app);
  if (!url) return "";
  const hit = cache.get(app.id);
  if (hit && Date.now() - hit.at < REFRESH_MS) return hit.text;
  // A stale copy is served while a fresh one is read in the background.
  const run = inflight.get(app.id) ?? crawl(url).then(
    (text) => {
      cache.set(app.id, { at: Date.now(), text });
      return text;
    },
    (e) => {
      console.warn(`site read failed for ${app.id}:`, e instanceof Error ? e.message : e);
      cache.set(app.id, { at: Date.now() - REFRESH_MS + 600_000, text: hit?.text ?? "" }); // retry in 10 min
      return hit?.text ?? "";
    },
  ).finally(() => inflight.delete(app.id));
  inflight.set(app.id, run);
  return hit ? hit.text : run;
}

/** Forget the cached copy, e.g. after the app's URL changes. */
export const forgetSite = (appId: string) => cache.delete(appId);

async function crawl(start: string): Promise<string> {
  const origin = new URL(start).origin;
  const queue = [normalize(start)];
  const seen = new Set(queue);
  const parts: string[] = [];
  let total = 0;
  while (queue.length && parts.length < env.sitePages && total < MAX_CHARS) {
    const url = queue.shift()!;
    const page = await fetchPage(url);
    if (!page) continue;
    const { title, text, links } = page;
    if (text.length > 40) {
      const chunk = `## ${title || new URL(url).pathname} (${url})\n${text}`.slice(0, 6000);
      parts.push(chunk);
      total += chunk.length;
    }
    for (const href of links) {
      let next: URL;
      try {
        next = new URL(href, url);
      } catch {
        continue;
      }
      const n = normalize(next.href);
      if (next.origin !== origin || seen.has(n) || /\.(png|jpe?g|gif|svg|webp|ico|pdf|zip|css|js|json|xml|mp4|mp3|woff2?)$/i.test(next.pathname)) continue;
      if (/\/(api|admin|login|signin|logout|cart|checkout|wp-admin)(\/|$)/i.test(next.pathname)) continue;
      seen.add(n);
      queue.push(n);
    }
  }
  if (!parts.length) throw new Error(`no readable pages at ${start}`);
  return parts.join("\n\n").slice(0, MAX_CHARS);
}

const normalize = (u: string) => {
  const x = new URL(u);
  x.hash = "";
  x.search = "";
  return x.href.replace(/\/$/, "");
};

async function fetchPage(url: string): Promise<{ title: string; text: string; links: string[] } | null> {
  try {
    const res = await fetch(url, { headers: { "user-agent": "LookoutBot/1.0 (site assistant)" }, signal: AbortSignal.timeout(8000), redirect: "follow" });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return null;
    const html = (await res.text()).slice(0, 1_000_000);
    return htmlToText(html);
  } catch {
    return null;
  }
}

export function htmlToText(html: string): { title: string; text: string; links: string[] } {
  const links = [...html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#][^"']*)["']/gi)].map((m) => decode(m[1]));
  const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim());
  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|hr)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<h[1-6]\b[^>]*>/gi, "\n### ")
    .replace(/<[^>]+>/g, " ");
  // Pages built in the browser (React and similar) have little text in their HTML; keep their description.
  const description = decode(html.match(/<meta\s+(?:name|property)=["'](?:og:)?description["']\s+content=["']([^"']*)["']/i)?.[1] ?? "").trim();
  const text = [description, ...decode(body).split("\n")]
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l && l !== "-" && l !== "###")
    .join("\n");
  return { title, text, links };
}

function decode(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => cp(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => cp(parseInt(n, 16)));
}

const cp = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ");

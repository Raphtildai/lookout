import { env } from "./config.js";
import type { AppConfig } from "./registry.js";

/**
 * Reads an app's own website so the chat assistant answers from it: the website is the
 * source of truth, the owner's notes only add what the site does not say.
 *
 * Every page is kept (found from /sitemap.xml and from links), re-read every
 * SITE_REFRESH_MIN minutes or on demand. For each question only the pages that match it
 * go to the model, so a 50-page site costs about as much as a 5-page one.
 */
const REFRESH_MS = () => env.siteRefreshMin * 60_000;
const PAGE_CHARS = 6000; // kept per page
const SEND_CHARS = 24_000; // sent to the model per message

export interface Page {
  url: string;
  title: string;
  text: string;
}

export interface SiteStatus {
  url: string | null;
  /** When the last read finished (ok or not). */
  readAt: number | null;
  pages: string[];
  chars: number;
  error: string | null;
}

const cache = new Map<string, { at: number; pages: Page[] }>();
const inflight = new Map<string, Promise<Page[]>>();
const status = new Map<string, Omit<SiteStatus, "url">>();

export function siteUrl(app: AppConfig): string | null {
  if (app.type !== "web" || !app.url || env.sitePages <= 0) return null;
  const url = app.url.replace("{{BASE_URL}}", env.baseUrl);
  return /^https?:\/\//.test(url) ? url : null;
}

/** All pages read from the site, from cache when fresh. Never throws; [] when the site cannot be read. */
export async function sitePages(app: AppConfig): Promise<Page[]> {
  const url = siteUrl(app);
  if (!url) return [];
  const hit = cache.get(app.id);
  if (hit && Date.now() - hit.at < REFRESH_MS()) return hit.pages;
  // A stale copy is served while a fresh one is read in the background.
  const run =
    inflight.get(app.id) ??
    crawl(url)
      .then(
        (pages) => {
          cache.set(app.id, { at: Date.now(), pages });
          status.set(app.id, { readAt: Date.now(), pages: pages.map((p) => p.url), chars: pages.reduce((n, p) => n + p.text.length, 0), error: null });
          return pages;
        },
        (e) => {
          const msg = e instanceof Error ? e.message : String(e);
          console.warn(`site read failed for ${app.id}:`, msg);
          const old = status.get(app.id);
          status.set(app.id, { readAt: Date.now(), pages: old?.pages ?? [], chars: old?.chars ?? 0, error: msg });
          cache.set(app.id, { at: Date.now() - REFRESH_MS() + 600_000, pages: hit?.pages ?? [] }); // retry in 10 min
          return hit?.pages ?? [];
        },
      )
      .finally(() => inflight.delete(app.id));
  inflight.set(app.id, run);
  return hit?.pages.length ? hit.pages : run;
}

/** The website text to give the model for this question: the home page plus the best-matching pages. */
export async function siteText(app: AppConfig, question = ""): Promise<string> {
  return pickPages(await sitePages(app), question);
}

const STOP = new Set(
  "the and for are you your his her him she they them their our with what when where which who whom why how does did can could would should about from that this these those have has had was were will into than then there here just also more most some any all not but out over very much many tell give know want like".split(
    " ",
  ),
);

const terms = (s: string) => [...new Set(s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter((t) => !STOP.has(t));

/** Home page first, then pages ranked by how often the question's words appear (title words count more). */
export function pickPages(pages: Page[], question: string): string {
  if (!pages.length) return "";
  const words = terms(question);
  const scored = pages.map((p, i) => {
    const title = p.title.toLowerCase() + " " + new URL(p.url).pathname.toLowerCase();
    const body = p.text.toLowerCase();
    let score = 0;
    for (const w of words) {
      if (title.includes(w)) score += 5;
      score += Math.min(body.split(w).length - 1, 5);
    }
    return { p, i, score };
  });
  const [home, ...rest] = scored;
  const ranked = rest.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.i - b.i);
  // With nothing matching, fall back to the site's own order (home, then the main menu pages).
  const order = [home, ...ranked, ...rest.filter((s) => s.score === 0)];
  const out: string[] = [];
  let total = 0;
  for (const { p } of order) {
    const chunk = `## ${p.title || new URL(p.url).pathname} (${p.url})\n${p.text}`;
    if (total + chunk.length > SEND_CHARS) continue;
    out.push(chunk);
    total += chunk.length;
  }
  return out.join("\n\n");
}

/** Forget the cached copy, e.g. after the app's URL changes. */
export const forgetSite = (appId: string) => {
  cache.delete(appId);
  status.delete(appId);
};

/** What the assistant last read from the app's website. */
export function siteStatus(app: AppConfig): SiteStatus {
  const s = status.get(app.id);
  return { url: siteUrl(app), readAt: s?.readAt ?? null, pages: s?.pages ?? [], chars: s?.chars ?? 0, error: s?.error ?? null };
}

/** Read the website again now, e.g. after the owner publishes new content. At most once a minute. */
export async function refreshSite(app: AppConfig): Promise<SiteStatus> {
  const s = status.get(app.id);
  const hit = cache.get(app.id);
  if (hit && !inflight.has(app.id) && !(s?.readAt && Date.now() - s.readAt < 60_000)) hit.at = 0; // stale: keep serving it while re-reading
  await sitePages(app);
  await inflight.get(app.id);
  return siteStatus(app);
}

const SKIP_EXT = /\.(png|jpe?g|gif|svg|webp|ico|pdf|zip|css|js|json|xml|txt|mp4|mp3|woff2?)$/i;
const SKIP_PATH = /\/(api|admin|login|signin|logout|cart|checkout|wp-admin)(\/|$)/i;

async function crawl(start: string): Promise<Page[]> {
  const origin = new URL(start).origin;
  const queue = [normalize(start)];
  const seen = new Set(queue);
  const add = (href: string, from: string) => {
    let next: URL;
    try {
      next = new URL(href, from);
    } catch {
      return;
    }
    const n = normalize(next.href);
    if (next.origin !== origin || seen.has(n) || SKIP_EXT.test(next.pathname) || SKIP_PATH.test(next.pathname)) return;
    seen.add(n);
    queue.push(n);
  };
  for (const loc of await sitemap(origin)) add(loc, origin);
  const pages: Page[] = [];
  while (queue.length && pages.length < env.sitePages) {
    const url = queue.shift()!;
    const page = await fetchPage(url);
    if (!page) continue;
    if (page.text.length > 40) pages.push({ url, title: page.title, text: page.text.slice(0, PAGE_CHARS) });
    for (const href of page.links) add(href, url);
  }
  if (!pages.length) throw new Error(`no readable pages at ${start}`);
  return pages;
}

/** Page addresses listed in /sitemap.xml, if the site has one. */
async function sitemap(origin: string): Promise<string[]> {
  try {
    const res = await fetch(`${origin}/sitemap.xml`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return [];
    const xml = (await res.text()).slice(0, 2_000_000);
    return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1])).slice(0, 1000);
  } catch {
    return [];
  }
}

const normalize = (u: string) => {
  const x = new URL(u);
  x.hash = "";
  x.search = "";
  return x.href.replace(/\/$/, "");
};

const UA = "LookoutBot/1.0 (site assistant)";

async function fetchPage(url: string): Promise<{ title: string; text: string; links: string[] } | null> {
  try {
    const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(8000), redirect: "follow" });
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

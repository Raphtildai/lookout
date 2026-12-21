import fs from "node:fs";
import path from "node:path";
import { env } from "./config.js";
import type { Identity } from "./identity.js";

export interface CheckResult {
  at: number;
  check: string;
  ok: boolean;
  status: number | null;
  ms: number | null;
  detail: string;
  /** Numeric reading for server metrics (percent used, load per CPU). */
  value?: number;
}

export interface AppEvent {
  at: number;
  level: "error" | "warning" | "info";
  message: string;
  context?: string;
}

export interface Triage {
  severity: "critical" | "major" | "minor";
  title: string;
  likely_cause: string;
  user_impact: string;
  first_steps: string[];
  confidence: "low" | "medium" | "high";
  by: "model" | "rules";
}

export interface Incident {
  id: string;
  appId: string;
  kind: "down" | "slow" | "errors" | "cert" | "handoff" | "heartbeat" | "server";
  openedAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  signal: string;
  triage: Triage | null;
  alerts: number;
  lastAlertAt: number | null;
  /** True when the alert was held back by quiet hours. */
  held?: boolean;
  /** Handoffs: the conversation, and how soon it needs a person. */
  conversationId?: string;
  priority?: Priority;
  topic?: Topic;
}

export interface EmailItem {
  id: string;
  uid: number | null;
  receivedAt: number;
  from: string;
  subject: string;
  snippet: string;
  appId: string | null;
  category: string;
  urgency: "urgent" | "normal" | "low";
  summary: string;
  needsReply: boolean;
  replyDraft: string | null;
  suspicious: boolean;
  suspiciousReason: string | null;
  alerted: boolean;
  by: "model" | "rules";
}

export interface ChatTurn {
  /** "owner": a person on the team, replying from the dashboard or Telegram. */
  role: "user" | "assistant" | "owner";
  text: string;
  at: number;
  /** Assistant turns only: the reply reads as "I don't know" or "the assistant is busy". */
  unsure?: boolean;
  /** Owner turns only: the name of who replied. */
  by?: string;
}

/** How soon a handed-over chat needs a person: critical means someone may be at risk. */
export type Priority = "critical" | "high" | "normal" | "low";
export const PRIORITIES: Priority[] = ["critical", "high", "normal", "low"];
export type Topic = "safety" | "account" | "billing" | "bug" | "question" | "business" | "other";
export const TOPICS: Topic[] = ["safety", "account", "billing", "bug", "question", "business", "other"];

export interface Handoff {
  reason: string;
  summary: string;
  contact: string | null;
  /** Kept for chats handed over before priority existed. */
  urgency: "normal" | "urgent";
  priority?: Priority;
  topic?: Topic;
  /** waiting: nobody has answered yet; replied: the team answered; done: closed. */
  status?: "waiting" | "replied" | "done";
  incidentId?: string;
  at: number;
}

/** A handoff's priority, also for ones stored before priority existed. */
export const priorityOf = (h: Handoff): Priority => h.priority ?? (h.urgency === "urgent" ? "high" : "normal");

export interface Conversation {
  id: string;
  appId: string;
  startedAt: number;
  turns: ChatTurn[];
  escalated: boolean;
  /** Set when the assistant passed the conversation to the owner. */
  handoff?: Handoff;
  /** The signed-in visitor, when the app vouched for them (hub/identity.ts). */
  user?: Identity;
}

export interface AlertLog {
  at: number;
  text: string;
  delivered: "telegram" | "console";
  buttons?: { text: string; data: string }[];
}

export interface State {
  checks: Record<string, CheckResult[]>; // key: appId
  events: Record<string, AppEvent[]>;
  incidents: Incident[];
  emails: EmailItem[];
  conversations: Conversation[];
  alerts: AlertLog[];
  mutes: Record<string, number>; // appId or "*" -> muted until (ms)
  imapLastUid: number;
  lastDigestDay: string | null;
  /** Model calls today, so the Claude cap survives restarts. */
  aiUsage: { day: string; free: number; claude: number };
  /** Per app: what the last chat messages said about who is signed in (hub/identity.ts). */
  identity: Record<string, IdentityLog>;
}

/** Lets the owner see whether an app's sign-in tokens arrive and pass, without reading logs. */
export interface IdentityLog {
  okAt?: number;
  /** A message without a token: a signed-out visitor, or the app is not sending tokens. */
  noneAt?: number;
  failAt?: number;
  failReason?: string;
}

const empty = (): State => ({
  checks: {},
  events: {},
  incidents: [],
  emails: [],
  conversations: [],
  alerts: [],
  mutes: {},
  imapLastUid: 0,
  lastDigestDay: null,
  aiUsage: { day: "", free: 0, claude: 0 },
  identity: {},
});

function load(): State {
  try {
    return { ...empty(), ...JSON.parse(fs.readFileSync(env.dataFile, "utf8")) };
  } catch {
    return empty();
  }
}

export const state: State = load();

let timer: NodeJS.Timeout | null = null;
/** Debounced write to disk. Small JSON is plenty for one person's apps. */
export function save() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    trim();
    fs.mkdirSync(path.dirname(env.dataFile), { recursive: true });
    fs.writeFileSync(env.dataFile + ".tmp", JSON.stringify(state));
    fs.renameSync(env.dataFile + ".tmp", env.dataFile);
  }, 500);
}

/** Exported for tests. Runs before every write to disk. */
export function trim(now = Date.now()) {
  // Chats hold what visitors typed and, for signed-in ones, their name and email: kept for a
  // fixed time after the last message (CHAT_RETENTION_DAYS), as a privacy policy can promise.
  const cutoff = now - env.chatRetentionDays * 86400_000;
  state.conversations = state.conversations.filter((c) => (c.turns.at(-1)?.at ?? c.startedAt) >= cutoff);
  for (const k of Object.keys(state.checks)) state.checks[k] = state.checks[k].slice(-300);
  for (const k of Object.keys(state.events)) state.events[k] = state.events[k].slice(-300);
  state.incidents = state.incidents.slice(-200);
  state.emails = state.emails.slice(-300);
  state.conversations = state.conversations.slice(-600);
  state.alerts = state.alerts.slice(-300);
}

export const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export function isMuted(appId: string, now = Date.now()) {
  return (state.mutes[appId] ?? 0) > now || (state.mutes["*"] ?? 0) > now;
}

import nodemailer, { type Transporter } from "nodemailer";
import { env } from "./config.js";
import { esc } from "./guard.js";

/** Sends account emails (invites, password resets) through the cPanel mailbox over SMTP. */
let transport: Transporter | null = null;

export const mailReady = () => Boolean(env.smtp.host && env.smtp.user && env.smtp.pass);

function getTransport() {
  if (!transport) {
    const { host, port, user, pass } = env.smtp;
    transport = nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass }, connectionTimeout: 10_000, greetingTimeout: 10_000 });
  }
  return transport;
}

export interface Mail {
  to: string;
  subject: string;
  /** Short paragraphs of plain text; the first link line becomes a button in the HTML version. */
  lines: string[];
  button?: { text: string; url: string };
}

export function render(m: Mail): { text: string; html: string } {
  const text = [...m.lines, ...(m.button ? ["", `${m.button.text}: ${m.button.url}`] : [])].join("\n\n").replace(/\n{3,}/g, "\n\n");
  const p = (s: string) => `<p style="margin:0 0 14px;line-height:1.55">${esc(s)}</p>`;
  const html = `<!doctype html><html><body style="margin:0;background:#f5f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#18181b">
<div style="max-width:520px;margin:0 auto;padding:32px 20px">
<div style="font-weight:700;font-size:16px;margin-bottom:18px"><span style="display:inline-block;width:22px;height:22px;border-radius:6px;background:#4f46e5;vertical-align:-5px;margin-right:8px"></span>Lookout</div>
<div style="background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:24px">
${m.lines.filter(Boolean).map(p).join("\n")}
${m.button ? `<p style="margin:20px 0 8px"><a href="${esc(m.button.url)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px">${esc(m.button.text)}</a></p>
<p style="margin:14px 0 0;font-size:12px;color:#71717a;word-break:break-all">Or paste this link into your browser: ${esc(m.button.url)}</p>` : ""}
</div>
<p style="font-size:12px;color:#a1a1aa;margin-top:16px">Sent by Lookout at ${esc(env.baseUrl)}. If you did not expect this email, you can ignore it.</p>
</div></body></html>`;
  return { text, html };
}

/** True when the mail was handed to the SMTP server. Without SMTP the link is logged instead. */
export async function sendMail(m: Mail): Promise<boolean> {
  if (!mailReady()) {
    console.log(`mail (SMTP not set up) to ${m.to}: ${m.subject}${m.button ? ` · ${m.button.url}` : ""}`);
    return false;
  }
  const { text, html } = render(m);
  try {
    await getTransport().sendMail({ from: env.smtp.from || `Lookout <${env.smtp.user}>`, to: m.to, subject: m.subject, text, html });
    return true;
  } catch (e) {
    console.error(`mail to ${m.to} failed:`, e instanceof Error ? e.message : e);
    return false;
  }
}

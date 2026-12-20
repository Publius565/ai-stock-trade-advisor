import type { Env } from "../types";

export const emailOn = (env: Env) => Boolean(env.REVIEW_EMAIL && env.REVIEW_EMAIL_FROM);

/** One email's content. The styled and plain versions are both made from this. */
export type Mail = {
  subject: string;
  tone: "good" | "bad";
  /** Small line at the top right, usually the date. */
  when?: string;
  /** Shown above everything else, for example that prices are invented. */
  warning?: string;
  big: string;
  bigTone?: "good" | "bad";
  bigNote?: string;
  stats?: Array<[label: string, value: string]>;
  intro: string;
  sections?: Array<{ title: string; points: string[]; none: string }>;
  footer: string[];
};

export async function sendEmail(env: Env, to: string, mail: Mail): Promise<void> {
  const link = botPage(env);
  await env.REVIEW_EMAIL!.send({
    from: { email: env.REVIEW_EMAIL_FROM!, name: "Agent Green" },
    to,
    subject: mail.subject,
    text: mailText(mail, link),
    html: mailHtml(mail, link),
  });
}

/** The address is set when hosting, because this repository is public. Without it, no button. */
function botPage(env: Env): string | null {
  try {
    const url = new URL("/bot", env.APP_URL);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function emailProblem(e: unknown): string {
  const code = (e as { code?: string }).code;
  return `${code ? `${code}: ` : ""}${e instanceof Error ? e.message : String(e)}`.slice(0, 200);
}

export const usd = (v: number) => `$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const sign = (v: number) => (v > 0 ? "+" : v < 0 ? "-" : "");

export function mailText(m: Mail, link: string | null): string {
  return [
    ...(m.warning ? [m.warning.toUpperCase(), ""] : []),
    [m.big, m.bigNote].filter(Boolean).join(" "),
    ...(m.stats ?? []).map(([label, value]) => `${label}: ${value}`),
    "",
    m.intro,
    "",
    ...(m.sections ?? []).flatMap((s) => [s.title, ...(s.points.length ? s.points.map((p) => `- ${p}`) : [s.none]), ""]),
    ...(link ? [`Open the Bot page: ${link}`, ""] : []),
    ...m.footer,
  ].join("\n");
}

/** Text from the log or from Claude must never become markup. */
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const lines = (s: string) => esc(s).replace(/\n/g, "<br>");

const INK = "#17231c";
const MUTED = "#57665d";
const LINE = "#dde6e0";
const COLOR = { good: "#1f7048", bad: "#b3372b" };
const FONT = "font-family:'DM Sans',-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** Tables and inline styles, because many email apps ignore anything else. No images or tracking. */
export function mailHtml(m: Mail, link: string | null): string {
  const row = (html: string, padding = "0 28px 20px") => `<tr><td style="padding:${padding};${FONT}">${html}</td></tr>`;
  const stats = m.stats ?? [];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${esc(m.subject)}</title></head>
<body style="margin:0;padding:0;background:#eef3f0">
<div style="display:none;max-height:0;overflow:hidden">${esc(m.intro.split("\n")[0]!)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef3f0"><tr><td align="center" style="padding:20px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid ${LINE};border-radius:10px;overflow:hidden">
<tr><td style="background:${COLOR[m.tone]};padding:14px 28px;${FONT}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="color:#ffffff;font-size:16px;font-weight:700;${FONT}">Agent Green</td>
<td align="right" style="color:#ffffff;font-size:14px;${FONT}">${esc(m.when ?? "")}</td></tr></table></td></tr>
${m.warning ? row(`<div style="background:#fdf3d7;border-radius:6px;padding:10px 14px;font-size:14px;color:#5c4300">${esc(m.warning)}</div>`, "20px 28px 0") : ""}
${row(
  `<div style="font-size:${m.big.length > 12 ? 26 : 38}px;line-height:1.2;font-weight:700;color:${m.bigTone ? COLOR[m.bigTone] : INK}">${esc(m.big)}</div>` +
    (m.bigNote ? `<div style="font-size:14px;color:${MUTED};padding-top:2px">${esc(m.bigNote)}</div>` : ""),
  "24px 28px 18px",
)}
${
  stats.length
    ? row(
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};border-bottom:1px solid ${LINE}"><tr>${stats
          .map(
            ([label, value]) =>
              `<td width="${Math.floor(100 / stats.length)}%" valign="top" style="padding:12px 8px 12px 0;${FONT}"><div style="font-size:12px;color:${MUTED}">${esc(label)}</div><div style="font-size:16px;font-weight:700;color:${INK};padding-top:2px">${esc(value)}</div></td>`,
          )
          .join("")}</tr></table>`,
      )
    : ""
}
${row(`<div style="font-size:16px;line-height:1.5;color:${INK}">${lines(m.intro)}</div>`)}
${(m.sections ?? [])
  .map((s) =>
    row(
      `<h2 style="margin:0 0 6px;font-size:15px;color:${INK}">${esc(s.title)}</h2>` +
        (s.points.length
          ? `<ul style="margin:0;padding:0 0 0 20px;font-size:15px;line-height:1.5;color:${INK}">${s.points.map((p) => `<li style="padding-bottom:3px">${lines(p)}</li>`).join("")}</ul>`
          : `<div style="font-size:15px;color:${MUTED}">${esc(s.none)}</div>`),
    ),
  )
  .join("\n")}
${link ? row(`<a href="${esc(link)}" style="display:inline-block;background:${COLOR[m.tone]};color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;padding:11px 20px;border-radius:6px">Open the Bot page</a>`, "4px 28px 24px") : ""}
<tr><td style="border-top:1px solid ${LINE};padding:14px 28px 18px;font-size:12px;line-height:1.5;color:${MUTED};${FONT}">${m.footer.map(esc).join("<br>")}</td></tr>
</table></td></tr></table></body></html>`;
}

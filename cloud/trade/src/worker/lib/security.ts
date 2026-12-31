import type { Context } from "hono";
import type { Env } from "../types";
import { emailOn, emailProblem, sendEmail, type Mail } from "./email";

/** Checks that every API request goes through, and the record of who did what. */

export const isLocal = (hostname: string) => ["localhost", "127.0.0.1"].includes(hostname);

/**
 * True when a change comes from the app's own pages. Browsers set both headers themselves,
 * so another site, or another subdomain of the same domain, cannot fake them.
 */
export function fromOwnPages(request: Request): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
  const site = request.headers.get("Sec-Fetch-Site");
  if (site) return site === "same-origin";
  return request.headers.get("Origin") === new URL(request.url).origin;
}

/** Shown to the caller as a 400. */
export class BadInput extends Error {}

export async function readBody(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new BadInput("The request is not valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadInput("The request must be a JSON object");
  return body as Record<string, unknown>;
}

export function text(v: unknown, name: string, max: number): string {
  if (typeof v !== "string" || !v.trim()) throw new BadInput(`${name} required`);
  if (v.length > max) throw new BadInput(`${name} must be ${max} characters or fewer`);
  return v;
}

export const optionalText = (v: unknown, name: string, max: number) =>
  v == null || v === "" ? null : text(v, name, max);

export function number(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== "number" || !(v >= min && v <= max)) throw new BadInput(`${name} must be a number from ${min} to ${max}`);
  return v;
}

export function ticker(v: unknown): string {
  const symbol = typeof v === "string" ? v.trim().toUpperCase() : "";
  // Wide enough for preferred shares and warrants, so nothing the account holds is refused on sale.
  if (!/^[A-Z]{1,6}(\.[A-Z]{1,3}){0,2}$/.test(symbol)) throw new BadInput("symbol must be a US stock ticker");
  return symbol;
}

/**
 * One log line per security event. The ray ID finds the request in Cloudflare's own logs.
 * Never pass a password, token, key or email address.
 */
export function audit(c: Context, event: string, extra: Record<string, unknown> = {}): void {
  const user = c.get("user") as { id: string } | undefined;
  console.log(JSON.stringify({ event, user: user?.id, ray: c.req.header("CF-Ray"), ...extra }));
}

/** Tells the owner about a sign-in. A failure here must not stop them signing in. */
export async function tellOwner(env: Env, to: string, mail: Mail): Promise<void> {
  if (!emailOn(env)) return;
  try {
    await sendEmail(env, to, mail);
  } catch (e) {
    console.error(JSON.stringify({ event: "sign_in_email_not_sent", message: emailProblem(e) }));
  }
}

export function signInMail(when: string, request: Request): Mail {
  const cf = (request as { cf?: { city?: string; country?: string } }).cf;
  const place = [cf?.city, cf?.country].filter(Boolean).join(", ");
  const device = request.headers.get("User-Agent")?.slice(0, 160);
  return {
    subject: "New sign-in · Agent Green",
    tone: "good",
    when: "Sign-in",
    big: "New sign-in",
    intro: `Someone signed in with your password on ${when}${place ? `, from around ${place}` : ""}.${device ? `\nBrowser: ${device}` : ""}`,
    sections: [
      {
        title: "If it was not you",
        points: [
          "Sign in, press Stop on the Bot page, then choose Log out everywhere.",
          "Change the password with npm run user:create. That also ends every session.",
        ],
        none: "",
      },
    ],
    footer: ["Sent after every sign-in.", "Paper trading only: no real money is involved."],
    noStocks: true,
  };
}

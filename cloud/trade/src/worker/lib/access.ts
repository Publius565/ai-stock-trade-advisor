import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Env } from "../types";
import { isLocal } from "./security";

/**
 * The second sign-in step. Cloudflare Access checks who is at the door and signs a token
 * for them. Checking that token here too means that nobody gets in if the Access policy is
 * ever deleted, or the app becomes reachable at an address that Access does not cover.
 *
 * ACCESS_REQUIRED in wrangler.jsonc is "false" until Access is set up. With any other value,
 * a missing setting closes the app. So does one setting without the other, whatever it says.
 * The bot's schedule does not come in over the web, so it is never affected.
 */

const TOKEN_HEADER = "Cf-Access-Jwt-Assertion";
/** Cloudflare changes its keys every 6 weeks and accepts the old one for another 7 days. */
const KEEP_KEYS_MS = 24 * 3600_000;

let keys: { url: string; get: JWTVerifyGetKey } | undefined;

/** Null when the request may go on. */
export async function accessProblem(request: Request, env: Env): Promise<Response | null> {
  const team = env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.ACCESS_AUD?.trim();
  if (isLocal(new URL(request.url).hostname)) return null;
  if (!team && !audience && env.ACCESS_REQUIRED === "false") return null;

  const issuer = teamAddress(team);
  if (!issuer || !audience) return refuse(request, 503, "settings", "Cloudflare Access is not set up correctly, so the app is closed.");

  const token = request.headers.get(TOKEN_HEADER);
  if (!token) return refuse(request, 403, "no_token", "Open this app through Cloudflare Access.");
  try {
    const { payload } = await jwtVerify(token, keysOf(issuer), {
      issuer,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    // Tokens for machines have no email. Nothing but a person should use this app.
    if (typeof payload.email !== "string" || !payload.email) {
      return refuse(request, 403, "not_a_person", "Open this app through Cloudflare Access.");
    }
    return null;
  } catch (e) {
    const reason = (e as { code?: string }).code ?? "keys_unavailable";
    return refuse(request, 403, reason, "Cloudflare Access could not confirm who you are. Reload the page.");
  }
}

function teamAddress(team: string | undefined): string | null {
  try {
    const url = new URL(team!);
    return url.protocol === "https:" && url.hostname.endsWith(".cloudflareaccess.com") ? url.origin : null;
  } catch {
    return null;
  }
}

function keysOf(issuer: string): JWTVerifyGetKey {
  const url = `${issuer}/cdn-cgi/access/certs`;
  if (keys?.url !== url) keys = { url, get: createRemoteJWKSet(new URL(url), { cacheMaxAge: KEEP_KEYS_MS }) };
  return keys.get;
}

function refuse(request: Request, status: number, reason: string, message: string): Response {
  const { pathname } = new URL(request.url);
  console.log(JSON.stringify({ event: "refused", reason: `access_${reason}`, path: pathname, ray: request.headers.get("CF-Ray") ?? undefined }));
  const headers = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
  };
  return pathname.startsWith("/api/")
    ? Response.json({ error: message }, { status, headers })
    : new Response(message, { status, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
}

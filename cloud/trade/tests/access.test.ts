import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker/index";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const HOST = "https://app.example.com";
const AUD = "a".repeat(64);
type Key = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

let good: Key, stranger: Key, jwk: JWK;
let team: string;
let n = 0;
let env: Env;
let fetched: string[];
let certs: () => Response;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  good = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  stranger = (await generateKeyPair("RS256")).privateKey;
});
beforeEach(() => {
  team = `https://team${++n}.cloudflareaccess.com`; // a new one each time, because keys are kept between requests
  fetched = [];
  certs = () => Response.json({ keys: [jwk] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", async (url: string | URL | Request) => { fetched.push(String(url)); return certs(); });
  env = {
    DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true", ACCESS_REQUIRED: "false",
    ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: AUD, ASSETS: { fetch: async () => new Response("page") },
  } as unknown as Env;
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Claims = { aud?: string | string[]; iss?: string; exp?: string | null; nbf?: string; email?: string | null; key?: Key; kid?: string };
function token({ aud = AUD, iss = team, exp = "1h", nbf, email = "me@example.com", key = good, kid = "k1" }: Claims = {}) {
  const jwt = new SignJWT(email == null ? { common_name: "robot" } : { email }).setProtectedHeader({ alg: "RS256", kid }).setIssuedAt().setIssuer(iss).setAudience(aud);
  if (exp) jwt.setExpirationTime(exp);
  if (nbf) jwt.setNotBefore(nbf);
  return jwt.sign(key);
}
const get = async (path: string, jwt?: string, host = HOST, headers: Record<string, string> = {}) =>
  worker.fetch(new Request(host + path, { headers: { ...headers, ...(jwt ? { "Cf-Access-Jwt-Assertion": jwt } : {}) } }), env, {} as ExecutionContext);

describe("Cloudflare Access check", () => {
  it("lets a confirmed person through to the pages and the API's own login", async () => {
    const jwt = await token();
    expect(await (await get("/", jwt)).text()).toBe("page");
    expect((await get("/api/health", jwt)).status).toBe(200);
    expect((await get("/api/bot/status", jwt)).status).toBe(401); // still needs the password
    expect(fetched).toEqual([`${team}/cdn-cgi/access/certs`]); // once, then kept
  });

  it("accepts the list form of the audience that Cloudflare sends", async () => {
    expect((await get("/", await token({ aud: [AUD] }))).status).toBe(200);
  });

  it("refuses everything else, on pages and API alike", async () => {
    const unsigned = `${btoa('{"alg":"none"}')}.${btoa(JSON.stringify({ iss: team, aud: AUD, exp: 9999999999, email: "me@example.com" }))}.`.replace(/=/g, "");
    const shared = await new SignJWT({ email: "me@example.com" }).setProtectedHeader({ alg: "HS256", kid: "k1" }).setIssuer(team).setAudience(AUD).setExpirationTime("1h")
      .sign(new TextEncoder().encode(JSON.stringify(jwk)));
    const bad: Record<string, string | undefined> = {
      missing: undefined, nonsense: "nonsense", unsigned, "signed with the public key as a password": shared,
      "another app's": await token({ aud: "b".repeat(64) }), "another team's": await token({ iss: "https://evil.cloudflareaccess.com" }),
      expired: await token({ exp: "-1h" }), "without an end": await token({ exp: null }), "not valid yet": await token({ nbf: "1h" }),
      "signed by a stranger": await token({ key: stranger }), "with an unknown key": await token({ key: stranger, kid: "k2" }), "for a machine": await token({ email: null }),
    };
    for (const [name, jwt] of Object.entries(bad)) {
      for (const path of ["/", "/bot", "/api/health", "/api/auth/login", "/api/bot/status"]) {
        const res = await get(path, jwt);
        expect(res.status, `${name} ${path}`).toBe(403);
        expect(await res.text()).not.toBe("page");
      }
    }
  });

  it("does not take the token from a cookie or the address, which others could set", async () => {
    const jwt = await token();
    expect((await get("/", undefined, HOST, { Cookie: `CF_Authorization=${jwt}` })).status).toBe(403);
    expect((await get(`/?Cf-Access-Jwt-Assertion=${jwt}`)).status).toBe(403);
  });

  it("stays closed when Cloudflare's keys cannot be fetched", async () => {
    const jwt = await token();
    certs = () => new Response("down", { status: 500 });
    expect((await get("/", jwt)).status).toBe(403);
  });

  it("is closed when only half set up, or pointed somewhere else", async () => {
    const jwt = await token();
    for (const wrong of [{ ACCESS_AUD: undefined }, { ACCESS_AUD: " " }, { ACCESS_TEAM_DOMAIN: undefined }, { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com" },
      { ACCESS_TEAM_DOMAIN: "http://team.cloudflareaccess.com" }, { ACCESS_TEAM_DOMAIN: "https://cloudflareaccess.com.evil.example" }]) {
      const before = env;
      env = { ...env, ...wrong } as Env;
      expect((await get("/", jwt)).status, JSON.stringify(wrong)).toBe(503);
      env = before;
    }
    expect(fetched).toEqual([]);
  });

  it("is off only on this computer, or when the settings are missing on purpose", async () => {
    expect((await get("/", undefined, "http://127.0.0.1:8787")).status).toBe(200);
    env = { ...env, ACCESS_AUD: undefined, ACCESS_TEAM_DOMAIN: undefined } as Env;
    expect((await get("/")).status).toBe(200);
    for (const ACCESS_REQUIRED of ["true", "", undefined, "False"]) {
      env = { ...env, ACCESS_REQUIRED } as Env;
      expect((await get("/", await token())).status, String(ACCESS_REQUIRED)).toBe(503);
    }
  });

  it("marks the app's own answers, so the page can tell them from Cloudflare's", async () => {
    const jwt = await token();
    expect((await get("/api/auth/me", jwt)).headers.get("X-Agent-Green")).toBe("1");
    expect((await get("/api/auth/me")).headers.has("X-Agent-Green")).toBe(false);
  });

  it("accepts only the signature type Cloudflare uses", async () => {
    const other = await generateKeyPair("PS256");
    const { alg: _, ...plain } = await exportJWK(other.publicKey);
    certs = () => Response.json({ keys: [jwk, { ...plain, kid: "k3" }] });
    const jwt = await new SignJWT({ email: "me@example.com" }).setProtectedHeader({ alg: "PS256", kid: "k3" }).setIssuer(team).setAudience(AUD).setExpirationTime("1h").sign(other.privateKey);
    expect((await get("/", jwt)).status).toBe(403);
  });

  it("never touches the bot's schedule", async () => {
    await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env);
    expect(fetched).toEqual([]);
  });
});

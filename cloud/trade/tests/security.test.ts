import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/worker/app";
import worker from "../src/worker/index";
import { AlpacaBroker } from "../src/worker/lib/alpaca";
import { fetchMovers } from "../src/worker/lib/scanner";
import { askClaude } from "../src/worker/lib/claude";
import { fromOwnPages, signInMail, ticker } from "../src/worker/lib/security";
import { mailHtml } from "../src/worker/lib/email";
import { WATCH_CRON } from "../src/worker/lib/watch";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const USER = "user_trader_001";
const HOST = "https://app.example.com";
const NOW = new Date("2026-12-22T15:00:00Z");
const limiter = (success: boolean) => ({ limit: async () => ({ success }) }) as unknown as RateLimit;

let env: Env;
let logs: Array<Record<string, unknown>>;
let later: Promise<unknown>[];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  logs = [];
  later = [];
  vi.spyOn(console, "log").mockImplementation((line) => void logs.push(JSON.parse(line)));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  env = { DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "604800", ALLOW_SIMULATED: "true", LOGIN_LIMITER: limiter(true) } as Env;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Call = { body?: unknown; raw?: string; cookie?: string; headers?: Record<string, string>; host?: string };
function call(method: string, path: string, o: Call = {}) {
  const body = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  const headers = { "Sec-Fetch-Site": "same-origin", ...(o.cookie ? { Cookie: o.cookie } : {}), ...o.headers };
  const ctx = { waitUntil: (p: Promise<unknown>) => void later.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  return createApp().request((o.host ?? HOST) + path, { method, headers, body }, env, ctx);
}
async function signIn(host = HOST): Promise<string> {
  const res = await call("POST", "/api/auth/login", { host, body: { email: "trader@example.com", password: "password123" } });
  expect(res.status).toBe(200);
  return res.headers.get("Set-Cookie")!.split(";")[0]!;
}
const me = async (cookie: string) => (await call("GET", "/api/auth/me", { cookie })).status;
const after = (hours: number) => vi.setSystemTime(Date.now() + hours * 3600_000);
const events = () => logs.map((l) => l.event);

describe("requests from other sites", () => {
  const req = (method: string, headers: Record<string, string>) => fromOwnPages(new Request(`${HOST}/api/orders`, { method, headers }));

  it("accepts changes only from the app's own pages", () => {
    expect(req("POST", { "Sec-Fetch-Site": "same-origin" })).toBe(true);
    expect(req("POST", { Origin: HOST })).toBe(true); // older browsers send only this
    const refused: Array<Record<string, string>> = [
      {}, { Origin: "null" }, { Origin: "https://evil.example" }, { Origin: "https://other.example.com" }, { Origin: "http://app.example.com" },
      { "Sec-Fetch-Site": "same-site", Origin: HOST }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "none" },
    ];
    for (const headers of refused) {
      for (const method of ["POST", "PUT", "DELETE"]) expect(req(method, headers), JSON.stringify(headers)).toBe(false);
    }
  });

  it("refuses them before anything happens, sign-in and stop included", async () => {
    const cookie = await signIn();
    for (const [method, path] of [["POST", "/api/auth/login"], ["POST", "/api/auth/logout"], ["POST", "/api/bot/stop"], ["POST", "/api/orders"], ["DELETE", "/api/sessions"]] as const) {
      const res = await call(method, path, { cookie, body: {}, headers: { "Sec-Fetch-Site": "same-site" } });
      expect(res.status, path).toBe(403);
    }
    expect(await me(cookie)).toBe(200);
    expect(logs.at(-1)).toMatchObject({ event: "refused", reason: "not_from_own_pages", path: "/api/sessions" });
  });
});

describe("the session cookie", () => {
  it("is locked to this exact host when hosted", async () => {
    const res = await call("POST", "/api/auth/login", { body: { email: "trader@example.com", password: "password123" } });
    const cookie = res.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^__Host-trade_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800; Secure$/);
    const out = await call("POST", "/api/auth/logout", { cookie: cookie.split(";")[0] });
    // A browser ignores a __Host- cookie without Secure, so clearing needs it too.
    expect(out.headers.get("Set-Cookie")).toBe("__Host-trade_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure");
  });

  it("does not accept the old name, which another subdomain could set", async () => {
    const cookie = await signIn();
    expect(await me(cookie)).toBe(200);
    expect(await me(cookie.replace("__Host-", ""))).toBe(401);
  });

  it("works without HTTPS on this computer only", async () => {
    const cookie = await signIn("http://127.0.0.1:8787");
    expect(cookie).toMatch(/^trade_session=/);
    expect((await call("GET", "/api/auth/me", { cookie, host: "http://127.0.0.1:8787" })).status).toBe(200);
  });
});

describe("sessions end", () => {
  it("after 12 hours without use", async () => {
    const cookie = await signIn();
    after(11);
    expect(await me(cookie)).toBe(200); // counts as use
    after(11);
    expect(await me(cookie)).toBe(200);
    after(13);
    expect(await me(cookie)).toBe(401);
  });

  it("after 7 days, however much they are used", async () => {
    const cookie = await signIn();
    for (let h = 10; h < 168; h += 10) {
      after(10);
      expect(await me(cookie), `${h} hours`).toBe(200);
    }
    after(10);
    expect(await me(cookie)).toBe(401);
  });

  it("on every device at once, for that user only", async () => {
    const [one, two] = [await signIn(), await signIn()];
    await env.DB.prepare(`INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('s9', 'user_noaccess_001', 'h9', 9999999999)`).run();
    const res = await call("DELETE", "/api/sessions", { cookie: one });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect([await me(one), await me(two)]).toEqual([401, 401]);
    expect((await env.DB.prepare(`SELECT id FROM sessions`).all()).results).toEqual([{ id: "s9" }]);
  });

  it("and unusable ones are deleted on the watch schedule", async () => {
    await signIn();
    const count = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM sessions`).first<{ n: number }>())!.n;
    const watch = () => worker.scheduled({ cron: WATCH_CRON, scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env);
    await watch();
    expect(await count()).toBe(1);
    after(49);
    await watch();
    expect(await count()).toBe(0);
  });
});

describe("sign-in", () => {
  it("is refused when the attempt limit is missing or reached, but not on this computer", async () => {
    const body = { email: "trader@example.com", password: "password123" };
    env.LOGIN_LIMITER = limiter(false);
    expect((await call("POST", "/api/auth/login", { body })).status).toBe(429);
    env.LOGIN_LIMITER = undefined;
    expect((await call("POST", "/api/auth/login", { body })).status).toBe(503);
    expect((await call("POST", "/api/auth/login", { body, host: "http://localhost:8787" })).status).toBe(200);
  });

  it("is logged, good or bad, without the password or the email address", async () => {
    await signIn();
    await call("POST", "/api/auth/login", { body: { email: "trader@example.com", password: "wrong-secret" }, headers: { "CF-Ray": "abc123" } });
    await call("POST", "/api/auth/login", { body: { email: "noaccess@example.com", password: "password123" } });
    expect(logs).toMatchObject([
      { event: "sign_in", user: USER },
      { event: "sign_in_failed", reason: "credentials", ray: "abc123" },
      { event: "sign_in_failed", reason: "no_membership" },
    ]);
    expect(JSON.stringify(logs)).not.toMatch(/example\.com|password123|wrong-secret/);
  });

  it("tells the owner by email, and works even when that fails", async () => {
    const sent: any[] = [];
    let works = true;
    env.REVIEW_EMAIL_FROM = "bot@example.com";
    env.REVIEW_EMAIL = { send: async (m: any) => { if (!works) throw new Error("down"); sent.push(m); } } as unknown as SendEmail;
    await signIn();
    await Promise.all(later);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "trader@example.com", subject: "New sign-in · Agent Green" });
    expect(sent[0].text).toContain("Tue, Dec 22, 10:00 AM ET");
    works = false;
    await signIn();
    await Promise.all(later);
    await call("POST", "/api/auth/login", { body: { email: "trader@example.com", password: "wrong" } });
    expect(sent).toHaveLength(1); // a failed attempt sends nothing, so nobody can flood the inbox
  });

  it("never turns the browser's name into markup", () => {
    const html = mailHtml(signInMail("now", new Request(HOST, { headers: { "User-Agent": `<img src=x onerror="a()">` } })), null);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("permission", () => {
  it("is needed for everything about the trading account", async () => {
    const cookie = await signIn();
    await env.DB.prepare(`UPDATE app_memberships SET permissions_json = '{}' WHERE user_id = ?`).bind(USER).run();
    const open = ["/api/profile", "/api/watchlists", "/api/watchlists/:id", "/api/watchlists/:id/symbols", "/api/watchlists/:id/symbols/:symbol", "/api/sessions", "/api/research", "/api/names"];
    const routes = createApp().routes.filter((r) => r.method !== "ALL" && !/^\/api\/(health$|auth\/)/.test(r.path));
    const trading = routes.filter((r) => !open.includes(r.path));
    expect(trading.length).toBeGreaterThan(10);
    for (const { method, path } of trading) {
      const res = await call(method, path.replace(/:\w+/g, "SPY"), { cookie });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect((await call("GET", "/api/profile", { cookie })).status).toBe(200);
  });
});

describe("input", () => {
  it("is checked on the server, and bad values change nothing", async () => {
    const cookie = await signIn();
    const order = { symbol: "SPY", side: "buy", quantity: 1, order_type: "limit", limit_price: 10 };
    const profile = { risk_tolerance: "moderate", max_position_pct: 0.1, stop_loss_pct: 0.05, take_profit_pct: 0.15, portfolio_value: 100000 };
    const stored = async () => Promise.all(["trade_orders", "trade_profiles", "trade_watchlists"].map(async (t) => (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results));
    const before = await stored();
    const bad: Array<[string, string, unknown]> = [
      ...[{ symbol: "../account" }, { symbol: 5 }, { symbol: "" }, { side: "short" }, { side: ["buy"] }, { quantity: 0 }, { quantity: 1.5 }, { quantity: "1" },
        { quantity: 1e9 }, { order_type: "stop" }, { limit_price: null }, { limit_price: -1 }, { limit_price: "10" }].map((x) => ["POST", "/api/orders", { ...order, ...x }] as [string, string, unknown]),
      ...[{ risk_tolerance: "wild" }, { risk_tolerance: ["moderate"] }, { max_position_pct: "0.1" }, { max_position_pct: 2 }, { max_position_pct: 0 }, { portfolio_value: -1 },
        { stop_loss_pct: {} }, { take_profit_pct: 99 }, { investment_goals: 7 }, { investment_goals: "x".repeat(2001) }].map((x) => ["PUT", "/api/profile", { ...profile, ...x }] as [string, string, unknown]),
      ["POST", "/api/watchlists", { name: " " }], ["POST", "/api/watchlists", { name: "x".repeat(101) }], ["POST", "/api/watchlists", { name: { a: 1 } }],
      ["POST", "/api/watchlists", null], ["POST", "/api/watchlists", []], ["POST", "/api/watchlists", "text"],
      ["POST", "/api/auth/login", { email: { a: 1 }, password: "x" }], ["POST", "/api/auth/login", { email: "a@example.com", password: ["x"] }], ["POST", "/api/auth/login", { email: "a@example.com", password: "x".repeat(1025) }],
    ];
    for (const [method, path, body] of bad) {
      const res = await call(method, path, { cookie, body });
      expect(res.status, `${path} ${JSON.stringify(body)?.slice(0, 80)}`).toBe(400);
    }
    expect((await call("POST", "/api/orders", { cookie, raw: "{not json" })).status).toBe(400);
    expect((await call("GET", "/api/quote/..%2Faccount", { cookie })).status).toBe(400);
    expect(await stored()).toEqual(before);
    expect((await call("PUT", "/api/profile", { cookie, body: profile })).status).toBe(200);
  });

  it("is limited in size", async () => {
    const res = await call("POST", "/api/auth/login", { raw: JSON.stringify({ email: "x".repeat(20_000) }), headers: { "Content-Length": "20012" } });
    expect(res.status).toBe(413);
    // Without a declared length the body is counted as it arrives.
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`{"email":"${"x".repeat(20_000)}"}`)); c.close(); } });
    const headers = { "Sec-Fetch-Site": "same-origin", "Transfer-Encoding": "chunked" };
    const chunked = new Request(`${HOST}/api/auth/login`, { method: "POST", headers, body: stream, duplex: "half" } as RequestInit);
    expect((await createApp().request(chunked, undefined, env)).status).toBe(413);
  });

  it("does not refuse a symbol the account could hold", () => {
    for (const s of ["SPY", "brk.b", "PCG.PRA", "ACHR.WS", "XYZ.WS.A"]) expect(ticker(s)).toBe(s.toUpperCase());
    for (const s of ["", "A/B", "../X", "SPY?x=1", "A B", ".A", "TOOLONGX", null, ["SPY"]]) expect(() => ticker(s), String(s)).toThrow();
  });
});

describe("the record", () => {
  it("shows who changed or stopped what", async () => {
    const cookie = await signIn();
    await call("POST", "/api/bot/start", { cookie, body: { new_run: false } });
    await call("POST", "/api/bot/stop", { cookie });
    await call("GET", "/api/orders");
    await call("POST", "/api/auth/logout", { cookie });
    expect(events()).toEqual(["sign_in", "bot_start", "bot_stop", "refused", "sign_out"]);
    expect(logs[1]).toMatchObject({ user: USER, new_run: false, ok: true });
    expect(logs[3]).toMatchObject({ reason: "not_signed_in", path: "/api/orders" });
    expect(logs[4]).toMatchObject({ user: USER });
  });

  it("includes the profile the bot trades by, and selling everything", async () => {
    const cookie = await signIn();
    await call("PUT", "/api/profile", { cookie, body: { risk_tolerance: "aggressive", portfolio_value: 5000 } });
    await call("POST", "/api/bot/sell-out", { cookie });
    await call("POST", "/api/bot/keep-stocks", { cookie });
    expect(logs.slice(1)).toMatchObject([
      { event: "profile_saved", user: USER, risk: "aggressive", portfolio: 5000 },
      { event: "bot_sell_out", user: USER, ok: false },
      { event: "bot_keep_stocks", user: USER, ok: false },
    ]);
  });

  it("has no sign-out for someone who was not signed in, and keeps a failed start", async () => {
    expect((await call("POST", "/api/auth/logout")).status).toBe(200);
    expect(logs).toEqual([]);
    const cookie = await signIn();
    env.ALLOW_SIMULATED = undefined;
    expect((await call("POST", "/api/bot/start", { cookie, body: {} })).status).toBe(500);
    expect(logs.at(-1)).toMatchObject({ event: "bot_start", user: USER, ok: false });
  });
});

describe("when the Alpaca keys are removed", () => {
  it("the Bot page still loads, and Stop still turns the bot off", async () => {
    const cookie = await signIn();
    await call("POST", "/api/bot/start", { cookie, body: {} });
    env.ALLOW_SIMULATED = undefined; // no keys and no permission to simulate
    const status = await call("GET", "/api/bot/status", { cookie });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ broker: null, setup_problem: expect.stringMatching(/No Alpaca keys/), config: { enabled: 1 } });
    for (const path of ["/api/orders", "/api/positions"]) expect((await call("GET", path, { cookie })).status, path).toBe(200);
    // An error, because open orders at Alpaca could not be cancelled. The bot itself is off.
    expect((await call("POST", "/api/bot/stop", { cookie })).status).toBe(500);
    expect(await (await call("GET", "/api/bot/status", { cookie })).json()).toMatchObject({ config: { enabled: 0 } });
  });
});

describe("outside services", () => {
  it("never follows a redirect with the Alpaca keys", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
      seen.push(init);
      return new Response(null, { status: 302, headers: { Location: "https://evil.example" } });
    });
    await expect(new AlpacaBroker("k", "s").getAccount()).rejects.toThrow(/302/);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.redirect).toBe("manual");
  });

  it("nor with the Alpha Vantage or Claude key", async () => {
    const seen: Array<[string, RequestInit]> = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init: RequestInit) => {
      seen.push([String(url), init]);
      return new Response(null, { status: 302, headers: { Location: "https://evil.example" } });
    });
    env.ALPHA_VANTAGE_API_KEY = "k";
    await expect(fetchMovers(env, USER)).rejects.toThrow(/302/);
    const answer = await askClaude("k", { system: "s", prompt: "p", schema: {}, maxTokens: 10, timeoutMs: 1000 });
    expect(answer).toMatchObject({ cost: 0, error: expect.stringMatching(/302/) });
    expect(seen.map(([url]) => new URL(url).hostname)).toEqual(["www.alphavantage.co", "api.anthropic.com"]);
    for (const [url, init] of seen) expect(init.redirect, url).toBe("manual");
  });
});

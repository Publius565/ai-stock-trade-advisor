import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/worker/app";
import worker from "../src/worker/index";
import { AlpacaBroker } from "../src/worker/lib/alpaca";
import { assertPaperOnly, brokerName, createBroker } from "../src/worker/lib/broker";
import { MockBroker } from "../src/worker/lib/mock";
import { orderProblem, roundPrice, submitOrder, syncOrders } from "../src/worker/lib/orders";
import { classifySession, type CalendarDay } from "../src/worker/lib/session";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const USER = "user_trader_001";
const day = (date: string, close = "16:00", session_close = "2000"): CalendarDay => ({
  date, open: "09:30", close, session_open: "0400", session_close,
});
const makeEnv = (extra: Partial<Env> = {}) =>
  ({ DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true", ...extra }) as Env;

afterEach(() => vi.unstubAllGlobals());

describe("paper-only guard", () => {
  it("accepts only the paper endpoint", () => {
    expect(() => assertPaperOnly({})).not.toThrow();
    expect(() => assertPaperOnly({ ALPACA_BASE_URL: "https://paper-api.alpaca.markets/" })).not.toThrow();
    for (const url of [
      "https://api.alpaca.markets",
      "http://paper-api.alpaca.markets",
      "https://paper-api.alpaca.markets.evil.com",
      "https://paper-api.alpaca.markets@api.alpaca.markets",
      "https://api.alpaca.markets/paper-api.alpaca.markets",
      "nonsense",
    ]) {
      expect(() => assertPaperOnly({ ALPACA_BASE_URL: url }), url).toThrow(/Refusing to start/);
    }
  });

  it("blocks every API route, including health", async () => {
    const res = await createApp().request("/api/health", {}, makeEnv({ ALPACA_BASE_URL: "https://api.alpaca.markets" }));
    expect(res.status).toBe(500);
  });
});

describe("broker choice", () => {
  it("uses invented prices only when asked to, never because a key is missing", async () => {
    expect(() => brokerName({})).toThrow(/No Alpaca keys/);
    expect(() => brokerName({ ALLOW_SIMULATED: "false" })).toThrow(/No Alpaca keys/);
    expect(brokerName({ ALLOW_SIMULATED: "true" })).toBe("mock");
    expect(brokerName({ ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s" })).toBe("alpaca");
    for (const half of [{ ALPACA_API_KEY: "k" }, { ALPACA_SECRET_KEY: "s" }, { ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "" }]) {
      await expect(createBroker(makeEnv(half), USER)).rejects.toThrow(/Set both/);
    }
  });
});

describe("API security", () => {
  it("redirects plain HTTP to HTTPS everywhere but on this computer", async () => {
    const env = makeEnv({ ACCESS_REQUIRED: "false", ASSETS: { fetch: async () => new Response("page") } as unknown as Fetcher });
    const get = (url: string) => worker.fetch(new Request(url), env, {} as ExecutionContext);
    for (const path of ["/", "/bot?x=1", "/api/health"]) {
      const res = await get(`http://app.example.com${path}`);
      expect(res.status, path).toBe(308);
      expect(res.headers.get("Location")).toBe(`https://app.example.com${path}`);
      expect((await get(`https://app.example.com${path}`)).status, path).toBe(200);
      expect((await get(`http://127.0.0.1:8787${path}`)).status, path).toBe(200);
    }
  });

  it("sends security headers and is never cached", async () => {
    const res = await createApp().request("/api/bot/status", {}, makeEnv());
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("hides error details from anyone not signed in", async () => {
    const broken = { ...makeEnv(), DB: { prepare: () => { throw new Error("secret detail"); } } } as unknown as Env;
    const res = await createApp().request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ email: "a@example.com", password: "x" }),
    }, broken);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("secret detail");
  });

  it("asks for a login on every route except health and auth", async () => {
    const app = createApp();
    const names = app.routes.map((r) => `${r.method} ${r.path}`);
    const isPublic = (n: string) => /^\w+ \/api\/(health$|auth\/)/.test(n);
    // These skip the login on purpose. Anything new here is a decision, not a detail.
    expect(names.filter(isPublic).sort()).toEqual([
      "GET /api/auth/me", "GET /api/health", "POST /api/auth/login", "POST /api/auth/logout",
    ]);
    // app.all and app.mount look like middleware, so only the known middleware is allowed.
    expect([...new Set(names.filter((n) => n.startsWith("ALL ")))].sort()).toEqual([
      "ALL /api/*", "ALL /api/bot/*", "ALL /api/broker/*", "ALL /api/orders", "ALL /api/positions", "ALL /api/quote/*", "ALL /api/scanner/*",
    ]);
    const routes = app.routes.filter((r) => r.method !== "ALL" && !isPublic(`${r.method} ${r.path}`));
    expect(routes.length).toBeGreaterThan(15);
    for (const { method, path } of routes) {
      expect(path, "use a plain :name parameter").not.toMatch(/[{}?*]/);
      const res = await app.request(path.replace(/:\w+/g, "x"), { method, headers: { "Sec-Fetch-Site": "same-origin" } }, makeEnv());
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });
});

describe("sessions", () => {
  // Christmas week 2026: Thursday 24th closes early, Friday 25th is a holiday.
  const calendar = [day("2026-12-21"), day("2026-12-22"), day("2026-12-23"), day("2026-12-24", "13:00", "1700"), day("2026-12-28")];
  const at = (iso: string) => classifySession(new Date(iso), calendar);

  it.each([
    ["2026-12-22T00:59:00Z", "after_hours", "2026-12-21"],
    ["2026-12-22T01:00:00Z", "overnight", "2026-12-22"],
    ["2026-12-22T08:59:00Z", "overnight", "2026-12-22"],
    ["2026-12-22T09:00:00Z", "pre_market", "2026-12-22"],
    ["2026-12-22T14:30:00Z", "regular", "2026-12-22"],
    ["2026-12-22T21:00:00Z", "after_hours", "2026-12-22"],
    ["2026-12-21T01:00:00Z", "overnight", "2026-12-21"], // Sunday 8 PM
    ["2026-12-20T18:00:00Z", "closed", "2026-12-20"], // Sunday 1 PM
    ["2026-12-24T18:00:00Z", "after_hours", "2026-12-24"], // early close
    ["2026-12-24T22:00:00Z", "closed", "2026-12-24"],
    ["2026-12-25T01:00:00Z", "closed", "2026-12-25"], // no overnight into a holiday
  ])("%s is %s", (iso, session, tradeDate) => {
    expect(at(iso)).toMatchObject({ session, tradeDate });
  });

  it("handles daylight saving time", () => {
    expect(classifySession(new Date("2026-07-06T13:30:00Z"), [day("2026-07-06")]).session).toBe("regular");
  });
});

describe("order rules", () => {
  it("only takes limit orders outside regular hours", () => {
    expect(orderProblem("overnight", "market")).toMatch(/limit/);
    expect(orderProblem("overnight", "limit")).toBeNull();
    expect(orderProblem("regular", "market")).toBeNull();
    expect(orderProblem("closed", "limit")).toMatch(/closed/);
  });
  it("rounds to allowed price steps", () => {
    expect(roundPrice(123.456)).toBe(123.46);
    expect(roundPrice(0.123456)).toBe(0.1235);
  });
});

describe("Alpaca", () => {
  const broker = new AlpacaBroker("key", "secret");
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it("sends overnight orders to the paper endpoint as extended-hours limits", async () => {
    const fetchMock = vi.fn(async () => reply(200, { id: "a1", status: "accepted", filled_qty: "0", filled_avg_price: null }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await broker.placeOrder({
      symbol: "SPY", side: "buy", order_type: "limit", quantity: 1, limit_price: 600.12, extended_hours: true, client_order_id: "ord_1",
    });
    expect(r.status).toBe("submitted");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://paper-api.alpaca.markets/v2/orders");
    expect(JSON.parse(init.body as string)).toEqual({
      symbol: "SPY", qty: "1", side: "buy", type: "limit", time_in_force: "day", limit_price: "600.12", extended_hours: true, client_order_id: "ord_1",
    });
  });

  it("writes part shares in full", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).qty);
      return reply(200, { id: "a1", status: "new" });
    }));
    for (const quantity of [100, 1.5, 3.123456789, 0.0000004]) {
      await broker.placeOrder({ symbol: "SPY", side: "sell", order_type: "limit", quantity, limit_price: 1 });
    }
    expect(sent).toEqual(["100", "1.5", "3.123456789", "0.0000004"]);
  });

  it("uses the free overnight feed and drops one-sided quotes", async () => {
    const fetchMock = vi.fn(async () =>
      reply(200, { quotes: { SPY: { t: "2026-12-22T02:00:00Z", bp: 600, ap: 600.2 }, QQQ: { t: "2026-12-22T02:00:00Z", bp: 0, ap: 500 } } }));
    vi.stubGlobal("fetch", fetchMock);
    expect(Object.keys(await broker.getQuotes(["SPY", "QQQ"], "overnight"))).toEqual(["SPY"]);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("feed=overnight");
    // One exchange alone can be far from the real price, so daytime uses all of them, 15 minutes late.
    await broker.getQuotes(["SPY"], "regular");
    expect(String((fetchMock.mock.calls[1] as unknown[])[0])).toContain("feed=delayed_sip");
  });

  it("marks only orders outside regular hours as extended-hours", async () => {
    const sent: Array<{ extended_hours?: boolean }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return reply(200, { id: "a1", status: "new", filled_qty: "0", filled_avg_price: null });
    }));
    const order = { userId: USER, symbol: "SPY", side: "sell" as const, orderType: "limit" as const, quantity: 1, limitPrice: 600, session: "regular" as const, now: 1000 };
    await submitOrder(testDb(), broker, { ...order, source: "bot" });
    await submitOrder(testDb(), broker, { ...order, source: "manual", session: "overnight" });
    expect(sent.map((o) => o.extended_hours)).toEqual([undefined, true]);
  });

  it("keeps an unanswered order and finds it again later", async () => {
    const db = testDb();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("timeout"); }));
    const o = await submitOrder(db, broker, {
      userId: USER, symbol: "SPY", side: "buy", orderType: "limit", quantity: 3, limitPrice: 600, session: "overnight", source: "bot", now: 1000,
    });
    expect(o.status).toBe("pending");
    const fetchMock = vi.fn(async () => reply(200, { id: "a1", status: "filled", filled_qty: "3", filled_avg_price: "599.9" }));
    vi.stubGlobal("fetch", fetchMock);
    await syncOrders(db, broker, USER, 1300);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain(`client_order_id=${o.id}`);
    expect(await db.prepare("SELECT status, filled_quantity, filled_price, broker_order_id FROM trade_orders").first())
      .toMatchObject({ status: "filled", filled_quantity: 3, filled_price: 599.9, broker_order_id: "a1" });
  });

  it("cancels a bot order left unfilled, and keeps partial fills", async () => {
    const db = testDb();
    const calls: string[] = [];
    let status = "new";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
      if (init.method === "DELETE") { status = "canceled"; return new Response(null, { status: 204 }); }
      return reply(200, { id: "a1", status, filled_qty: "1", filled_avg_price: "600" });
    }));
    await submitOrder(db, broker, {
      userId: USER, symbol: "SPY", side: "buy", orderType: "limit", quantity: 3, limitPrice: 600, session: "overnight", source: "bot", now: 1000,
    });
    await syncOrders(db, broker, USER, 1600, { buy: 480, sell: Infinity });
    expect(calls).toContain("DELETE /v2/orders/a1");
    await syncOrders(db, broker, USER, 1900, { buy: 480, sell: Infinity });
    expect(await db.prepare("SELECT status, filled_quantity FROM trade_orders").first()).toMatchObject({ status: "cancelled", filled_quantity: 1 });
  });
});

describe("broker trouble", () => {
  const row = { userId: USER, side: "buy" as const, orderType: "limit" as const, quantity: 1, limitPrice: 1, session: "overnight" as const, source: "bot" as const, now: 1000 };
  const result = (broker_order_id: string, status: "submitted" | "filled") => ({
    broker: "alpaca", broker_order_id, status, filled_quantity: status === "filled" ? 1 : 0, filled_price: status === "filled" ? 1 : null,
  });

  it("follows up the other orders when one lookup fails, and reports it", async () => {
    const db = testDb();
    const fake = {
      name: "alpaca",
      placeOrder: async (o: { symbol: string }) => result(o.symbol, "submitted"),
      getOrder: async (o: { symbol: string }) => {
        if (o.symbol === "BAD") throw new Error("Alpaca 500");
        return result(o.symbol, "filled");
      },
    } as unknown as Parameters<typeof syncOrders>[1];
    await submitOrder(db, fake, { ...row, symbol: "BAD" });
    await submitOrder(db, fake, { ...row, symbol: "SPY", now: 1001 });
    expect(await syncOrders(db, fake, USER, 1300)).toEqual(["BAD: Alpaca 500"]);
    const rows = await db.prepare("SELECT symbol, status FROM trade_orders ORDER BY created_at").all();
    expect(rows.results).toEqual([{ symbol: "BAD", status: "submitted" }, { symbol: "SPY", status: "filled" }]);
  });

  it("treats an order that is done for the day as closed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "a1", status: "done_for_day", filled_qty: "1", filled_avg_price: "5" }))));
    const order = await new AlpacaBroker("k", "s").getOrder({ broker_order_id: "a1", client_order_id: null, symbol: "SPY", side: "buy", quantity: 2, limit_price: 5 });
    expect(order).toMatchObject({ status: "cancelled", filled_quantity: 1 });
  });
});

describe("simulated broker", () => {
  it("remembers earlier fills, so a position can be sold", async () => {
    const env = makeEnv();
    const now = new Date("2026-12-22T16:00:00Z");
    const order = { userId: USER, symbol: "AAPL", orderType: "market" as const, quantity: 2, limitPrice: null, session: "regular" as const, source: "manual" as const, now: 1 };
    expect((await submitOrder(env.DB, await createBroker(env, USER, now), { ...order, side: "buy" })).status).toBe("filled");
    expect((await submitOrder(env.DB, await createBroker(env, USER, now), { ...order, side: "sell" })).status).toBe("filled");
    expect(await (await createBroker(env, USER, now)).getPositions()).toEqual([]);
  });
  it("leaves an unreachable limit open", async () => {
    const r = await new MockBroker().placeOrder({ symbol: "AAPL", side: "buy", order_type: "limit", quantity: 1, limit_price: 1 });
    expect(r.status).toBe("submitted");
  });
});

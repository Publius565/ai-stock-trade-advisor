import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/worker/app";
import worker from "../src/worker/index";
import { AlpacaBroker } from "../src/worker/lib/alpaca";
import { getConfig, getScorecard, parseSettings, recentDecisions, runTick, saveSettings, startBot, stopBot } from "../src/worker/lib/bot";
import { assertPaperOnly, brokerName, createBroker, tradedSessions, type Quote } from "../src/worker/lib/broker";
import { MockBroker } from "../src/worker/lib/mock";
import { orderProblem, roundPrice, submitOrder, syncOrders } from "../src/worker/lib/orders";
import { nextDrawdown, scoreFills, type Drawdown, type FillRow } from "../src/worker/lib/scorecard";
import { classifySession, type CalendarDay } from "../src/worker/lib/session";
import { evaluate, type StrategyInput } from "../src/worker/lib/strategy";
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
    const env = makeEnv({ ASSETS: { fetch: async () => new Response("page") } as unknown as Fetcher });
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

  it("winds down only before a break", () => {
    expect(at("2026-12-24T17:29:00Z").closingSoon).toBe(false);
    expect(at("2026-12-24T17:30:00Z").closingSoon).toBe(true);
    expect(at("2026-12-22T20:45:00Z").closingSoon).toBe(false);
  });

  it("also winds down before hours without quotes", () => {
    const free = (iso: string, days = calendar) => classifySession(new Date(iso), days, tradedSessions({})).closingSoon;
    expect(free("2026-12-22T01:00:00Z")).toBe(false); // 8 PM
    expect(free("2026-12-22T08:29:00Z")).toBe(false); // 3:29 AM
    expect(free("2026-12-22T08:30:00Z")).toBe(true);
    expect(free("2026-12-22T09:00:00Z")).toBe(true); // pre-market
    expect(free("2026-12-22T14:30:00Z")).toBe(false); // 9:30 AM
    expect(free("2026-12-22T20:29:00Z")).toBe(false); // 3:29 PM
    expect(free("2026-12-22T20:30:00Z")).toBe(true);
    expect(free("2026-12-22T22:00:00Z")).toBe(true); // after-hours
    // Early close at 1 PM on a day followed by a trading day, such as July 3.
    const july = [day("2026-07-02", "13:00", "1700"), day("2026-07-03")];
    expect(free("2026-07-02T16:29:00Z", july)).toBe(false);
    expect(free("2026-07-02T16:30:00Z", july)).toBe(true);
    expect(tradedSessions({ ALPACA_DATA_PLAN: "plus" })).toHaveLength(4);
  });
});

describe("strategy", () => {
  const now = 1_800_000_000;
  const quote = (mid: number, half = 0.01, age = 0): Quote => ({ bid: mid - half, ask: mid + half, at: (now - age) * 1000 });
  const run = (x: Partial<StrategyInput>) =>
    evaluate({ now, quote: quote(100), average: 100, samples: 24, position: null, lastSellAt: null, closingSoon: false, ...x });
  const position = { quantity: 5, entryPrice: 100, openedAt: now - 600 };

  it("buys a dip and nothing smaller", () => {
    expect(run({ quote: quote(99.5) }).action).toBe("buy");
    expect(run({ quote: quote(99.7) }).action).toBe("hold");
  });
  it("refuses to buy on thin data, wide spread, cooldown or wind-down", () => {
    const dip = quote(99.5);
    expect(run({ quote: dip, samples: 11 }).action).toBe("hold");
    expect(run({ quote: quote(99.5, 0.2) }).action).toBe("skip");
    expect(run({ quote: dip, lastSellAt: now - 60 }).action).toBe("skip");
    expect(run({ quote: dip, closingSoon: true }).action).toBe("skip");
  });
  it("never uses a missing or stale quote", () => {
    expect(run({ quote: undefined })).toMatchObject({ action: "skip", mid: null });
    expect(run({ quote: quote(99, 0.01, 900), position })).toMatchObject({ action: "skip", mid: null });
  });
  it("exits on recovery, stop loss, time and wind-down", () => {
    expect(run({ position, quote: quote(99.6) }).action).toBe("hold");
    expect(run({ position, quote: quote(100.3) }).action).toBe("hold");
    expect(run({ position, quote: quote(100.4) }).reason).toMatch(/recovered/);
    expect(run({ position, quote: quote(98.4) }).reason).toMatch(/stop loss/);
    expect(run({ position: { ...position, openedAt: now - 8 * 3600 }, quote: quote(99.6) }).action).toBe("sell");
    expect(run({ position, quote: quote(99.6), closingSoon: true }).action).toBe("sell");
  });
});

describe("scorecard", () => {
  const fill = (x: Partial<FillRow>): FillRow => ({
    symbol: "SPY", side: "buy", quantity: 10, price: 100, bid: 99.9, ask: 100.1, session: "overnight", at: 1, ...x,
  });

  it("charges half the spread per fill and credits the opening session", () => {
    const { sessions, total, openLots } = scoreFills(
      [fill({}), fill({ side: "sell", price: 101, bid: 101, ask: 101.02, session: "regular", at: 2 })], {},
    );
    const overnight = sessions.find((s) => s.session === "overnight")!;
    expect(overnight.gross_pnl).toBeCloseTo(10);
    expect(overnight.cost).toBeCloseTo(10 * 0.1 + 10 * 0.01);
    expect(overnight.wins).toBe(1);
    expect(total.net_pnl).toBeCloseTo(8.9);
    expect(sessions.find((s) => s.session === "regular")!.net_pnl).toBe(0);
    expect(openLots).toHaveLength(0);
  });
  it("values open positions at the latest price", () => {
    const { total, openLots } = scoreFills([fill({}), fill({ side: "sell", quantity: 4, at: 2 })], { SPY: 98 });
    expect(openLots[0]!.quantity).toBe(6);
    expect(total.gross_pnl).toBeCloseTo(-12);
  });
  it("measures the largest drawdown", () => {
    const run = (pnl: number[]) =>
      pnl.reduce<Drawdown | null>((d, v) => nextDrawdown(d, v), null)!.max_drawdown;
    expect(run([5, 10, -2, 4, 20, 15])).toBe(12);
    expect(run([-3, -1])).toBe(3);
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

  it("uses the free overnight feed and drops one-sided quotes", async () => {
    const fetchMock = vi.fn(async () =>
      reply(200, { quotes: { SPY: { t: "2026-12-22T02:00:00Z", bp: 600, ap: 600.2 }, QQQ: { t: "2026-12-22T02:00:00Z", bp: 0, ap: 500 } } }));
    vi.stubGlobal("fetch", fetchMock);
    expect(Object.keys(await broker.getQuotes(["SPY", "QQQ"], "overnight"))).toEqual(["SPY"]);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("feed=overnight");
  });

  it("keeps a bot order from regular hours alive after the close, but not a manual one", async () => {
    const sent: Array<{ extended_hours?: boolean }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return reply(200, { id: "a1", status: "new", filled_qty: "0", filled_avg_price: null });
    }));
    const order = { userId: USER, symbol: "SPY", side: "sell" as const, orderType: "limit" as const, quantity: 1, limitPrice: 600, session: "regular" as const, now: 1000 };
    await submitOrder(testDb(), broker, { ...order, source: "bot" });
    await submitOrder(testDb(), broker, { ...order, source: "manual" });
    expect(sent.map((o) => o.extended_hours)).toEqual([true, undefined]);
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

describe("the loop, on the simulated broker", () => {
  const start = new Date("2026-12-21T01:00:00Z"); // Sunday 8 PM ET
  const count = async (env: Env, sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;
  const runFor = async (env: Env, from: Date, hours: number) => {
    for (let i = 0; i < hours * 12; i++) {
      const r = await runTick(env, USER, new Date(from.getTime() + i * 300_000));
      expect(r.error).toBeUndefined();
    }
  };
  let env: Env;
  beforeEach(async () => {
    env = makeEnv({ ALPACA_DATA_PLAN: "plus" }); // all four sessions
    expect(await startBot(env, USER, start, false)).toEqual({ ok: true });
  });

  it("runs a full day through all four sessions within its limits", async () => {
    await runFor(env, start, 24);
    const sessions = await env.DB.prepare("SELECT session, COUNT(*) AS n FROM trade_decisions GROUP BY session").all<{ session: string; n: number }>();
    expect(Object.fromEntries(sessions.results.map((r) => [r.session, r.n]))).toEqual({
      overnight: 96 * 10, pre_market: 66 * 10, regular: 78 * 10, after_hours: 48 * 10,
    });
    const orders = await count(env, "SELECT COUNT(*) AS n FROM trade_orders");
    expect(orders).toBeGreaterThan(4);
    expect(orders).toBeLessThanOrEqual(80);
    const entries = await env.DB.prepare("SELECT session, COUNT(*) AS n FROM trade_orders WHERE side = 'buy' GROUP BY session").all<{ session: string; n: number }>();
    expect(entries.results).toHaveLength(4); // every session got to trade
    expect(Math.max(...entries.results.map((r) => r.n))).toBeLessThanOrEqual(10);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_orders WHERE status <> 'filled'")).toBe(0);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_orders WHERE quantity * limit_price > 2000.01 AND side = 'buy'")).toBe(0);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_decisions WHERE action IN ('buy','sell') AND order_id IS NULL")).toBe(0);

    const card = (await getScorecard(env.DB, await getConfig(env.DB, USER)))!;
    expect(card.total.net_pnl).toBeCloseTo(card.total.gross_pnl - card.total.cost);
    expect(card.sessions.reduce((t, s) => t + s.net_pnl, 0)).toBeCloseTo(card.total.net_pnl);
    expect(card.benchmark_pct).not.toBeNull();
    // The stored trades must explain the account's own balance.
    const account = await (await createBroker(env, USER, new Date(start.getTime() + (24 * 12 - 1) * 300_000))).getAccount();
    expect(account.equity! - 100_000).toBeCloseTo(card.total.gross_pnl, 0);

    // The running drawdown must equal one worked out from the full history.
    const history = await env.DB.prepare("SELECT net_pnl FROM trade_bot_equity ORDER BY at").all<{ net_pnl: number }>();
    let peak = 0;
    let worst = 0;
    for (const { net_pnl } of history.results) {
      peak = Math.max(peak, net_pnl);
      worst = Math.max(worst, peak - net_pnl);
    }
    expect(worst).toBeGreaterThan(0);
    expect(card.max_drawdown).toBeCloseTo(worst);
  });

  it("holds no positions over the weekend", async () => {
    await runFor(env, start, 5 * 24 + 12);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_orders")).toBeGreaterThan(4);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_positions")).toBe(0);
  }, 30_000); // five days of checks: slow on CI machines

  it("never reads the whole decision or equity history", async () => {
    const seen: string[] = [];
    const db = env.DB;
    const spied = { ...env, DB: { prepare: (sql: string) => { seen.push(sql); return db.prepare(sql); }, batch: db.batch } as unknown as D1Database };
    await runFor(spied, start, 4);
    await getScorecard(spied.DB, await getConfig(spied.DB, USER));
    const reads = seen.filter((sql) => /^\s*SELECT[\s\S]*FROM trade_(decisions|bot_equity)/.test(sql));
    expect(reads.some((sql) => /SELECT mid FROM trade_decisions/.test(sql))).toBe(true);
    for (const sql of reads) {
      // Either stops at the newest rows, or is the two-hour average.
      if (!/AVG\(mid\)/.test(sql)) expect(sql).toMatch(/ORDER BY (at|decided_at) (ASC|DESC)\s+LIMIT 1/);
      const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array((sql.match(/\?/g) ?? []).length).fill(1)).all<{ detail: string }>();
      const detail = plan.results.map((r) => r.detail).join("; ");
      expect(detail).toMatch(/SEARCH .* USING .*INDEX/);
      if (!/AVG\(mid\)/.test(sql)) expect(detail).not.toMatch(/TEMP B-TREE/);
    }
  });

  it("reads only the newest decisions and today's orders, however long the run", async () => {
    const seen: string[] = [];
    const db = env.DB;
    const spied = { ...env, DB: { prepare: (sql: string) => { seen.push(sql); return db.prepare(sql); }, batch: db.batch } as unknown as D1Database };
    await runFor(spied, start, 6);
    for (const tradesOnly of [false, true]) await recentDecisions(spied.DB, USER, tradesOnly);
    const queries = seen.filter((sql) => /SELECT[\s\S]*FROM trade_(decisions|orders)/.test(sql) && /ORDER BY id DESC|COUNT\(\*\) AS total/.test(sql));
    expect(queries.length).toBeGreaterThanOrEqual(3);
    for (const sql of queries) {
      const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array((sql.match(/\?/g) ?? []).length).fill(1)).all<{ detail: string }>();
      const detail = plan.results.map((r) => r.detail).join("; ");
      expect(detail, sql).not.toMatch(/TEMP B-TREE/);
      // Today's orders: the index must narrow by time, not just by account.
      if (/COUNT\(\*\) AS total/.test(sql)) expect(detail, sql).toMatch(/created_at>\?/);
    }
  });

  it("stops at the daily order limit and still has orders left to exit", async () => {
    await env.DB.prepare("UPDATE trade_bot_config SET max_orders_per_day = 16").run();
    await runFor(env, start, 24);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_orders")).toBeLessThanOrEqual(16);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_decisions WHERE reason LIKE 'sell: daily order limit%'")).toBe(0);
  });

  it("on the free data plan, trades two sessions and holds nothing through the gaps", async () => {
    const free = { ...env, ALPACA_DATA_PLAN: undefined };
    const held: Record<string, number> = {};
    for (let i = 0; i < 3 * 24 * 12; i++) {
      const at = new Date(start.getTime() + i * 300_000);
      const r = await runTick(free, USER, at);
      expect(r.error).toBeUndefined();
      const { n } = (await env.DB.prepare("SELECT COUNT(*) AS n FROM trade_positions").first<{ n: number }>())!;
      held[r.session!] = Math.max(held[r.session!] ?? 0, n);
    }
    expect(held.overnight).toBeGreaterThan(0);
    expect(held.regular).toBeGreaterThan(0);
    expect(held.pre_market).toBe(0);
    expect(held.after_hours).toBe(0);
    const buys = await env.DB.prepare("SELECT session, COUNT(*) AS n FROM trade_orders WHERE side = 'buy' GROUP BY session ORDER BY session").all<{ session: string; n: number }>();
    expect(buys.results.map((b) => b.session)).toEqual(["overnight", "regular"]);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_orders WHERE side = 'sell' AND session IN ('pre_market', 'after_hours')")).toBe(0);
  }, 30_000);

  it("leaves an unfilled sale in the market when the quotes stop, but not a purchase", async () => {
    const free = { ...env, ALPACA_DATA_PLAN: undefined };
    const addOpen = (at: number) =>
      Promise.all(([["sell", 1e6], ["buy", 0.01]] as const).map(([side, limit]) =>
        env.DB.prepare(
          `INSERT INTO trade_orders (id, user_id, symbol, side, order_type, quantity, limit_price, status, broker,
             broker_order_id, source, session, filled_quantity, created_at, updated_at)
           VALUES (?, ?, 'AAPL', ?, 'limit', 1, ?, 'submitted', 'mock', ?, 'bot', 'overnight', 0, ?, ?)`,
        ).bind(`${side}_1`, USER, side, limit, `b_${side}`, at, at).run()));
    const status = async () => {
      const rows = await env.DB.prepare("SELECT side, status FROM trade_orders ORDER BY side").all<{ side: string; status: string }>();
      return rows.results.map((r) => `${r.side} ${r.status}`);
    };
    await addOpen(Date.parse("2026-12-21T08:55:00Z") / 1000); // 3:55 AM
    await runTick(free, USER, new Date("2026-12-21T09:10:00Z")); // 4:10 AM
    expect(await status()).toEqual(["buy cancelled", "sell submitted"]);
    await runTick(free, USER, new Date("2026-12-21T14:30:00Z")); // 9:30 AM: priced afresh
    expect(await status()).toEqual(["buy cancelled", "sell cancelled"]);
  });

  /** Gives the bot open lots, as if it had bought them an hour ago. */
  const giveLots = async (symbols: string[], quantity = 2) => {
    const at = start.getTime() / 1000;
    for (const symbol of symbols) {
      await env.DB.prepare(
        `INSERT INTO trade_orders (id, user_id, symbol, side, order_type, quantity, limit_price, status, broker,
           source, session, bid, ask, filled_quantity, filled_price, filled_at, created_at, updated_at)
         VALUES (?, ?, ?, 'buy', 'limit', ?, 1, 'filled', 'mock', 'bot', 'overnight', 1, 1, ?, 1, ?, ?, ?)`,
      ).bind(`lot_${symbol}`, USER, symbol, quantity, quantity, at, at, at).run();
    }
  };
  const addOrders = async (n: number, status: string) => {
    for (let i = 0; i < n; i++) {
      await env.DB.prepare(
        `INSERT INTO trade_orders (id, user_id, symbol, side, order_type, quantity, limit_price, status, broker,
           source, session, filled_quantity, created_at, updated_at)
         VALUES (?, ?, 'QQQ', 'buy', 'limit', 1, 1, ?, 'mock', 'bot', 'overnight', ?, ?, ?)`,
      ).bind(`${status}_${i}`, USER, status, status === "filled" ? 1 : 0, start.getTime() / 1000, start.getTime() / 1000).run();
    }
  };
  const later = new Date(start.getTime() + 3600_000);

  it("still sells when the daily order limit is used up", async () => {
    await giveLots(["AAPL"]);
    await addOrders(80, "filled");
    expect((await runTick(env, USER, later)).error).toBeUndefined();
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_orders WHERE side = 'sell' AND symbol = 'AAPL' AND status = 'filled'")).toBe(1);
  });

  it("does not count rejected or unfilled orders toward the daily limit", async () => {
    await addOrders(60, "rejected");
    await addOrders(60, "cancelled");
    await runFor(env, start, 24);
    expect(await count(env, "SELECT COUNT(DISTINCT session) AS n FROM trade_orders WHERE side = 'buy' AND status = 'filled'")).toBe(4);
  });

  it("does not try to sell shares the account no longer holds", async () => {
    await giveLots(["AAPL", "MSFT"]);
    const sellByHand = async (symbol: string, quantity: number) =>
      submitOrder(env.DB, await createBroker(env, USER, start), {
        userId: USER, symbol, side: "sell", orderType: "market", quantity, limitPrice: null, session: "regular", source: "manual", now: start.getTime() / 1000 + 1,
      });
    expect((await sellByHand("AAPL", 2)).status).toBe("filled");
    expect((await sellByHand("MSFT", 1)).status).toBe("filled");
    await runTick(env, USER, later);
    const sells = await env.DB.prepare("SELECT symbol, quantity, status FROM trade_orders WHERE source = 'bot' AND side = 'sell'").all();
    expect(sells.results).toEqual([{ symbol: "MSFT", quantity: 1, status: "filled" }]);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_decisions WHERE symbol = 'AAPL' AND reason LIKE 'sell: the account no longer holds%'")).toBe(1);
  });

  it("stays inside 50 database queries when every position closes at once", async () => {
    const symbols = ["QQQ", "IWM", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA", "AMD", "NFLX", "INTC"];
    await env.DB.prepare("UPDATE trade_bot_config SET symbols_json = ?, max_open_positions = 12").bind(JSON.stringify(symbols)).run();
    await giveLots(symbols);
    let queries = 0;
    const db = env.DB;
    const counted = (st: D1PreparedStatement): D1PreparedStatement => ({
      bind: (...a: unknown[]) => counted(st.bind(...a)),
      first: () => { queries++; return st.first(); },
      all: () => { queries++; return st.all(); },
      run: () => { queries++; return st.run(); },
      inBatch: () => (st as unknown as { inBatch(): unknown }).inBatch(),
    }) as unknown as D1PreparedStatement;
    const spied = {
      ...env,
      DB: { prepare: (sql: string) => counted(db.prepare(sql)), batch: (list: D1PreparedStatement[]) => { queries++; return db.batch(list); } } as unknown as D1Database,
    };
    for (let i = 0; i < 3; i++) {
      queries = 0;
      expect((await runTick(spied, USER, new Date(later.getTime() + i * 300_000))).error).toBeUndefined();
      expect(queries).toBeLessThanOrEqual(50);
    }
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_positions")).toBe(0);
  });

  describe("after six weeks", () => {
    const WEEKS_6 = 42 * 86_400_000;
    const end = new Date(start.getTime() + WEEKS_6); // also a Sunday, 8 PM ET
    const enabled = async () => (await getConfig(env.DB, USER)).enabled;
    const tickAt = (ms: number) => runTick(env, USER, new Date(end.getTime() + ms));

    it("sells what it holds, buys nothing, and turns itself off", async () => {
      await giveLots(["AAPL", "MSFT"]);
      const before = await count(env, "SELECT COUNT(*) AS n FROM trade_orders WHERE side = 'buy'");
      expect(await tickAt(0)).toMatchObject({ orders: 2, error: undefined });
      expect(await enabled()).toBe(1); // the last sales still have to be followed up
      expect(await tickAt(300_000)).toMatchObject({ orders: 0, note: "run finished" });
      expect(await enabled()).toBe(0);
      expect(await count(env, "SELECT COUNT(*) AS n FROM trade_decisions WHERE action = 'sell' AND reason LIKE 'the run is over%'")).toBe(2);
      expect(await count(env, "SELECT COUNT(*) AS n FROM trade_orders WHERE side = 'buy'")).toBe(before);
      expect((await getScorecard(env.DB, await getConfig(env.DB, USER)))!).toMatchObject({ complete: true, open_positions: 0 });
      expect(await tickAt(600_000)).toMatchObject({ decisions: 0, note: "stopped" });
    });

    it("keeps going until then", async () => {
      expect((await tickAt(-600_000 - 3 * 86_400_000)).note).toBeUndefined();
      expect(await enabled()).toBe(1);
    });

    it("waits for an open order before turning off", async () => {
      await env.DB.prepare(
        `INSERT INTO trade_orders (id, user_id, broker, symbol, side, order_type, quantity, status, source, created_at, updated_at)
         VALUES ('late', ?, 'mock', 'AAPL', 'sell', 'limit', 1, 'pending', 'bot', ?, ?)`,
      ).bind(USER, end.getTime() / 1000 - 30, end.getTime() / 1000 - 30).run();
      expect((await tickAt(0)).note).toBeUndefined();
      expect(await enabled()).toBe(1);
      await env.DB.prepare("UPDATE trade_orders SET status = 'cancelled' WHERE id = 'late'").run();
      expect((await tickAt(300_000)).note).toBe("run finished");
    });

    it("is not held open by shares sold by hand", async () => {
      await giveLots(["AAPL"]);
      await submitOrder(env.DB, await createBroker(env, USER, start), {
        userId: USER, symbol: "AAPL", side: "sell", orderType: "market", quantity: 2, limitPrice: null, session: "regular", source: "manual", now: start.getTime() / 1000 + 1,
      });
      expect((await tickAt(0)).note).toBe("run finished");
    });

    it("cannot be resumed once finished, only started again", async () => {
      await tickAt(0);
      expect(await enabled()).toBe(0);
      const later = new Date(end.getTime() + 3600_000);
      expect(await startBot(env, USER, later, false)).toMatchObject({ ok: false, error: expect.stringMatching(/finished/) });
      expect(await startBot(env, USER, later, true)).toEqual({ ok: true });
      expect((await tickAt(3600_000 + 300_000)).note).toBeUndefined();
      expect(await enabled()).toBe(1);
    });

    it("can be resumed to sell what a hand-stopped run still holds", async () => {
      await giveLots(["AAPL"]);
      await stopBot(env, USER, end);
      expect(await startBot(env, USER, end, false)).toEqual({ ok: true });
      await tickAt(0);
      expect((await tickAt(300_000)).note).toBe("run finished");
      expect(await count(env, "SELECT COUNT(*) AS n FROM trade_positions")).toBe(0);
    });
  });

  it("has to beat SPY unless a fixed pass mark is set", async () => {
    const t = start.getTime() / 1000;
    const prices = (last: number) => env.DB.batch([
      env.DB.prepare("DELETE FROM trade_bot_equity"),
      ...[[t, 100], [t + 300, last]].map(([at, price]) =>
        env.DB.prepare("INSERT INTO trade_bot_equity (user_id, broker, at, session, net_pnl, benchmark_price) VALUES (?, 'mock', ?, 'regular', 0, ?)").bind(USER, at, price)),
    ]);
    const passing = async () => (await getScorecard(env.DB, await getConfig(env.DB, USER)))!.passing;
    expect(await passing()).toBeNull(); // no SPY price yet
    await prices(101);
    expect(await passing()).toBe(false); // made 0%, SPY made 1%
    await prices(100);
    expect(await passing()).toBe(false); // level is not beating it
    await prices(99);
    expect(await passing()).toBe(true);
    await env.DB.prepare("UPDATE trade_bot_config SET pass_mark_pct = 2").run();
    expect(await passing()).toBe(false);
  });

  it("sends nothing after the kill switch", async () => {
    await runFor(env, start, 2);
    await stopBot(env, USER, new Date(start.getTime() + 2 * 3600_000));
    const before = await count(env, "SELECT COUNT(*) AS n FROM trade_orders");
    await runFor(env, new Date(start.getTime() + 2 * 3600_000), 12);
    expect(await count(env, "SELECT COUNT(*) AS n FROM trade_orders")).toBe(before);
  });

  it("skips a tick while another is running", async () => {
    await env.DB.prepare("UPDATE trade_bot_config SET locked_until = unixepoch() + 100").run();
    expect(await runTick(env, USER, start)).toMatchObject({ decisions: 0, note: "previous tick still running" });
  });

  it("refuses to carry a simulated run over to the real broker", async () => {
    const r = await runTick({ ...env, ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s" }, USER, start);
    expect(r.error).toMatch(/begin a new run/);
  });
});

describe("settings", () => {
  const good = { symbols: ["spy", "SPY", "aapl"], max_position_usd: 500, max_open_positions: 2, max_orders_per_day: 10, pass_mark_pct: null };
  it("cleans and checks input", async () => {
    const s = parseSettings(good);
    expect(s).toMatchObject({ symbols: ["SPY", "AAPL"] });
    expect(parseSettings({ ...good, max_position_usd: 1e9 })).toMatch(/Position size/);
    expect(parseSettings({ ...good, symbols: ["A&B"] })).toMatch(/tickers/);
    const db = testDb();
    await getConfig(db, USER);
    await saveSettings(db, USER, s as Exclude<typeof s, string>);
    expect((await getConfig(db, USER)).symbols).toEqual(["SPY", "AAPL"]);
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
